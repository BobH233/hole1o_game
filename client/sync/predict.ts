// Local-only movement prediction for the authoritative multiplayer round.
// Scores, radius, eating, items and the match clock are never predicted here.
// DOM-free so the same module runs in the browser, offline tests and Node.
import { DEFAULT_PLAY_BOUNDS, MOVE_MODEL, TICK_MS } from '../../shared/protocol';

export interface MoveInput {
  seq: number;
  /** Normalised world-space direction, |v| <= 1. */
  moveX: number;
  moveZ: number;
}

export interface MotionState {
  x: number;
  z: number;
  vx: number;
  vz: number;
}

export interface PhysicsConfig {
  /** Server tick duration used for one input sample. 20 Hz → 0.05 s. */
  tickSeconds: number;
  baseSpeed: number;
  radiusSpeed: number;
  accel: number;
  decel: number;
  boostFactor: number;
  minRadius: number;
  maxRadius: number;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

/** Built from the shared protocol move model so prediction matches the server's movement formula. */
export const DEFAULT_PHYSICS: PhysicsConfig = {
  tickSeconds: TICK_MS / 1000,
  baseSpeed: MOVE_MODEL.baseSpeed,
  radiusSpeed: MOVE_MODEL.radiusSpeed,
  accel: MOVE_MODEL.accel,
  decel: MOVE_MODEL.decel,
  boostFactor: MOVE_MODEL.boostFactor,
  minRadius: MOVE_MODEL.minRadius,
  maxRadius: MOVE_MODEL.maxRadius,
  minX: DEFAULT_PLAY_BOUNDS.minX,
  maxX: DEFAULT_PLAY_BOUNDS.maxX,
  minZ: DEFAULT_PLAY_BOUNDS.minZ,
  maxZ: DEFAULT_PLAY_BOUNDS.maxZ,
};

export interface MotionModifiers {
  /** P02 root: the target cannot move at all while active. */
  rooted?: boolean;
  /** P04 syrup: multiplicative speed factor (0.75 while active). */
  speedFactor?: number;
}

/** P04 slows movement by 25% while active. */
export const P04_SPEED_FACTOR = 0.75;

export interface AuthoritativeMotion {
  roundId: string;
  tick: number;
  /** Highest local input sequence the server has applied. */
  ackSeq: number;
  x: number;
  z: number;
  vx: number;
  vz: number;
  r: number;
  boostActive: boolean;
  alive: boolean;
  /** Server says this position must be taken as-is (respawn, teleport, full snapshot, reconnect). */
  snap?: boolean;
  /** Optional self penalty modifiers (P02 root / P04 slow) mirrored from party state. */
  rooted?: boolean;
  speedFactor?: number;
}

export interface PredictorOptions {
  physics?: Partial<PhysicsConfig>;
  /** Time constant (seconds) for smoothing small visual corrections. */
  smoothTau?: number;
  /** Snap when the correction exceeds snapDistance + snapRadiusFactor * radius. */
  snapDistance?: number;
  snapRadiusFactor?: number;
  /** Cap the number of unacknowledged inputs replayed every frame. */
  maxPending?: number;
  /** A tick jump larger than this many ticks snaps instead of smoothing. */
  tickJumpSnap?: number;
}

export type CorrectionMode = 'smooth' | 'snap';

export interface PredictorDiagnostics {
  initialized: boolean;
  predicted: MotionState;
  offsetX: number;
  offsetZ: number;
  offsetMagnitude: number;
  pendingCount: number;
  ackSeq: number | null;
  tick: number | null;
  alive: boolean;
  lastMode: CorrectionMode | null;
  lastError: number;
  corrections: number;
  snaps: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function approachVelocity(vx: number, vz: number, tvx: number, tvz: number, maxDelta: number): [number, number] {
  const dvx = tvx - vx;
  const dvz = tvz - vz;
  const dl = Math.hypot(dvx, dvz);
  if (dl <= maxDelta || dl < 1e-6) return [tvx, tvz];
  const k = maxDelta / dl;
  return [vx + dvx * k, vz + dvz * k];
}

/** Clamps direction to the unit disc and applies the shared dead zone (length < 0.02 → stop). */
export function normalizeMove(moveX: number, moveZ: number): { x: number; z: number } {
  if (!Number.isFinite(moveX) || !Number.isFinite(moveZ)) return { x: 0, z: 0 };
  const len = Math.hypot(moveX, moveZ);
  if (len < MOVE_MODEL.stopDeadzone) return { x: 0, z: 0 };
  const k = len > 1 ? 1 / len : 1;
  return { x: moveX * k, z: moveZ * k };
}

/** Advances one hole by dt using the same velocity model as the single-player sim. */
export function stepMotion(
  state: MotionState,
  input: { moveX: number; moveZ: number },
  radius: number,
  boostActive: boolean,
  dt: number,
  cfg: PhysicsConfig = DEFAULT_PHYSICS,
  alive = true,
  modifiers?: MotionModifiers,
): MotionState {
  if (!alive || dt <= 0) return { x: state.x, z: state.z, vx: alive ? state.vx : 0, vz: alive ? state.vz : 0 };
  if (modifiers?.rooted) return { x: state.x, z: state.z, vx: 0, vz: 0 };
  const dir = normalizeMove(input.moveX, input.moveZ);
  const moving = Math.hypot(dir.x, dir.z) > 0.02;
  const speedFactor =
    modifiers?.speedFactor !== undefined && Number.isFinite(modifiers.speedFactor)
      ? Math.max(0, modifiers.speedFactor)
      : 1;
  const speed =
    (cfg.baseSpeed + cfg.radiusSpeed * clamp(radius, cfg.minRadius, cfg.maxRadius)) *
    (boostActive ? cfg.boostFactor : 1) *
    speedFactor;
  const tvx = moving ? dir.x * speed : 0;
  const tvz = moving ? dir.z * speed : 0;
  const [vx, vz] = approachVelocity(state.vx, state.vz, tvx, tvz, (moving ? cfg.accel : cfg.decel) * dt);
  return {
    x: clamp(state.x + vx * dt, cfg.minX, cfg.maxX),
    z: clamp(state.z + vz * dt, cfg.minZ, cfg.maxZ),
    vx,
    vz,
  };
}

/** Replays unacknowledged inputs on top of an authoritative motion state. */
export function replayMotion(
  auth: Pick<AuthoritativeMotion, 'x' | 'z' | 'vx' | 'vz' | 'r' | 'boostActive' | 'alive'> & MotionModifiers,
  inputs: readonly MoveInput[],
  cfg: PhysicsConfig = DEFAULT_PHYSICS,
): MotionState {
  let state: MotionState = { x: auth.x, z: auth.z, vx: auth.vx, vz: auth.vz };
  const modifiers: MotionModifiers = { rooted: auth.rooted === true, speedFactor: auth.speedFactor };
  for (const input of inputs) {
    state = stepMotion(state, input, auth.r, auth.boostActive, cfg.tickSeconds, cfg, auth.alive, modifiers);
  }
  return state;
}

/**
 * Keeps the authoritative motion state and the render-only predicted state
 * strictly separate:
 *  - `reconcile()` stores the server state, drops acknowledged inputs and
 *    replays only the still-unacknowledged inputs.
 *  - `getDisplayPosition()` returns predicted + decaying visual offset.
 * Nothing from this class may be written back into authoritative game state.
 */
export class LocalPredictor {
  readonly cfg: PhysicsConfig;
  private readonly smoothTau: number;
  private readonly snapDistance: number;
  private readonly snapRadiusFactor: number;
  private readonly maxPending: number;
  private readonly tickJumpSnap: number;

