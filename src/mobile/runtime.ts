import { nearbySummary, validNearbyQuery, validNearbyCandidates, type NearbyCandidate } from './nearby.ts';
import { parseJsonlRows, readArtifactJson, readArtifactText } from './artifacts.ts';
import { lastMacWake, MAC_SLEPT } from './mac-power.ts';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isRequestId, newRequestId } from '../control/trace.ts';
import { StringDecoder } from 'node:string_decoder';
import { getMobileWarmPool, isWarmStandbyEligible, killProcessGroup } from './warm-worker.ts';

export const SCENARIO_PACKAGE:Record<string,string>={nearby_restaurants:'com.sankuai.meituan',meituan_booking:'com.sankuai.meituan',meituan_queue:'com.sankuai.meituan',meituan_waima:'com.sankuai.meituan',
  dianping_booking:'com.dianping.v1',taobao_water:'com.taobao.taobao',event_registration:'com.android.chrome'};

export interface MobileOptions {
  enabled: boolean;
  device: string;
  python: string;
  model: string;
  apiBase: string;
  apiKeyEnv: string;
  maxSteps: number;
  /** Only 35-step cross-app previews can earn additional turns. */
  dynamicSteps?: boolean;
  timeoutSec: number;
  artifactsDir: string;
  tokenFile?: string;
  /** Generic phone tasks: send the model a screenshot with every step. The model must accept images (e.g. qwen4-max). */
  vision?: boolean;
  /** Optional vision throttling: 'on_demand' skips uploading screenshots on text-rich initial navigation steps. */
  visionMode?: 'always' | 'on_demand';
  /** Run the app on a hidden display so the main screen stays free and a locked phone still works.
   * Supports either Portal pa5 on-device uid 2000 virtual display (no ADB) or legacy ADB scrcpy. */
  virtualDisplay?: boolean;
  /** 'portal' forces pa5 single-APK HTTP virtual display without ADB; 'adb' forces legacy ADB; 'auto' picks portal when no ADB serial is configured. */
  virtualDisplayBackend?: 'auto' | 'adb' | 'portal';
  /** adb address of the same phone over the network, e.g. 100.86.1.119:5555. Falls back to the Portal when unreachable. */
  adbSerial?: string;
  /** With a Portal URL, prefer this exact USB phone and verify the network ADB peer against it. */
  usbSerial?: string;
  /** Every 3 minutes the service checks the phone (Portal, network adb, accessibility, battery whitelist) and messages
   * the owner when something breaks or recovers. On by default for a wireless Portal; false turns it off. */
  healthCheck?: boolean;
  /** Maintain a single-use prewarmed Python standby worker to skip repeated 2,400+ module imports on read-only runs.
   * Private form fills and high-risk writes always bypass the warm pool. */
  warmWorker?: boolean;
  controlFile?: string;
  run?: (request: MobileRequest) => Promise<MobileResult>;
}
export type MobileWriteAction = 'add_to_cart' | 'checkout_preview' | 'free_booking' | 'send_wechat_message';
export const VALID_WRITE_ACTIONS: readonly MobileWriteAction[] = ['add_to_cart', 'checkout_preview', 'free_booking', 'send_wechat_message'];

export function isValidWriteAction(value: unknown): value is MobileWriteAction {
  return typeof value === 'string' && (VALID_WRITE_ACTIONS as readonly string[]).includes(value);
}

export function writeActionLabel(action: MobileWriteAction): string {
  switch (action) {
    case 'add_to_cart': return '加入购物车';
    case 'checkout_preview': return '停在结算确认页';
    case 'free_booking': return '提交免付费预订';
    case 'send_wechat_message': return '发送微信消息';
  }
}

export interface MobileRequest extends Omit<MobileOptions, 'run'> {
  liveLookup?: true;
  mainScreenResume?: true;
  /** 虚拟屏里的附近查询重试不能在连接中断后接管主屏。 */
  requireVirtualDisplay?: boolean;
  traceId?: string;
  requestId?: string;
  goal: string;
  preparingWrite?: true;
  mode: 'preview' | 'doctor' | 'take_ticket' | 'commit_action';
  writeAction?: MobileWriteAction;
  nearbyQuery?: string;
  scenario?: 'nearby_restaurants' | 'meituan_booking' | 'dianping_booking' | 'taobao_water' | 'meituan_queue' | 'meituan_waima' | 'event_registration' | 'generic_mobile';
  expectedPackage?: string;
  /** Packages a cross-app generic task may switch between (the worker exposes switch_app when there are two or more). */
  switchApps?: string[];
  /** App display names a cross-app generic task may switch between (resolved on the phone against installed apps). */
  switchAppNames?: string[];
  /** 访客任务的应用白名单：设了以后，手机端只允许绑定名单里的包。 */
  allowedPackages?: string[];
  currentApp?: true;
  appName?: string;
  privateFormOnly?: true;
  privateViewOnly?: true;
  /** Eval-open benchmark runs: the case's own writes are allowed; money/dispatch/account-destruction stay blocked. */
  evalOpenWrites?: true;
  /** Supplied by the authenticated host, never by routed task args. */
  privateContext?: MobilePrivateContext;
  signal?: AbortSignal;
  registrationTarget?: { url: string; ticket?: string; resume?: boolean; registrationTab?: { id: string; key: string } };
  orderTarget?: {product?:string;quantity?:number;privateDelivery?:true};
  queueTarget?: QueueTarget;
  bookingTarget?: {restaurantQuery:string;partySize?:number;time?:string;date?:string};
  verifyRestaurant?: boolean;
}
export interface MobilePrivateContext { owner: string; taskId: string }

export function validAndroidPackage(value: unknown): value is string {
  return typeof value==='string'&&value.length<=255&&/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/i.test(value);
}
export function validAppName(value: unknown): value is string {
  return typeof value==='string'&&value.length>0&&value.length<=100&&value.trim()===value&&!/[\p{Cc}]/u.test(value);
}

export const PRIVATE_MOBILE_WAIT = '手机页面正在处理私密资料。请按 Mac 上的 PA 私密填写窗口或手机界面提示操作。PA 会在受保护的页面清除后恢复其他手机任务。';
export const PRIVATE_MOBILE_FILLED = '已在目标应用填入并核对所需的私密资料。请在手机上查看表单。';
export const PRIVATE_MOBILE_EVIDENCE = 'private-evidence';
export function requestsPrivateViewOnly(goal:string){
  return /(?:不要|不用|无需|禁止|先别)(?:自动)?(?:填写|填入|输入)(?:个人资料|私密资料|实名资料|表单)|只(?:查看|看|预览)(?:表单|填写界面)/u.test(goal);
}

