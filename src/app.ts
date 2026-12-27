// 组装：按配置注册插件，构建控制服务、Router、采集器、Watchdog。
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { PluginContext, type Plugin } from './core/plugin.ts';
import type { AppConfig } from './core/config.ts';
import { Store, type Clock } from './control/store.ts';
import { ControlService } from './control/service.ts';
import { KeywordRouter, LlmRouter } from './router/router.ts';
import { Watchdog } from './watchdog/watchdog.ts';
import { Ingestor } from './context/ingest.ts';
import { OpenAICompatibleModel, dashscopePlugin, deepseekPlugin, mockModelPlugin } from './plugins/models/index.ts';
import { consoleChannelPlugin, CompositeChannel } from './plugins/channels/index.ts';
import { WeixinChannel, weixinChannelPlugin } from './plugins/channels/weixin.ts';
import { harnessPlugin } from './plugins/harness/index.ts';
import { runnersPlugin } from './plugins/runners/index.ts';
import { builtinWorkerPlugin } from './plugins/workers/builtin.ts';
import type { OrchestratePlanner } from './plugins/workers/orchestrate.ts';
import type { PublicLookup } from './plugins/workers/public-lookup.ts';
import { defaultPortalRealtimeRegistry, type PortalCallSummarizer } from './plugins/workers/portal-realtime.ts';
import { qwenRunnerPlugin } from './plugins/runners/qwen.ts';
import { Computer, type ComputerLike } from './computer/remote.ts';

export interface App {
  readonly now: Clock;
  config: AppConfig;
  ctx: PluginContext;
  store: Store;
  control: ControlService;
  ingestor: Ingestor;
  watchdog: Watchdog;
  routerName: string;
  /** 云电脑（配置里启用时才有） */
  computer?: ComputerLike;
  /** 本地网页界面启动后的地址，通知里要给出页面链接时用 */
  workbench: { url?: string };
  close(): Promise<void>;
}

