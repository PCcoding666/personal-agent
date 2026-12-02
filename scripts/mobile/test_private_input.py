import unittest
from types import SimpleNamespace

from private_input import PrivateHandoff, PrivateInput


def edit(**node):
    return {'className': 'android.widget.EditText', 'isEditable': True, 'isVisibleToUser': True, **node}


def screen(*children, package='com.cubic.autohome'):
    return {'a11y_tree': {'className': 'android.widget.FrameLayout', 'isVisibleToUser': True, 'children': list(children)},
            'phone_state': {'packageName': package}, 'device_context': {'screen_bounds': {'width': 1220, 'height': 2712}}}


def view_only():
    latch = SimpleNamespace(trace=None, ensure=lambda: None, private_nonce=None)
    return PrivateInput({'device': 'serial', 'privateViewOnly': True}, SimpleNamespace(), 'com.cubic.autohome', latch)


class ViewOnlyBlankFieldTests(unittest.IsolatedAsyncioTestCase):
    async def test_an_empty_sign_in_field_is_locked_and_the_page_stays_readable(self):
        # 汽车之家 opens on a sign-in sheet with an empty 「请输入手机号」 box (OL-10, 2026-11-29).
        guard = view_only()
        phone = edit(hint='请输入手机号', text='请输入手机号', isShowingHintText=True, inputType=28674)
        title = {'className': 'android.widget.TextView', 'text': '登录后查看更多二手车', 'isVisibleToUser': True}
        close = {'className': 'android.widget.TextView', 'text': '关闭', 'isVisibleToUser': True}
        data = await guard.observe(screen(title, phone, close))
        nodes = data['a11y_tree']['children']
        self.assertEqual(nodes[0]['text'], '登录后查看更多二手车')   # not scrubbed
        self.assertFalse(nodes[1]['isEditable'])
        self.assertTrue(nodes[1]['paPrivate'])
        self.assertFalse(guard.protected)

    async def test_a_filled_contact_field_still_hands_off(self):
        guard = view_only()
        with self.assertRaises(PrivateHandoff):
            await guard.observe(screen(edit(hint='请输入手机号', text='13800138000', inputType=3)))

    async def test_a_payment_password_prompt_still_hands_off(self):
        guard = view_only()
        prompt = {'className': 'android.widget.TextView', 'text': '请输入支付密码', 'isVisibleToUser': True}
        with self.assertRaises(PrivateHandoff):
            await guard.observe(screen(prompt, edit(isPassword=True)))

    async def test_an_empty_password_box_still_hands_off(self):
        # Review on #14: an empty password editor with no payment wording around it was let through.
        for box in (edit(isPassword=True), edit(inputType=0x81), edit(hint='请输入密码')):
            with self.subTest(box=box), self.assertRaises(PrivateHandoff):
                await view_only().observe(screen(box))

    async def test_text_the_agent_typed_does_not_make_a_page_private(self):
        # 美团外卖's address search held 「良渚洲际酒店」, typed from the task (MQ-03, 2026-12-02).
        guard = view_only()
        guard.typed.add('良渚洲际酒店')
        web = {'className': 'android.webkit.WebView', 'isVisibleToUser': True,
               'children': [edit(text='良渚洲际酒店', inputType=1)]}
        data = await guard.observe(screen(web, package='com.sankuai.meituan'))
        self.assertFalse(data['a11y_tree']['children'][0]['children'][0]['isEditable'])
        self.assertFalse(guard.protected)
        other = view_only()
        other.typed.add('良渚洲际酒店')
        with self.assertRaises(PrivateHandoff):
            await other.observe(screen({'className': 'android.webkit.WebView', 'isVisibleToUser': True,
                                        'children': [edit(text='广州市天河区某某路 1 号', inputType=1)]}))

    async def test_the_screenshot_of_an_empty_sign_in_sheet_is_kept(self):
        image = b'\x89PNG real'
        driver = SimpleNamespace()
        async def get_ui_tree(filter=False):
            return screen(edit(hint='请输入手机号', text='', inputType=3))
        async def screenshot(*a, **k):
            return image
        driver.get_ui_tree, driver.screenshot = get_ui_tree, screenshot
        latch = SimpleNamespace(trace=None, ensure=lambda: None, private_nonce=None)
        guard = PrivateInput({'device': 'serial', 'privateViewOnly': True}, driver, 'com.cubic.autohome', latch)
        guard.guard_screenshots()
        self.assertEqual(await driver.screenshot(), image)

    async def test_a_filled_field_blanks_the_screenshot(self):
        driver = SimpleNamespace()
        async def get_ui_tree(filter=False):
            return screen(edit(hint='请输入手机号', text='13800138000', inputType=3))
        async def screenshot(*a, **k):
            return b'\x89PNG real'
        driver.get_ui_tree, driver.screenshot = get_ui_tree, screenshot
        latch = SimpleNamespace(trace=None, ensure=lambda: None, private_nonce=None)
        guard = PrivateInput({'device': 'serial', 'privateViewOnly': True}, driver, 'com.cubic.autohome', latch)
        guard.guard_screenshots()
        with self.assertRaises(PrivateHandoff):
            await driver.screenshot()


class UnreadablePageScreenshotTests(unittest.IsolatedAsyncioTestCase):
    def guard(self, check=None):
        driver = SimpleNamespace()
        async def get_ui_tree(filter=False):
            return dict(screen(), degraded=True, snapshotAgeMs=4000)
        async def screenshot(*a, **k):
            return b'\x89PNG real'
        driver.get_ui_tree, driver.screenshot = get_ui_tree, screenshot
        latch = SimpleNamespace(trace=None, ensure=lambda: None, private_nonce=None)
        guard = PrivateInput({'device': 'serial', 'privateViewOnly': True}, driver, 'com.xiaomi.shop', latch)
        guard.screen_check = check
        guard.guard_screenshots()
        return driver

    async def test_without_a_screen_check_an_unreadable_page_is_blanked(self):
        from private_input import PRIVATE_IMAGE
        self.assertEqual(await self.guard().screenshot(), PRIVATE_IMAGE)

    async def test_the_screen_check_decides_for_an_unreadable_page(self):
        from private_input import PRIVATE_IMAGE
        async def clean(image): return True
        async def personal(image): return False
        self.assertEqual(await self.guard(clean).screenshot(), b'\x89PNG real')
        self.assertEqual(await self.guard(personal).screenshot(), PRIVATE_IMAGE)


if __name__ == '__main__':
    unittest.main()
