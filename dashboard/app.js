// Battery Guardian: the control screen for an electric delivery fleet.
// The Condense pipeline does the work: it cleans the readings, spots battery trouble, checks range against
// chargers and raises the alerts. This page only shows what the pipeline sends, so it computes no alerts.
import { connect } from './feed.js';
import { createMap } from './map.js';

/** The sparklines show this much history. */
const HISTORY_MS = 10 * 60_000;
/** A vehicle silent for this long is shown as not reporting. */
const STALE_MS = 60_000;
/** Resolved alerts beyond this many are dropped, oldest first. */
const MAX_ALERTS = 50;
/** The readings-a-second figure averages over this window. */
const RATE_WINDOW_MS = 10_000;
const TITLE = document.title;

/** The board's lanes, one per vehicle status. A status this page doesn't know goes to "Keep an eye on". */
const STATUS = {
  critical: { label: 'Needs action now', glyph: '◆' },
  warning: { label: 'Keep an eye on', glyph: '▲' },
  ok: { label: 'Running fine', glyph: '●' },
  charging: { label: 'Charging', glyph: '⚡' },
};
const SEVERITY = {
  critical: { label: 'Critical', glyph: '◆', rank: 0 },
  warning: { label: 'Watch', glyph: '▲', rank: 1 },
};
const FEED_LABEL = {
  connecting: 'Connecting…',
  live: 'Live',
  reconnecting: 'Reconnecting…',
  offline: 'Feed offline, retrying',
  preview: 'Preview data',
};
const SPARKS = [
  { id: 'spark-charge', key: 'socPct', label: 'Charge', unit: '%' },
  { id: 'spark-temp', key: 'packTempC', label: 'Pack temperature', unit: ' °C' },
];

const $ = (id) => document.getElementById(id);

/** @type {Map<string, any>} latest reading per vehicle, plus a short `history` for the sparklines */
const vehicles = new Map();
/** @type {Map<string, any>} */
const chargers = new Map();
/** @type {Map<string, any>} alerts by id; an alert sent again with the same id replaces it, e.g. to escalate */
const alerts = new Map();
let selectedId = null;
let feedState = 'connecting';
let alertsChanged = true;
const arrivals = []; // when each event arrived, for readings a second
const lags = []; // ms from reading to screen, live mode only

const map = createMap($('map'), (id) => select(id));

// ---- Incoming events --------------------------------------------------------------------------------

/** @param {any} event */
function handle(event) {
  if (!event || typeof event !== 'object') return;
  const now = Date.now();
  switch (event.type) {
    case 'snapshot':
      for (const charger of event.chargers ?? []) chargers.set(charger.id, charger);
      map.setChargers([...chargers.values()]);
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
    handled: escalated ? false : (previous?.handled ?? false), // an escalation needs a fresh look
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
  alertsChanged = true;
  scheduleRender();
}

/** Open alerts, the most severe first, then the newest. */
const openAlerts = () =>
  [...alerts.values()]
    .filter((a) => !a.resolvedAt)
    .sort((a, b) => SEVERITY[a.severity].rank - SEVERITY[b.severity].rank || b.ts - a.ts);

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
  const open = openAlerts();
  renderHeader(now);
  renderBoard(now, open);
  renderTodo();
  renderDetail(now, open);
  map.update([...vehicles.values()], suggestedRoutes(open), selectedId);
}

function renderHeader(now) {
  $('feed').dataset.state = feedState;
  $('feed-label').textContent = FEED_LABEL[feedState];
  while (arrivals.length && arrivals[0] < now - RATE_WINDOW_MS) arrivals.shift();
  // Until a full window has passed, average over the time since the first event instead.
  const seconds = Math.max(arrivals.length ? (now - arrivals[0]) / 1000 : 0, 1);
  const rate = arrivals.length / seconds;
  const reporting = [...vehicles.values()].filter((v) => !isStale(v, now));
  const charges = reporting.map((v) => v.socPct).filter(Number.isFinite);
  const average = charges.length ? charges.reduce((a, b) => a + b, 0) / charges.length : NaN;
  const stats = [`${reporting.length} ${reporting.length === 1 ? 'vehicle' : 'vehicles'} reporting`];
  if (Number.isFinite(average)) stats.push(`average charge ${pct(average)}`);
  stats.push(`${rate < 10 ? rate.toFixed(1) : Math.round(rate)} readings a second`);
  if (feedState === 'live' && lags.length) stats.push(`${duration(median(lags), true)} from vehicle to screen`);
  $('feed-stats').textContent = stats.join(', ');
  setLevel($('brand-level'), average);
  const critical = reporting.filter((v) => v.status === 'critical').length;
  document.title = critical ? `(${critical}) ${TITLE}` : TITLE;
}

