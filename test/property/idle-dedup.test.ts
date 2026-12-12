// 属性测试 m：空闲去重（24a0915）。session_idle 的去重键是会话最后一条记录的时间，
// 而不是本进程看到活动的时间：服务重启后同一次空闲不再重复产生事件。
// 锚点：test/control.test.ts「会话空闲且有错误 → 跟进任务；恢复并正常结束 → 自动关闭」。
// 契约：
//   1. idle 事件的 externalId 恰为 `harness:sid:idle:<最后记录时间>`；重启后重新观察到同一次空闲
//      （记录时间未变）经公共去重（source+externalId）恰好入库一次； genuinely 新的活动产生新的 idle 键。
//   2. 多会话交错：每个会话的 idle 键逐条对应自己的最后记录时间，不串不撞；重启后同样全部去重。
// 直接用 Ingestor + ContextStore（内存 SQLite）+ 控制 Store.insertEvent 公共去重，不起 web/服务。
// 建模约定：重启后经「行号 shifted 的副本文件」重新观察同一会话（seq 变化导致记录重入库属设计行为，
//   见 clusters.md d 簇）；记录时间戳不变，因此是同一次空闲。
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, appendFileSync, utimesSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContextStore } from '../../src/context/store.ts';
import { Ingestor } from '../../src/context/ingest.ts';
import { ClaudeCodeConnector } from '../../src/plugins/harness/claude-code.ts';
import { Store } from '../../src/control/store.ts';
import type { InboundEvent } from '../../src/core/types.ts';
import { prop, int, record } from './kit.ts';

const token = (n: number) => n.toString(36);
const CWD = '/Users/me/MyProject/x';

class IdleHarness {
  root: string;
  dir: string;
  db: DatabaseSync;
  context: ContextStore;
  connector: ClaudeCodeConnector;
  control: Store;
  ingestor: Ingestor;
  emitted: InboundEvent[] = [];
  insertedIdle: string[] = [];
  clock = new Date('2026-11-01T01:00:00Z');
  idleMinutes: number;

  constructor(idleMinutes: number) {
    this.idleMinutes = idleMinutes;
    this.root = mkdtempSync(join(tmpdir(), 'pa-prop-idle-'));
    this.dir = join(this.root, '-Users-me-MyProject-x');
    mkdirSync(this.dir, { recursive: true });
    this.db = new DatabaseSync(':memory:');
    this.context = new ContextStore(this.db);
    this.control = new Store(':memory:', () => this.clock);
    this.connector = new ClaudeCodeConnector('claude-code', this.root);
    this.ingestor = this.makeIngestor();
  }

  private now = () => this.clock;
  private makeIngestor(): Ingestor {
    return new Ingestor([this.connector], this.context, async (e) => {
      this.emitted.push(e);
      if (e.signal === 'session_idle') {
        const row = this.control.insertEvent(e);
        if (row) this.insertedIdle.push(e.externalId);
      } else {
        this.control.insertEvent(e);
      }
    }, { ownerId: 'me', idleMinutes: this.idleMinutes, now: this.now });
  }
  advance(minutes: number): void { this.clock = new Date(this.clock.getTime() + minutes * 60_000); }
  restart(): void { this.ingestor = this.makeIngestor(); }

  line(sid: string, ts: Date, text: string): string {
    return JSON.stringify({ type: 'user', sessionId: sid, timestamp: ts.toISOString(), cwd: CWD, message: { role: 'user', content: text } });
  }
  writeSession(sid: string, ts: Date, n: number, seed: number): string {
    const path = join(this.dir, `${sid}.jsonl`);
    const lines = Array.from({ length: n }, (_, i) => this.line(sid, ts, `记录-${i}-${token(seed)}`));
    writeFileSync(path, lines.map((l) => l + '\n').join(''));
    utimesSync(path, this.clock, this.clock);
    return path;
  }
  /** 行号 shifted 的副本：前置一个空白行（非空 whitespace 使 line 计数 +1），记录时间戳不变。 */
  writeShiftedCopy(sid: string, src: string, seed: number): string {
    const path = join(this.dir, `${sid}-copy-${token(seed)}.jsonl`);
    writeFileSync(path, ' \n' + readFileSync(src, 'utf8'));
    utimesSync(path, this.clock, this.clock);
    return path;
  }
  appendRecord(sid: string, path: string, text: string): void {
    appendFileSync(path, this.line(sid, this.clock, text) + '\n');
    utimesSync(path, this.clock, this.clock);
  }
  async scan(): Promise<void> { await this.ingestor.scan(); }
  async checkIdle(): Promise<number> { return await this.ingestor.checkIdle(); }
  idleKey(sid: string, ts: Date): string { return `claude-code:${sid}:idle:${ts.toISOString()}`; }
  close(): void { this.control.close(); this.db.close(); rmSync(this.root, { recursive: true, force: true }); }
}

