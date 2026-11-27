import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setup } from './helpers.ts';
import { WeixinApi, WeixinChannel, WeixinState, weixinChannelPlugin, loginWithQr, parseCommand, formatOutbound, splitText, inboundText, type WeixinMessage } from '../src/plugins/channels/weixin.ts';
import { CompositeChannel } from '../src/plugins/channels/index.ts';
import { parseDecision } from '../src/router/router.ts';

/** 模拟微信 iLink 机器人接口：记录发出的消息，按脚本返回扫码状态。 */
function fakeApi(opts: { statuses?: object[] } = {}) {
  const sent: { to: string; text: string; context_token?: string; headers: Record<string, string> }[] = [];
  const inbox: WeixinMessage[] = [];
  const statuses = [...(opts.statuses ?? [])];
  let polls = 0;
  const fetchFn: typeof fetch = async (url, init) => {
    const u = String(url);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const reply = (o: object, status = 200) => new Response(JSON.stringify(o), { status });
    if (u.includes('/getupdates')) {
      polls++;
      assert.equal(headers.Authorization, 'Bearer tok-1');
      assert.equal(headers.AuthorizationType, 'ilink_bot_token');
      assert.equal(body.base_info.channel_version, '2.1.8');
      const msgs = inbox.splice(0);
      return reply({ ret: 0, msgs, get_updates_buf: `buf-${polls}`, longpolling_timeout_ms: 1 });
    }
    if (u.includes('/sendmessage')) {
      sent.push({ to: body.msg.to_user_id, text: body.msg.item_list[0].text_item.text, context_token: body.msg.context_token, headers });
      return reply({});
    }
    if (u.includes('/get_bot_qrcode')) return reply({ qrcode: 'qr-1', qrcode_img_content: 'https://example.test/qr/1' });
    if (u.includes('/get_qrcode_status')) return reply(statuses.shift() ?? { status: 'wait' });
    return reply({ error: u }, 404);
  };
  return { fetch: fetchFn, sent, inbox, polls: () => polls };
}

const OWNER_WX = 'wx-user-1@im.wechat';
let seq = 100;
function wxMsg(text: string, from = OWNER_WX): WeixinMessage {
  seq++;
  return { seq, message_id: seq, from_user_id: from, message_type: 1, create_time_ms: 1762160000000 + seq, item_list: [{ type: 1, text_item: { text } }], context_token: `ctx-${seq}` };
}

test('微信：扫码登录拿到凭证并落盘（0600）', async () => {
  const fake = fakeApi({ statuses: [{ status: 'wait' }, { status: 'scaned' }, { status: 'confirmed', bot_token: 'tok-1', ilink_bot_id: 'bot-1', ilink_user_id: OWNER_WX, baseurl: 'https://ilinkai.weixin.qq.com' }] });
  const urls: string[] = [];
  let scanned = 0;
  const account = await loginWithQr({ api: new WeixinApi({ fetch: fake.fetch }), onQr: (u) => void urls.push(u), onScanned: () => void scanned++, sleep: async () => {} });
  assert.deepEqual(urls, ['https://example.test/qr/1']);
  assert.equal(scanned, 1);
  assert.equal(account.token, 'tok-1');
  assert.equal(account.userId, OWNER_WX);
  const dir = mkdtempSync(join(tmpdir(), 'pa-wx-'));
  const state = new WeixinState(dir);
  state.saveAccount(account);
  assert.equal(JSON.parse(readFileSync(join(dir, 'account.json'), 'utf8')).botId, 'bot-1');
  if (process.platform !== 'win32') assert.equal(statSync(join(dir, 'account.json')).mode & 0o777, 0o600);
});

