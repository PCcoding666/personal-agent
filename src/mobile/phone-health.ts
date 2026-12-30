import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { reconnectAdb } from './mac-power.ts';
import { usesPortalVirtualDisplay } from './transport.ts';
import type { MobileOptions } from './runtime.ts';

// Phone health check: catch the failures that used to surface only as a failed task.
// 2026-11-23 15:30 every accessibility service was switched off and phone tasks failed until
// the user noticed; deviceidle does not expose HyperOS process freezes.
// Read-only: it never changes a phone setting, it only tells the owner what to fix.

export const PORTAL_PACKAGE = 'com.mobilerun.portal';
const PORTAL_A11Y_CLASS = 'MobilerunAccessibilityService';
const FAST_READ_VERSION_RE = /^(?:versionName=)?(?:[A-Za-z0-9._+-]+-)?pa([0-9]+)(?:[-.+_][A-Za-z0-9._+-]*)?$/i;
const FAST_READ_CAPABILITIES = new Set(['live_state', 'live-state', 'fast_read', 'fast-read']);

/** 识别支持极速读屏（/pa/live-state）的 Portal 版本（ASCII pa<N> 且 N>=4）或显式能力声明。 */
export function portalSupportsFastRead(
  versionOrDumpsys: string | null | undefined,
  capabilities?: readonly string[] | Record<string, unknown>,
): boolean {
  if (Array.isArray(capabilities)) {
    if (capabilities.some(cap => typeof cap === 'string' && FAST_READ_CAPABILITIES.has(cap.trim().toLowerCase()))) return true;
  } else if (capabilities && typeof capabilities === 'object') {
    for (const [key, val] of Object.entries(capabilities)) {
      if (FAST_READ_CAPABILITIES.has(key.trim().toLowerCase()) && val === true) return true;
    }
  }
  if (typeof versionOrDumpsys !== 'string') return false;
  const trimmed = versionOrDumpsys.trim();
  if (!trimmed) return false;
  for (const token of trimmed.split(/\s+/)) {
    const m = FAST_READ_VERSION_RE.exec(token);
    if (m && Number(m[1]) >= 4) return true;
  }
  return false;
}

/** Apps phone tasks open on the hidden display. Check Android deviceidle whitelist membership only. */
export const TASK_APPS: Record<string, string> = {
  'com.sankuai.meituan': '美团',
  'com.tencent.mm': '微信',
  'com.dianping.v1': '大众点评',
  'com.taobao.taobao': '淘宝',
  'ctrip.android.view': '携程旅行',
  'com.autonavi.minimap': '高德地图',
  [PORTAL_PACKAGE]: 'Mobilerun Portal',
};

/** 常见生活/工具应用包名映射，用于在 runtimeState 中向规划层提供手机端实际已安装的 App 列表。 */
export const KNOWN_APPS: Record<string, string> = {
  'com.sankuai.meituan': '美团',
  'com.meituan.retail.v.android': '小象超市',
  'com.dianping.v1': '大众点评',
  'com.taobao.taobao': '淘宝',
  'com.jingdong.app.mall': '京东',
  'com.xunmeng.pinduoduo': '拼多多',
  'com.wudaokou.hippo': '盒马',
  'com.yaya.zone': '叮咚买菜',
  'me.ele': '饿了么',
  'ctrip.android.view': '携程旅行',
  'com.autonavi.minimap': '高德地图',
  'com.baidu.BaiduMap': '百度地图',
  'com.MobileTicket': '12306',
  'com.ss.android.ugc.aweme': '抖音',
  'com.xingin.xhs': '小红书',
  'com.taobao.idlefish': '闲鱼',
  'com.eg.android.AlipayGphone': '支付宝',
  'com.tencent.mm': '微信',
  'com.android.chrome': 'Chrome',
  'com.sdu.didi.psnger': '滴滴出行',
  'com.taobao.trip': '飞猪',
  'tv.danmaku.bili': '哔哩哔哩',
  'com.tencent.qqlive': '腾讯视频',
};

export interface InstalledAppInfo {
  package: string;
  name: string;
}