/** @type {Map<string, Record<string, any>>} one tag per vehicle */
const tags = new Map();

function renderBoard(now, open) {
  const reasons = new Map(); // each vehicle's most urgent open alert
  for (const alert of open) if (!reasons.has(alert.vehicleId)) reasons.set(alert.vehicleId, alert.title);
  const lanes = Object.fromEntries(Object.keys(STATUS).map((lane) => [lane, []]));
  for (const vehicle of vehicles.values()) lanes[laneOf(vehicle.status)].push(vehicle);
  for (const [lane, list] of Object.entries(lanes)) {
    // Lowest charge first in every lane: those are the next to need a charger.
    list.sort((a, b) => (a.socPct ?? 0) - (b.socPct ?? 0) || a.id.localeCompare(b.id));
    for (const vehicle of list) updateTag(tags.get(vehicle.id) ?? createTag(vehicle.id), vehicle, now, reasons.get(vehicle.id));
    placeInOrder($(`lane-${lane}`), list.map((v) => tags.get(v.id).li));
    $(`count-${lane}`).textContent = String(list.length);
    $(`count-${lane}`).toggleAttribute('data-hot', list.length > 0);
  }
}

function createTag(id) {
  const tag = {
    plate: el('span', { class: 'plate' }),
    name: el('span', { class: 'tag-id', text: id }),
    charge: el('span', { class: 'tag-charge' }),
    battery: el('span', { class: 'batt', 'aria-hidden': 'true' }, el('span', { class: 'batt-fill' })),
    meta: el('span', { class: 'tag-meta' }),
    reason: el('span', { class: 'tag-reason' }),
  };
  tag.button = el(
    'button',
    { class: 'tag', type: 'button' },
    tag.plate,
    el('span', { class: 'tag-body' }, tag.name, tag.charge, tag.battery, tag.meta, tag.reason),
  );
  tag.button.addEventListener('click', () => select(id, { focus: true }));
  tag.li = el('li', { class: 'is-new', vars: { '--i': tags.size } }, tag.button);
  tag.li.addEventListener('animationend', ({ animationName }) => {
    if (animationName === 'charge-up') tag.li.classList.remove('is-new');
    if (animationName === 'moved') tag.button.classList.remove('is-moved');
  });
  tags.set(id, tag);
  return tag;
}

function updateTag(tag, v, now, reason) {
  const lane = laneOf(v.status);
  if (tag.lane && tag.lane !== lane) restartAnimation(tag.button, 'is-moved'); // show that it changed lanes
  tag.lane = lane;
  const stale = isStale(v, now);
  tag.button.dataset.status = lane;
  tag.button.toggleAttribute('data-stale', stale);
  if (v.id === selectedId) tag.button.setAttribute('aria-current', 'true');
  else tag.button.removeAttribute('aria-current');
  tag.plate.hidden = !v.plate;
  tag.plate.textContent = v.plate ?? '';
  tag.charge.textContent = pct(v.socPct);
  setLevel(tag.battery, v.socPct);
  tag.meta.textContent = stale
    ? `No reading for ${duration(now - v.ts)}`
    : `${num(v.rangeKm, ' km')} left, pack at ${num(v.packTempC, ' °C')}`;
  tag.reason.hidden = !reason;
  tag.reason.textContent = reason ?? '';
}

/** @type {Map<string, Record<string, any>>} one checklist item per alert */
const todoItems = new Map();
let todoIds = 0;

