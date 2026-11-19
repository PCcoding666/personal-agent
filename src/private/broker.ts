import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {resolve,dirname} from 'node:path';
import {existsSync,readFileSync,writeFileSync,unlinkSync,mkdirSync} from 'node:fs';
import type {AppConfig} from '../core/config.ts';

export type PrivateFields = Record<string,string>;
export type BrokerOp = 'status'|'check'|'save'|'fill'|'safe';
export type Broker = (op:BrokerOp,principal:string,serial:string,fields?:PrivateFields)=>Promise<string>;
export const broker:Broker = (op,principal,serial,fields)=>new Promise((ok,fail)=>{
  const args=[op,principal,...(['check','fill','safe'].includes(op)?[serial]:[])];
  const proc=spawn(resolve('data/private-bin/pa-profile'),args,{stdio:['pipe','pipe','ignore'],
    env:{PATH:'/usr/bin:/bin',HOME:process.env.HOME},timeout:22000});
  let output='';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data',(d:string)=>{if(output.length<4096)output+=d;});
  proc.stdin.on('error',()=>{});
  proc.on('error',()=>fail(new Error('broker_unavailable')));
  proc.on('close',(exit)=>{
    try{
      const result=JSON.parse(output);
      if(exit===0 && ['ready','form_ready','saved','filled','safe'].includes(result.status)){ok(result.status);return;}
      const allowed=['keychain_locked','usb_offline','free_form_not_found','different_identity','document_type','form_incomplete','private_form_open','browser_not_foreground','missing_identity'];
      fail(new Error(allowed.includes(result.code)?result.code:'private_operation_failed'));
    }catch{fail(new Error('private_operation_failed'));}
  });
  proc.stdin.end(fields?JSON.stringify(fields):'');
});
export async function usbSerial(){
  const {stdout}=await promisify(execFile)('adb',['-d','get-serialno'],{timeout:3500});
  const s=stdout.trim();
  if(!/^[A-Za-z0-9]{4,64}$/.test(s)||s==='unknown')throw new Error('usb_offline');
  return s;
}
export async function wakeForPrivateFill(serial:string){
  const adb=promisify(execFile);
  await adb('adb',['-s',serial,'shell','input','keyevent','KEYCODE_WAKEUP'],{timeout:3500});
  // Android keeps a credential-protected device locked until its owner authenticates.
  await adb('adb',['-s',serial,'shell','wm','dismiss-keyguard'],{timeout:3500});
  const until=Date.now()+2000;
  while(Date.now()<until){
    const {stdout}=await adb('adb',['-s',serial,'shell','dumpsys','window','policy'],{timeout:2000});
    if(/^\s*showing=false\s*$/m.test(stdout))return;
    await new Promise(r=>setTimeout(r,150));
  }
  throw new Error('browser_not_foreground');
}
export function holdPath(mobile:AppConfig['mobile']){
  return resolve(dirname(mobile.controlFile||resolve(mobile.artifactsDir,'..','control.json')),'private-fill.json');
}
export function holdPhone(mobile:AppConfig['mobile'],scope:string,serial:string){
  const path=holdPath(mobile);
  mkdirSync(dirname(path),{recursive:true});
  const record=JSON.stringify({scope,serial});
  if(existsSync(path)){
    if(readFileSync(path,'utf8')!==record)throw new Error('another_private_fill');
    return;
  }
  writeFileSync(path,record,{flag:'wx',mode:0o600});
}
export async function releasePhone(mobile:AppConfig['mobile']){
  const path=holdPath(mobile);
  if(!existsSync(path))return;
  const prior=readFileSync(path,'utf8');
  const {scope,serial}=JSON.parse(prior);
  if(await broker('safe',scope,serial)!=='safe'||readFileSync(path,'utf8')!==prior)throw new Error('private_form_open');
  unlinkSync(path);
}
