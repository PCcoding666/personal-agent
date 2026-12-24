import { LiveVoiceMonitor, checkDelivery, latencyText, geminiEvidence, geminiNoticeText, clipOpenAiCommentary, formatOpenAiAnnouncement } from './live-voice.js';

const $ = (id) => document.getElementById(id);
const rawSearch = typeof location !== 'undefined' && typeof location.search === 'string' ? location.search : '';
const isEmbedMode = /(?:^\?|&)embed=1(?:&|$)/.test(rawSearch);
const autoStartCall = /(?:^\?|&)autostart=1(?:&|$)/.test(rawSearch);
const embedThemeMatch = rawSearch.match(/(?:^\?|&)theme=(dark|light)(?:&|$)/);
if (isEmbedMode && document.body?.classList?.add) {
  document.body.classList.add('embed-mode');
  if (embedThemeMatch && document.body.dataset) document.body.dataset.theme = embedThemeMatch[1];
}

function notifyParentLab(type, extra = {}) {
  if (!isEmbedMode || typeof window === 'undefined' || !window.parent || window.parent === window) return;
  try {
    window.parent.postMessage({ type, sessionId: state.activeSessionId, ...extra }, location.origin);
  } catch { /* ignore */ }
}

const state = {
  config: null,
  pc: null,
  proxyWs: null,
  voice: null,
  voiceTimer: 0,
  reconnectTimer: 0,
  retries: 0,
  voiceUnavailable: false,
  reconnectOptions: null,
  awaitingFreshInput: false,
  deliveries: new Map(),
  pcmCaptureCtx: null,
  pcmCaptureNode: null,
  pcmPlayCtx: null,
  pcmNextPlayAt: 0,
  pcmPlayingSources: new Set(),
  screenFrameTimer: 0,
  channels: new Set(),
  eventChannel: null,
  senders: new Map(),
  localAudioStream: null,
  localScreenStream: null,
  remoteAudioStream: null,
  audioCtx: null,
  analyser: null,
  meterRaf: 0,
  statsTimer: 0,
  sse: null,
  active: false,
  activeProvider: 'bailian-webrtc',
  sessionCreated: false,
  updateSent: false,
  modelReady: false,
  mediaStarted: false,
  muted: false,
  pttMode: false,
  pttHolding: false,
  draft: null,
  responseInFlight: false,
  activeResponseId: null,
  interruptedResponseIds: new Set(),
  inFlightToolResponses: new Set(),
  pendingToolOutputs: [],
  userSpeaking: false,
  pendingAnnounce: false,
  handledCalls: new Set(),
  pendingAnnouncements: [],
  tasks: [],
  speechStoppedAt: 0,
  ttfaMeasuredForTurn: false,
  bargeCount: 0,
  toolDurations: [],
  assistantMsgEl: null,
  assistantText: '',
  logs: [],
  audioChunkCount: 0,
  sessions: [],
  activeSessionId: null,
  bootId: null,
  lastTurnId: null,
  lastDispatchedMsgAt: 0,
  pendingSidecarParts: [],
  pendingSidecarTimer: 0,
  pendingSidecarMsgEl: null,
  pendingSidecarTurnId: null,
  messages: [],
  globalBusy: null,
  geminiTranscripts: new Map(),
  geminiTaskTurn: false,
  geminiNoticeVersion: 0,
  geminiQueryTimer: 0,
  geminiSpeech: null,
  geminiSpeechQueue: new Map(),
  geminiFrame: null,
  privateDialog: null,
  openaiUserMsgEl: null,
  openaiUserText: '',
  openaiUserTimer: 0,
  openaiAssistantMsgEl: null,
  openaiAssistantText: '',
  openaiAssistantTimer: 0,
  filter: 'all',
  showDeltas: false,
  lastSessionUpdate: null,
  usageTotals: { turns: 0, inputAudio: 0, inputText: 0, outputAudio: 0, outputText: 0, total: 0 },
  abortCtl: null,
};

function nowLabel() {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function newTurnId() {
  return `trn_${crypto.randomUUID().slice(0, 8)}`;
}

function currentSessionShortCode() {
  const cur = (state.sessions || []).find((s) => s.id === state.activeSessionId);
  if (cur?.shortCode) return cur.shortCode;
  return state.activeSessionId ? `sess_${state.activeSessionId.slice(0, 8)}` : 'sess_none';
}

async function copyTextWithFeedback(text, btn, feedback = '已复制') {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch { /* ignore */ }
    ta.remove();
  }
  if (!btn) return;
  const orig = btn.dataset.origLabel || btn.textContent;
  btn.dataset.origLabel = orig;
  btn.classList.add('copied');
  btn.textContent = feedback;
  if (btn._copyTimer) clearTimeout(btn._copyTimer);
  btn._copyTimer = setTimeout(() => {
    btn.classList.remove('copied');
    btn.textContent = btn.dataset.origLabel || orig;
  }, 1300);
}

function attachTurnBadge(msgEl, turnId, statusText = '', tone = '') {
  if (!msgEl || !turnId) return;
  const meta = msgEl.querySelector('.meta');
  if (!meta) return;
  let btn = meta.querySelector('.msg-trace');
  if (!btn) {
    btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'msg-trace';
    meta.appendChild(btn);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const idToCopy = btn.dataset.turnId || turnId;
      void copyTextWithFeedback(idToCopy, btn, `已复制 ${idToCopy}`);
    });
  }
  btn.dataset.turnId = turnId;
  const label = statusText ? `${turnId} · ${statusText}` : turnId;
  btn.dataset.origLabel = label;
  if (!btn.classList.contains('copied')) btn.textContent = label;
  btn.className = `msg-trace${tone ? ` ${tone}` : ''}${btn.classList.contains('copied') ? ' copied' : ''}`;
  btn.title = `点击复制轮次追踪码 ${turnId}，直接发给助手即可一键反查本轮全链路`;
}

function sendClientTrace({ turnId, kind, status = 'ok', summary, durationMs, taskId, requestId, payload }) {
  const sid = state.activeSessionId;
  const tid = turnId || newTurnId();
  state.lastTurnId = tid;
  if (!sid) return tid;
  fetch(`/api/live/sessions/${encodeURIComponent(sid)}/trace`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      turnId: tid,
      kind,
      provider: state.activeProvider,
      status,
      summary,
      ...(typeof durationMs === 'number' ? { durationMs } : {}),
      ...(taskId ? { taskId } : {}),
      ...(requestId ? { requestId } : {}),
      ...(payload !== undefined ? { payload } : {}),
    }),
  }).catch(() => {});
  return tid;
}

function setBadge(text, cls) {
  const el = $('conn-badge');
  el.textContent = text;
  el.className = `badge ${cls}`;
  syncEmbedVoiceUI();
}

function setSpeaking(text, cls = '') {
  const el = $('speaking-indicator');
  el.textContent = text;
  el.className = `pill ${cls}`.trim();
  syncEmbedVoiceUI();
}

function syncEmbedVoiceUI() {
  if (!isEmbedMode) return;
  const hero = $('embed-hero');
  const dock = $('embed-dock');
  if (hero) hero.hidden = false;
  if (dock) dock.hidden = false;
  const orb = $('live-orb');
  const titleEl = $('embed-status-title');
  const subEl = $('embed-status-sub');
  const muteBtn = $('embed-mute');
  const primaryBtn = $('embed-primary');
  const popout = $('embed-popout');
  if (popout && state.activeSessionId) {
    popout.href = `/lab/live?session=${encodeURIComponent(state.activeSessionId)}`;
  }
  const badgeCls = $('conn-badge')?.className || '';
  const badgeText = $('conn-badge')?.textContent || '';
  const speakText = $('speaking-indicator')?.textContent || '';
  let orbState = 'idle';
  let title = '全双工实时语音就绪';
  let sub = '点击下方「开始全双工通话」，允许麦克风后直接说话';
  if (badgeCls.includes('error')) {
    const lastErrText = $('transcript')?.lastElementChild?.textContent || '';
    const isMicDenied = /permission denied|notallowederror|麦克风权限|getusermedia/i.test(lastErrText);
    orbState = 'error';
    title = isMicDenied ? '需要麦克风访问权限' : (badgeText || '连接未成功');
    sub = isMicDenied
      ? '请在浏览器地址栏允许麦克风权限后，点击下方「开始全双工通话」'
      : '请检查实时语音凭证或网络后点击下方重新连接';
  } else if (badgeCls.includes('connecting')) {
    orbState = 'connecting';
    title = badgeText || '正在连接全双工语音…';
    sub = '正在建立低延迟双向音频通道';
  } else if (state.active) {
    if (state.muted) {
      orbState = 'muted';
      title = '麦克风已静音';
      sub = '点击下方「取消静音」继续对话';
    } else if (state.userSpeaking || speakText.includes('用户') || speakText.includes('聆听你')) {
      orbState = 'user-speaking';
      title = '正在听你说…';
      sub = '说完停顿即自动响应或派发后台任务';
    } else if (state.responseInFlight || speakText.includes('回答') || speakText.includes('播报')) {
      orbState = 'ai-speaking';
      title = 'PA 正在回答';
      sub = '随时直接开口或点击下方按钮即可打断';
    } else {
      orbState = 'listening';
      title = '正在聆听';
      sub = '直接开口说话，支持随时打断 · 手机与网页任务同步写入当前对话';
    }
  }
  if (orb) {
    orb.dataset.state = orbState;
    if (!state.active || state.muted) orb.style.setProperty('--orb-scale', '1');
  }
  if (titleEl) titleEl.textContent = title;
  if (subEl) subEl.textContent = sub;
  if (muteBtn) {
    muteBtn.disabled = !state.active || !state.localAudioStream;
    muteBtn.setAttribute('aria-pressed', String(Boolean(state.muted)));
    muteBtn.textContent = state.muted ? '取消静音' : '静音';
  }
  if (primaryBtn) {
    primaryBtn.textContent = state.active ? '打断播报' : '开始全双工通话';
    primaryBtn.disabled = badgeCls.includes('connecting') && !state.active;
  }
}

function applyDebugMode(enabled) {
  document.body.classList.toggle('debug-on', enabled);
  $('debug-toggle').checked = enabled;
  try { localStorage.setItem('pa_live_debug', enabled ? '1' : '0'); } catch { /* ignore */ }
  if (enabled) void refreshDebugSnapshot();
}

function appendLogDom(entry) {
  if (!matchesFilter(entry)) return;
  const box = $('event-log');
  const details = document.createElement('details');
  details.className = `log-row ${entry.category}`;
  const summary = document.createElement('summary');
  summary.innerHTML = `<span class="t">[${escapeHtml(entry.time)}]</span><span class="cat">${escapeHtml(entry.category.toUpperCase())}</span>${escapeHtml(entry.summary)}`;
  details.appendChild(summary);
  if (entry.payload !== undefined && entry.payload !== null) {
    const pre = document.createElement('pre');
    pre.className = 'log-raw';
    pre.textContent = typeof entry.payload === 'string' ? entry.payload : JSON.stringify(entry.payload, null, 2);
    details.appendChild(pre);
  }
  box.appendChild(details);
  box.scrollTop = box.scrollHeight;
}

function matchesFilter(entry) {
  if (entry.isDelta && !state.showDeltas) return false;
  if (state.filter === 'all') return true;
  return entry.category === state.filter;
}

function rerenderLogs() {
  const box = $('event-log');
  box.innerHTML = '';
  for (const entry of state.logs) appendLogDom(entry);
}

function logEvent(category, summary, payload = null, opts = {}) {
  // 音频流 chunk 帧频率 ~25/s，若全量写入会 60 秒挤爆 1500 条日志缓冲，改为每 100 帧采样一条摘要
  if (opts.isAudioChunk) {
    state.audioChunkCount += 1;
    if (state.audioChunkCount % 100 !== 1) return;
    summary = `${summary}（累计第 ${state.audioChunkCount} 帧，已节流防挤占导出日志）`;
  }
  const entry = {
    at: new Date().toISOString(),
    time: nowLabel(),
    category,
    summary,
    isDelta: Boolean(opts.isDelta),
    ...(payload !== null && payload !== undefined ? { payload } : {}),
  };
  state.logs.push(entry);
  if (state.logs.length > 1500) {
    // 优先淘汰 delta 帧，尽量保留完整非 delta 关键事件供导出排查
    const deltaIdx = state.logs.findIndex((e) => e.isDelta);
    state.logs.splice(deltaIdx >= 0 ? deltaIdx : 0, 1);
  }
  appendLogDom(entry);
}

function appendMessage(role, label, text, timeStr = null) {
  const box = $('transcript');
  const empty = box.querySelector('.empty');
  if (empty) empty.remove();
  const el = document.createElement('div');
  el.className = `msg ${role}`;
  el.innerHTML = `<span class="meta">${escapeHtml(label)} · ${escapeHtml(timeStr || nowLabel())}</span><span class="body">${escapeHtml(text)}</span>`;
  box.appendChild(el);
  box.scrollTop = box.scrollHeight;
  return el;
}

