import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, writeFileSync, symlinkSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {request as httpRequest} from 'node:http';
import {spawn} from 'node:child_process';
import {Store} from '../src/control/store.ts';
import {setup} from './helpers.ts';
import {startWeb} from '../src/web/server.ts';
import {ExecutionTrace} from '../src/control/trace.ts';
import {PRIVATE_MOBILE_EVIDENCE} from '../src/mobile/runtime.ts';

const RUN_A='2026-11-17T07-41-08-876Z-4b46859a';
const RUN_B='2026-11-17T07-42-08-876Z-4b46859b';
const PNG=Buffer.from('89504e470d0a1a0a00000000','hex');
async function fixture() {
  const app=await setup();
  app.config.mobile.artifactsDir=join(app.fx.root,'runs');
  mkdirSync(app.config.mobile.artifactsDir);
  const trace=new ExecutionTrace(app.store.db,app.now);
  const add=(title:string,source:string,state:'done'|'failed'|'waiting_user'='done')=>{
    const t=app.store.createTask('me',title,'mobile_task','dm');
    const e=app.store.insertEvent({source,externalId:t.id,ownerId:'me',senderId:'me',kind:'dm',text:title})!;
    app.store.setEventStatus(e.id,'delivered',t.id);app.store.enqueueForTask(t.id,e.id);
    app.store.updateTask(t.id,{state,result:state==='done'?'完成':'未完成'});
    return t;
  };
  const a=add('任务 A','lab:shared'), b=add('任务 B','lab:shared','failed');
  const ta=trace.id(`task:${a.id}`),tb=trace.id(`task:${b.id}`);
  trace.end(trace.start(ta,'worker'),'blocked','manual_takeover');
  app.advance(1);trace.end(trace.start(ta,'worker'),'success');
  trace.end(trace.start(tb,'route'),'error','router_error');
  const run=(name:string,id:string)=>{
    const p=join(app.config.mobile.artifactsDir,name);mkdirSync(p);
    writeFileSync(join(p,'request.json'),JSON.stringify({traceId:id,runId:id,apiKey:'request-secret-never-expose'}));
    writeFileSync(join(p,'trajectory.jsonl'),JSON.stringify({runId:id,stepId:'1',event:'end',phase:'action',name:'click',attempt:2,startedAt:'2026-11-01T01:00:00Z',endedAt:'2026-11-01T01:00:01Z',durationMs:1000,status:'blocked',reasonCode:'policy_rejected',ruleCode:'manual_takeover',artifacts:['final.png','request.json','../other.png']})+'\n{partial');
    writeFileSync(join(p,'result.json'),JSON.stringify({status:'blocked',summary:'需要手动接管',elapsedSec:1,apiKey:'result-secret-never-expose'}));
    writeFileSync(join(p,'final.png'),PNG);
  };
  run(RUN_A,ta);run(RUN_B,tb);
  const server=await startWeb(app,0,{captureScreen:async()=>{throw new Error('must not capture');},deviceBusy:()=>false});
  const get=async(path:string,options:RequestInit={})=>{const r=await fetch(server.url+path,options);return {status:r.status,body:await r.json() as any};};
  return {app,server,get,a,b,ta,tb,trace,add,close:async()=>{server.close();await app.close();}};
}

test('task list pages all sources, filters state, and excludes other owners',async()=>{
  const f=await fixture();try {
    f.add('微信任务','weixin');f.add('本机会话','codex');f.app.store.createTask('other','其他人的任务','generic');
    const first=await f.get('/api/tasks?limit=2');assert.equal(first.status,200);assert.equal(first.body.total,4);assert.equal(first.body.tasks.length,2);
    const second=(await f.get('/api/tasks?limit=2&offset=2')).body;
    assert.equal(new Set([...first.body.tasks,...second.tasks].map((t:any)=>t.id)).size,4);
    assert.deepEqual(new Set([...first.body.tasks,...second.tasks].flatMap((t:any)=>t.sources)),new Set(['lab:shared','weixin','codex']));
    const failed=(await f.get('/api/tasks?state=failed')).body;assert.deepEqual(failed.tasks.map((t:any)=>t.id),[f.b.id]);
    for(const q of ['limit=0','limit=99999','offset=-1','state=oops'])assert.equal((await f.get('/api/tasks?'+q)).status,400);
  }finally{await f.close();}
});

