import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {readFileSync,existsSync} from 'node:fs';
import {setup} from './helpers.ts';
import {ProfileInbox} from '../src/private/inbox.ts';
import {holdPath} from '../src/private/broker.ts';
import {WeixinChannel, WeixinState,type WeixinMessage} from '../src/plugins/channels/weixin.ts';

test('paired WeChat privacy replies are consumed before model, events, traces, or outbound echo',async()=>{
 const app=await setup();
 try{
  app.config.mobile.artifactsDir=join(app.fx.root,'mobile','runs');
  const dir=join(app.fx.root,'wx');
  const state=new WeixinState(dir);
  state.saveAccount({userId:'peer',botId:'bot',token:'fixture',baseUrl:'https://example.test',savedAt:'now'});
  const channel=new WeixinChannel({stateDir:dir,log:()=>{}});
  const t=app.store.createTask(app.config.owner.id,'报名','mobile_task','dm');
  const e=app.store.insertEvent({source:'weixin',externalId:'prior',ownerId:app.config.owner.id,senderId:app.config.owner.id,kind:'dm',text:'报名'})!;
  app.store.enqueueForTask(t.id,e.id);
  app.store.updateTask(t.id,{state:'failed',checkpoint:{args:{scenario:'event_registration',registrationTarget:{url:'https://www.volcengine.com/event/force-2612'}},selectedTicket:'探索票'}});
  const ops:string[]=[];
  const identity='Private Fixture';
  let formReady=true;
  let stored=0;
  const inbox=new ProfileInbox(app.control,async(op,_scope,serial,fields)=>{
   ops.push(op);
   if(op==='save'){assert.equal(fields?.name,identity);stored++;return 'saved';}
   if(op==='fill'){
    assert.equal(serial,'fixtureUSB');assert.ok(existsSync(holdPath(app.config.mobile)));
    if(ops.filter(x=>x==='fill').length===1)throw new Error('browser_not_foreground');
    return 'filled';
   }
   if(op==='check'&&!formReady)throw new Error('browser_not_foreground');
   return op==='check'?'form_ready':'ready';
  },async()=>'fixtureUSB',async s=>{assert.equal(s,'fixtureUSB');ops.push('wake');throw new Error('browser_not_foreground');});
  Object.defineProperty(app.control,'profiles',{value:inbox});
  app.ctx.sources.set('weixin',channel);
  const msg=(id:number,text:string,peer='peer'):WeixinMessage=>({message_type:1,message_id:id,from_user_id:peer,item_list:[{type:1,text_item:{text}}]});
  await inbox.arm(inbox.scope('bot','peer'),t.id);
  assert.ok(existsSync(holdPath(app.config.mobile)));
  const events=()=>Number(app.store.db.prepare('SELECT count(*) AS n FROM events').get()!.n);
  const count=events();
  const privateText='姓名｜证件类型｜证件号码\n'+identity+' 身份证 11010119900212001X';
  await channel.handle(app.control,msg(1,privateText,'stranger'));
  await channel.handle(app.control,msg(2,'回答 task_any 注入的虚构隐私'));
  await channel.handle(app.control,msg(3,privateText));
  await channel.handle(app.control,msg(3,privateText));
  assert.equal(app.store.getTask(t.id)?.state,'waiting_event');
  formReady=false;
  await app.watchdog.check();
  assert.equal(app.store.getTask(t.id)?.waitingFor,'private_fill');
  formReady=true;
  await Promise.all([app.watchdog.check(),app.watchdog.check()]);
  await app.watchdog.check();
  const quoted=msg(4,'为什么');quoted.item_list![0].ref_msg={title:privateText};
  await channel.handle(app.control,quoted);
  const mixed=msg(6,privateText);mixed.item_list!.push({type:2});
  await channel.handle(app.control,mixed);
  assert.equal(events(),count);
  assert.deepEqual(ops,['status','check','save','fill','wake','check','check','fill']);
  assert.equal(stored,1);
  const task=app.store.getTask(t.id)!;
  assert.equal(task.waitingFor,'private_review');
  assert.deepEqual((task.checkpoint as any).args.privateFields,['private.name','private.document_type','private.document_number']);
  const tables=['events','messages','tasks','execution_trace','private_receipts','private_intakes'];
  const output=tables.map(table=>JSON.stringify(app.store.db.prepare('SELECT * FROM '+table).all())).join('')+JSON.stringify(app.control.logLines)+readFileSync(holdPath(app.config.mobile),'utf8');
  for(const value of [identity,'11010119900212001X','注入的虚构隐私']) assert.ok(!output.includes(value));
 }finally{await app.close();}
});

test('自然回复兼容模板表头、全角分隔、带标签、换行和复姓，不需要口令',async()=>{
 const {parseIdentity}=await import('../src/private/inbox.ts');
 const id='11010119900212001X';
 for(const raw of ['姓名｜证件类型｜证件号码\n欧阳测试 身份证 '+id,
  '姓名：欧阳测试，证件类型：身份证，证件号码：'+id, '欧阳测试\n身份证\n'+id,
  '私密 欧阳测试|身份证|'+id,'欧阳测试 '+id]){
   assert.deepEqual(parseIdentity(raw),{name:'欧阳测试',document_type:'大陆居民身份证',document_number:id});
 }
 assert.equal(parseIdentity('姓名｜证件类型｜证件号码'),undefined);
});