function persistSessionMessage(role, label, text, opts = {}) {
  const clean = String(text || '').trim();
  if (!clean || !state.activeSessionId) return;
  const entry = {
    id: `local_${crypto.randomUUID().slice(0, 8)}`,
    sessionId: state.activeSessionId,
    at: new Date().toISOString(),
    role,
    label,
    text: clean,
    ...(opts.provider ? { provider: opts.provider } : {}),
    ...(Array.isArray(opts.images) && opts.images.length ? { images: opts.images } : {}),
  };
  state.messages.push(entry);
  if (state.messages.length > 150) state.messages.shift();
  const sid = state.activeSessionId;
  fetch(`/api/live/sessions/${encodeURIComponent(sid)}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      role,
      label,
      text: clean,
      provider: opts.provider || state.activeProvider,
      ...(Array.isArray(opts.images) && opts.images.length ? { images: opts.images } : {}),
    }),
  })
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => {
      if (d?.sessions) {
        state.sessions = d.sessions;
        renderSessionSelector();
      }
      notifyParentLab('pa-live-sync');
    })
    .catch(() => {});
}

function renderSessionSelector() {
  const sel = $('session-select');
  if (!sel) return;
  sel.innerHTML = (state.sessions || []).map((s) => {
    const badges = [];
    if (s.activeTaskCount > 0) badges.push(`运行中 ${s.activeTaskCount}`);
    if (s.messageCount > 0) badges.push(`${s.messageCount} 条`);
    const suffix = badges.length ? `（${badges.join(' · ')}）` : '';
    return `<option value="${escapeHtml(s.id)}">${escapeHtml(s.title)}${escapeHtml(suffix)}</option>`;
  }).join('');
  if (state.activeSessionId) sel.value = state.activeSessionId;
  const pill = $('btn-copy-session-trace');
  if (pill) {
    const code = currentSessionShortCode();
    pill.dataset.origLabel = code;
    if (!pill.classList.contains('copied')) pill.textContent = code;
    pill.title = `点击复制事件追踪码 ${code}，直接发给助手即可反查整场事件（含未触发任务的轮次）`;
  }
}

function renderGlobalBusyBanner(busy) {
  state.globalBusy = busy || null;
  const el = $('global-busy-banner');
  if (!el) return;
  const others = busy?.activeOtherTasks || [];
  if (!others.length) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.hidden = false;
  el.textContent = `提示：其他事件正在占用后台/手机通道（${others.map((t) => `${t.title}[${t.state}]`).join('；')}），本事件新手机任务将自动排队。`;
}

function renderSessionTranscript(messages) {
  const box = $('transcript');
  box.innerHTML = '';
  state.assistantMsgEl = null;
  state.assistantText = '';
  state.geminiTranscripts.clear();
  if (!Array.isArray(messages) || !messages.length) {
    box.innerHTML = '<div class="empty">点击左侧「开始全双工通话」，允许麦克风权限后直接说话；同一事件内切换百炼 / Gemini / GPT-Live 会自动继承对话与任务结果。</div>';
    return;
  }
  for (const m of messages) {
    const tLabel = m.at ? new Date(m.at).toLocaleTimeString('zh-CN', { hour12: false }) : nowLabel();
    const el = appendMessage(m.role || 'system', m.label || m.role || '消息', m.text || '', tLabel);
    if (m.nearbyCard) attachNearbyCard(el, m.nearbyCard);
    if (!m.localOnly && Array.isArray(m.images) && m.images.length) attachEvidenceGallery(el, m.images);
  }
}

async function refreshSessionsListOnly() {
  try {
    const q = state.activeSessionId ? `?sessionId=${encodeURIComponent(state.activeSessionId)}` : '';
    const res = await fetch(`/api/live/sessions${q}`);
    if (!res.ok) return;
    const data = await res.json();
    state.sessions = data.sessions || [];
    renderSessionSelector();
  } catch { /* ignore */ }
}

async function switchSession(sessionId, opts = {}) {
  if (!sessionId) return;
  state.privateDialog?.close();
  if (state.active && !opts.keepCall) {
    stopCall(false);
    logEvent('pa', `切换至事件会话 ${sessionId}，已自动挂断上一会话语音连接避免上下文串台`);
  }
  const res = await fetch(`/api/live/sessions/${encodeURIComponent(sessionId)}`);
  if (!res.ok) return;
  const data = await res.json();
  state.deliveries.clear();
  state.voiceUnavailable = false;
  showVoiceNotice('');
  state.activeSessionId = data.session.id;
  state.lastTurnId = Array.isArray(data.traces) && data.traces.length ? data.traces[data.traces.length - 1].turnId : null;
  state.lastDispatchedMsgAt = 0;
  clearPendingSidecar();
  state.messages = data.messages || [];
  state.tasks = data.tasks || [];
  state.pendingAnnouncements = [];
  state.pendingAnnounce = false;
  try {
    const u = new URL(location.href);
    u.searchParams.set('session', state.activeSessionId);
    history.replaceState(null, '', u.toString());
  } catch { /* ignore */ }
  renderSessionSelector();
  renderSessionTranscript(state.messages);
  updateTasksUI();
  renderDraftCard(data.draft);
  renderGlobalBusyBanner(data.globalBusy);
  connectSse();
  void refreshDebugSnapshot();
}

async function createNewSession() {
  const res = await fetch('/api/live/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  if (!res.ok) return;
  const data = await res.json();
  state.sessions = data.sessions || [];
  if (data.session?.id) {
    await switchSession(data.session.id);
    logEvent('pa', `已新建独立事件会话：${data.session.title} (${data.session.id})`);
  }
}

async function renameCurrentSession() {
  if (!state.activeSessionId) return;
  const cur = (state.sessions || []).find((s) => s.id === state.activeSessionId);
  const next = window.prompt('请输入新的事件会话标题：', cur?.title || '新语音事件');
  if (!next || !next.trim()) return;
  const res = await fetch(`/api/live/sessions/${encodeURIComponent(state.activeSessionId)}/rename`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: next.trim() }),
  });
  if (!res.ok) return;
  const data = await res.json();
  state.sessions = data.sessions || [];
  renderSessionSelector();
}

async function deleteCurrentSession() {
  if (!state.activeSessionId) return;
  const cur = (state.sessions || []).find((s) => s.id === state.activeSessionId);
  if (!window.confirm(`确定删除事件会话「${cur?.title || state.activeSessionId}」及其本地对话记录吗？`)) return;
  if (state.active) stopCall(false);
  const res = await fetch(`/api/live/sessions/${encodeURIComponent(state.activeSessionId)}`, { method: 'DELETE' });
  if (!res.ok) return;
  const data = await res.json();
  state.sessions = data.sessions || [];
  if (data.activeSessionId) await switchSession(data.activeSessionId);
}

async function sendEvidenceImageToGemini(imageUrl, eventId) {
  const ws = state.proxyWs;
  const sid = state.activeSessionId;
  if (!imageUrl || state.localScreenStream || state.activeProvider !== 'gemini-live' || state.proxyWs?.readyState !== WebSocket.OPEN) return;
  try {
    const res = await fetch(imageUrl);
    if (!res.ok) return;
    const blob = await res.blob();
    const bmp = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 768 / bmp.width);
    canvas.width = Math.max(1, Math.round(bmp.width * scale));
    canvas.height = Math.max(1, Math.round(bmp.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close?.();
    const b64 = canvas.toDataURL('image/jpeg', 0.72).split(',')[1];
    if (b64 && state.active && state.activeProvider === 'gemini-live' && state.geminiFrame === eventId
        && ws === state.proxyWs && sid === state.activeSessionId && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ event_type: 'input.video.append', data: b64 }));
      logEvent('model', `→ [Gemini WS] 已发送任务关键截图 (${imageUrl})`);
    }
  } catch { /* 静默降级，不阻塞语音 */ }
}

function attachEvidenceGallery(container, images) {
  if (!Array.isArray(images) || !images.length) return;
  const wrap = document.createElement('div');
  wrap.className = 'live-gallery';
  for (const item of images) {
    if (!item || typeof item.url !== 'string') continue;
    const a = document.createElement('a');
    a.className = 'live-gallery-item';
    a.href = item.url;
    a.target = '_blank';
    a.rel = 'noopener';
    const img = document.createElement('img');
    img.className = 'live-gallery-img';
    img.src = item.url;
    img.alt = item.label || '页面截图';
    img.loading = 'lazy';
    const cap = document.createElement('span');
    cap.className = 'live-gallery-cap';
    cap.textContent = item.label || '页面截图';
    a.append(img, cap);
    wrap.appendChild(a);
  }
  if (wrap.childElementCount) {
    container.appendChild(wrap);
    $('transcript').scrollTop = $('transcript').scrollHeight;
  }
}

function attachNearbyCard(container, card) {
  if (!card || !Array.isArray(card.candidates) || !card.candidates.length) return;
  const wrap = document.createElement('div');
  wrap.className = 'live-nearby';
  wrap.innerHTML = `<div class="live-nearby-title">美团候选 · ${escapeHtml(card.query || '附近门店')}</div>` +
    card.candidates.slice(0, 6).map((c, idx) => `
      <div class="live-nearby-row">
        <strong>${idx + 1}. ${escapeHtml(c.name || '')}</strong>
        <span>${escapeHtml([c.rating, c.price, c.distance].filter(Boolean).join(' · '))}</span>
      </div>
    `).join('');
  container.appendChild(wrap);
  $('transcript').scrollTop = $('transcript').scrollHeight;
}

let checkingMobileLink = false;
async function refreshMobileLink() {
  const runtime = state.config?.runtime;
  if (!runtime?.mobile?.autoTransport || checkingMobileLink || document.hidden) return;
  checkingMobileLink = true;
  try {
    const res = await fetch('/api/live/mobile-link', { cache: 'no-store' });
    if (!res.ok) throw new Error('link status');
    runtime.mobile.transport = (await res.json()).transport;
  } catch { runtime.mobile.transport = 'unknown'; }
  finally { checkingMobileLink = false; }
  if (runtime === state.config?.runtime) updateRuntimePills(runtime);
}

function updateRuntimePills(runtime) {
  const box = $('runtime-summary');
  if (!runtime) { box.innerHTML = ''; return; }
  const mobile = runtime.mobile;
  const display = mobile?.virtualDisplay ? '虚拟屏' : '主屏';
  const link = { usb: 'USB', network_adb: '网络 ADB', portal: 'Portal · 主屏', offline: '手机离线或 Portal 不可用',
    mismatch: '手机序列号不匹配', unknown: '连接状态未知' }[mobile?.transport];
  const mode = !mobile?.autoTransport ? display
    : ['usb', 'network_adb'].includes(mobile.transport) ? `${link} · ${display}` : (link || '自动选路中…');
  const mobLabel = mobile?.enabled ? `${mode}${mobile.model ? ` · ${mobile.model}` : ''}` : '未启用';
  const pills = [
    { text: `Router: ${runtime.router?.model || '?'}`, on: true },
    { text: `Mobile: ${mobLabel}`, on: Boolean(mobile?.enabled && !['offline', 'mismatch', 'unknown'].includes(mobile.transport)) },
    { text: `云电脑: ${runtime.computer?.enabled ? '已启用' : '未启用'}`, on: Boolean(runtime.computer?.enabled) },
    { text: `Runners: ${(runtime.runners || []).length}`, on: (runtime.runners || []).length > 0 },
  ];
  box.innerHTML = pills.map((p) => `<span class="rpill ${p.on ? 'on' : 'off'}">${escapeHtml(p.text)}</span>`).join('');
}

function showVoiceNotice(text, detail = '') {
  const el = $('voice-notice');
  el.hidden = !text;
  el.textContent = text;
  if (text) {
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'mini-btn';
    close.textContent = '收起';
    close.addEventListener('click', () => showVoiceNotice(''));
    el.prepend(close);
  }
  if (detail) {
    const result = document.createElement('div');
    result.textContent = detail;
    el.appendChild(result);
  }
}

// A Duplex tools update has no effect on voice playback. Speak the PA event
// on this device and keep model audio off the task turn, even on sync failure.
function claimGeminiTaskTurn() {
  state.geminiTaskTurn = true;
  clearPcmPlaybackQueue();
  for (const slot of state.geminiTranscripts.values()) {
    if (slot.source !== 'model') continue;
    slot.suppressed = true;
    slot.el?.remove?.();
  }
}

// Both caption protocols must leave follow-ups under PA control. Do not
// mistake phrases like “继续聊音乐” or “怎么恢复体力” for task commands.
function finishGeminiUserTurn(text, noticeAtStart = state.geminiNoticeVersion) {
  clearTimeout(state.geminiQueryTimer);
  state.userSpeaking = false;
  const query = text.replace(/[\s，。！、？,.!?]/gu, '');
  if (query && (state.geminiTaskTurn || state.tasks.length)) {
    const status = /进度|到哪一步|跑到哪|怎么样了|什么(?:状态|情况)|(?:现在|当前|任务|执行)(?:的|是)?状态|(?:卡住|卡在|失败|超时|没反应)|(?:遇到|碰到|出了|出现).{0,8}(?:问题|异常|错误)|出了什么|还在(?:跑|查|排队|执行)|(?:跑|查|执行|处理|读)(?:完|到了|好了)|(?:好了|完成了|结束了)(?:吗|没|没有)|还没好|^(?:状态|进展|结果)(?:呢|如何)?$/u.test(query);
    const control = /(?:继续|恢复|重试|再试|重新|取消|停止)(?:一下|执行|跑|查询|查|原任务|任务|之前的|刚才的|那个|这[个张]|吧|$)|(?:验证|解锁|处理|弄|搞定)好了$|^(?:好了|已完成|验证完了|别查了|不查了|仅看已有结果)$/u.test(query);
    const received = noticeAtStart !== state.geminiNoticeVersion;
    state.geminiTaskTurn = received || status || control;
    if (state.geminiTaskTurn && !received) {
      claimGeminiTaskTurn();
      state.geminiQueryTimer = setTimeout(() => {
        const detail = '没有收到新的任务回执，请查看任务卡上的最新状态。';
        showVoiceNotice(detail);
        geminiNotification({id:newTurnId(), kind:'pa_message', announce:true, detail});
      }, 5000);
    }
  }
  speakNextPA();
  if (state.geminiSpeech) claimGeminiTaskTurn();
}

function finishGeminiSync(id, sync) {
  const row = state.deliveries.get(id);
  if (!row?.gemini || row.socket !== state.proxyWs || row.sync !== 'pending') return;
  row.socket = null;
  row.sync = sync;
  if (sync === 'synced') row.ack = performance.now();
  const summary = sync === 'synced' ? 'Gemini 任务状态更新收到回执'
    : sync === 'forwarded' ? '任务状态已转发，暂无模型回执' : '任务状态未同步至 Gemini，请以 PA 任务卡为准';
  if (sync === 'failed') showVoiceNotice(summary, row.item.detail);
  sendClientTrace({ kind: 'voice_delivery', status: sync, taskId: row.item.taskId, summary,
    durationMs: Math.round(performance.now() - row.received) });
}

function cancelGeminiSpeech() {
  const row = state.geminiSpeech;
  if (!row) return;
  state.geminiSpeech = null;
  row.ended = true;
  clearTimeout(row.speechTimer);
  window.speechSynthesis?.cancel();
}

function speakNextPA() {
  if (!state.active || state.activeProvider !== 'gemini-live' || state.userSpeaking || state.geminiSpeech) return;
  for (const [key, row] of state.geminiSpeechQueue) {
    state.geminiSpeechQueue.delete(key);
    if (row.ended || !$('auto-announce-toggle').checked) { row.ended = true; continue; }
    const synth = window.speechSynthesis;
    const text = geminiNoticeText(row.item);
    if (!text) { row.ended = true; continue; }
    const fail = () => {
      if (state.geminiSpeech !== row) return;
      cancelGeminiSpeech();
      row.warning = '本机播报不可用';
      warnDelivery(row, 'local_unavailable');
      speakNextPA();
    };
    state.geminiSpeech = row;
    try {
      const voice = synth?.getVoices().find(v => v.localService && /^(zh[-_]CN|zh[-_]Hans|cmn)/i.test(v.lang));
      if (!voice || !window.SpeechSynthesisUtterance) { fail(); return; }
      const utterance = new window.SpeechSynthesisUtterance(text);
      utterance.lang = voice.lang;
      utterance.voice = voice;
      utterance.onstart = () => {
        if (state.geminiSpeech !== row) return;
        row.spoken = performance.now();
        clearTimeout(row.speechTimer);
        row.speechTimer = setTimeout(fail, 90000);
        sendClientTrace({ kind: 'voice_delivery', status: 'local_start', taskId: row.item.taskId,
          summary: '本机开始播报 PA 通知', durationMs: Math.round(row.spoken - row.received) });
      };
      utterance.onerror = fail;
      utterance.onend = () => {
        if (state.geminiSpeech !== row) return;
        clearTimeout(row.speechTimer);
        state.geminiSpeech = null;
        row.ended = true;
        speakNextPA();
      };
      row.speechTimer = setTimeout(fail, 4000);
      synth.speak(utterance);
    } catch { fail(); }
    return;
  }
}

function geminiNotification(item) {
  if (!state.active) return;
  state.geminiNoticeVersion++;
  if (item.kind === 'task_started') {
    clearTimeout(state.geminiQueryTimer);
    claimGeminiTaskTurn();
    return;
  }
  if (!item.taskId && !item.announce) return;
  clearTimeout(state.geminiQueryTimer);
  const task = item.taskId && state.tasks.find(t => t.id === item.taskId);
  const key = item.taskId || item.id;
  claimGeminiTaskTurn();
  if (state.geminiSpeech?.item.taskId === key) cancelGeminiSpeech();
  // An older timeout must never overwrite a more recent task result.
  if (item.taskId) {
    for (const prev of state.deliveries.values()) {
      if (prev.gemini && prev.item.taskId === item.taskId && prev.sync === 'pending') {
        prev.sync = 'superseded';
        prev.socket = null;
      }
    }
  }
  const prior = state.geminiSpeechQueue.get(key);
  if (prior) prior.ended = true;
  state.geminiSpeechQueue.delete(key);
  const received = performance.now();
  const transfer = Date.now() - Date.parse(item.at);
  const row = { item, gemini: true, received, socket: state.proxyWs, transfer: transfer >= 0 ? transfer : null,
    enabled: (item.announce || item.kind === 'task_cancelled') && $('auto-announce-toggle').checked };
  state.deliveries.set(item.id, row);
  if (state.deliveries.size > 40) state.deliveries.delete(state.deliveries.keys().next().value);
  if (item.taskId) {
    row.sync = 'pending';
    if (state.modelReady) sendGeminiSync(row);
  }
  state.geminiFrame = item.id;
  if (row.enabled) {
    const frame = geminiEvidence(item, task);
    if (state.modelReady && frame) void sendEvidenceImageToGemini(frame.url, item.id);
    state.geminiSpeechQueue.set(key, row);
    speakNextPA();
  }
}

function sendGeminiSync(row) {
  if (row.socket !== state.proxyWs || row.sync !== 'pending') return;
  const { id, taskId } = row.item;
  try {
    sendModelEvent({ type: 'pa.sync_tasks', sessionId: state.activeSessionId, eventId: id, taskId });
  } catch {
    finishGeminiSync(id, 'failed');
  }
}

function trackResult(item) {
  if (!item.announce || !['pa_message', 'task_wait'].includes(item.kind)
      || ['running', 'queued'].includes(item.taskState)) return;
  const transfer = Date.now() - Date.parse(item.at);
  const row = {
    item, received: performance.now(),
    transfer: Number.isFinite(transfer) && transfer >= 0 ? transfer : null,
    enabled: (state.active || state.voiceUnavailable) && state.activeProvider === 'openai-live' && $('auto-announce-toggle').checked,
    attempts: 0,
  };
  state.deliveries.set(item.id, row);
  if (state.deliveries.size > 40) state.deliveries.delete(state.deliveries.keys().next().value);
  if (row.enabled && !state.modelReady) {
    row.warning = state.voiceUnavailable ? '语音暂不可用' : '正在连接语音';
    warnDelivery(row, 'offline');
  }
}

function taskLatency(task) {
  if (task.kind !== 'mobile_task') return '';
  const row = Array.from(state.deliveries.values()).reverse().find((r) => r.item.taskId === task.id);
  const done = ['done', 'failed', 'cancelled'].includes(task.state);
  const duration = Date.parse(task.updatedAt) - Date.parse(task.createdAt);
  const seconds = done && duration >= 0 ? (duration / 1000).toFixed(1) : task.elapsedSec;
  const text = row ? latencyText(row, performance.now()) : '结果回传 — · 语音首字幕 —';
  const phone = task.timing ? `排队 ${task.timing.queueSec} s · 手机执行 ${task.timing.runSec} s` : `手机任务 ${seconds} s`;
  return `<div class="task-latency" title="手机执行按 Worker 计时，累计各轮，排队和等待人工处理另计。回传从 PA 发出到页面收到。回执和首字幕均从页面收到结果计时，首字幕为回执附近的首个输出，非实际播放时间。">${escapeHtml(phone)} · <span data-latency="${escapeHtml(row?.item.id || '')}">${escapeHtml(text)}</span></div>`;
}

function refreshDeliveryTimes() {
  const now = performance.now();
  for (const row of state.deliveries.values()) {
    if (row.gemini) {
      if (row.sync === 'pending' && now - row.received >= 5000) finishGeminiSync(row.item.id, 'failed');
      continue;
    }
    if (checkDelivery(row, now)) warnDelivery(row);
    if (row.enabled && !row.reported && row.subtitle != null) {
      row.reported = true;
      const summary = latencyText(row, now);
      logEvent('pa', summary, { id: row.item.id, taskId: row.item.taskId });
      sendClientTrace({ kind: 'voice_delivery', taskId: row.item.taskId, requestId: row.item.requestId,
        summary, durationMs: Math.round(row.subtitle - row.received) });
    }
  }
  for (const el of $('tasks-list').querySelectorAll('[data-latency]')) {
    const row = state.deliveries.get(el.dataset.latency);
    if (row) el.textContent = latencyText(row, now);
  }
}

function warnDelivery(row, status = 'timeout') {
  showVoiceNotice(`${row.warning}，请先看文字结果`, row.item.detail);
  logEvent('err', row.warning, { id: row.item.id, taskId: row.item.taskId });
  sendClientTrace({ kind: 'voice_delivery', status, taskId: row.item.taskId,
    requestId: row.item.requestId, summary: row.warning, durationMs: Math.round(performance.now() - row.received) });
}

function updateTasksUI() {
  const box = $('tasks-list');
  const activeStates = new Set(['running', 'queued', 'waiting_user', 'waiting_approval']);
  const runningCount = state.tasks.filter((t) => activeStates.has(t.state)).length;
  $('m-tasks').textContent = String(runningCount);
  if (!state.tasks.length) {
    box.innerHTML = '<div class="empty-sm">暂无后台任务</div>';
    return;
  }
  box.innerHTML = state.tasks.map((t) => {
    const canCancel = activeStates.has(t.state);
    const resultBlock = t.result && !t.localOnly ? `<div class="task-result">${escapeHtml(t.result)}</div>` : '';
    const galleryBlock = !t.localOnly && Array.isArray(t.images) && t.images.length
      ? `<div class="task-thumbs">${t.images.map((im) => `<a class="task-thumb" href="${escapeHtml(im.url)}" target="_blank" rel="noopener"><img src="${escapeHtml(im.url)}" alt="${escapeHtml(im.label || '截图')}" loading="lazy"><span>${escapeHtml(im.label || '截图')}</span></a>`).join('')}</div>`
      : '';
    const elapsed = t.kind === 'mobile_task' ? '' : ` · ${t.elapsedSec ?? 0}s`;
    const subText = `${t.id} · ${t.kind || 'task'}${elapsed}${!t.result && t.progress ? ` · ${t.progress}` : ''}`;
    return `
      <div class="task-item">
        <div class="task-top">
          <div>
            <div class="title">${escapeHtml(t.goal)}</div>
            <div class="sub">${escapeHtml(subText)}</div>
          </div>
          <div class="task-right">
            ${t.canResume ? `<button class="mini-ok" data-resume-task="${escapeHtml(t.id)}" type="button">${escapeHtml(t.resumeLabel || '已完成验证，继续')}</button>` : ''}
            ${canCancel ? `<button class="mini-btn" data-cancel-task="${escapeHtml(t.id)}" type="button">取消</button>` : ''}
            <span class="task-tag ${escapeHtml(t.state)}">${escapeHtml(t.state)}</span>
          </div>
        </div>
        ${taskLatency(t)}
        ${resultBlock}
        ${t.localOnly && t.state === 'done' ? '<button class="mini-btn" data-local-result="' + escapeHtml(t.id) + '" type="button">仅在本机查看消息</button>' : ''}
        ${galleryBlock}
      </div>
    `;
  }).join('');
  box.querySelectorAll('[data-local-result]').forEach((btn) => {
    btn.addEventListener('click', () => void showPrivateResult(btn.dataset.localResult));
  });
  box.querySelectorAll('[data-resume-task]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const task = state.tasks.find(t => t.id === btn.dataset.resumeTask);
      if (!task) return;
      if (task.needsChoice && task.resumeLabel==='重新查询') void resumeTaskManually(task.id, '重新查询');
      else if (task.needsChoice) askLookupChoice(task);
      else void resumeTaskManually(task.id, task.resumeLabel==='重新排队' ? '重新排队' : '好了');
    });
  });
  box.querySelectorAll('[data-cancel-task]').forEach((btn) => {
    btn.addEventListener('click', () => cancelTaskManually(btn.dataset.cancelTask));
  });
}

// Private message bodies never enter transcript, tool, log or model state.
// Keep them outside the SSE-repainted task list and drop them on close.
async function showPrivateResult(taskId) {
  const sid = state.activeSessionId;
  if (!sid || !state.tasks.some(t => t.id === taskId && t.localOnly && t.state === 'done')) return;
  if (state.localScreenStream || (state.active && $('screen-toggle').checked)) {
    showVoiceNotice('请先停止屏幕共享，再查看本地消息。');
    return;
  }
  state.privateDialog?.close();
  const dialog = document.createElement('dialog');
  state.privateDialog = dialog;
  dialog.className = 'lookup-choice';
  const body = document.createElement('div');
  body.style.whiteSpace = 'pre-wrap';
  body.style.overflowWrap = 'anywhere';
  body.textContent = '正在读取本地消息…';
  const close = document.createElement('button');
  close.className = 'mini-btn';
  close.textContent = '关闭本地消息';
  close.addEventListener('click', () => dialog.close());
  dialog.append(close, body);
  const ctl = new AbortController();
  dialog.addEventListener('close', () => {
    ctl.abort();
    body.textContent = '';
    dialog.remove();
    if (state.privateDialog === dialog) state.privateDialog = null;
  }, { once: true });
  document.body.append(dialog);
  dialog.showModal();
  try {
    const res = await fetch('/api/live/tasks/' + encodeURIComponent(taskId) + '/private-result?sessionId=' + encodeURIComponent(sid),
      { cache: 'no-store', signal: ctl.signal });
    const data = res.ok && await res.json();
    if (!data || typeof data.text !== 'string' || !data.text) throw new Error();
    if (dialog.open && state.privateDialog === dialog && sid === state.activeSessionId && !state.localScreenStream) {
      body.textContent = data.text;
    }
  } catch {
    if (dialog.open) body.textContent = '无法读取本地消息，请检查任务状态后重试。';
  }
}

function askLookupChoice(task) {
  // Keep the audio event loop running while a choice is open. Task cards
  // update from SSE, so the dialog lives outside the re-rendered list.
  const dialog = document.createElement('dialog');
  dialog.className = 'lookup-choice';
  dialog.innerHTML = '<form method="dialog"><strong></strong><p></p>' +
    '<label>补充查询条件<input maxlength="160" autocomplete="off" placeholder="例如：只查第一家店的招牌菜"></label>' +
    '<small>请勿输入账号、密码或验证码</small>' +
    '<footer><button value="later" class="mini-btn">稍后</button>' +
    '<button value="partial" class="mini-btn">仅看已有结果</button>' +
    '<button value="continue" class="mini-ok">继续查询</button></footer></form>';
  dialog.querySelector('strong').textContent = task.goal;
  dialog.querySelector('p').textContent = task.progress;
  const input = dialog.querySelector('input');
  dialog.querySelector('form').onsubmit = (event) => {
    if (event.submitter?.value === 'continue' && !input.value.trim()) {
      event.preventDefault();
      input.focus();
    }
  };
  dialog.addEventListener('close', () => {
    const text = dialog.returnValue === 'partial' ? '仅看已有结果'
      : dialog.returnValue === 'continue' ? input.value.trim() : '';
    dialog.remove();
    if (text && state.tasks.some(t => t.id === task.id && t.needsChoice)) {
      void resumeTaskManually(task.id, text);
    }
  }, {once:true});
  document.body.append(dialog);
  dialog.showModal();
  input.focus();
}

async function resumeTaskManually(taskId, text) {
  if (!taskId) return;
  const turnId = newTurnId();
  state.lastTurnId = turnId;
  logEvent('pa', `手动确认恢复任务 ${taskId} (${turnId})`);
  const res = await fetch('/api/live/tool', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: state.activeSessionId, turnId, name: 'resume_task', arguments: { taskId, text } }),
  });
  const data = await res.json();
  if (data.result?.ok) state.lastDispatchedMsgAt = Date.now();
  if (!data.result?.ok) appendMessage('system', '未能继续任务', data.result?.error || '请检查任务当前状态。');
  logEvent('pa', `手动恢复结果 (${taskId})`, data);
  void refreshDebugSnapshot();
}

async function cancelTaskManually(taskId) {
  if (!taskId) return;
  logEvent('pa', `手动取消真实任务 ${taskId}`);
  const res = await fetch('/api/live/tool', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: state.activeSessionId, name: 'cancel_task', arguments: { taskId } }),
  });
  const data = await res.json();
  logEvent('pa', `手动取消结果 (${taskId})`, data);
  void refreshDebugSnapshot();
}

function updateUsageUI(usage) {
  if (!usage || typeof usage !== 'object') return;
  const inDetails = usage.input_token_details || {};
  const outDetails = usage.output_token_details || {};
  state.usageTotals.turns += 1;
  state.usageTotals.inputAudio += Number(inDetails.audio_tokens || 0);
  state.usageTotals.inputText += Number(inDetails.text_tokens || 0);
  state.usageTotals.outputAudio += Number(outDetails.audio_tokens || 0);
  state.usageTotals.outputText += Number(outDetails.text_tokens || 0);
  state.usageTotals.total += Number(usage.total_tokens || 0);

  // qwen3.8-omni-flash-realtime 北京按量单价（元 / 百万 token）
  const cost =
    (state.usageTotals.inputAudio * 6 +
      state.usageTotals.inputText * 1.5 +
      state.usageTotals.outputAudio * 12 +
      state.usageTotals.outputText * 4.5) / 1_000_000;

  $('m-tokens').textContent = `${state.usageTotals.total} / ¥${cost.toFixed(4)}`;
  $('usage-stats').textContent = JSON.stringify({
    turns: state.usageTotals.turns,
    totalTokens: state.usageTotals.total,
    inputAudioTokens: state.usageTotals.inputAudio,
    inputTextTokens: state.usageTotals.inputText,
    outputAudioTokens: state.usageTotals.outputAudio,
    outputTextTokens: state.usageTotals.outputText,
    estimatedCostCNY: Number(cost.toFixed(5)),
    lastTurnUsage: usage,
  }, null, 2);
}

function buildInstructions() {
  const hot = state.config?.hotContext?.summaryPrompt || '当前无活跃后台任务。';
  const taskLines = state.tasks.slice(0, 6).map((t) => {
    if (t.localOnly) return '[' + t.id + '] 微信消息仅限本机查看，当前状态 ' + t.state;
    // 保留完整任务结果（最高 1200 字），避免切模型后菜名/餐厅后半段被截断
    const tail = t.result ? `完整结果：\n${t.result.slice(0, 1200)}` : t.progress;
    return `- [${t.id} / ${t.kind}] ${t.goal}：${t.state}\n  ${tail}`;
  }).join('\n');
  const recentDialogue = (state.messages || [])
    .filter((m) => !m.localOnly && (m.role === 'user' || m.role === 'assistant' || m.role === 'system'))
    .slice(-16)
    .map((m) => {
      const who = m.role === 'user' ? '用户' : m.role === 'assistant' ? (m.label || '前脑') : (m.label || 'PA 后台');
      return `[${who}] ${String(m.text || '').slice(0, 500)}`;
    })
    .join('\n')
    .slice(-3600);
  const announceLines = state.activeProvider !== 'bailian-webrtc' ? '' : state.pendingAnnouncements.slice(-3).map((e) => `- [${e.kind}] ${e.title}：${e.detail}`).join('\n');
  return [
    announceLines
      ? `【最高优先级：请现在先用 1-2 句话如实转述下面这条刚刚到达的真实 PA 后台通知，严禁偏题或编造相反结果】\n${announceLines}\n`
      : '',
    '你是用户的个人助手（Personal Agent）的「全双工语音前脑」，用自然、简短、口语化的简体中文对话，回复尽量控制在 1-3 句内。',
    '',
    '【不可违背的事实红线（反幻觉）】',
    '1. 你自身没有任何直接操作手机、美团、购物车、或把应用切到手机前台的能力——所有手机与后台动作都必须通过工具完成。',
    '2. 严禁在未调用工具且未收到工具返回 ok=true 的情况下，声称“已经加进购物车”“已经切到前台”“已经查到了”“已经发照片”或猜测手机是亮屏还是熄屏。没有调工具就等于什么都没做！',
    '3. 若工具返回 ok=false，必须直接如实告诉用户失败原因（如缺少参数、手机未连接等），严禁隐瞒或编造已完成。',
    '4. 若用户提出的要求不在工具列表里（例如把虚拟屏切到手机主屏、直接付款），必须直接说明“目前没有这个工具，请在手机上操作”，严禁嘴上答应“好了”。',
    '',
    ...(state.activeProvider === 'gemini-live' ? [
      '任务通知由 PA 在本机直接播报。派单、排队、执行或暂停时不要反复安抚用户、假装看到屏幕、声称查到结果或已恢复。只在用户发问时调用 get_task_status 确认状态，工具返回前保持安静。',
      'waiting_user 和 waiting_approval 都已暂停。用户问进度、失败原因时，原样传 query 给 get_task_status。微信聊天正文仅在本机展示，禁止索要、推测或播报。',
    ] : []),
    '【工具协作规则】',
    '1. 问近期在做什么或历史记忆：调用 recall_context。',
    '2. 若后台任务板中有 waiting_user 任务（例如手机 App 触发安全验证/验证码等待人工解锁），用户说“好了 / 解锁好了 / 验证完了 / 继续”时，必须调用 resume_task 恢复原任务继续执行，严禁调用 dispatch_task 新建重复任务！',
    '3. 让你查天气/查路线/查餐厅/点餐加购/操作手机/查云电脑/派编码任务：注意用户手机上的高德地图和美团自带实时 GPS 默认定位，问“到某地最快路线”或“附近餐厅”时无需追问出发位置，直接触发工具/委派后台使用默认定位查询！如果用户中途插入了一个新的独立需求（例如查广州天气或查高德通勤），只把新需求写进 dispatch_task 的 goal，严禁把前面已经派发过的旧任务再粘连合并进来！如果用户正在分句报多个菜品或条件，先简短说“记下了，还有吗？”，等用户说完后再把完整内容拼进非空字符串参数 goal 调用一次 dispatch_task（必须带 goal！）。严禁替用户擅自扩写无关维度（未要求时不强塞招牌菜/差评/多平台对比/重选定位），保持 goal 精炼贴合原话。收到 ok=true 或委派提交确认后只能说“已在后台提交执行，有结果会同步给你”，绝不能重复多次提交或声称已经查完。收到 waiting_user / waiting_approval / failed / running 通知时必须严格按真实状态口头转述，绝不把暂停、待审批、执行中或失败说成已完成，也绝不脑补价格、路线或发送结果。',
    '等待补充条件时，向用户简短说明已有结果和缺项。用户明确选择条件或“仅看已有结果”时，用 resume_task 传原 taskId 和原话 text。问进度或失败原因只调用 get_task_status，勿新派任务。',
    '给微信联系人发消息：必须先确认收件人和消息正文，再调用 dispatch_task（goal 里必须保留“微信”、收件人名称和完整消息正文）。后台会先在微信核对唯一联系人再发送文字消息；若搜到多个同名联系人或群聊会暂停请你确认。严禁在收到后台发送完成结果前声称消息已发出；询问是否发出只查 get_task_status，保留用户原话放在 query。',
    '4. 用户对刚派发或执行中的同类任务补充/修正条件（例如刚查完路线又补充“既要看打车也要看公共交通，还要看耗时和费用”，或查餐厅补充“还要看差评”）：不要新建第二条重复任务！请把「原任务目标 + 新增补充条件」合并成完整 goal，并传 replaceActive=true 调 dispatch_task 修正原任务（后台会自动取消旧单再按新条件查）。',
    '5. 用户说“给我看一眼手机照片/画面/主屏幕”：必须先真实调用 get_phone_screen（不要调 dispatch_task），等工具真正返回后再按返回字段如实回答，绝不许未调工具就猜测手机状态。',
    '6. 用户普通插话（“嗯嗯/等一下”）只打断说话，绝不要调用 cancel_task；只有明确说“取消/停止那个任务”才调用 cancel_task。',
    '',
    '【PA 热记忆】',
    hot,
    recentDialogue ? `\n【本事件近期对话上下文（切模型已自动继承，请自然衔接）】\n${recentDialogue}` : '',
    taskLines ? `\n【本事件真实 PA 后台任务板与完整结果】\n${taskLines}` : '',
  ].filter(Boolean).join('\n');
}

function sendModelEvent(payload) {
  if ((state.activeProvider === 'gemini-live' || state.activeProvider === 'openai-live') && state.proxyWs) {
    if (!state.active || state.proxyWs.readyState !== WebSocket.OPEN) {
      throw new Error('后端代理 WebSocket 尚未就绪');
    }
    state.proxyWs.send(JSON.stringify(payload));
    return;
  }
  const ch = state.eventChannel;
  if (!state.active || !state.pc || state.pc.connectionState !== 'connected' || ch?.readyState !== 'open') {
    throw new Error('DataChannel 尚未就绪');
  }
  ch.send(JSON.stringify(payload));
}

function bytesToBase64(bytes) {
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function downsampleToPcm16(float32, inputRate, targetRate = 16000) {
  if (inputRate === targetRate) {
    const out = new Int16Array(float32.length);
    for (let i = 0; i < float32.length; i++) {
      const s = Math.max(-1, Math.min(1, float32[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }
  const ratio = inputRate / targetRate;
  const outLen = Math.max(1, Math.floor(float32.length / ratio));
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(float32.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j++) { sum += float32[j]; count++; }
    const s = Math.max(-1, Math.min(1, count ? sum / count : float32[start] || 0));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

function stopProxyAudioIO() {
  if (state.screenFrameTimer) clearInterval(state.screenFrameTimer);
  state.screenFrameTimer = 0;
  if (state.pcmCaptureNode) state.pcmCaptureNode.onaudioprocess = null;
  try { state.pcmCaptureNode?.disconnect(); } catch { /* ignore */ }
  state.pcmCaptureNode = null;
  if (state.pcmCaptureCtx) {
    state.pcmCaptureCtx.close().catch(() => {});
    state.pcmCaptureCtx = null;
  }
  clearPcmPlaybackQueue();
  if (state.pcmPlayCtx) {
    state.pcmPlayCtx.close().catch(() => {});
    state.pcmPlayCtx = null;
  }
}

function clearPcmPlaybackQueue() {
  for (const src of state.pcmPlayingSources) {
    try { src.stop(); } catch { /* ignore */ }
  }
  state.pcmPlayingSources.clear();
  state.pcmNextPlayAt = 0;
}

function playPcmAudio(b64, sampleRate = 24000) {
  if (!state.active || !b64) return;
  try {
    const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextCtor) return;
    if (!state.pcmPlayCtx) state.pcmPlayCtx = new AudioContextCtor({ sampleRate });
    const ctx = state.pcmPlayCtx;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const bytes = base64ToBytes(b64);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const samples = Math.floor(bytes.byteLength / 2);
    if (!samples) return;
    const buffer = ctx.createBuffer(1, samples, sampleRate);
    const chan = buffer.getChannelData(0);
    for (let i = 0; i < samples; i++) chan[i] = view.getInt16(i * 2, true) / 32768;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    const now = ctx.currentTime;
    if (state.voice && state.pcmNextPlayAt - now > 1.5) {
      clearPcmPlaybackQueue();
      logEvent('vad', '语音播放积压超过 1.5 秒，已跳过过期音频');
    }
    const startAt = Math.max(now + 0.015, state.pcmNextPlayAt || now + 0.015);
    state.pcmNextPlayAt = startAt + buffer.duration;
    state.pcmPlayingSources.add(src);
    src.onended = () => state.pcmPlayingSources.delete(src);
    src.start(startAt);
  } catch (err) {
    logEvent('err', `[WS 音频] 播放异常：${err.message}`);
  }
}

function startProxyPcmCapture(stream, opts) {
  const { targetRate, buildEvent } = opts;
  const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextCtor) throw new Error('当前浏览器不支持 Web Audio API');
  const ctx = new AudioContextCtor();
  state.pcmCaptureCtx = ctx;
  const source = ctx.createMediaStreamSource(stream);
  const processor = ctx.createScriptProcessor(4096, 1, 1);
  state.pcmCaptureNode = processor;
  let pending = new Int16Array(0);
  const CHUNK_SAMPLES = Math.round(targetRate / 10); // 100ms 块（16kHz=1600 / 24kHz=2400）

  const ws = state.proxyWs;
  const monitor = state.voice;
  let dropped = 0;
  let previousMicEnabled;
  let lastCallback = -Infinity;
  processor.onaudioprocess = (ev) => {
    if (!state.active || !state.modelReady || ws !== state.proxyWs || ws?.readyState !== WebSocket.OPEN
        || processor !== state.pcmCaptureNode) return;
    const input = ev.inputBuffer.getChannelData(0);
    const micEnabled = state.pttMode ? (state.pttHolding && !state.muted) : !state.muted;
    const now = performance.now();
    const age = ev.playbackTime > 0 ? (ctx.currentTime - ev.playbackTime) * 1000 : 0;
    // Never carry a partial microphone frame through mute, a main-thread
    // stall, or a rate-limit pause. Muted capture keeps real-time silence.
    if (previousMicEnabled !== micEnabled || now - lastCallback > 350) pending = new Int16Array(0);
    previousMicEnabled = micEnabled;
    lastCallback = now;
    if (monitor && !monitor.accepting(ws.bufferedAmount, age)) {
      pending = new Int16Array(0);
      if (++dropped % 10 === 1) logEvent('vad', '已丢弃过时的麦克风输入', { dropped, age, buffered: ws.bufferedAmount });
      return;
    }
    const pcm16 = micEnabled
      ? downsampleToPcm16(input, ctx.sampleRate, targetRate)
      : new Int16Array(Math.max(1, Math.floor((input.length * targetRate) / ctx.sampleRate)));
    const merged = new Int16Array(pending.length + pcm16.length);
    merged.set(pending, 0);
    merged.set(pcm16, pending.length);
    let offset = 0;
    while (offset + CHUNK_SAMPLES <= merged.length) {
      const slice = merged.subarray(offset, offset + CHUNK_SAMPLES);
      offset += CHUNK_SAMPLES;
      if (monitor && !monitor.capture(ws.bufferedAmount, age)) {
        if (++dropped % 10 === 1) logEvent('vad', '已跳过积压的麦克风音频', { dropped, age, buffered: ws.bufferedAmount });
        continue;
      }
      const b64 = bytesToBase64(new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength));
      try { ws.send(JSON.stringify(buildEvent(b64))); }
      catch (err) {
        if (monitor) recoverVoice('麦克风音频提交失败');
        else logEvent('err', err.message);
        return;
      }
    }
    pending = merged.subarray(offset);
  };
  source.connect(processor);
  processor.connect(ctx.destination);
}

function startGeminiScreenCapture(screenStream) {
  if (!screenStream) return;
  const video = document.createElement('video');
  video.srcObject = screenStream;
  video.muted = true;
  video.play().catch(() => {});
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  state.screenFrameTimer = setInterval(() => {
    if (!state.active || !state.modelReady || state.proxyWs?.readyState !== WebSocket.OPEN) return;
    if (!video.videoWidth || !video.videoHeight || !ctx) return;
    const scale = Math.min(1, 768 / video.videoWidth);
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.65);
    const b64 = dataUrl.split(',')[1];
    if (b64) state.proxyWs.send(JSON.stringify({ event_type: 'input.video.append', data: b64 }));
  }, 1000);
}

function renderDraftCard(draft) {
  state.draft = draft || null;
  const card = $('draft-card');
  if (!state.draft || !state.draft.goal) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  $('draft-goal').textContent = `[${state.draft.target || 'auto'}] ${state.draft.goal}`;
  $('draft-missing').textContent = state.draft.missing ? `待补充：${state.draft.missing}` : '条件已基本完整，可口头说“开始吧”或点「立即派发」。';
}

function syncMicTrackEnabled() {
  if (!state.localAudioStream) return;
  const shouldEnable = state.pttMode ? (state.pttHolding && !state.muted) : !state.muted;
  state.localAudioStream.getAudioTracks().forEach((t) => { t.enabled = shouldEnable; });
}

function setPttHolding(holding) {
  if (!state.pttMode || !state.active) return;
  if (state.pttHolding === holding) return;
  state.pttHolding = holding;
  $('btn-ptt').classList.toggle('holding', holding);
  $('btn-ptt').textContent = holding ? '正在收音…松开结束' : '按住说话（或按住 Space 空格键）';
  syncMicTrackEnabled();
  setSpeaking(holding ? '按住收音中' : '按住空格说话', holding ? 'live' : '');
}

function clearPendingSidecar() {
  if (state.pendingSidecarTimer) {
    clearTimeout(state.pendingSidecarTimer);
    state.pendingSidecarTimer = 0;
  }
  state.pendingSidecarParts = [];
  state.pendingSidecarMsgEl = null;
  state.pendingSidecarTurnId = null;
}

function pausePendingSidecarForSpeech() {
  if (state.pendingSidecarTimer) {
    clearTimeout(state.pendingSidecarTimer);
    state.pendingSidecarTimer = 0;
  }
}

function scheduleUtteranceSidecar(text, msgEl = null, providedTurnId = null) {
  const clean = String(text || '').trim();
  if (!clean) return;
  const turnId = providedTurnId || state.pendingSidecarTurnId || newTurnId();
  // 0ms 即时命令（恢复验证码 / 截屏 / 取消 / 查进度）不缓冲，立刻直达旁路快轨
  const isInstant = /(?:解锁好了|解好了|解完了|验证好了|验证完了|验证码好了|弄好了|搞定了|处理好了|已完成|完成了|已验证|ok了|继续原任务|可以继续|继续吧|好了|截屏|截图|抓一眼|取消任务|状态好了吗|跑完了吗|进度怎么样)/iu.test(clean);
  if (isInstant && state.pendingSidecarParts.length === 0) {
    void routeUtteranceToSidecar(clean, msgEl, turnId);
    return;
  }
  // 把连续几口气说出的长指令（如“美团找顺德菜” + “然后挑高分点进去” + “给我两条差评”）合并成完整一句再送旁路，防止 1 秒停顿就被抢跑派单丢掉后半句
  state.pendingSidecarParts.push(clean);
  state.pendingSidecarMsgEl = msgEl || state.pendingSidecarMsgEl;
  state.pendingSidecarTurnId = turnId;
  attachTurnBadge(state.pendingSidecarMsgEl, turnId, '合并停顿中…', 'muted');
  if (state.pendingSidecarTimer) clearTimeout(state.pendingSidecarTimer);
  const trailingContinue = /(?:然后|并且|还有|另外|顺便|看看|再|呃|嗯|和|或者|就是|那个)[，。,.、\s]*$/u.test(clean);
  const waitMs = trailingContinue ? 2400 : 1500;
  state.pendingSidecarTimer = setTimeout(() => {
    const merged = state.pendingSidecarParts.join('，');
    const el = state.pendingSidecarMsgEl;
    const tid = state.pendingSidecarTurnId || turnId;
    clearPendingSidecar();
    if (merged) void routeUtteranceToSidecar(merged, el, tid);
  }, waitMs);
}

async function routeUtteranceToSidecar(text, msgEl = null, providedTurnId = null) {
  if (!text) return;
  const turnId = providedTurnId || newTurnId();
  state.lastTurnId = turnId;
  if (!$('sidecar-toggle')?.checked) {
    attachTurnBadge(msgEl, turnId, '旁路已关', 'muted');
    sendClientTrace({
      turnId,
      kind: 'utterance',
      status: 'sidecar_off',
      summary: `用户发言（旁路关闭）："${String(text).slice(0, 60)}"`,
      payload: { text },
    });
    return;
  }
  attachTurnBadge(msgEl, turnId, '判定中…', 'muted');
  try {
    const res = await fetch('/api/live/utterance', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: state.activeSessionId, turnId, text, enableSidecar: true }),
    });
    const data = await res.json();
    const resolvedTurnId = data.turnId || turnId;
    state.lastTurnId = resolvedTurnId;
    if (data.draft !== undefined) renderDraftCard(data.draft);
    const dec = data.decision;
    let badgeStatus = 'no-task';
    let badgeTone = 'muted';
    if (data.executedTool) {
      if (data.executedTool === 'dispatch_task' || data.executedTool === 'resume_task') {
        if (data.toolResult?.ok || (data.executedCount && data.executedCount > 0)) {
          state.lastDispatchedMsgAt = Date.now();
        }
      }
      if (data.toolResult?.draftOnly || data.toolResult?.statusOnly) {
        // 这轮已由本地答复，不能把用户原话再拼进下一轮委派。
        state.lastDispatchedMsgAt = Date.now();
        badgeStatus = data.toolResult.draftOnly ? '草稿 · 未发送' : '查询原任务';
        badgeTone = data.toolResult.draftOnly ? 'muted' : 'ok';
      } else if (data.executedTool === 'dispatch_task' && data.executedCount > 1) {
        badgeStatus = `拆单×${data.executedCount}`;
        badgeTone = 'ok';
      } else if (data.executedTool === 'resume_task' && data.toolResult?.ok) {
        badgeStatus = '已恢复原任务';
        badgeTone = 'ok';
      } else if (data.toolResult?.fastPath && data.toolResult?.appName) {
        badgeStatus = `fast:${data.toolResult.appName}`;
        badgeTone = 'ok';
      } else if (data.toolResult?.fastPath && data.toolResult?.fastKind === 'public_lookup') {
        badgeStatus = 'fast:公开检索';
        badgeTone = 'ok';
      } else if (data.toolResult?.ok === false) {
        badgeStatus = `${data.executedTool}:err`;
        badgeTone = 'err';
      } else {
        badgeStatus = `→ ${data.executedTool}`;
        badgeTone = 'ok';
      }
    } else if (data.dedupedByModel) {
      badgeStatus = '模型已执行';
      badgeTone = 'ok';
    } else if (dec?.action === 'draft') {
      badgeStatus = '草稿';
      badgeTone = 'muted';
    } else if (typeof dec?.reason === 'string' && dec.reason.includes('timeout')) {
      badgeStatus = '旁路超时';
      badgeTone = 'err';
    } else if (typeof dec?.reason === 'string' && dec.reason.startsWith('sidecar_error')) {
      badgeStatus = '旁路异常';
      badgeTone = 'err';
    }
    attachTurnBadge(msgEl, resolvedTurnId, badgeStatus, badgeTone);
    if (dec && (dec.action !== 'none' || badgeTone === 'err')) {
      logEvent(
        badgeTone === 'err' ? 'err' : 'pa',
        `旁路判定 [${dec.source}] (${resolvedTurnId}) action=${dec.action}${data.dedupedByModel ? ' (已由模型执行去重)' : ''}${data.executedTool ? ` → ${data.executedTool}` : ''} (${dec.durationMs}ms)`,
        data,
      );
    }
    void refreshDebugSnapshot();
  } catch (err) {
    attachTurnBadge(msgEl, turnId, '旁路失败', 'err');
    sendClientTrace({ turnId, kind: 'sidecar', status: 'error', summary: `旁路请求异常：${err.message}`, payload: { text, error: err.message } });
    logEvent('err', `旁路路由失败 (${turnId})：${err.message}`);
  }
}

function pushSessionUpdate() {
  if (state.activeProvider !== 'bailian-webrtc') return;
  const vadType = $('vad-select').value || 'semantic_vad';
  const voice = $('voice-select').value || 'Tina';
  const silenceMs = Number($('vad-silence')?.value || 1100);
  const tools = state.config?.tools || [];
  const payload = {
    event_id: `evt_${crypto.randomUUID().slice(0, 12)}`,
    type: 'session.update',
    session: {
      modalities: ['text', 'audio'],
      voice,
      instructions: buildInstructions(),
      turn_detection: { type: vadType, silence_duration_ms: silenceMs },
      enable_search: false,
      tools,
    },
  };
  state.lastSessionUpdate = payload;
  $('session-payload').textContent = JSON.stringify(payload, null, 2);
  sendModelEvent(payload);
  logEvent('model', `→ session.update (vad=${vadType}, silence=${silenceMs}ms, voice=${voice}, tools=${tools.length})`, payload);
}

function tryInitializeModel() {
  if (!state.active || state.updateSent || !state.sessionCreated) return;
  if (!state.pc || state.pc.connectionState !== 'connected') return;
  if (state.eventChannel?.readyState !== 'open') return;
  state.updateSent = true;
  pushSessionUpdate();
}

function startMicMeter(stream) {
  stopMicMeter();
  try {
    const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextCtor) return;
    const ctx = new AudioContextCtor();
    const src = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    src.connect(analyser);
    state.audioCtx = ctx;
    state.analyser = analyser;
    const data = new Uint8Array(analyser.fftSize);
    const tick = () => {
      if (!state.active || !state.analyser) return;
      analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) {
        const v = (data[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / data.length);
      const pct = Math.min(100, Math.round(rms * 280));
      const db = rms > 0.0001 ? Math.round(20 * Math.log10(rms)) : -60;
      $('mic-bar').style.width = `${state.muted ? 0 : pct}%`;
      $('mic-db').textContent = state.muted ? 'MUTED' : `${db} dBFS`;
      if (isEmbedMode) {
        const orb = $('live-orb');
        if (orb) {
          const scale = state.muted ? 1 : (1 + Math.min(0.24, (pct / 100) * 0.26));
          orb.style.setProperty('--orb-scale', scale.toFixed(3));
        }
      }
      state.meterRaf = requestAnimationFrame(tick);
    };
    state.meterRaf = requestAnimationFrame(tick);
  } catch { /* ignore */ }
}

function stopMicMeter() {
  if (state.meterRaf) cancelAnimationFrame(state.meterRaf);
  state.meterRaf = 0;
  if (state.audioCtx) {
    state.audioCtx.close().catch(() => {});
    state.audioCtx = null;
  }
  state.analyser = null;
  $('mic-bar').style.width = '0%';
  $('mic-db').textContent = '—';
}

function startWebRtcStats() {
  stopWebRtcStats();
  state.statsTimer = setInterval(async () => {
    if (!state.pc || !state.active) return;
    try {
      const report = await state.pc.getStats();
      let rttMs = null;
      let pairInfo = '—';
      let outAudio = null;
      let inAudio = null;
      const dcs = [];
      report.forEach((stat) => {
        if (stat.type === 'candidate-pair' && (stat.nominated || stat.state === 'succeeded')) {
          if (typeof stat.currentRoundTripTime === 'number') rttMs = Math.round(stat.currentRoundTripTime * 1000);
          pairInfo = `${stat.state} (rx ${stat.bytesReceived || 0}B / tx ${stat.bytesSent || 0}B)`;
        }
        if (stat.type === 'outbound-rtp' && stat.kind === 'audio') outAudio = stat;
        if (stat.type === 'inbound-rtp' && stat.kind === 'audio') inAudio = stat;
        if (stat.type === 'data-channel') dcs.push({ label: stat.label, state: stat.state, sent: stat.messagesSent, recv: stat.messagesReceived });
      });
      $('m-rtt').textContent = rttMs !== null ? `${rttMs}ms` : '—';
      const items = [
        ['连接状态', `${state.pc.connectionState} / ICE:${state.pc.iceConnectionState}`],
        ['当前 RTT', rttMs !== null ? `${rttMs} ms` : '—'],
        ['候选对', pairInfo],
        ['上行音频包', outAudio ? `${outAudio.packetsSent || 0} pkts / ${Math.round((outAudio.bytesSent || 0) / 1024)} KB` : '—'],
        ['下行音频包', inAudio ? `${inAudio.packetsReceived || 0} pkts / 丢包 ${inAudio.packetsLost || 0}` : '—'],
        ['下行抖动', inAudio && typeof inAudio.jitter === 'number' ? `${Math.round(inAudio.jitter * 1000)} ms` : '—'],
      ];
      $('webrtc-stats').innerHTML = items.map(([k, v]) => `<div class="kv"><span>${escapeHtml(k)}</span><strong>${escapeHtml(v)}</strong></div>`).join('');
      $('dc-stats').textContent = JSON.stringify({
        activeEventChannel: state.eventChannel?.label ?? null,
        channels: dcs,
      }, null, 2);
    } catch { /* ignore */ }
  }, 1000);
}

function stopWebRtcStats() {
  if (state.statsTimer) clearInterval(state.statsTimer);
  state.statsTimer = 0;
  $('m-rtt').textContent = '—';
}

async function startSendingMedia() {
  if (!state.active || !state.modelReady || state.mediaStarted) return;
  state.mediaStarted = true;
  const audioTracks = state.localAudioStream?.getAudioTracks() || [];
  for (const track of audioTracks) {
    const sender = state.senders.get('audio');
    if (sender) await sender.replaceTrack(track);
  }
  const videoTracks = state.localScreenStream?.getVideoTracks() || [];
  for (const track of videoTracks) {
    const sender = state.senders.get('video');
    if (sender) await sender.replaceTrack(track);
  }
  setBadge('通话中（真实链路）', 'ready');
  setSpeaking('正在聆听', 'live');
  $('btn-mute').disabled = false;
  $('btn-cancel-reply').disabled = false;
  logEvent('model', '已挂载真实麦克风/媒体轨道，全双工就绪');
}

function flushPendingToolOutputs() {
  if (!state.active || state.eventChannel?.readyState !== 'open' || state.responseInFlight) return;
  if (!state.pendingToolOutputs.length) return;
  const batch = state.pendingToolOutputs.splice(0, state.pendingToolOutputs.length);
  let sentAny = false;
  for (const item of batch) {
    const stale = (item.responseId && state.interruptedResponseIds.has(item.responseId))
      || (item.responseId && state.activeResponseId && state.activeResponseId !== item.responseId);
    if (stale) {
      logEvent('tool', `跳过已失效 call_id=${item.callId}（所属轮次已被打断），改用状态同步`, { name: item.name });
      state.pendingAnnouncements.push({
        kind: 'tool_sync',
        title: `刚才的工具结果（${item.name}）`,
        detail: item.summary,
      });
      if (state.pendingAnnouncements.length > 5) state.pendingAnnouncements.shift();
      try { pushSessionUpdate(); } catch { /* ignore */ }
      continue;
    }
    sendModelEvent({
      event_id: `evt_${crypto.randomUUID().slice(0, 12)}`,
      type: 'conversation.item.create',
      item: { type: 'function_call_output', call_id: item.callId, output: item.outputStr },
    });
    sentAny = true;
  }
  if (sentAny) {
    sendModelEvent({ event_id: `evt_${crypto.randomUUID().slice(0, 12)}`, type: 'response.create' });
  }
}

// A direct status tool call can suppress the duplicate sidecar SSE.
function geminiStatusResult(id, result) {
  const task = result?.task || result?.tasks?.[0];
  const detail = !result?.ok ? result?.error || '查询状态失败，请查看任务卡。'
    : task?.localOnly ? '微信消息仅限本机查看。'
    : result.note || task?.progress || task?.result || (task ? '请查看任务卡上的最新状态。' : '当前会话没有对应任务。');
  geminiNotification({ id, kind: 'pa_message', announce: true, taskId: task?.id, taskState: task?.state,
    localOnly: task?.localOnly, detail });
}

async function handleGeminiToolCalls(calls) {
  if (!Array.isArray(calls) || !calls.length) return;
  const origin = state.proxyWs;
  const sid = state.activeSessionId;
  const responses = [];
  for (const fc of calls) {
    if (!state.active || origin !== state.proxyWs || sid !== state.activeSessionId) return;
    const callId = fc.id || fc.call_id || `gcall_${crypto.randomUUID().slice(0, 8)}`;
    const name = fc.name;
    const rawArgs = fc.args ?? fc.arguments ?? {};
    if (!name || state.handledCalls.has(callId)) continue;
    state.handledCalls.add(callId);
    const turnId = newTurnId();
    const noticeVersion = state.geminiNoticeVersion;
    state.lastTurnId = turnId;
    const callEl = appendMessage('tool', `Gemini 工具调用 → ${name}`, typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs));
    attachTurnBadge(callEl, turnId, '执行中…', 'muted');
    logEvent('tool', `→ [Gemini] 执行真实工具 ${name} (id=${callId}, turn=${turnId})`, fc);
    try {
      const res = await fetch('/api/live/tool', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: state.activeSessionId, turnId, callId, name, arguments: rawArgs }),
      });
      const data = await res.json();
      if (!state.active || origin !== state.proxyWs || sid !== state.activeSessionId) return;
      if ((name === 'dispatch_task' || name === 'resume_task') && data.result?.ok) {
        state.lastDispatchedMsgAt = Date.now();
      }
      const resolvedTurnId = data.turnId || turnId;
      state.lastTurnId = resolvedTurnId;
      if (typeof data.durationMs === 'number') {
        state.toolDurations.push(data.durationMs);
        const avg = Math.round(state.toolDurations.reduce((a, b) => a + b, 0) / state.toolDurations.length);
        $('m-tool').textContent = `${data.durationMs}ms (均 ${avg}ms)`;
      }
      const msgEl = appendMessage('tool', `Gemini 工具结果 ← ${name} (${data.durationMs ?? 0}ms)`, JSON.stringify(data.result ?? data));
      const toolOk = data.result?.ok === true;
      const badgeStatus = toolOk
        ? (data.result?.fastPath && data.result?.appName ? `fast:${data.result.appName}` : 'ok')
        : (data.result?.deduped ? 'deduped' : 'err');
      attachTurnBadge(callEl, resolvedTurnId, badgeStatus, toolOk ? 'ok' : 'err');
      attachTurnBadge(msgEl, resolvedTurnId, badgeStatus, toolOk ? 'ok' : 'err');
      if (data.result?.ok && typeof data.result?.imageUrl === 'string') {
        attachEvidenceGallery(msgEl, [{ url: data.result.imageUrl, label: data.result.source === 'virtual_display' ? '后台虚拟屏实时画面' : '手机当前画面' }]);
      } else if (Array.isArray(data.result?.recentEvidence?.items)) {
        attachEvidenceGallery(msgEl, data.result.recentEvidence.items);
      }
      if (name === 'get_task_status' && noticeVersion === state.geminiNoticeVersion) {
        geminiStatusResult(turnId, data.result);
      }
      responses.push({ id: callId, name, response: data.result ?? data });
    } catch (err) {
      if (name === 'get_task_status' && state.active && origin === state.proxyWs && sid === state.activeSessionId
          && noticeVersion === state.geminiNoticeVersion) geminiStatusResult(turnId);
      logEvent('err', `[Gemini] 工具异常：${err.message}`);
      responses.push({ id: callId, name, response: { ok: false, error: err.message } });
    }
  }
  if (responses.length && state.active && origin === state.proxyWs && sid === state.activeSessionId) {
    if (state.proxyWs?.readyState === WebSocket.OPEN) {
      for (const r of responses) {
        const payload = { event_type: 'function_result', call_id: r.id, name: r.name, result: JSON.stringify(r.response) };
        sendModelEvent(payload);
      }
      logEvent('tool', `← [Gemini WS] 回传 function_result (${responses.length}项)`, responses);
    } else if (state.eventChannel?.readyState === 'open') {
      const payload = { toolResponse: { functionResponses: responses } };
      sendModelEvent(payload);
      logEvent('tool', `← [Gemini] 回传 toolResponse (${responses.length}项)`, payload);
    }
  }
  void refreshDebugSnapshot();
}

function extractGeminiAudioB64(event) {
  if (typeof event.delta === 'string' && String(event.event_type || '').includes('audio')) return event.delta;
  if (typeof event.data === 'string' && String(event.event_type || '').includes('audio')) return event.data;
  const d = event.delta;
  if (d && typeof d === 'object') {
    if (d.type === 'audio' && typeof d.data === 'string') return d.data;
    if (d.audio && typeof d.audio === 'string') return d.audio;
  }
  const parts = event.serverContent?.modelTurn?.parts || event.content || [];
  if (Array.isArray(parts)) {
    for (const p of parts) {
      if (p?.inlineData?.mimeType?.startsWith('audio/') && typeof p.inlineData.data === 'string') return p.inlineData.data;
      if (p?.type === 'audio' && typeof p.data === 'string') return p.data;
    }
  }
  return null;
}

async function handleGeminiEvent(event) {
  const result = /^pa\.tasks\.(synced|failed|forwarded)$/.exec(event.event_type);
  if (result) {
    const row = state.deliveries.get(event.eventId);
    if (event.sessionId === state.activeSessionId && row?.item.taskId === event.taskId) {
      finishGeminiSync(event.eventId, result[1]);
    }
    return;
  }
  const et = event.event_type || event.type || Object.keys(event).slice(0, 3).join(',');
  if (et === 'pa.ws.open') {
    logEvent('model', '← [Gemini WS] 后端代理通道已连上 Google');
    return;
  }
  if (et === 'pa.ws.closed') {
    logEvent('model', `← [Gemini WS] 连接已关闭 (code=${event.code} ${event.reason || ''})`, event);
    if (event.reason && event.code !== 1000) {
      const tid = sendClientTrace({
        kind: 'ws_close',
        status: 'error',
        summary: `Gemini WS 异常关闭 (${event.code}): ${String(event.reason).slice(0, 140)}`,
        payload: event,
      });
      const el = appendMessage('system', 'Gemini 连接关闭', `${event.code}: ${event.reason}`);
      attachTurnBadge(el, tid, 'ws-err', 'err');
    }
    if (state.active) stopCall(event.code !== 1000);
    return;
  }
  if (et === 'interaction.created') {
    state.modelReady = true;
    state.mediaStarted = true;
    state.geminiTranscripts.clear();
    setBadge('通话中（Gemini WS 代理）', 'ready');
    setSpeaking(state.pttMode ? '按住空格说话' : '正在聆听', state.pttMode ? '' : 'live');
    $('btn-mute').disabled = false;
    $('btn-cancel-reply').disabled = false;
    logEvent('model', `← [Gemini WS] interaction.created (${event.interaction_id || ''})`, event);
    // Do not replay historical/private images when switching sessions.
    for (const row of state.deliveries.values()) if (row.gemini) sendGeminiSync(row);
    return;
  }

  // Gemini Live Duplex 1 三段式流式转写协议：output.transcript.start / delta / stop (靠 source="user"|"model" 区分)
  if (et === 'output.transcript.start') {
    const tid = String(event.transcript_id || `tr_${Date.now()}`);
    const source = event.source === 'user' ? 'user' : 'model';
    state.geminiTranscripts.set(tid, { source, noticeAtStart: state.geminiNoticeVersion, text: '', interim: '', el: null, suppressed: source === 'model' && state.geminiTaskTurn });
    if (source === 'user') {
      state.userSpeaking = true;
      clearTimeout(state.geminiQueryTimer);
      cancelGeminiSpeech();
      pausePendingSidecarForSpeech();
      setSpeaking('用户说话中', 'live');
    }
    logEvent('vad', `← [Gemini] output.transcript.start (${tid}, source=${source})`, event);
    return;
  }
  if (et === 'output.transcript.delta') {
    const tid = String(event.transcript_id || 'tr_default');
    let slot = state.geminiTranscripts.get(tid);
    if (!slot) {
      slot = { source: event.source === 'user' ? 'user' : 'model', text: '', interim: '', el: null };
      state.geminiTranscripts.set(tid, slot);
    }
    if (slot.source === 'model' && (state.geminiTaskTurn || slot.suppressed)) {
      slot.suppressed = true;
      return;
    }
    const piece = typeof event.text === 'string' ? event.text : (typeof event.delta === 'string' ? event.delta : '');
    if (piece) {
      if (event.transcription_type === 'interim') {
        slot.interim = piece;
      } else {
        slot.text += piece;
        slot.interim = '';
      }
      const display = (slot.text + slot.interim).trim();
      if (display) {
        const role = slot.source === 'user' ? 'user' : 'assistant';
        const label = slot.source === 'user' ? '你' : 'Gemini 前脑';
        if (!slot.el) slot.el = appendMessage(role, label, display);
        else {
          slot.el.querySelector('.body').textContent = display;
          $('transcript').scrollTop = $('transcript').scrollHeight;
        }
      }
    }
    logEvent('model', `← [Gemini] output.transcript.delta (${tid}/${slot.source}): ${piece}`, event, { isDelta: true });
    return;
  }
  if (et === 'output.transcript.stop') {
    const tid = String(event.transcript_id || 'tr_default');
    const slot = state.geminiTranscripts.get(tid);
    if (slot) {
      const finalText = (slot.text || slot.interim || '').trim();
      state.geminiTranscripts.delete(tid);
      if (slot.source === 'user') finishGeminiUserTurn(finalText, slot.noticeAtStart);
      if (finalText && !slot.suppressed && (slot.source === 'user' || !state.geminiTaskTurn)) {
        const role = slot.source === 'user' ? 'user' : 'assistant';
        const label = slot.source === 'user' ? '你' : 'Gemini 前脑';
        const msgEl = slot.el || appendMessage(role, label, finalText);
        if (slot.el) msgEl.querySelector('.body').textContent = finalText;
        persistSessionMessage(role, label, finalText, { provider: 'gemini-live' });
        if (slot.source === 'user') {
          const turnId = newTurnId();
          logEvent('vad', `[Gemini] 用户转写完成 (${turnId})：${finalText}`, { transcript_id: tid, turnId, text: finalText });
          scheduleUtteranceSidecar(finalText, msgEl, turnId);
        }
      }
    }
    setSpeaking(state.pttMode ? '按住空格说话' : '正在聆听', state.pttMode ? '' : 'live');
    logEvent('model', `← [Gemini] output.transcript.stop (${tid})`, event);
    return;
  }

  const audioB64 = extractGeminiAudioB64(event);
  if (audioB64 && state.geminiTaskTurn) return;
  if (audioB64) {
    playPcmAudio(audioB64, 24000);
    logEvent('model', `← [Gemini] audio chunk (${audioB64.length} b64 chars)`, null, { isDelta: true, isAudioChunk: true });
    setSpeaking('Gemini 回复中', 'speaking');
  } else {
    logEvent('model', `← [Gemini] ${et}`, event, { isDelta: et.includes('delta') });
  }

  // 兼容旧版/WebRTC Gemini Live 字段
  const inText = event.inputTranscription?.text || event.serverContent?.inputTranscription?.text
    || (et.includes('input') && et.includes('transcript') && typeof event.text === 'string' ? event.text : '')
    || (event.role === 'user' && typeof event.transcript === 'string' ? event.transcript : '');
  if (inText && inText.trim()) {
    const clean = inText.trim();
    cancelGeminiSpeech();
    finishGeminiUserTurn(clean);
    const msgEl = appendMessage('user', '你', clean);
    persistSessionMessage('user', '你', clean, { provider: 'gemini-live' });
    void routeUtteranceToSidecar(clean, msgEl, newTurnId());
  }

  const outDelta = (event.delta && typeof event.delta === 'object' && event.delta.type === 'text' && typeof event.delta.text === 'string')
    ? event.delta.text
    : (et.includes('output') && et.includes('transcript') && typeof event.delta === 'string' ? event.delta : '');
  if (state.geminiTaskTurn) {
    state.assistantMsgEl = null;
    state.assistantText = '';
  } else if (outDelta) {
    state.assistantText += outDelta;
    if (!state.assistantMsgEl) state.assistantMsgEl = appendMessage('assistant', 'Gemini 前脑', state.assistantText);
    else state.assistantMsgEl.querySelector('.body').textContent = state.assistantText;
  } else {
    const outText = event.outputTranscription?.text || event.serverContent?.outputTranscription?.text
      || (event.role !== 'user' && typeof event.transcript === 'string' ? event.transcript : '');
    if (outText && outText.trim()) {
      state.assistantMsgEl = null;
      state.assistantText = '';
      appendMessage('assistant', 'Gemini 前脑', outText.trim());
      persistSessionMessage('assistant', 'Gemini 前脑', outText.trim(), { provider: 'gemini-live' });
    }
  }

  const callsFromDelta = event.delta && typeof event.delta === 'object' && event.delta.type === 'function_call' ? [event.delta] : null;
  const toolCalls = event.toolCall?.functionCalls || event.functionCalls || callsFromDelta
    || (et === 'function_call' || et === 'tool_call' ? [event] : null);
  if (toolCalls) await handleGeminiToolCalls(toolCalls);

  if (event.serverContent?.interrupted || et.includes('interrupt')) {
    clearPcmPlaybackQueue();
    state.bargeCount += 1;
    $('m-barge').textContent = String(state.bargeCount);
    logEvent('vad', `[Gemini] 检测到双工打断 #${state.bargeCount}`, event);
  }
  if (event.error || et === 'error') {
    const detail = JSON.stringify(event.error || event);
    const tid = sendClientTrace({ kind: 'model_error', status: 'error', summary: `Gemini 模型错误：${detail.slice(0, 160)}`, payload: event });
    logEvent('err', `[Gemini] 模型错误 (${tid})：${detail}`, event);
    const el = appendMessage('system', 'Gemini 错误', detail);
    attachTurnBadge(el, tid, 'err', 'err');
  }
}

