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

test('Token Plan 端点走原生 DashScope 生成接口(enable_source)而非 /responses 或 /chat/completions，支持 search_info 与 SSRF 拦截', async t => {
  const { OpenAICompatibleModel } = await import('../src/plugins/models/index.ts');
  const { discoverPublicPages, isSafePublicProviderUrl, verifyPublicUrl } = await import('../src/plugins/models/public-pages.ts');

  // 子路径私网与带凭证 URL 在归一化后依然被 SSRF 守卫拒绝
  await assert.rejects(discoverPublicPages('https://127.0.0.1/shop/buy-mac/m5-max', question, '2026-12-24'));
  await assert.rejects(discoverPublicPages('https://user:secret@example.com/shop/buy-mac', question, '2026-12-24'));
  assert.equal(await verifyPublicUrl('https://127.0.0.1/secret'), false);
  assert.equal(await verifyPublicUrl('http://example.com/insecure'), false);
  // 服务端 search_info 来源校验：允许公开 http/https，严禁私网/IP/localhost/凭据/自定义端口
  assert.equal(isSafePublicProviderUrl('http://www.sohu.com/a/1082836540_122066679'), true);
  assert.equal(isSafePublicProviderUrl('https://www.baiyunairport.com/traffic'), true);
  assert.equal(isSafePublicProviderUrl('http://127.0.0.1/secret'), false);
  assert.equal(isSafePublicProviderUrl('https://10.0.0.1/internal'), false);
  assert.equal(isSafePublicProviderUrl('https://localhost/admin'), false);
  assert.equal(isSafePublicProviderUrl('https://foo.local/secret'), false);
  assert.equal(isSafePublicProviderUrl('https://user:pass@example.com/a'), false);
  assert.equal(isSafePublicProviderUrl('https://example.com:8443/a'), false);

  const seenRequests: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
  let replyPayload: any;
  let replyStatus = 200;
  let replyHandler: ((url: string, body: any) => Response) | undefined;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    assert.doesNotMatch(url, /\/responses$/, 'Token Plan 严禁调用会挂起超时的 /responses 接口');
    const body = JSON.parse(String(init?.body ?? '{}'));
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    seenRequests.push({ url, headers, body });
    if (url.endsWith('/chat/completions')) {
      return Response.json({ choices: [{ message: { content: '{"homepage":""}' } }] });
    }
    assert.match(url, /\/api\/v1\/services\/aigc\/multimodal-generation\/generation$/);
    if (replyHandler) return replyHandler(url, body);
    return Response.json(replyPayload, { status: replyStatus });
  });

  const secretKey = 'sk-sp-test-token-plan-secret-999999';
  const model = new OpenAICompatibleModel('dashscope', 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', secretKey);

  // 1. 原生接口返回 output.search_info.search_results（含 http 公开源 + 混合私网脏源过滤）+ kimi 自动切换 qwen4-max
  replyPayload = {
    usage: { input_tokens: 6386, output_tokens: 210, plugins: { search: { count: 1, strategy: 'turbo' } } },
    output: {
      search_info: {
        search_results: [
          { url: 'http://127.0.0.1/evil-ssrf', title: 'evil' },
          { url: 'http://www.sohu.com/a/1082836540_122066679', title: '白云机场交通攻略' },
          { url: 'https://www.apple.com.cn/shop/buy-mac/macbook-pro', title: 'Apple' },
        ],
      },
      choices: [{
        message: {
          content: [{
            text: JSON.stringify({
              complete: true,
              summary: '16 英寸 M5 Max 128GB/2TB 官方售价 RMB 53,012，官网链接（https://www.apple.com.cn/shop/buy-mac/macbook-pro）。',
            }),
          }],
        },
      }],
    },
  };
  const ok = await model.publicLookup('kimi-k3.1-pro', '128G 的m5 max价格？', '2026-12-24', '', undefined, { fallbackModel: '' });
  assert.equal(ok.complete, true);
  assert.deepEqual(ok.sources, ['http://www.sohu.com/a/1082836540_122066679', 'https://www.apple.com.cn/shop/buy-mac/macbook-pro']);
  assert.equal(ok.sources.includes('http://127.0.0.1/evil-ssrf'), false);
  const lastReq = seenRequests.at(-1)!;
  assert.equal(lastReq.headers['x-dashscope-sse'], 'disable');
  assert.equal(lastReq.body.model, 'qwen4-max');
  assert.equal(lastReq.body.parameters?.enable_search, true);
  assert.equal(lastReq.body.parameters?.enable_thinking, false);
  assert.equal(lastReq.body.parameters?.result_format, 'message');
  assert.equal(lastReq.body.parameters?.search_options?.enable_source, true);
  assert.equal(lastReq.body.parameters?.search_options?.forced_search, true);
  // 验证经 publicLookupTask 端到端通过（全角括号内 URL 正常核验）
  const taskOk = await publicLookupTask('128G 的m5 max价格？', async () => ok, '2026-12-24');
  assert.equal(taskOk.status, 'done');

  // 1b. 模型正文中写了 https 版本链接而 search_info 返回 ≥8 条（含对应 http 版本），仍能核验并对齐正文链接而不被截断
  replyPayload = {
    usage: { input_tokens: 6100, output_tokens: 180 },
    output: {
      search_info: {
        search_results: [
          { url: 'http://www.sohu.com/a/1082836540_122066679', title: '白云机场打车攻略' },
          { url: 'https://example.org/p2', title: '2' },
          { url: 'https://example.org/p3', title: '3' },
          { url: 'https://example.org/p4', title: '4' },
          { url: 'https://example.org/p5', title: '5' },
          { url: 'https://example.org/p6', title: '6' },
          { url: 'https://example.org/p7', title: '7' },
          { url: 'https://example.org/p8', title: '8' },
          { url: 'https://example.org/p9', title: '9' },
        ],
      },
      choices: [{
        message: {
          content: [{
            text: JSON.stringify({
              complete: true,
              summary: '广州白云机场打车到市区约 94-160 元，参考（https://www.sohu.com/a/1082836540_122066679）。',
            }),
          }],
        },
      }],
    },
  };
  const schemeMatched = await model.publicLookup('deepseek-v4.1-flash-1214', '去白云机场打车大概多少钱', '2026-12-27', '', undefined, { fallbackModel: '' });
  assert.equal(seenRequests.at(-1)?.body.model, 'qwen4-max');
  assert.match(schemeMatched.text, /http:\/\/www\.sohu\.com\/a\/1082836540_122066679/);
  assert.doesNotMatch(schemeMatched.text, /子链接未响应/);
  const schemeTask = await publicLookupTask('去白云机场打车大概多少钱', async () => schemeMatched, '2026-12-27');
  assert.equal(schemeTask.status, 'done');

  replyPayload = {
    usage: { input_tokens: 5900, output_tokens: 150 },
    output: {
      search_info: {
        search_results: [
          { url: 'http://www.sohu.com/a/1082836540_122066679', title: '白云机场打车攻略' },
        ],
      },
      choices: [{
        message: {
          content: [{
            text: JSON.stringify({
              complete: true,
              summary: '广州白云机场打车到珠江新城约 100-150 元（未附正文 URL）。',
            }),
          }],
        },
      }],
    },
  };
  const attached = await model.publicLookup('qwen4-max', '去白云机场打车大概多少钱', '2026-12-27', '', undefined, { fallbackModel: '' });
  assert.match(attached.text, /参考来源：\nhttp:\/\/www\.sohu\.com\/a\/1082836540_122066679/);
  const attachedTask = await publicLookupTask('去白云机场打车大概多少钱', async () => attached, '2026-12-27');
  assert.equal(attachedTask.status, 'done');

  // 2. 若模型仅给出私网/不可达伪造链接且无 search_info，必须拒绝放行并在 trace 中记录脱敏诊断（含失败原因、不含密钥）
  replyPayload = {
    usage: { input_tokens: 6100, output_tokens: 60 },
    output: {
      search_info: { search_results: [] },
      choices: [{
        message: {
          content: [{
            text: JSON.stringify({
              complete: true,
              summary: `伪造内网来源 https://127.0.0.1/fake-price?key=${secretKey}`,
            }),
          }],
        },
      }],
    },
  };
  const traceEvents: any[] = [];
  const captureTrace = {
    start: (name: string, evidence: any) => { traceEvents.push({ kind: 'start', name, evidence }); return `${name}-${traceEvents.length}`; },
    end: (step: string, status: string, reason: string, evidence?: any) => { traceEvents.push({ kind: 'end', step, status, reason, evidence }); },
    report: (name: string, status: string, evidence: any) => { traceEvents.push({ kind: 'report', name, status, evidence }); },
  };
  await assert.rejects(
    () => model.publicLookup('qwen4-max', '128G 的m5 max价格？', '2026-12-24', '', captureTrace, { fallbackModel: '' }),
    /未返回可核对的网页来源/,
  );
  const providerReport = traceEvents.find(e => e.kind === 'report' && e.name === 'public_provider_search');
  assert.equal(providerReport?.status, 'incomplete');
  assert.match(String(providerReport?.evidence?.summary ?? ''), /127\.0\.0\.1\/fake-price.*invalid_url/);
  const responseEnd = traceEvents.find(e => e.kind === 'end' && String(e.step).startsWith('public_response_check'));
  assert.equal(responseEnd?.reason, 'public_missing_sources');
  assert.match(String(responseEnd?.evidence?.summary ?? ''), /provider_urls=0; checked=1/);
  assert.doesNotMatch(JSON.stringify(traceEvents), /sk-sp-test-token-plan-secret-999999/);

  // 3. 若底层模型静默忽略 enable_search（无 search_info 且 input_tokens < 600），即使编造官网根链接也必须拒绝采信
  replyPayload = {
    usage: { input_tokens: 88, output_tokens: 40 },
    output: {
      choices: [{
        message: {
          content: [{
            text: JSON.stringify({
              complete: true,
              summary: '离线记忆猜测售价约 5 万元，参考 https://www.apple.com.cn/shop/buy-mac/macbook-pro',
            }),
          }],
        },
      }],
    },
  };
  await assert.rejects(
    () => model.publicLookup('qwen4-max', '128G 的m5 max价格？', '2026-12-24', '', undefined, { fallbackModel: '' }),
    /未实际执行联网搜索/,
  );

  // 4. 若模型误输出伪 tool_call JSON 数组，必须拒收而非透传给用户
  replyPayload = {
    usage: { input_tokens: 5800, output_tokens: 50 },
    output: {
      choices: [{
        message: {
          content: [{ text: '[{"tool":"web_search","query":"东方树叶500ml 价格"}]' }],
        },
      }],
    },
  };
  await assert.rejects(
    () => model.publicLookup('qwen4-max', '东方树叶500ml卖多少钱一瓶？', '2026-12-24', '', undefined, { fallbackModel: '' }),
    /无法解析|未提供完整/,
  );

  // 5. summary 内偶发未转义双引号破坏 JSON 时，容错提取正文且不向用户泄露 JSON 外壳
  replyPayload = {
    usage: { input_tokens: 6400, output_tokens: 80 },
    output: {
      search_info: { search_results: [{ url: 'https://www.weather.com.cn/weather/101280101.shtml' }] },
      choices: [{
        message: {
          content: [{
            text: '{"complete":true,"summary":"广州市气象台已预警"25日起降温"，今日7~17℃。来源：https://www.weather.com.cn/weather/101280101.shtml"}',
          }],
        },
      }],
    },
  };
  const recovered = await model.publicLookup('qwen4-max', '今天广州天气怎么样？', '2026-12-25', '', undefined, { fallbackModel: '' });
  assert.equal(recovered.complete, true);
  assert.doesNotMatch(recovered.text, /^\{"complete"/);
  assert.match(recovered.text, /今日7~17℃/);

  // 6. Token Plan 主模型返回 HTTP 429 或 public_missing_sources 时自动降级到备用模型 qwen3.8-flash 重试一次
  const fallbackModels: string[] = [];
  replyHandler = (_url, body) => {
    fallbackModels.push(body.model);
    if (body.model === 'qwen4-max') {
      return Response.json({
        usage: { input_tokens: 6200, output_tokens: 40 },
        output: {
          search_info: { search_results: [] },
          choices: [{ message: { content: [{ text: JSON.stringify({ complete: true, summary: '无来源纯文本结论' }) }] } }],
        },
      });
    }
    return Response.json({
      usage: { input_tokens: 6100, output_tokens: 120 },
      output: {
        search_info: { search_results: [{ url: 'https://www.weather.com.cn/weather/101280101.shtml' }] },
        choices: [{ message: { content: [{ text: JSON.stringify({ complete: true, summary: '备用模型检索成功，来源：https://www.weather.com.cn/weather/101280101.shtml' }) }] } }],
      },
    });
  };
  const fbOk = await model.publicLookup('qwen4-max', '明天广州会下雨吗', '2026-12-27', '', undefined, { fallbackModel: 'qwen3.8-flash' });
  assert.deepEqual(fallbackModels, ['qwen4-max', 'qwen3.8-flash']);
  assert.equal(fbOk.complete, true);
  assert.deepEqual(fbOk.sources, ['https://www.weather.com.cn/weather/101280101.shtml']);

  // 7. 异常 HTTP 状态码（如 500）透传错误
  replyHandler = () => Response.json({ code: 'InternalError', message: 'server busy' }, { status: 500 });
  await assert.rejects(
    () => model.publicLookup('qwen4-max', '明天广州会下雨吗', '2026-12-27', '', undefined, { fallbackModel: '' }),
    /HTTP 500/,
  );
});

