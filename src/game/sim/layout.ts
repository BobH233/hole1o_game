import type {
  EntityDef,
  HoleDef,
  RouteDef,
  Vec2,
} from './types';
import { MAP_ZONE_RECTS, zonePointInRect } from './zones';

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
  boardwalk: { x0: 58.4, x1: 68.6, z0: -66.5, z1: 66.5, y: 0.13 },
  beach: { x0: 68.6, x1: 76, z0: -66.5, z1: 66.5, y: 0.055 },
  pier: { x: 72, z: 35.2, r: 5.8, y: 0.23 },
  ocean: { x0: 80.6, x1: 260, z0: -170, z1: 170, y: -0.14 },
  /** Deliberately larger than the logical playable circle so no edge is ever visible. */
  backdrop: { x0: -170, x1: 260, z0: -170, z1: 170 },
};

/**
 * Playable field: the street grid plus the enterable outer park ring on the west/north/south
 * and the existing boardwalk/beach strip on the east. The coast bound (maxX) is unchanged.
 */
export const PLAY_BOUNDS = { minX: -78, maxX: 76, minZ: -66, maxZ: 66 };

/** Boundary wall specification: continuous toy-city wall with its foot shifted outward from the
 * actual clamp line (initial hole radius 0.92 + view margin) and a light stone plinth filling
 * the band from PLAY_BOUNDS to the wall inner face. */
export const BOUNDARY_WALL = { gap: 1.12, thickness: 0.46, height: 0.8 } as const;

/** Disjoint outer-park lawn pieces (top y = 0.015), shared by the renderer and layout tests. */
export const OUTER_PARK_GROUND = {
  west: { x0: -78.5, x1: -58, z0: -66.5, z1: 66.5 },
  north: { x0: -58, x1: 58.4, z0: -66.5, z1: -48 },
  south: { x0: -58, x1: 58.4, z0: 48, z1: 66.5 },
} as const;

/** Disjoint cream walking-loop pieces around the outer park (top y = 0.017). */
export const OUTER_PARK_PATHS = {
  west: { x0: -60.95, x1: -58.85, z0: -50.25, z1: 50.25 },
  north: { x0: -58.85, x1: 58.4, z0: -50.25, z1: -48.15 },
  south: { x0: -58.85, x1: 58.4, z0: 48.15, z1: 50.25 },
} as const;

export interface OuterParkTreeSpec {
  x: number;
  z: number;
  variant: 'tree_round' | 'tree_cone' | 'tree_blossom';
  color: string;
  color2: string;
  size: number;
  score: number;
}

const OUTER_TREE_PALETTES: ReadonlyArray<readonly [string, string]> = [
  ['#55c96b', '#8ce17a'],
  ['#2fb98f', '#63d9b4'],
  ['#ff9cc2', '#ffd0e2'],
  ['#7bcf68', '#b7ed8e'],
  ['#38c4a0', '#7ee3c5'],
];

function makeOuterParkTree(x: number, z: number, kind: number): OuterParkTreeSpec {
  const pal = OUTER_TREE_PALETTES[kind % OUTER_TREE_PALETTES.length];
  const variant: OuterParkTreeSpec['variant'] =
    kind % 3 === 1 ? 'tree_cone' : kind % 5 === 2 ? 'tree_blossom' : 'tree_round';
  return {
    x,
    z,
    variant,
    color: pal[0],
    color2: pal[1],
    size: variant === 'tree_blossom' ? 1.05 : variant === 'tree_round' ? 1.1 : 1.15,
    score: variant === 'tree_blossom' ? 30 : 36,
  };
}

/**
 * Fixed outer-park trees (26): same positions, colours and cone/round/blossom mix as the old
 * non-eatable backdrop treeline, emitted by mapgen as real edible tree entities.
 */
export const OUTER_PARK_TREES: OuterParkTreeSpec[] = (() => {
  const out: OuterParkTreeSpec[] = [];
  const westZ = [-53, -45, -37, -19, -11, 10, 18, 35, 43, 51];
  westZ.forEach((z, i) => out.push(makeOuterParkTree(-64.2 - (i % 2) * 2.2, z, i)));
  const tbX = [-54, -45, -28, -16, 15, 27, 44, 54];
  tbX.forEach((x, i) => out.push(makeOuterParkTree(x, -53.6 - (i % 2) * 3.4, i + 1)));
  tbX.forEach((x, i) => out.push(makeOuterParkTree(x, 53.6 + (i % 2) * 3.4, i + 3)));
  return out;
})();

