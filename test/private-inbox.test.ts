import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {readFileSync,existsSync,mkdtempSync,writeFileSync} from 'node:fs';
import {setImmediate} from 'node:timers/promises';
import {setup} from './helpers.ts';
import {DEFAULT_CONFIG} from '../src/core/config.ts';
import {looksLikePrivateIdentity,ProfileInbox} from '../src/private/inbox.ts';
import {holdPath,holdPhone,releasePhone} from '../src/private/broker.ts';
import {WeixinChannel, WeixinState,type WeixinMessage} from '../src/plugins/channels/weixin.ts';

async function setupPrivate(){
  const root=mkdtempSync(join(tmpdir(),'pa-private-test-'));
  return setup({mobile:{...DEFAULT_CONFIG.mobile,artifactsDir:join(root,'runs'),controlFile:join(root,'control.json')}});
}
type App=Awaited<ReturnType<typeof setupPrivate>>;

function registration(app:App,source:string){
  const owner=app.config.owner.id;
  const task=app.store.createTask(owner,'报名','mobile_task','dm');
  const event=app.store.insertEvent({source,externalId:'prior',ownerId:owner,senderId:owner,kind:'dm',text:'报名'})!;
  app.store.enqueueForTask(task.id,event.id);
  app.store.updateTask(task.id,{state:'waiting_user',checkpoint:{args:{scenario:'event_registration',
    registrationTarget:{url:'https://www.volcengine.com/event/force-2612'}},
    selectedTicket:'探索票',waitReason:'registration_form',holdMobileQueue:true}});
  return task.id;
}

async function until(verified:()=>boolean){
  for(let i=0;i<20;i++){
    if(verified())return;
    await setImmediate();
  }
  assert.ok(verified());
}

test('native prompt captures only broker status while WeChat identity replies stay out of PA records',async()=>{
  const app=await setupPrivate();
  try{
    const state=new WeixinState(join(app.fx.root,'wx'));
    state.saveAccount({userId:'peer',botId:'bot',token:'fixture',baseUrl:'https://example.test',savedAt:'now'});
    const channel=new WeixinChannel({stateDir:join(app.fx.root,'wx'),log:()=>{}});
    const taskId=registration(app,'weixin');
    const ops:string[]=[];
    let finishPrompt!:(result:string)=>void;
    const nativePrompt=new Promise<string>(resolve=>{finishPrompt=resolve;});
    const inbox=new ProfileInbox(app.control,async(op,_scope,serial,options)=>{
      ops.push(op);
      if(op==='identity')return 'missing_identity';
      if(op==='prompt')return nativePrompt;
      if(op==='check')return 'form_ready';
      if(op==='safe'){assert.equal(options?.native,true);throw new Error('private_form_open');}
      if(op==='fill'){
        assert.equal(serial,'fixtureUSB');
        assert.ok(existsSync(holdPath(app.config.mobile)));
        return 'filled';
      }
      assert.fail('unexpected broker operation');
    },async()=>'fixtureUSB');
    Object.defineProperty(app.control,'profiles',{value:inbox});
    app.ctx.sources.set('weixin',channel);
    const msg=(id:number,text:string,peer='peer'):WeixinMessage=>({message_type:1,message_id:id,from_user_id:peer,item_list:[{type:1,text_item:{text}}]});
    await inbox.arm(inbox.scopeForOwner(),taskId);
    await until(()=>ops.includes('prompt'));
    assert.ok(existsSync(holdPath(app.config.mobile)));
    assert.equal(await inbox.reconcile(),false);
    const events=()=>Number(app.store.db.prepare('SELECT count(*) AS n FROM events').get()!.n);
    const count=events(), name='Private Fixture', number='11010119900212001X';
    const privateText='姓名｜证件类型｜证件号码\n'+name+' 身份证 '+number;
    await channel.handle(app.control,msg(1,privateText,'stranger'));
    await channel.handle(app.control,msg(2,privateText));
    await channel.handle(app.control,msg(2,privateText));
    const quoted=msg(3,'为什么');quoted.item_list![0].ref_msg={title:privateText};
    await channel.handle(app.control,quoted);
    const mixed=msg(4,privateText);mixed.item_list!.push({type:2});
    await channel.handle(app.control,mixed);
    assert.equal(await inbox.intercept('bot','peer',msg(5,'普通消息')),false);
    assert.equal(events(),count);
    assert.deepEqual(ops,['check','identity','prompt']);
    finishPrompt('saved');
    await until(()=>ops.includes('safe'));
    const task=app.store.getTask(taskId)!;
    assert.equal(task.waitingFor,'private_review');
    assert.equal((task.checkpoint as any).holdMobileQueue,false);
    assert.deepEqual((task.checkpoint as any).args.privateFields,['private.name','private.document_type','private.document_number']);
    assert.ok(existsSync(holdPath(app.config.mobile)));
    const tables=['events','messages','tasks','execution_trace','private_receipts','private_intakes'];
    const output=tables.map(table=>JSON.stringify(app.store.db.prepare('SELECT * FROM '+table).all())).join('')+
      JSON.stringify(app.control.logLines)+readFileSync(holdPath(app.config.mobile),'utf8');
    for(const value of [name,number])assert.ok(!output.includes(value));
  }finally{await app.close();}
});

