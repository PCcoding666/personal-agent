// 云电脑常驻服务的 HTTP 接口。只监听本机，调用方经 SSH 隧道访问，每个请求都要带访问令牌。
//
//   GET  /health                         状态：控制权、当前任务、浏览器和桌面助手是否可用
//   POST /runs {goal,…}                  提交任务（带幂等键时重复提交返回同一个）
//   GET  /runs  ·  GET /runs/:id         列表 / 单个任务
//   GET  /runs/:id/events?after=&wait=   增量轨迹，wait 秒内没有新内容才返回（长轮询）
//   GET  /runs/:id/shots/:name           某一步的截图
//   POST /runs/:id/stop                  停止，答复里的 confirmed 表示 Agent 是否已确认停下
//   POST /runs/:id/answer {text}         回答 Agent 的提问
//   GET  /control  ·  POST /control {mode}  查看 / 切换「云端接管（agent）」和「手动接管（human）」
//   GET  /screenshot                     当前画面（手动接管期间不截图）
//   GET  /desktop                        实时画面的连接信息（noVNC 端口和 VNC 密码）
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createReadStream, readFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { ControlError, type Control } from './control.ts';
import type { RunStore } from './runs.ts';
import { RequestError, type ComputerService } from './service.ts';
import type { ControlMode, DaemonConfig, SubmitRequest } from './types.ts';

export interface DaemonDeps {
  config: DaemonConfig;
  token: string;
  service: ComputerService;
  store: RunStore;
  control: Control;
  /** VNC 密码：只经这个带令牌的接口交给观看端 */
  vncPassword?: string;
  /** 健康检查里附带的探测 */
  probes?: { desk?: () => Promise<boolean>; modelReady?: () => string | true };
  startedAt?: number;
}

function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readBody(req: IncomingMessage, limit = 1_000_000): Promise<any> {
  return new Promise((done, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (d: Buffer) => {
      size += d.length;
      if (size > limit) {
        reject(new RequestError(413, '请求太大'));
        req.destroy();
      } else chunks.push(d);
    });
    req.on('end', () => {
      try {
        done(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(new RequestError(400, '请求不是合法的 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function memory(): { totalMb: number; availableMb: number } | undefined {
  try {
    const info = readFileSync('/proc/meminfo', 'utf8');
    const kb = (key: string) => Number(info.match(new RegExp(`^${key}:\\s+(\\d+)`, 'm'))?.[1] ?? 0);
    return { totalMb: Math.round(kb('MemTotal') / 1024), availableMb: Math.round(kb('MemAvailable') / 1024) };
  } catch {
    return undefined;
  }
}

export function createDaemon(deps: DaemonDeps): Server {
  const { config, service, store, control } = deps;
  const startedAt = deps.startedAt ?? Date.now();
  const json = (res: ServerResponse, code: number, body: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  return createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    try {
      const given = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      if (!given || !sameToken(given, deps.token)) return json(res, 401, { error: '访问令牌不对' });

      if (req.method === 'GET' && path === '/health') {
        const model = deps.probes?.modelReady?.() ?? true;
        let browser: string | true = true;
        try {
          await service.getBrowser();
        } catch (e) {
          browser = (e as Error).message;
        }
        return json(res, 200, {
          ok: true,
          name: 'pa-computer',
          uptimeSec: Math.round((Date.now() - startedAt) / 1000),
          control: control.get(),
          activeRun: service.activeRun ?? null,
          queued: store.queued().length,
          browser: browser === true ? { ok: true } : { ok: false, error: browser },
          desk: { ok: (await deps.probes?.desk?.()) ?? true },
          model: { name: config.model.provider === 'script' ? '固定脚本（不调模型）' : config.model.model, vision: config.model.provider !== 'script' && config.model.vision, ...(model === true ? { ready: true } : { ready: false, error: model }) },
          vncPort: config.vnc.port,
          memory: memory(),
        });
      }

      if (path === '/runs') {
        if (req.method === 'POST') {
          const { run, created } = service.submit((await readBody(req)) as SubmitRequest);
          return json(res, created ? 202 : 200, { run, created });
        }
        if (req.method === 'GET') return json(res, 200, { runs: store.list(Math.min(100, Number(url.searchParams.get('limit')) || 20)) });
      }

      const m = path.match(/^\/runs\/(run_[0-9a-f]+)(?:\/(events|stop|answer|shots\/(\d{4}\.jpg)))?$/);
      if (m) {
        const [, id, action, shot] = m;
        const run = store.get(id);
        if (!run) return json(res, 404, { error: '没有这个任务' });
        if (!action && req.method === 'GET') return json(res, 200, { run });
        if (action === 'events' && req.method === 'GET') {
          const after = Math.max(0, Number(url.searchParams.get('after')) || 0);
          const wait = Math.min(30, Math.max(0, Number(url.searchParams.get('wait')) || 0));
          const status = run.status;
          if (wait && !store.eventsAfter(id, after).length && store.get(id)!.status === status) await store.waitForChange(id, wait * 1000);
          return json(res, 200, { run: store.get(id), events: store.eventsAfter(id, after) });
        }
        if (action === 'stop' && req.method === 'POST') return json(res, 200, await service.stop(id));
        if (action === 'answer' && req.method === 'POST') return json(res, 200, { run: service.answer(id, String((await readBody(req)).text ?? '')) });
        if (shot && req.method === 'GET') {
          const file = store.shotPath(id, shot);
          if (!file) return json(res, 404, { error: '没有这张截图' });
          res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=86400' });
          return void createReadStream(file).pipe(res);
        }
      }

      if (path === '/control') {
        if (req.method === 'GET') return json(res, 200, { control: control.get() });
        if (req.method === 'POST') {
          const mode = (await readBody(req)).mode as ControlMode;
          return json(res, 200, { control: await service.setControl(mode) });
        }
      }

      if (req.method === 'GET' && path === '/desktop') return json(res, 200, { vncPort: config.vnc.port, password: deps.vncPassword ?? '' });

      if (req.method === 'GET' && path === '/screenshot') {
        const c = control.get();
        if (c.mode !== 'agent' || c.switching) return json(res, 409, { error: '手动接管期间不截图' });
        const image = await (await service.getBrowser()).screenshot();
        res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store' });
        return void res.end(image);
      }

      json(res, 404, { error: '没有这个接口' });
    } catch (error) {
      if (res.headersSent) return void res.end();
      if (error instanceof RequestError) return json(res, error.status, { error: error.message });
      if (error instanceof ControlError) return json(res, 409, { error: error.message, control: control.get() });
      json(res, 500, { error: (error as Error).message });
    }
  });
}
