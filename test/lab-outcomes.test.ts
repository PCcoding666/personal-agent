import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setup, dm } from './helpers.ts';
import { taskDisplayState } from '../src/control/store.ts';
import { frameHash, previewTarget, type Preview } from '../src/control/mobile-preview.ts';
import { labEndState, labTaskWait } from '../src/web/lab-status.ts';
import { followUpOptions } from '../src/control/follow-ups.ts';
import { startWeb } from '../src/web/server.ts';
import { builtinWorkerPlugin } from '../src/plugins/workers/builtin.ts';
import { DEFAULT_COMPUTER_OPTIONS, type ComputerLike } from '../src/computer/remote.ts';

type Fixture = Awaited<ReturnType<typeof setup>>;
function gate() {
  let resolve!:()=>void;
  const promise=new Promise<void>(done=>{resolve=done;});
  return {promise,resolve};
}
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

async function workspace(app:Fixture) {
  const server = await startWeb(app,0,{captureScreen:async()=>{throw new Error('no device');},deviceBusy:()=>false});
  const post = (path:string, body:object) => fetch(server.url+path,{method:'POST',body:JSON.stringify(body)});
  const read = async (path:string) => (await fetch(server.url+path)).json() as Promise<any>;
  const session = (await (await post('/api/lab/sessions',{})).json() as any).id;
  const path = '/api/lab/sessions/'+session;
  function add(kind:string,title:string) {
    const task=app.store.createTask('me',title,kind,'dm');
    const origin=app.store.insertEvent({...dm(title),source:'lab:'+session})!;
    app.store.setEventStatus(origin.id,'delivered',task.id);
    app.store.enqueueForTask(task.id,origin.id);
    return task.id;
  }
  return {add,post,read,path,close:server.close};
}

test('审批只使用当前预览，保护或错配后不能放行。拒绝直接终结，历史和筛选不报完成',async()=>{
  const app=await setup(), w=await workspace(app);
  try {
    const id=w.add('mobile_task','加购'), traceId=app.control.trace.id('task:'+id);
    const run='2026-12-10T02-00-00-000Z-1234abcd';
    app.config.mobile.artifactsDir=join(app.fx.root,'runs');
    const dir=join(app.config.mobile.artifactsDir,run);
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,'final.png'),png);
    const approvalId=app.store.createApproval(id,'me','确认加购',{},60_000);
    const previewResult:Preview={writeAction:'add_to_cart',runDirName:run,screenshotFile:'final.png',summary:'一盒牛奶'};
    const args={writeAction:'add_to_cart'};
    previewResult.frameHash=frameHash(app.config.mobile,previewResult,traceId);
    previewResult.targetHash=previewTarget({args,traceId},app.config.mobile,previewResult);
    const task=app.store.updateTask(id,{state:'waiting_user',waitingFor:'approval:'+approvalId,
      checkpoint:{args,traceId,commitApprovalId:approvalId,previewResult}});
    const wait=()=>labTaskWait(app,task)!;
    writeFileSync(join(dir,'request.json'),JSON.stringify({traceId:'another'}));
    assert.equal(wait().waitImage,undefined);
    writeFileSync(join(dir,'request.json'),JSON.stringify({traceId}));
    assert.equal(wait().waitImage,'/api/lab/evidence/'+run+'/final.png');
    assert.equal(wait().actionLabel,'加入购物车');
    assert.equal(wait().requiresPreview,true);
    writeFileSync(join(dir,'private-evidence'),'');
    assert.equal(wait().waitImage,undefined);
    assert.equal((await w.post(w.path+'/approval',{approvalId,approve:true})).ok,false);
    assert.equal(app.store.getApproval(approvalId)?.state,'pending');
    let runs=0;
    app.ctx.workers.set('builtin',{name:'builtin',async run(){runs++;throw new Error('should not run');}});
    assert.ok((await w.post(w.path+'/approval',{approvalId,approve:false})).ok);
    await app.control.idle();
    assert.equal(runs,0);
    const status=(await w.read(w.path)).latestTask;
    assert.equal(status.rawState,'done');
    assert.equal(status.state,'rejected');
    assert.match(status.result,/未加入购物车/);
    assert.equal((await w.read('/api/tasks?state=done')).total,0);
    assert.equal((await w.read('/api/tasks?state=rejected')).tasks[0].displayState,'rejected');
    assert.equal((await w.read('/api/tasks/'+id)).task.displayState,'rejected');
  } finally {w.close();await app.close();}
});

