// 属性测试 d：采集器文件变更（append/truncate/rotate/touch）下的不丢不重、游标精确、历史回灌静默。
// 锚点：test/control.test.ts 采集测试、test/helpers.ts makeFixtures/setup。
// 直接用 Ingestor + ContextStore + ClaudeCodeConnector（内存 SQLite），避免整套 app 开销。
// 建模约定：truncate 表示「回滚到已消费前缀」，其后不再对同一会话 append（行号复用会按 seq 去重，
//   属设计行为）；要续写须经 rotate 换新会话。append 只发生在单调增长的文件上。
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, writeFileSync, renameSync, statSync, utimesSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContextStore } from '../../src/context/store.ts';
import { Ingestor } from '../../src/context/ingest.ts';
import { ClaudeCodeConnector } from '../../src/plugins/harness/claude-code.ts';
import type { InboundEvent } from '../../src/core/types.ts';
import { prop, array, pickOf, int, record, type Gen } from './kit.ts';

type Mutation = 'append' | 'truncate' | 'rotate' | 'touch' | 'restart';
const genSeq: Gen<{ steps: Mutation[]; appendN: number; truncateK: number }> = record({
  steps: array(pickOf<Mutation>(['append', 'append', 'truncate', 'rotate', 'touch', 'restart']), 6, 14),
  appendN: int(1, 4),
  truncateK: int(0, 3),
});

class IngestHarness {
  root: string;
  dir: string;
  db: DatabaseSync;
  context: ContextStore;
  connector: ClaudeCodeConnector;
  ingestor: Ingestor;
  events: InboundEvent[] = [];
  clock = new Date('2026-11-01T01:00:00Z');
  sid: string;
  path: string;
  lines: string[] = [];
  expected = new Map<string, number>();
  truncated = false;
  private counter = 0;
  private sidCounter = 0;

  constructor() {
    this.root = mkdtempSync(join(tmpdir(), 'pa-prop-ingest-'));
    this.dir = join(this.root, '-Users-me-MyProject-x');
    mkdirSync(this.dir, { recursive: true });
    this.db = new DatabaseSync(':memory:');
    this.context = new ContextStore(this.db);
    this.connector = new ClaudeCodeConnector('claude-code', this.root);
    this.ingestor = this.makeIngestor();
    this.sid = this.newSid();
    this.path = join(this.dir, `${this.sid}.jsonl`);
    this.expected.set(this.sid, 0);
  }

  private now = () => this.clock;
  private newSid(): string { return `sess-${++this.sidCounter}-aaaa-bbbb`; }
  private makeIngestor(): Ingestor {
    return new Ingestor([this.connector], this.context, async (e) => { this.events.push(e); }, { ownerId: 'me', idleMinutes: 20, now: this.now });
  }
  advance(minutes: number): void { this.clock = new Date(this.clock.getTime() + minutes * 60_000); }

  line(text: string): string {
    return JSON.stringify({ type: 'user', sessionId: this.sid, timestamp: this.clock.toISOString(), cwd: '/Users/me/MyProject/x', message: { role: 'user', content: text } });
  }
  private flushFile(): void {
    writeFileSync(this.path, this.lines.map((l) => l + '\n').join(''));
    utimesSync(this.path, this.clock, this.clock);
  }

  /** 首次接入：旧 mtime → 历史回灌，只入库不产生事件。 */
  seedBackfill(n: number): void {
    for (let i = 0; i < n; i++) this.lines.push(this.line(`历史-${++this.counter}`));
    this.expected.set(this.sid, n);
    writeFileSync(this.path, this.lines.map((l) => l + '\n').join(''));
    const old = new Date('2026-10-01T00:00:00Z');
    utimesSync(this.path, old, old);
  }

  async scan(): Promise<{ records: number; events: number }> {
    const before = this.events.length;
    const r = await this.ingestor.scan();
    return { records: r.records, events: this.events.length - before };
  }

  apply(kind: Mutation, appendN: number, truncateK: number): void {
    this.advance(1);
    switch (kind) {
      case 'append': {
        if (this.truncated) return; // 回滚后不再续写同一会话（见建模约定）
        for (let i = 0; i < appendN; i++) this.lines.push(this.line(`记录-${++this.counter}`));
        this.expected.set(this.sid, (this.expected.get(this.sid) ?? 0) + appendN);
        this.flushFile();
        break;
      }
      case 'truncate': {
        const k = Math.min(truncateK, Math.max(0, this.lines.length - 1));
        this.lines = this.lines.slice(0, k);
        this.truncated = true;
        this.flushFile();
        break;
      }
      case 'rotate': {
        renameSync(this.path, `${this.path}.1`);
        this.sid = this.newSid();
        this.path = join(this.dir, `${this.sid}.jsonl`);
        this.lines = [];
        this.expected.set(this.sid, 0);
        this.truncated = false;
        this.flushFile();
        break;
      }
      case 'touch':
        utimesSync(this.path, this.clock, this.clock);
        break;
      case 'restart':
        this.ingestor = this.makeIngestor();
        break;
    }
  }

