import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setup } from './helpers.ts';
import { startWeb } from '../src/web/server.ts';
import type { UpstreamWsLike } from '../src/web/live.ts';

test('Live keeps local WeChat content out of status, trace, events and Gemini updates', async () => {
  const root=mkdtempSync(join(tmpdir(),'wechat-live-'));
  const dir=join(root,'2026-12-20T16-01-57-089Z-bbaabb22');
  const secret='仅本机查看的模拟私信';
  const write=(file:string,data:unknown)=>writeFileSync(join(dir,file),JSON.stringify(data),{mode:0o600});
  const app=await setup({
    web:{port:0,localAdmin:true},weixin:{enabled:false,tokenSource:'own'},
    approval:{auto:['mobile_task']} as any,
    mobile:{enabled:true,device:'test-phone',python:'python3',model:'fake',apiBase:'https://invalid.example',
      apiKeyEnv:'MOCK',maxSteps:80,timeoutSec:600,artifactsDir:root,vision:true,
      run:async (req:any)=>{
        const base={artifactDir:dir,submitted:false,steps:2,device:req.device,model:req.model};
        if (!req.goal.includes('用户补充的筛选条件')) return {...base,status:'waiting_user',waitReason:'call_user',summary:'群名不一致，请提供完整群名。'};
        mkdirSync(dir);
        write('request.json',{traceId:req.traceId,requestId:req.requestId,mode:'preview',liveLookup:true,expectedPackage:'com.tencent.mm'});
        write('wechat-result.json',{text:secret});
        const result={...base,status:'preview_ready',summary:'请在本机任务卡查看。',wechatMessagesCount:5};
        write('result.json',result);
        return result;
      }} as any,
  });
  app.ctx.router!.decide=async()=>{throw new Error('unexpected slow router');};
  const listeners: Record<string,Array<(ev:any)=>void>>={open:[],message:[],error:[],close:[]};
  const upstream:any[]=[];
  const fake:UpstreamWsLike={
    readyState:1,
    send(data:string){
      const parsed=JSON.parse(data);
      upstream.push(parsed);
      if(parsed.event_type==='interaction.create') for(const f of listeners.message) f({data:'{"event_type":"interaction.created"}'});
    },
    close(){},
    addEventListener(type,listener){listeners[type].push(listener);if(type==='open')setTimeout(()=>listener({}),1);},
  };
  const server=await startWeb(app,0,{live:{env:{GEMINI_API_KEY:'test'},createUpstreamWs:()=>fake}});
  const url=server.url+'/api/live/';
  const get=async(path:string)=>await (await fetch(url+path)).json() as any;
  let ws:WebSocket|undefined;
  try {
    const sid=(await get('config')).activeSessionId;
    const tool=async(name:string,args:any)=>(await (await fetch(url+'tool',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({sessionId:sid,name,arguments:args})})).json() as any).result;
    await tool('dispatch_task',{goal:'微信读取名为“模拟目标”的群聊最近五条消息',target:'mobile'});
    await app.control.idle();
    const [task]=(await get('sessions/'+sid)).tasks;
    assert.equal(task.state,'waiting_user');
    const reply=await tool('get_task_status',{taskId:task.id});
    assert.match(reply.task.progress,/完整群名/);
    const path='tasks/'+task.id+'/private-result?sessionId=';
    assert.equal((await fetch(url+path+sid)).status,404);
    const sid2=(await (await fetch(url+'sessions',{method:'POST',body:'{}'})).json() as any).session.id;
    for (const args of [{},{taskId:task.id}]) {
      const cross = await fetch(url+'tool',{method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({sessionId:sid2,name:'cancel_task',arguments:args})});
      assert.equal((await cross.json() as any).result.ok,false);
      assert.equal(app.store.getTask(task.id)?.state,'waiting_user');
    }
    const receipts:string[]=[];
    await new Promise<void>((resolve,reject)=>{
      ws=new WebSocket(url.replace('http:','ws:')+'gemini-ws?sessionId='+sid);
      const timer=setTimeout(()=>reject(Error('receipts timed out')),3000);
      ws.onopen=()=>ws!.send(JSON.stringify({type:'pa.start'}));
      ws.onmessage=({data})=>{
        const x=JSON.parse(String(data));
        if(x.event_type==='interaction.created'){
          for(const sessionId of ['deadbeef',sid]) ws!.send(JSON.stringify({
            type:'pa.sync_tasks',eventId:'evt-1',taskId:task.id,sessionId,taskState:'done',detail:secret,
          }));
        }
        if(x.event_type.startsWith('pa.tasks.')){
          receipts.push(x.event_type);
          if(receipts.length===2){clearTimeout(timer);resolve();}
        }
      };
    });
    assert.deepEqual(receipts,['pa.tasks.failed','pa.tasks.forwarded']);
    const updates=upstream.filter(v=>v.event_type==='interaction.update');
    assert.equal(updates.length,1);
    assert.deepEqual(Object.keys(updates[0]).sort(),['event_type','tools']);
    const desc=updates[0].tools.find((t:any)=>t.name==='get_task_status').description;
    assert.ok(desc.includes(task.id+' waiting_user'));
    assert.match(desc,/确认群聊/);
    assert.doesNotMatch(JSON.stringify(updates),/模拟目标|模拟私信/);
    await tool('resume_task',{taskId:task.id,text:'指定群名“模拟目标二”'});
    await app.control.idle();
    const result=await get('sessions/'+sid);
    assert.equal(result.tasks[0].state,'done');
    assert.equal(result.tasks[0].localOnly,true);
    for(const item of [result,await get('trace/'+task.id),await tool('get_task_status',{taskId:task.id})])
      assert.ok(!JSON.stringify(item).includes(secret));
    const other=(await (await fetch(url+'sessions',{method:'POST',body:'{}'})).json() as any).session.id;
    assert.equal((await fetch(url+path+other)).status,404);
    assert.equal((await fetch(url+path+sid,{headers:{Origin:'https://elsewhere.invalid'}})).status,403);
    assert.equal((await get(path+sid)).text,secret);
    const file=join(dir,'wechat-result.json');
    chmodSync(file,0o644);
    assert.equal((await fetch(url+path+sid)).status,404);
    unlinkSync(file);
    symlinkSync(join(dir,'result.json'),file);
    assert.equal((await fetch(url+path+sid)).status,404);
  } finally {
    ws?.close();
    server.close();
    await app.close();
    rmSync(root,{recursive:true,force:true});
  }
});

