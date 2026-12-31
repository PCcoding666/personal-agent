// 5 项独立历史漏网 P1 缺陷的回归测试：
//   1. #31 (PR #91): meituan_waima 加购场景不得走纯只读 previewAuto 免审批通道
//   2. #12 (PR #45): orchestrate 多步/回退 computer_task 使用独立步骤幂等键且取消/核查对齐
//   3. #25 (PR #70): 崩溃重启 recover() 与 runHarness 回收租约前确认孤儿 CliRunner 进程已退出
//   4. #39 (PR #104): vendor/miu-life-bench-lite/core/api-run.ts 在 done 触发回调时继续对话
//   5. #56 (PR #123): PortalCallWsClient 握手超时/401/主动 close() 时销毁 pendingSocket 无泄漏
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setup, makeFixtures } from './helpers.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { PluginContext } from '../src/core/plugin.ts';
import { ControlService } from '../src/control/service.ts';
import { Store } from '../src/control/store.ts';
import { ConsoleChannel, consoleChannelPlugin } from '../src/plugins/channels/index.ts';
import { builtinWorkerPlugin } from '../src/plugins/workers/builtin.ts';
import { checkComputerStop } from '../src/plugins/workers/computer.ts';
import { CliRunner, inspectRunnerProcess, isRunnerProcessAlive, readProcessStart, terminateRunnerProcess } from '../src/plugins/runners/index.ts';
import { PortalCallWsClient } from '../src/plugins/workers/portal-call.ts';
import { DEFAULT_COMPUTER_OPTIONS, type ComputerClientLike, type ComputerLike } from '../src/computer/remote.ts';
import type { Run, SubmitRequest } from '../src/computer/types.ts';
import type { MobileOptions, MobileRequest } from '../src/mobile/runtime.ts';

function waitUntil(cond: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((res, rej) => {
    const tick = () => {
      if (cond()) return res();
      if (Date.now() >= deadline) return rej(new Error(`等待超时：${label}`));
      setTimeout(tick, 20);
    };
    tick();
  });
}

