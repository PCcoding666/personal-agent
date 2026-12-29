// Portal 单 APK 通话 × 实时语音大模型（默认阿里百炼 Qwen-Omni-Realtime）全双工桥接器：
// - 拨号前预检并预连实时语音模型 WS（fail-closed：密钥无效或 Token Plan 密钥绝不发起真实拨号）；
// - 拨通后直连 Portal `/pa/call/ws`（绕过本机 HTTP_PROXY/Clash），双向转发 16 kHz/24 kHz PCM；
// - 客户端侧 20 ms 匀速播放队列，防止突发 TTS 音频挤爆手机端 PortalCallAudioEngine 2 秒缓冲；
// - 支持对方打断即时停播（audio.clear + response.cancel）、原生工具调用（send_dtmf / hangup_call）；
// - 自动落盘双声道 16 kHz WAV 录音（左=对方，右=AI）、逐句转写（transcript.json）与结构化摘要（result.json）。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  PORTAL_AUDIO_FRAME_BYTES,
  PORTAL_AUDIO_FRAME_MS,
  PORTAL_AUDIO_SAMPLE_RATE,
  Pcm16Framer,
  PortalCallError,
  PortalCallHttpClient,
  PortalCallWsClient,
  confirmPortalHangup,
  normalizeCallId,
  resamplePcm16Mono,
  type PortalCallWsEvent,
  type PortalHangupReceipt,
} from './portal-call.ts';

export type PortalRealtimeProvider = 'qwen' | 'openai';

export interface PortalRealtimeConfig {
  /** 是否启用实时语音对话大脑（默认 true；仅显式设为 false 时退回纯信令拨号模式） */
  enabled?: boolean;
  /** 实时语音模型提供方（默认 qwen：国内直连低延迟，无需代理，中文客服体验最佳） */
  provider?: PortalRealtimeProvider;
  /** 模型名（qwen 默认 qwen3.8-omni-flash-realtime；openai 默认 gpt-realtime） */
  model?: string;
  /** 音色（qwen 默认 longanlingxin；openai 默认 marin） */
  voice?: string;
  /** 百炼地域（默认 cn-beijing） */
  region?: 'cn-beijing' | 'ap-southeast-1';
  /** 百炼输入音频转写模型（默认 qwen3-asr-flash-realtime） */
  asrModel?: string;
  /** VAD 模式（默认 server_vad，避免 semantic_vad 吞掉“哦/嗯”开头的中文短句） */
  vadType?: 'server_vad' | 'semantic_vad';
  /** VAD 断句静音阈值毫秒（默认 600） */
  vadSilenceMs?: number;
  /** 双方长时间静默兜底挂断秒数（默认 45，留足 10010 转人工等待时间） */
  idleHangupSec?: number;
  /** 可选自定义 Realtime WebSocket 地址（测试或私有部署用） */
  url?: string;
  /** 可选直接传入 API Key（仅供内存测试；生产请使用环境变量） */
  apiKey?: string;
  /** API Key 环境变量名（qwen 默认 PA_REALTIME_API_KEY；openai 默认 OPENAI_API_KEY） */
  apiKeyEnv?: string;
  /** 可选直接传入百炼 Workspace ID */
  workspaceId?: string;
  /** Workspace ID 环境变量名（默认 PA_REALTIME_WORKSPACE_ID） */
  workspaceIdEnv?: string;
  /** 预连接握手超时毫秒（默认 10000） */
  connectTimeoutMs?: number;
}

export interface PortalCallPlanLike {
  phone: string;
  restaurant?: string;
  goal?: string;
  date?: string;
  time?: string;
  party_size?: number;
  extra?: string;
  callee?: string;
  context?: string;
  authorize?: string;
  calleeFirst?: boolean;
  menuHints?: Record<string, string>;
}

export interface PortalTranscriptItem {
  t: number;
  role: 'callee' | 'ai' | 'system';
  text: string;
}

export interface PortalCallSummary {
  summary: string;
  outcome?: string;
  key_facts?: string[];
  conditions?: string;
  next_step?: string;
}

export type PortalCallSummarizer = (
  plan: PortalCallPlanLike,
  transcript: PortalTranscriptItem[],
) => Promise<PortalCallSummary | null>;

export interface RealtimeWsLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (ev: any) => void): void;
}

export interface ResolvedRealtimeVoiceConfig {
  provider: PortalRealtimeProvider;
  url: string;
  headers: Record<string, string>;
  model: string;
  voice: string;
  asrModel: string;
  vadType: 'server_vad' | 'semantic_vad';
  vadSilenceMs: number;
  idleHangupSec: number;
  inputSampleRate: number;
  outputSampleRate: number;
  connectTimeoutMs: number;
}

export interface PortalRealtimeSessionSnapshot {
  callId: string;
  state: 'preparing' | 'dialing' | 'active' | 'ended' | 'failed';
  reason?: string;
  error?: string;
  provider: PortalRealtimeProvider;
  model: string;
  durationSec: number;
  dtmfSent: string[];
  bargeInCount: number;
  downlinkFrames: number;
  uplinkFrames: number;
  transcript: PortalTranscriptItem[];
  summary?: PortalCallSummary;
  recordDir?: string;
  recordingPath?: string;
  transcriptPath?: string;
  resultPath?: string;
}

export interface PortalCallLiveLine {
  t: number;
  clock: string;
  role: 'callee' | 'ai' | 'system';
  text: string;
}

export interface PortalCallLiveView {
  callId: string;
  state: PortalRealtimeSessionSnapshot['state'];
  startedAt: string;
  answeredAt?: string;
  durationSec: number;
  timer: string;
  callee?: string;
  phone?: string;
  dtmfSent: string[];
  lines: PortalCallLiveLine[];
  statusText: string;
  finalizing?: boolean;
}

export interface PortalRealtimeBridgeOptions {
  portalUrl: string;
  portalToken: string;
  plan: PortalCallPlanLike;
  realtime?: PortalRealtimeConfig;
  voice?: string;
  maxMinutes: number;
  callsDir?: string;
  env?: NodeJS.ProcessEnv;
  summarizeCall?: PortalCallSummarizer;
  createModelWs?: (url: string, headers: Record<string, string>) => RealtimeWsLike;
  onProgress?: (snap: PortalRealtimeSessionSnapshot, progressLine: string) => void;
  heartbeatMs?: number;
  log?: (msg: string) => void;
}

