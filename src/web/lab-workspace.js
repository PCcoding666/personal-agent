import {createPersonal} from './personal.js';
import {createHome,storage,setBadge,draftAllowed,storeDraft,readDraft} from './home.js';
import {createConversation} from './conversation.js';
import {createTaskDetail} from './detail.js';
import {untouched, matchSessions, groupSessions, greeting} from './sessions.js';
import {createVoiceInput, mergeTranscript} from './voice.js';

const $ = id => document.getElementById(id);
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const status={rejected:'已拒绝',stop_pending:'停止待确认',stopped:'已确认停止',routing:'理解指示中',stopping:'正在停止',interrupted:'执行已中断',idle:'空闲',paused:'已暂停',pausing:'正在暂停',running:'正在执行',queued:'等待执行',success:'完成',done:'已完成',failed:'未完成',error:'执行失败',blocked:'规则阻止',waiting_user:'等待你处理',incomplete:'尚未完成',cancelled:'已取消',waiting_event:'等待事件',new:'已收到',delivered:'已派发',replied:'已回复'};
const names={device_queue:'等待 Redmi',recovery_skip:'跳过已被后续指示替代的重试',receive:'收到指示',route:'理解与分派',worker:'执行任务',approval_policy:'检查动作权限',approval_wait:'等待审批',answer_wait:'等待你处理',result_send:'回传结果',execute:'本次手机执行',connect:'连接手机',launch_app:'启动应用',get_state:'读取页面',screenshot:'保存页面证据',achat:'模型判断',inference_attempt:'模型请求',backoff:'重试前等待',agent_run:'手机操作过程',tool_policy:'动作检查',click:'点击',type:'输入搜索词',system_button:'返回 / 搜索',swipe:'滑动',complete:'结束本轮读取',evidence:'核实页面信息',restore_keyboard:'恢复输入法',wait:'等待页面加载'};
Object.assign(names,{
 private_intake:'等待私密填写',private_fill:'填写并核对私密资料',registration_review:'在手机上复核报名',
 public_homepage_model:'模型识别官网',public_homepage_parse:'读取官网判断',public_homepage_check:'检查官网地址',
 public_page_read:'抓取公开网页',public_link_selection:'筛选同站链接',public_summary_model:'模型核对网页',
 public_search_request:'等待公开检索服务',public_search_fallback:'改用备用模型检索',public_retry_wait:'等待限流重试',
 public_response_check:'核对模型响应',public_result_check:'核验结论与来源',
});

const why={registration_choice:'等待选择票种',registration_form:'等待处理报名表',mobile_busy:'Redmi 正被其他任务使用',mobile_paused:'手机已暂停，等待继续执行',mobile_user_wait:'前一个手机任务等待人工处理',mobile_queue:'等待前面的手机任务',worker_capacity:'等待执行名额',device_ready:'已轮到本任务',waiting_device:'手机被占用，已重新排队',router_error:'理解与分派调用失败',explicit_approval_required:'需要本次动作的明确同意',ok:'',policy_rejected:'命中操作规则',stale_target:'页面已变化，旧目标被拒绝',search_only:'只允许在搜索框输入',human_verification:'等待手动处理手机上的验证或登录',manual_takeover:'你请求了手动接管',evidence_incomplete:'页面证据不完整',verification_blocked:'页面核实被阻止',provider_rate_limit:'模型限流',provider_connection_error:'模型连接异常',channel_accepted:'接口已接受',user_answered:'已收到你的回复',read_or_configured_auto:'只读动作可执行',read_preview_consent:'只读预览·请求即授权',failed:'未完成',waiting_user:'等待你处理'};
Object.assign(why,{private_input:'等待私密填写或在手机上接管',private_fill:'等待手机表单就绪',private_review:'请在手机上核对',manual_profile:'已停止自动填写','degraded_from_mobile:phoneOffline':'手机离线，已降级为公开参考','degraded_from_mobile:phonePaused':'手机已暂停，已降级为公开参考'});
Object.assign(status, {channel_accepted:'渠道已接受', pending_delivery:'待回传', delivery_discarded:'已跳过',
  delivery_unknown:'送达待核实', unfinished:'未记录结束', unknown:'结果待核对', preview_ready:'读取完成',
  reported_success:'工具报告成功', reported_failure:'工具报告失败', ticket_taken:'已取号'});
