import { createHash } from 'node:crypto';
import type { WorkerTools } from '../../core/plugin.ts';
import type { Task, WorkerOutcome } from '../../core/types.ts';
import { runMobile, formatMobileResult, type MobileOptions, type MobileRequest } from '../../mobile/runtime.ts';

export async function mobileTask(task: Task, cp: any, tools: WorkerTools, opts: MobileOptions): Promise<WorkerOutcome> {
  if (!opts.enabled) return { status: 'failed', error: '手机工具未启用，请先配置 mobile.enabled 和 mobile.device' };
  const goal = String(cp.args?.goal ?? '').trim();
  if (!goal) return { status: 'failed', error: '缺少手机任务目标' };
  const scenario = cp.args?.scenario ?? 'meituan_booking';
  if (!['meituan_booking','taobao_water'].includes(scenario)) return {status:'failed',error:'不支持的手机测试场景'};
  const plan = { goal, device: opts.device, mode: 'preview' as const, scenario: scenario as MobileRequest['scenario'] };
  if (!tools.autoApprove('mobile_task', plan) && (!cp.approvalId || !tools.isApproved(cp.approvalId, plan))) {
    cp.approvalId = tools.requestApproval('手机界面测试（不提交订单或预订）', plan);
    return { status: 'waiting_user', reason: 'approval', approvalId: cp.approvalId, prompt: `在 ${opts.device} 测试手机界面，不提交订单或预订：\n${goal}`, checkpoint: cp };
  }
  const key = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
  const action = tools.actions.prepare('mobile_task', key, plan);
  if (action.state === 'committed') return { status: 'done', summary: action.result ?? '已执行，请查看先前记录' };
  if (action.state === 'unknown' || action.state === 'failed') return { status: 'waiting_user', reason: 'question', prompt: '上次手机任务结果不明或失败，请先核对手机页面；不会自动重跑。', checkpoint: cp };
  tools.actions.markUnknown(action.id);
  try {
    const result = await (opts.run ?? ((r) => runMobile(r, tools.log)))({ ...opts, ...plan });
    const summary = formatMobileResult(result);
    if (result.status !== 'preview_ready') {
      tools.actions.fail(action.id, summary);
      return { status: 'failed', error: summary };
    }
    tools.actions.commit(action.id, summary);
    return { status: 'done', summary };
  } catch (e) {
    const error = (e as Error).message;
    // Preserve unknown: process failures can happen after a phone action.
    return { status: 'failed', error };
  }
}
