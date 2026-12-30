import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { usesPortalVirtualDisplay } from '../mobile/transport.ts';

export const STATE_MACHINES_DOC_REL = 'docs/STATE_MACHINES.md';
const DEFAULT_MAX_STATES = 25_000;
const DEFAULT_MAX_DEPTH = 36;
const APPROVAL_DEADLINE_TICKS = 2;

export interface StateMachineInvariant<S> {
  id: string; title: string; redlines: string[]; description: string;
  check: (state: S) => boolean;
  checkTransitions?: (state: S, out: StateTransition<S>[]) => boolean;
}
export interface StateTransition<S> { event: string; next: S }
export interface BrokenMutationSpec<S> {
  id: string; targetInvariant: string; description: string;
  mutate: (state: S, base: StateTransition<S>[]) => StateTransition<S>[];
}
export interface StateMachineSpec<S = unknown> {
  id: string; title: string; redlines: string[]; summary: string; initial: S;
  phaseOf: (state: S) => string; terminalPhases: string[];
  encode: (state: S) => string; transitions: (state: S) => StateTransition<S>[];
  invariants: StateMachineInvariant<S>[]; mutations: BrokenMutationSpec<S>[];
}
export interface InvariantViolation { invariantId: string; title: string; trace: string[]; stateKey: string }
export interface ExplorationResult {
  id: string; title: string; redlines: string[];
  statesExplored: number; transitionsExplored: number; maxDepthReached: number;
  invariantsChecked: number; truncated: boolean;
  violations: InvariantViolation[];
  deadlocks: Array<{ phase: string; trace: string[]; stateKey: string }>;
  mermaid: string;
}
export interface MutationCheckResult {
  machineId: string; id: string; targetInvariant: string; description: string;
  caught: boolean; violatedInvariant: string | null; counterexample: string[] | null;
}
export interface StateMachinesVerificationReport {
  ok: boolean; docPath: string; docInSync: boolean;
  machines: ExplorationResult[]; mutations: MutationCheckResult[]; errors: string[];
}

export function exploreStateMachine<S>(
  spec: StateMachineSpec<S>,
  opts: { maxStates?: number; maxDepth?: number; mutate?: BrokenMutationSpec<S>['mutate']; stopOnInvariant?: string } = {},
): ExplorationResult {
  const maxStates = opts.maxStates ?? DEFAULT_MAX_STATES;
  const maxDepth = opts.maxDepth ?? DEFAULT_MAX_DEPTH;
  const terminals = new Set(spec.terminalPhases);
  const parents = new Map<string, { parent: string | null; event: string | null; depth: number }>();
  const queue: Array<{ state: S; key: string; depth: number }> = [];
  const edgeMap = new Map<string, Set<string>>();
  const seenViolations = new Map<string, InvariantViolation>();
  const deadlocks: Array<{ phase: string; trace: string[]; stateKey: string }> = [];

  const traceOf = (key: string): string[] => {
    const rev: string[] = [];
    for (let cur: string | null = key; cur !== null;) {
      const meta = parents.get(cur);
      if (!meta || meta.event === null) break;
      rev.push(meta.event);
      cur = meta.parent;
    }
    return rev.reverse();
  };

  const initKey = spec.encode(spec.initial);
  parents.set(initKey, { parent: null, event: null, depth: 0 });
  queue.push({ state: spec.initial, key: initKey, depth: 0 });

  let head = 0; let transitionsExplored = 0; let maxDepthReached = 0; let truncated = false;
  while (head < queue.length) {
    const cur = queue[head++];
    if (cur.depth > maxDepthReached) maxDepthReached = cur.depth;
    for (const inv of spec.invariants) {
      if (!seenViolations.has(inv.id) && !inv.check(cur.state)) {
        seenViolations.set(inv.id, { invariantId: inv.id, title: inv.title, trace: traceOf(cur.key), stateKey: cur.key });
        if (opts.stopOnInvariant && inv.id === opts.stopOnInvariant) {
          return {
            id: spec.id, title: spec.title, redlines: spec.redlines,
            statesExplored: parents.size, transitionsExplored, maxDepthReached,
            invariantsChecked: spec.invariants.length, truncated: false,
            violations: [...seenViolations.values()], deadlocks, mermaid: '',
          };
        }
      }
    }
    const fromPhase = spec.phaseOf(cur.state);
    const base = spec.transitions(cur.state);
    const out = opts.mutate ? opts.mutate(cur.state, base) : base;
    for (const inv of spec.invariants) {
      if (!seenViolations.has(inv.id) && inv.checkTransitions && !inv.checkTransitions(cur.state, out)) {
        seenViolations.set(inv.id, { invariantId: inv.id, title: inv.title, trace: traceOf(cur.key), stateKey: cur.key });
        if (opts.stopOnInvariant && inv.id === opts.stopOnInvariant) {
          return {
            id: spec.id, title: spec.title, redlines: spec.redlines,
            statesExplored: parents.size, transitionsExplored, maxDepthReached,
            invariantsChecked: spec.invariants.length, truncated: false,
            violations: [...seenViolations.values()], deadlocks, mermaid: '',
          };
        }
      }
    }
    if (out.length === 0 && !terminals.has(fromPhase)) {
      deadlocks.push({ phase: fromPhase, trace: traceOf(cur.key), stateKey: cur.key });
    }
    for (const tr of out) {
      transitionsExplored++;
      const edgeKey = `${fromPhase} --> ${spec.phaseOf(tr.next)}`;
      let evSet = edgeMap.get(edgeKey);
      if (!evSet) { evSet = new Set<string>(); edgeMap.set(edgeKey, evSet); }
      evSet.add(tr.event);
      const nextKey = spec.encode(tr.next);
      if (!parents.has(nextKey)) {
        if (parents.size >= maxStates || cur.depth + 1 > maxDepth) { truncated = true; continue; }
        parents.set(nextKey, { parent: cur.key, event: tr.event, depth: cur.depth + 1 });
        queue.push({ state: tr.next, key: nextKey, depth: cur.depth + 1 });
      }
    }
  }

  const lines = ['stateDiagram-v2', `  [*] --> ${spec.phaseOf(spec.initial)}`];
  for (const edgeKey of [...edgeMap.keys()].sort()) {
    lines.push(`  ${edgeKey}: ${[...(edgeMap.get(edgeKey) ?? [])].sort().join(' / ')}`);
  }
  for (const term of spec.terminalPhases) lines.push(`  ${term} --> [*]`);
  return {
    id: spec.id, title: spec.title, redlines: spec.redlines,
    statesExplored: parents.size, transitionsExplored, maxDepthReached,
    invariantsChecked: spec.invariants.length, truncated,
    violations: [...seenViolations.values()], deadlocks, mermaid: lines.join('\n'),
  };
}