test('same-session tasks have isolated spans, messages and mobile runs without DB writes',async()=>{
  const f=await fixture();try {
    f.app.store.queueMessage('me',{taskId:f.a.id,type:'text',text:'A 的结果'});
    f.app.store.queueMessage('me',{taskId:f.b.id,type:'text',text:'B 的私有结果'});
    const before=f.app.store.db.prepare('SELECT total_changes() n').get()!.n;
    const view=(await f.get(`/api/tasks/${f.a.id}`)).body;
    assert.equal(view.task.id,f.a.id);assert.deepEqual(view.trace.map((s:any)=>s.name),['worker','worker']);assert.equal(view.trace[1].attempt,2);
    assert.deepEqual(view.runs.map((r:any)=>r.id),[RUN_A]);assert.equal(view.runs[0].steps[0].reason,'manual_takeover');
    assert.equal(view.runs[0].steps[0].artifacts.length,1);assert.doesNotMatch(JSON.stringify(view),/B 的私有结果|request-secret|result-secret/);
    assert.equal(f.app.store.db.prepare('SELECT total_changes() n').get()!.n,before);
    const foreign=f.app.store.createTask('other','foreign','generic');assert.equal((await f.get(`/api/tasks/${foreign.id}`)).status,404);
  }finally{await f.close();}
});

test('legacy tasks explicitly lack detailed spans; ambiguous shared traces fail closed',async()=>{
  const f=await fixture();try {
    const old=f.add('旧任务','cli');const legacy=(await f.get(`/api/tasks/${old.id}`)).body;
    assert.equal(legacy.traceCoverage,'missing');assert.equal(legacy.trace.length,0);assert.ok(legacy.notices.length);assert.ok(legacy.records.some((r:any)=>r.name==='event_received'));
    f.app.store.db.prepare('UPDATE execution_trace_links SET trace_id=? WHERE key=?').run(f.ta,`task:${f.b.id}`);
    const ambiguous=(await f.get(`/api/tasks/${f.a.id}`)).body;assert.equal(ambiguous.traceCoverage,'ambiguous');assert.deepEqual(ambiguous.trace,[]);assert.deepEqual(ambiguous.runs,[]);
  }finally{await f.close();}
});

test('evidence belongs to exact task; rejects request/log paths, symlinks and traversal',async()=>{
  const f=await fixture();try {
    const base=`/api/tasks/${f.a.id}/evidence/`;
    const image=await fetch(f.server.url+base+RUN_A+'/final.png');assert.equal(image.status,200);assert.equal(image.headers.get('content-type'),'image/png');assert.deepEqual(Buffer.from(await image.arrayBuffer()),PNG);
    for(const path of [RUN_B+'/final.png',RUN_A+'/request.json',RUN_A+'/%2e%2e%2frequest.json'])assert.equal((await fetch(f.server.url+base+path)).status,404);
    symlinkSync(join(f.app.config.mobile.artifactsDir,RUN_B,'final.png'),join(f.app.config.mobile.artifactsDir,RUN_A,'002-other.png'));
    assert.equal((await fetch(f.server.url+base+RUN_A+'/002-other.png')).status,404);
    symlinkSync(join(f.app.config.mobile.artifactsDir,RUN_A),join(f.app.config.mobile.artifactsDir,'2026-11-17T07-43-08-876Z-4b46859c'));
    assert.equal((await fetch(f.server.url+base+'2026-11-17T07-43-08-876Z-4b46859c/final.png')).status,404);
  }finally{await f.close();}
});

test('a completed protected run cannot reveal its historical captures or internal summary after the hold clears',async()=>{
  const f=await fixture();
  try{
    const dir=join(f.app.config.mobile.artifactsDir,RUN_A);
    writeFileSync(join(dir,PRIVATE_MOBILE_EVIDENCE),'',{mode:0o600});
    writeFileSync(join(dir,'result.json'),JSON.stringify({status:'preview_ready',privateOutcome:'filled',summary:'synthetic-unsafe-summary'}));
    const view=(await f.get(`/api/tasks/${f.a.id}`)).body;
    assert.doesNotMatch(JSON.stringify(view),/synthetic-unsafe-summary/);
    assert.deepEqual(view.runs[0].evidence,[]);
    assert.deepEqual(view.runs[0].steps[0].artifacts,[]);
    assert.equal((await fetch(f.server.url+`/api/tasks/${f.a.id}/evidence/${RUN_A}/final.png`)).status,404);
    assert.equal((await fetch(f.server.url+`/api/lab/evidence/${RUN_A}/final.png`)).status,423);
    assert.equal((await fetch(f.server.url+`/api/tasks/${f.b.id}/evidence/${RUN_B}/final.png`)).status,200);
  }finally{await f.close();}
});

