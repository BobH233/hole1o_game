import {
  CARGO_SCORE,
  CARGO_SIZE,
  DROP_SCORE,
  DROP_SIZE,
  GOLD_CRATE_SCORE,
  GOLD_CRATE_SIZE,
  LATE_CARGO_COUNT,
  LATE_DROP_PER_ZONE,
  LATE_EVENT_TIME_LEFT,
  LATE_WARN_LEAD,
  ROUND_DURATION,
  START_RADIUS,
} from './constants';
import {
  BLOCKS,
  BLOCK_TOP_Y,
  CAR_ROUTE_PLAN,
  COAST_PALMS,
  FERRIS_POS,
  GOLD_IDS,
  HOLE_DEFS,
  LANDMARK_IDS,
  LIGHTHOUSE_POS,
  PARKED_CAR_IDS,
  PARK_HUB,
  PARK_PATH,
  PARK_POND,
  PED_ROUTE_PLAN,
  PICKUP_IDS,
  PIER_CENTER,
  PLAY_BOUNDS,
  pointInBlock,
  ROADS_X,
  ROADS_Z,
  ROUTES,
  ROUTE_MAP,
  STREET_LAMPS,
  TRUCK_POS,
  routeLength,
  sampleRoute,
  surfaceY,
  type BlockDef,
} from './layout';
import type {
  EntityDef,
  HoleDef,
  LateDropDef,
  MapLayout,
  PickupDef,
  PickupType,
  RouteDef,
  Vec2,
} from './types';

/**
 * Pure, deterministic single-player city generator (no DOM, no Three.js, no timers).
 * Server-side code may import it from `src/game/sim/mapgen.ts` (plain TypeScript data only):
 *   generateMap(mapSeed: number): MapLayout        // same seed + MAPGEN_VERSION → identical layout
 *   validateMap(layout: MapLayout): string[]      // empty array == valid
 *   MAPGEN_VERSION, layoutFingerprint, summarizeMap, buildFallbackLayout, inspectMapAttempts
 * `MapLayout` carries mapSeed, version, blockThemes, entities (positions/rot/scores), pickups,
 * holes spawns, safe respawn pools, landmarkIds, goldIds and the single-player late-drop plan.
 * NOTE for multiplayer: `gold_01..gold_08` / `layout.goldIds` and the late cargo/drop plan are
 * single-player rules; the multiplayer server must keep its own 3-gold-crate rule and must not
 * inject these single-player gold IDs into shared rooms.
 */
export const MAPGEN_VERSION = 2;
const MAX_ATTEMPTS = 24;
/** Fixed seed used by the last-resort playable fallback (deterministic, validated). */
export const FALLBACK_MAP_SEED = 0x5eed1234;

// ---------------------------------------------------------------------------
// Deterministic PRNG owned exclusively by the map generator (independent from
// gameplay / AI rngState and renderer/FX randomness).
// ---------------------------------------------------------------------------
export function mixSeed(seed: number, salt: number): number {
  let h = (seed ^ Math.imul(salt + 1, 0x9e3779b1)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
  h ^= h >>> 16;
  return h >>> 0;
}

class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = (seed >>> 0) || 0x1a2b3c4d;
  }
  next(): number {
    let t = (this.s = (this.s + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  range(lo: number, hi: number): number {
    return lo + (hi - lo) * this.next();
  }
  int(n: number): number {
    return Math.floor(this.next() * n) % Math.max(1, n);
  }
  pick<T>(arr: readonly T[]): T {
    return arr[this.int(arr.length)];
  }
  shuffle<T>(arr: readonly T[]): T[] {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
      const j = this.int(i + 1);
      const t = a[i];
      a[i] = a[j];
      a[j] = t;
    }
    return a;
  }
}

// ---------------------------------------------------------------------------
// Layout building blocks: templates, palettes, candidate pools.
// ---------------------------------------------------------------------------

type Theme = BlockDef['theme'];
type Req = 'house' | 'shop' | 'large' | 'tall';
type TemplateId = 'W_house' | 'W_market' | 'W_downtown' | 'W_sweet' | 'N_house' | 'N_market' | 'N_downtown' | 'N_mixed';

const TEMPLATE_REQ: Record<TemplateId, Req[]> = {
  W_house: ['house', 'house', 'house'],
  W_market: ['shop', 'shop', 'large', 'house'],
  W_downtown: ['tall', 'tall', 'large', 'shop'],
  W_sweet: ['shop', 'large', 'house'],
  N_house: ['house', 'house'],
  N_market: ['shop', 'shop', 'large'],
  N_downtown: ['tall', 'large', 'shop'],
  N_mixed: ['house', 'shop', 'large'],
};

const WIDE_TEMPLATES: TemplateId[] = ['W_house', 'W_house', 'W_market', 'W_market', 'W_downtown', 'W_downtown', 'W_sweet'];
const NARROW_TEMPLATES: TemplateId[] = ['N_house', 'N_house', 'N_house', 'N_market', 'N_market', 'N_downtown', 'N_downtown', 'N_mixed'];

const PALETTES: Record<Req, Array<{ body: string; roof: string; accent: string }>> = {
  house: [
    { body: '#ffc857', roof: '#ff7a6e', accent: '#4cc9f0' },
    { body: '#ffe08a', roof: '#ff8a6b', accent: '#5ac8fa' },
    { body: '#8ed6ff', roof: '#3f6aa0', accent: '#ffd166' },
    { body: '#ffa3bd', roof: '#2fb7b0', accent: '#fff1c1' },
    { body: '#8be0c2', roof: '#3e5c92', accent: '#ffd166' },
    { body: '#ffd166', roof: '#ff8b72', accent: '#36bfc3' },
  ],
  shop: [
    { body: '#59d6c9', roof: '#ff7a6e', accent: '#ffe066' },
    { body: '#ff8b72', roof: '#ffe08a', accent: '#fff1c1' },
    { body: '#74dcc0', roof: '#36558f', accent: '#fff1c1' },
    { body: '#44cfd0', roof: '#ff8b72', accent: '#ffe066' },
    { body: '#b79cff', roof: '#ff8b72', accent: '#fff1c1' },
    { body: '#ffd166', roof: '#36bfc3', accent: '#fff1c1' },
    { body: '#7fd6ff', roof: '#ff7a6e', accent: '#ffe066' },
    { body: '#ff8fb1', roof: '#ffd166', accent: '#ff7a6e' },
  ],
  large: [
    { body: '#ffd166', roof: '#ff7a6e', accent: '#41c9d6' },
    { body: '#b79cff', roof: '#334f86', accent: '#ffd166' },
    { body: '#8ed6ff', roof: '#ff8b72', accent: '#ffe08a' },
    { body: '#ff8b72', roof: '#ffe7c2', accent: '#4bd3c4' },
    { body: '#7cc8ff', roof: '#334f86', accent: '#ffd166' },
    { body: '#74dcc0', roof: '#334f86', accent: '#ffd166' },
  ],
  tall: [
    { body: '#fff0d4', roof: '#ff8b72', accent: '#31bfca' },
    { body: '#55cfcf', roof: '#334f86', accent: '#ffe08a' },
    { body: '#ff8b72', roof: '#334f86', accent: '#ffe08a' },
    { body: '#b79cff', roof: '#334f86', accent: '#ffd166' },
  ],
};

const SHOP_LABELS = ['玩具店', '面包房', '咖啡', '冰淇淋', '糖果屋', '礼品', '披萨', '书店', '花店', '热狗', '果汁', '小吃', '烘焙', '海鲜', '文具', '奶茶'];
const CART_SPECS = [
  { label: '冰淇淋', color: '#ff8b72', color2: '#ffe6a8' },
  { label: '甜甜圈', color: '#ffd166', color2: '#ff8fb1' },
  { label: '椰子冰', color: '#36c8c8', color2: '#fff1c1' },
  { label: '爆米花', color: '#ff8b72', color2: '#fff1c1' },
  { label: '柠檬水', color: '#7cc8ff', color2: '#ffe066' },
];
const CAR_COLORS: Array<[string, string]> = [
  ['#ff7a6e', '#fff1c1'], ['#ffd23f', '#334f86'], ['#46cfc8', '#fff1c1'], ['#b79cff', '#fff1c1'],
  ['#7cc8ff', '#fff1c1'], ['#ff9ab5', '#fff1c1'], ['#74dcc0', '#fff1c1'], ['#ff8b72', '#fff1c1'],
  ['#8de0c0', '#334f86'], ['#58d3c2', '#fff1c1'], ['#ffb36b', '#fff1c1'], ['#6fd0ff', '#334f86'],
];
const PED_COLORS = [
  ['#ff8b72', '#fff1c1'], ['#36c8c8', '#ffe066'], ['#ffd166', '#3f5f93'], ['#b79cff', '#ffd0e2'],
  ['#74dcc0', '#ff8b72'], ['#ff9ab5', '#fff1c1'], ['#7cc8ff', '#334f86'], ['#ffb36b', '#2f8f9a'],
];
const PED_VARIANTS = ['ped_a', 'ped_b', 'ped_c'];
const PARKED_SPECS = [
  { variant: 'parked_sedan' as const, color: '#58d3c2', color2: '#fff1c1' },
  { variant: 'parked_sedan' as const, color: '#ff8fb1', color2: '#fff1c1' },
  { variant: 'parked_sedan' as const, color: '#b79cff', color2: '#fff1c1' },
  { variant: 'parked_sedan' as const, color: '#7cc8ff', color2: '#fff1c1' },
  { variant: 'parked_sedan' as const, color: '#74dcc0', color2: '#fff1c1' },
  { variant: 'parked_sedan' as const, color: '#ffd166', color2: '#334f86' },
  { variant: 'parked_sedan' as const, color: '#ff8b72', color2: '#fff1c1' },
  { variant: 'parked_sedan' as const, color: '#8de0c0', color2: '#fff1c1' },
  { variant: 'parked_sedan' as const, color: '#ffa3bd', color2: '#fff1c1' },
  { variant: 'parked_sedan' as const, color: '#9fd8ff', color2: '#334f86' },
  { variant: 'parked_van' as const, color: '#ff8b72', color2: '#fff1c1' },
  { variant: 'parked_van' as const, color: '#7cc8ff', color2: '#fff1c1' },
  { variant: 'parked_van' as const, color: '#ff9ab5', color2: '#fff1c1' },
  { variant: 'parked_van' as const, color: '#b79cff', color2: '#fff1c1' },
  { variant: 'parked_taxi' as const, color: '#ffd23f', color2: '#334f86' },
];

// ---- Candidate pools -------------------------------------------------------

/** AI starting spots on open road medians / side streets (all clear of moving lanes & buildings). */
const SPAWN_POOL: Vec2[] = [
  { x: -24.5, z: -26.2 }, { x: 24.5, z: -26.2 }, { x: -24.5, z: 26.2 }, { x: 24.5, z: 26.2 },
  { x: -20, z: 0 }, { x: 20, z: 0 }, { x: 0, z: 40 }, { x: 0, z: -40 },
  { x: -44, z: 26.2 }, { x: 44, z: 26.2 }, { x: -44, z: -26.2 }, { x: 44, z: -26.2 },
];

/** Respawn candidates (filtered per map against parked cars, pickups and drop zones). */
const SAFE_SPAWN_POOL: Vec2[] = [
  { x: -20, z: 0 }, { x: 20, z: 0 }, { x: -10, z: 0 }, { x: 10, z: 0 }, { x: -30, z: 0 }, { x: 30, z: 0 },
  { x: 0, z: 13.5 }, { x: 0, z: -13.5 }, { x: 0, z: 40 }, { x: 0, z: -40 }, { x: 0, z: 14.5 }, { x: 0, z: -14.5 },
  { x: -24.5, z: -26.2 }, { x: 24.5, z: -26.2 }, { x: -24.5, z: 26.2 }, { x: 24.5, z: 26.2 },
  { x: -44, z: 26.2 }, { x: 44, z: 26.2 }, { x: -44, z: -26.2 }, { x: 44, z: -26.2 },
  { x: -14, z: -26.2 }, { x: 14, z: -26.2 }, { x: -14, z: 26.2 }, { x: 14, z: 26.2 },
  { x: 61.8, z: 2 }, { x: 61.8, z: -8 }, { x: 61.8, z: 20 }, { x: 61.8, z: -24 }, { x: 61.8, z: 40 }, { x: 61.8, z: -40 },
];

/** Pickup pad pool (open road medians / side streets / boardwalk). */
const PICKUP_POOL: Vec2[] = [
  { x: 0, z: 11.2 }, { x: 0, z: -11.5 }, { x: 12.5, z: 0 }, { x: -12.5, z: 0 }, { x: 24, z: 0 }, { x: -24, z: 0 },
  { x: -29.5, z: -25.8 }, { x: -18.5, z: -25.8 }, { x: 29.5, z: -25.8 }, { x: 18.5, z: -25.8 },
  { x: -29.5, z: 25.8 }, { x: -18.5, z: 25.8 }, { x: 29.5, z: 25.8 }, { x: 18.5, z: 25.8 },
  { x: 0, z: 33.5 }, { x: 0, z: 45.5 }, { x: 0, z: -33.5 }, { x: 0, z: -46 },
  { x: 61.8, z: 8.5 }, { x: 61.8, z: -15.5 }, { x: 61.8, z: 30.5 }, { x: 61.8, z: -36 },
  { x: -48.5, z: 25.8 }, { x: -40.2, z: 23.8 }, { x: 48.5, z: 25.8 }, { x: 40.2, z: 23.8 },
  { x: -48.5, z: -25.8 }, { x: -40.2, z: -23.8 }, { x: 48.5, z: -25.8 }, { x: 40.2, z: -23.8 },
];
const PICKUP_TYPES: PickupType[] = ['magnet', 'magnet', 'magnet', 'boost', 'boost', 'boost', 'double', 'double'];

/** Gold crate pool (open medians, side streets, boardwalk). */
const GOLD_POOL: Vec2[] = [
  { x: 0, z: 18.8 }, { x: 0, z: -19 }, { x: -36, z: 11.5 }, { x: 36, z: -11.5 }, { x: -36, z: -11.5 }, { x: 36, z: 11.5 },
  { x: -13, z: -26 }, { x: 13, z: 26 }, { x: -13, z: 26 }, { x: 13, z: -26 },
  { x: 61.8, z: 36 }, { x: 61.8, z: -37 }, { x: 22, z: 0 }, { x: -22, z: 0 }, { x: 0, z: 30.5 }, { x: 0, z: -30.5 },
  { x: -48, z: 26.1 }, { x: 48, z: 26.1 }, { x: -48, z: -26.1 }, { x: 48, z: -26.1 },
  { x: 17.5, z: 0 }, { x: -17.5, z: 0 }, { x: 0, z: 24.5 }, { x: 0, z: -24.5 },
];

/** Kerbside parking candidates (kerb-aligned, right-hand side). */
interface ParkedSpot {
  x: number;
  z: number;
  rotY: number;
  priority: boolean;
}
const PARKED_POOL: ParkedSpot[] = [
  // central avenue — the first four spots frame the opening view
  { x: -3.25, z: 8.6, rotY: 0, priority: true },
  { x: 3.25, z: -8.95, rotY: Math.PI, priority: true },
  { x: -3.25, z: 15.4, rotY: 0, priority: true },
  { x: 3.25, z: -14.9, rotY: Math.PI, priority: true },
  { x: 3.25, z: 8.6, rotY: Math.PI, priority: false },
  { x: 3.25, z: 15.4, rotY: Math.PI, priority: false },
  { x: -3.25, z: -8.6, rotY: 0, priority: false },
  { x: -3.25, z: -15.2, rotY: 0, priority: false },
  { x: -3.25, z: 36.2, rotY: 0, priority: false },
  { x: -3.25, z: 42.8, rotY: 0, priority: false },
  { x: 3.25, z: 36.2, rotY: Math.PI, priority: false },
  { x: 3.25, z: 42.8, rotY: Math.PI, priority: false },
  { x: -3.25, z: -36.2, rotY: 0, priority: false },
  { x: -3.25, z: -42.8, rotY: 0, priority: false },
  { x: 3.25, z: -36.2, rotY: Math.PI, priority: false },
  { x: 3.25, z: -42.8, rotY: Math.PI, priority: false },
  // north side street (no moving lanes)
  ...([-49, -26, -20, -14, -9.5, 9.5, 14, 20, 26, 43, 49] as number[]).flatMap((x): ParkedSpot[] => [
    { x, z: -28.2, rotY: -Math.PI / 2, priority: false },
    { x, z: -23.8, rotY: Math.PI / 2, priority: false },
  ]),
  // south side street
  ...([-49, -26, -20, -14, -9.5, 9.5, 14, 20, 26, 43, 49] as number[]).flatMap((x): ParkedSpot[] => [
    { x, z: 23.8, rotY: -Math.PI / 2, priority: false },
    { x, z: 28.2, rotY: Math.PI / 2, priority: false },
  ]),
];

// ---------------------------------------------------------------------------
// Geometry helpers shared by generation & validation.
// ---------------------------------------------------------------------------
export interface Rect {
  x0: number;
  x1: number;
  z0: number;
  z1: number;
}
type OrientedRect = Rect & { cx: number; cz: number; rotY: number; hx: number; hz: number };

function rectFromCenter(cx: number, cz: number, hx: number, hz: number): Rect {
  return { x0: cx - hx, x1: cx + hx, z0: cz - hz, z1: cz + hz };
}
function rectOverlap(a: Rect, b: Rect, eps = 1e-6): boolean {
  return a.x0 < b.x1 - eps && a.x1 > b.x0 + eps && a.z0 < b.z1 - eps && a.z1 > b.z0 + eps;
}
function expandRect(r: Rect, m: number): Rect {
  return { x0: r.x0 - m, x1: r.x1 + m, z0: r.z0 - m, z1: r.z1 + m };
}
function pointRectDist(x: number, z: number, r: Rect): number {
  const dx = Math.max(r.x0 - x, 0, x - r.x1);
  const dz = Math.max(r.z0 - z, 0, z - r.z1);
  return Math.hypot(dx, dz);
}
function pointInRect(x: number, z: number, r: Rect, m = 0): boolean {
  return x > r.x0 - m && x < r.x1 + m && z > r.z0 - m && z < r.z1 + m;
}
/** Axis-aligned rect of a vehicle whose long axis is local +Z. */
function vehicleRect(x: number, z: number, rotY: number, halfLen: number, halfWid: number): Rect {
  const alongZ = Math.abs(Math.sin(rotY)) < 0.5;
  return rectFromCenter(x, z, alongZ ? halfWid : halfLen, alongZ ? halfLen : halfWid);
}
function parkedWorstRect(x: number, z: number, rotY: number): Rect {
  return vehicleRect(x, z, rotY, 1.28, 0.61);
}
function segHitsRect(ax: number, az: number, bx: number, bz: number, r: Rect, step = 0.22): boolean {
  const len = Math.hypot(bx - ax, bz - az);
  const n = Math.max(1, Math.ceil(len / step));
  for (let k = 0; k <= n; k++) {
    const t = k / n;
    const x = ax + (bx - ax) * t;
    const z = az + (bz - az) * t;
    if (x > r.x0 && x < r.x1 && z > r.z0 && z < r.z1) return true;
  }
  return false;
}
function pointSegDist(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const l2 = dx * dx + dz * dz || 1;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / l2));
  return Math.hypot(px - (ax + dx * t), pz - (az + dz * t));
}

