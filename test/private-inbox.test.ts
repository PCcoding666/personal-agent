import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {readFileSync,existsSync,mkdtempSync,writeFileSync} from 'node:fs';
import {setImmediate} from 'node:timers/promises';
import {setup,dm} from './helpers.ts';
import {DEFAULT_CONFIG} from '../src/core/config.ts';
import {looksLikePrivateIdentity,parseIdentity,ProfileInbox} from '../src/private/inbox.ts';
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

// ---- Issue #64 回归：looksLikePrivateIdentity 必须先 NFKC 归一化并去掉零宽字符 ----
// 合成夹具号码，与既有测试一致，非真实证件。
const FIXTURE_ID='11010119900212001X';
/** ASCII 字母/数字 → 全角（U+FF01–U+FF5E 区段）。 */
const fullWidth=(s:string)=>s.replace(/[0-9A-Za-z]/g,c=>String.fromCharCode(c.charCodeAt(0)+0xfee0));
/** 隔一个字符转全角，构造全角/半角混排。 */
const mixedWidth=(s:string)=>[...s].map((c,i)=>i%2===1?fullWidth(c):c).join('');
const zeroWidth=(s:string,zw='\u200b')=>[...s].join(zw);

test('全角、混排、空格分隔、零宽字符的证件号码与带标签私密值都要被识别',()=>{
 const cases:Record<string,string>={
  '全角18位带标签无姓名':'证件号码：'+fullWidth(FIXTURE_ID),
  '全角18位裸号':fullWidth(FIXTURE_ID),
  '全角半角混排带标签':'证件号码：'+mixedWidth(FIXTURE_ID),
  '全角半角混排裸号':mixedWidth(FIXTURE_ID),
  '空格分隔的18位':'110101 19900212 001X',
  '逐位空格分隔':'1 1 0 1 0 1 1 9 9 0 0 2 1 2 0 0 1 X',
  '零宽空格分隔':zeroWidth(FIXTURE_ID),
  '零宽非连接符分隔':zeroWidth(FIXTURE_ID,'\u200c'),
  '零宽连接符分隔':zeroWidth(FIXTURE_ID,'\u200d'),
  'BOM 分隔':zeroWidth(FIXTURE_ID,'\ufeff'),
  '软 hyphen 分隔':zeroWidth(FIXTURE_ID,'\u00ad'),
  'word joiner 分隔':zeroWidth(FIXTURE_ID,'\u2060'),
  'LTR 标记分隔':zeroWidth(FIXTURE_ID,'\u200e'),
  'RTL 标记分隔':zeroWidth(FIXTURE_ID,'\u200f'),
  'variation selector FE0F 分隔':zeroWidth(FIXTURE_ID,'\ufe0f'),
  'variation selector FE00 分隔':zeroWidth(FIXTURE_ID,'\ufe00'),
  '混合不可见字符分隔':[...FIXTURE_ID].map((c,i)=>c+['\u00ad','\u2060','\u200e','\u200f','\ufe0f','\u200b'][i%6]).join(''),
  '带标签数字夹 word joiner':'证件号码：'+zeroWidth(FIXTURE_ID,'\u2060'),
  // fix1c（独立审查 Medium）：更多不可见字符家族，性质完备剥离前先失败
  'math invisible U+2061 分隔':zeroWidth(FIXTURE_ID,'\u2061'),
  'math invisible U+2062 分隔':zeroWidth(FIXTURE_ID,'\u2062'),
  'math invisible U+2063 分隔':zeroWidth(FIXTURE_ID,'\u2063'),
  'math invisible U+2064 分隔':zeroWidth(FIXTURE_ID,'\u2064'),
  'bidi isolate U+2066 分隔':zeroWidth(FIXTURE_ID,'\u2066'),
  'bidi isolate U+2069 分隔':zeroWidth(FIXTURE_ID,'\u2069'),
  'bidi embed U+202A 分隔':zeroWidth(FIXTURE_ID,'\u202a'),
  'bidi override U+202E 分隔':zeroWidth(FIXTURE_ID,'\u202e'),
  'Arabic letter mark U+061C 分隔':zeroWidth(FIXTURE_ID,'\u061c'),
  'combining grapheme joiner U+034F 分隔':zeroWidth(FIXTURE_ID,'\u034f'),
  'VS supplement U+E0100 分隔':zeroWidth(FIXTURE_ID,'\u{e0100}'),
  'tag U+E0020 分隔':zeroWidth(FIXTURE_ID,'\u{e0020}'),
  'Hangul filler U+115F 分隔':zeroWidth(FIXTURE_ID,'\u115f'),
  'Hangul filler U+1160 分隔':zeroWidth(FIXTURE_ID,'\u1160'),
  'Hangul filler U+3164 分隔':zeroWidth(FIXTURE_ID,'\u3164'),
  'Hangul filler U+FFA0 分隔':zeroWidth(FIXTURE_ID,'\uffa0'),
  'braille blank U+2800 分隔':zeroWidth(FIXTURE_ID,'\u2800'),
  'Mongolian vowel separator U+180E 分隔':zeroWidth(FIXTURE_ID,'\u180e'),
  'Mongolian FVS U+180B 分隔':zeroWidth(FIXTURE_ID,'\u180b'),
  'shorthand format U+1BCA0 分隔':zeroWidth(FIXTURE_ID,'\u{1bca0}'),
  'musical format U+1D173 分隔':zeroWidth(FIXTURE_ID,'\u{1d173}'),
  'Khmer inherent vowel U+17B4 分隔':zeroWidth(FIXTURE_ID,'\u17b4'),
  '护照标签夹 U+2062':'护照\u2062号：E12345678',
  '验证码标签夹 U+180E':'验证\u180e码：834921',
  'private 命令夹 U+2062':'private.email\u2062＝x',
  '全角数字夹 tag 字符':[...fullWidth(FIXTURE_ID)].join('\u{e0020}'),
  '标签里夹零宽字符':'证件\u200b号码：'+FIXTURE_ID,
  '全角标签冒号与数字':'证件号码：'+fullWidth(FIXTURE_ID),
  '身份证号标签全角':'身份证号：'+fullWidth(FIXTURE_ID),
  '护照号标签全角':'护照号：'+fullWidth('E12345678'),
  '全角手机号标签':'手机号：'+fullWidth('13800000000'),
  '全角等号私密命令':'private.email＝fixture@example.test',
 };
 for(const [name,text] of Object.entries(cases))assert.ok(looksLikePrivateIdentity(text),`应识别：${name}`);
});

