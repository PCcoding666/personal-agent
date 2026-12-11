// 属性测试 h：访客隔离基础（#24）。
// 锚点：test/access.test.ts（复用其 setup + createInvite + lab_sessions.principal 模式），保持轻量（服务层，不起 web）。
// 契约：2 访客 + owner 的事件/任务交错下，来源↔访客↔任务映射不串；访客 routerContext 看不到 owner 上下文/跟踪事项/会话；
//   访客 worker 工具带 guestTask/guestApps 且上下文为空；跨访客 append 被拒；访客任务不订阅 owner 话题。
import assert from 'node:assert/strict';
import { setup } from '../helpers.ts';
import type { Plugin, RouterProvider, WorkerRuntime, RouterContext } from '../../src/core/plugin.ts';
import type { StoredEvent, RouterDecision } from '../../src/core/types.ts';
import type { IngestResult } from '../../src/control/service.ts';
import { prop, array, record, pickOf, map, int, type Gen } from './kit.ts';

type Who = 'A' | 'B' | 'owner';
const sid = (who: Who) => `sess-${who.toLowerCase()}`;
const source = (who: Who) => `lab:${sid(who)}`;
const tid = (r: IngestResult): string | undefined => ('taskId' in r ? r.taskId : undefined);

interface Seen { taskId: string; guestTask?: boolean; guestApps?: string[]; searchHits: number }
function harnessPlugin(router: { mode: 'new' | 'append'; target?: string }, seen: Seen[]): Plugin {
  return {
    name: 'iso-harness',
    apply(ctx) {
      const r: RouterProvider = {
        async decide(event): Promise<RouterDecision> {
          if (router.mode === 'append' && router.target) return { action: 'append', taskId: router.target };
          return { action: 'new_task', kind: 'mobile_task', title: event.text.slice(0, 20), args: { scenario: 'generic_mobile', appName: '美团', goal: event.text } };
        },
      };
      ctx.router = r;
      const w: WorkerRuntime = {
        name: 'builtin',
        async run(task, _inbox, tools) {
          seen.push({ taskId: task.id, guestTask: tools.guestTask, guestApps: tools.guestApps, searchHits: tools.context.search('jambonz').length });
          return { status: 'done', summary: '完成' };
        },
      };
      ctx.workers.set('builtin', w);
    },
  };
}

async function makeApp(router: { mode: 'new' | 'append'; target?: string }, seen: Seen[]) {
  const app = await setup({ approval: { auto: true } }, [harnessPlugin(router, seen)]);
  const inviteA = app.control.access.createInvite({ label: '访客甲', perms: { task: true, screen: false, context: false, apps: ['com.sankuai.meituan'] } });
  const inviteB = app.control.access.createInvite({ label: '访客乙', perms: { task: true, screen: false, context: false, apps: ['com.taobao.taobao'] } });
  const ins = app.store.db.prepare('INSERT INTO lab_sessions(id,title,created_at,updated_at,seed_events,principal) VALUES(?,?,?,?,?,?)');
  ins.run(sid('A'), '甲会话', '2026-11-01T01:00:00Z', '2026-11-01T01:00:00Z', '[]', inviteA.id);
  ins.run(sid('B'), '乙会话', '2026-11-01T01:00:00Z', '2026-11-01T01:00:00Z', '[]', inviteB.id);
  ins.run(sid('owner'), '本人会话', '2026-11-01T01:00:00Z', '2026-11-01T01:00:00Z', '[]', null);
  return { app, inviteA, inviteB };
}

const genEvents: Gen<{ who: Who; text: string }[]> = array(record({
  who: pickOf<Who>(['A', 'B', 'owner']),
  text: pickOf(['查附近火锅', '看看淘宝矿泉水', '美团搜粤菜', '附近有什么烧烤']),
}), 4, 10);

