// 访客身份、权限与隔离（Issue #24 阶段一）。
// 测试里用 x-forwarded-for 头模拟“经网关进来的请求”：带任何代理头的请求都不算本机管理员。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {mkdirSync,writeFileSync} from 'node:fs';
import {setup} from './helpers.ts';
import {startWeb} from '../src/web/server.ts';
import {builtinWorkerPlugin} from '../src/plugins/workers/builtin.ts';
import {Access} from '../src/control/access.ts';
import {Store} from '../src/control/store.ts';

const PNG=Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),Buffer.from('frame')]);

async function fixture(config:Record<string,unknown>={approval:{auto:true}}) {
 const app=await setup(config,[builtinWorkerPlugin({defaultCwd:'/tmp',handoffDir:'/tmp',mobile:{enabled:true,device:'fixture-serial',run:async()=>({status:'incomplete',summary:'未核实4人选项，未提交。',artifactDir:'/fixture',steps:1,device:'fixture',model:'fixture',submitted:false})}} as any)]);
 app.config.mobile.artifactsDir=join(app.fx.root,'mobile','runs');
 const server=await startWeb(app,0,{captureScreen:async()=>Buffer.from('owner-main-screen'),deviceBusy:()=>false});
 const call=async(path:string,opts:{cookie?:string;data?:unknown;remote?:boolean;headers?:Record<string,string>}={})=>{
  const remote=opts.remote??true;
  const r=await fetch(server.url+path,{method:opts.data?'POST':'GET',redirect:'manual',body:opts.data?JSON.stringify(opts.data):undefined,
   headers:{'content-type':'application/json',...(remote?{'x-forwarded-for':'203.0.113.9','x-forwarded-proto':'https'}:{}),...(opts.cookie?{cookie:opts.cookie}:{}),...opts.headers}});
  const text=await r.text();let body:any=text;try{body=JSON.parse(text);}catch{/* 页面或图片 */}
  return {status:r.status,body,headers:r.headers};
 };
 const login=async(label:string,perms={})=>{
  const invite=app.control.access.createInvite({label,perms});
  const r=await call('/api/auth/login',{data:{code:invite.code}});assert.equal(r.status,200);
  return {...invite,cookie:r.headers.get('set-cookie')!.split(';')[0],setCookie:r.headers.get('set-cookie')!};
 };
 return {app,server,call,login,close:async()=>{await app.control.idle();server.close();await app.close();}};
}

test('没有登录的远端请求拿不到任何页面数据；邀请码登录、吊销立即生效',async()=>{
 const f=await fixture();try{
  for(const path of ['/api/lab/sessions','/api/state','/api/tasks','/api/search?q=voice','/api/stream','/api/auth/me'])assert.equal((await f.call(path)).status,401,path);
  for(const path of ['/','/lab','/tasks','/console']){const r=await f.call(path);assert.equal(r.status,302,path);assert.equal(r.headers.get('location'),'/login');}
  assert.equal((await f.call('/api/lab/screen')).status,401);
  assert.equal((await f.call('/api/chat',{data:{text:'hi'}})).status,401);
  assert.match((await f.call('/login')).body,/邀请码/);
  // 带代理头的回环请求不算本机管理员；伪造 cookie 无效
  assert.equal((await f.call('/api/lab/sessions',{cookie:'pa_session=forged'})).status,401);
  assert.equal((await f.call('/api/auth/login',{data:{code:'pa-aaaaa-bbbbb-ccccc-ddddd'}})).status,401);

  const a=await f.login('小林');
  assert.match(a.setCookie,/HttpOnly/);assert.match(a.setCookie,/SameSite=Strict/);assert.match(a.setCookie,/Secure/);
  assert.ok(!JSON.stringify(f.app.store.db.prepare('SELECT * FROM invites').all()).includes(a.code.replace(/^pa-/,'').replaceAll('-','')),'库里不存邀请码明文');
  assert.ok(!JSON.stringify(f.app.store.db.prepare('SELECT * FROM web_sessions').all()).includes(a.cookie.split('=')[1]),'库里不存会话令牌明文');
  const me=await f.call('/api/auth/me',{cookie:a.cookie});assert.equal(me.body.role,'guest');assert.equal(me.body.perms.context,false);
  assert.equal((await f.call('/api/lab/sessions',{cookie:a.cookie})).status,200);
  // 跨站写请求被拒
  assert.equal((await f.call('/api/lab/sessions',{cookie:a.cookie,data:{},headers:{origin:'https://evil.example'}})).status,403);

  assert.equal(f.app.control.access.revokeInvite(a.id),true);
  assert.equal((await f.call('/api/lab/sessions',{cookie:a.cookie})).status,401);
  assert.equal((await f.call('/api/auth/login',{data:{code:a.code}})).status,401);
  // 本机直连仍是管理员
  assert.equal((await f.call('/api/auth/me',{remote:false})).body.role,'admin');
  assert.equal((await f.call('/api/state',{remote:false})).status,200);
 }finally{await f.close();}
});

test('过期邀请码不能登录；登录失败过多会限流',async()=>{
 let now=new Date('2026-12-01T00:00:00Z');
 const store=new Store(':memory:'),access=new Access(store.db,()=>now);
 const invite=access.createInvite({label:'短期',days:1});
 const session=access.login(invite.code.toUpperCase().replaceAll('-',' '))!;assert.ok(session,'大小写和分隔符不影响');
 assert.equal(access.guestByToken(session.token)?.label,'短期');
 now=new Date('2026-12-02T00:00:01Z');
 assert.equal(access.guestByToken(session.token),undefined);assert.equal(access.login(invite.code),undefined);
 assert.equal(access.listInvites()[0].active,false);
 assert.throws(()=>access.createInvite({label:'  '}),/备注名/);
 store.close();

 const f=await fixture();try{
  const good=f.app.control.access.createInvite({label:'限流'});
  for(let i=0;i<5;i++)assert.equal((await f.call('/api/auth/login',{data:{code:'pa-wrong-wrong-wrong-wrong'}})).status,401);
  assert.equal((await f.call('/api/auth/login',{data:{code:good.code}})).status,429,'同一来源被锁定后，正确的码也要等');
  assert.equal((await f.call('/api/auth/login',{data:{code:good.code},headers:{'x-forwarded-for':'198.51.100.7'}})).status,200);
 }finally{await f.close();}
});