function renderTodo() {
  if (!alertsChanged) return;
  alertsChanged = false;
  // Open alerts first, the most severe on top, then the newest; resolved ones sink to the bottom.
  const sorted = [...alerts.values()].sort(
    (a, b) =>
      Number(Boolean(a.resolvedAt)) - Number(Boolean(b.resolvedAt)) ||
      SEVERITY[a.severity].rank - SEVERITY[b.severity].rank ||
      b.ts - a.ts,
  );
  for (const [id, item] of todoItems) {
    if (alerts.has(id)) continue;
    item.li.remove();
    todoItems.delete(id);
  }
  for (const alert of sorted) updateTodo(todoItems.get(alert.id) ?? createTodo(alert.id), alert);
  placeInOrder($('alert-list'), sorted.map((a) => todoItems.get(a.id).li));
  const open = sorted.filter((a) => !a.resolvedAt && !a.handled).length;
  $('todo-count').textContent = open ? String(open) : '';
}

function createTodo(id) {
  todoIds += 1;
  const titleId = `todo-title-${todoIds}`;
  const item = {
    check: el('input', { type: 'checkbox', 'aria-describedby': titleId }),
    sev: el('span', { class: 'sev' }),
    title: el('h3', { class: 'todo-title', id: titleId }),
    time: el('time', { class: 'todo-time' }),
    action: el('p', { class: 'todo-action' }),
    detail: el('p', { class: 'todo-detail' }),
    why: el('details', { class: 'todo-why' }),
    whyText: el('p'),
    show: el('button', { class: 'text-btn', type: 'button', text: 'Show on map' }),
    state: el('p', { class: 'todo-state' }),
  };
  item.handled = el('label', { class: 'handled' }, item.check, 'Handled');
  item.why.append(el('summary', { text: 'Why? (AI summary)' }), item.whyText);
  item.li = el(
    'li',
    { class: 'todo-item' },
    item.handled,
    el(
      'div',
      { class: 'todo-main' },
      el('div', { class: 'todo-head' }, item.sev, item.title, item.time),
      item.action,
      item.detail,
      item.why,
      el('p', { class: 'todo-tools' }, item.show),
      item.state,
    ),
  );
  item.check.addEventListener('change', () => setHandled(id, item.check.checked));
  item.show.addEventListener('click', () => {
    const vehicleId = alerts.get(id)?.vehicleId;
    if (!vehicles.has(vehicleId)) return;
    select(vehicleId);
    $('map').scrollIntoView({ block: 'nearest', behavior: reducedMotion.matches ? 'auto' : 'smooth' });
  });
  item.li.addEventListener('animationend', () => item.li.classList.remove('is-new'));
  todoItems.set(id, item);
  return item;
}

function updateTodo(item, alert) {
  const severity = SEVERITY[alert.severity];
  item.li.dataset.severity = alert.severity;
  item.li.dataset.state = alert.resolvedAt ? 'resolved' : alert.handled ? 'handled' : 'open';
  if (alert.fresh) {
    alert.fresh = false;
    restartAnimation(item.li, 'is-new');
  }
  item.sev.replaceChildren(el('span', { 'aria-hidden': 'true', text: severity.glyph }), ` ${severity.label}`);
  item.title.textContent = `${alert.vehicleId ?? 'Unknown vehicle'}: ${alert.title ?? 'alert'}`;
  item.time.dateTime = new Date(alert.ts).toISOString();
  item.time.textContent = clock(alert.ts);
  item.action.hidden = !alert.action;
  item.action.textContent = alert.action ?? '';
  item.detail.hidden = !alert.detail;
  item.detail.textContent = alert.detail ?? '';
  item.why.hidden = !alert.summary;
  item.whyText.textContent = alert.summary ?? '';
  item.handled.hidden = Boolean(alert.resolvedAt);
  item.check.checked = Boolean(alert.handled);
  item.state.hidden = !alert.resolvedAt;
  item.state.textContent = alert.resolvedAt ? `Resolved at ${clock(alert.resolvedAt)}` : '';
}

function renderDetail(now, open) {
  const v = vehicles.get(selectedId);
  if (!v) return;
  $('detail-title').textContent = v.id;
  $('detail-plate').hidden = !v.plate;
  $('detail-plate').textContent = v.plate ?? '';
  $('detail-status').replaceChildren(statusBadge(v.status), el('span', { text: `Last reading ${duration(now - v.ts)} ago` }));
  $('detail-charge').textContent = pct(v.socPct);
  $('detail-range').textContent = num(v.rangeKm, ' km');
  $('detail-temp').textContent = num(v.packTempC, ' °C');
  $('detail-speed').textContent = num(v.speedKmh, ' km/h');
  for (const spark of SPARKS) drawSpark(spark, v.history);
  const titles = open.filter((a) => a.vehicleId === v.id).map((a) => a.title);
  $('detail-alerts').textContent = titles.length ? `Open alerts: ${titles.join('; ')}` : 'No open alerts.';
}