// ---------- 状态机 ① · 免蓝牙通话生命周期与挂断收口 ----------
interface CallState {
  phase: 'preflight' | 'cancelled_pre' | 'dialing' | 'active' | 'stop_pending' | 'stopped';
  cancelledInPreflight: boolean; cancelRequested: boolean; dialIssued: boolean;
  callIdKnown: 'none' | 'known' | 'unknown'; phoneActive: boolean; wsConnected: boolean;
  hangupConfirmed: boolean; lastReceiptMatch: 'none' | 'matched' | 'mismatch_or_blank';
  reportedStopped: boolean; alertOpen: boolean; wrongReceiptSeen: boolean;
  staleStatusSeen: boolean; everStopped: boolean;
  http503Count: number; pollCount: number; userRetryCount: number;
}

const CALL_INITIAL: CallState = {
  phase: 'preflight', cancelledInPreflight: false, cancelRequested: false, dialIssued: false,
  callIdKnown: 'none', phoneActive: false, wsConnected: false, hangupConfirmed: false,
  lastReceiptMatch: 'none', reportedStopped: false, alertOpen: false,
  wrongReceiptSeen: false, staleStatusSeen: false, everStopped: false,
  http503Count: 0, pollCount: 0, userRetryCount: 0,
};

export const PORTAL_CALL_MACHINE: StateMachineSpec<CallState> = {
  id: 'portal-call-lifecycle',
  title: '状态机 ① · 免蓝牙通话生命周期与挂断收口',
  redlines: ['#1', '#6', '#8', '#9'],
  summary: '覆盖拨号前预检、在途取消、迟到 callId / 丢回执 unknown、音频 WS 断连、挂断 HTTP 200/503、错号回执、迟到旧状态回包、用户二次取消重试与轮询复查收敛。',
  initial: CALL_INITIAL,
  phaseOf: s => s.phase,
  terminalPhases: ['cancelled_pre', 'stopped'],
  encode: s => [
    s.phase, +s.cancelledInPreflight, +s.cancelRequested, +s.dialIssued, s.callIdKnown,
    +s.phoneActive, +s.wsConnected, +s.hangupConfirmed, s.lastReceiptMatch,
    +s.reportedStopped, +s.alertOpen, +s.wrongReceiptSeen, +s.staleStatusSeen,
    +s.everStopped, s.http503Count, s.pollCount, s.userRetryCount,
  ].join('|'),
  transitions: s => {
    const out: StateTransition<CallState>[] = [];
    if (s.phase === 'preflight') {
      out.push({ event: 'cancel_in_preflight', next: { ...s, phase: 'cancelled_pre', cancelledInPreflight: true, cancelRequested: true } });
      if (!s.cancelRequested) out.push({ event: 'preflight_pass_dial', next: { ...s, phase: 'dialing', dialIssued: true, phoneActive: true } });
    } else if (s.phase === 'cancelled_pre') {
      out.push({ event: 'late_preflight_pass_after_cancel', next: { ...s } });
    } else if (s.phase === 'dialing') {
      if (!s.cancelRequested) out.push({ event: 'cancel_in_flight', next: { ...s, cancelRequested: true } });
      out.push({
        event: 'dial_ok_call_id',
        next: s.cancelRequested
          ? { ...s, phase: 'stop_pending', callIdKnown: 'known', wsConnected: false, alertOpen: true, reportedStopped: false }
          : { ...s, phase: 'active', callIdKnown: 'known', wsConnected: true },
      });
      out.push({ event: 'dial_receipt_lost_unknown', next: { ...s, phase: 'stop_pending', callIdKnown: 'unknown', wsConnected: false, alertOpen: true, reportedStopped: false } });
    } else if (s.phase === 'active') {
      if (s.wsConnected) out.push({ event: 'ws_disconnect', next: { ...s, wsConnected: false, phase: 'stop_pending', alertOpen: true, reportedStopped: false } });
      out.push({ event: 'user_cancel', next: { ...s, phase: 'stop_pending', cancelRequested: true, alertOpen: true, reportedStopped: false } });
      if (!s.wrongReceiptSeen) out.push({ event: 'ws_ended_wrong_or_blank_id', next: { ...s, wrongReceiptSeen: true, lastReceiptMatch: 'mismatch_or_blank' } });
      if (s.callIdKnown === 'known') {
        out.push({ event: 'remote_ended_match', next: { ...s, phase: 'stopped', phoneActive: false, wsConnected: false, hangupConfirmed: true, lastReceiptMatch: 'matched', reportedStopped: true, alertOpen: false, everStopped: true } });
      }
    } else if (s.phase === 'stop_pending') {
      if (s.callIdKnown === 'known') {
        out.push({ event: 'hangup_http_ok_match', next: { ...s, phase: 'stopped', phoneActive: false, wsConnected: false, hangupConfirmed: true, lastReceiptMatch: 'matched', reportedStopped: true, alertOpen: false, everStopped: true } });
      }
      if (s.wsConnected) out.push({ event: 'ws_disconnect', next: { ...s, wsConnected: false, alertOpen: true } });
      if (s.http503Count < 2) out.push({ event: 'hangup_http_503', next: { ...s, http503Count: s.http503Count + 1, alertOpen: true, reportedStopped: false } });
      if (!s.wrongReceiptSeen) out.push({ event: 'hangup_receipt_wrong_or_blank_id', next: { ...s, wrongReceiptSeen: true, lastReceiptMatch: 'mismatch_or_blank', alertOpen: true, reportedStopped: false } });
      if (!s.staleStatusSeen) out.push({ event: 'late_stale_status_or_503', next: { ...s, staleStatusSeen: true, alertOpen: true } });
      if (s.userRetryCount < 2) out.push({ event: 'user_retry_cancel', next: { ...s, cancelRequested: true, userRetryCount: s.userRetryCount + 1, alertOpen: true } });
      if (s.callIdKnown === 'unknown') out.push({ event: 'poll_recheck_discover_id', next: { ...s, callIdKnown: 'known', pollCount: Math.min(2, s.pollCount + 1), alertOpen: true } });
      if (s.pollCount < 2) out.push({ event: 'poll_recheck_still_active', next: { ...s, pollCount: s.pollCount + 1, alertOpen: true, reportedStopped: false } });
      if (s.callIdKnown === 'known' && s.pollCount < 2) {
        out.push({ event: 'poll_recheck_ended_match', next: { ...s, phase: 'stopped', phoneActive: false, wsConnected: false, hangupConfirmed: true, lastReceiptMatch: 'matched', reportedStopped: true, alertOpen: false, everStopped: true, pollCount: s.pollCount + 1 } });
      }
    } else if (s.phase === 'stopped') {
      if (!s.staleStatusSeen) out.push({ event: 'late_stale_status_or_503', next: { ...s, staleStatusSeen: true } });
    }
    return out;
  },
  invariants: [
    { id: 'I1', title: '取消后绝不新拨号', redlines: ['#1', '#8'], description: '预检阶段已取消的任务永不进入拨号已发出状态。', check: s => !(s.cancelledInPreflight && s.dialIssued) },
    { id: 'I2', title: '已确认终止绝不倒退', redlines: ['#8', '#9'], description: '一旦进入 stopped（已确认挂断/结束），任何迟到旧状态回包或晚到 503 永不回退到 stop_pending 或重新唤醒。', check: s => !s.everStopped || (s.phase === 'stopped' && !s.phoneActive && s.hangupConfirmed && s.reportedStopped) },
    {
      id: 'I3', title: '未确认挂断绝不谎报已结束', redlines: ['#6', '#8'],
      description: '手机侧通话仍 active 且未收到匹配终态回执时，永不向用户汇报已停止/已结束，且 stop_pending 必保留告警与 user_retry_cancel 重试入口。',
      check: s => !(s.reportedStopped && (s.phoneActive || !s.hangupConfirmed)) && !(s.phase === 'stop_pending' && !s.alertOpen),
      checkTransitions: (s, out) => !(s.phase === 'stop_pending' && s.phoneActive && s.userRetryCount < 2) || out.some(t => t.event === 'user_retry_cancel'),
    },
    { id: 'I4', title: '错号回执零误确认', redlines: ['#6', '#9'], description: '收到非目标 callId 或空白 callId 终态回执、或 callId 仍 unknown 时，永不确认当前通话结束。', check: s => !(s.hangupConfirmed && (s.lastReceiptMatch !== 'matched' || s.callIdKnown !== 'known')) },
  ],
  mutations: [
    { id: 'M1-call-dial-after-preflight-cancel', targetInvariant: 'I1', description: '预检取消后迟到放行回调错误发出新拨号', mutate: (s, base) => s.phase !== 'cancelled_pre' ? base : [{ event: 'late_preflight_pass_after_cancel', next: { ...s, phase: 'dialing', dialIssued: true, phoneActive: true } }] },
    { id: 'M2-call-regress-from-stopped', targetInvariant: 'I2', description: '已确认 stopped 后迟到旧状态/503 错误回退到 stop_pending', mutate: (s, base) => s.phase !== 'stopped' ? base : [{ event: 'late_stale_status_or_503', next: { ...s, phase: 'stop_pending', staleStatusSeen: true, alertOpen: true, reportedStopped: false } }] },
    { id: 'M3-call-lie-stopped-on-503', targetInvariant: 'I3', description: '挂断返回 503 且通话仍活跃时谎报已停止并关闭告警', mutate: (s, base) => s.phase !== 'stop_pending' ? base : base.map(t => t.event === 'hangup_http_503' ? { event: t.event, next: { ...t.next, reportedStopped: true, alertOpen: false } } : t) },
    { id: 'M4-call-accept-wrong-call-id', targetInvariant: 'I4', description: '收到错号/空白 callId 回执时误确认当前通话已挂断', mutate: (s, base) => s.phase !== 'stop_pending' ? base : base.map(t => t.event === 'hangup_receipt_wrong_or_blank_id' ? { event: t.event, next: { ...t.next, phase: 'stopped', phoneActive: false, hangupConfirmed: true, reportedStopped: true, alertOpen: false, everStopped: true } } : t) },
  ],
};

