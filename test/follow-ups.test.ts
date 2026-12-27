// 失败任务的「重试」「换一种方式」「改一下再发」（Issue #35）。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {setup} from './helpers.ts';
import type {MobileRequest} from '../src/mobile/runtime.ts';
import {canRestoreMobile} from '../src/web/lab-retry.ts';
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
  const mobileRuns:MobileRequest[]=[];
  const app=await setup({approval:{auto:true}},[builtinWorkerPlugin({defaultCwd:'/tmp',handoffDir:'/tmp',mobile:{enabled:true,device:'fixture-serial',virtualDisplay:true,
    run:async(request:MobileRequest)=>{mobileRuns.push(request);return {status:'incomplete',summary:'没查到。',artifactDir:'/fixture',steps:1,device:'fixture',model:'fixture',submitted:false};}}} as any)]);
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
  return {app,call,login,entry,tasksOf,mobileRuns,close:async()=>{await app.control.idle();server.close();await app.close();}};
}

test('重试：新建同类型、同参数的任务，原任务和记录不变；同一个任务只能跟进一次',async t=>{
  const f=await fixture();try{
    f.app.config.mobile.device='fixture-serial';
    t.mock.method(f.app.control.health,'refreshForRetry',async()=>undefined);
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

const NEARBY='查一下附近的粤菜';
async function offlineNearby(f:Awaited<ReturnType<typeof fixture>>,cookie?:string){
  const {app,call,tasksOf}=f;
  app.config.mobile.device='http://fixture.invalid:8080';
  app.control.health.recordPhone({portal:'unreachable',adb:'ok',checkedAt:app.now().toISOString()});
  const s=(await call('/api/lab/sessions',{cookie,data:{}})).body.id;
  const base='/api/lab/sessions/'+s;
  const chat=await call(base+'/chat',{cookie,data:{text:NEARBY,clientId:'offline-nearby-01'}});
  assert.equal(chat.status,202);
  await app.control.idle();
  const [first]=await tasksOf(s,cookie);
  const retry=(taskId:string,path='retry')=>call(base+'/followup',{cookie,data:{taskId,path}});
  return {s,base,first,retry};
}

test('手机自动降级后每次重试都实测，离线保留原卡，恢复后改回美团且不重复派单',async t=>{
  const f=await fixture();try{
    const {app}=f;
    const {s,first,retry}=await offlineNearby(f);
    const old=app.store.getTask(first)!;
    assert.equal(old.kind,'public_lookup');
    const args={scenario:'nearby_restaurants',goal:NEARBY,nearbyQuery:'粤菜'};
    assert.deepEqual((old.checkpoint as any).mobileFallback?.args,args);
    assert.deepEqual((old.checkpoint as any).args,{query:NEARBY});
    let online=false;
    const probe=t.mock.method(app.control.health,'refreshForRetry',async()=>online?undefined:'Portal 仍离线');
    app.control.health.reportPhoneOk(); // 模拟过时的在线缓存
    const unavailable=await retry(first);
    assert.equal(unavailable.status,409);
    assert.match(unavailable.body.error,/Portal/);
    assert.deepEqual(await f.tasksOf(s),[first]);
    assert.ok(paths((await f.entry(s,first)).followUps).includes('retry'));
    online=true;
    const response=await retry(first);
    assert.equal(response.status,202);
    await app.control.idle();
    const [,second]=await f.tasksOf(s);
    const next=app.store.getTask(second)!;
    assert.equal(next.kind,'mobile_task');
    assert.deepEqual((next.checkpoint as any).args,args);
    assert.equal((next.checkpoint as any).followUpOf,first);
    assert.equal(f.mobileRuns.length,1);
    assert.equal(f.mobileRuns[0].requireVirtualDisplay,true);
    assert.equal((await retry(first)).status,400);
    assert.equal(probe.mock.callCount(),2);
    online=false;
    assert.equal((await retry(second)).status,409);
    assert.equal(probe.mock.callCount(),3);
    assert.deepEqual(await f.tasksOf(s),[first,second]);
  }finally{await f.close();}
});

test('旧公开检索卡片点重试按最新规则重新选路：实时类改走手机，普通公开知识不误探测手机',async t=>{
  const f=await fixture();try{
    const {app}=f;
    const {s,first,retry}=await offlineNearby(f);
    // 模拟修复前旧卡片：既没有 mobileFallback 也没有降级回执
    const cp=app.store.getTask(first)!.checkpoint as any;
    delete cp.mobileFallback;
    delete cp.degradation;
    app.store.updateTask(first,{checkpoint:cp});
    const ack=app.store.db.prepare("SELECT id,body FROM messages WHERE json_extract(body,'$.taskId')=? ORDER BY id LIMIT 1").get(first) as any;
    app.store.db.prepare('UPDATE messages SET body=? WHERE id=?').run(JSON.stringify({...JSON.parse(ack.body),text:'直接查公开资料。'}),ack.id);
    let online=false;
    const probe=t.mock.method(app.control.health,'refreshForRetry',async()=>online?undefined:'Portal 仍离线');
    // 手机仍离线时：拒绝静默跑旧公开检索，明确提示离线
    const offlineResp=await retry(first);
    assert.equal(offlineResp.status,409);
    assert.match(offlineResp.body.error,/手机当前仍未连接/);
    assert.equal(probe.mock.callCount(),1);
    // 手机恢复在线后：旧卡片重新选路到美团手机任务，且回执不再说「按原来的方式再试一次」
    online=true;
    assert.equal((await retry(first)).status,202);
    await app.control.idle();
    const [,second]=await f.tasksOf(s);
    assert.equal(app.store.getTask(second)!.kind,'mobile_task');
    assert.equal((app.store.getTask(second)!.checkpoint as any).args.nearbyQuery,'粤菜');
    assert.equal((app.store.getTask(second)!.checkpoint as any).followUpOf,first);
    assert.equal(probe.mock.callCount(),2);
    const msgs=(await f.call(`/api/lab/sessions/${s}`)).body.messages as any[];
    assert.ok(!msgs.some(m=>String(m.text||'').includes('按原来的方式再试一次')));

    // 普通公开知识查询（非实时移动端诉求）重试时保持 public_lookup，不误探测手机
    const s2=(await f.call('/api/lab/sessions',{data:{}})).body.id;
    assert.equal((await f.call(`/api/lab/sessions/${s2}/chat`,{data:{text:'帮我查一下今年AI大会的官网票价',clientId:'pub-only-01'}})).status,202);
    await app.control.idle();
    const [pubFirst]=await f.tasksOf(s2);
    assert.equal(app.store.getTask(pubFirst)!.kind,'public_lookup');
    assert.equal((await f.call(`/api/lab/sessions/${s2}/followup`,{data:{taskId:pubFirst,path:'retry'}})).status,202);
    await f.app.control.idle();
    const [,pubSecond]=await f.tasksOf(s2);
    assert.equal(app.store.getTask(pubSecond)!.kind,'public_lookup');
    assert.equal(probe.mock.callCount(),2);
  }finally{await f.close();}
});

test('用户手选的网页路径不被重试覆盖，手机暂停时不探测也不新建任务',async t=>{
  const f=await fixture();try{
    const {app}=f;
    app.config.computer.enabled=true;
    const {s,base,first,retry}=await offlineNearby(f);
    assert.equal(app.store.getTask(first)!.kind,'computer_task');
    const probe=t.mock.method(app.control.health,'refreshForRetry',async()=>undefined);
    assert.equal((await f.call(base+'/pause',{data:{}})).status,200);
    assert.equal((await retry(first)).status,409);
    assert.equal((await retry(first,'lookup')).status,202);
    await app.control.idle();
    const [,second]=await f.tasksOf(s);
    assert.equal((await retry(second)).status,202);
    await app.control.idle();
    const [,,third]=await f.tasksOf(s);
    assert.equal(app.store.getTask(third)!.kind,'public_lookup');
    assert.equal(probe.mock.callCount(),0);
  }finally{await f.close();}
});

test('重试不能绕过访客白名单，探测期间收回权限也不会派给手机',async t=>{
  const f=await fixture();try{
    const {app}=f;
    const cookie=await f.login('访客',{apps:['com.sankuai.meituan']});
    const {s,first,retry,base}=await offlineNearby(f,cookie);
    const owner=app.control.access.guestOfSource('lab:'+s)!;
    const probe=t.mock.method(app.control.health,'refreshForRetry',async()=>{
      app.control.access.setApps(owner.id,['com.MobileTicket']);
      return undefined;
    });
    assert.equal((await retry(first)).status,403);
    assert.equal((await f.call(base+'/followup',{data:{taskId:first,path:'retry'}})).status,403);
    assert.equal(probe.mock.callCount(),1);
    assert.deepEqual(await f.tasksOf(s,cookie),[first]);
  }finally{await f.close();}
});

test('探测期间另一个窗口重试了同一张卡，只生成一个手机任务',{timeout:5000},async t=>{
  const f=await fixture();try{
    const {app}=f;
    const {s,first,retry}=await offlineNearby(f);
    let notify!:()=>void, resume!:()=>void;
    const started=new Promise<void>(resolve=>{notify=resolve;});
    const paused=new Promise<void>(resolve=>{resume=resolve;});
    let calls=0;
    t.mock.method(app.control.health,'refreshForRetry',async()=>{
      if(++calls===1){notify();await paused;}
    });
    const previous=retry(first);
    await started;
    try{assert.equal((await retry(first)).status,202);}finally{resume();}
    assert.equal((await previous).status,409);
    await app.control.idle();
    assert.equal((await f.tasksOf(s)).length,2);
  }finally{await f.close();}
});

test('自动恢复仅接受已知只读任务，拒绝取号、购物车、写入、表单与当前应用',()=>{
  const allowed=(args:Record<string,unknown>)=>canRestoreMobile({args,title:'手机'});
  for(const args of [{scenario:'meituan_queue',takeTicket:true},{scenario:'meituan_waima'},{scenario:'generic_mobile',writeAction:'add_to_cart'},
    {scenario:'generic_mobile',privateFormOnly:true},{scenario:'generic_mobile',currentApp:true},{scenario:'event_registration'},{scenario:'unknown'}]){
    assert.equal(allowed(args),false,JSON.stringify(args));
  }
  assert.ok(allowed({scenario:'nearby_restaurants',nearbyQuery:'粤菜'}));
  assert.ok(allowed({scenario:'generic_mobile',appName:'美团',goal:'只查商品'}));
});
