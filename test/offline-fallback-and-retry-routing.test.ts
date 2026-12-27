// 收口强实时查价离线降级与「重试」重新选路体验（4 行产品契约端到端校验）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { setup, dm } from './helpers.ts';
import { startWeb } from '../src/web/server.ts';
import { builtinWorkerPlugin } from '../src/plugins/workers/builtin.ts';
import { LlmRouter } from '../src/router/router.ts';
import { buildFastReadOnlyPayload, resolveFastMobileApp, resolveFastPublicLookup } from '../src/web/live-fast-route.ts';
import { detectRealtimeMobileIntent } from '../src/router/live-intent.ts';
import type { MobileRequest } from '../src/mobile/runtime.ts';

test('强实时查价快轨与意图识别：在线走真机、离线/暂停显式降级、普通公开问答不误伤', () => {
  // 1. 强实时意图覆盖：打车费、外卖价、到店排队/门店实时价
  assert.equal(detectRealtimeMobileIntent('去白云机场打车大概多少钱')?.appName, '高德地图');
  assert.equal(detectRealtimeMobileIntent('从珠江新城打车到广州南站要多少钱')?.appName, '高德地图');
  assert.equal(detectRealtimeMobileIntent('现在点一杯瑞幸外卖大概多少钱')?.appName, '美团');
  assert.equal(detectRealtimeMobileIntent('饿了么点一份麦当劳外卖多少钱')?.appName, '饿了么');
  assert.equal(detectRealtimeMobileIntent('陶陶居现在排队多久')?.appName, '美团');
  assert.equal(detectRealtimeMobileIntent('这家店团购多少钱')?.appName, '美团');

  // 2. 普通公开知识与写操作不误伤
  for (const nonRealtime of [
    '明天广州会下雨吗',
    '美元对人民币今天多少',
    '帮我查一下东方树叶500ml茉莉花茶在网上现在卖多少钱一瓶',
    '去白云机场买伴手礼大概多少钱',
    '去白云机场帮我打车下单',
    '帮我在美团给陶陶居取一个2人号',
  ]) {
    assert.equal(detectRealtimeMobileIntent(nonRealtime), undefined, nonRealtime);
  }

  // 3. 在线走真机快轨
  const onlineTaxi = buildFastReadOnlyPayload('去白云机场打车大概多少钱', {
    mobileEnabled: true,
    mobileOnline: true,
    preserveLabPresets: true,
  });
  assert.equal(onlineTaxi?.liveFastPath.decision.kind, 'mobile_task');
  assert.equal((onlineTaxi?.liveFastPath.decision.args as any)?.appName, '高德地图');
  assert.equal(onlineTaxi?.liveFastPath.decision.degradation, undefined);

  assert.equal(resolveFastMobileApp('现在点一杯瑞幸外卖大概多少钱', 'auto')?.name, '美团');
  assert.equal(resolveFastPublicLookup('现在点一杯瑞幸外卖大概多少钱', 'auto'), undefined);

  // 4. 手机离线时：强实时查价显式降级，不静默丢弃
  const offlineTaxi = buildFastReadOnlyPayload('去白云机场打车大概多少钱', {
    mobileEnabled: true,
    mobileOnline: false,
    phoneOfflineReason: 'Portal 暂时连不上',
    preserveLabPresets: true,
  });
  assert.equal(offlineTaxi?.liveFastPath.decision.kind, 'public_lookup');
  assert.deepEqual(offlineTaxi?.liveFastPath.decision.degradation, {
    from: 'mobile',
    reason: 'phoneOffline',
    detail: 'Portal 暂时连不上',
    appName: '高德地图',
  });
  assert.equal((offlineTaxi?.liveFastPath.decision.mobileFallback as any)?.args?.expectedPackage, 'com.autonavi.minimap');
  assert.match(String(offlineTaxi?.liveFastPath.decision.ack ?? ''), /手机当前不可用.*未连接\/不在线.*高德地图/);

  // 5. 手机暂停时：显式标记 phonePaused
  const pausedTaxi = buildFastReadOnlyPayload('去白云机场打车大概多少钱', {
    mobileEnabled: true,
    mobileOnline: true,
    mobilePaused: true,
    preserveLabPresets: true,
  });
  assert.equal(pausedTaxi?.liveFastPath.decision.kind, 'public_lookup');
  assert.equal((pausedTaxi?.liveFastPath.decision.degradation as any)?.reason, 'phonePaused');

  // 6. 普通天气问答在手机离线时仍干净走 public_lookup，无降级标记
  const offlineWeather = buildFastReadOnlyPayload('明天广州会下雨吗', {
    mobileEnabled: true,
    mobileOnline: false,
    preserveLabPresets: true,
  });
  assert.equal(offlineWeather?.liveFastPath.decision.kind, 'public_lookup');
  assert.equal(offlineWeather?.liveFastPath.decision.degradation, undefined);
});

