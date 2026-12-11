// 属性测试 e：事件去重与幂等（公共去重契约：同 source+externalId ⇒ 同结果）。
// 锚点：test/request-id.test.ts。
// 注意：另一分支正在修 insertEvent 的 requestId 碰撞缺陷；本测试只验证公共去重契约，
//   不构造「不同事件共享 requestId」的碰撞场景，也不钉死碰撞行为。所有事件省略 requestId（自动唯一）。
import assert from 'node:assert/strict';
import { Store } from '../../src/control/store.ts';
import { setup } from '../helpers.ts';
import type { InboundEvent } from '../../src/core/types.ts';
import type { Plugin, RouterProvider, WorkerRuntime } from '../../src/core/plugin.ts';
import { prop, array, record, pickOf, int, type Gen } from './kit.ts';

interface Ev { source: string; externalId: string; text: string }
const genStream: Gen<Ev[]> = array(record({
  source: pickOf(['cli', 'codex']),
  externalId: pickOf(['e0', 'e1', 'e2', 'e3', 'e4']),
  text: pickOf(['请直接回答这个问题', '另一条指示', '随便说点什么']),
}), 10, 30);

function inbound(ev: Ev): InboundEvent {
  return { source: ev.source, externalId: ev.externalId, ownerId: 'me', kind: 'dm', senderId: 'me', text: ev.text };
}

prop('Store.insertEvent：重放/乱序外部 ID 恰好入库一次', 7001, 200, genStream, (stream) => {
  const store = new Store(':memory:', () => new Date('2026-11-01T01:00:00Z'));
  try {
    const firstSeen = new Map<string, number>();
    for (const ev of stream) {
      const key = `${ev.source}|${ev.externalId}`;
      const inserted = store.insertEvent(inbound(ev));
      if (!firstSeen.has(key)) {
        assert.ok(inserted, `首次插入必须成功：${key}`);
        firstSeen.set(key, inserted!.id);
      } else {
        assert.equal(inserted, null, `重放必须被去重：${key}`);
      }
    }
    for (const [key, id] of firstSeen) {
      const [source, externalId] = key.split('|');
      assert.equal(store.getEventByExternalId(source, externalId)?.id, id, '按外部 ID 必须取回首次入库的事件');
    }
    const count = (store.db.prepare('SELECT COUNT(*) n FROM events').get() as { n: number }).n;
    assert.equal(count, firstSeen.size, '事件总数必须等于不同 (source,externalId) 数');
  } finally {
    store.close();
  }
});

const countingRouter = (calls: { n: number }): Plugin => ({
  name: 'counting-router',
  apply(ctx) {
    const router: RouterProvider = {
      async decide() { calls.n++; return { action: 'reply', text: '这是直接回复' }; },
    };
    ctx.router = router;
  },
});

prop('ControlService.ingest：重放返回 duplicate 且原 requestId，路由恰好一次', 7002, 200, genStream, async (stream) => {
  const calls = { n: 0 };
  const app = await setup({}, [countingRouter(calls)]);
  try {
    const firstReq = new Map<string, string>();
    let routed = 0;
    for (const ev of stream) {
      const key = `${ev.source}|${ev.externalId}`;
      const result = await app.control.ingest(inbound(ev));
      if (!firstReq.has(key)) {
        assert.notEqual(result.outcome, 'duplicate', `首次 ingest 不应是 duplicate：${key}`);
        assert.ok(result.requestId, '首次 ingest 必须带 requestId');
        firstReq.set(key, result.requestId!);
        routed++;
      } else {
        assert.deepEqual(result, { outcome: 'duplicate', requestId: firstReq.get(key) }, `重放必须返回原 requestId：${key}`);
      }
    }
    await app.control.idle();
    assert.equal(calls.n, firstReq.size, '路由调用次数必须等于不同事件数（恰好一次处理）');
    assert.equal(routed, firstReq.size);
    // 每条不同事件至多一条直接回复。
    assert.equal(app.channel.sent.length, firstReq.size, '回复消息数必须等于不同事件数');
  } finally {
    await app.close();
  }
});

const countingWorker = (runs: { n: number }): Plugin => ({
  name: 'counting-worker',
  apply(ctx) {
    const worker: WorkerRuntime = { name: 'builtin', async run() { runs.n++; return { status: 'done', summary: '完成' }; } };
    ctx.workers.set('builtin', worker);
  },
});

prop('命令按 cmdId 去重：answer 重放不重复执行，approval 重放报错且不二次执行', 7003, 150,
  record({ answerReplays: int(1, 4), approvalReplays: int(1, 4) }),
  async ({ answerReplays, approvalReplays }) => {
    const runs = { n: 0 };
    const app = await setup({ approval: { auto: false } }, [countingWorker(runs)]);
    try {
      // answer 幂等：同一 cmdId 重放只执行一次。
      const task = app.store.createTask('me', '通用任务', 'generic', 'dm');
      app.store.updateTask(task.id, { state: 'waiting_user', waitingFor: 'question' }, true);
      const cmdId = 'cmd-answer-1';
      const first = await app.control.command('me', { type: 'answer', taskId: task.id, text: '补充', cmdId });
      assert.notEqual(first.outcome, 'duplicate');
      await app.control.idle();
      assert.equal(runs.n, 1, '首次 answer 应执行一次');
      for (let i = 0; i < answerReplays; i++) {
        const dup = await app.control.command('me', { type: 'answer', taskId: task.id, text: '补充', cmdId });
        assert.equal(dup.outcome, 'duplicate', 'answer 重放必须 duplicate');
      }
      await app.control.idle();
      assert.equal(runs.n, 1, 'answer 重放不得再次执行 worker');

      // approval 幂等：同一 cmdId 重放报错（审批已处理），不二次执行。
      const task2 = app.store.createTask('me', '需审批任务', 'generic', 'dm');
      const approvalId = app.store.createApproval(task2.id, 'me', '审批', { x: 1 }, 30 * 60_000);
      const runsBefore = runs.n;
      const ok = await app.control.command('me', { type: 'approval', approvalId, approve: true, cmdId: 'cmd-appr-1' });
      assert.notEqual(ok.outcome, 'error');
      await app.control.idle();
      assert.equal(app.store.getApproval(approvalId)?.state, 'approved');
      for (let i = 0; i < approvalReplays; i++) {
        const again = await app.control.command('me', { type: 'approval', approvalId, approve: true, cmdId: 'cmd-appr-1' });
        assert.equal(again.outcome, 'error', 'approval 重放必须报错（已处理）');
      }
      await app.control.idle();
      assert.equal(runs.n, runsBefore + 1, 'approval 重放不得二次执行 worker');
    } finally {
      await app.close();
    }
  });