test('访客之间互相隔离：会话、对话、任务、审批、截图都只属于发起人；管理员能看全部',async()=>{
 const f=await fixture();try{
  const a=await f.login('甲'),b=await f.login('乙');
  const sa=(await f.call('/api/lab/sessions',{cookie:a.cookie,data:{}})).body.id;
  const sb=(await f.call('/api/lab/sessions',{cookie:b.cookie,data:{}})).body.id;
  const own=(await f.call('/api/lab/sessions',{remote:false,data:{}})).body.id;
  assert.equal((await f.call(`/api/lab/sessions/${sa}/chat`,{cookie:a.cookie,data:{text:'在美团测试订位',clientId:'guest-a-0001'}})).status,202);
  await f.app.control.idle();
  const view=(await f.call(`/api/lab/sessions/${sa}`,{cookie:a.cookie})).body;
  assert.equal(view.tasks.length,1);assert.equal(view.viewer.role,'guest');
  assert.deepEqual(view.cases,[]);assert.equal(view.phone.device,'手机');assert.equal(view.system.router.name,'PA');
  assert.ok(!JSON.stringify(view).includes('fixture-serial'),'设备标识不外露');
  const taskId=view.tasks[0].id;

  // 列表只有自己的
  assert.deepEqual((await f.call('/api/lab/sessions',{cookie:a.cookie})).body.sessions.map((s:any)=>s.id),[sa]);
  assert.deepEqual((await f.call('/api/lab/sessions',{cookie:b.cookie})).body.sessions.map((s:any)=>s.id),[sb]);
  // 乙读不到、写不进甲和 owner 的会话
  for(const target of [sa,own]){
   assert.equal((await f.call(`/api/lab/sessions/${target}`,{cookie:b.cookie})).status,404);
   for(const [action,data] of [['chat',{text:'偷看',clientId:'guest-b-0001'}],['cancel',{taskId}],['answer',{taskId,text:'好了'}],['approval',{approvalId:'appr_x',approve:true}]] as const)
    assert.equal((await f.call(`/api/lab/sessions/${target}/${action}`,{cookie:b.cookie,data})).status,404,`${action}`);
  }
  // 乙在自己的会话里也碰不到甲的任务
  assert.equal((await f.call(`/api/lab/sessions/${sb}/cancel`,{cookie:b.cookie,data:{taskId}})).status,400);
  assert.equal((await f.call(`/api/lab/sessions/${sb}/answer`,{cookie:b.cookie,data:{taskId,text:'好了'}})).status,400);
  assert.equal(f.app.store.getTask(taskId)!.state,'failed','甲的任务状态没有被乙改动');
  assert.equal((await f.call(`/api/lab/sessions/${sb}`,{cookie:b.cookie})).body.messages.length,0);

  // 截图：甲的执行目录只有甲能取
  const event=f.app.store.db.prepare('SELECT id FROM events WHERE source=?').get(`lab:${sa}`) as any;
  const run='2026-12-02T07-41-08-876Z-4b46859a',dir=join(f.app.config.mobile.artifactsDir,run);
  mkdirSync(dir,{recursive:true});writeFileSync(join(dir,'request.json'),JSON.stringify({traceId:f.app.control.trace.lookup(`event:${event.id}`)}));
  writeFileSync(join(dir,'final.png'),PNG);
  assert.equal((await f.call(`/api/lab/evidence/${run}/final.png`,{cookie:a.cookie})).status,200);
  assert.equal((await f.call(`/api/lab/evidence/${run}/final.png`,{cookie:b.cookie})).status,404);
  assert.equal((await f.call(`/api/lab/evidence/${run}/final.png`,{remote:false})).status,200);
  const noScreen=await f.login('丙',{screen:false});
  assert.equal((await f.call(`/api/lab/evidence/${run}/final.png`,{cookie:noScreen.cookie})).status,403);

  // 管理员专属入口
  for(const path of ['/api/state','/api/tasks','/api/requests','/api/requests/req_000000000000','/api/traces/req_000000000000','/api/stream','/api/session?harness=claude-code&id=x','/console','/tasks','/api/search?q=voice'])assert.equal((await f.call(path,{cookie:a.cookie})).status,403,path);
  assert.equal((await f.call(`/api/lab/sessions/${sa}`,{cookie:a.cookie})).body.messages.some((m:any)=>m.role==='user'&&typeof m.requestId==='string'&&m.requestId.startsWith('req_')),true);
  for(const path of ['/api/chat','/api/ask','/api/approval','/api/answer','/api/cancel','/api/lab/private-profile/request',`/api/lab/sessions/${sa}/pause`,`/api/lab/sessions/${sa}/resume`,`/api/lab/sessions/${sa}/wake`])
   assert.equal((await f.call(path,{cookie:a.cookie,data:{text:'x',taskId}})).status,403,path);
  // 访客从不拿到主屏截图
  const screen=await f.call('/api/lab/screen',{cookie:a.cookie});assert.equal(screen.status,409);assert.ok(!String(screen.body).includes('owner-main-screen'));
  assert.equal((await f.call('/api/lab/screen',{cookie:noScreen.cookie})).status,403);

  // 管理员看得到全部会话，并能进访客的会话
  const all=(await f.call('/api/lab/sessions',{remote:false})).body.sessions;
  assert.equal(all.length,3);assert.equal(all.find((s:any)=>s.id===sa).visitor,'甲');assert.equal(all.find((s:any)=>s.id===own).visitor,null);
  assert.equal((await f.call(`/api/lab/sessions/${sa}`,{remote:false})).body.tasks.length,1);
  // 邀请码吊销后，名下任务仍按访客任务处理
  f.app.control.access.revokeInvite(a.id);
  assert.equal(f.app.control.access.guestOfTask(taskId)?.active,false);
 }finally{await f.close();}
});

test('没有任务权限的访客不能发起对话；发送有频率上限',async()=>{
 const f=await fixture();try{
  const viewer=await f.login('只读',{task:false});
  assert.equal((await f.call('/api/lab/sessions',{cookie:viewer.cookie,data:{}})).status,403);
  const a=await f.login('话多');
  const s=(await f.call('/api/lab/sessions',{cookie:a.cookie,data:{}})).body.id;
  f.app.ctx.router={decide:async()=>({action:'reply',text:'收到'})};
  let last=202;
  for(let i=0;i<31;i++)last=(await f.call(`/api/lab/sessions/${s}/chat`,{cookie:a.cookie,data:{text:'第'+i+'条',clientId:`rate-limit-${String(i).padStart(3,'0')}`}})).status;
  assert.equal(last,429);
 }finally{await f.close();}
});