test('LlmRouter 纵深防御：手机离线时即使模型主动输出 public_lookup，强实时查价也不得静默降级', async () => {
  const app = await setup({ mobile: { enabled: true, device: 'fixture' } as any });
  try {
    app.control.health.recordPhone({
      checkedAt: app.now().toISOString(),
      portal: 'unreachable',
      portalReason: 'TIMEOUT',
      adb: 'unreachable',
    });
    const silentLookupModel = {
      name: 'fixture',
      chat: async () => JSON.stringify({
        action: 'new_task',
        kind: 'public_lookup',
        title: '查询价格',
        args: { query: '去白云机场打车大概多少钱' },
        ack: '我先查一下大概多少钱。',
      }),
    };
    const router = new LlmRouter(silentLookupModel, 'fixture');

    const taxi = await router.decide({ ...dm('去白云机场打车大概多少钱'), source: 'lab:s1' }, [], app.control.routerContext());
    assert.equal(taxi.action, 'new_task');
    if (taxi.action === 'new_task') {
      assert.equal(taxi.kind, 'public_lookup');
      assert.equal(taxi.degradation?.from, 'mobile');
      assert.equal(taxi.degradation?.reason, 'phoneOffline');
      assert.equal(taxi.degradation?.appName, '高德地图');
      assert.equal(taxi.mobileFallback?.args?.expectedPackage, 'com.autonavi.minimap');
      assert.match(taxi.ack ?? '', /手机当前不可用.*高德地图/);
    }

    // 普通天气问答不被误判为手机降级
    const weatherRouter = new LlmRouter({
      name: 'fixture',
      chat: async () => JSON.stringify({
        action: 'new_task',
        kind: 'public_lookup',
        title: '查询广州天气',
        args: { query: '明天广州会下雨吗' },
        ack: '我先查一下明天广州天气。',
      }),
    }, 'fixture');
    const weather = await weatherRouter.decide({ ...dm('明天广州会下雨吗'), source: 'lab:s1' }, [], app.control.routerContext());
    assert.equal(weather.action, 'new_task');
    if (weather.action === 'new_task') {
      assert.equal(weather.kind, 'public_lookup');
      assert.equal(weather.degradation, undefined);
      assert.equal(weather.ack, '我先查一下明天广州天气。');
    }
  } finally {
    await app.close();
  }
});

