import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {readFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {setup} from './helpers.ts';
import {startWeb} from '../src/web/server.ts';
import {builtinWorkerPlugin} from '../src/plugins/workers/builtin.ts';
import type {MobileOptions, MobileRequest} from '../src/mobile/runtime.ts';

async function fixture(run:MobileOptions['run']=async()=>({status:'incomplete',summary:'未核实4人选项，未提交。',artifactDir:'/fixture',steps:1,device:'fixture',model:'fixture',submitted:false})) {
 const app=await setup({approval:{auto:true}},[builtinWorkerPlugin({defaultCwd:'/tmp',handoffDir:'/tmp',mobile:{enabled:true,device:'fixture',run}} as any)]);
 app.config.mobile.artifactsDir=join(app.fx.root,'mobile','runs');
 const server=await startWeb(app,0,{captureScreen:async()=>Buffer.from('test-png'),deviceBusy:()=>false});
 const request=async(path:string,data?:unknown,headers:Record<string,string>={})=>{const r=await fetch(server.url+'/api/lab/'+path,{method:data?'POST':'GET',headers:{'content-type':'application/json',...headers},body:data?JSON.stringify(data):undefined});return {status:r.status,body:await r.json() as any};};
 return {app,server,request,close:async()=>{await app.control.idle();server.close();await app.close();}};
}

test('工作台展示附近门店，可在原会话按编号只读查排队，过期和跨会话选择被拒绝',async()=>{
 const candidates=[
  {name:'茶楼（公园店）',distance:'300 米',price:'¥65',rating:null},
  {name:'茶楼（南街店）',distance:null,price:'¥80',rating:'4.6'},
 ];
 const queries:MobileRequest[]=[];
 const f=await fixture(async request=>{
  queries.push(request);
  const common={artifactDir:'/fixture',steps:1,device:'fixture',model:'fixture',submitted:false};
  return request.scenario==='nearby_restaurants'
   ? {...common,status:'preview_ready',summary:'附近餐厅',candidates}
   : {...common,status:'incomplete',summary:'页面没有给出等位时间'};
 });
 try{
  const a=(await f.request('sessions',{})).body.id,b=(await f.request('sessions',{})).body.id;
  const url=(s:string)=>`sessions/${s}/chat`;
  await f.request(url(a),{clientId:'lookup-a1',text:'附近的粤菜'});
  await f.app.control.idle();
  const card=(await f.request(`sessions/${a}`)).body.messages.find((m:any)=>m.nearbyCard);
  assert.ok(card?.canSelectNearby);
  assert.deepEqual(card.nearbyCard,{query:'粤菜',candidates});
  assert.equal((await f.request(`sessions/${b}`)).body.messages.length,0);
  const choice={clientId:'select-branch-02',nearbySelection:{taskId:card.taskId,index:2}};
  assert.equal((await f.request(url(b),choice)).status,400);
  assert.equal((await f.request(url(a),{...choice,text:'换一家店并取号'})).status,400);
  assert.equal((await f.request(url(a),{...choice,nearbySelection:{taskId:card.taskId,index:3}})).status,400);
  assert.equal((await f.request(url(a),choice)).status,202);
  await f.app.control.idle();
  assert.deepEqual(queries.map(q=>q.scenario),['nearby_restaurants','meituan_queue']);
  assert.equal(queries[1].queueTarget?.restaurant,candidates[1].name);
  assert.deepEqual(f.app.channel.sent,[]);
  f.app.advance(121);
  assert.equal((await f.request(`sessions/${a}`)).body.messages.find((m:any)=>m.nearbyCard).canSelectNearby,false);
  assert.equal((await f.request(url(a),{...choice,clientId:'expired-branch-02'})).status,400);
 }finally{await f.close();}
});

test('导入的门店卡只读，历史私密值和额外字段不会进入卡片响应',async()=>{
 const f=await fixture();
 try{
  const session=(await f.request('sessions',{})).body.id,owner=f.app.config.owner.id;
  const event=f.app.store.insertEvent({source:'weixin',externalId:'seed-nearby',ownerId:owner,senderId:owner,kind:'dm',text:'附近餐厅'})!;
  f.app.store.db.prepare('UPDATE lab_sessions SET seed_events=? WHERE id=?').run(JSON.stringify([event.id]),session);
  const imported={name:'茶楼（北门店）',price:null,distance:'200 米',rating:null};
  const message=(candidate:unknown,text:string)=>{
   const id=f.app.store.queueMessage(owner,{type:'text',taskId:'task_imported',text,nearbyCard:{query:'餐厅',candidates:[candidate]}});
   f.app.store.markMessage(id,true);
   f.app.store.db.prepare('INSERT INTO execution_trace_messages(message_id,event_id) VALUES (?,?)').run(id,event.id);
   return `m${id}`;
  };
  message(imported,'附近的茶楼');
  const malformedId=message({...imported,privateNote:'synthetic_secret_marker'},'历史原始摘要');
  const privateId=message({...imported,name:'手机号：13900000000'},'手机号：13900000000');
  const snapshot=(await f.request(`sessions/${session}`)).body;
  const cards=snapshot.messages.filter((m:any)=>m.nearbyCard);
  assert.equal(cards.length,1);
  assert.equal(cards[0].imported,true);assert.equal(cards[0].canSelectNearby,false);
  assert.deepEqual(cards[0].nearbyCard.candidates,[imported]);
  assert.equal(snapshot.messages.find((m:any)=>m.id===malformedId).text,'门店清单暂时不可用，请重新查询。');
  assert.match(snapshot.messages.find((m:any)=>m.id===privateId).text,/私密填写/);
  assert.ok(!JSON.stringify(snapshot.messages).includes('synthetic_secret_marker'));
  assert.ok(!JSON.stringify(snapshot.messages).includes('13900000000'));
  assert.equal((await f.request(`sessions/${session}/chat`,{nearbySelection:{taskId:'task_imported',index:1},clientId:'select-imported-1'})).status,400);
 }finally{await f.close();}
});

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
  f.app.store.updateTask(task.id,{state:'running'});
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

test('全局状态显示真实路由及排队请求，其他会话也能看到忙碌；失败后不再显示执行中',async()=>{
 const f=await fixture();let release!:()=>void;const gate=new Promise<void>(r=>release=r);
 f.app.ctx.router={decide:async()=>{await gate;throw new Error('router unavailable');}};
 try{
  const a=(await f.request('sessions',{})).body.id,b=(await f.request('sessions',{})).body.id;
  await f.request(`sessions/${a}/chat`,{text:'查看餐厅',clientId:'status-route-1'});
  await f.request(`sessions/${a}/chat`,{text:'五位',clientId:'status-route-2'});
  let v=(await f.request(`sessions/${b}`)).body;
  assert.equal(v.system.counts.routing,1);assert.equal(v.system.counts.queued,1);
  assert.equal(v.activity.length,0);assert.equal(v.system.activity.length,2);
  assert.equal(v.system.activity[0].sessionId,a);assert.equal(v.system.router.state,'running');
  release();await f.app.control.idle();
  v=(await f.request(`sessions/${a}`)).body;
  assert.equal(v.system.counts.routing,0);assert.equal(v.activity.length,0);
  assert.equal(v.system.router.state,'error');assert.equal(v.system.router.last.reason,'router_error');
  assert.equal(v.system.phone.observation.state,'unknown');
  await fetch(f.server.url+'/api/lab/screen');
  assert.equal((await f.request(`sessions/${a}`)).body.system.phone.observation.state,'observed');
 }finally{release();await f.close();}
});

test('任务卡选择本轮手机步骤；取消后的执行器显示停止中，已退出的旧轨迹不会冒充运行',async()=>{
 const f=await fixture();let release!:()=>void;const gate=new Promise<void>(r=>release=r);
 f.app.ctx.workers.set('builtin',{name:'builtin',run:async()=>{await gate;return {status:'done',summary:'finished'};}});
 try{
  const id=(await f.request('sessions',{})).body.id;
  await f.request(`sessions/${id}/chat`,{text:'在美团测试订位',clientId:'status-worker-1'});
  // Wait only for dispatch, not the deliberately gated worker.
  for(let n=0;n<20&&!f.app.control.activeWorkerTaskIds().length;n++)await new Promise(r=>setTimeout(r,5));
  const taskId=f.app.control.activeWorkerTaskIds()[0];assert.ok(taskId);
  const traceId=f.app.control.trace.lookup(`task:${taskId}`)!;
  const run=join(f.app.config.mobile.artifactsDir,'2026-11-01T01-00-00-000Z-1234abcd');mkdirSync(run,{recursive:true});
  writeFileSync(join(run,'request.json'),JSON.stringify({traceId,apiKey:'must-not-leak'}));
  writeFileSync(join(run,'trajectory.jsonl'),JSON.stringify({stepId:'1',event:'start',name:'get_state',phase:'observe',attempt:2,startedAt:f.app.now().toISOString()}));
  let v=(await f.request(`sessions/${id}`)).body;
  assert.equal(v.activity[0].state,'running');assert.equal(v.activity[0].step.name,'get_state');assert.equal(v.activity[0].step.attempt,2);
  assert.equal(v.system.counts.executing,1);assert.ok(!JSON.stringify(v.system).includes('must-not-leak'));
  await f.app.control.command(f.app.config.owner.id,{type:'cancel',taskId,cmdId:'status-cancel'});
  v=(await f.request(`sessions/${id}`)).body;assert.equal(v.activity[0].state,'stopping');
  assert.equal(v.system.counts.executing,1);
  release();await f.app.control.idle();
  v=(await f.request(`sessions/${id}`)).body;assert.equal(v.activity.length,0);assert.equal(v.system.counts.executing,0);
 }finally{release();await f.close();}
});

test('等待用户独立显示等待起点，不被当作执行；终态保留失败与规则原因',async()=>{
 const f=await fixture();
 f.app.ctx.workers.set('builtin',{name:'builtin',run:async()=>({status:'waiting_user',reason:'question',prompt:'请处理验证码',checkpoint:{humanVerification:true,waitReason:'human_verification'}})});
 try{
  const id=(await f.request('sessions',{})).body.id;
  await f.request(`sessions/${id}/chat`,{text:'在美团测试订位',clientId:'status-wait-1'});await f.app.control.idle();
  const background=f.app.store.createTask(f.app.config.owner.id,'等待后台事件','follow_up','harness');f.app.store.updateTask(background.id,{state:'waiting_event'});
  let v=(await f.request(`sessions/${id}`)).body;
  assert.equal(v.system.counts.executing,0);assert.equal(v.system.counts.waiting,1);assert.equal(v.system.counts.watching,1);
  assert.equal(v.activity[0].state,'waiting_user');assert.equal(v.activity[0].step.name,'answer_wait');
  assert.equal(v.activity[0].waitReason,'human_verification');assert.ok(v.activity[0].waitingSince);
  const taskId=v.activity[0].id;
  f.app.store.updateTask(taskId,{state:'failed',result:'规则阻止'});
  const traceId=f.app.control.trace.lookup(`task:${taskId}`)!;
  f.app.control.trace.end(f.app.control.trace.start(traceId,'worker'),'blocked','policy_rejected');
  v=(await f.request(`sessions/${id}`)).body;
  assert.equal(v.activity.length,0);assert.equal(v.latestTask.state,'blocked');assert.equal(v.latestTask.reason,'policy_rejected');
 }finally{await f.close();}
});

test('私密收件立即屏蔽已缓存的画面与迟到的手机截图',async()=>{
 const app=await setup();
 app.config.mobile.artifactsDir=join(app.fx.root,'mobile','runs');
 let ready!:()=>void,release!:()=>void;
 const started=new Promise<void>(r=>{ready=r;});
 const gate=new Promise<void>(r=>{release=r;});
 const server=await startWeb(app,0,{captureScreen:async()=>{ready();await gate;return Buffer.from('fixture-screen');},deviceBusy:()=>false});
 try{
  const first=fetch(server.url+'/api/lab/screen');
  await started;
  mkdirSync(join(app.fx.root,'mobile'),{recursive:true});
  writeFileSync(join(app.fx.root,'mobile','private-fill.json'),'{}');
  release();
  const result=await first;
  assert.equal(result.status,423);
  assert.ok(!(await result.text()).includes('fixture-screen'));
  assert.equal((await fetch(server.url+'/api/lab/screen')).status,423);
 }finally{release();server.close();await app.close();}
});

test('空闲时截屏用 adb 能认的设备名：无线模式下取网络调试地址，USB 模式下用序列号',async()=>{
 const {adbTarget,phoneScreen}=await import('../src/web/lab.ts');
 const {mkdtempSync,chmodSync,rmSync}=await import('node:fs');const {tmpdir}=await import('node:os');const {execFileSync}=await import('node:child_process');
 assert.equal(adbTarget({device:'http://100.64.0.9:8080',adbSerial:'100.64.0.9:5555'}),'100.64.0.9:5555');
 assert.equal(adbTarget({device:'74061835'}),'74061835');
 // device 是 USB 序列号时，留在配置里的网络调试地址不该抢先
 assert.equal(adbTarget({device:'74061835',adbSerial:'100.64.0.9:5555'}),'74061835');
 assert.equal(adbTarget({device:'http://100.64.0.9:8080'}),'');
 // 假的 adb：把收到的参数记下来，回一张 PNG
 const bin=mkdtempSync(join(tmpdir(),'pa-adb-')),log=join(bin,'args.txt');
 writeFileSync(join(bin,'adb'),`#!/bin/sh\necho "$@" >> "${log}"\nprintf '\\211PNG\\r\\n\\032\\nfake'\n`);chmodSync(join(bin,'adb'),0o755);
 const saved={PATH:process.env.PATH,HOME:process.env.HOME};
 process.env.PATH=bin+':'+saved.PATH;process.env.HOME=bin; // 截屏用的设备锁文件建在 HOME 下，不碰真实的
 const app=await setup({},[]);
 try{
  // 走工作台真正的截屏入口：不注入 captureScreen，由 LocalLab 自己按配置取设备名
  Object.assign(app.config.mobile,{device:'http://100.64.0.9:8080',adbSerial:'100.64.0.9:5555',python:execFileSync('/bin/sh',['-c','command -v python3']).toString().trim(),
   artifactsDir:join(app.fx.root,'mobile','runs')});
  const server=await startWeb(app,0,{deviceBusy:()=>false});
  try{
   const shot=await fetch(server.url+'/api/lab/screen');
   assert.equal(shot.status,200);assert.equal(shot.headers.get('x-screen-source'),'device');
   assert.equal(Buffer.from(await shot.arrayBuffer()).subarray(1,4).toString(),'PNG');
   assert.equal(readFileSync(log,'utf8').trim(),'-s 100.64.0.9:5555 exec-out screencap -p');
   // 「点亮」用同一个设备名
   const id=(await (await fetch(server.url+'/api/lab/sessions',{method:'POST',headers:{'content-type':'application/json'},body:'{}'})).json() as any).id;
   assert.equal((await fetch(`${server.url}/api/lab/sessions/${id}/wake`,{method:'POST',headers:{'content-type':'application/json'},body:'{}'})).status,200);
   assert.equal(readFileSync(log,'utf8').trim().split('\n').at(-1),'-s 100.64.0.9:5555 shell input keyevent KEYCODE_WAKEUP');
  }finally{server.close();}
  // 只有 Portal 地址、没有网络调试地址时，明确说不支持，不把 URL 交给 adb
  writeFileSync(log,'');
  await assert.rejects(phoneScreen(adbTarget({device:'http://100.64.0.9:8080'})),/不支持本地画面读取/);
  await assert.rejects(phoneScreen('-s'),/不支持本地画面读取/);
  assert.equal(readFileSync(log,'utf8'),'');
 }finally{process.env.PATH=saved.PATH;process.env.HOME=saved.HOME;await app.close();rmSync(bin,{recursive:true,force:true});}
});

test('等待卡片仅对非私密验证暂停暴露 App 标签与缩略图，私密 run 严格隐藏', async () => {
  const { mkdirSync } = await import('node:fs');
  const app = await setup({}, []);
  const runPub = '2026-12-09T06-38-42-221Z-ec9eaacd';
  const runPriv = '2026-12-09T06-45-00-000Z-deadbeef';
  const pubDir = join(app.config.mobile.artifactsDir, runPub);
  const privDir = join(app.config.mobile.artifactsDir, runPriv);
  mkdirSync(pubDir, { recursive: true });
  mkdirSync(privDir, { recursive: true });
  writeFileSync(join(pubDir, 'final.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]));
  writeFileSync(join(privDir, 'final.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]));
  writeFileSync(join(privDir, 'private-evidence'), '');

  const server = await startWeb(app, 0, { captureScreen: async () => Buffer.from([]), deviceBusy: () => false });
  try {
    const sess = await (await fetch(server.url + '/api/lab/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json() as any;
    const tPub = app.store.createTask('me', '跨APP比价', 'mobile_task', 'dm');
    const ePub = app.store.insertEvent({ source: `lab:${sess.id}`, externalId: 'e-pub', ownerId: 'me', senderId: 'me', kind: 'dm', text: '比价' })!;
    app.store.setEventStatus(ePub.id, 'delivered', tPub.id);
    app.store.enqueueForTask(tPub.id, ePub.id);
    app.store.updateTask(tPub.id, {
      state: 'waiting_user',
      waitingFor: 'question',
      checkpoint: {
        humanVerification: true,
        waitReason: 'human_verification',
        waitPrompt: '「京东」触发了「京东验证」',
        waitContext: {
          pausedApp: '京东',
          pausedBarrier: '京东验证',
          visitedApps: ['淘宝', '京东'],
          remainingApps: ['拼多多'],
          pausedRunDir: runPub,
          pausedScreenshotFile: 'final.png',
        },
      },
    });

    const tPriv = app.store.createTask('me', '私密页测试', 'mobile_task', 'dm');
    const ePriv = app.store.insertEvent({ source: `lab:${sess.id}`, externalId: 'e-priv', ownerId: 'me', senderId: 'me', kind: 'dm', text: '私密' })!;
    app.store.setEventStatus(ePriv.id, 'delivered', tPriv.id);
    app.store.enqueueForTask(tPriv.id, ePriv.id);
    app.store.updateTask(tPriv.id, {
      state: 'waiting_user',
      waitingFor: 'question',
      checkpoint: {
        humanVerification: false,
        waitReason: 'private_input',
        waitContext: {
          pausedApp: '不该泄露',
          pausedBarrier: '密码页',
          pausedRunDir: runPriv,
          pausedScreenshotFile: 'final.png',
        },
      },
    });

    const state = await (await fetch(`${server.url}/api/lab/sessions/${encodeURIComponent(sess.id)}`)).json() as any;
    const pubItem = state.timeline?.find((x: any) => x.task?.id === tPub.id)?.task;
    const privItem = state.inbox?.find((x: any) => x.id === tPriv.id);
    const pubInbox = state.inbox?.find((x: any) => x.id === tPub.id);
    assert.ok(pubItem && pubInbox && privItem, 'expected waiting items in timeline and inbox');
    assert.equal(pubItem.pausedApp, '京东');
    assert.equal(pubItem.pausedBarrier, '京东验证');
    assert.equal(pubItem.waitImage, `/api/lab/evidence/${runPub}/final.png`);
    assert.equal(pubInbox.pausedApp, '京东');
    assert.equal(privItem.pausedApp, undefined);
    assert.equal(privItem.pausedBarrier, undefined);
    assert.equal(privItem.waitImage, undefined);
  } finally {
    server.close();
    await app.close();
  }
});

test('跨 App orchestrate 运行手机步骤时同步投影工作台进度、步数、手机占用与 runtimeState', async () => {
  const f = await fixture();
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  f.app.ctx.router = {
    decide: async () => ({
      action: 'new_task',
      kind: 'orchestrate',
      title: '小红书+高德查路线',
      args: {
        goal: '先查餐厅再查高德打车',
        steps: [
          { title: '小红书搜店', tool: 'mobile_task', args: { appName: '小红书', goal: '搜粤菜' } },
          { title: '高德打车预估', tool: 'mobile_task', args: { appName: '高德地图', goal: '查打车预估' } },
        ],
      },
    }),
  };
  f.app.ctx.workers.set('builtin', {
    name: 'builtin',
    run: async () => {
      await gate;
      return { status: 'done', summary: '已完成跨 App 任务' };
    },
  });
  try {
    const id = (await f.request('sessions', {})).body.id;
    assert.equal((await f.request(`sessions/${id}/chat`, { text: '查餐厅再算打车', clientId: 'orch-progress-1' })).status, 202);
    for (let n = 0; n < 30 && !f.app.control.activeWorkerTaskIds().length; n++) await new Promise(r => setTimeout(r, 5));
    const taskId = f.app.control.activeWorkerTaskIds()[0];
    assert.ok(taskId);
    const traceId = f.app.control.trace.lookup(`task:${taskId}`)!;
    const runName = '2026-12-27T12-33-43-505Z-172c9d64';
    const runDir = join(f.app.config.mobile.artifactsDir, runName);
    mkdirSync(runDir, { recursive: true });
    const nowIso = f.app.now().toISOString();
    writeFileSync(join(runDir, 'request.json'), JSON.stringify({ traceId }));
    writeFileSync(join(runDir, 'trajectory.jsonl'), [
      JSON.stringify({ runId: traceId, stepId: '0', event: 'start', name: 'agent_run', phase: 'orchestration', startedAt: nowIso }),
      JSON.stringify({ runId: traceId, stepId: '1', event: 'end', name: 'inference_attempt', phase: 'model', startedAt: nowIso, durationMs: 500, status: 'success' }),
      JSON.stringify({ runId: traceId, stepId: '2', event: 'start', name: 'inference_attempt', phase: 'model', startedAt: nowIso }),
    ].join('\n') + '\n');
    writeFileSync(join(runDir, 'runner.log'), 'PA_PROGRESS 正在打开：高德地图\nPA_PROGRESS 点击：打车预估\n');
    const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from('orch-frame')]);
    writeFileSync(join(runDir, '001-step.png'), png);

    // ?view=workspace 必须投影出 orchestrate 的实时步数与最新进度
    const ws = (await f.request(`sessions/${id}?view=workspace`)).body;
    const item = ws.timeline.find((x: any) => x.kind === 'task' && x.task.id === taskId)?.task;
    assert.ok(item);
    assert.equal(item.state, 'running');
    assert.equal(item.stepCount, 2);
    assert.equal(item.progress, '点击：打车预估');

    // phoneState 与 runtimeState.activeMobileTasks 均识别 orchestrate 占用手机
    assert.equal(ws.phone.occupancy, 'pa');
    assert.ok(ws.phone.busy.some((t: any) => t.id === taskId));
    const rt = f.app.control.routerContext().runtimeState?.();
    assert.ok(rt?.activeMobileTasks.some(t => t.id === taskId));

    // workerScreen 也能读到 orchestrate 运行中的截图
    const shot = await fetch(f.server.url + '/api/lab/screen');
    assert.equal(shot.status, 200);
    assert.equal(shot.headers.get('x-screen-source'), 'worker');
    assert.ok(Buffer.from(await shot.arrayBuffer()).equals(png));
  } finally {
    release();
    await f.close();
  }
});

test('纯 Portal 免 ADB 模式下 /api/lab/screen 直取虚拟屏实时画面不被锁 409，失败回退 workerScreen，/wake 优雅返回', async () => {
  const app = await setup({ approval: { auto: true } }, []);
  app.config.mobile.enabled = true;
  app.config.mobile.device = 'http://192.168.31.192:8080';
  app.config.mobile.virtualDisplay = true;
  app.config.mobile.virtualDisplayBackend = 'portal';
  app.config.mobile.adbSerial = undefined;
  app.config.mobile.artifactsDir = join(app.fx.root, 'mobile', 'runs');

  const livePng = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from('vd-live')]);
  const workerPng = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from('vd-worker')]);
  let failCapture = false;
  let captureCalls = 0;
  let wakeCalls = 0;
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });

  app.ctx.router = {
    decide: async () => ({ action: 'new_task', kind: 'mobile_task', title: '查高德', args: { appName: '高德地图', goal: '查路线' } }),
  };
  app.ctx.workers.set('builtin', {
    name: 'builtin',
    run: async () => { await gate; return { status: 'done', summary: '完成' }; },
  });

  const server = await startWeb(app, 0, {
    deviceBusy: () => true, // 即使设备锁被占用，Portal 虚拟屏截屏也不应被拦回 409
    captureScreen: async () => {
      captureCalls++;
      if (failCapture) throw new Error('portal screenshot error');
      return livePng;
    },
    wakeScreen: async () => {
      wakeCalls++;
      return { awakeRequested: true, virtualDisplay: true, message: '后台虚拟屏运行中，无需点亮主屏' };
    },
  });

  try {
    const sess = await (await fetch(server.url + '/api/lab/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json() as any;
    await fetch(`${server.url}/api/lab/sessions/${sess.id}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '查高德路线', clientId: 'portal-vd-screen-1' }),
    });
    for (let n = 0; n < 30 && !app.control.activeWorkerTaskIds().length; n++) await new Promise(r => setTimeout(r, 5));
    const taskId = app.control.activeWorkerTaskIds()[0];
    const traceId = app.control.trace.lookup(`task:${taskId}`)!;
    const runName = '2026-12-27T12-40-00-000Z-abcdef12';
    const runDir = join(app.config.mobile.artifactsDir, runName);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, 'request.json'), JSON.stringify({ traceId }));
    writeFileSync(join(runDir, 'trajectory.jsonl'), JSON.stringify({ stepId: '1', event: 'start', name: 'get_state', phase: 'observe', startedAt: app.now().toISOString() }) + '\n');
    writeFileSync(join(runDir, '001-step.png'), workerPng);

    // 1. 优先拿 Portal 实时画面（不因 deviceBusy=true 返回 409）
    const liveRes = await fetch(server.url + '/api/lab/screen');
    assert.equal(liveRes.status, 200);
    assert.equal(liveRes.headers.get('x-screen-source'), 'device');
    assert.ok(Buffer.from(await liveRes.arrayBuffer()).equals(livePng));
    assert.equal(captureCalls, 1);

    // 2. /wake 在免 ADB Portal 模式下返回虚拟屏友好提示并清空缓存
    const wakeRes = await fetch(`${server.url}/api/lab/sessions/${sess.id}/wake`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(wakeRes.status, 200);
    const wakeBody = await wakeRes.json() as any;
    assert.equal(wakeBody.awakeRequested, true);
    assert.equal(wakeBody.virtualDisplay, true);
    assert.equal(wakeBody.message, '后台虚拟屏运行中，无需点亮主屏');
    assert.equal(wakeCalls, 1);

    // 3. Portal 截屏失败时回退 workerScreen()
    failCapture = true;
    const fbRes = await fetch(server.url + '/api/lab/screen');
    assert.equal(fbRes.status, 200);
    assert.equal(fbRes.headers.get('x-screen-source'), 'worker');
    assert.ok(Buffer.from(await fbRes.arrayBuffer()).equals(workerPng));

    // 4. 人工暂停闸门仍严格拦截返回 423
    await fetch(`${server.url}/api/lab/sessions/${sess.id}/pause`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal((await fetch(server.url + '/api/lab/screen')).status, 423);
  } finally {
    release();
    server.close();
    await app.control.idle();
    await app.close();
  }
});

test('/lab 本地回执与微信发件箱失败重试解耦，且 15 秒内同会话在途重复文本防重提交', async () => {
  const f = await fixture();
  let externalCalls = 0;
  f.app.ctx.channels.set('console', {
    name: 'console',
    send: async () => {
      externalCalls++;
      await new Promise(r => setTimeout(r, 800));
      throw new Error('simulated weixin ret=-2 prepare failed');
    },
  });
  let routeCalls = 0;
  let releaseRoute!: () => void;
  let holdRoute = false;
  const routeGate = new Promise<void>(r => { releaseRoute = r; });
  f.app.ctx.router = {
    decide: async (e) => {
      routeCalls++;
      if (holdRoute) await routeGate;
      return { action: 'reply', text: `已收到：${e.text}` };
    },
  };
  try {
    // 预先塞入一条待重试的外部发件箱消息（模拟微信发件箱异常积压）
    f.app.store.queueMessage(f.app.config.owner.id, { type: 'text', text: '历史微信积压消息' });

    const id = (await f.request('sessions', {})).body.id;
    const t0 = Date.now();
    const r1 = await f.request(`sessions/${id}/chat`, { text: '查广州粤菜', clientId: 'decouple-msg-01' });
    assert.equal(r1.status, 202);
    await f.app.control.idle();
    const elapsed = Date.now() - t0;

    // 本地 /lab 路由与回执未触发外部渠道重试，毫秒级完成
    assert.equal(externalCalls, 0);
    assert.ok(elapsed < 500, `expected local reply not blocked by external outbox, got ${elapsed}ms`);
    assert.equal(routeCalls, 1);

    // 在途路由期间，15 秒内同会话发完全相同文本（即便 clientId 不同）自动防重
    holdRoute = true;
    const r2 = await f.request(`sessions/${id}/chat`, { text: '小红书查粤菜+高德打车', clientId: 'decouple-msg-02' });
    assert.equal(r2.status, 202);
    f.app.advance(0.1); // 6 秒后用户再次提交相同指令
    const dup = await f.request(`sessions/${id}/chat`, { text: '小红书查粤菜+高德打车', clientId: 'decouple-msg-03' });
    assert.equal(dup.status, 202);
    assert.equal(dup.body.deduplicated, true);
    releaseRoute();
    await f.app.control.idle();
    assert.equal(routeCalls, 2);

    // 超过 15 秒后再发相同文本允许正常执行
    holdRoute = false;
    f.app.advance(0.3); // 再过 18 秒（累计 24 秒 > 15 秒）
    const r4 = await f.request(`sessions/${id}/chat`, { text: '小红书查粤菜+高德打车', clientId: 'decouple-msg-04' });
    assert.equal(r4.status, 202);
    assert.equal(r4.body.deduplicated, undefined);
    await f.app.control.idle();
    assert.equal(routeCalls, 3);
  } finally {
    releaseRoute();
    await f.close();
  }
});
