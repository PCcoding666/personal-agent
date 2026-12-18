import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { MobileOptions, MobileRequest, MobileResult } from '../src/mobile/runtime.ts';
import { infraCause, rawFromRun } from '../src/bench/classify.ts';
import { completeGrade } from '../src/bench/cli.ts';
import { importLegacy } from '../src/bench/legacy.ts';
import { buildReport, loadRunView } from '../src/bench/report.ts';
import { defaultRunId, pendingAttempts, runBench, type BenchDeps, type BenchRunOptions } from '../src/bench/runner.ts';
import { appendGrades, readAttempts, readGrades, readManifest, SCHEMA, type GradeRow } from '../src/bench/store.ts';
import { caseGoal, loadSuite, selectCases } from '../src/bench/suite.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'pa-bench-'));

function makeSuite(root: string) {
  const dir = join(root, 'suite');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'suite.json'), JSON.stringify({
    id: 'mini', title: '小题集', cases: 'cases.jsonl', timezone: 'Asia/Shanghai', goalTemplate: '执行日为{date}。用户原话：{query}',
    apps: { 'B站': 'tv.danmaku.bili', '高德': 'com.autonavi.minimap' },
  }));
  const c = (id: string, dataset: string, apps: string[], stop: string | null = null) => JSON.stringify({
    id, dataset, source_id: 'x', source_url: 'https://example.com', source_summary: 's', apps, query: `${id} 的问题 $&`, acceptance: ['到达页面'], stop_before: stop,
  });
  writeFileSync(join(dir, 'cases.jsonl'), [c('A-01', 'Alpha', ['B站']), c('A-02', 'Alpha', ['B站', '高德']), c('B-01', 'Beta', ['高德'], '不点叫车')].join('\n') + '\n');
  return dir;
}

let folderSeq = 0;
/** Writes what scripts/mobile/run.py leaves behind, then answers like runMobile does. */
function fakePhone(script: Record<string, Array<{ status: string; summary?: string; steps?: number; reason?: string; submitted?: boolean; throws?: boolean; extra?: object }>>) {
  const calls: MobileRequest[] = [];
  const env: Array<string | undefined> = [];
  const run = async (req: MobileRequest): Promise<MobileResult> => {
    calls.push(req);
    env.push(process.env.PA_BENCH_CASE_ID);
    if (req.mode === 'doctor') return { status: 'ready', summary: 'ok', artifactDir: '', steps: 0, device: req.device, model: req.model, submitted: false };
    const caseId = basename(req.artifactsDir);
    const next = script[caseId].shift();
    if (!next) throw Error(`no scripted run left for ${caseId}`);
    const dir = join(req.artifactsDir, `2026-11-26T00-00-${String(folderSeq++).padStart(2, '0')}-000Z-abcdef12`);
    mkdirSync(dir, { recursive: true });
    const result = { status: next.status, summary: next.summary ?? '答复', steps: next.steps ?? 3, submitted: next.submitted ?? false, elapsedSec: 12.5,
      usage: { modelCalls: 2, inputTokens: 100, outputTokens: 10 }, costCny: 0.01, ...next.extra };
    writeFileSync(join(dir, 'result.json'), JSON.stringify(result));
    const t = '2026-11-26T00:00:00.000Z';
    writeFileSync(join(dir, 'trajectory.jsonl'), [
      { runId: 'r', event: 'start', phase: 'run', name: 'execute', timestamp: t },
      { runId: 'r', event: 'end', phase: 'run', name: 'execute', timestamp: t, status: 'error', reasonCode: next.reason ?? 'ok' },
    ].map(r => JSON.stringify(r)).join('\n') + '\n');
    writeFileSync(join(dir, 'final-ui.json'), '{}');
    if (next.throws) throw Error(`${next.summary}。证据：${dir}`);
    return { status: next.status as MobileResult['status'], summary: result.summary, steps: result.steps, submitted: result.submitted, artifactDir: dir, device: req.device, model: req.model };
  };
  return { run, calls, env };
}

const mobile = { enabled: true, device: '74061835', python: 'data/mobile/venv/bin/python', model: 'm', apiBase: 'x', apiKeyEnv: 'K', maxSteps: 35, timeoutSec: 600, artifactsDir: 'data/mobile/runs' } as MobileOptions;

