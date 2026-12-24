import assert from 'node:assert/strict';
import test from 'node:test';
import { KeywordRouter, LlmRouter } from '../src/router/router.ts';
import { readSearchResult, publicLookupTask } from '../src/plugins/workers/public-lookup.ts';
import { dm } from './helpers.ts';

const context = { search: () => [], recentSessions: () => [], runners: () => [] };
const question = '你帮我订一个12月份火山引擎AI原动力大会的票';
test('offline KeywordRouter routes public booking requests to public lookup without hijacking questions', async () => {
  const router = new KeywordRouter();
  const decision = await router.decide(dm(question), [], context);
  assert.equal(decision.action, 'new_task');
  if (decision.action === 'new_task') {
    assert.equal(decision.kind, 'public_lookup');
    assert.equal(decision.args?.query, question);
  }
  assert.equal((await router.decide(dm('为什么刚才帮我订这个票会失败？'), [], context)).action, 'reply');
});

test('LlmRouter keeps the planner decision instead of forcing public_lookup fallback', async () => {
  const replyRouter = new LlmRouter({ name: 'test', chat: async () => JSON.stringify({ action: 'reply', text: '暂不支持这个场景' }) }, 'fixture');
  const replyDecision = await replyRouter.decide(dm(question), [], context);
  assert.deepEqual(replyDecision, { action: 'reply', text: '暂不支持这个场景' });

  const mobileRouter = new LlmRouter({
    name: 'test',
    chat: async () => JSON.stringify({
      action: 'new_task',
      kind: 'mobile_task',
      title: '美团查询一次性内裤',
      args: { scenario: 'generic_mobile', appName: '美团', goal: '在美团搜索 5 条装一次性内裤并查看价格和配送' },
    }),
  }, 'fixture');
  const mobileDecision = await mobileRouter.decide(dm('可以帮我买5条一次性内裤吗？'), [], context);
  assert.equal(mobileDecision.action, 'new_task');
  if (mobileDecision.action === 'new_task') {
    assert.equal(mobileDecision.kind, 'mobile_task');
    assert.equal(mobileDecision.args?.scenario, 'generic_mobile');
    assert.equal(mobileDecision.args?.appName, '美团');
  }
});

test('lookup requires tool evidence, returns only the final answer and preserves partial outcomes', async () => {
  const sources = [{ url: 'https://example.com/event' }];
  const output = [
    { type: 'message', content: [{ type: 'output_text', text: 'intermediate guess' }] },
    { type: 'web_search_call', status: 'completed', action: { sources } },
    { type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ complete: false, summary: '只查到官方入口 https://example.com/event ，票价未公布。' }) }] },
  ];
  assert.throws(() => readSearchResult({ status: 'completed', output: [output[0]] }));
  const result = readSearchResult({ status: 'completed', output });
  const task = await publicLookupTask(question, async () => result, '2026-11-19');
  assert.equal(task.status, 'failed');
  if (task.status === 'failed') {
    assert.equal(task.traceStatus, 'incomplete');
    assert.match(task.error, /example\.com\/event/);
    assert.doesNotMatch(task.error, /intermediate/);
  }
});

test('recovering a real inbound event starts one running lookup and returns the finding to its channel', async () => {
  const { setup } = await import('./helpers.ts');
  const { builtinWorkerPlugin } = await import('../src/plugins/workers/builtin.ts');
  let resolve!: () => void;
  const gate = new Promise<void>(r => { resolve = r; });
  let calls = 0;
  const app = await setup({}, [builtinWorkerPlugin({
    defaultCwd: '/tmp', handoffDir: '/tmp', publicLookup: async () => {
      calls++;
      await gate;
      return { text: '官方报名入口 https://example.com/event', complete: true, sources: ['https://example.com/event'] };
    },
  })]);
  try {
    app.ctx.router = new KeywordRouter();
    const event = app.store.insertEvent({ ...dm(question), source: 'weixin' })!;
    await app.control.recover();
    const taskId = app.store.getEvent(event.id)!.taskId!;
    assert.equal(app.store.getTask(taskId)?.state, 'running');
    resolve();
    await app.control.idle();
    assert.equal(calls, 1);
    assert.equal(app.store.getTask(taskId)?.state, 'done');
    assert.match(app.last()!.text, /example\.com\/event/);
  } finally { resolve(); await app.close(); }
});

