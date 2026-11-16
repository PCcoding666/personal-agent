import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, dm } from './helpers.ts';
import { builtinWorkerPlugin } from '../src/plugins/workers/builtin.ts';
import { KeywordRouter, parseDecision } from '../src/router/router.ts';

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
    assert.match(app.last()!.text, /run-1/);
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
