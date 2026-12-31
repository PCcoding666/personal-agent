// 事件持久化与去重、任务、订阅、审批、操作记录、操作权。单机 SQLite，后续可换成 RDS/PolarDB。
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import type { InboundEvent, StoredEvent, EventStatus, Task, TaskState } from '../core/types.ts';
import type { HarnessProcessInfo, OutboundMessage } from '../core/plugin.ts';
import { ACTIVE_STATES } from '../core/types.ts';
import { isRequestId, newRequestId } from './trace.ts';

export type Clock = () => Date;
export const MESSAGE_DISCARDED = 2;
export const MESSAGE_UNKNOWN = 3;

export interface PendingMessage {
  id: number;
  ownerId: string;
  body: OutboundMessage;
  attempts: number;
  /** 最近一次发送失败的原因，以及退避后的下次重试时间（ISO）。 */
  lastError?: string;
  nextAttemptAt?: string;
  createdAt: string;
}

export interface StoredLease {
  resource: string;
  holder: string;
  token: string;
  acquiredAt: string;
  runnerPid?: number;
  runnerMeta?: HarnessProcessInfo;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  external_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  topic_key TEXT,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new',
  task_id TEXT,
  received_at TEXT NOT NULL,
  request_id TEXT,
  UNIQUE (source, external_id)
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  outcome TEXT,
  checkpoint TEXT,
  waiting_for TEXT,
  wake_at TEXT,
  result TEXT,
  last_progress_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  origin TEXT,
  request_id TEXT
);
CREATE TABLE IF NOT EXISTS subscriptions (
  owner_id TEXT NOT NULL,
  topic_key TEXT NOT NULL,
  task_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, topic_key)
);
CREATE TABLE IF NOT EXISTS task_inbox (
  task_id TEXT NOT NULL,
  event_id INTEGER NOT NULL,
  consumed INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (task_id, event_id)
);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  state TEXT NOT NULL,            -- pending / approved / rejected / expired
  expires_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE TABLE IF NOT EXISTS actions (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  idem_key TEXT NOT NULL,
  detail TEXT,
  state TEXT NOT NULL,            -- prepared / committed / unknown / failed
  result TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (task_id, kind, idem_key)
);
CREATE TABLE IF NOT EXISTS leases (
  resource TEXT PRIMARY KEY,      -- 例如 workspace:<工作目录>
  holder TEXT NOT NULL,           -- agent:<taskId> / human:<userId>
  token TEXT NOT NULL,
  acquired_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id TEXT NOT NULL,
  body TEXT NOT NULL,
  sent INTEGER NOT NULL DEFAULT 0, -- 0 pending, 1 sent, 2 discarded
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
`;

export function contentHash(content: unknown): string {
  return createHash('sha256').update(stableStringify(content)).digest('hex');
}

function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const o = v as Record<string, unknown>;
  // 跳过 undefined：与 JSON 往返（检查点落库）后的对象保持同一哈希
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(',')}}`;
}

type Row = Record<string, any>;

const uncertainWrite = "state='unknown' AND kind IN ('phone_call','run_harness','mobile_queue_ticket','mobile_commit_action')";
const issuedMobileWrite = "state IN ('unknown','committed') AND kind IN ('mobile_queue_ticket','mobile_commit_action')";

