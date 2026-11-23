import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { WorkerOutcome } from '../src/core/types.ts';
import { builtinWorkerPlugin } from '../src/plugins/workers/builtin.ts';
import { startWeb } from '../src/web/server.ts';
import { dm, setup } from './helpers.ts';

test('Redmi 按队位串行接续，微信告知队位，工作台显示队列和轨迹', async () => {
  const app = await setup();
  const starts: string[] = [];
  const gates = new Map<string, (result: WorkerOutcome) => void>();
  app.ctx.router = {
    decide: async event => ({
      action: 'new_task', title: event.text, ack: '收到，开始处理。',
      kind: event.text === '公开查询' ? 'public_lookup' : 'mobile_task',
    }),
  };
  app.ctx.workers.set('builtin', {
    name: 'builtin',
    async run(task) {
      starts.push(task.title);
      if (task.kind === 'public_lookup') return { status: 'done', summary: '查询完成' };
      return new Promise(resolve => gates.set(task.title, resolve));
    },
  });
  const server = await startWeb(app, 0, { deviceBusy: () => false });
  const submit = async (title: string) => {
    const result = await app.control.ingest({ ...dm(title), source: 'weixin' });
    if (result.outcome !== 'routed' || !result.taskId) throw new Error('任务未创建');
    return result.taskId;
  };
  const complete = (title: string) => gates.get(title)?.({ status: 'done', summary: '完成' });
  try {
    const first = await submit('手机 A');
    const second = await submit('手机 B');
    const third = await submit('手机 C');
    await submit('公开查询');
    assert.deepEqual(starts, ['手机 A', '公开查询']);
    assert.equal(app.store.getTask(second)?.state, 'queued');
    assert.equal(app.store.getTask(third)?.state, 'queued');
    assert.match(app.channel.sent.find(entry => entry.msg.taskId === second)!.msg.text, /第 1 位/);
    assert.match(app.channel.sent.find(entry => entry.msg.taskId === third)!.msg.text, /第 2 位/);

    const created = await fetch(server.url + '/api/lab/sessions', {
      method: 'POST', body: '{}', headers: { 'content-type': 'application/json' },
    });
    const session = await created.json() as { id: string };
    const status = async () => (await (await fetch(server.url + '/api/lab/sessions/' + session.id)).json() as any).system.activity;
    let activity = await status();
    const waiting = activity.find((task: any) => task.id === second);
    assert.equal(waiting.queuePosition, 1);
    assert.equal(waiting.step.name, 'device_queue');

    complete('手机 A');
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(starts, ['手机 A', '公开查询', '手机 B']);
    activity = await status();
    assert.equal(activity.find((task: any) => task.id === third).queuePosition, 1);
    complete('手机 B');
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(starts, ['手机 A', '公开查询', '手机 B', '手机 C']);
    complete('手机 C');
    await app.control.idle();
    assert.equal(app.store.getTask(first)?.state, 'done');
    assert.equal(app.store.getTask(third)?.state, 'done');
    const detail = await (await fetch(server.url + '/api/tasks/' + second)).json() as any;
    assert.ok(detail.trace.some((step: any) => step.name === 'device_queue' && step.endedAt));
  } finally {
    // Also unblock the pre-fix implementation if it started every phone worker.
    for (const title of gates.keys()) complete(title);
    server.close();
    await app.close();
  }
});

test('外部进程占用 Redmi 时定时接续原任务，只重试确定未开始的动作', async () => {
  const goals: string[] = [];
  const app = await setup({ approval: { auto: true } }, [
    builtinWorkerPlugin({
      defaultCwd: '/tmp', handoffDir: '/tmp',
      mobile: {
        enabled: true, device: 'fixture', model: 'fixture', python: 'unused', apiBase: 'https://example.invalid',
        apiKeyEnv: 'TEST_KEY', maxSteps: 10, timeoutSec: 30, artifactsDir: '/tmp',
        async run(request) {
          goals.push(request.goal);
          return {
            status: goals.length<3 ? 'device_busy' : 'preview_ready',
            summary: '手机执行结果', artifactDir: '/fixture', steps: 0,
            device: 'fixture', model: 'fixture', submitted: false,
          };
        },
      },
    }),
  ]);
  try {
    const result = await app.control.ingest({ ...dm('在美团测试订位'), source: 'weixin' });
    if (result.outcome !== 'routed' || !result.taskId) throw new Error('任务未创建');
    const id = result.taskId;
    await app.control.idle();
    assert.equal(app.store.getTask(id)?.state, 'queued');
    assert.equal(app.store.getTask(id)?.waitingFor, 'mobile_busy');
    assert.equal(app.control.activeWorkerTaskIds().length, 0);
    app.control.wakeDue();
    await app.control.recover();
    assert.equal(goals.length, 1, '占用仍未解除时给其他任务让出执行名额');

    app.advance(1);
    app.control.wakeDue();
    await app.control.idle();
    assert.equal(app.store.getTask(id)?.state, 'queued');
    app.advance(1);
    app.control.wakeDue();
    await app.control.idle();
    assert.equal(app.store.getTask(id)?.state, 'done');
    assert.equal(goals.length, 3);
    assert.equal(new Set(goals).size, 1);
    assert.equal(app.channel.sent.filter(entry => entry.msg.taskId === id && /队列第 1 位/.test(entry.msg.text)).length, 1);
    const actions = app.store.db.prepare('SELECT state FROM actions WHERE task_id=?').all(id);
    assert.deepEqual(actions.map(action => action.state), ['committed']);
  } finally { await app.close(); }
});

