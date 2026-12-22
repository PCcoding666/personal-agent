import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {setup} from './helpers.ts';
import {startWeb} from '../src/web/server.ts';
import {runMobile, type MobileRequest} from '../src/mobile/runtime.ts';

function fixture(){
  const root=mkdtempSync(join(tmpdir(),'pa-stage-'));
  const python=join(root,'mock-phone.cjs');
  writeFileSync(python,`#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path');
const req=JSON.parse(fs.readFileSync(0,'utf8'));
const dir=req.artifactDir;
const emit=result=>console.log('PA_RESULT '+JSON.stringify({submitted:false,steps:11,...result}));
if (req.appName==='美团') {
  emit({status:'preview_ready',summary:'已核实第二单。'});
} else {
  fs.writeFileSync(path.join(dir,'lookup-progress.json'), JSON.stringify({runId:req.runId,steps:10,partialResult:'地铁36分钟，5元。'}));
  const interval=setInterval(()=>{
    if(!fs.existsSync(path.join(dir,'release'))) return;
    clearInterval(interval);
    emit({status:'waiting_user',waitReason:'call_user',partialResult:'地铁36分钟，5元。',summary:'打车还缺报价。'});
  },20);
}
`,{mode:0o700});
  const mobile={enabled:true,device:'test',python,model:'fake',apiBase:'https://invalid.example',apiKeyEnv:'MOCK',
    maxSteps:80,timeoutSec:600,artifactsDir:join(root,'runs'),controlFile:join(root,'control.json')};
  const dir=()=>join(mobile.artifactsDir,readdirSync(mobile.artifactsDir)[0]);
  return {root,mobile,dir};
}
async function eventually(check:()=>unknown){
  for(let i=0;i<200;i++){if(await check())return;await delay(20);}
  assert.fail('condition not reached');
}

test('Live phone checkpoint is visible during execution, scoped to the run, and releases the next task',async()=>{
  const {root,mobile,dir}=fixture();
  const app=await setup({web:{port:0,localAdmin:true},weixin:{enabled:false,tokenSource:'own'},
    approval:{auto:['mobile_task']} as any,mobile:mobile as any});
  const srv=await startWeb(app,0);
  const base=srv.url+'/api/live/';
  const get=async(path:string)=>await (await fetch(base+path)).json() as any;
  const sid=(await get('config')).activeSessionId;
  const tasks=async()=> (await get('sessions/'+sid)).tasks as any[];
  const tool=async(name:string,args:unknown)=> (await (await fetch(base+'tool',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({sessionId:sid,name,arguments:args})})).json() as any).result;
  try{
    await tool('dispatch_task',{goal:'高德地图去广州南站地铁和打车分别多少钱',target:'auto',allowParallel:true});
    await eventually(()=>existsSync(mobile.artifactsDir)&&readdirSync(mobile.artifactsDir).length&&existsSync(join(dir(),'lookup-progress.json')));
    const request=JSON.parse(readFileSync(join(dir(),'request.json'),'utf8'));
    assert.equal(request.timeoutSec,90);
    assert.equal(request.liveLookup,true);
    const first=(await tasks())[0];
    assert.equal(first.state,'running');
    assert.match(first.progress,/阶段结果.*地铁36分钟/);
    const stage=join(dir(),'lookup-progress.json');
    const value=readFileSync(stage,'utf8');
    writeFileSync(stage,JSON.stringify({...JSON.parse(value),runId:'wrong'}));
    assert.doesNotMatch((await tasks())[0].progress,/地铁36分钟/);
    writeFileSync(stage,value);
    writeFileSync(join(dir(),'private-evidence'),'');
    assert.doesNotMatch((await tasks())[0].progress,/地铁36分钟/);
    rmSync(join(dir(),'private-evidence'));
    await tool('dispatch_task',{goal:'在美团查附近的招牌菜',target:'auto',allowParallel:true});
    await eventually(async()=> (await tasks()).some(t=>t.state==='queued'));
    const queued=(await tasks()).find(t=>t.state==='queued');
    assert.match(queued.progress,/队列第 1 位.*估算.*90 秒/);
    app.advance(0.25);
    const during=await tasks();
    assert.equal(during.find(t=>t.state==='queued').timing.queueSec,15);
    assert.equal(during.find(t=>t.state==='running').timing.runSec,15);
    writeFileSync(join(dir(),'release'),'');
    await app.control.idle();
    const end=await tasks();
    assert.equal(end.find(t=>t.id===first.id)?.needsChoice,true);
    assert.equal(app.control.liveLookupProgress(first.id),'');
    assert.match(end.find(t=>t.id!==first.id)?.result,/第二单/);
    assert.equal((await tool('resume_task',{taskId:first.id,text:'仅看已有结果'})).ok,true);
    await app.control.idle();
    assert.match((await tasks()).find(t=>t.id===first.id)?.result,/地铁36分钟/);
    assert.equal(readdirSync(mobile.artifactsDir).length,2);
  } finally {
    if(existsSync(mobile.artifactsDir))for(const entry of readdirSync(mobile.artifactsDir))writeFileSync(join(mobile.artifactsDir,entry,'release'),'');
    await app.control.idle();srv.close();await app.close();rmSync(root,{recursive:true,force:true});
  }
});