export interface RoadEndPlanterSpec {
  x: number;
  z: number;
  rotY: number;
  alongX: boolean;
  length: number;
  thickness: number;
}

/**
 * Fixed road-end long flower boxes (30 individual planters).
 * Positions, lengths and orientations match the old static park-gate rows exactly;
 * mapgen emits each box as its own swallowable prop and props.ts renders it in place.
 */
export const ROAD_END_PLANTERS: readonly RoadEndPlanterSpec[] = (() => {
  const specs: RoadEndPlanterSpec[] = [];
  const addRow = (cx: number, cz: number, width: number, alongX: boolean): void => {
    const n = width >= 7 ? 4 : 3;
    const spacing = width / n;
    const length = Math.min(1.85, spacing - 0.22);
    for (let i = 0; i < n; i++) {
      const offset = (i - (n - 1) / 2) * spacing;
      specs.push({
        x: cx + (alongX ? offset : 0),
        z: cz + (alongX ? 0 : offset),
        rotY: alongX ? 0 : Math.PI / 2,
        alongX,
        length,
        thickness: 0.84,
      });
    }
  };
  for (const [z, width] of [[-26, 6], [0, 8], [26, 6]] as Array<[number, number]>) {
    addRow(-68.5, z, width, false);
  }
  for (const z of [-58.5, 58.5]) {
    for (const [x, width] of [[-36, 6.5], [0, 8], [36, 6.5]] as Array<[number, number]>) {
      addRow(x, z, width, true);
    }
  }
  return specs;
})();

/** Shared gameplay metadata for each road-end long planter (single source for mapgen + validation). */
export const ROAD_END_PLANTER_SIZE = 1.45;
export const ROAD_END_PLANTER_SCORE = 120;
export const ROAD_END_PLANTER_SOLID_R = 0.85;

export const PIER_CENTER = { x: 72, z: 35.2, r: 5.8 };

export const BLOCK_TOP_Y = 0.185;

export function pointInBlock(x: number, z: number): BlockDef | null {
  for (const b of BLOCKS) {
    if (x >= b.x0 && x <= b.x1 && z >= b.z0 && z <= b.z1) return b;
  }
  return null;
}

export type PlayableGroundKind = 'block' | 'road' | 'pier' | 'boardwalk' | 'beach' | 'zone' | 'outerLawn' | 'outerPath' | 'cityApron';

/** Height of the visible top surface at a world position. */
export function surfaceY(x: number, z: number): number {
  if (pointInBlock(x, z)) return BLOCK_TOP_Y;
  const p = VIEW_WORLD.pier;
  if (Math.hypot(x - p.x, z - p.z) <= p.r + 0.05) return p.y;
  const bw = VIEW_WORLD.boardwalk;
  if (x >= bw.x0 && x <= bw.x1 && z >= bw.z0 && z <= bw.z1) return bw.y;
  const be = VIEW_WORLD.beach;
  if (x > be.x0 && x <= be.x1 && z >= be.z0 && z <= be.z1) return be.y;
  for (const r of ROADS_X) {
    if (x >= r.x0 && x <= r.x1 && z >= r.z0 && z <= r.z1) return 0.035;
  }
  for (const r of ROADS_Z) {
    if (x >= r.x0 && x <= r.x1 && z >= -58 && z <= 58) return 0.035;
  }
  if (x < 58.4) return 0.02;
  return 0.03;
}

/**
 * Which rendered ground surface covers a world point (null means a gap over the backdrop).
 * Mirrors the ground pieces built in render/baseWorld.ts; used by map/boundary regression tests.
 */
