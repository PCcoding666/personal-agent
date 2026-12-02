// Pure helpers for the conversation list. No DOM access, so node:test can import them directly.

export const NEW_TITLE = '新对话';
const DAY = 86_400_000;

// A conversation that was created but never used. The server stamps both times from the same
// instant on creation and moves updated_at on the first message.
export function untouched(session) {
  return session.title === NEW_TITLE && session.created_at === session.updated_at;
}

export function matchSessions(rows, query) {
  const needle = String(query ?? '').trim().toLowerCase();
  return needle ? rows.filter(row => String(row.title).toLowerCase().includes(needle)) : rows;
}

// Calendar day of an instant in the given zone, as the UTC midnight of that date.
function calendarDay(ms, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {timeZone, year:'numeric', month:'2-digit', day:'2-digit'}).formatToParts(ms);
  const pick = type => Number(parts.find(part => part.type === type).value);
  return Date.UTC(pick('year'), pick('month') - 1, pick('day'));
}

// Keeps the incoming order (the server sorts by latest activity) and drops empty groups.
export function groupSessions(rows, now, timeZone) {
  const today = calendarDay(now, timeZone);
  const groups = [['今天', []], ['昨天', []], ['7 天内', []], ['更早', []]];
  for (const row of rows) {
    const at = Date.parse(row.updated_at);
    const age = Number.isFinite(at) ? Math.round((today - calendarDay(at, timeZone)) / DAY) : Infinity;
    groups[age <= 0 ? 0 : age === 1 ? 1 : age < 7 ? 2 : 3][1].push(row);
  }
  return groups.filter(([, items]) => items.length).map(([label, items]) => ({label, rows: items}));
}

export function greeting(hour) {
  const part = hour < 5 ? '夜深了' : hour < 11 ? '早上好' : hour < 13 ? '中午好' : hour < 18 ? '下午好' : '晚上好';
  return part + '，想让我办点什么？';
}
