import unittest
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

    async def test_keyboard_is_never_switched(self):
        d=self.driver(); await d._setup_portal_keyboard()
        self.assertTrue(d._portal_keyboard_available); self.assertEqual(d.device.cmds,[])


if __name__=='__main__': unittest.main()
