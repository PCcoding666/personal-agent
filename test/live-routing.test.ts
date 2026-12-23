import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setup } from './helpers.ts';
import { startWeb } from '../src/web/server.ts';
import { resolveFastMobileApp } from '../src/web/live.ts';
import { LlmRouter } from '../src/router/router.ts';
import { builtinWorkerPlugin } from '../src/plugins/workers/builtin.ts';
import { singleAppLookup } from '../src/mobile/live-budget.ts';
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
  for (const unsafe of ['帮我在美团给陶陶居酒家取一个2人号', '在美团取个号', '大众点评排个4人号', '美团订个座', '淘宝下个单']) {
    assert.equal(resolveFastMobileApp(unsafe, 'mobile'), undefined, unsafe);
  }
  assert.equal(resolveFastMobileApp('在美团查一下陶陶居排队要多久', 'mobile')?.name, '美团');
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

    // 2. Active Amap route task with >26-char truncated title revised via spoken /utterance (0ms fast_rule, immune to flash timeout): recovers full checkpoint goal without double "高德地图：" prefix
    const fullRouteGoal = '用高德地图查从当前位置去深圳北站怎么走，要最快的路线并告诉我东广场出入口';
    const routeEv = app.store.insertEvent({ source: 'lab:' + sessionId, externalId: 'r1', ownerId, senderId: ownerId, kind: 'dm', text: fullRouteGoal })!;
    const routeTask = app.store.createTask(ownerId, '高德地图：用高德地图查从当前位置去深圳北站怎么走，要最快的路线', 'mobile_task', undefined, routeEv.requestId);
    app.store.setEventStatus(routeEv.id, 'routed', routeTask.id);
    app.store.updateTask(routeTask.id, { state: 'running', checkpoint: { args: { goal: `${fullRouteGoal}（只读查询，不预订、不下单、不付款）` } } });
    const revisedUtter = await post('utterance', { text: '既要看打车的，也要看公共交通，还要看分别的耗时和费用', enableSidecar: true });
    assert.equal(revisedUtter.decision.action, 'revise');
    assert.equal(revisedUtter.decision.source, 'fast_rule');
    assert.equal(revisedUtter.executedTool, 'dispatch_task');
    const revised = revisedUtter.toolResult;
    assert.equal(revised.ok, true);
    assert.equal(revised.revised, true);
    assert.equal(revised.replacedTaskId, routeTask.id);
    assert.equal(revised.status, 'revised');
    assert.equal(app.store.getTask(routeTask.id)?.state, 'cancelled');
    await app.control.idle();
    const revisedTasks = (await config()).tasks as Array<any>;
    const newestRoute = revisedTasks.find((t) => t.requestId === revised.requestId);
    assert.ok(newestRoute, 'revised task created');
    assert.equal(newestRoute.goal.startsWith('高德地图：高德地图：'), false, newestRoute.goal);
    const newestFull = app.store.getTask(newestRoute.id);
    const newestCpGoal = String((newestFull?.checkpoint as any)?.args?.goal || '');
    assert.match(newestCpGoal, /东广场出入口.*补充要求：既要看打车的/u);
    assert.equal((newestCpGoal.match(/只读查询，不预订/gu) || []).length, 1);
    await app.control.command(ownerId, { type: 'cancel', taskId: newestRoute.id, cmdId: 'cleanup-route' });

    // 3. waiting_approval task surfaces approval summary and CANNOT be bypassed or duplicated by spoken "好了/继续/嗯/可以发了"
    const aprEv = app.store.insertEvent({ source: 'lab:' + sessionId, externalId: 'apr1', ownerId, senderId: ownerId, kind: 'dm', text: '帮我在美团给陶陶居酒家取一个2人号' })!;
    const aprTask = app.store.createTask(ownerId, '美团排队：陶陶居酒家', 'mobile_task', undefined, aprEv.requestId);
    app.store.setEventStatus(aprEv.id, 'routed', aprTask.id);
    const aprId = app.store.createApproval(aprTask.id, ownerId, '美团取号：陶陶居酒家 2人桌', { action: 'take_ticket' }, 600_000);
    app.store.updateTask(aprTask.id, { state: 'waiting_user', waitingFor: `approval:${aprId}`, checkpoint: { args: { goal: '帮我在美团给陶陶居酒家取一个2人号' } } });
    const snapApr = ((await config()).tasks as Array<any>).find((t) => t.id === aprTask.id);
    assert.equal(Boolean(snapApr?.canResume), false);
    assert.match(String(snapApr?.progress || ''), /待审批：美团取号：陶陶居酒家 2人桌/);
    const taskCountBeforeConfirm = (await config()).tasks.length;
    for (const spoken of ['好了', '继续', '嗯', '可以发了']) {
      const u = await post('utterance', { text: spoken, enableSidecar: true });
      assert.equal(u.decision.action, 'none', spoken);
      assert.equal(app.store.getTask(aprTask.id)?.state, 'waiting_user', spoken);
      assert.equal(app.store.getTask(aprTask.id)?.waitingFor, `approval:${aprId}`, spoken);
      const d = await tool('dispatch_task', { goal: spoken });
      assert.equal(d.ok, false, spoken);
      assert.match(String(d.error || ''), /审批|没有处于等待|还没听到具体要求/, spoken);
      const r = await tool('resume_task', { text: spoken });
      assert.equal(r.ok, false, spoken);
      assert.match(String(r.error || ''), /等待高风险写入审批/, spoken);
    }
    assert.equal((await config()).tasks.length, taskCountBeforeConfirm, 'confirmations must never spawn junk tasks');
  } finally {
    server.close();
    await app.close();
  }
});