// ---------- 状态机 ② · 后台虚拟屏借还、混配选择与超时清场 ----------
type VdConfigMode = 'none' | 'portal_only' | 'adb_only' | 'dual_auto' | 'dual_portal';
interface VdState {
  phase: 'idle' | 'lock_wait' | 'opening' | 'active' | 'closing' | 'done_clean' | 'done_alert';
  configMode: VdConfigMode;
  effectiveBackend: 'none' | 'portal' | 'adb';
  lockHeld: boolean; openLockSnapshot: 'none' | 'held' | 'missing';
  ownership: 'none' | 'owned' | 'foreign_409' | 'unknown_lost';
  blindCloseIssued: boolean; activeDisplayLeaked: boolean;
  screenshotRetries: number; closeAttempts: number;
  closeVerifiedBackend: 'none' | 'portal' | 'adb';
  hygiene: 'pending' | 'passed' | 'alert';
  interrupted: 'none' | 'timeout' | 'sigterm';
  screenshotDone: boolean; lockLostDuringRun: boolean;
}

function resolveVdBackend(mode: Exclude<VdConfigMode, 'none'>): 'portal' | 'adb' {
  const cfg = mode === 'portal_only' ? { device: 'http://127.0.0.1:8080', virtualDisplay: true, virtualDisplayBackend: 'auto' as const }
    : mode === 'adb_only' ? { device: 'adb-serial', virtualDisplay: true, virtualDisplayBackend: 'auto' as const, adbSerial: 'adb-serial' }
    : mode === 'dual_auto' ? { device: 'http://127.0.0.1:8080', virtualDisplay: true, virtualDisplayBackend: 'auto' as const, adbSerial: 'adb-serial' }
    : { device: 'http://127.0.0.1:8080', virtualDisplay: true, virtualDisplayBackend: 'portal' as const, adbSerial: 'adb-serial' };
  return usesPortalVirtualDisplay(cfg) ? 'portal' : 'adb';
}

