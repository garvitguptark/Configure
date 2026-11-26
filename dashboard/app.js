// Battery Guardian: the control-room screen for an EV fleet.
// The Condense pipeline does the work: it cleans the readings, spots battery trouble, checks range against
// chargers and raises the alerts. This page only shows what the pipeline sends, so it computes no alerts.
import { connect } from './feed.js';
import { createMap } from './map.js';

/** The sparklines show this much history. */
const HISTORY_MS = 10 * 60_000;
/** A vehicle silent for this long is greyed out and no longer counted as reporting. */
const STALE_MS = 60_000;
/** Resolved alerts beyond this many are dropped, oldest first. */
const MAX_ALERTS = 50;
/** The events-per-second figure averages over this window. */
const RATE_WINDOW_MS = 10_000;
const TITLE = document.title;

/** How each vehicle status is shown. `rank` orders the fleet table, riskiest first. */
const STATUS = {
  critical: { label: 'Needs action', glyph: '◆', rank: 0 },
  warning: { label: 'Watch', glyph: '▲', rank: 1 },
  charging: { label: 'Charging', glyph: '⚡', rank: 2 },
  ok: { label: 'OK', glyph: '●', rank: 3 },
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
const arrivals = []; // when each event arrived, for events per second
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
    acked: escalated ? false : (previous?.acked ?? false), // an escalation needs a fresh look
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

function toggleAck(id) {
  const alert = alerts.get(id);
  if (!alert) return;
  alert.acked = !alert.acked;
  alertsChanged = true;
  scheduleRender();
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
  renderFeed(now);
  renderKpis(now);
  renderFleet(now);
  renderAlerts();
  renderDetail(now);
  map.update([...vehicles.values()], suggestedRoutes(), selectedId);
}

function renderFeed(now) {
  $('feed').dataset.state = feedState;
  $('feed-label').textContent = FEED_LABEL[feedState];
  while (arrivals.length && arrivals[0] < now - RATE_WINDOW_MS) arrivals.shift();
  // Until a full window has passed, average over the time since the first event instead.
  const seconds = Math.max(arrivals.length ? (now - arrivals[0]) / 1000 : 0, 1);
  const stats = [`${(arrivals.length / seconds).toFixed(1)} events/s`];
  if (feedState === 'live' && lags.length) stats.push(`${median(lags)} ms sensor to screen`);
  $('feed-stats').textContent = stats.join(' · ');
}

function renderKpis(now) {
  const reporting = [...vehicles.values()].filter((v) => !isStale(v, now));
  const critical = reporting.filter((v) => v.status === 'critical').length;
  const warning = reporting.filter((v) => v.status === 'warning').length;
  $('kpi-live').textContent = String(reporting.length);
  setHot('kpi-critical', critical);
  setHot('kpi-warning', warning);
  const charges = reporting.map((v) => v.socPct).filter(Number.isFinite);
  $('kpi-charge').textContent = charges.length ? pct(charges.reduce((a, b) => a + b, 0) / charges.length) : '–';
  document.title = critical ? `(${critical}) ${TITLE}` : TITLE;
}

function setHot(id, count) {
  $(id).textContent = String(count);
  $(id).closest('.kpi').toggleAttribute('data-hot', count > 0);
}

/** @type {Map<string, { tr: HTMLTableRowElement, button: HTMLButtonElement, cells: Record<string, HTMLElement> }>} */
const rows = new Map();

function renderFleet(now) {
  const sorted = [...vehicles.values()].sort(
    (a, b) => (STATUS[a.status]?.rank ?? 9) - (STATUS[b.status]?.rank ?? 9) || a.id.localeCompare(b.id),
  );
  for (const vehicle of sorted) updateRow(rows.get(vehicle.id) ?? createRow(vehicle.id), vehicle, now);
  placeInOrder($('fleet-body'), sorted.map((v) => rows.get(v.id).tr));
}

function createRow(id) {
  const button = el('button', { class: 'link', type: 'button', text: id });
  button.addEventListener('click', () => select(id, { focus: true }));
  const cells = { status: el('td'), charge: el('td'), range: el('td'), temp: el('td'), speed: el('td'), seen: el('td') };
  const tr = el('tr', {}, el('th', { scope: 'row' }, button), ...Object.values(cells));
  const row = { tr, button, cells };
  rows.set(id, row);
  return row;
}

function updateRow({ tr, button, cells }, v, now) {
  const selected = v.id === selectedId;
  tr.classList.toggle('is-selected', selected);
  tr.toggleAttribute('data-stale', isStale(v, now));
  if (selected) button.setAttribute('aria-current', 'true');
  else button.removeAttribute('aria-current');
  cells.status.replaceChildren(statusBadge(v.status));
  cells.charge.replaceChildren(chargeBar(v.socPct), pct(v.socPct));
  cells.range.textContent = num(v.rangeKm, ' km');
  cells.temp.textContent = num(v.packTempC, ' °C');
  cells.speed.textContent = num(v.speedKmh, ' km/h');
  cells.seen.textContent = ago(v.ts, now);
}

/** @type {Map<string, Record<string, HTMLElement>>} */
const alertItems = new Map();

function renderAlerts() {
  if (!alertsChanged) return;
  alertsChanged = false;
  // Open alerts first, the most severe on top, then the newest.
  const sorted = [...alerts.values()].sort(
    (a, b) =>
      Number(Boolean(a.resolvedAt)) - Number(Boolean(b.resolvedAt)) ||
      SEVERITY[a.severity].rank - SEVERITY[b.severity].rank ||
      b.ts - a.ts,
  );
  for (const [id, item] of alertItems) {
    if (alerts.has(id)) continue;
    item.li.remove();
    alertItems.delete(id);
  }
  for (const alert of sorted) updateAlert(alertItems.get(alert.id) ?? createAlert(alert.id), alert);
  placeInOrder($('alert-list'), sorted.map((a) => alertItems.get(a.id).li));
  const open = sorted.filter((a) => !a.resolvedAt).length;
  $('alert-count').textContent = open ? `${open} open` : '';
  $('alerts-empty').hidden = sorted.length > 0;
}

function createAlert(id) {
  const item = {
    sev: el('span', { class: 'sev' }),
    title: el('h3', { class: 'alert-title' }),
    time: el('time', { class: 'alert-time' }),
    detail: el('p', { class: 'alert-detail' }),
    action: el('p', { class: 'alert-action' }),
    why: el('details', { class: 'alert-why' }),
    whyText: el('p'),
    show: el('button', { class: 'btn', type: 'button', text: 'Show on map' }),
    ack: el('button', { class: 'btn', type: 'button', text: 'Acknowledge' }),
    state: el('p', { class: 'alert-state' }),
  };
  item.why.append(el('summary', { text: 'Why? AI summary' }), item.whyText);
  item.li = el(
    'li',
    { class: 'alert' },
    el('div', { class: 'alert-head' }, item.sev, item.title, item.time),
    item.detail,
    item.action,
    item.why,
    el('div', { class: 'alert-actions' }, item.show, item.ack),
    item.state,
  );
  item.show.addEventListener('click', () => {
    const vehicleId = alerts.get(id)?.vehicleId;
    if (!vehicles.has(vehicleId)) return;
    select(vehicleId);
    $('map').scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  });
  item.ack.addEventListener('click', () => toggleAck(id));
  item.li.addEventListener('animationend', () => item.li.classList.remove('is-new'));
  alertItems.set(id, item);
  return item;
}

function updateAlert(item, alert) {
  const severity = SEVERITY[alert.severity];
  item.li.dataset.severity = alert.severity;
  item.li.dataset.state = alert.resolvedAt ? 'resolved' : alert.acked ? 'acknowledged' : 'open';
  if (alert.fresh) {
    alert.fresh = false;
    item.li.classList.remove('is-new');
    void item.li.offsetWidth; // restart the arrival animation when an alert escalates
    item.li.classList.add('is-new');
  }
  item.sev.replaceChildren(el('span', { 'aria-hidden': 'true', text: severity.glyph }), ` ${severity.label}`);
  item.title.textContent = alert.title ?? 'Alert';
  item.time.dateTime = new Date(alert.ts).toISOString();
  item.time.textContent = clock(alert.ts);
  item.detail.replaceChildren(el('strong', { text: alert.vehicleId ?? 'Unknown vehicle' }), alert.detail ? ` · ${alert.detail}` : '');
  item.action.hidden = !alert.action;
  item.action.replaceChildren(el('strong', { text: 'Next step: ' }), alert.action ?? '');
  item.why.hidden = !alert.summary;
  item.whyText.textContent = alert.summary ?? '';
  item.ack.hidden = Boolean(alert.resolvedAt);
  item.ack.setAttribute('aria-pressed', String(Boolean(alert.acked)));
  item.state.hidden = !alert.resolvedAt;
  item.state.textContent = alert.resolvedAt ? `Resolved at ${clock(alert.resolvedAt)}` : '';
}

function renderDetail(now) {
  const v = vehicles.get(selectedId);
  if (!v) return;
  $('detail-title').textContent = v.id;
  $('detail-status').replaceChildren(statusBadge(v.status), ` · last reading ${ago(v.ts, now)}`);
  $('detail-charge').textContent = pct(v.socPct);
  $('detail-range').textContent = num(v.rangeKm, ' km');
  $('detail-temp').textContent = num(v.packTempC, ' °C');
  $('detail-speed').textContent = num(v.speedKmh, ' km/h');
  for (const spark of SPARKS) drawSpark(spark, v.history);
  const open = [...alerts.values()].filter((a) => a.vehicleId === v.id && !a.resolvedAt);
  $('detail-alerts').textContent = open.length ? `Open alerts: ${open.map((a) => a.title).join('; ')}` : 'No open alerts.';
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
  caption.textContent = `${label} since ${clock(first.ts)}: ${num(first[key], unit)} → ${num(last[key], unit)}`;
}

/** Dashed lines from each vehicle with an open alert to the charger the alert sends it to. */
function suggestedRoutes() {
  return [...alerts.values()]
    .filter((a) => !a.resolvedAt && vehicles.has(a.vehicleId) && chargers.has(a.chargerId))
    .map((a) => ({ severity: a.severity, from: vehicles.get(a.vehicleId), to: chargers.get(a.chargerId) }));
}

// ---- Selecting a vehicle ----------------------------------------------------------------------------

function select(id, { focus = false } = {}) {
  if (!vehicles.has(id)) return;
  selectedId = id;
  const panel = $('detail');
  panel.hidden = false;
  renderDetail(Date.now()); // fill it in now, so focus lands on a named heading
  // Keep the vehicle in sight: on wide screens the panel floats over the map's right side.
  map.show(id, getComputedStyle(panel).position === 'absolute' ? panel.offsetWidth + 12 : 0);
  if (focus) $('detail-title').focus();
  scheduleRender();
}

$('detail-close').addEventListener('click', () => {
  const id = selectedId;
  selectedId = null;
  $('detail').hidden = true;
  rows.get(id)?.button.focus();
  scheduleRender();
});

// ---- Helpers ----------------------------------------------------------------------------------------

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

/** Puts the nodes in this order, moving them only if the order changed, and keeps keyboard focus where it was. */
function placeInOrder(container, nodes) {
  const current = container.children;
  if (nodes.length === current.length && nodes.every((node, i) => current[i] === node)) return;
  const focused = document.activeElement;
  container.append(...nodes);
  if (focused instanceof HTMLElement && focused !== document.activeElement && container.contains(focused)) {
    focused.focus({ preventScroll: true });
  }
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

function chargeBar(soc) {
  const level = Number.isFinite(soc) ? Math.min(Math.max(soc / 100, 0), 1) : 0;
  const band = level <= 0.2 ? 'low' : level <= 0.4 ? 'mid' : 'high';
  return el('span', { class: 'bar', 'data-band': band, 'aria-hidden': 'true', vars: { '--level': level } }, el('span', { class: 'bar-fill' }));
}

function announce(message) {
  $('announcer').textContent = message;
}

const isStale = (v, now) => now - v.ts > STALE_MS;
const num = (n, unit) => (Number.isFinite(n) ? `${Math.round(n)}${unit}` : '–');
const pct = (n) => num(n, '%');
const clock = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const median = (values) => Math.round([...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]);

function ago(ts, now) {
  const seconds = Math.max(0, Math.round((now - ts) / 1000));
  if (seconds < 60) return `${seconds} s ago`;
  return seconds < 3600 ? `${Math.floor(seconds / 60)} min ago` : clock(ts);
}

// ---- Start ------------------------------------------------------------------------------------------

connect(handle, (state) => {
  feedState = state;
  $('preview-note').hidden = state !== 'preview';
  scheduleRender();
});
// Keep "seconds ago" and the event rate honest when the feed goes quiet.
setInterval(scheduleRender, 1000);