function recentUserContextForDelegation() {
  const cutoff = Math.max(Date.now() - 45_000, state.lastDispatchedMsgAt || 0);
  const recentUsers = (state.messages || [])
    .filter((m) => m.role === 'user' && (!m.at || Date.parse(m.at) > cutoff))
    .map((m) => String(m.text || '').trim())
    .filter((t) => t.length >= 2 && !/^[嗯哦啊呃好的行对是的\s，。！？,.!?]+$/u.test(t));
  if (!recentUsers.length) {
    const latest = (state.messages || []).filter((m) => m.role === 'user').slice(-1).map((m) => String(m.text || '').trim()).filter(Boolean);
    return latest.join('；');
  }
  return recentUsers.slice(-3).join('；');
}

async function handleOpenAiDelegation(event) {
  const origin = state.proxyWs;
  if (state.awaitingFreshInput) {
    logEvent('vad', '恢复连接后尚无新用户转写，忽略历史委派');
    return;
  }
  const delegation = event.delegation && typeof event.delegation === 'object' ? event.delegation : event;
  const delegationId = delegation.id || event.delegation_id || event.id || null;
  const dedupeKey = delegationId ? `oai_del_${delegationId}` : `oai_del_${crypto.randomUUID().slice(0, 8)}`;
  if (state.handledCalls.has(dedupeKey)) return;
  state.handledCalls.add(dedupeKey);

  const turnId = newTurnId();
  state.lastTurnId = turnId;

  // 先把刚刚说完还未落盘的用户转写和缓冲碎片立刻合入 state.messages（跳过旁路防双派单，但共享同一 turnId）
  const bufferedBeforeDelegation = state.pendingSidecarParts.join('，');
  clearPendingSidecar();
  flushOpenAiUserTranscript({ skipSidecar: true, turnId });

  // 官方建议：收到 delegation 后先发一条空 session.thinking.append 告知模型“正在静默处理”
  if (state.proxyWs?.readyState === WebSocket.OPEN) {
    try {
      sendModelEvent({ type: 'session.thinking.append', delegation_id: delegationId, content: '' });
    } catch { /* ignore */ }
  }

  let promptText = String(
    delegation.prompt
    || delegation.request
    || delegation.instruction
    || delegation.input
    || delegation.context
    || delegation.task
    || delegation.summary
    || (typeof delegation.content === 'string' ? delegation.content : '')
    || '',
  ).trim();
  // GPT-Live-1.2 实测下发的 session.delegation.created 仅含 { id, type:"delegation", target:"client" }（OpenAI 协议固定字段，意为交给本地 PA 路由），
  // 不携带 prompt 字段，必须从本事件最近几句用户转写中拼出完整任务描述！
  if (!promptText) {
    const recent = recentUserContextForDelegation();
    promptText = bufferedBeforeDelegation && recent && !recent.includes(bufferedBeforeDelegation)
      ? `${bufferedBeforeDelegation}；${recent}`
      : (recent || bufferedBeforeDelegation);
  }
  const explicitTool = typeof delegation.name === 'string' ? delegation.name : '';
  const knownTools = new Set(['recall_context', 'dispatch_task', 'get_task_status', 'cancel_task', 'resume_task', 'get_phone_screen']);

  const delEl = appendMessage('tool', 'GPT-Live 委派 → PA 通道路由', promptText || '（未捕获到有效用户语音转写）');
  attachTurnBadge(delEl, turnId, promptText ? '委派中…' : 'empty-prompt', promptText ? 'muted' : 'err');
  sendClientTrace({
    turnId,
    kind: 'delegation',
    status: promptText ? 'received' : 'empty_prompt',
    summary: `GPT-Live 委派 (${delegationId || 'client'})：${(promptText || '无可用上下文').slice(0, 120)}`,
    payload: { delegationId, event, resolvedPrompt: promptText },
  });
  logEvent('tool', `→ [GPT-Live] 收到 client delegation (${delegationId || 'none'}, turn=${turnId})`, { event, resolvedPrompt: promptText });

  let commentary = '';
  try {
    let toolResult = null;
    let toolLabel = 'PA 委派处理';
    if (explicitTool && knownTools.has(explicitTool)) {
      toolLabel = explicitTool;
      let toolArgs = delegation.arguments ?? {};
      if (explicitTool === 'get_task_status' && promptText &&
          (typeof toolArgs === 'string' ? /^\s*\{\s*\}\s*$/.test(toolArgs) : Object.keys(toolArgs).length === 0)) {
        toolArgs = { query: promptText };
      }
      const res = await fetch('/api/live/tool', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: state.activeSessionId, turnId, callId: delegationId || dedupeKey, name: explicitTool, arguments: toolArgs }),
      });
      const data = await res.json();
      toolResult = data.result ?? data;
    } else if (promptText) {
      // 确定性优先识别：恢复 waiting_user 任务 / 截屏 / 取消 / 进度 / 记忆，其余走 dispatch_task（带 allowParallel 避免新旧独立任务互相误拦截）
      const waitingTask = (state.tasks || []).find((t) => t.state === 'waiting_user' && t.canResume);
      const looksResume = /(?:解锁好了|解好了|解完了|验证好了|验证完了|验证码好了|验证码过了|滑块过了|登录好了|登好了|操作好了|弄好了|搞定了|处理好了|已完成|完成了|已验证|ok了|继续原任务|可以继续|继续吧|好了)/iu.test(promptText)
        && !/(?:搜一下|查一下|帮我查|帮我搜|查查|搜搜|找一家|找一个|对比一下|怎么走|路线|天气|价格|评分)/u.test(promptText);
      let chosenTool = 'dispatch_task';
      let chosenArgs = { goal: promptText, target: 'auto', allowParallel: true };
      if (waitingTask && !waitingTask.needsChoice && looksResume) {
        chosenTool = 'resume_task';
        chosenArgs = { taskId: waitingTask.id, text: promptText };
      } else if (/(?:截屏|截图|抓一眼|看一眼|拍一下).{0,10}(?:手机|屏幕|主屏|画面)|(?:手机|屏幕).{0,6}(?:什么状态|画面)/u.test(promptText)
          && !/(?:高德|美团|点评|淘宝|京东|搜索|路线|查一下|餐厅)/u.test(promptText)) {
        chosenTool = 'get_phone_screen';
        chosenArgs = {};
      } else if (/(?:取消|停止|别查了|别跑了).{0,6}(?:任务|排队|搜索|操作)/u.test(promptText)) {
        chosenTool = 'cancel_task';
        chosenArgs = {};
      } else if (/(?:状态好了吗|跑完了吗|查完了吗|进度怎么样|好了没有|调用到我的手机)/u.test(promptText)) {
        chosenTool = 'get_task_status';
        chosenArgs = {query:promptText};
      } else if (/(?:刚才在改什么|之前怎么讨论|历史会话|历史记忆)/u.test(promptText)) {
        chosenTool = 'recall_context';
        chosenArgs = { query: promptText, limit: 5 };
      }
      toolLabel = chosenTool;
      const dRes = await fetch('/api/live/tool', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: state.activeSessionId,
          turnId,
          callId: delegationId || dedupeKey,
          name: chosenTool,
          arguments: chosenArgs,
        }),
      });
      const dData = await dRes.json();
      toolResult = dData.result ?? dData;
    } else {
      commentary = '已收到委派请求，但尚未收到具体文字转写，请再说一遍要查询的内容。';
    }

    if (state.proxyWs !== origin) return;
    if (toolResult) {
      if ((toolLabel === 'dispatch_task' || toolLabel === 'resume_task') && toolResult.ok) {
        state.lastDispatchedMsgAt = Date.now();
      }
      if (toolResult.statusOnly || toolResult.draftOnly) state.lastDispatchedMsgAt = Date.now();
      if (toolResult.statusOnly) toolLabel = 'get_task_status';
      if (toolResult.lookupReply) toolLabel = 'resume_task';
      if (toolResult.draftOnly) toolLabel = '微信草稿';
      const msgEl = appendMessage('tool', `GPT-Live 委派结果 ← ${toolLabel}`, toolResult.statusOnly ? toolResult.note : JSON.stringify(toolResult));
      const ok = toolResult.ok === true;
      const badgeStatus = ok
        ? (toolLabel === 'resume_task'
          ? '已恢复原任务'
          : toolResult.fastPath && toolResult.appName
            ? `fast:${toolResult.appName}`
            : toolResult.fastPath && toolResult.fastKind === 'public_lookup'
              ? 'fast:公开检索'
              : toolLabel)
        : (toolResult.draftOnly ? '草稿 · 未发送' : toolResult.deduped ? 'deduped' : 'err');
      const tone = ok ? 'ok' : (toolResult.deduped || toolResult.draftOnly ? 'muted' : 'err');
      attachTurnBadge(delEl, turnId, badgeStatus, tone);
      attachTurnBadge(msgEl, turnId, badgeStatus, tone);
      if (toolResult.ok && typeof toolResult.imageUrl === 'string') {
        attachEvidenceGallery(msgEl, [{ url: toolResult.imageUrl, label: toolResult.source === 'virtual_display' ? '后台虚拟屏实时画面' : '手机当前画面' }]);
      } else if (Array.isArray(toolResult.recentEvidence?.items)) {
        attachEvidenceGallery(msgEl, toolResult.recentEvidence.items);
      }
      if (toolResult.statusOnly || toolResult.lookupReply) {
        commentary = toolResult.note;
      } else if (toolLabel === 'resume_task' && toolResult.ok) {
        commentary = `已成功恢复等待中的原任务「${toolResult.title || ''}」继续执行，请简短告知用户已经继续原任务，不要新建重复任务。`;
      } else if (toolLabel === 'dispatch_task' && toolResult.ok) {
        const via = toolResult.fastPath && toolResult.appName
          ? `手机${toolResult.appName}直通执行`
          : toolResult.fastPath && toolResult.fastKind === 'public_lookup'
            ? '公开网页检索并发执行（不占手机队列）'
            : 'PA 真实后台异步执行';
        commentary = `已成功提交给 ${via}，后台正在独立处理中，请简短告知用户已在查，耐心等后台推送结果，不要重复发起或声称查询失败。`;
      } else if (toolResult.deduped) {
        commentary = '后台已经在执行同一条查询任务了，请耐心等结果推送，无需重复提交。';
      } else {
        commentary = String(toolResult.note || toolResult.error || JSON.stringify(toolResult)).slice(0, 420);
      }
    }
  } catch (err) {
    if (state.proxyWs !== origin) return;
    attachTurnBadge(delEl, turnId, 'err', 'err');
    sendClientTrace({ turnId, kind: 'delegation', status: 'error', summary: `GPT-Live 委派执行异常：${err.message}`, payload: { delegationId, error: err.message } });
    logEvent('err', `[GPT-Live] 委派处理失败 (${turnId})：${err.message}`);
    commentary = `后台处理委派任务失败：${err.message}`;
  }

  if (commentary && state.active && state.proxyWs?.readyState === WebSocket.OPEN) {
    const payload = { type: 'session.commentary.append', delegation_id: delegationId, content: clipOpenAiCommentary(commentary) };
    sendModelEvent(payload);
    state.voice?.sent();
    logEvent('tool', `← [GPT-Live] 已回传 session.commentary.append (${delegationId || 'null'})`, payload);
  }
  void refreshDebugSnapshot();
}

