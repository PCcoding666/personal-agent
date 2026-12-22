import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

import httpx
from mobilerun_core_local.driver.portal_http import PortalHttpDriver

import portal_availability as availability
from mobile_trace import DeviceConnectionError, Trajectory
from portal_connection import portal_driver

PACKAGE = 'com.sankuai.meituan'
REQUEST_ID = '2a13fabc-b721-4522-b080-a17799c715b2'
TREE = {'phone_state': {'packageName': PACKAGE}, 'a11y_tree': {'className': 'FrameLayout'},
        'device_context': {'screen_bounds': {'width': 10, 'height': 20}}}


def state(interactive=True, locked=False):
    return {'status': 'success', 'result': {'interactive': interactive, 'keyguardLocked': locked}}


class WirelessReadTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.root = tempfile.TemporaryDirectory()
        self.addCleanup(self.root.cleanup)
        self.trace = Trajectory(self.root.name)
        self.calls = []
        self.sent_ids = []
        self.responses = {'/device_status': state, '/state_full': lambda: TREE}

        async def respond(request):
            self.calls.append((request.method, request.url.path, request.headers.get('Authorization')))
            if request.url.path == '/version':
                return httpx.Response(200, json={})
            self.assertEqual(request.method, 'GET')
            self.sent_ids.append(request.headers.get('X-Request-ID'))
            response = self.responses[request.url.path]()
            if isinstance(response, httpx.Response):
                return response
            return httpx.Response(200, json=response, headers={'X-Request-ID': request.headers.get('X-Request-ID', REQUEST_ID), 'Server-Timing':'queue;dur=1, headers;dur=2, handler;dur=15, secret;desc=fixture-token'})

        self.driver = portal_driver('http://fixture.invalid', 'fixture-token')
        await self.driver.transport.aclose()
        self.driver.transport = httpx.MockTransport(respond)
        await PortalHttpDriver.connect(self.driver)
        self.addAsyncCleanup(self.driver._http.aclose)

    async def check(self, allow_launch=False):
        return await availability.probe(self.driver, PACKAGE, allow_launch=allow_launch)

    async def test_locked_before_launch_does_not_read_tree(self):
        self.responses['/device_status'] = lambda: state(False, False)
        with self.assertRaises(availability.ScreenUnlockWait) as result:
            await availability.require_unlocked(self.driver, self.trace, allow_unlock_wait=True, before_launch=True)
        self.assertTrue(result.exception.before_launch)
        self.assertEqual(await self.check(True), 'locked')
        self.assertTrue(all(auth == 'Bearer fixture-token' for _, _, auth in self.calls))
        self.assertNotIn('/state_full', [path for _,path,_ in self.calls])

    async def test_old_status_or_malformed_booleans_never_prove_unlock(self):
        for response in [httpx.Response(404), state('true', False), {}, {'status': 'error','result':state()['result']}]:
            self.responses['/device_status'] = lambda: response
            self.assertEqual(await self.check(True), 'unavailable')
        self.assertNotIn('/state_full', [path for _,path,_ in self.calls])

    async def test_ready_requires_readable_target_and_bootstrap_requires_nonlock_app(self):
        self.assertEqual(await self.check(), 'ready')
        for pkg in ['com.miui.home','com.android.systemui','']:
            self.responses['/state_full'] = lambda: dict(TREE,phone_state={'packageName':pkg})
            self.assertEqual(await self.check(True), 'unlocked' if pkg == 'com.miui.home' else 'unavailable')
            self.assertEqual(await self.check(), 'wrong_app' if pkg == 'com.miui.home' else 'unavailable')
        self.responses['/state_full'] = lambda: dict(TREE,a11y_tree={})
        self.assertEqual(await self.check(), 'unavailable')

    async def test_http_guard_transforms_only_fresh_observations_and_keeps_lock_checks(self):
        availability.install_guarded_http_reader(self.driver, self.trace)
        checked_read = self.driver.get_ui_tree
        async def guarded(**kwargs):
            raw = await checked_read(**kwargs)
            return dict(raw, a11y_tree={'className':'FrameLayout','text':'guarded and augmented'})
        self.driver.get_ui_tree = guarded
        responses = iter([dict(TREE, degraded=True), TREE])
        self.responses['/state_full'] = lambda: next(responses)
        with patch.object(availability.asyncio, 'sleep', AsyncMock()):
            view = await availability.read_ui(self.driver, self.trace, PACKAGE, True, filter=False)
        self.assertEqual(view['a11y_tree']['text'], 'guarded and augmented')
        paths = [p for _, p, _ in self.calls if p != '/version']
        self.assertEqual(paths[-5:], ['/device_status', '/state_full', '/device_status', '/state_full', '/device_status'])
        self.responses['/state_full'] = lambda: TREE
        locks = iter([state(), state(locked=True)])
        self.responses['/device_status'] = lambda: next(locks)
        with self.assertRaises(availability.ScreenUnlockWait):
            await availability.read_ui(self.driver, self.trace, PACKAGE, True, filter=False)

    async def test_transient_tree_retries_once_and_traces_safe_fields(self):
        results = iter([httpx.Response(503, text='secret-query', headers={}), TREE])
        self.responses['/state_full'] = lambda: next(results)
        self.assertEqual(await availability.read_ui(self.driver,self.trace,PACKAGE,True,filter=False), TREE)
        ends = [r for r in self.trace.rows if r.get('portalPath') == '/state_full' and r['event'] == 'end']
        self.assertEqual(len(ends), 2)
        self.assertEqual(ends[0]['errorPhase'], 'response')
        self.assertNotEqual(ends[0]['requestId'], ends[1]['requestId'])
        self.assertEqual(ends[1]['portalTimingMs'], {'queue':1,'headers':2,'handler':15})
        self.assertRegex(ends[0]['requestId'], r'^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$')
        self.assertIn(ends[0]['requestId'], self.sent_ids)
        starts = [row for row in self.trace.path.read_text().splitlines() if json.loads(row)['event']=='start']
        self.assertTrue(any(json.loads(row).get('requestId') == ends[0]['requestId'] for row in starts))
        self.assertTrue(all(r['durationMs'] >= 0 for r in ends))
        self.assertNotIn('secret-query',json.dumps(self.trace.rows))
        self.assertNotIn('fixture-token',json.dumps(self.trace.rows))

    async def test_mid_launch_tree_is_retried_and_reason_is_traced(self):
        launching = dict(TREE, a11y_tree={'className':'FrameLayout','packageName':'com.miui.home'})
        trees = iter([launching, TREE])
        self.responses['/state_full'] = lambda: next(trees)
        with patch.object(availability.asyncio, 'sleep', AsyncMock()):
            self.assertEqual(await availability.read_ui(self.driver,self.trace,PACKAGE,True), TREE)
        ends = [r for r in self.trace.rows if r.get('portalPath') == '/state_full' and r['event'] == 'end']
        self.assertEqual(ends[0]['errorPhase'], 'validate')
        self.assertEqual(ends[0]['errorDetail'], 'Portal 前台应用与界面根节点不一致')
        # A malformed tree is still a hard failure with no retry.
        self.responses['/state_full'] = lambda: dict(TREE, a11y_tree={'children':'bad'})
        before = len(self.calls)
        with self.assertRaises(DeviceConnectionError):
            await availability.read_ui(self.driver,self.trace,PACKAGE,True)
        self.assertEqual([p for _,p,_ in self.calls[before:]].count('/state_full'), 1)

    async def test_transport_timeout_and_lock_between_reads(self):
        def timeout():
            raise httpx.ReadTimeout('private-token')
        self.responses['/state_full'] = timeout
        with self.assertRaisesRegex(DeviceConnectionError, '/state_full.*等待手机响应超时.*后台'):
            await availability.read_ui(self.driver,self.trace,PACKAGE,True)
        ends = [r for r in self.trace.rows if r.get('portalPath') == '/state_full' and r['event'] == 'end']
        self.assertEqual([r['errorPhase'] for r in ends], ['read','read'])
        states = iter([state(), state(locked=True)])
        self.responses['/device_status'] = lambda: next(states)
        with self.assertRaises(availability.ScreenUnlockWait) as result:
            await availability.read_ui(self.driver,self.trace,PACKAGE,True)
        self.assertFalse(result.exception.before_launch)

    async def test_mid_read_lock_is_detected_even_if_old_app_tree_looks_valid(self):
        states = iter([state(), state(locked=True)])
        self.responses['/device_status'] = lambda: next(states)
        with self.assertRaises(availability.ScreenUnlockWait):
            await availability.read_ui(self.driver,self.trace,PACKAGE,True)

    async def test_rejects_cached_tree_wrappers_and_retries_once(self):
        for payload in [
            dict(TREE, degraded=True, snapshotAgeMs=1),
            {'status':'success','degraded':True,'result':TREE},
            {'status':'success','result':json.dumps(dict(TREE,degraded=True))},
        ]:
            self.responses['/state_full'] = lambda: payload
            before = len(self.calls)
            self.assertEqual(await self.check(True), 'unavailable')
            self.assertEqual([p for _,p,_ in self.calls[before:]].count('/state_full'), 2)
        trees = iter([dict(TREE, degraded=True), TREE])
        self.responses['/state_full'] = lambda: next(trees)
        self.assertEqual(await self.check(), 'ready')

    async def test_bad_response_id_never_leaks_or_confirms_read(self):
        self.responses['/device_status'] = lambda: httpx.Response(200, json=state(),
                                                                  headers={'X-Request-ID':'private-token'})
        with self.assertRaises(DeviceConnectionError):
            await availability.require_unlocked(self.driver,self.trace)
        row = self.trace.rows[-1]
        self.assertEqual(row['errorPhase'],'response')
        self.assertNotIn('private-token', json.dumps(self.trace.rows))
        self.assertIn(row['requestId'], self.sent_ids)

    async def test_strict_read_rejects_conflicting_roots_hidden_windows_and_malformed_children(self):
        for root in (
                {'className':'FrameLayout','packageName':'com.android.systemui'},
                {'className':'FrameLayout','isVisibleToUser':False},
                {'children':'not a node'},
                {'className':'FrameLayout','children':[123]},
                {'children':[{'className':'TextView','isVisibleToUser':False}]},
                {'children':[{}]}):
            with self.subTest(root=root):
                self.responses['/state_full'] = lambda: dict(TREE,a11y_tree=root)
                self.assertEqual(await self.check(True), 'unavailable')
                with self.assertRaises(DeviceConnectionError):
                    await availability.read_ui(self.driver,self.trace,PACKAGE,True)
        # Embedded app content can legitimately originate from a different Android package.
        mixed = dict(TREE,a11y_tree={'packageName':PACKAGE,'children':[
            {'className':'TextView','packageName':'com.embedded.library','isVisibleToUser':True}]})
        self.responses['/state_full'] = lambda: mixed
        self.assertEqual(await self.check(), 'ready')
        self.assertEqual(await availability.read_ui(self.driver,self.trace,PACKAGE,True), mixed)
        # Existing cross-app readers accept the regular SDK tree as before.
        original = dict(TREE,a11y_tree={'className':'FrameLayout','packageName':'com.private.app'})
        self.responses['/state_full'] = lambda: original
        self.assertEqual(await availability.read_ui(self.driver,self.trace), original)

    async def test_normal_prelaunch_path_uses_only_get_before_lock_wait(self):
        import run
        self.driver._connected = False
        self.responses['/device_status'] = lambda: state(locked=True)
        req = {'artifactDir': self.root.name, 'scenario': 'nearby_restaurants', 'mode':'preview',
               'apiKeyEnv':'FIXTURE_MODEL_KEY', 'device':'http://fixture.invalid'}
        with patch('portal_connection.portal_driver', return_value=self.driver), patch.object(Path, 'home', return_value=Path(self.root.name)):
            with self.assertRaises(availability.ScreenUnlockWait):
                await run.execute(req, self.trace)
        self.assertEqual({method for method, path, auth in self.calls}, {'GET'})

    async def test_private_mode_and_wrong_app_never_signal_auto_resume(self):
        self.responses['/state_full'] = lambda: dict(TREE,phone_state={'packageName':'com.private.app'})
        with self.assertRaises(availability.WrongApp):
            await availability.read_ui(self.driver,self.trace,PACKAGE,True)
        self.responses['/device_status'] = lambda: state(locked=True)
        with self.assertRaises(DeviceConnectionError) as result:
            await availability.read_ui(self.driver,self.trace)
        self.assertEqual(result.exception.code,'screen_locked')

    async def test_unlocked_shade_over_target_is_reported_as_system_cover(self):
        # Seen on the Redmi right after unlock: keyguard gone, Meituan resumed, shade still in front.
        self.responses['/state_full'] = lambda: dict(TREE,phone_state={'packageName':'com.android.systemui'})
        with self.assertRaises(availability.SystemCovered):
            await availability.read_ui(self.driver,self.trace,PACKAGE,True)
        self.assertEqual(await self.check(allow_launch=True),'unavailable')  # watcher keeps waiting

