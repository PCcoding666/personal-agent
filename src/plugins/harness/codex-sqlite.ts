// Codex 会话接入（首选）：直接读 ~/.codex 下已结构化的 SQLite，只读模式打开。
//   state_5.sqlite         threads(id, cwd, title, first_user_message, created_at, updated_at, source, archived)
//   thread_history_1.sqlite thread_items(thread_id, turn_id, item_id, rollout_ordinal, created_at_ms, item_json, item_type)
//     item_type ∈ userMessage / agentMessage / reasoning / commandExecution / fileChange / mcpToolCall / subAgentActivity / ...
// 游标 = thread_items 的 rowid；每次最多拉 limit 行。
// rollout-*.jsonl[.zst] 作为兜底由 codex.ts（文件型连接器）处理，二者取其一。
import { join } from 'node:path';
import { existsSync, readdirSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { BatchConnector, BatchRecord, BatchResult, BatchSessionMeta } from '../../context/connector.ts';
import { columns, homeDir, isoFromMs, openReadOnly, tableExists, textOf } from '../../context/connector.ts';

export class CodexSqliteConnector implements BatchConnector {
  kind = 'batch' as const;
  name = 'codex';
  private root: string;
  private history?: DatabaseSync;
  private state?: DatabaseSync;
  private metaLoadedFor = new Set<string>();
  constructor(root = join(homeDir(), '.codex')) {
    this.root = root;
  }

  static historyPath(root: string): string | undefined {
    if (!existsSync(root)) return undefined;
    const files = readdirSync(root).filter((f) => /^thread_history_\d+\.sqlite$/.test(f)).sort((a, b) => num(b) - num(a));
    return files.length ? join(root, files[0]) : undefined;
  }

  static statePath(root: string): string | undefined {
    if (!existsSync(root)) return undefined;
    const files = readdirSync(root).filter((f) => /^state_\d+\.sqlite$/.test(f)).sort((a, b) => num(b) - num(a));
    return files.length ? join(root, files[0]) : undefined;
  }

  available(): boolean {
    return !!CodexSqliteConnector.historyPath(this.root);
  }

  source(): string {
    return CodexSqliteConnector.historyPath(this.root) ?? this.root;
  }

  private open(): boolean {
    if (!this.history) {
      const p = CodexSqliteConnector.historyPath(this.root);
      this.history = p ? openReadOnly(p) : undefined;
      if (this.history && !tableExists(this.history, 'thread_items')) this.history = undefined;
    }
    if (!this.state) {
      const p = CodexSqliteConnector.statePath(this.root);
      this.state = p ? openReadOnly(p) : undefined;
      if (this.state && !tableExists(this.state, 'threads')) this.state = undefined;
    }
    return !!this.history;
  }

  poll(cursor: string | undefined, limit: number): BatchResult {
    if (!this.open()) return { records: [], cursor: cursor ?? '0', more: false };
    const from = Number(cursor ?? 0);
    const rows = this.history!
      .prepare(
        `SELECT rowid AS rid, thread_id, item_type, item_json, created_at_ms FROM thread_items
         WHERE rowid > ? AND item_type IN ('userMessage','agentMessage','commandExecution','fileChange','mcpToolCall','webSearch','plan')
         ORDER BY rowid LIMIT ?`,
      )
      .all(from, limit) as any[];
    // 判断是否还有更多：看最大 rowid
    const maxRow = (this.history!.prepare('SELECT MAX(rowid) AS m FROM thread_items').get() as any)?.m ?? 0;
    const records: BatchRecord[] = [];
    const threads = new Set<string>();
    for (const r of rows) {
      threads.add(r.thread_id);
      const rec = itemToRecord(r.item_type, r.item_json);
      if (!rec) continue;
      records.push({ ...rec, sessionId: r.thread_id, seq: r.rid, ts: isoFromMs(r.created_at_ms) });
    }
    const sessions = this.threadMeta([...threads].filter((t) => !this.metaLoadedFor.has(t)));
    for (const s of sessions) this.metaLoadedFor.add(s.sessionId);
    const last = rows.length ? rows[rows.length - 1].rid : from;
    return { records, sessions, cursor: String(last), more: last < maxRow && rows.length > 0 };
  }

  private threadMeta(ids: string[]): BatchSessionMeta[] {
    if (!this.state || !ids.length) return [];
    const cols = columns(this.state, 'threads');
    const out: BatchSessionMeta[] = [];
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200);
      const rows = this.state.prepare(`SELECT * FROM threads WHERE id IN (${chunk.map(() => '?').join(',')})`).all(...chunk) as any[];
      for (const r of rows) {
        out.push({
          sessionId: r.id,
          cwd: r.cwd ?? undefined,
          title: (r.title || r.name || r.first_user_message || r.preview || undefined)?.toString().slice(0, 120),
          startedAt: isoFromMs(cols.has('created_at_ms') ? r.created_at_ms : r.created_at),
          lastAt: isoFromMs(cols.has('updated_at_ms') ? r.updated_at_ms : r.updated_at),
        });
      }
    }
    return out;
  }
}

