from tempfile import TemporaryDirectory
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch
import run
from mobile_trace import DeviceConnectionError


class RuntimeSafetyTests(unittest.IsolatedAsyncioTestCase):
    async def test_final_reply_uses_public_success_message_with_reason_fallback(self):
        from mobilerun.agent.droid.state import MobileAgentState

        for prefer_message, success, reason, message, expected in [
            (True, True, '已核对', ' 《天下藏局》 ', '《天下藏局》'),
            (True, True, '旧格式答案', '  ', '旧格式答案'),
            (True, True, '', '仅有答复', '仅有答复'),
            (True, False, '失败原因', '另有说明', '失败原因'),
            (False, True, '原场景摘要', '另有说明', '原场景摘要'),
        ]:
            with self.subTest(success=success, prefer_message=prefer_message, message=message):
                ctx = SimpleNamespace(shared_state=MobileAgentState())
                result = await run.complete_preview(success, reason, message, prefer_message=prefer_message, ctx=ctx)
                self.assertEqual(result.summary, expected)
                self.assertEqual(ctx.shared_state.answer, expected)
                self.assertEqual(ctx.shared_state.success, success)

    async def test_failed_or_uncertain_action_returns_to_model_and_can_retry(self):
        guard=run.SafetyLatch(); gestures=[]
        async def action():
            gestures.append('tap')
            return SimpleNamespace(success=False,summary='transport timeout')
        await guard.action(action); await guard.action(action)
        self.assertEqual(gestures,['tap','tap'])
        guard.ensure()
        async def boom(): raise TimeoutError('unknown outcome')
        self.assertFalse((await guard.action(boom))[0])
        guard.ensure()

    async def test_foreign_app_never_reaches_formatter_or_model(self):
        Provider=getattr(run,'RestrictedProvider',None)
        self.assertIsNotNone(Provider)
        class Driver:
            async def get_ui_tree(self):
                return {'a11y_tree': {}, 'phone_state':{'packageName':'com.private.app'}, 'device_context':{'screen_bounds':{'width':100,'height':200}}}
        class Formatter:
            def _state_from_data(self, data): raise AssertionError('foreign content leaked')
        provider=Provider(Driver(), Formatter(), run.SafetyLatch(), 'com.sankuai.meituan')
        with self.assertRaises(RuntimeError): await provider.get_state()
        with self.assertRaises(RuntimeError): await provider.get_final_state()

    def test_doctor_rejects_invalid_tree(self):
        check=getattr(run,'validate_tree',None)
        self.assertIsNotNone(check)
        for bad in [{}, {'a11y_tree':{}, 'phone_state':{}, 'device_context':{}}]:
            with self.assertRaises(ValueError): check(bad)
        check({'a11y_tree':{}, 'phone_state':{'packageName':'test'},'device_context':{'screen_bounds':{'width':100,'height':200}}})

    def test_actual_portal_tree_is_a_root_object(self):
        run.validate_tree({'a11y_tree':{'className':'FrameLayout','children':[]},'phone_state':{'packageName':'test'},'device_context':{'screen_bounds':{'width':100,'height':200}}})

    def test_formatter_preserves_safety_metadata_discarded_by_upstream(self):
        make=getattr(run,'make_formatter',None)
        self.assertIsNotNone(make)
        node=make()._format_node({'text':'搜索','className':'android.widget.EditText','isFocused':True,'isEditable':True,'isClickable':True,'isVisibleToUser':True,'hint':'搜索餐厅','children':[{'text':'提交'}]},0)
        self.assertTrue(node['focused'])
        self.assertTrue(node['editable'])
        self.assertTrue(node['clickable'])
        self.assertEqual(node['hint'],'搜索餐厅')
        self.assertIn('提交',node['guardLabel'])
        tab = make()._format_node({'text': '图文', 'className': 'TextView',
                                  'isSelected': True, 'isChecked': True, 'isVisibleToUser': True}, 1)
        self.assertTrue(tab['selected'] and tab['checked'])
        self.assertEqual(run.trace_target_class(run.labels(tab)), 'read')
        self.assertEqual(run.trace_target_class(run.labels(node)), 'unknown')

    async def test_policy_exception_prevents_followup_tools(self):
        guard=run.SafetyLatch()
        wrap=getattr(guard,'wrap',None)
        self.assertIsNotNone(wrap)
        async def bad(): raise ValueError('invalid focus')
        with self.assertRaises(RuntimeError): await wrap(bad)()
        with self.assertRaises(RuntimeError): guard.ensure()

    async def test_open_rules_return_refusals_to_the_model_and_keep_running(self):
        def raising(exc):
            async def tool(): raise exc
            return tool
        guard=run.SafetyLatch(open_rules=True)
        for exc in [run.PolicyRejection('禁止点击「立即购买」'), *[run.RecoverableObservation('页面已变化，旧目标失效')]*6]:
            with self.subTest(exc=str(exc)), self.assertRaises(run.PolicyRejection):
                await guard.wrap(raising(exc))()
            guard.ensure()   # the run goes on
        with self.assertRaises(run.HumanVerification): await guard.wrap(raising(run.HumanVerification('需要本人验证')))()
        with self.assertRaises(run.HumanVerification): guard.ensure()   # a person still has to step in
        strict=run.SafetyLatch()   # other scenarios keep stopping
        with self.assertRaises(run.PolicyRejection): await strict.wrap(raising(run.PolicyRejection('预览模式禁止该操作')))()
        with self.assertRaises(run.PolicyRejection): strict.ensure()

    def test_only_a_payment_order_submit_or_send_buttons_own_label_is_protected(self):
        # Clicks the 2026-11-26 run refused (AD-03, MF-07, MF-08, AD-10, RM-10): content and a search box, not buttons.
        cards = [
            {'text': '罗技K848客制化机械键盘 晶石轴线性手感 PBT键帽 199.00元 38人付款', 'className': 'android.view.ViewGroup'},
            {'text': 'A5方格活页本替芯 1本60张 双胶纸软面抄 2.21元 全网700+人付款'},
            {'text': '得力S08按动中性笔 蓝黑水性墨 0.5mm 12支装 17.90元 10万+人付款'},
            {'text': '', 'className': 'android.widget.FrameLayout', 'children': [
                {'text': '顶配3060 12G 独显台式电脑组装机'}, {'text': '花呗付款，下单前先聊'}, {'text': '¥3888'}]},
            {'text': 'apple授权专营店', 'className': 'android.widget.EditText', 'editable': True, 'resourceId': 'com.ss.android.ugc.aweme:id/et_search_kw'},
            {'text': 'apple授权专营店', 'resourceId': 'com.ss.android.ugc.aweme:id/et_search_kw'},
            {'text': '1万+人付款'}, {'text': '加入购物车'}, {'text': '查看详情'}, {'contentDescription': '关闭'},
        ]
        for node in cards:
            with self.subTest(node=node):
                self.assertEqual(run.protected_control(node), '')
        buttons = [{'text': t} for t in ('立即购买', '领券购买', '提交订单', '去支付', '立即支付 ¥23.12', '确认付款', '发送', '删除',
                                          '同意并授权', '去结算(3)', 'Submit order')]
        buttons += [{'contentDescription': '立即下单'}, {'text': '', 'children': [{'text': '立即支付'}, {'text': '¥23.12'}]}]
        for node in buttons:
            with self.subTest(node=node):
                self.assertTrue(run.protected_control(node))
        page = [{'text': '', 'bounds': '0,0,1220,2712', 'children': [
            {'text': 'A5方格活页本替芯 2.21元 全网700+人付款', 'bounds': '0,400,600,900', 'children': []},
            {'text': '立即购买', 'bounds': '800,2550,1200,2700', 'children': []}]}]
        self.assertEqual(run.protected_under(page, 1000, 2600), '立即购买')
        self.assertEqual(run.protected_under(page, 300, 600), '')

    def test_kimi_request_omits_unsupported_temperature(self):
        factory=getattr(run,'make_llm',None)
        self.assertIsNotNone(factory)
        llm=factory({'model':'kimi-k3.1-pro','apiBase':'https://dashscope.aliyuncs.com/compatible-mode/v1'},'test-key')
        body=llm._get_model_kwargs()
        self.assertNotIn('temperature',body)
        self.assertEqual(body['extra_body'],{'enable_thinking':False})
        self.assertEqual(body['model'],'kimi-k3.1-pro')

    def test_diagnostic_events_keep_tool_status_without_screen_content(self):
        collect=getattr(run,'event_metadata',None)
        self.assertIsNotNone(collect)
        Event=type('FastAgentResponseEvent',(),{})
        ev=Event(); ev.code='<function_calls>secret</function_calls>'; ev.thought='private thought'; ev.tool_call_status='valid'; ev.usage=None
        row=collect(ev)
        self.assertEqual(row['tool_call_status'],'valid')
        self.assertTrue(row['has_tools'])
        self.assertNotIn('secret',str(row)); self.assertNotIn('private thought',str(row))
        self.assertIsNone(collect(type('RecordUIStateEvent',(),{})()))

    def test_provider_error_is_reported_without_trusting_business_success(self):
        classify=getattr(run,'diagnostic_error',None)
        self.assertIsNotNone(classify)
        self.assertIn('限流',classify('Error code: 429 Throttling.ResourceExhausted'))
        self.assertEqual(classify('订位成功已付款'), '')

    def test_configured_llm_sends_chat_completion_tool_schema(self):
        from mobilerun.agent.fast_agent.native_tools import native_tool_kwargs
        llm=run.make_llm({'model':'kimi-k3.1-pro','apiBase':'https://dashscope.aliyuncs.com/compatible-mode/v1'},'test-key')
        self.assertTrue(getattr(llm,'supports_native_tool_calls',False))
        kwargs=native_tool_kwargs(llm,[{'name':'click','description':'visible index','parameters':{'type':'object','properties':{'index':{'type':'number'}}}}],False)
        self.assertEqual(kwargs['tools'][0]['function']['name'],'click')
        self.assertFalse(kwargs['parallel_tool_calls'])

    async def test_keyboard_restores_after_success_and_failure(self):
        cls=getattr(run,'KeyboardRestore',None)
        self.assertIsNotNone(cls)
        class Device:
            current='com.original/.IME'
            async def shell(self,cmd):
                if cmd=='settings get secure default_input_method': return self.current
                if cmd.startswith('ime set '): self.current=cmd[8:]; return 'selected'
                raise AssertionError(cmd)
        for failed in [False,True]:
            device=Device(); session=cls(device,'com.portal/.IME');await session.capture()
            try:
                device.current='com.portal/.IME'
                if failed: raise RuntimeError('connection failed after keyboard setup')
            except RuntimeError: pass
            finally: await session.restore()
            self.assertEqual(device.current,'com.original/.IME')

    async def test_keyboard_does_not_override_user_selection(self):
        cls=getattr(run,'KeyboardRestore',None)
        self.assertIsNotNone(cls)
        class Device:
            current='com.original/.IME'
            async def shell(self,cmd):
                if cmd=='settings get secure default_input_method': return self.current
                raise AssertionError('Must not set keyboard after user changes it')
        device=Device(); session=cls(device,'com.portal/.IME');await session.capture()
        device.current='com.userchoice/.IME'
        await session.restore()
        self.assertEqual(device.current,'com.userchoice/.IME')

    async def test_keyboard_left_selected_by_an_earlier_run_restores_users_recent_one(self):
        class Device:
            current='com.portal/.IME'
            async def shell(self,cmd):
                if cmd=='settings get secure default_input_method': return self.current
                if cmd=='settings get secure input_methods_subtype_history': return 'com.portal/.IME;-1:com.sogou/.IME;1:com.old/.IME;-1'
                if cmd=='ime list -s': return 'com.sogou/.IME\ncom.portal/.IME'
                if cmd.startswith('ime set '): self.current=cmd[8:]; return 'selected'
                raise AssertionError(cmd)
        device=Device(); session=run.KeyboardRestore(device,'com.portal/.IME'); await session.capture()
        await session.restore()
        self.assertEqual(device.current,'com.sogou/.IME')

    def test_formatter_does_not_invent_meaningful_label_from_classname(self):
        formatter=run.make_formatter()
        node=formatter._format_node({'className':'android.widget.TextView','text':'','isVisibleToUser':True},0)
        self.assertFalse(node.get('labelKnown',True))
        icon=formatter._format_node({'className':'android.widget.TextView','text':'큚','isVisibleToUser':True},1)
        self.assertFalse(icon.get('labelKnown',True))