function flushOpenAiUserTranscript(opts = {}) {
  if (state.openaiUserTimer) {
    clearTimeout(state.openaiUserTimer);
    state.openaiUserTimer = 0;
  }
  const msgEl = state.openaiUserMsgEl;
  const text = state.openaiUserText.trim();
  state.openaiUserMsgEl = null;
  state.openaiUserText = '';
  if (!text) return;
  const turnId = opts.turnId || newTurnId();
  logEvent('vad', `[GPT-Live] 用户转写落盘 (${turnId})：${text}`, { text, turnId });
  persistSessionMessage('user', '你', text, { provider: 'openai-live' });
  if (opts.skipSidecar) {
    if (msgEl) attachTurnBadge(msgEl, turnId, '委派接管', 'muted');
  } else {
    scheduleUtteranceSidecar(text, msgEl, turnId);
  }
}

function flushOpenAiAssistantTranscript() {
  if (state.openaiAssistantTimer) {
    clearTimeout(state.openaiAssistantTimer);
    state.openaiAssistantTimer = 0;
  }
  const text = state.openaiAssistantText.trim();
  state.openaiAssistantMsgEl = null;
  state.openaiAssistantText = '';
  if (!text) return;
  persistSessionMessage('assistant', 'GPT-Live 前脑', text, { provider: 'openai-live' });
}