test('微信：只收本人消息；提问得到回复；审批卡发到微信，回「同意」才执行；无会话令牌时暂存', async () => {
  const fake = fakeApi();
  const dir = mkdtempSync(join(tmpdir(), 'pa-wx-'));
  new WeixinState(dir).saveAccount({ token: 'tok-1', baseUrl: 'https://ilinkai.weixin.qq.com', userId: OWNER_WX, botId: 'bot-1', savedAt: 'now' });
  const logs: string[] = [];
  const channel = new WeixinChannel({ stateDir: dir, fetch: fake.fetch, log: (m) => void logs.push(m), sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))) });
  assert.equal(channel.bound, true);
  const app = await setup({ channel: 'console+weixin' }, [weixinChannelPlugin(channel)]);
  assert.equal(app.config.channel, 'console+weixin');
  assert.ok(app.ctx.channels.get('console+weixin') instanceof CompositeChannel);
  await app.ingestor.scan();

  // 还没收到过微信消息：通知暂存，不报错；普通通知只留最近 3 条，内部回执（quiet）不进微信
  for (const t of ['旧通知 1', '旧通知 2', '旧通知 3', '提前的通知']) await app.control.send('me', { type: 'text', text: t });
  await app.control.send('me', { type: 'text', text: '登记回执', data: { quiet: true } });
  assert.equal(fake.sent.length, 0);
  assert.equal(app.channel.sent.length, 5); // 控制台渠道照常收到

  // 非本人消息直接丢弃
  await channel.handle(app.control, wxMsg('你好', 'someone-else@im.wechat'));
  await app.control.idle();
  assert.equal(fake.sent.length, 0);
  assert.ok(logs.some((l) => l.includes('丢弃非本人消息')));

  // 本人提问：进控制服务 → Router 回复 → 发回微信（带该条消息的 context_token），暂存的通知随后补发
  await channel.handle(app.control, wxMsg('我之前在哪调过 jambonz 的延迟？'));
  await app.control.idle();
  const answer = fake.sent.find((s) => s.text.includes('silence_duration_ms'));
  assert.ok(answer, '应把 Router 的回答发到微信');
  assert.equal(answer!.to, OWNER_WX);
  assert.match(answer!.context_token!, /^ctx-/);
  assert.ok(fake.sent.some((s) => s.text === '提前的通知'));
  assert.ok(!fake.sent.some((s) => s.text === '旧通知 1'));
  assert.ok(!fake.sent.some((s) => s.text === '登记回执'));
  assert.doesNotMatch(answer!.text, /\*\*/); // Markdown 标记已去掉
  assert.equal(JSON.parse(readFileSync(join(dir, 'context.json'), 'utf8'))[OWNER_WX], answer!.context_token);

  // 派任务：审批卡发到微信，未批准前不执行
  await channel.handle(app.control, wxMsg('让 codex 在 /tmp/demo 下把 README 的安装步骤补全'));
  await app.control.idle();
  const card = fake.sent.at(-1)!;
  assert.match(card.text, /【待审批】/);
  assert.match(card.text, /同意 appr_\w+/);
  assert.equal(app.codex.calls.length, 0);
  const apprId = card.text.match(/同意 (appr_\w+)/)![1];

  // 重复的消息 ID 被去重
  const dup = wxMsg(`同意 ${apprId}`);
  await channel.handle(app.control, dup);
  await app.control.idle();
  assert.equal(app.codex.calls.length, 1);
  assert.ok(fake.sent.some((s) => s.text === `已批准 ${apprId}`));
  assert.ok(fake.sent.some((s) => s.text.includes('已完成')), '任务结果应发回微信');
  await channel.handle(app.control, dup);
  await app.control.idle();
  assert.equal(app.codex.calls.length, 1);
  assert.match(fake.sent.at(-1)!.text, /已处理/);

  // 查看任务 / 帮助
  await channel.handle(app.control, wxMsg('任务'));
  assert.equal(fake.sent.at(-1)!.text, '没有进行中的任务');
  await channel.handle(app.control, wxMsg('帮助'));
  assert.match(fake.sent.at(-1)!.text, /同意 appr_xxx/);

  // 长轮询循环：收件箱里的消息被处理，游标落盘
  fake.inbox.push(wxMsg('LCT 导出 CSV 是怎么做的'));
  await channel.start(app.control);
  for (let i = 0; i < 50 && !fake.sent.some((s) => s.text.includes('DictWriter')); i++) await new Promise((r) => setTimeout(r, 5));
  await channel.stop();
  assert.ok(fake.sent.some((s) => s.text.includes('DictWriter')));
  assert.match(JSON.parse(readFileSync(join(dir, 'sync.json'), 'utf8')).get_updates_buf, /^buf-/);
  await app.close();
});

