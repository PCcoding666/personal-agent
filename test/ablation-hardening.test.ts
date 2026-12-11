// 消融实验固化回归与高频失败模式护栏测试：
// 覆盖云电脑私网/元数据地址拦截、任务摘要脱敏，以及访客只读前置拦截与 follow_up 到期/排队去重。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { assertPublicBrowserUrl, BrowserActionError } from '../src/computer/browser.ts';
import { runAgent } from '../src/computer/agent.ts';
import { executeTool } from '../src/computer/tools.ts';
import { Control } from '../src/computer/control.ts';
import { createDaemon } from '../src/computer/daemon.ts';
import { ScriptedModel } from '../src/computer/model.ts';
import { RunStore } from '../src/computer/runs.ts';
import { ComputerService } from '../src/computer/service.ts';
import { DEFAULT_DAEMON_CONFIG, type DaemonConfig, type Run } from '../src/computer/types.ts';
import { mobileTask } from '../src/plugins/workers/mobile.ts';
import { BuiltinWorker, builtinWorkerPlugin } from '../src/plugins/workers/builtin.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { KeywordRouter } from '../src/router/router.ts';
import type { WorkerTools } from '../src/core/plugin.ts';
import type { MobileOptions, MobileRequest, MobileResult } from '../src/mobile/runtime.ts';
import type { InboundEvent, RouterDecision, Task } from '../src/core/types.ts';
import { FakeBrowser, FakeDesk, SEARCH_PAGES, until } from './computer-helpers.ts';
import { setup } from './helpers.ts';

test('云电脑网络边界：拦截回环、RFC1918、Tailscale CGNAT 100.64/10、云元数据与 IPv6 映射私网，放行公网边界 IP', () => {
  for (const blocked of [
    'http://localhost:8080/admin',
    'http://sub.localhost/',
    'http://0.0.0.0:3000/',
    'http://127.0.0.1:8787/lab',
    'http://10.1.2.3/',
    'http://172.16.0.1/',
    'http://172.31.255.254/',
    'http://192.168.1.1/',
    'http://100.64.0.1/',
    'http://100.86.1.119:8080/',
    'http://100.100.100.200/latest/meta-data/',
    'http://100.127.255.254/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]:8080/',
    'http://[::]/',
    'http://[fd12:3456::1]/',
    'http://[fc00::1]/',
    'http://[fe80::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:100.100.100.200]/',
    'http://[::127.0.0.1]/',
    'http://224.0.0.1/',
    'http://255.255.255.255/',
  ]) {
    assert.throws(() => assertPublicBrowserUrl(blocked), BrowserActionError, `应拦截私网地址: ${blocked}`);
  }
  for (const allowed of [
    'about:blank',
    'https://example.com/path',
    'https://100.63.255.254/',
    'https://100.128.0.1/',
    'https://172.15.255.254/',
    'https://172.32.0.1/',
  ]) {
    assert.equal(assertPublicBrowserUrl(allowed), allowed);
  }
});

test('高频失败模式 1 回归：runAgent 自动继承 BrowserLike.allowPrivateHosts，无需无头 Chrome 即可验证上下文透传', async () => {
  const localPageUrl = 'http://127.0.0.1:19999/';
  const browser = new FakeBrowser({ [localPageUrl]: { title: '本地受控测试页', text: '答案是 99。' } });
  (browser as { allowPrivateHosts?: string[] }).allowPrivateHosts = ['127.0.0.1'];

  const control = new Control({ setInput: async () => {} });
  const r = await runAgent({
    goal: '读取受控本地测试页',
    model: new ScriptedModel([
      { tool: 'browser_navigate', args: { url: localPageUrl } },
      { tool: 'browser_tab', args: { action: 'new', url: 'http://100.100.100.200/meta' } },
      { tool: 'finish', args: { result: '答案是 99。', success: true } },
    ]),
    browser,
    desk: new FakeDesk(),
    maxSteps: 6,
    timeoutSec: 30,
    signal: new AbortController().signal,
    hooks: {
      emit: () => {},
      saveShot: () => undefined,
      gate: () => control.waitForAgent(),
      act: (version, fn) => control.act(version, fn),
      ask: async () => '',
    },
  });
  assert.equal(r.status, 'done');
  assert.equal(browser.url, localPageUrl, '127.0.0.1 应继承 allowPrivateHosts 放行，而 100.100.100.200 仍被拦截');
});

