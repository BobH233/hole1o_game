// 20 Hz move-intent scheduler with immediate start/stop response and a client-side rate budget.
// DOM-free: the session feeds it raw direction samples and flushes the returned messages over the socket.
//
// Behaviour:
//  - Rest → first non-zero intent: emitted immediately (as soon as the rate budget allows) so the
//    sample is not delayed up to 50 ms by the 20 Hz slot; very short taps are no longer lost just
//    because they ended before the next slot.
//  - Holding a direction: resampled every 50 ms (20 Hz). The server still arbitrates inputs per
//    20 Hz frame (highest seq in the frame wins); the client never decides game outcomes.
//  - Release: a zero vector is sent immediately (or as soon as the rate budget allows, at most one
//    50 ms token refill later) whenever a non-zero vector was actually sent.
//  - Rapid repeated press/release: a token bucket (20 messages/s, burst 3) caps the average rate
//    well inside the server's input allowance (20/s, burst 24). A press without budget waits for a
//    token; a release without budget keeps a pending zero that always has priority over new samples,
//    so the final state reliably ends in "stop". A tap whose release follows its press before the
//    server's frame is processed may be superseded by the zero vector (server arbitration) — the
//    client neither prevents nor guarantees movement for such taps.
//  - stop() (blur / pause menu / hidden tab / leave / death): emits a final zero vector immediately
//    even when the rate budget is exhausted.
import { normalizeMove, type MoveInput } from '../sync/predict';

export type InputReason = 'start' | 'sample' | 'release' | 'stop';

export interface ScheduledInput {
  input: MoveInput;
  reason: InputReason;
}

export interface InputSchedulerOptions {
  /** Sampling period, 50 ms = 20 Hz. */
  sampleIntervalMs?: number;
  /** Token-bucket burst capacity for the client-side output rate limiter (default 3). */
  burstCapacity?: number;
}

const TOKEN_EPS = 1e-9;

/**
 * Turns a continuous desired direction into a rate-limited stream of inputs:
 *  - rest → move: immediate `start`,
 *  - hold: `sample` every 50 ms,
 *  - move → rest: immediate `release` zero vector,
 *  - forced stop: `stop` zero vector, bypassing the budget,
 *  - nothing while idle, and no burst catch-up after a stalled frame.
 *
 * Sequence numbers are monotonic for one round. resetSequence() is called when the server starts a
 * new round or reconnects (new connection baseline); it also resets the rate budget.
 */
export class InputScheduler {
  private readonly interval: number;
  private readonly capacity: number;
  private direction = { x: 0, z: 0 };
  private seq = 0;
  private active = false;
  private lastSentNonZero = false;
  private nextSampleAt = 0;
  private canSend = true;
  private lastEmitAt = -Infinity;
  private emittedCount = 0;
  private suppressedCount = 0;
  private startedCount = 0;
  private skippedForBudget = 0;
  private tokens: number;
  private lastRefillAt: number | null = null;

  constructor(options: InputSchedulerOptions = {}) {
    this.interval = Math.max(10, options.sampleIntervalMs ?? 50);
    this.capacity = Math.max(1, Math.floor(options.burstCapacity ?? 3));
    this.tokens = this.capacity;
  }

  /** Enables sampling (round playing and socket usable). Preserves the token budget. */
  activate(nowMs: number): void {
    if (this.active) return;
    this.refill(nowMs);
    this.active = true;
    this.nextSampleAt = nowMs;
  }

  /** Stops sampling without sending (e.g. round ended, socket replaced). Clears desired direction. */
  deactivate(): void {
    this.active = false;
    this.direction = { x: 0, z: 0 };
    this.lastSentNonZero = false;
  }

  get isActive(): boolean {
    return this.active;
  }

  get currentSeq(): number {
    return this.seq;
  }

  /** Latest desired direction after normalisation. */
  getDirection(): { moveX: number; moveZ: number } {
    return { moveX: this.direction.x, moveZ: this.direction.z };
  }

  /** True when the last emitted input had a non-zero direction. */
  get moving(): boolean {
    return this.lastSentNonZero;
  }

  /** Outgoing queue gate: when false, no messages are emitted and pending states are kept. */
  setCanSend(canSend: boolean): void {
    this.canSend = canSend;
    if (!canSend) this.suppressedCount += 1;
  }

  /** New round / reconnect baseline: seq restarts at 1 and the rate budget is refilled. */
  resetSequence(): void {
    this.seq = 0;
    this.lastSentNonZero = false;
    this.tokens = this.capacity;
    this.lastRefillAt = null;
    this.nextSampleAt = 0;
  }