test('local authenticated registration uses stored profile without reopening a native popup',async()=>{
  const app=await setupPrivate();
  try{
    const taskId=registration(app,'lab:local-fixture'),ops:string[]=[];
    let formReady=true;
    const inbox=new ProfileInbox(app.control,async op=>{
      ops.push(op);
      if(op==='identity'){formReady=false;return 'identity_ready';}
      if(op==='prompt')assert.fail('complete profile should be reused');
      if(op==='check'){
        if(formReady)return 'form_ready';
        throw new Error('browser_not_foreground');
      }
      if(op==='fill'){
        assert.ok(existsSync(holdPath(app.config.mobile)));
        return 'filled';
      }
      return 'safe';
    },async()=>'fixtureUSB');
    const scope=inbox.scopeForOwner();
    await inbox.arm(scope,taskId);
    await until(()=>ops.includes('safe')&&!existsSync(holdPath(app.config.mobile)));
    assert.equal(app.store.getTask(taskId)?.waitingFor,'private_fill');
    formReady=true;
    writeFileSync(app.config.mobile.controlFile!,JSON.stringify({paused:true}));
    await inbox.resumeReady();
    assert.ok(!ops.includes('fill'));
    writeFileSync(app.config.mobile.controlFile!,JSON.stringify({paused:false}));
    await inbox.resumeReady();
    assert.equal(app.store.getTask(taskId)?.waitingFor,'private_review');
    assert.deepEqual(ops,['check','identity','check','safe','check','fill','safe']);
  }finally{await app.close();}
});

test('a restarted service only clears a submitted legacy hold after the broker proves it safe',async()=>{
  const app=await setupPrivate();
  try{
    const id=registration(app,'weixin'),serial='fixtureUSB';
    let safe=false;
    const inbox=new ProfileInbox(app.control,async(op,_scope,_serial,opts)=>{
      assert.equal(op,'safe');
      assert.equal(opts?.native,false);
      if(!safe)throw new Error('private_form_open');
      return 'safe';
    });
    const scope=inbox.scopeForOwner();
    app.store.db.prepare("INSERT INTO private_intakes VALUES(?,?,?,'filled',?)").run(scope,id,serial,1);
    app.store.updateTask(id,{state:'done',checkpoint:{submitted:true,waitReason:'private_review',holdMobileQueue:true}});
    const hold=holdPath(app.config.mobile);
    writeFileSync(hold,JSON.stringify({scope,serial}));
    writeFileSync(app.config.mobile.controlFile!,JSON.stringify({paused:true}));
    assert.equal(await inbox.reconcile(),false);
    assert.ok(existsSync(hold));
    safe=true;
    assert.equal(await inbox.reconcile(),true);
    assert.equal(existsSync(hold),false);
    assert.equal(app.store.db.prepare('SELECT stage FROM private_intakes WHERE scope=?').get(scope)?.stage,'submitted');
    assert.equal((app.store.getTask(id)?.checkpoint as any).holdMobileQueue,false);
    assert.deepEqual(JSON.parse(readFileSync(app.config.mobile.controlFile!,'utf8')),{paused:true});
  }finally{await app.close();}
});

