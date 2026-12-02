// 访客身份：邀请码、登录会话，以及“这条对话/这个任务是哪位访客发起的”。
// 数据仍归 owner 所有；访客的可见范围由他名下的工作台会话（lab_sessions.principal）决定。
// 库里只存邀请码和会话令牌的 SHA-256。
import { createHash, randomBytes, randomInt } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export interface GuestPerms {
  /** 发起对话和任务 */
  task: boolean;
  /** 查看自己任务的手机画面和截图 */
  screen: boolean;
  /** 让 PA 使用 owner 的 harness 会话上下文 */
  context: boolean;
  /** 手机任务可以打开的应用（Android 包名）。不在名单里的应用，访客的任务一律不碰。 */
  apps: string[];
}
export interface Guest { id: string; label: string; perms: GuestPerms; active: boolean }
export type Principal = { role: 'admin' } | { role: 'guest'; guest: Guest };
export interface InviteInfo { id: string; label: string; perms: GuestPerms; createdAt: string; expiresAt?: string; revokedAt?: string; active: boolean }

const NO_PERMS: GuestPerms = { task: false, screen: false, context: false, apps: [] };
/** 新邀请码默认可用的应用：现有只读场景用到的三个。 */
export const DEFAULT_GUEST_APPS = ['com.sankuai.meituan', 'com.dianping.v1', 'com.taobao.taobao'];
const APP_ALIASES: Record<string, string> = { 美团: 'com.sankuai.meituan', 大众点评: 'com.dianping.v1', 点评: 'com.dianping.v1', 淘宝: 'com.taobao.taobao', chrome: 'com.android.chrome', 浏览器: 'com.android.chrome' };
// 和 mobile/runtime.ts 的 validAndroidPackage 同一条规则：每段以字母开头。
const PACKAGE = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/i;
/** 把「美团,com.foo.bar」这样的名单规范成包名；认不出的条目直接报错，不猜。 */
export function parseApps(input: string | string[]): string[] {
  const items = (Array.isArray(input) ? input : input.split(/[,，\s]+/)).map((s) => s.trim()).filter(Boolean);
  const out = items.map((item) => {
    const pkg = APP_ALIASES[item.toLowerCase()] ?? item;
    if (!PACKAGE.test(pkg) || pkg.length > 120) throw new Error(`认不出的应用：${item}。可用 美团、大众点评、淘宝、chrome，或直接写 Android 包名。`);
    return pkg;
  });
  return [...new Set(out)];
}
const SESSION_DAYS = 30;
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // 去掉 i l o 0 1
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const normalizeCode = (code: string) => code.trim().toLowerCase().replace(/[^a-z0-9]/g, '');

export class Access {
  private db: DatabaseSync;
  private now: () => Date;
  constructor(db: DatabaseSync, now: () => Date = () => new Date()) {
    this.db = db;
    this.now = now;
    db.exec(`
      CREATE TABLE IF NOT EXISTS invites(id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, label TEXT NOT NULL,
        perms TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT, revoked_at TEXT);
      CREATE TABLE IF NOT EXISTS web_sessions(token_hash TEXT PRIMARY KEY, invite_id TEXT NOT NULL,
        created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS lab_sessions(id TEXT PRIMARY KEY,title TEXT NOT NULL,created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,seed_events TEXT NOT NULL DEFAULT '[]',principal TEXT);`);
    if (!(db.prepare('PRAGMA table_info(lab_sessions)').all() as { name: string }[]).some((c) => c.name === 'principal')) {
      db.exec('ALTER TABLE lab_sessions ADD COLUMN principal TEXT');
    }
  }

  private ts(): string { return this.now().toISOString(); }

  private toInfo(row: any): InviteInfo {
    const active = !row.revoked_at && (!row.expires_at || row.expires_at > this.ts());
    let perms = NO_PERMS;
    try { const p = JSON.parse(row.perms); perms = { task: p.task === true, screen: p.screen === true, context: p.context === true, apps: Array.isArray(p.apps) ? p.apps.filter((a: unknown) => typeof a === 'string' && PACKAGE.test(a)) : [...DEFAULT_GUEST_APPS] }; } catch { /* 损坏的权限按无权限处理 */ }
    return { id: row.id, label: row.label, perms, createdAt: row.created_at, expiresAt: row.expires_at ?? undefined, revokedAt: row.revoked_at ?? undefined, active };
  }

