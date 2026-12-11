// 属性测试 c：连接重试退避 + 脱敏（#53）。
// 锚点：test/mobile-runtime.test.ts（fake-runner 脱敏）、test/task-traces.test.ts（errorCause 白名单）。
// 三部分：
//   1. 发件箱退避：失败序列 → 退避延迟单调不减且封顶 30 分钟；退避期内不重复尝试；恢复后立即补发。
//   2. runMobile 脱敏：token-file / env 密钥即便被拆分写入进度、混入摘要与日志，也不外泄（进程级，迭代较少）。
//   3. 轨迹 errorCause 白名单：超出安全字符集的根因被丢弃；含不安全分隔符的密钥永不出现。
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlService } from '../../src/control/service.ts';
import { Store, type Clock } from '../../src/control/store.ts';
import { DEFAULT_CONFIG } from '../../src/core/config.ts';
import { PluginContext, type ChannelProvider } from '../../src/core/plugin.ts';
import { runMobile } from '../../src/mobile/runtime.ts';
import { ExecutionTrace } from '../../src/control/trace.ts';
import { TaskTraces } from '../../src/web/tasks.ts';
import { setup } from '../helpers.ts';
import { prop, array, record, nat, pickOf, map, chain, asciiString, type Gen } from './kit.ts';

const OWNER = 'me';
const CAP_MS = 30 * 60_000;

// ---------- 1. 退避 ----------
interface Attempt { fail: boolean; advanceMs: number }
const genAttempts: Gen<Attempt[]> = array(record({
  fail: map(nat(9), (n) => n < 7), // 偏向失败，便于观察多级退避
  advanceMs: pickOf([0, 1_000, 30_000, 60_000, 120_000, 300_000, 600_000, 1_800_000, 3_600_000]),
}), 8, 20);

prop('发件箱退避：延迟单调不减、封顶 30 分钟、退避期内不尝试、恢复后补发', 5301, 200, genAttempts, async (attempts) => {
  let clock = new Date('2026-11-01T01:00:00Z');
  const now: Clock = () => clock;
  let calls = 0;
  let shouldFail = true;
  const channel: ChannelProvider = {
    name: 'console',
    async send() { calls++; if (shouldFail) throw new Error('渠道暂不可用'); },
  };
  const store = new Store(':memory:', now);
  const ctx = new PluginContext();
  ctx.channels.set('console', channel);
  const control = new ControlService(ctx, store, { ...DEFAULT_CONFIG, channel: 'console' }, now);
  try {
    store.queueMessage(OWNER, { type: 'text', text: '待发消息' });
    const delays: number[] = [];
    let prevAttempts = 0;
    for (const step of attempts) {
      shouldFail = step.fail;
      clock = new Date(clock.getTime() + step.advanceMs);
      const pendingBefore = store.unsentMessages()[0];
      const callsBefore = calls;
      await control.flushMessages();
      const pending = store.unsentMessages()[0];
      if (!pending) break; // 已成功发出
      if (pending.attempts > prevAttempts) {
        // 本次发生了一次失败：退避延迟 = nextAttemptAt - now
        assert.ok(pending.nextAttemptAt, '失败后必须记录下次重试时间');
        const delay = Date.parse(pending.nextAttemptAt!) - clock.getTime();
        delays.push(delay);
        assert.ok(delay <= CAP_MS, `退避延迟 ${delay}ms 超过 30 分钟封顶`);
        assert.ok(delay >= 30_000, `首次退避至少 30 秒，收到 ${delay}ms`);
        prevAttempts = pending.attempts;
      } else if (pendingBefore?.nextAttemptAt && clock.getTime() < Date.parse(pendingBefore.nextAttemptAt)) {
        // 仍在退避期：不应尝试发送
        assert.equal(calls, callsBefore, '退避期内 flush 不应调用渠道');
      }
    }
    for (let i = 1; i < delays.length; i++) assert.ok(delays[i] >= delays[i - 1], `退避延迟必须单调不减：${delays.join(',')}`);
    // 渠道恢复：force 清退避后立即补发。
    shouldFail = false;
    await control.resumeOutbox();
    assert.deepEqual(store.unsentMessages(), [], '恢复后积压消息应全部发出');
  } finally {
    store.close();
  }
});

// ---------- 2. runMobile 脱敏（进程级，迭代较少） ----------
const genSecret: Gen<{ secret: string; inProgress: boolean; inSummary: boolean }> = record({
  secret: map(asciiString(24), (s) => `sk-fixture-${s.replace(/[^A-Za-z0-9]/g, 'x') || 'token'}123456`),
  inProgress: map(nat(1), (n) => n === 1),
  inSummary: map(nat(1), (n) => n === 1),
});

