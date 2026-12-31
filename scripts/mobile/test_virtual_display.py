import asyncio
from pathlib import Path
import unittest
from unittest.mock import patch

import virtual_display as vd


class ParseTests(unittest.TestCase):
    def test_parsers(self):
        self.assertEqual(vd.parse_new_display('[server] INFO: New display: 1220x2712/440 (id=3)'),3)
        self.assertIsNone(vd.parse_new_display('ERROR: --new-display is incompatible'))
        self.assertEqual(vd.parse_focused_display('  mTopFocusedDisplayId=3\n'),3)
        ids='Display 4630947033390710914 (HWC display 0): port=130\nDisplay 11529215048358343145 (Virtual display): displayName="scrcpy"'
        self.assertEqual(vd.parse_scrcpy_surface(ids),11529215048358343145)
        self.assertIsNone(vd.parse_scrcpy_surface(ids+'\nDisplay 7 (Virtual display): displayName="scrcpy"'))


class Base:
    def __init__(self, **kw): pass
    async def ensure_connected(self): pass
    async def get_ui_tree(self, filter=True): return {'phone_state':{'packageName':'com.sankuai.meituan','activityName':self.activity}}


class Device:
    def __init__(self, portal='0.7.28-pa1'): self.portal, self.cmds = portal, []
    async def shell(self, cmd, encoding='utf-8'):
        self.cmds.append(cmd)
        if cmd.startswith('dumpsys package com.mobilerun.portal'): return f'    versionName={self.portal}\n'
        if cmd.startswith('cmd package resolve-activity'): return 'priority=0\ncom.sankuai.meituan/com.meituan.MainActivity'
        if cmd.startswith('dumpsys SurfaceFlinger'): return 'Display 99 (Virtual display): displayName="scrcpy"'
        if cmd.startswith('screencap'): return b'\x89PNGdata'
        return 'ok'


class DriverTests(unittest.IsolatedAsyncioTestCase):
    def driver(self, portal='0.7.28-pa1', activity=None):
        d=vd.display_driver_class(Base)(); d.display_id=3; d.device=Device(portal); d.activity=activity; return d

    async def test_compressed_tree_preserves_full_filter_and_freshness(self):
        import gzip, json
        from portal_availability import StaleSnapshot
        from unittest.mock import AsyncMock
        tree = dict(phone_state=dict(packageName='com.example'), a11y_tree=dict(text='测试'),
                    device_context=dict(screen_bounds=dict(width=540,height=1200)))
        def packet(value):
            return gzip.compress(('Row: 0 result=' + json.dumps(value)).encode())
        d = self.driver()
        d.compress_live_tree = True
        d.device.shell = AsyncMock(return_value=packet({'result':json.dumps(tree)}))
        self.assertEqual(await d.get_ui_tree(filter=False), tree)
        self.assertIn('state_full?filter=false', d.device.shell.await_args.args[0])
        self.assertIn('gzip -1', d.device.shell.await_args.args[0])
        for stale in [dict(result=tree,degraded=True),dict(result=dict(tree,snapshotAgeMs=1))]:
            d.device.shell.return_value=packet(stale)
            with self.assertRaises(StaleSnapshot):
                await d.get_ui_tree()
        d.device.shell.return_value=packet(tree)[:-4]
        self.assertEqual((await d.get_ui_tree())['phone_state']['packageName'],'com.sankuai.meituan')
        self.assertFalse(d.compress_live_tree)

    async def test_pa4_authenticated_forward_pins_display_and_records_only_timing(self):
        import httpx
        from types import SimpleNamespace
        from unittest.mock import AsyncMock
        from portal_availability import PortalReadFailure, StaleSnapshot
        d = self.driver(portal='0.7.28-pa4')
        await d.set_target_display(3)
        d.compress_live_tree = True
        tree = dict(phone_state=dict(packageName='com.example'), a11y_tree=dict(text='private'),
                    device_context=dict(screen_bounds=dict(width=540,height=1200)))
        def response(**changes):
            data = dict(tree, pa_display=3, pa_timing=dict(tree=12,roots=1,focus=2,never='private'))
            data.update(changes)
            return httpx.Response(200,json=dict(status='success',result=data),headers={'X-PA-Read-Ms':'16'})
        request = AsyncMock(return_value=response())
        d.portal = SimpleNamespace(tcp_available=True, local_tcp_port=8888, _tcp_request=request)
        self.assertEqual(await d.get_ui_tree(filter=False), tree)
        self.assertEqual(request.await_args.args[2], 'http://127.0.0.1:8888/pa/live-state?display=3')
        self.assertEqual(d.live_timing,dict(roots=1,focus=2,tree=12,read=16,bytes=0))
        for bad, exc in [(response(pa_display=4),PortalReadFailure),(response(degraded=True),StaleSnapshot),
                         (response(snapshotAgeMs=2),StaleSnapshot),(httpx.Response(401),PortalReadFailure),
                         (httpx.Response(200,json={'status':'error','error':'live_busy'}),TimeoutError)]:
            request.return_value = bad
            with self.assertRaises(exc):
                await d.get_ui_tree(filter=False)
        self.assertFalse(any('content query' in c for c in d.device.cmds))
        await d.set_target_display(None)
        self.assertFalse(d.supports_live_state)

    async def test_every_gesture_names_the_display(self):
        d=self.driver()
        await d.tap(10,20); await d.swipe(1,2,3,4,0); await d.press_key_code(4); await d.start_app('com.sankuai.meituan')
        sent=[c for c in d.device.cmds if c.startswith(('input','am start'))]
        self.assertEqual(sent,['input -d 3 tap 10 20','input -d 3 swipe 1 2 3 4 0','input -d 3 keyevent 4','am start --display 3 -n com.sankuai.meituan/com.meituan.MainActivity'])
        self.assertEqual(await d.screenshot(),b'\x89PNGdata')
        self.assertIn('screencap -p -d 99',d.device.cmds)

    async def test_target_display_needs_patched_portal_and_is_cleared(self):
        d=self.driver()
        await d.set_target_display(3); await d.set_target_display(None)
        inserts=[c for c in d.device.cmds if c.startswith('content insert')]
        self.assertTrue(inserts[0].endswith('display_id:i:3')); self.assertTrue(inserts[1].endswith('display_id:i:0'))
        official=self.driver(portal='0.7.28')
        with self.assertRaisesRegex(Exception,'改版'): await official.set_target_display(3)
        self.assertFalse(any(c.startswith('content insert') for c in official.device.cmds))

    async def test_tree_from_focused_screen_is_refused(self):
        self.assertEqual((await self.driver().get_ui_tree())['phone_state']['packageName'],'com.sankuai.meituan')
        self.assertEqual((await self.driver(activity='').get_ui_tree())['phone_state']['packageName'],'com.sankuai.meituan')
        self.assertEqual((await self.driver(activity='com.miui.home.Launcher').get_ui_tree())['phone_state']['activityName'],'com.miui.home.Launcher')

    async def test_empty_tree_right_after_launch_is_retried(self):
        d=self.driver(); calls=[]
        async def flaky(filter=True):
            calls.append(1)
            return {'a11y_tree':None,'phone_state':{}} if len(calls)<3 else {'a11y_tree':{},'phone_state':{'packageName':'com.sankuai.meituan','activityName':''}}
        Base.get_ui_tree, original = (lambda self, filter=True: flaky(filter)), Base.get_ui_tree
        try: self.assertEqual((await d.get_ui_tree())['phone_state']['packageName'],'com.sankuai.meituan')
        finally: Base.get_ui_tree=original
        self.assertEqual(len(calls),3)

    async def test_half_open_link_ends_in_link_lost_not_a_hang(self):
        from mobile_trace import DeviceLinkLost
        d=self.driver()
        async def hang(cmd, encoding='utf-8'): await asyncio.sleep(3600)
        d.device.shell=hang
        with patch.object(vd,'INPUT_DEADLINE',0.05), patch.object(vd,'SCREENSHOT_DEADLINE',0.05):
            for call in (d.tap(1,2), d.start_app('com.sankuai.meituan'), d.screenshot(), d.ensure_on_display()):
                with self.assertRaises(DeviceLinkLost) as caught: await call
                self.assertEqual(caught.exception.code,'device_offline')
        async def stalled(filter=True): await asyncio.sleep(3600)
        async def wedged(filter=True): raise TimeoutError('portal content-provider state_full timed out after 15s')
        original=Base.get_ui_tree
        try:
            with patch.object(vd,'READ_DEADLINE',0.05):
                Base.get_ui_tree=lambda self, filter=True: stalled(filter)
                with self.assertRaises(DeviceLinkLost): await d.get_ui_tree()
                # The Portal's own read timeout (wedged accessibility) keeps its meaning.
                Base.get_ui_tree=lambda self, filter=True: wedged(filter)
                with self.assertRaises(TimeoutError) as caught: await d.get_ui_tree()
                self.assertNotIsInstance(caught.exception,DeviceLinkLost)
        finally: Base.get_ui_tree=original

    async def test_keyboard_is_never_switched(self):
        d=self.driver(); await d._setup_portal_keyboard()
        self.assertTrue(d._portal_keyboard_available); self.assertEqual(d.device.cmds,[])

    async def test_probe_portal_rejects_disabled_or_crashed_accessibility(self):
        self.assertTrue(vd.portal_accessibility_enabled('1', 'com.mobilerun.portal/.MobilerunAccessibilityService', ''))
        self.assertFalse(vd.portal_accessibility_enabled('0', 'com.mobilerun.portal/.MobilerunAccessibilityService', ''))
        self.assertFalse(vd.portal_accessibility_enabled('null', 'null', ''))
        self.assertFalse(vd.portal_accessibility_enabled('1', 'com.android.settings/.accessibility.AccessibilityMenuService', ''))
        self.assertFalse(vd.portal_accessibility_enabled('1', 'com.mobilerun.portal/.FakeMobilerunAccessibilityService', ''))
        self.assertFalse(vd.portal_accessibility_enabled('1', 'com.mobilerun.portal/.MobilerunAccessibilityService',
                                                         'Crashed services:{}\nCrashed services:{com.mobilerun.portal/.MobilerunAccessibilityService}'))
        self.assertIsNone(vd.portal_accessibility_enabled('ok', 'ok', 'ok'))
        self.assertIsNone(vd.portal_accessibility_enabled('1', "cmd: Can't find service: settings", ''))

        class FakePortal:
            async def connect(self): pass
            async def get_version(self): return '0.7.28-pa3'

        d = self.driver()
        async def a11y_off(cmd, encoding='utf-8'):
            if vd.A11Y_MARK in cmd:
                return f'1\n{vd.A11Y_MARK}\ncom.android.settings/.AccessibilityMenuService\n{vd.A11Y_MARK}\n'
            return 'ok'
        d.device.shell = a11y_off
        self.assertFalse(await d._probe_portal(FakePortal()))

        async def a11y_on(cmd, encoding='utf-8'):
            if vd.A11Y_MARK in cmd:
                return f'1\n{vd.A11Y_MARK}\ncom.mobilerun.portal/com.mobilerun.portal.service.MobilerunAccessibilityService\n{vd.A11Y_MARK}\n'
            return 'ok'
        d.device.shell = a11y_on
        self.assertTrue(await d._probe_portal(FakePortal()))

    async def test_get_apps_surfaces_accessibility_error_when_empty(self):
        from mobile_trace import DeviceConnectionError
        d = self.driver()
        Base.get_apps = lambda self, include_system=True: asyncio.sleep(0, [])
        async def a11y_error(cmd, encoding='utf-8'):
            if 'content://com.mobilerun.portal/packages' in cmd:
                return 'Row: 0 result={"status":"error","error":"Accessibility service not available"}\n'
            return 'ok'
        d.device.shell = a11y_error
        try:
            with self.assertRaises(DeviceConnectionError) as caught:
                await d.get_apps(include_system=True)
            self.assertEqual(caught.exception.code, 'portal_unavailable')
            self.assertIn('无障碍', str(caught.exception))

            async def other_error(cmd, encoding='utf-8'):
                if 'content://com.mobilerun.portal/packages' in cmd:
                    return 'Row: 0 result={"status":"error","error":"permission denied"}\n'
                return 'ok'
            d.device.shell = other_error
            with self.assertRaises(DeviceConnectionError) as caught2:
                await d.get_apps(include_system=True)
            self.assertIn('permission denied', str(caught2.exception))
        finally:
            del Base.get_apps