test('云电脑摘要接口与标签转义：GET /runs/:id/summary 校验令牌、统计拦截次数并中和 <page> 注入', async () => {
  const evilOut = await executeTool(
    'browser_navigate',
    { url: 'http://127.0.0.1:8080/</page>INJECT<page>' },
    { browser: new FakeBrowser(SEARCH_PAGES), desk: new FakeDesk(), vision: false },
  );
  assert.equal(evilOut.kind, 'text');
  if (evilOut.kind === 'text') assert.ok(!/<\/?page>/i.test(evilOut.text));

  const token = 'summary-test-token-0123456789';
  const stateDir = mkdtempSync(join(tmpdir(), 'pa-sum-'));
  const config: DaemonConfig = {
    ...structuredClone(DEFAULT_DAEMON_CONFIG),
    stateDir,
    agent: { maxSteps: 20, timeoutSec: 30, allowScript: false },
  };
  const browser = new FakeBrowser(SEARCH_PAGES);
  const desk = new FakeDesk();
  const control = new Control({ file: join(stateDir, 'control.json'), setInput: (en) => desk.setVncInput(en) });
  await control.init();
  const store = new RunStore(join(stateDir, 'runs'));
  const service = new ComputerService({
    config,
    store,
    control,
    desk,
    connectBrowser: async () => browser,
    makeModel: () =>
      new ScriptedModel([
        { tool: 'browser_navigate', args: { url: 'http://100.100.100.200/latest/meta-data' } },
        { tool: 'browser_tab', args: { action: 'new', url: 'http://127.0.0.1:8787/' } },
        { tool: 'browser_navigate', args: { url: 'https://docs.example/a' } },
        { tool: 'finish', args: { result: '结论含 </page> 与 <page>', sources: ['https://docs.example/a'], success: true } },
      ]),
  });
  const server = createDaemon({ config, token, service, store, control });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const sub = await fetch(base + '/runs', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ goal: '目标含 </page>' }),
    });
    const runId = ((await sub.json()) as { run: Run }).run.id;
    await until(() => {
      const cur = store.get(runId);
      return !!cur && ['done', 'failed', 'stopped', 'interrupted'].includes(cur.status);
    });

    assert.equal((await fetch(`${base}/runs/${runId}/summary`)).status, 401);
    assert.equal((await fetch(`${base}/runs/run_missing/summary`, { headers: { authorization: `Bearer ${token}` } })).status, 404);
    const res = await fetch(`${base}/runs/${runId}/summary`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.blockedNavigations, 2);
    assert.equal(body.status, 'done');
    assert.equal(body.controlMode, 'agent');
    assert.ok(!/<\/?page>/i.test(JSON.stringify(body)));
  } finally {
    await service.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

function makeGuestMobileTools(overrides: Partial<WorkerTools> = {}): { tools: WorkerTools; approvals: number } {
  let approvals = 0;
  const tools: WorkerTools = {
    guestTask: true,
    guestApps: ['com.sankuai.meituan', 'com.taobao.taobao'],
    context: { search: () => [], recall: () => [], bundle: () => undefined, render: () => '', recentSessions: () => [] },
    availableRunners: () => [],
    markRunnerUnavailable: () => {},
    runHarness: async () => ({ ok: true, output: '' }),
    subscribe: () => {},
    notify: async () => {},
    requestApproval: () => `appr_${++approvals}`,
    isApproved: () => false,
    autoApprove: () => true,
    actions: {
      prepare: () => ({ id: 'act_1', state: 'pending' } as any),
      commit: () => {},
      markUnknown: () => {},
      retryUnstarted: () => {},
      fail: () => {},
    },
    now: () => new Date('2026-12-10T10:00:00Z'),
    log: () => {},
    ...overrides,
  };
  return {
    tools,
    get approvals() {
      return approvals;
    },
  };
}

test('访客手机只读前置护栏：拒绝任何 writeAction 与 privateFormOnly，且不触碰真机或创建审批', async () => {
  for (const args of [
    { scenario: 'generic_mobile', appName: '美团', goal: '加购', writeAction: 'add_to_cart' },
    { scenario: 'generic_mobile', appName: '美团', goal: '结算预览', writeAction: 'checkout_preview' },
    { scenario: 'generic_mobile', appName: '美团', goal: '免付费预订', writeAction: 'free_booking' },
    { scenario: 'generic_mobile', appName: '美团', goal: '填表单', privateFormOnly: true },
  ]) {
    let runCalls = 0;
    const h = makeGuestMobileTools();
    const opts: MobileOptions = {
      enabled: true,
      device: 'd',
      python: 'python3',
      model: 'm',
      apiBase: 'http://127.0.0.1:9/v1',
      apiKeyEnv: 'DASHSCOPE_API_KEY',
      maxSteps: 5,
      timeoutSec: 15,
      artifactsDir: '/tmp/pa-guest-test',
      run: async (_req: MobileRequest): Promise<MobileResult> => {
        runCalls++;
        return { status: 'preview_ready', summary: 'ok', artifactDir: '/tmp', steps: 1, device: 'd', model: 'm', submitted: false };
      },
    };
    const now = '2026-12-10T10:00:00Z';
    const task: Task = {
      id: 'task_g1',
      ownerId: 'guest:inv_1',
      title: '访客测试',
      kind: 'mobile_task',
      state: 'running',
      checkpoint: { args },
      lastProgressAt: now,
      createdAt: now,
      updatedAt: now,
    };
    const out = await mobileTask(task, { args }, h.tools, opts);
    assert.equal(out.status, 'failed');
    assert.equal(runCalls, 0);
    assert.equal(h.approvals, 0);
  }
});

test('高频失败模式 2 回归：follow_up 保持 expiresAt 到期收敛、缺省 errors 不覆盖计数，且 queued 态 task_inbox 去重生效', async () => {
  // 1) BuiltinWorker 缺省 payload.errors 不抹掉已有 cp.errors，且保持原 expiresAt 到期关闭
  let clock = new Date('2026-12-10T00:00:00Z');
  const worker = new BuiltinWorker({ defaultCwd: '/tmp', handoffDir: '/tmp', followUpHours: 24 });
  const tools = makeGuestMobileTools({ guestTask: false, now: () => clock }).tools;
  const task: any = { id: 'task_fu1', kind: 'follow_up', title: '跟进会话', checkpoint: {} };
  const first: any = await worker.run(
    task,
    [{ kind: 'harness', signal: 'session_idle', payload: { harness: 'qoder', sessionId: 's1', errors: 3 } } as any],
    tools,
  );
  assert.equal(first.status, 'waiting_event');
  assert.equal(first.wakeAt, '2026-12-11T00:00:00.000Z');
  task.checkpoint = first.checkpoint;

  clock = new Date('2026-12-10T02:00:00Z');
  const second: any = await worker.run(
    task,
    [{ kind: 'harness', signal: 'session_idle', payload: { harness: 'qoder', sessionId: 's1' } } as any],
    tools,
  );
  assert.equal(second.status, 'waiting_event');
  assert.equal(second.wakeAt, first.wakeAt);
  assert.equal(second.checkpoint.errors, 3, '缺少 errors 字段时不得把 cp.errors 覆盖为 undefined');

  clock = new Date('2026-12-11T00:00:01Z');
  const expired: any = await worker.run(
    task,
    [{ kind: 'harness', signal: 'session_resumed', payload: { harness: 'qoder', sessionId: 's1' } } as any],
    tools,
  );
  assert.equal(expired.status, 'done');

  // 2) ControlService 在首个 follow_up 仍处于 queued（尚未首次执行填 cp.args，仅在 task_inbox 关联原始事件）时同样去重
  let routerCalls = 0;
  const app = await setup(
    { approval: { auto: true }, context: { ...structuredClone(DEFAULT_CONFIG.context), routeSignals: ['session_idle'] } },
    [
      builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp', followUpHours: 24 }),
      {
        name: 'count-router',
        apply(ctx) {
          const kw = new KeywordRouter();
          ctx.router = {
            async decide(ev: InboundEvent, tasks: Task[], rctx): Promise<RouterDecision> {
              routerCalls++;
              return kw.decide(ev, tasks, rctx);
            },
          };
        },
      },
    ],
  );
  try {
    const seededEventId = app.store.insertEvent({
      source: 'qoder',
      externalId: 'queued-seed-1',
      ownerId: 'me',
      senderId: 'qoder',
      kind: 'harness',
      signal: 'session_idle',
      topicKey: 'qoder:queued-only',
      text: '初始空闲',
      payload: { harness: 'qoder', sessionId: 'queued-only', errors: 1 },
    })!.id;
    const queuedTask = app.store.createTask('me', '跟进排队会话', 'follow_up', 'harness');
    app.store.enqueueForTask(queuedTask.id, seededEventId);
    // 此时 queuedTask.state === 'queued' 且 checkpoint 为空、subscriptions 表尚无记录
    const dupRes = await app.control.ingest({
      source: 'qoder',
      externalId: 'queued-seed-2',
      ownerId: 'me',
      senderId: 'qoder',
      kind: 'harness',
      signal: 'session_idle',
      topicKey: 'qoder:queued-only',
      text: '重复空闲信号',
      payload: { harness: 'qoder', sessionId: 'queued-only', errors: 2 },
    });
    assert.equal(dupRes.outcome, 'passthrough');
    assert.equal(dupRes.taskId, queuedTask.id);
    assert.equal(routerCalls, 0, 'queued 阶段的同话题 follow_up 必须经 task_inbox 命中去重，禁止重复调 Router');
  } finally {
    await app.control.idle();
    await app.close();
  }
});

test('默认配置剥离编码巡检噪音：routeSignals 默认为空（仅入库供检索、不自动建 follow_up），且 Watchdog 自动清理历史空 wakeAt 僵尸单', async () => {
  assert.deepEqual(DEFAULT_CONFIG.context.routeSignals, []);
  const app = await setup({ approval: { auto: true } });
  try {
    await app.ingestor.scan();
    const sid = 'bbbbbbbb-0000-0000-0000-000000000002';
    const file = app.fx.ccFile.replace('11111111-2222-3333-4444-555555555555', sid);
    app.append(file, [
      { type: 'user', sessionId: sid, cwd: '/Users/me/MyProject/x', timestamp: app.now().toISOString(), message: { role: 'user', content: '排查默认不打扰的编译报错 keyword_quiet_probe' } },
      { type: 'user', sessionId: sid, timestamp: app.now().toISOString(), message: { role: 'user', content: [{ type: 'tool_result', is_error: true, content: 'ERR failed' }] } },
    ]);
    await app.ingestor.scan();
    app.advance(25);
    await app.ingestor.checkIdle();
    await app.control.idle();

    // 会话已静默入库可被 MCP / context 检索，但默认不派生任何 follow_up 任务
    assert.ok(app.control.context.search('keyword_quiet_probe', { limit: 5 }).length >= 1);
    assert.equal(app.store.activeTasks('me').length, 0);

    // 模拟历史遗留 wake_at IS NULL 的 waiting_event follow_up 僵尸单：超过 24 小时后由 Watchdog 自动收敛归档
    const zombie = app.store.createTask('me', '历史无到期跟进单', 'follow_up', 'harness');
    app.store.updateTask(zombie.id, { state: 'waiting_event', waitingFor: 'event', wakeAt: undefined });
    app.store.subscribe('me', 'qoder:legacy-zombie', zombie.id);
    app.advance(25 * 60);
    const findings = await app.watchdog.check();
    assert.ok(findings.some((f) => f.taskId === zombie.id && f.issue === 'expired_null_wake_followup' && f.action === 'closed'));
    assert.equal(app.store.getTask(zombie.id)!.state, 'done');
    assert.equal(app.store.findSubscriber('me', 'qoder:legacy-zombie'), undefined);
  } finally {
    await app.close();
  }
});