class ConnectFailureTests(unittest.IsolatedAsyncioTestCase):
    def test_classifies_cable_and_portal_failures_separately(self):
        classify=run.classify_connect_failure
        self.assertEqual(classify(None,None,None)[0],'device_offline')
        self.assertIn('USB',classify(None,None,None)[1])
        self.assertEqual(classify('offline',None,None)[0],'device_offline')
        self.assertIn('无障碍',classify('device',False,None)[1])
        self.assertIn('没有响应',classify('device',True,False)[1])
        self.assertIn('瞬时',classify('device',True,True)[1])
        for args in [(None,None,None),('device',False,None),('device',True,False),('device',True,True)]:
            self.assertIn('未执行任何操作',classify(*args)[1])

    async def test_unplugged_phone_reports_device_offline(self):
        from unittest import mock
        import async_adbutils
        class Gone:
            async def get_state(self): raise RuntimeError("device '74061835' not found")
        async def device(serial): return Gone()
        with mock.patch.object(async_adbutils,'adb',SimpleNamespace(device=device)):
            err=await run.diagnose_usb_failure('74061835','com.mobilerun.portal')
        self.assertEqual(err.code,'device_offline')
        self.assertEqual(run.reason_code(err),'device_offline')

    async def test_online_phone_with_silent_portal_reports_portal(self):
        from unittest import mock
        import async_adbutils
        class Online:
            async def get_state(self): return 'device'
            async def shell(self,cmd):
                if 'accessibility' in cmd: return 'com.mobilerun.portal/com.mobilerun.portal.service.MobilerunAccessibilityService'
                return 'Error while accessing provider'
        async def device(serial): return Online()
        with mock.patch.object(async_adbutils,'adb',SimpleNamespace(device=device)):
            err=await run.diagnose_usb_failure('74061835','com.mobilerun.portal')
        self.assertEqual(err.code,'portal_unavailable')
        self.assertIn('没有响应',str(err))


class ScreenLockTests(unittest.IsolatedAsyncioTestCase):
    def driver(self, power, window):
        class Dev:
            async def shell(self, cmd): return power if 'power' in cmd else window
        return SimpleNamespace(device=Dev())

    async def test_detects_screen_off_locked_and_unlocked(self):
        state=run.screen_lock_state
        self.assertEqual(await state(self.driver('mWakefulness=Asleep','isKeyguardShowing=true')),'screen_off')
        self.assertEqual(await state(self.driver('mWakefulness=Awake','    isKeyguardShowing=true')),'locked')
        self.assertEqual(await state(self.driver('mWakefulness=Awake','mDreamingLockscreen=false\n    isKeyguardShowing=false')),'unlocked')

    async def test_unknown_when_not_checkable(self):
        self.assertIsNone(await run.screen_lock_state(SimpleNamespace()))
        class Broken:
            async def shell(self, cmd): raise OSError('device gone')
        self.assertIsNone(await run.screen_lock_state(SimpleNamespace(device=Broken())))

    async def test_locked_phone_mid_run_is_reported_as_lock_not_foreign_app(self):
        class Dev:
            async def shell(self, cmd): return 'mWakefulness=Awake' if 'power' in cmd else 'isKeyguardShowing=true'
        class Driver:
            device=Dev()
            async def get_ui_tree(self):
                return {'a11y_tree':{},'phone_state':{'packageName':'com.android.systemui'},'device_context':{'screen_bounds':{'width':100,'height':200}}}
        provider=run.RestrictedProvider(Driver(), SimpleNamespace(), run.SafetyLatch(), 'com.dianping.v1')
        with self.assertRaises(RuntimeError) as ctx: await provider.get_state()
        self.assertIn('锁屏',str(ctx.exception))

    async def test_switched_app_on_hidden_display_is_not_a_lock_screen(self):
        # The main screen is usually locked while a task runs on the hidden display; after switch_app the
        # front app is the task's second app, which must not be mistaken for the lock screen.
        class Dev:
            async def shell(self, cmd): return 'mWakefulness=Asleep' if 'power' in cmd else 'isKeyguardShowing=true'
        class Driver:
            device=Dev()
            async def get_ui_tree(self):
                return {'a11y_tree':{},'phone_state':{'packageName':'com.ss.android.article.news'},'device_context':{'screen_bounds':{'width':100,'height':200}}}
        page=SimpleNamespace(formatted_text='头条首页',elements=[],phone_state={'packageName':'com.ss.android.article.news'})
        provider=run.RestrictedProvider(Driver(), SimpleNamespace(_state_from_data=lambda _:page), run.SafetyLatch(),
                                        'com.sina.weibo', ['com.sina.weibo', 'com.ss.android.article.news'])
        provider.private_input=None
        self.assertIs(await provider.get_state(), page)

    async def test_leaving_the_task_apps_on_the_hidden_display_does_not_end_the_task(self):
        # Back to the empty launcher (or into another app) while the main screen is locked: on the hidden display
        # that is not a lock screen; the model reads the page and can switch_app back. Main-screen mode still stops.
        class Dev:
            async def shell(self, cmd): return 'mWakefulness=Asleep' if 'power' in cmd else 'isKeyguardShowing=true'
        def driver(display_id):
            class Driver:
                device=Dev()
                async def get_ui_tree(self):
                    return {'a11y_tree':{},'phone_state':{'packageName':'com.miui.home'},'device_context':{'screen_bounds':{'width':100,'height':200}}}
            d=Driver(); d.display_id=display_id; return d
        page=SimpleNamespace(formatted_text='桌面',elements=[],phone_state={'packageName':'com.miui.home'})
        hidden=run.RestrictedProvider(driver(80), SimpleNamespace(_state_from_data=lambda _:page), run.SafetyLatch(), 'com.sina.weibo')
        hidden.private_input=None
        self.assertIs(await hidden.get_state(), page)
        main=run.RestrictedProvider(driver(None), SimpleNamespace(_state_from_data=lambda _:page), run.SafetyLatch(), 'com.sina.weibo')
        main.private_input=None
        with self.assertRaises(RuntimeError) as ctx: await main.get_state()
        self.assertIn('锁屏',str(ctx.exception))

    async def test_guest_run_stops_without_reading_once_outside_the_allow_list(self):
        import tempfile
        from pathlib import Path
        class Driver:
            display_id=80
            def __init__(self,package): self.package=package
            async def get_ui_tree(self):
                return {'a11y_tree':{},'phone_state':{'packageName':self.package},'device_context':{'screen_bounds':{'width':100,'height':200}}}
        formatted=[]
        def state(data):
            formatted.append(data['phone_state']['packageName'])
            return SimpleNamespace(formatted_text='聊天记录',elements=[],phone_state=data['phone_state'])
        with tempfile.TemporaryDirectory() as tmp:
            trace=run.Trajectory(Path(tmp),'guest-run')
            for package in ('com.tencent.mm','com.miui.home'):
                latch=run.SafetyLatch(trace)
                provider=run.RestrictedProvider(Driver(package), SimpleNamespace(_state_from_data=state), latch, 'com.sankuai.meituan')
                provider.private_input=None; provider.allowed={'com.sankuai.meituan','com.taobao.taobao'}
                with self.assertRaises(run.PolicyRejection) as ctx: await provider.get_state()
                self.assertIn('离开了这个邀请码可以使用的应用',str(ctx.exception))
                with self.assertRaises(run.PolicyRejection): latch.ensure()      # every later tool call fails too
            self.assertEqual(formatted,[])                                        # the foreign page was never formatted for the model
            self.assertTrue((Path(tmp)/'private-evidence').exists())              # its frames are withheld from the guest
            # Inside the list (the bound app or another listed one) the run reads normally; the owner's runs have no list.
            for package,allowed in (('com.sankuai.meituan',{'com.sankuai.meituan'}),('com.taobao.taobao',{'com.sankuai.meituan','com.taobao.taobao'}),('com.tencent.mm',None)):
                provider=run.RestrictedProvider(Driver(package), SimpleNamespace(_state_from_data=state), run.SafetyLatch(), 'com.sankuai.meituan')
                provider.private_input=None; provider.allowed=allowed
                self.assertEqual((await provider.get_state()).phone_state['packageName'],package)

    def test_screen_locked_has_its_own_trace_reason(self):
        err=run.DeviceConnectionError('screen_locked',run.SCREEN_LOCKED_MESSAGE)
        self.assertEqual(run.reason_code(err),'screen_locked')
        self.assertIn('未执行任何操作',str(err))


class WirelessConnectTests(unittest.IsolatedAsyncioTestCase):
    async def test_retry_only_before_actions_and_only_on_timeout(self):
        from tempfile import TemporaryDirectory
        from unittest.mock import AsyncMock, patch
        with TemporaryDirectory() as root, patch('run.asyncio.sleep', new_callable=AsyncMock):
            trace = run.Trajectory(root)
            driver = SimpleNamespace(connect=AsyncMock(side_effect=[TimeoutError(), None]))
            await run.connect_wirelessly(driver, trace, run.SafetyLatch())
            ends = [r for r in trace.rows if r['event'] == 'end' and r['name'] == 'connect']
            self.assertEqual([(r['attempt'], r['reasonCode']) for r in ends], [(1, 'portal_timeout'), (2, 'ok')])
            driver.connect = AsyncMock(side_effect=PermissionError())
            with self.assertRaises(run.DeviceConnectionError) as caught:
                await run.connect_wirelessly(driver, trace, run.SafetyLatch())
            self.assertEqual(caught.exception.code, 'portal_auth')
            driver.connect.assert_awaited_once()


class HiddenDisplayRunTests(unittest.IsolatedAsyncioTestCase):
    """Wireless hidden display: adb over the network beside the HTTP Portal."""
    def request(self, root, **extra):
        req = {'artifactDir': root, 'scenario': 'nearby_restaurants', 'nearbyQuery': '粤菜', 'mode': 'preview',
               'apiKeyEnv': 'FIXTURE_MODEL_KEY', 'device': 'http://fixture.invalid:8080', 'virtualDisplay': True,
               'adbSerial': '100.86.1.119:5555'}
        req.update(extra); return req

    async def test_retry_cannot_take_over_the_main_screen_after_adb_loss(self):
        from pathlib import Path
        with TemporaryDirectory() as root, patch.object(Path, 'home', return_value=Path(root)), \
                patch('run.adb_reachable', AsyncMock(return_value=False)), patch('portal_connection.portal_driver') as portal:
            with self.assertRaisesRegex(run.DeviceConnectionError, '未操作手机主屏'):
                await run.execute(self.request(root, requireVirtualDisplay=True), run.Trajectory(root))
        portal.assert_not_called()

    async def test_unreachable_network_adb_falls_back_to_the_portal(self):
        from pathlib import Path
        with TemporaryDirectory() as root, patch.object(Path, 'home', return_value=Path(root)), \
                patch('run.adb_reachable', AsyncMock(return_value=False)), patch('run.VirtualDisplay') as hidden, \
                patch('portal_connection.portal_driver', side_effect=RuntimeError('portal used')) as portal:
            with self.assertRaisesRegex(RuntimeError, 'portal used'):
                await run.execute(self.request(root), run.Trajectory(root))
        hidden.assert_not_called()
        self.assertEqual(portal.call_args[0][0], 'http://fixture.invalid:8080')

    async def run_until(self, root, interrupt, **extra):
        from pathlib import Path
        from mobile_trace import ManualTakeover
        screen = Mock(open=AsyncMock(return_value=5), close=AsyncMock(), hand_over=AsyncMock(return_value=True))
        class Driver:
            def __init__(self, **kw): self.device = object()
            async def connect(self): pass
            async def set_target_display(self, display_id): pass
        keyboard = Mock(capture=AsyncMock(), restore=AsyncMock())
        req = self.request(root, **extra)
        with patch.object(Path, 'home', return_value=Path(root)), patch('run.adb_reachable', AsyncMock(return_value=True)), \
                patch('run.clear_target_display', AsyncMock()) as cleared, patch('run.VirtualDisplay', return_value=screen), \
                patch('run.display_driver_class', return_value=Driver), patch('run.KeyboardRestore', return_value=keyboard), \
                patch('async_adbutils.adb.device', AsyncMock()), patch('nearby_restaurants.search_nearby', AsyncMock(side_effect=interrupt)):
            with self.assertRaises(ManualTakeover):
                await run.execute(req, run.Trajectory(root))
        cleared.assert_awaited_once_with('100.86.1.119:5555')
        screen.close.assert_awaited_once()
        return req, screen

    async def test_pause_hands_the_page_to_the_main_screen(self):
        from mobile_trace import ManualTakeover
        with TemporaryDirectory() as root:
            req, screen = await self.run_until(root, ManualTakeover('手机操作已暂停'))
        screen.hand_over.assert_awaited_once_with('com.sankuai.meituan')
        self.assertTrue(req['_handedOver'])

    async def test_cancel_closes_the_hidden_display_without_hand_over(self):
        from pathlib import Path
        from mobile_trace import ManualTakeover
        with TemporaryDirectory() as root:
            cancel = Path(root) / 'cancel.json'
            def cancelled(*args):
                cancel.write_text('{}'); raise ManualTakeover('手机任务已取消。')
            req, screen = await self.run_until(root, cancelled, privateContext={'cancelFile': str(cancel)})
        screen.hand_over.assert_not_awaited()
        self.assertNotIn('_handedOver', req)


