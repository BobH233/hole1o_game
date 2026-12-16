import {
  AI_DEATH_SCORE_PENALTY,
  AI_RESPAWN_DELAY,
  AI_RESPAWN_FACTOR,
  AI_SHIELD_TIME,
  BOOST_FACTOR,
  COMBO_WINDOW,
  EAT_RATIO,
  GOLD_RUSH_DURATION,
  GOLD_RUSH_START,
  HOLE_EAT_BASE_POINTS,
  HOLE_EAT_POINTS_CAP,
  HOLE_EAT_RATIO,
  HOLE_EAT_SCORE_PCT,
  HOLE_GROWTH_FACTOR,
  LEVELS,
  MAGNET_RANGE_BASE,
  MAGNET_RANGE_PER_RADIUS,
  MAX_RADIUS,
  MIN_RADIUS,
  PICKUP_COLLECT_RADIUS,
  PICKUP_DURATION,
  PICKUP_RESPAWN_DELAY,
  PLAYER_ACCEL,
  PLAYER_BASE_SPEED,
  PLAYER_DEATH_SCORE_PENALTY,
  PLAYER_DECEL,
  PLAYER_RADIUS_SPEED,
  PLAYER_RESPAWN_DELAY,
  PLAYER_RESPAWN_FACTOR,
  PLAYER_SHIELD_TIME,
  ROUND_DURATION,
  START_RADIUS,
  growthArea,
  levelForRadius,
  scoreMultiplier,
} from './constants';
import {
  HOLE_DEFS,
  LANDMARK_IDS,
  PLAY_BOUNDS,
  ROUTES,
  projectRoute,
  routeEntityPose,
  sampleRoute,
  surfaceY,
} from './layout';
import { generateMap } from './mapgen';
import { RebuildingSystem, isRebuildDef, withRebuildDefs, type RebuildStats } from './rebuilding';
import { RenewalSystem } from './renewal';
import type {
  AIState,
  EntityDef,
  EntityState,
  GameMode,
  HoleDef,
  HoleState,
  MapLayout,
  PedMode,
  PickupDef,
  PickupType,
  PlayerCommand,
  RoundResult,
  SimEvent,
  SimPhase,
  SimSnapshot,
  SimState,
} from './types';

const PICKUP_TYPES: PickupType[] = ['magnet', 'boost', 'double'];
const PICKUP_UNTIL = {
  magnet: 'magnetUntil',
  boost: 'boostUntil',
  double: 'doubleUntil',
} as const;

/** After eating a hole, an AI ignores that same prey for a while so respawns are not spawn-camped. */
const AI_PREY_COOLDOWN = 26;
const VEHICLE_OR_PED_KINDS = new Set(['ped', 'car']);

export interface RoundOptions {
  /** Fixed city seed (same seed + MAPGEN_VERSION → identical layout). Omit for a fresh random city. */
  mapSeed?: number;
  /** Fixed gameplay/AI random stream seed. Omit to derive from the round counter. */
  rngSeed?: number;
}

// ---------------------------------------------------------------------------
// Pedestrian traits & local obstacle field
// ---------------------------------------------------------------------------

interface PedTraits {
  walkSpeed: number;
  fleeSpeed: number;
  reaction: number;
  vision: number;
  avoidSide: 1 | -1;
}

interface PedObstacle {
  id: string;
  shape: 'aabb' | 'circle';
  hx: number;
  hz: number;
  r: number;
}

const PED_RADIUS = 0.23;
const PED_LOOKAHEAD = 1.15;
const PED_AVOID_STEP = 0.82;
const PED_AVOID_MARGIN = 0.08;
const PED_TRIGGER_BASE = 2.75;
const PED_TRIGGER_PER_RADIUS = 1.1;
const PED_TRIGGER_MAX_RADIUS = 4.2;
const PED_KEEP_FACTOR = 1.34;
const PED_AVOID_BASE_ANGLES = [0.42, 0.78, 1.1, 1.4, 1.75, 2.1, 2.5, 3.05] as const;
/** Conservative axis prefilter margin (coordinates stay far below 1e3). */
const DIST_PREFILTER_MARGIN = 1e-9;
const PED_GRID_CELL = 4;

function pedTriggerRadius(holeRadius: number, traits: PedTraits): number {
  return (PED_TRIGGER_BASE + Math.min(holeRadius, PED_TRIGGER_MAX_RADIUS) * PED_TRIGGER_PER_RADIUS) * traits.vision;
}

function wrapAngle(a: number): number {
  return Math.atan2(Math.sin(a), Math.cos(a));
}

function turnToward(current: number, target: number, maxDelta: number): number {
  const delta = wrapAngle(target - current);
  return current + clamp(delta, -maxDelta, maxDelta);
}

