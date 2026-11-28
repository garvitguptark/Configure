// Battery Guardian: the triage desk for an electric delivery fleet's operator.
// The Condense pipeline does the work: it cleans the readings, spots battery trouble, checks range against
// chargers and raises the alerts. This page only shows what the pipeline sends, so it computes no alerts.
import { connect } from './feed.js';
import { createMap } from './map.js';

/** The vehicle sheet's charts show this much history. */
const HISTORY_MS = 10 * 60_000;
/** A vehicle silent for this long is shown as not reporting. */
const STALE_MS = 60_000;
/** Resolved alerts beyond this many are dropped, oldest first. */
const MAX_ALERTS = 50;
/** The readings-a-second figure averages over this window. */
const RATE_WINDOW_MS = 10_000;
const TITLE = document.title;

/** Vehicle statuses, in the order the fleet lists them. A status this page doesn't know counts as "warning". */
const STATUS = {
  critical: { label: 'Needs action now', glyph: '◆' },
  warning: { label: 'Keep an eye on', glyph: '▲' },
  charging: { label: 'Charging', glyph: '⚡︎' },
  ok: { label: 'Running fine', glyph: '●' },
};
const SEVERITY = {
  critical: { label: 'Critical', glyph: '◆', rank: 0 },
  warning: { label: 'Warning', glyph: '▲', rank: 1 },
};
const FEED_LABEL = {
  connecting: 'Connecting…',
  live: 'Live',
  reconnecting: 'Reconnecting…',
  offline: 'Feed offline, retrying',
  preview: 'Preview',
};

const $ = (id) => document.getElementById(id);

/** @type {Map<string, any>} latest reading per vehicle, plus a short `history` for the charts */
const vehicles = new Map();
/** @type {Map<string, any>} */
const chargers = new Map();
/** @type {Map<string, any>} alerts by id; an alert sent again with the same id replaces it, e.g. to escalate */
const alerts = new Map();
let selectedId = null; // the vehicle in the sheet
let pinnedId = null; // the alert the operator opened from "Up next", if any
let ticketId = null; // the alert on the ticket
let feedState = 'connecting';
let alertsChanged = true;
const arrivals = []; // when each event arrived, for readings a second
const lags = []; // ms from reading to screen, live mode only

const map = createMap($('map'), (id) => select(id));
// The map key starts closed on smaller maps, so it doesn't cover them.
if ($('map').offsetWidth < 760) $('legend').open = false;

// ---- Incoming events --------------------------------------------------------------------------------

/** @param {any} event */
function handle(event) {
  if (!event || typeof event !== 'object') return;
  const now = Date.now();
  switch (event.type) {
    case 'snapshot':
      for (const charger of event.chargers ?? []) chargers.set(charger.id, charger);
      map.setChargers([...chargers.values()]);
      renderChargers();
      for (const reading of event.vehicles ?? []) addReading(reading);
      for (const alert of event.alerts ?? []) addAlert(alert, false);
      map.fitOnce([...vehicles.values(), ...chargers.values()]);
      break;
    case 'vehicle':
      addReading(event);
      if (feedState === 'live' && Number.isFinite(event.ts)) lags.push(now - event.ts);
      if (lags.length > 50) lags.shift();
      break;
    case 'alert':
      addAlert(event, true);
      break;
    case 'resolved':
      resolveAlert(event);
      break;
    default:
      return; // a type this page doesn't know yet is ignored, so the pipeline can add new ones safely
  }
  arrivals.push(now);
  scheduleRender();
}

function addReading(reading) {
  if (typeof reading.id !== 'string' || !Number.isFinite(reading.ts)) return;
  const vehicle = vehicles.get(reading.id) ?? { history: [] };
  const { history } = vehicle;
  Object.assign(vehicle, reading, { history });
  history.push({ ts: reading.ts, socPct: reading.socPct, packTempC: reading.packTempC });
  while (history.length && history[0].ts < reading.ts - HISTORY_MS) history.shift();
  vehicles.set(reading.id, vehicle);
}

