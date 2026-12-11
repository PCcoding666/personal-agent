// 云电脑的共享类型：浏览器观察结果、桌面侧能力、任务（run）和控制权。
// 这个目录会原样部署到云端，只依赖 Node 内置模块，不引用仓库里的其他目录。

export interface ElementInfo {
  index: number;
  tag: string;
  role?: string;
  type?: string;
  text: string;
  value?: string;
  placeholder?: string;
  href?: string;
  options?: string[];
  checked?: boolean;
  disabled?: boolean;
  inViewport: boolean;
}

export interface TabInfo {
  index: number;
  id: string;
  url: string;
  title: string;
  active: boolean;
}

export interface PageSnapshot {
  url: string;
  title: string;
  elements: ElementInfo[];
  /** 屏幕外还有多少个可交互元素没有列出 */
  moreElements: number;
  text: string;
  textOffset: number;
  textTotal: number;
  scroll: { y: number; viewportHeight: number; pageHeight: number };
  tabs: TabInfo[];
  /** 自动处理过的弹窗、完成的下载、新开的标签页等 */
  notices: string[];
}

export type ScrollDirection = 'up' | 'down' | 'top' | 'bottom';

export interface BrowserLike {
  readonly allowPrivateHosts?: string[];
  snapshot(opts?: { textOffset?: number; maxText?: number }): Promise<PageSnapshot>;
  screenshot(opts?: { marks?: boolean }): Promise<Buffer>;
  navigate(url: string): Promise<void>;
  back(): Promise<void>;
  click(index: number): Promise<void>;
  clickAt(x: number, y: number): Promise<void>;
  input(index: number, text: string, opts?: { enter?: boolean }): Promise<void>;
  pressKey(key: string): Promise<void>;
  scroll(direction: ScrollDirection, pages?: number): Promise<void>;
  selectOption(index: number, option: string): Promise<void>;
  newTab(url?: string): Promise<void>;
  switchTab(index: number): Promise<void>;
  closeTab(index: number): Promise<void>;
  /** 人工接管后交还：以用户最后停留的可见标签页为准。 */
  adoptVisibleTab(): Promise<void>;
  /** 丢掉攒着没报告的提示（新任务开始时调用，不把上一个任务的弹窗和下载带过来） */
  clearNotices?(): void;
  /** 标签页超过 keep 个时关掉最早打开的那些（当前标签页保留），返回关了几个。之前的任务留下的标签页会一直占内存 */
  trimTabs?(keep: number): Promise<number>;
  close(): Promise<void>;
}

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** 桌面侧能力：以桌面用户的身份执行，读不到常驻服务的密钥。 */
export interface Desk {
  exec(command: string, opts?: { cwd?: string; timeoutMs?: number; signal?: AbortSignal }): Promise<ExecResult>;
  readFile(path: string, maxBytes?: number): Promise<{ path: string; content: string; size: number; truncated: boolean }>;
  writeFile(path: string, content: string, append?: boolean): Promise<{ path: string; bytes: number }>;
  /** 打开或关闭 VNC 的鼠标键盘输入（观看者能否操作桌面）。 */
  setVncInput(enabled: boolean): Promise<void>;
}

export type RunStatus =
  | 'queued'
  | 'running'
  | 'paused' // 用户手动接管中，Agent 暂停
  | 'waiting_user' // Agent 提了问题，等回答
  | 'stopping'
  | 'stopped'
  | 'done'
  | 'failed'
  | 'interrupted'; // 服务重启时还在执行：结果不明，不自动重放

export const FINAL_STATUSES: RunStatus[] = ['stopped', 'done', 'failed', 'interrupted'];

export interface RunUsage {
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
}

export interface Run {
  id: string;
  goal: string;
  status: RunStatus;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  updatedAt: string;
  idempotencyKey?: string;
  model: string;
  maxSteps: number;
  timeoutSec: number;
  steps: number;
  eventCount: number;
  question?: string;
  /** 提问时是否建议用户接管桌面（登录、验证码） */
  takeover?: boolean;
  result?: string;
  sources?: string[];
  success?: boolean;
  error?: string;
  usage: RunUsage;
  url?: string;
  title?: string;
}

export interface RunEvent {
  seq: number;
  at: string;
  type: 'status' | 'step' | 'note' | 'question' | 'answer' | 'control' | 'result' | 'error';
  text: string;
  step?: number;
  tool?: string;
  args?: Record<string, unknown>;
  ok?: boolean;
  /** 终端和文件工具的输出摘录 */
  detail?: string;
  url?: string;
  title?: string;
  /** 这一步之后的截图文件名（GET /runs/:id/shots/:name） */
  shot?: string;
}

export type ControlMode = 'agent' | 'human';

export interface ControlState {
  mode: ControlMode;
  /** 每次切换加一；旧版本号下发起的动作会被拒绝 */
  version: number;
  switching: boolean;
  changedAt: string;
  lastError?: string;
}

export interface SubmitRequest {
  goal: string;
  maxSteps?: number;
  timeoutSec?: number;
  idempotencyKey?: string;
  /** 测试用：不调模型，按固定脚本执行（云端配置 agent.allowScript 为 true 时才接受） */
  script?: ScriptStep[];
}

export interface ScriptStep {
  tool: string;
  /** 值可以写成 {"$find":"文字"}，执行时换成最近一次页面里文字匹配的元素编号 */
  args?: Record<string, unknown>;
}

export interface DaemonConfig {
  /** socket 有值时监听 Unix 套接字（云端用：放在只有服务用户能进的目录里，别的用户没法顶替它）；否则监听 host:port（本机开发和测试） */
  listen: { host: string; port: number; socket?: string };
  stateDir: string;
  chrome: { debugUrl: string };
  desk: { socket?: string; workDir: string; downloadDir: string };
  vnc: { port: number };
  /** provider 为 script 时不调模型，所有任务都按 scriptFile 里的固定步骤执行（没有模型密钥时验证整条链路用） */
  model: { provider: 'openai-compatible' | 'script'; baseUrl: string; apiKeyEnv: string; model: string; vision: boolean; scriptFile?: string };
  /** askTimeoutSec：Agent 提问后最多等多久，超时后让它按已有信息收尾，不一直占着桌面 */
  /** keepTabs：每个任务开始前最多保留多少个旧标签页，默认 4 */
  agent: { maxSteps: number; timeoutSec: number; allowScript?: boolean; askTimeoutSec?: number; keepTabs?: number };
}

export const DEFAULT_DAEMON_CONFIG: DaemonConfig = {
  listen: { host: '127.0.0.1', port: 8790 },
  stateDir: './data/computer-daemon',
  chrome: { debugUrl: 'http://127.0.0.1:9222' },
  desk: { workDir: process.env.HOME ?? '.', downloadDir: `${process.env.HOME ?? '.'}/Downloads` },
  vnc: { port: 6080 },
  model: { provider: 'openai-compatible', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', apiKeyEnv: 'DASHSCOPE_API_KEY', model: 'kimi-k3.1-pro', vision: true },
  agent: { maxSteps: 40, timeoutSec: 1800 },
};