test('访客默认用不到 owner 的会话上下文和跟踪事项；开了权限才可以',async()=>{
 const f=await fixture();try{
  await f.app.ingestor.scan();
  const seen:any[]=[];
  f.app.ctx.router={decide:async(e,_t,ctx)=>{seen.push({source:e.source,hits:ctx.search('jambonz 的延迟',5).length,sessions:ctx.recentSessions(5).length,cases:ctx.trackedCases?.().length??0});return {action:'reply',text:'收到'};}};
  f.app.control.cases.list=()=>[{id:'case_1'} as any];
  const closed=await f.login('无上下文'),open=await f.login('有上下文',{context:true});
  const chat=async(cookie:string|undefined,id:string)=>{
   const s=(await f.call('/api/lab/sessions',{cookie,remote:!!cookie,data:{}})).body.id;
   await f.call(`/api/lab/sessions/${s}/chat`,{cookie,remote:!!cookie,data:{text:'voice-bot 的延迟查到哪了',clientId:id}});await f.app.control.idle();
  };
  await chat(undefined,'ctx-owner-001');await chat(closed.cookie,'ctx-closed-001');await chat(open.cookie,'ctx-open-0001');
  assert.equal(seen.length,3);
  assert.ok(seen[0].hits>0&&seen[0].sessions>0,'owner 自己能召回');assert.equal(seen[0].cases,1);
  assert.deepEqual([seen[1].hits,seen[1].sessions,seen[1].cases],[0,0,0]);
  assert.ok(seen[2].hits>0&&seen[2].sessions>0);assert.equal(seen[2].cases,0,'跟踪事项始终只给 owner');
  assert.equal((await f.call('/api/search?q=jambonz',{cookie:closed.cookie})).status,403);
  const found=await f.call('/api/search?q=jambonz',{cookie:open.cookie});assert.equal(found.status,200);assert.ok(found.body.length>0);
 }finally{await f.close();}
});

test('访客任务里，在本机运行 harness 这类动作不自动放行，访客自己也批不了，只有管理员能批',async()=>{
 const f=await fixture({approval:{auto:true}});try{
  let ran=0;
  f.app.ctx.runners.set('claude-code',{name:'claude-code',label:'Claude Code',run:async()=>{ran++;return {ok:true,output:'done'};}} as any);
  f.app.ctx.router={decide:async()=>({action:'new_task',kind:'run',title:'在本机执行',args:{harness:'claude-code',cwd:'/tmp',prompt:'echo hi'}})};
  const a=await f.login('甲');
  const s=(await f.call('/api/lab/sessions',{cookie:a.cookie,data:{}})).body.id;
  await f.call(`/api/lab/sessions/${s}/chat`,{cookie:a.cookie,data:{text:'帮我在电脑上跑个命令',clientId:'guest-run-0001'}});await f.app.control.idle();
  const view=(await f.call(`/api/lab/sessions/${s}`,{cookie:a.cookie})).body;
  assert.equal(ran,0,'approval.auto 对访客的非手机任务不生效');
  assert.equal(view.tasks[0].state,'waiting_user');assert.equal(view.approvals.length,1);
  // “待我处理”：发起人看得到自己这一项，别的访客看不到，owner 看得到
  assert.deepEqual(view.inbox.map((i:any)=>i.id),[view.tasks[0].id]);
  const other=await f.login('乙');const so=(await f.call('/api/lab/sessions',{cookie:other.cookie,data:{}})).body.id;
  const foreign=(await f.call(`/api/lab/sessions/${so}`,{cookie:other.cookie})).body;
  assert.deepEqual(foreign.inbox,[]);assert.ok(!JSON.stringify(foreign).includes('在本机执行'));
  assert.equal((await f.call(`/api/lab/sessions/${so}?view=workspace`,{cookie:other.cookie})).body.inbox.length,0);
  const mineAdmin=(await f.call('/api/lab/sessions',{remote:false,data:{}})).body.id;
  assert.equal((await f.call(`/api/lab/sessions/${mineAdmin}`,{remote:false})).body.inbox.length,1);
  const approvalId=view.approvals[0].id;
  const denied=await f.call(`/api/lab/sessions/${s}/approval`,{cookie:a.cookie,data:{approvalId,approve:true}});
  assert.equal(denied.status,403);assert.match(denied.body.error,/管理员/);
  await f.app.control.idle();assert.equal(ran,0);
  assert.equal((f.app.store.db.prepare('SELECT state FROM approvals WHERE id=?').get(approvalId) as any).state,'pending');
  assert.equal((await f.call(`/api/lab/sessions/${s}/approval`,{remote:false,data:{approvalId,approve:true}})).status,200);
  await f.app.control.idle();assert.equal(ran,1);

  // owner 自己的同类任务照旧按 approval.auto 直接执行
  const own=(await f.call('/api/lab/sessions',{remote:false,data:{}})).body.id;
  await f.call(`/api/lab/sessions/${own}/chat`,{remote:false,data:{text:'跑一下',clientId:'owner-run-0001'}});await f.app.control.idle();
  assert.equal(ran,2);
 }finally{await f.close();}
});

test('Router 把访客的指示指向别人的任务时不执行',async()=>{
 const f=await fixture();try{
  const mine=f.app.store.createTask(f.app.config.owner.id,'owner 的手机任务','mobile_task','dm');
  f.app.store.updateTask(mine.id,{state:'waiting_user',waitingFor:'question',checkpoint:{args:{goal:'原目标'}}});
  f.app.ctx.router={decide:async()=>({action:'append',taskId:mine.id,args:{goal:'被访客改写'}})};
  const a=await f.login('甲');
  const s=(await f.call('/api/lab/sessions',{cookie:a.cookie,data:{}})).body.id;
  await f.call(`/api/lab/sessions/${s}/chat`,{cookie:a.cookie,data:{text:'把那个任务改一下',clientId:'guest-append-01'}});await f.app.control.idle();
  assert.equal((f.app.store.getTask(mine.id)!.checkpoint as any).args.goal,'原目标');
  assert.equal(f.app.store.getTask(mine.id)!.state,'waiting_user');
  assert.equal(f.app.store.db.prepare('SELECT COUNT(*) AS n FROM task_inbox WHERE task_id=?').get(mine.id)!.n,0);
 }finally{await f.close();}
});

