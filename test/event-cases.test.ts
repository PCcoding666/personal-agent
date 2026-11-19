import assert from 'node:assert/strict';
import {test} from 'node:test';
import {CaseManager} from '../src/events/cases.ts';
import {reviewEvidence,reviewFact,type ReviewEvidence} from '../src/events/review-sms.ts';
import {LlmRouter} from '../src/router/router.ts';
import {WeixinChannel} from '../src/plugins/channels/weixin.ts';
import {join} from 'node:path';
import {setup} from './helpers.ts';

test('review SMS identifies the edition and separates results from pending or conditional approval',()=>{
  const title='【火山引擎】2026冬季Force原动力大会';
  const row=(id:number,body:string,sender='1060000000')=>({id:String(id),date:100000+id,address:sender,body});
  const rows=[row(0,title+'，探索票报名已提交，审核中。'),row(1,'【火山引擎】Force探索票报名审核已通过。'),
    row(2,title+'探索票审核通过后方可入场。'),row(3,title+'探索票审核未通过。'),row(4,title+'全通票审核通过。'),
    row(5,title+'验证码为000000'),row(6,'【别的主办方】2026冬季Force大会探索票审核通过。'),
    row(7,'【火山引擎】Force探索票审核通过。','1069999999'),row(8,'【火山引擎】2025年Force探索票审核通过。')];
  const evidence=reviewEvidence(rows,100000);
  assert.deepEqual(evidence.map(e=>e.fact),['pending','approved','unclear','rejected']);
  assert(!JSON.stringify(evidence).includes('1060000000'));
  assert.deepEqual(reviewEvidence([],100),[]);
  for(const s of ['尚未通过审核','请查询是否审核通过','报名已提交，不代表审核通过','审核通过或未通过将另行通知'])
    assert.ok(!['approved','rejected'].includes(reviewFact(s)),s);
});

for(const scenario of ['approved','rejected','conflict'] as const){
  const outcome=scenario==='conflict'?'approved':scenario;
  test('central case management across restarts: '+scenario,async()=>{
    const app=await setup();
    try{
      const {control,store,ctx}=app;
      const wx=new WeixinChannel({stateDir:join(app.fx.root,'case-wx')});
      Object.defineProperties(wx,{botId:{value:'bot'},userId:{value:'peer'}});
      ctx.sources.set('weixin',wx);
      const sent:string[]=[];let transportReady=false;
      ctx.channels.set('weixin',{name:'weixin',async send(_,message){
        sent.push(String(message.data?.deliveryId));
        return {status:transportReady?'accepted':'deferred'};
      }});
      const task=store.createTask(app.config.owner.id,'报名','mobile_task','dm');
      store.updateTask(task.id,{state:'done',checkpoint:{selectedTicket:'探索票',submitted:true,registrationStatus:'pending_review',
        args:{scenario:'event_registration',registrationTarget:{url:'https://www.volcengine.com/event/force-2612'}}}});
      store.db.prepare("INSERT INTO private_intakes VALUES(?,?,?,'submitted',?)").run(control.profiles.scope('bot','peer'),task.id,'fixture',1);
      const tr=control.trace.id('task:'+task.id);control.trace.end(control.trace.start(tr,'submit_free_registration'));
      let offline=false,hasResult=false,wrong=true,conflict=false,calls=0,reads=0;
      const read=async(_:string,since:number)=>{
        reads++;if(offline)throw new Error('unavailable');
        const rows:ReviewEvidence[]=[{id:'p',source:'organizer_sms',at:since+1,fact:'pending'}];
        if(hasResult)rows.push({id:'r',source:'organizer_sms',at:since+2,fact:outcome});
        if(conflict)rows.push({id:'other',source:'organizer_sms',at:since+3,fact:outcome==='approved'?'rejected':'approved'});
        return rows;
      };
      ctx.router=new LlmRouter({name:'fixture',async chat(_,messages){
        calls++;
        assert(!JSON.stringify(messages).includes('1060000000'));
        return JSON.stringify(wrong?{decision:'close',outcome:'approved',evidenceId:'p'}:hasResult?
          {decision:'close',outcome,evidenceId:'r'}:{decision:'keep_open',outcome:'pending',evidenceId:'p'});
      }},'fixture');
      const c=new CaseManager(control,read);
      c.trackRegistration(task.id);c.trackRegistration(task.id);
      await c.tick();assert.equal(c.list()[0].reviewStatus,'unsupported_outcome');assert.equal(sent.length,0);
      wrong=false;await c.tick();assert.equal(c.list()[0].reviewStatus,'keep_open');
      offline=true;await c.tick();assert.equal(c.list()[0].sourceStatus,'unavailable');assert.equal(calls,2);
      hasResult=true;offline=false;const restored=new CaseManager(control,read);
      if(scenario==='conflict'){
        conflict=true;await restored.tick();assert.equal(restored.list()[0].reviewStatus,'conflicting_outcomes');assert.equal(sent.length,0);
        restored.stop(task.id);const old=reads;await restored.tick();assert.equal(reads,old);
        return;
      }
      await Promise.all([restored.tick(),restored.tick()]);
      assert.equal(restored.list()[0].state,'notifying');assert.equal(sent.length,1);
      transportReady=true;
      const again=new CaseManager(control,read);await again.tick();await again.tick();
      assert.equal(again.list()[0].state,'closed');assert.equal(again.list()[0].outcome,outcome);
      assert.equal(sent.length,2);assert.equal(sent[0],sent[1]);
      assert.equal((store.getTask(task.id)!.checkpoint as any).registrationStatus,outcome);
    }finally{await app.close();}
  });
}
