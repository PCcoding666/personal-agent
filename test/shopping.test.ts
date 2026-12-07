// 买日用品、问价格：直接在手机上的美团超市查价，不走网页检索（Issue #40）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, dm } from './helpers.ts';
import { builtinWorkerPlugin } from '../src/plugins/workers/builtin.ts';
import { KeywordRouter, LlmRouter } from '../src/router/router.ts';
import { shoppingTarget } from '../src/router/shopping.ts';

test('明确的买日用品、问价格说法识别出商品和数量', () => {
  assert.deepEqual(shoppingTarget('可以帮我买5条一次性内裤吗?'), { productQuery: '一次性内裤', quantity: '5条' });
  assert.deepEqual(shoppingTarget('美团超市洗衣液多少钱'), { productQuery: '洗衣液' });
  assert.deepEqual(shoppingTarget('帮我去小象超市看看鸡蛋多少钱'), { productQuery: '鸡蛋' });
  assert.deepEqual(shoppingTarget('帮我买个蛋糕'), { productQuery: '蛋糕' });
  assert.deepEqual(shoppingTarget('帮我买一次性内裤5条'), { productQuery: '一次性内裤', quantity: '5条' });
  assert.deepEqual(shoppingTarget('帮我买 5 条 一次性 内裤'), { productQuery: '一次性内裤', quantity: '5条' });
  assert.deepEqual(shoppingTarget('帮我买三十块钱的水果'), { productQuery: '水果' });
  assert.deepEqual(shoppingTarget('帮我买一下纸巾'), { productQuery: '纸巾' });
  assert.deepEqual(shoppingTarget('看看美团超市有没有纸巾'), { productQuery: '纸巾' });
  assert.deepEqual(shoppingTarget('帮我囤两箱牛奶'), { productQuery: '牛奶', quantity: '两箱' });
  for (const text of ['帮我买一张去上海的高铁票', '帮我订明晚海底捞', '在淘宝买一箱矿泉水', '帮我买一杯瑞幸', '为什么刚才买纸巾失败了', '买什么好', '帮我买单', '帮我给粤菜馆打电话问今晚有没有位子', '你有没有空', '打车去机场多少钱', '这个月电费多少钱',
    // 没点名超市的问价留给模型（可能是公开检索）；提醒、否定、已经发生的事、咨询、点名其他平台、票务、礼物都不接。
    '洗衣液多少钱', '比特币多少钱', '茅台多少钱', '提醒我明天买牛奶', '记一下要买洗衣液', '不用买纸巾了', '我已经买了纸巾', '买了纸巾吗', '购买记录',
    '你觉得买华为还是小米好', '让 claude 调研一下买纸巾的方案', '帮我买两张周杰伦演唱会的票', '帮我买电影票', '帮我在盒马买牛奶', '在叮咚买菜买鸡蛋',
    '帮我买束花送女朋友', '给妈妈买生日礼物', '帮我买台服务器', '这件衣服多少钱', '海底捞人均多少钱', '附近超市有没有开门']) {
    assert.equal(shoppingTarget(text), undefined, text);
  }
});

test('「帮我买5条一次性内裤」开美团超市只读查价，结果写明没有加购或下单', async () => {
  const decision: any = await new KeywordRouter().decide(dm('可以帮我买5条一次性内裤吗?'), [], { search: () => [], recentSessions: () => [], runners: () => [] });
  assert.equal(decision.kind, 'mobile_task');
  assert.equal(decision.args.scenario, 'meituan_shopping');

  const calls: any[] = [];
  const app = await setup({ approval: { auto: true } }, [builtinWorkerPlugin({
    defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs',
    mobile: { enabled: true, device: 'redmi-test', python: 'unused', model: 'test-model', apiBase: 'https://example.invalid/v1', apiKeyEnv: 'TEST_KEY', maxSteps: 20, timeoutSec: 120, artifactsDir: '/tmp/pa-mobile',
      run: async (req: any) => { calls.push(req); return { status: 'preview_ready', summary: '1. 一次性内裤 5条装 ¥19.9（小象超市，30分钟送达）\n凑够5条约 ¥19.9。\n只查看了价格，没有加购或下单。', artifactDir: '/tmp/pa-mobile/run-1', steps: 9, device: 'redmi-test', model: 'test-model', submitted: false, scenario: 'meituan_shopping' }; },
    },
  } as any)]);
  try {
    app.ctx.router = new KeywordRouter();
    await app.control.ingest(dm('可以帮我买5条一次性内裤吗?'));
    await app.control.idle();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].scenario, 'meituan_shopping');
    assert.equal(calls[0].mode, 'preview');
    assert.equal(calls[0].productQuery, '一次性内裤');
    assert.equal(calls[0].quantity, '5条');
    assert.match(app.last()!.text, /美团超市的价格[\s\S]*¥19\.9[\s\S]*没有加购或下单/);
  } finally { await app.close(); }
});

test('缺商品名的美团超市任务不启动手机', async () => {
  const calls: any[] = [];
  const app = await setup({ approval: { auto: true } }, [builtinWorkerPlugin({
    defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs',
    mobile: { enabled: true, device: 'redmi-test', python: 'unused', model: 'test-model', apiBase: 'https://example.invalid/v1', apiKeyEnv: 'TEST_KEY', maxSteps: 20, timeoutSec: 120, artifactsDir: '/tmp/pa-mobile',
      run: async (req: any) => { calls.push(req); throw new Error('should not run'); } },
  } as any)]);
  try {
    app.ctx.router = { decide: async () => ({ action: 'new_task', kind: 'mobile_task', title: '美团超市', args: { goal: '看看超市', scenario: 'meituan_shopping', productQuery: ' ' } }) } as any;
    await app.control.ingest(dm('看看超市'));
    await app.control.idle();
    assert.equal(calls.length, 0);
    assert.match(app.last()!.text, /缺少要查的商品名称/);
  } finally { await app.close(); }
});

test('有任务在等用户回答时，「买两包纸巾」交给模型接到那个任务上', async () => {
  let asked = 0;
  const model = { chat: async () => { asked++; return JSON.stringify({ action: 'reply', text: 'fixture' }); } } as any;
  const router = new LlmRouter(model, 'fixture');
  const ctx = { search: () => [], recentSessions: () => [], runners: () => [] } as any;
  const waiting = { id: 'task_w', state: 'waiting_user', kind: 'mobile_task', title: '美团超市：纸巾', createdAt: new Date().toISOString() } as any;
  const decision: any = await router.decide(dm('买两包纸巾'), [waiting], ctx);
  assert.equal(asked, 1);
  assert.equal(decision.action, 'reply');
  const fresh: any = await router.decide(dm('买两包纸巾'), [], ctx);
  assert.equal(asked, 1);
  assert.equal(fresh.args.scenario, 'meituan_shopping');
});
