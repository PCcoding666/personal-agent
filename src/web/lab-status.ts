import type { App } from '../app.ts';
import type { Task } from '../core/types.ts';
import type { Guest } from '../control/access.ts';
import { availableFrame, validWritePreview, type Preview, type WriteCheckpoint } from '../control/mobile-preview.ts';
import { usesMobileNow } from '../control/service.ts';
import { formatCallTimer, getLivePortalCall, maskMobilePhones, type PortalCallLiveView } from '../plugins/workers/portal-realtime.ts';
import { taskDisplayState } from '../control/store.ts';
import { redact } from '../context/redact.ts';
import { isValidWriteAction, writeActionLabel, type MobileWaitContext } from '../mobile/runtime.ts';
import { isTaskDegradation } from '../router/live-intent.ts';
import { looksLikePrivateIdentity, privateInputNotice } from '../private/inbox.ts';

export const safeLabText = (text: unknown) => typeof text === 'string'
  ? (looksLikePrivateIdentity(text) ? privateInputNotice : redact(text)) : undefined;

const PROGRESS_SKIP = [
  /^运行事件[：:]/,
  /^尝试点击[：:]/,
  /^开始目标应用真机预览/,
  /^轨迹最慢阶段[：:]/,
  /^正在读取目标应用界面$/,
  /^目标应用界面读取完成$/,
  /^已恢复运行前的手机输入法$/,
  /^接续说明已写入/,
  /^\[/,
  /^(?:Error|TypeError|RangeError|SyntaxError|Traceback)\b/i,
];

const PROGRESS_PII = [
  /(?:^|[^\d])(?:\+?86[\s-]?)?1[3-9]\d[\s-]?\d{4}[\s-]?\d{4}(?:$|[^\d])/,
  /(?:^|[^\d])1[3-9]\d\*{3,6}\d{2,4}(?:$|[^\d])/,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
  /(?:^|[^\d])\d{16,19}(?:$|[^\d])/,
  /(?:手机号|手机号码|电话|联系电话|验证码|密码|身份证(?:号码|号)?|证件号码|护照号|银行卡号?|邮箱|电子邮件|收货地址|详细地址|门牌号)[\s:：=＝]+\S/u,
  /\bBearer\s+\S+/i,
  /(?:^|[\s:：])(?:\/(?:Users|home|private|var|tmp|etc)\/|[A-Za-z]:\\)/,
];

function scrubEnvSecrets(text: string): string {
  let out = text;
  for (const [key, value] of Object.entries(process.env)) {
    if (/KEY|TOKEN|SECRET|PASSWORD/i.test(key) && value && value.length >= 8) {
      out = out.split(value).join('[已脱敏]');
    }
  }
  return out;
}

/** Clean raw worker/mobile progress text into a short, safe single-line status, or undefined if internal/noisy/private. */
export function formatTaskProgress(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const compact = raw.replace(/\s+/g, ' ').trim();
  if (!compact) return undefined;
  const line = compact.startsWith('PA_PROGRESS ') ? compact.slice('PA_PROGRESS '.length).trim() : compact;
  if (!line || PROGRESS_SKIP.some(re => re.test(line))) return undefined;
  let normalized = line;
  if (/^已在手机后台虚拟屏\s+\d+\s+运行/.test(normalized)) normalized = '正在手机后台虚拟屏运行';
  else if (/^网络调试（adb）未连上/.test(normalized)) normalized = '改用手机主屏模式继续';
  else if (/^和手机的网络调试连接断了/.test(normalized)) normalized = '手机连接中断，正在重连后重试';
  else if (/被小米省电冻结了/.test(normalized)) normalized = '目标应用进程被冻结，改用手机主屏继续';
  if (looksLikePrivateIdentity(normalized) || PROGRESS_PII.some(re => re.test(normalized))) return undefined;
  const safe = scrubEnvSecrets(redact(normalized)).trim();
  if (!safe || /\[[^\]]*已脱敏\]/.test(safe)) {
    return undefined;
  }
  return safe.length > 60 ? safe.slice(0, 59) + '…' : safe;
}

export function latestTaskProgress(lines: readonly string[]): string | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const formatted = formatTaskProgress(lines[i]);
    if (formatted) return formatted;
  }
  return undefined;
}

