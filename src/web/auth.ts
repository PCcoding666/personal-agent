// 网页入口的身份判定。
// 本机直连（回环地址、Host 是 127.0.0.1/localhost、没有任何代理转发头）视为管理员，沿用原来的用法；
// 其余请求必须带邀请码换来的登录 cookie，按访客处理。
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Access, Principal } from '../control/access.ts';

const COOKIE = 'pa_session';
// 反向代理、隧道和 CDN 会加的头。出现任何一个，这条请求就不是本机直连。
const PROXY_HEADER = /^(?:x[-_]forwarded|x[-_]original|x[-_]real[-_]ip|x[-_]client[-_]ip|x[-_]cluster[-_]client[-_]ip|x[-_]envoy|forwarded$|via$|cf-|cdn-loop$|true-client-ip$|fly-|tailscale-)/i;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const WINDOW_MS = 10 * 60_000;
const MAX_FAILS_PER_CLIENT = 5;

const json = (res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(value));
};

const LOGIN_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>PA · 登录</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f5f2;color:#1c1b19;font:15px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif}
@media(prefers-color-scheme:dark){body{background:#161615;color:#ecebe7}input{background:#232321;color:inherit;border-color:#3a3936}}
form{width:min(340px,calc(100vw - 32px))}h1{font-size:20px;margin:0 0 4px}p{margin:0 0 20px;opacity:.65}
input{width:100%;box-sizing:border-box;padding:11px 12px;border:1px solid #d5d3cd;border-radius:10px;font:inherit;letter-spacing:.04em}
button{margin-top:12px;width:100%;padding:11px;border:0;border-radius:10px;background:#1c1b19;color:#fff;font:inherit;cursor:pointer}
@media(prefers-color-scheme:dark){button{background:#ecebe7;color:#161615}}#error{min-height:1.6em;margin-top:10px;color:#c2412d}</style></head>
<body><form id="f"><h1>Personal Agent</h1><p>输入邀请码进入工作台。</p>
<input id="code" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="pa-xxxxx-xxxxx-xxxxx-xxxxx" aria-label="邀请码" required>
<button>进入</button><div id="error" role="alert"></div></form>
<script>document.getElementById('f').onsubmit=async e=>{e.preventDefault();const err=document.getElementById('error');err.textContent='';
try{const r=await fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({code:document.getElementById('code').value})});
if(r.ok){location.href='/lab';return;}err.textContent=(await r.json()).error||'登录未成功';}catch{err.textContent='网络连接未成功，请重试';}};</script></body></html>`;

function cookie(req: IncomingMessage): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === COOKIE) return part.slice(at + 1).trim();
  }
  return undefined;
}

export class WebAuth {
  private access: Access;
  private now: () => number;
  private fails = new Map<string, number[]>();
  private localAdmin: boolean;
  private adminToken?: Buffer;
  private viaGateway: (req: IncomingMessage) => boolean;
  constructor(access: Access, opts: { localAdmin?: unknown; adminToken?: string; now?: () => number; viaGateway?: (req: IncomingMessage) => boolean } = {}) {
    this.access = access;
    this.viaGateway = opts.viaGateway ?? (() => false);
    // 只有没配置或明确为 true 才信任回环直连；写成 "false"、0 之类也按关闭处理。
    this.localAdmin = opts.localAdmin === undefined || opts.localAdmin === true;
    this.adminToken = opts.adminToken ? createHash('sha256').update(opts.adminToken).digest() : undefined;
    this.now = opts.now ?? (() => Date.now());
  }

  /**
   * 本机直连：回环地址进来、没有任何代理头、Host 只有一个且正是本服务监听的本机地址和端口。
   * 这只是尽力识别。服务只监听回环地址，所以经本机任何转发器进来的请求，对端也都是回环：
   * 不加转发头的转发器（ssh -R、frp 或 socat 的 TCP 转发、nginx stream 等）会让对方只要把 Host 写成
   * 本机地址就被当成本机。本机上有这类转发时，必须把 web.localAdmin 设为 false。
   */
  isLocal(req: IncomingMessage): boolean {
    if (this.viaGateway(req)) return false;
    if (!this.localAdmin || !LOOPBACK.has(req.socket.remoteAddress ?? '')) return false;
    if (Object.keys(req.headers).some((h) => PROXY_HEADER.test(h))) return false;
    const hosts = req.headersDistinct.host ?? [];
    const m = hosts.length === 1 ? /^(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)$/.exec(hosts[0]) : null;
    return !!m && Number(m[1]) === req.socket.localPort;
  }

  principal(req: IncomingMessage): Principal | undefined {
    if (this.isLocal(req)) return { role: 'admin' };
    // 公网入口上只认访客：管理员令牌、本机判定都不适用。
    if (this.viaGateway(req)) { const t = cookie(req), g = t ? this.access.guestByToken(t) : undefined; return g ? { role: 'guest', guest: g } : undefined; }
    // 本机命令行（pa ask / approve / status）带着服务写在 data/server.json 里的令牌来，localAdmin 关掉后也认。
    const presented = req.headers['x-pa-admin'];
    if (this.adminToken && typeof presented === 'string' && timingSafeEqual(createHash('sha256').update(presented).digest(), this.adminToken)) return { role: 'admin' };
    const token = cookie(req);
    const guest = token ? this.access.guestByToken(token) : undefined;
    return guest ? { role: 'guest', guest } : undefined;
  }

  /** 访客的写请求必须同源：浏览器带了 Origin 就要和访问的主机一致。 */
  sameOrigin(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (!origin) return true;
    const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '').split(',')[0].trim();
    try { return !!host && new URL(origin).host === host; } catch { return false; }
  }

  private client(req: IncomingMessage): string {
    // 公网入口只有网关连得进来，网关把 X-Forwarded-For 改写成真实来源，可以直接按它限流。
    if (this.viaGateway(req)) return `gw|${String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim()}`;
    return `${req.socket.remoteAddress ?? ''}|${String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim()}`;
  }

  private recent(key: string): number[] {
    const cutoff = this.now() - WINDOW_MS;
    const kept = (this.fails.get(key) ?? []).filter((t) => t > cutoff);
    if (kept.length) this.fails.set(key, kept); else this.fails.delete(key);
    return kept;
  }

  private throttled(req: IncomingMessage): boolean {
    // 只按来源限流：邀请码有约 100 位随机量，全局上限只会让别人能把所有访客挡在门外。
    return this.recent(this.client(req)).length >= MAX_FAILS_PER_CLIENT;
  }

  private failed(req: IncomingMessage): void {
    const key = this.client(req);
    this.fails.set(key, [...this.recent(key), this.now()]);
    if (this.fails.size > 5000) this.fails.clear();
  }

  /** 登录页和 /api/auth/*。返回 true 表示已处理。 */
  async handle(req: IncomingMessage, res: ServerResponse, url: URL, principal: Principal | undefined): Promise<boolean> {
    const path = url.pathname;
    if (path === '/login' && req.method === 'GET') {
      if (principal) { res.writeHead(302, { location: '/lab' }); res.end(); return true; }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer' });
      res.end(LOGIN_HTML);
      return true;
    }
    if (!path.startsWith('/api/auth/')) return false;
    if (path === '/api/auth/me' && req.method === 'GET') {
      if (!principal) json(res, 401, { error: '请先登录' });
      else json(res, 200, principal.role === 'admin' ? { role: 'admin' } : { role: 'guest', label: principal.guest.label, perms: principal.guest.perms });
      return true;
    }
    if (req.method !== 'POST') { json(res, 405, { error: '方法不支持' }); return true; }
    if (!this.sameOrigin(req)) { json(res, 403, { error: '请求来源无效' }); return true; }
    if (path === '/api/auth/logout') {
      const token = cookie(req);
      if (token) this.access.logout(token);
      json(res, 200, { ok: true }, { 'set-cookie': `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` });
      return true;
    }
    if (path === '/api/auth/login') {
      if (this.throttled(req)) { json(res, 429, { error: '尝试次数过多，请 10 分钟后再试' }); return true; }
      let text = '';
      for await (const chunk of req) { text += chunk; if (text.length > 2000) break; }
      let code: unknown;
      try { code = JSON.parse(text || '{}').code; } catch { /* 按无效邀请码处理 */ }
      const session = typeof code === 'string' ? this.access.login(code) : undefined;
      if (!session) { this.failed(req); json(res, 401, { error: '邀请码无效或已过期' }); return true; }
      const secure = this.viaGateway(req) || String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim() === 'https' ? '; Secure' : '';
      json(res, 200, { role: 'guest', label: session.guest.label, perms: session.guest.perms },
        { 'set-cookie': `${COOKIE}=${session.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${session.maxAgeSec}${secure}` });
      return true;
    }
    json(res, 404, { error: '接口不存在' });
    return true;
  }
}
