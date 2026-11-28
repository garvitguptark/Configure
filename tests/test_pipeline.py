"""Runs the generator and the three stages in memory, without Kafka, over simulated time.
Run with: python3 -m unittest discover tests"""
import unittest

from pipeline.battery import BatteryCheck
from pipeline.clean import Cleaner
from pipeline.generator import Generator
from pipeline.range_check import RangeCheck

START = 1_800_000_000_000


def run(seconds, loop_s=120):
    gen, clean, battery, rng = Generator(loop_s), Cleaner(), BatteryCheck(), RangeCheck()
    events = []
    for second in range(seconds):
        for raw in gen.tick(START + second * 1000):
            reading = clean.process(raw)
            if reading:
                for event in rng.process(battery.process(reading)):
                    events.append((second, event))
    return events, clean


class PipelineTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.events, cls.cleaner = run(120)

    def alerts(self, vehicle, kind):
        return [(s, e) for s, e in self.events if e['type'] == 'alert' and e['vehicleId'] == vehicle and e['kind'] == kind]

    def test_clean_drops_every_bad_reading(self):
        self.assertEqual(self.cleaner.dropped, {'duplicate or out of order': 2, 'impossible value': 1, 'missing field': 1})

    def test_overheating_pack_warns_escalates_then_resolves(self):
        thermal = self.alerts('EV-03', 'thermal')
        severities = [e['severity'] for _, e in thermal]
        self.assertEqual(severities[0], 'warning')
        self.assertIn('critical', severities)
        self.assertEqual(len({e['id'] for _, e in thermal}), 1, 'one alert id for the whole episode')
        critical = next(e for _, e in thermal if e['severity'] == 'critical')
        self.assertEqual(critical['title'], 'Pack overheating')
        self.assertTrue(critical['chargerId'])
        resolved = [s for s, e in self.events if e['type'] == 'resolved' and e['id'] == thermal[0][1]['id']]
        self.assertEqual(len(resolved), 1)
        self.assertLess(thermal[0][0], resolved[0])

    def test_low_vehicle_heading_away_gets_a_charger(self):
        stranding = self.alerts('EV-06', 'stranding')
        self.assertTrue(any(e['severity'] == 'critical' for _, e in stranding))
        self.assertTrue(all(e['chargerId'] for _, e in stranding))
        self.assertIn('Send it to', next(e for _, e in stranding if e['severity'] == 'critical')['action'])

    def test_open_alerts_are_repeated_every_minute(self):
        seconds = [s for s, e in self.alerts('EV-06', 'stranding') if e['severity'] == 'critical']
        self.assertTrue(any(b - a == 60 for a, b in zip(seconds, seconds[1:])), seconds)

    def test_fast_drain_is_flagged(self):
        drain = self.alerts('EV-02', 'drain')
        self.assertTrue(drain)
        self.assertGreaterEqual(drain[0][0], 40, 'only after the drain starts')

    def test_healthy_and_charging_vehicles_stay_quiet(self):
        for vehicle in ('EV-01', 'EV-04', 'EV-07', 'EV-08'):
            self.assertFalse([e for _, e in self.events if e['type'] == 'alert' and e['vehicleId'] == vehicle], vehicle)
        statuses = {e['status'] for _, e in self.events if e['type'] == 'vehicle' and e['id'] == 'EV-07'}
        self.assertEqual(statuses, {'charging'})

    def test_quiet_vehicle_sends_nothing_while_quiet(self):
        seconds = [s for s, e in self.events if e['type'] == 'vehicle' and e['id'] == 'EV-05']
        self.assertFalse([s for s in seconds if 1 <= s < 85])

    def test_vehicle_events_match_the_dashboard_contract(self):
        vehicle = next(e for _, e in self.events if e['type'] == 'vehicle')
        self.assertEqual(set(vehicle), {'type', 'id', 'plate', 'ts', 'lat', 'lon', 'speedKmh', 'socPct',
                                        'packTempC', 'rangeKm', 'status'})


if __name__ == '__main__':
    unittest.main()
