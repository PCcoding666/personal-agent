// 「重试」时的实时重新选路辅助：
// 1. 优先恢复因手机离线/暂停降级前记录的只读手机任务；
// 2. 若旧卡片是失败的公开检索/云电脑任务且用户未手选过特定通道，则按当前路由规则重新判断是否应走手机实时通道；
// 3. 严格遵守只读白名单、访客权限与审批边界，不把写操作/取号/私密填表绕过确认闸门。
import type { App } from '../app.ts';
import type { MobileFallback } from '../core/types.ts';
import { FOLLOW_UP_LIMIT } from '../control/follow-ups.ts';
import { nearbyDecision } from '../mobile/nearby.ts';
import { SCENARIO_PACKAGE } from '../mobile/runtime.ts';
import { buildMobileFallbackFromIntent, detectRealtimeMobileIntent } from '../router/live-intent.ts';
import { KNOWN_APPS } from '../mobile/phone-health.ts';
import { FAST_MOBILE_APPS, resolveFastMobileApp } from './live-fast-route.ts';
import { labTaskOrigin } from './lab-status.ts';

// 收紧“多”的前文边界，避免“拼多多 App / 拼多多平台”被误命中
const MULTI_APP_CUE_RE = /(?:跨\s*(?:app|应用|平台)|(?<!拼多)多\s*(?:个|款|家)?\s*(?:app|应用|平台)|(?:两|几|各)[个家]\s*(?:app|应用|平台)|哪个\s*(?:app|应用|平台)|哪家\s*(?:app|平台))/iu;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const EXTRA_COMPARE_APPS: ReadonlyArray<readonly [string, RegExp]> = [
  ['com.sdu.didi.psnger', /滴滴/u],
  ['com.tmall.wireless', /天猫/u],
  ['com.suning.mobile.ebuy', /苏宁(?:易购)?/u],
  ['com.achievo.vipshop', /唯品会/u],
  ['com.shizhuang.duapp', /得物/u],
];
const MULTI_APP_BY_PACKAGE: ReadonlyArray<readonly RegExp[]> = (() => {
  const byPkg = new Map<string, RegExp[]>();
  const push = (pkg: string, re: RegExp) => {
    const list = byPkg.get(pkg) ?? [];
    list.push(re);
    byPkg.set(pkg, list);
  };
  for (const [re, _name, pkg] of FAST_MOBILE_APPS) push(pkg, re);
  for (const [pkg, name] of Object.entries(KNOWN_APPS)) {
    const isAscii = /^[A-Za-z0-9]+$/.test(name);
    push(pkg, isAscii ? new RegExp(`\\b${escapeRe(name)}\\b`, 'iu') : new RegExp(escapeRe(name), 'u'));
  }
  for (const [pkg, re] of EXTRA_COMPARE_APPS) push(pkg, re);
  return [...byPkg.values()];
})();

/** 识别提及多个 App（按包名去重合并 FAST_MOBILE_APPS 与 KNOWN_APPS）或明确要求跨 App/跨平台比价的指令。 */
export function isMultiAppMobileQuery(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (MULTI_APP_CUE_RE.test(trimmed)) return true;
  let hits = 0;
  for (const patterns of MULTI_APP_BY_PACKAGE) {
    if (patterns.some(re => re.test(trimmed))) hits += 1;
    if (hits > 1) return true;
  }
  return false;
}

function hasMultiAppSwitch(fallback: MobileFallback): boolean {
  const args = fallback.args as Record<string, unknown> | undefined;
  return Boolean(
    (Array.isArray(args?.switchAppNames) && args.switchAppNames.length > 0)
    || (Array.isArray(args?.switchApps) && args.switchApps.length > 0),
  );
}

function legacyFallback(app: App, eventId: number, taskId: string, kind: string, instruction: string): MobileFallback | undefined {
  // 旧版没有保存原手机参数。仅对同一事件、同一任务带有自动降级回执的旧卡片重建。
  const ack = app.store.db.prepare(`SELECT json_extract(m.body,'$.text') AS text
    FROM execution_trace_messages em JOIN messages m ON m.id=em.message_id
    WHERE em.event_id=? AND json_extract(m.body,'$.taskId')=? ORDER BY m.id LIMIT 1`)
    .get(eventId, taskId) as { text?: string } | undefined;
  const suffix = kind === 'computer_task' ? '已为你改用云电脑浏览器查询。' : '先为你改用公开网页检索。';
  if (!ack?.text?.startsWith('手机当前不可用（') || !ack.text.endsWith(suffix)) return;
  if (isMultiAppMobileQuery(instruction)) return;
  const nearby = nearbyDecision(instruction);
  if (nearby?.action === 'new_task' && nearby.kind === 'mobile_task' && nearby.args) {
    return { title: nearby.title, args: nearby.args };
  }
  const realtime = detectRealtimeMobileIntent(instruction);
  if (realtime) return buildMobileFallbackFromIntent(instruction, realtime);
}

