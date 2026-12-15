import {
  AI_RESPAWN_DELAY,
  AI_RESPAWN_FACTOR,
  AI_SHIELD_TIME,
  BOOST_FACTOR,
  BOOST_DURATION,
  COMBO_WINDOW,
  DOUBLE_DURATION,
  EAT_RATIO,
  GOLD_RUSH_DURATION,
  GOLD_RUSH_START,
  HOLE_EAT_BASE_POINTS,
  HOLE_EAT_POINTS_CAP,
  HOLE_EAT_RATIO,
  HOLE_EAT_SCORE_PCT,
  HOLE_GROWTH_FACTOR,
  LEVELS,
  MAGNET_DURATION,
  MAGNET_RANGE_BASE,
  MAGNET_RANGE_PER_RADIUS,
  MAX_RADIUS,
  MIN_RADIUS,
  PICKUP_COLLECT_RADIUS,
  PICKUP_RESPAWN_DELAY,
  PLAYER_ACCEL,
  PLAYER_BASE_SPEED,
  PLAYER_DECEL,
  PLAYER_RADIUS_SPEED,
  PLAYER_RESPAWN_DELAY,
  PLAYER_RESPAWN_FACTOR,
  PLAYER_SHIELD_TIME,
  ROUND_DURATION,
  START_RADIUS,
  comboMultiplier,
  growthArea,
  levelForRadius,
} from './constants';
import {
  AI_SAFE_SPAWNS,
  ENTITY_DEFS,
  ENTITY_DEF_MAP,
  ENTITY_IDS,
  GOLD_IDS,
  HOLE_DEFS,
  LANDMARK_IDS,
  PICKUP_DEFS,
  PLAY_BOUNDS,
  PLAYER_SAFE_SPAWNS,
  initialEntityPose,
  sampleRoute,
  surfaceY,
} from './layout';
import type {
  AIState,
  EntityDef,
  EntityState,
  GameMode,
  HoleState,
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
const PICKUP_DURATIONS: Record<PickupType, number> = {
  magnet: MAGNET_DURATION,
  boost: BOOST_DURATION,
  double: DOUBLE_DURATION,
};

const HOLE_DEF_MAP = new Map(HOLE_DEFS.map((d) => [d.id, d]));
/** After eating a hole, an AI ignores that same prey for a while so respawns are not spawn-camped. */
const AI_PREY_COOLDOWN = 13;
const ROUTE_DEFS = ENTITY_DEFS.filter((d) => Boolean(d.routeId));
const VEHICLE_OR_PED_KINDS = new Set(['ped', 'car']);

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

function makeAI(def: (typeof HOLE_DEFS)[number]): AIState {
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
  };
}

/**
 * Deterministic local rule engine. It only consumes plain commands + dt and
 * produces data events. A future server can host this same class unchanged;
 * the client would then replace local stepping with snapshots.
 */
export class Simulation {
  state: SimState;
  private roundCounter = 0;
  private readonly routeDefs = ROUTE_DEFS;

  constructor(mode: GameMode = 'race', phase: SimPhase = 'playing') {
    this.state = this.makeRound(mode, phase);
  }

  reset(mode: GameMode, phase: SimPhase = 'playing'): void {
    this.state = this.makeRound(mode, phase);
  }

