import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setup } from './helpers.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { CompositeChannel } from '../src/plugins/channels/index.ts';
import { WeixinChannel, WeixinState, weixinChannelPlugin } from '../src/plugins/channels/weixin.ts';
import { builtinWorkerPlugin } from '../src/plugins/workers/builtin.ts';
import type { MobileRequest } from '../src/mobile/runtime.ts';

test('WeChat result image, hint retry and numbered queue follow-up go through the same paired chat', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-card-journey-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const peer = 'test-chat-owner';
  new WeixinState(dir).saveAccount({baseUrl:'https://example.invalid',token:'fixture',botId:'test-bot',userId:peer,savedAt:'now'});
  const candidates = ['清河茶室（西街店）','清河茶室（河畔店）'].map(name => ({name,distance:'500 米',price:null,rating:null}));
  const network: {id:string; type:number; text?:string}[] = [];
  const mobile: MobileRequest[] = [];
  let rejectHints = true;
  const channel = new WeixinChannel({
    stateDir:dir,
    renderCard:async card => {
      assert.deepEqual(card.candidates, candidates);
      return Buffer.from('synthetic image bytes');
    },
    fetch:async (url, init) => {
      const {pathname} = new URL(String(url));
      if (pathname.endsWith('/getuploadurl')) return Response.json({upload_full_url:'https://example.invalid/upload'});
      if (pathname === '/upload') return new Response(null,{status:200,headers:{'x-encrypted-param':'test-image'}});
      assert.equal(pathname,'/ilink/bot/sendmessage');
      const {msg} = JSON.parse(String(init?.body));
      assert.equal(msg.to_user_id,peer);
      const item = msg.item_list[0];
      network.push({id:msg.client_id,type:item.type,text:item.text_item?.text});
      return Response.json({ret:rejectHints && msg.client_id.endsWith('-hint') ? -2 : 0});
    },
  });
  const app = await setup({channel:'console+weixin', approval:{auto:true}}, [
    weixinChannelPlugin(channel),
    builtinWorkerPlugin({
      defaultCwd:dir, handoffDir:dir,
      mobile:{...DEFAULT_CONFIG.mobile, enabled:true, device:'fixture-phone', run:async req => {
        mobile.push(req);
        const common={status:'preview_ready' as const, device:'fixture-phone',model:'fixture-model',steps:1,artifactDir:dir,submitted:false};
        if (req.scenario==='nearby_restaurants') return {...common, candidates, summary:'已取得搜索页'};
        assert.equal(req.scenario,'meituan_queue');
        assert.deepEqual(req.queueTarget,{restaurant:candidates[1].name,partySize:4});
        return {...common,summary:'查询完成',queue:{ready:true,status:'available',...req.queueTarget!,tableType:'小桌',peopleRange:[1,4],ahead:3,eta:null,submitted:false}};
      }},
    }),
  ]);
  t.after(() => app.close());
  assert.ok(app.ctx.channels.get('console+weixin') instanceof CompositeChannel);
  let seq = 10;
  const inbound = async (text: string) => {
    await channel.handle(app.control, {
      seq:++seq,message_id:seq,message_type:1,from_user_id:peer,context_token:'fixture-context',
      item_list:[{type:1,text_item:{text}}],
    });
    await app.control.idle();
  };
  await inbound('查附近的粤菜');
  assert.deepEqual(mobile.map(r=>r.scenario), ['nearby_restaurants']);
  const images = () => network.filter(r=>r.type===2);
  const hints = () => network.filter(r=>r.id.endsWith('-hint'));
  assert.equal(images().length,1);
  assert.ok(hints().length > 0);
  const firstHint = hints()[0];
  assert.match(firstHint.text!,/查第 2 家排队/);
  assert.ok(app.store.unsentMessages().some(m=>m.body.data?.deliveryId===firstHint.id));
  const failedAttempts=hints().length;
  rejectHints=false;
  await app.control.resumeOutbox();
  assert.equal(hints().length,failedAttempts+1);
  assert.ok(hints().every(h=>h.id===firstHint.id));
  assert.equal(images().length,1);
  assert.equal(app.store.unsentMessages().length,0);
  await inbound('查第二家排队');
  assert.deepEqual(mobile.map(r=>[r.scenario,r.mode]),[['nearby_restaurants','preview'],['meituan_queue','preview']]);
  assert.ok(network.some(r=>r.text?.includes('前面3桌') && r.text.includes(candidates[1].name)));
  assert.equal(images().length,1);
});
