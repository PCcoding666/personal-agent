// DOM regression with the actual modules and CSS, no accounts, model, device or live PA instance.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {findChrome} from '../src/computer/chrome.ts';
import {VisualBrowser} from '../src/verify/visual-e2e.ts';

const host = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
  <link rel="stylesheet" href="/lab/workspace.css"><link rel="stylesheet" href="/lab/cards.css">
  <main style="height:100dvh"><section id="chat-view">
    <div id="messages"></div><div id="inquiry-dock" hidden></div>
    <footer class="composer"><textarea id="input"></textarea></footer>
  </section></main><div id="inbox-list" hidden></div><dialog><div id="detail-panel"></div></dialog>
  <script type="module">
    import {createConversation} from '/lab/conversation.js';
    import {createTaskDetail} from '/lab/detail.js';
    window.$ = selector => document.querySelector(selector);
    window.calls = [];
    window.app = createConversation({
      messages: $('#messages'), inbox: $('#inbox-list'), inquiryDock: $('#inquiry-dock'),
      status: {waiting_user:'待处理', rejected:'已拒绝', stopped:'已停止', stop_pending:'停止待核实'},
      names:{}, why:{}, onDetails:()=>{}, onError:e=>window.error=e.message,
      onRecheck:id=>calls.push(['check-stop',id]),
      onAction: (owner,action,data) => { calls.push([owner,action,data]); return window.hold; },
    });
    window.base = {session:{id:'s'}, viewer:{role:'admin'}, inbox:[], timeline:[], approvals:[]};
    window.entry = (id, fields={}) => ({key:id,kind:'task',canAnswer:true,canCancel:true,
      task:{id,title:'任务'+id,sessionId:'s',state:'waiting_user',waitToken:'v1',taskKind:'mobile_task',...fields}});
    window.view = (timeline, opts={}) => app.render({...base,timeline,...opts});
    window.approval = (fields={}, opts={}) => view([entry('a',{approvalId:'ap1',canDecide:true,requiresPreview:true,
      previewSummary:'饮用水 550 毫升 × 24，1 箱，¥24.90',actionLabel:'加入购物车',
      waitPrompt:'不应重复的问题',waitImage:'/api/lab/evidence/2026-12-08T19-10-00-000Z-e2e5abcd/final.png',...fields})],
      {approvals:[{id:'ap1',taskId:'a',expiresAt:new Date(Date.now()+60000).toISOString()}],...opts});
    window.details = createTaskDetail({panel:$('#detail-panel'), esc:String,stamp:String,duration:String,liveState:()=>null,
      status:{stop_pending:'等待云端确认'},names:{},why:{},api:async()=>({task:{id:'x',requestId:'req_demo',
        title:'测试',state:'cancelled',displayState:'stop_pending'},records:[],runs:[],trace:[],notices:[]})});
  </script></html>`;

test('工作台卡片 · 隔离浏览器行为', {skip: findChrome() ? false : '没有 Chrome'}, async t => {
  const server = createServer((req, res) => {
    const path = req.url || '/';
    if (path === '/') return res.writeHead(200, {'content-type':'text/html; charset=utf-8'}).end(host);
    if (path.endsWith('/final.png')) return res.writeHead(200, {'content-type':'image/svg+xml'}).end(
      '<svg xmlns="http://www.w3.org/2000/svg" width="720" height="360"><text x="10" y="35">Fixture</text></svg>');
    const asset = path.match(/^\/lab\/(conversation\.js|detail\.js|[a-z-]+\.css)$/);
    if (asset) {
      const url = new URL('../src/web/lab-' + asset[1], import.meta.url);
      return res.writeHead(200, {'content-type':path.endsWith('.js') ? 'text/javascript' : 'text/css'}).end(readFileSync(url));
    }
    res.writeHead(404).end();
  });
  const browser = new VisualBrowser(tmpdir());
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await browser.close(); server.close(); });
  await browser.start(390, 844);
  await browser.goto('http://127.0.0.1:' + (server.address() as AddressInfo).port, '() => !!window.details', '卡片加载');
  const run = (source:string) => browser.eval('(() => {' + source + '})()');
  const ready = () => browser.waitFor('() => !!$(".approval-approve:enabled")', 4000, '预览已解码');

  await t.test('审批无默认项，Enter、收起、断网均不写入。拒绝与同意互斥', async () => {
    await run('approval()');
    await ready();
    assert.deepEqual(await run(`
      const yes=$('.approval-approve'), no=$('.approval-reject');
      const a=yes.getBoundingClientRect(), b=no.getBoundingClientRect();
      return [document.images.length,$('img').naturalWidth,!!$('.inquiry-card :checked'),
        document.body.innerText.includes('不应重复的问题'),a.height>=44,b.height>=44,a.left-b.right>=10,
        yes.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))];
    `), [1,720,false,false,true,true,true,false]);
    await run("$('.inquiry-skip').click();$('.inquiry-expand').click()");
    await ready();
    assert.deepEqual(await run(`
      app.setFresh(false);
      $('.approval-approve').click();$('.approval-reject').click();$('.task-cancel').click();
      return [calls.length,$('.approval-approve').disabled,$('.approval-reject').disabled,$('.task-cancel').disabled];
    `), [0,true,true,true]);
    assert.deepEqual(await run(`
      app.setFresh(true); window.hold = new Promise(resolve=>window.release=resolve);
      $('.approval-reject').click();$('.approval-approve').click();
      return [calls,$('.approval-approve').disabled,$('.approval-reject').disabled,$('.task-cancel').disabled];
    `), [[['s','approval',{approvalId:'ap1',approve:false}]],true,true,true]);
    assert.deepEqual(await run(`
      release(); window.hold = null;
      view([entry('a',{state:'rejected',result:'未加购'})]);
      return [$('.task-state').textContent,$('.task-result').textContent, $('#inquiry-dock').hidden];
    `), ['已拒绝','未加购',true]);
  });

  await t.test('缺图、图片坏、私密接管、过期不得批准。有效时双击只提交一次', async () => {
    assert.equal(await run("approval({waitImage:undefined});return $('.approval-approve').disabled"), true);
    await run("approval({waitImage:'/api/lab/evidence/2026-12-08T19-10-00-000Z-e2e5abcd/001-broken.png'})");
    await browser.waitFor("() => $('.approval-status').textContent.includes('无法核对')");
    assert.equal(await run("return $('.approval-approve').disabled"), true);
    assert.deepEqual(await run(`
      approval({}, {phone:{screenBlocked:'private'}});
      return [document.images.length,$('.approval-approve').disabled,$('.approval-reject').disabled];
    `), [0,true,false]);
    assert.deepEqual(await run(`
      approval({}, {approvals:[{id:'ap1',taskId:'a',expiresAt:new Date(Date.now()-1000).toISOString()}]});
      return [$('.approval-approve').disabled,$('.approval-reject').disabled];
    `), [true,true]);
    await run('calls.length=0; approval()');
    await ready();
    assert.deepEqual(await run("$('.approval-approve').click();$('.approval-approve').click();return calls"),
      [['s','approval',{approvalId:'ap1',approve:true}]]);
  });

  await t.test('切题、轮询和收起保留独立草稿。新 token 不继承旧回答', async () => {
    assert.deepEqual(await run(`
      calls.length=0;
      window.q=entry('b',{pausedApp:'美团',visitedApps:['大众点评'],waitPrompt:'几人到店？'});
      window.q2=entry('c',{waitReason:'registration_choice',waitChoices:['普通票','体验票']});
      view([q,q2]);
      const input=$('.task-answer textarea');
      input.value='2人';input.dispatchEvent(new Event('input'));input.focus();
      input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,ctrlKey:true,bubbles:true}));
      view([q]);view([q,q2]);
      return [input===document.activeElement,$('.wait-chip').offsetHeight<=36,$('.composer').offsetHeight,
        document.body.innerText.split('几人到店？').length-1,calls.length];
    `),[true,true,0,1,0]);
    assert.deepEqual(await run(`
      $('.inquiry-switch').click();
      const before=$('.inquiry-submit').disabled;
      $('.inquiry-option input').click();$('.inquiry-submit').click();
      $('.inquiry-switch').click();$('.inquiry-skip').click();$('.inquiry-expand').click();
      const draft=$('.task-answer textarea').value;
      view([entry('b',{waitToken:'v2'})]);
      return [before,calls,draft,$('.task-answer textarea').value];
    `),[true,[['s','answer',{taskId:'c',waitToken:'v1',text:'普通票'}]],'2人','']);
  });

  await t.test('访客、导入记录不暴露越权操作。远端停止未确认可核对，普通消息没有请求编号', async () => {
    assert.deepEqual(await run(`
      approval({}, {viewer:{role:'guest',perms:{task:false, screen:false}}});
      const guest = !!$('.task-detail,.task-cancel,.inquiry-card,img');
      view([{...q,imported:true}]);
      const old = !!$('.task-cancel,.inquiry-card');
      calls.length=0;
      view([{key:'m',kind:'message',message:{role:'assistant',requestId:'req_hidden',text:'**你好** <img onerror=alert(1)>'}},
        {...entry('z',{state:'stop_pending',result:'云端未确认',canCheckStop:true}),canCancel:false}]);
      $('.task-recheck').click();
      return [guest,old,$('.task-state').innerText,$('.task-result').innerText,calls,$('.msg strong').innerText,
        !!$('.msg img'),$('.msg').innerText.includes('req_hidden')];
    `),[false,false,'停止待核实','云端未确认',[['check-stop','z']],'你好',false,false]);
  });

  await t.test('复制先等回执，失败给出可手动复制的编号', async () => {
    await browser.eval("document.querySelector('dialog').showModal(); details.open('x')");
    assert.equal(await run(`
      Object.defineProperty(navigator,'clipboard',{value:{writeText:()=>Promise.reject(new Error('denied'))}});
      $('.req-id').click(); return $('.copy-status').textContent;
    `),'正在复制…');
    await browser.waitFor("() => $('.copy-status').textContent.includes('手动复制')");
    assert.equal(await browser.eval("String(getSelection())"), 'req_demo');
    await run("navigator.clipboard.writeText=async()=>{};$('.req-id').click()");
    await browser.waitFor("() => $('.copy-status').textContent==='已复制'");
    assert.equal(await browser.eval("$('#detail-panel').innerText.includes('等待云端确认')"),true);
  });
  assert.deepEqual(browser.pageExceptions, []);
});