  assertInvariants(): void {
    // 每个会话记录数 == 期望（不丢不重）。
    let total = 0;
    for (const [sid, n] of this.expected) {
      const recs = this.context.records('claude-code', sid);
      assert.equal(recs.length, n, `会话 ${sid} 记录数 ${recs.length} != 期望 ${n}`);
      const seqs = new Set(recs.map((r) => r.seq));
      assert.equal(seqs.size, recs.length, `会话 ${sid} 存在重复 seq`);
      total += n;
    }
    const stats = this.context.stats().filter((s) => s.harness === 'claude-code');
    assert.equal(stats.reduce((a, s) => a + s.records, 0), total, '会话计数总和必须等于记录总数');
    // 当前文件游标精确：offset/line/size/mtime 与文件一致。
    const st = statSync(this.path);
    const cursor = this.context.cursor(this.path);
    assert.ok(cursor, '当前文件必须有游标');
    assert.equal(cursor!.size, st.size, '游标 size 必须等于文件实际大小');
    assert.equal(cursor!.mtimeMs, st.mtimeMs, '游标 mtime 必须等于文件实际 mtime');
    assert.equal(cursor!.offset, st.size, '无半行时游标 offset 必须等于文件大小');
    assert.equal(cursor!.line, this.lines.length, '游标行号必须等于完整行数');
  }

  close(): void {
    this.db.close();
    rmSync(this.root, { recursive: true, force: true });
  }
}

prop('采集：append/truncate/rotate/touch/restart 序列下不丢不重、游标精确、回灌静默', 6001, 150, genSeq, async ({ steps, appendN, truncateK }) => {
  const h = new IngestHarness();
  try {
    h.seedBackfill(3);
    const first = await h.scan();
    assert.equal(first.events, 0, '历史回灌不得产生事件');
    assert.equal(first.records, 3, '历史回灌应入库 3 条');
    h.assertInvariants();
    for (const kind of steps) {
      h.apply(kind, appendN, truncateK);
      await h.scan();
      h.assertInvariants();
    }
    // 再扫一次无变化：不重复入库、不产生事件。
    const again = await h.scan();
    assert.equal(again.records, 0, '无变化重复扫描不得新增记录');
    assert.equal(again.events, 0, '无变化重复扫描不得产生事件');
  } finally {
    h.close();
  }
});

prop('采集：半行不消费，补全后才入库且游标停在完整行边界', 6002, 100, int(1, 5), async (n) => {
  const h = new IngestHarness();
  try {
    h.seedBackfill(0);
    for (let i = 0; i < n; i++) h.lines.push(h.line(`完整-${i}`));
    h.expected.set(h.sid, n);
    // 写 n 个完整行 + 1 个半行（无换行）。
    const partial = h.line('半行');
    writeFileSync(h.path, h.lines.map((l) => l + '\n').join('') + partial);
    utimesSync(h.path, h.clock, h.clock);
    const r1 = await h.scan();
    assert.equal(r1.records, n, '半行不应被消费');
    const st = statSync(h.path);
    const cursor = h.context.cursor(h.path)!;
    assert.ok(cursor.offset < st.size, '游标应停在完整行边界（小于含半行的文件大小）');
    assert.equal(cursor.line, n);
    assert.equal(h.context.records('claude-code', h.sid).length, n);
    // 补全半行。
    h.advance(1);
    writeFileSync(h.path, h.lines.map((l) => l + '\n').join('') + partial + '\n');
    utimesSync(h.path, h.clock, h.clock);
    const r2 = await h.scan();
    assert.equal(r2.records, 1, '补全后应消费该半行');
    assert.equal(h.context.records('claude-code', h.sid).length, n + 1);
    const cursor2 = h.context.cursor(h.path)!;
    assert.equal(cursor2.offset, statSync(h.path).size, '补全后游标等于文件大小');
    assert.equal(cursor2.line, n + 1);
  } finally {
    h.close();
  }
});
