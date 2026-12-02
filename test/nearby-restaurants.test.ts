import {test} from 'node:test';
import assert from 'node:assert/strict';
import {KeywordRouter, LlmRouter} from '../src/router/router.ts';
import {nearbyDecision, nearbySummary, validNearbyCandidates} from '../src/mobile/nearby.ts';
import {DEFAULT_CONFIG} from '../src/core/config.ts';
import {builtinWorkerPlugin} from '../src/plugins/workers/builtin.ts';
import {dm, setup} from './helpers.ts';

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

test('restart replays checked cards or legacy summaries without rerunning the phone or exposing damaged snapshots', async t => {
  const candidates = [{name:'河畔餐厅（西街店）', distance:null, price:null, rating:null}];
  let runs = 0;
  const app = await setup({approval:{auto:true}}, [builtinWorkerPlugin({
    defaultCwd:'.', handoffDir:'.', mobile:{...DEFAULT_CONFIG.mobile, enabled:true, run:async () => {
      runs++;
      return {status:'preview_ready', device:'fixture', model:'fixture', steps:1, artifactDir:'.', submitted:false, candidates, summary:'搜索完成'};
    }},
  })]);
  t.after(() => app.close());
  const goal = '查附近的粤菜';
  const routed = await app.control.ingest(dm(goal));
  assert.ok(routed.outcome === 'routed' && routed.taskId);
  const taskId = routed.taskId;
  await app.control.idle();
  const action = app.store.db.prepare('SELECT id, result FROM actions WHERE task_id=?').get(taskId)!;
  const original = JSON.parse(String(action.result));
  assert.deepEqual(original, {query:'粤菜', candidates});
  const legacy = nearbySummary('粤菜', candidates);
  const error = '已保存的餐厅清单无法核对，请重新查询。';
  for (const [result, expected] of [
    [String(action.result), legacy], [legacy, legacy], ['  {broken', error],
    [JSON.stringify({...original, extra:'private fixture marker'}), error],
    [JSON.stringify({...original, candidates:[{...candidates[0], extra:'private fixture marker'}]}), error],
  ]) {
    app.store.setActionState(String(action.id), 'committed', result);
    app.store.updateTask(taskId, {state:'running', checkpoint:{args:{scenario:'nearby_restaurants', goal, nearbyQuery:'粤菜'}}});
    await app.control.recover();
    await app.control.idle();
    assert.equal(app.store.getTask(taskId)?.result, expected);
    assert.equal(app.store.getTask(taskId)?.state, expected === error ? 'failed' : 'done');
    assert.equal(runs, 1);
  }
});
