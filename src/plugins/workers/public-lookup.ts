import type { WorkerOutcome } from '../../core/types.ts';
import { PublicLookupError, type PublicLookupTrace } from '../../core/public-lookup-trace.ts';

export interface PublicSearchResult {
  text: string;
  complete: boolean;
  sources: string[];
}

interface SearchOutput {
  type: string;
  status?: string;
  urls?: string[];
  action?: { url?: string; query?: string; sources?: { url?: string }[] };
  content?: { type: string; text?: string; annotations?: { type: string; url?: string }[] }[];
}

export function reportProviderTools(response: { output?: SearchOutput[] }, trace: PublicLookupTrace, provider: string, model: string): void {
  if (!Array.isArray(response?.output)) return;
  for (const item of response.output) {
    if (item?.type !== 'web_search_call' && item?.type !== 'web_extractor_call') continue;
    const search = item.type === 'web_search_call';
    const sources = Array.isArray(item.action?.sources) ? item.action.sources.map(source => source?.url) : [];
    const urls = [item.action?.url, ...(Array.isArray(item.urls) ? item.urls : []), ...sources]
      .filter((value): value is string => typeof value === 'string');
    const status = item.status === 'completed' ? 'success' : item.status === 'failed' ? 'error'
      : item.status === 'cancelled' ? 'cancelled' : 'incomplete';
    trace.report(search ? 'public_provider_search' : 'public_provider_extract', status,
      { provider, model, query: search ? item.action?.query : undefined, toolStatus: item.status, urls: [...new Set(urls)] });
  }
}

export function readSearchResult(response: { status?: string; output?: SearchOutput[] }): PublicSearchResult {
  const items = response.output ?? [];
  if (response.status !== 'completed' || !items.some(item => (item.type === 'web_search_call' || item.type === 'web_extractor_call') && item.status === 'completed')) {
    throw new PublicLookupError('公开网页检索未完成，尚无可核实的结果。', 'public_tools_incomplete');
  }
  const finalMessage = items.findLast(item => item.type === 'message');
  const textBlocks = (finalMessage?.content ?? []).filter(block => block.type === 'output_text');
  const text = textBlocks.map(block => block.text ?? '').join('\n').trim();
  const links = items.filter(item => item.type === 'web_search_call').flatMap(item => item.action?.sources ?? [])
    .concat(items.filter(item => item.type === 'web_extractor_call' && item.status === 'completed')
      .flatMap(item => item.urls ?? []).map(url => ({ url })))
    .concat(textBlocks.flatMap(block => block.annotations ?? []).filter(annotation => annotation.type === 'url_citation'));
  const sources = [...new Set(links.map(link => link.url).filter((url): url is string => !!url && /^https?:\/\//i.test(url)))];
  if (!text || !sources.length) throw new PublicLookupError('检索服务未返回可核对的网页来源。', 'public_missing_sources');
  return readPublicReport(text, sources);
}

export function readPublicReport(text: string, sources: string[]): PublicSearchResult {
  let report;
  try {
    report = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/gi, ''));
  } catch {
    throw new PublicLookupError('检索服务返回了无法解析的核验结论。', 'public_invalid_response');
  }
  if (typeof report?.summary !== 'string' || !report.summary.trim() || typeof report.complete !== 'boolean') {
    throw new PublicLookupError('检索服务未提供完整的核验结论。', 'public_invalid_response');
  }
  return { text: report.summary.trim(), complete: report.complete, sources };
}

// 匹配正文中的公开 URL，在空白、ASCII 边界符及中文全角标点/括号处截断，避免把「）」等并入 URL。
export const PUBLIC_URL_RE = /https?:\/\/[^\s<>()\[\]{}"'，。；、！？：（）「」『』《》“”‘’【】]+/gi;

const TRAILING_URL_PUNCT_RE = /[.,;:!?]+$/;

export function trimUrlBoundary(raw: string): { url: string; trailing: string } {
  const match = raw.match(TRAILING_URL_PUNCT_RE);
  if (!match) return { url: raw, trailing: '' };
  return { url: raw.slice(0, raw.length - match[0].length), trailing: match[0] };
}

export function extractPublicUrls(text: string): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const raw of text.match(PUBLIC_URL_RE) ?? []) {
    const { url } = trimUrlBoundary(raw.trim());
    if (url && !seen.has(url)) {
      seen.add(url);
      urls.push(url);
    }
  }
  return urls;
}

export function replacePublicUrls(text: string, replacer: (url: string) => string): string {
  return text.replace(PUBLIC_URL_RE, raw => {
    const { url, trailing } = trimUrlBoundary(raw);
    return replacer(url) + trailing;
  });
}

export function urlKey(value: string): string {
  try {
    const url = new URL(value);
    url.hash = '';
    return url.toString();
  } catch {
    return '';
  }
}

export type PublicLookup = (query: string, date: string, homepage?: string, trace?: PublicLookupTrace) => Promise<PublicSearchResult>;

export async function publicLookupTask(query: unknown, lookup: PublicLookup | undefined, date: string, homepage?: string, trace?: PublicLookupTrace): Promise<WorkerOutcome> {
  if (typeof query !== 'string' || !query.trim()) return { status: 'failed', error: '缺少要查的公开信息。' };
  if (!lookup) return { status: 'failed', error: '当前执行模型没有配置公开网页检索。' };
  let result: PublicSearchResult;
  try {
    result = await lookup(query, date, homepage, trace);
  } catch (error) {
    const reason = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
      ? '等待检索服务响应超时。' : error instanceof Error ? error.message : '检索服务不可用。';
    return { status: 'failed', error: '公开查询未完成。' + reason };
  }
  const sourceKeys = new Set(result.sources.map(urlKey));
  const step = trace?.start('public_result_check', { urls: result.sources });
  let verifiedLink = false;
  let unverifiedLink = false;
  const summary = replacePublicUrls(result.text, url => {
    if (sourceKeys.has(urlKey(url))) {
      verifiedLink = true;
      return url;
    }
    unverifiedLink = true;
    return '（链接未核实）';
  });
  const complete = verifiedLink && result.complete && !unverifiedLink;
  if (trace && step) {
    const reason = !verifiedLink ? 'public_missing_sources' : unverifiedLink ? 'public_unverified_link'
      : complete ? 'ok' : 'public_result_incomplete';
    trace.end(step, complete ? 'success' : 'incomplete', reason,
      { summary: complete ? '结论中的来源链接通过核对。' : '本次检索的结论或来源未达到完成条件。' });
  }
  if (!verifiedLink) return { status: 'failed', traceStatus: 'incomplete', error: '本次检索没有获得与结论对应的可核实来源。' };
  return complete ? { status: 'done', summary } : { status: 'failed', traceStatus: 'incomplete', error: summary };
}
