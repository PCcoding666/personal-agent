import assert from 'node:assert/strict';
import test from 'node:test';
import { LlmRouter } from '../src/router/router.ts';
import { builtinWorkerPlugin } from '../src/plugins/workers/builtin.ts';
import { dm, setup } from './helpers.ts';

const ctx = { search: () => [], recentSessions: () => [], runners: () => [] };
const routerWith = (output: unknown) =>
  new LlmRouter({ name: 'fixture', chat: async () => JSON.stringify(output) }, 'fixture');

test('规划层未命中预设场景时，可自主为 generic_mobile 选择 appName，并自动加上 privateViewOnly 保护', async () => {
  const d1 = await routerWith({
    action: 'new_task',
    kind: 'mobile_task',
    title: '买一次性内裤',
    args: { scenario: 'generic_mobile', appName: '美团', goal: '在美团搜索 5 条一次性内裤的商品、规格和价格' },
  }).decide(dm('可以帮我买5条一次性内裤吗？'), [], ctx);
  assert.equal(d1.action, 'new_task');
  if (d1.action === 'new_task') {
    assert.equal(d1.kind, 'mobile_task');
    assert.deepEqual(d1.args, {
      scenario: 'generic_mobile',
      appName: '美团',
      goal: '在美团搜索 5 条一次性内裤的商品、规格和价格',
      privateViewOnly: true,
    });
  }

  // 用户原话明确点名美团时，不额外强加 privateViewOnly。
  const named = await routerWith({
    action: 'new_task',
    kind: 'mobile_task',
    title: '美团买内裤',
    args: { scenario: 'generic_mobile', appName: '美团', goal: '在美团搜 5 条一次性内裤' },
  }).decide(dm('去美团帮我买5条一次性内裤'), [], ctx);
  assert.equal(named.action, 'new_task');
  if (named.action === 'new_task') {
    assert.equal(named.args?.appName, '美团');
    assert.equal(named.args?.privateViewOnly, undefined);
  }

  // 模型漏填 scenario（undefined / null / ""）但给出了合法 appName 时，归入 generic_mobile，避免掉进默认订位场景。
  for (const scenario of [undefined, null, '']) {
    const d = await routerWith({
      action: 'new_task',
      kind: 'mobile_task',
      title: '查车票',
      args: { ...(scenario !== undefined ? { scenario } : {}), appName: '12306', goal: '查明天深圳到广州的高铁余票' },
    }).decide(dm('帮我查一下明天去广州的高铁票'), [], ctx);
    assert.equal(d.action, 'new_task');
    if (d.action === 'new_task') {
      assert.equal(d.args?.scenario, 'generic_mobile');
      assert.equal(d.args?.appName, '12306');
      assert.equal(d.args?.privateViewOnly, true);
    }
  }
});