class SlowLinkTests(unittest.IsolatedAsyncioTestCase):
    async def test_only_mid_response_wait_is_relaxed(self):
        from portal_connection import SLOW_LINK_READ_SEC, tolerate_slow_link
        driver = portal_driver('http://fixture.invalid', 'fixture-token')
        driver._client = httpx.AsyncClient(timeout=20)
        self.addAsyncCleanup(driver._client.aclose)
        tolerate_slow_link(driver)
        self.assertEqual(driver._client.timeout.read, SLOW_LINK_READ_SEC)
        self.assertEqual(driver._client.timeout.connect, 20)
        tolerate_slow_link(object())  # unconnected or USB drivers are left alone


class AdbReadTests(unittest.IsolatedAsyncioTestCase):
    """USB and network adb (hidden display) read through the Portal client, not the HTTP driver."""
    def driver(self, *trees):
        from unittest.mock import Mock
        d = Mock(spec=['get_ui_tree', 'display_id']); d.display_id = 7
        d.get_ui_tree = AsyncMock(side_effect=list(trees)); return d

    async def test_stale_snapshots_are_refused_until_a_fresh_read(self):
        old = dict(TREE, degraded=True, degradedReason='a11y_timeout', snapshotAgeMs=62263)
        d = self.driver(old, old, TREE)
        with patch.object(availability.asyncio, 'sleep', AsyncMock()):
            self.assertEqual(await availability.read_ui(d, None, PACKAGE, True), TREE)
        self.assertEqual(d.get_ui_tree.await_count, 3)

    async def test_only_stale_snapshots_stop_with_a_clear_reason(self):
        old = dict(TREE, degraded=True, degradedReason='a11y_timeout', snapshotAgeMs=1)
        d = self.driver(*[old] * availability.ADB_STALE_READS)
        with patch.object(availability.asyncio, 'sleep', AsyncMock()):
            with self.assertRaisesRegex(availability.PortalReadFailure, '旧画面') as caught:
                await availability.read_ui(d, None, PACKAGE, True)
        self.assertFalse(caught.exception.retryable)
        self.assertEqual(caught.exception.phase, 'stale')

    async def test_transient_invalid_tree_during_navigation_is_retried_once(self):
        broken = {'status': 'error'}
        d = self.driver(broken, TREE)
        with patch.object(availability.asyncio, 'sleep', AsyncMock()):
            self.assertEqual(await availability.read_ui(d, None, PACKAGE, False), TREE)
        self.assertEqual(d.get_ui_tree.await_count, 2)

        d_fail = self.driver(broken, broken)
        with patch.object(availability.asyncio, 'sleep', AsyncMock()):
            with self.assertRaisesRegex(ValueError, 'Portal 界面数据格式无效'):
                await availability.read_ui(d_fail, None, PACKAGE, False)
        self.assertEqual(d_fail.get_ui_tree.await_count, 2)

    async def test_hidden_display_wrong_app_is_not_a_lock(self):
        d = self.driver(dict(TREE, phone_state={'packageName': 'com.miui.home'}))
        with self.assertRaises(availability.WrongApp):
            await availability.read_ui(d, None, PACKAGE)


