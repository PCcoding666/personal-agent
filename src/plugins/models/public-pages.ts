// Read public, anonymous HTTPS pages. Pin the connection to the checked IPv4 address.
import { resolve4, Resolver } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { get } from 'node:https';
import { PublicLookupError, publicStep, type PublicLookupTrace } from '../../core/public-lookup-trace.ts';

const reserved = new BlockList();
for (const cidr of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
]) {
  const [address, prefix] = cidr.split('/');
  reserved.addSubnet(address, Number(prefix), 'ipv4');
}

const MAX_REDIRECTS = 3;
const fakeIpRange = new BlockList();
fakeIpRange.addSubnet('198.18.0.0', 15, 'ipv4');
const publicDnsResolver = new Resolver();
publicDnsResolver.setServers(['223.5.5.5', '119.29.29.29']);

const PRIVATE_HOST_SUFFIX_RE = /(?:^|\.)(?:localhost|local|internal|lan|home\.arpa|localdomain)$/i;

function assertSafePublicHttpsUrl(url: URL): void {
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !url.hostname.includes('.') || isIP(url.hostname) || PRIVATE_HOST_SUFFIX_RE.test(url.hostname)) {
    throw new PublicLookupError('需要公开 HTTPS 网页', 'public_invalid_url');
  }
}

/** 校验服务端（如百炼 search_info）返回的公开来源链接，允许 http/https 但严禁私网、IP 字面量、凭据或自定义端口。 */
export function isSafePublicProviderUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.port) return false;
    const host = url.hostname.replace(/\.+$/, '');
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(host) || isIP(host) || PRIVATE_HOST_SUFFIX_RE.test(host)) return false;
    return true;
  } catch {
    return false;
  }
}

async function resolvePublicIpv4(hostname: string): Promise<string> {
  let ips = await resolve4(hostname);
  let address = ips.find(ip => !reserved.check(ip, 'ipv4'));
  // 本机开启 Clash/Surge TUN Fake-IP 时，系统 DNS 会对公网域名统一返回 198.18.0.0/15；
  // 此时改查公共 DNS 解析真实 IPv4，并继续用完整 reserved 黑名单校验防 SSRF。
  if (!address && ips.length > 0 && ips.every(ip => fakeIpRange.check(ip, 'ipv4'))) {
    ips = await publicDnsResolver.resolve4(hostname);
    address = ips.find(ip => !reserved.check(ip, 'ipv4'));
  }
  if (!address) throw new PublicLookupError('没有可读取的公网地址', 'public_no_address');
  return address;
}

async function readPage(url: URL, signal: AbortSignal, hops = 0): Promise<string> {
  assertSafePublicHttpsUrl(url);
  const address = await resolvePublicIpv4(url.hostname);
  return new Promise((resolve, reject) => {
    const req = get({ hostname: address, servername: url.hostname, path: url.pathname + url.search,
      headers: { Host: url.hostname, Accept: 'text/html,application/xhtml+xml' }, agent: false, signal }, res => {
      const code = res.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location && hops < MAX_REDIRECTS) {
        const loc = res.headers.location;
        res.destroy();
        let nextUrl: URL;
        try { nextUrl = new URL(loc, url); } catch (e) { reject(e); return; }
        readPage(nextUrl, signal, hops + 1).then(resolve, reject);
        return;
      }
      if (code !== 200 || !/text\/html|application\/xhtml\+xml/i.test(res.headers['content-type'] ?? '')) {
        res.destroy();
        reject(new PublicLookupError('未取得公开 HTML 页面', code === 200 ? 'public_non_html' : 'public_http_error', code));
        return;
      }
      let bytes = 0;
      const chunks: Buffer[] = [];
      res.on('error', reject);
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 2_000_000) res.destroy(new PublicLookupError('网页超过读取上限', 'public_page_too_large'));
        else chunks.push(chunk);
      });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', reject);
  });
}

export interface PublicUrlCheckResult {
  ok: boolean;
  url: string;
  httpStatus?: number;
  reason: string;
}