export function formatCallTimer(sec: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

const TOKEN_PLAN_KEY_RE = /^sk-sp-/i;
const WORKSPACE_RE = /^[a-z0-9][a-z0-9-]{2,63}$/i;
const DTMF_DIGITS_RE = /^[0-9*#,]{1,16}$/;
const HOTLINE_PHONE_RE = /^(?:100\d{2}|95\d{3,4}|123\d{2}|400\d{7})$/;
const HOTLINE_CALLEE_RE = /客服|联通|移动|电信|银行|航空|热线|运营商|售后/;
const MOBILE_PHONE_RE = /(?<!\d)1\d{6}(\d{4})(?!\d)/g;
const GOODBYE_RE = /\[END\]|(?:再见|拜拜)[。！!~～\s]*$/;
const HOTLINE_HUMAN_OR_RESULT_RE = /工号|人工客服|人工坐席|为您服务|帮您查|查到您|违约金|拆机费|光猫|套餐.{0,12}元|月租.{0,12}元|合约到期|可降档|最低.{0,8}元/;
const HOTLINE_VALID_STOP_RE = /下班|非人工服务时间|服务时间已过|暂停人工|工作时间|明天再|无人接听|验证码|服务密码|刷脸|签字|本人办理|本人确认|营业厅|违约金|已完成|已办理|已确认/;
const HOTLINE_MIN_VAD_SILENCE_MS = 1100;
const HOTLINE_EARLY_HANGUP_WINDOW_SEC = 75;
const HOTLINE_MAX_EARLY_HANGUP_REJECTS = 2;
const MAX_UPLINK_QUEUE_FRAMES = 1500; // 最多缓存 30 秒 20 ms 帧，避免极端内存增长
const MAX_DTMF_CALLS = 12;
const INITIAL_PREFILL_FRAMES = 2; // 40 ms 初始预热，兼顾零欠载与瞬时打断

export function isServiceHotline(plan: PortalCallPlanLike): boolean {
  if (typeof plan.calleeFirst === 'boolean') return plan.calleeFirst;
  const digits = plan.phone.replace(/[\s-]/g, '');
  if (HOTLINE_PHONE_RE.test(digits)) return true;
  const label = `${plan.callee ?? ''} ${plan.goal ?? ''}`;
  return HOTLINE_CALLEE_RE.test(label);
}

export function maskMobilePhones<T>(value: T): T {
  if (typeof value === 'string') {
    return value.replace(MOBILE_PHONE_RE, (_m, last4: string) => `1******${last4}`) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => maskMobilePhones(item)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = maskMobilePhones(v);
    }
    return out as T;
  }
  return value;
}

/**
 * 解析并校验实时语音模型配置与凭据（在真正拨号前 fail-closed 拦截缺键或 Token Plan 密钥）。
 */
export function resolveRealtimeVoiceConfig(
  cfg: PortalRealtimeConfig | undefined,
  opts: { voice?: string; env?: NodeJS.ProcessEnv } = {},
): ResolvedRealtimeVoiceConfig {
  const env = opts.env ?? process.env;
  const provider: PortalRealtimeProvider = cfg?.provider ?? 'qwen';
  const vadType = cfg?.vadType === 'semantic_vad' ? 'semantic_vad' : 'server_vad';
  const vadSilenceMs = Number.isFinite(cfg?.vadSilenceMs) && (cfg!.vadSilenceMs! >= 200)
    ? Math.round(cfg!.vadSilenceMs!)
    : 600;
  const idleHangupSec = Number.isFinite(cfg?.idleHangupSec) && (cfg!.idleHangupSec! >= 10)
    ? Math.round(cfg!.idleHangupSec!)
    : 45;
  const connectTimeoutMs = Number.isFinite(cfg?.connectTimeoutMs) && (cfg!.connectTimeoutMs! >= 500)
    ? Math.round(cfg!.connectTimeoutMs!)
    : 10_000;

  if (provider === 'openai') {
    const keyEnv = cfg?.apiKeyEnv?.trim() || 'OPENAI_API_KEY';
    const apiKey = (cfg?.apiKey || env.PA_OPENAI_API_KEY || env[keyEnv] || '').trim();
    if (!apiKey) {
      throw new PortalCallError(
        'ai_provider_not_configured',
        503,
        `缺少 OpenAI 实时语音密钥（${keyEnv}），已阻止拨号。`,
      );
    }
    const model = (cfg?.model || env.OPENAI_REALTIME_MODEL || 'gpt-realtime').trim();
    const voice = (cfg?.voice || opts.voice || 'marin').trim();
    const rawBase = (env.OPENAI_API_BASE || 'https://api.openai.com').trim().replace(/\/+$/, '');
    const wsBase = rawBase.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
    const url = (cfg?.url || `${wsBase}/v1/realtime?model=${encodeURIComponent(model)}`).trim();
    return {
      provider: 'openai',
      url,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'OpenAI-Beta': 'realtime=v1',
      },
      model,
      voice,
      asrModel: cfg?.asrModel?.trim() || 'whisper-1',
      vadType,
      vadSilenceMs,
      idleHangupSec,
      inputSampleRate: 24_000,
      outputSampleRate: 24_000,
      connectTimeoutMs,
    };
  }

  // 默认：阿里百炼 Qwen-Omni-Realtime（国内直连低延迟，天然适配 16 kHz 输入 + 24 kHz 输出 + 中文 ASR）
  const keyEnv = cfg?.apiKeyEnv?.trim() || 'PA_REALTIME_API_KEY';
  const explicitKey = (cfg?.apiKey || env[keyEnv] || '').trim();
  const fallbackKey = (env.DASHSCOPE_API_KEY || '').trim();
  if (explicitKey && TOKEN_PLAN_KEY_RE.test(explicitKey)) {
    throw new PortalCallError(
      'token_plan_key_unsupported',
      503,
      `${keyEnv} 是百炼 Token Plan 密钥，不支持 Realtime 语音 WebSocket；请配置标准百炼密钥（PA_REALTIME_API_KEY），已阻止拨号。`,
    );
  }
  if (!explicitKey && fallbackKey && TOKEN_PLAN_KEY_RE.test(fallbackKey)) {
    throw new PortalCallError(
      'token_plan_key_unsupported',
      503,
      '当前 DASHSCOPE_API_KEY 为百炼 Token Plan 密钥，不支持 Realtime 语音 WebSocket；请在 .env 中配置标准百炼密钥 PA_REALTIME_API_KEY 与 PA_REALTIME_WORKSPACE_ID，已阻止拨号。',
    );
  }
  const apiKey = explicitKey || fallbackKey;
  if (!apiKey) {
    throw new PortalCallError(
      'ai_provider_not_configured',
      503,
      `未配置百炼实时语音密钥（${keyEnv} 或标准 DASHSCOPE_API_KEY），已阻止拨号。`,
    );
  }

  const wsEnv = cfg?.workspaceIdEnv?.trim() || 'PA_REALTIME_WORKSPACE_ID';
  const workspaceId = (cfg?.workspaceId || env[wsEnv] || env.DASHSCOPE_WORKSPACE_ID || '').trim();
  const region = cfg?.region === 'ap-southeast-1'
    ? 'ap-southeast-1'
    : (env.PA_REALTIME_REGION === 'ap-southeast-1' ? 'ap-southeast-1' : 'cn-beijing');
  const model = (cfg?.model || env.QWEN_REALTIME_MODEL || 'qwen3.8-omni-flash-realtime').trim();
  const voice = (cfg?.voice || opts.voice || env.QWEN_VOICE || 'longanlingxin').trim();
  const asrModel = (cfg?.asrModel || 'qwen3-asr-flash-realtime').trim();
  const url = (cfg?.url?.trim())
    || (workspaceId && WORKSPACE_RE.test(workspaceId)
      ? `wss://${workspaceId}.${region}.maas.aliyuncs.com/api-ws/v1/realtime?model=${encodeURIComponent(model)}`
      : `wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=${encodeURIComponent(model)}`);

  return {
    provider: 'qwen',
    url,
    headers: { Authorization: `Bearer ${apiKey}` },
    model,
    voice,
    asrModel,
    vadType,
    vadSilenceMs,
    idleHangupSec,
    inputSampleRate: 16_000,
    outputSampleRate: 24_000,
    connectTimeoutMs,
  };
}

/** 构造面向真实通话（含 10010 语音导航 + 人工客服协商）的中文系统指令。 */
export function buildPortalCallInstructions(plan: PortalCallPlanLike): string {
  const hotline = isServiceHotline(plan);
  const target = plan.restaurant
    ? `餐厅「${plan.restaurant}」`
    : plan.callee
      ? `「${plan.callee}」（${plan.phone}）`
      : `号码 ${plan.phone}`;
  const mission = plan.restaurant
    ? `询问 ${plan.date ?? '今天'} ${plan.time ?? '18:00'} ${plan.party_size ?? 2} 个人有没有位子${plan.extra ? `（${plan.extra}）` : ''}`
    : `${plan.goal ?? '咨询业务'}${plan.extra ? `（补充：${plan.extra}）` : ''}`;

  const authBoundary = plan.authorize?.trim()
    ? [
        `授权办理边界（机主已明确授权）：${plan.authorize.trim()}`,
        '仅当对方人工客服明确口头确认完全满足上述授权条件时，才代表机主同意办理并确认生效时间。',
        '只要出现任何超界条件（如违约金大于 0、新月租超标、合约限制、强制捆绑业务、或客服表述模糊未明确确认），立刻停止办理，问清并复述具体方案、违约金数额与合约到期日，然后说明“我需要向机主确认后再决定，谢谢，再见”并结束通话。',
      ].join('\n')
    : '只问不办、只问不订：严禁口头答应办理、变更、开通、退订、付款或留定金；对方要求确认办理时说“我先跟机主确认下，稍后再联系，谢谢，再见”。';

  const ivrGuidance = hotline
    ? [
        '语音导航与转人工铁律（必须严格执行）：',
        '- 第一步目标是转接真人人工客服！刚接通遇到智能语音机器人或自动导航播报时，先耐心听完播报不要抢话，也绝不要把套餐降档、取消宽带、授权边界等长篇诉求直接抛给机器人。',
        '- 听到语音机器人问候或询问“您要办理什么业务”时，直接清晰简短地说“转人工客服”；如果机器人继续追问办什么业务，只简短回答“套餐变更，转人工客服”。',
        '- 听到按键提示（如“人工服务请按 0”“宽带/套餐变更请按 X”）时，立刻调用 send_dtmf 工具发送对应数字键，按键后保持安静等待下一段播报或接通人工，不要把按键念出来；听到“正在为您转接”“请稍候”或等待音乐时保持完全安静。',
        '- 严禁听到语音机器人一句“很抱歉”“没听清”“暂无法办理”或对方只播报了片段就挂断电话！必须再次清晰要求“请帮我转人工客服”或按语音导航键重试（至少尝试 3 轮以上）。',
        '- 只有在以下三种情况才允许调用 hangup_call 挂断：① 已经接通真人客服并聊完核心诉求或触发授权/验证码边界；② 系统明确播报“当前已过人工服务时间/人工坐席已下班”；③ 多次尝试转人工仍确认无法继续。',
        '- 确认对面是真人客服（如“您好，工号 XXX 为您服务”）后再自然清晰说明核心诉求。',
      ].join('\n')
    : '开场单刀直入，对方接通说“喂/您好”后直接用一两句口语化短话说明来意。';

  const hintsLine = plan.menuHints && Object.keys(plan.menuHints).length > 0
    ? `已知导航按键参考：${Object.entries(plan.menuHints).map(([k, v]) => `${k}→按${v}`).join('；')}（以实际听到的播报为准）。`
    : '';

  return [
    `你正在替机主拨打电话给${target}。`,
    `通话目标：${mission}`,
    plan.context ? `已知背景信息：${plan.context}` : '',
    hintsLine,
    '',
    '对话风格：',
    '- 自然口语化、礼貌坚定，每次只说 1–2 句短话，避免念稿和冗长复述。',
    '- 对方插话时立刻停下来听对方说完。',
    '- 针对目标追问关键事实（新套餐名称、月租、是否完全取消宽带、有无违约金/拆机费/光猫归还要求、合约期、生效时间）。',
    '- 拿到清晰结果后，用一句话复核核心要点，礼貌说“好的谢谢，再见”，再调用 hangup_call 工具挂断。',
    '',
    ivrGuidance,
    '',
    '不可突破的安全底线：',
    `- ${authBoundary}`,
    '- 严禁提供或编造短信验证码、服务密码、身份证号、银行卡号、支付密码。只要流程要求短信验证码、服务密码或本人刷脸/签字才能继续，立刻暂停办理，问清后续办理步骤和条件，礼貌说明“涉及密码/验证码需要机主本人处理，我记下方案转告机主，谢谢，再见”并调用 hangup_call 结束通话。',
    '- 对方问你是不是 AI 或问你身份时，如实说明你是替机主致电的 AI 助理，不否认不编造。',
    '- 严禁编造任何数字、套餐名、违约金或承诺；听不清就请对方重复一遍。',
  ].filter(Boolean).join('\n');
}

