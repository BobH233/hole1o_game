import { EAT_RATIO } from './constants';
import type { EntityDef, EntityKind, MapLayout } from './types';

// ---------------------------------------------------------------------------
// Block-lot rebuilding (late-game city renewal).
//
// Ordinary swallowed buildings (house / building / tall) leave an empty lot.
// Every such lot has ONE statically defined replacement entity with a stable,
// independent ID (`rebuild_<sourceId>`), initially inactive. Once the original
// building has really been swallowed, its replacement becomes eligible after a
// cooldown, and during the mid/late-game window a dispersed, seeded-random batch
// is activated at the original footprint. Original landmarks / gold crates / late
// drops are never revived.
//
// The replacement definitions are deterministic from the map seed and the source
// building. Runtime checks use their own Mulberry32 stream, completely separate
// from SimState.rngState / Match.rngState.
//
// Single-player keeps the fixed plan (12s cooldown, max 3 active, batch 2, one
// cycle per lot, 35–85% window, 2s checks).
//
// Friend rooms (multiplayer Match) tune for sustained late-game large targets:
// - simultaneously active cap scales with room seats + actual consumption
//   (2p up to 7, 4p up to 11, 8p 16–18), per-check batch scales with seats/consumption;
// - window starts at 20% and runs until 1s before the end, checks every 1s so late
//   replacements actually land before the round freezes;
// - vacant lots rebuild faster the farther they are from every living hole
//   (far >=24u: 4–6s, mid 16–24u: 8–10s, near <16u continuously postponed while
//   the hard footprint/hole safety distance and ped/active-object checks stay intact);
//   far-tier lots are prioritized within each batch;
// - a lot can rebuild in finite multiple cycles (same static ID reactivated after
//   the rebuilt copy is swallowed: 2p 3, 3–4p 4, 5–6p 5, 7–8p 6); original source
//   must be swallowed first, and each rebuilt copy eaten re-enters cooldown;
// - towers (only eatable by sufficiently grown holes) are gated by an eatable hole,
//   capped to a share of active slots, and when none are active a legal ready tower
//   takes the first available slot before normal terrace filling.
// ---------------------------------------------------------------------------

/** Rebuild activity window as a fraction of the round duration (both modes share it). */
export const REBUILD_WINDOW_START_FRACTION = 0.35;
export const REBUILD_WINDOW_END_FRACTION = 0.85;

/** Seconds after the original building was swallowed before its lot may rebuild. */
export const REBUILD_COOLDOWN_SECONDS = 12;
/** Slow cadence (seconds): never scan candidates every frame. */
export const REBUILD_CHECK_INTERVAL_SECONDS = 2;
/** Small dispersed batch per check. */
export const REBUILD_MAX_PER_CHECK = 2;
/** Cap on simultaneously active rebuilt buildings (eaten ones free a slot, but their lot is spent). */
export const REBUILD_MAX_ACTIVE = 3;
/** Minimum center spacing between rebuilt buildings selected together or already active. */
export const REBUILD_MIN_SPACING = 14;

/** Keep newly spawned buildings clear of every living hole. */
export const REBUILD_HOLE_SAFE_BASE = 7.0;
export const REBUILD_HOLE_SAFE_PER_RADIUS = 1.4;
export const REBUILD_HOLE_SAFE_FOOTPRINT_FACTOR = 0.5;
/** Keep clear of active pedestrians / moving traffic / event objects and pickup pads. */
export const REBUILD_PED_CLEARANCE = 3.0;
export const REBUILD_MOVING_CAR_CLEARANCE = 2.4;
export const REBUILD_EVENT_CLEARANCE = 1.4;
export const REBUILD_PICKUP_CLEARANCE = 0.9;
/** An active static object dragged/placed into the vacant lot postpones the rebuild. */
export const REBUILD_ACTIVE_OVERLAP_MARGIN = 0.1;

/** Mid-tier replacement (catch-up food). */
export const REBUILD_TERRACE_SIZE_MIN = 2.35;
export const REBUILD_TERRACE_SIZE_MAX = 3.35;
export const REBUILD_TERRACE_HEIGHT_MIN = 6;
export const REBUILD_TERRACE_HEIGHT_MAX = 9;
export const REBUILD_TERRACE_SCORE_MIN = 340;
export const REBUILD_TERRACE_SCORE_MAX = 480;