test('a restart does not reopen a missing native prompt, and a stale safety check cannot remove a newer hold',async()=>{
  const app=await setupPrivate();
  try{
    const id=registration(app,'lab:local-fixture'),serial='fixtureUSB',ops:string[]=[];
    const inbox=new ProfileInbox(app.control,async op=>{
      ops.push(op);
      if(op==='identity')return 'missing_identity';
      if(op==='safe')return 'safe';
      assert.fail('reconciliation should neither prompt nor fill');
    });
    const scope=inbox.scopeForOwner();
    app.store.db.prepare("INSERT INTO private_intakes VALUES(?,?,?,'prompting',?)").run(scope,id,serial,Date.now());
    holdPhone(app.config.mobile,scope,serial,id);
    assert.equal(await inbox.reconcile(),true);
    assert.deepEqual(ops,['identity','safe']);
    assert.equal(app.store.getTask(id)?.waitingFor,'manual_profile');
    holdPhone(app.config.mobile,scope,serial,id);
    const hold=holdPath(app.config.mobile);
    const original=JSON.parse(readFileSync(hold,'utf8'));
    assert.equal(await releasePhone(app.config.mobile,async()=>{
      writeFileSync(hold,JSON.stringify({...original,nonce:'replacement'}));
      return 'safe';
    }),false);
    assert.ok(existsSync(hold));
    assert.equal(JSON.parse(readFileSync(hold,'utf8')).nonce,'replacement');
  }finally{await app.close();}
});

test('legacy wake recovery is claimed once per queued task and paused users get only read-only checks',async()=>{
  const app=await setupPrivate();
  try{
    const id=registration(app,'weixin'),serial='fixtureUSB';
    app.config.mobile.device=serial;
    let ready=false;
    const modes:(string|undefined)[]=[];
    const invoke=async(_op:string,_scope:string,_serial:string,opts?:{recoverControlFile?:string})=>{
      modes.push(opts?.recoverControlFile);
      if(ready)return 'safe';
      throw new Error('browser_not_foreground');
    };
    const inbox=new ProfileInbox(app.control,invoke,async()=>serial);
    const scope=inbox.scopeForOwner(),hold=holdPath(app.config.mobile),manual=app.config.mobile.controlFile!;
    const queue=()=>{
      const pending=app.store.createTask(app.config.owner.id,'查询','mobile_task','dm');
      app.store.updateTask(pending.id,{state:'queued',waitingFor:'mobile_paused'});
    };
    app.store.db.prepare("INSERT INTO private_intakes VALUES(?,?,?,'submitted',?)").run(scope,id,serial,1);
    writeFileSync(hold,JSON.stringify({scope,serial}));
    assert.equal(await inbox.reconcile(),false);
    queue();
    writeFileSync(manual,JSON.stringify({paused:true}));
    assert.equal(await inbox.reconcile(),false);
    writeFileSync(manual,JSON.stringify({paused:false}));
    assert.equal(await inbox.reconcile(),false);
    const restarted=new ProfileInbox(app.control,invoke,async()=>serial);
    assert.equal(await restarted.reconcile(),false);
    queue();
    ready=true;
    assert.equal(await restarted.reconcile(),true);
    assert.deepEqual(modes,[undefined,undefined,manual,undefined,manual]);
    assert.equal(existsSync(hold),false);
  }finally{await app.close();}
});