export function latestRunnerProgress(logText: string): string | undefined {
  // Ignore an incomplete trailing chunk that has not been newline-terminated yet.
  const lines = logText.split('\n');
  if (!logText.endsWith('\n')) lines.pop();
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line.startsWith('PA_PROGRESS ')) continue;
    const formatted = formatTaskProgress(line);
    if (formatted) return formatted;
  }
  return undefined;
}

export function labTaskOrigin(app: App, taskId: string) {
  return app.store.db.prepare(`SELECT e.id,e.source FROM task_inbox i JOIN events e ON e.id=i.event_id
    JOIN tasks t ON t.id=i.task_id AND t.owner_id=e.owner_id
    WHERE i.task_id=? AND t.owner_id=? ORDER BY e.id LIMIT 1`).get(taskId, app.config.owner.id) as
    {id:number; source:string} | undefined;
}

function cleanList(list: unknown, limit: number) {
  return Array.isArray(list) ? list.map(v => safeLabText(typeof v === 'string' ? v.trim() : undefined))
    .filter((v): v is string => Boolean(v && v !== privateInputNotice)).slice(0, limit) : [];
}

// Recomputed immediately before an answer too. Two successive questions can share a millisecond.
export function labTaskWait(app: App, task: Task, guest?: Guest) {
  if (task.state !== 'waiting_user') return;
  const cp = task.checkpoint as {
    waitReason?: string; waitPrompt?: string; waitContext?: MobileWaitContext; humanVerification?: boolean;
    registrationChoices?: string[]; previewResult?: Preview; commitApprovalId?: string;
    subCheckpoint?: WriteCheckpoint;
  } | undefined;
  const reason = cp?.waitReason ?? (cp?.humanVerification ? 'human_verification' : task.waitingFor);
  const approvalId = task.waitingFor?.startsWith('approval:') ? task.waitingFor.slice('approval:'.length) : undefined;
  const approval = approvalId ? app.store.getApproval(approvalId) : undefined;
  const validApproval = approval?.owner_id === task.ownerId && approval.task_id === task.id && approval.state === 'pending'
    && approval.expires_at >= app.now().toISOString();
  const needsPrivate = ['private_input','private_review','private_fill','manual_profile'].includes(reason ?? '');
  const traceId=app.control.trace.lookup('task:'+task.id);
  const span=traceId ? app.store.db.prepare(`SELECT step_id,started_at FROM execution_trace
    WHERE trace_id=? AND category='user_wait' AND ended_at IS NULL ORDER BY rowid DESC LIMIT 1`).get(traceId):undefined;
  // Only use a prompt issued for this stage. A later question can follow an approval on the same task.
  const match=approvalId ? "json_extract(body,'$.approvalId')=? AND json_extract(body,'$.type')='approval_card'"
    : reason==='screen_unlock' ? "json_extract(body,'$.data.screenUnlockNotice')=1" : "json_extract(body,'$.type')='question'";
  const latest=needsPrivate?undefined:app.store.db.prepare(`SELECT id, json_extract(body,'$.text') AS text FROM messages
    WHERE owner_id=? AND created_at>=? AND json_valid(body) AND json_extract(body,'$.taskId')=?
    AND json_type(body,'$.waitReminder') IS NULL AND ${match} ORDER BY id DESC LIMIT 1`)
    .get(task.ownerId,span?.started_at??task.updatedAt,task.id,...(approvalId?[approvalId]:[]));
  const waitPrompt = needsPrivate ? (reason==='private_review'?'请在手机上核对资料。':privateInputNotice)
    : safeLabText(latest?.text ?? (approvalId ? approval?.summary : cp?.waitPrompt));
  const viewerCanAct = !guest || (guest.active && guest.perms.task && task.kind==='mobile_task' && app.control.access.guestOfTask(task.id)?.id===guest.id);
  const manual = reason === 'human_verification' || reason === 'manual_takeover';
  const canAnswer = viewerCanAct && task.waitingFor==='question' && !needsPrivate && reason!=='screen_unlock' && !(guest && manual);
  const choices = canAnswer && reason === 'registration_choice' ? cleanList(cp?.registrationChoices, 12) : [];
  const write = task.kind==='orchestrate' ? cp?.subCheckpoint : cp;
  const requiresPreview = Boolean(validApproval && (cp?.previewResult || write?.previewResult || write?.commitApprovalId));
  const preview = requiresPreview && !needsPrivate && !guest && write?.commitApprovalId===approvalId &&
    write && validWritePreview(write,app.config.mobile,traceId) ? write.previewResult : undefined;
  const actionLabel = isValidWriteAction(preview?.writeAction) ? writeActionLabel(preview.writeAction) : undefined;

  let pausedApp: string | undefined;
  let pausedBarrier: string | undefined;
  let visitedApps: string[] | undefined;
  let remainingApps: string[] | undefined;
  let waitImage: string | undefined;
  if (!approvalId && !needsPrivate && cp?.waitContext && typeof cp.waitContext === 'object') {
    const wc = cp.waitContext;
    const safeApp = safeLabText(typeof wc.pausedApp === 'string' ? wc.pausedApp.trim() : undefined);
    const safeBarrier = safeLabText(typeof wc.pausedBarrier === 'string' ? wc.pausedBarrier.trim() : undefined);
    if (safeApp && safeApp !== privateInputNotice) pausedApp = safeApp;
    if (safeBarrier && safeBarrier !== privateInputNotice) pausedBarrier = safeBarrier;
    const v = cleanList(wc.visitedApps, 8);
    const rem = cleanList(wc.remainingApps, 8);
    if (v.length) visitedApps = v;
    if (rem.length) remainingApps = rem;
    if ((!guest || (viewerCanAct && guest.perms.screen)) && availableFrame(app.config.mobile, wc.pausedRunDir, wc.pausedScreenshotFile, traceId, !!guest)) {
      waitImage = `/api/lab/evidence/${wc.pausedRunDir}/${wc.pausedScreenshotFile}`;
    }
  }
  // Never substitute a prior login/verification screenshot for a write approval.
  if (preview) {
    waitImage = `/api/lab/evidence/${preview.runDirName}/${preview.screenshotFile}`;
  }

  return {
    waitPrompt, waitReason:reason, approvalId:validApproval ? approvalId : undefined,
    canDecide: Boolean(validApproval && viewerCanAct && !(guest && requiresPreview)),
    ...(requiresPreview ? {requiresPreview, actionLabel, previewSummary:safeLabText(preview?.summary), capturedAt:preview?.capturedAt} : {}),
    ...(choices.length ? {waitChoices: choices} : {}),
    canAnswer, waitToken:canAnswer ? (span?.step_id ?? (latest ? 'message:'+latest.id : task.updatedAt)) : undefined,
    ...(pausedApp ? { pausedApp } : {}),
    ...(pausedBarrier ? { pausedBarrier } : {}),
    ...(visitedApps ? { visitedApps } : {}),
    ...(remainingApps ? { remainingApps } : {}),
    ...(waitImage ? { waitImage } : {}),
  };
}

