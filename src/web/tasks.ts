import { MESSAGE_DISCARDED } from '../control/store.ts';
// Read-only task inspection. No ControlService, collector or device calls belong here.
import {existsSync, readFileSync, readdirSync, realpathSync, lstatSync, statSync} from 'node:fs';
import {join, resolve, dirname} from 'node:path';
import type {IncomingMessage, ServerResponse} from 'node:http';
import type {DatabaseSync} from 'node:sqlite';
import {redact} from '../context/redact.ts';
import {looksLikePrivateIdentity,privateInputNotice} from '../private/inbox.ts';
import {holdPath} from '../private/broker.ts';
import {PRIVATE_MOBILE_EVIDENCE,PRIVATE_MOBILE_FILLED,PRIVATE_MOBILE_WAIT} from '../mobile/runtime.ts';

const HTML=readFileSync(new URL('./tasks.html',import.meta.url),'utf8');
const STATES=['queued','running','waiting_user','waiting_event','done','failed','cancelled'];
const TERMINAL=new Set(['done','failed','cancelled']);
const RUN=/^\d{4}-\d{2}-\d{2}T[\dTZ.-]+-[a-f0-9]{8}$/;
const FRAME=/^(?:final|\d{3}-[a-z-]+)\.png$/;
const ID=/^[a-zA-Z0-9_-]{1,100}$/;
const CODE=/^[a-zA-Z0-9_.:-]{1,100}$/;
type Row=Record<string,any>;
interface TraceApp {store:{db:DatabaseSync};config:{owner:{id:string};mobile:{artifactsDir:string;controlFile?:string}}}
const json=(res:ServerResponse,status:number,value:unknown)=>{
  res.writeHead(status,{'content-type':'application/json; charset=utf-8'});res.end(JSON.stringify(value));
};
const code=(value:unknown,fallback='unknown'):string=>typeof value==='string'&&CODE.test(value)?value:fallback;
const date=(value:unknown):string|undefined=>typeof value==='string'&&Number.isFinite(Date.parse(value))?new Date(value).toISOString():undefined;
const positive=(value:unknown):number|undefined=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:undefined;
const parsed=(value:string):Row=>{try{return JSON.parse(value)??{};}catch{return {};}};

