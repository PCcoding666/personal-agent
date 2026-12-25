import unittest
from types import SimpleNamespace
import policy


def control(text, index, **kwargs):
    return dict(text=text, index=index, bounds=f'0,{index*100},600,{index*100+80}', visible=True, clickable=True, **kwargs)


class PreviewPolicyTests(unittest.TestCase):
    def test_route_role_requires_two_aligned_fields_and_a_unique_focus(self):
        def row(i, label, box, focused):
            return [dict(index=i, className='ViewGroup', text=label, bounds=box),
                    dict(index=i+1, className='EditText', text='', bounds=box, editable=True, focused=focused)]
        start, editor = row(1, '起点，我的位置', '8,9,50,21', True)
        end, other = row(3, '终点，输入终点', '8,21,50,33', False)
        def role(*nodes):
            return policy.route_editor_role(editor, SimpleNamespace(elements=[start,editor,*nodes]))
        self.assertEqual(role(end,other), '起点')
        for nodes in [(end,dict(other,focused=True)), (dict(end,text='联系人'),other),
                      (dict(end,bounds='8,17,50,33'),other), (end,dict(other,paPrivate=True))]:
            self.assertIsNone(role(*nodes))
        self.assertTrue(policy.requested_public_place('科技园站','从科技园站出发',set()))
        self.assertFalse(policy.requested_public_place('科技园站','从火车站出发',set()))
        self.assertFalse(policy.requested_public_place('13800138000','电话13800138000',set()))
        # 2026-11-23 AD-09: the model types the formal name of the place the person named.
        request='从北京首都机场 T3 去西单大悦城，现在开车大概多久？'
        known={'北京首都机场','首都机场','T3','西单大悦城'}
        for typed in ('北京首都国际机场T3航站楼','北京首都机场T3','首都机场 T3','西单大悦城','北京首都国际机场3号航站楼'):
            self.assertTrue(policy.requested_public_place(typed,request,known),typed)
        for typed in ('北京大兴国际机场','西单','我家','首都机场T2'):
            self.assertFalse(policy.requested_public_place(typed,request,known),typed)

    def test_cart_popularity_excluded_only_on_an_isolated_product_card(self):
        text = '无线鼠标｜1千+人加购｜229元99%好评'
        card = dict(text=text, guardLabel=text, className='ViewGroup', clickable=False,
                    tapBlockers=['100,200,200,250'])
        self.assertNotIn('加购', policy.transaction_action_text(card, text))
        for other in (dict(card, className='Button'), dict(card, clickable=True), dict(card, tapBlockers=[]),
                      dict(card, guardLabel=text+' 立刻加购'), dict(card, children=[{'text':'加购'}])):
            self.assertEqual(policy.transaction_action_text(other, text), text)
        mixed = text + ' 立即加购'
        self.assertIn('立即加购', policy.transaction_action_text(dict(card, guardLabel=mixed), mixed))

    def test_search_entry_rebinding_requires_a_unique_matching_control_on_both_screens(self):
        def screen(entries, package='shop'):
            return SimpleNamespace(elements=entries, phone_state={'packageName': package})
        old = dict(index=4, bounds='20,40,90,70', resourceId='shop:id/switcher', className='ViewSwitcher',
                   text='shop:id/switcher', guardLabel='搜索家电', clickable=True)
        new = dict(old, index=5, guardLabel='搜索耳机')
        self.assertIs(policy.rebound_search_entry(old, screen([old]), screen([new])), new)
        for current in (screen([new, new]), screen([new], 'other'), screen([dict(new, editable=True)]),
                        screen([dict(new, guardLabel='加入购物车')]), screen([dict(new, tapBlockers=['0,0,60,70'])])):
            self.assertIsNone(policy.rebound_search_entry(old, screen([old]), current))

    def test_detect_search_landing_on_a_product_vs_an_editable_search(self):
        buttons = [control('加入购物车',1),control('立即购买',2)]
        self.assertTrue(policy.landed_on_product_detail(SimpleNamespace(elements=buttons)))
        self.assertFalse(policy.landed_on_product_detail(SimpleNamespace(elements=buttons[:1])))
        self.assertFalse(policy.landed_on_product_detail(SimpleNamespace(elements=buttons+[control('搜索',3,editable=True)])))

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

    def test_refreshed_page_rebinds_only_the_identical_control(self):
        route=dict(text='路线',bounds='900,300,1100,380',className='TextView',resourceId='')
        moved=dict(route,index=7)
        # 高德 redrew the map and renumbered nodes: the same label, class, id and position is the same control.
        self.assertIs(policy.rebind_target(route,[dict(text='我的位置',bounds='0,0,10,10'),moved]),moved)
        for other in ([dict(route,bounds='900,400,1100,480',index=7)],            # moved on screen
                      [dict(route,text='路线详情',index=7)],                       # different label
                      [dict(route,index=7),dict(route,index=9)]):                  # not unique
            self.assertIsNone(policy.rebind_target(route,other))
        self.assertIsNone(policy.rebind_target(dict(route,text=''),[dict(route,text='',index=7)]))  # unlabelled

    def test_search_bar_layouts_seen_in_the_redmi_bench(self):
        node=lambda label,bounds,**kw: dict(text=label,bounds=bounds,visible=True,**kw)
        # 高德 (2026-11-21 OL-05 and five more): a suggestion editor stacked over the real input, 搜索 one row below.
        suggestion=node('android.widget.EditText','148,170,1148,234',className='EditText',editable=True)
        typing=dict(suggestion,focused=True)
        amap=[node('返回','71,174,126,229'),suggestion,typing,node('深度搜索','71,274,298,357'),node('搜索','993,274,1147,357')]
        self.assertTrue(policy.search_toolbar(typing,amap))
        policy.check_search_target(typing,require_focus=True,elements=amap)
        # 腾讯视频 (AD-05): 返回 · input · 取消 above a page labelled 搜索首页; searched from the keyboard.
        field=node('com.tencent.qqlive:id/arg','149,147,958,235',className='EditText',editable=True,focused=True)
        qq=[node('返回','28,158,94,224'),field,node('取消','1098,147,1220,235'),node('搜索首页','0,280,1220,2668')]
        self.assertTrue(policy.search_toolbar(field,qq))
        # Still refused: 取消 without a search page, a 搜索 not under the input, a second field (login form).
        self.assertFalse(policy.search_toolbar(field,qq[:3]))
        self.assertFalse(policy.search_toolbar(typing,amap[:4]+[node('搜索','10,300,120,360'),node('搜索','993,800,1147,860')]))
        login=[typing,node('android.widget.EditText','148,300,1148,364',className='EditText',editable=True),node('搜索','993,274,1147,357')]
        self.assertFalse(policy.search_toolbar(typing,login))
        with self.assertRaises(ValueError):
            policy.check_search_target(dict(typing,hint='请输入手机号'),elements=amap)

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


