import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, dm } from './helpers.ts';
import { builtinWorkerPlugin } from '../src/plugins/workers/builtin.ts';
import { ComputerUnreachable, DEFAULT_COMPUTER_OPTIONS, type ComputerClientLike, type ComputerLike } from '../src/computer/remote.ts';
import { computerDecision } from '../src/router/computer.ts';
import { parseDecision } from '../src/router/router.ts';
import type { Run, RunEvent, RunStatus, SubmitRequest } from '../src/computer/types.ts';

/** 假的云电脑：内存里的 run 表，可以模拟断线。 */
class FakeCloud implements ComputerLike {
  opts = { ...DEFAULT_COMPUTER_OPTIONS, enabled: true, name: '云电脑' };
  down = false;
  submitted: SubmitRequest[] = [];
  runs = new Map<string, Run>();
  events = new Map<string, RunEvent[]>();
  answers: string[] = [];
  stops: string[] = [];
  stopConfirmed = true;
  private byKey = new Map<string, string>();

  async client(): Promise<ComputerClientLike> {
    if (this.down) throw new ComputerUnreachable('连不上云电脑：connect ECONNREFUSED');
    return this.api as unknown as ComputerClientLike;
  }
  async viewerUrl() {
    return 'http://127.0.0.1:16080/vnc.html';
  }
  close() {}

  get only(): Run {
    assert.equal(this.runs.size, 1, '云端应该只有一个 run');
    return [...this.runs.values()][0];
  }
  set(id: string, status: RunStatus, patch: Partial<Run> = {}) {
    Object.assign(this.runs.get(id)!, { status, ...patch });
  }
  step(id: string, text: string) {
    const list = this.events.get(id)!;
    list.push({ seq: list.length + 1, at: '2026-11-01T01:00:00Z', type: 'step', step: list.length + 1, text });
    this.runs.get(id)!.steps = list.length;
  }

  private api = {
    submit: async (req: SubmitRequest) => {
      this.submitted.push(req);
      const existing = req.idempotencyKey && this.byKey.get(req.idempotencyKey);
      if (existing) return { run: this.runs.get(existing)!, created: false };
      const run: Run = { id: `run_${String(this.runs.size + 1).padStart(12, '0')}`, goal: req.goal, status: 'running', createdAt: '', updatedAt: '', model: 'fixture', maxSteps: 40, timeoutSec: 1800, steps: 0, eventCount: 0, usage: { modelCalls: 0, inputTokens: 0, outputTokens: 0 } };
      this.runs.set(run.id, run);
      this.events.set(run.id, []);
      if (req.idempotencyKey) this.byKey.set(req.idempotencyKey, run.id);
      return { run, created: true };
    },
    events: async (id: string, after = 0) => ({ run: this.runs.get(id)!, events: this.events.get(id)!.filter((e) => e.seq > after) }),
    answer: async (id: string, text: string) => {
      this.answers.push(text);
      this.set(id, 'running', { question: undefined, takeover: undefined });
      return this.runs.get(id)!;
    },
    stop: async (id: string) => {
      this.stops.push(id);
      if (this.stopConfirmed) this.set(id, 'stopped');
      return { run: this.runs.get(id)!, confirmed: this.stopConfirmed };
    },
  };
}

