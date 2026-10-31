// 基于 SQLite 的 harness 连接器：Hermes Agent、opencode、OpenClaw。只读打开，按 rowid 游标分批拉取。
import { join } from 'node:path';
import { existsSync, readdirSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';
import type { DatabaseSync } from 'node:sqlite';
import type { BatchConnector, BatchRecord, BatchResult, BatchSessionMeta } from '../../context/connector.ts';
import { homeDir, isoFromMs, openReadOnly, tableExists, textOf } from '../../context/connector.ts';

abstract class SqliteConnector implements BatchConnector {
  kind = 'batch' as const;
  abstract name: string;
  protected path: string;
  protected db?: DatabaseSync;
  constructor(path: string) {
    this.path = path;
  }
  available(): boolean {
    return existsSync(this.path);
  }
  source(): string {
    return this.path;
  }
  protected open(requiredTable: string): boolean {
    if (!this.db) {
      this.db = openReadOnly(this.path);
      if (this.db && !tableExists(this.db, requiredTable)) this.db = undefined;
    }
    return !!this.db;
  }
  protected maxRowid(table: string): number {
    return (this.db!.prepare(`SELECT MAX(rowid) AS m FROM ${table}`).get() as any)?.m ?? 0;
  }
  abstract poll(cursor: string | undefined, limit: number): BatchResult;
}

// ---------------- Hermes Agent：~/.hermes/state.db ----------------
// sessions(id, cwd, title, started_at REAL秒, ended_at, source)；messages(id, session_id, role, content, tool_calls, tool_name, timestamp REAL秒)
export class HermesConnector extends SqliteConnector {
  name = 'hermes';
  private metaDone = new Set<string>();
  constructor(path = join(homeDir(), '.hermes', 'state.db')) {
    super(path);
  }
  poll(cursor: string | undefined, limit: number): BatchResult {
    if (!this.open('messages')) return { records: [], cursor: cursor ?? '0', more: false };
    const from = Number(cursor ?? 0);
    const rows = this.db!
      .prepare(`SELECT id, session_id, role, content, tool_calls, tool_name, timestamp FROM messages WHERE id > ? AND role IN ('user','assistant','tool') ORDER BY id LIMIT ?`)
      .all(from, limit) as any[];
    const records: BatchRecord[] = [];
    const sids = new Set<string>();
    for (const r of rows) {
      sids.add(r.session_id);
      const ts = isoFromMs(r.timestamp);
      const text = typeof r.content === 'string' ? r.content : textOf(r.content);
      if (r.role === 'tool') {
        if (text) records.push({ sessionId: r.session_id, seq: r.id, ts, role: 'tool_result', toolName: r.tool_name ?? undefined, text });
        continue;
      }
      if (text) records.push({ sessionId: r.session_id, seq: r.id, ts, role: r.role, text });
      if (r.role === 'assistant' && r.tool_calls) {
        try {
          const calls = JSON.parse(r.tool_calls);
          for (const c of Array.isArray(calls) ? calls : []) {
            const fn = c.function ?? c;
            records.push({ sessionId: r.session_id, seq: r.id, ts, role: 'tool_call', toolName: fn.name, text: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}) });
          }
        } catch {
          /* 忽略坏数据 */
        }
      }
    }
    // 同一 message 行可能产出多条记录：序号用 id*4+k 保证唯一
    let k = 0;
    let lastId = -1;
    for (const rec of records) {
      k = rec.seq === lastId ? k + 1 : 0;
      lastId = rec.seq;
      rec.seq = rec.seq * 4 + k;
    }
    const sessions: BatchSessionMeta[] = [];
    const pending = [...sids].filter((s) => !this.metaDone.has(s));
    if (pending.length && tableExists(this.db!, 'sessions')) {
      const meta = this.db!.prepare(`SELECT id, cwd, title, started_at, ended_at, last_activity_at FROM sessions WHERE id IN (${pending.map(() => '?').join(',')})`).all(...pending) as any[];
      for (const m of meta) {
        this.metaDone.add(m.id);
        sessions.push({ sessionId: m.id, cwd: m.cwd ?? undefined, title: m.title ?? undefined, startedAt: isoFromMs(m.started_at), lastAt: isoFromMs(m.ended_at ?? m.last_activity_at) });
      }
    }
    const last = rows.length ? rows[rows.length - 1].id : from;
    return { records, sessions, cursor: String(last), more: rows.length > 0 && last < this.maxRowid('messages') };
  }
}