function drawSpark({ id, key, label, unit }, history) {
  const points = history.filter((p) => Number.isFinite(p[key]));
  const caption = $(`${id}-caption`);
  const line = $(id).querySelector('polyline');
  if (points.length < 2) {
    caption.textContent = `${label}: collecting readings…`;
    line.setAttribute('points', '');
    return;
  }
  const first = points[0];
  const last = points.at(-1);
  const values = points.map((p) => p[key]);
  const low = Math.min(...values);
  const spread = Math.max(Math.max(...values) - low, 1);
  const span = Math.max(last.ts - first.ts, 1);
  const xy = (p) => `${(((p.ts - first.ts) / span) * 200).toFixed(1)},${(37 - ((p[key] - low) / spread) * 34).toFixed(1)}`;
  line.setAttribute('points', points.map(xy).join(' '));
  caption.textContent = `${label} since ${clock(first.ts)}: ${num(first[key], unit)} to ${num(last[key], unit)}`;
}

/** Dashed lines from each vehicle with an open alert to the charger the alert sends it to. */
function suggestedRoutes(open) {
  return open
    .filter((a) => vehicles.has(a.vehicleId) && chargers.has(a.chargerId))
    .map((a) => ({ severity: a.severity, from: vehicles.get(a.vehicleId), to: chargers.get(a.chargerId) }));
}

// ---- Selecting a vehicle ----------------------------------------------------------------------------

function select(id, { focus = false } = {}) {
  if (!vehicles.has(id)) return;
  selectedId = id;
  const panel = $('detail');
  panel.hidden = false;
  renderDetail(Date.now(), openAlerts()); // fill it in now, so focus lands on a named heading
  // Keep the vehicle in sight: on wide screens the panel floats over the map's right side.
  map.show(id, getComputedStyle(panel).position === 'absolute' ? panel.offsetWidth + 12 : 0);
  if (focus) $('detail-title').focus();
  scheduleRender();
}

$('detail-close').addEventListener('click', () => {
  const id = selectedId;
  selectedId = null;
  $('detail').hidden = true;
  tags.get(id)?.button.focus();
  scheduleRender();
});

// ---- Helpers ----------------------------------------------------------------------------------------

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const laneOf = (status) => (status in STATUS ? status : 'warning');
const isStale = (v, now) => now - v.ts > STALE_MS;
// A no-break space keeps a number and its unit on one line.
const num = (n, unit) => (Number.isFinite(n) ? `${Math.round(n)}${unit.replace(' ', ' ')}` : '–');
const pct = (n) => num(n, '%');
const clock = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const median = (values) => Math.round([...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]);

/** "40 s", "3 min", or with `precise`, "240 ms" and "1.2 s". */
function duration(ms, precise = false) {
  if (precise) return ms < 1000 ? `${Math.max(0, Math.round(ms))} ms` : `${(ms / 1000).toFixed(1)} s`;
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min`;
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
 * Puts the nodes at the start of `container` in this order, moving only the ones out of place (a moved
 * node replays its animations), and keeps keyboard focus where it was. A node that now belongs in another
 * container stays at the end until that container claims it.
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

/** Sets a battery gauge's fill and colour band from a charge in %. */
function setLevel(node, soc) {
  const level = Number.isFinite(soc) ? Math.min(Math.max(soc / 100, 0), 1) : 0;
  node.style.setProperty('--level', String(level));
  node.dataset.band = level <= 0.2 ? 'low' : level <= 0.4 ? 'mid' : 'high';
}

function statusBadge(status) {
  const shown = STATUS[status] ?? { label: String(status ?? 'Unknown'), glyph: '●' };
  return el(
    'span',
    { class: 'status', 'data-status': status in STATUS ? status : 'unknown' },
    el('span', { 'aria-hidden': 'true', text: shown.glyph }),
    shown.label,
  );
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
// Keep "seconds ago" and the reading rate honest when the feed goes quiet.
setInterval(scheduleRender, 1000);
