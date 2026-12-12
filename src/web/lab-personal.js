// Owner-only settings. Nothing from this area is kept in browser storage.
const el=(tag,text,cls)=>{
  const node=document.createElement(tag);
  if (text!=null) node.textContent=text;
  if (cls) node.className=cls;
  return node;
};
const stamp=value=>value ? new Date(value).toLocaleString('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}) : '暂无记录';
const hint=text=>el('p',text,'mine-hint');
const row=()=>el('div',null,'mine-row');
const card=()=>el('div',null,'mine-card');
const base='/api/lab/personal/';

export function createPersonal({api,openSession,showError,onUnread}) {
  const root=document.getElementById('personal-view');
  let page=0, mode='', nextCheck=0, request=0, lastReport='', follow, notice;
  function start(view) {
    page++; mode=view;
    const container=el('div',null,'mine');
    notice=el('p',null,'mine-notice');
    notice.setAttribute('role','status');
    root.replaceChildren(container);
    container.append(notice);
    root.closest('section')?.scrollTo(0,0);
    return container;
  }
  function failed(error) {
    if (!notice || root.closest('[hidden]')) return showError(error);
    notice.textContent=error.message || '未能更新，请稍后重试';
    notice.classList.add('mine-warning');
    notice.scrollIntoView({block:'nearest'});
  }
  function message(text) {
    notice.textContent=text;
    notice.classList.remove('mine-warning');
    notice.scrollIntoView({block:'nearest'});
  }
  function button(text,act,cls) {
    const b=el('button',text,cls);
    b.type='button';
    b.onclick=async()=>{
      if (b.disabled) return;
      b.disabled=true;
      const current=page;
      try {await act(b);} catch (error) {if(current===page) failed(error);}
      finally {b.disabled=false;}
    };
    return b;
  }
  function confirmAction(node,label,description,action) {
    const controls=row();
    const old=Array.from(node.childNodes);
    const agree=button(label,action,'danger');
    const cancel=button('返回',()=>{ node.replaceChildren(...old); node.querySelector('button')?.focus(); });
    controls.append(cancel,agree);
    node.replaceChildren(el('p',description),controls);
    cancel.focus();
  }
  function group(title,open=false) {
    const d=el('details',null,'mine-group');
    d.open=open;
    d.append(el('summary',title));
    return d;
  }
  function select(name,choices,initial) {
    const field=el('select');
    field.setAttribute('aria-label',name);
    for (const [value,text] of choices) field.add(new Option(text,String(value)));
    field.value=String(initial);
    return field;
  }

  function renderPrefs(box,data) {
    const list=el('div');
    list.append(hint('来源为本机偏好文件。本人发起的新请求可以参考前 2,000 字，你当次的明确要求优先。'));
    if (!data.editable) list.append(hint('本机尚未配置偏好文件。'));
    else if (!data.items.length) list.append(hint('尚未保存偏好。可以写下常用工具或出行习惯。'));
    const edit=(target,item)=>{
      const editor=el('form',null,'mine-editor');
      const field=el('input');
      field.type='text'; field.autocomplete='off'; field.spellcheck=false; field.maxLength=2000;
      field.value=item?.text || '';
      field.placeholder='例如，优先找步行十分钟内的餐厅';
      field.setAttribute('aria-label','生活或工具偏好');
      const controls=row();
      const save=button('保存',async()=>{
        const text=field.value.trim();
        if (!text) { field.focus(); return; }
        field.value='';
        const result=await api(base+'preferences','POST',{action:item?'edit':'add',index:item?.index,version:data.version,text});
        if (!box.isConnected) return;
        renderPrefs(box,result);
        message('偏好已保存，新请求将读取更新后的内容。');
      },'primary');
      editor.onsubmit=e=>{ e.preventDefault();save.click(); };
      controls.append(save,button('取消',()=>renderPrefs(box,data)));
      editor.append(field,hint('只写生活和工具习惯。请勿输入密码、验证码、身份信息或密钥。'),controls);
      target.replaceChildren(editor);
      field.focus();
    };
    for (const item of data.items) {
      const line=card(), controls=row();
      line.append(el('p',item.hidden?'此条可能含敏感信息，内容已隐藏':item.text));
      line.append(hint(item.hidden?'请在本机核对后清理':(item.included?'最近供模型参考 · '+stamp(item.lastRead):'超出参考范围或内容将截断')));
      if (data.editable) {
        if (!item.hidden) controls.append(button('纠正',()=>edit(line,item)));
        controls.append(button('移除',()=>confirmAction(controls,'确认移除','新请求将不再从偏好文件读取这条内容，已有对话保留。',async()=>{
          const result=await api(base+'preferences','POST',{action:'remove',version:data.version,index:item.index});
          if (!box.isConnected) return;
          renderPrefs(box,result);
          message('已移除这条偏好。');
        })));
      }
      line.append(controls); list.append(line);
    }
    if (data.editable) {
      const holder=row();
      holder.append(button('添加偏好',()=>edit(holder)));
      list.append(holder);
    }
    box.replaceChildren(list);
  }

  function renderAccess(box,data) {
    const {devices,invites}=data;
    const device=card();
    device.append(el('h3','已配置的执行方式'),el('p',[
      '手机操作'+(devices.mobile?'已启用':'未启用'),
      '云电脑'+(devices.computer?'已启用':'未启用'),
      '微信'+(devices.weixin?'已绑定':'未绑定'),
    ].join(' · ')),hint('此处只显示本机配置，不会连接设备或获取画面。'));
    box.replaceChildren(device,el('h3','访客授权'));
    if (!invites.length) box.append(hint('没有访客授权。'));
    for (const i of invites) {
      const line=card(), actions=row();
      const perms=[i.perms.task&&'发起任务',i.perms.screen&&'查看自己任务的画面',i.perms.context&&'搜索本机助手会话'].filter(Boolean);
      line.append(el('h3',i.label+' · '+(i.active?'有效':i.revokedAt?'已撤销':'已过期')),
        hint((i.active?'':'此前可用 · ')+(perms.join('、') || '无额外权限')),
        hint('允许的手机应用 · '+(i.perms.apps.join('、')||'无')),
        hint('最近登录 · '+stamp(i.lastLogin)+'　'+(i.revokedAt?'撤销于 '+stamp(i.revokedAt):i.expiresAt?'到期 '+stamp(i.expiresAt):'未设到期时间')));
      if (i.active) {
        actions.append(button('撤销授权',()=>confirmAction(actions,'确认撤销','该邀请的所有登录将立即失效，并请求取消访客未结束的任务。已执行的动作不会撤销。',async()=>{
          const receipt=await api(base+'revoke','POST',{id:i.id});
          if (!box.isConnected) return;
          message('授权已撤销，已请求取消 '+receipt.cancellationCount+' 项未结束的任务。');
          renderAccess(box,await api(base+'settings'));
        })));
        line.append(actions);
      }
      box.append(line);
    }
  }

  function renderReminders(data) {
    onUnread?.(data.unread);
    if (mode!=='settings' || !follow?.isConnected) return;
    const signature=JSON.stringify(data.items);
    if (lastReport===signature) return;
    lastReport=signature;
    const list=el('div');
    const action=async (item,action,hours)=>{
      const current=page;
      nextCheck=Date.now()+10000;
      const version=++request;
      const response=await api(base+'reminders','POST',{action,topic:item.topic,id:item.id,caseVersion:item.caseVersion,hours});
      if (page!==current || version!==request) return;
      renderReminders(response);
      message(({once:'已开启一次站内提醒。',stop:'已关闭这项站内提醒。',read:'已标为已读。',stopCase:'已停止原跟踪，不再发起后续核对。'})[action]);
    };
    list.append(hint('只在工作台内提醒一次。关页期间的变化会留在这里。开启提醒不授权任何新操作。'));
    if (!data.items.length) list.append(hint('暂无可跟进的任务。任务运行时或查到等位信息后，可在这里选择提醒。'));
    for (const item of data.items) {
      const c=card(), controls=row();
      const state=({off:'未开启',active:'等待变化',unread:'有新结果',read:'已读',expired:'已到期',stopped:'已关闭'})[item.status];
      const source=({task:'任务结束时',case:'主办方审核有结论时',queue:'同一门店、人数和桌型，前面少于 3 桌时'})[item.kind];
      c.append(el('h3',item.title||'任务跟进'),el('p',source+' · '+state,item.status==='unread'?'mine-new':''));
      if (item.kind==='task' && item.firedAt) {
        const outcome=({done:'任务完成',failed:'任务未完成',cancelled:'任务取消',stopped:'已停止',rejected:'已拒绝'})[item.taskState];
        c.append(hint(outcome || '请回原任务核实结果'));
      }
      if (item.kind==='queue') {
        if (item.triggeredAhead!=null) c.append(hint('触发提醒时前面有 '+item.triggeredAhead+' 桌。'));
        c.append(hint('只依据你发起的美团只读查询，不会自动查手机。'+(item.ahead!=null?'最近一次前面有 '+item.ahead+' 桌。':'')));
      }
      if (item.kind==='case') {
        if (item.caseOutcome==='approved' || item.caseOutcome==='rejected') c.append(el('p',item.caseOutcome==='approved'?'审核通过':'审核未通过'));
        const status=({available:'短信来源可用',unavailable:'暂无法核对短信',binding_changed:'绑定已变更',unchecked:'尚未核对'})[item.sourceStatus]||'来源未确认';
        const delivery=item.acceptedAt?'微信渠道已接收 · '+stamp(item.acceptedAt)+'，本人是否看到未知':
          item.caseState==='stopped'?'原跟踪已停止':item.caseState==='notifying'?'微信回执尚未确认':'原跟踪按原有设置核对并通知微信';
        c.append(hint(status+'。'+delivery+'。站内提醒与原跟踪分别管理。'));
      }
      c.append(hint((item.kind==='task'?'任务更新':'最近核对')+' · '+stamp(item.checkedAt)));
      if (item.firedAt) c.append(hint('站内提醒已生成 · '+stamp(item.firedAt)+(item.readAt?'　已读 · '+stamp(item.readAt):'')));
      else if (item.stoppedAt) c.append(hint('关闭于 '+stamp(item.stoppedAt)));
      else if (item.expiresAt) c.append(hint('到期时间 · '+stamp(item.expiresAt)));
      if (item.status==='unread') controls.append(button('标为已读',()=>action(item,'read'),'primary'));
      else if (item.status==='active') controls.append(button('关闭提醒',()=>action(item,'stop')));
      else if (item.canStart) {
        const hours=select('提醒到期时间',[[1,'1 小时后到期'],[4,'4 小时后到期'],[24,'1 天后到期'],[168,'7 天后到期']],item.kind==='queue'?1:24);
        controls.append(hours,button('提醒一次',()=>action(item,'once',Number(hours.value))));
      }
      if (item.sessionId) controls.append(button('回原对话',()=>openSession(item.sessionId)));
      if (item.kind==='case' && ['open','notifying'].includes(item.caseState)) {
        controls.append(button('停止原跟踪',()=>confirmAction(controls,'停止跟踪','将停止后续短信核对和原跟踪的微信通知。已发起的通知可能仍会送达。',()=>action(item,'stopCase'))));
      }
      c.append(controls);
      list.append(c);
    }
    follow.replaceChildren(list);
  }
  async function refresh() {
    if (Date.now()<nextCheck) return;
    nextCheck=Date.now()+10000;
    const current=++request;
    const visible=mode==='settings' && !root.closest('[hidden]');
    try {
      const data=await api(base+'reminders'+(visible?'':'?count=1'));
      if (current!==request) return;
      if (visible) renderReminders(data);
      else onUnread?.(data.unread);
    } catch(error) { if (visible && current===request) failed(error); }
  }
  async function open() {
    const box=start('settings'), current=page;
    const prefs=group('偏好与记忆',true), memory=el('div');
    const tracking=group('跟进提醒',true), devices=group('设备与授权'), access=el('div');
    const privacy=group('私密资料');
    follow=el('div'); lastReport='';
    prefs.append(memory); tracking.append(follow); devices.append(access);
    box.append(prefs,tracking,privacy,devices,button('从微信接续对话',()=>importWeixin()));
    memory.append(hint('读取中…'));
    try {
      nextCheck=Date.now()+10000;
      const fetchNumber=++request;
      const [data,alerts]=await Promise.all([api(base+'settings'),api(base+'reminders')]);
      if (current!==page) return;
      renderPrefs(memory,data.preferences); renderAccess(access,data);
      if (fetchNumber===request) renderReminders(alerts);
      if (alerts.unread) box.insertBefore(tracking,prefs);
      const stage=({waiting:'等待本人操作',prompting:'已打开填写窗口',saving:'正在保存',saved:'已保存',filled:'已填写',submitted:'已提交',cancelled:'已取消'})[data.intake?.stage];
      privacy.append(el('p','身份资料只在 Mac 的 PA 私密填写窗口中录入，此页不读取或展示原文。'),
        hint(stage?'最近一次填写流程 · '+stage+'，开始于 '+stamp(data.intake.opened):'当前身份暂无填写记录。'),
        hint('移除偏好、删除对话和撤销访客授权分别生效。以上操作不会清除私密资料库中的记录。'));
    } catch(error) { if (current===page) failed(error); }
  }

  async function importWeixin(hours=4) {
    const box=start('import'), current=page;
    const range=select('微信消息时间范围',[[1,'最近 1 小时'],[4,'最近 4 小时'],[24,'最近 24 小时']],hours);
    range.onchange=()=>void importWeixin(Number(range.value));
    const top=row();
    top.append(el('h2','从微信接续'),range,button('返回我的',open));
    box.append(top,hint('仅查看本人微信私聊中最近 12 条请求。选择一个话题，再勾选要带入的内容。'),
      hint('选中的请求及关联回复将作为本机对话上下文。历史任务只读，审批、取消和回复请回微信原对话处理。'));
    const topics=el('div'), preview=el('div');
    box.append(topics,preview);
    try {
      const data=await api(base+'weixin?hours='+hours);
      if (current!==page) return;
      if (!data.topics.length) {topics.append(hint('这个时间范围内没有可接续的微信私聊。'));return;}
      const selector=select('选择微信话题',data.topics.map((t,i)=>[i,t.title+' · '+t.events.length+' 条']),0);
      topics.append(selector);
      const show=()=>{
        const topic=data.topics[Number(selector.value)];
        const checks=[];
        const apply=button('导入已选消息',async()=>{
          const ids=checks.filter(c=>c.checked).map(c=>Number(c.value));
          const result=await api('/api/lab/sessions','POST',{importWeixin:{hours,token:topic.token,ids}});
          if (current===page) await openSession(result.id);
        },'primary');
        preview.replaceChildren(el('h3',topic.title));
        for (const event of topic.events) {
          const label=el('label',null,'mine-select');
          const check=el('input');
          check.type='checkbox'; check.value=String(event.id); check.checked=true;
          checks.push(check);
          const detail=el('span',stamp(event.at)+'　'+event.text);
          if (event.replyCount) detail.append(hint('关联 '+event.replyCount+' 条回复'+(event.latestReply?' · '+event.latestReply:'')));
          label.append(check,detail);
          preview.append(label);
        }
        const update=()=>{
          const n=checks.filter(c=>c.checked).length;
          apply.textContent='接续选中的 '+n+' 条请求';
          apply.disabled=!n;
        };
        checks.forEach(c=>c.onchange=update);
        update(); preview.append(apply);
      };
      selector.onchange=show;
      show();
    } catch(error) { if(current===page) failed(error); }
  }
  return {open,importWeixin,refresh};
}
