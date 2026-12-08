// Workflow metadata and bounded evidence from public lookup steps.
import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type { Clock } from './store.ts';
import type { PublicLookupTrace, PublicTraceEvidence } from '../core/public-lookup-trace.ts';
import { clip, redact } from '../context/redact.ts';
export type TraceStatus = 'success' | 'error' | 'blocked' | 'incomplete' | 'waiting_user' | 'queued' | 'cancelled';
export const REQUEST_ID = /^req_[0-9a-f]{12}$/;
export function newRequestId(): string {
  return `req_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}
export function isRequestId(value: unknown): value is string {
  return typeof value === 'string' && REQUEST_ID.test(value);
}
export class ExecutionTrace {
  private db: DatabaseSync;
  private now: Clock;
  constructor(db: DatabaseSync, now: Clock) {
    this.db=db; this.now=now;
    db.exec(`CREATE TABLE IF NOT EXISTS execution_trace_messages (message_id INTEGER PRIMARY KEY, event_id INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS execution_trace_links (key TEXT PRIMARY KEY, trace_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS execution_trace (step_id TEXT PRIMARY KEY, trace_id TEXT NOT NULL, name TEXT NOT NULL,
      category TEXT NOT NULL, attempt INTEGER NOT NULL, started_at TEXT NOT NULL, ended_at TEXT,
      duration_ms REAL, status TEXT NOT NULL, reason_code TEXT, request_id TEXT);
      CREATE TABLE IF NOT EXISTS execution_trace_evidence (step_id TEXT PRIMARY KEY, detail TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS execution_trace_id ON execution_trace(trace_id);`);
    try { db.exec('ALTER TABLE execution_trace ADD COLUMN request_id TEXT'); } catch { /* 列已存在 */ }
    db.exec('CREATE INDEX IF NOT EXISTS execution_trace_request_id ON execution_trace(request_id) WHERE request_id IS NOT NULL');
  }
  id(key: string): string {
    this.db.prepare('INSERT OR IGNORE INTO execution_trace_links VALUES (?,?)').run(key,randomUUID());
    return this.lookup(key)!;
  }
  lookup(key: string): string | undefined { return (this.db.prepare('SELECT trace_id FROM execution_trace_links WHERE key=?').get(key) as any)?.trace_id; }
  link(key: string, id: string): void {this.db.prepare('INSERT OR IGNORE INTO execution_trace_links VALUES (?,?)').run(key,id);}
  merge(source: string, target: string): void {
    if(source===target) return;
    this.db.prepare('UPDATE execution_trace SET trace_id=? WHERE trace_id=?').run(target,source);
    this.db.prepare('UPDATE execution_trace_links SET trace_id=? WHERE trace_id=?').run(target,source);
  }
  openStep(id: string, name: string): string | undefined {
    return (this.db.prepare('SELECT step_id FROM execution_trace WHERE trace_id=? AND name=? AND ended_at IS NULL').get(id,name) as {step_id:string}|undefined)?.step_id;
  }
  start(id: string, name: string, category='execution', reason?: string, requestId?: string): string {
    const step=randomUUID();
    const attempt=(this.db.prepare('SELECT COUNT(*) AS n FROM execution_trace WHERE trace_id=? AND name=?').get(id,name) as any).n+1;
    const status=category==='user_wait'?'waiting_user':category==='queue_wait'?'queued':'running';
    const safeReqId = isRequestId(requestId) ? requestId : null;
    this.db.prepare('INSERT INTO execution_trace(step_id,trace_id,name,category,attempt,started_at,status,reason_code,request_id) VALUES (?,?,?,?,?,?,?,?,?)').run(step,id,name,category,attempt,this.now().toISOString(),status,reason??null,safeReqId);
    return step;
  }
  end(step: string, status: TraceStatus='success', reason='ok'): void {
    const row=this.db.prepare('SELECT started_at FROM execution_trace WHERE step_id=? AND ended_at IS NULL').get(step) as any;
    if(!row) return;
    const end=this.now();
    this.db.prepare('UPDATE execution_trace SET ended_at=?,duration_ms=?,status=?,reason_code=? WHERE step_id=?').run(end.toISOString(),Math.max(0,end.getTime()-Date.parse(row.started_at)),status,reason,step);
  }
  publicLookup(traceId: string, requestId?: string): PublicLookupTrace {
    const save = (step: string, evidence: PublicTraceEvidence) => {
      const detail = safeEvidence(evidence);
      this.db.prepare('INSERT INTO execution_trace_evidence VALUES (?,?) ' +
        'ON CONFLICT(step_id) DO UPDATE SET detail=json_patch(execution_trace_evidence.detail,excluded.detail)')
        .run(step, JSON.stringify(detail));
    };
    return {
      start: (name, evidence) => {
        const step = this.start(traceId, name, 'public_lookup', undefined, requestId);
        save(step, evidence);
        return step;
      },
      end: (step, status, reason, evidence) => {
        if (evidence) save(step, evidence);
        this.end(step, status, reason);
      },
      report: (name, status, evidence) => {
        const step = this.start(traceId, name, 'provider_report', undefined, requestId);
        save(step, evidence);
        // The provider supplies a receipt without client-observable start/end times.
        this.db.prepare('UPDATE execution_trace SET status=?,ended_at=started_at WHERE step_id=?').run(status,step);
      },
    };
  }
  finishWait(id: string, status: TraceStatus, reason: string): void {
    const rows=this.db.prepare("SELECT step_id FROM execution_trace WHERE trace_id=? AND category='user_wait' AND ended_at IS NULL").all(id) as any[];
    for(const r of rows) this.end(r.step_id,status,reason);
  }
}

function safeEvidence(evidence: PublicTraceEvidence): PublicTraceEvidence {
  const redactText = (value: string) => {
    let text = value;
    for (const [key, secret] of Object.entries(process.env)) {
      if (/KEY|TOKEN|SECRET|PASSWORD/i.test(key) && secret && secret.length >= 8) text = text.split(secret).join('[已脱敏]');
    }
    return redact(text)
      .replace(/\bBearer\s+[^\s"',;]{8,}/gi, 'Bearer [已脱敏]')
      .replace(/\b(?:1[3-9]\d{9}|\d{17}[\dX])\b/gi, '[个人号码已脱敏]')
      .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, '[邮箱已脱敏]');
  };
  const safeUrl = (value?: string) => {
    if (typeof value !== 'string') return undefined;
    try {
      const url = new URL(value);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
      return clip(redactText(url.origin + url.pathname), 400);
    } catch { return undefined; }
  };
  const safeText = (value: string | undefined, limit: number) => typeof value === 'string'
    ? clip(redactText(value.replace(/https?:\/\/[^\s"'<>，。；、]+/gi, value => safeUrl(value) ?? '[网址已省略]')), limit)
    : undefined;
  return {
    provider: safeText(evidence.provider, 80), model: safeText(evidence.model, 120),
    url: safeUrl(evidence.url), urls: evidence.urls?.slice(0, 8).map(safeUrl).filter((url): url is string => !!url),
    query: safeText(evidence.query, 400), toolStatus: safeText(evidence.toolStatus, 40),
    httpStatus: evidence.httpStatus, summary: safeText(evidence.summary, 450), excerpt: safeText(evidence.excerpt, 1400),
  };
}
