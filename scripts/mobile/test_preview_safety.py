import unittest
from types import SimpleNamespace as Obj

from preview_budget import PreviewBudget
from preview_guard import publication_claim, publication_receipt, preview_refusal
from run import (SafetyLatch, build_generic_goal, check_ocr_tap, protected_control,
                 protected_node_under, PolicyRejection)


def page(*nodes, text='', app='app.a', activity='Results'):
    return Obj(elements=list(nodes), formatted_text=text, phone_state=dict(packageName=app, activityName=activity))


class PreviewTests(unittest.TestCase):
    def test_publish_buttons_and_nested_targets(self):
        for text in ('发布', '发笔记', '确认发布', '仅自己可见，发布', '立即发布笔记', '發佈', '发微博',
                     '发布作品（仅自己可见）', '分 享', '发表', '发\u200b帖', 'Publish now', 'POST', '发送给朋友'):
            with self.subTest(text=text):
                n = dict(contentDescription=text, bounds='10,10,90,90', resourceId='app:id/search_btn')
                self.assertTrue(protected_control(n))
                self.assertTrue(protected_node_under([n], 40, 40)[1])
                self.assertTrue(preview_refusal(page(n), 'click', node=dict(children=[n, dict(text='其他')])))
                self.assertTrue(preview_refusal(page(n), 'point', point=(30, 30)))
                row = dict(text=text, box=[20, 20, 50, 50])
                with self.assertRaises(PolicyRejection):
                    check_ocr_tap(row, [row], [])
        self.assertTrue(protected_control(dict(resourceId='app:id/btn_publish')))
        self.assertTrue(protected_control(dict(children=[dict(text='发'), dict(text='笔记')])))

    def test_compose_page_blocks_all_submission_paths_even_when_private(self):
        ui = page(dict(text='仅自己可见'), text='添加标题 存草稿 仅自己可见')
        for kind in ('type', 'click', 'point', 'ocr', 'swipe', 'button'):
            self.assertTrue(preview_refusal(ui, kind, button='enter'))
        self.assertFalse(preview_refusal(ui, 'button', button='back'))
        self.assertTrue(preview_refusal(page(activity='NotePublishActivity'), 'click'))
        self.assertTrue(preview_refusal(page(), 'type', text='搜索词\n提交'))
        self.assertTrue(preview_refusal(page(), 'point', point=(10,10)))
        self.assertTrue(preview_refusal(page(), 'click', node=dict(text='加入购物车')))
        self.assertTrue(preview_refusal(page(), 'ocr', node=dict(text='发微博')))
        self.assertTrue(preview_refusal(page(), 'button', button='enter'))
        # Even on an opaque WebView with no exposed element nodes, focusedElement mentioning comment/reply/message must stay blocked.
        for bad_label in ('写评论', '回复评论', '发私信', '发送消息', '笔记标题', '发微博'):
            with self.subTest(bad_label=bad_label):
                opaque_ui = Obj(
                    elements=[dict(className='FrameLayout', text='android.widget.FrameLayout', editable=False, focused=False)],
                    formatted_text='',
                    phone_state=dict(
                        packageName='com.example',
                        activityName='',
                        isEditable=True,
                        focusedElement=dict(text=bad_label, className='android.widget.EditText', resourceId=''),
                    ),
                )
                self.assertTrue(preview_refusal(opaque_ui, 'type', text='测试'))
                self.assertTrue(preview_refusal(opaque_ui, 'button', button='enter'))

    def test_reading_and_search_remain_available(self):
        ui = page(dict(focused=True, editable=True, hint='搜索'), text='发布会新闻')
        self.assertFalse(preview_refusal(ui, 'button', button='enter'))
        for text in ('新闻发布会', '查看发布记录', '今天发布了新视频', '搜索', '仅自己可见', '评论 32'):
            with self.subTest(text=text):
                self.assertFalse(protected_control(dict(text=text)))
                self.assertFalse(preview_refusal(ui, 'click', node=dict(text=text)))
        self.assertFalse(preview_refusal(ui, 'type', text='新品发布会'))
        # Jetpack Compose host containers ending in `_compose` (e.g. Bilibili hot entrance) must not block clicks,
        # while actual publish/compose action buttons stay protected.
        host = dict(resourceId='tv.danmaku.bili:id/hot_entrance_compose', bounds='0,228,540,333',
                    children=[dict(text='每周必看', bounds='126,299,230,318')])
        self.assertFalse(protected_control(host))
        self.assertFalse(preview_refusal(page(host), 'point', point=(170, 305)))
        self.assertTrue(protected_control(dict(resourceId='tv.danmaku.bili:id/home_publish_icon')))
        self.assertTrue(protected_control(dict(resourceId='app:id/compose_btn')))

    def test_prompt_and_receipt(self):
        goal = build_generic_goal(dict(goal='请完成用户要求的操作本身，不要只停在预览。用户原话：发一条仅自己可见的笔记'))
        self.assertNotIn('不要只停在预览', goal)
        self.assertIn('只在最终回答中拟稿', goal)
        self.assertTrue(publication_claim('已发布文字笔记，设置为仅自己可见'))
        self.assertTrue(publication_claim('已在微博发布内容'))
        self.assertTrue(publication_claim('确认已发布的内容'))
        self.assertFalse(publication_claim('已发布的笔记共3篇'))
        self.assertFalse(publication_claim('该视频已发布3天'))
        self.assertTrue(preview_refusal(page(), 'type', node=dict(hint='回复评论'), text='测试'))
        self.assertFalse(publication_claim('已生成草稿，没有发布'))
        self.assertTrue(publication_receipt(page(dict(contentDescription='笔记发布成功！'))))
        self.assertFalse(publication_receipt(page(dict(text='如何确认笔记发布成功？'))))