test('微信：命令解析、出站格式、分段、入站文本', () => {
  assert.deepEqual(parseCommand('同意 appr_12ab'), { type: 'approval', approvalId: 'appr_12ab', approve: true });
  assert.deepEqual(parseCommand('/reject appr_12ab'), { type: 'approval', approvalId: 'appr_12ab', approve: false });
  assert.deepEqual(parseCommand('回答 task_1 用 pytest 跑\n第二行'), { type: 'answer', taskId: 'task_1', text: '用 pytest 跑\n第二行' });
  assert.deepEqual(parseCommand('取消 task_1'), { type: 'cancel', taskId: 'task_1' });
  assert.equal(parseCommand('同意这个方案吧'), undefined);
  assert.equal(parseCommand('帮我同意一下'), undefined);
  assert.match(formatOutbound({ type: 'question', text: '**要用哪个目录**？', taskId: 'task_9' }), /【待回复】要用哪个目录？[\s\S]*回答 task_9/);
  assert.equal(formatOutbound({type:'question',text:'完成验证码后回复“好了”。',taskId:'task_9',data:{naturalReply:true}}),'完成验证码后回复“好了”。');
  assert.deepEqual(splitText('a'.repeat(10) + '\n' + 'b'.repeat(10), 12), ['a'.repeat(10), 'b'.repeat(10)]);
  assert.equal(inboundText({ item_list: [{ type: 3, voice_item: { text: '语音转的字' } }] }), '语音转的字');
  assert.match(inboundText({ item_list: [{ type: 2 }] }), /图片/);
});

test('Router 解析：action 写成任务类型视为 new_task；harness 事件的无效输出不回给用户', () => {
  const d = parseDecision('{"action":"follow_up","title":"跟进 codex 会话","subscribe":["codex:1"],"ack":"已登记"}', [], 'harness');
  assert.equal(d.action, 'new_task');
  assert.equal((d as any).kind, 'follow_up');
  assert.deepEqual((d as any).subscribe, ['codex:1']);
  assert.deepEqual(parseDecision('{"action":"whatever"}', [], 'harness'), { action: 'ignore', reason: 'router_output_invalid' });
  assert.match((parseDecision('{"action":"whatever"}', [], 'dm') as any).text, /没有给出有效结果/);
  assert.equal((parseDecision('纯文本回答', [], 'dm') as any).text, '纯文本回答');
});

test('微信暂存与接口接收回执可区分，组合渠道保留暂存状态', async () => {
  const fake=fakeApi(); const dir=mkdtempSync(join(tmpdir(),'pa-wx-receipt-'));
  new WeixinState(dir).saveAccount({token:'tok-1',baseUrl:'https://ilinkai.weixin.qq.com',userId:OWNER_WX,botId:'bot-1',savedAt:'now'});
  const channel=new WeixinChannel({stateDir:dir,fetch:fake.fetch});
  const composite=new CompositeChannel([channel]);
  assert.equal((await composite.send('me',{type:'text',text:'fixture'}) as any)?.status,'deferred');
});

test('微信 HTTP 200 业务拒绝不能记作发送成功', async () => {
  const api=new WeixinApi({fetch:async()=>new Response(JSON.stringify({ret:1,errcode:40014,errmsg:'fixture rejection'}),{status:200})});
  await assert.rejects(api.sendText('fixture','fixture','synthetic-token'),/40014|拒绝/);
});

test('有轨迹的微信回复无令牌时保留持久发件箱，收到本人消息后重试回执仍关联',async()=>{
 const fake=fakeApi();const dir=mkdtempSync(join(tmpdir(),'pa-wx-durable-'));
 new WeixinState(dir).saveAccount({token:'tok-1',baseUrl:'https://ilinkai.weixin.qq.com',userId:OWNER_WX,botId:'bot-1',savedAt:'now'});
 const channel=new WeixinChannel({stateDir:dir,fetch:fake.fetch});
 const app=await setup({channel:'console+weixin'},[weixinChannelPlugin(channel)]);
 try {
   const id=app.control.trace.id('fixture-message');
   await app.control.send('me',{type:'text',text:'tracked fixture'},id);
   assert.equal(app.store.unsentMessages().length,1);
   await channel.handle(app.control,wxMsg('你好'));
   await app.control.flushMessages();
   assert.equal(app.store.unsentMessages().length,0);
   assert.equal(fake.sent.filter(r=>r.text==='tracked fixture').length,1);
   const rows:any[]=app.store.db.prepare("SELECT * FROM execution_trace WHERE trace_id=? AND name='result_send'").all(id);
   assert.equal(rows[0].status,'waiting_user');
   assert.equal(rows.at(-1).reason_code,'channel_accepted');
   assert.equal(rows.at(-1).category,'retry');
 }finally{await app.close();}
});