export function publicWaimaTarget(target:unknown):MobileRequest['orderTarget']{
  if(!target||typeof target!=='object')return;
  const fields=target as Record<string,unknown>;
  const product=typeof fields.product==='string'&&fields.product.trim().length<=140&&!/[\p{Cc}]/u.test(fields.product)
    ?fields.product.trim():undefined;
  const quantity=typeof fields.quantity==='number'&&Number.isInteger(fields.quantity)&&fields.quantity>=1&&fields.quantity<=30?fields.quantity:undefined;
  const privateDelivery=fields.privateDelivery===true||['address','room','contactName','contactPhone'].some(key=>Boolean(fields[key]));
  return {product,quantity,privateDelivery:privateDelivery?true:undefined};
}
export interface QueueTarget { restaurant: string; partySize: number }
export interface TicketSnapshot { taken: boolean; number: string | null; ahead: number | null; restaurant: string; partySize: number }
export function normalizeBookingTarget(target:MobileRequest['bookingTarget'],goal:string,createdAt:string):MobileRequest['bookingTarget'] {
  if(!target)return target;
  const value={...target};
  const relative=value.date?.match(/^(今天|明天|后天|今晚|明晚)$/)?.[0] ?? (!value.date?goal.match(/后天|明天|明晚|今天|今晚/)?.[0]:undefined);
  if(relative){
    const offset=/后天/.test(relative)?2:/明天|明晚/.test(relative)?1:0;
    value.date=new Date(Date.parse(createdAt)+8*3600_000+offset*86400_000).toISOString().slice(0,10);
  }
  if(value.date&&(!/^\d{4}-\d{2}-\d{2}$/.test(value.date)||new Date(value.date+'T00:00:00Z').toISOString().slice(0,10)!==value.date))throw Error('订位日期无效');
  return value;
}
export interface QueueSnapshot extends QueueTarget {
  ready: boolean;
  status: 'available' | 'unavailable' | 'closed' | 'open' | 'incomplete' | 'blocked';
  tableType: string | null;
  peopleRange: [number, number] | null;
  ahead: number | null;
  eta: string | null;
  submitted: false;
  ticketAvailability?: 'distance_limited' | 'not_queueing' | 'unknown';
  /** not_queueing: the queue page says no one is waiting; shop_closed: the shop page shows it is not open now;
   *  no_queue_entry: the shop is open and its page offers no online queue. */
  reasonCode?: string;
  businessStatus?: string;
  hours?: string;
  queueEntry?: boolean;
}
export function normalizeQueueTarget(target: any): QueueTarget {
  if (typeof target?.restaurant !== 'string' || !target.restaurant.trim() || target.restaurant.length > 100 || /[\r\n]/.test(target.restaurant)) throw new Error('请提供要查询的具体门店名称');
  const partySize = target.partySize ?? 4;
  if (!Number.isInteger(partySize) || partySize < 1 || partySize > 30) throw new Error('等位人数必须为1–30');
  return { restaurant: target.restaurant.trim(), partySize };
}
export function parseQueueArgs(words: string[]): {goal: string; queueTarget: QueueTarget} {
  const parts=[...words];
  const take=(flag:string) => {const i=parts.indexOf(flag); return i < 0 ? undefined : parts.splice(i,2)[1];};
  const restaurant=take('--restaurant');
  const party=take('--party-size');
  if (parts.some(p=>p.startsWith('--'))) throw new Error('等位参数无效');
  return {goal:parts.join(' ').trim() || '只读查询当前等位信息',queueTarget:normalizeQueueTarget({restaurant,partySize:party === undefined ? 4 : Number(party)})};
}
export interface MobileWaitContext {
  pausedApp?: string;
  pausedBarrier?: string;
  visitedApps?: string[];
  remainingApps?: string[];
  pausedRunDir?: string;
  pausedScreenshotFile?: string;
}

export interface MobileResult {
  transport?: 'usb' | 'network_adb' | 'portal';
  startupMode?: 'warm_standby' | 'cold_spawn' | 'fallback_cold';
  handedOver?: boolean;
  status: 'preview_ready' | 'action_completed' | 'incomplete' | 'blocked' | 'error' | 'ready' | 'waiting_user' | 'ticket_taken' | 'device_busy';
  summary: string;
  artifactDir: string;
  requestId?: string;
  steps: number;
  device: string;
  model: string;
  /** true only for an approved take_ticket or commit_action run that pressed the target button. */
  submitted: boolean;
  writeAction?: MobileWriteAction;
  ticket?: TicketSnapshot;
  scenario?: MobileRequest['scenario'];
  candidates?: NearbyCandidate[];
  queue?: QueueSnapshot;
  trajectorySummary?: string;
  registrationChoices?: string[];
  registrationTab?: { id: string; key: string };
  unlockBeforeLaunch?: boolean;
  partialResult?: string;
  waitReason?: 'call_user' | 'screen_unlock' | 'human_verification' | 'manual_takeover' | 'registration_choice' | 'registration_form' | 'private_input' | 'private_review';
  privateOutcome?: 'filled';
  pausedApp?: string;
  pausedBarrier?: string;
  visitedApps?: string[];
  remainingApps?: string[];
}

// A preview write signal must survive missing or redacted result files.
export class PreviewSubmissionError extends Error {
  readonly artifactDir: string;
  readonly submitted: boolean;
  readonly steps: number;
  constructor(dir: string, submitted: boolean, steps: number) {
    super('预览检测到可能已发布或提交，请核对目标应用，禁止自动重试。');
    this.artifactDir = dir;
    this.submitted = submitted;
    this.steps = Number.isSafeInteger(steps) && steps >= 0 ? steps : 0;
  }
}

export function adaptivePreview(request: MobileRequest): boolean {
  return request.dynamicSteps !== false && request.maxSteps === 35 && request.mode === 'preview'
    && request.scenario === 'generic_mobile' && !request.privateFormOnly && !request.writeAction
    && (!!request.switchApps?.length || !!request.switchAppNames?.length);
}

