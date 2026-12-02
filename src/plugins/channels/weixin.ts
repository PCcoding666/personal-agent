// 微信渠道插件：通过腾讯官方的微信 iLink 机器人接口（与 OpenClaw 微信插件 @tencent-weixin/openclaw-weixin
// 同一套 HTTP JSON 接口）和「微信 ClawBot」收发私聊消息。零依赖，只用 fetch。
//   入站：长轮询 getupdates → 只接受绑定时扫码的那个微信号 → 审批/回答/取消等命令直接处理，其余作为本人单聊事件交给控制服务
//   出站：回复、审批卡、问题、通知 → sendmessage（必须回传该用户最近一条消息的 context_token）
// 凭证只存在本项目的 data/weixin/account.json（0600），不读写 OpenClaw 的任何文件（tokenSource = openclaw 时只读其 token）。
import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChannelProvider, InboundSource, OutboundMessage, Plugin } from '../../core/plugin.ts';
import type { ControlService } from '../../control/service.ts';
import { renderNearbyCard } from './weixin-card.ts';
import { validNearbyCard } from '../../mobile/nearby.ts';

export const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com';
/** 服务端按客户端版本做兼容判断；这里报官方插件的协议版本（本插件实现的就是该版本的接口）。 */
export const PROTOCOL_VERSION = '2.1.8';
const SESSION_EXPIRED = -14;
const LONG_POLL_MS = 35_000;
const API_TIMEOUT_MS = 15_000;
const MAX_TEXT = 3500; // 单条微信文本上限（保守值），超过则分段发送
const NEARBY_DELIVERY = /^pa-nearby-task_[A-Za-z0-9]+-(result|hint)$/;
const CDN_UPLOAD = 'https://novac2c.cdn.weixin.qq.com/c2c/upload';

class WeixinHttpError extends Error {
  status: number;
  constructor(endpoint: string, status: number) {
    super(`${endpoint} HTTP ${status}`);
    this.status = status;
  }
}

export class WeixinDeliveryUnknownError extends Error {
  readonly code = 'WEIXIN_DELIVERY_UNKNOWN';
  constructor() { super('微信发送回执不确定，请核对聊天记录'); }
}

class WeixinAuthError extends Error {
  constructor() { super('微信凭证无效，请检查绑定并重新登录'); }
}

interface ImageItem {
  type: 2;
  image_item: {
    media: { encrypt_query_param: string; aes_key: string; encrypt_type: 1 };
    mid_size: number;
  };
}
type SendItem = ImageItem | { type: 1; text_item: { text: string } };

export interface WeixinAccount {
  token: string;
  baseUrl: string;
  userId?: string; // 扫码绑定的微信用户（ilink_user_id）：只接受此人的消息，也只给此人发
  botId?: string;
  savedAt: string;
}

export interface WeixinMessage {
  seq?: number;
  message_id?: number;
  from_user_id?: string;
  to_user_id?: string;
  create_time_ms?: number;
  message_type?: number; // 1 用户 2 机器人
  message_state?: number;
  item_list?: { type?: number; text_item?: { text?: string }; voice_item?: { text?: string }; file_item?: { file_name?: string }; ref_msg?: { title?: string } }[];
  context_token?: string;
}

export interface GetUpdatesResp {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  msgs?: WeixinMessage[];
  get_updates_buf?: string;
  longpolling_timeout_ms?: number;
}

type Fetch = typeof fetch;

function clientVersion(v: string): number {
  const [a = 0, b = 0, c = 0] = v.split('.').map((x) => parseInt(x, 10) || 0);
  return ((a & 0xff) << 16) | ((b & 0xff) << 8) | (c & 0xff);
}

// ---------------------------------------------------------------------------
// 接口客户端
// ---------------------------------------------------------------------------
export class WeixinApi {
  readonly baseUrl: string;
  private token?: string;
  private fetchFn: Fetch;
  constructor(opts: { baseUrl?: string; token?: string; fetch?: Fetch } = {}) {
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.token = opts.token;
    this.fetchFn = opts.fetch ?? fetch;
  }

