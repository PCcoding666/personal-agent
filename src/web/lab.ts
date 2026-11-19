import { readFileSync, readdirSync, existsSync, mkdirSync, writeFileSync, renameSync, realpathSync } from 'node:fs';
import { resolve, join, dirname, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { App } from '../app.ts';
import { holdPath, releasePhone } from '../private/broker.ts';
import { labStatus } from './lab-status.ts';

const exec=promisify(execFile);
const HTML=readFileSync(new URL('./lab.html',import.meta.url),'utf8');
const RUN=/^\d{4}-\d{2}-\d{2}T[\dTZ.-]+-[a-f0-9]{8}$/;
const FRAME=/^(?:final|\d{3}-[a-z-]+)\.png$/;
const json=(res:ServerResponse,status:number,value:unknown)=>{res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});res.end(JSON.stringify(value));};
async function body(req:IncomingMessage):Promise<any> {
  let text='';for await(const chunk of req){text+=chunk;if(text.length>30_000)throw new Error('内容过长');}
  return JSON.parse(text||'{}');
}
export async function phoneScreen(device:string):Promise<Buffer> {
  if(!device || !/^[a-zA-Z0-9._:-]+$/.test(device) || device.startsWith('-'))throw new Error('当前设备不支持本地画面读取');
  const r=await exec('adb',['-s',device,'exec-out','screencap','-p'],{encoding:'buffer',timeout:8000,maxBuffer:16*1024*1024});
  if(!r.stdout.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))throw new Error('未取得手机画面');
  return r.stdout;
}

