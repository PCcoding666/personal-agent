import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {existsSync,readFileSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {quietFor,type ControlService} from '../control/service.ts';
import type {AppConfig} from '../core/config.ts';
import type {MobilePrivateContext} from '../mobile/runtime.ts';
import type {WeixinMessage} from '../plugins/channels/weixin.ts';
import {broker,holdPath,holdPhone,readPhoneHold,releasePhone,releaseGenericPhone,usbSerial,type Broker,type PrivateFields} from './broker.ts';

const docs = new Map([['身份证','大陆居民身份证'],['大陆居民身份证','大陆居民身份证'],['定居国外的中国公民护照','定居国外的中国公民护照'],
  ['港澳居民来往内地通行证','港澳居民来往内地通行证'],['台湾居民来往大陆通行证','台湾居民来往大陆通行证'],['外国人永久居留身份证','外国人永久居留身份证']]);
const reserved=/^\s*(?:私密(?:[：:\s｜|]|录入|保存|填写|取消|状态|$)|private\.)/iu;
export const privateInputNotice='个人资料、密码和验证码请在 Mac 的 PA 私密填写窗口中录入。';
const fillErrors=new Set(['private_store_unavailable','usb_offline','free_form_not_found','different_identity','document_type','form_incomplete','browser_not_foreground','missing_identity','device_busy']);
function fillError(error:unknown){
  return error instanceof Error&&fillErrors.has(error.message)?error.message:'private_fill_unverified';
}

export function parseIdentity(text:string):PrivateFields|undefined {
  if(text.length>2200)return;
  // Drop a copied column header before interpreting user-entered values.
  const lines=text.replace(/\\(?=\r?\n|$)/gu,'').split(/\r?\n/u).map(s=>s.trim())
    .filter(s=>s&&!/^姓名[\s|｜,，]+证件类型[\s|｜,，]+证件号码$/u.test(s));
  const record=lines.join(' ').normalize('NFKC').trim().replace(/^私密[\s:|]+/u,'')
    .replace(/(?:真实姓名|姓名|证件类型|证件号码|身份证号码|身份证号)\s*[:=]\s*/gu,' ');
  const numberMatch=record.match(/(?:[\s|,，;；:]+)([A-Za-z0-9()-]{5,35})\s*$/u);
  if(!numberMatch||numberMatch.index===undefined)return;
  const number=numberMatch[1].toUpperCase();
  const prefix=record.slice(0,numberMatch.index).trim().replace(/[|,，;；:]+$/u,'').trim();
  const kind=[...docs.keys()].sort((a,b)=>b.length-a.length).find(k=>prefix.endsWith(k));
  const type=kind?docs.get(kind):/^(?:\d{17}[0-9X]|\d{15})$/.test(number)?'大陆居民身份证':undefined;
  const name=(kind?prefix.slice(0,-kind.length):prefix).replace(/[\s|,，;；:]+$/u,'').trim();
  if(!type||!/^([\p{L}\p{M}·'. -]){1,80}$/u.test(name))return;
  if(type==='大陆居民身份证'&&!/^(?:\d{17}[0-9X]|\d{15})$/.test(number))return;
  return {name,document_type:type,document_number:number};
}

export function looksLikePrivateIdentity(text:string){
  return /(?:^|[^0-9])[0-9]{6}(?:19|20)[0-9]{9}[0-9Xx](?:$|[^0-9])/u.test(text)||
    /(?:身份证(?:号码|号)|证件号码|护照号)\s*[:：=＝]\s*[A-Za-z0-9()\-]{5,35}(?:$|[\s，。])/u.test(text)||
    /(?:验证码|(?:登录|账户|账号)?密码|银行卡号|手机号|联系电话|收货地址|详细地址|门牌号|联系人|邮箱|电子邮件|登录账号)\s*[:：=＝]\s*\S/u.test(text)||
    /^\s*(?:私密保存\s+)?private\.[a-z_]{1,40}\s*[=＝]\s*\S/iu.test(text)||!!parseIdentity(text);
}

const intakeLifetime = 24 * 60 * 60 * 1000;
const identityFields = ['private.name','private.document_type','private.document_number'];
type Stage = 'prompting'|'saved'|'filled'|'cancelled'|'submitted'|'waiting'|'saving';
type Entry = {scope:string;task_id:string;serial:string;stage:Stage;opened:number};

function profileScope(owner:string,bot:string,peer:string){
  return createHash('sha256').update(JSON.stringify([owner,bot,peer])).digest('hex');
}

export function createStandaloneMobilePrivateContext(config:Pick<AppConfig,'owner'|'dbPath'|'weixin'>):MobilePrivateContext{
  let owner=profileScope(config.owner.id,'local','owner');
  if(config.weixin.enabled!==false&&config.dbPath!==':memory:'){
    let db:DatabaseSync|undefined;
    try{
      db=new DatabaseSync(resolve(config.dbPath),{readOnly:true});
      const mapped=db.prepare('SELECT scope FROM private_owner_scopes WHERE owner_id=?').get(config.owner.id)?.scope;
      if(typeof mapped==='string'&&/^[0-9a-f]{64}$/.test(mapped))owner=mapped;
    }catch{/* A standalone invocation can use its owner-local store before PA setup. */}
    finally{db?.close();}
  }
  return {owner,taskId:'task_cli'+randomUUID().replaceAll('-','')};
}

export class ProfileInbox {
  private control:ControlService;
  private invoke:Broker;
  private device:()=>Promise<string>;
  private jobs = new Map<string,Promise<void>>();
  private transfers = new Map<string,{taskId:string;abort:AbortController}>();
  private reconciliation?:Promise<boolean>;
  private polling?:Promise<void>;

  constructor(
    control:ControlService,
    invoke:Broker=broker,
    device:()=>Promise<string>=usbSerial,
  ){
    this.control=control;
    this.invoke=invoke;
    this.device=device;
    control.store.db.exec(`CREATE TABLE IF NOT EXISTS private_intakes(scope TEXT PRIMARY KEY,task_id TEXT NOT NULL, serial TEXT NOT NULL,stage TEXT NOT NULL,opened INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS private_receipts(scope TEXT NOT NULL,message_id TEXT NOT NULL,PRIMARY KEY(scope,message_id));
      CREATE TABLE IF NOT EXISTS private_hold_recoveries(hold_key TEXT NOT NULL,task_id TEXT NOT NULL,PRIMARY KEY(hold_key,task_id));
      CREATE TABLE IF NOT EXISTS private_owner_scopes(owner_id TEXT PRIMARY KEY,scope TEXT NOT NULL);`);
    this.scopeForOwner();
  }

  scope(bot:string,peer:string){
    return profileScope(this.control.config.owner.id,bot,peer);
  }

  scopeForOwner(){
    const paired=this.control.ctx.sources.get('weixin') as {botId?:string;userId?:string}|undefined;
    const scope=paired?.botId&&paired.userId?this.scope(paired.botId,paired.userId):this.scope('local','owner');
    this.control.store.db.prepare(`INSERT INTO private_owner_scopes VALUES(?,?)
      ON CONFLICT(owner_id) DO UPDATE SET scope=excluded.scope WHERE scope<>excluded.scope`).run(this.control.config.owner.id,scope);
    return scope;
  }

  private entry(scope:string){
    return this.control.store.db.prepare('SELECT * FROM private_intakes WHERE scope=?').get(scope) as Entry|undefined;
  }

  private eligible(id:string){
    const task=this.control.store.getTask(id),cp=task?.checkpoint as any;
    if(!task||task.ownerId!==this.control.config.owner.id||['cancelled','done','failed'].includes(task.state)||task.kind!=='mobile_task'||
       cp?.args?.scenario!=='event_registration'||cp.selectedTicket!=='探索票'||
       !this.control.store.db.prepare(`SELECT 1 FROM task_inbox i JOIN events e ON i.event_id=e.id
         WHERE i.task_id=? AND (e.source='weixin' OR e.source LIKE 'lab:%') AND e.owner_id=?
         AND json_extract(e.body,'$.senderId')=?`)
         .get(id,task.ownerId,task.ownerId))return false;
    try{
      const url=new URL(cp.args.registrationTarget.url);
      return url.origin==='https://www.volcengine.com'&&url.pathname==='/event/force-2612'&&!url.username&&!url.password;
    }catch{return false;}
  }

  private manualControlFile(){
    const mobile=this.control.config.mobile;
    return resolve(mobile.controlFile??join(dirname(holdPath(mobile)),'control.json'));
  }

  private checkControl(skipTask?:string){
    const latch=this.manualControlFile();
    if(existsSync(latch)&&JSON.parse(readFileSync(latch,'utf8')).paused)throw new Error('手机已由用户接管');
    if(this.control.activeWorkerTaskIds().some(id=>id!==skipTask&&this.control.store.getTask(id)?.kind==='mobile_task'))
      throw new Error('手机有其他任务正在执行');
  }

  private checkpoint(id:string,waitReason:string,fields?:string[]){
    const task=this.control.store.getTask(id);
    if(!task||['cancelled','done','failed'].includes(task.state))return;
    const cp=task.checkpoint as Record<string,any>;
    const args=fields?{...cp.args,privateFields:fields}:cp.args;
    this.control.store.updateTask(id,{state:waitReason==='private_fill'?'waiting_event':'waiting_user',
      waitingFor:waitReason,wakeAt:undefined,result:undefined,
      checkpoint:{...cp,args,waitReason,holdMobileQueue:false,humanVerification:false}},true);
  }

  private advance(row:Entry,stage:Stage){
    return this.control.store.db.prepare(`UPDATE private_intakes SET stage=?
      WHERE scope=? AND task_id=? AND serial=? AND opened=? AND stage=?`)
      .run(stage,row.scope,row.task_id,row.serial,row.opened,row.stage).changes===1;
  }

  private async reply(text:string,taskId?:string){
    const task=taskId?this.control.store.getTask(taskId):undefined;
    await this.control.send(this.control.config.owner.id,{type:'text',text,taskId,data:task?quietFor(task):undefined});
  }

  private start(row:Entry,operation:()=>Promise<void>){
    if(this.jobs.has(row.scope))return this.jobs.get(row.scope)!;
    const job=Promise.resolve().then(operation).finally(()=>{this.jobs.delete(row.scope);});
    this.jobs.set(row.scope,job);
    return job;
  }

  async arm(scope:string,id?:string){
    if(!id){
      const rows=this.control.store.db.prepare("SELECT id FROM tasks WHERE owner_id=? AND kind='mobile_task' ORDER BY rowid DESC LIMIT 24").all(this.control.config.owner.id);
      id=rows.map(row=>String(row.id)).find(taskId=>this.eligible(taskId));
    }
    if(!id||!this.eligible(id))throw new Error('没有可绑定的探索票报名任务');
    const existing=this.entry(scope);
    if(existing?.task_id===id&&(this.jobs.has(scope)||existing.stage==='filled'))return;
    if(this.jobs.has(scope))throw new Error('本机有另一项私密资料操作');
    this.checkControl(id);
    const serial=await this.device();
    if(await this.invoke('check',scope,serial)!=='form_ready')throw new Error('目标报名表尚未就绪');
    if(!this.eligible(id))throw new Error('报名任务已结束');
    this.checkControl(id);
    if(this.jobs.has(scope))return;
    const prior=this.entry(scope);
    holdPhone(this.control.config.mobile,scope,serial,id,prior?.task_id===id&&prior.serial===serial);
    const row:Entry={scope,task_id:id,serial,stage:'prompting',opened:Date.now()};
    this.control.store.db.prepare(`INSERT INTO private_intakes VALUES(?,?,?,?,?) ON CONFLICT(scope) DO UPDATE SET
      task_id=excluded.task_id,serial=excluded.serial,stage=excluded.stage,opened=excluded.opened`)
      .run(scope,id,serial,row.stage,row.opened);
    this.checkpoint(id,'private_input');
    const trace=this.control.trace.id('task:'+id);
    this.control.trace.finishWait(trace,'success','private_intake_opened');
    this.control.trace.start(trace,'private_intake','user_wait');
    void this.start(row,()=>this.prepare(row)).then(()=>this.reconcile()).catch(()=>{});
  }

  private cancel(row:Entry){
    if(!this.advance(row,'cancelled'))return false;
    const transfer=this.transfers.get(row.scope);
    if(transfer?.taskId===row.task_id)transfer.abort.abort();
    if(this.eligible(row.task_id))this.checkpoint(row.task_id,'manual_profile');
    this.control.trace.finishWait(this.control.trace.id('task:'+row.task_id),'cancelled','private_intake_closed');
    return true;
  }

  async taskCancelled(taskId:string){
    const rows=this.control.store.db.prepare("SELECT * FROM private_intakes WHERE task_id=? AND stage NOT IN ('cancelled','submitted')")
      .all(taskId) as Entry[];
    for(const row of rows)this.cancel(row);
    await this.reconcile();
  }

  private async transfer(op:'prompt'|'fill',row:Entry){
    const abort=new AbortController();
    this.transfers.set(row.scope,{taskId:row.task_id,abort});
    try{return await this.invoke(op,row.scope,op==='fill'?row.serial:'',{signal:abort.signal});}
    finally{this.transfers.delete(row.scope);}
  }

  private saveForFill(row:Entry){
    if(!this.eligible(row.task_id)||!this.advance(row,'saved'))return;
    this.control.trace.finishWait(this.control.trace.id('task:'+row.task_id),'success','private_profile_ready');
    this.checkpoint(row.task_id,'private_fill',identityFields);
    return {...row,stage:'saved'} as const;
  }

  private async prepare(row:Entry){
    let ready:Entry|undefined;
    try{
      this.checkControl(row.task_id);
      const status=await this.invoke('identity',row.scope,'');
      if(!this.eligible(row.task_id)||this.entry(row.scope)?.stage!=='prompting')return;
      this.checkControl(row.task_id);
      if(status==='identity_ready'){
        ready=this.saveForFill(row);
      }else if(status==='missing_identity'){
        // Reply delivery must not delay the local native window.
        void this.reply('请在这台 Mac 的 PA 私密资料窗口录入实名资料。提交报名仍需你确认。',row.task_id).catch(()=>{});
        const result=await this.transfer('prompt',row);
        if(result==='saved')ready=this.saveForFill(row);
        else if(result==='cancelled'&&this.cancel(row))await this.reply('已取消这次实名填写。',row.task_id);
      }else throw new Error('private_profile_unavailable');
    }catch(error){
      if(error instanceof Error&&error.message==='private_input_busy')return;
      if(this.cancel(row))await this.reply('本机私密资料窗口或存储暂时不可用。请从当前报名任务重新发起。',row.task_id);
    }
    if(ready)await this.fill(ready,false);
  }

  private async fill(row:Entry,background:boolean){
    const trace=this.control.trace.id('task:'+row.task_id);
    const span=this.control.trace.start(trace,'private_fill',background?'retry':'execution');
    try{
      this.checkControl(row.task_id);
      if(!this.eligible(row.task_id)||this.entry(row.scope)?.stage!=='saved'){
        this.control.trace.end(span,'cancelled','intake_changed');return;
      }
      if(await this.invoke('check',row.scope,row.serial)!=='form_ready')throw new Error('form_incomplete');
      this.checkControl(row.task_id);
      const current=this.entry(row.scope);
      if(!this.eligible(row.task_id)||current?.stage!=='saved'||current.task_id!==row.task_id||current.opened!==row.opened){
        this.control.trace.end(span,'cancelled','intake_changed');return;
      }
      holdPhone(this.control.config.mobile,row.scope,row.serial,row.task_id,true);
      if(await this.transfer('fill',row)!=='filled')throw new Error('private_fill_unverified');
      if(!this.eligible(row.task_id)||!this.advance(row,'filled')){
        this.control.trace.end(span,'cancelled','intake_changed');return;
      }
      this.checkpoint(row.task_id,'private_review',identityFields);
      this.control.trace.end(span);
      this.control.trace.start(trace,'registration_review','user_wait');
    }catch(error){
      const cancelled=this.entry(row.scope)?.stage==='cancelled'||!this.eligible(row.task_id);
      this.control.trace.end(span,cancelled?'cancelled':'incomplete',cancelled?'intake_cancelled':fillError(error));
      if(!cancelled&&!background)await this.reply('资料已保存。Redmi 回到目标探索票表单后，PA 会继续核对填写。',row.task_id);
      return;
    }
    await this.reply('已在 Redmi 官网填入并核对探索票实名字段。票价 0 元，请在手机上核对并提交。报名页不再显示或保留实名资料后，PA 会自动恢复其他手机任务。',row.task_id);
  }

  private async recoverPrompt(row:Entry){
    try{
      const status=await this.invoke('identity',row.scope,'');
      if(status==='identity_ready')this.saveForFill(row);
      if(status==='missing_identity')this.cancel(row);
    }catch{
      // A native window or the private store can still be in use.
    }
  }

  reconcile(){
    this.reconciliation??=this.reconcileHold().finally(()=>{this.reconciliation=undefined;});
    return this.reconciliation;
  }

  private async claimWakeRecovery(hold:NonNullable<ReturnType<typeof readPhoneHold>>){
    const queued=this.control.store.activeTasks(this.control.config.owner.id).filter(task=>
      task.kind==='mobile_task'&&task.state==='queued'&&task.waitingFor==='mobile_paused');
    if(!queued.length)return;
    const key=createHash('sha256').update(JSON.stringify([hold.scope,hold.serial,hold.taskId,hold.nonce])).digest('hex');
    const db=this.control.store.db;
    const possible=queued.find(task=>!db.prepare('SELECT 1 FROM private_hold_recoveries WHERE hold_key=? AND task_id=?').get(key,task.id));
    if(!possible)return;
    try{
      this.checkControl();
      const configured=this.control.config.mobile.device;
      if((configured&&!/^https?:\/\//.test(configured)&&configured!==hold.serial)||await this.device()!==hold.serial)return;
      this.checkControl();
      const current=this.control.store.getTask(possible.id);
      if(current?.state!=='queued'||current.waitingFor!=='mobile_paused')return;
      if(db.prepare('INSERT OR IGNORE INTO private_hold_recoveries VALUES(?,?)').run(key,possible.id).changes===1){
        return this.manualControlFile();
      }
    }catch{/* A read-only safety check can still be attempted. */}
  }

  private async reconcileHold(){
    try{
      const mobile=this.control.config.mobile;
      const hold=readPhoneHold(mobile);
      if(!hold)return true;
      if(hold.kind==='generic_mobile'){
        if(this.control.activeWorkerTaskIds().includes(hold.taskId))return false;
        return await releaseGenericPhone(mobile,this.invoke,hold,{owner:this.scopeForOwner(),
          controlFile:this.manualControlFile(),connectedUSB:this.device});
      }
      if(this.jobs.has(hold.scope))return false;
      let row=this.entry(hold.scope);
      const matches=(entry:Entry|undefined):entry is Entry=>!!entry&&entry.serial===hold.serial&&
        (hold.taskId===undefined||hold.taskId===entry.task_id);
      if(hold.scope!==this.scopeForOwner()&&
        (!matches(row)||this.control.store.getTask(row.task_id)?.ownerId!==this.control.config.owner.id))return false;
      if(matches(row)){
        const task=this.control.store.getTask(row.task_id);
        if(task?.state==='done'&&(task.checkpoint as {submitted?:boolean}|undefined)?.submitted===true){
          this.advance(row,'submitted');
        }else if(['waiting','saving'].includes(row.stage)||(['prompting','saved'].includes(row.stage)&&
          (!task||['done','cancelled','failed'].includes(task.state)||Date.now()-row.opened>intakeLifetime))){
          this.cancel(row);
        }else if(row.stage==='prompting'){
          await this.recoverPrompt(row);
        }
        row=this.entry(hold.scope);
      }
      const canRelease=()=>{
        if(this.jobs.has(hold.scope))return false;
        const current=this.entry(hold.scope);
        return !matches(current)||!['prompting','waiting','saving'].includes(current.stage);
      };
      const task=matches(row)?this.control.store.getTask(row.task_id):undefined;
      const terminal=!matches(row)||['cancelled','submitted'].includes(row.stage)||
        (row.stage==='filled'&&(!task||['done','cancelled','failed'].includes(task.state)));
      const recovery=terminal&&canRelease()?await this.claimWakeRecovery(hold):undefined;
      const released=await releasePhone(mobile,this.invoke,current=>current.scope===hold.scope&&
        current.serial===hold.serial&&current.taskId===hold.taskId&&current.nonce===hold.nonce&&canRelease(),recovery);
      if(released&&matches(row))this.dropOldQueueHold(row);
      return released;
    }catch{return false;}
  }

  private dropOldQueueHold(row:Entry){
    const task=this.control.store.getTask(row.task_id),cp=task?.checkpoint as Record<string,unknown>|undefined;
    if(cp?.holdMobileQueue===true&&['private_input','private_fill','private_review','manual_profile'].includes(String(cp.waitReason))){
      this.control.store.updateTask(row.task_id,{checkpoint:{...cp,holdMobileQueue:false}},true);
    }
  }

  async resumeReady(){
    this.polling??=this.poll().finally(()=>{this.polling=undefined;});
    await this.polling;
  }

  private async poll(){
    const rows=this.control.store.db.prepare("SELECT * FROM private_intakes WHERE stage='saved' ORDER BY opened").all() as Entry[];
    for(const row of rows){
      if(this.jobs.has(row.scope)||Date.now()-row.opened>intakeLifetime||!this.eligible(row.task_id)||
        this.control.store.getTask(row.task_id)?.waitingFor!=='private_fill')continue;
      try{this.checkControl(row.task_id);}catch{break;}
      await this.start(row,()=>this.fill(row,true)).catch(()=>{});
    }
    await this.reconcile();
  }

  async retrySaved(scope:string,taskId:string){
    const row=this.entry(scope);
    if(!row||row.task_id!==taskId||row.stage!=='saved'||!this.eligible(taskId)||Date.now()-row.opened>intakeLifetime)
      throw new Error('没有可继续的私密填表任务');
    this.checkControl(taskId);
    await this.start(row,()=>this.fill(row,false));
    await this.reconcile();
    return this.entry(scope)?.stage;
  }

  async intercept(bot:string,peer:string,m:WeixinMessage):Promise<boolean>{
    const scope=this.scope(bot,peer),row=this.entry(scope),parts=m.item_list??[];
    const text=parts.every(part=>part.type===1)?parts.map(part=>part.text_item?.text??'').join('\n').trim():'';
    const id=m.message_id??m.seq;
    const receipt=id==null?'':String(id);
    const db=this.control.store.db;
    if(receipt&&db.prepare('SELECT 1 FROM private_receipts WHERE scope=? AND message_id=?').get(scope,receipt))return true;
    const marked=looksLikePrivateIdentity(text)||parts.some(part=>
      [part.text_item?.text,part.ref_msg?.title,part.voice_item?.text,part.file_item?.file_name].some(value=>value&&(reserved.test(value)||looksLikePrivateIdentity(value))));
    const retry=row?.stage==='saved'&&/^(?:继续(?:填写)?|重试|已解锁|好了)[。！!]?$/u.test(text);
    const stop=!!row&&['prompting','saved','waiting','saving'].includes(row.stage)&&
      /^(?:先)?(?:暂停(?:一下)?|不填了|取消填写|取消录入)[。！!]?$/u.test(text);
    if(!marked&&!retry&&!stop)return false;
    if(receipt)db.prepare('INSERT OR IGNORE INTO private_receipts VALUES(?,?)').run(scope,receipt);
    if(text==='私密录入'){
      try{await this.arm(scope);}catch{await this.reply('当前还没有核实可填写的探索票表单。请先打开本次报名页。');}
    }else if(stop||text==='私密取消'){
      if(row&&['prompting','saved','waiting','saving'].includes(row.stage))this.cancel(row);
      await this.reconcile();
      await this.reply('已停止自动实名填写。',row?.task_id);
    }else if(text==='私密状态'){
      await this.reply(row?.stage==='submitted'?'探索票申请已提交。':
        row?.stage==='filled'?'实名字段已填，申请等待确认。':
        row?.stage==='saved'?'资料已保存在本机私密存储。目标报名表就绪后会继续。':'实名资料通过 PA 本机私密窗口处理。',row?.task_id);
    }else if(row&&(retry||text==='私密填写')&&row.stage==='saved'){
      try{await this.retrySaved(scope,row.task_id);}catch{await this.reply('当前无法继续实名填写，请查看 PA 工作台。',row.task_id);}
    }else{
      await this.reply(privateInputNotice,row?.task_id);
    }
    return true;
  }
}