/** Dist from a point to an oriented vehicle footprint (parked cars). */
function orientedGap(px: number, pz: number, cx: number, cz: number, rotY: number, halfLen: number, halfWid: number): number {
  const sin = Math.sin(rotY);
  const cos = Math.cos(rotY);
  const dx = px - cx;
  const dz = pz - cz;
  const lx = dx * cos - dz * sin;
  const lz = dx * sin + dz * cos;
  const qx = Math.abs(lx) - halfWid;
  const qz = Math.abs(lz) - halfLen;
  return qx < 0 && qz < 0 ? Math.max(qx, qz) : Math.hypot(Math.max(qx, 0), Math.max(qz, 0));
}

const TAU = Math.PI * 2;
const normRot = (r: number): number => ((r % TAU) + TAU) % TAU;

// Fixed road furniture derived from the road network (markings in baseWorld).
const CROSSWALK_RECTS: Rect[] = [
  ...[-41.8, -30.2, -5.8, 5.8, 30.2, 41.8].map((cx) => rectFromCenter(cx, 0, 1.25, 3.8)),
  ...[-26, 26].flatMap((zc) => [-5.8, 5.8].map((cx) => rectFromCenter(cx, zc, 1.225, 2.9))),
  ...[-5.4, 5.4].flatMap((zc) => [-36, 0, 36].map((cx) => rectFromCenter(cx, zc, 3.5, 1.65))),
  ...[-31.4, -20.6, 20.6, 31.4].map((zc) => rectFromCenter(0, zc, 4.4, 1.65)),
];
const STOP_RECTS: Rect[] = [
  ...[-41, -30, -7, 7, 30, 41].flatMap((x) => [-2, 2].map((z) => rectFromCenter(x, z, 0.22, 1.7))),
  ...[-36, 0, 36].flatMap((cx) => [-31.1, -20.4, -7, 7, 20.4, 31.1].flatMap((z) => [-1, 1].map((s) => rectFromCenter(cx + s * 1.95, z, 1.62, 0.22)))),
];
const INTERSECTION_RECTS: Rect[] = [
  ...[-4, 4].flatMap((z0) => [
    rectFromCenter(-36, (z0 + z0) / 2, 3.25, 4),
    rectFromCenter(0, 0, 4, 4),
    rectFromCenter(36, 0, 3.25, 4),
  ]),
  ...[-29, 23].flatMap((z0) => [-36, 0, 36].map((cx) => ({ x0: cx - (cx === 0 ? 4 : 3.25), x1: cx + (cx === 0 ? 4 : 3.25), z0, z1: z0 + 6 }))),
];

const ALL_PED_ROUTES: Array<{ id: string; segs: Array<[number, number, number, number]> }> = Object.values(ROUTES)
  .filter((r) => r.id.startsWith('ped_loop_'))
  .map((r) => ({
    id: r.id,
    segs: r.points.map((a, i) => {
      const b = r.points[(i + 1) % r.points.length];
      return [a[0], a[1], b[0], b[1]] as [number, number, number, number];
    }),
  }));

function minPedRouteDist(x: number, z: number): number {
  let min = Infinity;
  for (const r of ALL_PED_ROUTES) {
    for (const s of r.segs) {
      const d = pointSegDist(x, z, s[0], s[1], s[2], s[3]);
      if (d < min) min = d;
    }
  }
  return min;
}

/** Dense lane samples for moving traffic corridors. */
const LANE_SAMPLES: Array<{ x: number; z: number }> = (() => {
  const out: Array<{ x: number; z: number }> = [];
  for (const plan of CAR_ROUTE_PLAN) {
    const r = ROUTES[plan.routeId];
    const a = r.points[0];
    const b = r.points[1];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const n = Math.ceil(len / 0.3);
    for (let k = 0; k <= n; k++) {
      const t = k / n;
      out.push({ x: a[0] + (b[0] - a[0]) * t, z: a[1] + (b[1] - a[1]) * t });
    }
  }
  return out;
})();
const LANE_HALF = 0.63;

// ---------------------------------------------------------------------------
// Pedestrian / spawn resource scoring shared by generator + validation.
// ---------------------------------------------------------------------------
const STARTER_RADIUS = 11.5;

function entityWorldPos(d: EntityDef): { x: number; z: number } {
  if (d.routeId) {
    const p = sampleRoute(d.routeId, d.startDist ?? 0);
    return { x: p.x, z: p.z };
  }
  return { x: d.x, z: d.z };
}

/**
 * Starter resources around a spawn.
 * - potential: items of size <= 1.25 within STARTER_RADIUS (soon-edible growth runway)
 * - immediate: items the starting 0.92 hole can swallow right now (size <= START_RADIUS)
 * - immediateNear: immediate items within 8m (first few seconds of play)
 */
function starterFood(entities: EntityDef[], x: number, z: number): { immediate: number; potential: number; immediateNear: number } {
  let immediate = 0;
  let potential = 0;
  let immediateNear = 0;
  for (const d of entities) {
    if (d.kind === 'gold' || d.kind === 'cargo' || d.kind === 'drop' || d.kind === 'landmark') continue;
    if (d.kind === 'car') continue;
    const pos = entityWorldPos(d);
    const dist = Math.hypot(pos.x - x, pos.z - z);
    if (dist > STARTER_RADIUS) continue;
    if (d.size <= 1.25) potential += 1;
    if (d.size <= START_RADIUS + 1e-6) {
      immediate += 1;
      if (dist <= 8) immediateNear += 1;
    }
  }
  return { immediate, potential, immediateNear };
}