  /** 生成邀请码。明文只在这里返回一次。 */
  createInvite(input: { label: string; perms?: Partial<GuestPerms>; days?: number }): { id: string; code: string } {
    const label = input.label.trim().slice(0, 40);
    if (!label) throw new Error('邀请码需要一个备注名');
    if (input.days !== undefined && !(Number.isFinite(input.days) && input.days > 0)) throw new Error('有效天数必须大于 0');
    const perms: GuestPerms = { task: input.perms?.task ?? true, screen: input.perms?.screen ?? true, context: input.perms?.context ?? false, apps: parseApps(input.perms?.apps ?? DEFAULT_GUEST_APPS) };
    const raw = Array.from({ length: 20 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
    const code = `pa-${raw.match(/.{5}/g)!.join('-')}`;
    const id = `inv_${randomBytes(4).toString('hex')}`;
    const expires = input.days ? new Date(this.now().getTime() + input.days * 86_400_000).toISOString() : null;
    this.db.prepare('INSERT INTO invites(id,code_hash,label,perms,created_at,expires_at) VALUES (?,?,?,?,?,?)')
      .run(id, hash(normalizeCode(code)), label, JSON.stringify(perms), this.ts(), expires);
    return { id, code };
  }

  listInvites(): InviteInfo[] {
    return (this.db.prepare('SELECT * FROM invites ORDER BY created_at').all() as any[]).map((r) => this.toInfo(r));
  }

  /** 改一个邀请码可用的应用名单；下一个手机任务起生效。 */
  setApps(id: string, apps: string[]): boolean {
    const row = this.db.prepare('SELECT perms FROM invites WHERE id=?').get(id) as any;
    if (!row) return false;
    const info = this.toInfo({ ...row, id, label: '', created_at: '' });
    this.db.prepare('UPDATE invites SET perms=? WHERE id=?').run(JSON.stringify({ ...info.perms, apps: parseApps(apps) }), id);
    return true;
  }

  /** 吊销邀请码并让它的所有登录立即失效。 */
  revokeInvite(id: string): boolean {
    const done = this.db.prepare('UPDATE invites SET revoked_at=? WHERE id=? AND revoked_at IS NULL').run(this.ts(), id);
    this.db.prepare('DELETE FROM web_sessions WHERE invite_id=?').run(id);
    return Number(done.changes) > 0;
  }

  /** 用邀请码换登录令牌；邀请码无效、过期或已吊销时返回 undefined。 */
  login(code: string): { token: string; guest: Guest; maxAgeSec: number } | undefined {
    const normalized = normalizeCode(code ?? '');
    if (normalized.length < 12) return undefined;
    const row = this.db.prepare('SELECT * FROM invites WHERE code_hash=?').get(hash(normalized)) as any;
    if (!row) return undefined;
    const info = this.toInfo(row);
    if (!info.active) return undefined;
    const token = randomBytes(32).toString('base64url');
    let expires = new Date(this.now().getTime() + SESSION_DAYS * 86_400_000).toISOString();
    if (info.expiresAt && info.expiresAt < expires) expires = info.expiresAt;
    this.db.prepare('DELETE FROM web_sessions WHERE expires_at<=?').run(this.ts());
    this.db.prepare('INSERT INTO web_sessions(token_hash,invite_id,created_at,expires_at) VALUES (?,?,?,?)').run(hash(token), info.id, this.ts(), expires);
    return { token, guest: { id: info.id, label: info.label, perms: info.perms, active: true }, maxAgeSec: Math.max(1, Math.floor((Date.parse(expires) - this.now().getTime()) / 1000)) };
  }

  logout(token: string): void {
    this.db.prepare('DELETE FROM web_sessions WHERE token_hash=?').run(hash(token));
  }

  /** 每次请求都查库，吊销立即生效。 */
  guestByToken(token: string): Guest | undefined {
    if (!token || token.length > 200) return undefined;
    const row = this.db.prepare('SELECT invite_id FROM web_sessions WHERE token_hash=? AND expires_at>?').get(hash(token), this.ts()) as any;
    if (!row) return undefined;
    const guest = this.guestById(row.invite_id);
    return guest.active ? guest : undefined;
  }

  /** 邀请码失效后，名下会话仍算访客的，只是不再有任何权限。 */
  guestById(id: string): Guest {
    const row = this.db.prepare('SELECT * FROM invites WHERE id=?').get(id) as any;
    if (!row) return { id, label: '已删除的访客', perms: NO_PERMS, active: false };
    const info = this.toInfo(row);
    return { id, label: info.label, perms: info.active ? info.perms : NO_PERMS, active: info.active };
  }

  /** 事件来源（lab:<会话>）属于哪位访客；owner 自己的会话和其他来源返回 undefined。 */
  guestOfSource(source?: string): Guest | undefined {
    if (!source?.startsWith('lab:')) return undefined;
    const row = this.db.prepare('SELECT principal FROM lab_sessions WHERE id=?').get(source.slice(4)) as any;
    return row?.principal ? this.guestById(row.principal) : undefined;
  }

  /** 任务由哪位访客发起：只要收件箱里有一条来自访客会话的事件，就按访客任务处理。 */
  guestOfTask(taskId: string): Guest | undefined {
    const row = this.db.prepare(`SELECT s.principal FROM task_inbox i JOIN events e ON e.id=i.event_id
      JOIN lab_sessions s ON e.source='lab:'||s.id WHERE i.task_id=? AND s.principal IS NOT NULL LIMIT 1`).get(taskId) as any;
    return row?.principal ? this.guestById(row.principal) : undefined;
  }
}
