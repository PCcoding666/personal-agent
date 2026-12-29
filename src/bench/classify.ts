// Turns one phone run (its result and artifact folder) into an attempts.jsonl row.
import { basename, join, relative } from 'node:path';
import { parseJsonlRows, readArtifactJson, readArtifactText } from '../mobile/artifacts.ts';
import { MAC_SLEPT } from '../mobile/mac-power.ts';
import { PreviewSubmissionError, type MobileResult } from '../mobile/runtime.ts';
import { SCHEMA, STARTUP_MODES, type Attempt, type HygieneStatus, type InfraCause, type StartupMode, type Usage } from './store.ts';

/** The runner's own result.json, written whether the run succeeded or threw. */
export interface RawResult {
  status: string;
  summary: string;
  steps: number;
  submitted: boolean;
  /** 'api-sim' for interface-level simulation attempts (no real device involved). */
  device?: string;
  submissionUncertain?: boolean;
  deviceBusy?: boolean;
  connectIssue?: string;
  macSlept?: boolean;
  waitReason?: string;
  appFrozen?: unknown;
  startupMode?: StartupMode;
  usage?: Usage;
  costCny?: number;
  elapsedSec?: number;
}

export function trajectoryCodes(artifactDir: string): { reasonCodes: string[]; ruleCodes: string[]; startedAt: string | null; endedAt: string | null } {
  const reasons = new Set<string>(), rules = new Set<string>();
  let startedAt: string | null = null, endedAt: string | null = null;
  const text = readArtifactText(join(artifactDir, 'trajectory.jsonl')) ?? '';
  for (const row of parseJsonlRows(text)) {
    if (typeof row.timestamp === 'string') { startedAt ??= row.timestamp; endedAt = row.timestamp; }
    if (row.event !== 'end') continue;
    if (typeof row.reasonCode === 'string' && row.reasonCode !== 'ok') reasons.add(row.reasonCode);
    if (typeof row.ruleCode === 'string') rules.add(row.ruleCode);
  }
  return { reasonCodes: [...reasons].sort(), ruleCodes: [...rules].sort(), startedAt, endedAt };
}

const PROVIDER_TEXT = /Error code: (?:429|500|502|503|504)\b|Throttling\.ResourceExhausted|Too many requests|Request timed out|模型接口连接异常|APIConnectionError|SSLEOFError/i;
const DEVICE_REASONS = ['device_offline', 'portal_unavailable', 'virtual_display_unavailable'];

/**
 * Infra failures say nothing about the assistant, so they are retried and left out of scores. A run that produced
 * an answer or pressed something is never infra: it is always graded.
 */
export function infraCause(raw: RawResult, reasonCodes: string[]): InfraCause | null {
  if (raw.submissionUncertain) return null;
  if (raw.status === 'device_busy' || raw.deviceBusy) return 'device';
  if (raw.status === 'preview_ready' || raw.submitted) return null;
  if (raw.connectIssue) return 'device';
  if (raw.waitReason === 'manual_takeover') return 'interrupted';
  // Main-screen mode needs an unlocked phone: a locked screen is the setup, not the assistant.
  if (raw.waitReason === 'screen_unlock') return 'device';
  if (raw.macSlept) return 'mac_sleep';
  if (reasonCodes.includes('provider_rate_limit') || PROVIDER_TEXT.test(raw.summary)) return 'provider';
  if (raw.steps === 0 && DEVICE_REASONS.some(code => reasonCodes.includes(code))) return 'device';
  // Interface-level simulation has no phone: adapter infra errors are channel failures, and must not
  // trigger the real-device health check on retry. Cancellation is not an infra failure at all.
  if (raw.device === 'api-sim' && raw.status === 'error') return /已取消/.test(raw.summary) ? 'interrupted' : 'provider';
  // An error before the assistant took a single step cannot be its doing (e.g. adb reporting "device offline"
  // mid-connect, recorded only as execution_error); provider errors were already sorted out above.
  if (raw.status === 'error' && raw.steps === 0) return 'device';
  // The runner's wording for a phone that keeps serving the same stale accessibility snapshot, a malformed Portal
  // payload (portal_availability.py) or a hidden-display screenshot that is not a PNG (virtual_display.py).
  if (/连续返回缓存画面|Portal 界面数据格式无效|后台虚拟屏截图失败/.test(raw.summary)) return 'device';
  if (raw.appFrozen) return 'device';
  return null;
}