// ---------------------------------------------------------------------------
// Map builder
// ---------------------------------------------------------------------------
interface BuildingDraft {
  blockId: string;
  slot: number;
  req: Req;
  x: number;
  z: number;
}

interface SlotPos {
  x: number;
  z: number;
  col: number;
  row: number;
  ox: number;
  oz: number;
}

function blockSlots(block: BlockDef): SlotPos[] {
  const cx = (block.x0 + block.x1) / 2;
  const cz = (block.z0 + block.z1) / 2;
  const wide = block.x1 - block.x0 > 20;
  const cols = wide ? [-9.55, 0, 9.55] : [-4.75, 4.75];
  const rows = [-4.75, 4.75];
  const out: SlotPos[] = [];
  rows.forEach((oz, row) => {
    cols.forEach((ox, col) => {
      out.push({ x: cx + ox, z: cz + oz, col, row, ox, oz });
    });
  });
  return out;
}

function blockCenter(block: BlockDef): Vec2 {
  return { x: (block.x0 + block.x1) / 2, z: (block.z0 + block.z1) / 2 };
}

function buildMap(mapSeed: number, attempt: number): MapLayout {
  const rng = new Rng(mixSeed(mapSeed ^ Math.imul(attempt + 1, 0x51ed270b), 0x4d4150));
  const blockById = new Map(BLOCKS.map((b) => [b.id, b]));
  const themes: Record<string, Theme> = {};
  for (const b of BLOCKS) themes[b.id] = b.id === 'B1' ? 'park' : b.theme;

  const defs: EntityDef[] = [];
  const counters: Record<string, number> = {};
  const nextId = (prefix: string, pad = 3): string => {
    const n = (counters[prefix] ?? 0) + 1;
    counters[prefix] = n;
    return `${prefix}_${String(n).padStart(pad, '0')}`;
  };

  // ---- 1. Block templates → themes + building drafts ------------------------
  const drafts: BuildingDraft[] = [];
  const occupied = new Set<string>();
  const allSlots = new Map<string, SlotPos[]>();
  for (const b of BLOCKS) allSlots.set(b.id, b.id === 'B1' ? [] : blockSlots(b));

  const wideBlocks = BLOCKS.filter((b) => b.id !== 'B1' && b.x1 - b.x0 > 20);
  const narrowBlocks = BLOCKS.filter((b) => b.id !== 'B1' && b.x1 - b.x0 <= 20);
  const wideAssigned = rng.shuffle(wideBlocks);
  const wideTemplates = rng.shuffle(WIDE_TEMPLATES);
  const narrowAssigned = rng.shuffle(narrowBlocks);
  const narrowTemplates = rng.shuffle(NARROW_TEMPLATES);

  let sweetBlock: BlockDef = blockById.get('C3')!;
  const assignBlock = (block: BlockDef, tpl: TemplateId): void => {
    let theme: Theme;
    if (tpl === 'W_house') theme = 'grass';
    else if (tpl === 'W_market' || tpl === 'N_market') theme = 'plaza';
    else if (tpl === 'W_downtown' || tpl === 'N_downtown') theme = 'stone';
    else if (tpl === 'W_sweet') theme = 'sweet';
    else theme = rng.next() < 0.5 ? 'grass' : 'plaza';
    themes[block.id] = theme;
    if (tpl === 'W_sweet') sweetBlock = block;
    const slots = allSlots.get(block.id)!;
    const allowed = tpl === 'W_sweet' ? slots.filter((s) => s.col !== 1) : slots;
    const chosen = rng.shuffle(allowed).slice(0, TEMPLATE_REQ[tpl].length);
    const reqs = rng.shuffle(TEMPLATE_REQ[tpl]);
    // stable order: north→south, west→east
    chosen.sort((a, b) => a.row - b.row || a.col - b.col);
    chosen.forEach((slot, i) => {
      const slotIdx = slots.indexOf(slot);
      occupied.add(`${block.id}:${slotIdx}`);
      drafts.push({ blockId: block.id, slot: slotIdx, req: reqs[i], x: slot.x, z: slot.z });
    });
  };
  wideAssigned.forEach((b, i) => assignBlock(b, wideTemplates[i]));
  narrowAssigned.forEach((b, i) => assignBlock(b, narrowTemplates[i]));

  // ---- 2. Buildings ---------------------------------------------------------
  const shopLabels = rng.shuffle(SHOP_LABELS).slice(0, 16);
  let labelCursor = 0;
  const buildingRects: Array<{ id?: string; rect: Rect; x: number; z: number; kind: string }> = [];
  const emitBuilding = (variant: 'house_gable' | 'house_hip' | 'shop' | 'large' | 'tall', x: number, z: number, reqKind: string, slotKey: string): void => {
    const pal = rng.pick(PALETTES[reqKind as Req]);
    let w: number;
    let d: number;
    let h: number;
    let label: string | undefined;
    if (variant === 'house_gable' || variant === 'house_hip') {
      w = rng.range(3.4, 3.75);
      d = rng.range(3.25, 3.55);
      h = rng.range(4.0, 4.3);
    } else if (variant === 'shop') {
      w = rng.range(3.95, 4.3);
      d = rng.range(3.7, 4.05);
      h = rng.range(4.4, 4.8);
      label = shopLabels[labelCursor % shopLabels.length];
      labelCursor += 1;
    } else if (variant === 'large') {
      w = rng.range(4.2, 4.75);
      d = rng.range(4.05, 4.45);
      h = rng.range(7.0, 7.6);
    } else {
      w = rng.range(4.55, 4.95);
      d = rng.range(4.4, 4.75);
      h = rng.range(9.8, 11.0);
    }
    const kind = variant.startsWith('house') ? 'house' : variant === 'tall' ? 'tall' : 'building';
    const prefix = kind === 'house' ? 'house' : kind === 'tall' ? 'tall' : 'bld';
    defs.push({
      id: nextId(prefix),
      kind,
      variant,
      x,
      z,
      rotY: 0,
      size: kind === 'house' ? 2.35 : variant === 'shop' ? 2.88 : variant === 'large' ? 3.3 : 3.75,
      score: kind === 'house' ? 260 : variant === 'shop' ? 380 : variant === 'large' ? 540 : 760,
      solidR: Math.min(w, d) * 0.43,
      baseY: BLOCK_TOP_Y,
      color: pal.body,
      color2: pal.roof,
      accent: pal.accent,
      label,
      w,
      d,
      h,
    });
    buildingRects.push({ rect: rectFromCenter(x, z, w / 2, d / 2), x, z, kind });
    void slotKey;
  };

  // emit in block order, slot order (stable across retries)
  const blockOrder = new Map(BLOCKS.map((b, i) => [b.id, i]));
  drafts.sort((a, b) => (blockOrder.get(a.blockId)! - blockOrder.get(b.blockId)!) || a.slot - b.slot);
  for (const dr of drafts) {
    if (dr.req === 'house') emitBuilding(rng.next() < 0.5 ? 'house_gable' : 'house_hip', dr.x, dr.z, 'house', `${dr.blockId}:${dr.slot}`);
    else if (dr.req === 'shop') emitBuilding('shop', dr.x, dr.z, 'shop', `${dr.blockId}:${dr.slot}`);
    else if (dr.req === 'large') emitBuilding('large', dr.x, dr.z, 'large', `${dr.blockId}:${dr.slot}`);
    else emitBuilding('tall', dr.x, dr.z, 'tall', `${dr.blockId}:${dr.slot}`);
  }

  // ---- 3. Landmarks ---------------------------------------------------------
  const sweetCenter = blockCenter(sweetBlock);
  defs.push(
    {
      id: LANDMARK_IDS[0], kind: 'landmark', variant: 'landmark_ferris',
      x: FERRIS_POS.x, z: FERRIS_POS.z, rotY: 0.42,
      size: 4.1, score: 1500, solidR: 2.2, baseY: BLOCK_TOP_Y,
      color: '#ff6f91', color2: '#ffd166', accent: '#5ad8e6', label: '糖果摩天轮',
      w: 9.0, d: 3.2, h: 10.2, landmarkIndex: 0,
    },
    {
      id: LANDMARK_IDS[1], kind: 'landmark', variant: 'landmark_cupcake',
      x: sweetCenter.x, z: sweetCenter.z, rotY: 0,
      size: 4.1, score: 1500, solidR: 2.2, baseY: BLOCK_TOP_Y,
      color: '#ff8fb1', color2: '#ffe2b0', accent: '#4fd1c5', label: '蛋糕钟楼',
      w: 5.2, d: 5.2, h: 11.4, landmarkIndex: 1,
    },
    {
      id: LANDMARK_IDS[2], kind: 'landmark', variant: 'landmark_lighthouse',
      x: LIGHTHOUSE_POS.x, z: LIGHTHOUSE_POS.z, rotY: 0,
      size: 4.1, score: 1500, solidR: 2.2, baseY: 0.23,
      color: '#ff6b6b', color2: '#fff1dd', accent: '#ffd166', label: '风车灯塔',
      w: 5.6, d: 5.6, h: 10.8, landmarkIndex: 2,
    },
  );
  void PIER_CENTER;

  // ---- 4. Late-game drop zones (3 empty building lots in different directions)
  interface ZoneDraft {
    zone: number;
    slot: SlotPos;
    slotIdx: number;
    block: BlockDef;
    cargo: { x: number; z: number; rotY: number };
    drops: Array<{ x: number; z: number }>;
  }
  const emptySlots: Array<{ block: BlockDef; slot: SlotPos; slotIdx: number }> = [];
  for (const b of BLOCKS) {
    if (b.id === 'B1') continue;
    const slots = allSlots.get(b.id)!;
    slots.forEach((slot, idx) => {
      if (b.id === sweetBlock.id && slot.col === 1) return; // clock landmark plaza
      if (!occupied.has(`${b.id}:${idx}`)) emptySlots.push({ block: b, slot, slotIdx: idx });
    });
  }
  const zones: ZoneDraft[] = [];
  const cityCx = 5;
  for (let tries = 0; tries < 600 && zones.length < LATE_CARGO_COUNT; tries++) {
    const shuffled = rng.shuffle(emptySlots);
    const pick: Array<{ block: BlockDef; slot: SlotPos; slotIdx: number }> = [];
    for (const cand of shuffled) {
      if (pick.length >= LATE_CARGO_COUNT) break;
      const okDist = pick.every((p) => Math.hypot(p.slot.x - cand.slot.x, p.slot.z - cand.slot.z) >= 22);
      if (!okDist) continue;
      // keep zones away from the ferris hub / pond / lighthouse
      if (Math.hypot(cand.slot.x - FERRIS_POS.x, cand.slot.z - FERRIS_POS.z) < 8) continue;
      pick.push(cand);
    }
    if (pick.length < LATE_CARGO_COUNT) continue;
    const angles = pick.map((p) => Math.atan2(p.slot.z, p.slot.x - cityCx)).sort((a, b) => a - b);
    let minGap = Infinity;
    for (let i = 0; i < angles.length; i++) {
      const a = angles[i];
      const b = i + 1 < angles.length ? angles[i + 1] : angles[0] + TAU;
      minGap = Math.min(minGap, b - a);
    }
    if (minGap < (52 * Math.PI) / 180) continue;
    const nearCentre = pick.filter((p) => Math.hypot(p.slot.x, p.slot.z) <= 40).length;
    if (nearCentre < 2) continue;
    zones.length = 0;
    pick.forEach((p, zi) => {
      const jx = rng.range(-0.22, 0.22);
      const jz = rng.range(-0.22, 0.22);
      const cx = p.slot.x + jx;
      const cz = p.slot.z + jz;
      const sx = p.slot.col === 0 ? 1 : p.slot.col === 2 ? -1 : 0;
      const sz = p.slot.row === 0 ? 1 : -1;
      const drops = sx !== 0
        ? [{ x: cx + sx * 2.6, z: cz + sz * 2.2 }, { x: cx + sx * 2.6, z: cz - sz * 1.0 }]
        : [{ x: cx + 2.6, z: cz + sz * 2.4 }, { x: cx - 2.6, z: cz + sz * 2.4 }];
      zones.push({ zone: zi, slot: p.slot, slotIdx: p.slotIdx, block: p.block, cargo: { x: cx, z: cz, rotY: 0 }, drops });
    });
  }
  const lateDrops: LateDropDef[] = [];
  const lateZones: Array<{ zone: number; x: number; z: number }> = [];
  const cargoColors = [
    { body: '#ff8b72', color2: '#ffd166', accent: '#2bb7c9' },
    { body: '#4fd1c5', color2: '#fff1c1', accent: '#ff7a6e' },
    { body: '#b79cff', color2: '#ffe066', accent: '#36bfc8' },
  ];
  zones.forEach((z, i) => {
    const col = cargoColors[i % cargoColors.length];
    const cargoId = `cargo_${String(i + 1).padStart(2, '0')}`;
    defs.push({
      id: cargoId, kind: 'cargo', variant: 'late_container',
      x: z.cargo.x, z: z.cargo.z, rotY: z.cargo.rotY,
      size: CARGO_SIZE, score: CARGO_SCORE, solidR: 1.85, baseY: BLOCK_TOP_Y,
      color: col.body, color2: col.color2, accent: col.accent, label: '空投货柜',
      w: 2.6, d: 4.8, h: 2.5,
    });
    lateDrops.push({ entityId: cargoId, kind: 'cargo', zone: i, x: z.cargo.x, z: z.cargo.z, rotY: z.cargo.rotY, size: CARGO_SIZE });
    z.drops.forEach((dp, k) => {
      const dropId = `drop_${String(i * LATE_DROP_PER_ZONE + k + 1).padStart(2, '0')}`;
      defs.push({
        id: dropId, kind: 'drop', variant: 'late_parcel',
        x: dp.x, z: dp.z, rotY: rng.range(0, TAU),
        size: DROP_SIZE, score: DROP_SCORE, solidR: 0.5, baseY: BLOCK_TOP_Y,
        color: '#5be1ff', color2: '#ffb347', accent: '#ffffff', label: '空投补给',
        w: 1.1, d: 1.1, h: 1.5,
      });
      lateDrops.push({ entityId: dropId, kind: 'drop', zone: i, x: dp.x, z: dp.z, rotY: 0, size: DROP_SIZE });
    });
    lateZones.push({ zone: i, x: z.cargo.x, z: z.cargo.z });
  });

  // ---- 5. AI spawns ---------------------------------------------------------
  let aiSpawnsChosen: Vec2[] = [];
  for (let tries = 0; tries < 80; tries++) {
    const pool = rng.shuffle(SPAWN_POOL);
    const chosen: Vec2[] = [];
    for (const p of pool) {
      if (chosen.length >= 3) break;
      if (Math.hypot(p.x, p.z) < 15) continue;
      if (chosen.every((q) => Math.hypot(q.x - p.x, q.z - p.z) >= 22)) chosen.push(p);
    }
    if (chosen.length === 3) {
      const quads = new Set(chosen.map((p) => `${p.x > 0 ? 'e' : 'w'}${p.z > 0 ? 's' : 'n'}`));
      if (quads.size >= 2) {
        aiSpawnsChosen = chosen;
        break;
      }
    }
  }
  const holeSpawns: Vec2[] = [{ x: 0, z: 0 }, ...aiSpawnsChosen];
  if (holeSpawns.length !== 4) holeSpawns.push({ x: -20, z: 0 }, { x: 20, z: 0 }, { x: 0, z: 40 });
  const initialSpawns: Vec2[] = holeSpawns.slice(0, 4);

  // ---- 6. Pickups -----------------------------------------------------------
  const pickupSpots: Vec2[] = [];
  for (const sp of initialSpawns) {
    const options = PICKUP_POOL.filter((p) => {
      if (pickupSpots.some((q) => Math.hypot(q.x - p.x, q.z - p.z) < 2.5)) return false;
      const d = Math.hypot(p.x - sp.x, p.z - sp.z);
      return d >= 3.0 && d <= 12.8;
    });
    if (options.length) pickupSpots.push(rng.pick(options));
  }
  for (const p of rng.shuffle(PICKUP_POOL)) {
    if (pickupSpots.length >= 8) break;
    if (pickupSpots.some((q) => Math.hypot(q.x - p.x, q.z - p.z) < 3.2)) continue;
    pickupSpots.push(p);
  }
  // prefer the 8 spots nearest the action when overlapping? keep shuffle order
  const pickupTypes = rng.shuffle(PICKUP_TYPES);
  const pickupDefs: PickupDef[] = PICKUP_IDS.map((id, i) => {
    const p = pickupSpots[i] ?? PICKUP_POOL[i];
    return { id, type: pickupTypes[i], x: p.x, z: p.z, baseY: surfaceY(p.x, p.z) };
  });

  // ---- 7. Gold crates -------------------------------------------------------
  const goldSpots: Vec2[] = [];
  for (let tries = 0; tries < 40 && goldSpots.length < 8; tries++) {
    goldSpots.length = 0;
    for (const p of rng.shuffle(GOLD_POOL)) {
      if (goldSpots.length >= 8) break;
      if (pickupDefs.some((q) => Math.hypot(q.x - p.x, q.z - p.z) < 2.4)) continue;
      if (initialSpawns.some((q) => Math.hypot(q.x - p.x, q.z - p.z) < 2.6)) continue;
      if (lateDrops.some((q) => Math.hypot(q.x - p.x, q.z - p.z) < 3.4)) continue;
      if (goldSpots.some((q) => Math.hypot(q.x - p.x, q.z - p.z) < 3.0)) continue;
      goldSpots.push(p);
    }
  }
  goldSpots.forEach((p, i) => {
    defs.push({
      id: GOLD_IDS[i], kind: 'gold', variant: 'gold', x: p.x, z: p.z, rotY: (i * 0.7) % 6.28,
      size: GOLD_CRATE_SIZE, score: GOLD_CRATE_SCORE, solidR: 0.85, baseY: surfaceY(p.x, p.z),
      color: '#ffc83d', color2: '#ff7a3d', accent: '#fff3b0', label: '金礼盒',
    });
  });

  // ---- 8. Parked cars -------------------------------------------------------
  const parkedDefsDraft: Array<{ id: string; spot: ParkedSpot }> = [];
  const takenParkedRects: Rect[] = [];
  const spotLegal = (spot: ParkedSpot): boolean => {
    const rect = parkedWorstRect(spot.x, spot.z, spot.rotY);
    const rr = expandRect(rect, 0.18);
    if (rect.x0 < PLAY_BOUNDS.minX + 0.5 || rect.x1 > PLAY_BOUNDS.maxX - 0.5 || rect.z0 < PLAY_BOUNDS.minZ + 0.5 || rect.z1 > PLAY_BOUNDS.maxZ - 0.5) return false;
    for (const b of BLOCKS) if (rectOverlap(rect, { x0: b.x0, x1: b.x1, z0: b.z0, z1: b.z1 })) return false;
    // moving lanes
    for (const s of LANE_SAMPLES) {
      if (orientedGap(s.x, s.z, spot.x, spot.z, spot.rotY, 1.28, 0.61) - LANE_HALF < 0.06) return false;
    }
    for (const r of INTERSECTION_RECTS) if (rectOverlap(rr, r)) return false;
    for (const r of CROSSWALK_RECTS) if (rectOverlap(rr, r)) return false;
    for (const r of STOP_RECTS) if (rectOverlap(rr, r)) return false;
    // ped loops (expanded 0.32)
    const routeRect = expandRect(rect, 0.32);
    for (const r of ALL_PED_ROUTES) {
      for (const s of r.segs) if (segHitsRect(s[0], s[1], s[2], s[3], routeRect)) return false;
    }
    for (const p of pickupDefs) if (pointRectDist(p.x, p.z, rect) < 1.12) return false;
    for (const g of goldSpots) if (pointRectDist(g.x, g.z, rect) < 0.95) return false;
    for (const s of initialSpawns) if (pointRectDist(s.x, s.z, rect) < 2.6) return false;
    for (const s of SAFE_SPAWN_POOL) if (pointRectDist(s.x, s.z, rect) < 2.4) return false;
    for (const ld of lateDrops) {
      const need = (ld.kind === 'cargo' ? 1.85 : 0.5) + 0.45;
      if (pointRectDist(ld.x, ld.z, rect) < need) return false;
    }
    if (Math.hypot(spot.x - TRUCK_POS.x, spot.z - TRUCK_POS.z) < 3.6) return false;
    for (const other of takenParkedRects) if (rectOverlap(expandRect(rect, 0.22), other)) return false;
    return true;
  };
  const tryPark = (spot: ParkedSpot): boolean => {
    if (!spotLegal(spot)) return false;
    takenParkedRects.push(parkedWorstRect(spot.x, spot.z, spot.rotY));
    parkedDefsDraft.push({ id: PARKED_CAR_IDS[parkedDefsDraft.length], spot });
    return true;
  };
  for (const spot of PARKED_POOL) {
    if (parkedDefsDraft.length >= 15) break;
    if (spot.priority) tryPark(spot);
  }
  for (const spot of rng.shuffle(PARKED_POOL.filter((s) => !s.priority))) {
    if (parkedDefsDraft.length >= 15) break;
    tryPark(spot);
  }
  const parkedVariants = rng.shuffle(PARKED_SPECS);
  parkedDefsDraft.forEach((pd, i) => {
    const spec = parkedVariants[i % parkedVariants.length];
    const isVan = spec.variant === 'parked_van';
    defs.push({
      id: pd.id, kind: 'car', variant: spec.variant,
      x: pd.spot.x, z: pd.spot.z, rotY: pd.spot.rotY,
      size: isVan ? 1.46 : spec.variant === 'parked_taxi' ? 1.22 : 1.2,
      score: isVan ? 110 : spec.variant === 'parked_taxi' ? 70 : 60,
      solidR: isVan ? 0.88 : 0.82,
      baseY: surfaceY(pd.spot.x, pd.spot.z),
      color: spec.color, color2: spec.color2,
    });
  });
  const parkedIds = parkedDefsDraft.map((p) => p.id);

  // ---- 9. Safe respawn pools -------------------------------------------------
  const spawnClear = (x: number, z: number): boolean => {
    for (const r of takenParkedRects) if (pointRectDist(x, z, r) < 2.2) return false;
    for (const p of pickupDefs) if (Math.hypot(p.x - x, p.z - z) < 2.2) return false;
    for (const g of goldSpots) if (Math.hypot(g.x - x, g.z - z) < 2.2) return false;
    for (const ld of lateDrops) if (Math.hypot(ld.x - x, ld.z - z) < (ld.kind === 'cargo' ? 4.6 : 2.6)) return false;
    if (Math.hypot(x - TRUCK_POS.x, z - TRUCK_POS.z) < 2.8) return false;
    return true;
  };
  const safeSpawns = SAFE_SPAWN_POOL.filter((p) => spawnClear(p.x, p.z));

  // ---- 10. Trees -------------------------------------------------------------
  const treeDefsSpecs: Array<{ variant: 'tree_round' | 'tree_cone' | 'tree_blossom'; x: number; z: number; color: string; color2: string }> = [];
  const TREE_LOOKS: Array<{ variant: 'tree_round' | 'tree_cone' | 'tree_blossom'; color: string; color2: string }> = [
    { variant: 'tree_round', color: '#4fc76a', color2: '#8be07b' },
    { variant: 'tree_cone', color: '#2fb98f', color2: '#63d9b4' },
    { variant: 'tree_blossom', color: '#ff9cc2', color2: '#ffd0e2' },
    { variant: 'tree_round', color: '#58c96b', color2: '#8ce17a' },
    { variant: 'tree_cone', color: '#35bf93', color2: '#7ce3c3' },
    { variant: 'tree_blossom', color: '#ffa1bd', color2: '#ffd6e0' },
  ];
  const treeClear = (x: number, z: number, r: number): boolean => {
    for (const b of buildingRects) if (pointRectDist(x, z, b.rect) < r + 0.45) return false;
    for (const ld of lateDrops) if (Math.hypot(ld.x - x, ld.z - z) < (ld.kind === 'cargo' ? 3.2 : 1.2)) return false;
    for (const lm of defs) {
      if (lm.kind !== 'landmark') continue;
      const lr = lm.variant === 'landmark_ferris' ? 5.9 : lm.variant === 'landmark_cupcake' ? 6.9 : 3.0;
      if (Math.hypot(lm.x - x, lm.z - z) < lr + r) return false;
    }
    if (Math.hypot(x - PARK_POND.x, z - PARK_POND.z) < PARK_POND.r + 0.5 + r) return false;
    if (x > PARK_PATH.x - PARK_PATH.halfW - r && x < PARK_PATH.x + PARK_PATH.halfW + r && z > PARK_PATH.z0 - r && z < PARK_PATH.z1 + r) return false;
    // sweet ring center + landmark
    if (Math.hypot(x - sweetCenter.x, z - sweetCenter.z) < 7.0 + r) return false;
    for (const g of goldSpots) if (Math.hypot(g.x - x, g.z - z) < 1.5 + r) return false;
    for (const p of pickupDefs) if (Math.hypot(p.x - x, p.z - z) < 1.6 + r) return false;
    for (const other of treeDefsSpecs) if (Math.hypot(other.x - x, other.z - z) < 2.6) return false;
    if (minPedRouteDist(x, z) < 0.23 + r + 0.28) return false;
    return true;
  };
  for (const b of BLOCKS) {
    const cx = (b.x0 + b.x1) / 2;
    const cz = (b.z0 + b.z1) / 2;
    const hw = (b.x1 - b.x0) / 2;
    const hd = (b.z1 - b.z0) / 2;
    const inset = 2.05;
    const cands: Vec2[] = [];
    const spanX = hw - 2.6;
    const spanZ = hd - 2.6;
    for (const f of [-0.62, -0.25, 0.25, 0.62]) {
      cands.push({ x: cx + f * spanX * 1.25, z: b.z0 + inset });
      cands.push({ x: cx + f * spanX * 1.25, z: b.z1 - inset });
      cands.push({ x: b.x0 + inset, z: cz + f * spanZ * 1.4 });
      cands.push({ x: b.x1 - inset, z: cz + f * spanZ * 1.4 });
    }
    const legal = rng.shuffle(cands).filter((p) => treeClear(p.x, p.z, 0.4));
    const want = b.id === 'B1' ? 3 + rng.int(3) : (b.x1 - b.x0 > 20 ? 2 + rng.int(3) : 1 + rng.int(3));
    for (const p of legal.slice(0, want)) {
      const look = rng.pick(TREE_LOOKS);
      treeDefsSpecs.push({ ...look, x: p.x, z: p.z });
    }
  }
  for (const t of treeDefsSpecs) {
    const size = t.variant === 'tree_blossom' ? 1.05 : t.variant === 'tree_round' ? 1.1 : 1.15;
    defs.push({
      id: nextId('tree'), kind: 'tree', variant: t.variant, x: t.x, z: t.z,
      rotY: Math.abs(t.x * 13.1 + t.z * 7.7) % 6.28,
      size, score: t.variant === 'tree_blossom' ? 30 : 36, solidR: 0.34,
      baseY: surfaceY(t.x, t.z), color: t.color, color2: t.color2,
    });
  }
  for (const palm of COAST_PALMS) {
    defs.push({
      id: nextId('tree'), kind: 'tree', variant: palm.variant, x: palm.x, z: palm.z,
      rotY: Math.abs(palm.x * 13.1 + palm.z * 7.7) % 6.28,
      size: 1.15, score: 36, solidR: 0.34, baseY: surfaceY(palm.x, palm.z),
      color: palm.color, color2: palm.color2,
    });
  }

  // ---- 11. Props -------------------------------------------------------------
  const propRect = takenParkedRects;
  const propClear = (x: number, z: number, r: number, opts: { loopMin?: number; pads?: boolean } = {}): boolean => {
    if (x < PLAY_BOUNDS.minX + 0.5 || x > PLAY_BOUNDS.maxX - 0.5 || z < PLAY_BOUNDS.minZ + 0.5 || z > PLAY_BOUNDS.maxZ - 0.5) return false;
    if (minPedRouteDist(x, z) < 0.23 + r + 0.1) return false;
    if (Math.hypot(x - PARK_HUB.x, z - PARK_HUB.z) < PARK_HUB.r + 0.8 + r) return false;
    if (Math.hypot(x - PARK_POND.x, z - PARK_POND.z) < PARK_POND.r + 0.35 + r) return false;
    if (x > PARK_PATH.x - PARK_PATH.halfW - r - 0.15 && x < PARK_PATH.x + PARK_PATH.halfW + r + 0.15 && z > PARK_PATH.z0 - r && z < PARK_PATH.z1 + r) return false;
    if (Math.hypot(x - FERRIS_POS.x, z - FERRIS_POS.z) < 7.0) return false;
    for (const b of buildingRects) if (pointRectDist(x, z, b.rect) < r + 0.28) return false;
    for (const ld of lateDrops) {
      if (Math.hypot(ld.x - x, ld.z - z) < (ld.kind === 'cargo' ? 2.9 + r : 0.75 + r)) return false;
    }
    for (const t of treeDefsSpecs) if (Math.hypot(t.x - x, t.z - z) < 0.5 + r) return false;
    for (const t of COAST_PALMS) if (Math.hypot(t.x - x, t.z - z) < 0.75 + r) return false;
    for (const pr of propRect) if (pointRectDist(x, z, pr) < r + 0.35) return false;
    if (opts.pads !== false) {
      for (const p of pickupDefs) if (Math.hypot(p.x - x, p.z - z) < r + 1.15) return false;
      for (const g of goldSpots) if (Math.hypot(g.x - x, g.z - z) < r + 1.2) return false;
      for (const s of SAFE_SPAWN_POOL) if (Math.hypot(s.x - x, s.z - z) < r + 1.25) return false;
    }
    if (Math.hypot(x - TRUCK_POS.x, z - TRUCK_POS.z) < r + 2.0) return false;
    for (const lm of defs) {
      if (lm.kind !== 'landmark') continue;
      if (Math.hypot(lm.x - x, lm.z - z) < r + (lm.variant === 'landmark_lighthouse' ? 3.2 : 3.6)) return false;
    }
    return true;
  };
  const placedProps: Array<{ x: number; z: number; r: number; id: string }> = [];
  const pushProp = (variant: string, x: number, z: number, opts: Partial<Omit<EntityDef, 'id' | 'variant' | 'x' | 'z'>> & { size: number; score: number; solidR: number; color: string }, r: number, rotY?: number): void => {
    const id = nextId(`prop_${variant}`);
    defs.push({ id, kind: 'prop', variant, x, z, rotY: rotY ?? 0, baseY: surfaceY(x, z), ...opts });
    placedProps.push({ x, z, r, id });
  };
  const propClearAll = (x: number, z: number, r: number, pads = true): boolean => {
    if (!propClear(x, z, r, { pads })) return false;
    for (const p of placedProps) if (Math.hypot(p.x - x, p.z - z) < p.r + r + 0.18) return false;
    return true;
  };

  // Street lamps: stable rhythm on main corners + boardwalk.
  for (const [x,z] of STREET_LAMPS) {
    pushProp('lamp', x, z, { size: 0.42, score: 15, solidR: 0.18, color: '#2d486e', color2: '#ffe58a' }, 0.2);
  }

  // Sidewalk furniture candidates around every block interior sidewalk ring (inset 1.42).
  interface PropCand { x: number; z: number; rotY: number }
  const sidewalkCands: PropCand[] = [];
  for (const b of BLOCKS) {
    const inset = 1.42;
    const fr = [0.07, 0.19, 0.31, 0.43, 0.57, 0.69, 0.81, 0.93];
    for (const f of fr) {
      const x = b.x0 + 2.3 + f * (b.x1 - b.x0 - 4.6);
      sidewalkCands.push({ x, z: b.z0 + inset, rotY: Math.PI });
      sidewalkCands.push({ x, z: b.z1 - inset, rotY: 0 });
      const z = b.z0 + 2.3 + f * (b.z1 - b.z0 - 4.6);
      sidewalkCands.push({ x: b.x0 + inset, z, rotY: Math.PI / 2 });
      sidewalkCands.push({ x: b.x1 - inset, z, rotY: -Math.PI / 2 });
    }
  }
  const pickSidewalk = (variant: string, count: number, r: number, make: (rotY: number, idx: number) => Partial<Omit<EntityDef, 'id' | 'variant' | 'x' | 'z'>> & { size: number; score: number; solidR: number; color: string }): void => {
    let placed = 0;
    for (const c of rng.shuffle(sidewalkCands)) {
      if (placed >= count) break;
      if (!propClearAll(c.x, c.z, r)) continue;
      pushProp(variant, c.x, c.z, make(c.rotY, placed), r, c.rotY);
      placed += 1;
    }
  };
  pickSidewalk('bench', 12, 0.42, (rotY) => ({ size: 0.55, score: 22, solidR: 0.42, rotY, color: '#c9844d', color2: '#ffb36b' }));
  pickSidewalk('trash', 12, 0.28, () => ({ size: 0.38, score: 12, solidR: 0.28, color: '#2f9f9b', color2: '#fff1d6' }));
  pickSidewalk('hydrant', 8, 0.24, () => ({ size: 0.32, score: 12, solidR: 0.24, color: '#ff5a5a', color2: '#ffd166' }));
  pickSidewalk('planter', 8, 0.34, () => ({ size: 0.48, score: 18, solidR: 0.34, color: '#ff9c6b', color2: '#59cc72' }));
  pickSidewalk('cone', 8, 0.22, () => ({ size: 0.3, score: 8, solidR: 0.22, color: '#ff7a3d', color2: '#fff6e5' }));

  // Starter clusters: a handful of small sidewalk edibles near every AI spawn so each
  // district opens with comparable easy food (player spawn keeps its busy central plaza).
  const starterVariants: Array<{ variant: string; r: number; make: () => Partial<Omit<EntityDef, 'id' | 'variant' | 'x' | 'z'>> & { size: number; score: number; solidR: number; color: string } }> = [
    { variant: 'trash', r: 0.28, make: () => ({ size: 0.38, score: 12, solidR: 0.28, color: '#2f9f9b', color2: '#fff1d6' }) },
    { variant: 'hydrant', r: 0.24, make: () => ({ size: 0.32, score: 12, solidR: 0.24, color: '#ff5a5a', color2: '#ffd166' }) },
    { variant: 'cone', r: 0.22, make: () => ({ size: 0.3, score: 8, solidR: 0.22, color: '#ff7a3d', color2: '#fff6e5' }) },
    { variant: 'planter', r: 0.34, make: () => ({ size: 0.48, score: 18, solidR: 0.34, color: '#ff9c6b', color2: '#59cc72' }) },
    { variant: 'bench', r: 0.42, make: () => ({ size: 0.55, score: 22, solidR: 0.42, rotY: 0, color: '#c9844d', color2: '#ffb36b' }) },
  ];
  for (let si = 1; si < initialSpawns.length; si++) {
    const sp = initialSpawns[si];
    const cands = rng.shuffle(sidewalkCands).filter((c) => {
      const d = Math.hypot(c.x - sp.x, c.z - sp.z);
      return d >= 2.2 && d <= 11.2;
    });
    let placedN = 0;
    for (const c of cands) {
      if (placedN >= 10) break;
      const sv = starterVariants[(si * 3 + placedN) % starterVariants.length];
      if (!propClearAll(c.x, c.z, sv.r)) continue;
      pushProp(sv.variant, c.x, c.z, sv.make(), sv.r, c.rotY);
      placedN += 1;
    }
  }

  // Food carts: park lawn + boardwalk spots.
  const cartCands: PropCand[] = [
    { x: -13.2, z: -32.8, rotY: 0.3 }, { x: -12.8, z: -43.2, rotY: 0.9 }, { x: -28.6, z: -43.4, rotY: -0.4 },
    { x: -29.6, z: -32.4, rotY: 1.1 }, { x: -21.5, z: -31.6, rotY: 0.1 }, { x: -29.2, z: -39.2, rotY: 2.2 },
    { x: 66.9, z: -40, rotY: Math.PI / 2 }, { x: 66.9, z: -29, rotY: Math.PI / 2 }, { x: 66.9, z: -18.5, rotY: Math.PI / 2 },
    { x: 66.9, z: -8, rotY: Math.PI / 2 }, { x: 66.9, z: 12.8, rotY: Math.PI / 2 }, { x: 66.9, z: 24, rotY: Math.PI / 2 },
    { x: 66.9, z: 37.5, rotY: Math.PI / 2 }, { x: 66.9, z: 41.5, rotY: Math.PI / 2 },
  ];
  const cartSpecs = rng.shuffle(CART_SPECS).slice(0, 4);
  let cartsPlaced = 0;
  for (const c of rng.shuffle(cartCands)) {
    if (cartsPlaced >= 4) break;
    if (!propClearAll(c.x, c.z, 0.9, false)) continue;
    if (placedProps.some((p) => Math.hypot(p.x - c.x, p.z - c.z) < p.r + 1.2)) continue;
    const spec = cartSpecs[cartsPlaced % cartSpecs.length];
    pushProp('cart', c.x, c.z, { size: 1.55, score: 140, solidR: 0.85, rotY: c.rotY, color: spec.color, color2: spec.color2, label: spec.label }, 0.9, c.rotY);
    cartsPlaced += 1;
  }

  // Beach set: umbrellas, sandcastles, beach balls.
  const beachCands: PropCand[] = [];
  for (const x of [70.4, 73.2, 75.9]) {
    for (let z = -43; z <= 43; z += 5.3) {
      const zz = z + (Math.abs(x - 73.2) < 0.5 ? 2.1 : 0);
      if (Math.hypot(x - PIER_CENTER.x, zz - PIER_CENTER.z) < 7.4) continue;
      beachCands.push({ x, z: zz, rotY: rng.range(0, TAU) });
    }
  }
  const beachGap = (x: number, z: number, r: number): boolean => {
    for (const p of placedProps) if (Math.hypot(p.x - x, p.z - z) < p.r + r + 0.5) return false;
    return true;
  };
  const umbrellaCols: Array<[string, string]> = [['#ff7a6e', '#fff1c1'], ['#36c8c8', '#fff1c1'], ['#ffd166', '#ff7a6e'], ['#ff8fb1', '#fff1c1'], ['#7cc8ff', '#ffe066'], ['#44cfd0', '#ff8b72']];
  let placedU = 0;
  for (const c of rng.shuffle(beachCands)) {
    if (placedU >= 6) break;
    if (!propClearAll(c.x, c.z, 0.45, false) || !beachGap(c.x, c.z, 0.5)) continue;
    const col = umbrellaCols[placedU % umbrellaCols.length];
    pushProp('umbrella', c.x, c.z, { size: 0.8, score: 30, solidR: 0.45, rotY: c.rotY, color: col[0], color2: col[1] }, 0.5, c.rotY);
    placedU += 1;
  }
  let placedS = 0;
  for (const c of rng.shuffle(beachCands)) {
    if (placedS >= 3) break;
    if (!propClearAll(c.x, c.z, 0.6, false) || !beachGap(c.x, c.z, 0.75)) continue;
    pushProp('sandcastle', c.x, c.z, { size: 0.95, score: 45, solidR: 0.6, color: '#f0c273', color2: '#ffe5aa' }, 0.65, c.rotY);
    placedS += 1;
  }
  const ballCols: Array<[string, string]> = [['#ff7a6e', '#fff1c1'], ['#36c8c8', '#ffe066'], ['#ffd166', '#ff7a6e'], ['#ff8fb1', '#ffffff'], ['#7cc8ff', '#fff1c1'], ['#44cfd0', '#ff7a6e']];
  let placedB = 0;
  for (const c of rng.shuffle(beachCands)) {
    if (placedB >= 6) break;
    if (!propClearAll(c.x, c.z, 0.3, false) || !beachGap(c.x, c.z, 0.45)) continue;
    const col = ballCols[placedB % ballCols.length];
    pushProp('beachball', c.x, c.z, { size: 0.38, score: 14, solidR: 0.3, color: col[0], color2: col[1] }, 0.35, c.rotY);
    placedB += 1;
  }

  // Parked ice-cream truck on the boardwalk (stable id).
  defs.push({
    id: 'truck_01', kind: 'car', variant: 'truck', x: TRUCK_POS.x, z: TRUCK_POS.z, rotY: Math.PI / 2,
    size: 1.55, score: 160, solidR: 0.95, baseY: 0.13, color: '#ff8fb1', color2: '#fff1c1', accent: '#36c8c8', label: '冰淇淋',
  });

  // ---- 12. Pedestrians --------------------------------------------------------
  let pedCount = 0;
  for (const plan of PED_ROUTE_PLAN) {
    const len = routeLength(plan.routeId);
    const jitter = rng.range(0, 1 / plan.count);
    for (let k = 0; k < plan.count; k++) {
      const frac = (k + 0.35 + jitter + ((pedCount * 0.37) % 1) * 0.25) / plan.count;
      const startDist = (((frac % 1) + 1) % 1) * len;
      const c = PED_COLORS[(pedCount + rng.int(PED_COLORS.length)) % PED_COLORS.length];
      defs.push({
        id: nextId('ped'), kind: 'ped', variant: PED_VARIANTS[pedCount % PED_VARIANTS.length],
        x: 0, z: 0, rotY: 0, size: 0.34, score: 10, solidR: 0, baseY: BLOCK_TOP_Y,
        color: c[0], color2: c[1], routeId: plan.routeId, startDist,
        speed: 1.15 + ((pedCount * 7) % 11) * 0.04 + rng.range(-0.03, 0.03),
      });
      pedCount += 1;
    }
  }

  // ---- 13. Moving traffic -----------------------------------------------------
  const carColors = rng.shuffle(CAR_COLORS);
  CAR_ROUTE_PLAN.forEach((plan, i) => {
    const len = routeLength(plan.routeId);
    const speed = plan.variant === 'van' ? 4.7 : plan.variant === 'taxi' ? 5.5 : 5.2;
    // Two cars are framed near the opening intersection so live traffic is always visible on spawn.
    let fraction: number;
    if (plan.routeId === 'car_center_s') {
      const zAt = -6.4 - rng.range(0, 3.2); // heading +Z
      const z0 = zAt - speed * 0.35;
      fraction = (z0 + 51.5) / len;
    } else if (plan.routeId === 'car_center_n') {
      const zAt = 5.4 + rng.range(0, 3.0); // heading -Z
      const z0 = zAt + speed * 0.35;
      fraction = (51.5 - z0) / len;
    } else if (plan.routeId === 'car_main_w2') {
      const xAt = -7.5 - rng.range(0, 3.5);
      const x0 = xAt + speed * 0.35;
      fraction = (57.6 - x0) / len;
    } else {
      fraction = rng.range(0.05, 0.95);
    }
    const col = carColors[i % carColors.length];
    defs.push({
      id: nextId('car'), kind: 'car', variant: plan.variant, x: 0, z: 0, rotY: 0,
      size: plan.variant === 'van' ? 1.46 : plan.variant === 'taxi' ? 1.22 : 1.2,
      score: plan.variant === 'van' ? 110 : plan.variant === 'taxi' ? 70 : 60,
      solidR: 0.82, baseY: 0.035, color: col[0], color2: col[1], routeId: plan.routeId,
      startDist: fraction * len, speed,
    });
  });

  // ---- 14. Hole defs + assertions on counts ---------------------------------
  const holes: HoleDef[] = HOLE_DEFS.map((h, i) => ({
    ...h,
    spawnX: initialSpawns[i]?.x ?? h.spawnX,
    spawnZ: initialSpawns[i]?.z ?? h.spawnZ,
  }));

  const blockThemes: MapLayout['blockThemes'] = {};
  for (const b of BLOCKS) blockThemes[b.id] = themes[b.id];

  const roundDur = ROUND_DURATION.race;
  const spawnAt = roundDur - LATE_EVENT_TIME_LEFT;
  const late = { warnAt: spawnAt - LATE_WARN_LEAD, spawnAt, drops: lateDrops, zones: lateZones };

  const layout: MapLayout = {
    version: MAPGEN_VERSION,
    mapSeed: mapSeed >>> 0,
    entities: defs,
    entityMap: Object.fromEntries(defs.map((d) => [d.id, d])),
    entityIds: defs.map((d) => d.id),
    pickups: pickupDefs,
    routes: ROUTES,
    holes,
    playerSpawns: safeSpawns.length ? safeSpawns : [{ x: 10, z: 0 }],
    aiSpawns: safeSpawns.length ? safeSpawns : [{ x: -10, z: 0 }],
    parkedIds,
    landmarkIds: [...LANDMARK_IDS],
    goldIds: [...GOLD_IDS],
    blockThemes,
    late,
    fallback: false,
    attempts: attempt + 1,
  };
  return layout;
}

