// 统一上下文库：会话、记录、全文索引、采集游标。与控制服务共用一个 SQLite 文件。
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { ContextBundle, ContextRecord, SessionInfo } from './types.ts';
import { recall, SHORT_SCAN_WINDOW, type RecallHit } from './recall.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ctx_sessions (
  harness TEXT NOT NULL,
  session_id TEXT NOT NULL,
  cwd TEXT,
  title TEXT,
  started_at TEXT,
  last_at TEXT,
  records INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL,
  PRIMARY KEY (harness, session_id)
);
CREATE TABLE IF NOT EXISTS ctx_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  harness TEXT NOT NULL,
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  ts TEXT,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  tool_name TEXT,
  is_error INTEGER NOT NULL DEFAULT 0,
  meta TEXT,
  UNIQUE (harness, session_id, seq)
);
CREATE INDEX IF NOT EXISTS ctx_records_ts ON ctx_records (ts);
CREATE VIRTUAL TABLE IF NOT EXISTS ctx_fts USING fts5 (text, content = 'ctx_records', content_rowid = 'id', tokenize = 'trigram');
CREATE TRIGGER IF NOT EXISTS ctx_records_ai AFTER INSERT ON ctx_records WHEN new.role IN ('user','assistant','summary') BEGIN
  INSERT INTO ctx_fts (rowid, text) VALUES (new.id, new.text);
