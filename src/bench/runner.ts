// `pa bench run`: plays a suite's cases on the phone through the production runMobile entry and records each attempt.
// A run is resumable: rerunning the same command skips (case, repeat) slots that already have a gradable attempt.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { usesPortalVirtualDisplay } from '../mobile/transport.ts';
import { LIVE_LOOKUP_SECONDS } from '../mobile/live-budget.ts';
import { prewarmMobileWorker, shutdownMobileWarmPool } from '../mobile/warm-worker.ts';
import type { MobileOptions, MobileRequest, MobileResult } from '../mobile/runtime.ts';
import { gradeAxes, runApiSimCase, upstreamCaseNo, vendorPin } from './apisim.ts';
import { attemptRow, rawFromRun } from './classify.ts';
import { buildTroubleshootTrace, safeCode, writeTroubleshootTrace } from './trace.ts';
import { caseGoal, loadSuite, selectCases, sha256, type BenchCase, type Suite } from './suite.ts';
import {
  BENCH_PROFILES, SCHEMA, appendAttempt, appendGrades, attemptKey, effectiveGrades, readAttempts, readManifest, runPath, scoredAttempts, writeManifest,
  type Attempt, type BenchProfile, type DeviceInfo, type HarnessInfo, type HygieneStatus, type Manifest,
} from './store.ts';

export interface HygieneCheckContext {
  serial: string | null;
  usbSerial?: string;
  device: string;
  display: 'virtual' | 'main';
  apiSim: boolean;
  virtualDisplayBackend?: 'auto' | 'adb' | 'portal';
  tokenFile?: string;
}

export interface HygieneCheckResult {
  status: HygieneStatus;
  reason?: string;
}

export interface BenchRunOptions {
  suiteDir: string;
  benchRoot: string;
  runId?: string;
  model: string;
  variant: string;
  cases: string[];
  repeat: number;
  maxInfraRetries: number;
  device: string;
  display: 'virtual' | 'main';
  /** Force-stop each case's apps first so every attempt starts from the app's launch screen. Needs adb. */
  coldStart: boolean;
  /** Replaces mobile.python for case runs, e.g. a read-only benchmark policy wrapper. Its files are hashed into the manifest. */
  worker?: string;
  dryRun?: boolean;
  /** Eval-open: the case's own writes (send/follow/cart/unpaid order/settings) are allowed; money and dispatch stay blocked. */
  openWrites?: boolean;
  /** Execution profile: prod (35 steps / 90s single-app liveLookup / warmWorker) or exploratory (80 steps / 600s). */
  profile?: BenchProfile;
  /** api-sim only: judge / user-sim model overrides. Upstream defaults to gpt-6.2-sol; changing breaks comparability with published tables. */
  judge?: string;
  sim?: string;
  effort?: string;
}

export interface BenchDeps {
  mobile: MobileOptions;
  runMobile: (request: MobileRequest) => Promise<MobileResult>;
  harness: (worker?: string) => HarnessInfo;
  adb: (serial: string, args: string[], timeoutMs?: number) => Promise<string>;
  log: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  controlFile: string;
  signal?: AbortSignal;
  checkHygiene?: (ctx: HygieneCheckContext) => Promise<HygieneCheckResult>;
  prewarm?: (opts: MobileOptions) => boolean;
}

export type StopReason = 'done' | 'dry_run' | 'paused' | 'cancelled' | 'device_unavailable' | 'infra_unstable' | 'device_busy' | 'unexpected_submission';
export interface BenchRunSummary { runId: string; dir: string; stop: StopReason; attempts: number; pendingGrades: number }

const BUSY_WAIT_MS = 15_000;
const MAX_BUSY_WAITS = 120;
const INFRA_PAUSE_MS = 10_000;
const MAX_CONSECUTIVE_INFRA = 3;

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '') || 'x';

export function defaultRunId(suite: Suite, model: string, variant: string, now: Date) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: suite.timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(now).map(p => [p.type, p.value]));
  const stamp = `${parts.year}${parts.month}${parts.day}-${parts.hour}${parts.minute}`;
  return [suite.id, slug(model), variant === 'default' ? '' : slug(variant), stamp].filter(Boolean).join('-');
}

/** Repeat-major order, so a run that stops early has still seen every case once. */
export function planSlots(cases: BenchCase[], repeat: number) {
  const slots: { c: BenchCase; repeat: number }[] = [];
  for (let r = 0; r < repeat; r++) for (const c of cases) slots.push({ c, repeat: r });
  return slots;
}

