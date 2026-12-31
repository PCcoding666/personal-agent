// 控制服务：持有状态与权限。负责事件落库去重、过滤、订阅直通、调用 Router、
// 按槽位派发 Worker、检查点、审批、操作记录、工作目录操作权互斥、消息发送。
import type { InboundEvent, MobileFallback, StoredEvent, Task, TaskDegradation, WorkerOutcome, RouterDecision } from '../core/types.ts';
import { detectRealtimeMobileIntent, formatDegradedFailure, formatDegradedResult, isTaskDegradation } from '../router/live-intent.ts';
import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { PluginContext, OutboundMessage, WorkerTools, RouterContext, StopReceipt, HarnessProcessInfo } from '../core/plugin.ts';
import { availableFrame, validWritePreview, type Preview, type WriteCheckpoint } from './mobile-preview.ts';
import type { AppConfig } from '../core/config.ts';
import { MESSAGE_DISCARDED, Store, type Clock, type PendingMessage } from './store.ts';
import { mobileControlPaused, probeScreenUnlock, type UnlockProbe } from '../mobile/screen-unlock.ts';
import { LIVE_LOOKUP_SECONDS, LIVE_QUEUE_SECONDS, LIVE_STATUS_SECONDS, singleAppLookup } from '../mobile/live-budget.ts';
import { programFilter } from './filter.ts';
import { Access } from './access.ts';
import { ProfileInbox, looksLikePrivateIdentity, privateInputNotice } from '../private/inbox.ts';
import { holdPath } from '../private/broker.ts';
import { initPersonal, recordPreferenceRead, recordQueue } from './personal.ts';
import { CaseManager } from '../events/cases.ts';
import { ExecutionTrace, isRequestId, newRequestId } from './trace.ts';
import { NEARBY_SELECTION_TTL_MS, nearbySelectionDecision } from './nearby-selection.ts';
import { wechatReadStage } from '../mobile/live-status.ts';
import { nearbyDecision, type NearbyCard } from '../mobile/nearby.ts';
import { ContextStore, renderBundle } from '../context/store.ts';
import { PreferencesStore, defaultPreferencesPath } from '../core/preferences.ts';
import { RuntimeHealthCache } from './runtime-health.ts';
import { answerPausedQuestion, isValidWriteAction, normalizeBookingTarget, type MobileRequest } from '../mobile/runtime.ts';
import { normalizeCallId } from '../plugins/workers/portal-call.ts';
import { inspectRunnerProcess, terminateRunnerProcess, type RunnerProcessState } from '../plugins/runners/index.ts';

export interface ControlServiceOptions {
  inspectRunner?: (proc: HarnessProcessInfo) => RunnerProcessState;
  isRunnerAlive?: (proc: HarnessProcessInfo) => boolean;
  terminateRunner?: (proc: HarnessProcessInfo) => Promise<boolean>;
}

export type IngestResult =
  | { outcome: 'duplicate'; requestId?: string }
  | { outcome: 'filtered_out'; reason: string; requestId?: string }
  | { outcome: 'passthrough'; taskId: string; requestId?: string }
  | { outcome: 'routed'; decision: string; taskId?: string; requestId?: string };

/** 用户在界面上的操作（审批、回答），统一转成 control 来源的事件，同样落库去重。 */
export type UserCommand =
  | { type: 'approval'; approvalId: string; approve: boolean; cmdId: string }
  | { type: 'cancel'; taskId: string; cmdId: string }
  | { type: 'answer'; taskId: string; text: string; cmdId: string };

/** 不是用户直接发起的任务（本机会话事件触发、或历史遗留无来源），其进展只进控制台/网页，不打扰微信。 */
export function quietFor(task: Task): { quiet: true } | undefined {
  return task.origin === 'dm' ? undefined : { quiet: true };
}

type WaitReminder = OutboundMessage & { taskId: string };

const LEGACY_WAIT_REMINDER = /^任务「[\s\S]*」还在等你处理（([^）]+)）。$/;

function legacyWaitReason(message: OutboundMessage): string | undefined {
  return message.type === 'text' && message.taskId ? LEGACY_WAIT_REMINDER.exec(message.text)?.[1] : undefined;
}

const STALE_USER_WAIT_MS = 24 * 60 * 60 * 1000;

export interface ClosedExpiredWait {
  taskId: string;
  reason: 'stale_waiting_user' | 'booking_window_ended';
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
function changedScenarioWait(checkpoint: Record<string, unknown>): Extract<WorkerOutcome, {status:'waiting_user'}> {
  const prompt = '手机任务已按你的新要求更新。请解锁手机并回复“好了”，继续更新后的任务。';
  return {status:'waiting_user', reason:'question', prompt, checkpoint:{
    ...checkpoint, humanVerification:true, waitPrompt:prompt, waitReason:undefined,
    unlockNoticeSent:undefined, unlockBeforeLaunch:undefined, screenWaitDevice:undefined, screenResumeAttempt:undefined,
  }};
}

type MobileWait = 'mobile_busy' | 'mobile_paused' | 'mobile_user_wait' | 'mobile_queue' | 'worker_capacity';

export function usesMobileNow(task?: Task): boolean {
  if (!task) return false;
  if (task.kind === 'mobile_task') return true;
  if (task.kind !== 'orchestrate') return false;
  const cp = task.checkpoint as { activeTool?: string; currentIndex?: number; steps?: { tool?: string }[]; args?: { steps?: { tool?: string }[] } } | undefined;
  if (cp?.activeTool) return cp.activeTool === 'mobile_task';
  const idx = cp?.currentIndex ?? 0;
  const steps = cp?.steps ?? cp?.args?.steps;
  return Array.isArray(steps) && steps[idx]?.tool === 'mobile_task';
}

const verificationDone = /^(?:好了|已完成|完成了|验证好了|验证码好了|已验证|ok了|正确的|正确|对的|是的|没错|确认|确认了|没问题|可以发了|发吧)[。！!\s]*$/i;

function resumedCheckpoint(cp: Record<string, any>) {
  const resumed = {
    humanVerification:false, waitReason:undefined, waitPrompt:undefined, waitContext:undefined,
    humanResumeAttempt:(cp.humanResumeAttempt ?? 0)+1,
  };
  return { ...cp, ...resumed, ...(cp.subCheckpoint ? {subCheckpoint:{...cp.subCheckpoint,...resumed}} : {}) };
}

function rejectedSummary(task: Task) {
  const cp = task.checkpoint as {previewResult?: Preview} | undefined;
  switch (cp?.previewResult?.writeAction) {
    case 'add_to_cart': return '已拒绝，未加入购物车。';
    case 'checkout_preview': return '已拒绝，未进入结算确认页。';
    case 'free_booking': return '已拒绝，未提交预订。';
    case 'send_wechat_message': return '已拒绝，未发送微信消息。';
    default: return '已拒绝，未执行这次操作。';
  }
}

export class ControlService {
  readonly trace: ExecutionTrace;
  readonly access: Access;
  readonly profiles: ProfileInbox;
  readonly cases: CaseManager;
  readonly preferences: PreferencesStore;
  readonly health: RuntimeHealthCache;
  private checkingUnlock = false;
  private sendingUnlockNotice = new Set<number>();
  private running = new Set<string>(); // 运行中的 taskId
  private queueDeadlines = new Map<string, {until:number; timer:NodeJS.Timeout}>();
  private lookupReaders = new Map<string, () => string>();
  private taskLogs = new Map<string, string[]>(); // 运行中任务的最近进度日志
  private taskCancellations = new Map<string,AbortController>();
  readonly unavailableRunners = new Map<string, string>(); // 运行时发现不可用的执行器 → 原因
  private inflight = new Set<Promise<void>>();
  private checkingStops = new Set<string>();
  private inFlightStopRetries = new Map<string, Promise<IngestResult | { outcome: 'error'; error: string }>>();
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
  private inspectRunner: (proc: HarnessProcessInfo) => RunnerProcessState;
  private terminateRunner: (proc: HarnessProcessInfo) => Promise<boolean>;
  private listeners = new Set<(ownerId: string, msg: OutboundMessage) => void>();
  private waitReminderListeners = new Set<(taskId: string, deliveredAt: Date) => void>();

  constructor(
    ctx: PluginContext,
    store: Store,
    config: AppConfig,
    now: Clock = () => new Date(),
    opts: ControlServiceOptions = {},
  ) {
    this.ctx = ctx;
    this.store = store;
    this.config = config;
    this.now = now;
    this.inspectRunner =
      opts.inspectRunner ??
      (opts.isRunnerAlive ? (proc) => (opts.isRunnerAlive!(proc) ? 'alive' : 'dead') : inspectRunnerProcess);
    this.terminateRunner = opts.terminateRunner ?? terminateRunnerProcess;
    this.context = new ContextStore(store.db);
    this.trace = new ExecutionTrace(store.db, now);
    this.access = new Access(store.db, now);
    this.profiles = new ProfileInbox(this);
    this.cases = new CaseManager(this);
    initPersonal(store.db);
    this.preferences = new PreferencesStore(defaultPreferencesPath(config.dbPath, config.preferencesFile));
    const phoneHealthFile = config.dbPath !== ':memory:' ? join(dirname(config.dbPath), 'phone-health.json') : undefined;
    this.health = new RuntimeHealthCache({ phoneHealthFile, now });
  }