test('read endpoints reject nonlocal Host, cross-origin and mutations before serving content',async()=>{
  const f=await fixture();try {
    for(const path of ['/tasks','/api/tasks',`/api/tasks/${f.a.id}`]) {
      for(const headers of [{host:'evil.invalid'},{origin:'https://evil.invalid'},{origin:'null'},{'sec-fetch-site':'cross-site'},{origin:'http://localhost:9999'}] as Record<string,string>[]) {
        const status=await new Promise<number|undefined>((resolve,reject)=>{const req=httpRequest(f.server.url+path,{headers},res=>{res.resume();resolve(res.statusCode);});req.on('error',reject);req.end();});
        // 非本机 Host 不再算管理员：没有登录，页面跳登录页，接口 401，同样拿不到内容。
        assert.equal(status,headers.host?(path.startsWith('/api/')?401:302):403,JSON.stringify(headers));
      }
      assert.equal((await fetch(f.server.url+path,{method:'POST'})).status,405);
    }
    assert.equal((await fetch(f.server.url+'/tasks',{headers:{origin:f.server.url}})).status,200);
  }finally{await f.close();}
});

test('public task text redacts credentials and never exports checkpoint or raw event payload',async()=>{
  const f=await fixture();process.env.PA_TRACE_TEST_SECRET='opaque-fixture-credential';try {
    f.app.store.db.prepare('UPDATE tasks SET title=?,result=?,checkpoint=? WHERE id=?').run('key sk-abcdefghijklmnopqrstuvwxyz123456','opaque-fixture-credential password=some-password-value',JSON.stringify({token:'checkpoint-private'}),f.a.id);
    const listResponse=await f.get('/api/tasks'),detailResponse=await f.get(`/api/tasks/${f.a.id}`);
    assert.equal(listResponse.status,200);assert.equal(detailResponse.status,200);
    const listed=JSON.stringify(listResponse.body),detail=JSON.stringify(detailResponse.body);
    for(const data of [listed,detail])assert.doesNotMatch(data,/sk-abcdefghijklmnopqrstuvwxyz|opaque-fixture-credential|some-password-value|checkpoint-private|apiKey|senderId/);
  }finally{delete process.env.PA_TRACE_TEST_SECRET;await f.close();}
});


test('standalone viewer reads legacy DB without schema writes or action endpoints',async()=>{
  const f=await fixture();
  const dbPath=join(f.app.fx.root,'viewer.db'), configPath=join(f.app.fx.root,'viewer-config.json');
  const store=new Store(dbPath);const t=store.createTask('me','独立只读任务','generic');store.close();
  writeFileSync(configPath,JSON.stringify({dbPath,mobile:{artifactsDir:f.app.config.mobile.artifactsDir}}));
  const child=spawn(process.execPath,['--no-warnings',resolve('scripts/task-traces.ts'),'--config',configPath,'--port','0'],{stdio:['ignore','pipe','pipe']});
  try {
    const url=await new Promise<string>((accept)=>{let output='';const timer=setTimeout(()=>accept(''),3000);child.stdout.on('data',chunk=>{output+=chunk;const m=output.match(/http:\/\/127\.0\.0\.1:\d+/);if(m){clearTimeout(timer);accept(m[0]);}});child.on('exit',()=>{clearTimeout(timer);accept('');});});
    assert.ok(url,'standalone viewer should start');
    const list=await (await fetch(url+'/api/tasks')).json() as any;assert.equal(list.total,1);
    const detail=await (await fetch(url+'/api/tasks/'+t.id)).json() as any;assert.equal(detail.traceCoverage,'missing');
    assert.equal((await fetch(url+'/api/ask',{method:'POST',body:'{"text":"must not execute"}'})).status,404);
    const root=await fetch(url+'/');assert.equal(root.url,url+'/tasks');assert.equal(root.status,200);
    const reqList=await fetch(url+'/api/requests');assert.equal(reqList.status,200);assert.equal(((await reqList.json()) as any).total,0);
    const byTask=await fetch(url+'/api/traces/'+t.id);assert.equal(byTask.status,200);assert.equal(((await byTask.json()) as any).task.id,t.id);
    const check=new Store(dbPath);try{assert.equal(check.db.prepare("SELECT 1 FROM sqlite_master WHERE name='execution_trace'").get(),undefined);assert.equal(check.db.prepare('SELECT COUNT(*) n FROM tasks').get()!.n,1);}finally{check.close();}
  }finally{child.kill();await f.close();}
});

