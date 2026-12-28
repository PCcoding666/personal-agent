import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { runMobile } from '../src/mobile/runtime.ts';
import {
  WarmMobileWorkerPool,
  getMobileWarmPool,
  isWarmStandbyEligible,
  shutdownMobileWarmPool,
} from '../src/mobile/warm-worker.ts';

function writeFakeWarmRunner(path: string, behavior: 'normal' | 'hang_ready' | 'hang_ping' | 'crash_ready' | 'die_after_ready'): void {
  const src = `#!${process.execPath}
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const warm = args.includes('--warm-standby');
const mode = ${JSON.stringify(behavior)};

function handleRequest(req) {
  process.stderr.write('PA_PROGRESS fake-run pid=' + process.pid + ' warm=' + warm + '\\n');
  console.log('PA_RESULT ' + JSON.stringify({
    status: 'preview_ready',
    summary: 'pid=' + process.pid + ';warm=' + warm + ';goal=' + req.goal,
    steps: 1,
    submitted: false,
    device: req.device,
    model: req.model,
  }));
}

if (!warm) {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  handleRequest(JSON.parse(input));
  process.exit(0);
}

if (mode === 'hang_ready') {
  setInterval(() => {}, 10_000);
} else if (mode === 'crash_ready') {
  process.stderr.write('simulated warmup crash\\n');
  process.exit(17);
} else {
  console.log('PA_WARM_READY ' + JSON.stringify({ pid: process.pid, importMs: 12.5 }));
  if (mode === 'die_after_ready') {
    setTimeout(() => process.exit(19), 20);
  }
  const rl = createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const cmd = JSON.parse(trimmed);
    if (cmd.type === 'ping') {
      if (mode === 'hang_ping') return; // intentionally stop responding
      console.log('PA_WARM_PONG ' + JSON.stringify({ id: cmd.id }));
      return;
    }
    if (cmd.type === 'shutdown') {
      process.exit(0);
    }
    if (cmd.type === 'run') {
      handleRequest(cmd.request);
      // Single-use: exit permanently after serving one request.
      process.exit(0);
    }
  });
}
`;
  writeFileSync(path, src, { mode: 0o700 });
}

test('isWarmStandbyEligible 严格隔离私密表单填写与高风险写操作', () => {
  assert.equal(isWarmStandbyEligible({ mode: 'preview' }).eligible, true);
  assert.equal(isWarmStandbyEligible({ mode: 'doctor' }).eligible, true);
  assert.equal(isWarmStandbyEligible({ mode: 'preview', warmWorker: false }).eligible, false);
  assert.equal(isWarmStandbyEligible({ mode: 'preview', privateFormOnly: true }).eligible, false);
  assert.equal(isWarmStandbyEligible({ mode: 'commit_action' }).eligible, false);
  assert.equal(isWarmStandbyEligible({ mode: 'take_ticket' }).eligible, false);
});

test('单次预热待命进程：命中预热提速、自动补位且绝不跨任务复用同一进程', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pa-warm-normal-'));
  const exe = join(root, 'fake-warm-runner');
  writeFakeWarmRunner(exe, 'normal');
  shutdownMobileWarmPool();
  try {
    const pool = getMobileWarmPool();
    assert.equal(pool.prewarm({ python: exe }, { autoReplenish: true }), true);
    const deadline = Date.now() + 8000;
    while (pool.status({ python: exe }).state !== 'ready' && Date.now() < deadline) {
      await wait(15);
    }
    assert.equal(pool.status({ python: exe }).state, 'ready');
    const firstPid = pool.status({ python: exe }).pid;
    assert.ok(firstPid);

    const r1 = await runMobile({
      enabled: true,
      device: 'fixture',
      python: exe,
      model: 'fixture-model',
      apiBase: 'https://example.invalid',
      apiKeyEnv: 'NO_KEY',
      maxSteps: 3,
      timeoutSec: 15,
      artifactsDir: root,
      goal: 'step-1-xhs',
      mode: 'preview',
      warmWorker: true,
    });
    assert.equal(r1.startupMode, 'warm_standby');
    assert.match(r1.summary, new RegExp(`pid=${firstPid};warm=true;goal=step-1-xhs`));

    // Wait for auto-replenished clean standby #2 before step 2.
    const d2 = Date.now() + 8000;
    while (pool.status({ python: exe }).state !== 'ready' && Date.now() < d2) {
      await wait(15);
    }
    const secondPid = pool.status({ python: exe }).pid;
    assert.ok(secondPid && secondPid !== firstPid, '每个预热子进程只服务一次任务，绝不复用旧进程');

    const r2 = await runMobile({
      enabled: true,
      device: 'fixture',
      python: exe,
      model: 'fixture-model',
      apiBase: 'https://example.invalid',
      apiKeyEnv: 'NO_KEY',
      maxSteps: 3,
      timeoutSec: 15,
      artifactsDir: root,
      goal: 'step-2-amap',
      mode: 'preview',
      warmWorker: true,
    });
    assert.equal(r2.startupMode, 'warm_standby');
    assert.match(r2.summary, new RegExp(`pid=${secondPid};warm=true;goal=step-2-amap`));
  } finally {
    shutdownMobileWarmPool();
    rmSync(root, { recursive: true, force: true });
  }
});

