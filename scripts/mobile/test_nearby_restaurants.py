import io
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import AsyncMock, Mock, patch

from PIL import Image
from mobile_trace import Trajectory
import nearby_restaurants as nb

SIZE = {'width': 1000,'height': 2000}


def element(text='', box=(0,0,1000,2000), rid='', cls='android.view.ViewGroup', **attrs):
    return dict(text=text, boundsInScreen=dict(zip(('left','top','right','bottom'),box)), className=cls,
                resourceId=nb.RESOURCE+rid if rid else '', **attrs)


def page(*nodes):
    return dict(phone_state={'packageName':nb.PACKAGE},device_context={'screen_bounds':SIZE},
                a11y_tree=element(children=list(nodes)))


def listing():
    return page(element('粤菜',(85,110,840,195),'default_text'), element(box=(5,225,500,315),rid='filter_container'),
                element(box=(0,320,1000,810)),element('广府小馆',(230,348,710,385)),
                element('4.8',(230,405,280,435)),element('人均¥68',(425,405,570,435)),
                element('¥10',(600,560,730,590)),element('99m',(700,560,810,590)),
                element(box=(0,810,1000,1350)),element('岭南人家',(230,838,710,875)),
                element('680m',(803,898,980,930)),element('4.5',(230,901,285,929),isVisibleToUser=False),
                element('附近',(15,240,155,286),'filter_name',isSelected=True))