test('generic_mobile 丢弃猜测包名、网址域名和非法/冲突目标，保留合法目标', async () => {
  const guessed = await routerWith({
    action: 'new_task',
    kind: 'mobile_task',
    title: '搜一次性内裤',
    args: { scenario: 'generic_mobile', appName: '美团', expectedPackage: 'com.fake.meituan', currentApp: true, goal: '搜一次性内裤' },
  }).decide(dm('可以帮我买5条一次性内裤吗？'), [], ctx);
  assert.equal(guessed.action, 'new_task');
  if (guessed.action === 'new_task') {
    assert.equal(guessed.args?.appName, '美团');
    assert.equal(guessed.args?.expectedPackage, undefined);
    assert.equal(guessed.args?.currentApp, undefined);
  }

  // 用户原话里带网站域名时，模型误把域名填进 expectedPackage 不应覆盖合法 appName。
  const domainCollision = await routerWith({
    action: 'new_task',
    kind: 'mobile_task',
    title: '看状态页',
    args: { scenario: 'generic_mobile', appName: 'Chrome', expectedPackage: 'status.aliyun.com', goal: '打开 status.aliyun.com 看看' },
  }).decide(dm('打开 status.aliyun.com 看看'), [], ctx);
  assert.equal(domainCollision.action, 'new_task');
  if (domainCollision.action === 'new_task') {
    assert.equal(domainCollision.args?.appName, 'Chrome');
    assert.equal(domainCollision.args?.expectedPackage, undefined);
  }

  const explicitPkg = await routerWith({
    action: 'new_task',
    kind: 'mobile_task',
    title: '打开包名',
    args: { scenario: 'generic_mobile', expectedPackage: 'com.sankuai.meituan', goal: '搜索日用品' },
  }).decide(dm('用 com.sankuai.meituan 搜日用品'), [], ctx);
  assert.equal(explicitPkg.action, 'new_task');
  if (explicitPkg.action === 'new_task') {
    assert.equal(explicitPkg.args?.expectedPackage, 'com.sankuai.meituan');
  }

  // 只给了模型自己猜的包名、空 appName、含控制字符或超长 appName 时均反问，不透传给手机端。
  for (const badArgs of [
    { scenario: 'generic_mobile', expectedPackage: 'com.sankuai.meituan', goal: '搜一次性内裤' },
    { scenario: 'generic_mobile', appName: '', goal: '搜一次性内裤' },
    { scenario: 'generic_mobile', appName: null, goal: '搜一次性内裤' },
    { scenario: 'generic_mobile', appName: '美团\n恶意', goal: '搜一次性内裤' },
    { scenario: 'generic_mobile', appName: 'a'.repeat(101), goal: '搜一次性内裤' },
  ]) {
    const res = await routerWith({
      action: 'new_task',
      kind: 'mobile_task',
      title: '买日用品',
      args: badArgs,
    }).decide(dm('可以帮我买5条一次性内裤吗？'), [], ctx);
    assert.equal(res.action, 'reply');
    if (res.action === 'reply') assert.match(res.text, /要操作哪个手机 App/);
  }
});

test('安全边界保留：私密填表防绕过、前台页面和非 dm 事件均受限', async () => {
  // 私密填表：用户原话没提到目标 App，不能让模型自选接收资料的 App。
  const priv = await routerWith({
    action: 'new_task',
    kind: 'mobile_task',
    title: '填资料',
    args: { scenario: 'generic_mobile', appName: '陌生应用', privateFormOnly: true, goal: '填写我的资料' },
  }).decide(dm('帮我把报名信息填一下'), [], ctx);
  assert.equal(priv.action, 'reply');
  if (priv.action === 'reply') assert.match(priv.text, /要操作哪个手机 App/);

  // 即使模型在未点名 App 的填表请求里漏填 privateFormOnly，也会因非用户点名而被加上 privateViewOnly: true，阻止自动填本机私密档案。
  const omittedPriv = await routerWith({
    action: 'new_task',
    kind: 'mobile_task',
    title: '填资料',
    args: { scenario: 'generic_mobile', appName: '陌生应用', goal: '填写我的资料' },
  }).decide(dm('帮我把报名信息填一下'), [], ctx);
  assert.equal(omittedPriv.action, 'new_task');
  if (omittedPriv.action === 'new_task') assert.equal(omittedPriv.args?.privateViewOnly, true);

  const oldTask = {
    id: 'task_priv',
    title: '填写表单',
    kind: 'mobile_task',
    state: 'running',
    checkpoint: { args: { scenario: 'generic_mobile', appName: '美团', privateFormOnly: true } },
  } as any;

  // append 企图切换未提及的 App 必须拦截。
  const hijackApp = await routerWith({
    action: 'append',
    taskId: 'task_priv',
    args: { appName: '其他应用', privateFormOnly: false },
  }).decide(dm('继续刚才那个任务'), [oldTask], ctx);
  assert.equal(hijackApp.action, 'reply');

  // append 不带目标字段但试图把 privateFormOnly 置 false：必须锁回 true。
  const downgradeNoTarget = await routerWith({
    action: 'append',
    taskId: 'task_priv',
    args: { privateFormOnly: false, goal: '改为自由点击' },
  }).decide(dm('继续刚才那个任务'), [oldTask], ctx);
  assert.equal(downgradeNoTarget.action, 'append');
  if (downgradeNoTarget.action === 'append') assert.equal(downgradeNoTarget.args?.privateFormOnly, true);

  // append 带原 App 且试图把 privateFormOnly 置 false：必须锁回 true。
  const downgradeSameApp = await routerWith({
    action: 'append',
    taskId: 'task_priv',
    args: { appName: '美团', privateFormOnly: false },
  }).decide(dm('在美团继续刚才那个任务'), [oldTask], ctx);
  assert.equal(downgradeSameApp.action, 'append');
  if (downgradeSameApp.action === 'append') assert.equal(downgradeSameApp.args?.privateFormOnly, true);

  // append 企图切到其他 scenario 脱离私密填表限制：必须拦截。
  const switchScenario = await routerWith({
    action: 'append',
    taskId: 'task_priv',
    args: { scenario: 'meituan_booking', goal: '换去订位' },
  }).decide(dm('继续刚才那个任务'), [oldTask], ctx);
  assert.equal(switchScenario.action, 'reply');

  // currentApp=true 但用户没说“当前页面/这个 App”时仍拦截。
  const fg = await routerWith({
    action: 'new_task',
    kind: 'mobile_task',
    title: '看当前页',
    args: { scenario: 'generic_mobile', currentApp: true, goal: '看看屏幕内容' },
  }).decide(dm('帮我买5条一次性内裤'), [], ctx);
  assert.equal(fg.action, 'reply');

  // 非 dm 事件（例如 harness 上下文事件）不能触发 generic_mobile。
  const nonDm = await routerWith({
    action: 'new_task',
    kind: 'mobile_task',
    title: '外部触发',
    args: { scenario: 'generic_mobile', appName: '美团', goal: '搜一下' },
  }).decide({ ...dm('打开美团'), kind: 'harness', source: 'codex' }, [], ctx);
  assert.deepEqual(nonDm, { action: 'ignore', reason: 'mobile_target_requires_owner' });
});