import {wechatReadStage} from '../src/mobile/live-status.ts';
import {isTaskStatusQuery, isLookupReply} from '../src/web/live-sidecar.ts';
test('WeChat status questions stay with the original task, and progress has no raw screen text', () => {
  assert.equal(isTaskStatusQuery('刚才的微信任务到底是遇到了什么样的问题？'),true);
  assert.equal(isTaskStatusQuery('现在到底遇到什么问题了'),true);
  assert.equal(isTaskStatusQuery('帮我用微信查群里的五条消息'),false);
  assert.equal(isLookupReply('群名是测试群（+12.34）'),true);
  assert.match(wechatReadStage(['正在本机核对微信完整群名','正在读取目标应用界面'])!,/尚未确认/);
  assert.equal(wechatReadStage(['微信群名已核实，本机已核对 2/5 条消息','微信对话：私密消息']), '已核实群名，正在本机核对消息，已核对 2/5 条。');
  assert.equal(wechatReadStage(['微信群名已核实，本机已核对 2/5 条消息 secret']),undefined);
});

import { builtinWorkerPlugin } from '../src/plugins/workers/builtin.ts';
import { LlmRouter } from '../src/router/router.ts';

test('handedOver virtual-display pause resumes on main screen (virtualDisplay=false) through both preview and commit_action without interrupting first background attempt', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pa-main-resume-'));
  const previewDir = join(root, '2026-12-24T01-00-00-000Z-1234abcd');
  mkdirSync(previewDir, { recursive: true });
  writeFileSync(
    join(previewDir, 'final.png'),
    Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64'),
  );
  const calls: Array<any> = [];
  const app = await setup(
    {
      mobile: {
        enabled: true,
        device: 'redmi-fixture',
        virtualDisplay: true,
        python: 'unused',
        model: 'fixture-mobile',
        apiBase: 'https://example.invalid/v1',
        apiKeyEnv: 'TEST_KEY',
        maxSteps: 30,
        timeoutSec: 120,
        artifactsDir: root,
        run: async (req: any) => {
          calls.push(req);
          if (req.writeAction === 'send_wechat_message') {
            if (req.virtualDisplay === true) {
              return {
                status: 'waiting_user',
                waitReason: 'manual_takeover',
                handedOver: true,
                summary: '后台虚拟屏连续返回黑屏，已把这个页面移到手机主屏，解锁后可以直接接着操作。',
                artifactDir: previewDir,
                steps: 1,
                device: 'redmi-fixture',
                model: 'fixture-mobile',
                submitted: false,
              };
            }
            if (req.mode === 'preview') {
              return { status: 'preview_ready', summary: '已打开文件传输助手并核对唯一目标', artifactDir: previewDir, steps: 2, device: 'redmi-fixture', model: 'fixture-mobile', submitted: false };
            }
            return { status: 'action_completed', writeAction: 'send_wechat_message', summary: '已向文件传输助手发送消息', artifactDir: previewDir, steps: 2, device: 'redmi-fixture', model: 'fixture-mobile', submitted: true };
          }
          if (calls.length === 1) {
            return {
              status: 'waiting_user',
              waitReason: 'manual_takeover',
              handedOver: true,
              summary: '后台虚拟屏连续返回黑屏，已把这个页面移到手机主屏，解锁后可以直接接着操作。',
              artifactDir: root,
              steps: 1,
              device: 'redmi-fixture',
              model: 'fixture-mobile',
              submitted: false,
            };
          }
          return {
            status: 'preview_ready',
            summary: '主屏接续查询成功',
            artifactDir: root,
            steps: 3,
            device: 'redmi-fixture',
            model: 'fixture-mobile',
            submitted: false,
          };
        },
      } as any,
    },
    [],
  );
  await app.ctx.use(builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp', mobile: app.config.mobile }));
  app.ctx.router = new LlmRouter(
    {
      name: 'fixture',
      chat: async (_m, msgs) => {
        const last = msgs.at(-1)?.content ?? '';
        if (last.includes('文件传输助手')) {
          return JSON.stringify({
            action: 'new_task',
            kind: 'mobile_task',
            title: '微信发信给文件传输助手',
            args: { scenario: 'generic_mobile', appName: '微信', writeAction: 'send_wechat_message', goal: '给文件传输助手发测试消息' },
          });
        }
        return JSON.stringify({
          action: 'new_task',
          kind: 'mobile_task',
          title: '查询票务应用',
          args: { scenario: 'generic_mobile', appName: '12306', goal: '查看广州南到深圳北列车时刻' },
        });
      },
    },
    'fixture-router',
  );
  const server = await startWeb(app, 0, { deviceBusy: () => false });
  try {
    // 1. Read-only virtual-display task hits black screen (handedOver: true) -> clicking continue resumes with virtualDisplay=false
    const s1 = (await (await fetch(`${server.url}/api/lab/sessions`, { method: 'POST', body: '{}' })).json() as { id: string }).id;
    await fetch(`${server.url}/api/lab/sessions/${s1}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '帮我看一下12306广州南到深圳北时刻', clientId: 'black-resume-01' }),
    });
    await app.control.idle();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].virtualDisplay, true, 'first read-only attempt starts on virtual display');
    const view1 = await (await fetch(`${server.url}/api/lab/sessions/${s1}?view=workspace`)).json() as any;
    assert.equal(view1.tasks[0].state, 'waiting_user');
    const waitToken = view1.activity[0]?.waitToken;
    assert.ok(waitToken);
    const ansRes = await fetch(`${server.url}/api/lab/sessions/${s1}/answer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: view1.tasks[0].id, text: '好了', waitToken }),
    });
    assert.equal(ansRes.status, 200);
    await app.control.idle();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].virtualDisplay, false, 'resuming after handedOver black screen must stay on main display');
    assert.equal(calls[1].mainScreenResume, true);
    const view1Done = await (await fetch(`${server.url}/api/lab/sessions/${s1}`)).json() as any;
    assert.equal(view1Done.tasks[0].state, 'done');

    // 2. WeChat send starts gently on background virtual display (no foreground interruption), and if handedOver black-screens, resuming carries virtualDisplay=false across BOTH preview and commit_action
    const s2 = (await (await fetch(`${server.url}/api/lab/sessions`, { method: 'POST', body: '{}' })).json() as { id: string }).id;
    await fetch(`${server.url}/api/lab/sessions/${s2}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '在微信给文件传输助手发消息说早安', clientId: 'wx-main-01' }),
    });
    await app.control.idle();
    assert.equal(calls.length, 3);
    assert.equal(calls[2].virtualDisplay, true, 'starts silently on background virtual display');
    const view2 = await (await fetch(`${server.url}/api/lab/sessions/${s2}?view=workspace`)).json() as any;
    assert.equal(view2.tasks[0].state, 'waiting_user');
    const ansRes2 = await fetch(`${server.url}/api/lab/sessions/${s2}/answer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: view2.tasks[0].id, text: '好了', waitToken: view2.activity[0]?.waitToken }),
    });
    assert.equal(ansRes2.status, 200);
    await app.control.idle();
    assert.equal(calls.length, 5);
    assert.equal(calls[3].mode, 'preview');
    assert.equal(calls[3].virtualDisplay, false);
    assert.equal(calls[4].mode, 'commit_action');
    assert.equal(calls[4].virtualDisplay, false);
  } finally {
    server.close();
    await app.close();
    rmSync(root, { recursive: true, force: true });
  }
});
