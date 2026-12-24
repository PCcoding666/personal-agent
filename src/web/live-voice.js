// One monitor per WebSocket. GPT Live sends continuous PCM (including silence).
// A commentary receipt confirms ingestion only. Audio frames alone are not speech.
const FALLBACK_MS = 5000;
const STALL_MS = 8000;

export class LiveVoiceMonitor {
  constructor(now = () => performance.now()) {
    this.now = now;
    this.opened = now();
    this.readyAt = null;
    this.firstAudio = null;
    this.lastAudio = null;
    this.audioMs = 0;
    this.audioWindow = [];
    this.receipts = [];
    this.responses = [];
    this.pauseUntil = 0;
    this.lastRateError = -Infinity;
    this.nextCapture = 0;
  }

  accepting(buffered, ageMs) {
    return this.now() >= this.pauseUntil && ageMs <= 350 && buffered < 3 * 6500;
  }

  capture(buffered, ageMs) {
    const now = this.now();
    // ScriptProcessor callbacks can arrive back-to-back after a main thread stall.
    // Allow normal callback jitter, but no accumulating credit for time asleep.
    if (!this.accepting(buffered, ageMs) || now + 100 < this.nextCapture) return false;
    this.nextCapture = Math.max(now, this.nextCapture) + 100;
    return true;
  }

  rateLimited() {
    const now = this.now();
    this.pauseUntil = now + 500;
    this.nextCapture = this.pauseUntil;
    const repeated = now - this.lastRateError < 5000;
    this.lastRateError = now;
    return repeated;
  }

  audio(ms) {
    const now = this.now();
    if (this.firstAudio == null) this.firstAudio = now;
    this.lastAudio = now;
    this.audioMs += ms;
  }

  // session.commentary.appended does not always echo a client ID. Track *all*
  // append calls, including delegation acknowledgements, in wire order.
  sent(results = []) {
    this.receipts.push({ at: this.now(), results });
  }

  receipt(event) {
    const entry = this.receipts.shift();
    if (!entry) return;
    const now = this.now();
    for (const row of entry.results) {
      row.ack = now;
      row.startMs = event.start_ms;
    }
    if (!entry.results.length) return;
    this.responses.push(entry);
    // The first subtitle can precede its receipt by a fraction of a second.
    const prev = entry.first;
    if (prev && now - prev.at <= 750 && Number.isFinite(event.start_ms)
        && prev.ms >= event.start_ms && prev.ms <= event.start_ms + 600) {
      this.finish(entry, prev.at);
    }
  }

  // An invalid_request_error (e.g. >500 tokens) rejects one append without
  // breaking the WebSocket. Consume its pending receipt so we do not falsely
  // time out and tear down a healthy connection.
  reject(reason = '语音通知被模型拒绝') {
    const entry = this.receipts.shift();
    if (!entry) return [];
    const affected = [];
    for (const row of entry.results) {
      row.ended = true;
      if (!row.warning) {
        row.warning = reason;
        affected.push(row);
      }
    }
    return affected;
  }

  subtitle(event) {
    const now = this.now();
    const entry = this.responses[0];
    if (entry && !(event.start_ms < entry.results[0].startMs)) {
      this.finish(entry, now);
    } else {
      const pending = this.receipts[0];
      if (pending?.results.length && Number.isFinite(event.start_ms)) {
        pending.first = { ms: event.start_ms, at: now };
      }
    }
  }

  finish(entry, at) {
    this.responses.splice(this.responses.indexOf(entry), 1);
    for (const row of entry.results) row.subtitle = at;
  }

  problem() {
    const now = this.now();
    if (this.readyAt == null) return now - this.opened >= 12000 ? '语音建连超时' : '';
    if (this.receipts.length && now - this.receipts[0].at >= 10000) return '语音回执超时';
    this.responses = this.responses.filter((entry) => now - entry.at < 10000);
    if (this.firstAudio == null) return now - this.readyAt >= 12000 ? '未收到语音流' : '';
    // A whole-call deficit counts every deliberately discarded frame forever.
    // Only compare media progress over a recent window. Keep a separate gap
    // detector so a previously buffered burst cannot hide an actual outage.
    const samples = this.audioWindow;
    if (!samples.length) samples.push({ at: this.firstAudio, ms: 0 });
    if (now - samples.at(-1).at >= 250) samples.push({ at: now, ms: this.audioMs });
    while (samples.length > 1 && now - samples[1].at >= 20000) samples.shift();
    const lag = now - samples[0].at - (this.audioMs - samples[0].ms);
    if (now - this.lastAudio >= STALL_MS || lag >= STALL_MS) return '语音流滞后超过 8 秒';
    return '';
  }
}