test('/lab chat hits deterministic single-app fast-path and keeps liveLookup + on_demand accelerations even under privateViewOnly', async () => {
  assert.equal(
    singleAppLookup({ scenario: 'generic_mobile', appName: '高德地图', privateViewOnly: true, mode: 'preview' }),
    true,
    'unnamed-app privateViewOnly must not disable single-app read-only accelerations',
  );

  let routerCalls = 0;
  const mobileRequests: Array<any> = [];
  const app = await setup(
    {
      mobile: {
        enabled: true,
        device: 'redmi-fixture',
        python: 'unused',
        model: 'fixture-mobile',
        apiBase: 'https://example.invalid/v1',
        apiKeyEnv: 'TEST_KEY',
        maxSteps: 35,
        timeoutSec: 600,
        artifactsDir: '/tmp/pa-fast-lab',
        run: async (req: any) => {
          mobileRequests.push(req);
          return {
            status: 'preview_ready',
            summary: '我的位置到广州南站，地铁50分钟，6元；三只自由鸡到广州南站(东进站口)，打车约34分钟，特惠快车42-55元。',
            artifactDir: '/tmp/pa-fast-lab/r1',
            steps: 6,
            device: 'redmi-fixture',
            model: 'fixture-mobile',
            submitted: false,
          };
        },
      } as any,
    },
    [],
  );
  await app.ctx.use(builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp', mobile: app.config.mobile }));
  app.ctx.router = new LlmRouter(
    {
      name: 'fixture',
      chat: async () => {
        routerCalls += 1;
        return JSON.stringify({
          action: 'new_task',
          kind: 'mobile_task',
          title: '查商品价格',
          args: {
            scenario: 'generic_mobile',
            appName: '小象超市',
            goal: '查询500ml苏打水价格（不下单、不付款）',
          },
        });
      },
    },
    'fixture-router',
  );

  const server = await startWeb(app, 0, { deviceBusy: () => false });
  try {
    // 1. /lab chat on "我想去广州南站，你看一下怎么去最快" skips LlmRouter (0 calls) and runs with liveLookup + on_demand
    const s1 = (await (await fetch(`${server.url}/api/lab/sessions`, { method: 'POST', body: '{}' })).json() as { id: string }).id;
    const r1 = await fetch(`${server.url}/api/lab/sessions/${s1}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '我想去广州南站，你看一下怎么去最快', clientId: 'lab-fast-gzsouth-01' }),
    });
    assert.equal(r1.status, 202);
    await app.control.idle();
    assert.equal(routerCalls, 0, 'deterministic route query on /lab must skip slow LLM Router');
    assert.equal(mobileRequests.length, 1);
    assert.equal(mobileRequests[0].expectedPackage, 'com.autonavi.minimap');
    assert.equal(mobileRequests[0].liveLookup, true);
    assert.equal(mobileRequests[0].timeoutSec, 90);
    assert.equal(mobileRequests[0].visionMode, 'on_demand');
    assert.equal(mobileRequests[0].privateViewOnly, undefined);

    // 2. Non-fast-path query routed by LlmRouter (unnamed app -> privateViewOnly: true) STILL gets liveLookup + 90s budget + on_demand across /lab and Weixin
    const s2 = (await (await fetch(`${server.url}/api/lab/sessions`, { method: 'POST', body: '{}' })).json() as { id: string }).id;
    await fetch(`${server.url}/api/lab/sessions/${s2}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '帮我看一下500ml苏打水一箱多少钱', clientId: 'lab-router-unnamed-01' }),
    });
    await app.control.idle();
    assert.equal(routerCalls, 1);
    assert.equal(mobileRequests.length, 2);
    assert.equal(mobileRequests[1].privateViewOnly, true, 'vault autofill protection stays intact for unnamed apps');
    assert.equal(mobileRequests[1].liveLookup, true, 'accelerations stay enabled even with privateViewOnly=true');
    assert.equal(mobileRequests[1].timeoutSec, 90);
    assert.equal(mobileRequests[1].visionMode, 'on_demand');

    await app.control.ingest({
      source: 'weixin',
      externalId: 'wx-unnamed-01',
      ownerId: app.config.owner.id,
      senderId: app.config.owner.id,
      kind: 'dm',
      text: '帮我看一下500ml苏打水一箱多少钱',
    });
    await app.control.idle();
    assert.equal(mobileRequests.length, 3);
    assert.equal(mobileRequests[2].privateViewOnly, true);
    assert.equal(mobileRequests[2].liveLookup, true, 'Weixin channel also gets default read-only accelerations');
    assert.equal(mobileRequests[2].visionMode, 'on_demand');
  } finally {
    server.close();
    await app.close();
  }
});
