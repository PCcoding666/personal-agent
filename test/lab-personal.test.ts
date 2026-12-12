import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dm, setup } from './helpers.ts';
import { startWeb } from '../src/web/server.ts';
import { LlmRouter } from '../src/router/router.ts';
import type { MobileOptions } from '../src/mobile/runtime.ts';
import { builtinWorkerPlugin } from '../src/plugins/workers/builtin.ts';

async function fixture(t: TestContext, run?: MobileOptions['run']) {
  const root=mkdtempSync(join(tmpdir(),'pa-personal-'));
  const prefs=join(root,'preferences.md');
  const app=await setup({preferencesFile:prefs,approval:{auto:true}},run?[builtinWorkerPlugin({
    defaultCwd:root,handoffDir:root,mobile:{enabled:true,device:'fixture',run} as MobileOptions,
  })]:[]);
  app.config.mobile.artifactsDir=join(root,'runs');
  const web=await startWeb(app,0,{captureScreen:async()=>{throw new Error('no real device')},deviceBusy:()=>false});
  t.after(async()=>{web.close();await app.control.idle();await app.close();rmSync(root,{recursive:true,force:true});});
  async function req(path:string,body?:object,guestCookie?:string) {
    const res=await fetch(web.url+'/api/lab/'+path,{method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,
      headers:{'content-type':'application/json',...(guestCookie?{cookie:guestCookie,'x-forwarded-for':'203.0.113.3'}:{})}});
    return {status:res.status,body:await res.json() as any};
  }
  const alerts=async (action?:object)=>(await req('personal/reminders',action)).body;
  return {app,prefs,req,alerts};
}

test('偏好逐条保存、更正与移除改变后续模型输入，旧页面不能覆盖新版本',async t=>{
  const {app,req,prefs}=await fixture(t);
  const inputs:string[]=[];
  app.ctx.router=new LlmRouter({name:'fixture',chat:async(_,messages)=>{
    inputs.push(messages[0].content); return JSON.stringify({action:'reply',text:'收到'});
  }},'fixture');
  async function ask(){await app.control.ingest(dm('晚饭怎么选'));await app.control.idle();return inputs.at(-1)!;}
  const initial=(await req('personal/settings')).body.preferences;
  const add=await req('personal/preferences',{version:initial.version,action:'add',text:'优先步行十分钟以内'});
  assert.equal(add.status,200);
  assert.match(await ask(),/优先步行十分钟以内/);
  const item=(await req('personal/settings')).body.preferences.items[0];
  assert.equal(item.lastRead,app.now().toISOString());
  assert.equal((await req('personal/preferences',{action:'remove',index:0,version:initial.version})).status,409);
  const edit=await req('personal/preferences',{version:add.body.version,index:0,action:'edit',text:'优先骑行五分钟以内'});
  assert.equal(edit.status,200);
  const second=await ask();
  assert.match(second,/优先骑行五分钟以内/);assert.doesNotMatch(second,/优先步行/);
  assert.equal((await req('personal/preferences',{action:'remove',index:0,version:edit.body.version})).status,200);
  assert.doesNotMatch(await ask(),/优先骑行|优先步行/);
  assert.deepEqual(app.store.db.prepare('SELECT * FROM preference_reads').all(),[]);
  const empty=(await req('personal/settings')).body.preferences;
  const secret='密码：仅用于测试';
  const bad=await req('personal/preferences',{action:'add',text:secret,version:empty.version});
  assert.equal(bad.status,400);assert.ok(!JSON.stringify(bad).includes(secret));
  assert.equal(app.control.preferences.loadForRouter(),'');
  writeFileSync(prefs,secret);
  assert.ok(!JSON.stringify((await req('personal/settings')).body).includes(secret));
});

test('访客不能读写个人域或导入微信，用户撤权后已登录访客立即失效',async t=>{
  const {app,req}=await fixture(t);
  const invite=app.control.access.createInvite({label:'访客甲'});
  const login=app.control.access.login(invite.code)!;
  const cookie='pa_session='+login.token;
  const payload=(await req('personal/settings')).body;
  assert.equal(payload.invites[0].lastLogin,app.now().toISOString());
  assert.ok(!JSON.stringify(payload).includes(invite.code));assert.ok(!JSON.stringify(payload).includes(login.token));
  for(const endpoint of ['settings','weixin','reminders','preferences','revoke']) {
    assert.equal((await req('personal/'+endpoint,undefined,cookie)).status,403);
    assert.equal((await req('personal/'+endpoint,{id:invite.id},cookie)).status,403);
  }
  assert.equal((await req('sessions',{importWeixin:{hours:4}},cookie)).status,403);
  assert.equal((await req('sessions',undefined,cookie)).status,200);
  assert.equal((await req('personal/revoke',{id:invite.id})).body.revoked,true);
  assert.equal((await req('sessions',undefined,cookie)).status,401);
});

