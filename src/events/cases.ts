import type { ControlService } from '../control/service.ts';
import type { RouterProvider,ChannelProvider } from '../core/plugin.ts';
import {readReviewSms,type ReadReviewSms,type ReviewEvidence} from './review-sms.ts';

const goal='获知火山引擎 2026 冬季 FORCE 原动力大会探索票的最终审核结果，并在微信通知本人。';
type Outcome='pending'|'approved'|'rejected';
type Decision=Awaited<ReturnType<NonNullable<RouterProvider['reviewCase']>>>;
type CaseRow={task_id:string;owner:string;scope:string;serial:string;since_ms:number;state:'open'|'notifying'|'closed'|'stopped';outcome:Outcome;reviewed_key:string|null};
export const REVIEW_INTERVAL_MS=3*60_000;

function decisionIssue(decision:Decision,evidence:ReviewEvidence[]){
  const cited=evidence.find(item=>item.id===decision.evidenceId);
  if(!cited)return 'missing_evidence';
  if(decision.decision==='keep_open')return decision.outcome==='pending'?undefined:'inconsistent_decision';
  const final=evidence.filter(item=>item.fact==='approved'||item.fact==='rejected');
  if(cited.source!=='organizer_sms'||!final.includes(cited)||cited.fact!==decision.outcome)return 'unsupported_outcome';
  if(final.some(item=>item.fact!==decision.outcome))return 'conflicting_outcomes';
  return undefined;
}