test('旧数据仅在有同一任务拒绝记录时标记拒绝，云端取消缺少回执不标记已停止',async()=>{
  const app=await setup();
  try {
    const task=app.store.createTask('me','加购','mobile_task');
    const done=app.store.updateTask(task.id,{state:'done',result:'已按你的要求取消「加购」。'});
    assert.equal(taskDisplayState(app.store.db,done),'unknown');
    const approval=app.store.createApproval(task.id,'me','确认加购',{},60_000);
    app.store.decideApproval(approval,false);
    assert.equal(taskDisplayState(app.store.db,done),'rejected');
    const cloud=app.store.createTask('me','云端任务','computer_task');
    assert.equal(taskDisplayState(app.store.db,app.store.updateTask(cloud.id,{state:'cancelled'})),'unknown');
    assert.equal(app.store.pendingStops('me').length,0);
  } finally {await app.close();}
});

test('停止未确认跨重启保留，错配和断线保持待核实，后续只读查询不重新提交、不再次停止',async()=>{
  const root=mkdtempSync(join(tmpdir(),'pa-stop-')), dbPath=join(root,'tasks.db');
  let stops=0, reads=0;
  const run={id:'run_123456789123',status:'running',idempotencyKey:''};
  const computer={
    opts:{...DEFAULT_COMPUTER_OPTIONS,enabled:true,name:'云电脑'},
    async client(){return {
      async stop(){stops++;return {run,confirmed:false};},
      async run(id:string){reads++;assert.equal(id,run.id);if(reads===1)throw new Error('offline');return run;},
    };},
  } as unknown as ComputerLike;
  const open=()=>setup({dbPath},[builtinWorkerPlugin({defaultCwd:root,handoffDir:root,computer:{computer,workbenchUrl:()=>''}})]);
  let app=await open();
  try {
    const task=app.store.createTask('me','查云端状态','computer_task','dm');
    run.idempotencyKey='task:'+task.id;
    app.store.updateTask(task.id,{state:'waiting_event',checkpoint:{runId:run.id}});
    await app.control.command('me',{type:'cancel',taskId:task.id,cmdId:'cancel'});
    assert.equal(app.store.getTask(task.id)?.outcome,'stop_pending');
    assert.equal(app.store.activeTasks().length,0);
    await app.close();
    app=await open();
    assert.equal(app.store.pendingStops('me')[0].id,task.id);
    assert.equal(app.store.pendingStops('other').length,0);
    assert.ok('error' in await app.control.checkStop('other',task.id));
    assert.equal(reads,0);
    await app.control.checkStop('me',task.id);
    assert.equal(app.store.getTask(task.id)?.outcome,'stop_pending');
    run.status='stopped';run.idempotencyKey='task:other';
    await app.control.checkStop('me',task.id);
    assert.equal(app.store.getTask(task.id)?.outcome,'stop_pending');
    run.idempotencyKey='task:'+task.id;
    app.advance(1);app.control.wakeDue();app.control.wakeDue();await app.control.idle();
    assert.equal(app.store.getTask(task.id)?.outcome,'stopped');
    assert.equal(app.store.getTask(task.id)?.state,'cancelled');
    assert.equal(app.store.pendingStops('me').length,0);
    await app.control.checkStop('me',task.id);
    assert.equal(stops,1);assert.equal(reads,3);
  } finally {await app.close();rmSync(root,{recursive:true,force:true});}
});

test('归还设备、自由对话、错误答案均不确认手机验证，指定当前等待才恢复一次',async()=>{
  const app=await setup(), w=await workspace(app);
  try {
    app.config.mobile.controlFile=join(app.fx.root,'control.json');
    const id=w.add('mobile_task','验证账户');
    const task=app.store.updateTask(id,{state:'waiting_user',waitingFor:'question',
      checkpoint:{humanVerification:true,waitReason:'human_verification',waitPrompt:'请登录',waitContext:{pausedApp:'测试'}}});
    const waitToken=labTaskWait(app,task)!.waitToken;
    let runs=0;
    app.ctx.workers.set('builtin',{name:'builtin',async run(current){
      runs++;assert.deepEqual(current.checkpoint,{humanVerification:false,humanResumeAttempt:1});
      return {status:'done',summary:'已恢复'};
    }});
    await w.post(w.path+'/resume',{});
    await w.post(w.path+'/chat',{text:'好了',clientId:'ordinary-chat'});
    await app.control.idle();
    assert.equal((await app.control.command('me',{type:'answer',cmdId:'wrong',taskId:id,text:'再说一遍'})).outcome,'error');
    assert.equal((await w.post(w.path+'/answer',{taskId:id,text:'好了',waitToken:'old'})).ok,false);
    assert.equal(app.store.getTask(id)?.state,'waiting_user');
    assert.equal(runs,0);
    assert.ok((await w.post(w.path+'/answer',{taskId:id,text:'好了',waitToken})).ok);
    await app.control.idle();
    assert.equal(runs,1);
    assert.equal(app.store.getTask(id)?.state,'done');
    assert.equal((await w.post(w.path+'/answer',{taskId:id,text:'好了',waitToken})).ok,false);
  } finally {w.close();await app.close();}
});

