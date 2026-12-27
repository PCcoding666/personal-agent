import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ControlService } from '../src/control/service.ts';
import { Store, type Clock } from '../src/control/store.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { PluginContext } from '../src/core/plugin.ts';
import type { Task } from '../src/core/types.ts';
import { ConsoleChannel } from '../src/plugins/channels/index.ts';
import { Watchdog } from '../src/watchdog/watchdog.ts';

const ownerId = 'me';
const prompt = '手机暂时不可用，请连接后回复。';

function connect(store: Store, now: Clock) {
  const channel = new ConsoleChannel(false, false);
  const ctx = new PluginContext();
  ctx.channels.set(channel.name, channel);
  const control = new ControlService(ctx, store, { ...DEFAULT_CONFIG, channel: channel.name }, now);
  const watchdog = new Watchdog(control, store, DEFAULT_CONFIG.watchdog, now);
  return { channel, control, watchdog };
}

function mobileWait(store: Store, booking?: { target?: { date: string; time?: string }; goal?: string }): Task {
  const task = store.createTask(ownerId, '手机查询', 'mobile_task', 'dm');
  const checkpoint = booking
    ? { args: {
      scenario: 'meituan_booking',
      goal: booking.goal ?? '查询门店订位',
      bookingTarget: booking.target ? { restaurantQuery: '测试门店', ...booking.target } : undefined,
    } }
    : undefined;
  const waiting = store.updateTask(task.id, { state: 'waiting_user', waitingFor: 'question', checkpoint }, true);
  const questionId = store.queueMessage(ownerId, { type: 'question', taskId: task.id, text: prompt });
  store.markMessage(questionId, true);
  return waiting;
}

function queueLegacyReminder(store: Store, task: Task): void {
  store.queueMessage(ownerId, { type: 'text', taskId: task.id, text: `任务「${task.title}」还在等你处理（question）。` });
}