class LinkLostRetryTests(unittest.IsolatedAsyncioTestCase):
    async def run_lost(self, req, lose=1):
        from mobile_trace import DeviceLinkLost
        calls = []
        async def execute(r, trace):
            calls.append(dict(r))
            if r.get('virtualDisplay'): r['_hiddenDisplay'] = True
            if len(calls) <= lose: raise DeviceLinkLost()
            return {'status': 'preview_ready'}
        with patch('run.execute', execute):
            try: return await run.run_with_fallback(req, None), calls
            except DeviceLinkLost as exc: return exc, calls

    async def test_read_only_lookup_reconnects_and_retries_once(self):
        for req in ({'scenario': 'nearby_restaurants', 'virtualDisplay': True},
                    {'scenario': 'meituan_queue', 'mode': 'preview', 'virtualDisplay': True}):
            with self.subTest(scenario=req['scenario']):
                result, calls = await self.run_lost(dict(req))
                self.assertEqual(result['status'], 'preview_ready')
                self.assertEqual([c.get('_reconnectAdb') for c in calls], [None, True])
                self.assertTrue(calls[1]['virtualDisplay'])  # back on the hidden display if adb reconnects
                self.assertNotIn('_hiddenDisplay', calls[1])
        from mobile_trace import DeviceLinkLost
        result, calls = await self.run_lost({'scenario': 'meituan_queue', 'virtualDisplay': True}, lose=2)
        self.assertIsInstance(result, DeviceLinkLost)
        self.assertEqual(len(calls), 2)

    async def test_ticket_runs_and_other_apps_are_never_repeated(self):
        from mobile_trace import DeviceLinkLost
        for req in ({'scenario': 'meituan_queue', 'mode': 'take_ticket', 'virtualDisplay': True},
                    {'scenario': 'generic_mobile', 'virtualDisplay': True},
                    {'scenario': 'nearby_restaurants'}):
            with self.subTest(req=req):
                result, calls = await self.run_lost(dict(req))
                self.assertIsInstance(result, DeviceLinkLost)
                self.assertEqual(len(calls), 1)

    async def test_link_check_is_a_round_trip_and_redials_a_dead_link(self):
        seen = []
        def fake(answer):
            class Proc:
                def __init__(self, args): self.args = args
                async def communicate(self):
                    seen.append(self.args)
                    return (answer(self.args).encode(), None)
            async def spawn(*args, **kw): return Proc(args[1:])
            return spawn
        serial = '100.86.1.119:5555'
        with patch('run.asyncio.create_subprocess_exec', fake(lambda a: 'pa-ok' if 'echo' in a else '')):
            self.assertTrue(await run.adb_reachable(serial))
            self.assertEqual(seen, [('-s', serial, 'shell', 'echo', 'pa-ok')])
            seen.clear()
            self.assertTrue(await run.adb_reachable(serial, reconnect=True))
            self.assertEqual([a[2] if a[0] == '-s' else a[0] for a in seen], ['disconnect', 'connect', 'shell'])
        # Half-open after a Mac sleep: the echo gets nothing back, so the link is dropped and redialed.
        seen.clear()
        answers = iter(['', '', '', 'pa-ok'])
        with patch('run.asyncio.create_subprocess_exec', fake(lambda a: next(answers))):
            self.assertTrue(await run.adb_reachable(serial))
        self.assertEqual([a[2] if a[0] == '-s' else a[0] for a in seen], ['shell', 'disconnect', 'connect', 'shell'])


class AppFrozenTests(unittest.IsolatedAsyncioTestCase):
    LOG = ('11-23 13:10:40.399  2411  4166 D GreezeManager: triggerL ignore uid = 10290\n'
           '11-23 13:10:48.687  2411  4195 D GreezeManager: FZ uid = 10290 reason =tobg success !\n'
           '11-23 13:10:49.000  2411  4195 D GreezeManager: FZ uid = 102901 reason =other success !\n'
           '11-23 13:11:31.413  2411  4195 D GreezeManager: FZ uid = 10290 reason =from system success !\n')

    async def frozen(self, listing, log):
        calls = []
        async def adb_text(*args, timeout=15):
            calls.append(args)
            return listing if 'package' in ' '.join(args) else log
        with patch('run.adb_text', adb_text):
            return await run.app_frozen('100.86.1.119:5555', run.MEITUAN, 1795410630.0), calls

    async def test_freeze_is_read_from_the_system_log_for_this_app_only(self):
        reason, calls = await self.frozen('package:com.sankuai.meituan uid:10290\n', self.LOG)
        self.assertEqual(reason, 'from system')
        self.assertIn(('-s', '100.86.1.119:5555', 'logcat', '-d', '-b', 'system', '-t', '1795410630.000', '-s', 'GreezeManager'), calls)
        self.assertIsNone((await self.frozen('package:com.sankuai.meituan uid:10385\n', self.LOG))[0])
        self.assertIsNone((await self.frozen('', self.LOG))[0])


    async def test_thaw_clears_only_same_uid_and_freeze_must_succeed(self):
        listing = 'package:com.sankuai.meituan uid:10290,99910290\n'
        events = 'FZ uid = 10290 reason =PACKET success !\nTHAW uid = 99910290 pid = [1]\n'
        self.assertEqual((await self.frozen(listing, events))[0], 'PACKET')
        events += 'THAW uid = 10290 pid = [1]\nFZ uid = 10290 reason =tobg failed\n'
        self.assertIsNone((await self.frozen(listing, events))[0])
        self.assertEqual((await self.frozen(listing, events+'FZ uid = 10290 reason =sensitive log success !'))[0], 'other')


class QueueFallbackTests(unittest.IsolatedAsyncioTestCase):
    async def test_frozen_queue_lookup_moves_to_the_main_screen_and_says_why(self):
        from portal_availability import PortalReadFailure
        calls = []
        async def execute(req, trace):
            calls.append(dict(req))
            if req.get('virtualDisplay'):
                req['_hiddenDisplay'] = True
                raise PortalReadFailure('/state_full', 'stale')
            return {'status': 'preview_ready'}
        req = {'scenario': 'meituan_queue', 'mode': 'preview', 'virtualDisplay': True, 'adbSerial': '100.86.1.119:5555'}
        with patch('run.execute', execute), patch('run.app_frozen', AsyncMock(return_value='tobg')):
            self.assertEqual((await run.run_with_fallback(req, None))['status'], 'preview_ready')
        self.assertEqual([c.get('virtualDisplay') for c in calls], [True, False])
        self.assertEqual(req['_appFrozen'], 'tobg')

    async def test_ticket_run_is_never_moved(self):
        from portal_availability import PortalReadFailure
        calls = []
        async def execute(req, trace):
            calls.append(req); req['_hiddenDisplay'] = True
            raise PortalReadFailure('/state_full', 'stale')
        with patch('run.execute', execute), self.assertRaises(PortalReadFailure):
            await run.run_with_fallback({'scenario': 'meituan_queue', 'mode': 'take_ticket', 'virtualDisplay': True}, None)
        self.assertEqual(len(calls), 1)

    def test_frozen_app_task_is_named_but_not_repeated(self):
        import io, json
        from portal_availability import PortalReadFailure
        calls = []
        async def execute(req, trace):
            calls.append(dict(req))
            req['_hiddenDisplay'] = True; req['_package'] = 'ctrip.android.view'
            raise PortalReadFailure('/state_full', 'stale')
        frozen = AsyncMock(return_value='new process')
        with TemporaryDirectory() as root:
            request = {'artifactDir': root, 'scenario': 'generic_mobile', 'mode': 'preview', 'virtualDisplay': True, 'appName': '携程',
                       'adbSerial': '100.86.1.119:5555', 'device': 'http://fixture.invalid', 'timeoutSec': 5}
            with patch.object(run.sys, 'stdin', io.StringIO(json.dumps(request))), \
                    patch.object(run.sys, 'stdout', io.StringIO()) as output, \
                    patch('run.execute', execute), patch('run.app_frozen', frozen):
                run.main()
            result = json.loads(output.getvalue().strip().splitlines()[-1].removeprefix('PA_RESULT '))
        self.assertEqual(len(calls), 1)
        self.assertEqual(frozen.await_args.args[1], 'ctrip.android.view')
        self.assertIn('携程进程冻结，未见后续解冻', result['summary'])
        self.assertNotIn('设为「无限制」', result['summary'])

    def test_failed_reply_tells_how_to_stop_the_freeze(self):
        import io, json
        from portal_availability import PortalReadFailure
        async def execute(req, trace):
            if req.get('virtualDisplay'):
                req['_hiddenDisplay'] = True
                raise PortalReadFailure('/state_full', 'stale')
            raise DeviceConnectionError('screen_locked', '手机已熄屏或锁屏，请点亮并解锁手机后重新发起任务。')
        with TemporaryDirectory() as root:
            request = {'artifactDir': root, 'scenario': 'meituan_queue', 'mode': 'preview', 'virtualDisplay': True,
                       'adbSerial': '100.86.1.119:5555', 'device': 'http://fixture.invalid', 'timeoutSec': 5}
            with patch.object(run.sys, 'stdin', io.StringIO(json.dumps(request))), \
                    patch.object(run.sys, 'stdout', io.StringIO()) as output, \
                    patch('run.execute', execute), patch('run.app_frozen', AsyncMock(return_value='tobg')):
                run.main()
            result = json.loads(output.getvalue().strip().splitlines()[-1].removeprefix('PA_RESULT '))
        self.assertEqual(result['status'], 'error')
        self.assertTrue(result['summary'].startswith('手机已熄屏或锁屏'))
        self.assertIn('即使省电策略为「无限制」也可能发生', result['summary'])
        self.assertEqual(result['appFrozen'], 'tobg')


class QueueAnswerTests(unittest.TestCase):
    SHOP = '黑山牛肉汤火锅（维家思西门店）'

    def page(self, *cells):
        return SimpleNamespace(elements=[dict(text=t, index=i, className='TextView', visible=True, bounds=b)
                                         for i, (t, b) in enumerate(cells)], formatted_text='', screen_width=1220, screen_height=2712)

    def test_popup_over_the_final_page_falls_back_to_the_page_read_just_before(self):
        shop = self.page((self.SHOP, '33,603,1187,680'), ('营业中', '33,890,132,934'), ('11:30-23:30', '149,890,328,934'))
        popup = self.page(('com.sankuai.meituan:id/mmz', '962,894,1028,960'))   # 13:56: a verification covered the page
        target = {'restaurant': '黑山牛肉汤火锅', 'partySize': 4}
        fields = run.queue_answer(popup, [shop], target)
        self.assertEqual((fields['reasonCode'], fields['shopName'], fields['fromEarlierPage']), ('no_queue_entry', self.SHOP, True))
        self.assertNotIn('fromEarlierPage', run.queue_answer(shop, [popup], target))
        # A page that never showed the answer gives nothing to fall back on.
        self.assertEqual(run.queue_answer(popup, [popup], target)['status'], 'incomplete')
        # A barrier seen on the final page is never papered over by an earlier page.
        slider = self.page(('请拖动下方滑块完成拼图', '200,848,1019,917'))
        self.assertEqual(run.queue_answer(slider, [shop], target)['status'], 'blocked')