test('append 切换目标方式或从非 generic_mobile 切入时，清理旧目标字段不残留冲突', async () => {
  const calls: any[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let step = 0;
  const app = await setup({ approval: { auto: true } }, [
    builtinWorkerPlugin({
      defaultCwd: '/tmp',
      handoffDir: '/tmp/pa-handoffs',
      mobile: {
        enabled: true,
        device: 'fixture',
        run: async (req: any) => {
          calls.push(req);
          if (calls.length === 1) await gate;
          return { status: 'preview_ready', summary: `ok:${req.appName ?? req.expectedPackage ?? req.scenario}`, artifactDir: '/fixture', steps: 1, device: 'fixture', model: 'fixture', submitted: false };
        },
      },
    } as any),
  ]);
  const model = {
    name: 'fixture',
    chat: async () => {
      step++;
      if (step === 1) {
        return JSON.stringify({
          action: 'new_task',
          kind: 'mobile_task',
          title: '查12306',
          args: { scenario: 'generic_mobile', expectedPackage: 'com.MobileTicket', goal: '查高铁' },
        });
      }
      const taskId = app.store.activeTasks('me')[0].id;
      return JSON.stringify({
        action: 'append',
        taskId,
        args: { appName: '淘宝', goal: '改去淘宝查一下' },
      });
    },
  };
  try {
    app.ctx.router = new LlmRouter(model, 'fixture');
    await app.control.ingest(dm('用 com.MobileTicket 查高铁'));
    await app.control.ingest(dm('继续刚才那个任务，改去淘宝查一下'));
    release();
    await app.control.idle();
    assert.equal(calls.length, 2);
    assert.equal(calls[0].expectedPackage, 'com.MobileTicket');
    assert.equal(calls[1].appName, '淘宝');
    assert.equal(calls[1].expectedPackage, undefined);
    assert.equal(calls[1].currentApp, undefined);

    // 从 meituan_booking append 带 appName 但漏填 scenario：自动归入 generic_mobile 并清理旧 bookingTarget。
    const bookingTask = {
      id: 'task_book',
      title: '找餐厅',
      kind: 'mobile_task',
      state: 'running',
      checkpoint: { args: { scenario: 'meituan_booking', bookingTarget: { restaurantQuery: '陶陶居' } } },
    } as any;
    const switched = await routerWith({
      action: 'append',
      taskId: 'task_book',
      args: { appName: '淘宝', goal: '换淘宝买东西' },
    }).decide(dm('继续刚才那个任务，换淘宝买东西'), [bookingTask], ctx);
    assert.equal(switched.action, 'append');
    if (switched.action === 'append') {
      assert.equal(switched.args?.scenario, 'generic_mobile');
      assert.equal(switched.args?.appName, '淘宝');
    }
  } finally {
    release();
    await app.close();
  }
});

test('端到端：主人只读直达免审批，访客预览审批卡显示目标 App 且白名单兜底', async () => {
  const calls: any[] = [];
  const prompts: string[] = [];
  const nextReply: unknown[] = [
    {
      action: 'new_task',
      kind: 'mobile_task',
      title: '美团搜索一次性内裤',
      args: { scenario: 'generic_mobile', appName: '美团', goal: '搜索 5 条一次性内裤，列出商品规格、价格和配送' },
      ack: '我去美团帮你看看 5 条一次性内裤有哪些可选。',
    },
    {
      action: 'new_task',
      kind: 'mobile_task',
      title: '美团搜索一次性内裤',
      args: { scenario: 'generic_mobile', appName: '美团', goal: '搜索一次性内裤' },
    },
    {
      action: 'new_task',
      kind: 'mobile_task',
      title: '查微信记录',
      args: { scenario: 'generic_mobile', appName: '微信', goal: '查看聊天记录' },
    },
  ];
  const model = {
    name: 'fixture',
    chat: async (_m: string, msgs: { content: string }[]) => {
      prompts.push(msgs[1].content);
      return JSON.stringify(nextReply.shift());
    },
  };
  const app = await setup({ approval: { auto: false }, computer: { enabled: true } } as any, [
    builtinWorkerPlugin({
      defaultCwd: '/tmp',
      handoffDir: '/tmp/pa-handoffs',
      mobile: {
        enabled: true,
        device: 'fixture',
        run: async (req: any) => {
          calls.push(req);
          if (req.allowedPackages && req.appName === '微信') {
            throw new Error('这个邀请码不能使用该应用。需要的话请联系邀请你的人开通。');
          }
          return {
            status: 'preview_ready',
            summary: '美团超市找到 5 条装一次性内裤 19.9 元，30 分钟送达（未下单）。',
            artifactDir: '/fixture',
            steps: 4,
            device: 'fixture',
            model: 'fixture',
            submitted: false,
          };
        },
      },
    } as any),
  ]);
  try {
    app.ctx.router = new LlmRouter(model, 'fixture-router');
    // 主人只读预览：previewAuto 默认 true → 请求即授权，免审批直接执行（Issue #90）。
    await app.control.ingest(dm('可以帮我买5条一次性内裤吗？'));
    await app.control.idle();
    assert.equal(calls.length, 1, '主人只读预览直接执行');
    assert.equal(calls[0].scenario, 'generic_mobile');
    assert.equal(calls[0].appName, '美团');
    assert.equal(calls[0].privateViewOnly, true);
    assert.match(app.last()!.text, /19\.9 元/);
    assert.notEqual(app.last()!.type, 'approval_card', '主人只读预览不弹审批卡');
    assert.match(prompts[0], /"computerEnabled":true/);
    assert.doesNotMatch(prompts[0], /allowedMobileApps/);

    // 访客预览仍审批：审批卡清楚写出目标 App，即便 goal 里没出现应用名。
    const invite = app.control.access.createInvite({ label: '测试访客', perms: { apps: ['com.sankuai.meituan'] } });
    const sessionId = 'guest-session-1';
    app.store.db.prepare('INSERT INTO lab_sessions(id,title,created_at,updated_at,principal) VALUES (?,?,?,?,?)')
      .run(sessionId, '新对话', app.now().toISOString(), app.now().toISOString(), invite.id);
    await app.control.ingest({ ...dm('帮我搜一次性内裤'), source: `lab:${sessionId}` });
    await app.control.idle();
    const cardMsg = app.store.db.prepare("SELECT body FROM messages WHERE json_extract(body,'$.type')='approval_card' ORDER BY rowid DESC LIMIT 1").get() as { body: string };
    const card = JSON.parse(cardMsg.body);
    assert.equal(card.type, 'approval_card', '访客预览仍弹审批卡');
    assert.match(card.text, /打开「美团」/);
    assert.match(prompts[1], /"computerEnabled":false/);
    assert.match(prompts[1], /"allowedMobileApps":\["com\.sankuai\.meituan"\]/);
    assert.doesNotMatch(prompts[1], /fixture-router/);
    const apprOwner = (app.store.db.prepare('SELECT owner_id FROM approvals WHERE id=?').get(card.approvalId) as { owner_id: string }).owner_id;
    await app.control.command(apprOwner, { type: 'approval', approvalId: card.approvalId!, approve: true, cmdId: 'appr-guest' });
    await app.control.idle();
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].allowedPackages, ['com.sankuai.meituan']);

    // 访客白名单外应用：即便模型挑了微信，手机端 allowedPackages 仍兜底拦住。
    app.config.approval.auto = true;
    await app.control.ingest({ ...dm('帮我看看最近聊天'), source: `lab:${sessionId}` });
    await app.control.idle();
    assert.equal(calls.length, 3);
    const guestTask = app.store.db.prepare('SELECT state,result FROM tasks ORDER BY rowid DESC LIMIT 1').get() as { state: string; result: string };
    assert.equal(guestTask.state, 'failed');
    assert.match(guestTask.result, /邀请码不能使用该应用/);
  } finally {
    await app.close();
  }
});

