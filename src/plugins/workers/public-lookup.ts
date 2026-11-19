import type { WorkerOutcome } from '../../core/types.ts';

export interface PublicSearchResult {
  text: string;
  complete: boolean;
  sources: string[];
}

interface SearchOutput {
  type: string;
  status?: string;
  urls?: string[];
  action?: { url?: string; sources?: { url?: string }[] };
  content?: { type: string; text?: string; annotations?: { type: string; url?: string }[] }[];
}

export function readSearchResult(response: { status?: string; output?: SearchOutput[] }): PublicSearchResult {
  const items = response.output ?? [];
  if (response.status !== 'completed' || !items.some(item => (item.type === 'web_search_call' || item.type === 'web_extractor_call') && item.status === 'completed')) {
    throw new Error('公开网页检索未完成，尚无可核实的结果。');
  }
  const finalMessage = items.findLast(item => item.type === 'message');
  const textBlocks = (finalMessage?.content ?? []).filter(block => block.type === 'output_text');
  const text = textBlocks.map(block => block.text ?? '').join('\n').trim();
  const links = items.filter(item => item.type === 'web_search_call').flatMap(item => item.action?.sources ?? [])
    .concat(items.filter(item => item.type === 'web_extractor_call' && item.status === 'completed')
      .flatMap(item => item.urls ?? []).map(url => ({ url })))
    .concat(textBlocks.flatMap(block => block.annotations ?? []).filter(annotation => annotation.type === 'url_citation'));
  const sources = [...new Set(links.map(link => link.url).filter((url): url is string => !!url && /^https?:\/\//i.test(url)))];
  if (!text || !sources.length) throw new Error('检索服务未返回可核对的网页来源。');
  return readPublicReport(text, sources);
}

export function readPublicReport(text: string, sources: string[]): PublicSearchResult {
  let report;
  try {
    report = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/gi, ''));
  } catch {
    throw new Error('检索服务返回了无法解析的核验结论。');
  }
  if (typeof report?.summary !== 'string' || !report.summary.trim() || typeof report.complete !== 'boolean') {
    throw new Error('检索服务未提供完整的核验结论。');
  }
  return { text: report.summary.trim(), complete: report.complete, sources };
}

export type PublicLookup = (query: string, date: string, homepage?: string) => Promise<PublicSearchResult>;

export async function publicLookupTask(query: unknown, lookup: PublicLookup | undefined, date: string, homepage?: string): Promise<WorkerOutcome> {
  if (typeof query !== 'string' || !query.trim()) return { status: 'failed', error: '缺少要查的公开信息。' };
  if (!lookup) return { status: 'failed', error: '当前执行模型没有配置公开网页检索。' };
  let result: PublicSearchResult;
  try {
    result = await lookup(query, date, homepage);
  } catch (error) {
    const reason = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
      ? '等待检索服务响应超时。' : error instanceof Error ? error.message : '检索服务不可用。';
    return { status: 'failed', error: '公开查询未完成。' + reason };
  }
  const sourceKeys = new Set(result.sources.map(urlKey));
  let verifiedLink = false;
  let unverifiedLink = false;
  const summary = result.text.replace(/https?:\/\/[^\s<>()\[\]，。；、！？“”【】]+/gi, url => {
    if (sourceKeys.has(urlKey(url))) {
      verifiedLink = true;
      return url;
    }
    unverifiedLink = true;
    return '（链接未核实）';
  });
  if (!verifiedLink) return { status: 'failed', traceStatus: 'incomplete', error: '本次检索没有获得与结论对应的可核实来源。' };
  return result.complete && !unverifiedLink ? { status: 'done', summary } : { status: 'failed', traceStatus: 'incomplete', error: summary };
}

function urlKey(value: string): string {
  try {
    const url = new URL(value);
    url.hash = '';
    return url.toString();
  } catch {
    return '';
  }
}
