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
        self.assertEqual(reason, 'tobg')
        self.assertIn(('-s', '100.86.1.119:5555', 'logcat', '-d', '-b', 'system', '-t', '1795410630.000', '-s', 'GreezeManager'), calls)
        self.assertIsNone((await self.frozen('package:com.sankuai.meituan uid:10385\n', self.LOG))[0])
        self.assertIsNone((await self.frozen('', self.LOG))[0])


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
        self.assertIn('携程在锁屏时被小米省电冻结了', result['summary'])
        self.assertIn('把手机里携程的省电策略设为「无限制」', result['summary'])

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
        self.assertIn('省电策略设为「无限制」', result['summary'])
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


class UnreadablePageTests(unittest.IsolatedAsyncioTestCase):
    # 腾讯视频 after a fullscreen ad, 小米商城's home page and 闲鱼's first screen never answered an accessibility read
    # on the hidden display; every rerun ended with "Portal 只返回了旧画面" (2026-11-29).
    def provider(self, failures):
        from portal_availability import PortalReadFailure
        calls = []
        def stale():
            exc = PortalReadFailure('/state_full', 'stale')
            exc.snapshot = {'phone_state': {'packageName': 'com.xiaomi.shop'},
                            'device_context': {'screen_bounds': {'width': 1220, 'height': 2712}}}
            return exc
        page = SimpleNamespace(formatted_text='小米商城首页', elements=[{'index': 1}], phone_state={'packageName': 'com.xiaomi.shop'})
        async def read(driver, trace, stale_reads=None, **kwargs):
            calls.append(stale_reads)
            if len(calls) <= failures:
                raise stale()
            return {'a11y_tree': {}, 'phone_state': {'packageName': 'com.xiaomi.shop'}, 'device_context': {}}
        built = []
        def state_from_data(data):
            built.append(data)
            return page if data['a11y_tree'].get('children') is None else SimpleNamespace(
                formatted_text='（无元素）', elements=[], phone_state=data['phone_state'], screen_width=1220, screen_height=2712)
        provider = run.RestrictedProvider(SimpleNamespace(display_id=7), SimpleNamespace(_state_from_data=state_from_data),
                                          run.SafetyLatch(), 'com.xiaomi.shop')
        provider.private_input = None
        return provider, calls, built, read

    async def test_an_unreadable_page_becomes_a_screenshot_only_step_and_reading_resumes(self):
        provider, calls, built, read = self.provider(failures=2)
        provider.blind_ok = True
        with patch.object(run, 'read_ui', read):
            first = await provider.get_state()
            self.assertTrue(first.formatted_text.startswith('界面元素读取超时'))
            self.assertEqual(first.elements, [])
            self.assertEqual(built[0]['device_context']['screen_bounds'], {'width': 1220, 'height': 2712})
            self.assertEqual(built[0]['a11y_tree']['children'], [])
            await provider.get_state()
            self.assertEqual(provider.blind, 2)
            await provider.get_state()
        self.assertEqual(provider.blind, 0)
        self.assertEqual(calls, [None, run.BLIND_STALE_READS, run.BLIND_STALE_READS])

    async def test_without_vision_or_after_too_many_blind_steps_the_run_stops(self):
        provider, _, _, read = self.provider(failures=99)
        with patch.object(run, 'read_ui', read):
            with self.assertRaisesRegex(RuntimeError, '旧画面'):
                await provider.get_state()
        provider, _, _, read = self.provider(failures=99)
        provider.blind_ok = True
        with patch.object(run, 'read_ui', read):
            for _ in range(run.BLIND_STEPS_MAX):
                await provider.get_state()
            with self.assertRaisesRegex(RuntimeError, '旧画面'):
                await provider.get_state()

    async def test_guest_runs_never_get_a_screenshot_only_step(self):
        # A guest's allow-list must hold even when the app in front cannot be read (#24 with #13).
        provider, _, _, read = self.provider(failures=1)
        provider.blind_ok = True
        provider.allowed = {'com.xiaomi.shop'}
        with patch.object(run, 'read_ui', read):
            with self.assertRaisesRegex(RuntimeError, '旧画面'):
                await provider.get_state()
        self.assertEqual(provider.blind, 0)

    def test_personal_data_on_the_screenshot_keeps_it_from_the_model(self):
        rows = lambda *texts: [{'text': t, 'confidence': .9, 'box': [0, 0, 10, 10]} for t in texts]
        self.assertTrue(run.ocr_private(rows('登录', '13800138000')))
        self.assertTrue(run.ocr_private(rows('请输入验证码')))
        self.assertTrue(run.ocr_private(rows('身份证号')))
        self.assertFalse(run.ocr_private(rows('小米空调 1.5匹 新一级能效', '¥2,599', '138****1234')))

    def test_a_coordinate_tap_near_a_payment_label_is_refused_on_an_unreadable_page(self):
        rows = [{'text': '立即购买', 'confidence': .9, 'box': [800, 2500, 1000, 2560]},
                {'text': '小米空调 1.5匹', 'confidence': .9, 'box': [40, 600, 600, 660]}]
        self.assertEqual(run.blind_tap_label(rows, 900, 2580), '立即购买')
        self.assertEqual(run.blind_tap_label(rows, 300, 630), '')


