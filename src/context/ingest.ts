// 采集器：增量读取各 harness 的会话数据，归一化入库，并产出会话事件交给控制服务。
// - 文件型连接器：按字节偏移增量读取 JSONL，只处理完整行；游标落库，重启后续读
// - 整文件型（zstd 压缩等）：文件变化时整体重读，记录按会话内序号去重
// - 批量型连接器（SQLite）：按游标分批拉取，每次最多 batchLimit 条，避免首次接入时阻塞启动
// - 首次接入的历史会话只入库，不产生事件（避免回灌刷屏）
// - 会话事件：新会话、空闲（可能结束或卡住）、空闲后恢复、出错
import { openSync, readSync, closeSync, statSync, readFileSync } from 'node:fs';
import type { InboundEvent, HarnessSignal } from '../core/types.ts';
import { isBatch, decodeMaybeZstd, type AnyConnector, type HarnessConnector, type BatchConnector, type FileState, type ParsedRecord } from './connector.ts';
import type { ContextRecord } from './types.ts';
import type { ContextStore } from './store.ts';
import { redact, clip } from './redact.ts';

export interface IngestOptions {
  ownerId: string;
  idleMinutes: number;
  now?: () => Date;
  maxRecordChars?: number;
  maxToolChars?: number;
  batchLimit?: number;
  /** 采集日志回调 */
  log?: (msg: string) => void;
}

interface LiveSession {
  harness: string;
  sessionId: string;
  cwd?: string;
  lastActivity: number;
  idle: boolean;
  errorsSinceActive: number;
}

export interface ScanResult {
  files: number;
  records: number;
  events: number;
  /** 还有未拉完的批量数据源 */
  pending: string[];
  errors: string[];
}

interface Touched {
  errors: number;
  cwd?: string;
}

export class Ingestor {
  private connectors: AnyConnector[];
  private store: ContextStore;
  private emit: (e: InboundEvent) => Promise<unknown>;
  private opts: IngestOptions;
  private files = new Map<string, FileState>();
  private live = new Map<string, LiveSession>();
  private batchBackfilling = new Set<string>(); // 正在首轮回灌的批量源

  constructor(connectors: AnyConnector[], store: ContextStore, emit: (e: InboundEvent) => Promise<unknown>, opts: IngestOptions) {
    this.connectors = connectors;
    this.store = store;
    this.emit = emit;
    this.opts = opts;
  }

  private now(): Date {
    return this.opts.now?.() ?? new Date();
  }

  get names(): string[] {
    return this.connectors.map((c) => c.name);
  }

  async scan(): Promise<ScanResult> {
    const res: ScanResult = { files: 0, records: 0, events: 0, pending: [], errors: [] };
    for (const c of this.connectors) {
      try {
        if (isBatch(c)) {
          const r = await this.pollBatch(c);
          res.records += r.records;
          res.events += r.events;
          if (r.more) res.pending.push(c.name);
          continue;
        }
        for (const path of c.discover()) {
          try {
            const r = await this.readFile(c, path);
            if (r.records) res.files++;
            res.records += r.records;
            res.events += r.events;
          } catch (err) {
            res.errors.push(`${c.name} ${path}: ${(err as Error).message}`);
          }
        }
      } catch (err) {
        res.errors.push(`${c.name}: ${(err as Error).message}`);
      }
    }
    for (const e of res.errors) this.opts.log?.(`采集出错 ${e}`);
    return res;
  }

  /** 一直拉到所有批量源都拉完（首次启动可选调用）。 */
  async drain(maxRounds = 200): Promise<ScanResult> {
    let total: ScanResult = { files: 0, records: 0, events: 0, pending: [], errors: [] };
    for (let i = 0; i < maxRounds; i++) {
      const r = await this.scan();
      total = { files: total.files + r.files, records: total.records + r.records, events: total.events + r.events, pending: r.pending, errors: [...total.errors, ...r.errors] };
      if (!r.pending.length) break;
    }
    return total;
  }

  private normalize(harness: string, sessionId: string, seq: number, p: ParsedRecord, fileCwd?: string): ContextRecord {
    const max = p.role === 'tool_call' || p.role === 'tool_result' ? (this.opts.maxToolChars ?? 1200) : (this.opts.maxRecordChars ?? 4000);
    return { ...p, harness, sessionId, seq, cwd: p.cwd ?? fileCwd, text: clip(redact(p.text), max) } as any;
  }

