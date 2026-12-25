import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, dm } from './helpers.ts';
import { builtinWorkerPlugin } from '../src/plugins/workers/builtin.ts';
import { mobileTask } from '../src/plugins/workers/mobile.ts';
import { KeywordRouter, parseDecision } from '../src/router/router.ts';

test('验证码保存为等待人工，明确完成后继续同一只读任务并单独记录等待',async()=>{
 let calls=0;
 const app=await setup({approval:{auto:true}},[builtinWorkerPlugin({defaultCwd:'/tmp',handoffDir:'/tmp',mobile:{enabled:true,device:'test',run:async()=>({status:++calls===1?'waiting_user':'preview_ready',summary:calls===1?'请手动完成手机上的滑块验证':'已核对门店',artifactDir:'/tmp/evidence',steps:1,device:'test',model:'fixture',submitted:false})}} as any)]);
 try {
  const first:any=await app.control.ingest(dm('在美团测试订位'));await app.control.idle();
  let task=app.store.getTask(first.taskId)!;
  assert.equal(task.state,'waiting_user');assert.equal(calls,1);
  assert.equal((task.checkpoint as any).humanVerification,true);
  await app.control.ingest(dm('验证码还没弄好'));await app.control.idle();assert.equal(calls,1);
  await app.control.ingest(dm('ok了'));await app.control.idle();
  task=app.store.getTask(first.taskId)!;assert.equal(task.state,'done');assert.equal(calls,2);
  const wait:any=app.store.db.prepare("SELECT * FROM execution_trace WHERE name='answer_wait'").get();
  assert.equal(wait.category,'user_wait');assert.equal(wait.status,'success');assert.ok(wait.ended_at);
 }finally{await app.close();}
});

test('美团订位走手机任务，明确打电话仍走电话任务', async () => {
  const router = new KeywordRouter();
  const ctx = { search: () => [], recentSessions: () => [], runners: () => [] };
  const mobile = await router.decide(dm('在美团帮我订位，只测流程不提交'), [], ctx);
  assert.equal(mobile.action, 'new_task');
  assert.equal((mobile as any).kind, 'mobile_task');
  assert.equal((mobile as any).args.goal, '在美团帮我订位，只测流程不提交');
  const phone = await router.decide(dm('给美团找到的餐厅打电话问位，电话 02088888888'), [], ctx);
  assert.equal((phone as any).kind, 'phone_call');
  assert.equal((parseDecision('{"action":"mobile_task","title":"美团订位","args":{"goal":"测试"}}', []) as any).kind, 'mobile_task');
});

test('淘宝矿泉水测试明确选择购物预览场景', async () => {
  const router = new KeywordRouter();
  const decision = await router.decide(dm('在淘宝测试买一箱矿泉水，到阿里中心T2，不提交订单'), [], { search:()=>[], recentSessions:()=>[], runners:()=>[] });
  assert.equal((decision as any).kind, 'mobile_task');
  assert.equal((decision as any).args.scenario, 'taobao_water');
});

test('手机任务接入控制服务，预览成功只报告表单验证并附证据', async () => {
  const calls: any[] = [];
  const app = await setup({ approval: { auto: true } }, [builtinWorkerPlugin({
    defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs',
    mobile: { enabled: true, device: 'redmi-test', python: 'unused', model: 'test-model', apiBase: 'https://example.invalid/v1', apiKeyEnv: 'TEST_KEY', maxSteps: 20, timeoutSec: 120, artifactsDir: '/tmp/pa-mobile',
      run: async (req: any) => { calls.push(req); return { status: 'preview_ready', summary: '已看到日期和人数选择', artifactDir: '/tmp/pa-mobile/run-1', steps: 4, device: 'redmi-test', model: 'test-model', submitted: false }; },
    },
  } as any)]);
  try {
    await app.control.ingest(dm('在美团测试订位流程，不提交'));
    await app.control.idle();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].mode, 'preview');
    assert.equal(calls[0].device, 'redmi-test');
    assert.match(app.last()!.text, /未提交/);
    assert.doesNotMatch(app.last()!.text, /run-1|fixture-model|模型轮次|证据：/);
    assert.doesNotMatch(app.last()!.text, /订位成功|预订成功/);
  } finally { await app.close(); }
});