// Keep the scheduling state immutable for readers that know only the original lifecycle.
// The old worker wrote a fixed cancellation sentence for denials. Only a matching approval
// record proves a denial; a sentence on its own cannot establish the outcome of an action.
export const taskDisplaySql = `CASE
  WHEN tasks.state='failed' AND (tasks.outcome='unknown' OR EXISTS (
    SELECT 1 FROM actions WHERE task_id=tasks.id AND ${uncertainWrite}
  )) THEN 'unknown'
  WHEN tasks.state='done' AND tasks.outcome='rejected' THEN 'rejected'
  WHEN tasks.state='done' AND tasks.result='已按你的要求取消「'||tasks.title||'」。'
    THEN CASE WHEN (SELECT state FROM approvals WHERE task_id=tasks.id AND owner_id=tasks.owner_id ORDER BY rowid DESC LIMIT 1)='rejected'
      THEN 'rejected' ELSE 'unknown' END
  WHEN tasks.state='cancelled' AND tasks.outcome IN ('stop_pending','stopped') THEN tasks.outcome
  WHEN tasks.state='cancelled' AND (tasks.outcome='unknown' OR EXISTS (
    SELECT 1 FROM actions WHERE task_id=tasks.id AND ${issuedMobileWrite}
  )) THEN 'unknown'
  WHEN tasks.state='cancelled' AND tasks.kind='computer_task' THEN 'unknown'
  ELSE tasks.state END`;

export function taskDisplayState(db: DatabaseSync, task: Pick<Task,'id'|'ownerId'|'state'>): string {
  if (!['done','failed','cancelled'].includes(task.state)) return task.state;
  const row = db.prepare(`SELECT ${taskDisplaySql} AS display_state FROM tasks WHERE id=? AND owner_id=?`).get(task.id, task.ownerId);
  return String(row?.display_state ?? 'unknown');
}

export class Store {
  readonly db: DatabaseSync;
  private now: Clock;
  constructor(path = ':memory:', now: Clock = () => new Date()) {
    this.now = now;
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;');
    this.db.exec(SCHEMA);
    for (const sql of [
      'ALTER TABLE tasks ADD COLUMN origin TEXT',
      'ALTER TABLE events ADD COLUMN request_id TEXT',
      'ALTER TABLE tasks ADD COLUMN request_id TEXT',
      'ALTER TABLE tasks ADD COLUMN outcome TEXT',
      // 发件箱：最近一次失败原因，以及退避后的下次重试时间
      'ALTER TABLE messages ADD COLUMN last_error TEXT',
      'ALTER TABLE messages ADD COLUMN next_attempt_at TEXT',
      'ALTER TABLE leases ADD COLUMN runner_pid INTEGER',
      'ALTER TABLE leases ADD COLUMN runner_meta TEXT',
      'CREATE UNIQUE INDEX IF NOT EXISTS events_request_id ON events(request_id) WHERE request_id IS NOT NULL',
      'CREATE INDEX IF NOT EXISTS tasks_request_id ON tasks(request_id) WHERE request_id IS NOT NULL',
      "CREATE INDEX IF NOT EXISTS tasks_pending_stops ON tasks(owner_id, wake_at) WHERE state='cancelled' AND outcome='stop_pending'",
    ]) {
      try {
        this.db.exec(sql);
      } catch {
        /* 列已存在 */
      }
    }
  }

  private ts(): string {
    return this.now().toISOString();
  }

