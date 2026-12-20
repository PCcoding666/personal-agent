import unittest
from types import SimpleNamespace

from lookup_progress import DeadlockDetected, DeadlockDetector, LookupProgress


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


SPOKEN = ('嗯,我需要你去帮我呃,尝试在 这个；呃,美团上面去帮我找一下有没有在我附近呃粤菜评分在4.5分以上。'
          '然后呃大概的这个,人均消费在 人均消费在 100块钱人民币左右的。然后你帮我找到 找两家这样的店,'
          '然后分别帮我列举一下他们前五的 头牌的招牌菜（只读查询，不预订、不下单、不付款）')
FIRST = ('原味白切鸡','黄精椰黄鸡','传统豉油鸡')
MORE = ('传统豉油鸡','蒸腐竹','小鲜鲍')


class SpokenMenuTests(unittest.TestCase):
    ui = staticmethod(DineInTests.ui)

    def detail(self, name='粤菜小馆(测试店)', price='¥99/人', rating='4.5'):
        return self.ui(name,'头部评价区域',rating,'分','505条评价', price,'头部地址区域',
                       '距您365米 · 步行6分钟','优惠','菜品','评价','更多推荐','¥39/人')

    def dishes(self,*names):
        return self.ui('优惠','菜品','更多推荐','推荐菜',('商家招牌','20,240,90,270'),
                       *((name, f'{20+i*130},330,{135+i*130},350') for i,name in enumerate(names)),
                       ('未看全的长菜名','502,330,529,350'),('边缘菜品','529,330,540,350'),
                       ('网友推荐','20,460,150,480'),('普通凉菜','20,590,100,618'))

    def rows(self,name,price='99',rating='4.5',cuisine='广州菜',confidence=.99):
        return [dict(text=t, confidence=confidence, box=[x,y,x+100,y+20]) for t,x,y in
                [(name,120,100), (f'★{rating}505条 人均¥{price} {cuisine}',120,130), ('108m',480,130)]]

    def test_nearby_default_sort_and_unsupported_ranking(self):
        import run
        req = dict(appName='美团',goal=SPOKEN)
        self.assertTrue(run.nearest_meituan_search(req))
        self.assertIn('横向左滑',run.build_generic_goal(req))
        for ranking in ('按人均排序','评分最高','人气榜','综合排序'):
            self.assertFalse(run.nearest_meituan_search(dict(req,goal=SPOKEN+ranking)))

    def test_filter_and_guide_only_from_rated_list(self):
        p = LookupProgress(SPOKEN,MT)
        self.assertTrue(p.wants_ocr(['综合排序','4.5']))
        self.assertFalse(p.wants_ocr(['综合排序','4.4']))
        self.assertFalse(p.wants_ocr(['头部评价区域','4.6']))
        listing = self.ui('综合排序','4.5','4.4')
        for rows in (self.rows('低分饭店',rating='4.4'),self.rows('综合排序~'),
                     self.rows('错菜饭店',cuisine='川菜'),self.rows('不可靠店',confidence=.3)):
            p.observe(listing,rows,'list')
            self.assertFalse(p.evidence() or p.dining_hint('swipe'))
        p.observe(listing,self.rows('昂贵饭店',price='299'),'list')
        self.assertFalse(p.dining_hint('swipe') or p.evidence())
        p.observe(listing,self.rows('美味小馆(甲店)'),'list')
        self.assertIn('美味小馆(甲店)',p.dining_hint('swipe'))
        self.assertFalse(p.dining_hint('swipe'))
        p.observe(listing,self.rows('美味小馆(错店)'),'list')
        self.assertNotIn('错店',p.evidence())
        cap = LookupProgress('美团附近粤菜人均不超过100元，各五道招牌菜',MT)
        cap.observe(listing,self.rows('超预算店',price='101'),'list')
        self.assertFalse(cap.evidence())

    def test_changing_unqualified_promotions_cannot_extend_swipe_budget(self):
        p = LookupProgress(SPOKEN,MT)
        d = DeadlockDetector()
        with self.assertRaises(DeadlockDetected):
            for i in range(10):
                ui = self.ui('综合排序','4.5',f'优惠券{i}元')
                p.observe(ui,self.rows(f'不合适的店{i}',price='300'),str(i))
                d.record(ui,'swipe',page=p.page,evidence=p.facts)
        self.assertLessEqual(i,5)

    def test_actual_spoken_query_partial_after_first_three(self):
        p = LookupProgress(SPOKEN,MT)
        self.assertEqual((p.menu.count,p.menu.stores_needed,p.menu.target),(5,2,100))
        self.assertTrue(p.menu.simple)
        p.observe(self.detail(),[],'detail')
        self.assertIn('人均99元',p.evidence())
        p.observe(self.dishes(*FIRST),[],'menu')
        result = p.fallback('超时。',16)
        self.assertEqual(result['waitReason'],'call_user')
        for field in ('4.5分','人均99元','距您365米',*FIRST,'还缺2道','还缺1家','未核实独立排名'):
            self.assertIn(field,result['partialResult'])
        for field in ('普通凉菜','未看全','边缘菜品','39元','单价待核对'):
            self.assertNotIn(field,result['partialResult'])
        self.assertIn('3/5',p.dining_hint('back'))
        self.assertFalse(p.dining_hint('back'))

    def test_two_distinct_menus_with_ordered_overlap_and_no_cross_store_join(self):
        p = LookupProgress(SPOKEN,MT)
        for page in (self.detail(),self.dishes(*FIRST),self.dishes('无关菜品','不能拼接')):
            p.observe(page,[],'first')
        self.assertNotIn('不能拼接',p.evidence())
        for name in ('粤菜小馆(测试店)','粤菜小馆(测试店)','另一家粤菜'):
            p.observe(self.detail(name),[],'detail')
            p.observe(self.dishes(*FIRST),[],'row')
            self.assertFalse(p.ready or p.question)
            p.observe(self.dishes(*MORE),[],'more')
            self.assertEqual(p.ready,name=='另一家粤菜')
        self.assertEqual(p.fallback('',6)['status'],'preview_ready')
        self.assertEqual(p.evidence().count('原味白切鸡、黄精椰黄鸡、传统豉油鸡、蒸腐竹、小鲜鲍'),2)
        self.assertNotIn('还缺',p.evidence())

    def test_no_completion_for_unknown_budget_additional_constraints_or_private_input(self):
        for goal,price in [(SPOKEN,'¥90代金券'),(SPOKEN,'¥199/人'),(SPOKEN+'，销量排名','¥99/人'),
                           (SPOKEN+'，价格','¥99/人'), (SPOKEN+'，看差评','¥99/人')]:
            p = LookupProgress(goal,MT)
            for name in ('粤菜甲店','粤菜乙店'):
                for page in (self.detail(name,price),self.dishes(*FIRST),self.dishes(*MORE)):
                    p.observe(page,[],'detail')
            self.assertFalse(p.ready)
            p.disabled = True
            self.assertFalse(p.evidence() or p.dining_hint('back') or p.wants_ocr(['综合排序','4.5']))


if __name__ == '__main__':
    unittest.main()