export interface PhoneHealth {
  portal: 'ok' | 'unreachable';
  portalReason?: string;
  adb: 'ok' | 'unreachable' | 'not_configured';
  /** Portal pa5 on-device uid 2000 virtual display status (when running without ADB). */
  portalVirtualDisplay?: 'ok' | 'unavailable';
  portalVirtualDisplayReason?: string;
  /** Read over adb or Portal HTTP; absent when neither is observable. */
  accessibility?: 'on' | 'off' | 'crashed';
  /** Installed task apps not on the battery whitelist; absent when adb is unavailable. */
  restricted?: string[];
}

export interface PhoneHealthSnapshot extends PhoneHealth {
  checkedAt: string;
  installedApps?: InstalledAppInfo[];
}

const MARK = '@@PA_HEALTH@@';
const PHONE_SCRIPT = [
  'settings get secure accessibility_enabled',
  'settings get secure enabled_accessibility_services',
  'dumpsys accessibility | grep "Crashed services"',
  'dumpsys deviceidle whitelist',
  'pm list packages',
].join(`; echo ${MARK}; `);

function portalService(entry: string): boolean {
  const [pkg, cls = ''] = entry.trim().split('/');
  return pkg === PORTAL_PACKAGE && cls.endsWith(PORTAL_A11Y_CLASS);
}

/** Reads the combined output of PHONE_SCRIPT. */
export function parsePhoneState(out: string): { accessibility: 'on' | 'off' | 'crashed'; restricted: string[] } | undefined {
  const parts = out.split(MARK);
  if (parts.length !== 5) return undefined;
  const [enabledFlag, services, crashed, whitelist, packages] = parts.map(p => p.trim());
  const enabled = enabledFlag === '1' && services.split(':').some(portalService);
  const crashedNow = (/Crashed services:\{(.*)\}/.exec(crashed)?.[1] ?? '').split(/[{},\s]+/).some(portalService);
  const installed = new Set(packages.split('\n').map(l => l.trim().replace(/^package:/, '')).filter(Boolean));
  if (!installed.has(PORTAL_PACKAGE)) return undefined;  // not the phone we expect, or the command was cut short
  const unrestricted = new Set(whitelist.split('\n').map(l => l.trim().split(','))
    .filter(f => f.length >= 2 && (f[0] === 'user' || f[0] === 'system')).map(f => f[1]));
  const restricted = Object.entries(TASK_APPS).filter(([pkg]) => installed.has(pkg) && !unrestricted.has(pkg)).map(([, label]) => label);
  return { accessibility: !enabled ? 'off' : crashedNow ? 'crashed' : 'on', restricted };
}

/** 从 PHONE_SCRIPT（或纯 `pm list packages`）输出中提取已知已安装应用。 */
export function parseInstalledKnownApps(out: string): InstalledAppInfo[] {
  const parts = out.split(MARK);
  const pkgSection = parts.length === 5 ? parts[4] : out;
  const installed = new Set(
    pkgSection
      .split('\n')
      .map(l => l.trim().replace(/^package:/, ''))
      .filter(Boolean),
  );
  if (parts.length === 5 && !installed.has(PORTAL_PACKAGE)) return [];
  const seen = new Set<string>();
  const apps: InstalledAppInfo[] = [];
  for (const [pkg, name] of Object.entries(KNOWN_APPS)) {
    if (!installed.has(pkg) || seen.has(name)) continue;
    seen.add(name);
    apps.push({ package: pkg, name });
  }
  return apps.sort((a, b) => a.package.localeCompare(b.package));
}

interface Run { ok: boolean; stdout: string; code?: string }

function run(cmd: string, args: string[], timeoutMs: number, input?: string): Promise<Run> {
  return new Promise(done => {
    let stdout = '';
    let settled = false;
    const finish = (r: Run) => { if (!settled) { settled = true; clearTimeout(timer); done(r); } };
    const child = spawn(cmd, args, { stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'] });
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish({ ok: false, stdout, code: 'TIMEOUT' }); }, timeoutMs);
    child.stdout?.on('data', d => { stdout += d; });
    child.on('error', err => finish({ ok: false, stdout, code: (err as NodeJS.ErrnoException).code }));
    child.on('close', status => finish({ ok: status === 0, stdout }));
    if (input !== undefined) child.stdin?.end(input);
  });
}

export interface ProbeDeps {
  run?: typeof run;
  reconnect?: (serial: string) => Promise<void>;
  /** 工作台点重试时只读一次，不重拨正在使用的 adb 连接。 */
  quick?: boolean;
}