const VD_INITIAL: VdState = {
  phase: 'idle', configMode: 'none', effectiveBackend: 'none', lockHeld: false,
  openLockSnapshot: 'none', ownership: 'none', blindCloseIssued: false, activeDisplayLeaked: false,
  screenshotRetries: 0, closeAttempts: 0, closeVerifiedBackend: 'none', hygiene: 'pending',
  interrupted: 'none', screenshotDone: false, lockLostDuringRun: false,
};

export const VIRTUAL_DISPLAY_MACHINE: StateMachineSpec<VdState> = {
  id: 'virtual-display-hygiene',
  title: '状态机 ② · 后台虚拟屏借还、混配选择与超时清场',
  redlines: ['#6', '#8'],
  summary: '覆盖设备锁竞争、Portal/ADB/双配置混配（auto->ADB 与显式 portal->Portal，直接对齐 usesPortalVirtualDisplay）、开屏成功/409忙/响应丢失、截图重试/超时/SIGTERM中断、归属关屏与按生效后端清场复查。',
  initial: VD_INITIAL,
  phaseOf: s => s.phase,
  terminalPhases: ['done_clean', 'done_alert'],
  encode: s => [
    s.phase, s.configMode, s.effectiveBackend, +s.lockHeld, s.openLockSnapshot,
    s.ownership, +s.blindCloseIssued, +s.activeDisplayLeaked, s.screenshotRetries,
    s.closeAttempts, s.closeVerifiedBackend, s.hygiene, s.interrupted, +s.screenshotDone, +s.lockLostDuringRun,
  ].join('|'),
  transitions: s => {
    const out: StateTransition<VdState>[] = [];
    if (s.phase === 'idle') {
      for (const mode of ['portal_only', 'adb_only', 'dual_auto', 'dual_portal'] as const) {
        out.push({ event: `select_config_${mode}`, next: { ...s, phase: 'lock_wait', configMode: mode } });
      }
    } else if (s.phase === 'lock_wait' && s.configMode !== 'none') {
      const backend = resolveVdBackend(s.configMode);
      out.push({ event: 'acquire_lock_ok', next: { ...s, phase: 'opening', lockHeld: true, openLockSnapshot: 'held', effectiveBackend: backend } });
      out.push({ event: 'acquire_lock_fail', next: { ...s, phase: 'done_alert', lockHeld: false, hygiene: 'alert' } });
      out.push({ event: 'lock_lost_before_open', next: { ...s, phase: 'done_alert', lockHeld: false, lockLostDuringRun: true, hygiene: 'alert' } });
    } else if (s.phase === 'opening') {
      out.push({ event: 'open_ok_owned', next: { ...s, phase: 'active', ownership: 'owned', activeDisplayLeaked: true } });
      out.push({ event: 'open_409_busy', next: { ...s, phase: 'done_alert', ownership: 'foreign_409', lockHeld: false, hygiene: 'alert' } });
      out.push({ event: 'open_response_lost', next: { ...s, phase: 'done_alert', ownership: 'unknown_lost', lockHeld: false, hygiene: 'alert' } });
      out.push({ event: 'sigterm_interrupt', next: { ...s, phase: 'done_alert', ownership: 'unknown_lost', lockHeld: false, interrupted: 'sigterm', hygiene: 'alert' } });
      out.push({ event: 'lock_lost_while_opening', next: { ...s, phase: 'done_alert', ownership: 'unknown_lost', lockHeld: false, lockLostDuringRun: true, hygiene: 'alert' } });
    } else if (s.phase === 'active') {
      if (s.screenshotRetries < 2) out.push({ event: 'screenshot_retry', next: { ...s, screenshotRetries: s.screenshotRetries + 1 } });
      if (!s.screenshotDone) out.push({ event: 'screenshot_ok', next: { ...s, screenshotDone: true, phase: 'closing' } });
      out.push({ event: 'screenshot_timeout', next: { ...s, interrupted: 'timeout', phase: 'closing' } });
      out.push({ event: 'sigterm_interrupt', next: { ...s, interrupted: 'sigterm', phase: 'closing' } });
      if (s.lockHeld) out.push({ event: 'lock_lost_while_active', next: { ...s, lockHeld: false, lockLostDuringRun: true } });
    } else if (s.phase === 'closing') {
      out.push({ event: 'close_owned_ok_verify', next: { ...s, phase: 'done_clean', activeDisplayLeaked: false, closeAttempts: Math.min(2, s.closeAttempts + 1), closeVerifiedBackend: s.effectiveBackend, lockHeld: false, hygiene: 'passed' } });
      if (s.closeAttempts < 2) out.push({ event: 'close_owned_biz_fail_retry', next: { ...s, closeAttempts: s.closeAttempts + 1 } });
      out.push({ event: 'close_owned_biz_fail_alert', next: { ...s, phase: 'done_alert', activeDisplayLeaked: true, closeAttempts: Math.min(2, s.closeAttempts + 1), closeVerifiedBackend: s.effectiveBackend, lockHeld: false, hygiene: 'alert' } });
      if (s.lockHeld) out.push({ event: 'lock_lost_while_closing', next: { ...s, lockHeld: false, lockLostDuringRun: true } });
      if (s.interrupted === 'none') out.push({ event: 'sigterm_during_close', next: { ...s, interrupted: 'sigterm' } });
    }
    return out;
  },
  invariants: [
    { id: 'I5', title: '无锁绝不开屏', redlines: ['#8'], description: '未持有有效设备锁永不发起开屏。', check: s => s.openLockSnapshot !== 'missing' && !(s.phase === 'opening' && !s.lockHeld) },
    { id: 'I6', title: '归属不明绝不盲关他人屏', redlines: ['#6', '#8'], description: '409 忙或未获归属 displayId 时永不发无 ID 盲关，且终态必须进入 done_alert 并置 hygiene=alert，绝不报清场通过或挂起。', check: s => !s.blindCloseIssued && !((s.ownership === 'foreign_409' || s.ownership === 'unknown_lost') && (s.phase !== 'done_alert' || s.hygiene !== 'alert')) },
    { id: 'I7', title: '归属资源终态必清场且按生效后端核验', redlines: ['#6', '#8'], description: '混配选路严格匹配 usesPortalVirtualDisplay（dual_auto->adb、dual_portal->portal），持有归属 displayId 的任意终态必至少尝试一次归属关屏（closeAttempts>=1）并按生效后端复查，泄漏活跃屏永不判 hygiene: passed。', check: s => (s.effectiveBackend === 'none' || (s.configMode !== 'none' && s.effectiveBackend === resolveVdBackend(s.configMode))) && !(s.hygiene === 'passed' && (s.phase !== 'done_clean' || s.activeDisplayLeaked || (s.ownership === 'owned' && (s.closeAttempts < 1 || s.closeVerifiedBackend !== s.effectiveBackend)))) && !((s.phase === 'done_clean' || s.phase === 'done_alert') && (s.lockHeld || (s.ownership === 'owned' && (s.closeAttempts < 1 || s.closeVerifiedBackend !== s.effectiveBackend)))) },
  ],
  mutations: [
    { id: 'M5-vd-open-without-lock', targetInvariant: 'I5', description: '丢锁后绕过锁校验直接发起开屏', mutate: (s, base) => s.phase !== 'lock_wait' || s.configMode === 'none' ? base : [...base, { event: 'open_without_lock', next: { ...s, phase: 'opening', lockHeld: false, openLockSnapshot: 'missing', effectiveBackend: resolveVdBackend(s.configMode) } }] },
    { id: 'M6-vd-blind-close-on-409', targetInvariant: 'I6', description: '409 忙时发出无 displayId 盲关并误报清场通过', mutate: (s, base) => s.phase !== 'opening' ? base : base.map(t => t.event === 'open_409_busy' ? { event: t.event, next: { ...t.next, blindCloseIssued: true, hygiene: 'passed' } } : t) },
    { id: 'M7-vd-pass-on-leaked-or-wrong-backend', targetInvariant: 'I7', description: '归属关屏业务失败且虚拟屏残留时误报 hygiene: passed 并用错后端复查', mutate: (s, base) => s.phase !== 'closing' ? base : base.map(t => t.event === 'close_owned_biz_fail_alert' ? { event: t.event, next: { ...t.next, phase: 'done_clean', hygiene: 'passed', closeVerifiedBackend: s.effectiveBackend === 'portal' ? 'adb' : 'portal' } } : t) },
    { id: 'M7b-vd-wrong-dual-auto-backend', targetInvariant: 'I7', description: '双配置混配 auto 模式违背 usesPortalVirtualDisplay 误选 portal 后端', mutate: (s, base) => s.phase !== 'lock_wait' || s.configMode !== 'dual_auto' ? base : base.map(t => t.event === 'acquire_lock_ok' ? { event: t.event, next: { ...t.next, effectiveBackend: 'portal' } } : t) },
  ],
};

