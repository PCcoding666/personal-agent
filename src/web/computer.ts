// 工作台的「云电脑」页：实时桌面、控制模式切换、当前任务的步骤和截图。
// 页面只和本机工作台通信；访问令牌留在服务端，由这里转发到云电脑。
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ComputerUnreachable, type ComputerLike } from '../computer/remote.ts';
import type { Task } from '../core/types.ts';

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

/**
 * 只接受发给本机地址、并且（带 Origin 时）来自本页面自己的请求。
 * Host 检查挡 DNS 重绑定：别的域名解析到 127.0.0.1 后，页面虽然和我们「同源」，Host 却是它的域名。
 * Origin 检查挡别的网站直接向本机端口发请求。
 */
export function localRequest(req: IncomingMessage): boolean {
  const host = req.headers.host ?? '';
  if (!/^(?:127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(host)) return false;
  const origin = req.headers.origin;
  return !origin || origin === `http://${host}`;
}

/** 页面需要的本机任务系统能力：把直接在页面上做的回答和停止，转给拥有这个云端任务的本机任务。 */
export interface LocalTasks {
  ownerId: string;
  activeTasks(ownerId: string): Task[];
  command(ownerId: string, cmd: { type: 'answer'; taskId: string; text: string; cmdId: string } | { type: 'cancel'; taskId: string; cmdId: string }): Promise<unknown>;
  idle(): Promise<void>;
}

export class ComputerPage {
  private computer?: ComputerLike;
  private tasks?: LocalTasks;
  constructor(computer?: ComputerLike, tasks?: LocalTasks) {
    this.computer = computer;
    this.tasks = tasks;
  }

  /** 这个云端任务是不是某个本机任务提交的。 */
  private owner(runId: string): Task | undefined {
    return this.tasks?.activeTasks(this.tasks.ownerId).find((t) => t.kind === 'computer_task' && (t.checkpoint as { runId?: string } | undefined)?.runId === runId);
  }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const page = url.pathname === '/computer';
    if (!page && !url.pathname.startsWith('/api/computer/')) return false;
    // 页面不允许被别的网站嵌进去（点击劫持），接口的答复也不给跨源读取。
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('cross-origin-resource-policy', 'same-origin');
    if (!localRequest(req)) {
      json(res, 403, { error: '仅允许本机同源访问' });
      return true;
    }
    if (page) {
      if (req.method !== 'GET') return false;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(HTML);
      return true;
    }
    const computer = this.computer;
    if (!computer) {
      json(res, 200, { enabled: false });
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
        // 这个云端任务如果是本机任务提交的，回答和停止要经过本机任务系统：
        // 直接改云端的话，本机任务还停在「等你回答」，结论回不到对话里。
        const local = this.owner(id);
        if (action === 'stop' && req.method === 'POST') {
          if (local && this.tasks) {
            await this.tasks.command(this.tasks.ownerId, { type: 'cancel', taskId: local.id, cmdId: randomUUID() });
            const run = await client.run(id);
            json(res, 200, { run, confirmed: ['stopped', 'done', 'failed', 'interrupted'].includes(run.status) });
          } else json(res, 200, await client.stop(id));
          return true;
        }
        if (action === 'answer' && req.method === 'POST') {
          const input=await readJson(req);
          const text = String(input.text ?? '').trim();
          if(!text){json(res,400,{error:'回答不能为空'});return true;}
          const current=await client.run(id);
          if(!current.question||current.status!=='waiting_user'||current.question!==input.question||current.steps!==input.steps||
            (local&&(local.checkpoint as {question?:string})?.question!==current.question)){
            json(res,409,{error:'当前问题已变化，请核对后再回答。'});return true;
          }
          if (local && this.tasks) {
            await this.tasks.command(this.tasks.ownerId, { type: 'answer', taskId: local.id, text, cmdId: randomUUID() });
            await this.tasks.idle();
            json(res, 200, { run: await client.run(id) });
          } else json(res, 200, { run: await client.answer(id, text) });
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
