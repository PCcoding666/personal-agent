// 组装：按配置注册插件，构建控制服务、Router、采集器、Watchdog。
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { PluginContext, type Plugin } from './core/plugin.ts';
import type { AppConfig } from './core/config.ts';
import { Store, type Clock } from './control/store.ts';
import { ControlService } from './control/service.ts';
import { KeywordRouter, LlmRouter } from './router/router.ts';
import { Watchdog } from './watchdog/watchdog.ts';
import { Ingestor } from './context/ingest.ts';
import { dashscopePlugin, deepseekPlugin, mockModelPlugin } from './plugins/models/index.ts';
import { consoleChannelPlugin } from './plugins/channels/index.ts';
import { harnessPlugin } from './plugins/harness/index.ts';
import { runnersPlugin } from './plugins/runners/index.ts';
import { builtinWorkerPlugin } from './plugins/workers/builtin.ts';
import { qwenRunnerPlugin } from './plugins/runners/qwen.ts';

export interface App {
  config: AppConfig;
  ctx: PluginContext;
  store: Store;
  control: ControlService;
  ingestor: Ingestor;
  watchdog: Watchdog;
  routerName: string;
  close(): Promise<void>;
}

export async function createApp(config: AppConfig, opts: { plugins?: Plugin[]; now?: Clock } = {}): Promise<App> {
  const now = opts.now ?? (() => new Date());
  if (config.dbPath !== ':memory:') mkdirSync(dirname(resolve(config.dbPath)), { recursive: true });

  const ctx = new PluginContext();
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
    builtinWorkerPlugin({
      defaultCwd: config.defaultCwd,
      handoffDir: config.dbPath === ':memory:' ? join(process.cwd(), 'data', 'handoffs') : join(dirname(resolve(config.dbPath)), 'handoffs'),
    }),
  ];
  // 后注册的同名插件覆盖先注册的，测试可以传入自己的 mock
  for (const p of [...defaults, ...(opts.plugins ?? [])]) await ctx.use(p);

  let routerName = 'custom';
  if (!ctx.router) {
    const p = config.router.provider === 'auto' ? (ctx.models.has('dashscope') ? 'dashscope' : 'keyword') : config.router.provider;
    if (p === 'keyword' || p === 'mock') {
      ctx.router = new KeywordRouter();
      routerName = '离线规则版';
    } else {
      ctx.router = new LlmRouter(ctx.require(ctx.models, p, '模型提供方（检查 API key 环境变量）'), config.router.model);
      routerName = `${p}/${config.router.model}`;
    }
  }

  const store = new Store(config.dbPath, now);
  const control = new ControlService(ctx, store, config, now);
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
    config,
    ctx,
    store,
    control,
    ingestor,
    watchdog,
    routerName,
    async close() {
      await control.idle();
      await ctx.dispose();
      store.close();
    },
  };
}
