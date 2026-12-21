"""虚拟屏坐标帧回归：截图/a11y 帧（540x1200）与物理 screen_bounds（1220x2712）不符时，
预设场景脚本不得 abort，缩放/裁剪须按截图帧。Issue #88（PR #86 同类 bug 的场景副本）。"""
import io
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from PIL import Image

import nearby_restaurants as nb
import public_result_ocr as ocr
from scenarios import frame_size

# 虚拟屏：截图/a11y 捕获帧 540x1200，物理屏上报 1220x2712（同宽高比 0.45）。
CAPTURE = {'width': 540, 'height': 1200}
PHYSICAL = {'width': 1220, 'height': 2712}


def element(text='', box=(0, 0, 540, 1200), rid='', cls='android.view.ViewGroup', **attrs):
    return dict(text=text, boundsInScreen=dict(zip(('left', 'top', 'right', 'bottom'), box)),
                className=cls, resourceId=nb.RESOURCE + rid if rid else '', **attrs)


def vpage(*nodes, capture=CAPTURE, physical=PHYSICAL):
    return dict(phone_state={'packageName': nb.PACKAGE},
                device_context={'screen_bounds': physical},
                a11y_tree=element(box=(0, 0, capture['width'], capture['height']), children=list(nodes)))


def png_bytes(size):
    buf = io.BytesIO()
    Image.new('RGB', size, 'white').save(buf, format='PNG')
    return buf.getvalue()


def vlisting():
    # 结果卡片，坐标均在 540x1200 捕获帧内。
    return vpage(element('粤菜', (40, 60, 400, 100), 'default_text'),
                 element(box=(5, 120, 270, 170), rid='filter_container'),
                 element(box=(0, 180, 540, 440)), element('广府小馆', (120, 200, 380, 230)),
                 element('4.8', (120, 240, 160, 260)), element('人均¥68', (230, 240, 320, 260)),
                 element('99m', (380, 300, 440, 320)),
                 element('附近', (10, 130, 90, 160), 'filter_name', isSelected=True))


class FrameSizeTests(unittest.TestCase):
    def test_virtual_display_prefers_capture_frame_over_physical(self):
        self.assertEqual(frame_size(vpage()), CAPTURE)

    def test_physical_display_where_both_match(self):
        p = vpage(capture=PHYSICAL, physical=PHYSICAL)
        self.assertEqual(frame_size(p), PHYSICAL)

    def test_fallback_to_screen_bounds_when_no_root_bounds(self):
        p = {'device_context': {'screen_bounds': PHYSICAL}, 'a11y_tree': {}}
        self.assertEqual(frame_size(p), PHYSICAL)

    def test_moving_window_is_not_a_tap_target(self):
        page = vpage(element(box=(40, 150, 460, 230), rid='search_layout_area'),
                     element('已选位置', (45, 18, 255, 70), rid='address_twoLine_name'))
        self.assertEqual(nb.inspect(page, '粤菜')[0], 'open')
        page['a11y_tree']['boundsInScreen'].update(left=437, top=60, right=923, bottom=1140)
        self.assertEqual(nb.inspect(page, '粤菜')[0], 'unknown')

    def test_verification_in_offset_dialog_still_stops_automation(self):
        page = vpage(element('安全验证', (120, 730, 340, 785)))
        page['a11y_tree']['boundsInScreen'].update(left=37, top=333, right=502, bottom=846)
        self.assertEqual(nb.inspect(page, '粤菜')[0], 'verification')

    def test_empty_page_returns_zero_frame(self):
        self.assertEqual(frame_size({}), {'width': 0, 'height': 0})


class SaveFrameTests(unittest.TestCase):
    def test_virtual_display_mismatch_no_longer_aborts(self):
        # 旧代码：source.size(540x1200) != screen_bounds(1220x2712) → raise ValueError。
        page = vlisting()
        nodes = list(nb.visible_nodes([page['a11y_tree']]))
        with TemporaryDirectory() as root:
            out = Path(root) / 'frame.png'
            ok = nb.save_frame(png_bytes((540, 1200)), out, 'results', None, nodes, PHYSICAL)
            self.assertTrue(ok)
            self.assertTrue(out.exists())
            with Image.open(out) as im:
                self.assertEqual(im.size, (540, 1200))  # 裁剪输出仍为截图帧

    def test_physical_match_still_works(self):
        page = vlisting()
        nodes = list(nb.visible_nodes([page['a11y_tree']]))
        with TemporaryDirectory() as root:
            out = Path(root) / 'frame.png'
            ok = nb.save_frame(png_bytes((540, 1200)), out, 'results', None, nodes, CAPTURE)
            self.assertTrue(ok)


class TitleImageTests(unittest.TestCase):
    def test_virtual_display_mismatch_no_longer_returns_none(self):
        # 旧代码：source.size(540x1200) != size(1220x2712) → return None。
        titles = [((0,), (120, 200, 380, 230)), ((1,), (120, 400, 380, 430))]
        result = ocr.title_image(png_bytes((540, 1200)), (1220, 2712), titles)
        self.assertIsNotNone(result)
        sheet, bands = result
        self.assertEqual(len(bands), 2)
        with Image.open(io.BytesIO(sheet)) as im:
            self.assertGreater(im.width, 0)

    def test_match_still_works(self):
        titles = [((0,), (120, 200, 380, 230))]
        result = ocr.title_image(png_bytes((540, 1200)), (540, 1200), titles)
        self.assertIsNotNone(result)


class InspectScalingTests(unittest.TestCase):
    def test_inspect_uses_capture_frame_on_virtual_display(self):
        stage, _, nodes = nb.inspect(vlisting(), '粤菜', submitted=True)
        self.assertEqual(stage, 'results')

    def test_candidates_ocr_boxes_scaled_by_capture_frame(self):
        page = vlisting()
        nodes = list(nb.visible_nodes([page['a11y_tree']]))
        # OCR 归一化坐标相对截图帧；按 540x1200 反归一化，而非物理 1220x2712。
        recognized = [dict(text='OCR门店', bounds=(0.2, 0.3, 0.8, 0.34), confidence=0.9)]
        cands = nb.candidates_from_page(nodes, frame_size(page), recognized)
        self.assertTrue(any(c['name'] == '广府小馆' for c in cands))


if __name__ == '__main__':
    unittest.main()
