import type { NearbyCard } from '../mobile/nearby.ts';
// "Everything is a plugin"：harness 上下文接入、harness 执行器、通知渠道、模型、Worker 运行时都按插件注册，可替换。
import type { InboundEvent, RouterDecision, Task, WorkerOutcome } from './types.ts';
import type { ReviewEvidence } from '../events/review-sms.ts';
import type { AnyConnector } from '../context/connector.ts';
import type { ContextBundle, SessionInfo } from '../context/types.ts';
import type { SearchHit } from '../context/store.ts';
import type { RecallHit } from '../context/recall.ts';
import type { RouterComputerHealth, RouterPhoneHealth } from '../control/runtime-health.ts';

export interface Plugin {
  name: string;
  apply(ctx: PluginContext): void | Promise<void>;
  dispose?(): void | Promise<void>;
}

/** 面向用户的消息渠道：控制台、macOS 通知、微信等。 */
export interface ChannelProvider {
  name: string;
  send(ownerId: string, msg: OutboundMessage): Promise<void | { status: 'accepted' | 'deferred' | 'skipped' }>;
}

/** 会主动产生事件的来源（例如微信长轮询）：常驻服务启动后调用 start，退出时 stop。 */
export interface InboundSource {
  name: string;
  start(control: import('../control/service.ts').ControlService): Promise<void>;
  stop(): Promise<void>;
}

export interface OutboundMessage {
  nearbyCard?: NearbyCard;
  type: 'text' | 'approval_card' | 'question';
  text: string;
  taskId?: string;
  approvalId?: string;
  requestId?: string;
  waitReminder?: { since: string; reason?: string };
  data?: Record<string, unknown>;
}

/** 大模型提供方（DashScope / DeepSeek / Mock）。 */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}
export interface ModelProvider {
  name: string;
  chat(model: string, messages: ChatMessage[], opts?: { json?: boolean; timeoutMs?: number; noThinking?: boolean }): Promise<string>;
  transcribe?(audio: Buffer, mimeType: string, opts?: { model?: string; timeoutMs?: number }): Promise<string>;
  describeImage?(image: Buffer, mimeType: string, opts?: { prompt?: string; model?: string; timeoutMs?: number }): Promise<string>;
}

/** Router 会话：判断事件归属。可读取上下文检索结果，但不执行任务。 */
export interface RouterProvider {
  decide(event: InboundEvent, activeTasks: Task[], context: RouterContext): Promise<RouterDecision>;
  reviewCase?(goal:string,evidence:ReviewEvidence[]):Promise<{decision:'keep_open'|'close';outcome:'pending'|'approved'|'rejected';evidenceId:string}>;
}

export interface RouterContext {
  requestId?: string;
  traceId?: string;
  trackedCases?():Record<string,unknown>[];
  preferences?(): string | undefined;
  runtimeState?(): {
    observedAt: string;
    routerModel: string;
    mobileModel: string;
    mobileEnabled: boolean;
    mobilePaused?: boolean;
    mobileVision?: boolean;
    computerEnabled?: boolean;
    allowedMobileApps?: string[];
    installedMobileApps?: string[];
    phoneHealth?: RouterPhoneHealth;
    computerHealth?: RouterComputerHealth;
    activeMobileTasks: { id: string; title: string; state: string }[];
  };
  recentRegistrationPage?(): string | undefined;
  recentDialogue?(): {role: 'user' | 'assistant'; content: string}[];
  search(query: string, limit?: number): RecallHit[];
  recentSessions(limit?: number): SessionInfo[];
  /** 本机可用的执行器（按优先级） */
  runners(): string[];
}

/** A stop acknowledgement belongs to one remote run. Never infer it from human-readable text. */
export interface StopReceipt {
  confirmed: boolean;
  note: string;
  cliHint?: string;
  runId?: string;
}

/** Worker 运行时：执行任务的 Agent。 */
export interface WorkerRuntime {
  name: string;
  run(task: Task, inbox: InboundEvent[], tools: WorkerTools): Promise<WorkerOutcome>;
  /** 用户取消任务时调用：停掉任务在外部（例如云电脑上）还在跑的部分，返回一句给用户看的说明。 */
  cancel?(task: Task): Promise<string | StopReceipt | undefined>;
  /** Read-only. Never issues a second stop or submits another task. */
  checkStop?(task: Task): Promise<StopReceipt>;
}

/** 本地 harness 执行器：以非交互方式让某个 harness 在指定目录执行一段任务。 */
export interface HarnessRunner {
  name: string; // claude-code / codex / dsh
  run(req: HarnessRunRequest): Promise<HarnessRunResult>;
  /** 可选说明（例如用了哪家模型），显示在状态行里 */
  readonly note?: string;
}
export interface HarnessProcessInfo {
  pid: number;
  pgid?: number;
  lstart?: string;
  bin?: string;
}

