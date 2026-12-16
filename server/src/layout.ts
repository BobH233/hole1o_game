// 每房独立布局适配层：直接复用单机按种子生成地图的 API（src/game/sim/mapgen.ts::generateMap）。
//
// 适配规则：
//   - 深拷贝生成为本房独立的 RoundLayout，绝不修改 src/game/sim 的任何全局数据或缓存对象。
//   - 过滤单机 8 个金箱、末段空投货柜/补给（gold/cargo/drop）；保留联机自己的 3 个金箱
//     （落点从单机生成器给出的金箱候选点位中按种子选 3 个彼此最远的，复用其无碰撞开阔位置）。
//   - 8 个开局出生点从本房地图数据中确定性选取：无静物/拾取/金箱碰撞、与彼此分散、
//     附近有足够的可吞小件（不依赖道具）；重生点复用生成器的安全重生池。
//   - 传递数值 mapVersion、mapSeed 与 blockThemes（version 字符串保留用于展示/兼容）。

import type { EntityDef, EntityKind, PickupDef, RouteDef, Vec2 } from '../../shared/protocol';
import type { RoundLayout, GoldSpawnDef, RespawnPointDef, Bounds } from '../../shared/protocol';
import { PLAY_BOUNDS, surfaceY } from '../../src/game/sim/layout';
import { generateMap } from '../../src/game/sim/mapgen';
import { createRebuildDefs } from '../../src/game/sim/rebuilding';
import type { MapLayout } from '../../src/game/sim/types';
import { EAT_RATIO, NET_START_RADIUS } from '../../shared/protocol';

export const LAYOUT_VERSION_PREFIX = 'bh-mapgen-';
const EPS = 1e-9;
/** 开局 8 格/14 格内“可立即吞食”的半径与数量门槛（吞食阈值 = 初始半径 × 共享 EAT_RATIO）。 */
const NEAR_RADIUS = 8;
const FAR_RADIUS = 14;
const MIN_NEAR_EATABLE = 2;
const TARGET_NEAR_EATABLE = 3;
const MIN_FAR_EATABLE = 6;
/** 不能全靠动态行人：8 格内至少 2 个静态食物、14 格内至少 4 个静态食物（道具不计入食物）。 */
const MIN_NEAR_STATIC = 2;
const MIN_FAR_STATIC = 4;
const MIN_SPAWN_DIST = 8;
/** 双人（前两席）优先从相距足够远的公平配对中选，避免两席挤在一起或资源悬殊。 */
const PREFERRED_FIRST_PAIR_DIST = 28;
/** 公平配对在找不到 >=28 距离组合时的次选距离下限（仍高于既有硬性下限 24）。 */
const FAIR_FIRST_PAIR_MIN_DIST = 24;
const MAX_SPAWN_CANDIDATES = 8;

const FILTERED_KINDS = new Set<EntityKind>(['gold', 'cargo', 'drop']);

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 从候选落点选 3 个最远的（最远点采样）：首点由种子决定，其余取离已选点最近距离最大者。 */
function chooseGoldPositions(goldDefs: EntityDef[], seed: number): Vec2[] {
  const pool = goldDefs.map((g) => ({ x: g.x, z: g.z }));
  if (pool.length <= 3) return pool;
  const rng = mulberry32((seed ^ 0x51f15e) >>> 0);
  const first = Math.floor(rng() * pool.length) % pool.length;
  const chosen: Vec2[] = [pool.splice(first, 1)[0]];
  while (chosen.length < 3 && pool.length > 0) {
    let bestIdx = 0;
    let bestDist = -1;
    for (let i = 0; i < pool.length; i++) {
      let nearest = Infinity;
      for (const c of chosen) nearest = Math.min(nearest, Math.hypot(pool[i].x - c.x, pool[i].z - c.z));
      if (nearest > bestDist + 1e-9) {
        bestDist = nearest;
        bestIdx = i;
      }
    }
    chosen.push(pool.splice(bestIdx, 1)[0]);
  }
  return chosen;
}

function makeGoldDefs(positions: Vec2[]): GoldSpawnDef[] {
  return positions.map((p, i) => ({
    id: `gold_${String(i + 1).padStart(2, '0')}`,
    x: p.x,
    z: p.z,
    rotY: (i * 0.7) % 6.28,
  }));
}

