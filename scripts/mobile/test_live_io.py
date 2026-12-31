"""Exercise the SDK-facing, privacy and virtual-display observation stack offline."""
import asyncio
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

import run
from live_io import LiveIO, LiveReadStop
from mobile_trace import ManualTakeover, PolicyRejection
from portal_availability import PortalReadFailure
from private_input import PrivateHandoff, PrivateInput
from test_observation_pair import APP, Device, page, format_ui
from virtual_display import display_driver_class


class SDK(Device):
    async def ensure_connected(self):
        pass

    async def get_ui_tree(self, filter=True):
        return await self.read(filter=filter)


class LiveIOTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.trace = run.Trajectory(Path(temp.name))
        self.latch = run.SafetyLatch(self.trace)
        self.driver = d = display_driver_class(SDK)()
        d.display_id, d.surface_id = 4, 9
        d.read = AsyncMock(return_value=page())
        d.device = SimpleNamespace(shell=AsyncMock(return_value=d.image))
        self.private = PrivateInput({'device':'test'}, d, APP, self.latch)
        self.io = LiveIO(self.private).install()
        self.io.TREE_SECONDS = 0.03
        self.io.SCREENSHOT_SECONDS = 0.1
        self.io.RETRY_DELAY = 0
        self.io.STALE_ATTEMPTS = 2
        self.private.guard_screenshots()
        self.cache = run.ScreenshotCache(d, self.private, self.latch, self.trace).install()
        self.cache.model_package = APP
        self.private.on_state_change = self.latch.on_action = self.cache.invalidate
        self.provider = run.RestrictedProvider(d, SimpleNamespace(_state_from_data=format_ui), self.latch, APP)
        self.provider.private_input = self.private
        self.provider.screenshot_cache = self.cache

    async def test_immediate_tool_read_can_supply_only_the_before_guard(self):
        await self.provider.get_state(fresh=True)
        await self.cache.capture(known_tree=self.provider.last_raw_tree)
        self.assertEqual(self.driver.read.await_count, 2)
        self.assertEqual(self.ends('privacy_before')[0]['source'], 'fresh_tool_read')
        self.assertEqual(len(self.ends('privacy_after')), 1)
        # Repeated use of the same object after the capture must issue both reads.
        await self.cache.capture(known_tree=self.provider.last_raw_tree, fresh=True)
        self.assertEqual(self.driver.read.await_count, 4)

    async def test_action_or_wrong_task_invalidates_pre_guard_candidate(self):
        for reason in ('action', 'task', 'age', 'copy', 'display'):
            await self.provider.get_state(fresh=True)
            raw = self.provider.last_raw_tree
            if reason == 'action':
                self.cache.invalidate()
            elif reason == 'display':
                self.driver.display_id += 1
            elif reason == 'age':
                await asyncio.sleep(.26)
            elif reason == 'copy':
                raw = dict(raw)
            previous = self.driver.read.await_count
            shot = self.cache.capture(known_tree=raw, fresh=True)
            await (asyncio.create_task(shot) if reason=='task' else shot)
            self.assertEqual(self.driver.read.await_count - previous, 2, reason)

    def ends(self, name):
        return [r for r in self.trace.rows if r['event'] == 'end' and r['name'] == name]

    async def test_normal_capture_traces_and_one_use_tree_are_preserved(self):
        self.assertEqual(await self.driver.screenshot(), self.driver.image)
        self.assertEqual((await self.provider.get_state()).formatted_text, '路线')
        self.assertEqual(self.driver.read.await_count, 2)
        self.driver.device.shell.assert_awaited_once_with('screencap -p -d 9', encoding=None)
        self.assertEqual(len(self.ends('ui_tree')), 2)
        for name in ('privacy_before','capture_transfer','privacy_after','screenshot_io'):
            self.assertEqual(len(self.ends(name)), 1)
            self.assertEqual(self.ends(name)[0]['status'], 'success')
        self.assertEqual(self.ends('get_state')[0]['source'], 'screenshot_guard')
        self.assertFalse(self.trace.summary()['unfinished'])

    async def test_virtual_shell_hang_cancels_without_background_tasks_or_actions(self):
        cancelled = []
        async def hung(*args, **kwargs):
            try:
                await asyncio.Event().wait()
            finally:
                cancelled.append(True)
        self.driver.device.shell.side_effect = hung
        self.io.SCREENSHOT_SECONDS = 0.03
        with self.assertRaises(LiveReadStop):
            await asyncio.wait_for(run.real_screenshots(self.driver), 1)
        self.assertEqual(len(cancelled), 2)
        self.assertEqual(self.driver.read.await_count, 2)
        self.assertEqual([r['reasonCode'] for r in self.ends('screenshot_io')], ['timeout']*2)
        # Even an SDK swallowing the exception cannot perform its next action.
        tap = AsyncMock()
        with self.assertRaises(LiveReadStop):
            await self.latch.action(tap)
        tap.assert_not_awaited()
        inference = AsyncMock()
        with self.assertRaises(LiveReadStop):
            await run.traced_inference_call(inference, self.trace, latch=self.latch)
        inference.assert_not_awaited()
        self.assertFalse(self.trace.summary()['unfinished'])

    async def test_sdk_tree_hang_retries_read_only_once(self):
        cancelled = []
        async def hung(**kwargs):
            try:
                await asyncio.Event().wait()
            finally:
                cancelled.append(True)
        self.driver.read.side_effect = hung
        with self.assertRaises(LiveReadStop):
            await asyncio.wait_for(self.provider.get_state(), 1)
        self.assertEqual(len(cancelled), 2)
        self.assertEqual([r['reasonCode'] for r in self.ends('ui_tree')], ['timeout']*2)
        self.driver.device.shell.assert_not_called()

    async def test_post_guard_timeout_discards_image_and_reruns_all_checks(self):
        self.driver.read.side_effect = [page(), TimeoutError(), page(), page()]
        self.assertEqual(await self.driver.screenshot(), self.driver.image)
        self.assertEqual(self.driver.device.shell.await_count, 2)
        self.assertEqual(self.driver.read.await_count, 4)
        self.assertEqual([r['status'] for r in self.ends('privacy_after')], ['error','success'])
        self.assertFalse(self.latch.failure)

    async def test_post_guard_retry_encounters_private_page_no_pixels_escape(self):
        self.driver.read.side_effect = [page(), TimeoutError(), page('验证码')]
        self.private.fields = lambda data: [(data['a11y_tree'], 'otp', False)] if data['a11y_tree']['text'] == '验证码' else []
        with self.assertRaises(PrivateHandoff):
            await self.driver.screenshot()
        self.assertTrue((self.trace.root / 'private-evidence').exists())
        self.assertTrue(self.private.protected)
        self.assertIsNone(self.private.last_clean_tree)
        self.assertIsNone(self.cache.take_model_tree())
        self.driver.device.shell.assert_awaited_once()

    async def test_cache_hit_requires_fresh_tree_and_can_never_reuse_a_stale_one(self):
        await self.driver.screenshot()
        self.driver.read.side_effect = [{**page(), 'snapshotAgeMs': 20}, page(), page()]
        await self.driver.screenshot()
        self.assertEqual(self.driver.device.shell.await_count, 2)
        self.assertEqual(self.driver.read.await_count, 5)

    async def test_stale_hidden_display_keeps_diagnostic_and_partial_without_relaunch(self):
        self.driver.read.return_value = {**page(), 'degraded': True}
        lookup = run.LookupProgress('从当前位置去测试站，地铁和打车各要多久多少钱', APP)
        lookup.legs['metro'] = ('我的位置','测试站','地铁23分钟，4元')
        lookup.frames.append('001-before-read-text')
        req = dict(liveLookup=True, _lookup=lookup, _hiddenDisplay=True, _activeAdb='test',
                   _package=APP, artifactDir=str(self.trace.root))
        async def execute(*args):
            await self.provider.get_state()
        with patch.object(run, 'execute', side_effect=execute) as start, patch.object(run, 'app_frozen', return_value='test') as frozen:
            result = await run.run_with_fallback(req, self.trace)
        self.assertEqual(self.driver.read.await_count, 2)
        self.assertEqual(result['waitReason'], 'call_user')
        self.assertIn('地铁23分钟', result['partialResult'])
        self.assertEqual(result['evidenceFrames'], ['001-before-read-text.png'])
        self.assertIn('旧画面', result['summary'])
        self.assertIn('可先看已有结果，或回复「重新查询」再试。', result['summary'])
        self.assertNotIn('请补充', result['summary'])
        start.assert_awaited_once()
        frozen.assert_awaited_once()
        self.assertEqual(req.get('_appFrozen'), 'test')
        (self.trace.root / 'private-evidence').touch()
        self.assertNotIn('partialResult', run.lookup_outcome(lookup, self.trace.root, '', 1))

    async def test_external_cancellation_and_policy_block_are_never_retried(self):
        for exc in (asyncio.CancelledError(), PolicyRejection('拒绝')):
            self.driver.read.reset_mock()
            self.driver.read.side_effect = exc
            with self.assertRaises(type(exc)):
                await self.driver.screenshot()
            self.driver.read.assert_awaited_once()
        self.driver.device.shell.assert_not_called()

    async def test_http_reader_already_retried_no_third_get(self):
        self.driver.read.side_effect = PortalReadFailure('/state_full', 'read', retryable=True)
        with self.assertRaises(LiveReadStop):
            await self.provider.get_state()
        self.driver.read.assert_awaited_once()

    async def test_takeover_during_failed_read_stops_recovery(self):
        control = self.trace.root / 'control'
        self.latch.control_file = str(control)
        async def first_read(**kwargs):
            control.write_text('{"paused":true}')
            raise TimeoutError()
        self.driver.read.side_effect = first_read
        with self.assertRaises(ManualTakeover):
            await self.driver.screenshot()
        self.driver.read.assert_awaited_once()
        self.driver.device.shell.assert_not_called()

    async def test_no_result_offers_retry_only(self):
        lookup = run.LookupProgress('微信查一下', 'com.tencent.mm')
        out = run.lookup_outcome(lookup, self.trace.root, '手机截图超时。', 0, interrupted=True)
        self.assertEqual(out['summary'], '手机截图超时。本轮读取中断。可回复「重新查询」再试。')
        self.assertNotIn('已有结果', out['summary'])

    async def test_outer_deadline_includes_guard_and_capture_time_together(self):
        self.io.TREE_SECONDS = 0.15
        self.io.SCREENSHOT_SECONDS = 0.055
        async def read(**kwargs):
            await asyncio.sleep(0.035)
            return page()
        self.driver.read.side_effect = read
        with self.assertRaises(LiveReadStop):
            await self.driver.screenshot()
        self.assertEqual([r['reasonCode'] for r in self.ends('screenshot_io')], ['timeout']*2)
        self.assertIsNone(self.cache.take_model_tree())
        self.assertIsNone(self.private.last_clean_tree)

    async def test_heavy_page_stale_snapshot_recovers_within_default_stale_attempts(self):
        self.io.STALE_ATTEMPTS = LiveIO.STALE_ATTEMPTS
        stale = {**page(), 'degraded': True}
        self.driver.read.side_effect = [stale, stale, stale, page()]
        self.assertEqual((await self.provider.get_state()).formatted_text, '路线')
        self.assertEqual(self.driver.read.await_count, 4)
        self.assertFalse(self.latch.failure)

    async def test_cold_start_live_unavailable_recovers_across_app_load_attempts_with_single_relaunch(self):
        import time
        from virtual_display import LiveDisplayNotReady

        self.io.APP_LOAD_ATTEMPTS = LiveIO.APP_LOAD_ATTEMPTS
        self.driver._launch_at = time.monotonic()
        self.driver.start_app = AsyncMock()
        self.driver.read.side_effect = [
            LiveDisplayNotReady('live_unavailable'),
            LiveDisplayNotReady('live_unavailable'),
            LiveDisplayNotReady('live_unavailable'),
            page(),
        ]
        self.assertEqual((await self.provider.get_state()).formatted_text, '路线')
        self.assertEqual(self.driver.read.await_count, 4)
        # Exactly one bounded cold-start relaunch on attempt 2 (never mid-run after load completes).
        self.driver.start_app.assert_awaited_once_with(APP)
        self.assertFalse(self.latch.failure)

        # Persistent live_unavailable still stops cleanly after APP_LOAD_ATTEMPTS instead of hanging forever.
        self.driver.start_app.reset_mock()
        self.driver._launch_at = time.monotonic()
        self.driver.read.side_effect = LiveDisplayNotReady('live_unavailable')
        with self.assertRaises(LiveReadStop):
            await self.provider.get_state()
        self.assertEqual(self.driver.read.await_count, 4 + LiveIO.APP_LOAD_ATTEMPTS)
        self.driver.start_app.assert_awaited_once_with(APP)

    async def test_private_page_never_retries_or_relaunches_on_live_unavailable(self):
        import time
        from virtual_display import LiveDisplayNotReady

        self.private.protected = True
        self.driver._launch_at = time.monotonic()
        self.driver.start_app = AsyncMock()
        self.driver.read.side_effect = LiveDisplayNotReady('live_unavailable')
        with self.assertRaises(LiveReadStop):
            await self.provider.get_state()
        self.driver.read.assert_awaited_once()
        self.driver.start_app.assert_not_awaited()

    async def test_p1_3_live_io_shares_single_fallback_budget_on_timeout_and_stale(self):
        import httpx

        self.io.STALE_ATTEMPTS = LiveIO.STALE_ATTEMPTS
        self.driver.compress_live_tree = True
        self.driver.supports_live_state = True
        for generic_exc_or_val, expected_exc in (
            (TimeoutError('generic timeout'), LiveReadStop),
            ({**page(), 'snapshotAgeMs': 501}, PortalReadFailure),
        ):
            self.latch.failure = None
            self.driver.read.reset_mock()
            if isinstance(generic_exc_or_val, BaseException):
                self.driver.read.side_effect = generic_exc_or_val
            else:
                self.driver.read.side_effect = None
                self.driver.read.return_value = generic_exc_or_val
            self.driver.portal = SimpleNamespace(
                tcp_available=True,
                local_tcp_port=8888,
                _tcp_request=AsyncMock(return_value=httpx.Response(500, json={'status': 'error', 'error': 'boom'})),
            )
            with self.assertRaises(expected_exc):
                await self.provider.get_state()
            self.assertEqual(self.driver.read.await_count, 1, repr(generic_exc_or_val))