test('手机连接失败不能报告任务成功', async () => {
  const app = await setup({ approval: { auto: true } }, [builtinWorkerPlugin({
    defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs',
    mobile: { enabled: true, device: 'redmi-test', run: async () => { throw new Error('device offline'); } },
  } as any)]);
  try {
    await app.control.ingest(dm('在美团测试订位'));
    await app.control.idle();
    assert.match(app.last()!.text, /device offline/);
    assert.doesNotMatch(app.last()!.text, /预览验证完成/);
  } finally { await app.close(); }
});

test('queue queries route separately from bookings and carry explicit shop and default party', async () => {
  const router=new KeywordRouter();
  const decision=await router.decide(dm('美团查等位，门店：海底捞(后海店)'),[],{search:()=>[],recentSessions:()=>[],runners:()=>[]});
  assert.equal((decision as any).args.scenario,'meituan_queue');
  assert.deepEqual((decision as any).args.queueTarget,{restaurant:'海底捞(后海店)',partySize:4});
});

test('queue worker preserves target and never reports a number obtained', async () => {
  const calls:any[]=[];
  const app=await setup({approval:{auto:true}},[builtinWorkerPlugin({defaultCwd:'/tmp',handoffDir:'/tmp/pa-handoffs',mobile:{enabled:true,device:'fixture',run:async(req:any)=>{
    calls.push(req);
    return {status:'preview_ready',summary:'只读查询',artifactDir:'/fixture',steps:1,device:'fixture',model:'fixture',submitted:false,scenario:'meituan_queue',queue:{ready:true,status:'available',restaurant:'海底捞(后海店)',partySize:4,tableType:'小桌',peopleRange:[2,4],ahead:5,eta:null,submitted:false}};
  }}} as any)]);
  try {
    await app.control.ingest(dm('美团查等位，门店：海底捞(后海店)'));
    await app.control.idle();
    assert.equal(calls.length,1);
    assert.deepEqual(calls[0].queueTarget,{restaurant:'海底捞(后海店)',partySize:4});
    assert.match(app.last()!.text,/前面5桌/);
    assert.match(app.last()!.text,/未知/);
    assert.doesNotMatch(app.last()!.text,/未取号|只读/);
  } finally {await app.close();}
});

const SHOP='海底捞(后海店)';
const preview=(extra:any={})=>({status:'preview_ready',summary:'只读查询',artifactDir:'/fixture',steps:1,device:'fixture',model:'fixture',submitted:false,scenario:'meituan_queue',queue:{ready:true,status:'available',restaurant:SHOP,partySize:4,tableType:'小桌',peopleRange:[1,4],ahead:5,eta:'30分钟',submitted:false,...extra}});

