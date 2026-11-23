import {spawn,execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {promisify} from 'node:util';
import {resolve,dirname,join} from 'node:path';
import {readFileSync,writeFileSync,unlinkSync,mkdirSync} from 'node:fs';
import type {AppConfig} from '../core/config.ts';
import {validAndroidPackage} from '../mobile/runtime.ts';

export type PrivateFields = Record<string,string>;
type BoundField = {key:string;resourceId:string;className:string;bounds:number[];windowId?:number};
type AppSafeBinding = {serial?:string;deviceUrl?:string;tokenFile?:string;controlFile:string;
  displayId:number;package:string;activity?:string;fields:BoundField[]};
export type BrokerOp = 'identity'|'prompt'|'check'|'fill'|'safe'|'app-safe';
export type Broker = (op:BrokerOp,principal:string,serial:string,options?:{
  native?:boolean;recoverControlFile?:string;signal?:AbortSignal;appSafe?:{keys:string[];binding:AppSafeBinding};
})=>Promise<string>;
const brokerStatuses: Record<BrokerOp, string[]> = {
  identity:['identity_ready','missing_identity'], prompt:['saved','cancelled'],
  check:['form_ready'], fill:['filled'], safe:['safe'], 'app-safe':['safe'],
};
export const broker:Broker = (op,principal,serial,options)=>new Promise((ok,fail)=>{
  const args=[op,principal];
  if(['check','fill','safe'].includes(op))args.push(serial);
  if(op==='safe'&&options?.native)args.push('native');
  if(op==='safe'&&options?.recoverControlFile)args.push('recover',options.recoverControlFile);
  if(op==='app-safe'){
    const probe=options?.appSafe;
    if(!probe)return fail(new Error('invalid_private_hold'));
    const binding=Buffer.from(JSON.stringify(probe.binding)).toString('base64url');
    args.push(probe.binding.package,probe.keys.join(',')||'-',binding);
  }
  const proc=spawn(resolve('data/private-bin/pa-profile'),args,{stdio:['pipe','pipe','ignore'],
    env:{PATH:'/usr/bin:/bin',HOME:process.env.HOME,
      ...(op==='app-safe'&&process.env.MOBILERUN_DEVICE_TOKEN?{MOBILERUN_DEVICE_TOKEN:process.env.MOBILERUN_DEVICE_TOKEN}:{})},
    timeout:op==='prompt'?300000:options?.recoverControlFile?35000:22000,signal:options?.signal});
  let output='';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data',(d:string)=>{if(output.length<4096)output+=d;});
  proc.stdin.on('error',()=>{});
  proc.on('error',()=>{if(!options?.signal?.aborted)fail(new Error('broker_unavailable'));});
  proc.on('close',(exit)=>{
    if(options?.signal?.aborted){
      if(op==='prompt')ok('cancelled');
      else fail(new Error('private_cancelled'));
      return;
    }
    try{
      const result=JSON.parse(output);
      if(exit===0&&brokerStatuses[op].includes(result.status)){ok(result.status);return;}
      const allowed=['usb_offline','free_form_not_found','different_identity','document_type','form_incomplete','private_form_open',
        'browser_not_foreground','missing_identity','device_busy','private_store_unavailable','private_prompt_unavailable','private_input_busy','manual_control','chrome_unavailable'];
      fail(new Error(allowed.includes(result.code)?result.code:'private_operation_failed'));
    }catch{fail(new Error('private_operation_failed'));}
  });
  proc.stdin.end();
});
export async function usbSerial(){
  const {stdout}=await promisify(execFile)('adb',['-d','get-serialno'],{timeout:3500});
  const s=stdout.trim();
  if(!/^[A-Za-z0-9]{4,64}$/.test(s)||s==='unknown')throw new Error('usb_offline');
  return s;
}
export function holdPath(mobile:Pick<AppConfig['mobile'],'artifactsDir'|'controlFile'>){
  return resolve(dirname(mobile.controlFile||resolve(mobile.artifactsDir,'..','control.json')),'private-fill.json');
}

type LegacyPhoneHold = {kind?:undefined;scope:string;serial:string;taskId?:string;native?:true;nonce?:string};
export type GenericPhoneHold = {kind:'generic_mobile';scope:string;serial:string;taskId:string;nonce:string;pid:number;
  phase:'before_write'|'possible_write';displayId:number;package:string;activity?:string;fields:BoundField[];keys:string[]};
type PhoneHold = LegacyPhoneHold|GenericPhoneHold;

function isFieldKey(value:unknown):value is string{
  return typeof value==='string'&&/^[a-z][a-z0-9_]{0,39}$/.test(value);
}

function genericHold(value:GenericPhoneHold):GenericPhoneHold{
  if(!/^[0-9a-f]{64}$/.test(value.scope)||!/^task_[a-z0-9]+$/i.test(value.taskId)||!validAndroidPackage(value.package)||
    !Number.isSafeInteger(value.pid)||value.pid<=1||!Number.isSafeInteger(value.displayId)||value.displayId<0||
    typeof value.nonce!=='string'||!/^[a-z0-9-]{16,80}$/i.test(value.nonce)||
    (value.activity!==undefined&&(typeof value.activity!=='string'||!/^\.?[\w.$/-]{1,255}$/.test(value.activity))))throw new Error('invalid_private_hold');
  const fields=value.fields??[];
  if(!Array.isArray(fields)||fields.length>32)throw new Error('invalid_private_hold');
  const normalized=fields.map(field=>{
    if(!field||!isFieldKey(field.key)||typeof field.resourceId!=='string'||field.resourceId.length>320||
      typeof field.className!=='string'||field.className.length>160||!Array.isArray(field.bounds)||field.bounds.length!==4||
      !field.bounds.every(x=>Number.isSafeInteger(x)&&x>=0&&x<=100000)||
      (field.windowId!==undefined&&!Number.isSafeInteger(field.windowId)))throw new Error('invalid_private_hold');
    const {key,resourceId,className,bounds,windowId}=field;
    return {key,resourceId,className,bounds,windowId};
  });
  const keys=value.keys??normalized.map(field=>field.key);
  if(!Array.isArray(keys)||keys.length>32||!keys.every(isFieldKey))throw new Error('invalid_private_hold');
  const {kind,scope,serial,taskId,nonce,pid,displayId,package:pkg,activity}=value;
  return {kind,scope,serial,taskId,nonce,pid,phase:value.phase==='before_write'?'before_write':'possible_write',
    displayId,package:pkg,activity,fields:normalized,keys:[...new Set(keys)]};
}
function readHold(path:string):{raw:string;hold:PhoneHold}|undefined {
  let raw:string;
  try{raw=readFileSync(path,'utf8');}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
  const hold=JSON.parse(raw) as PhoneHold;
  if(!hold||typeof hold.scope!=='string'||typeof hold.serial!=='string')throw new Error('invalid_private_hold');
  if(hold.kind==='generic_mobile')return {raw,hold:genericHold(hold)};
  if(hold.kind!==undefined||
    (hold.taskId!==undefined&&typeof hold.taskId!=='string')||
    (hold.nonce!==undefined&&typeof hold.nonce!=='string')||
    (hold.native!==undefined&&(hold.native!==true||!hold.taskId)))throw new Error('invalid_private_hold');
  return {raw,hold};
}

export function readPhoneHold(mobile:AppConfig['mobile']){
  return readHold(holdPath(mobile))?.hold;
}

export function holdPhone(mobile:AppConfig['mobile'],scope:string,serial:string,taskId:string,allowLegacy=false){
  const path=holdPath(mobile);
  mkdirSync(dirname(path),{recursive:true});
  try{
    writeFileSync(path,JSON.stringify({scope,serial,taskId,native:true,nonce:randomUUID()}),{flag:'wx',mode:0o600});
  }catch(error){
    if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;
    const prior=readHold(path)?.hold;
    if(!prior||prior.kind||prior.scope!==scope||prior.serial!==serial||
      (prior.taskId!==taskId&&!(allowLegacy&&prior.taskId===undefined)))throw new Error('another_private_fill');
  }
}

export async function releasePhone(mobile:AppConfig['mobile'],invoke:Broker=broker,mayRelease:(hold:LegacyPhoneHold)=>boolean=()=>true,recoverControlFile?:string){
  const path=holdPath(mobile);
  const prior=readHold(path);
  if(!prior)return true;
  if(prior.hold.kind)return false;
  if(!mayRelease(prior.hold))return false;
  const {scope,serial,native}=prior.hold;
  if(await invoke('safe',scope,serial,{native:native===true,recoverControlFile})!=='safe')throw new Error('private_form_open');
  if(readHold(path)?.raw!==prior.raw||!mayRelease(prior.hold))return false;
  unlinkSync(path);
  return true;
}

export async function releaseGenericPhone(mobile:AppConfig['mobile'],invoke:Broker,hold:GenericPhoneHold,options:{
  owner:string;controlFile?:string;connectedUSB?:()=>Promise<string>;signal?:AbortSignal;
}){
  if(hold.scope!==options.owner||options.signal?.aborted)return false;
  const path=holdPath(mobile),prior=readHold(path);
  if(!prior||prior.hold.kind!=='generic_mobile'||prior.hold.nonce!==hold.nonce||prior.hold.taskId!==hold.taskId||
    prior.hold.scope!==hold.scope||prior.hold.serial!==hold.serial)return false;
  const bound=prior.hold;
  const wireless=/^https?:\/\//.test(bound.serial);
  const connectedUSB=options.connectedUSB??usbSerial;
  if(wireless?bound.serial!==mobile.device:(!/^[a-z0-9]{4,64}$/i.test(bound.serial)||await connectedUSB()!==bound.serial))return false;
  const transport=wireless
    ?{deviceUrl:bound.serial,tokenFile:mobile.tokenFile?resolve(mobile.tokenFile):undefined}
    :{serial:bound.serial};
  const controlFile=resolve(options.controlFile??mobile.controlFile??join(dirname(path),'control.json'));
  const binding:AppSafeBinding={...transport,controlFile,displayId:bound.displayId,package:bound.package,
    activity:bound.activity,fields:bound.fields};
  // A person can populate a form without the worker writing anything.
  // The broker checks the same app while holding both the device and modal locks.
  if(options.signal?.aborted)return false;
  const verified=await invoke('app-safe',bound.scope,'',{appSafe:{keys:bound.keys,binding},signal:options.signal});
  if(verified!=='safe'||options.signal?.aborted||readHold(path)?.raw!==prior.raw)return false;
  unlinkSync(path);
  return true;
}

export async function reconcileStandaloneGenericHold(mobile:AppConfig['mobile'],owner:string,signal?:AbortSignal){
  try{
    const hold=readPhoneHold(mobile);
    if(hold?.kind==='generic_mobile')await releaseGenericPhone(mobile,broker,hold,{owner,signal});
  }catch{/* The runner retains and respects an unproven hold. */}
}
