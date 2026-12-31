import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { runMobile, formatMobileResult, noWaitAnswer, PRIVATE_MOBILE_EVIDENCE, PRIVATE_MOBILE_FILLED, type MobileRequest } from '../src/mobile/runtime.ts';

test('mobile runner redacts token-file credentials from split progress, logs and results', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pa-mobile-redaction-'));
  const token = 'synthetic-portal-credential-123456';
  const exe = join(root, 'fake-runner');
  const tokenFile = join(root, 'token');
  writeFileSync(tokenFile, token, { mode: 0o600 });
  writeFileSync(exe, `#!${process.execPath}
let input='';for await (const c of process.stdin) input+=c;
const r=JSON.parse(input);
process.stderr.write('PA_PROG');
setTimeout(()=>{process.stderr.write('RESS '+${JSON.stringify(token)}+'\\n');
console.log('PA_RESULT '+JSON.stringify({status:'incomplete',summary:${JSON.stringify(token)},steps:1,submitted:false,device:r.device,model:r.model}));},30);
`, { mode: 0o700 });
  const progress: string[] = [];
  try {
    const result = await runMobile({enabled:true,device:'fixture',python:exe,model:'fixture-model',apiBase:'https://example.invalid',apiKeyEnv:'NO_KEY',maxSteps:3,timeoutSec:10,artifactsDir:root,tokenFile,goal:'fixture',mode:'preview'}, s=>progress.push(s));
    assert.deepEqual(progress, ['[REDACTED]']);
    assert.equal(result.summary, '[REDACTED]');
    assert.doesNotMatch(readFileSync(join(result.artifactDir,'runner.log'),'utf8'), new RegExp(token));
  } finally { rmSync(root, {recursive:true,force:true}); }
});

test('water preview result never claims a restaurant reservation or purchase', () => {
  const text = formatMobileResult({status:'preview_ready',summary:'已检查商品规格及配送信息',steps:4,submitted:false,artifactDir:'/fixture',device:'fixture',model:'fixture',scenario:'taobao_water'} as any);
  assert.match(text, /淘宝.*矿泉水/);
  assert.match(text, /未提交订单/);
  assert.doesNotMatch(text, /美团|购买成功/);
});

