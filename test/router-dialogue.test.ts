import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setup,dm} from './helpers.ts';
import {LlmRouter} from '../src/router/router.ts';

test('Router sees prior same-channel user request and own reply after a short answer',async()=>{
 const prompts:any[]=[];let calls=0;
 const model={chat:async(_m:any,msgs:any)=>{prompts.push(msgs);return JSON.stringify(++calls===1?{action:'reply',text:'今晚几点、几位？'}:{action:'reply',text:'fixture'});}} as any;
 const app=await setup({},[{name:'dialogue-router',apply:ctx=>{ctx.router=new LlmRouter(model,'fixture');}}]);
 try {
  await app.control.ingest({...dm('万象城的陶陶居，帮我定个位置'),source:'weixin'});
  await app.control.ingest({...dm('unrelated channel private'),source:'cli'});
  await app.control.ingest({...dm('大概7点？四位'),source:'weixin'});
  const text=JSON.stringify(prompts.at(-1));
  assert.match(text,/万象城的陶陶居/);assert.match(text,/今晚几点、几位/);assert.doesNotMatch(text,/unrelated channel private/);
 }finally{await app.close();}
});

test('time/headcount answers may append to one active mobile task without asking intent again',async()=>{
 let calls=0;
 const model={chat:async()=>{calls++;return JSON.stringify({action:'append',taskId:'task_shop',args:{goal:'陶陶居万象城 今晚19:00 四位'}});}} as any;
 const router=new LlmRouter(model,'fixture');
 const tasks=[{id:'task_shop',kind:'mobile_task',state:'running',checkpoint:{args:{scenario:'meituan_booking',goal:'陶陶居万象城订位'}}}] as any;
 const decision=await router.decide(dm('大概7点？四位'),tasks,{search:()=>[],recentSessions:()=>[],runners:()=>[]});
 assert.equal(decision.action,'append');assert.equal(calls,1);assert.match((decision as any).args?.goal,/四位/);
});

test('time/headcount arriving during search is consumed before the final reply',async()=>{
 const {builtinWorkerPlugin}=await import('../src/plugins/workers/builtin.ts');
 const calls:any[]=[];let release!:()=>void;const gate=new Promise<void>(r=>release=r);
 const app=await setup({approval:{auto:true}},[builtinWorkerPlugin({defaultCwd:'/tmp',handoffDir:'/tmp',mobile:{enabled:true,device:'fixture',run:async(r:any)=>{calls.push(r);if(calls.length===1)await gate;return {status:'preview_ready',summary:r.goal,artifactDir:'/fixture',steps:1,device:'fixture',model:'fixture',submitted:false};}}} as any)]);
 app.ctx.router={decide:async(e,tasks)=>tasks.length?{action:'append',taskId:tasks[0].id,args:{goal:'陶陶居万象城 今晚19:00 四位'},ack:'时间人数已补上'}:{action:'new_task',title:'陶陶居订位',kind:'mobile_task',args:{scenario:'dianping_booking',goal:e.text}}};
 try {
  await app.control.ingest(dm('陶陶居万象城订位'));
  await app.control.ingest(dm('大概7点？四位'));release();await app.control.idle();
  assert.equal(calls.length,2);assert.match(calls[1].goal,/19:00 四位/);assert.equal(calls[1].scenario,'dianping_booking');
  assert.equal(calls[0].traceId,calls[1].traceId);assert.match(app.last()!.text,/19:00 四位/);
 }finally{release();await app.close();}
});

test('验证码等待保留执行期间补充的人数时间，完成验证才继续',async()=>{
 const {builtinWorkerPlugin}=await import('../src/plugins/workers/builtin.ts');
 const calls:any[]=[];let release!:()=>void;const gate=new Promise<void>(r=>release=r);
 const app=await setup({approval:{auto:true}},[builtinWorkerPlugin({defaultCwd:'/tmp',handoffDir:'/tmp',mobile:{enabled:true,device:'fixture',run:async(r:any)=>{calls.push(r);if(calls.length===1)await gate;return {status:calls.length===1?'waiting_user':'preview_ready',summary:'验证码',artifactDir:'/fixture',steps:1,device:'fixture',model:'fixture',submitted:false};}}} as any)]);
 app.ctx.router={decide:async(e,tasks)=>tasks.length?{action:'append',taskId:tasks[0].id,args:{goal:'陶陶居万象城 今晚19:00 四位'}}:{action:'new_task',title:'陶陶居订位',kind:'mobile_task',args:{scenario:'dianping_booking',goal:e.text}}};
 try {
  const first:any=await app.control.ingest(dm('陶陶居万象城订位'));await app.control.ingest(dm('大概7点？四位'));release();await app.control.idle();
  const task=app.store.getTask(first.taskId)!;assert.equal(task.state,'waiting_user');assert.equal(calls.length,1);assert.match((task.checkpoint as any).args.goal,/19:00 四位/);
  await app.control.ingest(dm('好了'));await app.control.idle();assert.equal(calls.length,2);assert.match(calls[1].goal,/19:00 四位/);
 }finally{release();await app.close();}
});

test('explicit app correction stays with the running phone task',async()=>{
 let calls=0;const model={chat:async()=>{calls++;return JSON.stringify({action:'append',taskId:'task_shop',args:{scenario:'dianping_booking',goal:'用大众点评继续查陶陶居'}});}} as any;
 const r=await new LlmRouter(model,'fixture').decide(dm('换大众点评搜一下'),[{id:'task_shop',kind:'mobile_task',state:'running'}] as any,{search:()=>[],recentSessions:()=>[],runners:()=>[]});
 assert.equal(r.action,'append');assert.equal(calls,1);
});

test('new details do not replay an uncertain phone action automatically',async()=>{
 const {builtinWorkerPlugin}=await import('../src/plugins/workers/builtin.ts');let count=0;let release!:()=>void;const gate=new Promise<void>(r=>release=r);
 const app=await setup({approval:{auto:true}},[builtinWorkerPlugin({defaultCwd:'/tmp',handoffDir:'/tmp',mobile:{enabled:true,device:'fixture',run:async()=>{count++;await gate;throw new Error('执行结果不明');}}} as any)]);
 app.ctx.router={decide:async(e,tasks)=>tasks.length?{action:'append',taskId:tasks[0].id,args:{goal:'陶陶居 四位'}}:{action:'new_task',title:'找陶陶居',kind:'mobile_task',args:{goal:e.text,scenario:'dianping_booking'}}};
 try{await app.control.ingest(dm('找陶陶居'));await app.control.ingest(dm('四位'));release();await app.control.idle();assert.equal(count,1);assert.match(app.last()!.text,/执行结果不明/);}finally{release();await app.close();}
});

test('GUI model questions use current runtime facts without model recall or a new task',async()=>{
 const app=await setup({approval:{auto:true}});let modelCalls=0;
 app.config.mobile.model='actual-gui-model';app.config.router.model='actual-router-model';
 app.ctx.router=new LlmRouter({name:'fixture',chat:async()=>{modelCalls++;return '{"action":"reply","text":"unknown"}';}},'fixture');
 try{
  await app.control.ingest(dm('你当前是在用什么模型去做GUI的操作？'));await app.control.idle();
  assert.equal(modelCalls,0);assert.match(app.last()!.text,/actual-gui-model/);assert.match(app.last()!.text,/actual-router-model/);assert.match(app.last()!.text,/没有手机任务在执行/);
 }finally{await app.close();}
});