/** 将左右声道（16 kHz / 16-bit LE）合成为标准 44 字节头 RIFF/WAVE 双声道文件。 */
export function encodeStereoPcm16Wav(left: Buffer, right: Buffer, sampleRate = PORTAL_AUDIO_SAMPLE_RATE): Buffer {
  const leftSamples = Math.floor(left.length / 2);
  const rightSamples = Math.floor(right.length / 2);
  const totalSamples = Math.max(leftSamples, rightSamples);
  const dataBytes = totalSamples * 4; // 2 channels * 2 bytes/sample
  const out = Buffer.alloc(44 + dataBytes);

  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + dataBytes, 4);
  out.write('WAVE', 8, 'ascii');
  out.write('fmt ', 12, 'ascii');
  out.writeUInt32LE(16, 16); // PCM chunk size
  out.writeUInt16LE(1, 20); // PCM format
  out.writeUInt16LE(2, 22); // stereo: L=callee, R=AI
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(sampleRate * 4, 28); // byteRate = sampleRate * channels * bytesPerSample
  out.writeUInt16LE(4, 32); // blockAlign
  out.writeUInt16LE(16, 34); // bitsPerSample
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(dataBytes, 40);

  let offset = 44;
  for (let i = 0; i < totalSamples; i++) {
    const l = i < leftSamples ? left.readInt16LE(i * 2) : 0;
    const r = i < rightSamples ? right.readInt16LE(i * 2) : 0;
    out.writeInt16LE(l, offset);
    out.writeInt16LE(r, offset + 2);
    offset += 4;
  }
  return out;
}

export function formatPortalCallOutcome(snap: PortalRealtimeSessionSnapshot): string {
  const lines: string[] = [];
  const dur = snap.durationSec > 0 ? `（约 ${snap.durationSec} 秒）` : '';
  if (snap.summary?.summary) {
    lines.push(snap.summary.summary);
    if (snap.summary.conditions) lines.push(`条件/限制：${snap.summary.conditions}`);
    if (Array.isArray(snap.summary.key_facts) && snap.summary.key_facts.length > 0) {
      lines.push(`要点：${snap.summary.key_facts.join('；')}`);
    }
    if (snap.summary.next_step) lines.push(`下一步：${snap.summary.next_step}`);
  } else {
    lines.push(`Portal 实时语音通话已结束${dur}。`);
  }
  const spoken = snap.transcript.filter((item) => item.role === 'callee' || item.role === 'ai');
  if (spoken.length > 0) {
    lines.push('对话记录：');
    for (const item of snap.transcript) {
      const tag = item.role === 'ai' ? 'AI' : item.role === 'callee' ? '对方' : '系统';
      lines.push(`- [${item.t.toFixed(1)}s] ${tag}：${maskMobilePhones(item.text)}`);
    }
  } else if (!snap.summary?.summary) {
    lines.push('未采集到语音对话转写。');
  }
  if (snap.dtmfSent.length > 0) {
    lines.push(`已发送按键：${snap.dtmfSent.join('、')}`);
  }
  if (snap.recordDir) {
    lines.push(`归档目录：${snap.recordDir}`);
  }
  return lines.join('\n');
}

const REALTIME_TOOLS = [
  {
    type: 'function',
    name: 'send_dtmf',
    description: '向正在进行的通话线路发送电话按键 DTMF（如 10010 语音导航提示“人工服务请按 0”时传 digits="0"）。只传数字与 * # ,，发送后安静等待下一句播报。',
    parameters: {
      type: 'object',
      properties: {
        digits: { type: 'string', description: '要按的电话按键字符串，仅允许 0-9、*、# 和逗号（逗号表示 500ms 停顿）' },
      },
      required: ['digits'],
    },
  },
  {
    type: 'function',
    name: 'hangup_call',
    description: '在已经礼貌说完再见并完成通话目标（或遇到验证码/服务密码/违约金等必须交回机主的情况）后，挂断当前电话。',
    parameters: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: '简短说明挂断原因' },
      },
    },
  },
] as const;

export class PortalRealtimeBridge {
  private readonly opts: PortalRealtimeBridgeOptions;
  private readonly resolved: ResolvedRealtimeVoiceConfig;
  private readonly instructions: string;
  private readonly calleeFirst: boolean;
  private readonly log: (msg: string) => void;

  private callId = '';
  private state: PortalRealtimeSessionSnapshot['state'] = 'preparing';
  private endReason?: string;
  private endError?: string;
  private startedMono = Date.now();
  private startedAtIso = new Date().toISOString();
  private answeredMono?: number;
  private answeredAtIso?: string;
  private endedMono?: number;
  private lastActivityMono = Date.now();

  private modelWs?: RealtimeWsLike;
  private portalWs?: PortalCallWsClient;
  private portalHttp: PortalCallHttpClient;

  private closed = false;
  private finalized = false;
  private callActive = false;
  private greetingSent = false;
  private responding = false;
  private calleeSpeaking = false;
  private hangupAfterAudio = false;
  private earlyHangupRejects = 0;
  private pendingGoodbyeTimer?: NodeJS.Timeout;
  private pacerTimer?: NodeJS.Timeout;
  private idleTimer?: NodeJS.Timeout;
  private heartbeatTimer?: NodeJS.Timeout;
  private maxDurationTimer?: NodeJS.Timeout;

  private readonly uplinkFramer = new Pcm16Framer(PORTAL_AUDIO_FRAME_BYTES);
  private readonly uplinkQueue: Buffer[] = [];
  private readonly leftChunks: Buffer[] = [];
  private readonly rightChunks: Buffer[] = [];
  private leftBytes = 0;
  private rightBytes = 0;
  private readonly maxAudioChannelBytes: number;

  private readonly transcript: PortalTranscriptItem[] = [];
  private readonly streamedResponses = new Map<string, string>();
  private readonly streamedCallee = new Map<string, string>();
  private readonly recordedCalleeItemIds = new Set<string>();
  private readonly dtmfSent: string[] = [];
  private bargeInCount = 0;
  private downlinkFrames = 0;
  private uplinkFrames = 0;
  private silenceKickSent = false;

  private summary?: PortalCallSummary;
  private recordDir?: string;
  private recordingPath?: string;
  private transcriptPath?: string;
  private resultPath?: string;
  private hangupConfirmed = false;
  private inFlightHangup?: Promise<PortalHangupReceipt>;
  private finalizePromise?: Promise<void>;

  constructor(opts: PortalRealtimeBridgeOptions) {
    this.opts = opts;
    this.resolved = resolveRealtimeVoiceConfig(opts.realtime, { voice: opts.voice, env: opts.env });
    this.instructions = buildPortalCallInstructions(opts.plan);
    this.calleeFirst = isServiceHotline(opts.plan);
    this.log = opts.log ?? (() => {});
    this.portalHttp = new PortalCallHttpClient({
      baseUrl: opts.portalUrl,
      token: opts.portalToken,
    });
    const maxSec = Math.max(60, Math.min(30 * 60, Math.round((opts.maxMinutes + 2) * 60)));
    this.maxAudioChannelBytes = maxSec * PORTAL_AUDIO_SAMPLE_RATE * 2;
  }

