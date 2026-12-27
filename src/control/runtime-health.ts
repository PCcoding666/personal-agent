// 运行态健康与设备能力缓存：把手机 Portal/无障碍/已安装应用 与 云电脑健康态注入 Router，消除盲飞。
import { existsSync, readFileSync, statSync } from 'node:fs';
import type { MobileOptions } from '../mobile/runtime.ts';
import { KNOWN_APPS, probePhoneSnapshot, type InstalledAppInfo, type PhoneHealthSnapshot } from '../mobile/phone-health.ts';
import { usesPortalVirtualDisplay } from '../mobile/transport.ts';
import type { Clock } from './store.ts';

export interface RouterPhoneHealth {
  online: boolean | 'unknown';
  portal?: 'ok' | 'unreachable';
  portalReason?: string;
  portalVirtualDisplay?: 'ok' | 'unavailable';
  accessibility?: 'on' | 'off' | 'crashed';
  adb?: 'ok' | 'unreachable' | 'not_configured';
  checkedAt?: string;
  stale?: boolean;
  reason?: string;
}

export interface RouterComputerHealth {
  online: boolean | 'unknown';
  checkedAt?: string;
  error?: string;
  stale?: boolean;
}

const PHONE_OFFLINE_PATTERNS =
  /portal_timeout|portal_refused|portal_unavailable|device offline|unreachable|无障碍服务(?:未启用|被关掉|崩溃)|连不上手机|连接失败|TIMEOUT|ConnectError|ConnectionRefused|ECONNREFUSED|ETIMEDOUT/i;

const DEFAULT_LIVE_PROBE_TIMEOUT_MS = 4_500;

export class RuntimeHealthCache {
  private phone?: PhoneHealthSnapshot;
  private computer?: { ok: boolean; checkedAt: string; error?: string };
  private now: Clock;
  private staleMs: number;
  private probeTimeoutMs: number;
  private probeOverride?: (config: MobileOptions, opts: { quick: boolean; now: Clock }) => Promise<PhoneHealthSnapshot>;

  constructor(opts: {
    phoneHealthFile?: string;
    now?: Clock;
    staleMs?: number;
    probeTimeoutMs?: number;
    probe?: (config: MobileOptions, opts: { quick: boolean; now: Clock }) => Promise<PhoneHealthSnapshot>;
  } = {}) {
    this.now = opts.now ?? (() => new Date());
    this.staleMs = opts.staleMs ?? 10 * 60_000;
    this.probeTimeoutMs = opts.probeTimeoutMs ?? DEFAULT_LIVE_PROBE_TIMEOUT_MS;
    this.probeOverride = opts.probe;
    if (opts.phoneHealthFile) this.loadPhoneFile(opts.phoneHealthFile);
  }

  /** 仅供测试注入自定义实时探活函数，避免触发真实本机 ADB/Portal。 */
  setProbe(probe?: (config: MobileOptions, opts: { quick: boolean; now: Clock }) => Promise<PhoneHealthSnapshot>): void {
    this.probeOverride = probe;
  }

  private loadPhoneFile(path: string): void {
    try {
      if (!existsSync(path)) return;
      const raw = JSON.parse(readFileSync(path, 'utf8')) as {
        active?: Record<string, string>;
        snapshot?: PhoneHealthSnapshot;
      };
      if (raw.snapshot && typeof raw.snapshot.portal === 'string') {
        this.phone = raw.snapshot;
        return;
      }
      if (raw.active && (raw.active.portal === 'unreachable' || raw.active.a11y)) {
        const checkedAt = statSync(path).mtime.toISOString();
        this.phone = {
          checkedAt,
          portal: raw.active.portal === 'unreachable' ? 'unreachable' : 'ok',
          ...(raw.active.portal === 'unreachable' ? { portalReason: 'cached_unreachable' } : {}),
          adb: raw.active.adb === 'unreachable' ? 'unreachable' : 'not_configured',
          ...(raw.active.a11y === 'off' || raw.active.a11y === 'crashed'
            ? { accessibility: raw.active.a11y }
            : {}),
        };
      }
    } catch {
      /* 忽略损坏的健康状态文件，等下一轮巡检写入 */
    }
  }

  recordPhone(snapshot: PhoneHealthSnapshot): void {
    const installedApps = snapshot.installedApps ?? this.phone?.installedApps;
    this.phone = {
      ...snapshot,
      ...(installedApps?.length ? { installedApps } : {}),
    };
  }