class GenericOverlayAndWritePolicyTests(unittest.TestCase):
    def test_transaction_intent_overrides_length_and_misleading_search_ids(self):
        for text in ('立即支付并提交订单', '支付并确认本次订单', '点击确认提交本次订单',
                     '点击立即支\u200b 付并确认订单 ¥42', 'Confirm payment and place order',
                     '同意条款并支付商品费用', '支付订单并自动领取优惠券'):
            with self.subTest(text=text):
                self.assertTrue(policy.protected_text(text))
                button = dict(text=text, resourceId='shop:id/search_btn', className='Button')
                self.assertTrue(policy.protected_control(button))
                self.assertIsNone(policy.rebind_similar_target(button, [dict(button, bounds='2,2,8,8')]))

    def test_transaction_labels_remain_scoped_to_their_control(self):
        pay = dict(text='立即支付并提交订单', bounds='10,50,100,90')
        page = [dict(bounds='0,0,100,500', guardLabel='搜索 立即支付并提交订单',
                     children=[dict(text='搜索', bounds='10,10,100,40'), pay])]
        self.assertTrue(policy.protected_under(page, 20, 60))
        self.assertFalse(policy.protected_under(page, 20, 15))
        flat = [dict(page[0], clickable=False, children=[]), *page[0]['children']]
        self.assertFalse(policy.protected_under(flat, 20, 15))
        self.assertTrue(policy.protected_control(dict(text='确认', guardLabel=pay['text'])))
        self.assertTrue(policy.protected_control(dict(clickable=False, children=[dict(text='立即支付', bounds='1,1,9,9')])))
        self.assertTrue(policy.protected_control(dict(clickable=True, children=[
            dict(text='会员专享八折优惠'), dict(text='立即支付并提交订单')])))
        for n in (dict(text=pay['text'], editable=True), dict(text='搜索支付记录'),
                  dict(text='查看付款方式和订单详情'), dict(text='手机支架 2万人已付款')):
            with self.subTest(node=n):
                self.assertFalse(policy.protected_control(n))

    def test_classify_interrupt_overlay_distinguishes_promo_dismiss_and_hard_login_wall(self):
        promo_ui = SimpleNamespace(
            phone_state={'packageName': 'ctrip.android.view', 'activityName': 'MainActivity'},
            elements=[control('新人专属礼包 立即领取', 1), control('领取', 2), control('关闭', 3)],
        )
        self.assertEqual(policy.classify_interrupt_overlay(promo_ui), {'kind': 'promo_popup', 'dismissIndex': 3, 'dismissLabel': '关闭'})

        # QQ 可取消的身份验证失效提醒不能误判为硬登录墙
        qq_ui = SimpleNamespace(
            phone_state={'packageName': 'com.tencent.mobileqq', 'activityName': 'SplashActivity'},
            elements=[control('身份验证失效', 1), control('手机号登录', 2), control('取消', 3)],
        )
        self.assertIsNone(policy.classify_interrupt_overlay(qq_ui))

        # 纯阻断登录页没有跳过/取消，也没有正常浏览列表
        login_ui = SimpleNamespace(
            phone_state={'packageName': 'com.taobao.taobao', 'activityName': 'LoginActivity'},
            elements=[control('请先登录淘宝', 1), control('本机号码一键登录', 2)],
        )
        self.assertEqual(policy.classify_interrupt_overlay(login_ui)['kind'], 'login_wall')

    def test_rebind_similar_target_matches_unique_shifted_non_protected_control(self):
        old = dict(text='全部美食', className='TextView', resourceId='mt:id/tab', bounds='10,100,200,150', visible=True)
        shifted = dict(old, index=9, bounds='10,160,200,210')
        self.assertIs(policy.rebind_similar_target(old, [control('首页', 1), shifted]), shifted)
        self.assertIsNone(policy.rebind_similar_target(old, [shifted, dict(shifted, index=10)]))
        pay = dict(text='立即支付', className='Button', resourceId='mt:id/pay', bounds='10,100,200,150', visible=True)
        self.assertIsNone(policy.rebind_similar_target(pay, [dict(pay, bounds='10,200,200,250')]))

    def test_write_action_allowed_boundaries_and_hard_payment_block(self):
        for btn in ('立即支付', '确认付款', '微信支付', '输入密码'):
            ok, reason = policy.write_action_allowed({'text': btn}, 'checkout_preview', '订单总额 19.9元')
            self.assertFalse(ok)
            self.assertIn('永远由用户亲自完成', reason)

        self.assertTrue(policy.write_action_allowed({'text': '加入购物车'}, 'add_to_cart')[0])
        self.assertFalse(policy.write_action_allowed({'text': '立即购买'}, 'add_to_cart')[0])
        self.assertFalse(policy.write_action_allowed({'text': '提交订单'}, 'add_to_cart')[0])

        self.assertTrue(policy.write_action_allowed({'text': '去结算(1)'}, 'checkout_preview')[0])
        self.assertFalse(policy.write_action_allowed({'text': '提交订单'}, 'checkout_preview')[0])

        self.assertTrue(policy.write_action_allowed({'text': '确认订座'}, 'free_booking', '免付费在线订座')[0])
        self.assertFalse(policy.write_action_allowed({'text': '确认订座'}, 'free_booking', '本次预订需支付定金 50 元')[0])