export function playableGroundKind(x: number, z: number): PlayableGroundKind | null {
  if (pointInBlock(x, z)) return 'block';
  const p = VIEW_WORLD.pier;
  if (Math.hypot(x - p.x, z - p.z) <= p.r + 0.05) return 'pier';
  const bw = VIEW_WORLD.boardwalk;
  if (x >= bw.x0 && x <= bw.x1 && z >= bw.z0 && z <= bw.z1) return 'boardwalk';
  const be = VIEW_WORLD.beach;
  if (x > be.x0 && x <= be.x1 && z >= be.z0 && z <= be.z1) return 'beach';
  for (const r of ROADS_X) {
    if (x >= r.x0 && x <= r.x1 && z >= r.z0 && z <= r.z1) return 'road';
  }
  for (const r of ROADS_Z) {
    if (x >= r.x0 && x <= r.x1 && z >= -58 && z <= 58) return 'road';
  }
  for (const r of [OUTER_PARK_PATHS.west, OUTER_PARK_PATHS.north, OUTER_PARK_PATHS.south]) {
    if (x >= r.x0 && x <= r.x1 && z >= r.z0 && z <= r.z1) return 'outerPath';
  }
  for (const r of Object.values(MAP_ZONE_RECTS)) {
    if (zonePointInRect(r, x, z)) return 'zone';
  }
  for (const r of [OUTER_PARK_GROUND.west, OUTER_PARK_GROUND.north, OUTER_PARK_GROUND.south]) {
    if (x >= r.x0 && x <= r.x1 && z >= r.z0 && z <= r.z1) return 'outerLawn';
  }
  const city = VIEW_WORLD.city;
  if (x >= city.x0 && x <= city.x1 && z >= city.z0 && z <= city.z1) return 'cityApron';
  return null;
}

// ---------------------------------------------------------------------------
// Routes (pedestrians loop around blocks / crosswalks; cars turn back onto opposing lanes).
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

// Each moving car follows a closed loop: its original straight lane, a semicircle U-turn
// near the road edge into the opposite lane, the opposite straight, and a second semicircle
// back to the start. The first segment (points[0] -> points[1]) always runs along the
// original straight in the original heading; mapgen startDist values are offsets on it.
const CAR_TURN_SEGMENTS = 12; // 15° per chord; sagitta <= 0.024 on the widest (r=2.75) turn
const CAR_EDGE_CLEARANCE = 1.45; // allow the van’s front and rear corners to swing out during the turn
const CAR_H_ROAD_X0 = -68;
const CAR_H_ROAD_X1 = 58.4;
const CAR_V_ROAD_Z0 = -58;
const CAR_V_ROAD_Z1 = 58;

// 3-decimal arc coordinates keep the shared layout payload compact (~4 KB extra for all 10 loops)
// while staying far below the visual/steering precision of the 15° chord approximation.
const roundArcCoord = (v: number): number => Math.round(v * 1000) / 1000;

function pushHorizontalArc(
  points: Array<[number, number]>,
  cx: number,
  zStart: number,
  bulgeX: 1 | -1,
  radius: number,
  includeEnd: boolean,
): void {
  const last = includeEnd ? CAR_TURN_SEGMENTS : CAR_TURN_SEGMENTS - 1;
  for (let k = 1; k <= last; k++) {
    const theta = (Math.PI * k) / CAR_TURN_SEGMENTS;
    points.push([
      roundArcCoord(cx + bulgeX * radius * Math.sin(theta)),
      roundArcCoord(zStart * Math.cos(theta)),
    ]);
  }
}

function horizontalLaneLoop(id: string, laneZ: number, xWest: number, xEast: number): RouteInternal {
  const radius = Math.abs(laneZ);
  const oppZ = -laneZ;
  const points: Array<[number, number]> = [];
  if (laneZ > 0) {
    // Original heading +X (eastbound): west -> east, turn at east, return west, turn at west.
    points.push([xWest, laneZ], [xEast, laneZ]);
    pushHorizontalArc(points, xEast, laneZ, 1, radius, true);
    points.push([xWest, oppZ]);
    pushHorizontalArc(points, xWest, oppZ, -1, radius, false);
  } else {
    // Original heading -X (westbound): east -> west, turn at west, return east, turn at east.
    points.push([xEast, laneZ], [xWest, laneZ]);
    pushHorizontalArc(points, xWest, laneZ, -1, radius, true);
    points.push([xEast, oppZ]);
    pushHorizontalArc(points, xEast, oppZ, 1, radius, false);
  }
  return addRoute(id, points, true, false);
}

function pushVerticalArc(
  points: Array<[number, number]>,
  cx: number,
  cz: number,
  xStartRel: number,
  bulgeZ: 1 | -1,
  radius: number,
  includeEnd: boolean,
): void {
  const last = includeEnd ? CAR_TURN_SEGMENTS : CAR_TURN_SEGMENTS - 1;
  for (let k = 1; k <= last; k++) {
    const theta = (Math.PI * k) / CAR_TURN_SEGMENTS;
    points.push([
      roundArcCoord(cx + xStartRel * Math.cos(theta)),
      roundArcCoord(cz + bulgeZ * radius * Math.sin(theta)),
    ]);
  }
}