  private makeRound(mode: GameMode, phase: SimPhase): SimState {
    this.roundCounter += 1;
    const seed = (0x9e3779b9 ^ Math.imul(this.roundCounter, 0x85ebca6b) ^ (mode === 'race' ? 0x1234 : 0xabcd)) >>> 0;
    const entities: Record<string, EntityState> = {};
    for (const def of ENTITY_DEFS) {
      const pose = initialEntityPose(def);
      entities[def.id] = {
        id: def.id,
        active: def.kind !== 'gold',
        x: pose.x,
        z: pose.z,
        rotY: pose.rotY,
        respawnAt: 0,
        grabbed: false,
        bumpAt: 0,
        dist: def.routeId ? def.startDist ?? 0 : undefined,
        dir: 1,
      };
    }
    const holes: HoleState[] = HOLE_DEFS.map((d) => ({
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
    for (const p of PICKUP_DEFS) pickups[p.id] = { id: p.id, active: true, respawnAt: 0 };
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
    };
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
    for (const p of PICKUP_DEFS) {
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
      for (const id of GOLD_IDS) {
        const st = s.entities[id];
        const def = ENTITY_DEF_MAP[id];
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
      for (const id of GOLD_IDS) {
        const st = s.entities[id];
        if (st.respawnAt === 0) {
          st.active = false;
          st.grabbed = false;
        }
      }
      events.push({ type: 'goldRushEnd' });
    }

    // --- movement ----------------------------------------------------------
    this.advanceRoutes(dt);
    this.moveHuman(dt, commands.player, now);
    for (const h of s.holes) {
      if (h.ai) this.updateAI(h, dt, now);
    }
    for (const h of s.holes) {
      if (!h.alive) continue;
      h.x += h.vx * dt;
      h.z += h.vz * dt;
    }
    for (const h of s.holes) {
      if (!h.alive) continue;
      this.resolveEntityCollisions(h, now, events);
    }
    this.resolveHoleSeparation(now);
    this.checkAIStuck(now);
    this.applyMagnet(dt, now);

    // --- eating ------------------------------------------------------------
    const endedByLandmark = this.resolveEntityEating(now, events);
    if (endedByLandmark) {
      this.finalize('landmarks', now, events);
      return events;
    }
    this.resolveHoleEating(now, events);
    this.collectPickups(now, events);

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
    for (const def of this.routeDefs) {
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
    const base = HOLE_DEF_MAP.get(h.id)?.speed ?? 6.1;
    let speed = base + Math.min(h.r, MAX_RADIUS) * 0.28;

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
          const d = dist2D(h.x, h.z, o.x, o.z);
          if (d < threatRange(o) && d < closest) {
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

    // Think: choose food or a weaker hole to hunt.
    if (now >= ai.thinkAt) {
      ai.thinkAt = now + 0.3 + this.rand() * 0.24;
      let bestId: string | null = null;
      let bestValue = 0;
      const seekRange = 30 + h.r * 3.2;
      for (let i = 0; i < ENTITY_IDS.length; i++) {
        const id = ENTITY_IDS[i];
        const def = ENTITY_DEF_MAP[id];
        if (def.kind === 'landmark' && s.mode === 'landmark') continue;
        if (def.size > h.r * EAT_RATIO * 0.985) continue;
        const st = s.entities[id];
        if (!st.active) continue;
        const d = dist2D(st.x, st.z, h.x, h.z);
        if (d > seekRange) continue;
        let value = (def.score + def.size * 22) / (d + 5);
        if (d < h.r + 1.5) value *= 1.45;
        if (def.kind === 'gold') value *= 1.45;
        if (id === ai.targetId) value *= 1.12;
        if (value > bestValue) {
          bestValue = value;
          bestId = id;
        }
      }
      let chaseId: string | null = null;
      let chaseValue = 0;
      if (ai.aggression > 0.45) {
        for (const o of s.holes) {
          if (o === h || !o.alive || o.shieldUntil > now) continue;
          if (h.r < o.r * 1.2) continue;
          // Don't farm tiny, recently respawned holes: they get room to grow back.
          if (o.r < h.r * 0.32) continue;
          if (o.id === ai.lastPreyId && now - ai.lastPreyAt < AI_PREY_COOLDOWN) continue;
          const d = dist2D(h.x, h.z, o.x, o.z);
          if (d > 15 + h.r * 2.4) continue;
          let value = (280 + o.score * 0.2) / (d + 6);
          if (o.score > h.score * 1.2) value *= 1.25;
          if (o.id === ai.chaseId) value *= 1.1;
          if (value > chaseValue) {
            chaseValue = value;
            chaseId = o.id;
          }
        }
      }
      if (chaseId && chaseValue >= bestValue * 1.02) {
        ai.chaseId = chaseId;
        ai.targetId = null;
      } else if (bestId) {
        ai.targetId = bestId;
        ai.chaseId = null;
      } else {
        ai.targetId = null;
        ai.chaseId = null;
        if (dist2D(h.x, h.z, ai.wanderX, ai.wanderZ) < 3.5) {
          const p = this.randomPick(AI_SAFE_SPAWNS);
          ai.wanderX = p.x;
          ai.wanderZ = p.z;
        }
      }
    }

    // Validate chase target between think ticks.
    let chase: HoleState | null = ai.chaseId ? this.hole(ai.chaseId) ?? null : null;
    if (chase) {
      const d = dist2D(h.x, h.z, chase.x, chase.z);
      if (
        !chase.alive ||
        chase.shieldUntil > now ||
        h.r < chase.r * 1.16 ||
        d > 24 + h.r * 2.5
      ) {
        ai.chaseId = null;
        chase = null;
      }
    }
    if (!chase && ai.targetId) {
      const st = s.entities[ai.targetId];
      const def = ENTITY_DEF_MAP[ai.targetId];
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
    ai.pushing = hasDir;
    if (hasDir) {
      // A little steering noise keeps the opponents from looking robotic.
      const wob = Math.sin(now * 2.1 + h.x * 0.23) * 0.08;
      const nx = dx - dz * wob;
      const nz = dz + dx * wob;
      approach(h, nx * speed, nz * speed, 34 * dt);
    } else {
      approach(h, 0, 0, 40 * dt);
    }
  }

  private resolveEntityCollisions(h: HoleState, now: number, events: SimEvent[]): void {
    const s = this.state;
    h.x = clamp(h.x, PLAY_BOUNDS.minX, PLAY_BOUNDS.maxX);
    h.z = clamp(h.z, PLAY_BOUNDS.minZ, PLAY_BOUNDS.maxZ);
    for (let iter = 0; iter < 2; iter++) {
      for (let i = 0; i < ENTITY_IDS.length; i++) {
        const id = ENTITY_IDS[i];
        const def = ENTITY_DEF_MAP[id];
        if (!def.solidR) continue;
        if (def.size <= h.r * EAT_RATIO) continue;
        const st = s.entities[id];
        if (!st.active) continue;
        const dx = h.x - st.x;
        const dz = h.z - st.z;
        const minDist = def.solidR + h.r * 0.38;
        const d2 = dx * dx + dz * dz;
        if (d2 >= minDist * minDist) continue;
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
        const push = minDist - d;
        h.x += nx * push;
        h.z += nz * push;
        const vn = h.vx * nx + h.vz * nz;
        if (vn < 0) {
          h.vx -= vn * nx;
          h.vz -= vn * nz;
        }
        if (h.isHuman && now >= st.bumpAt) {
          st.bumpAt = now + 1.25;
          events.push({ type: 'tooBig', entityId: id, x: st.x, z: st.z });
        }
      }
      h.x = clamp(h.x, PLAY_BOUNDS.minX, PLAY_BOUNDS.maxX);
      h.z = clamp(h.z, PLAY_BOUNDS.minZ, PLAY_BOUNDS.maxZ);
    }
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
    for (const h of s.holes) {
      if (!h.ai || !h.alive) continue;
      const ai = h.ai;
      const actual = Math.hypot(h.vx, h.vz);
      const wanted = ai.pushing ? 1 : 0;
      if (wanted && actual < 1.1) ai.stuckTime += 1 / 60;
      else ai.stuckTime = Math.max(0, ai.stuckTime - 1 / 30);
      if (ai.stuckTime < 0.55) continue;
      // Slide sideways around the obstacle instead of grinding against it.
      let nx = 0;
      let nz = 0;
      let nearest = Infinity;
      for (const id of ENTITY_IDS) {
        const def = ENTITY_DEF_MAP[id];
        if (!def.solidR || def.size <= h.r * EAT_RATIO) continue;
        const st = s.entities[id];
        if (!st.active) continue;
        const dx = h.x - st.x;
        const dz = h.z - st.z;
        const d = Math.hypot(dx, dz);
        if (d < def.solidR + h.r * 0.38 + 1.2 && d < nearest) {
          nearest = d;
          nx = dx / (d || 1);
          nz = dz / (d || 1);
        }
      }
      if (nearest === Infinity) {
        const ang = this.rand() * Math.PI * 2;
        nx = Math.cos(ang);
        nz = Math.sin(ang);
      }
      const side = this.rand() < 0.5 ? 1 : -1;
      const tx = -nz * side;
      const tz = nx * side;
      ai.wanderX = clamp(h.x + tx * 11, PLAY_BOUNDS.minX + 2, PLAY_BOUNDS.maxX - 2);
      ai.wanderZ = clamp(h.z + tz * 11, PLAY_BOUNDS.minZ + 2, PLAY_BOUNDS.maxZ - 2);
      ai.targetId = null;
      ai.chaseId = null;
      ai.thinkAt = now + 0.3;
      ai.stuckTime = 0;
      h.vx = tx * 3.5;
      h.vz = tz * 3.5;
    }
  }

  private applyMagnet(dt: number, now: number): void {
    const s = this.state;
    const p = s.holes.find((h) => h.isHuman);
    if (!p || !p.alive || p.magnetUntil <= now) {
      if (p && p.magnetUntil <= now) {
        for (const id of ENTITY_IDS) {
          const st = s.entities[id];
          if (st.grabbed) st.grabbed = false;
        }
      }
      return;
    }
    const range = MAGNET_RANGE_BASE + p.r * MAGNET_RANGE_PER_RADIUS;
    for (let i = 0; i < ENTITY_IDS.length; i++) {
      const id = ENTITY_IDS[i];
      const def = ENTITY_DEF_MAP[id];
      if (def.size > p.r * EAT_RATIO) continue;
      const st = s.entities[id];
      if (!st.active) {
        if (st.grabbed) st.grabbed = false;
        continue;
      }
      const dx = p.x - st.x;
      const dz = p.z - st.z;
      const d = Math.hypot(dx, dz);
      if (d > range) {
        if (st.grabbed) st.grabbed = false;
        continue;
      }
      if (d < 0.02) continue;
      const pullSpeed = 10.5 + 15 * (1 - d / range) + p.r * 0.45;
      const step = Math.min(d, pullSpeed * dt);
      st.x += (dx / d) * step;
      st.z += (dz / d) * step;
      st.grabbed = true;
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
    for (const h of s.holes) {
      if (!h.alive) continue;
      for (let i = 0; i < ENTITY_IDS.length; i++) {
        const id = ENTITY_IDS[i];
        const def = ENTITY_DEF_MAP[id];
        if (def.kind === 'landmark' && !h.isHuman && s.mode === 'landmark') continue;
        if (def.size > h.r * EAT_RATIO) continue;
        const st = s.entities[id];
        if (!st.active) continue;
        const d = dist2D(st.x, st.z, h.x, h.z);
        if (d > h.r + def.size * 0.28) continue;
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
    }

    const basePoints = def.score;
    let multiplier: number;
    let combo = 0;
    if (h.isHuman) {
      combo = now <= h.comboUntil ? h.combo + 1 : 1;
      h.combo = combo;
      h.comboUntil = now + COMBO_WINDOW;
      multiplier =
        comboMultiplier(combo) *
        (h.doubleUntil > now ? 2 : 1) *
        (s.goldRushActive ? 2 : 1);
    } else {
      multiplier = s.goldRushActive ? 2 : 1;
    }
    const points = basePoints * multiplier;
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
    let multiplier: number;
    let combo = 0;
    if (eater.isHuman) {
      combo = now <= eater.comboUntil ? eater.combo + 1 : 1;
      eater.combo = combo;
      eater.comboUntil = now + COMBO_WINDOW;
      multiplier =
        comboMultiplier(combo) *
        (eater.doubleUntil > now ? 2 : 1) *
        (s.goldRushActive ? 2 : 1);
    } else {
      multiplier = s.goldRushActive ? 2 : 1;
    }
    const points = base * multiplier;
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
      const penalty = Math.min(victim.score, round10(victim.score * 0.2));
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
      const penalty = Math.min(victim.score, round10(victim.score * 0.12));
      victim.score = Math.max(0, victim.score - penalty);
      victim.r = Math.max(1.1, victim.r * AI_RESPAWN_FACTOR);
      const ai = victim.ai;
      if (ai) {
        ai.targetId = null;
        ai.chaseId = null;
        ai.threatId = null;
        ai.stuckTime = 0;
        ai.pushing = false;
      }
    }
  }

  private collectPickups(now: number, events: SimEvent[]): void {
    const s = this.state;
    const p = s.holes.find((h) => h.isHuman);
    if (!p || !p.alive) return;
    for (const def of PICKUP_DEFS) {
      const ps = s.pickups[def.id];
      if (!ps.active) continue;
      const d = dist2D(def.x, def.z, p.x, p.z);
      if (d > p.r + PICKUP_COLLECT_RADIUS) continue;
      ps.active = false;
      ps.respawnAt = now + PICKUP_RESPAWN_DELAY;
      const dur = PICKUP_DURATIONS[def.type];
      p[PICKUP_UNTIL[def.type]] = now + dur;
      events.push({
        type: 'pickup',
        holeId: p.id,
        pickupId: def.id,
        pickupType: def.type,
        x: def.x,
        z: def.z,
        duration: dur,
      });
    }
  }

  // -------------------------------------------------------------------------
  // Respawn & results
  // -------------------------------------------------------------------------

  private chooseSpawn(h: HoleState): { x: number; z: number } {
    const s = this.state;
    const points = h.isHuman ? PLAYER_SAFE_SPAWNS : AI_SAFE_SPAWNS;
    let best = points[0];
    let bestScore = -Infinity;
    for (const p of points) {
      let score = this.rand() * 2.2;
      for (const o of s.holes) {
        if (o === h || !o.alive) continue;
        const d = dist2D(p.x, p.z, o.x, o.z);
        const dangerous = o.r >= h.r * HOLE_EAT_RATIO * 0.98;
        score += Math.min(d, 46) * (dangerous ? 1 : 0.35);
        if (d < 4 + o.r * 0.55) score -= 60;
      }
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
      entities: ENTITY_IDS.map((id) => {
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
        };
      }),
      pickups: PICKUP_DEFS.map((p) => {
        const ps = s.pickups[p.id];
        return { id: ps.id, active: ps.active, respawnAt: ps.respawnAt };
      }),
      result: s.result,
    };
  }
}

export { LANDMARK_IDS, VEHICLE_OR_PED_KINDS, surfaceY };