test('微信恢复后，新消息先收到答复，同一次等待最多补发一条提醒', async () => {
  const fake = fakeApi();
  const dir = mkdtempSync(join(tmpdir(), 'pa-wx-reminder-'));
  const state = new WeixinState(dir);
  state.saveAccount({ token: 'tok-1', baseUrl: 'https://ilinkai.weixin.qq.com', userId: OWNER_WX, botId: 'bot-1', savedAt: 'now' });
  let unavailable = false;
  const channel = new WeixinChannel({
    stateDir: dir,
    fetch: async (url, init) => unavailable && String(url).includes('/sendmessage')
      ? new Response(JSON.stringify({ ret: 1, errcode: 40014 }), { status: 200 })
      : fake.fetch(url, init),
  });
  const app = await setup({ channel: 'console+weixin' }, [weixinChannelPlugin(channel)]);
  try {
    await channel.handle(app.control, wxMsg('你好'));
    fake.sent.length = 0;
    const title = '模拟手机查询';
    const task = app.store.createTask('me', title, 'mobile_task', 'dm');
    app.store.updateTask(task.id, {
      state: 'waiting_user',
      waitingFor: 'question',
      checkpoint: { waitPrompt: '手机暂时离线，请打开 Redmi 上的 Portal。' },
    }, true);

    unavailable = true;
    for (let cycle = 0; cycle < 3; cycle++) {
      app.advance(121);
      await app.watchdog.check();
    }
    const pendingBeforeRecovery = app.store.unsentMessages().filter(m => m.body.taskId === task.id);

    unavailable = false;
    await channel.handle(app.control, wxMsg('你好'));
    assert.equal(fake.sent.length, 2);
    assert.doesNotMatch(fake.sent[0].text, /模拟手机查询/);
    assert.match(fake.sent[1].text, /手机暂时离线，请打开 Redmi 上的 Portal/);
    assert.doesNotMatch(fake.sent[1].text, /question/);
    assert.equal(pendingBeforeRecovery.length, 1);
    assert.equal(app.store.unsentMessages().length, 0);
  } finally {
    await app.close();
  }
});

test('微信新消息正在路由时，定时刷新不会抢先补发旧提醒', async () => {
  const fake = fakeApi();
  const dir = mkdtempSync(join(tmpdir(), 'pa-wx-routing-reminder-'));
  new WeixinState(dir).saveAccount({ token: 'tok-1', baseUrl: 'https://ilinkai.weixin.qq.com', userId: OWNER_WX, botId: 'bot-1', savedAt: 'now' });
  const channel = new WeixinChannel({ stateDir: dir, fetch: fake.fetch });
  const app = await setup({ channel: 'console+weixin' }, [weixinChannelPlugin(channel)]);
  let enterRouter!: () => void;
  let releaseRouter!: () => void;
  const routerEntered = new Promise<void>(resolve => { enterRouter = resolve; });
  const routerReleased = new Promise<void>(resolve => { releaseRouter = resolve; });
  try {
    const task = app.store.createTask('me', '仍需处理的查询', 'mobile_task', 'dm');
    app.store.updateTask(task.id, { state: 'waiting_user', waitingFor: 'question' }, true);
    app.store.queueMessage('me', { type: 'text', taskId: task.id, text: `任务「${task.title}」还在等你处理（question）。` });
    const router = app.ctx.router!;
    router.decide = async () => {
      enterRouter();
      await routerReleased;
      return { action: 'reply', text: '新消息的回复' };
    };

    const processing = channel.handle(app.control, wxMsg('什么问题？'));
    await routerEntered;
    await app.control.flushMessages();
    const sentWhileRouting = fake.sent.map(record => record.text);
    releaseRouter();
    await processing;

    assert.deepEqual(sentWhileRouting, []);
    assert.equal(fake.sent[0].text, '新消息的回复');
    assert.match(fake.sent[1].text, /仍需处理的查询/);
    assert.equal(fake.sent.length, 2);
  } finally {
    releaseRouter();
    await app.close();
  }
});

test('微信私密收件的协议错误不带响应原文',async()=>{
 const secret='fake-private-payload';
 for(const status of [200,502]){
  const api=new WeixinApi({fetch:async()=>new Response(secret,{status})});
  await assert.rejects(api.getUpdates(''),error=>error instanceof Error && !error.message.includes(secret));
 }
});

