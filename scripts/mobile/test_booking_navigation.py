import unittest
from types import SimpleNamespace
import scenarios


def form():
    nodes=[]
    def add(text,bounds,**kw):
        n=dict(index=len(nodes)+1,text=text,bounds=bounds,visible=True,enabled=True,**kw);nodes.append(n);return n
    add('陶陶居（深圳湾万象城店）','100,200,900,250')
    add('你好，想订什么时候，几位？','60,300,800,350')
    for y,labels in [(400,['11.18 明天','11.19 周四']),(600,['16:45','17:00']),(800,['5人','6人'])]:
        add('android.widget.HorizontalScrollView',f'60,{y},1140,{y+140}',className='HorizontalScrollView')
        for i,label in enumerate(labels):add(label,f'{60+i*250},{y},{290+i*250},{y+140}',clickable=True,guardLabel=label)
    add('5-30人可订','60,960,300,1000')
    add('11月18日 明天 17:00','60,2200,700,2260')
    add('5人','780,2200,900,2260')
    add('下一步，填写预订信息','60,2400,1140,2520',clickable=True)
    return SimpleNamespace(elements=nodes,formatted_text='陶陶居 你好，想订什么时候，几位？ 预订 下一步，填写预订信息',screen_width=1220,screen_height=2712)

TARGET={'restaurantQuery':'陶陶居 万象城','date':'2026-11-18','partySize':5,'time':'17:00'}

class BookingNavigationTests(unittest.TestCase):
    def test_submission_explanation_is_not_the_form_boundary(self):
        page=form()
        page.elements.insert(-3,dict(text='本页面为美团预订选座服务，选择心仪的座位后即可提交预订。',bounds='22,2061,1198,2121',visible=True))
        self.assertTrue(scenarios.booking_evidence(page,TARGET)['ready'])

    def test_horizontal_scroll_inside_target_time_row_is_read_only(self):
        check=getattr(scenarios,'check_booking_swipe',None);self.assertIsNotNone(check)
        self.assertEqual(check(form(),TARGET,[950,670],[200,670]),'time')
        for a,b in [([950,670],[200,870]),([950,2400],[200,2400]),([50,670],[200,670])]:
            with self.assertRaises(ValueError):check(form(),TARGET,a,b)
        with self.assertRaises(ValueError):check(form(),dict(TARGET,restaurantQuery='其他店'),[950,670],[200,670])

    def test_only_scoped_choices_can_be_clicked_not_submit_or_contact(self):
        check=getattr(scenarios,'check_booking_choice',None);self.assertIsNotNone(check)
        page=form();time=next(n for n in page.elements if n['text']=='17:00')
        self.assertEqual(check(time,page,TARGET),'time')
        with self.assertRaises(ValueError):check(page.elements[-1],page,TARGET)
        with self.assertRaises(ValueError):check(dict(time,enabled=False),page,TARGET)
        with self.assertRaises(ValueError):check(dict(time,guardLabel='17:00 不可订'),page,TARGET)

    def test_ready_requires_selected_requested_date_time_and_party_together(self):
        page=form();fields=scenarios.booking_evidence(page,TARGET)
        self.assertTrue(fields['ready']);self.assertEqual(fields['selectedDate'],'2026-11-18')
        summary=scenarios.booking_summary(fields,TARGET);self.assertIn('17:00',summary);self.assertIn('5人',summary);self.assertIn('2026-11-18',summary)
        page.elements[-3]['text']='11月19日 周四 17:00'
        self.assertFalse(scenarios.booking_evidence(page,TARGET)['ready'])
        page.elements[-3]['text']='11月18日 明天 16:45'
        self.assertFalse(scenarios.booking_evidence(page,TARGET)['ready'])
        page.elements[-3]['text']='11月18日 明天 17:00';page.elements[-2]['text']='6人'
        self.assertFalse(scenarios.booking_evidence(page,TARGET)['ready'])


class BookingNextStepTests(unittest.TestCase):
    def page(self,times,selected='11月18日 明天 10:30',party='5人'):
        page=form()
        row=[n for n in page.elements if n.get('clickable') and n['text'] in ('16:45','17:00')]
        for n,label in zip(row,times):n['text']=n['guardLabel']=label
        page.elements[-3]['text']=selected;page.elements[-2]['text']=party
        return page

    def test_ready_form_needs_no_more_steps(self):
        self.assertIsNone(scenarios.booking_next_step(form(),TARGET))

    def test_visible_target_time_must_be_clicked(self):
        hint=scenarios.booking_next_step(self.page(['16:45','17:00']),TARGET)
        self.assertIn('17:00',hint);self.assertIn('直接点击',hint)

    def test_earlier_target_points_left_to_right(self):
        # Real 2026-11-17 run: row showed 18:30–19:30, summary 10:30, target 17:00.
        hint=scenarios.booking_next_step(self.page(['18:30','18:45']),TARGET)
        self.assertIn('从左向右',hint);self.assertIn('18:30–18:45',hint)

    def test_later_target_points_right_to_left(self):
        hint=scenarios.booking_next_step(self.page(['15:00','15:15']),TARGET)
        self.assertIn('从右向左',hint)

    def test_gap_inside_visible_range_is_reported_not_searched(self):
        self.assertIsNone(scenarios.booking_next_step(self.page(['16:45','17:15']),TARGET))

    def test_wrong_date_is_fixed_first(self):
        hint=scenarios.booking_next_step(self.page(['16:45','17:00'],selected='11月19日 周四 17:00'),TARGET)
        self.assertIn('日期',hint);self.assertIn('11.18',hint);self.assertIn('直接点击',hint)

    def test_wrong_party_size(self):
        hint=scenarios.booking_next_step(self.page(['16:45','17:00'],selected='11月18日 明天 17:00',party='6人'),TARGET)
        self.assertIn('5人',hint);self.assertIn('直接点击',hint)

    def test_unrelated_page_never_blocks_completion(self):
        self.assertIsNone(scenarios.booking_next_step(form(),dict(TARGET,restaurantQuery='其他店')))
