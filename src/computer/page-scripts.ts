// 注入到网页里执行的脚本（经 CDP 的 Runtime.evaluate）。每段都是一个函数表达式，调用方拼上参数再求值。
// 元素编号保存在 window.__paEls，下一次动作按编号取回同一个节点；页面跳转后编号失效，需要重新读取页面。

/** 给可交互元素编号并读出页面文字。参数：{maxElements, maxOffscreen, maxText, textOffset} */
export const SNAPSHOT_JS = `(opts) => {
  const SEL = 'a[href],button,input,textarea,select,summary,label[for],[onclick],[contenteditable=""],[contenteditable="true"],[tabindex]:not([tabindex="-1"]),' +
    '[role=button],[role=link],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=option],[role=checkbox],[role=radio],[role=switch],[role=combobox],[role=textbox],[role=searchbox],[role=slider]';
  const WRAPPERS = 'a[href],button,[role=button],[role=link],[role=tab],[role=menuitem],[role=option]';
  const vw = innerWidth, vh = innerHeight;
  const clean = (s, n) => String(s ?? '').replace(/\\s+/g, ' ').trim().slice(0, n);
  const picked = new Set();
  const inView = [], offView = [];
  const visit = (root) => {
    for (const el of root.querySelectorAll(SEL)) {
      if (picked.has(el)) continue;
      const tag = el.tagName.toLowerCase();
      if (tag === 'input' && el.type === 'hidden') continue;
      const formControl = tag === 'input' || tag === 'textarea' || tag === 'select';
      // 链接或按钮里面的子节点不再单独编号。
      const wrapper = el.parentElement && el.parentElement.closest(WRAPPERS);
      if (wrapper && picked.has(wrapper) && !formControl) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || cs.pointerEvents === 'none' || Number(cs.opacity) === 0) continue;
      picked.add(el);
      const visible = r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw;
      (visible ? inView : offView).push(el);
    }
    for (const host of root.querySelectorAll('*')) if (host.shadowRoot) visit(host.shadowRoot);
  };
  visit(document);
  const maxEls = opts.maxElements ?? 120, maxOff = opts.maxOffscreen ?? 30;
  const shownIn = inView.slice(0, maxEls);
  const shownOff = offView.slice(0, Math.max(0, Math.min(maxOff, maxEls - shownIn.length)));
  const els = shownIn.concat(shownOff);
  window.__paEls = els;
  const describe = (el, index) => {
    const tag = el.tagName.toLowerCase();
    const info = { index, tag, inViewport: index < shownIn.length };
    const role = el.getAttribute('role'); if (role) info.role = role;
    const img = el.querySelector && el.querySelector('img[alt]');
    info.text = clean(el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || (img && img.alt) || '', 80);
    if (tag === 'input' || tag === 'textarea') {
      info.type = tag === 'textarea' ? 'textarea' : (el.type || 'text');
      if (el.type === 'checkbox' || el.type === 'radio') info.checked = !!el.checked;
      else if (el.type === 'submit' || el.type === 'button' || el.type === 'reset') info.text = clean(el.value || info.text, 80);
      else info.value = el.type === 'password' ? (el.value ? '(已填，内容不显示)' : '') : clean(el.value, 80);
      if (el.placeholder) info.placeholder = clean(el.placeholder, 50);
      if (!info.text) { const lab = el.labels && el.labels[0]; info.text = clean((lab && lab.innerText) || el.getAttribute('aria-label') || el.name || '', 60); }
    } else if (tag === 'select') {
      const cur = el.selectedOptions && el.selectedOptions[0];
      info.value = clean(cur && cur.textContent, 60);
      info.options = Array.from(el.options).slice(0, 15).map(o => clean(o.textContent, 40));
      info.text = clean((el.labels && el.labels[0] && el.labels[0].innerText) || el.getAttribute('aria-label') || el.name || '', 60);
    } else if (tag === 'a') {
      const href = el.href || '';
      if (href && !href.startsWith('javascript:')) info.href = href.length > 110 ? href.slice(0, 110) + '…' : href;
    }
    if (role === 'checkbox' || role === 'radio' || role === 'switch') info.checked = el.getAttribute('aria-checked') === 'true';
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') info.disabled = true;
    return info;
  };
  const body = document.body;
  const all = body ? body.innerText.replace(/[ \\t]+\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim() : '';
  const off = Math.max(0, Math.min(opts.textOffset ?? 0, all.length));
  const doc = document.documentElement;
  return {
    url: location.href,
    title: document.title,
    elements: els.map(describe),
    moreElements: inView.length + offView.length - els.length,
    text: all.slice(off, off + (opts.maxText ?? 6000)),
    textOffset: off,
    textTotal: all.length,
    scroll: { y: Math.round(scrollY), viewportHeight: vh, pageHeight: Math.max(doc.scrollHeight, body ? body.scrollHeight : 0) },
  };
}`;

