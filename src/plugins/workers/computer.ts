// computer_task：把任务交给云电脑执行。
// 提交后任务在云端异步跑，这里只保存 runId 并定时回查，所以本机重启、断网或合盖都不影响云端执行；
// 提交带幂等键，重复派发拿到的是同一个 run，不会跑第二遍。
import { createHash } from 'node:crypto';
import type { StopReceipt, WorkerTools } from '../../core/plugin.ts';
import type { Task, WorkerOutcome } from '../../core/types.ts';
import { ComputerUnreachable, type ComputerLike } from '../../computer/remote.ts';
import { FINAL_STATUSES, type Run } from '../../computer/types.ts';

export interface ComputerWorkerOptions {
  computer: ComputerLike;
  /** 工作台里云电脑页的地址，写进需要接管的通知里 */
  workbenchUrl?: () => string | undefined;
  /** 回查间隔（秒） */
  pollSec?: number;
  /** 连续连不上多久之后放弃等待（分钟） */
  giveUpMinutes?: number;
}

export interface ComputerCheckpoint {
  args?: { goal?: string };
  approvalId?: string;
  actionId?: string;
  runId?: string;
  stepKey?: string;
  cursor?: number;
  question?: string;
  questionStep?: number;
  questionTakeover?: boolean;
  /** 用户的回答还没送到云端（当时连不上），下次回查时重送 */
  pendingAnswer?: string;
  unreachableSince?: string;
  pausedNotified?: boolean;
}

const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** 为多步编排生成稳定、有界（<=48 字符）的步骤幂等后缀，避免同任务多步或 fallback 碰撞。 */
export function formatComputerStepKey(index: number, stepId: string): string {
  const raw = `${index}:${stepId}`;
  if (raw.length <= 48) return raw;
  return `${raw.slice(0, 35)}_${createHash('sha1').update(raw).digest('hex').slice(0, 12)}`;
}

/** 一个任务（或编排里的一个步骤）在云端只对应一个 run：带 stepKey 时附步骤后缀，取消和回查复用同一键。 */
export const idempotencyKey = (task: Pick<Task, 'id'>, cp?: { stepKey?: string }): string =>
  cp?.stepKey ? `task:${task.id}:${cp.stepKey}` : `task:${task.id}`;

/** Identical wording can recur in a later step. Refresh older unversioned waits before answering. */
function sameQuestion(cp: ComputerCheckpoint, run: Run): boolean {
  return run.id===cp.runId && run.status==='waiting_user' && !!cp.question && run.question===cp.question &&
    cp.questionStep!==undefined && run.steps===cp.questionStep && !!run.takeover===cp.questionTakeover;
}

export function formatComputerResult(run: Run, name: string): string {
  const seconds = run.startedAt && run.endedAt ? Math.round((Date.parse(run.endedAt) - Date.parse(run.startedAt)) / 1000) : undefined;
  const lines = [run.success === false ? `${name}没有完成目标，已查到的情况：` : `${name}已完成：`, '', run.result ?? '（没有给出结论）'];
  if (run.sources?.length) lines.push('', '来源：', ...run.sources.map((s) => `- ${s}`));
  lines.push('', `（${run.steps} 步${seconds === undefined ? '' : `，用时 ${seconds} 秒`}；轨迹：pa computer show ${run.id}）`);
  return lines.join('\n');
}

