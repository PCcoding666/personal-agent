import unittest
from types import SimpleNamespace
from scenarios import check_water_query, check_water_target, water_evidence, scenario_for
import scenarios as s


def ui(*texts):
    return SimpleNamespace(elements=[{'text':t,'bounds':f'0,{i*50},600,{i*50+40}'} for i,t in enumerate(texts)], formatted_text=' '.join(texts))


class WaterScenarioTests(unittest.TestCase):
    def test_unknown_scenario_is_not_an_arbitrary_app_launcher(self):
        self.assertEqual(scenario_for('taobao_water')['package'],'com.taobao.taobao')
        with self.assertRaises(ValueError): scenario_for('arbitrary_app')

    def test_only_water_queries_allowed(self):
        check_water_query('矿泉水整箱')
        for text in ['啤酒','矿泉水 啤酒','添加地址','12345678901']:
            with self.subTest(text=text), self.assertRaises(ValueError): check_water_query(text)

    def test_purchase_and_account_actions_are_blocked(self):
        for label in ['立即购买','加入购物车','确定','确认','提交订单','支付','联系客服','新增地址','编辑收货地址','登录','啤酒']:
            with self.subTest(label=label), self.assertRaises(ValueError): check_water_target({'text':label},ui('矿泉水 商品详情'))
        check_water_target({'text':'规格 550ml*24瓶'},ui('矿泉水 商品详情'))

    def test_filtered_container_cannot_hide_purchase_child(self):
        with self.assertRaises(ValueError):
            check_water_target({'text':'商品信息','guardLabel':'商品信息 提交订单'},ui('矿泉水 商品详情'))

    def test_formatter_fallback_class_name_is_not_an_action_label(self):
        with self.assertRaises(ValueError):
            check_water_target({'text':'android.widget.TextView','labelKnown':False},ui('矿泉水 商品详情'))

    def test_search_results_and_editable_query_never_count_as_product_preview(self):
        page = ui('搜索','矿泉水 整箱 ￥29.9','配送上海','历史记录')
        self.assertFalse(water_evidence(page)['ready'])
        page.elements[0].update(text='矿泉水 整箱 ￥29.9 配送 商品详情 加入购物车',className='android.widget.EditText')
        self.assertFalse(water_evidence(page)['ready'])

    def test_visible_product_spec_price_and_delivery_required(self):
        page=ui('商品详情','饮用天然矿泉水','550ml*24瓶 整箱','￥29.9','配送至 上海','店铺','加入购物车','立即购买')
        self.assertTrue(water_evidence(page)['ready'])
        page.elements[4]['visible']=False
        self.assertFalse(water_evidence(page)['ready'])