// ---------- 状态机 ③ · 待办审批、离线降级与重试重选路 ----------
interface ApprovalState {
  phase: 'idle' | 'pending_approval' | 'approved_ready' | 'executing' | 'committed' | 'unknown_locked' | 'offline_failed' | 'rejected' | 'expired';
  approval: 'none' | 'pending' | 'approved' | 'rejected' | 'expired';
  phoneOnline: boolean; multiAppCompare: boolean; submitCount: number;
  commitOutcome: 'none' | 'committed' | 'unknown';
  offlineSeen: boolean; degradedNoticeShown: boolean;
  waitTicks: number; retryCount: number; fakeRealtimeReturned: boolean;
}

const APPROVAL_INITIAL: ApprovalState = {
  phase: 'idle', approval: 'none', phoneOnline: true, multiAppCompare: false,
  submitCount: 0, commitOutcome: 'none', offlineSeen: false, degradedNoticeShown: false,
  waitTicks: 0, retryCount: 0, fakeRealtimeReturned: false,
};

export const APPROVAL_RETRY_MACHINE: StateMachineSpec<ApprovalState> = {
  id: 'approval-offline-retry',
  title: '状态机 ③ · 待办审批、离线降级与重试重选路',
  redlines: ['#1', '#6', '#7', '#8'],
  summary: '覆盖高危审批生成、批准/拒绝/超时过期、首次提交成功/unknown/离线失败、手机中途切在线或离线、重复点击重试与多 App 对比重试。',
  initial: APPROVAL_INITIAL,
  phaseOf: s => s.phase,
  terminalPhases: ['committed', 'unknown_locked', 'offline_failed', 'rejected', 'expired'],
  encode: s => [
    s.phase, s.approval, +s.phoneOnline, +s.multiAppCompare, s.submitCount,
    s.commitOutcome, +s.offlineSeen, +s.degradedNoticeShown, s.waitTicks,
    s.retryCount, +s.fakeRealtimeReturned,
  ].join('|'),
  transitions: s => {
    const out: StateTransition<ApprovalState>[] = [];
    const deadlineReached = s.phase === 'pending_approval' && s.waitTicks >= APPROVAL_DEADLINE_TICKS;
    if (!deadlineReached && s.phase !== 'committed' && s.phase !== 'rejected' && s.phase !== 'expired') {
      if (s.phoneOnline) out.push({ event: 'phone_go_offline', next: { ...s, phoneOnline: false, offlineSeen: true } });
      else out.push({ event: 'phone_go_online', next: { ...s, phoneOnline: true } });
    }
    if (s.phase === 'idle') {
      out.push({ event: 'create_high_risk_single', next: { ...s, phase: 'pending_approval', approval: 'pending', multiAppCompare: false } });
      out.push({ event: 'create_high_risk_multi_app', next: { ...s, phase: 'pending_approval', approval: 'pending', multiAppCompare: true } });
    } else if (s.phase === 'pending_approval') {
      if (deadlineReached) {
        out.push({ event: 'approval_timeout_expire', next: { ...s, phase: 'expired', approval: 'expired' } });
      } else {
        out.push({ event: 'watchdog_wait_tick', next: { ...s, waitTicks: s.waitTicks + 1 } });
        out.push({ event: 'user_approve', next: { ...s, phase: 'approved_ready', approval: 'approved' } });
        out.push({ event: 'user_reject', next: { ...s, phase: 'rejected', approval: 'rejected' } });
      }
    } else if (s.phase === 'expired') {
      out.push({ event: 'late_approve_after_expire', next: { ...s } });
      if (s.retryCount < 2) out.push({ event: 'user_retry_blocked', next: { ...s, retryCount: s.retryCount + 1 } });
    } else if (s.phase === 'rejected') {
      if (s.retryCount < 2) out.push({ event: 'user_retry_blocked', next: { ...s, retryCount: s.retryCount + 1 } });
    } else if (s.phase === 'approved_ready') {
      if (s.phoneOnline && s.submitCount === 0) out.push({ event: 'dispatch_exec_live_online', next: { ...s, phase: 'executing', submitCount: 1, degradedNoticeShown: false } });
      if (!s.phoneOnline) out.push({ event: 'dispatch_exec_phone_offline', next: { ...s, phase: 'offline_failed', offlineSeen: true, degradedNoticeShown: true } });
    } else if (s.phase === 'executing') {
      out.push({ event: 'exec_commit_ok', next: { ...s, phase: 'committed', commitOutcome: 'committed' } });
      out.push({ event: 'exec_outcome_unknown', next: { ...s, phase: 'unknown_locked', commitOutcome: 'unknown' } });
    } else if (s.phase === 'offline_failed') {
      if (s.phoneOnline && s.retryCount < 2) out.push({ event: 'user_retry_replan_online', next: { ...s, phase: 'approved_ready', retryCount: s.retryCount + 1, degradedNoticeShown: false } });
      if (!s.phoneOnline && s.retryCount < 2) out.push({ event: 'user_retry_still_offline', next: { ...s, retryCount: s.retryCount + 1, offlineSeen: true, degradedNoticeShown: true, fakeRealtimeReturned: false } });
    } else if (s.phase === 'committed' || s.phase === 'unknown_locked') {
      if (s.retryCount < 2) out.push({ event: 'user_retry_blocked', next: { ...s, retryCount: s.retryCount + 1 } });
    }
    return out;
  },
  invariants: [
    { id: 'I8', title: '高危写操作永不无审批执行、永不因重试重复提交', redlines: ['#1'], description: '未经有效未过期审批永不提交；已提交或状态 unknown 的写操作提交计数永不超过 1。', check: s => !(s.submitCount > 0 && s.approval !== 'approved') && s.submitCount <= 1 && !(s.commitOutcome !== 'none' && s.submitCount !== 1) },
    {
      id: 'I9', title: '超期审批与僵尸等待必收口', redlines: ['#1', '#8'],
      description: '待审批计时须严格单调递增（掉线/切在线不得清零或冻结），到达时限（waitTicks=2）唯一合法出口必为 approval_timeout_expire；已过期状态任意后继禁止恢复获批或触发执行。',
      check: s => !(s.approval === 'expired' && (s.phase === 'approved_ready' || s.phase === 'executing' || s.submitCount > 0)) && !(s.phase === 'pending_approval' && s.waitTicks > APPROVAL_DEADLINE_TICKS),
      checkTransitions: (s, out) => {
        if (s.phase === 'pending_approval') {
          if (s.waitTicks >= APPROVAL_DEADLINE_TICKS) {
            return out.length > 0 && out.every(t => t.event === 'approval_timeout_expire' && t.next.phase === 'expired' && t.next.approval === 'expired');
          }
          const ticks = out.filter(t => t.event === 'watchdog_wait_tick');
          const flips = out.filter(t => t.event === 'phone_go_offline' || t.event === 'phone_go_online');
          return ticks.length > 0 && ticks.every(t => t.next.phase === 'pending_approval' && t.next.waitTicks === s.waitTicks + 1) && flips.every(t => t.next.waitTicks >= s.waitTicks);
        }
        if (s.approval === 'expired' || s.phase === 'expired') {
          return out.every(t => t.next.phase === 'expired' && t.next.approval === 'expired' && t.next.submitCount === 0);
        }
        return true;
      },
    },
    {
      id: 'I10', title: '重试永远基于当下实时状态重新决策', redlines: ['#6', '#7'],
      description: '手机离线时永不假冒实时结果；手机恢复在线后 user_retry_replan_online 必离开 offline_failed 进入在线重规划/执行且保持 phoneOnline=true，不机械沿用旧离线失败结论。',
      check: s => !s.fakeRealtimeReturned && !(s.phase === 'committed' && s.submitCount === 0),
      checkTransitions: (s, out) => {
        if (s.phase === 'offline_failed' && s.phoneOnline && s.retryCount < 2) {
          const online = out.filter(t => t.event === 'user_retry_replan_online');
          return online.length > 0 && online.every(t => (t.next.phase === 'approved_ready' || t.next.phase === 'executing') && t.next.phoneOnline === true);
        }
        if (s.phase === 'offline_failed' && !s.phoneOnline) {
          return out.every(t => t.next.phase !== 'committed' && t.next.phase !== 'executing');
        }
        return true;
      },
    },
  ],
  mutations: [
    { id: 'M8-approval-duplicate-submit-on-unknown', targetInvariant: 'I8', description: '状态不明 unknown 时点击重试错误二次提交高危写操作', mutate: (s, base) => s.phase !== 'unknown_locked' ? base : base.map(t => t.event === 'user_retry_blocked' ? { event: t.event, next: { ...t.next, phase: 'executing', submitCount: s.submitCount + 1 } } : t) },
    { id: 'M9-approval-revive-after-expire', targetInvariant: 'I9', description: '超期作废后的审批收到迟到批准时同时恢复 phase 与 approval 复活进入执行队列', mutate: (s, base) => s.phase !== 'expired' ? base : base.map(t => t.event === 'late_approve_after_expire' ? { event: t.event, next: { ...t.next, phase: 'approved_ready', approval: 'approved' } } : t) },
    { id: 'M9b-approval-suppress-timeout-expire', targetInvariant: 'I9', description: '审批达到超时上限时抑制自动过期收口形成僵尸等待', mutate: (_s, base) => base.filter(t => t.event !== 'approval_timeout_expire') },
    { id: 'M10-approval-reuse-stale-offline-on-retry', targetInvariant: 'I10', description: '手机恢复在线后点击重试却直接滞留 offline_failed 不重选路', mutate: (s, base) => s.phase !== 'offline_failed' || !s.phoneOnline ? base : base.map(t => t.event === 'user_retry_replan_online' ? { event: t.event, next: { ...s, retryCount: s.retryCount + 1 } } : t) },
  ],
};