export interface SnapshotProbeDeps extends ProbeDeps {
  now?: () => Date;
}

interface PortalInspectPayload {
  accessibility?: 'on' | 'off' | 'crashed';
  portalVirtualDisplay?: 'ok' | 'unavailable';
  portalVirtualDisplayReason?: string;
  packages?: string[];
}

function parsePortalInspect(stdout: string): PortalInspectPayload | undefined {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const raw = JSON.parse(trimmed) as Record<string, unknown>;
    const out: PortalInspectPayload = {};
    if (raw.accessibility === 'on' || raw.accessibility === 'off' || raw.accessibility === 'crashed') {
      out.accessibility = raw.accessibility;
    }
    if (raw.portalVirtualDisplay === 'ok' || raw.portalVirtualDisplay === 'unavailable') {
      out.portalVirtualDisplay = raw.portalVirtualDisplay;
    }
    if (typeof raw.portalVirtualDisplayReason === 'string' && /^\w{1,50}$/.test(raw.portalVirtualDisplayReason)) {
      out.portalVirtualDisplayReason = raw.portalVirtualDisplayReason;
    }
    if (Array.isArray(raw.packages)) {
      out.packages = raw.packages.filter((p): p is string => typeof p === 'string' && p.length > 0);
    }
    return out;
  } catch {
    return undefined;
  }
}

function installedKnownAppsFromPackages(packages: readonly string[]): InstalledAppInfo[] {
  const installed = new Set(packages);
  const seen = new Set<string>();
  const apps: InstalledAppInfo[] = [];
  for (const [pkg, name] of Object.entries(KNOWN_APPS)) {
    if (!installed.has(pkg) || seen.has(name)) continue;
    seen.add(name);
    apps.push({ package: pkg, name });
  }
  return apps.sort((a, b) => a.package.localeCompare(b.package));
}

/** One probe for both callers; `snapshot: true` adds checkedAt and the installed known apps. */
export async function probePhone(config: MobileOptions, deps: SnapshotProbeDeps & { snapshot: true }): Promise<PhoneHealthSnapshot>;
export async function probePhone(config: MobileOptions, deps?: ProbeDeps): Promise<PhoneHealth>;
export async function probePhone(config: MobileOptions, deps: SnapshotProbeDeps & { snapshot?: boolean } = {}): Promise<PhoneHealth | PhoneHealthSnapshot> {
  const exec = deps.run ?? run;
  const http = /^https?:\/\//.test(config.device);
  const portalVd = usesPortalVirtualDisplay(config);
  const serial = portalVd ? undefined : (http ? config.adbSerial : config.device);
  const portalInput: Record<string, unknown> = { device: config.device, tokenFile: config.tokenFile };
  if (portalVd) {
    portalInput.inspect = true;
    portalInput.timeout = deps.quick ? 4 : 8;
    if (deps.snapshot) portalInput.includeApps = true;
  }
  const portalRun = http ? exec(resolve(config.python), ['scripts/mobile/portal_connection.py'], deps.quick ? 5_000 : 25_000,
    JSON.stringify(portalInput)) : undefined;
  let rawOut = '';
  let phone: ReturnType<typeof parsePhoneState>;
  if (serial) {
    const read = async () => {
      rawOut = (await exec('adb', ['-s', serial, 'shell', PHONE_SCRIPT], deps.quick ? 5_000 : 15_000)).stdout;
      return parsePhoneState(rawOut);
    };
    phone = await read();
    if (!phone && !deps.quick) {
      // A Mac sleep leaves a half-open link; redial once before calling adb down.
      await (deps.reconnect ?? reconnectAdb)(serial);
      phone = await read();
    }
  }
  // USB 模式没有 HTTP 地址，依据同一设备的 Portal 包和无障碍状态判断。
  const portal: Run = portalRun ? await portalRun : { ok: !!phone, stdout: '', code: 'ADB' };
  const detail = portal.stdout.trim();
  const inspected = portal.ok ? parsePortalInspect(detail) : undefined;
  const health: PhoneHealth = {
    portal: portal.ok ? 'ok' : 'unreachable',
    ...(portal.ok ? {} : { portalReason: portal.code ?? (/^\w{1,50}$/.test(detail) ? detail : undefined) }),
    adb: !serial ? 'not_configured' : phone ? 'ok' : 'unreachable',
    ...(inspected?.portalVirtualDisplay ? { portalVirtualDisplay: inspected.portalVirtualDisplay } : {}),
    ...(inspected?.portalVirtualDisplayReason ? { portalVirtualDisplayReason: inspected.portalVirtualDisplayReason } : {}),
    ...(phone ?? (inspected?.accessibility ? { accessibility: inspected.accessibility } : {})),
  };
  if (!deps.snapshot) return health;
  const installedApps = phone
    ? parseInstalledKnownApps(rawOut)
    : inspected?.packages?.length
      ? installedKnownAppsFromPackages(inspected.packages)
      : undefined;
  return {
    checkedAt: (deps.now ?? (() => new Date()))().toISOString(),
    ...health,
    ...(installedApps?.length ? { installedApps } : {}),
  };
}