async function start(patch: Parameters<typeof setup>[0] = {}) {
  const cloud = new FakeCloud();
  const app = await setup(patch, [builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs', computer: { computer: cloud, workbenchUrl: () => 'http://127.0.0.1:8787/computer' } })]);
  /** 过一段时间后让到点的任务回查一次。 */
  const tick = async (seconds = 30) => {
    app.advance(seconds / 60);
    app.control.wakeDue();
    await app.control.idle();
  };
  const task = () => app.store.db.prepare("SELECT id, state, waiting_for, result FROM tasks WHERE kind = 'computer_task' ORDER BY rowid DESC LIMIT 1").get() as { id: string; state: string; waiting_for: string | null; result: string | null };
  return { app, cloud, tick, task };
}

test('云电脑任务：审批后提交一次，云端完成后回传结论和来源', async () => {
  const { app, cloud, tick, task } = await start();
  await app.control.ingest(dm('用云电脑查一下阿里云 ECS 的定价页，告诉我最便宜的规格'));
  await app.control.idle();
  const card = app.last()!;
  assert.equal(card.type, 'approval_card');
  assert.match(card.text, /在 \*\*云电脑\*\* 上用浏览器和终端完成/);
  assert.match(card.text, /查一下阿里云 ECS 的定价页，告诉我最便宜的规格/);
  assert.equal(cloud.submitted.length, 0, '审批前不提交');

  await app.control.command('me', { type: 'approval', approvalId: card.approvalId!, approve: true, cmdId: 'c1' });
  await app.control.idle();
  assert.equal(cloud.submitted.length, 1);
  assert.equal(cloud.submitted[0].goal, '查一下阿里云 ECS 的定价页，告诉我最便宜的规格');
  assert.match(cloud.submitted[0].idempotencyKey!, /^act_/);
  assert.equal(task().state, 'waiting_event', '提交后不占着 Worker 槽位等');

  const run = cloud.only;
  cloud.step(run.id, '打开 https://www.aliyun.com/price');
  await tick();
  assert.equal(task().state, 'waiting_event');
  cloud.set(run.id, 'done', { result: '最便宜的是 2 核 2G 的经济型 e 实例。', sources: ['https://www.aliyun.com/price'], success: true, startedAt: '2026-11-01T01:00:00Z', endedAt: '2026-11-01T01:01:05Z' });
  await tick();
  assert.equal(task().state, 'done');
  const done = app.last()!.text;
  assert.match(done, /^云电脑已完成：\n\n最便宜的是 2 核 2G 的经济型 e 实例。/);
  assert.match(done, /来源：\n- https:\/\/www\.aliyun\.com\/price/);
  assert.match(done, /1 步，用时 65 秒；轨迹：pa computer show run_/);
  assert.equal(cloud.submitted.length, 1, '回查不重复提交');
});

test('云电脑任务：断线时任务在云端继续，连上后取回结果；重复派发拿到的是同一个 run', async () => {
  const { app, cloud, tick, task } = await start({ approval: { auto: true } });
  await app.control.ingest(dm('用云电脑查示例文档里的答案'));
  await app.control.idle();
  assert.equal(cloud.submitted.length, 1);
  const run = cloud.only;

  cloud.down = true;
  await tick();
  assert.match(app.last()!.text, /云电脑暂时连不上，任务在云端继续执行，连上后我会取回结果/);
  const notices = app.channel.sent.length;
  await tick();
  await tick();
  assert.equal(app.channel.sent.length, notices, '断线期间只通知一次');
  assert.equal(task().state, 'waiting_event');

  // 本机服务重启：任务被重新派发，按检查点里的 runId 回查，不新建。
  cloud.down = false;
  cloud.set(run.id, 'done', { result: '答案是 42。', success: true });
  await app.control.recover();
  await tick();
  assert.equal(task().state, 'done');
  assert.match(app.last()!.text, /答案是 42。/);
  assert.equal(cloud.runs.size, 1);
  assert.equal(cloud.submitted.length, 1);
});

test('云电脑任务：提交时就连不上会重试，带同一个幂等键；一直连不上才放弃', async () => {
  const { app, cloud, tick, task } = await start({ approval: { auto: true } });
  cloud.down = true;
  await app.control.ingest(dm('用云电脑打开 example.com 看标题'));
  await app.control.idle();
  assert.match(app.last()!.text, /云电脑暂时连不上，我会继续重试/);
  assert.equal(task().state, 'waiting_event');
  cloud.down = false;
  await tick();
  assert.equal(cloud.submitted.length, 1);
  assert.equal(task().state, 'waiting_event');

  const second = await start({ approval: { auto: true } });
  second.cloud.down = true;
  await second.app.control.ingest(dm('用云电脑打开 example.com 看标题'));
  await second.app.control.idle();
  await second.tick(31 * 60);
  assert.equal(second.task().state, 'failed');
  assert.match(second.app.last()!.text, /已经 31 分钟连不上云电脑，任务没有提交/);
});

test('云电脑任务：Agent 提问时转给用户，需要接管时给出云桌面入口；回答后继续', async () => {
  const { app, cloud, tick, task } = await start({ approval: { auto: true } });
  await app.control.ingest(dm('用云电脑登录我的账单页下载本月账单'));
  await app.control.idle();
  const run = cloud.only;
  cloud.set(run.id, 'waiting_user', { question: '这个页面要登录，请你接管后登录。', takeover: true });
  await tick();
  const question = app.last()!;
  assert.equal(question.type, 'question');
  assert.match(question.text, /云电脑上的 Agent 问：这个页面要登录，请你接管后登录。/);
  assert.match(question.text, /打开 http:\/\/127\.0\.0\.1:8787\/computer，切到「手动接管」/);
  assert.equal(task().state, 'waiting_user');

  await app.control.command('me', { type: 'answer', taskId: task().id, text: '好了', cmdId: 'a1' });
  await app.control.idle();
  assert.deepEqual(cloud.answers, ['好了']);
  assert.equal(task().state, 'waiting_event');
  cloud.set(run.id, 'failed', { error: '已经用完 40 步的上限', result: '只下载到了 11 月的账单。' });
  await tick();
  assert.equal(task().state, 'failed');
  assert.match(app.last()!.text, /云电脑：已经用完 40 步的上限\n\n已经查到的内容：\n只下载到了 11 月的账单。/);
});

test('云电脑任务：取消时让云端停下，并如实说明有没有确认停住', async () => {
  const { app, cloud, task } = await start({ approval: { auto: true } });
  await app.control.ingest(dm('用云电脑整理下载目录里的文件'));
  await app.control.idle();
  await app.control.command('me', { type: 'cancel', taskId: task().id, cmdId: 'x1' });
  await app.control.idle();
  assert.deepEqual(cloud.stops, [cloud.only.id]);
  assert.match(app.last()!.text, /已取消任务「云电脑：整理下载目录里的文件」\n云电脑已确认停止。/);

  const slow = await start({ approval: { auto: true } });
  slow.cloud.stopConfirmed = false;
  await slow.app.control.ingest(dm('用云电脑整理下载目录里的文件'));
  await slow.app.control.idle();
  await slow.app.control.command('me', { type: 'cancel', taskId: slow.task().id, cmdId: 'x2' });
  assert.match(slow.app.last()!.text, /已向云电脑发出停止请求，它还没有确认停下。/);

  const offline = await start({ approval: { auto: true } });
  await offline.app.control.ingest(dm('用云电脑整理下载目录里的文件'));
  await offline.app.control.idle();
  offline.cloud.down = true;
  await offline.app.control.command('me', { type: 'cancel', taskId: offline.task().id, cmdId: 'x3' });
  assert.match(offline.app.last()!.text, /云电脑现在连不上，没法确认云端的任务是否停下。连上后可运行 pa computer stop run_/);
});

test('云电脑任务：没有启用时说明怎么配置', async () => {
  const app = await setup({ approval: { auto: true } });
  await app.control.ingest(dm('用云电脑查一下今天的新闻'));
  await app.control.idle();
  assert.match(app.last()!.text, /云电脑没有启用。在 config\/config\.json 里配置 computer\.enabled/);
});

test('Router：点名云电脑才建云电脑任务，问云电脑本身的问题不建', () => {
  const goal = (text: string) => {
    const d = computerDecision(text);
    return d?.action === 'new_task' ? (d.args as { goal: string }).goal : undefined;
  };
  assert.equal(goal('用云电脑查一下阿里云 ECS 的价格'), '查一下阿里云 ECS 的价格');
  assert.equal(goal('请在云端浏览器里打开 example.com，告诉我标题'), '打开 example.com，告诉我标题');
  assert.equal(goal('帮我用云电脑：下载这份报告并统计行数'), '下载这份报告并统计行数');
  assert.equal(goal('让云桌面帮我看看 github.com/trending 今天有什么'), '看看 github.com/trending 今天有什么');
  for (const text of ['云电脑是什么', '用云电脑能做什么？', '打开云电脑', '用云电脑吗', '上次云电脑那个任务怎么样了', '帮我查一下阿里云 ECS 的价格']) {
    assert.equal(computerDecision(text), undefined, text);
  }
  const parsed = parseDecision('{"action":"new_task","kind":"computer_task","title":"云电脑查价格","args":{"goal":"查价格"}}', []);
  assert.equal(parsed.action === 'new_task' && parsed.kind, 'computer_task');
});
