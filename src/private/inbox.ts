import {createHash} from 'node:crypto';
import {existsSync,readFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import type {ControlService} from '../control/service.ts';
import type {WeixinMessage} from '../plugins/channels/weixin.ts';
import {broker,holdPath,holdPhone,usbSerial,wakeForPrivateFill,type Broker,type PrivateFields} from './broker.ts';

const docs = new Map([['身份证','大陆居民身份证'],['大陆居民身份证','大陆居民身份证'],['定居国外的中国公民护照','定居国外的中国公民护照'],
  ['港澳居民来往内地通行证','港澳居民来往内地通行证'],['台湾居民来往大陆通行证','台湾居民来往大陆通行证'],['外国人永久居留身份证','外国人永久居留身份证']]);
const reserved=/^\s*(?:私密(?:[：:\s｜|]|录入|保存|填写|取消|状态|$)|private\.)/iu;
const extraKeys=new Set(['email','phone','address','birth_date','passport_number','emergency_contact']);
const fillErrors=new Set(['keychain_locked','usb_offline','free_form_not_found','different_identity','document_type','form_incomplete','browser_not_foreground','missing_identity','device_busy']);
function fillError(error:unknown){
  return error instanceof Error&&fillErrors.has(error.message)?error.message:'private_fill_unverified';
}
const prompt='火山引擎 0 元探索票需要实名资料。请直接回复证件上的姓名、证件类型和号码，空格、换行都可以。无需加口令。本次回复由 PA 私密收件处理，资料存入这台 Mac 的钥匙串；模型只看到字段代号。微信会保留自己的聊天记录。收到后我会填入当前官网，提交前再向你确认。';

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
type Entry={task_id:string;serial:string;stage:string;opened:number;};
export class ProfileInbox{
  private control:ControlService;
  private invoke:Broker;
  private device:()=>Promise<string>;
  private wake:(serial:string)=>Promise<void>;
  private busy=new Set<string>();
  private probing=false;
  constructor(control:ControlService,invoke:Broker=broker,device:()=>Promise<string>=usbSerial,wake=wakeForPrivateFill){
    this.control=control;this.invoke=invoke;this.device=device;this.wake=wake;
    control.store.db.exec(`CREATE TABLE IF NOT EXISTS private_intakes(scope TEXT PRIMARY KEY,task_id TEXT NOT NULL, serial TEXT NOT NULL,stage TEXT NOT NULL,opened INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS private_receipts(scope TEXT NOT NULL,message_id TEXT NOT NULL,PRIMARY KEY(scope,message_id));`);
  }
  scope(bot:string,peer:string){return createHash('sha256').update(JSON.stringify([this.control.config.owner.id,bot,peer])).digest('hex');}
  private entry(scope:string){return this.control.store.db.prepare('SELECT * FROM private_intakes WHERE scope=?').get(scope) as Entry|undefined;}
  private eligible(id:string){
    const task=this.control.store.getTask(id),cp=task?.checkpoint as any;
    if(!task||task.ownerId!==this.control.config.owner.id||task.state==='cancelled'||task.state==='done'||task.kind!=='mobile_task'||
       cp?.args?.scenario!=='event_registration'||cp.selectedTicket!=='探索票'||
       !this.control.store.db.prepare("SELECT 1 FROM task_inbox i JOIN events e ON i.event_id=e.id WHERE i.task_id=? AND e.source='weixin' AND e.owner_id=?").get(id,task.ownerId))return false;
    try{const u=new URL(cp.args.registrationTarget.url);return u.origin==='https://www.volcengine.com'&&u.pathname==='/event/force-2612'&&!u.password&&!u.username;}catch{return false;}
  }
  private checkControl(skipTask?:string){
    const mobile=this.control.config.mobile;
    const latch=mobile.controlFile??join(dirname(holdPath(mobile)),'control.json');
    if(existsSync(latch)&&JSON.parse(readFileSync(latch,'utf8')).paused)throw new Error('手机已由用户接管');
    if(this.control.activeWorkerTaskIds().some(t=>t!==skipTask&&this.control.store.getTask(t)?.kind==='mobile_task'))throw new Error('手机有其他任务正在执行');
  }
  async arm(scope:string,id?:string){
    if(!id){
      const rows=this.control.store.db.prepare("SELECT id FROM tasks WHERE owner_id=? AND kind='mobile_task' ORDER BY rowid DESC LIMIT 24").all(this.control.config.owner.id);
      id=rows.map(r=>String(r.id)).find(t=>this.eligible(t));
    }
    if(!id||!this.eligible(id))throw new Error('没有可绑定的微信探索票报名任务');
    this.checkControl(id);
    const serial=await this.device();
    if(await this.invoke('status',scope,serial)!=='ready'||await this.invoke('check',scope,serial)!=='form_ready')throw new Error('私密收件或目标报名表尚未就绪');
    this.checkControl(id);
    holdPhone(this.control.config.mobile,scope,serial);
    this.control.store.db.prepare(`INSERT INTO private_intakes VALUES(?,?,?,'waiting',?) ON CONFLICT(scope) DO UPDATE SET task_id=excluded.task_id,serial=excluded.serial,stage='waiting',opened=excluded.opened`).run(scope,id,serial,Date.now());
    this.checkpoint(id,'private_input');
    const trace=this.control.trace.id('task:'+id);
    this.control.trace.finishWait(trace,'success','private_intake_opened');
    this.control.trace.start(trace,'private_intake','user_wait');
    await this.control.send(this.control.config.owner.id,{type:'text',text:prompt,taskId:id});
  }
  private checkpoint(id:string,waitReason:string,fields?:string[]){
    const task=this.control.store.getTask(id)!;
    const cp=task.checkpoint as Record<string,any>;
    const args=fields?{...cp.args,privateFields:fields}:cp.args;
    this.control.store.updateTask(id,{state:waitReason==='private_fill'?'waiting_event':'waiting_user',waitingFor:waitReason,wakeAt:undefined,result:undefined,checkpoint:{...cp,args,waitReason,humanVerification:false}},true);
  }
  private mark(scope:string,stage:string){this.control.store.db.prepare('UPDATE private_intakes SET stage=? WHERE scope=?').run(stage,scope);}
  private async reply(text:string,row?:Entry){await this.control.send(this.control.config.owner.id,{type:'text',text,taskId:row?.task_id});}
  async intercept(bot:string,peer:string,m:WeixinMessage):Promise<boolean>{
    const scope=this.scope(bot,peer),row=this.entry(scope),parts=m.item_list??[];
    const text=parts.every(p=>p.type===1)?parts.map(p=>p.text_item?.text??'').join('\n').trim():'';
    const messageId=m.message_id??m.seq;
    const receipt=messageId==null?'':String(messageId);
    const db=this.control.store.db;
    if(receipt&&db.prepare('SELECT 1 FROM private_receipts WHERE scope=? AND message_id=?').get(scope,receipt))return true;
    const identityLike=(s:string)=>/(?:^|[^0-9])[0-9]{6}(?:19|20)[0-9]{9}[0-9Xx](?:$|[^0-9])/u.test(s)||!!parseIdentity(s);
    const marked=identityLike(text)||parts.some(it=>[it.text_item?.text,it.ref_msg?.title,it.voice_item?.text,it.file_item?.file_name].some(s=>s&&(reserved.test(s)||identityLike(s))));
    const resumeSaved=row?.stage==='saved'&&/^(?:继续(?:填写)?|重试|已解锁|好了)[。！!]?$/u.test(text);
    const stop=!!row&&['waiting','saving','saved'].includes(row.stage)&&/^(?:先)?(?:暂停(?:一下)?|不填了|取消填写|取消录入)[。！!]?$/u.test(text);
    if(!marked&&!resumeSaved&&!stop&&row?.stage!=='waiting'&&row?.stage!=='saving')return false;
    // Do not add raw content to events, errors, task checkpoints, trace, or outbound messages.
    if(receipt)db.prepare('INSERT OR IGNORE INTO private_receipts VALUES(?,?)').run(scope,receipt);
    if(text==='私密录入'){
      try{await this.arm(scope);}catch{await this.reply('当前还没有核实可填写的探索票表单。请先打开本次报名页。');}
      return true;
    }
    if(stop||text==='私密取消'){this.mark(scope,'cancelled');if(row&&this.eligible(row.task_id))this.checkpoint(row.task_id,'manual_profile');await this.reply('已暂停这次实名填写。',row);return true;}
    if(text==='私密状态'){
      await this.reply(row?.stage==='submitted'?'探索票申请已提交。':row?.stage==='filled'?'实名资料已填入官网，尚未提交报名。':row?.stage==='saved'?'资料已保存，报名表就绪后 PA 会自动继续填写。':'私密字段由本机钥匙串管理。',row);return true;
    }
    if(text.startsWith('私密保存 ')){
      const match=/^私密保存 (private\.([a-z_]{1,32}))\s*[=＝]\s*([^\r\n]{1,300})$/u.exec(text);
      if(!match||!extraKeys.has(match[2])){await this.reply('附加资料使用“私密保存 private.email=内容”等格式，支持 email、phone、address、birth_date、passport_number、emergency_contact。');return true;}
      try{await this.invoke('save',scope,'',{[match[2]]:match[3]});await this.reply('已保存字段 '+match[1]+'。');}catch{await this.reply('本机钥匙串暂时不可用，请稍后重发私密消息。');}
      return true;
    }
    if(row?.stage==='submitted'){await this.reply('这次探索票报名申请已经提交。',row);return true;}
    if(!row||!this.eligible(row.task_id)){await this.reply('这条消息已隔离。目前没有等待实名资料的报名任务。');return true;}
    if(Date.now()-row.opened>24*60*60*1000){await this.reply('上一次实名填写授权已过期。这条回复已隔离，可以重新发起报名。',row);return true;}
    if(row.stage==='filled'){await this.reply('本次实名资料已填入官网，尚未提交报名。',row);return true;}
    const retry=text==='私密填写'||resumeSaved;
    const fields=retry?undefined:parseIdentity(text);
    if(!retry&&(!['waiting','saving'].includes(row.stage)||!fields)){
      await this.reply('我还没辨认出姓名和证件号码。你可以直接发在一起，空格或换行都行。',row);return true;
    }
    await this.complete(scope,row,fields);
    return true;
  }
  // Explicitly user-supplied copy from a local private input. Never manufacture a WeChat event.
  async acceptOwnerCopy(scope:string,taskId:string,text:string) {
    const row=this.entry(scope),fields=parseIdentity(text);
    if(!row||row.task_id!==taskId||!this.eligible(taskId)||!['waiting','saving'].includes(row.stage)||!fields||
       Date.now()-row.opened>86400000)throw new Error('当前私密请求或资料不可匹配');
    const trace=this.control.trace.id('task:'+taskId);
    this.control.trace.end(this.control.trace.start(trace,'private_receive'),'success','owner_supplied_copy');
    await this.complete(scope,row,fields);
    return this.entry(scope)?.stage;
  }
  async retrySaved(scope:string,taskId:string){
    const row=this.entry(scope);
    if(!row||row.task_id!==taskId||row.stage!=='saved'||!this.eligible(taskId)||Date.now()-row.opened>86400000)
      throw new Error('没有可继续的私密填表任务');
    await this.complete(scope,row);
    return this.entry(scope)?.stage;
  }
  // Poll only the already-authorized form, without bringing another app to the foreground.
  async resumeReady(){
    const wx=this.control.ctx.sources.get('weixin') as {botId?:string;userId?:string}|undefined;
    if(this.probing||!wx?.botId||!wx.userId)return;
    const scope=this.scope(wx.botId,wx.userId),row=this.entry(scope);
    if(!row||row.stage!=='saved'||this.busy.has(scope)||Date.now()-row.opened>86400000||
      this.control.store.getTask(row.task_id)?.waitingFor!=='private_fill'||!this.eligible(row.task_id))return;
    try{this.checkControl();}catch{return;}
    this.probing=true;
    const trace=this.control.trace.id('task:'+row.task_id),span=this.control.trace.start(trace,'private_form_ready','retry');
    try{
      if(await this.invoke('check',scope,row.serial)!=='form_ready')throw new Error('form_incomplete');
      this.control.trace.end(span);
      const current=this.entry(scope);
      if(current?.opened===row.opened&&current.task_id===row.task_id&&current.stage==='saved'
        &&this.eligible(row.task_id)&&this.control.store.getTask(row.task_id)?.waitingFor==='private_fill'){
        await this.complete(scope,row,undefined,true);
      }
    }catch(error){this.control.trace.end(span,'incomplete',fillError(error));}
    finally{this.probing=false;}
  }
  private async complete(scope:string,row:Entry,fields?:PrivateFields,background=false){
    if(this.busy.has(scope))return;
    this.busy.add(scope);
    try{await this.saveAndFill(scope,row,fields,background);}
    finally{this.busy.delete(scope);}
  }
  private async saveAndFill(scope:string,row:Entry,fields:PrivateFields|undefined,background:boolean){
    if(fields){
      const trace=this.control.trace.id('task:'+row.task_id),span=this.control.trace.start(trace,'private_save');
      try{
        this.mark(scope,'saving');await this.invoke('save',scope,row.serial,fields);
        if(this.entry(scope)?.stage!=='saving'){this.control.trace.end(span,'cancelled','intake_changed');return;}
        this.mark(scope,'saved');
        this.control.trace.end(span);this.control.trace.finishWait(trace,'success','private_reply_received');
        this.checkpoint(row.task_id,'private_fill',Object.keys(fields).map(k=>'private.'+k));
      }
      catch{this.control.trace.end(span,'error','private_store_failed');this.mark(scope,'waiting');await this.reply('本机钥匙串未确认保存，请稍后重新发送私密回复。',row);return true;}
    }else if(!['saved','waiting'].includes(row.stage)){
      await this.reply('这次实名填写已暂停。',row);return true;
    }
    const trace=this.control.trace.id('task:'+row.task_id);
    let span=this.control.trace.start(trace,'private_fill',fields?'execution':'retry');
    try{
      this.checkControl();
      holdPhone(this.control.config.mobile,scope,row.serial);
      let result:string;
      try{result=await this.invoke('fill',scope,row.serial);}
      catch(error){
        if(background||!(error instanceof Error)||error.message!=='browser_not_foreground')throw error;
        this.control.trace.end(span,'incomplete','browser_not_foreground');
        span=this.control.trace.start(trace,'wake_for_private_fill','retry');
        this.checkControl();
        await this.wake(row.serial);
        this.control.trace.end(span);
        span=this.control.trace.start(trace,'private_fill','retry');
        this.checkControl();
        result=await this.invoke('fill',scope,row.serial);
      }
      if(result!=='filled')throw new Error('unverified');
      if(this.entry(scope)?.stage==='cancelled'){this.control.trace.end(span,'cancelled','intake_cancelled');return;}
      this.mark(scope,'filled');this.checkpoint(row.task_id,'private_review',['private.name','private.document_type','private.document_number']);
      this.control.trace.end(span);this.control.trace.start(trace,'registration_review','user_wait');
    }catch(error){
      const code=fillError(error);
      this.control.trace.end(span,'incomplete',code);
      if(!background)await this.reply(code==='browser_not_foreground'?'资料已保存。Redmi 解锁并回到探索票表单后，我会自动继续。':'资料已保存，暂未核实填写结果。我会检查 Redmi 上的探索票表单，恢复后自动继续。',row);
      return true;
    }
    await this.reply('已在 Redmi 的火山引擎官网填入并核对探索票实名字段。票价 0 元，报名尚未提交。',row);
    return true;
  }
}
