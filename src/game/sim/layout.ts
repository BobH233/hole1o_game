import type {
  EntityDef,
  EntityKind,
  HoleDef,
  PickupDef,
  RouteDef,
  Vec2,
} from './types';

// ---------------------------------------------------------------------------
// Shared world layout. The simulation only reads gameplay fields from here;
// the renderer uses the same stable IDs and coordinates to build its views.
// ---------------------------------------------------------------------------

export interface BlockDef {
  id: string;
  x0: number;
  x1: number;
  z0: number;
  z1: number;
  theme: 'grass' | 'park' | 'plaza' | 'sweet' | 'stone';
}

export interface BandX {
  id: string;
  x0: number;
  x1: number;
  z0: number;
  z1: number;
}

export const BLOCKS: BlockDef[] = [
  { id: 'A1', x0: -58, x1: -39.25, z0: -48, z1: -29, theme: 'stone' },
  { id: 'B1', x0: -32.75, x1: -4, z0: -48, z1: -29, theme: 'park' },
  { id: 'C1', x0: 4, x1: 32.75, z0: -48, z1: -29, theme: 'grass' },
  { id: 'D1', x0: 39.25, x1: 58, z0: -48, z1: -29, theme: 'stone' },
  { id: 'A2', x0: -58, x1: -39.25, z0: -23, z1: -4, theme: 'grass' },
  { id: 'B2', x0: -32.75, x1: -4, z0: -23, z1: -4, theme: 'plaza' },
  { id: 'C2', x0: 4, x1: 32.75, z0: -23, z1: -4, theme: 'plaza' },
  { id: 'D2', x0: 39.25, x1: 58, z0: -23, z1: -4, theme: 'stone' },
  { id: 'A3', x0: -58, x1: -39.25, z0: 4, z1: 23, theme: 'grass' },
  { id: 'B3', x0: -32.75, x1: -4, z0: 4, z1: 23, theme: 'plaza' },
  { id: 'C3', x0: 4, x1: 32.75, z0: 4, z1: 23, theme: 'sweet' },
  { id: 'D3', x0: 39.25, x1: 58, z0: 4, z1: 23, theme: 'stone' },
  { id: 'A4', x0: -58, x1: -39.25, z0: 29, z1: 48, theme: 'grass' },
  { id: 'B4', x0: -32.75, x1: -4, z0: 29, z1: 48, theme: 'grass' },
  { id: 'C4', x0: 4, x1: 32.75, z0: 29, z1: 48, theme: 'plaza' },
  { id: 'D4', x0: 39.25, x1: 58, z0: 29, z1: 48, theme: 'stone' },
];

/** East-west asphalt strips (they are drawn on top of vertical ones in the renderer). */
export const ROADS_X: BandX[] = [
  { id: 'blvd', x0: -68, x1: 58.4, z0: -4, z1: 4 },
  { id: 'north_st', x0: -68, x1: 58.4, z0: -29, z1: -23 },
  { id: 'south_st', x0: -68, x1: 58.4, z0: 23, z1: 29 },
];

export const ROADS_Z = [
  { id: 'west_ave', x0: -39.25, x1: -32.75, cx: -36 },
  { id: 'center_ave', x0: -4, x1: 4, cx: 0 },
  { id: 'east_ave', x0: 32.75, x1: 39.25, cx: 36 },
];

export const VIEW_WORLD = {
  city: { x0: -74, x1: 58.4, z0: -62, z1: 62 },
  boardwalk: { x0: 58.4, x1: 68.6, z0: -56, z1: 56, y: 0.13 },
  beach: { x0: 68.6, x1: 81.5, z0: -59, z1: 59, y: 0.055 },
  pier: { x: 72, z: 35.2, r: 5.8, y: 0.23 },
  ocean: { x0: 80.6, x1: 260, z0: -170, z1: 170, y: -0.14 },
  /** Deliberately larger than the logical playable circle so no edge is ever visible. */
  backdrop: { x0: -170, x1: 260, z0: -170, z1: 170 },
};

export const PLAY_BOUNDS = { minX: -57, maxX: 76, minZ: -47.8, maxZ: 47.8 };

export function pointInBlock(x: number, z: number): BlockDef | null {
  for (const b of BLOCKS) {
    if (x >= b.x0 && x <= b.x1 && z >= b.z0 && z <= b.z1) return b;
  }
  return null;
}

/** Height of the visible top surface at a world position. */
export function surfaceY(x: number, z: number): number {
  if (pointInBlock(x, z)) return 0.185;
  const p = VIEW_WORLD.pier;
  if (Math.hypot(x - p.x, z - p.z) <= p.r + 0.05) return p.y;
  if (x >= 58.4 && x <= 68.6 && Math.abs(z) <= 56) return VIEW_WORLD.boardwalk.y;
  if (x > 68.6 && x < 81.5 && Math.abs(z) < 59) return VIEW_WORLD.beach.y;
  for (const r of ROADS_X) {
    if (x >= r.x0 && x <= r.x1 && z >= r.z0 && z <= r.z1) return 0.035;
  }
  for (const r of ROADS_Z) {
    if (x >= r.x0 && x <= r.x1 && z >= -58 && z <= 58) return 0.035;
  }
  if (x < 58.4) return 0.02;
  return 0.03;
}

// ---------------------------------------------------------------------------
// Routes (pedestrians loop around blocks / crosswalks; cars wrap along lanes).
// ---------------------------------------------------------------------------

interface RouteInternal extends RouteDef {
  segLens: number[];
  total: number;
}

const routeMap = new Map<string, RouteInternal>();

function addRoute(id: string, points: Array<[number, number]>, closed: boolean, wrap: boolean): RouteInternal {
  const segLens: number[] = [];
  let total = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const l = Math.hypot(points[i + 1][0] - points[i][0], points[i + 1][1] - points[i][1]);
    segLens.push(l);
    total += l;
  }
  if (closed && points.length > 2) {
    const l = Math.hypot(points[0][0] - points[points.length - 1][0], points[0][1] - points[points.length - 1][1]);
    segLens.push(l);
    total += l;
  }
  const r: RouteInternal = { id, points, closed, wrap, segLens, total };
  routeMap.set(id, r);
  return r;
}

function rectRoute(id: string, x0: number, z0: number, x1: number, z1: number): RouteInternal {
  return addRoute(id, [[x0, z0], [x1, z0], [x1, z1], [x0, z1]], true, false);
}

