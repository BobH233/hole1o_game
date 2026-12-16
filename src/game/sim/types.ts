// Pure data contracts shared by the local simulation, renderer and (future) network layer.
// No DOM, Three.js or timer dependencies are allowed in this folder.

export type GameMode = 'race' | 'landmark';
export type SimPhase = 'ready' | 'playing' | 'ended';
export type PickupType = 'magnet' | 'boost' | 'double';

/** Behaviour state of a street pedestrian: stroll, startled pause, sprint away, or calm return. */
export type PedMode = 'walk' | 'react' | 'flee' | 'calm';

export type EntityKind =
  | 'ped'
  | 'prop'
  | 'tree'
  | 'car'
  | 'house'
  | 'building'
  | 'tall'
  | 'landmark'
  | 'gold'
  | 'cargo'
  | 'drop';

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
  /** Footprint radius for pedestrian avoidance and layout spacing (holes pass freely through scene props). */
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
  /** Pedestrian-only runtime state (free 2D movement so fleeing never snaps back to the route). */
  vx?: number;
  vz?: number;
  pedMode?: PedMode;
  reactUntil?: number;
  /** Last known threat position, used for body / head turning. */
  alertX?: number;
  alertZ?: number;
  threatHoleId?: string | null;
  fleeDirX?: number;
  fleeDirZ?: number;
  /** Persistent side used when steering around an obstacle, preventing left/right dithering. */
  avoidSide?: 1 | -1;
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
  /** Pickup pad the AI is currently walking to (shared pickup rules with the player). */
  pickupId: string | null;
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
  /** Gameplay random stream (AI think timers, respawns, ped respawn delays…). */
  rngState: number;
  lastTickSecond: number;
  /** Seed + generator version of the city layout used for this round. */
  mapSeed: number;
  mapVersion: number;
  /** Late-game public objective (race only): telegraphed, then landed. */
  lateWarned: boolean;
  lateSpawned: boolean;
  lateWarnAt: number;
  lateSpawnAt: number;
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
  | { type: 'lateWarn'; spawnAt: number; drops: Array<{ entityId: string; kind: 'cargo' | 'drop'; zone: number; x: number; z: number; size: number }> }
  | { type: 'lateDrop'; drops: Array<{ entityId: string; kind: 'cargo' | 'drop'; zone: number; x: number; z: number; size: number }> }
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
  mapSeed: number;
  mapVersion: number;
  lateWarned: boolean;
  lateSpawned: boolean;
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
    vx?: number;
    vz?: number;
    pedMode?: PedMode;
    reactUntil?: number;
    alertX?: number;
    alertZ?: number;
  }>;
  pickups: Array<{ id: string; active: boolean; respawnAt: number }>;
  result: RoundResult | null;
}

/** One telegraphed late-game drop (entity id + landing spot + landing time). */
export interface LateDropDef {
  entityId: string;
  kind: 'cargo' | 'drop';
  zone: number;
  x: number;
  z: number;
  rotY: number;
  size: number;
}

/** Complete, self-contained city layout for one round. Pure data. */
export interface MapLayout {
  version: number;
  mapSeed: number;
  entities: EntityDef[];
  entityMap: Record<string, EntityDef>;
  entityIds: string[];
  pickups: PickupDef[];
  routes: Record<string, RouteDef>;
  holes: HoleDef[];
  playerSpawns: Vec2[];
  aiSpawns: Vec2[];
  parkedIds: string[];
  landmarkIds: string[];
  goldIds: string[];
  /** Theme for each block id (A1…D4); drives ground texture and block decor. */
  blockThemes: Record<string, 'grass' | 'park' | 'plaza' | 'sweet' | 'stone'>;
  late: {
    warnAt: number;
    spawnAt: number;
    drops: LateDropDef[];
    zones: Array<{ zone: number; x: number; z: number }>;
  };
  fallback: boolean;
  attempts: number;
}