async function handleOpenAiEvent(event) {
  const t = String(event.type || 'unknown');
  if (t === 'session.commentary.appended') {
    state.voice?.receipt(event);
    logEvent('model', '← [GPT-Live] 已收到语音回执', event);
    return;
  }
  if (t === 'pa.audio.drop') {
    logEvent('vad', '代理已跳过积压或无效音频', event);
    if (event.reason === 'downstream_stall' && state.voice && !state.voice.stallReported) {
      state.voice.stallReported = true;
      const summary = '语音回流中断，已跳过积压音频，请在恢复后重复刚才的指令。';
      showVoiceNotice(summary);
      sendClientTrace({ kind: 'voice_stall', status: 'error', summary, payload: { drops: event.drops } });
    }
    return;
  }
  if (t === 'pa.ws.open') {
    logEvent('model', '← [GPT-Live WS] 后端代理通道已连上 OpenAI');
    return;
  }
  if (t === 'pa.ws.closed' || t === 'session.closed') {
    logEvent('model', `← [GPT-Live WS] 连接已关闭 (code=${event.code ?? 1000} ${event.reason || ''})`, event);
    // A failed upstream handshake also closes the LOCAL socket normally.
    // Only stopCall (or switching sessions) is an intentional local hangup.
    recoverVoice(state.modelReady ? '语音连接断开' : '上游语音建连失败');
    return;
  }
  if (t === 'session.started' || t === 'session.created') {
    if (state.modelReady) return;
    state.modelReady = true;
    state.mediaStarted = true;
    state.voice.readyAt = performance.now();
    if (state.awaitingFreshInput) restoreVoiceResults();
    setBadge('通话中（GPT-Live-1.2 WS 代理）', 'ready');
    flushPendingAnnouncement();
    setSpeaking(state.pttMode ? '按住空格说话' : '正在聆听', state.pttMode ? '' : 'live');
    $('btn-mute').disabled = false;
    $('btn-cancel-reply').disabled = false;
    logEvent('model', `← [GPT-Live] ${t} (${event.session?.id || ''})`, event);
    return;
  }

  if (t === 'session.output_audio.delta' || t === 'response.audio.delta') {
    const audioB64 = typeof event.delta === 'string' ? event.delta : (typeof event.audio === 'string' ? event.audio : '');
    if (audioB64) {
      if (state.voice) state.voice.stallReported = false;
      state.voice?.audio(audioB64.length * 0.75 / 48);
      playPcmAudio(audioB64, 24000);
      logEvent('model', `← [GPT-Live] audio delta (${audioB64.length} b64 chars)`, null, { isDelta: true, isAudioChunk: true });
    }
    return;
  }

  if (t === 'session.output_audio.done' || t === 'session.output_audio_transcript.done' || t === 'session.output_transcript.done' || t === 'response.done') {
    flushOpenAiAssistantTranscript();
    if (state.assistantText.trim()) {
      persistSessionMessage('assistant', 'GPT-Live 前脑', state.assistantText.trim(), { provider: 'openai-live' });
    }
    state.assistantMsgEl = null;
    state.assistantText = '';
    setSpeaking(state.pttMode ? '按住空格说话' : '正在聆听', state.pttMode ? '' : 'live');
    logEvent('model', `← [GPT-Live] ${t}`, event);
    if (state.pendingAnnounce) setTimeout(flushPendingAnnouncement, 200);
    return;
  }

  if (t === 'session.delegation.created') {
    await handleOpenAiDelegation(event);
    return;
  }

  // OpenAI GPT-Live-1.2 真实用户语音流式转写：session.input_transcript.delta（连续碎片，按静默超时自动切句落盘并触发旁路）
  if (t === 'session.input_transcript.delta' || t === 'session.input_audio_transcript.delta') {
    const piece = String(event.delta ?? event.text ?? '');
    if (piece) {
      pausePendingSidecarForSpeech();
      if (piece.trim()) state.awaitingFreshInput = false;
      state.openaiUserText += piece;
      const display = state.openaiUserText.trim();
      if (display) {
        if (!state.openaiUserMsgEl) state.openaiUserMsgEl = appendMessage('user', '你', display);
        else {
          state.openaiUserMsgEl.querySelector('.body').textContent = display;
          $('transcript').scrollTop = $('transcript').scrollHeight;
        }
      }
      setSpeaking('用户说话中', 'live');
      if (state.openaiUserTimer) clearTimeout(state.openaiUserTimer);
      const trailingContinue = /(?:然后|并且|还有|另外|顺便|看看|再|呃|嗯|和|或者|就是|那个)[，。,.、\s]*$/u.test(display);
      const endsSentence = /[。？！?!]\s*$/.test(display) && display.length >= 6 && !trailingContinue;
      const delayMs = trailingContinue ? 2100 : endsSentence ? 1250 : 1650;
      state.openaiUserTimer = setTimeout(flushOpenAiUserTranscript, delayMs);
      logEvent('vad', `← [GPT-Live] ${t}: ${piece}`, event, { isDelta: true });
    }
    return;
  }

  if (
    t === 'session.input_transcript.completed'
    || t === 'session.input_transcript.done'
    || t === 'session.input_audio_transcript.completed'
    || t === 'session.input_audio_transcription.completed'
    || t === 'conversation.item.input_audio_transcription.completed'
    || (t.includes('input') && t.includes('transcript') && (t.endsWith('.completed') || t.endsWith('.done')))
  ) {
    const inText = String(event.transcript || event.text || state.openaiUserText || '').trim();
    if (state.openaiUserTimer) { clearTimeout(state.openaiUserTimer); state.openaiUserTimer = 0; }
    const existingEl = state.openaiUserMsgEl;
    if (existingEl && inText) existingEl.querySelector('.body').textContent = inText;
    state.openaiUserMsgEl = null;
    state.openaiUserText = '';
    logEvent('vad', `[GPT-Live] 转写完成：${inText}`, event);
    if (inText) {
      state.awaitingFreshInput = false;
      const msgEl = existingEl || appendMessage('user', '你', inText);
      persistSessionMessage('user', '你', inText, { provider: 'openai-live' });
      void routeUtteranceToSidecar(inText, msgEl, newTurnId());
    }
    return;
  }

  // OpenAI GPT-Live-1.2 真实模型输出流式字幕：session.output_transcript.delta（无 .done 帧，按静默 1.2s 自动切句落盘）
  if (
    t === 'session.output_transcript.delta'
    || t === 'session.output_audio_transcript.delta'
    || t === 'session.output_text.delta'
    || t === 'response.audio_transcript.delta'
    || t === 'response.text.delta'
  ) {
    const delta = String(event.delta ?? event.text ?? '');
    if (delta) {
      if (delta.trim()) {
        state.voice?.subtitle(event);
        setSpeaking('GPT-Live 回复中', 'speaking');
      }
      state.openaiAssistantText += delta;
      const display = state.openaiAssistantText.trim();
      if (display) {
        if (!state.openaiAssistantMsgEl) state.openaiAssistantMsgEl = appendMessage('assistant', 'GPT-Live 前脑', display);
        else {
          state.openaiAssistantMsgEl.querySelector('.body').textContent = display;
          $('transcript').scrollTop = $('transcript').scrollHeight;
        }
      }
      if (state.openaiAssistantTimer) clearTimeout(state.openaiAssistantTimer);
      state.openaiAssistantTimer = setTimeout(() => {
        flushOpenAiAssistantTranscript();
        setSpeaking(state.pttMode ? '按住空格说话' : '正在聆听', state.pttMode ? '' : 'live');
        if (state.pendingAnnounce) setTimeout(flushPendingAnnouncement, 150);
      }, 1250);
      logEvent('model', `← [GPT-Live] ${t}: ${delta}`, event, { isDelta: true });
    }
    return;
  }

  if (t.includes('interrupt') || t === 'input_audio_buffer.speech_started' || t === 'session.input_audio.speech_started') {
    clearPcmPlaybackQueue();
    state.bargeCount += 1;
    $('m-barge').textContent = String(state.bargeCount);
    setSpeaking('用户说话中', 'live');
    logEvent('vad', `[GPT-Live] 检测到双工打断 #${state.bargeCount} (${t})`, event);
    return;
  }

  if (t === 'error' || event.error) {
    const detail = JSON.stringify(event.error || event);
    const tid = sendClientTrace({ kind: 'model_error', status: 'error', summary: `GPT-Live 模型错误：${detail.slice(0, 160)}`, payload: event });
    logEvent('err', `[GPT-Live] 模型错误 (${tid})：${detail}`, event);
    if (event.error?.code === 'input_audio_rate_limit_exceeded') {
      if (state.voice?.rateLimited()) recoverVoice('连续出现音频限流');
      else showVoiceNotice('语音上传受限，部分声音可能遗漏，请重复刚才的指令。');
      return;
    }
    if (['upstream_ws_error', 'upstream_connect_failed'].includes(event.error?.code)) {
      recoverVoice('上游语音连接异常');
      return;
    }
    if (event.error?.code === 'invalid_value' || event.error?.type === 'invalid_request_error') {
      const rejected = state.voice?.reject('语音通知超限或参数被拒绝') || [];
      for (const row of rejected) warnDelivery(row, 'rejected');
    }
    const el = appendMessage('system', 'GPT-Live 错误', detail);
    attachTurnBadge(el, tid, 'err', 'err');
    return;
  }

  logEvent('model', `← [GPT-Live] ${t}`, event, { isDelta: t.endsWith('.delta') });
}

