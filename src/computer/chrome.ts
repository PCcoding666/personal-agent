// 在本机启动一个带调试端口的 Chrome。云端的 Chrome 由 systemd 单元启动（deploy/computer/chrome.sh），
// 这里用于本机开发和集成测试。
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CANDIDATES = [
  process.env.PA_CHROME ?? '',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

export function findChrome(): string | undefined {
  return CANDIDATES.find((p) => p && existsSync(p));
}

export interface LaunchedChrome {
  debugUrl: string;
  close(): Promise<void>;
}

export function buildChromeArgs(opts: { headless?: boolean; userDataDir: string; args?: string[] }): string[] {
  return [
    '--remote-debugging-port=0',
    `--user-data-dir=${opts.userDataDir}`,
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-sync', '--disable-extensions',
    // 隔离 HOME 或无头测试时不读写系统钥匙串，避免 macOS 弹出 Keychain Not Found（-25307）。
    '--use-mock-keychain', '--password-store=basic',
    '--window-size=1280,800',
    ...(opts.headless === false ? [] : ['--headless=new', '--disable-gpu']),
    // CI 容器里以 root 运行时 Chrome 的沙箱起不来。
    ...(process.env.CI || process.getuid?.() === 0 ? ['--no-sandbox'] : []),
    ...(opts.args ?? []),
    'about:blank',
  ];
}

export function launchChrome(opts: { headless?: boolean; binary?: string; userDataDir?: string; args?: string[] } = {}): Promise<LaunchedChrome> {
  const binary = opts.binary ?? findChrome();
  if (!binary) return Promise.reject(new Error('没有找到 Chrome，可用环境变量 PA_CHROME 指定路径'));
  const ownDir = opts.userDataDir ? undefined : mkdtempSync(join(tmpdir(), 'pa-chrome-'));
  // 独立进程组：关闭时连同渲染、下载等辅助进程一起结束。
  const child = spawn(binary, buildChromeArgs({
    headless: opts.headless,
    userDataDir: (opts.userDataDir ?? ownDir)!,
    args: opts.args,
  }), { stdio: ['ignore', 'ignore', 'pipe'], detached: true });
  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      if (child.pid) process.kill(-child.pid, signal);
    } catch {
      /* 已经全部退出 */
    }
  };

  return new Promise((done, reject) => {
    let stderr = '';
    const timer = setTimeout(() => {
      signalGroup('SIGKILL');
      reject(new Error(`Chrome 没有在 20 秒内给出调试端口：${stderr.slice(-300)}`));
    }, 20_000);
    const close = () =>
      new Promise<void>((closed) => {
        const cleanup = () => {
          if (ownDir) rmSync(ownDir, { recursive: true, force: true, maxRetries: 3 });
          closed();
        };
        // 辅助进程可能还拿着 stderr 管道，不关掉的话 Node 进程退不出去。
        child.stderr.destroy();
        if (child.exitCode !== null) return cleanup();
        child.once('exit', () => {
          signalGroup('SIGKILL');
          cleanup();
        });
        signalGroup('SIGTERM');
        setTimeout(() => signalGroup('SIGKILL'), 3_000).unref();
      });
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
      const m = stderr.match(/DevTools listening on ws:\/\/([^/\s]+)\//);
      if (!m) return;
      clearTimeout(timer);
      child.stderr.removeAllListeners('data');
      child.stderr.resume();
      done({ debugUrl: `http://${m[1]}`, close });
    });
    child.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome 启动后退出（${code}）：${stderr.slice(-300)}`));
    });
  });
}