test('traces endpoints reject invalid ids, isolate owners, fail closed on ambiguous traceId and redact router logs',async()=>{
  const f=await fixture();try {
    for(const bad of ['../etc/passwd','bad!id','req_nothex']){
      assert.equal((await f.get('/api/traces/'+encodeURIComponent(bad))).status,400);
    }
    const foreign=f.app.store.createTask('other','foreign','generic');
    const foreignReq='req_abcdef012345';
    const fe=f.app.store.insertEvent({source:'cli',externalId:'f-1',ownerId:'other',senderId:'other',kind:'dm',text:'foreign',requestId:foreignReq})!;
    f.app.store.setEventStatus(fe.id,'delivered',foreign.id);
    assert.equal((await f.get(`/api/traces/${foreign.id}`)).status,404);
    assert.equal((await f.get(`/api/traces/${foreignReq}`)).status,404);

    // 共享 traceId 关联两个任务时 fail-closed（包括不泄露 routerDecisions 与 unrelated events）
    f.app.store.db.prepare('UPDATE execution_trace_links SET trace_id=? WHERE key=?').run(f.ta,`task:${f.b.id}`);
    const amb=(await f.get(`/api/traces/${f.ta}`)).body;
    assert.equal(amb.traceCoverage,'ambiguous');
    assert.deepEqual(amb.trace,[]);
    assert.deepEqual(amb.runs,[]);

    // router.log 脱敏：密钥和敏感头不会原样输出到 routerDecisions
    const fakeSecret='tok_'+['12345678','abcdef90'].join('');
    const routerLog=join(f.app.fx.root,'router.log');
    writeFileSync(routerLog,JSON.stringify({
      at:'2026-11-01T00:00:00Z',
      requestId:'req_112233445566',
      traceId:f.tb,
      model:`qwen-max token=${fakeSecret}`,
      attempt:1,
      decision:{action:'reply',title:`Bearer ${fakeSecret}`,reason:`fail token=${fakeSecret}`,taskId:'bad task id'},
    })+'\n');
    const customTraces=new (await import('../src/web/tasks.ts')).TaskTraces({
      ...f.app,
      config:{...f.app.config,routerLogPath:routerLog},
    });
    const out=customTraces.lookupById(f.tb);
    assert.equal(out.routerDecisions.length,1);
    assert.ok(!JSON.stringify(out.routerDecisions[0]).includes(fakeSecret),'routerDecisions 应脱敏密钥');
    assert.equal(out.routerDecisions[0].taskId,undefined);
  }finally{await f.close();}
});

test('pre-migration legacy DB without request_id columns works read-only with 0 writes',async()=>{
  const f=await fixture();
  const {DatabaseSync}=await import('node:sqlite');
  const legacyDbPath=join(f.app.fx.root,'pre-reqid.db');
  const wdb=new DatabaseSync(legacyDbPath);
  wdb.exec(`CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, external_id TEXT NOT NULL, owner_id TEXT NOT NULL, topic_key TEXT, body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'new', task_id TEXT, received_at TEXT NOT NULL);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL, checkpoint TEXT, waiting_for TEXT, wake_at TEXT, result TEXT, last_progress_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, origin TEXT);
    CREATE TABLE approvals (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, owner_id TEXT NOT NULL, summary TEXT NOT NULL, content_hash TEXT NOT NULL, state TEXT NOT NULL, expires_at TEXT NOT NULL, decided_at TEXT);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, owner_id TEXT NOT NULL, body TEXT NOT NULL, sent INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);`);
  wdb.prepare("INSERT INTO tasks VALUES ('task_legacy1','me','历史任务','generic','done',NULL,NULL,NULL,'ok','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z','2026-11-01T00:01:00Z','dm')").run();
  wdb.prepare("INSERT INTO events(source,external_id,owner_id,body,status,task_id,received_at) VALUES ('cli','ext-1','me',?,'delivered','task_legacy1','2026-11-01T00:00:00Z')").run(JSON.stringify({kind:'dm',text:'历史请求'}));
  wdb.close();
  const configPath=join(f.app.fx.root,'pre-reqid-config.json');
  writeFileSync(configPath,JSON.stringify({dbPath:legacyDbPath,mobile:{artifactsDir:f.app.config.mobile.artifactsDir}}));
  const child=spawn(process.execPath,['--no-warnings',resolve('scripts/task-traces.ts'),'--config',configPath,'--port','0'],{stdio:['ignore','pipe','pipe']});
  try {
    const url=await new Promise<string>((accept)=>{let output='';const timer=setTimeout(()=>accept(''),3000);child.stdout.on('data',chunk=>{output+=chunk;const m=output.match(/http:\/\/127\.0\.0\.1:\d+/);if(m){clearTimeout(timer);accept(m[0]);}});child.on('exit',()=>{clearTimeout(timer);accept('');});});
    assert.ok(url,'legacy viewer should start');
    const tasks=await (await fetch(url+'/api/tasks')).json() as any;assert.equal(tasks.total,1);
    const reqs=await (await fetch(url+'/api/requests')).json() as any;assert.equal(reqs.total,1);assert.equal(reqs.requests[0].text,'历史请求');
    const trace=await (await fetch(url+'/api/traces/task_legacy1')).json() as any;assert.equal(trace.task.id,'task_legacy1');assert.equal(trace.relatedRequests.length,1);
  }finally{child.kill();await f.close();}
});