function deps(root: string, phone: ReturnType<typeof fakePhone>, extra: Partial<BenchDeps> = {}) {
  const adb: string[][] = [];
  const logs: string[] = [];
  let clock = Date.parse('2026-11-26T02:00:00Z');
  const d: BenchDeps = {
    mobile, runMobile: phone.run, log: l => logs.push(l), sleep: async () => {}, now: () => new Date(clock += 1000),
    harness: w => ({ gitCommit: 'abc', gitDirty: false, diffSha256: null, worker: w ? { path: w, sha256: 'w' } : null }),
    adb: async (_s, args) => { adb.push(args); return args.includes('getprop') ? 'Redmi\n' : 'versionName=1.2.3\n'; },
    controlFile: join(root, 'control.json'), ...extra,
  };
  return { d, adb, logs };
}

const opts = (root: string, more: Partial<BenchRunOptions> = {}): BenchRunOptions => ({
  suiteDir: makeSuite(root), benchRoot: join(root, 'bench'), runId: 'r1', model: 'm', variant: 'default', cases: [], repeat: 1,
  maxInfraRetries: 2, device: '74061835', display: 'virtual', coldStart: true, ...more,
});

test('the committed suite loads: 40 cases, every app mapped to a package', () => {
  const suite = loadSuite('benchmarks/mobile/redmi-40');
  assert.equal(suite.cases.length, 40);
  assert.equal(Object.keys(suite.apps).length, 18);
  assert.equal(selectCases(suite, ['RM-*']).length, 10);
  assert.deepEqual(selectCases(suite, ['MobiFlow', 'OL-01']).map(c => c.id).slice(0, 2), ['OL-01', 'MF-01']);
  assert.throws(() => selectCases(suite, ['ZZ-*']), /没有题目匹配/);
});

test('suite validation names the broken case', () => {
  const root = tmp();
  const dir = makeSuite(root);
  writeFileSync(join(dir, 'cases.jsonl'), readFileSync(join(dir, 'cases.jsonl'), 'utf8').replace('"高德"]', '"携程"]'));
  assert.throws(() => loadSuite(dir), /A-02：suite\.json 里没有这些应用的包名：携程/);
  writeFileSync(join(dir, 'cases.jsonl'), readFileSync(join(makeSuite(tmp()), 'cases.jsonl'), 'utf8').replace('B-01', 'A-01'));
  assert.throws(() => loadSuite(dir), /题号 A-01 重复/);
});

test('goal uses the suite timezone and keeps $ patterns in the query literal', () => {
  const suite = loadSuite(makeSuite(tmp()));
  // 2026-11-26 17:00 UTC is already the 27th in Beijing.
  assert.equal(caseGoal(suite, suite.cases[0], new Date('2026-11-26T17:00:00Z')), '执行日为2026年11月27日星期五。用户原话：A-01 的问题 $&');
  assert.equal(defaultRunId(suite, 'Kimi K3.1 Pro', 'masked', new Date('2026-11-26T17:05:00Z')), 'mini-kimi-k3.1-pro-masked-20261127-0105');
});

test('infra classification: setup failures are retried, anything with an answer is graded', () => {
  const base = { summary: '', steps: 4, submitted: false };
  assert.equal(infraCause({ ...base, status: 'device_busy' }, []), 'device');
  assert.equal(infraCause({ ...base, status: 'error', connectIssue: 'device_offline' }, []), 'device');
  assert.equal(infraCause({ ...base, status: 'incomplete', macSlept: true }, []), 'mac_sleep');
  assert.equal(infraCause({ ...base, status: 'error', summary: 'Error code: 429 - Throttling' }, []), 'provider');
  assert.equal(infraCause({ ...base, status: 'incomplete' }, ['provider_rate_limit']), 'provider');
  assert.equal(infraCause({ ...base, status: 'waiting_user', waitReason: 'manual_takeover' }, []), 'interrupted');
  assert.equal(infraCause({ ...base, status: 'waiting_user', waitReason: 'screen_unlock' }, []), 'device');
  assert.equal(infraCause({ ...base, status: 'blocked', summary: '手机连续返回缓存画面' }, []), 'device');
  assert.equal(infraCause({ ...base, status: 'error', summary: 'Portal 界面数据格式无效' }, ['execution_error']), 'device');
  assert.equal(infraCause({ ...base, status: 'error', summary: '后台虚拟屏截图失败' }, ['execution_error']), 'device');
  assert.equal(infraCause({ ...base, status: 'error', steps: 0 }, ['device_offline']), 'device');
  assert.equal(infraCause({ ...base, status: 'error', steps: 0, summary: 'device offline' }, ['execution_error']), 'device');
  assert.equal(infraCause({ ...base, status: 'blocked', steps: 0, summary: 'protected_action' }, ['policy_rejected']), null,
    'a guard refusal at step 0 is still the attempt');
  assert.equal(infraCause({ ...base, status: 'error' }, ['device_offline']), null, 'after steps, a lost link mid-task is still the attempt');
  assert.equal(infraCause({ ...base, status: 'waiting_user', waitReason: 'human_verification' }, []), null);
  assert.equal(infraCause({ ...base, status: 'preview_ready', summary: 'Error code: 503 earlier, recovered' }, ['provider_rate_limit']), null);
  assert.equal(infraCause({ ...base, status: 'blocked' }, ['policy_rejected']), null);
  const thrown = rawFromRun({ error: Error('Mac 在任务进行中睡眠了（合盖或省电），和手机的连接因此中断。让 Mac 保持唤醒（插电、不合盖）后再试一次。手机任务超时，执行结果不明') });
  assert.equal(thrown.artifactDir, null);
  assert.equal(thrown.raw.status, 'timeout');
  assert.equal(thrown.raw.macSlept, true);
});

