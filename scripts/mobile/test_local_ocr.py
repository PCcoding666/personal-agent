import asyncio
import io
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

from PIL import Image, ImageDraw, ImageFont

import local_ocr
import nearby_restaurants as nb
import run
import wechat_read as wx


def _write_executable(path: Path, content: str) -> Path:
    path.write_text(content, encoding='utf-8')
    path.chmod(0o700)
    return path


def _make_fake_swiftc(path: Path, counter_file: Path, *, mode: str = 'ok') -> Path:
    """Create a cross-platform fake swiftc that compiles a stub script into a runnable executable."""
    if mode == 'fail':
        body = f"#!{sys.executable}\nimport sys\nsys.exit(1)\n"
    elif mode == 'hang':
        body = f"#!{sys.executable}\nimport time\ntime.sleep(5)\n"
    else:
        body = (
            f"#!{sys.executable}\n"
            "import os, pathlib, sys\n"
            f"counter = pathlib.Path({str(counter_file)!r})\n"
            "n = int(counter.read_text()) if counter.exists() else 0\n"
            "counter.write_text(str(n + 1))\n"
            "args = sys.argv[1:]\n"
            "out_idx = args.index('-o') + 1\n"
            "out_path = pathlib.Path(args[out_idx])\n"
            "src_path = pathlib.Path([a for i, a in enumerate(args) if a != '-O' and i != out_idx and a != '-o'][0])\n"
            "payload = src_path.read_text(encoding='utf-8').strip()\n"
            f"out_path.write_text('#!{sys.executable}\\nimport sys\\nprint(' + repr(payload) + ')\\n', encoding='utf-8')\n"
            "os.chmod(out_path, 0o700)\n"
        )
    return _write_executable(path, body)


def _make_fake_swift(path: Path, *, stdout: str = '[]', exit_code: int = 0, sleep_sec: float = 0.0) -> Path:
    body = (
        f"#!{sys.executable}\n"
        "import sys, time\n"
        f"if {sleep_sec!r} > 0: time.sleep({sleep_sec!r})\n"
        f"sys.stdout.write({stdout!r})\n"
        "sys.stdout.flush()\n"
        f"sys.exit({exit_code!r})\n"
    )
    return _write_executable(path, body)


def _save_png(path: Path, size=(540, 1200), color='white') -> Path:
    Image.new('RGB', size, color).save(path, 'PNG')
    return path


