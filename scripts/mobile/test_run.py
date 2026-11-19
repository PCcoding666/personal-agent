import unittest
from types import SimpleNamespace
import run


class RuntimeSafetyTests(unittest.IsolatedAsyncioTestCase):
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
