// `pa bench run`: plays a suite's cases on the phone through the production runMobile entry and records each attempt.
// A run is resumable: rerunning the same command skips (case, repeat) slots that already have a gradable attempt.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { MobileOptions, MobileRequest, MobileResult } from '../mobile/runtime.ts';
import { gradeAxes, runApiSimCase, upstreamCaseNo, vendorPin } from './apisim.ts';
import { attemptRow, rawFromRun } from './classify.ts';
import { caseGoal, loadSuite, selectCases, sha256, type BenchCase, type Suite } from './suite.ts';
import {
  SCHEMA, appendAttempt, appendGrades, attemptKey, effectiveGrades, readAttempts, readGrades, readManifest, runPath, scoredAttempts, writeManifest,
  type Attempt, type DeviceInfo, type HarnessInfo, type Manifest,
} from './store.ts';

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

function compatible(m: Manifest, suite: Suite, opts: BenchRunOptions, evalCfg: { judge: string; sim: string; effort: string | null; noJudge: boolean; countRides: boolean; baseUrl: string } | null) {
  const problems: string[] = [];
  if (m.suite.casesSha256 !== suite.casesSha256) problems.push('题目文件已改动');
  if (m.suite.suiteSha256 !== suite.suiteSha256) problems.push('suite.json 已改动');
  if (m.model !== opts.model) problems.push(`模型不同（原 ${m.model}）`);
  if (m.variant !== opts.variant) problems.push(`变体不同（原 ${m.variant}）`);
  if ((m.options.openWrites === true) !== (opts.openWrites === true)) problems.push(`写入放行模式不同（原 ${m.options.openWrites ? 'open-writes' : 'preview'}）`);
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
  if (!apiSim && opts.display === 'virtual' && !adbSerial) throw Error('后台虚拟屏需要 adb：请配置 mobile.adbSerial，或用 --display main');
  const runId = opts.runId ?? defaultRunId(suite, opts.model, opts.variant, deps.now());
  const dir = runPath(opts.benchRoot, runId);
  const existing = existsSync(join(dir, 'manifest.json')) ? readManifest(dir) : undefined;
  if (existing) compatible(existing, suite, opts, evalCfg);
  // A pre-budget run keeps its fixed limit when resumed.
  const dynamicSteps = !apiSim && deps.mobile.dynamicSteps !== false && deps.mobile.maxSteps === 35
    && !opts.worker && (!existing || existing.options.dynamicSteps === true);
  const caseIds = [...new Set([...(existing?.options.cases ?? []), ...selected.map(c => c.id)])];
  const cases = suite.cases.filter(c => caseIds.includes(c.id));
  const repeat = Math.max(existing?.options.repeat ?? 1, opts.repeat);
  const slots = planSlots(cases, repeat);
  let attempts = readAttempts(dir, true);
  const grades = readGrades(dir, true);
  if (!existing && (attempts.length || grades.length)) throw Error('已有记录却缺少运行清单，不能续跑');
  // In api-sim worlds "submitted" means an unconfirmed simulated action (a grading signal), not a real side effect.
  if (!apiSim && attempts.some(a => a.submissionUncertain || (!opts.openWrites && a.submitted))) {
    throw Error('本轮曾出现提交或疑似发布，请先核对应用；不能自动续跑。');
  }
  const todo = slots.filter(s => !slotState(attempts, s.c.id, s.repeat).done);
  if (existing && !apiSim && todo.length) {
    // Grading compares every GUI request to one run-wide budget. Never backfill a limit for a past attempt.
    const saved = existing.options;
    if (!attempts.length) {
      saved.maxSteps ??= deps.mobile.maxSteps;
      saved.timeoutSec ??= deps.mobile.timeoutSec;
      saved.vision ??= deps.mobile.vision === true;
    }
    const changes: string[] = [];
    if (saved.maxSteps == null || saved.maxSteps !== deps.mobile.maxSteps) changes.push('最大步数不同或缺失');
    if (saved.timeoutSec == null || saved.timeoutSec !== deps.mobile.timeoutSec) changes.push('超时时间不同或缺失');
    if ((saved.vision ?? false) !== (deps.mobile.vision === true)) changes.push('视觉模式不同');
    if (saved.dynamicSteps && !dynamicSteps) changes.push('动态步数策略不同');
    if (changes.length) throw Error(`不能续跑 ${runId}：${changes.join('；')}。请用新的运行名。`);
  }

  deps.log(`${existing ? '续跑' : '新建'} ${runId}：${cases.length} 题 × ${repeat} 次，待跑 ${todo.length} 个，模型 ${opts.model}，${opts.display === 'virtual' ? '后台虚拟屏' : '主屏'}`);
  if (opts.dryRun) {
    if (todo[0]) deps.log(`首题 ${todo[0].c.id} 发给助手：${caseGoal(suite, todo[0].c, deps.now(), opts.openWrites === true)}`);
    return { runId, dir, stop: 'dry_run', attempts: attempts.length, pendingGrades: 0 };
  }

  const packagesOf = (c: BenchCase) => c.apps.map(a => suite.apps[a]);
  // A named smoke run may have the same name as an archived execution.
  const smokeInvocation = process.env.PA_SMOKE_INVOCATION;
  const session = {
    ...(smokeInvocation ? { smokeInvocation } : {}),
    startedAt: deps.now().toISOString(), harness: deps.harness(opts.worker),
    device: { address: apiSim ? 'api-sim' : opts.device, display: opts.display, ...(apiSim ? { props: {}, appVersions: {} } : await deviceInfo(deps, adbSerial, [...new Set(cases.flatMap(packagesOf))])) },
  };
  const manifest: Manifest = existing ?? {
    schema: SCHEMA, runId, createdAt: session.startedAt,
    suite: { id: suite.id, path: suite.path, casesSha256: suite.casesSha256, suiteSha256: suite.suiteSha256, ...(apiSim ? { runner: 'api-sim' as const } : {}) },
    ...(apiSim && evalCfg ? { eval: evalCfg, vendorPin: vendorPin() } : {}),
    model: opts.model, variant: opts.variant,
    options: { cases: caseIds, repeat, maxInfraRetries: opts.maxInfraRetries, maxSteps: deps.mobile.maxSteps ?? null, timeoutSec: deps.mobile.timeoutSec ?? null, vision: deps.mobile.vision === true, dynamicSteps, openWrites: opts.openWrites === true },
    sessions: [],
  };
  manifest.options = { ...manifest.options, cases: caseIds, repeat };
  manifest.sessions.push(session);
  writeManifest(dir, manifest);

  const { run: _unused, ...base } = deps.mobile;
  const python = resolve(deps.mobile.python);
  let verified = apiSim, consecutiveInfra = 0, busyWaits = 0;
  const finish = (stop: StopReason): BenchRunSummary => {
    attempts = readAttempts(dir, true);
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
      if (opts.coldStart && adbSerial) {
        for (const pkg of packages) await deps.adb(adbSerial, ['shell', 'am', 'force-stop', pkg], 10_000).catch(() => {});
      }
      const started = deps.now();
      const goal = caseGoal(suite, c, started, opts.openWrites === true);
      const startedAt = started.toISOString();
      deps.log(`开始 ${c.id}#${r + 1}`);
      const request: MobileRequest = {
        ...base, device: opts.device, model: opts.model, mode: 'preview', scenario: 'generic_mobile', expectedPackage: packages[0],
        // Without switchApps the worker gives the model no way to open the case's second app (the hidden display has no launcher).
        ...(packages.length > 1 ? { switchApps: packages } : {}),
        goal, dynamicSteps: dynamicSteps && packages.length > 1, ...(opts.openWrites ? { evalOpenWrites: true as const } : { privateViewOnly: true as const }), virtualDisplay: opts.display === 'virtual', signal: deps.signal, controlFile: deps.controlFile,
        python: opts.worker ? resolve(opts.worker) : deps.mobile.python, artifactsDir: join(dir, 'attempts', c.id),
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
      const row = attemptRow(dir, c.id, r, artifactDir, raw, startedAt, deps.now().toISOString());
      appendAttempt(dir, row);
      attempts.push(row);
      deps.log(`结束 ${c.id}#${r + 1}：${row.status}，${row.steps} 步${row.infra ? `，基础设施故障（${row.infra}），将重试` : ''}`);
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
}

/** Scored attempts (the newest non-infra one per case and repeat) that have no grade yet. */
export function pendingAttempts(dir: string, attempts = readAttempts(dir, true)): Attempt[] {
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
