// 可注入时钟：生产使用单调 performance.now() + setTimeout；测试使用 ManualClock 精确推进。

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: Clock = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, Math.max(0, ms)),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

interface ManualTimer {
  id: number;
  at: number;
  seq: number;
  fn: () => void;
}

/** 手动时钟：advance(ms) 按时间顺序同步触发所有到期定时器（含回调中新调度且 <= 目标时间的定时器）。 */
export class ManualClock implements Clock {
  private current = 0;
  private nextId = 1;
  private timers = new Map<number, ManualTimer>();

  now(): number {
    return this.current;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.set(id, { id, at: this.current + Math.max(0, ms), seq: id, fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  /** 推进指定毫秒并触发所有到期回调；帧回调中再次调度的 0ms 定时器也会在本轮触发。 */
  advance(ms: number): void {
    const target = this.current + ms;
    let guard = 0;
    for (;;) {
      let best: ManualTimer | null = null;
      for (const t of this.timers.values()) {
        if (t.at > target) continue;
        if (!best || t.at < best.at || (t.at === best.at && t.seq < best.seq)) best = t;
      }
      if (!best) break;
      this.timers.delete(best.id);
      this.current = Math.max(this.current, best.at);
      best.fn();
      guard += 1;
      if (guard > 1_000_000) throw new Error('ManualClock runaway: possible zero-delay loop');
    }
    this.current = target;
  }

  /** 推进整帧（默认 50ms）。 */
  advanceFrames(frames: number, tickMs = 50): void {
    this.advance(frames * tickMs);
  }

  pendingTimers(): number {
    return this.timers.size;
  }
}