  private headers(body?: string): Record<string, string> {
    const h: Record<string, string> = {
      'iLink-App-Id': 'bot',
      'iLink-App-ClientVersion': String(clientVersion(PROTOCOL_VERSION)),
      'X-WECHAT-UIN': Buffer.from(String(randomBytes(4).readUInt32BE(0))).toString('base64'),
    };
    if (body !== undefined) {
      h['Content-Type'] = 'application/json';
      h.AuthorizationType = 'ilink_bot_token';
      if (this.token) h.Authorization = `Bearer ${this.token}`;
    }
    return h;
  }

  async post<T>(endpoint: string, body: Record<string, unknown>, timeoutMs = API_TIMEOUT_MS): Promise<T> {
    const text = JSON.stringify({ ...body, base_info: { channel_version: PROTOCOL_VERSION } });
    const res = await this.fetchFn(`${this.baseUrl}/ilink/bot/${endpoint}`, { method: 'POST', headers: this.headers(text), body: text, signal: AbortSignal.timeout(timeoutMs) });
    const raw = await res.text();
    if (endpoint === 'getupdates') {
      if (!res.ok) throw new Error(`getupdates HTTP ${res.status}`);
      try { return JSON.parse(raw) as T; } catch { throw new Error('getupdates 返回格式错误'); }
    }
    if (!res.ok) throw new WeixinHttpError(endpoint, res.status);
    return JSON.parse(raw) as T;
  }

  async get<T>(endpoint: string, timeoutMs = API_TIMEOUT_MS, baseUrl = this.baseUrl): Promise<T> {
    const res = await this.fetchFn(`${baseUrl}/ilink/bot/${endpoint}`, { method: 'GET', headers: this.headers(), signal: AbortSignal.timeout(timeoutMs) });
    const raw = await res.text();
    if (!res.ok) throw new Error(`${endpoint} HTTP ${res.status}: ${raw.slice(0, 200)}`);
    return JSON.parse(raw) as T;
  }

  /** 长轮询收消息；客户端超时属正常情况，返回空结果让调用方继续。 */
  async getUpdates(buf: string, timeoutMs = LONG_POLL_MS): Promise<GetUpdatesResp> {
    try {
      return await this.post<GetUpdatesResp>('getupdates', { get_updates_buf: buf }, timeoutMs + 5_000);
    } catch (err) {
      if ((err as Error).name === 'TimeoutError' || (err as Error).name === 'AbortError') return { ret: 0, msgs: [], get_updates_buf: buf };
      throw err;
    }
  }

  async sendText(to: string, text: string, contextToken?: string, clientId?:string): Promise<void> {
    return this.sendItem(to, { type: 1, text_item: { text } }, contextToken, clientId);
  }

