import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setup } from './helpers.ts';
import { startWeb } from '../src/web/server.ts';
import { results, markSeen } from '../src/web/lab-home.ts';
import type { Guest } from '../src/control/access.ts';

const guest:Guest={id:'reader',active:true,label:'访客',perms:{task:true,context:false,screen:false,apps:[]}};
async function fixture(t:TestContext){
  const app=await setup();
  const store=app.store, owner=app.config.owner.id;
  app.config.mobile.artifactsDir=join(app.fx.root,'mobile','runs');
  const web=await startWeb(app,0,{deviceBusy:()=>false});
  t.after(async()=>{web.close();await app.control.idle();await app.close();});
  const get=async (path:string,body?:object):Promise<Record<string,any>>=>{
    const r=await fetch(web.url+'/api/lab/'+path,body?{method:'POST',body:JSON.stringify(body)}:{});
    return {status:r.status,...await r.json() as Record<string,any>};
  };
  const session=async(principal?:string)=>{
    const id=String((await get('sessions',{})).id);
    if(principal)store.db.prepare('UPDATE lab_sessions SET principal=? WHERE id=?').run(principal,id);
    return id;
  };
  const event=(id:string)=>store.insertEvent({ownerId:owner,source:'lab:'+id,kind:'dm',text:'查价格',externalId:randomUUID(),senderId:owner})!;
  const finish=(id:string,result:string)=>{
    const task=store.createTask(owner,'比价','generic','dm'),e=event(id);
    store.enqueueForTask(task.id,e.id);store.setEventStatus(e.id,'delivered',task.id);
    store.updateTask(task.id,{state:'done',result});
    return task.id;
  };
  return {app,store,get,event,session,finish};
}

test('结果搜索按来源隔离，忽略空格，隐藏私密信息和已删除的对话',async t=>{
  const {app,store,get,session,finish}=await fixture(t);
  const a=await session(),b=await session(guest.id);
  const id=finish(a,'相差 3 元。');
  finish(a,'验证码：829364');finish(b,'访客的两份清单');
  const forward=store.insertEvent({ownerId:app.config.owner.id,source:'lab:'+b,kind:'dm',externalId:'forward',senderId:app.config.owner.id,text:'更新'})!;
  store.enqueueForTask(id,forward.id);
  for(const q of ['相差','3 元','３元','2026-11-01']){
    assert.ok((await get('results?q='+encodeURIComponent(q))).items.some((r:any)=>r.id===id));
  }
  assert.equal(results(app,guest,'相差').items.length,0);
  assert.equal(results(app,guest,'访客').items.length,1);
  assert.doesNotMatch(JSON.stringify(results(app,undefined,'')),/829364/);
  assert.equal((await get('sessions/'+a+'/delete',{})).status,200);
  assert.equal(results(app,undefined,'相差').items.length,0);
});
test('不同设备读取同一个终态版本，旧版本无法消除新结果，访客不能代读',async t=>{
  const {app,get,store,session,finish}=await fixture(t);
  const id=finish(await session(),'已完成');
  const [r]=(await get('sessions')).updates.items;
  assert.equal(r.id,id);
  assert.equal(markSeen(app,guest,id,r.version),false);
  assert.equal((await get('seen',{taskId:id,version:r.version})).seen,true);
  assert.deepEqual((await get('sessions')).updates.items,[]);
  app.advance(1);
  store.updateTask(id,{state:'done',result:'已核对新结果'});
  assert.equal((await get('seen',{taskId:id,version:r.version})).status,409);
  assert.equal((await get('sessions')).updates.items.length,1);
  app.advance(7*24*60+1);
  assert.equal((await get('sessions')).updates.items.length,0);
  assert.equal(results(app,undefined,'新结果').items.length,1);
});
test('过期的未路由请求重启时不会自行重放，新消息仍可恢复',async t=>{
  const {app,event,get,session}=await fixture(t);
  const id=await session(),old=event(id);
  app.advance(61);
  const recent=event(id),routed:string[]=[];
  app.ctx.router={decide:async e=>{routed.push(e.externalId);return {action:'reply',text:'收到'};}};
  await app.control.recover();await app.control.idle();await app.control.recover();
  assert.deepEqual(routed,[recent.externalId]);
  const {messages}=await get('sessions/'+id+'?view=workspace');
  assert.equal(messages.find((m:any)=>m.clientId===old.externalId).status,'expired');
});
test('网络中断后可按同一消息标识对账，重试不产生第二个任务或泄露私密输入',async t=>{
  const {app,get,session}=await fixture(t);
  const id=await session(),url='sessions/'+id;
  const input={clientId:randomUUID(),text:'查一下车次'};let calls=0;
  app.ctx.router={decide:async()=>{calls++;return {action:'reply',text:'已收到'};}};
  await get(url+'/chat',input);await app.control.idle();
  await get(url+'/chat',input);await app.control.idle();
  const bad=await get(url+'/chat',{clientId:randomUUID(),text:'密码：仅用于测试'});
  assert.equal(bad.privateInput,true);
  const view=await get(url+'?view=workspace');
  assert.equal(view.messages.filter((m:any)=>m.clientId===input.clientId).length,1);
  assert.doesNotMatch(JSON.stringify(view),/仅用于测试/);
  assert.equal(calls,1);
});