async function handleToolCall(callId, name, rawArgs, responseId) {
  if (!callId || state.handledCalls.has(callId)) return;
  state.handledCalls.add(callId);
  const ownerResponseId = responseId || state.activeResponseId || null;
  if (ownerResponseId) state.inFlightToolResponses.add(ownerResponseId);
  const turnId = newTurnId();
  state.lastTurnId = turnId;
  const callEl = appendMessage('tool', `工具调用 → ${name}`, typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs));
  attachTurnBadge(callEl, turnId, '执行中…', 'muted');
  logEvent('tool', `→ 执行真实工具 ${name} (call_id=${callId}, turn=${turnId})`, { callId, name, rawArgs, ownerResponseId, turnId });
  try {
    const res = await fetch('/api/live/tool', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: state.activeSessionId, turnId, callId, name, arguments: rawArgs }),
    });
    const data = await res.json();
    const resolvedTurnId = data.turnId || turnId;
    state.lastTurnId = resolvedTurnId;
    if (typeof data.durationMs === 'number') {
      state.toolDurations.push(data.durationMs);
      const avg = Math.round(state.toolDurations.reduce((a, b) => a + b, 0) / state.toolDurations.length);
      $('m-tool').textContent = `${data.durationMs}ms (均 ${avg}ms)`;
    }
    const outputStr = JSON.stringify(data.result ?? data);
    const msgEl = appendMessage('tool', `工具结果 ← ${name} (${data.durationMs ?? 0}ms)`, outputStr);
    const toolOk = data.result?.ok === true;
    const badgeStatus = toolOk
      ? (data.result?.fastPath && data.result?.appName ? `fast:${data.result.appName}` : 'ok')
      : (data.result?.deduped ? 'deduped' : 'err');
    attachTurnBadge(callEl, resolvedTurnId, badgeStatus, toolOk ? 'ok' : (data.result?.deduped ? 'muted' : 'err'));
    attachTurnBadge(msgEl, resolvedTurnId, badgeStatus, toolOk ? 'ok' : (data.result?.deduped ? 'muted' : 'err'));
    if (data.result?.ok && typeof data.result?.imageUrl === 'string') {
      const cap = data.result.source === 'virtual_display' ? '后台虚拟屏实时画面' : '手机当前画面';
      attachEvidenceGallery(msgEl, [{ url: data.result.imageUrl, label: cap }]);
    } else if (Array.isArray(data.result?.recentEvidence?.items) && data.result.recentEvidence.items.length) {
      attachEvidenceGallery(msgEl, data.result.recentEvidence.items);
    }
    logEvent('tool', `← 准备回传 function_call_output (${name})`, data);

    if (state.active && state.eventChannel?.readyState === 'open') {
      const summary = data.result?.note || data.result?.error || outputStr.slice(0, 180);
      state.pendingToolOutputs.push({ callId, responseId: ownerResponseId, name, outputStr, summary });
      // 等待当前 response.done 落地后再发送 function_call_output，避免竞态触发 Unknown function call id
      if (!state.responseInFlight) {
        flushPendingToolOutputs();
      } else {
        logEvent('tool', `当前轮次尚未 response.done，暂存 call_id=${callId} 等轮次结束立即回传`);
      }
    }
    void refreshDebugSnapshot();
  } catch (err) {
    logEvent('err', `工具调用异常：${err.message}`);
  } finally {
    if (ownerResponseId) state.inFlightToolResponses.delete(ownerResponseId);
  }
}