  // ---------------- 批量型 ----------------
  private async pollBatch(c: BatchConnector): Promise<{ records: number; events: number; more: boolean }> {
    if (!c.available()) return { records: 0, events: 0, more: false };
    // 首轮回灌（从无游标开始，直到拉完）期间不产生事件
    if (this.store.batchCursor(c.name) === undefined) this.batchBackfilling.add(c.name);
    const backfilling = this.batchBackfilling.has(c.name);
    const r = c.poll(this.store.batchCursor(c.name), this.opts.batchLimit ?? 4000);
    const touched = new Map<string, Touched>();
    let added = 0;
    this.store.transaction(() => {
      for (const s of r.sessions ?? []) this.store.setSessionMeta(c.name, s.sessionId, s, c.source());
      for (const rec of r.records) {
        if (!rec.text) continue;
        if (!this.store.add(this.normalize(c.name, rec.sessionId, rec.seq, rec), c.source())) continue;
        added++;
        const t = touched.get(rec.sessionId) ?? { errors: 0, cwd: rec.cwd };
        if (rec.isError) t.errors++;
        touched.set(rec.sessionId, t);
      }
      this.store.setBatchCursor(c.name, r.cursor);
    });
    if (!r.more) this.batchBackfilling.delete(c.name);
    let events = 0;
    if (!backfilling) for (const [sid, t] of touched) events += await this.onActivity(c.name, sid, t.cwd, t.errors, !this.live.has(`${c.name}:${sid}`));
    return { records: added, events, more: r.more };
  }

  // ---------------- 文件型 ----------------
  private async readFile(c: HarnessConnector, path: string): Promise<{ records: number; events: number }> {
    let st;
    try {
      st = statSync(path);
    } catch {
      return { records: 0, events: 0 };
    }
    let cur = this.store.cursor(path);
    const firstSeen = !cur;
    if (cur && st.size === cur.size && st.mtimeMs === cur.mtimeMs) return { records: 0, events: 0 };
    const whole = c.wholeFile?.(path) ?? false;
    if (cur && (whole || st.size < cur.offset)) cur = undefined; // 整文件模式或文件被截断：从头读，记录按序号去重
    const offset = cur?.offset ?? 0;
    let line = cur?.line ?? 0;
    if (st.size <= offset) {
      this.store.setCursor(path, { offset, line, size: st.size, mtimeMs: st.mtimeMs });
      return { records: 0, events: 0 };
    }

    let chunk: string;
    let consumed: number;
    if (whole) {
      const buf = readFileSync(path);
      chunk = (c.decode ?? decodeMaybeZstd)(buf, path);
      if (!chunk.endsWith('\n')) chunk += '\n';
      consumed = st.size;
    } else {
      const buf = Buffer.alloc(st.size - offset);
      const fd = openSync(path, 'r');
      try {
        readSync(fd, buf, 0, buf.length, offset);
      } finally {
        closeSync(fd);
      }
      const lastNl = buf.lastIndexOf(0x0a);
      if (lastNl < 0) return { records: 0, events: 0 }; // 还没有完整的一行
      chunk = buf.subarray(0, lastNl + 1).toString('utf8');
      consumed = offset + lastNl + 1;
    }

    let file = this.files.get(path);
    if (!file) {
      file = { path, mtimeMs: st.mtimeMs };
      c.init(file);
      this.files.set(path, file);
    }
    file.mtimeMs = st.mtimeMs;

    const backfill = firstSeen && this.now().getTime() - st.mtimeMs > this.opts.idleMinutes * 60_000;
    const touched = new Map<string, Touched>();
    let added = 0;
    const lines = chunk.split('\n');
    this.store.transaction(() => {
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      if (!raw.trim()) {
        if (raw.length) line++;
        continue;
      }
      let parsed: ParsedRecord[];
      try {
        parsed = c.parseLine(raw, file);
      } catch {
        parsed = [];
      }
      for (let j = 0; j < parsed.length; j++) {
        const p = parsed[j];
        if (!p.text) continue;
        const sessionId = p.sessionId ?? file.sessionId ?? 'unknown';
        const ok = this.store.add(this.normalize(c.name, sessionId, line * 16 + j, p, file.cwd), path);
        if (!ok) continue;
        added++;
        const t = touched.get(sessionId) ?? { errors: 0, cwd: p.cwd ?? file.cwd };
        if (p.isError) t.errors++;
        touched.set(sessionId, t);
      }
      line++;
    }
    if (file!.title && file!.sessionId) this.store.setSessionMeta(c.name, file!.sessionId, { title: file!.title, cwd: file!.cwd }, path);
    this.store.setCursor(path, { offset: consumed, line, size: st.size, mtimeMs: st.mtimeMs });
    });