  async sendItem(to: string, item: SendItem, contextToken?: string, clientId?: string): Promise<void> {
    const cardDelivery = !!clientId && NEARBY_DELIVERY.test(clientId);
    let receipt: { ret?: number; errcode?: number; errmsg?: string; message_id?: unknown };
    try {
      receipt = await this.post('sendmessage', {
        msg: {
          from_user_id: '',
          to_user_id: to,
          client_id: clientId ?? `pa-${randomUUID()}`,
          message_type: 2,
          message_state: 2,
          item_list: [item],
          context_token: contextToken,
        },
      });
    } catch (err) {
      if (!cardDelivery) throw err;
      if (err instanceof WeixinHttpError && err.status >= 400 && err.status < 500 && err.status !== 408) {
        if (err.status === 401 || err.status === 403) throw new WeixinAuthError();
        throw err;
      }
      throw new WeixinDeliveryUnknownError();
    }
    // Protobuf JSON can omit all default-valued success fields ({}).
    if (cardDelivery && (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) ||
        (receipt.ret !== undefined && typeof receipt.ret !== 'number') ||
        (receipt.errcode !== undefined && typeof receipt.errcode !== 'number') ||
        (Object.keys(receipt).length > 0 && receipt.ret === undefined && receipt.errcode === undefined && !receipt.message_id))) {
      throw new WeixinDeliveryUnknownError();
    }
    if ((receipt.ret !== undefined && receipt.ret !== 0) || (receipt.errcode !== undefined && receipt.errcode !== 0)) {
      if (cardDelivery && (receipt.ret === SESSION_EXPIRED || receipt.errcode === SESSION_EXPIRED)) throw new WeixinAuthError();
      // 带上 ret、errcode 和接口说明，排查时能分清配额、令牌过期还是内容问题。
      const detail = [receipt.ret !== undefined ? `ret=${receipt.ret}` : '', receipt.errcode !== undefined ? `errcode=${receipt.errcode}` : '', !cardDelivery && typeof receipt.errmsg === 'string' ? receipt.errmsg.slice(0, 120) : ''].filter(Boolean).join(' ');
      throw new Error(`微信发送被拒绝：${detail}`);
    }
  }

  /** Tencent iLink 2.1.8 uses AES-128-ECB/PKCS7, MD5 of the plaintext and base64 of the ASCII hex key. */
  async uploadImage(to: string, bytes: Buffer): Promise<ImageItem> {
    const key = randomBytes(16);
    const filekey = randomBytes(16).toString('hex');
    const cipher = createCipheriv('aes-128-ecb', key, null);
    const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()]);
    const result = await this.post<{ upload_full_url?: string; upload_param?: string; ret?: number; errcode?: number }>('getuploadurl', {
      filekey, media_type: 1, to_user_id: to, rawsize: bytes.length,
      rawfilemd5: createHash('md5').update(bytes).digest('hex'), filesize: encrypted.length,
      no_need_thumb: true, aeskey: key.toString('hex'),
    });
    if (result.ret === SESSION_EXPIRED || result.errcode === SESSION_EXPIRED) throw new WeixinAuthError();
    if (result.ret || result.errcode) throw new Error('微信图片上传申请被拒绝');
    let url: URL;
    if (result.upload_full_url?.trim()) {
      url = new URL(result.upload_full_url);
    } else if (result.upload_param) {
      url = new URL(CDN_UPLOAD);
      url.searchParams.set('encrypted_query_param', result.upload_param);
      url.searchParams.set('filekey', filekey);
    } else {
      throw new Error('未取得微信图片上传地址');
    }
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('微信图片上传地址无效');
    const response = await this.fetchFn(url, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: new Uint8Array(encrypted),
      signal: AbortSignal.timeout(API_TIMEOUT_MS), redirect: 'error',
    });
    const param = response.headers.get('x-encrypted-param');
    await response.body?.cancel();
    if (response.status !== 200 || !param) throw new Error('未取得微信图片上传回执');
    return { type: 2, image_item: { media: { encrypt_query_param: param, aes_key: Buffer.from(key.toString('hex')).toString('base64'), encrypt_type: 1 }, mid_size: encrypted.length } };
  }

  // ---------- 扫码登录 ----------
  async fetchQr(botType = '3'): Promise<{ qrcode: string; qrcode_img_content: string }> {
    return this.get(`get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`, API_TIMEOUT_MS, DEFAULT_BASE_URL);
  }

  async qrStatus(qrcode: string, baseUrl = DEFAULT_BASE_URL): Promise<{ status: string; bot_token?: string; ilink_bot_id?: string; ilink_user_id?: string; baseurl?: string; redirect_host?: string }> {
    try {
      return await this.get(`get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`, LONG_POLL_MS + 5_000, baseUrl);
    } catch (err) {
      const name = (err as Error).name;
      if (name === 'TimeoutError' || name === 'AbortError') return { status: 'wait' };
      throw err;
    }
  }
}

