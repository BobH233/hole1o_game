import { PLAY_BOUNDS, pointInBlock } from './layout';
import { isSmallDecorVariant } from './smallProps';
import type { EntityDef, MapLayout, SimState } from './types';

// ---------------------------------------------------------------------------
// Single-player resource renewal.
//
// Only low-value ordinary street props (kind === 'prop', size <= 0.92, low score)
// that were actually swallowed are gradually restored at their original home
// coordinates. The mechanism has its own deterministic PRNG (never touches
// SimState.rngState), runs on a slow simulation-clock cadence, restores small
// dispersed batches where local density is depleted, avoids every living hole /
// the player, and is capped per round. Large objectives, landmarks, pickups,
// pedestrians, vehicles and route entities are never renewed here.
// ---------------------------------------------------------------------------

export const RENEWAL_ELIGIBLE_MAX_SIZE = 0.92;
export const RENEWAL_ELIGIBLE_MAX_SCORE = 30;

/** Delay range (simulation seconds) after a prop is swallowed before it may return. */
export const RENEWAL_DELAY_MIN = 20;
export const RENEWAL_DELAY_MAX = 26;

/** Slow cadence: never scan candidates every frame. */
export const RENEWAL_CHECK_INTERVAL = 4;
/** Small batch per check, spread across distinct districts. */
export const RENEWAL_MAX_PER_CHECK = 2;
/** Minimum gap between two replenishments in the same block/local district. */
export const RENEWAL_PER_DISTRICT_INTERVAL = 8;
/** Cap on total replenishments in one round (fraction of renewable props, floor 12). */
export const RENEWAL_MAX_PER_ROUND_RATIO = 0.3;

/** Keep restored props well away from every living hole and from the player. */
export const RENEWAL_SAFE_BASE = 9.5;
export const RENEWAL_SAFE_PER_RADIUS = 1.6;
export const RENEWAL_SAFE_PLAYER_EXTRA = 1.5;
/** Two props restored in the same batch must not clump together. */
const RENEWAL_MIN_BATCH_SPACING = 8;
/** Local neighbourhood used for density demand. */
const RENEWAL_LOCAL_RADIUS = 11;
const RENEWAL_LOCAL_TARGET = 3;

const NON_RENEWABLE_VARIANT = /pond|fountain|stall|cart|sandcastle|landmark|drop|cargo|gold/i;

/**
 * True only for ordinary low-score small props. Bigger street furniture,
 * carts/stalls, water features and event/late-game objects are excluded even
 * if a future map adds one with an unexpected size.
 */
export function isRenewableProp(def: EntityDef): boolean {
  return (
    def.kind === 'prop' &&
    !def.routeId &&
    def.size <= RENEWAL_ELIGIBLE_MAX_SIZE + 1e-9 &&
    def.score <= RENEWAL_ELIGIBLE_MAX_SCORE &&
    !NON_RENEWABLE_VARIANT.test(def.variant) &&
    !isSmallDecorVariant(def.variant)
  );
}

/** Stable district key: real block ID when inside a block, otherwise a coarse outer cell. */
export function renewalDistrictOf(x: number, z: number): string {
  const block = pointInBlock(x, z);
  if (block) return `block:${block.id}`;
  if (x >= 68.6) return 'coast:beach';
  if (x >= 58.4) return 'coast:boardwalk';
  const gx = Math.floor((x - PLAY_BOUNDS.minX) / 20);
  const gz = Math.floor((z - PLAY_BOUNDS.minZ) / 22);
  return `outer:${gx}:${gz}`;
}

interface PropTrack {
  def: EntityDef;
  district: string;
  /** Sim time after which this eaten prop is eligible again; Infinity while active/never eaten. */
  readyAt: number;
  /** Last time it was eaten (for diagnostics). */
  eatenAt: number;
  /** Last time it was restored by this system (0 if never). */
  lastRenewAt: number;
  renewCount: number;
  neighbors: number[];
}

export interface RenewalStats {
  eligible: number;
  renewedTotal: number;
  maxPerRound: number;
  pending: number;
}

export class RenewalSystem {
  private readonly tracks: PropTrack[] = [];
  private readonly byId = new Map<string, PropTrack>();
  private readonly districtTotal = new Map<string, number>();
  private readonly districtLastRenewAt = new Map<string, number>();
  private readonly maxPerRound: number;
  private renewedTotal = 0;
  private nextCheckAt = RENEWAL_CHECK_INTERVAL;
  /** Independent Mulberry32 stream, completely separate from SimState.rngState. */
  private rngState: number;

  constructor(layout: MapLayout, seed: number) {
    this.rngState = (seed ^ 0x6a09e667) >>> 0 || 0x1a2b3c4d;
    for (const def of layout.entities) {
      if (!isRenewableProp(def)) continue;
      const district = renewalDistrictOf(def.x, def.z);
      const track: PropTrack = {
        def,
        district,
        readyAt: Infinity,
        eatenAt: 0,
        lastRenewAt: 0,
        renewCount: 0,
        neighbors: [],
      };
      this.tracks.push(track);
      this.byId.set(def.id, track);
      this.districtTotal.set(district, (this.districtTotal.get(district) ?? 0) + 1);
    }
    // Precompute local neighbours once; checks stay cheap even with denser future maps.
    const r2 = RENEWAL_LOCAL_RADIUS * RENEWAL_LOCAL_RADIUS;
    for (let i = 0; i < this.tracks.length; i++) {
      const a = this.tracks[i];
      for (let j = 0; j < this.tracks.length; j++) {
        if (i === j) continue;
        const b = this.tracks[j];
        const dx = a.def.x - b.def.x;
        const dz = a.def.z - b.def.z;
        if (dx * dx + dz * dz <= r2) a.neighbors.push(j);
      }
    }
    this.maxPerRound = Math.max(12, Math.floor(this.tracks.length * RENEWAL_MAX_PER_ROUND_RATIO));
  }