    let events = 0;
    if (!backfill) for (const [sid, t] of touched) events += await this.onActivity(c.name, sid, t.cwd, t.errors, firstSeen);
    return { records: added, events };
  }

  private async onActivity(harness: string, sessionId: string, cwd: string | undefined, errors: number, newFile: boolean): Promise<number> {
    const key = `${harness}:${sessionId}`;
    const nowMs = this.now().getTime();
    let s = this.live.get(key);
    let events = 0;
    if (!s) {
      s = { harness, sessionId, cwd, lastActivity: nowMs, idle: false, errorsSinceActive: 0 };
      this.live.set(key, s);
      if (newFile) events += await this.signal(s, 'session_started', 'started');
    } else if (s.idle) {
      s.idle = false;
      s.errorsSinceActive = 0;
      events += await this.signal(s, 'session_resumed', `resumed:${new Date(nowMs).toISOString()}`);
    }
    s.lastActivity = nowMs;
    s.cwd ??= cwd;
    s.errorsSinceActive += errors;
    if (errors) events += await this.signal(s, 'turn_error', `error:${new Date(nowMs).toISOString()}`, { errors });
    return events;
  }

  /** 检查活跃会话是否进入空闲。由控制服务的定时器调用。 */
  async checkIdle(): Promise<number> {
    const nowMs = this.now().getTime();
    let n = 0;
    for (const s of this.live.values()) {
      if (!s.idle && nowMs - s.lastActivity >= this.opts.idleMinutes * 60_000) {
        s.idle = true;
        // 去重键用会话里最后一条记录的时间，而不是本进程看到它的时间：服务重启后同一次空闲不再重复产生事件
        const lastAt = this.store.session(s.harness, s.sessionId)?.lastAt ?? new Date(s.lastActivity).toISOString();
        n += await this.signal(s, 'session_idle', `idle:${lastAt}`, { errors: s.errorsSinceActive });
      }
    }
    return n;
  }

  /** 当前活跃（未空闲）的会话。 */
  activeSessions(): { harness: string; sessionId: string; cwd?: string; lastActivity: string }[] {
    return [...this.live.values()].filter((s) => !s.idle).map((s) => ({ harness: s.harness, sessionId: s.sessionId, cwd: s.cwd, lastActivity: new Date(s.lastActivity).toISOString() }));
  }

  private async signal(s: LiveSession, signal: HarnessSignal, suffix: string, extra: Record<string, unknown> = {}): Promise<number> {
    const info = this.store.session(s.harness, s.sessionId);
    const last = this.store.records(s.harness, s.sessionId, { tail: 1, roles: ['assistant'] })[0];
    const label = { session_started: '新会话', session_idle: '会话空闲', session_resumed: '会话恢复', turn_error: '会话出错' }[signal];
    await this.emit({
      source: s.harness,
      externalId: `${s.harness}:${s.sessionId}:${suffix}`,
      ownerId: this.opts.ownerId,
      kind: 'harness',
      signal,
      senderId: s.harness,
      topicKey: `${s.harness}:${s.sessionId}`,
      cwd: s.cwd ?? info?.cwd,
      text: `[${s.harness}] ${label}：${info?.title ?? s.sessionId}${last ? `｜最后回复：${last.text.slice(0, 200)}` : ''}`,
      payload: { harness: s.harness, sessionId: s.sessionId, ...extra },
      occurredAt: this.now().toISOString(),
    });
    return 1;
  }
}
