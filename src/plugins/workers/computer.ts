// computer_task：把任务交给云电脑执行。
// 提交后任务在云端异步跑，这里只保存 runId 并定时回查，所以本机重启、断网或合盖都不影响云端执行；
// 提交带幂等键，重复派发拿到的是同一个 run，不会跑第二遍。
import { createHash } from 'node:crypto';
import type { WorkerTools } from '../../core/plugin.ts';
import type { Task, WorkerOutcome } from '../../core/types.ts';
import { ComputerUnreachable, type ComputerLike } from '../../computer/remote.ts';
import type { Run } from '../../computer/types.ts';

export interface ComputerWorkerOptions {
  computer: ComputerLike;
  /** 工作台里云电脑页的地址，写进需要接管的通知里 */
  workbenchUrl?: () => string | undefined;
  /** 回查间隔（秒） */
  pollSec?: number;
  /** 连续连不上多久之后放弃等待（分钟） */
  giveUpMinutes?: number;
}

interface Checkpoint {
  args?: { goal?: string };
  approvalId?: string;
  actionId?: string;
  runId?: string;
  cursor?: number;
  question?: string;
  unreachableSince?: string;
  pausedNotified?: boolean;
}

const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

export function formatComputerResult(run: Run, name: string): string {
  const seconds = run.startedAt && run.endedAt ? Math.round((Date.parse(run.endedAt) - Date.parse(run.startedAt)) / 1000) : undefined;
  const lines = [run.success === false ? `${name}没有完成目标，已查到的情况：` : `${name}已完成：`, '', run.result ?? '（没有给出结论）'];
  if (run.sources?.length) lines.push('', '来源：', ...run.sources.map((s) => `- ${s}`));
  lines.push('', `（${run.steps} 步${seconds === undefined ? '' : `，用时 ${seconds} 秒`}；轨迹：pa computer show ${run.id}）`);
  return lines.join('\n');
}

