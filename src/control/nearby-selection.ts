import type { DatabaseSync } from 'node:sqlite';
import type { RouterDecision, StoredEvent } from '../core/types.ts';
import { validNearbyCard, type NearbyCard } from '../mobile/nearby.ts';

export const NEARBY_SELECTION_TTL_MS = 2 * 60 * 60_000;
// Allow up to two seconds of clock skew between iLink and the local host for a live reply.
const INBOUND_CLOCK_SKEW_MS = 2_000;
type SelectionEvent = Pick<StoredEvent, 'source' | 'ownerId' | 'text' | 'payload' | 'occurredAt'> & {receivedAt?: string};
const unavailable = '当前对话没有这张可用的餐厅清单，请重新查附近餐厅，或告诉我完整店名和分店。';
const reply = (text: string): RouterDecision => ({ action: 'reply', text });

/** Compare the order that was actually shown. A retry of the same snapshot is the same card. */
function shownCards(db: DatabaseSync, event: SelectionEvent, now: Date, weixinScope?: string, taskId?: string, bareNumber = false): NearbyCard[] | undefined {
  const local = event.source.startsWith('lab:');
  const payload = event.payload as Record<string, unknown> | undefined;
  if (!local && (!weixinScope || event.source !== 'weixin' || payload?.nearbyScope !== weixinScope)) return;
  const scope = local ? event.source.slice(4) : weixinScope!;
  if (!scope) return;
  // A queued inbound reply can arrive after a newer result. Do not resolve a
  // number against anything delivered after the user wrote that reply.
  const received = Date.parse(event.receivedAt ?? '');
  const receivedBy = Math.min(now.getTime(), Number.isFinite(received) ? received : now.getTime());
  const authored = local ? NaN : Date.parse(event.occurredAt ?? '');
  const availableBy = new Date(authored < receivedBy - INBOUND_CLOCK_SKEW_MS ? authored : receivedBy).toISOString();
  const scopedDelivery = local
    ? "json_extract(m.body,'$.data.localOnly')=1 AND json_extract(m.body,'$.data.localSession')=?"
    : "COALESCE(json_extract(m.body,'$.data.localOnly'),0)=0 AND json_extract(m.body,'$.data.nearbyScope')=?";
  // Only treat a bare number as a card response while the last visible prompt is a card or its hint.
  // A later question may ask for a number of its own, including after a card has expired.
  if (bareNumber) {
    const last = db.prepare(`SELECT json_type(m.body,'$.nearbyCard')='object' OR
        json_type(m.body,'$.data.nearbyResultId')='integer' AS nearby FROM messages m
      WHERE m.owner_id=? AND m.sent=1 AND COALESCE(json_extract(m.body,'$.data.quiet'),0)=0
        AND COALESCE(json_extract(m.body,'$.data.nearbyAcceptedAt'),m.created_at) <= ? AND ${scopedDelivery}
      ORDER BY COALESCE(json_extract(m.body,'$.data.nearbyAcceptedAt'),m.created_at) DESC, m.id DESC LIMIT 1`).get(event.ownerId, availableBy, scope);
    if (!last?.nearby) return;
  }
  const rows = db.prepare(`SELECT DISTINCT t.id, json_extract(m.body,'$.nearbyCard') AS card
    FROM messages m JOIN tasks t ON t.id=json_extract(m.body,'$.taskId') AND t.owner_id=m.owner_id
    JOIN events e ON e.id=(SELECT MIN(event_id) FROM task_inbox WHERE task_id=t.id)
    WHERE m.owner_id=? AND m.sent=1 AND m.created_at >= ?
      AND COALESCE(json_extract(m.body,'$.data.nearbyAcceptedAt'),m.created_at) <= ?
      AND t.kind='mobile_task' AND t.origin='dm' AND t.state='done'
      AND e.owner_id=m.owner_id AND e.source=? AND json_extract(e.body,'$.kind')='dm'
      AND json_type(m.body,'$.nearbyCard')='object' AND COALESCE(json_extract(m.body,'$.data.quiet'),0)=0
      AND ${scopedDelivery}${!local ? " AND json_extract(e.body,'$.payload.nearbyScope')=?" : ''}${taskId ? ' AND t.id=?' : ''}`).all(
    event.ownerId, new Date(now.getTime() - NEARBY_SELECTION_TTL_MS).toISOString(), availableBy,
    event.source, scope, ...(!local ? [scope] : []), ...(taskId ? [taskId] : []),
  );
  return rows.map(row => JSON.parse(String(row.card)) as unknown).filter(validNearbyCard);
}

function readIndex(text: string): number | undefined {
  const value = text.replace(/\s/g, '').match(/^(?:第)?([0-9]{1,2}|[一二两三四五六七八九十]{1,3})(?:家|个)?$/u)?.[1];
  if (!value) return;
  if (/^\d+$/.test(value)) return Number(value);
  const digits = '零一二三四五六七八九';
  const chinese = value.replace('两', '二');
  if (chinese.length === 1 && chinese !== '十') return digits.indexOf(chinese);
  const tens = chinese.match(/^([一二三四五六七八九])?十([一二三四五六七八九])?$/u);
  if (tens) return (tens[1] ? digits.indexOf(tens[1]) : 1) * 10 + (tens[2] ? digits.indexOf(tens[2]) : 0);
}

