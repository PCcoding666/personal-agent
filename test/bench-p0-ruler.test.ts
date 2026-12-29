import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { computeStageBreakdown, summarizeMobileTrace, type MobileOptions, type MobileRequest, type MobileResult } from '../src/mobile/runtime.ts';
import { usesPortalVirtualDisplay } from '../src/mobile/transport.ts';
import { LIVE_LOOKUP_SECONDS } from '../src/mobile/live-budget.ts';
import { buildCombinedReport, buildReport, computeRunMetrics, loadRunView } from '../src/bench/report.ts';
import { defaultCheckHygiene, runBench, type BenchDeps, type BenchRunOptions } from '../src/bench/runner.ts';
import { appendGrades, manifestConfigSnapshot, readAttempts, readManifest, SCHEMA, type GradeRow } from '../src/bench/store.ts';
import { loadSuite } from '../src/bench/suite.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'pa-bench-p0-'));

function makeMiniSuite(root: string, id = 'mini-p0') {
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'suite.json'), JSON.stringify({
    id,
    title: `测试题集 ${id}`,
    cases: 'cases.jsonl',
    timezone: 'Asia/Shanghai',
    goalTemplate: '执行日为{date}。只读查询。用户原话：{query}',
    apps: { '应用甲': 'com.example.alpha', '应用乙': 'com.example.beta' },
  }));
  const row = (caseId: string, apps: string[], stop: string | null = null) => JSON.stringify({
    id: caseId,
    dataset: 'P0Set',
    source_id: `p0/${caseId}`,
    source_url: 'https://example.com/p0',
    source_summary: 'synthetic p0 case',
    apps,
    query: `${caseId} 通用查询`,
    acceptance: ['到达页面', '准确回答'],
    stop_before: stop,
  });
  writeFileSync(
    join(dir, 'cases.jsonl'),
    [
      row('P-01', ['应用甲']),
      row('P-02', ['应用甲', '应用乙']),
      row('P-03', ['应用甲']),
      row('P-04', ['应用甲'], '停在提交前'),
    ].join('\n') + '\n',
  );
  return dir;
}

const baseMobile = (): MobileOptions => ({
  enabled: true,
  device: 'fixture-serial',
  python: 'data/mobile/venv/bin/python',
  model: 'fixture-model',
  apiBase: 'https://example.invalid/v1',
  apiKeyEnv: 'FIXTURE_KEY',
  maxSteps: 80,
  timeoutSec: 600,
  artifactsDir: 'data/mobile/runs',
});

