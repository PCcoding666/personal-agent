"""Durable timing metadata only. Never records arguments, labels or exception text."""
from datetime import datetime, timezone
import errno
import hashlib
import json
from pathlib import Path
import re
import time
from uuid import UUID, uuid4

PHASES={'init','run','model','retry','retry_wait','device_connect','observe','action','verification','orchestration','cleanup'}
NAMES={'python_import','settle_wait','wait','inference_attempt','backoff','execute','achat','chat','connect','virtual_display','check_lock','launch_app','get_state','screenshot','screenshot_io','capture_transfer','ui_tree','privacy_before','privacy_after','click','type','system_button','swipe','tap_text','tap_point','switch_app','complete','take_ticket','queue_policy','tool_policy','completion_gate','evidence','agent_run','restore_keyboard','tool_report'}
REASONS={'user_input_required','portal_timeout','portal_auth','portal_refused','ok','policy_rejected','timeout','cancelled','execution_error','action_unsuccessful','evidence_incomplete','verification_blocked','tool_reported_false','provider_rate_limit','provider_bad_request','provider_connection_error','device_offline','portal_unavailable','screen_locked','screen_unlock','virtual_display_unavailable'}
RULE_CODES={'screen_unlock','manual_takeover','human_verification','private_input','contact_required','payment_required','queue_readonly','stale_target','search_only','unknown_navigation','protected_action','policy_rejected','deadlock_early_stop'}

_CONNECTION_ERROR_NAMES={
    'APIConnectionError','ConnectError','ConnectTimeout','RemoteProtocolError',
    'ReadError','WriteError','ProxyError','SSLError','ClosedResourceError',
    'BrokenPipeError','ConnectionResetError','ConnectionAbortedError',
    'ConnectionRefusedError','ClientConnectorError','ServerDisconnectedError',
}
_SAFE_ERROR_CAUSE_RE=re.compile(r'^[A-Za-z0-9_.\s()>-]{1,120}$')


class DeviceConnectionError(RuntimeError):
    """Connecting to the phone failed before any gesture; code says whether the cable or Portal is at fault."""
    def __init__(self, code, message):
        super().__init__(message)
        self.code=code


class DeviceLinkLost(DeviceConnectionError):
    """A call over network adb got no answer before its deadline: the connection is half-open."""
    def __init__(self):
        super().__init__('device_offline', '和手机的网络调试连接中断了，后台虚拟屏没有响应，已停止操作。')


class PolicyRejection(ValueError):
    """Guard refusal, distinct from a device or model execution failure."""
    @property
    def rule_code(self):
        text=str(self)
        for code in ['human_verification','contact_required','payment_required']:
            if code in text: return code
        for pattern,code in [(r'取号|排号|取消','queue_readonly'),(r'页面已变化|旧目标','stale_target'),(r'未识别','unknown_navigation'),(r'搜索|输入','search_only'),(r'禁止','protected_action')]:
            if re.search(pattern,text): return code
        return 'policy_rejected'


class HumanVerification(PolicyRejection):
    """A visible challenge pauses execution for the person, never a technical failure."""


class ScreenUnlockWait(HumanVerification):
    def __init__(self, before_launch=False, covered=False):
        if covered:
            message = '手机的通知栏或系统界面挡住了美团，附近餐厅查询已暂停。收起后回到美团，我会自动检查界面并继续。'
        else:
            prompt = '解锁手机即可' if before_launch else '请解锁手机并回到美团'
            message = f'手机已熄屏或锁屏，附近餐厅查询已暂停。{prompt}，我会自动检查界面并继续。'
        super().__init__(message)
        self.before_launch = before_launch

    @property
    def rule_code(self):
        return 'screen_unlock'


class ManualTakeover(HumanVerification):
    @property
    def rule_code(self):return 'manual_takeover'