  /** 带短超时与异常兜底的轻量实时探活，绝不挂死调用方，并将最新状态落入健康缓存。 */
  async probeLive(config: MobileOptions, opts?: { timeoutMs?: number }): Promise<PhoneHealthSnapshot> {
    const timeoutMs = opts?.timeoutMs ?? this.probeTimeoutMs;
    const probe = this.probeOverride ?? probePhoneSnapshot;
    let timer: NodeJS.Timeout | undefined;
    try {
      const snapshot = await Promise.race([
        probe(config, { quick: true, now: this.now }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(Object.assign(new Error('probe_timeout'), { code: 'PROBE_TIMEOUT' }));
          }, timeoutMs);
          timer.unref();
        }),
      ]);
      this.recordPhone(snapshot);
      return snapshot;
    } catch (err) {
      const isTimeout = (err as { code?: string })?.code === 'PROBE_TIMEOUT' || (err as Error)?.message === 'probe_timeout';
      const failed: PhoneHealthSnapshot = {
        checkedAt: this.now().toISOString(),
        portal: 'unreachable',
        portalReason: isTimeout ? 'PROBE_TIMEOUT' : 'PROBE_ERROR',
        adb: 'unreachable',
      };
      this.recordPhone(failed);
      return failed;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** 不复用十分钟缓存。只更新路由健康态，不触发巡检通知或修改手机设置。 */
  async refreshForRetry(config: MobileOptions, opts?: { timeoutMs?: number }): Promise<string | undefined> {
    const snapshot = await this.probeLive(config, opts);
    const reason = this.phoneOfflineReason();
    if (reason) return reason;
    if (config.virtualDisplay) {
      if (usesPortalVirtualDisplay(config)) {
        if (snapshot.portalVirtualDisplay && snapshot.portalVirtualDisplay !== 'ok') {
          return 'Portal 后台虚拟屏底座未就绪，请检查手机上的 Mobilerun Portal 服务状态。';
        }
      } else if (snapshot.adb !== 'ok') {
        return '后台虚拟屏所需的 ADB 未连接，请检查手机调试连接。';
      }
    }
  }

  /**
   * 强实时移动端意图入口的防盲派探活：
   * - 缓存新鲜（未超过 staleMs）且非 unknown 时直接复用（0ms）；
   * - 缓存过期（stale）或刚重启未知（unknown）时做一次带短超时的实时探活，确认真在线后再放行手机，超时/离线立即转显式降级。
   */
  async ensureFreshForLiveIntent(config: MobileOptions, opts?: { timeoutMs?: number }): Promise<string | undefined> {
    if (!config.enabled || !config.device) return undefined;
    const ph = this.snapshotForRouter({ mobileEnabled: true, computerEnabled: false }).phoneHealth;
    if (ph && ph.online !== 'unknown' && !ph.stale) {
      return ph.online === false ? ph.reason : undefined;
    }
    const hasCustomProbe = Boolean(this.probeOverride)
      || this.probeLive !== RuntimeHealthCache.prototype.probeLive
      || this.refreshForRetry !== RuntimeHealthCache.prototype.refreshForRetry;
    // 未注入探活桩的隔离单测（NODE_TEST_CONTEXT 或 config.run 桩且从未写入健康态）不触发本机真实 ADB/Portal。
    if ((process.env.NODE_TEST_CONTEXT || typeof config.run === 'function') && !hasCustomProbe && !this.phone) return undefined;
    if (this.refreshForRetry !== RuntimeHealthCache.prototype.refreshForRetry) {
      try {
        const reason = await this.refreshForRetry(config, opts);
        if (reason && this.phone?.portal === 'ok') {
          this.recordPhone({ checkedAt: this.now().toISOString(), portal: 'unreachable', portalReason: reason.slice(0, 120), adb: 'unreachable' });
        } else if (reason && !this.phone) {
          this.recordPhone({ checkedAt: this.now().toISOString(), portal: 'unreachable', portalReason: reason.slice(0, 120), adb: 'unreachable' });
        } else if (!reason && (!this.phone || this.isStale(this.phone.checkedAt) || this.phone.portal !== 'ok')) {
          this.reportPhoneOk();
        }
        return reason;
      } catch (err) {
        const isTimeout = (err as { code?: string })?.code === 'PROBE_TIMEOUT' || /timeout|超时/i.test((err as Error)?.message ?? '');
        this.recordPhone({
          checkedAt: this.now().toISOString(),
          portal: 'unreachable',
          portalReason: isTimeout ? 'PROBE_TIMEOUT' : 'PROBE_ERROR',
          adb: 'unreachable',
        });
        return this.phoneOfflineReason();
      }
    }
    await this.probeLive(config, opts);
    return this.phoneOfflineReason();
  }

  reportPhoneOk(): void {
    const checkedAt = this.now().toISOString();
    this.phone = {
      ...(this.phone ?? { adb: 'not_configured' as const }),
      checkedAt,
      portal: 'ok',
      portalReason: undefined,
      accessibility: this.phone?.accessibility === 'off' || this.phone?.accessibility === 'crashed' ? 'on' : this.phone?.accessibility,
    };
  }

  reportPhoneFailure(reason: string): void {
    if (!PHONE_OFFLINE_PATTERNS.test(reason)) return;
    const checkedAt = this.now().toISOString();
    const a11yOff = /无障碍服务(?:未启用|被关掉|崩溃)/i.test(reason);
    this.phone = {
      ...(this.phone ?? { adb: 'not_configured' as const }),
      checkedAt,
      portal: a11yOff ? (this.phone?.portal ?? 'ok') : 'unreachable',
      ...(a11yOff ? { accessibility: /崩溃/.test(reason) ? 'crashed' : 'off' } : { portalReason: reason.slice(0, 120) }),
    };
  }

  recordComputer(ok: boolean, error?: string): void {
    this.computer = {
      ok,
      checkedAt: this.now().toISOString(),
      ...(error ? { error: error.slice(0, 200) } : {}),
    };
  }

  private isStale(iso?: string): boolean {
    if (!iso) return true;
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return true;
    return this.now().getTime() - ts > this.staleMs;
  }

  phoneOfflineReason(): string | undefined {
    const p = this.phone;
    if (!p) return undefined;
    if (p.portal !== 'ok') {
      if (p.portalReason === 'PROBE_TIMEOUT') {
        return '探测手机连接超时，手机当前不可达。请检查手机网络、Tailscale 和 Portal 服务。';
      }
      if (p.portalReason === 'PROBE_ERROR') {
        return '探测手机连接失败，手机当前不可达。请检查手机网络、Tailscale 和 Portal 服务。';
      }
      return `手机上的 Mobilerun Portal 暂时连不上${p.portalReason ? `（${p.portalReason}）` : ''}。请检查手机网络、Tailscale 和 Portal 服务。`;
    }
    if (p.accessibility && p.accessibility !== 'on') {
      return `手机 Mobilerun Portal 的无障碍服务${p.accessibility === 'crashed' ? '已崩溃' : '未开启'}，需要在手机「设置 → 无障碍」重新打开。`;
    }
    return undefined;
  }

  installedAppsFor(guestApps?: readonly string[]): InstalledAppInfo[] | undefined {
    const list = this.phone?.installedApps;
    if (!list?.length) {
      if (!guestApps) return undefined;
      return guestApps.filter(pkg => pkg in KNOWN_APPS).map(pkg => ({ package: pkg, name: KNOWN_APPS[pkg] }));
    }
    if (!guestApps) return list;
    const allowed = new Set(guestApps);
    return list.filter(app => allowed.has(app.package));
  }

  snapshotForRouter(opts: {
    mobileEnabled: boolean;
    computerEnabled: boolean;
    guestApps?: readonly string[];
  }): {
    phoneHealth?: RouterPhoneHealth;
    installedMobileApps?: string[];
    computerHealth?: RouterComputerHealth;
  } {
    const out: {
      phoneHealth?: RouterPhoneHealth;
      installedMobileApps?: string[];
      computerHealth?: RouterComputerHealth;
    } = {};

    if (opts.mobileEnabled) {
      if (!this.phone) {
        out.phoneHealth = { online: 'unknown' };
      } else {
        const reason = this.phoneOfflineReason();
        const online = !reason;
        out.phoneHealth = {
          online,
          portal: this.phone.portal,
          ...(this.phone.portalReason ? { portalReason: this.phone.portalReason } : {}),
          ...(this.phone.portalVirtualDisplay ? { portalVirtualDisplay: this.phone.portalVirtualDisplay } : {}),
          ...(this.phone.accessibility ? { accessibility: this.phone.accessibility } : {}),
          adb: this.phone.adb,
          checkedAt: this.phone.checkedAt,
          stale: this.isStale(this.phone.checkedAt),
          ...(reason ? { reason } : {}),
        };
      }
      const apps = this.installedAppsFor(opts.guestApps);
      if (apps?.length) {
        out.installedMobileApps = apps.map(a => a.name);
      }
    }

    if (opts.computerEnabled) {
      if (!this.computer) {
        out.computerHealth = { online: 'unknown' };
      } else {
        out.computerHealth = {
          online: this.computer.ok,
          checkedAt: this.computer.checkedAt,
          ...(this.computer.error ? { error: this.computer.error } : {}),
          stale: this.isStale(this.computer.checkedAt),
        };
      }
    }

    return out;
  }
}
