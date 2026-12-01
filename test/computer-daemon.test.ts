import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, type AddressInfo } from 'node:net';
import { Control } from '../src/computer/control.ts';
import { createDaemon } from '../src/computer/daemon.ts';
import { ScriptedModel, type AgentModel } from '../src/computer/model.ts';
import { RunStore } from '../src/computer/runs.ts';
import { ComputerService } from '../src/computer/service.ts';
import { DEFAULT_DAEMON_CONFIG, type DaemonConfig, type Run, type RunEvent, type ScriptStep } from '../src/computer/types.ts';
import { FakeBrowser, FakeDesk, SEARCH_PAGES, until } from './computer-helpers.ts';

const TOKEN = 'test-token-0123456789abcdef';
const HAPPY: ScriptStep[] = [
  { tool: 'browser_navigate', args: { url: 'https://search.example/' } },
  { tool: 'browser_input', args: { index: { $find: '输入关键词' }, text: 'x', press_enter: true } },
  { tool: 'browser_click', args: { index: { $find: '示例文档' } } },
  { tool: 'finish', args: { result: '答案是 42。', sources: ['https://docs.example/a'], success: true } },
];

async function start(opts: { stateDir?: string; script?: ScriptStep[]; makeModel?: (script?: ScriptStep[]) => AgentModel; allowScript?: boolean; askTimeoutSec?: number } = {}) {
  const stateDir = opts.stateDir ?? mkdtempSync(join(tmpdir(), 'pa-computer-'));
  const config: DaemonConfig = { ...structuredClone(DEFAULT_DAEMON_CONFIG), stateDir, agent: { maxSteps: 20, timeoutSec: 60, allowScript: opts.allowScript ?? false, askTimeoutSec: opts.askTimeoutSec } };
  const browser = new FakeBrowser(SEARCH_PAGES);
  const desk = new FakeDesk();
  const control = new Control({ file: join(stateDir, 'control.json'), setInput: (enabled) => desk.setVncInput(enabled) });
  await control.init();
  const store = new RunStore(join(stateDir, 'runs'));
  const service = new ComputerService({
    config, store, control, desk,
    connectBrowser: async () => browser,
    makeModel: opts.makeModel ?? ((script) => new ScriptedModel(script ?? opts.script ?? HAPPY)),
  });
  const server = createDaemon({ config, token: TOKEN, service, store, control });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const api = async (method: string, path: string, body?: unknown, token = TOKEN) => {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: res.headers.get('content-type')?.includes('json') ? ((await res.json()) as any) : Buffer.from(await res.arrayBuffer()) };
  };
  const finished = async (id: string): Promise<Run> => {
    let run: Run | undefined;
    await until(() => {
      run = store.get(id);
      return !!run && ['done', 'failed', 'stopped', 'interrupted'].includes(run.status);
    });
    return run!;
  };
  const close = async () => {
    await service.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  };
  return { stateDir, base, browser, desk, control, store, service, api, finished, close };
}