function buildRespawnPoints(map: MapLayout): RespawnPointDef[] {
  const out: RespawnPointDef[] = [];
  const seen = new Set<string>();
  const add = (p: Vec2) => {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.z)) return;
    const key = `${p.x.toFixed(2)},${p.z.toFixed(2)}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ id: `spawn_${String(out.length + 1).padStart(2, '0')}`, x: p.x, z: p.z });
  };
  for (const p of map.playerSpawns) add(p);
  for (const p of map.aiSpawns) add(p);
  return out;
}

function cloneRoute(r: RouteDef): RouteDef {
  return {
    id: r.id,
    points: r.points.map((p) => [p[0], p[1]] as [number, number]),
    closed: r.closed,
    wrap: r.wrap,
  };
}

/** 候选点是否与静态实体/拾取/联机金箱碰撞（保守留出开局洞口与移动余量）。 */
function spawnPointClear(
  x: number,
  z: number,
  entities: EntityDef[],
  pickups: PickupDef[],
  goldSpawns: GoldSpawnDef[],
  bounds: Bounds,
): boolean {
  if (x < bounds.minX + 2.5 || x > bounds.maxX - 2.5 || z < bounds.minZ + 2.5 || z > bounds.maxZ - 2.5) return false;
  for (const p of pickups) if (Math.hypot(p.x - x, p.z - z) < 2.3) return false;
  for (const g of goldSpawns) if (Math.hypot(g.x - x, g.z - z) < 2.6) return false;
  for (const def of entities) {
    if (def.routeId) continue; // 行驶车辆/行人不作为出生点静物碰撞
    if (FILTERED_KINDS.has(def.kind)) continue;
    let blocked = false;
    if (def.kind === 'house' || def.kind === 'building' || def.kind === 'tall') {
      const ex = (def.w ?? 4) / 2 + 1.1;
      const ez = (def.d ?? 4) / 2 + 1.1;
      blocked = Math.abs(x - def.x) < ex && Math.abs(z - def.z) < ez;
    } else if (def.kind === 'landmark') {
      const r = def.variant === 'landmark_ferris' ? 3.5 : def.variant === 'landmark_cupcake' ? 3.2 : 2.95;
      blocked = Math.hypot(x - def.x, z - def.z) < r + 1.2;
    } else if (def.kind === 'tree') {
      blocked = Math.hypot(x - def.x, z - def.z) < 0.24 + 1.0;
    } else if (def.kind === 'prop' || def.kind === 'car') {
      blocked = Math.hypot(x - def.x, z - def.z) < def.solidR + 1.0;
    }
    if (blocked) return false;
  }
  return true;
}

/**
 * 候选出生点的食物/资源度量（可复用纯函数）。
 * 可吞判定严格使用共享阈值 `size <= NET_START_RADIUS * EAT_RATIO`（0.92），
 * 路线实体（行人/行驶车）使用路线 `routeId + startDist` 的初始位置，而非定义里的 (0,0) 占位。
 */
export interface SpawnCandidate {
  x: number;
  z: number;
  /** 8/14 格内可立即吞食的食物数量（静态 + 初始在路线上的行人；不含道具/金箱）。 */
  items8: number;
  static8: number;
  items14: number;
  static14: number;
  /** 8/14 格内可吞食物的基础分之和（不含倍率）。 */
  base8: number;
  base14: number;
  /** 近距资源综合分（用于平衡选择，不是游戏数值）。 */
  richness: number;
}

interface InitialFood {
  x: number;
  z: number;
  score: number;
  dynamic: boolean;
}

interface RouteSample {
  points: Array<[number, number]>;
  segLens: number[];
  total: number;
}

function buildRouteSampler(routes: RouteDef[]): (routeId: string, dist: number) => { x: number; z: number } {
  const table = new Map<string, RouteSample>();
  for (const r of routes) {
    const segLens: number[] = [];
    let total = 0;
    for (let i = 0; i < r.points.length - 1; i++) {
      const l = Math.hypot(r.points[i + 1][0] - r.points[i][0], r.points[i + 1][1] - r.points[i][1]);
      segLens.push(l);
      total += l;
    }
    if (r.closed && r.points.length > 2) {
      const a = r.points[0];
      const b = r.points[r.points.length - 1];
      const l = Math.hypot(a[0] - b[0], a[1] - b[1]);
      segLens.push(l);
      total += l;
    }
    table.set(r.id, { points: r.points, segLens, total });
  }
  return (routeId, dist) => {
    const route = table.get(routeId);
    if (!route || route.total <= EPS) return { x: route?.points[0]?.[0] ?? 0, z: route?.points[0]?.[1] ?? 0 };
    let d = dist % route.total;
    if (d < 0) d += route.total;
    for (let i = 0; i < route.segLens.length; i++) {
      const len = route.segLens[i];
      if (d <= len || i === route.segLens.length - 1) {
        const a = route.points[i];
        const b = route.points[i + 1] ?? route.points[0];
        const t = len > 1e-6 ? Math.min(1, d / len) : 0;
        return { x: a[0] + (b[0] - a[0]) * t, z: a[1] + (b[1] - a[1]) * t };
      }
      d -= len;
    }
    return { x: route.points[0][0], z: route.points[0][1] };
  };
}

/** 第 0 帧移动前所有可立即吞食的城市小件（静态物 + 行人实际路线起点；不含道具与联机金箱）。 */
function buildInitialFoods(layout: RoundLayout): InitialFood[] {
  const eatableMax = NET_START_RADIUS * EAT_RATIO + EPS;
  const sample = buildRouteSampler(layout.routes);
  const foods: InitialFood[] = [];
  for (const def of layout.entities) {
    if (FILTERED_KINDS.has(def.kind)) continue; // 金箱/末段货物不是普通食物
    if (!(def.size <= eatableMax)) continue;
    let x = def.x;
    let z = def.z;
    if (def.routeId) {
      const pose = sample(def.routeId, def.startDist ?? 0);
      x = pose.x;
      z = pose.z;
    }
    foods.push({ x, z, score: def.score, dynamic: Boolean(def.routeId) });
  }
  return foods;
}

function measureSpawn(x: number, z: number, foods: InitialFood[]): SpawnCandidate {
  let items8 = 0;
  let static8 = 0;
  let items14 = 0;
  let static14 = 0;
  let base8 = 0;
  let base14 = 0;
  for (const f of foods) {
    const d = Math.hypot(f.x - x, f.z - z);
    if (d <= NEAR_RADIUS + EPS) {
      items8 += 1;
      if (!f.dynamic) static8 += 1;
      base8 += f.score;
    }
    if (d <= FAR_RADIUS + EPS) {
      items14 += 1;
      if (!f.dynamic) static14 += 1;
      base14 += f.score;
    }
  }
  // 近距数量/基础分为主，14 格成长可达资源为辅。
  const richness = base8 + 0.35 * base14 + 4 * items8 + 0.5 * items14;
  return { x, z, items8, static8, items14, static14, base8, base14, richness };
}

function meetsHardSpawnCriteria(c: SpawnCandidate): boolean {
  return (
    c.items8 >= MIN_NEAR_EATABLE &&
    c.items14 >= MIN_FAR_EATABLE &&
    c.static8 >= MIN_NEAR_STATIC &&
    c.static14 >= MIN_FAR_STATIC
  );
}

/**
 * 收集满足硬性公平条件的出生候选点（无碰撞、8 格≥2 可吞且静态食物≥2、
 * 14 格≥6 可吞且静态食物≥4；路线实体按真实初始路线位置计算）。
 * 默认只用安全重生池/给定点；includeGrid=true 时补充 4 单位网格扫描点以确保候选充足。
 */
export function collectSpawnCandidates(
  layout: RoundLayout,
  rawPoints: Vec2[] = layout.respawnPoints,
  includeGrid = false,
): SpawnCandidate[] {
  const foods = buildInitialFoods(layout);
  const seen = new Set<string>();
  const points: Array<{ x: number; z: number }> = [];
  const push = (x: number, z: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(z)) return;
    const key = `${x.toFixed(2)},${z.toFixed(2)}`;
    if (seen.has(key)) return;
    seen.add(key);
    points.push({ x, z });
  };
  for (const p of rawPoints) push(p.x, p.z);
  if (includeGrid) {
    const b = layout.bounds;
    const startX = Math.ceil((b.minX + 3) / 4) * 4;
    const startZ = Math.ceil((b.minZ + 3) / 4) * 4;
    for (let x = startX; x <= b.maxX - 3; x += 4) {
      for (let z = startZ; z <= b.maxZ - 3; z += 4) push(x, z);
    }
  }
  const out: SpawnCandidate[] = [];
  for (const p of points) {
    if (!spawnPointClear(p.x, p.z, layout.entities, layout.pickups, layout.goldSpawns, layout.bounds)) continue;
    const c = measureSpawn(p.x, p.z, foods);
    if (meetsHardSpawnCriteria(c)) out.push(c);
  }
  return out;
}

function candidateDistance(a: { x: number; z: number }, b: { x: number; z: number }): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

function minDistanceTo(c: SpawnCandidate, chosen: SpawnCandidate[]): number {
  let md = Infinity;
  for (const s of chosen) md = Math.min(md, candidateDistance(c, s));
  return md;
}

/**
 * 选 8 个“贴近房内中位资源”且彼此分散的候选点：
 * - 候选硬门槛：优先 items8>=3 且 base8>=30（不足时才退回 items8>=3 / 全部候选）；
 * - 以候选池中位数 items8 / base8 为目标，用多种确定性排序贪心构图（不筛种子）；
 * - 评分先最小化对中位数的总偏离，再最小化房间内 items8/base8 方差，最后才看重最低资源；
 * - 这样首对仍从公平配对里选，后 6 席随机分配时各自均值都接近房间中位水平。
 */
function pickBalancedSpawnSet(candidates: SpawnCandidate[], count: number, minDist: number): SpawnCandidate[] | null {
  if (candidates.length < count) return null;
  const baseOk = candidates.filter((c) => c.base8 >= 30 && c.items8 >= 3);
  const nearOk = candidates.filter((c) => c.items8 >= 3);
  const pool = baseOk.length >= count ? baseOk : nearOk.length >= count ? nearOk : candidates;
  if (pool.length < count) return null;
  const med = (arr: number[]): number => {
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  };
  const targetItems = med(pool.map((c) => c.items8));
  const targetBase = med(pool.map((c) => c.base8));
  const complete: SpawnCandidate[][] = [];
  const consider = (set: SpawnCandidate[]): void => {
    if (set.length === count) complete.push(set);
  };
  const greedyFrom = (order: SpawnCandidate[]): void => {
    const chosen: SpawnCandidate[] = [];
    for (const c of order) {
      if (chosen.length >= count) break;
      if (chosen.every((p) => candidateDistance(p, c) >= minDist - 1e-9)) chosen.push(c);
    }
    consider(chosen);
  };
  for (const wBase of [0, 0.05, 0.15, 0.3]) {
    for (const tieMode of [0, 1, 2]) {
      const order = [...pool].sort((a, b) => {
        const da = Math.abs(a.items8 - targetItems) * 100 + Math.abs(a.base8 - targetBase) * wBase;
        const db = Math.abs(b.items8 - targetItems) * 100 + Math.abs(b.base8 - targetBase) * wBase;
        if (Math.abs(da - db) > 1e-9) return da - db;
        if (tieMode === 1) return b.richness - a.richness;
        if (tieMode === 2) return a.x - b.x || a.z - b.z;
        return 0;
      });
      greedyFrom(order);
      greedyFrom([...order].reverse());
    }
  }
  for (const anchor of pool) {
    const order = [...pool].sort((a, b) => {
      const da =
        Math.abs(a.items8 - anchor.items8) * 100 +
        Math.abs(a.base8 - anchor.base8) * 0.2 +
        Math.abs(a.richness - anchor.richness) * 0.01;
      const db =
        Math.abs(b.items8 - anchor.items8) * 100 +
        Math.abs(b.base8 - anchor.base8) * 0.2 +
        Math.abs(b.richness - anchor.richness) * 0.01;
      return da - db;
    });
    greedyFrom(order);
  }
  if (complete.length === 0) return null;
  const key = (set: SpawnCandidate[]): number[] => {
    let itMean = 0;
    let baMean = 0;
    for (const c of set) {
      itMean += c.items8;
      baMean += c.base8;
    }
    itMean /= count;
    baMean /= count;
    let itVar = 0;
    let baVar = 0;
    let closeIt = 0;
    let closeBa = 0;
    let minBase = Infinity;
    let minRich = Infinity;
    for (const c of set) {
      itVar += (c.items8 - itMean) ** 2;
      baVar += (c.base8 - baMean) ** 2;
      closeIt += Math.abs(c.items8 - targetItems);
      closeBa += Math.abs(c.base8 - targetBase);
      minBase = Math.min(minBase, c.base8);
      minRich = Math.min(minRich, c.richness);
    }
    return [closeIt, itVar, closeBa, baVar, -minBase, -minRich];
  };
  const compare = (a: number[], b: number[]): number => {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const av = a[i] ?? 0;
      const bv = b[i] ?? 0;
      if (Math.abs(av - bv) > 1e-9) return av - bv;
    }
    return 0;
  };
  complete.sort((a, b) => compare(key(a), key(b)));
  return complete[0];
}

/**
 * 从前两席配对中选资源最接近且相距足够远的一对；首对内部顺序与后 6 席
 * 只由地图种子决定、与资源无关（均匀洗牌），消除固定席位资源偏置。
 * 选中的 8 个点位集合本身不变，且同种子完全可复现。
 */
function orderSpawnSet(set: SpawnCandidate[], seed: number): RespawnPointDef[] {
  const n = set.length;
  let maxPairDist = 0;
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) maxPairDist = Math.max(maxPairDist, candidateDistance(set[i], set[j]));
  const pairDistFloor = Math.min(PREFERRED_FIRST_PAIR_DIST, maxPairDist);
  let bestI = 0;
  let bestJ = 1;
  let bestKey: number[] | null = null;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const d = candidateDistance(set[i], set[j]);
      const a = set[i];
      const b = set[j];
      const itemsGap = Math.abs(a.items8 - b.items8);
      const baseGap = Math.abs(a.base8 - b.base8);
      // 近处资源相近优先：可吞数量差 <=1 且 8 格基础分差 <=30 为合格公平组合。
      const fairOk = itemsGap <= 1 && baseGap <= 30;
      const overPenalty = (itemsGap > 1 ? (itemsGap - 1) * 1000 : 0) + (baseGap > 30 ? (baseGap - 30) * 100 : 0);
      const fair = overPenalty + itemsGap * 40 + baseGap + 0.25 * Math.abs(a.richness - b.richness);
      // 配对优先级：
      //   0) 公平合格且距离 >=28（首选，兼顾分散）；
      //   1) 公平合格且距离 >=24（首选的合规次选，避免为了凑 28 选到不公组合）；
      //   2) 原保底路径：先保持距离底线 min(28, 最大可达距离)，再按资源接近度选。
      let key: number[];
      if (fairOk && d >= PREFERRED_FIRST_PAIR_DIST - 1e-9) {
        key = [0, fair, -d];
      } else if (fairOk && d >= FAIR_FIRST_PAIR_MIN_DIST - 1e-9) {
        key = [1, fair, -d];
      } else {
        key = [2, d >= pairDistFloor - 1e-9 ? 0 : 1, fair, -d];
      }
      const keyBetter = (x: number[], y: number[] | null): boolean => {
        if (!y) return true;
        const n = Math.max(x.length, y.length);
        for (let k = 0; k < n; k++) {
          const xv = x[k] ?? 0;
          const yv = y[k] ?? 0;
          if (Math.abs(xv - yv) > 1e-9) return xv < yv;
        }
        return false;
      };
      if (keyBetter(key, bestKey)) {
        bestKey = key;
        bestI = i;
        bestJ = j;
      }
    }
  }
  const rng = mulberry32((seed ^ 0x9e3779b9) >>> 0);
  const firstTwo = [set[bestI], set[bestJ]];
  if (rng() < 0.5) [firstTwo[0], firstTwo[1]] = [firstTwo[1], firstTwo[0]];
  const rest = set.filter((_, idx) => idx !== bestI && idx !== bestJ);
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1)) % (i + 1);
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  return [...firstTwo, ...rest].map((p, i) => ({
    id: `start_${String(i + 1).padStart(2, '0')}`,
    x: p.x,
    z: p.z,
  }));
}

function chooseInitialSpawns(previewLayout: RoundLayout, rawPoints: Vec2[], seed: number): RespawnPointDef[] {
  let pool = collectSpawnCandidates(previewLayout, rawPoints, false);
  let preferred = pool.filter((c) => c.items8 >= TARGET_NEAR_EATABLE);
  let set = pickBalancedSpawnSet(preferred, MAX_SPAWN_CANDIDATES, MIN_SPAWN_DIST);
  // 所需候选不足/无法满足间距时补充网格扫描点（仅从现有地图几何里挑点）。
  if (!set || preferred.length < MAX_SPAWN_CANDIDATES) {
    pool = collectSpawnCandidates(previewLayout, rawPoints, true);
    preferred = pool.filter((c) => c.items8 >= TARGET_NEAR_EATABLE);
    set = pickBalancedSpawnSet(preferred, MAX_SPAWN_CANDIDATES, MIN_SPAWN_DIST);
  }
  if (!set) {
    // 次选：允许 8 格内恰好 2 个可吞（仍满足硬性最低门槛）。
    set = pickBalancedSpawnSet(pool, MAX_SPAWN_CANDIDATES, MIN_SPAWN_DIST);
  }
  if (!set) {
    // 不静默放宽最小间距：找不到同时满足硬门槛与 MIN_SPAWN_DIST 的 8 点则明确失败，
    // 由开局准备层捕获并让当前房间回到大厅重试（不影响其他房间）。
    throw new Error(`unable to select ${MAX_SPAWN_CANDIDATES} spawn candidates with min distance ${MIN_SPAWN_DIST} (pool=${pool.length})`);
  }
  return orderSpawnSet(set, seed);
}

/**
 * 构建一局独立布局。直接调用单机 generateMap(seed)，不维护第二套地图生成器；
 * 返回深拷贝，房间之间互不影响。
 */
export function buildRoundLayout(seed: number): RoundLayout {
  const mapSeed = seed >>> 0;
  const map = generateMap(mapSeed);

  const mapGoldDefs = map.entities.filter((d) => d.kind === 'gold');
  const goldPositions = chooseGoldPositions(mapGoldDefs, mapSeed);
  const goldSpawns = makeGoldDefs(goldPositions);
  const goldIds = new Set(goldSpawns.map((g) => g.id));

  // 过滤单机金箱与末段空投（gold/cargo/drop），其余实体深拷贝为本房数据。
  const entities: EntityDef[] = [];
  for (const def of map.entities) {
    if (FILTERED_KINDS.has(def.kind)) continue;
    entities.push({ ...def });
  }
  // 联机自己的 3 个金箱（分数/大小按联机规则；solidR=0，不阻挡；位置复用生成器给出的开阔金箱点位）。
  for (const g of goldSpawns) {
    if (!goldIds.has(g.id)) continue;
    entities.push({
      id: g.id,
      kind: 'gold' as const,
      variant: 'gold',
      x: g.x,
      z: g.z,
      rotY: g.rotY,
      size: 1.75,
      score: 520,
      solidR: 0,
      baseY: surfaceY(g.x, g.z),
      color: '#ffc83d',
      color2: '#ff7a3d',
      accent: '#fff3b0',
      label: '金礼盒',
    });
  }

  const pickups: PickupDef[] = map.pickups.map((p) => ({ ...p }));
  const routes: RouteDef[] = Object.values(map.routes).map(cloneRoute);
  const bounds: Bounds = {
    minX: PLAY_BOUNDS.minX,
    maxX: PLAY_BOUNDS.maxX,
    minZ: PLAY_BOUNDS.minZ,
    maxZ: PLAY_BOUNDS.maxZ,
  };
  const respawnPoints = buildRespawnPoints(map);
  const blockThemes: Record<string, string> = { ...map.blockThemes };
  const mapVersion = map.version;

  const preview: RoundLayout = {
    version: `${LAYOUT_VERSION_PREFIX}${mapVersion}`,
    seed: mapSeed,
    mapVersion,
    mapSeed,
    blockThemes,
    bounds,
    entities,
    pickups,
    routes,
    respawnPoints,
    initialSpawns: [],
    goldSpawns,
  };
  const rawPoints: Vec2[] = [];
  for (const h of map.holes) rawPoints.push({ x: h.spawnX, z: h.spawnZ });
  for (const p of map.playerSpawns) rawPoints.push({ x: p.x, z: p.z });
  for (const p of map.aiSpawns) rawPoints.push({ x: p.x, z: p.z });
  const initialSpawns = chooseInitialSpawns(preview, rawPoints, mapSeed);
  // Inactive rebuild definitions are appended only after spawn selection / gold choice,
  // so the original opening (and map generator output/fingerprint) stays byte-identical.
  const rebuildDefs = createRebuildDefs(entities, mapSeed);
  return { ...preview, initialSpawns, entities: [...entities, ...rebuildDefs] };
}
