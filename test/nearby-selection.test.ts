import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/control/store.ts';
import { nearbySelectionDecision, NEARBY_SELECTION_TTL_MS } from '../src/control/nearby-selection.ts';
import type { RouterDecision } from '../src/core/types.ts';

const ownerId = 'owner';
const binding = 'test-weixin-binding';
const now = new Date('2026-12-01T09:30:00Z');
const shops = ['南岸茶楼（东街店）', '南岸茶楼（河畔店）'];
const localData = {localOnly:true, localSession:'first'};
type Options = {
  names?: string[]; source?: string; owner?: string; scope?: string; data?: Record<string,unknown>;
  sent?: 0|1|2; createdAt?: Date;
};

function fixture(t: TestContext) {
  const store = new Store(':memory:', () => now);
  t.after(() => store.close());
  function card(options: Options = {}) {
    const {names = shops, source = 'weixin', owner = ownerId, scope = binding, sent = 1, createdAt = now} = options;
    const event = store.insertEvent({
      source, externalId: randomUUID(), ownerId: owner, senderId: owner, kind:'dm', text:'查附近的粤菜',
      payload: {nearbyScope:scope},
    })!;
    const task = store.createTask(owner, '附近餐厅', 'mobile_task', 'dm');
    store.enqueueForTask(task.id, event.id);
    store.updateTask(task.id,{state:'done'});
    const row = store.queueMessage(owner, {
      type:'text',text:'附近餐厅',taskId:task.id,data: options.data ?? {nearbyScope:scope},
      nearbyCard:{query:'粤菜',candidates:names.map(name => ({name,distance:null,price:null,rating:null}))},
    });
    store.db.prepare('UPDATE messages SET sent=?,created_at=? WHERE id=?').run(sent,createdAt.toISOString(),row);
    return {taskId:task.id, row};
  }
  const weixin = (text:string, active: string | undefined = binding, payload:unknown = {nearbyScope:binding}) =>
    nearbySelectionDecision(store.db,{source:'weixin',ownerId,text,payload},now,active);
  const lab = (text:string, payload:unknown, session='first') =>
    nearbySelectionDecision(store.db,{source:'lab:'+session,ownerId,text,payload},now);
  return {store,card,weixin,lab};
}

function replyText(d: RouterDecision | undefined) {
  assert.equal(d?.action,'reply');
  return d.text;
}

function expectQueue(d: RouterDecision | undefined, restaurant: string, partySize = 4) {
  assert.equal(d?.action,'new_task');
  assert.equal(d.kind,'mobile_task');
  assert.equal(d.args?.scenario,'meituan_queue');
  assert.deepEqual(d.args?.queueTarget,{restaurant,partySize});
  assert.equal(d.args?.takeTicket,undefined);
}

test('numbered read-only replies use original display order, while bare picks confirm their intent',t=>{
  const {card,weixin}=fixture(t);
  card();
  expectQueue(weixin('查第 2 家排队'),shops[1]);
  expectQueue(weixin('请帮我看看第二家现在的等位情况，6人'),shops[1],6);
  expectQueue(weixin('第１家排多久？'),shops[0]);
  assert.match(replyText(weixin('2')),/南岸茶楼（河畔店）/);
  assert.match(replyText(weixin('查第六家排队')),/只有 2 家/);
  assert.match(replyText(weixin('查第1家排队，31人')),/1 到 30/);
  assert.equal(weixin('帮我给第2家取号'),undefined);
  assert.equal(weixin('第2家排队以后帮我订位'),undefined);
  assert.equal(weixin('今天天气如何'),undefined);
});

test('owner, bound bot/peer, originating task source and actual accepted outbox state each isolate cards',t=>{
  const {card,weixin}=fixture(t);
  card({sent:0}); card({sent:2}); card({scope:'old-binding'}); card({owner:'other'});
  card({scope:'wrong-origin',data:{nearbyScope:binding}});
  card({source:'lab:first',data:{nearbyScope:binding}});
  card({data:{nearbyScope:binding,...localData}}); card({data:{nearbyScope:binding,quiet:true}});
  card({data:{nearbyScope:binding,nearbyAcceptedAt:new Date(now.getTime()+100).toISOString()}});
  card({createdAt:new Date(now.getTime()-NEARBY_SELECTION_TTL_MS-1)});
  card({createdAt:new Date(now.getTime()+1)});
  assert.match(replyText(weixin('查第1家排队')),/没有这张/);
  assert.match(replyText(weixin('2')),/没有这张/);
  card({names:['当前门店']});
  expectQueue(weixin('查第1家排队'),'当前门店');
  assert.match(replyText(weixin('查第1家排队','other-active-binding')),/没有这张/);
  assert.match(replyText(weixin('查第1家排队',binding,{})),/没有这张/);
  assert.match(replyText(weixin('查第1家排队','')),/没有这张/);
});