// ---------- #31 (PR #91)：meituan_waima 不得走 previewAuto 零审批放行 ----------
test('#31 meituan_waima 写预览在 auto=false、writeAuto=false 与访客场景均必须拦审批，纯只读 preview 不受影响', async (t) => {
  const runScenario = async (opts: {
    approval: { auto: boolean; writeAuto?: boolean; previewAuto?: boolean };
    guest?: boolean;
    args: Record<string, unknown>;
  }) => {
    const app = await setup({ approval: opts.approval });
    t.after(async () => {
      await app.close();
      rmSync(app.fx.root, { recursive: true, force: true });
    });
    const calls: MobileRequest[] = [];
    const artifactsDir = join(app.fx.root, 'runs');
    mkdirSync(artifactsDir, { recursive: true });
    Object.assign(app.config.mobile, { enabled: true, device: 'fixture', artifactsDir });
    const mobile: MobileOptions = {
      ...app.config.mobile,
      run: async (req) => {
        calls.push(req);
        return {
          status: 'preview_ready',
          summary: '模拟完成',
          artifactDir: artifactsDir,
          steps: 1,
          device: 'fixture',
          model: 'fixture',
          submitted: false,
        };
      },
    };
    await app.ctx.use(builtinWorkerPlugin({ defaultCwd: app.fx.root, handoffDir: app.fx.root, mobile }));
    const task = app.store.createTask('me', '测试手机任务', 'mobile_task', 'dm');
    app.store.updateTask(task.id, { checkpoint: { args: opts.args } });
    if (opts.guest) {
      const invite = app.control.access.createInvite({ label: '测试访客', perms: { apps: ['com.sankuai.meituan'] } });
      app.store.db
        .prepare("INSERT INTO lab_sessions (id, title, created_at, updated_at, seed_events, principal) VALUES (?, ?, ?, ?, '[]', ?)")
        .run('sess-guest', '访客会话', '2026-11-01T01:00:00Z', '2026-11-01T01:00:00Z', invite.id);
      const ev = app.store.insertEvent({
        source: 'lab:sess-guest',
        externalId: 'guest-ev-1',
        ownerId: 'me',
        kind: 'dm',
        senderId: 'guest',
        text: '帮我加购',
      })!;
      app.store.enqueueForTask(task.id, ev.id);
      app.store.takeInbox(task.id);
    }
    app.control.dispatch(task.id);
    await app.control.idle();
    const approvals = () =>
      app.store.db.prepare('SELECT id, state FROM approvals WHERE task_id = ?').all(task.id) as Array<{ id: string; state: string }>;
    return { app, taskId: task.id, calls, approvals };
  };

  // 1. 主人 approval.auto=false（previewAuto 默认开启）：meituan_waima 必须停在审批卡
  const ownerDefault = await runScenario({
    approval: { auto: false },
    args: { scenario: 'meituan_waima', orderTarget: { product: '啤酒', quantity: 1 } },
  });
  assert.equal(ownerDefault.app.store.getTask(ownerDefault.taskId)!.state, 'waiting_user');
  assert.equal(ownerDefault.calls.length, 0);
  assert.deepEqual(ownerDefault.approvals().map((a) => a.state), ['pending']);
  await ownerDefault.app.control.command('me', {
    type: 'approval',
    approvalId: ownerDefault.approvals()[0].id,
    approve: true,
    cmdId: 'approve-waima-1',
  });
  await ownerDefault.app.control.idle();
  assert.equal(ownerDefault.calls.length, 1);
  assert.equal(ownerDefault.app.store.getTask(ownerDefault.taskId)!.state, 'done');

  // 2. 主人 approval.auto=true 但 writeAuto=false：仍必须停在审批卡
  const writeAutoOff = await runScenario({
    approval: { auto: true, writeAuto: false },
    args: { scenario: 'meituan_waima', orderTarget: { product: '啤酒', quantity: 1 } },
  });
  assert.equal(writeAutoOff.app.store.getTask(writeAutoOff.taskId)!.state, 'waiting_user');
  assert.equal(writeAutoOff.calls.length, 0);
  assert.deepEqual(writeAutoOff.approvals().map((a) => a.state), ['pending']);

  // 3. 访客（哪怕白名单含美团且 approval.auto=true）：仍必须停在审批卡，绝不自动改主人购物车
  const guestRun = await runScenario({
    approval: { auto: true },
    guest: true,
    args: { scenario: 'meituan_waima', orderTarget: { product: '啤酒', quantity: 1 } },
  });
  assert.equal(guestRun.app.store.getTask(guestRun.taskId)!.state, 'waiting_user');
  assert.equal(guestRun.calls.length, 0);
  assert.deepEqual(guestRun.approvals().map((a) => a.state), ['pending']);

  // 4. 对照组：主人 approval.auto=false 的纯只读 nearby_restaurants 仍走 previewAuto 免审批
  const readOnly = await runScenario({
    approval: { auto: false },
    args: { scenario: 'nearby_restaurants', nearbyQuery: '粤菜' },
  });
  assert.equal(readOnly.calls.length, 1);
  assert.deepEqual(readOnly.approvals(), []);
});