test('访客的手机任务不带 owner 的私人档案；别人的任务在访客视图里只显示占用',async()=>{
 const f=await fixture();try{
  const contexts:any[]=[];let release!:()=>void;const gate=new Promise<void>(r=>release=r);
  f.app.ctx.workers.set('builtin',{name:'builtin',run:async(task:any,_cp:any,tools:any)=>{contexts.push({title:task.title,private:tools.mobilePrivateContext});await gate;return {status:'done',summary:'完成'};}} as any);
  f.app.ctx.router={decide:async(e)=>({action:'new_task',kind:'mobile_task',title:e.text,args:{goal:e.text}})};
  const a=await f.login('甲'),b=await f.login('乙');
  const sa=(await f.call('/api/lab/sessions',{cookie:a.cookie,data:{}})).body.id,sb=(await f.call('/api/lab/sessions',{cookie:b.cookie,data:{}})).body.id;
  const own=(await f.call('/api/lab/sessions',{remote:false,data:{}})).body.id;
  await f.call(`/api/lab/sessions/${own}/chat`,{remote:false,data:{text:'owner 的私事',clientId:'private-own-001'}});
  await f.call(`/api/lab/sessions/${sa}/chat`,{cookie:a.cookie,data:{text:'甲的任务',clientId:'private-a-0001'}});
  await new Promise(r=>setTimeout(r,80));
  const seen=(await f.call(`/api/lab/sessions/${sb}`,{cookie:b.cookie})).body;
  const text=JSON.stringify(seen);
  assert.ok(!text.includes('owner 的私事')&&!text.includes('甲的任务'),'别人的任务标题不外露');
  assert.ok(seen.phone.busy.every((t:any)=>t.id==='other'&&t.title==='其他人的任务'));
  assert.equal(seen.system.activity.length,0);
  release();await f.app.control.idle();
  assert.ok(contexts.find(c=>c.title==='owner 的私事')?.private,'owner 的任务带私人档案上下文');
  assert.equal(contexts.find(c=>c.title==='甲的任务')?.private,undefined);
 }finally{await f.close();}
});

// ---- 独立验证查出的问题（PR #26）的回归 ----

async function mobileFixture(config:Record<string,unknown>={approval:{auto:true}}, runOverride?:(r:any)=>Promise<any>) {
 const calls:any[]=[];
 const run=async(r:any)=>{calls.push(r);
  if(runOverride)return runOverride(r);
  if(r.mode==='take_ticket')return {status:'ticket_taken',summary:'美团已取号',artifactDir:'/fixture',steps:1,device:'fixture',model:'fixture',submitted:true,
   ticket:{taken:true,restaurant:'陶陶居',partySize:4,number:'A23',ahead:3,shopVisible:true}};
  return {status:'preview_ready',summary:'已查询等位',artifactDir:'/fixture',steps:1,device:'fixture',model:'fixture',submitted:false,
   queue:{ready:true,status:'available',submitted:false,restaurant:'陶陶居',partySize:4,tableType:'中桌',peopleRange:[3,4],ahead:3,eta:null}};};
 const app=await setup(config,[builtinWorkerPlugin({defaultCwd:'/tmp',handoffDir:'/tmp',mobile:{enabled:true,device:'fixture-serial',run}} as any)]);
 app.config.mobile.artifactsDir=join(app.fx.root,'mobile','runs');
 const server=await startWeb(app,0,{captureScreen:async()=>Buffer.from('owner-main-screen'),deviceBusy:()=>false});
 const call=async(path:string,opts:{cookie?:string;data?:unknown}={})=>{
  const r=await fetch(server.url+path,{method:opts.data?'POST':'GET',redirect:'manual',body:opts.data?JSON.stringify(opts.data):undefined,
   headers:{'content-type':'application/json',...(opts.cookie?{cookie:opts.cookie,'x-forwarded-for':'203.0.113.9'}:{})}});
  return {status:r.status,body:await r.json().catch(()=>undefined) as any};
 };
 const guest=async(label:string)=>{
  const invite=app.control.access.createInvite({label});
  const r=await fetch(server.url+'/api/auth/login',{method:'POST',headers:{'content-type':'application/json','x-forwarded-for':'203.0.113.9'},body:JSON.stringify({code:invite.code})});
  const cookie=r.headers.get('set-cookie')!.split(';')[0];
  return {...invite,cookie,session:(await call('/api/lab/sessions',{cookie,data:{}})).body.id as string};
 };
 const say=async(who:{cookie?:string;session:string},text:string,clientId:string)=>{await call(`/api/lab/sessions/${who.session}/chat`,{cookie:who.cookie,data:{text,clientId}});await app.control.idle();};
 return {app,server,calls,call,guest,say,close:async()=>{await app.control.idle();server.close();await app.close();}};
}

test('访客的排队任务只查询不取号；owner 的同样指示照旧取号',async()=>{
 for(const auto of [true,false]){
  const f=await mobileFixture({approval:{auto}});try{
   f.app.ctx.router={decide:async()=>({action:'new_task',kind:'mobile_task',title:'取号',args:{goal:'帮我取个号',scenario:'meituan_queue',takeTicket:true,queueTarget:{restaurant:'陶陶居',partySize:4}}})};
   const g=await f.guest('甲');
   await f.say(g,'帮我在陶陶居取个号','ticket-guest-001');
   let view=(await f.call(`/api/lab/sessions/${g.session}`,{cookie:g.cookie})).body;
   if(!auto){
    assert.ok(!JSON.stringify(view).includes('fixture-serial'),'审批提示里不出现设备标识');
    assert.equal((await f.call(`/api/lab/sessions/${g.session}/approval`,{cookie:g.cookie,data:{approvalId:view.approvals[0].id,approve:true}})).status,200);
    await f.app.control.idle();view=(await f.call(`/api/lab/sessions/${g.session}`,{cookie:g.cookie})).body;
   }
   assert.deepEqual(f.calls.map(c=>c.mode),['preview'],`auto=${auto}`);
   assert.equal(view.tasks[0].state,'done');assert.match(view.tasks[0].result,/没有取号/);
  }finally{await f.close();}
 }
 const f=await mobileFixture();try{
  f.app.ctx.router={decide:async()=>({action:'new_task',kind:'mobile_task',title:'取号',args:{goal:'帮我取个号',scenario:'meituan_queue',takeTicket:true,queueTarget:{restaurant:'陶陶居',partySize:4}}})};
  const own={session:(await f.call('/api/lab/sessions',{data:{}})).body.id as string};
  await f.say(own,'帮我在陶陶居取个号','ticket-owner-001');
  const last:any=f.app.store.db.prepare("SELECT result FROM tasks ORDER BY rowid DESC LIMIT 1").get();
  assert.ok(!String(last.result??'').includes('访客'),'owner 的任务不受访客限制影响');
  assert.match(last.result,/陶陶居.*4人.*A23/,'只有实际回执才能出现在用户的取号结果里');
  assert.deepEqual(f.calls.map(c=>c.mode),['preview','take_ticket'],'owner 的取号照旧执行');
 }finally{await f.close();}
});