const ACTIVE = new Set(['queued','running','waiting_user','waiting_event']);

/** 结束了的任务在工作台上的状态：失败里再分出被拦下（blocked）和未完成（incomplete）。 */
export function labEndState(app: App, t: Task): string {
  const display = taskDisplayState(app.store.db,t);
  if (display !== 'failed') return display;
  const traceId = app.control.trace.lookup(`task:${t.id}`);
  const worker = traceId ? app.store.db.prepare(
    "SELECT status FROM execution_trace WHERE trace_id=? AND name='worker' ORDER BY started_at DESC,rowid DESC LIMIT 1").get(traceId) as {status?:string}|undefined : undefined;
  return ['blocked','incomplete'].includes(worker?.status ?? '') ? worker!.status! : t.state;
}

type ChatEntry = {
  id:string; at:string; role:string; text?:string; status?:string; imported:boolean; taskId?:string;
};
type WorkItem = {
  id:string; kind:string; state:string; sessionId?:string; originEventId?:number; canAnswer?:boolean; canCancel?:boolean;
};

// Keep a single stable card after the last instruction for its task, including inline answers.
function makeTimeline(messages: ChatEntry[], tasks: WorkItem[], requests: WorkItem[], sessionId: string) {
  const tasksById=new Map(tasks.map(t=>[t.id,t]));
  const requestsByEvent=new Map(requests.map(r=>[r.originEventId,r]));
  const taskReplies=new Map<string,ChatEntry[]>();
  const anchors=new Map<string,ChatEntry>();
  for(const message of messages){
    if(!message.taskId || !tasksById.has(message.taskId))continue;
    if(message.role==='user'){
      anchors.set(message.taskId,message);
    } else {
      const replies=taskReplies.get(message.taskId)??[];
      replies.push(message);taskReplies.set(message.taskId,replies);
    }
  }
  const timeline=[];
  for(const message of messages){
    if(message.role==='assistant' && message.taskId && anchors.has(message.taskId))continue;
    timeline.push({kind:'message',key:message.id,message});
    if(message.role!=='user')continue;
    const eventId=message.id.startsWith('e')?Number(message.id.slice(1)):NaN;
    const task=message.taskId && anchors.get(message.taskId)===message ? tasksById.get(message.taskId) : undefined;
    const work=task??(Number.isFinite(eventId)?requestsByEvent.get(eventId):undefined);
    if(!work)continue;
    const imported=message.imported||work.sessionId!==sessionId;
    timeline.push({kind:work.kind,key:'work:e'+(work.originEventId??eventId),task:work,imported,
      messages:task ? taskReplies.get(task.id)??[] : [],canCancel:!imported&&!!work.canCancel,canAnswer:!imported&&!!work.canAnswer});
  }
  return timeline;
}