export async function computerTask(task: Task, cp: Checkpoint, answers: string[], tools: WorkerTools, opts: ComputerWorkerOptions): Promise<WorkerOutcome> {
  const { computer } = opts;
  const name = computer.opts.name;
  if (!computer.opts.enabled) return { status: 'failed', error: '云电脑没有启用。在 config/config.json 里配置 computer.enabled 和 computer.ssh.target（见 docs/computer.md）。' };
  const goal = String(cp.args?.goal ?? '').trim();
  if (!goal) return { status: 'failed', error: '缺少要在云电脑上完成的目标' };
  const pollMs = (opts.pollSec ?? 8) * 1000;
  const later = (ms: number, note?: string): WorkerOutcome => ({ status: 'waiting_event', checkpoint: cp, wakeAt: new Date(tools.now().getTime() + ms).toISOString(), note });

  /** 连不上时先等：任务（如果已提交）在云端照常执行。 */
  const unreachable = async (error: Error): Promise<WorkerOutcome> => {
    const first = !cp.unreachableSince;
    const since = (cp.unreachableSince ??= tools.now().toISOString());
    const minutes = (tools.now().getTime() - Date.parse(since)) / 60_000;
    if (minutes > (opts.giveUpMinutes ?? 30)) {
      return {
        status: 'failed', traceStatus: 'incomplete',
        error: cp.runId
          ? `已经 ${Math.round(minutes)} 分钟连不上${name}，任务结果未知（它可能仍在云端执行）。连上后用 pa computer show ${cp.runId} 查看。`
          : `已经 ${Math.round(minutes)} 分钟连不上${name}，任务没有提交。${error.message}`,
      };
    }
    if (first) await tools.notify(cp.runId ? `${name}暂时连不上，任务在云端继续执行，连上后我会取回结果。` : `${name}暂时连不上，我会继续重试。（${short(error.message, 120)}）`);
    return later(20_000, 'computer_unreachable');
  };

  if (!cp.runId) {
    const plan = { goal, computer: name, maxSteps: computer.opts.maxSteps, timeoutSec: computer.opts.timeoutSec };
    if (!tools.autoApprove('computer_task', plan) && (!cp.approvalId || !tools.isApproved(cp.approvalId, plan))) {
      cp.approvalId = tools.requestApproval(`在${name}上执行`, plan);
      return {
        status: 'waiting_user', reason: 'approval', approvalId: cp.approvalId, checkpoint: cp,
        prompt: `请审批：在 **${name}** 上用浏览器和终端完成下面的任务。不会登录账号、付款或提交表单，遇到这些会先问你。\n\n${short(goal, 1200)}`,
      };
    }
    const key = createHash('sha1').update(JSON.stringify(plan)).digest('hex').slice(0, 16);
    const action = tools.actions.prepare('computer_run', key, plan);
    if (action.state === 'committed') return { status: 'done', summary: action.result ?? '已执行，请查看先前的记录' };
    // 上次提交的结果不明也可以再提交：云端按幂等键去重，返回的是同一个 run。
    tools.actions.markUnknown(action.id);
    try {
      const client = await computer.client();
      const { run } = await client.submit({ goal, maxSteps: plan.maxSteps, timeoutSec: plan.timeoutSec, idempotencyKey: action.id });
      cp.runId = run.id;
      cp.actionId = action.id;
      cp.cursor = 0;
      cp.unreachableSince = undefined;
      tools.log(`已提交到${name}：${run.id}`);
    } catch (e) {
      if (e instanceof ComputerUnreachable) return unreachable(e);
      tools.actions.fail(action.id, (e as Error).message);
      return { status: 'failed', error: `没能提交到${name}：${(e as Error).message}` };
    }
  }

  let run: Run;
  try {
    const client = await computer.client();
    if (answers.length && cp.question) {
      // 任务已经不在等回答（比如被停掉）时云端会拒绝，按最新状态处理即可。
      await client.answer(cp.runId, answers.at(-1)!).catch((e) => {
        if (e instanceof ComputerUnreachable) throw e;
      });
      cp.question = undefined;
    }
    const page = await client.events(cp.runId, cp.cursor ?? 0);
    run = page.run;
    cp.cursor = page.events.at(-1)?.seq ?? cp.cursor;
    for (const e of page.events) if (e.type === 'step') tools.log(`${name} ${e.step}. ${e.text}`);
    if (cp.unreachableSince) {
      cp.unreachableSince = undefined;
      tools.log(`已重新连上${name}`);
    }
  } catch (e) {
    if (e instanceof ComputerUnreachable) return unreachable(e);
    return { status: 'failed', error: `查询${name}上的任务失败：${(e as Error).message}` };
  }

  switch (run.status) {
    case 'done': {
      const summary = formatComputerResult(run, name);
      if (cp.actionId) tools.actions.commit(cp.actionId, summary);
      return { status: 'done', summary };
    }
    case 'failed':
    case 'stopped':
    case 'interrupted': {
      const reason = run.status === 'stopped' ? '任务已在云端停止。' : (run.error ?? '任务失败');
      if (cp.actionId) tools.actions.fail(cp.actionId, reason);
      const partial = run.result ? `\n\n已经查到的内容：\n${short(run.result, 1500)}` : '';
      return { status: 'failed', traceStatus: run.status === 'failed' ? 'error' : 'incomplete', error: `${name}：${reason}${partial}\n（轨迹：pa computer show ${run.id}）` };
    }
    case 'waiting_user': {
      if (run.question && run.question !== cp.question) {
        cp.question = run.question;
        const page = opts.workbenchUrl?.();
        const how = run.takeover
          ? `\n\n需要你到云桌面上亲自操作：${page ? `打开 ${page}` : '运行 pa computer open'}，切到「手动接管」，做完后切回「云端接管」，再回复我「好了」。接管期间 Agent 不操作也不截图。`
          : '';
        return { status: 'waiting_user', reason: 'question', checkpoint: cp, prompt: `${name}上的 Agent 问：${run.question}${how}` };
      }
      return later(pollMs, 'computer_waiting_answer');
    }
    case 'paused':
      if (!cp.pausedNotified) {
        cp.pausedNotified = true;
        tools.log(`${name}正由用户手动接管，任务暂停`);
      }
      return later(pollMs, 'computer_paused');
    default:
      cp.pausedNotified = false;
      return later(pollMs, 'computer_running');
  }
}

/** 用户取消任务时让云端也停下。返回给用户看的一句说明。 */
export async function cancelComputerTask(cp: Checkpoint | undefined, opts: ComputerWorkerOptions): Promise<string | undefined> {
  if (!cp?.runId) return undefined;
  const name = opts.computer.opts.name;
  try {
    const r = await (await opts.computer.client()).stop(cp.runId);
    return r.confirmed ? `${name}已确认停止。` : `已向${name}发出停止请求，它还没有确认停下。`;
  } catch (e) {
    return e instanceof ComputerUnreachable
      ? `${name}现在连不上，没法确认云端的任务是否停下。连上后可运行 pa computer stop ${cp.runId}。`
      : `让${name}停止时出错：${(e as Error).message}`;
  }
}
