import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { builtinWorkerPlugin } from '../src/plugins/workers/builtin.ts';
import { LlmRouter } from '../src/router/router.ts';
import { runMobile } from '../src/mobile/runtime.ts';
import { startWeb } from '../src/web/server.ts';
import { setup, dm } from './helpers.ts';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

test('统一两阶段受限写入协议：writeAuto=false 时预览截图审批卡绝不自动放行，审批后执行受限写入并幂等保护', async () => {
  const runsRoot = mkdtempSync(join(tmpdir(), 'pa-two-phase-'));
  const runDirName = '2026-12-08T02-00-00-000Z-1234abcd';
  const artifactDir = join(runsRoot, runDirName);
  mkdirSync(artifactDir, { recursive: true });
  writeFileSync(join(artifactDir, 'final.png'), PNG_1X1);

  const calls: any[] = [];
  const app = await setup(
    {
      approval: { auto: true, writeAuto: false }, // 关闭写入免审批：即便开启 auto，第二阶段受限写入也必须人点审批！
      mobile: {
        enabled: true,
        device: 'redmi-test',
        artifactsDir: runsRoot,
        run: async (req: any) => {
          calls.push(req);
          if (req.mode === 'preview') {
            return {
              status: 'preview_ready',
              summary: '小象超市找到 5 条装一次性内裤 19.9 元，30 分钟送达',
              artifactDir,
              steps: 4,
              device: 'redmi-test',
              model: 'fixture',
              submitted: false,
            };
          }
          return {
            status: 'action_completed',
            writeAction: req.writeAction,
            summary: '已加入购物车（5 条装一次性内裤 1 份），未结算未付款',
            artifactDir,
            steps: 2,
            device: 'redmi-test',
            model: 'fixture',
            submitted: true,
          };
        },
      } as any,
    },
    [],
  );
  // 覆盖 builtin worker 让其使用上面注入的 mock mobile.run
  await app.ctx.use(
    builtinWorkerPlugin({
      defaultCwd: '/tmp',
      handoffDir: '/tmp',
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
          title: '小象超市加购一次性内裤',
          args: {
            scenario: 'generic_mobile',
            appName: '小象超市',
            writeAction: 'add_to_cart',
            goal: '搜索 5 条装一次性内裤并加入购物车',
          },
        }),
    },
    'fixture',
  );

  const web = await startWeb(app, 0);
  try {
    const created = (await fetch(`${web.url}/api/lab/sessions`, { method: 'POST', body: '{}' }).then(r => r.json())) as { id: string };
    await fetch(`${web.url}/api/lab/sessions/${created.id}/chat`, {
      method: 'POST',
      body: JSON.stringify({ text: '在小象超市帮我把 5 条一次性内裤加入购物车', clientId: 'two-phase-1' }),
    });
    await app.control.idle();

    // 阶段一结束后必须停在 waiting_user 并发出带 previewImage 的审批卡
    assert.equal(calls.length, 1);
    assert.equal(calls[0].mode, 'preview');
    const sessionView = (await fetch(`${web.url}/api/lab/sessions/${created.id}`).then(r => r.json())) as any;
    const cardEntry = sessionView.messages.find((m: any) => m.type === 'approval_card');
    assert.ok(cardEntry, 'approval_card should be in session messages');
    assert.match(cardEntry.text, /加入购物车/);
    assert.match(cardEntry.text, /最终付款密码留给你本人/);
    assert.equal(cardEntry.previewImage, `/api/lab/evidence/${runDirName}/final.png`);

    // 用户同意审批后，执行阶段二 commit_action
    await fetch(`${web.url}/api/lab/sessions/${created.id}/approval`, {
      method: 'POST',
      body: JSON.stringify({ approvalId: cardEntry.approvalId, approve: true }),
    });
    await app.control.idle();

    assert.equal(calls.length, 2);
    assert.equal(calls[1].mode, 'commit_action');
    assert.equal(calls[1].writeAction, 'add_to_cart');
    const afterView = (await fetch(`${web.url}/api/lab/sessions/${created.id}`).then(r => r.json())) as any;
    assert.match(afterView.messages.at(-1).text, /已完成「加入购物车」/);
    assert.match(afterView.messages.at(-1).text, /付款密码留给你本人/);
  } finally {
    web.close();
    await app.close();
    rmSync(runsRoot, { recursive: true, force: true });
  }
});

