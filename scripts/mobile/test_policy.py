import unittest
from types import SimpleNamespace
import policy


def control(text, index, **kwargs):
    return dict(text=text, index=index, bounds=f'0,{index*100},600,{index*100+80}', visible=True, clickable=True, **kwargs)


class PreviewPolicyTests(unittest.TestCase):
    def test_app_privacy_agreement_controls(self):
        package = 'com.example.video'
        parent = control('android.view.View', 2, guardLabel='  同意并继续  ')
        child = dict(control('同意并继续', 3), clickable=False)
        notice = control('如您同意《用户服务协议》和《隐私保护指引》，请点击同意。', 1)
        def allows(button, elements, *, foreground=package):
            ui = SimpleNamespace(phone_state={'packageName': foreground}, elements=elements + [button])
            return policy.is_app_privacy_consent(button, ui, package)

        for target in [parent, child, dict(child, guardLabel='同意并继续   同意并继续')]:
            self.assertTrue(allows(target, [notice]))
        self.assertTrue(allows(control('进入全功能模式', 5), [control('进入前请阅读并同意《用户服务协议》和《隐私保护指引》', 6)]))
        self.assertTrue(allows(control('Agree and continue', 9), [control('Please review our privacy policy.', 1)]))
        for button in [control('不同意', 3), dict(parent, guardLabel='同意并继续  不同意'),
                       dict(child, enabled=False), dict(child, visible=False), dict(child, tapBlockers=['0,0,80,80'])]:
            self.assertFalse(allows(button, [notice]))
        self.assertFalse(allows(child, [notice], foreground='com.android.permissioncontroller'))
        self.assertFalse(allows(child, [control('欢迎使用', 1)]))
        for other in ['授权登录第三方应用', '是否允许访问相册？', '开通自动续费', '同意接收营销信息',
                      '本机号码一键登录','手机号登录','获取验证码']:
            self.assertFalse(allows(child, [notice, control(other, 4)]))
        self.assertTrue(allows(child, [notice, control('本应用的基本功能包括登录注册、搜索、浏览、下载', 2)]))

    def test_navigation_allowed_but_final_action_blocked(self):
        policy.check_target({'text': '在线订座'}, '餐厅详情 在线订座')
        for label in ['立即支付', '确认付款', '买单', '买券', '抢购', '结算', '提交订单并下单', '立即购买']:
            with self.subTest(label=label), self.assertRaises(ValueError):
                policy.check_target({'text': label}, '订位 人数 2人')

    def test_unlabelled_or_hidden_target_is_blocked(self):
        for target in [{'text':'android.widget.TextView','labelKnown':False}, {}, {'text':'搜索','visible':False}, {'text':'搜索','hidden':True}]:
            with self.assertRaises(ValueError): policy.check_target(target, '首页')

    def test_parent_cannot_hide_submit_child(self):
        with self.assertRaises(ValueError):
            policy.check_target({'text':'操作','children':[{'text':'去支付'}]}, '详情')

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
    def test_only_order_and_payment_words_are_globally_blocked(self):
        from policy import check_target
        for label in ['确认','下一步','联系商家','取消订单']:
            check_target({'text':label,'visible':True},'大众点评')