test('微信只预览本人单聊，导入校验话题和时效，去重且只读',async t=>{
  const {app,req}=await fixture(t);
  const wx=(text:string)=>({...dm(text),source:'weixin'});
  const first=wx('比较两家餐厅');
  const dining=app.store.insertEvent(first)!;
  assert.equal(app.store.insertEvent(first),null);
  const flight=app.store.insertEvent(wx('比较两班机票'))!;
  const task=app.store.createTask('me','比较机票','generic','dm');
  app.store.enqueueForTask(task.id,flight.id);
  app.store.setEventStatus(flight.id,'delivered',task.id);
  app.store.updateTask(task.id,{state:'waiting_user',waitingFor:'question',checkpoint:{waitPrompt:'几点出发？'}});
  app.store.insertEvent({...wx('其他发送者'),senderId:'someone'});
  app.store.insertEvent({...wx('另一个绑定'),payload:{nearbyScope:'different'}});
  app.store.insertEvent(wx('密码：仅用于测试'));
  app.store.insertEvent(dm('非微信'));
  const preview=(await req('personal/weixin?hours=4')).body;
  assert.deepEqual(preview.topics.map((x:any)=>x.title),['比较机票','比较两家餐厅']);
  assert.equal((await req('sessions',{resumeRecent:true})).status,400);
  const token=preview.topics[0].token;
  const select=(ids:number[])=>req('sessions',{importWeixin:{token,hours:4,ids}});
  assert.equal((await select([dining.id])).status,400);
  assert.equal((await select([flight.id,flight.id])).status,400);
  const created=await select([flight.id]);
  assert.equal(created.status,201);
  assert.equal((await select([flight.id])).body.id,created.body.id);
  const url='sessions/'+created.body.id;
  const snapshot=(await req(url+'?view=workspace')).body;
  assert.equal(snapshot.session.title,'微信 · 比较机票');
  assert.equal(snapshot.messages.length,1);
  assert.equal(snapshot.messages[0].imported,true);
  for(const action of ['answer','cancel']) assert.equal((await req(url+'/'+action,{taskId:task.id,text:'第一班'})).status,400);
  assert.equal(app.store.getTask(task.id)?.state,'waiting_user');
  app.advance(241);
  assert.equal((await select([flight.id])).status,400);
  assert.deepEqual((await req('personal/weixin')).body.topics,[]);
  assert.equal((await req('personal/weixin?hours=24')).body.topics.length,2);
  assert.equal((await req('personal/weixin?hours=48')).status,400);
  assert.deepEqual(app.channel.sent,[]);
});

test('确认前话题有更新须重看，逐条勾选不带入其余消息',async t=>{
  const {app,req}=await fixture(t);
  const event=(text:string)=>app.store.insertEvent({...dm(text),source:'weixin',topicKey:'thread'})!.id;
  const first=event('第一条');
  const preview=async()=>(await req('personal/weixin')).body.topics[0];
  const submit=(token:string)=>req('sessions',{importWeixin:{hours:4,token,ids:[first]}});
  const old=await preview();
  event('第二条');
  assert.equal((await submit(old.token)).status,400);
  const next=await preview();
  assert.equal(next.events.length,2);
  const selected=await submit(next.token);
  assert.equal(selected.body.imported,1);
  const snapshot=await req('sessions/'+selected.body.id);
  assert.deepEqual(snapshot.body.messages.map((m:any)=>m.text),['第一条']);
});

