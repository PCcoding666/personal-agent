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
  for(const path of ['/api/state','/api/tasks','/api/stream','/api/session?harness=claude-code&id=x','/console','/tasks','/api/search?q=voice'])assert.equal((await f.call(path,{cookie:a.cookie})).status,403,path);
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