def is_connection_error(exc):
    seen=set()
    cur=exc
    for _ in range(6):
        if cur is None or id(cur) in seen:
            break
        seen.add(id(cur))
        if isinstance(cur, ConnectionError) or type(cur).__name__ in _CONNECTION_ERROR_NAMES or 'connection error' in str(cur).lower():
            return True
        cur=getattr(cur,'__cause__',None) or getattr(cur,'__context__',None)
    return False


def error_cause_chain(exc):
    """Sanitized exception class / errno chain for trace logs; never reads raw exception messages."""
    parts=[]
    seen=set()
    cur=exc
    for _ in range(6):
        if cur is None or id(cur) in seen:
            break
        seen.add(id(cur))
        name=re.sub(r'[^A-Za-z0-9_.]','',type(cur).__name__) or 'Error'
        code=getattr(cur,'errno',None) if isinstance(cur,OSError) else None
        if isinstance(code,int) and code in errno.errorcode:
            name=f'{name}({errno.errorcode[code]})'
        parts.append(name)
        cur=getattr(cur,'__cause__',None) or getattr(cur,'__context__',None)
    chain=' -> '.join(parts)
    if len(chain)>120:
        chain=chain[:120].rstrip(' ->')
    return chain if _SAFE_ERROR_CAUSE_RE.fullmatch(chain) else None


def reason_code(exc):
    if isinstance(exc,ScreenUnlockWait): return "screen_locked"
    if isinstance(exc,PolicyRejection): return "policy_rejected"
    if isinstance(exc,TimeoutError): return 'timeout'
    if isinstance(exc,DeviceConnectionError):
        if exc.code in REASONS: return exc.code
        return 'virtual_display_unavailable' if 'virtual_display' in str(exc.code or '') else 'portal_unavailable'
    text=str(exc)
    if re.search(r'429|Throttling[.]ResourceExhausted',text): return 'provider_rate_limit'
    if re.search(r'Error code: 400|invalid_parameter_error',text): return 'provider_bad_request'
    if type(exc).__name__=='CancelledError': return 'cancelled'
    if is_connection_error(exc): return 'provider_connection_error'
    return 'execution_error'


class Span:
    def __init__(self, trace, phase, name, portal_path=None, request_id=None):
        self.trace=trace
        self.row=trace.start(phase,name,portal_path,request_id)
        self.done=False

    def __enter__(self): return self

    def finish(self,status='success',reason='ok',artifacts=(),rule_code=None,error_cause=None):
        if not self.done:
            self.trace.end(self.row,status,reason,artifacts,rule_code,error_cause=error_cause)
            self.done=True

    def __exit__(self,kind,exc,tb):
        if exc:
            status='waiting_user' if isinstance(exc,HumanVerification) else 'blocked' if isinstance(exc,PolicyRejection) else 'cancelled' if type(exc).__name__=='CancelledError' else 'error'
            cause=None if isinstance(exc,PolicyRejection) else error_cause_chain(exc)
            self.finish(status,reason_code(exc),rule_code=exc.rule_code if isinstance(exc,PolicyRejection) else None,error_cause=cause)
        else: self.finish()