function addAlert(alert, isNew) {
  if (typeof alert.id !== 'string') return;
  const previous = alerts.get(alert.id);
  const severity = alert.severity in SEVERITY ? alert.severity : 'warning';
  const escalated = Boolean(previous) && SEVERITY[severity].rank < SEVERITY[previous.severity].rank;
  const fresh = isNew && (!previous || escalated);
  alerts.set(alert.id, {
    ...alert,
    severity,
    ts: Number.isFinite(alert.ts) ? alert.ts : Date.now(),
    escalatedFrom: escalated ? previous.severity : previous?.escalatedFrom,
    handled: escalated ? false : (previous?.handled ?? false), // an escalation needs a fresh look
    handledAt: escalated ? undefined : previous?.handledAt,
    fresh,
  });
  if (fresh) announce(`${SEVERITY[severity].label} alert for ${alert.vehicleId}: ${alert.title}`);
  dropOldAlerts();
  alertsChanged = true;
}

function resolveAlert({ id, ts }) {
  const alert = alerts.get(id);
  if (!alert || alert.resolvedAt) return;
  alert.resolvedAt = Number.isFinite(ts) ? ts : Date.now();
  alertsChanged = true;
}

function dropOldAlerts() {
  const resolved = [...alerts.values()].filter((a) => a.resolvedAt).sort((a, b) => a.ts - b.ts);
  while (alerts.size > MAX_ALERTS && resolved.length) alerts.delete(resolved.shift().id);
}

function setHandled(id, handled) {
  const alert = alerts.get(id);
  if (!alert) return;
  alert.handled = handled;
  alert.handledAt = handled ? Date.now() : undefined;
  alertsChanged = true;
}

/** Most severe first, then the newest. */
const byUrgency = (a, b) => SEVERITY[a.severity].rank - SEVERITY[b.severity].rank || b.ts - a.ts;

/** Splits the alerts the way the "What to do now" column shows them. */
function triage() {
  const all = [...alerts.values()];
  const waiting = all.filter((a) => !a.resolvedAt && !a.handled).sort(byUrgency);
  const handled = all.filter((a) => !a.resolvedAt && a.handled).sort((a, b) => b.handledAt - a.handledAt);
  const resolved = all.filter((a) => a.resolvedAt).sort((a, b) => b.resolvedAt - a.resolvedAt);
  if (!waiting.some((a) => a.id === pinnedId)) pinnedId = null;
  const ticket = pinnedId ? alerts.get(pinnedId) : waiting[0];
  return { ticket, next: waiting.filter((a) => a !== ticket), waiting, handled, resolved };
}

// ---- Rendering --------------------------------------------------------------------------------------

let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    render();
  });
}

function render() {
  const now = Date.now();
  const open = [...alerts.values()].filter((a) => !a.resolvedAt).sort(byUrgency);
  renderHeader(now);
  if (alertsChanged) {
    alertsChanged = false;
    renderTodo();
  }
  if (!$('todo-calm').hidden) renderCalm(now);
  renderFleet(now);
  renderDetail(now, open);
  const view = [...vehicles.values()].map((v) => ({ ...v, stale: isStale(v, now), age: `${duration(now - v.ts)} ago` }));
  map.update(view, suggestedRoutes(open), selectedId);
}

function renderHeader(now) {
  $('feed').dataset.state = feedState;
  $('feed-label').textContent = FEED_LABEL[feedState];
  $('clock').textContent = clock(now, true);

  const all = [...vehicles.values()];
  const reporting = all.filter((v) => !isStale(v, now));
  const charges = reporting.map((v) => v.socPct).filter(Number.isFinite);
  const average = charges.length ? charges.reduce((a, b) => a + b, 0) / charges.length : NaN;
  while (arrivals.length && arrivals[0] < now - RATE_WINDOW_MS) arrivals.shift();
  // Until a full window has passed, average over the time since the first event instead.
  const rate = arrivals.length / Math.max(arrivals.length ? (now - arrivals[0]) / 1000 : 0, 1);

  $('stat-reporting').replaceChildren(String(reporting.length), el('small', { text: `/${all.length}` }));
  $('stat-charge').textContent = pct(average);
  $('stat-rate').textContent = rate < 10 ? rate.toFixed(1) : String(Math.round(rate));
  const showLag = feedState === 'live' && lags.length > 0;
  $('stat-lag-box').hidden = !showLag;
  if (showLag) {
    const lag = median(lags);
    $('stat-lag').replaceChildren(
      lag < 1000 ? String(lag) : (lag / 1000).toFixed(1),
      el('small', { text: lag < 1000 ? ' ms' : ' s' }),
    );
  }
  setLevel($('brand-level'), average);

  $('path').toggleAttribute('data-preview', feedState === 'preview');
  $('path-source').textContent = `${all.length} ${all.length === 1 ? 'vehicle' : 'vehicles'}`;
  const critical = reporting.filter((v) => v.status === 'critical').length;
  document.title = critical ? `(${critical}) ${TITLE}` : TITLE;
}