class DynamicStepsTests(unittest.IsolatedAsyncioTestCase):
    def step(self, budget, i, action='click', ok=True, app=None, content=None):
        budget.tool(action, Obj(success=ok))
        return budget.before_model(page(text=content or chr(0x4e00+i), app=app or ('app.a' if i<20 else 'app.b')))

    async def test_success_and_failures_count_once_per_turn(self):
        latch = SafetyLatch()
        latch.budget = PreviewBudget(['app.a','app.b'])
        async def guarded_click():
            return Obj(success=True)
        async def switch_app():
            return (True, 'ok')
        async def guarded_type():
            raise PolicyRejection('blocked')
        await latch.wrap(guarded_click)()
        self.assertEqual(latch.budget.action, 'click')
        async def read_screen_text():
            return Obj(success=True)
        await latch.wrap(read_screen_text)()
        self.assertEqual(latch.budget.action, 'click')
        await latch.wrap(switch_app)()
        self.assertEqual(latch.budget.action, 'switch_app')
        with self.assertRaises(PolicyRejection):
            await latch.wrap(guarded_type)()
        self.assertIsNone(latch.budget.action)
        self.assertEqual(latch.budget.turns, 0)

    def test_grants_through_70_and_hard_stops(self):
        b = PreviewBudget(['app.a','app.b'])
        for i in range(70):
            self.assertTrue(self.step(b, i))
        self.assertFalse(self.step(b, 70))
        self.assertEqual(b.turns, 70)
        self.assertEqual([d['at'] for d in b.decisions], [35,50,65,70])
        self.assertEqual(b.limit, 70)

    def test_no_grant_for_loops_failures_or_unplanned_apps(self):
        for kw in [dict(action='wait'), dict(action='swipe'), dict(ok=False), dict(app='app.a'),
                   dict(app='other'), dict(content='重复页面')]:
            with self.subTest(kw=kw):
                b = PreviewBudget(['app.a','app.b'])
                for i in range(35):
                    self.assertTrue(self.step(b, i, **kw))
                self.assertFalse(self.step(b, 35, **kw))
                self.assertEqual(b.limit, 35)
                self.assertTrue(b.exhausted)

    def test_stop_when_no_more_progress(self):
        b = PreviewBudget(['app.a','app.b'])
        for i in range(50):
            self.assertTrue(self.step(b, i, content='列表'+str(i) if i>37 else None))
        self.assertFalse(self.step(b, 50, content='列表51'))
        self.assertEqual(b.limit, 50)

    def test_index_tap_cannot_hit_overlapping_publish_control(self):
        button = dict(text='发笔记', bounds='0,0,80,80')
        cover = dict(text='下一步', bounds='20,20,60,60')
        self.assertTrue(preview_refusal(page(button, cover), 'click', node=cover))
        self.assertTrue(protected_control(dict(resourceId='app:id/btnPublish')))