class OcrTapTests(unittest.IsolatedAsyncioTestCase):
    """携程 2026-11-23: the date picker is drawn, so day cells exist only as pixels read by on-device OCR."""
    def row(self, text, box, confidence=1.0):
        return {'text': text, 'confidence': confidence, 'box': list(box)}

    def calendar(self):
        return [self.row('选择出发日期', (468, 173, 752, 221)), self.row('2026年11月', (39, 504, 307, 556)),
                self.row('24', (405, 654, 472, 698)), self.row('¥220', (397, 702, 476, 733), .3),
                self.row('25', (579, 654, 641, 698), .5), self.row('¥247', (571, 706, 645, 737), .3),
                self.row('2026年12月', (39, 1017, 315, 1073)), self.row('25', (917, 1695, 980, 1742))]

    def test_heading_anchor_picks_the_month_and_repeats_are_refused_without_it(self):
        rows = self.calendar()
        self.assertEqual(run.pick_ocr_target(rows, '25', '2026年11月')['box'], [579, 654, 641, 698])
        self.assertEqual(run.pick_ocr_target(rows, '25', '2026年12月')['box'], [917, 1695, 980, 1742])
        self.assertEqual(run.pick_ocr_target(rows, ' 24 ')['box'], [405, 654, 472, 698])
        for args in (('25', None), ('25', '2027年1月'), ('26', None), ('¥247', None)):   # repeat, no anchor, absent, too uncertain
            with self.subTest(args=args), self.assertRaises(run.RecoverableObservation):
                run.pick_ocr_target(rows, *args)
        self.assertEqual(run.check_ocr_tap(run.pick_ocr_target(rows, '25', '2026年11月'), rows, []), (610, 676))

    def test_payment_submit_and_send_text_is_never_tapped_other_buttons_are(self):
        for text in ('立即支付', '提交订单', '买单', '发送'):
            with self.subTest(text=text), self.assertRaises(run.PolicyRejection) as caught:
                run.check_ocr_tap(self.row(text, (100, 100, 300, 160)), [], [])
            self.assertNotIsInstance(caught.exception, run.RecoverableObservation)
        for text in ('预订', '同意', '查看详情'):
            with self.subTest(text=text):
                self.assertEqual(run.check_ocr_tap(self.row(text, (100, 100, 300, 160)), [], []), (200, 130))

    def test_a_title_cut_short_or_contained_in_one_line_is_found(self):
        rows = [self.row('南京赏秋一日游保姆级攻略…', (40, 900, 600, 960)), self.row('《让子弹飞》10万字拆解 01', (40, 1200, 700, 1260)),
                self.row('2026年11月', (39, 504, 307, 556)), self.row('2026年12月', (39, 1017, 315, 1073))]
        self.assertEqual(run.pick_ocr_target(rows, '南京赏秋一日游保姆级攻略（附吃喝玩乐路线）')['box'], [40, 900, 600, 960])
        self.assertEqual(run.pick_ocr_target(rows, '让子弹飞')['box'], [40, 1200, 700, 1260])
        for text in ('26', '2026年', '西游记'):   # bare numbers never match loosely; two lines; nowhere
            with self.subTest(text=text), self.assertRaises(run.RecoverableObservation):
                run.pick_ocr_target(rows, text)

    def test_a_date_drawn_on_a_payment_control_is_refused(self):
        target = self.row('25', (579, 654, 641, 698))
        drawn_button = self.row('¥247 去支付', (500, 600, 700, 760))
        with self.assertRaises(run.PolicyRejection):
            run.check_ocr_tap(target, [target, drawn_button], [])
        labelled = [{'text': '立即购买', 'bounds': '560,640,660,720', 'children': []}]
        with self.assertRaises(run.PolicyRejection):
            run.check_ocr_tap(target, [target], labelled)
        elsewhere = [{'text': '立即购买', 'bounds': '0,2500,1220,2700', 'children': []}]
        self.assertEqual(run.check_ocr_tap(target, [target], elsewhere), (610, 676))

    async def test_private_page_is_never_read(self):
        ocr = AsyncMock(return_value=self.calendar())
        with patch('run.ocr_screen', ocr):
            with self.assertRaises(run.PrivateHandoff):
                await run.ocr_tap_point('shot.png', '25', '2026年11月', [], private=True)
            ocr.assert_not_awaited()
            target, rows, x, y = await run.ocr_tap_point('shot.png', '25', '2026年11月', [])
        self.assertEqual((target['text'], x, y), ('25', 610, 676))

    def test_screen_text_reads_top_to_bottom_and_names_blocked_capture(self):
        rows = [self.row('¥247', (571, 706, 645, 737), .3), self.row('25', (579, 654, 641, 698), .5),
                self.row('2026年11月', (39, 504, 307, 556)), self.row('噪点', (0, 0, 5, 5), .1)]
        summary = run.screen_text_summary(rows)
        self.assertLess(summary.index('2026年11月'), summary.index('25 @(610,676)'))
        self.assertLess(summary.index('25 @'), summary.index('¥247'))
        self.assertNotIn('噪点', summary)
        self.assertIn('不允许截图', run.screen_text_summary([], captured=False))

    def test_tap_is_a_known_trace_step(self):
        from tempfile import TemporaryDirectory
        from mobile_trace import Trajectory
        with TemporaryDirectory() as root, Trajectory(root).span('action', 'tap_text'):
            pass

    def test_vision_rows_become_screen_pixels(self):
        rows = run.ocr_pixels([{'text': '25', 'confidence': .5, 'bounds': [.475, .2412, .5254, .2574]}, {'text': 'bad'}], 1220, 2712)
        self.assertEqual(rows, [{'text': '25', 'confidence': .5, 'box': [580, 654, 641, 698]}])


class UsageTests(unittest.TestCase):
    def test_tokens_are_read_from_both_reply_shapes_and_summed_per_task(self):
        dashscope = SimpleNamespace(raw={'usage': {'prompt_tokens': 12000, 'completion_tokens': 80, 'prompt_tokens_details': {'cached_tokens': 9000}}})
        astra = SimpleNamespace(raw=SimpleNamespace(usage=SimpleNamespace(input_tokens=19607, cached_input_tokens=15872, output_tokens=69,
                                                                            prompt_tokens=None, completion_tokens=None, prompt_tokens_details=None)))
        self.assertEqual(run.call_usage(dashscope), {'inputTokens': 12000, 'cachedInputTokens': 9000, 'outputTokens': 80})
        self.assertEqual(run.call_usage(astra), {'inputTokens': 19607, 'cachedInputTokens': 15872, 'outputTokens': 69})
        self.assertIsNone(run.call_usage(SimpleNamespace(raw={})))
        first, second = run.call_usage(dashscope), run.call_usage(astra)
        # Each call appears as a start and an end row; the span mutates the start dict, so both carry usage (2026-11-23 bug).
        trace = SimpleNamespace(rows=[{'name': 'achat', 'event': 'start', 'usage': first}, {'name': 'achat', 'event': 'end', 'usage': first},
                                      {'name': 'achat', 'event': 'start', 'usage': second}, {'name': 'achat', 'event': 'end', 'usage': second},
                                      {'name': 'get_state', 'event': 'end'}, {'name': 'achat', 'event': 'end'}])
        self.assertEqual(run.run_usage(trace), {'modelCalls': 2, 'inputTokens': 31607, 'cachedInputTokens': 24872, 'outputTokens': 149})
        self.assertIsNone(run.run_usage(SimpleNamespace(rows=[])))

    def test_task_cost_prices_cached_input_separately_and_skips_unpriced_models(self):
        usage = {'modelCalls': 10, 'inputTokens': 200_000, 'cachedInputTokens': 120_000, 'outputTokens': 1_000}
        # kimi-k3.1-pro: 80k fresh × 13 + 120k cached × 1.3 + 1k out × 68, per million tokens
        self.assertEqual(run.task_cost(usage, 'kimi-k3.1-pro'), round((80_000*13 + 120_000*1.3 + 1_000*68) / 1e6, 4))
        self.assertIsNone(run.task_cost(usage, 'qwen4-max'))
        self.assertIsNone(run.task_cost(usage, 'gpt-6.2-astra'))
        self.assertIsNone(run.task_cost(None, 'kimi-k3.1-pro'))


class RealScreenshotTests(unittest.IsolatedAsyncioTestCase):
    async def test_ocr_tools_need_a_real_screenshot(self):
        import io
        from PIL import Image
        def png(w, h):
            out = io.BytesIO(); Image.new('RGB', (w, h)).save(out, 'PNG'); return out.getvalue()
        for shot, expected in ((png(1, 1), False), (png(1220, 2712), True)):   # the bench's PRIVATE_IMAGE, a phone frame
            self.assertEqual(await run.real_screenshots(Mock(screenshot=AsyncMock(return_value=shot))), expected)
        self.assertFalse(await run.real_screenshots(Mock(screenshot=AsyncMock(side_effect=RuntimeError('no frame')))))


class HiddenDisplayFallbackTests(unittest.IsolatedAsyncioTestCase):
    async def test_hidden_only_retry_does_not_use_main_screen_on_stale_app(self):
        from portal_availability import PortalReadFailure
        req = {'scenario': 'nearby_restaurants', 'virtualDisplay': True, 'requireVirtualDisplay': True, '_hiddenDisplay': True}
        with patch('run.execute', AsyncMock(side_effect=PortalReadFailure('/state_full', 'stale'))) as execute:
            with self.assertRaisesRegex(run.DeviceConnectionError, '未切到手机主屏'):
                await run.run_with_fallback(req, None)
        execute.assert_awaited_once()

    async def test_unresponsive_app_on_hidden_display_reruns_on_the_main_screen(self):
        from portal_availability import PortalReadFailure
        calls = []
        async def execute(req, trace):
            calls.append(dict(req))
            if req.get('virtualDisplay'):
                req['_hiddenDisplay'] = True
                raise PortalReadFailure('/state_full', 'stale')
            return {'status': 'preview_ready'}
        req = {'scenario': 'nearby_restaurants', 'virtualDisplay': True}
        with patch('run.execute', execute):
            self.assertEqual((await run.run_with_fallback(req, None))['status'], 'preview_ready')
        self.assertEqual([c.get('virtualDisplay') for c in calls], [True, False])
        self.assertNotIn('_hiddenDisplay', calls[1])

    async def test_other_failures_and_main_screen_runs_are_not_repeated(self):
        from portal_availability import PortalReadFailure
        for req, error in (({'scenario': 'nearby_restaurants', 'virtualDisplay': True}, PortalReadFailure('/state_full', 'validate')),
                           ({'scenario': 'nearby_restaurants'}, PortalReadFailure('/state_full', 'stale')),
                           ({'scenario': 'meituan_booking', 'virtualDisplay': True}, PortalReadFailure('/state_full', 'stale'))):
            calls = []
            async def execute(r, trace, error=error):
                calls.append(r)
                if r.get('virtualDisplay'): r['_hiddenDisplay'] = True
                raise error
            with patch('run.execute', execute), self.assertRaises(PortalReadFailure):
                await run.run_with_fallback(dict(req), None)
            self.assertEqual(len(calls), 1)


