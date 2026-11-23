from tempfile import TemporaryDirectory
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch
import run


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
