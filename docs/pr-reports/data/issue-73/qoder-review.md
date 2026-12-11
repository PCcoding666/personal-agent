1 warning loading skill configs. Use /skills to see details.
# Independent review report — #73 W-1 reminder-throttle fix

## 1. Verdict

**GO.**

I reproduced the W-1 counterexample, proved the fix removes it, and proved the tests fail in both directions (under-suppression and over-suppression). Typecheck is clean, targeted tests are 11/11, all property clusters are green (28/28), and 12 independent adversarial probes pass. No new defect of medium or higher severity was found. The two low/informational observations below do not block merge.

Scope reviewed: `git diff origin/main..HEAD` for `src/control/service.ts`, `src/watchdog/watchdog.ts`, `test/property/wait-reminders.test.ts` (HEAD `57878f6`; the extra docs commit touches only `docs/`, and the scoped files are identical to `0e22efa`). The worktree ended clean; only pre-existing untracked `node_modules` remains.

## 2. Findings (severity, location, scenario)

**Diff assessment (summary).** The hook fires inside the success branch immediately after `markMessage(...true)` (`service.ts:1277-1286`). The deferred branch (`:1287-1290`), retry/backoff skips, discard paths, and the `catch` (`:1291-1303`) never notify. Legacy reminders are upgraded to a tagged `body` at `:1222` via `currentWaitReminder`, so recovery re-delivery of a persisted legacy reminder does notify. Subscriber exceptions are isolated per listener. Seeding is monotonic (`watchdog.ts:42-45`, only-if-newer). Startup ordering is safe: `createApp` constructs the Watchdog (`app.ts:180`) before `main.ts:500` calls `control.recover()`, and both outbox and watchdog timers are armed afterwards. Restart creates a new ControlService + new Watchdog, so per-process throttle state resets as intended.

| # | Severity | Location | Finding |
|---|---|---|---|
| F1 | Low (informational) | `src/watchdog/watchdog.ts:42-45`, `src/control/service.ts:140-145` | The unsubscribe handle returned by `onWaitReminderDelivered` is discarded. If multiple `Watchdog`s are ever constructed on one live `ControlService`, listeners accumulate (probe P7: 2→5) and old watchdogs stay reachable. Production constructs exactly one Watchdog per process (`app.ts:180`) and restart creates a new ControlService, so no production leak. Behaviour stays correct with multiple watchdogs (probe P7: still one in-window delivery). |
| F2 | Info | `src/control/service.ts:1277-1286`, `src/plugins/channels/weixin.ts:495` | A `{status:'skipped'}` receipt (Weixin `data.quiet`, i.e. non-dm-origin tasks) is treated as delivery: `markMessage(true)` and the hook both fire although the channel sent nothing (probe P9). This exactly mirrors pre-existing delivery accounting (the outbox already never retried such rows), so it is not a regression introduced by #73—but "delivered" here is nominal. |
| F3 | Nit (test quality) | `test/property/wait-reminders.test.ts:319-353` | The periodic prop's shrinker can collapse the input to `{}`, producing a confusing diagnostic `共 undefined 条，实际 0 条`. The original counterexample (`{windows:3, restartAt:2, seedLegacy:1}`, 4≠3 / 2≠3) is still reported and is the meaningful one. No assertion weakness found. |
| F4 | Info | `src/watchdog/watchdog.ts:20,86-90` | Throttle key remains `taskId` only (not episode). Pre-existing, unchanged. Analysis + probes P4/P4b/P11 show no over-suppression for a new episode: `lastProgressAt` is bumped on progress and stale reminders are discarded by `currentWaitReminder`, so "time since delivery" and "idle time" cannot diverge enough to suppress a legitimate reminder. |

No path was found where a **tagged** wait reminder is delivered without the hook firing: `send`, `flushMessages` (periodic timer), `remindersOnly` flush in `withInboundReply` (probe P8), `resumeOutbox`/force, and recovery all route through the same `deliverMessages` success branch. Early `markMessage(true)` paths (`screenUnlockNotice`, nearby-card accept, `events/cases.ts:134`) never carry `waitReminder` (probe P6). Conversely, the only "hook without channel send" cases are pre-existing delivery-accounting semantics: `skipped`/quiet (F2) and `localOnly` lab sessions (marked accepted).

## 3. Commands + key outputs