function flushPendingAnnouncement() {
  if (!state.active || !state.modelReady || !state.pendingAnnounce) return;
  if (state.responseInFlight || state.userSpeaking) return;
  if (!$('auto-announce-toggle').checked) {
    for (const item of state.pendingAnnouncements) {
      const row = state.deliveries.get(item.id);
      if (row) row.ended = true;
    }
    state.pendingAnnounce = false;
    state.pendingAnnouncements = [];
    return;
  }
  state.pendingAnnounce = false;
  try {
    if (state.activeProvider === 'openai-live') {
      if (state.proxyWs?.readyState !== WebSocket.OPEN) {
        state.pendingAnnounce = true;
        return;
      }
      // One receipt per notice. Combining results can truncate the next task's answer.
      while (state.pendingAnnouncements.length) {
        const item = state.pendingAnnouncements[0];
        const task = item.taskId && state.tasks.find(t => t.id === item.taskId);
        const text = formatOpenAiAnnouncement(item, task);
        sendModelEvent({ type: 'session.commentary.append', delegation_id: null, content: text });
        const row = state.deliveries.get(item.id);
        if (row) row.attempts++;
        state.voice?.sent(row?.enabled ? [row] : []);
        state.pendingAnnouncements.shift();
        logEvent('pa', '[GPT-Live WS] 已提交 PA 通知，等待回执', { id: item.id, taskId: item.taskId });
      }
      return;
    }
    pushSessionUpdate();
    sendModelEvent({ event_id: `evt_${crypto.randomUUID().slice(0, 12)}`, type: 'response.create' });
    logEvent('pa', '已触发模型主动插话播报最新 PA 后台事件', state.pendingAnnouncements);
    state.pendingAnnouncements = [];
  } catch (err) {
    if (state.activeProvider === 'openai-live' && state.pendingAnnouncements.length) {
      state.pendingAnnounce = true;
      recoverVoice('提交语音通知失败');
    }
    logEvent('err', `主动播报触发失败：${err.message}`);
  }
}

async function handleModelEvent(event, channel) {
  if (!state.active) return;
  if (state.activeProvider === 'gemini-live') {
    await handleGeminiEvent(event);
    return;
  }
  const t = event.type || 'unknown';

  if (t === 'session.created') {
    state.sessionCreated = true;
    state.eventChannel = channel;
    logEvent('model', `← session.created (channel="${channel.label}")`, event);
    tryInitializeModel();
    return;
  }
  if (t === 'session.updated') {
    logEvent('model', '← session.updated', event);
    if (!state.modelReady) {
      state.modelReady = true;
      await startSendingMedia();
    }
    return;
  }
  if (t === 'input_audio_buffer.speech_started') {
    state.userSpeaking = true;
    pausePendingSidecarForSpeech();
    if (state.activeResponseId && state.responseInFlight) {
      state.interruptedResponseIds.add(state.activeResponseId);
    }
    for (const rid of state.inFlightToolResponses) {
      state.interruptedResponseIds.add(rid);
    }
    if (state.responseInFlight) {
      state.bargeCount += 1;
      $('m-barge').textContent = String(state.bargeCount);
      logEvent('vad', `检测到语音打断 Barge-in #${state.bargeCount}（后台任务不受影响）`, event);
    } else {
      logEvent('vad', 'speech_started（用户开始说话）', event);
    }
    setSpeaking('用户说话中', 'live');
    return;
  }
  if (t === 'input_audio_buffer.speech_stopped') {
    state.userSpeaking = false;
    state.speechStoppedAt = performance.now();
    state.ttfaMeasuredForTurn = false;
    setSpeaking('模型思考中', 'speaking');
    logEvent('vad', 'speech_stopped（用户停顿）', event);
    return;
  }
  if (t === 'conversation.item.input_audio_transcription.completed') {
    const text = (event.transcript || '').trim();
    const turnId = newTurnId();
    logEvent('vad', `转写完成 (${turnId})：${text}`, event);
    if (text) {
      const msgEl = appendMessage('user', '你', text);
      persistSessionMessage('user', '你', text, { provider: 'bailian-webrtc' });
      scheduleUtteranceSidecar(text, msgEl, turnId);
    }
    return;
  }
  if (t === 'response.created') {
    state.responseInFlight = true;
    state.activeResponseId = event.response?.id || null;
    state.assistantMsgEl = null;
    state.assistantText = '';
    setSpeaking('模型回复中', 'speaking');
    logEvent('model', `← response.created (${state.activeResponseId || ''})`, event);
    return;
  }
  if (t === 'response.audio_transcript.delta' || t === 'response.text.delta') {
    if (state.speechStoppedAt && !state.ttfaMeasuredForTurn) {
      const ms = Math.round(performance.now() - state.speechStoppedAt);
      $('m-ttfa').textContent = `${ms}ms`;
      state.ttfaMeasuredForTurn = true;
    }
    logEvent('model', `← ${t}: ${event.delta || ''}`, event, { isDelta: true });
    state.assistantText += event.delta || '';
    if (!state.assistantMsgEl) {
      state.assistantMsgEl = appendMessage('assistant', 'PA 前脑', state.assistantText);
    } else {
      state.assistantMsgEl.querySelector('.body').textContent = state.assistantText;
      $('transcript').scrollTop = $('transcript').scrollHeight;
    }
    return;
  }
  if (t === 'response.function_call_arguments.done') {
    logEvent('tool', `← function_call_arguments.done (${event.name})`, event);
    await handleToolCall(event.call_id, event.name, event.arguments, event.response_id);
    return;
  }
  if (t === 'response.output_item.done' && event.item?.type === 'function_call') {
    logEvent('tool', `← output_item.done function_call (${event.item.name})`, event);
    await handleToolCall(event.item.call_id, event.item.name, event.item.arguments, event.response_id);
    return;
  }
  if (t === 'response.done') {
    if (state.assistantText.trim()) {
      persistSessionMessage('assistant', 'PA 前脑', state.assistantText.trim(), { provider: 'bailian-webrtc' });
    }
    state.responseInFlight = false;
    state.assistantMsgEl = null;
    state.assistantText = '';
    setSpeaking('正在聆听', 'live');
    if (event.response?.usage) updateUsageUI(event.response.usage);
    if (event.response?.status === 'cancelled' && event.response?.id) {
      state.interruptedResponseIds.add(event.response.id);
    }
    logEvent('model', `← response.done (${event.response?.status || 'ok'})`, event);
    if (state.pendingToolOutputs.length) {
      flushPendingToolOutputs();
    } else if (state.pendingAnnounce) {
      setTimeout(flushPendingAnnouncement, 250);
    }
    return;
  }
  if (t === 'error') {
    const detail = JSON.stringify(event.error || event);
    const tid = sendClientTrace({ kind: 'model_error', status: 'error', summary: `百炼模型错误：${detail.slice(0, 160)}`, payload: event });
    logEvent('err', `← 模型错误 (${tid})：${detail}`, event);
    const el = appendMessage('system', '模型错误', detail);
    attachTurnBadge(el, tid, 'err', 'err');
    return;
  }
  logEvent('model', `← ${t}`, event, { isDelta: t.endsWith('.delta') });
}

function bindDataChannel(channel) {
  state.channels.add(channel);
  channel.onopen = () => {
    logEvent('model', `DataChannel 打开：${channel.label}`);
    if (!state.eventChannel) state.eventChannel = channel;
    tryInitializeModel();
  };
  channel.onmessage = ({ data }) => {
    let parsed;
    try { parsed = JSON.parse(data); } catch { return; }
    if (!parsed || typeof parsed !== 'object') return;
    handleModelEvent(parsed, channel).catch((err) => logEvent('err', `处理模型事件出错：${err.message}`));
  };
  channel.onerror = (err) => logEvent('err', `DataChannel 错误 (${channel.label})`, { message: err.message || 'error' });
  channel.onclose = () => {
    state.channels.delete(channel);
    logEvent('model', `DataChannel 关闭：${channel.label}`);
  };
  if (channel.readyState === 'open') channel.onopen();
}

function waitForIceComplete(pc, signal) {
  return new Promise((resolve, reject) => {
    if (pc.iceGatheringState === 'complete') return resolve();
    const timer = setTimeout(() => { cleanup(); resolve(); }, 8000);
    function cleanup() {
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', onChange);
      signal.removeEventListener('abort', onAbort);
    }
    function onChange() {
      if (pc.iceGatheringState === 'complete') { cleanup(); resolve(); }
    }
    function onAbort() { cleanup(); reject(new Error('会话已中止')); }
    pc.addEventListener('icegatheringstatechange', onChange);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function endVoiceConnection(reason) {
  const old = state.proxyWs;
  state.proxyWs = null;
  state.voice = null;
  state.userSpeaking = false;
  state.modelReady = false;
  state.mediaStarted = false;
  stopProxyAudioIO();
  try { old?.close(1000, reason); } catch { /* ignore */ }
}

// Rebuild from the current session's bounded result history, not from the
// model transcript or the user's requests. Only commentary may be retried.
function restoreVoiceResults() {
  const pending = [];
  const now = performance.now();
  const latest = new Map();
  for (const row of state.deliveries.values()) {
    if (row.item.taskId) latest.set(row.item.taskId, row.item.id);
  }
  for (const row of state.deliveries.values()) {
    if (row.gemini || !row.enabled || row.ended || row.ack != null || row.subtitle != null || row.attempts >= 2) continue;
    if (row.item.kind === 'task_progress') {
      row.ended = true;
      continue;
    }
    if (row.item.kind === 'task_wait' && row.item.taskId && latest.get(row.item.taskId) !== row.item.id) continue;
    if (now - row.received > 120000 || !$('auto-announce-toggle').checked) {
      row.ended = true;
      continue;
    }
    if (row.item.sessionId && row.item.sessionId !== state.activeSessionId) continue;
    pending.push(row.item);
  }
  state.pendingAnnouncements = pending;
  state.pendingAnnounce = pending.length > 0;
}

const VOICE_RETRY_DELAYS = [500, 2000, 5000, 10000, 20000];

function recoverVoice(reason) {
  if (!state.active || !state.reconnectOptions || state.reconnectTimer) return;
  const now = performance.now();
  // Do not reset on session.started alone: a flapping upstream can repeatedly
  // handshake successfully and then deliver no media.
  if (state.voice?.readyAt != null && now - state.voice.readyAt >= 60000
      && state.voice.audioMs >= 30000) state.retries = 0;
  const delay = VOICE_RETRY_DELAYS[state.retries];
  // Never turn half a sentence or an old delegation into a new task.
  clearPendingSidecar();
  flushOpenAiUserTranscript({ skipSidecar: true });
  flushOpenAiAssistantTranscript();
  state.awaitingFreshInput = true;
  state.lastDispatchedMsgAt = Date.now();
  endVoiceConnection('voice_recovery');
  for (const row of state.deliveries.values()) {
    if (row.enabled && !row.ended && row.subtitle == null && !row.warning) {
      row.warning = '语音连接中断';
      warnDelivery(row, 'offline');
    }
  }
  if (delay == null) {
    sendClientTrace({ kind: 'voice_reconnect', status: 'failed', summary: reason });
    appendMessage('system', '语音暂不可用', '自动重连已用尽，请稍后重新开始通话。后台任务继续执行，结果会显示在这里和任务板。');
    stopCall(true, true);
    return;
  }
  state.retries++;
  logEvent('err', `[GPT-Live] ${reason}，重建语音连接`, { attempt: state.retries, delay });
  sendClientTrace({ kind: 'voice_reconnect', status: 'retry', summary: reason,
    payload: { attempt: state.retries, delay } });
  setBadge(`正在恢复语音（${state.retries}/${VOICE_RETRY_DELAYS.length}）…`, 'connecting');
  setSpeaking('恢复中');
  const options = state.reconnectOptions;
  state.reconnectTimer = setTimeout(() => {
    if (!state.active || options !== state.reconnectOptions) return;
    state.reconnectTimer = 0;
    try { openProxySocket(options); }
    catch (err) {
      logEvent('err', `恢复语音失败：${err.message}`);
      recoverVoice('语音代理建连失败');
    }
  }, delay);
}

function openProxySocket({ isOpenAi, model, voice }) {
  // 纯 TCP 后端 WebSocket 代理模式：走本机 7890 系统代理，无需 UDP/TUN
  const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsPath = isOpenAi ? '/api/live/openai-ws' : '/api/live/gemini-ws';
  const wsQuery = state.activeSessionId ? `?sessionId=${encodeURIComponent(state.activeSessionId)}` : '';
  const wsUrl = `${wsProto}//${location.host}${wsPath}${wsQuery}`;
  const tag = isOpenAi ? 'GPT-Live WS' : 'Gemini WS';
  logEvent('model', `→ 连接 ${tag} 后端代理 (${wsUrl}, model=${model})`);
  const ws = new WebSocket(wsUrl);
  state.proxyWs = ws;
  if (isOpenAi) state.voice = new LiveVoiceMonitor();
  ws.onopen = () => {
    if (!state.active || ws !== state.proxyWs) return;
    const startPayload = { type: 'pa.start', model, voice, instructions: buildInstructions() };
    state.lastSessionUpdate = startPayload;
    $('session-payload').textContent = JSON.stringify(startPayload, null, 2);
    ws.send(JSON.stringify(startPayload));
    if (isOpenAi) {
      startProxyPcmCapture(state.localAudioStream, {
        targetRate: 24000,
        buildEvent: (b64) => ({ type: 'session.input_audio.append', audio: b64 }),
      });
      if (state.localScreenStream) {
        logEvent('model', '[GPT-Live WS] 当前 WS 代理模式仅传输 24kHz 全双工音频（实时视频流需 WebRTC 模式）');
      }
    } else {
      startProxyPcmCapture(state.localAudioStream, {
        targetRate: 16000,
        buildEvent: (b64) => ({ event_type: 'input.audio.append', data: b64 }),
      });
      if (state.localScreenStream) startGeminiScreenCapture(state.localScreenStream);
    }
  };
  ws.onmessage = (ev) => {
    if (!state.active || ws !== state.proxyWs) return;
    let parsed;
    try { parsed = JSON.parse(String(ev.data)); } catch { return; }
    const handler = isOpenAi ? handleOpenAiEvent : handleGeminiEvent;
    handler(parsed).catch((err) => logEvent('err', `[${tag}] 事件处理异常：${err.message}`));
  };
  ws.onerror = () => {
    if (ws !== state.proxyWs) return;
    logEvent('err', `[${tag}] 本地代理 WebSocket 异常`);
    if (isOpenAi) recoverVoice('本地语音代理异常');
  };
  ws.onclose = (ev) => {
    if (state.active && ws === state.proxyWs) {
      logEvent('model', `[${tag}] 本地代理已断开 (code=${ev.code})`);
      if (isOpenAi) recoverVoice('本地语音代理断开');
      else stopCall(ev.code !== 1000);
    }
  };
}

async function startCall() {
  if (state.active) return;
  const provider = $('provider-select').value;
  const model = $('model-select').value;
  const voice = $('voice-select').value;
  const curProvider = state.config?.providers?.find((p) => p.id === provider);
  if (curProvider && !curProvider.ready) {
    appendMessage('system', '缺少凭证', curProvider.missingHint || `Provider「${provider}」尚未配置凭证。`);
    return;
  }

  showVoiceNotice('');
  state.active = true;
  state.activeProvider = provider;
  state.sessionCreated = false;
  state.updateSent = false;
  state.modelReady = false;
  state.mediaStarted = false;
  state.responseInFlight = false;
  state.activeResponseId = null;
  state.interruptedResponseIds.clear();
  state.inFlightToolResponses.clear();
  state.pendingToolOutputs = [];
  state.handledCalls.clear();
  state.pttMode = $('ptt-toggle').checked;
  state.pttHolding = false;
  state.abortCtl = new AbortController();
  const call = state.abortCtl;

  $('btn-start').disabled = true;
  $('btn-stop').disabled = false;
  $('btn-ptt').hidden = !state.pttMode;
  $('btn-ptt').disabled = !state.pttMode;
  setBadge('建连中…', 'connecting');

  try {
    const isGemini = provider === 'gemini-live';
    const isOpenAi = provider === 'openai-live';
    const audioStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
    if (call.signal.aborted) {
      audioStream.getTracks().forEach((t) => t.stop());
      return;
    }
    state.localAudioStream = audioStream;
    syncMicTrackEnabled();
    startMicMeter(state.localAudioStream);

    const shareScreen = $('screen-toggle').checked;
    if (shareScreen) {
      state.privateDialog?.close();
      const screenStream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 1, max: 2 }, width: { ideal: 960 } },
        audio: false,
      });
      if (call.signal.aborted) {
        screenStream.getTracks().forEach((t) => t.stop());
        return;
      }
      state.privateDialog?.close();
      state.localScreenStream = screenStream;
    }

    if (isGemini || isOpenAi) {
      const options = { isOpenAi, model, voice };
      if (isGemini) {
        state.voiceTimer = setInterval(refreshDeliveryTimes, 250);
        // Prime the browser's asynchronous on-device voice list.
        window.speechSynthesis?.getVoices?.();
      }
      if (isOpenAi) {
        state.reconnectOptions = options;
        state.retries = 0;
        state.awaitingFreshInput = state.voiceUnavailable;
        state.voiceUnavailable = false;
        state.voiceTimer = setInterval(() => {
          refreshDeliveryTimes();
          const problem = state.voice?.problem();
          if (problem) recoverVoice(problem);
        }, 250);
      }
      openProxySocket(options);
      return;
    }

    const pc = new RTCPeerConnection({ iceServers: [] });
    state.pc = pc;
    state.senders.clear();
    const audioTr = pc.addTransceiver('audio', { direction: 'sendrecv' });
    state.senders.set('audio', audioTr.sender);
    if (shareScreen) {
      const videoTr = pc.addTransceiver('video', { direction: 'sendonly' });
      state.senders.set('video', videoTr.sender);
    }

    const remoteStream = new MediaStream();
    state.remoteAudioStream = remoteStream;
    const audioEl = $('remote-audio');
    pc.ontrack = ({ track }) => {
      if (!state.active) return;
      if (track.kind === 'audio') {
        remoteStream.addTrack(track);
        audioEl.srcObject = remoteStream;
        audioEl.play().catch(() => logEvent('model', '浏览器拦截了自动播放，请手动点播放按钮'));
      }
    };

    pc.ondatachannel = ({ channel }) => bindDataChannel(channel);
    bindDataChannel(pc.createDataChannel(isGemini ? 'events' : 'oai-events'));

    pc.onconnectionstatechange = () => {
      logEvent('model', `WebRTC connectionState = ${pc.connectionState}`);
      if (pc.connectionState === 'connected') {
        if (isGemini) {
          state.modelReady = true;
          state.mediaStarted = true;
          setBadge('通话中（Gemini 全双工）', 'ready');
          setSpeaking(state.pttMode ? '按住空格说话' : '正在聆听', state.pttMode ? '' : 'live');
          $('btn-mute').disabled = false;
          $('btn-cancel-reply').disabled = true;
        } else {
          tryInitializeModel();
        }
      } else if (['failed', 'disconnected', 'closed'].includes(pc.connectionState)) {
        if (state.active) stopCall();
      }
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceComplete(pc, state.abortCtl.signal);

    logEvent('model', `→ POST /api/live/sdp (provider=${provider}, model=${model})`);
    const res = await fetch('/api/live/sdp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider,
        model,
        voice,
        sessionId: state.activeSessionId,
        ...(isGemini ? { instructions: buildInstructions() } : {}),
        sdp: pc.localDescription.sdp,
      }),
      signal: state.abortCtl.signal,
    });
    const data = await res.json();
    if (!res.ok || !data.sdp) {
      throw new Error(data.error ? `${data.error} ${data.detail || ''}` : `HTTP ${res.status}`);
    }
    const answerSdp = `${String(data.sdp).trim().replace(/\r?\n/g, '\r\n')}\r\n`;
    await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    logEvent('model', isGemini ? `← 收到 Gemini Answer SDP (interaction=${data.interactionId || ''})` : '← 收到 Answer SDP，等待 DataChannel 与 session.created');
    startWebRtcStats();
    void refreshDebugSnapshot();
  } catch (err) {
    if (call.signal.aborted) return;
    const tid = sendClientTrace({ kind: 'connect_error', status: 'error', summary: `建连失败：${err.message}`, payload: { provider, model, error: err.message } });
    logEvent('err', `建连失败 (${tid})：${err.message}`);
    const el = appendMessage('system', '建连失败', err.message);
    attachTurnBadge(el, tid, 'err', 'err');
    stopCall(true);
  }
}

