// 打电话任务（phone_call）：支持 voice-bot（POST /calls、GET /calls/:id）、
// ai-caller 蓝牙 HFP 网关（/v1/conversations，适合 iPhone/Mac）与 portal-call（安卓单 APK 0.7.28-pa5）。
// 流程：整理拨打计划 → 审批（与计划绑定）→ 登记操作（重启后不重拨）→ 发起拨号 → 定时查状态 → 回报结论。
import { createHash } from 'node:crypto';
import type { WorkerTools } from '../../core/plugin.ts';
import type { Task, WorkerOutcome } from '../../core/types.ts';
import {
  PortalCallError,
  PortalCallHttpClient,
  confirmPortalHangup,
  normalizeCallId,
  resolvePortalToken,
  type PortalCallSnapshot,
  type PortalCallStatus,
} from './portal-call.ts';
import {
  PortalRealtimeBridge,
  defaultPortalRealtimeRegistry,
  formatPortalCallOutcome,
  markPersistedPortalCallEnded,
  readPersistedPortalCallResult,
  type PortalCallSummarizer,
  type PortalRealtimeConfig,
  type PortalRealtimeRegistry,
  type RealtimeWsLike,
} from './portal-realtime.ts';

export type PhoneBackend = 'voice-bot' | 'ai-caller' | 'portal-call';

export interface PhoneOptions {
  baseUrl: string; // voice-bot bridge.py、ai-caller 网关地址，或 portal-call 时的默认 Portal 地址
  backend?: PhoneBackend; // 默认 voice-bot；ai-caller 走蓝牙 HFP；portal-call 走安卓单 APK
  deviceType?: 'android' | 'iphone'; // 可选：未显式指定 backend 时，android+portalUrl 走 portal-call，iphone 走 ai-caller
  dialer?: string; // voice-bot 线路：mock / redmi / sip；留空用服务端默认
  device?: string; // ai-caller 已配对手机的蓝牙地址或名称；留空自动选唯一已连接/已配对手机
  voice?: string; // ai-caller / portal-call 可选 AI 音色
  portalUrl?: string; // portal-call 专用地址（如 http://127.0.0.1:8080）；留空回落到 baseUrl
  portalToken?: string; // portal-call Bearer Token
  portalTokenFile?: string; // portal-call Token 文件路径
  portalTokenEnv?: string; // portal-call Token 环境变量名（默认 MOBILERUN_DEVICE_TOKEN）
  silent?: boolean; // portal-call 听筒/麦克风静音接管（默认 true）
  /** portal-call 实时语音对话大脑配置（默认启用阿里百炼 Qwen Realtime；设 enabled: false 仅做纯信令拨号） */
  realtime?: PortalRealtimeConfig;
  /** 通话录音、逐句转写与摘要落盘目录（portal-call 默认 data/calls） */
  callsDir?: string;
  /** 可选通话摘要生成器（测试或注入 PA 模型） */
  summarizeCall?: PortalCallSummarizer;
  /** 测试注入用：替换实时语音 WS 连接工厂 */
  createRealtimeWs?: (url: string, headers: Record<string, string>) => RealtimeWsLike;
  /** 测试注入用：替换进程内实时语音会话注册表 */
  realtimeRegistry?: PortalRealtimeRegistry;
  /** 测试注入用：自定义环境变量映射 */
  env?: NodeJS.ProcessEnv;
  pollSec: number;
  maxMinutes: number; // 超过这个时间还没结果就放弃
  fetch?: typeof fetch;
}

/** 解析实际生效的电话后端（保持向后兼容：未显式指定且无 deviceType 时默认 voice-bot）。 */
export function resolvePhoneBackend(opts: Pick<PhoneOptions, 'backend' | 'deviceType' | 'portalUrl'>): PhoneBackend {
  if (opts.backend) return opts.backend;
  if (opts.deviceType === 'android' && opts.portalUrl) return 'portal-call';
  if (opts.deviceType === 'iphone') return 'ai-caller';
  return 'voice-bot';
}

export interface PhonePlan {
  phone: string;
  restaurant?: string;
  goal?: string;
  date?: string;
  time?: string;
  party_size?: number;
  extra?: string;
  callee?: string;
  context?: string;
  /** 机主明确在审批卡上确认的受限办理边界（未填写时严格默认只问不办） */
  authorize?: string;
  /** 是否等待对方先开口（如 10010 语音导航；留空按号码/客服名称自动判断） */
  calleeFirst?: boolean;
  /** 可选语音导航按键提示（如 { 人工: '0' }） */
  menuHints?: Record<string, string>;
  mode: 'inquire';
}

export interface PhoneCheckpoint {
  args?: Record<string, any>;
  plan?: PhonePlan;
  approvalId?: string;
  actionId?: string;
  callId?: string;
  startedAt?: string;
  /** 仅用于拨号在途收到取消时把即时挂断回执传回控制层，不持久化。 */
  cancelHangup?: { confirmed: boolean; note: string };
}

export interface AiCallerDevice {
  address: string;
  name?: string | null;
  paired?: boolean;
  connected?: boolean;
  hfp?: boolean;
  recovering?: boolean;
}

export interface AiCallerTranscriptEvent {
  role?: string;
  text?: string;
}

const PHONE_RE = /^\+?\d{3,15}$/;
const PHONE_IN_TEXT = /(?<!\d)(?:100\d{2}|95\d{3,4}|123\d{2}|\+?\d[\d\s-]{6,}\d)(?!\d)/;
const AI_CALLER_LIVE_STATES = new Set(['dialing', 'answering', 'starting', 'active', 'ending']);
const AI_CALLER_TERMINAL_STATES = new Set(['ended', 'completed', 'finished', 'done', 'failed', 'cancelled', 'canceled', 'disconnected', 'hung_up']);
const VOICE_BOT_TERMINAL_STATES = new Set(['done', 'failed', 'ended', 'cancelled', 'canceled']);
const AI_CALLER_RETRY_CODES = new Set(['line_busy', 'line_recovering', 'device_recovering']);
// 这些 503 均在拨号前由 ai-caller 预检拦截，确定尚未发出真实呼叫，可安全标记失败而非 unknown。
const AI_CALLER_PREDIAL_503_CODES = new Set([
  'ai_provider_not_configured',
  'ai_model_unavailable',
  'install_server_ai_dependencies',
  'server_stopping',
]);

