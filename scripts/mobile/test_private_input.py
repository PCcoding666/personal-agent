import io
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from PIL import Image

from mobile_trace import Trajectory
from private_input import PRIVATE_IMAGE, PrivateHandoff, PrivateInput
import run


def edit(**node):
    return {'className': 'android.widget.EditText', 'isEditable': True, 'isVisibleToUser': True, **node}


def screen(*children, package='com.cubic.autohome', focused=None, phone_editable=False):
    phone = {'packageName': package}
    if focused is not None:
        phone['focusedElement'] = focused
        phone['isEditable'] = phone_editable
    return {
        'a11y_tree': {'className': 'android.widget.FrameLayout', 'isVisibleToUser': True, 'children': list(children)},
        'phone_state': phone,
        'device_context': {'screen_bounds': {'width': 1220, 'height': 2712}},
    }


def make_guard(**req):
    latch = SimpleNamespace(trace=None, ensure=lambda: None, private_nonce=None)
    return PrivateInput({'device': 'serial', **req}, SimpleNamespace(), 'com.cubic.autohome', latch)


def view_only(**req):
    return make_guard(privateViewOnly=True, **req)


class PassiveAndConservativePrivateInputTests(unittest.IsolatedAsyncioTestCase):
    async def test_empty_and_carrier_masked_sign_in_fields_lock_in_place_without_handoff(self):
        # 汽车之家 opens on a dismissible sign-in sheet whose phone box holds hint text or carrier-masked 138****1234 (OL-10).
        for private_view_only in (True, False):
            for box in (
                edit(hint='请输入手机号', text='请输入手机号', isShowingHintText=True, inputType=28674),
                edit(hint='请输入手机号', text='138****1234', isShowingHintText=False, inputType=28674),
                edit(hint='手机号', text='+86 138****1234', isShowingHintText=False, inputType=3),
            ):
                with self.subTest(privateViewOnly=private_view_only, text=box.get('text')):
                    guard = make_guard(privateViewOnly=private_view_only)
                    title = {'className': 'android.widget.TextView', 'text': '登录后查看更多二手车', 'isVisibleToUser': True}
                    close = {'className': 'android.widget.TextView', 'text': '关闭', 'isVisibleToUser': True}
                    raw_page = screen(title, dict(box), close)
                    data = await guard.observe(raw_page)
                    # Caller's raw tree must not be mutated in-place (preserves ScreenshotCache signatures).
                    self.assertEqual(raw_page['a11y_tree']['children'][1]['text'], box['text'])
                    self.assertTrue(guard.last_frame_clean)
                    nodes = data['a11y_tree']['children']
                    self.assertEqual(nodes[0]['text'], '登录后查看更多二手车')
                    self.assertEqual(nodes[1]['text'], '')
                    self.assertFalse(nodes[1]['isEditable'])
                    self.assertFalse(nodes[1]['isClickable'])
                    self.assertTrue(nodes[1]['paPrivate'])
                    self.assertEqual(nodes[2]['text'], '关闭')
                    self.assertFalse(guard.protected)

    async def test_webview_anonymous_input_stays_editable_for_multistep_queries(self):
        # 高德地图 subway map WebView city picker and H5 search boxes have no private metadata: must remain editable (OL-05).
        for private_view_only in (True, False):
            guard = make_guard(privateViewOnly=private_view_only)
            web = {'className': 'android.webkit.WebView', 'isVisibleToUser': True,
                   'children': [edit(text='', hint='', inputType=1)]}
            data = await guard.observe(screen(web, package='com.autonavi.minimap'))
            node = data['a11y_tree']['children'][0]['children'][0]
            self.assertTrue(node['isEditable'])
            self.assertFalse(node.get('paPrivate', False))
            self.assertFalse(guard.protected)

    async def test_webview_wrapped_labels_are_detected_for_otp_and_bank_card(self):
        # Standard H5/Vant/WeUI DOM: <div class="label"><span>验证码</span></div><div class="ctrl"><input/></div>
        guard = view_only()
        otp_web = {
            'className': 'android.webkit.WebView',
            'isVisibleToUser': True,
            'children': [
                {'className': 'android.view.View', 'isVisibleToUser': True,
                 'children': [{'className': 'android.widget.TextView', 'text': '验证码', 'isVisibleToUser': True}]},
                {'className': 'android.view.View', 'isVisibleToUser': True,
                 'children': [edit(text='', hint='', inputType=2)]},
            ],
        }
        data = await guard.observe(screen(otp_web, package='com.sankuai.meituan'))
        otp_input = data['a11y_tree']['children'][0]['children'][1]['children'][0]
        self.assertFalse(otp_input['isEditable'])
        self.assertTrue(otp_input['paPrivate'])
        self.assertFalse(guard.protected)

        card_web = {
            'className': 'android.webkit.WebView',
            'isVisibleToUser': True,
            'children': [
                {'className': 'android.view.View', 'isVisibleToUser': True,
                 'children': [{'className': 'android.widget.TextView', 'text': '银行卡号', 'isVisibleToUser': True}]},
                {'className': 'android.view.View', 'isVisibleToUser': True,
                 'children': [edit(text='', hint='', inputType=2)]},
            ],
        }
        with self.assertRaises(PrivateHandoff):
            await view_only().observe(screen(card_web, package='com.sankuai.meituan'))

    async def test_empty_login_account_and_password_boxes_do_not_misclassify_as_private_input(self):
        # QQ login screen has empty account + empty password boxes (OL-07): lock boxes and let login-wall logic handle it.
        for private_view_only in (True, False):
            guard = make_guard(privateViewOnly=private_view_only)
            qq_acc = {'className': 'android.widget.AutoCompleteTextView', 'isEditable': True, 'isVisibleToUser': True,
                      'inputType': 2, 'hint': '输入QQ号/QID/邮箱', 'text': ''}
            qq_pwd = edit(resourceId='com.tencent.mobileqq:id/xj1', inputType=129, hint='输入QQ密码', text='')
            login_btn = {'className': 'android.widget.Button', 'text': '登录', 'isVisibleToUser': True}
            data = await guard.observe(screen(qq_acc, qq_pwd, login_btn, package='com.tencent.mobileqq'))
            nodes = data['a11y_tree']['children']
            self.assertFalse(nodes[0]['isEditable'])
            self.assertFalse(nodes[1]['isEditable'])
            self.assertEqual(nodes[2]['text'], '登录')
            self.assertFalse(guard.protected)

    async def test_view_only_redacts_prefilled_values_echoed_desc_and_focused_element_without_throwing_handoff(self):
        # Includes TalkBack/RN echoed contentDescription == text, dynamic PII in hint, 3-4-4 phone, and bare focusedElement.
        with tempfile.TemporaryDirectory() as tmp:
            latch = SimpleNamespace(trace=SimpleNamespace(root=Path(tmp)), ensure=lambda: None, private_nonce=None)
            guard = PrivateInput({'device': 'serial', 'privateViewOnly': True}, SimpleNamespace(), 'com.cubic.autohome', latch)
            public_price = {'className': 'android.widget.TextView', 'text': '西湖文化广场亚朵酒店 ¥389 距广场220m', 'isVisibleToUser': True}
            echoed_phone = edit(hint='原手机 13800138000', text='138 0013 8000', contentDescription='138 0013 8000', inputType=3)
            hint_pii = edit(hint='13900139000', text='13900139000', isShowingHintText=True, inputType=3)
            prompt_pii = edit(hint='验证码', text='请输入 13700137000 收到的验证码', inputType=2)
            filled_pwd = edit(hint='输入QQ密码', text='••••••', inputType=129)
            bare_focused = {'className': 'android.view.View', 'text': '13600136000', 'hint': '手机 13600136000'}
            data = await guard.observe(
                screen(public_price, echoed_phone, hint_pii, prompt_pii, filled_pwd, focused=bare_focused, phone_editable=True)
            )
            serialized = json.dumps(data, ensure_ascii=False)
            for secret in ('138 0013 8000', '13800138000', '13900139000', '13700137000', '13600136000', '••••••'):
                self.assertNotIn(secret, serialized)
            self.assertIn('西湖文化广场亚朵酒店 ¥389 距广场220m', serialized)
            self.assertEqual(data['a11y_tree']['children'][1]['text'], '[私密资料已隐藏]')
            self.assertEqual(data['a11y_tree']['children'][2]['text'], '[私密资料已隐藏]')
            self.assertEqual(data['a11y_tree']['children'][3]['text'], '[私密资料已隐藏]')
            self.assertEqual(data['phone_state']['focusedElement']['text'], '')
            self.assertFalse(guard.last_frame_clean)
            self.assertFalse(guard.protected)

            raw_trigger = (Path(tmp) / 'private-trigger.json').read_text()
            self.assertNotIn('13800138000', raw_trigger)
            self.assertNotIn('13900139000', raw_trigger)

        # Focused-only WebView View without isEditable on the focused dict must ALSO be redacted and withhold screenshot.
        bare_only = screen(focused={'className': 'android.view.View', 'text': '13500135000', 'hint': '手机号'}, phone_editable=True)
        guard2 = view_only()
        fields2 = guard2.fields(bare_only)
        self.assertFalse(guard2.allow_screenshot(fields2))
        out2 = await guard2.observe(bare_only)
        self.assertEqual(out2['phone_state']['focusedElement']['text'], '')

    async def test_payment_and_secret_gates_always_hand_off_even_with_production_private_context(self):
        with tempfile.TemporaryDirectory() as tmp:
            ctx = {'holdFile': str(Path(tmp) / 'private-fill.json'), 'owner': 'a' * 64, 'taskId': 'task_prod1'}
            cases = [
                screen({'className': 'android.widget.TextView', 'text': '请输入支付密码', 'isVisibleToUser': True}, edit(isPassword=True)),
                screen({'className': 'android.widget.TextView', 'text': '验证支付密码', 'isVisibleToUser': True}),
                screen(edit(hint='请输入付款密码', text='', isPassword=True)),
                screen(edit(hint='请输入资金密码', text='', isPassword=True)),
                screen(edit(hint='Enter your mnemonic', text='')),
                screen(edit(hint='Enter private key', text='')),
                screen({'className': 'android.webkit.WebView', 'isVisibleToUser': True,
                        'children': [{'className': 'android.view.View', 'text': '请输入CVV', 'isVisibleToUser': True}]}),
                screen({'className': 'android.widget.TextView', 'text': 'Enter PIN', 'isVisibleToUser': True}),
            ]
            for idx, page in enumerate(cases):
                Path(ctx['holdFile']).unlink(missing_ok=True)
                latch = SimpleNamespace(trace=None, ensure=lambda: None, private_nonce=None)
                guard = PrivateInput({'device': 'serial', 'privateViewOnly': True, 'privateContext': ctx},
                                     SimpleNamespace(), 'com.eg.android.AlipayGphone', latch)
                with self.subTest(idx=idx), self.assertRaises(PrivateHandoff) as err:
                    await guard.observe(page)
                self.assertEqual(err.exception.rule_code, 'private_input')
                self.assertTrue(Path(ctx['holdFile']).exists())

        with tempfile.TemporaryDirectory() as root:
            trace = Trajectory(Path(root), '00000000-0000-4000-8000-000000000101')
            with self.assertRaises(PrivateHandoff):
                with trace.span('observe', 'get_state'):
                    raise PrivateHandoff('检测到私密输入，请在手机上接管。')
            end_row = [r for r in trace.rows if r['event'] == 'end'][0]
            self.assertEqual(end_row['ruleCode'], 'private_input')

    async def test_agent_typed_search_query_stays_editable_while_untyped_addresses_are_redacted(self):
        guard = view_only()
        guard.typed.add('广州市天河区某某路 1 号')
        web = {'className': 'android.webkit.WebView', 'isVisibleToUser': True,
               'children': [edit(text='广州市天河区某某路 1 号', inputType=1)]}
        data = await guard.observe(screen(web, package='com.sankuai.meituan'))
        box = data['a11y_tree']['children'][0]['children'][0]
        self.assertTrue(box['isEditable'])
        self.assertEqual(box['text'], '广州市天河区某某路 1 号')
        self.assertFalse(guard.protected)

        for addr in ('广州市天河区某某路 1 号', '科苑路15号科兴科学园B栋1203室'):
            other = view_only()
            other.typed.add('良渚洲际酒店')
            untyped = {'className': 'android.webkit.WebView', 'isVisibleToUser': True,
                       'children': [edit(text=addr, inputType=1)]}
            redacted = await other.observe(screen(untyped, package='com.sankuai.meituan'))
            self.assertEqual(redacted['a11y_tree']['children'][0]['children'][0]['text'], '[私密资料已隐藏]')

    async def test_explicit_private_form_only_still_attempts_fill_or_hands_off_on_blank_fields(self):
        guard = make_guard(privateFormOnly=True)
        with self.assertRaises(PrivateHandoff):
            await guard.observe(screen(edit(hint='请输入手机号', text='', inputType=3)))


