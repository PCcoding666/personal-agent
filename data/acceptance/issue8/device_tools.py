#!/usr/bin/env python3
"""Issue 8 device preflight / cleanup helpers.

Refuses to touch the phone unless --confirm-released is passed.  Uses only
configured device identifiers (Portal URL, network ADB, USB serial) and never
prints tokens or raw screen content.

  python3 -I data/acceptance/issue8/device_tools.py preflight --confirm-released
  python3 -I data/acceptance/issue8/device_tools.py cleanup
"""
import argparse
import json
import os
import pathlib
import re
import shutil
import signal
import subprocess
import time
import urllib.error
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent
EVIDENCE = ROOT / 'evidence'
EXPECTED_SERIAL = os.environ.get('ISSUE8_PHONE_SERIAL', '74061835')


def load_config():
    return json.loads((ROOT / 'config.test.json').read_text())


def run(cmd, timeout=10):
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return {'ok': p.returncode == 0, 'code': p.returncode, 'stdout': p.stdout.strip(), 'stderr': p.stderr.strip()}
    except subprocess.TimeoutExpired:
        return {'ok': False, 'code': 'TIMEOUT', 'stdout': '', 'stderr': ''}
    except OSError as exc:
        return {'ok': False, 'code': 'OSERROR', 'stdout': '', 'stderr': str(exc)}


def no_proxy_opener():
    return urllib.request.build_opener(urllib.request.ProxyHandler({}))


def http_json(url, token=None, timeout=5, request_id=None, with_headers=False):
    headers = {'Accept': 'application/json'}
    if token:
        headers['Authorization'] = 'Bearer ' + token
    if request_id:
        headers['X-Request-ID'] = request_id
    req = urllib.request.Request(url, headers=headers, method='GET')
    try:
        with no_proxy_opener().open(req, timeout=timeout) as res:
            raw = res.read(2_000_000)
            try:
                body = json.loads(raw.decode('utf-8', 'replace'))
            except ValueError:
                body = None
            out = {'status': res.status, 'json': body, 'bytes': len(raw)}
            if with_headers:
                out['headers'] = {
                    'x-request-id': res.headers.get('X-Request-ID'),
                    'server-timing': res.headers.get('Server-Timing'),
                    'content-type': res.headers.get('Content-Type'),
                }
            return out
    except urllib.error.HTTPError as exc:
        raw = exc.read(4096)
        try:
            body = json.loads(raw.decode('utf-8', 'replace'))
        except ValueError:
            body = None
        return {'status': exc.code, 'json': body, 'error': f'HTTP {exc.code}'}
    except Exception as exc:
        return {'status': None, 'error': type(exc).__name__ + ': ' + str(exc)[:120]}


def tailscale_peer(ip):
    info = run(['tailscale', 'status', '--json'], timeout=10)
    if not info['ok']:
        return {'available': False, 'error': info['stderr'] or info['code']}
    try:
        data = json.loads(info['stdout'])
    except ValueError:
        return {'available': False, 'error': 'invalid json'}
    for peer in (data.get('Peer') or {}).values():
        ips = peer.get('TailscaleIPs') or []
        if ip in ips:
            return {
                'available': True,
                'hostName': peer.get('HostName'),
                'ip': ip,
                'online': peer.get('Online') is True,
                'lastSeen': peer.get('LastSeen'),
                'os': peer.get('OS'),
            }
    return {'available': True, 'online': False, 'ip': ip, 'error': 'peer_not_found'}


def http_urls(config):
    device = config['mobile']['device'].rstrip('/')
    m = re.match(r'^(https?)://([^/:]+)(?::(\d+))?', device)
    if not m:
        raise SystemExit('mobile.device is not an http URL')
    return device, m.group(2)


def adb_targets(config):
    mobile = config['mobile']
    usb = mobile.get('usbSerial') or EXPECTED_SERIAL
    network = mobile.get('adbSerial') or ''
    return usb, network


