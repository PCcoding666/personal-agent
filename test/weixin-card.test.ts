import assert from 'node:assert/strict';
import { createDecipheriv, createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { OutboundMessage } from '../src/core/plugin.ts';
import { WeixinChannel, WeixinDeliveryUnknownError, WeixinState } from '../src/plugins/channels/weixin.ts';
import { renderNearbyCard } from '../src/plugins/channels/weixin-card.ts';

const message: OutboundMessage = {
  type: 'text', text: '原始结果',
  nearbyCard: { query: '粤菜', candidates: [
    { name: '示例小馆（南门店）', distance: '480 米', price: '¥68', rating: '4.7' },
    { name: '示例小馆（北门店）', distance: '850 米', price: null, rating: null },
  ] },
  data: { deliveryId: 'pa-nearby-task_c4a2-result' },
};
const image = Buffer.from('89504e470d0a1a0a00000000', 'hex');
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });

function fixture(t: TestContext, fetch: typeof globalThis.fetch, renderer?: typeof renderNearbyCard) {
  const dir = mkdtempSync(join(tmpdir(), 'pa-result-card-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = new WeixinState(dir);
  state.saveAccount({ token: 'test-bot-token', botId: 'test-bot', userId: 'test-peer', baseUrl: 'https://ilink.example', savedAt: '2026-01-01' });
  state.saveContextToken('test-peer', 'test-context');
  return new WeixinChannel({ stateDir: dir, fetch, renderCard: renderer ?? (async () => image) });
}

test('iLink uploads encrypted PNG, uses the CDN receipt, and sends one image with the outbox ID', async t => {
  let encryptionKey = '', requests = 0;
  const channel = fixture(t, async (input, init) => {
    requests++;
    const url = new URL(String(input));
    if (url.hostname === 'cdn.example') {
      assert.equal(url.searchParams.get('signature'), 'test');
      assert.equal(new Headers(init?.headers).get('authorization'), null);
      assert.equal(new Headers(init?.headers).get('content-type'), 'application/octet-stream');
      const cipher = createDecipheriv('aes-128-ecb', Buffer.from(encryptionKey, 'hex'), null);
      assert.deepEqual(Buffer.concat([cipher.update(init?.body as Uint8Array), cipher.final()]), image);
      return new Response(null, { headers: { 'x-encrypted-param': 'cdn-accepted' } });
    }
    const payload = JSON.parse(String(init?.body));
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer test-bot-token');
    if (url.pathname.endsWith('/getuploadurl')) {
      assert.equal(payload.rawfilemd5, createHash('md5').update(image).digest('hex'));
      assert.equal(payload.to_user_id, 'test-peer');
      assert.equal(payload.rawsize, image.length);
      assert.equal(payload.filesize, 16);
      assert.equal(payload.media_type, 1);
      assert.equal(payload.no_need_thumb, true);
      encryptionKey = payload.aeskey;
      return response({ upload_full_url: 'https://cdn.example/upload?signature=test', upload_param: 'unused' });
    }
    assert.equal(url.pathname, '/ilink/bot/sendmessage');
    assert.deepEqual(payload.msg.item_list, [{ type: 2, image_item: {
      media: { encrypt_query_param: 'cdn-accepted', aes_key: Buffer.from(encryptionKey).toString('base64'), encrypt_type: 1 },
      mid_size: 16,
    } }]);
    assert.equal(payload.msg.client_id, 'pa-nearby-task_c4a2-result');
    assert.equal(payload.msg.context_token, 'test-context');
    return response({});
  });
  assert.deepEqual(await channel.send('owner', message), { status: 'accepted' });
  assert.equal(requests, 3);
});

test('renderer and CDN failures fall back to one numbered text, acknowledged with the same ID', async t => {
  for (const failAt of ['render', 'cdn']) {
    const types: number[] = [];
    const channel = fixture(t, async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/getuploadurl')) return response({ upload_param: 'test+sig' });
      if (url.pathname.endsWith('/upload')) {
        assert.equal(url.searchParams.get('encrypted_query_param'), 'test+sig');
        assert.equal(url.hostname, 'novac2c.cdn.weixin.qq.com');
        return new Response(null); // A 200 without x-encrypted-param did not finish the upload.
      }
      const { msg } = JSON.parse(String(init?.body));
      const [item] = msg.item_list;
      types.push(item.type);
      assert.equal(msg.client_id, message.data?.deliveryId);
      assert.match(item.text_item.text, /1\. 示例小馆（南门店）.*4\.7\n2\. 示例小馆（北门店） · 850 米$/u);
      return response({ ret: 0 });
    }, async () => { if (failAt === 'render') throw new Error('no renderer'); return image; });
    assert.deepEqual(await channel.send('owner', message), { status: 'accepted' });
    assert.deepEqual(types, [1]);
  }
});

test('session expiry before media upload never attempts a fallback send', async t => {
  let requests = 0;
  const channel = fixture(t, async () => { requests++; return response({ ret: -14 }); });
  await assert.rejects(channel.send('owner', message), /微信凭证无效/);
  assert.equal(requests, 1);
});

test('card image and separate hint distinguish rejected delivery from an unknown acknowledgement', async t => {
  for (const kind of ['image', 'fallback', 'hint']) {
    for (const result of ['timeout', 'shape', 'server', 'quota']) {
      const sent: number[] = [];
      const transport = fixture(t, async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/getuploadurl')) return response({ upload_param: 'ticket' });
        if (url.pathname.endsWith('/upload')) return new Response(null, { headers: { 'x-encrypted-param': 'cdn-accepted' } });
        const { msg } = JSON.parse(String(init?.body));
        sent.push(msg.item_list[0].type);
        assert.equal(msg.client_id, kind === 'hint' ? 'pa-nearby-task_c4a2-hint' : message.data?.deliveryId);
        if (result === 'timeout') throw new Error('network timed out');
        if (result === 'shape') return response({ unrelated: 42 });
        if (result === 'server') return response({}, 503);
        return response({ ret: -2, errmsg: 'secret-unrelated-to-error-code' });
      }, async () => { if (kind === 'fallback') throw new Error('no image'); return image; });
      const msg: OutboundMessage = kind !== 'hint' ? message : { type: 'text', text: '可以回复门店编号', data: { deliveryId: 'pa-nearby-task_c4a2-hint' } };
      const delivery = transport.send('owner', msg);
      if (result === 'quota') await assert.rejects(delivery, e => e instanceof Error && e.message.endsWith('ret=-2') && !(e instanceof WeixinDeliveryUnknownError));
      else await assert.rejects(delivery, WeixinDeliveryUnknownError);
      assert.deepEqual(sent, [kind === 'image' ? 2 : 1]);
    }
  }
});

test('renderer rejects an unavailable Python without disclosing the invocation or input', async () => {
  await assert.rejects(renderNearbyCard(message.nearbyCard!, '/nonexistent/pa-card-python'), /^Error: 餐厅结果图生成失败$/u);
});
