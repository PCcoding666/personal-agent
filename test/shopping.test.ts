// 买日用品、问价格：直接在手机上的美团超市查价，不走网页检索（Issue #40）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, dm } from './helpers.ts';
import { builtinWorkerPlugin } from '../src/plugins/workers/builtin.ts';
import { KeywordRouter } from '../src/router/router.ts';
import { shoppingTarget } from '../src/router/shopping.ts';

test('明确的买日用品、问价格说法识别出商品和数量', () => {
  assert.deepEqual(shoppingTarget('可以帮我买5条一次性内裤吗?'), { productQuery: '一次性内裤', quantity: '5条' });
  assert.deepEqual(shoppingTarget('洗衣液多少钱'), { productQuery: '洗衣液' });
  assert.deepEqual(shoppingTarget('看看美团超市有没有纸巾'), { productQuery: '纸巾' });
  assert.deepEqual(shoppingTarget('帮我囤两箱牛奶'), { productQuery: '牛奶', quantity: '两箱' });
  for (const text of ['帮我买一张去上海的高铁票', '帮我订明晚海底捞', '在淘宝买一箱矿泉水', '帮我买一杯瑞幸', '为什么刚才买纸巾失败了', '买什么好', '帮我买单', '帮我给粤菜馆打电话问今晚有没有位子', '你有没有空', '打车去机场多少钱', '这个月电费多少钱']) {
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