export interface HarnessRunRequest {
  prompt: string;
  cwd: string;
  resumeSessionId?: string; // 在原会话上继续（harness 支持时）
  timeoutMs?: number;
  /** 子进程成功启动后回传身份，供崩溃重启回收孤儿进程前核验归属与存活状态。 */
  onSpawn?: (info: HarnessProcessInfo) => void;
}
export interface HarnessRunResult {
  ok: boolean;
  output: string;
  sessionId?: string;
  error?: string;
}

/** 控制服务暴露给 Worker 的能力。Worker 不直接持有状态与凭证。 */
export interface WorkerTools {
  publicLookupTrace?: import('./public-lookup-trace.ts').PublicLookupTrace;
  recordQueue?(queue: import('../mobile/runtime.ts').QueueSnapshot): void;
  mobilePrivateContext?: import('../mobile/runtime.ts').MobilePrivateContext;
  /** Persist a step's identity before starting any external work, including the first submission. */
  checkpointStep?(checkpoint: unknown): boolean;
  mobileSignal?: AbortSignal;
  /** Live owner-only readout. The reader rechecks privacy on each poll. */
  observeLiveLookup?: (read: () => string) => void;
  /** 访客发起的任务：手机上只读，不取号，不操作“手机当前应用”，提示里不出现设备标识。 */
  guestTask?: boolean;
  /** 访客任务可以打开的应用包名；owner 的任务不设。 */
  guestApps?: string[];
  context: {
    search(query: string, opts?: { harness?: string; limit?: number }): SearchHit[];
    recall(query: string, opts?: { harness?: string; limit?: number }): RecallHit[];
    bundle(harness: string, sessionId: string, tail?: number): ContextBundle | undefined;
    render(bundle: ContextBundle): string;
    recentSessions(opts?: { harness?: string; cwd?: string; limit?: number }): SessionInfo[];
  };
  /** 在某个工作目录上运行 harness；同一目录同时只允许一个执行者（操作权互斥）。 */
  runHarness(name: string, req: HarnessRunRequest): Promise<HarnessRunResult>;
  /** 本机可用的 harness 执行器名字（按优先级排序）。 */
  availableRunners(): string[];
  /** 某个执行器在本机不可用（例如没配密钥）：本进程内从可用列表剔除。 */
  markRunnerUnavailable(name: string, reason: string): void;
  subscribe(topicKey: string): void;
  notify(text: string): Promise<void>;
  /** 申请审批：返回审批单 ID，审批与 content 的哈希绑定。 */
  requestApproval(summary: string, content: unknown): string;
  isApproved(approvalId: string, content: unknown): boolean;
  /** 测试模式开关：这类操作是否可以跳过审批直接执行（config.approval.auto；真拨电话永远 false）。 */
  autoApprove(kind: 'run_harness' | 'phone_call' | 'mobile_task' | 'computer_task', content?: unknown): boolean;
  /** 有副作用的操作先登记，结果不明时必须先回查。 */
  actions: ActionLogHandle;
  /** 被动向控制服务汇报执行通道的健康状态（避免盲飞）。 */
  reportHealth?(target: 'phone' | 'computer', ok: boolean, reason?: string): void;
  log(msg: string): void;
  now(): Date;
}

export interface ActionLogHandle {
  prepare(kind: string, key: string, detail?: unknown): { id: string; state: string; result?: string };
  commit(id: string, result: string): void;
  markUnknown(id: string): void;
  /** Only when the executor confirmed that it never acquired the device lock. */
  retryUnstarted(id: string): void;
  fail(id: string, error: string): void;
}

/** 插件注册表。 */
export class PluginContext {
  harnesses = new Map<string, AnyConnector>();
  runners = new Map<string, HarnessRunner>();
  channels = new Map<string, ChannelProvider>();
  sources = new Map<string, InboundSource>();
  models = new Map<string, ModelProvider>();
  workers = new Map<string, WorkerRuntime>();
  router?: RouterProvider;
  private plugins: Plugin[] = [];

  async use(p: Plugin): Promise<this> {
    await p.apply(this);
    this.plugins.push(p);
    return this;
  }

  async dispose(): Promise<void> {
    for (const p of this.plugins.reverse()) await p.dispose?.();
  }

  require<T>(map: Map<string, T>, name: string, kind: string): T {
    const v = map.get(name);
    if (!v) throw new Error(`${kind} "${name}" 未注册，已注册：${[...map.keys()].join(', ') || '无'}`);
    return v;
  }
}
