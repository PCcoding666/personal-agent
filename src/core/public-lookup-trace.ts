export type PublicTraceStatus = 'success' | 'error' | 'incomplete' | 'cancelled';

export interface PublicTraceEvidence {
  provider?: string;
  model?: string;
  url?: string;
  urls?: string[];
  query?: string;
  httpStatus?: number;
  toolStatus?: string;
  summary?: string;
  excerpt?: string;
}

export interface PublicLookupTrace {
  start(name: string, evidence: PublicTraceEvidence): string;
  end(step: string, status: PublicTraceStatus, reason: string, evidence?: PublicTraceEvidence): void;
  report(name: string, status: PublicTraceStatus, evidence: PublicTraceEvidence): void;
}

export class PublicLookupError extends Error {
  readonly reason: string;
  readonly httpStatus?: number;
  /** 服务方返回的错误码和说明，已截断，写进步骤记录。 */
  readonly detail?: string;

  constructor(message: string, reason: string, httpStatus?: number, detail?: string) {
    super(message);
    this.reason = reason;
    this.httpStatus = httpStatus;
    this.detail = detail;
  }
}

export async function publicStep<T>(
  trace: PublicLookupTrace | undefined,
  name: string,
  evidence: PublicTraceEvidence,
  run: () => Promise<T> | T,
  describe?: (value: T) => PublicTraceEvidence,
): Promise<T> {
  if (!trace) return await run();
  const id = trace.start(name, evidence);
  let value: T;
  try {
    value = await run();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    const reason = error instanceof PublicLookupError ? error.reason
      : error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name) ? 'timeout'
      : code === 'ENOTFOUND' || code === 'EAI_AGAIN' ? 'public_dns_error'
      : code === 'ERR_INVALID_URL' ? 'public_invalid_url'
      : error instanceof SyntaxError ? 'public_invalid_response' : 'public_request_failed';
    trace.end(id, 'error', reason, error instanceof PublicLookupError ? { httpStatus: error.httpStatus, summary: error.detail } : undefined);
    throw error;
  }
  trace.end(id, 'success', 'ok', describe?.(value));
  return value;
}