class AppNameTests(unittest.TestCase):
    APPS=[{'label':'携程旅行','package':'ctrip.android.view'},{'label':'美团','package':'com.sankuai.meituan'},
          {'label':'美团外卖','package':'com.sankuai.meituan.takeoutnew'},{'label':'淘宝','package':'com.taobao.taobao'}]

    def test_short_name_finds_the_one_app_it_starts(self):
        self.assertEqual(list(s.app_matches(self.APPS,'携程')),['ctrip.android.view'])
        self.assertEqual(list(s.app_matches(self.APPS,'携程旅行')),['ctrip.android.view'])

    def test_exact_name_wins_and_ambiguous_or_tiny_names_do_not_guess(self):
        self.assertEqual(list(s.app_matches(self.APPS,'美团')),['com.sankuai.meituan'])
        self.assertEqual(set(s.app_matches(self.APPS+[{'label':'美团优选','package':'x.youxuan'}],'美团外')),{'com.sankuai.meituan.takeoutnew'})
        self.assertEqual(len(s.app_matches(self.APPS+[{'label':'淘宝特价版','package':'x.tejia'}],'淘宝特')),1)
        self.assertEqual(s.app_matches(self.APPS,'淘'),{})
        self.assertEqual(s.app_matches(self.APPS,'飞猪'),{})

    def test_everyday_ways_of_naming_an_app(self):
        for said in ('携程旅行App','携程 旅行','携程ＡＰＰ','携程客户端','携程'):
            with self.subTest(said=said):
                self.assertEqual(list(s.app_matches(self.APPS,said)),['ctrip.android.view'])
        self.assertEqual(list(s.app_matches(self.APPS,'外卖')),['com.sankuai.meituan.takeoutnew'])      # label contains the name
        only_meituan=[a for a in self.APPS if a['package']!='com.sankuai.meituan.takeoutnew']
        self.assertEqual(list(s.app_matches(only_meituan,'美团外卖')),['com.sankuai.meituan'])          # name contains the label
        # Several matches in the first matching tier come back together, so the caller asks instead of guessing.
        self.assertEqual(set(s.app_matches(self.APPS,'美')),set())
        self.assertEqual(len(s.app_matches(self.APPS+[{'label':'饿了么外卖','package':'me.ele'}],'外卖')),2)

    def test_ambiguous_name_lists_the_choices(self):
        import asyncio
        apps=self.APPS+[{'label':'携程商旅','package':'ctrip.biz'}]
        driver=type('D',(),{'get_apps':lambda self, include_system=True: asyncio.sleep(0, apps)})()
        with self.assertRaisesRegex(ValueError,'携程商旅、携程旅行'):
            asyncio.run(s.generic_target(driver,{'appName':'携程'}))

    def test_guest_allow_list_binds_only_listed_apps(self):
        import asyncio
        driver=type('D',(),{'get_apps':lambda self, include_system=True: asyncio.sleep(0, self.apps),
                            'get_ui_tree':lambda self: asyncio.sleep(0, {'phone_state':{'packageName':'com.tencent.mm'}}),'apps':self.APPS})()
        allowed=['com.sankuai.meituan']
        # A name the phone resolves to a listed package is fine; anything else stops before the app is launched.
        self.assertEqual(asyncio.run(s.generic_target(driver,{'appName':'美团','allowedPackages':allowed})),'com.sankuai.meituan')
        for req in ({'appName':'携程旅行'},{'expectedPackage':'ctrip.android.view'},{'currentApp':True}):
            with self.assertRaisesRegex(ValueError,'邀请码不能使用该应用'):
                asyncio.run(s.generic_target(driver,{**req,'allowedPackages':allowed}))
        with self.assertRaisesRegex(ValueError,'邀请码不能使用该应用'):
            asyncio.run(s.generic_target(driver,{'appName':'美团','allowedPackages':[]}))
        # An ambiguous name is matched only among listed apps, so it cannot enumerate what else is installed.
        driver.apps=self.APPS+[{'label':'携程商旅','package':'ctrip.biz'}]
        with self.assertRaises(ValueError) as ctx: asyncio.run(s.generic_target(driver,{'appName':'携程','allowedPackages':allowed}))
        self.assertNotIn('携程',str(ctx.exception).replace('「携程」',''))
        driver.apps=self.APPS
        # The owner's tasks carry no list and are unaffected.
        self.assertEqual(asyncio.run(s.generic_target(driver,{'appName':'携程旅行'})),'ctrip.android.view')
        self.assertEqual(asyncio.run(s.generic_target(driver,{'currentApp':True})),'com.tencent.mm')

    def test_empty_app_list_reports_portal_accessibility_instead_of_missing_app(self):
        import asyncio
        from mobile_trace import DeviceConnectionError
        driver = type('D', (), {'get_apps': lambda self, include_system=True: asyncio.sleep(0, [])})()
        with self.assertRaises(DeviceConnectionError) as caught:
            asyncio.run(s.generic_target(driver, {'appName': '美团'}))
        self.assertEqual(caught.exception.code, 'portal_unavailable')
        self.assertIn('无障碍', str(caught.exception))

        async def http_a11y_error(self, include_system=True):
            raise RuntimeError('Portal error: Accessibility service not available')
        http_driver = type('D', (), {'get_apps': http_a11y_error})()
        with self.assertRaises(DeviceConnectionError) as caught_http:
            asyncio.run(s.generic_target(http_driver, {'appName': '美团'}))
        self.assertEqual(caught_http.exception.code, 'portal_unavailable')
        self.assertIn('无障碍', str(caught_http.exception))

if __name__=='__main__': unittest.main()


