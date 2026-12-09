import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {ControlService} from '../src/control/service.ts';
import {MESSAGE_DISCARDED, MESSAGE_UNKNOWN, Store} from '../src/control/store.ts';
import type {ChannelProvider, OutboundMessage} from '../src/core/plugin.ts';
import {validNearbyCard} from '../src/mobile/nearby.ts';
import {dm,setup} from './helpers.ts';

const card = {query:'粤菜', candidates:[{name:'粤菜馆（南园店）', distance:null, price:'¥68', rating:null}]};

async function queuedPair(send: ChannelProvider['send'], dbPath = ':memory:') {
  const binding = {name:'weixin', botId:'synthetic-bot', userId:'synthetic-peer', async start(){}, async stop(){}};
  const app = await setup({channel:'console+weixin', dbPath}, [{
    name:'test-weixin-binding', apply(ctx) {
      ctx.sources.set('weixin', binding);
      ctx.channels.set('weixin', {name:'weixin', send});
    }
  }]);
  const scope = app.control.profiles.scope(binding.botId, binding.userId);
  const data = {nearbyScope:scope, deliveryId:'pa-nearby-task_test-result'};
  const result = app.store.queueMessage('me', {type:'text', text:'候选', nearbyCard:card, data});
  const hint = app.store.queueMessage('me', {type:'text', text:'后续提示',
    data:{nearbyScope:scope, nearbyResultId:result, deliveryId:'pa-nearby-task_test-hint'}});
  const states = () => [result,hint].map(id => app.store.db.prepare('SELECT sent FROM messages WHERE id=?').get(id)?.sent);
  return {app, binding, states};
}

test('an uncertain image acknowledgement parks the result and prevents a hint or resend', async () => {
  const sent: OutboundMessage[] = [];
  const {app,states} = await queuedPair(async (_owner, msg) => {
    sent.push(msg);
    throw Object.assign(new Error('synthetic lost acknowledgement'), {code:'WEIXIN_DELIVERY_UNKNOWN'});
  });
  try {
    await app.control.flushMessages();
    await app.control.resumeOutbox();
    assert.deepEqual(states(), [MESSAGE_UNKNOWN, 0]);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].nearbyCard, card);
  } finally { await app.close(); }
});

test('two simultaneous drainers with separate SQLite connections send each result and hint once', async () => {
  function signal() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return {promise, resolve};
  }
  const dir = mkdtempSync(join(tmpdir(), 'pa-card-claims-'));
  const dbPath = join(dir, 'outbox.sqlite');
  const firstStarted = signal(), firstRelease = signal();
  const secondStarted = signal(), secondRelease = signal();
  const firstId = 'pa-nearby-task_test-result', secondId = 'pa-nearby-task_second-result';
  const sent: string[] = [];
  const {app, binding} = await queuedPair(async (_owner, msg) => {
    const id = String(msg.data?.deliveryId);
    const firstAttempt = !sent.includes(id);
    sent.push(id);
    if (firstAttempt && id === firstId) { firstStarted.resolve(); await firstRelease.promise; }
    if (firstAttempt && id === secondId) { secondStarted.resolve(); await secondRelease.promise; }
    return {status:'accepted'};
  }, dbPath);
  const otherStore = new Store(dbPath, app.now);
  const other = new ControlService(app.control.ctx, otherStore, app.control.config, app.now);
  try {
    const nearbyScope = app.control.profiles.scope(binding.botId, binding.userId);
    const result = app.store.queueMessage('me', {type:'text',text:'候选',nearbyCard:card,data:{nearbyScope,deliveryId:secondId}});
    app.store.queueMessage('me', {type:'text',text:'提示',data:{nearbyScope,nearbyResultId:result,deliveryId:'pa-nearby-task_second-hint'}});
    // The first drainer has already read both cards. The second claims the later card in the meantime.
    const first = app.control.flushMessages();
    await firstStarted.promise;
    const second = other.flushMessages();
    await secondStarted.promise;
    firstRelease.resolve();
    await first;
    secondRelease.resolve();
    await second;
    assert.deepEqual(sent.sort(), [firstId, secondId, 'pa-nearby-task_test-hint', 'pa-nearby-task_second-hint'].sort());
    assert.deepEqual(app.store.db.prepare('SELECT sent FROM messages ORDER BY id').all().map(row => row.sent), [1,1,1,1]);
  } finally {
    firstRelease.resolve(); secondRelease.resolve();
    otherStore.close(); await app.close(); rmSync(dir, {recursive:true, force:true});
  }
});