function approachEntity(st: EntityState, tvx: number, tvz: number, maxDelta: number): void {
  const vx = st.vx ?? 0;
  const vz = st.vz ?? 0;
  const dvx = tvx - vx;
  const dvz = tvz - vz;
  const dl = Math.hypot(dvx, dvz);
  if (dl <= maxDelta || dl < 1e-6) {
    st.vx = tvx;
    st.vz = tvz;
    return;
  }
  const k = maxDelta / dl;
  st.vx = vx + dvx * k;
  st.vz = vz + dvz * k;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function round10(v: number): number {
  return Math.round(v / 10) * 10;
}

function dist2D(ax: number, az: number, bx: number, bz: number): number {
  return Math.hypot(ax - bx, az - bz);
}

function approach(h: HoleState, tvx: number, tvz: number, maxDelta: number): void {
  const dvx = tvx - h.vx;
  const dvz = tvz - h.vz;
  const dl = Math.hypot(dvx, dvz);
  if (dl <= maxDelta || dl < 1e-6) {
    h.vx = tvx;
    h.vz = tvz;
    return;
  }
  const k = maxDelta / dl;
  h.vx += dvx * k;
  h.vz += dvz * k;
}

function makeAI(def: HoleDef): AIState {
  return {
    targetId: null,
    wanderX: def.spawnX,
    wanderZ: def.spawnZ,
    thinkAt: 0.1,
    chaseId: null,
    threatId: null,
    panicUntil: 0,
    aggression: def.aggression ?? 0.75,
    caution: def.caution ?? 1,
    lastX: def.spawnX,
    lastZ: def.spawnZ,
    stuckTime: 0,
    pushing: false,
    lastPreyId: null,
    lastPreyAt: -100,
    pickupId: null,
  };
}

/**
 * Deterministic local rule engine. It only consumes plain commands + dt and
 * produces data events. A future server can host this same class unchanged;
 * the client would then replace local stepping with snapshots.
 */
export class Simulation {
  state: SimState;
  /** City layout owned by the current round (same object is handed to the renderer). */
  layout!: MapLayout;
  private roundCounter = 0;
  private lastMapSeed = 0;
  private routeDefs: EntityDef[] = [];
  private vehicleRouteDefs: EntityDef[] = [];
  private pedRouteDefs: EntityDef[] = [];
  private holeDefMap = new Map<string, HoleDef>();
  private pedTraits = new Map<string, PedTraits>();
  private pedObstacles: PedObstacle[] = [];
  private pedObstacleIds = new Set<string>();
  private pedGrid: Array<number[] | undefined> = [];
  private pedGridNx = 0;
  private pedGridNz = 0;
  private pedGridDirty = true;
  /** Single-player-only renewal of swallowed low-value street props. */
  private renewal!: RenewalSystem;
  /** Mid/late-game rebuild of swallowed ordinary building lots (inactive static defs → active). */
  private rebuilding!: RebuildingSystem;

  constructor(mode: GameMode = 'race', phase: SimPhase = 'playing', opts?: RoundOptions) {
    this.state = this.makeRound(mode, phase, opts);
  }

  /**
   * Start a new round. Without `opts.mapSeed` every reset/restart produces a fresh
   * random city; with it the same mapSeed reproduces the exact same layout.
   */
  reset(mode: GameMode, phase: SimPhase = 'playing', opts?: RoundOptions): void {
    this.state = this.makeRound(mode, phase, opts);
  }

  private nextMapSeed(): number {
    let seed = 0;
    for (let i = 0; i < 8; i++) {
      seed = (Math.floor(Math.random() * 0xffffffff) ^ (Date.now() & 0xffffffff)) >>> 0;
      if (seed !== 0 && seed !== this.lastMapSeed) break;
    }
    if (seed === 0 || seed === this.lastMapSeed) seed = (this.lastMapSeed + 0x9e3779b9) >>> 0 || 1;
    return seed;
  }

  /** Rebuild the per-round pedestrian traits & obstacle field from the round layout. */
  private prepareLayout(): void {
    const L = this.layout;
    this.routeDefs = L.entities.filter((d) => Boolean(d.routeId));
    this.vehicleRouteDefs = this.routeDefs.filter((d) => d.kind !== 'ped');
    this.pedRouteDefs = this.routeDefs.filter((d) => d.kind === 'ped');
    this.holeDefMap = new Map(L.holes.map((d) => [d.id, d]));
    this.pedTraits = new Map();
    this.pedObstacles = [];
    this.pedObstacleIds.clear();
    this.pedGridDirty = true;
    for (const def of this.pedRouteDefs) {
      if (def.kind !== 'ped') continue;
      const n = parseInt(def.id.replace(/\D+/g, ''), 10) || 1;
      this.pedTraits.set(def.id, {
        walkSpeed: def.speed ?? 1.3,
        // Sprinting is deliberately much slower than every hole (player starts at 8.8+).
        fleeSpeed: 2.9 + ((n * 3) % 5) * 0.12,
        // Startled pause varies per pedestrian so a crowd never snaps at the same tick.
        reaction: 0.17 + ((n * 7) % 5) * 0.055,
        vision: 0.94 + ((n * 11) % 5) * 0.03,
        avoidSide: n % 2 === 0 ? 1 : -1,
      });
    }
    for (const def of L.entities) {
      if (def.routeId) continue;
      if (def.kind === 'house' || def.kind === 'building' || def.kind === 'tall' || def.kind === 'cargo') {
        this.pedObstacles.push({ id: def.id, shape: 'aabb', hx: (def.w ?? 4) / 2, hz: (def.d ?? 4) / 2, r: 0 });
      } else if (def.kind === 'landmark') {
        const r = def.variant === 'landmark_ferris' ? 3.5 : def.variant === 'landmark_cupcake' ? 3.2 : 2.95;
        this.pedObstacles.push({ id: def.id, shape: 'circle', hx: 0, hz: 0, r });
      } else if (def.kind === 'tree') {
        this.pedObstacles.push({ id: def.id, shape: 'circle', hx: 0, hz: 0, r: 0.24 });
      } else if (def.kind === 'car') {
        // Static parked cars and the boardwalk ice-cream truck; moving cars are handled by traffic lanes.
        this.pedObstacles.push({ id: def.id, shape: 'circle', hx: 0, hz: 0, r: def.solidR });
      } else if (def.kind === 'drop') {
        this.pedObstacles.push({ id: def.id, shape: 'circle', hx: 0, hz: 0, r: 0.42 });
      }
    }
    for (const ob of this.pedObstacles) this.pedObstacleIds.add(ob.id);
  }

  private makeRound(mode: GameMode, phase: SimPhase, opts?: RoundOptions): SimState {
    this.roundCounter += 1;
    const mapSeed = opts?.mapSeed !== undefined ? opts.mapSeed >>> 0 : this.nextMapSeed();
    this.lastMapSeed = mapSeed;
    this.layout = withRebuildDefs(generateMap(mapSeed), mapSeed);
    this.prepareLayout();
    const L = this.layout;
    const seed = opts?.rngSeed !== undefined
      ? (opts.rngSeed >>> 0)
      : ((0x9e3779b9 ^ Math.imul(this.roundCounter, 0x85ebca6b) ^ (mode === 'race' ? 0x1234 : 0xabcd)) >>> 0);
    const entities: Record<string, EntityState> = {};
    for (const def of L.entities) {
      const pose = routeEntityPose(def);
      const st: EntityState = {
        id: def.id,
        active: def.kind !== 'gold' && def.kind !== 'cargo' && def.kind !== 'drop' && !isRebuildDef(def),
        x: pose.x,
        z: pose.z,
        rotY: pose.rotY,
        respawnAt: 0,
        grabbed: false,
        bumpAt: 0,
        dist: def.routeId ? def.startDist ?? 0 : undefined,
        dir: 1,
      };
      entities[def.id] = st;
      if (def.kind === 'ped') this.initPedState(def, st, false);
    }
    const holes: HoleState[] = L.holes.map((d) => ({
      id: d.id,
      name: d.name,
      isHuman: d.isHuman,
      colorA: d.colorA,
      colorB: d.colorB,
      colorC: d.colorC,
      x: d.spawnX,
      z: d.spawnZ,
      vx: 0,
      vz: 0,
      r: START_RADIUS,
      score: 0,
      alive: true,
      respawnAt: 0,
      shieldUntil: phase === 'playing' ? 1.1 : 0,
      combo: 0,
      comboUntil: 0,
      magnetUntil: 0,
      boostUntil: 0,
      doubleUntil: 0,
      level: 0,
      eaten: 0,
      ai: d.isHuman ? undefined : makeAI(d),
    }));
    const pickups: SimState['pickups'] = {};
    for (const p of L.pickups) pickups[p.id] = { id: p.id, active: true, respawnAt: 0 };
    this.renewal = new RenewalSystem(
      L,
      (mapSeed ^ (mode === 'race' ? 0x51ed270b : 0x2f9c4d13)) >>> 0,
    );
    this.rebuilding = new RebuildingSystem(L, mapSeed);
    return {
      roundId: `local-${this.roundCounter}`,
      mode,
      phase,
      now: 0,
      timeLeft: ROUND_DURATION[mode],
      duration: ROUND_DURATION[mode],
      goldRushStart: GOLD_RUSH_START,
      goldRushDuration: GOLD_RUSH_DURATION,
      goldRushActive: false,
      goldRushEndsAt: 0,
      goldRushTriggered: false,
      holes,
      entities,
      pickups,
      landmarksEaten: 0,
      result: null,
      rngState: seed || 0x1a2b3c4d,
      lastTickSecond: 99,
      mapSeed: L.mapSeed,
      mapVersion: L.version,
      lateWarned: false,
      lateSpawned: false,
      lateWarnAt: L.late.warnAt,
      lateSpawnAt: L.late.spawnAt,
    };
  }

  /** (Re)initialise a pedestrian's continuous state from its route definition. */
  private initPedState(def: EntityDef, st: EntityState, resetToRouteStart: boolean): void {
    const traits = this.pedTraits.get(def.id);
    if (!traits || !def.routeId) return;
    st.dir = 1;
    if (resetToRouteStart) st.dist = def.startDist ?? 0;
    const pose = sampleRoute(def.routeId, st.dist ?? def.startDist ?? 0);
    if (resetToRouteStart) {
      st.x = pose.x;
      st.z = pose.z;
    }
    st.pedMode = 'walk';
    st.reactUntil = 0;
    st.alertX = undefined;
    st.alertZ = undefined;
    st.threatHoleId = null;
    st.avoidSide = traits.avoidSide;
    st.vx = pose.dx * traits.walkSpeed;
    st.vz = pose.dz * traits.walkSpeed;
    st.fleeDirX = pose.dx;
    st.fleeDirZ = pose.dz;
    st.rotY = Math.atan2(st.vx, st.vz);
    st.grabbed = false;
  }

  private rand(): number {
    // Mulberry32, state kept in SimState so snapshots are self-contained.
    let t = (this.state.rngState = (this.state.rngState + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  private randomPick<T>(arr: readonly T[]): T {
    return arr[Math.floor(this.rand() * arr.length) % arr.length];
  }

  private hole(id: string): HoleState | undefined {
    return this.state.holes.find((h) => h.id === id);
  }

  /** Advance one fixed step. Commands are keyed by stable hole ID. */
  step(dt: number, commands: Record<string, PlayerCommand> = {}): SimEvent[] {
    const s = this.state;
    if (s.phase === 'ended') return [];
    if (s.phase === 'ready') {
      s.now += dt;
      this.advanceRoutes(dt);
      this.updatePedestrians(dt, s.now, true);
      return [];
    }

    const events: SimEvent[] = [];
    const now = s.now + dt;
    s.now = now;
    s.timeLeft = Math.max(0, s.duration - now);
    const player = this.hole('player');
    if (!player) return events;

    // --- timed cleanup / respawns -----------------------------------------
    for (const p of PICKUP_TYPES) {
      const key = PICKUP_UNTIL[p];
      if (player[key] > 0 && player[key] <= now) {
        player[key] = 0;
        events.push({ type: 'powerupEnd', holeId: player.id, pickupType: p });
      }
    }
    if (player.combo > 0 && player.comboUntil <= now) {
      player.combo = 0;
      player.comboUntil = 0;
    }
    for (const h of s.holes) {
      if (!h.alive && h.respawnAt > 0 && h.respawnAt <= now) this.respawnHole(h, now, events);
    }
    for (const def of this.routeDefs) {
      const st = s.entities[def.id];
      if (!st.active && st.respawnAt > 0 && st.respawnAt <= now) this.reactivateRouteEntity(def, st);
    }
    for (const p of this.layout.pickups) {
      const ps = s.pickups[p.id];
      if (!ps.active && ps.respawnAt > 0 && ps.respawnAt <= now) {
        ps.active = true;
        ps.respawnAt = 0;
      }
    }

    // --- timed gold rush ---------------------------------------------------
    if (!s.goldRushTriggered && now >= s.goldRushStart) {
      s.goldRushTriggered = true;
      s.goldRushActive = true;
      s.goldRushEndsAt = now + s.goldRushDuration;
      for (const id of this.layout.goldIds) {
        const st = s.entities[id];
        const def = this.layout.entityMap[id];
        st.active = true;
        st.x = def.x;
        st.z = def.z;
        st.rotY = def.rotY;
        st.grabbed = false;
        st.bumpAt = 0;
        st.respawnAt = 0;
      }
      events.push({ type: 'goldRushStart', endsAt: s.goldRushEndsAt });
    }
    if (s.goldRushActive && now >= s.goldRushEndsAt) {
      s.goldRushActive = false;
      for (const id of this.layout.goldIds) {
        const st = s.entities[id];
        if (st.respawnAt === 0) {
          st.active = false;
          st.grabbed = false;
        }
      }
      events.push({ type: 'goldRushEnd' });
    }

    // --- late-game public objective (race, final 30 seconds) -----------------
    if (s.mode === 'race' && !s.lateWarned && now >= this.layout.late.warnAt) {
      s.lateWarned = true;
      events.push({
        type: 'lateWarn',
        spawnAt: this.layout.late.spawnAt,
        drops: this.layout.late.drops.map((d) => ({ entityId: d.entityId, kind: d.kind, zone: d.zone, x: d.x, z: d.z, size: d.size })),
      });
    }
    if (s.mode === 'race' && !s.lateSpawned && now >= this.layout.late.spawnAt) {
      s.lateSpawned = true;
      for (const d of this.layout.late.drops) {
        const st = s.entities[d.entityId];
        const def = this.layout.entityMap[d.entityId];
        if (!st || !def) continue;
        st.active = true;
        st.x = def.x;
        st.z = def.z;
        st.rotY = def.rotY;
        st.grabbed = false;
        st.bumpAt = 0;
        st.respawnAt = 0;
      }
      events.push({
        type: 'lateDrop',
        drops: this.layout.late.drops.map((d) => ({ entityId: d.entityId, kind: d.kind, zone: d.zone, x: d.x, z: d.z, size: d.size })),
      });
    }

    // --- movement ----------------------------------------------------------
    this.advanceRoutes(dt);
    this.moveHuman(dt, commands.player, now);
    for (const h of s.holes) {
      if (h.ai) this.updateAI(h, dt, now);
    }
    // Holes only move freely through the city; scene props never block or push them.
    for (const h of s.holes) {
      if (!h.alive) continue;
      h.x += h.vx * dt;
      h.z += h.vz * dt;
      h.x = clamp(h.x, PLAY_BOUNDS.minX, PLAY_BOUNDS.maxX);
      h.z = clamp(h.z, PLAY_BOUNDS.minZ, PLAY_BOUNDS.maxZ);
    }
    this.resolveHoleSeparation(now);
    for (const h of s.holes) {
      if (!h.alive) continue;
      h.x = clamp(h.x, PLAY_BOUNDS.minX, PLAY_BOUNDS.maxX);
      h.z = clamp(h.z, PLAY_BOUNDS.minZ, PLAY_BOUNDS.maxZ);
    }
    this.checkAIStuck(now);
    // Pedestrians react after the holes have moved this tick, then the magnet may pull them.
    this.updatePedestrians(dt, now, false);
    this.applyMagnet(dt, now);

    // --- eating ------------------------------------------------------------
    const endedByLandmark = this.resolveEntityEating(now, events);
    if (endedByLandmark) {
      this.finalize('landmarks', now, events);
      return events;
    }
    this.resolveHoleEating(now, events);
    this.collectPickups(now, events);
    // --- single-player resource renewal (throttled, deterministic) ---------
    this.renewal.step(now, s);
    // --- single-player block-lot rebuilding (independent seeded RNG) --------
    const rebuilt = this.rebuilding.step({
      now,
      duration: s.duration,
      holes: s.holes,
      entities: s.entities,
      pickups: s.pickups,
    });
    for (const a of rebuilt) {
      const st = s.entities[a.id];
      if (!st) continue;
      st.active = true;
      st.x = a.x;
      st.z = a.z;
      st.rotY = a.rotY;
      st.respawnAt = 0;
      st.grabbed = false;
      st.bumpAt = 0;
    }

    // --- clock & finish ----------------------------------------------------
    const sec = Math.ceil(s.timeLeft);
    if (sec >= 1 && sec <= 5 && sec < s.lastTickSecond) {
      s.lastTickSecond = sec;
      events.push({ type: 'countdownTick', secondsLeft: sec });
    }
    if (s.timeLeft <= 1e-6) this.finalize('timeout', now, events);
    return events;
  }

  // -------------------------------------------------------------------------
  // Movement helpers
  // -------------------------------------------------------------------------

  private advanceRoutes(dt: number): void {
    const s = this.state;
    for (const def of this.vehicleRouteDefs) {
      const st = s.entities[def.id];
      if (!st.active || st.grabbed) continue;
      st.dist = (st.dist ?? def.startDist ?? 0) + (def.speed ?? 1) * dt;
      const pose = sampleRoute(def.routeId!, st.dist);
      st.x = pose.x;
      st.z = pose.z;
      st.rotY = Math.atan2(pose.dx, pose.dz);
    }
  }

  private reactivateRouteEntity(def: EntityDef, st: EntityState): void {
    st.active = true;
    st.respawnAt = 0;
    st.grabbed = false;
    st.bumpAt = 0;
    st.dist = def.startDist ?? 0;
    const pose = sampleRoute(def.routeId!, st.dist);
    st.x = pose.x;
    st.z = pose.z;
    st.rotY = Math.atan2(pose.dx, pose.dz);
    if (def.kind === 'ped') this.initPedState(def, st, true);
  }

  // -------------------------------------------------------------------------
  // Street pedestrians: stroll → startle → sprint → calm return
  // -------------------------------------------------------------------------

  private rebuildPedGrid(): void {
    const s = this.state;
    const b = PLAY_BOUNDS;
    const cell = PED_GRID_CELL;
    const nx = Math.max(1, Math.ceil((b.maxX - b.minX) / cell));
    const nz = Math.max(1, Math.ceil((b.maxZ - b.minZ) / cell));
    const grid: Array<number[] | undefined> = new Array(nx * nz);
    const clear = PED_RADIUS + PED_AVOID_MARGIN;
    for (let i = 0; i < this.pedObstacles.length; i++) {
      const ob = this.pedObstacles[i];
      const os = s.entities[ob.id];
      if (!os) continue;
      const ox = os.x;
      const oz = os.z;
      let x0: number;
      let x1: number;
      let z0: number;
      let z1: number;
      if (ob.shape === 'aabb') {
        const ex = ob.hx + clear;
        const ez = ob.hz + clear;
        x0 = ox - ex;
        x1 = ox + ex;
        z0 = oz - ez;
        z1 = oz + ez;
      } else {
        const rr = ob.r + clear;
        x0 = ox - rr;
        x1 = ox + rr;
        z0 = oz - rr;
        z1 = oz + rr;
      }
      let ix0 = Math.floor((x0 - b.minX) / cell);
      let ix1 = Math.floor((x1 - b.minX) / cell);
      let iz0 = Math.floor((z0 - b.minZ) / cell);
      let iz1 = Math.floor((z1 - b.minZ) / cell);
      if (ix0 < 0) ix0 = 0;
      if (iz0 < 0) iz0 = 0;
      if (ix1 >= nx) ix1 = nx - 1;
      if (iz1 >= nz) iz1 = nz - 1;
      if (ix0 > ix1 || iz0 > iz1) continue;
      for (let iz = iz0; iz <= iz1; iz++) {
        for (let ix = ix0; ix <= ix1; ix++) {
          const k = iz * nx + ix;
          const bucket = grid[k];
          if (bucket) bucket.push(i);
          else grid[k] = [i];
        }
      }
    }
    this.pedGrid = grid;
    this.pedGridNx = nx;
    this.pedGridNz = nz;
    this.pedGridDirty = false;
  }

  private pedGridAt(x: number, z: number): number[] | undefined {
    if (this.pedGridDirty) this.rebuildPedGrid();
    // A push can temporarily move a pedestrian outside the field before the end-of-pass clamp.
    const ix = clamp(Math.floor((x - PLAY_BOUNDS.minX) / PED_GRID_CELL), 0, this.pedGridNx - 1);
    const iz = clamp(Math.floor((z - PLAY_BOUNDS.minZ) / PED_GRID_CELL), 0, this.pedGridNz - 1);
    return this.pedGrid[iz * this.pedGridNx + ix];
  }

  private pedPointFree(x: number, z: number): boolean {
    const s = this.state;
    if (
      x < PLAY_BOUNDS.minX + 0.3 ||
      x > PLAY_BOUNDS.maxX - 0.3 ||
      z < PLAY_BOUNDS.minZ + 0.3 ||
      z > PLAY_BOUNDS.maxZ - 0.3
    ) {
      return false;
    }
    const bucket = this.pedGridAt(x, z);
    if (!bucket) return true;
    const clear = PED_RADIUS + PED_AVOID_MARGIN;
    for (const i of bucket) {
      const ob = this.pedObstacles[i];
      const os = s.entities[ob.id];
      if (!os.active) continue;
      const dx = x - os.x;
      const dz = z - os.z;
      if (ob.shape === 'aabb') {
        const ex = ob.hx + clear;
        const ez = ob.hz + clear;
        if (dx <= -ex || dx >= ex || dz <= -ez || dz >= ez) continue;
        return false;
      } else {
        const rr = ob.r + clear;
        if (Math.abs(dx) >= rr || Math.abs(dz) >= rr) continue;
        if (dx * dx + dz * dz < rr * rr) return false;
      }
    }
    return true;
  }

  private pedPathFree(x: number, z: number, dx: number, dz: number, dist: number): boolean {
    const half = dist * 0.5;
    return (
      this.pedPointFree(x + dx * half, z + dz * half) &&
      this.pedPointFree(x + dx * dist, z + dz * dist)
    );
  }

  /**
   * Pick a travel direction close to `desired`, rotating around blocked obstacles on a
   * persistent side so pedestrians never dither between left and right.
   */
  private choosePedDir(st: EntityState, traits: PedTraits, desiredX: number, desiredZ: number, reach: number): { x: number; z: number } {
    const dl = Math.hypot(desiredX, desiredZ);
    if (dl < 1e-5) return { x: 0, z: 0 };
    const dx = desiredX / dl;
    const dz = desiredZ / dl;
    if (this.pedPathFree(st.x, st.z, dx, dz, reach)) return { x: dx, z: dz };
    const side = st.avoidSide ?? traits.avoidSide;
    for (let pass = 0; pass < 2; pass++) {
      for (const a of PED_AVOID_BASE_ANGLES) {
        const angle = pass === 0 ? a * side : -a * side;
        const c = Math.cos(angle);
        const s = Math.sin(angle);
        const cx = dx * c - dz * s;
        const cz = dx * s + dz * c;
        if (this.pedPathFree(st.x, st.z, cx, cz, reach)) return { x: cx, z: cz };
      }
    }
    {
      const c = Math.cos(Math.PI);
      const s = Math.sin(Math.PI);
      const cx = dx * c - dz * s;
      const cz = dx * s + dz * c;
      if (this.pedPathFree(st.x, st.z, cx, cz, reach)) return { x: cx, z: cz };
    }
    return { x: -dx, z: -dz };
  }

  /** Push a pedestrian out of buildings, landmarks, trunks and parked cars and cancel into-wall velocity. */
  private resolvePedObstacles(st: EntityState): void {
    const s = this.state;
    const minX = PLAY_BOUNDS.minX + 0.2;
    const maxX = PLAY_BOUNDS.maxX - 0.2;
    const minZ = PLAY_BOUNDS.minZ + 0.2;
    const maxZ = PLAY_BOUNDS.maxZ - 0.2;
    st.x = clamp(st.x, minX, maxX);
    st.z = clamp(st.z, minZ, maxZ);
    for (let iter = 0; iter < 2; iter++) {
      let last = -1;
      for (;;) {
        const bucket = this.pedGridAt(st.x, st.z);
        if (!bucket) break;
        let idx = -1;
        for (let k = 0; k < bucket.length; k++) {
          if (bucket[k] > last) {
            idx = bucket[k];
            break;
          }
        }
        if (idx < 0) break;
        last = idx;
        const ob = this.pedObstacles[idx];
        const os = s.entities[ob.id];
        if (!os.active) continue;
        const dx = st.x - os.x;
        const dz = st.z - os.z;
        if (ob.shape === 'aabb') {
          const ex = ob.hx + PED_RADIUS;
          const ez = ob.hz + PED_RADIUS;
          if (Math.abs(dx) >= ex || Math.abs(dz) >= ez) continue;
          {
            const px = ex - Math.abs(dx);
            const pz = ez - Math.abs(dz);
            if (px < pz) {
              const sign = dx >= 0 ? 1 : -1;
              st.x = os.x + sign * ex;
              if ((st.vx ?? 0) * sign < 0) st.vx = 0;
            } else {
              const sign = dz >= 0 ? 1 : -1;
              st.z = os.z + sign * ez;
              if ((st.vz ?? 0) * sign < 0) st.vz = 0;
            }
          }
        } else {
          const rr = ob.r + PED_RADIUS;
          if (Math.abs(dx) >= rr || Math.abs(dz) >= rr) continue;
          const d2 = dx * dx + dz * dz;
          if (d2 < rr * rr) {
            const d = Math.sqrt(d2);
            let nx: number;
            let nz: number;
            if (d < 1e-4) {
              nx = 1;
              nz = 0;
            } else {
              nx = dx / d;
              nz = dz / d;
            }
            st.x = os.x + nx * rr;
            st.z = os.z + nz * rr;
            const vn = (st.vx ?? 0) * nx + (st.vz ?? 0) * nz;
            if (vn < 0) {
              st.vx = (st.vx ?? 0) - vn * nx;
              st.vz = (st.vz ?? 0) - vn * nz;
            }
          }
        }
      }
      st.x = clamp(st.x, minX, maxX);
      st.z = clamp(st.z, minZ, maxZ);
    }
  }

  private movePedByVelocity(st: EntityState, dt: number): void {
    st.x += (st.vx ?? 0) * dt;
    st.z += (st.vz ?? 0) * dt;
    this.resolvePedObstacles(st);
  }

  private findPedThreat(st: EntityState, traits: PedTraits, keep: boolean, preferredId?: string | null): HoleState | null {
    const s = this.state;
    if (preferredId) {
      const preferred = s.holes.find((h) => h.id === preferredId);
      if (preferred && preferred.alive) {
        const radius = pedTriggerRadius(preferred.r, traits) * (keep ? PED_KEEP_FACTOR : 1);
        if (
          Math.abs(st.x - preferred.x) <= radius + DIST_PREFILTER_MARGIN &&
          Math.abs(st.z - preferred.z) <= radius + DIST_PREFILTER_MARGIN &&
          dist2D(st.x, st.z, preferred.x, preferred.z) < radius
        ) {
          return preferred;
        }
      }
    }
    let best: HoleState | null = null;
    let bestD = Infinity;
    for (const h of s.holes) {
      if (!h.alive) continue;
      const radius = pedTriggerRadius(h.r, traits) * (keep ? PED_KEEP_FACTOR : 1);
      if (Math.abs(st.x - h.x) > radius + DIST_PREFILTER_MARGIN || Math.abs(st.z - h.z) > radius + DIST_PREFILTER_MARGIN) continue;
      const d = dist2D(st.x, st.z, h.x, h.z);
      if (d < radius && d < bestD) {
        bestD = d;
        best = h;
      }
    }
    return best;
  }

  /**
   * Weighted repulsion from every hole inside its panic radius, biased toward the previous
   * flee direction for hysteresis and steered around obstacles. Returns a zero vector if clear.
   */
  private computeFleeSteer(st: EntityState, traits: PedTraits, initial: boolean): { x: number; z: number; any: boolean } {
    const s = this.state;
    let sumX = 0;
    let sumZ = 0;
    let nearest: HoleState | null = null;
    let nearestD = Infinity;
    for (const h of s.holes) {
      if (!h.alive) continue;
      const keep = pedTriggerRadius(h.r, traits) * PED_KEEP_FACTOR;
      const dx = st.x - h.x;
      const dz = st.z - h.z;
      if (Math.abs(dx) > keep + DIST_PREFILTER_MARGIN || Math.abs(dz) > keep + DIST_PREFILTER_MARGIN) continue;
      const d = Math.hypot(dx, dz);
      if (d >= keep) continue;
      if (d < nearestD) {
        nearestD = d;
        nearest = h;
      }
      const w = (keep - d) / keep;
      const w2 = Math.max(0.02, w * w);
      if (d > 1e-3) {
        sumX += (dx / d) * w2;
        sumZ += (dz / d) * w2;
      } else {
        sumX += 0.25 * (st.avoidSide ?? traits.avoidSide);
      }
    }
    if (!nearest) return { x: 0, z: 0, any: false };
    st.alertX = nearest.x;
    st.alertZ = nearest.z;
    st.threatHoleId = nearest.id;

    let dx = sumX;
    let dz = sumZ;
    let dl = Math.hypot(dx, dz);
    if (dl < 0.02) {
      // Opposing threats cancel out: escape perpendicular to the nearest threat, picking the side
      // closest to the current travel direction (ties use the persistent avoidSide) and never dither.
      const ax = st.x - nearest.x;
      const az = st.z - nearest.z;
      const al = Math.hypot(ax, az) || 1;
      const ux = ax / al;
      const uz = az / al;
      let tx = -uz;
      let tz = ux;
      const rx = st.fleeDirX ?? st.vx ?? 0;
      const rz = st.fleeDirZ ?? st.vz ?? 0;
      const dot = tx * rx + tz * rz;
      if (Math.abs(dot) < 1e-3) {
        const side = st.avoidSide ?? traits.avoidSide;
        if (side < 0) {
          tx = -tx;
          tz = -tz;
        }
      } else if (dot < 0) {
        tx = -tx;
        tz = -tz;
      }
      dx = tx;
      dz = tz;
      dl = 1;
    }
    dx /= Math.max(dl, 1e-4);
    dz /= Math.max(dl, 1e-4);
    if (!initial && st.fleeDirX !== undefined && st.fleeDirZ !== undefined) {
      dx += st.fleeDirX * 0.32;
      dz += st.fleeDirZ * 0.32;
      const l = Math.hypot(dx, dz) || 1;
      dx /= l;
      dz /= l;
    }
    const steer = this.choosePedDir(st, traits, dx, dz, PED_AVOID_STEP);
    const sl = Math.hypot(steer.x, steer.z);
    if (sl < 1e-5) return { x: dx, z: dz, any: true };
    return { x: steer.x / sl, z: steer.z / sl, any: true };
  }

  /** Start a startled pause when a hole gets close. Shared by initial detection and re-detection. */
  /** True if (x,z) lies inside (dangerFactor × trigger radius) of any living hole. */
  private pedPointDangerous(x: number, z: number, traits: PedTraits, dangerFactor = 0.9): boolean {
    const s = this.state;
    for (const h of s.holes) {
      if (!h.alive) continue;
      const r = pedTriggerRadius(h.r, traits) * dangerFactor;
      const dx = x - h.x;
      const dz = z - h.z;
      if (Math.abs(dx) >= r || Math.abs(dz) >= r) continue;
      if (dx * dx + dz * dz < r * r) return true;
    }
    return false;
  }

  private startPedReact(st: EntityState, traits: PedTraits, threat: HoleState, now: number, dt: number): void {
    st.pedMode = 'react';
    st.reactUntil = now + traits.reaction;
    st.threatHoleId = threat.id;
    st.alertX = threat.x;
    st.alertZ = threat.z;
    st.vx = 0;
    st.vz = 0;
    st.rotY = turnToward(st.rotY, Math.atan2(threat.x - st.x, threat.z - st.z), 12 * dt);
  }

  private updatePedestrians(dt: number, now: number, ambient: boolean): void {
    const s = this.state;
    for (const def of this.pedRouteDefs) {
      const st = s.entities[def.id];
      if (!st.active) continue;
      const traits = this.pedTraits.get(def.id);
      if (!traits || !def.routeId) continue;
      // While a magnetic vortex drags a pedestrian, its position is owned by applyMagnet().
      if (st.grabbed) continue;
      if (st.pedMode === undefined) this.initPedState(def, st, false);

      let mode: PedMode = st.pedMode ?? 'walk';
      if (!ambient && (mode === 'walk' || mode === 'calm')) {
        const threat = this.findPedThreat(st, traits, false);
        if (threat) {
          this.startPedReact(st, traits, threat, now, dt);
          continue;
        }
      }

      if (mode === 'react') {
        const primary = ambient ? null : this.findPedThreat(st, traits, true, st.threatHoleId);
        if (primary) {
          st.alertX = primary.x;
          st.alertZ = primary.z;
          st.threatHoleId = primary.id;
        }
        st.vx = 0;
        st.vz = 0;
        if (st.alertX !== undefined && st.alertZ !== undefined) {
          st.rotY = turnToward(st.rotY, Math.atan2(st.alertX - st.x, st.alertZ - st.z), 13 * dt);
        }
        if ((st.reactUntil ?? 0) > now && !ambient) continue;
        if (!ambient && primary) {
          st.pedMode = 'flee';
          mode = 'flee';
          const steer = this.computeFleeSteer(st, traits, true);
          st.fleeDirX = steer.x;
          st.fleeDirZ = steer.z;
        } else {
          st.pedMode = 'calm';
          mode = 'calm';
        }
      }

      if (mode === 'flee') {
        const steer = this.computeFleeSteer(st, traits, false);
        if (steer.any) {
          st.fleeDirX = steer.x;
          st.fleeDirZ = steer.z;
          approachEntity(st, steer.x * traits.fleeSpeed, steer.z * traits.fleeSpeed, 26 * dt);
          this.movePedByVelocity(st, dt);
          const speed = Math.hypot(st.vx ?? 0, st.vz ?? 0);
          if (speed > 0.25) st.rotY = turnToward(st.rotY, Math.atan2(st.vx ?? 0, st.vz ?? 0), 11.5 * dt);
          continue;
        }
        // Threat gone: keep current velocity and ease into the calm return below.
        st.pedMode = 'calm';
        mode = 'calm';
      }

      if (mode === 'calm') {
        if (!ambient) {
          const threat = this.findPedThreat(st, traits, false);
          if (threat) {
            this.startPedReact(st, traits, threat, now, dt);
            continue;
          }
        }
        const proj = projectRoute(def.routeId, st.x, st.z);
        const ahead = sampleRoute(def.routeId, proj.dist + (st.dir ?? 1) * PED_LOOKAHEAD);
        const ahead2 = sampleRoute(def.routeId, proj.dist + (st.dir ?? 1) * (PED_LOOKAHEAD + 1.25));
        let dx = ahead.x - st.x;
        let dz = ahead.z - st.z;
        let dl = Math.hypot(dx, dz);
        if (dl < 1e-4) {
          dx = ahead.dx * (st.dir ?? 1);
          dz = ahead.dz * (st.dir ?? 1);
          dl = 1;
        }
        // Don't walk back into a stationary hole guarding the way onto the route: wait at a
        // safe distance instead of looping through react → flee → calm forever.
        const guarded =
          !ambient &&
          (this.pedPointDangerous(ahead.x, ahead.z, traits, 1.02) ||
            this.pedPointDangerous(ahead2.x, ahead2.z, traits, 1.02) ||
            this.pedPointDangerous((st.x + ahead.x) * 0.5, (st.z + ahead.z) * 0.5, traits, 1.02));
        if (guarded) {
          approachEntity(st, 0, 0, 16 * dt);
          this.movePedByVelocity(st, dt);
          const speed = Math.hypot(st.vx ?? 0, st.vz ?? 0);
          if (speed > 0.1) st.rotY = turnToward(st.rotY, Math.atan2(dx, dz), 6 * dt);
          continue;
        }
        if (proj.distToPath < 0.34) {
          st.dist = proj.dist;
          st.pedMode = 'walk';
          mode = 'walk';
        } else {
          const steer = this.choosePedDir(st, traits, dx / dl, dz / dl, PED_AVOID_STEP);
          approachEntity(st, steer.x * traits.walkSpeed, steer.z * traits.walkSpeed, 14 * dt);
          this.movePedByVelocity(st, dt);
          const speed = Math.hypot(st.vx ?? 0, st.vz ?? 0);
          if (speed > 0.12) st.rotY = turnToward(st.rotY, Math.atan2(st.vx ?? 0, st.vz ?? 0), 8.5 * dt);
          continue;
        }
      }

      if (mode === 'walk') {
        // Projection-based route following keeps the look-ahead bounded and never teleports.
        const proj = projectRoute(def.routeId, st.x, st.z);
        st.dist = proj.dist;
        const ahead = sampleRoute(def.routeId, proj.dist + (st.dir ?? 1) * PED_LOOKAHEAD);
        let dx = ahead.x - st.x;
        let dz = ahead.z - st.z;
        let dl = Math.hypot(dx, dz);
        if (dl < 1e-4) {
          dx = ahead.dx * (st.dir ?? 1);
          dz = ahead.dz * (st.dir ?? 1);
          dl = 1;
        }
        const steer = this.choosePedDir(st, traits, dx / dl, dz / dl, PED_AVOID_STEP);
        approachEntity(st, steer.x * traits.walkSpeed, steer.z * traits.walkSpeed, 16 * dt);
        this.movePedByVelocity(st, dt);
        const speed = Math.hypot(st.vx ?? 0, st.vz ?? 0);
        if (speed > 0.12) st.rotY = turnToward(st.rotY, Math.atan2(st.vx ?? 0, st.vz ?? 0), 8.5 * dt);
      }
    }
  }

  private moveHuman(dt: number, cmd: PlayerCommand | undefined, now: number): void {
    const h = this.state.holes.find((x) => x.isHuman);
    if (!h) return;
    if (!h.alive) {
      approach(h, 0, 0, PLAYER_DECEL * dt);
      return;
    }
    let cx = 0;
    let cz = 0;
    if (cmd && Number.isFinite(cmd.moveX) && Number.isFinite(cmd.moveZ)) {
      const len = Math.hypot(cmd.moveX, cmd.moveZ);
      if (len > 0.02) {
        const k = len > 1 ? 1 / len : 1;
        cx = clamp(cmd.moveX * k, -1, 1);
        cz = clamp(cmd.moveZ * k, -1, 1);
      }
    }
    const speed =
      (PLAYER_BASE_SPEED + PLAYER_RADIUS_SPEED * clamp(h.r, MIN_RADIUS, MAX_RADIUS)) *
      (h.boostUntil > now ? BOOST_FACTOR : 1);
    if (Math.hypot(cx, cz) > 0.02) {
      approach(h, cx * speed, cz * speed, PLAYER_ACCEL * dt);
    } else {
      approach(h, 0, 0, PLAYER_DECEL * dt);
    }
  }

  private updateAI(h: HoleState, dt: number, now: number): void {
    const ai = h.ai;
    if (!ai) return;
    if (!h.alive) {
      h.vx = 0;
      h.vz = 0;
      return;
    }
    const s = this.state;
    const L = this.layout;
    const base = this.holeDefMap.get(h.id)?.speed ?? 6.1;
    let speed = base + ((MIN_RADIUS + MAX_RADIUS) / 2) * 0.28; // 保持原中等体型速度，不再随半径增大加速。

    // Threat scan with hysteresis (flee things that can currently eat you).
    let threat: HoleState | null = ai.threatId ? this.hole(ai.threatId) ?? null : null;
    const threatRange = (t: HoleState) => 8.6 + t.r * 2.2 + Math.max(0, t.r - h.r) * 2.2;
    if (now < h.shieldUntil) {
      threat = null;
      ai.threatId = null;
    } else {
      if (
        threat &&
        (!threat.alive ||
          threat.shieldUntil > now ||
          threat.r < h.r * 1.09 ||
          Math.abs(h.x - threat.x) > threatRange(threat) * 1.16 + DIST_PREFILTER_MARGIN ||
          Math.abs(h.z - threat.z) > threatRange(threat) * 1.16 + DIST_PREFILTER_MARGIN ||
          dist2D(h.x, h.z, threat.x, threat.z) > threatRange(threat) * 1.16)
      ) {
        threat = null;
        ai.threatId = null;
      }
      if (!threat) {
        let closest = Infinity;
        for (const o of s.holes) {
          if (o === h || !o.alive || o.shieldUntil > now) continue;
          if (o.r < h.r * 1.09) continue;
          const range = threatRange(o);
          if (Math.abs(h.x - o.x) > range + DIST_PREFILTER_MARGIN || Math.abs(h.z - o.z) > range + DIST_PREFILTER_MARGIN) continue;
          const d = dist2D(h.x, h.z, o.x, o.z);
          if (d < range && d < closest) {
            closest = d;
            threat = o;
          }
        }
        ai.threatId = threat ? threat.id : null;
      }
    }
    if (threat) {
      ai.panicUntil = now + 0.5;
      speed *= 1.13;
    }

    // Think: choose food, a pickup pad, or a weaker hole to hunt (shared rules with the player).
    if (now >= ai.thinkAt) {
      ai.thinkAt = now + 0.6 + this.rand() * 0.45;
      let bestId: string | null = null;
      let bestValue = 0;
      const seekRange = 17 + h.r * 1.9;
      for (let i = 0; i < L.entityIds.length; i++) {
        const id = L.entityIds[i];
        const def = L.entityMap[id];
        if (def.kind === 'landmark' && s.mode === 'landmark') continue;
        if (def.size > h.r * EAT_RATIO * 0.985) continue;
        const st = s.entities[id];
        if (!st.active) continue;
        const isLate = def.kind === 'cargo' || def.kind === 'drop';
        const range = isLate ? 88 : seekRange;
        if (Math.abs(st.x - h.x) > range + DIST_PREFILTER_MARGIN || Math.abs(st.z - h.z) > range + DIST_PREFILTER_MARGIN) continue;
        const d = dist2D(st.x, st.z, h.x, h.z);
        if (d > range) continue;
        let value = (def.score + def.size * 15) / (d + 9);
        if (d < h.r + 1.5) value *= 1.3;
        if (def.kind === 'gold') value *= 1.2;
        if (isLate) value *= 2.2;
        if (id === ai.targetId) value *= 1.06;
        if (value > bestValue) {
          bestValue = value;
          bestId = id;
        }
      }
      // Pickup pads: every hole can grab them, so AIs actively contest them too.
      let bestPickupId: string | null = null;
      let bestPickupValue = 0;
      const pickupRange = 4 + h.r * 0.5;
      for (const pd of L.pickups) {
        const ps = s.pickups[pd.id];
        if (!ps || !ps.active) continue;
        if (Math.abs(pd.x - h.x) > pickupRange + DIST_PREFILTER_MARGIN || Math.abs(pd.z - h.z) > pickupRange + DIST_PREFILTER_MARGIN) continue;
        const d = dist2D(pd.x, pd.z, h.x, h.z);
        if (d > pickupRange) continue;
        const weight = pd.type === 'double' ? 110 : pd.type === 'magnet' ? 70 : 60;
        let val = weight / (d + 5);
        if (pd.id === ai.pickupId) val *= 1.15;
        if (val > bestPickupValue) {
          bestPickupValue = val;
          bestPickupId = pd.id;
        }
      }
      let chaseId: string | null = null;
      let chaseValue = 0;
      if (ai.aggression > 0.45 && !(ai.lastPreyAt > 0 && now - ai.lastPreyAt < 10)) {
        for (const o of s.holes) {
          if (o === h || !o.alive || o.shieldUntil > now) continue;
          if (h.r < o.r * 1.55) continue;
          // Don't farm tiny, recently respawned holes: they get room to grow back.
          if (o.r < h.r * 0.48) continue;
          if (o.id === ai.lastPreyId && now - ai.lastPreyAt < AI_PREY_COOLDOWN) continue;
          const range = 6.5 + h.r * 1.3;
          if (Math.abs(h.x - o.x) > range + DIST_PREFILTER_MARGIN || Math.abs(h.z - o.z) > range + DIST_PREFILTER_MARGIN) continue;
          const d = dist2D(h.x, h.z, o.x, o.z);
          if (d > range) continue;
          let value = ((105 + o.score * 0.07) / (d + 10)) * ai.aggression;
          if (o.score > h.score * 1.2) value *= 1.15;
          if (o.id === ai.chaseId) value *= 1.1;
          if (value > chaseValue) {
            chaseValue = value;
            chaseId = o.id;
          }
        }
      }
      if (chaseId && chaseValue >= Math.max(bestValue, bestPickupValue) * 1.02) {
        ai.chaseId = chaseId;
        ai.targetId = null;
        ai.pickupId = null;
      } else if (bestPickupId && bestPickupValue >= bestValue) {
        ai.pickupId = bestPickupId;
        ai.targetId = null;
        ai.chaseId = null;
      } else if (bestId) {
        ai.targetId = bestId;
        ai.chaseId = null;
        ai.pickupId = null;
      } else {
        ai.targetId = null;
        ai.chaseId = null;
        ai.pickupId = null;
        if (dist2D(h.x, h.z, ai.wanderX, ai.wanderZ) < 3.5) {
          const p = this.randomPick(L.aiSpawns.length ? L.aiSpawns : [{ x: 0, z: 12 }]);
          ai.wanderX = p.x;
          ai.wanderZ = p.z;
        }
      }
    }

    // Validate chase target between think ticks.
    let chase: HoleState | null = ai.chaseId ? this.hole(ai.chaseId) ?? null : null;
    if (chase) {
      const chaseRange = 16 + h.r * 1.9;
      const farAxis =
        Math.abs(h.x - chase.x) > chaseRange + DIST_PREFILTER_MARGIN ||
        Math.abs(h.z - chase.z) > chaseRange + DIST_PREFILTER_MARGIN;
      const d = farAxis ? Infinity : dist2D(h.x, h.z, chase.x, chase.z);
      if (
        !chase.alive ||
        chase.shieldUntil > now ||
        h.r < chase.r * 1.45 ||
        d > chaseRange
      ) {
        ai.chaseId = null;
        chase = null;
      }
    }
    // Validate pickup target between think ticks.
    let pickupTarget: PickupDef | null = null;
    if (ai.pickupId) {
      const ps = s.pickups[ai.pickupId];
      const pd = L.pickups.find((p) => p.id === ai.pickupId) ?? null;
      if (!ps || !ps.active || !pd) {
        ai.pickupId = null;
      } else {
        pickupTarget = pd;
      }
    }
    if (!chase && ai.targetId) {
      const st = s.entities[ai.targetId];
      const def = L.entityMap[ai.targetId];
      const invalid =
        !st ||
        !st.active ||
        !def ||
        def.size > h.r * EAT_RATIO ||
        (def.kind === 'landmark' && s.mode === 'landmark');
      if (invalid) ai.targetId = null;
    }

    let dx = 0;
    let dz = 0;
    let hasDir = false;
    if (threat) {
      const tx = h.x - threat.x;
      const tz = h.z - threat.z;
      const d = Math.hypot(tx, tz) || 1;
      dx = tx / d;
      dz = tz / d;
      hasDir = true;
    } else if (chase) {
      const tx = chase.x + chase.vx * 0.22 - h.x;
      const tz = chase.z + chase.vz * 0.22 - h.z;
      const d = Math.hypot(tx, tz) || 1;
      dx = tx / d;
      dz = tz / d;
      hasDir = true;
    } else if (pickupTarget) {
      const tx = pickupTarget.x - h.x;
      const tz = pickupTarget.z - h.z;
      const d = Math.hypot(tx, tz) || 1;
      dx = tx / d;
      dz = tz / d;
      hasDir = true;
    } else if (ai.targetId) {
      const st = s.entities[ai.targetId];
      const tx = st.x - h.x;
      const tz = st.z - h.z;
      const d = Math.hypot(tx, tz) || 1;
      dx = tx / d;
      dz = tz / d;
      hasDir = true;
    } else {
      const tx = ai.wanderX - h.x;
      const tz = ai.wanderZ - h.z;
      const d = Math.hypot(tx, tz);
      if (d > 0.5) {
        dx = tx / d;
        dz = tz / d;
        hasDir = true;
      }
    }
    if (hasDir) {
      // A little steering noise keeps the opponents from looking robotic.
      const wob = Math.sin(now * 2.1 + h.x * 0.23) * 0.08;
      const nx = dx - dz * wob;
      const nz = dz + dx * wob;
      const steer = this.steerAIBoundary(h, nx, nz);
      ai.pushing = steer.hasDir;
      if (steer.hasDir) approach(h, steer.dx * speed, steer.dz * speed, 34 * dt);
      else approach(h, 0, 0, 40 * dt);
    } else {
      ai.pushing = false;
      approach(h, 0, 0, 40 * dt);
    }
  }

  /**
   * Keep an AI heading from grinding into the play boundary: remove the outward component
   * near a wall and slide along the tangent (or turn inward at a corner).
   */
  private steerAIBoundary(h: HoleState, dx: number, dz: number): { dx: number; dz: number; hasDir: boolean } {
    const b = PLAY_BOUNDS;
    const margin = 0.85;
    const nearMinX = h.x <= b.minX + margin;
    const nearMaxX = h.x >= b.maxX - margin;
    const nearMinZ = h.z <= b.minZ + margin;
    const nearMaxZ = h.z >= b.maxZ - margin;
    let x = dx;
    let z = dz;
    if (nearMinX && x < 0) x = 0;
    if (nearMaxX && x > 0) x = 0;
    if (nearMinZ && z < 0) z = 0;
    if (nearMaxZ && z > 0) z = 0;
    const len = Math.hypot(x, z);
    if (len < 0.05) {
      const atX = nearMinX || nearMaxX;
      const atZ = nearMinZ || nearMaxZ;
      if (atX && atZ) {
        const cx = (b.minX + b.maxX) * 0.5 - h.x;
        const cz = (b.minZ + b.maxZ) * 0.5 - h.z;
        const cl = Math.hypot(cx, cz) || 1;
        return { dx: cx / cl, dz: cz / cl, hasDir: true };
      }
      if (atX) {
        const sz = Math.abs(dz) > 0.05 ? Math.sign(dz) : Math.sin(h.z * 0.37 + h.x * 0.11) >= 0 ? 1 : -1;
        return { dx: 0, dz: sz, hasDir: true };
      }
      if (atZ) {
        const sx = Math.abs(dx) > 0.05 ? Math.sign(dx) : Math.sin(h.x * 0.29 + h.z * 0.13) >= 0 ? 1 : -1;
        return { dx: sx, dz: 0, hasDir: true };
      }
      return { dx: 0, dz: 0, hasDir: false };
    }
    return { dx: x / len, dz: z / len, hasDir: true };
  }

  private canEatHole(eater: HoleState, victim: HoleState, now: number): boolean {
    return (
      eater.alive &&
      victim.alive &&
      eater !== victim &&
      now >= victim.shieldUntil &&
      eater.r >= victim.r * HOLE_EAT_RATIO
    );
  }

  private resolveHoleSeparation(now: number): void {
    const s = this.state;
    for (let i = 0; i < s.holes.length; i++) {
      const a = s.holes[i];
      if (!a.alive) continue;
      for (let j = i + 1; j < s.holes.length; j++) {
        const b = s.holes[j];
        if (!b.alive) continue;
        if (this.canEatHole(a, b, now) || this.canEatHole(b, a, now)) continue;
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const d = Math.hypot(dx, dz);
        const minSep = (a.r + b.r) * 0.72;
        if (d >= minSep) continue;
        let nx: number;
        let nz: number;
        if (d < 1e-4) {
          nx = 1;
          nz = 0;
        } else {
          nx = dx / d;
          nz = dz / d;
        }
        const push = (minSep - d) * 0.5;
        a.x -= nx * push;
        a.z -= nz * push;
        b.x += nx * push;
        b.z += nz * push;
        const rel = (b.vx - a.vx) * nx + (b.vz - a.vz) * nz;
        if (rel < 0) {
          a.vx += nx * rel * 0.5;
          a.vz += nz * rel * 0.5;
          b.vx -= nx * rel * 0.5;
          b.vz -= nz * rel * 0.5;
        }
      }
    }
  }

  private checkAIStuck(now: number): void {
    const s = this.state;
    const dt = 1 / 60;
    for (const h of s.holes) {
      if (!h.ai || !h.alive) continue;
      const ai = h.ai;
      const moved = Math.hypot(h.x - ai.lastX, h.z - ai.lastZ);
      ai.lastX = h.x;
      ai.lastZ = h.z;
      const speed = Math.hypot(h.vx, h.vz);
      // Detect real lack of progress (e.g. grinding a wall) rather than trusting velocity alone.
      if (ai.pushing && moved < Math.max(0.004, speed * dt * 0.25)) ai.stuckTime += dt;
      else ai.stuckTime = Math.max(0, ai.stuckTime - dt * 2);
      if (ai.stuckTime < 0.55) continue;
      // Choose a fresh escape heading: near a wall, steer inward with a tangential offset.
      const b = PLAY_BOUNDS;
      let inwardX = 0;
      let inwardZ = 0;
      if (h.x < b.minX + 1.5) inwardX += 1;
      if (h.x > b.maxX - 1.5) inwardX -= 1;
      if (h.z < b.minZ + 1.5) inwardZ += 1;
      if (h.z > b.maxZ - 1.5) inwardZ -= 1;
      let ang: number;
      if (inwardX !== 0 || inwardZ !== 0) {
        const base = Math.atan2(inwardZ, inwardX);
        const side = this.rand() < 0.5 ? 1 : -1;
        ang = base + side * 0.95;
      } else {
        ang = this.rand() * Math.PI * 2;
      }
      const tx = Math.cos(ang);
      const tz = Math.sin(ang);
      ai.wanderX = clamp(h.x + tx * 11, b.minX + 2, b.maxX - 2);
      ai.wanderZ = clamp(h.z + tz * 11, b.minZ + 2, b.maxZ - 2);
      ai.targetId = null;
      ai.chaseId = null;
      ai.pickupId = null;
      ai.thinkAt = now + 0.3;
      ai.stuckTime = 0;
      h.vx = tx * 3.5;
      h.vz = tz * 3.5;
    }
  }

  private releaseGrabbedEntity(st: EntityState): void {
    if (!st.grabbed) return;
    st.grabbed = false;
    if (st.pedMode !== undefined) {
      // A dragged pedestrian stays where it was released and calmly walks back to its route.
      st.pedMode = 'calm';
      st.reactUntil = 0;
      st.vx = 0;
      st.vz = 0;
      st.alertX = undefined;
      st.alertZ = undefined;
    }
  }

  private applyMagnet(dt: number, now: number): void {
    const s = this.state;
    const L = this.layout;
    const pulled = new Set<string>();
    for (const h of s.holes) {
      if (!h.alive || h.magnetUntil <= now) continue;
      const range = MAGNET_RANGE_BASE + h.r * MAGNET_RANGE_PER_RADIUS;
      for (let i = 0; i < L.entityIds.length; i++) {
        const id = L.entityIds[i];
        if (pulled.has(id)) continue;
        const def = L.entityMap[id];
        const st = s.entities[id];
        if (def.size > h.r * EAT_RATIO || !st.active) continue;
        const dx = h.x - st.x;
        const dz = h.z - st.z;
        if (Math.abs(dx) > range + DIST_PREFILTER_MARGIN || Math.abs(dz) > range + DIST_PREFILTER_MARGIN) continue;
        const d = Math.hypot(dx, dz);
        if (d > range) continue;
        if (d < 0.02) {
          if (def.kind === 'ped') {
            st.grabbed = true;
            pulled.add(id);
          }
          continue;
        }
        const pullSpeed = 10.5 + 15 * (1 - d / range) + h.r * 0.45;
        const step = Math.min(d, pullSpeed * dt);
        st.x += (dx / d) * step;
        st.z += (dz / d) * step;
        if (this.pedObstacleIds.has(id)) this.pedGridDirty = true;
        st.grabbed = true;
        pulled.add(id);
        if (def.kind === 'ped') {
          st.pedMode = 'flee';
          st.reactUntil = 0;
          st.vx = 0;
          st.vz = 0;
          st.alertX = h.x;
          st.alertZ = h.z;
          this.resolvePedObstacles(st);
        }
      }
    }
    // Release anything no longer held by a living vortex (includes holders that died).
    for (let i = 0; i < L.entityIds.length; i++) {
      const id = L.entityIds[i];
      const st = s.entities[id];
      if (st.grabbed && !pulled.has(id)) this.releaseGrabbedEntity(st);
    }
  }

  // -------------------------------------------------------------------------
  // Eating & pickups
  // -------------------------------------------------------------------------

  private emitLevelIfNeeded(h: HoleState, events: SimEvent[]): void {
    if (!h.isHuman) return;
    const lv = levelForRadius(h.r);
    if (lv > h.level) {
      h.level = lv;
      events.push({ type: 'levelUp', holeId: h.id, level: lv, levelName: LEVELS[lv].name });
    }
  }

  private resolveEntityEating(now: number, events: SimEvent[]): boolean {
    const s = this.state;
    const L = this.layout;
    for (const h of s.holes) {
      if (!h.alive) continue;
      for (let i = 0; i < L.entityIds.length; i++) {
        const id = L.entityIds[i];
        const def = L.entityMap[id];
        if (def.kind === 'landmark' && !h.isHuman && s.mode === 'landmark') continue;
        if (def.size > h.r * EAT_RATIO) continue;
        const st = s.entities[id];
        if (!st.active) continue;
        const reach = h.r + def.size * 0.28;
        if (Math.abs(st.x - h.x) > reach + DIST_PREFILTER_MARGIN || Math.abs(st.z - h.z) > reach + DIST_PREFILTER_MARGIN) continue;
        const d = dist2D(st.x, st.z, h.x, h.z);
        if (d > reach) continue;
        const ended = this.eatEntity(h, def, st, now, events);
        if (ended) return true;
      }
    }
    return false;
  }

  private eatEntity(
    h: HoleState,
    def: EntityDef,
    st: EntityState,
    now: number,
    events: SimEvent[],
  ): boolean {
    const s = this.state;
    st.active = false;
    st.grabbed = false;
    st.bumpAt = 0;
    if (def.routeId) {
      const delay = def.kind === 'ped' ? 4 + this.rand() * 3 : 12 + this.rand() * 6;
      st.respawnAt = now + delay;
    } else {
      st.respawnAt = Infinity;
      if (def.kind === 'prop') this.renewal.onPropEaten(def, now);
    }
    // Original ordinary buildings start their own rebuild cooldown (rebuild defs are ignored).
    this.rebuilding.onBuildingEaten(def.id, now);

    const basePoints = def.score;
    // Shared scoring: every hole builds the same combo and uses the same capped multiplier.
    const combo = now <= h.comboUntil ? h.combo + 1 : 1;
    h.combo = combo;
    h.comboUntil = now + COMBO_WINDOW;
    const multiplier = scoreMultiplier(combo, h.doubleUntil > now, s.goldRushActive);
    const points = Math.round(basePoints * multiplier);
    h.score += points;
    h.eaten += 1;

    h.r = Math.min(MAX_RADIUS, Math.sqrt(h.r * h.r + growthArea(def.size)));

    const isLandmarkFinish =
      h.isHuman && def.kind === 'landmark' && s.mode === 'landmark';
    if (h.isHuman && def.kind === 'landmark') s.landmarksEaten += 1;

    events.push({
      type: 'eat',
      holeId: h.id,
      entityId: def.id,
      kind: def.kind,
      variant: def.variant,
      x: st.x,
      z: st.z,
      basePoints,
      points,
      multiplier,
      combo,
      toX: h.x,
      toZ: h.z,
      size: def.size,
      color: def.color,
      color2: def.color2,
      label: def.label,
      landmarkIndex: def.landmarkIndex,
    });
    this.emitLevelIfNeeded(h, events);
    return isLandmarkFinish && s.landmarksEaten >= 3;
  }

  private resolveHoleEating(now: number, events: SimEvent[]): void {
    const s = this.state;
    interface Pair {
      eater: HoleState;
      victim: HoleState;
      d: number;
    }
    const pairs: Pair[] = [];
    for (const victim of s.holes) {
      if (!victim.alive || now < victim.shieldUntil) continue;
      for (const eater of s.holes) {
        if (eater === victim || !eater.alive) continue;
        if (eater.r < victim.r * HOLE_EAT_RATIO) continue;
        const d = dist2D(eater.x, eater.z, victim.x, victim.z);
        if (d <= eater.r + victim.r * 0.3) pairs.push({ eater, victim, d });
      }
    }
    pairs.sort((a, b) => a.d - b.d);
    for (const p of pairs) {
      if (!this.canEatHole(p.eater, p.victim, now)) continue;
      this.killHole(p.eater, p.victim, now, events);
    }
  }

  private killHole(eater: HoleState, victim: HoleState, now: number, events: SimEvent[]): void {
    const s = this.state;
    victim.alive = false;
    victim.vx = 0;
    victim.vz = 0;
    if (eater.ai) {
      eater.ai.lastPreyId = victim.id;
      eater.ai.lastPreyAt = now;
    }
    victim.respawnAt = now + (victim.isHuman ? PLAYER_RESPAWN_DELAY : AI_RESPAWN_DELAY);
    victim.shieldUntil = 0;

    eater.r = Math.min(MAX_RADIUS, Math.sqrt(eater.r * eater.r + HOLE_GROWTH_FACTOR * victim.r * victim.r));
    eater.eaten += 1;
    const base = round10(
      Math.min(HOLE_EAT_POINTS_CAP, HOLE_EAT_BASE_POINTS + victim.score * HOLE_EAT_SCORE_PCT),
    );
    const combo = now <= eater.comboUntil ? eater.combo + 1 : 1;
    eater.combo = combo;
    eater.comboUntil = now + COMBO_WINDOW;
    const multiplier = scoreMultiplier(combo, eater.doubleUntil > now, s.goldRushActive);
    const points = Math.round(base * multiplier);
    eater.score += points;

    events.push({
      type: 'holeEat',
      eaterId: eater.id,
      victimId: victim.id,
      toX: eater.x,
      toZ: eater.z,
      x: victim.x,
      z: victim.z,
      points,
      multiplier,
      combo,
      color: victim.colorA,
      color2: victim.colorB,
      victimWasHuman: victim.isHuman,
    });
    this.emitLevelIfNeeded(eater, events);

    if (victim.isHuman) {
      const penalty = Math.min(victim.score, round10(victim.score * PLAYER_DEATH_SCORE_PENALTY));
      victim.score = Math.max(0, victim.score - penalty);
      victim.r = Math.max(MIN_RADIUS, victim.r * PLAYER_RESPAWN_FACTOR);
      victim.level = levelForRadius(victim.r);
      victim.combo = 0;
      victim.comboUntil = 0;
      for (const p of PICKUP_TYPES) {
        const key = PICKUP_UNTIL[p];
        if (victim[key] > 0) {
          victim[key] = 0;
          events.push({ type: 'powerupEnd', holeId: victim.id, pickupType: p });
        }
      }
      events.push({
        type: 'playerDeath',
        holeId: victim.id,
        killerId: eater.id,
        killerName: eater.name,
        penalty,
        respawnAt: victim.respawnAt,
      });
    } else {
      const penalty = Math.min(victim.score, round10(victim.score * AI_DEATH_SCORE_PENALTY));
      victim.score = Math.max(0, victim.score - penalty);
      victim.r = Math.max(1.1, victim.r * AI_RESPAWN_FACTOR);
      victim.combo = 0;
      victim.comboUntil = 0;
      victim.level = levelForRadius(victim.r);
      for (const p of PICKUP_TYPES) victim[PICKUP_UNTIL[p]] = 0;
      const ai = victim.ai;
      if (ai) {
        ai.targetId = null;
        ai.chaseId = null;
        ai.threatId = null;
        ai.pickupId = null;
        ai.stuckTime = 0;
        ai.pushing = false;
      }
    }
  }

  private collectPickups(now: number, events: SimEvent[]): void {
    const s = this.state;
    const L = this.layout;
    for (const h of s.holes) {
      if (!h.alive) continue;
      for (const def of L.pickups) {
        const ps = s.pickups[def.id];
        if (!ps.active) continue;
        const d = dist2D(def.x, def.z, h.x, h.z);
        if (d > h.r + PICKUP_COLLECT_RADIUS) continue;
        ps.active = false;
        ps.respawnAt = now + PICKUP_RESPAWN_DELAY;
        const dur = PICKUP_DURATION[def.type];
        h[PICKUP_UNTIL[def.type]] = now + dur;
        events.push({
          type: 'pickup',
          holeId: h.id,
          pickupId: def.id,
          pickupType: def.type,
          x: def.x,
          z: def.z,
          duration: dur,
        });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Respawn & results
  // -------------------------------------------------------------------------

  /** Count active edible resources around a respawn candidate (bounded bonus; safety stays dominant). */
  private respawnFoodBonus(h: HoleState, x: number, z: number): number {
    const s = this.state;
    const L = this.layout;
    const radius = Math.max(8, h.r * 3.5 + 4);
    const r2 = radius * radius;
    const eatLimit = h.r * EAT_RATIO + 1e-9;
    let count = 0;
    let scoreSum = 0;
    for (let i = 0; i < L.entityIds.length; i++) {
      const id = L.entityIds[i];
      const def = L.entityMap[id];
      if (def.size > eatLimit) continue;
      const st = s.entities[id];
      if (!st?.active) continue;
      const dx = st.x - x;
      const dz = st.z - z;
      if (dx * dx + dz * dz > r2) continue;
      count += 1;
      scoreSum += Math.min(def.score, 40);
    }
    if (count === 0) return 0;
    return Math.min(8, count * 2.4 + Math.min(scoreSum, 200) / 200);
  }

  private chooseSpawn(h: HoleState): { x: number; z: number } {
    const s = this.state;
    const points = h.isHuman ? this.layout.playerSpawns : this.layout.aiSpawns;
    const pool = points.length ? points : [{ x: 10, z: 0 }];
    let best = pool[0];
    let bestScore = -Infinity;
    for (const p of pool) {
      let score = this.rand() * 2.2;
      for (const o of s.holes) {
        if (o === h || !o.alive) continue;
        const d = dist2D(p.x, p.z, o.x, o.z);
        const dangerous = o.r >= h.r * HOLE_EAT_RATIO * 0.98;
        score += Math.min(d, 46) * (dangerous ? 1.25 : 0.35);
        if (d < 4 + o.r * 0.55) score -= 60;
        // Extra safety margin from bigger holes so a fresh respawn is not chain-eaten.
        if (dangerous && d < 10 + o.r * 0.8) score -= 190;
      }
      // Among equally safe spots, prefer a spawn with edible resources nearby.
      score += this.respawnFoodBonus(h, p.x, p.z);
      if (score > bestScore) {
        bestScore = score;
        best = p;
      }
    }
    return { x: best.x, z: best.z };
  }

  private respawnHole(h: HoleState, now: number, events: SimEvent[]): void {
    const p = this.chooseSpawn(h);
    h.x = p.x;
    h.z = p.z;
    h.vx = 0;
    h.vz = 0;
    h.alive = true;
    h.respawnAt = 0;
    h.shieldUntil = now + (h.isHuman ? PLAYER_SHIELD_TIME : AI_SHIELD_TIME);
    h.level = levelForRadius(h.r);
    if (h.ai) {
      h.ai.targetId = null;
      h.ai.chaseId = null;
      h.ai.threatId = null;
      h.ai.pickupId = null;
      h.ai.wanderX = h.x;
      h.ai.wanderZ = h.z;
      h.ai.thinkAt = now + 0.25;
      h.ai.stuckTime = 0;
      h.ai.pushing = false;
      h.ai.lastX = h.x;
      h.ai.lastZ = h.z;
    }
    if (h.isHuman) {
      events.push({ type: 'playerRespawn', x: h.x, z: h.z, r: h.r, shieldUntil: h.shieldUntil });
    } else {
      events.push({ type: 'holeRespawn', holeId: h.id, x: h.x, z: h.z, r: h.r, shieldUntil: h.shieldUntil });
    }
  }

  private finalize(reason: 'timeout' | 'landmarks', now: number, events: SimEvent[]): void {
    const s = this.state;
    if (s.phase === 'ended') return;
    s.phase = 'ended';
    s.goldRushActive = false;
    const order = new Map(s.holes.map((h, i) => [h.id, i]));
    const ranking = [...s.holes]
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        if (Math.abs(b.r - a.r) > 1e-6) return b.r - a.r;
        return (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0);
      })
      .map((h) => ({
        holeId: h.id,
        name: h.name,
        score: h.score,
        r: h.r,
        isHuman: h.isHuman,
        colorA: h.colorA,
        colorB: h.colorB,
      }));
    const playerRank = Math.max(1, ranking.findIndex((r) => r.holeId === 'player') + 1);
    const result: RoundResult = {
      mode: s.mode,
      outcome: s.mode === 'race' ? (playerRank === 1 ? 'win' : 'lose') : reason === 'landmarks' ? 'win' : 'lose',
      reason,
      playerRank,
      ranking,
      playerScore: s.holes.find((h) => h.isHuman)?.score ?? 0,
      landmarksEaten: s.landmarksEaten,
      elapsed: now,
      duration: s.duration,
    };
    s.result = result;
    events.push({ type: 'roundEnd', result });
  }

  // -------------------------------------------------------------------------
  // Read-only helpers for UI / future net layer
  // -------------------------------------------------------------------------

  isPowerupActive(type: PickupType, now = this.state.now): boolean {
    const p = this.hole('player');
    return Boolean(p && p[PICKUP_UNTIL[type]] > now);
  }

  /** Read-only rebuild statistics for regression / diagnostics. */
  getRebuildStats(): RebuildStats {
    return this.rebuilding.stats({
      now: this.state.now,
      duration: this.state.duration,
      entities: this.state.entities,
    });
  }

  /** Serialisable state snapshot: a server could broadcast exactly this shape. */
  getSnapshot(): SimSnapshot {
    const s = this.state;
    return {
      roundId: s.roundId,
      mode: s.mode,
      phase: s.phase,
      now: s.now,
      timeLeft: s.timeLeft,
      goldRushActive: s.goldRushActive,
      goldRushEndsAt: s.goldRushEndsAt,
      landmarksEaten: s.landmarksEaten,
      rngState: s.rngState,
      mapSeed: s.mapSeed,
      mapVersion: s.mapVersion,
      lateWarned: s.lateWarned,
      lateSpawned: s.lateSpawned,
      holes: s.holes.map((h) => ({
        id: h.id,
        x: h.x,
        z: h.z,
        vx: h.vx,
        vz: h.vz,
        r: h.r,
        score: h.score,
        alive: h.alive,
        respawnAt: h.respawnAt,
        shieldUntil: h.shieldUntil,
        combo: h.combo,
        comboUntil: h.comboUntil,
        magnetUntil: h.magnetUntil,
        boostUntil: h.boostUntil,
        doubleUntil: h.doubleUntil,
        level: h.level,
      })),
      entities: this.layout.entityIds.map((id) => {
        const e = s.entities[id];
        return {
          id: e.id,
          active: e.active,
          x: e.x,
          z: e.z,
          rotY: e.rotY,
          respawnAt: Number.isFinite(e.respawnAt) ? e.respawnAt : -1,
          grabbed: e.grabbed,
          dist: e.dist,
          vx: e.vx,
          vz: e.vz,
          pedMode: e.pedMode,
          reactUntil: e.reactUntil,
          alertX: e.alertX,
          alertZ: e.alertZ,
        };
      }),
      pickups: this.layout.pickups.map((p) => {
        const ps = s.pickups[p.id];
        return { id: ps.id, active: ps.active, respawnAt: ps.respawnAt };
      }),
      result: s.result,
    };
  }
}

export { LANDMARK_IDS, VEHICLE_OR_PED_KINDS, surfaceY };
