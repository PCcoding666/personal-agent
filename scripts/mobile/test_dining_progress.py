import unittest
from types import SimpleNamespace

from lookup_progress import LookupProgress


MT = 'com.sankuai.meituan'
GOAL = '美团找附近一家4.5分以上的酸菜鱼餐厅，挑两道招牌菜和价格'
TITLE = '示例小馆'
SIGNATURE = '招牌必点好菜🔥'
DISHES = ['青椒肉丝', '月售7', '1人份', '¥', '到手价', '¥29', '25', '立省¥4',
          '红烧豆腐', '月售50', '¥', '12', '.9']
REGULAR = ['老坛酸菜鱼', '月售13', '¥', '起', '43', '¥55']


def menu(cards, *, title=TITLE, tag=SIGNATURE, selected=True, rating='4.7', distance='300m', package=MT):
    texts = ['商家背景墙', title, '评分 ' + rating, '月售 500+', '自取', '距您 ' + distance, '点菜 已选中',
             '热销', SIGNATURE, '凉菜', tag] + cards
    elements = [{'text': t} for t in texts if t]
    side = next(e for e in elements if e['text'] == SIGNATURE)
    side['guardLabel'] = SIGNATURE + (' 已选中' if selected else ' 未选中')
    return SimpleNamespace(phone_state={'packageName': package}, elements=elements)


def collect(goal=GOAL):
    p = LookupProgress(goal, MT)
    p.observe(menu(REGULAR, tag='热销', selected=False), [], 'store')
    p.observe(menu(DISHES, title=''), [], 'menu')
    return p


class DiningProgressTests(unittest.TestCase):
    def test_selected_menu_joins_matching_collapsed_header_and_uses_current_price(self):
        p = collect()
        self.assertTrue(p.ready)
        self.assertEqual(p.frames, ['store', 'menu'])
        self.assertIn(('signature', TITLE, '青椒肉丝', '25元'), p.facts)
        self.assertEqual(p.page, ('menu', TITLE, '招牌菜'))
        result = p.fallback('', 2)
        self.assertEqual(result['status'], 'preview_ready')
        for field in (TITLE, '4.7分', '自取距您300m', '老坛酸菜鱼', '青椒肉丝 25元', '红烧豆腐 12.9元'):
            self.assertIn(field, result['summary'])
        self.assertNotIn('29元', result['summary'])

    def test_uncounted_plural_request_offers_partial_choice_once(self):
        goal = GOAL.replace('一家', '一些')
        p = collect(goal + '（只读查询，不预订、不下单、不付款）')
        result = p.fallback('', 2)
        self.assertFalse(p.ready)
        self.assertEqual(result['waitReason'], 'call_user')
        self.assertIn('红烧豆腐 12.9元', result['partialResult'])
        self.assertIn('仅看已有结果', p.question)
        self.assertFalse(collect(goal + '，用户补充的筛选条件：再查一家').question)

    def test_unmet_requirements_cannot_auto_complete(self):
        for goal in [GOAL.replace('一家', '两家'), GOAL.replace('两道', '三道'), GOAL + '和两条差评',
                     GOAL + '，人均80元', GOAL + '，发截图', GOAL + '，不能辣', GOAL + '，电话和地址']:
            with self.subTest(goal=goal):
                p = collect(goal)
                self.assertFalse(p.ready or p.question)
                result = p.fallback('暂停。', 2)
                self.assertEqual(result['status'], 'waiting_user')
                self.assertIn('青椒肉丝 25元', result['partialResult'])
                self.assertNotIn('还没核实招牌菜', result['summary'])

    def test_no_cross_store_join_when_title_disappears_or_identity_changes(self):
        for screen in [menu(DISHES, title='', rating='4.9'), menu(DISHES, title='', distance='520m'),
                       menu(DISHES, title='另一家店'), menu([], package='other')]:
            p = LookupProgress(GOAL, MT)
            p.observe(menu(REGULAR, tag='热销', selected=False), [], 'first')
            p.observe(screen, [], 'second')
            p.observe(menu(DISHES, title=''), [], 'third')
            self.assertFalse(p.ready)
            self.assertNotIn('红烧豆腐', p.evidence())

    def test_do_not_use_unmatched_restaurant_or_private_evidence(self):
        for screen in [menu(DISHES), menu(DISHES, title='酸菜鱼小馆', rating='4.3'),
                       menu(DISHES, title='酸菜鱼小馆', distance='35km')]:
            p = LookupProgress(GOAL, MT)
            p.observe(screen, [], 'first')
            self.assertFalse(p.evidence() or p.ready)
        p = collect()
        p.disabled = True
        self.assertFalse(p.evidence())
        self.assertNotIn(TITLE, p.fallback('暂停。', 2)['summary'])

    def test_not_just_sales_or_sidebar_and_no_leaking_price_across_cards(self):
        for cards, tag, selected in [(DISHES, '热销', False), (DISHES, SIGNATURE, False),
                                     (['拌黄瓜', '月售33', '凉菜'] + DISHES, SIGNATURE, True),
                                     (['拌黄瓜', '月售33', '¥99'] + DISHES[7:], SIGNATURE, True),
                                     (DISHES[:7] * 2, SIGNATURE, True)]:
            p = LookupProgress(GOAL, MT)
            p.observe(menu(cards, tag=tag, selected=selected, title='示例酸菜鱼'), [], 'menu')
            self.assertFalse(p.ready)
            self.assertNotIn('拌黄瓜', p.evidence())

    def test_listing_cuisine_on_same_rating_row_is_preserved_after_entering_a_different_store(self):
        p = LookupProgress('美团附近两家川菜餐厅，各挑两道招牌菜', MT)
        ui = SimpleNamespace(phone_state={'packageName': MT}, elements=[{'text': '离我最近'}, {'text': '4.8'}])
        rows = [dict(text=t, confidence=.99, box=[x, y, x+100, y+20]) for t,x,y in
                [('示例饭店', 120, 100), ('4.8 50条 人均¥55 川菜', 120, 130), ('110m', 480, 130)]]
        p.observe(ui, rows, 'list')
        p.observe(menu(DISHES, title='第二家川菜'), [], 'menu')
        self.assertIn('示例饭店', p.evidence())
        self.assertIn('红烧豆腐', p.evidence())
        self.assertFalse(p.ready or p.question)

    def test_ignore_unrelated_list_candidates(self):
        p = LookupProgress(GOAL, MT)
        ui = SimpleNamespace(phone_state={'packageName':MT}, elements=[{'text':'离我最近'}, {'text':'4.8'}])
        for name in ['示例汉堡店', '示例酸菜鱼']:
            rows = [dict(text=t, confidence=.99, box=[x,y,x+100,y+20]) for t,x,y in
                    [(name,120,100), ('4.8 50条 人均¥55',120,130), ('110m',480,130)]]
            p.observe(ui, rows, 'list')
        self.assertEqual(list(p.stores), ['示例酸菜鱼'])
        self.assertFalse(p.ready)