// "What to do now" -------------------------------------------------------------------------------------

/** @type {Map<string, Record<string, any>>} */
const nextCards = new Map();
/** @type {Map<string, Record<string, any>>} */
const handledCards = new Map();

function renderTodo() {
  const { ticket, next, waiting, handled, resolved } = triage();
  renderTicket(ticket);
  $('todo-calm').hidden = waiting.length > 0;

  const open = $('open-count');
  open.hidden = waiting.length === 0;
  open.textContent = `${waiting.length} open`;
  open.dataset.severity = waiting[0]?.severity ?? '';
  $('handled-count').hidden = handled.length === 0;
  $('handled-count').textContent = `${handled.length} handled`;

  $('next-group').hidden = next.length === 0;
  syncList($('next-list'), next, nextCards, createNextCard, updateNextCard);
  $('handled-group').hidden = handled.length === 0;
  syncList($('handled-list'), handled, handledCards, createHandledCard, updateHandledCard);

  $('resolved-group').hidden = resolved.length === 0;
  $('resolved-count').textContent = String(resolved.length);
  $('resolved-list').replaceChildren(
    ...resolved.map((a) => el('li', {}, el('time', { text: clock(a.resolvedAt, true) }), `${a.vehicleId}: ${a.title}`)),
  );
  for (const alert of alerts.values()) alert.fresh = false;
}

/**
 * The all-clear panel: what the pipeline is watching while nothing needs the operator. Plain facts, sorted,
 * never a judgement: only the pipeline decides what is trouble.
 */
function renderCalm(now) {
  const all = [...vehicles.values()];
  const watching = all.length > 0 && (feedState === 'live' || feedState === 'preview');
  $('calm-title').textContent = watching ? 'All clear' : 'Waiting for the feed';
  $('calm-text').textContent = watching
    ? 'Nothing needs you right now. The pipeline checks every reading as it arrives and puts anything that needs you here.'
    : 'No alerts can arrive until the live feed is connected.';
  $('calm-facts').hidden = all.length === 0;
  if (!all.length) return;

  const reporting = all.filter((v) => !isStale(v, now));
  const lowest = reporting.filter((v) => Number.isFinite(v.rangeKm)).sort((a, b) => a.rangeKm - b.rangeKm)[0];
  const warmest = reporting.filter((v) => Number.isFinite(v.packTempC)).sort((a, b) => b.packTempC - a.packTempC)[0];
  showVehicle($('calm-range'), lowest, (v) => num(v.rangeKm, ' km'));
  showVehicle($('calm-temp'), warmest, (v) => num(v.packTempC, ' °C'));
  const silent = all.filter((v) => isStale(v, now));
  $('calm-stale').textContent = silent.length ? silent.map((v) => `${v.id} ${duration(now - v.ts)}`).join(', ') : 'None';

  const last = [...alerts.values()].sort((a, b) => b.ts - a.ts)[0];
  $('calm-last').textContent = !last
    ? 'None yet'
    : `${last.vehicleId} ${last.title ?? 'alert'}, ${last.resolvedAt ? `resolved ${clock(last.resolvedAt)}` : 'handled'}`;
}

/** Fills a button that opens a vehicle: "EV-06 19 km". Updated in place, so a focused button keeps focus. */
function showVehicle(button, v, value) {
  button.hidden = !v;
  if (!v) return;
  button.dataset.id = v.id;
  button.textContent = `${v.id} ${value(v)}`;
}

for (const id of ['calm-range', 'calm-temp']) {
  $(id).addEventListener('click', (event) => select(event.currentTarget.dataset.id, { focus: true }));
}

