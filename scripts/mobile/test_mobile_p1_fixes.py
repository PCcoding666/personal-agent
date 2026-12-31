"""Regression tests for 5 mobile P1 defects (PR #103, #45, #97, and portal virtual-display ownership)."""
import copy
import http.server
import io
import json
import os
from pathlib import Path
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from PIL import Image

import policy
from portal_virtual_display import PortalManagedVirtualDisplay, PortalVirtualDisplayError
from private_input import PrivateInput
import run


def _edit(**kwargs):
    node = {
        'className': 'android.widget.EditText',
        'isEditable': True,
        'isVisibleToUser': True,
        'boundsInScreen': {'left': 10, 'top': 100, 'right': 400, 'bottom': 180},
        'windowId': 1,
    }
    node.update(kwargs)
    return node


def _screen(*children, package='com.sankuai.meituan', focused=None, phone_editable=False):
    phone = {'packageName': package, 'activityName': '.MainActivity', 'isEditable': phone_editable}
    if focused is not None:
        phone['focusedElement'] = focused
    return {
        'a11y_tree': {'className': 'android.widget.FrameLayout', 'isVisibleToUser': True, 'children': list(children)},
        'phone_state': phone,
        'device_context': {'screen_bounds': {'width': 720, 'height': 1600}},
    }


def _make_guard(**req):
    latch = SimpleNamespace(trace=None, ensure=lambda: None, private_nonce=None)
    return PrivateInput({'device': 'fixture', 'privateViewOnly': True, **req}, SimpleNamespace(), 'com.sankuai.meituan', latch)


class _BusyPortalServer:
    """Mock Portal with an active displayId=11 owned by another task that rejects /open with HTTP 409."""

    def __init__(self):
        self.token = 'tok-busy-test'
        self.state = {'displayId': 11, 'surfaceId': 5, 'requests': []}
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                return

            def _send(self, status, obj):
                data = json.dumps(obj).encode('utf-8')
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def _read_body(self):
                length = int(self.headers.get('Content-Length') or 0)
                return json.loads(self.rfile.read(length).decode('utf-8')) if length else {}

            def do_GET(self):
                outer.state['requests'].append(('GET', self.path, None))
                if self.path == '/version':
                    return self._send(200, {'version': 'pa5', 'capabilities': ['virtual_display']})
                if self.path == '/pa/shell/status':
                    return self._send(200, {'status': 'success', 'result': {'running': True, 'connected': True}})
                if self.path == '/pa/virtual-display/status':
                    active = outer.state['displayId'] is not None
                    return self._send(200, {
                        'status': 'success',
                        'result': {'active': active, 'displayId': outer.state['displayId'], 'surfaceId': outer.state['surfaceId']},
                    })
                return self._send(404, {'status': 'error', 'error': 'not_found'})

            def do_POST(self):
                body = self._read_body()
                outer.state['requests'].append(('POST', self.path, body))
                if self.path == '/pa/virtual-display/open':
                    return self._send(409, {'status': 'error', 'error': 'virtual_display_busy'})
                if self.path == '/pa/virtual-display/close':
                    req_id = body.get('displayId')
                    if req_id is None or req_id != outer.state['displayId']:
                        return self._send(409, {'status': 'error', 'error': 'display_id_mismatch'})
                    outer.state['displayId'] = None
                    return self._send(200, {'status': 'success', 'result': {'closed': True, 'wasActive': True}})
                return self._send(409, {'status': 'error', 'error': 'unexpected_mutation'})

        self.httpd = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.base_url = f'http://127.0.0.1:{self.httpd.server_address[1]}'
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


