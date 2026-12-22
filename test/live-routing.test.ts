import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setup } from './helpers.ts';
import { startWeb } from '../src/web/server.ts';
import { resolveFastMobileApp } from '../src/web/live.ts';
import { isTaskStatusQuery, isWeChatSendRequest, isResumeConfirmation, looksLikeTaskRefinement, LiveSidecarRouter } from '../src/web/live-sidecar.ts';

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
  for (const q of [message, '帮我发一条微信给PCC，说任务进度如何',
    '微信里发送给PCC，内容是明天见']) {
    const d = await router.classify(q, opts);
    assert.equal(d.action, 'dispatch', q);
    assert.equal(d.target, 'mobile', q);
    assert.equal(resolveFastMobileApp(q, 'mobile'), undefined, q);
    assert.equal(router.getDraft(), undefined);
  }
  for (const q of ['在微信给PCC发个消息', '帮我在微信里面给 PCC 发 一 条 信 息']) {
    assert.equal((await router.classify(q, opts)).action, 'none', q);
    assert.equal(resolveFastMobileApp(q, 'mobile'), undefined, q);
  }
  assert.equal(resolveFastMobileApp('帮我给PCC发个消息', 'mobile', '微信'), undefined);
  assert.equal(isTaskStatusQuery('美团刚才卡住了，重新查附近餐厅'), false);
  assert.equal(isTaskStatusQuery('美团查一下附近的餐馆有没有发票'), false);
  assert.equal(isWeChatSendRequest('微信看看PCC发给我的消息'), false);
  assert.equal(resolveFastMobileApp('微信的省电策略是什么', 'auto')?.name, '微信');
});

test('model and sidecar use original requests, skip old status jobs, and dispatch two-phase WeChat send', async () => {
  const app = await setup({ web: { port: 0, localAdmin: true }, weixin: { enabled: false, tokenSource: 'own' } });
  app.config.mobile.enabled = true;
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
    assert.match(b.toolResult.note, /没有发送完成回执/);
    assert.equal((await tool('dispatch_task', { goal: '微信发出去了吗' })).taskId, prior);
    const c = await utter(message);
    assert.equal(c.executedTool, 'dispatch_task');
    assert.equal(c.toolResult.ok, true);
    assert.equal(c.toolResult.writeAction, 'send_wechat_message');
    assert.equal(c.toolResult.appName, '微信');
    assert.equal(c.draft, null);
    assert.ok(c.toolResult.requestId);
    const directSend = await tool('dispatch_task', { goal: '发一条消息给PCC，内容是谢谢', appName: '微信', allowParallel: true });
    assert.equal(directSend.ok, true);
    assert.equal(directSend.writeAction, 'send_wechat_message');
    assert.equal(directSend.appName, '微信');
    await app.control.idle();
    assert.ok((await sent()) >= count + 1);
    assert.equal(app.store.getTask(bogus)?.state, 'running');
  } finally {
    server.close();
    await app.close();
  }
});

test('spoken confirmation resumes waiting task and task refinement revises active task instead of duplicating', async () => {
  assert.equal(isResumeConfirmation('正确的'), true);
  assert.equal(isResumeConfirmation('对的'), true);
  assert.equal(isResumeConfirmation('可以发了'), true);
  assert.equal(isResumeConfirmation('帮我查广州天气'), false);
  assert.equal(looksLikeTaskRefinement('既要看打车的，也要看公共交通，还要看分别的耗时和经费', '高德地图查去广州南站路线'), true);
  assert.equal(looksLikeTaskRefinement('顺便帮我查一下广州天气', '高德地图查去广州南站路线'), false);

  const app = await setup({ web: { port: 0, localAdmin: true }, weixin: { enabled: false, tokenSource: 'own' } });
  app.config.mobile.enabled = true;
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
    const ownerId = app.config.owner.id;

    // 1. Waiting task resumed by spoken "正确的" via sidecar (and model dispatch_task("正确的") never spawns a junk task)
    const waitEv = app.store.insertEvent({ source: 'lab:' + sessionId, externalId: 'w1', ownerId, senderId: ownerId, kind: 'dm', text: '微信发消息给PC' })!;
    const waitTask = app.store.createTask(ownerId, '微信发信：PC', 'mobile_task', undefined, waitEv.requestId);
    app.store.setEventStatus(waitEv.id, 'routed', waitTask.id);
    app.store.updateTask(waitTask.id, { state: 'waiting_user', waitingFor: 'question', checkpoint: { humanVerification: true, args: { goal: '微信发消息给PC' } } });
    const beforeTasks = (await config()).tasks.length;
    const modelJunk = (await post('tool', { name: 'dispatch_task', callId: 'item_model_1', arguments: { goal: '正确的' } })).result;
    assert.equal(modelJunk.ok, false);
    assert.equal((await config()).tasks.length, beforeTasks, 'model dispatch_task("正确的") must not create a new task');
    const resumedUtter = await post('utterance', { text: '正确的', enableSidecar: true });
    assert.equal(resumedUtter.executedTool, 'resume_task');
    assert.equal(resumedUtter.toolResult.ok, true);
    assert.equal(resumedUtter.toolResult.taskId, waitTask.id);
    assert.notEqual(app.store.getTask(waitTask.id)?.state, 'waiting_user');
    await app.control.command(ownerId, { type: 'cancel', taskId: waitTask.id, cmdId: 'cleanup-wait' });

    // 2. Active Amap route task revised (cancelled & replaced) when user adds taxi + transit + cost/time
    const routeEv = app.store.insertEvent({ source: 'lab:' + sessionId, externalId: 'r1', ownerId, senderId: ownerId, kind: 'dm', text: '高德地图查去广州南站路线' })!;
    const routeTask = app.store.createTask(ownerId, '高德地图：查去广州南站路线', 'mobile_task', undefined, routeEv.requestId);
    app.store.setEventStatus(routeEv.id, 'routed', routeTask.id);
    app.store.updateTask(routeTask.id, { state: 'running', checkpoint: { args: { goal: '高德地图查去广州南站路线' } } });
    const revised = await tool('dispatch_task', { goal: '既要看打车的，也要看公共交通，还要看分别的耗时和费用' });
    assert.equal(revised.ok, true);
    assert.equal(revised.revised, true);
    assert.equal(revised.replacedTaskId, routeTask.id);
    assert.equal(revised.status, 'revised');
    assert.equal(app.store.getTask(routeTask.id)?.state, 'cancelled');
    await app.control.idle();
  } finally {
    server.close();
    await app.close();
  }
});