test('parseIdentity 接受 ⇒ looksLikePrivateIdentity 必为 true（生成器往返性质）',()=>{
 const names=['欧阳测试','张测试','李测试'];
 const kinds=['身份证','大陆居民身份证'];
 const seps=[' ','｜','|','\n'];
 let accepted=0;
 for(const name of names)for(const kind of kinds)for(const sep of seps){
  const base=`${name}${sep}${kind}${sep}${FIXTURE_ID}`;
  const variants=[base,fullWidth(base),mixedWidth(base),
   `姓名：${name}，证件类型：${kind}，证件号码：${FIXTURE_ID}`,
   `姓名：${name}，证件类型：${kind}，证件号码：${fullWidth(FIXTURE_ID)}`,
   `私密 ${name}|${kind}|${FIXTURE_ID}`];
  for(const raw of variants){
   if(parseIdentity(raw)){
    accepted++;
    assert.ok(looksLikePrivateIdentity(raw),`looksLike 应覆盖 parseIdentity 接受的输入：${JSON.stringify(raw)}`);
   }
  }
 }
 assert.ok(accepted>=names.length*kinds.length*seps.length,'生成器必须产生足够多的可解析样本，性质不能空转');
});

test('普通中文对话（含全角数字、零宽字符与分散数字）不被误判为私密资料',()=>{
 const topics=['今天天气不错','帮我查一下附近的粤菜馆','明天晚上七点四个人订位','这个功能怎么用',
  '怎么管理私密资料？','帮我核对网站需要的证件类型','排队要多久','取号怎么操作','验证码是什么',
  '密码忘了怎么办','收货地址在哪里看','帮我看看这个报名页','演唱会什么时候开票','快递到哪了'];
 const fragments=['1','12','123','1234','12345','123456','2026','19:00','2026-11-01','１００',
  '第１名','①②③','3.5','100元','4人','11:30-23:30','138 0000 0000','订单号 123456789012 共 3 件',
  '前面 5 桌，预计 30 分钟','A23 号','满 200 减 30','第 19 届','20 点开抢','19900212 生日'];
 const ordinary:string[]=[];
 for(const t of topics)for(const n of fragments){
  ordinary.push(`${t}，${n}`);
  ordinary.push(`${t} ${n}。`);
  ordinary.push(fullWidth(`${t}，${n}`));
 }
 ordinary.push('验证码： ','密码：','手机号：','证件号码：','private.email 是什么','怎么取消排队');
 // 不可见字符夹在普通文本/普通数字组里：去掉后也不得拼出证件号形态。
 const invisibles=['\u00ad','\u200b','\u200e','\u200f','\u2060','\ufeff','\ufe0f'];
 for(const t of topics)for(const zw of invisibles)ordinary.push([...t].join(zw)+'，123456');
 for(const zw of invisibles){
  ordinary.push(`订单号 12${zw}34${zw}56${zw}78${zw}90${zw}12 共 3 件`);
  ordinary.push(`138${zw}0000${zw}0000`);
  ordinary.push(`前面 5 桌，预计 ${zw}30 分钟`);
 }
 // fix1c 诱饵：更多不可见家族夹在普通文本/普通数字组里，剥离后仍不得拼出证件号形态。
 const decoys=['\u2062','\u2066','\u202a','\u061c','\u034f','\u{e0100}','\u{e0020}','\u3164','\u2800','\u180e','\u{1bca0}','\u{1d173}','\u17b4'];
 for(const t of topics)for(const zw of decoys)ordinary.push([...t].join(zw)+'，123456');
 for(const zw of decoys){
  ordinary.push(`订单号 12${zw}34${zw}56${zw}78${zw}90${zw}12 共 3 件`);
  ordinary.push(`138${zw}0000${zw}0000`);
  ordinary.push(`前面 5 桌，预计 ${zw}30 分钟`);
 }
 assert.ok(ordinary.length>500,'生成器规模不足');
 const falsePositives=ordinary.filter(t=>looksLikePrivateIdentity(t));
 assert.deepEqual(falsePositives,[],`普通文本误判 ${falsePositives.length}/${ordinary.length}`);
});

