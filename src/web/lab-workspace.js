import {createConversation} from './conversation.js';
import {createTaskDetail} from './detail.js';

const $ = id => document.getElementById(id);
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const status={routing:'理解指示中',stopping:'正在停止',interrupted:'执行已中断',idle:'空闲',paused:'已暂停',pausing:'正在暂停',running:'正在执行',queued:'等待执行',success:'完成',done:'已完成',failed:'未完成',error:'执行失败',blocked:'规则阻止',waiting_user:'等待你处理',incomplete:'尚未完成',cancelled:'已取消',waiting_event:'等待事件',new:'已收到',delivered:'已派发',replied:'已回复'};
const names={device_queue:'等待 Redmi',recovery_skip:'跳过已被后续指示替代的重试',receive:'收到指示',route:'理解与分派',worker:'执行任务',approval_policy:'检查动作权限',approval_wait:'等待审批',answer_wait:'等待你处理',result_send:'回传结果',execute:'本次手机执行',connect:'连接手机',launch_app:'启动应用',get_state:'读取页面',screenshot:'保存页面证据',achat:'模型判断',inference_attempt:'模型请求',backoff:'重试前等待',agent_run:'手机操作过程',tool_policy:'动作检查',click:'点击',type:'输入搜索词',system_button:'返回 / 搜索',swipe:'滑动',complete:'结束本轮读取',evidence:'核实页面信息',restore_keyboard:'恢复输入法',wait:'等待页面加载'};
Object.assign(names,{
 private_intake:'等待私密填写',private_fill:'填写并核对私密资料',registration_review:'在手机上复核报名',
 public_homepage_model:'模型识别官网',public_homepage_parse:'读取官网判断',public_homepage_check:'检查官网地址',
 public_page_read:'抓取公开网页',public_link_selection:'筛选同站链接',public_summary_model:'模型核对网页',
 public_search_request:'等待公开检索服务',public_retry_wait:'等待限流重试',
 public_response_check:'核对模型响应',public_result_check:'核验结论与来源',
});

const why={registration_choice:'等待选择票种',registration_form:'等待处理报名表',mobile_busy:'Redmi 正被其他任务使用',mobile_paused:'手机已暂停，等待继续执行',mobile_user_wait:'前一个手机任务等待人工处理',mobile_queue:'等待前面的手机任务',worker_capacity:'等待执行名额',device_ready:'已轮到本任务',waiting_device:'手机被占用，已重新排队',router_error:'理解与分派调用失败',explicit_approval_required:'需要本次动作的明确同意',ok:'',policy_rejected:'命中操作规则',stale_target:'页面已变化，旧目标被拒绝',search_only:'只允许在搜索框输入',human_verification:'等待手动处理手机上的验证或登录',manual_takeover:'你请求了手动接管',evidence_incomplete:'页面证据不完整',verification_blocked:'页面核实被阻止',provider_rate_limit:'模型限流',channel_accepted:'接口已接受',user_answered:'已收到你的回复',read_or_configured_auto:'只读动作可执行',failed:'未完成',waiting_user:'等待你处理'};
Object.assign(why,{private_input:'等待私密填写或在手机上接管',private_fill:'等待手机表单就绪',private_review:'请在手机上核对',manual_profile:'已停止自动填写'});
Object.assign(status, {channel_accepted:'渠道已接受', pending_delivery:'待回传', delivery_discarded:'已跳过',
  delivery_unknown:'送达待核实', unfinished:'未记录结束', unknown:'未记录结果', preview_ready:'读取完成',
  reported_success:'工具报告成功', reported_failure:'工具报告失败', ticket_taken:'已取号'});
