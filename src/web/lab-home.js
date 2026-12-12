const $=id=>document.getElementById(id);
export const storage={
  get(key){try{return localStorage.getItem(key);}catch{return null;}},
  set(key,value){try{if(value===null)localStorage.removeItem(key);else localStorage.setItem(key,value);return true;}catch{return false;}},
};
export function setBadge(view,count) {
  for(const b of document.querySelectorAll('[data-view="'+view+'"] b')){
    b.hidden=!count;b.textContent=count||'';
  }
}

// Only ordinary, unsent chat drafts may outlive a page. Inquiries, verification
// replies and private forms never pass through this path.
const draftKey='pa-draft-v2';
export function draftAllowed(value) {
  const s=value.normalize('NFKC').replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}\s\u2800\ufff9-\ufffb]/gu,'');
  return value.length<=6000&&!/(?:\d.*){4}|@|身份证|证件|地址|住址|验证码|密码|口令|护照|银行卡|手机号|出生日期|私密|密钥|姓名|电话|联系人|登录账号|门牌号|邮箱|电子邮件|通行证|private\.|(?:sk|ak|pk|rk)-|token|bearer|passw(?:or)?d|secret|api.?key|gh[pousr]_|AKIA|LTAI|eyJ|xox[abpr]-|privatekey|authorization/iu.test(s);
}
function saved(){
  if(storage.get('pa-trusted')!=='1')return {};
  try{return Object.fromEntries(Object.entries(JSON.parse(storage.get(draftKey)||'{}'))
    .filter(([,row])=>row?.expires>Date.now()&&typeof row.text==='string'&&draftAllowed(row.text)));}
  catch{return {};}
}
export function storeDraft(id,text,pending){
  if(!id||storage.get('pa-trusted')!=='1'||!$('trust-browser').checked||document.body.classList.contains('guest'))return;
  const rows=saved();
  if(text&&draftAllowed(text))rows[id]={text,expires:Date.now()+86400000,clientId:pending?.text===text.trim()?pending.id:undefined};
  else delete rows[id];
  storage.set(draftKey,JSON.stringify(rows));
}
export function readDraft(id){return $('trust-browser').checked?saved()[id]:undefined;}

