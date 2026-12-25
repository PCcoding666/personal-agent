import unittest
from types import SimpleNamespace
import scenarios as s

TARGET={'restaurant':'海底捞火锅(南山茂业店)','partySize':4}


def node(text, index, **kw):
    return dict(text=text, index=index, className=kw.pop('className','TextView'), clickable=True, visible=True, bounds='100,500,400,600', **kw)


def ui(*labels):
    return SimpleNamespace(elements=[node(t,i) if isinstance(t,str) else t for i,t in enumerate(labels)], formatted_text=' '.join(l if isinstance(l,str) else l['text'] for l in labels), screen_width=1220, screen_height=2712)


class TicketButtonTests(unittest.TestCase):
    def test_single_ticket_button_on_target_shop(self):
        page=ui('海底捞火锅(南山茂业店)','小桌 1-4人','前面12桌','立即取号')
        self.assertEqual(s.ticket_button(page,TARGET)['text'],'立即取号')

    def test_refuses_without_shop_name(self):
        with self.assertRaisesRegex(ValueError,'目标门店'):
            s.ticket_button(ui('海底捞火锅(海岸城店)','立即取号'),TARGET)

    def test_refuses_distance_limit_and_barriers(self):
        with self.assertRaisesRegex(ValueError,'不允许取号'):
            s.ticket_button(ui('海底捞火锅(南山茂业店)','你离餐厅太远啦，到餐厅附近可取号','取号'),TARGET)
        with self.assertRaisesRegex(ValueError,'payment_required'):
            s.ticket_button(ui('海底捞火锅(南山茂业店)','取号需支付押金','取号'),TARGET)
        with self.assertRaisesRegex(ValueError,'human_verification'):
            s.ticket_button(ui('海底捞火锅(南山茂业店)','请完成安全验证','取号'),TARGET)

    def test_refuses_ambiguous_or_missing_button(self):
        with self.assertRaisesRegex(ValueError,'不唯一'):
            s.ticket_button(ui('海底捞火锅(南山茂业店)','取号','立即取号'),TARGET)
        with self.assertRaisesRegex(ValueError,'不唯一'):
            s.ticket_button(ui('海底捞火锅(南山茂业店)','排队详情'),TARGET)

    def test_disabled_button_does_not_count(self):
        page=ui('海底捞火锅(南山茂业店)',node('取号',1,enabled=False))
        with self.assertRaises(ValueError): s.ticket_button(page,TARGET)

    def test_static_ticket_label_is_not_a_button_and_free_notifications_are_not_payment(self):
        page=ui(TARGET['restaurant'], '4人', dict(node('取号', 2), clickable=False))
        with self.assertRaises(ValueError): s.ticket_button(page,TARGET)
        page=ui(TARGET['restaurant'], '4人', '叫号时发送短信提醒', '过号规则', '立即取号')
        self.assertEqual(s.ticket_button(page,TARGET)['text'], '立即取号')

    def test_confirm_requires_party_size_on_dialog(self):
        ok=ui('海底捞火锅(南山茂业店)','确认取号？','用餐人数 4人','确认','再想想')
        self.assertEqual(s.confirm_button(ok,TARGET)['text'],'确认')
        with self.assertRaisesRegex(ValueError,'目标人数'):
            s.confirm_button(ui('海底捞火锅(南山茂业店)','确认取号？','用餐人数 6人','确认'),TARGET)


class TicketNavigationTests(unittest.TestCase):
    def test_party_and_matching_table_are_selectable(self):
        page=ui('海底捞火锅(南山茂业店)','2人','4人','小桌 1-4人','大桌 7-10人','取号')
        s.check_ticket_navigation(page.elements[2],page,TARGET)
        s.check_ticket_navigation(page.elements[3],page,TARGET)
        for bad in [1,4,5]:
            with self.assertRaises(ValueError): s.check_ticket_navigation(page.elements[bad],page,TARGET)

    def test_cancel_is_never_clickable(self):
        page=ui('海底捞火锅(南山茂业店)','取消排队')
        with self.assertRaises(ValueError): s.check_ticket_navigation(page.elements[1],page,TARGET)


