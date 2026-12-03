// 网页界面：聊天（向 Router 提问）、待审批事项、任务、已接入的 harness 会话。只监听 127.0.0.1。
// 本机直连是管理员；其余请求凭邀请码登录后按访客处理，只能进自己的工作台会话（见 auth.ts）。
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomUUID, randomBytes } from 'node:crypto';
import type { App } from '../app.ts';
import { looksLikePrivateIdentity, privateInputNotice } from '../private/inbox.ts';
import type { OutboundMessage } from '../core/plugin.ts';
import { LocalLab } from './lab.ts';
import { TaskTraces } from './tasks.ts';
import { WebAuth } from './auth.ts';
import { ComputerPage } from './computer.ts';

const HTML = readFileSync(new URL('./index.html', import.meta.url), 'utf8');

export function serverInfoPath(dbPath: string): string {
  return resolve(dirname(resolve(dbPath)), 'server.json');
}

function weixinStatus(app: App): { bound: boolean; status?: string; lastPollAt?: string; lastError?: string } {
  const w = app.ctx.sources.get('weixin') as any;
  return w ? { bound: !!w.bound, status: w.status, lastPollAt: w.lastPollAt, lastError: w.lastError } : { bound: false };
}

export function startWeb(app: App, port: number, opts: {captureScreen?:()=>Promise<Buffer>;deviceBusy?:()=>boolean} = {}): Promise<{ url: string; adminToken: string; close(): void }> {
  const { control, store } = app;
  const lab=new LocalLab(app,opts.captureScreen,opts.deviceBusy);
  const taskTraces=new TaskTraces(app);
  const adminToken=randomBytes(32).toString('base64url'); // 每次启动换一个，只写进 0600 的 data/server.json 给本机命令行用
  const auth=new WebAuth(control.access,{localAdmin:app.config.web.localAdmin,adminToken});
  const computerPage = new ComputerPage(app.computer, {
    ownerId: app.config.owner.id,
    activeTasks: (ownerId) => store.activeTasks(ownerId),
    command: (ownerId, cmd) => control.command(ownerId, cmd),
    idle: () => control.idle(),
  });
  const clients = new Set<ServerResponse>();
  const history: { at: string; from: 'me' | 'agent'; msg: OutboundMessage | { type: 'text'; text: string } }[] = [];
  const push = (from: 'me' | 'agent', msg: any) => {
    const item = { at: new Date().toISOString(), from, msg };
    history.push(item);
    if (history.length > 300) history.shift();
    for (const c of clients) c.write(`data: ${JSON.stringify(item)}\n\n`);
  };
  control.onMessage((_owner, msg) => push('agent', msg));

  const json = (res: ServerResponse, code: number, body: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  };
  const body = (req: IncomingMessage) =>
    new Promise<any>((resolve) => {
      let s = '';
      req.on('data', (d) => (s += d));
      req.on('end', () => {
        try {
          resolve(JSON.parse(s || '{}'));
        } catch {
          resolve({});
        }
      });
    });

  const server = createServer(async (req, res) => {
    try {
      // 地址解析放在 try 里：畸形的请求行（例如 "//["）不能让整个 PA 进程退出。
      let url: URL;
      try {
        url = new URL(req.url ?? '/', 'http://localhost');
      } catch {
        return json(res, 400, { error: 'bad request' });
      }
      const principal=auth.principal(req);
      if(await auth.handle(req,res,url,principal))return;
      if(!principal){
        if(req.method==='GET'&&!url.pathname.startsWith('/api/')){res.writeHead(302,{location:'/login'});res.end();return;}
        return json(res,401,{error:'请先登录'});
      }
      if(principal.role==='guest'){
        // 访客只能进工作台；任务轨迹、控制台和全局状态接口都只给管理员。
        if(req.method!=='GET'&&!auth.sameOrigin(req))return json(res,403,{error:'请求来源无效'});
        if(await lab.handle(req,res,url,principal))return;
        if(req.method==='GET'&&url.pathname==='/'){res.writeHead(302,{location:'/lab'});res.end();return;}
        if(req.method==='GET'&&url.pathname==='/api/search'&&principal.guest.perms.context)
          return json(res,200,control.context.recall(url.searchParams.get('q')??'',{limit:20}));
        return json(res,403,{error:'此功能仅限管理员'});
      }
      // 会改变状态的请求只接受本页面自己发出的：别的网站（或工作台里嵌的页面）即使能打到本机端口，Origin 也对不上。
      // 命令行不带 Origin，不受影响。
      if (req.method !== 'GET' && req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) return json(res, 403, { error: '仅允许本机同源访问' });
      if(await taskTraces.handle(req,res,url))return;
      if(await lab.handle(req,res,url,principal))return;
      // 云电脑页只给管理员：访客分支在上面已经返回。
      if (await computerPage.handle(req, res, url)) return;
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(302,{location:'/lab'});res.end();return;
      }
      if (req.method === 'GET' && url.pathname === '/console') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(HTML);
      }
      if (url.pathname === '/api/stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        for (const h of history) res.write(`data: ${JSON.stringify(h)}\n\n`);
        clients.add(res);
        req.on('close', () => clients.delete(res));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/chat') {
        const { text } = await body(req);
        if (!text?.trim()) return json(res, 400, { error: 'empty' });
        if (looksLikePrivateIdentity(text)) return json(res, 400, {error: privateInputNotice});
        push('me', { type: 'text', text });
        json(res, 202, { ok: true });
        await control.ingest({ source: 'web', externalId: randomUUID(), ownerId: app.config.owner.id, kind: 'dm', senderId: app.config.owner.id, text: text.trim() });
        await control.idle();
        return;
      }
      // 同步问答：发出问题，等 Router / Worker 处理完，把这期间产生的消息一起返回（命令行 `pa ask` 用）
      if (req.method === 'POST' && url.pathname === '/api/ask') {
        const { text } = await body(req);
        if (!text?.trim()) return json(res, 400, { error: 'empty' });
        if (looksLikePrivateIdentity(text)) return json(res, 400, {error: privateInputNotice});
        push('me', { type: 'text', text });
        const got: OutboundMessage[] = [];
        const off = control.onMessage((_o, m) => void got.push(m));
        try {
          await control.ingest({ source: 'cli', externalId: randomUUID(), ownerId: app.config.owner.id, kind: 'dm', senderId: app.config.owner.id, text: text.trim() });
          await control.idle();
        } finally {
          off();
        }
        return json(res, 200, { messages: got });
      }
      if (req.method === 'POST' && url.pathname === '/api/approval') {
        const { approvalId, approve } = await body(req);
        const r = await control.command(app.config.owner.id, { type: 'approval', approvalId, approve: !!approve, cmdId: randomUUID() });
        json(res, 200, r);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/answer') {
        const { taskId, text } = await body(req);
        return json(res, 200, await control.command(app.config.owner.id, { type: 'answer', taskId, text, cmdId: randomUUID() }));
      }
      if (req.method === 'POST' && url.pathname === '/api/cancel') {
        const { taskId } = await body(req);
        return json(res, 200, await control.command(app.config.owner.id, { type: 'cancel', taskId, cmdId: randomUUID() }));
      }
      if (url.pathname === '/api/state') {
        const tasks = store.db.prepare('SELECT id, title, kind, state, waiting_for, result, updated_at FROM tasks ORDER BY updated_at DESC LIMIT 30').all();
        const approvals = store.db.prepare("SELECT id, task_id, summary, expires_at FROM approvals WHERE state = 'pending' ORDER BY rowid DESC").all();
        return json(res, 200, {
          router: app.routerName,
          harnesses: control.context.stats(),
          runners: control.runnerOrder(), runnerLabels: control.runnerLabels(),
          active: app.ingestor.activeSessions(),
          sessions: control.context.recentSessions({ limit: 25 }),
          tasks,
          cases:control.cases.list(),
          approvals,
          weixin: weixinStatus(app),
        });
      }
      if (url.pathname === '/api/session') {
        const h = url.searchParams.get('harness') ?? '';
        const id = url.searchParams.get('id') ?? '';
        return json(res, 200, control.context.bundle(h, id, 60) ?? null);
      }
      if (url.pathname === '/api/search') {
        return json(res, 200, control.context.recall(url.searchParams.get('q') ?? '', { limit: 20 }));
      }
      json(res, 404, { error: 'not found' });
    } catch (err) {
      if (!res.headersSent) json(res, 500, { error: (err as Error).message });
    }
  });

  return new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const url = `http://127.0.0.1:${(server.address() as {port:number}).port}`;
      app.workbench.url = url;
      // 把实际地址写下来，pa ask / pa status 据此找到运行中的服务
      try {
        if (app.config.dbPath !== ':memory:') {
          mkdirSync(dirname(resolve(app.config.dbPath)), { recursive: true });
          const info=serverInfoPath(app.config.dbPath);
          writeFileSync(info, JSON.stringify({ url, pid: process.pid, startedAt: new Date().toISOString(), adminToken }), { mode: 0o600 });
          chmodSync(info, 0o600);
        }
      } catch {
        /* 写不了也不影响服务 */
      }
      done({ url, adminToken, close: () => {server.closeAllConnections();server.close();} });
    });
  });
}