function projectLiveCall(t: Task, state: string, nowIso: string, guest?: Guest): PortalCallLiveView | undefined {
  if (guest || t.kind !== 'phone_call') return undefined;
  if (state !== 'running' && state !== 'waiting_event' && state !== 'stopping') return undefined;
  const cp = t.checkpoint as {
    callId?: string;
    startedAt?: string;
    plan?: { phone?: string; callee?: string; restaurant?: string };
  } | undefined;
  const live = getLivePortalCall(t.id, cp?.callId, 16);
  if (live) {
    const safeLines = live.lines
      .map((line) => {
        const cleaned = safeLabText(maskMobilePhones(line.text));
        if (!cleaned || cleaned === privateInputNotice) return undefined;
        return { ...line, text: cleaned };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x));
    return {
      ...live,
      callee: safeLabText(live.callee),
      phone: live.phone ? safeLabText(maskMobilePhones(live.phone)) : undefined,
      statusText: safeLabText(live.statusText) ?? `通话中 ${live.timer}`,
      lines: safeLines,
    };
  }
  if (!cp?.callId) return undefined;
  const startedMs = cp.startedAt ? Date.parse(cp.startedAt) : Date.parse(t.updatedAt);
  const durationSec = Number.isFinite(startedMs) ? Math.max(0, Math.round((Date.parse(nowIso) - startedMs) / 1000)) : 0;
  const timer = formatCallTimer(durationSec);
  return {
    callId: cp.callId,
    state: 'active',
    startedAt: cp.startedAt ?? t.updatedAt,
    durationSec,
    timer,
    callee: safeLabText(cp.plan?.callee ?? cp.plan?.restaurant),
    phone: cp.plan?.phone ? safeLabText(maskMobilePhones(cp.plan.phone)) : undefined,
    dtmfSent: [],
    lines: [],
    statusText: `通话中 ${timer}`,
  };
}