class TicketEvidenceTests(unittest.TestCase):
    def test_qualified_alternate_receipts_do_not_confuse_size_or_wait_with_number(self):
        for receipt, number in ((('取号成功', '4人', 'B20号'), 'B20'),
                                (('排队中', '您的号：B08'), 'B08'),
                                (('排队成功', '排队号码', '021', '用餐人数 4位'), '021'),
                                (('取号成功！您的排队号：A23', '取消排队'), 'A23'),
                                (('取号成功', '您的号：B08', '取消取号', '过号规则', '切换门店'), 'B08')):
            with self.subTest(receipt=receipt):
                ev=s.ticket_evidence(ui(TARGET['restaurant'], *receipt), TARGET)
                self.assertTrue(ev['taken'])
                self.assertEqual(ev['number'], number)

    def test_rejects_contradictions_and_numbers_not_bound_to_a_receipt(self):
        for row in (('取号成功', '昨日已过号', '排队号 A23'), ('取号失败', '排队号 A23'),
                    ('取号成功', '排队已取消', 'A23号'), ('取号成功', '6人', 'B20号'),
                    ('取号成功', '用餐人数：6', 'B20号'), ('我的排队', '排队号 A23'),
                    ('未取号成功', 'A23号'), ('排队中', '排队号 A12345'), ('取号成功', '4人'),
                    ('取号成功', '当前叫号 A23号'), ('排队中', '您的号 A23', '您的号：B08'),
                    ('海底捞火锅(其他店)', '取号成功', 'A23号'),
                    ('排队中', node('排队号 A23', 8, editable=True)),
                    (node('取号成功', 8, editable=True), 'A23号'),
                    ('取号成功', node('A23号', 8, offscreen=True))):
            with self.subTest(row=row):
                self.assertFalse(s.ticket_evidence(ui(TARGET['restaurant'], *row), TARGET)['taken'])
        edit=node(TARGET['restaurant'], 0, className='EditText')
        self.assertFalse(s.ticket_evidence(ui(edit, '取号成功', 'A23号'), TARGET)['taken'])

    def test_ticket_and_confirmation_reject_old_or_contradictory_state(self):
        for row in (('我的排队', '排队号 A23'), ('取号失败', 'A23号'), ('用餐人数6人',),
                    ('用餐人数4人', '取号需付款 5 元')):
            with self.subTest(row=row), self.assertRaises(ValueError):
                s.ticket_button(ui(TARGET['restaurant'], *row, '立即取号'), TARGET)
        for row in (('确认取号？', '1-4人'), ('确认取号？', '4人', '6人'), ('取消取号？', '4人')):
            with self.subTest(row=row), self.assertRaises(ValueError):
                s.confirm_button(ui(TARGET['restaurant'], *row, '确定'), TARGET)

    def test_numeric_context_and_unverified_status_are_not_receipts(self):
        for row in (('取号成功', '4 人'), ('取号成功', '4', '人'), ('取号成功', '前面 3 桌'),
                    ('取号成功', '当前号码：A23'), ('取号成功了吗？', '排队号 A23'),
                    ('取号成功', '5-8人', 'B08号'), ('您没有取号成功', '排队号 A23')):
            with self.subTest(row=row):
                self.assertFalse(s.ticket_evidence(ui(TARGET['restaurant'], *row), TARGET)['taken'])

    def test_reads_visible_number(self):
        ev=s.ticket_evidence(ui('海底捞火锅(南山茂业店)','取号成功','A23号','前面12桌'),TARGET)
        self.assertTrue(ev['taken']); self.assertEqual(ev['number'],'A23'); self.assertEqual(ev['ahead'],12)

    def test_no_number_is_not_taken(self):
        ev=s.ticket_evidence(ui('海底捞火锅(南山茂业店)','排队详情','前面12桌'),TARGET)
        self.assertFalse(ev['taken']); self.assertIsNone(ev['number'])

    def test_other_shop_is_not_taken(self):
        self.assertFalse(s.ticket_evidence(ui('海底捞火锅(海岸城店)','取号成功','A23号'),TARGET)['taken'])


