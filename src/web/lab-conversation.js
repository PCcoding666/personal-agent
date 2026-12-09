// The main chat and the cross-conversation inbox use the same server task identities.
// Only user-facing, projected fields are read here; controls use the originating session.
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Singapore', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});
const terminal = new Set(['done', 'failed', 'blocked', 'incomplete', 'cancelled']);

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

function copyChip(id) {
  const b = element('button', 'req-id', id);
  b.type = 'button';
  b.title = '点击复制请求 ID：' + id;
  b.setAttribute('aria-label', '复制请求 ID ' + id);
  b.addEventListener('click', () => {
    void navigator.clipboard?.writeText(id).catch(() => {});
    b.textContent = '已复制';
    setTimeout(() => { if (b.isConnected) b.textContent = id; }, 1200);
  });
  return b;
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
      row.append(b);
    }
    list.append(row);
  }
  section.append(heading, list);
  return section;
}

function answerForm(task, send) {
  const form = element('form', 'task-answer');
  const input = element('textarea');
  input.rows = 2;
  input.maxLength = 6000;
  input.required = true;
  input.placeholder = '回复这个任务…';
  input.setAttribute('aria-label', `回复任务：${task.title}`);
  const submit = element('button', 'primary', '提交回复');
  submit.type = 'submit';
  form.append(input, submit);
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text || submit.disabled) return;
    const sent = await send(submit, 'answer', {taskId: task.id, text, waitToken: task.waitToken});
    if (sent && input.value.trim() === text) input.value = '';
  });
  return form;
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
    return b;
  });
  if (entry.instruction) buttons.push(button('改一下再发', () => onEdit(entry.instruction), 'task-edit'));
  return buttons;
}

