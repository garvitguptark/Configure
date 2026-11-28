"""Stage 3, range and charger check, and the last stage: decide each vehicle's status and publish events.

It adds its own alert (low charge, heading away from the chargers) to the battery alerts that arrive with each
reading, then compares the result with what it last published for that vehicle. Out go events in the
dashboard's contract (README, "Event contract"): `vehicle` for every reading, `alert` when an alert opens or
escalates (with the numbers at that moment) and again every minute while it is open, so a screen or bridge
that connects later still learns about it; `resolved` when one closes.
"""
from collections import deque

from .alerts import AlertBook, SEVERITY
from .fleet import chargers_by_road_km, minutes_at_city_speed

LOW_KM, CRITICAL_KM, CLEAR_KM = 30, 25, 33
HEADING_WINDOW_MS = 30_000
RESEND_MS = 60_000  # repeat open alerts this often; the dashboard treats a repeat as no change
AWAY_KM = 0.2   # further from the nearest free charger by at least this much over the window = heading away
ALERT_FIELDS = ('id', 'vehicleId', 'ts', 'kind', 'severity', 'title', 'detail', 'action', 'chargerId')


class RangeCheck:
    def __init__(self):
        self.track = {}       # vehicle -> deque of (ts, road km to its nearest free charger)
        self.book = AlertBook()
        self.published = {}   # vehicle -> {alert id: severity}
        self.sent_at = {}     # alert id -> ts it was last sent

    def process(self, reading):
        vid, ts = reading['id'], reading['ts']
        stranding = self.stranding(reading)
        self.book.update(vid, 'stranding', stranding, ts,
                         clear=reading['charging'] or reading['rangeKm'] >= CLEAR_KM, clear_for_ms=10_000)
        alerts = reading.get('alerts', []) + self.book.for_vehicle(vid)

        worst = max((SEVERITY[a['severity']] for a in alerts), default=0)
        status = {2: 'critical', 1: 'warning'}.get(worst, 'charging' if reading['charging'] else 'ok')
        vehicle = {k: reading[k] for k in ('id', 'plate', 'ts', 'lat', 'lon', 'speedKmh', 'socPct', 'packTempC', 'rangeKm')}
        events = [{'type': 'vehicle', **vehicle, 'status': status}]

        before = self.published.get(vid, {})
        now = {a['id']: a['severity'] for a in alerts}
        for a in alerts:
            if before.get(a['id']) != now[a['id']] or ts - self.sent_at.get(a['id'], ts) >= RESEND_MS:
                self.sent_at[a['id']] = ts
                events.append({'type': 'alert', **{k: a[k] for k in ALERT_FIELDS if k in a}})
        for gone in before.keys() - now.keys():
            events.append({'type': 'resolved', 'id': gone, 'ts': ts})
            self.sent_at.pop(gone, None)
        self.published[vid] = now
        return events

    def stranding(self, r):
        if r['charging'] or r['rangeKm'] >= LOW_KM:
            self.track.pop(r['id'], None)
            return None
        nearest = chargers_by_road_km(r['lat'], r['lon'])
        if not nearest:
            return None
        road_km, charger = nearest[0]
        track = self.track.setdefault(r['id'], deque())
        track.append((r['ts'], road_km))
        while track and track[0][0] < r['ts'] - HEADING_WINDOW_MS:
            track.popleft()
        away = road_km - track[0][1] >= AWAY_KM

        go = (f'{charger["name"]}: {road_km:.1f} km, about {minutes_at_city_speed(road_km)} min, '
              f'{charger["free"]} point{"s" if charger["free"] != 1 else ""} free.')
        alert = {'kind': 'stranding', 'vehicleId': r['id'], 'chargerId': charger['id']}
        if away and r['rangeKm'] < CRITICAL_KM:
            alert.update(severity='critical', title='Low charge, heading away from chargers',
                         detail=(f'About {r["rangeKm"]} km of range left, and driving away from the nearest free charger, '
                                 f'now {road_km:.1f} km off.'),
                         action=f'Send it to {go}')
        else:
            alert.update(severity='warning', title='Low charge',
                         detail=f'About {r["rangeKm"]} km of range left.',
                         action=f'Plan a charge at {go}')
        return alert
