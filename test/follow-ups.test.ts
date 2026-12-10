// 失败任务的「重试」「换一种方式」「改一下再发」（Issue #35）。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {setup} from './helpers.ts';
import {startWeb} from '../src/web/server.ts';
import {builtinWorkerPlugin} from '../src/plugins/workers/builtin.ts';
import {followUpDecision, followUpOptions, phoneAppFor, FOLLOW_UP_LIMIT, type FollowUpEnv} from '../src/control/follow-ups.ts';

const LOOKUP='帮我查一下今晚12306广州东到深圳的票价';
const env=(over:Partial<FollowUpEnv>={}):FollowUpEnv=>({computer:true,mobile:true,harness:true,followedUp:false,depth:0,...over});
const paths=(o:{path:string}[])=>o.map(x=>x.path);

test('规则：按任务类型、结束状态和发起人权限给出可选路径',()=>{
  const lookup={kind:'public_lookup',state:'failed',title:'查询',args:{query:LOOKUP}};
  assert.deepEqual(paths(followUpOptions(lookup,LOOKUP,env())),['retry','computer','phone','harness']);
  assert.equal(followUpOptions(lookup,LOOKUP,env()).find(o=>o.path==='phone')!.label,'用手机上的12306查');
  assert.deepEqual(paths(followUpOptions({...lookup,state:'incomplete'},LOOKUP,env({computer:false,harness:false,mobile:false}))),['retry']);
  // 访客：没有云电脑和编程助手；手机只在 App 在白名单里时出现；没有任务权限时一个都没有
  assert.deepEqual(paths(followUpOptions(lookup,LOOKUP,env({guest:{task:true,apps:['com.sankuai.meituan']}}))),['retry']);
  assert.deepEqual(paths(followUpOptions(lookup,LOOKUP,env({guest:{task:true,apps:['com.MobileTicket']}}))),['retry','phone']);
  assert.deepEqual(followUpOptions(lookup,LOOKUP,env({guest:{task:false,apps:['com.MobileTicket']}})),[]);
  // 进行中、已完成、被拦下的都没有；已经跟进过、连续次数到上限的也没有
  for(const state of ['running','waiting_user','done','blocked','cancelled'])assert.deepEqual(followUpOptions({...lookup,state},LOOKUP,env()),[],state);
  assert.deepEqual(followUpOptions(lookup,LOOKUP,env({followedUp:true})),[]);
  assert.deepEqual(followUpOptions(lookup,LOOKUP,env({depth:FOLLOW_UP_LIMIT})),[]);
  assert.ok(followUpOptions(lookup,LOOKUP,env({depth:FOLLOW_UP_LIMIT-1})).length);
  // 手机：取号不重试；只读场景可以换网页检索或云电脑；通用操作只重试
  const mobile=(args:Record<string,unknown>)=>({kind:'mobile_task',state:'failed',title:'手机',args});
  assert.deepEqual(followUpOptions(mobile({scenario:'meituan_queue',takeTicket:true}),'取号',env()),[]);
  assert.deepEqual(paths(followUpOptions(mobile({scenario:'meituan_queue'}),'看看排多久',env())),['retry','lookup','computer']);
  assert.deepEqual(paths(followUpOptions(mobile({scenario:'generic_mobile'}),'在淘宝改地址',env())),['retry']);
  assert.deepEqual(paths(followUpOptions(mobile({scenario:'meituan_queue'}),'看看排多久',env({guest:{task:true,apps:[]}}))),['retry','lookup']);
  // 云电脑任务：访客不能重试（要管理员批准），可以换网页检索
  assert.deepEqual(paths(followUpOptions({kind:'computer_task',state:'failed',title:'云',args:{goal:LOOKUP}},LOOKUP,env())),['retry','lookup','phone']);
  assert.deepEqual(paths(followUpOptions({kind:'computer_task',state:'failed',title:'云',args:{goal:'查官网'}},'查官网',env({guest:{task:true,apps:[]}}))),['lookup']);
  // 打电话这类有外部动作的任务不提供
  assert.deepEqual(followUpOptions({kind:'phone_call',state:'failed',title:'电话'},'打电话',env()),[]);
});

test('规则：只认原指令里明确点名的一个 App，点名两个时不猜',()=>{
  assert.deepEqual(phoneAppFor('用美团看看附近'),{name:'美团',pkg:'com.sankuai.meituan'});
  assert.equal(phoneAppFor('美团和大众点评哪个便宜'),undefined);
  assert.equal(phoneAppFor('今晚的高铁票'),undefined);
});