test('站内跟进跨关页记录终态，去重、已读、关停和到期均有持久回执',async t=>{
  const {app,alerts,req}=await fixture(t);
  const task=app.store.createTask('me','任务甲','generic');
  const topic='task:'+task.id;
  const once={action:'once',topic,hours:1};
  const enabled=(await alerts(once)).items[0];
  assert.equal(enabled.status,'active');
  assert.equal((await alerts(once)).items[0].id,enabled.id);
  assert.equal((await alerts({action:'stop',topic,id:enabled.id})).items[0].status,'stopped');
  assert.equal((await req('personal/reminders',once)).status,409);
  const renewed=(await alerts({...once,id:enabled.id})).items[0];
  assert.notEqual(renewed.id,enabled.id);
  assert.equal((await req('personal/reminders',{action:'stop',topic,id:enabled.id})).status,409);
  const expired=app.store.createTask('me','超时','generic');
  await alerts({...once,topic:'task:'+expired.id});
  const stopped=app.store.createTask('me','关闭','generic');
  const stopTopic='task:'+stopped.id;
  const state=(await alerts({...once,topic:stopTopic})).items.find((i:any)=>i.topic===stopTopic);
  await alerts({action:'stop',topic:stopTopic,id:state.id});
  app.advance(5);
  app.store.updateTask(task.id,{state:'done',result:'仅在原会话展示的内容'});
  app.store.updateTask(stopped.id,{state:'done'});
  const firedAt=app.now().toISOString();
  app.advance(55);
  app.store.updateTask(expired.id,{state:'failed'});
  app.store.updateTask(task.id,{state:'done'});
  assert.equal(app.store.db.prepare('SELECT fired_at FROM lab_reminders WHERE id=?').get(renewed.id)?.fired_at,firedAt);
  assert.deepEqual((await req('personal/reminders?count=1')).body,{items:[],unread:1});
  const current=await alerts();
  assert.equal(current.items[0].firedAt,firedAt);
  assert.equal(current.items.find((i:any)=>i.topic==='task:'+expired.id).status,'expired');
  assert.equal(current.items.find((i:any)=>i.topic===stopTopic).status,'stopped');
  assert.doesNotMatch(JSON.stringify(current),/仅在原会话展示/);
  const read={action:'read',topic,id:renewed.id};
  const viewed=(await alerts(read)).items.find((i:any)=>i.id===renewed.id);
  app.advance(1);
  assert.equal((await alerts(read)).items.find((i:any)=>i.id===renewed.id).readAt,viewed.readAt);
  assert.equal((await alerts()).unread,0);
  assert.deepEqual(app.channel.sent,[]);
});

test('原跟踪结论、微信渠道接收与站内已读分别记录，不主动调用渠道',async t=>{
  const {app,alerts}=await fixture(t);
  const task=app.store.createTask('me','审核结果','mobile_task');
  app.store.updateTask(task.id,{state:'done'});
  const db=app.store.db;
  db.prepare(`INSERT INTO tracked_cases(task_id,kind,owner,scope,serial,since_ms,goal,state,updated_at)
    VALUES(?,'review','me','fixture','fixture-serial',0,'审核','open',?)`).run(task.id,app.now().toISOString());
  const topic='case:'+task.id;
  const active=(await alerts({action:'once',topic,hours:24})).items[0];
  assert.equal(active.status,'active');
  app.advance(1);
  db.prepare("UPDATE tracked_cases SET state='notifying',outcome='approved',updated_at=?").run(app.now().toISOString());
  const first=(await alerts()).items[0];
  assert.equal(first.status,'unread');assert.equal(first.acceptedAt,null);
  app.advance(1);
  db.prepare("UPDATE tracked_cases SET state='closed',notified_at=?,updated_at=?").run(app.now().toISOString(),app.now().toISOString());
  const accepted=(await alerts()).items[0];
  assert.equal(accepted.status,'unread');assert.equal(accepted.acceptedAt,app.now().toISOString());
  assert.equal(first.firedAt,accepted.firedAt);
  assert.doesNotMatch(JSON.stringify(accepted),/fixture-serial/);
  assert.deepEqual(app.channel.sent,[]);
});

test('等位阈值只接受同店同人数和桌型的新只读查询，少于三桌只触发一次',async t=>{
  let ahead=5;
  const calls:string[]=[];
  const {app,alerts}=await fixture(t,async req=>{
    calls.push(req.mode);
    return {status:'preview_ready',summary:'只读查询',artifactDir:'/fixture',steps:1,device:'fixture',model:'fixture',submitted:false,
      scenario:'meituan_queue',queue:{...req.queueTarget!,ready:true,status:'available',tableType:'小桌',peopleRange:[2,4],ahead,eta:null,submitted:false}};
  });
  async function query(shop='茶楼(南店)') {
    await app.control.ingest(dm('美团查等位，门店：'+shop)); await app.control.idle();
  }
  await query();
  const topic=(await alerts()).items[0].topic;
  assert.equal((await alerts({action:'once',topic,hours:1})).items[0].status,'active');
  assert.deepEqual(calls,['preview']);
  ahead=2; await query('茶楼(北店)');
  ahead=3; await query();
  assert.equal((await alerts()).unread,0);
  ahead=2; await query();
  const first=(await alerts()).items[0];
  assert.equal(first.status,'unread');
  app.advance(1);ahead=1;await query();
  assert.equal((await alerts()).items[0].firedAt,first.firedAt);
  assert.equal((await alerts()).unread,1);
  assert.deepEqual(calls,Array(5).fill('preview'));
});