test('历史受限写入未收到回执，覆盖失败追踪并阻断重试',async()=>{
  const app=await setup();
  try {
    const task=app.store.createTask('me','加购','mobile_task');
    const id=app.control.trace.id('task:'+task.id);
    app.control.trace.end(app.control.trace.start(id,'worker'),'incomplete');
    const action=app.store.prepareAction(task.id,'mobile_commit_action','key');
    app.store.setActionState(action.id,'unknown');
    const failed=app.store.updateTask(task.id,{state:'failed'});
    const state=labEndState(app,failed);
    assert.equal(state,'unknown');
    assert.deepEqual(followUpOptions({...task,state},task.title,{computer:true,mobile:true,harness:true,followedUp:false,depth:0}),[]);
    // Simulate a crash before the task was closed. Even a changed plan cannot start another action.
    let runs=0;
    app.ctx.workers.set('builtin',{name:'builtin',async run(){runs++;throw new Error('must not run');}});
    app.store.updateTask(task.id,{state:'running'});
    await app.control.recover();await app.control.idle();
    assert.equal(runs,0);
    assert.equal(app.store.getTask(task.id)?.outcome,'unknown');
  } finally {await app.close();}
});

test('首次编排提交尚未返回时，按任务键停止云端，迟到响应不会触发备选或下一步',async()=>{
  const started=gate(), release=gate();
  const calls:string[]=[];
  const computer={
    opts:{...DEFAULT_COMPUTER_OPTIONS,enabled:true,name:'模拟云端'},
    async client(){return {
      async submit(){calls.push('submit');started.resolve();await release.promise;return {run:{id:'run_123'}};},
      async stopByKey(key:string){calls.push(key);return {run:{id:'run_123',status:'running'},confirmed:false};},
      async events(){calls.push('events');throw new Error('already cancelled');},
    };},
  } as unknown as ComputerLike;
  const app=await setup({approval:{auto:true}},[builtinWorkerPlugin({defaultCwd:'/tmp',handoffDir:'/tmp',computer:{computer}})]);
  try {
    const id=app.store.createTask('me','多步查询','orchestrate','dm').id;
    const step={tool:'computer_task',args:{goal:'查询'}};
    app.store.updateTask(id,{checkpoint:{args:{steps:[{...step,fallback:step},step]}}});
    app.control.dispatch(id);await started.promise;
    const cp=app.store.getTask(id)!.checkpoint as any;
    assert.equal(cp.activeTool,'computer_task');assert.equal(cp.subCheckpoint.args.goal,'查询');
    await app.control.command('me',{type:'cancel',taskId:id,cmdId:'cancel'});
    release.resolve();await app.control.idle();
    assert.deepEqual(calls,['submit','task:'+id+':0:step_1']);
    assert.equal(app.store.pendingStops('me')[0]?.id,id);
  } finally {release.resolve();await app.close();}
});