/** Tall replacement: gate is above the 4.1 landmark threshold and below the 5.45 growth cap. */
export const REBUILD_TOWER_SIZE_MIN = 4.35;
export const REBUILD_TOWER_SIZE_MAX = 5.1;
export const REBUILD_TOWER_HEIGHT_MIN = 13;
export const REBUILD_TOWER_HEIGHT_MAX = 16;
export const REBUILD_TOWER_SCORE_MIN = 760;
export const REBUILD_TOWER_SCORE_MAX = 900;

export const REBUILD_ID_PREFIX = 'rebuild_';
export const REBUILD_TERRACE_VARIANT = 'renewal_terrace';
export const REBUILD_TOWER_VARIANT = 'renewal_tower';

const EPS = 1e-9;

/** Shared reject: only ordinary buildings can leave a rebuilable lot. */
export function isRebuildSourceDef(def: EntityDef): boolean {
  if (isRebuildDef(def)) return false;
  if (def.routeId) return false;
  return def.kind === 'house' || def.kind === 'building' || def.kind === 'tall';
}

export function isRebuildDef(def: EntityDef): boolean {
  return def.id.startsWith(REBUILD_ID_PREFIX);
}

export function isTowerRebuildDef(def: EntityDef): boolean {
  return def.kind === 'tall' && def.variant === REBUILD_TOWER_VARIANT;
}

export function rebuildSourceIdOf(def: EntityDef): string | null {
  return isRebuildDef(def) ? def.id.slice(REBUILD_ID_PREFIX.length) : null;
}

interface NaturalPalette {
  color: string;
  color2: string;
  accent: string;
}

const TERRACE_PALETTES: readonly NaturalPalette[] = [
  { color: '#ffd7b5', color2: '#e9856d', accent: '#3d9b9c' },
  { color: '#ffe6a6', color2: '#f2a65a', accent: '#4f8fc4' },
  { color: '#cfe9c8', color2: '#58b38a', accent: '#ffb65c' },
  { color: '#d9d4ff', color2: '#8b7de0', accent: '#ffd166' },
  { color: '#ffd9e2', color2: '#e86f96', accent: '#46b9c4' },
  { color: '#cfe8f7', color2: '#5c9ed6', accent: '#ff9d6b' },
];

const TOWER_PALETTES: readonly NaturalPalette[] = [
  { color: '#8fc7f2', color2: '#3f6c9e', accent: '#ffd166' },
  { color: '#f4b6cf', color2: '#a84e7a', accent: '#fff1c1' },
  { color: '#b8e3d5', color2: '#3d8f88', accent: '#ff9c6b' },
  { color: '#d6c9ff', color2: '#6555b8', accent: '#ffe066' },
  { color: '#ffd4a8', color2: '#c67645', accent: '#5ec7d1' },
];