export function formatTaskStepLine(task, {names, why, stateText, prompt}) {
  const step = task.step && (names[task.step.name] || task.step.name);
  let progress = '';
  if (task.state === 'queued' || task.state === 'waiting_user') {
    progress = why[task.waitReason] || step || '';
  } else if (task.state === 'running' || task.state === 'stopping' || task.state === 'routing') {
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

export function createConversation({messages, inbox, onOpenTask, onDetails, onAction, onEdit, onError, status, names, why}) {
  let sessionId;
  const busy = new Set();

  function scopedSend(origin) {
    return async (control, action, data) => {
      if (origin !== sessionId || control.disabled || !control.isConnected) return false;
      // Reject duplicate clicks on the same operation while its request and first refresh are pending.
      const key = JSON.stringify([origin, action, data.approvalId || data.taskId || data.nearbySelection]);
      if (busy.has(key)) return false;
      busy.add(key);
      control.disabled = true;
      try {
        await onAction(origin, action, data);
        return true;
      } catch (err) {
        if (origin === sessionId) onError(err);
        return false;
      } finally {
        busy.delete(key);
        control.disabled = false;
      }
    };
  }

  function showMessage(row, message) {
    updateSlot(row, JSON.stringify(message), () => {
      row.className = ['msg', message.role === 'user' ? 'user' : '', message.imported ? 'imported' : ''].filter(Boolean).join(' ');
      const caption = [message.role === 'user' ? '你' : 'PA', timestamp(message.at), message.imported && '历史对话'].filter(Boolean).join(' · ');
      const who = element('div', 'who', caption);
      if (message.requestId) who.append(' · ', copyChip(message.requestId));
      const body = message.nearbyCard ? nearbyResult(message, !message.imported, scopedSend(sessionId)) : element('div', 'message-text', message.text);
      return [who, body];
    });
  }

  function showTask(row, entry, approvals) {
    const task = entry.task;
    const hasTask = entry.kind === 'task';
    const local = hasTask && !entry.imported && task.sessionId === sessionId;
    const nested = entry.messages || [];
    const rich = nested.findLast(m => m.taskId === task.id && m.nearbyCard);
    const approval = local && task.state === 'waiting_user' && approvals.find(a => a.id === task.approvalId && a.taskId === task.id);
    const prompt = task.waitPrompt || (approval && approval.summary);
    const stateText = task.queuePosition ? `排队第 ${task.queuePosition} 位` : status[task.state] || task.state;
    const parts = row.parts;
    const send = scopedSend(sessionId);
    row.dataset.taskId = hasTask ? task.id : '';
    row.dataset.state = task.state;
    label(parts.title, hasTask ? task.title || '任务' : '处理这条指示');
    label(parts.state, stateText);
    updateSlot(parts.meta, JSON.stringify([entry.imported, task.startedAt, task.requestId]), () => {
      const text = [entry.imported ? '历史任务' : 'PA', timestamp(task.startedAt)].filter(Boolean).join(' · ');
      return task.requestId ? [document.createTextNode(text + ' · '), copyChip(task.requestId)] : [document.createTextNode(text)];
    });
    label(parts.progress, formatTaskStepLine(task, {names, why, stateText, prompt}));
    parts.progress.hidden = !parts.progress.textContent;

    const showRich = rich && task.state === 'done';
    // A previous acknowledgement can be the latest message when cancellation interrupted the worker.
    // Only the stored outcome or its structured result is evidence of a terminal answer.
    const text = terminal.has(task.state) ? task.result : task.state === 'waiting_user' ? prompt : '';
    const waitMeta = task.state === 'waiting_user'
      ? [task.pausedApp || '', task.pausedBarrier || '', task.visitedApps || [], task.remainingApps || [], task.waitImage || '']
      : null;
    updateSlot(parts.body, JSON.stringify(showRich ? [rich, local] : [text, waitMeta]), () => {
      if (showRich) return [nearbyResult(rich, local, send)];
      const nodes = [];
      if (task.state === 'waiting_user' && (task.pausedApp || task.pausedBarrier || task.visitedApps?.length || task.remainingApps?.length)) {
        const bar = element('div', 'wait-context');
        if (task.pausedApp) bar.append(element('span', 'wait-chip app', `触发应用：${task.pausedApp}`));
        if (task.pausedBarrier) bar.append(element('span', 'wait-chip', task.pausedBarrier));
        const visitedBefore = Array.isArray(task.visitedApps) ? task.visitedApps.filter(a => a && a !== task.pausedApp) : [];
        if (visitedBefore.length) bar.append(element('span', 'wait-chip', `已查看：${visitedBefore.join('、')}`));
        if (Array.isArray(task.remainingApps) && task.remainingApps.length) bar.append(element('span', 'wait-chip', `待查：${task.remainingApps.join('、')}`));
        nodes.push(bar);
      }
      if (text) nodes.push(element('p', 'task-result', text));
      if (task.state === 'waiting_user' && task.waitImage) {
        const link = element('a', 'wait-thumb');
        link.href = task.waitImage;
        link.target = '_blank';
        link.rel = 'noopener';
        const img = document.createElement('img');
        img.loading = 'lazy';
        img.src = task.waitImage;
        img.alt = task.pausedApp ? `${task.pausedApp} 暂停时手机画面（点击查看大图）` : '暂停时手机画面（点击查看大图）';
        link.append(img);
        nodes.push(link);
      }
      return nodes;
    });
    const canAnswer = local && entry.canAnswer && task.state === 'waiting_user';
    updateSlot(parts.input, JSON.stringify([canAnswer && task.waitToken, approval && approval.id]), () => {
      if (approval) {
        const decide = (control, approve) => send(control, 'approval', {approvalId: approval.id, approve});
        return [button('同意这次动作', b => decide(b, true), 'primary'), button('拒绝', b => decide(b, false))];
      }
      return canAnswer ? [answerForm(task, send)] : [];
    });
    const canCancel = local && !!entry.canCancel;
    const followUps = local ? entry.followUps || [] : [];
    const instruction = local ? entry.instruction : undefined;
    updateSlot(parts.actions, JSON.stringify([hasTask && task.id, canCancel, followUps, instruction]), () => {
      if (!hasTask) return [];
      const actions = [...followUpButtons({task, followUps, instruction}, send, onEdit),
        button('执行详情', () => onDetails(task.id), 'task-detail')];
      if (canCancel) actions.push(button('取消任务', b => send(b, 'cancel', {taskId:task.id}), 'task-cancel'));
      return actions;
    });
  }

  function showInbox(container, items) {
    if (!items.length) {
      showEmpty(container, 'inbox-empty', '当前没有需要你处理的任务。');
      return;
    }
    syncRows(container, items, task => task.id, () => element('article', 'inbox-item'), (row, task) => {
      const origin = task.sessionId ? '工作台对话' : {weixin:'微信', cli:'命令行', lab:'已移除的对话'}[task.source] || '其他来源';
      const basePrompt = task.waitPrompt || why[task.waitReason] || '查看任务的待处理事项';
      const prompt = task.pausedApp ? `[${task.pausedApp}] ${basePrompt}` : basePrompt;
      const when = timestamp(task.waitingSince || task.updatedAt);
      updateSlot(row, JSON.stringify([task.title, task.sessionId, origin, prompt, when]), () => {
        let destination;
        if (task.sessionId) destination = button('打开处理', () => onOpenTask(task.sessionId, task.id), 'inbox-go');
        else {
          destination = element('a', 'inbox-go', '查看任务轨迹 ↗');
          destination.href = '/tasks#' + encodeURIComponent(task.id);
          destination.target = '_blank';
          destination.rel = 'noopener';
        }
        return [element('div', 'sub', [origin, when].filter(Boolean).join(' · ')), element('h3', '', task.title),
          element('p', 'inbox-prompt', prompt), destination];
      });
    });
  }

  function clear() {
    sessionId = undefined;
    messages.replaceChildren();
    inbox.replaceChildren();
  }

  return {
    clear,
    /** 执行详情面板里的同一组按钮，经由当前会话发出。 */
    followUpButtons(entry) { return followUpButtons(entry, scopedSend(sessionId), onEdit); },
    render(snapshot) {
      const changed = sessionId !== snapshot.session.id;
      if (changed) clear();
      sessionId = snapshot.session.id;
      const atBottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 100;
      const timeline = snapshot.timeline;
      if (timeline.length) {
        syncRows(messages, timeline, e => e.key, e => e.kind === 'message' ? element('div', 'msg') : taskNode(),
          (row, entry) => entry.kind === 'message' ? showMessage(row, entry.message) : showTask(row, entry, snapshot.approvals));
      } else showEmpty(messages, 'chat-empty', '告诉 PA 你想做什么。');
      if (changed || atBottom) messages.scrollTop = messages.scrollHeight;
      showInbox(inbox, snapshot.inbox);
    },
    focusTask(id) {
      const row = [...messages.children].find(el => el.dataset.taskId === id);
      if (!row) return false;
      row.scrollIntoView({block:'nearest'});
      row.focus({preventScroll:true});
      return true;
    },
  };
}
