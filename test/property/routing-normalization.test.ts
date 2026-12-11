// 属性测试 f：附近餐厅路由归一化（#60 / #61）。
// 锚点：test/nearby-restaurants.test.ts、test/follow-ups.test.ts。
// 契约：带地标/预算等复杂筛选的 nearby_restaurants 误派，归一化后一律 generic_mobile 且 goal 非空；
//   简单当前定位查询保留 nearby_restaurants 且 goal 非空；orchestrate 子步与 follow-up 重试同样归一化、补齐 goal。
// 文本采用锚点风格：地标以「饭店/酒店/宾馆」结尾（不被 nearbyDecision 的地标后缀拦截），从而走到模型归一化分支。
import assert from 'node:assert/strict';
import { LlmRouter } from '../../src/router/router.ts';
import { isComplexNearbyRequest, nearbyDecision } from '../../src/mobile/nearby.ts';
import { followUpDecision } from '../../src/control/follow-ups.ts';
import type { ModelProvider, RouterContext } from '../../src/core/plugin.ts';
import { dm } from '../helpers.ts';
import { prop, record, pickOf, int, map, chain, type Gen } from './kit.ts';

const ctx: RouterContext = { search: () => [], recentSessions: () => [], runners: () => [] };
const stubRouter = (decision: unknown): LlmRouter => {
  const model: ModelProvider = { name: 'stub', chat: async () => JSON.stringify(decision) };
  return new LlmRouter(model, 'stub');
};

const LANDMARKS = ['杭州黄龙饭店', '上海和平饭店', '广州白天鹅宾馆', '深圳湾大酒店', '北京饭店'];
const CUISINES = ['火锅', '粤菜', '日料', '烧烤', '川菜'];
const SCENES = ['朋友聚餐', '家庭聚餐', '商务宴请', '情侣约会'];

interface ComplexCase { text: string; nearbyQuery: string; goalPresent: boolean; named: boolean }
const genComplex: Gen<ComplexCase> = chain(
  record({ landmark: pickOf(LANDMARKS), cuisine: pickOf(CUISINES), scene: pickOf(SCENES), budget: pickOf([100, 150, 200, 300]), goalPresent: map(int(0, 1), (n) => n === 1), named: map(int(0, 1), (n) => n === 1) }),
  ({ landmark, cuisine, scene, budget, goalPresent, named }) => {
    const app = named ? '美团帮我搜一下。' : '';
    const text = `${landmark}附近美食，${app}适合${scene}的，预算人均${budget}以内`;
    const nearbyQuery = `${landmark} ${cuisine} 人均${budget}以内`;
    return () => ({ text, nearbyQuery, goalPresent, named });
  },
);

prop('复杂附近查询：模型误派 nearby_restaurants 归一化为 generic_mobile 且 goal 非空', 8001, 200, genComplex, async ({ text, nearbyQuery, goalPresent, named }) => {
  assert.ok(isComplexNearbyRequest(nearbyQuery, text), '前置：该查询应被判为复杂');
  assert.equal(nearbyDecision(text), undefined, '前置：文本不应被 nearbyDecision 快捷拦截');
  const decision = {
    action: 'new_task', kind: 'mobile_task', title: `${landmarkTitle(nearbyQuery)}`,
    args: { scenario: 'nearby_restaurants', nearbyQuery, ...(goalPresent ? { goal: text } : {}) },
  };
  const r = await stubRouter(decision).decide(dm(text), [], ctx);
  assert.equal(r.action, 'new_task', `复杂查询应归一化为 new_task，实际 ${JSON.stringify(r)}`);
  if (r.action !== 'new_task') return;
  assert.equal(r.args?.scenario, 'generic_mobile', '复杂查询必须归一化为 generic_mobile');
  assert.ok(String(r.args?.goal ?? '').trim().length > 0, '归一化后 goal 必须非空');
  assert.ok(String(r.args?.appName ?? '').trim().length > 0, '归一化后 appName 必须非空');
  assert.equal(r.args?.nearbyQuery, undefined, '归一化后应删除 nearbyQuery');
  if (!goalPresent) assert.equal(r.args?.goal, text, '缺失 goal 时应回填用户原文');
  if (!named) assert.equal(r.args?.privateViewOnly, true, '未点名 App 时应只做浏览查询');
});