test('在独立磁盘库关闭应用再打开，跟进回执和已读保持，停止未确认不提前提醒',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'pa-reminders-restart-'));
  const dbPath=join(dir,'test.db');
  const {changeReminder,reminders}=await import('../src/web/lab-reminders.ts');
  let app=await setup({dbPath});
  try {
    const task=app.store.createTask('me','云端查询','computer_task');
    const topic='task:'+task.id;
    assert.equal(changeReminder(app,{topic,action:'once',hours:4}).status,200);
    app.store.updateTask(task.id,{state:'cancelled',outcome:'stop_pending'});
    assert.equal(reminders(app).unread,0);
    await app.close();
    app=await setup({dbPath});
    assert.equal(reminders(app).items[0].status,'active');
    app.store.updateTask(task.id,{state:'cancelled',outcome:'stopped'});
    await app.close();
    app=await setup({dbPath});
    const data=reminders(app);
    assert.equal(data.unread,1);
    assert.equal(data.items[0].taskState,'stopped');
    assert.equal(changeReminder(app,{action:'read',id:data.items[0].id,topic}).status,200);
    await app.close();
    app=await setup({dbPath});
    assert.equal(reminders(app).unread,0);
    assert.equal(reminders(app).items[0].status,'read');
  } finally {await app.close();rmSync(dir,{recursive:true,force:true});}
});

test('停止站内提醒不撤销原跟踪，旧跟踪页面无法停止后来重新开启的事项',async t=>{
  const {app,alerts,req}=await fixture(t);
  const task=app.store.createTask('me','审核结果','mobile_task');
  app.store.updateTask(task.id,{state:'done'});
  const db=app.store.db;
  db.prepare(`INSERT INTO tracked_cases(task_id,kind,owner,scope,serial,since_ms,goal,state,updated_at)
    VALUES(?,'review','me','fixture','fixture-serial',0,'审核','open',?)`).run(task.id,app.now().toISOString());
  const topic='case:'+task.id;
  const first=(await alerts({action:'once',topic,hours:24})).items[0];
  const closed=(await alerts({action:'stop',topic,id:first.id})).items[0];
  assert.equal(closed.caseState,'open');
  app.advance(2);
  db.prepare("UPDATE tracked_cases SET state='open',updated_at=?").run(app.now().toISOString());
  const updated=(await alerts({action:'once',topic,hours:24,id:closed.id})).items[0];
  assert.equal((await req('personal/reminders',{action:'stopCase',topic,caseVersion:first.caseVersion})).status,409);
  assert.equal((await alerts()).items[0].status,'active');
  const stopped=(await alerts({action:'stopCase',topic,caseVersion:updated.caseVersion})).items[0];
  assert.equal(stopped.status,'stopped');
  assert.equal(stopped.caseState,'stopped');
  assert.deepEqual(app.channel.sent,[]);
});

test('微信预览列出关联回复，新回复到达后重看，敏感内容不进入导入清单',async t=>{
  const {app,req}=await fixture(t);
  const event=app.store.insertEvent({...dm('查一班机票'),source:'weixin'})!;
  function reply(text:string) {
    const id=app.store.queueMessage('me',{type:'text',text});
    app.store.markMessage(id,true);
    app.store.db.prepare('INSERT INTO execution_trace_messages(message_id,event_id) VALUES(?,?)').run(id,event.id);
  }
  reply('有两班机票');
  const topic=(await req('personal/weixin')).body.topics[0];
  assert.equal(topic.events[0].replyCount,1);
  assert.equal(topic.events[0].latestReply,'有两班机票');
  const frozen=await req('sessions',{importWeixin:{token:topic.token,hours:4,ids:[event.id]}});
  assert.equal(frozen.status,201);
  reply('第一班 9 时出发');
  const stale=await req('sessions',{importWeixin:{token:topic.token,hours:4,ids:[event.id]}});
  assert.equal(stale.status,400);
  reply('密码：仅用于测试');
  reply('以 test@example.invalid 为首选邮箱');
  const history=await req('sessions/'+frozen.body.id+'?view=workspace');
  assert.deepEqual(history.body.messages.map((m:any)=>m.text),['查一班机票','有两班机票']);
  assert.deepEqual((await req('personal/weixin')).body.topics,[]);
});
