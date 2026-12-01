// Agent 用的模型接口：OpenAI 兼容的 function calling（百炼、DeepSeek 等），以及不调模型的脚本版（测试和链路自检）。
import type { ScriptStep } from './types.ts';

export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** 参数不是合法 JSON 时保留原文，回给模型让它重写 */
  invalid?: string;
}

export type ContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };

export interface ChatMsg {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ContentPart[] | null;
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

export interface ModelReply {
  content: string;
  toolCalls: ToolCall[];
  usage: { input: number; output: number };
}

export interface AgentModel {
  readonly name: string;
  /** 是否把截图发给模型 */
  readonly vision: boolean;
  complete(messages: ChatMsg[], tools: ToolDef[], signal?: AbortSignal): Promise<ModelReply>;
}

export class ModelError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((done, reject) => {
    const t = setTimeout(done, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('已停止')); }, { once: true });
  });

export interface OpenAIToolModelOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  vision?: boolean;
  timeoutMs?: number;
  /** 测试注入 */
  fetch?: typeof fetch;
  retryDelayMs?: number;
}

export class OpenAIToolModel implements AgentModel {
  readonly name: string;
  private opts: OpenAIToolModelOptions;
  private visionOn: boolean;

  constructor(opts: OpenAIToolModelOptions) {
    this.opts = opts;
    this.name = opts.model;
    this.visionOn = opts.vision ?? false;
  }

  get vision(): boolean {
    return this.visionOn;
  }

  async complete(messages: ChatMsg[], tools: ToolDef[], signal?: AbortSignal): Promise<ModelReply> {
    try {
      return await this.request(messages, tools, signal);
    } catch (error) {
      // 模型或接口不收图片：这次任务后面都只发文字。
      const e = error as ModelError;
      if (this.visionOn && e.status === 400 && /image|vision|multimodal|content.*type|图片|图像/i.test(e.message)) {
        this.visionOn = false;
        return this.request(stripImages(messages), tools, signal);
      }
      throw error;
    }
  }

  private async request(messages: ChatMsg[], tools: ToolDef[], signal?: AbortSignal): Promise<ModelReply> {
    const { baseUrl, apiKey, model } = this.opts;
    const body: Record<string, unknown> = {
      model,
      messages: this.visionOn ? messages : stripImages(messages),
      ...(tools.length ? { tools: tools.map((t) => ({ type: 'function', function: t })), tool_choice: 'auto', parallel_tool_calls: false } : {}),
      // 百炼的混合思考模型默认开思考，操作类任务不需要，关掉省时间。
      ...(baseUrl.includes('dashscope') ? { enable_thinking: false } : {}),
    };
    const doFetch = this.opts.fetch ?? fetch;
    let last: ModelError | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await sleep((this.opts.retryDelayMs ?? 2_000) * attempt * attempt, signal);
      const timeout = AbortSignal.timeout(this.opts.timeoutMs ?? 120_000);
      let res: Response;
      try {
        res = await doFetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
          method: 'POST',
          headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
      } catch (e) {
        if (signal?.aborted) throw new Error('已停止');
        last = new ModelError(`模型请求失败：${(e as Error).message}`);
        continue;
      }
      if (!res.ok) {
        const text = (await res.text().catch(() => '')).slice(0, 400);
        last = new ModelError(`模型返回 HTTP ${res.status}：${text}`, res.status);
        if (res.status === 429 || res.status >= 500) continue;
        throw last;
      }
      const data = (await res.json()) as any;
      const msg = data.choices?.[0]?.message;
      if (!msg) {
        last = new ModelError('模型返回里没有消息');
        continue;
      }
      const toolCalls: ToolCall[] = (msg.tool_calls ?? []).map((c: any, i: number) => {
        const raw = typeof c.function?.arguments === 'string' ? c.function.arguments : JSON.stringify(c.function?.arguments ?? {});
        const call: ToolCall = { id: c.id || `call_${Date.now()}_${i}`, name: String(c.function?.name ?? ''), args: {} };
        try {
          const parsed = raw.trim() ? JSON.parse(raw) : {};
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) call.args = parsed;
          else call.invalid = raw;
        } catch {
          call.invalid = raw;
        }
        return call;
      });
      return {
        content: typeof msg.content === 'string' ? msg.content : '',
        toolCalls,
        usage: { input: data.usage?.prompt_tokens ?? 0, output: data.usage?.completion_tokens ?? 0 },
      };
    }
    throw last ?? new ModelError('模型请求失败');
  }
}

export function stripImages(messages: ChatMsg[]): ChatMsg[] {
  return messages.map((m) =>
    Array.isArray(m.content) ? { ...m, content: m.content.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('\n') } : m,
  );
}

function lastText(messages: ChatMsg[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const c = messages[i].content;
    const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('\n') : '';
    if (text.includes('[')) return text;
  }
  return '';
}

/** 从最近一次页面内容里找文字匹配的元素编号（"[12] 按钮 "搜索"" 这样的行）。 */
export function findElementIndex(observation: string, needle: string): number | undefined {
  const want = needle.toLowerCase();
  for (const line of observation.split('\n')) {
    const m = line.match(/^\[(\d+)\]\s/);
    if (m && line.toLowerCase().includes(want)) return Number(m[1]);
  }
  return undefined;
}

/** 按固定步骤出工具调用，不调模型。用来在真实桌面上验证整条链路，也用于单元测试。 */
export class ScriptedModel implements AgentModel {
  readonly name = 'script';
  readonly vision = false;
  private steps: ScriptStep[];
  private at = 0;
  calls: ChatMsg[][] = [];

  constructor(steps: ScriptStep[]) {
    this.steps = steps;
  }

  async complete(messages: ChatMsg[]): Promise<ModelReply> {
    this.calls.push(messages);
    const step = this.steps[this.at++] ?? { tool: 'finish', args: { result: '脚本步骤已执行完。', success: true } };
    const observation = lastText(messages);
    const args: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(step.args ?? {})) {
      if (v && typeof v === 'object' && '$find' in v) {
        const needle = String((v as { $find: unknown }).$find);
        const found = findElementIndex(observation, needle);
        if (found === undefined) {
          return { content: '', toolCalls: [{ id: `script_${this.at}`, name: 'finish', args: { result: `脚本第 ${this.at} 步在页面上没有找到「${needle}」。`, success: false } }], usage: { input: 0, output: 0 } };
        }
        args[k] = found;
      } else args[k] = v;
    }
    return { content: '', toolCalls: [{ id: `script_${this.at}`, name: step.tool, args }], usage: { input: 0, output: 0 } };
  }
}