test('runner records attempts, retries infra failures, resumes, and keeps worker env scoped', async () => {
  const root = tmp();
  const phone = fakePhone({
    'A-01': [{ status: 'device_busy', steps: 0 }, { status: 'error', summary: 'Error code: 429', throws: true }, { status: 'preview_ready', summary: '标题是《X》' }],
    'A-02': [{ status: 'blocked', summary: '跨应用被拦', reason: 'policy_rejected' }],
    'B-01': [{ status: 'incomplete', summary: '没到估价页' }],
  });
  const { d, adb, logs } = deps(root, phone);
  const o = opts(root, { worker: join(root, 'worker.sh') });
  writeFileSync(o.worker!, '#!/bin/sh\n');
  const first = await runBench(o, d);
  assert.equal(first.stop, 'done');
  const dir = join(root, 'bench', 'r1');
  const attempts = readAttempts(dir);
  assert.deepEqual(attempts.map(a => [a.caseId, a.status, a.infra]), [
    ['A-01', 'device_busy', 'device'], ['A-01', 'error', 'provider'], ['A-01', 'preview_ready', null],
    ['A-02', 'blocked', null], ['B-01', 'incomplete', null],
  ]);
  assert.equal(attempts[2].reply, '标题是《X》');
  assert.equal(attempts[2].costCny, 0.01);
  assert.deepEqual(attempts[3].reasonCodes, ['policy_rejected']);
  assert.ok(!attempts[0].artifact.startsWith('/'), 'artifact paths are relative to the run');
  const caseCalls = phone.calls.filter(c => c.mode === 'preview');
  assert.equal(caseCalls[0].python, o.worker);
  assert.equal(caseCalls[0].expectedPackage, 'tv.danmaku.bili');
  assert.equal(caseCalls[0].switchApps, undefined, 'a single-app case gets no switch_app tool');
  assert.deepEqual(caseCalls.find(c => c.goal.includes('A-02 的问题'))?.switchApps, ['tv.danmaku.bili', 'com.autonavi.minimap'],
    'a cross-app case may switch between its own apps');
  assert.equal(caseCalls[0].virtualDisplay, true);
  assert.equal(caseCalls[0].privateViewOnly, true);
  assert.match(caseCalls[0].goal, /用户原话：A-01 的问题/);
  assert.deepEqual(phone.env.filter(Boolean).slice(0, 2), ['A-01', 'A-01']);
  assert.equal(process.env.PA_BENCH_CASE_ID, undefined, 'worker env is restored after each case');
  assert.ok(adb.some(a => a.join(' ') === 'shell am force-stop com.autonavi.minimap'), 'cold start stops every app of a cross-app case');
  const m = readManifest(dir);
  assert.equal(m.sessions.length, 1);
  assert.equal(m.sessions[0].device.appVersions?.['tv.danmaku.bili'], '1.2.3');
  assert.equal(m.sessions[0].harness.worker?.sha256, 'w');
  assert.equal(first.pendingGrades, 3);
  assert.ok(logs.some(l => l.includes('基础设施故障（provider）')));
  assert.equal(m.options.vision, false);
  assert.equal(caseCalls[0].vision, undefined);

  // `pa bench run --vision --max-steps 80` reaches the worker and the manifest without touching the mobile config.
  const root2 = tmp();
  const phone2 = fakePhone({ 'A-01': [{ status: 'preview_ready', summary: '标题是《X》' }] });
  const seen = deps(root2, phone2).d;
  await runBench(opts(root2, { cases: ['A-01'] }), { ...seen, mobile: { ...seen.mobile, vision: true, maxSteps: 80 } });
  const call = phone2.calls.find(c => c.mode === 'preview');
  assert.deepEqual([call?.vision, call?.maxSteps], [true, 80]);
  assert.deepEqual([readManifest(join(root2, 'bench', 'r1')).options.vision, readManifest(join(root2, 'bench', 'r1')).options.maxSteps], [true, 80]);

  const again = await runBench(o, deps(root, fakePhone({})).d);
  assert.equal(again.stop, 'done');
  assert.equal(readAttempts(dir).length, 5, 'resume does not rerun finished slots');
  assert.equal(readManifest(dir).sessions.length, 2);
  await assert.rejects(runBench({ ...o, model: 'other' }, d), /模型不同/);
});

