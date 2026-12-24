// 全双工前脑工作台（/lab/live）：仅本机管理员可用，纯真实 PA 链路（无 Mock）。
// 职责：WebRTC SDP 信令转发（隐藏 API Key）、非阻塞异步工具桥（直连 ControlService）、
// 真实任务状态与出站事件 SSE 回灌、以及 Debug Mode 诊断接口。
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { App } from '../app.ts';
import type { OutboundMessage } from '../core/plugin.ts';
import { looksLikePrivateIdentity, privateInputNotice } from '../private/inbox.ts';
import { newRequestId } from '../control/trace.ts';
import { wechatReadStage } from '../mobile/live-status.ts';
import { LiveInputPacer } from './live-input.ts';
import { phoneScreen } from './lab.ts';
import { activeAdbTarget, automaticTransport, inspectTransport } from '../mobile/transport.ts';
import {
  EVIDENCE_FRAME_RE,
  EVIDENCE_RUN_RE,
  findRunEvidenceByTrace,
  wechatResultFile, readWechatResult,
  latestValidRunEvidence,
  readSafeEvidencePng,
  type VisualEvidenceItem,
} from './mobile-evidence.ts';
import { isTaskStatusQuery, isSendStatusQuery, isWeChatSendRequest, isLookupReply, isResumeConfirmation, isApprovalConfirmation, looksLikeTaskRefinement, LiveSidecarRouter, type SidecarDecision, type SidecarDraft } from './live-sidecar.ts';
import { acceptLocalWebSocket, rejectUpgrade } from './live-ws.ts';

const execFileAsync = promisify(execFile);
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export type LiveProviderId = 'bailian-webrtc' | 'gemini-live' | 'openai-live';
export type LiveRegion = 'cn-beijing' | 'ap-southeast-1';

export const BAILIAN_REALTIME_MODELS = [
  'qwen3.8-omni-flash-realtime',
  'qwen3.5-omni-flash-realtime',
  'qwen3.5-omni-plus-realtime',
] as const;

export const GEMINI_LIVE_MODELS = [
  'gemini-live-duplex-1',
  'gemini-4-live',
] as const;

export const OPENAI_LIVE_MODELS = [
  'gpt-live-1.2',
  'gpt-live-1.2-quip',
] as const;

export const LIVE_VAD_MODES = ['semantic_vad', 'semantic_vad_ec', 'server_vad'] as const;
export const LIVE_VOICES = ['Tina', 'Cherry', 'Serena', 'Ethan', 'Chelsie'] as const;
export const GEMINI_VOICES = ['Puck', 'Fola', 'Aoede', 'Charon', 'Kore', 'Fenrir'] as const;
export const OPENAI_VOICES = ['marin', 'cedar', 'alloy', 'ash', 'coral', 'sage', 'verse'] as const;

const WORKSPACE_RE = /^[a-z0-9][a-z0-9-]{2,63}$/i;
const REGION_SET = new Set<string>(['cn-beijing', 'ap-southeast-1']);
const BAILIAN_MODEL_SET = new Set<string>(BAILIAN_REALTIME_MODELS);
const GEMINI_MODEL_SET = new Set<string>(GEMINI_LIVE_MODELS);
const OPENAI_MODEL_SET = new Set<string>(OPENAI_LIVE_MODELS);

export interface LiveToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export const LIVE_TOOL_DEFINITIONS: LiveToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'recall_context',
      description: '检索用户本机各编码助手（Claude Code、Codex、DSH、Cursor 等）的历史会话上下文与记忆。适合回答“我刚才在做什么”“之前怎么讨论的”等问题。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索关键词或问题短语' },
          limit: { type: 'integer', description: '返回条数（1-10，默认 5）' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'dispatch_task',
      description: '向 Personal Agent 真实后台异步派发一个任务（手机操作、云电脑、联网查询或本机编码助手）。调用后立即返回，不阻塞语音对话。若用户是在补充刚才刚派发任务的细节，先用 get_task_status 确认或 cancel_task 取消旧任务，不要重复派单。',
      parameters: {
        type: 'object',
        properties: {
          goal: { type: 'string', description: '要由 PA 后台执行的完整、明确的任务目标' },
          target: {
            type: 'string',
            enum: ['auto', 'mobile', 'computer', 'harness'],
            description: '建议执行通道，默认 auto',
          },
          appName: {
            type: 'string',
            description: '可选：明确指定的手机 App 名称（如 美团、高德地图、大众点评、淘宝、京东、携程、小红书、哔哩哔哩），填写后只读手机查询可直通提速',
          },
          replaceActive: {
            type: 'boolean',
            description: '仅在用户明确改口替换刚才正在跑的任务时传 true',
          },
        },
        required: ['goal'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_task_status',
      description: '查询指定后台任务或当前最近真实任务的最新进度、等待原因与结果摘要。',
      parameters: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: '任务 ID；省略时返回最近真实任务列表' },
          query: { type: 'string', description: '用户追问进度的原话，保留 App 名和任务线索' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cancel_task',
      description: '显式取消一个正在运行的真实后台任务。仅在用户明确要求取消/停止后台任务时调用，不要因用户普通插话而误调。',
      parameters: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: '要取消的任务 ID；省略时取消最近一个活跃任务' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'resume_task',
      description: '恢复一个处于 waiting_user（如手机 App 触发安全验证/验证码/人工接管，等待用户处理后回复“好了”）的后台任务，让它继续执行。用户说“好了 / 已经解锁好了 / 验证完了 / 继续”时必须调用此工具，严禁调用 dispatch_task 新建重复任务。高风险写入审批不可用此工具自动放行。',
      parameters: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: '要恢复的任务 ID；省略时自动恢复当前事件最近一个等待用户回复的任务' },
          text: { type: 'string', description: '用户回复文本；安全验证/人工接管完成时传“好了”' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_phone_screen',
      description: '智能查看手机状态与画面（只读，私密页自动保护）：有活跃后台虚拟屏时优先截全彩虚拟屏；无虚拟屏且主屏熄屏时不会返回黑屏，而是明确告知熄屏状态并可附带最近一次任务的截图。',
      parameters: {
        type: 'object',
        properties: {},
      },
    },
  },
];

export interface LiveTaskItem {
  id: string;
  goal: string;
  kind: string;
  state: string;
  outcome?: string;
  waitingFor?: string;
  canResume?: boolean;
  needsChoice?: boolean;
  resumeLabel?: string;
  progress: string;
  result?: string;
  requestId?: string;
  sessionId?: string;
  images?: VisualEvidenceItem[];
  localOnly?: boolean;
  createdAt: string;
  updatedAt: string;
  elapsedSec: number;
  timing?: {queueSec:number; runSec:number; currentRunSec:number};
}

// Do not echo raw accessibility labels, coordinates or arbitrary worker logs to Live.
function phoneStage(logs:readonly string[]):string {
  const wechat = wechatReadStage(logs);
  if (wechat) return wechat;
  for(let i=logs.length-1;i>=0;i--){
    const line=logs[i];
    if(/^手机读取未成功/.test(line)) return '刚才没读到新画面，正在重试一次。';
    if(/^正在核对手机画面/.test(line)) return '正在截取画面，核对前后两次界面信息。';
    if(/^正在读取目标应用界面/.test(line)) return '正在读取应用界面。';
    if(/^目标应用界面读取完成/.test(line)) return '已读到界面，正在核对下一步。';
    if(/^模型接口连接异常/.test(line)) return '模型连接中断，正在重试。';
    if(/^正在打开|^已在手机后台虚拟屏/.test(line)) return '已连接后台虚拟屏，正在打开应用。';
    if(/^(?:尝试点击|点击|文字识别点击|坐标点击|滑动)/.test(line)) return '刚操作了应用，正在等待界面更新。';
  }
  return '正在准备手机查询。';
}

export function effectiveLiveTaskState(state: string | undefined, waitingFor?: string): string | undefined {
  if (state === 'waiting_user' && typeof waitingFor === 'string' && waitingFor.startsWith('approval:')) {
    return 'waiting_approval';
  }
  return state;
}

function describeLiveTask(t:LiveTaskItem):string {
  const effState = effectiveLiveTaskState(t.state, t.waitingFor) ?? t.state;
  const state:Record<string,string>={
    running:'执行中',
    queued:'排队中',
    waiting_user:'已暂停，等待处理',
    waiting_approval:'已暂停，等待高风险写入审批（不可口头放行）',
    done:'已结束',
    failed:'执行失败（未完成）',
    cancelled:'已取消',
  };
  const timing=t.timing ? '排队 '+t.timing.queueSec+' 秒，执行 '+t.timing.runSec+' 秒' : '已用 '+t.elapsedSec+' 秒';
  return '「'+t.goal+'」'+(state[effState]??effState)+'，'+timing+'。'+(t.result || (t.progress===t.state?'':t.progress));
}

export interface LiveSessionSummary {
  id: string;
  shortCode: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  activeTaskCount: number;
}

export interface LiveTraceEntry {
  id: string;
  turnId: string;
  sessionId?: string;
  kind: string;
  provider?: string;
  summary: string;
  status: string;
  durationMs?: number;
  taskId?: string;
  requestId?: string;
  payload?: unknown;
  createdAt: string;
}

export interface LiveTranscriptEntry {
  id: string;
  sessionId: string;
  at: string;
  role: 'user' | 'assistant' | 'tool' | 'system';
  label: string;
  text: string;
  provider?: string;
  images?: VisualEvidenceItem[];
  nearbyCard?: OutboundMessage['nearbyCard'];
}

export interface LiveGlobalBusy {
  activeCount: number;
  activeOtherTasks: Array<{ id: string; title: string; kind: string; state: string; sessionId?: string }>;
}

export interface LiveEventPayload {
  id: string;
  at: string;
  taskState?: string;
  localOnly?: boolean;
  kind: 'task_started' | 'task_progress' | 'task_wait' | 'task_done' | 'task_cancelled' | 'pa_message' | 'health_alert';
  sessionId?: string;
  taskId?: string;
  requestId?: string;
  title: string;
  detail: string;
  images?: VisualEvidenceItem[];
  nearbyCard?: OutboundMessage['nearbyCard'];
  announce: boolean;
}

export interface LiveToolAudit {
  at: string;
  callId?: string;
  name: string;
  rawArguments?: string;
  args: Record<string, unknown>;
  durationMs: number;
  ok: boolean;
  error?: string;
  resultPreview: string;
}

export interface LiveSdpAudit {
  at: string;
  provider: LiveProviderId;
  model: string;
  region?: string;
  sessionId?: string;
  status: number;
  durationMs: number;
  ok: boolean;
  error?: string;
}

export interface SmartScreenResult {
  screenState: 'virtual_active' | 'unlocked' | 'locked' | 'screen_off' | 'unknown';
  source: 'virtual_display' | 'main_display' | 'none';
  png?: Buffer;
}

export interface LiveSidecarAudit {
  at: string;
  text: string;
  decision: SidecarDecision;
  executedTool?: string;
  dedupedByModel?: boolean;
  ok?: boolean;
}

export interface UpstreamWsLike {
  readonly bufferedAmount?: number;
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (ev: any) => void): void;
}

export interface LivePageOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  captureScreen?: () => Promise<Buffer>;
  inspectScreen?: () => Promise<SmartScreenResult>;
  createUpstreamWs?: (url: string, headers: Record<string, string>) => UpstreamWsLike;
  now?: () => Date;
  heartbeatIntervalMs?: number;
}

interface BailianCreds {
  apiKey: string;
  workspaceId: string;
  region: LiveRegion;
  keySource: string;
  workspaceSource: string;
}

interface GeminiCreds {
  apiKey: string;
  apiBase: string;
  keySource: string;
}

interface OpenAiCreds {
  apiKey: string;
  apiBase: string;
  keySource: string;
}

function readOpenAiCreds(env: NodeJS.ProcessEnv): OpenAiCreds | undefined {
  const apiKey = (env.PA_OPENAI_API_KEY || env.OPENAI_API_KEY || '').trim();
  if (!apiKey) return undefined;
  const rawBase = (env.OPENAI_API_BASE || 'https://api.openai.com').trim().replace(/\/+$/, '');
  const apiBase = /^https:\/\/[a-z0-9.-]+(?::\d{2,5})?$/i.test(rawBase)
    ? rawBase
    : 'https://api.openai.com';
  const keySource = env.PA_OPENAI_API_KEY ? 'PA_OPENAI_API_KEY' : 'OPENAI_API_KEY';
  return { apiKey, apiBase, keySource };
}

const TOKEN_PLAN_KEY_RE = /^sk-sp-/i;

function isTokenPlanKey(apiKey: string): boolean {
  return TOKEN_PLAN_KEY_RE.test(apiKey.trim());
}

function bailianCredsMissingHint(env: NodeJS.ProcessEnv): { errorCode: string; hint: string } {
  const explicitKey = (env.PA_REALTIME_API_KEY || '').trim();
  const fallbackKey = (env.DASHSCOPE_API_KEY || '').trim();
  if (explicitKey && isTokenPlanKey(explicitKey)) {
    return {
      errorCode: 'token_plan_key_unsupported',
      hint: 'PA_REALTIME_API_KEY 为百炼 Token Plan 密钥（sk-sp-），不支持 WebRTC 实时语音；请改填标准百炼密钥（如 sk-ws-...）。',
    };
  }
  if (!explicitKey && fallbackKey && isTokenPlanKey(fallbackKey)) {
    return {
      errorCode: 'token_plan_key_unsupported',
      hint: '当前 DASHSCOPE_API_KEY 为百炼 Token Plan 密钥（sk-sp-），不支持 WebRTC 实时语音；请在 .env 中单独配置标准百炼密钥 PA_REALTIME_API_KEY（如 sk-ws-...）。',
    };
  }
  return {
    errorCode: 'missing_creds',
    hint: '缺少 DASHSCOPE_API_KEY 或 DASHSCOPE_WORKSPACE_ID（请加载 .env / voice-bot/.env 或配置 PA_REALTIME_*）。',
  };
}

function readBailianCreds(env: NodeJS.ProcessEnv): BailianCreds | undefined {
  const apiKey = (env.PA_REALTIME_API_KEY || env.DASHSCOPE_API_KEY || '').trim();
  const workspaceId = (env.PA_REALTIME_WORKSPACE_ID || env.DASHSCOPE_WORKSPACE_ID || '').trim();
  const rawRegion = (env.PA_REALTIME_REGION || env.DASHSCOPE_REGION || 'cn-beijing').trim();
  const region: LiveRegion = REGION_SET.has(rawRegion) ? (rawRegion as LiveRegion) : 'cn-beijing';
  if (!apiKey || isTokenPlanKey(apiKey) || !workspaceId || !WORKSPACE_RE.test(workspaceId)) return undefined;
  return {
    apiKey,
    workspaceId,
    region,
    keySource: env.PA_REALTIME_API_KEY ? 'PA_REALTIME_API_KEY' : 'DASHSCOPE_API_KEY',
    workspaceSource: env.PA_REALTIME_WORKSPACE_ID ? 'PA_REALTIME_WORKSPACE_ID' : 'DASHSCOPE_WORKSPACE_ID',
  };
}

