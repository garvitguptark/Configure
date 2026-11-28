"""The feed bridge: the pipeline's last hop to the screen.

The pipeline's output connector (the forward stage) POSTs batches of events from the events topic here. The bridge keeps the latest
state (every vehicle, every open alert) and streams events to dashboards as server-sent events, starting
each connection with a `snapshot`. It also serves the dashboard itself, so one address does both:
open https://<bridge>/ and the screen connects to /events on its own.

With GEMINI_API_KEY set, each new or escalated alert gets a short plain-language `summary` from Gemini,
sent as an update to the same alert. Without it, alerts go out as they are.
"""
import json
import logging
import mimetypes
import os
import queue
import threading
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from .fleet import CHARGERS

log = logging.getLogger('bridge')
DASHBOARD = Path(__file__).resolve().parent.parent / 'dashboard'
KEY = os.environ.get('BRIDGE_KEY', '')   # if set, POSTs must carry it: ?key=, X-API-Key or Bearer
GEMINI_KEY = os.environ.get('GEMINI_API_KEY', '')
GEMINI_MODEL = os.environ.get('GEMINI_MODEL', 'gemini-2.5-flash')


class State:
    def __init__(self):
        self.lock = threading.Lock()
        self.vehicles, self.alerts, self.clients = {}, {}, set()
        self.received = 0

    def snapshot(self):
        with self.lock:
            return {'type': 'snapshot', 'chargers': CHARGERS,
                    'vehicles': list(self.vehicles.values()), 'alerts': list(self.alerts.values())}

    def apply(self, event):
        """Record one event and pass it on. Returns True for an alert that should get a summary."""
        kind = event.get('type')
        with self.lock:
            self.received += 1
            if kind == 'vehicle' and event.get('id'):
                self.vehicles[event['id']] = event
            elif kind == 'alert' and event.get('id'):
                before = self.alerts.get(event['id'])
                if before and before.get('summary') and 'summary' not in event \
                        and before.get('severity') == event.get('severity'):
                    event = {**event, 'summary': before['summary']}
                self.alerts[event['id']] = event
            elif kind == 'resolved':
                self.alerts.pop(event.get('id'), None)
            else:
                return False
            for client in self.clients:
                try:
                    client.put_nowait(event)
                except queue.Full:   # a stalled screen misses events; it gets a fresh snapshot on reconnect
                    pass
        return kind == 'alert' and 'summary' not in event


STATE = State()


def summarise(alert):
    """Ask Gemini for a two-sentence explanation and send the alert again with it."""
    prompt = ('You help a fleet operator in Bengaluru watching electric delivery vans. In at most two short '
              'sentences of plain English, say why this alert matters and what happens if it is ignored. '
              'Do not repeat the numbers or the action. Alert: ' + json.dumps(
                  {k: alert.get(k) for k in ('vehicleId', 'kind', 'severity', 'title', 'detail', 'action')}))
    body = json.dumps({'contents': [{'parts': [{'text': prompt}]}],
                       'generationConfig': {'maxOutputTokens': 120, 'temperature': 0.3}}).encode()
    req = urllib.request.Request(
        f'https://generativelanguage.googleapis.com/v1beta/models/{GEMINI_MODEL}:generateContent',
        data=body, headers={'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_KEY})
    try:
        with urllib.request.urlopen(req, timeout=15) as res:
            text = json.load(res)['candidates'][0]['content']['parts'][0]['text'].strip()
    except Exception as err:  # a summary is a nice-to-have; never let it stop the feed
        log.warning('No summary for %s: %s', alert.get('id'), err)
        return
    with STATE.lock:
        current = STATE.alerts.get(alert['id'])
        if not current or current.get('severity') != alert.get('severity'):
            return   # resolved or escalated meanwhile; the newer version gets its own summary
    STATE.apply({**current, 'summary': text})


def events_in(body):
    """The HTTP Output connector may send one event, a list, or events wrapped as {"value": ...}."""
    data = json.loads(body)
    items = data if isinstance(data, list) else [data]
    for item in items:
        if isinstance(item, dict) and 'type' not in item and 'value' in item:
            item = item['value']
        if isinstance(item, str):
            item = json.loads(item)
        if isinstance(item, dict):
            yield item


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *_):
        pass

    def cors(self):
        self.send_header('Access-Control-Allow-Origin', '*')

    def reply(self, code, text, kind='text/plain; charset=utf-8'):
        data = text.encode() if isinstance(text, str) else text
        self.send_response(code)
        self.cors()
        self.send_header('Content-Type', kind)
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self):
        self.send_response(204)
        self.cors()
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type')
        self.send_header('Content-Length', '0')
        self.end_headers()

    def do_POST(self):
        path, _, query = self.path.partition('?')
        if path not in ('/', '/ingest'):
            return self.reply(404, 'Not found')
        given = {self.headers.get('X-API-Key'), (self.headers.get('Authorization') or '').removeprefix('Bearer ')}
        if KEY and f'key={KEY}' not in query.split('&') and KEY not in given:
            return self.reply(403, 'Wrong or missing key')
        body = self.rfile.read(int(self.headers.get('Content-Length') or 0))
        try:
            events = list(events_in(body))
        except ValueError:
            log.warning('Skipped a POST that is not JSON: %.200r', body)
            return self.reply(400, 'Expected JSON')
        if STATE.received == 0:
            log.info('First POST: %.300r', body)
        for event in events:
            if STATE.apply(event) and GEMINI_KEY:
                threading.Thread(target=summarise, args=(event,), daemon=True).start()
        self.reply(200, 'ok')

    def do_GET(self):
        path = self.path.partition('?')[0]
        if path == '/events':
            return self.stream()
        if path == '/health':
            with STATE.lock:
                info = {'received': STATE.received, 'vehicles': len(STATE.vehicles),
                        'alerts': len(STATE.alerts), 'screens': len(STATE.clients)}
            return self.reply(200, json.dumps(info), 'application/json')
        if path == '/':
            # Open the dashboard already pointed at this bridge.
            self.send_response(302)
            self.send_header('Location', '/index.html?feed=/events')
            self.send_header('Content-Length', '0')
            return self.end_headers()
        file = (DASHBOARD / path.lstrip('/')).resolve()
        if not file.is_relative_to(DASHBOARD) or not file.is_file():
            return self.reply(404, 'Not found')
        self.reply(200, file.read_bytes(), mimetypes.guess_type(file.name)[0] or 'application/octet-stream')

    def stream(self):
        self.send_response(200)
        self.cors()
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Cache-Control', 'no-cache')
        self.send_header('X-Accel-Buffering', 'no')
        self.end_headers()
        inbox = queue.Queue(maxsize=5000)
        first = STATE.snapshot()
        with STATE.lock:
            STATE.clients.add(inbox)
        try:
            self.send_event(first)
            while True:
                try:
                    self.send_event(inbox.get(timeout=15))
                except queue.Empty:
                    self.wfile.write(b': keep-alive\n\n')
                    self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            with STATE.lock:
                STATE.clients.discard(inbox)

    def send_event(self, event):
        self.wfile.write(b'data: ' + json.dumps(event, separators=(',', ':')).encode() + b'\n\n')
        self.wfile.flush()


def run():
    port = int(os.environ.get('PORT', '8080'))
    log.info('Bridge on port %d, summaries %s', port, 'on' if GEMINI_KEY else 'off')
    ThreadingHTTPServer(('0.0.0.0', port), Handler).serve_forever()