// ---------------------------------------------------------------------------
// Validation (run on every generated candidate; issues → retry / fallback)
// ---------------------------------------------------------------------------
export interface MapSummary {
  seed: number;
  version: number;
  issues: string[];
  fallback: boolean;
  attempts: number;
  fingerprint: string;
  counts: Record<string, number>;
  landmarks: Array<{ id: string; x: number; z: number }>;
  holes: Array<{ id: string; x: number; z: number }>;
  lateZones: Array<{ x: number; z: number }>;
  lateDrops: Array<{ entityId: string; kind: string; x: number; z: number }>;
  blockThemes: Record<string, string>;
  starter: Array<{ id: string; immediate: number; immediateNear: number; potential: number; near: number }>;
  pickupTypes: Record<string, number>;
  desc: {
    immediatePerSpawn: number[];
    immediateNearPerSpawn: number[];
    potentialPerSpawn: number[];
    smallPerSpawn: number[];
    houses: number; shops: number; larges: number; talls: number;
    parked: number; trees: number; props: number; peds: number; movingCars: number;
    themes: string;
  };
}

export function validateMap(layout: MapLayout): string[] {
  const issues: string[] = [];
  const defs = layout.entities;
  const byId = layout.entityMap;
  const seen = new Set<string>();
  for (const d of defs) {
    if (seen.has(d.id)) issues.push(`duplicate entity id ${d.id}`);
    seen.add(d.id);
    if (!/^[a-z]+(_[a-z0-9]+)*_\d+$|^landmark_[a-z]+$|^truck_\d+$/.test(d.id)) issues.push(`unexpected id format ${d.id}`);
    if (!Number.isFinite(d.x) || !Number.isFinite(d.z)) issues.push(`${d.id} non-finite position`);
  }
  const count = (fn: (d: EntityDef) => boolean): number => defs.filter(fn).length;
  const landmarks = defs.filter((d) => d.kind === 'landmark');
  const buildings = defs.filter((d) => d.kind === 'house' || d.kind === 'building' || d.kind === 'tall');
  const parked = defs.filter((d) => d.id.startsWith('parked_'));
  const peds = defs.filter((d) => d.kind === 'ped');
  const movingCars = defs.filter((d) => d.kind === 'car' && d.routeId);
  const cargos = defs.filter((d) => d.kind === 'cargo');
  const drops = defs.filter((d) => d.kind === 'drop');
  const gold = defs.filter((d) => d.kind === 'gold');
  if (landmarks.length !== 3 || layout.landmarkIds.join(',') !== LANDMARK_IDS.join(',')) issues.push('landmark set invalid');
  if (buildings.length !== 46) issues.push(`building count ${buildings.length} != 46`);
  if (parked.length !== 15) issues.push(`parked count ${parked.length} != 15`);
  if (parked.some((p, i) => p.id !== PARKED_CAR_IDS[i])) issues.push('parked ids not sequential');
  if (peds.length !== PED_ROUTE_PLAN.reduce((a, p) => a + p.count, 0)) issues.push(`ped count ${peds.length}`);
  if (movingCars.length !== CAR_ROUTE_PLAN.length) issues.push(`moving car count ${movingCars.length}`);
  if (gold.length !== 8 || layout.goldIds.join(',') !== GOLD_IDS.join(',')) issues.push('gold set invalid');
  if (cargos.length !== LATE_CARGO_COUNT) issues.push(`cargo count ${cargos.length}`);
  if (drops.length !== LATE_CARGO_COUNT * LATE_DROP_PER_ZONE) issues.push(`drop count ${drops.length}`);
  if (layout.pickups.length !== 8 || layout.pickups.some((p, i) => p.id !== PICKUP_IDS[i])) issues.push('pickup ids invalid');
  if (layout.holes.length !== 4 || layout.holes[0].id !== 'player' || layout.holes[0].spawnX !== 0 || layout.holes[0].spawnZ !== 0) issues.push('hole spawns invalid');

  // ---- Building / landmark geometry ---------------------------------------
  const big: Array<{ d: EntityDef; rect: Rect }> = [];
  for (const d of [...buildings, ...landmarks]) {
    const rect = rectFromCenter(d.x, d.z, (d.w ?? 4) / 2, (d.d ?? 4) / 2);
    big.push({ d, rect });
    if (d.kind !== 'landmark' || d.variant !== 'landmark_lighthouse') {
      const blk = BLOCKS.find((b) => d.x >= b.x0 && d.x <= b.x1 && d.z >= b.z0 && d.z <= b.z1);
      if (!blk) {
        issues.push(`${d.id} outside blocks`);
      } else {
        // footprint must stay inside the block interior (>= 1.55m from curb)
        if (rect.x0 < blk.x0 + 1.55 || rect.x1 > blk.x1 - 1.55 || rect.z0 < blk.z0 + 1.55 || rect.z1 > blk.z1 - 1.55) {
          issues.push(`${d.id} crosses block edge`);
        }
        if (d.kind !== 'landmark' && (d.x < blk.x0 + 2 || d.x > blk.x1 - 2 || d.z < blk.z0 + 2 || d.z > blk.z1 - 2)) {
          issues.push(`${d.id} outside inner block`);
        }
      }
    }
    if (d.kind !== 'landmark') {
      if (Math.hypot(d.x - PARK_HUB.x, d.z - PARK_HUB.z) < 6.1) issues.push(`${d.id} overlaps park hub clearance`);
      if (pointRectDist(PARK_POND.x, PARK_POND.z, rect) < 2.45) issues.push(`${d.id} overlaps pond`);
    }
  }
  for (let i = 0; i < big.length; i++) {
    for (let j = i + 1; j < big.length; j++) {
      const a = big[i];
      const b = big[j];
      const gapX = Math.max(a.rect.x0 - b.rect.x1, b.rect.x0 - a.rect.x1);
      const gapZ = Math.max(a.rect.z0 - b.rect.z1, b.rect.z0 - a.rect.z1);
      if (gapX < 0.2 && gapZ < 0.2) issues.push(`overlap ${a.d.id}/${b.d.id}`);
    }
  }
  // landmarks: clock in the sweet block center, clear ring, min spacing
  const clock = byId[LANDMARK_IDS[1]];
  const sweetId = Object.keys(layout.blockThemes).find((id) => layout.blockThemes[id] === 'sweet');
  if (!sweetId) issues.push('no sweet block for clock landmark');
  else {
    const sb = BLOCKS.find((b) => b.id === sweetId)!;
    const c = blockCenter(sb);
    if (Math.hypot(clock.x - c.x, clock.z - c.z) > 0.05) issues.push('clock landmark not centred on sweet block');
  }
  if (layout.blockThemes.B1 !== 'park') issues.push('B1 must stay the park block');
  for (let i = 0; i < landmarks.length; i++) {
    for (let j = i + 1; j < landmarks.length; j++) {
      if (Math.hypot(landmarks[i].x - landmarks[j].x, landmarks[i].z - landmarks[j].z) < 18) issues.push('landmarks too close');
    }
    const lm = landmarks[i];
    if (Math.hypot(lm.x, lm.z) > 95 || lm.x < PLAY_BOUNDS.minX || lm.x > PLAY_BOUNDS.maxX) issues.push(`${lm.id} unreachable bounds`);
    // clear approach ring: no building within solidR + 2.6
    for (const bd of buildings) {
      const dist = pointRectDist(lm.x, lm.z, rectFromCenter(bd.x, bd.z, (bd.w ?? 4) / 2, (bd.d ?? 4) / 2));
      if (dist < 2.6) issues.push(`${lm.id} hemmed in by ${bd.id}`);
    }
  }
  const ferris = byId[LANDMARK_IDS[0]];
  if (!ferris || Math.hypot(ferris.x - FERRIS_POS.x, ferris.z - FERRIS_POS.z) > 0.01) issues.push('ferris not at park hub');
  const light = byId[LANDMARK_IDS[2]];
  if (!light || Math.abs(light.x - LIGHTHOUSE_POS.x) > 0.01 || Math.abs(light.z - LIGHTHOUSE_POS.z) > 0.01) issues.push('lighthouse off pier');

  // ---- static solids on ped loops & late zone spacing ---------------------
  const pedObstacles: Array<{ id: string; kind: 'aabb' | 'circle'; hx: number; hz: number; r: number; x: number; z: number }> = [];
  for (const d of defs) {
    if (d.kind === 'house' || d.kind === 'building' || d.kind === 'tall' || d.kind === 'cargo') {
      pedObstacles.push({ id: d.id, kind: 'aabb', hx: (d.w ?? 4) / 2, hz: (d.d ?? 4) / 2, r: 0, x: d.x, z: d.z });
    } else if (d.kind === 'landmark') {
      const r = d.variant === 'landmark_ferris' ? 3.5 : d.variant === 'landmark_cupcake' ? 3.2 : 2.95;
      pedObstacles.push({ id: d.id, kind: 'circle', hx: 0, hz: 0, r, x: d.x, z: d.z });
    } else if (d.kind === 'tree') {
      pedObstacles.push({ id: d.id, kind: 'circle', hx: 0, hz: 0, r: 0.24, x: d.x, z: d.z });
    } else if (d.kind === 'car' && !d.routeId) {
      pedObstacles.push({ id: d.id, kind: 'circle', hx: 0, hz: 0, r: d.solidR, x: d.x, z: d.z });
    } else if (d.kind === 'drop') {
      pedObstacles.push({ id: d.id, kind: 'circle', hx: 0, hz: 0, r: 0.45, x: d.x, z: d.z });
    }
  }
  const pedClear = (x: number, z: number): number => {
    let min = Infinity;
    for (const ob of pedObstacles) {
      const dx = x - ob.x;
      const dz = z - ob.z;
      let c: number;
      if (ob.kind === 'aabb') {
        const qx = Math.abs(dx) - ob.hx;
        const qz = Math.abs(dz) - ob.hz;
        c = qx < 0 && qz < 0 ? Math.max(qx, qz) : Math.hypot(Math.max(qx, 0), Math.max(qz, 0));
      } else c = Math.hypot(dx, dz) - ob.r;
      if (c < min) min = c;
    }
    return min;
  };
  for (const r of ALL_PED_ROUTES) {
    for (const s of r.segs) {
      const len = Math.hypot(s[2] - s[0], s[3] - s[1]);
      const n = Math.max(1, Math.ceil(len / 0.35));
      for (let k = 0; k <= n; k++) {
        const t = k / n;
        const x = s[0] + (s[2] - s[0]) * t;
        const z = s[1] + (s[3] - s[1]) * t;
        if (pedClear(x, z) < 0.02) {
          issues.push(`ped route ${r.id} blocked near (${x.toFixed(1)},${z.toFixed(1)})`);
          break;
        }
      }
    }
  }
  // initial peds should not start inside a hole's local panic ring
  for (const p of peds) {
    const pose = sampleRoute(p.routeId!, p.startDist ?? 0);
    for (const h of layout.holes) {
      if (Math.hypot(pose.x - h.spawnX, pose.z - h.spawnZ) < 4.15) issues.push(`${p.id} starts next to ${h.id}`);
    }
  }

  // ---- pickups / spawns / resources ----------------------------------------
  const allSpawns: Array<{ id: string; x: number; z: number }> = layout.holes.map((h) => ({ id: h.id, x: h.spawnX, z: h.spawnZ }));
  if (!Array.isArray(layout.playerSpawns) || layout.playerSpawns.length < 10) issues.push('player respawn pool too small');
  if (!Array.isArray(layout.aiSpawns) || layout.aiSpawns.length < 10) issues.push('ai respawn pool too small');
  for (let i = 0; i < layout.holes.length; i++) {
    for (let j = i + 1; j < layout.holes.length; j++) {
      const a = layout.holes[i];
      const b = layout.holes[j];
      if (Math.hypot(a.spawnX - b.spawnX, a.spawnZ - b.spawnZ) < 14) issues.push('hole spawns too close');
    }
  }
  const typeCounts: Record<string, number> = { magnet: 0, boost: 0, double: 0 };
  layout.pickups.forEach((p, i) => {
    typeCounts[p.type] = (typeCounts[p.type] ?? 0) + 1;
    if (
      !Number.isFinite(p.x) ||
      !Number.isFinite(p.z) ||
      p.x < PLAY_BOUNDS.minX ||
      p.x > PLAY_BOUNDS.maxX ||
      p.z < PLAY_BOUNDS.minZ ||
      p.z > PLAY_BOUNDS.maxZ
    ) {
      issues.push(`${p.id} bad pos`);
    }
    for (const b of big) if (pointRectDist(p.x, p.z, b.rect) < 1.1) issues.push(`${p.id} inside ${b.d.id}`);
    for (const d of defs) if ((d.kind === 'tree' || d.kind === 'prop') && pointRectDist(p.x, p.z, rectFromCenter(d.x, d.z, d.solidR, d.solidR)) < 0.75) issues.push(`${p.id} overlaps ${d.id}`);
    for (const h of layout.holes) {
      const d = Math.hypot(p.x - h.spawnX, p.z - h.spawnZ);
      if (d < 3.0) issues.push(`${p.id} auto-collected by ${h.id}`);
    }
    for (let j = 0; j < i; j++) if (Math.hypot(p.x - layout.pickups[j].x, p.z - layout.pickups[j].z) < 2.4) issues.push(`${p.id} too close to ${layout.pickups[j].id}`);
  });
  if (typeCounts.magnet !== 3 || typeCounts.boost !== 3 || typeCounts.double !== 2) issues.push('pickup type mix invalid');
  const spawnImmediate: number[] = [];
  const spawnPotential: number[] = [];
  const spawnNear: number[] = [];
  for (const h of layout.holes) {
    const nearPickup = layout.pickups.some((p) => Math.hypot(p.x - h.spawnX, p.z - h.spawnZ) <= 20);
    if (!nearPickup) issues.push(`${h.id} has no nearby pickup`);
    const food = starterFood(defs, h.spawnX, h.spawnZ);
    spawnImmediate.push(food.immediate);
    spawnPotential.push(food.potential);
    spawnNear.push(food.immediateNear);
  }
  const minImmediate = Math.min(...spawnImmediate);
  const maxImmediate = Math.max(...spawnImmediate);
  const minPotential = Math.min(...spawnPotential);
  const maxPotential = Math.max(...spawnPotential);
  const minNear = Math.min(...spawnNear);
  // The starting hole has radius 0.92: it needs real immediately-edible food, not only 1.25m runway.
  if (minImmediate < 8) issues.push(`spawn has only ${minImmediate} immediately-edible items at r=${START_RADIUS}`);
  if (maxImmediate > minImmediate * 2.2 + 2) issues.push(`immediate starter resources lopsided (${spawnImmediate.join('/')})`);
  if (minNear < 3) issues.push(`spawn has only ${minNear} immediate edibles within 8m`);
  if (minPotential < 10) issues.push(`spawn has only ${minPotential} soon-edible items`);
  if (maxPotential > minPotential * 1.9 + 2) issues.push(`potential starter resources lopsided (${spawnPotential.join('/')})`);

  // ---- gold ---------------------------------------------------------------
  const quads = new Set<string>();
  for (const g of gold) {
    quads.add(`${g.x >= 0 ? 'e' : 'w'}${g.z >= 0 ? 's' : 'n'}`);
    for (const b of big) if (pointRectDist(g.x, g.z, b.rect) < 1.0) issues.push(`${g.id} inside ${b.d.id}`);
    for (const p of layout.pickups) if (Math.hypot(g.x - p.x, g.z - p.z) < 2.0) issues.push(`${g.id} too close to ${p.id}`);
    for (const ld of layout.late.drops) if (Math.hypot(g.x - ld.x, g.z - ld.z) < 2.6) issues.push(`${g.id} too close to late drop`);
    for (const h of layout.holes) if (Math.hypot(g.x - h.spawnX, g.z - h.spawnZ) < 2.2) issues.push(`${g.id} on spawn`);
  }
  if (quads.size < 3) issues.push('gold not spread across map');

  // ---- parked cars ---------------------------------------------------------
  if (parked.length === 15) {
    const rects: Rect[] = [];
    parked.forEach((d, i) => {
      const rect = parkedWorstRect(d.x, d.z, d.rotY);
      rects.push(rect);
      const rr = expandRect(rect, 0.18);
      if (Math.abs(Math.sin(2 * d.rotY)) > 1e-6) issues.push(`${d.id} not axis aligned`);
      if (rectOverlap(rect, { x0: -999, x1: 999, z0: -999, z1: 999 })) {
        for (const b of BLOCKS) if (rectOverlap(rect, { x0: b.x0, x1: b.x1, z0: b.z0, z1: b.z1 })) issues.push(`${d.id} inside block ${b.id}`);
      }
      if (rect.x0 < PLAY_BOUNDS.minX || rect.x1 > PLAY_BOUNDS.maxX || rect.z0 < PLAY_BOUNDS.minZ || rect.z1 > PLAY_BOUNDS.maxZ) issues.push(`${d.id} outside bounds`);
      let minLane = Infinity;
      for (const s of LANE_SAMPLES) minLane = Math.min(minLane, orientedGap(s.x, s.z, d.x, d.z, d.rotY, 1.28, 0.61) - LANE_HALF);
      if (minLane < 0.04) issues.push(`${d.id} blocks moving lane (${minLane.toFixed(2)})`);
      for (const r of INTERSECTION_RECTS) if (rectOverlap(rr, r)) issues.push(`${d.id} in intersection`);
      for (const r of CROSSWALK_RECTS) if (rectOverlap(rr, r)) issues.push(`${d.id} on crosswalk`);
      for (const r of STOP_RECTS) if (rectOverlap(rr, r)) issues.push(`${d.id} on stop line`);
      const routeRect = expandRect(rect, 0.32);
      for (const r of ALL_PED_ROUTES) for (const s of r.segs) if (segHitsRect(s[0], s[1], s[2], s[3], routeRect)) issues.push(`${d.id} on ped route ${r.id}`);
      for (const p of layout.pickups) if (pointRectDist(p.x, p.z, rect) < 1.1) issues.push(`${d.id} on ${p.id}`);
      for (const g of gold) if (pointRectDist(g.x, g.z, rect) < 0.9) issues.push(`${d.id} on ${g.id}`);
      for (const h of layout.holes) if (pointRectDist(h.spawnX, h.spawnZ, rect) < 2.4) issues.push(`${d.id} on spawn ${h.id}`);
      for (const ld of layout.late.drops) if (pointRectDist(ld.x, ld.z, rect) < (ld.kind === 'cargo' ? 2.3 : 1.0)) issues.push(`${d.id} on late drop`);
      for (let j = 0; j < i; j++) if (rectOverlap(expandRect(rect, 0.22), rects[j])) issues.push(`${d.id} overlaps ${parked[j].id}`);
    });
  }

  // ---- late drops ---------------------------------------------------------
  const late = layout.late;
  if (Math.abs(late.spawnAt - (ROUND_DURATION.race - LATE_EVENT_TIME_LEFT)) > 1e-6) issues.push('late spawn time invalid');
  if (Math.abs(late.warnAt - (late.spawnAt - LATE_WARN_LEAD)) > 1e-6) issues.push('late warn time invalid');
  const zoneIds = new Set(late.drops.map((d) => d.zone));
  if (zoneIds.size !== LATE_CARGO_COUNT) issues.push('late zones incomplete');
  for (const zd of late.drops) {
    const d = byId[zd.entityId];
    if (!d) { issues.push(`late drop missing def ${zd.entityId}`); continue; }
    if (d.kind !== zd.kind) issues.push(`${zd.entityId} kind mismatch`);
    if (Math.hypot(d.x - zd.x, d.z - zd.z) > 1e-6) issues.push(`${zd.entityId} pos mismatch`);
    if (!pointInBlock(d.x, d.z)) issues.push(`${zd.entityId} not inside a block lot`);
    const rrect = rectFromCenter(d.x, d.z, d.kind === 'cargo' ? 1.3 : 0.35, d.kind === 'cargo' ? 2.4 : 0.35);
    for (const bg of big) if (rectOverlap(expandRect(rrect, 0.35), bg.rect)) issues.push(`${zd.entityId} overlaps ${bg.d.id}`);
    if (d.kind === 'drop') {
      const cg = byId[`cargo_${String(zd.zone + 1).padStart(2, '0')}`];
      if (cg && pointRectDist(cg.x, cg.z, rectFromCenter(d.x, d.z, 1.3, 2.4)) < 0.75) issues.push(`${zd.entityId} overlaps cargo`);
    }
    for (const h of layout.holes) {
      const need = d.kind === 'cargo' ? 4.2 : 2.6;
      if (Math.hypot(d.x - h.spawnX, d.z - h.spawnZ) < need) issues.push(`${zd.entityId} too close to spawn ${h.id}`);
    }
    for (const p of layout.pickups) if (Math.hypot(d.x - p.x, d.z - p.z) < 2.2) issues.push(`${zd.entityId} on pickup`);
    for (const g of gold) if (Math.hypot(d.x - g.x, d.z - g.z) < 2.4) issues.push(`${zd.entityId} on gold`);
    for (const t of defs) if ((t.kind === 'tree' || t.kind === 'prop') && Math.hypot(t.x - d.x, t.z - d.z) < 0.9 + t.solidR) issues.push(`${zd.entityId} overlaps ${t.id}`);
  }
  const zones = late.zones;
  if (zones.length !== LATE_CARGO_COUNT) issues.push('late zones array invalid');
  for (let i = 0; i < zones.length; i++) {
    for (let j = i + 1; j < zones.length; j++) {
      if (Math.hypot(zones[i].x - zones[j].x, zones[i].z - zones[j].z) < 20) issues.push('late zones too close');
    }
  }
  if (zones.length === 3) {
    const angs = zones.map((z) => Math.atan2(z.z, z.x - 5)).sort((a, b) => a - b);
    for (let i = 0; i < 3; i++) {
      const a = angs[i];
      const b = i + 1 < 3 ? angs[i + 1] : angs[0] + TAU;
      if (b - a < (48 * Math.PI) / 180) issues.push('late zones not spread in different directions');
    }
  }
  // mixed kinds: cargo must sit on three distinct zones, two drops per zone
  for (let z = 0; z < LATE_CARGO_COUNT; z++) {
    if (late.drops.filter((d) => d.zone === z && d.kind === 'cargo').length !== 1) issues.push(`zone ${z} cargo count`);
    if (late.drops.filter((d) => d.zone === z && d.kind === 'drop').length !== 2) issues.push(`zone ${z} drop count`);
  }

  // ---- sanity on counts -----------------------------------------------------
  if (count((d) => d.kind === 'prop') < 45) issues.push('too few props');
  if (count((d) => d.kind === 'tree') < 26) issues.push('too few trees');
  return issues;
}