```
$ npm run typecheck
> tsc --noEmit
(no diagnostics; exit 0)

$ CI=true node --no-warnings --test test/property/wait-reminders.test.ts test/wait-reminder.test.ts
ℹ tests 11   ℹ pass 11   ℹ fail 0   ℹ cancelled 0   ℹ skipped 0
(3 props: cores 150, W-1 strict 150, periodic 60 iterations; 8 regular tests)

$ CI=true node --no-warnings --test test/property/*.test.ts
ℹ tests 28   ℹ pass 28   ℹ fail 0   ℹ skipped 0
(all 8 property clusters green, incl. guest isolation, append/truncate/rotate, retry backoff, redaction, routing normalization, two-phase writes)

$ git diff --stat origin/main..HEAD -- src/control/service.ts src/watchdog/watchdog.ts test/property/wait-reminders.test.ts
 src/control/service.ts               |  19 ++++-
 src/watchdog/watchdog.ts             |   7 ++
 test/property/wait-reminders.test.ts | 158 +++++++++++++++++++++++++++++++----

$ git diff --quiet && echo CLEAN   →  CLEAN   (after mutation restore)
```

Startup ordering / singleton evidence:

```
$ grep -rn "new Watchdog" src/ | grep -v test
src/app.ts:180:  const watchdog = new Watchdog(control, store, config.watchdog, now);
$ grep -n "recover\|createApp" src/main.ts
488: const app = await createApp(config);   → app.ts:180 constructs the watchdog
500: await control.recover();
```

## 4. Mutation tables (both directions)

**Under-suppression — delete the `onWaitReminderDelivered` registration in the Watchdog constructor (text edit, then restored):**

| Test | Result | Evidence |
|---|---|---|
| W-1 strict prop (`seed=5001, 150`) | **FAIL** | iteration 34/150; shrunk minimal counterexample **`steps: [wait-long, restart, tick]`, `seedLegacy:1`, `seedStale:0`**; "同一进程内同一片段在节流窗口内重复投递（间隔 1 分钟 < 5）" |
| Periodic prop (`seed=5001, 60`) | **FAIL** | original `{windows:3, restartAt:2, seedLegacy:1}` → "应恰好每窗口一条提醒（共 3 条），实际 **4** 条" |
| Core dedup prop | PASS | (1 pass, 2 fail overall) |
| After edit-restore | PASS | `git diff --quiet` → CLEAN; targeted suite back to **11/11, 0 skipped** |

**Over-suppression — seed the throttle with a far-future timestamp (`new Date(8.64e15).toISOString()`) on every delivery:**

| Test | Result | Evidence |
|---|---|---|
| W-1 strict prop | PASS | over-suppression never produces duplicates, so the strict prop alone cannot catch it |
| Core dedup prop | PASS | — |
| Periodic prop | **FAIL** | original `{windows:3, restartAt:2, seedLegacy:1}` → "应恰好每窗口一条提醒（共 3 条），实际 **2** 条" |

Restore confirmed: `git diff --quiet` → CLEAN, `git status` shows no modified repo files, targeted suite 11/11.

## 5. Probe table + supplementary source

Harness: repo's real `Store`/`ControlService`/`ConsoleChannel`/`Watchdog`, clock injected, restart by close→new Store→new ControlService→new Watchdog. Scratch file: `/tmp/qoder-73-probes/probe.test.ts` (not committed).

| Probe | Scenario | Verdict |
|---|---|---|
| P1 | Restart with legacy reminder for an **ended** (cancelled) episode | PASS — discarded, 0 deliveries, hook 0, outbox empty |
| P2 | Restart with stale `since` tag and mismatched `reason` | PASS — both discarded, 0 deliveries, hook 0 |
| P3 | **Watchdog tick before** recovery flush (opposite ordering to the property) | PASS — pending-outbox dedup flushes the persisted row; exactly 1 delivery, hook 1, next tick silent |
| P4 | Recovery delivery seeds **delivery time**; tick exactly one window later | PASS — 2nd periodic reminder delivered; hook timestamps show T1 then T1+5 |
| P4b | Boundary: 4m59s silent, exactly 5m fires | PASS — `remindOnce` uses `elapsed < remindMinutes`, so equality re-reminds |
| P5 | Deferred channel (no token) → token arrives | PASS — deferred: hook 0, one outbox row, no duplicate row on re-tick; on `resumeOutbox` hook fires once; immediate tick silent |
| P6 | Ordinary message; screen-unlock notice (marked delivered without send) | PASS — hook 0 for both; notice `sent=1` (pre-existing semantics, it carries no `waitReminder`) |
| P7 | Multiple watchdogs on one ControlService (listener lifecycle) | PASS — listener set grows 2→5; two watchdogs still yield one in-window delivery (F1 informational) |
| P8 | `withInboundReply` final `remindersOnly` flush | PASS — delivers 1, hook 1 |
| P9 | `{status:'skipped'}` quiet receipt | PASS as designed — channel sent 0, hook 1, message not retried (mirrors pre-existing accounting, F2) |
| P10 | Throwing subscriber | PASS — delivery unaffected, other subscribers still notified, throttle seeded |
| P11 | Out-of-order **earlier** delivery timestamp (monotonic seeding) | PASS — throttle does not rewind; in-window tick stays silent |