// State is grounded in live controller ownership, not unfinished historical spans.
export function labStatus(app:App, sessionId:string, sessionTaskIds:Set<string>, phone:any, runs:any[], messages: ChatEntry[] = [], guest?: Guest) {
  const db=app.store.db, now=app.now().toISOString(), owner=app.config.owner.id;
  const workers=new Set(app.control.activeWorkerTaskIds());
  const mobileQueue=app.control.mobileQueuePositions();
  const steps=new Map<string,any[]>();
  const mapStep=(r:any)=>r ? ({id:r.step_id,traceId:r.trace_id,name:r.name,phase:r.category,at:r.started_at,endedAt:r.ended_at,status:r.status,attempt:r.attempt,durationMs:r.duration_ms,reason:r.reason_code}) : undefined;
  const getSteps=(traceId?:string):any[]=>{
    if(!traceId)return [];
    if(!steps.has(traceId))steps.set(traceId,(db.prepare('SELECT * FROM execution_trace WHERE trace_id=? ORDER BY started_at,rowid').all(traceId) as any[]).map(mapStep));
    return steps.get(traceId)!;
  };
  const describeTask=(t:Task)=>{
    const traceId=app.control.trace.lookup(`task:${t.id}`), live=workers.has(t.id);
    const needsStep=live || ['waiting_user','queued'].includes(t.state);
    const trace=needsStep?getSteps(traceId):[];
    const worker=needsStep?trace.findLast(r=>r.name==='worker'):traceId?mapStep(db.prepare(
      "SELECT * FROM execution_trace WHERE trace_id=? AND name='worker' ORDER BY started_at DESC,rowid DESC LIMIT 1"
    ).get(traceId)):undefined;
    const wait=trace.findLast(r=>r.phase==='user_wait'&&!r.endedAt);
    const queue=t.state==='queued' ? trace.findLast(r=>r.name==='device_queue'&&!r.endedAt) : undefined;
    const currentRun=live&&worker ? runs.findLast(r=>r.traceId===traceId&&Date.parse(r.startedAt)>=Date.parse(worker.at)) : undefined;
    const child=currentRun?.status==='running' ? currentRun.steps.findLast((r:any)=>r.status==='running'&&!['execute','agent_run'].includes(r.name)) : undefined;
    const lookupStep=live&&worker ? trace.findLast(r=>r.phase==='public_lookup'&&!r.endedAt&&r.at>=worker.at) : undefined;
    const origin=labTaskOrigin(app,t.id), source=origin?.source;
    // A removed conversation no longer accepts answers; its task is reached through the trace page.
    const session=source?.startsWith('lab:')?source.slice(4):undefined;
    const local=session&&db.prepare('SELECT 1 FROM lab_sessions WHERE id=?').get(session)?session:undefined;
    const waiting=labTaskWait(app,t,guest);
    // A terminal outcome can already be persisted while its worker awaits delivery.
    const display=taskDisplayState(db,t);
    const state=t.state==='cancelled'&&live&&!t.outcome?'stopping':t.state==='running'&&!live?'interrupted':
      display==='failed'&&['blocked','incomplete'].includes(worker?.status)?worker.status:display;
    const activeRun=currentRun?.status==='running'?currentRun:undefined;
    const anyProtectedRun=live&&worker ? runs.some(r=>r.traceId===traceId&&Date.parse(r.startedAt)>=Date.parse(worker.at)&&r.protected===true) : false;
    const hideProgress=anyProtectedRun||currentRun?.protected===true||(usesMobileNow(t)&&phone?.privateProfile===true);
    const liveCall=projectLiveCall(t,state,now,guest);
    let progress:string|undefined;
    if(liveCall){
      const latestLine=liveCall.lines.at(-1);
      const roleTag=latestLine?.role==='ai'?'AI':latestLine?.role==='callee'?'对方':'系统';
      const raw=latestLine?`${liveCall.statusText} · ${roleTag}：${latestLine.text}`:liveCall.statusText;
      progress=raw.length>64?raw.slice(0,63)+'…':raw;
    }else if((state==='running'||state==='stopping'||(state==='waiting_event'&&t.kind==='phone_call'))&&!hideProgress){
      progress=activeRun?.progress??latestTaskProgress(app.control.taskProgressLogs(t.id));
    }
    const stepCount=(state==='running'||state==='stopping')&&!hideProgress&&typeof activeRun?.stepCount==='number'&&activeRun.stepCount>0
      ?activeRun.stepCount:undefined;
    const rawDegradation=(t.checkpoint as {degradation?:unknown}|undefined)?.degradation;
    const degradation=isTaskDegradation(rawDegradation)?rawDegradation:undefined;
    return {id:t.id,kind:'task',taskKind:t.kind,title:safeLabText(t.title),state,rawState:t.state,sessionId:local,source:session?'lab':source??'system',
      originEventId:origin?.id,requestId:t.requestId,traceId,startedAt:t.createdAt,updatedAt:t.updatedAt,
      ...(degradation?{degradedFrom:degradation.from,degradedReason:degradation.reason}:{}),
      step:state==='running'?(child??lookupStep??worker):t.state==='waiting_user'?wait:queue,
      ...(progress?{progress}:{}),...(stepCount?{stepCount}:{}),...(liveCall?{liveCall}:{}),
      queuePosition:mobileQueue.get(t.id),waitingSince:t.state==='waiting_user'?(wait?.at??t.updatedAt):undefined,
      ...waiting,waitingFor:t.waitingFor,waitReason:waiting?.waitReason??t.waitingFor,canAnswer:!!local&&!!waiting?.canAnswer,
      canCheckStop:!!local&&!guest&&state==='stop_pending',
      canCancel:!!local&&(ACTIVE.has(t.state)||(!guest&&t.state==='cancelled'&&t.outcome==='stop_pending'&&(t.kind==='phone_call'||(t.kind==='orchestrate'&&(t.checkpoint as any)?.activeTool==='phone_call')))),
      canDismiss:!guest&&!local&&t.state==='waiting_user',reason:worker?.reason,result:safeLabText(t.result)};
  };
  // Global badges only need active work. Terminal history is read for the selected session.
  const tasks=new Map([...app.store.activeTasks(owner),...app.store.pendingStops(owner)].map(t=>[t.id,t]));
  for(const id of new Set([...workers,...sessionTaskIds]))if(!tasks.has(id)){
    const t=app.store.getTask(id);
    if(t?.ownerId===owner)tasks.set(id,t);
  }
  const described=[...tasks.values()].map(describeTask);
  const activity:any[]=described.filter(t=>ACTIVE.has(t.state)||t.state==='stopping'||t.state==='interrupted'||t.state==='stop_pending');
  const requests=[];
  for(const active of app.control.activeRequests()) {
    const e=db.prepare('SELECT * FROM events WHERE id=? AND owner_id=?').get(active.eventId,owner) as any;
    if(!e||e.task_id)continue;
    const traceId=app.control.trace.lookup(`event:${e.id}`),trace=getSteps(traceId);
    const step=trace.findLast(r=>!r.endedAt&&r.status==='running');
    const request={id:`event:${e.id}`,originEventId:Number(e.id),requestId:typeof e.request_id==='string'?e.request_id:undefined,kind:'request',title:safeLabText(JSON.parse(e.body).text)?.slice(0,120),state:active.state,
      sessionId:e.source.startsWith('lab:')?e.source.slice(4):undefined,source:e.source.startsWith('lab:')?'lab':e.source,
      traceId,startedAt:e.received_at,updatedAt:step?.at??e.received_at,step};
    requests.push(request);activity.push(request);
  }
  const rank=(state:string)=>({stop_pending:-1,running:0,stopping:0,routing:1,queued:2,waiting_user:3,interrupted:3,waiting_event:4}[state]??5);
  activity.sort((a,b)=>rank(a.state)-rank(b.state)||a.startedAt.localeCompare(b.startedAt));
  const latest=(name:string)=>mapStep(db.prepare('SELECT * FROM execution_trace WHERE name=? AND ended_at IS NOT NULL ORDER BY ended_at DESC,rowid DESC LIMIT 1').get(name));
  const lastRoute=latest('route');
  const ownTasks=described.filter(t=>sessionTaskIds.has(t.id)).sort((a,b)=>a.startedAt.localeCompare(b.startedAt)||(a.originEventId??0)-(b.originEventId??0));
  const inbox=described.filter(t=>t.state==='waiting_user' && (!t.waitingFor?.startsWith('approval:') || t.approvalId))
    .sort((a,b)=>(a.waitingSince??a.updatedAt).localeCompare(b.waitingSince??b.updatedAt));
  const counts={routing:activity.filter(a=>a.state==='routing').length,executing:activity.filter(a=>a.state==='running'||a.state==='stopping').length,
    queued:activity.filter(a=>a.state==='queued').length,waiting:inbox.length,watching:activity.filter(a=>a.state==='waiting_event'||a.state==='stop_pending').length};
  return {timeline:makeTimeline(messages,ownTasks,requests,sessionId),inbox,activity:activity.filter(a=>a.sessionId===sessionId),
    latestTask:ownTasks.at(-1),system:{at:now,uptimeSec:Math.floor(process.uptime()),
    channel:{localOnly:true,weixinEnabled:app.ctx.sources.has('weixin')},counts,activity,
    router:{name:app.routerName,state:counts.routing?'running':lastRoute?.status==='error'?'error':'idle',last:lastRoute},
    worker:{runtime:app.config.worker.runtime,model:app.config.mobile.model||app.config.worker.model,mobileEnabled:app.config.mobile.enabled,
      state:counts.executing?'running':'idle',last:latest('worker')},
    result:{last:latest('result_send')},phone}};
}
