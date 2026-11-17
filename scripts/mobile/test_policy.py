import unittest
import policy


def control(text, index, **kwargs):
    return dict(text=text, index=index, bounds=f'0,{index*100},600,{index*100+80}', visible=True, clickable=True, **kwargs)


class PreviewPolicyTests(unittest.TestCase):
    def test_navigation_allowed_but_final_action_blocked(self):
        policy.check_target({'text': '在线订座'}, '餐厅详情 在线订座')
        for label in ['提交预订', '立即支付', '联系商家', '拨打电话', '确认订座', '立即订座', '立即订位', '立即预约', '买单', '买券', '抢购', '电话', '加入购物车', '结算', '确定', '确认', '完成', '下一步']:
            with self.subTest(label=label), self.assertRaises(ValueError):
                policy.check_target({'text': label}, '订位 人数 2人')

    def test_unlabelled_or_hidden_target_is_blocked(self):
        for target in [{'text':'android.widget.TextView','labelKnown':False}, {}, {'text':'搜索','visible':False}, {'text':'搜索','hidden':True}]:
            with self.assertRaises(ValueError): policy.check_target(target, '首页')

    def test_parent_cannot_hide_submit_child(self):
        with self.assertRaises(ValueError):
            policy.check_target({'text':'操作','children':[{'text':'提交预订'}]}, '详情')

    def test_form_requires_three_distinct_visible_controls(self):
        text='用餐日期 11月18日 用餐时间 18:00 就餐人数 2人 订位 联系人 提交预订'
        self.assertFalse(policy.preview_form(text))
        fields=[control('用餐日期 11月18日',1), control('用餐时间 18:00',2), control('就餐人数 2人',3)]
        self.assertTrue(policy.preview_form(text, fields))
        for bad in [[], [control(text,1)], [dict(n,clickable=False) for n in fields], [dict(n,visible=False) for n in fields]]:
            self.assertFalse(policy.preview_form(text,bad))
        self.assertFalse(policy.preview_form('搜索历史 '+text,fields))

    def test_typing_requires_search_editable_and_focus_when_requested(self):
        check=getattr(policy,'check_search_target',None)
        self.assertIsNotNone(check)
        field=control('搜索餐厅',1,className='android.widget.EditText',focused=True)
        check(field, require_focus=True)
        for bad in [control('搜索',1), control('手机号',1,className='android.widget.EditText'), dict(field,focused=False)]:
            with self.assertRaises(ValueError): check(bad,require_focus=True)

    def test_page_change_prevents_stale_click(self):
        before={'text':'搜索','bounds':'1,2,3,4'}
        policy.assert_same_target(before,dict(before))
        with self.assertRaises(ValueError): policy.assert_same_target(before,{'text':'支付','bounds':'1,2,3,4'})
        with self.assertRaises(ValueError): policy.assert_same_target(before,None)

    def test_hint_only_field_requires_unique_aligned_search_toolbar(self):
        field=control('肯德基',1,className='EditText',focused=True,hint='肯德基')
        button=control('搜索',2)
        field['bounds']='156,168,1019,228';button['bounds']='1055,156,1139,240'
        policy.check_search_target(field,require_focus=True,elements=[field,button])
        for other in [dict(button,bounds='1000,1400,1150,1500'),dict(button,text='查找联系人')]:
            with self.assertRaises(ValueError): policy.check_search_target(field,elements=[field,other])
        with self.assertRaises(ValueError): policy.check_search_target(field,elements=[field,button,control('地址',3,className='EditText')])

    def test_booking_choice_rows_are_structural_form_evidence(self):
        text='你好，想订什么时候，几位？ 预订说明 下一步，填写预订信息'
        fields=[control('ViewGroup',i,guardLabel=label) for i,label in enumerate(['11.16 今天','11.17 明天','18:30','19:00','2 人','3 人'],1)]
        for n,coords in zip(fields,['60,693,294,837','294,693,528,837','60,891,294,1035','294,891,528,1035','60,1089,294,1233','294,1089,528,1233']): n['bounds']=coords
        self.assertTrue(policy.preview_form(text,fields))
        self.assertFalse(policy.preview_form('搜索历史 '+text,fields))
        self.assertFalse(policy.preview_form(text,[dict(n,clickable=False) for n in fields]))
        self.assertFalse(policy.preview_form(text,fields[:-2]))
        fields[-1]['bounds']='294,891,528,1035'
        self.assertFalse(policy.preview_form(text,fields))

class ReadOnlyTransactionTests(unittest.TestCase):
    def test_every_booking_app_blocks_queue_writes_and_cancellations(self):
        from policy import check_target
        for label in ['取号','排队取号','立即排号','取消排队','取消预订','取消订单']:
            with self.subTest(label=label),self.assertRaises(ValueError):check_target({'text':label,'visible':True},'大众点评')