export async function computerTask(task: Task, cp: ComputerCheckpoint, answers: string[], tools: WorkerTools, opts: ComputerWorkerOptions): Promise<WorkerOutcome> {
  const { computer } = opts;
  const name = computer.opts.name;
  if (!computer.opts.enabled) return { status: 'failed', error: '云电脑没有启用。在 config/config.json 里配置 computer.enabled 和 computer.ssh.target（部署见 deploy/computer/deploy.sh）。' };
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
        prompt: `请审批：在 **${name}** 上用浏览器和终端完成下面的任务。按约定它不登录账号、不付款、不提交表单，遇到这些会先问你。\n\n${short(goal, 1200)}`,
      };
    }
    const actionInput = cp.stepKey ? { ...plan, stepKey: cp.stepKey } : plan;
    const key = createHash('sha1').update(JSON.stringify(actionInput)).digest('hex').slice(0, 16);
    const action = tools.actions.prepare('computer_run', key, plan);
    if (action.state === 'committed') return { status: 'done', summary: action.result ?? '已执行，请查看先前的记录' };
    // 上次提交的结果不明也可以再提交：云端按幂等键去重，返回的是同一个 run。
    tools.actions.markUnknown(action.id);
    try {
      const client = await computer.client();
      tools.mobileSignal?.throwIfAborted();
      const { run } = await client.submit({ goal, maxSteps: plan.maxSteps, timeoutSec: plan.timeoutSec, idempotencyKey: idempotencyKey(task, cp) });
      tools.mobileSignal?.throwIfAborted();
      cp.runId = run.id;
      cp.actionId = action.id;
      cp.cursor = 0;
      cp.unreachableSince = undefined;
      tools.log(`已提交到${name}：${run.id}`);
    } catch (e) {
      tools.mobileSignal?.throwIfAborted();
      if (e instanceof ComputerUnreachable) {
        tools.reportHealth?.('computer', false, e.message);
        return unreachable(e);
      }
      tools.actions.fail(action.id, (e as Error).message);
      return { status: 'failed', error: `没能提交到${name}：${(e as Error).message}` };
    }
  }

  let run: Run;
  // Connecting itself can fail. Keep the answer tied to the original question until we can check it.
  if (answers.length && cp.question) cp.pendingAnswer = answers.at(-1);
  try {
    const client = await computer.client();
    tools.mobileSignal?.throwIfAborted();
    if (cp.pendingAnswer !== undefined) {
      const current = await client.run(cp.runId);
      tools.mobileSignal?.throwIfAborted();
      if (sameQuestion(cp,current)) {
        await client.answer(cp.runId, cp.pendingAnswer).catch((e) => {
          if (e instanceof ComputerUnreachable) throw e;
        });
      }
      cp.pendingAnswer = undefined;
      cp.question = undefined;
      cp.questionStep = undefined;
      cp.questionTakeover = undefined;
    }
    const page = await client.events(cp.runId, cp.cursor ?? 0);
    tools.mobileSignal?.throwIfAborted();
    tools.reportHealth?.('computer', true);
    run = page.run;
    cp.cursor = page.events.at(-1)?.seq ?? cp.cursor;
    for (const e of page.events) if (e.type === 'step') tools.log(`${name} ${e.step}. ${e.text}`);
    if (cp.unreachableSince) {
      cp.unreachableSince = undefined;
      tools.log(`已重新连上${name}`);
    }
  } catch (e) {
    tools.mobileSignal?.throwIfAborted();
    if (e instanceof ComputerUnreachable) {
      tools.reportHealth?.('computer', false, e.message);
      return unreachable(e);
    }
    return { status: 'failed', error: `查询${name}上的任务失败：${(e as Error).message}` };
  }

  switch (run.status) {
    case 'done': {
      const summary = formatComputerResult(run, name);
      // Agent 自己说目标没达成：把查到的内容交给用户，但任务不能记成完成。
      if (run.success === false) {
        if (cp.actionId) tools.actions.fail(cp.actionId, summary);
        return { status: 'failed', traceStatus: 'incomplete', error: summary };
      }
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
      if (run.question && !sameQuestion(cp,run)) {
        cp.question = run.question;
        cp.questionStep = run.steps;
        cp.questionTakeover = !!run.takeover;
        const page = opts.workbenchUrl?.();
        const how = run.takeover
          ? `\n\n需要你到云桌面上亲自操作：${page ? `打开 ${page}` : '运行 pa computer open'}，切到「手动接管」，做完后切回「云端接管」，再回复我「好了」。接管期间 Agent 不操作也不截图。`
          : '';
        return { status: 'waiting_user', reason: 'question', checkpoint: cp, prompt: `${name}上的 Agent 问：${run.question}${how}` };
      }
      return later(pollMs, 'computer_waiting_answer');
    }
    case 'paused':
      cp.question = undefined;
      if (!cp.pausedNotified) {
        cp.pausedNotified = true;
        tools.log(`${name}正由用户手动接管，任务暂停`);
      }
      return later(pollMs, 'computer_paused');
    default:
      cp.pausedNotified = false;
      // 云端已经不在等回答了（在别处答过）：这个问题作废，之后再问同样的话要重新转给用户。
      cp.question = undefined;
      return later(pollMs, 'computer_running');
  }
}

/**
 * 用户取消任务时让云端也停下，返回给用户看的一句说明。
 * 取消可能发生在提交途中或提交的答复丢了之后，这时检查点里还没有 run ID，所以按任务的幂等键去停：
 * 云端已经有对应的 run 就停掉；还没有就记下这个键，之后到达的那次提交不会执行。
 */