class LoopbackProxyTests(unittest.TestCase):
    def test_system_proxy_is_kept_for_others_and_skipped_for_localhost(self):
        from portal_connection import bypass_proxy_for_loopback
        from httpx._utils import get_environment_proxies
        system = {'http': 'http://127.0.0.1:7890', 'https': 'http://127.0.0.1:7890', 'socks': 'http://127.0.0.1:7890'}
        with patch.dict(os.environ, {'HOME': '/tmp'}, clear=True), patch('urllib.request.getproxies', return_value=system):
            bypass_proxy_for_loopback()
            self.assertEqual(os.environ['https_proxy'], 'http://127.0.0.1:7890')
            proxies = get_environment_proxies()
            self.assertIsNone(proxies['all://localhost'])
            self.assertIsNone(proxies['all://127.0.0.1'])
            self.assertEqual(proxies['https://'], 'http://127.0.0.1:7890')
        with patch.dict(os.environ, {'HTTPS_PROXY': 'http://proxy.invalid:1', 'NO_PROXY': 'corp.invalid'}, clear=True):
            bypass_proxy_for_loopback()
            self.assertNotIn('https_proxy', os.environ)
            self.assertEqual(os.environ['NO_PROXY'], 'corp.invalid,localhost,127.0.0.1,::1')