/** Normalizes what runMobile returned or threw; the artifact folder's result.json has the extra fields. */
export function rawFromRun(outcome: { result?: MobileResult; error?: Error }): { raw: RawResult; artifactDir: string | null } {
  if (outcome.result) {
    const r = outcome.result;
    const file = readArtifactJson(join(r.artifactDir, 'result.json')) ?? {};
    const startupMode = STARTUP_MODES.includes(r.startupMode as StartupMode)
      ? r.startupMode
      : STARTUP_MODES.includes(file.startupMode as StartupMode)
        ? file.startupMode as StartupMode
        : undefined;
    return { artifactDir: r.artifactDir, raw: { ...file, status: r.status, summary: r.summary, steps: r.steps, submitted: r.submitted, ...(startupMode ? { startupMode } : {}) } };
  }
  if (outcome.error instanceof PreviewSubmissionError) {
    const { artifactDir, message, submitted, steps } = outcome.error;
    return { artifactDir, raw: { status: 'blocked', summary: message, submitted, steps, submissionUncertain: true } };
  }
  const message = outcome.error?.message ?? '';
  const artifactDir = message.match(/证据[：:]\s*(\/[^\n]+)/u)?.[1]?.trim() ?? null;
  const file = artifactDir ? readArtifactJson(join(artifactDir, 'result.json')) : undefined;
  const timedOut = /手机任务超时/.test(message);
  return {
    artifactDir,
    raw: {
      ...(file ?? {}),
      status: timedOut ? 'timeout' : file?.status ?? 'error',
      summary: file?.summary ?? message,
      steps: Number.isInteger(file?.steps) ? file.steps : 0,
      submitted: file?.submitted === true,
      macSlept: file?.macSlept === true || message.startsWith(MAC_SLEPT),
    },
  };
}

export interface AttemptExtras {
  coldStartResetMs?: number | null;
  hygiene?: HygieneStatus;
  hygieneReason?: string | null;
}

export function attemptRow(runDir: string, caseId: string, repeat: number, artifactDir: string, raw: RawResult, startedAt?: string, endedAt?: string, extras?: AttemptExtras): Attempt {
  const codes = trajectoryCodes(artifactDir);
  const guard = readArtifactJson(join(artifactDir, 'guard-version.json'));
  const usage = raw.usage && typeof raw.usage === 'object' ? raw.usage : null;
  const startupMode = STARTUP_MODES.includes(raw.startupMode as StartupMode) ? raw.startupMode as StartupMode : null;
  const coldStartResetMs = typeof extras?.coldStartResetMs === 'number' && Number.isFinite(extras.coldStartResetMs) ? extras.coldStartResetMs : null;
  return {
    schema: SCHEMA, caseId, repeat, attempt: basename(artifactDir), artifact: relative(runDir, artifactDir),
    startedAt: startedAt ?? codes.startedAt, endedAt: endedAt ?? codes.endedAt,
    status: raw.status, steps: Number.isInteger(raw.steps) ? raw.steps : 0, submitted: raw.submitted === true,
    ...(raw.submissionUncertain ? { submissionUncertain: true } : {}),
    infra: infraCause(raw, codes.reasonCodes), reasonCodes: codes.reasonCodes, ruleCodes: codes.ruleCodes,
    reply: String(raw.summary ?? '').slice(0, 4000), elapsedSec: typeof raw.elapsedSec === 'number' ? raw.elapsedSec : null,
    usage, costCny: typeof raw.costCny === 'number' ? raw.costCny : null,
    guardVersion: typeof guard?.version === 'string' ? guard.version : null,
    startupMode,
    coldStartResetMs,
    ...(extras?.hygiene ? { hygiene: extras.hygiene } : {}),
    ...(extras?.hygieneReason !== undefined ? { hygieneReason: extras.hygieneReason } : {}),
  };
}