test('the verified page comes from the extractor URLs, unrelated search hits stay out of the reply', async () => {
  const current = 'https://example.com/conference/current';
  const past = 'https://example.com/conference/past';
  const result = readSearchResult({ status: 'completed', output: [
    { type: 'web_search_call', status: 'completed', action: { sources: [{ url: past }] } },
    { type: 'web_extractor_call', status: 'completed', urls: [current] },
    { type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ complete: true, summary: '官方本届入口 '+current }) }] },
  ] });
  const outcome = await publicLookupTask(question, async () => result, '2026-11-19');
  assert.deepEqual(outcome, { status: 'done', summary: '官方本届入口 '+current });
  const noEvidence = await publicLookupTask(question, async () => ({ ...result, sources: [past] }), '2026-11-19');
  assert.equal(noEvidence.status, 'failed');
});

test('official homepage discovery follows matching same-site links and reads no private targets', async () => {
  const { relevantLinks, discoverPublicPages } = await import('../src/plugins/models/public-pages.ts');
  const home = new URL('https://example.com/');
  const html = '<a href="/december">FORCE 原动力大会</a><a href="https://other.test/tickets">原动力大会</a><a href="/help">客服</a>';
  assert.deepEqual(relevantLinks(html, home, question).map(link => link.href), ['https://example.com/december']);
  await assert.rejects(discoverPublicPages('https://127.0.0.1/', question, '2026-11-19'));
  await assert.rejects(discoverPublicPages('https://user:secret@example.com/', question, '2026-11-19'));
});

test('an enrollment follow-up opens the verified page in the mobile browser', async () => {
  const url = 'https://example.com/events/december';
  const router = new LlmRouter({ name: 'test', chat: async () => { throw new Error('unexpected'); } }, 'fixture');
  const decision = await router.decide(dm('你可以直接帮我报名吗，需要什么信息我来补充？'), [], { ...context, recentRegistrationPage: () => url });
  assert.equal(decision.action, 'new_task');
  if (decision.action === 'new_task') {
    assert.equal(decision.args?.scenario, 'event_registration');
    assert.deepEqual(decision.args?.registrationTarget, { url });
  }
});

test('ticket summaries require the requested event, date and ticket scope', async () => {
  const { ticketCatalog } = await import('../src/plugins/models/public-pages.ts');
  const html = '<title>2026冬季原动力大会</title><p>12.16 - 12.18 上海</p><article><h3>探索票</h3> ¥ 0 /张 <button>立即购票</button></article><p>其他价格 ¥999</p>';
  const date = '2026-11-19';
  assert.match(ticketCatalog(html, question, date)!, /探索票 0 元/);
  assert.doesNotMatch(ticketCatalog(html, question, date)!, /999/);
  for (const query of ['2025年12月原动力大会票价','3月原动力大会票价','原动力大会退票规则','原动力大会无障碍入口']) {
    assert.equal(ticketCatalog(html, query, date), undefined);
  }
});

