import asyncio
import io
import json
from pathlib import Path
import tempfile
import time
from types import SimpleNamespace
import unittest

from PIL import Image
import run


class GuiVerificationTests(unittest.IsolatedAsyncioTestCase):
    def setup_flow(self, root, replies, *, clears=True, text='请拖动下方滑块完成拼图', elements=None):
        self.assertTrue(hasattr(run, 'GuiVerification'), 'GUI verification handler is missing')
        page = SimpleNamespace(formatted_text=text, elements=elements or [], phone_state={'packageName':'test'})
        trace = run.Trajectory(Path(root))
        latch = run.SafetyLatch(trace)
        buf = io.BytesIO(); Image.new('RGB', (100, 200)).save(buf, format='PNG')

        class Driver:
            gestures = None
            def __init__(self): self.gestures = []
            async def get_ui_tree(self):
                return {'a11y_tree':{'text':page.formatted_text}, 'phone_state':page.phone_state,
                        'device_context':{'screen_bounds':{'width':100,'height':200}}}
            async def screenshot(self): return buf.getvalue()
            async def tap(self, x, y):
                self.gestures.append(('tap', x, y))
                if clears: page.formatted_text = '目标门店'
            async def swipe(self, x, y, x2, y2, duration_ms):
                self.gestures.append(('swipe', x, y, x2, y2, duration_ms))
                if clears: page.formatted_text = '目标门店'
            async def input_text(self, text, clear):
                self.gestures.append(('type', text, clear))
                if clears: page.formatted_text = '目标门店'
                return True

        class Model:
            def __init__(self): self.calls = 0; self.messages = []
            async def achat(self, messages):
                self.calls += 1; self.messages.append(messages)
                reply = replies[min(self.calls-1, len(replies)-1)]
                if callable(reply): reply = reply()
                if isinstance(reply, Exception): raise reply
                return SimpleNamespace(message=SimpleNamespace(content=json.dumps(reply)))

        driver, model = Driver(), Model()
        provider = run.RestrictedProvider(driver, SimpleNamespace(_state_from_data=lambda _:page), latch, 'test')
        provider.verification = run.GuiVerification(driver, latch, model)
        return provider, driver, model, latch, page

    async def test_slider_is_attempted_and_new_page_is_returned_only_after_observation(self):
        with tempfile.TemporaryDirectory() as root:
            provider, driver, model, latch, _ = self.setup_flow(root, [{'action':'swipe','start':[200,500],'end':[800,500]}])
            ui = await provider.get_state()
            self.assertEqual(driver.gestures, [('swipe',20,100,80,100,600)])
            self.assertEqual(ui.formatted_text, '目标门店')
            latch.ensure()
            blocks = model.messages[0][-1].blocks
            self.assertTrue(any(type(block).__name__ == 'ImageBlock' for block in blocks))
            self.assertTrue(Path(root,'verification-01.png').exists())

    async def test_unsolved_challenge_uses_bounded_actions_then_preserves_human_wait(self):
        with tempfile.TemporaryDirectory() as root:
            provider, driver, model, latch, _ = self.setup_flow(root, [{'action':'tap','point':[500,500]}], clears=False)
            with self.assertRaises(run.HumanVerification): await provider.get_state()
            self.assertEqual(len(driver.gestures), 6)
            self.assertEqual(model.calls, 6)
            with self.assertRaises(run.HumanVerification): await provider.get_final_state()
            self.assertEqual(len(driver.gestures), 6)
            self.assertTrue(Path(root,'final-ui.json').exists())
            self.assertTrue(any(r.get('status') == 'waiting_user' for r in latch.trace.rows))

    async def test_sms_and_personal_identity_verification_pause_without_model_or_gesture(self):
        for text in ['请输入短信验证码', '获取验证码 手机号', '人脸识别 安全验证']:
            with self.subTest(text=text), tempfile.TemporaryDirectory() as root:
                provider, driver, model, _, _ = self.setup_flow(root, [{'action':'tap','point':[500,500]}], text=text)
                with self.assertRaises(run.HumanVerification): await provider.get_state()
                self.assertEqual(model.calls, 0)
                self.assertEqual(driver.gestures, [])

    async def test_model_failure_invalid_coordinates_and_requested_handoff_do_not_act(self):
        for reply in [RuntimeError('image unsupported'), {'action':'done'}, {'action':'human'},
                      {'action':'tap','point':[-1,500]}, {'action':'tap','point':[float('nan'),500]},
                      {'action':'tap','point':[True,500]}, {'action':'tap','point':[1001,500]}]:
            with self.subTest(reply=reply), tempfile.TemporaryDirectory() as root:
                provider, driver, _, _, _ = self.setup_flow(root, [reply])
                with self.assertRaises(run.HumanVerification): await provider.get_state()
                self.assertEqual(driver.gestures, [])

    async def test_manual_pause_during_model_call_prevents_gesture(self):
        with tempfile.TemporaryDirectory() as root:
            control = Path(root,'control.json')
            def pause():
                control.write_text('{"paused":true}')
                return {'action':'tap','point':[500,500]}
            provider, driver, _, latch, _ = self.setup_flow(root, [pause])
            latch.control_file = str(control)
            with self.assertRaises(run.ManualTakeover): await provider.get_state()
            self.assertEqual(driver.gestures, [])

    async def test_page_changed_while_model_thinks_does_not_receive_stale_tap(self):
        with tempfile.TemporaryDirectory() as root:
            def change_page():
                page.formatted_text = '目标门店'
                return {'action':'tap','point':[500,500]}
            provider, driver, _, _, page = self.setup_flow(root, [change_page])
            self.assertEqual((await provider.get_state()).formatted_text, '目标门店')
            self.assertEqual(driver.gestures, [])

    async def test_graphic_code_types_only_into_focused_graphic_code_field(self):
        for field, allowed in [('图形验证码',True), ('搜索',False), ('短信验证码',False)]:
            with self.subTest(field=field), tempfile.TemporaryDirectory() as root:
                elements=[{'index':1,'text':field,'editable':True,'focused':True,'visible':True}]
                provider, driver, _, _, _ = self.setup_flow(root, [{'action':'type','text':'aB23'}], text='请输入图形验证码', elements=elements)
                if allowed:
                    await provider.get_state()
                    self.assertEqual(driver.gestures, [('type','aB23',True)])
                else:
                    with self.assertRaises(run.HumanVerification): await provider.get_state()
                    self.assertEqual(driver.gestures, [])

    async def test_protected_button_cannot_be_pressed_via_verification(self):
        with tempfile.TemporaryDirectory() as root:
            elements=[{'text':'支付','clickable':True,'bounds':'40,80,60,120'}]
            provider, driver, _, _, _ = self.setup_flow(root, [{'action':'tap','point':[500,500]}], elements=elements)
            with self.assertRaises(run.HumanVerification): await provider.get_state()
            self.assertEqual(driver.gestures, [])

    async def test_deadline_and_cancellation_never_fall_through_to_actions(self):
        with tempfile.TemporaryDirectory() as root:
            provider, driver, model, _, _ = self.setup_flow(root, [{'action':'tap','point':[500,500]}])
            provider.verification.deadline = 0
            with self.assertRaises(run.HumanVerification): await provider.get_state()
            self.assertEqual(model.calls, 0)
            self.assertEqual(driver.gestures, [])
        with tempfile.TemporaryDirectory() as root:
            def cancel(): raise asyncio.CancelledError()
            provider, driver, _, _, _ = self.setup_flow(root, [cancel])
            with self.assertRaises(asyncio.CancelledError): await provider.get_state()
            self.assertEqual(driver.gestures, [])

    async def test_slow_model_times_out_and_failed_gesture_is_not_repeated(self):
        with tempfile.TemporaryDirectory() as root:
            provider, driver, model, _, _ = self.setup_flow(root, [{'action':'tap','point':[500,500]}])
            async def slow(messages):
                await asyncio.sleep(10)
                raise AssertionError('model should have been cancelled')
            model.achat = slow
            provider.verification.deadline = time.monotonic() + .05
            with self.assertRaises(run.HumanVerification): await provider.get_state()
            self.assertEqual(driver.gestures, [])
        with tempfile.TemporaryDirectory() as root:
            provider, driver, model, _, _ = self.setup_flow(root, [{'action':'tap','point':[500,500]}])
            async def fail(x, y):
                driver.gestures.append(('uncertain',x,y))
                raise TimeoutError('unknown result')
            driver.tap = fail
            with self.assertRaises(run.HumanVerification): await provider.get_state()
            self.assertEqual(driver.gestures, [('uncertain',50,100)])
            self.assertEqual(model.calls, 1)

    async def test_mismatched_display_dimensions_do_not_reach_model(self):
        with tempfile.TemporaryDirectory() as root:
            provider, driver, model, _, _ = self.setup_flow(root, [{'action':'tap','point':[500,500]}])
            original = driver.get_ui_tree
            async def wrong_size():
                data = await original()
                data['device_context']['screen_bounds']['width'] = 200
                return data
            driver.get_ui_tree = wrong_size
            with self.assertRaises(run.HumanVerification): await provider.get_state()
            self.assertEqual(model.calls, 0)
            self.assertEqual(driver.gestures, [])

    async def test_verification_wait_invalidates_screenshot_cache_and_avoids_nested_spans(self):
        with tempfile.TemporaryDirectory() as root:
            provider, driver, _, latch, trace = self.setup_flow(root, [{'action': 'wait'}, {'action': 'human'}])
            cache = run.ScreenshotCache(driver, None, latch, trace=trace).install()
            latch.on_action = cache.invalidate
            provider.screenshot_cache = cache
            provider.verification.screenshot_cache = cache
            before_epoch = cache.epoch
            with self.assertRaises(run.HumanVerification):
                await provider.get_state()
            # Wait action bumped epoch; final handoff screenshot also captured fresh without nested spans.
            self.assertGreater(cache.epoch, before_epoch)
            events = [json.loads(line) for line in (Path(root) / 'trajectory.jsonl').read_text().splitlines() if line.strip()]
            shot_starts = [e for e in events if e.get('name') == 'screenshot' and e.get('event') == 'start']
            # 2 verification steps (wait + human) + 1 final.png handoff = 3 screenshot spans (never 6 nested).
            self.assertEqual(len(shot_starts), 3)