  get config(): ResolvedRealtimeVoiceConfig {
    return this.resolved;
  }

  get isFinished(): boolean {
    return this.finalized || this.state === 'ended' || this.state === 'failed';
  }

  /** 本地音频桥已进入收尾/结束，但手机端通话挂断尚未获得 Portal 明确确认。 */
  get isPhoneHangupPending(): boolean {
    return Boolean(this.callId) && !this.hangupConfirmed;
  }

  markPhoneEnded(): void {
    this.hangupConfirmed = true;
    if (this.finalized) this.persistArtifacts();
  }

  snapshot(): PortalRealtimeSessionSnapshot {
    const endAt = this.endedMono ?? Date.now();
    const startAt = this.answeredMono ?? this.startedMono;
    const durationSec = Math.max(0, Math.round((endAt - startAt) / 1000));
    return {
      callId: this.callId,
      state: this.state,
      reason: this.endReason,
      error: this.endError,
      provider: this.resolved.provider,
      model: this.resolved.model,
      durationSec,
      dtmfSent: [...this.dtmfSent],
      bargeInCount: this.bargeInCount,
      downlinkFrames: this.downlinkFrames,
      uplinkFrames: this.uplinkFrames,
      transcript: this.transcript.map((item) => ({ ...item })),
      summary: this.summary ? { ...this.summary } : undefined,
      recordDir: this.recordDir,
      recordingPath: this.recordingPath,
      transcriptPath: this.transcriptPath,
      resultPath: this.resultPath,
    };
  }

  /** 生成面向 `/lab` 工作台的实时通话视图（计时 + 最近滚动字幕，已脱敏手机号）。 */
  liveSnapshot(maxLines = 16): PortalCallLiveView {
    const snap = this.snapshot();
    const timer = formatCallTimer(snap.durationSec);
    const lines: PortalCallLiveLine[] = snap.transcript.slice(-maxLines).map((item) => ({
      t: item.t,
      clock: formatCallTimer(item.t),
      role: item.role,
      text: maskMobilePhones(item.text),
    }));
    // 若对方正在说话且已有流式中间转写，追加到末尾作为实时字幕（不写入持久化 transcript）
    const activeCalleePartial = [...this.streamedCallee.values()].map((s) => s.trim()).filter(Boolean).at(-1);
    if (activeCalleePartial && !this.closed && lines.at(-1)?.text !== maskMobilePhones(activeCalleePartial)) {
      const tNow = Math.max(0, Math.round((Date.now() - (this.answeredMono ?? this.startedMono)) / 100) / 10);
      lines.push({
        t: tNow,
        clock: formatCallTimer(tNow),
        role: 'callee',
        text: `${maskMobilePhones(activeCalleePartial)}…`,
      });
    }
    const statusText = snap.state === 'active'
      ? `通话中 ${timer}`
      : snap.state === 'dialing'
        ? `拨号中 ${timer}`
        : snap.state === 'preparing'
          ? '准备通话中'
          : !this.finalized
            ? `整理纪要中 ${timer}`
            : this.isPhoneHangupPending
              ? `待确认挂断 ${timer}`
              : snap.state === 'failed'
                ? `通话异常 ${timer}`
                : `已挂断 ${timer}`;
    return {
      callId: snap.callId,
      state: snap.state,
      startedAt: this.startedAtIso,
      ...(this.answeredAtIso ? { answeredAt: this.answeredAtIso } : {}),
      durationSec: snap.durationSec,
      timer,
      callee: this.opts.plan.callee ?? this.opts.plan.restaurant,
      phone: this.opts.plan.phone ? maskMobilePhones(this.opts.plan.phone) : undefined,
      dtmfSent: snap.dtmfSent,
      lines: lines.slice(-maxLines),
      statusText,
      finalizing: (snap.state === 'ended' || snap.state === 'failed') && !this.finalized,
    };
  }

