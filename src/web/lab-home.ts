// A result belongs to the originating conversation. A reply, import or follow-up
// from another source must never confer access to it or to its read receipt.
import type { App } from '../app.ts';
import type { Guest } from '../control/access.ts';
import { taskDisplaySql } from '../control/store.ts';
import { validNearbyCard } from '../mobile/nearby.ts';
import { privateInputNotice } from '../private/inbox.ts';
import { containsSensitivePreference } from '../core/preferences.ts';
import { safeLabText, labEndState, labTaskOrigin } from './lab-status.ts';

export function initHome(app:App) {
  app.store.db.exec(`CREATE TABLE IF NOT EXISTS lab_seen (
    viewer TEXT NOT NULL, task_id TEXT NOT NULL, revision TEXT NOT NULL, PRIMARY KEY(viewer,task_id)
  );
  CREATE TABLE IF NOT EXISTS lab_imports(
    session_id TEXT PRIMARY KEY, reply_ids TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS lab_message_task ON messages(owner_id,json_extract(body,'$.taskId')) WHERE json_valid(body);`);
}
const clean=(v:unknown)=>typeof v==='string' && !containsSensitivePreference(v) ? safeLabText(v) : undefined;
const folded=(s:string)=>s.normalize('NFKC').replace(/\s+/gu,'').toLowerCase();
const who=(guest?:Guest)=>guest?'guest:'+guest.id:'owner';
// Keep the read receipt tied to an exact transition, even with a frozen clock.
const revision=(updated:string,state:string)=>updated+'#'+state;
const origin=`JOIN events e ON e.id=(SELECT i.event_id FROM task_inbox i WHERE i.task_id=tasks.id ORDER BY i.event_id LIMIT 1)
  AND e.owner_id=tasks.owner_id JOIN lab_sessions s ON e.source='lab:'||s.id`;
const terminal=`tasks.state IN ('done','failed','cancelled') AND COALESCE(tasks.outcome,'')!='stop_pending'`;

export function markSeen(app:App,guest:Guest|undefined,id:unknown,version:unknown) {
  if(typeof id!=='string'||typeof version!=='string')return false;
  const task=app.store.getTask(id);
  if(!task||task.ownerId!==app.config.owner.id||!['done','failed','cancelled'].includes(task.state))return false;
  const source=labTaskOrigin(app,id)?.source;
  const s=source?.startsWith('lab:')&&app.store.db.prepare('SELECT principal FROM lab_sessions WHERE id=?').get(source.slice(4));
  if(!s||(guest&&s.principal!==guest.id)||version!==revision(task.updatedAt,labEndState(app,task)))return false;
  app.store.db.prepare('INSERT OR REPLACE INTO lab_seen(viewer,task_id,revision) VALUES(?,?,?)').run(who(guest),id,version);
  return true;
}

export function results(app:App,guest?:Guest,query?:string,skip=0) {
  const db=app.store.db, owner=app.config.owner.id;
  const home=query===undefined, limit=home?8:40;
  const needle=folded((query??'').slice(0,200));
  const live=new Set(app.control.activeWorkerTaskIds());
  const rows=db.prepare(`SELECT tasks.id, tasks.title, tasks.kind, tasks.updated_at AS at, tasks.result,
    ${taskDisplaySql} AS state, s.id AS sessionId, s.title AS conversation, r.revision
    FROM tasks ${origin} LEFT JOIN lab_seen r ON r.viewer=? AND r.task_id=tasks.id
    WHERE tasks.owner_id=? AND tasks.updated_at>=? AND ${terminal} AND (? IS NULL OR s.principal=?)
    ORDER BY tasks.updated_at DESC,tasks.id DESC`).iterate(who(guest),owner,home?new Date(app.now().getTime()-7*86400000).toISOString():'',guest?.id??null,guest?.id??null);
  const messages=db.prepare(`SELECT body FROM messages WHERE owner_id=? AND json_valid(body) AND json_extract(body,'$.taskId')=? AND sent=1
    AND json_extract(body,'$.data.localSession')=? AND json_type(body,'$.nearbyCard')='object' ORDER BY id DESC LIMIT 1`);
  const items=[];
  let more=false;
  for(const row of rows){
    const id=String(row.id),at=String(row.at);
    if(live.has(id)||!Number.isFinite(Date.parse(at)))continue;
    const state=row.state==='failed'?labEndState(app,app.store.getTask(id)!):String(row.state);
    const version=revision(at,state);
    const unread=row.revision!==version;
    if(home&&!unread)continue;
    const title=clean(row.title)??'私密任务', conversation=clean(row.conversation)??'对话';
    const summary=clean(row.result)??(row.result?privateInputNotice:'');
    const lines=[summary];
    if(!home && summary!==privateInputNotice) {
      const msg=messages.get(owner,id,row.sessionId);
      const card=msg&&JSON.parse(String(msg.body)).nearbyCard;
      if(validNearbyCard(card))for(const {name,price,distance,rating} of card.candidates) {
        const line=clean([name,price,distance,rating].filter(x=>x!=null).join(' · '));
        if(line)lines.push(line);
      }
    }
    const text=lines.join('\n').trim();
    const date=new Date(Date.parse(at)+8*36e5).toISOString().slice(0,10);
    if(needle&&!folded([title,conversation,text,date].join('\n')).includes(needle))continue;
    if(skip>0){skip--;continue;}
    if(items.length>=limit){more=true;break;}
    items.push({id,sessionId:String(row.sessionId),title,state,at,version,unread,conversation,
      text:text.slice(0,home?120:12000),truncated:text.length>(home?120:12000)});
  }
  return {items,more};
}
