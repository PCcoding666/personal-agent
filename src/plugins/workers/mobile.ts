import { nearbySummary, validNearbyCard, validNearbyQuery } from '../../mobile/nearby.ts';
import { frameHash, previewTarget, validWritePreview, type Preview } from '../../control/mobile-preview.ts';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { WorkerTools } from '../../core/plugin.ts';
import type { Task, WorkerOutcome } from '../../core/types.ts';
import { runMobile, formatMobileResult, normalizeQueueTarget, normalizeBookingTarget, validAndroidPackage, validAppName, validQueueSnapshot, noWaitAnswer, publicWaimaTarget, requestsPrivateViewOnly, isValidWriteAction, writeActionLabel, PRIVATE_MOBILE_EVIDENCE, PRIVATE_MOBILE_WAIT, type MobileOptions, type MobileRequest, type MobileResult, type MobileWaitContext, type MobileWriteAction, type QueueSnapshot, type QueueTarget } from '../../mobile/runtime.ts';

const SCENARIO_PACKAGE:Record<string,string>={nearby_restaurants:'com.sankuai.meituan',meituan_booking:'com.sankuai.meituan',meituan_queue:'com.sankuai.meituan',meituan_waima:'com.sankuai.meituan',
  dianping_booking:'com.dianping.v1',taobao_water:'com.taobao.taobao',event_registration:'com.android.chrome'};
import {LIVE_LOOKUP_SECONDS, singleAppLookup} from '../../mobile/live-budget.ts';
export {LIVE_LOOKUP_SECONDS};
const GUEST_APP_DENIED='这个邀请码不能使用该应用。需要的话请联系邀请你的人开通。';

export function resolveMobileGoal(task: Pick<Task, 'title'>, args?: Record<string, unknown>): string {
  const explicit = typeof args?.goal === 'string' ? args.goal.trim() : '';
  if (explicit) return explicit;
  const nearby = typeof args?.nearbyQuery === 'string' ? args.nearbyQuery.trim() : '';
  if (nearby) return `在美团搜索附近${nearby}`;
  const booking =
    typeof (args?.bookingTarget as { restaurantQuery?: unknown } | undefined)?.restaurantQuery === 'string'
      ? String((args?.bookingTarget as { restaurantQuery?: string }).restaurantQuery).trim()
      : '';
  if (booking) return `搜索餐厅：${booking}`;
  const queue =
    typeof (args?.queueTarget as { restaurant?: unknown } | undefined)?.restaurant === 'string'
      ? String((args?.queueTarget as { restaurant?: string }).restaurant).trim()
      : '';
  if (queue) return `查询等位：${queue}`;
  return typeof task.title === 'string' ? task.title.trim() : '';
}