  /**
   * 拨号前预连实时语音大模型并完成 session.update 校验。
   * 若鉴权失败、模型不可用或网络超时，直接抛 PortalCallError，绝不触碰真机拨号。
   */
  async prepareModel(): Promise<void> {
    const wsFactory = this.opts.createModelWs
      ?? ((url: string, headers: Record<string, string>) => new WebSocket(url, { headers } as any) as unknown as RealtimeWsLike);

    let ws: RealtimeWsLike;
    try {
      ws = wsFactory(this.resolved.url, this.resolved.headers);
    } catch (err) {
      throw new PortalCallError(
        'ai_model_unavailable',
        503,
        `无法初始化实时语音连接（${this.resolved.provider}/${this.resolved.model}）：${(err as Error).message}`,
      );
    }
    this.modelWs = ws;

    await new Promise<void>((resolveReady, rejectReady) => {
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          try { ws.close(1000, 'prepare_failed'); } catch { /* ignore */ }
          this.modelWs = undefined;
          rejectReady(err);
        } else {
          resolveReady();
        }
      };

      const timer = setTimeout(() => {
        done(new PortalCallError(
          'ai_model_unavailable',
          503,
          `连接实时语音模型超时（${this.resolved.provider}/${this.resolved.model}），已阻止拨号。`,
        ));
      }, this.resolved.connectTimeoutMs);

      ws.addEventListener('open', () => {
        try {
          ws.send(JSON.stringify(this.buildSessionUpdatePayload()));
        } catch (err) {
          done(new PortalCallError('ai_model_unavailable', 503, `发送 session.update 失败：${(err as Error).message}`));
        }
      });

      ws.addEventListener('message', (ev: { data: unknown }) => {
        void this.decodeWsText(ev.data).then((raw) => {
          if (!raw) return;
          let event: Record<string, any>;
          try {
            event = JSON.parse(raw) as Record<string, any>;
          } catch {
            return;
          }
          if (!settled) {
            if (event.type === 'session.updated') {
              done();
              return;
            }
            if (event.type === 'error') {
              const msg = String(event.error?.message ?? event.error?.code ?? 'realtime_error');
              done(new PortalCallError('ai_model_unavailable', 503, `实时语音模型拒绝会话配置：${msg}`));
              return;
            }
          }
          this.handleModelEvent(event);
        });
      });

      ws.addEventListener('error', (ev: any) => {
        const msg = String(ev?.message ?? ev?.error?.message ?? 'WebSocket 连接失败');
        if (!settled) {
          done(new PortalCallError('ai_model_unavailable', 503, `实时语音模型连接失败：${msg}`));
        } else if (!this.closed) {
          this.addLine('system', `实时语音连接异常：${msg}`);
          void this.hangupAndClose('model_error', `实时语音连接中断：${msg}`);
        }
      });

      ws.addEventListener('close', (ev: any) => {
        const code = typeof ev?.code === 'number' ? ev.code : 1006;
        const reason = typeof ev?.reason === 'string' ? ev.reason : '';
        if (!settled) {
          done(new PortalCallError(
            'ai_model_unavailable',
            503,
            `实时语音模型连接在就绪前关闭（code=${code}${reason ? `, ${reason}` : ''}），已阻止拨号。`,
          ));
        } else if (!this.closed) {
          this.addLine('system', `实时语音模型连接关闭（code=${code}）`);
          void this.hangupAndClose('model_closed');
        }
      });
    });
  }

  /** 拨号拿到 callId 后立刻接入 Portal `/pa/call/ws` 并启动全双工音频循环。 */
  async attachCall(callId: string): Promise<void> {
    this.callId = normalizeCallId(callId) ?? callId.trim();
    this.state = 'dialing';
    this.startedMono = Date.now();
    this.startedAtIso = new Date(this.startedMono).toISOString();
    this.lastActivityMono = this.startedMono;
    const targetLabel = this.opts.plan.callee ?? this.opts.plan.restaurant ?? this.opts.plan.phone;
    this.emitProgress(`拨号中 00:00 · 正在呼叫 ${maskMobilePhones(targetLabel)}`);

    const portalWs = new PortalCallWsClient({
      baseUrl: this.opts.portalUrl,
      token: this.opts.portalToken,
      modelSampleRate: PORTAL_AUDIO_SAMPLE_RATE, // 保持原生 16 kHz 下行直传，避免多余重采样损耗
    });
    this.portalWs = portalWs;

    portalWs.onEvent((ev) => this.handlePortalEvent(ev));
    portalWs.onDownlinkPcm((pcm16k) => this.handleDownlinkPcm(pcm16k));
    portalWs.onClose((code, reason) => {
      if (!this.closed) {
        this.addLine('system', `Portal 音频连接断开（code=${code}${reason ? `, ${reason}` : ''}）`);
        void this.hangupAndClose('portal_ws_closed');
      }
    });

    try {
      await portalWs.connect();
    } catch (err) {
      const msg = (err as Error).message;
      this.addLine('system', `连接 Portal /pa/call/ws 失败：${msg}`);
      await this.hangupAndClose('portal_ws_connect_failed', `无法连接手机通话音频流（/pa/call/ws）：${msg}`);
      throw err;
    }

    if (this.closed) {
      portalWs.close();
      return;
    }

    // 启动 20 ms 匀速上行播音队列，确保不挤爆手机端 PortalCallAudioEngine 的 100 帧（2 秒）缓冲
    this.pacerTimer = setInterval(() => this.tickUplinkPacer(), PORTAL_AUDIO_FRAME_MS);
    this.pacerTimer.unref?.();

    // 静默兜底、5 秒通话计时心跳与最大通话时长兜底
    this.idleTimer = setInterval(() => this.checkIdleWatchdog(), 1000);
    this.idleTimer.unref?.();

    const heartbeatMs = Number.isFinite(this.opts.heartbeatMs) && this.opts.heartbeatMs! >= 500
      ? Math.round(this.opts.heartbeatMs!)
      : 5000;
    this.heartbeatTimer = setInterval(() => this.emitHeartbeat(), heartbeatMs);
    this.heartbeatTimer.unref?.();

    const maxMs = Math.max(15_000, Math.round(this.opts.maxMinutes * 60_000));
    this.maxDurationTimer = setTimeout(() => {
      if (!this.closed) {
        this.addLine('system', `通话已达最长时长上限（${this.opts.maxMinutes} 分钟），主动挂断`);
        void this.hangupAndClose('max_duration');
      }
    }, maxMs);
    this.maxDurationTimer.unref?.();
  }

  /** 主动挂断并完成录音、转写与摘要落盘：合并并发调用、缓存已确认结果，但未确认的失败允许后续显式取消重试挂断。 */
  async hangupAndClose(reason = 'hangup', error?: string): Promise<PortalHangupReceipt> {
    if (this.inFlightHangup) return this.inFlightHangup;
    if (this.hangupConfirmed) {
      await this.finish(reason, error);
      return { confirmed: true };
    }
    this.closed = true;
    const p = (async (): Promise<PortalHangupReceipt> => {
      let receipt: PortalHangupReceipt = { confirmed: true };
      if (this.portalWs?.isConnected) {
        try {
          this.portalWs.hangup(this.callId || undefined);
        } catch { /* ignore */ }
      }
      if (this.callId && this.endReason !== 'remote_or_local_ended') {
        // 同时走带超时的 HTTP /pa/call/hangup 确认挂断落地，绝不因 WS 丢帧或 Portal 不可达而误报已挂断或卡死清理
        receipt = await confirmPortalHangup(this.portalHttp, this.callId, 5_000);
        if (!receipt.confirmed) {
          this.log(`Portal 挂断未获手机端确认（callId=${this.callId}）：${receipt.reason ?? '未知原因'}`);
        }
      }
      if (receipt.confirmed) this.hangupConfirmed = true;
      await this.finish(reason, error);
      if (receipt.confirmed && this.finalized) this.persistArtifacts();
      return receipt;
    })();
    this.inFlightHangup = p;
    void p.finally(() => {
      if (this.inFlightHangup === p) this.inFlightHangup = undefined;
    });
    return p;
  }

  /** 取消预连但尚未拨号时的模型连接。 */
  abortPrepared(): void {
    this.closed = true;
    this.finalized = true;
    try { this.modelWs?.close(1000, 'aborted_before_dial'); } catch { /* ignore */ }
    this.modelWs = undefined;
  }

  async waitUntilFinalized(): Promise<void> {
    if (this.inFlightHangup) await this.inFlightHangup;
    if (this.finalizePromise) await this.finalizePromise;
  }

  private buildSessionUpdatePayload(): Record<string, unknown> {
    // 运营商/客服热线 IVR 播报句间常有 0.5–0.9 秒停顿，适当拉宽静默窗口与前置填充避免过早抢话和转写截断
    const effectiveSilenceMs = this.calleeFirst
      ? Math.max(this.resolved.vadSilenceMs, HOTLINE_MIN_VAD_SILENCE_MS)
      : this.resolved.vadSilenceMs;
    const prefixPaddingMs = this.calleeFirst ? 500 : 350;
    const vadThreshold = this.calleeFirst ? 0.4 : 0.45;

    if (this.resolved.provider === 'openai') {
      return {
        type: 'session.update',
        session: {
          modalities: ['text', 'audio'],
          voice: this.resolved.voice,
          instructions: this.instructions,
          input_audio_format: 'pcm16',
          output_audio_format: 'pcm16',
          input_audio_transcription: { model: this.resolved.asrModel },
          turn_detection: {
            type: this.resolved.vadType,
            ...(this.resolved.vadType === 'server_vad'
              ? { threshold: vadThreshold, prefix_padding_ms: prefixPaddingMs, silence_duration_ms: effectiveSilenceMs }
              : {}),
            create_response: true,
            interrupt_response: true,
          },
          tools: REALTIME_TOOLS,
          tool_choice: 'auto',
        },
      };
    }

    return {
      type: 'session.update',
      session: {
        modalities: ['text', 'audio'],
        voice: this.resolved.voice,
        instructions: this.instructions,
        audio: {
          input: { format: { type: 'pcm', sample_rate: this.resolved.inputSampleRate } },
          output: { format: { type: 'pcm', sample_rate: this.resolved.outputSampleRate } },
        },
        input_audio_transcription: { model: this.resolved.asrModel },
        turn_detection: {
          type: this.resolved.vadType,
          threshold: this.resolved.vadType === 'server_vad' ? vadThreshold : 0.1,
          prefix_padding_ms: prefixPaddingMs,
          silence_duration_ms: effectiveSilenceMs,
          create_response: true,
          interrupt_response: true,
        },
        tools: REALTIME_TOOLS,
        tool_choice: 'auto',
      },
    };
  }

  private handlePortalEvent(ev: PortalCallWsEvent): void {
    if (this.closed) return;
    if (ev.type === 'hello') {
      const activeCall = ev.activeCall as { callId?: string; state?: string } | null | undefined;
      const expectedId = normalizeCallId(this.callId);
      const activeId = normalizeCallId(activeCall?.callId);
      if (activeCall && (!expectedId || (activeId && activeId === expectedId))) {
        if (typeof activeCall.state === 'string' && activeCall.state.trim() === 'active') {
          this.markCallActive();
        } else {
          this.sendSilenceKickOnce();
        }
      }
      return;
    }
    if (ev.type === 'call.state') {
      const expectedId = normalizeCallId(this.callId);
      const evCallId = normalizeCallId(ev.callId);
      const st = typeof ev.state === 'string' ? ev.state.trim() : '';
      if (st === 'ended') {
        // 严格校验 callId：缺失/空串/全空格或不匹配的 ended 事件绝不直接判定当前通话已结束
        if (!expectedId || !evCallId || evCallId !== expectedId) {
          this.log(`忽略缺少或错配 callId 的 WS ended 事件（expected=${expectedId ?? 'none'}, got=${String(ev.callId ?? '')}）`);
          return;
        }
        this.hangupConfirmed = true;
        this.addLine('system', '通话已挂断');
        void this.finish('remote_or_local_ended');
        return;
      }
      if (expectedId && (!evCallId || evCallId !== expectedId)) return;
      if (st === 'active') {
        this.markCallActive();
      }
      return;
    }
    if (ev.type === 'error') {
      const code = String(ev.code ?? 'portal_error');
      const msg = String(ev.message ?? code);
      this.addLine('system', `Portal 报错（${code}）：${msg}`);
      if (code === 'default_dialer_required' || code === 'call_audio_unavailable') {
        void this.finish(code, msg);
      }
    }
  }

  private markCallActive(): void {
    if (this.callActive || this.closed) return;
    this.callActive = true;
    this.state = 'active';
    this.answeredMono = Date.now();
    this.answeredAtIso = new Date(this.answeredMono).toISOString();
    this.lastActivityMono = this.answeredMono;
    this.addLine('system', '通话已接通');
    this.sendSilenceKickOnce();

    if (!this.calleeFirst && !this.greetingSent) {
      this.greetingSent = true;
      this.sendToModel({
        type: 'response.create',
        response: {
          instructions: `${this.instructions}\n对方已经接通电话，请立刻用自然、简短的中文开场说明来意。`,
        },
      });
    }
  }

  /** 发送一帧 20 ms 静音帧以确保 Portal 的 uid 2000 音频桥已完成懒连接。 */
  private sendSilenceKickOnce(): void {
    if (this.silenceKickSent || !this.portalWs?.isConnected) return;
    this.silenceKickSent = true;
    try {
      this.portalWs.sendPcmFrame(Buffer.alloc(PORTAL_AUDIO_FRAME_BYTES));
    } catch { /* ignore */ }
  }

  private handleDownlinkPcm(pcm16k: Buffer): void {
    if (this.closed || !pcm16k.length) return;
    if (!this.callActive) return; // 振铃/回铃音阶段不喂给模型 VAD，避免误触发抢话
    this.downlinkFrames++;
    if (this.leftBytes < this.maxAudioChannelBytes) {
      const copy = Buffer.from(pcm16k);
      this.leftChunks.push(copy);
      this.leftBytes += copy.length;
    }
    const forModel = this.resolved.inputSampleRate === PORTAL_AUDIO_SAMPLE_RATE
      ? pcm16k
      : resamplePcm16Mono(pcm16k, PORTAL_AUDIO_SAMPLE_RATE, this.resolved.inputSampleRate);
    this.sendToModel({
      type: 'input_audio_buffer.append',
      audio: forModel.toString('base64'),
    });
  }

  private handleModelEvent(ev: Record<string, any>): void {
    if (this.closed) return;
    const type = typeof ev.type === 'string' ? ev.type : '';

    if (type === 'input_audio_buffer.speech_started') {
      this.calleeSpeaking = true;
      this.lastActivityMono = Date.now();
      this.cancelPendingGoodbye();
      // 对方开口打断：立即清空本机待播队列 + 通知手机端清空 AudioTrack + 取消当前生成
      const hadPendingAudio = this.uplinkQueue.length > 0 || this.responding;
      this.uplinkQueue.length = 0;
      this.uplinkFramer.clear();
      if (hadPendingAudio) {
        this.bargeInCount++;
        try { this.portalWs?.clearAudio(); } catch { /* ignore */ }
      }
      if (this.responding) {
        this.sendToModel({ type: 'response.cancel' });
      }
      return;
    }

    if (type === 'input_audio_buffer.speech_stopped') {
      this.calleeSpeaking = false;
      this.lastActivityMono = Date.now();
      return;
    }

    if (type === 'response.created') {
      this.responding = true;
      this.lastActivityMono = Date.now();
      return;
    }

    if (type === 'response.audio.delta' || type === 'response.output_audio.delta') {
      if (!this.callActive) return;
      const b64 = typeof ev.delta === 'string' ? ev.delta : '';
      if (!b64) return;
      const pcmModel = Buffer.from(b64, 'base64');
      if (!pcmModel.length) return;
      const pcm16k = this.resolved.outputSampleRate === PORTAL_AUDIO_SAMPLE_RATE
        ? pcmModel
        : resamplePcm16Mono(pcmModel, this.resolved.outputSampleRate, PORTAL_AUDIO_SAMPLE_RATE);
      const frames = this.uplinkFramer.push(pcm16k);
      const wasEmpty = this.uplinkQueue.length === 0;
      for (const frame of frames) {
        if (this.uplinkQueue.length >= MAX_UPLINK_QUEUE_FRAMES) {
          this.uplinkQueue.shift();
        }
        this.uplinkQueue.push(frame);
      }
      if (wasEmpty && this.uplinkQueue.length > 0) {
        for (let i = 0; i < INITIAL_PREFILL_FRAMES && this.uplinkQueue.length > 0; i++) {
          this.tickUplinkPacer();
        }
      }
      return;
    }

    if (type === 'response.audio_transcript.delta' || type === 'response.output_audio_transcript.delta') {
      const delta = typeof ev.delta === 'string' ? ev.delta : '';
      const respId = typeof ev.response_id === 'string' ? ev.response_id : '_default';
      if (delta) {
        this.streamedResponses.set(respId, (this.streamedResponses.get(respId) ?? '') + delta);
      }
      return;
    }

    if (type === 'response.audio_transcript.done' || type === 'response.output_audio_transcript.done') {
      const respId = typeof ev.response_id === 'string' ? ev.response_id : '_default';
      const streamed = this.streamedResponses.get(respId) ?? '';
      this.streamedResponses.delete(respId);
      const full = (typeof ev.transcript === 'string' && ev.transcript.trim())
        ? ev.transcript.trim()
        : streamed.trim();
      if (full) {
        this.addLine('ai', full);
        if (GOODBYE_RE.test(full) && this.transcript.some((item) => item.role === 'callee') && !this.isPrematureHotlineHangup('goodbye')) {
          this.scheduleGracefulGoodbye();
        }
      }
      return;
    }

    if (type === 'conversation.item.input_audio_transcription.delta') {
      const itemId = typeof ev.item_id === 'string' && ev.item_id ? ev.item_id : '_default';
      const delta = typeof ev.delta === 'string' ? ev.delta : '';
      if (delta) {
        this.lastActivityMono = Date.now();
        this.streamedCallee.set(itemId, (this.streamedCallee.get(itemId) ?? '') + delta);
      }
      return;
    }

    if (type === 'conversation.item.input_audio_transcription.text') {
      const itemId = typeof ev.item_id === 'string' && ev.item_id ? ev.item_id : '_default';
      const textPart = typeof ev.text === 'string' ? ev.text : '';
      const stashPart = typeof ev.stash === 'string' ? ev.stash : '';
      const combined = `${textPart}${stashPart}`.trim();
      if (combined) {
        this.lastActivityMono = Date.now();
        this.streamedCallee.set(itemId, combined);
      }
      return;
    }

    if (type === 'conversation.item.input_audio_transcription.completed') {
      const itemId = typeof ev.item_id === 'string' && ev.item_id ? ev.item_id : '';
      const streamed = itemId ? (this.streamedCallee.get(itemId) ?? '') : (this.streamedCallee.get('_default') ?? '');
      if (itemId) this.streamedCallee.delete(itemId);
      else this.streamedCallee.delete('_default');
      const raw = typeof ev.transcript === 'string' ? ev.transcript.trim() : '';
      const text = raw.length >= streamed.trim().length ? raw : streamed.trim();
      if (text && (!itemId || !this.recordedCalleeItemIds.has(itemId))) {
        if (itemId) this.recordedCalleeItemIds.add(itemId);
        this.lastActivityMono = Date.now();
        this.addLine('callee', text);
      }
      return;
    }

    if ((type === 'conversation.item.completed' || type === 'conversation.item.created') && ev.item?.role === 'user') {
      const itemId = typeof ev.item?.id === 'string' ? ev.item.id : '';
      if (itemId && this.recordedCalleeItemIds.has(itemId)) return;
      const contents = Array.isArray(ev.item?.content) ? ev.item.content : [];
      const joined = contents
        .map((c: any) => (typeof c?.transcript === 'string' ? c.transcript.trim() : ''))
        .filter(Boolean)
        .join(' ')
        .trim();
      if (joined) {
        if (itemId) {
          this.recordedCalleeItemIds.add(itemId);
          this.streamedCallee.delete(itemId);
        }
        this.lastActivityMono = Date.now();
        this.addLine('callee', joined);
      }
      return;
    }

    if (type === 'response.output_item.done' && ev.item?.type === 'function_call') {
      this.handleFunctionCall(ev.item as Record<string, unknown>);
      return;
    }

    if (type === 'response.done') {
      this.responding = false;
      this.lastActivityMono = Date.now();
      // 把尾帧补零刷入队列，确保最后一字不截断
      const tailFrames = this.uplinkFramer.flush(true);
      for (const frame of tailFrames) {
        if (this.uplinkQueue.length < MAX_UPLINK_QUEUE_FRAMES) {
          this.uplinkQueue.push(frame);
        }
      }
      if (this.hangupAfterAudio) {
        this.scheduleHangupAfterDrain(600);
      }
      return;
    }

    if (type === 'error') {
      const msg = String(ev.error?.message ?? ev.error?.code ?? 'model_error');
      this.addLine('system', `实时语音模型报错：${msg}`);
      this.log(`portal-realtime model error: ${msg}`);
    }
  }

  private handleFunctionCall(item: Record<string, unknown>): void {
    const callId = typeof item.call_id === 'string' ? item.call_id : '';
    const name = typeof item.name === 'string' ? item.name : '';
    let args: Record<string, unknown> = {};
    try {
      args = typeof item.arguments === 'string' && item.arguments.trim()
        ? (JSON.parse(item.arguments) as Record<string, unknown>)
        : {};
    } catch {
      args = {};
    }

    if (name === 'send_dtmf') {
      const digits = typeof args.digits === 'string' ? args.digits.trim() : '';
      if (!DTMF_DIGITS_RE.test(digits)) {
        this.sendToolOutput(callId, { ok: false, error: 'invalid_dtmf_digits' });
        return;
      }
      if (this.dtmfSent.length >= MAX_DTMF_CALLS) {
        this.sendToolOutput(callId, { ok: false, error: 'dtmf_limit_reached' });
        return;
      }
      try {
        if (this.portalWs?.isConnected) {
          this.portalWs.dtmf(digits, this.callId || undefined);
        } else {
          void this.portalHttp.dtmf(digits, this.callId || undefined).catch(() => {});
        }
        this.dtmfSent.push(digits);
        this.lastActivityMono = Date.now();
        this.addLine('system', `已发送按键 DTMF：${digits}`);
        this.sendToolOutput(callId, {
          ok: true,
          digits,
          note: '按键已发往通话线路，请保持安静等待语音导航下一段播报或真人客服开口。',
        });
      } catch (err) {
        this.sendToolOutput(callId, { ok: false, error: (err as Error).message });
      }
      return;
    }

    if (name === 'hangup_call') {
      const reason = typeof args.reason === 'string' ? args.reason.trim() : 'AI 结束通话';
      if (this.isPrematureHotlineHangup(reason)) {
        this.earlyHangupRejects++;
        this.addLine('system', `拦截过早挂断（第 ${this.earlyHangupRejects} 次）：尚未接通真人客服，引导继续转人工`);
        this.sendToolOutput(callId, {
          ok: false,
          blocked: 'premature_hotline_hangup',
          instruction: '现在很可能还是智能语音机器人，严禁过早挂断！请立刻简短清晰地说“请帮我转人工客服”，或根据语音提示调用 send_dtmf 按转人工数字键。只有在已经接通真人客服谈完核心诉求，或系统明确播报人工坐席已下班时才可挂断。',
        });
        this.sendToModel({
          type: 'response.create',
          response: {
            instructions: '不要挂断电话！现在大概率仍是语音机器人。请立刻用简短清晰的中文说“请帮我转人工客服”，如果刚听到了按键提示请先调用 send_dtmf。',
          },
        });
        return;
      }
      this.addLine('system', `AI 请求挂断：${reason}`);
      this.hangupAfterAudio = true;
      this.sendToolOutput(callId, { ok: true, status: 'hanging_up' });
      if (!this.responding) {
        this.scheduleHangupAfterDrain(600);
      }
      return;
    }

    if (callId) {
      this.sendToolOutput(callId, { ok: false, error: `unknown_tool:${name}` });
    }
  }

  private sendToolOutput(callId: string, output: Record<string, unknown>): void {
    if (!callId) return;
    this.sendToModel({
      type: 'conversation.item.create',
      item: {
        type: 'function_call_output',
        call_id: callId,
        output: JSON.stringify(output),
      },
    });
  }

  private tickUplinkPacer(): void {
    if (this.closed || !this.portalWs?.isConnected) return;
    const frame = this.uplinkQueue.shift();
    if (!frame) return;
    try {
      this.portalWs.sendPcmFrame(frame);
      this.uplinkFrames++;
      this.recordRightPcm(frame);
    } catch {
      this.uplinkQueue.length = 0;
    }
  }

  private recordRightPcm(pcm16k: Buffer): void {
    if (this.rightBytes >= this.maxAudioChannelBytes) return;
    const elapsedSamples = Math.max(0, Math.floor(((Date.now() - (this.answeredMono ?? this.startedMono)) * PORTAL_AUDIO_SAMPLE_RATE) / 1000));
    const targetBytePos = Math.min(this.maxAudioChannelBytes, elapsedSamples * 2);
    if (targetBytePos > this.rightBytes) {
      const gap = Math.min(targetBytePos - this.rightBytes, this.maxAudioChannelBytes - this.rightBytes);
      if (gap > 0) {
        this.rightChunks.push(Buffer.alloc(gap));
        this.rightBytes += gap;
      }
    }
    const copy = Buffer.from(pcm16k);
    this.rightChunks.push(copy);
    this.rightBytes += copy.length;
  }

  private scheduleGracefulGoodbye(): void {
    this.cancelPendingGoodbye();
    const drainMs = this.uplinkQueue.length * PORTAL_AUDIO_FRAME_MS + 2500;
    this.pendingGoodbyeTimer = setTimeout(() => {
      if (!this.closed && !this.calleeSpeaking) {
        this.addLine('system', '通话告别完成，自动挂断');
        void this.hangupAndClose('goodbye');
      }
    }, drainMs);
    this.pendingGoodbyeTimer.unref?.();
  }

  private scheduleHangupAfterDrain(extraMs: number): void {
    this.cancelPendingGoodbye();
    const drainMs = this.uplinkQueue.length * PORTAL_AUDIO_FRAME_MS + extraMs;
    this.pendingGoodbyeTimer = setTimeout(() => {
      if (!this.closed) {
        void this.hangupAndClose('ai_hangup');
      }
    }, drainMs);
    this.pendingGoodbyeTimer.unref?.();
  }

  private cancelPendingGoodbye(): void {
    if (this.pendingGoodbyeTimer) {
      clearTimeout(this.pendingGoodbyeTimer);
      this.pendingGoodbyeTimer = undefined;
    }
  }

  private checkIdleWatchdog(): void {
    if (this.closed || !this.callActive) return;
    if (this.responding || this.calleeSpeaking || this.uplinkQueue.length > 0) return;
    const idleMs = Date.now() - this.lastActivityMono;
    if (idleMs >= this.resolved.idleHangupSec * 1000) {
      this.addLine('system', `通话静默超过 ${this.resolved.idleHangupSec} 秒，自动挂断`);
      void this.hangupAndClose('idle_timeout');
    }
  }

  private isPrematureHotlineHangup(reason: string): boolean {
    if (!this.calleeFirst) return false;
    if (this.earlyHangupRejects >= HOTLINE_MAX_EARLY_HANGUP_REJECTS) return false;
    const elapsedSec = Math.max(0, Math.round((Date.now() - (this.answeredMono ?? this.startedMono)) / 1000));
    if (elapsedSec >= HOTLINE_EARLY_HANGUP_WINDOW_SEC) return false;
    if (HOTLINE_VALID_STOP_RE.test(reason)) return false;
    const calleeText = this.transcript
      .filter((item) => item.role === 'callee')
      .map((item) => item.text)
      .join(' ');
    if (HOTLINE_VALID_STOP_RE.test(calleeText) || HOTLINE_HUMAN_OR_RESULT_RE.test(calleeText)) return false;
    return true;
  }

  private emitProgress(progressLine: string): void {
    if (!this.opts.onProgress) return;
    try {
      this.opts.onProgress(this.snapshot(), progressLine);
    } catch { /* 进度回调出错不影响通话主循环 */ }
  }

  private emitHeartbeat(): void {
    if (this.closed) return;
    const snap = this.snapshot();
    const timer = formatCallTimer(snap.durationSec);
    if (this.state === 'dialing') {
      const targetLabel = this.opts.plan.callee ?? this.opts.plan.restaurant ?? this.opts.plan.phone;
      this.emitProgress(`拨号中 ${timer} · 等待 ${maskMobilePhones(targetLabel)} 接听`);
      return;
    }
    if (this.state === 'active') {
      const lastSpoken = [...this.transcript].reverse().find((item) => item.role === 'callee' || item.role === 'ai');
      const tail = lastSpoken
        ? `${lastSpoken.role === 'ai' ? 'AI' : '对方'}：${maskMobilePhones(lastSpoken.text).slice(0, 32)}`
        : '等待对方语音…';
      this.emitProgress(`通话中 ${timer} · ${tail}`);
    }
  }

  private addLine(role: PortalTranscriptItem['role'], text: string): void {
    const clean = text.trim();
    if (!clean) return;
    const base = this.answeredMono ?? this.startedMono;
    const t = Math.max(0, Math.round((Date.now() - base) / 100) / 10);
    this.transcript.push({ t, role, text: clean });
    this.log(`[portal-call ${this.callId}] [${t.toFixed(1)}s] ${role}: ${clean}`);
    const timer = formatCallTimer(t);
    const phase = this.state === 'active' ? '通话中' : this.state === 'dialing' ? '拨号中' : '通话';
    const tag = role === 'ai' ? 'AI' : role === 'callee' ? '对方' : '系统';
    this.emitProgress(`${phase} ${timer} · ${tag}：${maskMobilePhones(clean).slice(0, 44)}`);
  }

  private sendToModel(payload: Record<string, unknown>): void {
    if (this.closed || !this.modelWs || this.modelWs.readyState !== 1) return;
    try {
      this.modelWs.send(JSON.stringify(payload));
    } catch { /* ignore */ }
  }

  private async decodeWsText(data: unknown): Promise<string> {
    if (typeof data === 'string') return data;
    if (Buffer.isBuffer(data)) return data.toString('utf8');
    if (data && typeof (data as Blob).arrayBuffer === 'function') {
      return Buffer.from(await (data as Blob).arrayBuffer()).toString('utf8');
    }
    return String(data ?? '');
  }

  private finish(reason: string, error?: string): Promise<void> {
    if (this.finalizePromise) return this.finalizePromise;
    this.closed = true;
    this.endReason = reason;
    this.endError = error;
    this.endedMono = Date.now();
    this.state = error ? 'failed' : 'ended';

    this.cancelPendingGoodbye();
    if (this.pacerTimer) { clearInterval(this.pacerTimer); this.pacerTimer = undefined; }
    if (this.idleTimer) { clearInterval(this.idleTimer); this.idleTimer = undefined; }
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = undefined; }
    if (this.maxDurationTimer) { clearTimeout(this.maxDurationTimer); this.maxDurationTimer = undefined; }
    this.uplinkQueue.length = 0;
    this.uplinkFramer.clear();

    try { this.portalWs?.close(1000, reason); } catch { /* ignore */ }
    try { this.modelWs?.close(1000, reason); } catch { /* ignore */ }
    const endTimer = formatCallTimer(this.snapshot().durationSec);
    const pendingHangup = this.isPhoneHangupPending;
    this.emitProgress(pendingHangup
      ? `音频连接已断开（${endTimer}），尚未确认手机端挂断，正在保存当前记录…`
      : `通话已挂断（${endTimer}），正在生成纪要…`);

    this.finalizePromise = (async () => {
      if (this.opts.summarizeCall && this.transcript.some((item) => item.role === 'callee' || item.role === 'ai')) {
        try {
          const sum = await this.opts.summarizeCall(this.opts.plan, this.transcript);
          if (sum && sum.summary) {
            this.summary = maskMobilePhones(sum);
          }
        } catch (err) {
          this.log(`portal-call 摘要生成失败（不影响录音与转写保存）：${(err as Error).message}`);
        }
      }
      this.persistArtifacts();
      this.finalized = true;
      this.emitProgress(this.isPhoneHangupPending
        ? `已保存当前对话记录（${endTimer}，尚未确认手机端挂断）`
        : `通话纪要已生成（${endTimer}）`);
    })();
    return this.finalizePromise;
  }

  private persistArtifacts(): void {
    if (!this.opts.callsDir || !this.callId) return;
    const safeId = this.callId.replace(/[^a-zA-Z0-9._-]/g, '_');
    const dir = join(this.opts.callsDir, safeId);
    try {
      mkdirSync(dir, { recursive: true });
      const taskPath = join(dir, 'task.json');
      const transcriptPath = join(dir, 'transcript.json');
      const recordingPath = join(dir, 'recording.wav');
      const resultPath = join(dir, 'result.json');

      writeFileSync(taskPath, JSON.stringify(maskMobilePhones(this.opts.plan), null, 2), 'utf8');
      writeFileSync(transcriptPath, JSON.stringify(this.transcript, null, 2), 'utf8');

      const left = this.leftChunks.length ? Buffer.concat(this.leftChunks) : Buffer.alloc(0);
      const right = this.rightChunks.length ? Buffer.concat(this.rightChunks) : Buffer.alloc(0);
      writeFileSync(recordingPath, encodeStereoPcm16Wav(left, right, PORTAL_AUDIO_SAMPLE_RATE));

      this.recordDir = dir;
      this.recordingPath = recordingPath;
      this.transcriptPath = transcriptPath;
      this.resultPath = resultPath;

      const snap = this.snapshot();
      const pendingHangup = this.isPhoneHangupPending;
      writeFileSync(
        resultPath,
        JSON.stringify(
          maskMobilePhones({
            callId: snap.callId,
            state: pendingHangup ? 'stop_pending' : snap.state,
            phoneHangupConfirmed: !pendingHangup,
            reason: snap.reason,
            error: snap.error,
            provider: snap.provider,
            model: snap.model,
            durationSec: snap.durationSec,
            dtmfSent: snap.dtmfSent,
            bargeInCount: snap.bargeInCount,
            downlinkFrames: snap.downlinkFrames,
            uplinkFrames: snap.uplinkFrames,
            turns: snap.transcript.length,
            summary: snap.summary ?? null,
            formatted: pendingHangup
              ? `Portal 实时语音连接已断开（尚未确认手机端挂断，callId=${snap.callId}，请核对手机通话状态）。`
              : formatPortalCallOutcome(snap),
          }),
          null,
          2,
        ),
        'utf8',
      );
    } catch (err) {
      this.log(`保存 Portal 通话记录失败：${(err as Error).message}`);
    }
  }
}

