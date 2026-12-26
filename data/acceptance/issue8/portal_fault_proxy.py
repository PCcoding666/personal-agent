#!/usr/bin/env python3
"""Fault-injection HTTP proxy for Issue 8 acceptance.

Listens on loopback and forwards to the phone Portal over Tailscale.  Only the
test service talks to it; production PA (8788) and the phone settings are not
changed.  Mode is read from a JSON file on every request:

  {"mode": "pass"}
  {"mode": "drop"}                                    # close before any response
  {"mode": "http503"}                                 # canned 503
  {"mode": "hang", "hangSec": 70}                     # accept request, never answer
  {"mode": "pass", "rules": [
      {"path": "/state_full", "action": "drop"},
      {"path": "/screenshot", "action": "http503", "skip": 1}
  ]}

Rules match a regex against the request path; optional ``skip`` passes the
first N matching requests.  Rule counters reset when the mode file changes.

  PA_FAULT_PROXY_PORT=18080 PA_PORTAL_UPSTREAM=100.86.1.119:8080 \
    python3 -I data/acceptance/issue8/portal_fault_proxy.py
"""
import json
import os
import pathlib
import re
import socket
import socketserver
import time

ROOT = pathlib.Path(__file__).resolve().parent
MODE_FILE = pathlib.Path(os.environ.get('PA_FAULT_MODE_FILE', str(ROOT / 'proxy_mode.json')))
ACCESS_LOG = pathlib.Path(os.environ.get('PA_FAULT_ACCESS_LOG', str(ROOT / 'proxy-access.log')))
UPSTREAM_HOST, UPSTREAM_PORT = os.environ.get('PA_PORTAL_UPSTREAM', '100.86.1.119:8080').rsplit(':', 1)
UPSTREAM_PORT = int(UPSTREAM_PORT)
LISTEN_PORT = int(os.environ.get('PA_FAULT_PROXY_PORT', '18080'))
MAX_HEADER = 128 * 1024
MAX_BODY = 2 * 1024 * 1024
_state = {'stamp': None, 'hits': {}}
# Match the effective target of the upstream host only for this test.
UPSTREAM = (UPSTREAM_HOST, UPSTREAM_PORT)


def read_mode():
    try:
        raw = MODE_FILE.read_text()
        mode = json.loads(raw)
    except (OSError, ValueError):
        mode = {'mode': 'pass'}
    stamp = MODE_FILE.stat().st_mtime_ns if MODE_FILE.exists() else None
    if stamp != _state['stamp']:
        _state['stamp'] = stamp
        _state['hits'] = {}
    return mode


def choose_action(path):
    mode = read_mode()
    default = str(mode.get('mode', 'pass'))
    action = default
    for idx, rule in enumerate(mode.get('rules') or []):
        if not isinstance(rule, dict):
            continue
        pattern = rule.get('path')
        if not isinstance(pattern, str):
            continue
        try:
            matched = re.search(pattern, path) is not None
        except re.error:
            matched = False
        if not matched:
            continue
        if rule.get('action') == 'pass':
            continue
        key = str(idx)
        hits = _state['hits'].get(key, 0)
        skip = rule.get('skip', 0)
        if isinstance(skip, int) and hits < max(0, skip):
            _state['hits'][key] = hits + 1
            continue
        _state['hits'][key] = hits + 1
        action = str(rule.get('action', default))
        break
    return action, mode


def read_request(sock):
    sock.settimeout(10)
    data = b''
    while b'\r\n\r\n' not in data:
        chunk = sock.recv(65536)
        if not chunk:
            return None, None, None
        data += chunk
        if len(data) > MAX_HEADER:
            raise ValueError('header too large')
    head, rest = data.split(b'\r\n\r\n', 1)
    lines = head.split(b'\r\n')
    first = lines[0].decode('latin1').split(' ', 2)
    if len(first) < 2:
        raise ValueError('bad request line')
    method, path = first[0], first[1]
    headers = {}
    for line in lines[1:]:
        if b':' in line:
            k, v = line.split(b':', 1)
            headers[k.decode('latin1').strip().lower()] = v.decode('latin1').strip()
    if headers.get('transfer-encoding', '').lower() == 'chunked':
        raise ValueError('chunked body not supported by fault proxy')
    length = int(headers.get('content-length', '0') or '0')
    if length < 0 or length > MAX_BODY:
        raise ValueError('bad body length')
    while len(rest) < length:
        chunk = sock.recv(65536)
        if not chunk:
            break
        rest += chunk
    return method, path, (head, headers, rest[:length])


def log_access(method, path, action, upstream_ms=None):
    row = {'at': time.time(), 'method': method, 'path': path, 'action': action}
    if upstream_ms is not None:
        row['upstreamMs'] = upstream_ms
    try:
        with ACCESS_LOG.open('a') as f:
            f.write(json.dumps(row, ensure_ascii=False) + '\n')
    except OSError:
        pass


def forward(method, path, parsed):
    head, headers, body = parsed
    filtered = [line for line in head.split(b'\r\n')[1:]
                if not line.lower().startswith(b'connection:') and not line.lower().startswith(b'proxy-connection:')]
    request = head.split(b'\r\n')[0] + b'\r\n' + b'\r\n'.join(filtered + [b'Connection: close']) + b'\r\n\r\n' + body
    with socket.create_connection(UPSTREAM, timeout=5) as upstream:
        upstream.settimeout(60)
        upstream.sendall(request)
        chunks = []
        while True:
            try:
                chunk = upstream.recv(65536)
            except socket.timeout:
                break
            if not chunk:
                break
            chunks.append(chunk)
        return b''.join(chunks)


class Handler(socketserver.BaseRequestHandler):
    def handle(self):
        sock = self.request
        try:
            method, path, parsed = read_request(sock)
            if method is None:
                return
            action, mode = choose_action(path.split('?', 1)[0])
            log_access(method, path, action)
            if action == 'drop':
                try:
                    sock.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
                return
            if action == 'http503':
                sock.sendall(b'HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
                return
            if action == 'hang':
                time.sleep(max(1, min(180, int(mode.get('hangSec', 90)))))
                return
            if action == 'forward-drop':
                try:
                    forward(method, path, parsed)
                finally:
                    try:
                        sock.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass
                return
            if action == 'forward-503':
                start = time.monotonic()
                try:
                    forward(method, path, parsed)
                finally:
                    log_access(method, path, 'forward-503-upstream', round((time.monotonic() - start) * 1000))
                sock.sendall(b'HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
                return
            if action not in ('pass', 'slow'):
                return
            start = time.monotonic()
            response = forward(method, path, parsed)
            if action == 'slow':
                time.sleep(max(0, min(180, float(mode.get('slowSec', 5)))))
            log_access(method, path, action + '-done', round((time.monotonic() - start) * 1000))
            sock.sendall(response)
        except Exception:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


if __name__ == '__main__':
    if not MODE_FILE.exists():
        MODE_FILE.write_text(json.dumps({'mode': 'pass'}))
    print(f'portal fault proxy on 127.0.0.1:{LISTEN_PORT} -> {UPSTREAM_HOST}:{UPSTREAM_PORT} mode={MODE_FILE}', flush=True)
    Server(('127.0.0.1', LISTEN_PORT), Handler).serve_forever()