test('预热子进程崩溃后明说原因并自动一次性回退为干净单次启动', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pa-warm-crash-'));
  const exe = join(root, 'fake-crash-runner');
  writeFakeWarmRunner(exe, 'die_after_ready');
  shutdownMobileWarmPool();
  try {
    const pool = getMobileWarmPool();
    pool.prewarm({ python: exe }, { autoReplenish: false });
    const deadline = Date.now() + 8000;
    while (pool.status({ python: exe }).state !== 'idle' || !pool.status({ python: exe }).lastFailureReason) {
      if (Date.now() >= deadline) break;
      await wait(15);
    }
    const progress: string[] = [];
    const res = await runMobile(
      {
        enabled: true,
        device: 'fixture',
        python: exe,
        model: 'fixture-model',
        apiBase: 'https://example.invalid',
        apiKeyEnv: 'NO_KEY',
        maxSteps: 3,
        timeoutSec: 15,
        artifactsDir: root,
        goal: 'fallback-after-crash',
        mode: 'preview',
        warmWorker: true,
      },
      (line) => progress.push(line),
    );
    assert.equal(res.startupMode, 'fallback_cold');
    assert.match(res.summary, /warm=false;goal=fallback-after-crash/);
    assert.ok(
      progress.some((line) => line.includes('回退为干净单次启动')),
      `expected explicit Chinese fallback notice, got: ${JSON.stringify(progress)}`,
    );
  } finally {
    shutdownMobileWarmPool();
    rmSync(root, { recursive: true, force: true });
  }
});

test('预热子进程启动卡死超时会强制杀掉并重建；心跳无响应时杀掉回退，重试按最新健康态选路', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pa-warm-hang-'));
  const hangReadyExe = join(root, 'hang-ready');
  const hangPingExe = join(root, 'hang-ping');
  writeFakeWarmRunner(hangReadyExe, 'hang_ready');
  writeFakeWarmRunner(hangPingExe, 'hang_ping');

  const pool = new WarmMobileWorkerPool({
    readyTimeoutMs: 250,
    pingTimeoutMs: 200,
    claimWaitMs: 120,
    defaultScriptPath: join(process.cwd(), 'scripts/mobile/run.py'),
  });
  try {
    // 1. Warmup hang (> readyTimeoutMs) must kill hung PID and record rebuild.
    pool.prewarm({ python: hangReadyExe }, { autoReplenish: true });
    const hungPid = pool.status({ python: hangReadyExe }).pid;
    assert.ok(hungPid);
    await wait(400);
    assert.throws(() => process.kill(hungPid, 0), '卡死的预热进程必须被强制杀掉');
    assert.ok(pool.status({ python: hangReadyExe }).rebuildCount >= 1);

    // 2. Ready standby stops responding to ping -> kill, return explicit fallback reason, then recover on retry.
    pool.prewarm({ python: hangPingExe }, { autoReplenish: false });
    const readyDeadline = Date.now() + 6000;
    while (pool.status({ python: hangPingExe }).state !== 'ready' && Date.now() < readyDeadline) {
      await wait(15);
    }
    assert.equal(pool.status({ python: hangPingExe }).state, 'ready');
    const stuckPid = pool.status({ python: hangPingExe }).pid!;

    const firstClaim = await pool.claim({ python: hangPingExe }, { autoReplenish: false, pingTimeoutMs: 150 });
    assert.equal(firstClaim.usedWarm, false);
    assert.match(firstClaim.fallbackReason ?? '', /心跳超时|回退为干净单次启动/);
    await wait(50);
    assert.throws(() => process.kill(stuckPid, 0), '心跳超时的卡死子进程必须被杀掉');

    // Swap executable to healthy behavior (simulating recovery before user retries) -> retry re-evaluates live health.
    writeFakeWarmRunner(hangPingExe, 'normal');
    pool.prewarm({ python: hangPingExe }, { autoReplenish: false, force: true });
    const recDeadline = Date.now() + 6000;
    while (pool.status({ python: hangPingExe }).state !== 'ready' && Date.now() < recDeadline) {
      await wait(15);
    }
    const retryClaim = await pool.claim({ python: hangPingExe }, { autoReplenish: false });
    assert.equal(retryClaim.usedWarm, true);
    assert.ok(retryClaim.child);
    retryClaim.child!.kill('SIGKILL');
  } finally {
    pool.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('私密表单填写与受限写操作绝不触碰预热池，预热待命进程保持原样未消费', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pa-warm-isolation-'));
  const exe = join(root, 'fake-warm-runner');
  writeFakeWarmRunner(exe, 'normal');
  shutdownMobileWarmPool();
  try {
    const pool = getMobileWarmPool();
    pool.prewarm({ python: exe }, { autoReplenish: false });
    const deadline = Date.now() + 8000;
    while (pool.status({ python: exe }).state !== 'ready' && Date.now() < deadline) {
      await wait(15);
    }
    const standbyPid = pool.status({ python: exe }).pid;
    assert.ok(standbyPid);

    const priv = await runMobile({
      enabled: true,
      device: 'fixture',
      python: exe,
      model: 'fixture-model',
      apiBase: 'https://example.invalid',
      apiKeyEnv: 'NO_KEY',
      maxSteps: 3,
      timeoutSec: 15,
      artifactsDir: root,
      goal: '填写当前表单',
      scenario: 'generic_mobile',
      currentApp: true,
      privateFormOnly: true,
      mode: 'preview',
      warmWorker: true,
    });
    assert.equal(priv.startupMode, 'cold_spawn');
    assert.match(priv.summary, /warm=false/);
    assert.equal(pool.status({ python: exe }).pid, standbyPid, '私密填写绝不能消费预热池进程');
  } finally {
    shutdownMobileWarmPool();
    rmSync(root, { recursive: true, force: true });
  }
});