class VisionInputTests(unittest.IsolatedAsyncioTestCase):
    def test_every_trace_name_run_uses_is_registered(self):
        # tap_point went out unregistered and every coordinate tap ended the run (2026-11-29).
        import re
        from mobile_trace import NAMES, PHASES
        with open(run.__file__, encoding='utf-8') as f: source = f.read()
        spans = set(re.findall(r"span\(\s*['\"](\w+)['\"]\s*,\s*['\"](\w+)['\"]", source))
        actions = set(re.findall(r"\.action\([^)]*?,\s*['\"](\w+)['\"]\)", source))
        self.assertIn('tap_point', actions)
        self.assertEqual([s for s in spans if s[0] not in PHASES or s[1] not in NAMES], [])
        self.assertEqual(sorted(actions - NAMES), [])

    def test_a_placeholder_screenshot_reaches_the_model_as_a_note(self):
        import io
        from PIL import Image
        from llama_index.core.base.llms.types import ImageBlock, TextBlock
        from private_input import PRIVATE_IMAGE
        real = io.BytesIO()
        Image.new('RGB', (64, 128)).save(real, format='PNG')
        block = run.model_image_block(ImageBlock, TextBlock)
        self.assertIsInstance(block(image=PRIVATE_IMAGE), TextBlock)
        self.assertEqual(block(image=PRIVATE_IMAGE).text, run.SCREENSHOT_UNAVAILABLE)
        self.assertIsInstance(block(image=real.getvalue()), ImageBlock)

    async def test_a_filtered_screenshot_is_dropped_and_the_call_sent_once_more(self):
        from llama_index.core.base.llms.types import ChatMessage, ImageBlock, TextBlock
        import io
        from PIL import Image
        png = io.BytesIO()
        Image.new('RGB', (64, 128)).save(png, format='PNG')
        messages = [ChatMessage(role='user', blocks=[TextBlock(text='任务'), ImageBlock(image=png.getvalue())])]
        seen = []
        async def original(llm, msgs, **kwargs):
            seen.append([type(b).__name__ for b in msgs[0].blocks])
            if len(seen) == 1:
                raise RuntimeError("Error code: 400 - {'error': {'code': 'data_inspection_failed'}}")
            return 'ok'
        trace = Mock()
        trace.span.return_value.__enter__ = Mock(return_value=None)
        trace.span.return_value.__exit__ = Mock(return_value=False)
        self.assertEqual(await run.traced_inference_call(original, trace, 'llm', messages), 'ok')
        self.assertEqual(seen, [['TextBlock', 'ImageBlock'], ['TextBlock', 'TextBlock']])
        self.assertEqual(type(messages[0].blocks[1]).__name__, 'ImageBlock')  # the agent's own history is untouched

    async def test_a_second_filter_refusal_is_not_retried_forever(self):
        calls = []
        async def original(llm, msgs, **kwargs):
            calls.append(1)
            raise RuntimeError('data_inspection_failed')
        trace = Mock()
        trace.span.return_value.__enter__ = Mock(return_value=None)
        trace.span.return_value.__exit__ = Mock(return_value=False)
        with patch('mobilerun.agent.utils.inference._is_permanent_http_client_error', return_value=True):
            with self.assertRaises(RuntimeError):
                await run.traced_inference_call(original, trace, 'llm', [])
        self.assertEqual(len(calls), 2)

    async def test_connection_error_retries_with_progressive_backoff_and_resets_client(self):
        from pathlib import Path
        from tempfile import TemporaryDirectory
        from mobile_trace import Trajectory

        class APIConnectionError(Exception):
            pass

        class RemoteProtocolError(Exception):
            pass

        closed = []

        class FakeClient:
            async def aclose(self):
                closed.append(1)

        class FakeLLM:
            def __init__(self):
                self._aclient = FakeClient()

        llm = FakeLLM()
        calls = []
        sleeps = []

        async def original(arg_llm, *args, **kwargs):
            if arg_llm._aclient is None:
                arg_llm._aclient = FakeClient()
            calls.append((len(calls) + 1, arg_llm._aclient))
            if len(calls) <= 3:
                try:
                    raise RemoteProtocolError('https://private.invalid/v1 token=secret123')
                except RemoteProtocolError as inner:
                    raise APIConnectionError('Connection error.') from inner
            return 'recovered-ok'

        async def fake_sleep(sec):
            sleeps.append(sec)

        with TemporaryDirectory() as root:
            trace = Trajectory(root, '12345678-1234-5678-1234-567812345678')
            with patch('asyncio.sleep', fake_sleep):
                result = await run.traced_inference_call(original, trace, llm, [])
            self.assertEqual(result, 'recovered-ok')
            self.assertEqual(len(calls), 4)
            self.assertEqual(sleeps, [2.0, 5.0, 10.0])
            self.assertEqual(len(closed), 3)
            self.assertIsNotNone(llm._aclient)
            self.assertEqual(len({id(c[1]) for c in calls}), 4)
            raw_jsonl = Path(root, 'trajectory.jsonl').read_text(encoding='utf-8')
            self.assertIn('"reasonCode": "provider_connection_error"', raw_jsonl)
            self.assertIn('"errorCause": "APIConnectionError -> RemoteProtocolError"', raw_jsonl)
            self.assertNotIn('private.invalid', raw_jsonl)
            self.assertNotIn('secret123', raw_jsonl)

    async def test_connection_error_exhausts_schedule_and_raises_sanitized_error(self):
        from pathlib import Path
        from tempfile import TemporaryDirectory
        from mobile_trace import Trajectory

        class APIConnectionError(Exception):
            pass

        class RemoteProtocolError(Exception):
            pass

        class FakeClient:
            async def aclose(self):
                return None

        class FakeLLM:
            def __init__(self):
                self._aclient = FakeClient()

        llm = FakeLLM()
        calls = []
        sleeps = []

        async def original(arg_llm, *args, **kwargs):
            calls.append(1)
            try:
                raise RemoteProtocolError('secret-phone-13800138000')
            except RemoteProtocolError as inner:
                raise APIConnectionError('Connection error.') from inner

        async def fake_sleep(sec):
            sleeps.append(sec)

        with TemporaryDirectory() as root:
            trace = Trajectory(root, '12345678-1234-5678-1234-567812345678')
            with patch('asyncio.sleep', fake_sleep):
                with self.assertRaises(ConnectionError) as ctx:
                    await run.traced_inference_call(original, trace, llm, [])
            self.assertIn('APIConnectionError -> RemoteProtocolError', str(ctx.exception))
            self.assertIn('重试 5 次均未恢复', str(ctx.exception))
            self.assertNotIn('13800138000', str(ctx.exception))
            self.assertEqual(len(calls), 5)
            self.assertEqual(sleeps, [2.0, 5.0, 10.0, 20.0])
            raw_jsonl = Path(root, 'trajectory.jsonl').read_text(encoding='utf-8')
            self.assertNotIn('13800138000', raw_jsonl)

    async def test_non_connection_transient_error_keeps_default_retry_schedule(self):
        from tempfile import TemporaryDirectory
        from mobile_trace import Trajectory

        calls = []
        sleeps = []

        async def original(*args, **kwargs):
            calls.append(1)
            raise RuntimeError('429')

        async def fake_sleep(sec):
            sleeps.append(sec)

        with TemporaryDirectory() as root:
            trace = Trajectory(root, '12345678-1234-5678-1234-567812345678')
            with patch('asyncio.sleep', fake_sleep):
                with self.assertRaises(RuntimeError):
                    await run.traced_inference_call(original, trace, 'llm', [], retries=3, delay=1.0)
            self.assertEqual(len(calls), 3)
            self.assertEqual(sleeps, [1.0, 2.0])

    def test_model_image_block_compresses_large_png_to_jpeg_keeping_dimensions(self):
        import io, random
        from PIL import Image
        from llama_index.core.base.llms.types import ImageBlock, TextBlock
        # Generate a deterministic noisy image where JPEG is much smaller than lossless PNG.
        rng = random.Random(42)
        im = Image.frombytes('RGB', (360, 800), rng.randbytes(360 * 800 * 3))
        buf = io.BytesIO()
        im.save(buf, format='PNG')
        png_bytes = buf.getvalue()
        block = run.model_image_block(ImageBlock, TextBlock)
        result = block(image=png_bytes)
        self.assertIsInstance(result, ImageBlock)
        self.assertEqual(result.image_mimetype, 'image/jpeg')
        out_bytes = result.resolve_image().read()
        self.assertLess(len(out_bytes), len(png_bytes))
        with Image.open(io.BytesIO(out_bytes)) as decoded:
            self.assertEqual(decoded.format, 'JPEG')
            self.assertEqual(decoded.size, (360, 800))

    async def test_screenshot_cache_reuses_same_page_and_respects_actions_changes_ttl_and_privacy(self):
        import io
        from PIL import Image
        from private_input import PRIVATE_IMAGE

        def make_png(color):
            buf = io.BytesIO()
            Image.new('RGB', (64, 128), color).save(buf, format='PNG')
            return buf.getvalue()

        tree_a = {'phone_state': {'packageName': 'com.sankuai.meituan', 'activityName': ''},
                  'a11y_tree': {'text': '搜索', 'children': []}}
        tree_b = {'phone_state': {'packageName': 'com.sankuai.meituan', 'activityName': ''},
                  'a11y_tree': {'text': '结果页', 'children': []}}
        tree_private = {'phone_state': {'packageName': 'com.sankuai.meituan', 'activityName': ''},
                        'a11y_tree': {'text': '手机号', 'isEditable': True, 'children': []}}

        now = [100.0]
        raw_calls = []
        tree_calls = []
        spans = []

        class FakeDriver:
            def __init__(self):
                self.current_tree = tree_a
                self.frame = make_png((10, 20, 30))
                self.taps = 0

            async def get_ui_tree(self, filter=True):
                tree_calls.append(filter)
                return self.current_tree

            async def screenshot(self):
                raw_calls.append(1)
                return self.frame

            async def tap(self, x, y):
                self.taps += 1

        class FakePrivate:
            def __init__(self, driver):
                self.driver = driver
                self.protected = False
                self.last_clean_tree = None
                self.screenshot_changed = False
                self.marked = 0

            def fields(self, data):
                return [('phone', 'phone', False)] if data is tree_private else []

            def mark(self, phone):
                self.protected = True
                self.last_clean_tree = None
                self.marked += 1

            def guard_screenshots(self):
                original = self.driver.screenshot
                async def guarded(*args, **kwargs):
                    if self.protected:
                        self.last_clean_tree = None
                        return PRIVATE_IMAGE
                    data = await self.driver.get_ui_tree(filter=False)
                    if self.fields(data):
                        self.mark(data['phone_state'])
                        self.screenshot_changed = True
                        return PRIVATE_IMAGE
                    img = await original(*args, **kwargs)
                    after = await self.driver.get_ui_tree(filter=False)
                    if self.fields(after):
                        self.mark(after['phone_state'])
                        self.screenshot_changed = True
                        return PRIVATE_IMAGE
                    self.last_clean_tree = after
                    return img
                self.driver.screenshot = guarded

        class FakeTrace:
            def span(self, phase, name):
                spans.append((phase, name))
                class Ctx:
                    def __enter__(self): return self
                    def __exit__(self, *a): return False
                return Ctx()

        driver = FakeDriver()
        priv = FakePrivate(driver)
        priv.guard_screenshots()
        latch = run.SafetyLatch()
        cache = run.ScreenshotCache(driver, priv, latch, trace=FakeTrace(), ttl_sec=20.0, clock=lambda: now[0]).install()

        # 1. First call captures and records a trace span.
        f1 = await driver.screenshot()
        self.assertEqual(len(raw_calls), 1)
        self.assertEqual(spans, [('observe', 'screenshot')])

        # 2. Reuse with known_tree (snapshot path): 0 extra screencap, 0 extra get_ui_tree, 0 nested span.
        trees_before = len(tree_calls)
        f2 = await cache.capture(known_tree=tree_a, inside_span=True)
        self.assertEqual(f2, f1)
        self.assertEqual(len(raw_calls), 1)
        self.assertEqual(len(tree_calls), trees_before)
        self.assertEqual(len(spans), 1)

        # 3. Reuse via driver.screenshot() (FastAgent step 1 after real_screenshots): verifies UI tree once, 0 screencap.
        f3 = await driver.screenshot()
        self.assertEqual(f3, f1)
        self.assertEqual(len(raw_calls), 1)
        self.assertEqual(len(tree_calls), trees_before + 1)

        # 4. fresh=True bypasses cache.
        driver.frame = make_png((40, 50, 60))
        f4 = await cache.capture(known_tree=tree_a, fresh=True, inside_span=True)
        self.assertEqual(len(raw_calls), 2)
        self.assertEqual(f4, driver.frame)

        # 5. UI tree change triggers fresh capture even within epoch & TTL.
        driver.current_tree = tree_b
        driver.frame = make_png((70, 80, 90))
        f5 = await cache.capture(known_tree=tree_b, inside_span=True)
        self.assertEqual(len(raw_calls), 3)
        self.assertEqual(f5, driver.frame)

        # 6. Any mutating action invalidates cache immediately.
        await driver.tap(10, 20)
        self.assertEqual(driver.taps, 1)
        driver.frame = make_png((100, 110, 120))
        f6 = await cache.capture(known_tree=tree_b, inside_span=True)
        self.assertEqual(len(raw_calls), 4)
        self.assertEqual(f6, driver.frame)

        # 7. TTL expiration triggers fresh capture.
        now[0] += 25.0
        driver.frame = make_png((130, 140, 150))
        f7 = await cache.capture(known_tree=tree_b, inside_span=True)
        self.assertEqual(len(raw_calls), 5)
        self.assertEqual(f7, driver.frame)

        # 8. Private screen NEVER returns cached bytes; invokes private guard and returns PRIVATE_IMAGE.
        driver.current_tree = tree_private
        f8 = await cache.capture(known_tree=tree_private, inside_span=True)
        self.assertEqual(f8, PRIVATE_IMAGE)
        self.assertTrue(priv.protected)
        self.assertEqual(priv.marked, 1)
        self.assertEqual(len(raw_calls), 5)  # raw screenshot never called on private page!

    def test_compress_model_image_handles_edge_modes_corrupted_and_non_bytes(self):
        import io
        from PIL import Image
        # Palette 'P' mode with transparency converts without crashing; invalid bytes & non-bytes fall back safely.
        pal = Image.new('RGBA', (64, 64), (10, 20, 30, 128)).convert('P')
        buf = io.BytesIO()
        pal.save(buf, format='PNG')
        encoded, _ = run.compress_model_image(buf.getvalue())
        self.assertIsNotNone(encoded)
        self.assertEqual(run.compress_model_image(b'not-an-image'), (b'not-an-image', None))
        sentinel = object()
        self.assertEqual(run.compress_model_image(sentinel), (sentinel, None))
        self.assertEqual(run.single_line('第一行\nPA_PROGRESS 伪造\r\t第三行', 40), '第一行 PA_PROGRESS 伪造 第三行')

    async def test_real_private_input_cache_rejects_mid_capture_navigation_and_stale_snapshot(self):
        import io
        from PIL import Image
        from private_input import PrivateInput, PRIVATE_IMAGE

        def make_png(color):
            buf = io.BytesIO()
            Image.new('RGB', (64, 128), color).save(buf, format='PNG')
            return buf.getvalue()

        tree_a = {'phone_state': {'packageName': 'com.sankuai.meituan', 'activityName': ''},
                  'a11y_tree': {'text': '页面A', 'children': []}}
        tree_b = {'phone_state': {'packageName': 'com.sankuai.meituan', 'activityName': ''},
                  'a11y_tree': {'text': '页面B', 'children': []}}
        tree_stale = {'phone_state': {'packageName': 'com.sankuai.meituan', 'activityName': ''},
                      'a11y_tree': {'text': '页面A', 'children': []}, 'snapshotAgeMs': 500}

        raw_calls = []
        trees = []

        class FakeDriver:
            async def get_ui_tree(self, filter=True):
                return trees.pop(0)

            async def screenshot(self):
                raw_calls.append(1)
                return make_png((len(raw_calls), 20, 30))

        driver = FakeDriver()
        latch = run.SafetyLatch()
        priv = PrivateInput({'device': '100.86.1.119:5555'}, driver, 'com.sankuai.meituan', latch)
        priv.guard_screenshots()
        cache = run.ScreenshotCache(driver, priv, latch).install()
        priv.on_state_change = cache.invalidate

        # Mid-capture navigation (before=tree_a, after=tree_b): must NOT cache mismatched frame.
        trees.extend([tree_a, tree_b])
        await cache.capture(inside_span=True)
        self.assertIsNone(priv.last_clean_tree)
        self.assertIsNone(cache._entry)
        self.assertEqual(len(raw_calls), 1)

        # Stable capture caches, then stale snapshotAgeMs tree must NOT hit cache.
        trees.extend([tree_a, tree_a])
        first = await cache.capture(inside_span=True)
        self.assertEqual(len(raw_calls), 2)
        self.assertIsNotNone(cache._entry)
        self.assertIsNone(run.ui_tree_fingerprint(tree_stale))

        # SafetyLatch.action invalidates cache even without a driver method wrapper.
        latch.on_action = cache.invalidate
        await latch.action(lambda: asyncio.sleep(0))
        self.assertIsNone(cache._entry)
        trees.extend([tree_a, tree_a])
        second = await cache.capture(known_tree=tree_a, inside_span=True)
        self.assertNotEqual(second, first)
        self.assertEqual(len(raw_calls), 3)

        # PrivateInput.release_if_safe / on_state_change invalidates cache; GuiVerification wait invalidates too.
        self.assertIsNotNone(cache._entry)
        priv.on_state_change()
        self.assertIsNone(cache._entry)

    async def test_screenshot_cache_measures_ttl_after_capture_and_tolerates_minor_ticker_ticks(self):
        import io
        from PIL import Image
        from private_input import PrivateInput, PRIVATE_IMAGE

        def make_png(color):
            buf = io.BytesIO()
            Image.new('RGB', (64, 128), color).save(buf, format='PNG')
            return buf.getvalue()

        def make_rich_tree(countdown='04:12', pkg='com.sankuai.meituan', activity='SearchActivity', extra_banner='限时特惠', extra_edit=False):
            children = [
                {'className': 'android.widget.TextView', 'resourceId': f'item_{i}', 'bounds': f'[0,{i*80}][540,{(i+1)*80}]',
                 'clickable': True, 'editable': False, 'text': f'商品候选 {i} · {countdown}' if i == 0 else f'商品候选 {i}',
                 'contentDescription': '', 'children': []}
                for i in range(16)
            ]
            children.append({'className': 'android.widget.TextView', 'resourceId': 'banner', 'bounds': '[0,10][540,60]',
                             'clickable': False, 'editable': False, 'text': extra_banner, 'contentDescription': '', 'children': []})
            if extra_edit:
                children.append({'className': 'android.widget.EditText', 'resourceId': 'pwd_input', 'bounds': '[20,200][500,260]',
                                 'clickable': True, 'editable': True, 'text': '密码', 'contentDescription': '', 'children': []})
            return {'phone_state': {'packageName': pkg, 'activityName': activity},
                    'a11y_tree': {'className': 'android.widget.FrameLayout', 'resourceId': 'root', 'bounds': '[0,0][540,1200]',
                                  'clickable': False, 'editable': False, 'text': '', 'contentDescription': '', 'children': children}}

        now = [100.0]
        raw_calls = []
        trees = []

        class SlowFakeDriver:
            async def get_ui_tree(self, filter=True):
                return trees.pop(0)

            async def screenshot(self):
                raw_calls.append(1)
                now[0] += 25.0  # Simulate a 25s wireless DERP screencap.
                return make_png((len(raw_calls), 20, 30))

        driver = SlowFakeDriver()
        latch = run.SafetyLatch()
        priv = PrivateInput({'device': '100.86.1.119:5555'}, driver, 'com.sankuai.meituan', latch)
        priv.guard_screenshots()
        cache = run.ScreenshotCache(driver, priv, latch, clock=lambda: now[0]).install()
        priv.on_state_change = cache.invalidate

        # 1. Slow 25s screencap completes with a minor 1-node banner tick mid-capture: still caches!
        t1_before = make_rich_tree(countdown='04:12', extra_banner='限时特惠A')
        t1_after = make_rich_tree(countdown='04:11', extra_banner='限时特惠B')
        trees.extend([t1_before, t1_after])
        f1 = await cache.capture(inside_span=True)
        self.assertEqual(len(raw_calls), 1)
        self.assertIsNotNone(cache._entry)

        # 2. Model spends 25s (50s total since capture start, 25s since capture finish <= 90s TTL) & ticker ticks again: cache hit!
        now[0] += 25.0
        t1_later = make_rich_tree(countdown='04:10', extra_banner='限时特惠C')
        f2 = await cache.capture(known_tree=t1_later, inside_span=True)
        self.assertEqual(f2, f1)
        self.assertEqual(len(raw_calls), 1)

        # 3. Activity navigation changes must miss cache even when >=15 nodes stay identical.
        t_nav = make_rich_tree(countdown='04:10', activity='DetailActivity')
        trees.extend([t_nav, t_nav])
        await cache.capture(known_tree=t_nav, inside_span=True)
        self.assertEqual(len(raw_calls), 2)

        # 4. Large scroll/layout change (>=15% node diff) must miss cache.
        t_scrolled = make_rich_tree(countdown='04:10', activity='DetailActivity')
        for j in range(6):
            t_scrolled['a11y_tree']['children'][j]['text'] = f'新列表商品 {j}'
        trees.extend([t_scrolled, t_scrolled])
        await cache.capture(known_tree=t_scrolled, inside_span=True)
        self.assertEqual(len(raw_calls), 3)

        # 5. Private editable field raises PrivateHandoff, marks protected, clears cache, and never invokes raw screenshot.
        t_priv = make_rich_tree(countdown='04:10', activity='DetailActivity', extra_edit=True)
        trees.append(t_priv)
        with self.assertRaises(run.PrivateHandoff):
            await cache.capture(known_tree=t_priv, inside_span=True)
        self.assertTrue(priv.protected)
        self.assertIsNone(cache._entry)
        self.assertEqual(len(raw_calls), 3)