function renderTicket(alert) {
  const ticket = $('ticket');
  ticket.hidden = !alert;
  ticketId = alert?.id ?? null;
  if (!alert) return;
  const severity = SEVERITY[alert.severity];
  ticket.dataset.severity = alert.severity;
  if (alert.fresh) restartAnimation(ticket, 'is-new');
  $('ticket-sev').replaceChildren(el('span', { 'aria-hidden': 'true', text: severity.glyph }), ` ${severity.label}`);
  $('ticket-change').textContent = alert.escalatedFrom ? `escalated from ${alert.escalatedFrom}` : '';
  $('ticket-time').dateTime = new Date(alert.ts).toISOString();
  $('ticket-time').textContent = clock(alert.ts, true);
  $('ticket-vehicle').textContent = alert.vehicleId ?? 'Unknown vehicle';
  $('ticket-plate').textContent = vehicles.get(alert.vehicleId)?.plate ?? '';
  $('ticket-title').textContent = alert.title ?? 'Alert';
  $('ticket-detail').hidden = !alert.detail;
  $('ticket-detail').textContent = alert.detail ?? '';
  $('ticket-next').hidden = !alert.action;
  $('ticket-action').textContent = alert.action ?? '';
  $('ticket-why').hidden = !alert.summary;
  $('ticket-summary').textContent = alert.summary ?? '';
  $('ticket-show').hidden = !vehicles.has(alert.vehicleId);
  $('ticket-show').textContent = selectedId === alert.vehicleId ? 'Shown on map' : 'Show on map';
}

function createNextCard(id) {
  const card = {
    sev: el('span', { class: 'sev-chip' }),
    vehicle: el('strong'),
    plate: el('span', { class: 'plate' }),
    time: el('time', { class: 'card-time' }),
    title: el('h4', { class: 'card-title' }),
    action: el('p', { class: 'card-action' }),
    open: el('button', { class: 'btn', type: 'button', text: 'Open' }),
  };
  card.li = el(
    'li',
    { class: 'card' },
    el('p', { class: 'card-head' }, card.sev, card.vehicle, card.plate, card.time),
    card.title,
    card.action,
    card.open,
  );
  card.open.addEventListener('click', () => openAlert(id));
  return card;
}

function updateNextCard(card, alert) {
  const severity = SEVERITY[alert.severity];
  card.li.dataset.severity = alert.severity;
  card.sev.dataset.severity = alert.severity;
  card.sev.replaceChildren(el('span', { 'aria-hidden': 'true', text: severity.glyph }), ` ${severity.label}`);
  card.vehicle.textContent = alert.vehicleId ?? '';
  card.plate.textContent = vehicles.get(alert.vehicleId)?.plate ?? '';
  card.time.textContent = clock(alert.ts, true);
  card.title.textContent = alert.title ?? 'Alert';
  card.action.hidden = !alert.action;
  card.action.textContent = alert.action ?? '';
  card.open.setAttribute('aria-label', `Open ${alert.vehicleId}: ${alert.title}`);
}

function createHandledCard(id) {
  const card = {
    glyph: el('span', { class: 'glyph', 'aria-hidden': 'true' }),
    title: el('p', { class: 'card-handled-title' }),
    note: el('p', { class: 'card-handled-note' }),
    undo: el('button', { class: 'btn', type: 'button', text: 'Undo' }),
  };
  card.li = el('li', { class: 'card card-handled' }, card.glyph, el('div', {}, card.title, card.note), card.undo);
  card.undo.addEventListener('click', () => undoHandled(id));
  return card;
}

function updateHandledCard(card, alert) {
  card.li.dataset.severity = alert.severity;
  card.glyph.textContent = SEVERITY[alert.severity].glyph;
  card.title.textContent = `${alert.vehicleId}: ${alert.title}`;
  card.note.textContent = `${SEVERITY[alert.severity].label}, you marked it handled at ${clock(alert.handledAt, true)}`;
  card.undo.setAttribute('aria-label', `Undo handled: ${alert.vehicleId}, ${alert.title}`);
}

/** Shows an alert from "Up next" on the ticket. */
function openAlert(id) {
  if (!alerts.has(id)) return;
  pinnedId = id;
  alertsChanged = true;
  render();
  $('ticket').scrollIntoView({ block: 'nearest', behavior: scrollBehavior() });
  $('ticket-title').focus({ preventScroll: true });
}

$('ticket-handle').addEventListener('click', () => {
  const alert = alerts.get(ticketId);
  if (!alert) return;
  setHandled(alert.id, true);
  render(); // the next ticket is in place before focus moves to it
  const next = alerts.get(ticketId);
  announce(next ? `Marked handled. Next: ${next.vehicleId}, ${next.title}.` : 'Marked handled. Nothing else needs you right now.');
  (next ? $('ticket-title') : $('todo')).focus();
});

