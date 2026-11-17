import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {readFileSync} from 'node:fs';
import {setup} from './helpers.ts';
import {startWeb} from '../src/web/server.ts';
import {builtinWorkerPlugin} from '../src/plugins/workers/builtin.ts';

async function fixture() {
 const app=await setup({approval:{auto:true}},[builtinWorkerPlugin({defaultCwd:'/tmp',handoffDir:'/tmp',mobile:{enabled:true,device:'fixture',run:async()=>({status:'incomplete',summary:'未核实4人选项，未提交。',artifactDir:'/fixture',steps:1,device:'fixture',model:'fixture',submitted:false})}} as any)]);
 app.config.mobile.artifactsDir=join(app.fx.root,'mobile','runs');
 const server=await startWeb(app,0,{captureScreen:async()=>Buffer.from('test-png'),deviceBusy:()=>false});
 const request=async(path:string,data?:unknown,headers:Record<string,string>={})=>{const r=await fetch(server.url+'/api/lab/'+path,{method:data?'POST':'GET',headers:{'content-type':'application/json',...headers},body:data?JSON.stringify(data):undefined});return {status:r.status,body:await r.json() as any};};
 return {app,server,request,close:async()=>{await app.control.idle();server.close();await app.close();}};
}

test('本地会话完整运行同一控制链，持久历史/轨迹保留且不发送外部渠道',async()=>{
 const f=await fixture();let external=0;f.app.ctx.channels.set('console',{name:'console',send:async()=>{external++;}});
 try {
  const {body:s}=await f.request('sessions',{});
  const first=await f.request(`sessions/${s.id}/chat`,{text:'在美团测试订位',clientId:'message-001'});assert.equal(first.status,202);
  await f.app.control.idle();
  await f.request(`sessions/${s.id}/chat`,{text:'在美团测试订位',clientId:'message-001'});await f.app.control.idle();
  let view=(await f.request(`sessions/${s.id}`)).body;
  assert.equal(view.messages.filter((m:any)=>m.role==='user').length,1);assert.equal(view.tasks.length,1);assert.equal(external,0);
  assert.ok(view.trace.some((r:any)=>r.name==='worker'&&r.status==='incomplete'));
  assert.match(view.messages.at(-1).text,/未核实4人/);assert.equal(view.capabilities.submitBooking,false);
  const fresh=(await f.request('sessions',{})).body;assert.equal((await f.request(`sessions/${fresh.id}`)).body.messages.length,0);
  f.server.close();const restarted=await startWeb(f.app,0,{captureScreen:async()=>Buffer.from('test'),deviceBusy:()=>false});
  try{view=await (await fetch(`${restarted.url}/api/lab/sessions/${s.id}`)).json();assert.equal(view.messages.filter((m:any)=>m.role==='user').length,1);}finally{restarted.close();}
 }finally{await f.close();}
});

test('快速连续指示按会话顺序路由；新会话看不到其他会话任务或上下文',async()=>{
 const f=await fixture();let release!:()=>void;const gate=new Promise<void>(r=>release=r);const seen:any[]=[];
 f.app.ctx.router={decide:async(e,t,ctx)=>{seen.push({source:e.source,text:e.text,tasks:t,dialogue:ctx.recentDialogue?.()});if(seen.length===1)await gate;return {action:'reply',text:'收到 '+e.text};}};
 try{
  const a=(await f.request('sessions',{})).body.id,b=(await f.request('sessions',{})).body.id;
  await f.request(`sessions/${a}/chat`,{text:'陶陶居万象城',clientId:'message-a1'});
  await f.request(`sessions/${a}/chat`,{text:'五位，17点',clientId:'message-a2'});
  assert.equal(seen.length,1);release();await f.app.control.idle();
  assert.match(JSON.stringify(seen[1].dialogue),/陶陶居万象城/);
  await f.request(`sessions/${b}/chat`,{text:'新任务',clientId:'message-b1'});await f.app.control.idle();
  assert.equal(seen[2].dialogue.length,0);
 }finally{release();await f.close();}
});

test('工作台接管区分暂停中/已停止，限制跨会话审批与非法证据路径',async()=>{
 const f=await fixture();try{
  const id=(await f.request('sessions',{})).body.id;
  const task=f.app.store.createTask(f.app.config.owner.id,'真实执行中','mobile_task','dm');
  assert.equal((await f.request(`sessions/${id}/pause`,{})).body.state,'pausing');
  assert.equal((await f.request(`sessions/${id}/resume`,{})).status,400);
  f.app.store.updateTask(task.id,{state:'failed'});
  assert.equal((await f.request(`sessions/${id}`)).body.phone.state,'paused');
  assert.equal((await f.request(`sessions/${id}/resume`,{})).body.state,'idle');
  assert.equal(JSON.parse(readFileSync(join(f.app.fx.root,'mobile','control.json'),'utf8')).paused,false);
  assert.equal((await f.request(`sessions/${id}/approval`,{approvalId:'foreign',approve:true})).status,400);
  assert.equal((await f.request(`sessions/${id}/chat`,{text:'x',clientId:'message-csrf'},{origin:'https://example.invalid'})).status,403);
  assert.equal((await f.request('evidence/2026-11-17T07-41-08-876Z-4b46859a/request.json')).status,400);
  const screen=await fetch(f.server.url+'/api/lab/screen');assert.equal(screen.status,200);assert.ok(screen.headers.get('x-captured-at'));assert.equal(await screen.text(),'test-png');
 }finally{await f.close();}
});

test('本地任务在回执之前中断，恢复仍只能回本地',async()=>{
 const f=await fixture();let external=0;f.app.ctx.channels.set('console',{name:'console',send:async()=>{external++;}});
 try{
  const send=f.app.control.send.bind(f.app.control);
  f.app.control.send=async()=>{throw new Error('simulated interruption before ack');};
  await assert.rejects(f.app.control.ingest({source:'lab:crash-test',externalId:'crash-event',ownerId:f.app.config.owner.id,senderId:f.app.config.owner.id,kind:'dm',text:'在美团测试订位'}),/interruption/);
  const tasks=f.app.store.activeTasks();assert.equal(tasks.length,1);
  assert.ok(f.app.store.db.prepare('SELECT 1 FROM task_inbox WHERE task_id=?').get(tasks[0].id));
  f.app.control.send=send;await f.app.control.recover();await f.app.control.idle();
  assert.equal(external,0);
  const m:any=f.app.store.db.prepare('SELECT body FROM messages ORDER BY id DESC LIMIT 1').get();assert.equal(JSON.parse(m.body).data.localOnly,true);
 }finally{await f.close();}
});

test('取消不等于停机：未退出的执行器仍阻止人工接管确认',async()=>{
 const f=await fixture();let release!:()=>void;const gate=new Promise<void>(r=>release=r);
 f.app.ctx.workers.set('builtin',{name:'builtin',run:async()=>{await gate;return {status:'done',summary:'finished'};}});
 try{
  const id=(await f.request('sessions',{})).body.id;
  const t=f.app.store.createTask(f.app.config.owner.id,'gated phone worker','mobile_task','dm');f.app.control.dispatch(t.id);
  await f.app.control.command(t.ownerId,{type:'cancel',taskId:t.id,cmdId:'cancel-gated'});
  assert.equal((await f.request(`sessions/${id}/pause`,{})).body.state,'pausing');
  assert.equal((await f.request(`sessions/${id}/resume`,{})).status,400);
  release();await f.app.control.idle();assert.equal((await f.request(`sessions/${id}`)).body.phone.state,'paused');
 }finally{release();await f.close();}
});