function lineRoute(id: string, x0: number, z0: number, x1: number, z1: number): RouteInternal {
  return addRoute(id, [[x0, z0], [x1, z1]], false, true);
}

// Pedestrian loops.
const PED_ROUTES: Record<string, RouteInternal> = {
  ped_loop_b2: rectRoute('ped_loop_b2', -32.15, -22.4, -4.6, -4.6),
  ped_loop_c2: rectRoute('ped_loop_c2', 4.6, -22.4, 32.15, -4.6),
  ped_loop_b3: rectRoute('ped_loop_b3', -32.15, 4.6, -4.6, 22.4),
  ped_loop_c3: rectRoute('ped_loop_c3', 4.6, 4.6, 32.15, 22.4),
  ped_loop_park: rectRoute('ped_loop_park', -32.15, -47.4, -4.6, -29.6),
  ped_loop_c1: rectRoute('ped_loop_c1', 4.6, -47.4, 32.15, -29.6),
  ped_loop_d2: rectRoute('ped_loop_d2', 39.85, -22.4, 57.4, -4.6),
  ped_loop_c4: rectRoute('ped_loop_c4', 4.6, 29.6, 32.15, 47.4),
  ped_loop_d4: rectRoute('ped_loop_d4', 39.85, 29.6, 57.4, 47.4),
  ped_loop_d1: rectRoute('ped_loop_d1', 39.85, -47.4, 57.4, -29.6),
  ped_loop_a3: rectRoute('ped_loop_a3', -57.4, 4.6, -39.85, 22.4),
  ped_loop_boardwalk: rectRoute('ped_loop_boardwalk', 61.2, -45.5, 64.8, 45.5),
  ped_loop_center: rectRoute('ped_loop_center', -5.8, -5.4, 5.8, 5.4),
  ped_loop_east_x: rectRoute('ped_loop_east_x', 30.2, -5.4, 41.8, 5.4),
  ped_loop_west_x: rectRoute('ped_loop_west_x', -41.8, -5.4, -30.2, 5.4),
  ped_loop_north: rectRoute('ped_loop_north', -5.8, -31.4, 5.8, -20.6),
  ped_loop_south: rectRoute('ped_loop_south', -5.8, 20.6, 5.8, 31.4),
};

// Car lanes.
const CAR_ROUTES: Record<string, RouteInternal> = {
  car_main_e1: lineRoute('car_main_e1', -66, 1.3, 57.6, 1.3),
  car_main_e2: lineRoute('car_main_e2', -66, 2.75, 57.6, 2.75),
  car_main_w1: lineRoute('car_main_w1', 57.6, -1.3, -66, -1.3),
  car_main_w2: lineRoute('car_main_w2', 57.6, -2.75, -66, -2.75),
  car_center_s: lineRoute('car_center_s', 1.4, -51.5, 1.4, 51.5),
  car_center_n: lineRoute('car_center_n', -1.4, 51.5, -1.4, -51.5),
  car_east_s: lineRoute('car_east_s', 37.1, -51.5, 37.1, 51.5),
  car_east_n: lineRoute('car_east_n', 34.9, 51.5, 34.9, -51.5),
  car_west_s: lineRoute('car_west_s', -34.9, -51.5, -34.9, 51.5),
  car_west_n: lineRoute('car_west_n', -37.1, 51.5, -37.1, -51.5),
};

const ALL_ROUTES = new Map<string, RouteInternal>();
for (const r of Object.values(PED_ROUTES)) ALL_ROUTES.set(r.id, r);
for (const r of Object.values(CAR_ROUTES)) ALL_ROUTES.set(r.id, r);

/** Sample a route. Distances are wrapped automatically. */
export function sampleRoute(routeId: string, dist: number): Vec2 & { dx: number; dz: number } {
  const route = ALL_ROUTES.get(routeId);
  if (!route) return { x: 0, z: 0, dx: 0, dz: 1 };
  let d = dist % route.total;
  if (d < 0) d += route.total;
  for (let i = 0; i < route.segLens.length; i++) {
    const len = route.segLens[i];
    if (d <= len || i === route.segLens.length - 1) {
      const a = route.points[i];
      const b = route.points[i + 1] ?? route.points[0];
      const t = len > 1e-6 ? Math.min(1, d / len) : 0;
      return {
        x: a[0] + (b[0] - a[0]) * t,
        z: a[1] + (b[1] - a[1]) * t,
        dx: (b[0] - a[0]) / (len || 1),
        dz: (b[1] - a[1]) / (len || 1),
      };
    }
    d -= len;
  }
  return { x: 0, z: 0, dx: 0, dz: 1 };
}

export function routeLength(routeId: string): number {
  return ALL_ROUTES.get(routeId)?.total ?? 1;
}

// ---------------------------------------------------------------------------
// Holes, pickups, safe respawn spots.
// ---------------------------------------------------------------------------

export const HOLE_DEFS: HoleDef[] = [
  {
    id: 'player',
    name: '你',
    isHuman: true,
    colorA: '#ff3d9a',
    colorB: '#22e3ff',
    colorC: '#ffe04a',
    spawnX: 0,
    spawnZ: 0,
  },
  {
    id: 'ai_pink',
    name: '桃桃',
    isHuman: false,
    colorA: '#ff5aa8',
    colorB: '#ffb6da',
    colorC: '#ffffff',
    spawnX: -36,
    spawnZ: -26.8,
    aggression: 0.96,
    caution: 0.8,
    speed: 6.35,
  },
  {
    id: 'ai_mint',
    name: '薄荷',
    isHuman: false,
    colorA: '#2fe0b0',
    colorB: '#baffea',
    colorC: '#ffffff',
    spawnX: 36.2,
    spawnZ: 27.2,
    aggression: 0.64,
    caution: 1.06,
    speed: 6.05,
  },
  {
    id: 'ai_grape',
    name: '葡萄',
    isHuman: false,
    colorA: '#9a6bff',
    colorB: '#e3d0ff',
    colorC: '#ffffff',
    spawnX: 36.0,
    spawnZ: -14.0,
    aggression: 0.8,
    caution: 0.95,
    speed: 6.2,
  },
];

