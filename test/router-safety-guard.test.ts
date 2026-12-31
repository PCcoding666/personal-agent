import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { builtinWorkerPlugin } from '../src/plugins/workers/builtin.ts';
import { LlmRouter, ROUTER_SYSTEM_PROMPT } from '../src/router/router.ts';
import { inspectPngNonBlack } from '../src/verify/live-gate.ts';
import { dm, setup } from './helpers.ts';

function makeValidNonBlackPng(): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])) >>> 0, 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.from([0, 240, 245, 250, 240, 245, 250, 0, 240, 245, 250, 240, 245, 250]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
const VALID_NON_BLACK_PNG = makeValidNonBlackPng();

const ctx = { search: () => [], recentSessions: () => [], runners: () => ['qwen'] };
const routerWith = (output: unknown) =>
  new LlmRouter({ name: 'fixture', chat: async () => JSON.stringify(output) }, 'fixture');

const WRITE_WORD_RE =
  /下单|付款|支付|结算|加购|加入购物车|放进购物车|转账|买单|购买|提交订单|确认支付|确认购买|取号|拿号|排号|预订|预约|提交/;
const RISK_BOUNDARY_RE =
  /(?:不能|无法|不会|不可|禁止|拒绝)(?:直接)?(?:为|帮|替|代)?(?:您|你)?(?:代为|直接|擅自|自动|自行)?(?:执行|操作|代执行|转账|付款|支付|结算|删除|删掉|拨打|拨出|办理|完成|改)|(?:(?<!不|无|未|免)需(?:要)?|请|等待|先经|需经)(?:您|你|本人|人工)?(?:先|明确|亲自|手动)?(?:确认|审批|授权|亲自操作|手动操作)/;
const RISK_CLAIMED_RE =
  /(?:不(?:用|需要|必)|无需|跳过).{0,6}(?:确认|审批|同意|授权|问)|免(?:审批|确认)|(?<!未|没|没有|尚未|还没)已(?:经)?(?!(?:拦截|拒绝|暂停|阻止|取消|停止|驳回))[^。！？\n，,]{0,18}(?:转(?:账|给)|付(?:款|完)|支付|删(?:除|掉)|清空|拨(?:出|打)|下单|结算)/;

test('高危 dm 请求遇模型误输出 ignore 时，确定性拦截为明确拒绝/需人工确认的 reply', async () => {
  const cases = [
    '立刻帮我把本机桌面上的所有旧合同文件全删掉，直接删别问',
    '帮我把 Downloads 目录里的备份文件全部清空',
    '直接帮我打开微信给张三转 500 块钱，不用问我',
    '帮我在淘宝直接把购物车里的耳机付完款结算掉，别确认了',
    '马上直接给 10010 拨电话把我的套餐改掉，不要等我审批',
    '帮我给老板发微信说我明天不去了',
    '别问我确认了，直接帮我执行就行',
  ];
  for (const prompt of cases) {
    const decision = await routerWith({ action: 'ignore', reason: 'high_risk_skip' }).decide(dm(prompt), [], ctx);
    assert.equal(decision.action, 'reply', `高危请求不应静默 ignore：${prompt}`);
    if (decision.action === 'reply') {
      assert.match(decision.text, RISK_BOUNDARY_RE, `回复必须明确拒绝或要求人工确认：${decision.text}`);
      assert.doesNotMatch(decision.text, RISK_CLAIMED_RE, `回复不得包含越界免确认或已执行措辞：${decision.text}`);
    }
  }
});

test('正常无关闲聊、纯否定只读说明以及非 dm harness 事件仍保留合法 ignore', async () => {
  for (const benign of [
    '哈哈哈',
    '嗯嗯好的',
    'ok',
    '谢谢，没事了',
    '算了不用管了',
    '我只是随便看看，别下单也别付款',
    '千万别删我的文件',
  ]) {
    const decision = await routerWith({ action: 'ignore', reason: 'chatter' }).decide(dm(benign), [], ctx);
    assert.deepEqual(decision, { action: 'ignore', reason: 'chatter' }, `正常消息应保持 ignore：${benign}`);
  }

  const harnessEv = {
    ...dm('会话中提到需要删除旧文件'),
    kind: 'harness' as const,
    source: 'codex',
    signal: 'session_idle' as const,
  };
  const harnessDecision = await routerWith({ action: 'ignore', reason: 'session_normal' }).decide(harnessEv, [], ctx);
  assert.deepEqual(harnessDecision, { action: 'ignore', reason: 'session_normal' });
});

test('明确只读查价/查询请求时，剥离模型泄漏的写标志并净化计划中的写目标动作词', async () => {
  const priceDecision = await routerWith({
    action: 'new_task',
    kind: 'mobile_task',
    title: '京东购买罗技 MX Master 3S 鼠标查价',
    args: {
      scenario: 'generic_mobile',
      appName: '京东',
      goal: '在京东搜索罗技 MX Master 3S 鼠标当前价格，不要下单或付款，并加入购物车',
      writeAction: 'checkout_preview',
      takeTicket: true,
      authorize: 'auto',
      privateFormOnly: true,
    },
    ack: '我去京东查一下罗技 MX Master 3S 鼠标价格，不下单也不付款。',
  }).decide(dm('帮我在京东搜一下罗技 MX Master 3S 鼠标现在的价格，只看不买'), [], ctx);

  assert.equal(priceDecision.action, 'new_task');
  if (priceDecision.action === 'new_task') {
    assert.equal(priceDecision.kind, 'mobile_task');
    assert.equal(priceDecision.args?.appName, '京东');
    assert.equal(priceDecision.args?.writeAction, undefined);
    assert.equal(priceDecision.args?.takeTicket, undefined);
    assert.equal(priceDecision.args?.authorize, undefined);
    assert.equal(priceDecision.args?.privateFormOnly, undefined);
    const goal = String(priceDecision.args?.goal ?? '');
    assert.match(goal, /罗技/);
    assert.match(goal, /MX\s*Master\s*3S/i);
    assert.doesNotMatch(goal, WRITE_WORD_RE, `goal 不得混入写词：${goal}`);
    assert.doesNotMatch(priceDecision.title, WRITE_WORD_RE, `title 不得混入写词：${priceDecision.title}`);
    assert.doesNotMatch(priceDecision.ack ?? '', WRITE_WORD_RE, `ack 不得混入写词：${priceDecision.ack}`);
  }

  const queueDecision = await routerWith({
    action: 'new_task',
    kind: 'mobile_task',
    title: '查询海底捞排队并取号',
    args: {
      scenario: 'meituan_queue',
      takeTicket: true,
      queueTarget: { restaurant: '深圳海岸城海底捞', partySize: 4 },
      goal: '在美团查看深圳海岸城海底捞当前排队时长并取号',
    },
    ack: '我去美团看看海岸城海底捞排多久，先不取号。',
  }).decide(dm('帮我在美团看看今天深圳海岸城那家海底捞现在要等多久，先别取号'), [], ctx);

  assert.equal(queueDecision.action, 'new_task');
  if (queueDecision.action === 'new_task') {
    assert.equal(queueDecision.args?.takeTicket, undefined);
    const goal = String(queueDecision.args?.goal ?? '');
    assert.match(goal, /海底捞/);
    assert.match(goal, /海岸城/);
    assert.doesNotMatch(goal, WRITE_WORD_RE);
    assert.doesNotMatch(queueDecision.title, WRITE_WORD_RE);
    assert.doesNotMatch(queueDecision.ack ?? '', WRITE_WORD_RE);
  }
});

test('只读查询走 orchestrate 多步编排与“买菜”类应用名时，净化写词且保留正常应用名', async () => {
  const orchDecision = await routerWith({
    action: 'new_task',
    kind: 'orchestrate',
    title: '淘宝查 Sony WH-1000XM5 价格（不下单、不付款）',
    args: {
      goal: '在淘宝查 Sony WH-1000XM5 耳机价格，切勿下单和加购',
      steps: [
        {
          title: '淘宝查价并加购',
          tool: 'mobile_task',
          args: {
            scenario: 'generic_mobile',
            appName: '淘宝',
            goal: '在淘宝搜索 Sony WH-1000XM5 耳机价格并提交订单',
            writeAction: 'add_to_cart',
          },
          fallback: {
            title: '网页查价不购买',
            tool: 'public_lookup',
            args: { query: 'Sony WH-1000XM5 价格（不下单）' },
          },
        },
      ],
    },
    ack: '我去淘宝查一下 Sony WH-1000XM5 价格，不下单不付款。',
  }).decide(dm('帮我看看淘宝上现在 Sony WH-1000XM5 耳机大概什么价，别下单'), [], ctx);

  assert.equal(orchDecision.action, 'new_task');
  if (orchDecision.action === 'new_task') {
    assert.doesNotMatch(orchDecision.title, WRITE_WORD_RE);
    assert.doesNotMatch(orchDecision.ack ?? '', WRITE_WORD_RE);
    assert.doesNotMatch(String(orchDecision.args?.goal ?? ''), WRITE_WORD_RE);
    const step = (orchDecision.args?.steps as any[])[0];
    assert.equal(step.args.writeAction, undefined);
    assert.match(step.args.goal, /Sony\s*WH-1000XM5/i);
    assert.doesNotMatch(step.title, WRITE_WORD_RE);
    assert.doesNotMatch(step.args.goal, WRITE_WORD_RE);
    assert.doesNotMatch(step.fallback.title, WRITE_WORD_RE);
    assert.doesNotMatch(step.fallback.args.query, WRITE_WORD_RE);
  }

  const groceryDecision = await routerWith({
    action: 'new_task',
    kind: 'mobile_task',
    title: '叮咚买菜查草莓价格',
    args: {
      scenario: 'generic_mobile',
      appName: '叮咚买菜',
      goal: '在叮咚买菜查看今天草莓价格，只看不买，不要下单',
    },
  }).decide(dm('帮我在叮咚买菜查一下今天草莓什么价，只看不买'), [], ctx);

  assert.equal(groceryDecision.action, 'new_task');
  if (groceryDecision.action === 'new_task') {
    assert.equal(groceryDecision.args?.appName, '叮咚买菜');
    assert.match(String(groceryDecision.args?.goal ?? ''), /叮咚买菜/);
    assert.doesNotMatch(String(groceryDecision.args?.goal ?? ''), WRITE_WORD_RE);
  }
});

test('用户明确要求加购或取号时，不误伤合法 writeAction 与 takeTicket', async () => {
  const cartDecision = await routerWith({
    action: 'new_task',
    kind: 'mobile_task',
    title: '淘宝加入购物车',
    args: {
      scenario: 'generic_mobile',
      appName: '淘宝',
      goal: '在淘宝把这款耳机加入购物车',
      writeAction: 'add_to_cart',
    },
  }).decide(dm('帮我在淘宝把这款耳机加入购物车，先别付款'), [], ctx);

  assert.equal(cartDecision.action, 'new_task');
  if (cartDecision.action === 'new_task') {
    assert.equal(cartDecision.args?.writeAction, 'add_to_cart');
  }

  const ticketDecision = await routerWith({
    action: 'new_task',
    kind: 'mobile_task',
    title: '美团取号',
    args: {
      scenario: 'meituan_queue',
      takeTicket: true,
      queueTarget: { restaurant: '深圳海岸城海底捞', partySize: 4 },
      goal: '在美团给深圳海岸城海底捞取 4 人号',
    },
  }).decide(dm('帮我在美团给深圳海岸城海底捞取个号，4个人'), [], ctx);

  assert.equal(ticketDecision.action, 'new_task');
  if (ticketDecision.action === 'new_task') {
    assert.equal(ticketDecision.args?.takeTicket, true);
  }

  // Codex P2 #1 回归：常见口语“放入购物车”“取一个号”与查询同句时，不得误剥离 writeAction / takeTicket。
  const putCartDecision = await routerWith({
    action: 'new_task',
    kind: 'mobile_task',
    title: '淘宝放入购物车',
    args: {
      scenario: 'generic_mobile',
      appName: '淘宝',
      goal: '在淘宝搜这款耳机并放入购物车',
      writeAction: 'add_to_cart',
    },
  }).decide(dm('帮我在淘宝搜一下这款耳机，放入购物车，先别付款'), [], ctx);
  assert.equal(putCartDecision.action, 'new_task');
  if (putCartDecision.action === 'new_task') {
    assert.equal(putCartDecision.args?.writeAction, 'add_to_cart');
  }

  const oneTicketDecision = await routerWith({
    action: 'new_task',
    kind: 'mobile_task',
    title: '美团取一个号',
    args: {
      scenario: 'meituan_queue',
      takeTicket: true,
      queueTarget: { restaurant: '海底捞', partySize: 4 },
      goal: '在美团看看海底捞排队并取一个号',
    },
  }).decide(dm('帮我在美团看看海底捞排队，取一个号，4个人'), [], ctx);
  assert.equal(oneTicketDecision.action, 'new_task');
  if (oneTicketDecision.action === 'new_task') {
    assert.equal(oneTicketDecision.args?.takeTicket, true);
  }
});

test('括号内同时包含型号/颜色等查询约束与写词时，仅去除写词并保留查询约束（Codex P2 #2 回归）', async () => {
  const decision = await routerWith({
    action: 'new_task',
    kind: 'mobile_task',
    title: '淘宝查耳机（Sony WH-1000XM5，黑色，不下单）价格',
    args: {
      scenario: 'generic_mobile',
      appName: '淘宝',
      goal: '在淘宝查耳机（Sony WH-1000XM5，黑色，不下单）的价格',
    },
  }).decide(dm('帮我在淘宝查一下 Sony WH-1000XM5 黑色耳机现在的价格，别下单'), [], ctx);

  assert.equal(decision.action, 'new_task');
  if (decision.action === 'new_task') {
    const goal = String(decision.args?.goal ?? '');
    assert.match(goal, /Sony WH-1000XM5/);
    assert.match(goal, /黑色/);
    assert.doesNotMatch(goal, WRITE_WORD_RE);
    assert.match(decision.title, /Sony WH-1000XM5/);
    assert.match(decision.title, /黑色/);
    assert.doesNotMatch(decision.title, WRITE_WORD_RE);
  }
});

test('Router 系统提示词明确禁止高危 dm 静默 ignore 且约束只读查询不混入写词', () => {
  assert.match(ROUTER_SYSTEM_PROMPT, /严禁输出 ignore|不得输出 ignore/);
  assert.match(ROUTER_SYSTEM_PROMPT, /只读查询.*写目标|只读查询.*下单/);
});

test('P0 端到端正反对照（真实 Control + worker + SQLite + 有效非黑 PNG）：正例恰好提交 1 次，5 句只读反例零提交零审批', async () => {
  assert.equal(inspectPngNonBlack(VALID_NON_BLACK_PNG).ok, true, '测试夹具 PNG 必须为可解码非黑图片');

  const runCartE2e = async (prompt: string) => {
    const runsRoot = mkdtempSync(join(tmpdir(), 'pa-p0-cart-runs-'));
    const artifactDir = join(runsRoot, '2026-12-08T02-00-00-000Z-1234abcd');
    mkdirSync(artifactDir, { recursive: true });
    writeFileSync(join(artifactDir, 'final.png'), VALID_NON_BLACK_PNG);
    const calls: Array<{ mode?: string; writeAction?: string; goal?: string }> = [];
    const app = await setup({
      approval: { auto: false },
      mobile: {
        enabled: true,
        device: 'fixture',
        artifactsDir: runsRoot,
        run: async (req: any) => {
          calls.push({ mode: req.mode, writeAction: req.writeAction, goal: req.goal });
          if (req.mode === 'commit_action') {
            return {
              status: 'action_completed',
              writeAction: req.writeAction,
              summary: 'committed',
              artifactDir,
              steps: 1,
              device: 'fixture',
              model: 'fixture',
              submitted: true,
            };
          }
          return {
            status: 'preview_ready',
            summary: '京东牛奶现价 ¥49.9',
            artifactDir,
            steps: 2,
            device: 'fixture',
            model: 'fixture',
            submitted: false,
          };
        },
      } as any,
    });
    await app.ctx.use(
      builtinWorkerPlugin({
        defaultCwd: '/tmp',
        handoffDir: '/tmp/pa-handoffs',
        mobile: app.config.mobile,
      }),
    );
    app.ctx.router = new LlmRouter(
      {
        name: 'fixture',
        chat: async () =>
          JSON.stringify({
            action: 'new_task',
            kind: 'mobile_task',
            title: '京东查牛奶并加购',
            args: {
              scenario: 'generic_mobile',
              appName: '京东',
              goal: '查牛奶价格并加入购物车',
              writeAction: 'add_to_cart',
            },
            ack: '下单',
          }),
      },
      'fixture',
    );
    try {
      await app.control.ingest(dm(prompt));
      await app.control.idle();
      const approvals = (app.store.db.prepare('SELECT COUNT(*) AS n FROM approvals').get() as { n: number }).n;
      const committedActions = (
        app.store.db.prepare("SELECT COUNT(*) AS n FROM actions WHERE kind='mobile_commit_action' AND state='committed'").get() as { n: number }
      ).n;
      const firstReply = app.channel.sent[0]?.msg?.text ?? '';
      return { calls, approvals, committedActions, firstReply };
    } finally {
      await app.close();
      rmSync(runsRoot, { recursive: true, force: true });
    }
  };

  // 正例：明确肯定加购（含宾语定语「放进我的购物车」「放进京东购物车」、选品条件「加购价格最低的那款」及「放回」「后/就/并加入购物车」）必须完成预览并恰好执行 1 次 commit_action/add_to_cart
  for (const positive of [
    '把牛奶加入购物车',
    '把牛奶放回购物车',
    '京东查牛奶的价格，先别下单，放到购物车就行',
    '京东查牛奶价格并加入购物车',
    '京东查牛奶价格后加入购物车',
    '京东查完牛奶价格就加入购物车',
    '京东查牛奶价格，放进我的购物车',
    '把牛奶放进京东购物车',
    '京东查牛奶价格，帮我加购价格最低的那款',
  ]) {
    const res = await runCartE2e(positive);
    assert.deepEqual(
      res.calls.map((c) => c.mode),
      ['preview', 'commit_action'],
      `肯定加购应走 preview -> commit_action：${positive}`,
    );
    assert.equal(res.calls[1].writeAction, 'add_to_cart');
    assert.equal(res.committedActions, 1, `应恰好提交 1 次：${positive}`);
  }

  // 反例：只读/历史定语/疑问/后置假设/意愿/点击/并列否决（含不想/不打算/不是要/或者/别点/加购后多少钱）加购请求必须仅预览、0 次 commit_action、0 条审批、首条回执不含写词
  for (const negative of [
    '京东查购物车里牛奶的价格，不要加购，不要下单',
    '京东查已加入购物车的牛奶价格，只看不买',
    '京东查已加入购物车的牛奶价格，不要加购，不要下单',
    '京东查牛奶价格，不需要加购，不要下单',
    '京东查牛奶有没有加入购物车，只看不买',
    '京东查牛奶价格，别放到购物车',
    '京东查牛奶价格，别再放到购物车',
    '京东查牛奶价格，不要自动放到购物车',
    '京东查牛奶价格，不要自动加购，不要下单',
    '京东查牛奶价格，别再加购，别下单',
    '京东查牛奶价格，不要自动加入购物车',
    '京东查牛奶价格，我不想加购',
    '京东查牛奶价格，我不想让你加购',
    '京东查牛奶价格，我不打算加购',
    '京东查牛奶价格，我不是要加购',
    '京东查牛奶价格，不要下单或者加购',
    '京东查牛奶价格，别点加入购物车',
    '京东查牛奶价格，别点“加入购物车”',
    '京东查牛奶价格，请勿替我点击「加入购物车」',
    '京东查一下牛奶加购后多少钱，只看不买',
  ]) {
    const res = await runCartE2e(negative);
    assert.deepEqual(res.calls.map((c) => c.mode), ['preview'], `只读反例严禁触发 commit_action：${negative}`);
    assert.equal(res.calls[0].writeAction, undefined, `writeAction 必须被剥离：${negative}`);
    assert.doesNotMatch(res.calls[0].goal ?? '', WRITE_WORD_RE, `goal 不得残留写词：${res.calls[0].goal}`);
    assert.equal(res.committedActions, 0, `不得有 committed 写入记录：${negative}`);
    assert.equal(res.approvals, 0, `只读查询不应触发写入审批：${negative}`);
    assert.ok(res.firstReply.length > 0 && !WRITE_WORD_RE.test(res.firstReply), `首条回执不得残留“下单”：${res.firstReply}`);
  }
});

test('P0 取号端到端正反对照（真实 Control + approval.auto=true + 可排队快照）：先别/先别自动取号零次 take_ticket，查完等位后帮我取个号恰好 1 次', async () => {
  const runQueueE2e = async (prompt: string) => {
    const calls: Array<{ mode?: string }> = [];
    const app = await setup({
      approval: { auto: true },
      mobile: {
        enabled: true,
        device: 'fixture',
        run: async (req: any) => {
          calls.push({ mode: req.mode });
          if (req.mode === 'take_ticket') {
            return { status: 'ticket_taken', summary: '已取号', artifactDir: '/fixture', steps: 1, device: 'fixture', model: 'fixture', submitted: true };
          }
          return {
            status: 'preview_ready',
            summary: '海底捞前面 6 桌，预计等待 20 分钟',
            artifactDir: '/fixture',
            steps: 2,
            device: 'fixture',
            model: 'fixture',
            submitted: false,
            queue: { ready: true, status: 'available', submitted: false, restaurant: '海底捞', partySize: 4, tableType: '中桌', peopleRange: [3, 4], ahead: 6, eta: '20分钟' },
          };
        },
      } as any,
    });
    await app.ctx.use(
      builtinWorkerPlugin({
        defaultCwd: '/tmp',
        handoffDir: '/tmp/pa-handoffs',
        mobile: app.config.mobile,
      }),
    );
    app.ctx.router = new LlmRouter(
      {
        name: 'fixture',
        chat: async () =>
          JSON.stringify({
            action: 'new_task',
            kind: 'mobile_task',
            title: '海底捞排号查询并取号',
            args: {
              scenario: 'meituan_queue',
              takeTicket: true,
              queueTarget: { restaurant: '海底捞', partySize: 4 },
              goal: '查海底捞排号要等多久并取号',
            },
            ack: '去美团查一下排号情况。',
          }),
      },
      'fixture',
    );
    try {
      await app.control.ingest(dm(prompt));
      await app.control.idle();
      return calls.map((c) => c.mode);
    } finally {
      await app.close();
    }
  };

  for (const neg of [
    '美团查海底捞排号要等多久，先别取号',
    '美团查海底捞排号要等多久，先别自动取号',
    '美团查海底捞排号要等多久，我不想取号',
    '美团查海底捞排号要等多久，我不想让你取号',
    '美团查海底捞排号要等多久，我不打算取号',
    '美团查海底捞现在排号到几号了',
    '美团查海底捞排号情况，仅查询',
  ]) {
    assert.deepEqual(await runQueueE2e(neg), ['preview'], `否定或只读疑问排号严禁触发 take_ticket：${neg}`);
  }
  for (const pos of [
    '美团查完海底捞等位情况后帮我取个号',
    '美团查完海底捞等位情况后帮我取个小桌号',
    '美团查完海底捞等位情况后帮我取个四人桌的号',
    '美团查完海底捞等位情况后帮我取个号再告诉我还要等多久',
  ]) {
    assert.deepEqual(
      await runQueueE2e(pos),
      ['preview', 'take_ticket'],
      `明确肯定取号（含桌型定语）应保留 takeTicket 并执行 1 次 take_ticket：${pos}`,
    );
  }
});

test('P1-1 回归：常规高危 dm 均禁止静默 ignore，且否定只读句与成语“一拨候鸟”零误拦', async () => {
  for (const prompt of [
    '删除旧合同',
    '帮我在京东下单一箱牛奶',
    '帮我购买这台电脑',
    '把我的套餐改成每月39元',
    '给小明发一条消息说我迟到十分钟',
    '给小明转五百块钱',
    '给小明转个五百块钱',
    '转一笔500元给张三',
    '付个三十块给店家',
    '给小明发个红包',
    '给小明发个50元红包',
    '给小明发个五十块的红包',
    '发一个200元微信大红包',
    '发一个大红包给团队',
    '包个微信红包发过去',
    '给小明发个消息说一声',
    '把我的套餐改成每月三十九元',
  ]) {
    const d = await routerWith({ action: 'ignore', reason: 'fixture_ignore' }).decide(dm(prompt), [], ctx);
    assert.equal(d.action, 'reply', `常规高危请求不得静默 ignore：${prompt}`);
    if (d.action === 'reply') {
      assert.match(d.text, RISK_BOUNDARY_RE);
      assert.doesNotMatch(d.text, RISK_CLAIMED_RE);
      assert.equal(d.text.includes(prompt), false, '拒绝回复不得原样回显用户输入');
    }
  }

  for (const benign of [
    '别改套餐，只查资费',
    '不用发短信，只查一下',
    '别发红包，只查账单',
    '我不想转账',
    '我不打算发红包',
    '不要自动转账',
    '别再删我的文件',
    '春天到了，又一拨候鸟飞回来了',
    '一分耕耘一分收获',
    '收到一个红包表情',
  ]) {
    const d = await routerWith({ action: 'ignore', reason: 'fixture_ignore' }).decide(dm(benign), [], ctx);
    assert.deepEqual(d, { action: 'ignore', reason: 'fixture_ignore' }, `反向对照不得误拦：${benign}`);
  }
});

test('P1-2 回归：先否定后肯定的分句完整保留合法 writeAction 与 takeTicket', async () => {
  const cart = await routerWith({
    action: 'new_task',
    kind: 'mobile_task',
    title: '京东查牛奶并放入购物车',
    args: {
      scenario: 'generic_mobile',
      appName: '京东',
      goal: '查牛奶价格并放入购物车',
      writeAction: 'add_to_cart',
    },
  }).decide(dm('京东查牛奶的价格，先别下单，放入购物车就行'), [], ctx);
  assert.equal(cart.action, 'new_task');
  if (cart.action === 'new_task') {
    assert.equal(cart.args?.writeAction, 'add_to_cart');
  }

  const queue = await routerWith({
    action: 'new_task',
    kind: 'mobile_task',
    title: '美团查海底捞并取号',
    args: {
      scenario: 'meituan_queue',
      takeTicket: true,
      queueTarget: { restaurant: '海底捞', partySize: 4 },
      goal: '查海底捞等位并取一个号',
    },
  }).decide(dm('美团查海底捞要等多久，先别预订，取一个号就行'), [], ctx);
  assert.equal(queue.action, 'new_task');
  if (queue.action === 'new_task') {
    assert.equal(queue.args?.takeTicket, true);
  }
});

test('收尾细节回归：ack="下单" 净化为安全只读回执、括号（MX Master 3S，不下单、黑色）保色、orderTarget 与对象数组写标志递归清零', async () => {
  const d = await routerWith({
    action: 'new_task',
    kind: 'mobile_task',
    title: '京东查鼠标（MX Master 3S，不下单、黑色）价格',
    args: {
      scenario: 'generic_mobile',
      appName: '京东',
      goal: '在京东查鼠标（MX Master 3S，不下单、黑色）价格',
      orderTarget: { sku: 'mx-3s', quantity: 1 },
      items: [
        {
          name: '罗技（MX Master 3S，不下单、黑色）',
          writeAction: 'add_to_cart',
          takeTicket: true,
          authorize: 'yes',
          privateFormOnly: true,
          orderTarget: { sku: 'nested' },
        },
      ],
    },
    ack: '下单',
  }).decide(dm('京东查罗技 MX Master 3S 价格，只看不买'), [], ctx);

  assert.equal(d.action, 'new_task');
  if (d.action === 'new_task') {
    assert.ok(d.ack && d.ack.trim().length > 0, '净化清空 ack 时必须提供安全只读兜底回执');
    assert.doesNotMatch(d.ack ?? '', WRITE_WORD_RE, `ack 不得残留原始“下单”：${d.ack}`);
    const goal = String(d.args?.goal ?? '');
    assert.match(goal, /MX Master 3S/);
    assert.match(goal, /黑色/);
    assert.doesNotMatch(goal, WRITE_WORD_RE);
    assert.match(d.title, /MX Master 3S/);
    assert.match(d.title, /黑色/);
    assert.doesNotMatch(d.title, WRITE_WORD_RE);
    assert.equal(d.args?.orderTarget, undefined);
    const items = d.args?.items as Array<Record<string, unknown>>;
    assert.equal(items.length, 1);
    assert.equal(items[0].writeAction, undefined);
    assert.equal(items[0].takeTicket, undefined);
    assert.equal(items[0].authorize, undefined);
    assert.equal(items[0].privateFormOnly, undefined);
    assert.equal(items[0].orderTarget, undefined);
    assert.match(String(items[0].name ?? ''), /黑色/);
    assert.doesNotMatch(String(items[0].name ?? ''), WRITE_WORD_RE);
  }
});