prop('runMobile：token-file 与 env 密钥不外泄到进度/摘要/日志/请求快照', 5302, 30, genSecret, async ({ secret, inProgress, inSummary }) => {
  const root = mkdtempSync(join(tmpdir(), 'pa-prop-redact-'));
  const exe = join(root, 'fake-runner');
  const tokenFile = join(root, 'token');
  const envName = `PA_PROP_SECRET_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const envSecret = `env-fixture-${secret.slice(0, 12)}=/+token`;
  writeFileSync(tokenFile, secret, { mode: 0o600 });
  const summaryText = inSummary ? `前缀${secret}后缀${envSecret}` : '正常摘要';
  const progressLine = inProgress ? `RESS ${secret} ${envSecret}` : 'RESS 正常进度';
  writeFileSync(exe, `#!${process.execPath}
let input='';for await (const c of process.stdin) input+=c;
const r=JSON.parse(input);
process.stderr.write('PA_PROG');
setTimeout(()=>{process.stderr.write(${JSON.stringify(progressLine)}+'\\n');
console.log('PA_RESULT '+JSON.stringify({status:'incomplete',summary:${JSON.stringify(summaryText)},steps:1,submitted:false,device:r.device,model:r.model}));},20);
`, { mode: 0o700 });
  process.env[envName] = envSecret;
  const progress: string[] = [];
  try {
    const result = await runMobile({
      enabled: true, device: 'fixture', python: exe, model: 'fixture-model',
      apiBase: 'https://example.invalid', apiKeyEnv: envName, maxSteps: 3, timeoutSec: 10,
      artifactsDir: root, tokenFile, goal: 'fixture', mode: 'preview',
    }, (s) => progress.push(s));
    for (const p of progress) {
      assert.ok(!p.includes(secret), `进度泄露 token 密钥：${p}`);
      assert.ok(!p.includes(envSecret), `进度泄露 env 密钥：${p}`);
    }
    assert.ok(!result.summary.includes(secret), `摘要泄露 token 密钥：${result.summary}`);
    assert.ok(!result.summary.includes(envSecret), `摘要泄露 env 密钥：${result.summary}`);
    const log = readFileSync(join(result.artifactDir, 'runner.log'), 'utf8');
    assert.ok(!log.includes(secret), 'runner.log 泄露 token 密钥');
    assert.ok(!log.includes(envSecret), 'runner.log 泄露 env 密钥');
    const request = readFileSync(join(result.artifactDir, 'request.json'), 'utf8');
    assert.ok(!request.includes(envSecret), 'request.json 泄露 env 密钥');
    assert.ok(!request.includes(secret), 'request.json 泄露 token 密钥');
  } finally {
    delete process.env[envName];
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------- 3. errorCause 白名单 ----------
const SAFE = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_. ()>-';
type CauseCase = { kind: 'safe' | 'unsafe' | 'secret'; cause: string; secret?: string };
const genCause: Gen<CauseCase> = chain(pickOf(['safe', 'unsafe', 'secret'] as const), (kind): Gen<CauseCase> => {
  if (kind === 'safe') {
    return map(array(pickOf([...SAFE]), 1, 60), (chars) => ({ kind, cause: chars.join('') }));
  }
  if (kind === 'unsafe') {
    return map(array(pickOf([...SAFE]), 1, 40), (chars) => ({ kind, cause: `${chars.join('')};:/=<{}[]中文` }));
  }
  return map(asciiString(20), (s) => {
    const secret = `tok=${s.replace(/[^A-Za-z0-9]/g, 'x')}/+secret`;
    return { kind, cause: `ConnectionError ${secret}`, secret };
  });
});

prop('轨迹 errorCause：安全字符集保留，超集丢弃，含密钥的根因永不出现', 5303, 200, genCause, async ({ kind, cause, secret }) => {
  const app = await setup();
  try {
    app.config.mobile.artifactsDir = join(app.fx.root, 'runs');
    mkdirSync(app.config.mobile.artifactsDir);
    const trace = new ExecutionTrace(app.store.db, app.now);
    const task = app.store.createTask(OWNER, '手机任务', 'mobile_task', 'dm');
    const ta = trace.id(`task:${task.id}`);
    const runId = '2026-11-01T01-00-00-000Z-1234abcd';
    const dir = join(app.config.mobile.artifactsDir, runId);
    mkdirSync(dir);
    writeFileSync(join(dir, 'request.json'), JSON.stringify({ traceId: ta, runId: ta }));
    writeFileSync(join(dir, 'result.json'), JSON.stringify({ status: 'failed', summary: '未完成', steps: 1, submitted: false }));
    writeFileSync(join(dir, 'trajectory.jsonl'), JSON.stringify({
      runId: ta, stepId: '1', event: 'end', phase: 'model', name: 'achat', attempt: 1,
      startedAt: '2026-11-01T01:00:00Z', endedAt: '2026-11-01T01:00:01Z', durationMs: 1000,
      status: 'error', reasonCode: 'provider_connection_error', errorCause: cause, artifacts: [],
    }) + '\n');
    const view = new TaskTraces(app).lookupById(task.id);
    const run = view?.runs.find((r: any) => r.id === runId);
    assert.ok(run, 'run 应出现在轨迹里');
    const step = run.steps.find((s: any) => s.name === 'achat');
    const safe = /^[A-Za-z0-9_.\s()>-]{1,120}$/.test(cause);
    if (kind === 'safe' && safe) assert.equal(step?.errorCause, cause, '安全根因应原样保留');
    else assert.equal(step?.errorCause, undefined, `不安全根因应被丢弃：${cause}`);
    if (secret) assert.ok(!JSON.stringify(view).includes(secret), '轨迹任何位置都不应出现密钥');
  } finally {
    await app.close();
  }
});
