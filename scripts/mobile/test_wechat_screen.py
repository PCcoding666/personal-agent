"""Synthetic UI only. No chat captures or message strings from the device."""
import io
import os
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from PIL import Image, ImageDraw

import virtual_display as vd
from lookup_progress import DeadlockDetected, DeadlockDetector, LookupProgress, visual_page_key


WX = 'com.tencent.mm'


def surface(pkg=WX):
    return SimpleNamespace(phone_state={'packageName': pkg, 'activityName': ''},
                           elements=[], formatted_text='无可操作的控件')


def image(layout='list', scroll=False, size=(360, 800)):
    im = Image.new('RGB', size, 'black')
    draw = ImageDraw.Draw(im)
    if layout == 'list':
        for y in range(200, 680, 120):
            draw.rectangle((16, y, 330, y+44), 'white')
    elif layout == 'chat':
        draw.rectangle((55, 350, 215, 445), 'green')
        draw.rectangle((156, 490, 324, 580), 'white')
    if scroll:
        draw.rectangle((350, 200, 358, 300), 'white')
        draw.rectangle((15, 8, 100, 31), 'white')
    data = io.BytesIO()
    im.save(data, 'PNG')
    return data.getvalue()


def local_rows(*words):
    return [{'text': word, 'confidence': .97} for word in words]


class WechatScreenTests(unittest.TestCase):
    def test_only_wechat_uses_the_large_display(self):
        with patch.dict(os.environ, {}, clear=True):
            wechat = vd.VirtualDisplay('fixture', 'display.log', package=WX)
            self.assertEqual(wechat.size, '1600x2900/480')
            self.assertEqual(wechat.video_max_size, 1920)
            for package in (None, WX+'.other', 'com.autonavi.minimap'):
                display = vd.VirtualDisplay('fixture', 'display.log', package=package)
                self.assertEqual(display.size, '540x1200/195')
                self.assertIsNone(display.video_max_size)

    def test_geometry_precedence_and_validation(self):
        env = dict(PA_MOBILE_VIRTUAL_DISPLAY_SIZE='720x1600/260', PA_MOBILE_WECHAT_DISPLAY_SIZE='1080x2400/420')
        self.assertEqual(vd.resolve_virtual_display_size(env=env, package=WX), '1080x2400/420')
        self.assertEqual(vd.resolve_virtual_display_size(env=env), '720x1600/260')
        self.assertEqual(vd.resolve_virtual_display_size('1220x2712/440', env, package=WX), '1220x2712/440')
        env['PA_MOBILE_WECHAT_DISPLAY_SIZE'] = '1080x2400/420;id'
        self.assertEqual(vd.resolve_virtual_display_size(env=env, package=WX), '720x1600/260')

    def test_empty_trees_distinguish_list_chat_and_search_without_publishing_ocr(self):
        lookup = LookupProgress('读群聊', WX)
        self.assertTrue(lookup.wants_ocr([]))
        self.assertFalse(lookup.wants_ocr(['正常控件']))
        keys = []
        for i, (layout, words) in enumerate([('list', ['发现','通讯录']), ('chat', ['可按住转文字']),
                                             ('list', ['最近在搜']), ('list', ['发现','通讯录'])]):
            lookup.observe(surface(), local_rows('secret', *words), str(i), screenshot=image(layout, scroll=i==3))
            keys.append(lookup.page)
        self.assertEqual(len(set(keys)), 3)
        self.assertEqual(keys[0], keys[-1])
        self.assertTrue(all(keys))
        self.assertNotIn('secret', repr(vars(lookup)))
        self.assertFalse(lookup.frames or lookup.facts or lookup.evidence() or lookup.ready)

    def test_pixels_work_without_ocr_and_only_navigation_labels_affect_the_digest(self):
        self.assertNotEqual(visual_page_key(image(), []), visual_page_key(image('chat'), []))
        self.assertEqual(visual_page_key(image(), local_rows('12:10', 'private message')),
                         visual_page_key(image(scroll=True), local_rows('12:11', 'another message')))

    def test_visual_fallback_excludes_protected_wrong_app_and_placeholder_frames(self):
        lookup = LookupProgress('读群聊', WX)
        lookup.observe(surface(), [], '1', screenshot=image())
        self.assertIsNotNone(lookup.page)
        for shot in (None, b'bad', image(size=(1,1))):
            lookup.observe(surface(), local_rows('搜索历史'), '2', screenshot=shot)
            self.assertIsNone(lookup.page)
        lookup.observe(surface('com.example'), [], '3', screenshot=image())
        self.assertIsNone(lookup.page)
        lookup.disabled = True
        lookup.observe(surface(), local_rows('最近在搜'), '4', screenshot=image())
        self.assertFalse(lookup.wants_ocr([]))
        self.assertIsNone(lookup.page)

    def test_same_roundtrip_detected_despite_slightly_different_tap_positions(self):
        detector = DeadlockDetector()
        lookup = LookupProgress('读群聊', WX)
        ui = surface()
        with self.assertRaisesRegex(DeadlockDetected, '两轮'):
            for i, layout in enumerate(('list','chat','list','chat')):
                lookup.observe(ui, [], str(i), screenshot=image(layout, scroll=i>=2))
                detector.record(ui, 'button' if i%2 else 'tap_point',
                                page=lookup.page, target=None if i%2 else (15,35+i))
        self.assertEqual(i, 3)
        self.assertEqual(detector.same_state_streak, 1)

    def test_repeated_search_does_not_leak_the_search_term(self):
        detector = DeadlockDetector(max_repeat_query=2)
        detector.record(surface(), 'type', typed_text='secret')
        with self.assertRaisesRegex(DeadlockDetected, '重复搜索') as caught:
            detector.record(surface(), 'type', typed_text='secret')
        self.assertNotIn('secret', str(caught.exception))
        self.assertNotIn('secret', repr(vars(detector)))
