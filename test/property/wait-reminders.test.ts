// 属性测试 b：等待提醒的去重与失效（#5）。
// 锚点：test/wait-reminder.test.ts（复用其 Store+ControlService+ConsoleChannel+Watchdog 夹具与 reopenStore 模式）。
// 契约建模：提醒以「等待片段」为单位，片段身份 = (taskId, lastProgressAt, waitingFor)。
//   - 每个片段在同一进程内至多投递一条提醒（watchdog remindOnce 节流 + 发件箱按任务去重）；
//   - 片段结束（回答/进展刷新/取消）后不再投递旧片段提醒；
//   - 重启恢复时过期/重复/失配的持久化提醒被丢弃，每任务至多留一条当前提醒。
// 说明：超过 remindMinutes 的周期性再提醒是设计行为，不在本属性范围；本测试把 tick 间隔控制在
//   remindMinutes 之内，并在片段首次提醒前才允许长等待，从而聚焦去重/失效契约本身。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlService } from '../../src/control/service.ts';
import { Store, type Clock } from '../../src/control/store.ts';
import { DEFAULT_CONFIG } from '../../src/core/config.ts';
import { PluginContext, type WorkerRuntime } from '../../src/core/plugin.ts';
import type { Task, WorkerOutcome } from '../../src/core/types.ts';
import { ConsoleChannel } from '../../src/plugins/channels/index.ts';
import { Watchdog } from '../../src/watchdog/watchdog.ts';
import { prop, array, pickOf, int, record, type Gen } from './kit.ts';

const OWNER = 'me';
const TITLE = '手机查询';
const REMIND_MINUTES = 5;
const LEGACY = (reason: string) => `任务「${TITLE}」还在等你处理（${reason}）。`;

type Step = 'wait-long' | 'tick' | 'answer' | 'progress' | 'cancel' | 'restart';
const genTimeline: Gen<{ steps: Step[]; seedLegacy: number; seedStale: number }> = record({
  steps: array(pickOf<Step>(['wait-long', 'tick', 'tick', 'answer', 'progress', 'cancel', 'restart']), 6, 12),
  seedLegacy: int(0, 2),
  seedStale: int(0, 1),
});

const waitingWorker: WorkerRuntime = {
  name: 'builtin',
  async run(): Promise<WorkerOutcome> {
    return { status: 'waiting_user', reason: 'question', prompt: '请补充信息', checkpoint: {} };
  },
};

class Harness {
  dir: string;
  dbPath: string;
  store: Store;
  control: ControlService;
  watchdog: Watchdog;
  channel: ConsoleChannel;
  clock: Date;
  task: Task;
  sentCursor = 0;
  strict = false;
  current: { since: string; reason: string } | null = null;
  ended = new Set<string>();
  perProcess = new Map<string, number>();
  private cmdSeq = 0;

  constructor() {
    this.dir = mkdtempSync(join(tmpdir(), 'pa-prop-wait-'));
    this.dbPath = join(this.dir, 'control.sqlite');
    this.clock = new Date('2026-11-22T01:00:00Z');
    this.channel = new ConsoleChannel(false, false);
    this.store = new Store(this.dbPath, this.now);
    this.control = this.connect(this.store);
    this.watchdog = new Watchdog(this.control, this.store, { stallMinutes: 1000, remindMinutes: REMIND_MINUTES }, this.now);
    const created = this.store.createTask(OWNER, TITLE, 'mobile_task', 'dm');
    this.task = this.store.updateTask(created.id, {
      state: 'waiting_user', waitingFor: 'question',
      checkpoint: { args: { scenario: 'meituan_booking', goal: '查询门店订位' } },
    }, true);
    const questionId = this.store.queueMessage(OWNER, { type: 'question', taskId: this.task.id, text: '手机暂时不可用，请连接后回复。' });
    this.store.markMessage(questionId, true);
    this.refreshEpisode();
  }

  now: Clock = () => this.clock;
  advance(minutes: number): void { this.clock = new Date(this.clock.getTime() + minutes * 60_000); }

