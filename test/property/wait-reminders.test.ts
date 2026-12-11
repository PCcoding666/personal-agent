// 属性测试 b：等待提醒的去重与失效（#5）。
// 锚点：test/wait-reminder.test.ts（复用其 Store+ControlService+ConsoleChannel+Watchdog 夹具与 reopenStore 模式）。
// 契约建模：提醒以「等待片段」为单位，片段身份 = (taskId, lastProgressAt, waitingFor)。
//   - 核心契约（第一个 prop）：失配/过期提醒不投递；发件箱每任务至多一条当前提醒；重启清理重复。
//   - 片段结束（回答/进展刷新/取消）后不再投递旧片段提醒。
//   - W-1 严格契约（第二个 prop，#73）：同片段同进程相邻两条投递的间隔必须 >= remindMinutes，
//     即节流窗口内不得重复——重启恢复投递后紧接着的 watchdog tick 不得对同一片段再投递一条。
// 说明：超过 remindMinutes 的周期性再提醒是设计行为，不被严格契约禁止；它由第三个 prop
//   「周期性再提醒」单独钉住（每跨过一个窗口应再投递恰好一条，且窗口内不重复），确保修复不过度抑制。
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
  lastDelivered = new Map<string, Date>(); // 片段键 -> 本进程上一次投递时刻（strict 节流窗口校验用）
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

  /** 处理本步新投递的消息，校验提醒契约。strictPerEpisode 时额外要求：同片段同进程相邻两条投递
   *  的间隔必须 >= remindMinutes（即节流窗口内不得重复）。这正是 W-1 缺陷的精确契约——重启恢复
   *  投递后紧接着的 watchdog tick 不得在窗口内对同一片段再投递一条；而跨过窗口的周期性再提醒属
   *  设计行为，间隔 >= remindMinutes，不被本断言禁止（另见下方「周期性再提醒」属性）。 */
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
      if (strictPerEpisode) {
        const prev = this.lastDelivered.get(k);
        if (prev) {
          const gapMin = (this.clock.getTime() - prev.getTime()) / 60_000;
          assert.ok(gapMin >= REMIND_MINUTES, `同一进程内同一片段在节流窗口内重复投递（间隔 ${gapMin} 分钟 < ${REMIND_MINUTES}）：${k}`);
        }
        this.lastDelivered.set(k, this.clock);
      }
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
        this.lastDelivered.clear(); // 新进程：节流窗口计时重置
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

// W-1（#63 属性套件发现，维护者判定为真实缺陷，#73 修复）：严格「同片段同进程节流窗口内不重复」。
// 最小反例（seed=5001 收缩得到）：steps=[wait-long, restart, tick]，seedLegacy=1，seedStale=0。
// 过程：等待片段建立 → 长等待越过阈值 → 重启前塞入 1 条持久化 legacy 提醒 → 重启恢复投递该 legacy
// 提醒（片段 T0）→ 紧接着 watchdog tick：若新进程的 remindOnce 节流表没有从恢复投递同步初始化，
// idle 仍 > remindMinutes、legacy 已 sent 不在发件箱，control.send 的去重只查 pending，于是又投递
// 一条同片段提醒（与恢复投递间隔 < remindMinutes）→ 窗口内重复。修复（#73）：提醒成功投递时同步
// 标记 watchdog 的节流记忆。注意：跨过 remindMinutes 的周期性再提醒属设计行为，由下方属性单独钉住。
prop('等待提醒（严格：节流窗口内同片段不重复，含恢复+watchdog 交互）——W-1 回归', 5001, 150, genTimeline, async ({ steps, seedLegacy, seedStale }) => {
  const h = new Harness();
  h.strict = true;
  try {
    for (const kind of steps) await h.step(kind, seedLegacy, seedStale);
  } finally {
    h.close();
  }
});

// 周期性再提醒（设计行为）与重启后窗口内重复（W-1 缺陷）的区分属性。
// 单一等待片段（lastProgressAt 固定为 T0），连续 windows 个「idle 跨过 remindMinutes」的窗口：
//   - 每个窗口应恰好再投递一条提醒（周期性再提醒必须保留，修复不得过度抑制）；
//   - 每个窗口内投递后小幅推进再 tick，不得重复（节流窗口内不重复）；
//   - 可选在某个窗口重启：恢复投递 legacy（seedLegacy=1）或空恢复（seedLegacy=0），随后 tick 不得
//     在窗口内对同片段重复投递，但后续窗口的周期性再提醒仍须照常。
// 每条提醒以其投递时刻唯一对应到所属窗口（顺序/归属校验），并校验片段标签与任务文本。
const genPeriodic: Gen<{ windows: number; restartAt: number; seedLegacy: number }> = record({
  windows: int(1, 4),
  restartAt: int(0, 4), // 0 = 不重启；1..windows = 在该窗口重启
  seedLegacy: int(0, 1),
});