export async function probePhoneSnapshot(config: MobileOptions, deps: SnapshotProbeDeps = {}): Promise<PhoneHealthSnapshot> {
  return probePhone(config, { ...deps, snapshot: true });
}

export const A11Y_PATH = '设置 → 更多设置 → 无障碍 → 已下载的应用 → Mobilerun Portal（也可在设置里搜索“无障碍”）';

/** One line per check, for `pa mobile health`. */
export function describeHealth(h: PhoneHealth, serial?: string): string {
  const lines = [
    `Portal：${h.portal === 'ok' ? '连得上' : `连不上${h.portalReason ? `（${h.portalReason}）` : ''}`}`,
    ...(h.portalVirtualDisplay
      ? [`Portal 虚拟屏：${h.portalVirtualDisplay === 'ok' ? '就绪（免电脑单 APK）' : `未就绪${h.portalVirtualDisplayReason ? `（${h.portalVirtualDisplayReason}）` : ''}`}`]
      : [`网络调试：${h.adb === 'ok' ? `连得上（${serial}）` : h.adb === 'unreachable' ? `连不上（${serial}）` : '未配置 mobile.adbSerial'}`]),
  ];
  if (h.accessibility) lines.push(`Portal 无障碍服务：${{ on: '已开启', off: '已关闭', crashed: '已崩溃' }[h.accessibility]}`);
  if (h.restricted) lines.push(`未列入 Android 待机白名单：${h.restricted.length ? h.restricted.join('、') : '无'}`);
  return lines.join('\n');
}

interface Issue { signature: string; text: string }

const UNREACHABLE_TICKS = 2;
export const HEALTH_INTERVAL_MS = 3 * 60_000;

const RECOVERED: Record<string, string> = {
  portal: '手机上的 Portal 已重新连上。',
  adb: '手机的网络调试已重新连上，任务恢复在后台虚拟屏运行。',
  portalVd: '手机上的 Portal 免电脑虚拟屏服务已恢复。',
  a11y: 'Mobilerun Portal 的无障碍服务已恢复。',
  battery: '已巡检的任务应用均在 Android 待机白名单内。',
};

/** null = checked and healthy; a missing key = not observable this round, so its last state stands. */
function issues(h: PhoneHealth, misses: { portal: number; adb: number }, serial?: string): Map<string, Issue | null> {
  const out = new Map<string, Issue | null>();
  if (misses.portal >= UNREACHABLE_TICKS) out.set('portal', {
    signature: 'unreachable',
    text: '连不上手机上的 Mobilerun Portal，手机任务暂时做不了。请看看手机是否联网、Tailscale 是否开着、Portal 是否还在运行。',
  });
  else if (h.portal === 'ok') out.set('portal', null);
  // With the Portal down too the phone is simply offline; the Portal message covers it.
  if (h.adb !== 'not_configured' && h.portal === 'ok') {
    if (misses.adb >= UNREACHABLE_TICKS) out.set('adb', {
      signature: 'unreachable',
      text: `手机的网络调试（${serial}）连不上：后台虚拟屏和冻结检测暂时用不了，任务会改在主屏跑（需要解锁）。手机重启过的话，要插一次 USB 执行 adb tcpip 5555。`,
    });
    else if (h.adb === 'ok') out.set('adb', null);
  }
  if (h.portalVirtualDisplay && h.portal === 'ok') {
    out.set('portalVd', h.portalVirtualDisplay === 'ok' ? null : {
      signature: h.portalVirtualDisplayReason ?? 'unavailable',
      text: `手机上的 Portal 免电脑虚拟屏底座未就绪（${h.portalVirtualDisplayReason ?? 'unavailable'}），请检查 Portal 应用中的无线配对或后台底座状态。`,
    });
  }
  if (h.accessibility) out.set('a11y', h.accessibility === 'on' ? null : {
    signature: h.accessibility,
    text: `Mobilerun Portal 的无障碍服务${h.accessibility === 'off' ? '被关掉了' : '崩溃了'}，所有手机任务都会失败。请在手机上重新打开：${A11Y_PATH}。`,
  });
  if (h.restricted) out.set('battery', h.restricted.length ? {
    signature: h.restricted.join('、'),
    text: `未列入 Android 待机白名单：${h.restricted.join('、')}。此项不能判断小米省电策略或进程是否被冻结。`,
  } : null);
  return out;
}