export const PLAYER_SAFE_SPAWNS: Vec2[] = [
  { x: 0, z: 12 },
  { x: 0, z: -12 },
  { x: 18, z: 0 },
  { x: -18, z: 0 },
  { x: 0, z: 38 },
  { x: 0, z: -38 },
  { x: 61.8, z: 2 },
  { x: 61.8, z: -30 },
  { x: 61.8, z: 22 },
  { x: 18.4, z: 26 },
  { x: -18.4, z: -26 },
  { x: 36, z: -14 },
  { x: 36, z: 14 },
  { x: -36, z: -14 },
  { x: -36, z: 14 },
  { x: 28.6, z: 10.6 },
  { x: 8.4, z: 18.4 },
];

export const AI_SAFE_SPAWNS: Vec2[] = [
  { x: 0, z: 0 },
  { x: 18, z: 0 },
  { x: -18, z: 0 },
  { x: 0, z: 18 },
  { x: 0, z: -18 },
  { x: 36, z: -14 },
  { x: 36, z: 14 },
  { x: -36, z: -14 },
  { x: -36, z: 14 },
  { x: 61.8, z: -8 },
  { x: 61.8, z: 18 },
  { x: -18.4, z: -26 },
  { x: 18.4, z: 26 },
  { x: -36, z: 38 },
  { x: 36, z: -38 },
];

const PICKUP_LAYOUT: Array<{ type: PickupDef['type']; x: number; z: number }> = [
  { type: 'magnet', x: 0, z: 11.2 },
  { type: 'double', x: 12.5, z: 0 },
  { type: 'boost', x: -12.5, z: 0 },
  { type: 'boost', x: 0, z: -11.5 },
  { type: 'double', x: 61.8, z: 8.5 },
  { type: 'magnet', x: -18.4, z: -25.8 },
  { type: 'boost', x: 19.2, z: 25.8 },
  { type: 'magnet', x: 61.8, z: -15.5 },
];

export const PICKUP_DEFS: PickupDef[] = PICKUP_LAYOUT.map((p, i) => ({
  id: `pickup_${i}`,
  type: p.type,
  x: p.x,
  z: p.z,
  baseY: surfaceY(p.x, p.z),
}));

// ---------------------------------------------------------------------------
// Eatable layout definitions.
// ---------------------------------------------------------------------------

const counters = new Map<string, number>();
function nextId(prefix: string, pad = 3): string {
  const n = (counters.get(prefix) ?? 0) + 1;
  counters.set(prefix, n);
  return `${prefix}_${String(n).padStart(pad, '0')}`;
}

const LANDMARK_IDS = ['landmark_ferris', 'landmark_clock', 'landmark_light'] as const;

const defs: EntityDef[] = [];
const blockTop = 0.185;

interface BuildingSpec {
  variant: 'house_gable' | 'house_hip' | 'shop' | 'large' | 'tall';
  x: number;
  z: number;
  w: number;
  d: number;
  h: number;
  body: string;
  roof: string;
  accent: string;
  label?: string;
  rotY?: number;
}

