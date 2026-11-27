"""The data generator: eight made-up delivery vans in Bengaluru, one reading per vehicle per second.

It sends what a vehicle's telematics unit would send (position, speed, charge, pack temperature, current) and
nothing else: no statuses, no alerts. Deciding what is wrong is the pipeline's job.

The scenario repeats every `loop_s` seconds so a demo always shows the same story:
- EV-03 develops a cooling fault: its pack heats past 55 °C, then the driver stops and it cools down.
- EV-06 is low on charge and driving away from the chargers.
- EV-02 starts draining charge three times faster than usual.
- EV-05 stops reporting for a while.
- EV-07 is charging.
A few bad readings are mixed in on purpose (a duplicate, one out of order, impossible values, a missing
field) so the clean stage has something to catch. Everything here is synthetic.
"""
import math

from .fleet import distance_km

# Vehicles move this many times faster than their speed, so the pins visibly move on the map.
SPEEDUP = 8

FLEET = [
    # soc: %, temp: °C, speed: km/h, drain: % of charge per second, route: loop of (lat, lon)
    {'id': 'EV-01', 'soc': 72, 'temp': 31, 'speed': 26, 'drain': 0.01, 'route': [(12.9756, 77.605), (12.9857, 77.6057), (12.9763, 77.5929)]},
    {'id': 'EV-02', 'soc': 54, 'temp': 33, 'speed': 24, 'drain': 0.01, 'route': [(12.9352, 77.6245), (12.9116, 77.6474), (12.9166, 77.6101)]},
    {'id': 'EV-03', 'soc': 63, 'temp': 35, 'speed': 30, 'drain': 0.01, 'route': [(12.9698, 77.75), (12.9569, 77.7011), (12.9915, 77.716)]},
    {'id': 'EV-04', 'soc': 81, 'temp': 30, 'speed': 34, 'drain': 0.01, 'route': [(12.8452, 77.6602), (12.89, 77.639), (12.901, 77.623)]},
    {'id': 'EV-05', 'soc': 46, 'temp': 32, 'speed': 22, 'drain': 0.01, 'route': [(13.0358, 77.597), (13.0285, 77.5409), (13.0035, 77.571)]},
    # EV-06 drives a straight line away from the chargers (out and back once per loop).
    {'id': 'EV-06', 'soc': 13, 'temp': 34, 'speed': 22, 'drain': 0.01, 'route': [(12.9300, 77.6050), (12.8900, 77.5300)]},
    {'id': 'EV-07', 'soc': 35, 'temp': 36, 'speed': 0, 'drain': -0.12, 'charging': True, 'route': [(12.9719, 77.6405)]},
    {'id': 'EV-08', 'soc': 67, 'temp': 30, 'speed': 28, 'drain': 0.01, 'route': [(12.9817, 77.6286), (12.997, 77.615), (13.025, 77.638)]},
]

# Seconds into each loop -> changes to one vehicle. heat_to and rate (°C per second) move the pack temperature.
SCRIPT = [
    (2, 'EV-03', {'heat_to': 58, 'rate': 0.35}),       # cooling fault: the pack starts heating
    (40, 'EV-02', {'drain': 0.03}),                    # EV-02 starts draining three times faster
    (75, 'EV-03', {'speed': 0, 'heat_to': 34, 'rate': 0.8}),  # the driver stops and the pack cools
    (110, 'EV-03', {'speed': 26}),                     # back on the road
]

# Vehicles that go quiet: (vehicle, from second, until second). EV-05 sends one reading, then nothing for a while.
QUIET = [('EV-05', 1, 85)]

# Bad readings mixed in on purpose, by second into the loop.
FAULTS = {12: 'duplicate', 25: 'out_of_order', 47: 'impossible', 63: 'missing_field'}


def point_along(route, km):
    """The point `km` along a looping route."""
    loop = route + [route[0]]
    legs = [distance_km(*loop[i], *loop[i + 1]) for i in range(len(route))]
    total = sum(legs)
    left = km % total if total else 0
    for i, leg in enumerate(legs):
        if left <= leg:
            share = left / leg if leg else 0
            return (loop[i][0] + (loop[i + 1][0] - loop[i][0]) * share,
                    loop[i][1] + (loop[i + 1][1] - loop[i][1]) * share)
        left -= leg
    return route[0]


class Generator:
    def __init__(self, loop_s=120):
        self.loop_s = loop_s
        self.second = 0
        self.seq = 0
        self.reset()

    def reset(self):
        self.fleet = [dict(v, km=0.0, heat_to=v['temp'], rate=0.3) for v in FLEET]

    def reading(self, v, ts_ms):
        self.seq += 1
        lat, lon = point_along(v['route'], v['km'])
        # Current draw follows speed and load; negative while charging.
        current = -80.0 if v.get('charging') else round(20 + v['speed'] * 4.5 + (v['temp'] - 30) * 2, 1)
        wobble = round(math.sin(ts_ms / 2500 + self.seq) * 3) if v['speed'] else 0
        return {
            'vehicleId': v['id'],
            'ts': ts_ms,
            'seq': self.seq,
            'lat': round(lat, 6),
            'lon': round(lon, 6),
            'speedKmh': max(0, v['speed'] + wobble),
            'socPct': round(v['soc'], 1),
            'packTempC': round(v['temp'], 1),
            'currentA': current,
            'charging': bool(v.get('charging')),
        }

    def tick(self, ts_ms):
        """Advance one second and return the readings to send, bad ones included."""
        if self.second >= self.loop_s:
            self.second = 0
            self.reset()
        for at, vid, change in SCRIPT:
            if at == self.second:
                next(v for v in self.fleet if v['id'] == vid).update(change)

        out = []
        for v in self.fleet:
            v['km'] += v['speed'] * SPEEDUP / 3600
            v['soc'] = min(100.0, max(1.0, v['soc'] - v['drain']))
            v['temp'] += max(-v['rate'], min(v['rate'], v['heat_to'] - v['temp']))
            if any(vid == v['id'] and start <= self.second < end for vid, start, end in QUIET):
                continue
            out.append(self.reading(v, ts_ms))

        fault = FAULTS.get(self.second)
        if fault and out:
            out.append(self.bad_reading(fault, out[0]))
        self.second += 1
        return out

    @staticmethod
    def bad_reading(kind, good):
        bad = dict(good)
        if kind == 'out_of_order':
            bad['ts'] -= 5000
            bad['seq'] -= 5
        elif kind == 'impossible':
            bad['socPct'] = 140.0
            bad['packTempC'] = 250.0
        elif kind == 'missing_field':
            del bad['packTempC']
        return bad  # 'duplicate': an exact copy