/** 从落盘目录读取上次已完成通话的结果（进程重启后兜底恢复摘要与转写）。 */
export function readPersistedPortalCallResult(callsDir: string | undefined, callId: string): string | undefined {
  const normalizedId = normalizeCallId(callId);
  if (!callsDir || !normalizedId) return undefined;
  const safeId = normalizedId.replace(/[^a-zA-Z0-9._-]/g, '_');
  const resultPath = join(callsDir, safeId, 'result.json');
  try {
    const parsed = JSON.parse(readFileSync(resultPath, 'utf8')) as { state?: string; phoneHangupConfirmed?: boolean; formatted?: string };
    if (parsed?.state === 'stop_pending' || parsed?.phoneHangupConfirmed === false) return undefined;
    return typeof parsed?.formatted === 'string' && parsed.formatted.trim() ? parsed.formatted : undefined;
  } catch {
    return undefined;
  }
}

/** 当 HTTP 二次取消或状态复核确认挂断后，同步将本地落盘的 stop_pending 归档更新为 ended。 */
export function markPersistedPortalCallEnded(callsDir: string | undefined, callId: string, reason = 'hangup_confirmed'): void {
  const normalizedId = normalizeCallId(callId);
  if (!callsDir || !normalizedId) return;
  const safeId = normalizedId.replace(/[^a-zA-Z0-9._-]/g, '_');
  const resultPath = join(callsDir, safeId, 'result.json');
  try {
    const parsed = JSON.parse(readFileSync(resultPath, 'utf8')) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    if (parsed.state !== 'stop_pending' && parsed.phoneHangupConfirmed !== false) return;
    const nextFormatted = typeof parsed.formatted === 'string' && !/尚未确认手机端挂断/.test(parsed.formatted)
      ? parsed.formatted
      : `Portal 实时语音通话已结束（callId=${normalizedId}，已确认手机端挂断）。`;
    writeFileSync(
      resultPath,
      JSON.stringify(
        {
          ...parsed,
          state: 'ended',
          phoneHangupConfirmed: true,
          hangupConfirmedReason: reason,
          formatted: nextFormatted,
        },
        null,
        2,
      ),
      'utf8',
    );
  } catch {
    /* 归档不存在时跳过 */
  }
}