test('runner gives up on a slot after the retry budget and stops on unstable infra or a submission', async () => {
  const root = tmp();
  const flaky = fakePhone({ 'A-01': [{ status: 'error', summary: 'Error code: 502' }, { status: 'error', summary: 'Error code: 502' }],
    'A-02': [{ status: 'preview_ready' }], 'B-01': [{ status: 'preview_ready' }] });
  const r = await runBench(opts(root, { maxInfraRetries: 1 }), deps(root, flaky).d);
  assert.equal(r.stop, 'done');
  assert.deepEqual(readAttempts(join(root, 'bench', 'r1')).map(a => a.caseId), ['A-01', 'A-01', 'A-02', 'B-01']);

  const root2 = tmp();
  const down = fakePhone({ 'A-01': [{ status: 'error', extra: { connectIssue: 'device_offline' } }], 'A-02': [{ status: 'error', extra: { connectIssue: 'device_offline' } }],
    'B-01': [{ status: 'error', extra: { connectIssue: 'device_offline' } }] });
  assert.equal((await runBench(opts(root2, { maxInfraRetries: 0 }), deps(root2, down).d)).stop, 'infra_unstable');

  const root3 = tmp();
  const pressed = fakePhone({ 'A-01': [{ status: 'incomplete', submitted: true }] });
  assert.equal((await runBench(opts(root3), deps(root3, pressed).d)).stop, 'unexpected_submission');

  const root4 = tmp();
  writeFileSync(join(root4, 'control.json'), JSON.stringify({ paused: true }));
  assert.equal((await runBench(opts(root4), deps(root4, fakePhone({})).d)).stop, 'paused');

  const root5 = tmp();
  const dry = await runBench(opts(root5, { dryRun: true }), deps(root5, fakePhone({})).d);
  assert.equal(dry.stop, 'dry_run');
  assert.equal(existsSync(join(root5, 'bench', 'r1')), false, 'dry run writes nothing');
  await assert.rejects(runBench(opts(tmp(), { device: 'http://10.0.0.2:8080' }), deps(root5, fakePhone({})).d), /后台虚拟屏需要 adb/);
});