/** 只模拟 sendmessage：可切换成「被拒绝」，并记录同时在途的请求数。 */
function flakySend() {
  const state = { reject: true, calls: 0, inflight: 0, maxInflight: 0, sent: [] as string[] };
  const fetchFn: typeof fetch = async (url, init) => {
    const u = String(url);
    if (!u.includes('/sendmessage')) return new Response(JSON.stringify({ ret: 0, msgs: [] }), { status: 200 });
    state.calls++; state.inflight++; state.maxInflight = Math.max(state.maxInflight, state.inflight);
    await new Promise((r) => setTimeout(r, 5));
    state.inflight--;
    if (state.reject) return new Response(JSON.stringify({ ret: -2, errmsg: 'fixture quota' }), { status: 200 });
    state.sent.push(JSON.parse(String(init?.body)).msg.item_list[0].text_item.text);
    return new Response('{}', { status: 200 });
  };
  return { state, fetchFn };
}

async function flakyApp() {
  const fake = flakySend();
  const dir = mkdtempSync(join(tmpdir(), 'pa-wx-retry-'));
  const st = new WeixinState(dir);
  st.saveAccount({ token: 'tok-1', baseUrl: 'https://ilinkai.weixin.qq.com', userId: OWNER_WX, botId: 'bot-1', savedAt: 'now' });
  st.saveContextToken(OWNER_WX, 'ctx-0');
  const channel = new WeixinChannel({ stateDir: dir, fetch: fake.fetchFn });
  const app = await setup({ channel: 'console+weixin' }, [weixinChannelPlugin(channel)]);
  return { app, channel, fake };
}

test('微信回传被拒：原因落库并写日志，按退避重试，不再每次都重发', async () => {
  const { app, fake } = await flakyApp();
  try {
    const id = app.control.trace.id('fixture-retry');
    await app.control.send('me', { type: 'text', text: '失败通知 A' }, id);
    let [row] = app.store.unsentMessages();
    assert.equal(row.attempts, 1);
    assert.match(row.lastError ?? '', /ret=-2.*fixture quota/);
    assert.equal(row.nextAttemptAt, new Date(app.now().getTime() + 30_000).toISOString());
    assert.ok(app.control.logLines.some((l) => l.includes(`消息 #${row.id} 发送失败`) && l.includes('ret=-2')));

    const calls = fake.state.calls;
    await app.control.flushMessages(); // 退避期内：不发
    assert.equal(fake.state.calls, calls);

    app.advance(1); // 过了 30 秒退避：定时器那一轮会重试，下次间隔翻倍
    await app.control.flushMessages();
    assert.equal(fake.state.calls, calls + 1);
    [row] = app.store.unsentMessages();
    assert.equal(row.attempts, 2);
    assert.equal(row.nextAttemptAt, new Date(app.now().getTime() + 60_000).toISOString());

    fake.state.reject = false;
    app.advance(2);
    await app.control.flushMessages();
    assert.deepEqual(fake.state.sent, ['失败通知 A']);
    assert.equal(app.store.unsentMessages().length, 0);
    const rows: any[] = app.store.db.prepare("SELECT reason_code FROM execution_trace WHERE trace_id=? AND name='result_send' ORDER BY started_at").all(id);
    assert.deepEqual(rows.map((r) => r.reason_code), ['channel_send_failed', 'channel_send_failed', 'channel_accepted']);
  } finally { await app.close(); }
});

test('本人发来新消息后立即补发积压，不等退避；并发补发不重复', async () => {
  const { app, channel, fake } = await flakyApp();
  try {
    await app.control.send('me', { type: 'text', text: '积压 1' }, app.control.trace.id('fixture-backlog-1'));
    await app.control.send('me', { type: 'text', text: '积压 2' }, app.control.trace.id('fixture-backlog-2'));
    assert.equal(app.store.unsentMessages().length, 2);

    fake.state.reject = false; // 微信重新放行；退避时间都还没到
    await channel.handle(app.control, wxMsg('你好'));
    assert.equal(app.store.unsentMessages().length, 0);
    assert.equal(fake.state.sent.filter((t) => t === '积压 1').length, 1);
    assert.equal(fake.state.sent.filter((t) => t === '积压 2').length, 1);
    assert.ok(fake.state.sent.indexOf('积压 1') < fake.state.sent.indexOf('积压 2'));

    fake.state.reject = true;
    await app.control.send('me', { type: 'text', text: '积压 3' }, app.control.trace.id('fixture-backlog-3'));
    fake.state.reject = false;
    fake.state.maxInflight = 0;
    await Promise.all([app.control.flushMessages({ force: true }), app.control.flushMessages({ force: true }), app.control.resumeOutbox()]);
    assert.equal(fake.state.sent.filter((t) => t === '积压 3').length, 1);
    assert.equal(fake.state.maxInflight, 1);
  } finally { await app.close(); }
});