test('云电脑服务：提交任务后异步执行，轨迹可增量读取，重复提交同一幂等键不会跑两次', async () => {
  const d = await start();
  try {
    assert.equal((await d.api('GET', '/health', undefined, 'wrong-token')).status, 401);
    assert.equal((await d.api('POST', '/runs', { goal: ' ' })).status, 400);

    const first = await d.api('POST', '/runs', { goal: '查示例文档里的答案', idempotencyKey: 'act_1' });
    assert.equal(first.status, 202);
    const id = first.body.run.id as string;
    const again = await d.api('POST', '/runs', { goal: '查示例文档里的答案', idempotencyKey: 'act_1' });
    assert.equal(again.status, 200);
    assert.equal(again.body.created, false);
    assert.equal(again.body.run.id, id);

    const run = await d.finished(id);
    assert.equal(run.status, 'done');
    assert.equal(run.result, '答案是 42。');
    assert.deepEqual(run.sources, ['https://docs.example/a']);
    assert.equal(run.steps, 4);
    assert.equal(run.url, 'https://docs.example/a');
    assert.equal(d.browser.calls.filter((c) => c.startsWith('navigate')).length, 1, '同一个幂等键只执行一次');

    const all = (await d.api('GET', `/runs/${id}/events`)).body.events as RunEvent[];
    assert.deepEqual(all.map((e) => e.seq), all.map((_, i) => i + 1));
    assert.deepEqual(all.filter((e) => e.type === 'step').map((e) => e.text), ['打开 https://search.example/', '在 [0] 输入「x」并回车', '点击 [0]', '给出结论']);
    assert.equal(all.at(-1)!.type, 'result');
    const tail = (await d.api('GET', `/runs/${id}/events?after=${all.length - 1}`)).body.events as RunEvent[];
    assert.equal(tail.length, 1);

    const shot = all.find((e) => e.shot)!.shot!;
    const image = await d.api('GET', `/runs/${id}/shots/${shot}`);
    assert.equal(image.status, 200);
    assert.deepEqual([...(image.body as Buffer).subarray(0, 2)], [0xff, 0xd8]);
    assert.equal((await d.api('GET', `/runs/${id}/shots/..%2Frun.json`)).status, 404);

    const health = (await d.api('GET', '/health')).body;
    assert.equal(health.control.mode, 'agent');
    assert.equal(health.activeRun, null);
    assert.equal(health.browser.ok, true);
    assert.equal((await d.api('GET', '/runs')).body.runs[0].id, id);
  } finally {
    await d.close();
  }
});

test('云电脑服务：手动接管时任务暂停，交还后继续；桌面输入随控制权开关', async () => {
  const d = await start();
  try {
    d.browser.delayMs = 30;
    const id = (await d.api('POST', '/runs', { goal: '查答案' })).body.run.id as string;
    await until(() => d.store.get(id)!.status === 'running' && d.store.eventsAfter(id).some((e) => e.type === 'step'));
    const taken = await d.api('POST', '/control', { mode: 'human' });
    assert.equal(taken.status, 200);
    assert.equal(taken.body.control.mode, 'human');
    assert.equal(d.store.get(id)!.status, 'paused');
    assert.deepEqual(d.desk.vncInput, [false, true], '启动时关闭输入，接管时打开');

    const stepsWhilePaused = d.store.get(id)!.steps;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(d.store.get(id)!.steps, stepsWhilePaused, '接管期间 Agent 不再前进');

    const back = await d.api('POST', '/control', { mode: 'agent' });
    assert.equal(back.body.control.mode, 'agent');
    assert.equal(back.body.control.version, taken.body.control.version + 1);
    const run = await d.finished(id);
    assert.equal(run.status, 'done');
    const texts = d.store.eventsAfter(id).map((e) => e.text);
    assert.ok(texts.includes('你已手动接管桌面，Agent 暂停。'));
    assert.ok(texts.includes('你已交还桌面，Agent 继续。'));
    assert.deepEqual(d.desk.vncInput, [false, true, false]);
  } finally {
    await d.close();
  }
});

test('云电脑服务：桌面输入切不过去时控制权保持原样并给出原因', async () => {
  const d = await start();
  try {
    d.desk.failVncInput = true;
    const r = await d.api('POST', '/control', { mode: 'human' });
    assert.equal(r.status, 409);
    assert.match(r.body.error, /没能打开桌面输入，控制权仍在 Agent/);
    assert.equal(r.body.control.mode, 'agent');
    assert.equal(r.body.control.switching, false);
    assert.match(r.body.control.lastError, /unable to open display/);
    assert.equal((await d.api('POST', '/control', { mode: 'robot' })).status, 400);
  } finally {
    await d.close();
  }
});

