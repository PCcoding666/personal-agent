// 内置 Worker：
//   run       —— 审批后让某个本地 harness 在指定目录执行一段任务
//   handoff   —— 把某个 harness 会话的上下文整理成接续说明，可选交给另一个 harness 继续
//   follow_up —— 跟进空闲但仍有错误的会话，会话恢复并正常结束后关闭
//   phone_call —— 审批后调用 voice-bot 的电话工具打电话（见 phone.ts）
//   computer_task —— 审批后交给云电脑执行，定时回查结果（见 computer.ts）
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Plugin, StopReceipt, WorkerRuntime, WorkerTools } from '../../core/plugin.ts';
import type { InboundEvent, Task, WorkerOutcome } from '../../core/types.ts';
import { publicLookupTask, type PublicLookup } from './public-lookup.ts';
import { cancelPhoneCall, checkPhoneStop, phoneCall, type PhoneOptions } from './phone.ts';
import { mobileTask } from './mobile.ts';
import type { MobileOptions } from '../../mobile/runtime.ts';
import { cancelComputerTask, checkComputerStop, computerTask, type ComputerWorkerOptions } from './computer.ts';
import { cancelOrchestrateTask, orchestrateTask, type OrchestratePlanner } from './orchestrate.ts';

interface RunArgs {
  harness: string;
  cwd?: string;
  prompt: string;
  resumeSessionId?: string;
}

interface Checkpoint {
  args?: Record<string, any>;
  stage?: 'awaiting_approval' | 'verify' | 'watching' | 'auto_approved';
  approvalId?: string;
  plan?: RunArgs;
  actionId?: string;
  errors?: number;
  expiresAt?: string;
}

export interface BuiltinWorkerOptions {
  defaultCwd: string;
  handoffDir: string; // 接续说明的落盘目录
  followUpHours?: number;
  publicLookup?: PublicLookup;
  phone?: PhoneOptions;
  mobile?: MobileOptions;
  computer?: ComputerWorkerOptions;
  orchestratePlanner?: OrchestratePlanner;
  getRuntimeHealth?: () => unknown;
}

export class BuiltinWorker implements WorkerRuntime {
  name = 'builtin';
  private opts: BuiltinWorkerOptions;
  constructor(opts: BuiltinWorkerOptions) {
    this.opts = opts;
  }

  setWorkerModel(model: string): void {
    if (this.opts.mobile) this.opts.mobile.model = model;
  }

  async run(task: Task, inbox: InboundEvent[], tools: WorkerTools): Promise<WorkerOutcome> {
    const cp: Checkpoint = (task.checkpoint as Checkpoint) ?? {};
    const cmds = inbox.filter((e) => e.source === 'control').map((e) => e.payload as any);
    // A denial queued by a previous version can still be present after restart.
    if (cmds.some((c) => c?.type === 'approval' && c.approve === false)) return { status: 'done', outcome:'rejected', summary: '已拒绝，未执行这次操作。' };

    switch (task.kind) {
      case 'public_lookup':
        return publicLookupTask(cp.args?.query, this.opts.publicLookup, tools.now().toLocaleDateString('sv-SE'), cp.args?.homepage, tools.publicLookupTrace);
      case 'mobile_task':
        if (!this.opts.mobile) return { status: 'failed', error: '没有配置手机工具（config.mobile）' };
        return mobileTask(task, cp, tools, this.opts.mobile);
      case 'computer_task':
        if (!this.opts.computer) return { status: 'failed', error: '云电脑没有启用。在 config/config.json 里配置 computer.enabled 和 computer.ssh.target（部署见 deploy/computer/deploy.sh）。' };
        return computerTask(task, cp as any, cmds.filter((c) => c?.type === 'answer' && c.text).map((c) => String(c.text)), tools, this.opts.computer);
      case 'run':
        return this.runTask(task, cp, tools);
      case 'handoff':
        return this.handoff(task, cp, tools);
      case 'follow_up':
        return this.followUp(task, cp, inbox, tools);
      case 'phone_call':
        if (!this.opts.phone) return { status: 'failed', error: '没有配置电话工具（config.phone）' };
        return phoneCall(task, cp as any, cmds.filter((c) => c?.type === 'answer' && c.text).map((c) => String(c.text)), tools, this.opts.phone);
      case 'orchestrate':
        return orchestrateTask(task, cp as any, inbox, tools, {
          mobile: this.opts.mobile,
          computer: this.opts.computer,
          publicLookup: this.opts.publicLookup,
          phone: this.opts.phone,
          planner: this.opts.orchestratePlanner,
          getRuntimeHealth: this.opts.getRuntimeHealth,
        });
      default:
        return { status: 'done', summary: `「${task.title}」已记录。` };
    }
  }

  async cancel(task: Task): Promise<StopReceipt | undefined> {
    if (task.kind === 'phone_call' && this.opts.phone) return cancelPhoneCall(task, task.checkpoint as any, this.opts.phone);
    if (task.kind === 'computer_task' && this.opts.computer) return cancelComputerTask(task, task.checkpoint as any, this.opts.computer);
    if (task.kind === 'orchestrate') return cancelOrchestrateTask(task, task.checkpoint as any, { computer: this.opts.computer, phone: this.opts.phone });
    return undefined;
  }

