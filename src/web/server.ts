import { labTaskOrigin, labTaskWait } from './lab-status.ts';
import { taskDisplaySql } from '../control/store.ts';
// 网页界面：聊天（向 Router 提问）、待审批事项、任务、已接入的 harness 会话。只监听 127.0.0.1。
// 本机直连是管理员；其余请求凭邀请码登录后按访客处理，只能进自己的工作台会话（见 auth.ts）。
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomUUID, randomBytes } from 'node:crypto';
import type { App } from '../app.ts';
import { looksLikePrivateIdentity, privateInputNotice } from '../private/inbox.ts';
import type { OutboundMessage } from '../core/plugin.ts';
import { LocalLab, type WakeResult } from './lab.ts';
import { TaskTraces } from './tasks.ts';
import { WebAuth } from './auth.ts';
import { ComputerPage } from './computer.ts';
import { LiveWorkbench, type LivePageOptions } from './live.ts';
import { rejectUpgrade } from './live-ws.ts';
import { newRequestId } from '../control/trace.ts';

const HTML = readFileSync(new URL('./index.html', import.meta.url), 'utf8');

export function serverInfoPath(dbPath: string): string {
  return resolve(dirname(resolve(dbPath)), 'server.json');
}

/**
 * server.json 在册且记录的服务进程还活着，但 HTTP 探测可能失败（例如历史回灌占住事件循环数秒）。
 * 命令行据此区分“服务没开”和“服务在跑但暂时无响应”，后者不能静默走本地直连路径。
 */
export function recordedServerAlive(dbPath: string): boolean {
  try {
    const info = JSON.parse(readFileSync(serverInfoPath(dbPath), 'utf8'));
    if (typeof info.pid !== 'number' || !Number.isInteger(info.pid) || info.pid <= 0) return false;
    try { process.kill(info.pid, 0); return true; }
    catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; /* 进程存在但属其他用户 */ }
  } catch { return false; }
}

function weixinStatus(app: App): { bound: boolean; status?: string; lastPollAt?: string; lastError?: string } {
  const w = app.ctx.sources.get('weixin') as any;
  return w ? { bound: !!w.bound, status: w.status, lastPollAt: w.lastPollAt, lastError: w.lastError } : { bound: false };
}

