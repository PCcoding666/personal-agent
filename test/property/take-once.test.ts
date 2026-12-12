// 属性测试 i：取号单次（765d101 / 8186f0f，#45 收紧）。美团排队取号只取一次、结果不明不自动重试。
// 锚点：test/mobile.test.ts「取号请求先只读核对，然后直接取号」「只问排多久时绝不进入取号」、
//       test/follow-ups.test.ts「手机：取号不重试」。
// 契约：
//   1. takeTicket=true 的失败/未完成任务没有任何跟进路径（重试/换路都不允许再次取号），与环境/权限/次数无关。
//   2. 只读手机任务的 retry 决策原样保留参数（queueTarget 逐条对应），缺 goal 才补，绝不悄悄加上 takeTicket。
//   3. 明确要取号的文本：路由为 meituan_queue + takeTicket，门店/人数逐条对应，ack 承诺「只取一次」。
//   4. 只问排队/明确拒绝取号的文本：绝不带 takeTicket。
// 全部为纯规则夹具（followUpOptions/followUpDecision/KeywordRouter），不起服务、不碰设备。
import assert from 'node:assert/strict';
import { followUpOptions, followUpDecision, FOLLOW_UP_LIMIT, type FollowUpEnv, type FollowUpTask } from '../../src/control/follow-ups.ts';
import { KeywordRouter } from '../../src/router/router.ts';
import { dm } from '../helpers.ts';
import { prop, array, chain, int, map, pickOf, record, type Gen } from './kit.ts';

const ctx = { search: () => [], recentSessions: () => [], runners: () => [] };
const router = new KeywordRouter();
const bool = pickOf([true, false]);
const token = (n: number) => n.toString(36);
/** 唯一门店名：不含逗号/句号/换行，不以地标后缀结尾，避免被其它分支拦截。 */
const shopName = (n: number) => `测试餐厅-${token(n)}店`;

const genEnv: Gen<FollowUpEnv> = record({
  computer: bool, mobile: bool, harness: bool,
  followedUp: bool, depth: int(0, FOLLOW_UP_LIMIT + 2),
  guest: chain(array(pickOf(['com.sankuai.meituan', 'com.MobileTicket', 'com.dianping.v1', 'com.taobao.taobao']), 0, 4),
    (apps) => (rng) => (rng.bool(0.5) ? undefined : { task: rng.bool(0.8), apps })),
});

// ---------- 1. takeTicket 没有任何跟进路径 ----------
prop('取号单次：takeTicket 任务在任何环境/权限/次数下都没有跟进路径', 7211, 200,
  record({
    env: genEnv,
    scenario: pickOf(['meituan_queue', 'generic_mobile', 'nearby_restaurants', 'meituan_booking']),
    state: pickOf(['failed', 'incomplete']),
    shop: int(0, 1_000_000_000),
    party: int(1, 20),
  }),
  ({ env, scenario, state, shop, party }) => {
    const restaurant = shopName(shop);
    const instruction = `美团帮我在${restaurant}取号，${party}个人`;
    const task: FollowUpTask = {
      kind: 'mobile_task', state, title: `取号：${restaurant}`,
      args: { scenario, takeTicket: true, goal: instruction, queueTarget: { restaurant, partySize: party } },
    };
    assert.deepEqual(followUpOptions(task, instruction, env), [], '取号任务不得给出任何重试/换路选项');
    // 对照：同一任务去掉 takeTicket 后，在允许的环境下必须有路径（证明 [] 来自取号守卫而非环境）。
    if (!env.followedUp && env.depth < FOLLOW_UP_LIMIT && (!env.guest || env.guest.task) && env.mobile) {
      const readOnly = { ...task, args: { ...task.args, takeTicket: undefined } };
      assert.ok(followUpOptions(readOnly, instruction, env).length > 0, '去掉 takeTicket 后应有跟进路径');
    }
  },
);