test('取号回执必须与本次按键、门店和人数一致，不能提交旧号码或重试', async () => {
  const target = { restaurant: SHOP, partySize: 4 };
  const ticket = { ...target, taken: true, number: 'B08', ahead: 1, shopVisible: true };
  const receipt = { status: 'ticket_taken', submitted: true, ticket, summary: '已取号，号码A23', steps: 2 };
  for (const change of [
    { submitted: false }, { ticket: null }, { ticket: { ...ticket, taken: false } },
    { ticket: { ...ticket, restaurant: '乙店' } }, { ticket: { ...ticket, partySize: 6 } },
    { ticket: { ...ticket, shopVisible: false } }, { ticket: { ...ticket, shopVisible: undefined } }, { ticket: { ...ticket, ahead: -1 } },
    { ticket: { ...ticket, number: '' } }, { ticket: { ...ticket, number: '6人' } },
    { ticket: { ...ticket, number: 'A12345' } }, { status: 'incomplete' }, { status: 'device_busy' }, {},
  ]) {
    const cp = { args: { scenario: 'meituan_queue', takeTicket: true, queueTarget: target }, queuePreview: preview().queue };
    let calls = 0;
    const action = { id: 'one', state: 'prepared', result: '' };
    const tools = { log: () => {}, actions: {
      prepare: () => action,
      markUnknown: () => { action.state = 'unknown'; },
      commit: (_id: string, summary: string) => { action.state = 'committed'; action.result = summary; },
      retryUnstarted: () => { action.state = 'prepared'; },
    }};
    const opts = { enabled: true, device: 'fixture', run: async () => { calls++; return { ...receipt, ...change }; } };
    const invoke = () => mobileTask({} as any, cp, tools as any, opts as any);
    const result = await invoke();
    if (Object.keys(change).length) {
      assert.equal(result.status, 'failed', JSON.stringify(change));
      assert.equal(action.state, 'unknown');
      assert.doesNotMatch(JSON.stringify(result), /已取号|A23/);
      assert.equal((await invoke()).status, 'failed');
    } else {
      assert.equal(result.status, 'done');
      assert.match(action.result, /B08/);
      assert.doesNotMatch(action.result, /A23/);
    }
    assert.equal(calls, 1);
  }
});

test('等位预览不能把旧取号回执转述为本次成功', async () => {
  const target = { restaurant: SHOP, partySize: 4 };
  const receipt = { status: 'ticket_taken', submitted: true, ticket: { ...target, taken: true, number: 'A23', ahead: 2 },
    summary: '已取号，号码A23', steps: 2 };
  const cp = { args: { scenario: 'meituan_queue', queueTarget: target } };
  const tools = { autoApprove: () => true, actions: {
    prepare: () => ({ id: 'one', state: 'prepared' }), markUnknown: () => {}, fail: () => {},
  }};
  const opts = { enabled: true, device: 'fixture', run: async () => receipt };
  const result = await mobileTask({} as any, cp, tools as any, opts as any);
  assert.equal(result.status, 'failed');
  assert.doesNotMatch(JSON.stringify(result), /已取号|A23/);
});

test('取号请求先只读核对，然后直接取号，不再单独确认', async () => {
  const calls:any[]=[];
  const app=await setup({approval:{auto:true}},[builtinWorkerPlugin({defaultCwd:'/tmp',handoffDir:'/tmp/pa-handoffs',mobile:{enabled:true,device:'fixture',run:async(req:any)=>{
    calls.push(req);
    if(req.mode==='preview') return preview();
    return {status:'ticket_taken',summary:`已在美团为${SHOP}取号（4人），号码A23。`,artifactDir:'/fixture',steps:3,device:'fixture',model:'fixture',submitted:true,scenario:'meituan_queue',ticket:{taken:true,number:'A23',ahead:5,restaurant:SHOP,partySize:4,shopVisible:true}};
  }}} as any)]);
  try {
    await app.control.ingest(dm(`美团帮我取个号，门店：${SHOP}，4个人`));
    await app.control.idle();
    assert.deepEqual(calls.map(c=>c.mode),['preview','take_ticket']);
    assert.match(app.last()!.text,/美团已取号[\s\S]*A23/);
  } finally {await app.close();}
});

test('取号文案与直接取号行为一致：不再承诺单独确认（Issue #64）', async () => {
  const { ROUTER_SYSTEM_PROMPT } = await import('../src/router/router.ts');
  assert.ok(ROUTER_SYSTEM_PROMPT.includes('然后直接取号（用户明确要求取号即为同意）'), 'prompt 应写明直接取号');
  assert.ok(ROUTER_SYSTEM_PROMPT.includes('结果不明不自动重试'), 'prompt 应写明结果不明不自动重试');
  assert.ok(!ROUTER_SYSTEM_PROMPT.includes('再单独发确认卡'), 'prompt 不得再承诺单独确认卡');
  const d = await new KeywordRouter().decide(dm(`美团帮我取个号，门店：${SHOP}，4个人`), [], { search: () => [], recentSessions: () => [], runners: () => [] });
  assert.equal(d.action, 'new_task');
  const ack = String((d as any).ack ?? '');
  assert.match(ack, /核对后直接取号/);
  assert.ok(!ack.includes('确认'), 'ack 不得再承诺取号前确认');
  assert.doesNotMatch(ack, /确认在美团取号/);
});

