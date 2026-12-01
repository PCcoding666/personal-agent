// 工作台的「云电脑」页：实时桌面、控制模式切换、当前任务的步骤和截图。
// 页面只和本机工作台通信；访问令牌留在服务端，由这里转发到云电脑。
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ComputerUnreachable, type ComputerLike } from '../computer/remote.ts';

const HTML = readFileSync(new URL('./computer.html', import.meta.url), 'utf8');
const RUN = /^run_[0-9a-f]{6,40}$/;
const SHOT = /^\d{4}\.jpg$/;

const json = (res: ServerResponse, status: number, value: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
};

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((done) => {
    let text = '';
    req.on('data', (d) => {
      if (text.length < 20_000) text += d;
    });
    req.on('end', () => {
      try {
        const value = JSON.parse(text || '{}');
        done(value && typeof value === 'object' ? value : {});
      } catch {
        done({});
      }
    });
  });
}

/** 会改变云电脑状态的请求只接受本页面发出的：别的网站即使能打到本机端口，Origin 也对不上。 */
export function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true; // 命令行和同源的 GET 导航不带 Origin
  try {
    const o = new URL(origin);
    return o.host === req.headers.host && ['127.0.0.1', 'localhost', '[::1]'].includes(o.hostname);
  } catch {
    return false;
  }
}

export class ComputerPage {
  private computer?: ComputerLike;
  constructor(computer?: ComputerLike) {
    this.computer = computer;
  }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (req.method === 'GET' && url.pathname === '/computer') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(HTML);
      return true;
    }
    if (!url.pathname.startsWith('/api/computer/')) return false;
    const computer = this.computer;
    if (!computer) {
      json(res, 200, { enabled: false });
      return true;
    }
    if (req.method !== 'GET' && !sameOrigin(req)) {
      json(res, 403, { error: '这个请求不是从工作台页面发出的' });
      return true;
    }
    const path = url.pathname.slice('/api/computer/'.length);
    try {
      const client = await computer.client();
      if (req.method === 'GET' && path === 'state') {
        const [health, runs] = await Promise.all([client.health(), client.runs(12)]);
        json(res, 200, { enabled: true, reachable: true, name: computer.opts.name, health, runs, viewerUrl: await computer.viewerUrl(health.control.mode === 'agent') });
        return true;
      }
      if (req.method === 'POST' && path === 'control') {
        const mode = (await readJson(req)).mode;
        if (mode !== 'agent' && mode !== 'human') json(res, 400, { error: 'mode 只能是 agent 或 human' });
        else json(res, 200, { control: await client.setControl(mode) });
        return true;
      }
      const m = path.match(/^runs\/([^/]+)(?:\/(stop|answer|shots\/([^/]+)))?$/);
      if (m && RUN.test(m[1])) {
        const [, id, action, shot] = m;
        if (!action && req.method === 'GET') {
          json(res, 200, await client.events(id, Math.max(0, Number(url.searchParams.get('after')) || 0)));
          return true;
        }
        if (action === 'stop' && req.method === 'POST') {
          json(res, 200, await client.stop(id));
          return true;
        }
        if (action === 'answer' && req.method === 'POST') {
          json(res, 200, { run: await client.answer(id, String((await readJson(req)).text ?? '')) });
          return true;
        }
        if (shot && SHOT.test(shot) && req.method === 'GET') {
          const image = await client.shot(id, shot);
          res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=86400' });
          res.end(image);
          return true;
        }
      }
      json(res, 404, { error: 'not found' });
    } catch (e) {
      if (e instanceof ComputerUnreachable) json(res, 200, { enabled: true, reachable: false, name: computer.opts.name, error: e.message });
      else json(res, 502, { enabled: true, reachable: true, name: computer.opts.name, error: (e as Error).message });
    }
    return true;
  }
}