/**
 * 扫码登录全流程：取二维码 → 调用方展示 → 轮询直到确认。二维码过期会自动刷新（最多 3 次）。
 * onQr 在每次拿到（新）二维码时被调用，内容是一个可扫描的链接。
 */
export async function loginWithQr(opts: { api?: WeixinApi; onQr: (url: string) => void; onScanned?: () => void; timeoutMs?: number; sleep?: (ms: number) => Promise<void> }): Promise<WeixinAccount> {
  const api = opts.api ?? new WeixinApi();
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const deadline = Date.now() + (opts.timeoutMs ?? 8 * 60_000);
  let qr = await api.fetchQr();
  opts.onQr(qr.qrcode_img_content);
  let refreshes = 0;
  let pollBase = DEFAULT_BASE_URL;
  let scanned = false;
  while (Date.now() < deadline) {
    const s = await api.qrStatus(qr.qrcode, pollBase);
    switch (s.status) {
      case 'scaned':
        if (!scanned) opts.onScanned?.();
        scanned = true;
        break;
      case 'scaned_but_redirect':
        if (s.redirect_host) pollBase = `https://${s.redirect_host}`;
        break;
      case 'expired':
        if (++refreshes > 3) throw new Error('二维码多次过期，请重新开始登录');
        qr = await api.fetchQr();
        scanned = false;
        opts.onQr(qr.qrcode_img_content);
        break;
      case 'confirmed':
        if (!s.bot_token || !s.ilink_bot_id) throw new Error('微信确认了登录，但服务端没有返回机器人凭证');
        return { token: s.bot_token, baseUrl: s.baseurl?.trim() || DEFAULT_BASE_URL, userId: s.ilink_user_id, botId: s.ilink_bot_id, savedAt: new Date().toISOString() };
      default:
        break; // wait
    }
    await sleep(1000);
  }
  throw new Error('登录超时，请重试');
}

// ---------------------------------------------------------------------------
// 本地状态：账号、同步游标、会话令牌
// ---------------------------------------------------------------------------
export class WeixinState {
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }
  private path(name: string): string {
    return join(this.dir, name);
  }
  private read<T>(name: string): T | undefined {
    try {
      return existsSync(this.path(name)) ? (JSON.parse(readFileSync(this.path(name), 'utf8')) as T) : undefined;
    } catch {
      return undefined;
    }
  }
  private write(name: string, value: unknown): void {
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(this.path(name), JSON.stringify(value, null, 2));
    try {
      chmodSync(this.path(name), 0o600);
    } catch {
      /* 非 POSIX 文件系统 */
    }
  }
  account(): WeixinAccount | undefined {
    const a = this.read<WeixinAccount>('account.json');
    return a?.token ? a : undefined;
  }
  saveAccount(a: WeixinAccount): void {
    this.write('account.json', a);
  }
  clearAccount(): void {
    for (const f of ['account.json', 'sync.json', 'context.json']) {
      try {
        unlinkSync(this.path(f));
      } catch {
        /* 不存在 */
      }
    }
  }
  syncBuf(): string {
    return this.read<{ get_updates_buf: string }>('sync.json')?.get_updates_buf ?? '';
  }
  saveSyncBuf(buf: string): void {
    this.write('sync.json', { get_updates_buf: buf });
  }
  contextTokens(): Record<string, string> {
    return this.read<Record<string, string>>('context.json') ?? {};
  }
  saveContextToken(userId: string, token: string): void {
    this.write('context.json', { ...this.contextTokens(), [userId]: token });
  }
}

