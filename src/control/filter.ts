// 第一级过滤（程序层）：本人单聊；harness 会话事件按信号类型与工作目录过滤。
// 通过的候选事件再交给 Router 判断是否行动。
import type { InboundEvent } from '../core/types.ts';
import type { AppConfig } from '../core/config.ts';

export interface FilterResult {
  pass: boolean;
  reason: string;
}

export function programFilter(e: InboundEvent, config: AppConfig): FilterResult {
  if (e.ownerId !== config.owner.id) return { pass: false, reason: 'unknown_owner' };
  switch (e.kind) {
    case 'dm':
      return e.senderId === config.owner.id ? { pass: true, reason: 'dm' } : { pass: false, reason: 'dm_not_owner' };
    case 'harness': {
      if (!e.signal || !config.context.routeSignals.includes(e.signal)) return { pass: false, reason: `signal_not_routed:${e.signal}` };
      const watch = config.context.watchPaths;
      if (watch.length && !(e.cwd && watch.some((p) => e.cwd!.startsWith(p)))) return { pass: false, reason: 'path_not_watched' };
      return { pass: true, reason: e.signal };
    }
    default:
      return { pass: true, reason: e.kind };
  }
}