// ---------- 2. 只读 retry 决策不夹带 takeTicket ----------
prop('取号单次：只读任务 retry 原样保留参数、缺 goal 才补、绝不加上 takeTicket', 7212, 200,
  record({
    scenario: pickOf(['meituan_queue', 'meituan_booking', 'dianping_booking', 'generic_mobile']),
    shop: int(0, 1_000_000_000),
    party: int(1, 20),
    goalKind: pickOf(['empty', 'blank', 'present']),
    goalToken: int(0, 1_000_000_000),
    instrToken: int(0, 1_000_000_000),
  }),
  ({ scenario, shop, party, goalKind, goalToken, instrToken }) => {
    const restaurant = shopName(shop);
    const instruction = `看看${shopName(instrToken)}现在排多久`;
    const goal = goalKind === 'present' ? `先前目标-${token(goalToken)}` : goalKind === 'empty' ? '' : '   ';
    const args: Record<string, unknown> = { scenario, goal, queueTarget: { restaurant, partySize: party } };
    const task: FollowUpTask = { kind: 'mobile_task', state: 'failed', title: `等位：${restaurant}`, args };
    const d = followUpDecision('retry', task, instruction);
    assert.equal(d.action, 'new_task');
    if (d.action !== 'new_task') return;
    assert.equal(d.kind, 'mobile_task');
    assert.equal(d.title, task.title);
    assert.deepEqual(d.args, { ...args, goal: goalKind === 'present' ? goal : instruction }, '参数原样保留，仅缺 goal 时补');
    assert.equal((d.args as Record<string, unknown>).takeTicket, undefined, 'retry 不得夹带 takeTicket');
    assert.deepEqual((d.args as any).queueTarget, { restaurant, partySize: party }, '门店/人数逐条对应');
    // 换路决策同样不得产生取号任务。
    for (const path of ['lookup', 'computer', 'harness'] as const) {
      const alt = followUpDecision(path, task, instruction);
      if (alt.action !== 'new_task') continue;
      assert.notEqual(alt.kind, 'mobile_task', `${path} 换路不得回到手机取号`);
      assert.equal((alt.args as Record<string, unknown>)?.takeTicket, undefined);
    }
  },
);

// ---------- 3. 明确取号：路由带 takeTicket 且承诺只取一次 ----------
prop('取号单次：明确取号文本路由为 meituan_queue+takeTicket，门店/人数/ack 逐条对应', 7213, 200,
  record({
    shop: int(0, 1_000_000_000),
    party: int(1, 20),
    verb: pickOf(['取个号', '取号', '拿个号', '拿号', '排个号', '排号']),
  }),
  async ({ shop, party, verb }) => {
    const restaurant = shopName(shop);
    const text = `美团帮我${verb}，门店：${restaurant}，${party}个人`;
    const d = await router.decide(dm(text), [], ctx);
    assert.equal(d.action, 'new_task');
    if (d.action !== 'new_task') return;
    assert.equal(d.kind, 'mobile_task');
    assert.equal((d.args as any).scenario, 'meituan_queue');
    assert.equal((d.args as any).takeTicket, true, '明确取号必须带 takeTicket');
    assert.deepEqual((d.args as any).queueTarget, { restaurant, partySize: party }, '门店与人数必须逐条对应');
    assert.equal((d.args as any).goal, text, 'goal 必须是完整原话');
    assert.equal(d.title, `取号：${restaurant}`);
    assert.match(d.ack ?? '', /只取一次/, 'ack 必须承诺只取一次');
    assert.match(d.ack ?? '', /不会取消/);
  },
);

// ---------- 4. 只问排队 / 明确拒绝：绝不取号 ----------
prop('取号单次：只问排多久或明确拒绝取号时绝不带 takeTicket', 7214, 200,
  record({
    shop: int(0, 1_000_000_000),
    mode: pickOf(['wait', 'negate']),
    tail: pickOf(['排多久', '等多久', '现在等位多少', '看看等位情况']),
    neg: pickOf(['不要取号', '别取号', '不用取号', '只读查询，未取号']),
  }),
  async ({ shop, mode, tail, neg }) => {
    const restaurant = shopName(shop);
    const text = mode === 'wait'
      ? `美团查排队，门店：${restaurant}，${tail}`
      : `美团查排队，门店：${restaurant}，${neg}`;
    const d = await router.decide(dm(text), [], ctx);
    assert.equal(d.action, 'new_task');
    if (d.action !== 'new_task') return;
    assert.equal((d.args as any).scenario, 'meituan_queue');
    assert.equal((d.args as any).takeTicket, undefined, '只问排队/拒绝取号不得带 takeTicket');
    assert.deepEqual((d.args as any).queueTarget, { restaurant, partySize: 4 }, '默认 4 人，门店逐条对应');
    assert.equal((d.args as any).goal, text);
    if (mode === 'wait') assert.equal(d.ack, '我去美团查这家店现在的排队情况。');
    assert.ok(!(d.title ?? '').startsWith('取号'), '标题不得是取号');
  },
);