class OffPeakPageTests(unittest.TestCase):
    def test_not_queueing_page_is_unavailable_without_ticket(self):
        labels=['八方来财自助重庆火锅(同顺街店)','餐厅当前暂未排队，可设置取号提醒','1-4','人','小桌','5-7','人','中桌','近期排队趋势','此桌型排队时提醒我']
        page=SimpleNamespace(elements=[dict(text=t,index=i,className='TextView',visible=True,bounds=f'10,{100+i*60},500,{150+i*60}') for i,t in enumerate(labels)],formatted_text='',screen_width=1220,screen_height=2712)
        ev=s.queue_evidence(page,{'restaurant':'八方来财自助重庆火锅(同顺街店)','partySize':4})
        self.assertFalse(ev['ready']); self.assertEqual(ev['status'],'unavailable'); self.assertEqual(ev['reasonCode'],'not_queueing')
        self.assertEqual(ev['tableType'],'小桌'); self.assertEqual(ev['peopleRange'],[1,4])
        with self.assertRaises(ValueError): s.ticket_button(page,{'restaurant':'八方来财自助重庆火锅(同顺街店)','partySize':4})
        with self.assertRaises(ValueError): s.check_queue_target(page.elements[-1],page,{'restaurant':'八方来财自助重庆火锅(同顺街店)','partySize':4})


class ClosedShopTests(unittest.TestCase):
    SHOP='黑山牛肉汤火锅（维家思西门店）'
    def page(self,*rows):
        cells=[(self.SHOP,'33,603,1187,680'),('4.4','50,691,98,735'),*rows,('50 元代金券','55,1639,292,1700'),(' 10:30-21:30','55,1708,246,1752')]
        return SimpleNamespace(elements=[dict(text=t,index=i,className='TextView',visible=True,bounds=b) for i,(t,b) in enumerate(cells)],
                               formatted_text='',screen_width=1220,screen_height=2712)

    def test_closed_header_answers_with_hours_and_no_queue_entry(self):
        ev=s.queue_evidence(self.page(('休息中','33,890,132,934'),('11:30-23:30','149,890,328,934'),('可预订','578,890,684,934')),{'restaurant':self.SHOP,'partySize':4})
        self.assertEqual((ev['status'],ev['reasonCode'],ev['businessStatus'],ev['hours'],ev['queueEntry']),('closed','shop_closed','休息中','11:30-23:30',False))
        self.assertFalse(ev['ready'])
        ev=s.queue_evidence(self.page(('休息中','33,890,132,934'),('11:30-14:00 17:00-22:00','149,890,500,934'),('排队','900,1200,1000,1250')),{'restaurant':self.SHOP,'partySize':4})
        self.assertEqual((ev['hours'],ev['queueEntry']),('11:30-14:00 17:00-22:00',True))

    def test_open_shop_without_queue_entry_is_an_answer(self):
        target={'restaurant':self.SHOP,'partySize':4}
        open_row=(('营业中','33,762,132,806'),('11:30-23:30','149,762,328,806'))
        ev=s.queue_evidence(self.page(*open_row,('买单','531,1075,609,1127'),('满50减10','614,1082,740,1121')),target)
        self.assertEqual((ev['status'],ev['reasonCode'],ev['businessStatus'],ev['hours']),('open','no_queue_entry','营业中','11:30-23:30'))
        self.assertFalse(ev['ready'])
        # A page that does offer a queue must be followed into the queue page, not answered here.
        ev=s.queue_evidence(self.page(*open_row,('排队','531,1075,609,1127')),target)
        self.assertNotIn(ev['status'],('open','closed'))
        self.assertNotIn('reasonCode',ev)

    def test_brand_only_target_answers_with_the_branch_on_the_page(self):
        open_row=(('营业中','33,762,132,806'),('11:30-23:30','149,762,328,806'))
        ev=s.queue_evidence(self.page(*open_row),{'restaurant':'黑山牛肉汤火锅','partySize':4})
        self.assertEqual((ev['status'],ev['shopName'],ev['restaurant']),('open',self.SHOP,'黑山牛肉汤火锅'))
        for other in ('黑山','牛肉汤火锅','黑山牛肉汤火锅（天河店）'):
            with self.subTest(target=other):
                self.assertNotIn(s.queue_evidence(self.page(*open_row),{'restaurant':other,'partySize':4})['status'],('open','closed'))

    def test_closed_needs_target_header_row_with_hours(self):
        target={'restaurant':self.SHOP,'partySize':4}
        for rows in ((('休息中','33,890,132,934'),),                                      # voucher hours are on another row
                     (('休息中','33,1500,132,1544'),('11:30-23:30','149,1500,328,1544')),  # too far below the name
                     (('休息中','33,890,132,934'),('11:30-23:30','149,890,328,934'),('已打烊','33,1300,150,1344'))):
            with self.subTest(rows=rows):
                self.assertNotEqual(s.queue_evidence(self.page(*rows),target)['status'],'closed')
        other={'restaurant':'黑山牛肉汤火锅（天河店）','partySize':4}
        self.assertNotEqual(s.queue_evidence(self.page(('休息中','33,890,132,934'),('11:30-23:30','149,890,328,934')),other)['status'],'closed')