  private auth: AuthoritativeMotion | null = null;
  private predicted: MotionState = { x: 0, z: 0, vx: 0, vz: 0 };
  private pending: MoveInput[] = [];
  private offsetX = 0;
  private offsetZ = 0;
  private currentInput = { moveX: 0, moveZ: 0 };
  private lastSampleAt: number | null = null;
  private initialized = false;
  private lastMode: CorrectionMode | null = null;
  private lastError = 0;
  private corrections = 0;
  private snaps = 0;
  private frozen = false;
  private frozenAt: number | null = null;

  constructor(options: PredictorOptions = {}) {
    this.cfg = { ...DEFAULT_PHYSICS, ...(options.physics ?? {}) };
    this.smoothTau = options.smoothTau ?? 0.09;
    this.snapDistance = options.snapDistance ?? 1.6;
    this.snapRadiusFactor = options.snapRadiusFactor ?? 0.35;
    this.maxPending = options.maxPending ?? 40;
    this.tickJumpSnap = options.tickJumpSnap ?? 6;
  }

  get hasState(): boolean {
    return this.initialized;
  }

  get authoritative(): Readonly<AuthoritativeMotion> | null {
    return this.auth;
  }

  /**
   * Applies the authoritative playable bounds of the current round snapshot.
   * Only minX/maxX/minZ/maxZ are replaced; any custom physics configuration
   * (speed, accel, etc.) and other predictor instances stay untouched.
   * Malformed bounds are rejected and leave the previous bounds intact.
   */
  setBounds(bounds: Pick<PhysicsConfig, 'minX' | 'maxX' | 'minZ' | 'maxZ'> | null | undefined): boolean {
    if (!bounds) return false;
    const { minX, maxX, minZ, maxZ } = bounds;
    if (
      !Number.isFinite(minX) ||
      !Number.isFinite(maxX) ||
      !Number.isFinite(minZ) ||
      !Number.isFinite(maxZ) ||
      minX >= maxX ||
      minZ >= maxZ
    ) {
      return false;
    }
    this.cfg.minX = minX;
    this.cfg.maxX = maxX;
    this.cfg.minZ = minZ;
    this.cfg.maxZ = maxZ;
    return true;
  }