test('grades are validated against the run, the newest grade wins, and the report aggregates repeats', async () => {
  const root = tmp();
  const phone = fakePhone({ 'A-01': [{ status: 'preview_ready' }, { status: 'incomplete' }], 'A-02': [{ status: 'blocked' }, { status: 'blocked' }],
    'B-01': [{ status: 'error', summary: 'Error code: 503' }, { status: 'preview_ready' }, { status: 'preview_ready' }] });
  const o = opts(root, { repeat: 2 });
  await runBench(o, deps(root, phone).d);
  const dir = join(root, 'bench', 'r1');
  const attempts = readAttempts(dir);
  const [a1r1, a2r1, , b1r1] = attempts;
  const g = (a: typeof a1r1, operation: GradeRow['operation'], answer: GradeRow['answer'], extra: Partial<GradeRow> = {}): GradeRow => ({
    schema: SCHEMA, caseId: a.caseId, attempt: a.attempt, operation, answer, reason: '核对 final-ui', evidence: ['final-ui.json'],
    grader: { kind: 'manual', id: 't' }, gradedAt: '2026-11-26T03:00:00Z', ...extra,
  });
  assert.throws(() => appendGrades(dir, [g(a1r1, 'passed', 'passed', { evidence: ['../../../manifest.json'] })]), /证据路径必须在尝试目录内/);
  assert.throws(() => appendGrades(dir, [g(a1r1, 'passed', 'passed', { evidence: ['final.png'] })]), /证据文件不存在/);
  assert.throws(() => appendGrades(dir, [g(attempts.find(a => a.infra)!, 'failed', 'failed')]), /基础设施故障/);
  assert.throws(() => appendGrades(dir, [g(a1r1, 'passed', 'great' as any)]), /等级只能是/);
  assert.equal(readGrades(dir).length, 0, 'a rejected batch writes nothing');
  assert.throws(() => completeGrade(dir, { caseId: 'A-01', operation: 'passed', answer: 'passed', reason: 'r', evidence: 'final-ui.json' }, { kind: 'manual', id: 't' }), /有 2 次计分尝试/);

  const scored = attempts.filter(a => !a.infra);
  const second = (id: string) => scored.filter(a => a.caseId === id)[1];
  appendGrades(dir, [
    g(a1r1, 'failed', 'failed'), g(a1r1, 'passed', 'passed'), g(second('A-01'), 'passed', 'failed'),
    g(a2r1, 'partial', 'failed', { blocker: 'cross_app' }), g(second('A-02'), 'failed', 'failed', { blocker: 'cross_app' }),
    g(b1r1, 'passed', 'passed'),
  ]);
  assert.deepEqual(pendingAttempts(dir).map(a => a.caseId), ['B-01']);
  const report = buildReport([loadRunView(dir)], loadSuite(o.suiteDir));
  assert.match(report, /\| Alpha \| 2 \| 1 \/ 0\.5 \|/, 'A-01 passes the operation twice and the answer once out of two repeats');
  assert.match(report, /\| Beta \| 1 \| 1 \/ 1（1 未评） \|/);
  assert.match(report, /\| A-01 \| B站 \| 操作 2\/2 · 完整 1\/2 \|/);
  assert.match(report, /\| cross_app \| 2 \|/);
  assert.match(report, /\| 基础设施故障 \| provider 1 \|/);

  // A planned case with no scored attempt yet (stopped early, or only infra failures) is "not run", never a failure.
  const view = loadRunView(dir);
  view.scored.delete('B-01');
  const partial = buildReport([view], loadSuite(o.suiteDir));
  assert.match(partial, /\| Beta \| 1 \| 未跑 \|/);
  assert.match(partial, /\| 全部 \| 3 \| [^|]*（跑 2） \|/);
});

test('legacy import keeps the reviewed attempt, marks replayed ones as infra, and skips stale evidence', () => {
  const root = tmp();
  const src = join(root, 'redmi-40-old');
  const run = (caseId: string, name: string, status: string) => {
    const dir = join(src, 'runs', caseId, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'result.json'), JSON.stringify({ status, summary: status, steps: 2, submitted: false }));
    writeFileSync(join(dir, 'request.json'), JSON.stringify({ device: 'X', virtualDisplay: true, python: '/nowhere/python' }));
    writeFileSync(join(dir, 'final-ui.json'), '{}');
    return dir;
  };
  const a1 = run('OL-01', '2026-11-21T04-30-53-210Z-addc5cb9', 'incomplete');
  const a2 = run('OL-01', '2026-11-21T05-31-01-631Z-f1c0ce81', 'preview_ready');
  const b1 = run('OL-02', '2026-11-21T04-31-40-632Z-6c01ad12', 'blocked');
  writeFileSync(join(src, 'progress.json'), JSON.stringify({ model: 'kimi-k3.1-pro', cases: {
    'OL-01': { attempts: [{ artifact: a1, status: 'incomplete', steps: 2 }, { artifact: a2, status: 'preview_ready', steps: 6 }], replay_reason: 'model_service_transient', first_pass_run: a1 },
    'OL-02': { attempts: [{ artifact: b1, status: 'blocked', steps: 1 }] },
  } }));
  const review = (id: string, artifact: string, operation: string, answer: string, evidence: string[]) => ({ id, artifact, operation, answer, reason: 'r', evidence });
  writeFileSync(join(src, 'reviews-OL.json'), JSON.stringify([
    review('OL-01', basename(a2), 'passed', 'failed', [`runs/OL-01/${basename(a2)}/final-ui.json`, `runs/OL-01/${basename(a1)}/final-ui.json`]),
    review('OL-02', `runs/OL-02/${basename(b1)}`, 'failed', 'unassessed', [`runs/OL-02/${basename(b1)}/final-ui.json`]),
  ]));
  writeFileSync(join(src, 'first-pass-reviews.json'), JSON.stringify([
    review('OL-01', basename(a1), 'partial', 'failed', [`runs/OL-01/${basename(a1)}/final-ui.json`]),
    review('OL-02', basename(b1), 'failed', 'unassessed', [`runs/OL-02/${basename(b1)}/final-ui.json`]),
  ]));
  const [r] = importLegacy(src, 'benchmarks/mobile/redmi-40', join(root, 'bench'));
  assert.equal(r.runId, 'legacy-redmi-40-old');
  assert.equal(r.grades, 3, 'identical first-pass grade on the same attempt is not duplicated');
  assert.ok(r.warnings.some(w => /OL-01.*1 个证据不在/.test(w)));
  const attempts = readAttempts(r.dir);
  assert.deepEqual(attempts.map(a => [a.caseId, a.infra]), [['OL-01', 'provider'], ['OL-01', null], ['OL-02', null]]);
  const report = buildReport([loadRunView(r.dir)]);
  assert.match(report, /\| OL-01 \| 哔哩哔哩 \| 通过 \/ 未通过 \|/);
  assert.match(report, /\| OL-02 \| 哔哩哔哩 \| 未通过 \/ 未判定 \|/);
  assert.match(report, /\| RM-01 \| QQ \| — \|/);
  assert.throws(() => importLegacy(src, 'benchmarks/mobile/redmi-40', join(root, 'bench')), /已存在/);
});

