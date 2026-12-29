import { canRestoreMobile, hasManualChannelChoice, isMultiAppMobileQuery, resolveRetryMobileTarget } from './lab-retry.ts';
import { detectRealtimeMobileIntent, isTaskDegradation } from '../router/live-intent.ts';
import { personalRequest, importWeixin } from './lab-personal.ts';
import { initHome, markSeen, results } from './lab-home.ts';
import { polishTranscript } from './lab-voice-polish.ts';
import { containsSensitivePreference } from '../core/preferences.ts';
import { readFileSync, readdirSync, existsSync, mkdirSync, writeFileSync, renameSync, realpathSync, statSync, lstatSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, join, dirname, sep, basename, extname } from 'node:path';
import { randomUUID, randomBytes } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { App } from '../app.ts';
import type { OutboundMessage } from '../core/plugin.ts';
import { NEARBY_SELECTION_TTL_MS } from '../control/nearby-selection.ts';
import { usesMobileNow } from '../control/service.ts';
import { activeAdbTarget, usesPortalVirtualDisplay } from '../mobile/transport.ts';
import { nearbyDecision, validNearbyCard } from '../mobile/nearby.ts';
import { looksLikePrivateIdentity, privateInputNotice } from '../private/inbox.ts';
import { holdPath } from '../private/broker.ts';
import { PRIVATE_MOBILE_EVIDENCE, PRIVATE_MOBILE_FILLED, PRIVATE_MOBILE_WAIT } from '../mobile/runtime.ts';
import { parseJsonlRows, readArtifactJson, readArtifactText } from '../mobile/artifacts.ts';
import { labEndState, labStatus, labTaskOrigin, labTaskWait, latestRunnerProgress, safeLabText } from './lab-status.ts';
import { selectRunEvidence } from './mobile-evidence.ts';
import { FOLLOW_UP_LIMIT, followUpDecision, followUpOptions, followUpText, type FollowUpOption, type FollowUpTask } from '../control/follow-ups.ts';
import type { Guest, Principal } from '../control/access.ts';
import { isRequestId, newRequestId } from '../control/trace.ts';
import { LlmRouter, hasContinuationCue } from '../router/router.ts';
import { buildFastReadOnlyPayload, resolveFastMobileApp, resolveFastPublicLookup } from './live.ts';

const exec=promisify(execFile);
const HTML=readFileSync(new URL('./lab.html',import.meta.url),'utf8');
const assets = new Map([
  ['home.js','lab-home.js'], ['cards.css','lab-cards.css'],
  ['personal.js','lab-personal.js'], ['personal.css','lab-personal.css'], ['shared.css','lab-shared.css'],
  ['workspace.js', 'lab-workspace.js'], ['conversation.js', 'lab-conversation.js'],
  ['detail.js', 'lab-detail.js'], ['workspace.css', 'lab-workspace.css'],
  ['sessions.js', 'lab-sessions.js'], ['boot.js', 'lab-boot.js'], ['voice.js', 'lab-voice.js'],
].map(([path, file]) => [`/lab/${path}`, {
  type: file.endsWith('.css') ? 'text/css' : 'text/javascript',
  content: readFileSync(new URL(file, import.meta.url), 'utf8'),
}]));
const NEW_TITLE='新对话';
const RUN=/^\d{4}-\d{2}-\d{2}T[\dTZ.-]+-[a-f0-9]{8}$/;
const FRAME=/^(?:final|\d{3}-[a-z-]+)\.png$/;
const protectedText=safeLabText;
type Screen={bytes:Buffer;at:string;source:'device'|'worker'};
class Denied extends Error {status:number;constructor(message:string,status=403){super(message);this.status=status;}}
const CHAT_WINDOW_MS=10*60_000,CHAT_LIMIT=30,SESSION_LIMIT=100;
const WORKER_MODEL_ID_RE=/^[A-Za-z][A-Za-z0-9._:-]{1,79}$/;
const WORKER_MODEL_ALIASES:Record<string,string>={
  'deepseek-v4.1-1214':'deepseek-v4.1-flash-1214',
};
const CURATED_WORKER_MODELS=['qwen4-max','kimi-k3.1-pro','deepseek-v4.1-flash-1214'] as const;
const MAX_UPLOAD_BYTES=15*1024*1024;
const MAX_ATTACHMENTS_PER_CHAT=6;
const UPLOAD_ID_RE=/^att_[a-f0-9]{16}$/;
const TEXT_UPLOAD_EXT_RE=/^\.(?:txt|md|markdown|json|jsonl|csv|tsv|ya?ml|xml|log|py|ts|tsx|js|jsx|mjs|cjs|html|css|sql|sh|toml|ini|conf)$/i;

function detectVerifiedImageMime(buf:Buffer):string|undefined {
  if(buf.length>=8 && buf.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'image/png';
  if(buf.length>=3 && buf[0]===0xff && buf[1]===0xd8 && buf[2]===0xff) return 'image/jpeg';
  if(buf.length>=12 && buf.subarray(0,4).toString('ascii')==='RIFF' && buf.subarray(8,12).toString('ascii')==='WEBP') return 'image/webp';
  if(buf.length>=6 && (buf.subarray(0,6).toString('ascii')==='GIF87a' || buf.subarray(0,6).toString('ascii')==='GIF89a')) return 'image/gif';
  return undefined;
}
function sanitizeUploadName(raw:string):string {
  const base=basename(String(raw||'').replace(/\\/g,'/')).replace(/[\x00-\x1f\x7f]/g,'').trim();
  if(!base||base==='.'||base==='..')return 'upload.bin';
  return base.length>120?base.slice(0,100)+extname(base).slice(0,20):base;
}
const MAX_AUDIO_BYTES=1_800_000;
const AUDIO_MIME_MAP:Record<string,string>={
  'audio/webm':'audio/webm','audio/ogg':'audio/ogg','audio/opus':'audio/opus',
  'audio/wav':'audio/wav','audio/wave':'audio/wav','audio/x-wav':'audio/wav',
  'audio/mpeg':'audio/mpeg','audio/mp3':'audio/mpeg','audio/aac':'audio/aac',
  'audio/flac':'audio/flac','audio/mp4':'audio/mp4','audio/m4a':'audio/mp4',
};
const json=(res:ServerResponse,status:number,value:unknown)=>{res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});res.end(JSON.stringify(value));};
async function body(req:IncomingMessage):Promise<any> {
  let text='';for await(const chunk of req){text+=chunk;if(text.length>30_000)throw new Error('内容过长');}
  return JSON.parse(text||'{}');
}
async function rawBody(req:IncomingMessage,maxBytes:number):Promise<Buffer> {
  const chunks:Buffer[]=[];let total=0;
  for await(const chunk of req){
    const buf=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);
    total+=buf.length;
    if(total>maxBytes)throw new Denied('录音文件过大，请缩短录音时长',413);
    chunks.push(buf);
  }
  return Buffer.concat(chunks,total);
}
const captureWithLock=`
import fcntl, json, pathlib, subprocess, sys
device, hold, control = sys.argv[1:]
root = pathlib.Path.home()/".local/state/personal-agent"
root.mkdir(parents=True,exist_ok=True)
with (root/"mobile-device.lock").open("a") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    pause = pathlib.Path(control)
    if pathlib.Path(hold).exists() or (pause.exists() and json.loads(pause.read_text()).get("paused") is True):
        sys.exit(1)
    subprocess.run(["adb","-s",device,"exec-out","screencap","-p"], check=True, timeout=7)
`;
export { adbTarget } from '../mobile/transport.ts';
export async function phoneScreen(device:string,guard?:{python:string;holdFile:string;controlFile:string}):Promise<Buffer> {
  if(!device || !/^[a-zA-Z0-9._:-]+$/.test(device) || device.startsWith('-'))throw new Error('当前设备不支持本地画面读取');
  const [command,args]=guard
    ?[resolve(guard.python),['-c',captureWithLock,device,guard.holdFile,guard.controlFile]] as const
    :['adb',['-s',device,'exec-out','screencap','-p']] as const;
  const r=await exec(command,args,{encoding:'buffer',timeout:8000,maxBuffer:16*1024*1024})
    .catch(()=>{throw new Error('当前没有可显示的手机画面');});
  if(!r.stdout.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))throw new Error('未取得手机画面');
  return r.stdout;
}

