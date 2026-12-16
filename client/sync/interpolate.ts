// Timestamped short-buffer interpolation for remote players and dynamic entities.
// Positions are held (never extrapolated indefinitely) when the stream stalls.

export interface PoseSample {
  /** Local monotonic arrival time (ms) of this sample. */
  at: number;
  /** Authoritative tick the pose belongs to (for diagnostics / ordering). */
  tick: number;
  x: number;
  z: number;
  rot?: number;
  dist?: number;
  /** When false the object/player is not present in this sample. */
  present?: boolean;
}

export interface Pose {
  x: number;
  z: number;
  rot: number;
  dist: number;
}

export interface PoseTrackOptions {
  /** Maximum samples kept per track (older samples are dropped). */
  maxSamples?: number;
  /** Distance (world units) above which a transition is treated as a teleport and snapped, not swept. */
  snapDistance?: number;
  /** Angular jump (radians) above which rotation is snapped instead of lerped. */
  snapAngle?: number;
}

export interface PoseEvaluation {
  pose: Pose | null;
  /** How far render time is past the newest sample. 0 while interpolating in range. */
  holdingMs: number;
  /** True when the stream is older than `staleAfterMs`. */
  stale: boolean;
  /** True when the algorithm had to snap instead of interpolate on this evaluation. */
  snapped: boolean;
  /** True when the buffer had no samples at all. */
  empty: boolean;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function wrapAngleDiff(from: number, to: number): number {
  let d = (to - from) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
}

function poseDistance(a: PoseSample, b: PoseSample): number {
  return Math.hypot(b.x - a.x, b.z - a.z);
}

function isPresent(sample: PoseSample): boolean {
  return sample.present !== false;
}

/**
 * Interpolates a single moving object. `evaluate(nowMs, delayMs)` renders the
 * pose at `nowMs - delayMs` using the two bracketing samples.
 *
 * Stall behaviour: once render time passes the newest sample the newest pose is
 * held and `holdingMs` grows. No velocity extrapolation is attempted, so a
 * disconnected remote never drifts to infinity.
 */
export class PoseTrack {
  private readonly samples: PoseSample[] = [];
  private readonly maxSamples: number;
  private readonly snapDistance: number;
  private readonly snapAngle: number;
  private staleAfterMs = 500;

  constructor(options: PoseTrackOptions = {}) {
    this.maxSamples = Math.max(2, options.maxSamples ?? 24);
    this.snapDistance = options.snapDistance ?? 4.5;
    this.snapAngle = options.snapAngle ?? 1.6;
  }

  /** Alias used by tests. */
  static create(options?: PoseTrackOptions): PoseTrack {
    return new PoseTrack(options);
  }

  setStaleAfter(ms: number): void {
    this.staleAfterMs = Math.max(0, ms);
  }

  clear(): void {
    this.samples.length = 0;
  }

  get size(): number {
    return this.samples.length;
  }

  get latest(): PoseSample | null {
    return this.samples.length > 0 ? this.samples[this.samples.length - 1] : null;
  }

  push(sample: PoseSample): void {
    const last = this.latest;
    if (last) {
      // Ignore out-of-order or duplicate-time samples from an older frame.
      if (sample.at < last.at) return;
      if (sample.at === last.at) {
        if (sample.tick < last.tick) return;
        this.samples[this.samples.length - 1] = { ...sample };
        return;
      }
    }
    this.samples.push({ ...sample });
    while (this.samples.length > this.maxSamples) this.samples.shift();
  }

  evaluate(nowMs: number, delayMs: number, staleAfterMs = this.staleAfterMs): PoseEvaluation {
    const n = this.samples.length;
    if (n === 0) return { pose: null, holdingMs: 0, stale: false, snapped: false, empty: true };
    const renderTime = nowMs - delayMs;
    const first = this.samples[0];
    const last = this.samples[n - 1];

    if (renderTime >= last.at) {
      const holdingMs = renderTime - last.at;
      const pose = isPresent(last)
        ? { x: last.x, z: last.z, rot: last.rot ?? 0, dist: last.dist ?? 0 }
        : null;
      return { pose, holdingMs, stale: holdingMs > staleAfterMs, snapped: true, empty: false };
    }
    if (renderTime <= first.at) {
      const pose = isPresent(first)
        ? { x: first.x, z: first.z, rot: first.rot ?? 0, dist: first.dist ?? 0 }
        : null;
      return { pose, holdingMs: 0, stale: false, snapped: true, empty: false };
    }

    // Find i such that samples[i].at <= renderTime < samples[i+1].at.
    let i = n - 2;
    for (let k = 0; k < n - 1; k++) {
      if (this.samples[k].at <= renderTime && renderTime < this.samples[k + 1].at) {
        i = k;
        break;
      }
    }
    const a = this.samples[i];
    const b = this.samples[i + 1];
    const span = b.at - a.at;
    const alpha = span > 0 ? Math.max(0, Math.min(1, (renderTime - a.at) / span)) : 1;

    const aOn = isPresent(a);
    const bOn = isPresent(b);
    if (aOn !== bOn) {
      // Appearing / disappearing is a step change: show the state at the later sample
      // only once the render clock reaches it, otherwise keep the earlier state.
      const useB = alpha >= 1;
      const pick = useB ? b : a;
      const on = useB ? bOn : aOn;
      return {
        pose: on ? { x: pick.x, z: pick.z, rot: pick.rot ?? 0, dist: pick.dist ?? 0 } : null,
        holdingMs: 0,
        stale: false,
        snapped: true,
        empty: false,
      };
    }
    if (!aOn && !bOn) {
      return { pose: null, holdingMs: 0, stale: false, snapped: false, empty: false };
    }

    const teleport = poseDistance(a, b) > this.snapDistance;
    if (teleport) {
      // Do not sweep across a teleport (respawn, round reset, correction).
      const pick = alpha >= 1 ? b : a;
      return {
        pose: { x: pick.x, z: pick.z, rot: pick.rot ?? 0, dist: pick.dist ?? 0 },
        holdingMs: 0,
        stale: false,
        snapped: true,
        empty: false,
      };
    }

    const aRot = a.rot ?? 0;
    const bRot = b.rot ?? 0;
    const rot = Math.abs(wrapAngleDiff(aRot, bRot)) > this.snapAngle ? (alpha >= 0.5 ? bRot : aRot) : aRot + wrapAngleDiff(aRot, bRot) * alpha;
    const aDist = a.dist ?? 0;
    const bDist = b.dist ?? 0;
    return {
      pose: {
        x: lerp(a.x, b.x, alpha),
        z: lerp(a.z, b.z, alpha),
        rot,
        dist: Math.abs(bDist - aDist) > 8 ? (alpha >= 0.5 ? bDist : aDist) : lerp(aDist, bDist, alpha),
      },
      holdingMs: 0,
      stale: false,
      snapped: false,
      empty: false,
    };
  }
}

/**
 * Small helper for interpolating server-authoritative countdowns / timers
 * (e.g. 120s round clock) between authoritative frames without trusting the
 * local clock for any game outcome.
 */
export function interpolateNumber(a: number, b: number, alpha: number): number {
  return lerp(a, b, Math.max(0, Math.min(1, alpha)));
}