test('a rejected card keeps its hint waiting and a different binding receives neither message', async () => {
  let calls = 0;
  const {app,binding,states} = await queuedPair(async () => {
    calls++;
    throw new Error('synthetic explicit rejection');
  });
  try {
    await app.control.flushMessages();
    assert.deepEqual(states(), [0,0]);
    assert.equal(calls,1);
    binding.userId = 'different-synthetic-peer';
    await app.control.resumeOutbox();
    assert.deepEqual(states(), [MESSAGE_DISCARDED,MESSAGE_DISCARDED]);
    assert.equal(calls,1);
  } finally { await app.close(); }
});

test('an unknown prompt acknowledgement does not revoke or repeat an accepted result', async () => {
  const sent: OutboundMessage[] = [];
  const {app,states} = await queuedPair(async (_owner, msg) => {
    sent.push(msg);
    if (!msg.nearbyCard) throw Object.assign(new Error('synthetic timeout'), {code:'WEIXIN_DELIVERY_UNKNOWN'});
    return {status:'accepted'};
  });
  try {
    await app.control.flushMessages();
    await app.control.resumeOutbox();
    assert.deepEqual(states(), [1,MESSAGE_UNKNOWN]);
    assert.deepEqual(sent.map(m => m.data?.deliveryId), ['pa-nearby-task_test-result','pa-nearby-task_test-hint']);
  } finally { await app.close(); }
});

test('private and multiline provider fields cannot enter a result card', () => {
  assert.equal(validNearbyCard(card),true);
  for (const name of ['伪造店铺\n1. 第二家','联系电话：13000000000','Bearer synthetic-credential','验证码：123456']) {
    assert.equal(validNearbyCard({...card,candidates:[{...card.candidates[0],name}]}),false);
  }
});

test('after prolonged rejection neither an expired card nor its hint gets delivered', async () => {
  let calls = 0;
  const {app,states} = await queuedPair(async () => { calls++; throw new Error('synthetic rejected'); });
  try {
    await app.control.flushMessages();
    app.advance(121);
    await app.control.resumeOutbox();
    assert.equal(calls,1);
    assert.deepEqual(states(), [MESSAGE_DISCARDED,MESSAGE_DISCARDED]);
  } finally { await app.close(); }
});

test('a delayed hint expires even when its original image was accepted', async () => {
  let calls = 0;
  const {app,states} = await queuedPair(async (_owner,msg) => {
    calls++;
    if (!msg.nearbyCard) throw new Error('synthetic hint rejected');
    return {status:'accepted'};
  });
  try {
    await app.control.flushMessages();
    assert.deepEqual(states(),[1,0]);
    app.advance(121);
    await app.control.resumeOutbox();
    assert.equal(calls,2);
    assert.deepEqual(states(),[1,MESSAGE_DISCARDED]);
  } finally { await app.close(); }
});

test('after a WeChat rebind the router context omits conversations from the previous binding', async () => {
  const {app,binding} = await queuedPair(async () => ({status:'accepted'}));
  const boundMessage = (text: string) => ({...dm(text),source:'weixin',
    payload:{nearbyScope:app.control.profiles.scope(binding.botId,binding.userId)}});
  try {
    const before = boundMessage('上一位用户的餐厅');
    app.store.insertEvent(before);
    binding.userId = 'new-synthetic-peer';
    app.store.insertEvent(boundMessage('这位用户的餐厅'));
    const current = app.store.insertEvent(boundMessage('我上次说了什么？'))!;
    assert.deepEqual(app.control.routerContext(current).recentDialogue?.(),
      [{role:'user',content:'这位用户的餐厅'}]);
    const old = await app.control.ingest({...before,externalId:'old-queued-event'});
    assert.deepEqual(old,{outcome:'filtered_out',reason:'weixin_binding_changed',requestId:old.requestId});
    assert.match(String(old.requestId),/^req_[0-9a-f]{12}$/);
  } finally { await app.close(); }
});