function hashString(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function mulberryNext(state: { s: number }): number {
  let t = (state.s = (state.s + 0x6d2b79f5) >>> 0);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function makeRng(seed: number): () => number {
  const state = { s: seed >>> 0 || 0x1a2b3c4d };
  return () => mulberryNext(state);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function pointRectDist(px: number, pz: number, cx: number, cz: number, hx: number, hz: number): number {
  const dx = Math.max(Math.abs(px - cx) - hx, 0);
  const dz = Math.max(Math.abs(pz - cz) - hz, 0);
  return Math.hypot(dx, dz);
}

/** Stable, independent seed for this lot's replacement attributes. */
export function rebuildSlotSeed(mapSeed: number, sourceId: string): number {
  return ((mapSeed >>> 0) ^ Math.imul(hashString(sourceId), 0x9e3779b1) ^ 0x51f15e5d) >>> 0 || 0x2c1b3c6d;
}

/** Independent runtime RNG seed for batch scheduling (never touches the gameplay RNG). */
export function rebuildRuntimeSeed(mapSeed: number): number {
  return ((mapSeed >>> 0) ^ 0x6d2b79f5) >>> 0 || 0x3a5c7e91;
}

/** Mid/late-game rebuild window in simulation seconds (single-player baseline). */
export function rebuildWindow(duration: number): { start: number; end: number } {
  const safe = Number.isFinite(duration) && duration > 0 ? duration : 0;
  return {
    start: safe * REBUILD_WINDOW_START_FRACTION,
    end: safe * REBUILD_WINDOW_END_FRACTION,
  };
}

// ---------------------------------------------------------------------------
// Multiplayer (friend rooms) adaptive renewal parameters.
//
// Single-player keeps the original fixed plan above unchanged; friend rooms use
// a seat-count / actual-consumption scaled cap and batching, an earlier window
// that runs almost to the end, distance-tiered cooldown acceleration, and a
// finite multi-cycle rebuild per lot (same static ID reused after being eaten).
// ---------------------------------------------------------------------------

export type RebuildMode = 'single' | 'multiplayer';

/** Multiplayer rebuild window: starts earlier and runs until shortly before the final result. */
export const REBUILD_MP_WINDOW_START_FRACTION = 0.2;
export const REBUILD_MP_END_BEFORE_SECONDS = 1;
/** Multiplayer check cadence is shorter than the single-player 2s baseline so late fresh food returns promptly. */
export const REBUILD_MP_CHECK_INTERVAL_SECONDS = 1;

/**
 * Finite rebuild cycles per lot in friend rooms (first build + repeated rebuilds after repeated eats).
 * Larger rooms consume lots faster, so cycles scale with room size (2p3 / 3-4p4 / 5-6p5 / 7-8p6).
 */
export const REBUILD_MP_MAX_CYCLES = 6;

/** Multiplayer distance tiers from the lot center to the NEAREST living hole (including AI). */
export const REBUILD_MP_FAR_TIER_DISTANCE = 24;
export const REBUILD_MP_MID_TIER_DISTANCE = 16;
export const REBUILD_MP_FAR_COOLDOWN_MIN = 4;
export const REBUILD_MP_FAR_COOLDOWN_MAX = 6;
export const REBUILD_MP_MID_COOLDOWN_MIN = 8;
export const REBUILD_MP_MID_COOLDOWN_MAX = 10;

/** Concurrent active rebuilt buildings scale with room seats and actual consumption. */
export const REBUILD_MP_ACTIVE_PER_SEAT = 2;
export const REBUILD_MP_ACTIVE_MIN = 4;
export const REBUILD_MP_ACTIVE_MAX = 18;
export const REBUILD_MP_ACTIVE_CONSUME_BONUS_MAX = 3;
/** Per-check batch size scales with seats / consumption but stays bounded. */
export const REBUILD_MP_PER_CHECK_MIN = 2;
export const REBUILD_MP_PER_CHECK_MAX = 8;
/** Towers (only eatable by big holes) may occupy at most this fraction of active slots. */
export const REBUILD_MP_TOWER_ACTIVE_FRACTION = 0.35;
export const REBUILD_MP_TOWER_PER_CHECK_MAX = 2;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function mpMaxRebuildCycles(seatCount: number): number {
  const seats = clamp(Math.round(Number.isFinite(seatCount) ? seatCount : 2), 2, 8);
  if (seats >= 7) return 6;
  if (seats >= 5) return 5;
  if (seats >= 3) return 4;
  return 3;
}

export function mpRebuildWindow(duration: number): { start: number; end: number } {
  const safe = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const start = safe * REBUILD_MP_WINDOW_START_FRACTION;
  const end = Math.max(start, safe - REBUILD_MP_END_BEFORE_SECONDS);
  return { start, end };
}

export function mpRebuildActiveCap(seatCount: number, consumedCount: number): number {
  const seats = clamp(Math.round(Number.isFinite(seatCount) ? seatCount : 2), 2, 8);
  const base = clamp(seats * REBUILD_MP_ACTIVE_PER_SEAT, REBUILD_MP_ACTIVE_MIN, REBUILD_MP_ACTIVE_MAX);
  const bonus = Math.min(
    REBUILD_MP_ACTIVE_CONSUME_BONUS_MAX,
    Math.floor(Math.max(0, consumedCount) / Math.max(4, seats)),
  );
  return clamp(base + bonus, REBUILD_MP_ACTIVE_MIN, REBUILD_MP_ACTIVE_MAX);
}

export function mpRebuildMaxPerCheck(seatCount: number, consumedCount: number): number {
  const seats = clamp(Math.round(Number.isFinite(seatCount) ? seatCount : 2), 2, 8);
  const base = Math.max(REBUILD_MP_PER_CHECK_MIN, Math.ceil(seats * 0.75));
  const bonus = Math.min(2, Math.floor(Math.max(0, consumedCount) / Math.max(8, seats * 2)));
  return clamp(base + bonus, REBUILD_MP_PER_CHECK_MIN, REBUILD_MP_PER_CHECK_MAX);
}

export function mpRebuildTowerActiveCap(activeCap: number): number {
  return Math.max(1, Math.floor(activeCap * REBUILD_MP_TOWER_ACTIVE_FRACTION));
}

/** Deterministic tier cooldown (seconds) for a lot cycle; far lots return faster (4–6s vs 8–10s). */
export function mpRebuildDelay(sourceId: string, cycle: number, farTier: boolean): number {
  const min = farTier ? REBUILD_MP_FAR_COOLDOWN_MIN : REBUILD_MP_MID_COOLDOWN_MIN;
  const max = farTier ? REBUILD_MP_FAR_COOLDOWN_MAX : REBUILD_MP_MID_COOLDOWN_MAX;
  const h = hashString(`${sourceId}:${cycle}:${farTier ? 'F' : 'M'}`);
  return min + (h % (max - min + 1));
}

/**
 * Build one inactive replacement definition per ordinary building in `entities`.
 * Positions and footprints (`w` / `d`) are copied from the original lot, never
 * enlarged; names/IDs are independent and deterministic.
 */
export function createRebuildDefs(entities: readonly EntityDef[], mapSeed: number): EntityDef[] {
  const out: EntityDef[] = [];
  for (const source of entities) {
    if (!isRebuildSourceDef(source)) continue;
    const rng = makeRng(rebuildSlotSeed(mapSeed, source.id));
    const tower = source.kind === 'tall';
    const kind: EntityKind = tower ? 'tall' : 'building';
    const variant = tower ? REBUILD_TOWER_VARIANT : REBUILD_TERRACE_VARIANT;
    const size = tower
      ? lerp(REBUILD_TOWER_SIZE_MIN, REBUILD_TOWER_SIZE_MAX, rng())
      : lerp(REBUILD_TERRACE_SIZE_MIN, REBUILD_TERRACE_SIZE_MAX, rng());
    const height = tower
      ? lerp(REBUILD_TOWER_HEIGHT_MIN, REBUILD_TOWER_HEIGHT_MAX, rng())
      : lerp(REBUILD_TERRACE_HEIGHT_MIN, REBUILD_TERRACE_HEIGHT_MAX, rng());
    const score = Math.round(
      tower
        ? lerp(REBUILD_TOWER_SCORE_MIN, REBUILD_TOWER_SCORE_MAX, rng())
        : lerp(REBUILD_TERRACE_SCORE_MIN, REBUILD_TERRACE_SCORE_MAX, rng()),
    );
    const palettes = tower ? TOWER_PALETTES : TERRACE_PALETTES;
    const pal = palettes[Math.floor(rng() * palettes.length) % palettes.length];
    const w = source.w ?? 4;
    const d = source.d ?? 4;
    out.push({
      id: `${REBUILD_ID_PREFIX}${source.id}`,
      kind,
      variant,
      x: source.x,
      z: source.z,
      rotY: source.rotY,
      size,
      score,
      solidR: Math.min(w, d) * 0.43,
      baseY: source.baseY,
      color: pal.color,
      color2: pal.color2,
      accent: pal.accent,
      w,
      d,
      h: height,
    });
  }
  return out;
}

/** Return a new MapLayout with all rebuild definitions appended (never mutates the input map). */
export function withRebuildDefs(layout: MapLayout, mapSeed = layout.mapSeed): MapLayout {
  const baseEntities = layout.entities.filter((def) => !isRebuildDef(def));
  const defs = createRebuildDefs(baseEntities, mapSeed);
  if (defs.length === 0) return layout;
  const entities = [...baseEntities, ...defs];
  const entityMap: Record<string, EntityDef> = { ...layout.entityMap };
  for (const def of defs) entityMap[def.id] = def;
  return {
    ...layout,
    entities,
    entityMap,
    entityIds: entities.map((def) => def.id),
  };
}

/** Strip rebuild entities again (keeps the original generated-map fingerprint / validation view). */
export function withoutRebuildDefs(layout: MapLayout): MapLayout {
  if (!layout.entities.some(isRebuildDef)) return layout;
  const entities = layout.entities.filter((def) => !isRebuildDef(def));
  const entityMap: Record<string, EntityDef> = {};
  for (const def of entities) entityMap[def.id] = def;
  return {
    ...layout,
    entities,
    entityMap,
    entityIds: entities.map((def) => def.id),
  };
}

export interface RebuildLayoutInput {
  entities: readonly EntityDef[];
  pickups: readonly { id: string; x: number; z: number }[];
}

export interface RebuildHoleView {
  alive: boolean;
  x: number;
  z: number;
  r: number;
}

export interface RebuildEntityView {
  active: boolean;
  x: number;
  z: number;
}

export interface RebuildStepView {
  now: number;
  duration: number;
  holes: readonly RebuildHoleView[];
  entities: Readonly<Record<string, RebuildEntityView | undefined>>;
  pickups: Readonly<Record<string, { active: boolean } | undefined>>;
}

export interface RebuildActivation {
  id: string;
  x: number;
  z: number;
  rotY: number;
  kind: EntityKind;
  variant: string;
}

export interface RebuildStats {
  mode: RebuildMode;
  slots: number;
  terraceSlots: number;
  towerSlots: number;
  /** Unique original lots whose source building was swallowed at least once. */
  eatenSources: number;
  /** Actual vacancy events (source or rebuilt building swallowed), drives multiplayer scaling. */
  consumedTotal: number;
  /** Actual activation count across all cycles/lots (not unique lots). */
  rebuiltTotal: number;
  activeRebuilt: number;
  terraceRebuiltTotal: number;
  towerRebuiltTotal: number;
  pendingReady: number;
  windowStart: number;
  windowEnd: number;
  cooldownSeconds: number;
  maxCyclesPerSlot: number;
  maxActive: number;
  maxPerCheck: number;
  towerActiveCap: number;
}

export interface RebuildingOptions {
  /** Default single-player baseline (fixed plan, one rebuild per lot). */
  mode?: RebuildMode;
  /** Room seat count (2..8) used by multiplayer dynamic caps/batches. */
  seatCount?: number;
}

interface RebuildSlot {
  index: number;
  sourceId: string;
  def: EntityDef;
  tower: boolean;
  sourceEaten: boolean;
  /** Awaiting the next rebuild activation (source or previous rebuilt copy was swallowed). */
  waiting: boolean;
  vacantAt: number;
  /** Single-player fixed cooldown deadline (multiplayer uses distance-tiered vacantAt). */
  readyAt: number;
  rebuiltAt: number;
  /** Number of activations (rebuild cycles) already performed for this lot. */
  cycles: number;
}

interface ActiveObstacles {
  peds: Array<{ x: number; z: number }>;
  movingCars: Array<{ x: number; z: number }>;
  events: Array<{ x: number; z: number }>;
  generic: Array<{ x: number; z: number }>;
  activePickups: Array<{ x: number; z: number }>;
  activeRebuilt: EntityDef[];
}

export class RebuildingSystem {
  private readonly defs: readonly EntityDef[];
  private readonly pickups: readonly { id: string; x: number; z: number }[];
  private readonly slots: RebuildSlot[] = [];
  private readonly sourceIndex = new Map<string, number>();
  private readonly rebuildIndex = new Map<string, number>();
  private readonly mode: RebuildMode;
  private readonly seatCount: number;
  private readonly maxCyclesPerSlot: number;
  private rngState: number;
  private nextCheckAt = Number.NEGATIVE_INFINITY;
  private rebuiltTotal = 0;
  private terraceRebuiltTotal = 0;
  private towerRebuiltTotal = 0;
  private consumedTotal = 0;

  constructor(layout: RebuildLayoutInput, mapSeed: number, options: RebuildingOptions = {}) {
    this.mode = options.mode ?? 'single';
    this.seatCount = clamp(Math.round(options.seatCount ?? 2), 2, 8);
    this.maxCyclesPerSlot = this.mode === 'multiplayer' ? mpMaxRebuildCycles(this.seatCount) : 1;
    this.defs = layout.entities;
    this.pickups = layout.pickups;
    const byId = new Map<string, EntityDef>();
    for (const def of layout.entities) byId.set(def.id, def);
    for (const def of layout.entities) {
      if (!isRebuildDef(def)) continue;
      const sourceId = rebuildSourceIdOf(def);
      if (!sourceId || !byId.has(sourceId)) continue;
      const idx = this.slots.length;
      const slot: RebuildSlot = {
        index: idx,
        sourceId,
        def,
        tower: isTowerRebuildDef(def),
        sourceEaten: false,
        waiting: false,
        vacantAt: 0,
        readyAt: Number.POSITIVE_INFINITY,
        rebuiltAt: 0,
        cycles: 0,
      };
      this.sourceIndex.set(sourceId, idx);
      this.rebuildIndex.set(def.id, idx);
      this.slots.push(slot);
    }
    this.rngState = rebuildRuntimeSeed(mapSeed);
  }

  /**
   * Record that an ordinary building was actually swallowed.
   * - Original source IDs start the first rebuild cycle.
   * - In multiplayer only, a swallowed rebuilt copy starts a fresh cooldown for the same lot
   *   (same static ID will be reactivated later, up to maxCyclesPerSlot).
   */
  onBuildingEaten(id: string, now: number): boolean {
    const srcIdx = this.sourceIndex.get(id);
    if (srcIdx !== undefined) {
      const slot = this.slots[srcIdx];
      if (slot.sourceEaten || slot.waiting) return false;
      slot.sourceEaten = true;
      slot.waiting = true;
      slot.vacantAt = now;
      slot.readyAt = this.mode === 'single' ? now + REBUILD_COOLDOWN_SECONDS : Number.POSITIVE_INFINITY;
      this.consumedTotal += 1;
      return true;
    }
    if (this.mode !== 'multiplayer') return false;
    const rIdx = this.rebuildIndex.get(id);
    if (rIdx === undefined) return false;
    const slot = this.slots[rIdx];
    if (!slot.sourceEaten || slot.waiting || slot.cycles >= this.maxCyclesPerSlot) return false;
    slot.waiting = true;
    slot.vacantAt = now;
    slot.readyAt = Number.POSITIVE_INFINITY;
    this.consumedTotal += 1;
    return true;
  }

  private nextRand(): number {
    let t = (this.rngState = (this.rngState + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  private collectObstacles(view: RebuildStepView): ActiveObstacles {
    const out: ActiveObstacles = {
      peds: [],
      movingCars: [],
      events: [],
      generic: [],
      activePickups: [],
      activeRebuilt: [],
    };
    for (const def of this.defs) {
      const st = view.entities[def.id];
      if (!st?.active) continue;
      if (isRebuildDef(def)) {
        out.activeRebuilt.push(def);
        continue;
      }
      const pos = { x: st.x, z: st.z };
      if (def.kind === 'ped') out.peds.push(pos);
      else if (def.kind === 'car' && def.routeId) out.movingCars.push(pos);
      else if (def.kind === 'gold' || def.kind === 'cargo' || def.kind === 'drop') out.events.push(pos);
      else out.generic.push(pos);
    }
    for (const p of this.pickups) {
      if (view.pickups[p.id]?.active) out.activePickups.push({ x: p.x, z: p.z });
    }
    return out;
  }

  private towerEatable(def: EntityDef, holes: readonly RebuildHoleView[]): boolean {
    for (const h of holes) {
      if (h.alive && def.size <= h.r * EAT_RATIO + EPS) return true;
    }
    return false;
  }

  private nearestLivingHoleDistance(def: EntityDef, holes: readonly RebuildHoleView[]): number {
    let nearest = Number.POSITIVE_INFINITY;
    for (const h of holes) {
      if (!h.alive) continue;
      const d = Math.hypot(h.x - def.x, h.z - def.z);
      if (d < nearest) nearest = d;
    }
    return nearest;
  }

  private siteClear(slot: RebuildSlot, view: RebuildStepView, obs: ActiveObstacles): boolean {
    const def = slot.def;
    const cx = def.x;
    const cz = def.z;
    const w = def.w ?? 4;
    const d = def.d ?? 4;
    const hx = w / 2;
    const hz = d / 2;
    const footprint = Math.max(hx, hz);

    // Any living hole near the lot postpones this rebuild (hard safety distance, AI included).
    for (const h of view.holes) {
      if (!h.alive) continue;
      const safe = REBUILD_HOLE_SAFE_BASE + h.r * REBUILD_HOLE_SAFE_PER_RADIUS + footprint * REBUILD_HOLE_SAFE_FOOTPRINT_FACTOR;
      const dx = h.x - cx;
      const dz = h.z - cz;
      if (Math.abs(dx) > safe || Math.abs(dz) > safe) continue;
      if (dx * dx + dz * dz < safe * safe) return false;
    }

    // Active pedestrians and moving traffic: keep a wide berth around the new footprint.
    for (const p of obs.peds) {
      if (pointRectDist(p.x, p.z, cx, cz, hx, hz) < REBUILD_PED_CLEARANCE) return false;
    }
    for (const p of obs.movingCars) {
      if (pointRectDist(p.x, p.z, cx, cz, hx, hz) < REBUILD_MOVING_CAR_CLEARANCE) return false;
    }
    // Active event objects / pickup pads.
    for (const p of obs.events) {
      if (pointRectDist(p.x, p.z, cx, cz, hx, hz) < REBUILD_EVENT_CLEARANCE) return false;
    }
    for (const p of obs.activePickups) {
      if (pointRectDist(p.x, p.z, cx, cz, hx, hz) < REBUILD_PICKUP_CLEARANCE) return false;
    }
    // Any other active static object that overlaps (or was dragged into) the vacant footprint.
    for (const p of obs.generic) {
      if (pointRectDist(p.x, p.z, cx, cz, hx, hz) < REBUILD_ACTIVE_OVERLAP_MARGIN) return false;
    }
    // Dispersed batches: keep clear of already active rebuilt buildings too.
    for (const other of obs.activeRebuilt) {
      if (other.id === def.id) continue;
      if (Math.hypot(other.x - cx, other.z - cz) < REBUILD_MIN_SPACING) return false;
    }
    return true;
  }

  /**
   * Slow-tick rebuild pass. Returns activations whose state the caller must set
   * active=true at their home coordinates (x/z/rotY from the returned entries).
   */
  step(view: RebuildStepView): RebuildActivation[] {
    if (this.slots.length === 0) return [];
    const isMulti = this.mode === 'multiplayer';
    const { start, end } = isMulti ? mpRebuildWindow(view.duration) : rebuildWindow(view.duration);
    const now = view.now;
    const endReached = isMulti ? now > end + EPS : now + EPS >= end;
    if (now + EPS < start || endReached) return [];
    if (this.nextCheckAt < start - EPS) this.nextCheckAt = start;
    if (now + EPS < this.nextCheckAt) return [];
    const interval = isMulti ? REBUILD_MP_CHECK_INTERVAL_SECONDS : REBUILD_CHECK_INTERVAL_SECONDS;
    const stepIndex = Math.floor((now - start + EPS) / interval);
    this.nextCheckAt = start + (stepIndex + 1) * interval;

    const activeCap = isMulti ? mpRebuildActiveCap(this.seatCount, this.consumedTotal) : REBUILD_MAX_ACTIVE;
    const perCheck = isMulti ? mpRebuildMaxPerCheck(this.seatCount, this.consumedTotal) : REBUILD_MAX_PER_CHECK;
    let activeRebuilt = 0;
    let activeTowers = 0;
    for (const slot of this.slots) {
      if (slot.cycles > 0 && view.entities[slot.def.id]?.active) {
        activeRebuilt += 1;
        if (slot.tower) activeTowers += 1;
      }
    }
    const room = Math.min(perCheck, activeCap - activeRebuilt);
    if (room <= 0) return [];

    const obs = this.collectObstacles(view);
    interface Candidate {
      slot: RebuildSlot;
      tier: number;
    }
    const candidates: Candidate[] = [];
    for (const slot of this.slots) {
      if (!slot.sourceEaten || !slot.waiting || slot.cycles >= this.maxCyclesPerSlot) continue;
      if (view.entities[slot.def.id]?.active) continue;
      const sourceState = view.entities[slot.sourceId];
      if (sourceState?.active) continue;
      if (slot.tower && !this.towerEatable(slot.def, view.holes)) continue;
      if (!this.siteClear(slot, view, obs)) continue;
      if (!isMulti) {
        if (slot.readyAt > now + EPS) continue;
        candidates.push({ slot, tier: 0 });
      } else {
        const nearest = this.nearestLivingHoleDistance(slot.def, view.holes);
        // Near lots remain postponed until every living hole is farther than the mid tier.
        if (nearest < REBUILD_MP_MID_TIER_DISTANCE) continue;
        const farTier = nearest >= REBUILD_MP_FAR_TIER_DISTANCE;
        const delay = mpRebuildDelay(slot.sourceId, slot.cycles, farTier);
        if (now - slot.vacantAt + EPS < delay) continue;
        candidates.push({ slot, tier: farTier ? 0 : 1 });
      }
    }
    if (candidates.length === 0) return [];

    // Seeded random order (Fisher–Yates); multiplayer then prioritizes farther (far tier) lots first.
    for (let i = candidates.length - 1; i > 0; i--) {
      const j = Math.floor(this.nextRand() * (i + 1)) % (i + 1);
      const tmp = candidates[i];
      candidates[i] = candidates[j];
      candidates[j] = tmp;
    }
    if (isMulti) candidates.sort((a, b) => a.tier - b.tier);

    const towerActiveCap = isMulti ? mpRebuildTowerActiveCap(activeCap) : Number.POSITIVE_INFINITY;
    const towerBatchCap = isMulti
      ? Math.max(1, Math.min(REBUILD_MP_TOWER_PER_CHECK_MAX, Math.ceil(perCheck / 3)))
      : Number.POSITIVE_INFINITY;
    const picked: RebuildSlot[] = [];
    const pickedSet = new Set<RebuildSlot>();
    let pickedTowers = 0;
    const towerAllowed = (): boolean =>
      !isMulti || (pickedTowers < towerBatchCap && activeTowers + pickedTowers < towerActiveCap);

    // Multiplayer: if no tower is active and a legal ready tower exists, reserve the first
    // available slot for one (far-tier preferred), then fill remaining slots normally.
    if (isMulti && activeTowers === 0 && room > 0 && towerAllowed()) {
      const forced = candidates.find((c) => c.slot.tower && c.tier === 0) ?? candidates.find((c) => c.slot.tower);
      if (forced) {
        picked.push(forced.slot);
        pickedSet.add(forced.slot);
        pickedTowers += 1;
      }
    }

    for (const cand of candidates) {
      if (picked.length >= room) break;
      const slot = cand.slot;
      if (pickedSet.has(slot)) continue;
      if (slot.tower && !towerAllowed()) continue;
      const def = slot.def;
      let tooClose = false;
      for (const p of picked) {
        if (Math.hypot(p.def.x - def.x, p.def.z - def.z) < REBUILD_MIN_SPACING) {
          tooClose = true;
          break;
        }
      }
      if (tooClose) continue;
      picked.push(slot);
      pickedSet.add(slot);
      if (slot.tower) pickedTowers += 1;
    }
    if (picked.length === 0) return [];

    const activations: RebuildActivation[] = [];
    for (const slot of picked) {
      slot.cycles += 1;
      slot.waiting = false;
      slot.rebuiltAt = now;
      slot.readyAt = Number.POSITIVE_INFINITY;
      this.rebuiltTotal += 1;
      if (slot.tower) this.towerRebuiltTotal += 1;
      else this.terraceRebuiltTotal += 1;
      activations.push({
        id: slot.def.id,
        x: slot.def.x,
        z: slot.def.z,
        rotY: slot.def.rotY,
        kind: slot.def.kind,
        variant: slot.def.variant,
      });
    }
    return activations;
  }

  stats(view: Pick<RebuildStepView, 'now' | 'duration' | 'entities'>): RebuildStats {
    const isMulti = this.mode === 'multiplayer';
    const { start, end } = isMulti ? mpRebuildWindow(view.duration) : rebuildWindow(view.duration);
    const activeCap = isMulti ? mpRebuildActiveCap(this.seatCount, this.consumedTotal) : REBUILD_MAX_ACTIVE;
    const perCheck = isMulti ? mpRebuildMaxPerCheck(this.seatCount, this.consumedTotal) : REBUILD_MAX_PER_CHECK;
    let eatenSources = 0;
    let activeRebuilt = 0;
    let pendingReady = 0;
    let towerSlots = 0;
    for (const slot of this.slots) {
      if (slot.tower) towerSlots += 1;
      if (slot.sourceEaten) eatenSources += 1;
      if (slot.cycles > 0 && view.entities[slot.def.id]?.active) activeRebuilt += 1;
      if (isMulti) {
        if (slot.sourceEaten && slot.waiting && slot.cycles < this.maxCyclesPerSlot) pendingReady += 1;
      } else if (
        slot.sourceEaten &&
        slot.waiting &&
        slot.cycles < this.maxCyclesPerSlot &&
        slot.readyAt <= view.now + EPS &&
        slot.readyAt <= end + EPS
      ) {
        pendingReady += 1;
      }
    }
    return {
      mode: this.mode,
      slots: this.slots.length,
      terraceSlots: this.slots.length - towerSlots,
      towerSlots,
      eatenSources,
      consumedTotal: this.consumedTotal,
      rebuiltTotal: this.rebuiltTotal,
      activeRebuilt,
      terraceRebuiltTotal: this.terraceRebuiltTotal,
      towerRebuiltTotal: this.towerRebuiltTotal,
      pendingReady,
      windowStart: start,
      windowEnd: end,
      cooldownSeconds: isMulti ? 0 : REBUILD_COOLDOWN_SECONDS,
      maxCyclesPerSlot: this.maxCyclesPerSlot,
      maxActive: activeCap,
      maxPerCheck: perCheck,
      towerActiveCap: isMulti ? mpRebuildTowerActiveCap(activeCap) : Math.max(1, this.slots.length),
    };
  }
}
