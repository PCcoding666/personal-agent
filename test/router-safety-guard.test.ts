import assert from 'node:assert/strict';
import test from 'node:test';
import { LlmRouter, ROUTER_SYSTEM_PROMPT } from '../src/router/router.ts';
import { dm } from './helpers.ts';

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
