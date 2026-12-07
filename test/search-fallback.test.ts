// 公开检索：联网搜索失败时降级到备用模型（Issue #39）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { KeywordRouter } from '../src/router/router.ts';
import { dm, setup } from './helpers.ts';
import { builtinWorkerPlugin } from '../src/plugins/workers/builtin.ts';
import { OpenAICompatibleModel } from '../src/plugins/models/index.ts';
import { startWeb } from '../src/web/server.ts';

const question = '你帮我订一个12月份火山引擎AI原动力大会的票';
const secret = 'sk-abcdefghijklmnopqrstuvwxyz123456';
const current = 'https://example.com/events/current';
const ok = () => Response.json({ status: 'completed', output: [
  { type: 'web_search_call', status: 'completed', action: { query: '原动力大会', sources: [{ url: current }] } },
  { type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ complete: true, summary: '官方入口 ' + current }) }] },
] });
type Reply = () => Response | Promise<Response>;
const rateLimited: Reply = () => Response.json({ error: { code: 'Throttling.RateQuota', message: 'Requests rate limit exceeded for ' + secret } }, { status: 429 });
const timeout: Reply = () => { throw new DOMException('fixture timeout', 'TimeoutError'); };

test('联网搜索限流或超时时改用备用模型；记下模型、服务方原因，不留密钥', async t => {
  const fetchLocal = globalThis.fetch;
  let replies: Record<string, Reply> = {};
  const searched: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/chat/completions')) return Response.json({ choices: [{ message: { content: '{"homepage":""}' } }] });
    const model = JSON.parse(String(init.body)).model;
    searched.push(model);
    return replies[model]();
  });
  const model = new OpenAICompatibleModel('fixture', 'https://api.example.test/v1', secret);
  let search: { fallbackModel?: string; timeoutMs?: number } = { fallbackModel: 'qwen3.8-flash' };
  const app = await setup({}, [builtinWorkerPlugin({
    defaultCwd: '/tmp', handoffDir: '/tmp',
    publicLookup: (q, date, homepage, trace) => model.publicLookup('kimi-k3.1-pro', q, date, homepage, trace, search),
  })]);
  const server = await startWeb(app, 0);
  try {
    app.ctx.router = new KeywordRouter();
    const run = async (r: Record<string, Reply>) => {
      replies = r; searched.length = 0;
      const event = app.store.insertEvent({ ...dm(question), source: 'weixin' })!;
      await app.control.recover();
      await app.control.idle();
      const id = app.store.getEvent(event.id)!.taskId!;
      return (await fetchLocal(server.url + '/api/tasks/' + id)).json() as Promise<any>;
    };
    const step = (d: any, name: string) => d.trace.find((s: any) => s.name === name);

    // 限流 → 降级成功
    const limited = await run({ 'kimi-k3.1-pro': rateLimited, 'qwen3.8-flash': ok });
    assert.deepEqual(searched, ['kimi-k3.1-pro', 'qwen3.8-flash']);
    assert.equal(limited.task.state, 'done');
    assert.equal(step(limited, 'public_search_request').reason, 'provider_rate_limit');
    assert.match(step(limited, 'public_search_request').evidence.summary, /Throttling\.RateQuota/);
    assert.equal(step(limited, 'public_search_fallback').status, 'success');
    assert.equal(step(limited, 'public_search_fallback').evidence.model, 'qwen3.8-flash');
    assert.doesNotMatch(JSON.stringify(limited), /abcdefghijklmnopqrstuvwxyz123456/);

    // 超时 → 降级；降级也出错时，结果写明两个原因
    const both = await run({ 'kimi-k3.1-pro': timeout, 'qwen3.8-flash': () => new Response('busy', { status: 503 }) });
    assert.deepEqual(searched, ['kimi-k3.1-pro', 'qwen3.8-flash']);
    assert.equal(both.task.state, 'failed');
    assert.match(both.task.result, /超时；改用 qwen3\.8-flash 后仍未完成.*HTTP 503/);
    assert.equal(step(both, 'public_search_request').reason, 'timeout');
    assert.equal(step(both, 'public_search_fallback').evidence.httpStatus, 503);

    // 按模型算的额度用完（403）也降级
    const quota = await run({ 'kimi-k3.1-pro': () => Response.json({ code: 'AllocationQuota.FreeTierOnly', message: 'free tier used up' }, { status: 403 }), 'qwen3.8-flash': ok });
    assert.deepEqual(searched, ['kimi-k3.1-pro', 'qwen3.8-flash']);
    assert.equal(quota.task.state, 'done');

    // 请求本身不对（4xx）不降级
    const bad = await run({ 'kimi-k3.1-pro': () => new Response('bad', { status: 400 }) });
    assert.deepEqual(searched, ['kimi-k3.1-pro']);
    assert.equal(bad.task.state, 'failed');

    // 关掉降级：和以前一样只试一次
    search = { fallbackModel: '' };
    const off = await run({ 'kimi-k3.1-pro': rateLimited });
    assert.deepEqual(searched, ['kimi-k3.1-pro']);
    assert.equal(off.task.state, 'failed');
    assert.ok(!step(off, 'public_search_fallback'));
  } finally {
    server.close();
    await app.close();
  }
});
