// Pure data contracts shared by the local simulation, renderer and (future) network layer.
// No DOM, Three.js or timer dependencies are allowed in this folder.

export type GameMode = 'race' | 'landmark';
export type SimPhase = 'ready' | 'playing' | 'ended';
export type PickupType = 'magnet' | 'boost' | 'double';

export type EntityKind =
  | 'ped'
  | 'prop'
  | 'tree'
  | 'car'
  | 'house'
  | 'building'
  | 'tall'
  | 'landmark'
  | 'gold';

export interface Vec2 {
  x: number;
  z: number;
}

/** Route for a moving pedestrian (closed loop) or a car (wrap-around line). */
export interface RouteDef {
  id: string;
  points: Array<[number, number]>;
  closed: boolean;
  wrap: boolean;
}

/** Stable, deterministic pickup pad. Runtime state only stores active / respawn time. */
export interface PickupDef {
  id: string;
  type: PickupType;
  x: number;
  z: number;
  baseY: number;
}

/** Visual + gameplay blueprint for an eatable object. `id` never changes between rounds. */
export interface EntityDef {
  id: string;
  kind: EntityKind;
  variant: string;
  x: number;
  z: number;
  rotY: number;
  /** Eat threshold rank. An object can be swallowed when size <= hole radius * EAT_RATIO. */
  size: number;
  score: number;
  /** Collision radius used while the object is still too large for a hole. */
  solidR: number;
  baseY: number;
  color: string;
  color2?: string;
  label?: string;
  /** Building proportions, only meaningful for house/building/tall/landmark views. */
  w?: number;
  d?: number;
  h?: number;
  /** Dynamic objects (pedestrians, cars) reuse the same ID after respawning. */
  routeId?: string;
  startDist?: number;
  speed?: number;
  landmarkIndex?: 0 | 1 | 2;
  accent?: string;
}

export interface EntityState {
  id: string;
  active: boolean;
  x: number;
  z: number;
  rotY: number;
  respawnAt: number;
  /** True while a magnetic vortex is dragging this object. */
  grabbed: boolean;
  /** Next gameplay time at which a "too big" bump may be reported. */
  bumpAt: number;
  /** Distance along route for pedestrians / cars. */
  dist?: number;
  dir?: 1 | -1;
}

export interface HoleDef {
  id: string;
  name: string;
  isHuman: boolean;
  colorA: string;
  colorB: string;
  colorC: string;
  spawnX: number;
  spawnZ: number;
  /** Used only by simulated opponents. */
  aggression?: number;
  caution?: number;
  speed?: number;
}

export interface AIState {
  targetId: string | null;
  wanderX: number;
  wanderZ: number;
  thinkAt: number;
  chaseId: string | null;
  threatId: string | null;
  panicUntil: number;
  aggression: number;
  caution: number;
  lastX: number;
  lastZ: number;
  stuckTime: number;
  pushing: boolean;
  lastPreyId: string | null;
  lastPreyAt: number;
}

export interface HoleState {
  id: string;
  name: string;
  isHuman: boolean;
  colorA: string;
  colorB: string;
  colorC: string;
  x: number;
  z: number;
  vx: number;
  vz: number;
  r: number;
  score: number;
  alive: boolean;
  respawnAt: number;
  shieldUntil: number;
  combo: number;
  comboUntil: number;
  magnetUntil: number;
  boostUntil: number;
  doubleUntil: number;
  level: number;
  eaten: number;
  ai?: AIState;
}

export interface PickupState {
  id: string;
  active: boolean;
  respawnAt: number;
}

export interface RankingEntry {
  holeId: string;
  name: string;
  score: number;
  r: number;
  isHuman: boolean;
  colorA: string;
  colorB: string;
}

export interface RoundResult {
  mode: GameMode;
  outcome: 'win' | 'lose';
  reason: 'timeout' | 'landmarks';
  playerRank: number;
  ranking: RankingEntry[];
  playerScore: number;
  landmarksEaten: number;
  elapsed: number;
  duration: number;
}

export interface SimState {
  roundId: string;
  mode: GameMode;
  phase: SimPhase;
  now: number;
  timeLeft: number;
  duration: number;
  goldRushStart: number;
  goldRushDuration: number;
  goldRushActive: boolean;
  goldRushEndsAt: number;
  goldRushTriggered: boolean;
  holes: HoleState[];
  entities: Record<string, EntityState>;
  pickups: Record<string, PickupState>;
  landmarksEaten: number;
  result: RoundResult | null;
  rngState: number;
  lastTickSecond: number;
}

/** Local input sample. A network client would send exactly this payload with its playerId. */
export interface PlayerCommand {
  seq: number;
  moveX: number;
  moveZ: number;
}

export type SimEvent =
  | {
      type: 'eat';
      holeId: string;
      entityId: string;
      kind: EntityKind;
      variant: string;
      x: number;
      z: number;
      basePoints: number;
      points: number;
      multiplier: number;
      combo: number;
      toX: number;
      toZ: number;
      size: number;
      color: string;
      color2?: string;
      label?: string;
      landmarkIndex?: 0 | 1 | 2;
    }
  | {
      type: 'holeEat';
      eaterId: string;
      victimId: string;
      toX: number;
      toZ: number;
      x: number;
      z: number;
      points: number;
      multiplier: number;
      combo: number;
      color: string;
      color2: string;
      victimWasHuman: boolean;
    }
  | {
      type: 'pickup';
      holeId: string;
      pickupId: string;
      pickupType: PickupType;
      x: number;
      z: number;
      duration: number;
    }
  | { type: 'powerupEnd'; holeId: string; pickupType: PickupType }
  | { type: 'levelUp'; holeId: string; level: number; levelName: string }
  | { type: 'tooBig'; entityId: string; x: number; z: number }
  | {
      type: 'playerDeath';
      holeId: string;
      killerId: string;
      killerName: string;
      penalty: number;
      respawnAt: number;
    }
  | { type: 'playerRespawn'; x: number; z: number; r: number; shieldUntil: number }
  | { type: 'holeRespawn'; holeId: string; x: number; z: number; r: number; shieldUntil: number }
  | { type: 'goldRushStart'; endsAt: number }
  | { type: 'goldRushEnd' }
  | { type: 'countdownTick'; secondsLeft: number }
  | { type: 'roundEnd'; result: RoundResult };

/** JSON-safe state for a future authoritative server / interpolation layer. */
export interface SimSnapshot {
  roundId: string;
  mode: GameMode;
  phase: SimPhase;
  now: number;
  timeLeft: number;
  goldRushActive: boolean;
  goldRushEndsAt: number;
  landmarksEaten: number;
  rngState: number;
  holes: Array<{
    id: string;
    x: number;
    z: number;
    vx: number;
    vz: number;
    r: number;
    score: number;
    alive: boolean;
    respawnAt: number;
    shieldUntil: number;
    combo: number;
    comboUntil: number;
    magnetUntil: number;
    boostUntil: number;
    doubleUntil: number;
    level: number;
  }>;
  entities: Array<{
    id: string;
    active: boolean;
    x: number;
    z: number;
    rotY: number;
    respawnAt: number;
    grabbed: boolean;
    dist?: number;
  }>;
  pickups: Array<{ id: string; active: boolean; respawnAt: number }>;
  result: RoundResult | null;
}