$('ticket-show').addEventListener('click', () => {
  const vehicleId = alerts.get(ticketId)?.vehicleId;
  if (!vehicles.has(vehicleId)) return;
  select(vehicleId);
  $('map').scrollIntoView({ block: 'nearest', behavior: scrollBehavior() });
});

function undoHandled(id) {
  const alert = alerts.get(id);
  if (!alert) return;
  setHandled(id, false);
  render();
  announce(`Back on your list: ${alert.vehicleId}, ${alert.title}.`);
  (ticketId === id ? $('ticket-title') : (nextCards.get(id)?.open ?? $('todo'))).focus();
}

// The fleet --------------------------------------------------------------------------------------------

/** @type {Map<string, Record<string, any>>} one tile per vehicle */
const tiles = new Map();

function renderFleet(now) {
  const groups = Object.fromEntries(Object.keys(STATUS).map((status) => [status, []]));
  for (const vehicle of vehicles.values()) groups[laneOf(vehicle.status)].push(vehicle);
  for (const [status, list] of Object.entries(groups)) {
    // Silent vehicles first, then the lowest charge: those are the next to need you.
    list.sort(
      (a, b) =>
        Number(isStale(b, now)) - Number(isStale(a, now)) || (a.socPct ?? 0) - (b.socPct ?? 0) || a.id.localeCompare(b.id),
    );
    for (const vehicle of list) updateTile(tiles.get(vehicle.id) ?? createTile(vehicle.id), vehicle, now);
    const box = $(`tiles-${status}`);
    placeInOrder(box, list.map((v) => tiles.get(v.id).li));
    const group = box.closest('.group');
    group.hidden = list.length === 0;
    group.toggleAttribute('data-wide', list.length > 1);
    $(`n-${status}`).textContent = String(list.length);
  }
  $('fleet-hint').textContent = `${vehicles.size} ${vehicles.size === 1 ? 'vehicle' : 'vehicles'}, most urgent first`;
}

function createTile(id) {
  const tile = {
    glyph: el('span', { class: 'glyph', 'aria-hidden': 'true' }),
    state: el('span', { class: 'sr-only' }),
    seen: el('span', { class: 'tile-seen' }),
    plate: el('span', { class: 'tile-plate' }),
    pct: el('span', { class: 'tile-pct' }),
    fill: el('span', { class: 'bar-fill' }),
    range: el('span'),
    temp: el('span'),
    speed: el('span'),
  };
  tile.button = el(
    'button',
    { class: 'tile', type: 'button' },
    el('span', { class: 'tile-id' }, tile.glyph, id, tile.state),
    tile.seen,
    tile.plate,
    el('span', { class: 'tile-charge' }, tile.pct, el('span', { class: 'bar', 'aria-hidden': 'true' }, tile.fill)),
    el('span', { class: 'tile-meta' }, tile.range, tile.temp, tile.speed),
  );
  tile.button.addEventListener('click', () => select(id, { focus: true }));
  tile.li = el('li', {}, tile.button);
  tiles.set(id, tile);
  return tile;
}

function updateTile(tile, v, now) {
  const status = laneOf(v.status);
  const stale = isStale(v, now);
  tile.button.dataset.status = status;
  tile.button.toggleAttribute('data-stale', stale);
  if (v.id === selectedId) tile.button.setAttribute('aria-current', 'true');
  else tile.button.removeAttribute('aria-current');
  tile.glyph.textContent = stale ? '◌' : STATUS[status].glyph;
  tile.state.textContent = `, ${stale ? 'no recent reading' : STATUS[status].label.toLowerCase()}, `;
  tile.seen.textContent = stale ? `No reading ${duration(now - v.ts)}` : `${duration(now - v.ts)} ago`;
  tile.plate.hidden = !v.plate;
  tile.plate.textContent = v.plate ?? '';
  tile.pct.textContent = pct(v.socPct);
  setLevel(tile.fill, v.socPct);
  tile.range.textContent = num(v.rangeKm, ' km');
  tile.temp.textContent = num(v.packTempC, ' °C');
  tile.speed.textContent = num(v.speedKmh, ' km/h');
}