/** 把用户对"还缺什么"的回答并入参数：号码 → phone；其余文字 → goal（还没有目的时）或 extra。参数变了就重建计划。 */
export function applyAnswers(cp: PhoneCheckpoint, answers: string[]): void {
  for (const a of answers) {
    const args = (cp.args ??= {});
    let rest = a.trim();
    const m = rest.match(PHONE_IN_TEXT);
    if (m) {
      args.phone = m[0].replace(/[\s-]/g, '');
      rest = rest.replace(m[0], '').replace(/(电话|号码|手机|是|：|:|，|,|。)/g, '').trim();
    }
    if (rest.length >= 2) {
      if (!args.restaurant && !args.goal) args.goal = rest;
      else args.extra = args.extra ? `${args.extra}；${rest}` : rest;
    }
    cp.plan = undefined; // 计划随参数重建，审批与新计划重新绑定
  }
}

export function buildPlan(args: Record<string, any>): { plan?: PhonePlan; missing?: string } {
  const phone = String(args.phone ?? '').replace(/[\s-]/g, '');
  if (!phone || !PHONE_RE.test(phone)) return { missing: '对方的电话号码' };
  if (!args.restaurant && !args.goal) return { missing: '要问什么（餐厅名，或这通电话的目的）' };
  const n = Number(args.party_size);
  return {
    plan: {
      phone,
      restaurant: args.restaurant || undefined,
      goal: args.goal || undefined,
      date: args.date || undefined,
      time: args.time || undefined,
      party_size: Number.isFinite(n) && n > 0 ? n : undefined,
      extra: args.extra || undefined,
      callee: args.callee || undefined,
      context: args.context || undefined,
      authorize: typeof args.authorize === 'string' && args.authorize.trim() ? args.authorize.trim() : undefined,
      calleeFirst: typeof args.calleeFirst === 'boolean' ? args.calleeFirst : undefined,
      menuHints: args.menuHints && typeof args.menuHints === 'object' && !Array.isArray(args.menuHints)
        ? Object.fromEntries(
            Object.entries(args.menuHints as Record<string, unknown>)
              .filter(([, v]) => typeof v === 'string' && v.trim().length > 0)
              .map(([k, v]) => [k, String(v).trim()]),
          )
        : undefined,
      mode: 'inquire', // 默认只问不订：真下单或受限办理仅在审批卡显式展示 authorize 边界后由机主批准
    },
  };
}

export function describePlan(p: PhonePlan): string {
  if (p.restaurant) return `给「${p.restaurant}」（${p.phone}）打电话，问${p.date ?? '今天'} ${p.time ?? '18:00'} ${p.party_size ?? 2} 位有没有位子${p.extra ? `（${p.extra}）` : ''}。只问不订。`;
  const boundary = p.authorize
    ? `授权边界：${p.authorize}（遇短信验证码、服务密码或任何超界条件立即暂停记录交回机主）。`
    : '只问不办。';
  return `给${p.callee ? `「${p.callee}」` : ''}${p.phone} 打电话：${p.goal}${p.context ? `（已知：${p.context}）` : ''}。${boundary}`;
}

/** 把通用电话计划转换为 ai-caller 的任务结构（严格保持只问不订、不泄露隐私与如实说明 AI 身份）。 */
export function buildAiCallerTask(p: PhonePlan): { purpose: string; outcome: string; content: string; source: 'editor' } {
  const safetyRules = [
    '说话自然口语化，每次一两句短话，不要像念表。',
    '对方问起身份时如实说明你是替主人打电话的 AI 助理。',
    '只问不订、只问不办：不要答应付款、定金或办理业务，不要主动报手机号、验证码或身份证号。',
    '不清楚的事情如实说不清楚，绝不编造；拿到明确结论后道谢并说再见。',
  ].join('\n');
  if (p.restaurant) {
    const date = p.date ?? '今天';
    const time = p.time ?? '18:00';
    const size = p.party_size ?? 2;
    const extra = p.extra ? `，其他要求：${p.extra}` : '';
    return {
      purpose: `向「${p.restaurant}」询问${date} ${time} ${size} 位是否有座`,
      outcome: '确认是否有位子、大厅/包间、是否需排队或留位规则（只问不订）',
      content: `给餐厅「${p.restaurant}」打电话，询问${date} ${time} ${size} 个人有没有位子${extra}。\n${safetyRules}`,
      source: 'editor',
    };
  }
  const target = p.callee ? `「${p.callee}」` : '对方';
  return {
    purpose: `给${target}打电话咨询：${p.goal}`,
    outcome: '拿到明确答复要点（只问不办）',
    content: `给${target}打电话，咨询目的：${p.goal}${p.context ? `\n已知信息：${p.context}` : ''}\n${safetyRules}`,
    source: 'editor',
  };
}

/** 从 ai-caller 控制台设备列表中选出目标已配对手机。 */
export function selectAiCallerDevice(devices: AiCallerDevice[], wanted?: string): { device?: AiCallerDevice; error?: string } {
  const paired = devices.filter((d) => d && typeof d.address === 'string' && d.paired !== false);
  const query = wanted?.trim().toLowerCase();
  if (query) {
    const matched = paired.filter((d) => d.address.toLowerCase() === query || (d.name ?? '').trim().toLowerCase() === query);
    if (matched.length === 1) return { device: matched[0] };
    if (matched.length === 0) return { error: `ai-caller 未找到指定已配对手机「${wanted}」，请先在控制台配对。` };
    return { error: `ai-caller 匹配到多部同名手机「${wanted}」，请改用蓝牙地址指定。` };
  }
  const connected = paired.filter((d) => d.connected);
  if (connected.length === 1) return { device: connected[0] };
  if (paired.length === 1) return { device: paired[0] };
  if (paired.length === 0) return { error: 'ai-caller 暂无已配对手机，请先在控制台完成蓝牙配对。' };
  return { error: `ai-caller 已配对 ${paired.length} 部手机，请在配置 phone.device 中指定目标蓝牙地址或名称。` };
}

/** 合并同说话人连续转写片段，便于向用户清晰汇报对话。 */
export function mergeTranscriptLines(events: AiCallerTranscriptEvent[]): { role: string; text: string }[] {
  const lines: { role: string; text: string }[] = [];
  for (const ev of events) {
    const role = typeof ev?.role === 'string' ? ev.role : '';
    const text = typeof ev?.text === 'string' ? ev.text : '';
    if (!role || !text) continue;
    const prev = lines[lines.length - 1];
    if (prev && prev.role === role) prev.text += text;
    else lines.push({ role, text });
  }
  return lines.map((l) => ({ role: l.role, text: l.text.trim() })).filter((l) => l.text.length > 0);
}