test('主人非支付写入默认免审批（writeAuto=true）：预览核实后告知即执行加购，不弹审批卡', async () => {
  const runsRoot = mkdtempSync(join(tmpdir(), 'pa-write-auto-'));
  const runDirName = '2026-12-08T03-00-00-000Z-1234abcd';
  const artifactDir = join(runsRoot, runDirName);
  mkdirSync(artifactDir, { recursive: true });
  writeFileSync(join(artifactDir, 'final.png'), PNG_1X1);

  const calls: any[] = [];
  const app = await setup(
    {
      approval: { auto: false }, // writeAuto 默认 true：主人非支付写入请求即授权
      mobile: {
        enabled: true,
        device: 'redmi-test',
        artifactsDir: runsRoot,
        run: async (req: any) => {
          calls.push(req);
          if (req.mode === 'preview') {
            return { status: 'preview_ready', summary: '小象超市找到 5 条装一次性内裤 19.9 元', artifactDir, steps: 4, device: 'redmi-test', model: 'fixture', submitted: false };
          }
          return { status: 'action_completed', writeAction: req.writeAction, summary: '已加入购物车（5 条装一次性内裤 1 份），未结算未付款', artifactDir, steps: 2, device: 'redmi-test', model: 'fixture', submitted: true };
        },
      } as any,
    },
    [],
  );
  await app.ctx.use(builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp', mobile: app.config.mobile }));
  app.ctx.router = new LlmRouter(
    { name: 'fixture', chat: async () => JSON.stringify({ action: 'new_task', kind: 'mobile_task', title: '小象超市加购一次性内裤', args: { scenario: 'generic_mobile', appName: '小象超市', writeAction: 'add_to_cart', goal: '搜索 5 条装一次性内裤并加入购物车' } }) },
    'fixture',
  );
  const web = await startWeb(app, 0);
  try {
    const created = (await fetch(`${web.url}/api/lab/sessions`, { method: 'POST', body: '{}' }).then(r => r.json())) as { id: string };
    await fetch(`${web.url}/api/lab/sessions/${created.id}/chat`, { method: 'POST', body: JSON.stringify({ text: '在小象超市帮我把 5 条一次性内裤加入购物车', clientId: 'write-auto-1' }) });
    await app.control.idle();

    // 预览 + 写入直接执行，无审批卡
    assert.deepEqual(calls.map((c: any) => c.mode), ['preview', 'commit_action'], '主人非支付写入预览后直接执行');
    assert.equal(calls[1].writeAction, 'add_to_cart');
    const sessionView = (await fetch(`${web.url}/api/lab/sessions/${created.id}`).then(r => r.json())) as any;
    assert.equal(sessionView.messages.filter((m: any) => m.type === 'approval_card').length, 0, '主人非支付写入不弹审批卡');
    assert.ok(sessionView.messages.some((m: any) => /直接执行「加入购物车」/.test(m.text ?? '')), '应发出告知即执行通知');
    assert.equal(sessionView.tasks[0].state, 'done');
    assert.match(sessionView.messages.at(-1).text, /已完成「加入购物车」/);
    assert.equal((app.store.db.prepare('SELECT COUNT(*) AS n FROM approvals').get() as { n: number }).n, 0, '不产生审批单');
  } finally {
    web.close();
    await app.close();
    rmSync(runsRoot, { recursive: true, force: true });
  }
});

test('generic_mobile 在线透传 switchAppNames 且访客无法写入或越权切 App', async () => {
  const calls: any[] = [];
  const app = await setup({ approval: { auto: true } }, [
    builtinWorkerPlugin({
      defaultCwd: '/tmp',
      handoffDir: '/tmp',
      mobile: {
        enabled: true,
        device: 'fixture',
        run: async (req: any) => {
          calls.push(req);
          return { status: 'preview_ready', summary: '美团 19.9 元 vs 淘宝 22 元', artifactDir: '/tmp/ev', steps: 3, device: 'fixture', model: 'fixture', submitted: false };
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
          kind: 'mobile_task',
          title: '美团淘宝比价',
          args: {
            scenario: 'generic_mobile',
            appName: '美团',
            switchAppNames: ['淘宝'],
            writeAction: 'checkout_preview',
            goal: '在美团和淘宝对比纸巾价格',
          },
        }),
    },
    'fixture',
  );
  try {
    // 访客调用带 writeAction 的任务：在触碰手机或建审批卡前即按只读契约拒绝
    const invite = app.control.access.createInvite({ label: '访客', perms: { apps: ['com.sankuai.meituan'] } });
    const sid = 'guest-write-1';
    app.store.db.prepare('INSERT INTO lab_sessions(id,title,created_at,updated_at,principal) VALUES (?,?,?,?,?)')
      .run(sid, '新对话', app.now().toISOString(), app.now().toISOString(), invite.id);
    const res: any = await app.control.ingest({ ...dm('在美团和淘宝比价买纸巾'), source: `lab:${sid}` });
    await app.control.idle();

    assert.equal(calls.length, 0);
    const task = app.store.getTask(res.taskId)!;
    assert.equal(task.state, 'failed');
    assert.match(task.result ?? '', /只读/);
    assert.equal((app.store.db.prepare('SELECT COUNT(*) AS n FROM approvals').get() as { n: number }).n, 0);
  } finally {
    await app.close();
  }
});

test('runMobile 拒绝不合法的 commit_action 与 switchAppNames 参数', async () => {
  await assert.rejects(
    runMobile({
      enabled: true,
      device: 'fixture',
      python: 'python',
      model: 'fixture',
      apiBase: 'https://example.invalid',
      apiKeyEnv: 'K',
      maxSteps: 5,
      timeoutSec: 30,
      artifactsDir: '/tmp',
      goal: '测试',
      scenario: 'generic_mobile',
      appName: '美团',
      mode: 'commit_action',
    }),
    /受限写入模式参数无效/,
  );

  await assert.rejects(
    runMobile({
      enabled: true,
      device: 'fixture',
      python: 'python',
      model: 'fixture',
      apiBase: 'https://example.invalid',
      apiKeyEnv: 'K',
      maxSteps: 5,
      timeoutSec: 30,
      artifactsDir: '/tmp',
      goal: '测试',
      scenario: 'generic_mobile',
      appName: '美团',
      switchAppNames: [],
      mode: 'preview',
    }),
    /可切换的应用名称无效/,
  );
});