function verticalLaneLoop(id: string, cx: number, laneX: number, zNorth: number, zSouth: number): RouteInternal {
  const radius = Math.abs(laneX - cx);
  const oppX = 2 * cx - laneX;
  const xStartRel = laneX - cx;
  const points: Array<[number, number]> = [];
  if (laneX < cx) {
    // Original heading +Z (southbound): north -> south, turn at south, return north, turn at north.
    points.push([laneX, zNorth], [laneX, zSouth]);
    pushVerticalArc(points, cx, zSouth, xStartRel, 1, radius, true);
    points.push([oppX, zNorth]);
    pushVerticalArc(points, cx, zNorth, -xStartRel, -1, radius, false);
  } else {
    // Original heading -Z (northbound): south -> north, turn at north, return south, turn at south.
    points.push([laneX, zSouth], [laneX, zNorth]);
    pushVerticalArc(points, cx, zNorth, xStartRel, -1, radius, true);
    points.push([oppX, zSouth]);
    pushVerticalArc(points, cx, zSouth, -xStartRel, 1, radius, false);
  }
  return addRoute(id, points, true, false);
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
  // Outer park promenades (enterable lawn ring): each loop stays clear of tree trunks,
  // parked/moving lanes, road-end planters and the boundary hedges.
  ped_loop_outer_south_w: rectRoute('ped_loop_outer_south_w', -31.5, 51.6, -6, 55.2),
  ped_loop_outer_south_e: rectRoute('ped_loop_outer_south_e', 5.8, 51.6, 31.6, 55.2),
  ped_loop_outer_north_w: rectRoute('ped_loop_outer_north_w', -31.5, -55.2, -6, -51.6),
  ped_loop_outer_north_e: rectRoute('ped_loop_outer_north_e', 5.8, -55.2, 31.6, -51.6),
  ped_loop_outer_west_s: rectRoute('ped_loop_outer_west_s', -61.4, 30.5, -59.2, 56.5),
  ped_loop_outer_west_c: rectRoute('ped_loop_outer_west_c', -61.4, -21.5, -59.2, -5.5),
  ped_loop_outer_west_n: rectRoute('ped_loop_outer_west_n', -61.4, -56.5, -59.2, -30.5),
};