class LocalOcrCacheTests(unittest.IsolatedAsyncioTestCase):
    async def test_cache_hit_reuses_compiled_binary_and_rebuilds_on_source_change(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cache = root / 'cache'
            counter = root / 'compiles.txt'
            swiftc = _make_fake_swiftc(root / 'fake_swiftc', counter)
            swift = _make_fake_swift(root / 'fake_swift', stdout='[{"text":"fallback"}]')
            script = root / 'ocr.swift'
            v1 = json.dumps([{'text': 'v1', 'confidence': 0.9, 'bounds': [0.1, 0.1, 0.4, 0.2]}])
            v2 = json.dumps([{'text': 'v2', 'confidence': 0.95, 'bounds': [0.1, 0.1, 0.4, 0.2]}])
            script.write_text(v1, encoding='utf-8')
            img = _save_png(root / 'shot.png')

            with patch.object(local_ocr.sys, 'platform', 'darwin'):
                r1 = await local_ocr.recognize_result(img, script_path=script, cache_dir=cache, swift=str(swift), swiftc=str(swiftc))
                r2 = await local_ocr.recognize_result(img, script_path=script, cache_dir=cache, swift=str(swift), swiftc=str(swiftc))
                self.assertEqual((r1.ok, r1.backend, r1.rows[0]['text']), (True, 'compiled', 'v1'))
                self.assertEqual((r2.ok, r2.backend, r2.rows[0]['text']), (True, 'compiled', 'v1'))
                self.assertEqual(int(counter.read_text()), 1)

                # Modifying the Swift source changes its SHA-256 and triggers an atomic rebuild.
                script.write_text(v2, encoding='utf-8')
                r3 = await local_ocr.recognize_result(img, script_path=script, cache_dir=cache, swift=str(swift), swiftc=str(swiftc))
                self.assertEqual((r3.ok, r3.backend, r3.rows[0]['text']), (True, 'compiled', 'v2'))
                self.assertEqual(int(counter.read_text()), 2)
                self.assertEqual(list(cache.glob('*.tmp')), [])

    async def test_concurrent_cold_calls_compile_once_and_leave_no_temp_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cache = root / 'cache'
            counter = root / 'compiles.txt'
            swiftc = _make_fake_swiftc(root / 'fake_swiftc', counter)
            swift = _make_fake_swift(root / 'fake_swift', stdout='[]')
            script = root / 'ocr.swift'
            script.write_text(json.dumps([{'text': 'ok', 'confidence': 1.0, 'bounds': [0, 0, 1, 1]}]), encoding='utf-8')
            img = _save_png(root / 'shot.png')

            with patch.object(local_ocr.sys, 'platform', 'darwin'):
                results = await asyncio.gather(*[
                    local_ocr.recognize_result(img, script_path=script, cache_dir=cache, swift=str(swift), swiftc=str(swiftc))
                    for _ in range(5)
                ])
            self.assertTrue(all(r.ok and r.backend == 'compiled' and r.rows[0]['text'] == 'ok' for r in results))
            self.assertEqual(int(counter.read_text()), 1)
            self.assertEqual(list(cache.glob('*.tmp')), [])

    async def test_falls_back_to_swift_when_swiftc_missing_failing_or_timed_out(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            script = root / 'ocr.swift'
            script.write_text('[]', encoding='utf-8')
            img = _save_png(root / 'shot.png')
            expected = [{'text': 'via-swift', 'confidence': 0.8, 'bounds': [0.1, 0.1, 0.5, 0.2]}]
            swift = _make_fake_swift(root / 'fake_swift', stdout=json.dumps(expected))
            fail_swiftc = _make_fake_swiftc(root / 'fail_swiftc', root / 'c1', mode='fail')
            hang_swiftc = _make_fake_swiftc(root / 'hang_swiftc', root / 'c2', mode='hang')

            cases = [
                ('missing', str(root / 'no_such_swiftc'), 5.0),
                ('compile_error', str(fail_swiftc), 5.0),
                ('compile_timeout', str(hang_swiftc), 0.15),
            ]
            with patch.object(local_ocr.sys, 'platform', 'darwin'):
                for name, compiler, c_timeout in cases:
                    with self.subTest(case=name):
                        cache = root / f'cache-{name}'
                        res = await local_ocr.recognize_result(
                            img,
                            script_path=script,
                            cache_dir=cache,
                            swift=str(swift),
                            swiftc=compiler,
                            compile_timeout=c_timeout,
                        )
                        self.assertEqual((res.ok, res.backend, res.rows), (True, 'swift', expected))
                        self.assertEqual(list(cache.glob('*.tmp')) if cache.exists() else [], [])

    async def test_corrupted_cached_binary_unlinks_and_falls_back_to_swift(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cache = root / 'cache'
            cache.mkdir()
            script = root / 'ocr.swift'
            script.write_text('[]', encoding='utf-8')
            img = _save_png(root / 'shot.png')
            bad_bin = local_ocr.cached_binary_path(script, cache)
            # An invalid shebang/binary format triggers OSError on exec.
            bad_bin.write_bytes(b'\x00\x01\x02corrupted-binary')
            bad_bin.chmod(0o700)
            swift = _make_fake_swift(root / 'fake_swift', stdout=json.dumps([{'text': 'recovered', 'confidence': 1.0, 'bounds': [0, 0, 1, 1]}]))

            with patch.object(local_ocr.sys, 'platform', 'darwin'):
                res = await local_ocr.recognize_result(
                    img, script_path=script, cache_dir=cache, swift=str(swift), swiftc=str(root / 'missing_swiftc')
                )
            self.assertTrue(res.ok)
            self.assertEqual(res.backend, 'swift')
            self.assertEqual(res.rows[0]['text'], 'recovered')
            self.assertFalse(bad_bin.exists())


class LocalOcrResultTests(unittest.IsolatedAsyncioTestCase):
    async def test_distinguishes_empty_success_from_timeout_exit_code_corrupt_json_and_platform(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            script = root / 'ocr.swift'
            script.write_text('// stub', encoding='utf-8')
            img = _save_png(root / 'shot.png')
            no_swiftc = str(root / 'no_swiftc')

            # Non-macOS host must return ok=False (not empty success).
            with patch.object(local_ocr.sys, 'platform', 'linux'):
                res = await local_ocr.recognize_result(img, script_path=script, cache_dir=root / 'c', swiftc=no_swiftc)
                self.assertEqual(res, local_ocr.OcrResult(ok=False, rows=[], error='unsupported_platform', backend=''))

            with patch.object(local_ocr.sys, 'platform', 'darwin'):
                # 1. Valid empty recognition -> ok=True, rows=[]
                s_empty = _make_fake_swift(root / 's_empty', stdout='[]')
                r_empty = await local_ocr.recognize_result(img, script_path=script, cache_dir=root / 'c', swift=str(s_empty), swiftc=no_swiftc)
                self.assertEqual((r_empty.ok, r_empty.rows, r_empty.error), (True, [], None))

                # 2. Timeout -> ok=False, error='timeout'
                s_slow = _make_fake_swift(root / 's_slow', stdout='[]', sleep_sec=3.0)
                r_timeout = await local_ocr.recognize_result(img, timeout=0.15, script_path=script, cache_dir=root / 'c', swift=str(s_slow), swiftc=no_swiftc)
                self.assertEqual((r_timeout.ok, r_timeout.rows, r_timeout.error), (False, [], 'timeout'))

                # 3. Non-zero exit code -> ok=False, error='exit_code:2'
                s_err = _make_fake_swift(root / 's_err', stdout='[]', exit_code=2)
                r_err = await local_ocr.recognize_result(img, script_path=script, cache_dir=root / 'c', swift=str(s_err), swiftc=no_swiftc)
                self.assertEqual((r_err.ok, r_err.rows, r_err.error), (False, [], 'exit_code:2'))

                # 4. Empty stdout on rc=0 -> ok=False, error='empty_output'
                s_blank = _make_fake_swift(root / 's_blank', stdout='')
                r_blank = await local_ocr.recognize_result(img, script_path=script, cache_dir=root / 'c', swift=str(s_blank), swiftc=no_swiftc)
                self.assertEqual((r_blank.ok, r_blank.rows, r_blank.error), (False, [], 'empty_output'))

                # 5. Corrupted JSON -> ok=False, error='invalid_json'
                s_bad = _make_fake_swift(root / 's_bad', stdout='[{"text": "unterminated')
                r_bad = await local_ocr.recognize_result(img, script_path=script, cache_dir=root / 'c', swift=str(s_bad), swiftc=no_swiftc)
                self.assertEqual((r_bad.ok, r_bad.rows, r_bad.error), (False, [], 'invalid_json'))

                # 6. Non-list JSON payload -> ok=False, error='invalid_payload'
                s_obj = _make_fake_swift(root / 's_obj', stdout='{"error": "unexpected"}')
                r_obj = await local_ocr.recognize_result(img, script_path=script, cache_dir=root / 'c', swift=str(s_obj), swiftc=no_swiftc)
                self.assertEqual((r_obj.ok, r_obj.rows, r_obj.error), (False, [], 'invalid_payload'))

    async def test_ocr_screen_and_ocr_screen_result_contract(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tiny = _save_png(root / 'tiny.png', size=(1, 1))
            full = _save_png(root / 'full.png', size=(500, 1000))

            # 1x1 blocked capture: structured API reports ok=False, read-only ocr_screen returns []
            res_tiny = await run.ocr_screen_result(tiny)
            self.assertEqual((res_tiny.ok, res_tiny.error), (False, 'screenshot_blocked'))
            self.assertEqual(await run.ocr_screen(tiny), [])

            # Timeout raises TimeoutError in ocr_screen and returns ok=False in ocr_screen_result
            with patch('run.recognize_result', AsyncMock(return_value=local_ocr.OcrResult(ok=False, rows=[], error='timeout'))):
                res_to = await run.ocr_screen_result(full)
                self.assertEqual((res_to.ok, res_to.error), (False, 'timeout'))
                with self.assertRaises(TimeoutError):
                    await run.ocr_screen(full)

            # Non-zero exit raises OcrError (an OSError) in ocr_screen
            with patch('run.recognize_result', AsyncMock(return_value=local_ocr.OcrResult(ok=False, rows=[], error='exit_code:1'))):
                with self.assertRaises(local_ocr.OcrError) as caught:
                    await run.ocr_screen(full)
                self.assertIsInstance(caught.exception, OSError)
                self.assertEqual(caught.exception.reason, 'exit_code:1')

            # Compatibility wrapper nearby_restaurants.recognize degrades to [] on failure
            with patch.object(local_ocr, 'recognize_result', AsyncMock(return_value=local_ocr.OcrResult(ok=False, rows=[], error='timeout'))):
                self.assertEqual(await nb.recognize(full), [])


class OcrSafetyGateFailClosedTests(unittest.IsolatedAsyncioTestCase):
    async def test_opaque_tap_point_fails_closed_on_every_ocr_failure_and_blocked_screenshot(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            full_png = _save_png(root / 'shot.png', size=(540, 1200))
            tiny_png = _save_png(root / 'tiny.png', size=(1, 1))
            ui = SimpleNamespace(phone_state={'packageName': 'com.tencent.mm'}, formatted_text='', elements=[])

            def reject(msg):
                raise run.PolicyRejection(msg)

            def no_write(*_args, **_kwargs):
                self.fail('check_protected_write must not run when OCR failed')

            failure_cases = [
                ('timeout_result', full_png, AsyncMock(return_value=local_ocr.OcrResult(ok=False, rows=[], error='timeout'))),
                ('exit_code_result', full_png, AsyncMock(return_value=local_ocr.OcrResult(ok=False, rows=[], error='exit_code:1'))),
                ('invalid_json_result', full_png, AsyncMock(return_value=local_ocr.OcrResult(ok=False, rows=[], error='invalid_json'))),
                ('unsupported_platform', full_png, AsyncMock(return_value=local_ocr.OcrResult(ok=False, rows=[], error='unsupported_platform'))),
                ('raised_timeout', full_png, AsyncMock(side_effect=TimeoutError('timed out'))),
                ('raised_ocr_error', full_png, AsyncMock(side_effect=local_ocr.OcrError('spawn_failed'))),
                ('blocked_1x1_png', tiny_png, AsyncMock(return_value=local_ocr.OcrResult(ok=True, rows=[]))),
                ('missing_png', root / 'missing.png', AsyncMock(return_value=local_ocr.OcrResult(ok=True, rows=[]))),
            ]

            for mode_name, kwargs in [
                ('wechat_commit', dict(commit_mode=True, write_action='send_wechat_message', eval_open=False)),
                ('checkout_commit', dict(commit_mode=True, write_action='checkout_preview', eval_open=False)),
                ('eval_open', dict(commit_mode=False, write_action=None, eval_open=True)),
            ]:
                for case_name, png_path, mock_ocr in failure_cases:
                    with self.subTest(mode=mode_name, case=case_name):
                        with self.assertRaises(run.PolicyRejection) as caught:
                            await run.verify_opaque_tap_point_ocr(
                                png_path,
                                200,
                                600,
                                ui=ui,
                                check_protected_write=no_write,
                                reject=reject,
                                ocr_fn=mock_ocr,
                                **kwargs,
                            )
                        self.assertNotIsInstance(caught.exception, run.RecoverableObservation)

    async def test_opaque_tap_point_blocks_wechat_sensitive_buttons_and_allows_safe_or_send(self):
        with tempfile.TemporaryDirectory() as tmp:
            full_png = _save_png(Path(tmp) / 'shot.png', size=(540, 1200))
            ui = SimpleNamespace(phone_state={'packageName': 'com.tencent.mm'}, formatted_text='', elements=[])
            rows = [
                {'text': '发送', 'confidence': 0.99, 'box': [400, 1060, 490, 1120]},
                {'text': '立即支付', 'confidence': 0.99, 'box': [150, 600, 350, 660]},
                {'text': '转账', 'confidence': 0.99, 'box': [150, 700, 260, 760]},
                {'text': '红包', 'confidence': 0.99, 'box': [300, 700, 410, 760]},
                {'text': '发朋友圈', 'confidence': 0.99, 'box': [150, 800, 320, 860]},
            ]
            ocr_ok = AsyncMock(return_value=local_ocr.OcrResult(ok=True, rows=rows))
            presses = []

            def check_write(node, ui_obj, label):
                allowed, reason = run.write_action_allowed(node, 'send_wechat_message', ui_obj.formatted_text)
                if not allowed:
                    raise run.PolicyRejection(reason)
                presses.append(node['text'])

            def reject(msg):
                raise run.PolicyRejection(msg)

            # Sensitive payment / transfer / red-packet / moments buttons MUST be rejected.
            for label, (x, y) in [('立即支付', (250, 630)), ('转账', (200, 730)), ('红包', (350, 730)), ('发朋友圈', (220, 830))]:
                with self.subTest(blocked=label):
                    with self.assertRaises(run.PolicyRejection):
                        await run.verify_opaque_tap_point_ocr(
                            full_png, x, y, ui=ui, check_protected_write=check_write, reject=reject,
                            write_action='send_wechat_message', commit_mode=True, ocr_fn=ocr_ok,
                        )
            self.assertEqual(presses, [])

            # Tapping '发送' routes through check_protected_write and counts as a write press.
            await run.verify_opaque_tap_point_ocr(
                full_png, 445, 1090, ui=ui, check_protected_write=check_write, reject=reject,
                write_action='send_wechat_message', commit_mode=True, ocr_fn=ocr_ok,
            )
            self.assertEqual(presses, ['发送'])

            # Tapping a genuinely empty area (e.g. message input box) when OCR succeeded is allowed.
            await run.verify_opaque_tap_point_ocr(
                full_png, 120, 1090, ui=ui, check_protected_write=check_write, reject=reject,
                write_action='send_wechat_message', commit_mode=True, ocr_fn=ocr_ok,
            )
            self.assertEqual(presses, ['发送'])

            # Eval-open mode also blocks payment/transfer on opaque screens.
            def eval_block(raw, _ui):
                if run.EVAL_OPEN_BLOCK.search(raw):
                    raise run.PolicyRejection(f'blocked {raw}')

            with self.assertRaises(run.PolicyRejection):
                await run.verify_opaque_tap_point_ocr(
                    full_png, 200, 730, ui=ui, check_protected_write=check_write,
                    eval_open_block=eval_block, reject=reject, eval_open=True, ocr_fn=ocr_ok,
                )

    async def test_ocr_tap_point_fails_closed_on_timeout_and_ocr_error(self):
        for exc in (TimeoutError('timeout'), local_ocr.OcrError('exit_code:1')):
            with self.subTest(exc=type(exc).__name__):
                with patch('run.ocr_screen', AsyncMock(side_effect=exc)):
                    with self.assertRaises(run.PolicyRejection) as caught:
                        await run.ocr_tap_point('shot.png', '发送', None, [], write_action='send_wechat_message')
                    self.assertNotIsInstance(caught.exception, run.RecoverableObservation)

    def test_check_ocr_tap_blocks_wechat_transfer_and_red_packet(self):
        for blocked in ('转账', '红包', '发朋友圈', '立即支付'):
            with self.subTest(blocked=blocked):
                row = {'text': blocked, 'confidence': 0.99, 'box': [100, 100, 260, 160]}
                with self.assertRaises(run.PolicyRejection):
                    run.check_ocr_tap(row, [row], [], write_action='send_wechat_message')
        send_row = {'text': '发送', 'confidence': 0.99, 'box': [100, 100, 260, 160]}
        self.assertEqual(run.check_ocr_tap(send_row, [send_row], [], write_action='send_wechat_message'), (180, 130))

    async def test_wechat_read_distinguishes_structured_ocr_timeout_failure_and_empty(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            img = Image.new('RGB', (1200, 2200), 'black')
            buf = io.BytesIO()
            img.save(buf, format='PNG')
            raw_png = buf.getvalue()

            cases = [
                (local_ocr.OcrResult(ok=False, rows=[], error='timeout'), '识别超时'),
                (local_ocr.OcrResult(ok=False, rows=[], error='exit_code:1'), '识别失败'),
                (local_ocr.OcrResult(ok=True, rows=[], error=None), '没有可识别的文字'),
            ]
            for ocr_res, expected_phrase in cases:
                with self.subTest(phrase=expected_phrase):
                    driver = SimpleNamespace(display_id=4, tap=AsyncMock(), swipe=AsyncMock())
                    guard = SimpleNamespace(protected=False, screenshot_changed=False, last_clean_tree={'phone_state': {'packageName': wx.PACKAGE}})
                    ui = SimpleNamespace(phone_state={'packageName': wx.PACKAGE}, elements=[])
                    provider = SimpleNamespace(
                        driver=driver,
                        private_input=guard,
                        latch=run.SafetyLatch(),
                        last_raw_tree=None,
                        get_state=AsyncMock(return_value=ui),
                        screenshot_cache=SimpleNamespace(capture=AsyncMock(return_value=raw_png)),
                    )
                    res = await wx.read_group(
                        dict(goal='在手机上打开微信，找到名为“测试室”的群聊，并读取该群最近的前三条消息。', artifactDir=str(root)),
                        provider,
                        AsyncMock(return_value=ocr_res),
                        run.check_ocr_tap,
                    )
                    self.assertEqual((res['status'], res['waitReason']), ('waiting_user', 'call_user'))
                    self.assertIn(expected_phrase, res['summary'])
                    driver.tap.assert_not_awaited()


@unittest.skipUnless(sys.platform == 'darwin', 'Apple Vision OCR integration requires macOS')
class MacVisionIntegrationTests(unittest.IsolatedAsyncioTestCase):
    async def test_compiled_binary_recognizes_synthetic_chinese_text_and_empty_image(self):
        font_path = next((
            p for p in (
                '/System/Library/Fonts/STHeiti Light.ttc',
                '/System/Library/Fonts/PingFang.ttc',
                '/System/Library/Fonts/Hiragino Sans GB.ttc',
            ) if Path(p).exists()
        ), None)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cache = root / 'ocr-cache'
            text_png = root / 'synthetic_ui.png'
            img = Image.new('RGB', (540, 1200), (248, 248, 248))
            draw = ImageDraw.Draw(img)
            font = ImageFont.truetype(font_path, 34) if font_path else ImageFont.load_default()
            draw.text((100, 200), '海底捞火锅', fill=(20, 20, 20), font=font)
            draw.text((100, 420), '立即支付', fill=(200, 20, 20), font=font)
            draw.text((380, 1020), '发送', fill=(0, 140, 40), font=font)
            img.save(text_png, 'PNG')

            blank_png = _save_png(root / 'blank.png', size=(540, 1200), color='white')

            r1 = await local_ocr.recognize_result(text_png, cache_dir=cache)
            self.assertTrue(r1.ok)
            self.assertEqual(r1.backend, 'compiled')
            joined = ' '.join(row['text'] for row in r1.rows)
            self.assertIn('立即支付', joined)
            self.assertIn('发送', joined)

            cached_bin = local_ocr.cached_binary_path(local_ocr.DEFAULT_SCRIPT, cache)
            self.assertTrue(cached_bin.is_file())
            mtime_before = cached_bin.stat().st_mtime_ns

            r2 = await local_ocr.recognize_result(text_png, cache_dir=cache)
            self.assertTrue(r2.ok)
            self.assertEqual(r2.backend, 'compiled')
            self.assertEqual(cached_bin.stat().st_mtime_ns, mtime_before)

            r_blank = await local_ocr.recognize_result(blank_png, cache_dir=cache)
            self.assertEqual((r_blank.ok, r_blank.rows, r_blank.error, r_blank.backend), (True, [], None, 'compiled'))


if __name__ == '__main__':
    unittest.main()
