// 收口强实时查价离线降级与「重试」重新选路体验（含盲审 5 项真坑端到端覆盖）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { setup, dm } from './helpers.ts';
import { startWeb } from '../src/web/server.ts';
import { builtinWorkerPlugin } from '../src/plugins/workers/builtin.ts';
import { LlmRouter } from '../src/router/router.ts';
import { buildFastReadOnlyPayload, resolveFastMobileApp, resolveFastPublicLookup } from '../src/web/live-fast-route.ts';
import { isMultiAppMobileQuery, resolveRetryMobileTarget } from '../src/web/lab-retry.ts';
import { detectRealtimeMobileIntent, formatDegradedAck, formatDegradedResult, formatDegradedFailure } from '../src/router/live-intent.ts';
import type { MobileRequest } from '../src/mobile/runtime.ts';

test('强实时查价快轨、日常口语覆盖与渠道/场景降级文案对齐', () => {
  // 1. 强实时意图覆盖：打车费（含口语）、外卖/饮品/即时零售价、到店排队/门店实时价
  assert.equal(detectRealtimeMobileIntent('去白云机场打车大概多少钱')?.appName, '高德地图');
  assert.equal(detectRealtimeMobileIntent('从珠江新城打车到广州南站要多少钱')?.appName, '高德地图');
  assert.equal(detectRealtimeMobileIntent('现在打个车去机场贵不贵')?.appName, '高德地图');
  assert.equal(detectRealtimeMobileIntent('现在点一杯瑞幸外卖大概多少钱')?.appName, '美团');
  assert.equal(detectRealtimeMobileIntent('点杯喜茶多少钱')?.appName, '美团');
  assert.equal(detectRealtimeMobileIntent('饿了么点一份麦当劳外卖多少钱')?.appName, '饿了么');
  assert.equal(detectRealtimeMobileIntent('盒马一箱苏打水现在多少钱')?.appName, '盒马');
  assert.equal(detectRealtimeMobileIntent('叮咚买菜鸡蛋现在多少钱')?.appName, '叮咚买菜');
  assert.equal(detectRealtimeMobileIntent('陶陶居现在排队多久')?.category, 'store_live');
  assert.equal(detectRealtimeMobileIntent('这家店团购多少钱')?.category, 'store_live');

  // 2. 普通公开知识、普通网购与写操作不误伤
  for (const nonRealtime of [
    '明天广州会下雨吗',
    '美元对人民币今天多少',
    '帮我查一下东方树叶500ml茉莉花茶在网上现在卖多少钱一瓶',
    '去白云机场买伴手礼大概多少钱',
    '去白云机场帮我打车下单',
    '帮我点杯喜茶下单',
    '帮我在美团给陶陶居取一个2人号',
    '帮我查一下今晚12306广州东到深圳的票价',
  ]) {
    assert.equal(detectRealtimeMobileIntent(nonRealtime), undefined, nonRealtime);
  }

  // 3. 在线走真机快轨
  const onlineTaxi = buildFastReadOnlyPayload('现在打个车去机场贵不贵', {
    mobileEnabled: true,
    mobileOnline: true,
    preserveLabPresets: true,
  });
  assert.equal(onlineTaxi?.liveFastPath.decision.kind, 'mobile_task');
  assert.equal((onlineTaxi?.liveFastPath.decision.args as any)?.appName, '高德地图');
  assert.equal(onlineTaxi?.liveFastPath.decision.degradation, undefined);

  assert.equal(resolveFastMobileApp('点杯喜茶多少钱', 'auto')?.name, '美团');
  assert.equal(resolveFastMobileApp('盒马一箱苏打水现在多少钱', 'auto')?.name, '盒马');
  assert.equal(resolveFastPublicLookup('点杯喜茶多少钱', 'auto'), undefined);

  // 4. 手机离线与暂停：显式结构化降级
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
    category: 'ride_price',
    targetKind: 'public_lookup',
    channel: 'lab',
  });
  assert.equal((offlineTaxi?.liveFastPath.decision.mobileFallback as any)?.args?.expectedPackage, 'com.autonavi.minimap');

  const pausedTaxi = buildFastReadOnlyPayload('去白云机场打车大概多少钱', {
    mobileEnabled: true,
    mobileOnline: true,
    mobilePaused: true,
    preserveLabPresets: true,
  });
  assert.equal((pausedTaxi?.liveFastPath.decision.degradation as any)?.reason, 'phonePaused');

  // 5. 普通天气问答离线仍干净走 public_lookup
  const offlineWeather = buildFastReadOnlyPayload('明天广州会下雨吗', {
    mobileEnabled: true,
    mobileOnline: false,
    preserveLabPresets: true,
  });
  assert.equal(offlineWeather?.liveFastPath.decision.kind, 'public_lookup');
  assert.equal(offlineWeather?.liveFastPath.decision.degradation, undefined);

  // 6. 渠道/意图/目标通道文案对齐
  const queueText = formatDegradedResult('门店参考信息', {
    from: 'mobile', reason: 'phoneOffline', appName: '美团', category: 'store_live', targetKind: 'public_lookup', channel: 'lab',
  });
  assert.match(queueText, /排队|门店实时状态/);
  assert.doesNotMatch(queueText, /并非实时报价/);
  assert.match(queueText, /点「重试」/);

  const weixinText = formatDegradedResult('参考约 110 元', {
    from: 'mobile', reason: 'phoneOffline', appName: '高德地图', category: 'ride_price', targetKind: 'public_lookup', channel: 'external',
  });
  assert.doesNotMatch(weixinText, /点「重试」/);
  assert.match(weixinText, /重新发我一次/);

  const computerText = formatDegradedResult('浏览器查询结果', {
    from: 'mobile', reason: 'phoneOffline', appName: '高德地图', category: 'ride_price', targetKind: 'computer_task', channel: 'lab',
  });
  assert.match(computerText, /云电脑浏览器参考结果/);
  assert.doesNotMatch(computerText, /公开网页参考估算/);

  const queueAck = formatDegradedAck({ from: 'mobile', reason: 'phoneOffline', appName: '美团', category: 'store_live' }, 'public_lookup');
  assert.match(queueAck, /排队|门店实时状态/);
  const extFail = formatDegradedFailure('超时', { from: 'mobile', reason: 'phoneOffline', appName: '高德地图', category: 'ride_price', targetKind: 'public_lookup', channel: 'external' });
  assert.doesNotMatch(extFail, /点「重试」/);
  assert.match(extFail, /重新发我一次/);
});