test('访客不能让 PA 操作“手机当前应用”，Router 看不到模型名和别人的任务 ID',async()=>{
 const f=await mobileFixture();try{
  let state:any;
  f.app.ctx.router={decide:async(_e,_t,ctx)=>{state=ctx.runtimeState?.();return {action:'new_task',kind:'mobile_task',title:'看看当前页面',args:{goal:'读一下屏幕上的内容',scenario:'generic_mobile',currentApp:true}};}};
  f.app.config.router.model='SECRET-ROUTER-MODEL';f.app.config.mobile.model='SECRET-MOBILE-MODEL';
  const g=await f.guest('甲');
  await f.say(g,'读一下手机现在的屏幕','current-guest-01');
  assert.equal(f.calls.length,0,'没有碰手机');
  const view=(await f.call(`/api/lab/sessions/${g.session}`,{cookie:g.cookie})).body;
  assert.equal(view.tasks[0].state,'failed');assert.match(view.tasks[0].result,/请指定要操作的应用/);
  assert.ok(!JSON.stringify(state).includes('SECRET'),'runtimeState 不带模型名');
  assert.equal(view.system.router.last,undefined);assert.equal(view.system.worker.last,undefined);assert.equal(view.system.result.last,undefined);assert.equal(view.system.uptimeSec,0);
 }finally{await f.close();}
});

test('访客任务不能订阅 owner 的 harness 话题',async()=>{
 const f=await mobileFixture();try{
  const topic='claude-code:11111111-2222-3333-4444-555555555555';
  f.app.ctx.workers.set('builtin',{name:'builtin',run:async(_t:any,_cp:any,tools:any)=>{tools.subscribe(topic);return {status:'waiting_event',checkpoint:{}};}} as any);
  f.app.ctx.router={decide:async()=>({action:'new_task',kind:'follow_up',title:'盯着那个会话',subscribe:[topic]})};
  const g=await f.guest('甲');
  await f.say(g,'帮我盯着那个会话','subscribe-guest-1');
  assert.equal(f.app.store.findSubscriber(f.app.config.owner.id,topic),undefined);
 }finally{await f.close();}
});

test('邀请码吊销后，还在排队的访客任务不再执行',async()=>{
 const f=await mobileFixture();try{
  const g=await f.guest('甲');
  let ran=0;f.app.ctx.workers.set('builtin',{name:'builtin',run:async()=>{ran++;return {status:'done',summary:'完成'};}} as any);
  f.app.ctx.router={decide:async()=>{f.app.control.access.revokeInvite(g.id);return {action:'new_task',kind:'mobile_task',title:'排队中的任务',args:{goal:'查一下'}};}};
  await f.say(g,'查一下','revoked-queue-01');
  assert.equal(ran,0);
  const task:any=f.app.store.db.prepare('SELECT state,result FROM tasks ORDER BY rowid DESC LIMIT 1').get();
  assert.equal(task.state,'cancelled');assert.match(task.result,/邀请码已失效/);
 }finally{await f.close();}
});

test('吊销邀请码立即取消正在执行的访客手机任务（Issue #64）',async()=>{
 const f=await mobileFixture();
 let started!:()=>void;const gate=new Promise<void>(r=>started=r);
 let release!:()=>void;const block=new Promise<void>(r=>release=r);
 let aborted=false;
 try{
  const g=await f.guest('甲');
  f.app.ctx.workers.set('builtin',{name:'builtin',run:async(_t:any,_i:any,tools:any)=>{
   const signal:AbortSignal|undefined=tools.mobileSignal;
   signal?.addEventListener('abort',()=>{aborted=true;},{once:true});
   started();
   await new Promise<void>(resolve=>{
    if(signal?.aborted)return resolve();
    signal?.addEventListener('abort',()=>resolve(),{once:true});
    void block.then(resolve);
   });
   return {status:'done',summary:'不应被采纳'};
  }} as any);
  f.app.ctx.router={decide:async()=>({action:'new_task',kind:'mobile_task',title:'访客的任务',args:{goal:'查一下'}})};
  await f.call(`/api/lab/sessions/${g.session}/chat`,{cookie:g.cookie,data:{text:'查一下',clientId:'revoke-live-001'}});
  await gate;
  const task:any=f.app.store.db.prepare("SELECT id FROM tasks WHERE title='访客的任务'").get();
  assert.equal(f.app.store.getTask(task.id)!.state,'running');
  // 访客自己不能吊销邀请码
  assert.equal((await f.call('/api/invite/revoke',{cookie:g.cookie,data:{id:g.id}})).status,403);
  const res=await f.app.control.revokeInvite(g.id);
  assert.equal(res.revoked,true);
  assert.deepEqual(res.cancelled,[task.id]);
  assert.equal(aborted,true,'取消必须触发 abort 信号');
  const after=f.app.store.getTask(task.id)!;
  assert.equal(after.state,'cancelled');
  assert.match(after.result!,/邀请码已失效/);
  release();
  await f.app.control.idle();
  assert.equal(f.app.store.getTask(task.id)!.state,'cancelled','worker 迟到的结果不能被采纳');
  assert.equal(f.app.store.getTask(task.id)!.result,after.result);
  // 管理员 HTTP 入口：重复吊销返回 revoked=false；缺参数 400
  const again=await f.call('/api/invite/revoke',{data:{id:g.id}});
  assert.equal(again.status,200);assert.equal(again.body.revoked,false);
  assert.equal((await f.call('/api/invite/revoke',{data:{}})).status,400);
  // 其他访客不受影响
  const b=await f.guest('乙');
  assert.equal(f.app.control.access.guestById(b.id).active,true);
 }finally{release?.();await f.close();}
});