Object.assign(names,{virtual_display:'准备手机画面',check_lock:'检查设备占用'});
const timeFormat=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Singapore',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
const stamp=value=>Number.isFinite(Date.parse(value))?timeFormat.format(new Date(value)):'';
const duration=ms=>ms<1000?Math.round(ms)+' 毫秒':ms<60000?(ms/1000).toFixed(1)+' 秒':Math.floor(ms/60000)+' 分 '+Math.floor((ms%60000)/1000)+' 秒';
const drafts=new Map();
const pendingChats=new Map();
let sessionId=localStorage.getItem('pa-lab-session'), generation=0, snapshot, fresh=false;
let screenUrl, screenEpoch=0, screenBusy=false, panel='', openedView='chat', sessionsSignature='';
let polling, again=false, lastConnectionError='';
const taskDetail=createTaskDetail({panel:$('detail-panel'),api,status,names,why,esc,stamp,duration,
  liveState:id=>snapshot?.system?.activity.find(item=>item.id===id)?.state});
const conversation=createConversation({messages:$('messages'),inbox:$('inbox-list'),status,names,why,
  onDetails:openDetails,onOpenTask:openTask,onAction:act,onError:showError});

async function api(path,method='GET',body) {
  const response=await fetch(path,{method,cache:'no-store',headers:body?{'content-type':'application/json'}:{},body:body?JSON.stringify(body):undefined});
  if(response.status===401){location.assign('/login');throw Error('请先登录');}
  const result=await response.json();
  if(!response.ok||result.outcome==='error') throw Error(result.error||'请求未成功');
  return result;
}
function showError(error) {
  const node=$(panel?'drawer-error':'error');node.textContent=error.message||String(error);node.hidden=false;
}
function clearErrors() {for(const id of ['error','drawer-error']){$(id).hidden=true;$(id).textContent='';}}
function hideScreen(text) {
  screenEpoch++;
  if(screenUrl){URL.revokeObjectURL(screenUrl);screenUrl=undefined;}
  $('screen').removeAttribute('src');$('screen').hidden=true;$('phone-empty').hidden=false;
  $('phone-empty').textContent=text;$('screen-time').textContent='';
}
function showView(view) {
  openedView=view;closePanel();clearErrors();toggleNav(false);
  $('chat-view').hidden=view!=='chat';$('inbox-view').hidden=view!=='inbox';
  $('open-inbox').setAttribute('aria-pressed',String(view==='inbox'));
  if(view==='inbox') $('inbox-title').focus();
}
function toggleNav(open) {$('sidebar').classList.toggle('open',open);$('toggle-nav').setAttribute('aria-expanded',String(open));}
function setSession(id) {
  if(id===sessionId)return;
  if(sessionId) drafts.set(sessionId,$('input').value);
  generation++;sessionId=id;snapshot=undefined;fresh=false;sessionsSignature='';conversation.clear();
  $('title').textContent='正在读取对话…';$('input').value=drafts.get(id)||'';
  localStorage.setItem('pa-lab-session',id);closePanel();clearErrors();syncAvailability();
}
async function openSession(id) {showView('chat');setSession(id);await refresh();}
async function openTask(id,task) {
  await openSession(id);
  if(sessionId===id && !conversation.focusTask(task)) showError(Error('这项待办已更新，请重新查看待我处理。'));
}
async function makeSession(resumeRecent=false) {
  const previous=generation;
  const created=await api('/api/lab/sessions','POST',{resumeRecent});
  if(previous!==generation) return;
  await openSession(created.id);
  if(sessionId===created.id) $('input').focus();
}
function showSessions(rows) {
  const signature=JSON.stringify([sessionId,rows]);
  if(signature===sessionsSignature) return;
  sessionsSignature=signature;
  const focused=document.activeElement?.dataset.session;
  $('sessions').innerHTML=rows.map(s=>'<button data-session="'+esc(s.id)+'" aria-current="'+(s.id===sessionId)+'">'+esc(s.title)+'<small>'+esc(stamp(s.updated_at))+'</small></button>').join('');
  if(focused) [...$('sessions').children].find(b=>b.dataset.session===focused)?.focus({preventScroll:true});
}
async function load() {
  let version=generation;
  try {
    const {sessions,viewer}=await api('/api/lab/sessions');
    document.body.classList.toggle('guest',viewer?.role==='guest'); // 访客看不到只给管理员的入口
    if(version!==generation) return;
    if(!sessionId || !sessions.some(s=>s.id===sessionId)) {
      const id=sessions[0]?.id || (await api('/api/lab/sessions','POST',{})).id;
      if(version!==generation)return;
      setSession(id);version=generation;
    }
    showSessions(sessions);
    const data=await api('/api/lab/sessions/'+encodeURIComponent(sessionId)+'?view=workspace');
    if(version!==generation || data.session.id!==sessionId) return;
    snapshot=data;fresh=true;
    if(lastConnectionError && $('error').textContent===lastConnectionError) $('error').hidden=true;
    lastConnectionError='';
    $('title').textContent=data.session.title;
    const inboxCount=data.inbox.length;
    $('inbox-count').textContent=inboxCount;
    $('open-inbox').dataset.actionable=inboxCount>0;
    conversation.render(data);
    if(panel==='phone') renderPhone();
    if(panel==='system') renderSystem();
    if(panel==='detail') void taskDetail.refresh();
  } catch(error) {
    if(version!==generation)return;
    fresh=false;hideScreen('连接中断，等待恢复');
    lastConnectionError=error.message;showError(error);
  } finally {if(version===generation)syncAvailability();}
}
function refresh() {
  if(polling){again=true;return polling;}
  polling=(async()=>{do {again=false;await load();}while(again);})().finally(()=>{polling=undefined;});
  return polling;
}
function syncAvailability() {
  $('service-status').textContent=fresh?'● 服务在线':snapshot?'连接中断 · 上次状态':'连接中';
  $('service-status').dataset.stale=!fresh;
  $('send').disabled=!fresh||Boolean($('compose').dataset.sending);
  $('open-phone').disabled=!fresh;
  if(!fresh){$('pause').disabled=true;$('resume').disabled=true;$('wake').disabled=true;}
}
async function act(origin,action,body) {
  if(origin!==sessionId || !fresh) throw Error('会话已切换或状态尚未更新，请重试。');
  const version=generation;
  const result=await api('/api/lab/sessions/'+encodeURIComponent(origin)+'/'+action,'POST',body);
  if(version===generation) await refresh();
  return result;
}
const drawer=$('drawer');
function openPanel(name,title,scope) {
  clearErrors();toggleNav(false);
  if(panel!==name){hideScreen('尚未取得画面');taskDetail.close();}
  panel=name;
  $('drawer-title').textContent=title;$('drawer-scope').textContent=scope;
  for(const n of ['detail','phone','system']) $(n+'-panel').hidden=n!==name;
  if(!drawer.open)drawer.showModal();
}
function releasePanel(){
  if(drawer.open)return;
  panel='';taskDetail.close();hideScreen('尚未取得画面');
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
  $('resume').disabled=!fresh||p.state==='pausing'||(!p.manualPaused&&(p.privateProfile||!snapshot.tasks.some(t=>t.state==='waiting_user'&&['human_verification','manual_takeover'].includes(t.waitReason))));
}
async function getScreen(){
  if(panel!=='phone'||!fresh||document.hidden||screenBusy||snapshot?.phone.screenBlocked)return;
  const epoch=screenEpoch;screenBusy=true;
  try {
    const response=await fetch('/api/lab/screen',{cache:'no-store'});
    if(!response.ok)throw Error((await response.json()).error||'未取得画面');
    const data=await response.blob();
    if(epoch!==screenEpoch||panel!=='phone'||!fresh||document.hidden||snapshot?.phone.screenBlocked)return;
    if(screenUrl)URL.revokeObjectURL(screenUrl);
    screenUrl=URL.createObjectURL(data);$('screen').src=screenUrl;$('screen').hidden=false;$('phone-empty').hidden=true;
    $('screen-time').textContent=(response.headers.get('x-screen-source')==='worker'?'最近一次执行画面':'当前手机画面')+' · '+stamp(response.headers.get('x-captured-at'));
  } catch(error){if(epoch===screenEpoch)hideScreen(error.message);}
  finally{screenBusy=false;}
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
    const label=esc(a.queuePosition?'排队第 '+a.queuePosition+' 位':status[a.state]||a.state);
    const nav=a.sessionId?'<button data-open-session="'+esc(a.sessionId)+'" data-task="'+(a.kind==='task'?esc(a.id):'')+'">进入对话</button>'
      :a.kind==='task'?'<a href="/tasks#'+encodeURIComponent(a.id)+'">查看任务</a>':'';
    return '<li><b>'+esc(a.title)+'</b><div class="detail-meta">'+label+' · '+esc(a.source)+'</div>'+nav+'</li>';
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
$('compose').onsubmit=async event=>{
  event.preventDefault();
  if(!fresh||$('compose').dataset.sending)return;
  const text=$('input').value.trim(),origin=sessionId;
  if(!text)return;
  const pending=pendingChats.get(origin);
  const id=pending?.text===text?pending.id:crypto.randomUUID();
  pendingChats.set(origin,{text,id});$('compose').dataset.sending=id;clearErrors();syncAvailability();
  try {
    await act(origin,'chat',{text,clientId:id});
    pendingChats.delete(origin);
    if(origin===sessionId && $('input').value.trim()===text){$('input').value='';drafts.delete(origin);$('messages').scrollTop=$('messages').scrollHeight;}
    else if(drafts.get(origin)?.trim()===text)drafts.delete(origin);
  }catch(error){if(origin===sessionId)showError(error);}
  finally{if($('compose').dataset.sending===id)delete $('compose').dataset.sending;syncAvailability();}
};
$('input').onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();$('compose').requestSubmit();}};
for(const [id,imported] of [['new',false],['import',true]])$(id).onclick=async()=>{
  $(id).disabled=true;try{await makeSession(imported);}catch(err){showError(err);}finally{$(id).disabled=false;}
};
$('sessions').onclick=e=>{const b=e.target.closest('[data-session]');if(b)void openSession(b.dataset.session);};
$('toggle-nav').onclick=()=>toggleNav(!$('sidebar').classList.contains('open'));
document.addEventListener('keydown',e=>{if(e.key==='Escape' && $('sidebar').classList.contains('open')){toggleNav(false);$('toggle-nav').focus();}});
$('open-inbox').onclick=()=>{showView('inbox');void refresh();};
$('back-chat').onclick=()=>{showView('chat');$('input').focus();};
$('open-system').onclick=$('nav-system').onclick=()=>{openPanel('system','系统状态','所有会话');renderSystem();};
$('system-panel').onclick=e=>{
  const b=e.target.closest('[data-open-session]');
  if(b){if(b.dataset.task)void openTask(b.dataset.openSession,b.dataset.task);else void openSession(b.dataset.openSession);}
};
$('open-phone').onclick=()=>{openPanel('phone','手机画面','设备控制');renderPhone();void getScreen();};
$('close-drawer').onclick=closePanel;
drawer.addEventListener('close',releasePanel);
for(const action of ['pause','resume','wake']) $(action).onclick=async()=>{
  const origin=sessionId;$(action).disabled=true;clearErrors();hideScreen('等待最新设备状态');
  try{await act(origin,action,{});if(action==='wake')await getScreen();}
  catch(error){if(origin===sessionId)showError(error);}
  finally{if(origin===sessionId && panel==='phone')renderPhone();}
};
$('refresh-screen').onclick=getScreen;
document.addEventListener('visibilitychange',()=>{
  if(document.hidden)hideScreen('等待读取最新画面');
  else void refresh().then(getScreen);
});
void refresh();
setInterval(()=>{if(!document.hidden&&!polling)void refresh();},2000);
setInterval(getScreen,5000);
