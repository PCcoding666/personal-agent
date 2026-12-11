// 属性测试 p：微信 quiet 与无令牌暂存（24a0915 / 4c55f4a）。内部回执（quiet）不进微信；
// 无会话令牌时暂存只保留审批卡/问题与最近 3 条普通通知，收到本人第一条消息后按序补发。
// 锚点：test/weixin.test.ts「微信：…无会话令牌时暂存」（quiet 跳过、普通通知只留最近 3 条）。
// 契约：
//   1. quiet 消息被微信渠道跳过（控制台照常），绝不暂存/补发。
//   2. 无令牌时：问题/审批卡全留，普通通知只留最近 3 条；本人入站后按暂存顺序补发，
//      每条带该条入站消息的 context_token；被丢弃与 quiet 的唯一标记永不出现。
// 夹具：fakeApi 模拟 iLink 接口（与锚点同法），无真实微信/网络调用。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WeixinChannel, WeixinState, weixinChannelPlugin, type WeixinMessage } from '../../src/plugins/channels/weixin.ts';
import { setup } from '../helpers.ts';
import { prop, array, int, pickOf, record, type Gen } from './kit.ts';

const token = (n: number) => n.toString(36);
const bool = pickOf([true, false]);
const OWNER_WX = 'wx-user-1@im.wechat';

interface Msg { kind: 'plain' | 'question'; quiet: boolean; t: number }
const genMsgs: Gen<{ msgs: Msg[]; seed: number }> = record({
  msgs: array(record({ kind: pickOf(['plain', 'question'] as const), quiet: bool, t: int(0, 1_000_000_000) }), 4, 12),
  seed: int(0, 1_000_000_000),
});

function fakeApi() {
  const sent: { to: string; text: string; context_token?: string }[] = [];
  const fetchFn: typeof fetch = async (url, init) => {
    const u = String(url);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (u.includes('/sendmessage')) {
      sent.push({ to: body.msg.to_user_id, text: body.msg.item_list[0].text_item.text, context_token: body.msg.context_token });
      return new Response(JSON.stringify({}), { status: 200 });
    }
    return new Response(JSON.stringify({ error: u }), { status: 404 });
  };
  return { fetch: fetchFn, sent };
}

let seq = 100_000;
function wxMsg(text: string, ctxToken: string): WeixinMessage {
  seq++;
  return { seq, message_id: seq, from_user_id: OWNER_WX, message_type: 1, create_time_ms: 1762160000000 + seq, item_list: [{ type: 1, text_item: { text } }], context_token: ctxToken };
}

prop('微信 quiet/暂存：quiet 永不进微信，问题全留、普通通知只留最近 3 条，入站后按序补发', 7281, 40, genMsgs, async ({ msgs, seed }) => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-prop-wx-'));
  const fake = fakeApi();
  new WeixinState(dir).saveAccount({ token: 'tok-1', baseUrl: 'https://ilinkai.weixin.qq.com', userId: OWNER_WX, botId: 'bot-1', savedAt: 'now' });
  const channel = new WeixinChannel({ stateDir: dir, fetch: fake.fetch, log: () => {}, sleep: async () => {} });
  const app = await setup({ channel: 'console+weixin' }, [weixinChannelPlugin(channel)]);
  try {
    const marker = (m: Msg, i: number) => `${m.kind === 'plain' ? '通知' : '问题'}-${token(m.t)}-${i}`;
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      const text = marker(m, i);
      await app.control.send('me', m.kind === 'plain'
        ? { type: 'text', text, ...(m.quiet ? { data: { quiet: true } } : {}) }
        : { type: 'question', text, taskId: `task_${token(m.t)}_${i}`, ...(m.quiet ? { data: { quiet: true } } : {}) });
    }
    assert.equal(fake.sent.length, 0, '无令牌时微信不得直接发出任何消息');
    assert.equal(app.channel.sent.length, msgs.length, '控制台渠道照常收到全部消息（含 quiet）');
    // 期望暂存：非 quiet 的问题全留 + 非 quiet 普通通知最近 3 条，保持原顺序。
    const nonQuiet = msgs.map((m, i) => ({ m, i })).filter(({ m }) => !m.quiet);
    const plainIdx = nonQuiet.filter(({ m }) => m.kind === 'plain').map(({ i }) => i);
    const keepPlain = new Set(plainIdx.slice(-3));
    const retained = nonQuiet.filter(({ m, i }) => m.kind === 'question' || keepPlain.has(i));
    // 本人入站：带来 context_token，触发补发。
    const ctxToken = `ctx-${token(seed)}`;
    await channel.handle(app.control, wxMsg(`提问-${token(seed)}`, ctxToken));
    await app.control.idle();
    const texts = fake.sent.map((s) => s.text);
    for (const { m, i } of retained) {
      const hits = texts.filter((t) => t.includes(marker(m, i)));
      assert.equal(hits.length, 1, `保留消息必须恰好补发一次：${marker(m, i)}`);
    }
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      const isRetained = retained.some((r) => r.i === i);
      if (!isRetained) assert.ok(!texts.some((t) => t.includes(marker(m, i))), `quiet/被丢弃消息不得进微信：${marker(m, i)}`);
    }
    // 补发顺序与暂存顺序一致（入站先触发 flushPending，Router 回答随后处理）。
    const positions = retained.map(({ m, i }) => texts.findIndex((t) => t.includes(marker(m, i))));
    assert.deepEqual(positions, [...positions].sort((a, b) => a - b), '补发必须保持暂存顺序');
    for (const s of fake.sent) {
      assert.equal(s.to, OWNER_WX);
      assert.equal(s.context_token, ctxToken, '每条出站必须带本人最近入站的 context_token');
    }
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
