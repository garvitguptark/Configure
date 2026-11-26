// Preview data, for building and showing the screen before the pipeline runs.
// This is a fixed script, not a simulation and not the pipeline's data generator: each vehicle loops along
// a set route, the alerts arrive on cue, and the script starts again every 100 seconds. Every value here
// is made up, including the alert wording. In live mode none of this runs.

const TICK_MS = 1000;
const LOOP_S = 100;
/** Vehicles move this many times faster than their speed, so the pins visibly move. */
const SPEEDUP = 8;
/** Range shown for each % of charge. */
const KM_PER_PCT = 1.5;

const CHARGERS = [
  { id: 'CH-IND', name: 'Indiranagar 100 Ft Road', lat: 12.9719, lon: 77.6412, kw: 60, free: 2, total: 4 },
  { id: 'CH-KOR', name: 'Koramangala 5th Block', lat: 12.9345, lon: 77.619, kw: 30, free: 1, total: 2 },
  { id: 'CH-HSR', name: 'HSR Layout Sector 2', lat: 12.9121, lon: 77.6446, kw: 60, free: 3, total: 4 },
  { id: 'CH-WHF', name: 'Whitefield ITPL', lat: 12.9857, lon: 77.7366, kw: 120, free: 4, total: 6 },
  { id: 'CH-ECY', name: 'Electronic City Phase 1', lat: 12.8458, lon: 77.6603, kw: 60, free: 0, total: 4 },
  { id: 'CH-HBL', name: 'Hebbal', lat: 13.0358, lon: 77.597, kw: 30, free: 2, total: 2 },
];

/**
 * Starting state. Plates follow the Karnataka format and are made up. `drain` is % of charge per second;
 * routes are loops of [lat, lon] points. EV-05 goes quiet: its first reading is already 50 s old and it
 * sends nothing until 75 s into each loop, so the screen can show a vehicle that stops reporting.
 */
const FLEET = [
  { id: 'EV-01', plate: 'KA 01 AH 3317', soc: 72, temp: 31, speed: 26, drain: 0.01, route: [[12.9756, 77.605], [12.9857, 77.6057], [12.9763, 77.5929]] },
  { id: 'EV-02', plate: 'KA 51 AD 0982', soc: 54, temp: 33, speed: 24, drain: 0.01, route: [[12.9352, 77.6245], [12.9116, 77.6474], [12.9166, 77.6101]] },
  { id: 'EV-03', plate: 'KA 03 AE 2140', soc: 63, temp: 35, speed: 30, drain: 0.01, route: [[12.9698, 77.75], [12.9569, 77.7011], [12.9915, 77.716]] },
  { id: 'EV-04', plate: 'KA 51 AF 7735', soc: 81, temp: 30, speed: 34, drain: 0.01, route: [[12.8452, 77.6602], [12.89, 77.639], [12.901, 77.623]] },
  { id: 'EV-05', plate: 'KA 50 AC 4410', soc: 46, temp: 32, speed: 22, drain: 0.01, quietUntil: 75, firstAgeS: 50, route: [[13.0358, 77.597], [13.0285, 77.5409], [13.0035, 77.571]] },
  { id: 'EV-06', plate: 'KA 05 AK 1206', soc: 13, temp: 34, speed: 22, drain: 0.01, route: [[12.925, 77.5938], [12.9063, 77.5857], [12.9255, 77.5468]] },
  { id: 'EV-07', plate: 'KA 03 AJ 5528', soc: 35, temp: 36, speed: 0, drain: -0.12, charging: true, route: [[12.9795, 77.6412]] },
  { id: 'EV-08', plate: 'KA 53 AB 6604', soc: 67, temp: 30, speed: 28, drain: 0.01, route: [[12.9817, 77.6286], [12.997, 77.615], [13.025, 77.638]] },
];