prop('访客隔离：来源/任务映射不串，访客上下文为空，owner 可召回', 2401, 150, genEvents, async (events) => {
  const seen: Seen[] = [];
  const { app, inviteA, inviteB } = await makeApp({ mode: 'new' }, seen);
  try {
    await app.ingestor.scan(); // 填充 owner 可召回的 harness 上下文
    assert.equal(app.control.access.guestOfSource(source('A'))?.id, inviteA.id);
    assert.equal(app.control.access.guestOfSource(source('B'))?.id, inviteB.id);
    assert.equal(app.control.access.guestOfSource(source('owner')), undefined);

    const taskOf: Partial<Record<Who, string[]>> = { A: [], B: [], owner: [] };
    let n = 0;
    for (const ev of events) {
      const r = await app.control.ingest({ source: source(ev.who), externalId: `iso-${++n}`, ownerId: 'me', kind: 'dm', senderId: 'me', text: ev.text });
      await app.control.idle();
      if (r.outcome === 'routed' && r.taskId) taskOf[ev.who]!.push(r.taskId);
    }
    for (const who of ['A', 'B', 'owner'] as Who[]) {
      for (const taskId of taskOf[who]!) {
        const guest = app.control.access.guestOfTask(taskId);
        if (who === 'owner') assert.equal(guest, undefined, 'owner 任务不应映射到访客');
        else assert.equal(guest?.id, who === 'A' ? inviteA.id : inviteB.id, `任务 ${taskId} 的访客归属错误`);
      }
    }
    // routerContext 隔离：取每个来源的一条事件。
    for (const who of ['A', 'B', 'owner'] as Who[]) {
      const ev = app.store.db.prepare("SELECT * FROM events WHERE source=? AND json_extract(body,'$.kind')='dm' LIMIT 1").get(source(who)) as any;
      if (!ev) continue;
      const stored = { id: ev.id, source: ev.source, externalId: ev.external_id, ownerId: ev.owner_id, kind: 'dm', senderId: ev.sender_id, text: JSON.parse(ev.body).text, status: ev.status, receivedAt: ev.received_at } as StoredEvent;
      const rc: RouterContext = app.control.routerContext(stored);
      if (who === 'owner') {
        assert.ok(rc.search('jambonz').length > 0, 'owner 应能召回 harness 上下文');
        assert.equal(rc.runtimeState?.().routerModel, app.config.router.model);
      } else {
        assert.deepEqual(rc.search('jambonz'), [], '无上下文权限的访客召回必须为空');
        assert.deepEqual(rc.trackedCases?.(), [], '访客看不到跟踪事项');
        assert.deepEqual(rc.recentSessions?.(), [], '访客看不到 owner 会话');
        assert.equal(rc.runtimeState?.().routerModel, 'PA', '访客不暴露真实模型名');
      }
    }
    // worker 工具隔离。
    for (const s of seen) {
      const guest = app.control.access.guestOfTask(s.taskId);
      if (guest) {
        assert.equal(s.guestTask, true, '访客任务 worker 必须标记 guestTask');
        assert.deepEqual(s.guestApps, guest.perms.apps, '访客任务应用白名单必须来自邀请码');
        assert.equal(s.searchHits, 0, '访客 worker 上下文召回必须为空');
      } else {
        assert.notEqual(s.guestTask, true, 'owner 任务不应标记 guestTask');
      }
    }
  } finally {
    await app.close();
  }
});

prop('访客隔离：跨访客 append 被拒，访客任务不订阅 owner 话题', 2402, 100,
  record({ aText: pickOf(['查附近火锅', '美团搜粤菜']), bText: pickOf(['看看淘宝矿泉水', '附近有什么烧烤']) }),
  async ({ aText, bText }) => {
    const seen: Seen[] = [];
    const router = { mode: 'new' as 'new' | 'append', target: undefined as string | undefined };
    const { app } = await makeApp(router, seen);
    try {
      const ra = await app.control.ingest({ source: source('A'), externalId: 'a-1', ownerId: 'me', kind: 'dm', senderId: 'me', text: aText });
      const rb = await app.control.ingest({ source: source('B'), externalId: 'b-1', ownerId: 'me', kind: 'dm', senderId: 'me', text: bText });
      await app.control.idle();
      assert.ok(tid(ra) && tid(rb));
      // 访客 A 的事件试图 append 到访客 B 的任务 → 拒绝。
      router.mode = 'append';
      router.target = tid(rb);
      await assert.rejects(
        app.control.ingest({ source: source('A'), externalId: 'a-cross', ownerId: 'me', kind: 'dm', senderId: 'me', text: '继续刚才那个任务' }),
        /不属于这段对话的任务/,
      );
      // 访客任务即便模型给了 subscribe 也不订阅；owner harness 话题事件不会直通访客任务。
      router.mode = 'new';
      const topic = 'claude-code:topic-x';
      app.store.db.prepare('DELETE FROM subscriptions').run();
      const rg = await app.control.ingest({ source: source('A'), externalId: 'a-sub', ownerId: 'me', kind: 'dm', senderId: 'me', text: aText, payload: { subscribe: [topic] } });
      await app.control.idle();
      // 直接给一个 owner 任务订阅该话题，验证 harness 事件只直通 owner 订阅任务，不串到访客。
      const ownerTask = app.store.createTask('me', 'owner 跟踪', 'follow_up', 'dm');
      app.store.subscribe('me', topic, ownerTask.id);
      const harnessEv = { source: 'claude-code', externalId: 'h-1', ownerId: 'me', kind: 'harness' as const, senderId: 'claude-code', topicKey: topic, text: '[claude-code] 会话出错', signal: 'turn_error' as const };
      const rh = await app.control.ingest(harnessEv);
      await app.control.idle();
      if (rh.outcome === 'passthrough') assert.equal(rh.taskId, ownerTask.id, '话题直通只能命中 owner 订阅任务');
      // 访客任务从未订阅该话题。
      const guestSubs = app.store.db.prepare('SELECT task_id FROM subscriptions WHERE topic_key=?').all(topic) as { task_id: string }[];
      for (const s of guestSubs) assert.equal(app.control.access.guestOfTask(s.task_id), undefined, '访客任务不得订阅 owner 话题');
      assert.ok(tid(rg));
    } finally {
      await app.close();
    }
  });