// ---------------------------------------------------------------------------
// Public entry: finite retries + deterministic playable fallback
// ---------------------------------------------------------------------------
const layoutCache = new Map<number, MapLayout>();
const CACHE_LIMIT = 16;

export function generateMap(mapSeed: number): MapLayout {
  const seed = mapSeed >>> 0;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const layout = buildMap(seed, attempt);
    const issues = validateMap(layout);
    if (issues.length === 0) {
      layout.attempts = attempt + 1;
      layout.fallback = false;
      return layout;
    }
  }
  return buildFallbackLayout(seed);
}

export function buildFallbackLayout(requestedSeed = FALLBACK_MAP_SEED): MapLayout {
  // The fallback is a fixed, conservative city: same generator with a known-good seed.
  // It is validated too; if it ever fails we still return it flagged so tests catch it.
  let last: MapLayout | null = null;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const fb = buildMap(FALLBACK_MAP_SEED, attempt);
    fb.mapSeed = requestedSeed >>> 0;
    fb.fallback = true;
    fb.attempts = attempt + 1;
    last = fb;
    if (validateMap(fb).length === 0) return fb;
  }
  return last as MapLayout;
}

/** Test/diagnostic helper: validation issues of each generation attempt for a seed. */
export function inspectMapAttempts(mapSeed: number, attempts = MAX_ATTEMPTS): Array<{ attempt: number; issues: string[] }> {
  const out: Array<{ attempt: number; issues: string[] }> = [];
  for (let i = 0; i < attempts; i++) {
    const layout = buildMap(mapSeed >>> 0, i);
    out.push({ attempt: i + 1, issues: validateMap(layout) });
  }
  return out;
}

