// 控制服务：持有状态与权限。负责事件落库去重、过滤、订阅直通、调用 Router、
// 按槽位派发 Worker、检查点、审批、操作记录、工作目录操作权互斥、消息发送。
import type { InboundEvent, StoredEvent, Task, WorkerOutcome } from '../core/types.ts';
import type { PluginContext, OutboundMessage, WorkerTools, RouterContext } from '../core/plugin.ts';
import type { AppConfig } from '../core/config.ts';
import { MESSAGE_DISCARDED, Store, type Clock, type PendingMessage } from './store.ts';
import { mobileControlPaused, probeScreenUnlock, type UnlockProbe } from '../mobile/screen-unlock.ts';
import { programFilter } from './filter.ts';
import { ExecutionTrace } from './trace.ts';
import { ContextStore, renderBundle } from '../context/store.ts';
import { normalizeBookingTarget, type MobileRequest } from '../mobile/runtime.ts';

export type IngestResult =
  | { outcome: 'duplicate' }
  | { outcome: 'filtered_out'; reason: string }
  | { outcome: 'passthrough'; taskId: string }
  | { outcome: 'routed'; decision: string; taskId?: string };

/** 用户在界面上的操作（审批、回答），统一转成 control 来源的事件，同样落库去重。 */
export type UserCommand =
  | { type: 'approval'; approvalId: string; approve: boolean; cmdId: string }
  | { type: 'cancel'; taskId: string; cmdId: string }
  | { type: 'answer'; taskId: string; text: string; cmdId: string };

/** 不是用户直接发起的任务（本机会话事件触发、或历史遗留无来源），其进展只进控制台/网页，不打扰微信。 */
export function quietFor(task: Task): { quiet: true } | undefined {
  return task.origin === 'dm' ? undefined : { quiet: true };
}

function changedScenarioWait(checkpoint: Record<string, unknown>): Extract<WorkerOutcome, {status:'waiting_user'}> {
  const prompt = '手机任务已按你的新要求更新。请解锁手机并回复“好了”，继续更新后的任务。';
  return {status:'waiting_user', reason:'question', prompt, checkpoint:{
    ...checkpoint, humanVerification:true, waitPrompt:prompt, waitReason:undefined,
    unlockNoticeSent:undefined, unlockBeforeLaunch:undefined, screenWaitDevice:undefined, screenResumeAttempt:undefined,
  }};
}

type WaitReminder = OutboundMessage & { taskId: string };

const LEGACY_WAIT_REMINDER = /^任务「[\s\S]*」还在等你处理（([^）]+)）。$/;

function legacyWaitReason(message: OutboundMessage): string | undefined {
  return message.type === 'text' && message.taskId ? LEGACY_WAIT_REMINDER.exec(message.text)?.[1] : undefined;
}

function bookingWindowEnded(task: Task, args: Pick<MobileRequest, 'scenario' | 'goal' | 'bookingTarget'> | undefined, now: Date): boolean {
  if (task.kind !== 'mobile_task' || args?.scenario === 'taobao_water') return false;
  try {
    const goal = args?.goal ?? task.title;
    const dates = [...new Set(goal.match(/\b\d{4}-\d{2}-\d{2}\b|后天|明天|明晚|今天|今晚/g))];
    const times = [...new Set(goal.match(/(?<![\d:])(?:[01]?\d|2[0-3]):[0-5]\d(?![\d:])/g))];
    const target = normalizeBookingTarget({
      restaurantQuery: '',
      ...args?.bookingTarget,
      date: args?.bookingTarget?.date ?? (dates.length === 1 ? dates[0] : undefined),
      time: args?.bookingTarget?.time ?? (times.length === 1 ? times[0] : undefined),
    }, '', task.createdAt);
    if (!target?.date) return false;
    const time = target.time && /^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(target.time) ? target.time.padStart(5, '0') + ':00' : '23:59:59.999';
    return now.getTime() > Date.parse(`${target.date}T${time}+08:00`);
  } catch {
    // An unparseable historical target has no known deadline.
    return false;
  }
}

export class ControlService {
  readonly trace: ExecutionTrace;
  private checkingUnlock = false;
  private running = new Set<string>(); // 运行中的 taskId
  readonly unavailableRunners = new Map<string, string>(); // 运行时发现不可用的执行器 → 原因
  private inflight = new Set<Promise<void>>();
  private localRouting = new Map<string,Promise<IngestResult>>();
  private requests = new Map<number,'queued'|'routing'>();
  private logs: string[] = [];
  private inboundReplies = new Map<string, number>();
  private outboundFlush: Promise<void> = Promise.resolve();
  private flushRequest = 0;

  readonly ctx: PluginContext;
  readonly store: Store;
  readonly config: AppConfig;
  readonly context: ContextStore;
  private now: Clock;
  private listeners = new Set<(ownerId: string, msg: OutboundMessage) => void>();

  constructor(ctx: PluginContext, store: Store, config: AppConfig, now: Clock = () => new Date()) {
    this.ctx = ctx;
    this.store = store;
    this.config = config;
    this.now = now;
    this.context = new ContextStore(store.db);
    this.trace = new ExecutionTrace(store.db, now);
  }

