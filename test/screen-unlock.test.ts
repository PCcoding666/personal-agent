import test from 'node:test';
import assert from 'node:assert/strict';
import { dm, setup } from './helpers.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { builtinWorkerPlugin } from '../src/plugins/workers/builtin.ts';
import type { MobileRequest, MobileResult } from '../src/mobile/runtime.ts';

async function lockedFixture() {
  let attempts = 0;
  const prompt = '请解锁 Redmi，原任务会自动继续。';
  const mobile = {...DEFAULT_CONFIG.mobile, enabled:true, device:'http://test.invalid:8080',
    run:async ():Promise<MobileResult> => {
      const common = {steps:0, device:'fixture', model:'fixture', artifactDir:'', submitted:false as const};
      if (++attempts <= 2) return {...common,status:'waiting_user',summary:prompt,waitReason:'screen_unlock',unlockBeforeLaunch:true};
      return {...common,status:'preview_ready',summary:'门店甲',candidates:[{name:'门店甲',distance:'500m',price:null,rating:null}]};
    },
  };
  const app = await setup({approval:{auto:true}, mobile}, [builtinWorkerPlugin({
    defaultCwd:'/tmp',handoffDir:'/tmp',mobile,
  })]);
  const outcome=await app.control.ingest(dm('帮我查一下我现在位置附近的粤菜聚餐地点'));
  assert.ok('taskId' in outcome && outcome.taskId);
  const id=outcome.taskId;
  await app.control.idle();
  return {app,id,attempts:()=>attempts,prompt};
}

test('locked nearby query keeps one task and one notice across rechecks and a relock', async () => {
  const {app,id,attempts,prompt} = await lockedFixture();
  try {
    assert.equal(app.store.getTask(id)?.waitingFor,'screen_unlock');
    await app.control.refreshScreenUnlock(async ()=>'locked');
    await app.control.refreshScreenUnlock(async ()=>'wrong_app');
    await app.control.refreshScreenUnlock(async ()=>'unavailable');
    await app.control.recover();
    assert.equal(attempts(),1);
    assert.equal((await app.control.command('me',{type:'answer',taskId:id,text:'好了',cmdId:'fake-answer'})).outcome,'error');
    app.advance(150);
    await app.watchdog.check();
    await app.control.refreshScreenUnlock(async (_opts,allowLaunch) => { assert.ok(allowLaunch); return 'unlocked'; });
    await app.control.idle();
    assert.equal(app.store.getTask(id)?.waitingFor,'screen_unlock');
    await app.control.refreshScreenUnlock(async ()=>'ready');
    await app.control.idle();
    assert.equal(attempts(),3);
    assert.equal(app.store.getTask(id)?.state,'done');
    assert.deepEqual(app.channel.sent.filter(m=>m.msg.text===prompt).map(m=>m.msg.taskId),[id]);
  } finally { await app.close(); }
});

test('a cancelled wait cannot be revived by a concurrent late unlock response', async () => {
  const {app,id,attempts} = await lockedFixture();
  try {
    let finish!: (value:'ready')=>void;
    const check=app.control.refreshScreenUnlock(()=>new Promise(resolve=>{finish=resolve;}));
    await app.control.refreshScreenUnlock(async ()=>{throw new Error('duplicate probe');});
    await app.control.command('me',{type:'cancel',taskId:id,cmdId:'cancel-fixture'});
    finish('ready');
    await check;
    await app.control.idle();
    assert.equal(app.store.getTask(id)?.state,'cancelled');
    assert.equal(attempts(),1);
  } finally {await app.close();}
});

test('an older wait for Meituan does not starve another task eligible to launch the app', async () => {
  const {app,id} = await lockedFixture();
  try {
    const before=app.store.getTask(id)!.checkpoint as Record<string,unknown>;
    app.store.updateTask(id,{checkpoint:{...before,unlockBeforeLaunch:false}});
    const next=app.store.createTask('me','附近餐厅','mobile_task','dm');
    app.store.updateTask(next.id,{state:'waiting_user',waitingFor:'screen_unlock',checkpoint:{...before,unlockBeforeLaunch:true}});
    await app.control.refreshScreenUnlock(async (_config,allowLaunch) => {
      assert.equal(allowLaunch,true);
      return 'unlocked';
    });
    await app.control.idle();
    assert.equal((app.store.getTask(next.id)!.checkpoint as any)?.screenResumeAttempt,1);
    assert.equal((app.store.getTask(id)!.checkpoint as any)?.screenResumeAttempt,undefined);
  } finally {await app.close();}
});