test('generic private context goes only to the runner and private outcomes expose a fixed status',async()=>{
  const root=mkdtempSync(join(tmpdir(),'pa-generic-runtime-'));
  const exe=join(root,'fake-runner'),owner='a'.repeat(64),privateValue='Synthetic-private-runner-value';
  writeFileSync(exe,`#!${process.execPath}
import assert from 'node:assert/strict';
import {resolve,dirname} from 'node:path';
import {writeFileSync} from 'node:fs';
let input='';for await(const c of process.stdin)input+=c;
const req=JSON.parse(input);
assert.equal(req.scenario,'generic_mobile');
assert.equal(req.currentApp,true);
assert.equal(req.privateFormOnly,true);
const {owner,taskId,holdFile,cancelFile,brokerPath}=req.privateContext;
assert.equal(owner,${JSON.stringify(owner)});
assert.equal(taskId,'task_fixture');
assert.equal(holdFile,resolve(dirname(req.controlFile),'private-fill.json'));
assert.equal(cancelFile,resolve(req.artifactDir,'cancel.json'));
assert.ok(brokerPath.endsWith('/data/private-bin/pa-profile'));
writeFileSync(holdFile,'{}',{mode:0o600});
process.stderr.write('PA_PROGRESS '+${JSON.stringify(privateValue)}+'\\n');
console.log('PA_RESULT '+JSON.stringify({status:'preview_ready',privateOutcome:'filled',steps:0,submitted:false,summary:${JSON.stringify(privateValue)}}));
`,{mode:0o700});
  try{
    const progress:string[]=[];
    const result=await runMobile({enabled:true,device:'fixture',python:exe,model:'fixture',apiBase:'https://example.invalid',
      apiKeyEnv:'NO_KEY',maxSteps:3,timeoutSec:10,artifactsDir:root,controlFile:join(root,'control.json'),
      privateContext:{owner,taskId:'task_fixture'},goal:'填写目前的表单',scenario:'generic_mobile',
      currentApp:true,privateFormOnly:true,mode:'preview'},x=>progress.push(x));
    assert.equal(result.summary,PRIVATE_MOBILE_FILLED);
    assert.equal(result.privateOutcome,'filled');
    assert.equal(result.submitted,false);
    const request=readFileSync(join(result.artifactDir,'request.json'),'utf8');
    const log=readFileSync(join(result.artifactDir,'runner.log'),'utf8');
    assert.ok(existsSync(join(result.artifactDir,PRIVATE_MOBILE_EVIDENCE)));
    assert.doesNotMatch(request,/privateContext|task_fixture|aaaaaaaaaa/);
    assert.ok(![result.summary,request,log,...progress].some(value=>value.includes(privateValue)));
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('private-evidence without holdFile suppresses subsequent runner logs while preserving the structured summary',async()=>{
  const root=mkdtempSync(join(tmpdir(),'pa-outside-allowed-runtime-'));
  const exe=join(root,'fake-runner');
  const outsideSummary='任务离开了这个邀请码可以使用的应用，已停止，没有读取那个页面。';
  writeFileSync(exe,`#!${process.execPath}
import {join} from 'node:path';
import {writeFileSync} from 'node:fs';
let input='';for await(const c of process.stdin)input+=c;
const req=JSON.parse(input);
process.stderr.write('PA_PROGRESS 正在打开：美团\\n');
writeFileSync(join(req.artifactDir,${JSON.stringify(PRIVATE_MOBILE_EVIDENCE)}),'',{mode:0o600});
process.stderr.write('PA_PROGRESS 不应继续写入的后续画面文字\\n');
console.log('PA_RESULT '+JSON.stringify({status:'blocked',steps:1,submitted:false,summary:${JSON.stringify(outsideSummary)}}));
`,{mode:0o700});
  try{
    const progress:string[]=[];
    const result=await runMobile({enabled:true,device:'fixture',python:exe,model:'fixture',apiBase:'https://example.invalid',
      apiKeyEnv:'NO_KEY',maxSteps:3,timeoutSec:10,artifactsDir:root,controlFile:join(root,'control.json'),
      goal:'查看美团',scenario:'generic_mobile',appName:'美团',mode:'preview'},x=>progress.push(x));
    assert.equal(result.status,'blocked');
    assert.equal(result.summary,outsideSummary);
    const log=readFileSync(join(result.artifactDir,'runner.log'),'utf8');
    assert.doesNotMatch(log,/不应继续写入的后续画面文字/);
    assert.ok(!progress.some(p=>p.includes('不应继续写入的后续画面文字')));
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('legacy delivery target retains product and quantity but omits plaintext private fields from the runner',async()=>{
  const root=mkdtempSync(join(tmpdir(),'pa-waima-runtime-'));
  const exe=join(root,'fake-runner'), privateValue='Synthetic-private-delivery-value';
  writeFileSync(exe,`#!${process.execPath}
import assert from 'node:assert/strict';
let input='';for await(const c of process.stdin)input+=c;
const req=JSON.parse(input);
assert.deepEqual(req.orderTarget,{product:'测试商品',quantity:3,privateDelivery:true});
assert.ok(!input.includes(${JSON.stringify(privateValue)}));
assert.ok(req.privateViewOnly);
console.log('PA_RESULT '+JSON.stringify({status:'incomplete',steps:0,submitted:false,summary:'需要本人核对配送'}));
`,{mode:0o700});
  try{
    const oldTarget={product:'测试商品',quantity:3,contactName:privateValue,address:privateValue,room:privateValue,contactPhone:privateValue};
    const result=await runMobile({enabled:true,device:'fixture',python:exe,model:'fixture',apiBase:'https://example.invalid',
      apiKeyEnv:'NO_KEY',maxSteps:3,timeoutSec:10,artifactsDir:root,controlFile:join(root,'control.json'),
      goal:`不要填写个人资料，使用 ${privateValue}`,scenario:'meituan_waima',
      orderTarget:oldTarget as MobileRequest['orderTarget'],mode:'preview'});
    assert.equal(result.status,'incomplete');
    const request=readFileSync(join(result.artifactDir,'request.json'),'utf8');
    assert.doesNotMatch(request,/contactName|contactPhone|Synthetic-private-delivery-value/);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('queue cannot start without an explicit valid shop target', async () => {
  await assert.rejects(runMobile({enabled:true,device:'fixture',python:'/unused',model:'fixture',apiBase:'https://example.invalid',apiKeyEnv:'NO_KEY',maxSteps:3,timeoutSec:10,artifactsDir:'/unused',goal:'查等位',mode:'preview',scenario:'meituan_queue'} as any),/门店/);
});

test('queue CLI accepts free goal plus explicit shop and party flags', async () => {
  const runtime=await import('../src/mobile/runtime.ts');
  const parse=(runtime as any).parseQueueArgs;
  assert.equal(typeof parse,'function');
  assert.deepEqual(parse(['查后海附近的等位','--restaurant','海底捞(后海店)']),{goal:'查后海附近的等位',queueTarget:{restaurant:'海底捞(后海店)',partySize:4}});
  assert.throws(()=>parse(['--restaurant','海底捞','--party-size','0']),/人数/);
});

test('killed runner preserves unfinished spans and writes safe timing summary', async () => {
  const root=mkdtempSync(join(tmpdir(),'pa-mobile-trace-'));
  const exe=join(root,'fake-runner');
  writeFileSync(exe,`#!${process.execPath}
import {writeFileSync} from 'node:fs';
let input='';for await (const c of process.stdin) input+=c;
const r=JSON.parse(input);
writeFileSync(r.artifactDir+'/trajectory.jsonl',JSON.stringify({runId:r.runId,stepId:'1',event:'start',phase:'model',name:'achat',timestamp:new Date().toISOString(),monotonicMs:10})+'\\n');
process.kill(process.pid,'SIGKILL');
`,{mode:0o700});
  try {
    await assert.rejects(runMobile({enabled:true,device:'fixture',python:exe,model:'fixture',apiBase:'https://example.invalid',apiKeyEnv:'NO_KEY',maxSteps:3,timeoutSec:10,artifactsDir:root,goal:'fixture',mode:'preview'}),/没有结构化结果/);
    const {readdirSync}=await import('node:fs');
    const dir=readdirSync(root,{withFileTypes:true}).find(d=>d.isDirectory())!.name;
    const summary=JSON.parse(readFileSync(join(root,dir,'trajectory-summary.json'),'utf8'));
    assert.equal(summary.unfinished.length,1);
    assert.equal(summary.unfinished[0].phase,'model');
    assert.equal(summary.processOutcome,'exited_without_result');
    assert.equal(summary.failed.length,0);
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('an unexpected runner death terminates its native-helper process group',{skip:process.platform==='win32'},async()=>{
  const root=mkdtempSync(join(tmpdir(),'pa-mobile-helper-group-'));
  const exe=join(root,'fake-runner'),started=join(root,'helper-started'),orphan=join(root,'helper-escaped');
  const helper=`const f=require('node:fs'); f.writeFileSync(${JSON.stringify(started)},'ready');`
    +`setTimeout(()=>f.writeFileSync(${JSON.stringify(orphan)},'orphan'),300);`;
  writeFileSync(exe,`#!${process.execPath}
import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
for await(const _ of process.stdin){}
spawn(process.execPath,['-e',${JSON.stringify(helper)}],{stdio:'ignore'});
while(!existsSync(${JSON.stringify(started)}))await wait(10);
process.kill(process.pid,'SIGKILL');
`,{mode:0o700});
  try{
    await assert.rejects(runMobile({enabled:true,device:'fixture',python:exe,model:'fixture',apiBase:'https://example.invalid',
      apiKeyEnv:'NO_KEY',maxSteps:3,timeoutSec:10,artifactsDir:root,controlFile:join(root,'control.json'),
      goal:'fixture',mode:'preview'}),/没有结构化结果/);
    assert.ok(existsSync(started));
    await wait(450);
    assert.equal(existsSync(orphan),false);
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('standalone mobile CLI interrupts the worker through its scoped cancellation file',{skip:process.platform==='win32',timeout:5000},async()=>{
  const root=mkdtempSync(join(tmpdir(),'pa-mobile-standalone-interrupt-'));
  const config=join(root,'config.json'),exe=join(root,'fake-runner'),observed=join(root,'cancellation-observed');
  writeFileSync(config,JSON.stringify({dbPath:':memory:',envFiles:[],weixin:{enabled:false},
    mobile:{enabled:true,device:'fixture',python:exe,artifactsDir:join(root,'runs'),controlFile:join(root,'control.json')}}));
  writeFileSync(exe,`#!${process.execPath}
import {existsSync,writeFileSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
let input='';for await(const c of process.stdin)input+=c;
const request=JSON.parse(input);
process.stderr.write('PA_PROGRESS offline-worker-ready\\n');
const deadline=Date.now()+3500;
while(!existsSync(request.privateContext.cancelFile)&&Date.now()<deadline)await wait(10);
if(existsSync(request.privateContext.cancelFile))writeFileSync(${JSON.stringify(observed)},'cancelled');
`,{mode:0o700});
  const cli=spawn(process.execPath,['--no-warnings',resolve('src/main.ts'),'--config',config,'mobile','form'],{stdio:['ignore','pipe','pipe']});
  try{
    const exited=once(cli,'close');
    await new Promise<void>((accept,reject)=>{
      let output='';
      cli.stdout.on('data',chunk=>{output+=chunk;if(output.includes('offline-worker-ready'))accept();});
      cli.once('exit',()=>reject(new Error('standalone worker never became ready')));
    });
    cli.kill('SIGINT');
    const [code]=await exited;
    assert.equal(code,130);
    assert.ok(existsSync(observed));
  }finally{if(cli.exitCode===null&&cli.signalCode===null)cli.kill('SIGTERM');rmSync(root,{recursive:true,force:true});}
});

test('trace summary excludes unexpected payload text and separates blocked/error/reported-false', async()=>{
  const runtime=await import('../src/mobile/runtime.ts');
  const summarize=(runtime as any).summarizeMobileTrace;
  assert.equal(typeof summarize,'function');
  const root=mkdtempSync(join(tmpdir(),'pa-trace-summary-'));
  try {
    const base={runId:'00000000-0000-4000-8000-000000000001',phase:'verification',name:'tool_policy',timestamp:'2026-11-17T00:00:00.000Z',monotonicMs:3};
    const rows=[{...base,stepId:'1',event:'start'}, {...base,stepId:'1',event:'end',durationMs:2,status:'blocked',reasonCode:'policy_rejected',private:'secret 13812345678'}, {...base,stepId:'2',event:'end',durationMs:20,status:'error',reasonCode:'timeout'}, {...base,event:'tool_report',reportedSuccess:false}];
    writeFileSync(join(root,'trajectory.jsonl'),rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
    const summary=summarize(root,'completed');
    assert.equal(summary.policyBlocked.length,1); assert.equal(summary.failed.length,1);
    assert.equal(summary.slowest[0].durationMs,20); assert.equal(summary.reportedToolFailures,1);
    assert.doesNotMatch(readFileSync(join(root,'trajectory-summary.json'),'utf8'),/secret|13812345678/);
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('trace reconstruction preserves safe Portal timings, timeout correlation and screen wait reason', async () => {
  const { summarizeMobileTrace } = await import('../src/mobile/runtime.ts');
  const dir = mkdtempSync(join(tmpdir(), 'pa-portal-trace-'));
  try {
    const id = '10dc6f81-83a5-4904-9e25-1d64895c74a9';
    const base = {runId:id, phase:'observe', name:'get_state', timestamp:'2026-11-22T00:00:00Z', monotonicMs:2,
      stepId:'1', event:'end', portalPath:'/state_full', requestId:id, durationMs:2, status:'error',
      reasonCode:'portal_unavailable', errorPhase:'read', attempt:2};
    const rows = [{...base, portalTimingMs:{queue:0, headers:2, handler:60_000, secret:'ignored'}},
      {...base, stepId:'2', event:'start', requestId:'ignored', errorPhase:'ignored', portalTimingMs:{queue:-1, headers:'4', handler:60_001}},
      {...base, stepId:'3', status:'waiting_user', ruleCode:'screen_unlock', reasonCode:'screen_locked', portalPath:'/device_status?ignored'},
      {...base, stepId:'4', status:'waiting_user', ruleCode:'private_input', reasonCode:'policy_rejected'}];
    writeFileSync(join(dir,'trajectory.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));
    const result = summarizeMobileTrace(dir, 'timeout_killed');
    assert.deepEqual(result.failed[0].portalTimingMs, {queue:0, headers:2, handler:60_000});
    assert.equal(result.failed[0].requestId, id);
    assert.equal(result.failed[0].errorPhase, 'read');
    assert.equal(result.failed[0].attempt, 2);
    assert.equal(result.unfinished[0].portalPath, '/state_full');
    assert.equal(result.unfinished[0].requestId, undefined);
    assert.equal(result.unfinished[0].portalTimingMs, undefined);
    const wait = result.slowest.find(row => row.ruleCode === 'screen_unlock');
    assert.equal(wait.reasonCode, 'screen_locked');
    assert.equal(wait.portalPath, undefined);
    const priv = result.slowest.find(row => row.ruleCode === 'private_input');
    assert.equal(priv?.reasonCode, 'policy_rejected');
    assert.doesNotMatch(JSON.stringify(result), /ignored|secret/);
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('Live read timings survive trace sanitization without image or tree payloads', async () => {
  const { summarizeMobileTrace } = await import('../src/mobile/runtime.ts');
  const dir = mkdtempSync(join(tmpdir(), 'pa-live-read-'));
  try {
    const names = ['screenshot_io','privacy_before','capture_transfer','privacy_after','ui_tree'];
    const rows = names.map((name, i) => JSON.stringify({
      runId:'10dc6f81-83a5-4904-9e25-1d64895c74a9', phase:'observe', name,
      timestamp:'2026-11-22T00:00:00Z', monotonicMs:2, stepId:String(i+1), event:'end',
      durationMs:20-i, status:'success', reasonCode:'ok', tree:'secret', pixels:'secret',
    }));
    writeFileSync(join(dir,'trajectory.jsonl'), rows.join('\n'));
    const result = summarizeMobileTrace(dir, 'completed');
    assert.equal(result.invalidRows, 0);
    assert.deepEqual(result.slowest.map(row => row.name), names);
    assert.doesNotMatch(JSON.stringify(result), /secret/);
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('trace sanitization preserves /pa/live-state, safe source tags and fallbackReason without leaking payloads', async () => {
  const { summarizeMobileTrace } = await import('../src/mobile/runtime.ts');
  const dir = mkdtempSync(join(tmpdir(), 'pa-fast-read-trace-'));
  try {
    const id = '10dc6f81-83a5-4904-9e25-1d64895c74a9';
    const rows = [
      {
        runId: id, phase: 'observe', name: 'ui_tree', timestamp: '2026-12-30T00:00:00Z',
        monotonicMs: 10, stepId: '1', event: 'end', durationMs: 35, status: 'success', reasonCode: 'ok',
        portalPath: '/pa/live-state', source: 'portal_live', fallbackReason: 'fast_read_invalid', tree: 'secret_tree',
      },
      {
        runId: id, phase: 'observe', name: 'privacy_before', timestamp: '2026-12-30T00:00:01Z',
        monotonicMs: 20, stepId: '2', event: 'end', durationMs: 1, status: 'success', reasonCode: 'ok',
        source: 'fresh_tool_read', fallbackReason: 'bad space secret!',
      },
      {
        runId: id, phase: 'observe', name: 'get_state', timestamp: '2026-12-30T00:00:02Z',
        monotonicMs: 30, stepId: '3', event: 'end', durationMs: 2, status: 'success', reasonCode: 'ok',
        fallbackReason: '13800138000',
      },
      {
        runId: id, phase: 'observe', name: 'screenshot', timestamp: '2026-12-30T00:00:03Z',
        monotonicMs: 40, stepId: '4', event: 'end', durationMs: 3, status: 'success', reasonCode: 'ok',
        fallbackReason: 'tok_secret_12345',
      },
      {
        runId: id, phase: 'observe', name: 'screenshot_io', timestamp: '2026-12-30T00:00:04Z',
        monotonicMs: 50, stepId: '5', event: 'end', durationMs: 4, status: 'success', reasonCode: 'ok',
        fallbackReason: 'abcdefghijklmnopqrstuvwxyzabcdef',
      },
    ];
    writeFileSync(join(dir, 'trajectory.jsonl'), rows.map(r => JSON.stringify(r)).join('\n'));
    const result = summarizeMobileTrace(dir, 'completed');
    assert.equal(result.invalidRows, 0);
    const uiRow = result.slowest.find(r => r.name === 'ui_tree');
    const privRow = result.slowest.find(r => r.name === 'privacy_before');
    assert.equal(uiRow?.portalPath, '/pa/live-state');
    assert.equal(uiRow?.source, 'portal_live');
    assert.equal(uiRow?.fallbackReason, 'fast_read_invalid');
    assert.equal(privRow?.source, 'fresh_tool_read');
    assert.equal(privRow?.fallbackReason, undefined);
    for (const name of ['get_state', 'screenshot', 'screenshot_io']) {
      assert.equal(result.slowest.find(r => r.name === name)?.fallbackReason, undefined, name);
    }
    assert.doesNotMatch(JSON.stringify(result), /secret|13800138000|tok_secret|abcdefghijklmnopqrstuvwxyzabcdef/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('只有核对过的“现在不用排队”页面才算查完', () => {
  const target={restaurant:'黑山牛肉汤火锅（维家思西门店）',partySize:4};
  const closed={ready:false,status:'closed',reasonCode:'shop_closed',businessStatus:'休息中',hours:'11:30-23:30',restaurant:target.restaurant,partySize:4,submitted:false};
  assert.equal(noWaitAnswer(closed,target),true);
  assert.equal(noWaitAnswer({...closed,restaurant:'黑山牛肉汤火锅（天河店）'},target),false);
  assert.equal(noWaitAnswer({...closed,hours:undefined},target),false);
  assert.equal(noWaitAnswer({...closed,status:'incomplete',reasonCode:undefined},target),false);
  assert.equal(noWaitAnswer({ready:false,status:'unavailable',reasonCode:'not_queueing',ticketAvailability:'not_queueing',restaurant:target.restaurant,partySize:4,submitted:false},target),true);
  assert.equal(noWaitAnswer({ready:false,status:'unavailable',reasonCode:'distance_limited',restaurant:target.restaurant,partySize:4,submitted:false},target),false);
  assert.equal(noWaitAnswer({...closed,status:'open',reasonCode:'no_queue_entry',businessStatus:'营业中'},target),true);
  assert.equal(noWaitAnswer({...closed,status:'open',reasonCode:'shop_closed',businessStatus:'营业中'},target),false);
  const text=formatMobileResult({status:'preview_ready',summary:'现在休息中，现在不用排队。',steps:3,submitted:false,artifactDir:'/fixture',device:'fixture',model:'fixture',scenario:'meituan_queue',queue:closed} as any,false);
  assert.equal(text,'现在休息中，现在不用排队。');
});

test('answerPausedQuestion 准确回答暂停 App、障碍与进度并忽略恢复/取消指令', async () => {
  const { answerPausedQuestion } = await import('../src/mobile/runtime.ts');
  const cp = {
    args: { appName: '淘宝', switchAppNames: ['京东', '拼多多'] },
    waitPrompt: '当前验证未能通过 GUI 完成',
    waitContext: {
      pausedApp: '京东',
      pausedBarrier: '京东验证',
      visitedApps: ['淘宝', '京东'],
      remainingApps: ['拼多多'],
    },
  };
  const ans1 = answerPausedQuestion('哪个APP?', cp);
  assert.ok(ans1);
  assert.match(ans1, /京东/);
  assert.match(ans1, /京东验证/);
  assert.match(ans1, /已查看：淘宝/);
  assert.match(ans1, /待查：拼多多/);

  assert.ok(answerPausedQuestion('现在卡在哪了？', cp)?.includes('京东'));
  assert.ok(answerPausedQuestion('进度怎么样', cp)?.includes('拼多多'));
  assert.equal(answerPausedQuestion('好了', cp), undefined);
  assert.equal(answerPausedQuestion('取消', cp), undefined);
  assert.equal(answerPausedQuestion('帮我再查一下携程机票', cp), undefined);

  const legacy = answerPausedQuestion('哪个APP?', { args: { appName: '淘宝', switchAppNames: ['京东'] }, waitPrompt: '请处理验证码' });
  assert.ok(legacy && legacy.includes('淘宝、京东') && legacy.includes('请处理验证码'));
});