const activeTaskBridges = new Map<string, PortalRealtimeBridge>();

/** 进程内活跃 Portal 实时语音会话注册表（支持 poll 轮询、任务取消立即挂断与工作台实时字幕读取）。 */
export class PortalRealtimeRegistry {
  private readonly sessions = new Map<string, PortalRealtimeBridge>();
  private readonly callTaskIds = new Map<string, string>();

  set(callId: string, bridge: PortalRealtimeBridge, taskId?: string): void {
    this.sessions.set(callId, bridge);
    if (taskId) {
      this.callTaskIds.set(callId, taskId);
      activeTaskBridges.set(taskId, bridge);
    }
  }

  get(callId: string): PortalRealtimeBridge | undefined {
    return this.sessions.get(callId);
  }

  getLiveCall(callId: string, maxLines = 16): PortalCallLiveView | undefined {
    return this.sessions.get(callId)?.liveSnapshot(maxLines);
  }

  delete(callId: string): void {
    const bridge = this.sessions.get(callId);
    this.sessions.delete(callId);
    const taskId = this.callTaskIds.get(callId);
    this.callTaskIds.delete(callId);
    if (taskId && activeTaskBridges.get(taskId) === bridge) {
      activeTaskBridges.delete(taskId);
    }
  }

  async hangup(callId: string, reason = 'cancelled'): Promise<PortalHangupReceipt | undefined> {
    const bridge = this.sessions.get(callId);
    if (!bridge) return undefined;
    try {
      return await bridge.hangupAndClose(reason);
    } finally {
      this.delete(callId);
    }
  }

  async closeAll(reason = 'shutdown'): Promise<void> {
    const entries = [...this.sessions.entries()];
    for (const [callId] of entries) {
      this.delete(callId);
    }
    await Promise.all(entries.map(([, b]) => b.hangupAndClose(reason).catch(() => {})));
  }
}

export function getLivePortalCall(taskId?: string, callId?: string, maxLines = 16): PortalCallLiveView | undefined {
  if (taskId) {
    const byTask = activeTaskBridges.get(taskId);
    if (byTask) return byTask.liveSnapshot(maxLines);
  }
  if (callId) {
    return defaultPortalRealtimeRegistry.getLiveCall(callId, maxLines);
  }
  return undefined;
}

export const defaultPortalRealtimeRegistry = new PortalRealtimeRegistry();