export interface HealthStateFile {
  load(): Record<string, string>;
  save(active: Record<string, string>): void;
  loadSnapshot?(): PhoneHealthSnapshot | undefined;
  saveSnapshot?(snapshot: PhoneHealthSnapshot): void;
}

export function healthStateFile(path: string): HealthStateFile {
  const readAll = (): { active?: Record<string, string>; snapshot?: PhoneHealthSnapshot } => {
    try { return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}; } catch { return {}; }
  };
  const writeAll = (data: { active: Record<string, string>; snapshot?: PhoneHealthSnapshot }) => {
    try { writeFileSync(path, JSON.stringify(data, null, 2) + '\n'); } catch { /* best effort: worst case one repeat alert after a restart */ }
  };
  return {
    load() {
      return readAll().active ?? {};
    },
    save(active) {
      const existing = readAll();
      writeAll({ ...(existing.snapshot ? { snapshot: existing.snapshot } : {}), active });
    },
    loadSnapshot() {
      return readAll().snapshot;
    },
    saveSnapshot(snapshot) {
      const existing = readAll();
      writeAll({ active: existing.active ?? {}, snapshot });
    },
  };
}

export interface HealthWatch {
  probe: () => Promise<PhoneHealth | PhoneHealthSnapshot>;
  /** A running phone task reports its own failures; never probe under it. */
  busy: () => boolean;
  notify: (text: string) => Promise<void>;
  log: (text: string) => void;
  intervalMs: number;
  serial?: string;
  state?: HealthStateFile;
  now?: () => number;
  onSample?: (snapshot: PhoneHealthSnapshot) => void;
}

/**
 * Returns a tick that probes the phone and messages the owner once per new problem and once when it clears.
 * Unreachable links must fail twice in a row; readings over adb are definitive and alert at once.
 */
export function watchPhoneHealth(w: HealthWatch): () => Promise<void> {
  const now = w.now ?? Date.now;
  const active: Record<string, string> = w.state?.load() ?? {};
  const misses = { portal: 0, adb: 0 };
  let last: number | undefined;
  let working = false;
  return async () => {
    if (working || w.busy()) return;
    working = true;
    try {
      // A long gap means the Mac slept: failures from before it are not "in a row".
      const t = now();
      if (last !== undefined && t - last > 2 * w.intervalMs) misses.portal = misses.adb = 0;
      last = t;
      const h = await w.probe();
      const snapshot: PhoneHealthSnapshot = 'checkedAt' in h ? h : { ...h, checkedAt: new Date(t).toISOString() };
      w.state?.saveSnapshot?.(snapshot);
      w.onSample?.(snapshot);
      misses.portal = h.portal === 'ok' ? 0 : misses.portal + 1;
      misses.adb = h.adb === 'unreachable' ? misses.adb + 1 : 0;
      const lines: string[] = [];
      for (const [key, issue] of issues(h, misses, w.serial)) {
        if (issue && active[key] !== issue.signature) {
          lines.push(issue.text);
          active[key] = issue.signature;
        } else if (!issue && active[key] !== undefined) {
          lines.push(RECOVERED[key]);
          delete active[key];
        }
      }
      if (!lines.length) return;
      w.state?.save(active);
      const text = lines.length === 1 ? `手机巡检：${lines[0]}` : `手机巡检：\n${lines.map(l => `- ${l}`).join('\n')}`;
      w.log(text);
      await w.notify(text);
    } finally {
      working = false;
    }
  };
}
