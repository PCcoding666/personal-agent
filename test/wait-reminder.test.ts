import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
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

function mobileWait(store: Store, bookingTarget?: { date: string; time?: string }): Task {
  const task = store.createTask(ownerId, '手机查询', 'mobile_task', 'dm');
  const checkpoint = bookingTarget
    ? { args: { scenario: 'meituan_booking', goal: '查询门店订位', bookingTarget: { restaurantQuery: '测试门店', ...bookingTarget } } }
    : undefined;
  const waiting = store.updateTask(task.id, { state: 'waiting_user', waitingFor: 'question', checkpoint }, true);
  const questionId = store.queueMessage(ownerId, { type: 'question', taskId: task.id, text: prompt });
  store.markMessage(questionId, true);
  return waiting;
}

function queueLegacyReminder(store: Store, task: Task): void {
  store.queueMessage(ownerId, { type: 'text', taskId: task.id, text: `任务「${task.title}」还在等你处理（question）。` });
}

test('drops a persisted legacy reminder when its task is cancelled and delivers ordinary task output', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-wait-reminder-'));
  const dbPath = join(dir, 'control.sqlite');
  const now = () => new Date('2026-11-22T01:00:00Z');
  const initial = new Store(dbPath, now);
  const task = mobileWait(initial);
  const output = { type: 'text', taskId: task.id, text: '已读到门店营业时间。' };
  queueLegacyReminder(initial, task);
  initial.queueMessage(ownerId, output);
  initial.updateTask(task.id, { state: 'cancelled' }, true);
  initial.close();

  const store = new Store(dbPath, now);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { channel, control } = connect(store, now);
  const reply = { type: 'text', text: '收到你的新消息。' } as const;
  await control.send(ownerId, reply);

  assert.equal(store.getTask(task.id)?.state, 'cancelled');
  assert.deepEqual(channel.sent.map(({ msg }) => msg), [output, reply]);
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

for (const { label, target, expiredAt } of [
  { label: 'relative booking date and local time', target: { date: '明天', time: '18:30' }, expiredAt: '2026-11-22T10:31:00Z' },
  { label: 'date-only booking at the end of the local day', target: { date: '2026-11-22' }, expiredAt: '2026-11-22T16:00:00Z' },
]) {
  test(`drops legacy and fresh reminders after the ${label} expires`, async (t) => {
    let clock = new Date('2026-11-20T16:05:00Z'); // November 21 in Asia/Shanghai
    const now = () => clock;
    const store = new Store(':memory:', now);
    t.after(() => store.close());
    const { channel, control, watchdog } = connect(store, now);
    const task = mobileWait(store, target);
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
  const task = mobileWait(store, { date: '2026-11-22' });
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
