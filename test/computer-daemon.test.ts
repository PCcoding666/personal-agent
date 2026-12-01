import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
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

async function start(opts: { stateDir?: string; script?: ScriptStep[]; makeModel?: (script?: ScriptStep[]) => AgentModel; allowScript?: boolean } = {}) {
  const stateDir = opts.stateDir ?? mkdtempSync(join(tmpdir(), 'pa-computer-'));
  const config: DaemonConfig = { ...structuredClone(DEFAULT_DAEMON_CONFIG), stateDir, agent: { maxSteps: 20, timeoutSec: 60, allowScript: opts.allowScript ?? false } };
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
  return { stateDir, browser, desk, control, store, service, api, finished, close };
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
    assert.equal((await d.api('GET', '/screenshot')).status, 409, '接管期间不截图');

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