test('generic holds use the bound app safety proof and accept the attached USB despite a Wi-Fi default',async()=>{
  const app=await setupPrivate();
  try{
    const wifi='http://100.64.0.10:8080';
    app.config.mobile.device=wifi;
    let safe=false;
    let calls=0;
    const inbox=new ProfileInbox(app.control,async(op,_scope,_serial,opts)=>{
      calls++;
      assert.equal(op,'app-safe');
      assert.deepEqual(opts?.appSafe,{keys:[],binding:{serial:'fixtureUSB',
        controlFile:app.config.mobile.controlFile,displayId:0,package:'test.mobile.fixture',activity:undefined,fields:[]}});
      return safe?'safe':'manual';
    },async()=>'fixtureUSB');
    const hold=holdPath(app.config.mobile);
    const marker={kind:'generic_mobile',scope:inbox.scopeForOwner(),taskId:'task_fixture',
      serial:'fixtureUSB',package:'test.mobile.fixture',displayId:0,pid:1234,
      nonce:'01234567-89ab-cdef-0123-456789abcdef',phase:'possible_write'};
    writeFileSync(hold,JSON.stringify(marker),{mode:0o600});
    assert.equal(await inbox.reconcile(),false);
    assert.ok(existsSync(hold));
    safe=true;
    assert.equal(await inbox.reconcile(),true);
    assert.equal(existsSync(hold),false);
    assert.equal(calls,2);
    safe=false;
    writeFileSync(hold,JSON.stringify({...marker,phase:'before_write'}),{mode:0o600});
    assert.equal(await inbox.reconcile(),false);
    assert.ok(existsSync(hold));
    assert.equal(calls,3);
    writeFileSync(hold,JSON.stringify({...marker,scope:'b'.repeat(64)}),{mode:0o600});
    assert.equal(await inbox.reconcile(),false);
    assert.ok(existsSync(hold));
    assert.equal(calls,3);
    writeFileSync(hold,JSON.stringify({...marker,serial:'http://100.64.0.11:8080'}),{mode:0o600});
    assert.equal(await inbox.reconcile(),false);
    assert.ok(existsSync(hold));
    assert.equal(calls,3);
    writeFileSync(hold,JSON.stringify({scope:'b'.repeat(64),serial:'fixtureUSB'}),{mode:0o600});
    assert.equal(await inbox.reconcile(),false);
    assert.ok(existsSync(hold));
    assert.equal(calls,3);
  }finally{await app.close();}
});

test('cancelling the registration aborts an active native prompt and ignores a late save result',async()=>{
  const app=await setupPrivate();
  try{
    const id=registration(app,'lab:local-fixture');
    const ops:string[]=[];
    let signal:AbortSignal|undefined;
    const inbox=new ProfileInbox(app.control,async(op,_scope,_serial,options)=>{
      ops.push(op);
      if(op==='check')return 'form_ready';
      if(op==='identity')return 'missing_identity';
      if(op==='prompt'){
        signal=options?.signal;
        assert.ok(signal);
        return new Promise(resolve=>signal!.addEventListener('abort',()=>resolve('saved'),{once:true}));
      }
      if(op==='safe')return 'safe';
      assert.fail('cancelled registration must not fill');
    },async()=>'fixtureUSB');
    const scope=inbox.scopeForOwner();
    await inbox.arm(scope,id);
    await until(()=>!!signal);
    app.store.updateTask(id,{state:'cancelled'});
    await inbox.taskCancelled(id);
    assert.ok(signal?.aborted);
    await until(()=>!existsSync(holdPath(app.config.mobile)));
    assert.deepEqual(ops,['check','identity','prompt','safe']);
    assert.equal(app.store.getTask(id)?.state,'cancelled');
    assert.equal(app.store.db.prepare('SELECT stage FROM private_intakes WHERE scope=?').get(scope)?.stage,'cancelled');
  }finally{await app.close();}
});

test('private ingress recognizes labeled values without intercepting ordinary privacy language',()=>{
  assert.ok(looksLikePrivateIdentity('证件号码：A1234567'));
  assert.ok(looksLikePrivateIdentity('私密保存 private.email=fixture@example.test'));
  assert.ok(looksLikePrivateIdentity('11010119900212001X'));
  assert.equal(looksLikePrivateIdentity('怎么管理私密资料？'),false);
  assert.equal(looksLikePrivateIdentity('帮我核对网站需要的证件类型'),false);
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
