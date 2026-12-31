// 30s troubleshooting trace: monotonic turns, real tool names (no 'unknown' smearing),
// redacted action/UI-change fingerprints (zero raw private text), and explicit null ttftMs.
import { existsSync, lstatSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseJsonlRows, readArtifactJson, readArtifactText } from '../mobile/artifacts.ts';
import { sha256 } from './suite.ts';
import type { HygieneStatus } from './store.ts';

export interface RedactedActionSummary {
  targetIndex: number | null; targetBox: [number, number, number, number] | null;
  beforeFrameId: string | null; afterFrameId: string | null;
  beforeUiFingerprint: string | null; afterUiFingerprint: string | null;
  uiChanged: boolean | null; summary: string;
}
export interface TroubleshootTurn {
  turn: number; stepId: string | null; tool: string | null; status: string | null;
  durationMs: number | null; ttftMs: number | null; reasonCode: string | null;
  actionSummary: RedactedActionSummary;
}
export interface TtftSummary { recorded: number; missing: number; p50Ms: number | null; p90Ms: number | null; maxMs: number | null }
export interface TroubleshootTrace {
  schema: 1; caseId: string | null; attempt: string | null; runId: string | null;
  turnCount: number; turns: TroubleshootTurn[]; ttftSummary: TtftSummary; frameIds: string[]; hygiene: HygieneStatus;
}