export function startWeb(app: App, port: number, opts: {captureScreen?:()=>Promise<Buffer>;wakeScreen?:()=>Promise<WakeResult>;deviceBusy?:()=>boolean;live?:LivePageOptions;transcribe?:(audio:Buffer,mimeType:string)=>Promise<string>;polish?:(rawText:string)=>Promise<string>;describeImage?:(image:Buffer,mimeType:string,prompt?:string)=>Promise<string>} = {}): Promise<{ url: string; adminToken: string; publicUrl?: string; close(): void }> {
  const { control, store } = app;
  const lab=new LocalLab(app,opts.captureScreen,opts.deviceBusy,opts.transcribe,opts.polish,opts.describeImage,opts.wakeScreen);
  const liveWorkbench=new LiveWorkbench(app,{captureScreen:opts.captureScreen,...opts.live});
  const taskTraces=new TaskTraces(app);
  const adminToken=randomBytes(32).toString('base64url'); // 每次启动换一个，只写进 0600 的 data/server.json 给本机命令行用
  const gatewaySockets=new WeakSet<Socket>(); // 公网入口上的连接：只来自网关
  const auth=new WebAuth(control.access,{localAdmin:app.config.web.localAdmin,adminToken,viaGateway:(req)=>gatewaySockets.has(req.socket)});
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

  const handler = async (req: IncomingMessage, res: ServerResponse) => {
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
      if(await liveWorkbench.handle(req,res,url))return;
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
        const requestId = newRequestId();
        res.setHeader('x-pa-request-id', requestId);
        push('me', { type: 'text', text, requestId });
        json(res, 202, { ok: true, requestId });
        await control.ingest({ source: 'web', externalId: randomUUID(), ownerId: app.config.owner.id, kind: 'dm', senderId: app.config.owner.id, text: text.trim(), requestId });
        await control.idle();
        return;
      }
      // 同步问答：发出问题，等 Router / Worker 处理完，把这期间产生的消息一起返回（命令行 `pa ask` 用）
      if (req.method === 'POST' && url.pathname === '/api/ask') {
        const { text } = await body(req);
        if (!text?.trim()) return json(res, 400, { error: 'empty' });
        if (looksLikePrivateIdentity(text)) return json(res, 400, {error: privateInputNotice});
        const requestId = newRequestId();
        res.setHeader('x-pa-request-id', requestId);
        push('me', { type: 'text', text, requestId });
        const got: OutboundMessage[] = [];
        const off = control.onMessage((_o, m) => void got.push(m));
        try {
          await control.ingest({ source: 'cli', externalId: randomUUID(), ownerId: app.config.owner.id, kind: 'dm', senderId: app.config.owner.id, text: text.trim(), requestId });
          await control.idle();
        } finally {
          off();
        }
        return json(res, 200, { requestId, messages: got });
      }
      if (req.method === 'POST' && url.pathname === '/api/approval') {
        const { approvalId, approve } = await body(req);
        if(typeof approvalId!=='string'||typeof approve!=='boolean')return json(res,400,{error:'需要明确的审批决定'});
        const approval=store.getApproval(approvalId);
        const task=approval&&store.getTask(approval.task_id);
        if(task&&(labTaskOrigin(app,task.id)?.source.startsWith('lab:')||labTaskWait(app,task)?.requiresPreview))
          return json(res,409,{error:'请在原对话核对本次操作并决定。'});
        const r = await control.command(app.config.owner.id, { type: 'approval', approvalId, approve, cmdId: randomUUID() });
        json(res, 200, r);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/answer') {
        const { taskId, text } = await body(req);
        if(typeof taskId!=='string'||typeof text!=='string')return json(res,400,{error:'回复无效'});
        if(labTaskOrigin(app,taskId)?.source.startsWith('lab:'))return json(res,409,{error:'请回原对话确认当前问题。'});
        return json(res, 200, await control.command(app.config.owner.id, { type: 'answer', taskId, text, cmdId: randomUUID() }));
      }
      if (req.method === 'POST' && url.pathname === '/api/cancel') {
        const { taskId } = await body(req);
        return json(res, 200, await control.command(app.config.owner.id, { type: 'cancel', taskId, cmdId: randomUUID() }));
      }
      // 吊销邀请码（仅管理员）：登录立即失效，并取消该访客名下还在执行/排队的任务。
      if (req.method === 'POST' && url.pathname === '/api/invite/revoke') {
        const { id } = await body(req);
        if (typeof id !== 'string' || !id.trim()) return json(res, 400, { error: '缺少邀请 ID' });
        return json(res, 200, await control.revokeInvite(id.trim()));
      }
      if (url.pathname === '/api/state') {
        const tasks = store.db.prepare(`SELECT id,title,kind,state,${taskDisplaySql} AS displayState,waiting_for,result,updated_at FROM tasks WHERE owner_id=? ORDER BY updated_at DESC LIMIT 30`).all(app.config.owner.id);
        const approvals = store.db.prepare("SELECT id, task_id, summary, expires_at FROM approvals WHERE state='pending' AND owner_id=? AND expires_at>=? ORDER BY rowid DESC").all(app.config.owner.id,app.now().toISOString()).map(row=>{
          const task=store.getTask(String(row.task_id));
          const source=task&&labTaskOrigin(app,task.id)?.source;
          return {...row,original:source?.startsWith('lab:')?'lab':task&&labTaskWait(app,task)?.requiresPreview?'channel':undefined};
        });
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
      if (url.pathname === '/api/preferences' && req.method === 'GET') {
        return json(res, 200, {
          path: control.preferences.path ?? null,
          content: control.preferences.loadRaw(),
          editable: Boolean(control.preferences.path),
        });
      }
      if (url.pathname === '/api/preferences' && req.method === 'PUT') {
        const data = await body(req);
        if (typeof data?.content !== 'string') return json(res, 400, { error: 'content 必须是字符串' });
        try {
          const content = control.preferences.save(data.content);
          return json(res, 200, { ok: true, content });
        } catch (err) {
          return json(res, 400, { error: (err as Error).message });
        }
      }
      json(res, 404, { error: 'not found' });
    } catch (err) {
      if (!res.headersSent) json(res, 500, { error: (err as Error).message });
    }
  };
  const server = createServer(handler);
  server.on('upgrade', (req, socket, head) => {
    let url: URL;
    try { url = new URL(req.url ?? '/', 'http://localhost'); }
    catch { return rejectUpgrade(socket, 400, 'Bad Request'); }
    const principal = auth.principal(req);
    if (!principal || principal.role !== 'admin') return rejectUpgrade(socket, 403, 'Forbidden');
    if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) return rejectUpgrade(socket, 403, 'Forbidden');
    if (!liveWorkbench.handleUpgrade(req, socket, head, url)) rejectUpgrade(socket, 404, 'Not Found');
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
      const gateway=startGatewayListener(app,handler,gatewaySockets);
      void gateway.ready.then((publicUrl)=>done({ url, adminToken, publicUrl, close: () => {liveWorkbench.close();gateway.close();server.closeAllConnections();server.close();} }));
    });
  });
}

