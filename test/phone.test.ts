import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, dm } from './helpers.ts';
import { builtinWorkerPlugin } from '../src/plugins/workers/builtin.ts';
import { buildPlan } from '../src/plugins/workers/phone.ts';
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