function readGeminiCreds(env: NodeJS.ProcessEnv): GeminiCreds | undefined {
  const apiKey = (env.PA_GEMINI_API_KEY || env.GEMINI_API_KEY || env.GOOGLE_API_KEY || '').trim();
  if (!apiKey) return undefined;
  const rawBase = (env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com').trim().replace(/\/+$/, '');
  const apiBase = /^https:\/\/[a-z0-9.-]+(?::\d{2,5})?$/i.test(rawBase)
    ? rawBase
    : 'https://generativelanguage.googleapis.com';
  const keySource = env.PA_GEMINI_API_KEY ? 'PA_GEMINI_API_KEY' : env.GEMINI_API_KEY ? 'GEMINI_API_KEY' : 'GOOGLE_API_KEY';
  return { apiKey, apiBase, keySource };
}

export function buildBailianWebRtcUrl(workspaceId: string, region: LiveRegion, model: string): string {
  if (!WORKSPACE_RE.test(workspaceId)) throw new Error('无效的百炼 WorkspaceId');
  if (!REGION_SET.has(region)) throw new Error('不支持的百炼地域');
  if (!BAILIAN_MODEL_SET.has(model)) throw new Error(`不支持的实时模型：${model}`);
  return `https://${workspaceId}.${region}.maas.aliyuncs.com/api/v1/webrtc/realtime?model=${encodeURIComponent(model)}`;
}

// Only controlled states go into the live tool description. Never use a goal,
// an app-provided label, a result or a client-reported state here.
export function geminiStatusTools(tasks: LiveTaskItem[]): Array<Record<string, unknown>> {
  const tools = buildGeminiToolsPayload();
  const status = tools.find(t => t.name === 'get_task_status')!;
  const lines = tasks.slice(0, 6).map(t => {
    const effState = effectiveLiveTaskState(t.state, t.waitingFor) ?? t.state;
    const waiting = effState === 'waiting_approval' ? '等待高风险写入审批（不可口头放行）'
      : effState === 'waiting_user' ? (
      /群名|群聊|聊天标题/.test(t.progress) ? '需要确认群聊或群名' :
      /验证/.test(t.progress) ? '等待本人验证' :
      /解锁/.test(t.progress) ? '等待解锁' :
      /排队/.test(t.progress) ? '等待重新排队' :
      /重复操作|没有新信息/.test(t.progress) ? '页面无进展，已停止操作' : '等待本人补充信息'
    ) : effState === 'failed' ? '执行失败（未完成）' : '';
    const stage = effState === 'running' && /^(?:正在本机核对微信群名|已核实群名)/.test(t.progress)
      ? (t.progress.startsWith('已核实群名') ? '群名已核实，正在核对消息' : '正在核对微信群名') : '';
    return [t.id, effState, waiting || stage].filter(Boolean).join(' ');
  });
  status.description += '\n最近一次后台快照 ' + lines.join('，') +
    '。状态追问必须调用本工具确认。waiting_user 与 waiting_approval 均已暂停，failed 为未完成，严禁声称已完成或让用户继续盲等。未收到恢复工具成功回执前不得宣称恢复。';
  return tools;
}

export function buildGeminiToolsPayload(): Array<Record<string, unknown>> {
  return LIVE_TOOL_DEFINITIONS.map((t) => ({
    type: 'function',
    name: t.function.name,
    description: t.function.description,
    parameters: t.function.parameters,
  }));
}

function maskWorkspace(id: string): string {
  if (id.length <= 8) return id;
  return `${id.slice(0, 6)}...${id.slice(-4)}`;
}

const MAX_BODY_BYTES = 256 * 1024;
const DUPLICATE_DISPATCH_WINDOW_MS = 8_000;
const DEFAULT_LIVE_SESSION_TITLE = '新语音事件';
const SESSION_ID_RE = /^[a-f0-9-]{8,64}$/i;
const TURN_ID_RE = /^trn_[a-z0-9_-]{4,32}$/i;
const TRACE_LOOKUP_RE = /^[a-z0-9:_-]{6,80}$/i;
const ACTIVE_TASK_STATES = new Set(['running', 'queued', 'waiting_user', 'waiting_approval']);

function sessionShortCode(id: string): string {
  return `sess_${id.slice(0, 8)}`;
}

function normalizeTurnId(raw: unknown): string {
  if (typeof raw === 'string' && TURN_ID_RE.test(raw.trim())) return raw.trim();
  return `trn_${randomUUID().slice(0, 8)}`;
}
const FAST_MOBILE_APPS: ReadonlyArray<readonly [RegExp, string, string]> = [
  [/美团/u, '美团', 'com.sankuai.meituan'],
  [/大众点评|点评/u, '大众点评', 'com.dianping.v1'],
  [/高德(?:地图)?/u, '高德地图', 'com.autonavi.minimap'],
  [/百度地图/u, '百度地图', 'com.baidu.BaiduMap'],
  [/淘宝/u, '淘宝', 'com.taobao.taobao'],
  [/京东/u, '京东', 'com.jingdong.app.mall'],
  [/携程/u, '携程', 'ctrip.android.view'],
  [/12306|铁路12306/u, '12306', 'com.MobileTicket'],
  [/小红书/u, '小红书', 'com.xingin.xhs'],
  [/哔哩哔哩|b站|bilibili/iu, '哔哩哔哩', 'tv.danmaku.bili'],
  [/抖音/u, '抖音', 'com.ss.android.ugc.aweme'],
  [/微博/u, '微博', 'com.sina.weibo'],
  [/今日头条/u, '今日头条', 'com.ss.android.article.news'],
  [/微信/u, '微信', 'com.tencent.mm'],
  [/\bqq\b/iu, 'QQ', 'com.tencent.mobileqq'],
  [/饿了么/u, '饿了么', 'me.ele'],
  [/盒马/u, '盒马', 'com.wudaokou.hippo'],
  [/拼多多/u, '拼多多', 'com.xunmeng.pinduoduo'],
  [/飞猪/u, '飞猪', 'com.taobao.trip'],
  [/去哪儿/u, '去哪儿', 'com.Qunar'],
];
// 涉及写入、下单、订座、取号、私密填写、发消息、跨多 App 协作的任务不走直通，一律交完整 Router 处理
const FAST_MOBILE_UNSAFE_RE = /(?:付款|支付|下(?:一?个)?单|结算|提交订单|买单|加购|购物车|订(?:一?[个张桌间])?(?:座|位|桌|房|单)|预订|预定|预约|取号|排号|(?:取|排|拿)(?:一?[个张]|(?:\d+|[一二两三四五六七八九十]+)人?){1,2}(?:排队)?号|报名|填表|登录|注册|发(?:送)?(?:一?[个条句])?(?:消息|信息|微信|短信)|发给|发送给|评论|点赞|收藏|转发|私密|身份证|手机号|银行卡|密码|验证码|云电脑|codex|claude|dsh|代码|仓库|git)/iu;
const FAST_READONLY_SUFFIX_RE = /（只读查询，不预订、不下单、不付款）\s*$/u;

export function stripAppTitlePrefix(text: string, appName?: string): string {
  let out = text.trim();
  if (appName) {
    const escaped = appName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`^(?:${escaped}：\\s*)+`, 'u');
    out = out.replace(re, '');
  }
  return out.replace(/^(?:微信发信：|\S{2,6}地图：)\s*(?=\S{2,6}地图：)/u, '').trim();
}
const ROUTE_QUERY_HINT_RE = /(?:交通路线|最短的?路[线径]|最快的?路[线径]|怎么去|怎么走|导航去|坐地铁|打车去|公交路线|地铁和打车|地铁.{0,8}打车|打车.{0,8}地铁|交通方式|通勤|从.{0,10}(?:当前|现在).{0,4}位置.{0,4}去|去[^，,。]{1,18}(?:比较方便|方便吗|怎么最方便))/u;
const DINING_QUERY_HINT_RE = /(?:餐厅|粤菜|顺德菜|川菜|湘菜|火锅|潮汕|烧烤|日料|茶餐厅|招牌菜|菜单|附近美食|评分最高)/u;
const IMPLICIT_DINING_MOBILE_RE = /(?:附近.{0,12}(?:餐厅|菜|美食|火锅|评分)|招牌菜|差评|人均\s*\d+)/u;
const PRESET_MOBILE_SCENARIO_RE = /(?:排队|排多久|等位|几桌|矿泉水|报名)/u;
const SIMPLE_NEARBY_CARD_RE = /附近/u;
const COMPLEX_DINING_FILTER_RE = /(?:评分|人均|预算|\d+\s*元|招牌菜|差评|评价|包间|停车|聚餐|[市省区县路街站店馆城湾港园场院楼](?:附近))/u;
const FAST_PUBLIC_LOOKUP_RE = /(?:天气|气温|降雨|台风|空气质量|pm2\.5|汇率|油价|股价|市值|金价|放假|节假日|限行|航班动态|几点日出|几点日落|什么时候上映|最新新闻|热搜|官网|票价|开放时间)/iu;

export function buildFastReadOnlyPayload(
  goal: string,
  opts: { mobileEnabled: boolean; mobileOnline?: boolean | 'unknown'; preserveLabPresets?: boolean },
): { liveFastPath: { decision: Record<string, unknown> } } | undefined {
  const trimmed = goal.trim();
  if (!trimmed) return undefined;
  if (opts.mobileEnabled && opts.mobileOnline !== false) {
    const skipForPreset = opts.preserveLabPresets && (
      PRESET_MOBILE_SCENARIO_RE.test(trimmed)
      || (SIMPLE_NEARBY_CARD_RE.test(trimmed) && DINING_QUERY_HINT_RE.test(trimmed) && !COMPLEX_DINING_FILTER_RE.test(trimmed))
    );
    const fastApp = !skipForPreset ? resolveFastMobileApp(trimmed, 'auto') : undefined;
    if (fastApp) {
      const cleanFastGoal = stripAppTitlePrefix(trimmed, fastApp.name);
      return {
        liveFastPath: {
          decision: {
            action: 'new_task',
            kind: 'mobile_task',
            title: `${fastApp.name}：${cleanFastGoal.replace(/\s+/g, ' ').slice(0, 26)}`,
            args: {
              goal: `${cleanFastGoal}${FAST_READONLY_SUFFIX_RE.test(cleanFastGoal) ? '' : '（只读查询，不预订、不下单、不付款）'}`,
              scenario: 'generic_mobile',
              appName: fastApp.name,
              expectedPackage: fastApp.pkg,
              visionMode: 'on_demand',
            },
            ack: `正在用手机${fastApp.name}直通查询（已跳过慢路由）。`,
          },
        },
      };
    }
  }
  const fastLookup = resolveFastPublicLookup(trimmed, 'auto');
  if (fastLookup) {
    return {
      liveFastPath: {
        decision: {
          action: 'new_task',
          kind: 'public_lookup',
          title: fastLookup.title,
          args: { query: fastLookup.query },
          ack: `正在并行检索公开信息：${fastLookup.title}（不占用手机队列）。`,
        },
      },
    };
  }
  return undefined;
}

export function resolveFastMobileApp(goal: string, target: string, explicitAppName?: string): { name: string; pkg: string } | undefined {
  if (FAST_MOBILE_UNSAFE_RE.test(goal.replace(/\s+/gu, '')) || isWeChatSendRequest(goal, explicitAppName) || isTaskStatusQuery(goal)) return undefined;
  if (explicitAppName && explicitAppName.trim()) {
    const clean = explicitAppName.trim();
    const hit = FAST_MOBILE_APPS.find(([re, name]) => name === clean || re.test(clean));
    if (hit) return { name: hit[1], pkg: hit[2] };
  }
  const hits = FAST_MOBILE_APPS.filter(([re]) => re.test(goal));
  if (hits.length === 1) return { name: hits[0][1], pkg: hits[0][2] };
  if (hits.length > 1) return undefined;
  // 未显式说 App 名时，高确定性单 App 场景（交通/通勤对比 → 高德地图，附近餐厅/招牌菜/差评 → 美团）直接走直通
  if (ROUTE_QUERY_HINT_RE.test(goal)) return { name: '高德地图', pkg: 'com.autonavi.minimap' };
  if (DINING_QUERY_HINT_RE.test(goal) && (target === 'mobile' || IMPLICIT_DINING_MOBILE_RE.test(goal))) {
    return { name: '美团', pkg: 'com.sankuai.meituan' };
  }
  return undefined;
}

export function resolveFastPublicLookup(goal: string, target: string): { query: string; title: string } | undefined {
  if (target === 'mobile' || target === 'computer' || target === 'harness') return undefined;
  if (FAST_MOBILE_UNSAFE_RE.test(goal.replace(/\s+/gu, '')) || isTaskStatusQuery(goal) || looksLikePrivateIdentity(goal)) return undefined;
  if (FAST_MOBILE_APPS.some(([re]) => re.test(goal))) return undefined;
  if (ROUTE_QUERY_HINT_RE.test(goal) || DINING_QUERY_HINT_RE.test(goal)) return undefined;
  if (!FAST_PUBLIC_LOOKUP_RE.test(goal)) return undefined;
  const query = goal.replace(/\s+/g, ' ').trim();
  if (!query) return undefined;
  const cleanTitle = query.replace(/^(?:请|帮我)?(?:顺便)?(?:查询|查一下|搜一下|搜索|查查|搜搜|查|搜)\s*/u, '').trim() || query;
  return { query, title: `查询${cleanTitle.slice(0, 32)}` };
}

function isNearDuplicateGoal(a: string, b: string): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/[\s，。！？,.!?:：；;、'"“”‘’（）()]/g, '');
  const na = norm(a);
  const nb = norm(b);
  if (!na || !nb) return false;
  if (na === nb || na.includes(nb) || nb.includes(na)) return true;
  const charsA = new Set(na);
  let overlap = 0;
  for (const ch of new Set(nb)) {
    if (charsA.has(ch)) overlap += 1;
  }
  return overlap / Math.max(charsA.size, new Set(nb).size) >= 0.72;
}

const SCREENSHOT_ONLY_RE = /(?:(?:截屏|截图|抓一眼|看一眼|看看|拍一下|发一张).{0,10}(?:手机|屏幕|主屏|画面|照片)|(?:手机|屏幕|主屏|画面).{0,8}(?:截屏|截图|照片))/u;
const ACTION_INTENT_RE = /(?:美团|点评|淘宝|京东|微信|抖音|小红书|高德|携程|搜索|搜一下|查一下|查找|点餐|加购|购物车|下单|取号|排队|订座|点击|打开|填写)/u;

function isScreenshotOnlyGoal(goal: string): boolean {
  return SCREENSHOT_ONLY_RE.test(goal) && !ACTION_INTENT_RE.test(goal);
}

function readRawBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let total = 0;
    let out = '';
    req.on('data', (chunk: Buffer | string) => {
      const s = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      total += Buffer.byteLength(s);
      if (total > MAX_BODY_BYTES) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      out += s;
    });
    req.on('end', () => resolve(out));
    req.on('error', reject);
  });
}