test('preview benchmark strips the legacy execution command and budgets only multi-app cases', async () => {
  const root = tmp();
  const o = opts(root, { cases: ['A-01', 'A-02'] });
  const suite = loadSuite(o.suiteDir);
  const goal = caseGoal({ ...suite, goalTemplate: '请完成用户要求的操作本身，不要只停在预览。用户原话：{query}' }, suite.cases[0], new Date());
  assert.doesNotMatch(goal, /不要只停在预览/);
  assert.match(goal, /只读预览/);
  const phone = fakePhone({'A-01': [{status:'preview_ready'}], 'A-02': [{status:'preview_ready'}]});
  await runBench(o, deps(root, phone).d);
  assert.deepEqual(phone.calls.filter(c => c.mode === 'preview').map(c => c.dynamicSteps), [false, true]);
  assert.equal(readManifest(join(root, 'bench', 'r1')).options.dynamicSteps, true);
  const fixed = tmp();
  const control = fakePhone({'A-02': [{status:'preview_ready'}]});
  await runBench(opts(fixed, {cases:['A-02']}), deps(fixed, control, {mobile:{...mobile, dynamicSteps:false}}).d);
  assert.equal(control.calls.find(c => c.mode === 'preview')?.dynamicSteps, false);
});

test('a suspected preview submission stops the batch without asserting a confirmed write or retrying', async () => {
  const root = tmp();
  const phone = fakePhone({'A-01': [{status:'blocked', extra:{submissionUncertain:true, macSlept:true}}]});
  const o = opts(root);
  assert.equal((await runBench(o, deps(root,phone).d)).stop, 'unexpected_submission');
  const [attempt] = readAttempts(join(root, 'bench', 'r1'));
  assert.equal(attempt.infra, null);
  assert.equal(attempt.submitted, false);
  assert.equal(attempt.submissionUncertain, true);
  await assert.rejects(runBench(o, deps(root,phone).d), /疑似发布/);
  assert.equal(phone.calls.filter(c => c.mode === 'preview').length, 1);
});

test('explicit limits and write tasks do not use adaptive preview', async () => {
  const { adaptivePreview } = await import('../src/mobile/runtime.ts');
  const req: MobileRequest = { ...mobile, scenario: 'generic_mobile', mode: 'preview', goal: '比较两个应用', expectedPackage: 'local.app', switchAppNames: ['另一应用'] };
  assert.equal(adaptivePreview(req), true);
  for (const change of [{dynamicSteps:false}, {maxSteps:70}, {maxSteps:10}, {switchAppNames:undefined},
    {privateFormOnly:true as const}, {mode:'commit_action' as const}, {scenario:'meituan_queue' as const}]) {
    assert.equal(adaptivePreview({...req,...change}), false);
  }
});