if __name__ == '__main__':
    unittest.main()


class DineInTests(unittest.TestCase):
    @staticmethod
    def ui(*rows):
        return SimpleNamespace(phone_state={'packageName':MT}, elements=[
            {'text':row[0], 'bounds':row[1]} if isinstance(row,tuple) else {'text':row} for row in rows])

    def detail(self, rating='4.6'):
        return self.ui('测试小馆(花城店)0','头部评价区域',rating,'分','头部地址区域',
                       '距您350米 · 步行5分钟','优惠','菜品','评价','更多推荐')

    def signature(self):
        return self.ui('优惠','菜品','更多推荐','推荐菜',('招牌酸菜鱼','20,330,110,350'),
                       ('清炒小菜','130,330,214,350'),('商家招牌','20,240,90,270'),
                       ('普通凉菜','20,590,100,618'),('网友推荐','20,460,150,480'))

    def prices(self):
        return self.ui('推荐菜','图册菜单','网友推荐 (10)','全部','招牌酸菜鱼','¥129','¥','188',
                       '双人餐','普通凉菜','¥39','清炒小菜','¥29')

    def test_header_then_merchant_row_then_exact_prices(self):
        p=LookupProgress(GOAL,MT)
        p.observe(self.detail(),[],'detail')
        p.observe(self.signature(),[],'menu')
        self.assertFalse(p.ready)
        self.assertIn('单价待核对', p.evidence())
        self.assertNotIn('普通凉菜', p.evidence())
        p.observe(self.prices(),[],'final')
        self.assertTrue(p.ready)
        for s in ('招牌酸菜鱼 129元','清炒小菜 29元','测试小馆(花城店) 4.6分'):
            self.assertIn(s,p.evidence())
        self.assertNotIn('188',p.evidence())

    def test_other_navigation_and_unqualified_stores_do_not_join(self):
        for middle in [[self.detail('4.3')],[self.detail(),self.ui('其它页面')],[]]:
            p=LookupProgress(GOAL,MT)
            for ui in middle+[self.signature(), self.prices()]:
                p.observe(ui,[],'x')
            self.assertFalse(p.ready or p.evidence())
