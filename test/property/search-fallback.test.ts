// 属性测试 n：公开检索降级（dbb8928，#39/#41）。联网搜索限流/超时/服务端出错时换降级模型再搜一次，只换一次。
// 锚点：test/search-fallback.test.ts（限流/超时降级、4xx 不降级、双败写明两个原因、不留密钥）。
// 契约：
//   1. 搜索序列恰为 [主模型] 或 [主模型, 降级模型]：仅可降级错误触发降级；4xx/鉴权失败不降级；
//      降级关闭或降级模型与主模型相同时只搜一次；成功结论逐条对应（唯一 query/URL/结论标记）。
//   2. 双败时错误写明「改用 X 后仍未完成」及两个原因；服务方错误体里的密钥绝不残留。
// 夹具：mock globalThis.fetch（与锚点同法），全部请求指向 example.test，无真实网络/模型调用。
import assert from 'node:assert/strict';
import { OpenAICompatibleModel } from '../../src/plugins/models/index.ts';
import { PublicLookupError } from '../../src/core/public-lookup-trace.ts';
import { prop, int, pickOf, record, type Gen } from './kit.ts';

const token = (n: number) => n.toString(36);
const bool = pickOf([true, false]);
const PRIMARY = 'fixture-primary';
const FALLBACK = 'fixture-fallback';

type Outcome = 'ok' | 'rate429' | 'http503' | 'timeout' | 'bad400' | 'quota403' | 'auth403' | 'network';
const FALLS_BACK: Record<Outcome, boolean> = { ok: false, rate429: true, http503: true, timeout: true, bad400: false, quota403: true, auth403: false, network: true };
const FAILING: Outcome[] = ['rate429', 'http503', 'timeout', 'quota403', 'auth403', 'network', 'bad400'];

interface Case { primary: Outcome; second: Outcome; enabled: boolean; sameModel: boolean; qToken: number; urlToken: number }

function replyFor(outcome: Outcome, model: string, c: Case, apiKey: string): Response {
  switch (outcome) {
    case 'ok': {
      const url = `https://example.test/events/${token(c.urlToken)}`;
      return Response.json({ status: 'completed', output: [
        { type: 'web_search_call', status: 'completed', action: { query: 'q', sources: [{ url }] } },
        { type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ complete: true, summary: `结论-${model}-${token(c.qToken)} ${url}` }) }] },
      ] });
    }
    case 'rate429': return Response.json({ error: { code: 'Throttling.RateQuota', message: 'Requests rate limit exceeded for ' + apiKey } }, { status: 429 });
    case 'http503': return new Response('busy', { status: 503 });
    case 'timeout': throw new DOMException('fixture timeout', 'TimeoutError');
    case 'bad400': return new Response('bad request', { status: 400 });
    case 'quota403': return Response.json({ code: 'AllocationQuota.FreeTierOnly', message: 'free tier used up' }, { status: 403 });
    case 'auth403': return Response.json({ code: 'InvalidApiKey', message: 'invalid key ' + apiKey }, { status: 403 });
    case 'network': throw new TypeError('fetch failed');
  }
}

/** 跑一次 publicLookup，返回搜索序列、轨迹记录与结果/错误。homepage='' 走锚点同款「无候选官网」路径。 */
async function runCase(c: Case): Promise<{ searched: string[]; traceLog: unknown[]; result?: { complete: boolean; text: string; sources: string[] }; error?: unknown; apiKey: string }> {
  const apiKey = `sk-prop-${token(c.qToken)}-abcdefghijklmnopqrstuvwxyz`;
  const model = new OpenAICompatibleModel('fixture', 'https://api.example.test/v1', apiKey);
  const searched: string[] = [];
  const traceLog: unknown[] = [];
  const trace = {
    start: (name: string, evidence: unknown) => { traceLog.push({ name, evidence }); return `step-${traceLog.length}`; },
    end: (step: string, status: string, reason: string, evidence?: unknown) => { traceLog.push({ step, status, reason, evidence }); },
    report: (name: string, status: string, evidence: unknown) => { traceLog.push({ name, status, evidence }); },
  };
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith('/chat/completions')) return Response.json({ choices: [{ message: { content: '{"homepage":""}' } }] });
    if (u.endsWith('/responses')) {
      const m = JSON.parse(String(init?.body)).model as string;
      searched.push(m);
      return replyFor(m === PRIMARY ? c.primary : c.second, m, c, apiKey);
    }
    throw new Error(`unexpected url ${u}`);
  }) as typeof fetch;
  try {
    const result = await model.publicLookup(PRIMARY, `查询-${token(c.qToken)} 活动报名`, '2026-11-01', '', trace, {
      fallbackModel: c.enabled ? (c.sameModel ? PRIMARY : FALLBACK) : '',
      timeoutMs: 5000,
    });
    return { searched, traceLog, result, apiKey };
  } catch (error) {
    return { searched, traceLog, error, apiKey };
  } finally {
    globalThis.fetch = original;
  }
}