class ScreenshotGuardTests(unittest.IsolatedAsyncioTestCase):
    async def test_passive_masked_screen_hits_screenshot_cache_without_extra_capture(self):
        buf = io.BytesIO()
        Image.new('RGB', (64, 128), (10, 20, 30)).save(buf, format='PNG')
        png = buf.getvalue()
        raw_shots = []
        raw_page = screen(
            {'className': 'android.widget.TextView', 'text': '汽车之家二手车', 'isVisibleToUser': True},
            edit(hint='请输入手机号', text='138****1234', inputType=28674),
        )

        class Driver:
            async def get_ui_tree(self, filter=False):
                return json.loads(json.dumps(raw_page))

            async def screenshot(self):
                raw_shots.append(1)
                return png

        driver = Driver()
        latch = run.SafetyLatch()
        guard = PrivateInput({'device': 'serial', 'privateViewOnly': True}, driver, 'com.cubic.autohome', latch)
        guard.guard_screenshots()
        cache = run.ScreenshotCache(driver, guard, latch).install()
        guard.on_state_change = cache.invalidate

        await guard.observe(raw_page)
        self.assertTrue(guard.last_frame_clean)
        first = await cache.capture(known_tree=raw_page, inside_span=True)
        second = await cache.capture(known_tree=raw_page, inside_span=True)
        self.assertEqual(first, png)
        self.assertEqual(second, png)
        self.assertEqual(len(raw_shots), 1)

    async def test_view_only_filled_field_withholds_screenshot_without_throwing_handoff(self):
        raw_called = []
        driver = SimpleNamespace()
        async def get_ui_tree(filter=False):
            return screen(edit(hint='请输入手机号', text='13800138000', inputType=3))
        async def screenshot(*a, **k):
            raw_called.append(True)
            return b'\x89PNG real'
        driver.get_ui_tree, driver.screenshot = get_ui_tree, screenshot
        latch = SimpleNamespace(trace=None, ensure=lambda: None, private_nonce=None)
        guard = PrivateInput({'device': 'serial', 'privateViewOnly': True}, driver, 'com.cubic.autohome', latch)
        guard.guard_screenshots()
        self.assertEqual(await driver.screenshot(), PRIVATE_IMAGE)
        self.assertEqual(raw_called, [])
        self.assertFalse(guard.protected)

    async def test_payment_gate_raises_private_handoff_during_screenshot_even_with_private_context(self):
        with tempfile.TemporaryDirectory() as tmp:
            ctx = {'holdFile': str(Path(tmp) / 'private-fill.json'), 'owner': 'a' * 64, 'taskId': 'task_prod2'}
            driver = SimpleNamespace()
            async def get_ui_tree(filter=False):
                return screen({'className': 'android.widget.TextView', 'text': '请输入支付密码', 'isVisibleToUser': True})
            async def screenshot(*a, **k):
                return b'\x89PNG real'
            driver.get_ui_tree, driver.screenshot = get_ui_tree, screenshot
            latch = SimpleNamespace(trace=None, ensure=lambda: None, private_nonce=None)
            guard = PrivateInput({'device': 'serial', 'privateViewOnly': True, 'privateContext': ctx},
                                 driver, 'com.cubic.autohome', latch)
            guard.guard_screenshots()
            with self.assertRaises(PrivateHandoff):
                await driver.screenshot()


if __name__ == '__main__':
    unittest.main()
