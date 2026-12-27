// Watchdog：主系统之外的独立定时检查。看任务有没有实质进展、是否卡住，
// 卡住时尝试恢复（重新派发）或提醒用户。CRS 等跨天任务依赖它。
import type { Store, Clock } from '../control/store.ts';
import { quietFor, type ControlService } from '../control/service.ts';
import type { OutboundMessage } from '../core/plugin.ts';
import type { Task } from '../core/types.ts';

export interface WatchdogFinding {
  taskId: string;
  issue:
    | 'stalled_running'
    | 'stuck_queued'
    | 'user_waiting_long'
    | 'overdue_wake'
    | 'expired_null_wake_followup'
    | 'expired_waiting_user'
    | 'expired_booking_wait';
  action: 'redispatched' | 'reminded' | 'reported' | 'closed';
}

/** 可选的模型复核：判断任务是否偏离目标。默认不启用。 */
export interface DriftReviewer {
  review(task: Task): Promise<{ drifting: boolean; note?: string }>;
}

export class Watchdog {
  private reminded = new Map<string, string>(); // taskId -> 上次提醒时间
  private control: ControlService;
  private store: Store;
  private opts: { stallMinutes: number; remindMinutes: number };
  private now: Clock;
  private reviewer?: DriftReviewer;

  constructor(
    control: ControlService,
    store: Store,
    opts: { stallMinutes: number; remindMinutes: number },
    now: Clock = () => new Date(),
    reviewer?: DriftReviewer,
  ) {
    this.control = control;
    this.store = store;
    this.opts = opts;
    this.now = now;
    this.reviewer = reviewer;
    // 重启恢复（或任何 flush）成功投递等待提醒时同步记入节流记忆：新进程的 reminded 表虽随进程
    // 重置，但恢复投递的提醒已算「本进程已提醒」，watchdog 紧接着的 tick 不应再对同一片段重复投递
    // （#73 W-1）。节流窗口仍用本 watchdog 的 remindMinutes，超过窗口的周期性再提醒不受影响。
    this.control.onWaitReminderDelivered((taskId, deliveredAt) => {
      const prev = this.reminded.get(taskId);
      if (!prev || new Date(prev).getTime() < deliveredAt.getTime()) this.reminded.set(taskId, deliveredAt.toISOString());
    });
  }

  async check(): Promise<WatchdogFinding[]> {
    const findings: WatchdogFinding[] = [];
    await this.control.closeExpiredApprovals();
    for (const closed of await this.control.closeExpiredUserWaits()) {
      findings.push({
        taskId: closed.taskId,
        issue: closed.reason === 'booking_window_ended' ? 'expired_booking_wait' : 'expired_waiting_user',
        action: 'closed',
      });
    }
    await this.control.profiles.resumeReady();
    const now = this.now().getTime();
    const minutesSince = (iso: string) => (now - new Date(iso).getTime()) / 60_000;

    for (const t of this.store.activeTasks()) {
      // Saved identities wait on the phone, including legacy rows marked waiting_user.
      if(t.waitingFor==='private_fill' || t.waitingFor==='screen_unlock')continue;
      const idle = minutesSince(t.lastProgressAt);

      if (t.state === 'running' && idle > this.opts.stallMinutes) {
        // 运行中但长时间无进展：多半是 Worker 进程丢失，报告用户（不自动重放有副作用的操作）
        await this.remindOnce(t, { type: 'text', text: `任务「${t.title}」已 ${Math.round(idle)} 分钟没有进展，可能卡住了，我会继续盯着。` });
        findings.push({ taskId: t.id, issue: 'stalled_running', action: 'reported' });
      } else if (t.state === 'queued' && idle > this.opts.stallMinutes) {
        this.control.dispatch(t.id);
        findings.push({ taskId: t.id, issue: 'stuck_queued', action: 'redispatched' });
      } else if (t.state === 'waiting_user' && idle > this.opts.remindMinutes) {
        const reminder = this.control.waitingReminder(t);
        if (!reminder) continue;
        await this.remindOnce(t, reminder);
        findings.push({ taskId: t.id, issue: 'user_waiting_long', action: 'reminded' });
      } else if (t.state === 'waiting_event' && t.wakeAt && minutesSince(t.wakeAt) > this.opts.stallMinutes) {
        this.control.wakeDue();
        findings.push({ taskId: t.id, issue: 'overdue_wake', action: 'redispatched' });
      } else if (t.state === 'waiting_event' && t.kind === 'follow_up' && !t.wakeAt && minutesSince(t.createdAt) >= 24 * 60) {
        this.store.updateTask(t.id, {
          state: 'done',
          waitingFor: undefined,
          result: '历史跟进未设到期时间，已超过 24 小时自动归档关闭。',
        });
        this.store.unsubscribeTask(t.id);
        findings.push({ taskId: t.id, issue: 'expired_null_wake_followup', action: 'closed' });
      }

      if (this.reviewer && t.state !== 'queued') {
        const r = await this.reviewer.review(t);
        if (r.drifting) await this.remindOnce(t, { type: 'text', text: `任务「${t.title}」可能偏离目标：${r.note ?? ''}` });
      }
    }
    return findings;
  }

  private async remindOnce(t: Task, message: OutboundMessage): Promise<void> {
    const last = this.reminded.get(t.id);
    if (last && (this.now().getTime() - new Date(last).getTime()) / 60_000 < this.opts.remindMinutes) return;
    this.reminded.set(t.id, this.now().toISOString());
    await this.control.send(t.ownerId, { ...message, taskId: t.id, data: quietFor(t) });
  }
}