const describe = (o: Outcome): RegExp => o === 'timeout' ? /超时/ : o === 'network' ? /fetch failed/ : o === 'rate429' ? /HTTP 429/ : o === 'http503' ? /HTTP 503/ : o === 'bad400' ? /HTTP 400/ : /HTTP 403/;

prop('检索降级：仅可降级错误触发换模型，序列恰好一次降级，成功结论逐条对应', 7261, 150,
  record({
    primary: pickOf<Outcome>(['ok', 'rate429', 'http503', 'timeout', 'bad400', 'quota403', 'auth403', 'network']),
    second: pickOf<Outcome>(['ok', 'rate429', 'http503', 'timeout', 'bad400', 'quota403', 'auth403', 'network']),
    enabled: bool, sameModel: bool, qToken: int(0, 1_000_000_000), urlToken: int(0, 1_000_000_000),
  }),
  async (c) => {
    const OUTCOMES = ['ok', 'rate429', 'http503', 'timeout', 'bad400', 'quota403', 'auth403', 'network'];
    if (!OUTCOMES.includes(c.primary) || !OUTCOMES.includes(c.second) || typeof c.enabled !== 'boolean' || typeof c.sameModel !== 'boolean' || !Number.isInteger(c.qToken) || !Number.isInteger(c.urlToken)) throw new TypeError('收缩产生的无效输入');
    const { searched, traceLog, result, error, apiKey } = await runCase(c);
    const willFallBack = c.enabled && !c.sameModel && FALLS_BACK[c.primary];
    assert.equal(searched[0], PRIMARY, '必须先搜主模型');
    assert.deepEqual(searched, willFallBack ? [PRIMARY, FALLBACK] : [PRIMARY], '搜索序列必须恰好一次降级或不降级');
    if (c.primary === 'ok') {
      assert.ok(result, '主模型成功必须有结果');
      assert.equal(result!.complete, true);
      assert.ok(result!.text.includes(`结论-${PRIMARY}-${token(c.qToken)}`), '结论必须逐条对应本次查询');
      assert.ok(result!.sources.includes(`https://example.test/events/${token(c.urlToken)}`), '来源 URL 逐条对应');
    } else if (willFallBack && c.second === 'ok') {
      assert.ok(result, '降级成功必须有结果');
      assert.ok(result!.text.includes(`结论-${FALLBACK}-${token(c.qToken)}`), '必须采用降级模型的结论（不得冒充主模型）');
    } else {
      assert.ok(error, '该失败路径必须抛出错误');
      assert.ok(!JSON.stringify(String((error as Error)?.message ?? error)).includes(apiKey), '错误不得带密钥');
    }
    if (result) assert.ok(!JSON.stringify(result).includes(apiKey), '结果不得带密钥');
    assert.ok(!JSON.stringify(traceLog).includes(apiKey), '轨迹证据不得带密钥');
  },
);

prop('检索降级：双败错误写明两个原因与降级模型，密钥绝不残留', 7262, 150,
  record({
    primary: pickOf<Outcome>(['rate429', 'http503', 'timeout', 'quota403', 'network']),
    second: pickOf<Outcome>(FAILING),
    qToken: int(0, 1_000_000_000), urlToken: int(0, 1_000_000_000),
  }),
  async ({ primary, second, qToken, urlToken }) => {
    if (!FAILING.includes(primary) || !FAILING.includes(second) || !Number.isInteger(qToken) || !Number.isInteger(urlToken)) throw new TypeError('收缩产生的无效输入');
    const c: Case = { primary, second, enabled: true, sameModel: false, qToken, urlToken };
    const { searched, traceLog, error, apiKey } = await runCase(c);
    assert.deepEqual(searched, [PRIMARY, FALLBACK]);
    assert.ok(error instanceof PublicLookupError, '双败必须抛 PublicLookupError');
    const e = error as PublicLookupError;
    assert.match(e.message, new RegExp(`改用 ${FALLBACK} 后仍未完成`), '必须写明降级模型');
    assert.match(e.message, describe(primary), '必须保留主模型失败原因');
    assert.match(e.message, describe(second), '必须保留降级模型失败原因');
    assert.ok(!e.message.includes(apiKey), '错误消息不得带密钥');
    assert.ok(!(e.detail ?? '').includes(apiKey), '服务方错误详情不得带密钥');
    assert.ok(!JSON.stringify(traceLog).includes(apiKey), '轨迹证据不得带密钥（errorDetail 必须脱敏）');
    // 不降级时（4xx/鉴权）只搜一次，错误不提降级。
    const off = await runCase({ ...c, primary: 'bad400', enabled: true });
    assert.deepEqual(off.searched, [PRIMARY]);
    assert.ok(off.error instanceof PublicLookupError);
    assert.ok(!(off.error as PublicLookupError).message.includes('改用'), '不降级时不得声称换过模型');
  },
);