test('an undelivered unlock notice is dropped if its task was cancelled', async () => {
  const {app,id} = await lockedFixture();
  try {
    app.store.queueMessage('me',{type:'text',text:'未送达的提醒',taskId:id,data:{screenUnlockNotice:true}});
    await app.control.command('me',{type:'cancel',taskId:id,cmdId:'cancel-before-delivery'});
    await app.control.flushMessages();
    assert.equal(app.channel.sent.some(m=>m.msg.text==='未送达的提醒'),false);
  } finally {await app.close();}
});

function signal<T>() {
  let resolve!: (value:T) => void;
  const promise=new Promise<T>(done => {resolve=done;});
  return {resolve,promise};
}

for (const changeScenario of [false, true]) {
  test(`an append during the locked read preserves updated ${changeScenario ? 'scenario' : 'query'}`, async () => {
    const started = signal<void>();
    const locked = signal<void>();
    const calls: {scenario?:string;nearbyQuery?:string}[] = [];
    const common = {steps:0,device:'fixture',model:'fixture',artifactDir:'',submitted:false as const};
    const mobile = {...DEFAULT_CONFIG.mobile,enabled:true,device:'http://test.invalid:8080',
      run:async (req: MobileRequest):Promise<MobileResult> => {
        calls.push({scenario:req.scenario,nearbyQuery:req.nearbyQuery});
        if (calls.length === 1) {
          started.resolve();
          await locked.promise;
          return {...common,status:'waiting_user',summary:'请解锁',waitReason:'screen_unlock',unlockBeforeLaunch:true};
        }
        return {...common,status:'preview_ready',summary:'完成',candidates:[{name:'川菜馆',distance:'400m',price:null,rating:null}]};
      },
    };
    const app = await setup({approval:{auto:true},mobile},[builtinWorkerPlugin({defaultCwd:'/tmp',handoffDir:'/tmp',mobile})]);
    try {
      const first = await app.control.ingest(dm('帮我查一下我现在位置附近的粤菜聚餐地点'));
      assert.ok('taskId' in first && first.taskId);
      const id = first.taskId;
      await started.promise;
      const args = changeScenario
        ? {scenario:'taobao_water',goal:'改查整箱矿泉水'}
        : {scenario:'nearby_restaurants',nearbyQuery:'川菜',goal:'改查附近的川菜'};
      app.ctx.router = {decide:async () => ({action:'append',taskId:id,args})};
      await app.control.ingest(dm(args.goal));
      locked.resolve();
      await app.control.idle();
      const waiting=app.store.getTask(id)!;
      assert.equal((waiting.checkpoint as any).args.goal,args.goal);
      assert.equal(waiting.waitingFor, changeScenario ? 'question' : 'screen_unlock');
      await app.control.refreshScreenUnlock(async () => 'ready');
      await app.control.idle();
      if (changeScenario) {
        assert.equal(calls.length,1);
        await app.control.ingest(dm('好了'));
        await app.control.idle();
      }
      assert.deepEqual(calls.map(c=>c.scenario),['nearby_restaurants',args.scenario]);
      assert.equal(calls[1].nearbyQuery,changeScenario ? undefined : '川菜');
      assert.equal(app.store.getTask(id)?.state,'done');
    } finally {locked.resolve();await app.close();}
  });
}

test('changing the scenario while an unlock probe is in flight waits for an explicit reply',async () => {
  const {app,id,attempts} = await lockedFixture();
  try {
    const pending=signal<'ready'>();
    const refresh=app.control.refreshScreenUnlock(() => pending.promise);
    app.ctx.router={decide:async () => ({action:'append',taskId:id,args:{scenario:'taobao_water',goal:'查矿泉水'}})};
    await app.control.ingest(dm('换成查矿泉水'));
    pending.resolve('ready');
    await refresh;
    await app.control.idle();
    const task=app.store.getTask(id)!;
    assert.equal(task.waitingFor,'question');
    assert.equal((task.checkpoint as any).args.scenario,'taobao_water');
    assert.equal(attempts(),1);
  } finally {await app.close();}
});
