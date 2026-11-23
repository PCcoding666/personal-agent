import {test} from 'node:test';
import assert from 'node:assert/strict';
import {KeywordRouter, LlmRouter} from '../src/router/router.ts';
import {nearbyDecision, nearbySummary, validNearbyCandidates} from '../src/mobile/nearby.ts';
import {dm} from './helpers.ts';

test('WeChat nearby dining request uses restaurant search with and without a model', async () => {
  const request = '帮我查一下我现在位置附近的粤菜聚餐地点';
  const routers = [new KeywordRouter(),new LlmRouter({name:'stub',chat:async()=>{throw new Error('unneeded');}},'stub')];
  for (const router of routers) {
    const r=await router.decide({...dm(request),source:'weixin'},[],{search:()=>[],recentSessions:()=>[],runners:()=>[]});
    assert.equal(r.action,'new_task');
    if(r.action === 'new_task'){
      assert.equal(r.kind,'mobile_task');
      assert.deepEqual(r.args,{scenario:'nearby_restaurants',goal:request,nearbyQuery:'粤菜'});
    }
  }
});

test('a named restaurant after the location qualifier is preserved as the search term', () => {
  const d=nearbyDecision('帮我查一下我现在位置附近的陶陶居餐厅');
  assert.equal(d?.action,'new_task');
  if (d?.action === 'new_task') assert.equal(d.args?.nearbyQuery,'陶陶居');
});

test('explicit negation and a separate geographic origin cannot start a current-phone search', async () => {
  const routers = [new KeywordRouter(),new LlmRouter({name:'stub',chat:async()=>{throw new Error('unneeded');}},'stub')];
  const requests=['别查附近的粤菜','附近粤菜餐厅先别查','帮我查一下广州塔位置附近的粤菜餐厅','帮我查我家附近的粤菜'];
  for (const router of routers) for (const request of requests) {
    const d=await router.decide(dm(request),[],{search:()=>[],recentSessions:()=>[],runners:()=>[]});
    assert.equal(d.action,'reply');
    if(request.includes('广州塔') && d.action==='reply') assert.match(d.text,/广州塔/);
  }
});

test('booking, ticket, telephone, delivery and explicit app requests preserve their own routes', async () => {
  for (const text of ['用美团帮我订附近粤菜餐厅的位置','用美团帮我订位，附近粤菜馆','想吃附近粤菜，看看排多久',
    '帮我给附近粤菜馆打电话','在大众点评找附近的粤菜','外卖点一份附近的粤菜']) assert.equal(nearbyDecision(text),undefined);
  const router=new KeywordRouter();
  const ctx={search:()=>[],recentSessions:()=>[],runners:()=>[]};
  for (const [text,scenario] of [['用美团帮我订位，附近粤菜馆','meituan_booking'],['想吃附近海底捞，看看排多久','meituan_queue']]){
    const decision=await router.decide(dm(text),[],ctx);
    assert.equal(decision.action,'new_task');
    if(decision.action === 'new_task') assert.equal(decision.args?.scenario,scenario);
  }
});

test('successful nearby result requires candidate evidence and displays absent fields per store', () => {
  const candidates=[{name:'粤菜甲店',rating:null,price:'¥89',distance:'300m'},
                    {name:'粤菜乙店',rating:'4.5',price:null,distance:null}];
  assert.ok(validNearbyCandidates(candidates));
  assert.ok(!validNearbyCandidates([]));
  assert.ok(!validNearbyCandidates([{name:'没有证据的门店'}]));
  const result=nearbySummary('粤菜',candidates).split('\n');
  assert.match(result[1],/300m.*¥89.*未显示/);
  assert.match(result[2],/未显示.*未显示.*4.5/);
});