test('task trace forwards sanitized errorCause, drops unsafe causes, and summarizes provider_connection_error',async()=>{
  const {summarizeMobileTrace}=await import('../src/mobile/runtime.ts');
  const f=await fixture();try {
    const t=f.add('连接异常任务','lab:shared','failed');
    const tid=f.trace.id(`task:${t.id}`);
    f.trace.end(f.trace.start(tid,'worker'),'error','execution_error');
    const runId='2026-12-08T18-13-34-550Z-8afd9a18';
    const runDir=join(f.app.config.mobile.artifactsDir,runId);
    mkdirSync(runDir);
    writeFileSync(join(runDir,'request.json'),JSON.stringify({traceId:tid,runId:tid}));
    writeFileSync(join(runDir,'trajectory.jsonl'),[
      JSON.stringify({runId:tid,stepId:'1',event:'end',phase:'model',name:'inference_attempt',attempt:1,timestamp:'2026-12-08T18:21:27.300Z',monotonicMs:1300,startedAt:'2026-12-08T18:21:27.000Z',endedAt:'2026-12-08T18:21:27.300Z',durationMs:300,status:'error',reasonCode:'provider_connection_error',errorCause:'APIConnectionError -> RemoteProtocolError',artifacts:[]}),
      JSON.stringify({runId:tid,stepId:'2',event:'end',phase:'retry',name:'inference_attempt',attempt:2,timestamp:'2026-12-08T18:21:29.300Z',monotonicMs:3300,startedAt:'2026-12-08T18:21:29.000Z',endedAt:'2026-12-08T18:21:29.300Z',durationMs:300,status:'error',reasonCode:'provider_connection_error',errorCause:'unsafe;https://secret.example/token',artifacts:[]}),
      JSON.stringify({runId:tid,stepId:'3',event:'end',phase:'run',name:'execute',attempt:1,timestamp:'2026-12-08T18:21:30.000Z',monotonicMs:4000,startedAt:'2026-12-08T18:13:34.000Z',endedAt:'2026-12-08T18:21:30.000Z',durationMs:476000,status:'incomplete',reasonCode:'provider_connection_error',errorCause:'ConnectionError -> APIConnectionError',artifacts:[]}),
    ].join('\n')+'\n');
    const view=(await f.get(`/api/tasks/${t.id}`)).body;
    const run=view.runs.find((r:any)=>r.id===runId);
    assert.ok(run,'run should be present');
    const modelStep=run.steps.find((s:any)=>s.phase==='model');
    const retryStep=run.steps.find((s:any)=>s.phase==='retry');
    assert.equal(modelStep.reason,'provider_connection_error');
    assert.equal(modelStep.errorCause,'APIConnectionError -> RemoteProtocolError');
    assert.equal(retryStep.errorCause,undefined);
    const summary=summarizeMobileTrace(runDir,'completed');
    assert.equal(summary.invalidRows,0);
    assert.equal(summary.failed.length,2);
    assert.equal(summary.failed[0].reasonCode,'provider_connection_error');
  }finally{await f.close();}
});