  async checkStop(task: Task): Promise<StopReceipt> {
    if (task.kind === 'phone_call' && this.opts.phone) return checkPhoneStop(task, task.checkpoint as any, this.opts.phone);
    if (task.kind === 'orchestrate' && (task.checkpoint as any)?.activeTool === 'phone_call' && this.opts.phone) {
      return checkPhoneStop(task, (task.checkpoint as any)?.subCheckpoint, this.opts.phone);
    }
    if (!this.opts.computer?.computer.opts.enabled) return {confirmed:false,note:'云电脑未启用，无法确认是否停下。'};
    return checkComputerStop(task, this.opts.computer);
  }

  // ---------- run ----------
  private async runTask(task: Task, cp: Checkpoint, tools: WorkerTools): Promise<WorkerOutcome> {
    if (!cp.plan) {
      const a = cp.args ?? {};
      if (!a.prompt) return { status: 'failed', error: '缺少要执行的指令' };
      const harness = pickHarness(a.harness, tools.availableRunners());
      if (!harness) return { status: 'failed', error: '本机没有可用的 harness 执行器（claude / codex / dsh 命令都没找到，也没有配置 DASHSCOPE_API_KEY 启用内置执行器）' };
      cp.plan = { harness, cwd: a.cwd ?? this.opts.defaultCwd, prompt: a.prompt, resumeSessionId: a.resumeSessionId };
    }
    return this.approveAndRun(task, cp, tools);
  }

  /** 审批（与执行计划绑定）→ 登记操作 → 执行 → 记录结果。 */
  private async approveAndRun(task: Task, cp: Checkpoint, tools: WorkerTools): Promise<WorkerOutcome> {
    const plan = cp.plan!;
    const auto = tools.autoApprove('run_harness', plan);
    if (auto && cp.stage !== 'auto_approved') {
      cp.stage = 'auto_approved';
      await tools.notify(`测试模式，跳过审批：让 ${plan.harness} 在 ${plan.cwd} 执行。`);
    }
    if (!auto && (!cp.approvalId || !tools.isApproved(cp.approvalId, plan))) {
      cp.approvalId = tools.requestApproval(`让 ${plan.harness} 在 ${plan.cwd} 执行`, plan);
      cp.stage = 'awaiting_approval';
      return {
        status: 'waiting_user',
        reason: 'approval',
        approvalId: cp.approvalId,
        prompt: `请审批：让 **${plan.harness}** 在 \`${plan.cwd}\` 执行以下指令${plan.resumeSessionId ? `（续接会话 ${plan.resumeSessionId}）` : ''}：\n\n${plan.prompt.slice(0, 1500)}${plan.prompt.length > 1500 ? '\n…（已截断显示）' : ''}`,
        checkpoint: cp,
      };
    }
    const key = createHash('sha1').update(JSON.stringify(plan)).digest('hex').slice(0, 16);
    const act = tools.actions.prepare('run_harness', key, plan);
    if (act.state === 'committed') return { status: 'done', summary: act.result ?? '已执行' };
    if (act.state === 'unknown') {
      return { status:'failed', outcome:'unknown', traceStatus:'incomplete', error:`「${task.title}」的执行结果不明。请先核对本机记录，不会自动重跑。` };
    }
    tools.actions.markUnknown(act.id); // 先标记为不明，执行完成后再改为已提交
    const r = await tools.runHarness(plan.harness, { prompt: plan.prompt, cwd: plan.cwd!, resumeSessionId: plan.resumeSessionId });
    if (!r.ok) {
      tools.actions.fail(act.id, r.error ?? 'failed');
      // 执行器本身不可用（没配密钥、未登录）：换下一个可用的执行器，重新请求审批（执行计划变了）
      if (CREDENTIAL_ERROR.test(`${r.error ?? ''}\n${r.output}`)) {
        tools.markRunnerUnavailable(plan.harness, (r.error ?? '').slice(0, 200));
        const next = tools.availableRunners()[0];
        if (next && next !== plan.harness) {
          await tools.notify(`${plan.harness} 在本机不可用（${(r.error ?? '').replace(/\s+/g, ' ').slice(0, 160)}），改用 ${next} 执行，请重新审批。`);
          cp.plan = { ...plan, harness: next };
          cp.approvalId = undefined;
          return this.approveAndRun(task, cp, tools);
        }
      }
      return { status: 'failed', error: `${plan.harness} 执行失败：${r.error ?? ''}\n${tail(r.output)}` };
    }
    const summary = `**${plan.harness}** 已完成「${task.title}」${r.sessionId ? `（会话 ${r.sessionId}）` : ''}：\n\n${tail(r.output, 1800)}`;
    tools.actions.commit(act.id, summary);
    return { status: 'done', summary };
  }