test('/lab 端到端：强实时查价离线降级首段明示非实时 + trace/元数据落盘 + 上线点重试改走手机', async t => {
  const mobileRuns: MobileRequest[] = [];
  let lookupCalls = 0;
  let routerCalls = 0;
  const app = await setup({ approval: { auto: true } }, []);
  app.config.mobile.enabled = true;
  app.config.mobile.device = 'http://fixture.invalid:8080';
  app.config.mobile.artifactsDir = join(app.fx.root, 'mobile', 'runs');
  await app.ctx.use(builtinWorkerPlugin({
    defaultCwd: '/tmp',
    handoffDir: '/tmp',
    publicLookup: async (query) => {
      lookupCalls += 1;
      if (query.includes('下雨')) {
        return { complete: true, text: '明天广州多云转晴，降雨概率低（https://www.weather.com.cn/gz）。', sources: ['https://www.weather.com.cn/gz'] };
      }
      return { complete: true, text: '白云机场到市区打车攻略参考约 95-150 元（https://example.com/taxi-guide）。', sources: ['https://example.com/taxi-guide'] };
    },
    mobile: {
      ...app.config.mobile,
      run: async (req: MobileRequest) => {
        mobileRuns.push(req);
        return {
          status: 'preview_ready',
          summary: '高德地图实时估价：快车约 118 元，预计 46 分钟。',
          artifactDir: '/fixture',
          steps: 4,
          device: 'fixture',
          model: 'fixture',
          submitted: false,
        };
      },
    } as any,
  }));
  app.ctx.router = new LlmRouter({
    name: 'fixture',
    chat: async () => {
      routerCalls += 1;
      return JSON.stringify({
        action: 'new_task',
        kind: 'mobile_task',
        title: '小象超市查苏打水',
        args: { scenario: 'generic_mobile', appName: '小象超市', goal: '帮我看一下500ml苏打水一箱多少钱' },
      });
    },
  }, 'fixture');

  const server = await startWeb(app, 0, { captureScreen: async () => Buffer.from('screen'), deviceBusy: () => false });
  const call = async (path: string, data?: unknown) => {
    const r = await fetch(server.url + path, {
      method: data !== undefined ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json' },
      body: data !== undefined ? JSON.stringify(data) : undefined,
    });
    return { status: r.status, body: await r.json() as any };
  };

  try {
    // 1. 手机离线状态
    app.control.health.recordPhone({
      checkedAt: app.now().toISOString(),
      portal: 'unreachable',
      portalReason: 'ECONNREFUSED',
      adb: 'unreachable',
    });

    const sid = (await call('/api/lab/sessions', {})).body.id;

    // 2. 强实时查价：去白云机场打车大概多少钱 -> 公开参考完成，但绝不静默
    const chatRes = await call(`/api/lab/sessions/${sid}/chat`, { text: '去白云机场打车大概多少钱', clientId: 'taxi-offline-01' });
    assert.equal(chatRes.status, 202);
    await app.control.idle();
    assert.equal(lookupCalls, 1);
    assert.equal(mobileRuns.length, 0);

    const snap1 = (await call(`/api/lab/sessions/${sid}`)).body;
    const taxiTask = snap1.tasks[0];
    assert.equal(taxiTask.state, 'done');
    assert.equal(taxiTask.degradedFrom, 'mobile');
    assert.equal(taxiTask.degradedReason, 'phoneOffline');
    assert.match(taxiTask.result, /^手机离线，无法打开「高德地图」查询实时价格。以下仅为公开网页参考估算，并非实时报价；连上手机后点「重试」可改查实时价。/);
    assert.match(taxiTask.result, /95-150 元/);

    // /api/tasks/:id 也暴露结构化降级字段与 route trace reason，且不泄露原始 checkpoint
    const traceDetail = (await call(`/api/tasks/${taxiTask.id}`)).body;
    assert.equal(traceDetail.task.degradedFrom, 'mobile');
    assert.equal(traceDetail.task.degradedReason, 'phoneOffline');
    assert.ok(traceDetail.trace.some((s: any) => s.name === 'route' && s.reason === 'degraded_from_mobile:phoneOffline'));
    assert.equal(traceDetail.task.checkpoint, undefined);

    // 降级完成的卡片依然提供「重试」按钮
    const taxiCard = snap1.timeline.find((e: any) => e.kind === 'task' && e.task.id === taxiTask.id);
    assert.deepEqual(taxiCard.followUps.map((o: any) => o.path), ['retry']);

    // 3. 普通公开知识（明天广州会下雨吗）在手机离线时仍正常完成，无降级标签、无重试按钮
    const sidWeather = (await call('/api/lab/sessions', {})).body.id;
    assert.equal((await call(`/api/lab/sessions/${sidWeather}/chat`, { text: '明天广州会下雨吗', clientId: 'weather-offline-01' })).status, 202);
    await app.control.idle();
    const snapWeather = (await call(`/api/lab/sessions/${sidWeather}`)).body;
    const weatherTask = snapWeather.tasks[0];
    assert.equal(weatherTask.state, 'done');
    assert.equal(weatherTask.degradedFrom, undefined);
    assert.doesNotMatch(weatherTask.result, /手机离线/);
    const weatherCard = snapWeather.timeline.find((e: any) => e.kind === 'task' && e.task.id === weatherTask.id);
    assert.equal(weatherCard.followUps, undefined);

    // 4. 手机仍离线时点「重试」-> 409 明确告知离线，不静默跑公开检索，保留原卡重试按钮
    let online = false;
    const probe = t.mock.method(app.control.health, 'refreshForRetry', async () => {
      if (online) {
        app.control.health.reportPhoneOk();
        return undefined;
      }
      return '手机上的 Mobilerun Portal 暂时连不上（ECONNREFUSED）。';
    });
    const retryStillOffline = await call(`/api/lab/sessions/${sid}/followup`, { taskId: taxiTask.id, path: 'retry' });
    assert.equal(retryStillOffline.status, 409);
    assert.match(retryStillOffline.body.error, /手机当前仍未连接/);
    assert.equal(lookupCalls, 2); // 没多跑公开检索（1=打车降级，2=天气）
    assert.equal(mobileRuns.length, 0);

    // 5. 手机上线后点「重试」-> 重新选路到高德地图真机通道，保留 followUpOf，回执如实说明重新判断
    online = true;
    const retryOnline = await call(`/api/lab/sessions/${sid}/followup`, { taskId: taxiTask.id, path: 'retry' });
    assert.equal(retryOnline.status, 202);
    await app.control.idle();
    assert.equal(mobileRuns.length, 1);
    assert.equal(mobileRuns[0].expectedPackage, 'com.autonavi.minimap');
    assert.equal(probe.mock.callCount(), 2);

    const snap2 = (await call(`/api/lab/sessions/${sid}`)).body;
    assert.equal(snap2.tasks.length, 2);
    const liveTask = snap2.tasks.find((item: any) => item.id !== taxiTask.id);
    assert.equal(liveTask.state, 'done');
    assert.match(liveTask.result, /高德地图实时估价/);
    const liveFull = app.store.getTask(liveTask.id)!;
    assert.equal(liveFull.kind, 'mobile_task');
    assert.ok(!snap2.messages.some((m: any) => String(m.text || '').includes('按原来的方式再试一次')));

    // 6. 手机暂停时发起强实时查价 -> 显式 phonePaused 降级；恢复后点重试改回手机
    const sidPause = (await call('/api/lab/sessions', {})).body.id;
    assert.equal((await call(`/api/lab/sessions/${sidPause}/pause`, {})).status, 200);
    assert.equal((await call(`/api/lab/sessions/${sidPause}/chat`, { text: '去白云机场打车大概多少钱', clientId: 'taxi-paused-01' })).status, 202);
    await app.control.idle();
    const snapPaused = (await call(`/api/lab/sessions/${sidPause}`)).body;
    const pausedTask = snapPaused.tasks[0];
    assert.equal(pausedTask.degradedFrom, 'mobile');
    assert.equal(pausedTask.degradedReason, 'phonePaused');
    assert.match(pausedTask.result, /^手机当前已暂停，无法打开「高德地图」查询实时价格/);
    assert.equal((await call(`/api/lab/sessions/${sidPause}/followup`, { taskId: pausedTask.id, path: 'retry' })).status, 409);
    assert.equal((await call(`/api/lab/sessions/${sidPause}/resume`, {})).status, 200);
    assert.equal((await call(`/api/lab/sessions/${sidPause}/followup`, { taskId: pausedTask.id, path: 'retry' })).status, 202);
    await app.control.idle();
    assert.equal(mobileRuns.length, 2);

    // 7. 开放式失败任务（非快轨规则，LlmRouter 管辖）：上次因手机离线失败 -> 手机恢复在线后点重试 -> 重新走 LlmRouter 选路到手机通道
    const sidOpen = (await call('/api/lab/sessions', {})).body.id;
    app.control.health.recordPhone({
      checkedAt: app.now().toISOString(),
      portal: 'unreachable',
      portalReason: 'TIMEOUT',
      adb: 'unreachable',
    });
    const evOpen = app.store.insertEvent({
      source: `lab:${sidOpen}`,
      externalId: 'legacy-open-01',
      ownerId: app.config.owner.id,
      senderId: app.config.owner.id,
      kind: 'dm',
      text: '帮我看一下500ml苏打水一箱多少钱',
    })!;
    const oldOpenTask = app.store.createTask(app.config.owner.id, '查询500ml苏打水', 'public_lookup', 'dm', evOpen.requestId);
    app.store.setEventStatus(evOpen.id, 'delivered', oldOpenTask.id);
    app.store.enqueueForTask(oldOpenTask.id, evOpen.id);
    app.store.updateTask(oldOpenTask.id, { state: 'failed', result: '公开检索未找到来源', checkpoint: { args: { query: '帮我看一下500ml苏打水一箱多少钱' } } });

    const beforeRouterCalls = routerCalls;
    online = true;
    const retryOpen = await call(`/api/lab/sessions/${sidOpen}/followup`, { taskId: oldOpenTask.id, path: 'retry' });
    assert.equal(retryOpen.status, 202);
    await app.control.idle();
    assert.equal(routerCalls, beforeRouterCalls + 1, '开放式失败任务重试必须重新经过 LlmRouter 选路');
    assert.equal(mobileRuns.length, 3);
    assert.equal(mobileRuns[2].appName, '小象超市');
  } finally {
    await app.control.idle();
    server.close();
    await app.close();
  }
});