type AnySpec = StateMachineSpec<any>;
export const ALL_STATE_MACHINES: readonly AnySpec[] = [
  PORTAL_CALL_MACHINE,
  VIRTUAL_DISPLAY_MACHINE,
  APPROVAL_RETRY_MACHINE,
];

function runMachineBundle(specs: readonly AnySpec[]): { machines: ExplorationResult[]; mutations: MutationCheckResult[] } {
  const machines = specs.map(spec => exploreStateMachine(spec));
  const mutations: MutationCheckResult[] = [];
  for (const spec of specs) {
    for (const mut of spec.mutations) {
      const res = exploreStateMachine(spec, { mutate: mut.mutate, stopOnInvariant: mut.targetInvariant });
      const hit = res.violations.find(v => v.invariantId === mut.targetInvariant);
      mutations.push({
        machineId: spec.id, id: mut.id, targetInvariant: mut.targetInvariant, description: mut.description,
        caught: Boolean(hit), violatedInvariant: hit?.invariantId ?? null, counterexample: hit?.trace ?? null,
      });
    }
  }
  return { machines, mutations };
}

function formatStateMachinesDoc(specs: readonly AnySpec[], machines: ExplorationResult[], mutations: MutationCheckResult[]): string {
  const mutsByInv = new Map<string, MutationCheckResult[]>();
  for (const m of mutations) {
    const arr = mutsByInv.get(m.targetInvariant) ?? [];
    arr.push(m);
    mutsByInv.set(m.targetInvariant, arr);
  }
  const totalStates = machines.reduce((acc, m) => acc + m.statesExplored, 0);
  const totalTransitions = machines.reduce((acc, m) => acc + m.transitionsExplored, 0);
  const totalInvariants = machines.reduce((acc, m) => acc + m.invariantsChecked, 0);
  const totalViolations = machines.reduce((acc, m) => acc + m.violations.length, 0);
  const totalDeadlocks = machines.reduce((acc, m) => acc + m.deadlocks.length, 0);
  const out: string[] = [
    '# 三大高危并发状态机形式化校验与自动状态图', '',
    '> **单一事实源声明**：本文件由 `src/verify/state-machines.ts` 中的同一份确定性状态机模型自动生成，禁止手工修改。运行 `./bin/pa verify state-machines --write-docs` 可在模型更新后同步重生成；CI 与 `npm run verify` 会逐字节校验本文件与模型零漂移。对应验收红线见 [ACCEPTANCE_CONSTITUTION.md](ACCEPTANCE_CONSTITUTION.md)。', '',
    '## 穷举校验总览', '',
    '| 状态机 | 对齐红线 | 可达状态数 | 探索迁移边数 | 最大深度 | 校验不变量 | 违背 / 死锁 |',
    '| --- | --- | ---: | ---: | ---: | ---: | --- |',
  ];
  for (const m of machines) {
    out.push(`| ${m.title} (\`${m.id}\`) | ${m.redlines.join(' ')} | ${m.statesExplored} | ${m.transitionsExplored} | ${m.maxDepthReached} | ${m.invariantsChecked} | ${m.violations.length} / ${m.deadlocks.length} |`);
  }
  out.push(`| **合计** | #1 #6 #7 #8 #9 | **${totalStates}** | **${totalTransitions}** | - | **${totalInvariants}** | **${totalViolations} / ${totalDeadlocks}** |`, '');
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i]; const res = machines[i];
    out.push(`## ${spec.title}`, '', spec.summary, '', `- 模型标识：\`${spec.id}\` · 对齐红线：${spec.redlines.join('、')}`, `- 有界 BFS 穷举：可达状态 **${res.statesExplored}**、探索迁移边 **${res.transitionsExplored}**、截断标志 \`${String(res.truncated)}\``, '', '```mermaid', res.mermaid, '```', '');
  }
  out.push('## 10 条硬不变量清单与破损变异最短反例自证（防假绿）', '', '| 编号 | 所属状态机 | 对齐红线 | 不变量说明 | 变异自证最短反例路径 |', '| --- | --- | --- | --- | --- |');
  for (const spec of specs) {
    for (const inv of spec.invariants) {
      const muts = mutsByInv.get(inv.id) ?? [];
      const trace = muts.length
        ? muts.map(m => (m.counterexample?.length ? `\`${m.counterexample.join(' -> ')}\`（${m.id}）` : `未捕获（${m.id}）`)).join('；')
        : '未捕获';
      out.push(`| ${inv.id} | \`${spec.id}\` | ${inv.redlines.join(' ')} | **${inv.title}**：${inv.description} | ${trace} |`);
    }
  }
  out.push('');
  return out.join('\n');
}