STACKS = """RootTask id=9 bounds=[0,0][1220,2712] displayId=0 userId=0
  taskId=9: com.miui.home/com.miui.home.launcher.Launcher bounds=[0,0][1220,2712] userId=0 visible=true
RootTask id=12 bounds=[0,0][1220,2712] displayId=5 userId=0
  taskId=12: com.miui.home/com.miui.home.launcher.SecondaryDisplayLauncher bounds=[0,0][1220,2712] userId=0 visible=false
RootTask id=14 bounds=[0,0][1220,2712] displayId=5 userId=0
  taskId=14: com.sankuai.meituan/com.meituan.MainActivity bounds=[0,0][1220,2712] userId=0 visible=true
"""


class FakeServer:
    """Stands in for the scrcpy server behind `adb forward`: a dummy byte, then video."""
    async def start(self):
        async def video(reader, writer):
            writer.write(b'\x00' + b'v' * 4096); await writer.drain()
            await reader.read()
            writer.close()
        self.server = await asyncio.start_server(video, '127.0.0.1', 0)
        return self.server.sockets[0].getsockname()[1]


class FakeProc:
    returncode = None
    def __init__(self): self.terminated = False
    def terminate(self): self.terminated = True; self.returncode = 0
    def kill(self): self.returncode = -9
    async def wait(self): return self.returncode


class Fake(vd.VirtualDisplay):
    def __init__(self, log, port, installed=True, after=STACKS):
        super().__init__('100.86.1.119:5555', log)
        self.fake_port, self.installed, self.after, self.calls, self.spawned = port, installed, after, [], []
    async def _adb(self, *args, timeout=30):
        self.calls.append(args)
        if args[:2] == ('shell', 'am stack list'):
            return 0, STACKS if not any(a[1].startswith('am display move-stack') for a in self.calls if a[0] == 'shell') else self.after
        if args[0] == 'shell' and args[1].startswith('sha256sum'):
            return 0, (self.digest if self.installed else '') + '  /data/local/tmp/pa-scrcpy-5.0.1.keep'
        if args[0] == 'forward' and args[1] == 'tcp:0':
            return 0, f'{self.fake_port}\n'
        return 0, ''
    async def _spawn(self, command):
        self.spawned.append(command)
        self.log_path.write_text('[server] INFO: New display: 1220x2712/440 (id=5)\n')
        self.proc = FakeProc(); return self.proc


class HiddenDisplayTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        import tempfile, hashlib
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.jar = Path(self.tmp.name) / 'scrcpy-server'; self.jar.write_bytes(b'jar')
        self.digest = hashlib.sha256(b'jar').hexdigest()
        self.server = FakeServer(); self.port = await self.server.start()
        self.addAsyncCleanup(self.server.server.wait_closed); self.addCleanup(self.server.server.close)
        patcher = patch.object(vd, 'scrcpy_server', return_value=('5.0.1', self.jar)); patcher.start(); self.addCleanup(patcher.stop)

    def fake(self, **kw):
        f = Fake(Path(self.tmp.name) / 'vd.log', self.port, **kw); f.digest = self.digest; return f

    async def test_opens_without_pushing_and_closes_its_forward(self):
        import os
        env_without_size = {k: v for k, v in os.environ.items() if k != 'PA_MOBILE_VIRTUAL_DISPLAY_SIZE'}
        with patch.dict(os.environ, env_without_size, clear=True):
            f = self.fake()
            self.assertEqual(await f.open(timeout=5), 5)
            self.assertFalse(any(a[0] == 'push' for a in f.calls))
            command = f.spawned[0]
            self.assertTrue(command.startswith('cp /data/local/tmp/pa-scrcpy-5.0.1.keep /data/local/tmp/pa-scrcpy-'))
            for option in ('new_display=610x1356/240', 'power_on=false', 'control=false', 'max_fps=1', 'cleanup=true',
                           'vd_destroy_content=true', 'display_ime_policy=hide'):
                self.assertIn(option, command)
            await f.close()
            self.assertTrue(f.proc.terminated)
            self.assertIn(('forward', '--remove', f'tcp:{self.port}'), f.calls)

    def test_virtual_display_size_env_override_and_validation(self):
        self.assertEqual(vd.resolve_virtual_display_size(env={}), '610x1356/240')
        self.assertEqual(vd.resolve_virtual_display_size(env={'PA_MOBILE_VIRTUAL_DISPLAY_SIZE': '720x1600/260'}), '720x1600/260')
        self.assertEqual(vd.resolve_virtual_display_size(env={'PA_MOBILE_VIRTUAL_DISPLAY_SIZE': '1220x2712/440'}), '1220x2712/440')
        for bad in ('bad;rm -rf /', '000x000/00', '9999x9999/999', '721x1600/260', '７２０x１６００/２６０', '100x200/80'):
            self.assertEqual(vd.resolve_virtual_display_size(env={'PA_MOBILE_VIRTUAL_DISPLAY_SIZE': bad}), '610x1356/240', bad)
        self.assertEqual(vd.resolve_virtual_display_size('1080x2400/420', env={'PA_MOBILE_VIRTUAL_DISPLAY_SIZE': '1220x2712/440'}), '1080x2400/420')
        with self.assertRaises(ValueError):
            vd.resolve_virtual_display_size('bad;id')

    async def test_pushes_the_server_once_when_missing(self):
        f = self.fake(installed=False)
        await f.open(timeout=5); await f.close()
        self.assertIn(('push', str(self.jar), '/data/local/tmp/pa-scrcpy-5.0.1.keep'), f.calls)

    async def test_hand_over_moves_only_the_app_to_the_main_screen(self):
        moved = STACKS.replace('RootTask id=14 bounds=[0,0][1220,2712] displayId=5', 'RootTask id=14 bounds=[0,0][1220,2712] displayId=0')
        f = self.fake(after=moved); f.display_id = 5
        self.assertTrue(await f.hand_over('com.sankuai.meituan'))
        self.assertEqual([a[1] for a in f.calls if a[1].startswith('am display')], ['am display move-stack 14 0'])
        stuck = self.fake(); stuck.display_id = 5
        self.assertFalse(await stuck.hand_over('com.sankuai.meituan'))
        none = self.fake(); none.display_id = 5
        self.assertFalse(await none.hand_over('com.example.absent'))

    def test_root_tasks_parser(self):
        self.assertEqual(vd.root_tasks(STACKS, 5, 'com.sankuai.meituan'), [14])
        self.assertEqual(vd.root_tasks(STACKS, 0, 'com.sankuai.meituan'), [])
        self.assertEqual(vd.root_tasks(STACKS, 5, 'com.sankuai'), [])
        self.assertEqual(vd.root_tasks(STACKS, 0, 'com.miui.home'), [9])
        tasks = vd.package_tasks(STACKS + """RootTask id=21 bounds=[0,0][1220,2712] displayId=0 userId=0
  taskId=21: com.tencent.mm/.ui.LauncherUI bounds=[0,0][1220,2712] userId=0 visible=false
RootTask id=22 bounds=[0,0][1220,2712] displayId=0 userId=0
  taskId=22: com.example.fg/.MainActivity bounds=[0,0][1220,2712] userId=0 visible=true
""", 'com.tencent.mm')
        self.assertEqual(tasks, [{'task_id': 21, 'display_id': 0, 'visible': False}])

    async def test_retire_tasks_parks_and_removes_only_virtual_display_tasks(self):
        wechat_stacks = """RootTask id=9 bounds=[0,0][1220,2712] displayId=0 userId=0
  taskId=9: com.tencent.mm/.ui.LauncherUI bounds=[0,0][1220,2712] userId=0 visible=true
RootTask id=18 bounds=[0,0][1220,2712] displayId=5 userId=0
  taskId=18: com.tencent.mm/.ui.LauncherUI bounds=[0,0][1220,2712] userId=0 visible=true
"""
        f = self.fake()
        f.display_id = 5
        async def custom_adb(*args, timeout=30):
            f.calls.append(args)
            if args[:2] == ('shell', 'am stack list'):
                return 0, wechat_stacks
            return 0, ''
        f._adb = custom_adb
        retired = await f.retire_tasks(['com.tencent.mm'])
        self.assertEqual(retired, [18])
        shell_cmds = [a[1] for a in f.calls if a[0] == 'shell']
        self.assertIn('input -d 5 keyevent 3', shell_cmds)
        self.assertIn('am stack remove 18', shell_cmds)
        self.assertNotIn('am stack remove 9', shell_cmds)
        self.assertFalse(any('force-stop' in c or 'pm clear' in c for c in shell_cmds))

    async def test_start_app_migrates_background_main_task_but_never_yanks_visible_main_foreground(self):
        bg_stacks = """RootTask id=9 bounds=[0,0][1220,2712] displayId=0 userId=0
  taskId=9: com.miui.home/.Launcher bounds=[0,0][1220,2712] userId=0 visible=true
RootTask id=21 bounds=[0,0][1220,2712] displayId=0 userId=0
  taskId=21: com.tencent.mm/.ui.LauncherUI bounds=[0,0][1220,2712] userId=0 visible=false
"""
        fg_stacks = """RootTask id=22 bounds=[0,0][1220,2712] displayId=0 userId=0
  taskId=22: com.tencent.mm/.ui.LauncherUI bounds=[0,0][1220,2712] userId=0 visible=true
"""
        class StackDevice(Device):
            def __init__(self, stacks):
                super().__init__('0.7.28-pa4')
                self.stacks = stacks
            async def shell(self, cmd, encoding='utf-8'):
                if cmd == 'am stack list':
                    self.cmds.append(cmd)
                    return self.stacks
                if cmd.startswith('cmd package resolve-activity'):
                    self.cmds.append(cmd)
                    return 'priority=0\ncom.tencent.mm/.ui.LauncherUI'
                return await super().shell(cmd, encoding=encoding)

        d_bg = vd.display_driver_class(Base)()
        d_bg.display_id = 7
        d_bg.device = StackDevice(bg_stacks)
        await d_bg.start_app('com.tencent.mm')
        self.assertIn('am display move-stack 21 7', d_bg.device.cmds)
        self.assertLess(
            d_bg.device.cmds.index('am display move-stack 21 7'),
            d_bg.device.cmds.index('am start --display 7 -n com.tencent.mm/.ui.LauncherUI'),
        )
        self.assertFalse(any('force-stop' in c for c in d_bg.device.cmds))

        # When the user is actively viewing WeChat on display 0 (visible=true), never yank it off display 0.
        d_fg = vd.display_driver_class(Base)()
        d_fg.display_id = 7
        d_fg.device = StackDevice(fg_stacks)
        await d_fg.start_app('com.tencent.mm')
        self.assertFalse(any(c.startswith('am display move-stack') for c in d_fg.device.cmds))
        self.assertFalse(any('force-stop' in c for c in d_fg.device.cmds))

    async def test_reattach_app_stage2_resets_virtual_surface_without_touching_main_screen(self):
        class WechatDevice(Device):
            async def shell(self, cmd, encoding='utf-8'):
                if cmd.startswith('cmd package resolve-activity'):
                    self.cmds.append(cmd)
                    return 'priority=0\ncom.tencent.mm/.ui.LauncherUI'
                return await super().shell(cmd, encoding=encoding)

        d = vd.display_driver_class(Base)()
        d.display_id = 8
        d.device = WechatDevice('0.7.28-pa4')
        await d.reattach_app('com.tencent.mm', stage=2)
        self.assertIn('input -d 8 keyevent 3', d.device.cmds)
        self.assertIn('am start --display 8 --activity-clear-top --activity-single-top -n com.tencent.mm/.ui.LauncherUI', d.device.cmds)
        self.assertFalse(any('force-stop' in c or 'display 0' in c or '-d 0' in c for c in d.device.cmds))

    async def test_cold_start_live_unavailable_retries_until_ready_and_fast_app_has_zero_delay(self):
        import httpx
        from types import SimpleNamespace
        from unittest.mock import AsyncMock

        d = vd.display_driver_class(Base)()
        d.display_id = 3
        d.device = Device('0.7.28-pa4')
        await d.set_target_display(3)
        d.compress_live_tree = True
        d.COLD_START_UNAVAILABLE_DELAYS = (0.0, 0.0, 0.0, 0.0, 0.0)
        tree = dict(phone_state=dict(packageName='com.ss.android.article.news'), a11y_tree=dict(text='头条'),
                    device_context=dict(screen_bounds=dict(width=610, height=1356)))
        ok_resp = httpx.Response(200, json=dict(status='success', result=dict(tree, pa_display=3)))
        unavail_resp = httpx.Response(200, json=dict(status='error', error='live_unavailable'))
        timeout_resp = httpx.Response(200, json=dict(status='error', error='live_timeout'))

        # 1. Fast app: succeeds on first probe with zero retries and zero sleeps.
        request = AsyncMock(return_value=ok_resp)
        d.portal = SimpleNamespace(tcp_available=True, local_tcp_port=8888, _tcp_request=request)
        await d.start_app('com.sankuai.meituan')
        with patch('virtual_display.asyncio.sleep', AsyncMock()) as sleeper:
            got = await d.get_ui_tree(filter=False)
        self.assertEqual(got, tree)
        sleeper.assert_not_awaited()
        self.assertNotIn('retries', d.live_timing)
        self.assertIsNone(d._launch_at)

        # 2. Cold-start app (e.g. OL-03 今日头条 / VB-039 抖音 / VB-119 闲鱼): 4 live_unavailable then ready.
        request = AsyncMock(side_effect=[unavail_resp, unavail_resp, unavail_resp, unavail_resp, ok_resp])
        d.portal = SimpleNamespace(tcp_available=True, local_tcp_port=8888, _tcp_request=request)
        await d.start_app('com.sankuai.meituan')
        got2 = await d.get_ui_tree(filter=False)
        self.assertEqual(got2, tree)
        self.assertEqual(request.await_count, 5)
        self.assertEqual(d.live_timing.get('retries'), 4)
        self.assertIsNone(d._launch_at)

        # 3. live_timeout must NOT spin inside DisplayDriver (immediate raise so outer timeouts stay bounded).
        request = AsyncMock(return_value=timeout_resp)
        d.portal = SimpleNamespace(tcp_available=True, local_tcp_port=8888, _tcp_request=request)
        with self.assertRaises(vd.LiveDisplayNotReady) as caught:
            await d.get_ui_tree(filter=False)
        self.assertEqual(caught.exception.reason, 'live_timeout')
        self.assertEqual(request.await_count, 1)

    def test_black_screenshot_detects_main_screen_flag_secure_with_status_bar_but_passes_dark_mode_ui(self):
        import io
        from PIL import Image, ImageDraw
        # Main-screen FLAG_SECURE blackout: white top status bar + edge floating button, pure (0,0,0) app body
        sec = Image.new('RGB', (1220, 2712), (0, 0, 0))
        d1 = ImageDraw.Draw(sec)
        d1.rectangle((40, 20, 1180, 110), fill=(255, 255, 255))
        d1.rectangle((1160, 1200, 1215, 1320), fill=(127, 127, 127))
        b1 = io.BytesIO(); sec.save(b1, format='PNG')
        self.assertTrue(vd.is_black_screenshot(b1.getvalue()))

        # Real dark-mode WeChat UI (#111111 background, not pure (0,0,0)) must NOT be treated as blacked-out
        dark = Image.new('RGB', (1220, 2712), (17, 17, 17))
        b2 = io.BytesIO(); dark.save(b2, format='PNG')
        self.assertFalse(vd.is_black_screenshot(b2.getvalue()))

    async def test_probe_only_needs_a_portal_version(self):
        class Portal:
            def __init__(self, version, prefer_tcp=False, device=None):
                self.version, self.prefer_tcp, self.device = version, prefer_tcp, device
            async def connect(self): pass
            async def get_version(self): return self.version
        d = vd.display_driver_class(Base)()
        self.assertTrue(await d._probe_portal(Portal('0.7.28-pa3')))
        no_tcp_dev = type('D', (), {'shell': lambda self, cmd: asyncio.sleep(0, result=vd.PORTAL_TCP_NO_LISTEN if '1F90' in cmd else 'ok')})()
        p_skip = Portal('0.7.28-pa4', prefer_tcp=True, device=no_tcp_dev)
        p_skip.calls = 0
        async def counted_gv():
            p_skip.calls += 1
            return p_skip.version
        p_skip.get_version = counted_gv
        self.assertTrue(await d._probe_portal(p_skip))
        self.assertFalse(p_skip.prefer_tcp)
        # Immediate follow-up get_version inside AndroidDriver.connect() reuses the probed value once.
        self.assertEqual(await p_skip.get_version(), '0.7.28-pa4')
        self.assertEqual(p_skip.calls, 1)
        self.assertEqual(await p_skip.get_version(), '0.7.28-pa4')
        self.assertEqual(p_skip.calls, 2)
        yes_tcp_dev = type('D', (), {'shell': lambda self, cmd: asyncio.sleep(0, result='0: 0100007F:1F90 00000000:0000 0A' if '1F90' in cmd else 'ok')})()
        p_keep = Portal('0.7.28-pa4', prefer_tcp=True, device=yes_tcp_dev)
        self.assertTrue(await d._probe_portal(p_keep))
        self.assertTrue(p_keep.prefer_tcp)
        self.assertFalse(await d._probe_portal(Portal('unknown')))

    async def test_pa5_and_higher_versions_hit_fast_read_while_older_versions_use_generic_channel(self):
        import httpx
        from types import SimpleNamespace
        from unittest.mock import AsyncMock

        for version in ('0.7.28-pa4', '0.7.28-pa5', '0.7.28-pa6', '0.7.28-pa12', '0.8.0-pa5-shell'):
            self.assertTrue(vd.portal_supports_live_state(f'    versionName={version}\n'), version)
            self.assertTrue(vd.portal_supports_live_state(version), version)
        for version in ('0.7.28-pa3', '0.7.28-pa1', '0.7.28-pa', '0.7.28', ''):
            self.assertFalse(vd.portal_supports_live_state(f'    versionName={version}\n'), version)
        self.assertTrue(vd.portal_supports_live_state('0.7.28-pa3', capabilities=['core', 'live_state']))

        tree = dict(phone_state=dict(packageName='com.example'), a11y_tree=dict(text='ok'),
                    device_context=dict(screen_bounds=dict(width=540, height=1200)))
        ok_resp = httpx.Response(200, json=dict(status='success', result=dict(tree, pa_display=3)))

        for version in ('0.7.28-pa5', '0.7.28-pa6'):
            d = vd.display_driver_class(Base)()
            d.display_id = 3
            d.device = Device(version)
            d.activity = ''
            await d.set_target_display(3)
            self.assertTrue(d.supports_live_state, version)
            d.compress_live_tree = True
            request = AsyncMock(return_value=ok_resp)
            d.portal = SimpleNamespace(tcp_available=True, local_tcp_port=8888, _tcp_request=request)
            self.assertEqual(await d.get_ui_tree(filter=False), tree)
            request.assert_awaited_once()

        old = vd.display_driver_class(Base)()
        old.display_id = 3
        old.device = Device('0.7.28-pa3')
        old.activity = ''
        await old.set_target_display(3)
        self.assertFalse(old.supports_live_state)
        request = AsyncMock(return_value=ok_resp)
        old.portal = SimpleNamespace(tcp_available=True, local_tcp_port=8888, _tcp_request=request)
        got = await old.get_ui_tree(filter=False)
        self.assertEqual(got['phone_state']['packageName'], 'com.sankuai.meituan')
        request.assert_not_awaited()

    async def test_fast_read_corrupted_payload_records_reason_and_falls_back_once_to_generic_channel(self):
        import httpx
        from types import SimpleNamespace
        from unittest.mock import AsyncMock
        from portal_availability import PortalReadFailure

        generic_tree = dict(phone_state=dict(packageName='com.example'), a11y_tree=dict(text='fallback'),
                            device_context=dict(screen_bounds=dict(width=540, height=1200)))
        calls = []

        async def ok_generic(self_drv, filter=True):
            calls.append(filter)
            return generic_tree

        d = vd.display_driver_class(Base)()
        d.display_id = 3
        d.device = Device('0.7.28-pa5')
        d.activity = ''
        await d.set_target_display(3)
        d.compress_live_tree = True
        bad_json = httpx.Response(200, content=b'{not-json', headers={'Content-Type': 'application/json'})
        request = AsyncMock(return_value=bad_json)
        d.portal = SimpleNamespace(tcp_available=True, local_tcp_port=8888, _tcp_request=request)
        with patch.object(Base, 'get_ui_tree', new=ok_generic):
            got = await d.get_ui_tree(filter=False)
        self.assertEqual(got, generic_tree)
        self.assertEqual(calls, [False])
        self.assertEqual(d.live_fallback_reason, 'fast_read_invalid')
        self.assertEqual(d.live_timing.get('fallback'), 'fast_read_invalid')

        # If the single generic fallback also fails or returns unusable tree, raise honestly (no silent swallow).
        calls.clear()

        async def broken_generic(self_drv, filter=True):
            calls.append(filter)
            return {'a11y_tree': None, 'phone_state': {}}

        with patch.object(Base, 'get_ui_tree', new=broken_generic):
            with self.assertRaises(PortalReadFailure):
                await d.get_ui_tree(filter=False)
        self.assertEqual(calls, [False])

    async def test_p1_2_3_4_5_security_envelope_no_cp_fallback_and_ascii_version_parity(self):
        import httpx
        from types import SimpleNamespace
        from unittest.mock import AsyncMock
        from portal_availability import PortalReadFailure, StaleSnapshot

        # P1-5: Strict ASCII digits, anchored versionName, reject null/empty/Unicode digits/xversionName,
        # and require boolean True for dict capability flags.
        for bad_ver in (
            '', '   ', 'null', None, '0.7.28-pa3', '0.7.28-pa５', '0.7.28-pa٥',
            'pa５', 'pa٥', 'xversionName=pa5', 'xversionName=0.7.28-pa5', 'notpa5',
        ):
            self.assertFalse(vd.portal_supports_live_state(bad_ver), repr(bad_ver))
        self.assertTrue(vd.portal_supports_live_state(None, capabilities={'live_state': True}))
        self.assertFalse(vd.portal_supports_live_state(None, capabilities={'live_state': False}))
        self.assertFalse(vd.portal_supports_live_state(None, capabilities={'live_state': 'true'}))
        self.assertFalse(vd.portal_supports_live_state(None, capabilities={'live_state': 1}))

        # P1-2: Fast read 500 or corrupted payload carrying private/protected/wrong display MUST NEVER fall back.
        d = vd.display_driver_class(Base)()
        d.display_id = 38
        d.device = Device('0.7.28-pa5')
        d.activity = ''
        await d.set_target_display(38)
        d.compress_live_tree = True
        generic_calls = []

        async def track_generic(self_drv, filter=True):
            generic_calls.append(filter)
            return dict(phone_state=dict(packageName='com.example'), a11y_tree=dict(text='ok'),
                        device_context=dict(screen_bounds=dict(width=540, height=1200)))

        for resp, expected_exc in (
            (httpx.Response(500, json={'status': 'error', 'private': True}), PortalReadFailure),
            (httpx.Response(500, json={'status': 'error', 'protected': True}), PortalReadFailure),
            (httpx.Response(500, json={'status': 'error', 'pa_display': 0}), PortalReadFailure),
            (httpx.Response(200, content=b'{"status":"success","pa_display":0,"broken":'), PortalReadFailure),
            (httpx.Response(200, content=b'{"status":"error","protected":true,"broken":'), PortalReadFailure),
        ):
            generic_calls.clear()
            d.portal = SimpleNamespace(tcp_available=True, local_tcp_port=8888, _tcp_request=AsyncMock(return_value=resp))
            with patch.object(Base, 'get_ui_tree', new=track_generic):
                with self.assertRaises(expected_exc):
                    await d.get_ui_tree(filter=False)
            self.assertEqual(generic_calls, [], resp.text)

        # P1-2 & P1-3: ADB fast 500 -> generic /state_full over TCP:
        # 401/403/503 MUST NOT fall back to ContentProvider; outer degraded/snapshotAgeMs/protected
        # and inner pa_display=0 MUST all be rejected.
        from mobilerun_core_local.driver.android.adb import AndroidDriver
        adb_drv = vd.display_driver_class(AndroidDriver)(serial='test-serial', use_tcp=True, portal_mode='required')
        adb_drv.display_id = 38
        adb_drv.device = Device('0.7.28-pa5')
        adb_drv._connected = True
        invalidation_hits = []
        adb_drv.on_retry = lambda: invalidation_hits.append(1)
        await adb_drv.set_target_display(38)
        self.assertGreaterEqual(len(invalidation_hits), 1)
        adb_drv.compress_live_tree = True

        valid_inner = {
            'phone_state': {'packageName': 'com.example'},
            'a11y_tree': {'className': 'TextView', 'text': 'ok', 'children': []},
            'device_context': {'screen_bounds': {'width': 540, 'height': 1200}},
        }
        for generic_resp, expected_exc in (
            (httpx.Response(401, json={'status': 'error', 'error': 'unauthorized'}), PortalReadFailure),
            (httpx.Response(403, json={'status': 'error', 'error': 'forbidden'}), PortalReadFailure),
            (httpx.Response(503, json={'status': 'error', 'error': 'unavailable'}), PortalReadFailure),
            (httpx.Response(200, json={'status': 'success', 'degraded': True, 'result': valid_inner}), StaleSnapshot),
            (httpx.Response(200, json={'status': 'success', 'snapshotAgeMs': 501, 'result': valid_inner}), StaleSnapshot),
            (httpx.Response(200, json={'status': 'success', 'protected': True, 'result': valid_inner}), PortalReadFailure),
            (httpx.Response(200, json={'status': 'success', 'result': {**valid_inner, 'pa_display': 0}}), PortalReadFailure),
        ):
            tcp_urls = []
            cp_calls = []

            async def tcp_req(client, method, url, timeout=10):
                tcp_urls.append(url)
                if '/pa/live-state' in url:
                    return httpx.Response(500, json={'status': 'error', 'error': 'internal_error'})
                return generic_resp

            async def cp_state(filter=True):
                cp_calls.append(filter)
                return valid_inner

            adb_drv.portal = SimpleNamespace(
                tcp_available=True,
                local_tcp_port=8888,
                tcp_base_url='http://127.0.0.1:8888',
                _tcp_request=tcp_req,
                _get_state_content_provider=cp_state,
            )
            with self.assertRaises(expected_exc):
                await adb_drv.get_ui_tree(filter=False)
            self.assertEqual(len(tcp_urls), 2, generic_resp.text)
            self.assertEqual(cp_calls, [], 'must never fall back to ContentProvider')

    async def test_p1_2_round3_boundary_cases_adb_and_post404_cp(self):
        import gzip
        import json
        import tempfile
        import httpx
        from types import SimpleNamespace
        from mobilerun_core_local.driver.android.adb import AndroidDriver
        import run
        from live_io import LiveIO, LiveReadStop
        from portal_availability import PortalReadFailure
        from private_input import PrivateInput
        from test_observation_pair import format_ui

        base_page = {
            'phone_state': {'packageName': 'com.autonavi.minimap', 'currentApp': '高德地图', 'activityName': ''},
            'a11y_tree': {'className': 'android.widget.FrameLayout', 'text': '首页', 'children': []},
            'device_context': {'screen_bounds': {'width': 1220, 'height': 2712}},
        }
        ok_env = {'status': 'success', 'result': base_page}
        big_page = {
            **base_page,
            'a11y_tree': {
                'className': 'android.widget.FrameLayout',
                'children': [{'className': 'android.widget.TextView', 'text': f'item {i}', 'children': []} for i in range(960)],
            },
        }
        large_truncated = json.dumps({'status': 'success', 'result': {**big_page, 'protected': True}}, separators=(',', ':'))[:-1].encode()
        self.assertGreater(large_truncated.find(b'"protected":true'), 65536)

        async def run_case(fast_resp, *, action, use_live, post404_cp=None):
            events = []

            async def shell(cmd, encoding='utf-8'):
                if 'dumpsys package' in cmd:
                    return '    versionName=0.7.28-pa5\n'
                if 'content insert' in cmd:
                    return 'ok'
                if 'screencap' in cmd:
                    events.append('raw')
                    return b'\x89PNGdata'
                if 'state_full' in cmd:
                    events.append('cp')
                    if isinstance(post404_cp, bytes):
                        return post404_cp
                    return gzip.compress(('Row: 0 result=' + json.dumps(post404_cp or ok_env)).encode())
                return 'ok'

            async def tcp_req(client, method, url, timeout=10):
                if '/pa/live-state' in url:
                    events.append('fast')
                    return fast_resp
                events.append('full')
                return httpx.Response(200, json=ok_env)

            with tempfile.TemporaryDirectory() as tmp:
                drv = vd.display_driver_class(AndroidDriver)(serial='offline-test', use_tcp=True, portal_mode='required')
                drv.device = SimpleNamespace(shell=shell)
                drv._connected = True
                drv.display_id, drv.surface_id = 21, 53
                drv.portal = SimpleNamespace(
                    tcp_available=True,
                    local_tcp_port=8888,
                    tcp_base_url='http://127.0.0.1:8888',
                    _tcp_request=tcp_req,
                )
                await drv.set_target_display(21)
                drv.compress_live_tree = True
                trace = run.Trajectory(Path(tmp))
                latch = run.SafetyLatch(trace)
                priv = PrivateInput({'device': 'offline-test'}, drv, 'com.autonavi.minimap', latch)
                if use_live:
                    LiveIO(priv).install()
                priv.guard_screenshots()
                cache = run.ScreenshotCache(drv, priv, latch, trace).install()
                cache.model_package = 'com.autonavi.minimap'
                provider = run.RestrictedProvider(drv, SimpleNamespace(_state_from_data=format_ui), latch, 'com.autonavi.minimap')
                provider.private_input = priv
                provider.screenshot_cache = cache
                if post404_cp is not None:
                    first = await drv.get_ui_tree(filter=False)
                    self.assertEqual(first['phone_state']['packageName'], 'com.autonavi.minimap')
                    self.assertFalse(drv.supports_live_state)
                    events.append('next')
                if action == 'read':
                    with self.assertRaises((PortalReadFailure, LiveReadStop)):
                        await provider.get_state(fresh=True)
                else:
                    with self.assertRaises((PortalReadFailure, LiveReadStop)):
                        await drv.screenshot()
                return events, drv.supports_live_state

        # Cases 1, 2, 3: inner corrupt private/wrong-display, >65KB truncated protected, unknown endpoint + inner protected.
        for label, resp in (
            ('inner500_private', httpx.Response(500, json={'status': 'error', 'result': '{"private":true,'})),
            ('inner500_display', httpx.Response(500, json={'status': 'error', 'result': '{"pa_display":0,'})),
            ('large_truncated', httpx.Response(200, content=large_truncated, headers={'Content-Type': 'application/json'})),
            ('unknown_inner_protected', httpx.Response(200, json={'status': 'error', 'error': 'unknown endpoint', 'result': {'protected': True}})),
        ):
            for use_live in (False, True):
                for action in ('read', 'shot'):
                    events, still_fast = await run_case(resp, action=action, use_live=use_live)
                    self.assertNotIn('full', events, f'{label} live={use_live} action={action}: {events}')
                    self.assertNotIn('raw', events, f'{label} live={use_live} action={action}: {events}')
                    self.assertTrue(still_fast, f'{label} must not disable supports_live_state')

        # Case 4: After fast 404 disables fast read, subsequent gzip ContentProvider with outer protected or inner pa_display=0
        # MUST be rejected on both UI read and screenshot with raw=0.
        for label, cp_payload in (
            ('cp_outer_protected', {**ok_env, 'protected': True}),
            ('cp_inner_display0', {**ok_env, 'result': {**base_page, 'pa_display': 0}}),
            ('cp_corrupt_protected', gzip.compress(b'Row: 0 result={"status":"success","protected":true,')),
        ):
            for use_live in (False, True):
                for action in ('read', 'shot'):
                    events, _ = await run_case(httpx.Response(404, json={}), action=action, use_live=use_live, post404_cp=cp_payload)
                    after_next = events[events.index('next') + 1:]
                    self.assertNotIn('raw', after_next, f'{label} live={use_live} action={action}: {events}')
                    self.assertIn('cp', after_next, f'{label} live={use_live} action={action}: {events}')

    async def test_p1_2_round4_gzip_prefix_scan_and_post_disable_raw_generic_validation(self):
        import gzip
        import json
        import tempfile
        import httpx
        from types import SimpleNamespace
        from mobilerun_core_local.driver.android.adb import AndroidDriver, PortalClient
        import run
        from live_io import LiveIO, LiveReadStop
        from portal_availability import PortalReadFailure, StaleSnapshot, install_guarded_http_reader
        from private_input import PrivateInput
        from test_observation_pair import format_ui

        base_page = {
            'phone_state': {'packageName': 'com.autonavi.minimap', 'currentApp': '高德地图', 'activityName': ''},
            'a11y_tree': {'className': 'android.widget.FrameLayout', 'text': 'R4_MARK', 'children': []},
            'device_context': {'screen_bounds': {'width': 1220, 'height': 2712}},
        }
        clean_env = {'status': 'success', 'result': base_page}

        def gz_row(obj):
            return gzip.compress(('Row: 0 result=' + json.dumps(obj)).encode())

        async def run_scenario(*, cp_packet, generic_env, action, use_live, follow_up_env=None, tcp_available=True):
            events = []
            state = {'initial': True, 'generic': generic_env}

            async def shell(cmd, encoding='utf-8'):
                if 'dumpsys package' in cmd:
                    return '    versionName=0.7.28-pa5\n'
                if 'content insert' in cmd:
                    return 'ok'
                if 'screencap' in cmd:
                    events.append('raw')
                    return b'\x89PNGdata'
                if 'state_full' in cmd and 'gzip' in cmd:
                    events.append('cp-gz')
                    return cp_packet
                if 'state_full' in cmd:
                    events.append('cp-raw')
                    return 'Row: 0 result=' + json.dumps(state['generic'])
                return 'ok'

            async def tcp_req(client, method, url, timeout=10):
                if '/pa/live-state' in url:
                    events.append('fast404')
                    return httpx.Response(404, json={})
                if state['initial']:
                    state['initial'] = False
                    events.append('full-init')
                    return httpx.Response(200, json=clean_env)
                events.append('full-gen')
                return httpx.Response(200, json=state['generic'])

            with tempfile.TemporaryDirectory() as tmp:
                drv = vd.display_driver_class(AndroidDriver)(serial='offline-test', use_tcp=tcp_available, portal_mode='required')
                drv.device = SimpleNamespace(shell=shell)
                drv._connected = True
                drv.display_id, drv.surface_id = 21, 53
                drv.portal = PortalClient(drv.device, prefer_tcp=tcp_available)
                drv.portal.tcp_available = tcp_available
                drv.portal._connected = True
                drv.portal.local_tcp_port = 8888
                drv.portal.tcp_base_url = 'http://127.0.0.1:8888'
                drv.portal._tcp_request = tcp_req
                await drv.set_target_display(21)
                drv.compress_live_tree = tcp_available
                trace = run.Trajectory(Path(tmp))
                latch = run.SafetyLatch(trace)
                install_guarded_http_reader(drv, trace)
                priv = PrivateInput({'device': 'offline-test', 'privateViewOnly': True}, drv, 'com.autonavi.minimap', latch)
                if use_live:
                    LiveIO(priv).install()
                priv.guard_screenshots()
                cache = run.ScreenshotCache(drv, priv, latch, trace).install()
                cache.model_package = 'com.autonavi.minimap'
                provider = run.RestrictedProvider(drv, SimpleNamespace(_state_from_data=format_ui), latch, 'com.autonavi.minimap')
                provider.private_input = priv
                provider.screenshot_cache = cache

                if tcp_available:
                    init_ui = await provider.get_state(fresh=True)
                    self.assertEqual(init_ui.formatted_text, 'R4_MARK')
                    self.assertFalse(drv.supports_live_state)
                    events.append('next')

                if follow_up_env is not None:
                    # First read disables compression cleanly; second read exercises post-disable generic path.
                    ok_ui = await provider.get_state(fresh=True)
                    self.assertEqual(ok_ui.formatted_text, 'R4_MARK')
                    self.assertFalse(drv.compress_live_tree)
                    state['generic'] = follow_up_env
                    events.append('after-disable')

                if action == 'read':
                    return await provider.get_state(fresh=True), events
                return await drv.screenshot(), events

        # 1. Truncated gzip missing last 4 bytes carrying protected=true MUST be rejected with ZERO generic fallback.
        marked_gz = gz_row({**clean_env, 'protected': True})[:-4]
        for use_live in (False, True):
            for action in ('read', 'shot'):
                with self.assertRaises((PortalReadFailure, LiveReadStop)):
                    await run_scenario(cp_packet=marked_gz, generic_env=clean_env, action=action, use_live=use_live)

        # Verify zero fallback / zero raw via direct check on marked_gz and mid-stream corrupt zlib carrying protected=true.
        marked_full = gz_row({**clean_env, 'protected': True})
        mid_corrupt = marked_full[:-6] + b'\xff\xff\xff\xff'
        for pkt in (marked_gz, mid_corrupt):
            with self.assertRaises(PortalReadFailure):
                vd.decode_portal_tree(pkt, expected_display=21)

        # 2. Corrupted JSON / truncated clean gzip -> falls back to raw generic validation:
        #    - clean generic succeeds (positive control)
        #    - outer protected / private / degraded / snapshotAgeMs / pa_display=0 / inner protected ALL reject with raw=0.
        corrupt_json_gz = gzip.compress(b'Row: 0 result={"status":"success","result":')
        trunc_clean_gz = gz_row(clean_env)[:-4]
        for cp_pkt in (corrupt_json_gz, trunc_clean_gz):
            ui, ev = await run_scenario(cp_packet=cp_pkt, generic_env=clean_env, action='read', use_live=True)
            self.assertEqual(ui.formatted_text, 'R4_MARK')
            self.assertIn('full-gen', ev)

            for bad_env, expected_exc in (
                ({**clean_env, 'protected': True}, (PortalReadFailure, LiveReadStop)),
                ({**clean_env, 'private': True}, (PortalReadFailure, LiveReadStop)),
                ({**clean_env, 'degraded': True}, (StaleSnapshot, PortalReadFailure, LiveReadStop, RuntimeError)),
                ({**clean_env, 'snapshotAgeMs': 501}, (StaleSnapshot, PortalReadFailure, LiveReadStop, RuntimeError)),
                ({**clean_env, 'pa_display': 0}, (PortalReadFailure, LiveReadStop)),
                ({'status': 'success', 'result': {**base_page, 'protected': True}}, (PortalReadFailure, LiveReadStop)),
            ):
                for use_live in (False, True):
                    for action in ('read', 'shot'):
                        with self.assertRaises(expected_exc):
                            await run_scenario(cp_packet=cp_pkt, generic_env=bad_env, action=action, use_live=use_live)

        # 3. Subsequent reads AFTER compress_live_tree became False MUST still reject outer protected & pa_display=0.
        for follow_bad in ({**clean_env, 'protected': True}, {**clean_env, 'pa_display': 0}):
            for action in ('read', 'shot'):
                with self.assertRaises((PortalReadFailure, LiveReadStop)):
                    await run_scenario(
                        cp_packet=trunc_clean_gz, generic_env=clean_env, action=action, use_live=True,
                        follow_up_env=follow_bad,
                    )

        # 4. Non-TCP ContentProvider mode with compress_live_tree=False MUST also validate outer envelope.
        with self.assertRaises((PortalReadFailure, LiveReadStop)):
            await run_scenario(
                cp_packet=trunc_clean_gz, generic_env={**clean_env, 'protected': True},
                action='shot', use_live=False, tcp_available=False,
            )

    async def test_p1_2_round5_utf8_mid_char_truncated_gzip_prefix_scan(self):
        import gzip
        import json
        import tempfile
        import httpx
        from types import SimpleNamespace
        from mobilerun_core_local.driver.android.adb import AndroidDriver, PortalClient
        import run
        from live_io import LiveIO, LiveReadStop
        from portal_availability import PortalReadFailure, install_guarded_http_reader
        from private_input import PrivateInput
        from test_observation_pair import format_ui

        base_page = {
            'phone_state': {'packageName': 'com.autonavi.minimap', 'currentApp': 'Maps', 'activityName': ''},
            'a11y_tree': {'className': 'android.widget.TextView', 'text': '地图', 'children': []},
            'device_context': {'screen_bounds': {'width': 1220, 'height': 2712}},
        }
        clean_env = {'status': 'success', 'result': {**base_page, 'a11y_tree': {**base_page['a11y_tree'], 'text': 'R5_CLEAN'}}}

        # HTTP mid-UTF-8 truncated fast-read payload carrying protected=true MUST also reject cleanly.
        with self.assertRaises(PortalReadFailure):
            vd.inspect_fast_read_security(
                httpx.Response(200, content=b'{"status":"success","protected":true,"text":"\xe5\x9c'),
                21,
            )

        async def run_utf8_case(packet, *, action, use_live):
            events = []
            state = {'initial': True}

            async def shell(cmd, encoding='utf-8'):
                if 'dumpsys package' in cmd:
                    return '    versionName=0.7.28-pa5\n'
                if 'content insert' in cmd:
                    return 'ok'
                if 'screencap' in cmd:
                    events.append('raw')
                    return b'\x89PNGdata'
                if 'state_full' in cmd and 'gzip' in cmd:
                    events.append('cp-utf8')
                    return packet
                return 'ok'

            async def tcp_req(client, method, url, timeout=10):
                if '/pa/live-state' in url:
                    events.append('fast404')
                    return httpx.Response(404, json={})
                if state['initial']:
                    state['initial'] = False
                    events.append('full-init')
                else:
                    events.append('full-clean')
                return httpx.Response(200, json=clean_env)

            with tempfile.TemporaryDirectory() as tmp:
                drv = vd.display_driver_class(AndroidDriver)(serial='offline-test', use_tcp=True, portal_mode='required')
                drv.device = SimpleNamespace(shell=shell)
                drv._connected = True
                drv.display_id, drv.surface_id = 21, 53
                drv.portal = PortalClient(drv.device, prefer_tcp=True)
                drv.portal.tcp_available = True
                drv.portal._connected = True
                drv.portal.local_tcp_port = 8888
                drv.portal.tcp_base_url = 'http://127.0.0.1:8888'
                drv.portal._tcp_request = tcp_req
                await drv.set_target_display(21)
                drv.compress_live_tree = True
                trace = run.Trajectory(Path(tmp))
                latch = run.SafetyLatch(trace)
                install_guarded_http_reader(drv, trace)
                priv = PrivateInput({'device': 'offline-test', 'privateViewOnly': True}, drv, 'com.autonavi.minimap', latch)
                if use_live:
                    LiveIO(priv).install()
                priv.guard_screenshots()
                cache = run.ScreenshotCache(drv, priv, latch, trace).install()
                cache.model_package = 'com.autonavi.minimap'
                provider = run.RestrictedProvider(drv, SimpleNamespace(_state_from_data=format_ui), latch, 'com.autonavi.minimap')
                provider.private_input = priv
                provider.screenshot_cache = cache

                init_ui = await provider.get_state(fresh=True)
                self.assertEqual(init_ui.formatted_text, 'R5_CLEAN')
                self.assertFalse(drv.supports_live_state)
                events.append('next')
                if action == 'read':
                    return await provider.get_state(fresh=True), events
                return await drv.screenshot(), events

        for label, flag in (('protected', {'protected': True}), ('private', {'private': True}), ('display0', {'pa_display': 0}), ('clean', {})):
            raw = ('Row: 0 result=' + json.dumps({'status': 'success', **flag, 'result': base_page}, ensure_ascii=False, separators=(',', ':'))).encode('utf-8')
            idx = raw.index('地'.encode('utf-8'))
            for cut in (1, 2):
                pkt = gzip.compress(raw[:idx + cut], compresslevel=1, mtime=0)
                if flag:
                    with self.assertRaises(PortalReadFailure):
                        vd.decode_portal_tree(pkt, expected_display=21)
                    for use_live in (False, True):
                        for action in ('read', 'shot'):
                            with self.assertRaises((PortalReadFailure, LiveReadStop)):
                                await run_utf8_case(pkt, action=action, use_live=use_live)
                else:
                    with self.assertRaises(UnicodeDecodeError):
                        vd.decode_portal_tree(pkt, expected_display=21)
                    ui, ev = await run_utf8_case(pkt, action='read', use_live=True)
                    self.assertEqual(ui.formatted_text, 'R5_CLEAN')
                    self.assertEqual(ev, ['fast404', 'full-init', 'next', 'cp-utf8', 'full-clean'])
                    png, ev_shot = await run_utf8_case(pkt, action='shot', use_live=False)
                    self.assertEqual(png, b'\x89PNGdata')
                    self.assertEqual(ev_shot, ['fast404', 'full-init', 'next', 'cp-utf8', 'full-clean', 'raw', 'full-clean'])

    async def test_p1_2_round6_diagnostic_prefix_huffman_and_raw_gzip_corruptions(self):
        import gzip
        import json
        import subprocess
        import tempfile
        import httpx
        from types import SimpleNamespace
        from mobilerun_core_local.driver.android.adb import AndroidDriver, PortalClient
        import run
        from live_io import LiveIO, LiveReadStop
        from portal_availability import PortalReadFailure, install_guarded_http_reader
        from private_input import PrivateInput
        from test_observation_pair import format_ui

        base_page = {
            'phone_state': {'packageName': 'com.autonavi.minimap', 'currentApp': 'Maps', 'activityName': ''},
            'a11y_tree': {'className': 'android.widget.TextView', 'text': 'R6_CLEAN', 'children': []},
            'device_context': {'screen_bounds': {'width': 1220, 'height': 2712}},
        }
        clean_env = {'status': 'success', 'result': base_page}
        # Large Huffman-compressed payload where '"protected":true' is NOT present in plaintext in compressed bytes.
        huff_children = [{'className': 'android.widget.TextView', 'text': f'row-{i}-地图数据', 'children': []} for i in range(40)]
        huff_page = {**base_page, 'a11y_tree': {'className': 'android.widget.FrameLayout', 'text': '地图', 'children': huff_children}}

        async def run_pkt(packet, *, action, use_live):
            events = []
            state = {'initial': True}

            async def shell(cmd, encoding='utf-8'):
                if 'dumpsys package' in cmd:
                    return '    versionName=0.7.28-pa5\n'
                if 'content insert' in cmd:
                    return 'ok'
                if 'screencap' in cmd:
                    events.append('raw')
                    return b'\x89PNGdata'
                if 'state_full' in cmd and 'gzip' in cmd:
                    events.append('cp-r6')
                    return packet
                return 'ok'

            async def tcp_req(client, method, url, timeout=10):
                if '/pa/live-state' in url:
                    events.append('fast404')
                    return httpx.Response(404, json={})
                if state['initial']:
                    state['initial'] = False
                    events.append('full-init')
                else:
                    events.append('full-clean')
                return httpx.Response(200, json=clean_env)

            with tempfile.TemporaryDirectory() as tmp:
                drv = vd.display_driver_class(AndroidDriver)(serial='offline-test', use_tcp=True, portal_mode='required')
                drv.device = SimpleNamespace(shell=shell)
                drv._connected = True
                drv.display_id, drv.surface_id = 21, 53
                drv.portal = PortalClient(drv.device, prefer_tcp=True)
                drv.portal.tcp_available = True
                drv.portal._connected = True
                drv.portal.local_tcp_port = 8888
                drv.portal.tcp_base_url = 'http://127.0.0.1:8888'
                drv.portal._tcp_request = tcp_req
                await drv.set_target_display(21)
                drv.compress_live_tree = True
                trace = run.Trajectory(Path(tmp))
                latch = run.SafetyLatch(trace)
                install_guarded_http_reader(drv, trace)
                priv = PrivateInput({'device': 'offline-test', 'privateViewOnly': True}, drv, 'com.autonavi.minimap', latch)
                if use_live:
                    LiveIO(priv).install()
                priv.guard_screenshots()
                cache = run.ScreenshotCache(drv, priv, latch, trace).install()
                cache.model_package = 'com.autonavi.minimap'
                provider = run.RestrictedProvider(drv, SimpleNamespace(_state_from_data=format_ui), latch, 'com.autonavi.minimap')
                provider.private_input = priv
                provider.screenshot_cache = cache

                init_ui = await provider.get_state(fresh=True)
                self.assertEqual(init_ui.formatted_text, 'R6_CLEAN')
                self.assertFalse(drv.supports_live_state)
                events.append('next')
                if action == 'read':
                    return await provider.get_state(fresh=True), events
                return await drv.screenshot(), events

        diag = b'Warning: synthetic shell diagnostic\n'
        for label, flag in (('protected', {'protected': True}), ('private', {'private': True}), ('display0', {'pa_display': 0})):
            # 1) Stored DEFLATE block (real gzip -1 on short error row) + diagnostic, newline, missing \x1f, NLEN corruption, raw plaintext.
            stored_raw = ('Row: 0 result=' + json.dumps({'status': 'error', **flag, 'error': '当前界面为隐私保护页面'}, ensure_ascii=False, separators=(',', ':')) + '\n').encode('utf-8')
            stored_gz = subprocess.run(['/usr/bin/gzip', '-1'], input=stored_raw, check=True, capture_output=True).stdout
            # 2) Huffman DEFLATE block (large JSON where marker is compressed, NOT visible in raw bytes).
            huff_raw = ('Row: 0 result=' + json.dumps({'status': 'success', **flag, 'result': huff_page}, ensure_ascii=False, separators=(',', ':'))).encode('utf-8')
            huff_gz = gzip.compress(huff_raw, compresslevel=9, mtime=0)
            self.assertNotIn(b'"protected":true', huff_gz)
            self.assertNotIn(b'"private":true', huff_gz)
            self.assertNotIn(b'"pa_display":0', huff_gz)

            bad_packets = [
                ('stored_diag', diag + stored_gz),
                ('stored_newline', b'\n' + stored_gz),
                ('stored_no1f', stored_gz[1:]),
                ('stored_nlen', stored_gz[:13] + bytes([stored_gz[13] ^ 1]) + stored_gz[14:]),
                ('raw_plain', stored_raw),
                ('huff_diag', diag + huff_gz),
                ('huff_newline', b'\n' + huff_gz),
                ('huff_no1f', huff_gz[1:]),
            ]
            for kind, pkt in bad_packets:
                with self.assertRaises(PortalReadFailure, msg=f'{label}:{kind}'):
                    vd.decode_portal_tree(pkt, expected_display=21)
                for use_live in (False, True):
                    for action in ('read', 'shot'):
                        with self.assertRaises((PortalReadFailure, LiveReadStop), msg=f'{label}:{kind}:{use_live}:{action}'):
                            await run_pkt(pkt, action=action, use_live=use_live)

        # Positive control: unflagged truncated UTF-8 with diagnostic prefix / newline / missing \x1f still falls back cleanly once.
        clean_raw = ('Row: 0 result=' + json.dumps({'status': 'error', 'error': '当前界面加载中。'}, ensure_ascii=False, separators=(',', ':'))).encode('utf-8')[:-2]
        clean_gz = gzip.compress(clean_raw, compresslevel=1, mtime=0)
        for pkt in (diag + clean_gz, b'\n' + clean_gz, clean_gz[1:]):
            ui, ev = await run_pkt(pkt, action='read', use_live=True)
            self.assertEqual(ui.formatted_text, 'R6_CLEAN')
            self.assertEqual(ev, ['fast404', 'full-init', 'next', 'cp-r6', 'full-clean'])
            png, ev_shot = await run_pkt(pkt, action='shot', use_live=False)
            self.assertEqual(png, b'\x89PNGdata')
            self.assertEqual(ev_shot, ['fast404', 'full-init', 'next', 'cp-r6', 'full-clean', 'raw', 'full-clean'])

if __name__=='__main__': unittest.main()
