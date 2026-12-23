import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, dm } from './helpers.ts';
import { builtinWorkerPlugin } from '../src/plugins/workers/builtin.ts';
import { buildAiCallerTask, buildPlan, mergeTranscriptLines, selectAiCallerDevice } from '../src/plugins/workers/phone.ts';
import { KeywordRouter } from '../src/router/router.ts';

/** 模拟 voice-bot 的电话工具接口（TOOL_API.md）。 */
function fakePhoneApi() {
  const calls: any[] = [];
  let status = 'dialing';
  const fetchFn: typeof fetch = async (url, init) => {
    const u = String(url);
    const reply = (o: object, code = 200) => new Response(JSON.stringify(o), { status: code });
    if (u.endsWith('/calls') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      if (body.mode !== 'inquire') return reply({ error: 'book_disabled' }, 400);
      calls.push(body);
      return reply({ call_id: `call-${calls.length}`, status: 'queued', dialer: 'mock' }, 202);
    }
    if (u.includes('/calls/call-')) {
      if (status === 'done') return reply({ call_id: 'call-1', status: 'done', result: { has_seat: true, conditions: '位子留十五分钟', summary: '餐厅确认今晚18:00有两位大厅座位。', duration_s: 33.5 }, recording: '/tmp/rec.wav' });
      return reply({ call_id: 'call-1', status });
    }
    return reply({ error: 'not_found' }, 404);
  };
  return { fetch: fetchFn, calls, setStatus: (s: string) => void (status = s) };
}

test('打电话：规则解析 → 审批 → 调电话接口 → 轮询到结果回报', async () => {
  const api = fakePhoneApi();
  const app = await setup({}, [
    builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs', phone: { baseUrl: 'http://127.0.0.1:8765', pollSec: 15, maxMinutes: 12, fetch: api.fetch } }),
  ]);
  await app.control.ingest(dm('帮我给测试粤菜馆打电话问今晚六点两位有没有位子，电话 020-1234-5678'));
  await app.control.idle();
  const task = app.store.activeTasks('me')[0];
  assert.equal(task.kind, 'phone_call');
  assert.equal(task.state, 'waiting_user');
  const card = app.last()!;
  assert.equal(card.type, 'approval_card');
  assert.match(card.text, /测试粤菜馆/);
  assert.match(card.text, /02012345678/);
  assert.match(card.text, /18:00/);
  assert.match(card.text, /2 位/);
  assert.match(card.text, /只问不订/);
  assert.equal(api.calls.length, 0);

  await app.control.command('me', { type: 'approval', approvalId: card.approvalId!, approve: true, cmdId: 'p1' });
  await app.control.idle();
  assert.equal(api.calls.length, 1);
  assert.equal(api.calls[0].phone, '02012345678');
  assert.equal(api.calls[0].party_size, 2);
  assert.equal(api.calls[0].mode, 'inquire');
  assert.match(app.channel.sent.map((s) => s.msg.text).join('\n'), /在打了/);
  assert.equal(app.store.getTask(task.id)!.state, 'waiting_event');

  // 还在通话：到点唤醒后继续等
  app.advance(1);
  app.control.wakeDue();
  await app.control.idle();
  assert.equal(app.store.getTask(task.id)!.state, 'waiting_event');
  assert.equal(api.calls.length, 1); // 不重拨

  api.setStatus('done');
  app.advance(1);
  app.control.wakeDue();
  await app.control.idle();
  assert.equal(app.store.getTask(task.id)!.state, 'done');
  const last = app.last()!;
  assert.match(last.text, /餐厅确认今晚18:00有两位/);
  assert.match(last.text, /条件：位子留十五分钟/);
  await app.close();
});