test('手动暂停时队列保留，取消头部后可在工作台继续剩余任务', async () => {
  const app = await setup();
  app.config.mobile.enabled = true;
  app.config.mobile.artifactsDir = join(app.fx.root, 'mobile', 'runs');
  const starts: string[] = [];
  app.ctx.router = { decide: async event => ({ action: 'new_task', kind: 'mobile_task', title: event.text }) };
  app.ctx.workers.set('builtin', { name: 'builtin', async run(task) {
    starts.push(task.title);
    return { status: 'done', summary: '完成' };
  }});
  const server = await startWeb(app, 0, { deviceBusy: () => false });
  try {
    const post = async (path: string) => fetch(server.url + '/api/lab/' + path, {
      method: 'POST', body: '{}', headers: { 'content-type': 'application/json' },
    });
    const session = await (await post('sessions')).json() as { id: string };
    const endpoint = 'sessions/' + session.id;
    assert.equal((await post(endpoint + '/pause')).status, 200);
    const first = await app.control.ingest(dm('第一个手机任务'));
    const second = await app.control.ingest(dm('第二个手机任务'));
    if (first.outcome !== 'routed' || !first.taskId || second.outcome !== 'routed' || !second.taskId) throw new Error('任务未创建');
    assert.equal(app.store.getTask(second.taskId)?.waitingFor, 'mobile_paused');
    assert.deepEqual(starts, []);
    await app.control.command(app.config.owner.id, { type: 'cancel', taskId: first.taskId, cmdId: 'cancel-first' });
    assert.equal(app.control.mobileQueuePositions().get(second.taskId), 1);
    assert.equal((await post(endpoint + '/resume')).status, 200);
    await app.control.idle();
    assert.deepEqual(starts, ['第二个手机任务']);
    assert.equal(app.store.getTask(first.taskId)?.state, 'cancelled');
    assert.equal(app.store.getTask(second.taskId)?.state, 'done');
  } finally {
    server.close();
    await app.close();
  }
});

test('当前手机任务等待验证码时保留页面，取消后自动接续队首', async () => {
  const app = await setup();
  const starts: string[] = [];
  app.ctx.router = { decide: async event => ({ action: 'new_task', kind: 'mobile_task', title: event.text }) };
  app.ctx.workers.set('builtin', {
    name: 'builtin',
    async run(task) {
      starts.push(task.title);
      if (task.title === '待验证') {
        return {
          status: 'waiting_user', reason: 'question', prompt: '请完成手机验证码',
          checkpoint: { waitReason: 'human_verification', humanVerification: true },
        };
      }
      return { status: 'done', summary: '完成' };
    },
  });
  try {
    const first = await app.control.ingest(dm('待验证'));
    await app.control.idle();
    const second = await app.control.ingest(dm('下一项'));
    if (first.outcome !== 'routed' || !first.taskId || second.outcome !== 'routed' || !second.taskId) throw new Error('任务未创建');
    assert.equal(app.store.getTask(first.taskId)?.state, 'waiting_user');
    assert.equal(app.store.getTask(second.taskId)?.waitingFor, 'mobile_user_wait');
    assert.deepEqual(starts, ['待验证']);
    await app.control.command(app.config.owner.id, { type: 'cancel', taskId: first.taskId, cmdId: 'cancel-verification' });
    await app.control.idle();
    assert.deepEqual(starts, ['待验证', '下一项']);
    assert.equal(app.store.getTask(second.taskId)?.state, 'done');
  } finally { await app.close(); }
});