const FAIL_HINT: Record<string, string> = {
  dial_failed: '没拨通：无人接听或对方拒接。可以稍后让我再打一次。',
  phone_locked: '线路手机锁屏了，没有拨出。请解锁手机或打开常亮后让我再打。',
  audio_failed: 'Mac 音频链路异常（BlackHole/scrcpy），一般重启音频服务可恢复。',
  dialer_unavailable: '所选线路没有配置。',
  timeout: '通话超时。',
  line_error: '线路脚本异常。',
  ai_provider_not_configured: '未配置语音模型密钥（PA_REALTIME_API_KEY / 标准 DASHSCOPE_API_KEY 或 OPENAI_API_KEY），已阻止拨号。',
  token_plan_key_unsupported: '当前百炼密钥为 Token Plan（sk-sp-），不支持 Realtime 实时语音 WebSocket；请在 .env 中配置标准百炼密钥 PA_REALTIME_API_KEY，已阻止拨号。',
  ai_model_unavailable: '实时语音模型暂不可用，请检查网络与模型凭据。',
  device_not_found: 'ai-caller 未找到已配对的目标手机。',
  device_not_ready: '手机蓝牙免提（HFP）未就绪，请检查手机蓝牙连接。',
  phone_disconnected: '通话期间手机蓝牙已断开。',
  invalid_number: '电话号码格式不被网关接受。',
  invalid_phone_number: '电话号码格式不被 Portal 通话接口接受。',
  server_stopping: 'ai-caller 网关正在关闭。',
  unauthorized: 'Portal 鉴权失败（401），请核对 phone.portalToken / MOBILERUN_DEVICE_TOKEN。',
  missing_token: 'Portal 通话缺少 Bearer Token，请配置 phone.portalToken / portalTokenFile 或 MOBILERUN_DEVICE_TOKEN。',
  default_dialer_required: 'Mobilerun Portal 尚未开启「PA 通话能力（默认电话应用）」，未发起拨号。请在手机 Portal 设置页授权后重试。',
  call_permission_required: 'Mobilerun Portal 缺少拨号权限（CALL_PHONE），请在手机系统设置授权后重试。',
  call_already_active: '手机当前已有通话进行中，稍后再试。',
};

const PORTAL_CALL_LIVE_STATES = new Set(['dialing', 'ringing', 'active', 'holding']);

function apiErrorCode(body: any, status: number): string {
  const nested = body?.error && typeof body.error === 'object' ? body.error.code : undefined;
  if (typeof nested === 'string' && nested) return nested;
  if (typeof body?.error === 'string' && body.error) return body.error;
  return `http_${status}`;
}

