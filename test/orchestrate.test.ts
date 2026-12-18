import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { builtinWorkerPlugin } from '../src/plugins/workers/builtin.ts';
import { LlmRouter } from '../src/router/router.ts';
import type { ComputerLike } from '../src/computer/remote.ts';
import { setup, dm } from './helpers.ts';

function fakeComputer(runResult: string): ComputerLike {
  let storedGoal = '';
  return {
    opts: { enabled: true, name: '云电脑' } as any,
    close() {},
    viewerUrl: async () => 'http://127.0.0.1:6080',
    client: async () => ({
      submit: async (req: any) => {
        storedGoal = req.goal;
        return { created: true, run: { id: 'crun-1', status: 'done', steps: 3, result: `${runResult}（目标：${storedGoal.slice(0, 20)}）`, sources: ['https://example.com'] } };
      },
      events: async () => ({
        run: { id: 'crun-1', status: 'done', steps: 3, result: runResult, sources: ['https://example.com'] },
        events: [],
      }),
      stopByKey: async () => ({ run: null, confirmed: true }),
    }) as any,
  };
}

test('Orchestrate 多步串联：云电脑检索 → 手机加购预览，含上下文传递与二阶段审批恢复', async () => {
  const mobileCalls: any[] = [];
  const artifactsDir=mkdtempSync(join(tmpdir(),'pa-orch-preview-'));
  const artifactDir=join(artifactsDir,'2026-12-10T02-00-00-000Z-1234abcd');
  mkdirSync(artifactDir);
  writeFileSync(join(artifactDir,'final.png'),Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64'));
  const app = await setup(
    { approval: { auto: true, writeAuto: false }, computer: { enabled: true, name: '云电脑' } as any, mobile:{device:'fixture',artifactsDir} as any }, // 关闭写入免审批，验证二阶段审批恢复机制
    [
      builtinWorkerPlugin({
        defaultCwd: '/tmp',
        handoffDir: '/tmp',
        computer: { computer: fakeComputer('推荐商品：全棉时代 5 条装 M 码，参考价 24.9 元') },
        mobile: {
          enabled: true,
          artifactsDir,
          device: 'fixture',
          run: async (req: any) => {
            mobileCalls.push(req);
            if (req.mode === 'preview') {
              return { status: 'preview_ready', summary: '美团小象超市有货 23.9 元', artifactDir, steps: 3, device: 'fixture', model: 'fixture', submitted: false };
            }
            return { status: 'action_completed', writeAction: req.writeAction, summary: '已加入购物车 1 份', artifactDir: '/tmp/ev', steps: 2, device: 'fixture', model: 'fixture', submitted: true };
          },
        } as any,
      }),
    ],
  );
  app.ctx.router = new LlmRouter(
    {
      name: 'fixture',
      chat: async () =>
        JSON.stringify({
          action: 'new_task',
          kind: 'orchestrate',
          title: '先查评价再加购',
          args: {
            goal: '先用云电脑查哪款一次性内裤口碑好，再到小象超市加购',
            steps: [
              { title: '云电脑口碑调研', tool: 'computer_task', args: { goal: '查一次性内裤品牌和尺码推荐' } },
              { title: '小象超市加购', tool: 'mobile_task', args: { scenario: 'generic_mobile', appName: '小象超市', writeAction: 'add_to_cart', goal: '按云电脑查到的型号加入购物车' } },
            ],
          },
        }),
    },
    'fixture',
  );
  try {
    const res: any = await app.control.ingest(dm('用云电脑查口碑好的一次性内裤，再去小象超市加购'));
    await app.control.idle();

    // 第一步完成后进入第二步预览，最后停在二阶段加购审批卡
    assert.equal(mobileCalls.length, 1);
    assert.equal(mobileCalls[0].mode, 'preview');
    assert.match(mobileCalls[0].goal, /全棉时代 5 条装/);
    const card = app.last()!;
    assert.equal(card.type, 'approval_card');
    assert.match(card.text, /加入购物车/);

    // 审批通过后，从断点续跑第二步 commit_action 并汇总
    await app.control.command('me', { type: 'approval', approvalId: card.approvalId!, approve: true, cmdId: 'orch-appr-1' });
    await app.control.idle();

    assert.equal(mobileCalls.length, 2);
    assert.equal(mobileCalls[1].mode, 'commit_action');
    const task = app.store.getTask(res.taskId)!;
    assert.equal(task.state, 'done');
    assert.match(task.result ?? '', /云电脑口碑调研/);
    assert.match(task.result ?? '', /小象超市加购/);
  } finally {
    await app.close();
    rmSync(artifactsDir,{recursive:true,force:true});
  }
});

test('Orchestrate 观察失败后自动切换 fallback（含静态备选与只读离线自动降级），写入步不自动降级', async () => {
  let mobileAttempts = 0;
  const lookupQueries: string[] = [];
  const app = await setup({ approval: { auto: true } }, [
    builtinWorkerPlugin({
      defaultCwd: '/tmp',
      handoffDir: '/tmp',
      publicLookup: async (q) => {
        lookupQueries.push(q);
        return { text: `公开检索结果：${q}（来源 https://example.com/a ）`, complete: true, sources: ['https://example.com/a'] };
      },
      mobile: {
        enabled: true,
        device: 'fixture',
        run: async () => {
          mobileAttempts++;
          throw new Error('portal_timeout: 手机连接超时');
        },
      } as any,
    }),
  ]);
  app.ctx.router = new LlmRouter(
    {
      name: 'fixture',
      chat: async () =>
        JSON.stringify({
          action: 'new_task',
          kind: 'orchestrate',
          title: '手机失败自动切公开检索',
          args: {
            goal: '查深圳地铁末班车时间',
            steps: [
              { title: '高德查询', tool: 'mobile_task', args: { scenario: 'generic_mobile', appName: '高德地图', goal: '查深圳地铁1号线末班车' } },
            ],
          },
        }),
    },
    'fixture',
  );
  try {
    const res: any = await app.control.ingest(dm('用高德地图查深圳地铁1号线末班车'));
    await app.control.idle();

    assert.equal(mobileAttempts, 1);
    assert.equal(lookupQueries.length, 1);
    const task = app.store.getTask(res.taskId)!;
    assert.equal(task.state, 'done');
    assert.match(task.result ?? '', /公开检索结果/);

    // 带 writeAction 的步骤失败时绝不能自动降级为公开检索冒充执行
    app.ctx.router = new LlmRouter(
      {
        name: 'fixture',
        chat: async () =>
          JSON.stringify({
            action: 'new_task',
            kind: 'orchestrate',
            title: '写入失败不降级',
            args: {
              goal: '在小象超市加购矿泉水',
              steps: [
                { title: '小象加购', tool: 'mobile_task', args: { scenario: 'generic_mobile', appName: '小象超市', writeAction: 'add_to_cart', goal: '加购矿泉水' } },
              ],
            },
          }),
      },
      'fixture',
    );
    const writeRes: any = await app.control.ingest(dm('去小象超市加购矿泉水'));
    await app.control.idle();
    assert.equal(lookupQueries.length, 1);
    assert.equal(app.store.getTask(writeRes.taskId)!.state, 'failed');
  } finally {
    await app.close();
  }
});

test('Orchestrate 访客隔离：禁止云电脑/电话步骤并拦截非 dm 的敏感编排', async () => {
  const app = await setup({ approval: { auto: true }, computer: { enabled: true } as any }, [
    builtinWorkerPlugin({
      defaultCwd: '/tmp',
      handoffDir: '/tmp',
      computer: { computer: fakeComputer('不应该被调用') },
    }),
  ]);
  app.ctx.router = new LlmRouter(
    {
      name: 'fixture',
      chat: async () =>
        JSON.stringify({
          action: 'new_task',
          kind: 'orchestrate',
          title: '越权编排',
          args: {
            goal: '查信息',
            steps: [{ title: '云电脑', tool: 'computer_task', args: { goal: '打开内部页面' } }],
          },
        }),
    },
    'fixture',
  );
  try {
    const invite = app.control.access.createInvite({ label: '访客' });
    const sid = 'guest-orch-1';
    app.store.db.prepare('INSERT INTO lab_sessions(id,title,created_at,updated_at,principal) VALUES (?,?,?,?,?)')
      .run(sid, '新对话', app.now().toISOString(), app.now().toISOString(), invite.id);
    const res: any = await app.control.ingest({ ...dm('查信息'), source: `lab:${sid}` });
    await app.control.idle();
    const task = app.store.getTask(res.taskId)!;
    assert.equal(task.state, 'failed');
    assert.match(task.result ?? '', /访客权限不支持/);
  } finally {
    await app.close();
  }
});