class WaitResultTests(unittest.TestCase):
    def test_only_nearby_read_auto_waits_and_preserves_prelaunch_flag(self):
        import io
        import run
        from unittest.mock import AsyncMock, patch
        for before_launch in (True, False):
            with tempfile.TemporaryDirectory() as root:
                request = {'artifactDir':root, 'scenario':'nearby_restaurants', 'mode':'preview',
                           'device':'http://fixture.invalid', 'timeoutSec':1}
                with patch.object(run.sys, 'stdin', io.StringIO(json.dumps(request))), \
                     patch.object(run.sys, 'stdout', io.StringIO()) as output, \
                     patch.object(run, 'execute', AsyncMock(side_effect=availability.ScreenUnlockWait(before_launch))):
                    self.assertEqual(run.main(), 0)
                result = json.loads(output.getvalue().removeprefix('PA_RESULT '))
                self.assertEqual((result['status'],result['waitReason']), ('waiting_user','screen_unlock'))
                self.assertEqual(result.get('unlockBeforeLaunch',False), before_launch)
                self.assertIn('解锁手机' if before_launch else '回到美团', result['summary'])

    def test_latch_preserves_real_read_error_classification(self):
        import run
        latch = run.SafetyLatch()
        issue = DeviceConnectionError('portal_unavailable','手机暂时不可读。')
        with self.assertRaises(DeviceConnectionError):
            latch.fail(issue)
        with self.assertRaises(DeviceConnectionError):
            latch.ensure()