test('只问排多久时绝不进入取号；距离太远时不发取号确认', async () => {
  const calls:any[]=[];
  const app=await setup({approval:{auto:true}},[builtinWorkerPlugin({defaultCwd:'/tmp',handoffDir:'/tmp/pa-handoffs',mobile:{enabled:true,device:'fixture',run:async(req:any)=>{calls.push(req);return preview(calls.length>1?{ticketAvailability:'distance_limited'}:{});}}} as any)]);
  try {
    await app.control.ingest(dm(`美团查等位，门店：${SHOP}，看看要排多久`)); await app.control.idle();
    await app.control.ingest(dm(`美团帮我取个号，门店：${SHOP}`)); await app.control.idle();
    assert.deepEqual(calls.map(c=>c.mode),['preview','preview']);
    assert.match(app.last()!.text,/距离太远[\s\S]*未取号/);
    assert.doesNotMatch(app.last()!.text,/确认在美团取号/);
  } finally {await app.close();}
});

test('门店休息中是查完的答复：不报失败、不提取号；要求取号时也不进入取号', async () => {
  const calls:any[]=[];
  const closed={status:'preview_ready',summary:`${SHOP}现在休息中，不在营业时间（营业时间 11:30-23:30），现在不用排队。`,artifactDir:'/fixture',steps:3,device:'fixture',model:'fixture',submitted:false,scenario:'meituan_queue',
    queue:{ready:false,status:'closed',reasonCode:'shop_closed',businessStatus:'休息中',hours:'11:30-23:30',queueEntry:false,restaurant:SHOP,partySize:4,tableType:null,peopleRange:null,ahead:null,eta:null,submitted:false}};
  const app=await setup({approval:{auto:true}},[builtinWorkerPlugin({defaultCwd:'/tmp',handoffDir:'/tmp/pa-handoffs',mobile:{enabled:true,device:'fixture',run:async(req:any)=>{calls.push(req);return closed;}}} as any)]);
  try {
    const first:any=await app.control.ingest(dm(`美团查等位，门店：${SHOP}，现在要排队吗`)); await app.control.idle();
    assert.equal(app.store.getTask(first.taskId)!.state,'done');
    assert.match(app.last()!.text,/休息中[\s\S]*11:30-23:30[\s\S]*不用排队/);
    assert.doesNotMatch(app.last()!.text,/未取号|只读|尚未完成|失败/);
    await app.control.ingest(dm(`美团帮我取个号，门店：${SHOP}`)); await app.control.idle();
    assert.deepEqual(calls.map(c=>c.mode),['preview','preview']);
    assert.match(app.last()!.text,/现在不能取号/);
  } finally {await app.close();}
});

test('已点击取号但结果不明时如实报告', async () => {
  const calls:any[]=[];
  const app=await setup({approval:{auto:true}},[builtinWorkerPlugin({defaultCwd:'/tmp',handoffDir:'/tmp/pa-handoffs',mobile:{enabled:true,device:'fixture',run:async(req:any)=>{
    calls.push(req);
    if(req.mode==='preview') return preview();
    return {status:'incomplete',summary:'已点击取号，但页面上没有读到号码，取号结果不明。',artifactDir:'/fixture',steps:3,device:'fixture',model:'fixture',submitted:true,scenario:'meituan_queue',ticket:{taken:false,number:null,ahead:null,restaurant:SHOP,partySize:4}};
  }}} as any)]);
  try {
    await app.control.ingest(dm(`美团帮我取个号，门店：${SHOP}`)); await app.control.idle();
    assert.deepEqual(calls.map(c=>c.mode),['preview','take_ticket']);
    assert.match(app.last()!.text,/结果不明/);
  } finally {await app.close();}
});