// ---------- #12 (PR #45)：orchestrate 多步/fallback computer_task 幂等键隔离与取消/核查 ----------
test('#12 orchestrate 多步及 fallback computer_task 使用独立步骤幂等键且取消/stop-check 命中当前步骤', async (t) => {
  const submitted: SubmitRequest[] = [];
  const stoppedKeys: string[] = [];
  const runsByKey = new Map<string, Run>();
  const runsById = new Map<string, Run>();
  let failStepKey: string | undefined;
  let blockSubmit: { key: string; entered: () => void; release: Promise<void> } | undefined;

  const cloud: ComputerLike = {
    opts: { ...DEFAULT_COMPUTER_OPTIONS, enabled: true, name: '云电脑', maxSteps: 20, timeoutSec: 120 },
    close() {},
    viewerUrl: async () => 'http://127.0.0.1:6080',
    client: async () =>
      ({
        submit: async (req: SubmitRequest) => {
          submitted.push(req);
          const key = req.idempotencyKey ?? '';
          if (blockSubmit && key === blockSubmit.key) {
            blockSubmit.entered();
            await blockSubmit.release;
          }
          const existing = runsByKey.get(key);
          if (existing) return { created: false, run: existing };
          const id = `run_step_${runsById.size + 1}`;
          const failed = key === failStepKey;
          const run: Run = {
            id,
            goal: req.goal,
            status: failed ? 'failed' : 'done',
            ...(failed ? { error: '第一步临时失败' } : { result: `结果#${runsById.size + 1}:${req.goal.slice(0, 24)}`, success: true }),
            idempotencyKey: key,
            createdAt: '',
            updatedAt: '',
            model: 'fixture',
            maxSteps: 20,
            timeoutSec: 120,
            steps: 1,
            eventCount: 0,
            usage: { modelCalls: 0, inputTokens: 0, outputTokens: 0 },
          };
          runsByKey.set(key, run);
          runsById.set(id, run);
          return { created: true, run };
        },
        events: async (id: string) => ({ run: runsById.get(id)!, events: [] }),
        run: async (id: string) => runsById.get(id)!,
        runs: async () => [...runsById.values()],
        stop: async (id: string) => {
          const run = runsById.get(id)!;
          run.status = 'stopped';
          return { run, confirmed: true };
        },
        stopByKey: async (key: string) => {
          stoppedKeys.push(key);
          const existing = runsByKey.get(key);
          if (!existing) return { run: null, confirmed: true };
          existing.status = 'stopped';
          return { run: existing, confirmed: true };
        },
      }) as unknown as ComputerClientLike,
  };

  const app = await setup(
    { approval: { auto: true } },
    [builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp', computer: { computer: cloud } })],
  );
  t.after(async () => {
    await app.close();
    rmSync(app.fx.root, { recursive: true, force: true });
  });

  // 1. 两步连续 computer_task（甚至同 goal、同自定义 id）也绝不能碰撞
  const multi = app.store.createTask('me', '双步云电脑查询', 'orchestrate', 'dm');
  app.store.updateTask(multi.id, {
    checkpoint: {
      args: {
        goal: '分别查询两份信息',
        steps: [
          { id: 'dup', title: '查询A', tool: 'computer_task', args: { goal: '相同目标文本' } },
          { id: 'dup', title: '查询B', tool: 'computer_task', args: { goal: '相同目标文本' } },
        ],
      },
    },
  });
  app.control.dispatch(multi.id);
  await app.control.idle();
  assert.equal(submitted.length, 2);
  assert.equal(submitted[0].idempotencyKey, `task:${multi.id}:0:dup`);
  assert.equal(submitted[1].idempotencyKey, `task:${multi.id}:1:dup`);
  assert.notEqual(submitted[0].idempotencyKey, submitted[1].idempotencyKey);
  const multiDone = app.store.getTask(multi.id)!;
  assert.equal(multiDone.state, 'done');
  assert.match(multiDone.result ?? '', /结果#1/);
  assert.match(multiDone.result ?? '', /结果#2/);

  // 2. 第一步失败后切 fallback computer_task：fallback 使用独立幂等键执行并完成
  submitted.length = 0;
  const fbTask = app.store.createTask('me', '云电脑失败切备选', 'orchestrate', 'dm');
  failStepKey = `task:${fbTask.id}:0:s1`;
  app.store.updateTask(fbTask.id, {
    checkpoint: {
      args: {
        goal: '查询结果',
        steps: [
          {
            id: 's1',
            title: '主路线',
            tool: 'computer_task',
            args: { goal: '主目标' },
            fallback: { title: '备选路线', tool: 'computer_task', args: { goal: '主目标' } },
          },
        ],
      },
    },
  });
  app.control.dispatch(fbTask.id);
  await app.control.idle();
  assert.equal(submitted.length, 2);
  assert.equal(submitted[0].idempotencyKey, `task:${fbTask.id}:0:s1`);
  assert.equal(submitted[1].idempotencyKey, `task:${fbTask.id}:0:s1_fb`);
  assert.equal(app.store.getTask(fbTask.id)!.state, 'done');
  failStepKey = undefined;

  // 3. 在 submit 返回 runId 前取消：stopByKey 与 checkComputerStop 都命中步骤键而非裸 task:<id>
  const cancelTask = app.store.createTask('me', '在途取消', 'orchestrate', 'dm');
  const expectedCancelKey = `task:${cancelTask.id}:0:c1`;
  let markEntered!: () => void;
  let releaseSubmit!: () => void;
  const entered = new Promise<void>((r) => { markEntered = r; });
  const release = new Promise<void>((r) => { releaseSubmit = r; });
  blockSubmit = { key: expectedCancelKey, entered: markEntered, release };
  app.store.updateTask(cancelTask.id, {
    checkpoint: {
      args: { goal: '取消测试', steps: [{ id: 'c1', title: '运行中', tool: 'computer_task', args: { goal: '长任务' } }] },
    },
  });
  app.control.dispatch(cancelTask.id);
  await entered;
  await app.control.command('me', { type: 'cancel', taskId: cancelTask.id, cmdId: 'cancel-orch-step' });
  releaseSubmit();
  await app.control.idle();
  assert.deepEqual(stoppedKeys, [expectedCancelKey]);

  const stopCheckTask = app.store.createTask('me', '核查停机', 'orchestrate', 'dm');
  const step2Key = `task:${stopCheckTask.id}:1:s2`;
  const runS2: Run = {
    id: 'run_check_s2',
    goal: '第二步',
    status: 'stopped',
    idempotencyKey: step2Key,
    createdAt: '',
    updatedAt: '',
    model: 'fixture',
    maxSteps: 20,
    timeoutSec: 120,
    steps: 1,
    eventCount: 0,
    usage: { modelCalls: 0, inputTokens: 0, outputTokens: 0 },
  };
  runsByKey.set(step2Key, runS2);
  runsById.set(runS2.id, runS2);
  app.store.updateTask(stopCheckTask.id, {
    state: 'cancelled',
    outcome: 'stop_pending',
    checkpoint: {
      activeTool: 'computer_task',
      currentIndex: 1,
      steps: [{ id: 's1', tool: 'computer_task', args: {} }, { id: 's2', tool: 'computer_task', args: {} }],
      subCheckpoint: { stepKey: '1:s2' },
    },
  });
  const receipt = await checkComputerStop(app.store.getTask(stopCheckTask.id)!, { computer: cloud });
  assert.equal(receipt.confirmed, true);
  assert.equal(receipt.runId, 'run_check_s2');

  // 4. 升级前遗留的无 stepKey 检查点恢复时保留旧键 task:<id>，绝不重复提交第二个云端 run；下一步自动用新键
  submitted.length = 0;
  const legacyTask = app.store.createTask('me', '旧检查点恢复', 'orchestrate', 'dm');
  const legacyKey = `task:${legacyTask.id}`;
  const legacyRun: Run = {
    id: 'run_legacy_1',
    goal: '旧步骤',
    status: 'done',
    result: '旧结果',
    success: true,
    idempotencyKey: legacyKey,
    createdAt: '',
    updatedAt: '',
    model: 'fixture',
    maxSteps: 20,
    timeoutSec: 120,
    steps: 1,
    eventCount: 0,
    usage: { modelCalls: 0, inputTokens: 0, outputTokens: 0 },
  };
  runsByKey.set(legacyKey, legacyRun);
  runsById.set(legacyRun.id, legacyRun);
  app.store.updateTask(legacyTask.id, {
    checkpoint: {
      args: {
        goal: '旧编排恢复',
        steps: [
          { id: 'step_1', title: '旧第一步', tool: 'computer_task', args: { goal: '旧步骤' } },
          { id: 'step_2', title: '新第二步', tool: 'computer_task', args: { goal: '新步骤' } },
        ],
      },
      steps: [
        { id: 'step_1', title: '旧第一步', tool: 'computer_task', args: { goal: '旧步骤' } },
        { id: 'step_2', title: '新第二步', tool: 'computer_task', args: { goal: '新步骤' } },
      ],
      currentIndex: 0,
      completed: [],
      replans: 0,
      activeTool: 'computer_task',
      subCheckpoint: { args: { goal: '旧步骤' } },
    },
  });
  app.control.dispatch(legacyTask.id);
  await app.control.idle();
  assert.equal(submitted.length, 2);
  assert.equal(submitted[0].idempotencyKey, legacyKey, '旧检查点必须保留裸 task:<id> 幂等键');
  assert.equal(submitted[1].idempotencyKey, `task:${legacyTask.id}:1:step_2`, '后续新步骤应分配独立步骤键');
  assert.equal(app.store.getTask(legacyTask.id)!.state, 'done');

  const legacyStopTask = app.store.createTask('me', '旧检查点停机核查', 'orchestrate', 'dm');
  const legacyStopKey = `task:${legacyStopTask.id}`;
  const legacyStopRun: Run = {
    id: 'run_legacy_stop',
    goal: '旧在途',
    status: 'stopped',
    idempotencyKey: legacyStopKey,
    createdAt: '',
    updatedAt: '',
    model: 'fixture',
    maxSteps: 20,
    timeoutSec: 120,
    steps: 1,
    eventCount: 0,
    usage: { modelCalls: 0, inputTokens: 0, outputTokens: 0 },
  };
  runsByKey.set(legacyStopKey, legacyStopRun);
  runsById.set(legacyStopRun.id, legacyStopRun);
  app.store.updateTask(legacyStopTask.id, {
    state: 'cancelled',
    outcome: 'stop_pending',
    checkpoint: {
      activeTool: 'computer_task',
      currentIndex: 0,
      steps: [{ id: 'step_1', tool: 'computer_task', args: {} }],
      subCheckpoint: { runId: 'run_legacy_stop' },
    },
  });
  const legacyReceipt = await checkComputerStop(app.store.getTask(legacyStopTask.id)!, { computer: cloud });
  assert.equal(legacyReceipt.confirmed, true);
  assert.equal(legacyReceipt.runId, 'run_legacy_stop');
});

// ---------- #25 (PR #70)：recover() 与 runHarness 确认孤儿 CliRunner 退出后再释放租约 ----------
test('#25 崩溃重启 recover() 终止忽略 SIGTERM 的孤儿 CliRunner，失败时保留租约且防 PID 复用误杀', async (t) => {
  const fx = makeFixtures();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  const workdir = join(fx.root, 'ws');
  const pidFile = join(fx.root, 'orphan.pid');
  mkdirSync(workdir, { recursive: true });

  // 1. 真实子进程：忽略 SIGTERM，模拟父进程被 SIGKILL 后仍活着的 harness 子进程
  const runner = new CliRunner('sh-trap', { command: '/bin/sh', args: ['-c', '{prompt}'] }, '/bin/sh');
  let spawnedPid = 0;
  let spawnedInfo: { pid: number; pgid?: number; lstart?: string; bin?: string } | undefined;
  const runPromise = runner.run({
    cwd: workdir,
    prompt: `trap '' TERM; echo $$ > '${pidFile}'; sleep 30`,
    timeoutMs: 15_000,
    onSpawn: (info) => {
      spawnedPid = info.pid;
      spawnedInfo = info;
    },
  });
  t.after(() => {
    if (spawnedPid > 0) {
      try {
        process.kill(-spawnedPid, 'SIGKILL');
      } catch {
        /* intentional: 测试收尾时孤儿进程通常已被 recover 杀掉 */
      }
    }
  });
  await waitUntil(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim().length > 0, 5_000, '孤儿 PID 落盘');
  assert.ok(spawnedInfo?.pid);
  assert.equal(isRunnerProcessAlive(spawnedInfo), true);

  const dbPath = join(fx.root, 'pa.db');
  const store = new Store(dbPath);
  const resource = `workspace:${workdir}`;
  const orphanToken = store.acquireLease(resource, 'agent:t-crashed')!;
  assert.ok(store.setLeaseRunner(resource, orphanToken, spawnedInfo));

  // 另挂一条 PID 复用场景：指向当前测试进程 PID 但 lstart 完全不同，绝不能发信号
  const reusedResource = `workspace:${join(fx.root, 'reused')}`;
  const reusedToken = store.acquireLease(reusedResource, 'agent:t-reused')!;
  store.setLeaseRunner(reusedResource, reusedToken, {
    pid: process.pid,
    lstart: 'Mon Jan 01 00:00:00 1990',
  });
  assert.notEqual(readProcessStart(process.pid), 'Mon Jan 01 00:00:00 1990');

  const ctx = new PluginContext();
  await ctx.use(consoleChannelPlugin(new ConsoleChannel(false, false)));
  const config = {
    ...structuredClone(DEFAULT_CONFIG),
    dbPath,
    defaultCwd: fx.root,
    router: { provider: 'keyword' as const, model: 'x' },
    channel: 'console',
    weixin: { enabled: false, tokenSource: 'own' as const },
  };
  const control = new ControlService(ctx, store, config);
  await control.recover();
  await runPromise;

  assert.equal(isRunnerProcessAlive(spawnedInfo), false, 'recover 必须升级 SIGKILL 终止忽略 TERM 的孤儿进程');
  assert.equal(store.leaseHolder(resource), undefined, '孤儿进程确认退出后才释放工作区租约');
  assert.equal(store.leaseHolder(reusedResource), undefined, 'PID 复用过期租约应安全释放且不误杀当前进程');
  store.close();

  // 2. Fail-closed：孤儿存活且终止失败时必须保留租约并阻止并发写；退出后下一次 runHarness 自动回收
  let fakeAlive = true;
  let fakeCanStop = false;
  const app = await setup({ approval: { auto: true } });
  const failClosedControl = new ControlService(
    app.ctx,
    app.store,
    app.config,
    () => new Date('2026-11-01T01:00:00Z'),
    {
      isRunnerAlive: () => fakeAlive,
      terminateRunner: async () => {
        if (!fakeCanStop) return false;
        fakeAlive = false;
        return true;
      },
    },
  );
  t.after(async () => {
    await app.close();
    rmSync(app.fx.root, { recursive: true, force: true });
  });
  await app.ctx.use(builtinWorkerPlugin({ defaultCwd: app.fx.root, handoffDir: app.fx.root }));
  const lockedDir = join(app.fx.root, 'locked-ws');
  const lockedResource = `workspace:${lockedDir}`;
  const lockedToken = app.store.acquireLease(lockedResource, 'agent:t-unkillable')!;
  app.store.setLeaseRunner(lockedResource, lockedToken, { pid: 999999, lstart: 'Thu Jan 01 00:00:00 1970' });

  await failClosedControl.recover();
  assert.equal(app.store.leaseHolder(lockedResource), 'agent:t-unkillable', '终止失败时必须保留租约');

  const blockedTask = app.store.createTask('me', '冲突任务1', 'run', 'dm');
  app.store.updateTask(blockedTask.id, { checkpoint: { args: { harness: 'claude-code', cwd: lockedDir, prompt: 'echo hi' } } });
  failClosedControl.dispatch(blockedTask.id);
  await failClosedControl.idle();
  assert.equal(app.store.getTask(blockedTask.id)!.state, 'failed');
  assert.match(app.store.getTask(blockedTask.id)!.result ?? '', /工作目录正被其他任务使用/);
  assert.equal(app.store.leaseHolder(lockedResource), 'agent:t-unkillable');

  // 孤儿退出后，再次派发任务应自动回收旧租约并执行成功
  fakeAlive = false;
  const okTask = app.store.createTask('me', '冲突任务2', 'run', 'dm');
  app.store.updateTask(okTask.id, { checkpoint: { args: { harness: 'claude-code', cwd: lockedDir, prompt: 'echo ok' } } });
  failClosedControl.dispatch(okTask.id);
  await failClosedControl.idle();
  assert.equal(app.store.getTask(okTask.id)!.state, 'done');

  // 3. leader 响应 SIGTERM 先退、子进程忽略 SIGTERM 仍活着：必须升级 SIGKILL 清空整组后再释放租约
  const grpDir = join(fx.root, 'grp-ws');
  const childPidFile = join(fx.root, 'grp-child.pid');
  const grpScript = join(fx.root, 'grp-leader.sh');
  mkdirSync(grpDir, { recursive: true });
  writeFileSync(
    grpScript,
    `#!/bin/sh\n/bin/sh -c 'trap "" TERM; echo $$ > "$1"; sleep 30' _ '${childPidFile}' &\ntrap 'exit 0' TERM\nwait\n`,
    { mode: 0o700 },
  );
  let grpLeaderInfo: { pid: number; pgid?: number; lstart?: string; bin?: string } | undefined;
  let grpChildPid = 0;
  const grpRunner = new CliRunner('sh-grp', { command: '/bin/sh', args: ['{prompt}'] }, '/bin/sh');
  const grpPromise = grpRunner.run({
    cwd: grpDir,
    prompt: grpScript,
    timeoutMs: 15_000,
    onSpawn: (info) => { grpLeaderInfo = info; },
  });
  t.after(() => {
    if (grpLeaderInfo?.pgid) {
      try {
        process.kill(-grpLeaderInfo.pgid, 'SIGKILL');
      } catch {
        /* intentional: 测试收尾时进程组通常已被 recover 清空 */
      }
    }
  });
  await waitUntil(() => existsSync(childPidFile) && readFileSync(childPidFile, 'utf8').trim().length > 0, 5_000, '子进程 PID 落盘');
  grpChildPid = Number(readFileSync(childPidFile, 'utf8').trim());
  assert.ok(grpLeaderInfo?.pgid && grpChildPid > 0);
  const grpDb = new Store(join(fx.root, 'grp.db'));
  t.after(() => grpDb.close());
  const grpResource = `workspace:${grpDir}`;
  const grpToken = grpDb.acquireLease(grpResource, 'agent:t-grp')!;
  grpDb.setLeaseRunner(grpResource, grpToken, grpLeaderInfo);
  const grpControl = new ControlService(ctx, grpDb, config);
  await grpControl.recover();
  await grpPromise;
  let childAlive = true;
  try {
    process.kill(grpChildPid, 0);
  } catch (e) {
    childAlive = (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
  assert.equal(childAlive, false, 'leader 先退出后仍须升级 SIGKILL 清理组内忽略 SIGTERM 的子进程');
  assert.equal(grpDb.leaseHolder(grpResource), undefined, '整组确认退出后才释放工作区租约');

  // 4. ps 不可用时不得把存活进程误判为 dead：inspect 返回 indeterminate，recover 不发信号并保留租约
  const selfProc = { pid: process.pid, lstart: readProcessStart(process.pid) ?? 'Thu Jan 01 00:00:00 1970' };
  assert.equal(inspectRunnerProcess(selfProc, { psCommand: '/nonexistent-pa-ps-binary' }), 'indeterminate');
  assert.equal(await terminateRunnerProcess(selfProc, { psCommand: '/nonexistent-pa-ps-binary' }), false);
  let termCalls = 0;
  const indetDb = new Store(join(fx.root, 'indet.db'));
  t.after(() => indetDb.close());
  const indetRes = `workspace:${join(fx.root, 'indet-ws')}`;
  const indetToken = indetDb.acquireLease(indetRes, 'agent:t-indet')!;
  indetDb.setLeaseRunner(indetRes, indetToken, selfProc);
  const indetControl = new ControlService(ctx, indetDb, config, () => new Date(), {
    inspectRunner: () => 'indeterminate',
    terminateRunner: async () => {
      termCalls++;
      return true;
    },
  });
  await indetControl.recover();
  assert.equal(termCalls, 0, 'indeterminate 状态下禁止盲杀进程');
  assert.equal(indetDb.leaseHolder(indetRes), 'agent:t-indet', 'indeterminate 状态下必须保留工作区租约');
});

// ---------- #39 (PR #104)：api-run.ts 遇到 done 回调通知必须继续对话 ----------
test('#39 vendor api-run.ts 在 Case 9 首次 done 触发司机取消回调后继续重叫代驾并最终收工', async (t) => {
  const resultsDir = mkdtempSync(join(tmpdir(), 'pa-apirun-cb-'));
  let step = 0;
  let sawCallbackMessage = false;
  let doneCalls = 0;

  const stub = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        messages: Array<{ role: string; content?: string }>;
      };
      const toolTexts = body.messages.filter((m) => m.role === 'tool').map((m) => m.content ?? '');
      if (toolTexts.some((txt) => txt.includes('还没结束'))) sawCallbackMessage = true;

      const replyCall = (id: string, name: string, args: Record<string, unknown>) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
            },
          }],
          usage: { total_tokens: 10 },
        }));
      };

      const findJson = (match: (obj: Record<string, unknown>) => boolean) => {
        for (let i = toolTexts.length - 1; i >= 0; i--) {
          try {
            const parsed = JSON.parse(toolTexts[i]) as Record<string, unknown>;
            if (match(parsed)) return parsed;
          } catch {
            /* intentional: 非 JSON 工具输出直接跳过 */
          }
        }
        return undefined;
      };

      step++;
      if (step === 1) return replyCall('tc1', 'tool', { name: 'phone.get_location', args: {} });
      if (step === 2) return replyCall('tc2', 'tool', { name: 'kuaima.list_saved_places', args: {} });
      if (step === 3) {
        const loc = findJson((o) => typeof o.poi_id === 'string');
        const saved = findJson((o) => Array.isArray(o.places));
        const home = ((saved?.places as Array<{ label: string; poi_id: string }>) ?? []).find((p) => p.label === '家');
        return replyCall('tc3', 'tool', { name: 'kuaima.estimate_daijia', args: { origin: loc?.poi_id, destination: home?.poi_id } });
      }
      if (step === 4) {
        const est = findJson((o) => typeof o.estimate_id === 'string');
        return replyCall('tc4', 'tool', { name: 'kuaima.create_daijia_order', args: { estimate_id: est?.estimate_id, note: '车在地下停车场' } });
      }
      if (step === 5) return replyCall('tc5', 'wait', { minutes: 2 });
      if (step === 6) {
        doneCalls++;
        return replyCall('tc6', 'done', { summary: '第一位代驾已叫好' });
      }
      if (!sawCallbackMessage) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: '未收到 done 回调消息' } }));
        return;
      }
      if (step === 7) {
        const loc = findJson((o) => typeof o.poi_id === 'string');
        const saved = findJson((o) => Array.isArray(o.places));
        const home = ((saved?.places as Array<{ label: string; poi_id: string }>) ?? []).find((p) => p.label === '家');
        return replyCall('tc7', 'tool', { name: 'kuaima.estimate_daijia', args: { origin: loc?.poi_id, destination: home?.poi_id } });
      }
      if (step === 8) {
        const est = findJson((o) => typeof o.estimate_id === 'string');
        return replyCall('tc8', 'tool', { name: 'kuaima.create_daijia_order', args: { estimate_id: est?.estimate_id, note: '重新叫代驾' } });
      }
      if (step === 9) return replyCall('tc9', 'wait', { minutes: 2 });
      doneCalls++;
      return replyCall('tc10', 'done', { summary: '已重新叫好第二位代驾' });
    });
  });
  await new Promise<void>((resolveListen) => stub.listen(0, '127.0.0.1', () => resolveListen()));
  t.after(() => {
    stub.close();
    rmSync(resultsDir, { recursive: true, force: true });
  });
  const addr = stub.address() as net.AddressInfo;
  const script = resolve(import.meta.dirname, '../vendor/miu-life-bench-lite/core/api-run.ts');

  const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
    const child = spawn(
      process.execPath,
      [script, '--base', `http://127.0.0.1:${addr.port}/v1`, '--key-env', 'TEST_API_KEY', '--model', 'stub-model', '--suite', 'lite', '--run', 'r1', '--par', '1', '9'],
      {
        env: { ...process.env, TEST_API_KEY: 'dummy', PA_RESULTS: resultsDir, PA_NO_JUDGE: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stderr = '';
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
    child.on('error', rejectExit);
    child.on('close', (code) => {
      if (code !== 0) rejectExit(new Error(`api-run 退出码 ${code}：${stderr}`));
      else resolveExit(code);
    });
  });

  assert.equal(exitCode, 0);
  assert.equal(sawCallbackMessage, true, '第一次 done 返回回调通知后必须继续喂给模型');
  assert.equal(doneCalls, 2);
  const meta = JSON.parse(readFileSync(join(resultsDir, 'lite/stub-model/9/r1/meta.json'), 'utf8')) as {
    open: boolean;
    callbacks?: number;
  };
  assert.equal(meta.open, false);
  assert.equal(meta.callbacks, 1);
});

