import type { App } from '../app.ts';
import { randomUUID } from 'node:crypto';
import { taskDisplayState } from '../control/store.ts';
import { labTaskOrigin, safeLabText } from './lab-status.ts';

type Subscription = {id: string; task_id: string; topic: string; created_at: string; expires_at: string;
  stopped_at: string|null; fired_at: string|null; event_task: string|null; read_at: string|null};
type Source = {taskId: string; kind: 'task'|'queue'|'case'; checkedAt: string|null; canStart: boolean;
  acceptedAt?: string|null; sourceStatus?: string; caseState?: string; caseOutcome?: string; caseVersion?: string; ahead?: number};

function localSession(app: App, id: string) {
  const source = labTaskOrigin(app, id)?.source;
  if (!source?.startsWith('lab:')) return;
  const session = source.slice(4);
  if (app.store.db.prepare('SELECT 1 FROM lab_sessions WHERE id=? AND principal IS NULL').get(session)) return session;
}

export function reminders(app: App, countOnly = false) {
  const db = app.store.db;
  const owner = app.config.owner.id;
  const now = app.now().toISOString();
  const unread = Number(db.prepare(`SELECT count(*) AS n FROM lab_reminders
    WHERE owner=? AND fired_at IS NOT NULL AND read_at IS NULL`).get(owner)?.n);
  const items = [];
  if (countOnly) return {unread, items: []};
  const saved = new Map((db.prepare('SELECT * FROM lab_reminders WHERE owner=? ORDER BY created_at DESC')
    .all(owner) as Subscription[]).map(row => [row.topic, row]));
  const sources = new Map<string, Source>();
  for (const c of app.control.cases.list()) {
    const taskId = String(c.taskId);
    sources.set('case:'+taskId, {kind:'case', taskId, checkedAt: c.lastChecked ? String(c.lastChecked) : null,
      canStart: c.state==='open', caseState: String(c.state), caseVersion: String(c.updatedAt),
      caseOutcome: String(c.outcome), sourceStatus: String(c.sourceStatus),
      acceptedAt: c.notifiedAt ? String(c.notifiedAt) : null});
  }
  for (const t of app.store.activeTasks(owner)) {
    if (app.control.access.guestOfTask(t.id)) continue;
    sources.set('task:'+t.id, {kind:'task', taskId:t.id, checkedAt:t.updatedAt, canStart:true});
  }
  const since = new Date(app.now().getTime() - 24*3_600_000).toISOString();
  const checks = db.prepare(`SELECT * FROM queue_observations WHERE owner=? AND observed_at>=?
    ORDER BY observed_at DESC,rowid DESC`).all(owner, since);
  for (const row of checks) {
    const key = String(row.topic);
    if (!sources.has(key)) sources.set(key, {kind:'queue',taskId:String(row.task_id),
      checkedAt:String(row.observed_at), ahead:Number(row.ahead), canStart:Number(row.ahead)>=3});
  }
  for (const [topic, r] of saved) {
    if (sources.has(topic)) continue;
    const task = app.store.getTask(r.task_id);
    if (!task || task.ownerId!==owner) continue;
    sources.set(topic, {kind: topic.startsWith('queue:')?'queue':'task', taskId:r.task_id, checkedAt:task.updatedAt, canStart:false});
  }
  for (const [topic, source] of sources) {
    const r = saved.get(topic);
    const task = app.store.getTask(r?.event_task ?? source.taskId);
    if (!task || task.ownerId!==owner || app.control.access.guestOfTask(task.id)) continue;
    const status = !r ? 'off' : r.fired_at ? r.read_at?'read':'unread' : r.stopped_at ? 'stopped' : r.expires_at<=now?'expired':'active';
    const triggeredAhead = source.kind==='queue' && r?.event_task
      ? db.prepare('SELECT ahead FROM queue_observations WHERE owner=? AND task_id=?').get(owner,r.event_task)?.ahead
      : undefined;
    items.push({...source, topic, triggeredAhead, title:safeLabText(task.title), sessionId:localSession(app, task.id),
      taskState:taskDisplayState(db,task), status, id:r?.id, startsAt:r?.created_at, expiresAt:r?.expires_at,
      stoppedAt:r?.stopped_at, firedAt:r?.fired_at, readAt:r?.read_at});
  }
  items.sort((a,b) => Number(b.status==='unread')-Number(a.status==='unread') || Number(b.status==='active')-Number(a.status==='active'));
  return {items, unread};
}

export function changeReminder(app: App, input: any) {
  const db = app.store.db;
  const owner = app.config.owner.id;
  const now = app.now();
  const at = now.toISOString();
  const conflict = {status:409,body:{error:'跟进状态已变化，请刷新后核对'}};
  const item = reminders(app).items.find(i => i.topic===input.topic);
  if (!item) return conflict;
  if (input.action==='once') {
    if (item.status==='active') return {status:200,body:reminders(app)};
    if (input.id!==item.id || !item.canStart || item.status==='unread') return conflict;
    if (![1,4,24,168].includes(input.hours)) return {status:400,body:{error:'请选择到期时间'}};
    const expires = new Date(now.getTime()+input.hours*3_600_000).toISOString();
    db.prepare(`INSERT INTO lab_reminders(id,owner,topic,task_id,created_at,expires_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(owner,topic) DO UPDATE SET id=excluded.id,task_id=excluded.task_id,created_at=excluded.created_at,
      expires_at=excluded.expires_at,stopped_at=NULL,read_at=NULL,fired_at=NULL,event_task=NULL
      WHERE lab_reminders.id=?`).run(randomUUID(), owner, item.topic, item.taskId, at, expires, input.id ?? null);
  } else if (input.action==='stopCase') {
    if (item.kind!=='case' || item.caseVersion!==input.caseVersion || !['open','notifying'].includes(item.caseState ?? '')) return conflict;
    app.control.cases.stop(item.taskId);
    if (item.id && item.status==='active') {
      db.prepare('UPDATE lab_reminders SET stopped_at=? WHERE id=? AND owner=? AND fired_at IS NULL AND stopped_at IS NULL')
        .run(at,item.id,owner);
    }
  } else {
    if (!item.id || input.id!==item.id) return conflict;
    if (input.action==='stop' && ['active','stopped'].includes(item.status)) {
      db.prepare(`UPDATE lab_reminders SET stopped_at=? WHERE id=? AND owner=? AND fired_at IS NULL AND stopped_at IS NULL`).run(at,item.id,owner);
    } else if (input.action==='read' && ['unread','read'].includes(item.status)) {
      db.prepare(`UPDATE lab_reminders SET read_at=? WHERE id=? AND owner=? AND fired_at IS NOT NULL AND read_at IS NULL`).run(at,item.id,owner);
    } else return conflict;
  }
  return {status:200, body:reminders(app)};
}
