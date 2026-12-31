// 跨应用多步 Orchestrator：把手机、云电脑、公开检索、电话、上下文召回组合成「Plan → Execute → Observe → Replan/Fallback」循环。
import type { InboundEvent, Task, WorkerOutcome } from '../../core/types.ts';
import type { StopReceipt, WorkerTools } from '../../core/plugin.ts';
import { PRIVATE_MOBILE_FILLED, PRIVATE_MOBILE_WAIT, type MobileOptions } from '../../mobile/runtime.ts';
import { prewarmMobileWorker } from '../../mobile/warm-worker.ts';
import { mobileTask } from './mobile.ts';
import { cancelComputerTask, computerTask, formatComputerStepKey, type ComputerCheckpoint, type ComputerWorkerOptions } from './computer.ts';
import { publicLookupTask, type PublicLookup } from './public-lookup.ts';
import { cancelPhoneCall, phoneCall, type PhoneOptions } from './phone.ts';

export type OrchestrateTool = 'mobile_task' | 'computer_task' | 'public_lookup' | 'phone_call' | 'context_recall';

export interface OrchestrateStep {
  id?: string;
  title?: string;
  tool: OrchestrateTool;
  args: Record<string, unknown>;
  fallback?: Omit<OrchestrateStep, 'fallback'>;
}

export interface OrchestratePlanInput {
  goal: string;
  steps: OrchestrateStep[];
  maxSteps?: number;
  autoFallback?: boolean;
}

export interface OrchestrateCompletedStep {
  stepId: string;
  title: string;
  tool: OrchestrateTool;
  ok: boolean;
  summary: string;
}

export interface OrchestratePlanner {
  replan?(input: {
    goal: string;
    completed: OrchestrateCompletedStep[];
    failedStep: OrchestrateStep;
    error: string;
    remainingSteps: OrchestrateStep[];
    runtimeHealth?: unknown;
  }): Promise<
    | { action: 'fallback'; step: OrchestrateStep; note?: string }
    | { action: 'continue'; note?: string }
    | { action: 'finish'; summary?: string }
  >;
  synthesize?(input: { goal: string; completed: OrchestrateCompletedStep[] }): Promise<string>;
}

export interface OrchestrateDeps {
  mobile?: MobileOptions;
  computer?: ComputerWorkerOptions;
  publicLookup?: PublicLookup;
  phone?: PhoneOptions;
  planner?: OrchestratePlanner;
  getRuntimeHealth?: () => unknown;
}

export interface OrchestrateCheckpoint {
  args?: OrchestratePlanInput & Record<string, unknown>;
  traceId?: string;
  requestId?: string;
  steps?: OrchestrateStep[];
  currentIndex?: number;
  completed?: OrchestrateCompletedStep[];
  subCheckpoint?: Record<string, unknown>;
  usedFallback?: number;
  replans?: number;
  activeTool?: OrchestrateTool;
  humanVerification?: boolean;
  waitReason?: string;
  waitPrompt?: string;
  waitContext?: unknown;
  previewResult?: unknown;
}

export const ORCHESTRATE_TOOLS: readonly OrchestrateTool[] = [
  'mobile_task',
  'computer_task',
  'public_lookup',
  'phone_call',
  'context_recall',
];

function isReadOnlyStep(step: OrchestrateStep): boolean {
  if (step.tool === 'phone_call') return false;
  if (step.tool !== 'mobile_task') return true;
  const args = step.args ?? {};
  return (
    args.takeTicket !== true &&
    typeof args.writeAction !== 'string' &&
    args.privateFormOnly !== true &&
    args.currentApp !== true &&
    args.scenario !== 'event_registration' &&
    args.scenario !== 'meituan_waima'
  );
}

function buildContextPrefix(completed: OrchestrateCompletedStep[]): string {
  const okSteps = completed.filter((c) => c.ok && c.summary && c.summary !== PRIVATE_MOBILE_WAIT && c.summary !== PRIVATE_MOBILE_FILLED);
  if (!okSteps.length) return '';
  const body = okSteps.map((c) => `- [${c.title}] ${c.summary}`).join('\n');
  return body.length <= 1500 ? body : `${body.slice(0, 1499)}…`;
}

function injectPriorContext(step: OrchestrateStep, completed: OrchestrateCompletedStep[]): Record<string, unknown> {
  const args = { ...(step.args ?? {}) };
  const prefix = buildContextPrefix(completed);
  if (!prefix) return args;
  if (step.tool === 'public_lookup' || step.tool === 'context_recall') {
    const base = String(args.query ?? '').trim();
    args.query = base ? `${base}\n\n前置步骤已查到的信息：\n${prefix}` : prefix;
  } else if (step.tool === 'mobile_task' || step.tool === 'computer_task') {
    const base = String(args.goal ?? '').trim();
    args.goal = base ? `前置步骤已查到的信息：\n${prefix}\n\n当前步骤目标：${base}` : prefix;
  }
  return args;
}