  // ---------- handoff ----------
  private async handoff(task: Task, cp: Checkpoint, tools: WorkerTools): Promise<WorkerOutcome> {
    if (!cp.plan) {
      const a = cp.args ?? {};
      const from = a.from ?? 'claude-code';
      const session = a.sessionId
        ? { harness: from, sessionId: a.sessionId }
        : tools.context.recentSessions({ harness: from, cwd: a.cwd, limit: 1 })[0];
      if (!session) return { status: 'failed', error: `没有找到 ${from} 的会话记录` };
      const bundle = tools.context.bundle(from, session.sessionId, 40);
      if (!bundle) return { status: 'failed', error: `会话 ${session.sessionId} 不存在` };
      const doc = `${tools.context.render(bundle)}\n\n## 接下来要做\n${a.instruction ?? '继续之前未完成的工作'}\n`;
      mkdirSync(this.opts.handoffDir, { recursive: true });
      const file = join(this.opts.handoffDir, `handoff-${from}-${session.sessionId.slice(0, 8)}-${Date.now()}.md`);
      writeFileSync(file, doc);
      tools.log(`接续说明已写入 ${file}`);
      if (!a.to) return { status: 'done', summary: `已整理 ${from} 会话「${bundle.session.title ?? session.sessionId}」的接续说明：${file}\n\n${doc.slice(0, 1200)}` };
      const to = pickHarness(a.to, tools.availableRunners());
      if (!to) return { status: 'failed', error: `本机没有可用的 harness 执行器来接续（想用 ${a.to}）` };
      cp.plan = {
        harness: to,
        cwd: bundle.session.cwd ?? this.opts.defaultCwd,
        prompt: `以下是我在 ${from} 里的一个会话的上下文摘录，请在此基础上继续。\n\n${doc}`,
      };
    }
    return this.approveAndRun(task, cp, tools);
  }

  // ---------- follow_up ----------
  private async followUp(task: Task, cp: Checkpoint, inbox: InboundEvent[], tools: WorkerTools): Promise<WorkerOutcome> {
    const now = tools.now().getTime();
    if (cp.stage !== 'watching') {
      const ev = inbox.find((e) => e.kind === 'harness');
      const p = (ev?.payload ?? {}) as { harness?: string; sessionId?: string; errors?: number };
      if (!p.harness || !p.sessionId) return { status: 'done', summary: '没有可跟进的会话。' };
      cp.args = { ...cp.args, harness: p.harness, sessionId: p.sessionId };
      cp.stage = 'watching';
      cp.expiresAt = new Date(now + (this.opts.followUpHours ?? 24) * 3600_000).toISOString();
      cp.errors = p.errors ?? 0;
      tools.subscribe(`${p.harness}:${p.sessionId}`);
      const b = tools.context.bundle(p.harness, p.sessionId, 6);
      const lastErr = b?.errors.at(-1)?.text.replace(/\s+/g, ' ').slice(0, 200);
      await tools.notify(
        `**${p.harness}** 会话「${b?.session.title?.slice(0, 40) ?? p.sessionId}」已空闲，还有 ${cp.errors} 个未解决的错误${lastErr ? `，最近一个：${lastErr}` : ''}。\n可以说「接续 ${p.harness} 到 codex 继续修」让另一个 harness 接手，或者回到原会话继续。`,
      );
      return { status: 'waiting_event', checkpoint: cp, wakeAt: cp.expiresAt };
    }
    const idle = inbox.filter((e) => e.signal === 'session_idle');
    const last = idle.at(-1)?.payload as { errors?: number } | undefined;
    if (last?.errors === 0) return { status: 'done', summary: `${cp.args?.harness} 会话已恢复并正常结束，跟进关闭。` };
    cp.expiresAt ??= task.wakeAt ?? new Date(now + (this.opts.followUpHours ?? 24) * 3600_000).toISOString();
    if (now >= Date.parse(cp.expiresAt)) {
      return { status: 'done', summary: `跟进已到期（${this.opts.followUpHours ?? 24} 小时），会话「${task.title}」未恢复。` };
    }
    if (typeof last?.errors === 'number') cp.errors = last.errors;
    return {
      status: 'waiting_event',
      checkpoint: cp,
      wakeAt: cp.expiresAt,
      ...(idle.length ? { note: '会话再次空闲，仍有错误' } : {}),
    };
  }
}

const CREDENTIAL_ERROR = /MISSING_CREDENTIAL|no API key|API key|api_key|not logged in|please login|请先登录|unauthorized|401|invalid_api_key|authentication/i;

/** 用户点名的 harness 可用就用它；否则取第一个可用的。 */
export function pickHarness(wanted: string | undefined, available: string[]): string | undefined {
  if (wanted && available.includes(wanted)) return wanted;
  return available[0];
}

function tail(s: string, max = 800): string {
  const t = s.trim();
  return t.length <= max ? t : `…${t.slice(-max)}`;
}

export function builtinWorkerPlugin(opts: BuiltinWorkerOptions): Plugin {
  return { name: 'worker-builtin', apply: (ctx) => void ctx.workers.set('builtin', new BuiltinWorker(opts)) };
}