class Trajectory:
    def __init__(self, root, run_id=None):
        self.root=Path(root)
        self.root.mkdir(parents=True,exist_ok=True)
        try: self.run_id=str(UUID(run_id))
        except (ValueError,TypeError,AttributeError): self.run_id=str(uuid4())
        self.path=self.root/'trajectory.jsonl'
        self.rows=[]
        self.counter=0
        self.attempts={}

    def emit(self,row):
        self.rows.append(row)
        with self.path.open('a',encoding='utf-8') as stream:
            stream.write(json.dumps(row,ensure_ascii=True)+'\n')
            stream.flush()
        self.path.chmod(0o600)

    def start(self,phase,name,portal_path=None,request_id=None):
        if phase not in PHASES or name not in NAMES: raise ValueError('Invalid trace phase/name')
        self.counter+=1
        key=(phase,name)
        self.attempts[key]=self.attempts.get(key,0)+1
        row=dict(trace_id=self.run_id,attempt=self.attempts[key],runId=self.run_id,stepId=str(self.counter),event='start',phase=phase,name=name,
                 timestamp=datetime.now(timezone.utc).isoformat(),monotonicMs=time.monotonic()*1000)
        if portal_path in ('/device_status', '/state_full'):
            row['portalPath'] = portal_path
            if isinstance(request_id, str) and re.fullmatch(r'[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}', request_id):
                row['requestId'] = request_id
        row['startedAt']=row['timestamp']
        self.emit(row)
        return row

    def end(self,start,status='success',reason='ok',artifacts=(),rule_code=None,error_cause=None):
        if status not in {'success','error','blocked','incomplete','waiting_user','cancelled'} or reason not in REASONS: raise ValueError('Invalid trace result')
        now=time.monotonic()*1000
        # References are filenames generated by runner, not user paths or labels.
        refs=[s for s in artifacts if isinstance(s,str) and re.fullmatch(r'(?:\d{3}-[a-z-]+|final|final-ui|evidence)\.(?:json|png)',s)]
        ended=datetime.now(timezone.utc).isoformat()
        safe_rule=rule_code if rule_code in RULE_CODES else None
        payload=dict(start,event='end',timestamp=ended,endedAt=ended,ruleCode=safe_rule,monotonicMs=now,
                     durationMs=round(max(0,now-start['monotonicMs']),3),status=status,reasonCode=reason,artifacts=refs)
        if start['phase'] == 'observe' and start['name'] == 'screenshot':
            for ref in refs:
                if ref.endswith('.json'):
                    try:
                        payload['uiSha256'] = hashlib.sha256((self.root / ref).read_bytes()).hexdigest()
                    except OSError:
                        pass  # Missing evidence prevents grading. Instrumentation never retries an action.
        if isinstance(error_cause,str) and _SAFE_ERROR_CAUSE_RE.fullmatch(error_cause):
            payload['errorCause']=error_cause
        self.emit(payload)

    def span(self,phase,name,*,portal_path=None,request_id=None): return Span(self,phase,name,portal_path,request_id)

    def record_tool_event(self,event):
        # Upstream event is only a reported outcome, not an exception or measured action.
        self.emit(dict(runId=self.run_id,event='tool_report',timestamp=datetime.now(timezone.utc).isoformat(),
                       monotonicMs=time.monotonic()*1000,reportedSuccess=bool(event.success),
                       name=event.tool_name if event.tool_name in NAMES else 'tool_report'))

    def summary(self, process_outcome='completed', request_id=None):
        ends=[row for row in self.rows if row['event']=='end']
        finished={r['stepId'] for r in ends}
        summary=dict(
            runId=self.runId if hasattr(self,'runId') else self.run_id,
            processOutcome=process_outcome,
            **({'requestId': request_id} if isinstance(request_id, str) and re.fullmatch(r'req_[0-9a-f]{12}', request_id) else {}),
            slowest=sorted(ends,key=lambda r:r['durationMs'],reverse=True)[:10],
            failed=[r for r in ends if r['status']=='error'],
            policyBlocked=[r for r in ends if r['status']=='blocked'],
            unfinished=[r for r in self.rows if r['event']=='start' and r['stepId'] not in finished],
            reportedToolFailures=sum(r['event']=='tool_report' and not r['reportedSuccess'] for r in self.rows),
            invalidRows=0,
            stageBreakdown=compute_stage_breakdown(self.rows),
        )
        path=self.root/'trajectory-summary.json'
        path.write_text(json.dumps(summary,indent=2),encoding='utf-8'); path.chmod(0o600)
        return summary


def _merge_interval_ms(intervals):
    if not intervals:
        return 0.0
    ordered = sorted(intervals)
    cur_s, cur_e = ordered[0]
    total = 0.0
    for s, e in ordered[1:]:
        if s <= cur_e:
            if e > cur_e:
                cur_e = e
        else:
            total += max(0.0, cur_e - cur_s)
            cur_s, cur_e = s, e
    total += max(0.0, cur_e - cur_s)
    return round(total, 3)