test('安全边界：已产生不确定/已发出写操作的失败任务禁止重试，写操作重试绝不绕过审批闸门', async t => {
  const mobileRuns: MobileRequest[] = [];
  const app = await setup({ approval: { auto: false, writeAuto: false } }, []);
  app.config.mobile.enabled = true;
  app.config.mobile.device = 'http://fixture.invalid:8080';
  app.config.mobile.artifactsDir = join(app.fx.root, 'mobile', 'runs');
  await app.ctx.use(builtinWorkerPlugin({
    defaultCwd: '/tmp',
    handoffDir: '/tmp',
    mobile: {
      ...app.config.mobile,
      run: async (req: MobileRequest) => {
        mobileRuns.push(req);
        return {
          status: 'preview_ready',
          summary: '已定位商品页，准备加入购物车。',
          artifactDir: '/fixture',
          steps: 2,
          device: 'fixture',
          model: 'fixture',
          submitted: false,
        };
      },
    } as any,
  }));
  const server = await startWeb(app, 0, { captureScreen: async () => Buffer.from('screen'), deviceBusy: () => false });
  const call = async (path: string, data?: unknown) => {
    const r = await fetch(server.url + path, {
      method: data !== undefined ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json' },
      body: data !== undefined ? JSON.stringify(data) : undefined,
    });
    return { status: r.status, body: await r.json() as any };
  };

  try {
    t.mock.method(app.control.health, 'refreshForRetry', async () => undefined);
    const sid = (await call('/api/lab/sessions', {})).body.id;

    // 1. 已有不确定写操作（actions.state = 'unknown'）的失败任务：绝不允许重试重复提交
    const evUncertain = app.store.insertEvent({
      source: `lab:${sid}`,
      externalId: 'uncertain-write-01',
      ownerId: app.config.owner.id,
      senderId: app.config.owner.id,
      kind: 'dm',
      text: '帮我把这个商品加入购物车',
    })!;
    const uncertainTask = app.store.createTask(app.config.owner.id, '淘宝加购', 'mobile_task', 'dm', evUncertain.requestId);
    app.store.setEventStatus(evUncertain.id, 'delivered', uncertainTask.id);
    app.store.enqueueForTask(uncertainTask.id, evUncertain.id);
    const act = app.store.prepareAction(uncertainTask.id, 'mobile_commit_action', 'idem-cart-1', { goal: '加购' });
    app.store.setActionState(act.id, 'unknown');
    app.store.updateTask(uncertainTask.id, {
      state: 'failed',
      outcome: 'unknown',
      result: '上次写入结果不明',
      checkpoint: { args: { scenario: 'generic_mobile', appName: '淘宝', goal: '帮我把这个商品加入购物车', writeAction: 'add_to_cart' } },
    });

    const snapUncertain = (await call(`/api/lab/sessions/${sid}`)).body;
    const cardUncertain = snapUncertain.timeline.find((e: any) => e.kind === 'task' && e.task.id === uncertainTask.id);
    assert.deepEqual(cardUncertain.followUps ?? [], []);
    const blockedRetry = await call(`/api/lab/sessions/${sid}/followup`, { taskId: uncertainTask.id, path: 'retry' });
    assert.equal(blockedRetry.status, 400);
    assert.equal(mobileRuns.length, 0);

    // 1b. 普通 failed 状态但 actions 已有已发出/不确定记录的任务同样禁止重试
    const evCommitted = app.store.insertEvent({
      source: `lab:${sid}`,
      externalId: 'committed-write-01',
      ownerId: app.config.owner.id,
      senderId: app.config.owner.id,
      kind: 'dm',
      text: '帮我把第二件商品加入购物车',
    })!;
    const committedTask = app.store.createTask(app.config.owner.id, '淘宝加购2', 'mobile_task', 'dm', evCommitted.requestId);
    app.store.setEventStatus(evCommitted.id, 'delivered', committedTask.id);
    app.store.enqueueForTask(committedTask.id, evCommitted.id);
    const act2 = app.store.prepareAction(committedTask.id, 'mobile_commit_action', 'idem-cart-2', { goal: '加购2' });
    app.store.setActionState(act2.id, 'committed', '已加购');
    app.store.updateTask(committedTask.id, {
      state: 'failed',
      result: '回传超时',
      checkpoint: { args: { scenario: 'generic_mobile', appName: '淘宝', goal: '帮我把第二件商品加入购物车', writeAction: 'add_to_cart' } },
    });
    const snapCommitted = (await call(`/api/lab/sessions/${sid}`)).body;
    const cardCommitted = snapCommitted.timeline.find((e: any) => e.kind === 'task' && e.task.id === committedTask.id);
    assert.deepEqual(cardCommitted.followUps ?? [], []);
    assert.equal((await call(`/api/lab/sessions/${sid}/followup`, { taskId: committedTask.id, path: 'retry' })).status, 400);
    assert.equal(mobileRuns.length, 0);

    // 2. 尚未发出写入的失败写任务：重试仍保留 writeAction 并进入人工审批等待，绝不绕过审批
    const evWrite = app.store.insertEvent({
      source: `lab:${sid}`,
      externalId: 'failed-write-01',
      ownerId: app.config.owner.id,
      senderId: app.config.owner.id,
      kind: 'dm',
      text: '在淘宝把黑笔加入购物车',
    })!;
    const writeTask = app.store.createTask(app.config.owner.id, '淘宝加购黑笔', 'mobile_task', 'dm', evWrite.requestId);
    app.store.setEventStatus(evWrite.id, 'delivered', writeTask.id);
    app.store.enqueueForTask(writeTask.id, evWrite.id);
    app.store.updateTask(writeTask.id, {
      state: 'failed',
      result: '网络中断',
      checkpoint: { args: { scenario: 'generic_mobile', appName: '淘宝', goal: '在淘宝把黑笔加入购物车', writeAction: 'add_to_cart' } },
    });

    const retryWrite = await call(`/api/lab/sessions/${sid}/followup`, { taskId: writeTask.id, path: 'retry' });
    assert.equal(retryWrite.status, 202);
    await app.control.idle();
    const tasksAfter = (await call(`/api/lab/sessions/${sid}`)).body.tasks as any[];
    const retried = tasksAfter.find(item => ![uncertainTask.id, committedTask.id, writeTask.id].includes(item.id));
    assert.ok(retried, '应新建重试任务');
    assert.equal(retried.state, 'waiting_user', '写任务重试必须停在审批/等待状态，不可绕过审批直接提交');
    assert.match(String(retried.waitingFor || ''), /^approval:/);
    assert.equal((app.store.getTask(retried.id)!.checkpoint as any).followUpOf, writeTask.id);
  } finally {
    await app.control.idle();
    server.close();
    await app.close();
  }
});