// ---------------- opencode：~/.local/share/opencode/opencode.db ----------------
// session(id, directory, title, time_created ms)；message(id, session_id, time_created, data JSON{role})；part(id, message_id, session_id, time_created, data JSON{type,text,tool,state})
export class OpencodeConnector extends SqliteConnector {
  name = 'opencode';
  private metaDone = new Set<string>();
  constructor(path = join(homeDir(), '.local', 'share', 'opencode', 'opencode.db')) {
    super(path);
  }
  poll(cursor: string | undefined, limit: number): BatchResult {
    if (!this.open('part')) return { records: [], cursor: cursor ?? '0', more: false };
    const from = Number(cursor ?? 0);
    const rows = this.db!
      .prepare(
        `SELECT p.rowid AS rid, p.session_id, p.time_created, p.data AS pdata, m.data AS mdata FROM part p
         LEFT JOIN message m ON m.id = p.message_id WHERE p.rowid > ? ORDER BY p.rowid LIMIT ?`,
      )
      .all(from, limit) as any[];
    const records: BatchRecord[] = [];
    const sids = new Set<string>();
    for (const r of rows) {
      sids.add(r.session_id);
      let p: any, m: any;
      try {
        p = JSON.parse(r.pdata);
        m = r.mdata ? JSON.parse(r.mdata) : {};
      } catch {
        continue;
      }
      const ts = isoFromMs(r.time_created);
      const role = m.role === 'user' ? 'user' : 'assistant';
      if (p.type === 'text' && p.text) records.push({ sessionId: r.session_id, seq: r.rid, ts, role, text: p.text, meta: m.modelID ? { model: m.modelID } : undefined });
      else if (p.type === 'tool') {
        const input = p.state?.input ?? p.input;
        const output = p.state?.output;
        records.push({
          sessionId: r.session_id,
          seq: r.rid,
          ts,
          role: 'tool_call',
          toolName: p.tool,
          text: `${JSON.stringify(input ?? {})}${output ? `\n→ ${String(output)}` : ''}`,
          isError: p.state?.status === 'error',
        });
      }
    }
    const sessions: BatchSessionMeta[] = [];
    const pending = [...sids].filter((s) => !this.metaDone.has(s));
    if (pending.length && tableExists(this.db!, 'session')) {
      const meta = this.db!.prepare(`SELECT id, directory, title, time_created, time_updated FROM session WHERE id IN (${pending.map(() => '?').join(',')})`).all(...pending) as any[];
      for (const s of meta) {
        this.metaDone.add(s.id);
        sessions.push({ sessionId: s.id, cwd: s.directory ?? undefined, title: s.title ?? undefined, startedAt: isoFromMs(s.time_created), lastAt: isoFromMs(s.time_updated) });
      }
    }
    const last = rows.length ? rows[rows.length - 1].rid : from;
    return { records, sessions, cursor: String(last), more: rows.length > 0 && last < this.maxRowid('part') };
  }
}

// ---------------- OpenClaw：~/.openclaw/agents/<agent>/agent/openclaw-agent.sqlite ----------------
// session_windows(session_id, display_name, started_at, ended_at, status, model)；
// transcript_events(session_id, seq, event_json | event_zstd, created_at)，event 为 pi-agent 风格
//   {type:"message", message:{role:user|assistant|toolResult, content, provenance{kind}}, timestamp}
// 会话 ID 加上 agent 名前缀；系统注入的心跳（provenance.kind 非 user）不入库。
export class OpenClawConnector implements BatchConnector {
  kind = 'batch' as const;
  name = 'openclaw';
  private root: string;
  private agents?: OpenClawAgent[];
  constructor(root = join(homeDir(), '.openclaw', 'agents')) {
    this.root = root;
  }
  available(): boolean {
    return this.list().length > 0;
  }
  source(): string {
    return this.root;
  }
  private list(): OpenClawAgent[] {
    if (this.agents) return this.agents;
    this.agents = [];
    if (!existsSync(this.root)) return this.agents;
    for (const a of readdirSync(this.root).sort()) {
      const p = join(this.root, a, 'agent', 'openclaw-agent.sqlite');
      if (existsSync(p)) this.agents.push(new OpenClawAgent(a, p));
    }
    return this.agents;
  }
  /** 游标为 JSON：{ <agent>: lastRowid } */
  poll(cursor: string | undefined, limit: number): BatchResult {
    let cur: Record<string, number> = {};
    try {
      cur = cursor ? JSON.parse(cursor) : {};
    } catch {
      cur = {};
    }
    const records: BatchRecord[] = [];
    const sessions: BatchSessionMeta[] = [];
    let more = false;
    const agents = this.list();
    const per = Math.max(50, Math.floor(limit / Math.max(1, agents.length)));
    for (const a of agents) {
      const r = a.poll(cur[a.agent] ?? 0, per);
      records.push(...r.records);
      sessions.push(...r.sessions);
      cur[a.agent] = r.last;
      more ||= r.more;
    }
    return { records, sessions, cursor: JSON.stringify(cur), more };
  }
}

