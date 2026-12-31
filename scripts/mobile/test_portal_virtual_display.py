import http.server
import json
import os
import threading
import unittest
from unittest.mock import patch

import virtual_display as vd
from portal_virtual_display import (
    PNG_MAGIC,
    PortalManagedVirtualDisplay,
    PortalVirtualDisplayError,
)


SAMPLE_PNG = PNG_MAGIC + b'\x00\x00\x00\x0dIHDRfake-png-body'


class _MockPortalServer:
    """Real loopback HTTP server simulating M2 Portal `pa5-shell` endpoints."""

    def __init__(self, token='portal-vd-secret'):
        self.token = token
        self.state = {
            'paired': True,
            'running': True,
            'displayId': None,
            'surfaceId': 4619827677550801152,
            'returnBadPng': False,
            'ensureError': None,
            'openError': None,
            'liveStateQueue': [],
            'requests': [],
        }
        state = self.state

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                return

            def _send_json(self, status, payload):
                raw = bytes(payload) if isinstance(payload, (bytes, bytearray)) else json.dumps(payload).encode('utf-8')
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def _check_auth(self):
                if self.headers.get('Authorization') != f'Bearer {token}':
                    self._send_json(401, {'status': 'error', 'error': 'Unauthorized'})
                    return False
                return True

            def _read_json(self):
                length = int(self.headers.get('Content-Length') or 0)
                if length <= 0:
                    return {}
                return json.loads(self.rfile.read(length).decode('utf-8'))

            def do_GET(self):
                if not self._check_auth():
                    return
                state['requests'].append(('GET', self.path, None))
                if self.path == '/version':
                    self._send_json(200, {'status': 'success', 'result': state.get('versionResult', '0.7.28-pa5')})
                    return
                if self.path.startswith('/state_full'):
                    if state.get('stateFullQueue'):
                        status_code, payload = state['stateFullQueue'].pop(0)
                        self._send_json(status_code, payload)
                        return
                if self.path == '/state':
                    self._send_json(200, {'status': 'success', 'result': '{}'})
                    return
                if self.path == '/packages':
                    self._send_json(200, {
                        'status': 'success',
                        'result': [
                            {'packageName': 'com.autonavi.minimap', 'label': '高德地图', 'isSystemApp': False},
                            {'packageName': 'com.dianping.v1', 'label': '大众点评', 'isSystemApp': False},
                        ],
                    })
                    return
                if self.path == '/device_status':
                    self._send_json(200, {'status': 'success', 'result': {'interactive': False, 'keyguardLocked': True}})
                    return
                if self.path.startswith('/pa/live-state?display='):
                    if state['liveStateQueue']:
                        status_code, payload = state['liveStateQueue'].pop(0)
                        self._send_json(status_code, payload)
                        return
                    did = state['displayId']
                    self._send_json(200, {
                        'status': 'success',
                        'result': {
                            'pa_display': did,
                            'pa_timing': {'roots': 3, 'focus': 2, 'tree': 1},
                            'a11y_tree': {'className': 'android.widget.FrameLayout', 'packageName': 'com.autonavi.minimap', 'children': []},
                            'phone_state': {'currentApp': '高德地图', 'packageName': 'com.autonavi.minimap', 'activityName': ''},
                            'device_context': {'screen_bounds': {'width': 1220, 'height': 2712}},
                        },
                    })
                    return
                if self.path == '/pa/shell/status':
                    self._send_json(200, {
                        'status': 'success',
                        'result': {
                            'paired': state['paired'],
                            'running': state['running'],
                            'uid': 2000 if state['running'] else None,
                            'capabilities': ['core', 'virtual_display', 'call_audio'],
                        },
                    })
                    return
                if self.path == '/pa/virtual-display/status':
                    did = state['displayId']
                    self._send_json(200, {
                        'status': 'success',
                        'result': {
                            'active': did is not None,
                            'shellRunning': state['running'],
                            'displayId': did,
                            'surfaceId': state['surfaceId'] if did is not None else None,
                            'targetDisplayId': did,
                        },
                    })
                    return
                if self.path == '/pa/virtual-display/screenshot':
                    did = state['displayId']
                    if did is None:
                        self._send_json(409, {
                            'status': 'error',
                            'error': 'no_active_virtual_display',
                            'message': 'No active virtual display',
                        })
                        return
                    payload = b'not-a-png' if state['returnBadPng'] else SAMPLE_PNG
                    self.send_response(200)
                    self.send_header('Content-Type', 'image/png')
                    self.send_header('Content-Length', str(len(payload)))
                    self.send_header('X-PA-Display-Id', str(did))
                    self.end_headers()
                    self.wfile.write(payload)
                    return
                self._send_json(404, {'status': 'error', 'error': 'unknown_endpoint'})

            def do_POST(self):
                if not self._check_auth():
                    return
                body = self._read_json()
                state['requests'].append(('POST', self.path, body))
                if self.path == '/pa/shell/ensure':
                    if state['ensureError'] == 'pairing_required':
                        self._send_json(409, {
                            'status': 'error',
                            'error': 'pairing_required',
                            'message': 'Wireless pairing required',
                        })
                        return
                    self._send_json(200, {
                        'status': 'success',
                        'result': {'paired': True, 'running': True, 'uid': 2000, 'ensureResult': 'running'},
                    })
                    return
                if self.path == '/pa/virtual-display/open':
                    if state['openError'] == 'needs_wifi':
                        self._send_json(503, {
                            'status': 'error',
                            'error': 'needs_wifi',
                            'message': 'Wi-Fi required',
                        })
                        return
                    state['displayId'] = 11
                    self._send_json(200, {
                        'status': 'success',
                        'result': {
                            'displayId': 11,
                            'surfaceId': state['surfaceId'],
                            'width': body.get('width', 610),
                            'height': body.get('height', 1356),
                            'dpi': body.get('dpi', 240),
                            'targetDisplayId': 11,
                        },
                    })
                    return
                if self.path == '/pa/virtual-display/launch':
                    if state['displayId'] is None:
                        self._send_json(409, {'status': 'error', 'error': 'no_active_virtual_display'})
                        return
                    pkg = body.get('packageName', '')
                    self._send_json(200, {
                        'status': 'success',
                        'result': {'packageName': pkg, 'component': f'{pkg}/.MainActivity', 'displayId': state['displayId']},
                    })
                    return
                if self.path == '/pa/virtual-display/input':
                    if state['displayId'] is None:
                        self._send_json(409, {'status': 'error', 'error': 'no_active_virtual_display'})
                        return
                    self._send_json(200, {
                        'status': 'success',
                        'result': {'action': body.get('action'), 'displayId': state['displayId']},
                    })
                    return
                if self.path == '/pa/virtual-display/handover':
                    if state['displayId'] is None:
                        self._send_json(409, {'status': 'error', 'error': 'no_active_virtual_display'})
                        return
                    self._send_json(200, {
                        'status': 'success',
                        'result': {
                            'packageName': body.get('packageName'),
                            'fromDisplayId': state['displayId'],
                            'movedTaskIds': [77],
                            'verified': True,
                        },
                    })
                    return
                if self.path == '/pa/virtual-display/close':
                    req_id = body.get('displayId')
                    if req_id is not None and state['displayId'] is not None and req_id != state['displayId']:
                        self._send_json(409, {'status': 'error', 'error': 'display_id_mismatch'})
                        return
                    was_active = state['displayId'] is not None
                    state['displayId'] = None
                    self._send_json(200, {
                        'status': 'success',
                        'result': {'closed': True, 'wasActive': was_active, 'targetDisplayId': None},
                    })
                    return
                if self.path == '/keyboard/key':
                    if state.get('wakeKeyError'):
                        self._send_json(500, {'status': 'error', 'error': 'screen_off_blocked'})
                        return
                    self._send_json(200, {'status': 'success', 'result': {'key_code': body.get('key_code')}})
                    return
                self._send_json(404, {'status': 'error', 'error': 'unknown_endpoint'})

        self.httpd = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.port = self.httpd.server_address[1]
        self.base_url = f'http://127.0.0.1:{self.port}'
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


class PortalManagedVirtualDisplayTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.server = _MockPortalServer()

    async def asyncTearDown(self):
        self.server.close()

    async def test_full_lifecycle_bypasses_proxy_and_validates_raw_png(self):
        # Verify re-export from virtual_display does not disturb legacy VirtualDisplay.
        self.assertIs(vd.PortalManagedVirtualDisplay, PortalManagedVirtualDisplay)
        self.assertTrue(hasattr(vd, 'VirtualDisplay'))

        # Broken proxy env must be completely ignored via trust_env=False.
        with patch.dict(os.environ, {'HTTP_PROXY': 'http://127.0.0.1:1', 'HTTPS_PROXY': 'http://127.0.0.1:1'}):
            client = PortalManagedVirtualDisplay(self.server.base_url, token=self.server.token, size='610x1356/240')
            try:
                shell = await client.shell_status()
                self.assertTrue(shell['running'])
                self.assertEqual(shell['uid'], 2000)

                ensured = await client.shell_ensure()
                self.assertEqual(ensured['ensureResult'], 'running')

                display_id = await client.open()
                self.assertEqual(display_id, 11)
                self.assertEqual(client.display_id, 11)

                st = await client.status()
                self.assertTrue(st['active'])
                self.assertEqual(st['displayId'], 11)

                launched = await client.launch('com.tencent.mm')
                self.assertEqual(launched['component'], 'com.tencent.mm/.MainActivity')

                tap_res = await client.tap(200, 300)
                self.assertEqual(tap_res['action'], 'tap')
                swipe_res = await client.swipe(10, 20, 300, 400, duration_ms=450)
                self.assertEqual(swipe_res['action'], 'swipe')
                key_res = await client.keyevent(4)
                self.assertEqual(key_res['action'], 'keyevent')

                png = await client.screenshot()
                self.assertTrue(png.startswith(b'\x89PNG'))
                self.assertEqual(png, SAMPLE_PNG)
                self.assertEqual(client.last_screenshot_display_id, 11)

                handover = await client.handover('com.tencent.mm')
                self.assertTrue(handover['verified'])
                self.assertTrue(await client.hand_over('com.tencent.mm'))

                closed = await client.close()
                self.assertTrue(closed['closed'])
                self.assertTrue(closed['wasActive'])
                self.assertIsNone(client.display_id)
            finally:
                await client.aclose()

    async def test_auth_errors_bad_png_and_close_fallback(self):
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop('MOBILERUN_DEVICE_TOKEN', None)
            with self.assertRaises(PortalVirtualDisplayError) as missing:
                PortalManagedVirtualDisplay(self.server.base_url)
            self.assertEqual(missing.exception.code, 'missing_token')

        bad = PortalManagedVirtualDisplay(self.server.base_url, token='wrong-token')
        try:
            with self.assertRaises(PortalVirtualDisplayError) as unauth:
                await bad.shell_status()
            self.assertEqual(unauth.exception.status_code, 401)
            self.assertEqual(unauth.exception.code, 'unauthorized')
        finally:
            await bad.aclose()

        client = PortalManagedVirtualDisplay(self.server.base_url, token=self.server.token)
        try:
            self.server.state['ensureError'] = 'pairing_required'
            with self.assertRaises(PortalVirtualDisplayError) as pair_err:
                await client.shell_ensure()
            self.assertEqual(pair_err.exception.status_code, 409)
            self.assertEqual(pair_err.exception.code, 'pairing_required')
            self.server.state['ensureError'] = None

            self.server.state['openError'] = 'needs_wifi'
            with self.assertRaises(PortalVirtualDisplayError) as wifi_err:
                await client.open()
            self.assertEqual(wifi_err.exception.status_code, 503)
            self.assertEqual(wifi_err.exception.code, 'needs_wifi')
            self.server.state['openError'] = None

            await client.open()
            self.server.state['returnBadPng'] = True
            with self.assertRaises(PortalVirtualDisplayError) as png_err:
                await client.screenshot()
            self.assertEqual(png_err.exception.code, 'invalid_png')
            self.server.state['returnBadPng'] = False

            # Even if server disappears before close(), close() resets local state gracefully without crashing.
            self.server.close()
            fallback = await client.close()
            self.assertFalse(fallback['closed'])
            self.assertIsNone(client.display_id)
        finally:
            await client.aclose()

    async def test_portal_virtual_display_driver_runs_behind_lockscreen_without_adb(self):
        import portal_availability as pa
        import portal_connection as pc
        import run
        from portal_virtual_display import portal_virtual_display_driver

        self.assertTrue(run.uses_portal_virtual_display({'virtualDisplayBackend': 'portal'}, 'http://198.51.100.10:8080', True))
        self.assertTrue(run.uses_portal_virtual_display({'virtualDisplayBackend': ' PORTAL ', 'adbSerial': '203.0.113.10:5555'}, 'HTTP://198.51.100.10:8080', True))
        self.assertTrue(run.uses_portal_virtual_display({}, 'HTTPS://198.51.100.10:8080', True))
        self.assertTrue(run.uses_portal_virtual_display({}, 'http://198.51.100.10:8080', True))
        self.assertFalse(run.uses_portal_virtual_display({'adbSerial': '203.0.113.10:5555'}, 'http://203.0.113.10:8080', True))
        self.assertFalse(run.uses_portal_virtual_display({'virtualDisplayBackend': 'adb'}, 'http://198.51.100.10:8080', True))

        # String surfaceId (real 64-bit uint serialized as string by pa5) is accepted.
        self.server.state['surfaceId'] = '11529215048874120198'
        with patch.dict(os.environ, {'HTTP_PROXY': 'http://127.0.0.1:1', 'HTTPS_PROXY': 'http://127.0.0.1:1'}):
            vd_client = PortalManagedVirtualDisplay(self.server.base_url, token=self.server.token)
            drv = portal_virtual_display_driver(self.server.base_url, vd_client, token=self.server.token)
            try:
                await drv.connect()
                drv.display_id = await vd_client.open()
                drv.surface_id = vd_client.surface_id
                drv.compress_live_tree = True
                self.assertEqual(drv.display_id, 11)
                self.assertEqual(drv.surface_id, 11529215048874120198)

                # Guarded HTTP reader & read_ui must NOT reject a locked main screen while running on hidden display.
                pa.install_guarded_http_reader(drv, None)
                tree = await pa.read_ui(drv, None, filter=False)
                self.assertEqual(tree['phone_state']['packageName'], 'com.autonavi.minimap')
                self.assertIsNotNone(drv.live_timing)

                await drv.start_app('com.autonavi.minimap')
                await drv.tap(100, 200)
                await drv.swipe(100, 400, 100, 200, duration_ms=300)
                await drv.press_key_code(4)
                shot = await drv.screenshot()
                self.assertEqual(shot, SAMPLE_PNG)

                # Inspect connection returns accessibility + portalVirtualDisplay + packages without ADB.
                with patch.dict(os.environ, {'MOBILERUN_DEVICE_TOKEN': self.server.token}):
                    inspected = await pc.inspect_connection({
                        'device': self.server.base_url,
                        'inspect': True,
                        'includeApps': True,
                    })
                self.assertEqual(inspected['portal'], 'ok')
                self.assertEqual(inspected['accessibility'], 'on')
                self.assertEqual(inspected['portalVirtualDisplay'], 'ok')
                self.assertIn('com.autonavi.minimap', inspected['packages'])
            finally:
                await vd_client.close()
                await vd_client.aclose()
                await drv.aclose()

    async def test_reattach_app_and_retire_close_without_touching_main_screen(self):
        async def no_sleep(_):
            return None

        client = PortalManagedVirtualDisplay(self.server.base_url, token=self.server.token, package='com.tencent.mm')
        try:
            await client.open()
            self.server.state['requests'].clear()

            # Stage 1 checks virtual display status then relaunches on the virtual display.
            res1 = await client.reattach_app('com.tencent.mm', stage=1, sleep=no_sleep)
            self.assertEqual(res1['packageName'], 'com.tencent.mm')
            paths1 = [(m, p) for m, p, _ in self.server.state['requests']]
            self.assertEqual(paths1, [('GET', '/pa/virtual-display/status'), ('POST', '/pa/virtual-display/launch')])

            # Stage 2 parks ONLY the virtual display via HOME (keyCode=3) then relaunches to recreate surface.
            self.server.state['requests'].clear()
            res2 = await client.reattach_app('com.tencent.mm', stage=2, sleep=no_sleep)
            self.assertEqual(res2['packageName'], 'com.tencent.mm')
            self.assertEqual(
                [(m, p, b) for m, p, b in self.server.state['requests']],
                [
                    ('POST', '/pa/virtual-display/input', {'action': 'keyevent', 'keyCode': 3}),
                    ('POST', '/pa/virtual-display/launch', {'packageName': 'com.tencent.mm'}),
                ],
            )

            # Normal close with retire_package parks virtual display cleanly before closing.
            self.server.state['requests'].clear()
            closed = await client.close(retire_package='com.tencent.mm')
            self.assertTrue(closed['closed'])
            self.assertEqual(
                [(m, p, b) for m, p, b in self.server.state['requests']],
                [
                    ('POST', '/pa/virtual-display/input', {'action': 'keyevent', 'keyCode': 3}),
                    ('POST', '/pa/virtual-display/close', {'displayId': 11}),
                ],
            )
            self.assertIsNone(client.display_id)
        finally:
            await client.aclose()

    async def test_wake_portal_screen_handles_virtual_display_and_fallback_without_adb(self):
        import portal_connection as pc

        with patch.dict(os.environ, {'MOBILERUN_DEVICE_TOKEN': self.server.token, 'HTTP_PROXY': 'http://127.0.0.1:1'}):
            # 1. Active virtual display returns immediately without sending /keyboard/key.
            self.server.state['displayId'] = 11
            self.server.state['requests'].clear()
            res_vd = await pc.wake_portal_screen({'device': self.server.base_url})
            self.assertEqual(res_vd['awakeRequested'], True)
            self.assertEqual(res_vd['virtualDisplay'], True)
            self.assertEqual(res_vd['message'], '后台虚拟屏运行中，无需点亮主屏')
            self.assertFalse(any(p == '/keyboard/key' for _, p, _ in self.server.state['requests']))

            # 2. No active virtual display -> sends KEYCODE_WAKEUP (224) via /keyboard/key.
            self.server.state['displayId'] = None
            self.server.state['requests'].clear()
            res_key = await pc.wake_portal_screen({'device': self.server.base_url})
            self.assertEqual(res_key['awakeRequested'], True)
            self.assertEqual(res_key['virtualDisplay'], False)
            self.assertIn(('POST', '/keyboard/key', {'key_code': 224}), self.server.state['requests'])

            # 3. /keyboard/key error degrades gracefully to readable message instead of throwing.
            self.server.state['wakeKeyError'] = True
            res_err = await pc.wake_portal_screen({'device': self.server.base_url})
            self.assertEqual(res_err['awakeRequested'], False)
            self.assertEqual(res_err['virtualDisplay'], False)
            self.assertIn('免 ADB', res_err['message'])

    async def test_live_state_retries_transient_timeout_and_busy_with_bounded_backoff_and_chinese_errors(self):
        from portal_availability import PortalReadFailure
        from portal_virtual_display import (
            LIVE_READ_RETRY_DELAYS,
            format_live_read_error,
            portal_virtual_display_driver,
        )

        self.assertEqual(LIVE_READ_RETRY_DELAYS, (1.0, 1.5))

        sleeps: list[float] = []

        async def fake_sleep(delay: float) -> None:
            sleeps.append(delay)

        vd_client = PortalManagedVirtualDisplay(self.server.base_url, token=self.server.token)
        drv = portal_virtual_display_driver(
            self.server.base_url,
            vd_client,
            token=self.server.token,
            sleep=fake_sleep,
        )
        try:
            await drv.connect()
            drv.display_id = await vd_client.open()
            drv.compress_live_tree = True

            # 1. Transient live_timeout -> live_busy -> success recovers after 2 short backoffs (1.0s, 1.5s).
            self.server.state['liveStateQueue'] = [
                (200, {'status': 'error', 'error': 'live_timeout'}),
                (200, {'status': 'error', 'error': 'live_busy'}),
            ]
            self.server.state['requests'].clear()
            sleeps.clear()
            tree = await drv.get_ui_tree(filter=False)
            self.assertEqual(tree['phone_state']['packageName'], 'com.autonavi.minimap')
            self.assertEqual(sleeps, [1.0, 1.5])
            self.assertEqual(drv.live_timing.get('retries'), 2)
            self.assertNotIn('failure', drv.live_timing)
            live_reqs = [p for _, p, _ in self.server.state['requests'] if p.startswith('/pa/live-state')]
            self.assertEqual(len(live_reqs), 3)

            # 2. Persistent live_timeout stops after 2 retries (3 total calls) and raises readable Chinese error.
            self.server.state['liveStateQueue'] = [
                (200, {'status': 'error', 'error': 'live_timeout'}),
                (200, {'status': 'error', 'error': 'live_timeout'}),
                (200, {'status': 'error', 'error': 'live_timeout'}),
            ]
            self.server.state['requests'].clear()
            sleeps.clear()
            with self.assertRaises(TimeoutError) as timeout_err:
                await drv.get_ui_tree(filter=False)
            self.assertEqual(sleeps, [1.0, 1.5])
            self.assertEqual(getattr(timeout_err.exception, 'reason', None), 'live_timeout')
            self.assertEqual(str(timeout_err.exception), format_live_read_error('live_timeout'))
            self.assertNotIn('live_timeout', str(timeout_err.exception))
            self.assertIn('超时', str(timeout_err.exception))

            # 3. Persistent live_busy and live_unavailable map to clear Chinese messages.
            self.server.state['liveStateQueue'] = [
                (200, {'status': 'error', 'error': 'live_busy'}),
                (200, {'status': 'error', 'error': 'live_busy'}),
                (200, {'status': 'error', 'error': 'live_busy'}),
            ]
            sleeps.clear()
            with self.assertRaises(TimeoutError) as busy_err:
                await drv.get_ui_tree(filter=False)
            self.assertEqual(sleeps, [1.0, 1.5])
            self.assertEqual(getattr(busy_err.exception, 'reason', None), 'live_busy')
            self.assertNotIn('live_busy', str(busy_err.exception))
            self.assertIn('繁忙', str(busy_err.exception))

            self.server.state['liveStateQueue'] = [
                (200, {'status': 'error', 'error': 'live_unavailable'}),
            ]
            sleeps.clear()
            with self.assertRaises(TimeoutError) as unavail_err:
                await drv.get_ui_tree(filter=False)
            self.assertEqual(sleeps, [])
            self.assertEqual(getattr(unavail_err.exception, 'reason', None), 'live_unavailable')
            self.assertNotIn('live_unavailable', str(unavail_err.exception))
            self.assertIn('暂不可读', str(unavail_err.exception))

            # 4. Private / rejected pages must NEVER retry.
            drv.should_skip_live_retry = lambda: True
            self.server.state['liveStateQueue'] = [
                (200, {'status': 'error', 'error': 'live_timeout'}),
                (200, {'status': 'error', 'error': 'live_timeout'}),
            ]
            self.server.state['requests'].clear()
            sleeps.clear()
            with self.assertRaises(TimeoutError):
                await drv.get_ui_tree(filter=False)
            self.assertEqual(sleeps, [])
            self.assertEqual(len([p for _, p, _ in self.server.state['requests'] if p.startswith('/pa/live-state')]), 1)

            drv.should_skip_live_retry = None
            self.server.state['liveStateQueue'] = [
                (200, {'status': 'error', 'error': 'live_timeout', 'private': True}),
            ]
            sleeps.clear()
            with self.assertRaises(PortalReadFailure):
                await drv.get_ui_tree(filter=False)
            self.assertEqual(sleeps, [])

            self.server.state['liveStateQueue'] = [
                (403, {'status': 'error', 'error': 'forbidden'}),
            ]
            sleeps.clear()
            with self.assertRaises(PortalReadFailure) as denied_err:
                await drv.get_ui_tree(filter=False)
            self.assertEqual(denied_err.exception.phase, 'auth')
            self.assertEqual(sleeps, [])

            # 5. Bounded total budget stops retries immediately when remaining time cannot fit next backoff.
            drv.live_read_max_total_sec = 0.5
            self.server.state['liveStateQueue'] = [
                (200, {'status': 'error', 'error': 'live_timeout'}),
            ]
            sleeps.clear()
            with self.assertRaises(TimeoutError):
                await drv.get_ui_tree(filter=False)
            self.assertEqual(sleeps, [])

            # 6. Fallback /state_full path also retries transient live_timeout/live_busy and maps error to Chinese.
            drv.live_read_max_total_sec = 18.0
            drv.compress_live_tree = False
            calls = {'n': 0}

            async def flaky_super_get_ui_tree(self_drv, filter=True):
                calls['n'] += 1
                if calls['n'] == 1:
                    raise TimeoutError('live_timeout')
                if calls['n'] == 2:
                    raise TimeoutError('live_busy')
                return {
                    'a11y_tree': {'className': 'android.widget.FrameLayout', 'children': []},
                    'phone_state': {'packageName': 'com.autonavi.minimap'},
                }

            sleeps.clear()
            with patch('mobilerun_core_local.driver.android.http.AndroidPortalHttpDriver.get_ui_tree', new=flaky_super_get_ui_tree):
                fallback_tree = await drv.get_ui_tree(filter=False)
            self.assertEqual(fallback_tree['phone_state']['packageName'], 'com.autonavi.minimap')
            self.assertEqual(sleeps, [1.0, 1.5])
            self.assertEqual(calls['n'], 3)
        finally:
            await vd_client.close()
            await vd_client.aclose()
            await drv.aclose()

    async def test_version_capability_routing_and_corrupted_fast_read_single_fallback(self):
        from portal_availability import PortalReadFailure
        from portal_virtual_display import portal_virtual_display_driver

        async def no_sleep(_delay: float) -> None:
            return None

        # 1. pa6 and explicit live_state capability enable fast read; pa3 safely disables it.
        for ver_result, expected in (
            ('0.7.28-pa5', True),
            ('0.7.28-pa6', True),
            ({'version': '0.7.28-pa3', 'capabilities': ['live_state']}, True),
            ('0.7.28-pa3', False),
            ('0.7.28', False),
        ):
            self.server.state['versionResult'] = ver_result
            vd_client = PortalManagedVirtualDisplay(self.server.base_url, token=self.server.token)
            drv = portal_virtual_display_driver(
                self.server.base_url, vd_client, token=self.server.token, sleep=no_sleep,
            )
            try:
                await drv.connect()
                self.assertEqual(drv.supports_live_state, expected, repr(ver_result))
            finally:
                await drv.aclose()
                await vd_client.aclose()

        # 2. Corrupted fast-read payload on pa5 explicitly records degradation reason and falls back ONCE.
        self.server.state['versionResult'] = '0.7.28-pa5'
        vd_client = PortalManagedVirtualDisplay(self.server.base_url, token=self.server.token)
        drv = portal_virtual_display_driver(
            self.server.base_url, vd_client, token=self.server.token, sleep=no_sleep,
        )
        try:
            await drv.connect()
            drv.display_id = await vd_client.open()
            drv.compress_live_tree = True
            generic_tree = {
                'a11y_tree': {'className': 'android.widget.FrameLayout', 'children': []},
                'phone_state': {'packageName': 'com.autonavi.minimap'},
                'device_context': {'screen_bounds': {'width': 1220, 'height': 2712}},
            }
            fallback_calls = []

            async def one_generic(self_drv, filter=True):
                fallback_calls.append(filter)
                return generic_tree

            self.server.state['liveStateQueue'] = [
                (200, {'status': 'success', 'result': {'broken': True}}),
            ]
            with patch('mobilerun_core_local.driver.android.http.AndroidPortalHttpDriver.get_ui_tree', new=one_generic):
                got = await drv.get_ui_tree(filter=False)
            self.assertEqual(got, generic_tree)
            self.assertEqual(fallback_calls, [False])
            self.assertEqual(drv.live_fallback_reason, 'fast_read_invalid')
            self.assertEqual(drv.live_timing.get('fallback'), 'fast_read_invalid')

            # 3. If single generic fallback also fails, raise honestly without retry loop or silent catch.
            fallback_calls.clear()

            async def failing_generic(self_drv, filter=True):
                fallback_calls.append(filter)
                raise RuntimeError('generic_down')

            self.server.state['liveStateQueue'] = [
                (500, {'status': 'error', 'error': 'internal_error'}),
            ]
            with patch('mobilerun_core_local.driver.android.http.AndroidPortalHttpDriver.get_ui_tree', new=failing_generic):
                with self.assertRaises(PortalReadFailure):
                    await drv.get_ui_tree(filter=False)
            self.assertEqual(fallback_calls, [False])
            self.assertEqual(drv.live_fallback_reason, 'fast_read_error')
        finally:
            await vd_client.close()
            await vd_client.aclose()
            await drv.aclose()

    async def test_p1_2_http_dual_layer_envelope_and_no_fallback_on_private_or_wrong_display(self):
        from portal_availability import PortalReadFailure, StaleSnapshot
        from portal_virtual_display import portal_virtual_display_driver

        async def no_sleep(_delay: float) -> None:
            return None

        self.server.state['versionResult'] = '0.7.28-pa5'
        vd_client = PortalManagedVirtualDisplay(self.server.base_url, token=self.server.token)
        drv = portal_virtual_display_driver(
            self.server.base_url, vd_client, token=self.server.token, sleep=no_sleep,
        )
        try:
            await drv.connect()
            drv.display_id = await vd_client.open()
            drv.compress_live_tree = True
            valid_inner = {
                'a11y_tree': {'className': 'android.widget.FrameLayout', 'children': []},
                'phone_state': {'packageName': 'com.autonavi.minimap'},
                'device_context': {'screen_bounds': {'width': 1220, 'height': 2712}},
            }

            # 1. Fast 500 with private=True / protected=True / mismatched pa_display=0 MUST NEVER hit /state_full.
            for bad_payload in (
                {'status': 'error', 'private': True},
                {'status': 'error', 'protected': True},
                {'status': 'error', 'pa_display': 0},
            ):
                self.server.state['requests'].clear()
                self.server.state['liveStateQueue'] = [(500, bad_payload)]
                self.server.state['stateFullQueue'] = [(200, {'status': 'success', 'result': valid_inner})]
                with self.assertRaises(PortalReadFailure):
                    await drv.get_ui_tree(filter=False)
                sf_reqs = [p for _, p, _ in self.server.state['requests'] if p.startswith('/state_full')]
                self.assertEqual(sf_reqs, [], bad_payload)

            # 2. Generic /state_full outer degraded/snapshotAgeMs/protected & inner pa_display=0 MUST all be rejected.
            for sf_status, sf_payload, expected_exc in (
                (401, {'status': 'error', 'error': 'unauthorized'}, PortalReadFailure),
                (403, {'status': 'error', 'error': 'forbidden'}, PortalReadFailure),
                (200, {'status': 'success', 'degraded': True, 'result': valid_inner}, StaleSnapshot),
                (200, {'status': 'success', 'snapshotAgeMs': 501, 'result': valid_inner}, StaleSnapshot),
                (200, {'status': 'success', 'protected': True, 'result': valid_inner}, PortalReadFailure),
                (200, {'status': 'success', 'private': True, 'result': valid_inner}, PortalReadFailure),
                (200, {'status': 'success', 'result': {**valid_inner, 'pa_display': 0}}, PortalReadFailure),
            ):
                self.server.state['requests'].clear()
                self.server.state['liveStateQueue'] = [(500, {'status': 'error', 'error': 'internal_error'})]
                self.server.state['stateFullQueue'] = [(sf_status, sf_payload)]
                with self.assertRaises(expected_exc):
                    await drv.get_ui_tree(filter=False)
                sf_reqs = [p for _, p, _ in self.server.state['requests'] if p.startswith('/state_full')]
                self.assertEqual(len(sf_reqs), 1, sf_payload)
        finally:
            await vd_client.close()
            await vd_client.aclose()
            await drv.aclose()

    async def test_p1_2_round3_http_inner_corrupt_long_truncation_and_unknown_endpoint(self):
        import tempfile
        from pathlib import Path
        from types import SimpleNamespace
        import run
        from live_io import LiveIO, LiveReadStop
        from portal_availability import PortalReadFailure
        from portal_virtual_display import portal_virtual_display_driver
        from private_input import PrivateInput
        from test_observation_pair import format_ui

        async def no_sleep(_delay: float) -> None:
            return None

        base_page = {
            'a11y_tree': {'className': 'android.widget.FrameLayout', 'text': '首页', 'children': []},
            'phone_state': {'packageName': 'com.autonavi.minimap', 'currentApp': '高德地图', 'activityName': ''},
            'device_context': {'screen_bounds': {'width': 1220, 'height': 2712}},
        }
        big_page = {
            **base_page,
            'a11y_tree': {
                'className': 'android.widget.FrameLayout',
                'children': [{'className': 'android.widget.TextView', 'text': f'item {i}', 'children': []} for i in range(960)],
            },
        }
        large_truncated = json.dumps({'status': 'success', 'result': {**big_page, 'protected': True}}, separators=(',', ':'))[:-1].encode()
        self.assertGreater(large_truncated.find(b'"protected":true'), 65536)

        self.server.state['versionResult'] = '0.7.28-pa5'
        for label, fast_reply in (
            ('inner500_private', (500, {'status': 'error', 'result': '{"private":true,'})),
            ('large_truncated', (200, large_truncated)),
            ('midtoken_truncated', (200, b'{"status":"success","protected":tr')),
            ('unknown_inner_protected', (200, {'status': 'error', 'error': 'unknown endpoint', 'result': {'protected': True}})),
        ):
            for use_live in (False, True):
                for action in ('read', 'shot'):
                    with tempfile.TemporaryDirectory() as tmp:
                        vd_client = PortalManagedVirtualDisplay(self.server.base_url, token=self.server.token)
                        drv = portal_virtual_display_driver(
                            self.server.base_url, vd_client, token=self.server.token, sleep=no_sleep,
                        )
                        try:
                            await drv.connect()
                            drv.display_id = await vd_client.open()
                            drv.compress_live_tree = True
                            trace = run.Trajectory(Path(tmp))
                            latch = run.SafetyLatch(trace)
                            priv = PrivateInput({'device': self.server.base_url}, drv, 'com.autonavi.minimap', latch)
                            if use_live:
                                LiveIO(priv).install()
                            priv.guard_screenshots()
                            cache = run.ScreenshotCache(drv, priv, latch, trace).install()
                            cache.model_package = 'com.autonavi.minimap'
                            provider = run.RestrictedProvider(drv, SimpleNamespace(_state_from_data=format_ui), latch, 'com.autonavi.minimap')
                            provider.private_input = priv
                            provider.screenshot_cache = cache
                            self.server.state['requests'].clear()
                            self.server.state['liveStateQueue'] = [fast_reply]
                            self.server.state['stateFullQueue'] = [(200, {'status': 'success', 'result': base_page})]
                            if action == 'read':
                                with self.assertRaises((PortalReadFailure, LiveReadStop)):
                                    await provider.get_state(fresh=True)
                            else:
                                with self.assertRaises((PortalReadFailure, LiveReadStop)):
                                    await drv.screenshot()
                            reqs = [p for _, p, _ in self.server.state['requests']]
                            self.assertFalse(any(p.startswith('/state_full') for p in reqs), f'{label} live={use_live} {action}: {reqs}')
                            self.assertFalse(any('screenshot' in p for p in reqs), f'{label} live={use_live} {action}: {reqs}')
                            self.assertTrue(drv.supports_live_state, label)
                        finally:
                            await vd_client.close()
                            await vd_client.aclose()
                            await drv.aclose()

        # Control: ordinary corrupted JSON without privacy/wrong-display markers STILL falls back once via fast_read_invalid.
        vd_client = PortalManagedVirtualDisplay(self.server.base_url, token=self.server.token)
        drv = portal_virtual_display_driver(
            self.server.base_url, vd_client, token=self.server.token, sleep=no_sleep,
        )
        try:
            await drv.connect()
            drv.display_id = await vd_client.open()
            drv.compress_live_tree = True
            self.server.state['requests'].clear()
            self.server.state['liveStateQueue'] = [(200, b'{not-json')]
            self.server.state['stateFullQueue'] = [(200, {'status': 'success', 'result': base_page})]
            got = await drv.get_ui_tree(filter=False)
            self.assertEqual(got['phone_state']['packageName'], 'com.autonavi.minimap')
            self.assertEqual(drv.live_fallback_reason, 'fast_read_invalid')
            sf_reqs = [p for _, p, _ in self.server.state['requests'] if p.startswith('/state_full')]
            self.assertEqual(len(sf_reqs), 1)
        finally:
            await vd_client.close()
            await vd_client.aclose()
            await drv.aclose()


if __name__ == '__main__':
    unittest.main()