test('可信草稿与偏好过滤联系人、登录信息和旧凭据', async()=>{
  const {draftAllowed}=await import(new URL('../src/web/lab-home.js',import.meta.url).href);
  const {sanitizePreferences}=await import('../src/core/preferences.ts');
  for(const text of ['private.address=TestRoad','联系人：测试','登录账号：test','登录\u200b账号：test',
    '以 test@example.invalid 为首选邮箱','私信发给 13912345678','LT'+'AI'+'X'.repeat(16)]){
    assert.equal(draftAllowed(text),false);
    assert.equal(sanitizePreferences(text),'');
  }
  assert.equal(draftAllowed('明天查询花市开放时间'),true);
});
test('旧消息损坏不导致工作台索引拒绝启动，旧审批入口不接受字符串布尔值',async t=>{
  const app=await setup();
  app.store.db.prepare("INSERT INTO messages(owner_id,body,created_at) VALUES (?, 'bad-json',?)").run(app.config.owner.id,app.now().toISOString());
  const web=await startWeb(app,0,{deviceBusy:()=>false});
  t.after(async()=>{web.close();await app.close();});
  const response=await fetch(web.url+'/api/approval',{method:'POST',body:JSON.stringify({approvalId:'approval',approve:'false'})});
  assert.equal(response.status,400);
  assert.equal((await fetch(web.url+'/api/lab/sessions')).status,200);
});

test('可信设备丢失 202 后重开只核对一次；撤销本机保存后旧页面不回写',async t=>{
  const {findChrome}=await import('../src/computer/chrome.ts');
  if(!findChrome())return t.skip('没有 Chrome');
  const {VisualBrowser}=await import('../src/verify/visual-e2e.ts');
  const app=await setup();
  app.config.mobile.artifactsDir=join(app.fx.root,'mobile','runs');
  const web=await startWeb(app,0,{deviceBusy:()=>false});
  const browser=new VisualBrowser(app.fx.root);
  t.after(async()=>{await browser.close();web.close();await app.control.idle();await app.close();});
  let routed=0;
  app.ctx.router={decide:async()=>{routed++;return {action:'reply',text:'收到这条指示'};}};
  await browser.start(390,844);
  const load=()=>browser.goto(web.url+'/lab',"() => document.getElementById('service-status')?.textContent==='在线'",'工作台可用');
  await load();
  await browser.eval(`(()=>{
    document.getElementById('trust-browser').click();
    const input=document.getElementById('input');
    const original=window.fetch.bind(window);
    window.fetch=async (url,opts)=>{
      const r=await original(url,opts);
      if(String(url).endsWith('/chat')&&r.status===202){
        window.lost=true;
        await new Promise(()=>{});
      }
      return r;
    };
    input.value='请查一下晚餐的价格';input.dispatchEvent(new Event('input'));
    document.getElementById('compose').requestSubmit();
  })()`);
  await browser.waitFor("()=>window.lost===true",5000,'模拟丢失回执');
  assert.ok(await browser.eval("Object.values(JSON.parse(localStorage.getItem('pa-draft-v2')))[0]?.clientId"));
  await browser.goto('about:blank','()=>!document.querySelector("#input")','关闭旧页面');
  await load();
  await browser.waitFor("()=>document.body.innerText.includes('收到这条指示')",5000,'从服务端读回');
  assert.equal(await browser.eval("document.getElementById('input').value"),'');
  assert.equal(routed,1);
  assert.equal(await browser.eval(`(()=>{
    localStorage.removeItem('pa-trusted');localStorage.removeItem('pa-draft-v2');
    const input=document.getElementById('input');
    input.value='旧页的新输入';input.dispatchEvent(new Event('input'));
    return localStorage.getItem('pa-draft-v2');
  })()`),null);
  assert.deepEqual(browser.pageExceptions,[]);
});