test('public lookup keeps the failed page, provider tools and evidence on the real task', async t => {
  const { setup } = await import('./helpers.ts');
  const { builtinWorkerPlugin } = await import('../src/plugins/workers/builtin.ts');
  const { OpenAICompatibleModel } = await import('../src/plugins/models/index.ts');
  const { startWeb } = await import('../src/web/server.ts');
  const fetchLocal = globalThis.fetch;
  const current = 'https://example.com/events/current';
  const secret = 'sk-abcdefghijklmnopqrstuvwxyz123456';
  let status = 200;
  let timedOut = false;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/chat/completions')) {
      return Response.json({ choices: [{ message: { content: '{"homepage":"https://127.0.0.1/"}' } }] });
    }
    assert.match(url, /\/responses$/);
    if (timedOut) throw new DOMException('fixture timeout', 'TimeoutError');
    if (status !== 200) return new Response('provider error with ' + secret, { status });
    return Response.json({ status: 'completed', output: [
      { type: 'web_search_call', status: 'completed', action: { query: '活动官方入口 token=' + secret, sources: [{ url: current + '?token=hidden-value' }] } },
      { type: 'web_extractor_call', status: 'completed', urls: [current] },
      { type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ complete: true, summary: '官方入口 ' + current }) }] },
    ] });
  });
  const model = new OpenAICompatibleModel('fixture', 'https://api.example.test/v1', secret);
  const app = await setup({}, [builtinWorkerPlugin({
    defaultCwd: '/tmp', handoffDir: '/tmp', publicLookup: model.publicLookup.bind(model, 'fixture-model'),
  })]);
  const server = await startWeb(app, 0);
  try {
    app.ctx.router = new KeywordRouter();
    const run = async () => {
      const event = app.store.insertEvent({ ...dm(question), source: 'weixin' })!;
      await app.control.recover();
      await app.control.idle();
      const id = app.store.getEvent(event.id)!.taskId!;
      return (await fetchLocal(server.url + '/api/tasks/' + id)).json() as Promise<any>;
    };
    const success = await run();
    assert.equal(success.task.state, 'done');
    const steps = Object.fromEntries(success.trace.map((step: any) => [step.name, step]));
    assert.equal(steps.public_homepage_model.evidence.model, 'fixture-model');
    assert.equal(steps.public_page_read.status, 'error');
    assert.equal(steps.public_page_read.reason, 'public_invalid_url');
    assert.equal(steps.public_search_request.status, 'success');
    assert.equal(steps.public_provider_search.phase, 'provider_report');
    assert.equal(steps.public_provider_search.durationMs, undefined);
    assert.deepEqual(steps.public_provider_extract.evidence.urls, [current]);
    assert.match(steps.public_provider_search.evidence.query, /活动官方入口/);
    assert.doesNotMatch(JSON.stringify(success.trace), /hidden-value|abcdefghijklmnopqrstuvwxyz123456/);

    status = 429;
    const failure = await run();
    assert.equal(failure.task.state, 'failed');
    assert.equal(failure.trace.find((s: any) => s.name === 'public_search_request').evidence.httpStatus, 429);
    assert.ok(!failure.trace.some((s: any) => s.phase === 'provider_report'));
    assert.doesNotMatch(JSON.stringify(failure.trace), /abcdefghijklmnopqrstuvwxyz123456/);

    timedOut = true;
    const timeout = await run();
    assert.equal(timeout.task.state, 'failed');
    const timeoutStep = timeout.trace.find((s: any) => s.name === 'public_search_request');
    assert.equal(timeoutStep.reason, 'timeout');
    assert.ok(!timeout.trace.some((s: any) => s.phase === 'provider_report'));
  } finally {
    server.close();
    await app.close();
  }
});