class CrossAppAndTwoPhaseRunTests(unittest.IsolatedAsyncioTestCase):
    async def test_resolve_switch_apps_supports_names_and_enforces_guest_allowlist(self):
        class Driver:
            async def get_apps(self, include_system=True):
                return [
                    {'package': 'com.sankuai.meituan', 'label': '美团'},
                    {'package': 'com.taobao.taobao', 'label': '淘宝'},
                    {'package': 'com.tencent.mm', 'label': '微信'},
                ]

        pkgs = await run.resolve_switch_apps(
            Driver(),
            {'switchAppNames': ['淘宝']},
            'com.sankuai.meituan',
        )
        self.assertEqual(pkgs, ['com.sankuai.meituan', 'com.taobao.taobao'])

        with self.assertRaisesRegex(ValueError, '邀请码不能使用该应用'):
            await run.resolve_switch_apps(
                Driver(),
                {'switchAppNames': ['淘宝'], 'allowedPackages': ['com.sankuai.meituan']},
                'com.sankuai.meituan',
            )

    async def test_commit_action_validates_write_action_and_ocr_gate(self):
        with TemporaryDirectory() as root:
            with self.assertRaisesRegex(ValueError, 'writeAction'):
                await run.execute({
                    'artifactDir': root,
                    'device': 'http://fixture.invalid:8080',
                    'scenario': 'generic_mobile',
                    'appName': '美团',
                    'mode': 'commit_action',
                })

        row = {'text': '加入购物车', 'confidence': 0.99, 'box': [100, 100, 300, 160]}
        self.assertEqual(run.check_ocr_tap(row, [row], [], write_action='add_to_cart'), (200, 130))
        with self.assertRaises(run.PolicyRejection):
            run.check_ocr_tap({'text': '立即支付', 'confidence': 0.99, 'box': [100, 100, 300, 160]}, [], [], write_action='checkout_preview')

        send_row = {'text': '发送', 'confidence': 0.99, 'box': [100, 100, 300, 160]}
        self.assertEqual(run.check_ocr_tap(send_row, [send_row], [], write_action='send_wechat_message'), (200, 130))
        self.assertTrue(run.is_write_commit_control({'text': '发送'}, 'send_wechat_message'))
        self.assertFalse(run.is_write_commit_control({'text': '确认'}, 'send_wechat_message'))
        with self.assertRaises(run.PolicyRejection):
            run.check_ocr_tap(send_row, [send_row], [], write_action='add_to_cart')
        for blocked in ('转账', '红包', '发朋友圈', '立即支付', '删除'):
            allowed, _ = run.write_action_allowed({'text': blocked}, 'send_wechat_message')
            self.assertFalse(allowed, blocked)

        preview_goal = run.build_generic_goal(
            {'goal': '在微信给PC发消息说七点回家吃饭', 'preparingWrite': True},
            commit_mode=False,
            write_action='send_wechat_message',
        )
        self.assertIn('微信发信一阶段核对', preview_goal)
        self.assertIn('禁止输入正文或点击「发送」', preview_goal)
        commit_goal = run.build_generic_goal(
            {'goal': '在微信给PC发消息说七点回家吃饭'},
            commit_mode=True,
            write_action='send_wechat_message',
        )
        self.assertIn('二阶段微信发信已授权', commit_goal)
        self.assertIn('严禁重复发送', commit_goal)

    def test_nearest_meituan_search_respects_count_budget_and_other_rankings(self):
        req = {'appName': '美团', 'goal': '离我最近的五家评分4.5分以上的粤菜，人均100块钱左右'}
        goal = run.build_generic_goal(req)
        self.assertIn('先点「综合排序」→「离我最近」', goal)
        self.assertIn('100左右不要选100–300', goal)
        self.assertIn('用户指定候选数量时以指定数量为准', goal)
        self.assertNotIn('这是美团距离排序', run.build_generic_goal(req, commit_mode=True))
        self.assertFalse(run.nearest_meituan_search({**req, 'appName': '大众点评'}))
        self.assertFalse(run.nearest_meituan_search({**req, 'goal': '美团附近评分最高的粤菜馆'}))
        self.assertFalse(run.nearest_meituan_search({**req, 'goal': '餐厅最近一周的差评'}))

    def test_meituan_unsorted_list_prevents_wasted_scroll_without_clicking(self):
        from types import SimpleNamespace
        prefix = 'com.sankuai.meituan:id/'
        sort = dict(index=10, resourceId=prefix+'filter_name', text='综合排序')
        ui = SimpleNamespace(phone_state={'packageName': 'com.sankuai.meituan'}, elements=[sort])
        self.assertIn('第 10 项', run.meituan_sort_hint(ui))
        self.assertFalse(run.meituan_sort_hint(ui, sort))
        self.assertFalse(run.meituan_sort_hint(ui, dict(index=9, resourceId=prefix+'filter_container')))
        self.assertTrue(run.meituan_sort_hint(ui, dict(index=11, resourceId=prefix+'filter_container')))
        self.assertTrue(run.meituan_sort_hint(ui, dict(index=16, resourceId=prefix+'jyw')))
        ui.elements.append(dict(index=7, resourceId=prefix+'text', text='离我最近'))
        self.assertIn('第 7 项', run.meituan_sort_hint(ui))
        sort['text'] = '离我最近'
        self.assertFalse(run.meituan_sort_hint(ui))
        sort.update(text='综合排序', visible=False)
        self.assertFalse(run.meituan_sort_hint(ui))
        sort['visible'] = True
        ui.phone_state['packageName'] = 'other'
        self.assertFalse(run.meituan_sort_hint(ui))

    def test_build_generic_goal_adds_early_convergence_only_for_readonly_mode(self):
        from PIL import Image
        import io
        black_buf = io.BytesIO()
        Image.new('RGB', (16, 16), (0, 0, 0)).save(black_buf, format='PNG')
        self.assertTrue(run.is_black_screenshot(black_buf.getvalue()))
        lit_buf = io.BytesIO()
        Image.new('RGB', (16, 16), (12, 34, 56)).save(lit_buf, format='PNG')
        self.assertFalse(run.is_black_screenshot(lit_buf.getvalue()))

        readonly_goal = run.build_generic_goal({'goal': '搜索一次性内裤5条装'})
        self.assertIn('一旦找到 2–3 个满足条件', readonly_goal)
        self.assertIn('不得提交申请或订单', readonly_goal)
        self.assertIn('在这下车', readonly_goal)

        commit_goal = run.build_generic_goal(
            {'goal': '加入购物车'},
            commit_mode=True,
            write_action='add_to_cart',
        )
        self.assertIn('二阶段受限写入已审批', commit_goal)
        self.assertIn('只允许执行“加入购物车”', commit_goal)
        self.assertNotIn('一旦找到 2–3 个满足条件', commit_goal)
        self.assertNotIn('在这下车', commit_goal)

    def test_lookup_error_preserves_partial_result_without_leaking_private_evidence(self):
        import io
        import json
        from types import SimpleNamespace

        async def fail_with_partial(req, trace):
            req['_lookup'] = SimpleNamespace(evidence=lambda: '已查到地铁49分钟，打车预估45元。')
            raise RuntimeError('Portal 读取中断')

        with TemporaryDirectory() as tmp:
            request = json.dumps({'artifactDir': tmp, 'device': 'fixture', 'timeoutSec': 1})
            response = io.StringIO()
            with (patch.object(run, 'run_with_fallback', fail_with_partial),
                  patch('mac_power.hold_awake', return_value=None),
                  patch('mac_power.note_sleep'),
                  patch('portal_connection.bypass_proxy_for_loopback'),
                  patch('run.os.umask'),
                  patch('sys.stdin', io.StringIO(request)),
                  patch('sys.stdout', response)):
                self.assertEqual(run.main(), 1)
            res = json.loads(response.getvalue().split('PA_RESULT ')[1])
            self.assertEqual(res['status'], 'error')
            self.assertEqual(res['partialResult'], '已查到地铁49分钟，打车预估45元。')
            self.assertIn('后续页面读取中断', res['summary'])
            self.assertIn('Portal 读取中断', res['summary'])

    def test_build_pause_context_and_barrier_filtering(self):
        from types import SimpleNamespace
        ui = SimpleNamespace(
            phone_state={'packageName': 'com.jingdong.app.mall', 'currentApp': ''},
            formatted_text='当前页面：京东验证\n验证码 123456\n请拖动滑块',
            elements=[
                {'text': '验证码 13800138000', 'contentDescription': ''},
                {'text': '京东验证', 'contentDescription': ''},
            ],
        )
        ctx = run.build_pause_context(
            ui,
            kind='human_verification',
            planned_apps=['淘宝', '京东', '拼多多'],
            visited_apps=['淘宝'],
            fallback_app='淘宝',
        )
        self.assertEqual(ctx['pausedApp'], '京东')
        self.assertEqual(ctx['pausedBarrier'], '京东验证')
        self.assertEqual(ctx['visitedApps'], ['淘宝', '京东'])
        self.assertEqual(ctx['remainingApps'], ['拼多多'])
        self.assertIn('「京东」触发了「京东验证」', ctx['summary'])
        self.assertIn('已查看：淘宝；待查：拼多多', ctx['summary'])
        self.assertNotIn('13800138000', ctx['summary'])
        self.assertNotIn('123456', ctx['summary'])

        login_ui = SimpleNamespace(
            phone_state={'packageName': 'com.taobao.taobao', 'currentApp': '淘宝'},
            formatted_text='请登录后继续操作',
            elements=[{'text': '短信验证码登录', 'contentDescription': ''}],
        )
        login_ctx = run.build_pause_context(
            login_ui,
            kind='login_wall',
            planned_apps=['淘宝', '京东'],
            visited_apps=['淘宝'],
            fallback_app='淘宝',
        )
        self.assertEqual(login_ctx['pausedApp'], '淘宝')
        self.assertEqual(login_ctx['pausedBarrier'], '短信验证码登录')
        self.assertIn('「淘宝」需要登录账号后才能继续', login_ctx['summary'])
        self.assertIn('待查：京东', login_ctx['summary'])

    def test_deadlock_detector_triggers_on_repeat_query_swipe_streak_and_stagnant_state(self):
        from types import SimpleNamespace
        ui_a = SimpleNamespace(phone_state={'packageName': 'com.autonavi.minimap', 'activityName': 'Search'}, formatted_text='搜索结果 暂无匹配')
        ui_b = SimpleNamespace(phone_state={'packageName': 'com.autonavi.minimap', 'activityName': 'Search'}, formatted_text='搜索结果 下一页')

        # 1. Repeated identical search query >= 3 triggers DeadlockDetected
        d1 = run.DeadlockDetector()
        d1.record(ui_a, 'type', typed_text='珠港三马路')
        d1.record(ui_b, 'type', typed_text='珠港三马路')
        with self.assertRaises(run.DeadlockDetected) as cm:
            d1.record(ui_a, 'type', typed_text='珠港三马路')
        self.assertIn('珠港三马路', str(cm.exception))

        # 2. Blind swipe streak >= 6 triggers DeadlockDetected
        d2 = run.DeadlockDetector()
        for i in range(5):
            d2.record(SimpleNamespace(phone_state={'packageName': 'p', 'activityName': 'a'}, formatted_text=f'page {i}'), 'swipe')
        with self.assertRaises(run.DeadlockDetected):
            d2.record(SimpleNamespace(phone_state={'packageName': 'p', 'activityName': 'a'}, formatted_text='page 5'), 'swipe')

        # 3. Stagnant identical UI across >= 5 actions triggers DeadlockDetected,
        #    while differing body after a shared >400-char header must NOT false-trigger.
        d3 = run.DeadlockDetector()
        header = 'A' * 500
        for i in range(6):
            d3.record(SimpleNamespace(phone_state={'packageName': 'p', 'activityName': 'a'}, formatted_text=f'{header} 方案{i}'), 'click')
        d4 = run.DeadlockDetector()
        for _ in range(4):
            d4.record(ui_a, 'click')
        with self.assertRaises(run.DeadlockDetected):
            d4.record(ui_a, 'click')

    def test_on_demand_vision_skips_initial_text_rich_steps_and_enables_later_or_sparse_pages(self):
        from types import SimpleNamespace
        rich_ui = SimpleNamespace(
            phone_state={'packageName': 'com.sankuai.meituan'},
            formatted_text='搜索 美食 外卖',
            elements=[{'text': f'控件{i}', 'contentDescription': ''} for i in range(15)],
        )
        sparse_ui = SimpleNamespace(
            phone_state={'packageName': 'com.sankuai.meituan'},
            formatted_text='图片页',
            elements=[{'text': '返回', 'contentDescription': ''}],
        )
        self.assertFalse(run.should_attach_on_demand_vision(rich_ui, step=1, repeat_action_count=0))
        self.assertTrue(run.should_attach_on_demand_vision(rich_ui, step=3, repeat_action_count=0))
        self.assertTrue(run.should_attach_on_demand_vision(rich_ui, step=1, repeat_action_count=2))
        self.assertTrue(run.should_attach_on_demand_vision(sparse_ui, step=1, repeat_action_count=0))

        calls = []
        block = run.model_image_block(
            lambda *a, **kw: ('img', kw),
            lambda text='': ('txt', text),
            should_send_image=lambda: False,
        )
        out = block(image=b'fake-png')
        self.assertEqual(out[0], 'txt')
        self.assertIn('省略本步截图', out[1])

    async def test_virtual_frame_health_self_heals_once_and_stops_on_two_black_frames_without_caching(self):
        from PIL import Image
        import io
        from types import SimpleNamespace
        from unittest.mock import AsyncMock

        def png(color):
            buf = io.BytesIO()
            Image.new('RGB', (40, 40), color).save(buf, format='PNG')
            return buf.getvalue()

        black = png((0, 0, 0))
        lit = png((20, 40, 60))

        # Case 1: Transient black frame self-heals on first recapture and resets streak
        frames = [black, lit]
        start_app = AsyncMock()
        driver = SimpleNamespace(
            display_id=7,
            screenshot=AsyncMock(side_effect=lambda: frames.pop(0)),
            start_app=start_app,
            get_ui_tree=AsyncMock(return_value={'phone_state': {'packageName': 'com.tencent.mm'}, 'a11y_tree': {}}),
        )
        latch = run.SafetyLatch()
        cache = run.ScreenshotCache(driver, None, latch).install()
        health = run.VirtualFrameHealth(
            driver, latch, package='com.tencent.mm',
            is_opaque=lambda: True, is_protected=lambda: False,
            takeover_cls=run.ManualTakeover, sleep=AsyncMock(),
        )
        cache.on_raw_frame = health.inspect
        got = await cache.capture(for_model=True)
        self.assertEqual(got, lit)
        self.assertEqual(health.consecutive_black_frames, 0)
        start_app.assert_awaited_once_with('com.tencent.mm')

        # Case 2: Persistent black frames never hit ScreenshotCache and trigger ManualTakeover on frame 2
        persistent = [black, black, black]
        driver2 = SimpleNamespace(
            display_id=7,
            screenshot=AsyncMock(side_effect=lambda: persistent.pop(0)),
            start_app=AsyncMock(),
            get_ui_tree=AsyncMock(return_value={'phone_state': {'packageName': 'com.tencent.mm'}, 'a11y_tree': {}}),
        )
        latch2 = run.SafetyLatch()
        cache2 = run.ScreenshotCache(driver2, None, latch2).install()
        health2 = run.VirtualFrameHealth(
            driver2, latch2, package='com.tencent.mm',
            is_opaque=lambda: True, is_protected=lambda: False,
            takeover_cls=run.ManualTakeover, sleep=AsyncMock(),
        )
        cache2.on_raw_frame = health2.inspect
        first = await cache2.capture(for_model=True)
        self.assertEqual(first, black)
        self.assertIsNone(cache2._entry, 'black frame must never be cached')
        self.assertEqual(health2.consecutive_black_frames, 1)
        with self.assertRaises(run.ManualTakeover):
            await cache2.capture(for_model=True)
        with self.assertRaises(run.ManualTakeover):
            latch2.ensure()

    async def test_virtual_frame_health_two_stage_reattach_recovers_and_bounds_takeover(self):
        from PIL import Image
        import io
        from types import SimpleNamespace
        from unittest.mock import AsyncMock

        def png(color):
            buf = io.BytesIO()
            Image.new('RGB', (40, 40), color).save(buf, format='PNG')
            return buf.getvalue()

        black = png((0, 0, 0))
        lit = png((24, 52, 88))

        # Stage 1 still returns black -> Stage 2 resets virtual surface -> recovers lit frame cleanly.
        frames = [black, black, lit]
        reattach = AsyncMock()
        driver = SimpleNamespace(
            display_id=9,
            screenshot=AsyncMock(side_effect=lambda: frames.pop(0)),
            reattach_app=reattach,
            get_ui_tree=AsyncMock(return_value={'phone_state': {'packageName': 'com.tencent.mm'}, 'a11y_tree': {}}),
        )
        latch = run.SafetyLatch()
        cache = run.ScreenshotCache(driver, None, latch).install()
        health = run.VirtualFrameHealth(
            driver, latch, package='com.tencent.mm',
            is_opaque=lambda: True, is_protected=lambda: False,
            takeover_cls=run.ManualTakeover, sleep=AsyncMock(), on_virtual=True,
        )
        cache.on_raw_frame = health.inspect
        got = await cache.capture(for_model=True)
        self.assertEqual(got, lit)
        self.assertEqual(health.consecutive_black_frames, 0)
        self.assertEqual([c.kwargs['stage'] for c in reattach.await_args_list], [1, 2])

        # Persistent black across both stages still fails closed with ManualTakeover on frame 2.
        persistent = [black, black, black, black]
        reattach2 = AsyncMock()
        driver2 = SimpleNamespace(
            display_id=9,
            screenshot=AsyncMock(side_effect=lambda: persistent.pop(0)),
            reattach_app=reattach2,
            get_ui_tree=AsyncMock(return_value={'phone_state': {'packageName': 'com.tencent.mm'}, 'a11y_tree': {}}),
        )
        latch2 = run.SafetyLatch()
        cache2 = run.ScreenshotCache(driver2, None, latch2).install()
        health2 = run.VirtualFrameHealth(
            driver2, latch2, package='com.tencent.mm',
            is_opaque=lambda: True, is_protected=lambda: False,
            takeover_cls=run.ManualTakeover, sleep=AsyncMock(), on_virtual=True,
        )
        cache2.on_raw_frame = health2.inspect
        self.assertEqual(await cache2.capture(for_model=True), black)
        self.assertEqual(health2.consecutive_black_frames, 1)
        self.assertEqual([c.kwargs['stage'] for c in reattach2.await_args_list], [1, 2])
        with self.assertRaises(run.ManualTakeover):
            await cache2.capture(for_model=True)

    async def test_opaque_webview_search_input_recovers_taobao_shangou_and_stays_fail_closed(self):
        from PIL import Image
        from pathlib import Path
        from types import SimpleNamespace
        from unittest.mock import AsyncMock
        from local_ocr import OcrResult

        def make_ui(*, is_editable=True, focused=None, elements=None, activity=''):
            return SimpleNamespace(
                phone_state={
                    'currentApp': '淘宝',
                    'packageName': 'com.taobao.taobao',
                    'activityName': activity,
                    'isEditable': is_editable,
                    'focusedElement': focused if focused is not None else {
                        'text': '药房',
                        'className': 'android.widget.EditText',
                        'resourceId': '',
                    },
                },
                elements=elements if elements is not None else [
                    {'index': 1, 'className': 'FrameLayout', 'text': 'android.widget.FrameLayout', 'bounds': '0,0,610,1356', 'editable': False, 'focused': False, 'labelKnown': False},
                    {'index': 2, 'className': 'FrameLayout', 'text': 'android.widget.FrameLayout', 'bounds': '0,0,610,1332', 'editable': False, 'focused': False, 'labelKnown': False},
                ],
                formatted_text='',
            )

        valid_rows = [
            {'text': '←', 'box': [22, 152, 54, 182], 'confidence': 1.0},
            {'text': '药房', 'box': [120, 152, 220, 182], 'confidence': 0.9},
            {'text': '搜索', 'box': [518, 156, 566, 180], 'confidence': 1.0},
            {'text': '历史搜索', 'box': [20, 270, 112, 296], 'confidence': 1.0},
            {'text': '搜索发现', 'box': [18, 396, 112, 420], 'confidence': 1.0},
        ]

        with TemporaryDirectory() as tmp:
            png = Path(tmp) / '003-before-type.png'
            Image.new('RGB', (610, 1356), (255, 255, 255)).save(png, format='PNG')
            tiny = Path(tmp) / 'tiny.png'
            Image.new('RGB', (1, 1), (0, 0, 0)).save(tiny, format='PNG')

            # 1. Positive case: exact VB-046 / VB-086 Taobao Shangou H5 search box passes.
            ok_ocr = AsyncMock(return_value=OcrResult(ok=True, rows=valid_rows))
            self.assertTrue(await run.verify_opaque_webview_search_input(make_ui(), png, ocr_fn=ok_ocr))

            # 2. Fail-closed on OCR failure / timeout / empty / blocked 1x1 screenshot.
            self.assertFalse(await run.verify_opaque_webview_search_input(make_ui(), tiny, ocr_fn=ok_ocr))
            self.assertFalse(await run.verify_opaque_webview_search_input(make_ui(), png, ocr_fn=AsyncMock(return_value=OcrResult(ok=False, rows=[], error='timeout'))))
            self.assertFalse(await run.verify_opaque_webview_search_input(make_ui(), png, ocr_fn=AsyncMock(side_effect=TimeoutError())))
            self.assertFalse(await run.verify_opaque_webview_search_input(make_ui(), png, ocr_fn=AsyncMock(return_value=OcrResult(ok=True, rows=[]))))

            # 3. Fail-closed if ANY write / order / payment / publish / chat / comment / login / private-field signal appears in OCR.
            for forbidden in ('发送', '发布笔记', '写评论', '提交订单', '去支付', '立即购买', '获取验证码', '收货地址', '密码登录', '说点什么'):
                with self.subTest(forbidden_ocr=forbidden):
                    bad_rows = [*valid_rows, {'text': forbidden, 'box': [40, 900, 260, 960], 'confidence': 1.0}]
                    self.assertFalse(await run.verify_opaque_webview_search_input(
                        make_ui(), png, ocr_fn=AsyncMock(return_value=OcrResult(ok=True, rows=bad_rows))
                    ))

            # 4. Fail-closed if header has NO 搜索 button (e.g. generic form or chat screen).
            no_search_rows = [r for r in valid_rows if r['text'] != '搜索']
            self.assertFalse(await run.verify_opaque_webview_search_input(
                make_ui(), png, ocr_fn=AsyncMock(return_value=OcrResult(ok=True, rows=no_search_rows))
            ))

            # 5. Fail-closed if focusedElement is a private/write/comment/chat field or not EditText, or page is not opaque.
            for bad_focus in (
                {'text': '说点什么...', 'className': 'android.widget.EditText', 'resourceId': 'comment_input'},
                {'text': '请输入手机号', 'className': 'android.widget.EditText', 'resourceId': ''},
                {'text': '收货地址', 'className': 'android.widget.EditText', 'resourceId': ''},
                {'text': '药房', 'className': 'android.widget.TextView', 'resourceId': ''},
            ):
                with self.subTest(bad_focus=bad_focus):
                    self.assertFalse(await run.verify_opaque_webview_search_input(make_ui(focused=bad_focus), png, ocr_fn=ok_ocr))

            self.assertFalse(await run.verify_opaque_webview_search_input(make_ui(is_editable=False), png, ocr_fn=ok_ocr))
            self.assertFalse(await run.verify_opaque_webview_search_input(make_ui(activity='CheckoutOrderActivity'), png, ocr_fn=ok_ocr))
            native_elements = [{'index': 1, 'className': 'TextView', 'text': '提交订单', 'editable': False, 'focused': False, 'labelKnown': True}]
            self.assertFalse(await run.verify_opaque_webview_search_input(make_ui(elements=native_elements), png, ocr_fn=ok_ocr))

    async def test_normal_virtual_display_exit_retires_tasks_without_handover(self):
        from pathlib import Path
        from unittest.mock import AsyncMock, Mock, patch

        with TemporaryDirectory() as root:
            screen = run.VirtualDisplay('203.0.113.10:5555', Path(root) / 'vd.log', package='com.tencent.mm')
            screen.open = AsyncMock(return_value=5)
            screen.close = AsyncMock()
            screen.hand_over = AsyncMock(return_value=True)
            screen.retire_tasks = AsyncMock(return_value=[18])

            class Driver:
                def __init__(self, **kw): self.device = object()
                async def connect(self): pass
                async def set_target_display(self, display_id): pass

            keyboard = Mock(capture=AsyncMock(), restore=AsyncMock())
            req = {
                'device': 'http://fixture.invalid:8080',
                'adbSerial': '203.0.113.10:5555',
                'virtualDisplay': True,
                'scenario': 'nearby_restaurants',
                'expectedPackage': 'com.sankuai.meituan',
                'artifactDir': root,
                'mode': 'preview',
                'maxSteps': 5,
                'timeoutSec': 30,
                'goal': '查附近餐厅',
                'apiKeyEnv': 'OPENAI_API_KEY',
                'model': 'qwen4-max',
                'apiBase': 'https://example.invalid/v1',
            }
            with patch.object(Path, 'home', return_value=Path(root)), \
                    patch('run.adb_reachable', AsyncMock(return_value=True)), \
                    patch('run.clear_target_display', AsyncMock()), \
                    patch('run.VirtualDisplay', return_value=screen), \
                    patch('run.display_driver_class', return_value=Driver), \
                    patch('run.KeyboardRestore', return_value=keyboard), \
                    patch('async_adbutils.adb.device', AsyncMock()), \
                    patch('nearby_restaurants.search_nearby', AsyncMock(return_value={'status': 'preview_ready', 'summary': 'ok', 'steps': 1})):
                out = await run.execute(req, run.Trajectory(Path(root)))
            self.assertEqual(out['status'], 'preview_ready')
            screen.hand_over.assert_not_awaited()
            screen.retire_tasks.assert_awaited_once()
            self.assertIn('com.sankuai.meituan', screen.retire_tasks.await_args.args[0])
            screen.close.assert_awaited_once()


