from copy import deepcopy
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch
from PIL import Image

from public_result_ocr import QQ, add_public_result_titles, at_path, guard_with_public_results, public_titles, title_image


def node(kind, text='', rect=(0, 0, 1000, 1600), children=()):
    return dict(packageName=QQ, className=kind, text=text, children=list(children),
                isEditable=kind == 'EditText', boundsInScreen=dict(zip(('left', 'top', 'right', 'bottom'), rect)))


def search():
    row = node('ViewGroup', rect=(10, 410, 990, 600), children=[
        node('TextView', rect=(160, 430, 600, 490)), node('TextView', '22', (160, 500, 260, 550)),
        node('Button', '加入', (800, 450, 900, 500))])
    root = node('ViewGroup', children=[node('EditText', 'hiking'), node('TextView', '群聊'), node('TextView', '人数不限'),
           node('RecyclerView', rect=(0, 400, 1000, 1550), children=[row])])
    return dict(phone_state=dict(packageName=QQ), device_context=dict(screen_bounds=dict(width=1000, height=1600)), a11y_tree=root)


class PublicResultRead(unittest.IsolatedAsyncioTestCase):
    goal = '帮我在公开群聊搜 hiking，告诉我一个群名'

    def test_page_gates_and_exact_crop(self):
        data = search()
        _, size, rows = public_titles(data, self.goal)
        self.assertEqual(rows, (((3, 0, 0), (160, 430, 600, 490)),))
        im = Image.new('RGB', size, 'red')
        im.paste('white', rows[0][1])
        f = BytesIO()
        im.save(f, 'PNG')
        crop, _ = title_image(f.getvalue(), size, rows)
        self.assertEqual(Image.open(BytesIO(crop)).getextrema(), ((255, 255),) * 3)
        self.assertIsNone(public_titles(data, '查 QQ 显示模式'))
        self.assertIsNone(public_titles(data, '帮我搜游泳群'))
        data['a11y_tree']['children'][3]['children'][0]['children'][2]['text'] = '发送'
        self.assertIsNone(public_titles(data, self.goal))

    async def test_regulated_driver_feeds_ocr_title_to_normal_state_reads(self):
        raw = search()
        picture = BytesIO()
        Image.new('RGB', (1000, 1600), 'white').save(picture, 'PNG')
        driver = SimpleNamespace(get_ui_tree=AsyncMock(return_value=raw),
                                 screenshot=AsyncMock(return_value=picture.getvalue()))
        def install_existing_guard():
            original = driver.get_ui_tree
            async def safe_tree(*args, **kwargs):
                tree = deepcopy(await original(*args, **kwargs))
                tree['phone_state']['testGuardStillActive'] = True
                return tree
            driver.get_ui_tree = safe_tree
            driver.screenshot = AsyncMock(return_value=b'masked')
        private = SimpleNamespace(driver=driver, fields=lambda raw: [], protected=False,
                                  guard_screenshots=install_existing_guard)
        with TemporaryDirectory() as tmp, patch('public_result_ocr.recognize',
                AsyncMock(return_value=[dict(text='山友俱乐部', confidence=1, bounds=[.1,.2,.5,.8])])):
            guard_with_public_results(private, self.goal, tmp)
            observation = await driver.get_ui_tree(filter=False)
            self.assertTrue(observation['phone_state']['testGuardStillActive'])
            self.assertEqual(at_path(observation['a11y_tree'], (3,0,0))['text'], '山友俱乐部')
            self.assertEqual(await driver.screenshot(), b'masked')

    async def test_live_observation_does_not_change_actions(self):
        raw = search()
        clean = deepcopy(raw)
        im = Image.new('RGB', (1000, 1600), 'white')
        f = BytesIO()
        im.save(f, 'PNG')
        shot = AsyncMock(return_value=f.getvalue())
        second = AsyncMock(return_value=raw)
        fields = lambda d: []
        with TemporaryDirectory() as tmp, patch('public_result_ocr.recognize', AsyncMock(return_value=[
                dict(text='Hiking 山友', confidence=.99, bounds=[.1, .2, .5, .8])])):
            await add_public_result_titles(raw, clean, self.goal, shot, second, fields, tmp)
            title = at_path(clean['a11y_tree'], (3, 0, 0))
            self.assertEqual(title['text'], 'Hiking山友')
            self.assertEqual({k:v for k,v in title.items() if k != 'text'},
                             {k:v for k,v in at_path(raw['a11y_tree'], (3, 0, 0)).items() if k != 'text'})
            self.assertEqual(len(list(Path(tmp).rglob('*.png'))), 1)
        with TemporaryDirectory() as tmp:
            changed = deepcopy(raw)
            changed['a11y_tree']['children'][0]['text'] = 'unrelated'
            clean = deepcopy(raw)
            await add_public_result_titles(raw, clean, self.goal, shot, AsyncMock(return_value=changed), fields, tmp)
            self.assertEqual(clean, raw)
            self.assertEqual(list(Path(tmp).iterdir()), [])


if __name__ == '__main__':
    unittest.main()