test('审批前及提交过程中不能用补充指令把 A 加购改为 B 预订，回执丢失不再写入',async()=>{
  const app=await setup({approval:{auto:true,writeAuto:false}}); // 关闭写入免审批，验证写入人工审批机制
  const started=gate(),release=gate();
  try {
    const dir=join(app.fx.root,'runs'), artifactDir=join(dir,'2026-12-10T02-00-00-000Z-1234abcd');
    mkdirSync(artifactDir,{recursive:true});writeFileSync(join(artifactDir,'final.png'),png);
    const calls:string[]=[];
    Object.assign(app.config.mobile,{device:'fixture',enabled:true,artifactsDir:dir});
    await app.ctx.use(builtinWorkerPlugin({defaultCwd:app.fx.root,handoffDir:app.fx.root,mobile:{
      ...app.config.mobile,run:async req=>{
        calls.push(req.mode+' '+req.goal);
        if(req.mode==='preview')return {status:'preview_ready',summary:'A 店牛奶',artifactDir,steps:1,device:'fixture',model:'fixture',submitted:false};
        started.resolve();await release.promise;
        throw new Error('lost receipt');
      },
    }}));
    const args={scenario:'generic_mobile',appName:'测试',goal:'A 店加购',writeAction:'add_to_cart'};
    const id=app.store.createTask('me','加购','mobile_task','dm').id;
    app.store.updateTask(id,{checkpoint:{args}});
    app.ctx.router={async decide(){return {action:'append',taskId:id,args:{goal:'B 店预订',writeAction:'free_booking'}};}};
    app.control.dispatch(id);await app.control.idle();
    const cp=app.store.getTask(id)!.checkpoint as any;
    assert.ok(cp.commitApprovalId);
    await app.control.ingest(dm('改成 B 店预订'));
    assert.deepEqual((app.store.getTask(id)!.checkpoint as any).args,args);
    assert.match(app.last()!.text,/没有生效/);
    const approve=()=>app.control.command('me',{type:'approval',approvalId:cp.commitApprovalId,approve:true,cmdId:'decide'});
    for(const bad of [
      {...cp,args:{...args,goal:'B 店加购'}},
      {...cp,args:{...args,writeAction:'free_booking'}},
      {...cp,previewResult:{...cp.previewResult,runDirName:undefined,screenshotFile:undefined}},
    ]){
      app.store.updateTask(id,{checkpoint:bad});
      assert.equal((await approve()).outcome,'error');
      assert.equal(app.store.getApproval(cp.commitApprovalId)?.state,'pending');
    }
    app.store.updateTask(id,{checkpoint:cp});
    assert.equal((await approve()).outcome,'routed');
    await started.promise;
    await app.control.ingest(dm('执行时改成 B 店预订'));
    release.resolve();await app.control.idle();
    assert.deepEqual(calls,['preview A 店加购','commit_action A 店加购']);
    assert.equal(app.store.getTask(id)?.outcome,'unknown');
    assert.equal((await approve()).outcome,'error');
  } finally {release.resolve();await app.close();}
});

test('模型自报成功但没有点击记录时不假称加购或预订，允许已到达结算预览页',async()=>{
  const app=await setup({approval:{auto:true,writeAuto:false}}); // 关闭写入免审批，验证写入人工审批机制
  try {
    const dir=join(app.fx.root,'runs'),artifactDir=join(dir,'2026-12-10T02-00-00-000Z-1234abcd');
    mkdirSync(artifactDir,{recursive:true});writeFileSync(join(artifactDir,'final.png'),png);
    Object.assign(app.config.mobile,{device:'fixture',enabled:true,artifactsDir:dir});
    let commits=0;
    await app.ctx.use(builtinWorkerPlugin({defaultCwd:app.fx.root,handoffDir:app.fx.root,mobile:{
      ...app.config.mobile,run:async req=>{
        if(req.mode==='commit_action')commits++;
        return {status:req.mode==='preview'?'preview_ready':'action_completed',writeAction:req.writeAction,
          summary:'仅查看未操作',artifactDir,steps:1,model:'fixture',device:'fixture',submitted:false};
      },
    }}));
    for (const writeAction of ['add_to_cart','free_booking','checkout_preview']) {
      const id=app.store.createTask('me','操作','mobile_task','dm').id;
      app.store.updateTask(id,{checkpoint:{args:{scenario:'generic_mobile',appName:'测试',goal:'操作',writeAction}}});
      app.control.dispatch(id);await app.control.idle();
      const approvalId=(app.store.getTask(id)!.checkpoint as any).commitApprovalId;
      await app.control.command('me',{type:'approval',approvalId,approve:true,cmdId:id});
      await app.control.idle();
      const task=app.store.getTask(id)!;
      assert.equal(labEndState(app,task),writeAction==='checkout_preview'?'done':'unknown');
      if(writeAction!=='checkout_preview'){
        assert.doesNotMatch(task.result!,/已完成/);
        assert.equal(app.store.hasUncertainWrite(id),true);
      }
    }
    assert.equal(commits,3);
  } finally {await app.close();}
});