function stopCall(isError = false, allowRecovery = false) {
  flushOpenAiUserTranscript({ skipSidecar: true });
  flushOpenAiAssistantTranscript();
  clearPendingSidecar();
  state.active = false;
  cancelGeminiSpeech();
  state.geminiSpeechQueue.clear();
  state.geminiTaskTurn = false;
  clearTimeout(state.geminiQueryTimer);
  state.geminiFrame = null;
  state.geminiTranscripts.clear();
  state.abortCtl?.abort();
  state.abortCtl = null;
  stopMicMeter();
  stopWebRtcStats();
  clearInterval(state.voiceTimer);
  clearTimeout(state.reconnectTimer);
  state.voiceTimer = state.reconnectTimer = 0;
  state.reconnectOptions = null;
  state.voiceUnavailable = allowRecovery;
  state.pendingAnnounce = false;
  state.pendingAnnouncements = [];
  for (const row of state.deliveries.values()) {
    if (!allowRecovery) row.ended = true;
    if (row.gemini) {
      if (row.sync === 'pending') row.sync = 'failed';
      row.socket = null;
      continue;
    }
    if (row.enabled && row.subtitle == null && !row.warning) row.warning = '语音已结束';
  }
  refreshDeliveryTimes();
  endVoiceConnection('user_hangup');
  state.localAudioStream?.getTracks().forEach((t) => t.stop());
  state.localScreenStream?.getTracks().forEach((t) => t.stop());
  state.remoteAudioStream?.getTracks().forEach((t) => t.stop());
  state.localAudioStream = null;
  state.localScreenStream = null;
  state.remoteAudioStream = null;
  for (const ch of state.channels) {
    try { ch.close(); } catch { /* ignore */ }
  }
  state.channels.clear();
  state.eventChannel = null;
  try { state.pc?.close(); } catch { /* ignore */ }
  state.pc = null;
  state.senders.clear();
  $('remote-audio').srcObject = null;

  state.muted = false;
  state.pttHolding = false;
  $('btn-mute').textContent = '静音麦克风';
  $('btn-mute').disabled = true;
  $('btn-cancel-reply').disabled = true;
  $('btn-ptt').classList.remove('holding');
  $('btn-ptt').disabled = true;
  $('btn-start').disabled = false;
  $('btn-stop').disabled = true;
  setBadge(isError ? '连接失败' : '已挂断', isError ? 'error' : 'idle');
  setSpeaking('待机');
}

function toggleMute() {
  if (!state.localAudioStream) return;
  state.muted = !state.muted;
  syncMicTrackEnabled();
  $('btn-mute').textContent = state.muted ? '取消静音' : '静音麦克风';
  syncEmbedVoiceUI();
  logEvent('vad', state.muted ? '麦克风已静音' : '麦克风已恢复');
}

function manualCancelReply() {
  if (!state.active) return;
  if (state.activeProvider === 'gemini-live' && state.proxyWs?.readyState === WebSocket.OPEN) {
    clearPcmPlaybackQueue();
    cancelGeminiSpeech();
    state.geminiSpeechQueue.clear();
    try {
      sendModelEvent({ event_type: 'interaction.cancel' });
      logEvent('model', '→ [Gemini WS] 手动发送 interaction.cancel 并清空本地播音队列');
    } catch (err) { logEvent('err', err.message); }
    return;
  }
  if (state.activeProvider === 'openai-live' && state.proxyWs?.readyState === WebSocket.OPEN) {
    clearPcmPlaybackQueue();
    try {
      sendModelEvent({
        type: 'session.thinking.append',
        delegation_id: null,
        content: '用户刚刚手动打断了当前播报，请立刻停止刚才的话题并听用户继续说。',
      });
      logEvent('model', '→ [GPT-Live WS] 已清空本地播音队列并发送打断提示');
    } catch (err) { logEvent('err', err.message); }
    return;
  }
  if (state.eventChannel?.readyState !== 'open') return;
  try {
    sendModelEvent({ event_id: `evt_${crypto.randomUUID().slice(0, 12)}`, type: 'response.cancel' });
    logEvent('model', '→ 手动发送 response.cancel');
  } catch (err) {
    logEvent('err', err.message);
  }
}

function connectSse() {
  if (state.sse) state.sse.close();
  const q = state.activeSessionId ? `?sessionId=${encodeURIComponent(state.activeSessionId)}` : '';
  const es = new EventSource(`/api/live/events${q}`);
  state.sse = es;
  es.addEventListener('hello', (ev) => {
    try {
      const info = JSON.parse(ev.data);
      if (state.bootId && info.bootId && info.bootId !== state.bootId) {
        const banner = $('stale-banner');
        if (banner) banner.hidden = false;
        logEvent('err', `检测到 ${location.host} 后端已重启 (${state.bootId} → ${info.bootId})，请刷新页面加载新版前端`);
      } else if (!state.bootId && info.bootId) {
        state.bootId = info.bootId;
      }
      if (info.sessionExpired) {
        const banner = $('stale-banner');
        if (banner) banner.hidden = false;
      }
    } catch { /* ignore */ }
  });
  es.addEventListener('tasks', (ev) => {
    if (es !== state.sse) return;
    try {
      state.tasks = JSON.parse(ev.data);
      updateTasksUI();
      notifyParentLab('pa-live-sync');
    } catch { /* ignore */ }
  });
  es.addEventListener('global_busy', (ev) => {
    try { renderGlobalBusyBanner(JSON.parse(ev.data)); } catch { /* ignore */ }
  });
  es.addEventListener('sessions_dirty', () => {
    void refreshSessionsListOnly();
  });
  es.addEventListener('draft', (ev) => {
    try { renderDraftCard(JSON.parse(ev.data)); } catch { /* ignore */ }
  });
  es.addEventListener('live', (ev) => {
    let item;
    try { item = JSON.parse(ev.data); } catch { return; }
    if (es !== state.sse) return;
    if (item.sessionId && state.activeSessionId && item.sessionId !== state.activeSessionId) {
      void refreshSessionsListOnly();
      return;
    }
    if (state.deliveries.has(item.id)) return;
    if (item.localOnly) delete item.images;
    logEvent('pa', `PA 事件 [${item.kind}] ${item.title}`, item);
    if (item.kind === 'task_started') state.lastDispatchedMsgAt = Date.now();
    notifyParentLab('pa-live-sync');
    if (state.activeProvider !== 'gemini-live') trackResult(item);
    const msgEl = appendMessage('system', item.title, item.detail);
    if (item.nearbyCard) attachNearbyCard(msgEl, item.nearbyCard);
    if (Array.isArray(item.images) && item.images.length) attachEvidenceGallery(msgEl, item.images);
    // 同步进入当前事件上下文，确保切模型立刻继承最新 PA 后台完整回复
    state.messages.push({
      id: item.id,
      sessionId: state.activeSessionId,
      at: item.at || new Date().toISOString(),
      role: 'system',
      label: item.title,
      text: item.detail,
      localOnly: item.localOnly,
      ...(Array.isArray(item.images) && item.images.length ? { images: item.images } : {}),
      ...(item.nearbyCard ? { nearbyCard: item.nearbyCard } : {}),
    });
    if (state.messages.length > 150) state.messages.shift();
    if (state.activeProvider === 'gemini-live') {
      geminiNotification(item);
      void refreshDebugSnapshot();
      return;
    }
    if (item.announce && (state.active || state.activeProvider !== 'openai-live')) {
      const imgHint = Array.isArray(item.images) && item.images.length
        ? `（同时已在页面贴出 ${item.images.length} 张关键截图：${item.images.map((i) => i.label).join('、')}，可顺口提醒用户看图）`
        : '';
      // Supersede older progress heartbeats for the same task so heartbeats never pile up or outlive completion.
      if (item.taskId) {
        state.pendingAnnouncements = state.pendingAnnouncements.filter(
          (queued) => !(queued.kind === 'task_progress' && queued.taskId === item.taskId),
        );
      }
      state.pendingAnnouncements.push({ ...item, detail: `${item.detail}${imgHint}` });
      if (state.pendingAnnouncements.length > (state.activeProvider === 'openai-live' ? 40 : 5)) state.pendingAnnouncements.shift();
      state.pendingAnnounce = true;
      flushPendingAnnouncement();
    }
    void refreshDebugSnapshot();
  });
}

async function refreshDebugSnapshot() {
  if (!document.body.classList.contains('debug-on')) return;
  try {
    const q = state.activeSessionId ? `?sessionId=${encodeURIComponent(state.activeSessionId)}` : '';
    const res = await fetch(`/api/live/debug${q}`);
    if (!res.ok) return;
    const dbg = await res.json();
    if (!state.lastTurnId && Array.isArray(dbg.traces) && dbg.traces.length) {
      state.lastTurnId = dbg.traces[dbg.traces.length - 1].turnId || null;
    }
    $('backend-runtime').textContent = JSON.stringify({
      at: dbg.at,
      activeSessionId: state.activeSessionId,
      shortCode: currentSessionShortCode(),
      lastTurnId: state.lastTurnId,
      credentials: dbg.credentials,
      runtime: dbg.runtime,
      sseClients: dbg.sseClients,
    }, null, 2);
    $('backend-audit').textContent = JSON.stringify({
      traces: dbg.traces,
      sdpHistory: dbg.sdpHistory,
      sidecarHistory: dbg.sidecarHistory,
      toolHistory: dbg.toolHistory,
    }, null, 2);
  } catch { /* ignore */ }
}

async function loadConfig() {
  const urlSid = state.activeSessionId || new URLSearchParams(location.search).get('session') || '';
  const q = urlSid ? `?sessionId=${encodeURIComponent(urlSid)}` : '';
  const res = await fetch(`/api/live/config${q}`);
  const cfg = await res.json();
  state.config = cfg;
  if (cfg.bootId) state.bootId = cfg.bootId;
  state.sessions = cfg.sessions || [];
  state.activeSessionId = cfg.activeSessionId || null;
  state.messages = cfg.messages || [];
  state.tasks = cfg.tasks || [];
  renderSessionSelector();
  renderSessionTranscript(state.messages);
  updateTasksUI();
  updateRuntimePills(cfg.runtime);
  void refreshMobileLink();
  renderDraftCard(cfg.draft);
  renderGlobalBusyBanner(cfg.globalBusy);

  const pSel = $('provider-select');
  const prevProvider = pSel.value;
  pSel.innerHTML = cfg.providers.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.label)}</option>`).join('');
  if (prevProvider && cfg.providers.some((p) => p.id === prevProvider)) pSel.value = prevProvider;
  else if (cfg.defaultProvider && cfg.providers.some((p) => p.id === cfg.defaultProvider)) pSel.value = cfg.defaultProvider;
  const embedPSel = $('embed-provider');
  const embedVSel = $('embed-voice');
  if (embedPSel) {
    embedPSel.innerHTML = cfg.providers.map((p) => {
      const short = p.id === 'openai-live' ? 'GPT-Live 1.2' : p.id === 'gemini-live' ? 'Gemini Live' : p.id === 'bailian-webrtc' ? '百炼 Qwen-Omni' : p.label;
      return `<option value="${escapeHtml(p.id)}">${escapeHtml(short)}${p.ready ? '' : ' (未配)'}</option>`;
    }).join('');
    embedPSel.value = pSel.value;
  }
  const syncProvider = () => {
    const cur = cfg.providers.find((p) => p.id === pSel.value) || cfg.providers[0];
    if (embedPSel && embedPSel.value !== pSel.value) embedPSel.value = pSel.value;
    $('model-select').innerHTML = (cur.models || []).map((m) => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`).join('');
    if (cur.defaultModel) $('model-select').value = cur.defaultModel;
    $('vad-select').innerHTML = (cur.vadModes || ['semantic_vad_ec', 'semantic_vad', 'server_vad']).map((v) => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join('');
    $('voice-select').innerHTML = (cur.voices || ['Tina']).map((v) => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join('');
    if (embedVSel) {
      embedVSel.innerHTML = $('voice-select').innerHTML;
      embedVSel.value = $('voice-select').value;
    }
    const box = $('cred-status');
    if (cur.ready) {
      box.className = 'notice';
      box.textContent = `凭证就绪：${cur.region} · ${cur.workspaceMasked}（Key: ${cur.keySource}）`;
    } else {
      box.className = 'notice warn';
      box.textContent = cur.missingHint || '当前 Provider 尚未配置凭证';
    }
  };
  pSel.onchange = syncProvider;
  syncProvider();
  syncEmbedVoiceUI();

  $('hot-context').textContent = cfg.hotContext?.summaryPrompt || '无热记忆';
  void refreshDebugSnapshot();
}

function exportJsonl() {
  const text = state.logs.map((r) => JSON.stringify(r)).join('\n') + '\n';
  const blob = new Blob([text], { type: 'application/x-ndjson' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `pa-live-debug-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`;
  a.click();
  URL.revokeObjectURL(a.href);
}

$('debug-toggle').addEventListener('change', (e) => applyDebugMode(e.target.checked));
$('vad-silence').addEventListener('input', (e) => {
  $('vad-silence-val').textContent = `${e.target.value}ms`;
});
$('vad-silence').addEventListener('change', () => {
  if (state.active && state.modelReady && state.activeProvider === 'bailian-webrtc') {
    try { pushSessionUpdate(); } catch (err) { logEvent('err', err.message); }
  }
});
$('ptt-toggle').addEventListener('change', (e) => {
  state.pttMode = e.target.checked;
  state.pttHolding = false;
  $('btn-ptt').hidden = !state.pttMode;
  $('btn-ptt').disabled = !(state.pttMode && state.active);
  syncMicTrackEnabled();
});
$('btn-ptt').addEventListener('pointerdown', (e) => { e.preventDefault(); setPttHolding(true); });
$('btn-ptt').addEventListener('pointerup', () => setPttHolding(false));
$('btn-ptt').addEventListener('pointerleave', () => setPttHolding(false));
window.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && state.pttMode && state.active && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || '')) {
    e.preventDefault();
    setPttHolding(true);
  }
});
window.addEventListener('keyup', (e) => {
  if (e.code === 'Space' && state.pttMode && state.active) {
    e.preventDefault();
    setPttHolding(false);
  }
});
$('btn-draft-dispatch').addEventListener('click', async () => {
  const res = await fetch('/api/live/draft', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: state.activeSessionId, action: 'dispatch' }),
  });
  const data = await res.json();
  logEvent('pa', '手动确认派发旁路草稿', data);
  renderDraftCard(null);
  void refreshDebugSnapshot();
});
$('btn-draft-clear').addEventListener('click', async () => {
  await fetch('/api/live/draft', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: state.activeSessionId, action: 'clear' }),
  });
  renderDraftCard(null);
});
$('btn-reload-page')?.addEventListener('click', () => location.reload());
$('session-select').addEventListener('change', (e) => { void switchSession(e.target.value); });
$('btn-copy-session-trace').addEventListener('click', (e) => {
  const code = currentSessionShortCode();
  void copyTextWithFeedback(code, e.currentTarget, `已复制 ${code}`);
});
$('btn-copy-diag').addEventListener('click', (e) => {
  const line = `[PA-LIVE] ${currentSessionShortCode()}${state.lastTurnId ? ` ${state.lastTurnId}` : ''} provider=${state.activeProvider}`;
  void copyTextWithFeedback(line, e.currentTarget, '已复制诊断码');
});
$('btn-new-session').addEventListener('click', () => { void createNewSession(); });
$('btn-rename-session').addEventListener('click', () => { void renameCurrentSession(); });
$('btn-delete-session').addEventListener('click', () => { void deleteCurrentSession(); });
$('btn-start').addEventListener('click', startCall);
$('btn-stop').addEventListener('click', () => stopCall(false));
$('btn-mute').addEventListener('click', toggleMute);
$('btn-cancel-reply').addEventListener('click', manualCancelReply);
$('btn-refresh-config').addEventListener('click', loadConfig);
$('btn-refresh-debug').addEventListener('click', refreshDebugSnapshot);
$('btn-export-log').addEventListener('click', exportJsonl);
$('btn-clear-log').addEventListener('click', () => { state.logs = []; $('event-log').innerHTML = ''; });

$('embed-provider')?.addEventListener('change', (e) => {
  const next = e.target.value;
  if ($('provider-select').value === next) return;
  $('provider-select').value = next;
  $('provider-select').dispatchEvent(new Event('change'));
  if (state.active) {
    stopCall(false);
    void startCall();
  }
});
$('embed-voice')?.addEventListener('change', (e) => {
  $('voice-select').value = e.target.value;
  if (state.active) {
    stopCall(false);
    void startCall();
  }
});
$('embed-settings-btn')?.addEventListener('click', (e) => {
  const open = !document.body.classList.contains('embed-settings-open');
  document.body.classList.toggle('embed-settings-open', open);
  e.currentTarget.setAttribute('aria-pressed', String(open));
});
$('embed-mute')?.addEventListener('click', toggleMute);
$('embed-primary')?.addEventListener('click', () => {
  if (state.active) manualCancelReply();
  else void startCall();
});
$('embed-close')?.addEventListener('click', () => {
  if (state.active) stopCall(false);
  notifyParentLab('pa-live-sync');
  notifyParentLab('pa-live-close');
});
window.addEventListener('pagehide', () => {
  if (state.active) stopCall(false);
});

document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    const id = tab.dataset.tab;
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
    document.querySelectorAll('.tab-pane').forEach((p) => p.classList.toggle('active', p.dataset.pane === id));
    if (id === 'backend') void refreshDebugSnapshot();
  });
});

document.querySelectorAll('.chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    state.filter = chip.dataset.filter;
    document.querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === chip));
    rerenderLogs();
  });
});
$('show-deltas-toggle').addEventListener('change', (e) => {
  state.showDeltas = e.target.checked;
  rerenderLogs();
});

const urlDebug = new URLSearchParams(location.search).get('debug');
const savedDebug = (() => { try { return localStorage.getItem('pa_live_debug'); } catch { return null; } })();
applyDebugMode(isEmbedMode ? urlDebug === '1' : (urlDebug !== null ? urlDebug !== '0' : savedDebug !== '0'));

document.addEventListener('visibilitychange', refreshMobileLink);
setInterval(refreshMobileLink, 15000);
loadConfig()
  .then(() => {
    connectSse();
    syncEmbedVoiceUI();
    if (autoStartCall && !state.active) void startCall();
  })
  .catch((err) => logEvent('err', `初始化失败：${err.message}`));