export async function createApp(config: AppConfig, opts: { plugins?: Plugin[]; now?: Clock; computer?: ComputerLike } = {}): Promise<App> {
  const now = opts.now ?? (() => new Date());
  const workbench: { url?: string } = {};
  const computer = opts.computer ?? (config.computer.enabled ? new Computer(config.computer, (m) => logSink(m)) : undefined);
  if (config.dbPath !== ':memory:') mkdirSync(dirname(resolve(config.dbPath)), { recursive: true });

  const ctx = new PluginContext();
  let getRuntimeHealth: () => unknown = () => undefined;
  const orchestratePlanner: OrchestratePlanner = {
    async replan(input) {
      const modelName = config.router.provider === 'auto' ? 'dashscope' : config.router.provider;
      const model = ctx.models.get(modelName) ?? ctx.models.get('dashscope') ?? ctx.models.get('deepseek');
      if (!model) return { action: 'continue' };
      const raw = await model.chat(
        config.router.model,
        [
          {
            role: 'system',
            content:
              '你是跨应用任务编排的异常处理决策器。严格输出 JSON：{"action":"fallback","step":{"title":"...","tool":"computer_task|public_lookup|mobile_task","args":{...}},"note":"一句给用户的换路说明"} 或 {"action":"continue"} 或 {"action":"finish","summary":"..."}。绝不替写入/取号/电话步骤改换未授权操作。',
          },
          { role: 'user', content: JSON.stringify(input) },
        ],
        { json: true, timeoutMs: 25_000 },
      );
      return JSON.parse(raw);
    },
    async synthesize(input) {
      const modelName = config.router.provider === 'auto' ? 'dashscope' : config.router.provider;
      const model = ctx.models.get(modelName) ?? ctx.models.get('dashscope') ?? ctx.models.get('deepseek');
      if (!model) return '';
      return model.chat(
        config.router.model,
        [
          {
            role: 'system',
            content: '请将多步跨应用执行结果用简洁中文汇总给用户，严格基于已完成步骤的事实，不编造价格、时间或下单状态。',
          },
          { role: 'user', content: JSON.stringify(input) },
        ],
        { timeoutMs: 25_000 },
      );
    },
  };
  const defaults: Plugin[] = [
    dashscopePlugin(),
    deepseekPlugin(),
    mockModelPlugin(),
    consoleChannelPlugin(),
    harnessPlugin(config.context.harnesses),
    runnersPlugin(config.runners),
    {
      name: 'runner-qwen-auto',
      async apply(ctx) {
        const p = config.worker.provider === 'auto' ? (ctx.models.has('dashscope') ? 'dashscope' : ctx.models.has('deepseek') ? 'deepseek' : undefined) : config.worker.provider;
        if (p && p !== 'mock') await qwenRunnerPlugin({ provider: p, model: config.worker.model }).apply(ctx);
      },
    },
    {
      name: 'channel-weixin-auto',
      async apply(ctx) {
        if (config.weixin.enabled === false) return;
        if (config.dbPath === ':memory:' && config.weixin.enabled !== true) return; // 内存库（测试/演示）不自动绑定真实微信
        const channel = new WeixinChannel({
          stateDir: config.dbPath === ':memory:' ? join(process.cwd(), 'data', 'weixin') : join(dirname(resolve(config.dbPath)), 'weixin'),
          cardPython: config.mobile.python,
          tokenSource: config.weixin.tokenSource,
          openclawDir: config.weixin.openclawDir,
          openclawAccount: config.weixin.openclawAccount,
          log: (m) => logSink(m),
        });
        if (config.weixin.enabled === true || channel.bound) await weixinChannelPlugin(channel).apply(ctx);
      },
    },
    builtinWorkerPlugin({
      defaultCwd: config.defaultCwd,
      handoffDir: config.dbPath === ':memory:' ? join(process.cwd(), 'data', 'handoffs') : join(dirname(resolve(config.dbPath)), 'handoffs'),
      ...(config.worker.provider === 'dashscope' || config.worker.provider === 'auto' ? {
        publicLookup: (async (query, date, homepage, trace) => {
          const model = ctx.models.get('dashscope');
          if (!(model instanceof OpenAICompatibleModel)) throw new Error('当前执行模型没有配置公开网页检索。');
          return model.publicLookup(config.worker.model, query, date, homepage, trace, {
            fallbackModel: config.worker.searchFallbackModel ?? 'qwen3.8-flash', timeoutMs: config.worker.searchTimeoutMs,
          });
        }) satisfies PublicLookup,
      } : {}),
      phone: {
        ...config.phone,
        callsDir: config.phone.callsDir ?? (config.dbPath === ':memory:' ? undefined : join(dirname(resolve(config.dbPath)), 'calls')),
        summarizeCall: (async (plan, transcript) => {
          const modelName = config.router.provider === 'auto' ? 'dashscope' : config.router.provider;
          const model = ctx.models.get(modelName) ?? ctx.models.get('dashscope') ?? ctx.models.get('deepseek');
          if (!model || !transcript.length) return null;
          const lines = transcript.map((x) => `[${x.t.toFixed(1)}s] ${x.role}: ${x.text}`).join('\n');
          const raw = await model.chat(
            config.router.model,
            [
              {
                role: 'system',
                content: '请根据通话逐句记录输出严格 JSON：{"summary":"一句话核心结论","outcome":"结果分类","conditions":"违约金/合约/验证码等限制条件（无则空字符串）","key_facts":["核实到的关键事实"],"next_step":"给机主的明确下一步"}。只依据对话原话，严禁编造数字或承诺。',
              },
              { role: 'user', content: JSON.stringify({ plan, transcript: lines }) },
            ],
            { json: true, timeoutMs: 25_000, noThinking: true },
          );
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          if (typeof parsed?.summary !== 'string' || !parsed.summary.trim()) return null;
          return {
            summary: parsed.summary.trim(),
            outcome: typeof parsed.outcome === 'string' && parsed.outcome.trim() ? parsed.outcome.trim() : undefined,
            conditions: typeof parsed.conditions === 'string' && parsed.conditions.trim() ? parsed.conditions.trim() : undefined,
            key_facts: Array.isArray(parsed.key_facts) ? parsed.key_facts.filter((v): v is string => typeof v === 'string' && v.trim().length > 0) : undefined,
            next_step: typeof parsed.next_step === 'string' && parsed.next_step.trim() ? parsed.next_step.trim() : undefined,
          };
        }) satisfies PortalCallSummarizer,
      },
      mobile: { ...config.mobile, model: config.mobile.model || config.worker.model },
      ...(computer ? { computer: { computer, workbenchUrl: () => (workbench.url ? `${workbench.url}/computer` : undefined) } } : {}),
      orchestratePlanner,
      getRuntimeHealth: () => getRuntimeHealth(),
    }),
  ];
  // 后注册的同名插件覆盖先注册的，测试可以传入自己的 mock
  let logSink: (m: string) => void = () => {};
  for (const p of [...defaults, ...(opts.plugins ?? [])]) await ctx.use(p);

  // 渠道：auto = 控制台 + 已绑定的微信；也可写成 "console+weixin" 这样的组合
  let channelName = config.channel;
  if (channelName === 'auto') channelName = ctx.channels.has('weixin') ? 'console+weixin' : 'console';
  if (channelName.includes('+')) {
    const members = channelName.split('+').map((n) => ctx.require(ctx.channels, n.trim(), '消息渠道'));
    ctx.channels.set(channelName, new CompositeChannel(members));
  }
  config = { ...config, channel: channelName };

  let routerName = 'custom';
  if (!ctx.router) {
    const p = config.router.provider === 'auto' ? (ctx.models.has('dashscope') ? 'dashscope' : 'keyword') : config.router.provider;
    if (p === 'keyword' || p === 'mock') {
      ctx.router = new KeywordRouter();
      routerName = '离线规则版';
    } else {
      // Router 的原始输出按行追加到 data/router.log（JSONL），排查分派问题时看它
      const traceFile = config.dbPath === ':memory:' ? undefined : join(dirname(resolve(config.dbPath)), 'router.log');
      const trace = traceFile
        ? (t: unknown) => {
            try {
              appendFileSync(traceFile, `${JSON.stringify(t)}\n`);
            } catch {
              /* 日志写不进去不影响分派 */
            }
          }
        : undefined;
      ctx.router = new LlmRouter(ctx.require(ctx.models, p, '模型提供方（检查 API key 环境变量）'), config.router.model, trace);
      routerName = `${p}/${config.router.model}`;
    }
  }

  const store = new Store(config.dbPath, now);
  const control = new ControlService(ctx, store, config, now);
  getRuntimeHealth = () => control.health.snapshotForRouter({ mobileEnabled: config.mobile.enabled, computerEnabled: config.computer.enabled });
  logSink = (m) => control.log(m);
  const ingestor = new Ingestor([...ctx.harnesses.values()], control.context, (e) => control.ingest(e), {
    ownerId: config.owner.id,
    idleMinutes: config.context.idleMinutes,
    batchLimit: config.context.batchLimit,
    maxRecordChars: config.context.maxRecordChars,
    maxToolChars: config.context.maxToolChars,
    log: (m) => control.log(m),
    now,
  });
  const watchdog = new Watchdog(control, store, config.watchdog, now);
  return {
    now,
    config,
    ctx,
    store,
    control,
    ingestor,
    watchdog,
    routerName,
    computer,
    workbench,
    async close() {
      await control.idle();
      await control.cases.idle();
      await defaultPortalRealtimeRegistry.closeAll('app_close');
      control.closeLiveTimers();
      computer?.close();
      await ctx.dispose();
      store.close();
    },
  };
}