class StartupSpeedupTests(unittest.TestCase):
    def test_needs_screenshot_probe_skips_virtual_display_even_for_cross_app(self):
        self.assertFalse(run.needs_screenshot_probe(generic=True, virtual_screen=object(), live_display=False))
        self.assertFalse(run.needs_screenshot_probe(generic=True, virtual_screen=object(), live_display=True))
        self.assertFalse(run.needs_screenshot_probe(generic=False, virtual_screen=None, live_display=False))
        self.assertTrue(run.needs_screenshot_probe(generic=True, virtual_screen=None, live_display=False))

    def test_warm_standby_answers_ping_executes_single_run_and_exits(self):
        import io
        import json

        fake_in = io.StringIO(
            json.dumps({'type': 'ping', 'id': 'p1'}) + '\n'
            + json.dumps({'type': 'run', 'request': {'goal': 'first-only'}}) + '\n'
            + json.dumps({'type': 'run', 'request': {'goal': 'must-never-run'}}) + '\n'
        )
        fake_out = io.StringIO()
        seen = []

        def fake_run_request(req):
            seen.append(req)
            return 0

        with patch('run.prewarm_runtime_imports') as prewarm, \
                patch('run.run_request', side_effect=fake_run_request), \
                patch('portal_connection.bypass_proxy_for_loopback'), \
                patch('sys.stdin', fake_in), \
                patch('sys.stdout', fake_out):
            code = run.run_warm_standby()

        self.assertEqual(code, 0)
        prewarm.assert_called_once()
        self.assertEqual(seen, [{'goal': 'first-only'}])
        lines = [l for l in fake_out.getvalue().splitlines() if l.strip()]
        self.assertTrue(lines[0].startswith('PA_WARM_READY '))
        self.assertTrue(lines[1].startswith('PA_WARM_PONG '))
        self.assertEqual(json.loads(lines[1].split(' ', 1)[1]).get('id'), 'p1')

    def test_warm_standby_rejects_malformed_command_without_running(self):
        import io
        fake_in = io.StringIO('not-valid-json\n')
        fake_out = io.StringIO()
        with patch('run.prewarm_runtime_imports'), \
                patch('run.run_request') as run_req, \
                patch('portal_connection.bypass_proxy_for_loopback'), \
                patch('sys.stdin', fake_in), \
                patch('sys.stdout', fake_out):
            code = run.run_warm_standby()
        self.assertEqual(code, 2)
        run_req.assert_not_called()
        self.assertIn('PA_WARM_ERROR ', fake_out.getvalue())


