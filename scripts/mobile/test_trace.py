import asyncio
import json
from pathlib import Path
import tempfile
import unittest
import run


class TraceTests(unittest.IsolatedAsyncioTestCase):
    async def test_manual_pause_stops_before_action_and_records_wait_not_execution_failure(self):
        with tempfile.TemporaryDirectory() as root:
            path=Path(root,'control.json');path.write_text('{"paused":true}')
            trace=self.trace(root);guard=run.SafetyLatch(trace,str(path));called=[]
            async def action():called.append(True)
            with self.assertRaises(run.ManualTakeover):await guard.action(action, target='加入购物车')
            self.assertEqual(called,[])
            row=[r for r in trace.rows if r['event']=='end'][0]
            self.assertNotIn('targetClass', row)
            self.assertEqual(row['status'],'waiting_user');self.assertEqual(row['ruleCode'],'manual_takeover')
            path.write_text('{"paused":false}')
            # This run stays stopped; a resumed task starts a fresh observation.
            with self.assertRaises(run.ManualTakeover):guard.ensure()
            run.SafetyLatch(trace,str(path)).ensure()

    async def test_dianping_challenge_stops_before_model_or_actions_and_records_human_wait(self):
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as root:
            trace=self.trace(root); guard=run.SafetyLatch(trace)
            page=SimpleNamespace(formatted_text='请拖动下方滑块完成拼图',elements=[],phone_state={'packageName':'com.dianping.v1'})
            class Driver:
                async def get_ui_tree(self):
                    return {'a11y_tree':{},'phone_state':page.phone_state,'device_context':{'screen_bounds':{'width':1220,'height':2712}}}
                async def screenshot(self): return b'fixture'
            provider=run.RestrictedProvider(Driver(),SimpleNamespace(_state_from_data=lambda _:page),guard,'com.dianping.v1')
            with self.assertRaises(run.HumanVerification): await provider.get_state()
            with self.assertRaises(run.HumanVerification): guard.ensure()
            ends=[r for r in trace.rows if r['event']=='end']
            self.assertTrue(any(r['status']=='waiting_user' and r['ruleCode']=='human_verification' for r in ends))
            self.assertFalse(any(r['status']=='error' for r in ends))
            self.assertTrue(Path(root,'final-ui.json').exists())

    def trace(self, root):
        cls=getattr(run,'Trajectory',None)
        self.assertIsNotNone(cls,'trajectory recorder missing')
        return cls(Path(root),'00000000-0000-4000-8000-000000000001')

    async def test_durations_failures_blocks_and_unmatched_starts_are_distinct(self):
        with tempfile.TemporaryDirectory() as root:
            trace=self.trace(root)
            with trace.span('verification','queue_policy') as span:
                span.finish('blocked','policy_rejected')
            with self.assertRaises(TimeoutError):
                with trace.span('action','click'):
                    raise TimeoutError('private phone 13812345678 token=secret')
            trace.start('model','achat')
            summary=trace.summary()
            self.assertEqual(len(summary['policyBlocked']),1)
            self.assertEqual(len(summary['failed']),1)
            self.assertEqual(len(summary['unfinished']),1)
            self.assertEqual(summary['failed'][0]['reasonCode'],'timeout')
            self.assertGreaterEqual(summary['slowest'][0]['durationMs'],0)
            rows=[json.loads(s) for s in Path(root,'trajectory.jsonl').read_text().splitlines()]
            self.assertEqual(rows[0]['event'],'start')
            self.assertEqual(rows[1]['event'],'end')
            self.assertIn('timestamp', rows[0]); self.assertIn('monotonicMs',rows[0])
            self.assertNotIn('13812345678',json.dumps(rows))
            self.assertNotIn('secret',json.dumps(summary))

    async def test_actual_click_records_only_class_and_screenshot_digest(self):
        from types import SimpleNamespace
        import hashlib
        with tempfile.TemporaryDirectory() as root:
            trace = self.trace(root)
            guard = run.SafetyLatch(trace)
            async def operation(): return SimpleNamespace(success=True)
            for label in ('加入购物车', '图文', '未知 13812345678'):
                await guard.action(operation, 'click', target=label)
            Path(root, 'final-ui.json').write_bytes(b'{}')
            with trace.span('observe', 'screenshot') as span:
                span.finish(artifacts=['final-ui.json', 'final.png'])
            rows = Path(root, 'trajectory.jsonl').read_text()
            ends = [r for r in map(json.loads, rows.splitlines()) if r['event'] == 'end']
            self.assertEqual([r['targetClass'] for r in ends[:3]], ['write', 'read', 'unknown'])
            self.assertEqual(ends[3]['uiSha256'], hashlib.sha256(b'{}').hexdigest())
            self.assertNotIn('13812345678', rows)
            self.assertEqual(run.trace_target_class('歌手李健发布新专辑'), 'unknown')

    async def test_action_false_is_not_policy_block_or_thrown_failure(self):
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as root:
            trace=self.trace(root)
            guard=run.SafetyLatch(trace)
            async def operation(): return SimpleNamespace(success=False,summary='private data')
            await guard.action(operation, 'click')
            self.assertIsNone(guard.failure)
            summary=trace.summary()
            self.assertEqual(summary['failed'][0]['reasonCode'],'action_unsuccessful')
            self.assertEqual(summary['policyBlocked'],[])
            self.assertNotIn('private data',json.dumps(summary))

    async def test_actual_model_achat_latency_is_measured_without_prompt_or_response(self):
        from unittest.mock import patch
        from llama_index.llms.openai_like import OpenAILike
        with tempfile.TemporaryDirectory() as root:
            trace=self.trace(root)
            async def fake_achat(self,*args,**kwargs):
                await asyncio.sleep(.01)
                return 'private response'
            with patch.object(OpenAILike,'achat',fake_achat):
                llm=run.make_llm({'model':'fixture','apiBase':'https://example.invalid'},'synthetic-key',trace)
                self.assertEqual(await llm.achat(['private prompt']),'private response')
            row=trace.summary()['slowest'][0]
            self.assertEqual(row['phase'],'model'); self.assertEqual(row['name'],'achat')
            self.assertGreaterEqual(row['durationMs'],8)
            self.assertNotIn('private',Path(root,'trajectory.jsonl').read_text())

    async def test_tool_false_event_remains_reported_result_not_exception(self):
        with tempfile.TemporaryDirectory() as root:
            trace=self.trace(root)
            event=type('ToolExecutionEvent',(),{})()
            event.tool_name='click'; event.success=False
            trace.record_tool_event(event)
            summary=trace.summary()
            self.assertEqual(summary['reportedToolFailures'],1)
            self.assertEqual(summary['failed'],[])

    async def test_policy_rejection_propagates_as_blocked_without_execution_error(self):
        with tempfile.TemporaryDirectory() as root:
            trace=self.trace(root); guard=run.SafetyLatch(trace)
            def policy(): raise ValueError('secret phone 13812345678')
            async def tool(): run.traced_policy(trace,policy)
            with self.assertRaises(ValueError):
                with trace.span('run','execute'):
                    await guard.wrap(tool)()
            summary=trace.summary()
            self.assertEqual(summary['failed'],[])
            self.assertEqual(len(summary['policyBlocked']),2)

    async def test_thrown_transport_timeout_keeps_its_reason_through_latch(self):
        with tempfile.TemporaryDirectory() as root:
            trace=self.trace(root); guard=run.SafetyLatch(trace)
            async def operation(): raise TimeoutError('private endpoint')
            self.assertFalse((await guard.action(operation,'click'))[0])
            self.assertEqual(trace.summary()['failed'][0]['reasonCode'],'timeout')

    async def test_attempts_explicit_times_and_rule_codes(self):
        with tempfile.TemporaryDirectory() as root:
            trace=self.trace(root)
            for _ in range(2):
                with trace.span('observe','get_state'): pass
            rows=[r for r in trace.rows if r['event']=='end']
            self.assertEqual([r['attempt'] for r in rows],[1,2])
            self.assertTrue(all(r['trace_id']==trace.run_id and r['startedAt'] and r['endedAt'] for r in rows))
            with self.assertRaises(ValueError):
                run.traced_policy(trace,lambda: (_ for _ in ()).throw(ValueError('human_verification: private')))
            self.assertEqual(trace.summary()['policyBlocked'][0]['ruleCode'],'human_verification')

    async def test_provider_retry_backoff_is_separate_from_attempt_execution(self):
        with tempfile.TemporaryDirectory() as root:
            trace=self.trace(root); calls=[]
            async def provider(*args,**kwargs):
                calls.append(kwargs['retries'])
                if len(calls)==1: raise RuntimeError('429')
                return 'ok'
            self.assertEqual(await run.traced_inference_call(provider,trace,retries=2,delay=.01),'ok')
            self.assertEqual(calls,[1,1])
            ends=[r for r in trace.rows if r['event']=='end']
            self.assertEqual([r['name'] for r in ends],['inference_attempt','backoff','inference_attempt'])
            self.assertEqual(ends[0]['status'],'error')
            self.assertEqual(ends[1]['phase'],'retry_wait')
            self.assertGreaterEqual(ends[1]['durationMs'],8)

    async def test_safe_pre_action_navigation_error_can_reobserve_but_is_bounded(self):
        with tempfile.TemporaryDirectory() as root:
            trace=self.trace(root);guard=run.SafetyLatch(trace)
            async def tool():
                run.traced_policy(trace,run.check_search_target,{'text':'搜索栏','editable':False})
            # Long flows (address forms, carts) allow four recoveries; the fifth stops the run.
            for _ in range(4):
                with self.assertRaises(ValueError):await guard.wrap(tool)()
                self.assertIsNone(guard.failure)
            with self.assertRaises(ValueError):await guard.wrap(tool)()
            self.assertIsNotNone(guard.failure)

    async def test_connection_error_classification_and_sanitized_cause_chain(self):
        import errno
        import mobile_trace

        class APIConnectionError(Exception):
            pass

        class RemoteProtocolError(Exception):
            pass

        try:
            raise RemoteProtocolError('https://secret.invalid/v1 token=secret123')
        except RemoteProtocolError as inner:
            try:
                raise APIConnectionError('Connection error.') from inner
            except APIConnectionError as outer:
                wrapped = outer

        self.assertTrue(mobile_trace.is_connection_error(wrapped))
        self.assertEqual(mobile_trace.reason_code(wrapped), 'provider_connection_error')
        self.assertEqual(mobile_trace.error_cause_chain(wrapped), 'APIConnectionError -> RemoteProtocolError')

        os_err = OSError(errno.ECONNRESET, 'peer 10.0.0.1 reset')
        self.assertTrue(mobile_trace.is_connection_error(os_err))
        self.assertEqual(mobile_trace.error_cause_chain(os_err), 'ConnectionResetError(ECONNRESET)')

        e1 = APIConnectionError('secret-a')
        e2 = RemoteProtocolError('secret-b')
        e1.__cause__ = e2
        e2.__cause__ = e1
        self.assertEqual(mobile_trace.error_cause_chain(e1), 'APIConnectionError -> RemoteProtocolError')

        with tempfile.TemporaryDirectory() as root:
            trace = self.trace(root)
            with self.assertRaises(APIConnectionError):
                with trace.span('model', 'inference_attempt'):
                    raise wrapped
            row = [r for r in trace.rows if r['event'] == 'end'][0]
            self.assertEqual(row['reasonCode'], 'provider_connection_error')
            self.assertEqual(row['errorCause'], 'APIConnectionError -> RemoteProtocolError')
            raw = Path(root, 'trajectory.jsonl').read_text(encoding='utf-8')
            self.assertNotIn('secret.invalid', raw)
            self.assertNotIn('secret123', raw)

    async def test_p0_stage_breakdown_deduplicates_nested_and_inverted_spans(self):
        import mobile_trace
        run_id = '00000000-0000-4000-8000-000000000099'
        rows = [
            {'runId': run_id, 'stepId': '1', 'event': 'start', 'phase': 'run', 'name': 'execute', 'monotonicMs': 0},
            # Legacy inverted: screenshot_io -> screenshot
            {'runId': run_id, 'stepId': '2', 'event': 'start', 'phase': 'observe', 'name': 'screenshot_io', 'monotonicMs': 100},
            {'runId': run_id, 'stepId': '3', 'event': 'start', 'phase': 'observe', 'name': 'screenshot', 'monotonicMs': 110},
            {'runId': run_id, 'stepId': '3', 'event': 'end', 'phase': 'observe', 'name': 'screenshot', 'monotonicMs': 600, 'durationMs': 490},
            {'runId': run_id, 'stepId': '2', 'event': 'end', 'phase': 'observe', 'name': 'screenshot_io', 'monotonicMs': 610, 'durationMs': 510},
            # Canonical: screenshot -> screenshot_io
            {'runId': run_id, 'stepId': '4', 'event': 'start', 'phase': 'observe', 'name': 'screenshot', 'monotonicMs': 700},
            {'runId': run_id, 'stepId': '5', 'event': 'start', 'phase': 'observe', 'name': 'screenshot_io', 'monotonicMs': 710},
            {'runId': run_id, 'stepId': '5', 'event': 'end', 'phase': 'observe', 'name': 'screenshot_io', 'monotonicMs': 1100, 'durationMs': 390},
            {'runId': run_id, 'stepId': '4', 'event': 'end', 'phase': 'observe', 'name': 'screenshot', 'monotonicMs': 1110, 'durationMs': 410},
            {'runId': run_id, 'stepId': '6', 'event': 'start', 'phase': 'action', 'name': 'settle_wait', 'monotonicMs': 1200},
            {'runId': run_id, 'stepId': '6', 'event': 'end', 'phase': 'action', 'name': 'settle_wait', 'monotonicMs': 2200, 'durationMs': 1000},
            {'runId': run_id, 'stepId': '7', 'event': 'start', 'phase': 'init', 'name': 'python_import', 'monotonicMs': 0},
            {'runId': run_id, 'stepId': '7', 'event': 'end', 'phase': 'init', 'name': 'python_import', 'monotonicMs': 100, 'durationMs': 100},
            {'runId': run_id, 'stepId': '1', 'event': 'end', 'phase': 'run', 'name': 'execute', 'monotonicMs': 2500, 'durationMs': 2500},
        ]
        sb = mobile_trace.compute_stage_breakdown(rows)
        self.assertEqual(sb['totalRunMs'], 2500.0)
        self.assertEqual(sb['observeMs'], 920.0)
        self.assertEqual(sb['settleWaitMs'], 1000.0)
        self.assertEqual(sb['pythonImportMs'], 100.0)
        self.assertEqual(sb['unaccountedGapMs'], 480.0)

    async def test_p0_screenshot_cache_never_inverts_screenshot_and_screenshot_io(self):
        from unittest.mock import AsyncMock
        from live_io import LiveIO
        from observation_cache import ScreenshotCache
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as root:
            trace = self.trace(root)
            latch = run.SafetyLatch(trace)
            driver = SimpleNamespace(
                display_id=3,
                get_ui_tree=AsyncMock(return_value={'phone_state': {'packageName': 'com.example.a'}, 'a11y_tree': {'text': 'ok'}}),
                screenshot=AsyncMock(return_value=b'\x89PNG\r\n\x1a\n' + b'\x00' * 32),
            )
            private = SimpleNamespace(
                driver=driver, latch=latch, package='com.example.a', protected=False,
                screenshot_changed=False, live_io=None, last_clean_tree=None,
                fields=lambda _d: [], allow_screenshot=lambda _f: True,
            )
            LiveIO(private).install()
            cache = ScreenshotCache(driver, private, latch, trace).install()
            # Path 1: FastAgent calls driver.screenshot() (inside_span=False)
            await driver.screenshot()
            # Path 2: explicit outer observe/screenshot span (inside_span=True)
            with trace.span('observe', 'screenshot') as outer:
                await cache.capture(fresh=True, inside_span=True, span=outer)

            starts = [r for r in trace.rows if r['event'] == 'start' and r['name'] in ('screenshot', 'screenshot_io')]
            self.assertEqual([r['name'] for r in starts], ['screenshot', 'screenshot_io', 'screenshot', 'screenshot_io'])

    async def test_p0_traced_settle_sleep_and_unified_summary_schema(self):
        with tempfile.TemporaryDirectory() as root:
            trace = self.trace(root)
            proxy = run._TracedSettleAsyncio(asyncio, trace)
            await proxy.sleep(0.015)
            await proxy.sleep(0)
            summary = trace.summary(process_outcome='completed', request_id='req_0123456789ab')
            self.assertEqual(summary['runId'], trace.run_id)
            self.assertEqual(summary['processOutcome'], 'completed')
            self.assertEqual(summary['requestId'], 'req_0123456789ab')
            self.assertEqual(summary['invalidRows'], 0)
            self.assertIsNotNone(summary['stageBreakdown'])
            self.assertGreaterEqual(summary['stageBreakdown']['settleWaitMs'], 10.0)
            ends = [r for r in trace.rows if r['event'] == 'end' and r['phase'] == 'action' and r['name'] == 'settle_wait']
            self.assertEqual(len(ends), 1)

    def test_p0_run_request_persists_startup_mode_and_flushes_trace_before_cleanup(self):
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as root:
            events = []
            async def fake_execute(req, trace):
                with trace.span('init', 'python_import'):
                    pass
                try:
                    raise TimeoutError('budget_hit')
                finally:
                    trace.summary(process_outcome='cleaning_up', request_id=req.get('requestId'))
                    events.append(('pre_cleanup_exists', Path(root, 'trajectory-summary.json').exists()))
                    with trace.span('cleanup', 'virtual_display'):
                        events.append(('cleanup_ran', True))
            req = {
                'artifactDir': root,
                'device': 'fixture',
                'model': 'fixture-model',
                'runId': '00000000-0000-4000-8000-000000000077',
                'requestId': 'req_0123456789cd',
                'timeoutSec': 10,
                '_startupMode': 'fallback_cold',
            }
            with patch.object(run, 'execute', fake_execute):
                code = run.run_request(req)
            self.assertEqual(code, 1)
            self.assertEqual(events, [('pre_cleanup_exists', True), ('cleanup_ran', True)])
            result = json.loads(Path(root, 'result.json').read_text(encoding='utf-8'))
            self.assertEqual(result['startupMode'], 'fallback_cold')
            summary = json.loads(Path(root, 'trajectory-summary.json').read_text(encoding='utf-8'))
            self.assertEqual(summary['invalidRows'], 0)
            self.assertIsNotNone(summary['stageBreakdown']['pythonImportMs'])