Object.assign(names,{virtual_display:'准备手机画面',check_lock:'检查设备占用'});
const TIME_ZONE='Asia/Singapore';
const timeFormat=new Intl.DateTimeFormat('zh-CN',{timeZone:TIME_ZONE,month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
const stamp=value=>Number.isFinite(Date.parse(value))?timeFormat.format(new Date(value)):'';
const duration=ms=>ms<1000?Math.round(ms)+' 毫秒':ms<60000?(ms/1000).toFixed(1)+' 秒':Math.floor(ms/60000)+' 分 '+Math.floor((ms%60000)/1000)+' 秒';
const drafts=new Map();
const pendingAttachmentsBySession=new Map();
const pendingChats=new Map();
const sendingSessions=new Map();
const optimisticChats=new Map();
const recentSubmissions=new Map();
const DUPLICATE_SUBMIT_WINDOW_MS=15000;
let sessionId,preferred=storage.get('pa-lab-session'), generation=0, snapshot, fresh=false;
let screenUrl, screenEpoch=0, screenBusy=false, panel='', openedView='chat', sessionsSignature='';
let viewerIdentity,lastSync,offline=false,initialized=false,connectionEpoch=0,viewerRole,firstLanding=true;
let polling, again=false, lastConnectionError='';
let sessionRows=[], query='', menuFor, renaming, creating=false, deleting=false;
let lastVoicePolish=null, workerModelSignature='', workerModelBusy=false, modelSwitchNotice='', uploadingCount=0;
const root=document.documentElement, drawer=$('drawer'), liveDialog=$('live-dialog');
const narrow=matchMedia('(max-width:760px)'), wide=matchMedia('(min-width:1100px)');
const mac=/Mac|iPhone|iPad/.test(navigator.platform);
const keys=letter=>mac?'⌘⇧'+letter:'Ctrl+Shift+'+letter;
const icon=name=>'<svg class="i" aria-hidden="true"><use href="#i-'+name+'"/></svg>';
const taskDetail=createTaskDetail({panel:$('detail-panel'),api,status,names,why,esc,stamp,duration,
  liveState:id=>snapshot?.system?.activity.find(item=>item.id===id)?.state,
  followUps:id=>{
    const entry=snapshot?.timeline?.find(e=>e.kind==='task'&&e.task.id===id&&(e.followUps?.length||e.instruction));
    return entry&&{followUps:entry.followUps,instruction:entry.instruction,build:()=>conversation.followUpButtons(entry)};
  }});
const home=createHome({api,openTask,openSession,showView,showError,stamp,status,esc,isFresh:()=>fresh});
const personal=createPersonal({api,openSession,showError,onUnread:n=>setBadge('personal',n)});
const conversation=createConversation({inquiryDock:$('inquiry-dock'),isFresh:()=>fresh,
  onRecheck:taskId=>act(sessionId,'check-stop',{taskId}),
  onCancelTask:async taskId=>{
    const item=snapshot?.inbox.find(t=>t.id===taskId);
    if(!item)throw Error('任务已变化，请刷新后重试。');
    if(item.sessionId&&item.canCancel){
      await api('/api/lab/sessions/'+encodeURIComponent(item.sessionId)+'/cancel','POST',{taskId},30000);
    }else if(item.canDismiss&&viewerRole==='admin'){
      await api('/api/lab/inbox/cancel','POST',{taskId},30000);
    }else{
      throw Error('任务已变化，请刷新后重试。');
    }
    await refresh();
  },messages:$('messages'),inbox:$('inbox-list'),status,names,why,
  onDetails:openDetails,onOpenTask:openTask,onAction:act,onEdit:editInstruction,onError:showError});
function clearVoicePolish(){
  lastVoicePolish=null;
  $('voice-raw').hidden=true;
}
function formatBytes(n){
  if(!Number.isFinite(n)||n<1024)return (n||0)+' B';
  if(n<1024*1024)return Math.round(n/1024)+' KB';
  return (n/(1024*1024)).toFixed(1)+' MB';
}
function currentAttachments(id=sessionId){
  return (id&&pendingAttachmentsBySession.get(id))||[];
}
function renderAttachments(){
  const list=$('attach-list'),items=currentAttachments();
  $('compose').dataset.hasFiles=String(items.length>0);
  if(!items.length){list.hidden=true;list.replaceChildren();return;}
  list.hidden=false;
  list.innerHTML=items.map(att=>{
    const removeBtn=`<button type="button" class="attach-remove" data-remove-att="${esc(att.id)}" aria-label="移除 ${esc(att.name)}" title="移除">${icon('close')}</button>`;
    if(att.isImage){
      return `<div class="attach-item is-image" title="${esc(att.name)} · ${esc(formatBytes(att.size))}"><img src="${esc(att.url)}" alt="${esc(att.name)}">${removeBtn}</div>`;
    }
    return `<div class="attach-item" title="${esc(att.name)} · ${esc(formatBytes(att.size))}">${icon('file')}<span class="attach-name">${esc(att.name)}</span><span class="attach-meta">${esc(formatBytes(att.size))}</span>${removeBtn}</div>`;
  }).join('');
}
async function uploadFiles(fileList){
  const origin=sessionId;
  if(!fresh||!origin||!fileList?.length||document.body.classList.contains('readonly')||snapshot?.viewer?.perms?.task===false)return;
  const existing=currentAttachments(origin);
  const files=[...fileList];
  if(existing.length+files.length>6){
    showError(Error('单条消息最多附加 6 个文件。'));
    return;
  }
  clearErrors();
  for(const file of files){
    if(file.size>15*1024*1024){showError(Error(`「${file.name}」超过 15 MB 上限。`));continue;}
    if(!file.size){showError(Error(`「${file.name}」内容为空。`));continue;}
    uploadingCount++;syncAvailability();
    try{
      const res=await fetch(`/api/lab/upload?sessionId=${encodeURIComponent(origin)}&name=${encodeURIComponent(file.name||'upload.bin')}`,{
        method:'POST',
        headers:{'content-type':file.type||'application/octet-stream'},
        body:file,
      });
      if(res.status===401){location.assign('/login');return;}
      const data=await res.json();
      if(!res.ok)throw Error(data.error||'文件上传失败');
      const cur=pendingAttachmentsBySession.get(origin)||[];
      cur.push(data);
      pendingAttachmentsBySession.set(origin,cur);
      if(origin===sessionId){renderAttachments();fitInput();}
    }catch(error){
      if(origin===sessionId)showError(error);
    }finally{
      uploadingCount=Math.max(0,uploadingCount-1);
      syncAvailability();
    }
  }
}
function syncWorkerModelLabel(options,currentId){
  const found=options?.find(o=>o.id===currentId);
  const short=found?found.label:currentId;
  const full=found?.tag?`${found.label} · ${found.tag}`:short;
  $('worker-model-label').textContent=short||'';
  $('worker-model').title=full?`Worker 执行模型：${full}`:'切换 Worker 执行模型';
}
function renderWorkerModels(data){
  const wrap=$('worker-model-wrap'),select=$('worker-model');
  if(viewerRole!=='admin'||!data?.workerModels?.options?.length){
    wrap.hidden=true;workerModelSignature='';return;
  }
  wrap.hidden=false;
  const {current,options}=data.workerModels;
  const sig=JSON.stringify([current,options]);
  if(sig!==workerModelSignature&&document.activeElement!==select){
    workerModelSignature=sig;
    select.innerHTML=options.map(opt=>{
      const label=opt.tag?`${opt.label} · ${opt.tag}`:opt.label;
      return `<option value="${esc(opt.id)}">${esc(label)}</option>`;
    }).join('');
  }
  if(!workerModelBusy&&select.value!==current&&options.some(o=>o.id===current))select.value=current;
  syncWorkerModelLabel(options,select.value||current);
}
function effectiveTheme(){
  if(root.dataset.theme==='dark'||root.dataset.theme==='light')return root.dataset.theme;
  return matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light';
}
function openLiveDuplex(){
  if(viewerRole!=='admin'||!fresh||!sessionId||liveDialog.open)return;
  voice.cancel();clearErrors();
  const frame=$('live-frame');
  frame.src=`/lab/live?session=${encodeURIComponent(sessionId)}&embed=1&autostart=1&debug=0&theme=${effectiveTheme()}`;
  liveDialog.showModal();
}
function closeLiveDuplex(){
  if(liveDialog.open)liveDialog.close();
}
const voice=createVoiceInput({
  compose:$('compose'),button:$('voice'),bar:$('voice-bar'),wave:$('voice-wave'),
  timer:$('voice-timer'),cancelButton:$('voice-cancel'),doneButton:$('voice-done'),
  isOnline:()=>fresh&&!offline&&navigator.onLine,
  hasServerAsr:()=>Boolean(snapshot?.capabilities?.voiceAsr),
  canUse:()=>!document.body.classList.contains('readonly')&&snapshot?.viewer?.perms?.task!==false,
  getSessionId:()=>sessionId,
  onTranscript:({text,rawText,polished})=>{
    const input=$('input');
    const merged=mergeTranscript(input.value,text,input.selectionStart,input.selectionEnd);
    input.value=merged.value;
    fitInput();rememberDraft();
    input.focus();
    input.setSelectionRange(merged.cursor,merged.cursor);
    if(polished&&rawText&&rawText!==text){
      lastVoicePolish={rawText,polishedText:text,rangeStart:merged.rangeStart,rangeEnd:merged.rangeEnd};
      $('voice-raw').hidden=false;
    }else clearVoicePolish();
    syncAvailability();
  },
  onError:showError,
  onStateChange:next=>{
    if(next==='recording'){clearErrors();clearVoicePolish();}
    else if(next==='idle'){$('input').focus();fitInput();}
    syncAvailability();
  },
});
// 「改一下再发」：把原指令放回输入框，不覆盖已经写了一半的内容。
function editInstruction(text) {
  const input=$('input');
  if(input.value.trim()&&input.value.trim()!==text&&!confirm('输入框里已有内容，替换成原来的指令吗？'))return;
  conversation.collapseInquiry();input.value=text;
  input.dispatchEvent(new Event('input',{bubbles:true}));
  if(drawer.matches(':modal'))closePanel();
  input.focus();
  input.setSelectionRange(text.length,text.length);
}

async function api(path,method='GET',body,timeoutMs=15000) {
  if(method!=='GET'&&(offline||!navigator.onLine||(!fresh&&path!=='/api/lab/sessions')))
    throw Object.assign(Error('尚未同步，请连接后再操作。'),{status:409});
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),timeoutMs);
  try {
    const response=await fetch(path,{method,cache:'no-store',signal:controller.signal,headers:body?{'content-type':'application/json'}:{},body:body?JSON.stringify(body):undefined});
    if(response.status===401){document.body.hidden=true;document.body.inert=true;location.assign('/login');throw Object.assign(Error('请先登录'),{status:401});}
    const result=await response.json();
    if(!response.ok||result.outcome==='error') throw Object.assign(Error(result.error||'请求未成功'),{status:response.status,privateInput:result.privateInput});
    return result;
  } catch(error) {
    if(error.status)throw error;
    disconnected();
    throw Object.assign(Error(method==='GET'?'连接中断，正在重连…':'暂时无法确认结果，正在同步。请勿重复提交。'),{unknown:true});
  } finally {clearTimeout(timer);}
}
const errorTimers={};
// The panel's own notice is only in view while the panel covers the page as a sheet. Docked beside
// the conversation it can sit below the fold, so everything goes to the notice over the conversation.
function showError(error) {
  const node=$(drawer.matches(':modal')?'drawer-error':'error'),text=error.message||String(error);
  node.textContent=text;node.hidden=false;
  // A lost connection keeps its notice until the next successful read; anything else fades by itself.
  clearTimeout(errorTimers[node.id]);
  errorTimers[node.id]=setTimeout(()=>{if(node.textContent===text&&text!==lastConnectionError)node.hidden=true;},8000);
}
function clearErrors() {for(const id of ['error','drawer-error']){$(id).hidden=true;$(id).textContent='';}}
function hideScreen(text) {
  screenEpoch++;
  if(screenUrl){URL.revokeObjectURL(screenUrl);screenUrl=undefined;}
  $('screen').removeAttribute('src');$('screen').hidden=true;$('phone-empty').hidden=false;
  $('phone-empty').textContent=text;$('screen-time').textContent='';
}
function showView(view) {
  firstLanding=false;openedView=view;if(view!=='chat'){voice.cancel();closeLiveDuplex();}closePanel();clearErrors();toggleNav(false);
  $('chat-view').hidden=view!=='chat';$('inbox-view').hidden=view!=='inbox';
  $('results-view').hidden=view!=='results';$('settings').hidden=view!=='personal';
  $('title').hidden=view!=='chat';$('inbox-title').hidden=$('back-chat').hidden=view==='chat';
  $('inbox-title').textContent={inbox:'今天',results:'结果',personal:'我的'}[view]||'';
  for(const b of document.querySelectorAll('[data-view]'))b.setAttribute('aria-pressed',String(b.dataset.view===view));
  markNewChat();syncInbox();home.enter(view);
  if(view==='personal'&&viewerRole==='admin')void personal.open().catch(showError);
  if(view!=='chat')$('inbox-title').focus();else fitInput();
}
// Wide screens remember whether the sidebar is pinned. Narrow screens use a transient sheet.
let navPinned=storage.get('pa-lab-nav')!=='closed', navSheet=false;
const navOpen=()=>narrow.matches?navSheet:navPinned;
function applyNav() {
  const open=navOpen(),label=open?'收起侧栏':'展开侧栏';
  if(!open) {
    // Nothing inside a hidden sidebar may keep the list locked or hold the keyboard focus.
    // Looked up first: ending the menu or the edit takes the focused element away.
    const held=$('sidebar').contains(document.activeElement)||$('session-menu').contains(document.activeElement);
    closeMenu(false);renaming?.cancel();
    if(held) $('toggle-nav').focus();
  }
  root.dataset.nav=open?'open':'closed';
  $('sidebar').inert=!open;$('scrim').hidden=!(open&&narrow.matches);
  $('toggle-nav').setAttribute('aria-expanded',String(open));
  $('toggle-nav').setAttribute('aria-label',label);$('toggle-nav').title=label+'（'+keys('S')+'）';
}
// Called with false wherever a selection should dismiss the sheet; that leaves a pinned sidebar alone.
function toggleNav(open) {
  if(narrow.matches) navSheet=open??!navSheet;
  else if(open===undefined){navPinned=!navPinned;storage.set('pa-lab-nav',navPinned?'open':'closed');}
  applyNav();
}
// The header reminder only matters while the list itself is out of sight.
function syncInbox(count=Number($('inbox-chip-count').textContent)||0) {
  setBadge('inbox',count);$('inbox-chip-count').textContent=count;
  $('open-inbox').dataset.actionable=count>0;$('inbox-chip').hidden=count===0||openedView==='inbox';
}
function fitInput() {
  const input=$('input');
  $('starters').hidden=$('chat-view').dataset.empty!=='true'||!!input.value||currentAttachments().length>0;
  input.style.height='auto';
  input.style.height=Math.min(input.scrollHeight,Math.round(innerHeight*.4))+'px';
}
function setEmpty(empty) {
  $('chat-view').dataset.empty=String(empty);$('welcome').hidden=!empty;$('starters').hidden=!empty||!!$('input').value||currentAttachments().length>0;
  if(empty) $('greeting').textContent=greeting(Number(new Intl.DateTimeFormat('en-GB',{timeZone:TIME_ZONE,hour:'2-digit',hour12:false}).format(new Date())));
}
function markNewChat() {
  const current=sessionRows.find(s=>s.id===sessionId);
  if(openedView==='chat'&&current&&untouched(current)) $('new').setAttribute('aria-current','page');
  else $('new').removeAttribute('aria-current');
}
function setSession(id) {
  if(id===sessionId)return;
  voice.cancel();closeLiveDuplex();clearVoicePolish();
  if(sessionId)rememberDraft();
  generation++;sessionId=id;snapshot=undefined;fresh=false;sessionsSignature='';conversation.clear();
  const saved=readDraft(id);
  if(!drafts.has(id)&&saved?.clientId&&!pendingChats.has(id))
    pendingChats.set(id,{text:saved.text.trim(),id:saved.clientId,unknown:true});
  $('title').textContent='正在读取对话…';$('input').value=drafts.get(id)??saved?.text??'';renderAttachments();fitInput();
  const known=sessionRows.find(s=>s.id===id);setEmpty(Boolean(known&&untouched(known)));
  storage.set('pa-lab-session',id);closePanel();clearErrors();syncAvailability();
}
async function openSession(id) {showView('chat');setSession(id);await refresh();}
async function openTask(id,task) {
  await openSession(id);
  if(sessionId===id && !conversation.focusTask(task)) showError(Error('这项待办已更新，请重新查看待我处理。'));
}
async function makeSession(resumeRecent=false) {
  const previous=generation;
  // The server returns a conversation that is still unused when it has one, so repeated clicks,
  // other tabs and a stale list cannot pile up empty conversations.
  const created=await api('/api/lab/sessions','POST',{resumeRecent,reuseEmpty:true});
  if(previous!==generation) return;
  showView('chat');setSession(created.id);
  if(!created.imported) setEmpty(true);
  await refresh();
  if(sessionId!==created.id) return;
  $('input').focus();
  if(resumeRecent&&!created.imported) showError(Error('最近没有可以接续的微信对话，已打开一个新对话。'));
}
async function newChat(resumeRecent=false) {
  if(creating||document.body.classList.contains('readonly'))return;
  creating=true;
  const buttons=['new','quick-new','import'].map($);
  for(const b of buttons) b.disabled=true;
  try{await makeSession(resumeRecent);}catch(err){showError(err);}
  finally{creating=false;for(const b of buttons) b.disabled=false;}
}
const sessionCells=s=>{
  const id=esc(s.id),title=esc(s.title);
  const badge=s.badge?'<span class="session-badge">'+esc(s.badge)+'</span>':'';
  return '<button class="session-open" type="button" data-session="'+id+'" aria-current="'+(s.id===sessionId)+'" title="'+title+' · '+esc(stamp(s.updated_at))+'">'+badge+title+'</button>'
    +'<button class="session-more" type="button" data-more="'+id+'" aria-haspopup="menu" aria-expanded="false" aria-label="更多操作：'+title+'" title="更多操作">'+icon('more')+'</button>';
};
const sessionRow=s=>'<div class="session" data-current="'+(s.id===sessionId)+'">'+sessionCells(s)+'</div>';
const sessionGroup=g=>'<div role="group" aria-label="'+esc(g.label)+'"><div class="session-group" aria-hidden="true">'+esc(g.label)+'</div>'+g.rows.map(sessionRow).join('')+'</div>';
// An open menu or title field belongs to a row; rebuilding the list would pull it out from under the person.
const listLocked=()=>Boolean(menuFor||renaming);
// Unused conversations stay out of the list; "新对话" reopens one instead of adding another.
function showSessions(rows=sessionRows) {
  sessionRows=rows;markNewChat();
  if(listLocked()) return;
  const groups=groupSessions(matchSessions(rows.filter(s=>!untouched(s)),query),Date.now(),TIME_ZONE);
  const signature=JSON.stringify([sessionId,query,groups]);
  if(signature===sessionsSignature) return;
  sessionsSignature=signature;
  const active=document.activeElement,focused=active?.dataset.session,focusedMore=active?.dataset.more;
  $('sessions').innerHTML=groups.length?groups.map(sessionGroup).join('')
    :'<p class="session-empty">'+(query.trim()?'没有标题匹配的对话。':'还没有对话。')+'</p>';
  const again=focused?'[data-session="'+focused+'"]':focusedMore?'[data-more="'+focusedMore+'"]':'';
  if(again) $('sessions').querySelector(again)?.focus({preventScroll:true});
}
function openMenu(button) {
  const menu=$('session-menu');
  menuFor=button.dataset.more;menu.hidden=false;
  const at=button.getBoundingClientRect();
  menu.style.top=Math.max(8,Math.min(at.bottom+4,innerHeight-menu.offsetHeight-8))+'px';
  menu.style.left=Math.max(8,Math.min(at.left,innerWidth-menu.offsetWidth-8))+'px';
  button.setAttribute('aria-expanded','true');
  menu.querySelector('button').focus();
}
function closeMenu(restoreFocus=true,render=true) {
  if(!menuFor) return;
  const id=menuFor;menuFor=undefined;$('session-menu').hidden=true;
  const button=$('sessions').querySelector('[data-more="'+id+'"]');
  button?.setAttribute('aria-expanded','false');
  if(restoreFocus) button?.focus();
  if(render) showSessions();
}
function startRename(id) {
  const row=$('sessions').querySelector('[data-session="'+id+'"]')?.parentElement,session=sessionRows.find(s=>s.id===id);
  if(!row||!session||renaming) return;
  const input=document.createElement('input');
  input.className='session-rename';input.value=session.title;input.maxLength=60;input.setAttribute('aria-label','对话标题');
  // Afterwards only this row is put back. Rebuilding the whole list when the field loses focus
  // would replace the very button a click is landing on.
  const finish=async(save,refocus)=>{
    if(renaming?.input!==input) return;
    renaming=undefined;
    const title=input.value.replace(/\s+/g,' ').trim();
    if(row.isConnected) row.innerHTML=sessionCells(sessionRows.find(s=>s.id===id)||session);
    if(refocus) row.querySelector('.session-open')?.focus();
    if(!save||!title||title===session.title) return;
    try{await api('/api/lab/sessions/'+encodeURIComponent(id)+'/rename','POST',{title});await refresh();}
    catch(error){showError(error);}
  };
  renaming={input,cancel:()=>void finish(false,false)};
  row.replaceChildren(input);input.focus();input.select();
  input.onkeydown=e=>{
    if(e.isComposing||e.keyCode===229) return;
    if(e.key==='Enter'){e.preventDefault();void finish(true,true);}
    else if(e.key==='Escape'){e.preventDefault();e.stopPropagation();void finish(false,true);}
  };
  input.onblur=()=>void finish(true,false);
  // A field that could not take focus would never see the blur or key that ends the edit.
  if(document.activeElement!==input) void finish(false,false);
}
function askDelete(id) {
  const session=sessionRows.find(s=>s.id===id),dialog=$('confirm');
  if(!session) return;
  if(snapshot?.system.activity.some(t=>t.sessionId===id)){
    showView('inbox');showError(Error('先在「今天」取消未结束的任务，或等它们结束再删除。'));return;
  }
  $('confirm-text').textContent='「'+session.title+'」会从工作台移除，任务轨迹仍然保留。';
  dialog.dataset.session=id;dialog.returnValue='';dialog.showModal();
}
async function removeSession(id) {
  let landed=false;
  // Reads already under way describe a list that is about to change; polling waits until the
  // page has settled on where it lands.
  deleting=true;generation++;
  try {
    await api('/api/lab/sessions/'+encodeURIComponent(id)+'/delete','POST',{});
    drafts.delete(id);storeDraft(id,"");pendingAttachmentsBySession.delete(id);pendingChats.delete(id);sendingSessions.delete(id);optimisticChats.delete(id);recentSubmissions.delete(id);
    sessionRows=sessionRows.filter(s=>s.id!==id);sessionsSignature='';
    // Still looking at the conversation that is gone: land on a fresh one. Someone who has
    // already opened another conversation while the request was out stays where they went.
    if(sessionId===id) {
      const next=await api('/api/lab/sessions','POST',{reuseEmpty:true});
      if(sessionId===id){sessionId=null;showView('chat');setSession(next.id);setEmpty(true);landed=true;}
    }
  } catch(error){showError(error);}
  finally{deleting=false;}
  await refresh();
  if(landed) $('input').focus();
}
async function load() {
  let version=generation;const epoch=connectionEpoch;
  try {
    if(!navigator.onLine){disconnected();return;}
    const {sessions,viewer,updates}=await api('/api/lab/sessions');
    if(version!==generation||epoch!==connectionEpoch)return;
    const identity=JSON.stringify([viewer.role,viewer.subject,viewer.perms]);
    if(viewerIdentity&&identity!==viewerIdentity){
      document.body.hidden=true;document.body.inert=true;location.reload();return;
    }
    viewerIdentity=identity;
    document.body.classList.toggle('guest',viewer.role==='guest');
    viewerRole=viewer.role;offline=false;
    if(!initialized){
      initialized=true;home.restore(viewerRole==='admin');
      $('guest-info').hidden=viewerRole!=='guest';
      if(viewerRole==='guest')$('guest-info').textContent='访客 · '+viewer.label+'。仅能查看自己的对话和结果。'+(viewer.perms.task?'可在授权范围内发起任务。':'当前仅可查看。');
      if(viewerRole==='guest'&&!viewer.perms.task){
        document.body.classList.add('readonly');
        $('guest-info').textContent+=' 需要新任务请联系邀请人。';
      }
      if(preferred&&sessions.some(s=>s.id===preferred))setSession(preferred);
      version=generation;
    }
    if(version!==generation) return;
    if(!sessions.length&&viewerRole==='guest'&&!viewer.perms.task){
      fresh=true;document.body.inert=false;if(firstLanding)showView('personal');return;
    }
    if(!sessionId || !sessions.some(s=>s.id===sessionId)) {
      const id=sessions[0]?.id || (await api('/api/lab/sessions','POST',{})).id;
      if(version!==generation)return;
      setSession(id);version=generation;
    }

    const data=await api('/api/lab/sessions/'+encodeURIComponent(sessionId)+'?view=workspace');
    if(version!==generation||epoch!==connectionEpoch||data.session.id!==sessionId||!navigator.onLine)return;
    if(JSON.stringify([data.viewer.role,data.viewer.subject,data.viewer.perms])!==viewerIdentity){
      document.body.hidden=true;document.body.inert=true;location.reload();return;
    }
    snapshot=data;fresh=true;lastSync=Date.now();document.body.inert=false;
    $('today-heading').textContent=new Intl.DateTimeFormat('zh-CN',{timeZone:TIME_ZONE,month:'long',day:'numeric',weekday:'long'}).format(new Date());
    const badges=new Map(updates.items.map(t=>[t.sessionId,'新结果']));
    for(const t of data.system.activity)if(t.sessionId)badges.set(t.sessionId,t.liveCall?.statusText||status[t.state]||'处理中');
    for(const t of data.inbox)badges.set(t.sessionId,'待处理');
    showSessions(sessions.map(s=>({...s,badge:badges.get(s.id)})));
    $('open-phone').hidden=!data.capabilities.mobile||viewerRole==='guest'&&!viewer.perms.screen;
    $('live-duplex').hidden=viewerRole!=='admin'||!data.capabilities.liveDuplex;
    renderWorkerModels(data);
    for(const b of document.querySelectorAll('[data-mobile]'))b.hidden=!data.capabilities.mobile||viewerRole==='guest';
    if(viewerRole==='admin')void personal.refresh().catch(()=>{});
    if(firstLanding){
      const busy=data.system.activity.length>0;
      showView(location.hash==='#today'||busy&&(!preferred||data.system.activity.some(t=>t.sessionId!==sessionId))?'inbox':'chat');
    }
    if(lastConnectionError) for(const id of ['error','drawer-error']) if($(id).textContent===lastConnectionError) $(id).hidden=true;
    lastConnectionError='';
    $('title').textContent=data.session.title;document.title=data.session.title+' · PA';
    syncInbox(data.inbox.length);
    const merged=withOptimisticTimeline(sessionId,data);
    conversation.render(merged);taskDetail.syncActions();setEmpty(merged.timeline.length===0);
    home.render(data,updates);
    reconcileChat(data);
    if(panel==='phone') renderPhone();
    if(panel==='system') renderSystem();
    if(panel==='detail') void taskDetail.refresh();
  } catch(error) {
    if(version!==generation)return;
    disconnected();
    if(error.status){lastConnectionError=error.message;showError(error);}
  } finally {if(version===generation)syncAvailability();}
}
function refresh() {
  if(deleting) return polling||Promise.resolve();
  if(polling){again=true;return polling;}
  polling=(async()=>{do {again=false;await load();}while(again);})().finally(()=>{polling=undefined;});
  return polling;
}
function disconnected(){
  connectionEpoch++;fresh=false;offline=true;
  hideScreen('连接中断，等待恢复');syncAvailability();
}
function syncAvailability() {
  conversation.setFresh(fresh);
  $('offline').hidden=!offline;
  if(offline)$('offline').textContent=(lastSync?'上次同步 '+stamp(new Date(lastSync).toISOString())+' · ':'')+'暂时无法确认进度，重连后才能操作。';
  for(const b of document.querySelectorAll('#settings button,#new,#quick-new,#import,#confirm .danger,#session-menu button')){
    if(!fresh&&!b.disabled){b.dataset.frozen='';b.disabled=true;}
    if(fresh&&b.hasAttribute('data-frozen')){b.disabled=false;delete b.dataset.frozen;}
  }
  $('personal-view').inert=!fresh;
  const sending=sendingSessions.has(sessionId)||!!pendingChats.get(sessionId)?.unknown;
  const uploading=uploadingCount>0;
  const sendLabel=uploading?'正在上传文件…':sending?'正在发送…':fresh?'发送':'等待连接恢复';
  const label=fresh?'在线':offline?'离线':'连接中';
  if($('service-status').textContent!==label)$('service-status').textContent=label;
  $('service-status').dataset.stale=!fresh;
  const canTask=snapshot?.viewer?.perms?.task!==false&&!document.body.classList.contains('readonly');
  $('send').disabled=!fresh||sending||uploading||voice.state()!=='idle'||!canTask;
  $('send').title=sendLabel;$('send').setAttribute('aria-label',sendLabel);
  const voiceHint=voice.hintText();
  $('input-hint').textContent=voiceHint||(uploading?'正在上传文件…':sending?'正在发送…':modelSwitchNotice?modelSwitchNotice:lastVoicePolish?'已去除口水词 · Enter 发送':fresh?'Enter 发送 · Shift + Enter 换行':snapshot?'连接中断，正在重连…':'正在连接服务…');
  voice.sync();
  $('attach-btn').disabled=!fresh||uploading||voice.state()!=='idle'||!canTask;
  $('file-input').disabled=!fresh||uploading||voice.state()!=='idle'||!canTask;
  $('worker-model').disabled=!fresh||workerModelBusy||viewerRole!=='admin';
  $('live-duplex').disabled=!fresh||!sessionId||voice.state()!=='idle'||viewerRole!=='admin'||!snapshot?.capabilities?.liveDuplex;
  $('open-phone').disabled=!fresh;
  if(!fresh){$('pause').disabled=true;$('resume').disabled=true;$('wake').disabled=true;}
}
async function act(origin,action,body) {
  if(origin!==sessionId || !fresh) throw Error('会话已切换或状态尚未更新，请重试。');
  const version=generation;
  const timeoutMs=(action==='resume'||action==='cancel')?30000:15000;
  const result=await api('/api/lab/sessions/'+encodeURIComponent(origin)+'/'+action,'POST',body,timeoutMs);
  if(version===generation) await refresh();
  return result;
}
function syncPanel() {
  $('open-phone').setAttribute('aria-pressed',String(panel==='phone'));
  $('open-system').setAttribute('aria-pressed',String(panel==='system'));
}
function showDrawer() {if(wide.matches)drawer.show();else drawer.showModal();}
function openPanel(name,title,scope) {
  clearErrors();toggleNav(false);
  if(panel!==name){hideScreen('尚未取得画面');taskDetail.close();}
  panel=name;
  $('drawer-title').textContent=title;$('drawer-scope').textContent=scope;
  for(const n of ['detail','phone','system']) $(n+'-panel').hidden=n!==name;
  if(!drawer.open)showDrawer();
  syncPanel();
}
function releasePanel(){
  if(drawer.open)return;
  panel='';taskDetail.close();hideScreen('尚未取得画面');syncPanel();
}
function closePanel(){if(drawer.open)drawer.close();releasePanel();}
function openDetails(id){openPanel('detail','执行详情','当前任务');return taskDetail.open(id);}
function renderPhone(){
  if(!snapshot)return;
  const p=snapshot.phone;
  if(p.screenBlocked)hideScreen(p.screenBlocked==='private'?'私密流程的画面受到保护':'人工接管期间暂停显示画面');
  const devices={pausing:'正在暂停，等待当前操作结束',paused:'自动执行已暂停，等待交还 PA',running:'设备正被占用',idle:'设备空闲'};
  const occupancy={pa:'PA 正在执行手机任务',device_busy:'设备被占用，当前执行者未确认',unconfirmed:'存在未结束的历史记录，设备占用尚未确认',idle:'设备空闲'};
  $('phone-state').textContent=(p.manualPaused?'人工接管 · ':'')+(p.privateProfile?'正在处理私密资料':
    p.manualPaused?devices[p.state]:occupancy[p.occupancy]||devices[p.state]||p.state);
  $('wake').disabled=!fresh;$('refresh-screen').disabled=!fresh||Boolean(p.screenBlocked);
  $('pause').disabled=!fresh||p.manualPaused;
  $('resume').disabled=!fresh||p.state==='pausing'||!p.manualPaused;
  const affected=snapshot.system.activity.filter(t=>t.taskKind==='mobile_task').length;
  $('pause-scope').textContent='接管会暂停整台手机的自动操作，涉及 '+affected+' 个手机任务。交还设备后，请回到相应任务单独确认验证。';
}
async function getScreen(){
  if(panel!=='phone'||!fresh||document.hidden||screenBusy||snapshot?.phone.screenBlocked)return;
  const epoch=screenEpoch;screenBusy=true;
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),15000);
  try {
    const response=await fetch('/api/lab/screen',{cache:'no-store',signal:controller.signal});
    if(!response.ok)throw Error((await response.json()).error||'未取得画面');
    const data=await response.blob();
    if(epoch!==screenEpoch||panel!=='phone'||!fresh||document.hidden||snapshot?.phone.screenBlocked)return;
    if(screenUrl)URL.revokeObjectURL(screenUrl);
    screenUrl=URL.createObjectURL(data);$('screen').src=screenUrl;$('screen').hidden=false;$('phone-empty').hidden=true;
    $('screen-time').textContent=(response.headers.get('x-screen-source')==='worker'?'最近一次执行画面':'当前手机画面')+' · '+stamp(response.headers.get('x-captured-at'));
  } catch(error){if(epoch===screenEpoch)hideScreen(error?.name==='AbortError'?'读取手机画面超时':error.message);}
  finally{clearTimeout(timer);screenBusy=false;}
}
const casesState={open:'跟踪中',notifying:'等待微信通知回执',closed:'已结案',stopped:'已停止跟踪'};
const facts={pending:'审核中',submitted:'申请已提交',approved:'审核通过',rejected:'审核未通过',unclear:'短信未给出结论'};
function renderSystem(){
  if(!snapshot?.system)return;
  const s=snapshot.system,c=s.counts;
  const last=row=>row?(status[row.status]||row.status)+' · '+stamp(row.endedAt):'尚无记录';
  const picture={observed:'已取得画面',unknown:'尚未验证',error:'上次读取失败',stale:'上次画面已过期',protected:'画面受保护'};
  const entries=[
    ['本机服务','已运行 '+duration(s.uptimeSec*1000)],
    ['微信入口',s.channel.weixinEnabled?'已配置':'已关闭'],
    ['理解与分派',s.router.name+' · 最近 '+last(s.router.last)],
    ['任务执行',s.worker.runtime+' · '+s.worker.model+' · 最近 '+last(s.worker.last)],
    ['手机设备',(s.phone.manualPaused?'人工已接管':{pa:'PA 正在执行',device_busy:'设备被占用，执行者未确认',unconfirmed:'占用状态未确认',idle:'设备空闲'}[s.phone.occupancy]||'占用状态未确认')+' · '+(picture[s.phone.observation.state]||'尚未验证')],
    ['最近一次回传',last(s.result.last)],
  ];
  const activity=s.activity.map(a=>{
    const label=esc(a.liveCall?.statusText||(a.queuePosition?'排队第 '+a.queuePosition+' 位':status[a.state]||a.state));
    const stepBadge=Number.isInteger(a.stepCount)&&a.stepCount>0?'第 '+Number(a.stepCount)+' 步':'';
    const detail=[label,stepBadge,a.progress&&esc(a.progress),esc(a.source)].filter(Boolean).join(' · ');
    const nav=a.sessionId?'<button data-open-session="'+esc(a.sessionId)+'" data-task="'+(a.kind==='task'?esc(a.id):'')+'">进入对话</button>'
      :a.kind==='task'?'<a href="/tasks#'+encodeURIComponent(a.id)+'">查看任务</a>':'';
    return '<li><b>'+esc(a.title)+'</b><div class="detail-meta">'+detail+'</div>'+nav+'</li>';
  }).join('');
  const cases=snapshot.cases || [];
  const caseItems=cases.map(item=>{
    const info=[facts[item.decisionFact]??facts[item.latestFact],{unavailable:'手机暂时不可读',binding_changed:'微信绑定已变更',unchecked:'等待首次检查'}[item.sourceStatus],item.lastChecked&&'最近检查 '+stamp(item.lastChecked)].filter(Boolean);
    return '<li><b>'+esc(item.goal)+'</b><div>'+esc(casesState[item.state]||item.state)+'</div><small>'+esc(info.join(' · '))+'</small></li>';
  }).join('');
  const html='<div class="detail-group">'+entries.map(([k,v])=>'<p><strong>'+k+'</strong><br><span class="detail-meta">'+esc(v)+'</span></p>').join('')+'</div>'
    +'<details class="detail-group" data-group="global"><summary>全局任务 · '+c.executing+' 执行中 · '+c.queued+' 排队 · '+c.watching+' 后台跟进</summary>'
    + (activity?'<ul>'+activity+'</ul>':'<p>没有进行中的任务。</p>')+'</details>'
    +(cases.length?'<details class="detail-group" data-group="cases"><summary>跟踪事项 · '+cases.filter(item=>['open','notifying'].includes(item.state)).length+' 项未结案</summary><ul>'+caseItems+'</ul></details>':'');
  const target=$('system-panel');
  const opened=[...target.querySelectorAll('details[open]')].map(d=>d.dataset.group);
  const focus=document.activeElement;
  const focusedGroup=focus?.closest('summary')?.parentElement.dataset.group;
  const focusedSession=focus?.dataset.openSession,focusedTask=focus?.dataset.task;
  target.innerHTML=html;
  for(const d of target.querySelectorAll('details')){
    d.open=opened.includes(d.dataset.group);
    if(focusedGroup===d.dataset.group)d.querySelector('summary').focus({preventScroll:true});
  }
  if(focusedSession)[...target.querySelectorAll('[data-open-session]')].find(b=>b.dataset.openSession===focusedSession && b.dataset.task===focusedTask)?.focus({preventScroll:true});
}
function rememberDraft(){
  if(!sessionId)return;
  const text=$('input').value;
  if(draftAllowed(text))drafts.set(sessionId,text);else drafts.delete(sessionId);
  storeDraft(sessionId,text,pendingChats.get(sessionId));
}
function clearDraft(origin,text){
  if(origin===sessionId&&$('input').value.trim()===text){
    $('input').value='';fitInput();drafts.delete(origin);storeDraft(origin,'');
  }else if(drafts.get(origin)?.trim()===text){drafts.delete(origin);storeDraft(origin,'');}
}
function reconcileChat(data){
  const pending=pendingChats.get(sessionId);
  if(!pending||sendingSessions.has(sessionId))return;
  if(data.messages.some(m=>m.clientId===pending.id)){
    clearDraft(sessionId,pending.text);pendingChats.delete(sessionId);clearErrors();
  }else pending.unknown=false; // Any explicit retry uses the same server-side deduplication key.
}
function withOptimisticTimeline(origin,data){
  const list=optimisticChats.get(origin);
  if(!list?.length)return data;
  const now=Date.now();
  const seen=new Set((data.messages||[]).map(m=>m.clientId).filter(Boolean));
  const remaining=list.filter(item=>!seen.has(item.id)&&now-item.sentAt<60000);
  if(remaining.length)optimisticChats.set(origin,remaining);
  else optimisticChats.delete(origin);
  if(!remaining.length)return data;
  const extra=[];
  for(const item of remaining){
    extra.push({
      kind:'message',
      key:'opt:'+item.id,
      message:{
        id:'opt:'+item.id,
        at:item.at,
        role:'user',
        text:item.text,
        status:'new',
        imported:false,
        clientId:item.id,
        ...(item.attachments?.length?{attachments:item.attachments}:{}),
      },
    });
    extra.push({
      kind:'request',
      key:'opt-work:'+item.id,
      task:{
        id:'opt:'+item.id,
        kind:'request',
        title:'处理这条指示',
        state:'routing',
        startedAt:item.at,
        progress:'正在理解指令…',
      },
      imported:false,
      messages:[],
      canCancel:false,
      canAnswer:false,
    });
  }
  return {...data,timeline:[...(data.timeline||[]),...extra]};
}
function renderOptimisticNow(origin){
  if(origin!==sessionId||!snapshot)return;
  const merged=withOptimisticTimeline(origin,snapshot);
  conversation.render(merged);
  setEmpty(merged.timeline.length===0);
  $('messages').scrollTop=$('messages').scrollHeight;
}
function dropOptimistic(origin,id){
  const list=optimisticChats.get(origin);
  if(!list?.length)return;
  const next=list.filter(item=>item.id!==id);
  if(next.length)optimisticChats.set(origin,next);
  else optimisticChats.delete(origin);
  renderOptimisticNow(origin);
}
$('compose').onsubmit=async event=>{
  event.preventDefault();
  const origin=sessionId;
  if(!fresh||!origin||sendingSessions.has(origin)||uploadingCount>0||voice.state()!=='idle')return;
  const rawText=$('input').value.trim();
  const atts=[...currentAttachments(origin)];
  if(!rawText&&!atts.length)return;
  const text=rawText||`请查看上传的文件：${atts.map(a=>a.name).join('、')}`;
  const attKey=atts.map(a=>a.id).join(',');
  const recent=recentSubmissions.get(origin);
  if(recent&&Date.now()-recent.at<DUPLICATE_SUBMIT_WINDOW_MS&&recent.text===text&&recent.attKey===attKey){
    showError(Error('刚才已发送相同指令，正在理解中，请勿重复提交。'));
    return;
  }
  clearVoicePolish();
  const pending=pendingChats.get(origin);
  if(pending?.unknown)return;
  const id=pending?.text===text?pending.id:crypto.randomUUID();
  pendingChats.set(origin,{text,id});rememberDraft();sendingSessions.set(origin,id);clearErrors();syncAvailability();
  const optEntry={id,text,at:new Date().toISOString(),sentAt:Date.now(),attachments:atts};
  optimisticChats.set(origin,[...(optimisticChats.get(origin)||[]).filter(x=>x.id!==id),optEntry]);
  renderOptimisticNow(origin);
  try {
    // 服务端收到后立刻返回 202；拿到 202 即清空输入框并释放发送按钮，不卡在后续轮询刷新上。
    await api('/api/lab/sessions/'+encodeURIComponent(origin)+'/chat','POST',{text,clientId:id,...(atts.length?{attachments:atts.map(a=>a.id)}:{})});
    recentSubmissions.set(origin,{text,attKey,at:Date.now(),id});
    pendingChats.delete(origin);
    pendingAttachmentsBySession.delete(origin);
    if(origin===sessionId)renderAttachments();
    clearDraft(origin,rawText);
    if(origin===sessionId){$('messages').scrollTop=$('messages').scrollHeight;void refresh();}
  }catch(error){
    if(!error.unknown)dropOptimistic(origin,id);
    if(error.privateInput){clearDraft(origin,rawText);pendingChats.delete(origin);}
    if(error.unknown)pendingChats.set(origin,{id,text,unknown:true});
    if(origin===sessionId)showError(error);
  }
  finally{if(sendingSessions.get(origin)===id)sendingSessions.delete(origin);syncAvailability();}
};
$('input').onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&e.keyCode!==229){e.preventDefault();$('compose').requestSubmit();}};
$('input').addEventListener('input',()=>{if(lastVoicePolish||modelSwitchNotice){clearVoicePolish();modelSwitchNotice='';syncAvailability();}fitInput();rememberDraft();});
$('worker-model').onchange=async e=>{
  const nextModel=e.target.value,prevModel=snapshot?.workerModels?.current;
  if(!nextModel||nextModel===prevModel||workerModelBusy)return;
  syncWorkerModelLabel(snapshot?.workerModels?.options,nextModel);
  workerModelBusy=true;clearErrors();syncAvailability();
  try{
    const res=await api('/api/lab/worker-model','POST',{model:nextModel});
    if(snapshot?.workerModels)snapshot.workerModels.current=res.current;
    if(snapshot?.system?.worker)snapshot.system.worker.model=res.current;
    syncWorkerModelLabel(res.options,res.current);
    const picked=res.options?.find(o=>o.id===res.current)?.label||res.current;
    modelSwitchNotice=`Worker 已切换为 ${picked}`;
    setTimeout(()=>{if(modelSwitchNotice===`Worker 已切换为 ${picked}`){modelSwitchNotice='';syncAvailability();}},3600);
    if(panel==='system')renderSystem();
  }catch(error){
    if(prevModel){$('worker-model').value=prevModel;syncWorkerModelLabel(snapshot?.workerModels?.options,prevModel);}
    showError(error);
  }finally{workerModelBusy=false;syncAvailability();}
};
$('attach-btn').onclick=()=>$('file-input').click();
$('file-input').onchange=e=>{
  const files=e.target.files;
  if(files?.length)void uploadFiles(files);
  e.target.value='';
};
$('attach-list').onclick=e=>{
  const btn=e.target.closest('[data-remove-att]');
  if(!btn||!sessionId)return;
  const attId=btn.dataset.removeAtt;
  const next=currentAttachments(sessionId).filter(a=>a.id!==attId);
  if(next.length)pendingAttachmentsBySession.set(sessionId,next);
  else pendingAttachmentsBySession.delete(sessionId);
  renderAttachments();fitInput();syncAvailability();$('input').focus();
};
$('input').addEventListener('paste',e=>{
  const files=[...(e.clipboardData?.files||[])];
  if(files.length){e.preventDefault();void uploadFiles(files);}
});
$('compose').addEventListener('dragover',e=>{
  if(e.dataTransfer?.types?.includes('Files')){e.preventDefault();$('compose').dataset.drag='true';}
});
$('compose').addEventListener('dragleave',e=>{
  if(!e.currentTarget.contains(e.relatedTarget))delete $('compose').dataset.drag;
});
$('compose').addEventListener('drop',e=>{
  delete $('compose').dataset.drag;
  if(e.dataTransfer?.files?.length){e.preventDefault();void uploadFiles(e.dataTransfer.files);}
});
$('live-duplex').onclick=openLiveDuplex;
$('close-live').onclick=closeLiveDuplex;
liveDialog.addEventListener('close',()=>{
  const frame=$('live-frame');
  if(frame.getAttribute('src')&&frame.getAttribute('src')!=='about:blank')frame.src='about:blank';
  if(!$('live-duplex').hidden)$('live-duplex').focus({preventScroll:true});
  void refresh();
});
addEventListener('message',e=>{
  if(e.origin!==location.origin||!e.data||typeof e.data!=='object')return;
  if(e.data.type==='pa-live-close'){closeLiveDuplex();}
  else if(e.data.type==='pa-live-sync'){
    if(typeof e.data.sessionId==='string'&&e.data.sessionId&&e.data.sessionId!==sessionId)void openSession(e.data.sessionId);
    else void refresh();
  }
});
$('voice-raw').onclick=()=>{
  if(!lastVoicePolish)return;
  const input=$('input'), {rawText,polishedText,rangeStart,rangeEnd}=lastVoicePolish;
  const val=input.value;
  if(val.slice(rangeStart,rangeEnd)===polishedText){
    input.value=val.slice(0,rangeStart)+rawText+val.slice(rangeEnd);
    const end=rangeStart+rawText.length;
    input.setSelectionRange(end,end);
  }else{
    input.value=rawText;
    input.setSelectionRange(rawText.length,rawText.length);
  }
  clearVoicePolish();fitInput();rememberDraft();syncAvailability();input.focus();
};
addEventListener('resize',fitInput);
$('new').onclick=$('quick-new').onclick=()=>void newChat();
$('import').onclick=()=>{if(!fresh||viewerRole!=='admin')return;showView('personal');void personal.importWeixin().catch(showError);};
$('starters').onclick=e=>{
  const b=e.target.closest('button');
  if(!b||$('input').value) return;
  $('input').value=b.textContent;fitInput();rememberDraft();$('input').focus();
};
$('sessions').onclick=e=>{
  const more=e.target.closest('[data-more]'),open=e.target.closest('[data-session]');
  if(more) {
    const id=more.dataset.more,same=menuFor===id;
    closeMenu(false);
    if(!same) openMenu($('sessions').querySelector('[data-more="'+id+'"]'));
  } else if(open) void openSession(open.dataset.session);
};
$('session-search').oninput=e=>{query=e.target.value;showSessions();};
$('session-menu').onclick=e=>{
  const act=e.target.closest('[data-act]')?.dataset.act,id=menuFor;
  if(!act||!id) return;
  closeMenu(false);
  if(act==='rename') startRename(id);else askDelete(id);
};
$('session-menu').onkeydown=e=>{
  const items=[...$('session-menu').querySelectorAll('button')],at=items.indexOf(document.activeElement);
  if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();items[(at+(e.key==='ArrowDown'?1:-1)+items.length)%items.length].focus();}
  else if(e.key==='Home'||e.key==='End'){e.preventDefault();items.at(e.key==='Home'?0:-1).focus();}
  // Tab then carries on from the row the menu belongs to.
  else if(e.key==='Tab') closeMenu();
};
// A press outside dismisses the menu. Changes that arrived while it was open are drawn only after
// that click has landed; rebuilding the list on the press would replace the row being clicked.
document.addEventListener('pointerdown',e=>{
  if(!menuFor||e.target.closest('#session-menu,[data-more]')) return;
  closeMenu(false,false);
  document.addEventListener('click',()=>showSessions(),{once:true});
});
$('confirm').addEventListener('close',()=>{
  const dialog=$('confirm'),id=dialog.dataset.session;
  delete dialog.dataset.session;
  if(!id) return;
  if(dialog.returnValue==='delete') void removeSession(id);
  else $('sessions').querySelector('[data-more="'+id+'"]')?.focus();
});
$('error').onclick=()=>{$('error').hidden=true;};
$('toggle-nav').onclick=()=>toggleNav();
$('scrim').onclick=()=>toggleNav(false);
narrow.addEventListener('change',()=>{navSheet=false;applyNav();});
wide.addEventListener('change',()=>{
  if(!drawer.open) return;
  // Re-opening in the other mode must not take the keyboard away from the conversation.
  const active=document.activeElement;
  drawer.close();showDrawer();
  if(!drawer.matches(':modal')&&active&&!drawer.contains(active)) active.focus?.();
});
const themes={auto:'跟随系统',light:'浅色',dark:'深色'};
let theme=root.dataset.theme||'auto';
function applyTheme() {
  if(theme==='auto') delete root.dataset.theme;else root.dataset.theme=theme;
  $('theme-label').textContent='外观：'+themes[theme];
}
$('theme').onclick=()=>{
  const order=Object.keys(themes);
  theme=order[(order.indexOf(theme)+1)%order.length];
  if(theme==='auto') storage.set('pa-lab-theme',null);else storage.set('pa-lab-theme',theme);
  applyTheme();
};
document.addEventListener('keydown',e=>{
  if(e.isComposing||e.keyCode===229||$('confirm').open||liveDialog.open) return;
  const mod=e.metaKey||e.ctrlKey;
  if(mod&&e.shiftKey&&e.code==='KeyS'){e.preventDefault();toggleNav();}
  else if(mod&&e.shiftKey&&e.code==='KeyO'){e.preventDefault();void newChat();}
  else if(mod&&!e.shiftKey&&!e.altKey&&e.code==='KeyK') {
    e.preventDefault();closeMenu(false);
    if(!navOpen()) toggleNav(narrow.matches?true:undefined);
    $('session-search').focus();$('session-search').select();
  } else if(e.key==='Escape') {
    if(voice.state()==='recording'){e.preventDefault();voice.cancel();}
    else if(menuFor) closeMenu();
    else if(drawer.matches(':modal')) return;
    // A docked panel closes on Escape, except when the key belongs to a text field outside it.
    else if(drawer.open&&(drawer.contains(e.target)||!e.target.closest?.('input,textarea'))) closePanel();
    else if(narrow.matches&&navSheet){toggleNav(false);$('toggle-nav').focus();}
  }
});
for(const b of document.querySelectorAll('[data-view]'))b.onclick=()=>{showView(b.dataset.view);void refresh();};
$('inbox-chip').onclick=()=>{showView('inbox');void refresh();};
$('back-chat').onclick=()=>{showView('chat');if(!$('inquiry-dock').hidden)$('inquiry-dock').querySelector('textarea,button')?.focus();else $('input').focus();};
$('open-system').onclick=()=>{if(panel==='system'){closePanel();return;}openPanel('system','系统状态','所有会话');renderSystem();};
$('system-panel').onclick=e=>{
  const b=e.target.closest('[data-open-session]');
  if(b){if(b.dataset.task)void openTask(b.dataset.openSession,b.dataset.task);else void openSession(b.dataset.openSession);}
};
$('open-phone').onclick=()=>{if(panel==='phone'){closePanel();return;}openPanel('phone','手机画面','设备控制');renderPhone();void getScreen();};
$('close-drawer').onclick=closePanel;
drawer.addEventListener('close',releasePanel);
// A press and release on the dimmed area around the modal sheet dismisses it. A drag that starts
// inside the sheet, such as a text selection, does not.
let pressedOutside=false;
const outsideSheet=e=>{
  if(e.target!==drawer||!drawer.matches(':modal')) return false;
  const box=drawer.getBoundingClientRect();
  return e.clientX<box.left||e.clientX>box.right||e.clientY<box.top||e.clientY>box.bottom;
};
drawer.addEventListener('pointerdown',e=>{pressedOutside=outsideSheet(e);});
drawer.addEventListener('click',e=>{if(pressedOutside&&outsideSheet(e))closePanel();pressedOutside=false;});
for(const action of ['pause','resume','wake']) $(action).onclick=async()=>{
  const origin=sessionId;$(action).disabled=true;clearErrors();hideScreen('等待最新设备状态');
  try{
    const result=await act(origin,action,{});
    if(action==='wake'){
      if(result?.message && origin===sessionId)hideScreen(result.message);
      await getScreen();
      if(result?.message && origin===sessionId && $('screen').hidden)$('phone-empty').textContent=result.message;
    }
  }
  catch(error){if(origin===sessionId)showError(error);}
  finally{if(origin===sessionId && panel==='phone')renderPhone();}
};
$('refresh-screen').onclick=getScreen;
document.addEventListener('visibilitychange',()=>{
  if(document.hidden){voice.cancel();if(viewerRole==='guest')document.body.inert=true;connectionEpoch++;fresh=false;syncAvailability();hideScreen('等待读取最新画面');}
  else void refresh().then(getScreen);
});
addEventListener('offline',disconnected);
addEventListener('online',()=>void refresh());
addEventListener('pageshow',e=>{if(e.persisted){disconnected();void refresh();}});
applyNav();applyTheme();fitInput();syncAvailability();
$('quick-new').title='新对话（'+keys('O')+'）';
void refresh();
setInterval(()=>{if(!document.hidden&&!polling)void refresh();},2000);
setInterval(getScreen,5000);