  /**
   * Updates the desired world-space direction. Returns true when a non-zero direction was released
   * this call (callers may call update(now) immediately to flush the zero vector at once).
   */
  setDirection(moveX: number, moveZ: number): boolean {
    const n = normalizeMove(moveX, moveZ);
    const wasMoving = this.direction.x !== 0 || this.direction.z !== 0;
    const isMoving = n.x !== 0 || n.z !== 0;
    this.direction = { x: n.x, z: n.z };
    return wasMoving && !isMoving;
  }

  /**
   * Advances the scheduler. Call whenever the desired direction changes and from the session's
   * timer loop (e.g. every 25 ms) with a monotonic millisecond clock; returns at most one message.
   */
  update(nowMs: number): ScheduledInput | null {
    if (!this.active) return null;
    this.refill(nowMs);
    if (!this.canSend) {
      this.suppressedCount += 1;
      return null;
    }

    const moving = this.direction.x !== 0 || this.direction.z !== 0;

    // Priority: finish a stop once a non-zero vector has reached the server (release / rapid taps).
    if (!moving) {
      if (!this.lastSentNonZero) return null;
      if (!this.tryConsume()) return null; // budget exhausted: keep the pending zero, flush on a later update
      this.nextSampleAt = nowMs + this.interval;
      return this.emit(0, 0, nowMs, 'release');
    }

    // Rest → first non-zero intent: send as soon as the rate budget allows, without waiting for a slot.
    if (!this.lastSentNonZero) {
      if (!this.tryConsume()) return null;
      this.nextSampleAt = nowMs + this.interval;
      return this.emit(this.direction.x, this.direction.z, nowMs, 'start');
    }

    // Holding: one sample every 50 ms. When the budget is empty the slot is skipped (never queued),
    // so the long-run output rate can never exceed 20 messages per second.
    if (nowMs + 0.5 < this.nextSampleAt) return null;
    if (nowMs - this.nextSampleAt > this.interval * 3) {
      this.nextSampleAt = nowMs + this.interval; // do not burst after a long stall
    } else {
      this.nextSampleAt += this.interval;
    }
    if (!this.tryConsume()) {
      this.skippedForBudget += 1;
      return null;
    }
    return this.emit(this.direction.x, this.direction.z, nowMs, 'sample');
  }

  /**
   * Forced stop (pause menu, window blur, hidden tab, leaving the round, local death).
   * Emits a final zero vector immediately if a non-zero vector was the last thing sent, even if
   * the rate budget is exhausted. Deactivates sampling.
   */
  stop(nowMs: number): ScheduledInput | null {
    let out: ScheduledInput | null = null;
    if (this.active && this.lastSentNonZero && this.canSend) {
      this.refill(nowMs);
      out = this.emit(0, 0, nowMs, 'stop');
      // Count the forced stop against the budget when possible, but never block it.
      this.tokens = Math.max(0, this.tokens - 1);
      this.nextSampleAt = nowMs + this.interval;
    }
    this.active = false;
    this.direction = { x: 0, z: 0 };
    this.lastSentNonZero = false;
    return out;
  }

  private refill(nowMs: number): void {
    if (this.lastRefillAt === null) {
      this.lastRefillAt = nowMs;
      return;
    }
    if (nowMs <= this.lastRefillAt) return;
    const gained = ((nowMs - this.lastRefillAt) / this.interval) * 1;
    this.lastRefillAt = nowMs;
    this.tokens = Math.min(this.capacity, this.tokens + gained);
  }

  private tryConsume(): boolean {
    if (this.tokens + TOKEN_EPS < 1) return false;
    this.tokens = Math.max(0, this.tokens - 1);
    return true;
  }

  private emit(moveX: number, moveZ: number, nowMs: number, reason: InputReason): ScheduledInput {
    this.seq += 1;
    this.lastEmitAt = nowMs;
    this.lastSentNonZero = moveX !== 0 || moveZ !== 0;
    this.emittedCount += 1;
    if (reason === 'start') this.startedCount += 1;
    return { input: { seq: this.seq, moveX, moveZ }, reason };
  }

  /** Diagnostics for tests / stats overlay. */
  getDiagnostics(): {
    seq: number;
    lastEmitAt: number;
    emittedCount: number;
    suppressedCount: number;
    startedCount: number;
    skippedForBudget: number;
    lastSentNonZero: boolean;
    tokens: number;
    burstCapacity: number;
  } {
    return {
      seq: this.seq,
      lastEmitAt: this.lastEmitAt,
      emittedCount: this.emittedCount,
      suppressedCount: this.suppressedCount,
      startedCount: this.startedCount,
      skippedForBudget: this.skippedForBudget,
      lastSentNonZero: this.lastSentNonZero,
      tokens: this.tokens,
      burstCapacity: this.capacity,
    };
  }
}