/** 校验模型联网检索给出的公开 HTTPS 来源链接是否真实可达，返回结构化诊断结果（含 SSRF 网段拦截与最多 3 跳安全重定向）。 */
export async function verifyPublicUrlDetailed(
  rawUrl: string,
  signal: AbortSignal = AbortSignal.timeout(6_000),
  hops = 0,
): Promise<PublicUrlCheckResult> {
  let url: URL;
  try {
    url = new URL(rawUrl);
    assertSafePublicHttpsUrl(url);
  } catch {
    return { ok: false, url: rawUrl, reason: 'invalid_url' };
  }
  let address: string;
  try {
    address = await resolvePublicIpv4(url.hostname);
  } catch (error) {
    const reason = error instanceof PublicLookupError ? error.reason
      : ((error as NodeJS.ErrnoException | undefined)?.code ?? 'dns_error');
    return { ok: false, url: rawUrl, reason };
  }
  return new Promise<PublicUrlCheckResult>((resolve) => {
    const req = get({
      hostname: address,
      servername: url.hostname,
      path: url.pathname + url.search,
      headers: {
        Host: url.hostname,
        Accept: 'text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.8',
        'User-Agent': 'Mozilla/5.0 (compatible; PersonalAgent/0.2)',
      },
      agent: false,
      signal,
    }, (res) => {
      const code = res.statusCode ?? 0;
      const loc = res.headers.location;
      res.destroy();
      if ([301, 302, 303, 307, 308].includes(code) && loc) {
        if (hops >= MAX_REDIRECTS) {
          resolve({ ok: false, url: rawUrl, httpStatus: code, reason: 'too_many_redirects' });
          return;
        }
        let nextUrl: URL;
        try { nextUrl = new URL(loc, url); } catch { resolve({ ok: false, url: rawUrl, httpStatus: code, reason: 'invalid_redirect' }); return; }
        verifyPublicUrlDetailed(nextUrl.href, signal, hops + 1).then(
          next => resolve(next.ok ? { ...next, url: rawUrl } : { ok: false, url: rawUrl, httpStatus: next.httpStatus ?? code, reason: next.reason }),
          () => resolve({ ok: false, url: rawUrl, httpStatus: code, reason: 'redirect_error' }),
        );
        return;
      }
      if (code >= 200 && code < 300) {
        resolve({ ok: true, url: rawUrl, httpStatus: code, reason: 'ok' });
      } else {
        resolve({ ok: false, url: rawUrl, httpStatus: code, reason: `http_${code}` });
      }
    });
    req.on('error', (error: NodeJS.ErrnoException) => {
      const reason = error?.name === 'TimeoutError' || error?.name === 'AbortError' || signal.aborted
        ? 'timeout'
        : (error?.code || 'network_error');
      resolve({ ok: false, url: rawUrl, reason });
    });
  });
}

/** 校验模型联网检索给出的公开 HTTPS 来源链接是否真实可达（含 SSRF 网段拦截与最多 3 跳安全重定向）。 */
export async function verifyPublicUrl(rawUrl: string, signal: AbortSignal = AbortSignal.timeout(6_000), hops = 0): Promise<boolean> {
  return (await verifyPublicUrlDetailed(rawUrl, signal, hops)).ok;
}

function visibleText(html: string): string {
  return html.replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->|<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ').trim();
}