export function checkDelivery(row, now) {
  if (!row.enabled || row.subtitle != null || row.warning || now - row.received < FALLBACK_MS) return false;
  row.warning = row.ack == null ? '5 秒内未收到语音回执' : '5 秒内未收到回复字幕';
  return true;
}

export function latencyText(row, now) {
  if (row.gemini) return geminiDeliveryText(row, now);
  const format = (ms) => ms < 1000 ? Math.round(ms) + ' ms' : (ms / 1000).toFixed(1) + ' s';
  const parts = [];
  if (row.transfer != null) parts.push('结果回传 ' + format(row.transfer));
  if (!row.enabled) parts.push('语音未启用');
  else {
    if (row.ack != null) parts.push('回执 ' + format(row.ack - row.received));
    if (row.subtitle != null) parts.push('语音首字幕 ' + format(row.subtitle - row.received));
    else if (row.warning) parts.push(row.warning);
    else parts.push('等待语音 ' + format(now - row.received));
  }
  return parts.join(' · ');
}

// Gemini Duplex streams continuously. A proxy forward is neither an upstream
// receipt nor proof of speech. Track the two channels independently.
export function geminiDeliveryText(row, now) {
  const ms = end => Math.max(0, Math.round((end ?? now) - row.received)) + ' ms';
  const parts = [];
  if (row.transfer != null) parts.push('结果回传 ' + Math.round(row.transfer) + ' ms');
  if (row.sync === 'synced') parts.push('Gemini 回执 ' + ms(row.ack));
  else if (row.sync === 'forwarded') parts.push('已转发 · 无模型回执');
  else if (row.sync === 'failed') parts.push('状态未同步');
  else if (row.sync === 'pending') parts.push('等待代理 ' + ms());
  if (!row.enabled) parts.push('语音未启用');
  else if (row.warning) parts.push(row.warning);
  else if (row.spoken != null) parts.push('本机起播 ' + ms(row.spoken));
  else if (row.ended) parts.push('已停止播报');
  else parts.push('待本机播报');
  return parts.join(' · ');
}

// Never infer privacy or relevance solely from a position in the image list.
// Only known public lookups may send an automatically selected frame.
export function geminiEvidence(item, task) {
  if (!task || task.id !== item.taskId || task.localOnly || item.localOnly || task.kind !== 'mobile_task'
      || !Array.isArray(item.images) || /微信|聊天|私密|密码|验证码|支付|登录/.test(task.goal + item.title + item.detail)
      || !/^(美团|大众点评|淘宝|高德地图|高德|京东|携程)[：:]/.test(task.goal)) return;
  const finished = item.taskState === 'done';
  let best, score = -1;
  for (const image of item.images) {
    if (!image || image.localOnly || !/^\/api\/live\/evidence\/[\dTZ.\-]+[a-f0-9]{8}\/(?:\d{3}-[a-z-]+|final|evidence)\.png$/.test(image.url)) continue;
    const label = image.label || '';
    if (/私密|验证码|密码|支付|登录|微信|聊天/.test(label)) continue;
    // Prefer the terminal result on completion. At a wait, prefer a
    // content-bearing intermediate frame over a trip back to the list.
    const weight = image.file === 'final.png' && finished ? 5
      : image.file === 'evidence.png' ? 4
      : /评价|菜单|详情|路线|证据/.test(label) ? 3
      : /before-(button|read-text)/.test(image.file) ? 2 : 1;
    if (weight >= score) { best = image; score = weight; }
  }
  return best;
}

export function clipOpenAiCommentary(raw, maxTokens = 440) {
  const text = String(raw || '').replace(/\r\n/g, '\n').trim();
  if (!text) return '';
  const cost = (ch) => (ch.codePointAt(0) <= 0x7f ? 0.5 : 2);
  let total = 0;
  for (const ch of text) total += cost(ch);
  if (total <= maxTokens) return text;
  const suffix = '……完整结果请看任务卡。';
  let suffixCost = 0;
  for (const ch of suffix) suffixCost += cost(ch);
  const budget = Math.max(0, maxTokens - suffixCost);
  let used = 0;
  let out = '';
  for (const ch of text) {
    const c = cost(ch);
    if (used + c > budget) break;
    out += ch;
    used += c;
  }
  return out.trimEnd() + suffix;
}