  /** Latest raw local direction, used to extrapolate between 20 Hz input samples. */
  setCurrentInput(moveX: number, moveZ: number): void {
    this.currentInput = { moveX, moveZ };
  }

  getCurrentInput(): { moveX: number; moveZ: number } {
    return this.currentInput;
  }

  /** Drops all unacknowledged inputs (called on reconnect / new round / leave). */
  clearPending(): void {
    this.pending = [];
    this.lastSampleAt = null;
  }

  /** Full reset, e.g. when leaving the match or switching rooms. */
  reset(): void {
    this.auth = null;
    this.predicted = { x: 0, z: 0, vx: 0, vz: 0 };
    this.pending = [];
    this.offsetX = 0;
    this.offsetZ = 0;
    this.currentInput = { moveX: 0, moveZ: 0 };
    this.lastSampleAt = null;
    this.initialized = false;
    this.lastMode = null;
    this.lastError = 0;
    this.corrections = 0;
    this.snaps = 0;
    this.frozen = false;
    this.frozenAt = null;
  }

  get isFrozen(): boolean {
    return this.frozen;
  }

  /**
   * Freezes/unfreezes local prediction (party minigame pause): no extrapolation, no offset decay
   * and no input advancement while frozen. Unfreezing shifts the sample timestamp so paused time
   * never counts as extrapolation or catch-up.
   */
  setFrozen(frozen: boolean, nowMs?: number): void {
    if (this.frozen === frozen) return;
    if (frozen) {
      this.frozen = true;
      this.frozenAt = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : null;
    } else {
      const at = this.frozenAt;
      this.frozen = false;
      this.frozenAt = null;
      if (at !== null && typeof nowMs === 'number' && Number.isFinite(nowMs) && this.lastSampleAt !== null) {
        this.lastSampleAt += nowMs - at;
      }
    }
  }

  /** Updates self penalty modifiers (P02/P04) without waiting for a new authoritative tick. */
  setModifiers(modifiers: MotionModifiers): void {
    if (!this.auth) return;
    const next: AuthoritativeMotion = {
      ...this.auth,
      rooted: modifiers.rooted === true,
      speedFactor:
        modifiers.speedFactor !== undefined && Number.isFinite(modifiers.speedFactor) ? modifiers.speedFactor : undefined,
    };
    this.auth = next;
    if (this.initialized) this.predicted = replayMotion(next, this.pending, this.cfg);
  }

  /**
   * Records one locally generated input sample (the same payload that is sent
   * to the server) and advances the predicted state by one tick.
   */
  pushSample(input: MoveInput, nowMs: number): void {
    if (this.frozen) return;
    const normalized: MoveInput = { seq: input.seq, ...normalizeMovePair(input.moveX, input.moveZ) };
    this.pending.push(normalized);
    while (this.pending.length > this.maxPending) this.pending.shift();
    if (this.initialized && this.auth) {
      this.predicted = stepMotion(
        this.predicted,
        normalized,
        this.auth.r,
        this.auth.boostActive,
        this.cfg.tickSeconds,
        this.cfg,
        this.auth.alive,
        { rooted: this.auth.rooted, speedFactor: this.auth.speedFactor },
      );
    }
    this.lastSampleAt = nowMs;
  }

  private snapThreshold(radius: number): number {
    return this.snapDistance + this.snapRadiusFactor * Math.max(0, radius);
  }