class CliTests(unittest.TestCase):
    def test_checker_uses_only_authenticated_direct_gets(self):
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        from threading import Thread
        requests = []
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                requests.append((self.path, self.headers.get('Authorization')))
                response = {'/version': {}, '/device_status': state(), '/state_full': TREE}[self.path]
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(response).encode())
            def log_message(self, *args):
                pass
        with tempfile.TemporaryDirectory() as root, ThreadingHTTPServer(('127.0.0.1', 0), Handler) as server:
            thread = Thread(target=server.serve_forever, kwargs={'poll_interval':0.02})
            thread.start()
            try:
                secret = Path(root, 'token')
                secret.write_text('local-fixture')
                config = {'device':f'http://127.0.0.1:{server.server_port}', 'tokenFile':str(secret),'package':PACKAGE}
                env = dict(os.environ, HTTP_PROXY='http://127.0.0.1:1', NO_PROXY='')
                env.pop('MOBILERUN_DEVICE_TOKEN', None)
                result = subprocess.run([sys.executable, Path(availability.__file__)], input=json.dumps(config),
                                        env=env, capture_output=True, text=True, check=True, timeout=10)
            finally:
                server.shutdown()
                thread.join()
        self.assertEqual(json.loads(result.stdout), {'status':'ready'})
        self.assertEqual(requests, [(path,'Bearer local-fixture') for path in
                         ('/version','/device_status','/state_full','/device_status')])