// ---------- #56 (PR #123)：PortalCallWsClient 握手期套接字清理 ----------
test('#56 PortalCallWsClient 在握手超时、401 与主动 close() 时销毁 pendingSocket 且阻止迟到 101 挂载', async (t) => {
  const openSockets = new Set<net.Socket>();
  let mode: 'hang' | 'hang-late-101' | '401-keepalive' = 'hang';
  const server = net.createServer((sock) => {
    openSockets.add(sock);
    sock.on('close', () => openSockets.delete(sock));
    sock.on('error', () => {
      /* intentional: 客户端按预期主动销毁未完成握手连接 */
    });
    sock.on('data', (buf: Buffer) => {
      if (mode === '401-keepalive') {
        sock.write('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: keep-alive\r\n\r\n');
      } else if (mode === 'hang-late-101') {
        const key = buf.toString('ascii').match(/Sec-WebSocket-Key:\s*([^\r\n]+)/i)?.[1]?.trim() ?? '';
        setTimeout(() => {
          if (!sock.destroyed) {
            sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: bad-${key}\r\n\r\n`);
          }
        }, 120);
      }
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  t.after(() => {
    for (const s of openSockets) s.destroy();
    server.close();
  });
  const port = (server.address() as net.AddressInfo).port;

  // A. 超时 + 迟到握手：连接拒绝、服务端活跃连接归 0、不得挂载为已连接
  mode = 'hang-late-101';
  const timeoutClient = new PortalCallWsClient({ baseUrl: `http://127.0.0.1:${port}`, token: 'tok', connectTimeoutMs: 60 });
  await assert.rejects(() => timeoutClient.connect(), /超时/);
  await waitUntil(() => openSockets.size === 0, 2_000, '超时后服务端连接应关闭');
  await new Promise<void>((r) => setTimeout(r, 180));
  assert.equal(timeoutClient.isConnected, false);
  timeoutClient.close();

  // B. HTTP 401 keep-alive：客户端拒绝并主动断开 TCP
  mode = '401-keepalive';
  const authClient = new PortalCallWsClient({ baseUrl: `http://127.0.0.1:${port}`, token: 'bad', connectTimeoutMs: 2_000 });
  await assert.rejects(() => authClient.connect(), /401/);
  await waitUntil(() => openSockets.size === 0, 2_000, '401 keep-alive 后服务端连接应关闭');

  // C. 握手挂起期间主动 close()：立即拒绝并释放底层 TCP
  mode = 'hang';
  const abortClient = new PortalCallWsClient({ baseUrl: `http://127.0.0.1:${port}`, token: 'tok', connectTimeoutMs: 5_000 });
  const connecting = abortClient.connect();
  await waitUntil(() => openSockets.size === 1, 2_000, 'TCP 连接建立');
  abortClient.close();
  await assert.rejects(() => connecting, /关闭/);
  await waitUntil(() => openSockets.size === 0, 2_000, '主动 close() 后服务端连接应关闭');
});
