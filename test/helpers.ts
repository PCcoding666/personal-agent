import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.ts';
import { DEFAULT_CONFIG, type AppConfig } from '../src/core/config.ts';
import type { InboundEvent } from '../src/core/types.ts';
import type { HarnessRunner, Plugin } from '../src/core/plugin.ts';
import { ConsoleChannel, consoleChannelPlugin } from '../src/plugins/channels/index.ts';

export const CC_SESSION = '11111111-2222-3333-4444-555555555555';
export const CODEX_SESSION = '0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000';

/** 生成一套模拟的 harness 会话目录。 */
export function makeFixtures(): { root: string; claudeRoot: string; codexRoot: string; ccFile: string; codexFile: string } {
  const root = mkdtempSync(join(tmpdir(), 'pa-'));
  const claudeRoot = join(root, '.claude', 'projects');
  const codexRoot = join(root, '.codex', 'sessions');
  const ccDir = join(claudeRoot, '-Users-me-MyProject-voice-bot');
  mkdirSync(ccDir, { recursive: true });
  const ccFile = join(ccDir, `${CC_SESSION}.jsonl`);
  const cc = (o: object) => JSON.stringify({ sessionId: CC_SESSION, cwd: '/Users/me/MyProject/voice-bot', gitBranch: 'main', ...o });
  writeFileSync(
    ccFile,
    [
      cc({ type: 'user', timestamp: '2026-10-30T10:00:00Z', message: { role: 'user', content: '帮我排查 voice-bot 的响应延迟，jambonz 那边大概 2 秒' } }),
      cc({
        type: 'assistant',
        timestamp: '2026-10-30T10:00:05Z',
        message: { role: 'assistant', model: 'claude-x', content: [{ type: 'text', text: '延迟主要来自 server_vad 的静音判定，建议把 silence_duration_ms 调到 400。' }, { type: 'tool_use', name: 'Bash', input: { command: 'pytest' } }] },
      }),
      cc({ type: 'user', timestamp: '2026-10-30T10:00:09Z', message: { role: 'user', content: [{ type: 'tool_result', is_error: true, content: 'FAILED test_bridge.py::test_hangup - AssertionError' }] } }),
      cc({ type: 'user', isMeta: true, timestamp: '2026-10-30T10:00:10Z', message: { role: 'user', content: '<command-caveat>' } }),
      cc({ type: 'user', timestamp: '2026-10-30T10:01:00Z', message: { role: 'user', content: '我的 key 是 sk-abcdefghijklmnopqrstuvwxyz123456 先记一下' } }),
      '',
    ].join('\n'),
  );

  const cxDir = join(codexRoot, '2026', '10', '29');
  mkdirSync(cxDir, { recursive: true });
  const codexFile = join(cxDir, `rollout-2026-10-29T08-00-00-${CODEX_SESSION}.jsonl`);
  const cx = (type: string, payload: object, ts = '2026-10-29T08:00:01Z') => JSON.stringify({ timestamp: ts, type, payload });
  writeFileSync(
    codexFile,
    [
      cx('session_meta', { id: CODEX_SESSION, cwd: '/Users/me/MyProject/LCT', cli_version: '0.50.0' }),
      cx('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>cwd</environment_context>' }] }),
      cx('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '给 LCT 的数据导出加一个 CSV 格式' }] }),
      cx('response_item', { type: 'function_call', name: 'shell', arguments: '{"command":["ls"]}', call_id: 'c1' }),
      cx('response_item', { type: 'function_call_output', call_id: 'c1', output: '{"output":"export.py\\n","metadata":{"exit_code":0}}' }),
      cx('event_msg', { type: 'agent_message', message: '重复事件' }),
      cx('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已在 export.py 中增加 CSV 导出，使用 csv.DictWriter。' }] }, '2026-10-29T08:05:00Z'),
      '',
    ].join('\n'),
  );
  // 设为很久以前修改：首次接入按历史回灌处理
  const old = new Date('2026-10-01T00:00:00Z');
  utimesSync(ccFile, old, old);
  utimesSync(codexFile, old, old);
  return { root, claudeRoot, codexRoot, ccFile, codexFile };
}

export class FakeRunner implements HarnessRunner {
  name: string;
  calls: { prompt: string; cwd: string }[] = [];
  constructor(name: string) {
    this.name = name;
  }
  async run(req: { prompt: string; cwd: string }) {
    this.calls.push(req);
    return { ok: true, output: `已完成：${req.prompt.slice(0, 20)}`, sessionId: 'fake-session' };
  }
}

export async function setup(patch: Partial<AppConfig> = {}, plugins: Plugin[] = []) {
  let clock = new Date('2026-11-01T01:00:00Z');
  const fx = makeFixtures();
  const channel = new ConsoleChannel(false, false);
  const claude = new FakeRunner('claude-code');
  const codex = new FakeRunner('codex');
  const config: AppConfig = {
    ...structuredClone(DEFAULT_CONFIG),
    dbPath: ':memory:',
    defaultCwd: fx.root,
    router: { provider: 'keyword', model: 'x' },
    channel: 'console', // 测试只走内存里的 ConsoleChannel，绝不碰真实微信
    weixin: { enabled: false, tokenSource: 'own' },
    ...patch,
  };
  config.context.harnesses = { 'claude-code': { enabled: true, root: fx.claudeRoot }, codex: { enabled: true, root: join(fx.root, '.codex') } };
  const app = await createApp(config, {
    now: () => clock,
    plugins: [
      consoleChannelPlugin(channel),
      { name: 'fake-runners', apply: (ctx) => (ctx.runners.set('claude-code', claude), void ctx.runners.set('codex', codex)) },
      ...plugins,
    ],
  });
  return {
    ...app,
    fx,
    channel,
    claude,
    codex,
    now: () => clock,
    advance(minutes: number) {
      clock = new Date(clock.getTime() + minutes * 60_000);
    },
    append(file: string, lines: object[]) {
      appendFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
      utimesSync(file, clock, clock); // 文件修改时间跟随测试时钟
    },
    last() {
      return channel.sent.at(-1)?.msg;
    },
  };
}

let n = 0;
export function dm(text: string): InboundEvent {
  return { source: 'cli', externalId: `dm-${++n}`, ownerId: 'me', kind: 'dm', senderId: 'me', text };
}