def scrcpy_pids():
    r = run(['pgrep', '-fl', 'scrcpy'], timeout=5)
    out = []
    for line in r['stdout'].splitlines():
        m = re.match(r'^(\d+)\s+(.*)$', line)
        if m:
            out.append({'pid': int(m.group(1)), 'cmd': m.group(2)[:240]})
    return out


def device_status(device, token):
    return http_json(device + '/device_status', token=token, timeout=5)


def command_preflight(args):
    if not args.confirm_released:
        raise SystemExit('refusing to touch the phone: pass --confirm-released after the coordinator releases the device')
    config = load_config()
    device, host = http_urls(config)
    usb, network = adb_targets(config)
    token_path = pathlib.Path(config['mobile']['tokenFile'])
    token = token_path.read_text().strip() if token_path.is_file() else ''
    report = {
        'at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
        'deviceHost': host,
        'tailscale': tailscale_peer(host),
        'portalTokenFile': {'path': str(token_path), 'exists': token_path.is_file(), 'mode': oct(token_path.stat().st_mode & 0o777) if token_path.is_file() else None},
    }
    probe_id = '2a13fabc-b721-4522-b080-a17799c715b2'
    report['portalVersion'] = http_json(device + '/version', token=token, timeout=5, request_id=probe_id, with_headers=True)
    report['probeTrace'] = {
        'sentRequestId': probe_id,
        'echoedRequestId': report['portalVersion'].get('headers', {}).get('x-request-id'),
        'serverTiming': report['portalVersion'].get('headers', {}).get('server-timing'),
        'matches': report['portalVersion'].get('headers', {}).get('x-request-id') == probe_id,
    }
    report['deviceStatusAuth'] = device_status(device, token)
    report['deviceStatusNoAuth'] = http_json(device + '/device_status', token=None, timeout=5)
    adb_devices = run(['adb', 'devices', '-l'], timeout=8)
    report['adbDevices'] = adb_devices['stdout']
    report['expectedSerial'] = EXPECTED_SERIAL
    report['usbState'] = run(['adb', '-s', EXPECTED_SERIAL, 'get-state'], timeout=4)
    net_serial = run(['adb', '-s', network, 'shell', 'getprop', 'ro.serialno'], timeout=6) if network else {'ok': False, 'stderr': 'not configured'}
    connected = False
    if network and (not net_serial['ok'] or net_serial['stdout'].strip() != usb):
        report['adbConnect'] = run(['adb', 'connect', network], timeout=8)
        connected = True
        net_serial = run(['adb', '-s', network, 'shell', 'getprop', 'ro.serialno'], timeout=6)
    report['networkAdb'] = {
        'serial': network,
        'getprop': net_serial['stdout'],
        'matchesUsbSerial': bool(net_serial['ok'] and net_serial['stdout'].strip() == usb),
        'redialed': connected,
    }
    report['targetDisplay'] = run(['adb', '-s', network, 'shell', 'content', 'query', '--uri', 'content://com.mobilerun.portal/target_display'], timeout=6) if report['networkAdb']['matchesUsbSerial'] else None
    report['scrcpyBaseline'] = scrcpy_pids()
    report['warnings'] = []
    if not report['tailscale'].get('online'):
        report['warnings'].append('Tailscale peer for the phone is not online')
    if report['portalVersion'].get('status') != 200:
        report['warnings'].append('Portal /version is not reachable with the configured token')
    if report['deviceStatusAuth'].get('status') != 200:
        report['warnings'].append('authenticated /device_status is not available')
    if not report['networkAdb']['matchesUsbSerial']:
        report['warnings'].append('network ADB over Tailscale is not reachable or serial mismatch')
    if report['usbState'].get('ok'):
        report['warnings'].append('USB device is online; test config intentionally keeps usbSerial empty so traffic stays on Tailscale')
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    (EVIDENCE / 'preflight-latest.json').write_text(json.dumps(report, ensure_ascii=False, indent=2))
    (EVIDENCE / f"preflight-{report['at'].replace(':', '')}.json").write_text(json.dumps(report, ensure_ascii=False, indent=2))
    print(json.dumps(report, ensure_ascii=False, indent=2))
    hard_fail = (not report['tailscale'].get('online') or report['portalVersion'].get('status') != 200
                 or report['deviceStatusAuth'].get('status') != 200 or not report['networkAdb']['matchesUsbSerial'])
    raise SystemExit(1 if hard_fail else 0)