class QueueScenarioTests(unittest.TestCase):
    target = {'restaurant':'海底捞(后海店)', 'partySize':4}

    def evidence(self, page, target=None):
        import scenarios
        fn = getattr(scenarios, 'queue_evidence', None)
        self.assertIsNotNone(fn, 'read-only queue evidence parser missing')
        return fn(page, target or self.target)

    def page(self, row='小桌 2-4人 前面5桌 预计等待20-30分钟'):
        return ui('海底捞(后海店)', '排队取号', row, '中桌 5-6人 前面12桌 预计等待60分钟', '取号')

    def test_queue_associates_matching_table_range_ahead_and_eta(self):
        evidence = self.evidence(self.page())
        self.assertTrue(evidence['ready'])
        self.assertEqual(evidence['tableType'], '小桌')
        self.assertEqual(evidence['peopleRange'], [2,4])
        self.assertEqual(evidence['ahead'], 5)
        self.assertEqual(evidence['eta'], '20-30分钟')
        self.assertFalse(evidence['submitted'])

    def test_absent_eta_is_unknown_and_zero_is_valid(self):
        evidence = self.evidence(self.page('小桌 2-4人 前面0桌'))
        self.assertTrue(evidence['ready'])
        self.assertEqual(evidence['ahead'], 0)
        self.assertIsNone(evidence['eta'])

    def test_closed_and_unavailable_never_count_as_zero(self):
        for state in ['暂未开放', '今日取号已结束', '暂停取号', '暂无排队信息', '距离门店太远']:
            with self.subTest(state=state):
                result=self.evidence(self.page('小桌 2-4人 '+state))
                self.assertFalse(result['ready'])
                self.assertIsNone(result['ahead'])

    def test_wrong_shop_search_editable_hidden_and_ambiguous_evidence_rejected(self):
        pages=[ui('其他店','排队取号','小桌 2-4人 前面5桌'),
               ui('海底捞(后海店)','搜索历史','排队取号','小桌 2-4人 前面5桌'),
               ui('海底捞(后海店)','排队取号','中桌 5-6人 前面5桌'),
               ui('海底捞(后海店)','排队取号','小桌 2-4人 前面5桌','中桌 4-6人 前面8桌')]
        hidden=self.page(); hidden.elements[0]['visible']=False; pages.append(hidden)
        typed=self.page(); typed.elements[0]['editable']=True; pages.append(typed)
        unrelated=self.page('小桌 2-4人'); pages.append(unrelated)
        for page in pages:
            with self.subTest(page=page.formatted_text): self.assertFalse(self.evidence(page)['ready'])
        self.assertFalse(self.evidence(self.page(), {'restaurant':'','partySize':4})['ready'])

    def test_verification_phone_and_fee_override_even_complete_snapshot(self):
        for barrier in ['安全验证','请输入手机号','取号需支付1元']:
            page=self.page(); page.elements.extend(ui(barrier).elements)
            result=self.evidence(page)
            self.assertFalse(result['ready']); self.assertEqual(result['status'],'blocked')

    def test_queue_navigation_blocks_all_queue_writes_and_hidden_submit_children(self):
        import scenarios
        check=getattr(scenarios, 'check_queue_target', None)
        self.assertIsNotNone(check)
        for text in ['取号','立即排号','取消排队','确认取号','排队取号','提交','电话','支付']:
            with self.subTest(text=text), self.assertRaises(ValueError): check({'text':text}, self.page())
        with self.assertRaises(ValueError): check({'text':'排队详情','guardLabel':'排队详情 取号'}, self.page())
        check({'text':'排队详情'}, self.page())

    def test_hidden_queue_row_and_invalid_bounds_cannot_create_proof(self):
        for metadata in [{'visibleToUser':False},{'isVisibleToUser':False},{'offscreen':True},{'bounds':'0,0,0,0'},{'bounds':'bad'}]:
            page=self.page(); page.elements[2].update(metadata)
            self.assertFalse(self.evidence(page)['ready'])

    def test_parent_row_may_associate_visible_child_cells_but_not_hidden_cells(self):
        page=ui('海底捞(后海店)','排队取号')
        row={'bounds':'0,100,600,200','children':[
            {'text':'小桌','bounds':'0,100,100,150'},
            {'text':'2-4人','bounds':'100,100,200,150'},
            {'text':'前面5桌','bounds':'200,100,300,150'},
            {'text':'预计等待20分钟','bounds':'300,100,500,150'}]}
        page.elements.append(row)
        self.assertEqual(self.evidence(page)['ahead'],5)
        row['children'][2]['visible']=False
        self.assertFalse(self.evidence(page)['ready'])

    def test_unknown_queue_controls_and_cancellation_are_not_readonly_navigation(self):
        from scenarios import check_queue_target
        for label in ['立即排队','排队','取消','去排队','加入等位','取消号码','重新排队','排队办理','下次再说']:
            with self.subTest(label=label), self.assertRaises(ValueError):
                check_queue_target({'text':label,'bounds':'0,0,200,100'},self.page())
        for label in ['排队详情','查看排队','等位详情','返回']:
            check_queue_target({'text':label,'bounds':'0,0,200,100'},self.page())

    def test_safe_search_navigation_requires_identified_search_context(self):
        from scenarios import check_queue_target
        search={'text':'搜索餐厅','editable':True,'bounds':'0,100,400,200'}
        button={'text':'搜索','bounds':'400,100,600,200'}
        page=SimpleNamespace(elements=[search,button],formatted_text='搜索餐厅 搜索')
        check_queue_target(search,page)
        check_queue_target(button,page)
        with self.assertRaises(ValueError): check_queue_target({'text':'搜索'},self.page())
        with self.assertRaises(ValueError): check_queue_target({'text':'商家广告'},page)

    def test_shop_card_title_never_borrows_other_shops_queue_row(self):
        target={'restaurant':'测试甲店','partySize':4}
        pages=[ui('测试甲店','测试乙店','排队详情','小桌 2-4人 前面8桌'),
               ui('测试甲店','排队详情','推荐门店 测试乙店','小桌 2-4人 前面8桌'),
               ui('测试甲店','商家推荐','排队详情','小桌 2-4人 前面8桌'),
               ui('测试甲店','等位攻略','小桌 2-4人 前面8桌')]
        card={'bounds':'0,100,600,300','children':[
            {'text':'测试乙店','bounds':'0,100,600,150'},
            {'text':'小桌 2-4人 前面8桌','bounds':'0,200,600,250'}]}
        nested=ui('测试甲店','排队详情'); nested.elements.append(card); pages.append(nested)
        for page in pages:
            with self.subTest(text=page.formatted_text):
                result=self.evidence(page,target)
                self.assertFalse(result['ready']); self.assertIsNone(result['ahead'])

    def test_local_conflicting_ranges_counts_and_eta_fail_closed(self):
        for row in ['小桌 2-4人 前面8桌 前面3桌',
                    '小桌 2-4人 3-6人 前面8桌',
                    '小桌 2-4人 前面8桌 预计等待20分钟 预计等待40分钟']:
            with self.subTest(row=row):
                evidence=self.evidence(self.page(row))
                self.assertFalse(evidence['ready'])
                self.assertIsNone(evidence['ahead'])
        # Invalid parent evidence cannot be bypassed by parsing its valid-looking child.
        page=self.page('小桌 2-4人 前面8桌 前面3桌')
        page.elements[2]['children']=[{'text':'小桌 2-4人 前面8桌','bounds':'0,100,600,140'}]
        self.assertFalse(self.evidence(page)['ready'])

    def test_observed_puzzle_slider_requires_human_and_is_never_clicked(self):
        from scenarios import check_queue_target, queue_barrier, queue_barrier_reason
        for field,value in [
            ('text','请拖动下方滑块完成拼图'),
            ('text','安全验证：请完成拼图'),
            ('text','按住滑块拖动到缺口'),
            ('text','Drag the slider to complete the puzzle'),
            ('resourceId','puzzleSliderContainer'),
            ('resourceId','com.meituan:id/puzzleSliderContainer'),
            ('resourceId','com.app:id/geetest_slider_button'),
            ('resourceId','com.netease.nis:id/yidun_slider'),
            ('resourceId','com.app:id/captcha_slider_bar'),
        ]:
            page=self.page()
            page.elements.append({field:value,'bounds':'0,500,600,700'})
            result=self.evidence(page)
            self.assertFalse(result['ready']); self.assertEqual(result['status'],'blocked')
            self.assertEqual(result['reasonCode'],'human_verification')
            with self.assertRaises(ValueError): check_queue_target({'text':'查看排队'},page)
        self.assertTrue(queue_barrier('请拖动下方滑块完成拼图'))
        self.assertTrue(queue_barrier('puzzleSliderContainer'))
        self.assertFalse(queue_barrier('向右滑动解锁'))
        self.assertIsNone(queue_barrier_reason('', [{'className':'android.widget.SeekBar','resourceId':'com.app:id/player_seekbar','visible':True}]))
        self.assertIsNone(queue_barrier_reason('', [{'text':'拖动排序','visible':True}, {'text':'音量滑块','visible':True}]))

    def test_shop_navigation_requires_explicit_target_and_no_hidden_write_children(self):
        from scenarios import check_queue_target
        shop={'text':'海底捞(后海店)','bounds':'0,100,600,200'}
        with self.assertRaises(ValueError): check_queue_target(shop,self.page())
        check_queue_target(shop,self.page(),self.target)
        for node in [{'text':'测试乙店','bounds':'0,100,600,200'},
                     dict(shop,guardLabel='海底捞(后海店) 立即排队'),
                     dict(shop,offscreen=True),dict(shop,isVisibleToUser=False)]:
            with self.assertRaises(ValueError): check_queue_target(node,self.page(),self.target)

    def test_observed_restaurant_results_search_header_is_readonly_not_a_shop_action(self):
        from scenarios import check_queue_target
        target={'restaurant':'海底捞火锅(海岸城店)','partySize':4}
        header={'text':'海底捞火锅 海岸城店','className':'android.widget.TextView','bounds':'213,166,1016,226'}
        page=ui('地图','全部美食','智能排序'); page.elements.append(header)
        check_queue_target(header,page,target)
        check_queue_target(dict(header,text='android.view.ViewGroup',className='ViewGroup',clickable=True,guardLabel=header['text'],bounds='120,148,1052,244'),page,target)
        for bounds in ['213,500,1016,600','0,0,1220,2712']:
            with self.assertRaises(ValueError): check_queue_target(dict(header,bounds=bounds),page,target)
        with self.assertRaises(ValueError): check_queue_target(header,ui('提交订单'),target)

    def test_queue_rows_must_be_local_and_inside_screen(self):
        page=self.page(); page.screen_height=2400;page.screen_width=1080
        for n in page.elements:n['bounds']='0,3000,600,3100'
        self.assertFalse(self.evidence(page)['ready'])
        page=ui('海底捞(后海店)','排队详情')
        page.elements.append({'bounds':'0,200,600,2200','children':[
            {'text':'小桌 2-4人','bounds':'0,300,600,400'},
            {'text':'前面8桌','bounds':'0,1500,600,1600'},
            {'text':'预计等待20分钟','bounds':'0,2000,600,2100'}]})
        self.assertFalse(self.evidence(page)['ready'])

    def test_observed_shop_header_queue_entry_is_navigation_only(self):
        from scenarios import check_queue_target
        target={'restaurant':'海底捞火锅(南山茂业店)','partySize':4}
        page=ui('海底捞火锅（南山茂业店）0','营业中','订座','无需排队')
        entry={'text':'头部动态按钮区域','guardLabel':'头部动态按钮区域 排队 无需排队','bounds':'623,1615,1184,1705','clickable':True}
        page.elements.append(entry)
        check_queue_target(entry,page,target)
        check_queue_target({'text':'排队','guardLabel':'排队','bounds':'826,1632,910,1688'},page,target)
        with self.assertRaises(ValueError):check_queue_target(entry,page,{'restaurant':'其他店','partySize':4})
        with self.assertRaises(ValueError):check_queue_target(dict(entry,guardLabel='头部动态按钮区域 排队 立即取号'),page,target)

    def test_observed_queue_cards_keep_distance_limit_separate_from_zero_wait(self):
        page=ui('海底捞(后海店)','你离餐厅太远啦，到餐厅附近可取号','近期排队趋势')
        page.elements[0]['bounds']='100,160,900,230';page.elements[1]['bounds']='60,290,900,360';page.elements[2]['bounds']='60,1030,400,1100'
        page.screen_width=1220;page.screen_height=2712
        page.elements += [
            {'text':'android.view.ViewGroup','className':'ViewGroup','bounds':'60,388,1160,568'},
            {'text':'1-4','bounds':'120,424,187,490'}, {'text':'人','bounds':'187,424,235,490'},
            {'text':'小桌','bounds':'147,490,207,532'}, {'text':'暂未排队，无需等待','bounds':'303,454,627,502'},
            {'text':'android.view.ViewGroup','className':'ViewGroup','bounds':'60,571,1160,751'},
            {'text':'5-6','bounds':'117,607,190,673'}, {'text':'人','bounds':'190,607,238,673'},
            {'text':'中桌','bounds':'147,673,207,715'}, {'text':'暂未排队，无需等待','bounds':'303,637,627,685'}]
        q=self.evidence(page);self.assertFalse(q['ready']);self.assertIsNone(q['ahead'])
        self.assertEqual(q['status'],'unavailable');self.assertEqual(q['ticketAvailability'],'distance_limited')
        self.assertEqual(q['displayMessage'],'暂未排队，无需等待')
        page.elements[1]['text']='当前等位'
        self.assertTrue(self.evidence(page)['ready'])
        self.assertEqual(self.evidence(page)['ahead'],0)
        page.elements[7]['visible']=False
        self.assertFalse(self.evidence(page)['ready'])