const GATEWAY_RETRY_MS = 60_000;

/**
 * 公网入口（web.public）：只给网关用的第二个监听，通常绑在本机的 tailnet 地址上。
 * - 连接来源不在 allowFrom 里就直接断开，不读请求。
 * - 从这里进来的请求永远不是管理员（见 WebAuth.viaGateway）。
 * - 监听地址暂时不可用（例如 Tailscale 还没连上）时不影响本机服务，每分钟重试。
 */
function startGatewayListener(app: App, handler: (req: IncomingMessage, res: ServerResponse) => unknown, sockets: WeakSet<Socket>) {
  const cfg = app.config.web.public as unknown;
  const off = { ready: Promise.resolve(undefined), close() {} };
  if (cfg === undefined) return off;
  // 配置写错时只是不开公网入口，本机界面照常；绝不因为它让整个 PA 退出。
  const c = cfg as { host?: unknown; port?: unknown; allowFrom?: unknown };
  const problem = typeof c.host !== 'string' || !c.host.trim() || ['0.0.0.0', '::'].includes(c.host.trim()) ? 'host 要写成本机的一个具体地址（通常是 tailnet 地址）'
    : !Number.isInteger(c.port) || (c.port as number) < 0 || (c.port as number) > 65535 ? 'port 要写成 1–65535 的整数（0 表示随机端口，只用于测试）'
    : !Array.isArray(c.allowFrom) || !c.allowFrom.every((a) => typeof a === 'string') ? 'allowFrom 要写成地址列表'
    : undefined;
  if (problem) { app.control.warn(`web.public 配置有误，公网入口不开：${problem}`); return off; }
  const host = (c.host as string).trim(), port = c.port as number;
  const allow = new Set((c.allowFrom as string[]).map((a) => a.trim()).filter(Boolean));
  if (!allow.size) {
    app.control.warn('web.public 没有配置 allowFrom，公网入口不开');
    return off;
  }
  const server = createServer(handler);
  // 监听之后的错误（例如文件句柄用尽）只记日志，不让进程退出。
  const runtimeError = (err: Error) => app.control.warn(`公网入口出错：${(err as NodeJS.ErrnoException).code ?? err.message}`);
  server.on('connection', (socket: Socket) => {
    const from = (socket.remoteAddress ?? '').replace(/^::ffff:/, '');
    if (!allow.has(from)) { socket.destroy(); return; }
    sockets.add(socket);
  });
  let closed = false, timer: NodeJS.Timeout | undefined, first = true;
  let settle!: (url: string | undefined) => void;
  const ready = new Promise<string | undefined>((r) => (settle = r));
  const attempt = () => {
    if (closed) return;
    const onError = (err: Error) => {
      server.off('listening', onListening);
      app.control.warn(`公网入口监听 ${host}:${port} 失败（${(err as NodeJS.ErrnoException).code ?? err.message}），${GATEWAY_RETRY_MS / 1000} 秒后重试`);
      if (first) { first = false; settle(undefined); }
      timer = setTimeout(attempt, GATEWAY_RETRY_MS);
    };
    const onListening = () => {
      server.off('error', onError);
      server.on('error', runtimeError);
      const url = `http://${host.includes(':') ? `[${host}]` : host}:${(server.address() as { port: number }).port}`;
      app.control.log(`公网入口已监听 ${url}，只接受 ${[...allow].join('、')}`);
      if (first) { first = false; settle(url); }
    };
    server.once('error', onError);
    server.once('listening', onListening);
    try { server.listen(port, host); } catch (err) { server.off('error', onError); onError(err as Error); }
  };
  try { attempt(); } catch (err) { app.control.warn(`公网入口没有打开：${(err as Error).message}`); return off; }
  return { ready, close() { closed = true; if (timer) clearTimeout(timer); server.closeAllConnections(); server.close(); } };
}
