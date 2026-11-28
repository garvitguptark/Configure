"""Kafka plumbing shared by every stage. All connection settings come from environment variables, which are
set on each deployment in Condense; nothing secret is in the code or the image."""
import json
import logging
import os
import signal
import time
import urllib.request

from confluent_kafka import Consumer, KafkaException, Producer

log = logging.getLogger('pipeline')


def env(name, default=None):
    value = (os.environ.get(name) or '').strip() or default   # values pasted into forms often carry a stray space
    if value in (None, ''):
        raise SystemExit(f'Missing environment variable {name}')
    return value


def connection():
    return {
        'bootstrap.servers': env('BOOTSTRAP_SERVERS'),
        'security.protocol': env('SECURITY_PROTOCOL', 'SASL_PLAINTEXT'),
        'sasl.mechanism': env('SASL_MECHANISM', 'SCRAM-SHA-512'),
        'sasl.username': env('SASL_USERNAME'),
        'sasl.password': env('SASL_PASSWORD'),
        # The shared cluster can drop connections; librdkafka reconnects with these back-offs.
        'reconnect.backoff.ms': 500,
        'reconnect.backoff.max.ms': 10_000,
    }


def producer():
    return Producer({**connection(), 'linger.ms': 50, 'acks': 'all', 'enable.idempotence': True})


def send(prod, topic, record):
    key = record.get('vehicleId') or record.get('id')
    prod.produce(topic, key=key.encode() if key else None, value=json.dumps(record, separators=(',', ':')).encode(),
                 on_delivery=_report)
    prod.poll(0)


def _report(err, msg):
    if err:
        log.warning('Delivery failed for %s: %s', msg.topic(), err)


class Stopper:
    """Stops the loop cleanly when the container is asked to stop."""
    def __init__(self):
        self.stop = False
        signal.signal(signal.SIGTERM, self.handle)
        signal.signal(signal.SIGINT, self.handle)

    def handle(self, *_):
        self.stop = True


def run_source(make_records, interval_s=1.0):
    """Calls `make_records(ts_ms)` every `interval_s` and sends the records to OUTPUT_TOPIC."""
    topic = env('OUTPUT_TOPIC')
    prod, stopper, sent, next_at = producer(), Stopper(), 0, time.monotonic()
    last_log = next_at
    log.info('Sending to %s every %.1f s', topic, interval_s)
    while not stopper.stop:
        for record in make_records(int(time.time() * 1000)):
            send(prod, topic, record)
            sent += 1
        if time.monotonic() - last_log >= 30:
            log.info('Sent %d readings so far', sent)
            last_log = time.monotonic()
        next_at += interval_s
        time.sleep(max(0.0, next_at - time.monotonic()))
    prod.flush(10)


def consumer():
    return Consumer({**connection(), 'group.id': env('GROUP_ID'), 'auto.offset.reset': 'latest',
                     'enable.auto.commit': True})


def run_transform(handle, stats=None):
    """Reads INPUT_TOPIC, passes each JSON record to `handle`, and sends whatever it returns (None, one record
    or a list) to OUTPUT_TOPIC. `stats()` is logged every 30 s."""
    source, topic = env('INPUT_TOPIC'), env('OUTPUT_TOPIC')
    group = env('GROUP_ID')
    cons = consumer()
    prod, stopper = producer(), Stopper()
    cons.subscribe([source])
    log.info('Reading %s as %s, writing %s', source, group, topic)
    seen = out = 0
    last_log = time.monotonic()
    try:
        while not stopper.stop:
            msg = cons.poll(1.0)
            if msg is not None and msg.error():
                log.warning('Consumer error: %s', msg.error())
            elif msg is not None:
                seen += 1
                try:
                    result = handle(json.loads(msg.value()))
                except (ValueError, KeyError, TypeError) as err:
                    log.warning('Skipped a record that could not be read: %s', err)
                    result = None
                for record in result if isinstance(result, list) else [result] if result else []:
                    send(prod, topic, record)
                    out += 1
            if time.monotonic() - last_log >= 30:
                log.info('In %d, out %d%s', seen, out, f', {stats()}' if stats else '')
                last_log = time.monotonic()
    except KafkaException as err:
        log.error('Kafka error: %s', err)
        raise
    finally:
        prod.flush(10)
        cons.close()


def run_forward():
    """The output connector: reads INPUT_TOPIC and POSTs the records as a JSON list to FEED_URL, with FEED_KEY
    in the X-API-Key header. Records that arrive together go in one request."""
    source, url, key = env('INPUT_TOPIC'), env('FEED_URL'), os.environ.get('FEED_KEY', '')
    cons, stopper = consumer(), Stopper()
    cons.subscribe([source], on_assign=lambda _, parts: log.info('Got partitions %s', [p.partition for p in parts]))
    log.info('Reading %s as %s, posting to %s', repr(source), env('GROUP_ID'), url.split('?')[0])
    seen = posted = failed = 0
    last_log = time.monotonic()
    try:
        while not stopper.stop:
            batch = []
            for m in cons.consume(num_messages=200, timeout=0.5):
                if m.error():
                    log.warning('Consumer error: %s', m.error())
                elif m.value():
                    batch.append(m)
            if batch:
                seen += len(batch)
                body = b'[' + b','.join(m.value() for m in batch) + b']'
                req = urllib.request.Request(url, data=body, headers={'Content-Type': 'application/json',
                                                                      'X-API-Key': key})
                try:
                    urllib.request.urlopen(req, timeout=10).close()
                    posted += len(batch)
                except OSError as err:   # the screen missing a batch must not stop the pipeline
                    failed += len(batch)
                    log.warning('POST failed: %s', err)
            if time.monotonic() - last_log >= 30:
                log.info('In %d, posted %d, failed %d', seen, posted, failed)
                last_log = time.monotonic()
    finally:
        cons.close()