export function createHome({api,openTask,openSession,showView,showError,stamp,status,esc,isFresh}) {
  let searchSeq=0,timer,results=[],lastQuery,previous,summary,backTo,notified,items=[];
  const pendingSeen=new Set();
  const option=$('trust-browser');
  const labels=x=>status[x]||'查看记录';
  const go=async row=>{
    if(!row.sessionId){location.assign('/tasks#'+encodeURIComponent(row.id));return;}
    if(row.kind==='request')await openSession(row.sessionId);
    else await openTask(row.sessionId,row.id);
  };
  function mark(row){
    if(!row?.unread||pendingSeen.has(row.id)||document.hidden||!isFresh())return;
    pendingSeen.add(row.id);
    api('/api/lab/seen','POST',{taskId:row.id,version:row.version}).then(()=>{
      row.unread=false;
      for(const r of results)if(r.id===row.id&&r.version===row.version)r.unread=false;
    }).catch(()=>{}).finally(()=>pendingSeen.delete(row.id));
  }
  const observer=new IntersectionObserver(entries=>{
    for(const e of entries)if(e.isIntersecting&&!$('chat-view').hidden)
      mark(items.find(r=>r.id===e.target.dataset.taskId));
  });
  function restore(admin){
    option.checked=admin&&storage.get('pa-trusted')==='1';
    if(option.checked)storage.set(draftKey,JSON.stringify(saved()));
    $('notice-opt').checked=admin&&storage.get('pa-notice')==='1';
  }
  addEventListener('storage',e=>{
    if(!e.key||e.key==='pa-trusted'||e.key==='pa-notice')restore(!document.body.classList.contains('guest'));
  });
  option.onchange=()=>{
    if(!option.checked)storage.set(draftKey,null);
    if(!storage.set('pa-trusted',option.checked?'1':null)){
      option.checked=false;showError(Error('此浏览器不允许保存草稿。'));
    }
    $('input').dispatchEvent(new Event('input'));
  };
  $('notice-opt').onchange=()=>{
    const enabled=$('notice-opt').checked;
    storage.set('pa-notice',enabled?'1':null);
    if(!enabled)$('notice').hidden=true;
  };
  function rowButton(row,index){
    const meta=[row.queuePosition?'排队第 '+row.queuePosition+' 位':labels(row.state),
      row.progress||row.text,stamp(row.at||row.updatedAt||row.startedAt)].filter(Boolean);
    return '<button class="work-row" data-index="'+index+'"><strong>'+esc(row.title||'查看任务')+'</strong><span>'+
      esc(meta.join(' · '))+'</span></button>';
  }
  function render(data,updates){
    const {activity}=data.system;
    const seen=new Set(data.inbox.map(x=>x.id));
    const work=activity.filter(a=>!seen.has(a.id)&&seen.add(a.id));
    const news=updates.items.filter(r=>!seen.has(r.id));
    const sig=JSON.stringify([work,news]);
    if(sig!==summary){
      summary=sig;
      const active=document.activeElement,focus=active?.closest('#current-work,#new-results')&&active.dataset.index;
      const focused=focus!=null?items[focus]?.id:null;
      items=[...work,...news];
      $('current-work').innerHTML=work.length?'<h3>进行中 · '+work.length+'</h3>'+work.map(rowButton).join(''):'';
      $('new-results').innerHTML=news.length?'<h3>最近 7 天未读</h3>'+news.map((r,i)=>rowButton(r,work.length+i)).join(''):'';
      if(focused)document.querySelector('[data-index="'+items.findIndex(r=>r.id===focused)+'"]')?.focus({preventScroll:true});
    }
    setBadge('results',updates.more?news.length+'+':news.length);
    const events=[...data.inbox,...news].map(r=>[r.id+'#'+(r.version||r.waitToken||r.approvalId||r.updatedAt),r]);
    if(previous&&$('notice-opt').checked&&!document.hidden){
      const next=events.find(([id])=>!previous.has(id));
      if(next){
        notified=next[0];
        $('notice').textContent=next[1].version?'有一项新结果，点击查看':'有任务需要你处理，点击查看';
        $('notice').hidden=false;
        $('notice').onclick=()=>{$('notice').hidden=true;void go(next[1]);};
      }
    }
    previous=new Set(events.map(([key])=>key));
    if(!previous.has(notified))$('notice').hidden=true;
    observer.disconnect();
    if(!$('chat-view').hidden&&!document.hidden){
      for(const card of document.querySelectorAll('#messages .task-card[data-task-id]'))observer.observe(card);
    }
  }
  for(const id of ['current-work','new-results'])$(id).onclick=e=>{
    const b=e.target.closest('[data-index]');if(b)void go(items[b.dataset.index]);
  };
  const format=r=>[labels(r.state),r.conversation,'记录于 '+stamp(r.at)].join(' · ');
  function list(){
    $('result-list').innerHTML=results.map((r,i)=>'<article class="saved-result"><h3>'+
      esc(r.title)+'</h3><small>'+esc(format(r))+(r.unread?' · 未读':'')+'</small><p>'+esc(r.text||'没有可展示的摘要')+
      (r.truncated?'…（仅显示摘要，请打开原任务）':'')+'</p><div class="action-row"><button data-go="'+i+
      '">打开原任务</button><button data-save="'+i+'">保存摘要</button></div></article>').join('');
  }
  async function search(more=false) {
    const seq=++searchSeq, q=$('result-search').value.trim();
    $('result-more').disabled=true;
    $('result-state').textContent='查找中…';
    try{
      const data=await api('/api/lab/results?q='+encodeURIComponent(q)+'&skip='+(more?results.length:0));
      if(seq!==searchSeq)return;
      lastQuery=q;results=more?[...results,...data.items]:data.items;
      list();
      $('result-state').textContent=results.length?'已显示 '+results.length+' 项 · 价格与余量以记录时间为准':q?'没有匹配的结果。试试缩短关键词。':'办完的任务会留在这里。';
      $('result-more').hidden=!data.more;
    }catch(err){if(seq===searchSeq)$('result-state').textContent='未能更新结果，请稍后再试。';}
    finally{if(seq===searchSeq)$('result-more').disabled=false;}
  }
  $('result-search').oninput=e=>{
    if(e.isComposing)return;
    clearTimeout(timer);searchSeq++;$('result-more').hidden=true;
    timer=setTimeout(()=>void search(),180);
  };
  $('result-more').onclick=()=>void search(true);
  $('all-results').onclick=()=>showView('results');
  $('result-list').onclick=async e=>{
    const b=e.target.closest('button');if(!b)return;
    const r=results[b.dataset.go??b.dataset.save];
    if(!r)return;
    if(b.dataset.save!==undefined){
      const a=document.createElement('a');
      a.href=URL.createObjectURL(new Blob([[r.title,format(r),r.text].join('\n')],{type:'text/plain;charset=utf-8'}));
      a.download='PA-'+r.at.slice(0,10)+'.txt';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),5000);return;
    }
    backTo={scroll:$('results-view').scrollTop,id:r.id};
    await go(r);
    $('return-results').hidden=!backTo;
    mark(r);
  };
  $('return-results').onclick=()=>showView('results');
  function enter(view) {
    $('return-results').hidden=true;
    if(view==='results'){
      if(backTo&&lastQuery===$('result-search').value.trim()){
        list();$('results-view').scrollTop=backTo.scroll;
        const i=results.findIndex(r=>r.id===backTo.id);
        document.querySelector('[data-go="'+i+'"]')?.focus({preventScroll:true});
      }else void search();
      backTo=undefined;
    }
  }
  return {restore,render,enter};
}