async function ensureAiCallerDeviceReady(
  f: typeof fetch,
  base: string,
  wanted?: string,
): Promise<{ device?: AiCallerDevice; error?: string }> {
  let consoleRes: Response;
  try {
    consoleRes = await f(`${base}/v1/console`, { signal: AbortSignal.timeout(10_000) });
  } catch {
    return { error: `无法连接 ai-caller 网关（${base}），请确认服务已启动。` };
  }
  const snapshot = (await consoleRes.json().catch(() => ({}))) as any;
  if (!consoleRes.ok || !Array.isArray(snapshot?.devices)) {
    const code = apiErrorCode(snapshot, consoleRes.status);
    return { error: FAIL_HINT[code] ?? `ai-caller 状态检查失败（${code}）。` };
  }
  const picked = selectAiCallerDevice(snapshot.devices, wanted);
  if (!picked.device) return { error: picked.error };
  let device = picked.device;
  if (device.recovering) return { error: '手机线路正在恢复中，请稍后再试。' };
  if (device.connected && device.hfp) return { device };

  // 已配对但未连接：先尝试拉起蓝牙 HFP 连接，再核对一次状态（此步未拨号，失败不产生 unknown）。
  let connRes: Response;
  try {
    connRes = await f(`${base}/v1/management/${encodeURIComponent(device.address)}/connect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(25_000),
    });
  } catch {
    return { error: `连接手机蓝牙（${device.name ?? device.address}）超时，请检查手机蓝牙是否开启。` };
  }
  if (!connRes.ok) {
    const body = (await connRes.json().catch(() => ({}))) as any;
    const code = apiErrorCode(body, connRes.status);
    return { error: FAIL_HINT[code] ?? `连接手机蓝牙失败（${code}）。` };
  }
  try {
    const recheck = await f(`${base}/v1/console`, { signal: AbortSignal.timeout(10_000) });
    const next = (await recheck.json().catch(() => ({}))) as any;
    const refreshed = Array.isArray(next?.devices)
      ? (next.devices as AiCallerDevice[]).find((d) => d.address.toLowerCase() === device.address.toLowerCase())
      : undefined;
    if (refreshed && refreshed.connected && refreshed.hfp) return { device: refreshed };
  } catch {
    // 落入下方未就绪报错
  }
  return { error: FAIL_HINT.device_not_ready };
}

async function pollAiCaller(
  cp: PhoneCheckpoint,
  tools: WorkerTools,
  opts: PhoneOptions,
  f: typeof fetch,
  base: string,
): Promise<WorkerOutcome> {
  const expectedId = normalizeCallId(cp.callId);
  const id = encodeURIComponent(expectedId ?? cp.callId!);
  let item: any = {};
  try {
    const res = await f(`${base}/v1/conversations/${id}`, { signal: AbortSignal.timeout(15_000) });
    if (res.ok) {
      const parsed = await res.json().catch(() => ({}));
      const respId = normalizeCallId((parsed as any)?.id);
      if (expectedId && (!respId || respId !== expectedId)) {
        tools.log(`忽略 ai-caller 状态回执 ID 不匹配（expected=${expectedId}, got=${String((parsed as any)?.id ?? '空')}）`);
      } else {
        item = parsed;
      }
    }
  } catch (err) {
    tools.log(`查 ai-caller 通话状态失败：${(err as Error).message}`);
  }
  const now = tools.now().getTime();
  const state = typeof item?.state === 'string' ? item.state : '';

  if (state === 'ended') {
    let lines: { role: string; text: string }[] = [];
    try {
      const trRes = await f(`${base}/v1/conversations/${id}/transcript`, { signal: AbortSignal.timeout(15_000) });
      if (trRes.ok) {
        const tr = (await trRes.json().catch(() => ({}))) as any;
        if (Array.isArray(tr?.events)) lines = mergeTranscriptLines(tr.events);
      }
    } catch (err) {
      tools.log(`拉取 ai-caller 通话转写失败：${(err as Error).message}`);
    }
    const durationSec =
      typeof item.answeredAt === 'number' && typeof item.endedAt === 'number' && item.endedAt >= item.answeredAt
        ? Math.round(item.endedAt - item.answeredAt)
        : undefined;
    const out: string[] = [];
    if (lines.length) {
      out.push(`通话已结束${durationSec ? `（约 ${durationSec} 秒）` : ''}，对话记录：`);
      for (const l of lines) out.push(`- ${l.role === 'ai' ? 'AI' : '对方'}：${l.text}`);
    } else {
      out.push(`通话已结束${durationSec ? `（约 ${durationSec} 秒）` : ''}，未采集到对话转写。`);
    }
    return { status: 'done', summary: out.join('\n') };
  }

  if (state && !AI_CALLER_LIVE_STATES.has(state)) {
    const code = typeof item?.error === 'string' && item.error ? item.error : state;
    return { status: 'failed', error: FAIL_HINT[code] ?? `电话失败（${code}）。` };
  }

  const started = cp.startedAt ? new Date(cp.startedAt).getTime() : now;
  if (now - started > opts.maxMinutes * 60_000) {
    return { status: 'failed', error: `电话 ${cp.callId} 超过 ${opts.maxMinutes} 分钟仍无结果（状态 ${state || '未知'}），已停止等待。` };
  }
  return {
    status: 'waiting_event',
    checkpoint: cp,
    wakeAt: new Date(now + opts.pollSec * 1000).toISOString(),
    note: `电话进行中：${state || '未知'}`,
  };
}

async function ensurePortalCallReady(client: PortalCallHttpClient): Promise<{ status?: PortalCallStatus; error?: string }> {
  let st: PortalCallStatus;
  try {
    st = await client.getStatus();
  } catch (err) {
    if (err instanceof PortalCallError) {
      return { error: FAIL_HINT[err.code] ?? err.message };
    }
    return { error: `无法连接手机 Portal 通话服务：${(err as Error).message}` };
  }
  if (!st.defaultDialer) {
    return { error: FAIL_HINT.default_dialer_required };
  }
  if (!st.shellRunning || !st.callAudioReady) {
    return { error: '手机 uid 2000 底座或 call_audio 音频引擎未就绪，请先在 Portal 中启动 Shell Access 后重试。' };
  }
  return { status: st };
}

function matchPortalActiveCall(
  active: PortalCallSnapshot | null | undefined,
  expectedCallId: string | undefined,
): { kind: 'none' } | { kind: 'invalid' } | { kind: 'other'; activeId: string } | { kind: 'same'; activeId: string; state: string } {
  if (!active) return { kind: 'none' };
  const activeId = normalizeCallId(active.callId);
  const state = typeof active.state === 'string' ? active.state.trim() : '';
  if (!activeId || !state) return { kind: 'invalid' };
  const expectedId = normalizeCallId(expectedCallId);
  if (!expectedId) return { kind: 'invalid' };
  if (activeId !== expectedId) return { kind: 'other', activeId };
  return { kind: 'same', activeId, state };
}

async function pollPortalCall(
  cp: PhoneCheckpoint,
  tools: WorkerTools,
  opts: PhoneOptions,
  client: PortalCallHttpClient,
): Promise<WorkerOutcome> {
  const registry = opts.realtimeRegistry ?? defaultPortalRealtimeRegistry;
  const targetCallId = normalizeCallId(cp.callId);
  const bridge = targetCallId ? registry.get(targetCallId) : undefined;
  const now = tools.now().getTime();

  if (bridge?.isFinished) {
    await bridge.waitUntilFinalized();
    if (bridge.isPhoneHangupPending) {
      const retryReceipt = await bridge.hangupAndClose('auto_hangup_retry');
      if (!retryReceipt.confirmed) {
        let phoneStatus: PortalCallStatus | undefined;
        try {
          phoneStatus = await client.getStatus(5_000);
        } catch (err) {
          tools.log(`复核未确认挂断通话状态失败：${(err as Error).message}`);
        }
        const activeMatch = matchPortalActiveCall(phoneStatus?.activeCall, targetCallId);
        const stillLive = !phoneStatus || activeMatch.kind === 'invalid' || (activeMatch.kind === 'same' && activeMatch.state !== 'ended');
        if (!stillLive) {
          bridge.markPhoneEnded();
        } else {
          const started = cp.startedAt ? new Date(cp.startedAt).getTime() : now;
          if (now - started > opts.maxMinutes * 60_000) {
            registry.delete(targetCallId!);
            const detail = retryReceipt.reason ? `（${retryReceipt.reason}）` : '';
            return {
              status: 'failed',
              error: `电话 ${targetCallId} 超过 ${opts.maxMinutes} 分钟且尚未确认手机端挂断${detail}，请立刻核对手机通话状态。`,
            };
          }
          const stateHint = activeMatch.kind === 'same'
            ? `手机仍为 ${activeMatch.state}`
            : activeMatch.kind === 'invalid'
              ? '手机状态缺少有效 callId'
              : (retryReceipt.reason ?? 'Portal 暂不可达');
          return {
            status: 'waiting_event',
            checkpoint: cp,
            wakeAt: new Date(now + opts.pollSec * 1000).toISOString(),
            note: `实时语音连接已断开，尚未确认手机端挂断（${stateHint}），正在持续重试；可取消再次请求挂断`,
          };
        }
      }
    }
    const snap = bridge.snapshot();
    registry.delete(targetCallId!);
    if (snap.state === 'failed' && !snap.transcript.some((item) => item.role === 'callee' || item.role === 'ai')) {
      return { status: 'failed', error: snap.error ?? 'Portal 实时语音通话异常中断。' };
    }
    return { status: 'done', summary: formatPortalCallOutcome(snap) };
  }

  let st: PortalCallStatus | undefined;
  try {
    st = await client.getStatus();
  } catch (err) {
    tools.log(`查 Portal 通话状态失败：${(err as Error).message}`);
  }
  const activeMatch = matchPortalActiveCall(st?.activeCall, targetCallId);

  if (st && (activeMatch.kind === 'none' || activeMatch.kind === 'other' || (activeMatch.kind === 'same' && activeMatch.state === 'ended'))) {
    if (bridge) {
      await bridge.hangupAndClose('status_ended');
      await bridge.waitUntilFinalized();
      const snap = bridge.snapshot();
      registry.delete(targetCallId!);
      return { status: 'done', summary: formatPortalCallOutcome(snap) };
    }
    const persisted = targetCallId ? readPersistedPortalCallResult(opts.callsDir, targetCallId) : undefined;
    if (persisted) {
      return { status: 'done', summary: persisted };
    }
    const started = cp.startedAt ? new Date(cp.startedAt).getTime() : now;
    const durationSec = Math.max(0, Math.round((now - started) / 1000));
    return {
      status: 'done',
      summary: `Portal 通话已结束（callId=${targetCallId ?? cp.callId}${durationSec > 0 ? `，约 ${durationSec} 秒` : ''}）。`,
    };
  }

  const state = activeMatch.kind === 'same' ? activeMatch.state : '';
  if (state && !PORTAL_CALL_LIVE_STATES.has(state)) {
    if (bridge) {
      await bridge.hangupAndClose(`state_${state}`);
      registry.delete(targetCallId!);
    }
    return { status: 'failed', error: `Portal 通话异常结束（状态 ${state}）。` };
  }

  const started = cp.startedAt ? new Date(cp.startedAt).getTime() : now;
  if (now - started > opts.maxMinutes * 60_000) {
    if (bridge) {
      await bridge.hangupAndClose('timeout');
      registry.delete(targetCallId!);
    }
    try { await client.hangup(targetCallId); } catch { /* ignore */ }
    return {
      status: 'failed',
      error: `电话 ${targetCallId ?? cp.callId} 超过 ${opts.maxMinutes} 分钟仍无结果（状态 ${state || '未知'}），已尝试挂断并停止等待。`,
    };
  }
  const snap = bridge?.snapshot();
  const turnsNote = snap && snap.transcript.length > 0 ? ` · 已记录 ${snap.transcript.length} 条对话` : '';
  return {
    status: 'waiting_event',
    checkpoint: cp,
    wakeAt: new Date(now + opts.pollSec * 1000).toISOString(),
    note: `Portal 通话进行中：${state || snap?.state || '未知'}${turnsNote}`,
  };
}

/** 取消正在进行的电话任务：Portal 立即停掉语音桥并向手机挂断；非 Portal 后端真查状态确认，绝不零请求误报已挂断。 */
export async function cancelPhoneCall(
  task: Pick<Task, 'id'>,
  cp: PhoneCheckpoint | undefined,
  opts: PhoneOptions,
): Promise<{ confirmed: boolean; note: string } | undefined> {
  const backend = resolvePhoneBackend(opts);
  const callId = normalizeCallId(cp?.callId);
  if (!callId) return undefined;
  if (backend !== 'portal-call') {
    const status = await checkPhoneStop(task, cp, opts);
    if (status.confirmed) return status;
    return {
      confirmed: false,
      note: `${backend} 线路（${callId}）不支持远程主动挂断，${status.note}`,
    };
  }
  const registry = opts.realtimeRegistry ?? defaultPortalRealtimeRegistry;
  const bridgeReceipt = await registry.hangup(callId, 'user_cancelled');
  let confirmed = bridgeReceipt?.confirmed ?? false;
  let reason = bridgeReceipt?.reason;
  if (!bridgeReceipt) {
    const portalUrl = (opts.portalUrl ?? opts.baseUrl).replace(/\/+$/, '');
    const token = resolvePortalToken(opts);
    if (!token) {
      reason = '缺少 Portal 鉴权 Token，无法向手机确认挂断';
    } else {
      const client = new PortalCallHttpClient({ baseUrl: portalUrl, token });
      const httpReceipt = await confirmPortalHangup(client, callId, 5_000);
      confirmed = httpReceipt.confirmed;
      reason = httpReceipt.reason;
    }
  }
  if (confirmed) {
    markPersistedPortalCallEnded(opts.callsDir, callId, 'user_cancelled');
    return {
      confirmed: true,
      note: `已挂断 Portal 通话（${callId}）。`,
    };
  }
  const detail = reason ? `（${reason}）` : '';
  return {
    confirmed: false,
    note: `尚未确认手机端挂断（Portal 通话 ${callId}）${detail}，请立刻核对手机通话状态。`,
  };
}

/** 只读复查已取消通话是否已在远端结束：覆盖 portal-call / ai-caller / voice-bot，绝不对未确认通话零请求报 confirmed=true。 */
export async function checkPhoneStop(
  _task: Pick<Task, 'id'>,
  cp: PhoneCheckpoint | undefined,
  opts: PhoneOptions,
): Promise<{ confirmed: boolean; note: string }> {
  const backend = resolvePhoneBackend(opts);
  const callId = normalizeCallId(cp?.callId);
  if (!callId) {
    return { confirmed: false, note: '缺少通话编号，无法复核通话是否已结束，请核对手机通话状态。' };
  }
  if (backend === 'ai-caller') {
    const f = opts.fetch ?? fetch;
    const base = opts.baseUrl.replace(/\/+$/, '');
    try {
      const res = await f(`${base}/v1/conversations/${encodeURIComponent(callId)}`, { signal: AbortSignal.timeout(5_000) });
      if (!res.ok) {
        return { confirmed: false, note: `暂时无法确认 ai-caller 通话（${callId}）状态（HTTP ${res.status}），请核对手机通话状态。` };
      }
      const item = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const returnedId = normalizeCallId(item?.id);
      if (!returnedId || returnedId !== callId) {
        return { confirmed: false, note: `ai-caller 状态回执编号与目标通话不匹配（目标 ${callId}，返回 ${String(item?.id ?? '空')}），请核对手机通话状态。` };
      }
      const rawState = typeof item?.state === 'string' ? item.state.trim() : '';
      const state = rawState.toLowerCase();
      if (!state) {
        return { confirmed: false, note: `ai-caller 状态回执缺少有效状态（${callId}），请核对手机通话状态。` };
      }
      if (AI_CALLER_TERMINAL_STATES.has(state)) {
        return { confirmed: true, note: `已确认 ai-caller 通话已结束（${callId}，状态 ${state}）。` };
      }
      return { confirmed: false, note: `ai-caller 通话（${callId}）仍处于 ${rawState} 状态（未确认结束），请立刻在手机核对并手动挂断。` };
    } catch (err) {
      const detail = (err as Error)?.message || '未知网络错误';
      return { confirmed: false, note: `无法连接 ai-caller 网关核实通话（${callId}）（${detail}），请立刻核对手机通话状态。` };
    }
  }
  if (backend === 'voice-bot') {
    const f = opts.fetch ?? fetch;
    const base = opts.baseUrl.replace(/\/+$/, '');
    try {
      const res = await f(`${base}/calls/${encodeURIComponent(callId)}`, { signal: AbortSignal.timeout(5_000) });
      if (!res.ok) {
        return { confirmed: false, note: `暂时无法确认 voice-bot 通话（${callId}）状态（HTTP ${res.status}），请核对手机通话状态。` };
      }
      const item = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const returnedId = normalizeCallId(item?.call_id ?? item?.id);
      if (!returnedId || returnedId !== callId) {
        return { confirmed: false, note: `voice-bot 状态回执编号与目标通话不匹配（目标 ${callId}，返回 ${String(item?.call_id ?? item?.id ?? '空')}），请核对手机通话状态。` };
      }
      const rawSt = typeof item?.status === 'string' ? item.status.trim() : '';
      const st = rawSt.toLowerCase();
      if (!st) {
        return { confirmed: false, note: `voice-bot 状态回执缺少有效状态（${callId}），请核对手机通话状态。` };
      }
      if (VOICE_BOT_TERMINAL_STATES.has(st)) {
        return { confirmed: true, note: `已确认 voice-bot 通话已结束（${callId}，状态 ${st}）。` };
      }
      return { confirmed: false, note: `voice-bot 通话（${callId}）仍处于 ${rawSt} 状态（未确认结束），请立刻核对并手动挂断。` };
    } catch (err) {
      const detail = (err as Error)?.message || '未知网络错误';
      return { confirmed: false, note: `无法连接 voice-bot 服务核实通话（${callId}）（${detail}），请立刻核对手机通话状态。` };
    }
  }
  const portalUrl = (opts.portalUrl ?? opts.baseUrl).replace(/\/+$/, '');
  const token = resolvePortalToken(opts);
  if (!token) {
    return { confirmed: false, note: `尚未确认手机端挂断（Portal 通话 ${callId}）（缺少 Portal 鉴权 Token）。` };
  }
  try {
    const client = new PortalCallHttpClient({ baseUrl: portalUrl, token });
    const st = await client.getStatus(5_000);
    const activeMatch = matchPortalActiveCall(st.activeCall, callId);
    if (activeMatch.kind === 'invalid') {
      return { confirmed: false, note: `Portal 通话状态缺少有效 callId，无法确认手机端挂断（${callId}）。` };
    }
    if (activeMatch.kind === 'none' || activeMatch.kind === 'other' || (activeMatch.kind === 'same' && activeMatch.state === 'ended')) {
      markPersistedPortalCallEnded(opts.callsDir, callId, 'status_confirmed');
      return { confirmed: true, note: `已确认手机端 Portal 通话已挂断（${callId}）。` };
    }
    return { confirmed: false, note: `手机端 Portal 通话（${callId}）仍处于 ${activeMatch.state} 状态，请核对手机。` };
  } catch (err) {
    const detail = err instanceof PortalCallError ? err.message : `无法连接手机 Portal（${(err as Error)?.message || '未知网络错误'}）`;
    return { confirmed: false, note: `尚未确认手机端挂断（Portal 通话 ${callId}）（${detail}）。` };
  }
}

export async function phoneCall(task: Task, cp: PhoneCheckpoint, answers: string[], tools: WorkerTools, opts: PhoneOptions): Promise<WorkerOutcome> {
  const f = opts.fetch ?? fetch;
  const base = opts.baseUrl.replace(/\/+$/, '');
  const backend: PhoneBackend = resolvePhoneBackend(opts);
  const portalClient = backend === 'portal-call'
    ? new PortalCallHttpClient({
        baseUrl: (opts.portalUrl ?? base).replace(/\/+$/, ''),
        token: resolvePortalToken(opts),
      })
    : undefined;
  if (answers.length && !cp.callId) applyAnswers(cp, answers);

  // 1. 计划
  if (!cp.plan) {
    const { plan, missing } = buildPlan(cp.args ?? {});
    if (!plan) return { status: 'waiting_user', reason: 'question', prompt: `要打这通电话还缺：${missing}。请直接回复补充，我再发起审批。`, checkpoint: cp };
    cp.plan = plan;
  }
  const plan = cp.plan;

  // 2. 审批（与计划绑定，计划变了要重新审批；ai-caller / portal-call 真机拨号始终走人工审批）
  const auto = tools.autoApprove('phone_call', { ...plan, backend, dialer: opts.dialer });
  if (!auto && (!cp.approvalId || !tools.isApproved(cp.approvalId, plan))) {
    cp.approvalId = tools.requestApproval(`打电话：${plan.restaurant ?? plan.callee ?? plan.phone}`, plan);
    return { status: 'waiting_user', reason: 'approval', prompt: `请审批：${describePlan(plan)}`, checkpoint: cp, approvalId: cp.approvalId };
  }
  if (auto && !cp.approvalId) {
    cp.approvalId = `auto_${createHash('sha1').update(JSON.stringify(plan)).digest('hex').slice(0, 12)}`;
    await tools.notify(`测试模式，跳过审批（mock 线路）：${describePlan(plan)}`);
  }

  // 3. 发起（登记操作，重启后不重拨）
  if (!cp.callId) {
    if (tools.mobileSignal?.aborted) {
      return { status: 'failed', error: '任务已取消，未发起拨号。' };
    }
    let aiCallerDevice: AiCallerDevice | undefined;
    let preparedBridge: PortalRealtimeBridge | undefined;
    const portalBaseUrl = (opts.portalUrl ?? base).replace(/\/+$/, '');
    const portalToken = backend === 'portal-call' ? resolvePortalToken(opts) : '';
    const usePortalRealtime = backend === 'portal-call' && opts.realtime?.enabled !== false;

    if (backend === 'ai-caller') {
      const ready = await ensureAiCallerDeviceReady(f, base, opts.device);
      if (tools.mobileSignal?.aborted) return { status: 'failed', error: '任务已取消，未发起拨号。' };
      if (!ready.device) return { status: 'failed', error: ready.error ?? FAIL_HINT.device_not_ready };
      aiCallerDevice = ready.device;
    }
    if (backend === 'portal-call') {
      const ready = await ensurePortalCallReady(portalClient!);
      if (tools.mobileSignal?.aborted) return { status: 'failed', error: '任务已取消，未发起拨号。' };
      if (!ready.status) return { status: 'failed', error: ready.error ?? FAIL_HINT.default_dialer_required };
      if (usePortalRealtime) {
        try {
          preparedBridge = new PortalRealtimeBridge({
            portalUrl: portalBaseUrl,
            portalToken,
            plan,
            realtime: opts.realtime,
            voice: opts.voice,
            maxMinutes: opts.maxMinutes,
            callsDir: opts.callsDir,
            env: opts.env,
            summarizeCall: opts.summarizeCall,
            createModelWs: opts.createRealtimeWs,
            onProgress: (_snap, line) => tools.log(line),
            log: (msg) => tools.log(msg),
          });
          await preparedBridge.prepareModel();
          if (tools.mobileSignal?.aborted) {
            preparedBridge.abortPrepared();
            return { status: 'failed', error: '任务已取消，未发起拨号。' };
          }
        } catch (err) {
          preparedBridge?.abortPrepared();
          if (tools.mobileSignal?.aborted) {
            return { status: 'failed', error: '任务已取消，未发起拨号。' };
          }
          if (err instanceof PortalCallError) {
            return { status: 'failed', error: FAIL_HINT[err.code] ?? err.message };
          }
          return { status: 'failed', error: `实时语音模型预连接失败（未拨号）：${(err as Error).message}` };
        }
      }
    }

    if (tools.mobileSignal?.aborted) {
      preparedBridge?.abortPrepared();
      return { status: 'failed', error: '任务已取消，未发起拨号。' };
    }

    const act = tools.actions.prepare('phone_call', cp.approvalId!, plan);
    cp.actionId = act.id;
    if (act.state === 'committed' && act.result) {
      preparedBridge?.abortPrepared();
      cp.callId = act.result;
    } else if (act.state === 'unknown') {
      preparedBridge?.abortPrepared();
      return { status: 'failed', outcome: 'unknown', traceStatus: 'incomplete', error: '上次拨号结果不明。请先核对通话记录，不会再次拨打。' };
    } else {
      tools.actions.markUnknown(act.id);
      if (backend === 'portal-call') {
        try {
          const placed = await portalClient!.place(plan.phone, opts.silent ?? true);
          const placedId = normalizeCallId(placed?.callId);
          if (!placedId) {
            preparedBridge?.abortPrepared();
            return { status: 'failed', outcome: 'unknown', traceStatus: 'incomplete', error: 'Portal 拨号回执缺少 callId。请先核对通话记录，不会再次拨打。' };
          }
          cp.callId = placedId;
          cp.startedAt = tools.now().toISOString();
          tools.actions.commit(act.id, cp.callId);
          // 拨号在途期间被用户取消：立刻接管迟到返回的 callId 挂断，绝不丢弃挂断入口
          if (tools.mobileSignal?.aborted) {
            preparedBridge?.abortPrepared();
            const receipt = await confirmPortalHangup(portalClient!, cp.callId, 5_000);
            if (receipt.confirmed) {
              markPersistedPortalCallEnded(opts.callsDir, cp.callId, 'cancelled_in_flight');
              cp.cancelHangup = { confirmed: true, note: `已挂断 Portal 通话（${cp.callId}）。` };
            } else {
              const detail = receipt.reason ? `（${receipt.reason}）` : '';
              cp.cancelHangup = {
                confirmed: false,
                note: `尚未确认手机端挂断（Portal 通话 ${cp.callId}）${detail}，请立刻核对手机通话状态。`,
              };
            }
            return {
              status: 'waiting_event',
              checkpoint: cp,
              wakeAt: new Date(tools.now().getTime() + 30_000).toISOString(),
              note: cp.cancelHangup.note,
            };
          }
          if (preparedBridge) {
            const registry = opts.realtimeRegistry ?? defaultPortalRealtimeRegistry;
            registry.set(cp.callId, preparedBridge, task.id);
            try {
              await preparedBridge.attachCall(cp.callId);
            } catch (wsErr) {
              if (tools.mobileSignal?.aborted) {
                const confirmed = !preparedBridge.isPhoneHangupPending;
                if (confirmed) {
                  registry.delete(cp.callId);
                  markPersistedPortalCallEnded(opts.callsDir, cp.callId, 'cancelled_during_ws_connect');
                }
                cp.cancelHangup = confirmed
                  ? { confirmed: true, note: `已挂断 Portal 通话（${cp.callId}）。` }
                  : {
                      confirmed: false,
                      note: `尚未确认手机端挂断（Portal 通话 ${cp.callId}）（音频流握手失败且挂断未确认），请立刻核对手机通话状态。`,
                    };
                return {
                  status: 'waiting_event',
                  checkpoint: cp,
                  wakeAt: new Date(tools.now().getTime() + 30_000).toISOString(),
                  note: cp.cancelHangup.note,
                };
              }
              if (preparedBridge.isPhoneHangupPending) {
                return {
                  status: 'waiting_event',
                  checkpoint: cp,
                  wakeAt: new Date(tools.now().getTime() + opts.pollSec * 1000).toISOString(),
                  note: `已拨号但无法接通手机音频流（${(wsErr as Error).message}），且尚未确认手机端挂断，正在持续重试；可取消再次请求挂断`,
                };
              }
              registry.delete(cp.callId);
              return { status: 'failed', error: `已尝试拨号但无法接通手机音频流（已自动挂断）：${(wsErr as Error).message}` };
            }
            if (tools.mobileSignal?.aborted) {
              const receipt = await preparedBridge.hangupAndClose('user_cancelled');
              if (receipt.confirmed) {
                registry.delete(cp.callId);
                markPersistedPortalCallEnded(opts.callsDir, cp.callId, 'cancelled_after_ws_connect');
                cp.cancelHangup = { confirmed: true, note: `已挂断 Portal 通话（${cp.callId}）。` };
              } else {
                const detail = receipt.reason ? `（${receipt.reason}）` : '';
                cp.cancelHangup = {
                  confirmed: false,
                  note: `尚未确认手机端挂断（Portal 通话 ${cp.callId}）${detail}，请立刻核对手机通话状态。`,
                };
              }
              return {
                status: 'waiting_event',
                checkpoint: cp,
                wakeAt: new Date(tools.now().getTime() + 30_000).toISOString(),
                note: cp.cancelHangup.note,
              };
            }
          }
          const voiceTag = preparedBridge ? ` · 实时语音 ${preparedBridge.config.model}` : '';
          await tools.notify(`在打了：${describePlan(plan)}（线路 Portal 单 APK · ${opts.silent === false ? '常规音频' : '静默接管'}${voiceTag}）`);
        } catch (err) {
          preparedBridge?.abortPrepared();
          if (err instanceof PortalCallError) {
            if (err.statusCode === 409 && err.code === 'call_already_active') {
              tools.actions.fail(act.id, err.code);
              cp.actionId = undefined;
              return { status: 'waiting_event', checkpoint: cp, wakeAt: new Date(tools.now().getTime() + opts.pollSec * 2000).toISOString(), note: '线路忙，稍后再拨' };
            }
            if (err.statusCode >= 400 && err.statusCode < 500) {
              tools.actions.fail(act.id, `${err.statusCode} ${err.code}`);
              return { status: 'failed', error: FAIL_HINT[err.code] ?? err.message };
            }
            return { status: 'failed', outcome: 'unknown', traceStatus: 'incomplete', error: 'Portal 拨号回执异常。请先核对通话记录，不会再次拨打。' };
          }
          return { status: 'failed', outcome: 'unknown', traceStatus: 'incomplete', error: '没有收到 Portal 拨号回执。请先核对通话记录，不会再次拨打。' };
        }
      } else {
        let res: Response;
        try {
          if (backend === 'ai-caller') {
            const payload: Record<string, unknown> = {
              address: aiCallerDevice!.address,
              number: plan.phone,
              task: buildAiCallerTask(plan),
            };
            if (opts.voice) payload.voice = opts.voice;
            res = await f(`${base}/v1/conversations`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(payload),
              signal: AbortSignal.timeout(30_000),
            });
          } else {
            res = await f(`${base}/calls`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ ...plan, dialer: opts.dialer }),
              signal: AbortSignal.timeout(15_000),
            });
          }
        } catch {
          return { status: 'failed', outcome: 'unknown', traceStatus: 'incomplete', error: '没有收到拨号回执。请先核对通话记录，不会再次拨打。' };
        }
        const body = (await res.json().catch(() => ({}))) as any;
        const errCode = apiErrorCode(body, res.status);
        if (res.status === 409 && (backend === 'voice-bot' || AI_CALLER_RETRY_CODES.has(errCode))) {
          tools.actions.fail(act.id, errCode || 'line_busy');
          cp.actionId = undefined;
          return { status: 'waiting_event', checkpoint: cp, wakeAt: new Date(tools.now().getTime() + opts.pollSec * 2000).toISOString(), note: '线路忙，稍后再拨' };
        }
        const rawCallId = backend === 'ai-caller' ? body?.id : body?.call_id;
        const placedId = normalizeCallId(rawCallId);
        const isSafePredial503 = backend === 'ai-caller' && res.status === 503 && AI_CALLER_PREDIAL_503_CODES.has(errCode);
        if ((res.status >= 500 && !isSafePredial503) || (res.ok && !placedId)) {
          return { status: 'failed', outcome: 'unknown', traceStatus: 'incomplete', error: '拨号回执不完整。请先核对通话记录，不会再次拨打。' };
        }
        if (!res.ok) {
          tools.actions.fail(act.id, `${res.status} ${errCode}`);
          const detail = typeof body?.detail === 'string' ? `（${body.detail}）` : '';
          return { status: 'failed', error: FAIL_HINT[errCode] ?? `电话服务拒绝了请求：${errCode}${detail}` };
        }
        cp.callId = placedId!;
        cp.startedAt = tools.now().toISOString();
        tools.actions.commit(act.id, cp.callId);
        if (tools.mobileSignal?.aborted) {
          const receipt = await cancelPhoneCall(task, cp, opts) ?? {
            confirmed: false,
            note: `${backend} 线路（${cp.callId}）不支持远程主动挂断，请立刻核对手机通话状态并手动挂断。`,
          };
          cp.cancelHangup = receipt;
          return {
            status: 'waiting_event',
            checkpoint: cp,
            wakeAt: new Date(tools.now().getTime() + 30_000).toISOString(),
            note: receipt.note,
          };
        }
        const lineLabel = backend === 'ai-caller'
          ? `蓝牙 HFP · ${aiCallerDevice?.name ?? aiCallerDevice?.address ?? '默认手机'}`
          : (body.dialer ?? opts.dialer ?? '默认');
        await tools.notify(`在打了：${describePlan(plan)}（线路 ${lineLabel}）`);
      }
    }
  }

  // 4. 查结果
  if (backend === 'portal-call') return pollPortalCall(cp, tools, opts, portalClient!);
  if (backend === 'ai-caller') return pollAiCaller(cp, tools, opts, f, base);

  let st: any = {};
  const expectedVbId = normalizeCallId(cp.callId);
  try {
    const res = await f(`${base}/calls/${encodeURIComponent(expectedVbId ?? cp.callId!)}`, { signal: AbortSignal.timeout(15_000) });
    if (res.ok) {
      const parsed = await res.json().catch(() => ({}));
      const respId = normalizeCallId((parsed as any)?.call_id ?? (parsed as any)?.id);
      if (expectedVbId && (!respId || respId !== expectedVbId)) {
        tools.log(`忽略 voice-bot 状态回执 ID 不匹配（expected=${expectedVbId}, got=${String((parsed as any)?.call_id ?? (parsed as any)?.id ?? '空')}）`);
      } else {
        st = parsed;
      }
    }
  } catch (err) {
    tools.log(`查电话状态失败：${(err as Error).message}`);
    st = {};
  }
  const now = tools.now().getTime();
  if (st.status === 'done') {
    const r = st.result ?? {};
    const lines = [r.summary ?? '通话结束，但没有摘要。'];
    if (r.conditions) lines.push(`条件：${r.conditions}`);
    if (r.next_step) lines.push(`下一步：${r.next_step}`);
    if (Array.isArray(r.key_facts) && r.key_facts.length) lines.push(`要点：${r.key_facts.join('；')}`);
    if (r.duration_s) lines.push(`通话 ${Math.round(r.duration_s)} 秒${st.recording ? `，录音 ${st.recording}` : ''}`);
    return { status: 'done', summary: lines.join('\n') };
  }
  if (st.status === 'failed') {
    const code = st.error?.code ?? 'unknown';
    return { status: 'failed', error: `${FAIL_HINT[code] ?? `电话失败（${code}）`}${st.error?.detail ? `\n${String(st.error.detail).slice(-300)}` : ''}` };
  }
  const started = cp.startedAt ? new Date(cp.startedAt).getTime() : now;
  if (now - started > opts.maxMinutes * 60_000) return { status: 'failed', error: `电话 ${cp.callId} 超过 ${opts.maxMinutes} 分钟仍无结果（状态 ${st.status ?? '未知'}），已停止等待。` };
  return { status: 'waiting_event', checkpoint: cp, wakeAt: new Date(now + opts.pollSec * 1000).toISOString(), note: `电话进行中：${st.status ?? '未知'}` };
}
