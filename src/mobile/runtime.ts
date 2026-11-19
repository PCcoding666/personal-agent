import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';

export interface MobileOptions {
  enabled: boolean;
  device: string;
  python: string;
  model: string;
  apiBase: string;
  apiKeyEnv: string;
  maxSteps: number;
  timeoutSec: number;
  artifactsDir: string;
  tokenFile?: string;
  /** USB only: run the app on a hidden display so the main screen stays free. */
  virtualDisplay?: boolean;
  controlFile?: string;
  run?: (request: MobileRequest) => Promise<MobileResult>;
}
export interface MobileRequest extends Omit<MobileOptions, 'run'> {
  traceId?: string;
  goal: string;
  mode: 'preview' | 'doctor' | 'take_ticket';
  scenario?: 'meituan_booking' | 'dianping_booking' | 'taobao_water' | 'meituan_queue' | 'meituan_waima' | 'event_registration';
  registrationTarget?: { url: string; ticket?: string; resume?: boolean; registrationTab?: { id: string; key: string } };
  orderTarget?: {product:string;quantity:number;address:string;room:string;contactName:string;contactPhone:string};
  queueTarget?: QueueTarget;
  bookingTarget?: {restaurantQuery:string;partySize?:number;time?:string;date?:string};
  verifyRestaurant?: boolean;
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
  status: 'available' | 'unavailable' | 'incomplete' | 'blocked';
  tableType: string | null;
  peopleRange: [number, number] | null;
  ahead: number | null;
  eta: string | null;
  submitted: false;
  ticketAvailability?: 'distance_limited' | 'not_queueing' | 'unknown';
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
export interface MobileResult {
  status: 'preview_ready' | 'incomplete' | 'blocked' | 'error' | 'ready' | 'waiting_user' | 'ticket_taken' | 'device_busy';
  summary: string;
  artifactDir: string;
  steps: number;
  device: string;
  model: string;
  /** true only for an approved take_ticket run that pressed the ticket button. */
  submitted: boolean;
  ticket?: TicketSnapshot;
  scenario?: MobileRequest['scenario'];
  queue?: QueueSnapshot;
  trajectorySummary?: string;
  registrationChoices?: string[];
  registrationTab?: { id: string; key: string };
  waitReason?: 'human_verification' | 'manual_takeover' | 'registration_choice' | 'registration_form';
}

export async function runMobile(request: MobileRequest, progress?: (text: string) => void): Promise<MobileResult> {
  if (!request.device) throw new Error('未选择手机，请配置 mobile.device 或使用 --device');
  if (!Number.isInteger(request.maxSteps) || request.maxSteps < 1 || request.maxSteps > 80) throw new Error('mobile.maxSteps 必须为 1–80');
  if (!Number.isFinite(request.timeoutSec) || request.timeoutSec < 10 || request.timeoutSec > 1800) throw new Error('mobile.timeoutSec 必须为 10–1800');
  if (request.scenario && !['meituan_booking', 'dianping_booking', 'taobao_water', 'meituan_queue', 'meituan_waima', 'event_registration'].includes(request.scenario)) throw new Error('不支持的手机测试场景');
  if (request.scenario === 'meituan_queue') request = {...request,queueTarget:normalizeQueueTarget(request.queueTarget)};
  if (request.mode === 'take_ticket' && request.scenario !== 'meituan_queue') throw new Error('只有美团排队场景可以取号');
  const secrets = Object.entries(process.env).filter(([key,value]) => /KEY|TOKEN|SECRET|PASSWORD/i.test(key) && value && value.length >= 8).map(([,value])=>value!);
  if (request.tokenFile) secrets.push(readFileSync(resolve(request.tokenFile), 'utf8').trim());
  const redact = (s: string) => secrets.filter(Boolean).reduce((v, secret) => v.split(secret).join('[REDACTED]'), s);
  const artifactDir = resolve(request.artifactsDir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`);
  mkdirSync(artifactDir, { recursive: true, mode: 0o700 });
  const payload = { ...request, controlFile:resolve(request.controlFile ?? join(request.artifactsDir,'..','control.json')), artifactDir, runId:request.traceId ?? randomUUID() };
  writeFileSync(join(artifactDir, 'request.json'), JSON.stringify(payload, null, 2), { mode: 0o600 });
  return new Promise((accept, reject) => {
    const child = spawn(resolve(request.python), [resolve('scripts/mobile/run.py')], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PYTHONUNBUFFERED: '1' } });
    let out = '', err = '', pendingProgress = '', timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, (request.timeoutSec + 20) * 1000);
    child.stdout.on('data', (b) => { out = (out + b).slice(-1_000_000); });
    child.stderr.on('data', (b) => {
      const s = String(b);
      err = (err + s).slice(-100_000);
      // Keep bounded diagnostics available while the phone appears idle.
      writeFileSync(join(artifactDir, 'runner.log'), redact(err), { mode: 0o600 });
      pendingProgress += s;
      const lines = pendingProgress.split('\n');
      pendingProgress = lines.pop()!.slice(-100_000);
      for (const line of lines) if (line.startsWith('PA_PROGRESS ')) progress?.(redact(line.slice(12)));
    });
    child.on('error', (e) => { clearTimeout(timer); summarizeMobileTrace(artifactDir, 'spawn_error'); reject(new Error(`手机执行端无法启动：${redact(e.message)}。请先运行安装步骤。`)); });
    child.stdin.on('error', () => {});
    child.on('close', (code) => {
      clearTimeout(timer);
      // Upstream libraries can log provider errors. Never persist environment secrets.
      writeFileSync(join(artifactDir, 'runner.log'), redact(err), { mode: 0o600 });
      const hasResult=out.split('\n').some(s=>s.startsWith('PA_RESULT '));
      const trajectory=summarizeMobileTrace(artifactDir, timedOut ? 'timeout_killed' : hasResult ? 'completed' : 'exited_without_result');
      const slowest=trajectory.slowest.find((s:any)=>!['run','orchestration'].includes(s.phase));
      if (slowest) progress?.(`轨迹最慢阶段：${slowest.phase}/${slowest.name} ${Math.round(slowest.durationMs)}毫秒；错误阶段${trajectory.failed.length}，规则拒绝${trajectory.policyBlocked.length}，未结束${trajectory.unfinished.length}`);
      if (timedOut) return reject(new Error(`手机任务超时，执行结果不明，请先查看手机再决定下一步。证据：${artifactDir}`));
      try {
        const line = out.split('\n').findLast((s) => s.startsWith('PA_RESULT '));
        if (!line) throw new Error(`执行端退出 ${code}，没有结构化结果`);
        const raw = JSON.parse(line.slice(10));
        const ticketRun=request.mode==='take_ticket';
        if (!['preview_ready', 'incomplete', 'blocked', 'error', 'ready', 'waiting_user', ...(ticketRun?['ticket_taken']:[])].includes(raw.status) || typeof raw.submitted !== 'boolean' || (raw.submitted && !ticketRun) || typeof raw.summary !== 'string' || !Number.isInteger(raw.steps) || raw.steps < 0) throw new Error('执行端结果格式无效');
        if (raw.status==='ticket_taken' && !(raw.submitted && raw.ticket?.taken===true && typeof raw.ticket.number==='string' && raw.ticket.restaurant===request.queueTarget!.restaurant && raw.ticket.partySize===request.queueTarget!.partySize)) throw new Error('取号结果缺少号码或门店证据，结果不明，请查看美团短信或App');
        const result: MobileResult = {status:raw.status, summary:redact(raw.summary), steps:raw.steps, submitted:raw.submitted, artifactDir, device:request.device, model:request.model, scenario:request.scenario ?? 'meituan_booking',trajectorySummary:join(artifactDir,'trajectory-summary.json')};
        if (raw.deviceBusy===true && raw.status==='error' && !raw.submitted && raw.steps===0) {
          return accept({...result,status:'device_busy'});
        }
        if (request.scenario === 'event_registration' && Array.isArray(raw.registrationChoices)) result.registrationChoices = raw.registrationChoices.filter((v: unknown) => typeof v === 'string');
        if (request.scenario === 'event_registration' && /^[a-zA-Z0-9-]{1,96}$/.test(raw.registrationTab?.id ?? '') && /^[a-f0-9]{64}$/.test(raw.registrationTab?.key ?? '')) {
          result.registrationTab = { id: raw.registrationTab.id, key: raw.registrationTab.key };
        }
        if(['human_verification','manual_takeover','registration_choice','registration_form'].includes(raw.waitReason))result.waitReason=raw.waitReason;
        if (ticketRun) result.ticket = raw.ticket;
        else if (request.scenario === 'meituan_queue') {
          result.queue = raw.queue;
          if (result.status === 'preview_ready' && !validQueueSnapshot(raw.queue, request.queueTarget!)) throw new Error('等位结果缺少对应门店及桌型证据');
        }
        if (code !== 0 || result.status === 'error') throw new Error(result.summary);
        accept(result);
      } catch (e) { reject(new Error(`${redact((e as Error).message)}。证据：${artifactDir}`)); }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

export function formatMobileResult(result: MobileResult, detailed = true): string {
  const diagnostics=detailed ? `\n模型轮次：${result.steps}｜模型：${result.model}\n证据：${result.artifactDir}` : '';
  if (result.scenario === 'meituan_queue' && (result.ticket || result.submitted || result.status==='ticket_taken')) {
    const head=result.status==='ticket_taken' ? '美团已取号' : result.submitted ? '美团取号结果不明（已点击取号，不会重试或取消）' : '美团未取号';
    return `${head}：\n${result.summary}${diagnostics}`;
  }
  if (result.scenario === 'meituan_queue') {
    const q=result.queue;
    const details=q?.ready ? `${q.restaurant}｜${q.partySize}人｜${q.tableType}（${q.peopleRange?.join('-')}人）｜前面${q.ahead}桌｜预计等待${q.eta ?? '未知'}${q.ticketAvailability==='distance_limited'?'；美团提示距离门店太远，须到店附近才能取号':''}` : result.summary;
    return `美团等位${result.status === 'preview_ready' ? '已核对' : '尚未完成'}（只读，未取号）：\n${details}${diagnostics}`;
  }
  const shopping = result.scenario === 'taobao_water';
  const app=result.scenario==='dianping_booking'?'大众点评':'美团';
  const label = result.status === 'preview_ready' ? (shopping ? '淘宝矿泉水预览已验证' : `${app}订位页面已打开`) : result.status === 'ready' ? '手机连接检查通过' : `${app}查询尚未完成`;
  return `${label}（${shopping ? '未提交订单' : '未提交预订'}）：\n${result.summary}${diagnostics}`;
}

export const MEITUAN_PREVIEW_GOAL = '在美团找到一家提供在线订座的附近餐厅，进入订位表单，查看可选日期、时间和人数。优先从首页美食或搜索“订座”找到支持在线订座的门店；不要进入外卖或团购购买流程。可以选择日期、时间和人数，按用户要求填写和提交；不要付款或下单。看到订位表单后停止并报告餐厅名称及页面上的字段；若只能电话订位或需要登录则如实报告，不要声称订位成功。';

export const TAOBAO_WATER_GOAL = '在淘宝测试一箱矿泉水的商品界面。搜索矿泉水整箱，打开商品详情，查看整箱规格、价格和配送信息。目标配送地为用户公司阿里中心T2。可展开规格和配送面板，但不点击立即购买、提交订单或付款。遇验证码停下等用户处理。只允许矿泉水商品，不操作酒类商品。';

export function validQueueSnapshot(q: any, target: QueueTarget): q is QueueSnapshot {
  return !!q && q.ready === true && q.status === 'available' && q.submitted === false && q.restaurant === target.restaurant && q.partySize === target.partySize && typeof q.tableType === 'string' && q.tableType.length > 0 && Array.isArray(q.peopleRange) && q.peopleRange.length === 2 && q.peopleRange.every(Number.isInteger) && q.peopleRange[0] >= 1 && q.peopleRange[0] <= target.partySize && q.peopleRange[1] >= target.partySize && Number.isInteger(q.ahead) && q.ahead >= 0 && (q.eta === null || typeof q.eta === 'string');
}

/** Reconstruct starts after process death; this never invents end times. */
export function summarizeMobileTrace(artifactDir: string, processOutcome: 'completed' | 'timeout_killed' | 'exited_without_result' | 'spawn_error') {
  const phases=new Set(['run','model','retry','retry_wait','device_connect','observe','action','verification','orchestration','cleanup']);
  const names=new Set(['wait','inference_attempt','backoff','execute','achat','chat','connect','virtual_display','check_lock','launch_app','get_state','screenshot','click','type','system_button','swipe','complete','take_ticket','queue_policy','tool_policy','completion_gate','evidence','agent_run','restore_keyboard','tool_report']);
  const reasons=new Set(['ok','policy_rejected','timeout','cancelled','execution_error','action_unsuccessful','evidence_incomplete','verification_blocked','tool_reported_false','provider_rate_limit','provider_bad_request','device_offline','portal_unavailable','screen_locked','virtual_display_unavailable']);
  const rows:any[]=[];
  let source='';
  try { source=readFileSync(join(artifactDir,'trajectory.jsonl'),'utf8'); } catch {}
  let invalidRows=0;
  for(const line of source.split('\n').filter(Boolean)) {
    try {
      const r=JSON.parse(line);
      if(!/^[0-9a-f-]{36}$/.test(r.runId) || !/^\d{4}-\d{2}-\d{2}T[\d:.+Z-]+$/.test(r.timestamp) || !Number.isFinite(r.monotonicMs)) {invalidRows++; continue;}
      if(r.event==='tool_report') {rows.push({event:'tool_report',reportedSuccess:r.reportedSuccess===true}); continue;}
      if(!['start','end'].includes(r.event) || !/^\d+$/.test(r.stepId) || !phases.has(r.phase) || !names.has(r.name)) {invalidRows++; continue;}
      const row:any={runId:r.runId,stepId:r.stepId,event:r.event,phase:r.phase,name:r.name,timestamp:r.timestamp,monotonicMs:r.monotonicMs};
      if(Number.isInteger(r.attempt) && r.attempt>0) row.attempt=r.attempt;
      row.trace_id=r.runId;
      if(typeof r.startedAt==='string' && /^\d{4}-\d{2}-\d{2}T[\d:.+Z-]+$/.test(r.startedAt)) row.startedAt=r.startedAt;
      if(typeof r.endedAt==='string' && /^\d{4}-\d{2}-\d{2}T[\d:.+Z-]+$/.test(r.endedAt)) row.endedAt=r.endedAt;
      if(['manual_takeover','human_verification','contact_required','payment_required','queue_readonly','stale_target','search_only','unknown_navigation','protected_action','policy_rejected'].includes(r.ruleCode)) row.ruleCode=r.ruleCode;
      if(r.event==='end') {
        if(!Number.isFinite(r.durationMs) || r.durationMs<0 || !['success','blocked','error','incomplete','waiting_user','cancelled'].includes(r.status) || !reasons.has(r.reasonCode)) {invalidRows++; continue;}
        Object.assign(row,{durationMs:r.durationMs,status:r.status,reasonCode:r.reasonCode,artifacts:Array.isArray(r.artifacts)?r.artifacts.filter((s:any)=>typeof s==='string' && /^(?:\d{3}-[a-z-]+|final|final-ui|evidence)\.(?:json|png)$/.test(s)):[]});
      }
      rows.push(row);
    } catch {invalidRows++;}
  }
  const ends=rows.filter(r=>r.event==='end');
  const finished=new Set(ends.map(r=>`${r.runId}:${r.stepId}`));
  const summary={processOutcome,slowest:[...ends].sort((a,b)=>b.durationMs-a.durationMs).slice(0,10),failed:ends.filter(r=>r.status==='error'),policyBlocked:ends.filter(r=>r.status==='blocked'),unfinished:rows.filter(r=>r.event==='start'&&!finished.has(`${r.runId}:${r.stepId}`)),reportedToolFailures:rows.filter(r=>r.event==='tool_report'&&!r.reportedSuccess).length,invalidRows};
  writeFileSync(join(artifactDir,'trajectory-summary.json'),JSON.stringify(summary,null,2),{mode:0o600});
  return summary;
}