def kill_new_scrcpy(baseline_pids):
    before = scrcpy_pids()
    targets = [p for p in before if p['pid'] not in baseline_pids]
    killed = []
    for p in targets:
        try:
            os.kill(p['pid'], signal.SIGTERM)
            killed.append(p)
        except OSError:
            pass
    if killed:
        time.sleep(1)
    for p in killed:
        if p['pid'] in {x['pid'] for x in scrcpy_pids()}:
            try:
                os.kill(p['pid'], signal.SIGKILL)
            except OSError:
                pass
    time.sleep(0.5)
    return {'before': before, 'killed': killed, 'after': scrcpy_pids()}


def command_cleanup(args):
    if not args.confirm_released:
        raise SystemExit('refusing to touch the phone: pass --confirm-released')
    config = load_config()
    device, host = http_urls(config)
    usb, network = adb_targets(config)
    token = pathlib.Path(config['mobile']['tokenFile']).read_text().strip() if pathlib.Path(config['mobile']['tokenFile']).is_file() else ''
    preflight_file = EVIDENCE / 'preflight-latest.json'
    baseline = set()
    if preflight_file.is_file():
        baseline = {p['pid'] for p in (json.loads(preflight_file.read_text()).get('scrcpyBaseline') or [])}
    serials = []
    if network:
        serials.append(network)
    if usb and usb not in serials:
        serials.append(usb)
    cleared = None
    for serial in serials:
        r = run(['adb', '-s', serial, 'shell', 'content', 'insert', '--uri',
                 'content://com.mobilerun.portal/target_display', '--bind', 'display_id:i:0'], timeout=8)
        if r['ok'] or r['stdout']:
            cleared = {'serial': serial, **r}
            break
    queried = None
    for serial in serials:
        r = run(['adb', '-s', serial, 'shell', 'content', 'query', '--uri',
                 'content://com.mobilerun.portal/target_display'], timeout=6)
        if r['ok']:
            queried = {'serial': serial, **r}
            break
    scrcpy = kill_new_scrcpy(baseline)
    status = device_status(device, token) if token else {'status': None, 'error': 'no token'}
    report = {
        'at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
        'targetDisplayClear': cleared,
        'targetDisplayQuery': queried,
        'scrcpy': scrcpy,
        'deviceStatusAfter': status,
    }
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    (EVIDENCE / 'cleanup-latest.json').write_text(json.dumps(report, ensure_ascii=False, indent=2))
    print(json.dumps(report, ensure_ascii=False, indent=2))
    clean = bool(cleared and cleared.get('ok')) and not scrcpy['after']
    raise SystemExit(0 if clean else 1)


def command_status(args):
    if not args.confirm_released:
        raise SystemExit('refusing to touch the phone: pass --confirm-released')
    config = load_config()
    device, host = http_urls(config)
    token = pathlib.Path(config['mobile']['tokenFile']).read_text().strip()
    report = {
        'at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
        'deviceHost': host,
        'tailscale': tailscale_peer(host),
        'deviceStatusAuth': device_status(device, token),
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest='cmd', required=True)
    for name in ('preflight', 'cleanup', 'status'):
        p = sub.add_parser(name)
        p.add_argument('--confirm-released', action='store_true')
    args = parser.parse_args()
    if args.cmd == 'preflight':
        command_preflight(args)
    elif args.cmd == 'status':
        command_status(args)
    else:
        command_cleanup(args)


if __name__ == '__main__':
    main()
