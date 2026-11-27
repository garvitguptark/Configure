"""Open alerts for one check: stable ids, severity that only goes up, and a wait before an alert clears."""
SEVERITY = {'warning': 1, 'critical': 2}


class AlertBook:
    def __init__(self):
        self.open = {}          # (vehicle, kind) -> alert
        self.clear_since = {}
        self.episodes = {}

    def update(self, vid, kind, found, ts, clear, clear_for_ms):
        """`found`: the alert this reading calls for, or None. `clear`: whether the reading counts toward
        closing an open alert, which closes after `clear_for_ms` of such readings."""
        key = (vid, kind)
        current = self.open.get(key)
        if found:
            self.clear_since.pop(key, None)
            if current is None:
                self.episodes[key] = self.episodes.get(key, 0) + 1
                self.open[key] = {**found, 'id': f'{kind}-{vid.lower()}-{self.episodes[key]}', 'ts': ts}
            elif SEVERITY[found['severity']] >= SEVERITY[current['severity']]:
                # Same or higher severity: take the latest wording, keep the id. ts marks the last escalation.
                escalated = SEVERITY[found['severity']] > SEVERITY[current['severity']]
                self.open[key] = {**found, 'id': current['id'], 'ts': ts if escalated else current['ts']}
        elif current is not None and clear:
            since = self.clear_since.setdefault(key, ts)
            if ts - since >= clear_for_ms:
                del self.open[key]
                del self.clear_since[key]
        else:
            self.clear_since.pop(key, None)

    def for_vehicle(self, vid):
        return [alert for (v, _), alert in self.open.items() if v == vid]