function renderChargers() {
  const list = [...chargers.values()].sort((a, b) => Number(a.free === 0) - Number(b.free === 0));
  const free = list.reduce((sum, c) => sum + (c.free ?? 0), 0);
  const total = list.reduce((sum, c) => sum + (c.total ?? 0), 0);
  $('chargers-hint').textContent = `${free} of ${total} points free`;
  $('charger-rows').replaceChildren(
    ...list.map((c) =>
      el(
        'tr',
        c.free === 0 ? { 'data-full': '' } : {},
        el('th', { scope: 'row', text: c.name }),
        el('td', { class: 'free', text: c.free === 0 ? 'Full' : `${c.free}/${c.total} free` }),
        el('td', { text: `${c.kw} kW` }),
      ),
    ),
  );
}

// The vehicle sheet ------------------------------------------------------------------------------------

let sheetAlertsKey = '';

function renderDetail(now, open) {
  const v = vehicles.get(selectedId);
  if (!v) return;
  const status = laneOf(v.status);
  const stale = isStale(v, now);
  $('detail-title').textContent = v.id;
  $('detail-plate').textContent = v.plate ?? '';
  $('detail-status').replaceChildren(
    el(
      'span',
      { class: 'status-chip', 'data-status': stale ? 'stale' : status },
      el('span', { 'aria-hidden': 'true', text: stale ? '◌' : STATUS[status].glyph }),
      stale ? 'No recent reading' : STATUS[status].label,
    ),
  );
  $('detail-seen').textContent = `Last reading ${duration(now - v.ts)} ago`;
  $('detail-charge').textContent = pct(v.socPct);
  $('detail-range').textContent = num(v.rangeKm, ' km');
  $('detail-temp').textContent = num(v.packTempC, ' °C');
  $('detail-speed').textContent = num(v.speedKmh, ' km/h');
  drawChart('chart-temp', v.history, 'packTempC', ' °C');
  drawChart('chart-charge', v.history, 'socPct', '%');

  // Rebuilt only when it changes, so a focused button inside it keeps focus.
  const own = open.filter((a) => a.vehicleId === v.id);
  const key = `${v.id}|${own.map((a) => `${a.id}:${a.title}`).join('|')}`;
  if (key === sheetAlertsKey) return;
  sheetAlertsKey = key;
  const links = own.flatMap((a, i) => {
    const link = el('button', { class: 'text-btn', type: 'button', text: a.title ?? 'Alert' });
    link.addEventListener('click', () => openAlert(a.id));
    return i ? [', ', link] : [link];
  });
  $('detail-alerts').replaceChildren(
    ...(own.length ? [`${own.length} open ${own.length === 1 ? 'alert' : 'alerts'}: `, ...links] : ['No open alerts']),
  );
}

/** Draws a 10-minute trend with its axes: three values up the side, three times along the bottom. */
function drawChart(id, history, key, unit) {
  const figure = $(id);
  const points = history.filter((p) => Number.isFinite(p[key]));
  const [top, middle, bottom] = figure.querySelectorAll('.chart-y span');
  const [start, mid] = figure.querySelectorAll('.chart-x span');
  const note = figure.querySelector('.chart-note');
  const line = figure.querySelector('polyline');
  if (points.length < 2) {
    note.textContent = 'collecting readings…';
    line.setAttribute('points', '');
    for (const label of [top, middle, bottom, start, mid]) label.textContent = '';
    return;
  }
  const first = points[0];
  const last = points.at(-1);
  const values = points.map((p) => p[key]);
  let low = Math.floor(Math.min(...values));
  let high = Math.ceil(Math.max(...values));
  if (high - low < 2) {
    low -= 1; // give a flat line some room
    high += 1;
  }
  const span = Math.max(last.ts - first.ts, 1);
  const xy = (p) => `${(((p.ts - first.ts) / span) * 300).toFixed(1)},${(99 - ((p[key] - low) / (high - low)) * 98).toFixed(1)}`;
  line.setAttribute('points', points.map(xy).join(' '));
  top.textContent = String(high);
  middle.textContent = String(Math.round((high + low) / 2));
  bottom.textContent = String(low);
  start.textContent = clock(first.ts);
  mid.textContent = clock(first.ts + span / 2);
  note.textContent = `${num(first[key], unit)} to ${num(last[key], unit)} since ${clock(first.ts)}`;
}

/** Dashed lines from each vehicle with an open alert to the charger the alert sends it to. */
function suggestedRoutes(open) {
  return open
    .filter((a) => vehicles.has(a.vehicleId) && chargers.has(a.chargerId))
    .map((a) => ({ severity: a.severity, chargerId: a.chargerId, from: vehicles.get(a.vehicleId), to: chargers.get(a.chargerId) }));
}

