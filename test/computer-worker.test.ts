import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, dm } from './helpers.ts';
import { builtinWorkerPlugin } from '../src/plugins/workers/builtin.ts';
import { wakeAnsweredComputerTasks } from '../src/plugins/workers/computer.ts';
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
  stoppedKeys: string[] = [];
  /** 提交的答复在路上丢了：云端已经建了 run，本机没收到 */
  loseSubmitReply = false;
  failAnswer = false;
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
      if (this.loseSubmitReply) throw new ComputerUnreachable('连不上云电脑：socket hang up');
      return { run, created: true };
    },
    events: async (id: string, after = 0) => ({ run: this.runs.get(id)!, events: this.events.get(id)!.filter((e) => e.seq > after) }),
    run: async (id: string) => this.runs.get(id)!,
    answer: async (id: string, text: string) => {
      if (this.failAnswer) throw new ComputerUnreachable('连不上云电脑：socket hang up');
      this.answers.push(text);
      this.set(id, 'running', { question: undefined, takeover: undefined });
      return this.runs.get(id)!;
    },
    stop: async (id: string) => {
      this.stops.push(id);
      if (this.stopConfirmed) this.set(id, 'stopped');
      return { run: this.runs.get(id)!, confirmed: this.stopConfirmed };
    },
    stopByKey: async (key: string) => {
      this.stoppedKeys.push(key);
      const id = this.byKey.get(key);
      if (!id) return { run: null, confirmed: true };
      this.set(id, 'stopped');
      return { run: this.runs.get(id)!, confirmed: true };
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
  assert.equal(cloud.submitted[0].idempotencyKey, `task:${task().id}`, '一个任务在云端只对应一个 run');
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
  assert.match(offline.app.last()!.text, /云电脑现在连不上，没法确认云端的任务是否停下。连上后用 pa computer runs 查看，需要时运行 pa computer stop run_/);
});

test('云电脑任务：回答时刚好连不上，回答不会丢，连上后重送', async () => {
  const { app, cloud, tick, task } = await start({ approval: { auto: true } });
  await app.control.ingest(dm('用云电脑查一下需要确认的事情'));
  await app.control.idle();
  const run = cloud.only;
  cloud.set(run.id, 'waiting_user', { question: '要继续吗？' });
  await tick();
  assert.equal(task().state, 'waiting_user');

  cloud.failAnswer = true;
  await app.control.command('me', { type: 'answer', taskId: task().id, text: '继续', cmdId: 'a1' });
  await app.control.idle();
  assert.deepEqual(cloud.answers, []);
  assert.equal(task().state, 'waiting_event', '没送到就继续重试，不是卡在等回答');

  cloud.failAnswer = false;
  await tick();
  assert.deepEqual(cloud.answers, ['继续'], '连上后把回答重送过去');
  cloud.set(run.id, 'done', { result: '好了。', success: true });
  await tick();
  assert.equal(task().state, 'done');
});

test('云电脑回答在发送前已过期，刷新新问题，不把旧答复送到新问题',async()=>{
  const {app,cloud,tick,task}=await start({approval:{auto:true}});
  try {
    await app.control.ingest(dm('用云电脑查一下需要确认的事情'));
    await app.control.idle();
    const id=cloud.only.id;
    cloud.set(id,'waiting_user',{question:'预览吗？',steps:1});
    await tick();
    cloud.set(id,'waiting_user',{question:'继续吗？',steps:1});
    await app.control.command('me',{type:'answer',taskId:task().id,text:'是',cmdId:'stale'});
    await app.control.idle();
    assert.deepEqual(cloud.answers,[]);
    assert.equal(task().state,'waiting_user');
    assert.match(app.last()!.text,/继续吗/);
    await app.control.command('me',{type:'answer',taskId:task().id,text:'否',cmdId:'fresh'});
    await app.control.idle();
    assert.deepEqual(cloud.answers,['否']);
  } finally {await app.close();}
});