test('本机管理员的判定：代理头、重复 Host、端口不符都不算；localAdmin 可关；管理员写请求要同源',async()=>{
 const {request}=await import('node:http');const {connect}=await import('node:net');
 const raw=(url:string,path:string,headers:Record<string,string|string[]>,method='GET',body?:string)=>new Promise<number>((resolve,reject)=>{
  const req=request(url+path,{method,headers},res=>{res.resume();resolve(res.statusCode!);});req.on('error',reject);req.end(body);});
 const f=await mobileFixture();try{
  const port=new URL(f.server.url).port;
  assert.equal(await raw(f.server.url,'/api/state',{}),200);
  for(const h of ['x-forwarded-server','x-forwarded-port','cf-connecting-ip','true-client-ip','x-client-ip','x-original-forwarded-for','x-envoy-external-address','fly-client-ip','tailscale-user-login','x-cluster-client-ip','cdn-loop','X_Forwarded_For','via','forwarded','x-real-ip'])
   assert.equal(await raw(f.server.url,'/api/state',{[h]:'1'}),401,h);
  const dup=await new Promise<string>((resolve,reject)=>{const s=connect(Number(port),'127.0.0.1',()=>s.write(`GET /api/state HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nHost: evil.example\r\nConnection: close\r\n\r\n`));let out='';s.on('data',d=>out+=d);s.on('end',()=>resolve(out));s.on('error',reject);});
  assert.match(dup,/^HTTP\/1\.1 40[01]/,'重复 Host');
  assert.equal(await raw(f.server.url,'/api/state',{host:`127.0.0.1:${Number(port)+1}`}),401,'端口不符');
  assert.equal(await raw(f.server.url,'/api/state',{host:'evil.example'}),401);
  // owner 浏览器里别的网页发来的写请求
  assert.equal(await raw(f.server.url,'/api/chat',{origin:'https://evil.example','content-type':'text/plain'},'POST','{"text":"hi"}'),403);
  assert.equal(await raw(f.server.url,'/api/approval',{origin:'https://evil.example','content-type':'text/plain'},'POST','{"approvalId":"appr_x","approve":true}'),403);
  assert.equal(await raw(f.server.url,'/api/approval',{origin:f.server.url,'content-type':'application/json'},'POST','{"approvalId":"appr_x","approve":true}'),200);
 }finally{await f.close();}
 const closed=await mobileFixture({web:{port:0,localAdmin:false}});try{
  assert.equal(await raw(closed.server.url,'/api/state',{}),401,'关掉 localAdmin 后本机直连也要登录');
  assert.equal((await closed.call('/api/lab/sessions',{cookie:(await closed.guest('甲')).cookie})).status,200);
 }finally{await closed.close();}
});

test('登录限流只按来源计数，别人刷失败次数挡不住其他访客',async()=>{
 const f=await mobileFixture();try{
  const good=f.app.control.access.createInvite({label:'正常访客'});
  const attempt=(ip:string,code:string)=>fetch(f.server.url+'/api/auth/login',{method:'POST',headers:{'content-type':'application/json','x-forwarded-for':ip},body:JSON.stringify({code})}).then(r=>r.status);
  for(let i=0;i<40;i++)await attempt(`198.51.100.${i}`,'pa-wrong-wrong-wrong-wrong');
  assert.equal(await attempt('192.0.2.50',good.code),200);
 }finally{await f.close();}
});

test('访客的手机任务只能打开邀请码白名单里的应用；名单可按邀请码调整',async()=>{
 const f=await mobileFixture();try{
  let args:any;
  f.app.ctx.router={decide:async()=>({action:'new_task',kind:'mobile_task',title:'手机任务',args})};
  const g=await f.guest('甲');let n=0;
  const run=async(next:any,text='做一下')=>{args=next;const before=f.calls.length;await f.say(g,text,'apps-guest-'+String(++n).padStart(3,'0'));
   const task:any=f.app.store.db.prepare('SELECT state,result FROM tasks ORDER BY rowid DESC LIMIT 1').get();return {task,ran:f.calls.slice(before)};};
  assert.deepEqual(f.app.control.access.guestById(g.id).perms.apps,['com.sankuai.meituan','com.dianping.v1','com.taobao.taobao']);

  // 默认名单：美团的固定场景可以跑，并把名单带给手机端
  let r=await run({goal:'查等位',scenario:'meituan_queue',queueTarget:{restaurant:'陶陶居',partySize:4}});
  assert.equal(r.ran.length,1);assert.deepEqual(r.ran[0].allowedPackages,['com.sankuai.meituan','com.dianping.v1','com.taobao.taobao']);
  // 写明包名的微信：不碰手机
  r=await run({goal:'看看聊天记录',scenario:'generic_mobile',expectedPackage:'com.tencent.mm'});
  assert.equal(r.ran.length,0);assert.equal(r.task.state,'failed');assert.match(r.task.result,/邀请码不能使用该应用/);
  // 浏览器报名同理（Chrome 不在默认名单）
  r=await run({goal:'报名',scenario:'event_registration',registrationTarget:{url:'https://example.com/signup'}},'帮我报名 https://example.com/signup');
  assert.equal(r.ran.length,0);assert.match(r.task.result,/邀请码不能使用该应用/);
  // 只给了应用名称：包名要到手机上才知道，名单随请求下发，由手机端拦
  r=await run({goal:'看看聊天记录',scenario:'generic_mobile',appName:'微信'});
  assert.equal(r.ran.length,1);assert.deepEqual(r.ran[0].allowedPackages,['com.sankuai.meituan','com.dianping.v1','com.taobao.taobao']);

  // 管理员放开一个应用后，下一个任务生效
  assert.equal(f.app.control.access.setApps(g.id,['美团','com.tencent.mm']),true);
  r=await run({goal:'看看公众号文章',scenario:'generic_mobile',expectedPackage:'com.tencent.mm'});
  assert.equal(r.ran.length,1);assert.deepEqual(r.ran[0].allowedPackages,['com.sankuai.meituan','com.tencent.mm']);
  r=await run({goal:'看矿泉水',scenario:'taobao_water'});
  assert.equal(r.ran.length,0,'淘宝已不在名单里');

  // owner 的任务不带名单
  const own={session:(await f.call('/api/lab/sessions',{data:{}})).body.id as string};
  args={goal:'看看聊天记录',scenario:'generic_mobile',expectedPackage:'com.tencent.mm'};const before=f.calls.length;
  await f.say(own,'做一下','apps-owner-001');
  assert.equal(f.calls.length,before+1);assert.equal(f.calls.at(-1).allowedPackages,undefined);
 }finally{await f.close();}
});

test('应用名单的解析：别名转包名，认不出的条目报错，旧邀请码按默认名单',async()=>{
 const {parseApps,DEFAULT_GUEST_APPS}=await import('../src/control/access.ts');
 assert.deepEqual(parseApps('美团，大众点评, chrome com.foo.bar 美团'),['com.sankuai.meituan','com.dianping.v1','com.android.chrome','com.foo.bar']);
 for(const bad of ['微信','*','all','com','../etc'])assert.throws(()=>parseApps(bad),/认不出的应用/,bad);
 const store=new Store(':memory:'),access=new Access(store.db);
 const none=access.createInvite({label:'只聊天',perms:{apps:[]}});assert.deepEqual(access.guestById(none.id).perms.apps,[]);
 const old=access.createInvite({label:'旧邀请'});
 store.db.prepare('UPDATE invites SET perms=? WHERE id=?').run(JSON.stringify({task:true,screen:true,context:false}),old.id);
 assert.deepEqual(access.guestById(old.id).perms.apps,DEFAULT_GUEST_APPS);
 assert.equal(access.setApps('inv_missing',['美团']),false);
 assert.throws(()=>access.setApps(old.id,['微信']),/认不出的应用/);
 store.close();
});

// ---- 独立代码审查（针对 6c5898d、3a69fe6）查出的问题的回归 ----