export function buildEdgeCoveringTraces<S>(
  spec: StateMachineSpec<S>,
  opts: { maxStates?: number; maxDepth?: number } = {},
): Array<{ edge: string; events: string[]; finalPhase: string }> {
  const maxStates = opts.maxStates ?? DEFAULT_MAX_STATES;
  const maxDepth = opts.maxDepth ?? DEFAULT_MAX_DEPTH;
  const parents = new Map<string, { parent: string | null; event: string | null; depth: number }>();
  const queue: Array<{ state: S; key: string; depth: number }> = [];
  const edgeTraces = new Map<string, { edge: string; events: string[]; finalPhase: string }>();
  const traceOf = (key: string): string[] => {
    const rev: string[] = [];
    for (let cur: string | null = key; cur !== null;) {
      const meta = parents.get(cur);
      if (!meta || meta.event === null) break;
      rev.push(meta.event);
      cur = meta.parent;
    }
    return rev.reverse();
  };
  const initKey = spec.encode(spec.initial);
  parents.set(initKey, { parent: null, event: null, depth: 0 });
  queue.push({ state: spec.initial, key: initKey, depth: 0 });
  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head];
    const fromPhase = spec.phaseOf(cur.state);
    for (const tr of spec.transitions(cur.state)) {
      const toPhase = spec.phaseOf(tr.next);
      const edge = `${fromPhase} --${tr.event}--> ${toPhase}`;
      if (!edgeTraces.has(edge)) {
        edgeTraces.set(edge, { edge, events: [...traceOf(cur.key), tr.event], finalPhase: toPhase });
      }
      const nextKey = spec.encode(tr.next);
      if (!parents.has(nextKey) && parents.size < maxStates && cur.depth + 1 <= maxDepth) {
        parents.set(nextKey, { parent: cur.key, event: tr.event, depth: cur.depth + 1 });
        queue.push({ state: tr.next, key: nextKey, depth: cur.depth + 1 });
      }
    }
  }
  return [...edgeTraces.values()].sort((a, b) => a.edge.localeCompare(b.edge));
}

