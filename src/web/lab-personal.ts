import { createHash } from 'node:crypto';
import type { App } from '../app.ts';
import { containsSensitivePreference, sanitizePreferences } from '../core/preferences.ts';
import { personalDigest } from '../control/personal.ts';
import { reminders, changeReminder } from './lab-reminders.ts';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ok = (body: unknown) => ({status: 200, body});
const fail = (error: string, status = 400) => ({status, body: {error}});

function binding(app: App) {
  const channel = app.ctx.sources.get('weixin') as {botId?: string; userId?: string} | undefined;
  if (channel?.botId && channel.userId) return app.control.profiles.scope(channel.botId, channel.userId);
}

const isPrivate=containsSensitivePreference;

type Seed = {id: number; at: string; text: string; replyCount: number; latestReply?: string};
type Topic = {title: string; events: Seed[]};

// One topic per actual task or channel thread. With neither, keep individual requests
// distinct instead of guessing which restaurant, trip, etc. a short reply belongs to.
function weixinTopics(app: App, hours: number) {
  if (![1, 4, 24].includes(hours)) throw new Error('请选择最近 1、4 或 24 小时');
  const now = app.now();
  const owner = app.config.owner.id;
  const scope = binding(app);
  const groups = new Map<string, Topic>();
  const rows = app.store.db.prepare(`SELECT e.id,e.received_at,e.topic_key,e.task_id,t.title,
    json_extract(e.body,'$.text') AS text
    FROM events e LEFT JOIN tasks t ON e.task_id=t.id AND e.owner_id=t.owner_id
    WHERE e.source='weixin' AND e.owner_id=? AND json_extract(e.body,'$.kind')='dm'
      AND json_extract(e.body,'$.senderId')=? AND e.status!='filtered_out'
      AND json_extract(e.body,'$.payload.nearbyScope') IS ?
      AND e.received_at BETWEEN ? AND ?
    ORDER BY e.received_at DESC,e.id DESC LIMIT 12`).all(owner, owner, scope ?? null,
      new Date(now.getTime() - hours*3_600_000).toISOString(), now.toISOString());
  const replies = app.store.db.prepare(`SELECT json_extract(m.body,'$.text') AS text
    FROM execution_trace_messages em JOIN messages m ON m.id=em.message_id
    WHERE em.event_id=? AND m.owner_id=? ORDER BY m.id`);
  for (const r of rows) {
    if (typeof r.text !== 'string' || !r.text.trim() || isPrivate(r.text)) continue;
    if (r.task_id && (!r.title || app.control.access.guestOfTask(String(r.task_id)))) continue;
    const associated = replies.all(r.id,owner);
    if (associated.some(m=>typeof m.text==='string' && isPrivate(m.text))) continue;
    const latestReply = String(associated.at(-1)?.text ?? '').trim().replace(/\s+/g,' ').slice(0,96);
    const name = String(r.title || r.text);
    const key = r.task_id ? 'task:' + r.task_id : r.topic_key ? 'thread:' + r.topic_key : 'event:' + r.id;
    const group = groups.get(key) ?? {title: isPrivate(name) ? '微信私聊' : name.trim().replace(/\s+/g, ' ').slice(0, 48), events: []};
    group.events.unshift({id: Number(r.id), at: String(r.received_at), text: r.text.trim().replace(/\s+/g, ' ').slice(0, 96),
      replyCount: associated.length, latestReply});
    groups.set(key, group);
  }
  return Array.from(groups, ([key, group]) => ({...group, token: digest([owner, scope, key, hours, group])}));
}

// Rebuild the preview on confirmation. Never accept a client-supplied title, source,
// unvalidated event id, or a silently expanded topic after a later inbound message.
export function importWeixin(app: App, selection: any) {
  if (selection === undefined) {
    if (weixinTopics(app, 4).length) throw new Error('请先预览并选择要导入的微信话题');
    return {seed: [] as number[], title: ''};
  }
  const group = weixinTopics(app, selection?.hours).find(x => x.token === selection.token);
  if (!group) throw new Error('微信话题已变化或超出时间范围，请重新预览');
  const ids = selection.ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > group.events.length) throw new Error('请选择要导入的消息');
  const seed = group.events.filter(e => ids.includes(e.id)).map(e => e.id);
  if (seed.length !== ids.length) throw new Error('只能选择当前微信话题内的消息');
  // Freeze the set of replies at confirmation. No later channel messages may enter
  // this conversation or its model context through a shared trace.
  const replyIds=JSON.stringify(app.store.db.prepare(`SELECT em.message_id AS id
    FROM execution_trace_messages em JOIN messages m ON m.id=em.message_id
    WHERE m.owner_id=? AND em.event_id IN (SELECT value FROM json_each(?)) ORDER BY em.message_id`)
    .all(app.config.owner.id,JSON.stringify(seed)).map(r=>Number(r.id)));
  const existing = app.store.db.prepare(`SELECT s.id FROM lab_sessions s JOIN lab_imports i ON i.session_id=s.id
    WHERE s.principal IS NULL AND s.seed_events=? AND i.reply_ids=? ORDER BY s.created_at DESC LIMIT 1`)
    .get(JSON.stringify(seed),replyIds);
  return {seed, replyIds, title: '微信 · ' + group.title, existing: existing && String(existing.id)};
}