class PeriodicHarness {
  dir: string;
  dbPath: string;
  store: Store;
  control: ControlService;
  watchdog: Watchdog;
  channel: ConsoleChannel;
  clock: Date;
  task: Task;
  sentCursor = 0;
  collected: { time: Date; since: string; reason?: string; text: string }[] = [];

  constructor() {
    this.dir = mkdtempSync(join(tmpdir(), 'pa-prop-periodic-'));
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
  }

  now: Clock = () => this.clock;
  advance(minutes: number): void { this.clock = new Date(this.clock.getTime() + minutes * 60_000); }

  private connect(store: Store): ControlService {
    const ctx = new PluginContext();
    ctx.channels.set('console', this.channel);
    ctx.workers.set('builtin', waitingWorker);
    return new ControlService(ctx, store, { ...DEFAULT_CONFIG, channel: 'console', dbPath: this.dbPath }, this.now);
  }

  private collect(): void {
    const fresh = this.channel.sent.slice(this.sentCursor);
    this.sentCursor = this.channel.sent.length;
    for (const { msg } of fresh) {
      const tag = msg.waitReminder;
      if (!tag || msg.taskId !== this.task.id) continue;
      this.collected.push({ time: new Date(this.clock.getTime()), since: tag.since, reason: tag.reason, text: msg.text });
    }
  }

  async settle(): Promise<void> { await this.control.flushMessages(); this.collect(); }
  async tick(): Promise<void> { await this.watchdog.check(); await this.settle(); }

  async restart(seedLegacy: number): Promise<void> {
    const t = this.store.getTask(this.task.id)!;
    if (t.state === 'waiting_user' && t.waitingFor === 'question') {
      for (let i = 0; i < seedLegacy; i++) this.store.queueMessage(OWNER, { type: 'text', taskId: this.task.id, text: LEGACY('question') });
    }
    this.store.close();
    this.store = new Store(this.dbPath, this.now);
    this.control = this.connect(this.store);
    this.watchdog = new Watchdog(this.control, this.store, { stallMinutes: 1000, remindMinutes: REMIND_MINUTES }, this.now);
    await this.control.recover();
    await this.settle();
  }

  close(): void { this.store.close(); rmSync(this.dir, { recursive: true, force: true }); }
}

prop('等待提醒：周期性再提醒（跨过 remindMinutes 应再投递）与重启后窗口内重复的区分', 5001, 60, genPeriodic, async ({ windows, restartAt, seedLegacy }) => {
  const h = new PeriodicHarness();
  try {
    const T0 = h.store.getTask(h.task.id)!.lastProgressAt;
    const restartWindow = restartAt >= 1 && restartAt <= windows ? restartAt : 0;
    const expectedTimes: Date[] = [];
    for (let w = 1; w <= windows; w++) {
      h.advance(REMIND_MINUTES + 1); // 跨过自上次投递以来的节流窗口
      const windowTime = new Date(h.clock.getTime());
      expectedTimes.push(windowTime);
      if (w === restartWindow) {
        await h.restart(seedLegacy); // 恢复投递（或空恢复）
        await h.tick(); // 恢复后紧接着的 tick：窗口内不得重复
      } else {
        await h.tick(); // 周期性再提醒：应投递恰好一条
      }
      h.advance(1); // 窗口内小幅推进再 tick：不得重复投递
      await h.tick();
    }
    assert.equal(h.collected.length, windows, `应恰好每窗口一条提醒（共 ${windows} 条），实际 ${h.collected.length} 条`);
    for (let w = 0; w < windows; w++) {
      const d = h.collected[w];
      assert.equal(d.since, T0, `第 ${w + 1} 条提醒标签必须对应等待片段 T0`);
      assert.equal(d.reason, 'question', `第 ${w + 1} 条提醒原因必须当前`);
      assert.ok(d.text.includes(TITLE), `第 ${w + 1} 条提醒文本必须属于该任务`);
      assert.equal(d.time.getTime(), expectedTimes[w].getTime(), `第 ${w + 1} 条提醒必须在第 ${w + 1} 个窗口投递（顺序/归属）`);
      if (w > 0) {
        const gap = (d.time.getTime() - h.collected[w - 1].time.getTime()) / 60_000;
        assert.ok(gap >= REMIND_MINUTES, `相邻周期性再提醒间隔 ${gap} 分钟必须 >= ${REMIND_MINUTES}`);
      }
    }
  } finally {
    h.close();
  }
});