const normalizedName = (name: string) => name.normalize('NFKC').replace(/\s+/g, '').toLowerCase();

function selectName(name: string, cards: NearbyCard[], wantsQueue: boolean, count?: string): RouterDecision {
  if (cards.some(card => card.candidates.filter(c => normalizedName(c.name) === normalizedName(name)).length > 1)) {
    return reply(`清单里有两家都叫“${name}”，无法仅凭这个名称识别门店。请提供具体分店名。`);
  }
  if (!wantsQueue) return reply(`你选的是${name}。要看等位情况，请回复“查 ${name} 排队”。`);
  const partySize = count === undefined ? 4 : Number(count);
  if (partySize < 1 || partySize > 30) return reply('请提供 1 到 30 人的等位人数。');
  return {
    action: 'new_task', kind: 'mobile_task', title: `查${name}的排队情况`,
    args: { scenario: 'meituan_queue', goal: `在美团只读查询${name}的${partySize}人等位情况`, queueTarget: { restaurant: name, partySize } },
    ack: `我去美团查${name}的${partySize}人等位情况。`,
  };
}

/** Unrelated conversation, including explicit booking/ticket instructions, keeps its existing route. */
export function nearbySelectionDecision(
  db: DatabaseSync, event: SelectionEvent, now: Date, weixinScope?: string,
): RouterDecision | undefined {
  if (event.source !== 'weixin' && !event.source.startsWith('lab:')) return;
  const explicit = (event.payload as Record<string, unknown> | undefined)?.nearbySelection;
  const quoted = event.source === 'weixin' && event.text.startsWith('[引用：') && event.text.includes(']\n');
  const body = quoted ? event.text.slice(event.text.lastIndexOf(']\n') + 2) : event.text;
  const text = body.normalize('NFKC').trim().replace(/[。!！?？]+$/u, '').trim();
  if (explicit === undefined && (!text || text.length > 180 || /[\n\r]/.test(text))) return;
  const request = text.match(/^(?:请|麻烦)?(?:帮我)?(?:查询|查一下|查下|查查|查|看看|看一下|看下|看)?\s*(.+?)\s*(?:现在的|目前的|的)?(?:排队情况|等位情况|排队|等位|排多久|等多久)(?:吗)?(?:\s*[,，]?\s*([0-9]{1,2})\s*(?:个)?[人位])?$/u);
  const target = (request?.[1] ?? text).trim();
  const index = readIndex(target);
  let taskId: string | undefined;
  if (explicit !== undefined) {
    const selected = explicit as {taskId?: unknown; index?: unknown} | null;
    if (event.source === 'weixin' || !selected || typeof selected.taskId !== 'string' || !/^task_[a-zA-Z0-9]+$/.test(selected.taskId) ||
        !request || index === undefined || index < 1 || index !== selected.index) return reply(unavailable);
    taskId = selected.taskId;
  }
  // A short shop name can be a selection too. Leave all other free-form chat alone.
  if (index === undefined && !request && !/^[\p{L}\p{N}][\p{L}\p{N} ·()&'-]{1,99}$/u.test(target)) return;
  const bareNumber = index !== undefined && !request && !target.startsWith('第') && !taskId;
  const shown = shownCards(db, event, now, weixinScope, taskId, bareNumber);
  if (!shown && bareNumber) return;
  const cards = shown ?? [];
  if (index !== undefined) {
    if (!cards.length) return reply(unavailable);
    // A quoted title has no trusted card identity; it may even refer to an expired list.
    if (quoted || cards.length > 1) {
      const names = [...new Set(cards.map(c => c.candidates[index - 1]?.name).filter(Boolean))].slice(0, 5);
      return reply(`请确认你指的完整店名和分店${names.length ? '（当前编号可能对应：' + names.join('、') + '）' : ''}，并回复“查 完整店名 排队”。`);
    }
    const candidate = cards[0].candidates[index - 1];
    if (!candidate) return reply(`这张清单只有 ${cards[0].candidates.length} 家，请按清单上的编号选择。`);
    return selectName(candidate.name, cards, !!request, request?.[2]);
  }
  // A named, read-only follow-up also resolves the clarification above. Compare full
  // names first, then exact brand names with a parenthesised branch suffix removed.
  const names = [...new Set(cards.flatMap(card => card.candidates.map(c => c.name)))];
  const query = normalizedName(target);
  const exact = names.filter(name => normalizedName(name) === query);
  const matches = exact.length ? exact : names.filter(name => normalizedName(name).replace(/\([^()]+\)$/u, '') === query);
  if (matches.length > 1) return reply(`这家有多个可能的分店：${matches.slice(0, 5).join('、')}。请回复“查 完整店名 排队”。`);
  if (matches.length === 1) return selectName(matches[0], cards, !!request, request?.[2]);
}