test('打电话：缺号码先问用户；计划校验', async () => {
  const api = fakePhoneApi();
  const app = await setup({}, [builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs', phone: { baseUrl: 'http://x', pollSec: 1, maxMinutes: 1, fetch: api.fetch } })]);
  await app.control.ingest(dm('帮我订个位，今晚八点半四个人，广州酒家'));
  await app.control.idle();
  const q = app.last()!;
  assert.equal(q.type, 'question');
  assert.match(q.text, /电话号码/);
  assert.equal(api.calls.length, 0);
  // 用户回答号码 → 计划补全 → 审批卡
  const task = app.store.activeTasks('me')[0];
  await app.control.command('me', { type: 'answer', taskId: task.id, text: '电话是 020-8888-8888', cmdId: 'a1' });
  await app.control.idle();
  const card = app.last()!;
  assert.equal(card.type, 'approval_card');
  assert.match(card.text, /广州酒家/);
  assert.match(card.text, /02088888888/);
  assert.equal(api.calls.length, 0);
  assert.deepEqual(buildPlan({ phone: '12' }).missing, '对方的电话号码');
  assert.deepEqual(buildPlan({ phone: '13800138000' }).missing, '要问什么（餐厅名，或这通电话的目的）');
  assert.equal(buildPlan({ phone: '+86 138 0013 8000', goal: '查套餐' }).plan!.phone, '+8613800138000');
  const d = await new KeywordRouter().decide(dm('给广州酒家打电话问明天晚上八点半四位有位吗，电话 02088888888'), [], { search: () => [], recentSessions: () => [], runners: () => [] });
  assert.equal(d.action, 'new_task');
  assert.deepEqual((d as any).args, { phone: '02088888888', restaurant: '广州酒家', goal: undefined, date: '明天', time: '20:30', party_size: 4 });
  await app.close();
});

/** 模拟 ai-caller 蓝牙 HFP 网关（/v1/console、/v1/management/:addr/connect、/v1/conversations、/transcript）。 */
function fakeAiCallerApi(opts?: { initiallyConnected?: boolean; dialStatus?: number; dialError?: string; failNetworkOnDial?: boolean }) {
  const dialed: any[] = [];
  const connects: string[] = [];
  let connected = opts?.initiallyConnected ?? false;
  let state = 'starting';
  let transcriptEvents: { role: string; text: string }[] = [
    { role: 'ai', text: '喂您好，想问下今晚六点' },
    { role: 'ai', text: '两位还有位子吗？' },
    { role: 'caller', text: '有的，大厅直接来就行。' },
  ];
  const devices = () => [{ address: 'AA:BB:CC:DD:EE:FF', name: 'Test Android', paired: true, connected, hfp: connected, recovering: false }];
  const reply = (o: object, code = 200) => new Response(JSON.stringify(o), { status: code });
  const fetchFn: typeof fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/v1/console')) return reply({ devices: devices() });
    if (u.includes('/v1/management/') && u.endsWith('/connect') && init?.method === 'POST') {
      connects.push(u);
      connected = true;
      return reply({ ok: true });
    }
    if (u.endsWith('/v1/conversations') && init?.method === 'POST') {
      if (opts?.failNetworkOnDial) throw new Error('socket hang up');
      if (opts?.dialStatus && opts.dialStatus >= 400) {
        return reply({ error: { code: opts.dialError ?? 'line_busy' } }, opts.dialStatus);
      }
      const body = JSON.parse(String(init.body));
      dialed.push(body);
      return reply({ id: `conv_${dialed.length}`, state: 'starting', address: body.address, number: body.number }, 201);
    }
    if (u.includes('/v1/conversations/conv_') && u.endsWith('/transcript')) {
      return reply({ conversationId: 'conv_1', state, events: transcriptEvents });
    }
    if (u.includes('/v1/conversations/conv_')) {
      return reply({
        id: 'conv_1',
        state,
        answeredAt: 1000,
        endedAt: state === 'ended' ? 1028.4 : null,
        error: state === 'failed' ? 'phone_disconnected' : null,
      });
    }
    return reply({ error: { code: 'not_found' } }, 404);
  };
  return {
    fetch: fetchFn,
    dialed,
    connects,
    setState: (s: string) => void (state = s),
    setTranscript: (events: { role: string; text: string }[]) => void (transcriptEvents = events),
  };
}

test('ai-caller 蓝牙网关：即使 approval.auto=true 仍强制审批 → 自动连接 HFP → 拨号 → 合并转写回报', async () => {
  const api = fakeAiCallerApi({ initiallyConnected: false });
  const phoneOpts = {
    baseUrl: 'http://127.0.0.1:8765',
    backend: 'ai-caller' as const,
    voice: 'marin',
    pollSec: 10,
    maxMinutes: 10,
    fetch: api.fetch,
  };
  const app = await setup({ approval: { auto: true }, phone: phoneOpts }, [
    builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs', phone: phoneOpts }),
  ]);
  await app.control.ingest(dm('帮我给测试粤菜馆打电话问今晚六点两位有没有位子，电话 020-1234-5678'));
  await app.control.idle();
  const task = app.store.activeTasks('me')[0];
  assert.equal(task.kind, 'phone_call');
  assert.equal(task.state, 'waiting_user');
  const card = app.last()!;
  assert.equal(card.type, 'approval_card');
  assert.equal(api.dialed.length, 0);

  await app.control.command('me', { type: 'approval', approvalId: card.approvalId!, approve: true, cmdId: 'bt1' });
  await app.control.idle();
  assert.equal(api.connects.length, 1);
  assert.equal(api.dialed.length, 1);
  assert.equal(api.dialed[0].address, 'AA:BB:CC:DD:EE:FF');
  assert.equal(api.dialed[0].number, '02012345678');
  assert.equal(api.dialed[0].voice, 'marin');
  assert.match(api.dialed[0].task.content, /只问不订/);
  assert.match(app.channel.sent.map((s) => s.msg.text).join('\n'), /蓝牙 HFP · Test Android/);
  assert.equal(app.store.getTask(task.id)!.state, 'waiting_event');

  // 通话中继续等待且绝不重拨
  api.setState('active');
  app.advance(1);
  app.control.wakeDue();
  await app.control.idle();
  assert.equal(app.store.getTask(task.id)!.state, 'waiting_event');
  assert.equal(api.dialed.length, 1);

  // 挂断后拉取转写并合并同说话人分片
  api.setState('ended');
  app.advance(1);
  app.control.wakeDue();
  await app.control.idle();
  assert.equal(app.store.getTask(task.id)!.state, 'done');
  const last = app.last()!;
  assert.match(last.text, /约 28 秒/);
  assert.match(last.text, /AI：喂您好，想问下今晚六点两位还有位子吗？/);
  assert.match(last.text, /对方：有的，大厅直接来就行。/);
  await app.close();
});

test('ai-caller 蓝牙网关：409 占线重试、503 预检清晰失败、网络中断进入 unknown 不重拨', async () => {
  // 1) 409 line_busy → waiting_event 稍后重试
  let busy = true;
  const baseApi = fakeAiCallerApi({ initiallyConnected: true });
  const busyFetch: typeof fetch = async (url, init) => {
    if (String(url).endsWith('/v1/conversations') && init?.method === 'POST' && busy) {
      busy = false;
      return new Response(JSON.stringify({ error: { code: 'line_busy' } }), { status: 409 });
    }
    return baseApi.fetch(url, init);
  };
  const app1 = await setup({}, [
    builtinWorkerPlugin({
      defaultCwd: '/tmp',
      handoffDir: '/tmp/pa-handoffs',
      phone: { baseUrl: 'http://127.0.0.1:8765', backend: 'ai-caller', pollSec: 5, maxMinutes: 5, fetch: busyFetch },
    }),
  ]);
  await app1.control.ingest(dm('给广州酒家打电话问今晚六点两位有位吗，电话 020-8888-8888'));
  await app1.control.idle();
  const card1 = app1.last()!;
  const task1 = app1.store.activeTasks('me')[0];
  await app1.control.command('me', { type: 'approval', approvalId: card1.approvalId!, approve: true, cmdId: 'bt2' });
  await app1.control.idle();
  assert.equal(app1.store.getTask(task1.id)!.state, 'waiting_event');
  assert.equal(baseApi.dialed.length, 0);
  app1.advance(1);
  app1.control.wakeDue();
  await app1.control.idle();
  assert.equal(baseApi.dialed.length, 1);
  await app1.close();

  // 2) 503 ai_provider_not_configured → 明确失败而非 unknown
  const precheckApi = fakeAiCallerApi({ initiallyConnected: true, dialStatus: 503, dialError: 'ai_provider_not_configured' });
  const app2 = await setup({}, [
    builtinWorkerPlugin({
      defaultCwd: '/tmp',
      handoffDir: '/tmp/pa-handoffs',
      phone: { baseUrl: 'http://127.0.0.1:8765', backend: 'ai-caller', pollSec: 5, maxMinutes: 5, fetch: precheckApi.fetch },
    }),
  ]);
  await app2.control.ingest(dm('给广州酒家打电话问今晚六点两位有位吗，电话 020-8888-8888'));
  await app2.control.idle();
  const card2 = app2.last()!;
  const task2 = app2.store.activeTasks('me')[0];
  await app2.control.command('me', { type: 'approval', approvalId: card2.approvalId!, approve: true, cmdId: 'bt3' });
  await app2.control.idle();
  assert.equal(app2.store.getTask(task2.id)!.state, 'failed');
  assert.notEqual(app2.store.getTask(task2.id)!.outcome, 'unknown');
  assert.match(app2.last()!.text, /未配置语音模型密钥/);
  await app2.close();

  // 3) POST 拨号期间网络断连 → outcome=unknown 绝不重拨
  const netErrApi = fakeAiCallerApi({ initiallyConnected: true, failNetworkOnDial: true });
  const app3 = await setup({}, [
    builtinWorkerPlugin({
      defaultCwd: '/tmp',
      handoffDir: '/tmp/pa-handoffs',
      phone: { baseUrl: 'http://127.0.0.1:8765', backend: 'ai-caller', pollSec: 5, maxMinutes: 5, fetch: netErrApi.fetch },
    }),
  ]);
  await app3.control.ingest(dm('给广州酒家打电话问今晚六点两位有位吗，电话 020-8888-8888'));
  await app3.control.idle();
  const card3 = app3.last()!;
  const task3 = app3.store.activeTasks('me')[0];
  await app3.control.command('me', { type: 'approval', approvalId: card3.approvalId!, approve: true, cmdId: 'bt4' });
  await app3.control.idle();
  assert.equal(app3.store.getTask(task3.id)!.outcome, 'unknown');
  assert.match(app3.last()!.text, /不会再次拨打/);
  await app3.close();
});

test('ai-caller 辅助函数：设备选择、任务构造与转写合并', () => {
  assert.match(selectAiCallerDevice([]).error!, /暂无已配对手机/);
  assert.equal(
    selectAiCallerDevice([
      { address: '11:22:33:44:55:66', name: 'Phone A', paired: true, connected: false },
      { address: 'AA:BB:CC:DD:EE:FF', name: 'Phone B', paired: true, connected: true },
    ]).device!.address,
    'AA:BB:CC:DD:EE:FF',
  );
  assert.equal(
    selectAiCallerDevice(
      [
        { address: '11:22:33:44:55:66', name: 'Phone A', paired: true, connected: true },
        { address: 'AA:BB:CC:DD:EE:FF', name: 'Phone B', paired: true, connected: true },
      ],
      'Phone A',
    ).device!.address,
    '11:22:33:44:55:66',
  );
  assert.match(
    selectAiCallerDevice([
      { address: '11:22:33:44:55:66', name: 'Phone A', paired: true, connected: false },
      { address: 'AA:BB:CC:DD:EE:FF', name: 'Phone B', paired: true, connected: false },
    ]).error!,
    /phone\.device/,
  );

  const task = buildAiCallerTask({ phone: '10000', goal: '查套餐余额', callee: '电信客服', context: '不要办新业务', mode: 'inquire' });
  assert.match(task.purpose, /电信客服/);
  assert.match(task.content, /只问不办/);
  assert.deepEqual(
    mergeTranscriptLines([
      { role: 'ai', text: '你' },
      { role: 'ai', text: '好' },
      { role: 'caller', text: '在的' },
      { role: 'ai', text: '  ' },
    ]),
    [
      { role: 'ai', text: '你好' },
      { role: 'caller', text: '在的' },
    ],
  );
});