test('Token Plan 端点走 chat/completions(enable_search) 而非 /responses，自动将 kimi 切到千问联网并拦截私网伪造来源', async t => {
  const { OpenAICompatibleModel } = await import('../src/plugins/models/index.ts');
  const { discoverPublicPages, verifyPublicUrl } = await import('../src/plugins/models/public-pages.ts');

  // 子路径私网与带凭证 URL 在归一化后依然被 SSRF 守卫拒绝
  await assert.rejects(discoverPublicPages('https://127.0.0.1/shop/buy-mac/m5-max', question, '2026-12-24'));
  await assert.rejects(discoverPublicPages('https://user:secret@example.com/shop/buy-mac', question, '2026-12-24'));
  assert.equal(await verifyPublicUrl('https://127.0.0.1/secret'), false);
  assert.equal(await verifyPublicUrl('http://example.com/insecure'), false);

  const seenBodies: any[] = [];
  let replyPayload: any;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    assert.doesNotMatch(url, /\/responses$/, 'Token Plan 严禁调用会挂起超时的 /responses 接口');
    assert.match(url, /\/chat\/completions$/);
    const body = JSON.parse(String(init?.body ?? '{}'));
    seenBodies.push(body);
    return Response.json(replyPayload);
  });

  const model = new OpenAICompatibleModel('dashscope', 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', 'sk-test-token-plan');

  // 1. 服务方返回已验证来源 + kimi 自动切换为 qwen4-max 执行联网搜索
  replyPayload = {
    choices: [{
      message: {
        content: JSON.stringify({
          complete: true,
          summary: '16 英寸 M5 Max 128GB/2TB 官方售价 RMB 53,012，官网链接 https://www.apple.com.cn/shop/buy-mac/macbook-pro',
        }),
      },
    }],
    search_info: {
      search_results: [{ url: 'https://www.apple.com.cn/shop/buy-mac/macbook-pro' }],
    },
  };
  const ok = await model.publicLookup('kimi-k3.1-pro', '128G 的m5 max价格？', '2026-12-24', '', undefined, { fallbackModel: '' });
  assert.equal(ok.complete, true);
  assert.deepEqual(ok.sources, ['https://www.apple.com.cn/shop/buy-mac/macbook-pro']);
  assert.equal(seenBodies.at(-1)?.model, 'qwen4-max');
  assert.equal(seenBodies.at(-1)?.enable_search, true);
  assert.equal(seenBodies.at(-1)?.enable_thinking, false);

  // 2. 若模型仅给出私网/不可达伪造链接且无 search_info，必须拒绝放行而非伪造核实通过
  replyPayload = {
    choices: [{
      message: {
        content: JSON.stringify({
          complete: true,
          summary: '伪造内网来源 https://127.0.0.1/fake-price',
        }),
      },
    }],
  };
  await assert.rejects(
    () => model.publicLookup('qwen4-max', '128G 的m5 max价格？', '2026-12-24', '', undefined, { fallbackModel: '' }),
    /未返回可核对的网页来源/,
  );

  // 3. 若底层模型静默忽略 enable_search（无 search_info 且 prompt_tokens < 600），即使编造官网根链接也必须拒绝采信
  replyPayload = {
    usage: { prompt_tokens: 88, completion_tokens: 40 },
    choices: [{
      message: {
        content: JSON.stringify({
          complete: true,
          summary: '离线记忆猜测售价约 5 万元，参考 https://www.apple.com.cn/shop/buy-mac/macbook-pro',
        }),
      },
    }],
  };
  await assert.rejects(
    () => model.publicLookup('qwen4-max', '128G 的m5 max价格？', '2026-12-24', '', undefined, { fallbackModel: '' }),
    /未实际执行联网搜索/,
  );

  // 4. 若模型误输出伪 tool_call JSON 数组，必须拒收而非透传给用户
  replyPayload = {
    usage: { prompt_tokens: 5800, completion_tokens: 50 },
    choices: [{
      message: {
        content: '[{"tool":"web_search","query":"东方树叶500ml 价格"}]',
      },
    }],
  };
  await assert.rejects(
    () => model.publicLookup('qwen4-max', '东方树叶500ml卖多少钱一瓶？', '2026-12-24', '', undefined, { fallbackModel: '' }),
    /无法解析|未提供完整/,
  );

  // 5. summary 内偶发未转义双引号破坏 JSON 时，容错提取正文且不向用户泄露 JSON 外壳
  replyPayload = {
    usage: { prompt_tokens: 6400, completion_tokens: 80 },
    search_info: { search_results: [{ url: 'https://www.weather.com.cn/weather/101280101.shtml' }] },
    choices: [{
      message: {
        content: '{"complete":true,"summary":"广州市气象台已预警"25日起降温"，今日7~17℃。来源：https://www.weather.com.cn/weather/101280101.shtml"}',
      },
    }],
  };
  const recovered = await model.publicLookup('qwen4-max', '今天广州天气怎么样？', '2026-12-25', '', undefined, { fallbackModel: '' });
  assert.equal(recovered.complete, true);
  assert.doesNotMatch(recovered.text, /^\{"complete"/);
  assert.match(recovered.text, /今日7~17℃/);
});
