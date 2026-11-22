import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { MobileOptions } from './runtime.ts';

type Availability = 'ready' | 'unlocked' | 'locked' | 'wrong_app' | 'unavailable';
export type UnlockProbe = (config: MobileOptions, allowLaunch: boolean) => Promise<Availability>;

export function mobileControlPaused(config: MobileOptions): boolean {
  try {
    return JSON.parse(readFileSync(config.controlFile ?? join(config.artifactsDir, '..', 'control.json'), 'utf8')).paused === true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

export const probeScreenUnlock: UnlockProbe = (config, allowLaunch) => new Promise(done => {
  const child = execFile(resolve(config.python), ['scripts/mobile/portal_availability.py'], {
    timeout: 25_000, killSignal: 'SIGKILL', maxBuffer: 4096,
  }, (error, stdout) => {
    if (error) return done('unavailable');
    try {
      const { status } = JSON.parse(stdout);
      done(['ready', 'unlocked', 'locked', 'wrong_app'].includes(status) ? status : 'unavailable');
    } catch { done('unavailable'); }
  });
  child.stdin?.on('error', () => {});
  child.stdin?.end(JSON.stringify({device:config.device, tokenFile:config.tokenFile, package:'com.sankuai.meituan', allowLaunch}));
});