test('云电脑服务：Agent 提问后等回答；停止要等循环退出才算确认', async () => {
  const d = await start({
    script: [
      { tool: 'ask_user', args: { question: '这个网站要登录，请接管后登录。', takeover: true } },
      { tool: 'ask_user', args: { question: '还要继续吗？' } },
      { tool: 'finish', args: { result: '不应该到这里', success: true } },
    ],
  });
  try {
    const id = (await d.api('POST', '/runs', { goal: '需要登录的任务' })).body.run.id as string;
    await until(() => d.store.get(id)!.status === 'waiting_user');
    const waiting = (await d.api('GET', `/runs/${id}`)).body.run as Run;
    assert.equal(waiting.question, '这个网站要登录，请接管后登录。');
    assert.equal(waiting.takeover, true);
    assert.equal((await d.api('POST', `/runs/${id}/answer`, { text: ' ' })).status, 400);

    // 长轮询：回答之后有新事件才返回。
    const seen = d.store.eventsAfter(id).length;
    const poll = d.api('GET', `/runs/${id}/events?after=${seen}&wait=5`);
    const answered = await d.api('POST', `/runs/${id}/answer`, { text: '好了' });
    assert.equal(answered.status, 200);
    assert.ok(((await poll).body.events as RunEvent[]).some((e) => e.type === 'answer' && e.text === '好了'));

    await until(() => d.store.get(id)!.question === '还要继续吗？');
    const stopped = await d.api('POST', `/runs/${id}/stop`);
    assert.equal(stopped.body.confirmed, true);
    assert.equal(stopped.body.run.status, 'stopped');
    assert.equal(stopped.body.run.question, undefined);
    assert.equal((await d.api('POST', `/runs/${id}/answer`, { text: '继续' })).status, 409);
    assert.equal((await d.api('POST', `/runs/${id}/stop`)).body.confirmed, true, '已结束的任务再停一次仍是确认');
  } finally {
    await d.close();
  }
});

test('云电脑服务：一台桌面同时只跑一个任务，其余排队；排队中的可以直接停掉', async () => {
  const d = await start();
  try {
    d.browser.delayMs = 20;
    const a = (await d.api('POST', '/runs', { goal: '任务一' })).body.run.id as string;
    const b = (await d.api('POST', '/runs', { goal: '任务二' })).body.run.id as string;
    const c = (await d.api('POST', '/runs', { goal: '任务三' })).body.run.id as string;
    assert.equal(d.store.get(b)!.status, 'queued');
    assert.match(d.store.eventsAfter(b)[0].text, /已排队，前面还有 1 个任务/);
    const stopped = await d.api('POST', `/runs/${c}/stop`);
    assert.equal(stopped.body.run.status, 'stopped');
    assert.equal(stopped.body.confirmed, true);
    assert.equal((await d.finished(a)).status, 'done');
    const second = await d.finished(b);
    assert.equal(second.status, 'done');
    assert.ok(second.startedAt! >= d.store.get(a)!.endedAt!, '第二个任务在第一个结束之后才开始');
  } finally {
    await d.close();
  }
});

test('云电脑服务：重启后未结束的任务标为中断，不自动重跑；手动接管状态保留且旧版本作废', async () => {
  const d = await start({ script: [{ tool: 'ask_user', args: { question: '等一下' } }] });
  const id = (await d.api('POST', '/runs', { goal: '会被重启打断的任务', idempotencyKey: 'act_restart' })).body.run.id as string;
  await until(() => d.store.get(id)!.status === 'waiting_user');
  const version = (await d.api('POST', '/control', { mode: 'human' })).body.control.version as number;
  // 模拟进程被杀：不走正常关闭，直接用同一个状态目录再起一个。
  const d2 = await start({ stateDir: d.stateDir });
  try {
    const run = (await d2.api('GET', `/runs/${id}`)).body.run as Run;
    assert.equal(run.status, 'interrupted');
    assert.match(run.error!, /服务重启，任务中断/);
    assert.equal(d2.browser.calls.length, 0, '重启后没有自动重跑');
    const resubmit = await d2.api('POST', '/runs', { goal: '会被重启打断的任务', idempotencyKey: 'act_restart' });
    assert.equal(resubmit.body.created, false, '同一个幂等键查到的是原来那次');
    assert.equal(resubmit.body.run.status, 'interrupted');
    const control = (await d2.api('GET', '/control')).body.control;
    assert.equal(control.mode, 'human', '重启不把控制权交回 Agent');
    assert.equal(control.version, version + 1);
    assert.deepEqual(d2.desk.vncInput, [true], '重启后按保存的模式恢复桌面输入');
  } finally {
    await d.close();
    await d2.close();
  }
});