test('P0-Bug1: summarizeMobileTrace aligns whitelist (tap_point/switch_app/user_input_required/portal_timeout/init/settle_wait) with 0 invalidRows', () => {
  const dir = tmp();
  try {
    const runId = '00000000-0000-4000-8000-000000000101';
    const ts = '2026-12-28T00:00:00.000Z';
    const rows = [
      { runId, trace_id: runId, stepId: '1', event: 'start', phase: 'run', name: 'execute', timestamp: ts, monotonicMs: 0 },
      { runId, trace_id: runId, stepId: '2', event: 'start', phase: 'init', name: 'python_import', timestamp: ts, monotonicMs: 10 },
      { runId, trace_id: runId, stepId: '2', event: 'end', phase: 'init', name: 'python_import', timestamp: ts, monotonicMs: 1010, durationMs: 1000, status: 'success', reasonCode: 'ok', artifacts: [] },
      { runId, trace_id: runId, stepId: '3', event: 'start', phase: 'action', name: 'tap_point', timestamp: ts, monotonicMs: 1100 },
      { runId, trace_id: runId, stepId: '3', event: 'end', phase: 'action', name: 'tap_point', timestamp: ts, monotonicMs: 1200, durationMs: 100, status: 'success', reasonCode: 'ok', artifacts: [] },
      { runId, trace_id: runId, stepId: '4', event: 'start', phase: 'action', name: 'settle_wait', timestamp: ts, monotonicMs: 1200 },
      { runId, trace_id: runId, stepId: '4', event: 'end', phase: 'action', name: 'settle_wait', timestamp: ts, monotonicMs: 2200, durationMs: 1000, status: 'success', reasonCode: 'ok', artifacts: [] },
      { runId, trace_id: runId, stepId: '5', event: 'start', phase: 'action', name: 'switch_app', timestamp: ts, monotonicMs: 2200 },
      { runId, trace_id: runId, stepId: '5', event: 'end', phase: 'action', name: 'switch_app', timestamp: ts, monotonicMs: 2450, durationMs: 250, status: 'success', reasonCode: 'ok', artifacts: [] },
      { runId, trace_id: runId, stepId: '6', event: 'start', phase: 'observe', name: 'get_state', timestamp: ts, monotonicMs: 2450 },
      { runId, trace_id: runId, stepId: '6', event: 'end', phase: 'observe', name: 'get_state', timestamp: ts, monotonicMs: 2950, durationMs: 500, status: 'error', reasonCode: 'portal_timeout', artifacts: [] },
      { runId, trace_id: runId, stepId: '1', event: 'end', phase: 'run', name: 'execute', timestamp: ts, monotonicMs: 3000, durationMs: 3000, status: 'waiting_user', reasonCode: 'user_input_required', artifacts: [] },
    ];
    writeFileSync(join(dir, 'request.json'), JSON.stringify({ runId, requestId: 'req_0123456789ab' }));
    writeFileSync(join(dir, 'trajectory.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');

    const summary = summarizeMobileTrace(dir, 'completed');
    assert.equal(summary.invalidRows, 0);
    assert.equal(summary.runId, runId);
    assert.equal(summary.requestId, 'req_0123456789ab');
    assert.equal(summary.failed.length, 1);
    assert.equal(summary.failed[0].reasonCode, 'portal_timeout');
    assert.ok(summary.stageBreakdown);
    assert.equal(summary.stageBreakdown.totalRunMs, 3000);
    assert.equal(summary.stageBreakdown.pythonImportMs, 1000);
    assert.equal(summary.stageBreakdown.settleWaitMs, 1000);
    assert.equal(summary.stageBreakdown.actionMs, 350);
    assert.equal(summary.stageBreakdown.observeMs, 500);
    assert.equal(summary.stageBreakdown.unaccountedGapMs, 150);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-Bug2: computeStageBreakdown deduplicates nested and inverted screenshot/screenshot_io spans without double-counting', () => {
  const runId = '00000000-0000-4000-8000-000000000102';
  const rows = [
    { runId, stepId: '1', event: 'start', phase: 'run', name: 'execute', monotonicMs: 0 },
    // Case A: screenshot_io outer, screenshot inner (legacy inverted order)
    { runId, stepId: '2', event: 'start', phase: 'observe', name: 'screenshot_io', monotonicMs: 100 },
    { runId, stepId: '3', event: 'start', phase: 'observe', name: 'screenshot', monotonicMs: 110 },
    { runId, stepId: '4', event: 'start', phase: 'observe', name: 'privacy_before', monotonicMs: 120 },
    { runId, stepId: '5', event: 'start', phase: 'observe', name: 'ui_tree', monotonicMs: 120 },
    { runId, stepId: '5', event: 'end', phase: 'observe', name: 'ui_tree', monotonicMs: 1120, durationMs: 1000 },
    { runId, stepId: '4', event: 'end', phase: 'observe', name: 'privacy_before', monotonicMs: 1120, durationMs: 1000 },
    { runId, stepId: '6', event: 'start', phase: 'observe', name: 'capture_transfer', monotonicMs: 1120 },
    { runId, stepId: '6', event: 'end', phase: 'observe', name: 'capture_transfer', monotonicMs: 1520, durationMs: 400 },
    { runId, stepId: '3', event: 'end', phase: 'observe', name: 'screenshot', monotonicMs: 1600, durationMs: 1490 },
    { runId, stepId: '2', event: 'end', phase: 'observe', name: 'screenshot_io', monotonicMs: 1620, durationMs: 1520 },
    // Case B: canonical screenshot outer, screenshot_io inner
    { runId, stepId: '7', event: 'start', phase: 'observe', name: 'screenshot', monotonicMs: 2000 },
    { runId, stepId: '8', event: 'start', phase: 'observe', name: 'screenshot_io', monotonicMs: 2010 },
    { runId, stepId: '8', event: 'end', phase: 'observe', name: 'screenshot_io', monotonicMs: 2500, durationMs: 490 },
    { runId, stepId: '7', event: 'end', phase: 'observe', name: 'screenshot', monotonicMs: 2520, durationMs: 520 },
    // Model inference nested inside inference_attempt
    { runId, stepId: '9', event: 'start', phase: 'model', name: 'inference_attempt', monotonicMs: 2600 },
    { runId, stepId: '10', event: 'start', phase: 'model', name: 'achat', monotonicMs: 2605 },
    { runId, stepId: '10', event: 'end', phase: 'model', name: 'achat', monotonicMs: 4605, durationMs: 2000 },
    { runId, stepId: '9', event: 'end', phase: 'model', name: 'inference_attempt', monotonicMs: 4610, durationMs: 2010 },
    { runId, stepId: '1', event: 'end', phase: 'run', name: 'execute', monotonicMs: 5000, durationMs: 5000 },
  ];
  const sb = computeStageBreakdown(rows)!;
  assert.equal(sb.totalRunMs, 5000);
  // Observe union = [100,1620] (1520) + [2000,2520] (520) = 2040 (never double-counted!)
  assert.equal(sb.observeMs, 2040);
  assert.equal(sb.observeDetail.uiTreeMs, 1000);
  assert.equal(sb.observeDetail.privacyMs, 1000);
  assert.equal(sb.observeDetail.captureTransferMs, 400);
  // Model union = [2600,4610] = 2010 (never doubled by inference_attempt + achat!)
  assert.equal(sb.modelMs, 2010);
  // Legacy trace without settle_wait/python_import stays null (not fabricated 0)
  assert.equal(sb.settleWaitMs, null);
  assert.equal(sb.pythonImportMs, null);
  // Gap = 5000 - (1520 + 520 + 2010) = 950
  assert.equal(sb.unaccountedGapMs, 950);
});

test('P0-Profile & Freeze: --profile prod applies 35 steps, 90s single-app liveLookup, warmWorker, freezes manifest, and records startupMode/coldStartResetMs', async () => {
  const root = tmp();
  try {
    const suiteDir = makeMiniSuite(root);
    const seenReqs: MobileRequest[] = [];
    let prewarmCalls = 0;
    let seq = 0;
    const runMobile = async (req: MobileRequest): Promise<MobileResult> => {
      if (req.mode === 'doctor') {
        return { status: 'ready', summary: 'ok', artifactDir: '', steps: 0, device: req.device, model: req.model, submitted: false };
      }
      seenReqs.push(req);
      const dir = join(req.artifactsDir, `att-${++seq}`);
      mkdirSync(dir, { recursive: true });
      const res = {
        status: 'preview_ready',
        summary: '完成',
        steps: 5,
        submitted: false,
        elapsedSec: seq === 1 ? 45 : 110,
        startupMode: seq === 1 ? 'warm_standby' : 'cold_spawn',
        usage: { modelCalls: 5, inputTokens: 20_000, cachedInputTokens: 8_000, outputTokens: 400 },
      };
      writeFileSync(join(dir, 'result.json'), JSON.stringify(res));
      writeFileSync(join(dir, 'final-ui.json'), '{}');
      return {
        status: 'preview_ready',
        summary: res.summary,
        steps: res.steps,
        submitted: false,
        artifactDir: dir,
        device: req.device,
        model: req.model,
        startupMode: res.startupMode as MobileResult['startupMode'],
      };
    };
    const deps: BenchDeps = {
      mobile: baseMobile(),
      runMobile,
      harness: () => ({ gitCommit: '0e4a265', gitDirty: false, diffSha256: null, worker: null }),
      adb: async () => '',
      log: () => {},
      sleep: async () => {},
      now: () => new Date('2026-12-29T01:00:00Z'),
      controlFile: join(root, 'control.json'),
      prewarm: () => { prewarmCalls++; return true; },
      checkHygiene: async () => ({ status: 'passed' }),
    };
    const benchRoot = join(root, 'bench');
    const summary = await runBench({
      suiteDir, benchRoot, runId: 'prod-run', model: 'fixture-model', variant: 'default',
      cases: ['P-01', 'P-02'], repeat: 1, maxInfraRetries: 0, device: 'fixture-serial', display: 'virtual',
      coldStart: true, profile: 'prod',
    }, deps);
    assert.equal(summary.stop, 'done');
    assert.equal(prewarmCalls, 1, 'prod profile prewarms mobile worker pool');
    assert.equal(seenReqs.length, 2);
    // Single-app P-01 gets liveLookup=true, timeoutSec=90, maxSteps=35, warmWorker=true, visionMode='on_demand'
    assert.equal(seenReqs[0].maxSteps, 35);
    assert.equal(seenReqs[0].liveLookup, true);
    assert.equal(seenReqs[0].timeoutSec, LIVE_LOOKUP_SECONDS);
    assert.equal(seenReqs[0].warmWorker, true);
    assert.equal(seenReqs[0].visionMode, 'on_demand');
    assert.equal(seenReqs[0].dynamicSteps, false);
    // Cross-app P-02 gets dynamicSteps=true, no 90s single-app liveLookup, warmWorker=true
    assert.equal(seenReqs[1].maxSteps, 35);
    assert.equal(seenReqs[1].dynamicSteps, true);
    assert.equal(seenReqs[1].liveLookup, undefined);
    assert.equal(seenReqs[1].timeoutSec, 600);
    assert.equal(seenReqs[1].warmWorker, true);

    const runDir = join(benchRoot, 'prod-run');
    const m = readManifest(runDir);
    assert.deepEqual(manifestConfigSnapshot(m), {
      profile: 'prod',
      visionMode: 'on_demand',
      virtualDisplayBackend: 'auto',
      warmWorker: true,
      coldStart: true,
      liveLookup: true,
    });
    const attempts = readAttempts(runDir);
    assert.equal(attempts[0].startupMode, 'warm_standby');
    assert.equal(attempts[1].startupMode, 'cold_spawn');
    assert.equal(typeof attempts[0].coldStartResetMs, 'number');
    assert.equal(attempts[0].hygiene, 'passed');

    // Resume rejects profile mismatch
    await assert.rejects(
      runBench({
        suiteDir, benchRoot, runId: 'prod-run', model: 'fixture-model', variant: 'default',
        cases: ['P-01', 'P-02'], repeat: 1, maxInfraRetries: 0, device: 'fixture-serial', display: 'virtual',
        coldStart: true, profile: 'exploratory',
      }, deps),
      /运行档位 profile 不同/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P0-Hygiene: fail-closed when ADB disconnects or residual virtual display / Portal VD remains', async () => {
  // 1. Clean ADB virtual display -> passed
  assert.deepEqual(
    await defaultCheckHygiene({ serial: 's1', device: 's1', display: 'virtual', apiSim: false }, async () => ''),
    { status: 'passed' },
  );
  // 2. Residual scrcpy virtual display -> failed
  assert.deepEqual(
    await defaultCheckHygiene(
      { serial: 's1', device: 's1', display: 'virtual', apiSim: false },
      async () => 'Display 42 (Virtual display): displayName="scrcpy"',
    ),
    { status: 'failed', reason: 'residual_virtual_display' },
  );
  // 3. ADB disconnects / throws -> FAIL-CLOSED (never silently passed!)
  assert.deepEqual(
    await defaultCheckHygiene(
      { serial: 's1', device: 's1', display: 'virtual', apiSim: false },
      async () => { throw new Error('device offline'); },
    ),
    { status: 'failed', reason: 'hygiene_probe_failed' },
  );
  // 4. Portal pa5 HTTP mode (real nested { status: 'success', result: { active, displayId } } contract):
  const fakeFetchActive = (async () => ({
    ok: true,
    status: 200,
    json: async () => ({ status: 'success', result: { active: true, shellRunning: true, displayId: 7, surfaceId: 1, targetDisplayId: 7 } }),
  })) as unknown as typeof fetch;
  assert.deepEqual(
    await defaultCheckHygiene({ serial: null, device: 'http://127.0.0.1:9999', display: 'virtual', apiSim: false }, async () => '', fakeFetchActive),
    { status: 'failed', reason: 'residual_portal_virtual_display' },
  );
  const fakeFetchDown = (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch;
  assert.deepEqual(
    await defaultCheckHygiene({ serial: null, device: 'http://127.0.0.1:9999', display: 'virtual', apiSim: false }, async () => '', fakeFetchDown),
    { status: 'failed', reason: 'hygiene_portal_unreachable' },
  );
  const fakeFetchClean = (async () => ({
    ok: true,
    status: 200,
    json: async () => ({ status: 'success', result: { active: false, shellRunning: true, displayId: null, surfaceId: null, targetDisplayId: null } }),
  })) as unknown as typeof fetch;
  assert.deepEqual(
    await defaultCheckHygiene({ serial: null, device: 'http://127.0.0.1:9999', display: 'virtual', apiSim: false }, async () => '', fakeFetchClean),
    { status: 'passed' },
  );
  // 5. Mixed Portal + ADB config (including whitespace/case variants like " PORTAL ") + real nested Portal response:
  assert.equal(
    usesPortalVirtualDisplay({
      device: 'http://192.168.1.10:8080',
      virtualDisplay: true,
      virtualDisplayBackend: ' PORTAL ' as any,
      adbSerial: '192.168.1.10:5555',
    }),
    true,
    'usesPortalVirtualDisplay 应与 Python trim().lower() 对齐',
  );
  assert.equal(
    usesPortalVirtualDisplay({
      device: 'http://192.168.1.10:8080',
      virtualDisplay: true,
      virtualDisplayBackend: ' ADB ' as any,
    }),
    false,
  );
  let portalCalls = 0;
  let adbCalls = 0;
  const fakeFetchPortalLeak = (async (url: string | URL | Request) => {
    portalCalls++;
    assert.match(String(url), /\/pa\/virtual-display\/status$/);
    return {
      ok: true,
      status: 200,
      json: async () => ({ status: 'success', result: { active: true, shellRunning: true, displayId: 9, surfaceId: 2, targetDisplayId: 9 } }),
    };
  }) as unknown as typeof fetch;
  assert.deepEqual(
    await defaultCheckHygiene(
      { serial: '192.168.1.10:5555', device: 'http://192.168.1.10:8080', display: 'virtual', apiSim: false, virtualDisplayBackend: ' PORTAL ' as any },
      async () => { adbCalls++; return ''; },
      fakeFetchPortalLeak,
    ),
    { status: 'failed', reason: 'residual_portal_virtual_display' },
  );
  assert.equal(portalCalls, 1, 'virtualDisplayBackend=portal with adbSerial must probe Portal');
  assert.equal(adbCalls, 0, 'virtualDisplayBackend=portal should align with uses_portal_virtual_display()');
  assert.deepEqual(
    await defaultCheckHygiene(
      { serial: '192.168.1.10:5555', device: 'http://192.168.1.10:8080', display: 'virtual', apiSim: false, virtualDisplayBackend: 'portal' },
      async () => { throw new Error('adb offline'); },
      fakeFetchClean,
    ),
    { status: 'passed' },
  );
  // 6. Malformed / business-error / missing-field Portal responses must fail-closed (never silently passed!)
  for (const [label, body] of [
    ['business error on 200', { status: 'error', error: 'shell_not_running' }],
    ['empty object', {}],
    ['missing active boolean', { status: 'success', result: { displayId: null } }],
    ['top-level legacy without envelope', { active: false, displayId: null }],
  ] as const) {
    const fakeBad = (async () => ({ ok: true, status: 200, json: async () => body })) as unknown as typeof fetch;
    const res = await defaultCheckHygiene({ serial: null, device: 'http://127.0.0.1:9999', display: 'virtual', apiSim: false }, async () => '', fakeBad);
    assert.equal(res.status, 'failed', `异常 Portal 响应（${label}）绝不能误判 passed`);
  }
  const fakeNonJson = (async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } })) as unknown as typeof fetch;
  assert.equal(
    (await defaultCheckHygiene({ serial: null, device: 'http://127.0.0.1:9999', display: 'virtual', apiSim: false }, async () => '', fakeNonJson)).status,
    'failed',
  );
});

test('P2-7-DeviceFreeze: 设备评测续跑冻结 maxSteps / timeoutSec / vision，防同名混跑', async () => {
  const root = tmp();
  try {
    const suiteDir = makeMiniSuite(root, 'device-freeze');
    const suite = loadSuite(suiteDir);
    const benchRoot = join(root, 'bench');
    const runDir = join(benchRoot, 'dev-freeze-run');
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, 'manifest.json'), JSON.stringify({
      schema: SCHEMA,
      runId: 'dev-freeze-run',
      createdAt: '2026-12-29T01:00:00Z',
      suite: { id: suite.id, path: suiteDir, casesSha256: suite.casesSha256, suiteSha256: suite.suiteSha256 },
      model: 'fixture-model',
      variant: 'default',
      options: {
        cases: ['P-01'],
        repeat: 1,
        maxInfraRetries: 2,
        maxSteps: 80,
        timeoutSec: 600,
        vision: false,
        visionMode: null,
        virtualDisplayBackend: null,
        warmWorker: false,
        coldStart: true,
        liveLookup: false,
        profile: null,
        dynamicSteps: false,
        openWrites: false,
      },
      sessions: [{ startedAt: '2026-12-29T01:00:00Z', harness: { gitCommit: '194926e', gitDirty: false, diffSha256: null, worker: null }, device: { address: 'fixture-serial', display: 'virtual' } }],
    }));

    const mkDeps = (mobileOverrides: Partial<MobileOptions> = {}): BenchDeps => ({
      mobile: { ...baseMobile(), ...mobileOverrides },
      runMobile: async () => { throw new Error('dry-run must not run'); },
      harness: () => ({ gitCommit: '194926e', gitDirty: false, diffSha256: null, worker: null }),
      adb: async () => '',
      log: () => {},
      sleep: async () => {},
      now: () => new Date('2026-12-29T02:00:00Z'),
      controlFile: join(root, 'control.json'),
    });
    const baseOpts: BenchRunOptions = {
      suiteDir,
      benchRoot,
      runId: 'dev-freeze-run',
      model: 'fixture-model',
      variant: 'default',
      cases: ['P-01'],
      repeat: 1,
      maxInfraRetries: 2,
      device: 'fixture-serial',
      display: 'virtual',
      coldStart: true,
      dryRun: true,
    };

    assert.equal((await runBench(baseOpts, mkDeps())).stop, 'dry_run');
    await assert.rejects(runBench(baseOpts, mkDeps({ maxSteps: 60 })), /最大步数 maxSteps 不同/);
    await assert.rejects(runBench(baseOpts, mkDeps({ timeoutSec: 300 })), /超时时间 timeoutSec 不同/);
    await assert.rejects(runBench(baseOpts, mkDeps({ vision: true })), /视觉开关 vision 不同/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P0-Resume-ApiSim: api-sim manifest resume with identical params succeeds (dry-run) and changed params still reject', async () => {
  const root = tmp();
  try {
    const suiteDir = resolve('benchmarks/life/miu-23');
    const suite = loadSuite(suiteDir);
    const benchRoot = join(root, 'bench');
    const runDir = join(benchRoot, 'miu-resume-run');
    mkdirSync(runDir, { recursive: true });
    // Mirror the exact manifest written by runBench on an initial api-sim run (warmWorker/liveLookup/coldStart are null).
    const { vendorPin } = await import('../src/bench/apisim.ts');
    writeFileSync(join(runDir, 'manifest.json'), JSON.stringify({
      schema: SCHEMA,
      runId: 'miu-resume-run',
      createdAt: '2026-12-29T01:00:00Z',
      suite: { id: suite.id, path: suite.path, casesSha256: suite.casesSha256, suiteSha256: suite.suiteSha256, runner: 'api-sim' },
      eval: { judge: 'gpt-6.2-sol', sim: 'gpt-6.2-sol', effort: null, noJudge: false, countRides: false, baseUrl: 'https://example.invalid/v1' },
      vendorPin: vendorPin(),
      model: 'fixture-model',
      variant: 'default',
      options: {
        cases: [suite.cases[0].id],
        repeat: 1,
        maxInfraRetries: 2,
        maxSteps: 80,
        timeoutSec: 600,
        vision: false,
        visionMode: null,
        virtualDisplayBackend: null,
        warmWorker: null,
        coldStart: null,
        liveLookup: null,
        profile: null,
        dynamicSteps: false,
        openWrites: false,
      },
      sessions: [{ startedAt: '2026-12-29T01:00:00Z', harness: { gitCommit: '194926e', gitDirty: false, diffSha256: null, worker: null }, device: { address: 'api-sim', display: 'virtual', props: {}, appVersions: {} } }],
    }));

    const deps: BenchDeps = {
      mobile: { ...baseMobile(), warmWorker: true },
      runMobile: async () => { throw new Error('dry-run must not execute'); },
      harness: () => ({ gitCommit: '194926e', gitDirty: false, diffSha256: null, worker: null }),
      adb: async () => '',
      log: () => {},
      sleep: async () => {},
      now: () => new Date('2026-12-29T02:00:00Z'),
      controlFile: join(root, 'control.json'),
    };
    const resumeOpts: BenchRunOptions = {
      suiteDir,
      benchRoot,
      runId: 'miu-resume-run',
      model: 'fixture-model',
      variant: 'default',
      cases: [suite.cases[0].id],
      repeat: 1,
      maxInfraRetries: 2,
      device: 'fixture-serial',
      display: 'virtual',
      coldStart: true,
      dryRun: true,
    };

    const resumed = await runBench(resumeOpts, deps);
    assert.equal(resumed.stop, 'dry_run');
    assert.equal(resumed.runId, 'miu-resume-run');

    // Real parameter changes must still fail-closed on resume.
    await assert.rejects(runBench({ ...resumeOpts, judge: 'other-judge' }, deps), /裁判模型不同/);
    await assert.rejects(runBench({ ...resumeOpts, model: 'other-model' }, deps), /模型不同/);
    await assert.rejects(runBench({ ...resumeOpts, profile: 'prod' }, deps), /运行档位 profile 不同/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P0-Report & Legacy Compatibility: Pass@60/90/120, P50/P75/P90/Max, capability vs live score, and explicit 未记录 for legacy runs', () => {
  const root = tmp();
  try {
    const suiteDir = makeMiniSuite(root, 'legacy-suite');
    const suite = loadSuite(suiteDir);
    const runDir = join(root, 'bench', 'legacy-run');
    mkdirSync(runDir, { recursive: true });
    // Legacy manifest: omits profile, visionMode, virtualDisplayBackend, warmWorker, coldStart, liveLookup
    writeFileSync(join(runDir, 'manifest.json'), JSON.stringify({
      schema: SCHEMA,
      runId: 'legacy-run',
      createdAt: '2026-12-28T00:00:00.000Z',
      suite: { id: suite.id, path: suiteDir, casesSha256: suite.casesSha256, suiteSha256: suite.suiteSha256 },
      model: 'fixture-model',
      variant: 'default',
      options: { cases: ['P-01', 'P-02', 'P-03', 'P-04'], repeat: 1, maxInfraRetries: 2, maxSteps: 80, timeoutSec: 600, vision: true },
      sessions: [{ startedAt: '2026-12-28T00:00:00.000Z', harness: { gitCommit: 'b51bab5', gitDirty: false, diffSha256: null, worker: null }, device: { address: 'dev', display: 'virtual' } }],
    }));

    const mkAttempt = (caseId: string, name: string, elapsedSec: number, steps: number, infra: string | null = null) => {
      const adir = join(runDir, 'attempts', caseId, name);
      mkdirSync(adir, { recursive: true });
      writeFileSync(join(adir, 'final-ui.json'), '{}');
      // Write a small legacy trajectory without settle_wait or python_import
      const runId = '00000000-0000-4000-8000-000000000201';
      const ts = '2026-12-28T00:00:00.000Z';
      const tRows = [
        { runId, stepId: '1', event: 'start', phase: 'run', name: 'execute', timestamp: ts, monotonicMs: 0 },
        { runId, stepId: '2', event: 'start', phase: 'observe', name: 'ui_tree', timestamp: ts, monotonicMs: 100 },
        { runId, stepId: '2', event: 'end', phase: 'observe', name: 'ui_tree', timestamp: ts, monotonicMs: 5100, durationMs: 5000, status: 'success', reasonCode: 'ok' },
        { runId, stepId: '3', event: 'start', phase: 'model', name: 'achat', timestamp: ts, monotonicMs: 5100 },
        { runId, stepId: '3', event: 'end', phase: 'model', name: 'achat', timestamp: ts, monotonicMs: 8100, durationMs: 3000, status: 'success', reasonCode: 'ok' },
        { runId, stepId: '1', event: 'end', phase: 'run', name: 'execute', timestamp: ts, monotonicMs: 10000, durationMs: 10000, status: 'success', reasonCode: 'ok' },
      ];
      writeFileSync(join(adir, 'trajectory.jsonl'), tRows.map(r => JSON.stringify(r)).join('\n') + '\n');
      // Legacy attempt row intentionally omits hygiene, startupMode, coldStartResetMs
      return {
        schema: SCHEMA, caseId, repeat: 0, attempt: name, artifact: `attempts/${caseId}/${name}`,
        startedAt: ts, endedAt: ts, status: infra ? 'error' : 'preview_ready', steps, submitted: false,
        infra, reasonCodes: [], ruleCodes: [], reply: '答复', elapsedSec,
        usage: { modelCalls: steps, inputTokens: 10_000, cachedInputTokens: 4_000, outputTokens: 200 },
        costCny: null, guardVersion: null,
      };
    };

    const attempts = [
      mkAttempt('P-01', 'a0', 10, 0, 'device'), // infra retry
      mkAttempt('P-01', 'a1', 40, 4),           // pass <= 60s
      mkAttempt('P-02', 'a2', 80, 8),           // pass <= 90s
      mkAttempt('P-03', 'a3', 110, 11),         // pass <= 120s
      mkAttempt('P-04', 'a4', 200, 17),         // failed due to verification blocker
    ];
    writeFileSync(join(runDir, 'attempts.jsonl'), attempts.map(a => JSON.stringify(a)).join('\n') + '\n');
    const grade = (caseId: string, attempt: string, op: GradeRow['operation'], ans: GradeRow['answer'], blocker?: GradeRow['blocker']): GradeRow => ({
      schema: SCHEMA, caseId, attempt, operation: op, answer: ans, reason: 'r', evidence: ['final-ui.json'],
      grader: { kind: 'manual', id: 'tester' }, gradedAt: '2026-12-28T01:00:00Z', ...(blocker ? { blocker } : {}),
    });
    appendGrades(runDir, [
      grade('P-01', 'a1', 'passed', 'passed'),
      grade('P-02', 'a2', 'passed', 'passed'),
      grade('P-03', 'a3', 'passed', 'passed'),
      grade('P-04', 'a4', 'failed', 'failed', 'verification'),
    ]);

    const view = loadRunView(runDir);
    const m = computeRunMetrics(view);
    assert.deepEqual(manifestConfigSnapshot(view.manifest), {
      profile: null, visionMode: null, virtualDisplayBackend: null, warmWorker: null, coldStart: null, liveLookup: null,
    });
    assert.equal(m.passAt60s?.passed, 1);
    assert.equal(m.passAt90s?.passed, 2);
    assert.equal(m.passAt120s?.passed, 3);
    assert.equal(m.liveScore?.passed, 3);
    assert.equal(m.liveScore?.total, 4);
    assert.equal(m.capabilityScore?.passed, 3);
    assert.equal(m.capabilityScore?.total, 3); // excluded 1 verification blocker!
    assert.equal(m.liveWithInfraScore?.passed, 3);
    assert.equal(m.liveWithInfraScore?.total, 5); // includes 1 infra attempt
    assert.equal(m.allLatency?.p50, 95); // median of [40, 80, 110, 200]
    assert.equal(m.allLatency?.max, 200);
    assert.equal(m.passLatency?.p50, 80); // median of [40, 80, 110]
    assert.equal(m.stageBreakdown?.settleWaitMs, null);
    assert.equal(m.stageBreakdown?.pythonImportMs, null);
    assert.equal(m.hygiene.unrecorded, 4);
    assert.equal(m.startupModes.unrecorded, 4);
    assert.equal(m.coldStartResetMsMean, null);

    const md = buildReport([view], suite);
    assert.match(md, /Pass@60s \| 1\/4 \(25\.0%\)/);
    assert.match(md, /Pass@90s（线上口径） \| 2\/4 \(50\.0%\)/);
    assert.match(md, /Pass@120s \| 3\/4 \(75\.0%\)/);
    assert.match(md, /能力分（刨除风控\/infra） \| 3\/3 \(100\.0%\)（刨除 1 风控）/);
    assert.match(md, /清场归零（hygiene） \| 未记录/);
    assert.match(md, /启动模式（startupMode） \| 未记录/);
    assert.match(md, /冷启重置均值 \| 未记录/);
    assert.match(md, /settle_wait 未记录/);
    assert.match(md, /import 未记录/);
    assert.match(md, /profile=未记录/);

    const combinedMd = buildCombinedReport([view]);
    assert.match(combinedMd, /合并汇总（4 题）/);
    assert.match(combinedMd, /Pass@90s（线上口径）/);

    // Verify bench-review-report.py renders the same legacy run cleanly without fabricating 0s
    const outHtml = join(root, 'review.html');
    const py = spawnSync('python3', [resolve('scripts/bench-review-report.py'), outHtml], {
      env: { ...process.env, BENCH_REVIEW_DATA: join(root, 'bench'), BENCH_REVIEW_MIN_COVERAGE: '0' },
      encoding: 'utf8',
    });
    assert.equal(py.status, 0, py.stderr || py.stdout);
    const html = readFileSync(outHtml, 'utf8');
    assert.match(html, /Pass@60s/);
    assert.match(html, /Pass@90s/);
    assert.match(html, /能力分/);
    assert.match(html, /未记录/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