export async function runMobile(request: MobileRequest, progress?: (text: string) => void,
                                observeLiveLookup?: (read: () => string) => void): Promise<MobileResult> {
  if (!request.device) throw new Error('未选择手机，请配置 mobile.device 或使用 --device');
  if (!Number.isInteger(request.maxSteps) || request.maxSteps < 1 || request.maxSteps > 80) throw new Error('mobile.maxSteps 必须为 1–80');
  if (!Number.isFinite(request.timeoutSec) || request.timeoutSec < 10 || request.timeoutSec > 1800) throw new Error('mobile.timeoutSec 必须为 10–1800');
  if (request.scenario === 'nearby_restaurants' && !validNearbyQuery(request.nearbyQuery)) throw new Error('缺少有效的附近餐厅搜索关键词');
  if (request.scenario && !['nearby_restaurants', 'meituan_booking', 'dianping_booking', 'taobao_water', 'meituan_queue', 'meituan_waima', 'event_registration', 'generic_mobile'].includes(request.scenario)) throw new Error('不支持的手机测试场景');
  if(request.expectedPackage!==undefined&&!validAndroidPackage(request.expectedPackage))throw new Error('手机目标应用包名无效');
  if(request.allowedPackages!==undefined&&(!Array.isArray(request.allowedPackages)||!request.allowedPackages.every(validAndroidPackage)))throw new Error('应用白名单无效');
  if(request.allowedPackages&&request.switchApps?.some(p=>!request.allowedPackages!.includes(p)))throw new Error('这个邀请码不能使用该应用。');
  if(request.switchApps!==undefined&&(!Array.isArray(request.switchApps)||!request.switchApps.every(validAndroidPackage)))throw new Error('可切换的应用包名无效');
  if(request.switchAppNames!==undefined&&(!Array.isArray(request.switchAppNames)||request.switchAppNames.length===0||request.switchAppNames.length>6||!request.switchAppNames.every(validAppName)))throw new Error('可切换的应用名称无效');
  if(request.appName!==undefined&&!validAppName(request.appName))throw new Error('目标应用名称无效');
  if(request.scenario==='generic_mobile'&&((!request.expectedPackage&&!request.appName&&request.currentApp!==true)||
    ((request.expectedPackage||request.appName)&&request.currentApp===true)))throw new Error('请指定目标应用，或明确使用手机当前应用。');
  if(request.privateFormOnly!==undefined&&(request.privateFormOnly!==true||request.scenario!=='generic_mobile'))throw new Error('私密填写模式必须指定目标应用。');
  if(request.mode==='commit_action'&&(!isValidWriteAction(request.writeAction)||request.privateFormOnly===true))throw new Error('受限写入模式参数无效');
  if(request.writeAction!==undefined&&!isValidWriteAction(request.writeAction))throw new Error('不支持的写入操作类型');
  if(request.privateContext&&(!/^[0-9a-f]{64}$/.test(request.privateContext.owner)||
    !/^task_[a-z0-9]+$/i.test(request.privateContext.taskId)))throw new Error('私密处理任务上下文无效');
  if(request.signal?.aborted)throw new Error('手机任务已取消');
  if (request.scenario === 'meituan_queue') request = {...request,queueTarget:normalizeQueueTarget(request.queueTarget)};
  if (request.mode === 'take_ticket' && request.scenario !== 'meituan_queue') throw new Error('只有美团排队场景可以取号');
  const secrets = Object.entries(process.env).filter(([key,value]) => /KEY|TOKEN|SECRET|PASSWORD/i.test(key) && value && value.length >= 8).map(([,value])=>value!);
  if (request.tokenFile) secrets.push(readFileSync(resolve(request.tokenFile), 'utf8').trim());
  const redact = (s: string) => secrets.filter(Boolean).reduce((v, secret) => v.split(secret).join('[REDACTED]'), s);
  const artifactDir = resolve(request.artifactsDir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`);
  mkdirSync(artifactDir, { recursive: true, mode: 0o700 });
  const {privateContext,signal,orderTarget,...ordinaryRequest}=request;
  const controlFile=resolve(request.controlFile ?? join(request.artifactsDir,'..','control.json'));
  const holdFile=join(dirname(controlFile),'private-fill.json');
  const cancelFile=join(artifactDir,'cancel.json');
  const requestId = isRequestId(request.requestId) ? request.requestId : newRequestId();
  const dynamicSteps = adaptivePreview(request);
  const publicPayload={...ordinaryRequest,dynamicSteps,controlFile,artifactDir,runId:request.traceId ?? randomUUID(),requestId,
    privateViewOnly:request.privateViewOnly===true||requestsPrivateViewOnly(request.goal)?true:undefined,
    ...(request.scenario==='meituan_waima'?{goal:'为歪马送酒准备购物车，结算前停止。',orderTarget:publicWaimaTarget(orderTarget)}:{})};
  const protectedContext=privateContext&&{owner:privateContext.owner,taskId:privateContext.taskId,
    holdFile,cancelFile,brokerPath:resolve('data/private-bin/pa-profile')};
  const payload={...publicPayload,privateContext:protectedContext};
  writeFileSync(join(artifactDir, 'request.json'), JSON.stringify(publicPayload, null, 2), { mode: 0o600 });
  const warmPool = getMobileWarmPool();
  const warmSpec = { python: request.python, apiKeyEnv: request.apiKeyEnv };
  const eligibility = isWarmStandbyEligible(request);
  let preclaimedChild: ChildProcess | undefined;
  let preclaimedImportMs: number | undefined;
  let startupMode: 'warm_standby' | 'cold_spawn' | 'fallback_cold' = 'cold_spawn';
  if (eligibility.eligible && (request.warmWorker === true || warmPool.hasSlot(warmSpec))) {
    const claimed = await warmPool.claim(warmSpec, {
      autoReplenish: request.warmWorker === true ? true : undefined,
    });
    if (claimed.usedWarm && claimed.child && claimed.child.exitCode === null && !claimed.child.killed && claimed.child.stdin?.writable) {
      preclaimedChild = claimed.child;
      preclaimedImportMs = claimed.importMs;
      startupMode = 'warm_standby';
    } else if (claimed.fallbackReason) {
      progress?.(claimed.fallbackReason);
      startupMode = 'fallback_cold';
    }
  }
  if (request.signal?.aborted) {
    if (preclaimedChild) killProcessGroup(preclaimedChild, 'SIGKILL');
    throw new Error('手机任务已取消');
  }
  return new Promise((accept, reject) => {
    const processGroup=process.platform!=='win32';
    const spawnCold=()=>spawn(resolve(request.python), [resolve('scripts/mobile/run.py')], { stdio: ['pipe', 'pipe', 'pipe'],
      detached:processGroup,env: { ...process.env, PYTHONUNBUFFERED: '1' } });
    let child: ChildProcess = preclaimedChild ?? spawnCold();
    let usedWarmHandoff = Boolean(preclaimedChild);
    const killRunner=(sig:NodeJS.Signals)=>{
      killProcessGroup(child, sig);
    };
    const attachAndSend = (target: ChildProcess, warm: boolean) => {
      target.once('exit',()=>{if(processGroup)killProcessGroup(target,'SIGKILL');});
      let out = '', err = '', pendingProgress = '', timedOut = false, holdActive = false, evidenceHidden = false;
      const errDecoder = new StringDecoder('utf8');
      let cancelTimer:ReturnType<typeof setTimeout>|undefined;
      const cancel=()=>{
        try{writeFileSync(cancelFile,'{}',{mode:0o600,flag:'wx'});}
        catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')killRunner('SIGTERM');}
        cancelTimer=setTimeout(()=>killRunner('SIGKILL'),8000);
      };
      signal?.addEventListener('abort',cancel,{once:true});
      const startedAt = Date.now();
      target.stdout!.on('data', (b) => { out = (out + b).slice(-1_000_000); });
      const privateMarker = join(artifactDir, PRIVATE_MOBILE_EVIDENCE);
      // Read only this attempt's atomic, structured checkpoint. Never recover text
      // from arbitrary subprocess output, logs, a prior attempt or a protected run.
      const canStage = request.liveLookup && request.scenario === 'generic_mobile' && request.mode === 'preview' &&
        !request.preparingWrite && !request.writeAction && !request.privateFormOnly &&
        !request.currentApp && !request.allowedPackages && !request.switchApps?.length && !request.switchAppNames?.length;
      // Allow cleanup after the runner's own deadline. Slow teardown must not
      // occupy a second lookup's slot for the normal runner's full grace period.
      const baseTimeoutSec = dynamicSteps && request.timeoutSec === 600 ? 1200 : request.timeoutSec;
      const timer = setTimeout(() => { timedOut = true; killRunner('SIGKILL'); }, (baseTimeoutSec + (canStage ? 8 : 20)) * 1000);
      const stage = () => {
        if (!canStage || evidenceHidden || holdActive || signal?.aborted || existsSync(holdFile) || existsSync(privateMarker)) return;
        const row = readArtifactJson(join(artifactDir, 'lookup-progress.json'));
        if (row?.runId !== publicPayload.runId || !Number.isSafeInteger(row.steps) || row.steps < 0 ||
            typeof row.partialResult !== 'string' || !row.partialResult.trim()) return;
        return {partialResult:redact(row.partialResult).slice(0,640), steps:row.steps as number};
      };
      if (canStage) observeLiveLookup?.(()=>stage()?.partialResult ?? '');
      target.stderr!.on('data', (b) => {
        if (holdActive || existsSync(holdFile)) {
          if (!holdActive) {
            try{writeFileSync(privateMarker,'',{mode:0o600,flag:'wx'});}catch{}
          }
          holdActive = true;
          evidenceHidden = true;
          pendingProgress = '';
          return;
        }
        if (evidenceHidden || existsSync(privateMarker)) {
          evidenceHidden = true;
          pendingProgress = '';
          return;
        }
        const s = typeof b === 'string' ? b : errDecoder.write(b);
        err = (err + s).slice(-100_000);
        // Keep bounded diagnostics available while the phone appears idle.
        writeFileSync(join(artifactDir, 'runner.log'), redact(err), { mode: 0o600 });
        pendingProgress += s;
        const lines = pendingProgress.split('\n');
        pendingProgress = lines.pop()!.slice(-100_000);
        for (const line of lines) if (line.startsWith('PA_PROGRESS ')) progress?.(redact(line.slice(12)));
      });
      target.on('error', (e) => {
        clearTimeout(timer);clearTimeout(cancelTimer);signal?.removeEventListener('abort',cancel);
        summarizeMobileTrace(artifactDir, 'spawn_error'); reject(new Error(`手机执行端无法启动：${redact(e.message)}。请先运行安装步骤。`));
      });
      target.stdin!.on('error', () => {});
      target.on('close', (code) => {
        clearTimeout(timer);clearTimeout(cancelTimer);signal?.removeEventListener('abort',cancel);
        if (!evidenceHidden && !existsSync(holdFile) && !existsSync(privateMarker)) {
          const tail = errDecoder.end();
          if (tail) err = (err + tail).slice(-100_000);
        }
        // Upstream libraries can log provider errors. Never persist environment secrets.
        writeFileSync(join(artifactDir, 'runner.log'), redact(err), { mode: 0o600 });
        const hasResult=out.split('\n').some(s=>s.startsWith('PA_RESULT '));
        const trajectory=summarizeMobileTrace(artifactDir, timedOut ? 'timeout_killed' : hasResult ? 'completed' : 'exited_without_result');
        if(signal?.aborted)return reject(new Error('手机任务已取消'));
        const slowest=trajectory.slowest.find((s:any)=>!['run','orchestration'].includes(s.phase));
        if (slowest) progress?.(`轨迹最慢阶段：${slowest.phase}/${slowest.name} ${Math.round(slowest.durationMs)}毫秒；错误阶段${trajectory.failed.length}，规则拒绝${trajectory.policyBlocked.length}，未结束${trajectory.unfinished.length}`);
        // The timer counts awake time only, so a sleep usually shows up here as a late timeout.
        if (timedOut) {
          const partial = stage();
          if (partial) return accept({
            ...partial, status:'waiting_user', waitReason:'call_user', submitted:false, artifactDir,
            device:request.device, model:request.model, scenario:request.scenario, requestId, startupMode,
            summary:partial.partialResult+'本轮超时。请补充还要核对的条件，或回复“仅看已有结果”。',
          });
        }
        if (timedOut) return reject(new Error(`${(lastMacWake() ?? 0) > startedAt ? MAC_SLEPT : ''}手机任务超时，执行结果不明，请先查看手机再决定下一步。证据：${artifactDir}`));
        const onPrivateScreen=holdActive||existsSync(holdFile);
        try {
          const line = out.split('\n').findLast((s) => s.startsWith('PA_RESULT '));
          if (!line) throw new Error(`执行端退出 ${code}，没有结构化结果`);
          const raw = JSON.parse(line.slice(10));
          const resolvedStartupMode: 'warm_standby' | 'cold_spawn' | 'fallback_cold' =
            raw.startupMode === 'warm_standby' || raw.startupMode === 'cold_spawn' || raw.startupMode === 'fallback_cold'
              ? raw.startupMode
              : startupMode;
          const resultFile = join(artifactDir, 'result.json');
          if (!onPrivateScreen && !existsSync(privateMarker) && existsSync(resultFile)) {
            const diskResult = readArtifactJson(resultFile);
            if (diskResult && diskResult.startupMode !== resolvedStartupMode) {
              writeFileSync(resultFile, JSON.stringify({ ...diskResult, startupMode: resolvedStartupMode }, null, 2), { mode: 0o600 });
            }
          }
          const ticketRun=request.mode==='take_ticket';
          const commitRun=request.mode==='commit_action';
          if (request.mode === 'preview' && (raw.submissionUncertain === true || (raw.submitted === true && !request.evalOpenWrites))) {
            return reject(new PreviewSubmissionError(artifactDir, raw.submitted === true, raw.steps));
          }
          if (!['preview_ready', 'incomplete', 'blocked', 'error', 'ready', 'waiting_user', ...(ticketRun?['ticket_taken']:[]), ...(commitRun?['action_completed']:[])].includes(raw.status) || typeof raw.submitted !== 'boolean' || (raw.submitted && !ticketRun && !commitRun && !request.evalOpenWrites) || typeof raw.summary !== 'string' || !Number.isInteger(raw.steps) || raw.steps < 0) throw new Error('执行端结果格式无效');
          if (raw.status==='ticket_taken' && !(raw.submitted && raw.ticket?.taken===true && typeof raw.ticket.number==='string' && raw.ticket.restaurant===request.queueTarget!.restaurant && raw.ticket.partySize===request.queueTarget!.partySize)) throw new Error('取号结果缺少号码或门店证据，结果不明，请查看美团短信或App');
          const privateWait=raw.waitReason==='private_input'||raw.waitReason==='private_review';
          const privateFilled=raw.privateOutcome==='filled'&&raw.status==='preview_ready'&&!raw.submitted;
          const summary=privateFilled?PRIVATE_MOBILE_FILLED:privateWait||onPrivateScreen?PRIVATE_MOBILE_WAIT:redact(raw.summary);
          const result: MobileResult = {status:raw.status, summary, steps:raw.steps, submitted:raw.submitted, artifactDir, requestId, device:request.device, model:request.model, scenario:request.scenario ?? 'meituan_booking', startupMode,...(commitRun&&request.writeAction?{writeAction:request.writeAction}:{}),trajectorySummary:join(artifactDir,'trajectory-summary.json')};
          if (['usb', 'network_adb', 'portal'].includes(raw.transport)) result.transport = raw.transport;
          if(privateFilled)result.privateOutcome='filled';
          if (raw.deviceBusy===true && raw.status==='error' && !raw.submitted && raw.steps===0) {
            return accept({...result,status:'device_busy'});
          }
          if (request.scenario === 'event_registration' && Array.isArray(raw.registrationChoices)) result.registrationChoices = raw.registrationChoices.filter((v: unknown) => typeof v === 'string');
          if (request.scenario === 'event_registration' && /^[a-zA-Z0-9-]{1,96}$/.test(raw.registrationTab?.id ?? '') && /^[a-f0-9]{64}$/.test(raw.registrationTab?.key ?? '')) {
            result.registrationTab = { id: raw.registrationTab.id, key: raw.registrationTab.key };
          }
          if (raw.waitReason === 'call_user' && raw.status === 'waiting_user') {
            if (request.scenario !== 'generic_mobile' || request.mode !== 'preview' || request.preparingWrite || request.writeAction ||
                request.allowedPackages || request.privateFormOnly || raw.submitted ||
                onPrivateScreen || existsSync(privateMarker)) throw new Error('当前任务不能通过查询追问继续。');
            result.waitReason = 'call_user';
            if (typeof raw.partialResult === 'string') result.partialResult = redact(raw.partialResult).slice(0, 640);
          }
          if(raw.waitReason==='screen_unlock' && raw.status==='waiting_user') {
            result.waitReason='screen_unlock';
            result.unlockBeforeLaunch=raw.unlockBeforeLaunch===true;
          }
          if(['human_verification','manual_takeover','registration_choice','registration_form','private_input','private_review'].includes(raw.waitReason))result.waitReason=raw.waitReason;
          if (raw.handedOver === true && result.status === 'waiting_user') result.handedOver = true;
          if (!privateWait && !onPrivateScreen && result.status === 'waiting_user') {
            if (typeof raw.pausedApp === 'string' && raw.pausedApp.trim()) {
              result.pausedApp = redact(raw.pausedApp.trim()).slice(0, 40);
            }
            if (typeof raw.pausedBarrier === 'string' && raw.pausedBarrier.trim()) {
              result.pausedBarrier = redact(raw.pausedBarrier.trim()).slice(0, 40);
            }
            const cleanApps = (list: unknown) => Array.isArray(list)
              ? list.map((v) => (typeof v === 'string' ? redact(v.trim()).slice(0, 40) : '')).filter(Boolean).slice(0, 8)
              : [];
            const visited = cleanApps(raw.visitedApps);
            const remaining = cleanApps(raw.remainingApps);
            if (visited.length) result.visitedApps = visited;
            if (remaining.length) result.remainingApps = remaining;
          }
          if (ticketRun) result.ticket = raw.ticket;
          else if (request.scenario === 'meituan_queue') {
            result.queue = raw.queue;
            if (result.status === 'preview_ready' && !validQueueSnapshot(raw.queue, request.queueTarget!) && !noWaitAnswer(raw.queue, request.queueTarget!)) throw new Error('等位结果缺少对应门店及桌型证据');
          }
          if (request.scenario === 'nearby_restaurants' && result.status === 'preview_ready') {
            if (!validNearbyCandidates(raw.candidates) || raw.submitted !== false) throw new Error('尚未从手机页面核对到门店候选');
            result.candidates = raw.candidates;
            result.summary = redact(nearbySummary(request.nearbyQuery!, raw.candidates));
          }
          if (code !== 0 || result.status === 'error') throw new Error(result.summary);
          accept(result);
        } catch (e) { reject(new Error(onPrivateScreen?PRIVATE_MOBILE_WAIT:`${redact((e as Error).message)}。证据：${artifactDir}`)); }
      });
      const runnerPayload = {
        ...payload,
        _startupMode: startupMode,
        ...(warm && typeof preclaimedImportMs === 'number' ? { _prewarmImportMs: preclaimedImportMs } : {}),
      };
      const wirePayload = warm ? `${JSON.stringify({ type: 'run', request: runnerPayload })}\n` : JSON.stringify(runnerPayload);
      target.stdin!.end(wirePayload);
    };

    if (usedWarmHandoff) {
      try {
        if (child.exitCode !== null || child.killed || !child.stdin?.writable) {
          throw new Error('预热进程已退出或不可写');
        }
        attachAndSend(child, true);
        return;
      } catch {
        killProcessGroup(child, 'SIGKILL');
        progress?.('预热手机执行进程在交接任务前断开，已自动回退为干净单次启动。');
        startupMode = 'fallback_cold';
        child = spawnCold();
        usedWarmHandoff = false;
      }
    }
    attachAndSend(child, false);
  });
}

export function formatMobileResult(result: MobileResult, detailed = true): string {
  if (result.scenario === 'nearby_restaurants') return result.summary + (detailed ? `\n手机操作步数：${result.steps}\n证据：${result.artifactDir}` : '');
  const diagnostics=detailed ? `\n模型轮次：${result.steps}｜模型：${result.model}\n证据：${result.artifactDir}` : '';
  if (result.status === 'action_completed' && result.writeAction) {
    const label = writeActionLabel(result.writeAction);
    const tail = result.writeAction === 'send_wechat_message'
      ? '已完成微信文字消息发送，未涉及转账、红包或朋友圈。'
      : result.writeAction === 'free_booking'
        ? '如涉及费用仍需你亲自核对。'
        : '最终提交订单与付款密码留给你本人亲自操作。';
    return `已完成「${label}」：${result.summary}\n${tail}${diagnostics}`;
  }
  if(result.scenario==='generic_mobile'||result.privateOutcome==='filled')return `${result.summary}${diagnostics}`;
  if (result.scenario === 'meituan_queue' && (result.ticket || result.submitted || result.status==='ticket_taken')) {
    const head=result.status==='ticket_taken' ? '美团已取号' : result.submitted ? '美团取号结果不明（已点击取号，不会重试或取消）' : '美团未取号';
    return `${head}：\n${result.summary}${diagnostics}`;
  }
  if (result.scenario === 'meituan_queue') {
    const q=result.queue;
    if (result.status === 'preview_ready' && !q?.ready) return `${result.summary}${diagnostics}`;
    const details=q?.ready ? `${q.restaurant}｜${q.partySize}人｜${q.tableType}（${q.peopleRange?.join('-')}人）｜前面${q.ahead}桌｜预计等待${q.eta ?? '未知'}${q.ticketAvailability==='distance_limited'?'；美团提示距离门店太远，须到店附近才能取号':''}` : result.summary;
    return `${result.status === 'preview_ready' ? '美团排队情况' : '美团排队情况没查全'}：\n${details}${diagnostics}`;
  }
  const shopping = result.scenario === 'taobao_water';
  const app=result.scenario==='dianping_booking'?'大众点评':'美团';
  const label = result.status === 'preview_ready' ? (shopping ? '淘宝矿泉水预览已验证' : `${app}订位页面已打开`) : result.status === 'ready' ? '手机连接检查通过' : `${app}查询尚未完成`;
  return `${label}（${shopping ? '未提交订单' : '未提交预订'}）：\n${result.summary}${diagnostics}`;
}

export const MEITUAN_PREVIEW_GOAL = '在美团找到一家提供在线订座的附近餐厅，进入订位表单，查看可选日期、时间和人数。优先从首页美食或搜索“订座”找到支持在线订座的门店；不要进入外卖或团购购买流程。可以选择日期、时间和人数，按用户要求填写和提交；不要付款或下单。看到订位表单后停止并报告餐厅名称及页面上的字段；若只能电话订位或需要登录则如实报告，不要声称订位成功。';

export const TAOBAO_WATER_GOAL = '在淘宝测试一箱矿泉水的商品界面。搜索矿泉水整箱，打开商品详情，查看整箱规格、价格和配送信息。目标配送地为用户公司阿里中心T2。可展开规格和配送面板，但不点击立即购买、提交订单或付款。遇验证码停下等用户处理。只允许矿泉水商品，不操作酒类商品。';

const PAUSE_COMPLETE_RE = /^(?:好了|已完成|完成了|验证好了|验证码好了|已验证|ok了)[。！!\s]*$/i;
const PAUSE_CANCEL_RE = /(?:取消|不用了|算了|停止|别弄了|放弃)/;
const PAUSE_STATUS_RE = /(?:哪个|哪家|什么|啥|是啥|哪一个).{0,6}(?:app|应用|软件|平台|验证|登录|页面|地方|步骤)|(?:卡|停|堵|暂停)(?:在|到)(?:哪|哪里|哪儿|哪个)|怎么停|为什么停|为啥停|查到哪|进度|状态|哪一步/i;

export function answerPausedQuestion(text: string, cp: any): string | undefined {
  const trimmed = String(text ?? '').trim();
  if (!trimmed || PAUSE_COMPLETE_RE.test(trimmed) || PAUSE_CANCEL_RE.test(trimmed)) return undefined;
  const shortFollowUp = trimmed.length <= 16 && /[?？]\s*$/.test(trimmed) && /(?:哪|什么|啥|怎么|为啥|为什么|进度|情况)/.test(trimmed);
  if (!PAUSE_STATUS_RE.test(trimmed) && !shortFollowUp) return undefined;

  const wc = cp?.waitContext as MobileWaitContext | undefined;
  const app = typeof wc?.pausedApp === 'string' && wc.pausedApp.trim() ? wc.pausedApp.trim() : undefined;
  const barrier = typeof wc?.pausedBarrier === 'string' && wc.pausedBarrier.trim() ? wc.pausedBarrier.trim() : undefined;
  const visitedBefore = Array.isArray(wc?.visitedApps) ? wc.visitedApps.filter((a) => a && a !== app) : [];
  const remaining = Array.isArray(wc?.remainingApps)
    ? wc.remainingApps.filter((a) => a && a !== app && !visitedBefore.includes(a))
    : [];
  const progressParts: string[] = [];
  if (visitedBefore.length) progressParts.push(`已查看：${visitedBefore.join('、')}`);
  if (remaining.length) progressParts.push(`待查：${remaining.join('、')}`);
  const progress = progressParts.length ? `（${progressParts.join('；')}）` : '';

  if (app) {
    const where = barrier ? `「${app}」的「${barrier}」页面` : `「${app}」页面`;
    return `当前停在${where}${progress}。请在手机上完成验证或登录后回复“好了”，我会继续原任务。`;
  }
  const configured = [cp?.args?.appName, ...(Array.isArray(cp?.args?.switchAppNames) ? cp.args.switchAppNames : [])]
    .map((v) => (typeof v === 'string' ? v.trim() : ''))
    .filter(Boolean);
  const scope = configured.length ? `（涉及应用：${configured.join('、')}）` : '';
  const prompt = typeof cp?.waitPrompt === 'string' && cp.waitPrompt.trim()
    ? cp.waitPrompt.trim()
    : '当前验证未能通过，请在手机上处理后回复“好了”。';
  return `任务正在等待手机人工处理${scope}：${prompt}`;
}

/** A verified page that answers without a wait count: shop closed, not queueing, or open with no online queue. */
export function noWaitAnswer(q: any, target: QueueTarget): q is QueueSnapshot {
  if (!q || q.ready !== false || q.submitted !== false || q.restaurant !== target.restaurant) return false;
  if (q.status === 'closed' || q.status === 'open') return q.reasonCode === (q.status === 'closed' ? 'shop_closed' : 'no_queue_entry') && typeof q.businessStatus === 'string' && typeof q.hours === 'string';
  return q.status === 'unavailable' && q.reasonCode === 'not_queueing' && q.ticketAvailability === 'not_queueing';
}

export function validQueueSnapshot(q: any, target: QueueTarget): q is QueueSnapshot {
  return !!q && q.ready === true && q.status === 'available' && q.submitted === false && q.restaurant === target.restaurant && q.partySize === target.partySize && typeof q.tableType === 'string' && q.tableType.length > 0 && Array.isArray(q.peopleRange) && q.peopleRange.length === 2 && q.peopleRange.every(Number.isInteger) && q.peopleRange[0] >= 1 && q.peopleRange[0] <= target.partySize && q.peopleRange[1] >= target.partySize && Number.isInteger(q.ahead) && q.ahead >= 0 && (q.eta === null || typeof q.eta === 'string');
}

export interface StageBreakdown {
  totalRunMs: number;
  observeMs: number;
  observeDetail: {
    uiTreeMs: number;
    privacyMs: number;
    captureTransferMs: number;
  };
  modelMs: number;
  waitGapMs: number;
  settleWaitMs: number | null;
  unaccountedGapMs: number;
  connectLaunchMs: number;
  pythonImportMs: number | null;
  actionMs: number;
  cleanupVerifyMs: number;
}

function mergeIntervalMs(intervals: Array<[number, number]>): number {
  if (!intervals.length) return 0;
  const ordered = [...intervals].sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  let [curS, curE] = ordered[0];
  let total = 0;
  for (let i = 1; i < ordered.length; i++) {
    const [s, e] = ordered[i];
    if (s <= curE) {
      if (e > curE) curE = e;
    } else {
      total += Math.max(0, curE - curS);
      curS = s;
      curE = e;
    }
  }
  total += Math.max(0, curE - curS);
  return Math.round(total * 1000) / 1000;
}

/** Interval-union stage breakdown: immune to nested or inverted spans (e.g. screenshot <-> screenshot_io). */
export function computeStageBreakdown(rows: Array<Record<string, any>>): StageBreakdown | null {
  const starts = new Map<string, number>();
  const spans: Array<{ s: number; e: number; phase: string; name: string }> = [];
  for (const r of rows) {
    if (r.event === 'start' && typeof r.stepId === 'string' && typeof r.monotonicMs === 'number' && Number.isFinite(r.monotonicMs)) {
      starts.set(r.stepId, r.monotonicMs);
    } else if (r.event === 'end' && typeof r.stepId === 'string' && typeof r.phase === 'string' && typeof r.name === 'string') {
      const eMs = typeof r.monotonicMs === 'number' && Number.isFinite(r.monotonicMs) ? r.monotonicMs : undefined;
      const dur = typeof r.durationMs === 'number' && Number.isFinite(r.durationMs) ? Math.max(0, r.durationMs) : undefined;
      if (eMs !== undefined) {
        const sMs = starts.get(r.stepId) ?? (dur !== undefined ? eMs - dur : undefined);
        if (sMs !== undefined) spans.push({ s: Math.min(sMs, eMs), e: Math.max(sMs, eMs), phase: r.phase, name: r.name });
      }
    }
  }
  if (!spans.length) return null;
  const runIv: Array<[number, number]> = spans.filter(x => x.phase === 'run' && x.name === 'execute').map(x => [x.s, x.e]);
  const leafAll: Array<[number, number]> = spans
    .filter(x => !(x.phase === 'run' && x.name === 'execute') && !(x.phase === 'orchestration' && x.name === 'agent_run'))
    .map(x => [x.s, x.e]);
  const totalRunMs = runIv.length ? mergeIntervalMs(runIv) : mergeIntervalMs(leafAll);
  let unaccountedGapMs = 0;
  if (runIv.length) {
    const rS = Math.min(...runIv.map(x => x[0]));
    const rE = Math.max(...runIv.map(x => x[1]));
    const clipped: Array<[number, number]> = [];
    for (const [s, e] of leafAll) {
      if (e > rS && s < rE) clipped.push([Math.max(s, rS), Math.min(e, rE)]);
    }
    unaccountedGapMs = Math.round(Math.max(0, totalRunMs - mergeIntervalMs(clipped)) * 1000) / 1000;
  }
  const pick = (pred: (x: { phase: string; name: string }) => boolean): Array<[number, number]> =>
    spans.filter(pred).map(x => [x.s, x.e]);
  const settleIv = pick(x => x.phase === 'action' && x.name === 'settle_wait');
  const importIv = pick(x => x.phase === 'init' && x.name === 'python_import');
  const settleWaitMs = settleIv.length ? mergeIntervalMs(settleIv) : null;
  const pythonImportMs = importIv.length ? mergeIntervalMs(importIv) : null;
  return {
    totalRunMs,
    observeMs: mergeIntervalMs(pick(x => x.phase === 'observe')),
    observeDetail: {
      uiTreeMs: mergeIntervalMs(pick(x => x.phase === 'observe' && x.name === 'ui_tree')),
      privacyMs: mergeIntervalMs(pick(x => x.phase === 'observe' && (x.name === 'privacy_before' || x.name === 'privacy_after'))),
      captureTransferMs: mergeIntervalMs(pick(x => x.phase === 'observe' && x.name === 'capture_transfer')),
    },
    modelMs: mergeIntervalMs(pick(x => x.phase === 'model' || x.phase === 'retry' || x.phase === 'retry_wait')),
    waitGapMs: Math.round(((settleWaitMs ?? 0) + unaccountedGapMs) * 1000) / 1000,
    settleWaitMs,
    unaccountedGapMs,
    connectLaunchMs: mergeIntervalMs(pick(x => x.phase === 'device_connect' || x.phase === 'init')),
    pythonImportMs,
    actionMs: mergeIntervalMs(pick(x => x.phase === 'action' && x.name !== 'settle_wait')),
    cleanupVerifyMs: mergeIntervalMs(pick(x => x.phase === 'cleanup' || x.phase === 'verification')),
  };
}

const ALLOWED_FALLBACK_REASONS = new Set([
  'fast_read_unsupported',
  'fast_read_error',
  'fast_read_invalid',
  'fast_read_timeout',
  'gzip_decode_error',
]);

/** Reconstruct starts after process death; this never invents end times. */
export function summarizeMobileTrace(artifactDir: string, processOutcome: 'completed' | 'timeout_killed' | 'exited_without_result' | 'spawn_error') {
  const phases=new Set(['init','run','model','retry','retry_wait','device_connect','observe','action','verification','orchestration','cleanup']);
  const names=new Set(['python_import','settle_wait','wait','inference_attempt','backoff','execute','achat','chat','connect','virtual_display','check_lock','launch_app','get_state','screenshot','screenshot_io','capture_transfer','ui_tree','privacy_before','privacy_after','click','type','system_button','swipe','tap_text','tap_point','switch_app','complete','take_ticket','queue_policy','tool_policy','completion_gate','evidence','agent_run','restore_keyboard','tool_report']);
  const reasons=new Set(['user_input_required','portal_timeout','portal_auth','portal_refused','ok','policy_rejected','timeout','cancelled','execution_error','action_unsuccessful','evidence_incomplete','verification_blocked','tool_reported_false','provider_rate_limit','provider_bad_request','provider_connection_error','device_offline','portal_unavailable','screen_locked','screen_unlock','virtual_display_unavailable']);
  const ruleCodes=new Set(['screen_unlock','manual_takeover','human_verification','private_input','contact_required','payment_required','queue_readonly','stale_target','search_only','unknown_navigation','protected_action','policy_rejected','deadlock_early_stop']);
  const rows:any[]=[];
  const source=readArtifactText(join(artifactDir,'trajectory.jsonl')) ?? '';
  let invalidRows=0;
  for(const r of parseJsonlRows(source, () => { invalidRows++; })) {
    try {
      if(!/^[0-9a-f-]{36}$/.test(r.runId) || !/^\d{4}-\d{2}-\d{2}T[\d:.+Z-]+$/.test(r.timestamp) || !Number.isFinite(r.monotonicMs)) {invalidRows++; continue;}
      if(r.event==='tool_report') {rows.push({event:'tool_report',reportedSuccess:r.reportedSuccess===true}); continue;}
      if(!['start','end'].includes(r.event) || !/^\d+$/.test(r.stepId) || !phases.has(r.phase) || !names.has(r.name)) {invalidRows++; continue;}
      const row:any={runId:r.runId,stepId:r.stepId,event:r.event,phase:r.phase,name:r.name,timestamp:r.timestamp,monotonicMs:r.monotonicMs};
      if(Number.isInteger(r.attempt) && r.attempt>0) row.attempt=r.attempt;
      if (['/ping', '/version', '/device_status', '/state_full', '/pa/live-state'].includes(r.portalPath)) {
        row.portalPath = r.portalPath;
        if (typeof r.requestId === 'string' &&
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(r.requestId)) {
          row.requestId = r.requestId;
        }
        if (['connect', 'read', 'response', 'decode', 'validate'].includes(r.errorPhase)) row.errorPhase = r.errorPhase;
        const timing: Record<string, number> = {};
        for (const metric of ['queue', 'headers', 'handler']) {
          const value = r.portalTimingMs?.[metric];
          if (Number.isInteger(value) && value >= 0 && value <= 60_000) timing[metric] = value;
        }
        if (Object.keys(timing).length) row.portalTimingMs = timing;
      }
      if (['portal_live', 'adb_gzip', 'screenshot_guard', 'fresh_tool_read', 'generic_fallback'].includes(r.source)) {
        row.source = r.source;
      }
      if (typeof r.fallbackReason === 'string' && ALLOWED_FALLBACK_REASONS.has(r.fallbackReason)) {
        row.fallbackReason = r.fallbackReason;
      }
      row.trace_id=r.runId;
      if(typeof r.startedAt==='string' && /^\d{4}-\d{2}-\d{2}T[\d:.+Z-]+$/.test(r.startedAt)) row.startedAt=r.startedAt;
      if(typeof r.endedAt==='string' && /^\d{4}-\d{2}-\d{2}T[\d:.+Z-]+$/.test(r.endedAt)) row.endedAt=r.endedAt;
      if(ruleCodes.has(r.ruleCode)) row.ruleCode=r.ruleCode;
      if(r.event==='end') {
        if(!Number.isFinite(r.durationMs) || r.durationMs<0 || !['success','blocked','error','incomplete','waiting_user','cancelled'].includes(r.status) || !reasons.has(r.reasonCode)) {invalidRows++; continue;}
        Object.assign(row,{durationMs:r.durationMs,status:r.status,reasonCode:r.reasonCode,artifacts:Array.isArray(r.artifacts)?r.artifacts.filter((s:any)=>typeof s==='string' && /^(?:\d{3}-[a-z-]+|final|final-ui|evidence)\.(?:json|png)$/.test(s)):[]});
      }
      rows.push(row);
    } catch {invalidRows++;}
  }
  const ends=rows.filter(r=>r.event==='end');
  const finished=new Set(ends.map(r=>`${r.runId}:${r.stepId}`));
  let requestId: string | undefined;
  let runId: string | undefined;
  const req = readArtifactJson(join(artifactDir, 'request.json'));
  if (isRequestId(req?.requestId)) requestId = req.requestId;
  if (typeof req?.runId === 'string' && /^[0-9a-f-]{36}$/.test(req.runId)) runId = req.runId;
  if (!runId) runId = rows.find(r => typeof r.runId === 'string')?.runId;
  const summary={...(runId?{runId}:{}),processOutcome,...(requestId?{requestId}:{}),slowest:[...ends].sort((a,b)=>b.durationMs-a.durationMs).slice(0,10),failed:ends.filter(r=>r.status==='error'),policyBlocked:ends.filter(r=>r.status==='blocked'),unfinished:rows.filter(r=>r.event==='start'&&!finished.has(`${r.runId}:${r.stepId}`)),reportedToolFailures:rows.filter(r=>r.event==='tool_report'&&!r.reportedSuccess).length,invalidRows,stageBreakdown:computeStageBreakdown(rows)};
  writeFileSync(join(artifactDir,'trajectory-summary.json'),JSON.stringify(summary,null,2),{mode:0o600});
  return summary;
}