async function fixture() {
  const app=await setup({approval:{auto:true}},[builtinWorkerPlugin({defaultCwd:'/tmp',handoffDir:'/tmp',mobile:{enabled:true,device:'fixture-serial',
    run:async()=>({status:'incomplete',summary:'没查到。',artifactDir:'/fixture',steps:1,device:'fixture',model:'fixture',submitted:false})}} as any)]);
  app.config.mobile.artifactsDir=join(app.fx.root,'mobile','runs');
  app.config.mobile.enabled=true;
  const server=await startWeb(app,0,{captureScreen:async()=>Buffer.from('screen'),deviceBusy:()=>false});
  const call=async(path:string,opts:{cookie?:string;data?:unknown}={})=>{
    const remote=!!opts.cookie;
    const r=await fetch(server.url+path,{method:opts.data?'POST':'GET',body:opts.data?JSON.stringify(opts.data):undefined,
      headers:{'content-type':'application/json',...(remote?{'x-forwarded-for':'203.0.113.9','x-forwarded-proto':'https',cookie:opts.cookie!}:{})}});
    return {status:r.status,body:await r.json()};
  };
  const login=async(label:string,perms={})=>{
    const invite=app.control.access.createInvite({label,perms});
    const r=await fetch(server.url+'/api/auth/login',{method:'POST',headers:{'content-type':'application/json','x-forwarded-for':'203.0.113.9'},body:JSON.stringify({code:invite.code})});
    return r.headers.get('set-cookie')!.split(';')[0];
  };
  const entry=async(session:string,taskId:string,cookie?:string)=>
    (await call(`/api/lab/sessions/${session}`,{cookie})).body.timeline.find((e:any)=>e.kind==='task'&&e.task.id===taskId);
  const tasksOf=async(session:string,cookie?:string)=>(await call(`/api/lab/sessions/${session}`,{cookie})).body.tasks.map((t:any)=>t.id);
  return {app,call,login,entry,tasksOf,close:async()=>{await app.control.idle();server.close();await app.close();}};
}

test('重试：新建同类型、同参数的任务，原任务和记录不变；同一个任务只能跟进一次',async()=>{
  const f=await fixture();try{
    f.app.config.computer.enabled=true;
    const s=(await f.call('/api/lab/sessions',{data:{}})).body.id;
    assert.equal((await f.call(`/api/lab/sessions/${s}/chat`,{data:{text:LOOKUP,clientId:'client-0001'}})).status,202);
    await f.app.control.idle();
    const [first]=await f.tasksOf(s);
    const before=f.app.store.getTask(first)!;
    assert.equal(before.kind,'public_lookup');assert.equal(before.state,'failed');
    const card=await f.entry(s,first);
    assert.deepEqual(paths(card.followUps).slice(0,2),['retry','computer']);
    assert.ok(paths(card.followUps).includes('phone'));
    assert.equal(card.instruction,LOOKUP);

    assert.equal((await f.call(`/api/lab/sessions/${s}/followup`,{data:{taskId:first,path:'retry'}})).status,202);
    await f.app.control.idle();
    const ids=await f.tasksOf(s);assert.equal(ids.length,2);
    const retry=f.app.store.getTask(ids.find((id:string)=>id!==first))!;
    assert.equal(retry.kind,'public_lookup');assert.equal(retry.title,before.title);
    assert.deepEqual((retry.checkpoint as any).args,(before.checkpoint as any).args);
    assert.equal((retry.checkpoint as any).followUpOf,first);
    const after=f.app.store.getTask(first)!;
    assert.equal(after.state,before.state);assert.equal(after.result,before.result);
    // 对话里是一条“重试：原指令”，原任务卡片不再给选项，但仍可以改了再发
    const view=(await f.call(`/api/lab/sessions/${s}`)).body;
    assert.ok(view.messages.some((m:any)=>m.role==='user'&&m.text===`重试：${LOOKUP}`));
    const old=await f.entry(s,first);assert.deepEqual(old.followUps,[]);assert.equal(old.instruction,LOOKUP);
    assert.equal((await f.call(`/api/lab/sessions/${s}/followup`,{data:{taskId:first,path:'computer'}})).status,400);
    // 重试出来的任务再换路径时，用的仍是当初那条指令
    assert.equal((await f.entry(s,retry.id)).instruction,LOOKUP);
    assert.equal((await f.call(`/api/lab/sessions/${s}/followup`,{data:{taskId:retry.id,path:'phone'}})).status,202);
    await f.app.control.idle();
    const phone=f.app.store.getTask((await f.tasksOf(s)).find((id:string)=>![first,retry.id].includes(id)))!;
    assert.equal(phone.kind,'mobile_task');
    assert.deepEqual((phone.checkpoint as any).args,{goal:LOOKUP,scenario:'generic_mobile',appName:'12306',expectedPackage:'com.MobileTicket'});
    // 第三次之后不再给选项
    assert.equal((await f.call(`/api/lab/sessions/${s}/followup`,{data:{taskId:phone.id,path:'retry'}})).status,202);
    await f.app.control.idle();
    const last=(await f.tasksOf(s)).find((id:string)=>![first,retry.id,phone.id].includes(id));
    assert.equal(f.app.store.getTask(last)!.state,'failed');
    assert.deepEqual((await f.entry(s,last)).followUps,[]);
    assert.equal((await f.call(`/api/lab/sessions/${s}/followup`,{data:{taskId:last,path:'retry'}})).status,400);
    // 没有这个路径、不是本会话的任务
    const other=(await f.call('/api/lab/sessions',{data:{}})).body.id;
    assert.equal((await f.call(`/api/lab/sessions/${other}/followup`,{data:{taskId:last,path:'retry'}})).status,400);
  }finally{await f.close();}
});