if __name__=='__main__': unittest.main()


class PopupTests(unittest.TestCase):
    def test_upgrade_popup_can_be_dismissed_but_not_accepted(self):
        page=ui('新版本抢先体验','暂不升级','立即升级')
        s.check_queue_target(page.elements[1],page,TARGET)
        with self.assertRaises(ValueError): s.check_queue_target(page.elements[2],page,TARGET)


class HomeEntryTests(unittest.TestCase):
    def test_home_search_bar_opens_search_but_hint_search_button_does_not(self):
        addr=dict(text='阿里云云谷园区',resourceId='com.sankuai.meituan:id/address_twoLine_name',index=0,visible=True,bounds='92,193,407,251')
        bar=dict(text='com.sankuai.meituan:id/search_layout_area',resourceId='com.sankuai.meituan:id/search_layout_area',className='LinearLayout',clickable=True,index=1,visible=True,bounds='37,289,1183,403',guardLabel='海底捞火锅外送 搜索框，点击可搜索 搜索')
        go=dict(text='搜索',resourceId='com.sankuai.meituan:id/search_button',index=2,visible=True,clickable=True,bounds='1014,298,1174,393')
        page=SimpleNamespace(elements=[addr,bar,go],formatted_text='',screen_width=1220,screen_height=2712)
        s.check_queue_target(bar,page,TARGET)
        hint=dict(text='自助火锅',className='TextView',index=3,visible=True,bounds='88,298,276,393')
        page.elements.append(hint)
        s.check_queue_target(hint,page,TARGET)
        with self.assertRaises(ValueError): s.check_queue_target(go,page,TARGET)
        with self.assertRaises(ValueError): s.check_queue_target(bar,SimpleNamespace(elements=[bar],formatted_text='',screen_width=1220,screen_height=2712),TARGET)


class RotatingHintTests(unittest.TestCase):
    def test_home_search_bar_identity_survives_placeholder_rotation(self):
        from policy import assert_same_target
        a=dict(resourceId='com.sankuai.meituan:id/search_layout_area',text='x',guardLabel='火锅 搜索框',bounds='37,289,1183,403')
        assert_same_target(a,dict(a,guardLabel='重庆自助火锅 搜索框'))
        with self.assertRaises(ValueError): assert_same_target(a,dict(a,bounds='37,600,1183,700'))
        with self.assertRaises(ValueError): assert_same_target(dict(text='美食',bounds='1,1,2,2'),dict(text='外卖',bounds='1,1,2,2'))