/** 把编号对应的元素滚进屏幕，返回点击坐标。参数：index */
export const LOCATE_JS = `(index) => {
  const el = window.__paEls && window.__paEls[index];
  if (!el) return { error: 'missing' };
  if (!el.isConnected) return { error: 'stale' };
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  const x = Math.min(Math.max(r.left + r.width / 2, 1), innerWidth - 1);
  const y = Math.min(Math.max(r.top + r.height / 2, 1), innerHeight - 1);
  let top = document.elementFromPoint(x, y);
  // 影子 DOM 里的元素，elementFromPoint 只会给出宿主节点。
  while (top && top.shadowRoot && top.shadowRoot.elementFromPoint(x, y) && top.shadowRoot.elementFromPoint(x, y) !== top) top = top.shadowRoot.elementFromPoint(x, y);
  const hit = !!top && (top === el || el.contains(top) || top.contains(el));
  return { x, y, hit, tag: el.tagName.toLowerCase(), type: el.type || '', disabled: !!el.disabled };
}`;

/** 坐标被遮挡时退回到脚本点击。参数：index */
export const JS_CLICK = `(index) => { const el = window.__paEls && window.__paEls[index]; if (!el || !el.isConnected) return false; el.click(); return true; }`;

/** 聚焦输入框并全选已有内容，之后的输入会替换它。参数：index */
export const FOCUS_JS = `(index) => {
  const el = window.__paEls && window.__paEls[index];
  if (!el) return { error: 'missing' };
  if (!el.isConnected) return { error: 'stale' };
  const tag = el.tagName.toLowerCase();
  const editable = tag === 'textarea' || el.isContentEditable || (tag === 'input' && !['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'range', 'color'].includes(el.type));
  if (!editable) return { error: 'not_editable', tag };
  if (el.disabled || el.readOnly) return { error: 'readonly' };
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  el.focus();
  if (typeof el.select === 'function') { try { el.select(); } catch (e) {} }
  else if (el.isContentEditable) { const range = document.createRange(); range.selectNodeContents(el); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range); }
  let active = document.activeElement;
  while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
  return { focused: active === el, empty: !(el.value || el.innerText) };
}`;

/** 选择下拉框里的一项。参数：index, option（按文字或 value 匹配） */
export const SELECT_JS = `(index, option) => {
  const el = window.__paEls && window.__paEls[index];
  if (!el || !el.isConnected) return { error: 'stale' };
  if (el.tagName.toLowerCase() !== 'select') return { error: 'not_select' };
  const want = String(option).trim().toLowerCase();
  const opts = Array.from(el.options);
  const norm = (o) => o.textContent.replace(/\\s+/g, ' ').trim().toLowerCase();
  const found = opts.find(o => norm(o) === want || o.value.toLowerCase() === want) || opts.find(o => norm(o).includes(want));
  if (!found) return { error: 'no_option', options: opts.slice(0, 20).map(o => o.textContent.trim()) };
  el.value = found.value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { selected: found.textContent.trim() };
}`;

/** 在截图前给屏幕内的元素画上编号框。 */
export const MARK_JS = `() => {
  const old = document.getElementById('__pa_marks'); if (old) old.remove();
  const layer = document.createElement('div');
  layer.id = '__pa_marks';
  layer.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
  const colors = ['#e11d48', '#2563eb', '#059669', '#d97706', '#7c3aed', '#0891b2'];
  (window.__paEls || []).forEach((el, i) => {
    if (!el.isConnected) return;
    const r = el.getBoundingClientRect();
    if (r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth || r.width < 2 || r.height < 2) return;
    const c = colors[i % colors.length];
    const box = document.createElement('div');
    box.style.cssText = 'position:absolute;box-sizing:border-box;border:1.5px solid ' + c + ';left:' + r.left + 'px;top:' + r.top + 'px;width:' + r.width + 'px;height:' + r.height + 'px;';
    const tag = document.createElement('div');
    tag.textContent = String(i);
    tag.style.cssText = 'position:absolute;left:' + Math.max(0, r.left) + 'px;top:' + Math.max(0, r.top - 13) + 'px;background:' + c + ';color:#fff;font:bold 11px/13px monospace;padding:0 3px;border-radius:2px;';
    layer.appendChild(box); layer.appendChild(tag);
  });
  document.documentElement.appendChild(layer);
  return true;
}`;

export const UNMARK_JS = `() => { const m = document.getElementById('__pa_marks'); if (m) m.remove(); return true; }`;