/** 追溯本次重试链，判断用户是否曾明确点击过「改用公开网页检索/云电脑/手机/编程助手」等手选通道。 */
export function hasManualChannelChoice(app: App, session: string, taskId: string, instruction: string): boolean {
  let currentId = taskId;
  for (let depth = 0; depth < FOLLOW_UP_LIMIT; depth++) {
    const task = app.store.getTask(currentId);
    const origin = labTaskOrigin(app, currentId);
    if (!task || origin?.source !== 'lab:' + session) return false;
    const event = app.store.getEvent(origin.id);
    if (!event || event.taskId !== currentId) return false;
    const cp = task.checkpoint as { followUpOf?: string } | undefined;
    const link = (event.payload as { followUp?: { from?: string; path?: string; instruction?: string } } | undefined)?.followUp;
    if (!link && !cp?.followUpOf) return false;
    if (link?.path && link.path !== 'retry') return true;
    if (!link?.from || link.from !== cp?.followUpOf || link.instruction !== instruction) return false;
    currentId = link.from;
  }
  return false;
}

export function labMobileFallback(app: App, session: string, taskId: string, instruction: string): MobileFallback | undefined {
  let currentId = taskId;
  for (let depth = 0; depth < FOLLOW_UP_LIMIT; depth++) {
    const task = app.store.getTask(currentId);
    const origin = labTaskOrigin(app, currentId);
    if (!task || !['public_lookup', 'computer_task'].includes(task.kind) || origin?.source !== 'lab:' + session) return;
    const event = app.store.getEvent(origin.id);
    if (!event || event.taskId !== currentId) return;
    const cp = task.checkpoint as { followUpOf?: string; mobileFallback?: MobileFallback; args?: Record<string, unknown> } | undefined;
    const link = (event.payload as { followUp?: { from: string; path: string; instruction: string } } | undefined)?.followUp;
    if (link || cp?.followUpOf) {
      if (link?.path !== 'retry' || !link.from || link.from !== cp?.followUpOf || link.instruction !== instruction) return;
      currentId = link.from;
      continue;
    }
    if (event.text !== instruction) return;
    if (cp?.mobileFallback) return cp.mobileFallback;
    const goal = task.kind === 'computer_task' ? cp?.args?.goal : cp?.args?.query;
    if (goal === instruction) return legacyFallback(app, origin.id, currentId, task.kind, instruction);
  }
}

export interface RetryMobileTarget {
  fallback: MobileFallback;
  source: 'degraded_fallback' | 'reroute_rule';
}

/**
 * 为失败或降级任务的「重试」重新判断移动端路由目标：
 * - 若有显式/历史降级记录，优先恢复；
 * - 若无降级记录且用户未手选网页通道，则按最新路由规则（附近餐厅 / 强实时查价 / 管理员快轨单 App）重新判定。
 */
export function resolveRetryMobileTarget(
  app: App,
  session: string,
  taskId: string,
  instruction: string,
  opts: { isLlmRouter: boolean; guestApps?: readonly string[] },
): RetryMobileTarget | undefined {
  if (hasManualChannelChoice(app, session, taskId, instruction)) return undefined;
  const multiApp = isMultiAppMobileQuery(instruction);
  const saved = labMobileFallback(app, session, taskId, instruction);
  if (saved && (!multiApp || hasMultiAppSwitch(saved))) return { fallback: saved, source: 'degraded_fallback' };

  const task = app.store.getTask(taskId);
  if (!task || !['public_lookup', 'computer_task'].includes(task.kind)) return undefined;

  const trimmed = instruction.trim();
  if (!trimmed || multiApp) return undefined;

  let candidate: MobileFallback | undefined;
  const nearby = nearbyDecision(trimmed);
  if (nearby?.action === 'new_task' && nearby.kind === 'mobile_task' && nearby.args) {
    candidate = { title: nearby.title, args: nearby.args };
  }
  if (!candidate) {
    const realtime = detectRealtimeMobileIntent(trimmed);
    if (realtime) candidate = buildMobileFallbackFromIntent(trimmed, realtime);
  }
  if (!candidate && opts.isLlmRouter && !opts.guestApps) {
    const fastApp = resolveFastMobileApp(trimmed, 'auto');
    if (fastApp) candidate = buildMobileFallbackFromIntent(trimmed, { appName: fastApp.name, expectedPackage: fastApp.pkg });
  }
  if (!candidate) return undefined;
  // 访客未获授权的 App 不由规则主动改派给手机；有显式降级记录的访客权限变化则在上方 degraded_fallback 路径显式拦截。
  if (opts.guestApps && !canRestoreMobile(candidate, opts.guestApps)) return undefined;
  return { fallback: candidate, source: 'reroute_rule' };
}

export function canRestoreMobile({ args }: MobileFallback, guestApps?: readonly string[]): boolean {
  if (!args || args.takeTicket || args.writeAction || args.privateFormOnly || args.currentApp || args.scenario === 'event_registration' || args.scenario === 'meituan_waima') return false;
  const pkg = Object.hasOwn(SCENARIO_PACKAGE, String(args.scenario)) ? SCENARIO_PACKAGE[String(args.scenario)] : undefined;
  if (!pkg && args.scenario !== 'generic_mobile') return false;
  if (!guestApps) return true;
  const target = pkg ?? args.expectedPackage;
  return typeof target === 'string' && guestApps.includes(target) && !args.switchAppNames;
}