export function relevantLinks(html: string, home: URL, query: string): URL[] {
  const clean = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const terms = clean(query);
  const links = new Map<string, number>();
  for (const a of html.matchAll(/<a\b[^>]*?\shref\s*=\s*(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a\s*>/gi)) {
    let url: URL;
    try { url = new URL(a[2].replace(/&amp;/g, '&'), home); } catch { continue; }
    if (url.origin !== home.origin || url.pathname === '/' || url.username || url.password) continue;
    url.hash = '';
    const label = clean(visibleText(a[3])).slice(0, 120);
    const grams = new Set<string>();
    for (let i = 0; i + 3 <= label.length; i++) {
      const gram = label.slice(i, i + 3);
      if (terms.includes(gram)) grams.add(gram);
    }
    if (grams.size) links.set(url.href, Math.max(grams.size, links.get(url.href) ?? 0));
  }
  return [...links].sort((a,b) => b[1] - a[1]).slice(0, 3).map(([href]) => new URL(href));
}

export function ticketCatalog(html: string, query: string, date: string): string | undefined {
  if (!/票种|票价|多少钱|价格|费用|怎么买|购票|买票|订票|订.{0,55}票|报名入口|帮我.{0,20}报名/.test(query) || /退票|退款|无障碍/.test(query)) return;
  const title = visibleText(html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '');
  const expectedYear = query.match(/(20\d{2})年/)?.[1] ?? date.slice(0, 4);
  if (!title.includes(expectedYear) || !title.match(/[\u4e00-\u9fff]{3,}/gu)?.some(word =>
    [...word].some((_, i) => word.slice(i, i + 4).length === 4 && query.includes(word.slice(i, i + 4))))) return;
  const text = visibleText(html);
  const dates = text.match(/(?:^|\s)(\d{1,2})[.月](\d{1,2})\s*(?:-|~|至|—)\s*(\d{1,2})[.月](\d{1,2})(?:日|\s)/);
  const month = query.match(/(\d{1,2})月/)?.[1];
  if (month && (!dates || Number(month) !== Number(dates[1]))) return;
  const options: string[] = [];
  for (const match of html.matchAll(/<article\b[^>]*>([\s\S]*?)<\/article>/gi)) {
    const card = visibleText(match[1]);
    const offer = card.match(/^([^\s]{1,16}票)\s*[¥￥]\s*(\d+(?:\.\d+)?)\s*\/张/);
    if (offer && /购票|报名/.test(card)) options.push(offer[1] + ' ' + offer[2] + ' 元/张');
  }
  if (!options.length) return;
  const when = dates ? '，' + dates[1] + '月' + dates[2] + '日至' + dates[3] + '月' + dates[4] + '日' : '';
  return title + when + '。官网列出的票种：' + options.join('、') + '。具体余票和所需资料还要进入报名表核对。';
}

export async function discoverPublicPages(homepage: string, query: string, date: string, trace?: PublicLookupTrace): Promise<{ url: string; text: string; catalog?: string }[]> {
  const parsed = await publicStep(trace, 'public_homepage_check', { url: homepage }, () => new URL(homepage),
    url => ({ summary: url.pathname !== '/' || url.search || url.hash ? '已将候选子链接归一化到官网首页并一并核对。' : '使用此地址尝试读取官网首页。' }));
  // 保留原始凭证/协议/端口供 readPage 统一拦截（如 user:secret@example.com 或 127.0.0.1），仅归一化路径到根首页。
  const hasSubPath = parsed.pathname !== '/' || Boolean(parsed.search);
  const home = new URL(parsed.href);
  home.pathname = '/';
  home.search = '';
  home.hash = '';
  const directCandidate = hasSubPath ? (() => { const u = new URL(parsed.href); u.hash = ''; return u; })() : undefined;
  const signal = AbortSignal.timeout(12_000);
  const read = (url: URL) => publicStep(trace, 'public_page_read', { url: url.href }, () => readPage(url, signal),
    html => ({ httpStatus: 200, excerpt: visibleText(html).slice(0, 1400) }));
  const html = await read(home);
  const links = await publicStep(trace, 'public_link_selection', { url: home.href }, () => relevantLinks(html, home, query),
    links => ({ urls: links.map(url => url.href), summary: '找到 ' + links.length + ' 个相关的同站链接。' }));
  const targets: URL[] = [];
  const seen = new Set<string>();
  for (const candidate of [...(directCandidate ? [directCandidate] : []), ...links]) {
    if (!seen.has(candidate.href)) {
      seen.add(candidate.href);
      targets.push(candidate);
    }
    if (targets.length >= 4) break;
  }
  const found = await Promise.allSettled(targets.map(async url => {
    const page = await read(url);
    return { url: url.href, text: visibleText(page).slice(0, 14_000), catalog: ticketCatalog(page, query, date) };
  }));
  return found.flatMap(result => result.status === 'fulfilled' && result.value.text ? [result.value] : []);
}