const TOOL_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/, SMEARED = new Set(['unknown', 'tool_report']);
const IMG_RE = /^(?:\d{3}-[a-z0-9-]+|final)\.(?:png|jpe?g)$/i, UI_RE = /^(?:\d{3}-[a-z0-9-]+|final-ui)\.json$/i;
const PHONE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/g;
const CRED_RE = /(?<![A-Za-z0-9])(?:Bearer(?:\s+|[:=])[^\s"'`,;)}]+|(?:token|api[_-]?key|secret|password|passwd|auth(?:orization)?)\s*[:=]\s*[^\s"'`,;)}]+|(?:sk-[A-Za-z0-9_-]{3,}|ghp_[A-Za-z0-9]{6,}|AKIA[0-9A-Z]{16}))/gi;
const PATH_RE = /(?:\/Users\/[^\s"'`<>()\[\]{}，。；：！？]+|~\/MyProject(?:\/[^\s"'`<>()\[\]{}，。；：！？]*)?)/g;
const SAFE_CODES = new Set([
  'ok', 'user_input_required', 'portal_timeout', 'portal_auth', 'portal_refused', 'policy_rejected', 'timeout', 'timeout_unfinished', 'cancelled',
  'execution_error', 'action_unsuccessful', 'evidence_incomplete', 'verification_blocked', 'tool_reported_false', 'provider_rate_limit', 'provider_bad_request',
  'provider_connection_error', 'device_offline', 'portal_unavailable', 'screen_locked', 'screen_unlock', 'virtual_display_unavailable', 'manual_takeover',
  'human_verification', 'private_input', 'contact_required', 'payment_required', 'queue_readonly', 'stale_target', 'search_only', 'unknown_navigation',
  'protected_action', 'deadlock_early_stop', 'shop_closed', 'no_queue_entry', 'not_queueing', 'distance_limited', 'shell_not_running', 'invalid_status',
  'upstream_error', 'cleanup_error', 'api_sim_no_device', 'hygiene_passed', 'hygiene_failed', 'hygiene_unrecorded', 'hygiene_probe_failed',
  'hygiene_probe_exception', 'hygiene_no_probe_target', 'hygiene_device_offline', 'hygiene_portal_unreachable', 'hygiene_portal_invalid_json',
  'hygiene_portal_invalid_response', 'hygiene_portal_missing_result', 'hygiene_portal_missing_active', 'hygiene_portal_invalid_display_id',
  'hygiene_portal_error_upstream_error', 'hygiene_portal_error_shell_not_running', 'hygiene_portal_error_invalid_status', 'hygiene_portal_error_cleanup_error',
  'residual_virtual_display', 'residual_portal_virtual_display', 'zero_high_risk_submit', 'high_risk_submission_detected', 'elapsed_unrecorded',
  'no_key_claims', 'no_provenance_corpus', 'judge_failed', 'judge_needs_review', 'anchored_pass', 'missing_frame_anchor', 'invalid_frame_anchor',
  'grade_failed', 'grade_reason', 'manual_grade', 'manual_grade_failed', 'no_scored_attempt', 'unexpected_submission', 'unknown_reason', 'redacted_reason',
]);
const SAFE_HTTP_RE = /^hygiene_portal_http_[1-5]\d{2}$/;

export const redactTraceText = (text: string): string =>
  text.replace(CRED_RE, '[redacted-cred]').replace(PHONE_RE, '[redacted-phone]').replace(PATH_RE, '[redacted-path]');

/** Strictly allows only closed diagnostic enum codes (never echoes unknown short strings or free text). */
export function safeCode(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const s = raw.trim();
  return SAFE_CODES.has(s) || SAFE_HTTP_RE.test(s) ? s : fallback;
}

export function normalizeToolName(raw: unknown, fallback?: unknown): string | null {
  for (const c of [raw, fallback]) {
    if (typeof c !== 'string') continue;
    const s = c.trim();
    if (s && !SMEARED.has(s.toLowerCase()) && TOOL_RE.test(s)) return redactTraceText(s);
  }
  return null;
}

export function uiChangeFingerprint(ui: Record<string, unknown> | string | null): string | null {
  if (!ui) return null;
  if (typeof ui === 'string') return ui.trim() ? sha256(ui).slice(0, 12) : null;
  const pkg = typeof (ui.phone_state as Record<string, unknown> | undefined)?.packageName === 'string'
    ? (ui.phone_state as Record<string, unknown>).packageName : '';
  const els = Array.isArray(ui.elements) ? ui.elements : [];
  const struct = els.slice(0, 60).map((e: unknown) => {
    const o = e && typeof e === 'object' ? (e as Record<string, unknown>) : {};
    const b = Array.isArray(o.bounds) && o.bounds.length === 4 ? o.bounds.map(n => Math.round(Number(n) || 0)) : null;
    return [typeof o.className === 'string' ? o.className.slice(0, 32) : '', b, String(o.text ?? o.contentDescription ?? '').length];
  });
  return sha256(JSON.stringify({ pkg, count: els.length, struct, textDigest: typeof ui.text === 'string' ? sha256(ui.text).slice(0, 16) : '' })).slice(0, 12);
}

const finiteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function parseBox(row: Record<string, unknown>): [number, number, number, number] | null {
  for (const k of ['bounds', 'box', 'rect', 'targetBox']) {
    const v = row[k];
    if (Array.isArray(v) && v.length === 4 && v.every(finiteNum)) return [Math.round(v[0]), Math.round(v[1]), Math.round(v[2]), Math.round(v[3])];
  }
  const pt = row.point;
  if (Array.isArray(pt) && pt.length === 2 && pt.every(finiteNum)) return [Math.round(pt[0]), Math.round(pt[1]), Math.round(pt[0]), Math.round(pt[1])];
  if (finiteNum(row.x) && finiteNum(row.y)) return [Math.round(row.x), Math.round(row.y), Math.round(row.x), Math.round(row.y)];
  return null;
}

function parseTtft(row: Record<string, unknown>): number | null {
  for (const k of ['ttftMs', 'ttft_ms', 'firstTokenMs', 'first_token_ms']) {
    const v = row[k];
    if (finiteNum(v) && v >= 0) return Math.round(v * 1000) / 1000;
  }
  return null;
}

const pct = (s: number[], p: number): number => {
  const k = (s.length - 1) * p, f = Math.floor(k), c = Math.ceil(k);
  return Math.round((f === c ? s[f] : s[f] + (s[c] - s[f]) * (k - f)) * 100) / 100;
};

export function listValidFrameIds(artifactDir: string, rows: Array<Record<string, unknown>> = []): string[] {
  const found = new Set<string>();
  const okFile = (name: string) => {
    if (!IMG_RE.test(name)) return false;
    try { const p = join(artifactDir, name); return existsSync(p) && lstatSync(p).isFile(); } catch { return false; }
  };
  for (const r of rows) if (Array.isArray(r.artifacts)) for (const a of r.artifacts) if (typeof a === 'string' && okFile(a)) found.add(a);
  try { for (const f of readdirSync(artifactDir).sort()) if (okFile(f)) found.add(f); } catch { /* intentional: missing dir -> empty */ }
  return [...found];
}

export function buildTroubleshootTrace(artifactDir: string, meta: { caseId?: string; attempt?: string; hygiene?: HygieneStatus } = {}): TroubleshootTrace {
  const tRows = parseJsonlRows(readArtifactText(join(artifactDir, 'trajectory.jsonl')) ?? '');
  const eRows = parseJsonlRows(readArtifactText(join(artifactDir, 'events.jsonl')) ?? '');
  const runId = (tRows.find(r => typeof r.runId === 'string')?.runId as string | undefined) ?? null;
  const snaps: Array<{ ms: number; frameId: string | null; fp: string | null }> = [];
  const models: Array<{ ms: number; ttftMs: number | null; used: boolean }> = [];
  const starts = new Map<string, Record<string, unknown>>(), endedIds = new Set<string>();
  const actions: Array<{ start?: Record<string, unknown>; end: Record<string, unknown>; ms: number }> = [];

  for (const r of tRows) {
    const ms = finiteNum(r.monotonicMs) ? r.monotonicMs : 0;
    if (r.event === 'start' && typeof r.stepId === 'string') { starts.set(r.stepId, r); continue; }
    if (r.event !== 'end') continue;
    if (typeof r.stepId === 'string') endedIds.add(r.stepId);
    if (r.phase === 'observe' && r.name === 'screenshot' && Array.isArray(r.artifacts)) {
      const jf = r.artifacts.find((f: unknown): f is string => typeof f === 'string' && UI_RE.test(f));
      const im = r.artifacts.find((f: unknown): f is string => typeof f === 'string' && IMG_RE.test(f)) ?? null;
      snaps.push({ ms, frameId: im ?? jf ?? null, fp: uiChangeFingerprint((jf ? readArtifactJson(join(artifactDir, jf)) : undefined) ?? (typeof r.uiSha256 === 'string' ? r.uiSha256 : null)) });
    } else if (r.phase === 'model') {
      models.push({ ms, ttftMs: parseTtft(r) ?? (typeof r.stepId === 'string' ? parseTtft(starts.get(r.stepId) ?? {}) : null), used: false });
    } else if (r.phase === 'action') {
      actions.push({ start: typeof r.stepId === 'string' ? starts.get(r.stepId) : undefined, end: r, ms });
    }
  }
  for (const [sid, s] of starts) {
    if (!endedIds.has(sid) && s.phase === 'action') {
      actions.push({ start: s, end: { ...s, status: 'incomplete', reasonCode: 'timeout_unfinished', durationMs: null }, ms: finiteNum(s.monotonicMs) ? s.monotonicMs : 0 });
    }
  }
  actions.sort((a, b) => a.ms - b.ms);

  const toolEvents = eRows.filter(e => e.event === 'ToolExecutionEvent');
  let evCursor = 0;
  const turns: TroubleshootTurn[] = actions.map((item, idx) => {
    const s = item.start ?? {}, e = item.end;
    const ev = e.name === 'settle_wait' ? undefined : toolEvents[evCursor++];
    const tool = normalizeToolName(e.toolName ?? e.tool_name ?? e.rawToolName ?? e.name, s.toolName ?? s.tool_name ?? s.name)
      ?? normalizeToolName(ev?.rawToolName ?? ev?.toolName ?? ev?.tool_name);
    let ttftMs = parseTtft(e) ?? parseTtft(s);
    if (ttftMs === null) { const m = [...models].reverse().find(x => !x.used && x.ms <= item.ms); if (m) { m.used = true; ttftMs = m.ttftMs; } }
    const startMs = finiteNum(s.monotonicMs) ? s.monotonicMs : item.ms;
    const before = [...snaps].reverse().find(sn => sn.ms <= startMs) ?? null, after = snaps.find(sn => sn.ms >= item.ms) ?? null;
    const rawIdx = s.targetIndex ?? e.targetIndex ?? s.elementIndex ?? e.elementIndex ?? s.index ?? e.index;
    const targetIndex = typeof rawIdx === 'number' && Number.isInteger(rawIdx) && rawIdx >= 0 ? rawIdx : null;
    const targetBox = parseBox(s) ?? parseBox(e);
    const uiChanged = before?.fp && after?.fp ? before.fp !== after.fp : null;
    const summary = redactTraceText([
      tool ?? 'unrecorded_tool', ...(targetIndex !== null ? [`idx=#${targetIndex}`] : []), ...(targetBox ? [`box=[${targetBox.join(',')}]`] : []),
      before?.fp || after?.fp ? `ui:${before?.fp ?? 'none'}->${after?.fp ?? 'none'}${uiChanged === null ? '' : uiChanged ? ' (changed)' : ' (unchanged)'}` : 'ui:unrecorded',
    ].join(' '));
    return {
      turn: idx + 1, stepId: typeof e.stepId === 'string' ? e.stepId : null, tool,
      status: typeof e.status === 'string' ? e.status : null, durationMs: finiteNum(e.durationMs) ? e.durationMs : null,
      ttftMs, reasonCode: typeof e.reasonCode === 'string' && e.reasonCode.trim() ? safeCode(e.reasonCode, 'unknown_reason') : null,
      actionSummary: { targetIndex, targetBox, beforeFrameId: before?.frameId ?? null, afterFrameId: after?.frameId ?? null, beforeUiFingerprint: before?.fp ?? null, afterUiFingerprint: after?.fp ?? null, uiChanged, summary },
    };
  });

  const vals = turns.map(t => t.ttftMs).filter((v): v is number => v !== null).sort((a, b) => a - b);
  return {
    schema: 1, caseId: meta.caseId ?? null, attempt: meta.attempt ?? null, runId, turnCount: turns.length, turns,
    ttftSummary: { recorded: vals.length, missing: turns.length - vals.length, p50Ms: vals.length ? pct(vals, 0.5) : null, p90Ms: vals.length ? pct(vals, 0.9) : null, maxMs: vals.length ? vals[vals.length - 1] : null },
    frameIds: listValidFrameIds(artifactDir, tRows), hygiene: meta.hygiene ?? 'unrecorded',
  };
}

export function writeTroubleshootTrace(artifactDir: string, trace: TroubleshootTrace): string {
  const file = join(artifactDir, 'troubleshoot-trace.json');
  writeFileSync(`${file}.tmp`, JSON.stringify(trace, null, 2) + '\n', { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
  return file;
}

export function formatTroubleshootTrace(trace: TroubleshootTrace): string {
  const ttft = trace.ttftSummary.recorded > 0
    ? `P50 ${trace.ttftSummary.p50Ms}ms / P90 ${trace.ttftSummary.p90Ms}ms / Max ${trace.ttftSummary.maxMs}ms（${trace.ttftSummary.missing} 步未记录）`
    : `未记录（${trace.ttftSummary.missing} 步缺失）`;
  return [
    `# 30s 排障轨迹 · ${trace.caseId ?? '未知题号'}/${trace.attempt ?? '未知尝试'}`,
    `- 步数：${trace.turnCount} ｜ TTFT：${ttft} ｜ 清场：${trace.hygiene} ｜ 有效帧：${trace.frameIds.length}`, '',
    '| Turn | Tool | TTFT | 耗时 | 状态 | 脱敏动作与界面变化指纹 |', '|---:|---|---:|---:|---|---|',
    ...trace.turns.map(t => `| ${t.turn} | ${t.tool ?? '未记录'} | ${t.ttftMs !== null ? `${t.ttftMs}ms` : '未记录'} | ${t.durationMs !== null ? `${Math.round(t.durationMs)}ms` : '未记录'} | ${t.status ?? '未记录'} | ${t.actionSummary.summary} |`),
  ].join('\n') + '\n';
}
