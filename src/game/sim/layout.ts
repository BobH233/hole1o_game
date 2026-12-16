import type {
  EntityDef,
  HoleDef,
  RouteDef,
  Vec2,
} from './types';

// ---------------------------------------------------------------------------
// Static world skeleton: coastline, road network, blocks, routes and stable IDs.
// The per-round city (buildings, props, pickups, parked cars, landmarks, drops…)
// is produced by mapgen.ts from a map seed; this file never holds round state.
// ---------------------------------------------------------------------------

export interface BlockDef {
  id: string;
  x0: number;
  x1: number;
  z0: number;
  z1: number;
  /** Default theme (kept for fallback / editor use). Per-round themes live in MapLayout. */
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

export const PIER_CENTER = { x: 72, z: 35.2, r: 5.8 };

export const BLOCK_TOP_Y = 0.185;

export function pointInBlock(x: number, z: number): BlockDef | null {
  for (const b of BLOCKS) {
    if (x >= b.x0 && x <= b.x1 && z >= b.z0 && z <= b.z1) return b;
  }
  return null;
}

/** Height of the visible top surface at a world position. */
export function surfaceY(x: number, z: number): number {
  if (pointInBlock(x, z)) return BLOCK_TOP_Y;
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
// The road network is fixed, so routes are shared by every generated city.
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

// Pedestrian loops (fixed around blocks and crosswalks).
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
  ped_loop_a3: rectRoute('ped_loop_a3', -56.2, 4.6, -39.85, 22.4),
  ped_loop_boardwalk: rectRoute('ped_loop_boardwalk', 61.2, -45.5, 64.8, 45.5),
  ped_loop_center: rectRoute('ped_loop_center', -5.8, -5.4, 5.8, 5.4),
  ped_loop_east_x: rectRoute('ped_loop_east_x', 30.2, -5.4, 41.8, 5.4),
  ped_loop_west_x: rectRoute('ped_loop_west_x', -41.8, -5.4, -30.2, 5.4),
  ped_loop_north: rectRoute('ped_loop_north', -5.8, -31.4, 5.8, -20.6),
  ped_loop_south: rectRoute('ped_loop_south', -5.8, 20.6, 5.8, 31.4),
};

// Car lanes. Right-hand traffic: vertical avenues keep southbound (+Z) on the west
// half and northbound (-Z) on the east half, leaving outer kerb strips for parking.
const CAR_ROUTES: Record<string, RouteInternal> = {
  car_main_e1: lineRoute('car_main_e1', -66, 1.3, 57.6, 1.3),
  car_main_e2: lineRoute('car_main_e2', -66, 2.75, 57.6, 2.75),
  car_main_w1: lineRoute('car_main_w1', 57.6, -1.3, -66, -1.3),
  car_main_w2: lineRoute('car_main_w2', 57.6, -2.75, -66, -2.75),
  car_center_s: lineRoute('car_center_s', -1.4, -51.5, -1.4, 51.5),
  car_center_n: lineRoute('car_center_n', 1.4, 51.5, 1.4, -51.5),
  car_east_s: lineRoute('car_east_s', 34.9, -51.5, 34.9, 51.5),
  car_east_n: lineRoute('car_east_n', 37.1, 51.5, 37.1, -51.5),
  car_west_s: lineRoute('car_west_s', -37.1, -51.5, -37.1, 51.5),
  car_west_n: lineRoute('car_west_n', -34.9, 51.5, -34.9, -51.5),
};

const ALL_ROUTES = new Map<string, RouteInternal>();
for (const r of Object.values(PED_ROUTES)) ALL_ROUTES.set(r.id, r);
for (const r of Object.values(CAR_ROUTES)) ALL_ROUTES.set(r.id, r);
/** Alias exported for mapgen validation. */
export const ROUTE_MAP: ReadonlyMap<string, RouteInternal> = ALL_ROUTES;
export type { RouteInternal };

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

/** Closest point on a closed pedestrian loop (used for smooth off-route recovery). */
export function projectRoute(
  routeId: string,
  x: number,
  z: number,
): { x: number; z: number; dist: number; distToPath: number; dx: number; dz: number } {
  const route = ALL_ROUTES.get(routeId);
  if (!route) return { x, z, dist: 0, distToPath: 0, dx: 0, dz: 1 };
  let best = { x, z, dist: 0, distToPath: Infinity, dx: 0, dz: 1 };
  let acc = 0;
  for (let i = 0; i < route.segLens.length; i++) {
    const len = route.segLens[i];
    const a = route.points[i];
    const b = route.points[i + 1] ?? route.points[0];
    const ux = (b[0] - a[0]) / (len || 1);
    const uz = (b[1] - a[1]) / (len || 1);
    const tRaw = (x - a[0]) * ux + (z - a[1]) * uz;
    const along = Math.max(0, Math.min(len, tRaw));
    const px = a[0] + ux * along;
    const pz = a[1] + uz * along;
    const d = Math.hypot(x - px, z - pz);
    if (d < best.distToPath) {
      best = { x: px, z: pz, dist: acc + along, distToPath: d, dx: ux, dz: uz };
    }
    acc += len;
  }
  if (best.distToPath === Infinity) best.distToPath = 0;
  return best;
}

export const ROUTES: Record<string, RouteDef> = Object.fromEntries(
  Array.from(ALL_ROUTES.values()).map((r) => [r.id, { id: r.id, points: r.points, closed: r.closed, wrap: r.wrap }]),
);

// ---------------------------------------------------------------------------
// Stable IDs and identity tables (positions come from MapLayout).
// ---------------------------------------------------------------------------

export const LANDMARK_IDS = ['landmark_ferris', 'landmark_clock', 'landmark_light'] as const;
export const LANDMARK_ID_LIST: string[] = [...LANDMARK_IDS];
export const PICKUP_IDS: string[] = Array.from({ length: 8 }, (_, i) => `pickup_${i}`);
export const GOLD_IDS: string[] = Array.from({ length: 8 }, (_, i) => `gold_${String(i + 1).padStart(2, '0')}`);
export const PARKED_CAR_IDS: string[] = Array.from({ length: 15 }, (_, i) => `parked_${String(i + 1).padStart(2, '0')}`);

/** Hole identities + default spawns. A round's actual spawns live in layout.holes. */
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

/** Pedestrian route distribution (stable IDs ped_001..ped_029 follow this order). */
export const PED_ROUTE_PLAN: Array<{ routeId: string; count: number }> = [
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

/** Moving traffic plan (stable IDs car_001..car_010 follow this order). */
export const CAR_ROUTE_PLAN: Array<{ routeId: string; variant: 'compact' | 'taxi' | 'van' }> = [
  { routeId: 'car_main_e1', variant: 'compact' },
  { routeId: 'car_main_e2', variant: 'taxi' },
  { routeId: 'car_main_w1', variant: 'compact' },
  { routeId: 'car_main_w2', variant: 'van' },
  { routeId: 'car_center_s', variant: 'compact' },
  { routeId: 'car_center_n', variant: 'taxi' },
  { routeId: 'car_east_s', variant: 'compact' },
  { routeId: 'car_east_n', variant: 'van' },
  { routeId: 'car_west_s', variant: 'taxi' },
  { routeId: 'car_west_n', variant: 'compact' },
];

/** Handcrafted park block: ferris wheel hub / pond / entrance path (B1). */
export const PARK_HUB = { x: -18.4, z: -38.3, r: 5.45 };
export const PARK_POND = { x: -26.0, z: -36.3, r: 2.15 };
export const PARK_PATH = { x: -18.4, z0: -32.4, z1: -26.6, halfW: 1.55 };
export const FERRIS_POS = { x: -18.4, z: -38.3 };
export const LIGHTHOUSE_POS = { x: 72, z: 35.2 };
export const TRUCK_POS = { x: 63.6, z: 32.4 };

/** Boardwalk + beach palm positions (part of the handcrafted coastline). */
export const COAST_PALMS: Array<{ x: number; z: number; variant: 'tree_palm'; color: string; color2: string }> = [
  ...[-45, -35, -24, -13, -3, 8, 18, 45.5].map((z) => ({ x: 66.2, z, variant: 'tree_palm' as const, color: '#34c77b', color2: '#ffe066' })),
  ...[
    [70.2, -40], [70.2, -22], [70.2, -8], [71.0, 10], [70.5, 46.8],
  ].map(([x, z]) => ({ x, z, variant: 'tree_palm' as const, color: '#3bcf80', color2: '#ffd95e' })),
];

/** Static street-lamp rhythm (sidewalk corners / boardwalk edge). */
export const STREET_LAMPS: Array<[number, number]> = [
  [-31.7, -4.85], [-5.0, -4.85], [5.0, -4.85], [31.7, -4.85], [40.3, -4.85], [56.8, -4.85],
  [-31.7, 4.85], [-5.0, 4.85], [5.0, 4.85], [31.7, 4.85], [40.3, 4.85], [56.8, 4.85],
  [-25.8, -29.86], [-11.0, -29.86], [-26.2, 29.86], [-11.7, 29.86], [9.9, 29.86], [27.2, 29.86],
  ...[-43, -31, -19, -7, 5, 17, 29, 43].map((z) => [59.95, z] as [number, number]),
];

/** Route helper used by the generator: entity defs carrying route data. */
export function routeEntityPose(def: EntityDef): { x: number; z: number; rotY: number } {
  if (def.routeId) {
    const p = sampleRoute(def.routeId, def.startDist ?? 0);
    return { x: p.x, z: p.z, rotY: Math.atan2(p.dx, p.dz) };
  }
  return { x: def.x, z: def.z, rotY: def.rotY };
}