export class LocalLab {
  private app:App;
  private capture:()=>Promise<Buffer>;
  private deviceBusy:()=>boolean;
  private screen?:{bytes:Buffer;at:string};
  private screenFailedAt?:string;
  private capturePending?:Promise<{bytes:Buffer;at:string}>;
  private artifactRoot:string;
  readonly controlFile:string;
  constructor(app:App,capture?:()=>Promise<Buffer>,deviceBusy?:()=>boolean) {
    this.app=app;this.capture=capture??(()=>phoneScreen(app.config.mobile.device));
    this.deviceBusy=deviceBusy??(()=>{
      try{execFileSync(resolve(app.config.mobile.python),['-c',"import fcntl,pathlib; p=pathlib.Path.home()/'.local/state/personal-agent/mobile-device.lock'; p.parent.mkdir(parents=True,exist_ok=True); f=p.open('a'); fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)"],{timeout:1500,stdio:'ignore'});return false;}catch{return true;}
    });
    this.artifactRoot=resolve(app.config.mobile.artifactsDir);
    this.controlFile=resolve(app.config.mobile.controlFile??join(this.artifactRoot,'..','control.json'));
    app.store.db.exec(`CREATE TABLE IF NOT EXISTS lab_sessions(id TEXT PRIMARY KEY,title TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,seed_events TEXT NOT NULL DEFAULT '[]')`);
  }
  private session(id:string):any {
    const row=this.app.store.db.prepare('SELECT * FROM lab_sessions WHERE id=?').get(id) as any;
    if(!row)throw new Error('会话不存在');return row;
  }
  private events(id:string):any[] {
    const s=this.session(id);const seed:number[]=JSON.parse(s.seed_events);
    const rows=this.app.store.db.prepare('SELECT * FROM events WHERE source=? ORDER BY id').all(`lab:${id}`) as any[];
    const old=seed.map(n=>this.app.store.db.prepare('SELECT * FROM events WHERE id=? AND owner_id=?').get(n,this.app.config.owner.id)).filter(Boolean) as any[];
    return [...old,...rows];
  }
  private dialogue(id:string):any[] {
    const entries:any[]=[];
    for(const e of this.events(id)) {
      const data=JSON.parse(e.body);const imported=e.source!==`lab:${id}`;
      entries.push({id:`e${e.id}`,at:e.received_at,role:'user',text:data.text,status:e.status,imported,taskId:e.task_id});
      const replies=this.app.store.db.prepare('SELECT m.* FROM messages m JOIN execution_trace_messages em ON em.message_id=m.id WHERE em.event_id=? ORDER BY m.id').all(e.id) as any[];
      for(const r of replies){const m=JSON.parse(r.body);entries.push({id:`m${r.id}`,at:r.created_at,role:'assistant',text:m.text,type:m.type,taskId:m.taskId,approvalId:m.approvalId,imported});}
    }
    // Control answers can own the final reply; retain them through local metadata.
    const local=this.app.store.db.prepare("SELECT * FROM messages WHERE json_extract(body,'$.data.localSession')=? ORDER BY id").all(id) as any[];
    for(const r of local)if(!entries.some(e=>e.id===`m${r.id}`)){const m=JSON.parse(r.body);entries.push({id:`m${r.id}`,at:r.created_at,role:'assistant',text:m.text,type:m.type,taskId:m.taskId,approvalId:m.approvalId,imported:false});}
    return entries.sort((a,b)=>a.at.localeCompare(b.at)||a.id.localeCompare(b.id));
  }
  private ownsTask(id:string,taskId:string):boolean {
    return !!this.app.store.db.prepare('SELECT 1 FROM task_inbox i JOIN events e ON e.id=i.event_id WHERE i.task_id=? AND e.source=? LIMIT 1').get(taskId,`lab:${id}`);
  }
  private phoneState():any {
    let paused=false;if(existsSync(this.controlFile))paused=JSON.parse(readFileSync(this.controlFile,'utf8')).paused===true;
    const ids=new Set(this.app.control.activeWorkerTaskIds());
    const busy=(this.app.store.db.prepare("SELECT id,title,state FROM tasks WHERE kind='mobile_task'").all() as any[]).filter(t=>t.state==='running'||ids.has(t.id));
    const locked=this.deviceBusy();
    const privateProfile=existsSync(holdPath(this.app.config.mobile));
    return {privateProfile,state:(paused||privateProfile)?(busy.length||locked?'pausing':'paused'):(busy.length||locked?'running':'idle'),busy,locked,device:this.app.config.mobile.device,
      observation:{state:this.screenFailedAt?'error':!this.screen?'unknown':Date.now()-Date.parse(this.screen.at)>15_000?'stale':'observed',at:this.screenFailedAt??this.screen?.at}};
  }
  private setPause(paused:boolean):void {
    mkdirSync(dirname(this.controlFile),{recursive:true});const temp=this.controlFile+'.tmp';
    writeFileSync(temp,JSON.stringify({paused,requestedAt:new Date().toISOString()}),{mode:0o600});renameSync(temp,this.controlFile);
  }
  private runs(traceIds:Set<string>):any[] {
    if(!existsSync(this.artifactRoot))return [];
    const out:any[]=[];
    for(const name of readdirSync(this.artifactRoot).filter(n=>RUN.test(n)).sort().slice(-250)) {
      const dir=join(this.artifactRoot,name);
      try {
        const req=JSON.parse(readFileSync(join(dir,'request.json'),'utf8'));
        if(!traceIds.has(req.traceId??req.runId))continue;
        const rows=readFileSync(join(dir,'trajectory.jsonl'),'utf8').trim().split('\n').flatMap(line=>{try{return [JSON.parse(line)];}catch{return [];}});
        const steps=new Map<string,any>();
        for(const r of rows)if(r.stepId && ['start','end'].includes(r.event))steps.set(r.stepId,{id:`${name}:${r.stepId}`,at:r.startedAt??r.timestamp,endedAt:r.endedAt,name:r.name,phase:r.phase,attempt:r.attempt,status:r.status??'running',durationMs:r.durationMs,reason:r.ruleCode??r.reasonCode,artifacts:(r.artifacts??[]).filter((f:string)=>FRAME.test(f)).map((f:string)=>`/api/lab/evidence/${name}/${f}`)});
        const result=existsSync(join(dir,'result.json'))?JSON.parse(readFileSync(join(dir,'result.json'),'utf8')):null;
        const frames=readdirSync(dir).filter(f=>FRAME.test(f)).sort();
        out.push({id:name,traceId:req.traceId??req.runId,startedAt:rows[0]?.startedAt??rows[0]?.timestamp,status:result?.status??'running',elapsedSec:result?.elapsedSec,summary:result?.summary,steps:[...steps.values()],evidence:frames.length?`/api/lab/evidence/${name}/${frames.includes('final.png')?'final.png':frames.at(-1)}`:undefined});
      }catch{/* Partial writes become visible next refresh. */}
    }
    return out;
  }
  snapshot(id:string):any {
    const events=this.events(id);const tasks=[...new Set(events.map(e=>e.task_id).filter(Boolean))].map(t=>this.app.store.getTask(String(t))).filter(Boolean);
    const traceIds=new Set<string>();for(const e of events){const t=this.app.control.trace.lookup(`event:${e.id}`);if(t)traceIds.add(t);}
    const trace=[...traceIds].flatMap(id=>this.app.store.db.prepare('SELECT * FROM execution_trace WHERE trace_id=? ORDER BY started_at').all(id)).map((r:any)=>({id:r.step_id,at:r.started_at,name:r.name,phase:r.category,attempt:r.attempt,status:r.status,durationMs:r.duration_ms,reason:r.reason_code,traceId:r.trace_id}));
    const approvals=(this.app.store.db.prepare("SELECT id,task_id,summary,expires_at FROM approvals WHERE state='pending'").all() as any[]).filter(a=>this.ownsTask(id,a.task_id)).map(a=>({id:a.id,taskId:a.task_id,summary:a.summary,expiresAt:a.expires_at}));
    const globalTraceIds=new Set(traceIds);
    for(const taskId of this.app.control.activeWorkerTaskIds()){const tid=this.app.control.trace.lookup(`task:${taskId}`);if(tid)globalTraceIds.add(tid);}
    const runs=this.runs(globalTraceIds),phone=this.phoneState();
    return {session:this.session(id),messages:this.dialogue(id),cases:this.app.control.cases.list(),tasks:tasks.map(t=>({id:t!.id,title:t!.title,state:t!.state,waitingFor:t!.waitingFor,result:t!.result,args:(t!.checkpoint as any)?.args,waitReason:(t!.checkpoint as any)?.waitReason})),trace,runs:runs.filter(r=>traceIds.has(r.traceId)),approvals,phone,
      ...labStatus(this.app,id,new Set(tasks.map(t=>t!.id)),phone,runs),capabilities:{query:true,fillContact:false,submitBooking:false,queueTicket:false,cancelTicket:false},localOnly:true};
  }
  async handle(req:IncomingMessage,res:ServerResponse,url:URL):Promise<boolean> {
    if(url.pathname==='/lab' && req.method==='GET'){res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store','x-frame-options':'DENY'});res.end(HTML);return true;}
    if(!url.pathname.startsWith('/api/lab/'))return false;
    const host=req.headers.host??'';
    if(!/^(?:127\.0\.0\.1|localhost):\d+$/.test(host) || (req.headers.origin && req.headers.origin!==`http://${host}`)){json(res,403,{error:'仅支持本地工作台访问'});return true;}
    try {
      const path=url.pathname;
      if(path==='/api/lab/sessions' && req.method==='GET') {
        json(res,200,{sessions:this.app.store.db.prepare('SELECT id,title,created_at,updated_at FROM lab_sessions ORDER BY updated_at DESC').all(),localOnly:true,weixinEnabled:this.app.ctx.sources.has('weixin')});return true;
      }
      if(path==='/api/lab/sessions' && req.method==='POST') {
        const input=await body(req),id=randomUUID(),now=new Date().toISOString();
        const seed=input.resumeRecent===true ? (this.app.store.db.prepare("SELECT id FROM events WHERE source='weixin' AND owner_id=? AND json_extract(body,'$.kind')='dm' AND received_at>=? ORDER BY id DESC LIMIT 12").all(this.app.config.owner.id,new Date(Date.now()-4*3600_000).toISOString()) as any[]).reverse().map(r=>r.id) : [];
        this.app.store.db.prepare('INSERT INTO lab_sessions VALUES (?,?,?,?,?)').run(id,seed.length?'继续餐厅任务':'新对话',now,now,JSON.stringify(seed));json(res,201,{id});return true;
      }
      if(path==='/api/lab/private-profile/receive' && req.method==='POST'){
        // This endpoint does not publish to chat history, SSE, logs, events or task messages.
        try{
          const input=await body(req);
          const account=this.app.ctx.sources.get('weixin') as {userId?:string;botId?:string}|undefined;
          if(!account?.userId||!account.botId||!/^task_[a-zA-Z0-9]+$/.test(input.taskId))throw new Error();
          const scope=this.app.control.profiles.scope(account.botId,account.userId);
          let stage:string|undefined;
          if(input.retry===true&&input.text===undefined)stage=await this.app.control.profiles.retrySaved(scope,input.taskId);
          else if(typeof input.text==='string'&&input.retry===undefined)stage=await this.app.control.profiles.acceptOwnerCopy(scope,input.taskId,input.text);
          else throw new Error();
          json(res,200,{stage});
        }catch{json(res,400,{error:'未能处理本机私密输入'});}
        return true;
      }
      if(path==='/api/lab/private-profile/request' && req.method==='POST'){
        const input=await body(req);
        if(Object.keys(input).length!==1||!/^task_[a-zA-Z0-9]+$/.test(input.taskId))throw new Error('需要已核实的报名任务');
        const channel=this.app.ctx.sources.get('weixin') as {userId?:string;botId?:string}|undefined;
        if(!channel?.userId||!channel.botId)throw new Error('微信尚未绑定');
        await this.app.control.profiles.arm(this.app.control.profiles.scope(channel.botId,channel.userId),input.taskId);
        json(res,200,{status:'waiting_private_reply'});return true;
      }
      if(path==='/api/lab/screen' && req.method==='GET') {
        const privateHold=holdPath(this.app.config.mobile);
        if(existsSync(privateHold)){this.screen=undefined;json(res,423,{error:'实名资料处理期间暂停手机画面'});return true;}
        if(!this.screen || Date.now()-Date.parse(this.screen.at)>2000) {
          this.capturePending??=this.capture().then(bytes=>({bytes,at:new Date().toISOString()}));
          try{this.screen=await this.capturePending;this.screenFailedAt=undefined;}catch(e){this.screenFailedAt=new Date().toISOString();throw e;}finally{this.capturePending=undefined;}
        }
        if(existsSync(privateHold)){this.screen=undefined;json(res,423,{error:'实名资料处理期间暂停手机画面'});return true;}
        res.writeHead(200,{'content-type':'image/png','cache-control':'no-store','x-captured-at':this.screen.at});res.end(this.screen.bytes);return true;
      }
      const evidence=path.match(/^\/api\/lab\/evidence\/([^/]+)\/([^/]+)$/);
      if(evidence && req.method==='GET') {
        const [,run,file]=evidence;if(!RUN.test(run)||!FRAME.test(file))throw new Error('证据路径无效');
        const full=realpathSync(join(this.artifactRoot,run,file));if(!full.startsWith(realpathSync(this.artifactRoot)+sep))throw new Error('证据路径无效');
        res.writeHead(200,{'content-type':'image/png','cache-control':'no-store'});res.end(readFileSync(full));return true;
      }
      const m=path.match(/^\/api\/lab\/sessions\/([a-f0-9-]+)(?:\/(chat|pause|resume|approval|answer|wake))?$/);
      if(!m){json(res,404,{error:'接口不存在'});return true;}
      const [,id,action]=m;this.session(id);
      if(!action && req.method==='GET'){json(res,200,this.snapshot(id));return true;}
      if(req.method!=='POST'){json(res,405,{error:'方法不支持'});return true;}
      const input=await body(req);
      if(action==='wake') {
        const device=this.app.config.mobile.device;
        if(!/^[a-zA-Z0-9._:-]+$/.test(device)||device.startsWith('-'))throw new Error('当前设备不支持点亮');
        await exec('adb',['-s',device,'shell','input','keyevent','KEYCODE_WAKEUP'],{timeout:5000});this.screen=undefined;
        json(res,200,{awakeRequested:true});return true;
      }
      if(action==='chat') {
        if(typeof input.text!=='string'||!input.text.trim()||input.text.length>6000)throw new Error('请输入6000字以内的指示');
        if(typeof input.clientId!=='string'||!/^[a-zA-Z0-9-]{8,80}$/.test(input.clientId))throw new Error('消息标识无效');
        const context=this.dialogue(id).filter(m=>m.imported).slice(-20).map(m=>({role:m.role,content:m.text}));
        const pending=this.app.control.ingest({source:`lab:${id}`,externalId:input.clientId,ownerId:this.app.config.owner.id,senderId:this.app.config.owner.id,kind:'dm',text:input.text.trim(),payload:{conversationContext:context}});
        this.app.store.db.prepare("UPDATE lab_sessions SET updated_at=?,title=CASE WHEN title='新对话' THEN ? ELSE title END WHERE id=?").run(new Date().toISOString(),input.text.trim().slice(0,32),id);
        void pending.catch(e=>this.app.control.log(`工作台路由失败：${e.message}`));json(res,202,{accepted:true});return true;
      }
      if(action==='pause'){this.setPause(true);json(res,200,this.phoneState());return true;}
      if(action==='resume') {
        const phone=this.phoneState();if(phone.busy.length||phone.locked)throw new Error('手机执行尚未停止，请等待暂停完成');
        if(existsSync(holdPath(this.app.config.mobile)) && this.app.store.db.prepare("SELECT 1 FROM private_intakes WHERE stage IN ('waiting','saving')").get())throw new Error('微信私密收件中，请先完成或回复“私密取消”');
        await releasePhone(this.app.config.mobile);
        this.setPause(false);
        for(const t of this.app.store.activeTasks(this.app.config.owner.id))if(this.ownsTask(id,t.id)&&t.state==='waiting_user'&&(t.checkpoint as any)?.humanVerification)await this.app.control.command(t.ownerId,{type:'answer',taskId:t.id,text:'好了',cmdId:randomUUID()});
        this.app.control.wakeDue();
        json(res,200,this.phoneState());return true;
      }
      if(action==='approval') {
        const approval=this.app.store.db.prepare("SELECT task_id FROM approvals WHERE id=? AND state='pending'").get(input.approvalId) as any;
        if(!approval||!this.ownsTask(id,approval.task_id)||typeof input.approve!=='boolean')throw new Error('本会话没有此待审批动作');
        json(res,200,await this.app.control.command(this.app.config.owner.id,{type:'approval',approvalId:input.approvalId,approve:input.approve,cmdId:randomUUID()}));return true;
      }
      if(action==='answer') {
        if(!this.ownsTask(id,input.taskId)||typeof input.text!=='string'||input.text.length>6000)throw new Error('回复目标无效');
        json(res,200,await this.app.control.command(this.app.config.owner.id,{type:'answer',taskId:input.taskId,text:input.text,cmdId:randomUUID()}));return true;
      }
      json(res,404,{error:'接口不存在'});
    }catch(e){json(res,400,{error:(e as Error).message});}
    return true;
  }
}