// Car lanes. Right-hand traffic: vertical avenues keep southbound (+Z) on the west
// half and northbound (-Z) on the east half, leaving outer kerb strips for parking.
// All 10 moving cars run closed loops: original lane to the road end, semicircle U-turn
// into the opposite lane, back to the other end, and semicircle U-turn onto the original lane.
// Turn centres are inset so turn apexes stay on asphalt and clear of the road-end planters.
// Concentric arcs keep the two boulevard lanes apart even at the turn apex.
const mainTurn = { xWest: CAR_H_ROAD_X0 + 2.75 + CAR_EDGE_CLEARANCE, xEast: CAR_H_ROAD_X1 - 2.75 - CAR_EDGE_CLEARANCE };
const centerTurn = { zNorth: CAR_V_ROAD_Z0 + 1.4 + CAR_EDGE_CLEARANCE, zSouth: CAR_V_ROAD_Z1 - 1.4 - CAR_EDGE_CLEARANCE };
const avenueTurn = { zNorth: CAR_V_ROAD_Z0 + 1.1 + CAR_EDGE_CLEARANCE, zSouth: CAR_V_ROAD_Z1 - 1.1 - CAR_EDGE_CLEARANCE };
const CAR_ROUTES: Record<string, RouteInternal> = {
  car_main_e1: horizontalLaneLoop('car_main_e1', 1.3, mainTurn.xWest, mainTurn.xEast),
  car_main_e2: horizontalLaneLoop('car_main_e2', 2.75, mainTurn.xWest, mainTurn.xEast),
  car_main_w1: horizontalLaneLoop('car_main_w1', -1.3, mainTurn.xWest, mainTurn.xEast),
  car_main_w2: horizontalLaneLoop('car_main_w2', -2.75, mainTurn.xWest, mainTurn.xEast),
  car_center_s: verticalLaneLoop('car_center_s', 0, -1.4, centerTurn.zNorth, centerTurn.zSouth),
  car_center_n: verticalLaneLoop('car_center_n', 0, 1.4, centerTurn.zNorth, centerTurn.zSouth),
  car_east_s: verticalLaneLoop('car_east_s', 36, 34.9, avenueTurn.zNorth, avenueTurn.zSouth),
  car_east_n: verticalLaneLoop('car_east_n', 36, 37.1, avenueTurn.zNorth, avenueTurn.zSouth),
  car_west_s: verticalLaneLoop('car_west_s', -36, -37.1, avenueTurn.zNorth, avenueTurn.zSouth),
  car_west_n: verticalLaneLoop('car_west_n', -36, -34.9, avenueTurn.zNorth, avenueTurn.zSouth),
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

/**
 * Pedestrian initial start position must stay at least this far from every reserved
 * spawn point (single-player hole spawns, server respawn pool and friend-room candidates),
 * so a hole that spawns and never moves cannot swallow a ped on frame 0 or on ped respawn,
 * and newly spawned peds do not immediately startle. Routes/flee behaviour are unchanged.
 */
export const PED_SPAWN_CLEARANCE = 4.5;

/** Minimum centre spacing between any two pedestrians at frame 0 (cross-route included). */
export const PED_START_MIN_SPACING = 0.65;

/**
 * Pedestrian route distribution. The original 17 entries keep stable IDs ped_001..ped_029;
 * density-boost entries appended below continue sequentially (ped_030+) on long/1-2-person
 * routes, shopping corridors, the boardwalk and the new outer-park promenade loops.
 */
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
  // Density phase: extra pedestrians on existing city routes (stable old IDs unchanged).
  { routeId: 'ped_loop_b2', count: 1 },
  { routeId: 'ped_loop_c2', count: 1 },
  { routeId: 'ped_loop_park', count: 1 },
  { routeId: 'ped_loop_center', count: 1 },
  { routeId: 'ped_loop_c1', count: 1 },
  { routeId: 'ped_loop_d2', count: 1 },
  { routeId: 'ped_loop_c4', count: 1 },
  { routeId: 'ped_loop_d4', count: 1 },
  { routeId: 'ped_loop_d1', count: 1 },
  { routeId: 'ped_loop_a3', count: 1 },
  { routeId: 'ped_loop_east_x', count: 1 },
  { routeId: 'ped_loop_west_x', count: 1 },
  { routeId: 'ped_loop_boardwalk', count: 1 },
  // New outer-park pedestrian loops.
  { routeId: 'ped_loop_outer_south_w', count: 2 },
  { routeId: 'ped_loop_outer_south_e', count: 2 },
  { routeId: 'ped_loop_outer_north_w', count: 2 },
  { routeId: 'ped_loop_outer_north_e', count: 2 },
  { routeId: 'ped_loop_outer_west_s', count: 1 },
  { routeId: 'ped_loop_outer_west_c', count: 1 },
  { routeId: 'ped_loop_outer_west_n', count: 1 },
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

/**
 * Central-opening cone chains (4 cardinal spokes × 3 small cones). The first cone of each
 * spoke sits near the intersection edge (<5m from the centre spawn), the rest run front-to-back
 * on the double-yellow median beyond the zebra crossing (all within a straight 10m walk).
 * Median strips are clear of every moving-car lane and all zebra/pedestrian crossings.
 */
export const CENTRAL_OPENING_CONES: ReadonlyArray<{ x: number; z: number }> = [
  { x: 3.7, z: 0 }, { x: 7.6, z: 0 }, { x: 8.45, z: 0 },
  { x: -3.7, z: 0 }, { x: -7.6, z: 0 }, { x: -8.45, z: 0 },
  { x: 0, z: -3.84 }, { x: 0, z: -7.2 }, { x: 0, z: -8.8 },
  { x: 0, z: 3.84 }, { x: 0, z: 7.2 }, { x: 0, z: 8.8 },
];

/** Route helper used by the generator: entity defs carrying route data. */
export function routeEntityPose(def: EntityDef): { x: number; z: number; rotY: number } {
  if (def.routeId) {
    const p = sampleRoute(def.routeId, def.startDist ?? 0);
    return { x: p.x, z: p.z, rotY: Math.atan2(p.dx, p.dz) };
  }
  return { x: def.x, z: def.z, rotY: def.rotY };
}