for (const receipt of ['unknown','committed']) {
  test('加购发出后取消，提示核对并保留迟到的动作状态 '+receipt,async()=>{
    const app=await setup({approval:{auto:true,writeAuto:false}}); // 关闭写入免审批，验证写入人工审批机制
    const started=gate(), release=gate();
    try {
      const dir=join(app.fx.root,'runs'),artifactDir=join(dir,'2026-12-10T02-00-00-000Z-1234abcd');
      mkdirSync(artifactDir,{recursive:true});writeFileSync(join(artifactDir,'final.png'),png);
      Object.assign(app.config.mobile,{device:'fixture',enabled:true,artifactsDir:dir});
      await app.ctx.use(builtinWorkerPlugin({defaultCwd:app.fx.root,handoffDir:app.fx.root,mobile:{
        ...app.config.mobile,run:async req=>{
          const result={artifactDir,steps:1,model:'fixture',device:'fixture',summary:'一盒牛奶'};
          if(req.mode==='preview')return {...result,status:'preview_ready',submitted:false};
          started.resolve();await release.promise;
          if(receipt==='unknown')throw new Error('lost receipt');
          return {...result,status:'action_completed',writeAction:req.writeAction,submitted:true};
        },
      }}));
      const id=app.store.createTask('me','加购','mobile_task','dm').id;
      const args={scenario:'generic_mobile',appName:'测试',goal:'一盒牛奶',writeAction:'add_to_cart'};
      app.store.updateTask(id,{checkpoint:{args}});
      app.control.dispatch(id);await app.control.idle();
      const approvalId=(app.store.getTask(id)!.checkpoint as any).commitApprovalId;
      await app.control.command('me',{type:'approval',approvalId,approve:true,cmdId:'approve'});
      await started.promise;
      await app.control.command('me',{type:'cancel',taskId:id,cmdId:'cancel'});
      assert.match(app.last()!.text,/已停止后续步骤.*请在手机核对/);
      assert.doesNotMatch(app.last()!.text,/已取消任务/);
      release.resolve();await app.control.idle();
      const task=app.store.getTask(id)!;
      assert.equal(task.state,'cancelled');assert.equal(labEndState(app,task),'unknown');
      assert.match(task.result!,/请在手机核对/);
      assert.equal(app.store.db.prepare("SELECT state FROM actions WHERE task_id=? AND kind='mobile_commit_action'").get(id)?.state,receipt);
      const legacy=app.store.updateTask(id,{outcome:undefined});
      assert.equal(labEndState(app,legacy),'unknown');
    } finally {release.resolve();await app.close();}
  });
}

test('手机验证中的编排独占设备，另一编排从公开查询转入手机时也排队',async()=>{
  const calls:string[]=[];
  const app=await setup({approval:{auto:true}});
  try {
    await app.ctx.use(builtinWorkerPlugin({defaultCwd:app.fx.root,handoffDir:app.fx.root,
      publicLookup:async()=>({text:'公开结果',complete:true,sources:['https://example.com/']}),
      mobile:{...app.config.mobile,device:'fixture',enabled:true,run:async req=>{
        calls.push(req.goal[0]);
        return {status:req.goal.startsWith('A')?'waiting_user':'preview_ready',waitReason:'human_verification',
          summary:'检查',artifactDir:app.fx.root,steps:1,model:'fixture',device:'fixture',submitted:false};
      }},
    }));
    const mobile=(goal:string)=>({tool:'mobile_task',args:{scenario:'generic_mobile',appName:'测试',goal}});
    const a=app.store.createTask('me','验证','orchestrate','dm').id;
    app.store.updateTask(a,{checkpoint:{args:{steps:[mobile('A')]}}});
    app.control.dispatch(a);await app.control.idle();
    const b=app.store.createTask('me','查询','orchestrate','dm').id;
    app.store.updateTask(b,{checkpoint:{args:{steps:[{tool:'public_lookup',args:{query:'查询'}},mobile('B')]}}});
    app.control.dispatch(b);await app.control.idle();
    const c=app.store.createTask('me','手机','mobile_task','dm').id;
    app.store.updateTask(c,{checkpoint:{args:mobile('C').args}});
    app.control.dispatch(c);await app.control.idle();
    assert.deepEqual(calls,['A']);
    assert.equal(app.store.getTask(b)?.waitingFor,'mobile_user_wait');
    assert.equal(app.store.getTask(c)?.waitingFor,'mobile_user_wait');
    await app.control.command('me',{type:'cancel',taskId:a,cmdId:'cancel'});
    await app.control.idle();
    assert.deepEqual(calls,['A','B','C']);
  } finally {await app.close();}
});

test('云电脑首次审批前取消不访问云端，不残留待确认记录',async()=>{
  const app=await setup();
  try {
    let calls=0;
    app.ctx.workers.set('builtin',{name:'builtin',async run(){throw new Error('never started');},async cancel(){calls++;throw new Error('offline');}});
    const id=app.store.createTask('me','待审批','computer_task','dm').id;
    const approval=app.store.createApproval(id,'me','云端审批',{},60_000);
    app.store.updateTask(id,{state:'waiting_user',waitingFor:'approval:'+approval});
    await app.control.command('me',{type:'cancel',taskId:id,cmdId:'cancel'});
    assert.equal(calls,0);
    assert.equal(app.store.pendingStops('me').length,0);
    assert.equal(app.store.getTask(id)?.outcome,'stopped');
  } finally {await app.close();}
});