class MobileP1FixesTests(unittest.IsolatedAsyncioTestCase):
    # ---------- M1 (#37 / PR #103): passive_field must inspect hint / contentDescription / labeledByText ----------
    async def test_m1_passive_field_rejects_plaintext_pii_in_metadata_and_blocks_screenshot(self):
        cases = [
            _edit(text='', hint='手机号 13800138000', inputType=3),
            _edit(text='138****8000', contentDescription='13800138000', inputType=3),
            _edit(text='请输入手机号', isShowingHintText=True, contentDescription='alice@example.com', inputType=3),
            _edit(text='', labeledByText='联系电话 13900139000', inputType=3),
        ]
        for node in cases:
            with self.subTest(node=node):
                guard = _make_guard()
                self.assertFalse(guard.passive_field(node, 'phone'))
                page = _screen(node)
                fields = guard.fields(page)
                self.assertFalse(guard.allow_screenshot(fields))

        # Control: normal empty placeholder remains passive
        benign = _edit(text='', hint='请输入手机号', inputType=3)
        guard = _make_guard()
        self.assertTrue(guard.passive_field(benign, 'phone'))
        self.assertTrue(guard.allow_screenshot(guard.fields(_screen(benign))))

    # ---------- M2 (#38 / PR #103): view_only branch must redact echoed PII across the whole tree ----------
    async def test_m2_view_only_observe_redacts_echoed_pii_in_parent_and_sibling_nodes(self):
        parent = {
            'className': 'android.widget.LinearLayout',
            'contentDescription': '手机号 13800138000',
            'isVisibleToUser': True,
            'children': [
                _edit(hint='手机号', text='13800138000', inputType=3),
                _edit(hint='联系人', text='张三', inputType=1),
            ],
        }
        sibling = {'className': 'android.widget.TextView', 'text': '联系人 张三 / alice@example.com', 'isVisibleToUser': True}
        public_node = {'className': 'android.widget.TextView', 'text': '西湖文化广场亚朵酒店 ¥389 距广场220m', 'isVisibleToUser': True}
        raw_page = _screen(parent, sibling, public_node)
        original = copy.deepcopy(raw_page)

        guard = _make_guard()
        out = await guard.observe(raw_page)
        serialized = json.dumps(out, ensure_ascii=False)
        for secret in ('13800138000', '张三', 'alice@example.com'):
            self.assertNotIn(secret, serialized)
        self.assertIn('西湖文化广场亚朵酒店 ¥389 距广场220m', serialized)
        self.assertEqual(raw_page, original, 'caller raw tree must not be mutated in place')

    # ---------- M3 (#11 / PR #45): commit_action booking controls enforce deposit & write_action_allowed ----------
    async def test_m3_commit_mode_booking_controls_enforce_deposit_check_and_write_count(self):
        for label in ('立即预约', '确认预订'):
            with self.subTest(label=label):
                self.assertEqual(policy.write_capable_text(label), label)
                node = {
                    'text': label,
                    'className': 'android.widget.Button',
                    'bounds': '100,200,400,300',
                    'enabled': True,
                    'visible': True,
                }
                self.assertEqual(policy.write_capable_control(node), label)

                # Index / point lookup in commit_mode MUST find the booking button even when protected_control is ''
                found_node, found_label = run.protected_node_under([node], 250, 250, include_write_capable=True)
                self.assertIs(found_node, node)
                self.assertEqual(found_label, label)

                # OCR tap_text: deposit page refuses free_booking; non-deposit allows; add_to_cart refuses
                ocr_target = {'text': label, 'box': [100, 200, 400, 300]}
                with self.assertRaises(run.PolicyRejection):
                    run.check_ocr_tap(ocr_target, [ocr_target], [node], write_action='free_booking', page_text='需支付定金 100 元')
                with self.assertRaises(run.PolicyRejection):
                    run.check_ocr_tap(ocr_target, [ocr_target], [node], write_action='add_to_cart', page_text='普通商品页')
                self.assertEqual(
                    run.check_ocr_tap(ocr_target, [ocr_target], [node], write_action='free_booking', page_text='免费取消 无需预付'),
                    (250, 250),
                )

                # Empty-tree opaque tap_point OCR check MUST also enforce deposit check for 立即预约/确认预订
                buf = io.BytesIO()
                Image.new('RGB', (480, 360), (255, 255, 255)).save(buf, format='PNG')
                with tempfile.TemporaryDirectory() as tmp:
                    png = Path(tmp) / 'shot.png'
                    png.write_bytes(buf.getvalue())
                    checked = []
                    rejected = []
                    ui = SimpleNamespace(formatted_text='需支付定金 100 元', elements=[])

                    def _check_write(n, u, lbl):
                        checked.append((n['text'], lbl))
                        allowed, reason = policy.write_action_allowed(n, 'free_booking', u.formatted_text)
                        if not allowed:
                            raise run.PolicyRejection(reason)

                    async def _fake_ocr(_path, timeout=4.0):
                        return run.OcrResult(ok=True, rows=[ocr_target], backend='fake')

                    with self.assertRaises(run.PolicyRejection):
                        await run.verify_opaque_tap_point_ocr(
                            png, 250, 250,
                            ui=ui,
                            check_protected_write=_check_write,
                            reject=rejected.append,
                            write_action='free_booking',
                            commit_mode=True,
                            ocr_fn=_fake_ocr,
                        )
                    self.assertEqual(checked, [(label, label)])

                # Non-deposit commit_mode OCR write press counts toward write_presses
                presses, did_press = run.record_ocr_write_press(
                    ocr_target, [ocr_target], [node], 250, 250,
                    write_action='free_booking', commit_mode=True, write_presses=0,
                )
                self.assertEqual((presses, did_press), (1, True))

    # ---------- M4 (#36 / PR #97): eval_open OCR tap_text records write_presses and enforces 10-press cap ----------
    def test_m4_eval_open_ocr_tap_records_write_presses_and_enforces_limit(self):
        presses = 0
        for label in ('发送', '提交订单', '立即预约', '确认预订', '加入购物车', '发送', '提交订单', '立即预约', '确认预订', '加入购物车'):
            target = {'text': label, 'box': [10, 10, 110, 50]}
            presses, did_press = run.record_ocr_write_press(
                target, [target], [], 60, 30, eval_open=True, write_presses=presses,
            )
            self.assertTrue(did_press, label)
        self.assertEqual(presses, 10)

        # 11th write press MUST raise PolicyRejection
        target11 = {'text': '发送', 'box': [10, 10, 110, 50]}
        with self.assertRaises(run.PolicyRejection):
            run.record_ocr_write_press(target11, [target11], [], 60, 30, eval_open=True, write_presses=presses)

        # Control: non-write read button does not increment write_presses
        read_btn = {'text': '查看详情', 'box': [10, 10, 110, 50]}
        self.assertEqual(
            run.record_ocr_write_press(read_btn, [read_btn], [], 60, 30, eval_open=True, write_presses=3),
            (3, False),
        )

    # ---------- M5 (I6/I7): PortalManagedVirtualDisplay.close() ownership & displayId binding ----------
    async def test_m5_portal_virtual_display_409_busy_never_closes_other_display_and_binds_display_id(self):
        server = _BusyPortalServer()
        try:
            # 1. Observing another task's active displayId=11 via status() + 409 on open() must NOT close or touch it.
            client = PortalManagedVirtualDisplay(server.base_url, token=server.token)
            try:
                status = await client.status()
                self.assertEqual(status['displayId'], 11)
                with self.assertRaises(PortalVirtualDisplayError) as err:
                    await client.open()
                self.assertEqual(err.exception.status_code, 409)
                self.assertFalse(await client.retire_tasks(['com.sankuai.meituan']))
                self.assertFalse(await client.hand_over('com.sankuai.meituan'))
                closed = await client.close(retire_package='com.sankuai.meituan')
                self.assertTrue(closed.get('skipped'))
                self.assertEqual(server.state['displayId'], 11, 'other task display must remain active')
                mutations = [p for m, p, _ in server.state['requests'] if m == 'POST' and p != '/pa/virtual-display/open']
                self.assertEqual(mutations, [])
            finally:
                await client.aclose()

            # 2. run.execute() hitting 409 busy must NOT send /close, /input, or /handover in finally (with isolated HOME).
            server.state['requests'].clear()
            with tempfile.TemporaryDirectory() as tmp:
                tok_file = Path(tmp) / 'portal.token'
                tok_file.write_text(server.token)
                art_dir = Path(tmp) / 'art'
                art_dir.mkdir()
                with patch.dict(os.environ, {'HOME': tmp}):
                    with self.assertRaises(PortalVirtualDisplayError) as exec_err:
                        await run.execute({
                            'device': server.base_url,
                            'tokenFile': str(tok_file),
                            'artifactDir': str(art_dir),
                            'scenario': 'nearby_restaurants',
                            'nearbyQuery': '粤菜',
                            'virtualDisplay': True,
                            'virtualDisplayBackend': 'portal',
                            'maxSteps': 3,
                            'timeoutSec': 15,
                        })
                self.assertEqual(exec_err.exception.status_code, 409)
                self.assertEqual(server.state['displayId'], 11)
                self.assertFalse(any(p in ('/pa/virtual-display/close', '/pa/virtual-display/handover', '/pa/virtual-display/input')
                                     for _, p, _ in server.state['requests']))
        finally:
            server.close()

        # 3. Normal open -> close sends exact {'displayId': 11}; duplicate close sends zero requests.
        from test_portal_virtual_display import _MockPortalServer
        normal = _MockPortalServer()
        try:
            client = PortalManagedVirtualDisplay(normal.base_url, token=normal.token)
            try:
                self.assertEqual(await client.open(), 11)
                normal.state['requests'].clear()
                res = await client.close()
                self.assertTrue(res['closed'])
                self.assertEqual([(m, p, b) for m, p, b in normal.state['requests']], [('POST', '/pa/virtual-display/close', {'displayId': 11})])
                normal.state['requests'].clear()
                second = await client.close()
                self.assertTrue(second.get('skipped'))
                self.assertEqual(normal.state['requests'], [])
            finally:
                await client.aclose()
        finally:
            normal.close()


if __name__ == '__main__':
    unittest.main()
