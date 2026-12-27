import { MESSAGE_DISCARDED, taskDisplaySql } from '../control/store.ts';
import { isRequestId } from '../control/trace.ts';
// Read-only task & request inspection. No ControlService, collector or device calls belong here.
import {existsSync, readFileSync, readdirSync, realpathSync, lstatSync, statSync} from 'node:fs';
import {join, resolve, dirname} from 'node:path';
import type {IncomingMessage, ServerResponse} from 'node:http';
import type {DatabaseSync} from 'node:sqlite';
import {redact} from '../context/redact.ts';
import {looksLikePrivateIdentity,privateInputNotice} from '../private/inbox.ts';
import {holdPath} from '../private/broker.ts';
import {PRIVATE_MOBILE_EVIDENCE,PRIVATE_MOBILE_FILLED,PRIVATE_MOBILE_WAIT} from '../mobile/runtime.ts';
import {parseJsonlRows, safeJsonObject as parsed} from '../mobile/artifacts.ts';
import {isTaskDegradation} from '../router/live-intent.ts';

// Inline the two shared static assets at startup to preserve the trace viewer's
// offline/inline-only content policy without opening any extra source origins.
const HTML=readFileSync(new URL('./tasks.html',import.meta.url),'utf8')
  .replace('<script src="/lab/boot.js"></script>',()=>'<script>'+readFileSync(new URL('./lab-boot.js',import.meta.url),'utf8')+'</script>')
  .replace('<link rel="stylesheet" href="/lab/shared.css">',()=>'<style>'+readFileSync(new URL('./lab-shared.css',import.meta.url),'utf8')+'</style>');
const STATES=['queued','running','waiting_user','waiting_event','done','failed','cancelled','rejected','stop_pending','stopped','unknown'];
const TERMINAL=new Set(['done','failed','cancelled']);
const RUN=/^\d{4}-\d{2}-\d{2}T[\dTZ.-]+-[a-f0-9]{8}$/;
const FRAME=/^(?:final|\d{3}-[a-z-]+)\.png$/;
const ID=/^[a-zA-Z0-9_-]{1,100}$/;
const CODE=/^[a-zA-Z0-9_.:-]{1,100}$/;
const TASK_ID=/^task_[a-zA-Z0-9_-]{1,80}$/;
const UUID_RE=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Row=Record<string,any>;
export interface TraceApp {
  store:{db:DatabaseSync};
  config:{dbPath?:string;routerLogPath?:string;owner:{id:string};mobile:{artifactsDir:string;controlFile?:string}};
}
const json=(res:ServerResponse,status:number,value:unknown)=>{
  res.writeHead(status,{'content-type':'application/json; charset=utf-8'});res.end(JSON.stringify(value));
};
const code=(value:unknown,fallback='unknown'):string=>typeof value==='string'&&CODE.test(value)?value:fallback;
const date=(value:unknown):string|undefined=>typeof value==='string'&&Number.isFinite(Date.parse(value))?new Date(value).toISOString():undefined;
const positive=(value:unknown):number|undefined=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:undefined;
const escapeLike=(s:string)=>s.replace(/[\\%_]/g,'\\$&');