export class CaseManager {
  private control:ControlService;
  private read:ReadReviewSms;
  private checking?:Promise<void>;
  constructor(control:ControlService,read:ReadReviewSms=readReviewSms){
    this.control=control;this.read=read;
    this.db.exec(`CREATE TABLE IF NOT EXISTS tracked_cases (
      task_id TEXT PRIMARY KEY,kind TEXT NOT NULL,owner TEXT NOT NULL,scope TEXT NOT NULL,serial TEXT NOT NULL,
      since_ms INTEGER NOT NULL,goal TEXT NOT NULL,state TEXT NOT NULL,outcome TEXT NOT NULL DEFAULT 'pending',
      source_status TEXT NOT NULL DEFAULT 'unchecked',last_checked TEXT,review_status TEXT NOT NULL DEFAULT 'awaiting_model',
      reviewed_key TEXT,updated_at TEXT NOT NULL,notified_at TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS active_review_case ON tracked_cases(scope,serial,kind) WHERE state IN ('open','notifying');
      CREATE TABLE IF NOT EXISTS case_evidence(task_id TEXT NOT NULL,id TEXT NOT NULL,source TEXT NOT NULL,at INTEGER NOT NULL,fact TEXT NOT NULL,phrases TEXT NOT NULL,PRIMARY KEY(task_id,id));
      CREATE TABLE IF NOT EXISTS case_decisions(task_id TEXT NOT NULL,at TEXT NOT NULL,model TEXT NOT NULL,decision TEXT NOT NULL,outcome TEXT NOT NULL,evidence_id TEXT NOT NULL,validation TEXT NOT NULL);`);
  }
  private get db(){return this.control.store.db;}
  private weixin(){
    const wx=this.control.ctx.sources.get('weixin') as {botId?:string;userId?:string}|undefined;
    return wx?.botId&&wx.userId?this.control.profiles.scope(wx.botId,wx.userId):undefined;
  }
  trackRegistration(id:string){
    const existing=this.db.prepare('SELECT state FROM tracked_cases WHERE task_id=? AND owner=?').get(id,this.control.config.owner.id);
    if(existing&&existing.state!=='stopped')return;
    const task=this.control.store.getTask(id),cp=task?.checkpoint as {args?:{scenario?:string;registrationTarget?:{url?:string}};selectedTicket?:string;submitted?:boolean;registrationStatus?:string}|undefined;
    const intake=this.db.prepare("SELECT serial,scope FROM private_intakes WHERE task_id=? AND stage='submitted'").get(id);
    const trace=this.control.trace.lookup('task:'+id);
    const receipt=this.db.prepare("SELECT started_at FROM execution_trace WHERE trace_id=? AND name='submit_free_registration' AND status='success' ORDER BY started_at LIMIT 1").get(trace??'');
    if(!task||task.ownerId!==this.control.config.owner.id||task.state!=='done'||task.kind!=='mobile_task'||cp?.args?.scenario!=='event_registration'||
      cp.args.registrationTarget?.url!=='https://www.volcengine.com/event/force-2612'||cp.selectedTicket!=='探索票'||cp.submitted!==true||
      cp.registrationStatus!=='pending_review'||!receipt||!intake||intake.scope!==this.weixin())throw new Error('当前绑定的微信账号没有这项已提交、待审核的探索票申请');
    const since=Date.parse(String(receipt.started_at));
    const now=new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try{
      this.db.prepare(`INSERT INTO tracked_cases(task_id,kind,owner,scope,serial,since_ms,goal,state,updated_at) VALUES(?,'force_2612_review',?,?,?,?,?,'open',?)
        ON CONFLICT(task_id) DO UPDATE SET state='open',updated_at=excluded.updated_at`).run(id,task.ownerId,intake.scope,intake.serial,since,goal,now);
      this.addEvidence(id,{id:'form_receipt',source:'official_form',fact:'pending',at:since});
      this.db.exec('COMMIT');
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  stop(id:string){
    this.db.prepare("UPDATE tracked_cases SET state='stopped',updated_at=? WHERE task_id=? AND owner=? AND state IN ('open','notifying')").run(new Date().toISOString(),id,this.control.config.owner.id);
  }
  list(){
    return this.db.prepare(`SELECT c.task_id AS taskId,c.goal,c.state,c.outcome,c.source_status AS sourceStatus,c.last_checked AS lastChecked,
      c.review_status AS reviewStatus,c.updated_at AS updatedAt,c.notified_at AS notifiedAt,
      (SELECT fact FROM case_evidence e WHERE e.task_id=c.task_id ORDER BY at DESC LIMIT 1) AS latestFact,
      d.model,d.at AS decisionAt,e.source AS decisionSource,e.fact AS decisionFact,e.at AS evidenceTime
      FROM tracked_cases c LEFT JOIN case_decisions d ON d.rowid=(SELECT MAX(last.rowid) FROM case_decisions last WHERE last.task_id=c.task_id)
      LEFT JOIN case_evidence e ON e.task_id=c.task_id AND e.id=d.evidence_id
      WHERE c.owner=? ORDER BY c.updated_at DESC`).all(this.control.config.owner.id);
  }
  private active(id:string,state:string){
    return !!this.db.prepare('SELECT 1 FROM tracked_cases WHERE task_id=? AND state=?').get(id,state);
  }
  private addEvidence(id:string,e:ReviewEvidence){
    this.db.prepare('INSERT OR IGNORE INTO case_evidence(task_id,id,source,at,fact,phrases) VALUES(?,?,?,?,?,?)').run(id,e.id,e.source,e.at,e.fact,JSON.stringify(e.phrases??[]));
  }
  private async scan(row:CaseRow){
    const trace=this.control.trace.id('task:'+row.task_id),span=this.control.trace.start(trace,'review_sms_check');
    try{
      const messages=await this.read(row.serial,row.since_ms);
      if(!this.active(row.task_id,'open')){this.control.trace.end(span,'cancelled','subscription_stopped');return;}
      for(const e of messages)this.addEvidence(row.task_id,e);
      this.db.prepare("UPDATE tracked_cases SET last_checked=?,source_status='available' WHERE task_id=?").run(new Date().toISOString(),row.task_id);
      this.control.trace.end(span,'success',messages.length?'matching_sms':'no_matching_sms');
    }catch{
      this.db.prepare("UPDATE tracked_cases SET last_checked=?,source_status='unavailable' WHERE task_id=?").run(new Date().toISOString(),row.task_id);
      this.control.trace.end(span,'incomplete','sms_unavailable');
    }
    if(!this.active(row.task_id,'open'))return;
    const stored=this.db.prepare('SELECT id,source,at,fact,phrases FROM case_evidence WHERE task_id=? ORDER BY at,id').all(row.task_id);
    const evidence=stored.map(r=>({...r,phrases:JSON.parse(String(r.phrases))})) as ReviewEvidence[];
    const version=evidence.map(e=>e.id).join(',');
    if(row.reviewed_key===version)return;
    const review=this.control.trace.start(trace,'central_case_review');
    const router=this.control.ctx.router;
    try{
      if(!router?.reviewCase)throw new Error();
      const decision=await router.reviewCase(goal,evidence);
      if(!this.active(row.task_id,'open')){this.control.trace.end(review,'cancelled','subscription_stopped');return;}
      const reason=decisionIssue(decision,evidence),now=new Date().toISOString();
      this.db.exec('BEGIN IMMEDIATE');
      try{
        this.db.prepare('INSERT INTO case_decisions VALUES(?,?,?,?,?,?,?)').run(row.task_id,now,this.control.config.router.model,decision.decision,decision.outcome,
          evidence.some(e=>e.id===decision.evidenceId)?decision.evidenceId:'',reason??'supported');
        const accepted=!reason&&decision.decision==='close';
        this.db.prepare('UPDATE tracked_cases SET state=?,outcome=?,reviewed_key=?,review_status=?,updated_at=? WHERE task_id=?')
          .run(accepted?'notifying':'open',accepted?decision.outcome:'pending',reason?null:version,reason??(accepted?'close_authorized':'keep_open'),now,row.task_id);
        this.db.exec('COMMIT');
      }catch(e){this.db.exec('ROLLBACK');throw e;}
      this.control.trace.end(review,reason?'blocked':'success',reason??decision.decision);
    }catch{
      this.db.prepare("UPDATE tracked_cases SET review_status='model_unavailable' WHERE task_id=? AND state='open'").run(row.task_id);
      this.control.trace.end(review,'incomplete','model_unavailable');
    }
  }
  private async notify(row:CaseRow){
    const channel:ChannelProvider|undefined=this.control.ctx.channels.get('weixin');
    if(!channel||row.scope!==this.weixin()||!this.active(row.task_id,'notifying'))return;
    const text='火山引擎 2026 冬季 FORCE 原动力大会探索票'+(row.outcome==='approved'?'审核已通过。':'审核未通过。')+'结果来自主办方短信。';
    const span=this.control.trace.start(this.control.trace.id('task:'+row.task_id),'review_weixin_notice');
    try{
      const receipt=await channel.send(row.owner,{type:'text',text,taskId:row.task_id,data:{durableDelivery:true,deliveryId:'pa-review-'+row.task_id+'-'+row.outcome}});
      if(receipt?.status!=='accepted'){this.control.trace.end(span,'incomplete','channel_deferred');return;}
      const now=new Date().toISOString();
      this.db.exec('BEGIN IMMEDIATE');
      try{
        const changed=this.db.prepare("UPDATE tracked_cases SET state='closed',notified_at=?,updated_at=? WHERE task_id=? AND state='notifying'").run(now,now,row.task_id);
        if(changed.changes){
          const task=this.control.store.getTask(row.task_id)!;
          this.control.store.updateTask(task.id,{checkpoint:{...task.checkpoint as object,registrationStatus:row.outcome},result:text},true);
          const mid=this.control.store.queueMessage(row.owner,{type:'text',text,taskId:row.task_id});
          this.control.store.markMessage(mid,true);this.control.trace.link('message:'+mid,this.control.trace.id('task:'+row.task_id));
        }
        this.db.exec('COMMIT');
      }catch(e){this.db.exec('ROLLBACK');throw e;}
      this.control.trace.end(span,'success','channel_accepted');
    }catch{this.control.trace.end(span,'incomplete','notice_unconfirmed');}
  }
  tick(){
    this.checking??=this.checkAll().finally(()=>{this.checking=undefined;});
    return this.checking;
  }
  async idle(){await this.checking;}
  private async checkAll(){
      const rows=this.db.prepare("SELECT * FROM tracked_cases WHERE owner=? AND state IN ('open','notifying')").all(this.control.config.owner.id) as CaseRow[];
      for(const row of rows){
        if(row.scope!==this.weixin()){
          this.db.prepare("UPDATE tracked_cases SET source_status='binding_changed' WHERE task_id=?").run(row.task_id);
          continue;
        }
        if(row.state==='open')await this.scan(row);
        const current=this.db.prepare("SELECT * FROM tracked_cases WHERE task_id=? AND state='notifying'").get(row.task_id) as CaseRow|undefined;
        if(current)await this.notify(current);
      }
  }
}
