// 配置：JSON 文件 + 环境变量。密钥只走环境变量，不写入配置文件。
import { readFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { HarnessSignal } from './types.ts';
import type { RunnerConfig } from '../plugins/runners/index.ts';
import type { MobileOptions } from '../mobile/runtime.ts';
import { DEFAULT_COMPUTER_OPTIONS, type ComputerOptions } from '../computer/remote.ts';

export interface HarnessConfig {
  enabled: boolean | 'auto'; // auto：本机存在对应数据才接入
  root?: string; // 会话目录 / 数据库路径，留空用默认位置
  includeSubagents?: boolean; // Claude Code：是否纳入子 agent 的会话
  source?: 'sqlite' | 'jsonl'; // Codex：数据来源，默认优先 SQLite
}

export interface AppConfig {
  dbPath: string;
  preferencesFile?: string;
  owner: { id: string; name: string };
  context: {
    harnesses: Record<string, HarnessConfig>; // claude-code / codex / dsh ...
    watchPaths: string[]; // 只把这些目录下的会话事件交给 Router；留空表示全部
    routeSignals: HarnessSignal[]; // 哪些会话事件交给 Router
    idleMinutes: number;
    scanIntervalSec: number;
    batchLimit: number; // SQLite 类数据源每轮最多拉取条数
    maxRecordChars: number; // 单条对话记录入库上限
    maxToolChars: number; // 单条工具调用 / 结果入库上限
  };
  router: { provider: string; model: string };
  asr?: { model: string; polishModel?: string; polish?: boolean; timeoutMs?: number };
  worker: {
    runtime: string;
    provider: string; // 内置千问执行器用的模型提供方；auto：有 DASHSCOPE_API_KEY 用 dashscope
    model: string;
    maxConcurrent: number;
    defaultHarness?: string; // 用户没说用哪个 harness 时的默认选择；留空按 claude-code → codex → dsh → qwen 顺序取第一个可用的
    searchFallbackModel?: string; // 公开检索里联网搜索失败（限流、超时、服务出错）时改用的模型；写 "" 关闭。默认 qwen3.8-flash
    searchTimeoutMs?: number; // 工作模型联网搜索的等待上限，默认 90 秒；降级模型固定 120 秒
  };
  channel: string; // console / weixin / console+weixin；auto：有微信凭证时 console+weixin，否则 console
  weixin: {
    enabled: boolean | 'auto'; // auto：有凭证才启动收消息循环
    tokenSource: 'own' | 'openclaw'; // own：pa weixin login 扫码得到的凭证；openclaw：只读 OpenClaw 微信插件的凭证（需先停掉 OpenClaw 的微信渠道）
    openclawDir?: string;
    openclawAccount?: string;
  };
  phone: {
    baseUrl: string;
    backend?: 'voice-bot' | 'ai-caller' | 'portal-call';
    deviceType?: 'android' | 'iphone';
    dialer?: string;
    device?: string;
    voice?: string;
    portalUrl?: string;
    portalToken?: string;
    portalTokenFile?: string;
    portalTokenEnv?: string;
    silent?: boolean;
    realtime?: {
      enabled?: boolean;
      provider?: 'qwen' | 'openai';
      model?: string;
      voice?: string;
      region?: 'cn-beijing' | 'ap-southeast-1';
      asrModel?: string;
      vadType?: 'server_vad' | 'semantic_vad';
      vadSilenceMs?: number;
      idleHangupSec?: number;
      url?: string;
      apiKeyEnv?: string;
      workspaceIdEnv?: string;
      connectTimeoutMs?: number;
    };
    callsDir?: string;
    pollSec: number;
    maxMinutes: number;
  }; // 电话工具接口（voice-bot、ai-caller 蓝牙 HFP 或 portal-call 安卓单 APK + 实时语音）
  mobile: MobileOptions;
  computer: ComputerOptions; // 云电脑：云端 Linux 桌面，经 SSH 隧道访问（部署脚本 deploy/computer/deploy.sh）
  approvalTtlMinutes: number;
  /** 测试阶段：auto=true 时任务不再发审批卡直接执行（真拨电话除外，仍要审批） */
  approval: { auto: boolean; previewAuto?: boolean; writeAuto?: boolean };
  watchdog: { intervalSec: number; stallMinutes: number; remindMinutes: number };
  runners: Record<string, RunnerConfig | false>; // 覆盖或新增 harness 执行器；false 表示禁用
  defaultCwd: string; // 未指定目录时 harness 在这里执行
  /** localAdmin：回环直连是否免登录当管理员（默认 true）。本机有反向代理或隧道转发到这个端口时设为 false。 */
  web: {
    port: number;
    localAdmin?: boolean;
    /**
     * 公网入口：另开一个监听，只接受网关（allowFrom 里的地址）连进来，供受邀访客使用。
     * 从这里进来的请求一律不当管理员，客户端地址取网关写的 X-Forwarded-For。不配置就不开。
     */
    public?: { host: string; port: number; allowFrom: string[] };
  };
  envFiles: string[]; // 启动时按顺序读取的 .env（已存在的环境变量不覆盖）
}

const HOME = process.env.HOME ?? '.';

export const DEFAULT_CONFIG: AppConfig = {
  dbPath: './data/pa.db',
  owner: { id: 'me', name: '我' },
  context: {
    harnesses: {
      'claude-code': { enabled: 'auto' },
      codex: { enabled: 'auto' },
      dsh: { enabled: 'auto' },
      qoder: { enabled: 'auto' },
      codebuddy: { enabled: 'auto' },
      'workbuddy-ai': { enabled: 'auto' },
      cursor: { enabled: 'auto' },
      hermes: { enabled: 'auto' },
      opencode: { enabled: 'auto' },
      openclaw: { enabled: 'auto' },
    },
    watchPaths: [],
    routeSignals: [],
    idleMinutes: 20,
    scanIntervalSec: 10,
    batchLimit: 4000,
    maxRecordChars: 4000,
    maxToolChars: 1200,
  },
  router: { provider: 'auto', model: 'qwen-plus' }, // auto：有 DASHSCOPE_API_KEY 用千问，否则用离线规则版
  asr: { model: 'auto', polish: true, timeoutMs: 30_000 },
  worker: { runtime: 'builtin', provider: 'auto', model: 'qwen-plus', maxConcurrent: 3 },
  channel: 'auto',
  weixin: { enabled: 'auto', tokenSource: 'own' },
  phone: { baseUrl: 'http://127.0.0.1:8765', pollSec: 15, maxMinutes: 12 },
  mobile: { enabled: false, device: '', python: 'data/mobile/venv/bin/python', model: '', apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1', apiKeyEnv: 'DASHSCOPE_API_KEY', vision: true, maxSteps: 35, timeoutSec: 600, artifactsDir: 'data/mobile/runs' },
  computer: structuredClone(DEFAULT_COMPUTER_OPTIONS),
  approvalTtlMinutes: 30,
  // previewAuto=true：主人只读手机预览默认免审批（请求即授权；取号属写入副作用，预览仍审批）。
  // writeAuto=true：主人非支付写入（加购/结算预览/免付费预订）默认免审批，预览核实后告知即执行（对齐取号）；
  //   支付/密码/定金由 policy.py 手势层永远硬挡，白名单不含任何支付动作；访客写入始终禁止。设 false 恢复写入人工审批。
  approval: { auto: false, previewAuto: true, writeAuto: true },
  watchdog: { intervalSec: 60, stallMinutes: 30, remindMinutes: 120 },
  runners: {},
  defaultCwd: existsSync(join(HOME, 'MyProject')) ? join(HOME, 'MyProject') : process.cwd(),
  web: { port: 8787 },
  envFiles: ['.env', '../voice-bot/.env'],
};

export function loadConfig(path?: string): AppConfig {
  if (!path) return structuredClone(DEFAULT_CONFIG);
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  return deepMerge(structuredClone(DEFAULT_CONFIG), raw) as AppConfig;
}

/** 读取 .env 文件（不覆盖已有环境变量）。返回实际读到的文件。 */
export function loadEnvFiles(files: string[]): string[] {
  const loaded: string[] = [];
  for (const f of files) {
    if (!existsSync(f)) continue;
    for (const line of readFileSync(f, 'utf8').split('\n')) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!m || m[1] in process.env) continue;
      process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
    }
    loaded.push(f);
  }
  return loaded;
}

function deepMerge(a: any, b: any): any {
  if (Array.isArray(b) || typeof b !== 'object' || b === null) return b;
  const out = { ...a };
  for (const k of Object.keys(b)) out[k] = k in a ? deepMerge(a[k], b[k]) : b[k];
  return out;
}