export function condenseForVoice(raw, maxChars = 260) {
  let text = String(raw || '').replace(/\r\n/g, '\n').trim();
  if (!text) return '';
  const hasFormattingNoise = /(?:^|\n)\s*(?:#{1,6}\s|[-*•]\s|\d+\.\s|\|)|`|\*\*|https?:\/\/\S{24,}/m.test(text);
  if (!hasFormattingNoise && text.length <= maxChars) return text;
  // 去掉不适合口播的 Markdown 语法与超长裸链接，保留关键数字、时间、价格与店名
  text = text
    .replace(/\[([^\]]{1,60})\]\(https?:\/\/[^)]+\)/g, '$1')
    .replace(/https?:\/\/[^\s<>()\[\]，。；、！？“”【】]+/gi, '（链接见任务卡）')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(?:^|\n)\s*#{1,6}\s*/g, '\n')
    .replace(/(?:^|\n)\s*[-*•>]\s+/g, '；')
    .replace(/\n+/g, '；')
    .replace(/[；;]{2,}/g, '；')
    .replace(/^[；;\s]+|[；;\s]+$/g, '')
    .trim();
  if (text.length <= maxChars) return text;
  const slice = text.slice(0, maxChars);
  const lastStop = Math.max(slice.lastIndexOf('。'), slice.lastIndexOf('；'), slice.lastIndexOf('！'), slice.lastIndexOf('？'));
  const head = lastStop >= Math.floor(maxChars * 0.55) ? slice.slice(0, lastStop + 1) : slice.trimEnd();
  return head.replace(/[；;]+$/, '') + '。完整细节请看任务卡。';
}

export function formatOpenAiAnnouncement(item, task) {
  const prefix = task && !task.localOnly ? '「' + task.goal + '」' : item.taskId ? '「' + item.taskId + '」' : '';
  const state = item.taskState;
  let stateTag = '';
  if (state === 'waiting_approval') stateTag = '[状态：待高风险审批，尚未执行，不可口头放行] ';
  else if (state === 'waiting_user' || (item.kind === 'task_wait' && state !== 'done')) stateTag = '[状态：已暂停等待用户处理，尚未完成] ';
  else if (state === 'failed') stateTag = '[状态：执行失败，未完成，严禁声称已完成] ';
  else if (item.kind === 'task_progress' || state === 'running') stateTag = '[状态：后台执行中，尚未完成，仅汇报阶段进展] ';
  else if (state === 'queued') stateTag = '[状态：排队中，尚未开始] ';
  else if (state === 'cancelled' || item.kind === 'task_cancelled') stateTag = '[状态：已取消，未完成] ';
  const detail = condenseForVoice(item.detail, state === 'done' || !state ? 260 : 200);
  return clipOpenAiCommentary(`${stateTag}${prefix}${item.title}：${detail}`);
}

export function geminiNoticeText(item) {
  const state = item.taskState;
  const detail = condenseForVoice(item.detail, 220);
  if (item.kind === 'task_cancelled') return state === 'cancelled' ? '任务已取消。' : '已请求取消，结果请看任务卡。';
  if (item.title === '旁路进度查询') return detail.slice(0, 240);
  if (state === 'queued') return '任务已排队，尚未开始。';
  if (item.kind === 'task_progress' || state === 'running') {
    return /阶段结果|已执行|已用/.test(detail)
      ? '后台仍在执行，尚未完成。' + detail.slice(0, 150)
      : '任务正在执行中，尚未完成。';
  }
  if (state === 'waiting_approval') return '任务已暂停，需要你在页面核对后手动确认审批，不能口头放行。';
  if (item.kind === 'task_wait' || state === 'waiting_user') return '任务已暂停，尚未完成。' + (detail || '请查看任务卡。').slice(0, 200);
  if (state === 'failed') return '任务执行失败，没有完成。' + detail.slice(0, 140);
  return detail.length > 260 ? detail.slice(0, 240) + '。完整结果请看任务卡。' : detail;
}