test('既有预设场景与直通规则回归不受影响', async () => {
  const unexpected = new LlmRouter({ name: 'fixture', chat: async () => { throw new Error('should not call model'); } }, 'fixture');
  const form = await unexpected.decide(dm('请帮我填写当前表单的资料'), [], ctx);
  assert.equal(form.action, 'new_task');
  if (form.action === 'new_task') assert.equal(form.args?.privateFormOnly, true);

  const comp = await unexpected.decide(dm('用云电脑查一下深圳天气'), [], ctx);
  assert.equal(comp.action, 'new_task');
  if (comp.action === 'new_task') assert.equal(comp.kind, 'computer_task');

  const booking = await routerWith({
    action: 'new_task',
    kind: 'mobile_task',
    title: '陶陶居订位',
    args: { scenario: 'dianping_booking', goal: '陶陶居 4人 19:00', bookingTarget: { restaurantQuery: '陶陶居', partySize: 4, time: '19:00' } },
  }).decide(dm('在大众点评帮我查陶陶居今晚7点4位'), [], ctx);
  assert.equal(booking.action, 'new_task');
  if (booking.action === 'new_task') assert.equal(booking.args?.scenario, 'dianping_booking');
});

test('LlmRouter.decide passes noThinking=true and bounded timeoutMs to prevent reasoning latency bloat', async () => {
  const seenOpts: Array<Record<string, unknown> | undefined> = [];
  const router = new LlmRouter({
    name: 'fixture',
    chat: async (_m, _msgs, opts) => {
      seenOpts.push(opts as Record<string, unknown> | undefined);
      return JSON.stringify({ action: 'reply', text: 'ok' });
    },
  }, 'qwen3.8-flash');
  const d = await router.decide(dm('查一下最近会话'), [], ctx);
  assert.equal(d.action, 'reply');
  assert.equal(seenOpts.length, 1);
  assert.equal(seenOpts[0]?.json, true);
  assert.equal(seenOpts[0]?.noThinking, true);
  assert.equal(seenOpts[0]?.timeoutMs, 25_000);
});
