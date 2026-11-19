import assert from 'node:assert/strict';
import test from 'node:test';
import { KeywordRouter, LlmRouter } from '../src/router/router.ts';
import { readSearchResult, publicLookupTask } from '../src/plugins/workers/public-lookup.ts';
import { dm } from './helpers.ts';

const context = { search: () => [], recentSessions: () => [], runners: () => [] };
const question = '你帮我订一个12月份火山引擎AI原动力大会的票';
test('an unsupported booking request is routed to public lookup even after a capability refusal', async () => {
  const chat = async () => JSON.stringify({ action: 'reply', text: '暂不支持这个场景' });
  for (const router of [new KeywordRouter(), new LlmRouter({ name: 'test', chat }, 'fixture')]) {
    const decision = await router.decide(dm(question), [], context);
    assert.equal(decision.action, 'new_task');
    if (decision.action === 'new_task') {
      assert.equal(decision.kind, 'public_lookup');
      assert.equal(decision.args?.query, question);
    }
    assert.equal((await router.decide(dm('为什么刚才帮我订这个票会失败？'), [], context)).action, 'reply');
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