  /** 订阅所有发给用户的消息（本地界面用）。 */
  onMessage(fn: (ownerId: string, msg: OutboundMessage) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  routerContext(event?: StoredEvent): RouterContext {
    return {
      runtimeState:()=>({observedAt:this.now().toISOString(),routerModel:this.config.router.model,mobileModel:this.config.mobile.model||this.config.worker.model,mobileEnabled:this.config.mobile.enabled,
        activeMobileTasks:[...this.running].map(id=>this.store.getTask(id)!).filter(t=>t.kind==='mobile_task').map(t=>({id:t.id,title:t.title,state:t.state}))}),
      recentDialogue: () => {
        if(!event || event.kind!=='dm') return [];
        const cutoff=new Date(this.now().getTime()-2*60*60_000).toISOString();
        const previous=this.store.db.prepare("SELECT id,body,received_at FROM events WHERE owner_id=? AND source=? AND id<? AND received_at>=? AND json_extract(body,'$.kind')='dm' ORDER BY id DESC LIMIT 8").all(event.ownerId,event.source,event.id,cutoff) as any[];
        const seed=event.source.startsWith('lab:') ? (event.payload as any)?.conversationContext : undefined;
        const dialogue: {role:'user'|'assistant';content:string}[]=Array.isArray(seed) ? seed.slice(-20).filter(m=>['user','assistant'].includes(m?.role) && typeof m?.content==='string').map(m=>({role:m.role,content:m.content.slice(0,1500)})) : [];
        for(const row of previous.reverse()) {
          dialogue.push({role:'user',content:String(JSON.parse(row.body).text).slice(0,1500)});
          const next=this.store.db.prepare("SELECT received_at FROM events WHERE owner_id=? AND source=? AND id>? AND id<=? ORDER BY id LIMIT 1").get(event.ownerId,event.source,row.id,event.id) as any;
          const replies=this.store.db.prepare(`SELECT m.body FROM messages m LEFT JOIN execution_trace_messages em ON em.message_id=m.id JOIN execution_trace_links l ON l.key='message:'||m.id WHERE m.sent!=${MESSAGE_DISCARDED} AND m.created_at<=? AND (em.event_id=? OR (em.event_id IS NULL AND l.trace_id=(SELECT trace_id FROM execution_trace_links WHERE key=?) AND m.created_at>=? AND m.created_at<?)) ORDER BY m.id DESC LIMIT 2`).all(event.receivedAt,row.id,`event:${row.id}`,row.received_at,next?.received_at ?? event.receivedAt) as any[];
          for(const reply of replies.reverse()) dialogue.push({role:'assistant',content:String(JSON.parse(reply.body).text).slice(0,1200)});
        }
        return dialogue;
      },
      search: (q, limit) => this.context.recall(q, { limit }),
      recentSessions: (limit) => this.context.recentSessions({ limit }),
      runners: () => this.runnerOrder(),
    };
  }

  log(msg: string): void {
    const line = `[${this.now().toISOString()}] ${msg}`;
    this.logs.push(line);
    if (process.env.PA_DEBUG) console.error(line);
  }

  get logLines(): readonly string[] {
    return this.logs;
  }

  activeWorkerTaskIds(): string[] {return [...this.running];}
  activeRequests(): {eventId:number;state:'queued'|'routing'}[] {return [...this.requests].map(([eventId,state])=>({eventId,state}));}
  hasNewerMobileTask(task:Task):boolean {
    return !!this.store.db.prepare(`SELECT 1 FROM tasks t JOIN task_inbox i ON i.task_id=t.id JOIN events e ON e.id=i.event_id
      WHERE t.owner_id=? AND t.kind='mobile_task' AND t.rowid>(SELECT rowid FROM tasks WHERE id=?)
      AND e.source IN (SELECT old.source FROM task_inbox oi JOIN events old ON old.id=oi.event_id WHERE oi.task_id=? AND old.source!='control') LIMIT 1`).get(task.ownerId,task.id,task.id);
  }

  // ---------------- 事件入口 ----------------
  async ingest(e: InboundEvent): Promise<IngestResult> {
    const ev = this.store.insertEvent(e);
    if (!ev) {
      this.log(`去重：${e.source}/${e.externalId}`);
      return { outcome: 'duplicate' };
    }
    if (ev.kind === 'dm') {
      const id=this.trace.id(`event:${ev.id}`);
      this.trace.end(this.trace.start(id,'receive'));
    }
    if(e.source.startsWith('lab:')) {
      this.requests.set(ev.id,'queued');
      const previous=this.localRouting.get(e.source) ?? Promise.resolve({outcome:'duplicate'} as IngestResult);
      const next=previous.catch(()=>({outcome:'duplicate'} as IngestResult)).then(()=>this.process(ev));
      this.localRouting.set(e.source,next);
      try {return await next;} finally {if(this.localRouting.get(e.source)===next)this.localRouting.delete(e.source);}
    }
    return this.process(ev);
  }

  private tasksForEvent(ev: StoredEvent): Task[] {
    return this.store.activeTasks(ev.ownerId).filter(task=>{
      const local=this.store.db.prepare("SELECT e.source FROM task_inbox i JOIN events e ON e.id=i.event_id WHERE i.task_id=? AND e.source LIKE 'lab:%' LIMIT 1").get(task.id) as any;
      return ev.source.startsWith('lab:') ? local?.source===ev.source : !local;
    });
  }

  /**
   * 审批到期仍没人处理：把等它的任务直接标为失败并告知用户，不再无限提醒，
   * 也不让 Router 把新指令误追加进这种"死任务"。返回关闭的任务 ID。
   */
  async closeExpiredApprovals(): Promise<string[]> {
    const closed: string[] = [];
    for (const a of this.store.expirePendingApprovals()) {
      const task = this.store.getTask(String(a.task_id));
      if (!task || task.state !== 'waiting_user' || task.waitingFor !== `approval:${a.id}`) continue;
      const traceId=this.trace.lookup(`task:${task.id}`);
      if(traceId) this.trace.finishWait(traceId,'cancelled','approval_expired');
      this.store.updateTask(task.id, { state: 'failed', waitingFor: undefined, result: `审批 ${a.id} 已过期，任务关闭` }, true);
      this.store.unsubscribeTask(task.id);
      this.log(`审批过期：${a.id}，关闭任务 ${task.id}`);
      await this.send(task.ownerId, {
        type: 'text',
        text: `任务「${task.title}」的审批（${a.id}）已过期，我已关闭这个任务。还需要的话重新发一遍指令即可。`,
        taskId: task.id,
        data: quietFor(task),
      });
      closed.push(task.id);
    }
    return closed;
  }

  /** 重启后补处理状态为 new 的事件。 */
  async recover(): Promise<void> {
    const events = this.store.pendingEvents();
    const recoverEvents = async () => {
      await this.closeExpiredApprovals();
      for (const ev of events) await this.process(ev);
    };
    const ownerId = this.config.owner.id;
    if (events.some(ev => ev.ownerId === ownerId && ev.source === 'weixin' && ev.kind === 'dm')) {
      await this.withInboundReply(ownerId, recoverEvents);
    } else {
      await recoverEvents();
    }
    for (const t of this.store.activeTasks()) {
      if (t.state === 'running') this.store.updateTask(t.id, { state: 'queued' });
      if (t.state === 'queued') this.dispatch(t.id);
    }
    this.pendingDelivery();
  }

  private async process(ev: StoredEvent): Promise<IngestResult> {
    this.requests.set(ev.id,'routing');
    try {return await this.processEvent(ev);} finally {this.requests.delete(ev.id);}
  }

  private async processEvent(ev: StoredEvent): Promise<IngestResult> {
    if (ev.ownerId !== this.config.owner.id) {
      this.store.setEventStatus(ev.id, 'filtered_out');
      return { outcome: 'filtered_out', reason: 'unknown_owner' };
    }

    // 订阅直通：有话题 ID 且已有任务订阅，直接投给对应 Worker，不经过 Router（也不受信号类型过滤）
    if (ev.topicKey) {
      const sub = this.store.findSubscriber(ev.ownerId, ev.topicKey);
      if (sub) {
        this.deliver(sub, ev);
        this.log(`直通：${ev.topicKey} -> ${sub.id}`);
        return { outcome: 'passthrough', taskId: sub.id };
      }
    }

    const f = programFilter(ev, this.config);
    if (!f.pass) {
      this.store.setEventStatus(ev.id, 'filtered_out');
      this.log(`过滤：${ev.source}/${ev.externalId}（${f.reason}）`);
      return { outcome: 'filtered_out', reason: f.reason };
    }

    // A short completion answer can resume one matching human-verification wait.
    // It never approves a booking/ticket, nor wakes an unrelated waiting task.
    if(ev.kind==='dm' && /^(?:好了|已完成|完成了|验证好了|验证码好了|已验证|ok了)[。！!\s]*$/i.test(ev.text.trim())) {
      const waiting=this.tasksForEvent(ev).filter(t=>t.kind==='mobile_task' && t.state==='waiting_user' && t.waitingFor==='question' && (t.checkpoint as any)?.humanVerification && !this.hasNewerMobileTask(t));
      if(waiting.length===1) {
        const task=waiting[0],cp=task.checkpoint as any;
        const id=this.trace.lookup(`task:${task.id}`),incoming=this.trace.id(`event:${ev.id}`);
        if(id) {this.trace.merge(incoming,id);this.trace.end(this.trace.start(id,'route'),'success','human_verification_completed');this.trace.finishWait(id,'success','user_answered');}
        this.store.updateTask(task.id,{state:'queued',waitingFor:undefined,checkpoint:{...cp,humanVerification:false,humanResumeAttempt:(cp.humanResumeAttempt ?? 0)+1}});
        this.deliver(this.store.getTask(task.id)!,ev);
        return {outcome:'routed',decision:'append',taskId:task.id};
      }
    }

    const router = this.ctx.router;
    if (!router) throw new Error('Router 未注册');
    await this.closeExpiredApprovals(); // 先清掉等过期审批的死任务，Router 看到的都是还能推进的任务
    const traceId=ev.kind === 'dm' ? this.trace.id(`event:${ev.id}`) : undefined;
    const routeSpan=traceId ? this.trace.start(traceId,'route') : undefined;
    let decision;
    try {
      decision = await router.decide(ev, this.tasksForEvent(ev), this.routerContext(ev));
      if(routeSpan) this.trace.end(routeSpan);
    } catch (err) {
      if(routeSpan) this.trace.end(routeSpan,'error','router_error');
      // Router 出错时事件保持 new，重启或下次恢复时会重试；同时告知用户
      this.log(`Router 出错：${(err as Error).message}`);
      if (ev.kind === 'dm') await this.send(ev.ownerId, { type: 'text', text: `Router 调用失败：${(err as Error).message}` },traceId,ev.id);
      return { outcome: 'routed', decision: 'error' };
    }
    this.log(`Router：${ev.externalId} -> ${JSON.stringify(decision)}`);

    switch (decision.action) {
      case 'ignore':
        this.store.setEventStatus(ev.id, 'ignored');
        return { outcome: 'routed', decision: 'ignore' };
      case 'reply':
        this.store.setEventStatus(ev.id, 'replied');
        await this.send(ev.ownerId, { type: 'text', text: decision.text },traceId,ev.id);
        return { outcome: 'routed', decision: 'reply' };
      case 'new_task': {
        // 用户或模型点名的 harness 本机没有时，提前说明会改用哪个，避免回复与审批卡不一致
        const wanted = (decision.args as any)?.harness as string | undefined;
        const order = this.runnerOrder();
        if (decision.kind === 'run' && wanted && !order.includes(wanted)) {
          decision.ack = `${decision.ack ?? ''}${order[0] ? `（本机没有 ${wanted} 的命令，将改用 ${order[0]} 执行）` : `（本机没有 ${wanted} 的命令，也没有其他可用执行器）`}`;
        }
        // Persist task ownership before any awaited acknowledgement. Recovery must
        // never turn an orphaned local task into an external-channel task.
        let task:Task;
        this.store.db.exec('BEGIN');
        try {
          task=this.store.createTask(ev.ownerId,decision.title,decision.kind,ev.kind);
          if(traceId)this.trace.link(`task:${task.id}`,traceId);
          this.store.updateTask(task.id,{checkpoint:{args:decision.args,traceId}});
          this.store.enqueueForTask(task.id,ev.id);
          this.store.setEventStatus(ev.id,'delivered',task.id);
          this.store.db.exec('COMMIT');
        }catch(e){this.store.db.exec('ROLLBACK');throw e;}
        for (const topic of decision.subscribe ?? []) this.store.subscribe(ev.ownerId, topic, task.id);
        // harness 事件触发的登记回执只进控制台/网页，不打扰外部渠道（微信）
        if (decision.ack) await this.send(ev.ownerId, { type: 'text', text: decision.ack, taskId: task.id, data: ev.kind === 'dm' ? undefined : { quiet: true } },traceId,ev.id);
        this.deliver(task, ev);
        return { outcome: 'routed', decision: 'new_task', taskId: task.id };
      }
      case 'append': {
        const task = this.store.getTask(decision.taskId);
        if (!task) throw new Error(`Router 指向不存在的任务 ${decision.taskId}`);
        const taskTrace=this.trace.lookup(`task:${task.id}`);
        if(traceId && taskTrace) this.trace.merge(traceId,taskTrace);
        if(task.kind==='mobile_task' && decision.args) {
          const cp=(task.checkpoint ?? {}) as any;
          const updated={...cp,args:{...cp.args,...decision.args}};
          this.store.updateTask(task.id,{checkpoint:updated});
          if (task.waitingFor==='screen_unlock' && updated.args.scenario!=='nearby_restaurants') {
            if (taskTrace) this.trace.finishWait(taskTrace,'cancelled','scenario_changed');
            await this.applyOutcome(task,changedScenarioWait(updated));
          }
        }
        if (decision.ack) await this.send(ev.ownerId, { type: 'text', text: decision.ack, taskId: task.id, data: ev.kind === 'dm' ? undefined : { quiet: true } },traceId,ev.id);
        this.deliver(this.store.getTask(task.id)!, ev);
        return { outcome: 'routed', decision: 'append', taskId: task.id };
      }
    }
  }

  private deliver(task: Task, ev: StoredEvent): void {
    this.store.enqueueForTask(task.id, ev.id);
    this.store.setEventStatus(ev.id, 'delivered', task.id);
    // 等用户处理的任务不被普通事件唤醒，收件箱保留到恢复时一起带入
    if (task.state === 'waiting_user' && ev.source !== 'control') return;
    this.dispatch(task.id);
  }

  // ---------------- 用户操作 ----------------
  async command(ownerId: string, cmd: UserCommand): Promise<IngestResult | { outcome: 'error'; error: string }> {
    try {
      let taskId: string;
      if (cmd.type === 'approval') {
        const a = this.store.decideApproval(cmd.approvalId, cmd.approve);
        taskId = a.task_id;
        this.log(`审批 ${cmd.approvalId}：${a.state}`);
        const traceId=this.trace.lookup(`task:${taskId}`);
        if(traceId) this.trace.finishWait(traceId,cmd.approve?'success':'cancelled',cmd.approve?'approved':'rejected');
      } else if (cmd.type === 'cancel') {
        const t = this.store.getTask(cmd.taskId);
        if (!t) throw new Error(`任务不存在：${cmd.taskId}`);
        const traceId=this.trace.lookup(`task:${t.id}`);
        if(traceId) this.trace.finishWait(traceId,'cancelled','user_cancelled');
        this.store.updateTask(t.id, { state: 'cancelled', waitingFor:undefined, wakeAt:undefined }, true);
        this.store.unsubscribeTask(t.id);
        await this.send(ownerId, { type: 'text', text: `已取消任务「${t.title}」`, taskId: t.id });
        return { outcome: 'routed', decision: 'cancel', taskId: t.id };
      } else {
        taskId = cmd.taskId;
        if (this.store.getTask(taskId)?.waitingFor==='screen_unlock') {
          return {outcome:'error',error:'任务正在等待手机解锁，检测到后会自动继续。'};
        }
        const task=this.store.getTask(taskId),cp=task?.checkpoint as any;
        if(cp?.humanVerification && /^(?:好了|已完成|完成了|验证好了|验证码好了|已验证|ok了)[。！!\s]*$/i.test(cmd.text.trim())) {
          this.store.updateTask(taskId,{checkpoint:{...cp,humanVerification:false,humanResumeAttempt:(cp.humanResumeAttempt ?? 0)+1}});
        }
        const traceId=this.trace.lookup(`task:${taskId}`);
        if(traceId) this.trace.finishWait(traceId,'success','user_answered');
      }
      const ev = this.store.insertEvent({
        source: 'control',
        externalId: cmd.cmdId,
        ownerId,
        kind: 'system',
        senderId: ownerId,
        text: cmd.type === 'answer' ? cmd.text : cmd.type,
        payload: cmd,
      });
      if (!ev) return { outcome: 'duplicate' };
      const task = this.store.getTask(taskId)!;
      this.store.updateTask(task.id, { state: 'queued', waitingFor: undefined });
      this.deliver(this.store.getTask(task.id)!, ev);
      return { outcome: 'routed', decision: cmd.type, taskId };
    } catch (err) {
      return { outcome: 'error', error: (err as Error).message };
    }
  }

  // ---------------- 派发与执行 ----------------
  dispatch(taskId: string): void {
    const task = this.store.getTask(taskId);
    if (!task) return;
    if (!['queued', 'waiting_event', 'running'].includes(task.state)) return;
    const set = this.running;
    if (set.has(task.id)) return; // 正在运行，新事件已进收件箱，结束后会再派发
    if (set.size >= this.config.worker.maxConcurrent) {
      if (task.state !== 'queued') this.store.updateTask(task.id, { state: 'queued' });
      this.log(`槽位已满，排队：${task.id}`);
      return;
    }
    set.add(task.id);
    this.store.updateTask(task.id, { state: 'running' }, true);
    const p = this.runTask(task.id)
      .catch((err) => {
        this.log(`Worker 异常：${task.id} ${(err as Error).stack}`);
        this.store.updateTask(task.id, { state: 'failed', result: String(err) });
      })
      .finally(() => {
        set.delete(task.id);
        this.inflight.delete(p);
        this.afterRun(task.ownerId, task.id);
      });
    this.inflight.add(p);
  }

  private afterRun(ownerId: string, taskId: string): void {
    // 运行期间又收到事件且任务仍在等事件：再派发一次
    const t = this.store.getTask(taskId);
    if (t?.state === 'waiting_event') {
      const pending = this.store.db
        .prepare('SELECT COUNT(*) AS n FROM task_inbox WHERE task_id = ? AND consumed = 0')
        .get(taskId) as { n: number };
      if (pending.n > 0) this.dispatch(taskId);
    }
    // 释放出的槽位给排队最久的任务
    for (const q of this.store.activeTasks(ownerId)) {
      if (q.state === 'queued') this.dispatch(q.id);
    }
  }

  private async runTask(taskId: string): Promise<void> {
    const task = this.store.getTask(taskId)!;
    const runtime = this.ctx.require(this.ctx.workers, this.config.worker.runtime, 'Worker 运行时');
    const inbox = this.store.takeInbox(taskId);
    const tools = this.makeTools(task);
    this.log(`Worker 开始：${taskId}（收件 ${inbox.length} 条）`);
    const traceId=this.trace.lookup(`task:${task.id}`);
    const span=traceId ? this.trace.start(traceId,'worker') : undefined;
    let outcome: WorkerOutcome;
    try {
      outcome = await runtime.run(task, inbox, tools);
      if(span) this.trace.end(span,outcome.status==='failed'?(outcome.traceStatus ?? 'error'):outcome.status==='waiting_user'?'waiting_user':'success',outcome.status);
    } catch(e) {if(span) this.trace.end(span,'error','worker_exception'); throw e;}
    // A read-only mobile search may receive time/headcount while it is running.
    // Finish the current read safely, then consume the updated request once.
    const current=this.store.getTask(taskId);
    if(task.kind==='mobile_task' && outcome.status==='done' && current?.state!=='cancelled' && JSON.stringify((current?.checkpoint as any)?.args)!==JSON.stringify((task.checkpoint as any)?.args)) {
      this.store.updateTask(task.id,{state:'queued'});
      return;
    }
    // 运行期间被用户取消：丢弃结果
    if (this.store.getTask(taskId)?.state === 'cancelled') return;
    await this.applyOutcome(task, outcome);
  }

  async refreshScreenUnlock(probe: UnlockProbe = probeScreenUnlock): Promise<void> {
    const mobile=this.config.mobile;
    if (this.checkingUnlock || !mobile.enabled || !/^https?:\/\//.test(mobile.device)) return;
    const waiting=this.store.activeTasks(this.config.owner.id).filter(t => t.kind==='mobile_task' && t.state==='waiting_user' && t.waitingFor==='screen_unlock'
      && (t.checkpoint as any)?.args?.scenario==='nearby_restaurants' && (t.checkpoint as any)?.screenWaitDevice===mobile.device);
    if (!waiting.length) return;
    const unavailable = () => mobileControlPaused(mobile) || [...this.running].some(id => this.store.getTask(id)?.kind==='mobile_task');
    if (unavailable()) return;
    this.checkingUnlock=true;
    try {
      const allowLaunch=waiting.some(t=>(t.checkpoint as any).unlockBeforeLaunch===true);
      const status=await probe(mobile, allowLaunch);
      const task=waiting.find(t=>status==='ready' || (status==='unlocked' && (t.checkpoint as any).unlockBeforeLaunch===true));
      if (!task) return;
      const current=this.store.getTask(task.id);
      if (current?.state!=='waiting_user' || current.waitingFor!=='screen_unlock' || current.updatedAt!==task.updatedAt || unavailable()) return;
      const cp=current.checkpoint as any;
      if (cp?.args?.scenario!=='nearby_restaurants' || cp.screenWaitDevice!==mobile.device) return;
      const traceId=this.trace.lookup(`task:${task.id}`);
      if (traceId) this.trace.finishWait(traceId, 'success', 'screen_unlocked');
      this.store.updateTask(task.id, {state:'queued', waitingFor:undefined, checkpoint:{
        ...cp, waitReason:undefined, waitPrompt:undefined, unlockBeforeLaunch:undefined, screenWaitDevice:undefined,
        screenResumeAttempt:(cp.screenResumeAttempt ?? 0)+1,
      }}, true);
      this.dispatch(task.id);
    } finally { this.checkingUnlock=false; }
  }

  private async applyOutcome(task: Task, o: WorkerOutcome): Promise<void> {
    this.log(`Worker 结束：${task.id} -> ${o.status}`);
    switch (o.status) {
      case 'done':
        this.store.updateTask(task.id, { state: 'done', result: o.summary, checkpoint: undefined }, true);
        this.store.unsubscribeTask(task.id);
        await this.send(task.ownerId, { type: 'text', text: o.summary, taskId: task.id, data: quietFor(task) });
        break;
      case 'failed':
        this.store.updateTask(task.id, { state: 'failed', result: o.error }, true);
        await this.send(task.ownerId, { type: 'text', text: o.traceStatus==='incomplete' ? o.error : `任务「${task.title}」失败：${o.error}`, taskId: task.id, data: quietFor(task) });
        break;
      case 'waiting_event':
        this.store.updateTask(task.id, { state: 'waiting_event', checkpoint: o.checkpoint, waitingFor: 'event', wakeAt: o.wakeAt }, true);
        break;
      case 'waiting_user': {
        const current=this.store.getTask(task.id)?.checkpoint as any;
        const wait=o.checkpoint as Record<string, unknown> | undefined;
        if (task.kind==='mobile_task' && wait?.waitReason==='screen_unlock' && (wait.args as any)?.scenario==='nearby_restaurants') {
          const args=current?.args ?? wait.args;
          if (args?.scenario==='nearby_restaurants') {
            this.store.updateTask(task.id, {state:'waiting_user', waitingFor:'screen_unlock', checkpoint:{...wait, args, unlockNoticeSent:true}}, true);
            const traceId=this.trace.lookup(`task:${task.id}`);
            if (traceId) this.trace.start(traceId, 'screen_unlock_wait', 'user_wait');
            if (wait.unlockNoticeSent!==true) await this.send(task.ownerId, {
              type:'text', text:o.prompt, taskId:task.id, data:{...quietFor(task), screenUnlockNotice:true},
            });
            break;
          }
          o=changedScenarioWait({...wait,args});
        }
        const waitingFor = o.reason === 'approval' ? `approval:${o.approvalId}` : o.reason;
        const checkpoint=task.kind==='mobile_task' && (o.checkpoint as any)?.humanVerification
          ? {...(o.checkpoint as any),args:current?.args ?? (o.checkpoint as any).args} : o.checkpoint;
        this.store.updateTask(task.id, { state: 'waiting_user', checkpoint, waitingFor }, true);
        const traceId=this.trace.lookup(`task:${task.id}`);
        if(traceId) this.trace.start(traceId,o.reason==='approval'?'approval_wait':'answer_wait','user_wait');
        const type = o.reason === 'approval' ? 'approval_card' : 'question';
        await this.send(task.ownerId, { type, text: o.prompt, taskId: task.id, approvalId: o.approvalId, data: task.kind==='mobile_task' && o.reason==='question' && (o.checkpoint as any)?.humanVerification ? {naturalReply:true} : undefined });
        break;
      }
    }
  }

  private makeTools(task: Task): WorkerTools {
    const ttl = this.config.approvalTtlMinutes * 60_000;
    const holder = `agent:${task.id}`;
    return {
      context: {
        search: (q, opts) => this.context.search(q, opts),
        recall: (q, opts) => this.context.recall(q, opts),
        bundle: (h, sid, tail) => this.context.bundle(h, sid, tail),
        render: renderBundle,
        recentSessions: (opts) => this.context.recentSessions(opts),
      },
      runHarness: async (name, req) => {
        const runner = this.ctx.runners.get(name);
        if (!runner) return { ok: false, output: '', error: `harness 执行器「${name}」未注册或未安装` };
        // 同一工作目录同时只允许一个执行者
        const resource = `workspace:${req.cwd}`;
        const token = this.store.acquireLease(resource, holder);
        if (!token) return { ok: false, output: '', error: `工作目录正被其他任务使用：${req.cwd}` };
        try {
          this.log(`[${task.id}] 运行 ${name}（${req.cwd}）`);
          return await runner.run(req);
        } finally {
          this.store.releaseLease(resource, token);
        }
      },
      availableRunners: () => this.runnerOrder(),
      markRunnerUnavailable: (name, reason) => {
        this.unavailableRunners.set(name, reason);
        this.log(`[${task.id}] 执行器 ${name} 不可用：${reason}`);
      },
      subscribe: (topicKey) => this.store.subscribe(task.ownerId, topicKey, task.id),
      notify: (text) => this.send(task.ownerId, { type: 'text', text, taskId: task.id, data: quietFor(task) }),
      requestApproval: (summary, content) => this.store.createApproval(task.id, task.ownerId, summary, content, ttl),
      isApproved: (id, content) => this.store.isApprovalValid(id, content),
      autoApprove: (kind, content) => {
        const traceId=this.trace.lookup(`task:${task.id}`);
        const span=traceId ? this.trace.start(traceId,'approval_policy') : undefined;
        const writeQueue=kind==='mobile_task' && (content as any)?.scenario==='meituan_queue' && (content as any)?.mode!=='preview';
        const allowed=!!this.config.approval?.auto && !writeQueue && !(kind==='phone_call' && ((content as any)?.dialer ?? this.config.phone.dialer ?? 'mock')!=='mock');
        if(span) this.trace.end(span,allowed?'success':'waiting_user',allowed?'read_or_configured_auto':'explicit_approval_required');
        if (!allowed) return false;
        if (kind === 'phone_call') {
          const dialer = (content as { dialer?: string } | undefined)?.dialer ?? this.config.phone.dialer ?? 'mock';
          if (dialer !== 'mock') return false; // 真拨电话有外部副作用，测试模式也要人点头
        }
        return true;
      },
      actions: {
        prepare: (kind, key, detail) => this.store.prepareAction(task.id, kind, key, detail),
        commit: (id, result) => this.store.setActionState(id, 'committed', result),
        markUnknown: (id) => this.store.setActionState(id, 'unknown'),
        fail: (id, error) => this.store.setActionState(id, 'failed', error),
      },
      now: () => this.now(),
      log: (msg) => {
        this.log(`[${task.id}] ${msg}`);
        this.store.updateTask(task.id, {}, true);
      },
    };
  }

  /** 执行器优先级：配置的默认 harness 优先，其余按固定顺序。 */
  /** 带说明的执行器列表，例如 "dsh（DashScope qwen-plus）"。 */
  runnerLabels(): string[] {
    return this.runnerOrder().map((n) => {
      const note = this.ctx.runners.get(n)?.note;
      return note ? `${n}（${note}）` : n;
    });
  }

  runnerOrder(): string[] {
    const pref = [this.config.worker.defaultHarness, 'claude-code', 'codex', 'dsh', 'qwen'];
    const names = [...this.ctx.runners.keys()].filter((n) => !this.unavailableRunners.has(n));
    return [...new Set([...pref.filter((n): n is string => !!n && names.includes(n)), ...names])];
  }

  // ---------------- 定时唤醒 ----------------
  wakeDue(): string[] {
    const nowIso = this.now().toISOString();
    const woken: string[] = [];
    for (const t of this.store.activeTasks()) {
      if (t.state === 'waiting_event' && t.wakeAt && t.wakeAt <= nowIso) {
        this.store.updateTask(t.id, { wakeAt: undefined });
        this.dispatch(t.id);
        woken.push(t.id);
      }
    }
    return woken;
  }

  waitingReminder(task: Task): WaitReminder | undefined {
    if (task.state !== 'waiting_user' || task.waitingFor==='screen_unlock') return;
    const checkpoint = task.checkpoint as {
      args?: Pick<MobileRequest, 'scenario' | 'goal' | 'bookingTarget'>;
      humanVerification?: boolean;
      waitPrompt?: string;
    } | undefined;
    const now = this.now();
    if (bookingWindowEnded(task, checkpoint?.args, now)) return;
    if (task.kind === 'mobile_task' && task.waitingFor === 'question' && checkpoint?.humanVerification && this.hasNewerMobileTask(task)) return;

    let prompt: string;
    if (task.waitingFor?.startsWith('approval:')) {
      const id = task.waitingFor.slice('approval:'.length);
      const approval = this.store.getApproval(id);
      if (!approval || approval.state !== 'pending' || approval.expires_at <= now.toISOString()) return;
      prompt = `待审批：${approval.summary}。可回复「同意 ${id}」或「拒绝 ${id}」。`;
    } else {
      const question = this.store.latestWaitQuestion(task)?.trim() || checkpoint?.waitPrompt?.trim() || '需要你补充信息。';
      prompt = checkpoint?.humanVerification ? question : `${question}
可回复「回答 ${task.id} 你的内容」继续。`;
    }

    return {
      type: 'text',
      text: `任务「${task.title}」还需要你处理：${prompt}`,
      taskId: task.id,
      waitReminder: { since: task.lastProgressAt, reason: task.waitingFor },
      data: quietFor(task),
    };
  }

  private currentWaitReminder(message: PendingMessage): WaitReminder | undefined {
    if (!message.body.taskId) return;
    const task = this.store.getTask(message.body.taskId);
    if (!task || task.ownerId !== message.ownerId) return;
    const tag = message.body.waitReminder;
    if (tag) {
      if (tag.since !== task.lastProgressAt || tag.reason !== task.waitingFor) return;
    } else if (message.createdAt < task.lastProgressAt || legacyWaitReason(message.body) !== (task.waitingFor ?? '待确认')) {
      return;
    }
    return this.waitingReminder(task);
  }

  // ---------------- 消息发送（先落库，后发送，失败可重试） ----------------
  async send(ownerId: string, msg: OutboundMessage, requestTraceId?: string, requestEventId?: number): Promise<void> {
    const source=requestEventId ? (this.store.db.prepare('SELECT source FROM events WHERE id=?').get(requestEventId) as any)?.source : undefined;
    const taskSource=msg.taskId ? (this.store.db.prepare("SELECT e.source FROM task_inbox i JOIN events e ON e.id=i.event_id WHERE i.task_id=? AND e.source LIKE 'lab:%' LIMIT 1").get(msg.taskId) as any)?.source : undefined;
    const local=source?.startsWith('lab:') ? source : taskSource;
    if(local) msg={...msg,data:{...msg.data,localOnly:true,localSession:local.slice(4)}};
    if (msg.waitReminder && this.store.unsentMessages().some(pending =>
      pending.ownerId === ownerId && pending.body.taskId === msg.taskId
      && this.currentWaitReminder(pending)
    )) {
      await this.flushMessages();
      return;
    }
    const messageId=this.store.queueMessage(ownerId, msg);
    const traceId=requestTraceId ?? (msg.taskId ? this.trace.lookup(`task:${msg.taskId}`) : undefined);
    if(traceId) this.trace.link(`message:${messageId}`,traceId);
    const replyEvent=requestEventId ?? (msg.taskId ? (this.store.db.prepare('SELECT MAX(event_id) AS id FROM task_inbox WHERE task_id=?').get(msg.taskId) as any)?.id : undefined);
    if(replyEvent) this.store.db.prepare('INSERT INTO execution_trace_messages(message_id,event_id) VALUES (?,?)').run(messageId,replyEvent);
    for (const fn of this.listeners) {
      try {
        fn(ownerId, msg);
      } catch {
        /* 界面监听出错不影响主流程 */
      }
    }
    await this.flushMessages();
  }

  async withInboundReply(ownerId: string, respond: () => Promise<void>): Promise<void> {
    this.inboundReplies.set(ownerId, (this.inboundReplies.get(ownerId) ?? 0) + 1);
    let responded = false;
    try {
      await respond();
      responded = true;
    } finally {
      const remaining = this.inboundReplies.get(ownerId)! - 1;
      if (remaining > 0) {
        this.inboundReplies.set(ownerId, remaining);
      } else {
        this.inboundReplies.delete(ownerId);
        if (responded) await this.flushMessages({ remindersOnly: true });
      }
    }
  }

  async flushMessages({ remindersOnly = false } = {}): Promise<void> {
    // A watchdog tick and a reply may race. Only one flush can send a row at a time.
    const request = ++this.flushRequest;
    const flush = this.outboundFlush.then(() => this.deliverMessages(request, remindersOnly));
    this.outboundFlush = flush.catch(() => {});
    await flush;
  }

  private pendingDelivery() {
    const ordinary: PendingMessage[] = [];
    const reminders = new Map<string, PendingMessage>();
    for (const message of this.store.unsentMessages()) {
      if (!message.body.waitReminder && !legacyWaitReason(message.body)) {
        ordinary.push(message);
        continue;
      }
      const current = this.currentWaitReminder(message);
      if (!current || reminders.has(current.taskId)) {
        this.store.discardMessage(message.id);
      } else {
        reminders.set(current.taskId, message);
      }
    }

    return { ordinary, reminders: [...reminders.values()] };
  }

  private async deliverMessages(request: number, remindersOnly: boolean): Promise<void> {
    const channel = this.ctx.require(this.ctx.channels, this.config.channel, '消息渠道');
    const { ordinary, reminders } = this.pendingDelivery();
    const blockedOwners = new Set(remindersOnly ? ordinary.map(message => message.ownerId) : []);

    // Preserve the order of replies and other messages. Waiting reminders go last.
    for (const message of remindersOnly ? reminders : [...ordinary, ...reminders]) {
      let body = message.body;
      const noticeTask=body.data?.screenUnlockNotice ? this.store.getTask(body.taskId ?? '') : undefined;
      if (body.data?.screenUnlockNotice && (noticeTask?.state!=='waiting_user' || noticeTask.waitingFor!=='screen_unlock')) {
        this.store.discardMessage(message.id); continue;
      }
      if (body.waitReminder || legacyWaitReason(body)) {
        // Yield unsent reminders when another flush is waiting, such as a new reply.
        if (request !== this.flushRequest) break;
        if (this.inboundReplies.has(message.ownerId) || blockedOwners.has(message.ownerId)) continue;
        const current = this.currentWaitReminder(message);
        if (!current) {
          this.store.discardMessage(message.id);
          continue;
        }
        body = { ...current, data: { ...body.data, ...current.data } };
        if (!message.body.waitReminder || body.text !== message.body.text) {
          this.store.updatePendingMessage(message.id, body);
        }
      }
      const traceId = this.trace.lookup(`message:${message.id}`);
      const span = traceId ? this.trace.start(traceId, 'result_send', message.attempts > 0 ? 'retry' : 'execution') : undefined;
      try {
        const durable = !!(traceId || body.waitReminder);
        const outbound = durable ? { ...body, data: { ...body.data, durableDelivery: true } } : body;
        const receipt = outbound.data?.localOnly ? { status: 'accepted' as const } : await channel.send(message.ownerId, outbound);
        if (span) this.trace.end(span, receipt?.status === 'deferred' ? 'waiting_user' : 'success', receipt?.status === 'deferred' ? 'channel_buffered' : 'channel_accepted');
        const sent = !durable || receipt?.status !== 'deferred';
        this.store.markMessage(message.id, sent);
        if (!sent && !body.waitReminder) blockedOwners.add(message.ownerId);
      } catch (err) {
        if (span) this.trace.end(span, 'error', 'channel_send_failed');
        this.store.markMessage(message.id, false);
        if (!body.waitReminder) blockedOwners.add(message.ownerId);
        this.log(`消息发送失败（第 ${message.attempts + 1} 次）：${(err as Error).message}`);
      }
    }
  }

  /** 等待当前所有 Worker 执行完（测试与演示用）。 */
  async idle(): Promise<void> {
    while (this.inflight.size > 0 || this.localRouting.size>0) await Promise.allSettled([...this.inflight,...this.localRouting.values()]);
  }
}