export class TaskTraces {
  private db:DatabaseSync;
  private owner:string;
  private root:string;
  private hold:string;
  constructor(app:TraceApp) {this.db=app.store.db;this.owner=app.config.owner.id;this.root=resolve(app.config.mobile.artifactsDir);this.hold=holdPath(app.config.mobile);}
  private protectedRun(dir:string){return existsSync(this.hold)||existsSync(join(dir,PRIVATE_MOBILE_EVIDENCE));}
  private text(value:unknown):string|undefined {
    if(typeof value!=='string')return undefined;
    if(looksLikePrivateIdentity(value))return privateInputNotice;
    let out=value;
    for(const [key,secret] of Object.entries(process.env))if(/KEY|TOKEN|SECRET|PASSWORD/i.test(key)&&secret&&secret.length>=8)out=out.split(secret).join('[已脱敏]');
    return redact(out).replace(/\bBearer\s+[^\s"',;]{8,}/gi,'Bearer [已脱敏]');
  }
  private has(table:string):boolean {return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);}
  private events(id:string):Row[] {
    return this.db.prepare(`SELECT e.id,e.source,e.received_at,e.status FROM events e WHERE e.owner_id=? AND
      (e.task_id=? OR (e.task_id IS NULL AND EXISTS(SELECT 1 FROM task_inbox i WHERE i.task_id=? AND i.event_id=e.id))) ORDER BY e.id`).all(this.owner,id,id) as Row[];
  }
  private task(row:Row):Row {
    return {id:row.id,title:this.text(row.title),kind:code(row.kind),state:code(row.state),origin:code(row.origin),
      sources:[...new Set(this.events(row.id).map(e=>this.text(e.source)))],createdAt:row.created_at,updatedAt:row.updated_at,
      waitingFor:this.text(row.waiting_for),result:this.text(row.result),wakeAt:row.wake_at,
      elapsedMs:Math.max(0,(TERMINAL.has(row.state)?Date.parse(row.updated_at):Date.now())-Date.parse(row.created_at))};
  }
  private owned(id:string):Row|undefined {return this.db.prepare('SELECT * FROM tasks WHERE id=? AND owner_id=?').get(id,this.owner) as Row|undefined;}
  private link(id:string):{traceId?:string;coverage:'recorded'|'missing'|'ambiguous'} {
    if(!this.has('execution_trace_links')||!this.has('execution_trace'))return {coverage:'missing'};
    const row=this.db.prepare('SELECT trace_id FROM execution_trace_links WHERE key=?').get(`task:${id}`) as Row|undefined;
    if(!row)return {coverage:'missing'};
    // A trace with two task links is not sufficient evidence of per-task ownership.
    const count=this.db.prepare("SELECT COUNT(*) n FROM execution_trace_links WHERE trace_id=? AND key LIKE 'task:%'").get(row.trace_id) as Row;
    if(count.n!==1)return {coverage:'ambiguous'};
    return {traceId:row.trace_id,coverage:'recorded'};
  }
  private list(url:URL):Row {
    const integer=(name:string,fallback:number,max:number)=>{
      const s=url.searchParams.get(name);if(s===null)return fallback;
      if(!/^\d+$/.test(s)||!Number.isSafeInteger(Number(s))||Number(s)>max||(name==='limit'&&Number(s)<1))throw new Error('invalid_query');return Number(s);
    };
    const limit=integer('limit',25,100),offset=integer('offset',0,1_000_000_000),state=url.searchParams.get('state');
    if(state!==null&&!STATES.includes(state))throw new Error('invalid_query');
    const where='owner_id=?'+(state?' AND state=?':'');const args=state?[this.owner,state]:[this.owner];
    const total=(this.db.prepare(`SELECT COUNT(*) n FROM tasks WHERE ${where}`).get(...args) as Row).n;
    const rows=this.db.prepare(`SELECT * FROM tasks WHERE ${where} ORDER BY updated_at DESC,created_at DESC,id DESC LIMIT ? OFFSET ?`).all(...args,limit,offset) as Row[];
    return {tasks:rows.map(r=>({...this.task(r),traceCoverage:this.link(r.id).coverage})),total,limit,offset};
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
  private evidenceUrl(taskId:string,run:string,file:string):string {return `/api/tasks/${encodeURIComponent(taskId)}/evidence/${run}/${file}`;}
  private runs(taskId:string,traceId?:string):Row[] {
    if(!traceId)return [];
    let dirs:string[];try{dirs=readdirSync(this.root).filter(n=>RUN.test(n)).sort();}catch{return [];}
    const runs:Row[]=[];
    for(const run of dirs) {
      let dir:string;try{dir=this.runDir(run);if(!this.ownsRun(dir,traceId))continue;}catch{continue;}
      const notices:string[]=[];let source='';
      const protectedRun=this.protectedRun(dir);
      if(protectedRun)notices.push('本次画面处于私密保护状态。');
      try{source=this.file(dir,'trajectory.jsonl').toString('utf8');}catch{notices.push('此手机执行没有可读取的步骤记录。');}
      const steps=new Map<string,Row>();let invalid=0;
      for(const line of source.split('\n').filter(Boolean)) {
        try {
          const r=JSON.parse(line),at=date(r.startedAt??r.timestamp);
          if(r.runId!==traceId||!['start','end','tool_report'].includes(r.event)||!at){invalid++;continue;}
          if(r.event==='tool_report') {
            const id=`report-${steps.size}`;
            steps.set(id,{id,at,name:code(r.name,'tool_report'),phase:'tool_report',status:r.reportedSuccess===true?'reported_success':'reported_failure',artifacts:[]});continue;
          }
          if(typeof r.stepId!=='string'||!ID.test(r.stepId)){invalid++;continue;}
          const end=r.event==='end',artifacts:string[]=[];
          for(const file of !protectedRun&&Array.isArray(r.artifacts)?r.artifacts:[])if(typeof file==='string'&&FRAME.test(file)) {
            try{this.safePath(dir,file);artifacts.push(this.evidenceUrl(taskId,run,file));}catch{}
          }
          const previous=steps.get(r.stepId);
          if(previous?.endedAt&&!end)continue;
          steps.set(r.stepId,{id:r.stepId,at,name:code(r.name),phase:code(r.phase),attempt:Number.isInteger(r.attempt)&&r.attempt>0?r.attempt:1,
            endedAt:end?date(r.endedAt??r.timestamp):undefined,status:end?code(r.status):'unfinished',durationMs:end?positive(r.durationMs):undefined,
            reason:end?code(r.ruleCode??r.reasonCode):undefined,artifacts,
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
      if(!protectedRun)for(const file of readdirSync(dir).filter(f=>FRAME.test(f)).sort())try{this.safePath(dir,file);evidence.push(this.evidenceUrl(taskId,run,file));}catch{}
      const summary=protectedRun?(result.privateOutcome==='filled'?PRIVATE_MOBILE_FILLED:PRIVATE_MOBILE_WAIT):this.text(result.summary);
      runs.push({id:run,status:code(result.status,'unknown'),summary,elapsedSec:positive(result.elapsedSec),processOutcome:outcome,
        steps:[...steps.values()].sort((a,b)=>a.at.localeCompare(b.at)),evidence,notices});
    }
    return runs;
  }
  private detail(row:Row):Row {
    const link=this.link(row.id),trace:Row[]=[],records:Row[]=[],notices:string[]=[];
    const steps = this.has('execution_trace_evidence')
      ? 'SELECT s.*,e.detail FROM execution_trace s LEFT JOIN execution_trace_evidence e ON e.step_id=s.step_id WHERE s.trace_id=? ORDER BY s.started_at,s.rowid'
      : 'SELECT * FROM execution_trace WHERE trace_id=? ORDER BY started_at,rowid';
    if(link.traceId)for(const r of this.db.prepare(steps).all(link.traceId) as Row[]) {
      trace.push({id:r.step_id,at:r.started_at,endedAt:r.ended_at,name:code(r.name),phase:code(r.category),attempt:r.attempt,
        status:r.ended_at||['waiting_user','queued'].includes(r.status)?code(r.status):'unfinished',durationMs:positive(r.duration_ms),reason:code(r.reason_code,''),
        evidence:r.detail ? parsed(r.detail) : undefined});
    }
    const coverage=link.coverage==='recorded'&&!trace.length?'missing':link.coverage;
    if(coverage==='missing')notices.push('此任务没有保存细粒度执行轨迹。下方仅显示已有持久化记录，无法还原路由、执行与等待耗时。');
    if(coverage==='ambiguous')notices.push('历史轨迹关联了多个任务，无法确认步骤归属；已隐藏共享步骤与手机证据。');
    for(const e of this.events(row.id))records.push({id:`event-${e.id}`,at:e.received_at,name:'event_received',status:code(e.status),source:this.text(e.source)});
    for(const a of this.db.prepare('SELECT id,state,summary,decided_at,expires_at FROM approvals WHERE task_id=? AND owner_id=?').all(row.id,this.owner) as Row[]) {
      records.push({id:a.id,at:a.decided_at??null,name:'approval_record',status:code(a.state),text:this.text(a.summary),expiresAt:a.expires_at});
    }
    // Explicit taskId is authoritative; no conversation-wide message joins.
    for(const m of this.db.prepare("SELECT id,body,sent,attempts,created_at FROM messages WHERE owner_id=? AND json_valid(body) AND json_extract(body,'$.taskId')=? ORDER BY id").all(this.owner,row.id) as Row[]) {
      const msg=parsed(m.body);
      const status = m.sent === MESSAGE_DISCARDED ? 'delivery_discarded' : m.sent === 1 ? 'channel_accepted'
        : m.sent === 0 ? 'pending_delivery' : 'delivery_unknown';
      records.push({id:`message-${m.id}`,at:m.created_at,name:'message_record',status,
        destination:msg.data?.quiet ? 'internal' : msg.data?.localOnly ? 'workbench' : 'channel',
        text:this.text(msg.text),failedAttempts:m.attempts});
    }
    records.push({id:`task-${row.id}`,at:row.updated_at,name:'task_state_record',status:code(row.state),text:this.text(row.result)});
    records.sort((a,b)=>(a.at??'').localeCompare(b.at??''));
    const runs=this.runs(row.id,link.traceId);
    if(row.kind==='public_lookup'&&!trace.some(s=>s.evidence))notices.push('此任务未保存公开检索的逐步证据。');
    if(row.kind==='mobile_task'&&!runs.length)notices.push('未找到能确认属于此任务的手机执行记录；未通过会话或时间推测关联。');
    if(trace.some(s=>!s.endedAt&&s.status!=='queued'))notices.push('未闭合的步骤没有完成记录；不代表执行器目前仍在运行。');
    return {task:this.task(row),traceCoverage:coverage,trace,records,runs,notices,observedAt:new Date().toISOString()};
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
    if(path!=='/tasks'&&path!=='/api/tasks'&&!path.startsWith('/api/tasks/'))return false;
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
      json(res,invalid?400:404,{error:invalid?'分页或状态参数无效':'没有可读取的任务或证据'});
    }
    return true;
  }
}
