// Heartbeat RTT estimation and server-clock alignment. DOM-free.

export interface RttSample {
  /** Smoothed round-trip time in ms. */
  rttMs: number;
  /** Smoothed (serverTime - localTime) offset in ms when the pong carried a server timestamp. */
  serverTimeOffsetMs: number | null;
}

export interface RttClockOptions {
  /** EWMA smoothing factor for RTT (0..1). */
  alpha?: number;
  /** Ignore pongs whose RTT exceeds the best observed RTT by this much when estimating clock offset. */
  offsetSlackRatio?: number;
  /** Maximum unmatched pings kept in memory. */
  maxPending?: number;
  /** Smoothing factor for the server-clock offset. */
  offsetAlpha?: number;
}

/**
 * Tracks ping/pong samples. Timestamps are local monotonic milliseconds
 * (performance.now()); `serverNowMs` is optional for protocols that echo it.
 */
export class RttClock {
  private readonly alpha: number;
  private readonly offsetSlackRatio: number;
  private readonly maxPending: number;
  private readonly offsetAlpha: number;

  private readonly pending = new Map<number, number>();
  private ewma: number | null = null;
  private best = Infinity;
  private lastPongAt = -Infinity;
  private offsetMs: number | null = null;

  constructor(options: RttClockOptions = {}) {
    this.alpha = options.alpha ?? 0.2;
    this.offsetSlackRatio = options.offsetSlackRatio ?? 1.25;
    this.maxPending = options.maxPending ?? 8;
    this.offsetAlpha = options.offsetAlpha ?? 0.15;
  }

  onPingSent(id: number, sentAtMs: number): void {
    this.pending.set(id, sentAtMs);
    // Bound memory if the peer stops answering; keep the newest samples.
    while (this.pending.size > this.maxPending) {
      const oldest = this.pending.keys().next().value as number | undefined;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
  }

  /**
   * Consumes a pong. Unknown / duplicate pong ids are ignored (returns null), so
   * pongs from an old socket or a previous round cannot skew the estimate.
   */
  onPong(id: number, recvAtMs: number, serverNowMs?: number): RttSample | null {
    const sentAt = this.pending.get(id);
    if (sentAt === undefined) return null;
    this.pending.delete(id);
    const rawRtt = recvAtMs - sentAt;
    if (!Number.isFinite(rawRtt) || rawRtt < 0) return null;
    const rtt = rawRtt;
    this.ewma = this.ewma === null ? rtt : this.ewma + this.alpha * (rtt - this.ewma);
    this.lastPongAt = recvAtMs;
    this.best = Math.min(this.best, rtt);

    if (typeof serverNowMs === 'number' && Number.isFinite(serverNowMs)) {
      const rawOffset = serverNowMs + rtt / 2 - recvAtMs;
      // Prefer samples close to the best RTT: queueing delay distorts one direction only.
      if (this.offsetMs === null || rtt <= this.best * this.offsetSlackRatio + 2) {
        this.offsetMs = this.offsetMs === null ? rawOffset : this.offsetMs + this.offsetAlpha * (rawOffset - this.offsetMs);
      }
    }
    return { rttMs: this.ewma, serverTimeOffsetMs: this.offsetMs };
  }

  /** Removes pings that were never answered and returns their ids. */
  prune(nowMs: number, timeoutMs = 5000): number[] {
    const removed: number[] = [];
    for (const [id, sentAt] of this.pending) {
      if (nowMs - sentAt > timeoutMs) {
        this.pending.delete(id);
        removed.push(id);
      }
    }
    return removed;
  }

  reset(): void {
    this.pending.clear();
    this.ewma = null;
    this.best = Infinity;
    this.lastPongAt = -Infinity;
    this.offsetMs = null;
  }

  get rttMs(): number | null {
    return this.ewma;
  }

  get lastRttMs(): number | null {
    return this.lastPongAt === -Infinity || this.ewma === null ? null : this.ewma;
  }

  get bestRttMs(): number {
    return this.best;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  get serverTimeOffsetMs(): number | null {
    return this.offsetMs;
  }

  /** Local monotonic time of the last accepted pong, -Infinity before the first pong. */
  get lastPongAtMs(): number {
    return this.lastPongAt;
  }

  /** Milliseconds since the last accepted pong (Infinity before the first pong). */
  msSinceLastPong(nowMs: number): number {
    return nowMs - this.lastPongAt;
  }

  toServerTime(localMs: number): number | null {
    return this.offsetMs === null ? null : localMs + this.offsetMs;
  }

  toLocalTime(serverMs: number): number | null {
    return this.offsetMs === null ? null : serverMs - this.offsetMs;
  }
}