function stepLabel(step: OrchestrateStep, index: number): string {
  if (step.title?.trim()) return step.title.trim();
  const names: Record<OrchestrateTool, string> = {
    mobile_task: '手机操作',
    computer_task: '云电脑查询',
    public_lookup: '公开网页检索',
    phone_call: '电话确认',
    context_recall: '上下文检索',
  };
  return `步骤 ${index + 1}（${names[step.tool] ?? step.tool}）`;
}

function deterministicFallback(
  step: OrchestrateStep,
  goal: string,
  tools: WorkerTools,
  deps: OrchestrateDeps,
): OrchestrateStep | undefined {
  if (!isReadOnlyStep(step)) return undefined;
  const health = deps.getRuntimeHealth?.() as { computerHealth?: { online?: boolean | 'unknown' } } | undefined;
  const computerReady = !tools.guestTask && !!deps.computer?.computer.opts.enabled && health?.computerHealth?.online !== false;
  const textGoal = String(step.args?.goal ?? step.args?.query ?? goal).trim() || goal;
  if (step.tool === 'mobile_task') {
    if (computerReady) {
      return { id: `${step.id ?? 'step'}_fb`, title: '改用云电脑查询', tool: 'computer_task', args: { goal: textGoal } };
    }
    if (deps.publicLookup) {
      return { id: `${step.id ?? 'step'}_fb`, title: '改用公开网页检索', tool: 'public_lookup', args: { query: textGoal } };
    }
  } else if (step.tool === 'public_lookup' && computerReady) {
    return { id: `${step.id ?? 'step'}_fb`, title: '改用云电脑查询', tool: 'computer_task', args: { goal: textGoal } };
  }
  return undefined;
}

async function runSingleStep(
  task: Task,
  step: OrchestrateStep,
  subCp: Record<string, unknown>,
  answers: string[],
  tools: WorkerTools,
  deps: OrchestrateDeps,
): Promise<WorkerOutcome> {
  if (tools.guestTask && (step.tool === 'computer_task' || step.tool === 'phone_call')) {
    return { status: 'failed', error: '访客权限不支持云电脑或电话操作。' };
  }
  const subTask: Task = { ...task, kind: step.tool, title: step.title || task.title, checkpoint: subCp };
  switch (step.tool) {
    case 'mobile_task':
      if (!deps.mobile) return { status: 'failed', error: '没有配置手机工具（config.mobile）' };
      return mobileTask(subTask, subCp, tools, deps.mobile);
    case 'computer_task':
      if (!deps.computer) return { status: 'failed', error: '云电脑没有启用' };
      return computerTask(subTask, subCp as any, answers, tools, deps.computer);
    case 'public_lookup':
      return publicLookupTask(
        (subCp.args as any)?.query,
        deps.publicLookup,
        tools.now().toLocaleDateString('sv-SE'),
        typeof (subCp.args as any)?.homepage === 'string' ? (subCp.args as any).homepage : undefined,
        tools.publicLookupTrace,
      );
    case 'phone_call':
      if (!deps.phone) return { status: 'failed', error: '没有配置电话工具（config.phone）' };
      return phoneCall(subTask, subCp as any, answers, tools, deps.phone);
    case 'context_recall': {
      const q = String((subCp.args as any)?.query ?? '').trim();
      if (!q) return { status: 'failed', error: '缺少检索关键词' };
      const hits = tools.context.recall(q, { limit: 8 });
      if (!hits.length) return { status: 'done', summary: `未在历史会话中检索到与「${q.slice(0, 40)}」直接相关的内容。` };
      const lines = hits.slice(0, 6).map((h) => `- [${h.harness}｜${h.title ?? h.sessionId.slice(0, 8)}] ${h.text.replace(/\s+/g, ' ').slice(0, 180)}`);
      return { status: 'done', summary: `找到 ${hits.length} 条相关上下文：\n${lines.join('\n')}` };
    }
  }
}

