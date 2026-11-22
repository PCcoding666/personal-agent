import { validNearbyCandidates, validNearbyQuery } from '../../mobile/nearby.ts';
import { createHash } from 'node:crypto';
import type { WorkerTools } from '../../core/plugin.ts';
import type { Task, WorkerOutcome } from '../../core/types.ts';
import { runMobile, formatMobileResult, normalizeQueueTarget, normalizeBookingTarget, validQueueSnapshot, type MobileOptions, type MobileRequest } from '../../mobile/runtime.ts';

export async function mobileTask(task: Task, cp: any, tools: WorkerTools, opts: MobileOptions): Promise<WorkerOutcome> {
  if (!opts.enabled) return { status: 'failed', error: '手机工具未启用，请先配置 mobile.enabled 和 mobile.device' };
  const goal = String(cp.args?.goal ?? '').trim();
  if (!goal) return { status: 'failed', error: '缺少手机任务目标' };
  const scenario = cp.args?.scenario ?? 'meituan_booking';
  if (scenario === 'nearby_restaurants' && !validNearbyQuery(cp.args?.nearbyQuery)) return {status:'failed',error:'缺少有效的附近餐厅搜索关键词'};
  if (!['nearby_restaurants','meituan_booking','dianping_booking','taobao_water','meituan_queue'].includes(scenario)) return {status:'failed',error:'不支持的手机测试场景'};
  let queueTarget;
  if (scenario === 'meituan_queue') {
    try { queueTarget=normalizeQueueTarget(cp.args?.queueTarget); } catch(e) {return {status:'failed',error:(e as Error).message};}
  }
  let bookingTarget;
  try{bookingTarget=normalizeBookingTarget(cp.args?.bookingTarget,goal,task.createdAt);}catch(e){return {status:'failed',error:(e as Error).message};}
  const plan = { goal, device: opts.device, mode: 'preview' as const, scenario: scenario as MobileRequest['scenario'], ...(scenario === 'nearby_restaurants' ? {nearbyQuery:cp.args.nearbyQuery.trim()} : {}), ...(queueTarget ? {queueTarget} : {}), ...(['meituan_booking','dianping_booking'].includes(scenario) ? {bookingTarget,verifyRestaurant:true}: {}) };
  if (!tools.autoApprove('mobile_task', plan) && (!cp.approvalId || !tools.isApproved(cp.approvalId, plan))) {
    cp.approvalId = tools.requestApproval('手机界面测试（不提交订单或预订）', plan);
    return { status: 'waiting_user', reason: 'approval', approvalId: cp.approvalId, prompt: `在 ${opts.device} 测试手机界面，不提交订单或预订：\n${goal}`, checkpoint: cp };
  }
  if(cp.humanVerification) {
    // Only an explicit user answer can resume this paused, read-only action.
    return {status:'waiting_user',reason:'question',prompt:cp.waitPrompt ?? '请先在手机上完成验证码，完成后回复“好了”。',checkpoint:cp};
  }
  const attempt = cp.screenResumeAttempt && scenario==='nearby_restaurants'
    ? [plan, 'screen_unlock', cp.screenResumeAttempt, cp.humanResumeAttempt ?? 0]
    : cp.humanResumeAttempt ? [plan,cp.humanResumeAttempt] : plan;
  const key = createHash('sha256').update(JSON.stringify(attempt)).digest('hex');
  const action = tools.actions.prepare('mobile_task', key, plan);
  if (action.state === 'committed') return { status: 'done', summary: action.result ?? '已执行，请查看先前记录' };
  if (action.state === 'unknown' || action.state === 'failed') return { status: 'waiting_user', reason: 'question', prompt: '上次手机任务结果不明或失败，请先核对手机页面；不会自动重跑。', checkpoint: cp };
  tools.actions.markUnknown(action.id);
  try {
    const result = await (opts.run ?? ((r) => runMobile(r, tools.log)))({ ...opts, ...plan, traceId: cp.traceId });
    if (queueTarget && result.status === 'preview_ready' && !validQueueSnapshot(result.queue,queueTarget)) throw new Error('等位结果缺少对应门店及桌型证据');
    if (scenario === 'nearby_restaurants' && result.status === 'preview_ready' && !validNearbyCandidates(result.candidates)) throw new Error('尚未从手机页面核对到门店候选');
    result.scenario=scenario;
    if(result.status==='waiting_user') {
      if (scenario==='nearby_restaurants' && result.waitReason==='screen_unlock' && !result.submitted) {
        tools.actions.fail(action.id, 'screen_unlock');
        return {status:'waiting_user', reason:'question', prompt:result.summary, checkpoint:{
          ...cp, humanVerification:false, waitReason:'screen_unlock', unlockBeforeLaunch:result.unlockBeforeLaunch===true,
          screenWaitDevice:opts.device, waitPrompt:result.summary,
        }};
      }
      tools.actions.fail(action.id,'human_verification');
      cp.humanVerification=true;
      cp.waitReason=result.waitReason ?? 'human_verification';cp.waitPrompt=result.summary;
      return {status:'waiting_user',reason:'question',prompt:result.summary,checkpoint:cp};
    }
    const summary = formatMobileResult(result, false);
    if (result.status !== 'preview_ready') {
      tools.actions.fail(action.id, summary);
      return { status: 'failed', error: summary, traceStatus:result.status==='blocked'?'blocked':result.status==='incomplete'?'incomplete':'error' };
    }
    tools.actions.commit(action.id, summary);
    return { status: 'done', summary };
  } catch (e) {
    const diagnostic = (e as Error).message;
    tools.log(diagnostic);
    const error=diagnostic.split(/。?证据[:：]/)[0].replace('当前已离开目标应用，停止操作','未能读取目标应用页面，尚未查到门店信息').slice(0,300);
    // Preserve unknown: process failures can happen after a phone action.
    return { status: 'failed', error };
  }
}