  private connect(store: Store): ControlService {
    const ctx = new PluginContext();
    ctx.channels.set('console', this.channel);
    ctx.workers.set('builtin', waitingWorker);
    return new ControlService(ctx, store, { ...DEFAULT_CONFIG, channel: 'console', dbPath: this.dbPath }, this.now);
  }

  private key(since: string): string { return `${this.task.id}|${since}`; }

  private refreshEpisode(): void {
    const t = this.store.getTask(this.task.id)!;
    if (t.state === 'waiting_user' && t.waitingFor === 'question') {
      if (this.current && this.current.since !== t.lastProgressAt) this.ended.add(this.key(this.current.since));
      this.current = { since: t.lastProgressAt, reason: 'question' };
    } else if (this.current) {
      this.ended.add(this.key(this.current.since));
      this.current = null;
    }
  }

  /** 处理本步新投递的消息，校验提醒契约。strictPerEpisode 时额外要求同片段同进程至多一条。 */
  private auditDeliveries(strictPerEpisode: boolean): void {
    const fresh = this.channel.sent.slice(this.sentCursor);
    this.sentCursor = this.channel.sent.length;
    for (const { msg } of fresh) {
      const tag = msg.waitReminder;
      if (!tag || msg.taskId !== this.task.id) continue;
      const k = this.key(tag.since);
      assert.equal(this.ended.has(k), false, `片段结束后仍投递提醒：${k}`);
      const t = this.store.getTask(this.task.id)!;
      assert.equal(t.state, 'waiting_user', '投递提醒时任务必须仍在等待');
      assert.equal(t.lastProgressAt, tag.since, '投递的提醒标签必须与当前进展时刻一致');
      assert.equal(t.waitingFor, tag.reason, '投递的提醒标签必须与当前等待原因一致');
      const n = (this.perProcess.get(k) ?? 0) + 1;
      this.perProcess.set(k, n);
      if (strictPerEpisode) assert.ok(n <= 1, `同一进程内同一片段投递了 ${n} 条提醒：${k}`);
    }
  }

  /** 发件箱：每任务至多一条提醒，且必须是当前提醒（失配/过期的应在 flush 时被丢弃）。 */
  private auditOutbox(): void {
    const byTask = new Map<string, number>();
    for (const m of this.store.unsentMessages()) {
      const isReminder = !!m.body.waitReminder || /^任务「[\s\S]*」还在等你处理（([^）]+)）。$/.test(m.body.text);
      if (!isReminder || !m.body.taskId) continue;
      byTask.set(m.body.taskId, (byTask.get(m.body.taskId) ?? 0) + 1);
      const t = this.store.getTask(m.body.taskId);
      assert.ok(t && t.state === 'waiting_user', '发件箱不应留下非等待任务的提醒');
      const tag = m.body.waitReminder;
      if (tag) {
        assert.equal(tag.since, t!.lastProgressAt, '发件箱提醒标签必须当前');
        assert.equal(tag.reason, t!.waitingFor, '发件箱提醒原因必须当前');
      }
    }
    for (const [taskId, n] of byTask) assert.ok(n <= 1, `任务 ${taskId} 发件箱积压 ${n} 条提醒`);
  }

  private async settle(): Promise<void> {
    await this.control.flushMessages();
    this.auditDeliveries(this.strict);
    this.auditOutbox();
    this.refreshEpisode();
  }