export async function portalPhoneScreen(mobile: { device: string; python: string; tokenFile?: string }, guard?: { holdFile: string; controlFile: string }): Promise<Buffer> {
  const payload = JSON.stringify({
    screenshot: true,
    format: 'raw',
    device: mobile.device,
    tokenFile: mobile.tokenFile,
    ...(guard ? { holdFile: guard.holdFile, controlFile: guard.controlFile } : {}),
  });
  const r = await new Promise<{ stdout: Buffer }>((accept, reject) => {
    const child = spawn(resolve(mobile.python), ['scripts/mobile/portal_connection.py'], { stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let settled = false;
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else accept({ stdout: Buffer.concat(chunks) });
    };
    const timer = setTimeout(() => { child.kill('SIGKILL'); done(new Error('timeout')); }, 10_000);
    child.stdout.on('data', (d: Buffer) => { chunks.push(d); });
    child.on('error', done);
    child.on('close', (code) => done(code === 0 ? undefined : new Error('failed')));
    child.stdin.on('error', () => {});
    child.stdin.end(payload);
  }).catch(() => { throw new Error('当前没有可显示的手机画面'); });
  if (!r.stdout.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error('未取得手机画面');
  return r.stdout;
}

export interface WakeResult {
  awakeRequested: boolean;
  virtualDisplay?: boolean;
  message?: string;
}

export async function portalWakeScreen(mobile: { device: string; python: string; tokenFile?: string }): Promise<WakeResult> {
  const payload = JSON.stringify({
    wake: true,
    device: mobile.device,
    tokenFile: mobile.tokenFile,
  });
  const r = await new Promise<{ stdout: string }>((accept, reject) => {
    const child = spawn(resolve(mobile.python), ['scripts/mobile/portal_connection.py'], { stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let settled = false;
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else accept({ stdout: Buffer.concat(chunks).toString('utf8') });
    };
    const timer = setTimeout(() => { child.kill('SIGKILL'); done(new Error('timeout')); }, 10_000);
    child.stdout.on('data', (d: Buffer) => { chunks.push(d); });
    child.on('error', done);
    child.on('close', (code) => done(code === 0 ? undefined : new Error('failed')));
    child.stdin.on('error', () => {});
    child.stdin.end(payload);
  }).catch(() => { throw new Error('当前无法连接手机 Portal，请确认手机在线后重试'); });
  try {
    const parsed = JSON.parse(r.stdout.trim()) as Partial<WakeResult>;
    return {
      awakeRequested: parsed.awakeRequested === true,
      virtualDisplay: parsed.virtualDisplay === true,
      ...(typeof parsed.message === 'string' && parsed.message ? { message: parsed.message } : {}),
    };
  } catch {
    throw new Error('手机唤醒状态返回异常，请稍后重试');
  }
}

const CHAT_DEDUP_WINDOW_MS = 15_000;

export class LocalLab {
  private app:App;
  private capture:()=>Promise<Buffer>;
  private wakePortal:()=>Promise<WakeResult>;
  private deviceBusy:()=>boolean;
  private externalLockBusy=false;
  private externalLockCheckedAt=0;
  private externalLockProbing=false;
  private transcribeFn?:(audio:Buffer,mimeType:string)=>Promise<string>;
  private polishFn?:(rawText:string)=>Promise<string>;
  private describeImageFn?:(image:Buffer,mimeType:string,prompt?:string)=>Promise<string>;
  private screen?:Screen;
  private screenFailedAt?:string;
  private capturePending?:Promise<Screen>;
  private screenEpoch=0;
  private guestChats=new Map<string,number[]>();
  private guestTranscribes=new Map<string,number[]>();
  private artifactRoot:string;
  private uploadRoot:string;
  readonly controlFile:string;
  constructor(app:App,capture?:()=>Promise<Buffer>,deviceBusy?:()=>boolean,transcribe?:(audio:Buffer,mimeType:string)=>Promise<string>,polish?:(rawText:string)=>Promise<string>,describeImage?:(image:Buffer,mimeType:string,prompt?:string)=>Promise<string>,wakeScreen?:()=>Promise<WakeResult>) {
    this.app=app;
    this.transcribeFn=transcribe;
    this.polishFn=polish;
    this.describeImageFn=describeImage;
    initHome(app);
    this.deviceBusy=deviceBusy??(()=>{
      if(this.app.control.activeWorkerTaskIds().some(id=>usesMobileNow(this.app.store.getTask(id))))return true;
      this.probeExternalLockAsync();
      return this.externalLockBusy;
    });
    this.artifactRoot=resolve(app.config.mobile.artifactsDir);
    this.controlFile=resolve(app.config.mobile.controlFile??join(this.artifactRoot,'..','control.json'));
    this.uploadRoot=resolve(dirname(this.controlFile),'uploads');
    this.wakePortal=wakeScreen??(()=>portalWakeScreen(app.config.mobile));
    this.capture=capture??(async()=>usesPortalVirtualDisplay(app.config.mobile)
      ? portalPhoneScreen(app.config.mobile,{holdFile:holdPath(app.config.mobile),controlFile:this.controlFile})
      : phoneScreen(await activeAdbTarget(app.config.mobile),{python:app.config.mobile.python,
          holdFile:holdPath(app.config.mobile),controlFile:this.controlFile}));
  }
  private probeExternalLockAsync():void {
    const mobile=this.app.config.mobile;
    if(!mobile.enabled||!mobile.python||usesPortalVirtualDisplay(mobile)){
      this.externalLockBusy=false;return;
    }
    const now=Date.now();
    if(this.externalLockProbing||now-this.externalLockCheckedAt<10_000)return;
    const lockFile=join(homedir(),'.local','state','personal-agent','mobile-device.lock');
    if(!existsSync(lockFile)){this.externalLockBusy=false;this.externalLockCheckedAt=now;return;}
    this.externalLockProbing=true;
    this.externalLockCheckedAt=now;
    try{
      execFile(resolve(mobile.python),['-c',"import fcntl,pathlib; p=pathlib.Path.home()/'.local/state/personal-agent/mobile-device.lock'; f=p.open('a'); fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)"],{timeout:1500},(err)=>{
        this.externalLockBusy=Boolean(err);
        this.externalLockProbing=false;
      });
    }catch{
      this.externalLockBusy=false;
      this.externalLockProbing=false;
    }
  }
  private session(id:string):any {
    const row=this.app.store.db.prepare('SELECT * FROM lab_sessions WHERE id=?').get(id) as any;
    if(!row)throw new Error('会话不存在');return row;
  }
  private events(id:string):any[] {
    const s=this.session(id);const seed:number[]=JSON.parse(s.seed_events);
    const rows=this.app.store.db.prepare('SELECT * FROM events WHERE source=? AND owner_id=? ORDER BY id').all(`lab:${id}`,this.app.config.owner.id) as any[];
    const frozen=seed.length?this.app.store.db.prepare('SELECT reply_ids FROM lab_imports WHERE session_id=?').get(id):undefined;
    const replyIds=frozen?new Set<number>(JSON.parse(String(frozen.reply_ids))):undefined;
    const old=seed.map(n=>this.app.store.db.prepare('SELECT * FROM events WHERE id=? AND owner_id=?').get(n,this.app.config.owner.id)).filter(Boolean) as any[];
    for(const row of old)if(replyIds){row.replyIds=replyIds;row.task_id=null;}
    return [...old,...rows];
  }
  private replyEntry(row:any, id:string, imported:boolean) {
    const message:OutboundMessage=JSON.parse(row.body);
    const text=imported&&containsSensitivePreference(message.text??'')?privateInputNotice:protectedText(message.text);
    const approval=message.approvalId&&message.taskId&&!imported&&this.ownsTask(id,message.taskId)
      ?this.app.store.getTask(message.taskId):undefined;
    const wait=approval&&labTaskWait(this.app,approval);
    const previewImage=!imported&&(!message.approvalId||!!wait&&wait.approvalId===message.approvalId&&wait.waitImage===message.data?.previewImage)&&typeof message.data?.previewImage==='string'&&/^\/api\/lab\/evidence\/\d{4}-\d{2}-\d{2}T[\dTZ.-]+-[a-f0-9]{8}\/(?:final|\d{3}-[a-z-]+)\.png$/.test(message.data.previewImage)
      ?message.data.previewImage:undefined;
    const entry={id:`m${row.id}`,at:row.created_at,role:'assistant',text,type:message.type,taskId:message.taskId,approvalId:message.approvalId,requestId:isRequestId(message.requestId)?message.requestId:undefined,imported,...(previewImage?{previewImage}:{})};
    const card=message.nearbyCard;
    if (card===undefined || text===privateInputNotice) return entry;
    if (!validNearbyCard(card)) return {...entry,text:'门店清单暂时不可用，请重新查询。'};
    if (row.sent!==1 || message.data?.quiet) return entry;
    const candidates=card.candidates.map(({name,distance,price,rating})=>({name,distance,price,rating}));
    const age=this.app.now().getTime()-Date.parse(row.created_at);
    const canSelectNearby=!imported && message.data?.localOnly===true && message.data.localSession===id
      && !!message.taskId && age>=0 && age<=NEARBY_SELECTION_TTL_MS;
    return {...entry,nearbyCard:{query:card.query,candidates},canSelectNearby};
  }
  private dialogue(id:string,events=this.events(id)):any[] {
    const entries:any[]=[];
    for(const e of events) {
      const data=JSON.parse(e.body);const imported=e.source!==`lab:${id}`;
      const requestId=isRequestId(e.request_id)?e.request_id:(isRequestId(data.requestId)?data.requestId:undefined);
      const rawAttachments=!imported&&Array.isArray(data.payload?.attachments)?data.payload.attachments:undefined;
      const attachments=rawAttachments?.filter((a:any)=>a&&UPLOAD_ID_RE.test(String(a.id||''))&&typeof a.name==='string')
        .map((a:any)=>({id:String(a.id),name:protectedText(a.name)||'附件',mime:String(a.mime||'application/octet-stream'),size:Number(a.size)||0,isImage:a.isImage===true,url:`/api/lab/uploads/${encodeURIComponent(id)}/${encodeURIComponent(String(a.id))}`}));
      entries.push({id:`e${e.id}`,at:e.received_at,role:'user',text:imported&&containsSensitivePreference(data.text??'')?privateInputNotice:protectedText(data.text),status:e.status,imported,taskId:e.task_id,...(!imported?{clientId:e.external_id}:{}),...(attachments?.length?{attachments}:{}),requestId});
      const replies=this.app.store.db.prepare('SELECT m.* FROM messages m JOIN execution_trace_messages em ON em.message_id=m.id WHERE em.event_id=? AND m.owner_id=? ORDER BY m.id').all(e.id,this.app.config.owner.id) as any[];
      for(const r of replies) {
        if(imported&&e.replyIds&&!e.replyIds.has(r.id))continue;
        entries.push(this.replyEntry(r,id,imported));
      }
    }
    // Control answers can own the final reply; retain them through local metadata.
    const local=this.app.store.db.prepare("SELECT * FROM messages WHERE json_valid(body) AND json_extract(body,'$.data.localSession')=? AND owner_id=? ORDER BY id").all(id,this.app.config.owner.id) as any[];
    for(const r of local) if(!entries.some(e=>e.id===`m${r.id}`)) entries.push(this.replyEntry(r,id,false));
    return entries.sort((a,b)=>a.at.localeCompare(b.at)||a.id.localeCompare(b.id));
  }
  private ownsTask(id:string,taskId:string):boolean {
    return typeof taskId==='string' && labTaskOrigin(this.app,taskId)?.source===`lab:${id}`;
  }
  // ---- 访客范围：只认他名下会话里的任务、轨迹和截图 ----
  private guestOwnsTask(guest:Guest,taskId:string):boolean {
    return this.app.control.access.guestOfTask(taskId)?.id===guest.id;
  }
  private guestSessions(guest:Guest):Set<string> {
    return new Set((this.app.store.db.prepare('SELECT id FROM lab_sessions WHERE principal=?').all(guest.id) as any[]).map(r=>r.id));
  }
  private guestTraces(guest:Guest):Set<string> {
    const rows=this.app.store.db.prepare("SELECT e.id FROM events e JOIN lab_sessions s ON e.source='lab:'||s.id WHERE s.principal=?").all(guest.id) as any[];
    return new Set(rows.flatMap(r=>this.app.control.trace.lookup(`event:${r.id}`)??[]));
  }
  private runTrace(run:string):string|undefined {
    const req=readArtifactJson(join(this.artifactRoot,run,'request.json'));
    return req?.traceId??req?.runId;
  }
  private requireTaskPerm(guest:Guest):void {
    if(!guest.active||!guest.perms.task)throw new Denied('这个邀请码不能发起或处理任务');
  }
  private countChat(guest:Guest):void {
    const now=Date.now(),recent=(this.guestChats.get(guest.id)??[]).filter(t=>t>now-CHAT_WINDOW_MS);
    if(recent.length>=CHAT_LIMIT)throw new Denied('发送太频繁，请稍后再试',429);
    this.guestChats.set(guest.id,[...recent,now]);
  }
  private countTranscribe(guest:Guest):void {
    const now=Date.now(),recent=(this.guestTranscribes.get(guest.id)??[]).filter(t=>t>now-CHAT_WINDOW_MS);
    if(recent.length>=CHAT_LIMIT)throw new Denied('语音识别太频繁，请稍后再试',429);
    this.guestTranscribes.set(guest.id,[...recent,now]);
  }
  private asrTranscribe():((audio:Buffer,mimeType:string)=>Promise<string>)|undefined {
    if(this.transcribeFn)return this.transcribeFn;
    const model=this.app.ctx.models.get('dashscope');
    if(!model?.transcribe)return undefined;
    return (audio,mimeType)=>model.transcribe!(audio,mimeType,{model:this.app.config.asr?.model,timeoutMs:this.app.config.asr?.timeoutMs});
  }
  private imageDescriber():((image:Buffer,mimeType:string,prompt?:string)=>Promise<string>)|undefined {
    if(this.describeImageFn)return this.describeImageFn;
    const model=this.app.ctx.models.get('dashscope');
    if(!model?.describeImage)return undefined;
    return (image,mimeType,prompt)=>model.describeImage!(image,mimeType,{prompt,model:this.currentWorkerModel(),timeoutMs:18_000});
  }
  private async polishSpoken(rawText:string) {
    if(this.app.config.asr?.polish===false)return {text:rawText.trim(),rawText:rawText.trim(),polished:false,polishEngine:'none' as const};
    const textModel=this.app.ctx.models.get('dashscope')??this.app.ctx.models.get('deepseek');
    const primaryModel=this.app.config.asr?.polishModel?.trim()||this.app.config.router.model;
    return polishTranscript(rawText,{
      model:textModel,
      modelName:primaryModel,
      fallbackModelName:primaryModel===this.app.config.router.model?this.app.config.worker.model:this.app.config.router.model,
      timeoutMs:8_000,
      customPolish:this.polishFn,
    });
  }
  /** 失败或未完成的任务之后能做什么，以及当初的那条指令。只给本会话里的任务。 */
  private followUps(id:string,taskId:string,guest?:Guest):{task:FollowUpTask;instruction:string;options:FollowUpOption[]}|undefined {
    if(!this.ownsTask(id,taskId))return undefined;
    const t=this.app.store.getTask(taskId);
    const origin=labTaskOrigin(this.app,taskId);
    if(!t||!origin)return undefined;
    const body=JSON.parse((this.app.store.db.prepare('SELECT body FROM events WHERE id=?').get(origin.id) as {body:string}).body);
    // 从门店清单里点选出来的任务，指令是“查第 N 家排队”这类拼出来的话，离开那张清单就没有意义，不提供跟进。
    if(body.payload?.nearbySelection)return undefined;
    // 重试出来的任务，指令是当初那条，不是“重试：……”这行显示文字。
    const instruction=String(body.payload?.followUp?.instruction ?? body.text ?? '');
    // 路径按会话的主人算，不按谁在看：管理员打开访客的对话，也只能给访客权限内的路径。
    guest=guest??this.app.control.access.guestOfSource(`lab:${id}`);
    let depth=0;
    for(let cp=t.checkpoint as any;cp?.followUpOf&&depth<=FOLLOW_UP_LIMIT;depth++)cp=this.app.store.getTask(cp.followUpOf)?.checkpoint;
    const followedUp=!!this.app.store.db.prepare("SELECT 1 FROM events WHERE owner_id=? AND source=? AND external_id=?")
      .get(this.app.config.owner.id,`lab:${id}`,`followup-${taskId}`);
    const cp=t.checkpoint as {degradation?:unknown;args?:Record<string,unknown>;followUpOf?:string}|undefined;
    const degradation=isTaskDegradation(cp?.degradation)?cp.degradation:undefined;
    const hasUncertainWrite=this.app.store.hasUncertainWrite(taskId)||this.app.store.hasIssuedMobileWrite(taskId);
    const task:FollowUpTask={
      kind:t.kind,state:labEndState(this.app,t),title:t.title,args:cp?.args,
      ...(degradation?{degradedFrom:degradation.from,degradedReason:degradation.reason}:{}),
      ...(hasUncertainWrite?{hasUncertainWrite:true}:{}),
    };
    const options=followUpOptions(task,instruction,{
      computer:!!this.app.config.computer?.enabled,mobile:!!this.app.config.mobile.enabled,
      harness:this.app.control.runnerOrder().length>0,followedUp,depth,
      guest:guest?{task:guest.active&&guest.perms.task,apps:guest.perms.apps}:undefined,
    });
    return {task,instruction,options};
  }
  private unsettled(id:string):boolean {
    const owner=this.app.config.owner.id;
    // Only messages that are being routed right now count. One left over from a failed routing
    // attempt is not in flight, and nothing in the conversation could ever settle it.
    const routing=this.app.control.activeRequests().map(request=>request.eventId);
    const inFlight=routing.length>0 && this.app.store.db.prepare(
      'SELECT 1 FROM events WHERE source=? AND owner_id=? AND id IN (SELECT value FROM json_each(?)) LIMIT 1')
      .get(`lab:${id}`,owner,JSON.stringify(routing));
    const tasks=new Set([...this.app.store.activeTasks(owner).map(t=>t.id),...this.app.store.pendingStops(owner).map(t=>t.id),...this.app.control.activeWorkerTaskIds()]);
    return Boolean(inFlight) || [...tasks].some(taskId=>this.ownsTask(id,taskId));
  }
  private phoneState():any {
    const paused=this.manuallyPaused();
    const ids=new Set(this.app.control.activeWorkerTaskIds());
    const busy=(this.app.store.db.prepare(`SELECT id FROM tasks WHERE owner_id=? AND kind IN ('mobile_task','orchestrate')
      AND (state='running' OR id IN (SELECT value FROM json_each(?)))`)
      .all(this.app.config.owner.id,JSON.stringify([...ids])) as {id:string}[])
      .map(row=>this.app.store.getTask(String(row.id)))
      .filter((t): t is NonNullable<typeof t> => usesMobileNow(t))
      .map(t=>({id:t.id,title:protectedText(t.title),state:t.state}));
    const locked=this.deviceBusy();
    const privateProfile=existsSync(holdPath(this.app.config.mobile));
    const screenBlocked=privateProfile?'private':paused?'manual':undefined;
    if(screenBlocked)this.invalidateScreen();
    const occupancy=busy.some(t=>ids.has(t.id))?'pa':locked?'device_busy':busy.length?'unconfirmed':'idle';
    return {privateProfile,screenBlocked,manualPaused:paused,state:(paused||privateProfile)?(busy.length||locked?'pausing':'paused'):(busy.length||locked?'running':'idle'),occupancy,busy,locked,device:this.app.config.mobile.device,
      observation:{state:screenBlocked?'protected':this.screenFailedAt?'error':!this.screen?'unknown':Date.now()-Date.parse(this.screen.at)>15_000?'stale':'observed',at:this.screenFailedAt??this.screen?.at}};
  }
  private manuallyPaused(){
    try{return existsSync(this.controlFile)&&JSON.parse(readFileSync(this.controlFile,'utf8')).paused===true;}
    catch{return true;}
  }
  private screenPolicy(){
    return existsSync(holdPath(this.app.config.mobile))?'私密处理期间暂停手机画面':this.manuallyPaused()?'人工接管期间暂停手机画面':undefined;
  }
  private invalidateScreen(){
    this.screenEpoch++;
    this.screen=undefined;
    this.capturePending=undefined;
    this.screenFailedAt=undefined;
  }
  private setPause(paused:boolean):void {
    mkdirSync(dirname(this.controlFile),{recursive:true});const temp=this.controlFile+'.tmp';
    writeFileSync(temp,JSON.stringify({paused,requestedAt:new Date().toISOString()}),{mode:0o600});renameSync(temp,this.controlFile);
    this.invalidateScreen();
  }
  private protectedRun(dir:string){
    return existsSync(join(dir,PRIVATE_MOBILE_EVIDENCE))||existsSync(holdPath(this.app.config.mobile));
  }
  private evidenceImage(run:string,file:string){
    const root=realpathSync(this.artifactRoot);
    const dir=join(root,run),full=join(dir,file);
    if(realpathSync(dir)!==dir||realpathSync(full)!==full||!full.startsWith(root+sep))throw new Error('证据路径无效');
    const stat=statSync(full);
    if(!stat.isFile()||stat.size>16*1024*1024)throw new Error('证据文件无效');
    const bytes=readFileSync(full);
    if(!bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))throw new Error('证据文件无效');
    return {bytes,at:stat.mtime.toISOString()};
  }
  private workerScreen(only?:(taskId:string)=>boolean):Screen|undefined{
    const traces=new Set(this.app.control.activeWorkerTaskIds().filter(id=>usesMobileNow(this.app.store.getTask(id))&&(!only||only(id)))
      .flatMap(id=>this.app.control.trace.lookup(`task:${id}`)??[]));
    if(!traces.size)return;
    const current=this.runs(traces).findLast(run=>{
      const step=this.app.store.db.prepare("SELECT started_at FROM execution_trace WHERE trace_id=? AND name='worker' AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1").get(run.traceId);
      return typeof step?.started_at==='string'&&typeof run.startedAt==='string'&&run.startedAt>=step.started_at;
    });
    if(!current?.evidence)throw new Error('等待手机任务的首张可显示画面');
    const file=current.evidence.split('/').at(-1)!;
    return {...this.evidenceImage(current.id,file),source:'worker'};
  }
  private runs(traceIds:Set<string>):any[] {
    if(!existsSync(this.artifactRoot))return [];
    const out:any[]=[];
    for(const name of readdirSync(this.artifactRoot).filter(n=>RUN.test(n)).sort().slice(-250)) {
      const dir=join(this.artifactRoot,name);
      try {
        const req=readArtifactJson(join(dir,'request.json'));
        if(!req||!traceIds.has(req.traceId??req.runId))continue;
        const protectedRun=this.protectedRun(dir);
        const text=readArtifactText(join(dir,'trajectory.jsonl'));
        if(text===undefined)continue;
        const rows=parseJsonlRows(text);
        const steps=new Map<string,any>();
        for(const r of rows)if(r.stepId && ['start','end'].includes(r.event))steps.set(r.stepId,{id:`${name}:${r.stepId}`,at:r.startedAt??r.timestamp,endedAt:r.endedAt,name:r.name,phase:r.phase,attempt:r.attempt,status:r.status??'running',durationMs:r.durationMs,reason:r.ruleCode??r.reasonCode,artifacts:protectedRun?[]:(r.artifacts??[]).filter((f:string)=>FRAME.test(f)).map((f:string)=>`/api/lab/evidence/${name}/${f}`)});
        const result=existsSync(join(dir,'result.json'))?JSON.parse(readFileSync(join(dir,'result.json'),'utf8')):null;
        const stepList=[...steps.values()];
        const lastAgentRunIdx=stepList.findLastIndex(s=>s.name==='agent_run');
        const roundSteps=lastAgentRunIdx>=0?stepList.slice(lastAgentRunIdx+1):stepList;
        const modelRounds=roundSteps.filter(s=>s.phase==='model'&&s.name==='inference_attempt').length;
        const rawStepCount=modelRounds>0?modelRounds:roundSteps.filter(s=>s.name==='achat').length;
        const logPath=join(dir,'runner.log');
        let progress:string|undefined;
        if(!protectedRun&&!result&&existsSync(logPath)){
          const st=lstatSync(logPath);
          if(st.isFile()&&!st.isSymbolicLink()&&st.size<=1024*1024)progress=latestRunnerProgress(readFileSync(logPath,'utf8'));
        }
        const protectedAfter=protectedRun||this.protectedRun(dir);
        const frames=protectedAfter?[]:readdirSync(dir).filter(f=>FRAME.test(f)).sort();
        const summary=protectedAfter?(result?.privateOutcome==='filled'?PRIVATE_MOBILE_FILLED:PRIVATE_MOBILE_WAIT):protectedText(result?.summary);
        const stepCount=protectedAfter?0:rawStepCount;
        if(protectedAfter)progress=undefined;
        const evidenceGallery=protectedAfter?[]:selectRunEvidence(this.artifactRoot,name,{maxItems:3,urlPrefix:'/api/lab/evidence',isProtected:protectedAfter});
        out.push({id:name,traceId:req.traceId??req.runId,startedAt:rows[0]?.startedAt??rows[0]?.timestamp,status:result?.status??'running',elapsedSec:result?.elapsedSec,summary,steps:stepList,protected:protectedAfter,progress,stepCount,evidence:frames.length?`/api/lab/evidence/${name}/${frames.includes('final.png')?'final.png':frames.at(-1)}`:undefined,evidenceGallery});
      }catch{/* Partial writes become visible next refresh. */}
    }
    return out;
  }
  private sessionMessages(id:string,events:any[]):any[] {
    const entries=this.dialogue(id,events);
    // Inline answers are persisted as control events. Include the person's reply on reload.
    const answers=this.app.store.db.prepare(`SELECT e.id,e.received_at,e.body,e.status,e.task_id
      FROM events e JOIN tasks t ON t.id=e.task_id AND t.owner_id=e.owner_id
      WHERE e.source='control' AND e.owner_id=? AND json_extract(e.body,'$.payload.type')='answer'
      AND (SELECT origin.source FROM task_inbox i JOIN events origin ON origin.id=i.event_id
        WHERE i.task_id=t.id AND origin.owner_id=t.owner_id ORDER BY origin.id LIMIT 1)=?`).all(this.app.config.owner.id,`lab:${id}`) as any[];
    for(const e of answers)entries.push({id:`e${e.id}`,at:e.received_at,role:'user',text:protectedText(JSON.parse(e.body).text),status:e.status,taskId:e.task_id,imported:false});
    if(this.hasLiveMessagesTable() && this.session(id).principal===null){
      const norm=(s:unknown)=>String(s??'').replace(/[\s，。！？,.!?；;：:~～]+/gu,'').toLowerCase();
      const existingUsers=entries.filter(e=>e.role==='user').map(e=>({t:Date.parse(e.at)||0,n:norm(e.text)}));
      const voiceRows=this.app.store.db.prepare(
        "SELECT rowid, role, text, created_at FROM live_messages WHERE session_id=? AND role IN ('user','assistant') ORDER BY rowid ASC LIMIT 160"
      ).all(id) as {rowid:number;role:'user'|'assistant';text:string;created_at:string}[];
      for(const r of voiceRows){
        const cleaned=protectedText(r.text);
        if(!cleaned)continue;
        if(r.role==='user'){
          const rn=norm(cleaned),rt=Date.parse(r.created_at)||0;
          if(rn && existingUsers.some(u=>u.n && Math.abs(u.t-rt)<=25_000 && (u.n===rn||u.n.includes(rn)||rn.includes(u.n))))continue;
        }
        entries.push({id:`v${r.rowid}`,at:r.created_at,role:r.role,text:cleaned,type:'voice',imported:false});
      }
    }
    return entries.sort((a,b)=>a.at.localeCompare(b.at)||a.id[0].localeCompare(b.id[0])||Number(a.id.slice(1))-Number(b.id.slice(1)));
  }
  private hasLiveMessagesTable():boolean {
    return Boolean(this.app.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='live_messages'").get());
  }
  private currentWorkerModel():string {
    return (this.app.config.mobile.model || this.app.config.worker.model || 'qwen-plus').trim();
  }
  private workerModelOptions():Array<{id:string;label:string}> {
    const current=this.currentWorkerModel();
    const ids:string[]=[...CURATED_WORKER_MODELS];
    if(current && !ids.includes(current) && WORKER_MODEL_ID_RE.test(current) && !looksLikePrivateIdentity(current)) {
      ids.unshift(current);
    }
    return ids.map(id=>({id,label:id}));
  }
  private applyWorkerModel(model:string):string {
    const raw=model.trim();
    const trimmed=WORKER_MODEL_ALIASES[raw]??raw;
    if(!WORKER_MODEL_ID_RE.test(trimmed)||looksLikePrivateIdentity(trimmed)||containsSensitivePreference(trimmed))throw new Error('无效的 Worker 模型标识');
    this.app.config.worker.model=trimmed;
    if(this.app.config.mobile.enabled||this.app.config.mobile.model)this.app.config.mobile.model=trimmed;
    (this.app.ctx.workers.get('builtin') as {setWorkerModel?:(m:string)=>void}|undefined)?.setWorkerModel?.(trimmed);
    (this.app.ctx.runners.get('qwen') as {setModel?:(m:string)=>void}|undefined)?.setModel?.(trimmed);
    this.app.control.log(`[lab] Worker 执行模型已切换为 ${trimmed}`);
    return trimmed;
  }
  private readUploadMeta(sessionId:string,attId:string):{id:string;sessionId:string;name:string;mime:string;size:number;isImage:boolean;filePath:string}|undefined {
    if(!/^[a-f0-9-]+$/.test(sessionId)||!UPLOAD_ID_RE.test(attId))return undefined;
    const metaPath=join(this.uploadRoot,sessionId,`${attId}.json`);
    if(!existsSync(metaPath))return undefined;
    try{
      const meta=JSON.parse(readFileSync(metaPath,'utf8'));
      const full=resolve(String(meta.filePath||''));
      const expectedDir=resolve(this.uploadRoot,sessionId)+sep;
      if(!full.startsWith(expectedDir)||!existsSync(full))return undefined;
      return {id:attId,sessionId,name:String(meta.name||'upload.bin'),mime:String(meta.mime||'application/octet-stream'),size:Number(meta.size)||0,isImage:meta.isImage===true,filePath:full};
    }catch{return undefined;}
  }
  snapshot(id:string,workspace=false,guest?:Guest):any {
    const events=this.events(id);const tasks=[...new Set(events.map(e=>e.task_id).filter(Boolean))]
      .map(t=>this.app.store.getTask(String(t))).filter(t=>t?.ownerId===this.app.config.owner.id);
    const traceIds=new Set<string>();
    if(!workspace)for(const e of events){if(e.replyIds)continue;const t=this.app.control.trace.lookup(`event:${e.id}`);if(t)traceIds.add(t);}
    const trace=[...traceIds].flatMap(id=>this.app.store.db.prepare('SELECT * FROM execution_trace WHERE trace_id=? ORDER BY started_at').all(id)).map((r:any)=>({id:r.step_id,at:r.started_at,name:r.name,phase:r.category,attempt:r.attempt,status:r.status,durationMs:r.duration_ms,reason:r.reason_code,traceId:r.trace_id}));
    const approvals=(this.app.store.db.prepare(`SELECT a.id,a.task_id,a.summary,a.expires_at FROM approvals a
      JOIN tasks t ON t.id=a.task_id AND t.owner_id=a.owner_id
      WHERE a.owner_id=? AND a.state='pending' AND a.expires_at>=? AND t.state='waiting_user'
      AND t.waiting_for='approval:'||a.id`).all(this.app.config.owner.id,this.app.now().toISOString()) as any[])
      .filter(a=>this.ownsTask(id,a.task_id)).map(a=>({id:a.id,taskId:a.task_id,summary:protectedText(a.summary),expiresAt:a.expires_at}));
    const globalTraceIds=new Set(traceIds);
    for(const taskId of this.app.control.activeWorkerTaskIds()){
      const task=this.app.store.getTask(taskId);
      if(task?.ownerId!==this.app.config.owner.id||!usesMobileNow(task))continue;
      const tid=this.app.control.trace.lookup(`task:${taskId}`);if(tid)globalTraceIds.add(tid);
    }
    const runs=globalTraceIds.size?this.runs(globalTraceIds):[],phone=this.phoneState();
    const session=this.session(id);
    const messages=this.sessionMessages(id,events);
    if(guest)for(const m of messages)delete m.previewImage;
    const view:any={session:{id:session.id,title:protectedText(session.title),created_at:session.created_at,updated_at:session.updated_at},messages,cases:this.app.control.cases.list(),tasks:tasks.map(t=>{
      const deg=isTaskDegradation((t!.checkpoint as any)?.degradation)?(t!.checkpoint as any).degradation:undefined;
      const canRetryPhoneStop=!guest&&t!.state==='cancelled'&&t!.outcome==='stop_pending'&&(t!.kind==='phone_call'||(t!.kind==='orchestrate'&&(t!.checkpoint as any)?.activeTool==='phone_call'));
      return {id:t!.id,requestId:t!.requestId,title:protectedText(t!.title),state:t!.state,waitingFor:t!.waitingFor,result:protectedText(t!.result),waitReason:(t!.checkpoint as any)?.waitReason,...(deg?{degradedFrom:deg.from,degradedReason:deg.reason}:{}),canCancel:this.ownsTask(id,t!.id)&&(!['done','failed','cancelled'].includes(t!.state)||canRetryPhoneStop)};
    }),trace,runs:runs.filter(r=>traceIds.has(r.traceId)),approvals,phone,
      ...labStatus(this.app,id,new Set(tasks.map(t=>t!.id)),phone,runs,messages,guest),capabilities:{mobile:!!this.app.config.mobile.enabled,computer:!!this.app.config.computer?.enabled&&!guest,voiceAsr:Boolean(this.asrTranscribe()),liveDuplex:!guest,query:true,privateForm:true,submitBooking:false,queueTicket:false,cancelTicket:false},localOnly:true};
    // 失败、未完成或因手机离线/暂停降级完成的任务卡片上的「重试」「换一种方式」「改一下再发」；管理员视图同时附带智能挑选的关键截图画廊。
    const galleryByTrace=new Map<string,any[]>();
    if(!guest){
      for(const r of runs){
        if(r.traceId && Array.isArray(r.evidenceGallery) && r.evidenceGallery.length) galleryByTrace.set(r.traceId, r.evidenceGallery);
      }
    }
    view.timeline=view.timeline.map((entry:any)=>{
      let next=entry;
      if(!guest && entry.kind==='task' && entry.task?.id){
        const tid=this.app.control.trace.lookup(`task:${entry.task.id}`);
        const gallery=tid?galleryByTrace.get(tid):undefined;
        if(gallery?.length) next={...next,task:{...next.task,evidenceGallery:gallery}};
      }
      const degradedDone=next.kind==='task'&&next.task?.state==='done'&&next.task?.degradedFrom==='mobile';
      if(next.kind!=='task'||next.imported||next.task.sessionId!==id||(!['failed','incomplete','blocked'].includes(next.task.state)&&!degradedDone))return next;
      const offer=this.followUps(id,next.task.id,guest);
      return offer?{...next,followUps:offer.options,instruction:protectedText(offer.instruction)}:next;
    });
    if(!guest)return {...view,workerModels:{current:this.currentWorkerModel(),options:this.workerModelOptions()},viewer:{role:'admin'}};
    // 访客视图：去掉 owner 的跟踪事项、设备标识、模型与渠道信息，别人的任务只留“有人在用”。
    const mine=this.guestSessions(guest);
    const mask=(p:any)=>({...p,device:'手机',privateProfile:false,busy:p.busy.map((t:any)=>this.guestOwnsTask(guest,t.id)?t:{id:'other',title:'其他人的任务',state:t.state})});
    // “待我处理”在 owner 那里跨所有会话；访客只留自己会话里的，计数也只数自己的。
    const own=(a:any)=>a.sessionId&&mine.has(a.sessionId);
    const ownActivity=view.system.activity.filter(own),ownInbox=(view.inbox??[]).filter(own);
    const guestCounts={routing:ownActivity.filter((a:any)=>a.state==='routing').length,executing:ownActivity.filter((a:any)=>a.state==='running'||a.state==='stopping').length,
      queued:ownActivity.filter((a:any)=>a.state==='queued').length,waiting:ownInbox.length,watching:ownActivity.filter((a:any)=>a.state==='waiting_event'||a.state==='stop_pending').length};
    return {...view,cases:[],inbox:(view.inbox??[]).filter((a:any)=>a.sessionId&&mine.has(a.sessionId)),phone:mask(view.phone),localOnly:false,capabilities:{...view.capabilities,privateForm:false},
      system:{...view.system,phone:mask(view.system.phone),activity:view.system.activity.filter((a:any)=>a.sessionId&&mine.has(a.sessionId)),
        uptimeSec:0,counts:guestCounts,channel:{localOnly:false,weixinEnabled:false},router:{...view.system.router,name:'PA',last:undefined},worker:{...view.system.worker,runtime:'PA',model:'PA',last:undefined},result:{last:undefined}},
      viewer:{role:'guest',subject:guest.id,label:guest.label,perms:guest.perms}};
  }
  async handle(req:IncomingMessage,res:ServerResponse,url:URL,principal:Principal={role:'admin'}):Promise<boolean> {
    if(url.pathname==='/lab' && req.method==='GET'){res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store','x-frame-options':'DENY'});res.end(HTML);return true;}
    const asset = assets.get(url.pathname);
    if (asset && req.method === 'GET') {
      res.writeHead(200, {'content-type': asset.type+'; charset=utf-8', 'cache-control':'no-cache','x-content-type-options':'nosniff'});
      res.end(asset.content); return true;
    }
    if(!url.pathname.startsWith('/api/lab/'))return false;
    const guest=principal.role==='guest'?principal.guest:undefined;
    const host=req.headers.host??'';
    // 管理员只从本机来；访客的同源校验在 server.ts 里做。
    if(!guest && (!/^(?:127\.0\.0\.1|localhost):\d+$/.test(host) || (req.headers.origin && req.headers.origin!==`http://${host}`))){json(res,403,{error:'仅支持本地工作台访问'});return true;}
    const adminOnly=()=>{if(guest)throw new Denied('此操作仅限管理员');};
    try {
      const path=url.pathname;
      if(path.startsWith('/api/lab/personal/')) {
        adminOnly();
        const r=await personalRequest(this.app,url,req.method,req.method==='POST'?await body(req):{});
        json(res,r.status,r.body);return true;
      }
      if(path==='/api/lab/results'&&req.method==='GET'){
        const skip=Number(url.searchParams.get('skip'));
        json(res,200,results(this.app,guest,url.searchParams.get('q')??'',Number.isSafeInteger(skip)&&skip>0?skip:0));return true;
      }
      if(path==='/api/lab/seen'&&req.method==='POST'){
        const {taskId,version}=await body(req);
        const seen=markSeen(this.app,guest,taskId,version);
        json(res,seen?200:409,seen?{seen}:{error:'任务已更新，请重新查看。'});return true;
      }
      if(path==='/api/lab/inbox/cancel'&&req.method==='POST'){
        adminOnly();
        const input=await body(req);
        if(typeof input.taskId!=='string'||!/^task_[a-zA-Z0-9_-]+$/.test(input.taskId))throw new Error('任务标识无效');
        const task=this.app.store.getTask(input.taskId);
        if(!task||task.ownerId!==this.app.config.owner.id)throw new Error('任务不存在');
        if(task.state!=='waiting_user')throw new Error('任务已结束或不再等待处理');
        json(res,200,await this.app.control.command(this.app.config.owner.id,{type:'cancel',taskId:task.id,cmdId:randomUUID()}));return true;
      }
      if(path==='/api/lab/sessions' && req.method==='GET') {
        const rows=guest
          ? this.app.store.db.prepare('SELECT id,title,created_at,updated_at FROM lab_sessions WHERE principal=? ORDER BY updated_at DESC').all(guest.id)
          : this.app.store.db.prepare('SELECT s.id,s.title,s.created_at,s.updated_at,i.label AS visitor FROM lab_sessions s LEFT JOIN invites i ON i.id=s.principal ORDER BY s.updated_at DESC').all();
        const sessions=rows.map(row=>({...row,title:protectedText(row.title)}));
        json(res,200,{sessions,updates:results(this.app,guest),localOnly:!guest,weixinEnabled:!guest&&this.app.ctx.sources.has('weixin'),
          viewer:guest?{role:'guest',subject:guest.id,label:guest.label,perms:guest.perms}:{role:'admin'}});return true;
      }
      if(path==='/api/lab/sessions' && req.method==='POST') {
        const input=await body(req),id=randomUUID(),now=this.app.now().toISOString();
        if(guest){
          this.requireTaskPerm(guest);
          if(this.guestSessions(guest).size>=SESSION_LIMIT)throw new Denied('对话数量已达上限');
        }
        let seed:number[]=[],importTitle=NEW_TITLE,replyIds:string|undefined;
        if(input.importWeixin!==undefined||input.resumeRecent===true){
          adminOnly();
          const selected=importWeixin(this.app,input.importWeixin);
          seed=selected.seed;
          importTitle=selected.title||NEW_TITLE;
          replyIds=selected.replyIds;
          if(selected.existing){json(res,200,{id:selected.existing,reused:true,imported:seed.length});return true;}
        }
        if(!seed.length && input.reuseEmpty===true) {
          // The page asks for a conversation to start in; one that was never used serves as well as a new row.
          // 只在同一个人名下找：访客拿不到别人的空对话，owner 也不会接手访客的。
          const liveGuard=this.hasLiveMessagesTable()?' AND NOT EXISTS (SELECT 1 FROM live_messages lm WHERE lm.session_id=s.id)':'';
          const spare=this.app.store.db.prepare(`SELECT s.id FROM lab_sessions s WHERE s.title=? AND s.seed_events='[]'
            AND NOT EXISTS (SELECT 1 FROM events e WHERE e.source='lab:'||s.id)${liveGuard} AND s.principal IS ? ORDER BY s.created_at DESC LIMIT 1`).get(NEW_TITLE,guest?.id??null) as {id:string}|undefined;
          if(spare){json(res,200,{id:spare.id,reused:true,imported:0});return true;}
        }
        const db=this.app.store.db;
        db.exec('BEGIN');
        try{
          db.prepare('INSERT INTO lab_sessions(id,title,created_at,updated_at,seed_events,principal) VALUES (?,?,?,?,?,?)')
            .run(id,seed.length?importTitle:NEW_TITLE,now,now,JSON.stringify(seed),guest?.id??null);
          if(replyIds)db.prepare('INSERT INTO lab_imports VALUES(?,?)').run(id,replyIds);
          db.exec('COMMIT');
        }catch(error){db.exec('ROLLBACK');throw error;}
        json(res,201,{id,imported:seed.length});return true;
      }
      if(path==='/api/lab/transcribe'){
        if(req.method!=='POST'){json(res,405,{error:'方法不支持'});return true;}
        if(guest){this.requireTaskPerm(guest);this.countTranscribe(guest);}
        const rawMime=String(req.headers['content-type']??'').split(';')[0].trim().toLowerCase();
        const mimeType=AUDIO_MIME_MAP[rawMime];
        if(!mimeType){json(res,400,{error:'不支持的音频格式'});return true;}
        const transcribe=this.asrTranscribe();
        if(!transcribe){json(res,503,{error:'服务端语音识别未配置（缺少 DASHSCOPE_API_KEY）',fallback:'browser'});return true;}
        const audio=await rawBody(req,MAX_AUDIO_BYTES);
        if(!audio.length){json(res,400,{error:'录音内容为空'});return true;}
        try{
          const rawText=(await transcribe(audio,mimeType)).trim();
          const result=await this.polishSpoken(rawText);
          json(res,200,{...result,engine:'dashscope'});return true;
        }catch(err){
          const message=guest?'语音识别暂时不可用，请稍后重试':(err as Error).message||'语音识别失败';
          json(res,502,{error:message});return true;
        }
      }
      if(path==='/api/lab/upload'){
        if(req.method!=='POST'){json(res,405,{error:'方法不支持'});return true;}
        const sid=String(url.searchParams.get('sessionId')||'').trim();
        if(!/^[a-f0-9-]+$/.test(sid)){json(res,400,{error:'会话标识无效'});return true;}
        const sess=this.session(sid);
        if(guest){
          this.requireTaskPerm(guest);
          if(sess.principal!==guest.id)throw new Denied('会话不存在',404);
          this.countChat(guest);
        }
        const cleanName=sanitizeUploadName(url.searchParams.get('name')||'upload.bin');
        if(looksLikePrivateIdentity(cleanName)||containsSensitivePreference(cleanName)){
          json(res,400,{error:privateInputNotice,privateInput:true});return true;
        }
        const buf=await rawBody(req,MAX_UPLOAD_BYTES);
        if(!buf.length){json(res,400,{error:'上传文件内容为空'});return true;}
        const verifiedImg=detectVerifiedImageMime(buf);
        const rawMime=String(req.headers['content-type']||'application/octet-stream').split(';')[0].trim().toLowerCase();
        const isImage=Boolean(verifiedImg);
        const safeMime=verifiedImg||(rawMime&&/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(rawMime)&&!rawMime.startsWith('image/')?rawMime:'application/octet-stream');
        const attId=`att_${randomBytes(8).toString('hex')}`;
        const ext=(extname(cleanName).replace(/[^a-zA-Z0-9.]/g,'').slice(0,12))||(verifiedImg==='image/png'?'.png':verifiedImg==='image/jpeg'?'.jpg':verifiedImg==='image/webp'?'.webp':verifiedImg==='image/gif'?'.gif':'.bin');
        const dir=join(this.uploadRoot,sid);
        mkdirSync(dir,{recursive:true,mode:0o700});
        const filePath=join(dir,`${attId}${ext}`);
        writeFileSync(filePath,buf,{mode:0o600});
        const meta={id:attId,sessionId:sid,name:cleanName,mime:safeMime,size:buf.length,isImage,filePath,createdAt:this.app.now().toISOString()};
        writeFileSync(join(dir,`${attId}.json`),JSON.stringify(meta),{mode:0o600});
        json(res,201,{id:attId,name:cleanName,mime:safeMime,size:buf.length,isImage,url:`/api/lab/uploads/${encodeURIComponent(sid)}/${attId}`});
        return true;
      }
      const uploadRead=path.match(/^\/api\/lab\/uploads\/([a-f0-9-]+)\/(att_[a-f0-9]{16})$/);
      if(uploadRead && req.method==='GET'){
        const [,sid,attId]=uploadRead;
        const sess=this.session(sid);
        if(guest && sess.principal!==guest.id)throw new Denied('附件不存在',404);
        const meta=this.readUploadMeta(sid,attId);
        if(!meta)throw new Denied('附件不存在',404);
        const bytes=readFileSync(meta.filePath);
        const verifiedImg=meta.isImage?detectVerifiedImageMime(bytes):undefined;
        if(verifiedImg){
          res.writeHead(200,{'content-type':verifiedImg,'cache-control':'private, max-age=3600','x-content-type-options':'nosniff'});
          res.end(bytes);return true;
        }
        const encoded=encodeURIComponent(meta.name);
        res.writeHead(200,{
          'content-type':'application/octet-stream',
          'content-disposition':`attachment; filename="attachment"; filename*=UTF-8''${encoded}`,
          'cache-control':'no-store',
          'x-content-type-options':'nosniff',
        });
        res.end(bytes);return true;
      }
      if(path==='/api/lab/worker-model'){
        adminOnly();
        if(req.method==='GET'){
          json(res,200,{current:this.currentWorkerModel(),options:this.workerModelOptions()});return true;
        }
        if(req.method!=='POST'){json(res,405,{error:'方法不支持'});return true;}
        const input=await body(req);
        if(typeof input.model!=='string'||!input.model.trim()){json(res,400,{error:'请选择有效的 Worker 模型'});return true;}
        const nextModel=this.applyWorkerModel(input.model);
        json(res,200,{ok:true,current:nextModel,options:this.workerModelOptions()});return true;
      }
      if(path==='/api/lab/polish'){
        if(req.method!=='POST'){json(res,405,{error:'方法不支持'});return true;}
        if(guest){this.requireTaskPerm(guest);this.countTranscribe(guest);}
        const input=await body(req);
        if(typeof input.text!=='string'||input.text.length>6000){json(res,400,{error:'需要 6000 字以内的语音文本'});return true;}
        const result=await this.polishSpoken(input.text);
        json(res,200,result);return true;
      }
      if(path==='/api/lab/private-profile/request' && req.method==='POST'){
        adminOnly();
        const input=await body(req);
        if(Object.keys(input).length!==1||!/^task_[a-zA-Z0-9]+$/.test(input.taskId))throw new Error('需要已核实的报名任务');
        const profiles = this.app.control.profiles;
        await profiles.arm(profiles.scopeForOwner(), input.taskId);
        json(res,202,{status:'accepted'});return true;
      }
      if(path==='/api/lab/screen' && req.method==='GET' && guest) {
        // 访客只看自己正在执行的手机任务留下的画面；从不直接截主屏，那可能是 owner 正在用的界面。
        if(!guest.perms.screen)throw new Denied('这个邀请码不能查看手机画面');
        const blocked=this.screenPolicy();
        if(blocked){json(res,423,{error:blocked});return true;}
        const own=this.workerScreen(taskId=>this.guestOwnsTask(guest,taskId));
        if(!own){json(res,409,{error:'只在你的手机任务执行期间显示画面'});return true;}
        res.writeHead(200,{'content-type':'image/png','cache-control':'no-store','x-captured-at':own.at,'x-screen-source':own.source});
        res.end(own.bytes);return true;
      }
      if(path==='/api/lab/screen' && req.method==='GET') {
        const blocked=this.screenPolicy();
        if(blocked){this.invalidateScreen();json(res,423,{error:blocked});return true;}
        const epoch=this.screenEpoch;
        const portalVd=usesPortalVirtualDisplay(this.app.config.mobile);
        let screen:Screen|undefined;
        let usedWorker=false;
        if(portalVd){
          if(this.screen?.source==='device'&&Date.now()-Date.parse(this.screen.at)<=2000){
            screen=this.screen;
          }else{
            this.capturePending??=this.capture().then(bytes=>({bytes,at:new Date().toISOString(),source:'device'}));
            const pending=this.capturePending;
            try{screen=await pending;}
            catch(captureErr){
              try{screen=this.workerScreen();usedWorker=Boolean(screen);}
              catch{screen=undefined;}
              if(!screen){
                if(epoch===this.screenEpoch)this.screenFailedAt=new Date().toISOString();
                throw captureErr;
              }
            }finally{if(this.capturePending===pending)this.capturePending=undefined;}
          }
        }else{
          const worker=this.workerScreen();
          usedWorker=Boolean(worker);
          screen=worker;
          if(!screen){
            if(this.deviceBusy()){this.invalidateScreen();json(res,409,{error:'手机正在使用，暂无可显示画面'});return true;}
            if(this.screen?.source==='device'&&Date.now()-Date.parse(this.screen.at)<=2000)screen=this.screen;
            else{
              this.capturePending??=this.capture().then(bytes=>({bytes,at:new Date().toISOString(),source:'device'}));
              const pending=this.capturePending;
              try{screen=await pending;}
              catch(e){if(epoch===this.screenEpoch)this.screenFailedAt=new Date().toISOString();throw e;}
              finally{if(this.capturePending===pending)this.capturePending=undefined;}
            }
          }
        }
        const changed=this.screenPolicy()??(epoch!==this.screenEpoch?'已丢弃之前的画面':undefined);
        if(changed){this.invalidateScreen();json(res,423,{error:changed});return true;}
        if(!portalVd&&!usedWorker&&this.deviceBusy()){this.invalidateScreen();json(res,409,{error:'手机正在使用，已丢弃之前的画面'});return true;}
        this.screen=screen;this.screenFailedAt=undefined;
        res.writeHead(200,{'content-type':'image/png','cache-control':'no-store','x-captured-at':screen.at,'x-screen-source':screen.source});
        res.end(screen.bytes);return true;
      }
      const evidence=path.match(/^\/api\/lab\/evidence\/([^/]+)\/([^/]+)$/);
      if(evidence && req.method==='GET') {
        const [,run,file]=evidence;if(!RUN.test(run)||!FRAME.test(file))throw new Error('证据路径无效');
        if(guest){
          if(!guest.perms.screen)throw new Denied('这个邀请码不能查看手机画面');
          const trace=this.runTrace(run);
          if(!trace||!this.guestTraces(guest).has(trace))throw new Denied('证据不存在',404);
        }
        if(this.protectedRun(join(this.artifactRoot,run))){json(res,423,{error:'私密流程的画面受到保护'});return true;}
        const {bytes}=this.evidenceImage(run,file);
        if(this.protectedRun(join(this.artifactRoot,run))){json(res,423,{error:'私密流程的画面受到保护'});return true;}
        res.writeHead(200,{'content-type':'image/png','cache-control':'no-store'});res.end(bytes);return true;
      }
      const m=path.match(/^\/api\/lab\/sessions\/([a-f0-9-]+)(?:\/(chat|pause|resume|approval|answer|cancel|wake|rename|delete|followup|check-stop))?$/);
      if(!m){json(res,404,{error:'接口不存在'});return true;}
      const [,id,action]=m;
      if(this.session(id).principal!==(guest?.id??null) && guest)throw new Denied('会话不存在',404);
      if(!action && req.method==='GET'){json(res,200,this.snapshot(id,url.searchParams.get('view')==='workspace',guest));return true;}
      if(req.method!=='POST'){json(res,405,{error:'方法不支持'});return true;}
      const input=await body(req);
      if(guest)this.requireTaskPerm(guest);
      if(action==='wake'||action==='pause'||action==='resume')adminOnly(); // 这三项操作的是 owner 手里的那台手机
      if(action==='rename') {
        const title=typeof input.title==='string'?input.title.replace(/\s+/g,' ').trim():'';
        if(!title||title.length>60)throw new Error('标题需要 1 到 60 个字');
        // That title marks a conversation nobody has named yet; the first message would replace it.
        if(title===NEW_TITLE)throw new Error('这个标题留给还没命名的对话，换一个吧');
        if(looksLikePrivateIdentity(title)){json(res,400,{error:privateInputNotice});return true;}
        this.app.store.db.prepare('UPDATE lab_sessions SET title=? WHERE id=?').run(title,id);
        json(res,200,{id,title:protectedText(title)});return true;
      }
      if(action==='delete') {
        // Only the workbench entry goes away. Events, tasks and their traces stay, so a
        // conversation with work still in flight must be settled first.
        if(this.unsettled(id)){json(res,409,{error:'这个对话里还有没结束的任务，先取消或等它结束。'});return true;}
        // A message whose routing failed stays 'new' so the next start retries it. With its
        // conversation gone that retry would only create work nobody can reach.
        for(const stale of this.app.store.db.prepare("SELECT id FROM events WHERE source=? AND owner_id=? AND status='new'")
          .all(`lab:${id}`,this.app.config.owner.id) as {id:number}[]) this.app.store.setEventStatus(stale.id,'ignored');
        this.app.store.db.prepare('DELETE FROM lab_sessions WHERE id=?').run(id);
        this.app.store.db.prepare('DELETE FROM lab_imports WHERE session_id=?').run(id);
        if(this.hasLiveMessagesTable())this.app.store.db.prepare('DELETE FROM live_messages WHERE session_id=?').run(id);
        try{rmSync(join(this.uploadRoot,id),{recursive:true,force:true});}catch{/* ignore */}
        json(res,200,{deleted:true});return true;
      }
      if(action==='wake') {
        if(usesPortalVirtualDisplay(this.app.config.mobile)) {
          const result=await this.wakePortal();
          this.invalidateScreen();
          json(res,200,result);return true;
        }
        const device=await activeAdbTarget(this.app.config.mobile);
        if(!/^[a-zA-Z0-9._:-]+$/.test(device)||device.startsWith('-'))throw new Error('当前设备不支持点亮');
        await exec('adb',['-s',device,'shell','input','keyevent','KEYCODE_WAKEUP'],{timeout:5000});this.invalidateScreen();
        json(res,200,{awakeRequested:true});return true;
      }
      if(action==='chat') {
        if(typeof input.clientId!=='string'||!/^[a-zA-Z0-9-]{8,80}$/.test(input.clientId))throw new Error('消息标识无效');
        const messages=this.dialogue(id);
        let text=input.text;
        let nearbySelection:{taskId:string;index:number}|undefined;
        if ('nearbySelection' in input) {
          const selection=input.nearbySelection;
          if (text!==undefined || !selection || !Number.isSafeInteger(selection.index) || selection.index<1 || typeof selection.taskId!=='string') throw new Error('门店选择无效');
          const card=messages.find(m=>m.canSelectNearby && m.taskId===selection.taskId);
          if (!card || selection.index>card.nearbyCard.candidates.length) throw new Error('本会话没有这项可选的门店，请重新查询');
          nearbySelection={taskId:selection.taskId,index:selection.index};
          text=`查第 ${selection.index} 家排队`;
        }
        const rawAttIds:unknown[]=Array.isArray(input.attachments)?input.attachments:[];
        if(rawAttIds.length>MAX_ATTACHMENTS_PER_CHAT)throw new Error(`单条消息最多附加 ${MAX_ATTACHMENTS_PER_CHAT} 个文件`);
        const resolvedAttachments=rawAttIds.map((aid:unknown)=>{
          if(typeof aid!=='string'||!UPLOAD_ID_RE.test(aid))throw new Error('附件标识无效');
          const meta=this.readUploadMeta(id,aid);
          if(!meta)throw new Error('附件不存在或已失效，请重新上传');
          return meta;
        });
        if((typeof text!=='string'||!text.trim()) && resolvedAttachments.length>0){
          text=`请查看上传的文件：${resolvedAttachments.map(a=>a.name).join('、')}`;
        }
        if(typeof text!=='string'||!text.trim()||text.length>6000)throw new Error('请输入6000字以内的指示');
        if (containsSensitivePreference(text)) { json(res,400,{error:privateInputNotice,privateInput:true});return true; }
        if(guest)this.countChat(guest);
        const trimmed=text.trim();
        const existing=this.app.store.getEventByExternalId(`lab:${id}`,input.clientId);
        if(!existing && !nearbySelection){
          const recent=this.app.store.db.prepare(
            "SELECT id, received_at, body, status, task_id, request_id FROM events WHERE source=? AND owner_id=? ORDER BY id DESC LIMIT 1"
          ).get(`lab:${id}`,this.app.config.owner.id) as {id:number;received_at:string;body:string;status:string;task_id:string|null;request_id:string|null}|undefined;
          const recentTask=recent?.task_id?this.app.store.getTask(recent.task_id):undefined;
          const recentInFlight=recent?.status==='new' || (recentTask!==undefined && ['queued','running','waiting_user'].includes(recentTask.state));
          if(recent && recentInFlight){
            const ageMs=this.app.now().getTime()-Date.parse(recent.received_at);
            if(ageMs>=0 && ageMs<=CHAT_DEDUP_WINDOW_MS){
              try{
                const prevBody=JSON.parse(recent.body);
                const prevText=typeof prevBody?.text==='string'?prevBody.text.trim():'';
                const prevAttIds=Array.isArray(prevBody?.payload?.attachments)?prevBody.payload.attachments.map((a:any)=>String(a?.id??'')):[];
                const nextAttIds=resolvedAttachments.map(a=>a.id);
                if(prevText===trimmed && JSON.stringify(prevAttIds)===JSON.stringify(nextAttIds)){
                  const dedupRequestId=isRequestId(recent.request_id)?recent.request_id:newRequestId();
                  res.setHeader('x-pa-request-id',dedupRequestId);
                  json(res,202,{accepted:true,deduplicated:true,requestId:dedupRequestId});return true;
                }
              }catch{/* ignore malformed body */}
            }
          }
        }
        const requestId=existing?.requestId ?? newRequestId();
        const context=messages.filter(m=>m.imported&&m.text!==privateInputNotice).slice(-20).map(m=>({role:m.role,content:m.text}));
        const describer=resolvedAttachments.some(a=>a.isImage)?this.imageDescriber():undefined;
        const attachmentNotes=await Promise.all(resolvedAttachments.map(async att=>{
          let snippet='';
          if(att.isImage && describer && att.size<=6*1024*1024){
            try{
              const visionText=(await describer(readFileSync(att.filePath),att.mime,trimmed)).trim();
              const safeVision=protectedText(visionText);
              if(safeVision&&safeVision!==privateInputNotice){
                snippet=`\n图片视觉识别内容：\n${safeVision.slice(0,2000)}`;
              }
            }catch(e){
              this.app.control.log(`[${requestId}] 图片视觉识别跳过（${att.name}）：${(e as Error).message}`);
            }
          }else if((att.mime.startsWith('text/')||TEXT_UPLOAD_EXT_RE.test(extname(att.name))) && att.size<=256*1024){
            try{
              const rawText=readFileSync(att.filePath,'utf8').slice(0,8000);
              if(!rawText.includes('\u0000')&&!containsSensitivePreference(rawText)&&!looksLikePrivateIdentity(rawText)){
                snippet=`\n文件内容摘录：\n${rawText}`;
              }
            }catch{/* ignore binary read */}
          }
          const loc=!guest?`，本机路径：${att.filePath}`:'';
          return {role:'user' as const,content:`[用户上传附件：${att.name}（${att.mime}，${att.size} 字节${loc}）]${snippet}`};
        }));
        context.push(...attachmentNotes);
        const publicAttachments=resolvedAttachments.map(a=>({id:a.id,name:a.name,mime:a.mime,size:a.size,isImage:a.isImage}));
        const hasPriorUserTurn=messages.some(m=>m.role==='user');
        const hasDialogueAnaphora=hasPriorUserTurn && /(?:这家|那家|刚才|上面|这个|那个|同上|它|换一家|再查|也是|改成|换成)/u.test(trimmed);
        const canFastRoute=!guest && !nearbySelection && !resolvedAttachments.length && (this.app.ctx.router instanceof LlmRouter)
          && !this.unsettled(id) && !hasContinuationCue(trimmed) && !hasDialogueAnaphora;
        // 强实时移动端查询（打车/外卖/到店排队/附近餐厅/单 App 只读直通）在缓存过期或刚重启 unknown 时，
        // 先做一次带短超时的轻量实时探活，防止离线超时后或刚重启时盲派给手机卡死。
        if(this.app.config.mobile.enabled && this.app.config.mobile.device && !this.screenPolicy()
          && (detectRealtimeMobileIntent(trimmed) || nearbyDecision(trimmed) || (canFastRoute && resolveFastMobileApp(trimmed, 'auto')))) {
          await this.app.control.health.ensureFreshForLiveIntent(this.app.config.mobile);
        }
        const runtime=canFastRoute ? this.app.control.routerContext().runtimeState?.() : undefined;
        const fastPayload=canFastRoute
          ? buildFastReadOnlyPayload(trimmed, {
              mobileEnabled: this.app.config.mobile.enabled,
              mobileOnline: runtime?.phoneHealth?.online,
              mobilePaused: runtime?.mobilePaused,
              phoneOfflineReason: runtime?.phoneHealth?.reason,
              computerEnabled: Boolean(runtime?.computerEnabled),
              computerOnline: runtime?.computerHealth?.online,
              preserveLabPresets: true,
            })
          : undefined;
        const pending=this.app.control.ingest({source:`lab:${id}`,externalId:input.clientId,ownerId:this.app.config.owner.id,senderId:this.app.config.owner.id,kind:'dm',text:trimmed,requestId,payload:{conversationContext:context,...(!guest?{liveLookup:true}:{}),...(nearbySelection?{nearbySelection}:{}),...(publicAttachments.length?{attachments:publicAttachments}:{}),...fastPayload}});
        this.app.store.db.prepare("UPDATE lab_sessions SET updated_at=?,title=CASE WHEN title=? THEN ? ELSE title END WHERE id=?").run(this.app.now().toISOString(),NEW_TITLE,trimmed.slice(0,32),id);
        void pending.catch(e=>this.app.control.log(`[${requestId}] 工作台路由失败：${e.message}`));
        res.setHeader('x-pa-request-id',requestId);json(res,202,{accepted:true,requestId});return true;
      }
      if(action==='followup') {
        if(typeof input.taskId!=='string'||typeof input.path!=='string')throw new Error('需要任务和处理方式');
        const offer=this.followUps(id,input.taskId,guest);
        if(!offer)throw new Error('本会话没有此任务');
        const option=offer.options.find(o=>o.path===input.path);
        if(!option)throw new Error('这个任务现在不能这样处理，请刷新后再看');
        const text=followUpText(option,offer.instruction);
        if(guest)this.countChat(guest);
        const isLlmRouter=this.app.ctx.router instanceof LlmRouter;
        const ownerGuest=this.app.control.access.guestOfSource(`lab:${id}`);
        const manualChoice=option.path==='retry'&&hasManualChannelChoice(this.app,id,input.taskId,offer.instruction);
        const protectedMobile=offer.task.kind==='mobile_task'&&Boolean(
          offer.task.args?.writeAction||offer.task.args?.takeTicket||offer.task.args?.privateFormOnly
          ||offer.task.args?.currentApp||offer.task.args?.scenario==='event_registration',
        );
        const multiAppMobileReroute=option.path==='retry'&&isLlmRouter&&offer.task.kind==='mobile_task'
          &&!protectedMobile&&!manualChoice&&isMultiAppMobileQuery(offer.instruction);
        const mobileTarget=option.path==='retry'&&offer.task.kind!=='mobile_task'
          ?resolveRetryMobileTarget(this.app,id,input.taskId,offer.instruction,{
            isLlmRouter,
            guestApps:ownerGuest?.perms.apps,
          }):undefined;
        const fallback=mobileTarget?.fallback;
        const wantsMobile=option.path==='retry'&&!multiAppMobileReroute&&(offer.task.kind==='mobile_task'||Boolean(fallback));
        const sourceTask=fallback?{...offer.task,...fallback,kind:'mobile_task'}:offer.task;
        if(wantsMobile){
          const mobile=this.app.config.mobile;
          const check=()=>{
            const session=this.session(id);
            if(guest&&session.principal!==guest.id)throw new Denied('会话不存在',404);
            const owner=this.app.control.access.guestOfSource(`lab:${id}`);
            if(owner)this.requireTaskPerm(owner);
            if(fallback&&!canRestoreMobile(fallback,owner?.perms.apps))throw new Denied('这条指令不能自动改用手机，请重新选择查询方式。');
            if(!mobile.enabled||!mobile.device)throw new Denied('手机工具尚未配置，请先连接手机再重试。',409);
            if(this.screenPolicy())throw new Denied('手机任务已暂停，请在恢复后重试。',409);
          };
          check();
          let reason:string|undefined;
          try {
            reason=await this.app.control.health.refreshForRetry(mobile);
          } catch (err) {
            const msg=(err as Error)?.message||'probe_error';
            this.app.control.health.reportPhoneFailure(`portal_timeout: ${msg}`);
            reason='探测手机连接超时，手机当前不可达。请检查手机网络、Tailscale 和 Portal 服务。';
          }
          if(reason)throw new Denied(`${reason} 手机当前仍未连接，无法打开 App 查询实时信息；连接恢复后可以再次重试。`,409);
          // 探测期间可能已经被暂停、撤权或从另一窗口跟进。未通过检查不消费重试次数。
          check();
          if(!this.followUps(id,input.taskId)?.options.some(o=>o.path==='retry'))throw new Denied('任务或权限已变化，请刷新后再看。',409);
        }
        const useReroute=option.path==='retry'&&!wantsMobile&&!manualChoice&&offer.task.kind!=='run'&&!protectedMobile;
        let followUpData:Record<string,unknown>;
        let extraPayload:Record<string,unknown>={};
        if(useReroute){
          const fastPublic=resolveFastPublicLookup(offer.instruction,'auto');
          if(isLlmRouter&&!ownerGuest&&!fastPublic&&this.app.config.mobile.enabled&&this.app.config.mobile.device&&!this.screenPolicy()){
            // 凡可能走手机的开放式重试一律先做带短超时保护的实时探活（无论当前缓存是离线、假在线还是过期），
            // 防止缓存假在线导致重试扑空。
            try {
              const reason=await this.app.control.health.refreshForRetry(this.app.config.mobile);
              if(reason){
                const after=this.app.control.health.snapshotForRouter({mobileEnabled:true,computerEnabled:false}).phoneHealth;
                if(after?.online!==false){
                  this.app.control.health.recordPhone({
                    checkedAt:this.app.now().toISOString(),
                    portal:'unreachable',
                    portalReason:reason.slice(0,120),
                    adb:'unreachable',
                  });
                }
              }else{
                const after=this.app.control.health.snapshotForRouter({mobileEnabled:true,computerEnabled:false}).phoneHealth;
                if(!after||after.online!==true||after.stale){
                  this.app.control.health.reportPhoneOk();
                }
              }
            } catch (err) {
              const msg=(err as Error)?.message||'probe_timeout';
              this.app.control.health.recordPhone({
                checkedAt:this.app.now().toISOString(),
                portal:'unreachable',
                portalReason:/timeout|超时/i.test(msg)?'PROBE_TIMEOUT':'PROBE_ERROR',
                adb:'unreachable',
              });
            }
          }
          followUpData={from:input.taskId,path:option.path,instruction:offer.instruction,reroute:true};
          if(!guest)extraPayload={liveLookup:true};
          if(isLlmRouter&&!ownerGuest&&fastPublic){
            extraPayload={
              ...extraPayload,
              liveFastPath:{
                decision:{
                  action:'new_task',
                  kind:'public_lookup',
                  title:fastPublic.title,
                  args:{query:fastPublic.query},
                  ack:`正在按当前状态重新判断执行方式，继续公开检索：${fastPublic.title}。`,
                },
              },
            };
          }
        }else{
          const decision=followUpDecision(option.path,sourceTask,offer.instruction);
          if(option.path==='retry'&&decision.action==='new_task'){
            if(fallback)decision.ack='已重新检测到手机在线，正在重新判断执行方式并改用手机查询。';
            else if(offer.task.kind==='mobile_task')decision.ack='已确认手机在线，正在重新判断执行方式并用手机查询。';
          }
          followUpData={from:input.taskId,path:option.path,instruction:offer.instruction,decision};
          if(!guest&&sourceTask.kind==='mobile_task')extraPayload={liveLookup:true};
        }
        // 外部 ID 固定为来源任务：同一个任务只能重试或换路径一次，重复点击会被去重。
        const extId=`followup-${input.taskId}`;
        const existing=this.app.store.getEventByExternalId(`lab:${id}`,extId);
        const requestId=existing?.requestId ?? newRequestId();
        const pending=this.app.control.ingest({source:`lab:${id}`,externalId:extId,ownerId:this.app.config.owner.id,
          senderId:this.app.config.owner.id,kind:'dm',text,requestId,payload:{...extraPayload,followUp:followUpData}});
        this.app.store.db.prepare('UPDATE lab_sessions SET updated_at=? WHERE id=?').run(this.app.now().toISOString(),id);
        void pending.catch(e=>this.app.control.log(`[${requestId}] 工作台路由失败：${e.message}`));
        res.setHeader('x-pa-request-id',requestId);json(res,202,{accepted:true,requestId});return true;
      }
      if(action==='pause'){this.setPause(true);json(res,200,this.phoneState());return true;}
      if(action==='resume') {
        const phone=this.phoneState();if(phone.busy.length||phone.locked)throw new Error('手机执行尚未停止，请等待暂停完成');
        if(phone.manualPaused)this.setPause(false);
        if(!await this.app.control.profiles.reconcile()){
          json(res,200,this.phoneState());return true;
        }
        this.app.control.wakeDue();
        json(res,200,this.phoneState());return true;
      }
      if(action==='approval') {
        const approval=typeof input.approvalId==='string' ? this.app.store.getApproval(input.approvalId) : undefined;
        const task=approval && this.app.store.getTask(approval.task_id);
        if(!task||!this.ownsTask(id,task.id)||labTaskWait(this.app,task)?.approvalId!==input.approvalId||typeof input.approve!=='boolean')throw new Error('本会话没有此待审批动作');
        const wait=labTaskWait(this.app,task,guest);
        if(!wait?.canDecide)throw new Denied('这个动作需要管理员批准');
        if(input.approve&&wait.requiresPreview&&(!wait.waitImage||!wait.actionLabel||!wait.previewSummary?.trim()||wait.previewSummary===privateInputNotice))throw new Denied('当前无法核对操作预览，请查看原任务或拒绝。',409);
        // 访客只能放行只读的手机界面任务；打电话、在本机运行 harness、云电脑等动作留给管理员。
        if(guest&&task.kind!=='mobile_task')throw new Denied('这个动作需要管理员批准');
        json(res,200,await this.app.control.command(this.app.config.owner.id,{type:'approval',approvalId:input.approvalId,approve:input.approve,cmdId:randomUUID()}));return true;
      }
      if(action==='answer') {
        if(!this.ownsTask(id,input.taskId)||typeof input.text!=='string'||!input.text.trim()||input.text.length>6000)throw new Error('回复目标无效');
        if(containsSensitivePreference(input.text)){json(res,400,{error:privateInputNotice,privateInput:true});return true;}
        // 云电脑等任务在登录、提交、付款前会先“问你”；访客任务里这个“你”必须是管理员，和审批同一条规则。
        if(guest&&this.app.store.getTask(input.taskId)?.kind!=='mobile_task')throw new Denied('这一步需要管理员来回复');
        const wait=labTaskWait(this.app,this.app.store.getTask(input.taskId)!);
        if(wait&&['human_verification','manual_takeover'].includes(String(wait.waitReason))){
          adminOnly();
          if(!wait.waitToken||input.waitToken!==wait.waitToken||input.text.trim()!=='好了')throw new Denied('请重新核对此项验证。',409);
        }
        if(!wait?.canAnswer||(input.waitToken!==undefined&&wait.waitToken!==input.waitToken))throw new Error('任务的待处理请求已变化，请刷新后重试');
        json(res,200,await this.app.control.command(this.app.config.owner.id,{type:'answer',taskId:input.taskId,text:input.text,cmdId:randomUUID()}));return true;
      }
      if(action==='check-stop') {
        adminOnly();
        if(typeof input.taskId!=='string'||!this.ownsTask(id,input.taskId))throw new Error('本会话没有此任务');
        json(res,200,await this.app.control.checkStop(this.app.config.owner.id,input.taskId));return true;
      }
      if(action==='cancel') {
        if(typeof input.taskId!=='string'||!this.ownsTask(id,input.taskId))throw new Error('本会话没有此任务');
        const task=this.app.store.getTask(input.taskId);
        const retryPhoneStop=!guest&&task?.state==='cancelled'&&task.outcome==='stop_pending'&&(task.kind==='phone_call'||(task.kind==='orchestrate'&&(task.checkpoint as any)?.activeTool==='phone_call'));
        if(!task||(['done','failed','cancelled'].includes(task.state)&&!retryPhoneStop))throw new Error('任务已结束');
        json(res,200,await this.app.control.command(this.app.config.owner.id,{type:'cancel',taskId:task.id,cmdId:randomUUID()}));return true;
      }
      json(res,404,{error:'接口不存在'});
    }catch(e){json(res,e instanceof Denied?e.status:400,{error:(e as Error).message});}
    return true;
  }
}