test('hard timeout saves only a validated partial from the current read-only lookup', async t=>{
  const {root,mobile,dir}=fixture();
  t.mock.timers.enable({apis:['setTimeout']});
  const req:MobileRequest={...mobile,liveLookup:true,mode:'preview',scenario:'generic_mobile',goal:'地铁和打车',
    appName:'高德地图',expectedPackage:'com.autonavi.minimap',timeoutSec:10};
  try{
    const pending=runMobile(req);
    await eventually(()=>existsSync(join(dir(),'lookup-progress.json')));
    t.mock.timers.tick(30_001);
    const result=await pending;
    assert.equal(result.status,'waiting_user');
    assert.equal(result.waitReason,'call_user');
    assert.equal(result.submitted,false);
    assert.match(result.partialResult!,/地铁36分钟/);
  }finally{t.mock.timers.reset();rmSync(root,{recursive:true,force:true});}
});

test('queue budget pauses only the unstarted lookup and requires an explicit requeue',async()=>{
  const {root,mobile,dir}=fixture();
  const app=await setup({web:{port:0,localAdmin:true},weixin:{enabled:false,tokenSource:'own'},
    approval:{auto:['mobile_task']} as any,mobile:mobile as any});
  const srv=await startWeb(app,0);
  const base=srv.url+'/api/live/';
  const get=async(path:string)=>await (await fetch(base+path)).json() as any;
  const sid=(await get('config')).activeSessionId;
  const tasks=async()=> (await get('sessions/'+sid)).tasks as any[];
  const tool=async(name:string,args:unknown)=> (await (await fetch(base+'tool',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({sessionId:sid,name,arguments:args})})).json() as any).result;
  try{
    await tool('dispatch_task',{goal:'高德地图去广州南站地铁和打车分别多少钱',target:'auto',allowParallel:true});
    await eventually(()=>existsSync(mobile.artifactsDir)&&readdirSync(mobile.artifactsDir).length&&existsSync(join(dir(),'lookup-progress.json')));
    await tool('dispatch_task',{goal:'在美团查附近的招牌菜',target:'auto',allowParallel:true});
    await eventually(async()=> (await tasks()).some(t=>t.state==='queued'));
    app.advance(1.5);
    app.control.wakeDue();
    const paused=(await tasks()).find(t=>t.resumeLabel==='重新排队');
    assert.equal(paused.state,'waiting_user');
    assert.match(paused.progress,/已满90秒/);
    assert.equal(paused.timing.queueSec,90);
    assert.equal(paused.timing.runSec,0);
    writeFileSync(join(dir(),'release'),'');
    await app.control.idle();
    assert.equal(readdirSync(mobile.artifactsDir).length,1);
    assert.equal((await tool('resume_task',{taskId:paused.id,text:'好了'})).ok,false);
    assert.equal((await tool('resume_task',{taskId:paused.id,text:'重新排队'})).ok,true);
    await app.control.idle();
    const done=(await tasks()).find(t=>t.id===paused.id);
    assert.equal(done.state,'done');
    assert.match(done.result,/第二单/);
    assert.equal(done.timing.queueSec,90);
  }finally{
    if(existsSync(mobile.artifactsDir))for(const entry of readdirSync(mobile.artifactsDir))writeFileSync(join(mobile.artifactsDir,entry,'release'),'');
    await app.control.idle();srv.close();await app.close();rmSync(root,{recursive:true,force:true});
  }
});
