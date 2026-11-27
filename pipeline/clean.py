"""Stage 1, clean and enrich: drop readings that can't be trusted, then add what the vehicle doesn't send."""
from .fleet import VEHICLES

REQUIRED = ('vehicleId', 'ts', 'lat', 'lon', 'speedKmh', 'socPct', 'packTempC')
LIMITS = {'socPct': (0, 100), 'packTempC': (-20, 90), 'speedKmh': (0, 150),
          'lat': (-90, 90), 'lon': (-180, 180)}


class Cleaner:
    def __init__(self):
        self.last_ts = {}   # vehicle -> timestamp of the last reading let through
        self.dropped = {}   # reason -> count, for the logs and the demo

    def drop(self, reason):
        self.dropped[reason] = self.dropped.get(reason, 0) + 1
        return None

    def process(self, raw):
        """One raw reading in; the clean reading, or None if it was dropped."""
        if not isinstance(raw, dict) or any(raw.get(field) is None for field in REQUIRED):
            return self.drop('missing field')
        vid = raw['vehicleId']
        if vid not in VEHICLES:
            return self.drop('unknown vehicle')
        try:
            values = {field: float(raw[field]) for field in REQUIRED[1:]}
        except (TypeError, ValueError):
            return self.drop('not a number')
        for field, (low, high) in LIMITS.items():
            if not low <= values[field] <= high:
                return self.drop('impossible value')
        if values['ts'] <= self.last_ts.get(vid, 0):
            return self.drop('duplicate or out of order')
        self.last_ts[vid] = values['ts']

        info = VEHICLES[vid]
        return {
            'id': vid,
            'plate': info['plate'],
            'ts': int(values['ts']),
            'lat': values['lat'],
            'lon': values['lon'],
            'speedKmh': round(values['speedKmh']),
            'socPct': round(values['socPct'], 1),
            'packTempC': round(values['packTempC'], 1),
            'currentA': raw.get('currentA'),
            'charging': bool(raw.get('charging')),
            'rangeKm': round(values['socPct'] * info['km_per_pct']),
        }
