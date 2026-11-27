"""Stage 2, battery check: watch each vehicle's pack temperature and charge use, and raise battery alerts.

Every reading goes out again with `alerts`: the battery alerts open for that vehicle right now. An alert keeps
its id while it lasts, its severity only goes up, and it disappears from the list once the condition has
cleared for a while. The last stage turns those changes into alert and resolved events.
"""
from collections import deque

from .alerts import AlertBook
from .fleet import chargers_by_road_km

WINDOW_MS = 10 * 60 * 1000
WARM_C, HOT_C, CRITICAL_C = 45.0, 50.0, 55.0
RISE_C, RISE_WINDOW_MS = 3.0, 60_000   # rising this much within this window counts as heating fast
COOL_FOR_MS = 20_000                   # must stay under WARM_C this long before the alert is over
NORMAL_DRAIN_PCT_MIN = 0.6             # usual charge use, % per minute
DRAIN_FACTOR, DRAIN_CLEAR = 1.8, 1.3   # raise above this many times normal, clear below this
DRAIN_WINDOW_MS, DRAIN_MIN_SPAN_MS = 60_000, 45_000


def span_text(ms):
    seconds = round(ms / 1000)
    return f'{round(seconds / 60)} min' if seconds >= 90 else f'{seconds} s'


class BatteryCheck:
    def __init__(self):
        self.history = {}   # vehicle -> deque of (ts, packTempC, socPct)
        self.book = AlertBook()

    def process(self, reading):
        vid, ts = reading['id'], reading['ts']
        hist = self.history.setdefault(vid, deque())
        hist.append((ts, reading['packTempC'], reading['socPct']))
        while hist and hist[0][0] < ts - WINDOW_MS:
            hist.popleft()

        self.book.update(vid, 'thermal', self.thermal(reading, hist), ts,
                         clear=reading['packTempC'] < WARM_C, clear_for_ms=COOL_FOR_MS)
        drain, cleared = self.drain(reading, hist)
        self.book.update(vid, 'drain', drain, ts, clear=cleared, clear_for_ms=30_000)
        return {**reading, 'alerts': self.book.for_vehicle(vid)}

    @staticmethod
    def thermal(r, hist):
        temp = r['packTempC']
        recent = [h for h in hist if h[0] >= r['ts'] - RISE_WINDOW_MS]
        rise = temp - min(h[1] for h in recent)
        if temp >= CRITICAL_C:
            severity = 'critical'
        elif temp >= HOT_C or (temp >= WARM_C and rise >= RISE_C):
            severity = 'warning'
        else:
            return None
        coolest = min(hist, key=lambda h: h[1])
        trend = (f', up {temp - coolest[1]:.0f} °C in the last {span_text(r["ts"] - coolest[0])}'
                 if temp - coolest[1] >= 2 else '')
        alert = {'kind': 'thermal', 'severity': severity, 'vehicleId': r['id']}
        if severity == 'critical':
            road_km, bay = chargers_by_road_km(r['lat'], r['lon'], free_only=False)[0]
            alert.update(
                title='Pack overheating',
                detail=f'Pack at {temp:.0f} °C{trend}. Above {CRITICAL_C:.0f} °C the cells wear faster and can be damaged.',
                action=f'Stop somewhere safe and let the pack cool. {bay["name"]} is {road_km:.1f} km away.',
                chargerId=bay['id'])
        else:
            alert.update(
                title='Pack heating up fast',
                detail=f'Pack at {temp:.0f} °C{trend}.',
                action='Ask the driver to ease off and switch the cabin AC to eco.')
        return alert

    @staticmethod
    def drain(r, hist):
        """Returns (alert or None, whether the condition counts as cleared)."""
        if r.get('charging'):
            return None, True
        window = [h for h in hist if h[0] >= r['ts'] - DRAIN_WINDOW_MS]
        span = window[-1][0] - window[0][0]
        if span < DRAIN_MIN_SPAN_MS:
            return None, False
        per_min = (window[0][2] - window[-1][2]) / (span / 60_000)
        ratio = per_min / NORMAL_DRAIN_PCT_MIN
        if ratio < DRAIN_FACTOR:
            return None, ratio < DRAIN_CLEAR
        return {
            'kind': 'drain', 'severity': 'warning', 'vehicleId': r['id'],
            'title': 'Draining faster than usual',
            'detail': f'Using about {per_min:.1f}% charge a minute, against {NORMAL_DRAIN_PCT_MIN:.1f}% normally.',
            'action': 'Check tyre pressure and cabin AC at the next stop.',
        }, False
