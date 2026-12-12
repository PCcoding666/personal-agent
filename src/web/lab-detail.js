// /api/tasks/:id already verifies ownership of traces and images, including historical records.
export function createTaskDetail({panel, api, status, names, why, esc, stamp, duration, liveState, followUps}) {
  let selected, sequence = 0, inFlight = false, signature = '', nextRead = 0;

  function heading(text) { return '<h3>' + esc(text) + '</h3>'; }
  function recordedStatus(code) { return esc(status[code] || code || '未记录'); }
  function step(row) {
    const meta = [stamp(row.at), row.attempt && '第 ' + row.attempt + ' 次', row.requestId, why[row.reason] ?? row.reason].filter(Boolean);
    return '<li><div class="detail-row"><b>'+esc(names[row.name] || row.name)+'</b><span>'+recordedStatus(row.status)+'</span></div>'
      + '<div class="detail-meta">'+esc(meta.join(' · '))+(row.durationMs != null ? ' · '+duration(row.durationMs) : '')+'</div></li>';
  }
  function section(key, title, html, expanded=false) {
    return '<details class="detail-group" data-part="'+esc(key)+'"'+(expanded?' open':'')+'><summary>'+esc(title)+'</summary>'+html+'</details>';
  }
  function delivery(record) {
    const local = record.destination === 'workbench';
    const state = local && record.status==='channel_accepted' ? '已保存到工作台' : recordedStatus(record.status);
    return '<li><div class="detail-row"><b>'+state+'</b><small>'+esc(stamp(record.at))+'</small></div>'
      + '<span class="detail-meta">'+esc((record.text || '').slice(0,90))+'</span>'
      + (record.failedAttempts ? ' · 失败 '+Number(record.failedAttempts)+' 次' : '')+'</li>';
  }
  function content(data, current) {
    const t=data.task;
    const full='/tasks#'+encodeURIComponent(t.requestId || t.id);
    const receipts=data.records.filter(r=>r.name==='message_record' && r.destination!=='internal');
    const reqBadge = t.requestId ? '<div class="detail-meta">请求 <code class="req-value">'+esc(t.requestId)+'</code> '
      +'<button type="button" class="req-id" data-copy-req="'+esc(t.requestId)+'">复制请求编号</button>'
      +'<span class="copy-status" role="status"></span></div>' : '';
    const outcome = ['rejected','stop_pending','stopped','unknown'].includes(current) && t.result
      ? '<p>'+esc(t.result)+'</p>' : '';
    const parts=['<div class="detail-group">'+heading(t.title)+'<p>'+recordedStatus(current)+'</p>'+outcome+'<div class="detail-meta">创建于 '
      +esc(stamp(t.createdAt))+' · 更新于 '+esc(stamp(t.updatedAt))+' · 任务 '+esc(t.id)+'</div>'+reqBadge+'<div class="detail-actions" hidden></div></div>'];
    if(data.trace.length) parts.push(section('control','执行步骤 · '+data.trace.length,'<ol>'+data.trace.map(step).join('')+'</ol>',true));
    for(const run of data.runs) {
      const prefix='/api/tasks/'+encodeURIComponent(t.id)+'/evidence/'+encodeURIComponent(run.id)+'/';
      const frames=run.evidence.filter(url=>typeof url==='string' && url.startsWith(prefix) && !url.slice(prefix.length).includes('/'));
      const evidence=frames.map((url,i)=>'<a href="'+esc(url)+'" target="_blank" rel="noopener">画面 '+(i+1)+'</a>').join(' · ');
      parts.push(section('run-'+run.id,'手机执行 · '+(status[run.status] || run.status),
        '<p class="detail-meta">'+esc(run.id)+'</p>'+(run.notices||[]).map(n=>'<p>'+esc(n)+'</p>').join('')
        +'<ol>'+run.steps.map(step).join('')+'</ol>'+evidence));
    }
    if(receipts.length) parts.push(section('delivery','消息回传 · '+receipts.length,'<ul>'+receipts.map(delivery).join('')+'</ul>'));
    parts.push(...data.notices.map(n=>'<p class="detail-meta">'+esc(n)+'</p>'));
    parts.push('<a href="'+esc(full)+'" target="_blank" rel="noopener">在任务页查看完整记录 ↗</a>');
    return parts.join('');
  }
  async function refresh() {
    if(!selected || inFlight || performance.now()<nextRead) return;
    const id=selected, request=sequence;
    inFlight=true;
    try {
      const data=await api('/api/tasks/'+encodeURIComponent(id));
      if(request!==sequence || data.task.id!==id) return;
      // A persisted open span does not establish that a worker still holds this task.
      const current=liveState(id) || (data.task.state==='running'?'interrupted':data.task.displayState || data.task.state);
      nextRead=performance.now()+(['done','failed','blocked','incomplete','cancelled','stopped','rejected','unknown'].includes(current)?12000:1500);
      const html=content(data,current);
      if(html!==signature) {
        const open=new Map([...panel.querySelectorAll('details')].map(d=>[d.dataset.part,d.open]));
        const focused=panel.contains(document.activeElement)?document.activeElement:null;
        const part=focused?.closest('details')?.dataset.part;
        const href=focused?.closest('a')?.getAttribute('href');
        const scroll=panel.closest('dialog').scrollTop;
        panel.innerHTML=html;
        for(const d of panel.querySelectorAll('details')) {
          if(open.has(d.dataset.part)) d.open=open.get(d.dataset.part);
        }
        const link=href && [...panel.querySelectorAll('a')].find(a=>a.getAttribute('href')===href);
        const group=part && [...panel.querySelectorAll('details')].find(d=>d.dataset.part===part);
        const copy=focused?.hasAttribute('data-copy-req') && panel.querySelector('[data-copy-req]');
        (link || copy || group?.querySelector('summary'))?.focus({preventScroll:true});
        panel.closest('dialog').scrollTop=scroll;
        signature=html;
        actionsSignature='';
      }
      showActions(id);
    } catch(error) {
      if(request===sequence) {panel.textContent='无法读取此任务的详情。'+error.message;signature='';}
    } finally {if(request===sequence) inFlight=false;}
  }
  // 重试、换一种方式：取自对话里同一个任务卡片的选项，按钮由对话模块生成，经当前会话发出。
  let actionsSignature='';
  function showActions(id) {
    const box=panel.querySelector('.detail-actions');
    if(!box||!followUps) return;
    const offer=followUps(id);
    const sig=JSON.stringify(offer ? [offer.followUps, offer.instruction] : null);
    if(sig===actionsSignature) return;
    actionsSignature=sig;
    const buttons=offer ? offer.build() : [];
    box.replaceChildren(...buttons);
    box.hidden=!buttons.length;
  }
  panel.addEventListener('click', async e => {
    const copyBtn = e.target.closest('[data-copy-req]');
    if (!copyBtn || copyBtn.disabled) return;
    const live = copyBtn.parentElement.querySelector('.copy-status');
    copyBtn.disabled = true;
    live.textContent = '正在复制…';
    try {
      await navigator.clipboard.writeText(copyBtn.dataset.copyReq);
      live.textContent = '已复制';
    } catch {
      live.textContent = '无法访问剪贴板，请手动复制上方编号。';
      if (copyBtn.isConnected) window.getSelection()?.selectAllChildren(copyBtn.parentElement.querySelector('.req-value'));
    } finally {
      copyBtn.disabled = false;
    }
  });
  function close() {sequence++;selected=undefined;signature='';actionsSignature='';inFlight=false;nextRead=0;panel.replaceChildren();}
  function open(id) {
    close();selected=id;panel.textContent='正在读取这次任务的执行记录…';return refresh();
  }
  return {open,close,refresh,syncActions(){if(selected)showActions(selected);}};
}