  /** Applies a confirmed authoritative motion state and reconciles prediction. */
  reconcile(auth: AuthoritativeMotion): CorrectionMode {
    const prevAuth = this.auth;
    const prevPredicted = this.predicted;
    let hardSnap = !this.initialized || !prevAuth || auth.snap === true;

    // Stale/duplicate frame from the same round must never rewind prediction. A forced snap
    // (e.g. same-tick recovery full after a paused minigame) at the same tick is still applied.
    if (
      prevAuth &&
      auth.roundId === prevAuth.roundId &&
      (auth.tick < prevAuth.tick || (auth.tick === prevAuth.tick && auth.snap !== true))
    ) {
      return this.lastMode ?? 'snap';
    }

    if (prevAuth) {
      if (auth.roundId !== prevAuth.roundId) hardSnap = true;
      else if (auth.alive !== prevAuth.alive) hardSnap = true;
      else if (auth.tick - prevAuth.tick > this.tickJumpSnap) hardSnap = true;
      else if (auth.ackSeq < prevAuth.ackSeq) hardSnap = true;
    }

    if (prevAuth && auth.roundId !== prevAuth.roundId) this.clearPending();

    // Only inputs the server has not applied yet take part in the replay.
    if (this.pending.length > 0) {
      this.pending = this.pending.filter((p) => p.seq > auth.ackSeq);
    }

    const next = replayMotion(auth, this.pending, this.cfg);
    const threshold = this.snapThreshold(auth.r);

    if (hardSnap) {
      this.offsetX = 0;
      this.offsetZ = 0;
      this.lastMode = 'snap';
      this.snaps += 1;
      this.lastError = 0;
    } else {
      const errX = prevPredicted.x - next.x;
      const errZ = prevPredicted.z - next.z;
      const err = Math.hypot(errX, errZ);
      this.lastError = err;
      if (err > threshold) {
        this.offsetX = 0;
        this.offsetZ = 0;
        this.lastMode = 'snap';
        this.snaps += 1;
      } else {
        // Fold the prediction error into the visual offset so the on-screen
        // position does not jump; frame() decays it exponentially.
        this.offsetX += errX;
        this.offsetZ += errZ;
        if (Math.hypot(this.offsetX, this.offsetZ) > threshold) {
          this.offsetX = 0;
          this.offsetZ = 0;
          this.lastMode = 'snap';
          this.snaps += 1;
        } else {
          this.lastMode = 'smooth';
          this.corrections += 1;
        }
      }
    }

    this.auth = { ...auth };
    this.predicted = next;
    this.initialized = true;
    return this.lastMode;
  }

  /** Decays the visual smoothing offset; call once per rendered frame. */
  frame(dtSeconds: number): void {
    if (this.frozen) return;
    if (this.offsetX === 0 && this.offsetZ === 0) return;
    const dt = clamp(Number.isFinite(dtSeconds) ? dtSeconds : 0, 0, 0.25);
    const k = Math.exp(-dt / Math.max(1e-3, this.smoothTau));
    this.offsetX *= k;
    this.offsetZ *= k;
    if (Math.hypot(this.offsetX, this.offsetZ) < 0.004) {
      this.offsetX = 0;
      this.offsetZ = 0;
    }
  }

  /**
   * Render-only position for the local hole: predicted state + bounded
   * extrapolation (at most one tick) + smoothing offset. Never use this for
   * scoring, collisions or authoritative state.
   */
  getDisplayPosition(nowMs: number): MotionState | null {
    if (!this.initialized || !this.auth) return null;
    let extra = 0;
    if (!this.frozen && this.lastSampleAt !== null) {
      const elapsed = (nowMs - this.lastSampleAt) / 1000;
      extra = clamp(elapsed, 0, this.cfg.tickSeconds);
    }
    const base =
      extra > 0.0005
        ? stepMotion(this.predicted, this.currentInput, this.auth.r, this.auth.boostActive, extra, this.cfg, this.auth.alive, {
            rooted: this.auth.rooted,
            speedFactor: this.auth.speedFactor,
          })
        : this.predicted;
    return {
      x: base.x + this.offsetX,
      z: base.z + this.offsetZ,
      vx: base.vx,
      vz: base.vz,
    };
  }

  getDiagnostics(): PredictorDiagnostics {
    return {
      initialized: this.initialized,
      predicted: { ...this.predicted },
      offsetX: this.offsetX,
      offsetZ: this.offsetZ,
      offsetMagnitude: Math.hypot(this.offsetX, this.offsetZ),
      pendingCount: this.pending.length,
      ackSeq: this.auth ? this.auth.ackSeq : null,
      tick: this.auth ? this.auth.tick : null,
      alive: this.auth ? this.auth.alive : true,
      lastMode: this.lastMode,
      lastError: this.lastError,
      corrections: this.corrections,
      snaps: this.snaps,
    };
  }
}

function normalizeMovePair(moveX: number, moveZ: number): { moveX: number; moveZ: number } {
  const n = normalizeMove(moveX, moveZ);
  return { moveX: n.x, moveZ: n.z };
}
