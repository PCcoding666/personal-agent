// The main chat and the cross-conversation inbox use the same server task identities.
// Only user-facing, projected fields are read here; controls use the originating session.
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});
const terminal = new Set(['done', 'failed', 'blocked', 'incomplete', 'cancelled', 'rejected', 'stopped', 'stop_pending', 'interrupted', 'unknown']);

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function label(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function timestamp(value) {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? dateFormat.format(ms) : '';
}

// A changed task state only replaces the parts that changed. In particular the answer
// form survives busy polling; it is discarded when the question token or session changes.
function updateSlot(node, signature, build) {
  if (node.slotSignature === signature) return;
  node.replaceChildren(...build());
  node.slotSignature = signature;
  node.hidden = !node.hasChildNodes();
}

function button(text, activate, className) {
  const b = element('button', className, text);
  b.type = 'button';
  b.addEventListener('click', () => activate(b));
  return b;
}

// Only emphasis and inline code. Never parse model output as HTML, links or image URLs.
function prose(className, text) {
  const node = element('div', className);
  const value = String(text ?? '');
  let start = 0;
  for (const match of value.matchAll(/\*\*([^*\n]+)\*\*|`([^`\n]+)`/g)) {
    node.append(value.slice(start, match.index), element(match[1] ? 'strong' : 'code', '', match[1] || match[2]));
    start = match.index + match[0].length;
  }
  node.append(value.slice(start));
  return node;
}

function command(control, taskId) {
  control.dataset.commandTask = taskId;
  return control;
}

// Leave matching elements in place (including selection, keyboard focus and open details).
function syncRows(container, items, keyFor, build, update) {
  const before = new Map([...container.children].map(node => [node.dataset.key, node]));
  const keys = new Set(items.map(keyFor));
  for (const [key, row] of before) if (!keys.has(key)) row.remove();
  let next = container.firstElementChild;
  for (const item of items) {
    const key = keyFor(item);
    const row = before.get(key) || build(item);
    row.dataset.key = key;
    update(row, item);
    if (row !== next) {
      if (row.parentNode === container && container.moveBefore) container.moveBefore(row, next);
      else container.insertBefore(row, next);
    }
    next = row.nextElementSibling;
  }
}

function evidenceGalleryNode(items) {
  const wrap = element('div', 'task-evidence-gallery');
  for (const item of items) {
    const link = element('a', 'task-evidence-item');
    link.href = item.url;
    link.target = '_blank';
    link.rel = 'noopener';
    const img = element('img', 'task-evidence-img');
    img.src = item.url;
    img.alt = item.label || '页面截图';
    img.loading = 'lazy';
    const cap = element('span', 'task-evidence-cap', item.label || '页面截图');
    link.append(img, cap);
    wrap.append(link);
  }
  return wrap;
}

function showEmpty(container, className, text) {
  if (container.childElementCount === 1 && container.firstElementChild.classList.contains(className)) return;
  container.replaceChildren(element('p', className, text));
}

function nearbyResult(message, writable, send) {
  const { query, candidates } = message.nearbyCard;
  const section = element('section', 'nearby-card');
  section.setAttribute('aria-label', '附近餐厅结果');
  const heading = element('div', 'nearby-heading');
  heading.append(element('small', '', `美团 · ${candidates.length} 家门店`), element('h3', '', `附近的${query}`));
  const list = element('ol', 'nearby-list');
  for (const [i, candidate] of candidates.entries()) {
    const row = element('li');
    const content = element('div');
    content.append(element('strong', '', candidate.name));
    const metrics = [['距离', candidate.distance], ['人均', candidate.price], ['评分', candidate.rating]]
      .filter(([, value]) => value).map(([name, value]) => `${name} ${value}`).join(' · ');
    if (metrics) content.append(element('div', 'nearby-metrics', metrics));
    row.append(content);
    if (writable && message.canSelectNearby && !message.imported && message.taskId) {
      const b = button('查排队', control => send(control, 'chat', {
        nearbySelection: {taskId: message.taskId, index: i + 1}, clientId: crypto.randomUUID(),
      }));
      b.setAttribute('aria-label', `查第 ${i + 1} 家 ${candidate.name} 的排队情况`);
      row.append(command(b, message.taskId));
    }
    list.append(row);
  }
  section.append(heading, list);
  return section;
}

function taskNode() {
  const row = element('article', 'task-card');
  row.tabIndex = -1;
  const header = element('div', 'task-head');
  const title = element('h3', 'task-title');
  const state = element('span', 'task-state');
  state.setAttribute('aria-live', 'polite');
  header.append(title, state);
  const meta = element('div', 'task-label');
  const progress = element('div', 'task-step');
  const body = element('div', 'task-body');
  const input = element('div', 'task-controls');
  const actions = element('div', 'task-actions');
  row.append(meta, header, progress, body, input, actions);
  row.parts = {title, state, meta, progress, body, input, actions};
  return row;
}

// 失败、未完成的任务可以重试或换一种方式；被拦下的只能改了指令再发。选项由服务端按规则和权限给出。
export function followUpButtons(entry, send, onEdit) {
  const buttons = (entry.followUps || []).map(option => {
    const b = button(option.label, control => send(control, 'followup', {taskId: entry.task.id, path: option.path}),
      option.path === 'retry' ? 'task-retry primary' : 'task-alt');
    if (option.slower) b.title = '比原来的方式慢一些';
    return command(b, entry.task.id);
  });
  if (entry.instruction) buttons.push(button('改一下再发', () => onEdit(entry.instruction), 'task-edit'));
  return buttons;
}

export function formatTaskStepLine(task, {names, why, stateText, prompt}) {
  const step = task.step && (names[task.step.name] || task.step.name);
  let progress = '';
  if (task.state === 'queued' || task.state === 'waiting_user') {
    progress = why[task.waitReason] || step || '';
  } else if (task.state === 'running' || task.state === 'stopping' || task.state === 'routing' || task.state === 'waiting_event') {
    const detail = typeof task.progress === 'string' ? task.progress.trim() : '';
    const hasStepInDetail = /第\s*\d+(?:\s*\/\s*\d+)?\s*步/.test(detail);
    const count = Number.isInteger(task.stepCount) && task.stepCount > 0 && !hasStepInDetail ? `第 ${task.stepCount} 步` : '';
    const phase = step && (step !== '执行任务' || (!count && !detail)) ? step : '';
    const pieces = [];
    for (const piece of [count, detail, phase]) {
      if (!piece) continue;
      if (pieces.length) {
        const last = pieces[pieces.length - 1];
        if (last === piece || last.includes(piece)) continue;
        if (piece.includes(last)) { pieces[pieces.length - 1] = piece; continue; }
      }
      pieces.push(piece);
    }
    progress = pieces.join(' · ');
  }
  return progress && progress !== stateText && progress !== prompt ? progress : '';
}

// Use the server's current wait projection only. An earlier message can still have a
// preview URL after revocation, a new approval or a private handoff.
function waitImage(path, alt, approval) {
  if (!/^\/api\/lab\/evidence\/\d{4}-\d{2}-\d{2}T[\dTZ.-]+-[a-f0-9]{8}\/(?:final|\d{3}-[a-z-]+)\.png$/.test(path)) return null;
  const link = element('a', approval ? 'wait-thumb approval-preview' : 'wait-thumb');
  link.href = path;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  const image = element('img');
  image.alt = alt;
  image.src = path;
  link.append(image);
  return link;
}

function contextChips(task) {
  const bar = element('div', 'wait-context');
  const visited = (task.visitedApps || []).filter(a => a !== task.pausedApp);
  if (task.pausedApp) bar.append(element('span', 'wait-chip wait-chip--app', task.pausedApp));
  if (task.pausedBarrier) bar.append(element('span', 'wait-chip', task.pausedBarrier));
  if (visited.length) bar.append(element('span', 'wait-chip', '已查看 ' + visited.join('、')));
  if (task.remainingApps?.length) bar.append(element('span', 'wait-chip', '待查 ' + task.remainingApps.join('、')));
  return bar;
}

const waitKey = task => JSON.stringify([task.id, task.approvalId || task.waitToken]);
const decisionLabels = {
  '加入购物车': ['不加了', '只加入购物车，不结算、不提交订单、不付款。'],
  '停在结算确认页': ['不继续', '只打开结算确认页，不提交订单、不付款。'],
  '提交免付费预订': ['不预订', '会提交免付费预订。遇到定金或付费立即停止。'],
};

// An approval is a pair of explicit actions. It has no default, form submit or numeric shortcut.
function decision(card, task, approval, send, sync, now) {
  const action = task.actionLabel;
  const [no, scope] = Object.hasOwn(decisionLabels, action) ? decisionLabels[action] : ['拒绝', approval.summary];
  const prompt = task.requiresPreview ? task.previewSummary : task.waitPrompt || scope;
  const expires = Date.parse(approval.expiresAt);
  const time = timestamp(approval.expiresAt);
  const captured = timestamp(task.capturedAt);
  const media = waitImage(task.waitImage, '本次预览，打开大图核对', true);
  const img = media?.querySelector('img');
  const status = element('p', 'approval-status');
  status.setAttribute('role', 'status');
  if (prompt) card.append(prose('task-result approval-object', prompt));
  if (scope && scope !== prompt) card.append(prose('approval-scope', scope));
  if (media) card.append(media);
  card.append(element('div', 'approval-time', [media && captured && '预览于 ' + captured, time && '有效至 ' + time].filter(Boolean).join(' · ')), status);

  const actions = element('div', 'approval-actions');
  const decide = (control, approve) => {
    sync();
    if (!control.disabled) return send(control, 'approval', {approvalId: approval.id, approve});
  };
  const reject = command(button(no, b => decide(b, false), 'approval-reject'), task.id);
  const approve = command(button(action || '仅同意本次', b => decide(b, true), 'primary approval-approve'), task.id);
  // A held Enter key from the preceding composer or keyboard navigation must not authorize a write.
  approve.addEventListener('keydown', e => { if (e.key === 'Enter' || e.repeat) e.preventDefault(); });
  actions.append(reject, approve);
  card.append(actions);
  let imageState = img ? 'loading' : 'missing';
  if (img) {
    img.decode().then(() => {
      imageState = img.naturalWidth > 1 && img.naturalHeight > 1 ? 'ready' : 'missing';
    }, () => { imageState = 'missing'; }).then(() => {
      media.hidden = imageState !== 'ready';
      sync();
    });
  }

  card.updateState = (fresh, busy) => {
    const expired = !time || now() >= expires;
    const unavailable = task.requiresPreview && (!action || !prompt || imageState !== 'ready');
    reject.disabled = !fresh || busy || expired;
    approve.disabled = reject.disabled || unavailable;
    const notice = expired ? '本次授权已失效，请重新核对。'
      : !fresh ? '尚未同步，重新连接后再决定。'
      : busy ? '正在核对提交结果…'
      : imageState === 'loading' ? '正在读取本次预览…'
      : unavailable ? '无法核对本次预览，已暂停写入。请重新核对后再决定。'
      : media && imageState === 'missing' ? '本次画面无法显示。' : '';
    label(status, notice);
    status.hidden = !notice;
  };
  return expires;
}

function question(card, task, send, sync) {
  if (task.waitPrompt) card.append(prose('task-result', task.waitPrompt));
  const media = waitImage(task.waitImage, '暂停时的手机画面，打开大图核对', false);
  if (media) card.append(media);
  const form = element('form', 'task-answer');
  const options = element('div', 'inquiry-options');
  const input = element('textarea', 'inquiry-custom-input');
  input.rows = 2;
  input.maxLength = 6000;
  input.placeholder = '回复这项任务…';
  input.setAttribute('aria-label', '补充给' + task.title);
  const submit = element('button', 'primary inquiry-submit', '提交回复');
  submit.type = 'submit';
  const choices = (task.waitChoices || []).map(text => ({label: text, text}));
  const manual = ['manual_takeover', 'human_verification'].includes(task.waitReason);
  const onlyChoices = manual || (task.waitReason === 'registration_choice' && choices.length > 0);
  if (manual) {
    submit.textContent = task.waitReason === 'manual_takeover' ? '我已操作完，继续这项任务' : '我已完成验证，继续这项任务';
  }
  for (const [index, choice] of choices.entries()) {
    const row = element('label', 'inquiry-option');
    const radio = element('input');
    radio.type = 'radio';
    radio.name = 'reply';
    radio.value = choice.text;
    radio.addEventListener('change', () => { input.value = ''; sync(); });
    row.append(radio, String(index + 1) + '. ' + choice.label);
    options.append(row);
  }
  const reply = () => manual ? '好了' : options.querySelector(':checked')?.value || input.value.trim();
  input.addEventListener('input', () => {
    const selected = options.querySelector(':checked');
    if (selected) selected.checked = false;
    sync();
  });
  if (choices.length) form.append(options);
  if (!onlyChoices) form.append(input);
  form.append(submit);
  form.addEventListener('keydown', e => {
    if (e.isComposing || e.keyCode === 229 || e.repeat || e.altKey) return;
    if (e.target === input) {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); form.requestSubmit(); }
    } else if (!e.metaKey && !e.ctrlKey && /^[1-9]$/.test(e.key)) {
      const option = options.children[Number(e.key) - 1]?.firstElementChild;
      if (option) { e.preventDefault(); option.focus(); option.click(); }
    }
  });
  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (!reply() || submit.disabled) return;
    const sent = await send(submit, 'answer', {taskId: task.id, waitToken: task.waitToken, text: reply()});
    if (sent) form.reset();
    sync();
  });
  const note = element('p', 'approval-status');
  note.setAttribute('role', 'status');
  card.append(form, note);
  card.updateState = (fresh, busy) => {
    submit.disabled = !fresh || busy || !reply();
    for (const control of form.querySelectorAll('input,textarea')) control.disabled = busy;
    label(note, !fresh ? '已离线，恢复连接后再提交。' : busy ? '正在提交…' : '');
    note.hidden = !note.textContent;
  };
}


export function createConversation({messages, inbox, inquiryDock, onOpenTask, onDetails, onAction, onCancelTask,
  onRecheck, onEdit, onError, status, names, why, isFresh = () => true}) {
  let sessionId, viewer, selected, collapsed = false, fresh = false, expiresTimer, offset = 0;
  let waits = [];
  const busy = new Set();
  const forms = new Map();
  const now = () => Date.now() + offset;
  const writable = () => viewer?.role !== 'guest' || Boolean(viewer.perms?.task);
  const admin = () => viewer?.role === 'admin';
  const online = () => fresh && isFresh();

  function sync() {
    const connected = online();
    // Include alternate entry points in the detail drawer and today's task list.
    for (const control of document.querySelectorAll('[data-command-task]')) {
      control.disabled = !connected || busy.has(control.dataset.commandTask);
    }
    const active = inquiryDock?.querySelector('.inquiry-card');
    if (active) active.updateState(connected, busy.has(active.dataset.taskId));
  }

  function scopedSend(origin) {
    return async (control, action, data) => {
      const id = control.dataset.commandTask || data.taskId || data.nearbySelection?.taskId;
      if (!online() || !writable() || origin !== sessionId || control.disabled || !control.isConnected || busy.has(id)) return false;
      busy.add(id);
      sync();
      try {
        if (action === 'inbox-cancel') await onCancelTask(id);
        else if (action === 'check-stop') await onRecheck(id);
        else await onAction(origin, action, data);
        return true;
      } catch (err) {
        if (origin === sessionId) {
          if (err.privateInput || /私密填写/.test(err.message)) control.form?.reset();
          if (err instanceof TypeError || /超时/.test(err.message) || err.unknown) {
            fresh = false;
            onError(Error('暂时无法确认结果，正在同步。请勿重复提交。'));
          } else onError(err);
        }
        return false;
      } finally {
        busy.delete(id);
        sync();
      }
    };
  }

  function attachmentGallery(attachments) {
    const wrap = element('div', 'msg-attachments');
    for (const att of attachments) {
      if (att.isImage && typeof att.url === 'string' && att.url.startsWith('/api/lab/uploads/')) {
        const link = element('a', 'msg-attach-img');
        link.href = att.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        const img = element('img');
        img.src = att.url;
        img.alt = att.name || '上传图片';
        img.loading = 'lazy';
        link.append(img);
        wrap.append(link);
      } else if (typeof att.url === 'string' && att.url.startsWith('/api/lab/uploads/')) {
        const link = element('a', 'msg-attach-file');
        link.href = att.url;
        link.download = att.name || 'attachment';
        link.append(element('span', '', att.name || '附件'));
        wrap.append(link);
      }
    }
    return wrap;
  }

  function showMessage(row, message) {
    const canSelect = writable() && !message.imported;
    updateSlot(row, JSON.stringify([message, canSelect]), () => {
      row.className = ['msg', message.role === 'user' ? 'user' : '', message.imported ? 'imported' : ''].filter(Boolean).join(' ');
      const caption = [message.role === 'user' ? '你' : 'PA', timestamp(message.at), message.imported && '微信历史 · 操作请回微信'].filter(Boolean).join(' · ');
      const body = message.nearbyCard ? nearbyResult(message, canSelect, scopedSend(sessionId))
        : message.role === 'user' ? element('div', 'message-text', message.text) : prose('message-text', message.text);
      const nodes = [element('div', 'who', caption)];
      if (Array.isArray(message.attachments) && message.attachments.length) nodes.push(attachmentGallery(message.attachments));
      nodes.push(body);
      if (message.status==='expired') nodes.push(element('p','sub','这条指示已过期，未自动重发。请先核对记录，再决定是否重新发送。'));
      return nodes;
    });
  }

function liveCallFeedNode(liveCall) {
  const wrap = element('section', 'live-call-feed');
  wrap.setAttribute('aria-label', '实时通话字幕');
  const head = element('div', 'live-call-head');
  const badge = element('span', 'live-call-status');
  badge.append(element('span', 'live-call-dot'), element('strong', '', liveCall.statusText || '通话中'));
  const targetText = [liveCall.callee, liveCall.phone].filter(Boolean).join(' · ');
  head.append(badge);
  if (targetText) head.append(element('span', 'live-call-target', targetText));
  if (Array.isArray(liveCall.dtmfSent) && liveCall.dtmfSent.length) {
    head.append(element('span', 'live-call-dtmf', '已按键：' + liveCall.dtmfSent.join('、')));
  }
  const list = element('div', 'live-call-lines');
  const lines = Array.isArray(liveCall.lines) ? liveCall.lines : [];
  if (lines.length) {
    for (const item of lines) {
      const row = element('div', 'live-call-line role-' + (item.role || 'system'));
      const tag = item.role === 'ai' ? 'AI' : item.role === 'callee' ? '对方' : '系统';
      row.append(
        element('span', 'live-call-clock', '[' + (item.clock || '00:00') + ']'),
        element('span', 'live-call-role', tag + '：'),
        element('span', 'live-call-text', item.text || ''),
      );
      list.append(row);
    }
  } else {
    list.append(element('div', 'live-call-empty', liveCall.state === 'dialing' ? '正在拨号，等待对方接听…' : '已接通，等待对方开口…'));
  }
  wrap.append(head, list);
  queueMicrotask(() => { list.scrollTop = list.scrollHeight; });
  return wrap;
}

  function showTask(row, entry, waiting, followUp) {
    const task = entry.task;
    const hasTask = entry.kind === 'task';
    const local = hasTask && !entry.imported && task.sessionId === sessionId && writable();
    const rich = task.state === 'done' && entry.messages?.findLast(m => m.taskId === task.id && m.nearbyCard);
    const liveCall = !terminal.has(task.state) && task.liveCall ? task.liveCall : null;
    const prompt = task.waitPrompt;
    const stateText = liveCall?.statusText || (task.queuePosition ? '排队第 ' + task.queuePosition + ' 位' : status[task.state] || task.state);
    const parts = row.parts;
    const send = scopedSend(sessionId);
    row.dataset.taskId = hasTask ? task.id : '';
    row.dataset.state = task.state;
    if (!waiting) row.removeAttribute('data-inquiry');
    label(parts.title, hasTask ? task.title || '任务' : '处理这条指示');
    label(parts.state, stateText);
    label(parts.meta, [entry.imported ? '历史任务' : 'PA', timestamp(task.startedAt)].filter(Boolean).join(' · '));
    label(parts.progress, waiting ? '' : formatTaskStepLine(task, {names, why, stateText, prompt}));
    parts.progress.hidden = !parts.progress.textContent;

    const pending = task.state === 'waiting_user' && !waiting;
    const delegated = pending && !admin() && !entry.imported && (task.approvalId || task.waitingFor === 'question');
    const expired = pending && task.waitingFor?.startsWith('approval:') && !task.approvalId;
    const text = terminal.has(task.state) ? task.result
      : expired ? '本次授权已失效，请重新核对。'
      : delegated ? '这一步需要由管理员处理。'
      : pending ? prompt : '';
    const gallery = Array.isArray(task.evidenceGallery) ? task.evidenceGallery : [];
    updateSlot(parts.body, JSON.stringify([rich, local, text, pending, task.pausedApp, task.pausedBarrier, task.visitedApps, task.remainingApps, followUp, gallery, liveCall]), () => {
      const nodes = [];
      if (followUp) nodes.push(element('p', 'task-followup', '已收到补充，是否采纳请核对结果。'));
      if (pending) nodes.push(contextChips(task));
      if (liveCall) nodes.push(liveCallFeedNode(liveCall));
      if (rich) nodes.push(nearbyResult(rich, local && !rich.imported, send));
      else if (text) nodes.push(prose('task-result', text));
      if (gallery.length) nodes.push(evidenceGalleryNode(gallery));
      return nodes;
    });
    updateSlot(parts.input, JSON.stringify([waiting, task.id]), () => waiting
      ? [button('处理这项任务', () => openInquiry(task.id), 'task-open-inquiry')] : []);
    const canCancel = local && entry.canCancel;
    const canCheck = local && task.state === 'stop_pending' && task.canCheckStop && onRecheck;
    const followUps = local ? entry.followUps || [] : [];
    const instruction = local ? entry.instruction : undefined;
    updateSlot(parts.actions, JSON.stringify([hasTask && task.id, canCancel, !!canCheck, followUps, instruction, admin()]), () => {
      if (!hasTask) return [];
      const actions = followUpButtons({task, followUps, instruction}, send, onEdit);
      if (canCheck) actions.push(command(button('核实停止状态', b => send(b, 'check-stop', {taskId:task.id}), 'task-recheck'), task.id));
      if (admin()) actions.push(button('执行详情', () => onDetails(task.id), 'task-detail'));
      if (canCancel) actions.push(command(button(task.state === 'stop_pending' ? '重试挂断' : '取消任务', b => send(b, 'cancel', {taskId:task.id}), 'task-cancel'), task.id));
      return actions;
    });
  }

  function showInbox(items) {
    if (!items.length) {
      showEmpty(inbox, 'inbox-empty', '当前没有需要你处理的任务。');
      return;
    }
    const send = scopedSend(sessionId);
    syncRows(inbox, items, task => task.id, () => element('article', 'inbox-item'), (row, task) => {
      const origin = task.sessionId ? '对话' : {weixin:'微信', cli:'命令行', lab:'已移除的对话'}[task.source] || '其他来源';
      const prompt = task.pausedApp || task.actionLabel || why[task.waitReason] || (task.approvalId ? '待你决定' : '待你回复');
      const when = timestamp(task.waitingSince || task.updatedAt);
      const canCancelLocal = onCancelTask && writable() && !task.imported && !!task.sessionId && !!task.canCancel;
      const canDismissRemote = onCancelTask && admin() && !task.sessionId && !!task.canDismiss;
      updateSlot(row, JSON.stringify([task.title, task.sessionId, origin, prompt, when, canCancelLocal, canDismissRemote, admin()]), () => {
        const actions = element('div', 'inbox-actions');
        if (task.sessionId) actions.append(button('打开处理', () => onOpenTask(task.sessionId, task.id), 'inbox-go'));
        else if (admin()) {
          const link = element('a', 'inbox-go', '查看记录 ↗');
          link.href = '/tasks#' + encodeURIComponent(task.id);
          link.target = '_blank';
          link.rel = 'noopener';
          if (task.source === 'weixin') actions.append(element('span', 'sub', '请回微信处理'));
          actions.append(link);
        }
        if (canCancelLocal) actions.append(command(button('取消任务', b => send(b, 'inbox-cancel', {taskId: task.id}), 'task-cancel'), task.id));
        else if (canDismissRemote) actions.append(command(button('取消 / 忽略', b => send(b, 'inbox-cancel', {taskId: task.id}), 'task-cancel inbox-dismiss'), task.id));
        return [element('div', 'sub', [origin, when, prompt].filter(Boolean).join(' · ')), element('h3', '', task.title), actions];
      });
    });
  }

  function openInquiry(id) {
    const item = waits.find(w => w.entry.task.id === id);
    if (!item) return false;
    selected = item.key;
    collapsed = false;
    drawDock();
    inquiryDock.querySelector('.inquiry-card')?.focus({preventScroll:true});
    return true;
  }

  function collapseInquiry() {
    collapsed = true;
    drawDock();
  }

  function drawDock() {
    if (!inquiryDock) return;
    clearTimeout(expiresTimer);
    const at = waits.findIndex(w => w.key === selected);
    if (at < 0) {
      updateSlot(inquiryDock, 'empty', () => []);
      return;
    }
    const {entry, approval, key, path} = waits[at];
    const task = entry.task;
    const switcher = () => button('', () => {
      const current = waits.findIndex(w => w.key === selected);
      openInquiry(waits[(current + 1) % waits.length].entry.task.id);
    }, 'inquiry-switch');
    const signature = JSON.stringify([key, task.title, task.waitPrompt, task.waitChoices, task.waitReason, task.pausedApp,
      task.pausedBarrier, task.visitedApps, task.remainingApps, path, task.actionLabel, task.requiresPreview, task.previewSummary,
      task.capturedAt, approval?.summary, approval?.expiresAt]);
    updateSlot(inquiryDock, JSON.stringify([signature, collapsed]), () => {
      inquiryDock.scrollTop = 0;
      if (collapsed) {
        const bar = element('div', 'inquiry-collapsed');
        bar.append(element('strong', 'inquiry-title', '待处理 · ' + task.title));
        bar.append(switcher());
        bar.append(button('展开', () => openInquiry(task.id), 'inquiry-expand'));
        return [bar];
      }
      const card = element('section', 'inquiry-card');
      card.dataset.taskId = task.id;
      card.tabIndex = -1;
      const title = (approval ? '请核对 · ' : '补充给 ') + task.title;
      card.setAttribute('aria-label', title);
      const head = element('div', 'inquiry-head');
      head.append(element('h3', 'inquiry-title', title));
      head.append(switcher());
      const fold = () => {
        collapseInquiry();
        inquiryDock.querySelector('.inquiry-expand')?.focus();
      };
      head.append(button('收起', fold, 'inquiry-skip'));
      card.append(head, contextChips(task));
      card.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !event.isComposing && event.keyCode !== 229) {
          event.preventDefault();
          event.stopPropagation();
          fold();
        }
      });
      const send = scopedSend(sessionId);
      if (approval) card.expiry = decision(card, {...task, waitImage:path}, approval, send, sync, now);
      else {
        // Preserve only the same question's unsent reply, never transfer it to a new wait token.
        let reply = forms.get(key);
        if (!reply || reply.signature !== signature) {
          reply = element('div', 'inquiry-reply');
          reply.signature = signature;
          question(reply, {...task, waitImage:path}, send, sync);
          forms.set(key, reply);
        }
        card.append(reply);
        card.updateState = reply.updateState;
      }
      return [card];
    });
    const next = inquiryDock.querySelector('.inquiry-switch');
    next.hidden = waits.length < 2;
    label(next, '下一项 ' + (at + 1) + '/' + waits.length);
    const card = inquiryDock.querySelector('.inquiry-card');
    for (const item of messages.querySelectorAll('.task-open-inquiry')) {
      const row = item.closest('.task-card');
      item.hidden = row.dataset.taskId === card?.dataset.taskId;
      row.toggleAttribute('data-inquiry', item.hidden);
    }
    if (card?.expiry > now()) expiresTimer = setTimeout(sync, Math.min(card.expiry - now() + 1, 2147483647));
    sync();
  }

  function prepareDock(snapshot) {
    const canShow = (admin() || viewer?.perms?.screen) && !snapshot.phone?.screenBlocked && !snapshot.phone?.privateProfile;
    waits = [];
    if (inquiryDock && writable()) {
      for (const entry of snapshot.timeline) {
        const task = entry.task;
        if (entry.kind !== 'task' || entry.imported || task.sessionId !== sessionId || task.state !== 'waiting_user') continue;
        if (!admin() && task.taskKind !== 'mobile_task') continue;
        const approval = snapshot.approvals?.find(a => a.id === task.approvalId && a.taskId === task.id);
        if (task.approvalId ? !approval || task.canDecide === false : !entry.canAnswer || !task.waitToken) continue;
        waits.push({entry, approval, key:waitKey(task), path:canShow ? task.waitImage : undefined});
      }
    }
    for (const key of forms.keys()) if (!waits.some(item => item.key === key)) forms.delete(key);
    if (!waits.some(item => item.key === selected)) {
      selected = waits[0]?.key;
      const input = document.activeElement;
      collapsed = input?.id === 'input' && Boolean(input.value);
    }
  }

  function clear() {
    sessionId = selected = viewer = undefined;
    waits = [];
    forms.clear();
    messages.replaceChildren();
    inbox.replaceChildren();
    drawDock();
  }

  return {
    clear, collapseInquiry,
    setFresh(value) { fresh = value; sync(); },
    followUpButtons(entry) {
      if (!writable() || entry.imported || entry.task.sessionId !== sessionId) return [];
      const actions = followUpButtons(entry, scopedSend(sessionId), onEdit);
      for (const item of actions) if (item.dataset.commandTask) item.disabled = !online() || busy.has(entry.task.id);
      return actions;
    },
    render(snapshot) {
      const changed = sessionId !== snapshot.session.id;
      if (changed) clear();
      sessionId = snapshot.session.id;
      viewer = snapshot.viewer;
      fresh = isFresh();
      offset = (Date.parse(snapshot.system?.at) || Date.now()) - Date.now();
      const atBottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 100;
      const timeline = snapshot.timeline;
      prepareDock(snapshot);
      const pending = new Set(waits.map(w => w.entry.task.id));
      const handled = new Set();
      const supplemented = new Set();
      for (const {message} of timeline) {
        if (!message?.taskId || message.role !== 'user' || message.imported) continue;
        if (handled.has(message.taskId)) supplemented.add(message.taskId);
        handled.add(message.taskId);
      }
      if (timeline.length) {
        syncRows(messages, timeline, e => e.key, e => e.kind === 'message' ? element('div', 'msg') : taskNode(),
          (row, e) => e.kind === 'message' ? showMessage(row, e.message) : showTask(row, e, pending.has(e.task.id), supplemented.has(e.task.id)));
      } else showEmpty(messages, 'chat-empty', '告诉 PA 你想做什么。');
      drawDock();
      if (changed || atBottom) messages.scrollTop = messages.scrollHeight;
      showInbox(snapshot.inbox);
      sync();
    },
    focusTask(id) {
      if (openInquiry(id)) return true;
      const row = [...messages.children].find(el => el.dataset.taskId === id);
      if (!row) return false;
      row.scrollIntoView({block:'nearest'});
      row.focus({preventScroll:true});
      return true;
    },
  };
}