export function getCachedMap(mapSeed: number): MapLayout {
  const seed = mapSeed >>> 0;
  const hit = layoutCache.get(seed);
  if (hit) return hit;
  const layout = generateMap(seed);
  if (layoutCache.size >= CACHE_LIMIT) {
    const first = layoutCache.keys().next().value;
    if (first !== undefined) layoutCache.delete(first);
  }
  layoutCache.set(seed, layout);
  return layout;
}

function fnv1a(str: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** Deterministic fingerprint of everything that defines a layout's identity. */
export function layoutFingerprint(layout: MapLayout): string {
  const parts: string[] = [`v${layout.version}`, `seed${layout.mapSeed}`, layout.fallback ? 'fb' : 'gen'];
  for (const id of Object.keys(layout.blockThemes).sort()) parts.push(`${id}:${layout.blockThemes[id]}`);
  for (const d of layout.entities) {
    parts.push(`${d.id},${d.kind},${d.variant},${d.x.toFixed(2)},${d.z.toFixed(2)},${(d.rotY ?? 0).toFixed(2)},${(d.w ?? 0).toFixed(2)},${(d.d ?? 0).toFixed(2)},${d.startDist !== undefined ? d.startDist.toFixed(1) : ''},${d.score}`);
  }
  for (const p of layout.pickups) parts.push(`${p.id},${p.type},${p.x.toFixed(2)},${p.z.toFixed(2)}`);
  for (const h of layout.holes) parts.push(`${h.id},${h.spawnX.toFixed(2)},${h.spawnZ.toFixed(2)}`);
  for (const l of layout.late.drops) parts.push(`${l.entityId},${l.kind},${l.x.toFixed(2)},${l.z.toFixed(2)}`);
  return fnv1a(parts.join('|'));
}

export function summarizeMap(layout: MapLayout): MapSummary {
  const counts: Record<string, number> = {};
  for (const d of layout.entities) counts[d.kind] = (counts[d.kind] ?? 0) + 1;
  const pickupTypes: Record<string, number> = {};
  for (const p of layout.pickups) pickupTypes[p.type] = (pickupTypes[p.type] ?? 0) + 1;
  const starterDetails = layout.holes.map((h) => ({ id: h.id, ...starterFood(layout.entities, h.spawnX, h.spawnZ) }));
  return {
    seed: layout.mapSeed,
    version: layout.version,
    issues: validateMap(layout),
    fallback: layout.fallback,
    attempts: layout.attempts,
    fingerprint: layoutFingerprint(layout),
    counts,
    landmarks: layout.entities.filter((d) => d.kind === 'landmark').map((d) => ({ id: d.id, x: +d.x.toFixed(2), z: +d.z.toFixed(2) })),
    holes: layout.holes.map((h) => ({ id: h.id, x: +h.spawnX.toFixed(2), z: +h.spawnZ.toFixed(2) })),
    lateZones: layout.late.zones.map((z) => ({ x: +z.x.toFixed(2), z: +z.z.toFixed(2) })),
    lateDrops: layout.late.drops.map((d) => ({ entityId: d.entityId, kind: d.kind, x: +d.x.toFixed(2), z: +d.z.toFixed(2) })),
    blockThemes: { ...layout.blockThemes },
    starter: layout.holes.map((h, i) => ({
      id: h.id,
      immediate: starterDetails[i].immediate,
      immediateNear: starterDetails[i].immediateNear,
      potential: starterDetails[i].potential,
      near: layout.pickups.filter((p) => Math.hypot(p.x - h.spawnX, p.z - h.spawnZ) <= 20).length,
    })),
    pickupTypes,
    desc: {
      immediatePerSpawn: starterDetails.map((s) => s.immediate),
      immediateNearPerSpawn: starterDetails.map((s) => s.immediateNear),
      potentialPerSpawn: starterDetails.map((s) => s.potential),
      smallPerSpawn: starterDetails.map((s) => s.potential),
      houses: counts.house ?? 0,
      shops: layout.entities.filter((d) => d.kind === 'building' && d.variant === 'shop').length,
      larges: layout.entities.filter((d) => d.kind === 'building' && d.variant === 'large').length,
      talls: counts.tall ?? 0,
      parked: layout.entities.filter((d) => d.id.startsWith('parked_')).length,
      trees: counts.tree ?? 0,
      props: counts.prop ?? 0,
      peds: counts.ped ?? 0,
      movingCars: layout.entities.filter((d) => d.kind === 'car' && d.routeId).length,
      themes: Object.keys(layout.blockThemes).map((k) => layout.blockThemes[k][0]).join(''),
    },
  };
}

export { ROUTE_MAP };