export async function mobileTask(task: Task, cp: any, tools: WorkerTools, opts: MobileOptions): Promise<WorkerOutcome> {
  if (tools.guestTask === true && (cp.args?.privateFormOnly === true || isValidWriteAction(cp.args?.writeAction))) {
    return { status: 'failed', error: '访客手机任务仅支持只读查询，不能填写私密表单或执行写入操作。' };
  }
  if (!opts.enabled) return { status: 'failed', error: '手机工具未启用，请先配置 mobile.enabled 和 mobile.device' };
  const baseGoal = resolveMobileGoal(task, cp.args);
  const goal = cp.lookupAnswer && cp.lookupAnswer !== '重新查询' && cp.args?.scenario === 'generic_mobile'
    && (!cp.args?.writeAction || cp.args?.writeAction === 'send_wechat_message')
    ? [baseGoal, cp.partialResult ? '上次仅供参考的部分结果：' + cp.partialResult : '',
        cp.args?.writeAction === 'send_wechat_message'
          ? '用户补充确认的唯一收件人/条件：' + cp.lookupAnswer
          : '用户补充的筛选条件：' + cp.lookupAnswer,
        cp.args?.writeAction === 'send_wechat_message' ? '请仅核对该唯一联系人，确认无误后再进入发送。' : '仅继续本次只读查询，不执行写入。'].filter(Boolean).join('\n')
    : baseGoal;
  if (!goal) return { status: 'failed', error: '缺少手机任务目标' };
  const scenario = cp.args?.scenario ?? 'meituan_booking';
  // 访客任务只能碰邀请码白名单里的应用。固定场景和写明包名的在这里拦，只给了应用名称的由手机端解析出包名后再拦。
  const guestApps=tools.guestTask?(tools.guestApps??[]):undefined;
  if(guestApps){
    const fixed=SCENARIO_PACKAGE[scenario as string];
    const named=scenario==='generic_mobile'&&typeof cp.args?.expectedPackage==='string'?cp.args.expectedPackage:undefined;
    const target=fixed??named;
    if((scenario!=='generic_mobile'&&!fixed)||(target&&!guestApps.includes(target)))return {status:'failed',error:GUEST_APP_DENIED};
  }
  const privateRun={privateContext:tools.mobilePrivateContext,signal:tools.mobileSignal,...(guestApps?{allowedPackages:guestApps}:{})};
  if (scenario === 'event_registration') {
    const target = cp.args?.registrationTarget;
    let url: URL;
    try { url = new URL(target?.url); } catch { return { status: 'failed', error: '缺少已核实的活动报名入口。' }; }
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return { status: 'failed', error: '报名入口必须是公开 HTTPS 官网。' };
    const request = { ...opts, ...privateRun, mode: 'preview' as const, goal: '查看官网报名页', scenario: 'event_registration' as const,
      registrationTarget: { url: url.href, ticket: cp.selectedTicket, resume: Boolean(cp.registrationTab || cp.waitReason === 'registration_form' || cp.humanResumeAttempt), registrationTab: cp.registrationTab }, traceId: cp.traceId, requestId: task.requestId ?? cp.requestId };
    try {
      const result = await (opts.run ?? (r => runMobile(r, tools.log)))(request);
      if (result.status==='device_busy') return {status:'waiting_device',checkpoint:cp};
      if (result.status === 'waiting_user') {
        cp.waitReason = result.waitReason;
        cp.humanVerification = result.waitReason === 'human_verification';
        cp.registrationChoices = result.registrationChoices ?? [];
        cp.registrationTab = result.registrationTab;
        cp.waitPrompt = result.waitReason==='private_input'||result.waitReason==='private_review'?PRIVATE_MOBILE_WAIT:result.summary;
        return { status: 'waiting_user', reason: 'question', prompt: cp.waitPrompt, checkpoint: cp };
      }
      return { status: 'failed', traceStatus: result.status === 'blocked' ? 'blocked' : 'incomplete', error: result.summary };
    } catch (error) { return { status: 'failed', error: (error as Error).message }; }
  }
  if (scenario === 'nearby_restaurants' && !validNearbyQuery(cp.args?.nearbyQuery)) return {status:'failed',error:'缺少有效的附近餐厅搜索关键词'};
  if (!['nearby_restaurants','meituan_booking','dianping_booking','taobao_water','meituan_queue','meituan_waima','generic_mobile'].includes(scenario)) return {status:'failed',error:'不支持的手机测试场景'};
  let genericTarget: Pick<MobileRequest,'expectedPackage'|'currentApp'|'appName'|'privateFormOnly'|'switchApps'|'switchAppNames'>={};
  if(scenario==='generic_mobile'){
    const {expectedPackage,currentApp}=cp.args;
    // “当前应用”是 owner 手机上此刻开着的界面，访客必须指明要用的应用。
    if(tools.guestTask&&currentApp===true)return {status:'failed',error:'请指定要操作的应用。'};
    const appName=typeof cp.args.appName==='string'?cp.args.appName.trim():undefined;
    if(expectedPackage!==undefined&&!validAndroidPackage(expectedPackage))return {status:'failed',error:'目标应用包名无效。'};
    if(appName!==undefined&&!validAppName(appName))return {status:'failed',error:'目标应用名称无效。'};
    if(expectedPackage||appName){
      if(currentApp===true)return {status:'failed',error:'请指定一个手机目标应用。'};
      genericTarget={expectedPackage,appName};
    }else if(currentApp===true){
      genericTarget={currentApp:true};
    }else return {status:'failed',error:'请指定目标应用，或明确使用手机当前应用。'};
    if(cp.args.privateFormOnly===true)genericTarget.privateFormOnly=true;
    if(!genericTarget.privateFormOnly){
      const switchApps=Array.isArray(cp.args.switchApps)
        ?cp.args.switchApps.filter((p:unknown)=>typeof p==='string'&&validAndroidPackage(p)):undefined;
      if(switchApps?.length){
        if(guestApps&&switchApps.some((p:string)=>!guestApps.includes(p)))return {status:'failed',error:GUEST_APP_DENIED};
        genericTarget.switchApps=switchApps;
      }
      const switchAppNames=Array.isArray(cp.args.switchAppNames)
        ?[...new Set(cp.args.switchAppNames.map((n:unknown)=>typeof n==='string'?n.trim():'').filter((n:string)=>n&&validAppName(n)))].slice(0,6)
        :undefined;
      if(switchAppNames?.length)genericTarget.switchAppNames=switchAppNames as string[];
    }
  }
  let queueTarget;
  if (scenario === 'meituan_queue') {
    try { queueTarget=normalizeQueueTarget(cp.args?.queueTarget); } catch(e) {return {status:'failed',error:(e as Error).message};}
  }
  let bookingTarget;
  try{bookingTarget=normalizeBookingTarget(cp.args?.bookingTarget,goal,task.createdAt);}catch(e){return {status:'failed',error:(e as Error).message};}
  const writeAction=cp.args?.privateFormOnly!==true&&isValidWriteAction(cp.args?.writeAction)?cp.args.writeAction:undefined;
  // 取号会在 owner 的账号上留下真实排队记录，访客任务只做只读查询。
  const guestTicket = scenario === 'meituan_queue' && cp.args?.takeTicket === true && tools.guestTask === true;
  const takeTicket = scenario === 'meituan_queue' && cp.args?.takeTicket === true && !tools.guestTask;
  // Phase 2 of a ticket request: the read-only check already passed.
  const requestId = task.requestId ?? cp.requestId;
  if (takeTicket && cp.queuePreview) return ticketPhase(cp, tools, opts, goal, queueTarget!, requestId);
  if (writeAction && !tools.guestTask && cp.previewResult) {
    return commitPhase(cp, tools, opts, goal, scenario as MobileRequest['scenario'], genericTarget, bookingTarget, writeAction, privateRun, requestId);
  }
  const plan = { goal:scenario==='meituan_waima'?'为歪马送酒准备购物车，结算前停止。':goal, device: opts.device, mode: 'preview' as const, scenario: scenario as MobileRequest['scenario'], ...genericTarget,
    privateViewOnly:cp.args?.privateViewOnly===true||requestsPrivateViewOnly(goal)?true as const:undefined,
    ...(scenario==='meituan_waima'?{orderTarget:publicWaimaTarget(cp.args?.orderTarget)}:{}),
    ...(scenario === 'nearby_restaurants' ? {nearbyQuery:cp.args.nearbyQuery.trim()} : {}), ...(queueTarget ? {queueTarget} : {}), ...(['meituan_booking','dianping_booking'].includes(scenario) ? {bookingTarget,verifyRestaurant:true}: {}) };
  if (!tools.autoApprove('mobile_task', plan) && (!cp.approvalId || !tools.isApproved(cp.approvalId, plan))) {
    const appNames=[genericTarget.appName??genericTarget.expectedPackage, ...(genericTarget.switchAppNames??[])].filter(Boolean);
    const appHint = plan.scenario === 'generic_mobile' ? (appNames.length ? appNames.join('、') : (plan.currentApp ? '当前应用' : undefined)) : undefined;
    const summary = appHint ? `手机界面测试：${appHint}（不提交订单或预订）` : '手机界面测试（不提交订单或预订）';
    cp.approvalId = tools.requestApproval(summary, plan);
    return { status: 'waiting_user', reason: 'approval', approvalId: cp.approvalId, prompt: `在 ${tools.guestTask?'手机':opts.device}${appHint ? ` 打开「${appHint}」` : ''}测试手机界面，不提交订单或预订：\n${plan.goal}`, checkpoint: cp };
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
  if (action.state === 'committed') {
    // Historical actions stored just the human-readable summary.
    if (scenario === 'nearby_restaurants' && action.result && /^[\s]*[\[{]/u.test(action.result)) {
      let stored: unknown;
      try { stored = JSON.parse(action.result); } catch { /* A damaged structured snapshot cannot be shown. */ }
      if (validNearbyCard(stored)) return { status:'done', summary:nearbySummary(stored.query, stored.candidates), nearbyCard:stored };
      return { status:'failed', error:'已保存的餐厅清单无法核对，请重新查询。' };
    }
    return { status:'done', summary:action.result ?? '已执行，请查看先前记录' };
  }
  if (action.state === 'unknown' || action.state === 'failed') return { status:'failed', traceStatus:'incomplete', error:'未能核实上次手机任务的结果。请先核对手机页面，不会自动重跑。' };
  tools.actions.markUnknown(action.id);
  try {
    // Unlock waits and virtual-display black-screen handoffs resume on the native main screen so clicking
    // "继续这项任务" never loops back into a non-secure scrcpy virtual display. First attempts stay on the
    // background virtual display so they never interrupt an active phone call or foreground app.
    const useMainScreen = Boolean(
      (cp.screenResumeAttempt && scenario === 'nearby_restaurants')
      || cp.mainScreenResume === true,
    );
    const screen = useMainScreen
      ? { virtualDisplay: false, ...(cp.mainScreenResume === true ? { mainScreenResume: true as const } : {}) }
      : {};
    const liveLookup = !!tools.observeLiveLookup && !tools.guestTask && !writeAction && singleAppLookup(plan);
    const visionMode = cp.args?.visionMode === 'on_demand' || (cp.args?.visionMode !== 'always' && !writeAction && singleAppLookup(plan))
      ? { visionMode: 'on_demand' as const }
      : {};
    const result = await (opts.run ?? ((r) => runMobile(r, tools.log, tools.observeLiveLookup)))({
      ...opts, ...plan, ...privateRun, ...screen, ...visionMode,
      ...(liveLookup ? {liveLookup:true as const, timeoutSec:Math.min(LIVE_LOOKUP_SECONDS,opts.timeoutSec)} : {}),
      ...(writeAction === 'send_wechat_message' ? {preparingWrite:true as const, writeAction} : writeAction ? {preparingWrite:true as const} : {}), traceId: cp.traceId, requestId,
    });
    tools.reportHealth?.('phone', true);
    if (result.status==='device_busy') {
      tools.actions.retryUnstarted(action.id);
      return {status:'waiting_device',checkpoint:cp};
    }
    if (queueTarget && result.status === 'preview_ready' && !validQueueSnapshot(result.queue,queueTarget) && !noWaitAnswer(result.queue,queueTarget)) throw new Error('等位结果缺少对应门店及桌型证据');
    if (scenario === 'nearby_restaurants' && result.status === 'preview_ready') {
      const card = {query:cp.args.nearbyQuery.trim(), candidates:result.candidates};
      if (result.submitted !== false || !validNearbyCard(card)) throw new Error('尚未取得可展示的门店候选');
      tools.actions.commit(action.id, JSON.stringify(card));
      return {status:'done', summary:nearbySummary(card.query, card.candidates), nearbyCard:card};
    }
    result.scenario=scenario;
    if(result.status==='waiting_user') {
      if (result.waitReason === 'call_user') {
        tools.actions.fail(action.id, 'call_user');
        if (scenario !== 'generic_mobile' || (writeAction && writeAction !== 'send_wechat_message') || tools.guestTask || result.submitted) {
          return { status: 'failed', error: '该任务不支持普通查询追问。' };
        }
        const partialResult = result.partialResult || cp.partialResult || '';
        const prompt = (partialResult && !result.summary.includes(partialResult) ? partialResult + '\n' : '') + result.summary;
        return { status:'waiting_user', reason:'question', prompt, checkpoint:{
          ...cp, humanVerification:false, holdMobileQueue:false, waitReason:'call_user', waitPrompt:prompt, partialResult,
        }};
      }
      if (scenario==='nearby_restaurants' && result.waitReason==='screen_unlock' && !result.submitted) {
        tools.actions.fail(action.id, 'screen_unlock');
        return {status:'waiting_user', reason:'question', prompt:result.summary, checkpoint:{
          ...cp, humanVerification:false, waitReason:'screen_unlock', unlockBeforeLaunch:result.unlockBeforeLaunch===true,
          screenWaitDevice:opts.device, waitPrompt:result.summary,
        }};
      }
      if(result.waitReason==='private_input'||result.waitReason==='private_review'){
        tools.actions.fail(action.id,result.waitReason);
        cp.humanVerification=false;
        cp.waitReason=result.waitReason;
        cp.waitPrompt=PRIVATE_MOBILE_WAIT;
        return {status:'waiting_user',reason:'question',prompt:PRIVATE_MOBILE_WAIT,checkpoint:cp};
      }
      tools.actions.fail(action.id,result.waitReason ?? 'human_verification');
      cp.humanVerification=result.waitReason!=='manual_takeover';
      cp.waitReason=result.waitReason ?? 'human_verification';cp.waitPrompt=result.summary;
      if (result.handedOver === true) cp.mainScreenResume = true;
      cp.waitContext=buildWaitContext(result);
      return {status:'waiting_user',reason:'question',prompt:result.summary,checkpoint:cp};
    }
    const summary = formatMobileResult(result, false);
    if (result.status !== 'preview_ready') {
      tools.actions.fail(action.id, summary);
      return { status: 'failed', error: summary, traceStatus:result.status==='blocked'?'blocked':result.status==='incomplete'?'incomplete':'error' };
    }
    tools.actions.commit(action.id, summary);
    if (queueTarget && !takeTicket && !tools.guestTask && result.submitted===false && validQueueSnapshot(result.queue,queueTarget)) {
      tools.recordQueue?.(result.queue);
    }
    if (guestTicket) return {status:'done',summary:summary+'\n这是访客发起的任务，只查询等位，没有取号。'};
    if (takeTicket) {
      const q=result.queue!;
      if (q.ticketAvailability==='distance_limited') return {status:'done',summary:summary+'\n美团提示距离太远，现在不能取号，未取号。'};
      if (!q.ready) return {status:'done',summary:summary+'\n现在不能取号，未取号。'};
      cp.queuePreview=q;
      return ticketPhase(cp, tools, opts, goal, queueTarget!, requestId);
    }
    if (writeAction && tools.guestTask) {
      return { status: 'done', summary: summary + '\n这是访客发起的任务，只做只读查询，未执行写入操作。' };
    }
    if (writeAction && !tools.guestTask) {
      const snapshot:Preview = buildPreviewSnapshot(result.artifactDir, summary, writeAction, tools.now());
      snapshot.frameHash=frameHash(opts,snapshot,cp.traceId);
      snapshot.targetHash=previewTarget(cp,opts,snapshot);
      cp.previewResult=snapshot;
      return commitPhase(cp, tools, opts, goal, scenario as MobileRequest['scenario'], genericTarget, bookingTarget, writeAction, privateRun, requestId);
    }
    return { status: 'done', summary };
  } catch (e) {
    const diagnostic = (e as Error).message;
    tools.reportHealth?.('phone', false, diagnostic);
    tools.log(diagnostic);
    const error=diagnostic.split(/。?证据[:：]/)[0].replace('当前已离开目标应用，停止操作','未能读取目标应用页面，尚未查到门店信息').slice(0,300);
    // Preserve unknown: process failures can happen after a phone action.
    return { status: 'failed', error };
  }
}

/** Consent is the user's explicit takeTicket request itself: preview-verified, single-shot, and an unknown result is never auto-retried (no separate confirmation card). */
async function ticketPhase(cp: any, tools: WorkerTools, opts: MobileOptions, goal: string, queueTarget: QueueTarget, requestId?: string): Promise<WorkerOutcome> {
  const q=cp.queuePreview as QueueSnapshot;
  const plan = { goal, device: opts.device, mode: 'take_ticket' as const, scenario: 'meituan_queue' as const, queueTarget, tableType: q.tableType, peopleRange: q.peopleRange };
  const describe=`${q.restaurant}｜${q.partySize}人｜${q.tableType}（${q.peopleRange?.join('-')}人）｜刚才查到前面${q.ahead}桌，预计等待${q.eta ?? '未知'}`;
  tools.log(`取号：${describe}`);
  const action = tools.actions.prepare('mobile_queue_ticket', createHash('sha256').update(JSON.stringify(plan)).digest('hex'), plan);
  if (action.state === 'committed') return { status: 'done', summary: action.result ?? '已取号，请查看先前记录' };
  if (action.state === 'unknown' || action.state === 'failed') return { status:'failed', outcome:'unknown', traceStatus:'incomplete', error:'请先在美团或短信里核对是否已有排队号，不会自动再取。' };
  tools.actions.markUnknown(action.id);
  try {
    const result = await (opts.run ?? ((r) => runMobile(r, tools.log)))({ ...opts, ...plan, privateContext:tools.mobilePrivateContext, signal:tools.mobileSignal, ...(tools.guestTask?{allowedPackages:tools.guestApps??[]}:{}), traceId: cp.traceId, requestId });
    if (result.status==='device_busy') {
      tools.actions.retryUnstarted(action.id);
      return {status:'waiting_device',checkpoint:cp};
    }
    result.scenario='meituan_queue';
    const summary = formatMobileResult(result, false);
    if (result.status === 'ticket_taken') { tools.actions.commit(action.id, summary); return { status: 'done', summary }; }
    // Pressed without a readable number: stays unknown so nothing ever retries it.
    if (result.submitted) return {status:'failed', outcome:'unknown', traceStatus:'incomplete', error:summary};
    tools.actions.fail(action.id, summary);
    return { status: 'failed', error: summary, traceStatus: result.status==='blocked'?'blocked':'incomplete' };
  } catch (e) {
    tools.reportHealth?.('phone', false, (e as Error).message);
    tools.log((e as Error).message);
    return {status:'failed', outcome:'unknown', traceStatus:'incomplete', error:'取号结果不明，请查看美团短信或 App 里的排队记录。不会自动重试或取消。'};
  }
}

const RUN_DIR_RE = /^\d{4}-\d{2}-\d{2}T[\dTZ.-]+-[a-f0-9]{8}$/;
const FRAME_PNG_RE = /^(?:final|\d{3}-[a-z-]+)\.png$/;

function buildWaitContext(result: MobileResult): MobileWaitContext | undefined {
  if (result.waitReason === 'private_input' || result.waitReason === 'private_review') return undefined;
  const ctx: MobileWaitContext = {};
  if (result.pausedApp) ctx.pausedApp = result.pausedApp;
  if (result.pausedBarrier) ctx.pausedBarrier = result.pausedBarrier;
  if (result.visitedApps?.length) ctx.visitedApps = result.visitedApps;
  if (result.remainingApps?.length) ctx.remainingApps = result.remainingApps;
  try {
    if (result.artifactDir && existsSync(result.artifactDir) && !existsSync(join(result.artifactDir, PRIVATE_MOBILE_EVIDENCE))) {
      const dirName = basename(result.artifactDir);
      if (RUN_DIR_RE.test(dirName)) {
        const frames = readdirSync(result.artifactDir).filter((f) => FRAME_PNG_RE.test(f)).sort();
        const file = frames.includes('final.png') ? 'final.png' : frames.at(-1);
        if (file) {
          ctx.pausedRunDir = dirName;
          ctx.pausedScreenshotFile = file;
        }
      }
    }
  } catch {
    /* 忽略截图目录读取异常 */
  }
  return Object.keys(ctx).length ? ctx : undefined;
}

function buildPreviewSnapshot(artifactDir: string, summary: string, writeAction: MobileWriteAction, now: Date) {
  let runDirName: string | undefined;
  let screenshotFile: string | undefined;
  try {
    if (artifactDir && existsSync(artifactDir) && !existsSync(join(artifactDir, PRIVATE_MOBILE_EVIDENCE))) {
      const dirName = basename(artifactDir);
      if (RUN_DIR_RE.test(dirName)) runDirName = dirName;
      const frames = readdirSync(artifactDir).filter((f) => FRAME_PNG_RE.test(f)).sort();
      if (frames.includes('final.png')) screenshotFile = 'final.png';
      else if (frames.length) screenshotFile = frames.at(-1);
    }
  } catch {
    /* 忽略截图检查失败，仍允许进入文字确认卡 */
  }
  return {
    summary,
    artifactDir,
    ...(runDirName ? { runDirName } : {}),
    ...(screenshotFile ? { screenshotFile } : {}),
    writeAction,
    capturedAt: now.toISOString(),
  };
}

/** 统一两阶段受限写入协议（第二阶段）：预览截图核实后，主人非支付写入请求即授权、告知即执行；访客或 writeAuto=false 仍须本人审批。支付/密码永远由脚本层硬挡、留本人操作。 */
async function commitPhase(
  cp: any,
  tools: WorkerTools,
  opts: MobileOptions,
  goal: string,
  scenario: MobileRequest['scenario'],
  genericTarget: Pick<MobileRequest, 'expectedPackage' | 'currentApp' | 'appName' | 'privateFormOnly' | 'switchApps' | 'switchAppNames'>,
  bookingTarget: MobileRequest['bookingTarget'],
  writeAction: MobileWriteAction,
  privateRun: Pick<MobileRequest, 'privateContext' | 'signal' | 'allowedPackages'>,
  requestId?: string,
): Promise<WorkerOutcome> {
  const preview = cp.previewResult as Preview & {summary:string};
  if (preview.writeAction!==writeAction || preview.targetHash!==previewTarget(cp,opts,preview)) {
    return {status:'failed',traceStatus:'blocked',error:'操作目标已变化，旧预览不能用于这次操作。请重新发起并核对。'};
  }
  const commitPlan = {
    goal,
    device: opts.device,
    mode: 'commit_action' as const,
    writeAction,
    scenario,
    ...genericTarget,
    ...(bookingTarget ? { bookingTarget } : {}),
    previewSummary: preview.summary,
  };
  const approvalPlan={...commitPlan,previewHash:preview.targetHash};
  const actionLabel = writeActionLabel(writeAction);
  const boundary =
    writeAction === 'add_to_cart'
      ? '仅允许加入购物车，不结算、不提交订单、不付款'
      : writeAction === 'checkout_preview'
        ? '允许进入结算确认页，绝不提交订单、不付款'
        : writeAction === 'send_wechat_message'
          ? '仅允许向已核对的唯一微信联系人发送本条文字消息，不转账、不发红包、不发朋友圈'
          : '允许提交免付费预订，遇到定金或付费立即停止';
  // 主人非支付写入：明确请求即授权（对齐取号），预览核实后告知即执行；支付/密码仍由脚本层硬挡，访客或 writeAuto=false 仍人工审批。
  const auto = tools.autoApprove('mobile_task', commitPlan);
  if (!auto && (!cp.commitApprovalId || !tools.isApproved(cp.commitApprovalId, approvalPlan))) {
    cp.commitApprovalId = tools.requestApproval(`${actionLabel}确认（${boundary}）`, approvalPlan);
    return {
      status: 'waiting_user',
      reason: 'approval',
      approvalId: cp.commitApprovalId,
      prompt:
        `已完成页面核对：\n${preview.summary}\n\n` +
        `请确认是否${actionLabel}。${boundary}。最终付款密码留给你本人输入。`,
      checkpoint: cp,
    };
  }
  if (cp.humanVerification) {
    return { status: 'waiting_user', reason: 'question', prompt: cp.waitPrompt ?? '请先在手机上完成验证或登录，完成后回复“好了”。', checkpoint: cp };
  }
  const attempt = cp.humanResumeAttempt ? [commitPlan, cp.humanResumeAttempt] : commitPlan;
  if (!validWritePreview(cp,opts,cp.traceId)) {
    return {status:'failed',traceStatus:'blocked',error:'预览已失效，未执行这次操作。请重新核对。'};
  }
  const action = tools.actions.prepare('mobile_commit_action', createHash('sha256').update(JSON.stringify(attempt)).digest('hex'), commitPlan);
  if (action.state === 'committed') return { status: 'done', summary: action.result ?? '已执行受限写入操作，请查看先前记录' };
  if (action.state === 'unknown' || action.state === 'failed') {
    return {status:'failed', outcome:'unknown', traceStatus:'incomplete', error:'上次操作结果不明。请先在手机 App 里核对当前状态，不会自动重试。'};
  }
  // 主人非支付写入 auto-consent：预览复查通过、越过人工验证与幂等早退、确将执行时才告知（避免失效/验证场景先说“直接执行”再撤回）。
  if (auto && !cp.commitApprovalId) {
    cp.commitApprovalId = `auto_${createHash('sha1').update(JSON.stringify(approvalPlan)).digest('hex').slice(0, 12)}`;
    const tail = writeAction === 'send_wechat_message' ? '' : '最终付款密码仍留给你本人。';
    await tools.notify(`已核对预览，直接执行「${actionLabel}」：${boundary}。${preview.screenshotFile ? '工作台已附本次预览截图。' : ''}${tail}`);
  }
  tools.actions.markUnknown(action.id);
  try {
    const commitScreen = cp.mainScreenResume === true
      ? { virtualDisplay: false, mainScreenResume: true as const }
      : {};
    const result = await (opts.run ?? ((r) => runMobile(r, tools.log)))({ ...opts, ...commitPlan, ...privateRun, ...commitScreen, traceId: cp.traceId, requestId });
    tools.reportHealth?.('phone', true);
    // A checkout preview can already be on the confirmation screen. Adding or booking
    // needs an actual write receipt as well as the model's success flag.
    if (result.status==='action_completed' && (result.writeAction!==writeAction ||
        (writeAction!=='checkout_preview' && result.submitted!==true))) {
      return {status:'failed',outcome:'unknown',traceStatus:'incomplete',error:'没有收到与批准操作一致的执行回执，请在手机 App 里核对。不会自动重试。'};
    }
    if (result.submitted && result.status!=='action_completed') {
      return {status:'failed', outcome:'unknown', traceStatus:'incomplete', error:'已点击操作，结果不明。请在手机 App 里核对，不会自动重试。'};
    }
    if (result.status === 'device_busy') {
      tools.actions.retryUnstarted(action.id);
      return { status: 'waiting_device', checkpoint: cp };
    }
    if (result.status === 'waiting_user') {
      tools.actions.fail(action.id, result.waitReason ?? 'human_verification');
      cp.humanVerification = result.waitReason !== 'manual_takeover';
      cp.waitReason = result.waitReason ?? 'human_verification';
      cp.waitPrompt = result.summary;
      if (result.handedOver === true) cp.mainScreenResume = true;
      cp.waitContext = buildWaitContext(result);
      return { status: 'waiting_user', reason: 'question', prompt: result.summary, checkpoint: cp };
    }
    result.scenario = scenario;
    result.writeAction = writeAction;
    const summary = formatMobileResult(result, false);
    if (result.status === 'action_completed') {
      tools.actions.commit(action.id, summary);
      return { status: 'done', summary };
    }
    tools.actions.fail(action.id, summary);
    return { status: 'failed', error: summary, traceStatus: result.status === 'blocked' ? 'blocked' : 'incomplete' };
  } catch (e) {
    const diagnostic = (e as Error).message;
    tools.reportHealth?.('phone', false, diagnostic);
    tools.log(diagnostic);
    return {status:'failed', outcome:'unknown', traceStatus:'incomplete', error:'操作结果不明，请在手机 App 里核对当前状态。不会自动重试。'};
  }
}