test('全角证件号码的私信同样被拦在事件落库之前',async()=>{
 const app=await setup();
 try{
  const count=()=>Number(app.store.db.prepare('SELECT COUNT(*) AS n FROM events').get()!.n);
  const before=count();
  const r=await app.control.ingest(dm('证件号码：'+fullWidth(FIXTURE_ID)));
  assert.equal(r.outcome,'filtered_out');
  assert.equal(count(),before,'私密内容不落库');
  const r2=await app.control.ingest(dm('110101 19900212 001X'));
  assert.equal(r2.outcome,'filtered_out');
  assert.equal(count(),before);
 }finally{await app.close();}
});

// ---- Issue #76 回归：Cf \ (Default_Ignorable ∪ {U+2800,U+FFF9-FFFB}) 的 exotic 格式字符 ----
// fix1c 用 Default_Ignorable_Code_Point 性质类剥离，但 Kaithi number sign、阿拉伯数字标记、
// 埃及圣书体连接符等 Cf 并非 Default_Ignorable，残差集漏剥；夹在数字间可绕过全部检测分支。
// 用性质逃逸动态枚举残差集（自维护，Unicode 升级不遗漏），逐码点用独立合成号码验证。
const exoticCfResidual=(()=>{const out:number[]=[];for(let cp=0;cp<=0x10ffff;cp++){const ch=String.fromCodePoint(cp);
 if(/\p{Cf}/u.test(ch)&&!/\p{Default_Ignorable_Code_Point}/u.test(ch)&&cp!==0x2800&&!(cp>=0xfff9&&cp<=0xfffb))out.push(cp);}return out;})();
/** 独立合成 18 位夹具（非真实证件）：区划码固定，出生年/月/日与顺序码随 i 变化，保证逐条唯一。 */
const syntheticId=(i:number)=>{const year=1990+(i%30),month=1+(i%12),day=1+(i%28),seq=String(100+i).padStart(3,'0');
 return `110101${year}${String(month).padStart(2,'0')}${String(day).padStart(2,'0')}${seq}X`;};
/** 独立合成护照夹具（非真实证件）。 */
const syntheticPassport=(i:number)=>'E'+String(10000000+i*137).slice(0,8);
const joinWith=(s:string,ch:string)=>[...s].join(ch);
const cfHex=(cp:number)=>'U+'+cp.toString(16).toUpperCase().padStart(4,'0');

test('exotic Cf（非 Default_Ignorable）夹在数字间必须被识别：裸号/带标签/护照号',()=>{
 assert.ok(exoticCfResidual.length>=22,'残差集枚举规模不足（Unicode 15.1 基线 22；U+13439–1343F 于 Unicode 16 加入后为 29，CI Node 24）');
 exoticCfResidual.forEach((cp,i)=>{
  const ch=String.fromCodePoint(cp),hex=cfHex(cp);
  const id=syntheticId(i),pp=syntheticPassport(i);
  assert.ok(looksLikePrivateIdentity(joinWith(id,ch)),`${hex} 裸号数字间应识别`);
  assert.ok(looksLikePrivateIdentity('证件号码：'+joinWith(id,ch)),`${hex} 带标签数字间应识别`);
  assert.ok(looksLikePrivateIdentity('护照号：'+joinWith(pp,ch)),`${hex} 护照号数字间应识别`);
 });
});

