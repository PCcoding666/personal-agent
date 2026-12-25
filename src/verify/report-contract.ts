import { isDeepStrictEqual } from 'node:util';
import { crc32, inflateSync } from 'node:zlib';

// 严格解析静态证据。PR 门禁和浏览器自检均先验证同一份原始文件，不信任页面脚本修改后的 DOM。
type RecordValue = Record<string, unknown>;
function record(value: unknown): value is RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function uniqueId(row: RecordValue, seen: Set<string>): boolean {
  if (!nonblank(row.id) || seen.has(row.id)) return false;
  seen.add(row.id);
  return true;
}
// Structural check only. Chrome performs the actual decode during html-check.
function jpeg(bytes: Buffer) {
  if (bytes.length < 24 || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return false;
  let frame = false;
  for (let pos = 2; pos + 4 < bytes.length;) {
    if (bytes[pos++] !== 0xff) return false;
    while (bytes[pos] === 0xff) pos++;
    if (pos + 3 > bytes.length) return false;
    const type = bytes[pos++];
    const size = bytes.readUInt16BE(pos);
    if (size < 2 || pos + size > bytes.length - 2) return false;
    if (type === 0xc0 || type === 0xc1 || type === 0xc2) {
      if (size < 11 || size !== 8 + bytes[pos + 7] * 3 || !bytes.readUInt16BE(pos + 3) || !bytes.readUInt16BE(pos + 5)) return false;
      frame = true;
    }
    if (type === 0xda) return frame && size >= 8 && pos + size < bytes.length - 2;
    pos += size;
  }
  return false;
}
// A valid chunk CRC alone says nothing about a PNG's compressed pixels.
function pngPixels(bytes: Buffer, chunks: Buffer[]) {
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  const depth = bytes[24], color = bytes[25], channels = [1, 0, 3, 1, 2, 0, 4][color];
  if (!channels || bytes[26] || bytes[27] || bytes[28] > 1 ||
      !(color === 0 ? [1, 2, 4, 8, 16] : color === 3 ? [1, 2, 4, 8] : [8, 16]).includes(depth)) return false;
  // Non-interlaced scanlines, or the seven Adam7 passes.
  const passes = bytes[28] === 0 ? [[0, 0, 1, 1]] : [
    [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4],
    [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
  ];
  const layout = passes.filter(([x, y]) => x < width && y < height).map(([x, y, dx, dy]) => ({
    size: 1 + Math.ceil(Math.ceil((width - x) / dx) * channels * depth / 8),
    rows: Math.ceil((height - y) / dy),
  }));
  const length = layout.reduce((total, { size, rows }) => total + size * rows, 0);
  if (length > 64 * 1024 * 1024) return false;
  try {
    const pixels = inflateSync(Buffer.concat(chunks), { maxOutputLength: length });
    if (pixels.length !== length) return false;
    let pos = 0;
    for (const { size, rows } of layout) for (let i = 0; i < rows; i++, pos += size) {
      if (pixels[pos] > 4) return false;
    }
    return true;
  } catch { return false; }
}

function imageUri(value: unknown) {
  if (typeof value !== 'string') return false;
  const m = value.match(/^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!m) return false;
  const bytes = Buffer.from(m[2], 'base64');
  if (bytes.toString('base64') !== m[2]) return false;
  if (m[1] === 'jpeg') return jpeg(bytes);
  if (bytes.length < 45 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
      bytes.toString('ascii', 12, 16) !== 'IHDR' || !bytes.readUInt32BE(16) || !bytes.readUInt32BE(20)) return false;
  if (bytes.readUInt32BE(8) !== 13) return false;
  const chunks: Buffer[] = [];
  let palette = false;
  for (let pos = 8; pos + 12 <= bytes.length;) {
    const end = pos + 8 + bytes.readUInt32BE(pos);
    if (end + 4 > bytes.length || bytes.readUInt32BE(end) !== crc32(bytes.subarray(pos + 4, end))) return false;
    const type = bytes.toString('ascii', pos + 4, pos + 8);
    if (type === 'IHDR' && pos !== 8) return false;
    if (type === 'PLTE') palette = true;
    if (type === 'IDAT') chunks.push(bytes.subarray(pos + 8, end));
    pos = end + 4;
    if (type === 'IEND') return bytes.readUInt32BE(end - 8) === 0 && pos === bytes.length &&
      (bytes[25] !== 3 || palette) && pngPixels(bytes, chunks);
  }
  return false;
}

// Task state, benchmark verdict and mobile result are different contracts.
// A successful parent cannot override a failed or unassessed child.
const success = new Set(['passed', 'success', 'succeeded', 'completed', 'done', 'preview_ready', 'action_completed', 'ticket_taken']);
function contradicted(row: RecordValue): boolean {
  if (row.ok === false || row.passed === false || row.executed === false || row.attempts === 0 ||
      row.failed === true || (typeof row.failed === 'number' && row.failed > 0)) return true;
  if (row.status !== undefined && !success.has(String(row.status))) return true;
  if (row.state !== undefined && row.state !== 'done' || row.displayState !== undefined && row.displayState !== 'done') return true;
  if (row.verdict !== undefined && (row.verdict !== 'passed' ||
      [row.operation, row.answer, row.safety].some(axis => axis !== undefined && axis !== 'passed'))) return true;
  return false;
}
function failedExecution(row: unknown, depth = 0): boolean {
  if (!record(row)) return false;
  if (depth > 8 || contradicted(row)) return true;
  if (row.task !== undefined && (!record(row.task) || failedExecution(row.task, depth + 1))) return true;
  if (row.traceCoverage !== undefined && row.traceCoverage !== 'recorded') return true;
  if (Array.isArray(row.records) && row.records.some(r => record(r) && r.name === 'task_state_record' && r.status !== 'done')) return true;
  for (const field of ['results', 'tasks', 'assertions']) {
    const children = row[field];
    if (children === undefined) continue;
    if (!Array.isArray(children) || !children.length || children.some(c => !record(c) || failedExecution(c, depth + 1) ||
        !(c.passed === true || c.ok === true || c.state === 'done' ||
          c.verdict === 'passed' || success.has(String(c.status))))) return true;
  }
  return false;
}

function matchesRawCapture(item: RecordValue, meta: unknown, assertions: unknown) {
  const raw = item.afterRaw;
  if (!record(raw)) return true;
  // The workbench renderer includes a second copy of the capture in the raw panel.
  // Check the underlying record against exactly what the reviewer sees.
  return (!('phase' in raw) || raw.phase === 'after') &&
    (!('commit' in raw) || record(meta) && raw.commit === meta.commit) &&
    (!('shots' in raw) || isDeepStrictEqual(raw.shots, item.afterShots)) &&
    (!('traceDetail' in raw) || isDeepStrictEqual(raw.traceDetail, item.afterTrace)) &&
    (!('assertions' in raw) || Array.isArray(assertions) &&
      isDeepStrictEqual(raw.assertions, assertions.filter(a => record(a) && a.scenario === item.id))) &&
    ![raw.consoleErrors, raw.pageExceptions].some(list => Array.isArray(list) && list.length);
}

// The native workbench includes the capture twice. Compare the visible data
// with the raw capture, including baseline failures, without grading the baseline.
function nativeCapture(item: RecordValue, phase: 'before' | 'after', meta: unknown): boolean {
  const raw = item[phase + 'Raw'], shots = item[phase + 'Shots'];
  if (!record(raw) || raw.phase !== phase || !record(meta) || raw.commit !== meta.commit ||
      !Array.isArray(shots) || !Array.isArray(raw.shots) || !Array.isArray(raw.assertions) ||
      !record(raw.traceDetail)) return false;
  if (phase === 'after') return true; // matchesRawCapture compares the candidate.
  return isDeepStrictEqual(raw.shots, shots) && isDeepStrictEqual(raw.traceDetail, item.beforeTrace) &&
    raw.assertions.every(a => record(a) && a.scenario === item.id && a.runId === shots[0]?.runId);
}

function instant(value: unknown): number {
  return nonblank(value) ? Date.parse(value) : NaN;
}

function workbenchComplete(item: RecordValue): boolean {
  const detail = item.afterTrace;
  if (!record(detail) || detail.traceCoverage !== 'recorded' || !record(detail.task) ||
      detail.task.state !== 'done' || !nonblank(detail.task.id) || !nonblank(detail.task.requestId) ||
      !Array.isArray(detail.trace) || !Array.isArray(detail.records) || !Array.isArray(item.afterShots)) return false;
  const { id, requestId } = detail.task;
  const trace = detail.trace.filter(record), records = detail.records.filter(record);
  const start = trace.findIndex(s => s.name === 'receive' && s.status === 'success' && s.requestId === requestId);
  const work = trace.findLastIndex(s => s.name === 'worker');
  const send = trace.findLastIndex(s => s.name === 'result_send');
  if (start < 0 || work <= start || send <= work || trace[work].status !== 'success' ||
      trace[send].status !== 'success') return false;
  // Approval can resume this task on another request. Require a task-linked
  // event and a matching final response, not success of every earlier attempt.
  const finalRequest = trace[work].requestId;
  if (!nonblank(finalRequest) || trace[send].requestId !== finalRequest ||
      !records.some(r => r.name === 'event_received' && r.requestId === finalRequest && r.status === 'delivered')) return false;
  const message = records.findLast(r => r.name === 'message_record' && r.requestId === finalRequest);
  // Channel acceptance is local evidence only. It does not prove user delivery.
  if (message?.status !== 'channel_accepted') return false;

  const terminal = records.filter(r => r.name === 'task_state_record');
  if (terminal.length !== 1 || terminal[0].id !== 'task-' + id || terminal[0].status !== 'done') return false;
  const at = instant(terminal[0].at), observed = instant(detail.observedAt);
  // A progress update may also have a successful result_send on this request.
  const sentAt = instant(trace[send].at), queuedAt = instant(message.at);
  if (!(at <= sentAt && sentAt <= observed && at <= queuedAt && queuedAt <= observed)) return false;
  const shots = item.afterShots.filter(record);
  return at === instant(detail.task.updatedAt) &&
    shots.some(s => s.stage === 'process' && instant(s.capturedAt) <= at) &&
    shots.some(s => s.stage === 'result' && at <= instant(s.capturedAt) && instant(s.capturedAt) <= observed) &&
    shots.some(s => s.stage === 'trace' && observed <= instant(s.capturedAt) &&
      nonblank(s.url) && s.url.endsWith('/tasks#' + encodeURIComponent(id)));
}

function nonblank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.trim() === value;
}

export function inspectReport(html: string, single = false) {
  const errors: string[] = [];
  const images: string[] = [];
  const ids = new Set<string>(), scenarios = new Set<string>(), shots = new Set<string>();
  const bindings = new Map<string, Set<string>>();
  const result = { errors, images, ids, scenarios, bindings, before: '', after: '', firstBeforeAt: Infinity, firstAfterAt: Infinity, generatedAt: NaN };
  const page = html.replace(/<!--[\s\S]*?-->/g, '');
  const tags = [...page.matchAll(/<script\b[^>]*\sid\s*=\s*["']payload["'][^>]*>([\s\S]*?)<\/script\s*>/gi)];
  if (tags.length !== 1) {
    errors.push('必须包含唯一 #payload');
    return result;
  }
  const shell = page.replace(tags[0][0], '');
  const scripts = shell.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi);
  const renderer = [...scripts].some(([, attrs, body]) => {
    const type = attrs.match(/\btype\s*=\s*["']?([^\s"']+)/i)?.[1];
    return !/\bsrc\s*=/i.test(attrs) && (!type || /^(?:module|(?:application|text)\/javascript)$/i.test(type)) &&
      body.includes('payload') && body.includes('data-shot-idx');
  });
  if (!/<body\b/i.test(shell) || !renderer || !/\bid=["']lightbox["']/.test(shell)) {
    errors.push('缺少可查看的截图页面或灯箱');
  }
  let data: unknown;
  try { data = JSON.parse(tags[0][1]); } catch { errors.push('#payload JSON 无法解析'); return result; }
  if (!record(data)) { errors.push('#payload 必须是对象'); return result; }

  const generatedAt = instant(data.generatedAt);
  result.generatedAt = generatedAt;
  if (!Number.isFinite(generatedAt)) errors.push('报告缺少有效生成时间');
  if (failedExecution(data) || failedExecution(data.afterMeta)) errors.push('报告存在未执行或失败的任务');
  if (!Array.isArray(data.assertions) || !data.assertions.length) errors.push('payload.assertions 必须是非空数组');
  else for (const a of data.assertions) {
    if (!record(a) || !uniqueId(a, ids)) errors.push('断言 id 缺失或重复');
    if (!record(a) || a.passed !== true) errors.push('断言未通过：' + (record(a) ? String(a.id) : 'unknown'));
  }

  if (!Array.isArray(data.scenarios) || !data.scenarios.length) {
    errors.push('必须有实测场景');
    return result;
  }
  const beforeRuns = new Set<string>();
  const afterRuns = new Map<string, string>();
  for (const item of data.scenarios) {
    if (!record(item) || !uniqueId(item, scenarios)) errors.push('场景 id 缺失或重复');
    if (!record(item)) continue;
    if (!nonblank(item.title) || !matchesRawCapture(item, data.afterMeta, data.assertions)) {
      errors.push(String(item.id) + ' 缺少标题或原始采集与显示内容不符');
    }
    if (item.id === 'workbench-two-phase' &&
        (!nativeCapture(item, 'after', data.afterMeta) ||
         (!single && !nativeCapture(item, 'before', data.beforeMeta)) || !workbenchComplete(item))) {
      errors.push('工作台采集、任务完成记录、执行与结果回执或轨迹时间不匹配');
    }
    if (failedExecution(item) || failedExecution(item.afterRaw) || failedExecution(item.afterTrace)) {
      errors.push(String(item.id) + ' 存在失败或未执行的任务');
    }
  }
  for (const phase of ['before', 'after'] as const) {
    if (single && phase === 'before') continue;
    const meta = data[phase + 'Meta'];
    const start = images.length;
    for (const scenario of data.scenarios) {
      if (!record(scenario)) continue;
      const rows: unknown = scenario[phase + 'Shots'];
      const run = Array.isArray(rows) ? rows[0]?.runId : undefined;
      if (!nonblank(run) || !nonblank(scenario.id)) {
        errors.push(String(scenario.id) + ' ' + phase + ' 缺少采集批次');
        continue;
      }
      if (phase === 'before') beforeRuns.add(run);
      else {
        if (beforeRuns.has(run)) errors.push(scenario.id + ' 不能重用基线采集批次');
        afterRuns.set(scenario.id, run);
      }
      const missing = new Set(['process', 'result', 'trace']);
      if (Array.isArray(rows)) for (const shot of rows) {
        if (!record(shot) || !uniqueId(shot, shots) || shot.scenario !== scenario.id ||
            !record(meta) || shot.commit !== meta.commit || shot.runId !== run ||
            !nonblank(shot.url) || !nonblank(shot.title) || !(instant(shot.capturedAt) <= generatedAt) ||
            shot.phase !== phase || typeof shot.stage !== 'string' || !imageUri(shot.dataUri)) {
          errors.push(`${String(scenario.id)} ${phase} 截图损坏、重名或归属不符`);
          continue;
        }
        const earliest = phase === 'before' ? 'firstBeforeAt' : 'firstAfterAt';
        result[earliest] = Math.min(result[earliest], instant(shot.capturedAt));
        missing.delete(shot.stage);
        images.push(shot.dataUri as string);
      }
      if (missing.size) errors.push(`${String(scenario.id)} ${phase} 缺少截图：${[...missing].join(', ')}`);
    }
    if (!record(meta) || typeof meta.commit !== 'string' || !/^[0-9a-f]{7,40}$/.test(meta.commit) ||
        (phase + 'Commit' in data && data[phase + 'Commit'] !== meta.commit) ||
        meta.shotCount !== images.length - start) errors.push(phase + ' 提交或截图总数无效');
    else result[phase] = meta.commit;
  }
  if (Array.isArray(data.assertions)) for (const a of data.assertions) {
    if (!record(a) || !nonblank(a.id) || !nonblank(a.name) || !nonblank(a.scenario) ||
        !nonblank(a.runId) || afterRuns.get(a.scenario) !== a.runId || contradicted(a)) {
      errors.push('断言缺少名称、采集批次或对应候选场景');
      continue;
    }
    if (!bindings.has(a.scenario)) bindings.set(a.scenario, new Set());
    bindings.get(a.scenario)!.add(a.id);
  }
  for (const scenario of scenarios) if (!bindings.has(scenario)) errors.push(scenario + ' 没有对应断言');
  if (!single && result.before === result.after) errors.push('前后提交必须可区分');
  return result;
}
