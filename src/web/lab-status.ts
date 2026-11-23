import type { App } from '../app.ts';
import {looksLikePrivateIdentity,privateInputNotice} from '../private/inbox.ts';

const safeText=(text:unknown)=>typeof text==='string'?(looksLikePrivateIdentity(text)?privateInputNotice:text):undefined;

// State is grounded in live controller ownership, not unfinished historical spans.
// No model probe, device action, credentials or request payloads are exposed here.
export function labStatus(app:App, sessionId:string, sessionTaskIds:Set<string>, phone:any, runs:any[]) {
  const db=app.store.db, now=new Date().toISOString();
  const workers=new Set(app.control.activeWorkerTaskIds());
  const mobileQueue=app.control.mobileQueuePositions();
  const steps=new Map<string,any[]>();
  const mapStep=(r:any)=>r ? ({id:r.step_id,traceId:r.trace_id,name:r.name,phase:r.category,at:r.started_at,endedAt:r.ended_at,status:r.status,attempt:r.attempt,durationMs:r.duration_ms,reason:r.reason_code}) : undefined;
  const getSteps=(traceId?:string):any[]=>{
    if(!traceId)return [];
    if(!steps.has(traceId))steps.set(traceId,(db.prepare('SELECT * FROM execution_trace WHERE trace_id=? ORDER BY started_at,rowid').all(traceId) as any[]).map(mapStep));
    return steps.get(traceId)!;
  };
  const owner=app.config.owner.id;
  const rows=db.prepare('SELECT id FROM tasks WHERE owner_id=? ORDER BY created_at,rowid').all(owner) as any[];
  const tasks=rows.map(r=>app.store.getTask(r.id)!);
  const describeTask=(t:typeof tasks[number])=>{
    const traceId=app.control.trace.lookup(`task:${t.id}`), trace=getSteps(traceId), live=workers.has(t.id);
    const worker=trace.findLast(r=>r.name==='worker');
    const wait=trace.findLast(r=>r.phase==='user_wait'&&!r.endedAt);
    const queue=t.state==='queued' ? trace.findLast(r=>r.name==='device_queue'&&!r.endedAt) : undefined;
    const currentRun=live&&worker ? runs.findLast(r=>r.traceId===traceId&&Date.parse(r.startedAt)>=Date.parse(worker.at)) : undefined;
    const child=currentRun?.status==='running' ? currentRun.steps.findLast((r:any)=>r.status==='running'&&!['execute','agent_run'].includes(r.name)) : undefined;
    const lookupStep=live&&worker ? trace.findLast(r=>r.phase==='public_lookup'&&!r.endedAt&&r.at>=worker.at) : undefined;
    const source=(db.prepare("SELECT e.source FROM task_inbox i JOIN events e ON e.id=i.event_id WHERE i.task_id=? ORDER BY e.id LIMIT 1").get(t.id) as any)?.source;
    const local=source?.startsWith('lab:')?source.slice(4):undefined;
    // A persisted cancellation is not proof that the worker has exited.
    const state=live?(t.state==='cancelled'?'stopping':'running'):t.state==='running'?'interrupted':t.state==='failed'&&['blocked','incomplete'].includes(worker?.status)?worker.status:t.state;
    return {id:t.id,kind:'task',title:safeText(t.title),state,sessionId:local,source:local?'lab':source??'system',traceId,
      startedAt:t.createdAt,updatedAt:t.updatedAt,step:live?(child??lookupStep??worker):t.state==='waiting_user'?wait:queue,
      queuePosition:mobileQueue.get(t.id),
      waitingSince:t.state==='waiting_user'&&!live?(wait?.at??t.updatedAt):undefined,
      waitReason:queue?t.waitingFor:(t.checkpoint as any)?.waitReason??t.waitingFor,waitPrompt:safeText((t.checkpoint as any)?.waitPrompt),reason:worker?.reason,result:safeText(t.result)};
  };
  const activity:any[]=tasks.filter(t=>workers.has(t.id)||['queued','running','waiting_user','waiting_event'].includes(t.state)).map(describeTask);
  for(const active of app.control.activeRequests()) {
    const e=db.prepare('SELECT * FROM events WHERE id=? AND owner_id=?').get(active.eventId,owner) as any;
    if(!e||e.task_id)continue;
    const traceId=app.control.trace.lookup(`event:${e.id}`),trace=getSteps(traceId);
    const step=trace.findLast(r=>!r.endedAt&&r.status==='running');
    activity.push({id:`event:${e.id}`,kind:'request',title:String(JSON.parse(e.body).text).slice(0,120),state:active.state,
      sessionId:e.source.startsWith('lab:')?e.source.slice(4):undefined,source:e.source.startsWith('lab:')?'lab':e.source,
      traceId,startedAt:e.received_at,updatedAt:step?.at??e.received_at,step});
  }
  const rank=(state:string)=>({running:0,stopping:0,routing:1,queued:2,waiting_user:3,interrupted:3,waiting_event:4}[state]??5);
  activity.sort((a,b)=>rank(a.state)-rank(b.state)||a.startedAt.localeCompare(b.startedAt));
  const latest=(name:string)=>mapStep(db.prepare('SELECT * FROM execution_trace WHERE name=? AND ended_at IS NOT NULL ORDER BY ended_at DESC,rowid DESC LIMIT 1').get(name));
  const lastRoute=latest('route');
  const ownTasks=tasks.filter(t=>sessionTaskIds.has(t.id));
  const latestTask=ownTasks.length?describeTask(ownTasks.at(-1)!):undefined;
  const counts={routing:activity.filter(a=>a.state==='routing').length,executing:workers.size,
    queued:activity.filter(a=>a.state==='queued').length,waiting:activity.filter(a=>['waiting_user','interrupted'].includes(a.state)).length,
    watching:activity.filter(a=>a.state==='waiting_event').length};
  return {activity:activity.filter(a=>a.sessionId===sessionId),latestTask,system:{at:now,uptimeSec:Math.floor(process.uptime()),
    channel:{localOnly:true,weixinEnabled:app.ctx.sources.has('weixin')},counts,activity,
    router:{name:app.routerName,state:counts.routing?'running':lastRoute?.status==='error'?'error':'idle',last:lastRoute},
    worker:{runtime:app.config.worker.runtime,model:app.config.mobile.model||app.config.worker.model,mobileEnabled:app.config.mobile.enabled,
      state:workers.size?'running':'idle',last:latest('worker')},
    result:{last:latest('result_send')},phone}};
}
