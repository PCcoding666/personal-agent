import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import type { MobileOptions } from './runtime.ts';

export function startPortalWatch(
  probe: () => boolean,
  report: (message: string, notify: boolean) => void,
  schedule: (tick: () => void) => void = tick => { setInterval(tick, 60_000); },
): void {
  let failures = 0;
  let seenHealthy = false;
  function tick() {
    if (probe()) {
      if (failures >= 3) report('Portal 连接已恢复', true);
      else if (!seenHealthy) report('Portal 已连通', false);
      failures = 0;
      seenHealthy = true;
    } else if (++failures === 3) {
      report('Portal 已连续 3 次连接失败', true);
    }
  }
  tick();
  schedule(tick);
}

export function watchPortal(config: MobileOptions): void {
  if (!config.enabled || !/^https?:\/\//.test(config.device)) {
    throw new Error('请先启用手机任务并配置无线 Portal 地址');
  }
  const input = JSON.stringify({ device: config.device, tokenFile: config.tokenFile });
  let reason = '';
  startPortalWatch(() => {
    const result = spawnSync(resolve(config.python), ['scripts/mobile/portal_connection.py'], {
      input, encoding: 'utf8', timeout: 25_000, killSignal: 'SIGKILL',
    });
    const detail = result.stdout?.trim();
    reason = (result.error as NodeJS.ErrnoException | undefined)?.code ?? (detail && /^\w{1,50}$/.test(detail) ? detail : '');
    return result.status === 0;
  }, (message, notify) => {
    console.log(new Date().toISOString(), message, reason);
    if (notify && process.platform === 'darwin') {
      // Messages are fixed strings. A denied notification still leaves the event in the log.
      spawnSync('/usr/bin/osascript', ['-e', `display notification "${message}" with title "ClawBot"`], { timeout: 3000 });
    }
  });
}