class UnreadableScreenCheckTests(unittest.IsolatedAsyncioTestCase):
    # Review on #14: OCR that times out, fails or cannot run returned no rows, which read as a clean screen.
    def png(self, size=(64, 128)):
        import io
        from PIL import Image
        out = io.BytesIO()
        Image.new('RGB', size).save(out, format='PNG')
        return out.getvalue()

    async def test_ocr_that_did_not_run_keeps_the_screenshot_back_and_leaves_no_rows(self):
        import nearby_restaurants
        with TemporaryDirectory() as folder:
            for failure in (nearby_restaurants.OcrUnavailable('超时'), RuntimeError('swift crashed')):
                with self.subTest(failure=failure), patch.object(nearby_restaurants, 'recognize_checked', AsyncMock(side_effect=failure)):
                    self.assertEqual(await run.check_unreadable_screen(self.png(), folder), (False, None))
            self.assertEqual(await run.check_unreadable_screen(self.png((1, 1)), folder), (False, None))

    async def test_a_clean_screen_goes_out_with_its_rows_and_personal_data_does_not(self):
        import nearby_restaurants
        row = lambda text: {'text': text, 'confidence': .9, 'bounds': [.1, .1, .5, .2]}
        with TemporaryDirectory() as folder:
            with patch.object(nearby_restaurants, 'recognize_checked', AsyncMock(return_value=[row('小米空调 1.5匹')])):
                ok, rows = await run.check_unreadable_screen(self.png(), folder)
            self.assertTrue(ok)
            self.assertEqual(rows[0]['text'], '小米空调 1.5匹')
            with patch.object(nearby_restaurants, 'recognize_checked', AsyncMock(return_value=[row('请输入验证码')])):
                self.assertEqual(await run.check_unreadable_screen(self.png(), folder), (False, None))
            with patch.object(nearby_restaurants, 'recognize_checked', AsyncMock(return_value=[])):
                self.assertEqual(await run.check_unreadable_screen(self.png(), folder), (True, []))

    async def test_best_effort_reading_still_gives_no_rows_on_failure(self):
        import nearby_restaurants
        with patch.object(nearby_restaurants.sys, 'platform', 'linux'):
            self.assertEqual(await nearby_restaurants.recognize('x.png'), [])
            with self.assertRaises(nearby_restaurants.OcrUnavailable):
                await nearby_restaurants.recognize_checked('x.png')


class HiddenDisplayTypingTests(unittest.IsolatedAsyncioTestCase):
    # VB-039 typed 「新疆旅游攻略」 14 times into 钉钉 on the main screen while the owner used it (2026-12-02).
    async def test_the_keyboard_client_is_read_from_the_input_method_service(self):
        line = '    mCurClient=ClientState{49ab852 mUid=10308 mPid=24339 mSelfReportedDisplayId=0}\n'
        with patch.object(run, 'adb_text', AsyncMock(return_value=line)) as adb:
            self.assertEqual(await run.ime_target('74061835'), (0, 10308))
        self.assertIn('dumpsys input_method', adb.await_args.args[-1])
        with patch.object(run, 'adb_text', AsyncMock(return_value='    mCurClient=ClientState{1 mUid=10290 mPid=1 mSelfReportedDisplayId=361}\n')):
            self.assertEqual(await run.ime_target('74061835'), (361, 10290))
        # No client: Portal's text would go nowhere (抖音's box on the hidden display never took the keyboard).
        for out in ('    mCurClient=null\n', ''):
            with patch.object(run, 'adb_text', AsyncMock(return_value=out)):
                self.assertIsNone(await run.ime_target('74061835'))
        with patch.object(run, 'adb_text', AsyncMock(side_effect=OSError('no adb'))):
            self.assertIsNone(await run.ime_target('74061835'))

    def test_typed_text_must_show_up_in_an_input_box(self):
        box = {'className': 'EditText', 'editable': True, 'text': '新疆 旅游攻略'}
        hint = {'className': 'EditText', 'editable': True, 'text': 'ted演讲书籍'}
        label = {'className': 'TextView', 'text': '新疆旅游攻略'}
        self.assertTrue(run.typed_into([box], '新疆旅游攻略'))
        self.assertFalse(run.typed_into([hint, label], '新疆旅游攻略'))
        self.assertFalse(run.typed_into([dict(box, paPrivate=True)], '新疆旅游攻略'))
        self.assertFalse(run.typed_into([box], '  '))

    def test_action_results_and_failure_tuples_are_read_alike(self):
        self.assertTrue(run.action_succeeded(SimpleNamespace(success=True)))
        self.assertFalse(run.action_succeeded(SimpleNamespace(success=False)))
        self.assertFalse(run.action_succeeded((False, '动作执行失败')))
        self.assertFalse(run.action_succeeded(None))