END;
CREATE TABLE IF NOT EXISTS ctx_batch_cursors (
  name TEXT PRIMARY KEY,
  cursor TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ctx_cursors (
  path TEXT PRIMARY KEY,
  offset INTEGER NOT NULL,
  line INTEGER NOT NULL,
  size INTEGER NOT NULL,
  mtime_ms REAL NOT NULL
);
`;

type Row = Record<string, any>;

/**
 * 语句缓存上限（LRU 淘汰）。取 128 的理由：词数封顶后 search 的动态形状族有界
 * （LIKE 路径 ≤ MAX_SEARCH_TERMS 种词数 × 4 种 harness/since 过滤组合 = 48，FTS 路径 4，
 * MAX(id) 1，recentSessions 4，静态语句约 10），合计约 67；128 在覆盖全部可达形状之外
 * 还为 records() 调用方控制的 role IN 变体留出 60+ 槽位，避免正常负载下抖动淘汰。
 * 每条缓存只是一个预编译语句（KB 级），最坏占用几百 KB；256 翻倍内存而无语义收益。
 */
const STATEMENT_CACHE_LIMIT = 128;

/**
 * search() 词数上限。取 12 的理由：按空白切词后真实查询词数远小于 12（语义探针 ≤ 2 词，
 * recall 自身也只用 ≤ 6 短词 / ≤ 10 FTS 词），现有语义全部不变；超出时保留前 12 词，
 * 与 recall 的词数截断同一取舍（极长查询的 AND 条件被截断，结果可能偏宽）。
 * 由此 LIKE 形状数被封顶（12 种词数 × 4 种过滤组合），配合 LRU 缓存不再无界增长。
 */
const MAX_SEARCH_TERMS = 12;

/** 缓存条目：lastUsed 为单调时钟（LRU 依据）；openIterators > 0 表示语句仍被迭代器占用，绝不淘汰。 */
interface CachedStatement {
  stmt: StatementSync;
  lastUsed: number;
  openIterators: number;
}

export interface SearchHit extends ContextRecord {
  title?: string;
}

export class ContextStore {
  private db: DatabaseSync;
  /**
   * 预编译语句缓存：同一条 SQL 只 prepare 一次。add() 原来每条记录 prepare 两条，批量采集时是主要开销。
   * 动态 SQL 的形状数受控：search 词数封顶 MAX_SEARCH_TERMS（LIKE 形状 ≤ 词数 × 过滤组合），
   * records 的 role IN 形状由 LRU 兜底。缓存随 ContextStore 生命周期存活，上限 STATEMENT_CACHE_LIMIT，
   * 超出时按 lastUsed 淘汰最旧的闲置语句；带打开迭代器的语句与刚准备的新条目视为使用中，绝不淘汰
   * （全占用时暂时超出上限至多 1 条，释放后恢复）。
   * 内部所有调用都是 prepare 后立即同步执行（.run/.get/.all），语句引用不外泄，
   * 且本库未注册 UDF/authorizer，执行期间不会重入 JS——淘汰只发生在 prepare 时刻，此时候选必然闲置。
   * 数据库由持有方 close()（如 ControlStore.close）；close 后本缓存不再被使用（#62 约束不变）。
   */
  private stmts = new Map<string, CachedStatement>();
  private stmtClock = 0;
  constructor(db: DatabaseSync) {
    this.db = db;
    this.db.exec(SCHEMA);
  }

  private prepare(sql: string): StatementSync {
    const hit = this.stmts.get(sql);
    if (hit) {
      hit.lastUsed = ++this.stmtClock; // LRU touch：命中即最近使用
      return hit.stmt;
    }
    const stmt = this.db.prepare(sql);
    const entry: CachedStatement = { stmt, lastUsed: ++this.stmtClock, openIterators: 0 };
    this.pinOpenIterators(entry);
    this.stmts.set(sql, entry);
    this.evictIdleStatements(sql);
    return stmt;
  }

  /**
   * 包装 iterate()（每条目一次，冷路径）：迭代器打开期间语句处于使用中（openIterators > 0），
   * 淘汰时跳过；迭代器 drained/return/抛错后释放占用。内部代码不用 iterate，
   * 此保护面向未来/白盒调用方。被遗弃（未 drained 即丢弃）的迭代器会一直钉住其语句。
   */
  private pinOpenIterators(entry: CachedStatement): void {
    const stmt = entry.stmt;
    const iterate = stmt.iterate.bind(stmt);
    stmt.iterate = ((...args: any[]) => {
      const it = iterate(...args); // 先创建：参数错误抛错时不留下占用
      entry.openIterators++;
      let released = false;
      const release = () => {
        if (!released) {
          released = true;
          entry.openIterators--;
        }
      };
      const next = it.next.bind(it);
      it.next = ((...a: [] | [any]) => {
        try {
          const r = next(...a);
          if (r.done) release();
          return r;
        } catch (e) {
          release();
          throw e;
        }
      }) as typeof it.next;
      if (it.return) {
        const ret = it.return.bind(it);
        it.return = ((...a: any[]) => {
          try {
            return ret(...a);
          } finally {
            release();
          }
        }) as typeof it.return;
      }
      return it;
    }) as StatementSync['iterate'];
  }

  /**
   * 超出上限时淘汰最旧的闲置语句。excludeSql = 刚准备的新条目：本次视为使用中，绝不淘汰
   * （否则全占用时它是唯一闲置候选，会被立即淘汰；未来 Node 暴露 close() 时还会在调用方
   * 执行前 finalize 它）。其余条目全部被占用时暂时超出上限（至多 1 条，即受保护的新条目），
   * 释放迭代器后的下一次 prepare 恢复淘汰。openIterators > 0 的条目同样绝不淘汰。
   */
  private evictIdleStatements(excludeSql: string): void {
    while (this.stmts.size > STATEMENT_CACHE_LIMIT) {
      let oldest: { sql: string; entry: CachedStatement } | undefined;
      for (const [sql, entry] of this.stmts) {
        if (sql === excludeSql) continue; // 刚准备的新条目：本次不淘汰
        if (entry.openIterators > 0) continue; // 使用中：绝不淘汰
        if (!oldest || entry.lastUsed < oldest.entry.lastUsed) oldest = { sql, entry };
      }
      if (!oldest) break;
      this.stmts.delete(oldest.sql);
      finalizeStatement(oldest.entry.stmt);
    }
  }

  /** 批量写入时包在一个事务里（首次采集几十万条记录时快一个量级）。 */
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* 已回滚 */
      }
      throw e;
    }
  }

  /** 写入一条记录；重复（同会话同序号）返回 false。同时维护会话摘要。 */
  add(r: ContextRecord, source: string): boolean {
    const res = this.prepare(
      `INSERT OR IGNORE INTO ctx_records (harness, session_id, seq, ts, role, text, tool_name, is_error, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(r.harness, r.sessionId, r.seq, r.ts ?? null, r.role, r.text, r.toolName ?? null, r.isError ? 1 : 0, r.meta ? JSON.stringify(r.meta) : null);
    const isNew = res.changes > 0;
    const title = r.role === 'user' || r.role === 'summary' ? r.text.slice(0, 80) : null;
    this.prepare(
      `INSERT INTO ctx_sessions (harness, session_id, cwd, title, started_at, last_at, records, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (harness, session_id) DO UPDATE SET
         cwd = COALESCE(ctx_sessions.cwd, excluded.cwd),
         title = CASE WHEN ? = 'summary' THEN excluded.title ELSE COALESCE(ctx_sessions.title, excluded.title) END,
         started_at = COALESCE(ctx_sessions.started_at, excluded.started_at),
         last_at = CASE WHEN excluded.last_at > COALESCE(ctx_sessions.last_at, '') THEN excluded.last_at ELSE ctx_sessions.last_at END,
         records = ctx_sessions.records + ?`,
    ).run(r.harness, r.sessionId, r.cwd ?? null, title, r.ts ?? null, r.ts ?? null, isNew ? 1 : 0, source, r.role, isNew ? 1 : 0);
    return isNew;
  }

  /** 连接器提供的会话元信息（标题、目录、起止时间）：覆盖从记录推断出的值。 */
  setSessionMeta(harness: string, sessionId: string, meta: { cwd?: string; title?: string; startedAt?: string; lastAt?: string }, source: string): void {
    this.prepare(
      `INSERT INTO ctx_sessions (harness, session_id, cwd, title, started_at, last_at, records, source)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?)
       ON CONFLICT (harness, session_id) DO UPDATE SET
         cwd = COALESCE(excluded.cwd, ctx_sessions.cwd),
         title = COALESCE(excluded.title, ctx_sessions.title),
         started_at = COALESCE(excluded.started_at, ctx_sessions.started_at),
         last_at = CASE WHEN COALESCE(excluded.last_at, '') > COALESCE(ctx_sessions.last_at, '') THEN excluded.last_at ELSE ctx_sessions.last_at END`,
    ).run(harness, sessionId, meta.cwd ?? null, meta.title?.slice(0, 120) ?? null, meta.startedAt ?? null, meta.lastAt ?? null, source);
  }

  batchCursor(name: string): string | undefined {
    const r = this.prepare('SELECT cursor FROM ctx_batch_cursors WHERE name = ?').get(name) as Row | undefined;
    return r?.cursor;
  }

  setBatchCursor(name: string, cursor: string): void {
    this.prepare('INSERT OR REPLACE INTO ctx_batch_cursors (name, cursor) VALUES (?, ?)').run(name, cursor);
  }

  session(harness: string, sessionId: string): SessionInfo | undefined {
    const row = this.prepare('SELECT * FROM ctx_sessions WHERE harness = ? AND session_id = ?').get(harness, sessionId) as Row | undefined;
    return row ? toSession(row) : undefined;
  }

  recentSessions(opts: { harness?: string; cwd?: string; limit?: number } = {}): SessionInfo[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (opts.harness) (where.push('harness = ?'), args.push(opts.harness));
    if (opts.cwd) (where.push('cwd LIKE ?'), args.push(`${opts.cwd}%`));
    const sql = `SELECT * FROM ctx_sessions ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY last_at DESC LIMIT ?`;
    return (this.prepare(sql).all(...args, opts.limit ?? 20) as Row[]).map(toSession);
  }

  records(harness: string, sessionId: string, opts: { tail?: number; roles?: string[] } = {}): ContextRecord[] {
    const roles = opts.roles?.length ? `AND role IN (${opts.roles.map(() => '?').join(',')})` : '';
    const rows = this.prepare(`SELECT * FROM ctx_records WHERE harness = ? AND session_id = ? ${roles} ORDER BY seq DESC LIMIT ?`)
      .all(harness, sessionId, ...(opts.roles ?? []), opts.tail ?? 50) as Row[];
    return rows.reverse().map(toRecord);
  }

  /** 自然语言召回（多词打分）。 */
  recall(query: string, opts: { limit?: number; harness?: string } = {}): RecallHit[] {
    return recall(this.db, query, opts);
  }

  stats(): { harness: string; sessions: number; records: number; lastAt: string | null }[] {
    return this.prepare('SELECT harness, COUNT(*) AS sessions, SUM(records) AS records, MAX(last_at) AS lastAt FROM ctx_sessions GROUP BY harness ORDER BY harness')
      .all() as any[];
  }

  /**
   * 全文检索（只覆盖对话记录，不含工具调用/结果）。查询词 ≥ 3 个字符走 trigram 索引；
   * 更短的走不了索引，与 recall 的短词回退同一取舍：只在最近 SHORT_SCAN_WINDOW 条记录的
   * id 窗口内做 LIKE 扫描，避免全表扫描随记录数线性变慢。
   * 语义边界：窗口之外的很老记录对短词可能漏检（recall 早已如此），排序仍按 ts DESC。
   * 词数上限 MAX_SEARCH_TERMS：超出保留前 12 词（与 recall 的词数截断同一取舍），
   * 既封顶动态 LIKE 形状数，也避免用户/模型构造超长查询撑大语句缓存。
   */
  search(query: string, opts: { harness?: string; since?: string; limit?: number } = {}): SearchHit[] {
    const terms = query.split(/\s+/).filter(Boolean).slice(0, MAX_SEARCH_TERMS);
    if (!terms.length) return [];
    const filters: string[] = [];
    const args: (string | number)[] = [];
    // +r.harness 防止 SQLite 错选 UNIQUE(harness,session_id,seq) 索引引发全历史扫描与临时排序（与 recall 一致）。
    if (opts.harness) (filters.push('+r.harness = ?'), args.push(opts.harness));
    if (opts.since) (filters.push('r.ts >= ?'), args.push(opts.since));
    const extra = filters.length ? `AND ${filters.join(' AND ')}` : '';
    const limit = opts.limit ?? 10;
    let rows: Row[];
    if (terms.every((t) => [...t].length >= 3)) {
      const match = terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' AND ');
      rows = this.prepare(
        `SELECT r.*, s.title FROM ctx_fts f JOIN ctx_records r ON r.id = f.rowid
         LEFT JOIN ctx_sessions s ON s.harness = r.harness AND s.session_id = r.session_id
         WHERE ctx_fts MATCH ? ${extra} ORDER BY r.ts DESC LIMIT ?`,
      ).all(match, ...args, limit) as Row[];
    } else {
      const maxRow = this.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM ctx_records').get() as { m: number } | undefined;
      const floorId = Math.max(0, Number(maxRow?.m ?? 0) - SHORT_SCAN_WINDOW);
      const likes = terms.map(() => 'r.text LIKE ?').join(' AND ');
      rows = this.prepare(
        `SELECT r.*, s.title FROM ctx_records r
         LEFT JOIN ctx_sessions s ON s.harness = r.harness AND s.session_id = r.session_id
         WHERE r.id > ? AND (${likes}) ${extra} ORDER BY r.ts DESC LIMIT ?`,
      ).all(floorId, ...terms.map((t) => `%${t}%`), ...args, limit) as Row[];
    }
    return rows.map((r) => ({ ...toRecord(r), title: r.title ?? undefined }));
  }

  /** 组装接续用的上下文包：会话信息、最近若干轮、错误记录。 */
  bundle(harness: string, sessionId: string, tail = 30): ContextBundle | undefined {
    const session = this.session(harness, sessionId);
    if (!session) return undefined;
    const recentTurns = this.records(harness, sessionId, { tail });
    const errors = (
      this.prepare('SELECT * FROM ctx_records WHERE harness = ? AND session_id = ? AND is_error = 1 ORDER BY seq DESC LIMIT 5')
        .all(harness, sessionId) as Row[]
    )
      .reverse()
      .map(toRecord);
    return { session, recentTurns, errors };
  }

  // ---------- 采集游标 ----------
  cursor(path: string): { offset: number; line: number; size: number; mtimeMs: number } | undefined {
    const r = this.prepare('SELECT * FROM ctx_cursors WHERE path = ?').get(path) as Row | undefined;
    return r ? { offset: r.offset, line: r.line, size: r.size, mtimeMs: r.mtime_ms } : undefined;
  }

  setCursor(path: string, c: { offset: number; line: number; size: number; mtimeMs: number }): void {
    this.prepare('INSERT OR REPLACE INTO ctx_cursors (path, offset, line, size, mtime_ms) VALUES (?, ?, ?, ?, ?)')
      .run(path, c.offset, c.line, c.size, c.mtimeMs);
  }
}

