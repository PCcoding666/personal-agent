// 模型提供方插件。DashScope 走 OpenAI 兼容接口；DeepSeek 同理，只需换 baseUrl 与 key。
import type { ChatMessage, ModelProvider, Plugin } from '../../core/plugin.ts';

export class OpenAICompatibleModel implements ModelProvider {
  readonly name: string;
  private baseUrl: string;
  private apiKey: string;
  constructor(name: string, baseUrl: string, apiKey: string) {
    this.name = name;
    this.baseUrl = baseUrl;
    this.apiKey = apiKey;
  }

  async chat(model: string, messages: ChatMessage[], opts?: { json?: boolean }): Promise<string> {
    const res = await fetch(`${this.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({
        model,
        messages,
        ...(opts?.json ? { response_format: { type: 'json_object' } } : {}),
      }),
    });
    if (!res.ok) throw new Error(`${this.name} ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const data = (await res.json()) as any;
    return data.choices?.[0]?.message?.content ?? '';
  }
}

/** 测试用：按顺序返回预设回复，或用函数生成。 */
export class MockModel implements ModelProvider {
  name = 'mock';
  calls: { model: string; messages: ChatMessage[] }[] = [];
  private reply: (messages: ChatMessage[]) => string;
  constructor(reply: (messages: ChatMessage[]) => string = () => '{"action":"ignore"}') {
    this.reply = reply;
  }
  async chat(model: string, messages: ChatMessage[]): Promise<string> {
    this.calls.push({ model, messages });
    return this.reply(messages);
  }
}

export function dashscopePlugin(): Plugin {
  return {
    name: 'model-dashscope',
    apply(ctx) {
      const key = process.env.DASHSCOPE_API_KEY;
      if (!key) return; // 未配置密钥时不注册，启动时会给出明确报错
      const baseUrl = process.env.DASHSCOPE_BASE_URL ?? 'https://dashscope.aliyuncs.com/compatible-mode/v1';
      ctx.models.set('dashscope', new OpenAICompatibleModel('dashscope', baseUrl, key));
    },
  };
}

export function deepseekPlugin(): Plugin {
  return {
    name: 'model-deepseek',
    apply(ctx) {
      const key = process.env.DEEPSEEK_API_KEY;
      if (!key) return;
      const baseUrl = process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com/v1';
      ctx.models.set('deepseek', new OpenAICompatibleModel('deepseek', baseUrl, key));
    },
  };
}

export function mockModelPlugin(model = new MockModel()): Plugin {
  return { name: 'model-mock', apply: (ctx) => void ctx.models.set('mock', model) };
}