test('云电脑服务：正常重启（收到退出信号）时运行中的任务也记为中断，不冒充用户停止', async () => {
  const d = await start({ script: [{ tool: 'ask_user', args: { question: '等一下' } }] });
  const id = (await d.api('POST', '/runs', { goal: '服务退出时还在跑的任务' })).body.run.id as string;
  await until(() => d.store.get(id)!.status === 'waiting_user');
  await d.close();
  const run = d.store.get(id)!;
  assert.equal(run.status, 'interrupted');
  assert.match(run.error!, /服务重启，任务中断/);
  assert.equal(d.store.eventsAfter(id).at(-1)!.type, 'error');
});

test('云电脑服务：畸形请求、超大请求和不合规的请求体都被拒绝，服务不退出', async () => {
  const d = await start();
  try {
    // 不带令牌、地址也解析不了的请求：以前会让进程退出。
    const raw = await new Promise<string>((resolve, reject) => {
      const socket = connect(Number(new URL(d.base).port), '127.0.0.1', () => socket.write('GET //[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
      let out = '';
      socket.on('data', (c) => (out += c));
      socket.on('end', () => resolve(out));
      socket.on('error', reject);
    });
    assert.match(raw, /^HTTP\/1\.1 400/);
    assert.equal((await d.api('GET', '/health')).status, 200, '服务还活着');

    assert.equal((await d.api('POST', '/runs', null)).status, 400);
    assert.equal((await d.api('POST', '/runs', ['x'])).status, 400);
    assert.equal((await d.api('POST', '/runs', { goal: 'x', idempotencyKey: 'k'.repeat(121) })).status, 400, '过长的幂等键直接拒绝，不截断后当成同一个');
    const big = await d.api('POST', '/runs', { goal: 'x'.repeat(1_100_000) });
    assert.equal(big.status, 413);
    assert.equal(d.store.list().length, 0);
    assert.equal((await d.api('GET', '/screenshot')).status, 404, '没有调用方的截图接口已经去掉');
  } finally {
    await d.close();
  }
});

test('云电脑服务：按幂等键停止——已有任务就停掉，还没到的提交之后不再执行', async () => {
  const d = await start({ script: [{ tool: 'ask_user', args: { question: '等一下' } }] });
  try {
    const id = (await d.api('POST', '/runs', { goal: '会被按键停止的任务', idempotencyKey: 'task:t1' })).body.run.id as string;
    await until(() => d.store.get(id)!.status === 'waiting_user');
    const stopped = await d.api('POST', '/runs/stop-by-key', { idempotencyKey: 'task:t1' });
    assert.equal(stopped.body.confirmed, true);
    assert.equal(stopped.body.run.status, 'stopped');

    // 取消先到、提交后到：这次提交留一条记录，但不执行。
    const early = await d.api('POST', '/runs/stop-by-key', { idempotencyKey: 'task:t2' });
    assert.deepEqual(early.body, { run: null, confirmed: true });
    const late = await d.api('POST', '/runs', { goal: '取消之后才到的提交', idempotencyKey: 'task:t2' });
    assert.equal(late.body.run.status, 'stopped');
    assert.match(d.store.eventsAfter(late.body.run.id).at(-1)!.text, /提交到达之前任务已被取消，没有执行/);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(d.service.activeRun, undefined);
    assert.equal(d.browser.calls.filter((c) => c.startsWith('navigate')).length, 0);
    assert.equal((await d.api('POST', '/runs/stop-by-key', {})).status, 400);

    // 记下的键重启后仍然有效。
    const d2 = await start({ stateDir: d.stateDir });
    try {
      await d2.api('POST', '/runs/stop-by-key', { idempotencyKey: 'task:t3' });
      const d3 = await start({ stateDir: d.stateDir });
      try {
        assert.equal((await d3.api('POST', '/runs', { goal: '重启后才到的提交', idempotencyKey: 'task:t3' })).body.run.status, 'stopped');
      } finally {
        await d3.close();
      }
    } finally {
      await d2.close();
    }
  } finally {
    await d.close();
  }
});

test('云电脑服务：退出时不再启动排队的任务；同时到达的请求共用一条浏览器连接', async () => {
  let connects = 0;
  const d = await start({ script: [{ tool: 'ask_user', args: { question: '等一下' } }] });
  const a = (await d.api('POST', '/runs', { goal: '任务一' })).body.run.id as string;
  const b = (await d.api('POST', '/runs', { goal: '任务二' })).body.run.id as string;
  await until(() => d.store.get(a)!.status === 'waiting_user');
  const before = d.browser.calls.length;
  await d.close();
  assert.equal(d.store.get(a)!.status, 'interrupted');
  assert.equal(d.store.get(b)!.status, 'queued', '排队的任务没有被启动');
  assert.equal(d.browser.calls.length, before, '退出过程中没有再碰浏览器');
  const again = await start({ stateDir: d.stateDir });
  try {
    assert.match(again.store.get(b)!.error!, /还没开始就中断了/);
  } finally {
    await again.close();
  }

  const stateDir = mkdtempSync(join(tmpdir(), 'pa-computer-'));
  const browser = new FakeBrowser(SEARCH_PAGES);
  const control = new Control({ setInput: async () => {} });
  const service = new ComputerService({
    config: { ...structuredClone(DEFAULT_DAEMON_CONFIG), stateDir }, store: new RunStore(join(stateDir, 'runs')), control, desk: new FakeDesk(),
    connectBrowser: async () => {
      connects++;
      await new Promise((r) => setTimeout(r, 20));
      return browser;
    },
    makeModel: () => new ScriptedModel(HAPPY),
  });
  await Promise.all([service.getBrowser(), service.getBrowser(), service.getBrowser()]);
  assert.equal(connects, 1);
});

test('云电脑服务：提问一直没人回答时超时收尾，不永远占着桌面', async () => {
  const d = await start({
    askTimeoutSec: 0.05,
    script: [{ tool: 'ask_user', args: { question: '要继续吗？' } }, { tool: 'finish', args: { result: '没有等到回答，先停在这里。', success: false } }],
  });
  try {
    const id = (await d.api('POST', '/runs', { goal: '没人回答的任务' })).body.run.id as string;
    const run = await d.finished(id);
    assert.equal(run.status, 'done');
    assert.equal(run.success, false);
    const events = d.store.eventsAfter(id);
    assert.ok(events.some((e) => e.type === 'note' && /没有收到回答/.test(e.text)));
    assert.ok(!events.some((e) => e.type === 'answer'), '超时不记成用户的回答');
  } finally {
    await d.close();
  }
});

test('云电脑服务：没有模型密钥时任务明确失败；脚本模式默认关闭', async () => {
  const d = await start({ makeModel: () => { throw new Error('云端没有配置模型密钥（DASHSCOPE_API_KEY）。'); } });
  try {
    const id = (await d.api('POST', '/runs', { goal: '查答案' })).body.run.id as string;
    const run = await d.finished(id);
    assert.equal(run.status, 'failed');
    assert.match(run.error!, /没有配置模型密钥/);
    assert.equal(d.browser.calls.length, 0);
    const refused = await d.api('POST', '/runs', { goal: '查答案', script: [{ tool: 'finish', args: { result: 'x', success: true } }] });
    assert.equal(refused.status, 403);
  } finally {
    await d.close();
  }
  const scripted = await start({ allowScript: true });
  try {
    const id = (await scripted.api('POST', '/runs', { goal: '自检', script: [{ tool: 'shell_exec', args: { command: 'uname' } }, { tool: 'finish', args: { result: '自检通过', success: true } }] })).body.run.id as string;
    const run = await scripted.finished(id);
    assert.equal(run.result, '自检通过');
    assert.equal(run.model, 'script');
    assert.deepEqual(scripted.desk.commands, ['uname']);
  } finally {
    await scripted.close();
  }
});