/**
 * 释放被淘汰的语句。Node 26.4 的 StatementSync 没有显式 finalize/close API：
 * node_sqlite.cc 对其 MakeWeak()，丢掉最后一个引用后 GC 析构 ~StatementSync()
 * 会调用 sqlite3_finalize（DatabaseSync.close 也会统一 finalize）。因此淘汰 = 从缓存删除引用；
 * 在提供 Statement.close() 的更新版本上则显式调用立即释放。调用前提：语句必然闲置（见 evictIdleStatements）。
 */
function finalizeStatement(stmt: StatementSync): void {
  (stmt as StatementSync & { close?: () => void }).close?.();
}

function toSession(r: Row): SessionInfo {
  return {
    harness: r.harness,
    sessionId: r.session_id,
    cwd: r.cwd ?? undefined,
    title: r.title ?? undefined,
    startedAt: r.started_at ?? undefined,
    lastAt: r.last_at ?? undefined,
    records: r.records,
    source: r.source,
  };
}

function toRecord(r: Row): ContextRecord {
  return {
    harness: r.harness,
    sessionId: r.session_id,
    seq: r.seq,
    ts: r.ts ?? undefined,
    role: r.role,
    text: r.text,
    toolName: r.tool_name ?? undefined,
    isError: !!r.is_error,
    meta: r.meta ? JSON.parse(r.meta) : undefined,
  };
}

/** 把上下文包渲染成可直接喂给另一个 harness 的接续说明。 */
export function renderBundle(b: ContextBundle): string {
  const s = b.session;
  const lines = [
    `# 接续上下文：${s.harness} 会话 ${s.sessionId}`,
    `工作目录：${s.cwd ?? '未知'}｜开始：${s.startedAt ?? '?'}｜最后活动：${s.lastAt ?? '?'}`,
    s.title ? `主题：${s.title}` : '',
    '',
    '## 最近记录',
    ...b.recentTurns.map((r) => `- [${r.role}${r.toolName ? `:${r.toolName}` : ''}${r.isError ? ' ✗' : ''}] ${r.text.replace(/\s+/g, ' ').slice(0, 300)}`),
  ];
  if (b.errors.length) lines.push('', '## 未解决的错误', ...b.errors.map((r) => `- ${r.text.replace(/\s+/g, ' ').slice(0, 300)}`));
  return lines.filter((l, i) => l !== '' || i > 0).join('\n');
}