test('邀请码失效后，访客那个等人处理的手机任务不再占着手机队列',async()=>{
 const f=await mobileFixture();try{
  const g=await f.guest('甲');
  let ownerRan=0;
  f.app.ctx.workers.set('builtin',{name:'builtin',run:async(task:any)=>{
   if(task.title==='访客的任务')return {status:'waiting_user',reason:'question',prompt:'请在手机上完成验证码',checkpoint:{args:{goal:'x'},humanVerification:true,waitReason:'human_verification'}};
   ownerRan++;return {status:'done',summary:'完成'};}} as any);
  f.app.ctx.router={decide:async(e)=>({action:'new_task',kind:'mobile_task',title:e.source===`lab:${g.session}`?'访客的任务':'owner 的任务',args:{goal:e.text}})};
  await f.say(g,'查一下','hold-guest-0001');
  const held:any=f.app.store.db.prepare("SELECT id,state,checkpoint FROM tasks WHERE title='访客的任务'").get();
  assert.equal(held.state,'waiting_user');assert.equal(JSON.parse(held.checkpoint).holdMobileQueue,true);
  f.app.control.access.revokeInvite(g.id);
  const own={session:(await f.call('/api/lab/sessions',{data:{}})).body.id as string};
  await f.say(own,'查一下','hold-owner-0001');
  assert.equal(ownerRan,1,'owner 的任务没有被卡住');
  const after:any=f.app.store.db.prepare('SELECT state,result FROM tasks WHERE id=?').get(held.id);
  assert.equal(after.state,'cancelled');assert.match(after.result,/邀请码已失效/);
 }finally{await f.close();}
});

test('关掉 localAdmin 后，本机命令行凭 server.json 里的令牌仍是管理员；配置写成 "false" 也算关',async()=>{
 for(const localAdmin of [false,'false',0] as any[]){
  const f=await mobileFixture({web:{port:0,localAdmin}});try{
   const get=(headers:Record<string,string>={})=>fetch(f.server.url+'/api/state',{headers}).then(r=>r.status);
   assert.equal(await get(),401,String(localAdmin));
   assert.equal(await get({'x-pa-admin':'wrong'}),401);
   assert.equal(await get({'x-pa-admin':f.server.adminToken}),200);
   // 令牌对经代理进来的请求同样有效（对方拿不到这个文件），但不带令牌的仍是 401
   assert.equal(await get({'x-pa-admin':f.server.adminToken,'x-forwarded-for':'203.0.113.9'}),200);
   const ask=await fetch(f.server.url+'/api/approval',{method:'POST',headers:{'x-pa-admin':f.server.adminToken},body:JSON.stringify({approvalId:'appr_x',approve:true})});
   assert.equal(ask.status,200);
  }finally{await f.close();}
 }
});

test('应用名单只收手机端也认的包名',async()=>{
 const {parseApps}=await import('../src/control/access.ts');
 const {validAndroidPackage}=await import('../src/mobile/runtime.ts');
 for(const bad of ['com.1foo.bar','com._foo.bar','com.foo.2'])assert.throws(()=>parseApps(bad),/认不出的应用/,bad);
 for(const pkg of parseApps('美团,大众点评,淘宝,chrome,com.Foo_1.bar2'))assert.ok(validAndroidPackage(pkg),pkg);
});

// ---- 合并前最后一轮独立审查（b8a6d61、dcef23e）查出的问题的回归 ----

test('访客任务里手机任务之外的提问只能由管理员回答；访客看到的计数只数自己的',async()=>{
 const f=await fixture({approval:{auto:false}});try{
  f.app.ctx.workers.set('builtin',{name:'builtin',run:async(task:any,inbox:any[])=>inbox.some(e=>e.source==='control')
   ?{status:'done',summary:'收到回复：'+inbox.at(-1).text}:{status:'waiting_user',reason:'question',prompt:'需要登录，继续吗？',checkpoint:{}}} as any);
  f.app.ctx.router={decide:async(e)=>({action:'new_task',kind:/手机/.test(e.text)?'mobile_task':'computer_task',title:e.text,args:{goal:e.text}})};
  const a=await f.login('甲'),b=await f.login('乙');
  const sa=(await f.call('/api/lab/sessions',{cookie:a.cookie,data:{}})).body.id,sb=(await f.call('/api/lab/sessions',{cookie:b.cookie,data:{}})).body.id;
  const own=(await f.call('/api/lab/sessions',{remote:false,data:{}})).body.id;
  await f.call(`/api/lab/sessions/${own}/chat`,{remote:false,data:{text:'owner 的云电脑任务',clientId:'answer-own-0001'}});
  await f.call(`/api/lab/sessions/${sa}/chat`,{cookie:a.cookie,data:{text:'用云电脑查点东西',clientId:'answer-a-00001'}});await f.app.control.idle();
  await f.call(`/api/lab/sessions/${sa}/chat`,{cookie:a.cookie,data:{text:'手机上查点东西',clientId:'answer-a-00002'}});await f.app.control.idle();
  const view=(await f.call(`/api/lab/sessions/${sa}`,{cookie:a.cookie})).body;
  const cloud=view.tasks.find((t:any)=>/云电脑/.test(t.title)),phone=view.tasks.find((t:any)=>/手机/.test(t.title));
  assert.equal(cloud.state,'waiting_user');assert.equal(phone.state,'waiting_user');
  assert.equal(view.system.counts.waiting,2,'甲只数到自己的两项');
  assert.equal((await f.call(`/api/lab/sessions/${sb}`,{cookie:b.cookie})).body.system.counts.waiting,0,'乙一项都数不到');
  assert.equal((await f.call(`/api/lab/sessions/${own}`,{remote:false})).body.system.counts.waiting,3,'owner 看到全部');
  const denied=await f.call(`/api/lab/sessions/${sa}/answer`,{cookie:a.cookie,data:{taskId:cloud.id,text:'继续，登录吧'}});
  assert.equal(denied.status,403);assert.match(denied.body.error,/管理员/);
  await f.app.control.idle();assert.equal(f.app.store.getTask(cloud.id)!.state,'waiting_user');
  assert.equal((await f.call(`/api/lab/sessions/${sa}/answer`,{cookie:a.cookie,data:{taskId:phone.id,text:'好的'}})).status,200);
  assert.equal((await f.call(`/api/lab/sessions/${sa}/answer`,{remote:false,data:{taskId:cloud.id,text:'不要登录'}})).status,200);
  await f.app.control.idle();
  assert.match(f.app.store.getTask(cloud.id)!.result!,/不要登录/);assert.equal(f.app.store.getTask(phone.id)!.state,'done');
 }finally{await f.close();}
});