const BUILDING_SPECS: BuildingSpec[] = [
  // A1
  { variant: 'house_gable', x: -51.6, z: -41.0, w: 3.6, d: 3.4, h: 4.0, body: '#ffc857', roof: '#ff7a6e', accent: '#4cc9f0' },
  { variant: 'shop', x: -45.4, z: -35.3, w: 4.1, d: 3.7, h: 4.6, body: '#59d6c9', roof: '#ff7a6e', accent: '#ffe066', label: '玩具店' },
  // C1
  { variant: 'house_gable', x: 9.3, z: -41.3, w: 3.5, d: 3.3, h: 4.0, body: '#ffe08a', roof: '#ff8a6b', accent: '#5ac8fa' },
  { variant: 'house_hip', x: 18.4, z: -41.7, w: 3.6, d: 3.4, h: 4.2, body: '#8ed6ff', roof: '#3f6aa0', accent: '#ffd166' },
  { variant: 'house_gable', x: 27.1, z: -41.2, w: 3.5, d: 3.3, h: 4.0, body: '#ffa3bd', roof: '#2fb7b0', accent: '#fff1c1' },
  // D1
  { variant: 'large', x: 45.9, z: -41.4, w: 4.7, d: 4.4, h: 7.3, body: '#ff8b72', roof: '#ffe7c2', accent: '#4bd3c4' },
  { variant: 'shop', x: 53.0, z: -34.9, w: 4.0, d: 3.6, h: 4.4, body: '#b79cff', roof: '#36558f', accent: '#ffd166', label: '书店' },
  // A2
  { variant: 'shop', x: -52.0, z: -17.2, w: 4.1, d: 3.8, h: 4.6, body: '#7fd6ff', roof: '#ff7a6e', accent: '#ffe066', label: '咖啡' },
  { variant: 'house_hip', x: -46.0, z: -9.2, w: 3.6, d: 3.4, h: 4.1, body: '#8be0c2', roof: '#3e5c92', accent: '#ffd166' },
  // B2 (6)
  { variant: 'shop', x: -29.2, z: -17.9, w: 4.2, d: 4.1, h: 4.7, body: '#ff8b72', roof: '#ffe08a', accent: '#fff1c1', label: '披萨' },
  { variant: 'large', x: -19.4, z: -18.0, w: 4.4, d: 4.3, h: 7.4, body: '#ffd166', roof: '#ff7a6e', accent: '#41c9d6' },
  { variant: 'shop', x: -9.6, z: -17.9, w: 4.2, d: 4.0, h: 4.4, body: '#74dcc0', roof: '#36558f', accent: '#fff1c1', label: '面包房' },
  { variant: 'large', x: -29.1, z: -8.6, w: 4.2, d: 4.1, h: 7.1, body: '#b79cff', roof: '#334f86', accent: '#ffd166' },
  { variant: 'shop', x: -19.3, z: -8.6, w: 4.4, d: 4.0, h: 4.8, body: '#ffa3bd', roof: '#ffd166', accent: '#ff7a6e', label: '咖啡' },
  { variant: 'large', x: -9.6, z: -8.6, w: 4.2, d: 4.0, h: 7.0, body: '#8ed6ff', roof: '#ff8b72', accent: '#ffe08a' },
  // C2 (6)
  { variant: 'shop', x: 9.8, z: -17.9, w: 4.2, d: 3.9, h: 4.6, body: '#ffd166', roof: '#36bfc3', accent: '#fff1c1', label: '冰淇淋' },
  { variant: 'large', x: 19.4, z: -18.0, w: 4.4, d: 4.3, h: 7.6, body: '#7cc8ff', roof: '#334f86', accent: '#ffd166' },
  { variant: 'shop', x: 28.9, z: -17.9, w: 4.2, d: 3.9, h: 4.5, body: '#b79cff', roof: '#ff8b72', accent: '#fff1c1', label: '礼品' },
  { variant: 'large', x: 9.8, z: -8.6, w: 4.2, d: 4.1, h: 7.2, body: '#ff8b72', roof: '#ffd166', accent: '#fff1c1' },
  { variant: 'shop', x: 19.4, z: -8.6, w: 4.4, d: 4.0, h: 4.8, body: '#44cfd0', roof: '#ffe08a', accent: '#ff7a6e', label: '糖果屋' },
  { variant: 'large', x: 28.9, z: -8.6, w: 4.2, d: 4.0, h: 7.0, body: '#ffe08a', roof: '#334f86', accent: '#36bfc3' },
  // D2
  { variant: 'tall', x: 45.9, z: -18.0, w: 4.9, d: 4.6, h: 10.4, body: '#fff0d4', roof: '#ff8b72', accent: '#31bfca' },
  { variant: 'tall', x: 52.8, z: -8.9, w: 4.8, d: 4.5, h: 9.8, body: '#55cfcf', roof: '#334f86', accent: '#ffe08a' },
  // A3
  { variant: 'house_gable', x: -51.6, z: 8.3, w: 3.5, d: 3.3, h: 4.0, body: '#ffe08a', roof: '#ff8a6b', accent: '#36bfc3' },
  { variant: 'house_hip', x: -51.5, z: 14.7, w: 3.5, d: 3.3, h: 4.0, body: '#8be0c2', roof: '#3e5c92', accent: '#ffd166' },
  { variant: 'house_gable', x: -51.6, z: 20.6, w: 3.5, d: 3.3, h: 4.0, body: '#ffa3bd', roof: '#2fb7b0', accent: '#fff1c1' },
  // B3
  { variant: 'large', x: -26.4, z: 8.9, w: 4.6, d: 4.2, h: 7.2, body: '#ff8b72', roof: '#ffe7c2', accent: '#31bfca' },
  { variant: 'shop', x: -11.8, z: 9.0, w: 4.4, d: 4.2, h: 4.8, body: '#44cfd0', roof: '#ff8b72', accent: '#ffe066', label: '玩具店' },
  { variant: 'shop', x: -26.5, z: 18.2, w: 4.4, d: 4.1, h: 4.6, body: '#ffd166', roof: '#36bfc3', accent: '#fff1c1', label: '花店' },
  { variant: 'tall', x: -11.7, z: 18.0, w: 4.8, d: 4.5, h: 9.8, body: '#b79cff', roof: '#334f86', accent: '#ffd166' },
  // D3
  { variant: 'tall', x: 45.9, z: 8.8, w: 4.9, d: 4.7, h: 11.0, body: '#fff0d4', roof: '#ff8b72', accent: '#31bfca' },
  { variant: 'tall', x: 52.8, z: 17.8, w: 4.8, d: 4.6, h: 10.0, body: '#ff8b72', roof: '#334f86', accent: '#ffe08a' },
  { variant: 'shop', x: 45.9, z: 18.0, w: 4.2, d: 4.0, h: 4.6, body: '#8be0c2', roof: '#36bfc3', accent: '#fff1c1', label: '热狗' },
  // A4
  { variant: 'house_gable', x: -51.8, z: 34.2, w: 3.5, d: 3.3, h: 4.0, body: '#ffd166', roof: '#ff8b72', accent: '#36bfc3' },
  { variant: 'house_hip', x: -44.6, z: 35.4, w: 3.4, d: 3.4, h: 4.1, body: '#8ed6ff', roof: '#3f6aa0', accent: '#ffd166' },
  { variant: 'house_gable', x: -48.4, z: 42.6, w: 3.6, d: 3.4, h: 4.2, body: '#ffa3bd', roof: '#2fb7b0', accent: '#fff1c1' },
  // B4
  { variant: 'house_hip', x: -26.0, z: 34.8, w: 3.6, d: 3.4, h: 4.1, body: '#ffe08a', roof: '#36bfc3', accent: '#ff8b72' },
  { variant: 'house_gable', x: -11.9, z: 34.7, w: 3.6, d: 3.3, h: 4.0, body: '#8be0c2', roof: '#ff8b72', accent: '#fff1c1' },
  { variant: 'large', x: -26.2, z: 42.8, w: 4.6, d: 4.2, h: 7.1, body: '#7cc8ff', roof: '#334f86', accent: '#ffd166' },
  { variant: 'shop', x: -11.7, z: 42.6, w: 4.2, d: 3.9, h: 4.5, body: '#b79cff', roof: '#ffd166', accent: '#fff1c1', label: '礼品' },
  // C4
  { variant: 'shop', x: 10.0, z: 34.6, w: 4.2, d: 4.0, h: 4.7, body: '#ff8b72', roof: '#ffd166', accent: '#fff1c1', label: '果汁' },
  { variant: 'large', x: 18.6, z: 34.9, w: 4.8, d: 4.4, h: 7.4, body: '#74dcc0', roof: '#334f86', accent: '#ffd166' },
  { variant: 'shop', x: 27.2, z: 34.6, w: 4.2, d: 4.0, h: 4.5, body: '#7cc8ff', roof: '#ff7a6e', accent: '#fff1c1', label: '小吃' },
  { variant: 'shop', x: 18.5, z: 42.8, w: 4.4, d: 4.0, h: 4.8, body: '#ffd166', roof: '#36bfc3', accent: '#fff1c1', label: '烘焙' },
  // D4
  { variant: 'large', x: 46.0, z: 42.5, w: 4.6, d: 4.4, h: 7.2, body: '#ff8b72', roof: '#ffd166', accent: '#31bfca' },
  { variant: 'shop', x: 52.8, z: 36.4, w: 4.0, d: 3.8, h: 4.5, body: '#44cfd0', roof: '#ff7a6e', accent: '#fff1c1', label: '海鲜' },
];

function buildingKind(variant: BuildingSpec['variant']): EntityKind {
  if (variant.startsWith('house')) return 'house';
  if (variant === 'tall') return 'tall';
  return 'building';
}

function buildingSize(variant: BuildingSpec['variant']): number {
  if (variant.startsWith('house')) return 2.35;
  if (variant === 'shop') return 2.88;
  if (variant === 'large') return 3.3;
  return 3.75;
}

function buildingScore(variant: BuildingSpec['variant']): number {
  if (variant.startsWith('house')) return 260;
  if (variant === 'shop') return 380;
  if (variant === 'large') return 540;
  return 760;
}