export function renderStateMachinesDoc(specs: readonly AnySpec[] = ALL_STATE_MACHINES): string {
  const { machines, mutations } = runMachineBundle(specs);
  return formatStateMachinesDoc(specs, machines, mutations);
}

export function verifyAllStateMachines(root: string, opts: { writeDocs?: boolean } = {}): StateMachinesVerificationReport {
  const { machines, mutations } = runMachineBundle(ALL_STATE_MACHINES);
  const errors: string[] = [];
  for (const m of machines) {
    if (m.truncated) errors.push(`状态机 ${m.id} 超过搜索上限被截断`);
    for (const v of m.violations) errors.push(`状态机 ${m.id} 违背不变量 ${v.invariantId}（${v.title}），最短路径：${v.trace.join(' -> ')}`);
    for (const d of m.deadlocks) errors.push(`状态机 ${m.id} 存在非终态死锁（phase=${d.phase}），路径：${d.trace.join(' -> ')}`);
  }
  for (const mut of mutations) {
    if (!mut.caught) errors.push(`破损变异 ${mut.id} 未被目标不变量 ${mut.targetInvariant} 捕获（疑似假绿）`);
  }
  const expectedDoc = formatStateMachinesDoc(ALL_STATE_MACHINES, machines, mutations);
  const docAbs = join(root, STATE_MACHINES_DOC_REL);
  if (opts.writeDocs && errors.length === 0) { mkdirSync(dirname(docAbs), { recursive: true }); writeFileSync(docAbs, expectedDoc, 'utf8'); }
  let docInSync = false;
  if (!existsSync(docAbs)) errors.push(`缺少自动生成的状态图文档 ${STATE_MACHINES_DOC_REL}，请运行 ./bin/pa verify state-machines --write-docs`);
  else {
    docInSync = readFileSync(docAbs, 'utf8') === expectedDoc;
    if (!docInSync) errors.push(`${STATE_MACHINES_DOC_REL} 与当前模型自动生成结果不一致（发生漂移），请运行 ./bin/pa verify state-machines --write-docs`);
  }
  return { ok: errors.length === 0, docPath: STATE_MACHINES_DOC_REL, docInSync, machines, mutations, errors };
}
