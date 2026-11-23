import { execFile, execFileSync } from 'node:child_process';

/** The PA service and every phone link run on this Mac; a sleeping Mac drops them all (2026-11-23 09:42). */
export const MAC_SLEPT = 'Mac 在任务进行中睡眠了（合盖或省电），和手机的连接因此中断。让 Mac 保持唤醒（插电、不合盖）后再试一次。';

export function parseWakeTime(text: string): number | undefined {
  const match = /sec = (\d+)/.exec(text);
  return match ? Number(match[1]) * 1000 : undefined;
}

/** Epoch ms of the most recent wake, background wakes included; undefined off macOS. */
export function lastMacWake(): number | undefined {
  try {
    return parseWakeTime(execFileSync('sysctl', ['-n', 'kern.waketime'], { encoding: 'utf8', timeout: 2000 }));
  } catch {
    return undefined;
  }
}

function adb(args: string[]): Promise<void> {
  return new Promise(done => {
    execFile('adb', args, { timeout: 10_000, killSignal: 'SIGKILL' }, () => done());
  });
}

/** Drop and redial network adb: after a sleep the Mac still lists a link the phone already closed. */
export async function reconnectAdb(serial: string): Promise<void> {
  await adb(['disconnect', serial]);
  await adb(['connect', serial]);
}

export interface WakeWatch {
  lastWake: () => number | undefined;
  /** A running phone task handles its own link (deadlines and one retry); never pull it from under it. */
  busy: () => boolean;
  reconnect: () => Promise<void>;
  log: (message: string) => void;
}

/** Returns a tick that redials network adb once after each wake, so the next task starts on a live link. */
export function watchMacWake(w: WakeWatch): () => Promise<void> {
  let seen = w.lastWake();
  let working = false;
  return async () => {
    if (working) return;
    const wake = w.lastWake();
    if (wake === undefined) return;
    if (seen === undefined) { seen = wake; return; }
    if (wake <= seen || w.busy()) return;
    working = true;
    try {
      await w.reconnect();
      w.log('Mac 刚从睡眠中醒来，已重连手机的网络调试');
    } finally {
      seen = wake;
      working = false;
    }
  };
}