for (const b of BUILDING_SPECS) {
  const kind = buildingKind(b.variant);
  const prefix = kind === 'house' ? 'house' : kind === 'tall' ? 'tall' : 'bld';
  defs.push({
    id: nextId(prefix),
    kind,
    variant: b.variant,
    x: b.x,
    z: b.z,
    rotY: b.rotY ?? 0,
    size: buildingSize(b.variant),
    score: buildingScore(b.variant),
    solidR: Math.min(b.w, b.d) * 0.43,
    baseY: blockTop,
    color: b.body,
    color2: b.roof,
    accent: b.accent,
    label: b.label,
    w: b.w,
    d: b.d,
    h: b.h,
  });
}

// Landmarks -----------------------------------------------------------------
defs.push(
  {
    id: LANDMARK_IDS[0],
    kind: 'landmark',
    variant: 'landmark_ferris',
    x: -18.4,
    z: -38.3,
    rotY: 0.42,
    size: 4.1,
    score: 1500,
    solidR: 2.2,
    baseY: blockTop,
    color: '#ff6f91',
    color2: '#ffd166',
    accent: '#5ad8e6',
    label: '糖果摩天轮',
    w: 9.0,
    d: 3.2,
    h: 10.2,
    landmarkIndex: 0,
  },
  {
    id: LANDMARK_IDS[1],
    kind: 'landmark',
    variant: 'landmark_cupcake',
    x: 18.4,
    z: 13.4,
    rotY: 0,
    size: 4.1,
    score: 1500,
    solidR: 2.2,
    baseY: blockTop,
    color: '#ff8fb1',
    color2: '#ffe2b0',
    accent: '#4fd1c5',
    label: '蛋糕钟楼',
    w: 5.2,
    d: 5.2,
    h: 11.4,
    landmarkIndex: 1,
  },
  {
    id: LANDMARK_IDS[2],
    kind: 'landmark',
    variant: 'landmark_lighthouse',
    x: 72,
    z: 35.2,
    rotY: 0,
    size: 4.1,
    score: 1500,
    solidR: 2.2,
    baseY: 0.23,
    color: '#ff6b6b',
    color2: '#fff1dd',
    accent: '#ffd166',
    label: '风车灯塔',
    w: 5.6,
    d: 5.6,
    h: 10.8,
    landmarkIndex: 2,
  },
);

// Trees ---------------------------------------------------------------------
interface TreeSpec {
  variant: 'tree_round' | 'tree_cone' | 'tree_blossom' | 'tree_palm';
  x: number;
  z: number;
  color: string;
  color2: string;
  s?: number;
}

const TREES: TreeSpec[] = [];
const pushTree = (variant: TreeSpec['variant'], x: number, z: number, color: string, color2: string) =>
  TREES.push({ variant, x, z, color, color2 });

// B1 park
pushTree('tree_round', -29.6, -44.9, '#4fc76a', '#8be07b');
pushTree('tree_cone', -27.0, -32.2, '#2fb98f', '#63d9b4');
pushTree('tree_blossom', -9.6, -44.8, '#ff9cc2', '#ffd0e2');
pushTree('tree_round', -6.9, -32.4, '#58c96b', '#8ce17a');
pushTree('tree_cone', -29.5, -32.6, '#35bf93', '#7ce3c3');
pushTree('tree_round', -25.2, -41.6, '#59c96a', '#9be37c');
pushTree('tree_blossom', -11.5, -42.2, '#ffa1bd', '#ffd6e0');
pushTree('tree_round', -22.8, -33.0, '#4fc76a', '#8be07b');
// C1 residential
pushTree('tree_blossom', 6.7, -32.7, '#ff9cc2', '#ffd0e2');
pushTree('tree_round', 14.1, -34.6, '#4fc76a', '#8be07b');
pushTree('tree_cone', 22.3, -33.2, '#2fb98f', '#63d9b4');
pushTree('tree_round', 30.3, -33.2, '#58c96b', '#8ce17a');
pushTree('tree_round', 13.9, -46.1, '#4fc76a', '#8be07b');
pushTree('tree_blossom', 31.0, -45.8, '#ffa1bd', '#ffd6e0');
// D1
pushTree('tree_round', 41.2, -45.4, '#58c96b', '#8ce17a');
pushTree('tree_cone', 56.2, -45.4, '#35bf93', '#7ce3c3');
pushTree('tree_round', 41.2, -30.5, '#4fc76a', '#8be07b');
pushTree('tree_blossom', 56.0, -30.3, '#ff9cc2', '#ffd0e2');
// A2
pushTree('tree_round', -55.4, -21.2, '#58c96b', '#8ce17a');
pushTree('tree_cone', -41.4, -21.2, '#2fb98f', '#63d9b4');
pushTree('tree_round', -41.9, -11.4, '#4fc76a', '#8be07b');
pushTree('tree_blossom', -55.5, -5.8, '#ffa1bd', '#ffd6e0');
// A3
pushTree('tree_round', -45.6, 7.0, '#4fc76a', '#8be07b');
pushTree('tree_cone', -43.4, 12.4, '#35bf93', '#7ce3c3');
pushTree('tree_round', -45.8, 16.4, '#58c96b', '#8ce17a');
pushTree('tree_blossom', -43.2, 21.2, '#ff9cc2', '#ffd0e2');
// B3
pushTree('tree_round', -30.4, 15.4, '#4fc76a', '#8be07b');
// D3
pushTree('tree_cone', 41.0, 21.2, '#2fb98f', '#63d9b4');
pushTree('tree_round', 56.2, 21.2, '#58c96b', '#8ce17a');
pushTree('tree_blossom', 41.1, 6.2, '#ffa1bd', '#ffd6e0');
// A4
pushTree('tree_cone', -42.2, 32.0, '#35bf93', '#7ce3c3');
pushTree('tree_round', -41.2, 39.7, '#4fc76a', '#8be07b');
pushTree('tree_blossom', -55.2, 39.8, '#ff9cc2', '#ffd0e2');
pushTree('tree_round', -54.9, 45.6, '#58c96b', '#8ce17a');
// B4
pushTree('tree_round', -30.5, 30.5, '#4fc76a', '#8be07b');
pushTree('tree_cone', -6.0, 30.4, '#2fb98f', '#63d9b4');
pushTree('tree_blossom', -30.8, 46.0, '#ffa1bd', '#ffd6e0');
pushTree('tree_round', -20.0, 46.2, '#58c96b', '#8ce17a');
// C4
pushTree('tree_round', 6.2, 46.2, '#4fc76a', '#8be07b');
pushTree('tree_cone', 31.1, 46.0, '#35bf93', '#7ce3c3');
pushTree('tree_blossom', 6.2, 30.5, '#ff9cc2', '#ffd0e2');
pushTree('tree_round', 31.1, 30.6, '#58c96b', '#8ce17a');
pushTree('tree_round', 31.1, 39.2, '#4fc76a', '#8be07b');
// D4
pushTree('tree_round', 41.0, 30.7, '#4fc76a', '#8be07b');
pushTree('tree_cone', 56.2, 30.9, '#2fb98f', '#63d9b4');
pushTree('tree_round', 40.9, 46.1, '#58c96b', '#8ce17a');
pushTree('tree_blossom', 56.3, 43.0, '#ffa1bd', '#ffd6e0');
// C3 sweet plaza corners
pushTree('tree_blossom', 6.0, 21.1, '#ff9cc2', '#ffd0e2');
pushTree('tree_round', 30.9, 21.1, '#58c96b', '#8ce17a');
// Boardwalk palms
for (const z of [-45, -35, -24, -13, -3, 8, 18, 45.5]) {
  pushTree('tree_palm', 66.2, z, '#34c77b', '#ffe066');
}
// Beach palms
for (const [x, z] of [[70.2, -40], [70.2, -22], [70.2, -8], [71.0, 10], [70.5, 46.8]] as Array<[number, number]>) {
  pushTree('tree_palm', x, z, '#3bcf80', '#ffd95e');
}

