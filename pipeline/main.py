"""Runs one pipeline stage, chosen by the STAGE environment variable: generator, clean, battery, range, forward or bridge."""
import logging
import os

from . import kafka_io


def main():
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(levelname)s %(message)s')
    stage = os.environ.get('STAGE', '')
    if stage == 'generator':
        from .generator import Generator
        gen = Generator(loop_s=int(os.environ.get('LOOP_S', '120')))
        kafka_io.run_source(gen.tick)
    elif stage == 'clean':
        from .clean import Cleaner
        cleaner = Cleaner()
        kafka_io.run_transform(cleaner.process, stats=lambda: f'dropped {cleaner.dropped or "none"}')
    elif stage == 'battery':
        from .battery import BatteryCheck
        check = BatteryCheck()
        kafka_io.run_transform(check.process, stats=lambda: f'open alerts {len(check.book.open)}')
    elif stage == 'range':
        from .range_check import RangeCheck
        check = RangeCheck()
        kafka_io.run_transform(check.process, stats=lambda: f'open alerts {len(check.book.open)}')
    elif stage == 'forward':
        kafka_io.run_forward()
    elif stage == 'bridge':
        from . import bridge
        bridge.run()
    else:
        raise SystemExit('Set STAGE to generator, clean, battery, range, forward or bridge')


if __name__ == '__main__':
    main()