  private rand(): number {
    let t = (this.rngState = (this.rngState + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Record that a renewable prop was swallowed. Uses only the separate renewal RNG. */
  onPropEaten(def: EntityDef, now: number): void {
    const track = this.byId.get(def.id);
    if (!track) return;
    let delay = RENEWAL_DELAY_MIN + this.rand() * (RENEWAL_DELAY_MAX - RENEWAL_DELAY_MIN);
    // Anti-camping: if the same prop was swallowed almost immediately after its last
    // restoration, give the site a longer rest so a parked hole cannot farm the timer.
    if (track.lastRenewAt > 0 && now - track.lastRenewAt < 8) delay += 12;
    track.eatenAt = now;
    track.readyAt = now + delay;
  }

  private safeAt(x: number, z: number, state: SimState): boolean {
    for (const h of state.holes) {
      // Do not restore under any living hole; also keep clear of the player while dead.
      if (!h.alive && !h.isHuman) continue;
      const safeR =
        RENEWAL_SAFE_BASE +
        h.r * RENEWAL_SAFE_PER_RADIUS +
        (h.isHuman ? RENEWAL_SAFE_PLAYER_EXTRA : 0);
      const dx = x - h.x;
      const dz = z - h.z;
      if (dx * dx + dz * dz < safeR * safeR) return false;
    }
    return true;
  }

  /**
   * Slow-tick renewal pass. Returns the IDs restored on this check (state already
   * points them back at their original home coordinates).
   */
  step(now: number, state: SimState): string[] {
    if (this.tracks.length === 0) return [];
    if (now < this.nextCheckAt) return [];
    this.nextCheckAt = now + RENEWAL_CHECK_INTERVAL;
    if (this.renewedTotal >= this.maxPerRound) return [];

    const active: boolean[] = new Array(this.tracks.length);
    const districtActive = new Map<string, number>();
    for (let i = 0; i < this.tracks.length; i++) {
      const track = this.tracks[i];
      const isActive = Boolean(state.entities[track.def.id]?.active);
      active[i] = isActive;
      if (isActive) {
        districtActive.set(track.district, (districtActive.get(track.district) ?? 0) + 1);
      }
    }

    const candidates: Array<{ index: number; track: PropTrack; priority: number }> = [];
    for (let i = 0; i < this.tracks.length; i++) {
      const track = this.tracks[i];
      if (active[i]) continue;
      if (!Number.isFinite(track.readyAt) || track.readyAt > now) continue;
      const st = state.entities[track.def.id];
      if (!st || st.grabbed) continue;
      if (!this.safeAt(track.def.x, track.def.z, state)) continue;
      const lastDistrict = this.districtLastRenewAt.get(track.district) ?? -Infinity;
      if (now - lastDistrict < RENEWAL_PER_DISTRICT_INTERVAL) continue;

      let localActive = 0;
      for (const ni of track.neighbors) if (active[ni]) localActive += 1;
      const total = this.districtTotal.get(track.district) ?? 1;
      const activeCount = districtActive.get(track.district) ?? 0;
      const districtNeed = Math.max(0, 1 - activeCount / total);
      const localNeed = Math.max(0, RENEWAL_LOCAL_TARGET - localActive) / RENEWAL_LOCAL_TARGET;
      // Independent deterministic jitter only breaks nearby equal needs.
      const priority = districtNeed * 4 + localNeed * 2 + this.rand() * 0.35;
      candidates.push({ index: i, track, priority });
    }
    if (candidates.length === 0) return [];
    candidates.sort((a, b) => b.priority - a.priority || a.track.def.id.localeCompare(b.track.def.id));

    const slots = Math.min(RENEWAL_MAX_PER_CHECK, this.maxPerRound - this.renewedTotal);
    const picked: Array<{ index: number; track: PropTrack }> = [];
    const pickedDistricts = new Set<string>();
    for (const c of candidates) {
      if (picked.length >= slots) break;
      if (pickedDistricts.has(c.track.district)) continue;
      let tooClose = false;
      for (const p of picked) {
        const dx = p.track.def.x - c.track.def.x;
        const dz = p.track.def.z - c.track.def.z;
        if (dx * dx + dz * dz < RENEWAL_MIN_BATCH_SPACING * RENEWAL_MIN_BATCH_SPACING) {
          tooClose = true;
          break;
        }
      }
      if (tooClose) continue;
      picked.push({ index: c.index, track: c.track });
      pickedDistricts.add(c.track.district);
    }

    const restored: string[] = [];
    for (const { index, track } of picked) {
      const def = track.def;
      const st = state.entities[def.id];
      if (!st) continue;
      // Restore the original stable ID at its original home position (not a magnet-dragged spot).
      st.active = true;
      st.respawnAt = 0;
      st.x = def.x;
      st.z = def.z;
      st.rotY = def.rotY;
      st.grabbed = false;
      st.bumpAt = 0;
      active[index] = true;
      track.renewCount += 1;
      track.lastRenewAt = now;
      track.eatenAt = 0;
      track.readyAt = Infinity;
      this.renewedTotal += 1;
      this.districtLastRenewAt.set(track.district, now);
      restored.push(def.id);
    }
    return restored;
  }

  stats(state: SimState): RenewalStats {
    let pending = 0;
    for (const track of this.tracks) {
      if (!state.entities[track.def.id]?.active && Number.isFinite(track.readyAt)) pending += 1;
    }
    return {
      eligible: this.tracks.length,
      renewedTotal: this.renewedTotal,
      maxPerRound: this.maxPerRound,
      pending,
    };
  }
}
