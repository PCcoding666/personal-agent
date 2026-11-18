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
    async def get_ui_tree(self, filter=True): return {'tree':'meituan'}


class Device:
    def __init__(self, focused): self.focused, self.cmds = focused, []
    async def shell(self, cmd, encoding='utf-8'):
        self.cmds.append(cmd)
        if 'mTopFocusedDisplayId' in cmd: return f'  mTopFocusedDisplayId={self.focused}'
        if cmd.startswith('cmd package resolve-activity'): return 'priority=0\ncom.sankuai.meituan/com.meituan.MainActivity'
        if cmd.startswith('dumpsys SurfaceFlinger'): return 'Display 99 (Virtual display): displayName="scrcpy"'
        if cmd.startswith('screencap'): return b'\x89PNGdata'
        return 'ok'


class DriverTests(unittest.IsolatedAsyncioTestCase):
    def driver(self, focused=3):
        d=vd.display_driver_class(Base)(); d.display_id=3; d.device=Device(focused); return d

    async def test_every_gesture_names_the_display(self):
        d=self.driver()
        await d.tap(10,20); await d.swipe(1,2,3,4,0); await d.press_key_code(4); await d.start_app('com.sankuai.meituan')
        sent=[c for c in d.device.cmds if c.startswith(('input','am start'))]
        self.assertEqual(sent,['input -d 3 tap 10 20','input -d 3 swipe 1 2 3 4 0','input -d 3 keyevent 4','am start --display 3 -n com.sankuai.meituan/com.meituan.MainActivity'])
        self.assertEqual(await d.screenshot(),b'\x89PNGdata')
        self.assertIn('screencap -p -d 99',d.device.cmds)

    async def test_focus_on_main_screen_stops_before_tap_or_read(self):
        d=self.driver(focused=0)
        with self.assertRaisesRegex(vd.DisplayFocusLost,'主屏'): await d.tap(10,20)
        with self.assertRaises(vd.DisplayFocusLost): await d.get_ui_tree()
        self.assertFalse(any(c.startswith('input') for c in d.device.cmds))

    async def test_reads_from_hidden_display(self):
        self.assertEqual(await self.driver().get_ui_tree(),{'tree':'meituan'})


if __name__=='__main__': unittest.main()