```
ℹ tests 12   ℹ pass 12   ℹ fail 0   ℹ cancelled 0   ℹ skipped 0   (duration ~0.9s)
```

Supplementary source (`/tmp/qoder-73-probes/probe.test.ts`, full):

```ts
// Independent adversarial probes for #73 W-1 reminder-throttle fix.
// Scratch-only: imports repo code by absolute path; never committed.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ControlService } from '<repo>/src/control/service.ts';
import { Store } from '<repo>/src/control/store.ts';
import { DEFAULT_CONFIG } from '<repo>/src/core/config.ts';
import { PluginContext, type ChannelProvider, type OutboundMessage, type WorkerRuntime } from '<repo>/src/core/plugin.ts';
import type { Task } from '<repo>/src/core/types.ts';
import { ConsoleChannel } from '<repo>/src/plugins/channels/index.ts';
import { Watchdog } from '<repo>/src/watchdog/watchdog.ts';

const OWNER = 'me';
const TITLE = '手机查询';
const REMIND = 5;
const LEGACY = (reason: string) => `任务「${TITLE}」还在等你处理（${reason}）。`;
const T0 = '2026-11-22T01:00:00.000Z';

const waitingWorker: WorkerRuntime = {
  name: 'builtin',
  async run() { return { status: 'waiting_user', reason: 'question', prompt: '请补充信息', checkpoint: {} }; },
};

class ToggleChannel implements ChannelProvider {
  name = 'console';
  deferred = true;
  sent: { ownerId: string; msg: OutboundMessage }[] = [];
  async send(ownerId: string, msg: OutboundMessage) {
    if (this.deferred) return { status: 'deferred' as const };
    this.sent.push({ ownerId, msg });
    return { status: 'accepted' as const };
  }
}

class Env {
  dir: string;
  dbPath: string;
  clock: Date = new Date(T0);
  channel: ChannelProvider & { sent: { ownerId: string; msg: OutboundMessage }[] };
  store: Store;
  control: ControlService;
  watchdog: Watchdog;
  task: Task;
  hookCalls: { taskId: string; t: Date }[] = [];

  constructor(channel?: ChannelProvider & { sent: { ownerId: string; msg: OutboundMessage }[] }) {
    this.dir = mkdtempSync(join(tmpdir(), 'q73-probe-'));
    this.dbPath = join(this.dir, 'control.sqlite');
    this.channel = channel ?? (new ConsoleChannel(false, false) as any);
    this.store = new Store(this.dbPath, this.now);
    this.control = this.connect();
    this.watchdog = new Watchdog(this.control, this.store, { stallMinutes: 1000, remindMinutes: REMIND }, this.now);
    this.control.onWaitReminderDelivered((taskId, t) => this.hookCalls.push({ taskId, t: new Date(t.getTime()) }));
    const created = this.store.createTask(OWNER, TITLE, 'mobile_task', 'dm');
    this.task = this.store.updateTask(created.id, {
      state: 'waiting_user', waitingFor: 'question',
      checkpoint: { args: { scenario: 'meituan_booking', goal: '查询门店订位' } },
    }, true);
    const q = this.store.queueMessage(OWNER, { type: 'question', taskId: this.task.id, text: '手机暂时不可用，请连接后回复。' });
    this.store.markMessage(q, true);
  }

  now = () => this.clock;
  advance(min: number) { this.clock = new Date(this.clock.getTime() + min * 60_000); }

  private connect(): ControlService {
    const ctx = new PluginContext();
    ctx.channels.set('console', this.channel as any);
    ctx.workers.set('builtin', waitingWorker);
    return new ControlService(ctx, this.store, { ...DEFAULT_CONFIG, channel: 'console', dbPath: this.dbPath }, this.now);
  }

  async restart(): Promise<void> {
    this.store.close();
    this.store = new Store(this.dbPath, this.now);
    this.control = this.connect();
    this.watchdog = new Watchdog(this.control, this.store, { stallMinutes: 1000, remindMinutes: REMIND }, this.now);
    this.control.onWaitReminderDelivered((taskId, t) => this.hookCalls.push({ taskId, t: new Date(t.getTime()) }));
    await this.control.recover();
  }

  reminders() {
    return this.channel.sent.filter(({ msg }) => msg.taskId === this.task.id && !!msg.waitReminder);
  }

  close() { this.store.close(); rmSync(this.dir, { recursive: true, force: true }); }
}

function withEnv(fn: (e: Env) => Promise<void>, channel?: any) {
  return async () => {
    const e = new Env(channel);
    try { await fn(e); } finally { e.close(); }
  };
}

test('P1 restart with legacy reminder for an ENDED episode: never delivered', withEnv(async (e) => {
  e.store.queueMessage(OWNER, { type: 'text', taskId: e.task.id, text: LEGACY('question') });
  e.store.updateTask(e.task.id, { state: 'cancelled', waitingFor: undefined }, true);
  await e.restart();
  await e.control.flushMessages();
  await e.watchdog.check();
  await e.control.flushMessages();
  assert.equal(e.reminders().length, 0, 'ended episode must not deliver the persisted reminder');
  assert.equal(e.hookCalls.length, 0, 'hook must not fire for discarded reminder');
  assert.deepEqual(e.store.unsentMessages(), []);
}));

test('P2 restart with stale tag and mismatched reason: discarded, no delivery', withEnv(async (e) => {
  e.store.queueMessage(OWNER, { type: 'text', taskId: e.task.id, text: '旧提醒', waitReminder: { since: '2020-01-01T00:00:00.000Z', reason: 'question' } });
  e.store.queueMessage(OWNER, { type: 'text', taskId: e.task.id, text: '原因失配', waitReminder: { since: T0, reason: 'screen_unlock' } });
  e.advance(1); // keep idle below remindMinutes so the watchdog does not legitimately re-remind
  await e.restart();
  await e.control.flushMessages();
  await e.watchdog.check();
  await e.control.flushMessages();
  assert.equal(e.reminders().length, 0, 'stale/mismatched reminders must not be delivered');
  assert.equal(e.hookCalls.length, 0);
  assert.deepEqual(e.store.unsentMessages(), []);
}));

test('P3 watchdog tick BEFORE recovery flush: pending-outbox dedup + hook yield exactly one delivery', withEnv(async (e) => {
  e.advance(6);
  e.store.queueMessage(OWNER, { type: 'text', taskId: e.task.id, text: LEGACY('question') });
  // restart without flushing (recover only prunes), then tick first — the opposite ordering to the property harness.
  e.store.close();
  e.store = new Store(e.dbPath, e.now);
  e.control = (e as any).connect();
  e.watchdog = new Watchdog(e.control, e.store, { stallMinutes: 1000, remindMinutes: REMIND }, e.now);
  e.control.onWaitReminderDelivered((taskId, t) => e.hookCalls.push({ taskId, t: new Date(t.getTime()) }));
  await e.control.recover();
  await e.watchdog.check(); // send() should detect the pending current reminder and flush it instead of queueing another
  await e.control.flushMessages();
  assert.equal(e.reminders().length, 1, 'only the persisted reminder is delivered');
  assert.equal(e.hookCalls.length, 1, 'hook fires once for the real delivery');
  await e.watchdog.check();
  await e.control.flushMessages();
  assert.equal(e.reminders().length, 1, 'subsequent tick inside the window must not duplicate');
}));

test('P4 recovery delivery seeds DELIVERY time; periodic re-reminder after window still fires', withEnv(async (e) => {
  e.advance(6);
  const T1 = new Date(e.clock.getTime());
  e.store.queueMessage(OWNER, { type: 'text', taskId: e.task.id, text: LEGACY('question') });
  await e.restart();
  await e.control.flushMessages();
  assert.equal(e.reminders().length, 1, 'recovery delivered the persisted reminder');
  assert.equal(e.hookCalls.length, 1);
  assert.equal(e.hookCalls[0].t.getTime(), T1.getTime(), 'hook carries the actual delivery time');
  e.advance(REMIND); // exactly one window later
  await e.watchdog.check();
  await e.control.flushMessages();
  assert.equal(e.reminders().length, 2, 'periodic re-reminder after the window must not be suppressed');
  assert.equal(e.hookCalls.length, 2);
  assert.equal(e.reminders()[1].msg.waitReminder!.since, T0, 'same waiting episode');
}));

test('P4b inside window (4min59s) tick stays silent; at 5min it fires (boundary)', withEnv(async (e) => {
  e.advance(6);
  e.store.queueMessage(OWNER, { type: 'text', taskId: e.task.id, text: LEGACY('question') });
  await e.restart();
  await e.control.flushMessages();
  assert.equal(e.reminders().length, 1);
  e.advance(REMIND - 1 / 60);
  await e.watchdog.check();
  await e.control.flushMessages();
  assert.equal(e.reminders().length, 1, 'within window must stay silent');
  e.advance(1 / 60);
  await e.watchdog.check();
  await e.control.flushMessages();
  assert.equal(e.reminders().length, 2, 'exactly at remindMinutes the periodic reminder fires');
}));

test('P5 deferred channel: no hook until real delivery; token arrival fires hook once; no duplicate after', async () => {
  const chan = new ToggleChannel();
  const e = new Env(chan as any);
  try {
    e.advance(6);
    await e.watchdog.check(); // queue + attempt: deferred
    assert.equal(chan.sent.length, 0, 'deferred: nothing sent');
    assert.equal(e.hookCalls.length, 0, 'deferred: hook must NOT fire');
    assert.equal(e.store.unsentMessages().length, 1, 'reminder stays in outbox for retry');
    await e.watchdog.check(); // throttled by remindOnce attempt time; must not enqueue a second row
    assert.equal(e.store.unsentMessages().length, 1);
    chan.deferred = false;
    await e.control.resumeOutbox(); // token arrived
    assert.equal(chan.sent.length, 1, 'token arrival delivers the persisted reminder');
    assert.equal(e.hookCalls.length, 1, 'hook fires exactly once on real delivery');
    assert.deepEqual(e.store.unsentMessages(), []);
    await e.watchdog.check();
    await e.control.flushMessages();
    assert.equal(chan.sent.length, 1, 'no duplicate right after delivery');
    assert.equal(e.hookCalls.length, 1);
  } finally { e.close(); }
});

test('P6 ordinary message and pseudo-delivered screen-unlock notice do not fire the hook', withEnv(async (e) => {
  await e.control.send(OWNER, { type: 'text', text: 'hello', taskId: e.task.id });
  assert.equal(e.hookCalls.length, 0, 'ordinary message must not fire wait-reminder hook');
  const noticeId = e.store.queueMessage(OWNER, { type: 'text', taskId: e.task.id, text: '请解锁手机', data: { screenUnlockNotice: true } });
  await e.control.flushMessages();
  assert.equal(e.hookCalls.length, 0, 'screen-unlock notice (marked without channel send) must not fire hook');
  assert.equal(e.reminders().length, 0);
  const row = e.store.db.prepare('SELECT sent FROM messages WHERE id=?').get(noticeId) as { sent: number };
  assert.equal(row.sent, 1, 'pre-existing semantics: notice treated as delivered');
}));

test('P8 withInboundReply final remindersOnly flush delivers and fires the hook', withEnv(async (e) => {
  e.advance(6);
  e.store.queueMessage(OWNER, { type: 'text', taskId: e.task.id, text: LEGACY('question') });
  await e.control.withInboundReply(OWNER, async () => { /* reply work */ });
  assert.equal(e.reminders().length, 1, 'remindersOnly flush delivers the pending reminder');
  assert.equal(e.hookCalls.length, 1, 'hook fires on the remindersOnly delivery path');
  assert.deepEqual(e.store.unsentMessages(), []);
}));

test('P9 quiet/skipped receipt: hook mirrors markMessage(true) although channel did not send', async () => {
  // WeixinChannel returns {status:"skipped"} for data.quiet (non-dm origins). markMessage(true) already
  // considered that delivered before #73; the hook keeps the same definition.
  const chan = new ToggleChannel();
  chan.deferred = false;
  (chan as any).send = async (_o: string, msg: OutboundMessage) => {
    if (msg.data?.quiet) return { status: 'skipped' as const };
    chan.sent.push({ ownerId: _o, msg });
    return { status: 'accepted' as const };
  };
  const e = new Env(chan as any);
  try {
    e.advance(6);
    e.store.queueMessage(OWNER, { type: 'text', taskId: e.task.id, text: LEGACY('question'), data: { quiet: true } });
    await e.control.flushMessages();
    assert.equal(chan.sent.length, 0, 'quiet receipt means the channel did not send');
    assert.equal(e.hookCalls.length, 1, 'hook mirrors markMessage(true), matching pre-existing delivery accounting');
    assert.deepEqual(e.store.unsentMessages(), [], 'message is not retried (pre-existing semantics)');
  } finally { e.close(); }
});

test('P10 a throwing subscriber cannot block delivery or other subscribers', withEnv(async (e) => {
  e.control.onWaitReminderDelivered(() => { throw new Error('subscriber boom'); });
  e.advance(6);
  e.store.queueMessage(OWNER, { type: 'text', taskId: e.task.id, text: LEGACY('question') });
  await e.control.flushMessages(); // must not reject
  assert.equal(e.reminders().length, 1, 'delivery unaffected by throwing subscriber');
  assert.equal(e.hookCalls.length, 1, 'later subscribers still notified');
  await e.watchdog.check();
  await e.control.flushMessages();
  assert.equal(e.reminders().length, 1, 'watchdog subscriber was still notified and throttles the window');
}));

test('P11 seeding is monotonic: an out-of-order earlier delivery cannot rewind the throttle', withEnv(async (e) => {
  e.advance(6); // T2 = T0+6
  e.store.queueMessage(OWNER, { type: 'text', taskId: e.task.id, text: LEGACY('question') });
  await e.control.flushMessages();
  assert.equal(e.reminders().length, 1);
  // Simulate a stray listener invocation with an EARLIER delivery time (T1 = T0).
  for (const fn of (e.control as any).waitReminderListeners) fn(e.task.id, new Date(T0));
  e.advance(1); // T0+7: only 1 min after the real delivery, 7 min after the stray one
  await e.watchdog.check();
  await e.control.flushMessages();
  assert.equal(e.reminders().length, 1, 'throttle must keep the newer delivery time (no rewind)');
}));

test('P7 listener accumulation when watchdogs are recreated on one ControlService (lifecycle probe)', async () => {
  const e = new Env();
  try {
    const size = () => (e.control as any).waitReminderListeners.size as number;
    assert.equal(size(), 2, 'one watchdog listener + one probe counter listener');
    const wds = [1, 2, 3].map(() => new Watchdog(e.control, e.store, { stallMinutes: 1000, remindMinutes: REMIND }, e.now));
    assert.equal(size(), 5, 'each new watchdog on the same control adds a listener (no unsubscribe kept)');
    // Two watchdogs on one control must still not duplicate a window delivery.
    e.advance(6);
    e.store.queueMessage(OWNER, { type: 'text', taskId: e.task.id, text: LEGACY('question') });
    await e.control.flushMessages();
    assert.equal(e.reminders().length, 1);
    await wds[0].check();
    await e.control.flushMessages();
    await wds[1].check();
    await e.control.flushMessages();
    assert.equal(e.reminders().length, 1, 'multi-watchdog on one control still suppresses in-window duplicates');
  } finally { e.close(); }
});
```

## 6. Uncertainties

- I did not rerun the full repo suite (browser/desk tests are heavy and out of the brief's scope); verification stopped at typecheck, the 11 targeted tests, and all 28 property tests. The orchestrator's own serial full-suite run is archived but not independently reproduced here.
- I did not regenerate the archived E2E/docs evidence. My independent mutation results coincide exactly with the archived claim (same seed, same shrunk counterexample), which raises confidence in that evidence, but I treated it as untrusted.
- Executed on local Node v26.3.0 while the project targets Node 24. The property/probe code is dependency-free (`node:test` + `node:sqlite`); no version-sensitive behavior was observed, but CI runs Node 24.
- The `skipped`-receipt finding (F2) was probed with a stub mirroring `weixin.ts:495`; real Weixin channel behavior (token/API paths) was not exercised, per the no-device/no-network red line.
- The multi-watchdog accumulation (F1) is demonstrated but is a lifecycle property, not reachable through the production wiring (`src/app.ts:180` + `src/main.ts:488-500`); if future code ever hot-reloads the Watchdog on a long-lived ControlService, the unused unsubscribe becomes a real leak.
qoder exit=0