/** What happens when, in seconds into each loop. `heatTo` and `rate` move the pack temperature, in °C per second. */
const SCRIPT = [
  { at: 2, id: 'EV-03', heatTo: 58, rate: 0.6 },
  {
    at: 20,
    id: 'EV-03',
    status: 'warning',
    alert: {
      id: 'thermal-ev03',
      kind: 'thermal',
      severity: 'warning',
      title: 'Pack heating up fast',
      detail: 'Pack at 46 °C and climbing about 2 °C a minute on a full load.',
      action: 'Ask the driver to ease off and switch the cabin AC to eco.',
    },
  },
  {
    at: 30,
    id: 'EV-06',
    status: 'critical',
    alert: {
      id: 'stranding-ev06',
      kind: 'stranding',
      severity: 'critical',
      title: "Won't reach a charger",
      detail: 'About 19 km of range left and heading away from every charger. Its next drop is 23 km away.',
      action: 'Send it to Koramangala 5th Block now: 4.8 km, about 14 min, 1 point free.',
      chargerId: 'CH-KOR',
      summary:
        'EV-06 has used charge faster than planned in stop-start traffic, and its last three drops are beyond Banashankari, out of range. Charging at Koramangala now adds about 35 minutes to its round. Running flat would mean a tow and missed deliveries.',
    },
  },
  {
    at: 38,
    id: 'EV-03',
    status: 'critical',
    speed: 0,
    alert: {
      id: 'thermal-ev03',
      kind: 'thermal',
      severity: 'critical',
      title: 'Pack overheating',
      detail: 'Pack at 56 °C. Above 55 °C the cells wear faster and can be damaged.',
      action: 'Stop somewhere safe and let the pack cool. Whitefield ITPL has a service bay, 2.4 km away.',
      chargerId: 'CH-WHF',
      summary:
        "EV-03's pack went from 35 °C to 56 °C in under 20 minutes while drawing high current on a full load. That points to a cooling fault, such as a stuck fan or low coolant. Stopping for about 20 minutes should bring it under 45 °C; driving on risks permanent damage to the cells.",
    },
  },
  { at: 40, id: 'EV-02', drain: 0.03 },
  {
    at: 55,
    id: 'EV-02',
    status: 'warning',
    alert: {
      id: 'drain-ev02',
      kind: 'drain',
      severity: 'warning',
      title: 'Draining faster than usual',
      detail: 'Using about 6% charge an hour, against 4% on similar trips.',
      action: 'Check tyre pressure and cabin AC at the next stop.',
    },
  },
  { at: 70, id: 'EV-03', heatTo: 36, rate: 0.8 },
  { at: 88, id: 'EV-03', status: 'ok', speed: 26, resolve: 'thermal-ev03' },
];

/** Straight-line distance in km; close enough at city scale. */
function distanceKm([lat1, lon1], [lat2, lon2]) {
  const dx = (lon2 - lon1) * 111.32 * Math.cos((lat1 * Math.PI) / 180);
  const dy = (lat2 - lat1) * 110.57;
  return Math.hypot(dx, dy);
}

/** The point `km` along a looping route. */
function pointAlong(route, km) {
  const loop = [...route, route[0]];
  const legs = loop.slice(1).map((point, i) => distanceKm(loop[i], point));
  const total = legs.reduce((sum, leg) => sum + leg, 0);
  let left = total ? km % total : 0;
  for (let i = 0; i < legs.length; i += 1) {
    if (left <= legs[i]) {
      const share = legs[i] ? left / legs[i] : 0;
      return [loop[i][0] + (loop[i + 1][0] - loop[i][0]) * share, loop[i][1] + (loop[i + 1][1] - loop[i][1]) * share];
    }
    left -= legs[i];
  }
  return route[0];
}

/** @param {(event: object) => void} emit */
export function startPreview(emit) {
  let fleet = [];
  let loop = 0;
  let second = 0;
  const alertId = (id) => `${id}-${loop}`;
  const reset = () => {
    fleet = FLEET.map((v) => ({ ...v, km: 0, status: v.charging ? 'charging' : 'ok', heatTo: v.temp, rate: 0.3 }));
  };
  const reading = (v, i) => {
    const [lat, lon] = pointAlong(v.route, v.km);
    const wobble = v.speed ? Math.round(Math.sin(Date.now() / 2500 + i) * 3) : 0;
    return {
      type: 'vehicle',
      id: v.id,
      plate: v.plate,
      ts: Date.now(),
      lat,
      lon,
      speedKmh: Math.max(0, v.speed + wobble),
      socPct: Math.round(v.soc * 10) / 10,
      packTempC: Math.round(v.temp * 10) / 10,
      rangeKm: Math.round(v.soc * KM_PER_PCT),
      status: v.status,
    };
  };
  const play = (cue) => {
    const v = fleet.find((vehicle) => vehicle.id === cue.id);
    for (const key of ['status', 'speed', 'drain', 'heatTo', 'rate']) if (key in cue) v[key] = cue[key];
    if (cue.alert) emit({ type: 'alert', ...cue.alert, id: alertId(cue.alert.id), vehicleId: cue.id, ts: Date.now() });
    if (cue.resolve) emit({ type: 'resolved', id: alertId(cue.resolve), ts: Date.now() });
  };

  reset();
  const first = fleet.map((v, i) => ({ ...reading(v, i), ts: Date.now() - (v.firstAgeS ?? 0) * 1000 }));
  emit({ type: 'snapshot', chargers: CHARGERS, vehicles: first, alerts: [] });
  setInterval(() => {
    second += 1;
    if (second >= LOOP_S) {
      for (const cue of SCRIPT) if (cue.alert) emit({ type: 'resolved', id: alertId(cue.alert.id), ts: Date.now() });
      loop += 1;
      second = 0;
      reset();
    }
    for (const cue of SCRIPT) if (cue.at === second) play(cue);
    fleet.forEach((v, i) => {
      v.km += (v.speed * SPEEDUP) / 3600;
      v.soc = Math.min(100, Math.max(1, v.soc - v.drain));
      v.temp += Math.max(-v.rate, Math.min(v.rate, v.heatTo - v.temp));
      if (second < (v.quietUntil ?? 0)) return; // this vehicle isn't reporting right now
      emit(reading(v, i));
    });
  }, TICK_MS);
}