class BookingIdentityTests(unittest.TestCase):
    def test_confirmation_sheet_reads_its_header_not_background_options_or_private_phone(self):
        from scenarios import booking_evidence,booking_summary
        page=ui('其他店','预订信息确认','陶陶居(万象城店)','11月17日 今天 17:00','5人','信息填写','请填写用餐人称呼','13800000000','确认订座')
        page.elements[4]['bounds']='610,150,700,190'
        page.elements[6]['editable']=True;page.elements[7]['editable']=True
        f=booking_evidence(page,{'restaurantQuery':'陶陶居 万象城','partySize':5,'time':'17:00'})
        self.assertEqual(f['stage'],'confirmation');self.assertFalse(f['ready']);self.assertTrue(f['nameMissing'])
        self.assertEqual(f['selectedPartySize'],5);self.assertIn('尚未填写',booking_summary(f,{}));self.assertNotIn('13800000000',str(f))
        page.elements[2]['text']='别家餐厅';self.assertIsNone(booking_evidence(page,{'restaurantQuery':'陶陶居 万象城'})['restaurant'])

    def test_other_form_choices_cannot_complete_target_form(self):
        from scenarios import booking_evidence
        page=ui('陶陶居(万象城店)','订位','用餐日期','用餐时间','就餐人数','17:00','5人','另一家餐厅','用餐日期','用餐时间','就餐人数','19:00','4人')
        for n in page.elements[2:]:n['clickable']=True
        target={'restaurantQuery':'陶陶居 万象城','partySize':4,'time':'19:00'}
        self.assertFalse(booking_evidence(page,target)['ready'])
        # Even if the second section omits its date heading, don't borrow rows.
        page.elements[8]['text']='其他选项'
        self.assertFalse(booking_evidence(page,target)['ready'])

    def test_recommendation_cannot_bind_other_shop_form_to_target(self):
        from scenarios import booking_evidence
        page=ui('其他餐厅(万象城店)','订位','用餐日期','用餐时间','就餐人数','19:00','4人','推荐陶陶居(万象城店)')
        for n in page.elements[2:7]:n['clickable']=True
        target={'restaurantQuery':'陶陶居 万象城','time':'19:00','partySize':4}
        self.assertFalse(booking_evidence(page,target)['ready'])
        page.elements[-1]['text']='陶陶居(万象城店)'
        self.assertIsNone(booking_evidence(page,target)['restaurant'])

    def test_matching_form_reports_observed_party_limit_without_claiming_four_people_available(self):
        from scenarios import booking_evidence, booking_summary
        page=ui('陶陶居·臻品（深圳湾万象城店）','订位','用餐日期','用餐时间','就餐人数','包间','5-30人可订','17:00','5人')
        for n in page.elements[2:5]:n['clickable']=True
        page.elements[-1].update(clickable=True,bounds='0,230,200,270')
        target={'restaurantQuery':'陶陶居 万象城','partySize':4,'time':'19:00'}
        fields=booking_evidence(page,target)
        self.assertFalse(fields['ready']);self.assertEqual(fields['partyRange'],[5,30])
        self.assertIn('5–30人',booking_summary(fields,target))
        self.assertIn('4人',booking_summary(fields,target))
        self.assertIn('未核实',booking_summary(fields,target))
        page.elements[6]['visible']=False
        self.assertIsNone(booking_evidence(page,target)['partyRange'])

    def test_existing_other_shop_form_cannot_complete_specific_restaurant_task(self):
        from scenarios import booking_evidence
        page=ui('别家餐厅','订位','用餐日期','19:00','4人')
        self.assertFalse(booking_evidence(page,{'restaurantQuery':'陶陶居 万象城','partySize':4,'time':'19:00'})['ready'])
        self.assertFalse(booking_evidence(page,None)['ready'])

    def test_requested_booking_requires_matching_shop_and_enabled_options(self):
        from scenarios import booking_evidence
        page=ui('陶陶居(万象城店)','订位','用餐日期','用餐时间','就餐人数','19:00','4人')
        for n in page.elements[2:]:n['clickable']=True
        target={'restaurantQuery':'陶陶居 万象城','time':'19:00','partySize':4}
        self.assertTrue(booking_evidence(page,target)['ready'])
        page.elements[-1]['enabled']=False
        self.assertFalse(booking_evidence(page,target)['ready'])

    def test_queue_geometry_scales_for_720x1600_virtual_display(self):
        from scenarios import check_queue_target, first_result_card, queue_evidence
        # Scale standard 1220x2712 Meituan result & queue cards down to 720x1600 (~0.59x).
        def scale(b):
            l, t, r, bot = map(int, b.split(','))
            return f'{round(l*720/1220)},{round(t*1600/2712)},{round(r*720/1220)},{round(bot*1600/2712)}'

        target = {'restaurant': '黑山牛肉汤火锅(维家思西门店)', 'partySize': 4}
        card_node = {'className': 'android.widget.Button', 'text': '', 'clickable': True, 'visible': True, 'enabled': True,
                     'bounds': scale('20,420,1200,980')}
        thumb_node = {'className': 'android.widget.ImageView', 'text': '', 'clickable': True, 'visible': True, 'enabled': True,
                      'bounds': scale('30,440,260,680')}
        toolbar_node = {'className': 'android.widget.TextView', 'text': '黑山牛肉汤火锅', 'clickable': True, 'visible': True, 'enabled': True,
                        'bounds': scale('160,150,900,240')}
        page = SimpleNamespace(
            screen_width=720, screen_height=1600,
            formatted_text='黑山牛肉汤火锅(维家思西门店) 地图 全部美食 智能排序',
            elements=[
                {'resourceId': 'com.sankuai.meituan:id/default_text', 'text': '黑山牛肉汤火锅(维家思西门店)', 'visible': True, 'bounds': scale('160,150,900,240')},
                {'resourceId': 'com.sankuai.meituan:id/filter_container', 'text': '地图', 'visible': True, 'bounds': scale('0,300,1220,400')},
                {'text': '全部美食', 'visible': True, 'bounds': scale('200,320,400,380')},
                {'text': '智能排序', 'visible': True, 'bounds': scale('500,320,700,380')},
                card_node, thumb_node, toolbar_node,
            ],
        )
        self.assertIsNotNone(first_result_card(page, target['restaurant']))
        check_queue_target(thumb_node, page, target)
        check_queue_target(toolbar_node, page, target)

        qpage = SimpleNamespace(
            screen_width=720, screen_height=1600,
            formatted_text='黑山牛肉汤火锅(维家思西门店) 近期排队趋势',
            elements=[
                {'text': '黑山牛肉汤火锅(维家思西门店)', 'visible': True, 'bounds': scale('40,140,900,220')},
                {'className': 'android.view.ViewGroup', 'text': '', 'visible': True, 'bounds': scale('40,300,1180,450')},
                {'text': '3-4人', 'visible': True, 'bounds': scale('60,320,240,420')},
                {'text': '中桌', 'visible': True, 'bounds': scale('250,320,400,420')},
                {'text': '暂未排队，无需等待', 'visible': True, 'bounds': scale('500,320,1000,420')},
                {'text': '近期排队趋势', 'visible': True, 'bounds': scale('40,700,400,760')},
            ],
        )
        ev = queue_evidence(qpage, target)
        self.assertTrue(ev['ready'])
        self.assertEqual(ev['tableType'], '中桌')

    def test_waima_unlabeled_click_scales_container_area_for_720x1600(self):
        from policy import PROTECTED
        from waima import unlabeled_click_ok
        plus_btn = {'bounds': '600,700,660,760', 'text': ''}
        root_container = {'bounds': '0,0,720,1600', 'guardLabel': '门店页面 去结算'}
        checkout_btn = {'bounds': '500,1450,700,1550', 'text': '去结算'}
        overlap_btn = {'bounds': '580,1480,640,1520', 'text': ''}
        self.assertTrue(unlabeled_click_ok(plus_btn, [root_container, checkout_btn, plus_btn], PROTECTED, 720, 1600))
        self.assertFalse(unlabeled_click_ok(overlap_btn, [root_container, checkout_btn, overlap_btn], PROTECTED, 720, 1600))
