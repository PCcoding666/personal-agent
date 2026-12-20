import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setup } from './helpers.ts';
import { startWeb } from '../src/web/server.ts';
import { resolveFastMobileApp } from '../src/web/live.ts';
import { isTaskStatusQuery, isWeChatSendRequest, LiveSidecarRouter } from '../src/web/live-sidecar.ts';

const progress = '嗯,现在进度如何呢';
const stuck = '美团的那个任务是卡了吗?你能看到状态吗';
const message = '呃我的微信里面,然后去发一条消息给PCC。然后说明天早上请你帮我做一杯咖啡';

test('spoken progress and send follow-ups beat resume, direct mobile and the sidecar model', async () => {
  const router = new LiveSidecarRouter();
  const opts = {
    hasActiveTask: true, activeTaskSummary: '', waitingTask: { id: 'task_test', goal: '核对' },
  };
  for (const q of [progress, stuck, '美团卡了吗？', '任务是不是卡了？', '微信发出去了吗？',
    '微信的消息发了没？', '刚才发微信的任务怎么样了', '你给 PCC 发成功了吗？', '微信消息发送结果呢']) {
    assert.equal((await router.classify(q, opts)).action, 'status', q);
    assert.equal(resolveFastMobileApp(q, 'auto', '美团'), undefined, q);
  }
  for (const q of ['在微信给PCC发个消息', message, '帮我发一条微信给PCC，说任务进度如何',
    '帮我在微信里面给 PCC 发 一 条 信 息', '微信里发送给PCC，内容是明天见']) {
    assert.equal((await router.classify(q, opts)).action, 'message_draft', q);
    assert.equal(resolveFastMobileApp(q, 'mobile'), undefined, q);
    assert.equal(router.getDraft(), undefined);
  }
  assert.equal(resolveFastMobileApp('帮我给PCC发个消息', 'mobile', '微信'), undefined);
  assert.equal(isTaskStatusQuery('美团刚才卡住了，重新查附近餐厅'), false);
  assert.equal(isTaskStatusQuery('美团查一下附近的餐馆有没有发票'), false);
  assert.equal(isWeChatSendRequest('微信看看PCC发给我的消息'), false);
  assert.equal(resolveFastMobileApp('微信的省电策略是什么', 'auto')?.name, '微信');
});

test('model and sidecar use original requests, skip old status jobs, and prepare unsent drafts locally', async () => {
  const app = await setup({ web: { port: 0, localAdmin: true }, weixin: { enabled: false, tokenSource: 'own' } });
  const server = await startWeb(app, 0);
  try {
    const base = server.url + '/api/live/';
    const config = async () => await (await fetch(base + 'config')).json() as any;
    const sessionId = (await config()).activeSessionId;
    const post = async (path: string, payload: object) => await (await fetch(base + path, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, ...payload }),
    })).json() as any;
    const tool = async (name: string, args: object) => (await post('tool', { name, arguments: args })).result;
    const utter = async (text: string) => post('utterance', { text, enableSidecar: true });
    const ownerId = app.config.owner.id;
    const seed = (title: string, text: string, state: 'running' | 'done' | 'failed') => {
      const event = app.store.insertEvent({ source: 'lab:' + sessionId, externalId: title,
        ownerId, senderId: ownerId, kind: 'dm', text })!;
      const t = app.store.createTask(ownerId, title, 'mobile_task', undefined, event.requestId);
      app.store.setEventStatus(event.id, 'routed', t.id);
      app.store.updateTask(t.id, { state, checkpoint: { args: { goal: title } } });
      return t.id;
    };
    const real = seed('美团餐厅', '美团帮我查看附近的粤菜', 'running');
    const bogus = seed('美团查询', stuck, 'running');
    const prior = seed('微信消息', message, 'failed');
    seed('微信设置', '帮我看微信省电策略', 'done');
    const sent = async () => (await config()).tasks.length;
    const count = await sent();
    const a = await tool('dispatch_task', { goal: stuck, allowParallel: true, replaceActive: true });
    assert.equal(a.statusOnly, true);
    assert.match(a.note, /执行中.*正在准备手机查询/);
    assert.doesNotMatch(a.note, /running/);
    assert.equal(a.taskId, real);
    assert.equal((await utter(progress)).toolResult.taskId, real, 'another question must not be suppressed');
    assert.equal((await tool('recall_context', { query: stuck })).taskId, real);
    assert.equal((await tool('get_task_status', {})).tasks.some((t: any) => t.id === bogus), false);
    assert.equal((await tool('get_task_status', { taskId: bogus })).task.id, bogus);
    const b = await utter('刚才微信消息发出去了没？');
    assert.equal(b.toolResult.taskId, prior);
    assert.match(b.toolResult.note, /没有发送回执/);
    assert.equal((await tool('dispatch_task', { goal: '微信发出去了吗' })).taskId, prior);
    const c = await utter(message);
    assert.equal(c.executedTool, 'prepare_wechat_draft');
    assert.equal(c.toolResult.draft, '明天早上请你帮我做一杯咖啡');
    assert.equal(c.draft, null);
    for (const r of [c.toolResult, await tool('dispatch_task', { goal: message, replaceActive: true }),
      await tool('dispatch_task', { goal: '发一条消息给PCC，内容是谢谢', appName: '微信' }),
      await tool('resume_task', { taskId: bogus, text: message })]) {
      assert.equal(r.ok, false);
      assert.equal(r.draftOnly, true);
      assert.equal(r.submitted, false);
      assert.equal(r.requestId, undefined);
      assert.match(r.note, /未发送.*\n.*手动发送/);
    }
    await app.control.idle();
    assert.equal(await sent(), count);
    assert.equal(app.store.getTask(bogus)?.state, 'running');
    assert.ok((await config()).messages.some((m: any) => m.label === '微信消息未发送' && m.text.includes('一杯咖啡')));
    assert.equal(app.store.db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n, count);
  } finally {
    server.close();
    await app.close();
  }
});