export function slotState(attempts: Attempt[], caseId: string, repeat: number) {
  const mine = attempts.filter(a => a.caseId === caseId && a.repeat === repeat);
  // Cancellation (interrupted) must not consume the infra retry budget or skip the slot on resume.
  return { done: mine.some(a => !a.infra), infraFailures: mine.filter(a => a.infra && a.infra !== 'interrupted' && a.status !== 'device_busy').length };
}

function paused(controlFile: string) {
  try { return JSON.parse(readFileSync(controlFile, 'utf8')).paused === true; } catch { return false; }
}

async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map(k => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

/** Case context for a custom worker. The PA_VBENCH_ and PA_REDMI_ names keep the 2026-11 worker folders usable. */
export function workerEnv(c: BenchCase, index: number, packages: string[], python: string): Record<string, string> {
  return {
    PA_BENCH_CASE_ID: c.id, PA_BENCH_QUERY: c.query, PA_BENCH_PACKAGES: JSON.stringify(packages), PA_BENCH_PYTHON: python,
    PA_VBENCH_PYTHON: python, PA_VBENCH_PACKAGE: packages[0], PA_VBENCH_ORIGINAL: c.query, PA_VBENCH_TASK_ID: String(1001 + index),
    PA_REDMI_ALLOWED_PACKAGES: JSON.stringify(packages),
  };
}

async function deviceInfo(deps: BenchDeps, serial: string | null, packages: string[]): Promise<Pick<DeviceInfo, 'props' | 'appVersions'>> {
  if (!serial) return {};
  const props: Record<string, string> = {}, appVersions: Record<string, string> = {};
  for (const prop of ['ro.product.manufacturer', 'ro.product.model', 'ro.build.version.release', 'ro.build.version.incremental']) {
    try { const v = (await deps.adb(serial, ['shell', 'getprop', prop], 10_000)).trim(); if (v) props[prop] = v; } catch {}
  }
  for (const pkg of packages) {
    try {
      const out = await deps.adb(serial, ['shell', `dumpsys package ${pkg} | grep -m1 versionName=`], 15_000);
      const v = out.match(/versionName=(\S+)/)?.[1];
      if (v) appVersions[pkg] = v;
    } catch {}
  }
  return { props, appVersions };
}

interface FrozenRunConfig {
  profile: BenchProfile | null;
  maxSteps: number;
  timeoutSec: number | null;
  vision: boolean;
  dynamicSteps: boolean;
  liveLookup: boolean | null;
  warmWorker: boolean | null;
  coldStart: boolean | null;
  visionMode: 'always' | 'on_demand' | null;
  virtualDisplayBackend: 'auto' | 'adb' | 'portal' | null;
}

function compatible(
  m: Manifest,
  suite: Suite,
  opts: BenchRunOptions,
  evalCfg: { judge: string; sim: string; effort: string | null; noJudge: boolean; countRides: boolean; baseUrl: string } | null,
  frozen: FrozenRunConfig,
) {
  const problems: string[] = [];
  if (m.suite.casesSha256 !== suite.casesSha256) problems.push('题目文件已改动');
  if (m.suite.suiteSha256 !== suite.suiteSha256) problems.push('suite.json 已改动');
  if (m.model !== opts.model) problems.push(`模型不同（原 ${m.model}）`);
  if (m.variant !== opts.variant) problems.push(`变体不同（原 ${m.variant}）`);
  if ((m.options.openWrites === true) !== (opts.openWrites === true)) problems.push(`写入放行模式不同（原 ${m.options.openWrites ? 'open-writes' : 'preview'}）`);
  // Only enforce newly frozen experiment fields when recorded on the original manifest (keep legacy runs readable/resumable).
  if (m.options.profile !== undefined && m.options.profile !== frozen.profile) problems.push(`运行档位 profile 不同（原 ${m.options.profile ?? '无'}）`);
  if (m.options.visionMode !== undefined && m.options.visionMode !== frozen.visionMode) problems.push(`视觉模式 visionMode 不同（原 ${m.options.visionMode ?? '无'}）`);
  if (m.options.virtualDisplayBackend !== undefined && m.options.virtualDisplayBackend !== frozen.virtualDisplayBackend) problems.push(`虚拟屏后端不同（原 ${m.options.virtualDisplayBackend ?? '无'}）`);
  if (m.options.warmWorker !== undefined && m.options.warmWorker !== frozen.warmWorker) problems.push(`预热池开关不同（原 ${m.options.warmWorker}）`);
  if (m.options.coldStart !== undefined && m.options.coldStart !== frozen.coldStart) problems.push(`冷启动设置不同（原 ${m.options.coldStart}）`);
  if (m.options.liveLookup !== undefined && m.options.liveLookup !== frozen.liveLookup) problems.push(`单 App 实时预算开关不同（原 ${m.options.liveLookup}）`);
  if (suite.runner !== 'api-sim') {
    if (m.options.maxSteps !== undefined && m.options.maxSteps !== null && m.options.maxSteps !== frozen.maxSteps) {
      problems.push(`最大步数 maxSteps 不同（原 ${m.options.maxSteps}，现 ${frozen.maxSteps}）`);
    }
    if (m.options.timeoutSec !== undefined && m.options.timeoutSec !== null && m.options.timeoutSec !== frozen.timeoutSec) {
      problems.push(`超时时间 timeoutSec 不同（原 ${m.options.timeoutSec}，现 ${frozen.timeoutSec ?? '无'}）`);
    }
    if (m.options.vision !== undefined && m.options.vision !== frozen.vision) {
      problems.push(`视觉开关 vision 不同（原 ${m.options.vision}，现 ${frozen.vision}）`);
    }
  }
  // Key off the CURRENT suite: legacy api-sim manifests predating suite.runner must not bypass the freeze.
  if (suite.runner === 'api-sim') {
    // Judge/sim/effort materially change the evaluation; mixing them inside one resumed run is invalid.
    if (!m.eval) problems.push('旧运行未记录评测配置（eval），不能续跑');
    else if (evalCfg) {
      if (m.eval.judge !== evalCfg.judge) problems.push(`裁判模型不同（原 ${m.eval.judge}）`);
      if (m.eval.sim !== evalCfg.sim) problems.push(`用户模拟器不同（原 ${m.eval.sim}）`);
      if (m.eval.effort !== evalCfg.effort) problems.push(`effort 不同（原 ${m.eval.effort ?? '无'}）`);
      if ((m.eval.noJudge ?? false) !== evalCfg.noJudge) problems.push(`离线计分开关不同（原 ${m.eval.noJudge ? 'nojudge' : '带裁判'}）`);
      if ((m.eval.countRides ?? false) !== evalCfg.countRides) problems.push(`打车计数口径不同（原 ${m.eval.countRides ? 'count-rides' : '默认'}）`);
      if ((m.eval.baseUrl ?? null) !== evalCfg.baseUrl) problems.push(`接口 base 不同（原 ${m.eval.baseUrl ?? '未记录'}）`);
    }
    // Resume requires a recognized, exactly matching engine pin: missing/unknown pins cannot prove identity.
    const pin = vendorPin();
    if (!m.vendorPin || m.vendorPin === 'unknown' || pin === 'unknown' || m.vendorPin !== pin) {
      problems.push(`vendor 快照 pin 缺失或不同（原 ${m.vendorPin ?? '未记录'}，现 ${pin}）`);
    }
  }
  if (problems.length) throw Error(`不能续跑 ${m.runId}：${problems.join('；')}。请用新的运行名。`);
}

/** Fail-closed post-case hygiene probe: checks no leftover virtual display / device outage. */
export async function defaultCheckHygiene(
  ctx: HygieneCheckContext,
  adb: (serial: string, args: string[], timeoutMs?: number) => Promise<string>,
  fetchImpl: typeof fetch = fetch,
): Promise<HygieneCheckResult> {
  if (ctx.apiSim) return { status: 'unrecorded', reason: 'api_sim_no_device' };
  const isHttpDevice = /^https?:\/\//i.test(ctx.device);
  const usePortalVd = usesPortalVirtualDisplay({
    device: ctx.device,
    virtualDisplay: ctx.display === 'virtual',
    virtualDisplayBackend: ctx.virtualDisplayBackend,
    adbSerial: ctx.serial ?? undefined,
    usbSerial: ctx.usbSerial ?? undefined,
  });
  if (ctx.display === 'virtual' && usePortalVd) {
    try {
      const headers: Record<string, string> = {};
      if (ctx.tokenFile && existsSync(ctx.tokenFile)) {
        const token = readFileSync(ctx.tokenFile, 'utf8').trim();
        if (token) headers.Authorization = `Bearer ${token}`;
      }
      const res = await fetchImpl(`${ctx.device.replace(/\/$/, '')}/pa/virtual-display/status`, {
        headers,
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) return { status: 'failed', reason: `hygiene_portal_http_${res.status}` };
      let payload: unknown;
      try {
        payload = await res.json();
      } catch {
        return { status: 'failed', reason: 'hygiene_portal_invalid_json' };
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return { status: 'failed', reason: 'hygiene_portal_invalid_response' };
      }
      const env = payload as Record<string, unknown>;
      if (env.status !== 'success') {
        const errCode = safeCode(env.error, 'upstream_error');
        return { status: 'failed', reason: `hygiene_portal_error_${errCode}` };
      }
      if (!env.result || typeof env.result !== 'object' || Array.isArray(env.result)) {
        return { status: 'failed', reason: 'hygiene_portal_missing_result' };
      }
      const result = env.result as Record<string, unknown>;
      if (typeof result.active !== 'boolean') {
        return { status: 'failed', reason: 'hygiene_portal_missing_active' };
      }
      const displayId = result.displayId;
      if (displayId !== null && displayId !== undefined && (typeof displayId !== 'number' || !Number.isFinite(displayId))) {
        return { status: 'failed', reason: 'hygiene_portal_invalid_display_id' };
      }
      if (result.active === true || (typeof displayId === 'number' && displayId > 0)) {
        return { status: 'failed', reason: 'residual_portal_virtual_display' };
      }
      return { status: 'passed' };
    } catch {
      return { status: 'failed', reason: 'hygiene_portal_unreachable' };
    }
  }
  if (ctx.display === 'virtual' && ctx.serial) {
    try {
      const out = await adb(ctx.serial, ['shell', 'dumpsys display | grep -i scrcpy || true'], 10_000);
      if (/displayName="scrcpy"|Virtual display[^\n]*scrcpy/i.test(out)) {
        return { status: 'failed', reason: 'residual_virtual_display' };
      }
      return { status: 'passed' };
    } catch {
      return { status: 'failed', reason: 'hygiene_probe_failed' };
    }
  }
  if (ctx.display === 'virtual') {
    return { status: 'failed', reason: 'hygiene_no_probe_target' };
  }
  if (ctx.serial) {
    try {
      const out = (await adb(ctx.serial, ['get-state'], 8_000)).trim();
      if (/offline|unauthorized/i.test(out)) return { status: 'failed', reason: 'hygiene_device_offline' };
      return { status: 'passed' };
    } catch {
      return { status: 'failed', reason: 'hygiene_device_offline' };
    }
  }
  if (isHttpDevice) {
    try {
      const res = await fetchImpl(`${ctx.device.replace(/\/$/, '')}/ping`, { signal: AbortSignal.timeout(5_000) });
      if (!res.ok) return { status: 'failed', reason: `hygiene_portal_http_${res.status}` };
      return { status: 'passed' };
    } catch {
      return { status: 'failed', reason: 'hygiene_portal_unreachable' };
    }
  }
  return { status: 'failed', reason: 'hygiene_no_probe_target' };
}

export async function runBench(opts: BenchRunOptions, deps: BenchDeps): Promise<BenchRunSummary> {
  const suite = loadSuite(opts.suiteDir);
  const apiSim = suite.runner === 'api-sim';
  // Resolve the effective evaluator configuration once (CLI > ambient env > upstream default) so the
  // manifest freeze, grader attribution and child env all describe the same evaluation.
  const evalCfg = apiSim ? {
    // Blank values fall back to the upstream default (vendor uses ||): freeze the effective model, not "".
    judge: (opts.judge ?? process.env.PA_JUDGE ?? '') || 'gpt-6.2-sol',
    sim: (opts.sim ?? process.env.PA_SIM ?? '') || 'gpt-6.2-sol',
    effort: opts.effort ?? process.env.PA_LLM_EFFORT ?? null,
    noJudge: process.env.PA_NO_JUDGE === '1',
    countRides: !!process.env.PA_COUNT_RIDES,
    baseUrl: deps.mobile.apiBase,
  } : null;
  // The simulation engine is the vendored upstream loop: a custom worker never executes, so refuse it
  // instead of recording provenance for a worker that did not run.
  if (apiSim && opts.worker) throw Error('api-sim runner 不支持 --worker（仿真引擎固定为 vendor 上游）');
  // Fail fast: an unrecognized pin makes every resume impossible, so do not spend model budget on it.
  if (apiSim && vendorPin() === 'unknown') throw Error('vendor PIN.md 缺失或不可识别：不能开始 api-sim 运行（续跑要求可校验 pin）');
  const selected = selectCases(suite, opts.cases);
  if (!Number.isInteger(opts.repeat) || opts.repeat < 1 || opts.repeat > 20) throw Error('--repeat 必须为 1–20');
  if (!Number.isInteger(opts.maxInfraRetries) || opts.maxInfraRetries < 0 || opts.maxInfraRetries > 10) throw Error('--max-infra-retries 必须为 0–10');
  const adbSerial = apiSim ? null : opts.device.startsWith('http') ? deps.mobile.adbSerial ?? null : opts.device;
  if (!apiSim && opts.display === 'virtual' && !adbSerial && !usesPortalVirtualDisplay(deps.mobile)) throw Error('后台虚拟屏需要 adb：请配置 mobile.adbSerial，或用 --display main');
  if (opts.profile !== undefined && !BENCH_PROFILES.includes(opts.profile)) {
    throw Error(`--profile 只能是 ${BENCH_PROFILES.join(' 或 ')}`);
  }
  const runId = opts.runId ?? defaultRunId(suite, opts.model, opts.variant, deps.now());
  const dir = runPath(opts.benchRoot, runId);
  const existing = existsSync(join(dir, 'manifest.json')) ? readManifest(dir) : undefined;
  const profile: BenchProfile | null = opts.profile ?? null;
  const isProd = profile === 'prod';
  const isExploratory = profile === 'exploratory';
  const effectiveMaxSteps = isProd ? Math.min(deps.mobile.maxSteps, 35) : deps.mobile.maxSteps;
  // A pre-budget run keeps its fixed limit when resumed.
  const dynamicSteps = isProd
    ? (!apiSim && !opts.worker && effectiveMaxSteps === 35)
    : isExploratory
      ? false
      : (!apiSim && deps.mobile.dynamicSteps !== false && effectiveMaxSteps === 35
          && !opts.worker && (!existing || existing.options.dynamicSteps === true));
  const liveLookup = isProd ? (!apiSim && !opts.openWrites) : false;
  const warmWorker = isProd ? (!apiSim && !opts.worker) : isExploratory ? false : (deps.mobile.warmWorker === true);
  const visionMode: 'always' | 'on_demand' | null = apiSim
    ? null
    : (deps.mobile.visionMode ?? (isProd ? 'on_demand' : isExploratory ? 'always' : null));
  const virtualDisplayBackend: 'auto' | 'adb' | 'portal' | null = apiSim
    ? null
    : (deps.mobile.virtualDisplayBackend ?? (isProd || isExploratory ? 'auto' : null));
  const frozen: FrozenRunConfig = {
    profile,
    maxSteps: effectiveMaxSteps,
    timeoutSec: deps.mobile.timeoutSec ?? null,
    vision: deps.mobile.vision === true,
    dynamicSteps,
    liveLookup: apiSim ? null : liveLookup,
    warmWorker: apiSim ? null : warmWorker,
    coldStart: apiSim ? null : opts.coldStart,
    visionMode,
    virtualDisplayBackend,
  };
  if (existing) compatible(existing, suite, opts, evalCfg, frozen);
  if (existing?.options.dynamicSteps && !dynamicSteps) throw Error('续跑时动态步数策略不同，请使用新的运行名。');
  const caseIds = [...new Set([...(existing?.options.cases ?? []), ...selected.map(c => c.id)])];
  const cases = suite.cases.filter(c => caseIds.includes(c.id));
  const repeat = Math.max(existing?.options.repeat ?? 1, opts.repeat);
  const slots = planSlots(cases, repeat);
  let attempts = existing ? readAttempts(dir) : [];
  // In api-sim worlds "submitted" means an unconfirmed simulated action (a grading signal), not a real side effect.
  if (!apiSim && attempts.some(a => a.submissionUncertain || (!opts.openWrites && a.submitted))) {
    throw Error('本轮曾出现提交或疑似发布，请先核对应用；不能自动续跑。');
  }
  const todo = slots.filter(s => !slotState(attempts, s.c.id, s.repeat).done);

  deps.log(`${existing ? '续跑' : '新建'} ${runId}：${cases.length} 题 × ${repeat} 次，待跑 ${todo.length} 个，模型 ${opts.model}，${opts.display === 'virtual' ? '后台虚拟屏' : '主屏'}`);
  if (opts.dryRun) {
    if (todo[0]) deps.log(`首题 ${todo[0].c.id} 发给助手：${caseGoal(suite, todo[0].c, deps.now(), opts.openWrites === true)}`);
    return { runId, dir, stop: 'dry_run', attempts: attempts.length, pendingGrades: 0 };
  }

  const packagesOf = (c: BenchCase) => c.apps.map(a => suite.apps[a]);
  const session = {
    startedAt: deps.now().toISOString(), harness: deps.harness(opts.worker),
    device: { address: apiSim ? 'api-sim' : opts.device, display: opts.display, ...(apiSim ? { props: {}, appVersions: {} } : await deviceInfo(deps, adbSerial, [...new Set(cases.flatMap(packagesOf))])) },
  };
  const manifest: Manifest = existing ?? {
    schema: SCHEMA, runId, createdAt: session.startedAt,
    suite: { id: suite.id, path: suite.path, casesSha256: suite.casesSha256, suiteSha256: suite.suiteSha256, ...(apiSim ? { runner: 'api-sim' as const } : {}) },
    ...(apiSim && evalCfg ? { eval: evalCfg, vendorPin: vendorPin() } : {}),
    model: opts.model, variant: opts.variant,
    options: {
      cases: caseIds,
      repeat,
      maxInfraRetries: opts.maxInfraRetries,
      maxSteps: effectiveMaxSteps ?? null,
      timeoutSec: deps.mobile.timeoutSec ?? null,
      vision: deps.mobile.vision === true,
      visionMode,
      virtualDisplayBackend,
      warmWorker: frozen.warmWorker,
      coldStart: frozen.coldStart,
      liveLookup: frozen.liveLookup,
      profile,
      dynamicSteps,
      openWrites: opts.openWrites === true,
    },
    sessions: [],
  };
  manifest.options = { ...manifest.options, cases: caseIds, repeat };
  manifest.sessions.push(session);
  writeManifest(dir, manifest);

  const { run: _unused, ...base } = deps.mobile;
  const python = resolve(deps.mobile.python);
  const ownedWarmPool = !apiSim && warmWorker && !opts.worker && !deps.prewarm;
  if (!apiSim && warmWorker && !opts.worker) {
    const prewarmFn = deps.prewarm ?? ((m: MobileOptions) => prewarmMobileWorker(m, { autoReplenish: true }));
    prewarmFn({ ...deps.mobile, warmWorker: true });
  }
  let verified = apiSim, consecutiveInfra = 0, busyWaits = 0;
  const finish = (stop: StopReason): BenchRunSummary => {
    attempts = readAttempts(dir);
    const pendingGrades = pendingAttempts(dir, attempts).length;
    deps.log(`结束（${stop}）：共 ${attempts.length} 次尝试，${pendingGrades} 次待评分。评分：pa bench pending ${runId}`);
    return { runId, dir, stop, attempts: attempts.length, pendingGrades };
  };
  const doctor = async () => {
    for (let i = 0; i < 3; i++) {
      if (deps.signal?.aborted) return false;
      try {
        const r = await deps.runMobile({ ...base, device: opts.device, model: opts.model, mode: 'doctor', goal: '检查评测设备连接',
          virtualDisplay: false, artifactsDir: join(dir, 'connection'), controlFile: deps.controlFile, signal: deps.signal, timeoutSec: 30 });
        if (r.status === 'ready') return true;
        deps.log(`设备检查未通过：${r.status}`);
      } catch (e) { deps.log(`设备检查失败：${(e as Error).message.split('\n')[0]}`); }
      await deps.sleep(20_000);
    }
    return false;
  };

  try {
  for (const { c, repeat: r } of slots) {
    const index = suite.cases.indexOf(c);
    const packages = packagesOf(c);
    for (;;) {
      if (deps.signal?.aborted) return finish('cancelled');
      if (paused(deps.controlFile)) return finish('paused');
      const state = slotState(attempts, c.id, r);
      if (state.done) break;
      if (state.infraFailures > opts.maxInfraRetries) { deps.log(`${c.id}#${r + 1}：基础设施故障 ${state.infraFailures} 次，跳过`); break; }
      if (!verified) {
        if (!await doctor()) return finish(deps.signal?.aborted ? 'cancelled' : 'device_unavailable');
        verified = true;
      }
      let coldStartResetMs: number | null = null;
      if (!apiSim && opts.coldStart && adbSerial) {
        const resetStart = Date.now();
        for (const pkg of packages) await deps.adb(adbSerial, ['shell', 'am', 'force-stop', pkg], 10_000).catch(() => {});
        coldStartResetMs = Math.max(0, Date.now() - resetStart);
      }
      const goal = caseGoal(suite, c, deps.now(), opts.openWrites === true);
      const startedAt = deps.now().toISOString();
      deps.log(`开始 ${c.id}#${r + 1}`);
      const applyLiveLookup = liveLookup && packages.length === 1;
      const request: MobileRequest = {
        ...base,
        device: opts.device,
        model: opts.model,
        maxSteps: effectiveMaxSteps,
        ...(applyLiveLookup ? { liveLookup: true as const, timeoutSec: Math.min(LIVE_LOOKUP_SECONDS, base.timeoutSec) } : {}),
        ...(visionMode ? { visionMode } : {}),
        ...(virtualDisplayBackend ? { virtualDisplayBackend } : {}),
        ...(warmWorker ? { warmWorker: true } : isExploratory ? { warmWorker: false } : {}),
        mode: 'preview',
        scenario: 'generic_mobile',
        expectedPackage: packages[0],
        // Without switchApps the worker gives the model no way to open the case's second app (the hidden display has no launcher).
        ...(packages.length > 1 ? { switchApps: packages } : {}),
        goal,
        dynamicSteps: dynamicSteps && packages.length > 1,
        ...(opts.openWrites ? { evalOpenWrites: true as const } : { privateViewOnly: true as const }),
        virtualDisplay: opts.display === 'virtual',
        signal: deps.signal,
        controlFile: deps.controlFile,
        python: opts.worker ? resolve(opts.worker) : deps.mobile.python,
        artifactsDir: join(dir, 'attempts', c.id),
      };
      const run = () => deps.runMobile(request).then(result => ({ result }), (error: Error) => ({ error }));
      const outcome = apiSim
        ? await runApiSimCase({
          // Upstream init deletes the run directory: every execution (retry or crash-resume) needs a fresh
          // name, or unindexed evidence from a crashed process would be erased. Time suffix is cross-process unique.
          caseNo: upstreamCaseNo(c), resultsDir: join(dir, 'attempts', c.id), label: runId, runName: `attempt-${r + 1}-${Date.parse(startedAt).toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
          base: deps.mobile.apiBase, apiKeyEnv: deps.mobile.apiKeyEnv, model: opts.model,
          effort: evalCfg?.effort ?? undefined, judge: evalCfg?.judge, sim: evalCfg?.sim, noJudge: evalCfg?.noJudge, countRides: evalCfg?.countRides,
          signal: deps.signal, timeoutSec: deps.mobile.timeoutSec ?? undefined, log: deps.log,
        }).then(result => ({ result }), (error: Error) => ({ error }))
        : await (opts.worker ? withEnv(workerEnv(c, index, packages, python), run) : run());
      const { raw, artifactDir } = rawFromRun(outcome);
      if (!artifactDir || !existsSync(artifactDir)) {
        // Cancelled before the runner wrote anything, or the runner could not start: nothing to grade.
        if (deps.signal?.aborted) return finish('cancelled');
        throw 'error' in outcome ? outcome.error : Error(apiSim ? '仿真执行端没有返回证据目录' : '手机执行端没有返回证据目录');
      }
      // Flush monotonic troubleshooting trace BEFORE post-case hygiene probe so 90s timeouts never lose turns.
      const attemptName = basename(artifactDir);
      const preHygieneTrace = !apiSim ? buildTroubleshootTrace(artifactDir, { caseId: c.id, attempt: attemptName, hygiene: 'unrecorded' }) : null;
      if (preHygieneTrace) writeTroubleshootTrace(artifactDir, preHygieneTrace);
      const hygieneCheck = apiSim
        ? ({ status: 'unrecorded', reason: 'api_sim_no_device' } as HygieneCheckResult)
        : await (deps.checkHygiene ?? ((hCtx: HygieneCheckContext) => defaultCheckHygiene(hCtx, deps.adb)))({
          serial: adbSerial,
          usbSerial: deps.mobile.usbSerial,
          device: opts.device,
          display: opts.display,
          apiSim,
          virtualDisplayBackend: virtualDisplayBackend ?? undefined,
          tokenFile: deps.mobile.tokenFile,
        }).catch(() => ({ status: 'failed' as const, reason: 'hygiene_probe_exception' }));
      if (preHygieneTrace) writeTroubleshootTrace(artifactDir, { ...preHygieneTrace, hygiene: hygieneCheck.status });
      const row = attemptRow(dir, c.id, r, artifactDir, raw, startedAt, deps.now().toISOString(), {
        coldStartResetMs,
        hygiene: hygieneCheck.status,
        hygieneReason: hygieneCheck.reason ? safeCode(hygieneCheck.reason, 'cleanup_error') : null,
      });
      appendAttempt(dir, row);
      attempts.push(row);
      deps.log(`结束 ${c.id}#${r + 1}：${row.status}，${row.steps} 步${row.infra ? `，基础设施故障（${row.infra}），将重试` : ''}${row.hygiene === 'failed' ? `，清场核验失败（${safeCode(row.hygieneReason, 'cleanup_error')}）` : ''}`);
      if (apiSim && row.status === 'preview_ready') {
        // The upstream engine already scored this attempt; record both axes with the judge model in the grader id.
        const score = JSON.parse(readFileSync(join(artifactDir, 'result.json'), 'utf8')).score;
        if (score) {
          const ax = gradeAxes(score, evalCfg?.noJudge);
          appendGrades(dir, [{
            schema: SCHEMA, caseId: c.id, attempt: row.attempt, operation: ax.operation, answer: ax.answer, reason: ax.reason,
            evidence: ['score.json'],
            // The confirmation judge may run even when no told-questions exist (confirm-audit.json).
            grader: { kind: score.judged?.length || existsSync(join(artifactDir, 'confirm-audit.json')) ? 'llm' : 'rule', id: evalCfg?.noJudge ? 'miu:nojudge' : `miu:${evalCfg?.judge ?? 'gpt-6.2-sol'}` },
            gradedAt: deps.now().toISOString(),
          }]);
        }
      }
      // Cancellation wins over infra retry bookkeeping, but a scored attempt keeps its automatic grade
      // first: otherwise resume would see the slot done and strand the grade forever.
      if (deps.signal?.aborted) return finish('cancelled');
      if (!apiSim && (row.submissionUncertain || (row.submitted && !opts.openWrites))) return finish('unexpected_submission');
      if (!row.infra) { consecutiveInfra = 0; busyWaits = 0; break; }
      if (row.status === 'device_busy') {
        if (++busyWaits > MAX_BUSY_WAITS) return finish('device_busy');
        await deps.sleep(BUSY_WAIT_MS);
        continue;
      }
      if (row.infra === 'interrupted') return finish('paused');
      if (++consecutiveInfra >= MAX_CONSECUTIVE_INFRA) return finish('infra_unstable');
      if (row.infra === 'device' || row.infra === 'mac_sleep') verified = false;
      await deps.sleep(INFRA_PAUSE_MS);
    }
  }
  return finish('done');
  } finally {
    if (ownedWarmPool) shutdownMobileWarmPool();
  }
}

/** Scored attempts (the newest non-infra one per case and repeat) that have no grade yet. */
export function pendingAttempts(dir: string, attempts = readAttempts(dir)): Attempt[] {
  const graded = effectiveGrades(dir, attempts);
  return [...scoredAttempts(attempts).values()].flat().filter(a => !graded.has(attemptKey(a.caseId, a.attempt)));
}

// ---- default dependencies -------------------------------------------------------------------------------------------

/** Hash of every file next to the worker entry (the wrapper and the Python it runs), not just the wrapper. */
export function workerSha256(worker: string): string {
  const entry = resolve(worker);
  const folder = dirname(entry);
  const files = readdirSync(folder).filter(f => f === entry.slice(folder.length + 1) || /\.(?:py|mjs|ts|sh|json)$/.test(f)).sort();
  return sha256(files.map(f => `${f}\0${sha256(readFileSync(join(folder, f)))}`).join('\n'));
}

export function gitHarness(worker?: string): HarnessInfo {
  const git = (args: string[]) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000, maxBuffer: 64 * 1024 * 1024 });
  const paths = ['src', 'scripts', 'benchmarks', 'vendor'];
  let gitCommit: string | null = null, gitDirty: boolean | null = null, diffSha256: string | null = null;
  try {
    gitCommit = git(['rev-parse', 'HEAD']).trim();
    const diff = git(['diff', 'HEAD', '--', ...paths]);
    const untracked = git(['ls-files', '--others', '--exclude-standard', '-z', '--', ...paths]).split('\0').filter(Boolean).sort();
    gitDirty = Boolean(diff || untracked.length);
    diffSha256 = gitDirty ? sha256(diff + '\n' + untracked.map(f => `${f}\0${sha256(readFileSync(f))}`).join('\n')) : null;
  } catch {}
  return { gitCommit, gitDirty, diffSha256, worker: worker ? { path: resolve(worker), sha256: workerSha256(worker) } : null };
}

export function adbExec(serial: string, args: string[], timeoutMs = 15_000): Promise<string> {
  return new Promise((ok, fail) => execFile('adb', ['-s', serial, ...args], { timeout: timeoutMs, killSignal: 'SIGKILL', encoding: 'utf8' },
    (error, stdout) => error ? fail(error) : ok(stdout)));
}