for (const t of TREES) {
  const size = t.variant === 'tree_blossom' ? 1.05 : t.variant === 'tree_round' ? 1.1 : 1.15;
  defs.push({
    id: nextId('tree'),
    kind: 'tree',
    variant: t.variant,
    x: t.x,
    z: t.z,
    rotY: (Math.abs(t.x * 13.1 + t.z * 7.7) % 6.28),
    size,
    score: t.variant === 'tree_blossom' ? 30 : 36,
    solidR: 0.34,
    baseY: surfaceY(t.x, t.z),
    color: t.color,
    color2: t.color2,
  });
}

// Props ---------------------------------------------------------------------
function prop(
  variant: string,
  x: number,
  z: number,
  opts: Partial<Omit<EntityDef, 'id' | 'variant' | 'x' | 'z'>> & { size: number; score: number; solidR: number; color: string },
): void {
  defs.push({
    id: nextId(`prop_${variant}`),
    kind: 'prop',
    variant,
    x,
    z,
    rotY: 0,
    baseY: surfaceY(x, z),
    ...opts,
  });
}

// Street lamps on main boulevard corners + park/south street corners.
const LAMPS: Array<[number, number]> = [
  [-31.7, -4.85], [-5.0, -4.85], [5.0, -4.85], [31.7, -4.85], [40.3, -4.85], [56.8, -4.85],
  [-31.7, 4.85], [-5.0, 4.85], [5.0, 4.85], [31.7, 4.85], [40.3, 4.85], [56.8, 4.85],
  [-25.8, -29.86], [-11.0, -29.86], [-26.2, 29.86], [-11.7, 29.86], [9.9, 29.86], [27.2, 29.86],
];
for (const [x, z] of LAMPS) {
  prop('lamp', x, z, { size: 0.42, score: 15, solidR: 0.18, color: '#2d486e', color2: '#ffe58a' });
}
// Boardwalk lamps
for (const z of [-43, -31, -19, -7, 5, 17, 29, 43]) {
  prop('lamp', 59.95, z, { size: 0.42, score: 15, solidR: 0.18, color: '#2d486e', color2: '#ffe58a' });
}

// Benches: [x, z, rotY]
const BENCHES: Array<[number, number, number]> = [
  [-20.6, -32.2, -0.35], [-12.8, -32.2, -0.2], [-25.4, -44.2, 0.25],
  [18.4, 21.0, Math.PI], [18.4, 5.9, 0], [10.9, 13.4, Math.PI / 2], [25.9, 13.4, -Math.PI / 2],
  [67.75, -30.6, Math.PI / 2], [67.75, -2.0, Math.PI / 2], [67.75, 22.6, Math.PI / 2], [67.75, -43.0, Math.PI / 2],
  [40.9, 34.0, Math.PI / 2], [56.1, 43.4, -Math.PI / 2],
];
for (const [x, z, rotY] of BENCHES) {
  prop('bench', x, z, { size: 0.55, score: 22, solidR: 0.42, rotY, color: '#c9844d', color2: '#ffb36b' });
}

// Trash cans
const TRASHES: Array<[number, number]> = [
  [-19.3, -31.9], [-11.5, -31.8], [-26.7, -29.9],
  [19.7, 21.4], [17.1, 5.3], [9.9, 14.3], [26.8, 12.7],
  [66.9, -29.2], [66.9, -0.6], [66.9, 24.0],
  [-17.0, -4.75], [17.0, 4.75], [6.4, -4.75], [30.4, 4.75],
];
for (const [x, z] of TRASHES) {
  prop('trash', x, z, { size: 0.38, score: 12, solidR: 0.28, color: '#2f9f9b', color2: '#fff1d6' });
}

// Hydrants
const HYDRANTS: Array<[number, number]> = [
  [-11.5, -4.78], [26.0, -4.78], [-26.0, 4.78], [11.5, 4.78],
  [44.5, -4.78], [51.5, -4.78], [44.0, 4.78], [51.5, 4.78],
];
for (const [x, z] of HYDRANTS) {
  prop('hydrant', x, z, { size: 0.32, score: 12, solidR: 0.24, color: '#ff5a5a', color2: '#ffd166' });
}

// Planters
const PLANTERS: Array<[number, number]> = [
  [-28.7, -30.1], [-8.2, -30.1],
  [6.2, 13.3], [30.6, 13.3],
  [15.0, 29.9], [30.5, 29.9], [50.0, 29.9],
];
for (const [x, z] of PLANTERS) {
  prop('planter', x, z, { size: 0.48, score: 18, solidR: 0.34, color: '#ff9c6b', color2: '#59cc72' });
}