prop('空闲去重：idle 键用最后记录时间，重启后同一次空闲恰好入库一次，新活动产生新键', 7251, 80,
  record({ n: int(1, 4), idleMinutes: int(5, 30), restartGap: int(5, 120), newGap: int(5, 120), seed: int(0, 1_000_000_000) }),
  async ({ n, idleMinutes, restartGap, newGap, seed }) => {
    if (!Number.isInteger(n) || n < 1 || !Number.isInteger(idleMinutes) || idleMinutes < 1) throw new TypeError('收缩产生的无效输入');
    const h = new IdleHarness(idleMinutes);
    try {
      const sid = `idle-${token(seed)}`;
      const t0 = new Date(h.clock);
      const file1 = h.writeSession(sid, t0, n, seed);
      await h.scan();
      assert.equal(h.context.records('claude-code', sid).length, n);
      // 第一次空闲：键必须是最后记录时间 t0。
      h.advance(idleMinutes + 1);
      assert.equal(await h.checkIdle(), 1, '首次空闲应产生一条事件');
      const firstKey = h.idleKey(sid, t0);
      assert.deepEqual(h.insertedIdle, [firstKey], 'idle 键必须恰为最后记录时间');
      // 重启：新进程、更晚的时钟；经行号 shifted 副本重新观察到同一会话（记录时间仍是 t0）。
      h.restart();
      h.advance(restartGap);
      h.writeShiftedCopy(sid, file1, seed);
      await h.scan();
      h.advance(idleMinutes + 1);
      assert.equal(await h.checkIdle(), 1, '重启后同一次空闲仍会发出事件（由去重兜底）');
      assert.deepEqual(h.insertedIdle, [firstKey], '重启后同一次空闲不得重复入库');
      assert.ok(h.emitted.filter((e) => e.signal === 'session_idle').every((e) => e.externalId === firstKey), '所有 idle 事件键一致');
      // 真正的新活动：新记录时间 t2 → 新的 idle 键，允许入库。
      h.advance(newGap);
      const t2 = new Date(h.clock);
      const file2 = join(h.dir, `${sid}-copy-${token(seed)}.jsonl`);
      h.appendRecord(sid, file2, `新活动-${token(seed)}`);
      await h.scan();
      h.advance(idleMinutes + 1);
      assert.equal(await h.checkIdle(), 1);
      assert.deepEqual(h.insertedIdle, [firstKey, h.idleKey(sid, t2)], '新活动的空闲必须产生新键并入库');
    } finally {
      h.close();
    }
  },
);

prop('空闲去重：多会话 idle 键逐条对应各自最后记录时间，重启后全部去重', 7252, 60,
  record({ idleMinutes: int(5, 30), seed: int(0, 1_000_000_000), counts: record({ a: int(1, 3), b: int(1, 3), c: int(1, 3) }) }),
  async ({ idleMinutes, seed, counts }) => {
    if (!Number.isInteger(idleMinutes) || idleMinutes < 1) throw new TypeError('收缩产生的无效输入');
    if (![counts?.a, counts?.b, counts?.c].every((v) => Number.isInteger(v) && v >= 1)) throw new TypeError('收缩产生的无效输入');
    const h = new IdleHarness(idleMinutes);
    try {
      const base = h.clock.getTime();
      const sessions = (['a', 'b', 'c'] as const).map((tag, i) => ({
        sid: `idle-${tag}-${token(seed)}`,
        ts: new Date(base + (i + 1) * 7 * 60_000), // 互不相同的最后记录时间
        n: counts[tag],
      }));
      const files = sessions.map((s) => h.writeSession(s.sid, s.ts, s.n, seed));
      await h.scan();
      h.advance(idleMinutes + 1);
      assert.equal(await h.checkIdle(), 3, '三个会话各产生一条空闲事件');
      const expected = sessions.map((s) => h.idleKey(s.sid, s.ts));
      assert.deepEqual([...h.insertedIdle].sort(), [...expected].sort(), '每个会话的 idle 键逐条对应自己的最后记录时间');
      // 重启 + shifted 副本：同一次空闲全部去重。
      h.restart();
      h.advance(30);
      sessions.forEach((s, i) => h.writeShiftedCopy(s.sid, files[i], seed + i + 1));
      await h.scan();
      h.advance(idleMinutes + 1);
      assert.equal(await h.checkIdle(), 3);
      assert.deepEqual([...h.insertedIdle].sort(), [...expected].sort(), '重启后不得新增任何 idle 入库');
    } finally {
      h.close();
    }
  },
);