def compute_stage_breakdown(rows):
    """Interval-union stage timing breakdown: immune to nested or inverted spans."""
    starts = {}
    spans = []
    for r in rows:
        ev = r.get('event')
        sid = r.get('stepId')
        if ev == 'start' and sid is not None and isinstance(r.get('monotonicMs'), (int, float)):
            starts[sid] = float(r['monotonicMs'])
        elif ev == 'end' and sid is not None:
            e_ms = r.get('monotonicMs')
            dur = r.get('durationMs')
            if isinstance(e_ms, (int, float)):
                s_ms = starts.get(sid)
                if s_ms is None and isinstance(dur, (int, float)):
                    s_ms = float(e_ms) - max(0.0, float(dur))
                if s_ms is not None:
                    spans.append((min(s_ms, float(e_ms)), max(s_ms, float(e_ms)), r.get('phase'), r.get('name')))
    if not spans:
        return None
    run_iv = [(s, e) for s, e, p, n in spans if p == 'run' and n == 'execute']
    leaf_all = [(s, e) for s, e, p, n in spans if (p, n) not in (('run', 'execute'), ('orchestration', 'agent_run'))]
    total_run_ms = _merge_interval_ms(run_iv) if run_iv else _merge_interval_ms(leaf_all)
    if run_iv:
        r_s = min(s for s, _ in run_iv)
        r_e = max(e for _, e in run_iv)
        covered_in_run = _merge_interval_ms([(max(s, r_s), min(e, r_e)) for s, e in leaf_all if e > r_s and s < r_e])
        unaccounted_gap_ms = round(max(0.0, total_run_ms - covered_in_run), 3)
    else:
        unaccounted_gap_ms = 0.0

    observe_iv = [(s, e) for s, e, p, _ in spans if p == 'observe']
    ui_tree_iv = [(s, e) for s, e, p, n in spans if p == 'observe' and n == 'ui_tree']
    privacy_iv = [(s, e) for s, e, p, n in spans if p == 'observe' and n in ('privacy_before', 'privacy_after')]
    capture_iv = [(s, e) for s, e, p, n in spans if p == 'observe' and n == 'capture_transfer']
    model_iv = [(s, e) for s, e, p, _ in spans if p in ('model', 'retry', 'retry_wait')]
    connect_iv = [(s, e) for s, e, p, _ in spans if p in ('device_connect', 'init')]
    import_iv = [(s, e) for s, e, p, n in spans if p == 'init' and n == 'python_import']
    settle_iv = [(s, e) for s, e, p, n in spans if p == 'action' and n == 'settle_wait']
    action_iv = [(s, e) for s, e, p, n in spans if p == 'action' and n != 'settle_wait']
    cleanup_iv = [(s, e) for s, e, p, _ in spans if p in ('cleanup', 'verification')]

    settle_ms = _merge_interval_ms(settle_iv) if settle_iv else None
    import_ms = _merge_interval_ms(import_iv) if import_iv else None
    return {
        'totalRunMs': total_run_ms,
        'observeMs': _merge_interval_ms(observe_iv),
        'observeDetail': {
            'uiTreeMs': _merge_interval_ms(ui_tree_iv),
            'privacyMs': _merge_interval_ms(privacy_iv),
            'captureTransferMs': _merge_interval_ms(capture_iv),
        },
        'modelMs': _merge_interval_ms(model_iv),
        'waitGapMs': round((settle_ms or 0.0) + unaccounted_gap_ms, 3),
        'settleWaitMs': settle_ms,
        'unaccountedGapMs': unaccounted_gap_ms,
        'connectLaunchMs': _merge_interval_ms(connect_iv),
        'pythonImportMs': import_ms,
        'actionMs': _merge_interval_ms(action_iv),
        'cleanupVerifyMs': _merge_interval_ms(cleanup_iv),
    }
