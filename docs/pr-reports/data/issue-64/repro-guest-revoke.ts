// Issue #64 复现脚本（合成夹具，无真实凭据）：
// 访客手机任务执行中吊销邀请码。修复前只有 access 层吊销，任务继续跑、abort 不触发；
// 修复后 ControlService.revokeInvite 复用取消路径，任务立即 cancelled 且 abort 触发。
// 运行：node --no-warnings docs/pr-reports/data/issue-64/repro-guest-revoke.ts
import { join } from 'node:path';
import { setup } from '../../../../test/helpers.ts';
import { builtinWorkerPlugin } from '../../../../src/plugins/workers/builtin.ts';
import { startWeb } from '../../../../src/web/server.ts';

const app = await setup({ approval: { auto: true } }, [builtinWorkerPlugin({
  defaultCwd: '/tmp', handoffDir: '/tmp',
  mobile: { enabled: true, device: 'fixture-serial', run: async () => ({ status: 'incomplete', summary: 'fixture', artifactDir: '/fixture', steps: 1, device: 'fixture', model: 'fixture', submitted: false }) },
} as any)]);
app.config.mobile.artifactsDir = join(app.fx.root, 'mobile', 'runs');
const server = await startWeb(app, 0, { captureScreen: async () => Buffer.from('screen'), deviceBusy: () => false });
const headers = { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9' };
const invite = app.control.access.createInvite({ label: '甲' });
const login = await fetch(server.url + '/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ code: invite.code }) });
const cookie = login.headers.get('set-cookie')!.split(';')[0];
const sess = await (await fetch(server.url + '/api/lab/sessions', { method: 'POST', headers: { ...headers, cookie }, body: '{}' })).json() as any;

let started!: () => void; const gate = new Promise<void>(r => started = r);
let release!: () => void; const block = new Promise<void>(r => release = r);
let aborted = false;
app.ctx.workers.set('builtin', { name: 'builtin', run: async (_t: any, _i: any, tools: any) => {
  const signal: AbortSignal | undefined = tools.mobileSignal;
  signal?.addEventListener('abort', () => { aborted = true; }, { once: true });
  started();
  await new Promise<void>(resolve => {
    if (signal?.aborted) return resolve();
    signal?.addEventListener('abort', () => resolve(), { once: true });
    void block.then(resolve);
  });
  return { status: 'done', summary: '不应被采纳' };
} } as any);
app.ctx.router = { decide: async () => ({ action: 'new_task', kind: 'mobile_task', title: '访客的任务', args: { goal: '查一下' } }) } as any;
await fetch(server.url + `/api/lab/sessions/${sess.id}/chat`, { method: 'POST', headers: { ...headers, cookie }, body: JSON.stringify({ text: '查一下', clientId: 'revoke-repro-001' }) });
await gate;
const task: any = app.store.db.prepare("SELECT id,state FROM tasks WHERE title='访客的任务'").get();
console.log('before revoke:', JSON.stringify(task));
const svc = (app.control as any).revokeInvite?.bind(app.control);
if (svc) await svc(invite.id); else app.control.access.revokeInvite(invite.id);
await new Promise(r => setTimeout(r, 100));
const after: any = app.store.db.prepare('SELECT id,state,result FROM tasks WHERE id=?').get(task.id);
console.log('mode:', svc ? 'service-level revokeInvite' : 'access-only revokeInvite (pre-fix)');
console.log('after revoke:', JSON.stringify({ ...after, abortSignalFired: aborted }));
release();
await app.control.idle();
const final: any = app.store.db.prepare('SELECT state,result FROM tasks WHERE id=?').get(task.id);
console.log('final:', JSON.stringify(final));
server.close();
await app.close();