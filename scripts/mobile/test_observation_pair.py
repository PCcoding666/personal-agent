"""Run the FastAgent screenshot → state → tool sequence without a device."""
import asyncio
import io
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace

from PIL import Image

import run
from private_input import PRIVATE_IMAGE, PrivateInput


APP = "com.autonavi.minimap"


def page(label="路线", package=APP):
    return {
        "phone_state": {"packageName": package},
        "device_context": {"screen_bounds": {"width": 45, "height": 90}},
        "a11y_tree": {"className": "TextView", "text": label, "children": []},
    }


class Device:
    display_id = 38

    def __init__(self):
        self.reads = self.shots = 0
        self.data = page()
        self.next_tree = None
        image = io.BytesIO()
        Image.new("RGB", (45, 90), "green").save(image, "PNG")
        self.image = image.getvalue()

    async def get_ui_tree(self, filter=True):
        assert not filter
        self.reads += 1
        return self.data

    async def screenshot(self):
        self.shots += 1
        if self.next_tree:
            self.data, self.next_tree = self.next_tree, None
        return self.image

    async def tap(self, x, y):
        pass


def format_ui(data):
    return SimpleNamespace(phone_state=data["phone_state"], elements=[],
                           formatted_text=data["a11y_tree"]["text"])


class ObservationPairTests(unittest.IsolatedAsyncioTestCase):
    def setup_device(self, paired=True):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.now = 0.0
        self.device = d = Device()
        self.trace = run.Trajectory(Path(temp.name))
        self.latch = run.SafetyLatch(self.trace)
        self.private = PrivateInput({"device": "test"}, d, APP, self.latch)
        self.private.guard_screenshots()
        self.cache = run.ScreenshotCache(d, self.private, self.latch, self.trace, clock=lambda: self.now).install()
        self.cache.model_package = APP if paired else None
        self.private.on_state_change = self.latch.on_action = self.cache.invalidate
        self.provider = run.RestrictedProvider(d, SimpleNamespace(_state_from_data=format_ui), self.latch, APP)
        self.provider.private_input = self.private
        self.provider.screenshot_cache = self.cache

    async def test_text_first_still_reads_model_and_tool_trees_and_guards_explicit_capture(self):
        self.setup_device()
        ledger = run.LookupProgress('高德地图地铁和打车多少钱', APP)
        self.cache.skip_model_image = lambda: run.live_text_navigation(ledger, 'model', None)
        self.assertIsNone(await self.device.screenshot())
        await self.provider.get_state()
        nav = await self.provider.get_state(fresh=True)
        self.assertTrue(run.live_text_navigation(ledger, 'before-click', nav))
        self.assertEqual((self.device.reads, self.device.shots), (2, 0))
        for op in ('before-read-text', 'before-tap-point', 'before-tap-text', 'final'):
            self.assertFalse(run.live_text_navigation(ledger, op, nav))
        for args in (dict(protected=True), dict(repeated=2)):
            self.assertFalse(run.live_text_navigation(ledger, 'before-click', nav, **args))
        nav.elements = [{'text':'特惠快车'}]
        self.assertFalse(run.live_text_navigation(ledger, 'before-click', nav))
        await self.cache.capture(fresh=True)
        self.assertEqual((self.device.reads, self.device.shots), (4, 1))

    async def test_stable_model_and_tool_share_one_frame_and_keep_fresh_tool_validation(self):
        for paired in (False, True):
            self.setup_device(paired)
            for _ in range(3):
                frame = await self.device.screenshot()
                await self.provider.get_state()
                await self.provider.get_state(fresh=True)
                with self.trace.span("observe", "screenshot") as span:
                    saved = await self.cache.capture(known_tree=self.provider.last_raw_tree,
                                                     inside_span=True, span=span)
                self.assertEqual(saved, frame)
                await self.device.tap(1, 1)
            # Two private checks per shot, one fresh tool check, and only
            # the unpaired baseline performs a separate model-state read.
            self.assertEqual((self.device.reads, self.device.shots), (9 if paired else 12, 3))
            ends = [row for row in self.trace.rows if row["event"] == "end"]
            self.assertEqual(sum(row.get("source") == "screenshot_guard" for row in ends), 3 if paired else 0)
            self.assertEqual(sum(bool(row.get("cacheHit")) for row in ends), 3)

    async def test_cached_frame_uses_current_verification_tree_once_only(self):
        self.setup_device()
        self.device.data = page("倒计时 30秒")
        await self.device.screenshot()
        await self.provider.get_state()
        self.device.data = page("倒计时 29秒")
        await self.device.screenshot()
        self.assertEqual((await self.provider.get_state()).formatted_text, "倒计时 29秒")
        self.assertEqual((self.device.reads, self.device.shots), (3, 1))
        self.device.data = page("下一页")
        self.assertEqual((await self.provider.get_state()).formatted_text, "下一页")
        self.assertEqual(self.device.reads, 4)

    async def test_fresh_reads_after_actions_delays_display_change_or_cross_task(self):
        for reason in ("tap", "wait", "expired", "display", "tool", "final", "task", "main", "changed"):
            with self.subTest(reason=reason):
                self.setup_device()
                if reason == "main":
                    self.device.display_id = None
                await self.device.screenshot()
                if reason == "tap":
                    await self.device.tap(1, 1)
                elif reason == "wait":
                    await self.latch.action(lambda: asyncio.sleep(0), "wait")
                elif reason == "expired":
                    self.now += .26
                elif reason == "display":
                    self.device.display_id += 1
                elif reason == "changed":
                    self.private.screenshot_changed = True
                self.device.data = page("刚刚更新")
                if reason == "task":
                    ui = await asyncio.create_task(self.provider.get_state())
                elif reason == "final":
                    ui = await self.provider.get_final_state()
                else:
                    ui = await self.provider.get_state(fresh=reason == "tool")
                self.assertEqual(ui.formatted_text, "刚刚更新")
                self.assertEqual(self.device.reads, 3)

    async def test_never_reuse_ambiguous_stale_foreign_or_placeholder_frames(self):
        for reason in ("nav", "stale", "wrong", "placeholder", "invalid", "transition"):
            with self.subTest(reason=reason):
                self.setup_device()
                if reason == "nav":
                    self.device.next_tree = page("过渡")
                elif reason == "stale":
                    self.device.data["snapshotAgeMs"] = 20
                elif reason == "wrong":
                    self.device.data = page(package="other")
                elif reason == "placeholder":
                    self.device.image = PRIVATE_IMAGE
                elif reason == "invalid":
                    self.device.data["device_context"] = {}
                elif reason == "transition":
                    self.device.data["a11y_tree"]["packageName"] = "other"
                await self.device.screenshot()
                self.device.data = page("新结果")
                self.assertEqual((await self.provider.get_state()).formatted_text, "新结果")
                self.assertEqual(self.device.reads, 3)

    async def test_guard_and_manual_control_override_pending_data(self):
        self.setup_device()
        await self.device.screenshot()
        self.latch.cancel_file = self.trace.root / "cancel"
        self.latch.cancel_file.touch()
        with self.assertRaises(run.ManualTakeover):
            await self.provider.get_state()
        self.assertFalse(self.provider.recent)
        self.setup_device()
        self.device.next_tree = page("13812345678")
        self.device.next_tree["a11y_tree"].update(isEditable=True, hint="请输入手机号")
        with self.assertRaises(run.PrivateHandoff):
            await self.device.screenshot()
        self.assertTrue(self.private.protected)
        self.assertIsNone(self.cache.take_model_tree())
        self.assertTrue((self.trace.root / "private-evidence").exists())

    async def test_generic_text_first_navigation_and_reuse_recent_final_state(self):
        self.setup_device()
        generic_pkg = 'com.taobao.taobao'
        ledger = run.LookupProgress('搜东方树叶500ml茉莉花茶价格', generic_pkg)
        rich_ui = SimpleNamespace(
            phone_state={'packageName': generic_pkg},
            elements=[{'text': f'控件{i}', 'contentDescription': ''} for i in range(14)],
            formatted_text='搜索 东方树叶',
        )
        sparse_ui = SimpleNamespace(
            phone_state={'packageName': generic_pkg},
            elements=[{'text': '价格', 'contentDescription': ''}],
            formatted_text='价格',
        )
        # Generic read-only lookup skips expensive screenshots on text-rich initial nav (step < 3)
        # and pre-action clicks, while keeping step >= 3 model vision, sparse pages, and final frames.
        self.assertTrue(run.live_text_navigation(ledger, 'model', None, step=0))
        self.assertTrue(run.live_text_navigation(ledger, 'model', rich_ui, step=2))
        self.assertFalse(run.live_text_navigation(ledger, 'model', rich_ui, step=3))
        self.assertFalse(run.live_text_navigation(ledger, 'model', sparse_ui, step=1))
        self.assertTrue(run.live_text_navigation(ledger, 'before-click', rich_ui, step=4))
        self.assertFalse(run.live_text_navigation(ledger, 'before-click', sparse_ui, step=4))
        self.assertFalse(run.live_text_navigation(ledger, 'before-read-text', rich_ui, step=1))
        self.assertFalse(run.live_text_navigation(ledger, 'final', rich_ui, step=1))

        # reuse_recent_final_state reuses same-epoch fresh get_final_state once, and refreshes after mutation.
        first = await self.provider.get_final_state()
        self.assertEqual(self.device.reads, 1)
        reused = await self.provider.reuse_recent_final_state()
        self.assertIs(reused, first)
        self.assertEqual(self.device.reads, 1)
        # Second call after consumption or after mutation must do a fresh read.
        await self.provider.get_final_state()
        self.assertEqual(self.device.reads, 2)
        await self.device.tap(1, 1)
        await self.provider.reuse_recent_final_state()
        self.assertEqual(self.device.reads, 3)

    async def test_stationary_observe_and_privacy_share_one_read_without_live_io_and_keep_privacy(self):
        # 1. P1-1: Without LiveIO, a transient sensitive page or out-of-whitelist app appearing
        # within 250ms after get_state(fresh=True) MUST still be caught by a fresh privacy_before
        # read inside guard_screenshots(), returning PRIVATE_IMAGE with 0 raw screenshots.
        self.setup_device(paired=True)
        self.private.view_only = True
        await self.provider.get_state(fresh=True)
        self.assertIsNotNone(self.provider.last_raw_tree)
        # Screen turns sensitive 10ms later before capture() runs:
        self.now += 0.01
        sensitive = page("13800138000")
        sensitive["a11y_tree"].update(isEditable=True, hint="请输入手机号", inputType=3)
        self.device.data = sensitive
        blocked_shot = await self.cache.capture(known_tree=self.provider.last_raw_tree, fresh=True)
        self.assertEqual(blocked_shot, PRIVATE_IMAGE)
        self.assertEqual(self.device.shots, 0)
        self.assertEqual(self.device.reads, 2)

        # Out-of-whitelist app popping up within 250ms with sensitive password field also blocked with 0 shots.
        self.setup_device(paired=True)
        await self.provider.get_state(fresh=True)
        self.now += 0.01
        foreign_priv = page("secret-pw", package="com.bank.secret")
        foreign_priv["a11y_tree"].update(isEditable=True, isPassword=True, hint="请输入登录密码")
        self.device.data = foreign_priv
        with self.assertRaises(run.PrivateHandoff):
            await self.cache.capture(known_tree=self.provider.last_raw_tree, fresh=True)
        self.assertEqual(self.device.shots, 0)

        # 2. Bracket-safe post-capture reuse: cross-app model_packages shares privacy_after /
        # cache-hit verification tree with get_state (2 reads -> 1 read on cache hit).
        self.setup_device(paired=False)
        self.cache.model_packages = {APP, "com.sankuai.meituan"}
        self.device.data = page("美团首页", package="com.sankuai.meituan")
        await self.device.screenshot()
        reads_after_first_shot = self.device.reads
        ui = await self.provider.get_state()
        self.assertEqual(ui.phone_state["packageName"], "com.sankuai.meituan")
        self.assertEqual(self.device.reads, reads_after_first_shot)
        # Second stationary screenshot hits cache (1 read) and hands tree to get_state (0 extra reads): 2 -> 1!
        reads_before = self.device.reads
        await self.device.screenshot()
        ui2 = await self.provider.get_state()
        self.assertEqual(ui2.formatted_text, "美团首页")
        self.assertEqual(self.device.reads - reads_before, 1)

    async def test_every_mutating_action_and_retry_invalidates_stationary_cache_immediately(self):
        mutators = (
            "tap", "click", "type", "swipe", "launch", "start_app", "back", "key", "scroll",
            "install_app", "uninstall_app", "grant_permission", "set_clipboard", "set_target_display",
        )
        for action in mutators:
            with self.subTest(action=action):
                temp = TemporaryDirectory()
                self.addCleanup(temp.cleanup)
                self.now = 0.0
                d = Device()
                async def _noop(*_a, **_kw):
                    return None
                setattr(d, action, _noop)
                trace = run.Trajectory(Path(temp.name))
                latch = run.SafetyLatch(trace)
                priv = PrivateInput({"device": "test"}, d, APP, latch)
                priv.guard_screenshots()
                cache = run.ScreenshotCache(d, priv, latch, trace, clock=lambda: self.now).install()
                cache.model_package = APP
                priv.on_state_change = latch.on_action = cache.invalidate
                provider = run.RestrictedProvider(d, SimpleNamespace(_state_from_data=format_ui), latch, APP)
                provider.private_input = priv
                provider.screenshot_cache = cache

                await d.screenshot()
                epoch_before = cache.epoch
                await getattr(d, action)()
                self.assertGreater(cache.epoch, epoch_before, action)
                self.assertIsNone(cache.take_model_tree(), action)
                self.assertIsNone(cache._entry, action)

        # Retry / invalidate clears cached frame and pending model tree immediately too.
        self.setup_device(paired=True)
        await self.device.screenshot()
        epoch_before = self.cache.epoch
        self.cache.invalidate()
        self.assertGreater(self.cache.epoch, epoch_before)
        self.assertIsNone(self.cache.take_model_tree())
        self.assertIsNone(self.cache._entry)

    async def test_privacy_check_has_bounded_timeout_without_live_io(self):
        self.setup_device(paired=True)
        self.private.privacy_check_timeout_sec = 0.03

        async def hung_tree(filter=True):
            await asyncio.Event().wait()

        self.device.get_ui_tree = hung_tree
        started = asyncio.get_running_loop().time()
        with self.assertRaises(TimeoutError):
            await asyncio.wait_for(self.cache.capture(fresh=True), timeout=0.4)
        self.assertLess(asyncio.get_running_loop().time() - started, 0.25)
        self.assertEqual(self.device.shots, 0)
        self.assertIsNone(self.private.last_clean_tree)
        self.assertIsNone(self.cache.take_model_tree())