test('queue worker rejects a fabricated success with no matched shop snapshot', async () => {
  const app=await setup({approval:{auto:true}},[builtinWorkerPlugin({defaultCwd:'/tmp',handoffDir:'/tmp/pa-handoffs',mobile:{enabled:true,device:'fixture',run:async()=>({status:'preview_ready',summary:'已排队',artifactDir:'/fixture',steps:1,submitted:false})}} as any)]);
  try {
    await app.control.ingest(dm('美团查等位，门店：海底捞(后海店)')); await app.control.idle();
    assert.match(app.last()!.text,/缺少.*证据/);
    assert.doesNotMatch(app.last()!.text,/已排队/);
  } finally {await app.close();}
});

test('手机任务轨迹关联接收、路由、审批等待、执行及回传，等待单独计时', async () => {
  const calls: any[]=[];
  const app=await setup({approval:{auto:false,previewAuto:false}}, [builtinWorkerPlugin({defaultCwd:'/tmp',handoffDir:'/tmp',mobile:{enabled:true,device:'test',run:async (r:any)=>{calls.push(r);return {status:'preview_ready',summary:'fixture',artifactDir:'/tmp/fixture',steps:1,device:'test',model:'fixture',submitted:false};}}} as any)]);
  try {
    const routed:any=await app.control.ingest(dm('在美团测试订位'));
    await app.control.idle();
    const task=app.store.getTask(routed.taskId)!;
    await app.control.command(task.ownerId,{type:'approval',approvalId:task.waitingFor!.split(':')[1],approve:true,cmdId:'approve-trace'});
    await app.control.idle();
    const rows:any[]=app.store.db.prepare('SELECT * FROM execution_trace ORDER BY rowid').all();
    assert.equal(calls.length,1);
    assert.match(calls[0].traceId,/^[a-f0-9-]{36}$/);
    assert.equal(new Set(rows.map(r=>r.trace_id)).size,1);
    for(const name of ['receive','route','approval_policy','approval_wait','worker','result_send']) assert.ok(rows.some(r=>r.name===name),name);
    assert.equal(rows.find(r=>r.name==='approval_wait').category,'user_wait');
    assert.ok(rows.every(r=>r.attempt>=1 && r.ended_at && r.duration_ms>=0));
    assert.ok(!JSON.stringify(rows).includes('fixture'));
  } finally {await app.close();}
});

test('主人只读预览免审批在轨迹留 read_preview_consent 成功标记', async () => {
  const app=await setup({approval:{auto:false}}, [builtinWorkerPlugin({defaultCwd:'/tmp',handoffDir:'/tmp',mobile:{enabled:true,device:'test',run:async()=>({status:'preview_ready',summary:'fixture',artifactDir:'/tmp/fixture',steps:1,device:'test',model:'fixture',submitted:false})}} as any)]);
  try {
    await app.control.ingest(dm('在美团测试订位'));
    await app.control.idle();
    const row:any=app.store.db.prepare("SELECT * FROM execution_trace WHERE name='approval_policy'").get();
    assert.ok(row,'有 approval_policy span');
    assert.equal(row.status,'success');
    assert.equal(row.reason_code,'read_preview_consent');
  } finally {await app.close();}
});

test('今晚想吃具体门店的自然查询无需美团关键词，个人也解析人数', async()=>{
 const r=await new KeywordRouter().decide(dm('今晚想吃海底捞火锅(海岸城店)，5个人，帮我看看要排多久'),[],{search:()=>[],recentSessions:()=>[],runners:()=>[]});
 assert.equal((r as any).args?.scenario,'meituan_queue');
 assert.equal((r as any).args?.queueTarget?.partySize,5);
});

test('规则拒绝在任务轨迹保持 blocked，不变成设备故障',async()=>{
 const app=await setup({approval:{auto:true}},[builtinWorkerPlugin({defaultCwd:'/tmp',handoffDir:'/tmp',mobile:{enabled:true,device:'test',run:async()=>({status:'blocked',summary:'只读限制',artifactDir:'/tmp/evidence',steps:1,device:'test',model:'fixture',submitted:false})}} as any)]);
 try{await app.control.ingest(dm('在美团测试订位'));await app.control.idle();const row:any=app.store.db.prepare("SELECT * FROM execution_trace WHERE name='worker'").get();assert.equal(row.status,'blocked');}finally{await app.close();}
});