function num(f: string): number {
  return Number(f.match(/_(\d+)\./)?.[1] ?? 0);
}

/** 把 thread_items.item_json 转成统一记录。字段名按常见结构尽力提取。 */
export function itemToRecord(type: string, json: string): Omit<BatchRecord, 'sessionId' | 'seq'> | undefined {
  let it: any;
  try {
    it = JSON.parse(json);
  } catch {
    return undefined;
  }
  const inner = it?.item ?? it?.payload ?? it;
  const pick = (...keys: string[]) => {
    for (const k of keys) {
      const v = inner?.[k] ?? it?.[k];
      if (typeof v === 'string' && v) return v;
      if (Array.isArray(v)) {
        const t = textOf(v);
        if (t) return t;
      }
    }
    return '';
  };
  switch (type) {
    case 'userMessage': {
      const text = pick('text', 'content', 'message');
      return text && !/^\s*<(environment_context|user_instructions|permissions|INSTRUCTIONS)/.test(text) ? { role: 'user', text } : undefined;
    }
    case 'agentMessage': {
      const text = pick('text', 'content', 'message');
      return text ? { role: 'assistant', text } : undefined;
    }
    case 'plan': {
      const text = pick('text', 'plan', 'content');
      return text ? { role: 'assistant', text: `[计划]\n${text}` } : undefined;
    }
    case 'commandExecution': {
      const cmd = pick('command', 'cmd');
      const out = pick('aggregatedOutput', 'output', 'stdout');
      const exit = inner?.exitCode ?? inner?.exit_code;
      const status = String(inner?.status ?? '');
      const isError = (typeof exit === 'number' && exit !== 0) || /fail|error/i.test(status);
      return { role: 'tool_call', toolName: 'shell', text: cmd ? `$ ${cmd}\n${out}`.trim() : out, isError };
    }
    case 'mcpToolCall': {
      const name = [inner?.server, inner?.tool ?? inner?.name].filter(Boolean).join('/') || 'mcp';
      const args = inner?.arguments ?? inner?.args;
      const result = pick('result', 'output');
      return { role: 'tool_call', toolName: name, text: `${typeof args === 'string' ? args : JSON.stringify(args ?? {})}${result ? `\n→ ${result}` : ''}`, isError: !!inner?.error };
    }
    case 'fileChange': {
      const changes = Array.isArray(inner?.changes) ? inner.changes : [];
      const files = changes.map((c: any) => `${c.kind ?? 'edit'} ${c.path ?? ''}`).join(', ');
      return files ? { role: 'tool_call', toolName: 'file_change', text: files } : undefined;
    }
    case 'webSearch': {
      const q = pick('query');
      return q ? { role: 'tool_call', toolName: 'web_search', text: q } : undefined;
    }
    default:
      return undefined;
  }
}