// ---- Selecting a vehicle ----------------------------------------------------------------------------

function select(id, { focus = false } = {}) {
  if (!vehicles.has(id)) return;
  selectedId = id;
  const sheet = $('detail');
  sheet.hidden = false;
  sheetAlertsKey = '';
  renderDetail(Date.now(), [...alerts.values()].filter((a) => !a.resolvedAt).sort(byUrgency));
  // Keep the vehicle in sight: on wide screens the sheet covers the bottom of the map.
  map.show(id, getComputedStyle(sheet).position === 'absolute' ? sheet.offsetHeight + 14 : 0);
  if (focus) $('detail-title').focus();
  alertsChanged = true; // the ticket's "Show on map" follows the selection
  scheduleRender();
}

$('detail-close').addEventListener('click', () => {
  const id = selectedId;
  selectedId = null;
  $('detail').hidden = true;
  alertsChanged = true;
  tiles.get(id)?.button.focus();
  scheduleRender();
});

// ---- Helpers ----------------------------------------------------------------------------------------

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const scrollBehavior = () => (reducedMotion.matches ? 'auto' : 'smooth');
const laneOf = (status) => (status in STATUS ? status : 'warning');
const isStale = (v, now) => now - v.ts > STALE_MS;
// A no-break space keeps a number and its unit on one line.
const num = (n, unit) => (Number.isFinite(n) ? `${Math.round(n)}${unit.replace(' ', ' ')}` : '–');
const pct = (n) => num(n, '%');
const median = (values) => Math.round([...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]);

/** A 24-hour time, as control rooms use: "14:31" or "14:31:46". */
function clock(ts, seconds = false) {
  const options = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
  if (seconds) options.second = '2-digit';
  return new Date(ts).toLocaleTimeString([], options);
}

/** "40 s" or "3 min". */
function duration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min`;
}

/** Builds an element. `text` sets its text, `vars` sets CSS custom properties, anything else is an attribute. */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'text') node.textContent = value;
    else if (key === 'class') node.className = value;
    else if (key === 'vars') for (const [name, v] of Object.entries(value)) node.style.setProperty(name, String(v));
    else node.setAttribute(key, value);
  }
  node.append(...children);
  return node;
}

/**
 * Keeps a list of keyed items in step with `items`: creates, updates, orders, and removes what's gone.
 * Each item is updated in place, so a focused button inside it keeps focus.
 */
function syncList(list, items, cache, create, update) {
  const ids = new Set(items.map((item) => item.id));
  for (const [id, entry] of cache) {
    if (ids.has(id)) continue;
    entry.li.remove();
    cache.delete(id);
  }
  for (const item of items) {
    if (!cache.has(item.id)) cache.set(item.id, create(item.id));
    update(cache.get(item.id), item);
  }
  placeInOrder(list, items.map((item) => cache.get(item.id).li));
}

/**
 * Puts the nodes at the start of `container` in this order, moving only the ones out of place, and keeps
 * keyboard focus where it was. A node that now belongs in another container stays at the end until that
 * container claims it.
 */
function placeInOrder(container, nodes) {
  const focused = document.activeElement;
  nodes.forEach((node, i) => {
    if (container.children[i] !== node) container.insertBefore(node, container.children[i] ?? null);
  });
  if (focused instanceof HTMLElement && focused !== document.activeElement && focused.isConnected) {
    focused.focus({ preventScroll: true });
  }
}

function restartAnimation(node, className) {
  node.classList.remove(className);
  void node.offsetWidth; // let the browser see the class go before it comes back
  node.classList.add(className);
}

/** Sets a gauge's fill from a charge in %. */
function setLevel(node, soc) {
  const level = Number.isFinite(soc) ? Math.min(Math.max(soc / 100, 0), 1) : 0;
  node.style.setProperty('--level', String(level));
}

function announce(message) {
  $('announcer').textContent = message;
}

// ---- Start ------------------------------------------------------------------------------------------

connect(handle, (state) => {
  feedState = state;
  $('preview-note').hidden = state !== 'preview';
  scheduleRender();
});
// Keep the clock, "seconds ago" and the reading rate honest when the feed goes quiet.
setInterval(scheduleRender, 1000);
