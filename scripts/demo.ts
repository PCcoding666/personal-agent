// 端到端演示（不依赖本机真实会话与模型）：
// 模拟 Claude Code / Codex 会话 → 采集入库 → 跨 harness 召回 → 派任务审批执行 → 接续 → 会话跟进。
//   npm run demo
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { setup, dm, CC_SESSION } from '../test/helpers.ts';

const app = await setup({ context: { ...structuredClone(DEFAULT_CONFIG.context), routeSignals: ['session_idle'] } });
const step = (s: string) => console.log(`\n━━ ${s}`);
const show = () => console.log(`📨 ${app.last()?.text.split('\n').slice(0, 6).join('\n   ')}`);

step('1. 采集模拟的 Claude Code 与 Codex 会话');
console.log(await app.ingestor.scan());
console.table(app.control.context.stats());

step('2. 跨 harness 召回：「上次 voice-bot 延迟的结论是什么」');
await app.control.ingest(dm('上次 voice-bot 延迟的结论是什么'));
show();

step('3. 召回：「LCT 导出 CSV 是在哪做的」');
await app.control.ingest(dm('LCT 导出 CSV 是在哪做的'));
show();

step('4. 派任务：「让 codex 在 /tmp/demo 下补全 README」 → 先审批');
await app.control.ingest(dm('让 codex 在 /tmp/demo 下把 README 的安装步骤补全'));
await app.control.idle();
show();
const appr = app.last()!.approvalId!;
step('5. 批准 → 执行（此处为假执行器）');
await app.control.command('me', { type: 'approval', approvalId: appr, approve: true, cmdId: 'c1' });
await app.control.idle();
show();

step('6. 接续：「接续 claude 到 codex 继续：把失败的 test_hangup 修好」');
await app.control.ingest(dm('接续 claude 到 codex 继续：把失败的 test_hangup 修好'));
await app.control.idle();
show();
await app.control.command('me', { type: 'approval', approvalId: app.last()!.approvalId!, approve: true, cmdId: 'c2' });
await app.control.idle();
console.log('codex 收到的接续指令（节选）：\n' + app.codex.calls.at(-1)!.prompt.split('\n').slice(0, 12).join('\n'));

step('7. 新会话出错后空闲 20 分钟 → 自动跟进');
const sid = 'aaaaaaaa-0000-0000-0000-000000000001';
app.append(app.fx.ccFile.replace(CC_SESSION, sid), [
  { type: 'user', sessionId: sid, cwd: '/Users/me/MyProject/x', timestamp: app.now().toISOString(), message: { role: 'user', content: '修一下 CI' } },
  { type: 'user', sessionId: sid, timestamp: app.now().toISOString(), message: { role: 'user', content: [{ type: 'tool_result', is_error: true, content: 'npm ERR! test failed' }] } },
]);
await app.ingestor.scan();
app.advance(21);
await app.ingestor.checkIdle();
await app.control.idle();
show();

step('结果');
for (const t of app.store.db.prepare('SELECT id, kind, state, title FROM tasks').all() as any[]) console.log(`${t.id}  ${t.kind.padEnd(10)} ${t.state.padEnd(14)} ${t.title}`);
await app.close();
