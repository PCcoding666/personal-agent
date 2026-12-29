import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import type { MobileOptions } from './runtime.ts';

const exec = promisify(execFile);
type MobileLink = Pick<MobileOptions, 'device'|'usbSerial'|'adbSerial'|'python'|'tokenFile'|'virtualDisplay'|'virtualDisplayBackend'>;
export type Transport = 'usb' | 'network_adb' | 'portal' | 'offline' | 'mismatch' | 'no_adb' | 'unknown';

export function usesPortalVirtualDisplay(
  mobile: Pick<MobileOptions, 'device'|'virtualDisplay'|'virtualDisplayBackend'|'adbSerial'|'usbSerial'>,
): boolean {
  if (!mobile.virtualDisplay || !/^https?:\/\//i.test(String(mobile.device ?? '').trim())) return false;
  const backend = String(mobile.virtualDisplayBackend || 'auto').trim().toLowerCase();
  if (backend === 'portal') return true;
  if (backend === 'adb') return false;
  return !mobile.adbSerial && !mobile.usbSerial;
}

export function automaticTransport(mobile: MobileLink): boolean {
  if (usesPortalVirtualDisplay(mobile)) return false;
  return Boolean(mobile.usbSerial && /^https?:\/\//i.test(mobile.device));
}

/** Read-only status. Use the same serial check as the runner, without dropping an active ADB connection. */
export async function inspectTransport(mobile: MobileLink, checkPortal = true): Promise<Transport> {
  if (!automaticTransport(mobile)) return 'unknown';
  try {
    const { stdout } = await exec(resolve(mobile.python), [
      resolve('scripts/mobile/mobile_transport.py'), mobile.usbSerial!, mobile.adbSerial ?? '',
      checkPortal ? mobile.device : '', mobile.tokenFile ? resolve(mobile.tokenFile) : '',
    ], { timeout: 8500, maxBuffer: 1024 });
    const transport = stdout.trim();
    switch (transport) {
      case 'usb': case 'network_adb': case 'portal': case 'offline': case 'mismatch': case 'no_adb':
        return transport;
    }
  } catch { /* unavailable or invalid config */ }
  return 'unknown';
}

export async function activeAdbTarget(mobile: MobileLink): Promise<string> {
  if (!automaticTransport(mobile)) return adbTarget(mobile);
  const transport = await inspectTransport(mobile, false);
  if (transport === 'usb') return mobile.usbSerial!;
  if (transport === 'network_adb') return mobile.adbSerial!;
  if (transport === 'mismatch') throw new Error('手机序列号与配置不一致，已停止操作。');
  throw new Error('USB 和网络 ADB 均不可用，暂时不能截屏或点亮。');
}

export function adbTarget(mobile: Pick<MobileOptions,'device'|'adbSerial'>): string {
  return /^https?:\/\//i.test(mobile.device) ? (mobile.adbSerial ?? '') : mobile.device;
}