test('exotic Cf 家族不得过度拦截正常文本（诱饵 + 合法上下文锚点 + 连字符订单号）',()=>{
 const ordinary:string[]=[];
 const topics=['今天天气不错','帮我查一下附近的粤菜馆','明天晚上七点四个人订位','排队要多久','快递到哪了'];
 // 诱饵：exotic Cf 夹在普通文本/普通数字组里，剥离后不得拼出证件号形态。
 for(const cp of exoticCfResidual){const ch=String.fromCodePoint(cp);
  for(const t of topics)ordinary.push([...t].join(ch)+'，123456');
  ordinary.push(`订单号 12${ch}34${ch}56${ch}78${ch}90${ch}12 共 3 件`);
  ordinary.push(`138${ch}0000${ch}0000`);
 }
 // 连字符订单号锚点：合法负样本。过度剥离连字符会把分段数字拼成 18 位证件号 → 误判。
 ordinary.push('订单 110101-19900212-001X 共3件','快递单号 110101-1990-0212-001X','订单 110101-19900212-0019 共1件');
 // 合法上下文锚点：这些格式字符在真实文本里与阿拉伯-印度数字/卡伊提数字/埃及圣书体/叙利亚文共用，
 // 剥离它们不得把普通文本误判为私密资料（这些数字 NFKC 不折叠成 ASCII，故不会拼出证件号）。
 ordinary.push('\u0600\u0661\u0662\u0663','\u06dd\u0661\u0662','\u{110bd}\u{11066}\u{11067}',
  '\u{13430}\u{13000}\u{13431}','\u070f\u0710\u0712');
 // CJK/emoji/全角/合法标点/variation selector 锚点（既有处理不得回归）。
 ordinary.push('🍜📱✅ 中文测试','第１名，１００元','中文，。！？；：（）【】','e\u0301a\u0308o\u0303','\ufe0f🍜');
 assert.ok(ordinary.length>150,'生成器规模不足');
 const falsePositives=ordinary.filter(t=>looksLikePrivateIdentity(t));
 assert.deepEqual(falsePositives,[],`exotic Cf 正常文本误判 ${falsePositives.length}/${ordinary.length}`);
});

// ---- Issue #84 回归：不可见字符夹在「姓名|证件种类|非18位号码」分隔处或字段内 ----
test('Issue #84：不可见字符夹在「姓名|证件种类|非18位号码」分隔处必须被拦截且不改 parseIdentity 原文语义',()=>{
 const probes=['\u200b','\u200c','\ufeff','\u2060','\u2800','\u0600','\u06dd','\u070f','\u{110bd}','\u{13430}','\ufff9'];
 const kinds=['港澳居民来往内地通行证','台湾居民来往大陆通行证','定居国外的中国公民护照','外国人永久居留身份证'];
 probes.forEach((ch,i)=>{
  const kind=kinds[i%kinds.length];
  const num=`H${String(10000000+i*197).slice(0,8)}`;
  const atSep=`林晓明|${kind}|${ch}${num}`;
  const inNum=`林晓明|${kind}|${num.slice(0,3)}${ch}${num.slice(3)}`;
  const inKind=`林晓明|${kind.slice(0,3)}${ch}${kind.slice(3)}|${num}`;
  const inName=`林${ch}晓明|${kind}|${num}`;
  // parseIdentity(text) 原文导出语义不得改变（注：U+FEFF 属 JS \s，分隔处原本即可命中，但号码内部仍不命中）
  if(!/\s/u.test(ch))assert.equal(parseIdentity(atSep),undefined,`U+${ch.codePointAt(0)!.toString(16)} parseIdentity(atSep) 原文导出语义不得改变`);
  assert.equal(parseIdentity(inNum),undefined,`U+${ch.codePointAt(0)!.toString(16)} parseIdentity(inNum) 原文导出语义不得改变`);
  assert.ok(looksLikePrivateIdentity(atSep),`U+${ch.codePointAt(0)!.toString(16)} 分隔处应拦截`);
  assert.ok(looksLikePrivateIdentity(inNum),`U+${ch.codePointAt(0)!.toString(16)} 号码内应拦截`);
  assert.ok(looksLikePrivateIdentity(inKind),`U+${ch.codePointAt(0)!.toString(16)} 证件种类内应拦截`);
  assert.ok(looksLikePrivateIdentity(inName),`U+${ch.codePointAt(0)!.toString(16)} 姓名内应拦截`);
 });
});

test('Issue #84：夹不可见字符的非18位证件私信在事件落库前被过滤',async()=>{
 const app=await setup();
 try{
  const count=()=>Number(app.store.db.prepare('SELECT COUNT(*) AS n FROM events').get()!.n);
  const before=count();
  for(const text of [
   '林晓明|港澳居民来往内地通行证|\u200bH12345678',
   '陈志远|台湾居民来往大陆通行证|\u0600T87654321',
   '张伟|定居国外的中国公民护照|\u{13430}EA9988776',
   '王芳|外国人永久居留身份证|\u2800F11223344',
  ]){
   const r=await app.control.ingest(dm(text));
   assert.equal(r.outcome,'filtered_out',`应拦截：${text}`);
  }
  assert.equal(count(),before,'私密内容不得落库');
 }finally{await app.close();}
});