/** 从 OpenClaw 微信插件的账号文件读凭证（只读；用于 tokenSource = openclaw）。 */
export function loadOpenClawAccount(openclawDir: string, accountId?: string): WeixinAccount | undefined {
  const dir = join(openclawDir, 'openclaw-weixin');
  try {
    const ids: string[] = accountId ? [accountId] : JSON.parse(readFileSync(join(dir, 'accounts.json'), 'utf8'));
    for (const id of ids) {
      const f = join(dir, 'accounts', `${id}.json`);
      if (!existsSync(f)) continue;
      const a = JSON.parse(readFileSync(f, 'utf8')) as { token?: string; baseUrl?: string; userId?: string; savedAt?: string };
      if (a.token) return { token: a.token, baseUrl: a.baseUrl ?? DEFAULT_BASE_URL, userId: a.userId, botId: id, savedAt: a.savedAt ?? '' };
    }
  } catch {
    /* 没有 OpenClaw 账号 */
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// 消息文本
// ---------------------------------------------------------------------------
export function inboundText(m: WeixinMessage): string {
  const parts: string[] = [];
  for (const it of m.item_list ?? []) {
    switch (it.type) {
      case 1: {
        const t = it.text_item?.text ?? '';
        parts.push(it.ref_msg?.title ? `[引用：${it.ref_msg.title}]\n${t}` : t);
        break;
      }
      case 2:
        parts.push('[图片：暂不支持，请用文字说明]');
        break;
      case 3:
        parts.push(it.voice_item?.text ? it.voice_item.text : '[语音：没有转写文字，暂不支持]');
        break;
      case 4:
        parts.push(`[文件 ${it.file_item?.file_name ?? ''}：暂不支持]`);
        break;
      case 5:
        parts.push('[视频：暂不支持]');
        break;
    }
  }
  return parts.join('\n').trim();
}

/** 微信不渲染 Markdown：去掉常见标记。 */
export function plainText(s: string): string {
  return s
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*]\s+/gm, '· ');
}

export function formatOutbound(msg: OutboundMessage): string {
  const body = plainText(msg.text);
  switch (msg.type) {
    case 'approval_card':
      return `【待审批】${body}\n\n回复「同意 ${msg.approvalId}」批准，「拒绝 ${msg.approvalId}」拒绝`;
    case 'question':
      return msg.data?.naturalReply ? body : `【待回复】${body}\n\n回复「回答 ${msg.taskId} 你的内容」`;
    default:
      return body;
  }
}

export function splitText(s: string, max = MAX_TEXT): string[] {
  const out: string[] = [];
  let rest = s;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  out.push(rest);
  return out;
}

/** 用户在微信里发的命令。返回 undefined 表示普通消息，交给 Router。 */
export type WeixinCommand =
  | { type: 'approval'; approvalId: string; approve: boolean }
  | { type: 'answer'; taskId: string; text: string }
  | { type: 'cancel'; taskId: string }
  | { type: 'tasks' }
  | { type: 'help' };