function reopenStore<T>(t: TestContext, now: Clock, seed: (store: Store) => T) {
  const dir = mkdtempSync(join(tmpdir(), 'pa-wait-reminder-'));
  const dbPath = join(dir, 'control.sqlite');
  let reopened: Store | undefined;
  t.after(() => {
    reopened?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const initial = new Store(dbPath, now);
  let data: T;
  try {
    data = seed(initial);
  } finally {
    initial.close();
  }
  reopened = new Store(dbPath, now);
  return { store: reopened, data };
}

test('drops a persisted legacy reminder when its task is cancelled and delivers ordinary task output', async (t) => {
  const now = () => new Date('2026-11-22T01:00:00Z');
  const { store, data: { task, output } } = reopenStore(t, now, (initial) => {
    const task = mobileWait(initial);
    const output = { type: 'text', taskId: task.id, text: '已读到门店营业时间。' };
    queueLegacyReminder(initial, task);
    initial.queueMessage(ownerId, output);
    initial.updateTask(task.id, { state: 'cancelled' }, true);
    return { task, output };
  });
  const { channel, control } = connect(store, now);
  const reply = { type: 'text', text: '收到你的新消息。' } as const;
  await control.send(ownerId, reply);

  assert.equal(store.getTask(task.id)?.state, 'cancelled');
  assert.deepEqual(channel.sent.map(({ msg }) => msg), [output, reply]);
  assert.deepEqual(store.unsentMessages(), []);
});

test('prunes expired and duplicate legacy reminders during recovery without sending queued messages', async (t) => {
  let clock = new Date('2026-11-22T01:00:00Z');
  const now = () => clock;
  const { store, data: { validTask, output, outputId } } = reopenStore(t, now, (initial) => {
    const validTask = mobileWait(initial);
    const expiringTask = mobileWait(initial, { target: { date: '2026-11-22', time: '12:00' } });
    clock = new Date('2026-11-22T03:01:00Z');
    queueLegacyReminder(initial, expiringTask);
    queueLegacyReminder(initial, validTask);
    queueLegacyReminder(initial, validTask);
    const output = { type: 'text', taskId: expiringTask.id, text: '已读到门店营业时间。' };
    const outputId = initial.queueMessage(ownerId, output);
    return { validTask, output, outputId };
  });
  const { channel, control } = connect(store, now);
  clock = new Date('2026-11-22T04:01:00Z');

  await control.recover();

  const pending = store.unsentMessages();
  assert.deepEqual(channel.sent, []);
  assert.deepEqual(pending.map(({ body }) => body.taskId), [validTask.id, output.taskId]);
  assert.deepEqual(pending.find(({ id }) => id === outputId)?.body, output);
});

test('replies to a persisted Weixin message before a valid legacy reminder during recovery', async (t) => {
  let clock = new Date('2026-11-22T01:00:00Z');
  const now = () => clock;
  const question = '现在是什么情况？';
  const { store, data: { waitingTask, approvalTask } } = reopenStore(t, now, (initial) => {
    const waitingTask = mobileWait(initial);
    const approvalTask = initial.createTask(ownerId, '另一个等审批的任务', 'run', 'dm');
    const approvalId = initial.createApproval(approvalTask.id, ownerId, '运行测试', {}, 60_000);
    initial.updateTask(approvalTask.id, { state: 'waiting_user', waitingFor: `approval:${approvalId}` }, true);
    clock = new Date('2026-11-22T03:01:00Z');
    queueLegacyReminder(initial, waitingTask);
    initial.insertEvent({ source: 'weixin', externalId: 'fresh-dm', kind: 'dm', ownerId, senderId: ownerId, text: question });
    return { waitingTask, approvalTask };
  });
  const { channel, control } = connect(store, now);
  control.ctx.router = { decide: async (event) => ({ action: 'reply', text: `收到：${event.text}` }) };

  await control.recover();

  const sent = channel.sent.map(({ msg }) => msg);
  const replyIndex = sent.findIndex(({ text }) => text === `收到：${question}`);
  const reminderIndex = sent.findIndex(({ taskId }) => taskId === waitingTask.id);
  assert.equal(sent.length, 3);
  assert.ok(sent.some(({ taskId, text }) => taskId === approvalTask.id && text.includes('已过期')));
  assert.ok(replyIndex >= 0 && reminderIndex > replyIndex, 'the fresh reply must precede the wait reminder');
  assert.deepEqual(store.unsentMessages(), []);
});

test('drops a legacy reminder belonging to an earlier question wait on the same task', async (t) => {
  let clock = new Date('2026-11-22T01:00:00Z');
  const now = () => clock;
  const store = new Store(':memory:', now);
  t.after(() => store.close());
  const { channel, control } = connect(store, now);
  const task = mobileWait(store);
  clock = new Date('2026-11-22T03:01:00Z');
  queueLegacyReminder(store, task);
  clock = new Date('2026-11-22T03:05:00Z');
  store.updateTask(task.id, { state: 'running', waitingFor: undefined }, true);
  store.updateTask(task.id, { state: 'waiting_user', waitingFor: 'question' }, true);

  await control.flushMessages();

  assert.deepEqual(channel.sent, []);
  assert.deepEqual(store.unsentMessages(), []);
});

for (const { label, booking, createdAt = '2026-11-20T16:05:00Z', expiredAt } of [
  { label: 'relative booking date and local time', booking: { target: { date: '明天', time: '18:30' } }, expiredAt: '2026-11-22T10:31:00Z' },
  { label: 'date-only booking at the end of the local day', booking: { target: { date: '2026-11-22' } }, expiredAt: '2026-11-22T16:00:00Z' },
  { label: 'time specified in a legacy booking goal', booking: { goal: '在美团查今晚18:00的订位' }, createdAt: '2026-11-22T01:00:00Z', expiredAt: '2026-11-22T10:01:00Z' },
]) {
  test(`drops legacy and fresh reminders after the ${label} expires`, async (t) => {
    let clock = new Date(createdAt);
    const now = () => clock;
    const store = new Store(':memory:', now);
    t.after(() => store.close());
    const { channel, control, watchdog } = connect(store, now);
    const task = mobileWait(store, booking);
    clock = new Date('2026-11-22T08:00:00Z');
    queueLegacyReminder(store, task);
    clock = new Date(expiredAt);

    await control.flushMessages();
    await watchdog.check();

    assert.deepEqual(channel.sent, []);
    assert.deepEqual(store.unsentMessages(), []);
  });
}

test('delivers one updated legacy reminder for a date-only booking that is still valid locally', async (t) => {
  let clock = new Date('2026-11-21T10:00:00Z');
  const now = () => clock;
  const store = new Store(':memory:', now);
  t.after(() => store.close());
  const { channel, control } = connect(store, now);
  const task = mobileWait(store, { target: { date: '2026-11-22' } });
  clock = new Date('2026-11-22T13:00:00Z');
  queueLegacyReminder(store, task);
  clock = new Date('2026-11-22T15:59:00Z');
  queueLegacyReminder(store, task);

  await control.flushMessages();

  assert.equal(channel.sent.length, 1);
  assert.ok(channel.sent[0].msg.text.includes(prompt));
  assert.doesNotMatch(channel.sent[0].msg.text, /\bquestion\b/);
  assert.deepEqual(store.unsentMessages(), []);
});

test('watchdog soft-closes stale non-approval waiting_user tasks after 24h and keeps history intact', async (t) => {
  let clock = new Date('2026-12-26T00:00:00Z');
  const now = () => clock;
  const store = new Store(':memory:', now);
  t.after(() => store.close());
  const { channel, control, watchdog } = connect(store, now);

  const manual = store.createTask(ownerId, '微信人工接管', 'mobile_task', 'dm');
  store.updateTask(manual.id, {
    state: 'waiting_user',
    waitingFor: 'question',
    checkpoint: { waitReason: 'manual_takeover', waitPrompt: '请在手机上完成操作', keepKey: 'manual-cp' },
  }, true);
  const manualTrace = control.trace.id(`task:${manual.id}`);
  control.trace.start(manualTrace, 'answer_wait', 'user_wait');
  const msgId = store.queueMessage(ownerId, { type: 'question', taskId: manual.id, text: '请在手机上完成操作' });
  store.markMessage(msgId, true);

  const verify = store.createTask(ownerId, '验证码待处理', 'mobile_task', 'dm');
  store.updateTask(verify.id, {
    state: 'waiting_user',
    waitingFor: 'question',
    checkpoint: { humanVerification: true, waitReason: 'human_verification', keepKey: 'verify-cp' },
  }, true);

  // Still under 24h: must remain waiting_user.
  clock = new Date('2026-12-26T23:00:00Z');
  const fresh = store.createTask(ownerId, '刚发起的提问', 'generic', 'dm');
  store.updateTask(fresh.id, { state: 'waiting_user', waitingFor: 'question', checkpoint: { waitPrompt: '请补充城市' } }, true);

  // Advance past 24h for manual & verify, while fresh is only 1h30m old.
  clock = new Date('2026-12-27T00:30:00Z');
  const findings = await watchdog.check();

  assert.ok(findings.some((f) => f.taskId === manual.id && f.issue === 'expired_waiting_user' && f.action === 'closed'));
  assert.ok(findings.some((f) => f.taskId === verify.id && f.issue === 'expired_waiting_user' && f.action === 'closed'));
  assert.equal(store.getTask(manual.id)?.state, 'cancelled');
  assert.equal(store.getTask(verify.id)?.state, 'cancelled');
  assert.equal((store.getTask(manual.id)?.checkpoint as any)?.keepKey, 'manual-cp');
  assert.equal((store.getTask(verify.id)?.checkpoint as any)?.keepKey, 'verify-cp');
  assert.equal(store.getTask(fresh.id)?.state, 'waiting_user');
  assert.deepEqual(store.activeTasks(ownerId).map((x) => x.id), [fresh.id]);
  // Messages and trace rows are preserved (no DELETE).
  const msgCount = (store.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE json_extract(body,'$.taskId')=?").get(manual.id) as { n: number }).n;
  assert.ok(msgCount >= 1);
  const waitSpan = store.db.prepare("SELECT status, reason_code, ended_at FROM execution_trace WHERE trace_id=? AND category='user_wait'").get(manualTrace) as any;
  assert.equal(waitSpan.status, 'cancelled');
  assert.equal(waitSpan.reason_code, 'wait_expired');
  assert.ok(waitSpan.ended_at);
  assert.equal(channel.sent.some((s) => s.msg.taskId === manual.id || s.msg.taskId === verify.id), false);
});

test('watchdog soft-closes waiting_user task whose booking window ended even within 24h', async (t) => {
  let clock = new Date('2026-12-27T02:00:00Z'); // 10:00 +08:00
  const now = () => clock;
  const store = new Store(':memory:', now);
  t.after(() => store.close());
  const { watchdog } = connect(store, now);
  const task = mobileWait(store, { target: { date: '2026-12-27', time: '12:00' } });

  clock = new Date('2026-12-27T04:05:00Z'); // 12:05 +08:00 -> booking window passed
  const findings = await watchdog.check();

  assert.ok(findings.some((f) => f.taskId === task.id && f.issue === 'expired_booking_wait' && f.action === 'closed'));
  const closed = store.getTask(task.id)!;
  assert.equal(closed.state, 'cancelled');
  assert.match(closed.result ?? '', /时间窗已过/);
  assert.ok((closed.checkpoint as any)?.args?.bookingTarget);
  assert.deepEqual(store.activeTasks(ownerId), []);
});