class OpenClawAgent {
  agent: string;
  private path: string;
  private db?: DatabaseSync;
  private hasZstd = false;
  private metaDone = new Set<string>();
  constructor(agent: string, path: string) {
    this.agent = agent;
    this.path = path;
  }
  poll(from: number, limit: number): { records: BatchRecord[]; sessions: BatchSessionMeta[]; last: number; more: boolean } {
    if (!this.db) {
      this.db = openReadOnly(this.path);
      if (this.db && !tableExists(this.db, 'transcript_events')) this.db = undefined;
      if (this.db) this.hasZstd = (this.db.prepare('PRAGMA table_info(transcript_events)').all() as any[]).some((c) => c.name === 'event_zstd');
    }
    if (!this.db) return { records: [], sessions: [], last: from, more: false };
    const rows = this.db
      .prepare(`SELECT rowid AS rid, session_id, seq, event_json${this.hasZstd ? ', event_zstd' : ''}, created_at FROM transcript_events WHERE rowid > ? ORDER BY rowid LIMIT ?`)
      .all(from, limit) as any[];
    const records: BatchRecord[] = [];
    const sids = new Set<string>();
    for (const r of rows) {
      let json: string | undefined = r.event_json ?? undefined;
      if (!json && r.event_zstd) {
        try {
          json = zstdDecompressSync(Buffer.from(r.event_zstd)).toString('utf8');
        } catch {
          continue;
        }
      }
      if (!json) continue;
      let ev: any;
      try {
        ev = JSON.parse(json);
      } catch {
        continue;
      }
      if (ev?.type !== 'message' || !ev.message) continue;
      const m = ev.message;
      const sid = `${this.agent}:${r.session_id}`;
      sids.add(r.session_id);
      const ts = typeof ev.timestamp === 'string' ? ev.timestamp : isoFromMs(ev.timestamp ?? r.created_at);
      const base = { sessionId: sid, seq: r.rid, ts, meta: m.model ? { model: m.model } : undefined };
      if (m.role === 'user') {
        const kind = m.provenance?.kind;
        if (kind && kind !== 'user' && kind !== 'owner' && kind !== 'human') continue; // 系统注入的心跳等
        const text = textOf(m.content);
        if (text && !/^(HEARTBEAT|\[heartbeat\])/i.test(text)) records.push({ ...base, role: 'user', text });
      } else if (m.role === 'assistant') {
        for (const c of Array.isArray(m.content) ? m.content : [{ type: 'text', text: m.content }]) {
          if (c?.type === 'text' && c.text) records.push({ ...base, role: 'assistant', text: c.text });
          else if (c?.type === 'toolCall') records.push({ ...base, role: 'tool_call', toolName: c.name, text: typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments ?? {}) });
        }
      } else if (m.role === 'toolResult') {
        const text = textOf(m.content);
        if (text) records.push({ ...base, role: 'tool_result', toolName: m.toolName, text, isError: !!m.isError, cwd: m.details?.cwd });
      }
    }
    // 同一行多条记录：序号 rid*8+k
    let k = 0;
    let lastSeq = -1;
    for (const rec of records) {
      k = rec.seq === lastSeq ? k + 1 : 0;
      lastSeq = rec.seq;
      rec.seq = rec.seq * 8 + k;
    }
    const sessions: BatchSessionMeta[] = [];
    const pending = [...sids].filter((s) => !this.metaDone.has(s));
    if (pending.length && tableExists(this.db, 'session_windows')) {
      const meta = this.db.prepare(`SELECT session_id, display_name, started_at, ended_at, updated_at FROM session_windows WHERE session_id IN (${pending.map(() => '?').join(',')})`).all(...pending) as any[];
      for (const s of meta) {
        this.metaDone.add(s.session_id);
        sessions.push({ sessionId: `${this.agent}:${s.session_id}`, title: s.display_name ? `[${this.agent}] ${s.display_name}` : `[${this.agent}]`, startedAt: isoFromMs(s.started_at) ?? s.started_at, lastAt: isoFromMs(s.ended_at ?? s.updated_at) ?? (s.ended_at ?? undefined) });
      }
    }
    const last = rows.length ? rows[rows.length - 1].rid : from;
    const max = (this.db.prepare('SELECT MAX(rowid) AS m FROM transcript_events').get() as any)?.m ?? 0;
    return { records, sessions, last, more: rows.length > 0 && last < max };
  }
}