test('云电脑断联重发前核对步骤，文本相同但已换步时丢弃待发回答',async()=>{
  const {app,cloud,tick,task}=await start({approval:{auto:true}});
  try {
    await app.control.ingest(dm('用云电脑查一下需要确认的事情'));
    await app.control.idle();
    const id=cloud.only.id;
    cloud.set(id,'waiting_user',{question:'继续吗？',steps:2});
    await tick();
    cloud.down=true;
    await app.control.command('me',{type:'answer',taskId:task().id,text:'是',cmdId:'offline'});
    await app.control.idle();
    const checkpoint=()=>app.store.getTask(task().id)!.checkpoint as any;
    assert.equal(checkpoint().pendingAnswer,'是');
    cloud.down=false;
    cloud.set(id,'waiting_user',{question:'继续吗？',steps:3});
    await tick();
    assert.equal(checkpoint().pendingAnswer,undefined);
    assert.equal(checkpoint().questionStep,3);
    assert.deepEqual(cloud.answers,[]);
    assert.equal(task().state,'waiting_user');
  } finally {await app.close();}
});

test('云电脑任务：提交的答复丢了之后取消，按任务的幂等键把云端那个 run 停掉', async () => {
  const { app, cloud, task } = await start({ approval: { auto: true } });
  cloud.loseSubmitReply = true;
  await app.control.ingest(dm('用云电脑整理下载目录里的文件'));
  await app.control.idle();
  assert.equal(cloud.runs.size, 1, '云端其实已经建了 run');
  assert.equal(task().state, 'waiting_event');
  await app.control.command('me', { type: 'cancel', taskId: task().id, cmdId: 'x1' });
  await app.control.idle();
  assert.deepEqual(cloud.stoppedKeys, [`task:${task().id}`]);
  assert.equal(cloud.only.status, 'stopped', '没有留下还在跑的孤儿任务');
  assert.match(app.last()!.text, /已取消任务「云电脑：整理下载目录里的文件」\n云电脑已确认停止。/);

  // 审批还没过就取消：云端什么都没有，记下这个键，之后不会再执行。
  const pending = await start();
  await pending.app.control.ingest(dm('用云电脑整理下载目录里的文件'));
  await pending.app.control.idle();
  await pending.app.control.command('me', { type: 'cancel', taskId: pending.task().id, cmdId: 'x2' });
  await pending.app.control.idle();
  assert.equal(pending.cloud.runs.size, 0);
  assert.match(pending.app.last()!.text, /云电脑上还没有开始执行，已确保不会再执行。/);
});

test('云电脑任务：Agent 自己说目标没达成时，任务不记成完成', async () => {
  const { app, cloud, tick, task } = await start({ approval: { auto: true } });
  await app.control.ingest(dm('用云电脑查一下打不开的网站'));
  await app.control.idle();
  cloud.set(cloud.only.id, 'done', { result: '网站一直打不开，没有查到。', success: false });
  await tick();
  assert.equal(task().state, 'failed');
  assert.match(app.last()!.text, /^云电脑没有完成目标，已查到的情况：\n\n网站一直打不开，没有查到。/);
});

test('云电脑任务：提问在别处被回答后，还停在「等你回答」的本机任务会被唤醒', async () => {
  const { app, cloud, tick, task } = await start({ approval: { auto: true } });
  await app.control.ingest(dm('用云电脑查一下需要我确认的事'));
  await app.control.idle();
  const run = cloud.only;
  cloud.set(run.id, 'waiting_user', { question: '要继续吗？' });
  await tick();
  assert.equal(task().state, 'waiting_user');
  const wake = () => wakeAnsweredComputerTasks(app.store.activeTasks('me'), { computer: cloud }, (id) => app.control.resumeTask(id));

  // 云端还在等同一个问题：不动。
  assert.equal(await wake(), 0);
  await tick(5);
  assert.equal(task().state, 'waiting_user', '停在等回答的任务不会自己回查');

  // 连不上时不误判，下一轮再看。
  cloud.down = true;
  assert.equal(await wake(), 0);
  cloud.down = false;

  // 用户绕过本机服务直接答了云端（本机服务没运行时用命令行，或从别的设备），云端任务已经结束。
  cloud.set(run.id, 'done', { question: undefined, result: '已按你的回答完成。', success: true });
  assert.equal(await wake(), 1);
  await app.control.idle();
  assert.equal(task().state, 'done');
  assert.match(app.last()!.text, /已按你的回答完成。/);
  assert.deepEqual(cloud.answers, [], '本机没有重复回答');
  assert.equal(await wake(), 0);
});