test('LlmRouter 纵深防御：离线/过期缓存下模型主动输出 public_lookup 也不静默，且按渠道区分文案', async () => {
  const app = await setup({ mobile: { enabled: true, device: 'fixture' } as any });
  try {
    app.control.health.recordPhone({
      checkedAt: new Date(app.now().getTime() - 15 * 60_000).toISOString(), // >10 分钟 stale 离线记录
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

    // 工作台来源 -> channel='lab'，带 mobileFallback
    const taxiLab = await router.decide({ ...dm('去白云机场打车大概多少钱'), source: 'lab:s1' }, [], app.control.routerContext());
    assert.equal(taxiLab.action, 'new_task');
    if (taxiLab.action === 'new_task') {
      assert.equal(taxiLab.kind, 'public_lookup');
      assert.equal(taxiLab.degradation?.from, 'mobile');
      assert.equal(taxiLab.degradation?.reason, 'phoneOffline');
      assert.equal(taxiLab.degradation?.channel, 'lab');
      assert.equal(taxiLab.mobileFallback?.args?.expectedPackage, 'com.autonavi.minimap');
    }

    // 微信来源 -> channel='external'，不诱导点不存在的重试按钮
    const taxiWx = await router.decide({ ...dm('去白云机场打车大概多少钱'), source: 'weixin' }, [], app.control.routerContext());
    assert.equal(taxiWx.action, 'new_task');
    if (taxiWx.action === 'new_task') {
      assert.equal(taxiWx.degradation?.channel, 'external');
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
      assert.equal(weather.degradation, undefined);
    }
  } finally {
    await app.close();
  }
});

test('防盲派探活：缓存过期（stale >10m）、刚重启（unknown）与探活超时均触发轻量探活并显式降级', async () => {
  const mobileRuns: MobileRequest[] = [];
  const app = await setup({ approval: { auto: true } }, []);
  app.config.mobile.enabled = true;
  app.config.mobile.device = 'http://fixture.invalid:8080';
  app.config.mobile.artifactsDir = join(app.fx.root, 'mobile', 'runs');
  await app.ctx.use(builtinWorkerPlugin({
    defaultCwd: '/tmp',
    handoffDir: '/tmp',
    publicLookup: async () => ({
      complete: true,
      text: '白云机场打车攻略参考约 95-150 元（https://example.com/taxi-guide）。',
      sources: ['https://example.com/taxi-guide'],
    }),
    mobile: {
      ...app.config.mobile,
      run: async (req: MobileRequest) => {
        mobileRuns.push(req);
        return { status: 'preview_ready', summary: '高德地图实时估价：118元', artifactDir: '/fixture', steps: 3, device: 'fixture', model: 'fixture', submitted: false };
      },
    } as any,
  }));
  app.ctx.router = new LlmRouter({
    name: 'fixture',
    chat: async () => JSON.stringify({ action: 'reply', text: 'unexpected' }),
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
    // 1. 服务刚重启（phoneHealth 为 unknown）+ 探活返回离线 -> 绝不盲派手机，直接显式离线降级
    let probeCalls = 0;
    let probeMode: 'offline' | 'online' | 'timeout' = 'offline';
    app.control.health.setProbe(async () => {
      probeCalls += 1;
      if (probeMode === 'timeout') {
        await new Promise((r) => setTimeout(r, 200));
      }
      if (probeMode === 'online') {
        return { checkedAt: app.now().toISOString(), portal: 'ok', adb: 'ok', accessibility: 'on' };
      }
      return { checkedAt: app.now().toISOString(), portal: 'unreachable', portalReason: 'ECONNREFUSED', adb: 'unreachable' };
    });

    const s1 = (await call('/api/lab/sessions', {})).body.id;
    assert.equal((await call(`/api/lab/sessions/${s1}/chat`, { text: '去白云机场打车大概多少钱', clientId: 'unknown-offline-01' })).status, 202);
    await app.control.idle();
    assert.equal(probeCalls, 1, '刚重启 unknown 态遇到强实时查询必须先做实时探活');
    assert.equal(mobileRuns.length, 0);
    const snap1 = (await call(`/api/lab/sessions/${s1}`)).body;
    assert.equal(snap1.tasks[0].degradedFrom, 'mobile');
    assert.equal(snap1.tasks[0].degradedReason, 'phoneOffline');

    // 2. 缓存曾显示在线但已超过 10 分钟（stale），实际手机已掉线 -> 必须重新探活并显式降级
    app.control.health.recordPhone({
      checkedAt: new Date(app.now().getTime() - 12 * 60_000).toISOString(),
      portal: 'ok',
      adb: 'ok',
      accessibility: 'on',
    });
    probeMode = 'offline';
    const s2 = (await call('/api/lab/sessions', {})).body.id;
    assert.equal((await call(`/api/lab/sessions/${s2}/chat`, { text: '现在打个车去机场贵不贵', clientId: 'stale-offline-01' })).status, 202);
    await app.control.idle();
    assert.equal(probeCalls, 2, 'stale 缓存遇到强实时查询必须重新探活');
    assert.equal(mobileRuns.length, 0);
    const snap2 = (await call(`/api/lab/sessions/${s2}`)).body;
    assert.equal(snap2.tasks[0].degradedFrom, 'mobile');
    assert.equal(snap2.tasks[0].degradedReason, 'phoneOffline');

    // 3. 探活本身超时（用极短 timeoutMs 模拟）-> 优雅落入 PROBE_TIMEOUT 离线态，不挂死
    const origTimeout = (app.control.health as any).probeTimeoutMs;
    (app.control.health as any).probeTimeoutMs = 40;
    app.control.health.recordPhone({
      checkedAt: new Date(app.now().getTime() - 15 * 60_000).toISOString(),
      portal: 'ok',
      adb: 'ok',
      accessibility: 'on',
    });
    probeMode = 'timeout';
    const s3 = (await call('/api/lab/sessions', {})).body.id;
    assert.equal((await call(`/api/lab/sessions/${s3}/chat`, { text: '点杯喜茶多少钱', clientId: 'probe-timeout-01' })).status, 202);
    await app.control.idle();
    (app.control.health as any).probeTimeoutMs = origTimeout;
    const snap3 = (await call(`/api/lab/sessions/${s3}`)).body;
    assert.equal(snap3.tasks[0].degradedFrom, 'mobile');
    assert.equal(snap3.tasks[0].degradedReason, 'phoneOffline');
    assert.equal(app.control.health.snapshotForRouter({ mobileEnabled: true, computerEnabled: false }).phoneHealth?.portalReason, 'PROBE_TIMEOUT');

    // 4. 探活确认恢复在线后，同一句直接走手机
    probeMode = 'online';
    app.control.health.recordPhone({
      checkedAt: new Date(app.now().getTime() - 12 * 60_000).toISOString(),
      portal: 'unreachable',
      adb: 'unreachable',
    });
    const s4 = (await call('/api/lab/sessions', {})).body.id;
    assert.equal((await call(`/api/lab/sessions/${s4}/chat`, { text: '去白云机场打车大概多少钱', clientId: 'stale-recovered-01' })).status, 202);
    await app.control.idle();
    assert.equal(mobileRuns.length, 1);
    assert.equal(mobileRuns[0].expectedPackage, 'com.autonavi.minimap');
  } finally {
    await app.control.idle();
    server.close();
    await app.close();
  }
});

test('/lab 端到端：强实时离线降级 + 假在线缓存重试先探活 + 探活超时优雅失败 + LlmRouter runtimeState 验真', async t => {
  const mobileRuns: MobileRequest[] = [];
  const observedRuntimeStates: Array<{ online?: boolean | 'unknown'; stale?: boolean }> = [];
  let lookupCalls = 0;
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
        return { complete: true, text: '明天广州多云转晴（https://www.weather.com.cn/gz）。', sources: ['https://www.weather.com.cn/gz'] };
      }
      return { complete: true, text: '参考区间约 95-150 元（https://example.com/guide）。', sources: ['https://example.com/guide'] };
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
    chat: async (_model, msgs) => {
      const userMsg = String(msgs.at(-1)?.content ?? '');
      const marker = '当前运行配置与实际执行器快照';
      const idx = userMsg.indexOf(marker);
      if (idx >= 0) {
        const jsonPart = userMsg.slice(userMsg.indexOf('{', idx));
        try {
          const parsed = JSON.parse(jsonPart);
          observedRuntimeStates.push({ online: parsed.phoneHealth?.online, stale: parsed.phoneHealth?.stale });
        } catch { /* ignore */ }
      }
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
    // 1. 手机离线态下问打车费 -> 显式降级 + trace + 元数据 + 降级完成态可重试
    app.control.health.recordPhone({
      checkedAt: app.now().toISOString(),
      portal: 'unreachable',
      portalReason: 'ECONNREFUSED',
      adb: 'unreachable',
    });
    const sid = (await call('/api/lab/sessions', {})).body.id;
    assert.equal((await call(`/api/lab/sessions/${sid}/chat`, { text: '去白云机场打车大概多少钱', clientId: 'taxi-offline-01' })).status, 202);
    await app.control.idle();
    assert.equal(lookupCalls, 1);
    assert.equal(mobileRuns.length, 0);

    const snap1 = (await call(`/api/lab/sessions/${sid}`)).body;
    const taxiTask = snap1.tasks[0];
    assert.equal(taxiTask.state, 'done');
    assert.equal(taxiTask.degradedFrom, 'mobile');
    assert.equal(taxiTask.degradedReason, 'phoneOffline');
    assert.match(taxiTask.result, /手机离线/);
    assert.match(taxiTask.result, /并非实时报价/);
    assert.match(taxiTask.result, /重试/);

    const traceDetail = (await call(`/api/tasks/${taxiTask.id}`)).body;
    assert.equal(traceDetail.task.degradedFrom, 'mobile');
    assert.equal(traceDetail.task.degradedReason, 'phoneOffline');
    assert.ok(traceDetail.trace.some((s: any) => s.name === 'route' && s.reason === 'degraded_from_mobile:phoneOffline'));
    assert.equal(traceDetail.task.checkpoint, undefined);

    const taxiCard = snap1.timeline.find((e: any) => e.kind === 'task' && e.task.id === taxiTask.id);
    assert.deepEqual(taxiCard.followUps.map((o: any) => o.path), ['retry']);

    // 2. 普通公开知识（明天广州会下雨吗）在手机离线时不受影响
    const sidWeather = (await call('/api/lab/sessions', {})).body.id;
    assert.equal((await call(`/api/lab/sessions/${sidWeather}/chat`, { text: '明天广州会下雨吗', clientId: 'weather-offline-01' })).status, 202);
    await app.control.idle();
    const snapWeather = (await call(`/api/lab/sessions/${sidWeather}`)).body;
    assert.equal(snapWeather.tasks[0].degradedFrom, undefined);
    assert.doesNotMatch(snapWeather.tasks[0].result, /手机离线/);
    assert.equal(snapWeather.timeline.find((e: any) => e.kind === 'task' && e.task.id === snapWeather.tasks[0].id).followUps, undefined);

    // 3. 探活异常/超时兜底：点击重试优雅返回 409，不崩溃、不静默重跑公开检索
    let probeOutcome: 'throw' | 'offline' | 'online' = 'throw';
    const probe = t.mock.method(app.control.health, 'refreshForRetry', async () => {
      if (probeOutcome === 'throw') throw new Error('probe_timeout');
      if (probeOutcome === 'offline') return '手机上的 Mobilerun Portal 暂时连不上（ECONNREFUSED）。';
      app.control.health.reportPhoneOk();
      return undefined;
    });
    const retryTimeout = await call(`/api/lab/sessions/${sid}/followup`, { taskId: taxiTask.id, path: 'retry' });
    assert.equal(retryTimeout.status, 409);
    assert.match(retryTimeout.body.error, /超时|未连接/);
    assert.equal(mobileRuns.length, 0);

    // 4. 手机仍离线时点重试 -> 409 明说离线
    probeOutcome = 'offline';
    const retryOffline = await call(`/api/lab/sessions/${sid}/followup`, { taskId: taxiTask.id, path: 'retry' });
    assert.equal(retryOffline.status, 409);
    assert.match(retryOffline.body.error, /未连接/);

    // 5. 手机上线后点重试 -> 重新选路到高德真机通道
    probeOutcome = 'online';
    assert.equal((await call(`/api/lab/sessions/${sid}/followup`, { taskId: taxiTask.id, path: 'retry' })).status, 202);
    await app.control.idle();
    assert.equal(mobileRuns.length, 1);
    assert.equal(mobileRuns[0].expectedPackage, 'com.autonavi.minimap');
    const snap2 = (await call(`/api/lab/sessions/${sid}`)).body;
    assert.ok(!snap2.messages.some((m: any) => String(m.text || '').includes('按原来的方式再试一次')));

    // 6. 缓存「假在线」场景：开放式失败任务在缓存仍显示 online=true 但手机实际已掉线时点重试
    //    必须先探活识破离线，并把刷新后的 online=false 传给 LlmRouter（不会盲派给手机！）
    const sidFalseOnline = (await call('/api/lab/sessions', {})).body.id;
    const evOpen1 = app.store.insertEvent({
      source: `lab:${sidFalseOnline}`,
      externalId: 'false-online-open-01',
      ownerId: app.config.owner.id,
      senderId: app.config.owner.id,
      kind: 'dm',
      text: '帮我看一下500ml苏打水一箱多少钱',
    })!;
    const openTask1 = app.store.createTask(app.config.owner.id, '查询苏打水', 'public_lookup', 'dm', evOpen1.requestId);
    app.store.setEventStatus(evOpen1.id, 'delivered', openTask1.id);
    app.store.enqueueForTask(openTask1.id, evOpen1.id);
    app.store.updateTask(openTask1.id, { state: 'failed', result: '公开检索失败', checkpoint: { args: { query: '帮我看一下500ml苏打水一箱多少钱' } } });

    app.control.health.reportPhoneOk(); // 假在线缓存
    probeOutcome = 'offline';           // 实际已掉线
    const beforeProbes = probe.mock.callCount();
    const beforeStates = observedRuntimeStates.length;
    assert.equal((await call(`/api/lab/sessions/${sidFalseOnline}/followup`, { taskId: openTask1.id, path: 'retry' })).status, 202);
    await app.control.idle();
    assert.equal(probe.mock.callCount(), beforeProbes + 1, '假在线缓存重试也必须先实时探活');
    assert.equal(observedRuntimeStates.length, beforeStates + 1);
    assert.equal(observedRuntimeStates.at(-1)?.online, false, '传给 LlmRouter 的 runtimeState 必须反映探活后的真实离线状态');
    assert.equal(mobileRuns.length, 1, '探活发现离线后绝不能盲派手机');
    const snapFalseOnline = (await call(`/api/lab/sessions/${sidFalseOnline}`)).body;
    const retriedDegraded = snapFalseOnline.tasks.find((item: any) => item.id !== openTask1.id);
    assert.equal(retriedDegraded.degradedFrom, 'mobile');
    assert.equal(retriedDegraded.degradedReason, 'phoneOffline');

    // 7. 手机真正恢复在线后再点重试 -> LlmRouter 拿到刷新后的 online=true 并选路到小象超市手机通道
    probeOutcome = 'online';
    assert.equal((await call(`/api/lab/sessions/${sidFalseOnline}/followup`, { taskId: retriedDegraded.id, path: 'retry' })).status, 202);
    await app.control.idle();
    assert.equal(mobileRuns.length, 2);
    assert.equal(mobileRuns[1].appName, '小象超市');
  } finally {
    await app.control.idle();
    server.close();
    await app.close();
  }
});

test('语音工作台 /api/live/tool dispatch_task：离线、暂停与缓存过期均显式降级或先探活，不盲派手机', async () => {
  const mobileRuns: MobileRequest[] = [];
  const app = await setup({ web: { port: 0, localAdmin: true }, weixin: { enabled: false, tokenSource: 'own' }, approval: { auto: true } }, []);
  app.config.mobile.enabled = true;
  app.config.mobile.device = 'http://fixture.invalid:8080';
  app.config.mobile.artifactsDir = join(app.fx.root, 'mobile', 'runs');
  await app.ctx.use(builtinWorkerPlugin({
    defaultCwd: '/tmp',
    handoffDir: '/tmp',
    publicLookup: async () => ({
      complete: true,
      text: '白云机场打车参考区间 100-150 元（https://example.com/taxi）。',
      sources: ['https://example.com/taxi'],
    }),
    mobile: {
      ...app.config.mobile,
      run: async (req: MobileRequest) => {
        mobileRuns.push(req);
        return { status: 'preview_ready', summary: '高德实时估价 115 元', artifactDir: '/fixture', steps: 2, device: 'fixture', model: 'fixture', submitted: false };
      },
    } as any,
  }));
  const server = await startWeb(app, 0, { captureScreen: async () => Buffer.from('screen'), deviceBusy: () => false });
  const postLive = async (path: string, payload: object) => {
    const r = await fetch(`${server.url}/api/live/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return r.json() as Promise<any>;
  };

  try {
    // 1. 语音入口：手机明确离线 -> 显式降级，不派手机
    const s1 = (await postLive('sessions', { title: '语音离线测试' })).session.id;
    app.control.health.recordPhone({ checkedAt: app.now().toISOString(), portal: 'unreachable', portalReason: 'TIMEOUT', adb: 'unreachable' });
    const d1 = await postLive('tool', { sessionId: s1, name: 'dispatch_task', arguments: { goal: '去白云机场打车大概多少钱', target: 'auto' } });
    assert.equal(d1.result.ok, true);
    await app.control.idle();
    assert.equal(mobileRuns.length, 0);
    const t1 = app.store.db.prepare('SELECT * FROM tasks ORDER BY rowid DESC LIMIT 1').get() as any;
    assert.equal(t1.kind, 'public_lookup');
    assert.equal(JSON.parse(t1.checkpoint).degradation.reason, 'phoneOffline');
    assert.match(t1.result, /并非实时报价/);

    // 2. 语音入口：手机暂停 -> 显式 phonePaused 降级
    const s2 = (await postLive('sessions', { title: '语音暂停测试' })).session.id;
    app.control.health.reportPhoneOk();
    await fetch(`${server.url}/api/lab/sessions/${s2}/pause`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const d2 = await postLive('tool', { sessionId: s2, name: 'dispatch_task', arguments: { goal: '点杯喜茶多少钱', target: 'auto' } });
    assert.equal(d2.result.ok, true);
    await app.control.idle();
    assert.equal(mobileRuns.length, 0);
    const t2 = app.store.db.prepare('SELECT * FROM tasks ORDER BY rowid DESC LIMIT 1').get() as any;
    assert.equal(t2.kind, 'public_lookup');
    assert.equal(JSON.parse(t2.checkpoint).degradation.reason, 'phonePaused');
    await fetch(`${server.url}/api/lab/sessions/${s2}/resume`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });

    // 3. 语音入口：缓存过期（stale >10m）-> 先探活，确认离线则降级，确认在线则派手机
    let liveOnline = false;
    let liveProbes = 0;
    app.control.health.setProbe(async () => {
      liveProbes += 1;
      return liveOnline
        ? { checkedAt: app.now().toISOString(), portal: 'ok', adb: 'ok', accessibility: 'on' }
        : { checkedAt: app.now().toISOString(), portal: 'unreachable', portalReason: 'ECONNREFUSED', adb: 'unreachable' };
    });
    const s3 = (await postLive('sessions', { title: '语音过期探活' })).session.id;
    app.control.health.recordPhone({ checkedAt: new Date(app.now().getTime() - 12 * 60_000).toISOString(), portal: 'ok', adb: 'ok', accessibility: 'on' });
    await postLive('tool', { sessionId: s3, name: 'dispatch_task', arguments: { goal: '去白云机场打车大概多少钱', target: 'auto' } });
    await app.control.idle();
    assert.equal(liveProbes, 1);
    assert.equal(mobileRuns.length, 0);

    liveOnline = true;
    app.control.health.recordPhone({ checkedAt: new Date(app.now().getTime() - 12 * 60_000).toISOString(), portal: 'unreachable', adb: 'unreachable' });
    const s4 = (await postLive('sessions', { title: '语音恢复在线' })).session.id;
    await postLive('tool', { sessionId: s4, name: 'dispatch_task', arguments: { goal: '去白云机场打车大概多少钱', target: 'auto' } });
    await app.control.idle();
    assert.equal(liveProbes, 2);
    assert.equal(mobileRuns.length, 1);
    assert.equal(mobileRuns[0].expectedPackage, 'com.autonavi.minimap');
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
    assert.equal((await call(`/api/lab/sessions/${sid}/followup`, { taskId: uncertainTask.id, path: 'retry' })).status, 400);
    assert.equal(mobileRuns.length, 0);

    // 1b. 普通 failed 状态但 actions 已有已发出写记录的任务同样禁止重试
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

test('PR#126-P2: 跨 App 比价重试不误落单 App 恢复路径而交回完整 Router，单 App 恢复保持正常', async t => {
  const mobileRuns: MobileRequest[] = [];
  const routerSeen: string[] = [];
  const app = await setup({ approval: { auto: true } }, []);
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
          summary: '跨 App 比价完成',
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
    chat: async (_model: string, msgs: Array<{ role: string; content: string }>) => {
      const user = msgs.at(-1)?.content ?? '';
      routerSeen.push(user);
      return JSON.stringify({
        action: 'new_task',
        kind: 'mobile_task',
        title: '对比美团和饿了么麦当劳外卖',
        args: {
          scenario: 'generic_mobile',
          appName: '美团',
          expectedPackage: 'com.sankuai.meituan',
          switchAppNames: ['饿了么'],
          goal: '分别在美团和饿了么对比一份麦当劳外卖价格（只读查询，不下单）',
        },
        ack: '已规划跨 App 比价任务（美团 + 饿了么）。',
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
    t.mock.method(app.control.health, 'refreshForRetry', async () => {
      app.control.health.reportPhoneOk();
      return undefined;
    });
    const sid = (await call('/api/lab/sessions', {})).body.id;

    const createFailedLookup = (extId: string, text: string) => {
      const ev = app.store.insertEvent({
        source: `lab:${sid}`,
        externalId: extId,
        ownerId: app.config.owner.id,
        senderId: app.config.owner.id,
        kind: 'dm',
        text,
      })!;
      const task = app.store.createTask(app.config.owner.id, `查询：${text.slice(0, 12)}`, 'public_lookup', 'dm', ev.requestId);
      app.store.setEventStatus(ev.id, 'delivered', task.id);
      app.store.enqueueForTask(task.id, ev.id);
      app.store.updateTask(task.id, { state: 'failed', result: '公开检索失败', checkpoint: { args: { query: text } } });
      return task;
    };

    // 1. 多 App 对比与跨平台比价：绝不能被单 App 确定性恢复截胡
    const compareText = '对比美团和饿了么点一份麦当劳外卖多少钱';
    const compareTask = createFailedLookup('cross-app-retry-01', compareText);
    assert.equal(
      resolveRetryMobileTarget(app, sid, compareTask.id, compareText, { isLlmRouter: true }),
      undefined,
      '跨 App 比价不能被拉进单 App 美团恢复路径',
    );
    const crossPlatformText = '跨平台比价点一杯瑞幸外卖多少钱';
    const crossPlatformTask = createFailedLookup('cross-app-retry-02', crossPlatformText);
    assert.equal(
      resolveRetryMobileTarget(app, sid, crossPlatformTask.id, crossPlatformText, { isLlmRouter: true }),
      undefined,
      '跨平台比价请求应交回完整 Router',
    );

    // 端到端重试：必须走完整 Router 并保留 switchAppNames=['饿了么']
    const retryRes = await call(`/api/lab/sessions/${sid}/followup`, { taskId: compareTask.id, path: 'retry' });
    assert.equal(retryRes.status, 202);
    await app.control.idle();
    assert.equal(routerSeen.length, 1, '跨 App 比价重试必须经过完整 Router 规划');
    assert.equal(mobileRuns.length, 1);
    assert.deepEqual(mobileRuns[0].switchAppNames, ['饿了么']);

    // 2. 单 App 强实时查询：仍正常命中单 App 确定性恢复
    const singleText = '饿了么点一份麦当劳外卖多少钱';
    const singleTask = createFailedLookup('single-app-retry-01', singleText);
    const singleTarget = resolveRetryMobileTarget(app, sid, singleTask.id, singleText, { isLlmRouter: true });
    assert.ok(singleTarget, '单 App 外卖查价仍应正常恢复');
    assert.equal(singleTarget.source, 'reroute_rule');
    assert.equal(singleTarget.fallback.args.expectedPackage, 'me.ele');

    // 3. P2-6 双向误判修复：淘宝+闲鱼（来自 KNOWN_APPS）必须判多 App；“拼多多 App”绝不能被“多 App”误杀
    const taobaoXianyuText = '淘宝和闲鱼比一下 iPhone 16 哪边便宜';
    const taobaoXianyuTask = createFailedLookup('cross-app-retry-03', taobaoXianyuText);
    assert.equal(isMultiAppMobileQuery(taobaoXianyuText), true, '淘宝和闲鱼必须识别为多 App 比价');
    assert.equal(
      resolveRetryMobileTarget(app, sid, taobaoXianyuTask.id, taobaoXianyuText, { isLlmRouter: true }),
      undefined,
      '淘宝和闲鱼比价不能落入单 App 淘宝恢复路径',
    );

    const pddText = '帮我查拼多多 App 上这款手机的价格';
    const pddTask = createFailedLookup('single-app-retry-02', pddText);
    assert.equal(isMultiAppMobileQuery(pddText), false, '“拼多多 App”不能因“多 App”误判为多 App');
    assert.equal(isMultiAppMobileQuery('拼多多平台上这款耳机多少钱'), false);
    assert.equal(isMultiAppMobileQuery('携程旅行查一下明天酒店价格'), false);
    const pddTarget = resolveRetryMobileTarget(app, sid, pddTask.id, pddText, { isLlmRouter: true });
    assert.ok(pddTarget, '拼多多 App 单 App 查询应正常命中确定性恢复');
    assert.equal(pddTarget.fallback.args.expectedPackage, 'com.xunmeng.pinduoduo');

    // 4. R2-6：京东+天猫、京东+苏宁易购识别为多 App；“美团上这家店的用户点评怎么样”不被“用户点评”误判为大众点评
    for (const multiText of [
      '帮我比一下京东和天猫这款手机的价格',
      '帮我在京东和苏宁易购比一下这台冰箱的价格',
      '美团和点评对比一下陶陶居排队多久',
    ]) {
      assert.equal(isMultiAppMobileQuery(multiText), true, `应识别为多 App：${multiText}`);
    }
    const jdTmallTask = createFailedLookup('cross-app-retry-04', '帮我比一下京东和天猫这款手机的价格');
    assert.equal(resolveRetryMobileTarget(app, sid, jdTmallTask.id, '帮我比一下京东和天猫这款手机的价格', { isLlmRouter: true }), undefined);
    const meituanReviewText = '美团上这家店的用户点评怎么样';
    const meituanReviewTask = createFailedLookup('single-app-retry-03', meituanReviewText);
    assert.equal(isMultiAppMobileQuery(meituanReviewText), false, '“用户点评”不能误判为大众点评 App');
    const meituanReviewTarget = resolveRetryMobileTarget(app, sid, meituanReviewTask.id, meituanReviewText, { isLlmRouter: true });
    assert.ok(meituanReviewTarget, '美团单 App 查用户点评应正常命中美团恢复');
    assert.equal(meituanReviewTarget.fallback.args.expectedPackage, 'com.sankuai.meituan');

    // 5. R3-5：在线会话直接发“京东和天猫/京东和苏宁易购”比价时，首发快轨绝不锁死单 App，手机失败后重试也必须走 Router
    for (const multiText of [
      '帮我比一下京东和天猫这款手机的价格',
      '帮我在京东和苏宁易购比一下这台冰箱的价格',
    ]) {
      assert.equal(resolveFastMobileApp(multiText, 'auto'), undefined, `首发快轨不能锁死单 App：${multiText}`);
      assert.equal(
        buildFastReadOnlyPayload(multiText, { mobileEnabled: true, mobileOnline: true }),
        undefined,
        `buildFastReadOnlyPayload 必须交回 Router：${multiText}`,
      );
    }

    // 模拟已落成单 App mobile_task 的多 App 比价失败任务 -> 点击 /lab followup 重试必须走 reroute=true 交给 LlmRouter
    const multiGoal = '帮我比一下京东和天猫这款手机的价格';
    const ev = app.store.insertEvent({
      source: `lab:${sid}`, externalId: 'r3-5-mobile-origin', ownerId: app.config.owner.id, kind: 'dm', senderId: app.config.owner.id, text: multiGoal,
    })!;
    const failedMobile = app.store.createTask(app.config.owner.id, '京东查价', 'mobile_task', 'dm', ev.requestId);
    app.store.setEventStatus(ev.id, 'delivered', failedMobile.id);
    app.store.enqueueForTask(failedMobile.id, ev.id);
    app.store.updateTask(failedMobile.id, {
      state: 'failed',
      result: '查价失败',
      checkpoint: { args: { scenario: 'generic_mobile', appName: '京东', expectedPackage: 'com.jingdong.app.mall', goal: multiGoal } },
    });
    app.ctx.router = new LlmRouter({
      name: 'fake-r3-5',
      async chat() {
        return JSON.stringify({
          action: 'new_task',
          kind: 'mobile_task',
          title: '京东和天猫比价',
          args: { scenario: 'generic_mobile', appName: '京东', switchAppNames: ['天猫'], goal: multiGoal },
          ack: '正在京东和天猫比价。',
        });
      },
    }, 'fake-model');
    app.config.mobile = { ...app.config.mobile, enabled: true, device: 'http://127.0.0.1:9999' };
    app.control.health.refreshForRetry = async () => undefined;

    const retryResp = await fetch(`${server.url}/api/lab/sessions/${sid}/followup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: failedMobile.id, path: 'retry' }),
    });
    assert.equal(retryResp.status, 202);
    const followEv = app.store.getEventByExternalId(`lab:${sid}`, `followup-${failedMobile.id}`);
    assert.equal((followEv?.payload as any)?.followUp?.reroute, true, '多 App 失败手机任务重试必须走 Router 重规划（reroute=true）');
  } finally {
    await app.control.idle();
    server.close();
    await app.close();
  }
});