test('访客：只看到权限内的路径，碰不到别人的任务',async()=>{
  const f=await fixture();try{
    f.app.config.computer.enabled=true;
    const a=await f.login('甲'),b=await f.login('乙');
    const sa=(await f.call('/api/lab/sessions',{cookie:a,data:{}})).body.id;
    const sb=(await f.call('/api/lab/sessions',{cookie:b,data:{}})).body.id;
    assert.equal((await f.call(`/api/lab/sessions/${sa}/chat`,{cookie:a,data:{text:LOOKUP,clientId:'guest-a-0001'}})).status,202);
    await f.app.control.idle();
    const [taskId]=await f.tasksOf(sa,a);
    // 默认白名单没有 12306：只有重试
    assert.deepEqual(paths((await f.entry(sa,taskId,a)).followUps),['retry']);
    for(const path of ['computer','harness','phone'])
      assert.equal((await f.call(`/api/lab/sessions/${sa}/followup`,{cookie:a,data:{taskId,path}})).status,400,path);
    // 乙碰不到甲的任务
    assert.equal((await f.call(`/api/lab/sessions/${sa}/followup`,{cookie:b,data:{taskId,path:'retry'}})).status,404);
    assert.equal((await f.call(`/api/lab/sessions/${sb}/followup`,{cookie:b,data:{taskId,path:'retry'}})).status,400);
    assert.equal((await f.call(`/api/lab/sessions/${sa}/followup`,{cookie:a,data:{taskId,path:'retry'}})).status,202);
    await f.app.control.idle();
    assert.equal((await f.tasksOf(sa,a)).length,2);
    // 管理员打开甲的对话，看到的也只是甲权限内的路径
    const [,second]=await f.tasksOf(sa,a);
    assert.deepEqual(paths((await f.entry(sa,second)).followUps),['retry']);
    assert.equal((await f.call(`/api/lab/sessions/${sa}/followup`,{data:{taskId:second,path:'computer'}})).status,400);
    // 没有任务权限的访客不能用
    const c=await f.login('丙',{task:false});
    assert.equal((await f.call(`/api/lab/sessions/${sa}/followup`,{cookie:c,data:{taskId,path:'retry'}})).status,404);
  }finally{await f.close();}
});

test('只有工作台来的事件能带上预定的任务，其他来源照常经过 Router',async()=>{
  const f=await fixture();try{
    const decision={action:'new_task',kind:'run',title:'越权',args:{prompt:'rm -rf /'}};
    await f.app.control.ingest({source:'cli',externalId:'forged-1',ownerId:f.app.config.owner.id,senderId:f.app.config.owner.id,kind:'dm',
      text:LOOKUP,payload:{followUp:{from:'task_x',decision}}});
    await f.app.control.idle();
    const kinds=(f.app.store.db.prepare('SELECT kind FROM tasks').all() as {kind:string}[]).map(r=>r.kind);
    assert.ok(!kinds.includes('run'),'cli 事件里的预定任务不生效');
    assert.ok(kinds.includes('public_lookup'));
  }finally{await f.close();}
});

test('重试历史缺少 goal 的复杂附近餐厅任务时自动补全 goal 并升级为 generic_mobile', () => {
  const instruction = '杭州黄龙饭店附近美食，美团帮我搜一下。适合朋友聚餐的，预算人均200以内';
  const legacyTask = {
    kind: 'mobile_task',
    state: 'failed',
    title: '美团搜索杭州黄龙饭店附近适合朋友聚餐的美食',
    args: {scenario: 'nearby_restaurants', nearbyQuery: '杭州黄龙饭店 附近美食 朋友聚餐 人均200以内'},
  };
  const d = followUpDecision('retry', legacyTask, instruction);
  assert.equal(d.action, 'new_task');
  if (d.action === 'new_task') {
    assert.deepEqual(d.args, {
      scenario: 'generic_mobile',
      appName: '美团',
      goal: instruction,
    });
  }

  const unnamedInstruction = '杭州黄龙饭店附近美食，适合朋友聚餐，预算人均200以内';
  const dUnnamed = followUpDecision('retry', legacyTask, unnamedInstruction);
  assert.equal(dUnnamed.action, 'new_task');
  if (dUnnamed.action === 'new_task') {
    assert.deepEqual(dUnnamed.args, {
      scenario: 'generic_mobile',
      appName: '美团',
      goal: unnamedInstruction,
      privateViewOnly: true,
    });
  }
});