test('云电脑任务：没有启用时说明怎么配置', async () => {
  const app = await setup({ approval: { auto: true } });
  await app.control.ingest(dm('用云电脑查一下今天的新闻'));
  await app.control.idle();
  assert.match(app.last()!.text, /云电脑没有启用。在 config\/config\.json 里配置 computer\.enabled/);
});

test('Router：点名云电脑办一件事才建云电脑任务；问云电脑本身、管已有任务的话不截走', async () => {
  const goal = (text: string) => {
    const d = computerDecision(text);
    return d?.action === 'new_task' ? (d.args as { goal: string }).goal : undefined;
  };
  assert.equal(goal('用云电脑查一下阿里云 ECS 的价格'), '查一下阿里云 ECS 的价格');
  assert.equal(goal('请在云端浏览器里打开 example.com，告诉我标题'), '打开 example.com，告诉我标题');
  assert.equal(goal('帮我用云电脑下载这份报告并统计行数'), '下载这份报告并统计行数');
  assert.equal(goal('让云桌面帮我看看 github.com/trending 今天有什么'), '看看 github.com/trending 今天有什么');
  // 工作台输入框的写法：冒号后面整段都是目标。
  assert.equal(goal('用云电脑：状态监控页 status.aliyun.com 现在有没有故障'), '状态监控页 status.aliyun.com 现在有没有故障');
  for (const text of [
    '云电脑是什么', '用云电脑能做什么？', '打开云电脑', '打开云电脑看看', '用云电脑吗', '你用云电脑了吗', '用云电脑安全吗', '用云电脑要钱吗', '用云电脑！！',
    '让云电脑停下来', '让云电脑停止当前任务', '在云电脑上那个任务取消掉', '在云电脑上的任务跑完了没', '上次云电脑那个任务怎么样了',
    '用云电脑之前，先用美团查一下陶陶居要排多久', '让云电脑的部署脚本支持 arm64，用 codex 在 ~/MyProject/personal-agent 做',
    '通过云电脑给海底捞打电话订位', '用云电脑帮我在美团取个号，门店：海底捞', '用云电脑看起来不错', '帮我查一下阿里云 ECS 的价格', '用云电脑：',
  ]) {
    assert.equal(computerDecision(text), undefined, text);
  }
  const parsed = parseDecision('{"action":"new_task","kind":"computer_task","title":"云电脑查价格","args":{"goal":"查价格"}}', []);
  assert.equal(parsed.action === 'new_task' && parsed.kind, 'computer_task');

  // 点名云电脑的排在「附近餐厅」规则前面；没点名的照旧走手机。
  const app = await setup({ approval: { auto: true } });
  const kind = async (text: string) => {
    await app.control.ingest(dm(text));
    await app.control.idle();
    return (app.store.db.prepare('SELECT kind FROM tasks ORDER BY rowid DESC LIMIT 1').get() as { kind: string } | undefined)?.kind;
  };
  assert.equal(await kind('用云电脑查一下我家附近的餐厅'), 'computer_task');
  assert.equal(await kind('通过云电脑给海底捞打电话订位，电话 02012345678'), 'phone_call', '没有以办事动词开头的不截走，仍按原来的规则走');
});