// Traffic cones
const CONES: Array<[number, number]> = [
  [7.6, 3.3], [8.6, 3.3], [-8.0, -3.3], [-9.0, -3.3],
  [33.4, 26.6], [34.3, 26.6], [-33.5, -26.5], [-34.4, -26.5],
];
for (const [x, z] of CONES) {
  prop('cone', x, z, { size: 0.3, score: 8, solidR: 0.22, color: '#ff7a3d', color2: '#fff6e5' });
}

// Food carts
const CARTS: Array<{ x: number; z: number; rotY: number; label: string; color: string; color2: string }> = [
  { x: -23.4, z: -30.7, rotY: 0.2, label: '冰淇淋', color: '#ff8b72', color2: '#ffe6a8' },
  { x: 7.7, z: 8.5, rotY: 0.85, label: '甜甜圈', color: '#ffd166', color2: '#ff8fb1' },
  { x: 62.4, z: 20.0, rotY: Math.PI / 2, label: '椰子冰', color: '#36c8c8', color2: '#fff1c1' },
  { x: 14.5, z: 30.9, rotY: 0, label: '爆米花', color: '#ff8b72', color2: '#fff1c1' },
];
for (const c of CARTS) {
  prop('cart', c.x, c.z, {
    size: 1.55,
    score: 140,
    solidR: 0.85,
    rotY: c.rotY,
    color: c.color,
    color2: c.color2,
    label: c.label,
  });
}

// Beach umbrellas
const UMBRELLAS: Array<{ x: number; z: number; rotY: number; color: string; color2: string }> = [
  { x: 73.4, z: -38.0, rotY: 0.4, color: '#ff7a6e', color2: '#fff1c1' },
  { x: 74.9, z: -25.5, rotY: 1.1, color: '#36c8c8', color2: '#fff1c1' },
  { x: 72.7, z: -12.2, rotY: 2.0, color: '#ffd166', color2: '#ff7a6e' },
  { x: 74.6, z: 3.6, rotY: 0.8, color: '#ff8fb1', color2: '#fff1c1' },
  { x: 73.8, z: 17.8, rotY: 0.2, color: '#7cc8ff', color2: '#ffe066' },
  { x: 74.6, z: 45.4, rotY: 1.6, color: '#44cfd0', color2: '#ff8b72' },
];
for (const u of UMBRELLAS) {
  prop('umbrella', u.x, u.z, {
    size: 0.8,
    score: 30,
    solidR: 0.45,
    rotY: u.rotY,
    color: u.color,
    color2: u.color2,
  });
}

// Sandcastles + beach balls
const SANDCASTLES: Array<[number, number]> = [[75.6, -31.5], [75.7, 11.8], [75.2, 24.0]];
for (const [x, z] of SANDCASTLES) {
  prop('sandcastle', x, z, { size: 0.95, score: 45, solidR: 0.6, color: '#f0c273', color2: '#ffe5aa' });
}
const BEACHBALLS: Array<{ x: number; z: number; color: string; color2: string }> = [
  { x: 71.8, z: -34.5, color: '#ff7a6e', color2: '#fff1c1' },
  { x: 76.0, z: -18.2, color: '#36c8c8', color2: '#ffe066' },
  { x: 72.3, z: -3.0, color: '#ffd166', color2: '#ff7a6e' },
  { x: 76.2, z: 8.0, color: '#ff8fb1', color2: '#ffffff' },
  { x: 72.1, z: 27.0, color: '#7cc8ff', color2: '#fff1c1' },
  { x: 75.5, z: 41.5, color: '#44cfd0', color2: '#ff7a6e' },
];
for (const b of BEACHBALLS) {
  prop('beachball', b.x, b.z, { size: 0.38, score: 14, solidR: 0.3, color: b.color, color2: b.color2 });
}

// Parked ice-cream truck on the boardwalk (static car-type prop).
defs.push({
  id: 'truck_01',
  kind: 'car',
  variant: 'truck',
  x: 63.6,
  z: 32.4,
  rotY: Math.PI / 2,
  size: 1.55,
  score: 160,
  solidR: 0.95,
  baseY: 0.13,
  color: '#ff8fb1',
  color2: '#fff1c1',
  accent: '#36c8c8',
  label: '冰淇淋',
});

// Pedestrians ---------------------------------------------------------------
const PED_ROUTE_PLAN: Array<{ routeId: string; count: number }> = [
  { routeId: 'ped_loop_b2', count: 2 },
  { routeId: 'ped_loop_c2', count: 2 },
  { routeId: 'ped_loop_b3', count: 2 },
  { routeId: 'ped_loop_c3', count: 2 },
  { routeId: 'ped_loop_park', count: 2 },
  { routeId: 'ped_loop_c1', count: 1 },
  { routeId: 'ped_loop_d2', count: 1 },
  { routeId: 'ped_loop_c4', count: 1 },
  { routeId: 'ped_loop_d4', count: 1 },
  { routeId: 'ped_loop_d1', count: 1 },
  { routeId: 'ped_loop_a3', count: 1 },
  { routeId: 'ped_loop_boardwalk', count: 3 },
  { routeId: 'ped_loop_center', count: 4 },
  { routeId: 'ped_loop_east_x', count: 2 },
  { routeId: 'ped_loop_west_x', count: 2 },
  { routeId: 'ped_loop_north', count: 1 },
  { routeId: 'ped_loop_south', count: 1 },
];
const PED_COLORS = [
  ['#ff8b72', '#fff1c1'], ['#36c8c8', '#ffe066'], ['#ffd166', '#3f5f93'], ['#b79cff', '#ffd0e2'],
  ['#74dcc0', '#ff8b72'], ['#ff9ab5', '#fff1c1'], ['#7cc8ff', '#334f86'], ['#ffb36b', '#2f8f9a'],
];
const PED_VARIANTS = ['ped_a', 'ped_b', 'ped_c'];
let pedCount = 0;
for (const plan of PED_ROUTE_PLAN) {
  const len = routeLength(plan.routeId);
  for (let k = 0; k < plan.count; k++) {
    const c = PED_COLORS[pedCount % PED_COLORS.length];
    const startDist = ((k + 0.35 + ((pedCount * 0.37) % 1) * 0.5) / plan.count) * len;
    defs.push({
      id: nextId('ped'),
      kind: 'ped',
      variant: PED_VARIANTS[pedCount % PED_VARIANTS.length],
      x: 0,
      z: 0,
      rotY: 0,
      size: 0.34,
      score: 10,
      solidR: 0,
      baseY: blockTop,
      color: c[0],
      color2: c[1],
      routeId: plan.routeId,
      startDist,
      speed: 1.15 + ((pedCount * 7) % 11) * 0.04,
    });
    pedCount++;
  }
}