  /** 订阅所有发给用户的消息（本地界面用）。 */
  onMessage(fn: (ownerId: string, msg: OutboundMessage) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** 订阅「等待提醒成功投递」：watchdog 据此把重启恢复投递的提醒同步记入节流记忆，
   *  避免新进程节流表为空时对同一片段紧接着再投递一条（#73 W-1）。 */
  onWaitReminderDelivered(fn: (taskId: string, deliveredAt: Date) => void): () => void {
    this.waitReminderListeners.add(fn);
    return () => this.waitReminderListeners.delete(fn);
  }

  routerContext(event?: StoredEvent): RouterContext {
    // 访客发起的对话：看不到 owner 的跟踪事项和别人的任务标题；没有上下文权限时，会话召回为空。
    const guest=this.access.guestOfSource(event?.source);
    const useContext=!guest||guest.perms.context;
    const ownTask=(id:string)=>!guest||!!this.store.db.prepare('SELECT 1 FROM task_inbox i JOIN events e ON e.id=i.event_id WHERE i.task_id=? AND e.source=? LIMIT 1').get(id,event!.source);
    const weixinScope = event?.source === 'weixin' ? (event.payload as {nearbyScope?:string} | undefined)?.nearbyScope : undefined;
    const sameBinding = !weixinScope || weixinScope === this.weixinBinding();
    return {
      requestId: event?.requestId,
      traceId: event ? this.trace.lookup(`event:${event.id}`) : undefined,
      trackedCases:()=>guest?[]:this.cases.list(),
      preferences:()=>guest?undefined:recordPreferenceRead(this.store.db,this.config.owner.id,this.now(),this.preferences.loadForRouter()),
      runtimeState:()=>({observedAt:this.now().toISOString(),routerModel:guest?'PA':this.config.router.model,mobileModel:guest?'PA':this.config.mobile.model||this.config.worker.model,mobileEnabled:this.config.mobile.enabled,
        mobilePaused:this.isMobilePaused(),
        mobileVision:this.config.mobile.vision===true,
        computerEnabled:!guest&&this.config.computer.enabled,...(guest?{allowedMobileApps:guest.perms.apps}:{}),
        ...this.health.snapshotForRouter({mobileEnabled:this.config.mobile.enabled,computerEnabled:!guest&&this.config.computer.enabled,guestApps:guest?.perms.apps}),
        activeMobileTasks:[...this.running].map(id=>this.store.getTask(id)).filter((t): t is Task => usesMobileNow(t)).map(t=>ownTask(t.id)?{id:t.id,title:t.title,state:t.state}:{id:'other',title:'其他人的手机任务',state:t.state})}),
      recentRegistrationPage: () => {
        if (!event || event.kind !== 'dm' || !sameBinding) return undefined;
        const row = this.store.db.prepare(`SELECT t.result FROM tasks t JOIN task_inbox i ON i.task_id=t.id
          JOIN events e ON e.id=i.event_id WHERE t.owner_id=? AND e.source=? AND e.id<? AND t.kind='public_lookup'
          AND t.state='done' AND e.received_at>=? AND (? IS NULL OR json_extract(e.body,'$.payload.nearbyScope')=?) ORDER BY e.id DESC LIMIT 1`).get(event.ownerId, event.source, event.id,
            new Date(this.now().getTime() - 2 * 3600_000).toISOString(), weixinScope ?? null, weixinScope ?? null) as {result:string} | undefined;
        if (!row || !/报名|购票/.test(row.result)) return undefined;
        return row.result.match(/https:\/\/[^\s<>()\[\]，。；、！？“”【】]+/i)?.[0];
      },
      recentDialogue: () => {
        if(!event || event.kind!=='dm' || !sameBinding) return [];
        const cutoff=new Date(this.now().getTime()-2*60*60_000).toISOString();
        const previous=this.store.db.prepare("SELECT id,body,received_at FROM events WHERE owner_id=? AND source=? AND id<? AND received_at>=? AND json_extract(body,'$.kind')='dm' AND (? IS NULL OR json_extract(body,'$.payload.nearbyScope')=?) ORDER BY id DESC LIMIT 8").all(event.ownerId,event.source,event.id,cutoff,weixinScope ?? null,weixinScope ?? null) as any[];
        const seed=event.source.startsWith('lab:') ? (event.payload as any)?.conversationContext : undefined;
        const dialogue: {role:'user'|'assistant';content:string}[]=Array.isArray(seed) ? seed.slice(-20).filter(m=>['user','assistant'].includes(m?.role) && typeof m?.content==='string').map(m=>({role:m.role,content:m.content.slice(0,1500)})) : [];
        for(const row of previous.reverse()) {
          dialogue.push({role:'user',content:String(JSON.parse(row.body).text).slice(0,1500)});
          const next=this.store.db.prepare("SELECT received_at FROM events WHERE owner_id=? AND source=? AND id>? AND id<=? ORDER BY id LIMIT 1").get(event.ownerId,event.source,row.id,event.id) as any;
          const replies=this.store.db.prepare(`SELECT m.body FROM messages m LEFT JOIN execution_trace_messages em ON em.message_id=m.id JOIN execution_trace_links l ON l.key='message:'||m.id WHERE m.sent IN (0,1) AND
            (m.sent=1 OR (json_type(m.body,'$.nearbyCard') IS NULL AND json_type(m.body,'$.data.nearbyResultId') IS NULL)) AND m.created_at<=? AND (em.event_id=? OR (em.event_id IS NULL AND l.trace_id=(SELECT trace_id FROM execution_trace_links WHERE key=?) AND m.created_at>=? AND m.created_at<?)) ORDER BY m.id DESC LIMIT 2`).all(event.receivedAt,row.id,`event:${row.id}`,row.received_at,next?.received_at ?? event.receivedAt) as any[];
          for(const reply of replies.reverse()) dialogue.push({role:'assistant',content:String(JSON.parse(reply.body).text).slice(0,1200)});
        }
        return dialogue;
      },
      search: (q, limit) => useContext ? this.context.recall(q, { limit }) : [],
      recentSessions: (limit) => useContext ? this.context.recentSessions({ limit }) : [],
      runners: () => this.runnerOrder(),
    };
  }

  log(msg: string): void {
    const line = `[${this.now().toISOString()}] ${msg}`;
    this.logs.push(line);
    if (process.env.PA_DEBUG) console.error(line);
  }

  /** 事后要能查到的问题：除内存日志外也写 stderr（常驻服务里即 data/pa.log）。测试进程里只在 PA_DEBUG 时打印。 */
  warn(msg: string): void {
    const line = `[${this.now().toISOString()}] ${msg}`;
    this.logs.push(line);
    if (process.env.PA_DEBUG || !process.env.NODE_TEST_CONTEXT) console.error(line);
  }

  get logLines(): readonly string[] {
    return this.logs;
  }

  activeWorkerTaskIds(): string[] {return [...this.running];}
  liveLookupProgress(taskId: string): string {return this.lookupReaders.get(taskId)?.() ?? '';}
  taskProgressLogs(taskId: string): readonly string[] {return this.taskLogs.get(taskId) ?? [];}
  private queuedMobileTasks(): Task[] {
    return this.store.activeTasks(this.config.owner.id).filter(task => usesMobileNow(task) && task.state==='queued');
  }
  mobileQueuePositions(): Map<string,number> {
    return new Map(this.queuedMobileTasks().map((task,index) => [task.id,index+1]));
  }

  private isMobilePaused(): boolean {
    const mobile = this.config.mobile;
    if (!mobile.enabled || (!mobile.controlFile && !mobile.artifactsDir)) return false;
    if (mobile.artifactsDir && existsSync(holdPath(mobile))) return true;
    const controlPath = mobile.controlFile ?? (mobile.artifactsDir ? join(mobile.artifactsDir, '..', 'control.json') : undefined);
    if (!controlPath) return false;
    try {
      return JSON.parse(readFileSync(controlPath, 'utf8')).paused === true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
  }

  private mobileWaitReason(task: Task): MobileWait | undefined {
    if (!usesMobileNow(task)) return;
    if (task.wakeAt && task.wakeAt>this.now().toISOString()) return 'mobile_busy';
    if ([...this.running].some(id => id!==task.id && usesMobileNow(this.store.getTask(id)))) return 'mobile_busy';
    if (this.isMobilePaused()) return 'mobile_paused';
    const otherWaiting=this.store.activeTasks(task.ownerId).some(other => other.id!==task.id &&
      usesMobileNow(other) && other.state==='waiting_user' &&
      (other.checkpoint as {holdMobileQueue?:boolean}|undefined)?.holdMobileQueue===true && !this.closeRevokedGuestTask(other));
    if (otherWaiting) return 'mobile_user_wait';
    if (this.running.has(task.id)) return; // This step already owns a worker slot.
    const head=this.queuedMobileTasks()[0];
    if (head && head.id!==task.id) return 'mobile_queue';
    if (this.running.size>=this.config.worker.maxConcurrent) return 'worker_capacity';
  }

  private timedLookup(task?: Task): task is Task {
    const cp=task?.checkpoint as {args?:Partial<MobileRequest>;previewResult?:unknown;commitApprovalId?:string}|undefined;
    return task?.kind==='mobile_task' && !cp?.previewResult && !cp?.commitApprovalId && singleAppLookup(cp?.args) &&
      this.messageOrigin(task.id)?.liveLookup===1 && !this.access.guestOfTask(task.id);
  }

  private clearQueueDeadline(id:string): void {
    clearTimeout(this.queueDeadlines.get(id)?.timer);
    this.queueDeadlines.delete(id);
  }

  closeLiveTimers(): void {
    for(const id of this.queueDeadlines.keys()) this.clearQueueDeadline(id);
  }

  private pauseExpiredLookup(task:Task): boolean {
    const budget=this.queueDeadlines.get(task.id);
    if (!budget || budget.until>this.now().getTime()) return false;
    this.clearQueueDeadline(task.id);
    if (task.state!=='queued' || !this.timedLookup(task)) return false;
    const trace=this.trace.lookup('task:'+task.id);
    const step=trace && this.trace.openStep(trace,'device_queue');
    if (step) this.trace.end(step,'waiting_user','queue_budget');
    const prompt='「'+task.title+'」排队已满'+LIVE_QUEUE_SECONDS+'秒，本轮尚未开始查询。已暂停，点“重新排队”继续，或取消。';
    this.store.updateTask(task.id,{wakeAt:undefined});
    const pending=this.applyOutcome(task,{status:'waiting_user',reason:'question',prompt,
      checkpoint:{...task.checkpoint as object,waitReason:'queue_budget',waitPrompt:prompt,holdMobileQueue:false}})
      .catch(err=>this.log('排队提醒失败 '+String(err))).finally(()=>this.inflight.delete(pending));
    this.inflight.add(pending);
    return true;
  }

  liveQueueProgress(id:string): string {
    const budget=this.queueDeadlines.get(id);
    if(!budget) return '';
    const row=this.store.getTask(id);
    if(row?.state!=='queued') return '';
    const ahead=this.queuedMobileTasks();
    const index=ahead.findIndex(t=>t.id===id);
    const other=[...this.running].map(key=>this.store.getTask(key)).find(t=>t?.id!==id && usesMobileNow(t));
    const remaining=Math.max(0,Math.ceil((budget.until-this.now().getTime())/1000));
    let reason=row.waitingFor==='mobile_paused'?'手机已暂停':row.waitingFor==='mobile_user_wait'?'前一单等待人工处理':
      row.waitingFor==='worker_capacity'?'执行槽位忙':'手机被占用';
    if(this.timedLookup(other) && ahead.slice(0,index).every(t=>this.timedLookup(t))){
      const elapsed=this.phoneTiming(other.id)?.currentRunSec ?? 0;
      const eta=(index+1)*Math.min(LIVE_LOOKUP_SECONDS,this.config.mobile.timeoutSec)-elapsed;
      reason=eta>remaining?'前面还有多项查询，可能超出排队时限':eta>0?'按前序查询时限估算还需约 '+Math.ceil(eta)+' 秒（可提前）':'前一单正在收尾';
    }
    return 'Redmi 队列第 '+(index+1)+' 位，'+reason+'。再等 '+remaining+' 秒仍未开始会暂停，期间可取消。';
  }

  phoneTiming(taskId:string) {
    const traceId=this.trace.lookup('task:'+taskId);
    if(!traceId) return;
    const rows=this.store.db.prepare("SELECT name,started_at,duration_ms FROM execution_trace WHERE trace_id=? AND name IN ('worker','device_queue')").all(traceId);
    if(!rows.length) return;
    let queueMs=0,runMs=0,currentRunMs=0;
    for(const row of rows){
      const ms=row.duration_ms===null?Math.max(0,this.now().getTime()-Date.parse(String(row.started_at))):Number(row.duration_ms);
      if(row.name==='device_queue') queueMs+=ms;
      else { runMs+=ms; if(row.duration_ms===null)currentRunMs=ms; }
    }
    return {queueSec:Math.round(queueMs/100)/10,runSec:Math.round(runMs/100)/10,currentRunSec:Math.floor(currentRunMs/1000)};
  }

  private markMobileQueued(task: Task, reason: MobileWait): void {
    const current=this.store.getTask(task.id);
    if(!this.queueDeadlines.has(task.id) && this.timedLookup(current)){
      const until=(current.checkpoint as {queueUntil?:number})?.queueUntil ?? this.now().getTime()+LIVE_QUEUE_SECONDS*1000;
      const delay=Math.max(0,until-this.now().getTime());
      const timer=setTimeout(()=>{
        const row=this.store.getTask(task.id);
        if(row && this.pauseExpiredLookup(row)) this.dispatchQueued(row.ownerId);
        else this.clearQueueDeadline(task.id);
      }, delay).unref();
      this.queueDeadlines.set(task.id,{until,timer});
    }
    if (task.state!=='queued' || task.waitingFor!==reason) this.store.updateTask(task.id,{state:'queued',waitingFor:reason});
    const id=this.trace.lookup(`task:${task.id}`);
    if (id && !this.trace.openStep(id,'device_queue')) this.trace.start(id,'device_queue','queue_wait',reason,task.requestId);
  }

  private mobileQueueAck(task: Task): string {
    const progress=this.liveQueueProgress(task.id);
    if(progress) return '已收到「'+task.title+'」。'+progress;
    return `已收到「${task.title}」。Redmi 队列第 ${this.mobileQueuePositions().get(task.id)} 位，轮到后自动执行。`;
  }

  activeRequests(): {eventId:number;state:'queued'|'routing'}[] {return [...this.requests].map(([eventId,state])=>({eventId,state}));}
  /** 邀请码失效后，访客那个等人处理的任务没人能回应了：取消它，别让它一直占着手机队列。 */
  private closeRevokedGuestTask(task:Task):boolean {
    const guest=this.access.guestOfTask(task.id);
    if(!guest||guest.active)return false;
    const traceId=this.trace.lookup(`task:${task.id}`);
    if(traceId)this.trace.finishWait(traceId,'cancelled','invite_revoked');
    this.store.updateTask(task.id,{state:'cancelled',waitingFor:undefined,wakeAt:undefined,result:'邀请码已失效，任务已取消。'},true);
    this.store.unsubscribeTask(task.id);
    this.log(`访客任务已取消（邀请码已失效）：${task.id}`);
    return true;
  }

  /**
   * 吊销邀请码：登录立即失效，并复用用户取消路径停掉该访客名下所有活跃任务
   * （含正在执行的手机任务：abort 信号 + worker.cancel + 状态 cancelled + 退订）。
   * Access 层不反向依赖控制服务；吊销入口统一走这里。
   */
  async revokeInvite(inviteId: string): Promise<{ revoked: boolean; cancelled: string[] }> {
    const revoked = this.access.revokeInvite(inviteId);
    if (!revoked) return { revoked: false, cancelled: [] };
    const cancelled: string[] = [];
    for (const task of this.store.activeTasks()) {
      if (this.access.guestOfTask(task.id)?.id !== inviteId) continue;
      // 吊销与执行是并发的：任务可能刚好跑完，只取消仍活跃的，不覆盖已落定的结果。
      const current = this.store.getTask(task.id);
      if (!current || ['done', 'failed', 'cancelled'].includes(current.state)) continue;
      await this.command(this.config.owner.id, { type: 'cancel', taskId: task.id, cmdId: randomUUID() });
      this.store.updateTask(task.id, { result: '邀请码已失效，任务已取消。' }, true);
      cancelled.push(task.id);
    }
    return { revoked: true, cancelled };
  }

  hasNewerMobileTask(task:Task):boolean {
    return !!this.store.db.prepare(`SELECT 1 FROM tasks t JOIN task_inbox i ON i.task_id=t.id JOIN events e ON e.id=i.event_id
      WHERE t.owner_id=? AND t.kind='mobile_task' AND t.rowid>(SELECT rowid FROM tasks WHERE id=?)
      AND e.source IN (SELECT old.source FROM task_inbox oi JOIN events old ON old.id=oi.event_id WHERE oi.task_id=? AND old.source!='control') LIMIT 1`).get(task.ownerId,task.id,task.id);
  }

  // ---------------- 事件入口 ----------------
  async ingest(e: InboundEvent): Promise<IngestResult> {
    if (e.kind === 'dm' && looksLikePrivateIdentity(e.text)) return { outcome: 'filtered_out', reason: privateInputNotice, requestId: isRequestId(e.requestId) ? e.requestId : undefined };
    const ev = this.store.insertEvent(e);
    if (!ev) {
      const existing = this.store.getEventByExternalId(e.source, e.externalId);
      this.log(`${existing?.requestId ? `[${existing.requestId}] ` : ''}去重：${e.source}/${e.externalId}`);
      return { outcome: 'duplicate', requestId: existing?.requestId };
    }
    if (ev.kind === 'dm') {
      const id=this.trace.id(`event:${ev.id}`);
      if (ev.requestId) this.trace.link(`request:${ev.requestId}`, id);
      this.trace.end(this.trace.start(id,'receive','execution',undefined,ev.requestId),'success','ok');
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
      if (ev.source.startsWith('lab:')) return local?.source === ev.source;
      if (local) return false;
      const scope = ev.source === 'weixin' ? (ev.payload as {nearbyScope?:string} | undefined)?.nearbyScope : undefined;
      if (!scope) return true;
      const origin = this.messageOrigin(task.id);
      return origin?.source !== 'weixin' || origin.binding === scope;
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

  /**
   * 非审批类 waiting_user 任务（人工接管 / 验证 / 提问等）自动归档结案：
   * 超过 24 小时未处理，或已命中 bookingWindowEnded() 时软关闭为终态，
   * 完整保留历史消息、轨迹与检查点，不再无限挂占首页「待我处理」。
   */
  async closeExpiredUserWaits(): Promise<ClosedExpiredWait[]> {
    const now = this.now();
    const closed: ClosedExpiredWait[] = [];
    const dispatchOwners = new Set<string>();
    for (const task of this.store.activeTasks()) {
      if (task.state !== 'waiting_user') continue;
      if (task.waitingFor?.startsWith('approval:')) continue;
      const checkpoint = task.checkpoint as {
        args?: Pick<MobileRequest, 'scenario' | 'goal' | 'bookingTarget'>;
      } | undefined;
      const windowEnded = bookingWindowEnded(task, checkpoint?.args, now);
      const sinceIso = task.lastProgressAt || task.updatedAt || task.createdAt;
      const waitedMs = now.getTime() - Date.parse(sinceIso);
      const stale = Number.isFinite(waitedMs) && waitedMs >= STALE_USER_WAIT_MS;
      if (!windowEnded && !stale) continue;
      const reason: ClosedExpiredWait['reason'] = windowEnded ? 'booking_window_ended' : 'stale_waiting_user';
      const traceId = this.trace.lookup(`task:${task.id}`);
      if (traceId) this.trace.finishWait(traceId, 'cancelled', windowEnded ? 'booking_window_ended' : 'wait_expired');
      const result = windowEnded
        ? '目标时间窗已过，等待处理已自动归档关闭。'
        : '超过 24 小时未处理，等待已自动归档关闭。';
      this.store.updateTask(task.id, { state: 'cancelled', waitingFor: undefined, wakeAt: undefined, result }, true);
      this.store.unsubscribeTask(task.id);
      if (task.kind === 'mobile_task' || task.kind === 'orchestrate') {
        await this.profiles.taskCancelled(task.id);
        dispatchOwners.add(task.ownerId);
      }
      this.log(`等待过期自动归档（${reason}）：关闭任务 ${task.id}`);
      closed.push({ taskId: task.id, reason });
    }
    for (const ownerId of dispatchOwners) this.dispatchQueued(ownerId);
    return closed;
  }

  /** 回收非活跃 agent:* 租约前核验关联子进程是否已退出；无法确认退出时保留租约以防并发写工作目录。 */
  private async reapOrphanAgentLeases(onlyResource?: string): Promise<Set<string>> {
    const kept = new Set<string>();
    const leases = onlyResource
      ? (() => {
          const single = this.store.getLease(onlyResource);
          return single ? [single] : [];
        })()
      : this.store.agentLeases();
    for (const lease of leases) {
      if (!lease.holder.startsWith('agent:')) continue;
      const holderTaskId = lease.holder.slice('agent:'.length);
      if (this.running.has(holderTaskId)) {
        kept.add(lease.resource);
        continue;
      }
      const proc = lease.runnerMeta ?? (lease.runnerPid ? { pid: lease.runnerPid } : undefined);
      if (!proc) {
        if (onlyResource) this.store.releaseLease(lease.resource, lease.token);
        continue;
      }
      let state: RunnerProcessState = 'indeterminate';
      try {
        state = this.inspectRunner(proc);
      } catch (e) {
        this.log(`检查孤儿执行器进程 ${proc.pid} 存活状态失败，保留租约 ${lease.resource}：${(e as Error).message}`);
        kept.add(lease.resource);
        continue;
      }
      if (state === 'dead') {
        if (onlyResource) this.store.releaseLease(lease.resource, lease.token);
        continue;
      }
      if (state === 'indeterminate') {
        this.log(`无法核验孤儿执行器进程 ${proc.pid} 身份，保守保留工作目录租约 ${lease.resource}`);
        kept.add(lease.resource);
        continue;
      }
      this.log(`发现孤儿执行器进程 ${proc.pid} 仍在占用 ${lease.resource}，尝试终止并等待退出`);
      let stopped = false;
      try {
        stopped = await this.terminateRunner(proc);
      } catch (e) {
        this.log(`终止孤儿执行器进程 ${proc.pid} 异常，保留租约 ${lease.resource}：${(e as Error).message}`);
      }
      if (stopped) {
        if (onlyResource) this.store.releaseLease(lease.resource, lease.token);
      } else {
        this.log(`无法确认孤儿执行器进程 ${proc.pid} 已退出，保留工作目录租约 ${lease.resource}`);
        kept.add(lease.resource);
      }
    }
    return kept;
  }

  /** 重启后补处理状态为 new 的事件。 */
  async recover(): Promise<void> {
    // 重启前先核验并终止遗留的孤儿 runner 子进程；无法确认退出的租约保持锁定，防并发写同一目录。
    const keptLeases = await this.reapOrphanAgentLeases();
    this.store.clearAgentLeases(keptLeases);
    await this.profiles.reconcile();
    const events = this.store.pendingEvents();
    const recoverEvents = async () => {
      await this.closeExpiredApprovals();
      await this.closeExpiredUserWaits();
      for (const ev of events) {
        // A stale chat that never made it through routing must not silently start
        // a new real-world action on a later restart. Preserve it in the conversation.
        if (ev.kind==='dm' && ev.source.startsWith('lab:') && !ev.taskId &&
            this.now().getTime()-Date.parse(ev.receivedAt)>3600_000) {
          this.store.setEventStatus(ev.id,'expired');
          continue;
        }
        await this.process(ev);
      }
    };
    const ownerId = this.config.owner.id;
    if (events.some(ev => ev.ownerId === ownerId && ev.source === 'weixin' && ev.kind === 'dm')) {
      await this.withInboundReply(ownerId, recoverEvents);
    } else {
      await recoverEvents();
    }
    for (const t of this.store.activeTasks()) {
      if (this.running.has(t.id)) continue; // Processing a pending event above may already have started this task.
      if (t.state === 'running' || t.state === 'queued') {
        if (t.state === 'running') this.store.updateTask(t.id, { state: 'queued' });
        this.dispatch(t.id);
      }
    }
    this.pendingDelivery();
  }

  private async process(ev: StoredEvent): Promise<IngestResult> {
    this.requests.set(ev.id,'routing');
    try {return await this.processEvent(ev);} finally {this.requests.delete(ev.id);}
  }

  private async processEvent(ev: StoredEvent): Promise<IngestResult> {
    const reqId = ev.requestId;
    const reqTag = reqId ? `[${reqId}] ` : '';
    if (ev.ownerId !== this.config.owner.id) {
      this.store.setEventStatus(ev.id, 'filtered_out');
      return { outcome: 'filtered_out', reason: 'unknown_owner', requestId: reqId };
    }

    const sourceBinding = ev.source === 'weixin' ? (ev.payload as {nearbyScope?:string} | undefined)?.nearbyScope : undefined;
    if (sourceBinding && sourceBinding !== this.weixinBinding()) {
      this.store.setEventStatus(ev.id, 'filtered_out');
      return {outcome:'filtered_out', reason:'weixin_binding_changed', requestId: reqId};
    }

    // 订阅直通：有话题 ID 且已有任务订阅，直接投给对应 Worker，不经过 Router（也不受信号类型过滤）
    if (ev.topicKey) {
      const sub = this.store.findSubscriber(ev.ownerId, ev.topicKey);
      if (sub) {
        this.deliver(sub, ev);
        this.log(`${reqTag}直通：${ev.topicKey} -> ${sub.id}`);
        return { outcome: 'passthrough', taskId: sub.id, requestId: reqId };
      }
    }

    // 同一 harness 会话若已有活跃或排队中的 follow_up 任务（含尚未首次调度落订阅表的 queued 任务），直接并入而非重复走 Router 新建
    if (ev.kind === 'harness' && ev.signal === 'session_idle' && ev.topicKey) {
      const topicKey = ev.topicKey;
      const existing = this.store.activeTasks(ev.ownerId).find((task) => {
        if (task.kind !== 'follow_up' || !['queued', 'running', 'waiting_event'].includes(task.state)) return false;
        const args = (task.checkpoint as { args?: { harness?: string; sessionId?: string } } | undefined)?.args;
        if (args?.harness && args?.sessionId && `${args.harness}:${args.sessionId}` === topicKey) return true;
        return Boolean(
          this.store.db
            .prepare('SELECT 1 FROM task_inbox i JOIN events e ON e.id = i.event_id WHERE i.task_id = ? AND e.topic_key = ? LIMIT 1')
            .get(task.id, topicKey),
        );
      });
      if (existing) {
        this.deliver(existing, ev);
        this.log(`${reqTag}复用活跃跟进：${topicKey} -> ${existing.id}`);
        return { outcome: 'passthrough', taskId: existing.id, requestId: reqId };
      }
    }

    const f = programFilter(ev, this.config);
    if (!f.pass) {
      this.store.setEventStatus(ev.id, 'filtered_out');
      this.log(`${reqTag}过滤：${ev.source}/${ev.externalId}（${f.reason}）`);
      return { outcome: 'filtered_out', reason: f.reason, requestId: reqId };
    }

    if (ev.kind === 'dm' && /票[。！!]?$/u.test(ev.text.trim())) {
      const waiting = this.tasksForEvent(ev).filter(t => {
        const cp = t.checkpoint as any;
        if (t.state !== 'waiting_user' || cp?.waitReason !== 'registration_choice') return false;
        return !!this.store.db.prepare("SELECT 1 FROM task_inbox i JOIN events e ON e.id=i.event_id WHERE i.task_id=? AND e.source=?").get(t.id, ev.source);
      });
      const name = ev.text.trim().replace(/^(?:我选|我要|选|要|就选|选择)/u, '').replace(/[。！!]$/, '').trim();
      if (waiting.length === 1 && (waiting[0].checkpoint as any).registrationChoices?.includes(name)) {
        const task = waiting[0], cp = task.checkpoint as any;
        const traceId = this.trace.lookup(`task:${task.id}`);
        if (traceId) { this.trace.merge(this.trace.id(`event:${ev.id}`), traceId); this.trace.finishWait(traceId, 'success', 'user_answered'); }
        this.store.updateTask(task.id, { state: 'queued', waitingFor: undefined, checkpoint: { ...cp, selectedTicket: name, waitReason: undefined } });
        this.deliver(this.store.getTask(task.id)!, ev);
        return { outcome: 'routed', decision: 'append', taskId: task.id, requestId: reqId };
      }
    }

    // A short completion answer can resume one matching human-verification wait.
    // It never approves a booking/ticket, nor wakes an unrelated waiting task.
    if(ev.kind==='dm' && verificationDone.test(ev.text.trim())) {
      const waiting=this.tasksForEvent(ev).filter(t=>usesMobileNow(t) && t.state==='waiting_user' && t.waitingFor==='question' && (t.checkpoint as any)?.humanVerification && !this.hasNewerMobileTask(t));
      if (ev.source.startsWith('lab:') && waiting.length) {
        this.store.setEventStatus(ev.id,'replied');
        await this.send(ev.ownerId, {type:'text', text:'请在原任务上确认已完成验证。', requestId:reqId}, this.trace.id(`event:${ev.id}`), ev.id);
        return {outcome:'routed', decision:'reply', requestId:reqId};
      }
      if(waiting.length===1) {
        const task=waiting[0],cp=task.checkpoint as any;
        const id=this.trace.lookup(`task:${task.id}`),incoming=this.trace.id(`event:${ev.id}`);
        if(id) {this.trace.merge(incoming,id);this.trace.end(this.trace.start(id,'route','execution',undefined,reqId),'success','human_verification_completed');this.trace.finishWait(id,'success','user_answered');}
        this.store.updateTask(task.id,{state:'queued',waitingFor:undefined,checkpoint:resumedCheckpoint(cp)});
        this.deliver(this.store.getTask(task.id)!,ev);
        return {outcome:'routed',decision:'append',taskId:task.id,requestId:reqId};
      }
    }

    // 暂停期间的状态追问（例如“哪个APP?”/“卡在哪了”）：直接回答当前 App 与障碍页，不复读模板也不重跑任务。
    if (ev.kind === 'dm') {
      const waiting = this.tasksForEvent(ev).filter((t) =>
        usesMobileNow(t) && t.state === 'waiting_user' && t.waitingFor === 'question'
        && ((t.checkpoint as any)?.humanVerification || (t.checkpoint as any)?.waitReason === 'manual_takeover')
        && !this.hasNewerMobileTask(t),
      );
      if (waiting.length === 1) {
        const task = waiting[0], cp = task.checkpoint as any;
        const answer = answerPausedQuestion(ev.text, cp);
        if (answer) {
          const id = this.trace.lookup(`task:${task.id}`), incoming = this.trace.id(`event:${ev.id}`);
          if (id) {
            this.trace.merge(incoming, id);
            this.trace.end(this.trace.start(id, 'route', 'execution', undefined, reqId), 'success', 'paused_status_question');
          }
          this.store.setEventStatus(ev.id, 'replied');
          await this.send(ev.ownerId, { type: 'text', text: answer, requestId: reqId }, id, ev.id);
          return { outcome: 'routed', decision: 'reply', taskId: task.id, requestId: reqId };
        }
      }
    }

    const router = this.ctx.router;
    if (!router) throw new Error('Router 未注册');
    await this.closeExpiredApprovals(); // 先清掉等过期审批的死任务，Router 看到的都是还能推进的任务
    await this.closeExpiredUserWaits();
    const traceId=ev.kind === 'dm' ? this.trace.id(`event:${ev.id}`) : undefined;
    if (traceId && reqId) this.trace.link(`request:${reqId}`, traceId);
    const routeSpan=traceId ? this.trace.start(traceId,'route','execution',undefined,reqId) : undefined;
    // 工作台的「重试」「换一种方式」或全双工前脑只读直通：任务已按确定性规则定好，不再经过慢模型 Router。仅认本机管理员 lab: 事件。
    // 全双工前脑拆出的独立只读任务（mobile_task / public_lookup）允许在同一事件已有其他任务时并发入队，不阻塞在慢路由上。
    const followUp = ev.kind === 'dm' && ev.source.startsWith('lab:') ? followUpPayload(ev.payload) : undefined;
    const fastPath = (!followUp || followUp.reroute) && ev.kind === 'dm' && ev.source.startsWith('lab:') && !this.access.guestOfSource(ev.source)
      ? liveFastPathPayload(ev.payload)
      : undefined;
    let decision: RouterDecision;
    try {
      const routeEv = followUp?.reroute ? { ...ev, text: followUp.instruction } : ev;
      const selection = !followUp && ev.kind === 'dm' ? nearbySelectionDecision(this.store.db, ev, this.now(), this.weixinBinding()) : undefined;
      if (!followUp?.decision && !fastPath && !selection && ev.kind === 'dm'
        && this.config.mobile.enabled && this.config.mobile.device && !this.isMobilePaused()
        && (detectRealtimeMobileIntent(routeEv.text) || nearbyDecision(routeEv.text))) {
        await this.health.ensureFreshForLiveIntent(this.config.mobile);
      }
      decision = followUp?.decision ?? fastPath ?? selection ?? await router.decide(routeEv, followUp?.reroute ? [] : this.tasksForEvent(ev), this.routerContext(routeEv));
      if (followUp?.reroute && decision.action === 'new_task' && !decision.ack) {
        decision = { ...decision, ack: '正在按当前状态重新判断执行方式并重试。' };
      }
      // 重试沿用的是当初已经核对过的报名入口，不再按这次的显示文字重新核对。
      if ((!followUp || followUp.reroute) && (decision.action === 'new_task' || decision.action === 'append') && decision.args?.scenario === 'event_registration') {
        const prevUrl = decision.action === 'append'
          ? String(((this.store.getTask(decision.taskId)?.checkpoint as any)?.args?.registrationTarget as {url?:string}|undefined)?.url ?? '')
          : '';
        const url = String((decision.args.registrationTarget as {url?:string})?.url ?? prevUrl);
        const explicit: string[] = routeEv.text.match(/https:\/\/[^\s<>()\[\]，。；、！？“”【】]+/gi) ?? [];
        if (!url || (!explicit.includes(url) && this.routerContext(routeEv).recentRegistrationPage?.() !== url && (!prevUrl || url !== prevUrl))) {
          decision = { action: 'new_task', kind: 'public_lookup', title: '核对官方报名入口', args: { query: routeEv.text }, ack: '我先核对这次报名的官方网站。' };
        }
      }
      const routeReason = decision.action === 'new_task' && decision.degradation
        ? `degraded_from_mobile:${decision.degradation.reason}`
        : 'ok';
      if(routeSpan) this.trace.end(routeSpan, 'success', routeReason);
    } catch (err) {
      if(routeSpan) this.trace.end(routeSpan,'error','router_error');
      // Router 出错时事件保持 new，重启或下次恢复时会重试；同时告知用户
      this.log(`${reqTag}Router 出错：${(err as Error).message}`);
      if (ev.kind === 'dm') await this.send(ev.ownerId, { type: 'text', text: `Router 调用失败：${(err as Error).message}`, requestId: reqId },traceId,ev.id);
      return { outcome: 'routed', decision: 'error', requestId: reqId };
    }
    this.log(`${reqTag}Router：${ev.externalId} -> ${JSON.stringify(decision)}`);

    switch (decision.action) {
      case 'ignore':
        this.store.setEventStatus(ev.id, 'ignored');
        return { outcome: 'routed', decision: 'ignore', requestId: reqId };
      case 'reply':
        this.store.setEventStatus(ev.id, 'replied');
        await this.send(ev.ownerId, { type: 'text', text: decision.text, requestId: reqId },traceId,ev.id);
        return { outcome: 'routed', decision: 'reply', requestId: reqId };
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
          task=this.store.createTask(ev.ownerId,decision.title,decision.kind,ev.kind,reqId);
          if(traceId)this.trace.link(`task:${task.id}`,traceId);
          this.store.updateTask(task.id,{checkpoint:{
            args:decision.args,traceId,...(reqId?{requestId:reqId}:{}),...(followUp?{followUpOf:followUp.from}:{}),
            ...(decision.mobileFallback?{mobileFallback:decision.mobileFallback}:{}),
            ...(decision.degradation?{degradation:decision.degradation}:{}),
          }});
          this.store.enqueueForTask(task.id,ev.id);
          this.store.setEventStatus(ev.id,'delivered',task.id);
          this.store.db.exec('COMMIT');
        }catch(e){this.store.db.exec('ROLLBACK');throw e;}
        // 访客任务不能订阅 owner 的 harness 话题，否则会截走本该给 owner 的事件。
        if (!this.access.guestOfSource(ev.source)) for (const topic of decision.subscribe ?? []) this.store.subscribe(ev.ownerId, topic, task.id);
        // harness 事件触发的登记回执只进控制台/网页，不打扰外部渠道（微信）
        const mobileWait=this.mobileWaitReason(task);
        if (mobileWait) this.markMobileQueued(task,mobileWait);
        const ack=mobileWait?this.mobileQueueAck(task):decision.ack;
        if (ack) await this.send(ev.ownerId, { type: 'text', text: ack, taskId: task.id, requestId: reqId, data: ev.kind === 'dm' ? undefined : { quiet: true } },traceId,ev.id);
        this.deliver(task, ev);
        return { outcome: 'routed', decision: 'new_task', taskId: task.id, requestId: reqId };
      }
      case 'append': {
        const task = this.store.getTask(decision.taskId);
        if (!task) throw new Error(`Router 指向不存在的任务 ${decision.taskId}`);
        // 访客的指示只能追加到他自己这段对话里的任务，Router 给出别的任务 ID 也不执行。
        if (this.access.guestOfSource(ev.source) && !this.tasksForEvent(ev).some(t => t.id === task.id)) throw new Error('Router 指向了不属于这段对话的任务');
        const plan=task.checkpoint as any;
        if (task.kind==='mobile_task' && (plan?.args?.writeAction || decision.args?.writeAction ||
            plan?.args?.takeTicket || decision.args?.takeTicket || plan?.previewResult || plan?.queuePreview) ||
            task.kind==='orchestrate' && (plan?.previewResult || plan?.subCheckpoint?.args?.writeAction)) {
          this.store.setEventStatus(ev.id,'replied');
          await this.send(ev.ownerId,{type:'text',text:'这次操作的目标已锁定，补充内容没有生效。请先核对原任务，再单独发起新的要求。',requestId:reqId},traceId,ev.id);
          return {outcome:'routed',decision:'reply',requestId:reqId};
        }
        const taskTrace=this.trace.lookup(`task:${task.id}`);
        if(traceId && taskTrace) this.trace.merge(traceId,taskTrace);
        else if (reqId && taskTrace) this.trace.link(`request:${reqId}`, taskTrace);
        if(task.kind==='mobile_task' && decision.args) {
          const cp=(task.checkpoint ?? {}) as any;
          const nextArgs={...cp.args,...decision.args};
          if ('expectedPackage' in decision.args || 'appName' in decision.args || 'currentApp' in decision.args) {
            for (const key of ['expectedPackage', 'appName', 'currentApp']) {
              if (decision.args[key] === undefined) delete nextArgs[key];
            }
          }
          if (decision.args.scenario && decision.args.scenario !== cp.args?.scenario) {
            for (const key of ['bookingTarget', 'queueTarget', 'nearbyQuery', 'registrationTarget', 'orderTarget']) {
              if (decision.args[key] === undefined) delete nextArgs[key];
            }
          }
          const updated={...cp,args:nextArgs};
          this.store.updateTask(task.id,{checkpoint:updated});
          if (task.waitingFor==='screen_unlock' && updated.args.scenario!=='nearby_restaurants') {
            if (taskTrace) this.trace.finishWait(taskTrace,'cancelled','scenario_changed');
            await this.applyOutcome(task,changedScenarioWait(updated));
          }
        }
        if (decision.ack) await this.send(ev.ownerId, { type: 'text', text: decision.ack, taskId: task.id, requestId: reqId, data: ev.kind === 'dm' ? undefined : { quiet: true } },traceId,ev.id);
        this.deliver(this.store.getTask(task.id)!, ev);
        return { outcome: 'routed', decision: 'append', taskId: task.id, requestId: reqId };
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

  private currentPhoneAction(
    task: Pick<Task, 'id' | 'kind'>,
    subCp?: Record<string, any>,
  ): { id: string; state: string; result?: string; idemKey: string } | undefined {
    const actionId = typeof subCp?.actionId === 'string' && subCp.actionId ? subCp.actionId : undefined;
    const approvalId = typeof subCp?.approvalId === 'string' && subCp.approvalId ? subCp.approvalId : undefined;
    // 多步 orchestrate 在当前步骤尚无 actionId/approvalId 时绝不回退查整任务 actions，防止误选中前置已完成步骤的 call-1
    if (task.kind === 'orchestrate' && !actionId && !approvalId) return undefined;
    return this.store.latestPhoneAction(task.id, { actionId, approvalId });
  }

  private async reconcileCancelledPhoneCall(taskId: string, outcome?: WorkerOutcome): Promise<void> {
    const latest = this.store.getTask(taskId);
    if (!latest || latest.state !== 'cancelled') return;
    const isPhone = latest.kind === 'phone_call'
      || (latest.kind === 'orchestrate' && (latest.checkpoint as any)?.activeTool === 'phone_call');
    if (!isPhone) return;

    const outcomeCp = outcome && 'checkpoint' in outcome ? (outcome as { checkpoint?: any }).checkpoint : undefined;
    const subOutcomeCp = latest.kind === 'orchestrate' ? outcomeCp?.subCheckpoint : outcomeCp;
    const existingCp = latest.checkpoint as Record<string, any> | undefined;
    const existingSubCp = latest.kind === 'orchestrate'
      ? (existingCp?.subCheckpoint as Record<string, any> | undefined)
      : existingCp;

    const stepCp = (subOutcomeCp && typeof subOutcomeCp === 'object' ? subOutcomeCp : existingSubCp) as Record<string, any> | undefined;
    const phoneAction = this.currentPhoneAction(latest, stepCp);
    const committedStepCallId = phoneAction?.state === 'committed' ? normalizeCallId(phoneAction.result) : undefined;
    const existingCallId = normalizeCallId(existingSubCp?.callId);
    const lateCallId = normalizeCallId(subOutcomeCp?.callId)
      ?? existingCallId
      ?? committedStepCallId;

    // 拨号已发出但在途取消期间回执断连或无有效 callId（state=unknown）：绝不静默收敛或标 stopped，必须明示提醒核对手机
    if (!lateCallId) {
      const dialUnknown = (outcome?.status === 'failed' && outcome.outcome === 'unknown')
        || phoneAction?.state === 'unknown';
      if (!dialUnknown) return;
      const actionKey = phoneAction?.id ?? 'unknown_dial';
      if (existingSubCp?.phoneUnknownNotified === actionKey) return;
      const warnNote = '拨号请求已发出但未获得有效通话编号，无法自动挂断，请立即核对手机通话记录并手动挂断，系统不会盲挂或重拨。';
      const priorWriteWarn = this.store.hasIssuedMobileWrite(taskId)
        ? '已停止后续步骤，此前操作可能已处理，请在手机核对。'
        : undefined;
      const combinedNote = priorWriteWarn ? `${warnNote}\n另：${priorWriteWarn}` : warnNote;
      const nextUnknownCheckpoint = latest.kind === 'orchestrate'
        ? {
            ...(existingCp ?? {}),
            activeTool: 'phone_call',
            subCheckpoint: { ...(existingSubCp ?? {}), phoneUnknownNotified: actionKey },
          }
        : { ...(existingCp ?? {}), phoneUnknownNotified: actionKey };
      this.store.updateTask(taskId, {
        outcome: 'unknown',
        wakeAt: undefined,
        result: combinedNote,
        checkpoint: nextUnknownCheckpoint,
      }, true);
      await this.send(latest.ownerId, {
        type: 'text',
        text: `「${latest.title}」${combinedNote}`,
        taskId: latest.id,
      });
      return;
    }

    // 仅当同一 callId 已经确认 stopped 或已由 command(cancel) 进入 stop_pending 时跳过，绝不拿历史步骤的 call-1 跳过新 call-2
    if (latest.outcome === 'stopped' && existingCallId === lateCallId) return;
    if (latest.outcome === 'stop_pending' && existingCallId === lateCallId) return;

    const nextCheckpoint = latest.kind === 'orchestrate'
      ? {
          ...(existingCp ?? {}),
          activeTool: 'phone_call',
          subCheckpoint: {
            ...(existingSubCp ?? {}),
            ...(subOutcomeCp && typeof subOutcomeCp === 'object' ? subOutcomeCp : {}),
            callId: lateCallId,
            cancelHangup: undefined,
          },
        }
      : {
          ...(existingCp ?? {}),
          ...(subOutcomeCp && typeof subOutcomeCp === 'object' ? subOutcomeCp : {}),
          callId: lateCallId,
          cancelHangup: undefined,
        };
    const updated = this.store.updateTask(taskId, { checkpoint: nextCheckpoint }, true);

    let receipt: StopReceipt | undefined;
    if (subOutcomeCp?.cancelHangup && typeof subOutcomeCp.cancelHangup.confirmed === 'boolean') {
      receipt = {
        confirmed: subOutcomeCp.cancelHangup.confirmed,
        note: String(subOutcomeCp.cancelHangup.note ?? ''),
      };
    } else {
      const workerReceipt = await Promise.resolve()
        .then(() => this.ctx.workers.get(this.config.worker.runtime)?.cancel?.(updated))
        .catch(() => undefined);
      receipt = typeof workerReceipt === 'object' && workerReceipt
        ? workerReceipt
        : { confirmed: false, note: typeof workerReceipt === 'string' && workerReceipt ? workerReceipt : `尚未确认通话已挂断（${lateCallId}），请立刻核对手机通话状态。` };
    }

    const before = this.store.getTask(taskId);
    const alreadyStoppedSameCall = before?.state === 'cancelled'
      && before.outcome === 'stopped'
      && existingCallId === lateCallId;
    const priorWriteWarn = this.store.hasIssuedMobileWrite(taskId)
      ? '已停止后续步骤，此前操作可能已处理，请在手机核对。'
      : undefined;
    const mergedReceipt: StopReceipt = priorWriteWarn && !receipt.note.includes(priorWriteWarn)
      ? { ...receipt, note: `${receipt.note}\n另：${priorWriteWarn}` }
      : receipt;
    const stop = this.saveStop(updated, mergedReceipt, existingCallId !== lateCallId);
    if (!alreadyStoppedSameCall && stop.state === 'stop_pending') {
      await this.send(updated.ownerId, {
        type: 'text',
        text: `「${updated.title}」取消期间已发出拨号（${lateCallId}），${mergedReceipt.note}`,
        taskId: updated.id,
      });
    }
  }

  // ---------------- 用户操作 ----------------
  private saveStop(task: Task, receipt: StopReceipt, allowOverrideStopped = false) {
    const latest = this.store.getTask(task.id);
    if (!allowOverrideStopped && latest?.state === 'cancelled' && latest.outcome === 'stopped') {
      return {state:'stopped' as const, result:latest.result};
    }
    const outcome = receipt.confirmed ? 'stopped' : 'stop_pending';
    const next = this.store.updateTask(task.id, {
      outcome, result:receipt.note,
      wakeAt:receipt.confirmed ? undefined : new Date(this.now().getTime()+30_000).toISOString(),
      ...(receipt.runId ? {checkpoint:{...((latest ?? task).checkpoint as object),stopRunId:receipt.runId}} : {}),
    }, receipt.confirmed);
    return {state:outcome, result:next.result};
  }

  /** The local task is terminal. Only a read-only remote status check is allowed now. */
  async checkStop(ownerId: string, taskId: string) {
    const task = this.store.getTask(taskId);
    if (!task || task.ownerId !== ownerId || task.state !== 'cancelled' ||
      (task.outcome !== 'stop_pending' && task.outcome !== 'stopped')) {
      return {outcome:'error' as const,error:'没有可查询的停止请求。'};
    }
    if (task.outcome === 'stopped' || this.checkingStops.has(taskId)) return {state:task.outcome,result:task.result};
    this.checkingStops.add(taskId);
    try {
      const worker = this.ctx.workers.get(this.config.worker.runtime);
      const receipt = await worker?.checkStop?.(task).catch(()=>undefined);
      const before = this.store.getTask(taskId);
      const alreadyStopped = before?.state === 'cancelled' && before.outcome === 'stopped';
      const status = this.saveStop(task, receipt ?? {confirmed:false,note:'暂时无法确认停止，云端任务可能仍在运行。'});
      if (receipt?.confirmed && !alreadyStopped) {
        await this.send(ownerId,{type:'text',text:receipt.note,taskId,requestId:task.requestId,data:quietFor(task)});
      }
      return status;
    } finally {
      this.checkingStops.delete(taskId);
    }
  }

  async command(ownerId: string, cmd: UserCommand): Promise<IngestResult | { outcome: 'error'; error: string }> {
    try {
      let taskId: string;
      if (cmd.type === 'approval') {
        if (typeof cmd.approve!=='boolean') throw new Error('请明确选择批准或拒绝。');
        const pending = this.store.getApproval(cmd.approvalId);
        const task = pending && this.store.getTask(pending.task_id);
        if (!task || task.ownerId!==ownerId || pending.owner_id!==ownerId || pending.state!=='pending' ||
          pending.expires_at < this.now().toISOString() ||
          !(task.state==='waiting_user' && task.waitingFor==='approval:'+cmd.approvalId || task.state==='queued' && !task.waitingFor)) {
          throw new Error('审批已处理或已失效。');
        }
        if (this.store.getEventByExternalId('control',cmd.cmdId)) return {outcome:'duplicate'};
        const cp = task.checkpoint as (WriteCheckpoint & {subCheckpoint?:WriteCheckpoint}) | undefined;
        const write = task.kind==='orchestrate' ? cp?.subCheckpoint : cp;
        if (cmd.approve && (cp?.previewResult || write?.previewResult || write?.commitApprovalId) &&
            (write?.commitApprovalId!==cmd.approvalId || cp?.previewResult?.targetHash!==write.previewResult?.targetHash ||
             !validWritePreview(write,this.config.mobile,this.trace.lookup('task:'+task.id)))) {
          throw new Error('操作预览已失效，请重新核对。');
        }
        const a = this.store.decideApproval(cmd.approvalId, cmd.approve);
        taskId = a.task_id;
        this.log(`审批 ${cmd.approvalId}：${a.state}`);
        const traceId=this.trace.lookup(`task:${taskId}`);
        if(traceId) this.trace.finishWait(traceId,cmd.approve?'success':'cancelled',cmd.approve?'approved':'rejected');
      } else if (cmd.type === 'cancel') {
        const t = this.store.getTask(cmd.taskId);
        if (!t||t.ownerId!==ownerId) throw new Error(`任务不存在：${cmd.taskId}`);
        const retryPhoneStop = t.state==='cancelled' && t.outcome==='stop_pending'
          && (t.kind==='phone_call' || (t.kind==='orchestrate' && (t.checkpoint as any)?.activeTool==='phone_call'));
        if (['done','failed','cancelled'].includes(t.state) && !retryPhoneStop) throw new Error('任务已结束。');
        if (retryPhoneStop) {
          const existingRetry = this.inFlightStopRetries.get(t.id);
          if (existingRetry) return existingRetry;
          const runRetry = (async (): Promise<IngestResult | { outcome: 'error'; error: string }> => {
            this.checkingStops.add(t.id);
            try {
              const receipt:StopReceipt|string|undefined = await Promise.resolve()
                .then(() => this.ctx.workers.get(this.config.worker.runtime)?.cancel?.(t)).catch(()=>undefined);
              const resolved:StopReceipt = typeof receipt==='object' && receipt
                ? receipt
                : {confirmed:false, note:typeof receipt==='string' && receipt ? receipt : '暂时无法确认手机端挂断，请核对手机通话状态。'};
              const before = this.store.getTask(t.id);
              const alreadyStopped = before?.state === 'cancelled' && before.outcome === 'stopped';
              const stop = this.saveStop(t, resolved);
              if (!alreadyStopped) {
                const prefix = stop.state==='stop_pending' ? '已再次请求停止' : '已取消任务';
                await this.send(ownerId,{type:'text',text:`${prefix}「${t.title}」\n${resolved.note}`,taskId:t.id});
              }
            } finally {
              this.checkingStops.delete(t.id);
            }
            return { outcome: 'routed', decision: 'cancel', taskId: t.id };
          })();
          this.inFlightStopRetries.set(t.id, runRetry);
          void runRetry.finally(() => {
            if (this.inFlightStopRetries.get(t.id) === runRetry) this.inFlightStopRetries.delete(t.id);
          });
          return runRetry;
        }
        this.clearQueueDeadline(t.id);
        const traceId=this.trace.lookup(`task:${t.id}`);
        if(traceId) {
          this.trace.finishWait(traceId,'cancelled','user_cancelled');
          const queueStep=this.trace.openStep(traceId,'device_queue');
          if (queueStep) this.trace.end(queueStep,'cancelled','user_cancelled');
        }
        const cloud = t.kind==='computer_task' || (t.kind==='orchestrate' && (t.checkpoint as any)?.activeTool==='computer_task');
        const current = t.kind==='orchestrate' ? (t.checkpoint as any)?.subCheckpoint : t.checkpoint;
        const unsubmitted = cloud && (t.state==='queued' || t.waitingFor?.startsWith('approval:')) &&
          !current?.runId && !this.store.db.prepare("SELECT 1 FROM actions WHERE task_id=? AND kind='computer_run'").get(t.id);
        // Snapshot before aborting. An in-flight write may already have reached the app.
        const verifyPhone = !cloud && this.store.hasIssuedMobileWrite(t.id)
          ? '已停止后续步骤，此前操作可能已处理，请在手机核对。' : undefined;
        const isPhone = t.kind==='phone_call' || (t.kind==='orchestrate' && (t.checkpoint as any)?.activeTool==='phone_call');
        const currentPhoneAct = isPhone && !normalizeCallId(current?.callId)
          ? this.currentPhoneAction(t, current as Record<string, any> | undefined)
          : undefined;
        const committedCallId = currentPhoneAct?.state === 'committed' ? normalizeCallId(currentPhoneAct.result) : undefined;
        const cancelCheckpoint = committedCallId
          ? (t.kind==='orchestrate'
              ? { ...((t.checkpoint as object) ?? {}), activeTool: 'phone_call', subCheckpoint: { ...((current as object) ?? {}), callId: committedCallId } }
              : { ...((t.checkpoint as object) ?? {}), callId: committedCallId })
          : undefined;
        this.store.updateTask(t.id,{
          state:'cancelled', waitingFor:undefined,wakeAt:undefined,
          ...(cancelCheckpoint ? { checkpoint: cancelCheckpoint } : {}),
          ...(cloud ? {outcome:'stop_pending',result:'本地已停止，尚未确认云端任务是否停下。'} : {}),
          ...(verifyPhone ? {outcome:'unknown',result:verifyPhone} : {}),
        },true);
        const cancelTask = cancelCheckpoint ? this.store.getTask(t.id)! : t;
        this.store.unsubscribeTask(t.id);
        this.taskCancellations.get(t.id)?.abort();
        if (cloud || isPhone) this.checkingStops.add(t.id);
        try {
          if (t.kind === 'mobile_task' || t.kind === 'orchestrate'){
            await this.profiles.taskCancelled(t.id);
          }
          const receipt:StopReceipt|string|undefined = unsubmitted
            ? {confirmed:true,note:'云电脑上还没有开始执行，已确保不会再执行。'}
            : await Promise.resolve().then(() => this.ctx.workers.get(this.config.worker.runtime)?.cancel?.(cancelTask)).catch(()=>undefined);
          const rawNote = typeof receipt==='string' ? receipt : receipt?.note;
          const mergedReceipt = receipt && typeof receipt==='object'
            ? (verifyPhone && rawNote && !rawNote.includes(verifyPhone)
                ? { ...receipt, note: `${rawNote}\n另：${verifyPhone}` }
                : receipt)
            : undefined;
          const stop = cloud
            ? this.saveStop(t, mergedReceipt ?? {confirmed:false, note:rawNote || '暂时无法确认停止，云端任务可能仍在运行。'})
            : (mergedReceipt ? this.saveStop(t, mergedReceipt) : undefined);
          const prefix = stop?.state==='stop_pending' ? '已请求停止' : '已取消任务';
          const hint = typeof receipt==='object' && this.messageOrigin(t.id)?.source==='cli' ? receipt.cliHint : undefined;
          const note = mergedReceipt?.note ?? rawNote;
          const message = hint ? (rawNote ?? '')+hint : note ?? stop?.result;
          const text = verifyPhone
            ? (message && message !== verifyPhone
                ? `${prefix}「${t.title}」\n${message.includes(verifyPhone) ? message : `${message}\n另：${verifyPhone}`}`
                : `「${t.title}」${verifyPhone}`)
            : `${prefix}「${t.title}」${message ? '\n'+message : ''}`;
          await this.send(ownerId,{type:'text',text,taskId:t.id});
        } finally {
          this.checkingStops.delete(t.id);
        }
        if (usesMobileNow(t)) this.dispatchQueued(ownerId);
        return { outcome: 'routed', decision: 'cancel', taskId: t.id };
      } else {
        if (this.store.getEventByExternalId('control',cmd.cmdId)) return {outcome:'duplicate'};
        if (looksLikePrivateIdentity(cmd.text)) return { outcome: 'error', error: privateInputNotice };
        taskId = cmd.taskId;
        const task=this.store.getTask(taskId),cp=task?.checkpoint as any;
        if (!task || task.ownerId!==ownerId || task.state!=='waiting_user') throw new Error('没有可回复的任务。');
        if (task.waitingFor==='screen_unlock') {
          return {outcome:'error',error:'任务正在等待手机解锁，检测到后会自动继续。'};
        }
        if (task.waitingFor!=='question') throw new Error('此任务不接受普通回复。');
        if(cp?.waitReason==='queue_budget'){
          if(!this.timedLookup(task) || !/^(重新排队|继续排队|继续)[。！!]*$/u.test(cmd.text.trim())) {
            return {outcome:'error',error:'请明确选择重新排队或取消。'};
          }
          this.store.updateTask(task.id,{checkpoint:{...cp,waitReason:undefined,waitPrompt:undefined}});
        }
        if (cp?.waitReason === 'call_user') {
          const answer = cmd.text.trim();
          if (task.kind !== 'mobile_task' || cp.args?.scenario !== 'generic_mobile' || cp.args.writeAction ||
              !answer || answer.length > 160 || verificationDone.test(answer) || /^(继续|继续吧|好|确定)[。！!]*$/u.test(answer)) {
            return {outcome:'error', error:'请补充具体查询条件，或回复“仅看已有结果”。'};
          }
          if (/^(取消|算了|不用了|不查了|停止)[。！!]*$/u.test(answer)) {
            return this.command(ownerId, {type:'cancel', taskId, cmdId:cmd.cmdId});
          }
          if (/^(?:仅看|先看|只看)(?:已有|当前|部分)(?:结果|列表)[。！!]*$/u.test(answer)) {
            const ev = this.store.insertEvent({source:'control', externalId:cmd.cmdId, ownerId,
              kind:'system', senderId:ownerId, text:answer, payload:cmd});
            if (!ev) return {outcome:'duplicate'};
            this.store.setEventStatus(ev.id,'delivered',taskId);
            const traceId=this.trace.lookup('task:'+taskId);
            if (traceId) this.trace.finishWait(traceId,'success','user_answered');
            await this.applyOutcome(task, {status:'done', summary:'已按要求结束查询。'+
              (cp.partialResult ? '仅返回部分结果，未核齐全部条件。'+cp.partialResult : '暂时没有可核实的结果。')});
            this.dispatchQueued(ownerId);
            return {outcome:'routed',decision:'reply',taskId};
          }
          this.store.updateTask(taskId,{checkpoint:{...resumedCheckpoint(cp), lookupAnswer:answer, holdMobileQueue:false}});
        }
        if (cp?.waitReason === 'registration_choice') {
          const name = cmd.text.trim().replace(/^(?:我选|我要|选择|选|要)/u, '').trim();
          if (!cp.registrationChoices?.includes(name)) return { outcome: 'error', error: '请选择报名页上列出的票种。' };
          this.store.updateTask(taskId, { checkpoint: { ...cp, selectedTicket: name, waitReason: undefined } });
        }
        if(usesMobileNow(task) && (cp?.humanVerification || cp?.waitReason==='human_verification' || cp?.waitReason==='manual_takeover')) {
          const answer = answerPausedQuestion(cmd.text, cp);
          if (answer) {
            await this.send(ownerId, { type: 'text', text: answer, taskId: task.id, requestId: task.requestId });
            return { outcome: 'routed', decision: 'reply', taskId: task.id };
          }
          const text=cmd.text.trim();
          if (/^(?:取消|算了|不用了|不查了|不做了|放弃|停止|关闭)[。！!\s]*$/u.test(text)) {
            return this.command(ownerId,{type:'cancel',taskId,cmdId:cmd.cmdId});
          }
          if (!verificationDone.test(text) && !(cp.waitReason==='manual_takeover' && text==='继续')) {
            throw new Error('请先在手机上完成处理，再回复「好了」继续，或取消任务。');
          }
          this.store.updateTask(taskId,{checkpoint:resumedCheckpoint(cp)});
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
      if (cmd.type==='approval' && !cmd.approve) {
        this.store.setEventStatus(ev.id,'delivered',task.id);
        this.store.enqueueForTask(task.id,ev.id);
        this.store.takeInbox(task.id);
        await this.applyOutcome(task,{status:'done',outcome:'rejected',summary:rejectedSummary(task)});
        this.dispatchQueued(ownerId);
        return {outcome:'routed',decision:'approval',taskId};
      }
      this.store.updateTask(task.id, { state: 'queued', waitingFor: undefined });
      this.deliver(this.store.getTask(task.id)!, ev);
      return { outcome: 'routed', decision: cmd.type, taskId };
    } catch (err) {
      return { outcome: 'error', error: (err as Error).message };
    }
  }

  /** 把一个停在「等用户」的任务重新排队去执行（它等的事情已经在别处发生了）。 */
  resumeTask(taskId: string): void {
    const task = this.store.getTask(taskId);
    if (!task || task.state !== 'waiting_user') return;
    this.store.updateTask(taskId, { state: 'queued', waitingFor: undefined });
    this.dispatch(taskId);
  }

  // ---------------- 派发与执行 ----------------
  dispatch(taskId: string): void {
    const task = this.store.getTask(taskId);
    if (!task) return;
    if (!['queued', 'waiting_event', 'running'].includes(task.state)) return;
    const set = this.running;
    if (this.pauseExpiredLookup(task)) return;
    if (set.has(task.id)) return; // 正在运行，新事件已进收件箱，结束后会再派发
    const mobileWait=this.mobileWaitReason(task);
    if (mobileWait) {
      this.markMobileQueued(task,mobileWait);
      return;
    }
    if (set.size >= this.config.worker.maxConcurrent) {
      if (task.state !== 'queued') this.store.updateTask(task.id, { state: 'queued' });
      this.log(`槽位已满，排队：${task.id}`);
      return;
    }
    const deadline=this.queueDeadlines.get(task.id);
    if(deadline && this.timedLookup(task)){
      this.store.updateTask(task.id,{checkpoint:{...task.checkpoint as object,queueUntil:deadline.until}});
    }
    this.clearQueueDeadline(task.id);
    set.add(task.id);
    this.store.updateTask(task.id, usesMobileNow(task) ? {state:'running',waitingFor:undefined,wakeAt:undefined} : {state:'running'}, true);
    const traceId=this.trace.lookup(`task:${task.id}`);
    const queueStep=traceId && this.trace.openStep(traceId,'device_queue');
    if (queueStep) this.trace.end(queueStep,'success','device_ready');
    const p = this.runTask(task.id)
      .catch((err) => {
        if (this.store.getTask(task.id)?.state==='cancelled') return;
        this.log(`${task.requestId ? `[${task.requestId}] ` : ''}Worker 异常：${task.id} ${(err as Error).stack}`);
        this.store.updateTask(task.id, { state: 'failed', result: String(err) });
      })
      .finally(() => {
        set.delete(task.id);
        this.taskLogs.delete(task.id);
        this.inflight.delete(p);
        this.afterRun(task.ownerId, task.id);
      });
    this.inflight.add(p);
  }

  private afterRun(ownerId: string, taskId: string): void {
    // 运行期间又收到事件且任务仍在等事件：再派发一次
    const t = this.store.getTask(taskId);
    if(t?.kind==='mobile_task'&&existsSync(holdPath(this.config.mobile))){
      const recovery=this.profiles.reconcile().then(released=>{if(released)this.dispatchQueued(ownerId);})
        .catch(()=>{}).finally(()=>this.inflight.delete(recovery));
      this.inflight.add(recovery);
    }
    if (t?.state === 'waiting_event') {
      const pending = this.store.db
        .prepare('SELECT COUNT(*) AS n FROM task_inbox WHERE task_id = ? AND consumed = 0')
        .get(taskId) as { n: number };
      if (pending.n > 0) this.dispatch(taskId);
    }
    this.dispatchQueued(ownerId);
  }

  private dispatchQueued(ownerId: string): void {
    // 释放出的槽位给排队最久的可运行任务。
    for (const q of this.store.activeTasks(ownerId)) {
      if (q.state === 'queued') this.dispatch(q.id);
    }
  }

  private async runTask(taskId: string): Promise<void> {
    const task = this.store.getTask(taskId)!;
    // A crash can leave a dispatched effect without its receipt. A new approval or
    // plan could change the idempotency key, so stop before invoking any worker.
    if (this.store.hasUncertainWrite(task.id)) {
      await this.applyOutcome(task,{status:'failed',outcome:'unknown',traceStatus:'incomplete',
        error:'上次操作结果不明，请先核对执行记录。不会自动重试。'});
      return;
    }
    // 邀请码已吊销或过期：还在排队的访客任务不再执行。
    const revoked = this.access.guestOfTask(taskId);
    if (revoked && !revoked.active) {
      this.store.updateTask(task.id, { state: 'cancelled', waitingFor: undefined, wakeAt: undefined, result: '邀请码已失效，任务没有执行。' }, true);
      this.store.unsubscribeTask(task.id);
      this.log(`访客任务未执行（邀请码已失效）：${taskId}`);
      return;
    }
    const runtime = this.ctx.require(this.ctx.workers, this.config.worker.runtime, 'Worker 运行时');
    const inbox = this.store.takeInbox(taskId);
    const requestId = [...inbox].reverse().map((e) => e.requestId).find(isRequestId)
      ?? task.requestId
      ?? (task.checkpoint as { requestId?: string } | undefined)?.requestId;
    const execTask = requestId && requestId !== task.requestId ? { ...task, requestId } : task;
    this.taskLogs.delete(task.id);
    if (['mobile_task','orchestrate','computer_task','phone_call'].includes(task.kind)) this.taskCancellations.set(task.id,new AbortController());
    const tools = this.makeTools(execTask);
    const reqTag = requestId ? `[${requestId}] ` : '';
    this.log(`${reqTag}Worker 开始：${taskId}（收件 ${inbox.length} 条）`);
    const traceId=this.trace.lookup(`task:${task.id}`);
    const span=traceId ? this.trace.start(traceId,'worker','execution',undefined,requestId) : undefined;
    const notice=this.timedLookup(execTask)?setTimeout(()=>{
      if(this.store.getTask(taskId)?.state!=='running') return;
      const partial=this.liveLookupProgress(taskId);
      const wechat = wechatReadStage(this.taskProgressLogs(taskId));
      const text=(wechat ? '微信任务' : '「'+task.title+'」')+'已执行 '+LIVE_STATUS_SECONDS+' 秒。'+
        (wechat ?? (partial?'已核实部分信息，仍在核对。'+partial.slice(0,240):'还没拿到可核实的结果。'))+
        '本轮最多查询 '+Math.min(LIVE_LOOKUP_SECONDS,this.config.mobile.timeoutSec)+' 秒，可随时取消。';
      const sent=this.send(task.ownerId,{type:'text',taskId,requestId,text,data:{quiet:true}})
        .catch(err=>this.log('进度提醒失败 '+String(err))).finally(()=>this.inflight.delete(sent));
      this.inflight.add(sent);
    },LIVE_STATUS_SECONDS*1000).unref():undefined;
    let outcome: WorkerOutcome;
    try {
      outcome = await runtime.run(execTask, inbox, tools);
      if(span) this.trace.end(span,outcome.status==='failed'?(outcome.traceStatus ?? 'error'):outcome.status==='waiting_user'?'waiting_user':outcome.status==='waiting_device'?'queued':'success',outcome.status);
    } catch(e) {
      if(span) this.trace.end(span,'error','worker_exception');
      if (this.store.getTask(taskId)?.state === 'cancelled') {
        await this.reconcileCancelledPhoneCall(taskId);
        return;
      }
      throw e;
    }
    finally{clearTimeout(notice);this.taskCancellations.delete(task.id);this.taskLogs.delete(task.id);this.lookupReaders.delete(task.id);}
    // A read-only mobile search may receive time/headcount while it is running.
    // Finish the current read safely, then consume the updated request once.
    const current=this.store.getTask(taskId);
    if(task.kind==='mobile_task' && outcome.status==='done' && current?.state!=='cancelled' && JSON.stringify((current?.checkpoint as any)?.args)!==JSON.stringify((task.checkpoint as any)?.args)) {
      this.store.updateTask(task.id,{state:'queued'});
      return;
    }
    // 运行期间被用户取消：丢弃结果（若为拨号在途取消并迟到返回 callId，必须接管挂断并保留重试入口）
    if (this.store.getTask(taskId)?.state === 'cancelled') {
      await this.reconcileCancelledPhoneCall(taskId, outcome);
      return;
    }
    await this.applyOutcome(execTask, outcome);
  }

  /** True while a phone task is running in this service. */
  mobileTaskRunning(): boolean {
    return [...this.running].some(id => usesMobileNow(this.store.getTask(id)));
  }

  async refreshScreenUnlock(probe: UnlockProbe = probeScreenUnlock): Promise<void> {
    const mobile=this.config.mobile;
    if (this.checkingUnlock || !mobile.enabled || !/^https?:\/\//.test(mobile.device)) return;
    const waiting=this.store.activeTasks(this.config.owner.id).filter(t => t.kind==='mobile_task' && t.state==='waiting_user' && t.waitingFor==='screen_unlock'
      && (t.checkpoint as any)?.args?.scenario==='nearby_restaurants' && (t.checkpoint as any)?.screenWaitDevice===mobile.device);
    if (!waiting.length) return;
    const unavailable = () => mobileControlPaused(mobile) || [...this.running].some(id => this.store.getTask(id)?.kind==='mobile_task') || existsSync(holdPath(mobile));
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
    this.log(`${task.requestId ? `[${task.requestId}] ` : ''}Worker 结束：${task.id} -> ${o.status}`);
    switch (o.status) {
      case 'waiting_device': {
        // A multi-step task entered a phone step while another task held the device.
        // The queue owns its wake-up. No device attempt took place and no backoff is needed.
        if (this.store.getTask(task.id)?.state==='queued') break;
        // The runner confirmed it never acquired the lock, so it is safe to retry.
        const checkpoint=(o.checkpoint??{}) as Record<string,unknown>;
        const latest=this.store.getTask(task.id)?.checkpoint as {args?:unknown}|undefined;
        this.store.updateTask(task.id,{
          state:'queued',waitingFor:'mobile_busy',
          checkpoint:{...checkpoint,args:latest?.args??checkpoint.args,mobileBusyNotified:true},
          wakeAt:new Date(this.now().getTime()+10_000).toISOString(),
        });
        this.markMobileQueued({ ...this.store.getTask(task.id)!, requestId: task.requestId }, 'mobile_busy');
        if (!checkpoint.mobileBusyNotified) await this.send(task.ownerId,{type:'text',text:this.mobileQueueAck(task),taskId:task.id,requestId:task.requestId,data:quietFor(task)});
        break;
      }
      case 'done': {
        if (o.nearbyCard && await this.finishNearbyTask(task, o.summary, o.nearbyCard)) break;
        const currentCp = (this.store.getTask(task.id)?.checkpoint ?? task.checkpoint) as Record<string, unknown> | undefined;
        const degradation = isTaskDegradation(currentCp?.degradation) ? currentCp.degradation : undefined;
        const summary = degradation ? formatDegradedResult(o.summary, degradation) : o.summary;
        const terminalCheckpoint = degradation
          ? {
              degradation,
              ...(currentCp?.mobileFallback ? { mobileFallback: currentCp.mobileFallback } : {}),
              ...(currentCp?.followUpOf ? { followUpOf: currentCp.followUpOf } : {}),
              ...(currentCp?.args ? { args: currentCp.args } : {}),
            }
          : undefined;
        this.store.updateTask(task.id, { state: 'done', outcome:o.outcome, result: summary, checkpoint: terminalCheckpoint, waitingFor:undefined, wakeAt:undefined }, true);
        this.store.unsubscribeTask(task.id);
        await this.send(task.ownerId, { type: 'text', text: summary, taskId: task.id, requestId: task.requestId, data: quietFor(task) });
        break;
      }
      case 'failed': {
        const currentCp = (this.store.getTask(task.id)?.checkpoint ?? task.checkpoint) as Record<string, unknown> | undefined;
        const degradation = isTaskDegradation(currentCp?.degradation) ? currentCp.degradation : undefined;
        const errorText = degradation ? formatDegradedFailure(o.error, degradation) : o.error;
        this.store.updateTask(task.id, { state: 'failed', outcome:o.outcome, result: errorText }, true);
        const outboundText = o.traceStatus==='incomplete' || degradation ? errorText : `任务「${task.title}」失败：${errorText}`;
        await this.send(task.ownerId, { type: 'text', text: outboundText, taskId: task.id, requestId: task.requestId, data: quietFor(task) });
        break;
      }
      case 'waiting_event':
        this.store.updateTask(task.id, { state: 'waiting_event', checkpoint: o.checkpoint, waitingFor: 'event', wakeAt: o.wakeAt }, true);
        break;
      case 'waiting_user': {
        const current=this.store.getTask(task.id)?.checkpoint as any;
        // A user answer starts a fresh queue window. Device-busy retries above
        // carry the old deadline across attempts until the lock is acquired.
        if ((o.checkpoint as {queueUntil?:number})?.queueUntil) {
          o={...o,checkpoint:{...o.checkpoint as object,queueUntil:undefined}};
        }
        const wait=o.checkpoint as Record<string, unknown> | undefined;
        if (task.kind==='mobile_task' && wait?.waitReason==='screen_unlock' && (wait.args as any)?.scenario==='nearby_restaurants') {
          const args=current?.args ?? wait.args;
          if (args?.scenario==='nearby_restaurants') {
            this.store.updateTask(task.id, {state:'waiting_user', waitingFor:'screen_unlock', checkpoint:{...wait, args, unlockNoticeSent:true}}, true);
            const traceId=this.trace.lookup(`task:${task.id}`);
            if (traceId) this.trace.start(traceId, 'screen_unlock_wait', 'user_wait', undefined, task.requestId);
            if (wait.unlockNoticeSent!==true) await this.send(task.ownerId, {
              type:'text', text:o.prompt, taskId:task.id, requestId:task.requestId, data:{...quietFor(task), screenUnlockNotice:true},
            });
            break;
          }
          o=changedScenarioWait({...wait,args});
        }
        const waitReason=(o.checkpoint as {waitReason?:string}|undefined)?.waitReason;
        const privateWait=task.kind==='mobile_task'&&(waitReason==='private_input'||waitReason==='private_review');
        const waitingFor = o.reason === 'approval' ? `approval:${o.approvalId}` : privateWait ? waitReason : o.reason;
        let checkpoint=task.kind==='mobile_task' && (o.checkpoint as any)?.humanVerification
          ? {...(o.checkpoint as any),args:current?.args ?? (o.checkpoint as any).args} : o.checkpoint;
        if (usesMobileNow({...task,checkpoint}) && o.reason==='question' &&
          ['human_verification','manual_takeover','registration_choice','registration_form'].includes((checkpoint as any)?.waitReason)) {
          checkpoint={...(checkpoint as Record<string,unknown>),holdMobileQueue:true};
        }
        if(privateWait)checkpoint={...(checkpoint as Record<string,unknown>),holdMobileQueue:false};
        this.store.updateTask(task.id, { state: 'waiting_user', checkpoint, waitingFor }, true);
        if((checkpoint as any)?.waitReason==='registration_form' && (checkpoint as any)?.selectedTicket==='探索票' && !this.access.guestOfTask(task.id)){
          try {
            await this.profiles.arm(this.profiles.scopeForOwner(), task.id);
            break;
          } catch {
            // Fall back to the existing handoff if the dedicated form is unavailable.
          }
        }
        const traceId=this.trace.lookup(`task:${task.id}`);
        if(traceId) this.trace.start(traceId,o.reason==='approval'?'approval_wait':'answer_wait','user_wait',undefined,task.requestId);
        const type = o.reason === 'approval' ? 'approval_card' : 'question';
        const previewMeta = (checkpoint as any)?.previewResult as { runDirName?: string; screenshotFile?: string } | undefined;
        const previewImage = o.reason === 'approval' && previewMeta?.runDirName && previewMeta?.screenshotFile &&
          !this.access.guestOfTask(task.id) && availableFrame(this.config.mobile,previewMeta.runDirName,previewMeta.screenshotFile,traceId)
          ? `/api/lab/evidence/${previewMeta.runDirName}/${previewMeta.screenshotFile}`
          : undefined;
        const msgData = task.kind==='mobile_task' && o.reason==='question' && ((o.checkpoint as any)?.humanVerification || (o.checkpoint as any)?.waitReason === 'registration_choice')
          ? {naturalReply:true}
          : previewImage ? { previewImage } : undefined;
        await this.send(task.ownerId, { type, text: o.prompt, taskId: task.id, approvalId: o.approvalId, requestId: task.requestId, data: msgData });
        break;
      }
    }
  }

  private makeTools(task: Task): WorkerTools {
    const ttl = this.config.approvalTtlMinutes * 60_000;
    const holder = `agent:${task.id}`;
    const publicTraceId = (task.kind === 'public_lookup' || task.kind === 'orchestrate') ? this.trace.lookup('task:' + task.id) : undefined;
    // 访客任务：不带 owner 的私人档案；没有上下文权限时读不到 harness 会话；手机任务之外的动作不自动放行。
    const guest = this.access.guestOfTask(task.id);
    const useContext = !guest || guest.perms.context;
    const requestId = task.requestId ?? (task.checkpoint as { requestId?: string } | undefined)?.requestId;
    return {
      publicLookupTrace: publicTraceId ? this.trace.publicLookup(publicTraceId, requestId) : undefined,
      observeLiveLookup:task.kind==='mobile_task' && task.ownerId===this.config.owner.id && !guest
        ? read=>{ this.lookupReaders.set(task.id,read); } : undefined,
      mobilePrivateContext:(task.kind==='mobile_task'||task.kind==='orchestrate')&&task.ownerId===this.config.owner.id&&!guest?{owner:this.profiles.scopeForOwner(),taskId:task.id}:undefined,
      recordQueue:task.kind==='mobile_task'&&task.ownerId===this.config.owner.id&&!guest
        ? queue=>recordQueue(this.store.db,task.ownerId,task.id,this.now(),queue) : undefined,
      checkpointStep:task.kind==='orchestrate' ? checkpoint=>{
        if (this.store.getTask(task.id)?.state!=='running') throw new Error('编排已结束');
        const current=this.store.updateTask(task.id,{checkpoint});
        const reason=this.mobileWaitReason(current);
        if (!reason) return true;
        this.markMobileQueued(current,reason);
        return false;
      } : undefined,
      mobileSignal:this.taskCancellations.get(task.id)?.signal,
      context: {
        search: (q, opts) => useContext ? this.context.search(q, opts) : [],
        recall: (q, opts) => useContext ? this.context.recall(q, opts) : [],
        bundle: (h, sid, tail) => useContext ? this.context.bundle(h, sid, tail) : undefined,
        render: renderBundle,
        recentSessions: (opts) => useContext ? this.context.recentSessions(opts) : [],
      },
      runHarness: async (name, req) => {
        const runner = this.ctx.runners.get(name);
        if (!runner) return { ok: false, output: '', error: `harness 执行器「${name}」未注册或未安装` };
        // 同一工作目录同时只允许一个执行者
        const resource = `workspace:${req.cwd}`;
        let token = this.store.acquireLease(resource, holder);
        if (!token) {
          const existing = this.store.getLease(resource);
          if (existing?.holder.startsWith('agent:') && !this.running.has(existing.holder.slice('agent:'.length))) {
            await this.reapOrphanAgentLeases(resource);
            token = this.store.acquireLease(resource, holder);
          }
        }
        if (!token) return { ok: false, output: '', error: `工作目录正被其他任务使用：${req.cwd}` };
        const leaseToken = token;
        try {
          this.log(`[${task.id}] 运行 ${name}（${req.cwd}）`);
          return await runner.run({
            ...req,
            onSpawn: (proc) => {
              this.store.setLeaseRunner(resource, leaseToken, proc);
            },
          });
        } finally {
          this.store.releaseLease(resource, leaseToken);
        }
      },
      availableRunners: () => this.runnerOrder(),
      markRunnerUnavailable: (name, reason) => {
        this.unavailableRunners.set(name, reason);
        this.log(`[${task.id}] 执行器 ${name} 不可用：${reason}`);
      },
      subscribe: (topicKey) => { if (!guest) this.store.subscribe(task.ownerId, topicKey, task.id); },
      guestTask: !!guest,
      guestApps: guest ? guest.perms.apps : undefined,
      notify: (text) => this.send(task.ownerId, { type: 'text', text, taskId: task.id, requestId, data: quietFor(task) }),
      requestApproval: (summary, content) => this.store.createApproval(task.id, task.ownerId, summary, content, ttl),
      isApproved: (id, content) => this.store.isApprovalValid(id, content),
      autoApprove: (kind, content) => {
        if (guest && kind !== 'mobile_task') return false;
        // 主人非支付写入（加购/结算预览/免付费预订）：明确请求即授权（对齐取号），预览核实后告知即执行。
        // 白名单 VALID_WRITE_ACTIONS 全为非支付动作；支付/密码/定金由 policy.py 手势层永远硬挡，绝不自动批。
        // 访客写入始终禁止；approval.writeAuto=false 可恢复写入人工审批。
        if (kind === 'mobile_task' && !guest && (content as { mode?: string; writeAction?: string } | undefined)?.mode === 'commit_action'
            && isValidWriteAction((content as { writeAction?: string } | undefined)?.writeAction)
            && this.config.approval?.writeAuto !== false) {
          const writeTrace=this.trace.lookup(`task:${task.id}`);
          const writeSpan=writeTrace ? this.trace.start(writeTrace,'approval_policy','execution',undefined,requestId) : undefined;
          if(writeSpan) this.trace.end(writeSpan,'success','write_request_consent');
          return true;
        }
        if (kind === 'mobile_task' && (content as { mode?: string } | undefined)?.mode === 'commit_action') return false;
        // meituan_waima 虽在请求层标 mode='preview'，但执行时会点击加购修改购物车且不走 commitPhase；
        // 绝不能走纯只读 previewAuto 免审批通道：访客与 writeAuto=false 均须拒绝自动放行，主人默认须经人工审批。
        const isWaimaWritePreview = kind === 'mobile_task' && (
          (content as { scenario?: string } | undefined)?.scenario === 'meituan_waima'
          || (task.checkpoint as { args?: { scenario?: string } } | undefined)?.args?.scenario === 'meituan_waima'
        );
        if (isWaimaWritePreview && (guest || this.config.approval?.writeAuto === false)) return false;
        // 只读预览：主人发起的纯只读任务请求本身即对只读执行的授权；写入另有 commitPhase 审批闸把守（永不自动批）。
        // 取号（takeTicket）会在主人账号留真实排队记录，属写入副作用，保留预览审批卡作为取号授权，不在此放行。
        // 访客驱动主人设备仍需主人点头，落入下方 approval.auto 逻辑。approval.previewAuto=false 可恢复全审批。
        if (kind === 'mobile_task' && !guest && (content as { mode?: string } | undefined)?.mode === 'preview'
            && !isWaimaWritePreview
            && (task.checkpoint as { args?: { takeTicket?: boolean } } | undefined)?.args?.takeTicket !== true
            && this.config.approval?.previewAuto !== false) {
          const previewTrace=this.trace.lookup(`task:${task.id}`);
          const previewSpan=previewTrace ? this.trace.start(previewTrace,'approval_policy','execution',undefined,requestId) : undefined;
          if(previewSpan) this.trace.end(previewSpan,'success','read_preview_consent');
          return true;
        }
        const traceId=this.trace.lookup(`task:${task.id}`);
        const span=traceId ? this.trace.start(traceId,'approval_policy','execution',undefined,requestId) : undefined;
        const writeQueue=false; // ticket taking no longer needs a separate approval
        const phoneBackend = (content as { backend?: string } | undefined)?.backend
          ?? this.config.phone.backend
          ?? (this.config.phone.deviceType === 'android' && this.config.phone.portalUrl
            ? 'portal-call'
            : this.config.phone.deviceType === 'iphone'
              ? 'ai-caller'
              : undefined);
        const isRealPhoneGateway = phoneBackend === 'ai-caller' || phoneBackend === 'portal-call';
        const allowed=!!this.config.approval?.auto && !writeQueue && !(kind==='phone_call' && (isRealPhoneGateway || ((content as any)?.dialer ?? this.config.phone.dialer ?? 'mock')!=='mock'));
        if(span) this.trace.end(span,allowed?'success':'waiting_user',allowed?'read_or_configured_auto':'explicit_approval_required');
        if (!allowed) return false;
        if (kind === 'phone_call') {
          if (isRealPhoneGateway) return false;
          const dialer = (content as { dialer?: string } | undefined)?.dialer ?? this.config.phone.dialer ?? 'mock';
          if (dialer !== 'mock') return false; // 真拨电话有外部副作用，测试模式也要人点头
        }
        return true;
      },
      actions: {
        prepare: (kind, key, detail) => this.store.prepareAction(task.id, kind, key, detail),
        commit: (id, result) => this.store.setActionState(id, 'committed', result),
        markUnknown: (id) => this.store.setActionState(id, 'unknown'),
        retryUnstarted: (id) => this.store.retryUnstartedAction(id,task.id),
        fail: (id, error) => this.store.setActionState(id, 'failed', error),
      },
      reportHealth: (target, ok, reason) => {
        if (target === 'phone') {
          if (ok) this.health.reportPhoneOk();
          else if (reason) this.health.reportPhoneFailure(reason);
        } else {
          this.health.recordComputer(ok, reason);
        }
      },
      now: () => this.now(),
      log: (msg) => {
        this.log(`[${task.id}] ${msg}`);
        if (this.running.has(task.id)) {
          const list = this.taskLogs.get(task.id) ?? [];
          list.push(msg);
          if (list.length > 20) list.splice(0, list.length - 20);
          this.taskLogs.set(task.id, list);
        }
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
    for (const task of this.store.pendingStops(this.config.owner.id)) {
      if ((task.wakeAt && task.wakeAt>nowIso) || this.checkingStops.has(task.id)) continue;
      const check = this.checkStop(task.ownerId,task.id).then(()=>{}).catch(()=>{}).finally(()=>this.inflight.delete(check));
      this.inflight.add(check);
    }
    for (const t of this.store.activeTasks()) {
      if (t.state === 'waiting_event' && t.wakeAt && t.wakeAt <= nowIso) {
        this.store.updateTask(t.id, { wakeAt: undefined });
        this.dispatch(t.id);
        woken.push(t.id);
      }
    }
    for (const task of this.queuedMobileTasks()) this.dispatch(task.id);
    return woken;
  }

  waitingReminder(task: Task): WaitReminder | undefined {
    if (task.state !== 'waiting_user') return;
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

  private weixinBinding(): string | undefined {
    const channel = this.ctx.sources.get('weixin') as {botId?:string; userId?:string} | undefined;
    return channel?.botId && channel.userId ? this.profiles.scope(channel.botId, channel.userId) : undefined;
  }

  private messageOrigin(taskId: string) {
    return this.store.db.prepare(`SELECT e.source, json_extract(e.body,'$.payload.nearbyScope') AS binding,
      (e.source LIKE 'lab:%' AND json_extract(e.body,'$.payload.liveLookup')=1) AS liveLookup
      FROM task_inbox i JOIN events e ON e.id=i.event_id WHERE i.task_id=? ORDER BY i.event_id LIMIT 1`).get(taskId) as
      {source:string; binding:string|null; liveLookup:number|null} | undefined;
  }

  private async finishNearbyTask(task: Task, summary: string, card: NearbyCard): Promise<boolean> {
    const origin = this.messageOrigin(task.id);
    if (!origin || !(origin.source === 'weixin' || origin.source.startsWith('lab:'))) return false;

    const local = origin.source.startsWith('lab:');
    const data = local ? {localOnly:true, localSession:origin.source.slice(4)}
      : {nearbyScope:origin.binding ?? '', deliveryId:`pa-nearby-${task.id}-result`};
    const result: OutboundMessage = {type:'text', taskId:task.id, requestId:task.requestId, text:summary, nearbyCard:card, data};
    const queued = [result];
    let parent = 0;
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      this.store.updateTask(task.id, {state:'done', result:summary, checkpoint:undefined}, true);
      this.store.unsubscribeTask(task.id);
      parent = this.recordMessage(task.ownerId, result);
      if (!local) {
        const index = Math.min(2, card.candidates.length);
        const hint: OutboundMessage = {type:'text', taskId:task.id, requestId:task.requestId,
          text:`想看哪家的排队情况？可以回复「查第 ${index} 家排队」。`,
          data:{nearbyScope:origin.binding ?? '', nearbyResultId:parent, deliveryId:`pa-nearby-${task.id}-hint`}};
        this.recordMessage(task.ownerId, hint);
        queued.push(hint);
      }
      this.store.db.exec('COMMIT');
    } catch (error) {
      this.store.db.exec('ROLLBACK');
      throw error;
    }
    for (const message of queued) this.publishMessage(task.ownerId, message);
    if (local) {
      this.deliverLocalMessage(parent, result);
      return true;
    }
    await this.flushMessages();
    return true;
  }

  private deliverLocalMessage(messageId: number, msg: OutboundMessage): void {
    const traceId = this.trace.lookup(`message:${messageId}`);
    const span = traceId ? this.trace.start(traceId, 'result_send', 'execution', undefined, msg.requestId) : undefined;
    if (span) this.trace.end(span, 'success', 'channel_accepted');
    if (msg.nearbyCard) this.store.acceptNearbyCard(messageId);
    else {
      this.store.markMessage(messageId, true);
      if (msg.waitReminder && msg.taskId) {
        const deliveredAt = this.now();
        for (const fn of this.waitReminderListeners) {
          try { fn(msg.taskId, deliveredAt); } catch { /* 节流订阅出错不影响投递 */ }
        }
      }
    }
  }

  // ---------------- 消息发送（先落库，后发送，失败可重试） ----------------
  async send(ownerId: string, msg: OutboundMessage, requestTraceId?: string, requestEventId?: number): Promise<void> {
    const request = requestEventId ? this.store.db.prepare("SELECT source,json_extract(body,'$.payload.nearbyScope') AS binding,request_id FROM events WHERE id=?").get(requestEventId) : undefined;
    const resolvedRequestId = isRequestId(msg.requestId)
      ? msg.requestId
      : isRequestId(request?.request_id)
        ? String(request!.request_id)
        : msg.taskId
          ? this.store.getTask(msg.taskId)?.requestId
          : undefined;
    if (resolvedRequestId && msg.requestId !== resolvedRequestId) msg = { ...msg, requestId: resolvedRequestId };
    const source = typeof request?.source === 'string' ? request.source : undefined;
    const taskSource=msg.taskId ? (this.store.db.prepare("SELECT e.source FROM task_inbox i JOIN events e ON e.id=i.event_id WHERE i.task_id=? AND e.source LIKE 'lab:%' LIMIT 1").get(msg.taskId) as any)?.source : undefined;
    const local=source?.startsWith('lab:') ? source : taskSource;
    if(local) msg={...msg,data:{...msg.data,localOnly:true,localSession:local.slice(4)}};
    else {
      const origin = request ?? (msg.taskId ? this.messageOrigin(msg.taskId) : undefined);
      if (origin?.source === 'weixin' && typeof origin.binding === 'string' && origin.binding) {
        msg = {...msg, data:{...msg.data, nearbyScope:origin.binding}};
      }
    }
    if (msg.waitReminder && this.store.unsentMessages().some(pending =>
      pending.ownerId === ownerId && pending.body.taskId === msg.taskId
      && this.currentWaitReminder(pending)
    )) {
      await this.flushMessages();
      return;
    }
    const messageId = this.recordMessage(ownerId, msg, requestTraceId, requestEventId);
    this.publishMessage(ownerId, msg);
    if (msg.data?.localOnly) {
      this.deliverLocalMessage(messageId, msg);
      return;
    }
    await this.flushMessages();
  }

  private recordMessage(ownerId: string, msg: OutboundMessage, requestTraceId?: string, requestEventId?: number): number {
    const messageId=this.store.queueMessage(ownerId, msg);
    const traceId=requestTraceId ?? (msg.taskId ? this.trace.lookup(`task:${msg.taskId}`) : undefined);
    if(traceId) this.trace.link(`message:${messageId}`,traceId);
    const replyEvent=requestEventId ?? (msg.taskId ? (this.store.db.prepare('SELECT MAX(event_id) AS id FROM task_inbox WHERE task_id=?').get(msg.taskId) as any)?.id : undefined);
    if(replyEvent) this.store.db.prepare('INSERT INTO execution_trace_messages(message_id,event_id) VALUES (?,?)').run(messageId,replyEvent);
    return messageId;
  }

  private publishMessage(ownerId: string, msg: OutboundMessage): void {
    for (const fn of this.listeners) {
      try {
        fn(ownerId, msg);
      } catch {
        /* 界面监听出错不影响主流程 */
      }
    }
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

  /**
   * 发件箱：一轮接一轮串行发送，避免并发重复发送。失败的消息按退避重试（30 秒起翻倍，最长 30 分钟），
   * 由常驻定时器、新消息和回复触发；force 时先清掉退避（渠道刚恢复）。
   */
  async flushMessages({ remindersOnly = false, force = false } = {}): Promise<void> {
    // A watchdog tick and a reply may race. Only one flush can send a row at a time.
    const request = ++this.flushRequest;
    const flush = this.outboundFlush.then(() => {
      if (force) this.store.resetMessageBackoff();
      return this.deliverMessages(request, remindersOnly);
    });
    this.outboundFlush = flush.catch(() => {});
    await flush;
  }

  /** 渠道恢复（收到本人新消息、拿到新会话令牌）后立即补发积压的消息。 */
  resumeOutbox(): Promise<void> {
    return this.flushMessages({ force: true });
  }

  /** 第 n 次失败后的下次重试时间：30 秒、1、2、4、8、16 分钟，之后每 30 分钟。 */
  private outboxRetryAt(failures: number): string {
    const delay = Math.min(30_000 * 2 ** Math.max(0, failures - 1), 30 * 60_000);
    return new Date(this.now().getTime() + delay).toISOString();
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
    const nowMs = this.now().getTime();

    // Preserve the order of replies and other messages. Waiting reminders go last.
    for (const message of remindersOnly ? reminders : [...ordinary, ...reminders]) {
      // Still backing off after a failed send: skip it, and keep this owner's reminders behind it.
      if (message.nextAttemptAt && Date.parse(message.nextAttemptAt) > nowMs) {
        if (!message.body.waitReminder) blockedOwners.add(message.ownerId);
        continue;
      }
      let body = message.body;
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
      const noticeTask=body.data?.screenUnlockNotice ? this.store.getTask(body.taskId ?? '') : undefined;
      if (body.data?.screenUnlockNotice && (noticeTask?.state!=='waiting_user' || noticeTask.waitingFor!=='screen_unlock')) {
        this.store.markMessage(message.id,true); continue;
      }
      if (noticeTask) {
        if (this.sendingUnlockNotice.has(message.id) || !this.store.unsentMessages().some(p=>p.id===message.id)) continue;
        this.sendingUnlockNotice.add(message.id);
      }
      const cardDelivery = !body.data?.localOnly && (body.nearbyCard !== undefined || typeof body.data?.nearbyResultId === 'number');
      if (cardDelivery || (!body.data?.localOnly && body.data?.nearbyScope)) {
        const binding = this.weixinBinding();
        if (typeof body.data?.nearbyScope !== 'string' || !body.data.nearbyScope || !this.config.channel.split('+').some(name => name.trim() === 'weixin')
          || (binding && binding !== body.data.nearbyScope)) {
          this.store.discardMessage(message.id);
          continue;
        }
        if (!binding) continue;
      }
      if (cardDelivery) {
        // Backlogged searches must not invite a reply after the selection window has closed.
        if (nowMs - Date.parse(message.createdAt) >= NEARBY_SELECTION_TTL_MS) {
          this.store.discardMessage(message.id);
          continue;
        }
        if (typeof body.data?.nearbyResultId === 'number') {
          const parent = this.store.db.prepare('SELECT sent FROM messages WHERE id=? AND owner_id=?').get(body.data.nearbyResultId, message.ownerId);
          if (parent?.sent !== 1) {
            // A parked parent can still be awaiting its response in another process.
            if (!parent || parent.sent === MESSAGE_DISCARDED) this.store.discardMessage(message.id);
            continue;
          }
        }
        // A process crash between sendmessage and its acknowledgement must not send a second card on restart.
        if (!this.store.parkUnknownMessage(message.id, message.attempts)) continue;
      }
      const traceId = this.trace.lookup(`message:${message.id}`);
      const span = traceId ? this.trace.start(traceId, 'result_send', message.attempts > 0 ? 'retry' : 'execution', undefined, body.requestId) : undefined;
      try {
        const durable = !!(traceId || body.waitReminder || cardDelivery);
        const outbound = durable ? { ...body, data: { ...body.data, durableDelivery: true } } : body;
        const destination = cardDelivery ? this.ctx.require(this.ctx.channels, 'weixin', '微信结果卡') : channel;
        const receipt = outbound.data?.localOnly ? { status: 'accepted' as const } : await destination.send(message.ownerId, outbound);
        if (cardDelivery && !receipt) throw Object.assign(new Error('微信投递回执未知'), {code:'WEIXIN_DELIVERY_UNKNOWN'});
        if (cardDelivery && receipt?.status === 'skipped') {
          this.store.discardMessage(message.id);
          if (span) this.trace.end(span, 'cancelled', 'channel_skipped');
          continue;
        }
        if (span) this.trace.end(span, receipt?.status === 'deferred' ? 'waiting_user' : 'success', receipt?.status === 'deferred' ? 'channel_buffered' : 'channel_accepted');
        if (body.nearbyCard && receipt?.status === 'accepted') this.store.acceptNearbyCard(message.id);
        else if (!durable || receipt?.status !== 'deferred') {
          this.store.markMessage(message.id, true);
          // 等待提醒真正投递成功（含重启恢复补投）才通知节流订阅者；渠道暂存/失败不算已提醒。
          if (body.waitReminder && body.taskId) {
            const deliveredAt = this.now();
            for (const fn of this.waitReminderListeners) {
              try { fn(body.taskId, deliveredAt); } catch { /* 节流订阅出错不影响投递 */ }
            }
          }
        }
        else {
          this.store.markMessage(message.id, false, { error: '渠道暂存：还没有可用的会话令牌', retryAt: this.outboxRetryAt(message.attempts + 1) });
          if (!body.waitReminder) blockedOwners.add(message.ownerId);
        }
      } catch (err) {
        if (cardDelivery && (err as {code?:string})?.code === 'WEIXIN_DELIVERY_UNKNOWN') {
          if (span) this.trace.end(span, 'error', 'channel_delivery_unknown');
          this.warn(`微信消息 #${message.id} 回执未知，已保留记录。`);
          continue;
        }
        if (span) this.trace.end(span, 'error', 'channel_send_failed');
        const error = (err as Error)?.message || String(err);
        const retryAt = this.outboxRetryAt(message.attempts + 1);
        this.store.markMessage(message.id, false, { error, retryAt });
        if (!body.waitReminder) blockedOwners.add(message.ownerId);
        this.warn(`${body.requestId ? `[${body.requestId}] ` : ''}消息 #${message.id} 发送失败（第 ${message.attempts + 1} 次，${retryAt} 后重试）：${error}`);
      } finally { if (noticeTask) this.sendingUnlockNotice.delete(message.id); }
    }
  }

  /** 等待当前所有 Worker 执行完（测试与演示用）。 */
  async idle(): Promise<void> {
    while (this.inflight.size > 0 || this.localRouting.size>0) await Promise.allSettled([...this.inflight,...this.localRouting.values()]);
  }
}

/** 工作台写进事件的重试/换路径信息；形状不对就当作普通指示交给 Router。 */
function followUpPayload(payload: unknown):
  | { from: string; decision: RouterDecision & { action: 'new_task' }; reroute?: false }
  | { from: string; reroute: true; instruction: string; decision?: undefined }
  | undefined {
  const f = (payload as { followUp?: { from?: unknown; decision?: any; reroute?: unknown; instruction?: unknown } } | undefined)?.followUp;
  if (typeof f?.from !== 'string' || !f.from.trim()) return undefined;
  if (f.reroute === true && typeof f.instruction === 'string' && f.instruction.trim()) {
    return { from: f.from, reroute: true, instruction: f.instruction.trim() };
  }
  const d = f?.decision;
  if (d?.action !== 'new_task' || typeof d.kind !== 'string' || typeof d.title !== 'string') return undefined;
  return { from: f.from, decision: d };
}

function sanitizeFastMobileFallback(raw: unknown): MobileFallback | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const f = raw as { title?: unknown; args?: Record<string, unknown> };
  if (typeof f.title !== 'string' || !f.title.trim()) return undefined;
  const args = f.args;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined;
  if (args.scenario !== 'generic_mobile') return undefined;
  if (args.writeAction !== undefined || args.takeTicket === true || args.privateFormOnly === true || args.currentApp === true) return undefined;
  if (typeof args.goal !== 'string' || !args.goal.trim()) return undefined;
  if (typeof args.appName !== 'string' || !args.appName.trim()) return undefined;
  if (typeof args.expectedPackage !== 'string' || !/^[a-zA-Z0-9_]+(\.[a-zA-Z0-9_]+)+$/.test(args.expectedPackage)) return undefined;
  return {
    title: f.title.trim().slice(0, 48),
    args: {
      goal: args.goal.trim(),
      scenario: 'generic_mobile',
      appName: args.appName.trim(),
      expectedPackage: args.expectedPackage.trim(),
      ...(args.visionMode === 'on_demand' ? { visionMode: 'on_demand' } : {}),
    },
  };
}

function sanitizeFastDegradation(raw: unknown): TaskDegradation | undefined {
  if (!isTaskDegradation(raw)) return undefined;
  return {
    from: 'mobile',
    reason: raw.reason,
    ...(typeof raw.detail === 'string' && raw.detail.trim() ? { detail: raw.detail.trim().slice(0, 180) } : {}),
    ...(typeof raw.appName === 'string' && raw.appName.trim() ? { appName: raw.appName.trim().slice(0, 32) } : {}),
    ...(raw.category ? { category: raw.category } : {}),
    ...(raw.targetKind ? { targetKind: raw.targetKind } : {}),
    ...(raw.channel ? { channel: raw.channel } : {}),
  };
}

/** 全双工前脑只读直通参数（仅限本机管理员 lab: 事件，跳过慢 Router，保留全部审批、队列与私密护栏）。 */
function liveFastPathPayload(payload: unknown): (RouterDecision & { action: 'new_task' }) | undefined {
  const fp = (payload as { liveFastPath?: { decision?: any } } | undefined)?.liveFastPath;
  const d = fp?.decision;
  if (!d || d.action !== 'new_task') return undefined;
  if (typeof d.title !== 'string' || !d.title.trim()) return undefined;
  const args = d.args;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined;

  if (d.kind === 'public_lookup') {
    if (typeof args.query !== 'string' || !args.query.trim()) return undefined;
    if (looksLikePrivateIdentity(args.query)) return undefined;
    const degradation = sanitizeFastDegradation(d.degradation);
    const mobileFallback = degradation ? sanitizeFastMobileFallback(d.mobileFallback) : undefined;
    return {
      action: 'new_task',
      kind: 'public_lookup',
      title: d.title.trim().slice(0, 48),
      args: { query: args.query.trim() },
      ...(mobileFallback ? { mobileFallback } : {}),
      ...(degradation ? { degradation } : {}),
      ...(typeof d.ack === 'string' && d.ack.trim() ? { ack: d.ack.trim() } : {}),
    };
  }

  if (d.kind === 'computer_task') {
    const degradation = sanitizeFastDegradation(d.degradation);
    if (!degradation) return undefined;
    if (typeof args.goal !== 'string' || !args.goal.trim()) return undefined;
    if (looksLikePrivateIdentity(args.goal)) return undefined;
    const mobileFallback = sanitizeFastMobileFallback(d.mobileFallback);
    return {
      action: 'new_task',
      kind: 'computer_task',
      title: d.title.trim().slice(0, 48),
      args: { goal: args.goal.trim() },
      ...(mobileFallback ? { mobileFallback } : {}),
      degradation,
      ...(typeof d.ack === 'string' && d.ack.trim() ? { ack: d.ack.trim() } : {}),
    };
  }

  if (d.kind !== 'mobile_task') return undefined;
  if (args.scenario !== 'generic_mobile') return undefined;
  if (typeof args.goal !== 'string' || !args.goal.trim()) return undefined;
  if (typeof args.appName !== 'string' || !args.appName.trim()) return undefined;
  if (typeof args.expectedPackage !== 'string' || !/^[a-zA-Z0-9_]+(\.[a-zA-Z0-9_]+)+$/.test(args.expectedPackage)) return undefined;
  // 严格只允许只读浏览或已审计的微信两阶段发信直通；其余写入/取号/私密填表一律走完整 Router 与审批链路
  const isWechatSend = args.writeAction === 'send_wechat_message' && args.expectedPackage.trim() === 'com.tencent.mm';
  if ((args.writeAction !== undefined && !isWechatSend) || args.takeTicket === true || args.privateFormOnly === true) return undefined;
  return {
    action: 'new_task',
    kind: 'mobile_task',
    title: d.title.trim().slice(0, 48),
    args: {
      goal: args.goal.trim(),
      scenario: 'generic_mobile',
      appName: args.appName.trim(),
      expectedPackage: args.expectedPackage.trim(),
      ...(isWechatSend ? { writeAction: 'send_wechat_message' } : {}),
      ...(args.visionMode === 'on_demand' ? { visionMode: 'on_demand' } : {}),
    },
    ...(typeof d.ack === 'string' && d.ack.trim() ? { ack: d.ack.trim() } : {}),
  };
}