function landmarkTitle(q: string): string { return `美团搜索${q}`; }

prop('简单当前定位查询：保留 nearby_restaurants 且 goal 非空', 8002, 100, pickOf(CUISINES), async (cuisine) => {
  const text = `附近有哪些${cuisine}店，帮忙搜一下`;
  const decision = { action: 'new_task', kind: 'mobile_task', title: '找附近餐厅', args: { scenario: 'nearby_restaurants', nearbyQuery: cuisine } };
  const r = await stubRouter(decision).decide(dm(text), [], ctx);
  assert.equal(r.action, 'new_task');
  if (r.action !== 'new_task') return;
  assert.equal(r.args?.scenario, 'nearby_restaurants', '简单查询保留 nearby_restaurants');
  assert.ok(String(r.args?.goal ?? '').trim().length > 0, 'goal 必须非空（#60）');
  assert.equal(r.args?.goal, text, 'goal 应为用户原文');
});

prop('orchestrate 子步：复杂 nearby_restaurants 子步归一化为 generic_mobile 且 goal 非空', 8003, 150, genComplex, async ({ text, nearbyQuery }) => {
  const orchText = `先查${nearbyQuery.split(' ')[0]}附近美食攻略，再上美团搜${text.split('，').pop()}`;
  const decision = {
    action: 'new_task', kind: 'orchestrate', title: '查附近聚餐',
    args: { goal: orchText, steps: [{ title: '美团搜附近', tool: 'mobile_task', args: { scenario: 'nearby_restaurants', nearbyQuery } }] },
  };
  const r = await stubRouter(decision).decide(dm(orchText), [], ctx);
  assert.equal(r.action, 'new_task', `orchestrate 应保留，实际 ${JSON.stringify(r)}`);
  if (r.action !== 'new_task') return;
  assert.equal(r.kind, 'orchestrate');
  const step = (r.args?.steps as any[])?.[0];
  assert.equal(step.args.scenario, 'generic_mobile', '复杂子步必须归一化');
  assert.ok(String(step.args.goal ?? '').trim().length > 0, '子步 goal 必须非空');
  assert.equal(step.args.nearbyQuery, undefined);
});

prop('orchestrate 简单子步缺失 goal：补齐为非空', 8004, 100, pickOf(CUISINES), async (cuisine) => {
  const text = `先看看附近有什么${cuisine}，再决定去哪吃`;
  const decision = {
    action: 'new_task', kind: 'orchestrate', title: '查附近餐厅',
    args: { goal: text, steps: [{ title: '搜附近', tool: 'mobile_task', args: { scenario: 'nearby_restaurants', nearbyQuery: cuisine } }] },
  };
  const r = await stubRouter(decision).decide(dm(text), [], ctx);
  assert.equal(r.action, 'new_task');
  if (r.action !== 'new_task') return;
  const step = (r.args?.steps as any[])?.[0];
  assert.ok(String(step.args.goal ?? '').trim().length > 0, '简单子步缺失 goal 也应补齐非空');
});

const genFollowUp: Gen<{ nearbyQuery: string; instruction: string }> = chain(
  record({ landmark: pickOf(LANDMARKS), cuisine: pickOf(CUISINES), budget: pickOf([100, 200, 300]) }),
  ({ landmark, cuisine, budget }) => () => ({
    nearbyQuery: `${landmark} ${cuisine} 人均${budget}以内`,
    instruction: `用美团查${landmark}附近适合朋友聚餐的${cuisine}，预算人均${budget}以内`,
  }),
);

prop('follow-up 重试：遗留复杂 nearby_restaurants 归一化为 generic_mobile 且 goal 非空', 8005, 150, genFollowUp, async ({ nearbyQuery, instruction }) => {
  const task = { kind: 'mobile_task', state: 'failed', title: `美团搜索${nearbyQuery}`, args: { scenario: 'nearby_restaurants', nearbyQuery } };
  const d = followUpDecision('retry', task, instruction);
  assert.equal(d.action, 'new_task');
  if (d.action !== 'new_task') return;
  assert.equal(d.args?.scenario, 'generic_mobile');
  assert.ok(String(d.args?.goal ?? '').trim().length > 0, '重试 goal 必须非空');
  assert.equal(d.args?.nearbyQuery, undefined);
});