  async step(kind: Step, seedLegacy: number, seedStale: number): Promise<void> {
    const t = this.store.getTask(this.task.id)!;
    const active = t.state === 'waiting_user' && t.waitingFor === 'question';
    switch (kind) {
      case 'wait-long': {
        // 仅在片段尚未投递提醒时长等待，越过首次提醒阈值；否则小幅推进，避免周期性再提醒。
        const already = this.current ? (this.perProcess.get(this.key(this.current.since)) ?? 0) > 0 : false;
        this.advance(already ? 1 : 6 + (seedLegacy % 30));
        break;
      }
      case 'tick':
        this.advance(1 + (seedStale % 3));
        await this.watchdog.check();
        break;
      case 'answer':
        if (active) {
          await this.control.command(OWNER, { type: 'answer', taskId: this.task.id, text: '补充内容', cmdId: `cmd-${++this.cmdSeq}` });
          await this.control.idle();
        }
        break;
      case 'progress':
        if (t.state !== 'cancelled') this.store.updateTask(this.task.id, {}, true);
        break;
      case 'cancel':
        if (t.state !== 'cancelled') this.store.updateTask(this.task.id, { state: 'cancelled', waitingFor: undefined }, true);
        break;
      case 'restart': {
        // 重启前往库里塞入持久化的旧提醒（legacy + 失配标签），恢复时应被清理。
        if (active) {
          for (let i = 0; i < seedLegacy; i++) this.store.queueMessage(OWNER, { type: 'text', taskId: this.task.id, text: LEGACY('question') });
          for (let i = 0; i < seedStale; i++) {
            this.store.queueMessage(OWNER, { type: 'text', taskId: this.task.id, text: '旧提醒', waitReminder: { since: '2020-01-01T00:00:00.000Z', reason: 'question' } });
          }
        }
        this.store.close();
        this.store = new Store(this.dbPath, this.now);
        this.control = this.connect(this.store);
        this.watchdog = new Watchdog(this.control, this.store, { stallMinutes: 1000, remindMinutes: REMIND_MINUTES }, this.now);
        this.perProcess.clear(); // 新进程：watchdog 节流计数重置
        await this.control.recover();
        break;
      }
    }
    await this.settle();
  }

  close(): void {
    this.store.close();
    rmSync(this.dir, { recursive: true, force: true });
  }
}

prop('等待提醒：失配/过期提醒不投递，发件箱每任务至多一条当前提醒，重启清理重复', 5001, 150, genTimeline, async ({ steps, seedLegacy, seedStale }) => {
  const h = new Harness();
  try {
    for (const kind of steps) await h.step(kind, seedLegacy, seedStale);
    h.store.updateTask(h.task.id, { state: 'cancelled', waitingFor: undefined }, true);
    await h.control.flushMessages();
    const before = h.channel.sent.length;
    await h.watchdog.check();
    assert.equal(h.channel.sent.length, before, '取消后 watchdog 不应再投递提醒');
  } finally {
    h.close();
  }
});

// TODO(#63 finding W-1): 严格「同一片段同进程至多一条投递」在当前代码下不成立。
// 最小反例（seed=5001 收缩得到）：steps=[wait-long, restart, tick]，seedLegacy=1，seedStale=0。
// 过程：等待片段建立 → 长等待越过阈值 → 重启前塞入 1 条持久化 legacy 提醒 → 重启恢复投递该 legacy
// 提醒（片段 T0）→ 紧接着 watchdog tick：新进程的 remindOnce 节流表为空、idle 仍 > remindMinutes，
// 且 legacy 已 sent 不在发件箱，control.send 的去重只查 pending，于是又投递一条同片段提醒 → 共 2 条。
// 根因：恢复投递与 watchdog 重启后首次提醒未协调（节流表随进程重置；发件箱去重仅覆盖 pending 行）。
// 按本轮约束不修改产品代码；先以 skip 标记记录，待维护者确认这是缺陷还是「重启后重新提醒」的预期行为。
prop('等待提醒（严格每片段一条，含恢复+watchdog 交互）——发现 W-1，暂跳过', 5001, 150, genTimeline, async ({ steps, seedLegacy, seedStale }) => {
  const h = new Harness();
  h.strict = true;
  try {
    for (const kind of steps) await h.step(kind, seedLegacy, seedStale);
  } finally {
    h.close();
  }
}, { skip: 'TODO(#63 finding W-1)：重启恢复的 legacy 提醒与 watchdog 重启后首次提醒可对同一片段各投递一条；最小反例 steps=[wait-long,restart,tick], seedLegacy=1, seedStale=0, seed=5001。待维护者确认。' });