class ResultCardTests(unittest.TestCase):
    def page(self, query):
        q=dict(text=query,resourceId='com.sankuai.meituan:id/default_text',index=0,visible=True,bounds='144,145,1034,247')
        f=dict(text='综合排序',resourceId='com.sankuai.meituan:id/filter_container',index=1,visible=True,bounds='429,391,666,469')
        first=dict(text='android.widget.Button',className='Button',clickable=True,index=2,visible=True,bounds='0,493,1220,1172',guardLabel='4.9 余杭区自助餐好评榜第1名')
        second=dict(text='android.widget.Button',className='Button',clickable=True,index=3,visible=True,bounds='0,1500,1220,2100',guardLabel='4.3 大渔铁板烧')
        return SimpleNamespace(elements=[q,f,first,second],formatted_text='',screen_width=1220,screen_height=2712)

    def test_first_card_for_exact_query_only(self):
        t={'restaurant':'八方来财自助重庆火锅(同顺街店)','partySize':4}
        page=self.page('八方来财自助重庆火锅(同顺街店)')
        s.check_queue_target(page.elements[2],page,t)
        with self.assertRaises(ValueError): s.check_queue_target(page.elements[3],page,t)
        other=self.page('火锅')
        with self.assertRaises(ValueError): s.check_queue_target(other.elements[2],other,t)
        thumb=dict(text='android.view.ViewGroup',className='ViewGroup',index=4,visible=True,bounds='30,529,258,757')
        deal=dict(text='android.view.ViewGroup',className='ViewGroup',index=5,visible=True,bounds='288,727,531,970')
        page.elements+= [thumb,deal]; other.elements+=[dict(thumb)]
        s.check_queue_target(thumb,page,t)
        with self.assertRaises(ValueError): s.check_queue_target(deal,page,t)
        with self.assertRaises(ValueError): s.check_queue_target(other.elements[-1],other,t)


class HistoryChipTests(unittest.TestCase):
    def test_exact_history_chip_only(self):
        t={'restaurant':'八方来财自助重庆火锅(同顺街店)','partySize':4}
        edit=dict(text='自助火锅店',className='EditText',editable=True,index=0,visible=True,bounds='72,284,917,363')
        good=dict(text='八方来财自助重庆火锅(同顺街店)点击 发起搜索',className='View',clickable=True,index=1,visible=True,bounds='36,483,579,573')
        short=dict(text='八方来财点击 发起搜索',className='View',clickable=True,index=2,visible=True,bounds='684,915,912,1005')
        page=SimpleNamespace(elements=[edit,good,short],formatted_text='',screen_width=1220,screen_height=2712)
        s.check_queue_target(good,page,t)
        with self.assertRaises(ValueError): s.check_queue_target(short,page,t)


class SuggestionRowTests(unittest.TestCase):
    def test_direct_shop_row(self):
        t={'restaurant':'八方来财自助重庆火锅(同顺街店)','partySize':4}
        edit=dict(text='八方来财自助重庆火锅(同顺街店)',className='EditText',editable=True,index=0,visible=True,bounds='72,284,917,363')
        kids=lambda name:[dict(text=name,resourceId='com.sankuai.meituan:id/title',visible=True,bounds='120,402,734,458'),dict(text='浏览过',visible=True,bounds='752,407,860,452'),dict(text='3.2km',visible=True,bounds='1083,406,1184,454')]
        good=dict(text='android.widget.LinearLayout',className='LinearLayout',clickable=True,index=1,visible=True,bounds='0,369,1220,491',children=kids('八方来财自助重庆火锅(同顺街店)'))
        other=dict(good,index=2,children=kids('八方来财自助重庆火锅(万象城店)'))
        promo=dict(good,index=3,children=kids('八方来财自助重庆火锅(同顺街店)')+[dict(text='立即抢购',visible=True,bounds='900,402,1000,458')])
        page=lambda row: SimpleNamespace(elements=[edit,row],formatted_text='',screen_width=1220,screen_height=2712)
        s.check_queue_target(good,page(good),t)
        for bad in (other,promo):
            with self.assertRaises(ValueError): s.check_queue_target(bad,page(bad),t)