test('公开检索 URL 提取严格截断中文全角括号/书名号与尾部孤立英文标点', async () => {
  const { extractPublicUrls, replacePublicUrls } = await import('../src/plugins/workers/public-lookup.ts');
  const text = '（来源：https://www.baiyunairport.com）参考 https://www.sina.com.cn（新浪新闻），见「https://www.gz.gov.cn」与《https://www.gz.gov.cn/traffic/》，详情见 https://example.com/guide. 完毕。';
  assert.deepEqual(extractPublicUrls(text), [
    'https://www.baiyunairport.com',
    'https://www.sina.com.cn',
    'https://www.gz.gov.cn',
    'https://www.gz.gov.cn/traffic/',
    'https://example.com/guide',
  ]);
  const preserved = replacePublicUrls('详情见（https://www.baiyunairport.com）或 https://example.com/guide.', u => `[${u}]`);
  assert.equal(preserved, '详情见（[https://www.baiyunairport.com]）或 [https://example.com/guide].');

  // 端到端验证 publicLookupTask 不会因中文全角括号把合法来源误判为未核实链接
  const outcome = await publicLookupTask(
    '去白云机场打车大概多少钱',
    async () => ({
      complete: true,
      text: '白云机场打车到市区约 100-160 元（来源：https://www.baiyunairport.com）。',
      sources: ['https://www.baiyunairport.com'],
    }),
    '2026-12-27',
  );
  assert.equal(outcome.status, 'done');
  if (outcome.status === 'done') {
    assert.match(outcome.summary, /（来源：https:\/\/www\.baiyunairport\.com）。/);
  }
});