export async function cancelComputerTask(task: Pick<Task, 'id'>, cp: ComputerCheckpoint | undefined, opts: ComputerWorkerOptions): Promise<StopReceipt | undefined> {
  const name = opts.computer.opts.name;
  if (!opts.computer.opts.enabled) return undefined;
  const expectedKey = idempotencyKey(task, cp);
  try {
    const client = await opts.computer.client();
    const r = cp?.runId ? await client.stop(cp.runId) : await client.stopByKey(expectedKey);
    if (!r.run && r.confirmed && !cp?.runId) return {confirmed:true,note:`${name}上还没有开始执行，已确保不会再执行。`};
    if (r.run && ((cp?.runId && cp.runId !== r.run.id) || (r.run.idempotencyKey && r.run.idempotencyKey !== expectedKey))) {
      return {confirmed:false, runId:cp?.runId, note:'停止回执与当前任务不匹配，尚未确认停止。'};
    }
    if (r.run && r.confirmed) return stopReceipt(name, r.run);
    return {confirmed:false,runId:cp?.runId ?? r.run?.id,note:`已向${name}发出停止请求，它还没有确认停下。`};
  } catch (e) {
    if (e instanceof ComputerUnreachable) return {
      confirmed:false, runId:cp?.runId, note:`${name}现在连不上，没法确认云端的任务是否停下。`,
      cliHint:`连上后用 pa computer runs 查看，需要时运行 pa computer stop${cp?.runId ? ` ${cp.runId}` : ' <任务ID>'}。`,
    };
    return {confirmed:false, runId:cp?.runId, note:`未能确认${name}上的任务是否停下，请查看云电脑。`};
  }
}

function stopReceipt(name: string, run: Run): StopReceipt {
  const message: Partial<Record<Run['status'], string>> = {
    stopped: '已确认停止。',
    done: '上的任务已在停止前结束，请核对已执行的操作。',
    failed: '上的任务已失败并结束，请核对已执行的操作。',
    interrupted: '上的任务已中断，之前的操作结果待核对。',
  };
  return {
    confirmed: FINAL_STATUSES.includes(run.status), runId: run.id,
    note: `${name}${message[run.status] ?? '尚未确认停止，任务可能仍在运行。'}`,
  };
}

/** A status check cannot submit or stop a run, including after a lost submission receipt. */
export async function checkComputerStop(task: Task, opts: ComputerWorkerOptions): Promise<StopReceipt> {
  const cp = task.checkpoint as {
    stopRunId?: string;
    runId?: string;
    stepKey?: string;
    currentIndex?: number;
    steps?: Array<{ id?: string }>;
    subCheckpoint?: { runId?: string; stepKey?: string };
  } | undefined;
  const runId = cp?.stopRunId ?? (task.kind === 'orchestrate' ? cp?.subCheckpoint?.runId : cp?.runId);
  const client = await opts.computer.client();
  let stepRef: { stepKey?: string } | undefined = task.kind === 'orchestrate' ? cp?.subCheckpoint : cp;
  if (task.kind === 'orchestrate' && !stepRef?.stepKey && typeof cp?.currentIndex === 'number' && Array.isArray(cp.steps)) {
    const step = cp.steps[cp.currentIndex];
    const stepId = step?.id || `step_${cp.currentIndex + 1}`;
    stepRef = { stepKey: formatComputerStepKey(cp.currentIndex, stepId) };
  }
  const key = idempotencyKey(task, stepRef);
  const run = runId ? await client.run(runId) : (await client.runs(100)).find(r => r.idempotencyKey === key);
  if (!run || (runId && run.id !== runId) || (run.idempotencyKey && run.idempotencyKey !== key)) {
    return {confirmed:false, note:'尚未找到这次任务的云端记录，无法确认是否停下。'};
  }
  return stopReceipt(opts.computer.opts.name, run);
}

/**
 * 本机任务停在「等你回答」时不会自己回查。如果用户绕过本机服务直接答了云端（服务没运行时用命令行、
 * 或从别的设备），云端任务会继续甚至结束，本机任务却还在等。这里定期看一眼这些任务对应的云端任务：
 * 已经不在等同一个问题了，就把本机任务唤醒去回查。返回唤醒了几个。
 */
export async function wakeAnsweredComputerTasks(tasks: Task[], opts: ComputerWorkerOptions, wake: (taskId: string) => void): Promise<number> {
  const waiting = tasks.filter((t) => t.kind === 'computer_task' && t.state === 'waiting_user' && (t.checkpoint as ComputerCheckpoint | undefined)?.runId && (t.checkpoint as ComputerCheckpoint).question);
  if (!waiting.length) return 0;
  let woken = 0;
  try {
    const client = await opts.computer.client();
    for (const t of waiting) {
      const cp = t.checkpoint as ComputerCheckpoint;
      const run = await client.run(cp.runId!);
      if (sameQuestion(cp,run)) continue;
      wake(t.id);
      woken++;
    }
  } catch {
    /* 连不上就下一轮再看 */
  }
  return woken;
}