test('真实页面信息不完整时回传缺口，保留 incomplete 且不冒充订位成功',async()=>{
 const app=await setup({approval:{auto:true}},[builtinWorkerPlugin({defaultCwd:'/tmp',handoffDir:'/tmp',mobile:{enabled:true,device:'test',run:async()=>({status:'incomplete',summary:'已找到目标店，页面显示5–30人可订，未核实4人选项。',artifactDir:'/tmp/evidence',steps:1,device:'test',model:'fixture',submitted:false})}} as any)]);
 try {
  await app.control.ingest(dm('在美团测试订位'));await app.control.idle();
  assert.match(app.last()!.text,/尚未完成[\s\S]*5–30人/);assert.doesNotMatch(app.last()!.text,/任务.*失败|订位成功/);
  assert.equal((app.store.db.prepare("SELECT status FROM execution_trace WHERE name='worker'").get() as any).status,'incomplete');
 }finally{await app.close();}
});

test('booking request carries an absolute date anchored to the original task instead of losing 明天',async()=>{
 let request:any;
 const app=await setup({approval:{auto:true}},[builtinWorkerPlugin({defaultCwd:'/tmp',handoffDir:'/tmp',mobile:{enabled:true,device:'test',run:async(r:any)=>{request=r;return {status:'incomplete',summary:'observed',artifactDir:'/fixture',steps:1,device:'test',model:'fixture',submitted:false};}}} as any)]);
 app.ctx.router={decide:async()=>({action:'new_task',kind:'mobile_task',title:'明天订位',args:{goal:'明天5人17:00，只读查看',scenario:'dianping_booking',bookingTarget:{restaurantQuery:'陶陶居 万象城',partySize:5,time:'17:00'}}})};
 try{await app.control.ingest(dm('明天订位'));await app.control.idle();assert.equal(request.bookingTarget.date,'2026-11-02');}finally{await app.close();}
});

test('mobileTask synthesizes goal from nearbyQuery and still fails when all goal sources are empty', async () => {
  const calls: any[] = [];
  const app = await setup({ approval: { auto: true } }, [builtinWorkerPlugin({
    defaultCwd: '/tmp', handoffDir: '/tmp',
    mobile: {
      enabled: true, device: 'fixture',
      run: async (req: any) => {
        calls.push(req);
        return { status: 'preview_ready', submitted: false, candidates: [{ name: '锅小鲜', distance: '200m', price: '¥98', rating: '4.7' }], summary: '已查询', artifactDir: '/fixture', steps: 1, device: 'fixture', model: 'fixture' };
      },
    },
  } as any)]);
  try {
    let mode: 'nearby_missing_goal' | 'all_empty' = 'nearby_missing_goal';
    app.ctx.router = {
      decide: async () => mode === 'nearby_missing_goal'
        ? { action: 'new_task', kind: 'mobile_task', title: '找附近火锅', args: { scenario: 'nearby_restaurants', nearbyQuery: '火锅' } }
        : { action: 'new_task', kind: 'mobile_task', title: '', args: { scenario: 'meituan_booking' } },
    };
    const r1: any = await app.control.ingest(dm('帮我找附近火锅'));
    await app.control.idle();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].goal, '在美团搜索附近火锅');
    assert.equal(app.store.getTask(r1.taskId)?.state, 'done');

    mode = 'all_empty';
    const r2: any = await app.control.ingest(dm('空目标测试'));
    await app.control.idle();
    const t2 = app.store.getTask(r2.taskId)!;
    assert.equal(t2.state, 'failed');
    assert.match(String(t2.result ?? app.last()?.text ?? ''), /缺少手机任务目标/);
  } finally {
    await app.close();
  }
});