test('a delayed inbound ordinal cannot select a card displayed after the user wrote it',t=>{
  const {store,card}=fixture(t);
  const before = (ms: number) => new Date(now.getTime()-ms).toISOString();
  card({createdAt:new Date(before(10_000)),data:{nearbyScope:binding,nearbyAcceptedAt:before(100)}});
  const event={source:'weixin',ownerId,text:'查第1家排队',payload:{nearbyScope:binding},occurredAt:before(5_000)};
  assert.match(replyText(nearbySelectionDecision(store.db,event,now,binding)),/没有这张/);
  expectQueue(nearbySelectionDecision(store.db,{...event,occurredAt:before(400)},now,binding),shops[0]);
  assert.match(replyText(nearbySelectionDecision(store.db,{...event,occurredAt:before(-60_000),receivedAt:before(120)},now,binding)),/没有这张/);
});

test('older or ambiguous lists cannot silently select the newest card, and names can resolve ambiguity',t=>{
  const {card,weixin}=fixture(t);
  card();
  assert.match(replyText(weixin('[引用：旧餐厅清单]\n查第2家排队')),/请确认/);
  card({names:['别家饭馆','另一家分店']});
  const ambiguous=replyText(weixin('查第2家排队'));
  assert.match(ambiguous,/河畔店/);
  assert.match(ambiguous,/另一家分店/);
  assert.match(replyText(weixin('查南岸茶楼排队')),/多个可能的分店/);
  expectQueue(weixin('查 南岸茶楼(河畔店) 排队'),shops[1]);
  assert.match(replyText(weixin('南岸茶楼(河畔店)')),/要看等位情况/);
});

test('an explicit workbench button resolves its own local card only',t=>{
  const {card,lab,weixin}=fixture(t);
  const {taskId}=card({source:'lab:first',data:localData});
  card({source:'lab:first',data:localData,names:['其他会话结果','另一门店']});
  const input={nearbySelection:{taskId,index:2}};
  expectQueue(lab('查第2家排队',input),shops[1]);
  assert.match(replyText(lab('查第2家排队',input,'second')),/没有这张/);
  assert.match(replyText(lab('查第1家排队',input)),/没有这张/);
  assert.match(replyText(lab('查第2家排队',{nearbySelection:null})),/没有这张/);
  assert.match(replyText(weixin('查第2家排队',binding,{...input,nearbyScope:binding})),/没有这张/);
  const imported=card().taskId;
  assert.match(replyText(lab('查第2家排队',{nearbySelection:{taskId:imported,index:2}})),/没有这张/);
});

test('retries of the same snapshot do not make competing lists and identical branch names stay unresolved',t=>{
  const {store,card,weixin}=fixture(t);
  const {row}=card({names:['某某餐厅','某某餐厅']});
  store.db.prepare('INSERT INTO messages(owner_id,body,sent,created_at) SELECT owner_id,body,sent,created_at FROM messages WHERE id=?').run(row);
  assert.match(replyText(weixin('查第2家排队')),/无法仅凭这个名称识别门店/);
  assert.match(replyText(weixin('查某某餐厅排队')),/无法仅凭这个名称识别门店/);
});

test('a stale card still clarifies a bare number until another question supersedes it',t=>{
  const {store,card,weixin}=fixture(t);
  assert.equal(weixin('2'),undefined);
  const stale=new Date(now.getTime()-NEARBY_SELECTION_TTL_MS-1000);
  card({scope:'other-binding',createdAt:stale});
  assert.equal(weixin('2'),undefined);
  card({createdAt:stale});
  assert.match(replyText(weixin('2')),/重新查/);
  const prompt=store.queueMessage(ownerId,{type:'question',text:'请问需要几人桌？',data:{nearbyScope:binding}});
  store.markMessage(prompt,true);
  assert.equal(weixin('2'),undefined);
});