export class TaskTraces {
  private db:DatabaseSync;
  private owner:string;
  private root:string;
  private hold:string;
  private routerLogPath?:string;
  private cols=new Map<string,Set<string>>();
  constructor(app:TraceApp) {
    this.db=app.store.db;
    this.owner=app.config.owner.id;
    this.root=resolve(app.config.mobile.artifactsDir);
    this.hold=holdPath(app.config.mobile);
    if(app.config.routerLogPath) this.routerLogPath=resolve(app.config.routerLogPath);
    else if(app.config.dbPath && app.config.dbPath!==':memory:') this.routerLogPath=join(dirname(resolve(app.config.dbPath)),'router.log');
  }
  private protectedRun(dir:string){return existsSync(this.hold)||existsSync(join(dir,PRIVATE_MOBILE_EVIDENCE));}
  private text(value:unknown):string|undefined {
    if(typeof value!=='string')return undefined;
    if(looksLikePrivateIdentity(value))return privateInputNotice;
    let out=value;
    for(const [key,secret] of Object.entries(process.env))if(/KEY|TOKEN|SECRET|PASSWORD/i.test(key)&&secret&&secret.length>=8)out=out.split(secret).join('[已脱敏]');
    return redact(out).replace(/\bBearer\s+[^\s"',;]{8,}/gi,'Bearer [已脱敏]');
  }
  private has(table:string):boolean {return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);}
  private hasCol(table:'events'|'tasks'|'execution_trace', col:string):boolean {
    if(!this.has(table))return false;
    let set=this.cols.get(table);
    if(!set) {
      const rows=this.db.prepare(`PRAGMA table_info(${table})`).all() as {name:string}[];
      set=new Set(rows.map(r=>r.name));
      this.cols.set(table,set);
    }
    return set.has(col);
  }
  private eventReqCol(alias='e'):string {return this.hasCol('events','request_id')?(alias?`${alias}.request_id`:'request_id'):'NULL AS request_id';}
  private eventRequestId(row:Row, body?:Row):string|undefined {
    if(isRequestId(row.request_id))return row.request_id;
    const b=body??(typeof row.body==='string'?parsed(row.body):undefined);
    return isRequestId(b?.requestId)?b!.requestId:undefined;
  }
  private events(id:string):Row[] {
    if(!this.has('events'))return [];
    const inbox=this.has('task_inbox')?" OR (e.task_id IS NULL AND EXISTS(SELECT 1 FROM task_inbox i WHERE i.task_id=? AND i.event_id=e.id))":'';
    const args=this.has('task_inbox')?[this.owner,id,id]:[this.owner,id];
    return this.db.prepare(`SELECT e.id,e.source,e.received_at,e.status,e.body,e.task_id,${this.eventReqCol()} FROM events e WHERE e.owner_id=? AND
      (e.task_id=?${inbox}) ORDER BY e.id`).all(...args) as Row[];
  }
  private requestSummary(row:Row, traceId?:string, traceCoverage?:'recorded'|'missing'|'ambiguous', replyCount?:number):Row {
    const body=typeof row.body==='string'?parsed(row.body):{};
    const requestId=this.eventRequestId(row,body);
    return {
      eventId:Number(row.id),
      ...(requestId?{requestId}:{}),
      source:this.text(row.source)??code(row.source),
      kind:code(body.kind,'dm'),
      status:code(row.status),
      text:this.text(body.text)??'',
      receivedAt:row.received_at,
      ...(row.task_id?{taskId:row.task_id}:{}),
      ...(traceId?{traceId}:{}),
      ...(traceCoverage?{traceCoverage}:{}),
      ...(replyCount!==undefined?{replyCount}:{}),
    };
  }
  private displaySql(): string {
    // This page also reads older, read-only snapshots before the outcome column existed.
    return this.hasCol('tasks','outcome') && this.has('approvals') && this.has('actions') ? taskDisplaySql
      : `CASE WHEN state='cancelled' AND kind='computer_task' OR state='done' AND result='已按你的要求取消「'||title||'」。' THEN 'unknown' ELSE state END`;
  }
  private task(row:Row, evs?:Row[], link?:{traceId?:string;coverage:'recorded'|'missing'|'ambiguous'}):Row {
    const list=evs??this.events(row.id);
    const l=link??this.link(row.id);
    const requestId=isRequestId(row.request_id)?row.request_id:list.map(e=>this.eventRequestId(e)).find(Boolean);
    const cp=typeof row.checkpoint==='string'?parsed(row.checkpoint):undefined;
    const degradation=isTaskDegradation(cp?.degradation)?cp.degradation:undefined;
    return {id:row.id,...(requestId?{requestId}:{}),...(l.coverage==='recorded'&&l.traceId?{traceId:l.traceId}:{}),
      title:this.text(row.title),kind:code(row.kind),state:code(row.state),displayState:code(row.display_state ?? row.state),origin:code(row.origin),
      ...(degradation?{degradedFrom:degradation.from,degradedReason:degradation.reason}:{}),
      sources:[...new Set(list.map(e=>this.text(e.source)))],createdAt:row.created_at,updatedAt:row.updated_at,
      waitingFor:this.text(row.waiting_for),result:this.text(row.result),wakeAt:row.wake_at,
      elapsedMs:Math.max(0,(TERMINAL.has(row.state)?Date.parse(row.updated_at):Date.now())-Date.parse(row.created_at))};
  }
  private owned(id:string):Row|undefined {
    if(!this.has('tasks'))return undefined;
    return this.db.prepare(`SELECT *, ${this.displaySql()} AS display_state FROM tasks WHERE id=? AND owner_id=?`).get(id,this.owner) as Row|undefined;
  }
  private link(id:string):{traceId?:string;coverage:'recorded'|'missing'|'ambiguous'} {
    if(!this.has('execution_trace_links')||!this.has('execution_trace'))return {coverage:'missing'};
    const row=this.db.prepare('SELECT trace_id FROM execution_trace_links WHERE key=?').get(`task:${id}`) as Row|undefined;
    if(!row)return {coverage:'missing'};
    // A trace with two task links is not sufficient evidence of per-task ownership.
    const count=this.db.prepare("SELECT COUNT(*) n FROM execution_trace_links WHERE trace_id=? AND key LIKE 'task:%'").get(row.trace_id) as Row;
    if(count.n!==1)return {coverage:'ambiguous'};
    return {traceId:row.trace_id,coverage:'recorded'};
  }
  private traceOwnership(traceId:string):{coverage:'recorded'|'missing'|'ambiguous';taskIds:string[];foreignOwner:boolean} {
    if(!this.has('execution_trace_links'))return {coverage:'missing',taskIds:[],foreignOwner:false};
    if(this.has('events')){
      const evLinks=this.db.prepare("SELECT substr(key,7) AS eid FROM execution_trace_links WHERE trace_id=? AND key LIKE 'event:%'").all(traceId) as {eid:string}[];
      for(const l of evLinks){
        const ev=this.db.prepare('SELECT owner_id FROM events WHERE id=?').get(Number(l.eid)) as {owner_id:string}|undefined;
        if(ev && ev.owner_id!==this.owner)return {coverage:'ambiguous',taskIds:[],foreignOwner:true};
      }
    }
    const links=this.db.prepare("SELECT substr(key,6) AS task_id FROM execution_trace_links WHERE trace_id=? AND key LIKE 'task:%'").all(traceId) as {task_id:string}[];
    if(!links.length)return {coverage:'missing',taskIds:[],foreignOwner:false};
    const tasks=this.has('tasks')
      ? links.map(l=>this.db.prepare('SELECT id,owner_id FROM tasks WHERE id=?').get(l.task_id) as {id:string;owner_id:string}|undefined)
      : [];
    if(tasks.some(t=>t && t.owner_id!==this.owner))return {coverage:'ambiguous',taskIds:[],foreignOwner:true};
    const ownedIds=tasks.filter((t):t is {id:string;owner_id:string}=>!!t&&t.owner_id===this.owner).map(t=>t.id);
    if(links.length>1)return {coverage:'ambiguous',taskIds:ownedIds,foreignOwner:false};
    if(!ownedIds.length)return {coverage:'missing',taskIds:[],foreignOwner:false};
    return {coverage:'recorded',taskIds:ownedIds,foreignOwner:false};
  }
  private parsePaging(url:URL){
    const integer=(name:string,fallback:number,max:number)=>{
      const s=url.searchParams.get(name);if(s===null)return fallback;
      if(!/^\d+$/.test(s)||!Number.isSafeInteger(Number(s))||Number(s)>max||(name==='limit'&&Number(s)<1))throw new Error('invalid_query');return Number(s);
    };
    const limit=integer('limit',25,100),offset=integer('offset',0,1_000_000_000);
    const rawQ=url.searchParams.get('q');
    if(rawQ!==null && rawQ.length>120)throw new Error('invalid_query');
    const q=rawQ?.trim()||undefined;
    return {limit,offset,q};
  }
  private list(url:URL):Row {
    const {limit,offset,q}=this.parsePaging(url);
    const state=url.searchParams.get('state');
    if(state!==null&&!STATES.includes(state))throw new Error('invalid_query');
    if(!this.has('tasks'))return {tasks:[],total:0,limit,offset};
    const conds=['owner_id=?'];
    const args:any[]=[this.owner];
    if(state){conds.push(`(${this.displaySql()})=?`);args.push(state);}
    if(q){
      const ors=['id=?','title LIKE ? ESCAPE \'\\\''];
      args.push(q,`%${escapeLike(q)}%`);
      if(this.hasCol('tasks','request_id')){ors.push('request_id=?');args.push(q);}
      if(this.has('execution_trace_links')){ors.push("EXISTS(SELECT 1 FROM execution_trace_links l WHERE l.key='task:'||tasks.id AND l.trace_id=?)");args.push(q);}
      if(this.hasCol('events','request_id')){ors.push('EXISTS(SELECT 1 FROM events e WHERE e.owner_id=tasks.owner_id AND e.task_id=tasks.id AND e.request_id=?)');args.push(q);}
      conds.push(`(${ors.join(' OR ')})`);
    }
    const where=conds.join(' AND ');
    const total=(this.db.prepare(`SELECT COUNT(*) n FROM tasks WHERE ${where}`).get(...args) as Row).n;
    const rows=this.db.prepare(`SELECT *, ${this.displaySql()} AS display_state FROM tasks WHERE ${where} ORDER BY updated_at DESC,created_at DESC,id DESC LIMIT ? OFFSET ?`).all(...args,limit,offset) as Row[];
    return {tasks:rows.map(r=>{const l=this.link(r.id);return {...this.task(r,undefined,l),traceCoverage:l.coverage};}),total,limit,offset};
  }
  listRequests(opts:{limit?:number;offset?:number;q?:string;all?:boolean}={}):Row {
    const limit=opts.limit??25,offset=opts.offset??0,q=opts.q?.trim()||undefined;
    if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isInteger(offset)||offset<0||offset>1_000_000_000||(q&&q.length>120))throw new Error('invalid_query');
    if(!this.has('events'))return {requests:[],total:0,limit,offset};
    const conds=['owner_id=?'];
    const args:any[]=[this.owner];
    if(!opts.all)conds.push("json_valid(body) AND json_extract(body,'$.kind')='dm'");
    if(q){
      const ors=["(json_valid(body) AND json_extract(body,'$.text') LIKE ? ESCAPE '\\')","source LIKE ? ESCAPE '\\'","task_id=?"];
      args.push(`%${escapeLike(q)}%`,`%${escapeLike(q)}%`,q);
      if(this.hasCol('events','request_id')){ors.push('request_id=?');args.push(q);}
      if(this.has('execution_trace_links')){ors.push("EXISTS(SELECT 1 FROM execution_trace_links l WHERE l.key='event:'||events.id AND l.trace_id=?)");args.push(q);}
      conds.push(`(${ors.join(' OR ')})`);
    }
    const where=conds.join(' AND ');
    const total=(this.db.prepare(`SELECT COUNT(*) n FROM events WHERE ${where}`).get(...args) as Row).n;
    const rows=this.db.prepare(`SELECT id,source,status,task_id,received_at,body,${this.hasCol('events','request_id')?'request_id':'NULL AS request_id'} FROM events WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...args,limit,offset) as Row[];
    const hasLinks=this.has('execution_trace_links'),hasSteps=this.has('execution_trace'),hasMsgs=this.has('execution_trace_messages')&&this.has('messages');
    const requests=rows.map(r=>{
      let traceId:string|undefined;
      let coverage:'recorded'|'missing'|'ambiguous'='missing';
      if(hasLinks){
        const link=this.db.prepare('SELECT trace_id FROM execution_trace_links WHERE key=?').get(`event:${r.id}`) as Row|undefined;
        if(link?.trace_id){
          const own=this.traceOwnership(link.trace_id);
          if(own.coverage==='ambiguous')coverage='ambiguous';
          else if(!own.foreignOwner){
            const tid=String(link.trace_id);
            traceId=tid;
            const n=hasSteps?(this.db.prepare('SELECT COUNT(*) n FROM execution_trace WHERE trace_id=?').get(tid) as Row).n:0;
            coverage=n>0?'recorded':'missing';
          }
        }
      }
      const replyCount=hasMsgs?(this.db.prepare('SELECT COUNT(*) n FROM execution_trace_messages em JOIN messages m ON m.id=em.message_id WHERE em.event_id=? AND m.owner_id=?').get(r.id,this.owner) as Row).n:0;
      return this.requestSummary(r,traceId,coverage,replyCount);
    });
    return {requests,total,limit,offset};
  }
  // No symlinks, including same-root links to another run. Check each file, not only images.
  private runDir(run:string):string {
    if(!RUN.test(run))throw new Error('not_found');
    const root=realpathSync(this.root),dir=join(root,run);
    if(lstatSync(dir).isSymbolicLink()||realpathSync(dir)!==dir||!statSync(dir).isDirectory())throw new Error('not_found');
    return dir;
  }
  private safePath(dir:string,name:string,max=16*1024*1024):string {
    const path=join(dir,name);
    if(dirname(path)!==dir||lstatSync(path).isSymbolicLink()||realpathSync(path)!==path)throw new Error('not_found');
    const stat=statSync(path);if(!stat.isFile()||stat.size>max)throw new Error('not_found');
    return path;
  }
  private file(dir:string,name:string,max=16*1024*1024):Buffer {return readFileSync(this.safePath(dir,name,max));}
  private ownsRun(dir:string,traceId:string):boolean {
    const request=parsed(this.file(dir,'request.json',1024*1024).toString('utf8'));
    return (request.traceId??request.runId)===traceId && (request.runId===undefined||request.runId===traceId);
  }
  private evidenceUrl(scope:{taskId?:string;traceId?:string;run:string},file:string):string {
    if(scope.taskId)return `/api/tasks/${encodeURIComponent(scope.taskId)}/evidence/${scope.run}/${file}`;
    const target=scope.traceId??scope.run;
    return `/api/traces/${encodeURIComponent(target)}/evidence/${scope.run}/${file}`;
  }
  private parseRunDir(run:string, dir:string, taskId?:string, expectedTraceId?:string):Row {
    const notices:string[]=[];let source='';
    const protectedRun=this.protectedRun(dir);
    if(protectedRun)notices.push('本次画面处于私密保护状态。');
    const reqMeta=parsed(this.file(dir,'request.json',1024*1024).toString('utf8'));
    const runTraceId=reqMeta.traceId??reqMeta.runId;
    const runRequestId=isRequestId(reqMeta.requestId)?reqMeta.requestId:undefined;
    try{source=this.file(dir,'trajectory.jsonl').toString('utf8');}catch{notices.push('此手机执行没有可读取的步骤记录。');}
    const steps=new Map<string,Row>();let invalid=0;
    for(const r of parseJsonlRows(source, () => { invalid++; })) {
      try {
        const at=date(r.startedAt??r.timestamp);
        if((expectedTraceId && r.runId!==expectedTraceId)||(!expectedTraceId && runTraceId && r.runId!==runTraceId)||!['start','end','tool_report'].includes(r.event)||!at){invalid++;continue;}
        if(r.event==='tool_report') {
          const id=`report-${steps.size}`;
          steps.set(id,{id,at,name:code(r.name,'tool_report'),phase:'tool_report',status:r.reportedSuccess===true?'reported_success':'reported_failure',artifacts:[]});continue;
        }
        if(typeof r.stepId!=='string'||!ID.test(r.stepId)){invalid++;continue;}
        const end=r.event==='end',artifacts:string[]=[];
        for(const file of !protectedRun&&Array.isArray(r.artifacts)?r.artifacts:[])if(typeof file==='string'&&FRAME.test(file)) {
          try{this.safePath(dir,file);artifacts.push(this.evidenceUrl({taskId,traceId:runTraceId,run},file));}catch{}
        }
        const previous=steps.get(r.stepId);
        if(previous?.endedAt&&!end)continue;
        const errorCause=typeof r.errorCause==='string' && /^[A-Za-z0-9_.\s()>-]{1,120}$/.test(r.errorCause)?r.errorCause:undefined;
        steps.set(r.stepId,{id:r.stepId,at,name:code(r.name),phase:code(r.phase),attempt:Number.isInteger(r.attempt)&&r.attempt>0?r.attempt:1,
          endedAt:end?date(r.endedAt??r.timestamp):undefined,status:end?code(r.status):'unfinished',durationMs:end?positive(r.durationMs):undefined,
          reason:end?code(r.ruleCode??r.reasonCode):undefined,artifacts,
          ...(errorCause?{errorCause}:{}),
          portalTimingMs:r.portalTimingMs && typeof r.portalTimingMs==='object' ? Object.fromEntries(
            ['queue','headers','handler'].filter(k=>Number.isInteger(r.portalTimingMs[k]) && r.portalTimingMs[k]>=0 && r.portalTimingMs[k]<=60000)
              .map(k=>[k,r.portalTimingMs[k]])) : undefined,
          portalPath:['/device_status','/state_full','/version'].includes(r.portalPath)?r.portalPath:undefined,
          errorPhase:['connect','read','response','decode','validate'].includes(r.errorPhase)?r.errorPhase:undefined,
          requestId:typeof r.requestId==='string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(r.requestId)?r.requestId:undefined});
      }catch{invalid++;}
    }
    if(invalid)notices.push(`${invalid} 条不完整或不属于此任务的记录未展示。`);
    let result:Row={};try{result=parsed(this.file(dir,'result.json',1024*1024).toString('utf8'));}catch{}
    let outcome:string|undefined;try{outcome=code(parsed(this.file(dir,'trajectory-summary.json',4*1024*1024).toString('utf8')).processOutcome);}catch{}
    const evidence:string[]=[];
    if(!protectedRun)for(const file of readdirSync(dir).filter(f=>FRAME.test(f)).sort())try{this.safePath(dir,file);evidence.push(this.evidenceUrl({taskId,traceId:runTraceId,run},file));}catch{}
    const summary=protectedRun?(result.privateOutcome==='filled'?PRIVATE_MOBILE_FILLED:PRIVATE_MOBILE_WAIT):this.text(result.summary);
    return {id:run,...(runRequestId?{requestId:runRequestId}:{}),...(runTraceId?{traceId:runTraceId}:{}),status:code(result.status,'unknown'),summary,elapsedSec:positive(result.elapsedSec),processOutcome:outcome,
      steps:[...steps.values()].sort((a,b)=>a.at.localeCompare(b.at)),evidence,notices};
  }
  private runs(taskId:string,traceId?:string):Row[] {
    if(!traceId)return [];
    let dirs:string[];try{dirs=readdirSync(this.root).filter(n=>RUN.test(n)).sort();}catch{return [];}
    const runs:Row[]=[];
    for(const run of dirs) {
      let dir:string;try{dir=this.runDir(run);if(!this.ownsRun(dir,traceId))continue;}catch{continue;}
      runs.push(this.parseRunDir(run,dir,taskId,traceId));
    }
    return runs;
  }
  private findStandaloneRun(match:{requestId?:string;traceId?:string;runDir?:string}):{run:string;dir:string;requestId?:string;traceId?:string}|undefined {
    let dirs:string[];
    if(match.runDir){dirs=[match.runDir];}
    else{try{dirs=readdirSync(this.root).filter(n=>RUN.test(n)).sort().reverse();}catch{return undefined;}}
    for(const run of dirs){
      try{
        const dir=this.runDir(run);
        const req=parsed(this.file(dir,'request.json',1024*1024).toString('utf8'));
        const reqId=isRequestId(req.requestId)?req.requestId:undefined;
        const traceId=typeof (req.traceId??req.runId)==='string'?(req.traceId??req.runId):undefined;
        if(match.runDir || (match.requestId && reqId===match.requestId) || (match.traceId && traceId===match.traceId && (req.runId===undefined||req.runId===match.traceId))){
          return {run,dir,requestId:reqId,traceId};
        }
      }catch{}
    }
    return undefined;
  }
  private routerDecisions(requestIds:string[], traceId?:string):Row[] {
    if(!this.routerLogPath || !existsSync(this.routerLogPath))return [];
    const reqSet=new Set(requestIds.filter(isRequestId));
    if(!reqSet.size && !traceId)return [];
    let raw='';
    try{
      const stat=statSync(this.routerLogPath);
      if(!stat.isFile()||stat.size>32*1024*1024)return [];
      raw=readFileSync(this.routerLogPath,'utf8');
    }catch{return [];}
    const out:Row[]=[];
    for(const line of raw.split('\n').filter(Boolean)){
      try{
        const item=JSON.parse(line);
        const hitReq=isRequestId(item.requestId)&&reqSet.has(item.requestId);
        const hitTrace=traceId && item.traceId===traceId;
        if(!hitReq && !hitTrace)continue;
        const d=item.decision && typeof item.decision==='object'?item.decision:{};
        out.push({
          at:date(item.at)??item.at,
          ...(isRequestId(item.requestId)?{requestId:item.requestId}:{}),
          model:this.text(item.model),
          attempt:Number.isInteger(item.attempt)?item.attempt:1,
          action:code(d.action),
          ...(typeof d.taskId==='string' && TASK_ID.test(d.taskId)?{taskId:d.taskId}:{}),
          ...(typeof d.kind==='string'?{kind:code(d.kind)}:{}),
          ...(typeof d.title==='string'?{title:this.text(d.title)}:{}),
          ...(typeof d.reason==='string'?{reason:this.text(d.reason)}:{}),
        });
      }catch{}
    }
    return out.slice(-20);
  }
  private traceSteps(traceId?:string):Row[] {
    if(!traceId || !this.has('execution_trace'))return [];
    const hasEv=this.has('execution_trace_evidence');
    const hasReq=this.hasCol('execution_trace','request_id');
    const sql=hasEv
      ?'SELECT s.*,e.detail FROM execution_trace s LEFT JOIN execution_trace_evidence e ON e.step_id=s.step_id WHERE s.trace_id=? ORDER BY s.started_at,s.rowid'
      :'SELECT * FROM execution_trace WHERE trace_id=? ORDER BY started_at,rowid';
    const out:Row[]=[];
    for(const r of this.db.prepare(sql).all(traceId) as Row[]){
      const reqId=hasReq && isRequestId(r.request_id)?r.request_id:undefined;
      out.push({id:r.step_id,at:r.started_at,endedAt:r.ended_at,name:code(r.name),phase:code(r.category),attempt:r.attempt,
        status:r.ended_at||['waiting_user','queued'].includes(r.status)?code(r.status):'unfinished',durationMs:positive(r.duration_ms),reason:code(r.reason_code,''),
        ...(reqId?{requestId:reqId}:{}),
        evidence:r.detail ? parsed(r.detail) : undefined});
    }
    return out;
  }
  private detail(row:Row):Row {
    const link=this.link(row.id),records:Row[]=[],notices:string[]=[];
    const trace=link.traceId?this.traceSteps(link.traceId):[];
    const coverage=link.coverage==='recorded'&&!trace.length?'missing':link.coverage;
    if(coverage==='missing')notices.push('此任务没有保存细粒度执行轨迹。下方仅显示已有持久化记录，无法还原路由、执行与等待耗时。');
    if(coverage==='ambiguous')notices.push('历史轨迹关联了多个任务，无法确认步骤归属；已隐藏共享步骤与手机证据。');
    const evs=this.events(row.id);
    for(const e of evs){
      const reqId=this.eventRequestId(e);
      records.push({id:`event-${e.id}`,at:e.received_at,name:'event_received',status:code(e.status),source:this.text(e.source),...(reqId?{requestId:reqId}:{})});
    }
    if(this.has('approvals'))for(const a of this.db.prepare('SELECT id,state,summary,decided_at,expires_at FROM approvals WHERE task_id=? AND owner_id=?').all(row.id,this.owner) as Row[]) {
      records.push({id:a.id,at:a.decided_at??null,name:'approval_record',status:code(a.state),text:this.text(a.summary),expiresAt:a.expires_at});
    }
    // Explicit taskId is authoritative; no conversation-wide message joins.
    if(this.has('messages'))for(const m of this.db.prepare("SELECT id,body,sent,attempts,created_at FROM messages WHERE owner_id=? AND json_valid(body) AND json_extract(body,'$.taskId')=? ORDER BY id").all(this.owner,row.id) as Row[]) {
      const msg=parsed(m.body);
      const status = m.sent === MESSAGE_DISCARDED ? 'delivery_discarded' : m.sent === 1 ? 'channel_accepted'
        : m.sent === 0 ? 'pending_delivery' : 'delivery_unknown';
      records.push({id:`message-${m.id}`,at:m.created_at,name:'message_record',status,
        destination:msg.data?.quiet ? 'internal' : msg.data?.localOnly ? 'workbench' : 'channel',
        ...(isRequestId(msg.requestId)?{requestId:msg.requestId}:{}),
        text:this.text(msg.text),failedAttempts:m.attempts});
    }
    records.push({id:`task-${row.id}`,at:row.updated_at,name:'task_state_record',status:code(row.display_state ?? row.state),text:this.text(row.result)});
    records.sort((a,b)=>(a.at??'').localeCompare(b.at??''));
    const runs=this.runs(row.id,link.traceId);
    if(row.kind==='public_lookup'&&!trace.some(s=>s.evidence))notices.push('此任务未保存公开检索的逐步证据。');
    if(row.kind==='mobile_task'&&!runs.length)notices.push('未找到能确认属于此任务的手机执行记录；未通过会话或时间推测关联。');
    if(trace.some(s=>!s.endedAt&&s.status!=='queued'))notices.push('未闭合的步骤没有完成记录；不代表执行器目前仍在运行。');
    return {task:this.task(row,evs,link),traceCoverage:coverage,trace,records,runs,notices,observedAt:new Date().toISOString()};
  }
  lookupById(rawId:string):Row {
    const id=typeof rawId==='string'?rawId.trim():'';
    if(!id || id.length>120 || (!isRequestId(id)&&!TASK_ID.test(id)&&!UUID_RE.test(id)&&!RUN.test(id)))throw new Error('invalid_query');
    let matchedBy:'request_id'|'task_id'|'trace_id'|'mobile_run';
    let targetEvent:Row|undefined;
    let targetTask:Row|undefined;
    let traceId:string|undefined;
    let standaloneRun:{run:string;dir:string;requestId?:string;traceId?:string}|undefined;
    let ambiguous=false;
    const reqCol=this.eventReqCol('');

    if(isRequestId(id)){
      matchedBy='request_id';
      if(this.hasCol('events','request_id')){
        targetEvent=this.db.prepare(`SELECT id,source,status,task_id,received_at,body,${reqCol} FROM events WHERE owner_id=? AND request_id=?`).get(this.owner,id) as Row|undefined;
      }
      if(!targetEvent && this.hasCol('tasks','request_id')){
        targetTask=this.db.prepare(`SELECT *, ${this.displaySql()} AS display_state FROM tasks WHERE owner_id=? AND request_id=?`).get(this.owner,id) as Row|undefined;
      }
      if(targetEvent?.task_id && !targetTask)targetTask=this.owned(targetEvent.task_id);
      if(!targetEvent && !targetTask){
        if(this.hasCol('events','request_id') && this.db.prepare('SELECT 1 FROM events WHERE request_id=? LIMIT 1').get(id))throw new Error('not_found');
        if(this.hasCol('tasks','request_id') && this.db.prepare('SELECT 1 FROM tasks WHERE request_id=? LIMIT 1').get(id))throw new Error('not_found');
      }
      if(!targetEvent && !targetTask && this.has('execution_trace_links')){
        const link=this.db.prepare('SELECT trace_id FROM execution_trace_links WHERE key=?').get(`request:${id}`) as Row|undefined;
        if(link?.trace_id){
          const own=this.traceOwnership(link.trace_id);
          if(own.foreignOwner)throw new Error('not_found');
          if(own.coverage==='ambiguous')ambiguous=true;
          else if(own.taskIds.length===1)targetTask=this.owned(own.taskIds[0]);
          traceId=link.trace_id;
        }
      }
      if(!targetEvent && !targetTask && !traceId){
        const run=this.findStandaloneRun({requestId:id});
        if(!run)throw new Error('not_found');
        if(run.traceId){
          const own=this.traceOwnership(run.traceId);
          if(own.foreignOwner)throw new Error('not_found');
          if(own.coverage==='ambiguous')ambiguous=true;
          else if(own.taskIds.length===1)targetTask=this.owned(own.taskIds[0]);
          traceId=run.traceId;
        }
        standaloneRun=run;
      }
    } else if(TASK_ID.test(id)){
      matchedBy='task_id';
      targetTask=this.owned(id);
      if(!targetTask)throw new Error('not_found');
    } else if(UUID_RE.test(id)){
      matchedBy='trace_id';
      traceId=id;
      const own=this.traceOwnership(id);
      if(own.foreignOwner)throw new Error('not_found');
      if(own.coverage==='ambiguous'){
        ambiguous=true;
      } else if(own.taskIds.length===1){
        targetTask=this.owned(own.taskIds[0]);
      } else if(this.has('execution_trace_links') && this.has('events')){
        const evLinks=this.db.prepare("SELECT substr(key,7) AS eid FROM execution_trace_links WHERE trace_id=? AND key LIKE 'event:%'").all(id) as {eid:string}[];
        const evIds=evLinks.map(l=>this.db.prepare(`SELECT id,owner_id,source,status,task_id,received_at,body,${reqCol} FROM events WHERE id=?`).get(Number(l.eid)) as Row|undefined).filter(Boolean) as Row[];
        if(evIds.some(e=>e.owner_id!==this.owner))throw new Error('not_found');
        targetEvent=evIds.at(-1);
        if(!targetEvent){
          const run=this.findStandaloneRun({traceId:id});
          if(!run)throw new Error('not_found');
          standaloneRun=run;
        }
      } else {
        const run=this.findStandaloneRun({traceId:id});
        if(!run)throw new Error('not_found');
        standaloneRun=run;
      }
    } else {
      matchedBy='mobile_run';
      const run=this.findStandaloneRun({runDir:id});
      if(!run)throw new Error('not_found');
      if(run.traceId){
        const own=this.traceOwnership(run.traceId);
        if(own.foreignOwner)throw new Error('not_found');
        if(own.coverage==='ambiguous')ambiguous=true;
        else if(own.taskIds.length===1)targetTask=this.owned(own.taskIds[0]);
        traceId=run.traceId;
      }
      standaloneRun=run;
    }

    if(targetTask){
      const base=this.detail(targetTask);
      const taskEvs=this.events(targetTask.id);
      const primaryEv=targetEvent??taskEvs[0];
      const relatedRequests=taskEvs.map(e=>this.requestSummary(e));
      const reqId=targetEvent ? this.eventRequestId(targetEvent) : base.task.requestId;
      const effTraceId=base.traceCoverage==='recorded'?this.link(targetTask.id).traceId:undefined;
      const reqIds=[...(reqId?[reqId]:[]),...relatedRequests.map(r=>r.requestId).filter((v):v is string=>!!v)];
      const routerDecisions=this.routerDecisions(reqIds,effTraceId);
      return {
        query:id,matchedBy,
        ...(reqId?{requestId:reqId}:{}),
        ...(effTraceId?{traceId:effTraceId}:{}),
        traceCoverage:base.traceCoverage,
        request:primaryEv?this.requestSummary(primaryEv):null,
        relatedRequests,
        task:base.task,
        trace:base.trace,
        records:base.records,
        runs:base.runs,
        routerDecisions,
        notices:base.notices,
        observedAt:base.observedAt,
      };
    }

    // Request without a task (e.g. direct reply, router error, ignored, filtered_out) or standalone mobile run.
    const notices:string[]=[];
    if(ambiguous)notices.push('历史轨迹关联了多个任务，无法确认步骤归属；已隐藏共享步骤与手机证据。');
    if(!traceId && targetEvent && this.has('execution_trace_links')){
      const l=this.db.prepare('SELECT trace_id FROM execution_trace_links WHERE key=?').get(`event:${targetEvent.id}`) as Row|undefined;
      if(l?.trace_id){
        const own=this.traceOwnership(l.trace_id);
        if(own.foreignOwner)throw new Error('not_found');
        if(own.coverage==='ambiguous')ambiguous=true;
        else traceId=l.trace_id;
      }
    }
    const trace=ambiguous||!traceId?[]:this.traceSteps(traceId);
    const coverage:'recorded'|'missing'|'ambiguous'=ambiguous?'ambiguous':trace.length?'recorded':'missing';
    if(coverage==='missing' && !standaloneRun)notices.push('此请求没有保存细粒度执行轨迹。下方仅显示已有持久化记录。');
    const records:Row[]=[];
    const relatedEvs:Row[]=targetEvent?[targetEvent]:[];
    if(!ambiguous && !targetEvent && traceId && this.has('execution_trace_links') && this.has('events')){
      const evLinks=this.db.prepare("SELECT substr(key,7) AS eid FROM execution_trace_links WHERE trace_id=? AND key LIKE 'event:%'").all(traceId) as {eid:string}[];
      for(const l of evLinks){
        const e=this.db.prepare(`SELECT id,source,status,task_id,received_at,body,${reqCol} FROM events WHERE id=? AND owner_id=?`).get(Number(l.eid),this.owner) as Row|undefined;
        if(e)relatedEvs.push(e);
      }
    }
    for(const e of relatedEvs){
      const reqId=this.eventRequestId(e);
      records.push({id:`event-${e.id}`,at:e.received_at,name:'event_received',status:code(e.status),source:this.text(e.source),...(reqId?{requestId:reqId}:{})});
      if(this.has('execution_trace_messages') && this.has('messages')){
        for(const m of this.db.prepare('SELECT m.id,m.body,m.sent,m.attempts,m.created_at FROM messages m JOIN execution_trace_messages em ON em.message_id=m.id WHERE em.event_id=? AND m.owner_id=? ORDER BY m.id').all(e.id,this.owner) as Row[]){
          const msg=parsed(m.body);
          const status = m.sent === MESSAGE_DISCARDED ? 'delivery_discarded' : m.sent === 1 ? 'channel_accepted'
            : m.sent === 0 ? 'pending_delivery' : 'delivery_unknown';
          records.push({id:`message-${m.id}`,at:m.created_at,name:'message_record',status,
            destination:msg.data?.quiet ? 'internal' : msg.data?.localOnly ? 'workbench' : 'channel',
            ...(isRequestId(msg.requestId)?{requestId:msg.requestId}:{}),
            text:this.text(msg.text),failedAttempts:m.attempts});
        }
      }
    }
    records.sort((a,b)=>(a.at??'').localeCompare(b.at??''));
    const runs=ambiguous?[]:standaloneRun?[this.parseRunDir(standaloneRun.run,standaloneRun.dir,undefined,traceId)]:traceId?this.runs('',traceId).map(r=>({
      ...r,
      steps:r.steps.map((s:Row)=>({...s,artifacts:s.artifacts.map((u:string)=>u.replace('/api/tasks//evidence/',`/api/traces/${encodeURIComponent(traceId!)}/evidence/`))})),
      evidence:r.evidence.map((u:string)=>u.replace('/api/tasks//evidence/',`/api/traces/${encodeURIComponent(traceId!)}/evidence/`)),
    })):[];
    const primaryEv=targetEvent??relatedEvs[0];
    const reqId=primaryEv?this.eventRequestId(primaryEv):(standaloneRun?.requestId??(isRequestId(id)?id:undefined));
    const relatedRequests=relatedEvs.map(e=>this.requestSummary(e,traceId,coverage));
    const reqIds=[...(reqId?[reqId]:[]),...relatedRequests.map(r=>r.requestId).filter((v):v is string=>!!v)];
    const routerDecisions=this.routerDecisions(reqIds,ambiguous?undefined:traceId);
    return {
      query:id,matchedBy,
      ...(reqId?{requestId:reqId}:{}),
      ...(traceId&&!ambiguous?{traceId}:{}),
      traceCoverage:coverage,
      request:primaryEv?this.requestSummary(primaryEv,traceId,coverage):null,
      relatedRequests,
      task:null,
      trace,
      records,
      runs,
      routerDecisions,
      notices,
      observedAt:new Date().toISOString(),
    };
  }
  private local(req:IncomingMessage):boolean {
    const host=req.headers.host;
    if(!host||! /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(host))return false;
    const base=new URL('http://'+host);
    if(Number(base.port||80)!==req.socket.localPort)return false;
    const site=req.headers['sec-fetch-site'];if(site&&site!=='same-origin'&&site!=='none')return false;
    if(req.headers.origin!==undefined&&req.headers.origin!==base.origin)return false;
    return true;
  }
  async handle(req:IncomingMessage,res:ServerResponse,url:URL):Promise<boolean> {
    const path=url.pathname;
    const handles=path==='/tasks'||path==='/api/tasks'||path.startsWith('/api/tasks/')||path==='/api/requests'||path.startsWith('/api/requests/')||path.startsWith('/api/traces/');
    if(!handles)return false;
    res.setHeader('cache-control','no-store');res.setHeader('x-content-type-options','nosniff');res.setHeader('referrer-policy','no-referrer');
    res.setHeader('cross-origin-resource-policy','same-origin');res.setHeader('x-frame-options','DENY');
    if(!this.local(req)){json(res,403,{error:'仅允许本机同源访问'});return true;}
    if(req.method!=='GET'){res.setHeader('allow','GET');json(res,405,{error:'任务轨迹仅供查看'});return true;}
    try {
      if(path==='/tasks') {
        res.setHeader('content-security-policy',"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
        res.writeHead(200,{'content-type':'text/html; charset=utf-8'});res.end(HTML);return true;
      }
      if(path==='/api/tasks'){json(res,200,this.list(url));return true;}
      if(path==='/api/requests'){
        const {limit,offset,q}=this.parsePaging(url);
        const all=url.searchParams.get('all')==='1';
        json(res,200,this.listRequests({limit,offset,q,all}));return true;
      }
      const reqMatch=path.match(/^\/api\/requests\/([^/]+)$/);
      if(reqMatch){json(res,200,this.lookupById(decodeURIComponent(reqMatch[1])));return true;}
      const traceEvidence=path.match(/^\/api\/traces\/([^/]+)\/evidence\/([^/]+)\/([^/]+)$/);
      if(traceEvidence){
        const [,rawTarget,run,file]=traceEvidence;
        if(!FRAME.test(file))throw new Error('not_found');
        const target=decodeURIComponent(rawTarget);
        const resolved=this.lookupById(target);
        if(!resolved.runs.some((r:Row)=>r.id===run))throw new Error('not_found');
        const dir=this.runDir(run);
        if(this.protectedRun(dir))throw new Error('not_found');
        const bytes=this.file(dir,file);if(!bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))throw new Error('not_found');
        if(this.protectedRun(dir))throw new Error('not_found');
        res.writeHead(200,{'content-type':'image/png'});res.end(bytes);return true;
      }
      const traceMatch=path.match(/^\/api\/traces\/([^/]+)$/);
      if(traceMatch){json(res,200,this.lookupById(decodeURIComponent(traceMatch[1])));return true;}
      const match=path.match(/^\/api\/tasks\/([a-zA-Z0-9_-]{1,100})(?:\/evidence\/([^/]+)\/([^/]+))?$/);
      if(!match)throw new Error('not_found');
      const [,id,run,file]=match,row=this.owned(id);if(!row)throw new Error('not_found');
      if(!run){json(res,200,this.detail(row));return true;}
      if(!FRAME.test(file))throw new Error('not_found');
      const link=this.link(id);if(!link.traceId)throw new Error('not_found');
      const dir=this.runDir(run);if(!this.ownsRun(dir,link.traceId))throw new Error('not_found');
      if(this.protectedRun(dir))throw new Error('not_found');
      const bytes=this.file(dir,file);if(!bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))throw new Error('not_found');
      if(this.protectedRun(dir))throw new Error('not_found');
      res.writeHead(200,{'content-type':'image/png'});res.end(bytes);
    }catch(e) {
      const invalid=e instanceof Error&&e.message==='invalid_query';
      json(res,invalid?400:404,{error:invalid?'分页、状态或查询 ID 参数无效':'没有可读取的任务或证据'});
    }
    return true;
  }
}