export async function orchestrateTask(
  task: Task,
  cp: OrchestrateCheckpoint,
  inbox: InboundEvent[],
  tools: WorkerTools,
  deps: OrchestrateDeps,
): Promise<WorkerOutcome> {
  const rawArgs = cp.args;
  if (!rawArgs || !Array.isArray(rawArgs.steps) || !rawArgs.steps.length) {
    return { status: 'failed', error: '缺少多步编排计划（steps）' };
  }
  const maxSteps = Math.max(1, Math.min(rawArgs.maxSteps ?? 6, 6));
  if (!cp.steps) {
    cp.steps = rawArgs.steps.slice(0, maxSteps).map((s, idx) => ({ ...s, id: s.id || `step_${idx + 1}` }));
    cp.currentIndex = 0;
    cp.completed = [];
    cp.replans = 0;
  }
  const goal = String(rawArgs.goal ?? task.title).trim();
  const answers = inbox.filter((e) => e.source === 'control').map((e) => e.payload as any).filter((c) => c?.type === 'answer' && c.text).map((c) => String(c.text));

  while ((cp.currentIndex ?? 0) < cp.steps.length) {
    tools.mobileSignal?.throwIfAborted();
    const idx = cp.currentIndex ?? 0;
    const step = cp.steps[idx];
    const title = stepLabel(step, idx);
    const stepId = step.id || `step_${idx + 1}`;
    const stepKey = formatComputerStepKey(idx, stepId);
    const resuming = Boolean(cp.subCheckpoint);
    const subCp: Record<string, unknown> = cp.subCheckpoint ?? {
      args: injectPriorContext(step, cp.completed ?? []),
      traceId: cp.traceId,
      stepKey,
      ...(task.requestId ?? cp.requestId ? { requestId: task.requestId ?? cp.requestId } : {}),
    };
    if (typeof subCp.stepKey !== 'string') subCp.stepKey = stepKey;
    if (resuming && cp.humanVerification === false && typeof (cp as any).humanResumeAttempt === 'number') {
      subCp.humanVerification = false;
      subCp.humanResumeAttempt = (cp as any).humanResumeAttempt;
    }
    cp.activeTool = step.tool;
    cp.subCheckpoint = subCp;
    if (tools.checkpointStep?.(cp)===false) return {status:'waiting_device',checkpoint:cp};
    // 跨 App 多步编排：执行当前手机步骤时，若后续还有只读手机步骤，后台预热一个全新单次待命进程，
    // 让下一步跳过 ~1.3s（高负载下 7–41s）的 2,400+ 模块冷导入，且绝不跨步骤共享状态。
    if (
      step.tool === 'mobile_task' &&
      deps.mobile?.enabled &&
      deps.mobile.warmWorker !== false &&
      !deps.mobile.run &&
      cp.steps.slice(idx + 1).some((next) => next.tool === 'mobile_task' && isReadOnlyStep(next))
    ) {
      prewarmMobileWorker(deps.mobile, { autoReplenish: false });
    }
    tools.log(`编排执行 ${stepId}（${step.tool}）：${title}`);
    const outcome = await runSingleStep(task, step, subCp, resuming ? answers : [], tools, deps);
    if (step.tool === 'phone_call' && tools.mobileSignal?.aborted) {
      const sub = (outcome && 'checkpoint' in outcome && outcome.checkpoint ? outcome.checkpoint : subCp) as Record<string, unknown>;
      cp.subCheckpoint = sub;
      if (outcome.status === 'failed' && outcome.outcome === 'unknown') {
        return { ...outcome, checkpoint: cp } as WorkerOutcome;
      }
      if (outcome.status === 'waiting_event') {
        return { ...outcome, checkpoint: cp };
      }
      return {
        status: 'waiting_event',
        checkpoint: cp,
        wakeAt: new Date(tools.now().getTime() + 30_000).toISOString(),
        note: '电话步骤在取消期间结束，移交控制层核对挂断状态',
      };
    }
    tools.mobileSignal?.throwIfAborted();

    if (outcome.status === 'waiting_user' || outcome.status === 'waiting_event' || outcome.status === 'waiting_device') {
      const sub = (outcome.checkpoint ?? subCp) as Record<string, unknown>;
      cp.subCheckpoint = sub;
      cp.humanVerification = sub.humanVerification === true;
      cp.waitReason = typeof sub.waitReason === 'string' ? sub.waitReason : undefined;
      cp.waitPrompt = typeof sub.waitPrompt === 'string' ? sub.waitPrompt : undefined;
      cp.waitContext = sub.waitContext;
      cp.previewResult = sub.previewResult;
      return { ...outcome, checkpoint: cp };
    }

    // 清掉已完结子步骤的等待态
    cp.subCheckpoint = undefined;
    cp.humanVerification = undefined;
    cp.waitReason = undefined;
    cp.waitPrompt = undefined;
    cp.waitContext = undefined;
    cp.previewResult = undefined;

    if (outcome.status === 'done') {
      cp.completed = [...(cp.completed ?? []), { stepId, title, tool: step.tool, ok: true, summary: outcome.summary }];
      cp.currentIndex = idx + 1;
      continue;
    }

    // A lost receipt can hide an executed action. Neither fallback nor replanning may repeat it.
    if (outcome.outcome==='unknown') return outcome;
    // 失败观察：先查静态 fallback → 再查 LLM replan → 再查离线只读自动降级
    const error = outcome.error;
    if (step.fallback && cp.usedFallback !== idx) {
      cp.usedFallback = idx;
      const fbStep: OrchestrateStep = { ...step.fallback, id: `${stepId}_fb` };
      cp.steps[idx] = fbStep;
      await tools.notify(`「${title}」未成功（${error.slice(0, 80)}），自动切换备选路线：${stepLabel(fbStep, idx)}。`);
      continue;
    }

    if (deps.planner?.replan && (cp.replans ?? 0) < 2) {
      try {
        const decision = await deps.planner.replan({
          goal,
          completed: cp.completed ?? [],
          failedStep: step,
          error,
          remainingSteps: cp.steps.slice(idx + 1),
          runtimeHealth: deps.getRuntimeHealth?.(),
        });
        tools.mobileSignal?.throwIfAborted();
        cp.replans = (cp.replans ?? 0) + 1;
        if (decision.action === 'fallback' && decision.step && ORCHESTRATE_TOOLS.includes(decision.step.tool)) {
          cp.steps[idx] = { ...decision.step, id: `${stepId}_replan_${cp.replans}` };
          if (decision.note) await tools.notify(decision.note);
          continue;
        }
        if (decision.action === 'finish') {
          cp.completed = [...(cp.completed ?? []), { stepId, title, tool: step.tool, ok: false, summary: error }];
          if (decision.summary?.trim() && cp.completed.some((c) => c.ok)) {
            cp.activeTool = undefined;
            return { status: 'done', summary: decision.summary.trim() };
          }
          cp.currentIndex = cp.steps.length;
          break;
        }
      } catch {
        tools.mobileSignal?.throwIfAborted();
        /* 重规划失败则走离线确定性降级 */
      }
    }

    if (rawArgs.autoFallback !== false && cp.usedFallback !== idx) {
      const fb = deterministicFallback(step, goal, tools, deps);
      if (fb) {
        cp.usedFallback = idx;
        cp.steps[idx] = fb;
        await tools.notify(`「${title}」受阻（${error.slice(0, 80)}），已自动改用${fb.title ?? fb.tool}继续。`);
        continue;
      }
    }

    cp.completed = [...(cp.completed ?? []), { stepId, title, tool: step.tool, ok: false, summary: error }];
    cp.currentIndex = idx + 1;
  }

  cp.activeTool = undefined;
  tools.checkpointStep?.(cp);
  const completed = cp.completed ?? [];
  if (!completed.some((c) => c.ok)) {
    const details = completed.map((c) => `- ${c.title}：${c.summary}`).join('\n');
    return { status: 'failed', error: details || '多步任务未能完成。' };
  }
  if (completed.length === 1 && completed[0].ok) {
    return { status: 'done', summary: completed[0].summary };
  }
  if (deps.planner?.synthesize) {
    try {
      const text = await deps.planner.synthesize({ goal, completed });
      if (text.trim()) return { status: 'done', summary: text.trim() };
    } catch {
      /* 回退到结构化汇总 */
    }
  }
  const summary = completed
    .map((c, i) => `${i + 1}. **${c.title}**（${c.ok ? '完成' : '未完成'}）：\n${c.summary}`)
    .join('\n\n');
  return { status: 'done', summary };
}

export async function cancelOrchestrateTask(
  task: Pick<Task, 'id'>,
  cp: OrchestrateCheckpoint | undefined,
  deps: Pick<OrchestrateDeps, 'computer' | 'phone'>,
): Promise<StopReceipt | undefined> {
  if (cp?.activeTool === 'phone_call' && deps.phone) {
    return cancelPhoneCall(task, cp.subCheckpoint as any, deps.phone);
  }
  if (cp?.activeTool === 'computer_task' && deps.computer) {
    const rawSub = cp.subCheckpoint as ComputerCheckpoint | undefined;
    let subCp = rawSub;
    if (!subCp?.stepKey && typeof cp.currentIndex === 'number' && Array.isArray(cp.steps)) {
      const step = cp.steps[cp.currentIndex];
      const stepId = step?.id || `step_${cp.currentIndex + 1}`;
      subCp = { ...(rawSub ?? {}), stepKey: formatComputerStepKey(cp.currentIndex, stepId) };
    }
    return cancelComputerTask(task, subCp, deps.computer);
  }
  return undefined;
}