export function parseCommand(text: string): WeixinCommand | undefined {
  const t = text.trim().replace(/^\//, '');
  let m: RegExpMatchArray | null;
  if ((m = t.match(/^(?:同意|批准|approve)\s*[:：]?\s*(appr_\w+)$/i))) return { type: 'approval', approvalId: m[1], approve: true };
  if ((m = t.match(/^(?:拒绝|reject)\s*[:：]?\s*(appr_\w+)$/i))) return { type: 'approval', approvalId: m[1], approve: false };
  if ((m = t.match(/^(?:回答|answer)\s+(task_\w+)\s+([\s\S]+)$/i))) return { type: 'answer', taskId: m[1], text: m[2].trim() };
  if ((m = t.match(/^(?:取消|cancel)\s+(task_\w+)$/i))) return { type: 'cancel', taskId: m[1] };
  if (/^(?:任务|tasks)$/i.test(t)) return { type: 'tasks' };
  if (/^(?:帮助|help)$/i.test(t)) return { type: 'help' };
  return undefined;
}

export const HELP_TEXT = `直接发文字即可提问或派任务。命令：
同意 appr_xxx / 拒绝 appr_xxx  处理审批
回答 task_xxx 内容            回复任务的问题
取消 task_xxx                 取消任务
任务                          查看进行中的任务`;

// ---------------------------------------------------------------------------
// 渠道（出站）与来源（入站）
// ---------------------------------------------------------------------------
export interface WeixinOptions {
  stateDir: string;
  tokenSource?: 'own' | 'openclaw';
  openclawDir?: string;
  openclawAccount?: string;
  fetch?: Fetch;
  cardPython?: string;
  renderCard?: typeof renderNearbyCard;
  log?: (msg: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

export class WeixinChannel implements ChannelProvider, InboundSource {
  name = 'weixin';
  readonly state: WeixinState;
  private opts: WeixinOptions;
  private api?: WeixinApi;
  private account?: WeixinAccount;
  private contextTokens: Record<string, string>;
  /** 还没拿到会话令牌（用户从未给机器人发过消息）时暂存，收到第一条消息后补发：审批卡和问题全留，普通通知只留最近 3 条。 */
  private pending: { text: string; keep: boolean }[] = [];
  private stopped = false;
  private loop?: Promise<void>;
  status: 'idle' | 'unbound' | 'running' | 'expired' | 'stopped' = 'idle';
  lastError?: string;
  lastPollAt?: string;
  private log: (m: string) => void;
  private sleep: (ms: number) => Promise<void>;

  constructor(opts: WeixinOptions) {
    this.opts = opts;
    this.state = new WeixinState(opts.stateDir);
    this.contextTokens = this.state.contextTokens();
    this.log = opts.log ?? (() => {});
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.reload();
  }

  /** 重新读取凭证（扫码登录后服务不用重启）。 */
  reload(): boolean {
    this.account = this.opts.tokenSource === 'openclaw' ? loadOpenClawAccount(this.opts.openclawDir ?? join(process.env.HOME ?? '.', '.openclaw'), this.opts.openclawAccount) : this.state.account();
    this.api = this.account ? new WeixinApi({ baseUrl: this.account.baseUrl, token: this.account.token, fetch: this.opts.fetch }) : undefined;
    return !!this.account;
  }

  get bound(): boolean {
    return !!this.account;
  }
  get botId(): string | undefined { return this.account?.botId; }
  get userId(): string | undefined {
    return this.account?.userId;
  }

  // ---------- 出站 ----------
  async send(_ownerId: string, msg: OutboundMessage): Promise<{status:'accepted'|'deferred'|'skipped'}> {
    if ((msg.data as { quiet?: boolean } | undefined)?.quiet) return {status:'skipped'}; // 内部回执不发微信
    const text = formatOutbound(msg);
    const to = this.account?.userId;
    const token = to ? this.contextTokens[to] : undefined;
    if (!this.api || !to || !token) {
      // Correlated task replies remain in the durable outbox until API acceptance.
      if(msg.nearbyCard || msg.data?.durableDelivery) return {status:'deferred'};
      this.pending.push({ text, keep: msg.type !== 'text' });
      const plain = this.pending.filter((p) => !p.keep);
      if (plain.length > 3) this.pending = this.pending.filter((p) => p.keep || plain.indexOf(p) >= plain.length - 3);
      this.log(`微信：还没有会话令牌（请先在微信里给 ClawBot 发一条消息），消息暂存 ${this.pending.length} 条`);
      return {status:'deferred'};
    }
    const id=msg.data?.deliveryId;
    if (msg.nearbyCard) {
      const card = msg.nearbyCard;
      if (typeof id !== 'string' || !NEARBY_DELIVERY.test(id) || !id.endsWith('-result') || !validNearbyCard(card)) {
        throw new Error('微信餐厅卡片缺少有效候选或投递编号');
      }
      const api = this.api;
      let item: SendItem;
      try {
        const bytes = await (this.opts.renderCard ?? renderNearbyCard)(card, this.opts.cardPython ?? 'python3');
        item = await api.uploadImage(to, bytes);
      } catch (err) {
        if (err instanceof WeixinAuthError || (err instanceof WeixinHttpError && (err.status === 401 || err.status === 403))) throw new WeixinAuthError();
        // No sendmessage was attempted: publishing the same ordered list as text is safe.
        // Keep each restaurant on one line even if the source's display name wrapped.
        const rows = card.candidates.map((v, i) => {
          const fields = [v.name, v.distance, v.price && '人均 ' + v.price, v.rating && '评分 ' + v.rating];
          return `${i + 1}. ${fields.filter(Boolean).join(' · ').replace(/\s+/gu, ' ')}`;
        });
        item = { type: 1, text_item: { text: [`附近的${card.query}（美团）`, ...rows].join('\n') } };
        this.log('微信餐厅结果图生成或上传失败，改用编号文字清单');
      }
      if (api !== this.api) throw new Error('微信绑定已更改，餐厅结果尚未发送');
      await api.sendItem(to, item, token, id);
      return {status:'accepted'};
    }
    const parts=splitText(text);
    const stableId=parts.length===1&&typeof id==='string'&&(/^pa-review-task_[a-zA-Z0-9]+-(approved|rejected)$/.test(id) || NEARBY_DELIVERY.test(id))?id:undefined;
    for (const part of parts) await this.api.sendText(to, part, token,stableId);
    return {status:'accepted'};
  }

  private async flushPending(): Promise<void> {
    const items = this.pending.splice(0);
    for (const p of items) await this.send('', { type: 'text', text: p.text });
  }

  // ---------- 入站 ----------
  async start(control: ControlService): Promise<void> {
    this.stopped = false;
    this.loop = this.run(control).catch((err) => {
      this.lastError = String(err);
      this.status = 'stopped';
      this.log(`微信收消息循环异常退出：${(err as Error).message}`);
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.status = 'stopped';
  }

  private async run(control: ControlService): Promise<void> {
    let buf = this.state.syncBuf();
    let failures = 0;
    let timeout = LONG_POLL_MS;
    while (!this.stopped) {
      await new Promise((r) => setImmediate(r)); // 让出事件循环，避免接口瞬时返回时空转
      if (!this.api) {
        this.status = 'unbound';
        await this.sleep(30_000);
        this.reload();
        continue;
      }
      this.status = 'running';
      let resp: GetUpdatesResp;
      try {
        resp = await this.api.getUpdates(buf, timeout);
        this.lastPollAt = new Date().toISOString();
      } catch (err) {
        failures++;
        this.lastError = (err as Error).message;
        this.log(`微信 getupdates 失败（第 ${failures} 次）：${this.lastError}`);
        await this.sleep(failures >= 3 ? 30_000 : 2_000);
        continue;
      }
      if ((resp.ret ?? 0) !== 0 || (resp.errcode ?? 0) !== 0) {
        const code = resp.errcode ?? resp.ret;
        if (code === SESSION_EXPIRED) {
          this.status = 'expired';
          this.lastError = '微信登录已失效，请运行 pa weixin login 重新扫码';
          this.log(this.lastError);
          console.error(`⚠️ ${this.lastError}`);
          return;
        }
        failures++;
        this.lastError = `getupdates error ${code}`;
        this.log(`微信 getupdates 返回错误：${this.lastError}`);
        await this.sleep(failures >= 3 ? 30_000 : 2_000);
        continue;
      }
      failures = 0;
      if (resp.longpolling_timeout_ms && resp.longpolling_timeout_ms > 0) timeout = resp.longpolling_timeout_ms;
      for (const m of resp.msgs ?? []) await this.handle(control, m);
      if (resp.get_updates_buf !== undefined && resp.get_updates_buf !== buf) {
        buf = resp.get_updates_buf;
        this.state.saveSyncBuf(buf);
      }
    }
  }

  /** 处理一条入站消息；测试也直接调用。 */
  async handle(control: ControlService, m: WeixinMessage): Promise<void> {
    // 本人的每条新消息带来新的会话令牌，微信也重新放行回复（实测每条入站后约放行 10 条）。
    // 先处理这条消息、回答它，再立即补发之前没送达的消息，不等退避时间。
    const fresh = m.message_type === 1 && !!m.context_token && !!this.account?.userId && m.from_user_id === this.account.userId;
    try {
      await this.receive(control, m);
    } finally {
      if (fresh) await control.resumeOutbox();
    }
  }

  private async receive(control: ControlService, m: WeixinMessage): Promise<void> {
    if (m.message_type !== 1) return; // 机器人自己的消息
    const from = m.from_user_id ?? '';
    if (!this.account?.userId || from !== this.account.userId) {
      this.log(`微信：丢弃非本人消息 from=${from.slice(0, 6)}…`);
      return;
    }
    const owner = control.config.owner.id;
    await control.withInboundReply(owner, () => this.handleOwnerMessage(control, m, from, owner));
  }

  private async handleOwnerMessage(control: ControlService, m: WeixinMessage, from: string, owner: string): Promise<void> {
    if (m.context_token) {
      this.contextTokens[from] = m.context_token;
      this.state.saveContextToken(from, m.context_token);
    }
    // The paired sender has been authenticated. Consume private replies before constructing a conversation event.
    if(await control.profiles.intercept(this.account?.botId ?? '',from,m)){
      await this.flushPending();return;
    }
    const text = inboundText(m);
    if (!text) return;
    const cmd = parseCommand(text);
    if (!cmd) {
      const nearbyScope = this.account?.botId && from ? control.profiles.scope(this.account.botId, from) : undefined;
      await control.ingest({ source: 'weixin', externalId: String(m.message_id ?? m.seq ?? randomUUID()), ownerId: owner, kind: 'dm', senderId: owner, text, ...(nearbyScope ? {payload: {nearbyScope}} : {}), occurredAt: m.create_time_ms ? new Date(m.create_time_ms).toISOString() : undefined });
      await this.flushPending();
      return;
    }
    const cmdId = `weixin:${m.message_id ?? m.seq ?? randomUUID()}`;
    let reply: string;
    switch (cmd.type) {
      case 'help':
        reply = HELP_TEXT;
        break;
      case 'tasks': {
        const tasks = control.store.activeTasks(owner);
        reply = tasks.length ? tasks.map((t) => `${t.id}  ${t.state}  ${t.title}${t.waitingFor ? `（等 ${t.waitingFor}）` : ''}`).join('\n') : '没有进行中的任务';
        break;
      }
      case 'approval': {
        const r = await control.command(owner, { ...cmd, cmdId });
        reply = r.outcome === 'error' ? `处理失败：${r.error}` : r.outcome === 'duplicate' ? '这条已处理过' : `已${cmd.approve ? '批准' : '拒绝'} ${cmd.approvalId}`;
        break;
      }
      case 'answer':
      case 'cancel': {
        const r = await control.command(owner, { ...cmd, cmdId });
        reply = r.outcome === 'error' ? `处理失败：${r.error}` : r.outcome === 'duplicate' ? '这条已处理过' : cmd.type === 'answer' ? `已转给任务 ${cmd.taskId}` : '';
        break;
      }
    }
    if (reply) await this.send(owner, { type: 'text', text: reply });
    await this.flushPending();
  }
}

export function weixinChannelPlugin(channel: WeixinChannel): Plugin {
  return {
    name: 'channel-weixin',
    apply: (ctx) => {
      ctx.channels.set('weixin', channel);
      ctx.sources.set('weixin', channel);
    },
    dispose: () => channel.stop(),
  };
}