  // ---------- 事件 ----------
  /** 写入事件。重复（source + externalId 已存在）返回 null。 */
  insertEvent(e: InboundEvent): StoredEvent | null {
    let requestId = isRequestId(e.requestId) ? e.requestId : newRequestId();
    // INSERT OR IGNORE 可能命中两个唯一约束之一：(source, external_id) 或 request_id 部分索引。
    // requestId 只有 48 位，碰撞时不能把一条全新事件当成重复静默丢弃：换号重试（有界）。
    for (let attempt = 0; attempt < 5; attempt++) {
      const r = this.db
        .prepare(
          `INSERT OR IGNORE INTO events (source, external_id, owner_id, topic_key, body, received_at, request_id)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(e.source, e.externalId, e.ownerId, e.topicKey ?? null, JSON.stringify(e), this.ts(), requestId);
      if (r.changes > 0) return this.getEvent(Number(r.lastInsertRowid))!;
      if (this.getEventByExternalId(e.source, e.externalId)) return null; // 真重复
      requestId = newRequestId(); // 命中的是 request_id 索引：换一个重试
    }
    return null;
  }

  getEvent(id: number): StoredEvent | undefined {
    const row = this.db.prepare('SELECT * FROM events WHERE id = ?').get(id) as Row | undefined;
    return row ? this.toEvent(row) : undefined;
  }

  getEventByRequestId(requestId: string): StoredEvent | undefined {
    if (!isRequestId(requestId)) return undefined;
    const row = this.db.prepare('SELECT * FROM events WHERE request_id = ?').get(requestId) as Row | undefined;
    return row ? this.toEvent(row) : undefined;
  }

  getEventByExternalId(source: string, externalId: string): StoredEvent | undefined {
    const row = this.db.prepare('SELECT * FROM events WHERE source = ? AND external_id = ?').get(source, externalId) as Row | undefined;
    return row ? this.toEvent(row) : undefined;
  }

  setEventStatus(id: number, status: EventStatus, taskId?: string): void {
    this.db.prepare('UPDATE events SET status = ?, task_id = COALESCE(?, task_id) WHERE id = ?').run(status, taskId ?? null, id);
  }

  /** 进程重启后，找出还没处理完的事件重新处理。 */
  pendingEvents(): StoredEvent[] {
    return (this.db.prepare("SELECT * FROM events WHERE status = 'new' ORDER BY id").all() as Row[]).map((r) => this.toEvent(r));
  }

  private toEvent(row: Row): StoredEvent {
    const parsed = JSON.parse(row.body);
    return {
      ...parsed,
      id: row.id,
      status: row.status,
      taskId: row.task_id ?? undefined,
      receivedAt: row.received_at,
      requestId: (row.request_id as string | null) ?? (isRequestId(parsed.requestId) ? parsed.requestId : undefined),
    };
  }

  // ---------- 任务 ----------
  createTask(ownerId: string, title: string, kind: string, origin?: string, requestId?: string): Task {
    const t = this.ts();
    const id = `task_${randomUUID().slice(0, 8)}`;
    const safeReqId = isRequestId(requestId) ? requestId : null;
    this.db
      .prepare(
        `INSERT INTO tasks (id, owner_id, title, kind, state, last_progress_at, created_at, updated_at, origin, request_id)
         VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)`,
      )
      .run(id, ownerId, title, kind, t, t, t, origin ?? null, safeReqId);
    return this.getTask(id)!;
  }

  getTask(id: string): Task | undefined {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Row | undefined;
    return row ? this.toTask(row) : undefined;
  }

  activeTasks(ownerId?: string): Task[] {
    const states = ACTIVE_STATES.map((s) => `'${s}'`).join(',');
    const sql = `SELECT * FROM tasks WHERE state IN (${states})${ownerId ? ' AND owner_id = ?' : ''} ORDER BY created_at,rowid`;
    const rows = (ownerId ? this.db.prepare(sql).all(ownerId) : this.db.prepare(sql).all()) as Row[];
    return rows.map((r) => this.toTask(r));
  }

  /** These tasks must remain visible, but must never re-enter the execution queue. */
  pendingStops(ownerId: string): Task[] {
    const rows = this.db.prepare("SELECT * FROM tasks WHERE owner_id=? AND state='cancelled' AND outcome='stop_pending' ORDER BY wake_at").all(ownerId);
    return rows.map(row => this.toTask(row));
  }

  updateTask(
    id: string,
    patch: Partial<Pick<Task, 'state' | 'outcome' | 'checkpoint' | 'waitingFor' | 'wakeAt' | 'result'>>,
    progress = false,
  ): Task {
    const cur = this.getTask(id);
    if (!cur) throw new Error(`任务不存在：${id}`);
    const next = { ...cur, ...patch };
    const t = this.ts();
    this.db
      .prepare(
        `UPDATE tasks SET state = ?, outcome = ?, checkpoint = ?, waiting_for = ?, wake_at = ?, result = ?,
         updated_at = ?, last_progress_at = ? WHERE id = ?`,
      )
      .run(
        next.state,
        next.outcome ?? null,
        next.checkpoint === undefined ? null : JSON.stringify(next.checkpoint),
        next.waitingFor ?? null,
        next.wakeAt ?? null,
        next.result ?? null,
        t,
        progress ? t : cur.lastProgressAt,
        id,
      );
    return this.getTask(id)!;
  }

  private toTask(row: Row): Task {
    return {
      id: row.id,
      ownerId: row.owner_id,
      title: row.title,
      kind: row.kind,
      origin: (row.origin as string | null) ?? undefined,
      state: row.state as TaskState,
      outcome: row.outcome ?? undefined,
      checkpoint: row.checkpoint ? JSON.parse(row.checkpoint) : undefined,
      waitingFor: row.waiting_for ?? undefined,
      wakeAt: row.wake_at ?? undefined,
      result: row.result ?? undefined,
      lastProgressAt: row.last_progress_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      requestId: (row.request_id as string | null) ?? undefined,
    };
  }

  // ---------- 任务收件箱 ----------
  enqueueForTask(taskId: string, eventId: number): void {
    this.db.prepare('INSERT OR IGNORE INTO task_inbox (task_id, event_id) VALUES (?, ?)').run(taskId, eventId);
  }

  takeInbox(taskId: string): StoredEvent[] {
    const rows = this.db
      .prepare(
        `SELECT e.* FROM task_inbox i JOIN events e ON e.id = i.event_id
         WHERE i.task_id = ? AND i.consumed = 0 ORDER BY e.id`,
      )
      .all(taskId) as Row[];
    this.db.prepare('UPDATE task_inbox SET consumed = 1 WHERE task_id = ? AND consumed = 0').run(taskId);
    return rows.map((r) => this.toEvent(r));
  }

  // ---------- 订阅 ----------
  subscribe(ownerId: string, topicKey: string, taskId: string): void {
    this.db
      .prepare('INSERT OR REPLACE INTO subscriptions (owner_id, topic_key, task_id, created_at) VALUES (?, ?, ?, ?)')
      .run(ownerId, topicKey, taskId, this.ts());
  }

  findSubscriber(ownerId: string, topicKey: string): Task | undefined {
    const row = this.db
      .prepare('SELECT task_id FROM subscriptions WHERE owner_id = ? AND topic_key = ?')
      .get(ownerId, topicKey) as Row | undefined;
    if (!row) return undefined;
    const task = this.getTask(row.task_id);
    return task && ACTIVE_STATES.includes(task.state) ? task : undefined;
  }

  unsubscribeTask(taskId: string): void {
    this.db.prepare('DELETE FROM subscriptions WHERE task_id = ?').run(taskId);
  }

  // ---------- 审批（与内容哈希绑定） ----------
  createApproval(taskId: string, ownerId: string, summary: string, content: unknown, ttlMs: number): string {
    const id = `appr_${randomUUID().slice(0, 8)}`;
    const expires = new Date(this.now().getTime() + ttlMs).toISOString();
    this.db
      .prepare(
        `INSERT INTO approvals (id, task_id, owner_id, summary, content_hash, state, expires_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(id, taskId, ownerId, summary, contentHash(content), expires);
    return id;
  }

  getApproval(id: string): Row | undefined {
    return this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as Row | undefined;
  }

  decideApproval(id: string, approve: boolean): Row {
    const a = this.getApproval(id);
    if (!a) throw new Error(`审批不存在：${id}`);
    if (a.state !== 'pending') throw new Error(`审批已处理：${a.state}`);
    const state = this.now().toISOString() > a.expires_at ? 'expired' : approve ? 'approved' : 'rejected';
    this.db.prepare('UPDATE approvals SET state = ?, decided_at = ? WHERE id = ?').run(state, this.ts(), id);
    return this.getApproval(id)!;
  }

  /** 把到期仍未处理的审批标为 expired，返回这些审批（供控制服务关闭对应任务）。 */
  expirePendingApprovals(): Row[] {
    const nowIso = this.now().toISOString();
    const rows = this.db.prepare("SELECT * FROM approvals WHERE state = 'pending' AND expires_at < ?").all(nowIso) as Row[];
    for (const a of rows) this.db.prepare("UPDATE approvals SET state = 'expired', decided_at = ? WHERE id = ?").run(this.ts(), a.id);
    return rows;
  }

  /** 已批准、未过期、且内容未变动才算有效；内容变动需重新审批。 */
  isApprovalValid(id: string, content: unknown): boolean {
    const a = this.getApproval(id);
    if (!a || a.state !== 'approved') return false;
    if (this.now().toISOString() > a.expires_at) return false;
    return a.content_hash === contentHash(content);
  }

  // ---------- 操作记录（有副作用的动作） ----------
  hasUncertainWrite(taskId:string):boolean {
    return !!this.db.prepare(`SELECT 1 FROM actions WHERE task_id=? AND ${uncertainWrite} LIMIT 1`).get(taskId);
  }

  hasIssuedMobileWrite(taskId:string):boolean {
    return !!this.db.prepare(`SELECT 1 FROM actions WHERE task_id=? AND ${issuedMobileWrite} LIMIT 1`).get(taskId);
  }

  prepareAction(taskId: string, kind: string, key: string, detail?: unknown): { id: string; state: string; result?: string } {
    const existing = this.db
      .prepare('SELECT * FROM actions WHERE task_id = ? AND kind = ? AND idem_key = ?')
      .get(taskId, kind, key) as Row | undefined;
    if (existing) return { id: existing.id, state: existing.state, result: existing.result ?? undefined };
    const id = `act_${randomUUID().slice(0, 8)}`;
    this.db
      .prepare(
        `INSERT INTO actions (id, task_id, kind, idem_key, detail, state, updated_at) VALUES (?, ?, ?, ?, ?, 'prepared', ?)`,
      )
      .run(id, taskId, kind, key, detail === undefined ? null : JSON.stringify(detail), this.ts());
    return { id, state: 'prepared' };
  }

  setActionState(id: string, state: 'committed' | 'unknown' | 'failed', result?: string): void {
    this.db.prepare('UPDATE actions SET state = ?, result = COALESCE(?, result), updated_at = ? WHERE id = ?').run(state, result ?? null, this.ts(), id);
  }

  retryUnstartedAction(id: string, taskId: string): void {
    this.db.prepare("UPDATE actions SET state='prepared', updated_at=? WHERE id=? AND task_id=? AND state='unknown'").run(this.ts(),id,taskId);
  }

  /** 按当前步骤的 actionId / approvalId（或时间+插入顺序）查询最新一条电话拨号操作记录，避免误选中历史已完成步骤。 */
  latestPhoneAction(
    taskId: string,
    opts?: { actionId?: string; approvalId?: string },
  ): { id: string; state: string; result?: string; idemKey: string } | undefined {
    let row: Row | undefined;
    if (opts?.actionId) {
      row = this.db
        .prepare("SELECT id, state, result, idem_key FROM actions WHERE task_id = ? AND kind = 'phone_call' AND id = ?")
        .get(taskId, opts.actionId) as Row | undefined;
    } else if (opts?.approvalId) {
      row = this.db
        .prepare("SELECT id, state, result, idem_key FROM actions WHERE task_id = ? AND kind = 'phone_call' AND idem_key = ?")
        .get(taskId, opts.approvalId) as Row | undefined;
    } else {
      row = this.db
        .prepare("SELECT id, state, result, idem_key FROM actions WHERE task_id = ? AND kind = 'phone_call' ORDER BY updated_at DESC, rowid DESC LIMIT 1")
        .get(taskId) as Row | undefined;
    }
    if (!row) return undefined;
    return {
      id: String(row.id),
      state: String(row.state),
      result: typeof row.result === 'string' ? row.result : undefined,
      idemKey: String(row.idem_key),
    };
  }

  // ---------- 操作权互斥 ----------
  /** 获取资源操作权。人工接管（human:*）可抢占 Agent；Agent 不能抢占人。 */
  acquireLease(resource: string, holder: string): string | null {
    const cur = this.db.prepare('SELECT * FROM leases WHERE resource = ?').get(resource) as Row | undefined;
    if (cur && cur.holder !== holder) {
      const curIsHuman = String(cur.holder).startsWith('human:');
      const newIsHuman = holder.startsWith('human:');
      if (curIsHuman || !newIsHuman) return null;
    }
    const token = randomUUID();
    this.db
      .prepare('INSERT OR REPLACE INTO leases (resource, holder, token, acquired_at) VALUES (?, ?, ?, ?)')
      .run(resource, holder, token, this.ts());
    return token;
  }

  releaseLease(resource: string, token: string): boolean {
    return this.db.prepare('DELETE FROM leases WHERE resource = ? AND token = ?').run(resource, token).changes > 0;
  }

  checkLease(resource: string, token: string): boolean {
    const cur = this.db.prepare('SELECT token FROM leases WHERE resource = ?').get(resource) as Row | undefined;
    return cur?.token === token;
  }

  leaseHolder(resource: string): string | undefined {
    return (this.db.prepare('SELECT holder FROM leases WHERE resource = ?').get(resource) as Row | undefined)?.holder;
  }

  private toStoredLease(row: Row): StoredLease {
    const runnerPid = typeof row.runner_pid === 'number' && Number.isInteger(row.runner_pid) && row.runner_pid > 0
      ? row.runner_pid
      : undefined;
    let runnerMeta: HarnessProcessInfo | undefined;
    if (typeof row.runner_meta === 'string' && row.runner_meta.trim()) {
      try {
        const parsed = JSON.parse(row.runner_meta) as Record<string, unknown>;
        if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
          runnerMeta = {
            pid: parsed.pid,
            ...(typeof parsed.pgid === 'number' && Number.isInteger(parsed.pgid) && parsed.pgid > 0 ? { pgid: parsed.pgid } : {}),
            ...(typeof parsed.lstart === 'string' && parsed.lstart.trim() ? { lstart: parsed.lstart } : {}),
            ...(typeof parsed.bin === 'string' && parsed.bin.trim() ? { bin: parsed.bin } : {}),
          };
        }
      } catch {
        /* intentional: 元数据损坏时回退使用 runner_pid 单独核验进程存活 */
      }
    }
    if (!runnerMeta && runnerPid) runnerMeta = { pid: runnerPid };
    return {
      resource: String(row.resource),
      holder: String(row.holder),
      token: String(row.token),
      acquiredAt: String(row.acquired_at),
      ...(runnerPid ? { runnerPid } : {}),
      ...(runnerMeta ? { runnerMeta } : {}),
    };
  }

  getLease(resource: string): StoredLease | undefined {
    const row = this.db
      .prepare('SELECT resource, holder, token, acquired_at, runner_pid, runner_meta FROM leases WHERE resource = ?')
      .get(resource) as Row | undefined;
    return row ? this.toStoredLease(row) : undefined;
  }

  agentLeases(): StoredLease[] {
    return (
      this.db
        .prepare("SELECT resource, holder, token, acquired_at, runner_pid, runner_meta FROM leases WHERE holder LIKE 'agent:%'")
        .all() as Row[]
    ).map((r) => this.toStoredLease(r));
  }

  setLeaseRunner(resource: string, token: string, meta: HarnessProcessInfo): boolean {
    return (
      this.db
        .prepare('UPDATE leases SET runner_pid = ?, runner_meta = ? WHERE resource = ? AND token = ?')
        .run(meta.pid, JSON.stringify(meta), resource, token).changes > 0
    );
  }

  /** 清理崩溃遗留的 agent:* 操作权；人工接管（human:*）及传入的仍存活资源集合保留。 */
  clearAgentLeases(keepResources?: ReadonlySet<string>): number {
    if (!keepResources || keepResources.size === 0) {
      return Number(this.db.prepare("DELETE FROM leases WHERE holder LIKE 'agent:%'").run().changes);
    }
    const kept = [...keepResources];
    const placeholders = kept.map(() => '?').join(',');
    return Number(
      this.db.prepare(`DELETE FROM leases WHERE holder LIKE 'agent:%' AND resource NOT IN (${placeholders})`).run(...kept).changes,
    );
  }

  // ---------- 待发消息（落库后再发，失败可重试） ----------
  queueMessage(ownerId: string, body: unknown): number {
    const r = this.db.prepare('INSERT INTO messages (owner_id, body, created_at) VALUES (?, ?, ?)').run(ownerId, JSON.stringify(body), this.ts());
    return Number(r.lastInsertRowid);
  }

  unsentMessages(): PendingMessage[] {
    return (this.db.prepare('SELECT * FROM messages WHERE sent = 0 ORDER BY id').all() as Row[]).map((r) => ({
      id: r.id,
      ownerId: r.owner_id,
      body: JSON.parse(r.body),
      attempts: r.attempts,
      lastError: r.last_error ?? undefined,
      nextAttemptAt: r.next_attempt_at ?? undefined,
      createdAt: r.created_at,
    }));
  }

  latestWaitQuestion(task: Task): string | undefined {
    const row = this.db.prepare(`
      SELECT json_extract(body, '$.text') AS text FROM messages
      WHERE owner_id = ? AND created_at >= ? AND json_extract(body, '$.taskId') = ?
        AND json_extract(body, '$.type') = 'question' AND json_extract(body, '$.waitReminder') IS NULL
      ORDER BY id DESC LIMIT 1
    `).get(task.ownerId, task.lastProgressAt, task.id);
    return typeof row?.text === 'string' ? row.text : undefined;
  }

  updatePendingMessage(id: number, body: OutboundMessage): void {
    this.db.prepare('UPDATE messages SET body = ? WHERE id = ? AND sent = 0').run(JSON.stringify(body), id);
  }

  discardMessage(id: number): void {
    this.db.prepare('UPDATE messages SET sent = ? WHERE id = ? AND sent IN (0, 3)').run(MESSAGE_DISCARDED, id);
  }

  acceptNearbyCard(id: number): void {
    this.db.prepare(`UPDATE messages SET sent=1, last_error=NULL, next_attempt_at=NULL,
      body=json_set(body,'$.data.nearbyAcceptedAt',?) WHERE id=?`).run(this.ts(), id);
  }

  parkUnknownMessage(id: number, attempts: number): boolean {
    return this.db.prepare('UPDATE messages SET sent=?, last_error=?, next_attempt_at=NULL WHERE id=? AND sent=0 AND attempts=?')
      .run(MESSAGE_UNKNOWN, '微信投递回执未知', id, attempts).changes > 0;
  }

  /** 未发出时记一次尝试；可带上失败原因和下次重试时间（ISO）。 */
  markMessage(id: number, sent: boolean, failure?: { error: string; retryAt: string }): void {
    if (sent) this.db.prepare('UPDATE messages SET sent = 1, last_error = NULL, next_attempt_at = NULL WHERE id = ?').run(id);
    else if (failure) this.db.prepare('UPDATE messages SET sent = 0, attempts = attempts + 1, last_error = ?, next_attempt_at = ? WHERE id = ?').run(failure.error.slice(0, 500), failure.retryAt, id);
    else this.db.prepare('UPDATE messages SET attempts = attempts + 1 WHERE id = ?').run(id);
  }

  /** 渠道恢复（例如收到本人新消息、拿到新的会话令牌）时，让所有待发消息立即可重试。 */
  resetMessageBackoff(): number {
    return Number(this.db.prepare('UPDATE messages SET next_attempt_at = NULL WHERE sent = 0 AND next_attempt_at IS NOT NULL').run().changes);
  }

  close(): void {
    this.db.close();
  }
}