class NearbyTests(unittest.IsolatedAsyncioTestCase):
    def test_each_card_has_its_own_visible_fields(self):
        stage,_,nodes=nb.inspect(listing(), '粤菜', submitted=True)
        self.assertEqual(stage, 'results')
        self.assertEqual(nb.candidates_from_page(nodes,SIZE),[
            dict(name='广府小馆',price='¥68',distance=None,rating='4.8'),
            dict(name='岭南人家',price=None,distance='680m',rating=None)])

    def test_cross_city_card_is_rejected_even_with_nearby_filter_and_no_distance_needs_local_scope(self):
        data=listing()
        children=data['a11y_tree']['children']
        children[10]['text']='1059.8km'
        _,_,nodes=nb.inspect(data,'粤菜')
        self.assertEqual([c['name'] for c in nb.candidates_from_page(nodes,SIZE)],['广府小馆'])
        children[-1]['text']='上海市'
        _,_,nodes=nb.inspect(data,'粤菜')
        self.assertEqual(nb.candidates_from_page(nodes,SIZE),[])
        children[10]['text']='1.2km'
        _,_,nodes=nb.inspect(data,'粤菜')
        self.assertEqual([c['name'] for c in nb.candidates_from_page(nodes,SIZE)],['岭南人家'])

    def test_unselected_or_plain_nearby_filter_cannot_ground_a_missing_distance(self):
        for category in (False, True):
            for flags in ({}, {'isSelected': False}, {'isCheckable':True,'isChecked':False,'isSelected':False}):
                with self.subTest(category=category,flags=flags):
                    data=listing()
                    nodes=data['a11y_tree']['children']
                    nodes[-1]=element('附近',(15,240,155,286),'filter_name',**flags)
                    if category:
                        nodes[1]['resourceId']=''
                        nodes.extend([element('全部美食',(175,240,355,286)), element('智能排序',(400,240,560,286))])
                    self.assertFalse(nb.local_scope(nodes))
                    self.assertEqual([c['name'] for c in nb.candidates_from_page(nodes,SIZE)], ['岭南人家'])

    def test_disabled_and_covered_search_targets_including_focused_input_and_back(self):
        home = element(box=(40,150,950,230),rid='search_layout_area')
        location = element('已选位置',(45,18,255,70),'address_twoLine_name')
        self.assertEqual(nb.inspect(page(dict(home,isEnabled=False), location),'粤菜')[0], 'blocked')
        payment=element('确认支付',(375,150,790,230),cls='android.widget.Button',isClickable=True)
        obscuring=element('',(375,150,790,230),isClickable=True)
        edit=element('',(75,150,800,220),'search_edit_text',cls='android.widget.EditText',isFocused=True)
        back=element('返回',(40,150,950,230),'back_layout')
        detail=[element('头部评价区域',(100,400,650,550)),element('头部地址区域',(100,700,650,780)),back]
        partial=element('确认支付',(20,-800,980,260),isClickable=True)
        self.assertEqual(nb.inspect(page(dict(home,boundsInScreen=partial['boundsInScreen']),location),'粤菜')[0], 'blocked')
        for overlay in (payment,obscuring,partial):
            for controls in ([home,location],[edit],detail):
                self.assertEqual(nb.inspect(page(*controls,overlay),'粤菜')[0], 'blocked')
        self.assertEqual(nb.inspect(page(edit,element('遮罩', (20,1100,220,1300),cls='android.app.Dialog')),'粤菜')[0], 'blocked')
        self.assertEqual(nb.inspect(page(*detail),'粤菜')[0], 'back')
        self.assertEqual(nb.inspect(page(*detail[:-1]),'粤菜')[0], 'unknown')

    async def test_new_payment_overlay_on_fresh_observation_prevents_gesture(self):
        home=page(element('已选位置',(45,18,255,70),'address_twoLine_name'),element(box=(40,150,950,230),rid='search_layout_area'))
        covered=page(*home['a11y_tree']['children'],element('确认支付',(40,150,950,230),isClickable=True))
        driver=Mock(start_app=AsyncMock(),tap=AsyncMock(),input_text=AsyncMock(),press_key_code=AsyncMock(),screenshot=AsyncMock(return_value=b'not saved'))
        read=AsyncMock(side_effect=[home,covered,covered])
        with TemporaryDirectory() as tmp, patch.object(nb,'read_ui',read), patch.object(nb.asyncio,'sleep',AsyncMock()):
            result=await nb.search_nearby(driver,{'nearbyQuery':'粤菜'},Trajectory(tmp),Mock())
            self.assertEqual(result['status'],'blocked')
            driver.tap.assert_not_awaited()
            driver.input_text.assert_not_awaited()
            driver.press_key_code.assert_not_awaited()
            self.assertEqual(list(Path(tmp).glob('*.png')),[])

    async def test_launch_waits_for_meituan_to_settle_after_unlock(self):
        from portal_availability import PortalReadFailure, WrongApp
        home=page(element('已选位置',(45,18,255,70),'address_twoLine_name'),element(box=(40,150,950,230),rid='search_layout_area'))
        covered=page(*home['a11y_tree']['children'],element('确认支付',(40,150,950,230),isClickable=True))
        driver=Mock(start_app=AsyncMock(),tap=AsyncMock(),input_text=AsyncMock(),press_key_code=AsyncMock(),screenshot=AsyncMock(return_value=b'not saved'))
        read=AsyncMock(side_effect=[PortalReadFailure('/state_full','validate',True),WrongApp(),home,covered,covered])
        with TemporaryDirectory() as tmp, patch.object(nb,'read_ui',read), patch.object(nb.asyncio,'sleep',AsyncMock()):
            result=await nb.search_nearby(driver,{'nearbyQuery':'粤菜'},Trajectory(tmp),Mock())
        self.assertEqual(result['status'],'blocked')
        driver.start_app.assert_awaited_once()

    async def test_launch_gives_up_on_permanent_or_persistent_failure(self):
        from portal_availability import PortalReadFailure, WrongApp
        driver=Mock(start_app=AsyncMock())
        for effects, error in (([PortalReadFailure('/state_full','validate',False)], PortalReadFailure),
                               ([WrongApp()]*nb.LAUNCH_SETTLE_READS, WrongApp)):
            read=AsyncMock(side_effect=effects)
            with TemporaryDirectory() as tmp, patch.object(nb,'read_ui',read), patch.object(nb.asyncio,'sleep',AsyncMock()):
                with self.assertRaises(error):
                    await nb.search_nearby(driver,{'nearbyQuery':'粤菜'},Trajectory(tmp),Mock())
            self.assertEqual(read.await_count, len(effects))

    async def test_system_ui_over_meituan_pauses_for_user_on_wireless_main_screen(self):
        from mobile_trace import ScreenUnlockWait
        from portal_availability import SystemCovered
        home=page(element('已选位置',(45,18,255,70),'address_twoLine_name'),element(box=(40,150,950,230),rid='search_layout_area'))
        covered=page(*home['a11y_tree']['children'],element('确认支付',(40,150,950,230),isClickable=True))
        driver=Mock(start_app=AsyncMock(),tap=AsyncMock(),input_text=AsyncMock(),press_key_code=AsyncMock(),screenshot=AsyncMock(return_value=b'not saved'))
        # A shade that clears within a few reads is waited out.
        read=AsyncMock(side_effect=[SystemCovered(),SystemCovered(),home,covered,covered])
        with TemporaryDirectory() as tmp, patch.object(nb,'read_ui',read), patch.object(nb,'wireless_driver',return_value=True), \
                patch.object(nb.asyncio,'sleep',AsyncMock()):
            result=await nb.search_nearby(driver,{'nearbyQuery':'粤菜'},Trajectory(tmp),Mock())
        self.assertEqual(result['status'],'blocked')
        # One that stays pauses the task instead of failing it.
        read=AsyncMock(side_effect=[SystemCovered()]*nb.COVERED_READS)
        with TemporaryDirectory() as tmp, patch.object(nb,'read_ui',read), patch.object(nb,'wireless_driver',return_value=True), \
                patch.object(nb.asyncio,'sleep',AsyncMock()):
            with self.assertRaises(ScreenUnlockWait) as caught:
                await nb.search_nearby(driver,{'nearbyQuery':'粤菜'},Trajectory(tmp),Mock())
        self.assertIn('通知栏', str(caught.exception))
        self.assertFalse(caught.exception.before_launch)
        self.assertEqual(read.await_count, nb.COVERED_READS)
        driver.tap.assert_not_awaited()

    async def test_stalled_screenshot_is_retried_once_then_reported(self):
        home=page(element('已选位置',(45,18,255,70),'address_twoLine_name'),element(box=(40,150,950,230),rid='search_layout_area'))
        typed=page(element('已选位置',(45,18,255,70),'address_twoLine_name'),
                   element('粤菜',(40,150,800,230),'search_edit',isEditable=True,isFocused=True),
                   element('搜索',(820,150,950,230),'search_button',isClickable=True))
        for effects, failed in (([RuntimeError('stall')]+[b'png']*30, False), ([RuntimeError('stall')]*2, True)):
            driver=Mock(start_app=AsyncMock(),tap=AsyncMock(),input_text=AsyncMock(),screenshot=AsyncMock(side_effect=effects))
            with TemporaryDirectory() as tmp, patch.object(nb,'read_ui',AsyncMock(return_value=typed)), patch.object(nb,'inspect',Mock(return_value=('submit',typed['a11y_tree']['children'][2],[]))), \
                    patch.object(nb,'save_frame',Mock(return_value=False)), patch.object(nb.asyncio,'sleep',AsyncMock()):
                if failed:
                    with self.assertRaisesRegex(RuntimeError,'/screenshot'):
                        await nb.search_nearby(driver,{'nearbyQuery':'粤菜'},Trajectory(tmp),Mock())
                else:
                    await nb.search_nearby(driver,{'nearbyQuery':'粤菜'},Trajectory(tmp),Mock())
            self.assertGreaterEqual(driver.screenshot.await_count, 2)

    async def scripted(self, after_taps):
        """inspect() answers by how many times 搜索 was tapped; returns (result, driver)."""
        button = {'resourceId': nb.RESOURCE+'search_button', 'text': '搜索', 'boundsInScreen': {'left': 820, 'top': 150, 'right': 950, 'bottom': 230}}
        header = {'resourceId': nb.RESOURCE+'default_text', 'text': '粤菜', 'boundsInScreen': {'left': 200, 'top': 100, 'right': 400, 'bottom': 180}}
        driver = Mock(start_app=AsyncMock(), tap=AsyncMock(), input_text=AsyncMock(), screenshot=AsyncMock(return_value=b'png'))
        reads = {'n': 0}
        def inspect(page, query, *, submitted=False):
            taps = driver.tap.await_count
            if taps == 0:
                return 'submit', button, []
            stage = after_taps(taps, reads)
            reads['n'] += 1
            return (stage, button if stage == 'submit' else header if stage == 'results' else None, [])
        page = {'device_context': {'screen_bounds': {'width': 1220, 'height': 2712}}}
        with TemporaryDirectory() as tmp, patch.object(nb, 'read_ui', AsyncMock(return_value=page)), patch.object(nb, 'inspect', inspect), \
                patch.object(nb, 'save_frame', Mock(return_value=False)), patch.object(nb, 'recognize', AsyncMock(return_value=[])), \
                patch.object(nb, 'candidates_from_page', Mock(return_value=[{'name': '常来小聚', 'distance': '404m', 'price': '¥70', 'rating': '4.3'}])), \
                patch.object(nb.asyncio, 'sleep', AsyncMock()):
            result = await nb.search_nearby(driver, {'nearbyQuery': '粤菜'}, Trajectory(tmp), Mock())
        return result, driver

    async def test_slow_result_list_is_awaited_after_search(self):
        # Toolbar only (unknown) for eight reads, then the merchant list.
        result, driver = await self.scripted(lambda taps, reads: 'unknown' if reads['n'] < 8 else 'results')
        self.assertEqual(result['status'], 'preview_ready')
        self.assertEqual(driver.tap.await_count, 1)

    async def test_search_tap_that_did_not_register_is_repeated_once(self):
        result, driver = await self.scripted(lambda taps, reads: 'submit' if taps == 1 else 'results')
        self.assertEqual(result['status'], 'preview_ready')
        self.assertEqual(driver.tap.await_count, 2)
        stuck, driver = await self.scripted(lambda taps, reads: 'submit')
        self.assertEqual(stuck['status'], 'incomplete')
        self.assertEqual(driver.tap.await_count, 2)

    def test_restored_foreign_query_is_not_persisted_in_open_frame(self):
        data=listing()
        data['a11y_tree']['children'][0]['text']='私人旧搜索'
        stage,node,nodes=nb.inspect(data,'粤菜')
        self.assertEqual(stage,'open')
        encoded=io.BytesIO()
        Image.new('RGB',(1000,2000),'white').save(encoded,'PNG')
        with TemporaryDirectory() as tmp:
            filename=Path(tmp)/'001-nearby-open.png'
            self.assertFalse(nb.save_frame(encoded.getvalue(),filename,stage,node,nodes,SIZE))
            self.assertFalse(filename.exists())

    def test_ocr_title_is_bound_to_card_and_filters_exclude_filler(self):
        data=listing()
        tree=data['a11y_tree']['children']
        tree[3]['text']=''
        tree.insert(7,element('符合条件的商家较少，推荐以下商家',(0,732,1000,776)))
        _,_,nodes=nb.inspect(data,'粤菜')
        title={'text':'陈记粤菜（云谷店）','bounds':[.23,.174,.71,.193],'confidence':.89}
        self.assertEqual([c['name'] for c in nb.candidates_from_page(nodes,SIZE,[title])],['陈记粤菜（云谷店）'])

    def test_result_read_is_bound_to_this_submission_and_rejects_real_dialog(self):
        data = listing()
        data['a11y_tree']['children'].append(element(box=(300,115,670,188), isClickable=True))
        self.assertEqual(nb.inspect(data, '粤菜', submitted=False)[0], 'blocked')
        self.assertEqual(nb.inspect(data, '川菜', submitted=True)[0], 'blocked')
        self.assertEqual(nb.inspect(data, '粤菜', submitted=True)[0], 'results')
        header = data['a11y_tree']['children'][0]
        bounds = header['boundsInScreen']
        header['boundsInScreen'] = dict(bounds, top=-200, bottom=1)
        self.assertNotEqual(nb.inspect(data, '粤菜', submitted=True)[0], 'results')
        header['boundsInScreen'] = bounds
        data['a11y_tree']['children'].append(element('确认支付', (80,300,900,900), cls='android.app.Dialog'))
        self.assertEqual(nb.inspect(data, '粤菜', submitted=True)[0], 'blocked')

    async def test_restored_listing_with_verified_toolbar_returns_once_and_rereads(self):
        old = listing()
        header = old['a11y_tree']['children'].pop(0)
        back = element('返回 按钮', (0,115,75,191), 'back_layout', isClickable=True)
        old['a11y_tree']['children'].extend([
            element(box=(0,90,1000,205), children=[back, header]),
            element(box=(0,100,1000,200), isClickable=True)])
        self.assertEqual(nb.inspect(old, '粤菜')[0], 'leave_results')
        header_box = header['boundsInScreen']
        for top, bottom in ((-150,1),(194,202)):
            header['boundsInScreen'] = dict(header_box,top=top,bottom=bottom)
            self.assertNotEqual(nb.inspect(old, '粤菜')[0], 'leave_results')
        header['boundsInScreen'] = header_box
        popup = element('选择优惠券', (125,350,900,950), 'popup_window_container', isClickable=True)
        old['a11y_tree']['children'].append(popup)
        self.assertEqual(nb.inspect(old, '粤菜')[0], 'blocked')
        old['a11y_tree']['children'].pop()
        driver = Mock(start_app=AsyncMock(), press_button=AsyncMock(), tap=AsyncMock(), screenshot=AsyncMock())
        with TemporaryDirectory() as tmp, patch.object(nb,'read_ui',AsyncMock(return_value=old)), patch.object(nb.asyncio,'sleep',AsyncMock()):
            result = await nb.search_nearby(driver, {'nearbyQuery':'粤菜'}, Trajectory(tmp), Mock())
        self.assertEqual(result['status'], 'incomplete')
        driver.press_button.assert_awaited_once_with('back')
        driver.tap.assert_not_awaited()
        driver.screenshot.assert_not_awaited()
        old['a11y_tree']['children'].append(element('确认支付', (80,300,900,900), cls='android.app.Dialog'))
        self.assertEqual(nb.inspect(old, '粤菜')[0], 'blocked')

    def test_delivery_listing_requires_dine_in_and_uses_merchant_distance_only(self):
        def mixed_card(badge):
            return [element(box=(0,375,1000,985)),element('广府小馆',(182,400,525,440)),
                    element('外卖',(906,405,974,439)),element('★ 4.7 月售99+ 起送￥30',(175,461,690,495)),
                    element('25分钟',(860,461,980,495)),element(badge,(610,516,825,548)),
                    element('982m',(900,516,982,548)),element('¥58',(190,870,280,903))]
        self.assertEqual(nb.candidates_from_page(mixed_card('可堂食 明厨亮灶'),SIZE),
                         [dict(name='广府小馆',price=None,distance='982m',rating='4.7')])
        for badge in ('仅配送','不可堂食','暂不支持堂食'):
            self.assertEqual(nb.candidates_from_page(mixed_card(badge), SIZE), [])
        conflict=mixed_card('可堂食')
        conflict.append(element('暂不支持堂食',(615,510,809,549)))
        self.assertEqual(nb.candidates_from_page(conflict,SIZE),[])
        missing_badge=mixed_card('不可堂食')
        missing_badge[2]['text']=''
        missing_badge[3]['text']='★ 4.7 982m 月售99+ 起送￥30'
        self.assertEqual(nb.candidates_from_page(missing_badge,SIZE),[])
        card=mixed_card('可堂食')
        card[6]['text']='305km'
        self.assertEqual(nb.candidates_from_page(card, SIZE), [])

    def test_low_confidence_ocr_title_on_dine_in_delivery_card_is_kept(self):
        # Redmi 2026-11-23: "馋湘味・新鲜爆炒（石牌店）" was drawn as pixels and Vision scored it 0.3.
        card=[element(box=(0,375,1000,985)),element('外卖',(906,405,974,439)),
              element('★ 4.5 月售4000+ 起送￥23',(175,461,690,495)),element('26分钟',(860,461,980,495)),
              element('可堂食',(690,516,795,548)),element('2.9km',(887,516,982,548))]
        title=lambda confidence:{'text':'馋湘味・新鲜爆炒（石牌店）','bounds':[.177,.2,.6,.22],'confidence':confidence}
        self.assertEqual(nb.candidates_from_page(card,SIZE,[title(.3)]),
                         [dict(name='馋湘味・新鲜爆炒（石牌店）',price=None,distance='2.9km',rating='4.5')])
        self.assertEqual(nb.candidates_from_page(card,SIZE,[title(.2)]),[])
        card[4]['text']='仅配送'
        self.assertEqual(nb.candidates_from_page(card,SIZE,[title(.3)]),[])

    def test_clipped_distance_cannot_establish_a_local_merchant(self):
        nodes = [element(box=(0,1910,1000,2250)), element('广府小馆',(230,1945,620,1988)),
                 element('660m',(775,1999,929,2055))]
        self.assertEqual(nb.candidates_from_page(nodes, SIZE), [])

    def test_search_history_wrong_query_and_verification_never_complete(self):
        history=page(element('粤菜',(70,150,700,230),'search_edit_text',cls='android.widget.EditText',isFocused=True),
                     element('搜索',(811,150,980,230),'search_button'),element('广府小馆',(70,400,740,520)))
        self.assertEqual(nb.inspect(history,'粤菜')[0],'submit')
        self.assertEqual(nb.inspect(listing(),'川菜')[0],'open')
        self.assertEqual(nb.inspect(page(element('拖动滑块完成验证')),'川菜')[0],'verification')

    async def test_full_search_captures_only_result_evidence_and_never_opens_a_shop(self):
        driver=Mock()
        driver.start_app=AsyncMock()
        driver.tap=AsyncMock()
        driver.input_text=AsyncMock(return_value=True)
        image=Image.new('RGB',(1000,2000),'white')
        output=io.BytesIO()
        image.save(output,'PNG')
        driver.screenshot=AsyncMock(return_value=output.getvalue())
        def editing(text):
            return page(element(text,(75,150,800,220),'search_edit_text',cls='android.widget.EditText',isFocused=True),
                        element('搜索',(830,150,985,220),'search_button'))
        home=page(element('已选位置',(45,18,255,70),'address_twoLine_name'),element(box=(40,150,950,230),rid='search_layout_area'))
        results = listing()
        results['a11y_tree']['children'].append(element(box=(300,115,670,188), isClickable=True))
        sequence=[home,editing(''),editing('粤菜'),results]
        read=AsyncMock(side_effect=[p for p in sequence for _ in range(2)])
        with TemporaryDirectory() as tmp, patch.object(nb,'read_ui',read), patch.object(nb,'recognize',AsyncMock(return_value=[])), patch.object(nb.asyncio,'sleep',AsyncMock()):
            trace=Trajectory(tmp)
            result=await nb.search_nearby(driver,{'nearbyQuery':'粤菜'},trace,Mock())
            self.assertEqual(result['status'],'preview_ready')
            self.assertTrue(all(c.kwargs=={'expected_package':nb.PACKAGE,'allow_unlock_wait':True} for c in read.await_args_list))
            driver.input_text.assert_awaited_once_with('粤菜',clear=True)
            self.assertEqual(driver.tap.await_count,2)
            ev=json.loads((Path(tmp)/'evidence.json').read_text())
            self.assertEqual(ev['candidates'],result['candidates'])
            self.assertTrue(ev['frames'][-1].endswith('-results.png'))
            with Image.open(Path(tmp)/ev['frames'][-1]) as frame:
                self.assertEqual(frame.getpixel((1,1)),(0,0,0))
                self.assertEqual(frame.getpixel((500,500)),(255,255,255))
            self.assertIn('未显示',result['summary'])