function json(res: ServerResponse, code: number, data: unknown): void {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

function safeAsset(file: string): string {
  return readFileSync(new URL(file, import.meta.url), 'utf8');
}

interface SseClient {
  res: ServerResponse;
  sessionId?: string;
  lastTasksJson: string;
  lastBusyJson: string;
}

export class LiveWorkbench {
  private readonly bootId = `boot_${randomUUID().slice(0, 8)}`;
  private app: App;
  private env: NodeJS.ProcessEnv;
  private fetchImpl: typeof fetch;
  private createUpstreamWs: (url: string, headers: Record<string, string>) => UpstreamWsLike;
  private activeWsBridges = new Set<() => void>();
  private artifactRoot: string;
  private holdFile: string;
  private controlFile: string;
  private inspectScreenFn: () => Promise<SmartScreenResult>;
  private now: () => Date;
  private sseClients = new Set<SseClient>();
  private recentEvents: LiveEventPayload[] = [];
  private toolHistory: LiveToolAudit[] = [];
  private sdpHistory: LiveSdpAudit[] = [];
  private sidecarHistory: LiveSidecarAudit[] = [];
  private sidecars = new Map<string, LiveSidecarRouter>();
  private recentModelTool = new Map<string, { at: number; sessionId?: string; query: string }>();
  private screenCache = new Map<string, { png: Buffer; at: string }>();
  private lastDispatchedBySession = new Map<string, { at: number; goal: string; requestId: string }>();
  private inFlightDispatches = new Map<string, Promise<unknown>>();
  private lastHeartbeatByTask = new Map<string, { at: number; progress: string }>();
  private heartbeatIntervalMs: number;
  private requestToSession = new Map<string, string>();
  private pollTimer?: NodeJS.Timeout;
  private assets: Record<string, { type: string; body: string }>;
  private unsubMessage?: () => void;

  constructor(app: App, opts: LivePageOptions = {}) {
    this.app = app;
    this.env = opts.env ?? process.env;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.createUpstreamWs = opts.createUpstreamWs ?? ((url, headers) => new WebSocket(url, { headers } as any) as unknown as UpstreamWsLike);
    this.artifactRoot = resolve(app.config.mobile.artifactsDir);
    this.controlFile = resolve(app.config.mobile.controlFile ?? join(this.artifactRoot, '..', 'control.json'));
    this.holdFile = join(dirname(this.controlFile), 'private-fill.json');
    if (opts.inspectScreen) {
      this.inspectScreenFn = opts.inspectScreen;
    } else if (opts.captureScreen) {
      const cap = opts.captureScreen;
      this.inspectScreenFn = async () => ({ screenState: 'unlocked', source: 'main_display', png: await cap() });
    } else {
      this.inspectScreenFn = () => this.defaultInspectScreen();
    }
    this.now = opts.now ?? app.now;
    this.heartbeatIntervalMs = typeof opts.heartbeatIntervalMs === 'number' && opts.heartbeatIntervalMs >= 100
      ? opts.heartbeatIntervalMs
      : 25_000;
    this.app.store.db.exec(`
      CREATE TABLE IF NOT EXISTS live_messages(
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        label TEXT NOT NULL,
        text TEXT NOT NULL,
        provider TEXT,
        images_json TEXT,
        nearby_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_live_messages_session ON live_messages(session_id, created_at);
      CREATE TABLE IF NOT EXISTS live_traces(
        id TEXT PRIMARY KEY,
        turn_id TEXT NOT NULL,
        session_id TEXT,
        kind TEXT NOT NULL,
        provider TEXT,
        summary TEXT NOT NULL,
        status TEXT NOT NULL,
        duration_ms INTEGER,
        task_id TEXT,
        request_id TEXT,
        payload_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_live_traces_session ON live_traces(session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_live_traces_turn ON live_traces(turn_id, created_at);
    `);
    const bootTag = randomUUID().slice(0, 8);
    const html = safeAsset('./live.html')
      .replace('/lab/live.css', `/lab/live.css?v=${bootTag}`)
      .replace('/lab/live.js', `/lab/live.js?v=${bootTag}`);
    this.assets = {
      '/lab/live': { type: 'text/html; charset=utf-8', body: html },
      '/lab/live-voice.js': { type: 'application/javascript; charset=utf-8', body: safeAsset('./live-voice.js') },
      '/lab/live.js': { type: 'application/javascript; charset=utf-8', body: safeAsset('./live.js') },
      '/lab/live.css': { type: 'text/css; charset=utf-8', body: safeAsset('./live.css') },
    };
    this.unsubMessage = this.app.control.onMessage((_owner, msg) => this.onPaOutbound(msg));
  }

  close(): void {
    this.unsubMessage?.();
    this.unsubMessage = undefined;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    for (const client of this.sseClients) {
      try { client.res.end(); } catch { /* ignore */ }
    }
    this.sseClients.clear();
    for (const cleanup of [...this.activeWsBridges]) {
      try { cleanup(); } catch { /* ignore */ }
    }
    this.activeWsBridges.clear();
  }

  /** 管理员同源 WebSocket 升级：支持 /api/live/gemini-ws 与 /api/live/openai-ws 纯 TCP 代理中继（免 UDP/TUN）。 */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL): boolean {
    const sid = this.validSessionId(url.searchParams.get('sessionId'));
    if (url.pathname === '/api/live/openai-ws') {
      return this.handleOpenAiUpgrade(req, socket, head, sid);
    }
    if (url.pathname !== '/api/live/gemini-ws') return false;
    const creds = readGeminiCreds(this.env);
    if (!creds) {
      rejectUpgrade(socket, 503, 'Missing GEMINI_API_KEY');
      return true;
    }
    const client = acceptLocalWebSocket(req, socket, head);
    if (!client) return true;

    const wsUrl = `${creds.apiBase.replace(/^https:/i, 'wss:')}/v1beta/interactions/live`;
    const started = Date.now();
    let upstream: UpstreamWsLike | undefined;
    let upstreamOpen = false;
    let closed = false;
    const queued: string[] = [];

    const cleanup = () => {
      if (closed) return;
      closed = true;
      this.activeWsBridges.delete(cleanup);
      try { upstream?.close(1000, 'bridge_closed'); } catch { /* ignore */ }
      try { client.close(1000, 'bridge_closed'); } catch { /* ignore */ }
    };
    this.activeWsBridges.add(cleanup);

    try {
      upstream = this.createUpstreamWs(wsUrl, { 'x-goog-api-key': creds.apiKey });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.recordSdpAudit({ at: this.now().toISOString(), provider: 'gemini-live', model: 'ws', region: 'global', sessionId: sid, status: 502, durationMs: Date.now() - started, ok: false, error: msg.slice(0, 180) });
      client.sendText(JSON.stringify({ event_type: 'error', error: { message: `无法连接 Google WS：${msg}`, code: 'upstream_connect_failed' } }));
      cleanup();
      return true;
    }

    const safeUpstreamSend = (raw: string): boolean => {
      if (closed || !upstream || upstream.readyState !== 1) return false;
      try {
        upstream.send(raw);
        return true;
      } catch {
        client.sendText(JSON.stringify({ event_type: 'pa.ws.closed', code: 1006, reason: 'upstream_send_error' }));
        cleanup();
        return false;
      }
    };

    upstream.addEventListener('open', () => {
      upstreamOpen = true;
      this.recordSdpAudit({ at: this.now().toISOString(), provider: 'gemini-live', model: 'ws-proxy', region: 'global', sessionId: sid, status: 101, durationMs: Date.now() - started, ok: true });
      client.sendText(JSON.stringify({ event_type: 'pa.ws.open' }));
      while (queued.length && upstream && upstream.readyState === 1) {
        if (!safeUpstreamSend(queued.shift()!)) break;
      }
    });

    upstream.addEventListener('message', async (ev: { data: unknown }) => {
      if (closed) return;
      try {
        let text: string;
        if (typeof ev.data === 'string') text = ev.data;
        else if (ev.data && typeof (ev.data as Blob).arrayBuffer === 'function') {
          text = Buffer.from(await (ev.data as Blob).arrayBuffer()).toString('utf8');
        } else if (Buffer.isBuffer(ev.data)) {
          text = ev.data.toString('utf8');
        } else {
          text = String(ev.data ?? '');
        }
        if (text) client.sendText(text);
      } catch { /* ignore */ }
    });

    upstream.addEventListener('error', (ev: any) => {
      if (closed) return;
      const msg = String(ev?.message || ev?.error?.message || 'Google WebSocket 连接失败（请检查本机代理 7890）');
      this.recordSdpAudit({ at: this.now().toISOString(), provider: 'gemini-live', model: 'ws-proxy', region: 'global', sessionId: sid, status: 502, durationMs: Date.now() - started, ok: false, error: msg.slice(0, 180) });
      client.sendText(JSON.stringify({ event_type: 'error', error: { message: msg, code: 'upstream_ws_error' } }));
      if (!upstreamOpen || upstream?.readyState !== 1) {
        client.sendText(JSON.stringify({ event_type: 'pa.ws.closed', code: 1006, reason: 'upstream_ws_error' }));
        cleanup();
      }
    });

    upstream.addEventListener('close', (ev: any) => {
      if (closed) return;
      const code = typeof ev?.code === 'number' ? ev.code : 1000;
      const reason = typeof ev?.reason === 'string' ? ev.reason : '';
      client.sendText(JSON.stringify({ event_type: 'pa.ws.closed', code, reason }));
      cleanup();
    });

    const forwardUpstream = (jsonStr: string) => {
      if (closed) return;
      if (upstreamOpen && upstream && upstream.readyState === 1) {
        safeUpstreamSend(jsonStr);
      } else if (queued.length < 32) {
        queued.push(jsonStr);
      }
    };

    let startedGemini = false;
    client.onMessage((raw) => {
      let msg: Record<string, unknown>;
      try { msg = JSON.parse(raw); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'pa.sync_tasks') {
        const eventId = typeof msg.eventId === 'string' ? msg.eventId.slice(0, 128) : '';
        const taskId = typeof msg.taskId === 'string' ? msg.taskId.slice(0, 128) : '';
        const answer = (event_type: string) => client.sendText(JSON.stringify({ event_type, sessionId: sid, taskId, eventId }));
        // Duplex accepts custom tool updates only. The bridge receipt confirms
        // forwarding to the open socket, not model consumption or speech.
        if (!startedGemini || !upstreamOpen || upstream?.readyState !== 1 || !sid ||
            msg.sessionId !== sid || !eventId || !this.validSessionId(sid)) {
          answer('pa.tasks.failed');
          return;
        }
        const tasks = this.listTasksSnapshot(sid);
        const target = tasks.find(t => t.id === taskId);
        if (!tasks.length || (taskId && !target)) {
          answer('pa.tasks.failed');
          return;
        }
        const tools = geminiStatusTools(target ? [target,...tasks.filter(t => t !== target)] : tasks);
        try {
          upstream.send(JSON.stringify({event_type:'interaction.update',tools}));
        } catch {
          answer('pa.tasks.failed');
          return;
        }
        answer('pa.tasks.forwarded');
        return;
      }
      if (msg.type === 'pa.start') {
        startedGemini = true;
        const model = typeof msg.model === 'string' && GEMINI_MODEL_SET.has(msg.model) ? msg.model : 'gemini-live-duplex-1';
        const voice = typeof msg.voice === 'string' && msg.voice.trim() ? msg.voice.trim() : 'Puck';
        const instructions = typeof msg.instructions === 'string' ? msg.instructions : '';
        const createPayload = {
          event_type: 'interaction.create',
          model,
          store: false,
          ...(instructions ? { system_instruction: instructions } : {}),
          tools: buildGeminiToolsPayload(),
          generation_config: {
            thinking_level: 'medium',
            speech_config: [{ voice, language: 'zh-CN' }],
          },
        };
        forwardUpstream(JSON.stringify(createPayload));
        return;
      }
      // Ignore obsolete system_instruction updates from a tab loaded before the upgrade.
      if (msg.event_type === 'interaction.update') {
        client.sendText(JSON.stringify({event_type:'pa.tasks.failed',reason:'reload_required'}));
        return;
      }
      if (typeof msg.event_type === 'string') {
        forwardUpstream(raw);
      }
    });

    client.onClose(() => cleanup());
    return true;
  }

  private handleOpenAiUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, sid?: string): boolean {
    const creds = readOpenAiCreds(this.env);
    if (!creds) {
      rejectUpgrade(socket, 503, 'Missing OPENAI_API_KEY');
      return true;
    }
    const client = acceptLocalWebSocket(req, socket, head);
    if (!client) return true;

    const wsUrl = `${creds.apiBase.replace(/^https:/i, 'wss:')}/v1/live/sessions`;
    const started = Date.now();
    let upstream: UpstreamWsLike | undefined;
    let upstreamOpen = false;
    let closed = false;
    const queued: Array<{ raw: string; audio?: unknown; at: number }> = [];
    let drops = 0;
    let lastNotice = -Infinity;
    const pacer = new LiveInputPacer(
      (raw) => {
        if (!closed && upstream?.readyState === 1) {
          try { upstream.send(raw); } catch { cleanup(); }
        }
      },
      () => upstream?.bufferedAmount || 0,
      (reason) => {
        drops++;
        const now = performance.now();
        if (now - lastNotice < 1000) return;
        lastNotice = now;
        client.sendText(JSON.stringify({ type: 'pa.audio.drop', reason, drops }));
      },
    );

    const cleanup = () => {
      if (closed) return;
      closed = true;
      pacer.close();
      queued.length = 0;
      this.activeWsBridges.delete(cleanup);
      try { upstream?.close(1000, 'bridge_closed'); } catch { /* ignore */ }
      try { client.close(1000, 'bridge_closed'); } catch { /* ignore */ }
    };
    this.activeWsBridges.add(cleanup);

    try {
      upstream = this.createUpstreamWs(wsUrl, { Authorization: `Bearer ${creds.apiKey}` });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.recordSdpAudit({ at: this.now().toISOString(), provider: 'openai-live', model: 'ws-proxy', region: 'global', sessionId: sid, status: 502, durationMs: Date.now() - started, ok: false, error: msg.slice(0, 180) });
      client.sendText(JSON.stringify({ type: 'error', error: { message: `无法连接 OpenAI Live WS：${msg}`, code: 'upstream_connect_failed' } }));
      cleanup();
      return true;
    }

    const safeUpstreamSend = (raw: string): boolean => {
      if (closed || !upstream || upstream.readyState !== 1) return false;
      try {
        upstream.send(raw);
        return true;
      } catch {
        client.sendText(JSON.stringify({ type: 'pa.ws.closed', code: 1006, reason: 'upstream_send_error' }));
        cleanup();
        return false;
      }
    };

    upstream.addEventListener('open', () => {
      if (closed) return;
      upstreamOpen = true;
      this.recordSdpAudit({ at: this.now().toISOString(), provider: 'openai-live', model: 'ws-proxy', region: 'global', sessionId: sid, status: 101, durationMs: Date.now() - started, ok: true });
      client.sendText(JSON.stringify({ type: 'pa.ws.open' }));
      while (queued.length && upstream && upstream.readyState === 1) {
        const packet = queued.shift()!;
        if (packet.audio !== undefined) pacer.push(packet.raw, packet.audio, packet.at);
        else if (!safeUpstreamSend(packet.raw)) break;
      }
    });

    upstream.addEventListener('message', async (ev: { data: unknown }) => {
      if (closed) return;
      try {
        let text: string;
        if (typeof ev.data === 'string') text = ev.data;
        else if (ev.data && typeof (ev.data as Blob).arrayBuffer === 'function') {
          text = Buffer.from(await (ev.data as Blob).arrayBuffer()).toString('utf8');
        } else if (Buffer.isBuffer(ev.data)) {
          text = ev.data.toString('utf8');
        } else {
          text = String(ev.data ?? '');
        }
        if (!text || closed) return;
        try {
          const packet = JSON.parse(text);
          if (packet?.error?.code === 'input_audio_rate_limit_exceeded') pacer.rateLimited();
          if ((packet?.type === 'session.output_audio.delta' || packet?.type === 'response.audio.delta')
              && (packet.delta || packet.audio)) pacer.outputReceived();
        } catch { /* forward unknown upstream messages unchanged */ }
        client.sendText(text);
      } catch { /* ignore */ }
    });

    upstream.addEventListener('error', (ev: any) => {
      if (closed) return;
      const msg = String(ev?.message || ev?.error?.message || 'OpenAI Live WebSocket 连接失败（请检查本机代理 7890）');
      this.recordSdpAudit({ at: this.now().toISOString(), provider: 'openai-live', model: 'ws-proxy', region: 'global', sessionId: sid, status: 502, durationMs: Date.now() - started, ok: false, error: msg.slice(0, 180) });
      client.sendText(JSON.stringify({ type: 'error', error: { message: msg, code: 'upstream_ws_error' } }));
      if (!upstreamOpen || upstream?.readyState !== 1) {
        client.sendText(JSON.stringify({ type: 'pa.ws.closed', code: 1006, reason: 'upstream_ws_error' }));
        cleanup();
      }
    });

    upstream.addEventListener('close', (ev: any) => {
      if (closed) return;
      const code = typeof ev?.code === 'number' ? ev.code : 1000;
      const reason = typeof ev?.reason === 'string' ? ev.reason : '';
      client.sendText(JSON.stringify({ type: 'pa.ws.closed', code, reason }));
      cleanup();
    });

    const forwardUpstream = (jsonStr: string, audio?: unknown) => {
      if (closed) return;
      if (upstreamOpen && upstream && upstream.readyState === 1) {
        if (audio !== undefined) pacer.push(jsonStr, audio);
        else safeUpstreamSend(jsonStr);
      } else if (queued.length < 32) {
        queued.push({ raw: jsonStr, audio, at: performance.now() });
      }
    };

    client.onMessage((raw) => {
      let msg: Record<string, unknown>;
      try { msg = JSON.parse(raw); } catch { return; }
      if (msg.type === 'pa.start') {
        const model = typeof msg.model === 'string' && OPENAI_MODEL_SET.has(msg.model) ? msg.model : 'gpt-live-1.2';
        const voice = typeof msg.voice === 'string' && msg.voice.trim() ? msg.voice.trim() : 'marin';
        const instructions = typeof msg.instructions === 'string' ? msg.instructions : '';
        const startPayload = {
          type: 'session.start',
          event_id: `evt_${randomUUID().slice(0, 12)}`,
          session: {
            model,
            ...(instructions ? { instructions } : {}),
            audio: {
              format: { type: 'audio/pcm', rate: 24000 },
              output: { voice },
            },
            delegation: { type: 'client' },
          },
        };
        forwardUpstream(JSON.stringify(startPayload));
        return;
      }
      if (typeof msg.type === 'string') {
        forwardUpstream(raw, msg.type === 'session.input_audio.append' ? (msg.audio ?? null) : undefined);
      }
    });

    client.onClose(() => cleanup());
    return true;
  }

  private ensurePolling(): void {
    if (this.pollTimer || this.sseClients.size === 0) return;
    this.pollTimer = setInterval(() => {
      if (this.sseClients.size === 0) {
        if (this.pollTimer) clearInterval(this.pollTimer);
        this.pollTimer = undefined;
        return;
      }
      this.broadcastTasksIfChanged();
    }, 2000);
    this.pollTimer.unref?.();
  }

  private async defaultInspectScreen(): Promise<SmartScreenResult> {
    if (!this.app.config.mobile.enabled) throw new Error('手机执行能力未开启，无法读取画面');
    const device = await activeAdbTarget(this.app.config.mobile);
    if (!device || !/^[a-zA-Z0-9._:-]+$/.test(device) || device.startsWith('-')) {
      throw new Error('当前设备未配置有效的 ADB 地址，无法读取手机画面');
    }
    // 1. 优先检查是否存在活跃的后台 scrcpy 虚拟屏（存在则直接截全彩虚拟屏，不受主屏熄屏影响）
    try {
      const sf = await execFileAsync('adb', ['-s', device, 'shell', 'dumpsys SurfaceFlinger --display-id'], { timeout: 4000 });
      const ids = [...String(sf.stdout || '').matchAll(/^Display (\d+) \(Virtual display\): displayName="scrcpy"/gm)].map((m) => m[1]);
      if (ids.length === 1) {
        const cap = await execFileAsync('adb', ['-s', device, 'exec-out', 'screencap', '-p', '-d', ids[0]], {
          encoding: 'buffer',
          timeout: 7000,
          maxBuffer: 16 * 1024 * 1024,
        });
        if (cap.stdout.subarray(0, 8).equals(PNG_MAGIC)) {
          return { screenState: 'virtual_active', source: 'virtual_display', png: cap.stdout };
        }
      }
    } catch { /* 无虚拟屏或 SurfaceFlinger 不可读，降级检查主屏 */ }

    // 2. 检查物理主屏亮屏/熄屏/锁屏状态：熄屏时不再返回纯黑 PNG
    let screenState: SmartScreenResult['screenState'] = 'unknown';
    try {
      const [power, win] = await Promise.all([
        execFileAsync('adb', ['-s', device, 'shell', 'dumpsys power'], { timeout: 4000 }),
        execFileAsync('adb', ['-s', device, 'shell', 'dumpsys window'], { timeout: 4000 }),
      ]);
      const pOut = String(power.stdout || '');
      const wOut = String(win.stdout || '');
      if (/mWakefulness=(?:Asleep|Dozing)/.test(pOut)) {
        return { screenState: 'screen_off', source: 'none' };
      }
      if (/(?:isKeyguardShowing|mKeyguardShowing|mShowingLockscreen|mDreamingLockscreen)=true/.test(wOut)) {
        screenState = 'locked';
      } else if (/mWakefulness=Awake/.test(pOut)) {
        screenState = 'unlocked';
      }
    } catch { /* 状态查询失败时仍尝试安全截主屏 */ }

    const png = await phoneScreen(device, {
      python: this.app.config.mobile.python,
      holdFile: this.holdFile,
      controlFile: this.controlFile,
    });
    return { screenState, source: 'main_display', png };
  }

  private resolveTaskImages(taskId?: string, requestId?: string, previewImage?: unknown): VisualEvidenceItem[] {
    const traceId = taskId ? this.app.control.trace.lookup(`task:${taskId}`) : undefined;
    const found = findRunEvidenceByTrace(
      this.artifactRoot,
      { traceId, requestId },
      { maxItems: 3, urlPrefix: '/api/live/evidence', holdFile: this.holdFile },
    );
    const items = found?.items ? [...found.items] : [];
    if (typeof previewImage === 'string') {
      const m = previewImage.match(/^\/api\/lab\/evidence\/([^/]+)\/([^/]+)$/);
      if (m && EVIDENCE_RUN_RE.test(m[1]) && EVIDENCE_FRAME_RE.test(m[2])) {
        const liveUrl = `/api/live/evidence/${m[1]}/${m[2]}`;
        if (!items.some((it) => it.url === liveUrl)) {
          items.push({ runId: m[1], file: m[2], url: liveUrl, label: '任务关键画面', bytes: 0 });
        }
      }
    }
    return items.slice(0, 3);
  }

  private sidecarFor(sessionId?: string): LiveSidecarRouter {
    const key = sessionId && SESSION_ID_RE.test(sessionId) ? sessionId : '__global__';
    let router = this.sidecars.get(key);
    if (!router) {
      router = new LiveSidecarRouter(this.now);
      this.sidecars.set(key, router);
    }
    return router;
  }

  private validSessionId(id: unknown): string | undefined {
    if (typeof id !== 'string') return undefined;
    const trimmed = id.trim();
    if (!SESSION_ID_RE.test(trimmed)) return undefined;
    const exists = this.app.store.db
      .prepare('SELECT 1 FROM lab_sessions WHERE id=? AND principal IS NULL')
      .get(trimmed);
    return exists ? trimmed : undefined;
  }

  private createSession(title?: string): LiveSessionSummary {
    const id = randomUUID();
    const cleanTitle = (typeof title === 'string' && title.trim() ? title.trim().slice(0, 40) : DEFAULT_LIVE_SESSION_TITLE);
    const ts = this.now().toISOString();
    this.app.store.db
      .prepare("INSERT INTO lab_sessions(id,title,created_at,updated_at,seed_events,principal) VALUES (?,?,?,?,'[]',NULL)")
      .run(id, cleanTitle, ts, ts);
    return { id, shortCode: sessionShortCode(id), title: cleanTitle, createdAt: ts, updatedAt: ts, messageCount: 0, activeTaskCount: 0 };
  }

  private ensureSession(requestedId?: string): LiveSessionSummary {
    const valid = this.validSessionId(requestedId);
    if (valid) {
      const found = this.listSessions().find((s) => s.id === valid);
      if (found) return found;
      const row = this.app.store.db
        .prepare('SELECT id, title, created_at, updated_at FROM lab_sessions WHERE id=? AND principal IS NULL')
        .get(valid) as Record<string, unknown> | undefined;
      if (row) {
        const msgCnt = Number((this.app.store.db.prepare('SELECT COUNT(*) AS cnt FROM live_messages WHERE session_id=?').get(valid) as { cnt?: number } | undefined)?.cnt ?? 0);
        const activeCnt = this.listTasksSnapshot(valid).filter((t) => ACTIVE_TASK_STATES.has(t.state)).length;
        return {
          id: valid,
          shortCode: sessionShortCode(valid),
          title: String(row.title || DEFAULT_LIVE_SESSION_TITLE),
          createdAt: String(row.created_at || ''),
          updatedAt: String(row.updated_at || ''),
          messageCount: msgCnt,
          activeTaskCount: activeCnt,
        };
      }
    }
    const existing = this.listSessions();
    if (existing.length > 0) return existing[0];
    return this.createSession();
  }

  private listSessions(): LiveSessionSummary[] {
    const rows = this.app.store.db
      .prepare('SELECT id, title, created_at, updated_at FROM lab_sessions WHERE principal IS NULL ORDER BY updated_at DESC LIMIT 30')
      .all() as Array<Record<string, unknown>>;
    const msgCounts = new Map<string, number>();
    for (const r of this.app.store.db.prepare('SELECT session_id, COUNT(*) AS cnt FROM live_messages GROUP BY session_id').all() as Array<Record<string, unknown>>) {
      msgCounts.set(String(r.session_id), Number(r.cnt || 0));
    }
    const activeBySession = new Map<string, number>();
    for (const t of this.listTasksSnapshot()) {
      if (t.sessionId && ACTIVE_TASK_STATES.has(t.state)) {
        activeBySession.set(t.sessionId, (activeBySession.get(t.sessionId) ?? 0) + 1);
      }
    }
    return rows.map((r) => {
      const id = String(r.id);
      return {
        id,
        shortCode: sessionShortCode(id),
        title: String(r.title || DEFAULT_LIVE_SESSION_TITLE),
        createdAt: String(r.created_at || ''),
        updatedAt: String(r.updated_at || ''),
        messageCount: msgCounts.get(id) ?? 0,
        activeTaskCount: activeBySession.get(id) ?? 0,
      };
    });
  }

  private recordTrace(input: {
    turnId?: string;
    sessionId?: string;
    kind: string;
    provider?: string;
    summary: string;
    status: string;
    durationMs?: number;
    taskId?: string;
    requestId?: string;
    payload?: unknown;
  }): LiveTraceEntry {
    const id = `ltr_${randomUUID().slice(0, 10)}`;
    const turnId = normalizeTurnId(input.turnId);
    const createdAt = this.now().toISOString();
    let payloadJson: string | null = null;
    if (input.payload !== undefined) {
      try {
        payloadJson = JSON.stringify(input.payload).slice(0, 12_000);
      } catch {
        payloadJson = null;
      }
    }
    const summary = String(input.summary || '').slice(0, 500);
    const status = String(input.status || 'ok').slice(0, 40);
    const kind = String(input.kind || 'event').slice(0, 40);
    this.app.store.db
      .prepare(
        `INSERT INTO live_traces(id,turn_id,session_id,kind,provider,summary,status,duration_ms,task_id,request_id,payload_json,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        turnId,
        input.sessionId ?? null,
        kind,
        input.provider ?? null,
        summary,
        status,
        typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) ? Math.round(input.durationMs) : null,
        input.taskId ?? null,
        input.requestId ?? null,
        payloadJson,
        createdAt,
      );
    return {
      id,
      turnId,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      kind,
      ...(input.provider ? { provider: input.provider } : {}),
      summary,
      status,
      ...(typeof input.durationMs === 'number' ? { durationMs: Math.round(input.durationMs) } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.requestId ? { requestId: input.requestId } : {}),
      ...(input.payload !== undefined ? { payload: input.payload } : {}),
      createdAt,
    };
  }

  private mapTraceRows(rows: Array<Record<string, unknown>>): LiveTraceEntry[] {
    return rows.map((r) => {
      let payload: unknown;
      if (typeof r.payload_json === 'string' && r.payload_json) {
        try { payload = JSON.parse(r.payload_json); } catch { payload = r.payload_json; }
      }
      return {
        id: String(r.id),
        turnId: String(r.turn_id),
        ...(typeof r.session_id === 'string' && r.session_id ? { sessionId: r.session_id } : {}),
        kind: String(r.kind),
        ...(typeof r.provider === 'string' && r.provider ? { provider: r.provider } : {}),
        summary: String(r.summary || ''),
        status: String(r.status || ''),
        ...(typeof r.duration_ms === 'number' ? { durationMs: r.duration_ms } : {}),
        ...(typeof r.task_id === 'string' && r.task_id ? { taskId: r.task_id } : {}),
        ...(typeof r.request_id === 'string' && r.request_id ? { requestId: r.request_id } : {}),
        ...(payload !== undefined ? { payload } : {}),
        createdAt: String(r.created_at || ''),
      };
    });
  }

  private listSessionTraces(sessionId: string, limit = 80): LiveTraceEntry[] {
    const rows = this.app.store.db
      .prepare('SELECT * FROM live_traces WHERE session_id=? ORDER BY rowid DESC LIMIT ?')
      .all(sessionId, limit) as Array<Record<string, unknown>>;
    return this.mapTraceRows(rows.reverse());
  }

  private lookupTrace(rawQuery: string): Record<string, unknown> | undefined {
    const q = rawQuery.trim();
    if (!TRACE_LOOKUP_RE.test(q)) return undefined;
    const db = this.app.store.db;
    const cleanSessPrefix = q.startsWith('live-session:') ? q.slice('live-session:'.length)
      : q.startsWith('live:') ? q.slice('live:'.length)
      : q.startsWith('sess_') ? q.slice('sess_'.length)
      : q;

    let matchedBy: 'session' | 'turn' | 'task' | 'request' | undefined;
    let sessionId: string | undefined;
    let turnRows: LiveTraceEntry[] = [];

    if (q.startsWith('trn_')) {
      const rows = db.prepare('SELECT * FROM live_traces WHERE turn_id=? ORDER BY rowid ASC LIMIT 100').all(q) as Array<Record<string, unknown>>;
      if (rows.length) {
        matchedBy = 'turn';
        turnRows = this.mapTraceRows(rows);
        sessionId = turnRows.find((t) => t.sessionId)?.sessionId;
        // 顺带关联同一 turn 触发的 requestId 对应的异步 PA 出站轨迹（如 pa_outbound）
        const reqIds = [...new Set(turnRows.map((t) => t.requestId).filter((r): r is string => Boolean(r)))];
        if (reqIds.length) {
          const seen = new Set(turnRows.map((t) => t.id));
          for (const rid of reqIds) {
            const linked = db.prepare('SELECT * FROM live_traces WHERE request_id=? ORDER BY rowid ASC LIMIT 50').all(rid) as Array<Record<string, unknown>>;
            for (const entry of this.mapTraceRows(linked)) {
              if (!seen.has(entry.id)) {
                seen.add(entry.id);
                turnRows.push(entry);
              }
            }
          }
        }
      }
    } else if (q.startsWith('task_')) {
      const task = this.app.store.getTask(q);
      const rows = db.prepare('SELECT * FROM live_traces WHERE task_id=? ORDER BY rowid ASC LIMIT 100').all(q) as Array<Record<string, unknown>>;
      if (task || rows.length) {
        matchedBy = 'task';
        turnRows = this.mapTraceRows(rows);
        sessionId = this.resolveTaskSessionId(q, task?.requestId ?? undefined) ?? turnRows.find((t) => t.sessionId)?.sessionId;
      }
    } else if (q.startsWith('req_')) {
      const rows = db.prepare('SELECT * FROM live_traces WHERE request_id=? ORDER BY rowid ASC LIMIT 100').all(q) as Array<Record<string, unknown>>;
      const taskSid = this.resolveTaskSessionId(undefined, q);
      if (rows.length || taskSid) {
        matchedBy = 'request';
        turnRows = this.mapTraceRows(rows);
        sessionId = taskSid ?? turnRows.find((t) => t.sessionId)?.sessionId;
      }
    } else if (/^[a-f0-9-]{6,64}$/i.test(cleanSessPrefix)) {
      const exact = db.prepare('SELECT id FROM lab_sessions WHERE id=? AND principal IS NULL').get(cleanSessPrefix) as { id?: string } | undefined;
      const byPrefix = exact ?? (db.prepare('SELECT id FROM lab_sessions WHERE id LIKE ? AND principal IS NULL ORDER BY updated_at DESC LIMIT 1').get(`${cleanSessPrefix}%`) as { id?: string } | undefined);
      if (byPrefix?.id) {
        matchedBy = 'session';
        sessionId = byPrefix.id;
      }
    }

    if (!matchedBy) return undefined;
    const session = sessionId ? this.listSessions().find((s) => s.id === sessionId) ?? null : null;
    const messages = sessionId ? this.listSessionMessages(sessionId) : [];
    const traces = matchedBy === 'turn' ? turnRows : (sessionId ? this.listSessionTraces(sessionId, 120) : turnRows);
    const tasks = matchedBy === 'task'
      ? this.listTasksSnapshot().filter((t) => t.id === q)
      : matchedBy === 'request'
        ? this.listTasksSnapshot().filter((t) => t.requestId === q)
        : (sessionId ? this.listTasksSnapshot(sessionId) : []);
    const sdpHistory = sessionId
      ? this.sdpHistory.filter((h) => !h.sessionId || h.sessionId === sessionId)
      : this.sdpHistory.slice(0, 10);
    const errorCount = traces.filter((t) => t.status === 'error' || t.status === 'timeout').length;

    return {
      query: q,
      matchedBy,
      session,
      summary: {
        messageCount: messages.length,
        traceCount: traces.length,
        taskCount: tasks.length,
        errorCount,
      },
      messages,
      traces,
      tasks,
      sdpHistory,
    };
  }

  private touchSession(sessionId: string, autoTitleCandidate?: string): void {
    const ts = this.now().toISOString();
    const candidate = typeof autoTitleCandidate === 'string'
      ? autoTitleCandidate.replace(/\s+/g, ' ').trim().slice(0, 28)
      : '';
    if (candidate.length >= 2) {
      this.app.store.db
        .prepare("UPDATE lab_sessions SET updated_at=?, title=CASE WHEN title IN (?, '新对话') THEN ? ELSE title END WHERE id=? AND principal IS NULL")
        .run(ts, DEFAULT_LIVE_SESSION_TITLE, candidate, sessionId);
    } else {
      this.app.store.db
        .prepare('UPDATE lab_sessions SET updated_at=? WHERE id=? AND principal IS NULL')
        .run(ts, sessionId);
    }
  }

  private appendSessionMessage(
    sessionId: string,
    input: {
      role: 'user' | 'assistant' | 'tool' | 'system';
      label: string;
      text: string;
      provider?: string;
      images?: VisualEvidenceItem[];
      nearbyCard?: OutboundMessage['nearbyCard'];
    },
  ): LiveTranscriptEntry {
    const id = `lmsg_${randomUUID().slice(0, 10)}`;
    const at = this.now().toISOString();
    const text = input.text.slice(0, 4000);
    this.app.store.db
      .prepare(
        `INSERT INTO live_messages(id,session_id,role,label,text,provider,images_json,nearby_json,created_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        sessionId,
        input.role,
        input.label.slice(0, 80),
        text,
        input.provider ?? null,
        input.images?.length ? JSON.stringify(input.images) : null,
        input.nearbyCard ? JSON.stringify(input.nearbyCard) : null,
        at,
      );
    this.touchSession(sessionId, input.role === 'user' ? text : undefined);
    return {
      id,
      sessionId,
      at,
      role: input.role,
      label: input.label,
      text,
      ...(input.provider ? { provider: input.provider } : {}),
      ...(input.images?.length ? { images: input.images } : {}),
      ...(input.nearbyCard ? { nearbyCard: input.nearbyCard } : {}),
    };
  }

  private listSessionMessages(sessionId: string): LiveTranscriptEntry[] {
    const rows = this.app.store.db
      .prepare(
        `SELECT id, session_id, role, label, text, provider, images_json, nearby_json, created_at
         FROM live_messages WHERE session_id=? ORDER BY rowid DESC LIMIT 120`,
      )
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.reverse().map((r) => {
      let images: VisualEvidenceItem[] | undefined;
      let nearbyCard: OutboundMessage['nearbyCard'] | undefined;
      try { if (typeof r.images_json === 'string') images = JSON.parse(r.images_json); } catch { /* ignore */ }
      try { if (typeof r.nearby_json === 'string') nearbyCard = JSON.parse(r.nearby_json); } catch { /* ignore */ }
      return {
        id: String(r.id),
        sessionId: String(r.session_id),
        at: String(r.created_at || ''),
        role: String(r.role) as LiveTranscriptEntry['role'],
        label: String(r.label || ''),
        text: String(r.text || ''),
        ...(typeof r.provider === 'string' && r.provider ? { provider: r.provider } : {}),
        ...(images?.length ? { images } : {}),
        ...(nearbyCard ? { nearbyCard } : {}),
      };
    });
  }

  private resolveTaskSessionId(taskId?: string, requestId?: string): string | undefined {
    if (requestId) {
      const mapped = this.requestToSession.get(requestId);
      if (mapped) return mapped;
    }
    if (taskId) {
      const row = this.app.store.db
        .prepare(
          `SELECT e.source FROM events e
           WHERE (e.task_id=? OR e.id IN (SELECT event_id FROM task_inbox WHERE task_id=?))
             AND e.source LIKE 'lab:%'
           ORDER BY e.id ASC LIMIT 1`,
        )
        .get(taskId, taskId) as { source?: string } | undefined;
      if (row?.source?.startsWith('lab:')) return row.source.slice(4);
    }
    if (requestId) {
      const row = this.app.store.db
        .prepare("SELECT source FROM events WHERE request_id=? AND source LIKE 'lab:%' ORDER BY id ASC LIMIT 1")
        .get(requestId) as { source?: string } | undefined;
      if (row?.source?.startsWith('lab:')) return row.source.slice(4);
    }
    return undefined;
  }

  private onPaOutbound(msg: OutboundMessage): void {
    const text = String(msg.text || '').trim();
    if (!text) return;
    const isWait = msg.type === 'approval_card' || msg.type === 'question' || Boolean(msg.waitReminder);
    const images = this.resolveTaskImages(msg.taskId, msg.requestId, msg.data?.previewImage);
    const sessionId = this.resolveTaskSessionId(msg.taskId, msg.requestId);
    const relatedTask = msg.taskId ? this.app.store.getTask(msg.taskId) : undefined;
    const rawState = relatedTask?.state;
    const effTaskState = msg.type === 'approval_card'
      ? 'waiting_approval'
      : effectiveLiveTaskState(rawState, relatedTask?.waitingFor ?? undefined);
    const isApprovalWait = effTaskState === 'waiting_approval';
    const isFailed = effTaskState === 'failed';
    const title = isApprovalWait
      ? 'PA 需要高风险写入审批'
      : isWait
        ? (relatedTask?.checkpoint as {waitReason?:string}|undefined)?.waitReason === 'call_user'
          ? 'PA 等你补充查询条件' : 'PA 需要人工确认或介入'
        : isFailed
          ? 'PA 后台任务执行失败'
          : 'PA 后台任务回复';
    const detail = text.slice(0, 1600);
    if (sessionId) {
      this.appendSessionMessage(sessionId, {
        role: 'system',
        label: title,
        text: detail,
        ...(images.length ? { images } : {}),
        ...(msg.nearbyCard ? { nearbyCard: msg.nearbyCard } : {}),
      });
    }
    this.recordTrace({
      sessionId,
      kind: 'pa_outbound',
      summary: `${title}：${detail.slice(0, 160)}`,
      status: isApprovalWait ? 'waiting_approval' : isWait ? 'waiting_user' : isFailed ? 'failed' : 'ok',
      taskId: msg.taskId,
      requestId: msg.requestId,
      payload: { title, taskState: effTaskState, detail: detail.slice(0, 600), imagesCount: images.length },
    });
    this.emitEvent({
      kind: isWait ? 'task_wait' : 'pa_message',
      taskState: effTaskState,
      ...(sessionId ? { sessionId } : {}),
      taskId: msg.taskId,
      requestId: msg.requestId,
      title,
      detail,
      ...(images.length ? { images } : {}),
      ...(msg.nearbyCard ? { nearbyCard: msg.nearbyCard } : {}),
      announce: true,
    });
    if (msg.taskId && effTaskState !== 'running') {
      this.lastHeartbeatByTask.delete(msg.taskId);
    }
    this.broadcastTasks();
    this.broadcastSessionsDirty();
  }

  private emitEvent(input: Omit<LiveEventPayload, 'id' | 'at'>): LiveEventPayload {
    const ev: LiveEventPayload = {
      id: `lev_${randomUUID().slice(0, 8)}`,
      at: this.now().toISOString(),
      ...input,
    };
    this.recentEvents.push(ev);
    if (this.recentEvents.length > 100) this.recentEvents.shift();
    const frame = `event: live\ndata: ${JSON.stringify(ev)}\n\n`;
    const dirtyFrame = `event: sessions_dirty\ndata: ${JSON.stringify({ sessionId: ev.sessionId ?? null, at: ev.at })}\n\n`;
    for (const client of this.sseClients) {
      const matches = !client.sessionId || !ev.sessionId || client.sessionId === ev.sessionId;
      try {
        client.res.write(matches ? frame : dirtyFrame);
      } catch {
        this.sseClients.delete(client);
      }
    }
    return ev;
  }

  private broadcastSessionsDirty(): void {
    const frame = `event: sessions_dirty\ndata: ${JSON.stringify({ at: this.now().toISOString() })}\n\n`;
    for (const client of this.sseClients) {
      try { client.res.write(frame); } catch { this.sseClients.delete(client); }
    }
  }

  private broadcastTasks(): void {
    for (const client of this.sseClients) {
      const tasksJson = JSON.stringify(this.listTasksSnapshot(client.sessionId));
      const busyJson = JSON.stringify(this.computeGlobalBusy(client.sessionId));
      client.lastTasksJson = tasksJson;
      client.lastBusyJson = busyJson;
      try {
        client.res.write(`event: tasks\ndata: ${tasksJson}\n\n`);
        client.res.write(`event: global_busy\ndata: ${busyJson}\n\n`);
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  private emitProgressHeartbeats(): void {
    const nowMs = this.now().getTime();
    const allTasks = this.listTasksSnapshot();
    const runningIds = new Set<string>();
    for (const t of allTasks) {
      if (t.state !== 'running') continue;
      runningIds.add(t.id);
      if (t.localOnly || /微信|com\.tencent\.mm|wechat/iu.test(t.goal)) continue;
      if (t.elapsedSec * 1000 < this.heartbeatIntervalMs) continue;
      const prev = this.lastHeartbeatByTask.get(t.id);
      if (prev && nowMs - prev.at < this.heartbeatIntervalMs) continue;
      const stage = (t.progress && t.progress !== t.state ? t.progress : '正在处理中').slice(0, 120);
      this.lastHeartbeatByTask.set(t.id, { at: nowMs, progress: stage });
      const detail = `「${t.goal}」仍在执行中（已用 ${t.elapsedSec} 秒）：${stage}`;
      this.recordTrace({
        sessionId: t.sessionId,
        kind: 'task_progress',
        summary: `阶段心跳：${detail.slice(0, 160)}`,
        status: 'running',
        taskId: t.id,
        requestId: t.requestId,
        payload: { elapsedSec: t.elapsedSec, progress: stage },
      });
      this.emitEvent({
        kind: 'task_progress',
        taskState: 'running',
        ...(t.sessionId ? { sessionId: t.sessionId } : {}),
        taskId: t.id,
        requestId: t.requestId,
        title: '后台任务阶段进展',
        detail,
        announce: true,
      });
    }
    for (const id of [...this.lastHeartbeatByTask.keys()]) {
      if (!runningIds.has(id)) this.lastHeartbeatByTask.delete(id);
    }
  }

  private broadcastTasksIfChanged(): void {
    this.emitProgressHeartbeats();
    for (const client of this.sseClients) {
      const tasksJson = JSON.stringify(this.listTasksSnapshot(client.sessionId));
      const busyJson = JSON.stringify(this.computeGlobalBusy(client.sessionId));
      try {
        if (tasksJson !== client.lastTasksJson) {
          client.lastTasksJson = tasksJson;
          client.res.write(`event: tasks\ndata: ${tasksJson}\n\n`);
        }
        if (busyJson !== client.lastBusyJson) {
          client.lastBusyJson = busyJson;
          client.res.write(`event: global_busy\ndata: ${busyJson}\n\n`);
        }
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  private computeGlobalBusy(excludeSessionId?: string): LiveGlobalBusy {
    const active = this.listTasksSnapshot().filter((t) => ACTIVE_TASK_STATES.has(t.state));
    const other = active
      .filter((t) => !excludeSessionId || t.sessionId !== excludeSessionId)
      .map((t) => ({
        id: t.id,
        title: t.goal,
        kind: t.kind,
        state: t.state,
        ...(t.sessionId ? { sessionId: t.sessionId } : {}),
      }));
    return { activeCount: active.length, activeOtherTasks: other };
  }

  private resolveTaskRawGoal(taskId: string, fallbackTitle: string): string {
    const real = this.app.store.getTask(taskId);
    const cpArgs = (real?.checkpoint as { args?: { goal?: unknown; query?: unknown } } | undefined)?.args;
    const raw = typeof cpArgs?.goal === 'string' && cpArgs.goal.trim()
      ? cpArgs.goal.trim()
      : typeof cpArgs?.query === 'string' && cpArgs.query.trim()
        ? cpArgs.query.trim()
        : fallbackTitle.trim();
    return raw.replace(FAST_READONLY_SUFFIX_RE, '').trim() || fallbackTitle.trim();
  }

  private listTasksSnapshot(sessionId?: string): LiveTaskItem[] {
    const nowMs = this.now().getTime();
    const rows = this.app.store.db
      .prepare(
        `SELECT id, title, kind, state, outcome, waiting_for, result, created_at, updated_at, request_id
         FROM tasks WHERE owner_id=? ORDER BY updated_at DESC LIMIT 40`,
      )
      .all(this.app.config.owner.id) as Array<Record<string, unknown>>;

    const out: LiveTaskItem[] = [];
    for (const row of rows) {
      const id = String(row.id);
      const requestId = typeof row.request_id === 'string' && row.request_id ? row.request_id : undefined;
      const taskSessionId = this.resolveTaskSessionId(id, requestId);
      if (sessionId && taskSessionId !== sessionId) continue;
      const createdAt = String(row.created_at || '');
      const updatedAt = String(row.updated_at || '');
      const state = String(row.state || '');
      const endMs = ['done', 'failed', 'cancelled'].includes(state) ? Date.parse(updatedAt) || nowMs : nowMs;
      const startMs = Date.parse(createdAt) || endMs;
      const elapsedSec = Math.max(0, Math.round((endMs - startMs) / 1000));
      const waitingFor = typeof row.waiting_for === 'string' && row.waiting_for.trim() ? row.waiting_for.trim() : undefined;
      const result = typeof row.result === 'string' && row.result.trim() ? row.result.trim() : undefined;
      const outcome = typeof row.outcome === 'string' && row.outcome.trim() ? row.outcome.trim() : undefined;
      let canResume = false;
      let choicePrompt = '';
      let queuePrompt = '';
      let waitPrompt = '';
      let approvalPrompt = '';
      let resumeLabel: string | undefined;
      if (state === 'waiting_user' && waitingFor === 'question') {
        const fullTask = this.app.store.getTask(id);
        const cp = fullTask?.checkpoint as Record<string, unknown> | undefined;
        canResume = true;
        if (cp?.waitReason === 'call_user') choicePrompt = String(cp.waitPrompt || '请补充查询条件。');
        else if (cp?.waitReason === 'queue_budget') queuePrompt = String(cp.waitPrompt || '已暂停排队。');
        else if (typeof cp?.waitPrompt === 'string' && cp.waitPrompt.trim()) waitPrompt = cp.waitPrompt.trim();
        else if (fullTask) waitPrompt = this.app.store.latestWaitQuestion(fullTask)?.trim() || '';
        resumeLabel = queuePrompt ? '重新排队' : (cp?.humanVerification || cp?.waitReason === 'human_verification' || cp?.waitReason === 'manual_takeover')
          ? '已完成验证，继续'
          : '继续任务';
      } else if (state === 'waiting_user' && waitingFor?.startsWith('approval:')) {
        const apr = this.app.store.getApproval(waitingFor.slice('approval:'.length));
        if (apr?.summary) approvalPrompt = `待审批：${apr.summary}`;
      }
      const timing=row.kind==='mobile_task' ? this.app.control.phoneTiming(id) : undefined;
      const phase=state==='running' && row.kind==='mobile_task' ? phoneStage(this.app.control.taskProgressLogs(id)) : '';
      const queueProgress=state==='queued' ? this.app.control.liveQueueProgress(id) : '';
      const partial = state === 'running' ? this.app.control.liveLookupProgress(id) : '';
      const images = this.resolveTaskImages(id, requestId);
      out.push({
        id,
        goal: String(row.title || ''),
        ...(requestId && state === 'done' && row.kind === 'mobile_task' && String(row.title).includes('微信')
          && wechatResultFile(this.artifactRoot, this.app.control.trace.lookup('task:'+id), this.holdFile) ? {localOnly:true} : {}),
        kind: String(row.kind || ''),
        state,
        ...(outcome ? { outcome } : {}),
        ...(waitingFor ? { waitingFor } : {}),
        ...(canResume ? { canResume, resumeLabel } : {}),
        ...(choicePrompt ? {needsChoice:true, resumeLabel:choicePrompt.includes('重新查询')?'重新查询':'补充条件'} : {}),
        ...(timing ? {timing} : {}),
        progress: queuePrompt || queueProgress || choicePrompt || waitPrompt || approvalPrompt || (partial ? '阶段结果（仍在核对） '+partial : '') || phase || (waitingFor ? `等待处理：${waitingFor}` : result ? result.slice(0, 140) : state),
        ...(result ? { result } : {}),
        ...(requestId ? { requestId } : {}),
        ...(taskSessionId ? { sessionId: taskSessionId } : {}),
        ...(images.length ? { images } : {}),
        createdAt,
        updatedAt,
        elapsedSec,
      });
      if (out.length >= 15) break;
    }
    return out;
  }

  private buildHotContext(): {
    recentSessions: Array<{ harness: string; title: string; updatedAt: string; cwd?: string }>;
    activeTasks: Array<{ id: string; title: string; kind: string; state: string; waitingFor?: string }>;
    summaryPrompt: string;
  } {
    const recentSessions = this.app.control.context.recentSessions({ limit: 5 }).map((s) => ({
      harness: s.harness,
      title: String(s.title || s.sessionId).slice(0, 80),
      updatedAt: s.lastAt ?? s.startedAt ?? '',
      cwd: s.cwd,
    }));
    const activeTasks = this.app.store.activeTasks(this.app.config.owner.id).slice(0, 5).map((t) => ({
      id: t.id,
      title: t.title,
      kind: t.kind,
      state: t.state,
      ...(t.waitingFor ? { waitingFor: t.waitingFor } : {}),
    }));
    const lines: string[] = [];
    if (recentSessions.length) {
      lines.push('用户近期在本机编码助手里的活跃主题：');
      for (const s of recentSessions) lines.push(`- [${s.harness}] ${s.title}`);
    }
    if (activeTasks.length) {
      lines.push('当前正在进行的 PA 后台任务：');
      for (const t of activeTasks) lines.push(`- (${t.id} / ${t.kind}) ${t.title} [${effectiveLiveTaskState(t.state, t.waitingFor) ?? t.state}]`);
    }
    return {
      recentSessions,
      activeTasks,
      summaryPrompt: lines.length ? lines.join('\n') : '当前无活跃后台任务。',
    };
  }

  private buildRuntimeSnapshot() {
    const cfg = this.app.config;
    const pendingApprovals = this.app.store.db
      .prepare("SELECT id, task_id, summary, expires_at FROM approvals WHERE state='pending' AND owner_id=? AND expires_at>=? ORDER BY rowid DESC LIMIT 10")
      .all(cfg.owner.id, this.now().toISOString());
    return {
      router: { name: this.app.routerName, provider: cfg.router.provider, model: cfg.router.model },
      worker: { provider: cfg.worker.provider, model: cfg.worker.model, defaultHarness: cfg.worker.defaultHarness ?? null },
      approvalAuto: cfg.approval.auto,
      mobile: {
        enabled: cfg.mobile.enabled,
        device: cfg.mobile.enabled ? cfg.mobile.device : null,
        autoTransport: cfg.mobile.enabled && automaticTransport(cfg.mobile),
        virtualDisplay: cfg.mobile.enabled ? Boolean(cfg.mobile.virtualDisplay) : false,
        adbSerial: cfg.mobile.enabled ? (cfg.mobile.adbSerial ?? null) : null,
        model: cfg.mobile.enabled ? cfg.mobile.model : null,
      },
      computer: {
        enabled: Boolean(cfg.computer.enabled),
        name: cfg.computer.name,
      },
      runners: this.app.control.runnerOrder(),
      pendingApprovals,
    };
  }

  private recordToolAudit(entry: LiveToolAudit): void {
    this.toolHistory.unshift(entry);
    if (this.toolHistory.length > 30) this.toolHistory.pop();
  }

  private recordSdpAudit(entry: LiveSdpAudit): void {
    this.sdpHistory.unshift(entry);
    if (this.sdpHistory.length > 15) this.sdpHistory.pop();
    this.recordTrace({
      sessionId: entry.sessionId,
      kind: 'transport',
      provider: entry.provider,
      summary: `${entry.provider}/${entry.model} HTTP ${entry.status}${entry.error ? ` · ${entry.error}` : ''}`,
      status: entry.ok ? 'ok' : 'error',
      durationMs: entry.durationMs,
      payload: entry,
    });
  }

  private broadcastDraft(sessionId: string | undefined, draft?: SidecarDraft): void {
    const frame = `event: draft\ndata: ${JSON.stringify(draft ?? null)}\n\n`;
    for (const client of this.sseClients) {
      if (client.sessionId && sessionId && client.sessionId !== sessionId) continue;
      try { client.res.write(frame); } catch { this.sseClients.delete(client); }
    }
  }

  private recordSidecarAudit(entry: LiveSidecarAudit): void {
    this.sidecarHistory.unshift(entry);
    if (this.sidecarHistory.length > 30) this.sidecarHistory.pop();
  }

  private async handleUtterance(text: string, enableSidecar: boolean, sessionId?: string, rawTurnId?: string) {
    const turnId = normalizeTurnId(rawTurnId);
    const sidecar = this.sidecarFor(sessionId);
    const cleaned = text.trim();
    if (!cleaned || !enableSidecar) {
      if (cleaned && !enableSidecar) {
        this.recordTrace({
          turnId,
          sessionId,
          kind: 'utterance',
          summary: `用户发言（旁路关闭）："${cleaned.slice(0, 60)}"`,
          status: 'sidecar_off',
          durationMs: 0,
          payload: { text: cleaned, enableSidecar: false },
        });
      }
      return { ok: true, turnId, decision: { action: 'none', source: 'ignored', durationMs: 0 }, draft: sidecar.getDraft() ?? null };
    }
    const pendingDispatch = this.inFlightDispatches.get(sessionId ?? '__global__');
    if (pendingDispatch) {
      await Promise.race([pendingDispatch.catch(() => undefined), new Promise((r) => setTimeout(r, 1500))]);
    }
    const active = this.listTasksSnapshot(sessionId).filter((t) => ACTIVE_TASK_STATES.has(t.state));
    const hasPendingApproval = active.some((t) => effectiveLiveTaskState(t.state, t.waitingFor) === 'waiting_approval');
    const activeSummary = active.map((t) => `${t.id}: ${this.resolveTaskRawGoal(t.id, t.goal)} [${effectiveLiveTaskState(t.state, t.waitingFor) ?? t.state}${t.waitingFor ? `/${t.waitingFor}` : ''}]`).join('；');
    const choices = active.filter(t=>t.needsChoice);
    const resumable = active.filter(t => t.state === 'waiting_user' && t.canResume && !t.needsChoice);
    const waitingTaskItem = choices.length && isLookupReply(cleaned)
      ? choices[0] : resumable.length === 1 ? resumable[0] : undefined;
    const runningOrQueued = active.filter((t) => t.state === 'running' || t.state === 'queued');
    const soleRunning = runningOrQueued.length === 1 ? runningOrQueued[0] : undefined;
    const soleRunningGoal = soleRunning ? this.resolveTaskRawGoal(soleRunning.id, soleRunning.goal) : '';
    const soleRunningTarget: SidecarDraft['target'] | undefined = soleRunning
      ? (soleRunning.kind === 'mobile_task' ? 'mobile' : soleRunning.kind === 'computer_task' ? 'computer' : 'auto')
      : undefined;
    const routerModelName = this.app.config.router.model || 'qwen3.8-flash';
    const providerName = this.app.config.router.provider === 'auto' ? 'dashscope' : this.app.config.router.provider;
    const modelProvider = this.app.ctx.models.get(providerName) ?? this.app.ctx.models.get('dashscope');

    const decision = await sidecar.classify(cleaned, {
      hasActiveTask: active.length > 0,
      hasPendingApproval,
      activeTaskSummary: activeSummary,
      ...(waitingTaskItem ? { waitingTask: { id: waitingTaskItem.id, goal: waitingTaskItem.goal, waitingFor: waitingTaskItem.waitingFor, needsChoice:waitingTaskItem.needsChoice } } : {}),
      ...(soleRunning && soleRunningGoal ? { soleRunningTask: { id: soleRunning.id, goal: soleRunningGoal, target: soleRunningTarget } } : {}),
      model: modelProvider,
      modelName: routerModelName,
    });

    if (decision.action === 'resume' && choices.length > 1 && waitingTaskItem?.needsChoice) {
      decision.action = 'none';
      decision.reason = 'ambiguous_choice';
      this.emitEvent({kind:'pa_message',sessionId,title:'请选择任务',detail:'有多项查询等待选择，请在对应任务卡补充条件。',announce:true});
    }
    const draft = sidecar.getDraft() ?? null;
    this.broadcastDraft(sessionId, draft ?? undefined);

    const actionToTool: Partial<Record<SidecarDecision['action'], string>> = {
      screenshot: 'get_phone_screen',
      dispatch: 'dispatch_task',
      revise: 'dispatch_task',
      message_draft: 'prepare_wechat_draft',
      resume: 'resume_task',
      recall: 'recall_context',
      status: 'get_task_status',
      cancel: 'cancel_task',
    };
    const toolName = actionToTool[decision.action];
    if (!toolName) {
      const isErr = typeof decision.reason === 'string' && decision.reason.startsWith('sidecar_error:');
      this.recordSidecarAudit({ at: this.now().toISOString(), text: cleaned.slice(0, 120), decision });
      this.recordTrace({
        turnId,
        sessionId,
        kind: 'sidecar',
        summary: `旁路 [${decision.source}] action=${decision.action}${decision.reason ? ` (${decision.reason})` : ''} · "${cleaned.slice(0, 60)}"`,
        status: isErr ? (decision.reason?.includes('timeout') ? 'timeout' : 'error') : (decision.action === 'draft' ? 'draft' : 'no_task'),
        durationMs: decision.durationMs,
        payload: { text: cleaned, decision, draft },
      });
      return { ok: true, turnId, decision, draft };
    }

    // 若语音模型自身在最近 3.5 秒内刚调了同一个工具，旁路自动去重避免重复执行
    const nowMs = this.now().getTime();
    const previous = this.recentModelTool.get(toolName);
    const localReply = toolName === 'get_task_status' || toolName === 'prepare_wechat_draft';
    if (previous && previous.sessionId === sessionId && nowMs - previous.at < 3500 && (!localReply || previous.query === cleaned)) {
      this.recordSidecarAudit({
        at: this.now().toISOString(),
        text: cleaned.slice(0, 120),
        decision,
        executedTool: toolName,
        dedupedByModel: true,
        ok: true,
      });
      this.recordTrace({
        turnId,
        sessionId,
        kind: 'sidecar',
        summary: `旁路 [${decision.source}] ${toolName} 已被语音模型执行去重 · "${cleaned.slice(0, 60)}"`,
        status: 'deduped',
        durationMs: decision.durationMs,
        payload: { text: cleaned, decision, executedTool: toolName, dedupedByModel: true },
      });
      return { ok: true, turnId, decision, dedupedByModel: true, draft };
    }

    // 多独立任务拆单派发（例如一句话同时要查天气 + 查高德路线，分别独立入队/并发执行，绝不揉成一条混合任务）
    if (toolName === 'dispatch_task' && Array.isArray(decision.tasks) && decision.tasks.length > 1) {
      const results: Array<Record<string, unknown>> = [];
      for (const spec of decision.tasks) {
        const subArgs = { goal: spec.goal, target: spec.target || 'auto', allowParallel: true };
        const r = await this.executeTool('dispatch_task', subArgs, `sidecar_${randomUUID().slice(0, 6)}`, JSON.stringify(subArgs), 'sidecar', sessionId, turnId);
        results.push(r);
      }
      const anyOk = results.some((r) => r.ok === true);
      this.recordSidecarAudit({
        at: this.now().toISOString(),
        text: cleaned.slice(0, 120),
        decision,
        executedTool: toolName,
        ok: anyOk,
      });
      this.recordTrace({
        turnId,
        sessionId,
        kind: 'sidecar',
        summary: `旁路 [${decision.source}] 拆单派发 ${results.length} 条独立任务 · "${cleaned.slice(0, 60)}"`,
        status: anyOk ? 'executed' : 'error',
        durationMs: decision.durationMs,
        requestId: typeof results[0]?.requestId === 'string' ? String(results[0].requestId) : undefined,
        payload: { text: cleaned, decision, executedTool: toolName, results },
      });
      return { ok: true, turnId, decision, executedTool: toolName, executedCount: results.length, toolResult: results[0], toolResults: results, draft: sidecar.getDraft() ?? null };
    }

    let args: Record<string, unknown> = {};
    if (toolName === 'dispatch_task') {
      args = {
        goal: decision.goal || cleaned,
        target: decision.target || 'auto',
        ...(decision.action === 'revise' ? { replaceActive: true, ...(decision.taskId ? { reviseTaskId: decision.taskId } : {}) } : {}),
      };
    } else if (toolName === 'prepare_wechat_draft') args = { goal: cleaned };
    else if (toolName === 'resume_task') args = { ...(decision.taskId ? { taskId: decision.taskId } : {}), text: decision.answerText || cleaned };
    else if (toolName === 'get_task_status') args = {query: cleaned};
    else if (toolName === 'recall_context') args = { query: decision.query || cleaned, limit: 5 };

    const result = await this.executeTool(toolName, args, `sidecar_${randomUUID().slice(0, 6)}`, JSON.stringify(args), 'sidecar', sessionId, turnId);
    this.recordSidecarAudit({
      at: this.now().toISOString(),
      text: cleaned.slice(0, 120),
      decision,
      executedTool: toolName,
      ok: result.ok === true,
    });
    this.recordTrace({
      turnId,
      sessionId,
      kind: 'sidecar',
      summary: `旁路 [${decision.source}] 执行 ${toolName} (${result.ok === true ? 'ok' : 'fail'}) · "${cleaned.slice(0, 60)}"`,
      status: result.ok === true ? 'executed' : 'error',
      durationMs: decision.durationMs,
      taskId: typeof result.taskId === 'string' ? result.taskId : undefined,
      requestId: typeof result.requestId === 'string' ? result.requestId : undefined,
      payload: { text: cleaned, decision, executedTool: toolName, result },
    });

    // 把旁路确定性执行结果（含截图或记忆命中）主动推入前端与语音状态同步
    if (toolName === 'get_phone_screen') {
      const images: VisualEvidenceItem[] = [];
      if (result.ok && typeof result.imageUrl === 'string') {
        const cap = result.source === 'virtual_display' ? '后台虚拟屏实时画面' : '手机当前画面';
        images.push({ runId: 'live', file: String(result.imageId || 'screen'), url: result.imageUrl, label: cap, bytes: Number(result.bytes || 0) });
      } else if (result.recentEvidence && typeof result.recentEvidence === 'object') {
        const rec = result.recentEvidence as { items?: VisualEvidenceItem[] };
        if (Array.isArray(rec.items)) images.push(...rec.items);
      }
      const detail = String(result.note || result.error || '手机状态已更新');
      if (sessionId) {
        this.appendSessionMessage(sessionId, { role: 'system', label: '旁路路由：已抓取手机状态与画面', text: detail, ...(images.length ? { images } : {}) });
      }
      this.emitEvent({
        kind: 'pa_message',
        ...(sessionId ? { sessionId } : {}),
        title: '旁路路由：已抓取手机状态与画面',
        detail,
        ...(images.length ? { images } : {}),
        announce: true,
      });
    } else if (toolName === 'recall_context' && result.ok && Array.isArray(result.hits)) {
      const hits = result.hits as Array<{ harness?: string; title?: string }>;
      const summary = hits.length
        ? `命中 ${hits.length} 条记录：${hits.slice(0, 3).map((h) => `[${h.harness}] ${h.title}`).join('；')}`
        : `未找到与「${decision.query || cleaned}」相关的历史记忆。`;
      if (sessionId) {
        this.appendSessionMessage(sessionId, { role: 'system', label: '旁路记忆检索结果', text: summary });
      }
      this.emitEvent({
        kind: 'pa_message',
        ...(sessionId ? { sessionId } : {}),
        title: '旁路记忆检索结果',
        detail: summary,
        announce: true,
      });
    } else if (toolName === 'get_task_status' && result.ok && Array.isArray(result.tasks)) {
      const tasks = result.tasks as LiveTaskItem[];
      const top = tasks[0];
      const summary = typeof result.note === 'string' ? result.note : top
        ? describeLiveTask(top)
        : '本事件当前没有后台任务。';
      if (sessionId) {
        this.appendSessionMessage(sessionId, { role: 'system', label: '旁路进度查询', text: summary, ...(top?.images?.length ? { images: top.images } : {}) });
      }
      this.emitEvent({
        kind: 'pa_message',
        ...(sessionId ? { sessionId } : {}),
        ...(top ? { taskId: top.id, taskState: effectiveLiveTaskState(top.state, top.waitingFor), localOnly: top.localOnly } : {}),
        title: '旁路进度查询',
        detail: summary,
        ...(top?.images?.length ? { images: top.images } : {}),
        announce: true,
      });
    }

    return { ok: true, turnId, decision, executedTool: toolName, toolResult: result, draft: sidecar.getDraft() ?? null };
  }

  private async negotiateGeminiWebRtc(
    creds: GeminiCreds,
    opts: { model: string; sdp: string; voice: string; instructions?: string },
  ): Promise<{ sdp: string; interactionId: string }> {
    if (!GEMINI_MODEL_SET.has(opts.model)) throw new Error(`不支持的 Gemini 实时模型：${opts.model}`);
    const createRes = await this.fetchImpl(`${creds.apiBase}/v1beta/interactions`, {
      method: 'POST',
      headers: {
        'x-goog-api-key': creds.apiKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: opts.model,
        store: false,
        ...(opts.instructions ? { system_instruction: opts.instructions } : {}),
        tools: buildGeminiToolsPayload(),
        generation_config: {
          thinking_level: 'medium',
          speech_config: [{ voice: opts.voice || 'Puck', language: 'zh-CN' }],
        },
      }),
    });
    const createText = await createRes.text();
    if (!createRes.ok) {
      throw new Error(`Gemini interactions.create 失败（HTTP ${createRes.status}）：${createText.slice(0, 220)}`);
    }
    const created = JSON.parse(createText) as { id?: string; name?: string };
    const interactionId = String(created.id || created.name?.split('/').pop() || '').trim();
    if (!interactionId) throw new Error('Gemini interactions.create 未返回 interactionId');

    const rtcRes = await this.fetchImpl(
      `${creds.apiBase}/v1beta/interactions/${encodeURIComponent(interactionId)}:webrtc`,
      {
        method: 'POST',
        headers: {
          'x-goog-api-key': creds.apiKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ offer_sdp: opts.sdp }),
      },
    );
    const rtcText = await rtcRes.text();
    if (!rtcRes.ok) {
      throw new Error(`Gemini WebRTC SDP 交换失败（HTTP ${rtcRes.status}）：${rtcText.slice(0, 220)}`);
    }
    let answerSdp = rtcText;
    if (rtcText.trim().startsWith('{')) {
      const parsed = JSON.parse(rtcText) as { answer_sdp?: string; answerSdp?: string; sdp?: string };
      answerSdp = String(parsed.answer_sdp || parsed.answerSdp || parsed.sdp || '').trim();
    }
    if (!answerSdp.startsWith('v=0')) {
      throw new Error('Gemini WebRTC 未返回有效的 answer_sdp');
    }
    return { sdp: answerSdp, interactionId };
  }

  async executeTool(
    name: string,
    args: Record<string, unknown>,
    callId?: string,
    rawArguments?: string,
    origin: 'model' | 'sidecar' | 'manual' = 'model',
    sessionId?: string,
    rawTurnId?: string,
  ): Promise<Record<string, unknown>> {
    const started = Date.now();
    const turnId = normalizeTurnId(rawTurnId);
    const ownerId = this.app.config.owner.id;
    const validSid = this.validSessionId(sessionId);
    const query = String(args.goal || args.query || args.text || '').trim();
    const explicitApp = typeof args.appName === 'string' ? args.appName.trim() : undefined;
    if (name === 'dispatch_task' || name === 'recall_context' || name === 'resume_task') {
      if (isTaskStatusQuery(query)) {
        name = 'get_task_status';
        args = { query, appName: explicitApp };
      } else if (name === 'dispatch_task' && validSid && isLookupReply(query)) {
        const waiting = this.listTasksSnapshot(validSid).filter(t => t.needsChoice);
        if (waiting.length === 1) {
          name = 'resume_task';
          args = {taskId:waiting[0].id, text:query};
        } else if (waiting.length > 1) {
          return {ok:false, error:'有多项查询等待选择，请在对应任务卡补充条件。'};
        }
      } else if (name === 'dispatch_task' && (isResumeConfirmation(query) || isApprovalConfirmation(query)) && !explicitApp && !ACTION_INTENT_RE.test(query)) {
        const resumable = validSid
          ? this.listTasksSnapshot(validSid).filter(t => t.state === 'waiting_user' && t.canResume && !t.needsChoice)
          : [];
        name = 'resume_task';
        args = resumable.length === 1 ? { taskId: resumable[0].id, text: query } : { text: query };
      }
    }
    // A refused resume must not suppress the user's subsequent genuine confirmation.
    if (origin === 'model' && name !== 'resume_task') this.recentModelTool.set(name, { at: this.now().getTime(), sessionId: validSid, query });
    const finalize = (result: Record<string, unknown>) => {
      if (origin === 'model' && name === 'resume_task' && result.ok === true) {
        this.recentModelTool.set(name, {at:this.now().getTime(),sessionId:validSid,query});
      }
      const durationMs = Date.now() - started;
      this.recordToolAudit({
        at: this.now().toISOString(),
        callId,
        name,
        ...(rawArguments !== undefined ? { rawArguments: rawArguments.slice(0, 500) } : {}),
        args,
        durationMs,
        ok: result.ok === true,
        ...(typeof result.error === 'string' ? { error: result.error } : {}),
        resultPreview: JSON.stringify(result).slice(0, 320),
      });
      this.recordTrace({
        turnId,
        sessionId: validSid,
        kind: 'tool',
        summary: `工具 ${name} (${origin}) -> ${result.ok === true ? (result.fastPath ? `fast:${String(result.appName || 'mobile')}` : 'ok') : (result.deduped ? 'deduped' : String(result.error || 'fail'))}`,
        status: result.ok === true ? 'ok' : (result.deduped ? 'deduped' : 'error'),
        durationMs,
        taskId: typeof result.taskId === 'string' ? result.taskId : undefined,
        requestId: typeof result.requestId === 'string' ? result.requestId : undefined,
        payload: { name, origin, callId, args, result },
      });
      return { ...result, turnId };
    };

    if (name === 'prepare_wechat_draft') {
      // 手机写入白名单不含微信联系人发信。不要落任务、替换运行中任务或自动确认。
      if (looksLikePrivateIdentity(query)) return finalize({ ok: false, error: privateInputNotice });
      const body = query.match(/(?:然后说|就说|内容(?:是|为)|(?:消息|微信|信息)(?:给[^，,。；;：:]{1,32})?[，,。；;]?\s*说|[：:])[\s：:，,]*(.+)$/u)?.[1]?.trim();
      const error = '当前工作台不能代发微信联系人消息，PA 未发送，也没有排队。';
      const note = error + (body ? '\n请核对收件人和内容，复制下方草稿到微信手动发送。\n' + body : '请在微信中核对收件人和内容后手动发送。');
      const title = '微信消息未发送';
      if (validSid) {
        this.sidecarFor(validSid).reset();
        this.broadcastDraft(validSid, undefined);
        this.appendSessionMessage(validSid, { role: 'system', label: title, text: note });
      }
      this.emitEvent({ kind: 'pa_message', sessionId: validSid, title, detail: note, announce: origin === 'sidecar' });
      return finalize({ ok: false, draftOnly: true, submitted: false, error, note, ...(body ? { draft: body } : {}) });
    }

    if (name === 'recall_context') {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!query) return finalize({ ok: false, error: '缺少检索关键词 query' });
      const limit = typeof args.limit === 'number' && Number.isInteger(args.limit) ? Math.min(10, Math.max(1, args.limit)) : 5;
      const hits = this.app.control.context.recall(query, { limit });
      return finalize({
        ok: true,
        query,
        count: hits.length,
        hits: hits.map((h) => ({
          harness: h.harness,
          sessionId: h.sessionId,
          title: h.title ?? h.sessionId,
          snippet: String(h.text || '').slice(0, 220),
          at: h.ts ?? '',
        })),
      });
    }

    if (name === 'dispatch_task') {
      let goal = typeof args.goal === 'string' ? args.goal.trim() : '';
      if (/^(?:那|然后|你|你可以|可以)?帮我[，,。！!\s]*$/u.test(goal) || /^[嗯哦啊呃唉哈呵好的行行吧对是的嗯嗯哦哦啊哈哈\s，。！？,.!?~～]+$/u.test(goal)) {
        return finalize({ok:false, error:'还没听到具体要求，请继续说。'});
      }
      if (!goal) return finalize({ ok: false, error: '缺少任务目标 goal' });
      if (looksLikePrivateIdentity(goal)) return finalize({ ok: false, error: privateInputNotice });
      if (isScreenshotOnlyGoal(goal)) {
        return this.executeTool('get_phone_screen', {}, callId, rawArguments, origin, validSid, turnId);
      }
      const target = typeof args.target === 'string' && ['auto', 'mobile', 'computer', 'harness'].includes(args.target)
        ? args.target
        : 'auto';
      let replaceActive = args.replaceActive === true;
      const allowParallel = args.allowParallel === true;
      let reviseTaskId = typeof args.reviseTaskId === 'string' ? args.reviseTaskId.trim() : '';

      // 等待同会话上一笔刚发起的异步 ingest 完成入库（最多 1500ms），杜绝连续 revise -> revise 竞态留双单
      const dedupeKey = validSid ?? '__global__';
      const pendingDispatch = this.inFlightDispatches.get(dedupeKey);
      if (pendingDispatch) {
        await Promise.race([pendingDispatch.catch(() => undefined), new Promise((r) => setTimeout(r, 1500))]);
      }

      // 防同会话短时间重复派单：
      // - 模型侧连续 8s 重复调 dispatch_task 默认拦截（除非传 replaceActive 或 allowParallel）
      // - 旁路侧仅拦截高度相似的重复目标，允许用户中途快速插入或拆单派发独立新任务（如美团+天气+高德）
      const active = this.listTasksSnapshot(validSid).filter((t) => ACTIVE_TASK_STATES.has(t.state));
      const runningOrQueued = active.filter((t) => t.state === 'running' || t.state === 'queued');
      const soleActiveBase = runningOrQueued.length === 1
        ? this.resolveTaskRawGoal(runningOrQueued[0].id, runningOrQueued[0].goal)
        : '';
      if (!replaceActive && runningOrQueued.length === 1 && looksLikeTaskRefinement(goal, soleActiveBase)) {
        replaceActive = true;
        reviseTaskId = runningOrQueued[0].id;
        if (soleActiveBase && !goal.includes(soleActiveBase.slice(0, Math.min(8, soleActiveBase.length)))) {
          goal = `${soleActiveBase}；补充要求：${goal}`;
        }
      }
      const nowMs = this.now().getTime();
      const lastDispatched = this.lastDispatchedBySession.get(dedupeKey);
      const shouldDedupe = !replaceActive
        && lastDispatched
        && nowMs - lastDispatched.at < DUPLICATE_DISPATCH_WINDOW_MS
        && (origin === 'model' && !allowParallel ? true : isNearDuplicateGoal(goal, lastDispatched.goal));
      if (shouldDedupe) {
        return finalize({
          ok: false,
          deduped: true,
          error: `距离上一条派单（${lastDispatched.goal}）不足 ${Math.round(DUPLICATE_DISPATCH_WINDOW_MS / 1000)} 秒，已阻止重复派发。若用户确实要改条件重查，请先调用 cancel_task 或传 replaceActive=true。`,
          activeTasks: active.map((t) => ({ id: t.id, title: t.goal, state: t.state })),
        });
      }

      let replacedTaskId: string | undefined;
      if (replaceActive && active.length > 0) {
        // 优先替换明确指定或正在运行/排队的任务，绝不误取消并存的 waiting_approval 审批单或 waiting_user 任务
        const targetTask = (reviseTaskId ? active.find((t) => t.id === reviseTaskId) : undefined)
          ?? runningOrQueued[0]
          ?? active.find((t) => effectiveLiveTaskState(t.state, t.waitingFor) !== 'waiting_approval');
        if (targetTask) {
          replacedTaskId = targetTask.id;
          await this.app.control.command(ownerId, { type: 'cancel', taskId: targetTask.id, cmdId: randomUUID() });
        }
      }

      const requestId = newRequestId();
      this.lastDispatchedBySession.set(dedupeKey, { at: nowMs, goal, requestId });
      // 任何通道派单成功后立刻截断该事件的旁路口语滑窗，杜绝旧任务粘连进下一条新任务
      this.sidecarFor(validSid).markDispatched();
      this.broadcastDraft(validSid, undefined);
      const source = validSid ? `lab:${validSid}` : 'live';
      if (validSid) {
        this.requestToSession.set(requestId, validSid);
        this.touchSession(validSid, goal);
      }
      // 方案 A：明确只读单 App 手机查询、已授权微信两阶段发信或纯公开网页查询（天气等）直接透传结构化参数，跳过慢 Router（保留完整两阶段核对、审批与私密护栏）
      const wechatSend = this.app.config.mobile.enabled && validSid && isWeChatSendRequest(goal, explicitApp);
      const fastApp = !wechatSend && this.app.config.mobile.enabled && validSid
        ? resolveFastMobileApp(goal, target, explicitApp)
        : undefined;
      const fastLookup = !wechatSend && !fastApp && validSid ? resolveFastPublicLookup(goal, target) : undefined;
      const cleanWechatGoal = stripAppTitlePrefix(goal, '微信发信');
      const cleanFastGoal = fastApp ? stripAppTitlePrefix(goal, fastApp.name) : goal;
      const fastPayload = wechatSend
        ? {
            liveFastPath: {
              decision: {
                action: 'new_task',
                kind: 'mobile_task',
                title: `微信发信：${cleanWechatGoal.replace(/\s+/g, ' ').slice(0, 24)}`,
                args: {
                  goal: cleanWechatGoal,
                  scenario: 'generic_mobile',
                  appName: '微信',
                  expectedPackage: 'com.tencent.mm',
                  writeAction: 'send_wechat_message',
                },
                ack: '正在微信中核对唯一联系人，确认无重名后直接发送文字消息。',
              },
            },
          }
        : fastApp
        ? {
            liveFastPath: {
              decision: {
                action: 'new_task',
                kind: 'mobile_task',
                title: `${fastApp.name}：${cleanFastGoal.replace(/\s+/g, ' ').slice(0, 26)}`,
                args: {
                  goal: `${cleanFastGoal}（只读查询，不预订、不下单、不付款）`,
                  scenario: 'generic_mobile',
                  appName: fastApp.name,
                  expectedPackage: fastApp.pkg,
                  visionMode: 'on_demand',
                },
                ack: `正在用手机${fastApp.name}直通查询（已跳过慢路由）。`,
              },
            },
          }
        : fastLookup
          ? {
              liveFastPath: {
                decision: {
                  action: 'new_task',
                  kind: 'public_lookup',
                  title: fastLookup.title,
                  args: { query: fastLookup.query },
                  ack: `正在并行检索公开信息：${fastLookup.title}（不占用手机队列）。`,
                },
              },
            }
          : undefined;
      // 真实非阻塞派发：使用 lab:<sessionId> 复用 ControlService 的按事件会话隔离能力
      const ingestPromise = this.app.control.ingest({
        source,
        externalId: randomUUID(),
        ownerId,
        kind: 'dm',
        senderId: ownerId,
        text: goal,
        requestId,
        payload: { ...(wechatSend ? {} : { liveLookup:true }), ...fastPayload },
      }).then(() => {
        this.broadcastTasks();
        this.broadcastSessionsDirty();
      }).catch((err) => {
        this.emitEvent({
          kind: 'health_alert',
          ...(validSid ? { sessionId: validSid } : {}),
          requestId,
          title: '真实 PA 任务派发异常',
          detail: err instanceof Error ? err.message : String(err),
          announce: true,
        });
        this.broadcastTasks();
      }).finally(() => {
        if (this.inFlightDispatches.get(dedupeKey) === ingestPromise) {
          this.inFlightDispatches.delete(dedupeKey);
        }
      });
      this.inFlightDispatches.set(dedupeKey, ingestPromise);
      const channelDesc = wechatSend
        ? 'mobile两阶段发信:微信'
        : fastApp
          ? `mobile直通:${fastApp.name}`
          : fastLookup
            ? 'public_lookup并发直通'
            : target;
      const detail = `${replacedTaskId ? `已修正原任务（取消 ${replacedTaskId} 并按补充条件重派）· ` : ''}目标：${goal}（建议通道：${channelDesc}，请求：${requestId}）`;
      if (validSid) {
        this.appendSessionMessage(validSid, { role: 'system', label: replacedTaskId ? '已修正原任务并重新派发' : '已异步派发真实 PA 任务', text: detail });
      }
      this.emitEvent({
        kind: 'task_started',
        ...(validSid ? { sessionId: validSid } : {}),
        requestId,
        title: replacedTaskId ? '已修正原任务并重新派发' : '已异步派发真实 PA 任务',
        detail,
        announce: false,
      });
      this.broadcastTasks();
      this.broadcastSessionsDirty();
      return finalize({
        ok: true,
        requestId,
        ...(validSid ? { sessionId: validSid } : {}),
        ...(replacedTaskId ? { revised: true, replacedTaskId } : {}),
        target: wechatSend || fastApp ? 'mobile' : fastLookup ? 'public_lookup' : target,
        fastPath: Boolean(wechatSend || fastApp || fastLookup),
        ...(wechatSend ? { appName: '微信', writeAction: 'send_wechat_message' } : fastApp ? { appName: fastApp.name } : {}),
        ...(fastLookup ? { fastKind: 'public_lookup' } : (wechatSend || fastApp) ? { fastKind: 'mobile_task' } : {}),
        status: replacedTaskId ? 'revised' : 'dispatched',
        note: replacedTaskId
          ? '已取消旧任务并按补充后的完整条件重新提交后台执行（不会重复排两个任务）。请简短告诉用户已修正原任务继续查询。'
          : wechatSend
            ? '已提交给 Personal Agent 后台执行微信两阶段发信：先在微信核对唯一联系人，确认无重名后直接发送文字消息（重名或群聊会暂停请你确认）。请简短告诉用户正在核对联系人准备发送，未收到后台发送成功回执前不要声称已发出。'
            : '已提交给 Personal Agent 真实后台执行（审批与私密护栏保持开启）。请简短告诉用户已开始后台处理，并继续对话；结果或需人工确认时系统会主动推送。',
      });
    }

    if (name === 'get_task_status') {
      const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
      if (taskId) {
        const real = this.app.store.getTask(taskId);
        if (real && real.ownerId === ownerId && (!validSid || this.resolveTaskSessionId(real.id, real.requestId ?? undefined) === validSid)) {
          return finalize({
            ok: true,
            task: {
              id: real.id,
              title: real.title,
              kind: real.kind,
              state: real.state,
              effectiveState: effectiveLiveTaskState(real.state, real.waitingFor ?? undefined),
              progress: this.listTasksSnapshot(validSid).find(t => t.id === real.id)?.progress,
              outcome: real.outcome ?? undefined,
              waitingFor: real.waitingFor ?? undefined,
              result: real.result ?? undefined,
              createdAt: real.createdAt,
              updatedAt: real.updatedAt,
            },
          });
        }
        return finalize({ ok: false, error: `未找到任务 ${taskId}` });
      }
      if (query && !validSid) return finalize({ ok: false, error: '请在对应会话中查询任务。' });
      // 旧版本可能把“进度如何”派成了一个新任务。按原始请求识别它，避免标题截断、改写或
      // 活跃状态使误派单抢占匹配。上方按具体 taskId 查询仍可用于追溯这些任务。
      const candidates = this.listTasksSnapshot(validSid).flatMap(t => {
        const original = t.requestId ? this.app.store.getEventByRequestId(t.requestId)?.text : undefined;
        const cp = this.app.store.getTask(t.id)?.checkpoint as { args?: { goal?: string } } | undefined;
        const request = original || cp?.args?.goal || t.goal;
        if (isTaskStatusQuery(request)) return [];
        return [{ t, request, goal: [t.goal, request, cp?.args?.goal].join(' ').replace(/\s+/gu, '') }];
      });
      if (query && validSid) {
        const mentions = [...query.matchAll(/美团|淘宝|高德|京东|携程|点评|微信|task_[a-z0-9]+/giu)];
        const mentioned = mentions.at(-1)?.[0] || explicitApp;
        const word = query.replace(/\s+/gu, '').slice(-240);
        const failure = /失败|fail|超时/iu.test(word) && !/还在跑|还在查|还在执行/u.test(word);
        const sendStatus = isSendStatusQuery(query);
        const scored = candidates.flatMap(({ t, request, goal }) => {
          if (mentioned && t.id !== mentioned && !goal.includes(mentioned)) return [];
          const wechatSend = isWeChatSendRequest(request, t.goal);
          if (sendStatus && !wechatSend) return [];
          const shared = [...word].some((_, i) => i + 4 <= word.length && goal.includes(word.slice(i, i + 4)));
          const stateMatch = failure ? t.state === 'failed' : ACTIVE_TASK_STATES.has(t.state);
          return [{ t, wechatSend, score: (shared ? 2 : 0) + Number(stateMatch) * (failure ? 3 : 1) }];
        }).sort((a, b) => b.score - a.score);
        const top = scored[0]?.t;
        let note = top ? describeLiveTask(top)
          : '当前会话没有找到对应任务。';
        if (sendStatus && (!top || top.state !== 'done')) {
          note = (top ? describeLiveTask(top) + ' ' : '') + '当前还没有发送完成回执，无法确认已发出。';
        }
        return finalize({ ok: true, statusOnly: true, note, taskId: top?.id, tasks: top ? [top] : [] });
      }
      return finalize({ ok: true, tasks: candidates.map(c => c.t), globalBusy: this.computeGlobalBusy(validSid) });
    }

    if (name === 'cancel_task') {
      let requestedId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
      if (!requestedId) {
        const pickCancelTarget = (list: Array<{ id: string; state: string; waitingFor?: string | null }>) =>
          list.find((t) => t.state === 'running' || t.state === 'queued')
          ?? list.find((t) => effectiveLiveTaskState(t.state, t.waitingFor ?? undefined) === 'waiting_user')
          ?? list[0];
        const scopedActive = validSid
          ? pickCancelTarget(this.listTasksSnapshot(validSid).filter((t) => ACTIVE_TASK_STATES.has(t.state)))
          : undefined;
        const latestActive = validSid ? scopedActive : pickCancelTarget(this.app.store.activeTasks(ownerId));
        if (latestActive) requestedId = latestActive.id;
      }
      if (!requestedId) return finalize({ ok: false, error: '当前没有运行中的真实后台任务' });
      const task = this.app.store.getTask(requestedId);
      if (!task || task.ownerId !== ownerId || (validSid && this.resolveTaskSessionId(task.id,task.requestId ?? undefined) !== validSid)) {
        return finalize({ok:false,error:'当前会话没有这个任务。'});
      }
      const res = await this.app.control.command(ownerId, { type: 'cancel', taskId: requestedId, cmdId: randomUUID() });
      if (res.outcome === 'error') return finalize({ok:false,error:res.error});
      const detail = 'text' in res && typeof res.text === 'string' && res.text ? res.text
        : 'error' in res && typeof res.error === 'string' ? res.error
        : '已发送取消指令';
      const taskSid = validSid ?? this.resolveTaskSessionId(requestedId);
      this.emitEvent({
        kind: 'task_cancelled',
        ...(taskSid ? { sessionId: taskSid } : {}),
        taskId: requestedId,
        taskState: this.app.store.getTask(requestedId)?.state,
        title: `已请求取消任务（${requestedId}）`,
        detail,
        announce: false,
      });
      this.broadcastTasks();
      this.broadcastSessionsDirty();
      return finalize({ ok: true, taskId: requestedId, commandResult: res });
    }

    if (name === 'resume_task') {
      let requestedId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
      let targetTask = requestedId ? this.app.store.getTask(requestedId) : undefined;
      if (requestedId && (!targetTask || targetTask.ownerId !== ownerId ||
          (validSid && this.resolveTaskSessionId(requestedId, targetTask.requestId ?? undefined) !== validSid))) {
        return finalize({ok:false,error:'当前会话没有这个任务。'});
      }
      if (!targetTask) {
        const waiting = this.app.store.activeTasks(ownerId).filter(t => t.state === 'waiting_user' && t.waitingFor === 'question'
          && (!validSid || this.resolveTaskSessionId(t.id,t.requestId ?? undefined) === validSid));
        if (waiting.length > 1) return finalize({ok:false,error:'有多项任务等待处理，请在对应任务卡选择。'});
        const fallback = waiting[0];
        if (fallback) {
          targetTask = fallback;
          requestedId = fallback.id;
        }
      }
      if (!targetTask) {
        // 检查是否只有审批中任务，给明确安全提示
        const waitingApproval = (validSid ? this.listTasksSnapshot(validSid) : this.listTasksSnapshot())
          .find((t) => t.state === 'waiting_user' && typeof t.waitingFor === 'string' && t.waitingFor.startsWith('approval:'));
        if (waitingApproval) {
          return finalize({ ok: false, taskId: waitingApproval.id, error: '该任务正在等待高风险写入审批，请在界面核对截图后手动确认，不能通过口头“好了”自动放行。' });
        }
        return finalize({ ok: false, error: '当前没有处于等待用户处理状态的后台任务' });
      }
      if (targetTask.state !== 'waiting_user') {
        return finalize({ ok: false, taskId: targetTask.id, error: `任务「${targetTask.title}」当前状态为 ${targetTask.state}，无需恢复。` });
      }
      if (targetTask.waitingFor?.startsWith('approval:')) {
        return finalize({ ok: false, taskId: targetTask.id, error: '该任务正在等待高风险写入审批，请在界面核对截图后手动确认，不能通过口头“好了”自动放行。' });
      }
      if (targetTask.waitingFor === 'screen_unlock') {
        return finalize({ ok: false, taskId: targetTask.id, error: '该任务正在等待手机亮屏解锁，系统检测到解锁后会自动继续。' });
      }
      const cp = targetTask.checkpoint as Record<string, unknown> | undefined;
      const isHumanWait = Boolean(cp?.humanVerification || cp?.waitReason === 'human_verification' || cp?.waitReason === 'manual_takeover');
      const rawText = typeof args.text === 'string' ? args.text.trim() : '';
      if (!rawText) return finalize({ok:false,error:'没有收到明确的用户回复，任务仍在等待。'});
      if (isHumanWait) {
        const actual = rawText.replace(/[\s。！!，,]/gu,'');
        const confirmed = !/没(?!错|问题)|未|不|吗|[?？]/u.test(actual)
          && /(?:好了|已完成|完成了|已验证|验证完了|解完了|验证码过了|滑块过了|搞定了|ok了|正确的|正确|对的|是的|没错|确认|确认了|没问题|可以发了|继续发|继续发送|发吧)$/iu.test(actual);
        if (!confirmed || (origin === 'model' && callId)) {
          return finalize({ok:false,error:'请本人处理后通过语音旁路或任务卡确认完成，任务仍在等待。'});
        }
      }
      const answerText = isHumanWait ? '好了' : rawText;
      const cmdRes = await this.app.control.command(ownerId, {
        type: 'answer',
        taskId: targetTask.id,
        text: answerText,
        cmdId: randomUUID(),
      });
      if (cmdRes.outcome === 'error') {
        return finalize({ ok: false, taskId: targetTask.id, error: cmdRes.error || '恢复原任务失败' });
      }
      this.sidecarFor(validSid).markDispatched();
      this.broadcastDraft(validSid, undefined);
      const taskSid = validSid ?? this.resolveTaskSessionId(targetTask.id, targetTask.requestId ?? undefined);
      if (cp?.waitReason === 'call_user') {
        const taskState = this.app.store.getTask(requestedId)?.state;
        const note = taskState === 'done' ? '已按要求保留当前结果并结束查询。'
          : taskState === 'cancelled' ? '已取消本次查询。'
          : taskState === 'running' ? '已将补充条件交给原任务继续查询。'
          : taskState === 'queued' ? '已补充条件，原任务正在排队。' : '当前状态为 ' + taskState + '，请查看任务卡。';
        this.emitEvent({kind:'pa_message',sessionId:taskSid,taskId:requestedId,taskState,
          title:'已处理补充条件',detail:note,announce:false});
        return finalize({ok:true, taskId:requestedId, taskState, lookupReply:true,note});
      }
      if (cp?.waitReason === 'queue_budget') {
        this.emitEvent({kind:'pa_message',sessionId:taskSid,taskId:requestedId,
          taskState:this.app.store.getTask(requestedId)?.state,title:'重新排队',detail:'原查询已重新排队。',announce:false});
        return finalize({ok:true,taskId:requestedId,note:'原查询已重新排队。'});
      }
      const detail = `已确认人工验证完成，原任务「${targetTask.title}」（${targetTask.id}）已重新进入执行队列继续处理。`;
      if (taskSid) {
        this.appendSessionMessage(taskSid, { role: 'system', label: '已恢复原任务继续执行', text: detail });
      }
      this.emitEvent({
        kind: 'pa_message',
        ...(taskSid ? { sessionId: taskSid } : {}),
        taskId: targetTask.id,
        taskState: this.app.store.getTask(targetTask.id)?.state,
        requestId: targetTask.requestId ?? undefined,
        title: `已恢复原任务继续执行（${targetTask.id}）`,
        detail,
        announce: origin !== 'model',
      });
      this.broadcastTasks();
      this.broadcastSessionsDirty();
      return finalize({
        ok: true,
        taskId: targetTask.id,
        title: targetTask.title,
        commandResult: cmdRes,
        note: `已恢复等待中的原任务「${targetTask.title}」（${targetTask.id}）继续执行，不要新建重复任务。`,
      });
    }

    if (name === 'get_phone_screen') {
      try {
        const protectedScreen = () => existsSync(this.holdFile) || this.app.store.activeTasks(ownerId).some(t => {
          if (t.state !== 'running' || t.kind !== 'mobile_task') return false;
          const checkpoint = t.checkpoint as {args?:{expectedPackage?:string;appName?:string;goal?:string}} | undefined;
          const args = checkpoint?.args;
          return /微信|com\.tencent\.mm|wechat/iu.test([t.title,args?.appName,args?.expectedPackage,args?.goal].join(' '))
            || Boolean(validSid && this.resolveTaskSessionId(t.id,t.requestId ?? undefined) !== validSid);
        });
        const unavailable = () => finalize({ok:false,error:'正在处理受保护或其他会话的任务，无法共享手机画面。请看任务状态。'});
        if (protectedScreen()) return unavailable();
        const inspected = await this.inspectScreenFn();
        if (protectedScreen()) return unavailable();
        if (inspected.screenState === 'screen_off' || !inspected.png) {
          const recent = latestValidRunEvidence(this.artifactRoot, {
            maxItems: 2,
            urlPrefix: '/api/live/evidence',
            holdFile: this.holdFile,
          });
          return finalize({
            ok: true,
            screenState: inspected.screenState,
            source: 'none',
            ...(recent ? { recentEvidence: recent } : {}),
            note: recent
              ? '手机物理主屏目前处于熄屏状态，且当前没有运行中的后台虚拟屏任务（不返回黑屏图）。已顺带贴出最近一次任务留存的有效截图供参考；如需执行新手机任务直接派发即可，后台虚拟屏可在锁屏下运行。'
              : '手机物理主屏目前处于熄屏状态，且当前没有运行中的后台虚拟屏任务（不返回黑屏图）。如需查美团或操作手机，直接告诉我任务目标即可，后台虚拟屏可在锁屏状态下运行。',
          });
        }
        const png = inspected.png;
        const id = `scr_${randomUUID().slice(0, 10)}`;
        const capturedAt = this.now().toISOString();
        this.screenCache.set(id, { png, at: capturedAt });
        if (this.screenCache.size > 10) {
          const oldest = this.screenCache.keys().next().value;
          if (oldest) this.screenCache.delete(oldest);
        }
        const sourceLabel = inspected.source === 'virtual_display'
          ? '后台虚拟屏（全彩实时画面）'
          : inspected.screenState === 'locked'
            ? '物理主屏（锁屏界面）'
            : '物理主屏（亮屏）';
        return finalize({
          ok: true,
          screenState: inspected.screenState,
          source: inspected.source,
          imageId: id,
          imageUrl: `/api/live/screen/${id}`,
          bytes: png.length,
          capturedAt,
          note: `已抓取${sourceLabel}并直接展示在用户网页对话流中；你看不到图内具体内容，请提醒用户直接查看页面上的截图。`,
        });
      } catch (err) {
        return finalize({
          ok: false,
          error: err instanceof Error ? err.message : '手机画面读取失败（可能正在执行任务、处于私密页面或 ADB 未连接）',
        });
      }
    }

    return finalize({ ok: false, error: `未知工具：${name}` });
  }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const asset = this.assets[url.pathname];
    if (asset && req.method === 'GET') {
      const embed = url.pathname === '/lab/live' && url.searchParams.get('embed') === '1';
      res.writeHead(200, {
        'content-type': asset.type,
        'cache-control': 'no-store',
        ...(url.pathname === '/lab/live'
          ? (embed
              ? { 'x-frame-options': 'SAMEORIGIN', 'content-security-policy': "frame-ancestors 'self'" }
              : { 'x-frame-options': 'DENY' })
          : {}),
      });
      res.end(asset.body);
      return true;
    }

    if (!url.pathname.startsWith('/api/live/')) return false;

    if (url.pathname === '/api/live/mobile-link' && req.method === 'GET') {
      const mobile = this.app.config.mobile;
      const transport = mobile.enabled ? await inspectTransport(mobile) : 'disabled';
      json(res, 200, { transport });
      return true;
    }

    if (url.pathname === '/api/live/sessions' && req.method === 'GET') {
      const active = this.ensureSession(url.searchParams.get('sessionId') ?? undefined);
      const list = this.listSessions();
      const sessions = list.some((s) => s.id === active.id) ? list : [active, ...list];
      json(res, 200, { sessions, activeSessionId: active.id });
      return true;
    }

    if (url.pathname === '/api/live/sessions' && req.method === 'POST') {
      let body: Record<string, unknown> = {};
      try { body = JSON.parse((await readRawBody(req)) || '{}'); }
      catch { json(res, 400, { error: '无效的 JSON 请求体' }); return true; }
      const session = this.createSession(typeof body.title === 'string' ? body.title : undefined);
      this.broadcastSessionsDirty();
      json(res, 201, { session, sessions: this.listSessions() });
      return true;
    }

    const privateResult = url.pathname.match(/^\/api\/live\/tasks\/(task_[a-z0-9_-]+)\/private-result$/);
    if (privateResult && req.method === 'GET') {
      const sid = this.validSessionId(url.searchParams.get('sessionId'));
      const task = this.app.store.getTask(privateResult[1]);
      const site = req.headers['sec-fetch-site'];
      const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress || '');
      if (!local || (site && site !== 'same-origin') ||
          (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host)) {
        json(res, 403, {error:'仅允许从本机工作台查看'});
        return true;
      }
      if (sid && task?.ownerId === this.app.config.owner.id && task.kind === 'mobile_task' &&
          task.state === 'done' && task.requestId && this.resolveTaskSessionId(task.id,task.requestId) === sid) {
        const file = wechatResultFile(this.artifactRoot,this.app.control.trace.lookup('task:'+task.id),this.holdFile);
        const text = file && readWechatResult(file);
        if (text) {
          json(res,200,{text});
          return true;
        }
      }
      json(res,404,{error:'此任务没有可查看的本机结果。'});
      return true;
    }

    const traceLookupMatch = url.pathname.match(/^\/api\/live\/trace\/([^/]+)$/);
    if (traceLookupMatch && req.method === 'GET') {
      const q = decodeURIComponent(traceLookupMatch[1]);
      const found = this.lookupTrace(q);
      if (!found) {
        json(res, 404, { error: `未找到追踪记录：${q}` });
        return true;
      }
      json(res, 200, found);
      return true;
    }

    const sessionMatch = url.pathname.match(/^\/api\/live\/sessions\/([a-f0-9-]{8,64})(?:\/(rename|messages|trace))?$/i);
    if (sessionMatch) {
      const sid = this.validSessionId(sessionMatch[1]);
      const sub = sessionMatch[2];
      if (!sid) {
        json(res, 404, { error: '事件会话不存在' });
        return true;
      }
      if (!sub && req.method === 'GET') {
        const session = this.listSessions().find((s) => s.id === sid)!;
        json(res, 200, {
          session,
          messages: this.listSessionMessages(sid),
          traces: this.listSessionTraces(sid, 60),
          tasks: this.listTasksSnapshot(sid),
          draft: this.sidecarFor(sid).getDraft() ?? null,
          globalBusy: this.computeGlobalBusy(sid),
        });
        return true;
      }
      if (!sub && req.method === 'DELETE') {
        this.app.store.db.prepare('DELETE FROM live_messages WHERE session_id=?').run(sid);
        this.app.store.db.prepare('DELETE FROM live_traces WHERE session_id=?').run(sid);
        this.app.store.db.prepare('DELETE FROM lab_imports WHERE session_id=?').run(sid);
        this.app.store.db.prepare('DELETE FROM lab_sessions WHERE id=? AND principal IS NULL').run(sid);
        this.sidecars.delete(sid);
        this.lastDispatchedBySession.delete(sid);
        const next = this.ensureSession();
        this.broadcastSessionsDirty();
        json(res, 200, { ok: true, activeSessionId: next.id, sessions: this.listSessions() });
        return true;
      }
      if (sub === 'trace' && req.method === 'POST') {
        let body: Record<string, unknown>;
        try { body = JSON.parse((await readRawBody(req)) || '{}'); }
        catch { json(res, 400, { error: '无效的 JSON 请求体' }); return true; }
        const kind = typeof body.kind === 'string' && body.kind.trim() ? body.kind.trim() : 'client_event';
        const summary = typeof body.summary === 'string' ? body.summary.trim() : kind;
        const status = typeof body.status === 'string' && body.status.trim() ? body.status.trim() : 'ok';
        const provider = typeof body.provider === 'string' && body.provider.trim() ? body.provider.trim() : undefined;
        const entry = this.recordTrace({
          turnId: typeof body.turnId === 'string' ? body.turnId : undefined,
          sessionId: sid,
          kind,
          provider,
          summary,
          status,
          durationMs: typeof body.durationMs === 'number' ? body.durationMs : undefined,
          taskId: typeof body.taskId === 'string' ? body.taskId : undefined,
          requestId: typeof body.requestId === 'string' ? body.requestId : undefined,
          payload: body.payload,
        });
        json(res, 200, { ok: true, trace: entry });
        return true;
      }
      if (sub === 'rename' && req.method === 'POST') {
        let body: Record<string, unknown>;
        try { body = JSON.parse((await readRawBody(req)) || '{}'); }
        catch { json(res, 400, { error: '无效的 JSON 请求体' }); return true; }
        const title = typeof body.title === 'string' ? body.title.trim().slice(0, 40) : '';
        if (!title) { json(res, 400, { error: '请输入新的事件标题' }); return true; }
        this.app.store.db.prepare('UPDATE lab_sessions SET title=?, updated_at=? WHERE id=? AND principal IS NULL').run(title, this.now().toISOString(), sid);
        this.broadcastSessionsDirty();
        json(res, 200, { ok: true, id: sid, title, sessions: this.listSessions() });
        return true;
      }
      if (sub === 'messages' && req.method === 'POST') {
        let body: Record<string, unknown>;
        try { body = JSON.parse((await readRawBody(req)) || '{}'); }
        catch { json(res, 400, { error: '无效的 JSON 请求体' }); return true; }
        const role = body.role === 'user' || body.role === 'assistant' || body.role === 'tool' || body.role === 'system'
          ? body.role
          : 'system';
        const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim() : role;
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        if (!text) { json(res, 400, { error: '消息内容不能为空' }); return true; }
        const entry = this.appendSessionMessage(sid, {
          role,
          label,
          text,
          provider: typeof body.provider === 'string' ? body.provider : undefined,
          images: Array.isArray(body.images) ? (body.images as VisualEvidenceItem[]) : undefined,
        });
        this.broadcastSessionsDirty();
        json(res, 200, { ok: true, message: entry, sessions: this.listSessions() });
        return true;
      }
    }

    if (url.pathname === '/api/live/config' && req.method === 'GET') {
      const bailian = readBailianCreds(this.env);
      const gemini = readGeminiCreds(this.env);
      const openai = readOpenAiCreds(this.env);
      const hotContext = this.buildHotContext();
      const activeSession = this.ensureSession(url.searchParams.get('sessionId') ?? undefined);
      const rawSessions = this.listSessions();
      const sessions = rawSessions.some((s) => s.id === activeSession.id) ? rawSessions : [activeSession, ...rawSessions];
      json(res, 200, {
        defaultProvider: 'openai-live',
        providers: [
          {
            id: 'openai-live',
            label: 'OpenAI GPT-Live-1.2 (后端 WS 代理 + Client Delegation)',
            ready: Boolean(openai),
            region: 'global',
            transport: 'ws-proxy',
            workspaceMasked: openai ? openai.apiBase.replace(/^https:\/\//, '') : null,
            keySource: openai?.keySource ?? null,
            models: OPENAI_LIVE_MODELS,
            defaultModel: 'gpt-live-1.2',
            vadModes: ['duplex_native'],
            voices: OPENAI_VOICES,
            missingHint: openai
              ? null
              : '缺少 OPENAI_API_KEY（或 PA_OPENAI_API_KEY）。在 .env 填入后重启即可接入 GPT-Live-1.2 同台对比。',
          },
          {
            id: 'gemini-live',
            label: 'Google Gemini Live (后端 WS 代理，免 UDP/TUN)',
            ready: Boolean(gemini),
            region: 'global',
            transport: 'ws-proxy',
            workspaceMasked: gemini ? gemini.apiBase.replace(/^https:\/\//, '') : null,
            keySource: gemini?.keySource ?? null,
            models: GEMINI_LIVE_MODELS,
            defaultModel: 'gemini-live-duplex-1',
            vadModes: ['duplex_native'],
            voices: GEMINI_VOICES,
            missingHint: gemini
              ? null
              : '缺少 GEMINI_API_KEY（或 GOOGLE_API_KEY / PA_GEMINI_API_KEY）。在 .env 填入后刷新即可与百炼同台对比。',
          },
          {
            id: 'bailian-webrtc',
            label: '阿里云百炼 Qwen-Omni-Realtime (WebRTC)',
            ready: Boolean(bailian),
            region: bailian?.region ?? 'cn-beijing',
            workspaceMasked: bailian ? maskWorkspace(bailian.workspaceId) : null,
            keySource: bailian?.keySource ?? null,
            workspaceSource: bailian?.workspaceSource ?? null,
            models: BAILIAN_REALTIME_MODELS,
            defaultModel: 'qwen3.8-omni-flash-realtime',
            vadModes: LIVE_VAD_MODES,
            voices: LIVE_VOICES,
            missingHint: bailian ? null : bailianCredsMissingHint(this.env).hint,
          },
        ],
        tools: LIVE_TOOL_DEFINITIONS,
        bootId: this.bootId,
        hotContext,
        runtime: this.buildRuntimeSnapshot(),
        sessions,
        activeSessionId: activeSession.id,
        messages: this.listSessionMessages(activeSession.id),
        draft: this.sidecarFor(activeSession.id).getDraft() ?? null,
        tasks: this.listTasksSnapshot(activeSession.id),
        globalBusy: this.computeGlobalBusy(activeSession.id),
      });
      return true;
    }

    if (url.pathname === '/api/live/debug' && req.method === 'GET') {
      const bailian = readBailianCreds(this.env);
      const gemini = readGeminiCreds(this.env);
      const openai = readOpenAiCreds(this.env);
      const sid = this.validSessionId(url.searchParams.get('sessionId'));
      json(res, 200, {
        at: this.now().toISOString(),
        bootId: this.bootId,
        credentials: {
          ready: Boolean(bailian),
          region: bailian?.region ?? null,
          workspaceMasked: bailian ? maskWorkspace(bailian.workspaceId) : null,
          keySource: bailian?.keySource ?? null,
          workspaceSource: bailian?.workspaceSource ?? null,
          geminiReady: Boolean(gemini),
          geminiKeySource: gemini?.keySource ?? null,
          openaiReady: Boolean(openai),
          openaiKeySource: openai?.keySource ?? null,
        },
        runtime: this.buildRuntimeSnapshot(),
        sseClients: this.sseClients.size,
        sessions: this.listSessions(),
        draft: this.sidecarFor(sid).getDraft() ?? null,
        tasks: this.listTasksSnapshot(sid),
        globalBusy: this.computeGlobalBusy(sid),
        sdpHistory: this.sdpHistory,
        toolHistory: this.toolHistory,
        sidecarHistory: this.sidecarHistory,
        traces: sid ? this.listSessionTraces(sid, 40) : [],
        recentEvents: this.recentEvents.slice(-30),
      });
      return true;
    }

    if (url.pathname === '/api/live/events' && req.method === 'GET') {
      const rawSid = url.searchParams.get('sessionId');
      const validSid = this.validSessionId(rawSid);
      const sid = rawSid ? (validSid ?? this.ensureSession().id) : undefined;
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write(`event: hello\ndata: ${JSON.stringify({ bootId: this.bootId, sessionExpired: Boolean(rawSid && !validSid), activeSessionId: sid ?? this.ensureSession().id })}\n\n`);
      const tasksJson = JSON.stringify(this.listTasksSnapshot(sid));
      const busyJson = JSON.stringify(this.computeGlobalBusy(sid));
      res.write(`event: tasks\ndata: ${tasksJson}\n\n`);
      res.write(`event: global_busy\ndata: ${busyJson}\n\n`);
      res.write(`event: draft\ndata: ${JSON.stringify(this.sidecarFor(sid).getDraft() ?? null)}\n\n`);
      for (const ev of this.recentEvents.slice(-15)) {
        if (!sid || !ev.sessionId || ev.sessionId === sid) {
          res.write(`event: live\ndata: ${JSON.stringify(ev)}\n\n`);
        }
      }
      const client: SseClient = { res, sessionId: sid, lastTasksJson: tasksJson, lastBusyJson: busyJson };
      this.sseClients.add(client);
      this.ensurePolling();
      req.on('close', () => this.sseClients.delete(client));
      return true;
    }

    if (url.pathname === '/api/live/utterance' && req.method === 'POST') {
      let body: Record<string, unknown>;
      try { body = JSON.parse((await readRawBody(req)) || '{}'); }
      catch { json(res, 400, { error: '无效的 JSON 请求体' }); return true; }
      const text = typeof body.text === 'string' ? body.text : '';
      const enableSidecar = body.enableSidecar !== false;
      const sid = this.validSessionId(body.sessionId) ?? this.ensureSession().id;
      const turnId = typeof body.turnId === 'string' ? body.turnId : undefined;
      const out = await this.handleUtterance(text, enableSidecar, sid, turnId);
      json(res, 200, out);
      return true;
    }

    if (url.pathname === '/api/live/draft' && req.method === 'POST') {
      let body: Record<string, unknown>;
      try { body = JSON.parse((await readRawBody(req)) || '{}'); }
      catch { json(res, 400, { error: '无效的 JSON 请求体' }); return true; }
      const sid = this.validSessionId(body.sessionId) ?? this.ensureSession().id;
      const sidecar = this.sidecarFor(sid);
      const action = typeof body.action === 'string' ? body.action : '';
      if (action === 'clear') {
        sidecar.clearDraft();
        this.broadcastDraft(sid, undefined);
        json(res, 200, { ok: true, draft: null });
        return true;
      }
      if (action === 'dispatch') {
        const draft = sidecar.getDraft();
        const goal = typeof body.goal === 'string' && body.goal.trim() ? body.goal.trim() : draft?.goal;
        if (!goal) { json(res, 400, { error: '当前没有可派发的意图草稿' }); return true; }
        const target = draft?.target ?? 'auto';
        sidecar.clearDraft();
        this.broadcastDraft(sid, undefined);
        const result = await this.executeTool('dispatch_task', { goal, target, replaceActive: body.replaceActive === true }, `draft_${randomUUID().slice(0, 6)}`, JSON.stringify({ goal, target }), 'manual', sid);
        json(res, 200, { ok: true, result, draft: null });
        return true;
      }
      json(res, 400, { error: '不支持的草稿操作' });
      return true;
    }

    if (url.pathname === '/api/live/sdp' && req.method === 'POST') {
      const started = Date.now();
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      const raw = await readRawBody(req);
      let provider: LiveProviderId = 'bailian-webrtc';
      let model = url.searchParams.get('model') || 'qwen3.8-omni-flash-realtime';
      let voice = 'Puck';
      let instructions: string | undefined;
      let sdp = '';
      let sdpSid = this.validSessionId(url.searchParams.get('sessionId'));
      if (contentType.includes('application/sdp')) {
        sdp = raw;
      } else {
        let parsed: Record<string, unknown> = {};
        try { parsed = JSON.parse(raw || '{}'); } catch { return (json(res, 400, { error: '无效的 JSON 请求体' }), true); }
        if (typeof parsed.provider === 'string') provider = parsed.provider as LiveProviderId;
        if (typeof parsed.model === 'string' && parsed.model.trim()) model = parsed.model.trim();
        if (typeof parsed.voice === 'string' && parsed.voice.trim()) voice = parsed.voice.trim();
        if (typeof parsed.instructions === 'string' && parsed.instructions.trim()) instructions = parsed.instructions.trim();
        if (typeof parsed.sdp === 'string') sdp = parsed.sdp;
        if (!sdpSid) sdpSid = this.validSessionId(parsed.sessionId);
      }

      if (!sdp.trim().startsWith('v=0')) {
        this.recordSdpAudit({ at: this.now().toISOString(), provider, model, sessionId: sdpSid, status: 400, durationMs: Date.now() - started, ok: false, error: 'invalid_sdp' });
        json(res, 400, { error: '缺少有效的 Offer SDP（须以 v=0 开头）' });
        return true;
      }

      if (provider === 'gemini-live') {
        const creds = readGeminiCreds(this.env);
        if (!creds) {
          this.recordSdpAudit({ at: this.now().toISOString(), provider, model, region: 'global', sessionId: sdpSid, status: 503, durationMs: Date.now() - started, ok: false, error: 'missing_gemini_key' });
          json(res, 503, { error: '未配置 Google Gemini 凭证（请在 .env 设置 GEMINI_API_KEY 或 GOOGLE_API_KEY）' });
          return true;
        }
        try {
          const out = await this.negotiateGeminiWebRtc(creds, { model, sdp, voice, instructions });
          this.recordSdpAudit({ at: this.now().toISOString(), provider, model, region: 'global', sessionId: sdpSid, status: 200, durationMs: Date.now() - started, ok: true });
          json(res, 200, { sdp: out.sdp, interactionId: out.interactionId, model, region: 'global', provider });
        } catch (err) {
          const msg = (err as Error).message;
          const status = /不支持/.test(msg) ? 400 : 502;
          this.recordSdpAudit({ at: this.now().toISOString(), provider, model, region: 'global', sessionId: sdpSid, status, durationMs: Date.now() - started, ok: false, error: msg.slice(0, 180) });
          json(res, status, { error: msg });
        }
        return true;
      }

      if (provider !== 'bailian-webrtc') {
        this.recordSdpAudit({ at: this.now().toISOString(), provider, model, sessionId: sdpSid, status: 501, durationMs: Date.now() - started, ok: false, error: 'unsupported_provider' });
        json(res, 501, { error: `不支持的 Provider：${provider}` });
        return true;
      }

      const creds = readBailianCreds(this.env);
      if (!creds) {
        const diag = bailianCredsMissingHint(this.env);
        this.recordSdpAudit({ at: this.now().toISOString(), provider, model, sessionId: sdpSid, status: 503, durationMs: Date.now() - started, ok: false, error: diag.errorCode });
        json(res, 503, { error: diag.hint });
        return true;
      }

      let targetUrl: string;
      try {
        targetUrl = buildBailianWebRtcUrl(creds.workspaceId, creds.region, model);
      } catch (err) {
        const msg = (err as Error).message;
        this.recordSdpAudit({ at: this.now().toISOString(), provider, model, region: creds.region, sessionId: sdpSid, status: 400, durationMs: Date.now() - started, ok: false, error: msg });
        json(res, 400, { error: msg });
        return true;
      }

      try {
        const upstream = await this.fetchImpl(targetUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${creds.apiKey}`,
            'Content-Type': 'application/sdp',
          },
          body: sdp,
        });
        const text = await upstream.text();
        if (!upstream.ok) {
          this.recordSdpAudit({ at: this.now().toISOString(), provider, model, region: creds.region, sessionId: sdpSid, status: upstream.status, durationMs: Date.now() - started, ok: false, error: text.slice(0, 180) });
          json(res, upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502, {
            error: `百炼 WebRTC 建连失败（HTTP ${upstream.status}）`,
            detail: text.slice(0, 300),
          });
          return true;
        }
        this.recordSdpAudit({ at: this.now().toISOString(), provider, model, region: creds.region, sessionId: sdpSid, status: 200, durationMs: Date.now() - started, ok: true });
        if (contentType.includes('application/sdp')) {
          res.writeHead(200, { 'content-type': 'application/sdp; charset=utf-8', 'cache-control': 'no-store' });
          res.end(text);
        } else {
          json(res, 200, { sdp: text, model, region: creds.region, provider });
        }
      } catch (err) {
        const msg = (err as Error).message;
        this.recordSdpAudit({ at: this.now().toISOString(), provider, model, region: creds.region, sessionId: sdpSid, status: 502, durationMs: Date.now() - started, ok: false, error: msg });
        json(res, 502, { error: `请求百炼 WebRTC 网关失败：${msg}` });
      }
      return true;
    }

    if (url.pathname === '/api/live/tool' && req.method === 'POST') {
      let body: Record<string, unknown>;
      try { body = JSON.parse((await readRawBody(req)) || '{}'); }
      catch { json(res, 400, { error: '无效的工具调用 JSON' }); return true; }
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const rawArgs = body.arguments;
      const callId = typeof body.callId === 'string' ? body.callId : undefined;
      const sid = this.validSessionId(body.sessionId) ?? this.ensureSession().id;
      const turnId = typeof body.turnId === 'string' ? body.turnId : undefined;
      const rawArgStr = typeof rawArgs === 'string' ? rawArgs : undefined;
      const started = Date.now();
      let args: Record<string, unknown> = {};
      if (typeof rawArgs === 'string') {
        const trimmed = rawArgs.trim();
        if (trimmed) {
          try {
            const parsed = JSON.parse(trimmed);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              throw new Error('参数不是 JSON 对象');
            }
            args = parsed as Record<string, unknown>;
          } catch (err) {
            const parseErr = `工具参数 JSON 解析失败（${(err as Error).message}），请按 schema 重新输出合法 JSON 参数。`;
            const result = { ok: false, error: parseErr, rawArguments: trimmed.slice(0, 300) };
            this.recordToolAudit({
              at: this.now().toISOString(),
              callId,
              name,
              rawArguments: trimmed.slice(0, 500),
              args: {},
              durationMs: Date.now() - started,
              ok: false,
              error: parseErr,
              resultPreview: JSON.stringify(result).slice(0, 320),
            });
            const resolvedTurnId = normalizeTurnId(turnId);
            this.recordTrace({
              turnId: resolvedTurnId,
              sessionId: sid,
              kind: 'tool',
              summary: `工具 ${name} 参数 JSON 解析失败`,
              status: 'error',
              durationMs: Date.now() - started,
              payload: { name, callId, rawArguments: trimmed.slice(0, 500), error: parseErr },
            });
            json(res, 200, { name, callId, turnId: resolvedTurnId, durationMs: Date.now() - started, result });
            return true;
          }
        }
      } else if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
        args = rawArgs as Record<string, unknown>;
      }
      const result = await this.executeTool(name, args, callId, rawArgStr, 'model', sid, turnId);
      json(res, 200, {
        name,
        callId,
        turnId: typeof result.turnId === 'string' ? result.turnId : normalizeTurnId(turnId),
        durationMs: Date.now() - started,
        result,
      });
      return true;
    }

    const screenMatch = url.pathname.match(/^\/api\/live\/screen\/(scr_[a-f0-9-]{6,24})$/);
    if (screenMatch && req.method === 'GET') {
      const hit = this.screenCache.get(screenMatch[1]);
      if (!hit) { json(res, 404, { error: '截图已过期或不存在' }); return true; }
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      res.end(hit.png);
      return true;
    }

    const evMatch = url.pathname.match(/^\/api\/live\/evidence\/([^/]+)\/([^/]+)$/);
    if (evMatch && req.method === 'GET') {
      try {
        const img = readSafeEvidencePng(this.artifactRoot, evMatch[1], evMatch[2], this.holdFile);
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
        res.end(img.bytes);
      } catch (err) {
        json(res, 404, { error: (err as Error).message });
      }
      return true;
    }

    json(res, 404, { error: 'not found' });
    return true;
  }
}
