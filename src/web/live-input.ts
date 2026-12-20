// One pacer per GPT Live connection. The browser captures 24 kHz mono PCM16.
// Clock stalls must never give the next send a credit for the entire stall.
const MAX_AGE_MS = 350;
const MAX_PENDING_MS = 300;
const MAX_BUFFER_BYTES = 3 * 6500;

type Packet = { raw: string; at: number; ms: number };
export type AudioDrop = 'stale' | 'overflow' | 'backpressure' | 'invalid' | 'cooldown' | 'downstream_stall';

export class LiveInputPacer {
  private pending: Packet[] = [];
  private backlog = 0;
  private nextAt = 0;
  private pauseUntil = -Infinity;
  private unansweredMs = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private readonly send: (raw: string) => void;
  private readonly buffered: () => number;
  private readonly drop: (reason: AudioDrop) => void;
  private readonly now: () => number;

  constructor(send: (raw: string) => void, buffered: () => number, drop: (reason: AudioDrop) => void,
              now = () => performance.now()) {
    this.send = send;
    this.buffered = buffered;
    this.drop = drop;
    this.now = now;
  }

  // bufferedAmount only covers the local socket. A remote relay can still
  // accumulate PCM and flush it in a burst. GPT Live normally streams audio
  // even during silence, so cap outstanding input well below a 5s burst.
  outputReceived(): void {
    this.unansweredMs = 0;
  }

  rateLimited(): void {
    this.pauseUntil = this.now() + 500;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.backlog = 0;
    const count = this.pending.length;
    this.pending.length = 0;
    for (let i = 0; i < count; i++) this.drop('cooldown');
  }

  push(raw: string, audio: unknown, at = this.now()): void {
    if (this.closed) return;
    const ms = typeof audio === 'string' ? Buffer.byteLength(audio, 'base64') / 48 : 0;
    if (!ms || ms > MAX_PENDING_MS) return this.drop('invalid');
    if (this.now() < this.pauseUntil || at < this.pauseUntil) return this.drop('cooldown');
    if (this.now() - at > MAX_AGE_MS) return this.drop('stale');
    if (this.buffered() >= MAX_BUFFER_BYTES) return this.drop('backpressure');
    while (this.pending.length && (this.backlog + ms > MAX_PENDING_MS || this.pending.length >= 16)) {
      this.backlog -= this.pending.shift()!.ms;
      this.drop('overflow');
    }
    this.pending.push({ raw, at, ms });
    this.backlog += ms;
    if (!this.timer) this.pump();
  }

  private pump(): void {
    this.timer = undefined;
    while (this.pending.length && !this.closed) {
      const now = this.now();
      const wait = this.nextAt - now;
      if (wait > 0) {
        this.timer = setTimeout(() => this.pump(), Math.ceil(wait));
        return;
      }
      const frame = this.pending.shift()!;
      this.backlog = this.pending.length ? this.backlog - frame.ms : 0;
      if (now - frame.at > MAX_AGE_MS) { this.drop('stale'); continue; }
      if (this.buffered() >= MAX_BUFFER_BYTES) { this.drop('backpressure'); continue; }
      if (this.unansweredMs + frame.ms > 2500) { this.drop('downstream_stall'); continue; }
      // Absorb small timer jitter, never flush multiple overdue frames.
      const jitter = now - this.nextAt;
      this.nextAt = (jitter < Math.min(5, frame.ms * 0.1) ? this.nextAt : now) + frame.ms;
      this.unansweredMs += frame.ms;
      this.send(frame.raw);
    }
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.pending.length = 0;
  }
}