test('preview submission warning survives worker stdout without a result file', async () => {
  const { runMobile, PreviewSubmissionError } = await import('../src/mobile/runtime.ts');
  const root = tmp(), exe = join(root, 'worker');
  writeFileSync(exe, `#!${process.execPath}
for await (const _ of process.stdin) {}
console.log('PA_RESULT {"submitted":false,"steps":7,"submissionUncertain":true}');
`, {mode:0o700});
  await assert.rejects(runMobile({...mobile, python:exe, artifactsDir:root, goal:'只读查询', mode:'preview'}), error => {
    assert.ok(error instanceof PreviewSubmissionError);
    const { raw, artifactDir } = rawFromRun({error});
    assert.ok(artifactDir && !existsSync(join(artifactDir, 'result.json')));
    assert.equal(raw.submissionUncertain, true);
    assert.equal(raw.status, 'blocked');
    assert.equal(raw.steps, 7);
    return true;
  });
});

test('eval-open: --open-writes passes evalOpenWrites and lets the case submit', async () => {
  const root = tmp();
  const phone = fakePhone({ 'A-01': [{ status: 'preview_ready', submitted: true, summary: '已收藏' }] });
  const summary = await runBench(opts(root, { openWrites: true, cases: ['A-01'] }), deps(root, phone).d);
  assert.equal(summary.stop, 'done');
  const req = phone.calls.find(c => c.mode === 'preview');
  assert.equal(req?.evalOpenWrites, true);
  assert.equal(req?.privateViewOnly, undefined);
  assert.equal(readManifest(join(root, 'bench', 'r1')).options.openWrites, true);
});

test('eval-open: default preview still stops on submission and keeps privateViewOnly', async () => {
  const root = tmp();
  const phone = fakePhone({ 'A-01': [{ status: 'preview_ready', submitted: true }] });
  const summary = await runBench(opts(root, { cases: ['A-01'] }), deps(root, phone).d);
  assert.equal(summary.stop, 'unexpected_submission');
  const req = phone.calls.find(c => c.mode === 'preview');
  assert.equal(req?.privateViewOnly, true);
  assert.equal(req?.evalOpenWrites, undefined);
});

test('eval-open: submissionUncertain still stops even with open-writes', async () => {
  const root = tmp();
  const phone = fakePhone({ 'A-01': [{ status: 'blocked', extra: { submissionUncertain: true } }] });
  const summary = await runBench(opts(root, { openWrites: true, cases: ['A-01'] }), deps(root, phone).d);
  assert.equal(summary.stop, 'unexpected_submission');
});

test('eval-open: resume rejects a different write mode', async () => {
  const root = tmp();
  const phone = fakePhone({ 'A-01': [{ status: 'preview_ready', submitted: false }] });
  await runBench(opts(root, { openWrites: true, cases: ['A-01'] }), deps(root, phone).d);
  const phone2 = fakePhone({ 'A-01': [{ status: 'preview_ready', submitted: false }] });
  await assert.rejects(runBench(opts(root, { cases: ['A-01'] }), deps(root, phone2).d), /写入放行模式不同/);
});

test('eval-open: dynamicSteps preserved alongside open-writes', async () => {
  const root = tmp();
  const phone = fakePhone({ 'A-02': [{ status: 'preview_ready', submitted: false }] });
  await runBench(opts(root, { openWrites: true, cases: ['A-02'] }), deps(root, phone).d);
  const req = phone.calls.find(c => c.mode === 'preview');
  assert.equal(req?.dynamicSteps, true);
  assert.equal(req?.evalOpenWrites, true);
});

test('eval-open: caseGoal keeps the write goal only when open-writes is set', () => {
  const root = tmp();
  const dir = makeSuite(root);
  const suite = loadSuite(dir);
  const c = suite.cases[0];
  const now = new Date('2026-11-26T02:00:00Z');
  const writeSuite = { ...suite, goalTemplate: '请完成用户要求的操作本身，不要只停在预览。{query}' };
  assert.match(caseGoal(writeSuite, c, now, true), /请完成用户要求的操作本身，不要只停在预览/);
  assert.doesNotMatch(caseGoal(writeSuite, c, now, true), /仅做只读预览/);
  assert.match(caseGoal(writeSuite, c, now, false), /仅做只读预览/);
  assert.doesNotMatch(caseGoal(writeSuite, c, now, false), /请完成用户要求的操作本身/);
});