test('空对话的复用、改名和删除都只在本人名下',async()=>{
 const f=await fixture();try{
  const a=await f.login('甲'),b=await f.login('乙');
  const own=(await f.call('/api/lab/sessions',{remote:false,data:{}})).body.id;            // owner 的空对话
  const sa=(await f.call('/api/lab/sessions',{cookie:a.cookie,data:{reuseEmpty:true}})).body;
  assert.notEqual(sa.id,own,'访客拿不到 owner 的空对话');assert.equal(sa.reused,undefined);
  assert.equal((await f.call(`/api/lab/sessions/${sa.id}`,{cookie:a.cookie})).status,200);
  const again=(await f.call('/api/lab/sessions',{cookie:a.cookie,data:{reuseEmpty:true}})).body;
  assert.equal(again.id,sa.id);assert.equal(again.reused,true);
  const sb=(await f.call('/api/lab/sessions',{cookie:b.cookie,data:{reuseEmpty:true}})).body;
  assert.ok(sb.id!==sa.id&&sb.id!==own,'另一位访客也拿不到');
  const mine=(await f.call('/api/lab/sessions',{remote:false,data:{reuseEmpty:true}})).body;
  assert.equal(mine.id,own,'owner 复用的是自己的空对话，不是访客的');
  for(const target of [sa.id,own]){
   assert.equal((await f.call(`/api/lab/sessions/${target}/rename`,{cookie:b.cookie,data:{title:'改掉'}})).status,404);
   assert.equal((await f.call(`/api/lab/sessions/${target}/delete`,{cookie:b.cookie,data:{}})).status,404);
  }
  assert.equal((await f.call(`/api/lab/sessions/${sa.id}/rename`,{cookie:a.cookie,data:{title:'甲的对话'}})).status,200);
  assert.equal((await f.call(`/api/lab/sessions/${sa.id}/delete`,{cookie:a.cookie,data:{}})).status,200);
  assert.deepEqual((await f.call('/api/lab/sessions',{cookie:a.cookie})).body.sessions,[]);
  assert.equal((await f.call('/api/lab/sessions',{remote:false})).body.sessions.length,2);
 }finally{await f.close();}
});

// Issue #90：只读手机预览审批收窄——主人只读自动放行，写入/访客保留审批。
test('主人只读手机预览默认免审批：approval.auto=false 也直接执行不弹审批卡',async()=>{
 const f=await mobileFixture({approval:{auto:false}},async()=>({status:'preview_ready',summary:'已核实门店',artifactDir:'/fixture',steps:1,device:'fixture',model:'fixture',submitted:false,candidates:[{name:'广府小馆',distance:'99m',price:'¥68',rating:'4.8'}]}));try{
  f.app.ctx.router={decide:async()=>({action:'new_task',kind:'mobile_task',title:'查粤菜',args:{goal:'查附近的正在营业的粤菜',scenario:'nearby_restaurants',nearbyQuery:'正在营业的粤菜'}})};
  const own={session:(await f.call('/api/lab/sessions',{data:{}})).body.id as string};
  await f.say(own,'查附近的正在营业的粤菜','preview-owner-001');
  const view=(await f.call(`/api/lab/sessions/${own.session}`)).body;
  assert.deepEqual(f.calls.map((c:any)=>c.mode),['preview'],'只读预览直接执行');
  assert.equal(view.tasks[0].state,'done');
  assert.equal(view.approvals.length,0,'主人只读预览不弹审批卡');
 }finally{await f.close();}
});

test('approval.previewAuto=false 恢复主人只读预览审批',async()=>{
 const f=await mobileFixture({approval:{auto:false,previewAuto:false}});try{
  f.app.ctx.router={decide:async()=>({action:'new_task',kind:'mobile_task',title:'查粤菜',args:{goal:'查附近的粤菜',scenario:'nearby_restaurants',nearbyQuery:'粤菜'}})};
  const own={session:(await f.call('/api/lab/sessions',{data:{}})).body.id as string};
  await f.say(own,'查附近的粤菜','preview-off-001');
  const view=(await f.call(`/api/lab/sessions/${own.session}`)).body;
  assert.equal(f.calls.length,0,'未碰手机');
  assert.equal(view.tasks[0].state,'waiting_user');
  assert.ok(view.approvals.length>0,'previewAuto=false 弹审批卡');
 }finally{await f.close();}
});

test('访客只读手机预览仍需主人审批：previewAuto 默认 true 也不放行访客',async()=>{
 const f=await mobileFixture({approval:{auto:false}});try{
  f.app.ctx.router={decide:async()=>({action:'new_task',kind:'mobile_task',title:'查等位',args:{goal:'查陶陶居等位',scenario:'meituan_queue',takeTicket:true,queueTarget:{restaurant:'陶陶居',partySize:4}}})};
  const g=await f.guest('甲');
  await f.say(g,'查陶陶居等位','preview-guest-001');
  const view=(await f.call(`/api/lab/sessions/${g.session}`,{cookie:g.cookie})).body;
  assert.equal(f.calls.length,0,'访客未碰手机');
  assert.equal(view.tasks[0].state,'waiting_user');
  assert.ok(view.approvals.length>0,'访客只读预览仍弹审批卡');
 }finally{await f.close();}
});

test('主人取号（takeTicket）属写入副作用：previewAuto 默认 true 仍保留预览审批卡',async()=>{
 const f=await mobileFixture({approval:{auto:false}});try{
  f.app.ctx.router={decide:async()=>({action:'new_task',kind:'mobile_task',title:'取号',args:{goal:'帮我在陶陶居取个号',scenario:'meituan_queue',takeTicket:true,queueTarget:{restaurant:'陶陶居',partySize:4}}})};
  const own={session:(await f.call('/api/lab/sessions',{data:{}})).body.id as string};
  await f.say(own,'帮我在陶陶居取个号','ticket-owner-auto-001');
  let view=(await f.call(`/api/lab/sessions/${own.session}`)).body;
  assert.equal(f.calls.length,0,'取号批准前未碰手机');
  assert.equal(view.tasks[0].state,'waiting_user');
  assert.ok(view.approvals.length>0,'主人取号保留预览审批卡（写入副作用，不随只读放行）');
  assert.equal((await f.call(`/api/lab/sessions/${own.session}/approval`,{data:{approvalId:view.approvals[0].id,approve:true}})).status,200);
  await f.app.control.idle();
  view=(await f.call(`/api/lab/sessions/${own.session}`)).body;
  assert.deepEqual(f.calls.map((c:any)=>c.mode),['preview','take_ticket'],'批准后预览+取号执行');
  assert.equal(view.tasks[0].state,'done');
 }finally{await f.close();}
});