function preferences(app: App) {
  const store = app.control.preferences;
  const raw = store.loadRaw();
  const owner = app.config.owner.id;
  const reads = new Map(app.store.db.prepare('SELECT digest,last_read FROM preference_reads WHERE owner=?').all(owner).map(r => [r.digest,r.last_read]));
  const included = new Set(sanitizePreferences(raw).split('\n'));
  const items = raw.split(/\r?\n/).flatMap((line, index) => {
    const text = line.trim();
    if (!text || /^<!--.*-->$/.test(text)) return [];
    const hidden = isPrivate(text);
    return [{index, text: hidden ? '' : text, hidden, lastRead: hidden ? undefined : reads.get(personalDigest(owner,text)), included: !hidden && included.has(text)}];
  });
  return {version: digest(raw), editable: Boolean(store.path), items};
}

function changePreference(app: App, input: any) {
  const store = app.control.preferences;
  if (!store.path) return fail('未配置本机偏好文件');
  const raw = store.loadRaw();
  if (input.version !== digest(raw)) return fail('偏好已在别处更新，请刷新后再编辑', 409);
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  if (input.action !== 'add' && (!Number.isInteger(input.index) || !lines[input.index]?.trim())) return fail('请重新选择偏好');
  if (input.action === 'remove') lines.splice(input.index, 1);
  else {
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    if (!text || text.length > 2000 || /[\r\n]/.test(text) || !sanitizePreferences(text)) return fail('请输入一条生活或工具偏好，不含私密资料、密码或密钥');
    if (isPrivate(text)) return fail('请勿保存个人资料、密码、验证码或密钥');
    if (input.action === 'edit') lines[input.index] = text;
    else if (input.action === 'add') {
      if (!lines.at(-1)) lines.pop();
      lines.push(text);
    } else return fail('不支持此操作');
  }
  try { store.save(lines.join('\n')); }
  catch { return fail('未保存。请检查偏好文件权限，并清除私密资料或凭据'); }
  const owner = app.config.owner.id;
  const keys = lines.map(line => personalDigest(owner,line.trim()));
  app.store.db.prepare('DELETE FROM preference_reads WHERE owner=? AND digest NOT IN (SELECT value FROM json_each(?))').run(owner, JSON.stringify(keys));
  return ok(preferences(app));
}

function settings(app: App) {
  const scope = binding(app) ?? app.control.profiles.scope('local', 'owner');
  const intake = app.store.db.prepare('SELECT stage,opened FROM private_intakes WHERE scope=?').get(scope);
  const invites = app.control.access.listInvites().map(i => {
    const usage = app.store.db.prepare('SELECT MAX(created_at) AS lastLogin FROM web_sessions WHERE invite_id=?').get(i.id);
    return {...i, label: isPrivate(i.label) ? '访客' : i.label, lastLogin: usage?.lastLogin};
  });
  return {
    preferences: preferences(app), invites, intake,
    devices: {mobile: app.config.mobile.enabled, computer: app.config.computer.enabled, weixin: Boolean(binding(app))},
  };
}

// Mounted only after LocalLab checks the owner principal and local request origin.
// Only explicit POST operations mutate preferences, grants, subscriptions or receipts.
export async function personalRequest(app: App, url: URL, method: string | undefined, input: any) {
  const route = url.pathname.slice('/api/lab/personal/'.length);
  if (method === 'GET') {
    if (route === 'settings') return ok(settings(app));
    if (route === 'weixin') {
      const hours = Number(url.searchParams.get('hours') ?? 4);
      return ok({hours, topics: weixinTopics(app, hours)});
    }
    if (route === 'reminders') return ok(reminders(app, url.searchParams.get('count')==='1'));
  }
  if (method === 'POST' && input && typeof input === 'object') {
    if (route === 'preferences') return changePreference(app, input);
    if (route === 'reminders') return changeReminder(app, input);
    if (route === 'revoke') {
      if (!app.control.access.listInvites().some(i => i.id === input.id && i.active)) return fail('此授权已失效', 409);
      const result = await app.control.revokeInvite(input.id);
      return ok({revoked: result.revoked, cancellationCount: result.cancelled.length});
    }
  }
  return fail('个人设置接口不存在', 404);
}