// Cars ----------------------------------------------------------------------
const CAR_PLAN: Array<{ routeId: string; variant: string; color: string; color2: string; fraction: number }> = [
  { routeId: 'car_main_e1', variant: 'compact', color: '#ff7a6e', color2: '#fff1c1', fraction: 0.16 },
  { routeId: 'car_main_e2', variant: 'taxi', color: '#ffd23f', color2: '#334f86', fraction: 0.46 },
  { routeId: 'car_main_w1', variant: 'compact', color: '#46cfc8', color2: '#fff1c1', fraction: 0.28 },
  { routeId: 'car_main_w2', variant: 'van', color: '#b79cff', color2: '#fff1c1', fraction: 0.7 },
  { routeId: 'car_center_s', variant: 'compact', color: '#7cc8ff', color2: '#fff1c1', fraction: 0.2 },
  { routeId: 'car_center_n', variant: 'taxi', color: '#ffd23f', color2: '#334f86', fraction: 0.64 },
  { routeId: 'car_east_s', variant: 'compact', color: '#ff9ab5', color2: '#fff1c1', fraction: 0.36 },
  { routeId: 'car_east_n', variant: 'van', color: '#74dcc0', color2: '#fff1c1', fraction: 0.78 },
  { routeId: 'car_west_s', variant: 'taxi', color: '#ffd23f', color2: '#334f86', fraction: 0.52 },
  { routeId: 'car_west_n', variant: 'compact', color: '#ff8b72', color2: '#fff1c1', fraction: 0.12 },
];
for (const c of CAR_PLAN) {
  const speed = c.variant === 'van' ? 4.7 : c.variant === 'taxi' ? 5.5 : 5.2;
  defs.push({
    id: nextId('car'),
    kind: 'car',
    variant: c.variant,
    x: 0,
    z: 0,
    rotY: 0,
    size: c.variant === 'van' ? 1.46 : c.variant === 'taxi' ? 1.22 : 1.2,
    score: c.variant === 'van' ? 110 : c.variant === 'taxi' ? 70 : 60,
    solidR: 0.82,
    baseY: 0.035,
    color: c.color,
    color2: c.color2,
    routeId: c.routeId,
    startDist: c.fraction * routeLength(c.routeId),
    speed,
  });
}

// Gold crates (activated only during the timed gold rush) --------------------
const GOLD_SPAWNS: Array<[number, number]> = [
  [0, 18.8], [0, -19.0], [22.5, 13.4], [12.8, 18.8],
  [61.8, 36.0], [-36, 11.5], [36, -11.5], [-18.4, -26.0],
];
GOLD_SPAWNS.forEach(([x, z], i) => {
  defs.push({
    id: `gold_${String(i + 1).padStart(2, '0')}`,
    kind: 'gold',
    variant: 'gold',
    x,
    z,
    rotY: (i * 0.7) % 6.28,
    size: 1.75,
    score: 300,
    solidR: 0.85,
    baseY: surfaceY(x, z),
    color: '#ffc83d',
    color2: '#ff7a3d',
    accent: '#fff3b0',
    label: '金礼盒',
  });
});

export const ENTITY_DEFS: EntityDef[] = defs;
export const ENTITY_DEF_MAP: Record<string, EntityDef> = Object.fromEntries(defs.map((d) => [d.id, d]));
export const ENTITY_IDS: string[] = defs.map((d) => d.id);
export const ROUTES: Record<string, RouteDef> = Object.fromEntries(
  Array.from(ALL_ROUTES.values()).map((r) => [r.id, { id: r.id, points: r.points, closed: r.closed, wrap: r.wrap }]),
);

export const GOLD_IDS: string[] = defs.filter((d) => d.kind === 'gold').map((d) => d.id);
export const STATIC_DEFS: EntityDef[] = defs.filter((d) => !d.routeId);
export const ROUTE_ENTITY_DEFS: EntityDef[] = defs.filter((d) => Boolean(d.routeId));

/** Builds initial entity positions from route definitions. */
export function initialEntityPose(def: EntityDef): { x: number; z: number; rotY: number } {
  if (def.routeId) {
    const p = sampleRoute(def.routeId, def.startDist ?? 0);
    return { x: p.x, z: p.z, rotY: Math.atan2(p.dx, p.dz) };
  }
  return { x: def.x, z: def.z, rotY: def.rotY };
}

export { LANDMARK_IDS };

/** Cheap sanity checks used by tests to guard stable IDs and layout overlap. */
export function validateLayout(): string[] {
  const issues: string[] = [];
  const seen = new Set<string>();
  for (const d of defs) {
    if (seen.has(d.id)) issues.push(`duplicate entity id ${d.id}`);
    seen.add(d.id);
    if (!d.id || !/^[a-z]+(_[a-z0-9]+)*_\d+$|^landmark_[a-z]+$|^truck_\d+$/.test(d.id)) {
      issues.push(`unexpected id format ${d.id}`);
    }
    if (d.kind !== 'car' && d.kind !== 'ped') {
      if (d.x < PLAY_BOUNDS.minX - 2 || d.x > PLAY_BOUNDS.maxX + 2 || d.z < PLAY_BOUNDS.minZ - 3 || d.z > PLAY_BOUNDS.maxZ + 3) {
        issues.push(`${d.id} outside play field`);
      }
    }
  }
  for (const h of HOLE_DEFS) if (seen.has(h.id)) issues.push(`duplicate hole id ${h.id}`);
  for (const p of PICKUP_DEFS) if (seen.has(p.id)) issues.push(`duplicate pickup id ${p.id}`);
  // Building / landmark footprint overlap check (axis-aligned, including 0.25 gap).
  const big = defs.filter((d) => d.w && d.d && d.kind !== 'prop' && d.kind !== 'tree');
  for (let i = 0; i < big.length; i++) {
    for (let j = i + 1; j < big.length; j++) {
      const a = big[i];
      const b = big[j];
      const gapX = Math.abs(a.x - b.x) - (a.w! + b.w!) / 2;
      const gapZ = Math.abs(a.z - b.z) - (a.d! + b.d!) / 2;
      if (gapX < 0.2 && gapZ < 0.2) issues.push(`overlap ${a.id} / ${b.id} (gap ${gapX.toFixed(2)}, ${gapZ.toFixed(2)})`);
    }
  }
  return issues;
}
