import type { NearbyCard } from '../mobile/nearby.ts';
// 领域模型：事件、任务、Router 决策、Worker 执行结果。

export type EventKind = 'dm' | 'harness' | 'schedule' | 'system';

/** 本地 harness 会话产生的事件类型。 */
export type HarnessSignal =
  | 'session_started' // 发现新会话
  | 'session_idle' // 会话一段时间无新记录（可能结束或卡住）
  | 'session_resumed' // 空闲后又有新记录
  | 'turn_error'; // 工具调用失败、测试失败等

/** 进入控制服务的统一事件。去重键 = source + externalId。 */
export interface InboundEvent {
  source: string; // cli / claude-code / codex / dsh / schedule / control
  externalId: string;
  ownerId: string;
  kind: EventKind;
  senderId: string;
  text: string;
  topicKey?: string; // 话题 ID：harness 会话为 "<harness>:<sessionId>"
  signal?: HarnessSignal;
  cwd?: string; // harness 会话的工作目录
  payload?: unknown;
  occurredAt?: string;
  requestId?: string;
}

export interface StoredEvent extends InboundEvent {
  id: number;
  status: EventStatus;
  taskId?: string;
  receivedAt: string;
  requestId?: string;
}

export type EventStatus = 'new' | 'filtered_out' | 'routed' | 'delivered' | 'ignored' | 'replied' | 'expired';

export type TaskState =
  | 'queued' // 等待 Worker 槽位或手机
  | 'running'
  | 'waiting_user' // 等用户：审批 / 补充信息
  | 'waiting_event' // 等订阅事件或定时唤醒
  | 'done'
  | 'failed'
  | 'cancelled';

export const ACTIVE_STATES: TaskState[] = ['queued', 'running', 'waiting_user', 'waiting_event'];

/** TaskState controls scheduling. A finished workflow may have been refused, or a remote stop may still need verification. */
export type TaskOutcome = 'rejected' | 'stop_pending' | 'stopped' | 'unknown';

export interface Task {
  id: string;
  ownerId: string;
  title: string;
  kind: string; // handoff / follow_up / generic ...
  origin?: string; // 任务由什么触发：dm（用户直接说的）/ harness（本机会话事件）；只有 dm 来源的进展才发到外部渠道
  state: TaskState;
  outcome?: TaskOutcome;
  checkpoint?: unknown; // Worker 释放前保存的检查点，恢复时原样带回
  waitingFor?: string; // 审批、补充信息、事件或执行排队的原因
  wakeAt?: string;
  lastProgressAt: string;
  createdAt: string;
  updatedAt: string;
  result?: string;
  requestId?: string;
}

/** 系统因手机离线自动改道前的任务。 */
export interface MobileFallback { title: string; args: Record<string, unknown> }

/** 显式记录因依赖缺失（如手机离线或暂停）而发生的降级元数据。 */
export interface TaskDegradation {
  from: 'mobile';
  reason: 'phoneOffline' | 'phonePaused';
  detail?: string;
  appName?: string;
  category?: 'ride_price' | 'delivery_price' | 'store_live';
  targetKind?: 'public_lookup' | 'computer_task';
  channel?: 'lab' | 'external';
}

/** Router 对一条候选事件的判断。 */
export type RouterDecision =
  | { action: 'ignore'; reason?: string }
  | { action: 'reply'; text: string }
  | {
      action: 'new_task';
      title: string;
      kind: string;
      subscribe?: string[];
      ack?: string;
      args?: Record<string, unknown>;
      mobileFallback?: MobileFallback;
      degradation?: TaskDegradation;
    }
  | { action: 'append'; taskId: string; ack?: string; args?: Record<string, unknown> };

/** Worker 一次执行（从被派发到释放）的结果。 */
export type WorkerOutcome =
  | { status: 'done'; summary: string; nearbyCard?: NearbyCard; outcome?: 'rejected' }
  | { status: 'waiting_device'; checkpoint: unknown }
  | { status: 'waiting_user'; reason: 'approval' | 'question'; prompt: string; checkpoint: unknown; approvalId?: string }
  | { status: 'waiting_event'; checkpoint: unknown; wakeAt?: string; note?: string }
  | { status: 'failed'; error: string; traceStatus?: 'blocked' | 'incomplete' | 'error'; outcome?: 'unknown' };
