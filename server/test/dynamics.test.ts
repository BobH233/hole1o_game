// 动态行人/车辆、每房种子地图适配与重连回归测试。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COUNTDOWN_MS,
  EAT_RATIO,
  NET_START_RADIUS,
  applyDelta,
  createViewFromFull,
  type EntityDef,
  type FullSnapshot,
  type NetEntityState,
  type RoundLayout,
  type RouteDef,
} from '../../shared/protocol';
import { buildRoundLayout, collectSpawnCandidates } from '../src/layout';
import { CAR_ROUTE_PLAN, PED_ROUTE_PLAN, ROUTES, routeLength, sampleRoute } from '../../src/game/sim/layout';
import { MAPGEN_VERSION } from '../../src/game/sim/mapgen';
import { Simulation } from '../../src/game/sim/simulation';
import { Match } from '../src/match';
import {
  advanceDrained,
  createHarness,
  flush,
  makeEntity,
  place,
  testLayout,
  testMatch,
  testSeat,
  eventsOfType,
  waitUntil,
  type Harness,
  type TestClient,
} from './helpers';

const HISTORICAL_MIN_PED_COUNT = 29;
const PED_PLAN_BY_ROUTE = new Map<string, number>();
let PED_PLAN_TOTAL = 0;
for (const plan of PED_ROUTE_PLAN) {
  PED_PLAN_BY_ROUTE.set(plan.routeId, (PED_PLAN_BY_ROUTE.get(plan.routeId) ?? 0) + plan.count);
  PED_PLAN_TOTAL += plan.count;
}

/** 独立核对真实布局中的每条行人路线人数与 PED_ROUTE_PLAN 一致（不写死总人数）。 */
function assertPedPlanCounts(layout: RoundLayout, context: string): void {
  const peds = layout.entities.filter((d) => d.kind === 'ped');
  assert.equal(peds.length, PED_PLAN_TOTAL, `${context}: 行人总数应等于 PED_ROUTE_PLAN 总数 ${PED_PLAN_TOTAL}`);
  const actual = new Map<string, number>();
  for (const ped of peds) {
    assert.ok(ped.routeId, `${context}: 行人 ${ped.id} 缺少 routeId`);
    actual.set(ped.routeId!, (actual.get(ped.routeId!) ?? 0) + 1);
  }
  for (const [routeId, count] of PED_PLAN_BY_ROUTE) {
    assert.equal(actual.get(routeId) ?? 0, count, `${context}: 路线 ${routeId} 行人数量应匹配 PED_ROUTE_PLAN`);
  }
  assert.equal(actual.size, PED_PLAN_BY_ROUTE.size, `${context}: 不应出现计划外的行人路线`);
}

function layoutSignature(layout: RoundLayout): string {
  return JSON.stringify({
    version: layout.version,
    mapVersion: layout.mapVersion,
    themes: layout.blockThemes,
    entities: layout.entities.map((d) => [d.id, d.kind, d.variant, d.x.toFixed(3), d.z.toFixed(3), d.w, d.d, d.h, d.routeId, d.startDist]),
    spawns: layout.initialSpawns,
    pickups: layout.pickups,
    gold: layout.goldSpawns,
  });
}

/** 检查出生点是否与静态实体/拾取/金箱碰撞（与 server/src/layout.ts 独立实现的验证口径）。 */
function spawnCollides(layout: RoundLayout, x: number, z: number): string | null {
  const b = layout.bounds;
  if (x < b.minX || x > b.maxX || z < b.minZ || z > b.maxZ) return 'out-of-bounds';
  for (const p of layout.pickups) if (Math.hypot(p.x - x, p.z - z) < 2.0) return `pickup ${p.id}`;
  for (const g of layout.goldSpawns) if (Math.hypot(g.x - x, g.z - z) < 2.2) return `gold ${g.id}`;
  for (const d of layout.entities) {
    if (d.routeId) continue;
    if (d.kind === 'gold') continue;
    if (d.kind === 'house' || d.kind === 'building' || d.kind === 'tall') {
      if (Math.abs(x - d.x) < (d.w ?? 4) / 2 + 0.5 && Math.abs(z - d.z) < (d.d ?? 4) / 2 + 0.5) return d.id;
    } else if (d.kind === 'landmark') {
      const r = d.variant === 'landmark_ferris' ? 3.5 : d.variant === 'landmark_cupcake' ? 3.2 : 2.95;
      if (Math.hypot(x - d.x, z - d.z) < r + 0.5) return d.id;
    } else if (d.kind === 'tree' || d.kind === 'prop' || d.kind === 'car') {
      if (Math.hypot(x - d.x, z - d.z) < d.solidR + 0.5) return d.id;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 每房种子地图适配
// ---------------------------------------------------------------------------

test('每房布局复用单机 generateMap：同种子完全相同、不同种子几何/主题不同、跨房独立、再开局换图', () => {
  const a = buildRoundLayout(4242);
  const a2 = buildRoundLayout(4242);
  const b = buildRoundLayout(12345);
  assert.equal(JSON.stringify(a), JSON.stringify(a2), '同种子生成完全一致的布局');
  assert.equal(layoutSignature(a), layoutSignature(a2));
  assert.notEqual(layoutSignature(a), layoutSignature(b), '不同种子生成不同几何/主题');
  const geoA = JSON.stringify(a.entities.filter((e) => e.kind !== 'gold').map((e) => [e.kind, e.x, e.z]));
  const geoB = JSON.stringify(b.entities.filter((e) => e.kind !== 'gold').map((e) => [e.kind, e.x, e.z]));
  assert.notEqual(geoA, geoB, '非金箱实体几何随种子变化');

  // 数值 mapVersion、mapSeed、blockThemes 与 version 标签
  for (const l of [a, b]) {
    assert.equal(l.mapVersion, MAPGEN_VERSION);
    assert.equal(l.mapSeed, l.seed);
    assert.equal(l.version, `bh-mapgen-${MAPGEN_VERSION}`);
    assert.equal(Object.keys(l.blockThemes ?? {}).length, 16);
    for (const [id, theme] of Object.entries(l.blockThemes ?? {})) {
      assert.match(id, /^[A-D][1-4]$/);
      assert.ok(['grass', 'park', 'plaza', 'sweet', 'stone'].includes(theme));
    }
  }
  // 跨房隔离：修改一房布局对象不影响另一房与再次构建
  const before = layoutSignature(a2);
  a.entities[0].x += 999;
  a.initialSpawns[0].x += 999;
  a.blockThemes!.A1 = 'sweet';
  a.goldSpawns[0].x += 999;
  a.routes[0].points[0][0] += 999;
  assert.equal(layoutSignature(buildRoundLayout(4242)), before, '修改房 A 不污染房 A2 / src 生成器');
  assert.equal(layoutSignature(b), layoutSignature(buildRoundLayout(12345)));
  // 再开局（换种子）布局几何变化
  assert.notEqual(layoutSignature(buildRoundLayout(4242)), layoutSignature(buildRoundLayout(987654321)));
});

test('联机布局过滤单机金箱与末段货物，保留联机 3 个金箱；实体/道具/路线/重生池完整独立', () => {
  const layout = buildRoundLayout(777);
  const kinds: Record<string, number> = {};
  for (const e of layout.entities) kinds[e.kind] = (kinds[e.kind] ?? 0) + 1;
  assert.equal(kinds.cargo ?? 0, 0, '过滤末段货柜');
  assert.equal(kinds.drop ?? 0, 0, '过滤末段补给');
  const golds = layout.entities.filter((e) => e.kind === 'gold');
  assert.equal(golds.length, 3, '仅保留联机 3 个金箱');
  assert.deepEqual(golds.map((g) => g.id), ['gold_01', 'gold_02', 'gold_03']);
  assert.deepEqual(layout.goldSpawns.map((g) => g.id), ['gold_01', 'gold_02', 'gold_03']);
  for (const g of golds) {
    assert.equal(g.score, 520);
    assert.equal(g.size, 1.75);
    assert.equal(g.solidR, 0);
    const gs = layout.goldSpawns.find((x) => x.id === g.id)!;
    assert.equal(g.x, gs.x);
    assert.equal(g.z, gs.z);
  }
  assert.ok((kinds.ped ?? 0) > 0, '有行人');
  assert.ok(layout.entities.some((e) => e.kind === 'car' && e.routeId), '有行驶车');
  assert.ok(layout.entities.some((e) => e.kind === 'car' && !e.routeId), '有路边静止车');
  assert.ok((kinds.house ?? 0) + (kinds.building ?? 0) + (kinds.tall ?? 0) > 30, '有城市建筑');
  assert.equal(layout.pickups.length, 8);
  assert.ok(layout.routes.length >= 27);
  assert.ok(layout.respawnPoints.length >= 10);
  // 路线与实体 ID 唯一
  assert.equal(new Set(layout.entities.map((e) => e.id)).size, layout.entities.length);
  // 联机金箱与、彼此分散（至少在不同象限/相距较远）
  const gs = layout.goldSpawns;
  const dists = [Math.hypot(gs[0].x - gs[1].x, gs[0].z - gs[1].z), Math.hypot(gs[1].x - gs[2].x, gs[1].z - gs[2].z), Math.hypot(gs[0].x - gs[2].x, gs[0].z - gs[2].z)];
  assert.ok(Math.min(...dists) >= 15, `三金箱相距足够远: ${dists.map((d) => d.toFixed(1)).join('/')}`);
});

const FAIRNESS_SEEDS = [
  11, 23, 37, 53, 71, 89, 107, 131, 151, 173, 197, 223,
  ...Array.from({ length: 100 }, (_, i) => 1000 + i),
];

/**
 * 独立断言用：只读取真实 Match 在 tick=-1（第 0 帧移动前）的权威实体位置与 layout 定义，
 * 按共享吞食阈值 size <= NET_START_RADIUS * EAT_RATIO 统计“可立即吞食”的食物；
 * 不调用 server/src/layout.ts 内的食物统计/选择函数，不重复被测算法。
 */
function authoritativeInitialFoods(layout: RoundLayout, match: Match): Array<{ x: number; z: number; score: number; dynamic: boolean }> {
  const foods: Array<{ x: number; z: number; score: number; dynamic: boolean }> = [];
  const eatableMax = NET_START_RADIUS * EAT_RATIO;
  for (const d of layout.entities) {
    if (d.kind === 'gold' || d.kind === 'cargo' || d.kind === 'drop' || d.kind === 'landmark') continue;
    if (d.size > eatableMax + 1e-9) continue;
    const st = match.entities[d.id];
    assert.ok(st, `entity state ${d.id}`);
    assert.equal(st.active, true, `${d.id} 初始应激活`);
    foods.push({ x: st.x, z: st.z, score: d.score, dynamic: Boolean(d.routeId) });
  }
  return foods;
}

test('8 个开局出生点公平性（12 指定 + 100 额外种子）：真实 Match 初始权威位置独立断言，无碰撞/分散/近 8 格≥3 可吃(最低2)/14 格≥6/不靠动态/前两席公平', () => {
  const R8 = 8;
  const R14 = 14;
  const stats = {
    worstItems8: Number.POSITIVE_INFINITY,
    worstStatic8: Number.POSITIVE_INFINITY,
    worstItems14: Number.POSITIVE_INFINITY,
    worstStatic14: Number.POSITIVE_INFINITY,
    worstBase8: Number.POSITIVE_INFINITY,
    minAllPairDist: Number.POSITIVE_INFINITY,
    minCandidatesBase: Number.POSITIVE_INFINITY,
    seatsUnder3: 0,
    totalSeats: 0,
    maxFirstTwoItemsDiff: 0,
    maxFirstTwoBase8Diff: 0,
    maxFirstTwoBase14Diff: 0,
    minFirstTwoDist: Number.POSITIVE_INFINITY,
    totalLayoutMs: 0,
    maxLayoutMs: 0,
    worstSeed: 0,
    seatItems8Sum: Array.from({ length: 8 }, () => 0),
    seatBase8Sum: Array.from({ length: 8 }, () => 0),
  };
  for (const seed of FAIRNESS_SEEDS) {
    const t0 = performance.now();
    const layout = buildRoundLayout(seed);
    const layoutMs = performance.now() - t0;
    stats.totalLayoutMs += layoutMs;
    stats.maxLayoutMs = Math.max(stats.maxLayoutMs, layoutMs);

    // 真实 Match 初始权威状态（tick=-1，尚未执行第 0 帧）：行人/行驶车位于 routeId+startDist 起点
    const match = new Match({
      roomId: 'TESTRM',
      matchId: 'm_SPAWN',
      seed,
      layout,
      seats: farSeats(['A', 'B'], layout),
    });
    assert.equal(match.tick, -1);
    // 行人初始位置必须来自真实路线起点，而不是地图定义里的 (0,0) 占位
    const peds = layout.entities.filter((d) => d.kind === 'ped' && d.routeId);
    assertPedPlanCounts(layout, `seed ${seed}`);
    assert.ok(peds.length >= HISTORICAL_MIN_PED_COUNT, `seed ${seed}: 历史行人规模下限至少 ${HISTORICAL_MIN_PED_COUNT}，实际 ${peds.length}`);
    for (const ped of peds) {
      const st = match.entities[ped.id];
      assert.equal(st.active, true);
      assert.equal(typeof st.pedMode, 'string');
      assert.ok(Number.isFinite(st.x) && Number.isFinite(st.z));
      // 这些街道环路不经过原点；权威起点不应停留在 (0,0) 占位
      assert.ok(Math.hypot(st.x, st.z) > 0.01, `seed ${seed} 行人 ${ped.id} 初始位置不应为占位 (0,0)`);
    }
    const foods = authoritativeInitialFoods(layout, match);
    // 阈值必须按共享吞食阈值 0.92×1.0，而不是 1.08；沙堡(0.95)/树(≥1.05)/建筑等不计入
    assert.equal(foods.some((f) => f.score === 0), false);
    const staticFoods = foods.filter((f) => !f.dynamic);
    assert.ok(staticFoods.length > 0, '必须有静态可吞食物');
    assert.ok(
      foods.length < staticFoods.length + PED_PLAN_TOTAL + 10,
      `食物统计不应把 ${PED_PLAN_TOTAL} 个占位行人全部堆到原点虚增`,
    );

    const spawns = layout.initialSpawns;
    assert.equal(spawns.length, 8, `seed ${seed} 应有 8 个出生点`);
    assert.equal(new Set(spawns.map((p) => `${p.x.toFixed(2)},${p.z.toFixed(2)}`)).size, 8);
    const metrics: Array<{ items8: number; static8: number; items14: number; static14: number; base8: number; base14: number }> = [];
    for (const sp of spawns) {
      // 既有断言保留：无碰撞、边界内
      const hit = spawnCollides(layout, sp.x, sp.z);
      assert.equal(hit, null, `seed ${seed} 出生点 ${sp.id} (${sp.x},${sp.z}) 与 ${hit} 碰撞`);
      let items8 = 0;
      let static8 = 0;
      let items14 = 0;
      let static14 = 0;
      let base8 = 0;
      let base14 = 0;
      for (const f of foods) {
        const d = Math.hypot(f.x - sp.x, f.z - sp.z);
        if (d <= R8 + 1e-9) {
          items8 += 1;
          if (!f.dynamic) static8 += 1;
          base8 += f.score;
        }
        if (d <= R14 + 1e-9) {
          items14 += 1;
          if (!f.dynamic) static14 += 1;
          base14 += f.score;
        }
      }
      // 硬性门槛：8 格内至少 2 个立即可吃；14 格内至少 6 个；不能全靠动态（静态 8 格≥2、14 格≥4）
      assert.ok(items8 >= 2, `seed ${seed} ${sp.id} 8 格内可吞仅 ${items8}（最低 2）`);
      assert.ok(items14 >= 6, `seed ${seed} ${sp.id} 14 格内可吞仅 ${items14}（最低 6）`);
      assert.ok(static8 >= 2, `seed ${seed} ${sp.id} 8 格内静态可吞仅 ${static8}（不能全靠动态）`);
      assert.ok(static14 >= 4, `seed ${seed} ${sp.id} 14 格内静态可吞仅 ${static14}（不能全靠动态）`);
      metrics.push({ items8, static8, items14, static14, base8, base14 });
      stats.totalSeats += 1;
      if (items8 < 3) stats.seatsUnder3 += 1;
      if (items8 < stats.worstItems8) { stats.worstItems8 = items8; stats.worstSeed = seed; }
      stats.worstStatic8 = Math.min(stats.worstStatic8, static8);
      stats.worstItems14 = Math.min(stats.worstItems14, items14);
      stats.worstStatic14 = Math.min(stats.worstStatic14, static14);
      stats.worstBase8 = Math.min(stats.worstBase8, base8);
    }
    for (let i = 0; i < 8; i++) {
      stats.seatItems8Sum[i] += metrics[i].items8;
      stats.seatBase8Sum[i] += metrics[i].base8;
    }
    // 既有断言保留：所有出生点两两间距 >= 7.9
    for (let i = 0; i < 8; i++) {
      for (let j = i + 1; j < 8; j++) {
        const d = Math.hypot(spawns[i].x - spawns[j].x, spawns[i].z - spawns[j].z);
        assert.ok(d >= 7.9, `seed ${seed} 出生点 ${i}/${j} 过近: ${d.toFixed(2)}`);
        stats.minAllPairDist = Math.min(stats.minAllPairDist, d);
      }
    }
    // 前两席（双人房）资源接近且分散
    const p01 = Math.hypot(spawns[0].x - spawns[1].x, spawns[0].z - spawns[1].z);
    stats.minFirstTwoDist = Math.min(stats.minFirstTwoDist, p01);
    stats.maxFirstTwoItemsDiff = Math.max(stats.maxFirstTwoItemsDiff, Math.abs(metrics[0].items8 - metrics[1].items8));
    stats.maxFirstTwoBase8Diff = Math.max(stats.maxFirstTwoBase8Diff, Math.abs(metrics[0].base8 - metrics[1].base8));
    stats.maxFirstTwoBase14Diff = Math.max(stats.maxFirstTwoBase14Diff, Math.abs(metrics[0].base14 - metrics[1].base14));

    // 候选池至少 8 个（满足硬性公平条件、无碰撞）——由可复用纯函数统计，与最终选中结果无关
    const candidates = collectSpawnCandidates(layout, layout.respawnPoints);
    assert.ok(candidates.length >= 8, `seed ${seed} 合格候选仅 ${candidates.length}（至少 8）`);
    stats.minCandidatesBase = Math.min(stats.minCandidatesBase, candidates.length);
    for (const c of candidates) {
      assert.ok(c.items8 >= 2 && c.items14 >= 6 && c.static8 >= 2 && c.static14 >= 4);
    }
    // 候选补充网格后同样 ≥8，且候选点本身无碰撞
    const gridCandidates = collectSpawnCandidates(layout, layout.respawnPoints, true);
    assert.ok(gridCandidates.length >= 8);
  }
  // 本批 112 个种子实测全席位 8 格内 ≥3 个可吃（高于硬性最低 2），14 格 ≥6，静态食物充足
  assert.equal(stats.totalSeats, 896);
  assert.equal(stats.seatsUnder3, 0, `本批 112 种子实测所有席位 8 格内可吞数均≥3（worst=${stats.worstItems8}）`);
  assert.ok(stats.worstItems8 >= 3);
  assert.ok(stats.worstStatic8 >= 2);
  assert.ok(stats.worstItems14 >= 6);
  assert.ok(stats.worstStatic14 >= 4);
  assert.ok(stats.worstBase8 >= 30, `8 格内近距可达基础分最低应有合理下限，实际 ${stats.worstBase8}`);
  assert.ok(stats.minAllPairDist >= 7.9);
  assert.ok(stats.minCandidatesBase >= 8, `候选池最少 ${stats.minCandidatesBase}`);
  // 双人前两席：可吞数量差 ≤1、8 格基础分差 ≤30（实测更小）、彼此距离至少 24（实测 ≥28）
  assert.ok(stats.maxFirstTwoItemsDiff <= 1, `前两席 8 格可吞数量差 ${stats.maxFirstTwoItemsDiff}`);
  assert.ok(stats.maxFirstTwoBase8Diff <= 30, `前两席 8 格基础分差 ${stats.maxFirstTwoBase8Diff}`);
  assert.ok(stats.minFirstTwoDist >= 24, `前两席距离 ${stats.minFirstTwoDist.toFixed(2)}`);
  // 固定席位偏置回归：首对保持公平配对；后 6 席只按种子均匀洗牌、与资源无关。
  // 跨 112 种子统计每个席位的近距可吞资源均值应接近（旧实现按资源降序排列，后 6 席均值从高到低差数格）。
  const seatCount = FAIRNESS_SEEDS.length;
  const seatItemsMeans = stats.seatItems8Sum.map((v) => v / seatCount);
  const seatBaseMeans = stats.seatBase8Sum.map((v) => v / seatCount);
  const restItemsMeans = seatItemsMeans.slice(2);
  const restBaseMeans = seatBaseMeans.slice(2);
  const restItemsSpread = Math.max(...restItemsMeans) - Math.min(...restItemsMeans);
  const restBaseSpread = Math.max(...restBaseMeans) - Math.min(...restBaseMeans);
  assert.ok(
    restItemsSpread < 1.0,
    `后 6 席跨种子 8 格可吞均值差应<1.0，实际 ${restItemsSpread.toFixed(2)} (${restItemsMeans.map((v) => v.toFixed(2)).join('/')})`,
  );
  assert.ok(
    restBaseSpread < 25,
    `后 6 席跨种子 8 格基础分均值差应<25，实际 ${restBaseSpread.toFixed(1)} (${restBaseMeans.map((v) => v.toFixed(1)).join('/')})`,
  );
  // 同种子重复生成顺序（含首对内部顺序与后 6 席）完全一致
  for (const seed of [11, 53, 197, 1017]) {
    const l1 = buildRoundLayout(seed);
    const l2 = buildRoundLayout(seed);
    assert.deepEqual(l1.initialSpawns, l2.initialSpawns, `seed ${seed} 出生点顺序应同种子可复现`);
  }
  // 生成耗时只做宽松上限保护（真实数字写入 docs/network.md）
  assert.ok(stats.totalLayoutMs < 60_000, `112 个种子布局生成总耗时 ${stats.totalLayoutMs.toFixed(0)}ms`);
});

// ---------------------------------------------------------------------------
// 行人 / 车辆权威模拟
// ---------------------------------------------------------------------------

function pedTraitsOf(def: EntityDef): { walk: number; flee: number; reaction: number; vision: number } {
  const n = parseInt(def.id.replace(/\D+/g, ''), 10) || 1;
  return {
    walk: def.speed ?? 1.3,
    flee: 2.9 + ((n * 3) % 5) * 0.12,
    reaction: 0.17 + ((n * 7) % 5) * 0.055,
    vision: 0.94 + ((n * 11) % 5) * 0.03,
  };
}

function pedObstaclesOf(layout: RoundLayout): Array<{ id: string; shape: 'aabb' | 'circle'; hx: number; hz: number; r: number }> {
  const out: Array<{ id: string; shape: 'aabb' | 'circle'; hx: number; hz: number; r: number }> = [];
  for (const d of layout.entities) {
    if (d.routeId) continue;
    if (d.kind === 'house' || d.kind === 'building' || d.kind === 'tall') out.push({ id: d.id, shape: 'aabb', hx: (d.w ?? 4) / 2, hz: (d.d ?? 4) / 2, r: 0 });
    else if (d.kind === 'landmark') out.push({ id: d.id, shape: 'circle', hx: 0, hz: 0, r: d.variant === 'landmark_ferris' ? 3.5 : d.variant === 'landmark_cupcake' ? 3.2 : 2.95 });
    else if (d.kind === 'tree') out.push({ id: d.id, shape: 'circle', hx: 0, hz: 0, r: 0.24 });
    else if (d.kind === 'car') out.push({ id: d.id, shape: 'circle', hx: 0, hz: 0, r: d.solidR });
  }
  return out;
}

/** 返回行人嵌入的障碍（留 0.02 容差），用于验证无穿楼/穿车。 */
function pedPenetration(match: Match, obstacles: ReturnType<typeof pedObstaclesOf>, id: string): string | null {
  const st = match.entities[id];
  for (const ob of obstacles) {
    const os = match.entities[ob.id];
    if (!os || !os.active) continue;
    const dx = st.x - os.x;
    const dz = st.z - os.z;
    if (ob.shape === 'aabb') {
      const ex = ob.hx + 0.23 - 0.02;
      const ez = ob.hz + 0.23 - 0.02;
      if (Math.abs(dx) < ex && Math.abs(dz) < ez) return ob.id;
    } else {
      const rr = ob.r + 0.23 - 0.02;
      if (dx * dx + dz * dz < rr * rr) return ob.id;
    }
  }
  return null;
}

function farSeats(ids: string[], layout: RoundLayout): ReturnType<typeof testSeat>[] {
  return ids.map((id, i) => testSeat(id, { colorId: ['pink', 'mint'][i % 2], colorA: i === 0 ? '#ff3d9a' : '#2fe0b0', colorB: '#fff', colorC: '#fff' }));
}

test('真实生成地图：行人正常沿路线行走、不瞬移、不穿楼/车；行驶车沿车道移动、路边车静止', () => {
  const layout = buildRoundLayout(4242);
  const seats = farSeats(['A', 'B'], layout);
  const m = new Match({ roomId: 'TESTRM', matchId: 'm_PED_1', seed: 4242, layout, seats });
  // 把两个洞放到远离行人路线/车道的角落，避免触发受惊
  place(m, 0, 75, 46, { r: 0.92 });
  place(m, 1, 75, -46, { r: 0.92 });
  const pedDefs = layout.entities.filter((d) => d.kind === 'ped');
  const carRouteDefs = layout.entities.filter((d) => d.kind === 'car' && d.routeId);
  const parkedDefs = layout.entities.filter((d) => d.kind === 'car' && !d.routeId);
  assertPedPlanCounts(layout, '真实生成地图');
  assert.ok(pedDefs.length >= HISTORICAL_MIN_PED_COUNT, `历史行人规模下限至少 ${HISTORICAL_MIN_PED_COUNT}，实际 ${pedDefs.length}`);
  assert.equal(carRouteDefs.length, 10);
  assert.equal(parkedDefs.length, 16, '15 辆路边停车 + 1 辆餐车');
  const obstacles = pedObstaclesOf(layout);
  const parkStart = new Map(parkedDefs.map((d) => [d.id, { x: m.entities[d.id].x, z: m.entities[d.id].z, rotY: m.entities[d.id].rotY, active: m.entities[d.id].active }]));

  const prevPos = new Map<string, { x: number; z: number }>();
  for (const d of pedDefs) prevPos.set(d.id, { x: m.entities[d.id].x, z: m.entities[d.id].z });
  const totalMoved = new Map<string, number>(pedDefs.map((d) => [d.id, 0]));
  const maxStep = new Map<string, number>(pedDefs.map((d) => [d.id, 0]));
  const maxFleeSpeed = Math.max(...pedDefs.map((d) => pedTraitsOf(d).flee));
  for (let f = 0; f < 240; f++) {
    m.stepFrame(f);
    for (const d of pedDefs) {
      const st = m.entities[d.id];
      assert.equal(st.active, true);
      assert.equal(st.pedMode, 'walk', `${d.id} 无威胁时应正常行走`);
      assert.ok(Number.isFinite(st.x) && Number.isFinite(st.z) && Number.isFinite(st.rotY));
      const prev = prevPos.get(d.id)!;
      const step = Math.hypot(st.x - prev.x, st.z - prev.z);
      totalMoved.set(d.id, totalMoved.get(d.id)! + step);
      maxStep.set(d.id, Math.max(maxStep.get(d.id)!, step));
      prevPos.set(d.id, { x: st.x, z: st.z });
      const hit = pedPenetration(m, obstacles, d.id);
      assert.equal(hit, null, `帧 ${f} 行人 ${d.id} 穿入障碍 ${hit}`);
    }
  }
  const maxWalkSpeed = Math.max(...pedDefs.map((d) => pedTraitsOf(d).walk));
  for (const d of pedDefs) {
    assert.ok(maxStep.get(d.id)! <= maxWalkSpeed * 0.05 + 1e-6, `${d.id} 单帧位移不应超过正常步速（无瞬移）`);
    assert.ok(totalMoved.get(d.id)! > 3, `${d.id} 在 12 秒内应实际行走（>3 单位）`);
  }
  void maxFleeSpeed;

  // 路边静止车：位置/朝向/激活状态全程不变
  for (const d of parkedDefs) {
    const st = m.entities[d.id];
    const start = parkStart.get(d.id)!;
    assert.equal(st.active, true);
    assert.equal(st.x, start.x);
    assert.equal(st.z, start.z);
    assert.equal(st.rotY, start.rotY);
    assert.equal(st.pedMode, undefined);
  }
  // 行驶车：每帧沿车道以速度*dt 前进（到达终点回绕除外），id/active 保持
  const carPrev = new Map(carRouteDefs.map((d) => [d.id, { x: m.entities[d.id].x, z: m.entities[d.id].z, dist: m.entities[d.id].dist ?? 0 }]));
  const carMaxStep = new Map<string, number>(carRouteDefs.map((d) => [d.id, 0]));
  for (let f = 240; f < 360; f++) {
    m.stepFrame(f);
    for (const d of carRouteDefs) {
      const st = m.entities[d.id];
      assert.equal(st.active, true);
      const prev = carPrev.get(d.id)!;
      const step = Math.hypot(st.x - prev.x, st.z - prev.z);
      const expected = (d.speed ?? 0) * 0.05;
      const carRoute = layout.routes.find((r) => r.id === d.routeId)!;
      let routeLen = 0;
      for (let i = 0; i < carRoute.points.length - 1; i++) {
        routeLen += Math.hypot(carRoute.points[i + 1][0] - carRoute.points[i][0], carRoute.points[i + 1][1] - carRoute.points[i][1]);
      }
      if (carRoute.closed) {
        const first = carRoute.points[0];
        const last = carRoute.points[carRoute.points.length - 1];
        routeLen += Math.hypot(first[0] - last[0], first[1] - last[1]);
      }
      const wrapped = step > expected + 0.05;
      if (wrapped) {
        // 仅在路线端点回绕（与单机 wrap-around 一致）：新位置应靠近路线起点，不是无故穿越楼群
        const pts = layout.routes.find((r) => r.id === d.routeId)!.points;
        const startDist = Math.hypot(st.x - pts[0][0], st.z - pts[0][1]);
        assert.ok(startDist <= expected + 0.2, `${d.id} 回绕应回到路线起点，距离 ${startDist}`);
        assert.ok((st.dist ?? 0) < expected + 0.2 || (st.dist ?? 0) >= routeLen - 0.01);
      } else {
        assert.ok(Math.abs(step - expected) < 0.02, `${d.id} 帧 ${f} 位移 ${step} 应≈${expected}`);
      }
      assert.ok(Number.isFinite(st.rotY));
      assert.equal(st.pedMode, undefined);
      carMaxStep.set(d.id, Math.max(carMaxStep.get(d.id)!, step));
      carPrev.set(d.id, { x: st.x, z: st.z, dist: st.dist ?? 0 });
    }
  }
});

test('行人遇洞逃离并恢复：walk→react（停顿转向）→flee（远离并绕障）→calm→walk 回到路线，全程无瞬移/无穿障碍', () => {
  const layout = buildRoundLayout(4242);
  const m = new Match({ roomId: 'TESTRM', matchId: 'm_PED_2', seed: 4242, layout, seats: farSeats(['A', 'B'], layout) });
  const pedDefs = layout.entities.filter((d) => d.kind === 'ped');
  const obstacles = pedObstaclesOf(layout);
  // 选一个开局不在障碍/其他洞旁的行人
  const targetDef = pedDefs.find((d) => {
    const st = m.entities[d.id];
    return pedPenetration(m, obstacles, d.id) === null && Math.hypot(st.x, st.z) > 12;
  })!;
  assert.ok(targetDef);
  const traits = pedTraitsOf(targetDef);
  const st = m.entities[targetDef.id];
  const startPos = { x: st.x, z: st.z };
  const trigger = (2.75 + Math.min(1.5, 4.2) * 1.1) * traits.vision;
  // 把 A 放在行人触发半径内（距行人 2.2），B 放到角落
  place(m, 0, startPos.x + 2.2, startPos.z, { r: 1.5 });
  place(m, 1, 75, -46, { r: 0.92 });

  const seenModes = new Set<string>([st.pedMode ?? 'walk']);
  let prevMode: string | undefined = st.pedMode ?? 'walk';
  const maxStepAllowed = (traits.flee * 0.05) + 1e-6;
  const prev = { x: st.x, z: st.z };
  let reactFrame = -1;
  let fleeFrame = -1;
  let calmFrame = -1;
  let walkBackFrame = -1;
  let startDist = Math.hypot(st.x - (startPos.x + 2.2), st.z - startPos.z);
  let movedFarther = false;
  let holeMovedAway = false;
  let maxStepObserved = 0;
  let minDistAfterFlee = Infinity;
  let guard = 0;
  for (let f = 0; f < 700 && guard++ < 700; f++) {
    // 行人已进入 calm 后把洞移远，观察其回到路线并恢复 walk
    if (!holeMovedAway && st.pedMode === 'calm') {
      place(m, 0, 75, 46, { r: 0.92 });
      holeMovedAway = true;
    }
    m.stepFrame(f);
    const mode = st.pedMode ?? 'walk';
    if (mode !== prevMode) {
      seenModes.add(mode);
      if (mode === 'react') reactFrame = m.tick;
      if (mode === 'flee') fleeFrame = m.tick;
      if (mode === 'calm') calmFrame = m.tick;
      if (mode === 'walk' && seenModes.has('calm')) walkBackFrame = m.tick;
      prevMode = mode;
    }
    const step = Math.hypot(st.x - prev.x, st.z - prev.z);
    maxStepObserved = Math.max(maxStepObserved, step);
    assert.ok(step <= maxStepAllowed, `帧 ${f} 行人单帧位移 ${step} 超过逃离速度上限（无瞬移）`);
    assert.ok(Number.isFinite(st.x) && Number.isFinite(st.z));
    const hit = pedPenetration(m, obstacles, targetDef.id);
    assert.equal(hit, null, `帧 ${f} 行人穿入障碍 ${hit}`);
    prev.x = st.x;
    prev.z = st.z;
    if (mode === 'react') {
      assert.equal(st.vx, 0, '受惊停顿期间速度归零');
      assert.equal(st.vz, 0);
    }
    if (mode === 'flee' && !holeMovedAway) {
      const d = Math.hypot(st.x - (startPos.x + 2.2), st.z - startPos.z);
      minDistAfterFlee = Math.min(minDistAfterFlee, d);
      if (d > startDist + 0.5) movedFarther = true;
    }
    if (walkBackFrame >= 0 && m.tick > walkBackFrame + 20) break;
  }
  assert.deepEqual([...seenModes].sort(), ['calm', 'flee', 'react', 'walk'], '经历 walk→react→flee→calm→walk');
  assert.ok(reactFrame >= 0 && fleeFrame > reactFrame, '先受惊停顿再逃离');
  assert.ok(calmFrame > fleeFrame, '威胁解除后进入 calm');
  assert.ok(walkBackFrame > calmFrame, '回到路线后恢复 walk');
  assert.ok(movedFarther, '逃离阶段远离洞口');
  assert.ok(maxStepObserved > 0.01 && maxStepObserved <= maxStepAllowed);
  // 回到路线附近（walk 状态下已切回路线跟随）
  assert.equal(st.pedMode, 'walk');
  assert.equal(holeMovedAway, true);
  // 受惊停顿至少若干帧（按 20Hz 取整，reaction>=0.17s → 约 4 帧）
  assert.ok(fleeFrame - reactFrame >= 3, `受惊停顿帧数 ${fleeFrame - reactFrame}`);
  void minDistAfterFlee;
});

test('路边静止车与行驶车：未达门槛可自由穿过不误吞不得分，长大后仍可吞下；静止车不再生，行驶车 12–18 秒后再生并可再争抢', () => {
  const layout = testLayout({
    entities: [
      makeEntity({ id: 'house_obstacle', kind: 'house', x: 20, z: 0, size: 3.0, score: 260, solidR: 1.5, w: 4, d: 4 }),
      makeEntity({ id: 'parked_01', kind: 'car', variant: 'parked_sedan', x: 0, z: 0, size: 1.2, score: 60, solidR: 0.82 }),
      makeEntity({
        id: 'car_001', kind: 'car', variant: 'compact', x: 0, z: 0, rotY: 0, size: 1.2, score: 60, solidR: 0.82,
        routeId: 'car_lane', startDist: 0, speed: 5.2,
      }),
      makeEntity({
        id: 'ped_001', kind: 'ped', x: 0, z: 0, rotY: 0, size: 0.34, score: 10, solidR: 0,
        routeId: 'ped_loop', startDist: 0, speed: 1.2,
      }),
    ],
    routes: [
      { id: 'car_lane', points: [[0, 10], [12, 10]], closed: false, wrap: true },
      { id: 'ped_loop', points: [[0, 20], [6, 20], [6, 26], [0, 26]], closed: true, wrap: false },
    ],
    goldSpawns: [],
  });
  layout.goldSpawns = [];
  const m = new Match({ roomId: 'TESTRM', matchId: 'm_CAR_1', seed: 1, layout, seats: farSeats(['A', 'B'], layout) });
  let frame = 0;
  const step = (inputs?: Record<string, { moveX: number; moveZ: number }>) => {
    const out = m.stepFrame(frame, inputs);
    frame += 1;
    return out;
  };
  // 洞放远处，先观察车辆与行人
  place(m, 0, 60, 40, { r: 1.0 });
  place(m, 1, 60, -40, { r: 1.0 });
  const parked0 = { x: m.entities.parked_01.x, z: m.entities.parked_01.z, rotY: m.entities.parked_01.rotY };
  for (let f = 0; f < 20; f++) step();
  // 静止车不动
  assert.equal(m.entities.parked_01.x, parked0.x);
  assert.equal(m.entities.parked_01.z, parked0.z);
  assert.equal(m.entities.parked_01.rotY, parked0.rotY);
  // 行驶车 20 帧 × 5.2 × 0.05 = 5.2 单位
  const car = m.entities.car_001;
  assert.equal(car.active, true);
  approxNum(car.x, 5.2, 1e-6);
  assert.equal(car.z, 10);
  // 行人沿矩形路线行走（起点 (0,20) 向上/右？路线首段 (0,20)->(6,20) 方向 +x）
  const ped = m.entities.ped_001;
  assert.equal(ped.pedMode, 'walk');
  assert.ok(ped.x > 0.9 && Math.abs(ped.z - 20) < 0.2, `ped 应沿路线移动，实际 (${ped.x},${ped.z})`);
  void ped;

  // 小洞（r=0.92 < 车 size=1.2）真实穿过静止车：不被推出/阻挡、不误吞、不删除、不得分
  const seatA = m.seats[0];
  const seatB = m.seats[1];
  place(m, 0, 2.6, 0, { r: 0.92, score: 0, combo: 0, comboUntil: 0 });
  place(m, 1, 60, -40, { r: 1.0 });
  let passMinDist = Infinity;
  let passMinX = Infinity;
  let passPushedBack = false;
  let passEat = 0;
  let passTooBig = 0;
  let passParkedMoved = false;
  let passFrames = 0;
  let prevX = seatA.x;
  while (seatA.x > -2.4 && passFrames < 30) {
    const out = step({ A: { moveX: -1, moveZ: 0 } });
    passFrames += 1;
    passMinDist = Math.min(passMinDist, Math.hypot(seatA.x - parked0.x, seatA.z - parked0.z));
    passMinX = Math.min(passMinX, seatA.x);
    if (seatA.x > prevX + 1e-9) passPushedBack = true;
    prevX = seatA.x;
    if (eventsOfType(out.events, 'eat').some((e) => e.entityId === 'parked_01')) passEat += 1;
    if ((out.events as Array<{ type: string }>).some((e) => e.type === 'tooBig')) passTooBig += 1;
    if (m.entities.parked_01.x !== parked0.x || m.entities.parked_01.z !== parked0.z) passParkedMoved = true;
  }
  assert.ok(passMinX < -2.0 && passFrames < 30, `小洞应真正穿过静止车到达另一侧，实际 minX=${passMinX}（${passFrames} 帧）`);
  assert.ok(passMinDist < 0.3, `小洞轨迹应穿过车身中心，最小间距 ${passMinDist}`);
  assert.equal(passPushedBack, false, '穿过静止车时不应被反推或弹开');
  assert.equal(passEat, 0, '未达吞食门槛的静止车不得被删除或计分');
  assert.equal(passTooBig, 0, '穿过未达门槛的车辆不应刷阻挡/太大事件');
  assert.equal(seatA.score, 0, '穿过未达门槛的静止车不得分');
  assert.equal(seatA.r, 0.92, '未吞食时体型不变');
  assert.equal(m.entities.parked_01.active, true, '静止车保持激活');
  assert.equal(passParkedMoved, false, '静止车保持静止');

  // 足够大的洞 (r = 1.25 >= size 1.2) 吞掉静止车：记分、消失、不再生（respawnAt=0）
  place(m, 0, 0, 0, { r: 1.25, score: 0, combo: 0, comboUntil: 0 });
  place(m, 1, 60, -40, { r: 1.0 });
  const scoreBefore = seatA.score;
  const rBefore = seatA.r;
  const eatOut = step({ A: { moveX: 0, moveZ: 0 } });
  const parkedEat = eventsOfType(eatOut.events, 'eat').find((e) => e.entityId === 'parked_01');
  assert.ok(parkedEat, '大洞吞掉静止车');
  assert.equal(parkedEat!.holeId, 'A');
  assert.equal(parkedEat!.points, 60, '静止车按基础 60 分结算');
  assert.equal(m.entities.parked_01.active, false);
  assert.equal(m.entities.parked_01.respawnAt, 0);
  assert.equal(seatA.score, scoreBefore + 60, '获得静止车分数');
  assert.ok(seatA.r > rBefore, '吞掉静止车后体型增长');
  // 推进若干帧后静止车仍不出现
  place(m, 0, 60, 40, { r: 2.0 });
  for (let f = 0; f < 35; f++) step();
  assert.equal(m.entities.parked_01.active, false);

  // 吞掉行驶车：在车当前位置放足够大的洞
  const carNow = { x: m.entities.car_001.x, z: m.entities.car_001.z };
  place(m, 0, carNow.x, carNow.z, { r: 1.25, score: 0, combo: 0, comboUntil: 0 });
  const carEatOut = step({ A: { moveX: 0, moveZ: 0 } });
  const carEat = eventsOfType(carEatOut.events, 'eat').find((e) => e.entityId === 'car_001');
  assert.ok(carEat, '大洞吞掉行驶车');
  const carEatFrame = frame - 1;
  assert.equal(m.entities.car_001.active, false);
  const respawnAt = m.entities.car_001.respawnAt;
  assert.ok(respawnAt >= carEatFrame + 240 && respawnAt <= carEatFrame + 360, `行驶车再生延迟应在 12–18 秒: ${respawnAt - carEatFrame} 帧`);
  place(m, 0, 60, 40, { r: 2.0 });
  for (; frame < respawnAt; frame += 1) m.stepFrame(frame);
  assert.equal(m.entities.car_001.active, false, '未到再生帧不出现');
  m.stepFrame(respawnAt);
  frame = respawnAt + 1;
  assert.equal(m.entities.car_001.active, true, '到帧后同一 ID 再生');
  assert.equal(m.entities.car_001.respawnAt, 0);
  assert.ok(Math.abs(m.entities.car_001.x - 0) < 0.5 && Math.abs(m.entities.car_001.z - 10) < 0.01, '从路线起点再生');
  // 再生后可再次被争抢
  place(m, 0, m.entities.car_001.x, m.entities.car_001.z, { r: 1.25, score: 0, combo: 0, comboUntil: 0 });
  const againOut = step({ A: { moveX: 0, moveZ: 0 } });
  assert.ok(eventsOfType(againOut.events, 'eat').some((e) => e.entityId === 'car_001' && e.holeId === 'A'));
  void seatB;
});

test('小洞自由穿过吞不下的建筑/摩天轮/树/停放车，不删除不得分不刷太大事件；长大后同物体可吞下计分', () => {
  const obstacles = [
    makeEntity({ id: 'house_x', kind: 'house', variant: 'house', x: 0, z: 0, size: 3.0, score: 260, solidR: 1.5, w: 4, d: 4 }),
    makeEntity({ id: 'tall_x', kind: 'tall', variant: 'tall', x: 0, z: 0, size: 2.35, score: 320, solidR: 1.5, w: 4, d: 4 }),
    makeEntity({ id: 'ferris_x', kind: 'landmark', variant: 'landmark_ferris', x: 0, z: 0, size: 4.1, score: 1500, solidR: 2.2 }),
    makeEntity({ id: 'tree_x', kind: 'tree', variant: 'tree_round', x: 0, z: 0, size: 1.15, score: 36, solidR: 0.34 }),
    makeEntity({ id: 'parked_x', kind: 'car', variant: 'parked_sedan', x: 0, z: 0, size: 1.2, score: 60, solidR: 0.82 }),
  ];
  for (const def of obstacles) {
    const layout = testLayout({ entities: [{ ...def }] });
    const m = new Match({ roomId: 'TESTRM', matchId: `m_FREE_${def.id}`, seed: 1, layout, seats: farSeats(['A', 'B'], layout) });
    place(m, 0, -3.2, 0, { r: 0.92, score: 0, combo: 0, comboUntil: 0 });
    place(m, 1, 60, 0, { r: 0.92, score: 0 });
    const seatA = m.seats[0];
    const st = m.entities[def.id];
    const start = { x: st.x, z: st.z, rotY: st.rotY };
    let minDist = Infinity;
    let passEat = 0;
    let passTooBig = 0;
    let pushedBack = false;
    let prevX = seatA.x;
    for (let f = 0; f < 30 && seatA.x < 2.4; f++) {
      const out = m.stepFrame(f, { A: { moveX: 1, moveZ: 0 } });
      minDist = Math.min(minDist, Math.hypot(seatA.x - start.x, seatA.z - start.z));
      if (seatA.x < prevX - 1e-9) pushedBack = true;
      prevX = seatA.x;
      if (eventsOfType(out.events, 'eat').some((e) => e.entityId === def.id)) passEat += 1;
      if ((out.events as Array<{ type: string }>).some((e) => e.type === 'tooBig')) passTooBig += 1;
      assert.equal(st.active, true, `${def.id} 在未达门槛穿行期间保持激活`);
    }
    assert.ok(seatA.x >= 2.4, `${def.id}: 小洞应穿过障碍到达另一侧，实际 x=${seatA.x}`);
    assert.ok(minDist < 0.3, `${def.id}: 轨迹应穿过物体中心，最小间距 ${minDist}`);
    assert.equal(pushedBack, false, `${def.id}: 不应被障碍反推`);
    assert.equal(passEat, 0, `${def.id}: 未达门槛不得被删除或计分`);
    assert.equal(passTooBig, 0, `${def.id}: 不得发出阻挡/太大事件`);
    assert.equal(seatA.score, 0, `${def.id}: 未达门槛不得分`);
    assert.ok(Math.abs(seatA.r - 0.92) < 1e-9, `${def.id}: 未吞食时体型不变`);
    assert.equal(st.active, true);
    assert.equal(st.x, start.x);
    assert.equal(st.z, start.z);
    assert.equal(st.rotY, start.rotY);

    // 长大后同物体可吞下并正常计分/成长，静态物体永久消失（respawnAt=0）
    const nextFrame = m.tick + 1;
    place(m, 0, start.x, start.z, { r: def.size, score: 0, combo: 0, comboUntil: 0 });
    const grow = m.seats[0];
    const rBefore = grow.r;
    const out = m.stepFrame(nextFrame, { A: { moveX: 0, moveZ: 0 } });
    const eat = eventsOfType(out.events, 'eat').find((e) => e.entityId === def.id);
    assert.ok(eat, `${def.id}: 达到门槛后应可吞下`);
    assert.equal(eat!.holeId, 'A');
    assert.equal(eat!.basePoints, def.score);
    assert.equal(eat!.points, def.score);
    assert.equal(st.active, false);
    assert.equal(st.respawnAt, 0);
    assert.equal(grow.score, def.score);
    assert.ok(grow.r > rBefore, `${def.id}: 吞下后体型增长`);
  }
});

test('行驶车经过未达门槛的小洞：不误吞、不推挤、不删除；长大后可吞下', () => {
  const layout = testLayout({
    entities: [
      makeEntity({
        id: 'car_001', kind: 'car', variant: 'compact', x: 0, z: 0, rotY: 0, size: 1.2, score: 60, solidR: 0.82,
        routeId: 'car_lane', startDist: 0, speed: 5.2,
      }),
    ],
    routes: [{ id: 'car_lane', points: [[0, 10], [12, 10]], closed: false, wrap: true }],
    goldSpawns: [],
  });
  const m = new Match({ roomId: 'TESTRM', matchId: 'm_CAR_PASS', seed: 1, layout, seats: farSeats(['A', 'B'], layout) });
  place(m, 0, 3, 10, { r: 0.92, score: 0, combo: 0, comboUntil: 0 });
  place(m, 1, 60, 0, { r: 0.92, score: 0 });
  const car = m.entities.car_001;
  const hx = m.seats[0].x;
  const hz = m.seats[0].z;
  let minDist = Infinity;
  let ate = 0;
  let tooBig = 0;
  for (let f = 0; f < 20; f++) {
    const out = m.stepFrame(f, { A: { moveX: 0, moveZ: 0 } });
    minDist = Math.min(minDist, Math.hypot(m.seats[0].x - car.x, m.seats[0].z - car.z));
    if (eventsOfType(out.events, 'eat').some((e) => e.entityId === 'car_001')) ate += 1;
    if ((out.events as Array<{ type: string }>).some((e) => e.type === 'tooBig')) tooBig += 1;
    assert.equal(car.active, true, '行驶车穿过小洞时保持激活');
  }
  assert.ok(minDist < 0.3, `行驶车应实际驶过小洞，最小间距 ${minDist}`);
  assert.equal(car.x > 5, true, '行驶车继续沿路线前进');
  assert.equal(ate, 0);
  assert.equal(tooBig, 0);
  assert.equal(m.seats[0].score, 0);
  assert.equal(m.seats[0].x, hx);
  assert.equal(m.seats[0].z, hz);
  assert.ok(Math.abs(m.seats[0].r - 0.92) < 1e-9);

  // 长大后仍可吞下行驶车并计分
  place(m, 0, car.x, car.z, { r: 1.25, score: 0, combo: 0, comboUntil: 0 });
  const eatOut = m.stepFrame(20, { A: { moveX: 0, moveZ: 0 } });
  const eat = eventsOfType(eatOut.events, 'eat').find((e) => e.entityId === 'car_001');
  assert.ok(eat, '大洞吞掉行驶车');
  assert.equal(eat!.points, 60);
  assert.equal(m.seats[0].score, 60);
  assert.equal(car.active, false);
});

test('权威移动与客户端预测只受边界约束：穿过大型建筑时逐帧一致，抵达边界一致钳制', async () => {
  const bounds = { minX: -10, maxX: 10, minZ: -10, maxZ: 10 };
  const layout = testLayout({
    bounds,
    entities: [
      makeEntity({ id: 'house_block', kind: 'house', variant: 'house', x: 0, z: 0, size: 4.0, score: 500, solidR: 2.0, w: 5, d: 5 }),
    ],
    initialSpawns: [{ id: 'spawn_01', x: -5, z: 0 }],
    respawnPoints: [{ id: 'spawn_01', x: -5, z: 0 }],
  });
  const { LocalPredictor } = await import('../../client/sync/predict');
  const m = new Match({ roomId: 'TESTRM', matchId: 'm_PREDICT', seed: 1, layout, seats: farSeats(['A', 'B'], layout) });
  place(m, 0, -5, 0, { r: 1.5, score: 0, combo: 0, comboUntil: 0 });
  place(m, 1, -9, 9, { r: 0.92, score: 0 });
  const seat = m.seats[0];
  const predictor = new LocalPredictor({ physics: bounds });
  predictor.reconcile({
    roundId: 'r1', tick: -1, ackSeq: 0, x: seat.x, z: seat.z, vx: seat.vx, vz: seat.vz,
    r: seat.r, boostActive: false, alive: true,
  });
  let minDist = Infinity;
  let snappedAfterInit = 0;
  let maxError = 0;
  for (let f = 0; f < 45; f++) {
    predictor.pushSample({ seq: f + 1, moveX: 1, moveZ: 0 }, f * 50);
    const out = m.stepFrame(f, { A: { moveX: 1, moveZ: 0 } });
    const mode = predictor.reconcile({
      roundId: 'r1', tick: f, ackSeq: f + 1, x: seat.x, z: seat.z, vx: seat.vx, vz: seat.vz,
      r: seat.r, boostActive: false, alive: true,
    });
    if (mode === 'snap') snappedAfterInit += 1;
    const diag = predictor.getDiagnostics().predicted;
    maxError = Math.max(maxError, Math.abs(diag.x - seat.x), Math.abs(diag.z - seat.z));
    minDist = Math.min(minDist, Math.hypot(seat.x - 0, seat.z - 0));
    assert.equal(eventsOfType(out.events, 'eat').some((e) => e.entityId === 'house_block'), false);
    assert.equal(m.entities.house_block.active, true);
    assert.equal(seat.score, 0);
  }
  assert.ok(minDist < 0.3, `权威洞应穿过建筑中心，最小间距 ${minDist}`);
  assert.ok(seat.x >= 9.99, `输入应把洞推到右边界，实际 ${seat.x}`);
  assert.equal(seat.x, bounds.maxX, '权威服务端只做边界钳制');
  const predicted = predictor.getDiagnostics().predicted;
  assert.equal(predicted.x, bounds.maxX, '客户端预测同样只做边界钳制');
  assert.ok(maxError < 1e-9, `服务端与客户端预测逐帧一致，最大误差 ${maxError}`);
  assert.equal(snappedAfterInit, 0, '穿过建筑和贴边期间无需纠正/吸附');
});

test('联机 AI 不被建筑/边界卡死：可穿过大型场景物继续觅食，贴边时沿切线脱离', () => {
  // (a) AI 从大型建筑内部出发，目标食物在建筑另一侧，可自由穿出并吃到
  const layout = testLayout({
    entities: [
      makeEntity({ id: 'house_big', kind: 'house', variant: 'house', x: 0, z: 0, size: 5.0, score: 500, solidR: 2.4, w: 7, d: 7 }),
      makeEntity({ id: 'snack_far', kind: 'prop', variant: 'snack', x: 8, z: 0, size: 0.4, score: 50, solidR: 0.2 }),
    ],
    initialSpawns: [{ id: 'spawn_01', x: 0, z: 0 }, { id: 'spawn_02', x: -50, z: 40 }],
    respawnPoints: [{ id: 'spawn_01', x: 0, z: 0 }],
  });
  const aiConfig = { aggression: 0.8, caution: 1, speed: 6.1 };
  const seats = [
    { ...testSeat('A'), isHuman: false, ai: aiConfig },
    { ...testSeat('B'), isHuman: false, ai: aiConfig },
  ];
  const m = new Match({ roomId: 'TESTRM', matchId: 'm_AI_FREE', seed: 1, layout, seats });
  place(m, 0, 0, 0, { r: 0.92, score: 0 });
  place(m, 1, -50, 40, { r: 0.92, score: 0 });
  const aiSeat = m.seats[0];
  let maxX = -Infinity;
  let ateSnack = false;
  for (let f = 0; f < 120; f++) {
    const out = m.stepFrame(f);
    maxX = Math.max(maxX, aiSeat.x);
    if (eventsOfType(out.events, 'eat').some((e) => e.entityId === 'snack_far' && e.holeId === 'A')) ateSnack = true;
    assert.ok(Number.isFinite(aiSeat.x) && Number.isFinite(aiSeat.z));
    assert.ok(aiSeat.x > layout.bounds.minX && aiSeat.x < layout.bounds.maxX);
  }
  assert.ok(ateSnack && maxX > 3, `AI 应穿过建筑并吃到另一侧食物，maxX=${maxX}`);
  assert.equal(m.entities.snack_far.active, false);

  // (b) AI 贴住右边界且目标在边界外：沿边界切线移动而非原地卡死
  const edgeLayout = testLayout({
    bounds: { minX: -20, maxX: 20, minZ: -20, maxZ: 20 },
    initialSpawns: [{ id: 'spawn_01', x: 19.5, z: 0 }, { id: 'spawn_02', x: -19, z: -19 }],
    respawnPoints: [{ id: 'spawn_01', x: 19.5, z: 0 }],
  });
  const edgeMatch = new Match({ roomId: 'TESTRM', matchId: 'm_AI_EDGE', seed: 1, layout: edgeLayout, seats });
  place(edgeMatch, 0, 19.8, 0, { r: 0.92, score: 0 });
  place(edgeMatch, 1, -19, -19, { r: 0.92, score: 0 });
  const edgeAI = edgeMatch.seats[0];
  edgeAI.ai!.wanderX = 100;
  edgeAI.ai!.wanderZ = 0;
  edgeAI.ai!.thinkAt = 99999;
  const z0 = edgeAI.z;
  for (let f = 0; f < 40; f++) edgeMatch.stepFrame(f);
  assert.ok(Math.abs(edgeAI.z - z0) > 2, `贴边 AI 应沿切线脱离，实际位移 ${Math.abs(edgeAI.z - z0)}`);
  assert.ok(edgeAI.x <= 20 && edgeAI.x >= -20 && edgeAI.z >= -20 && edgeAI.z <= 20, '贴边 AI 保持在边界内');
  assert.ok(edgeAI.ai!.stuckFrames < 11, `贴边 AI 不应长期卡住，stuckFrames=${edgeAI.ai!.stuckFrames}`);
});

function approxNum(actual: number, expected: number, eps: number): void {
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${expected} ± ${eps}, got ${actual}`);
}

test('行人被吞后按 4–7 秒再生，重生回到路线起点并恢复 walk；权威全量/差量包含行人状态', () => {
  const layout = buildRoundLayout(4242);
  const m = new Match({ roomId: 'TESTRM', matchId: 'm_PED_3', seed: 4242, layout, seats: farSeats(['A', 'B'], layout) });
  place(m, 1, 75, -46, { r: 0.92 });
  const pedDef = layout.entities.find((d) => d.kind === 'ped')!;
  const ped = m.entities[pedDef.id];
  // 放一个 r=2 的洞正好覆盖行人（可吞 size .34）
  place(m, 0, ped.x, ped.z, { r: 2.0, score: 0 });
  const out = m.stepFrame(0, { A: { moveX: 0, moveZ: 0 } });
  // 行人可能先受惊（因为威胁检测在移动后、吃之前）并逃离！确保洞够大能覆盖其逃离一步后的距离：
  // 若本帧先受惊（react 模式 vx=0）位置不变，应被吞。
  const eat = eventsOfType(out.events, 'eat').find((e) => e.entityId === pedDef.id);
  assert.ok(eat, '覆盖行人的洞吞掉行人');
  assert.equal(m.entities[pedDef.id].active, false);
  const respawnAt = m.entities[pedDef.id].respawnAt;
  assert.ok(respawnAt >= 80 && respawnAt <= 140, `行人再生 4–7 秒: ${respawnAt}`);
  place(m, 0, 75, 46, { r: 1.0 });
  for (let f = 1; f < respawnAt; f++) m.stepFrame(f);
  assert.equal(m.entities[pedDef.id].active, false);
  m.stepFrame(respawnAt);
  const st = m.entities[pedDef.id];
  assert.equal(st.active, true);
  assert.equal(st.pedMode, 'walk');
  assert.equal(st.respawnAt, 0);
  const startPose = m_sampleRoutePose(layout, pedDef);
  assert.ok(Math.hypot(st.x - startPose.x, st.z - startPose.z) < 0.35, '重生回到路线起点附近');
  // 全量包含行人状态字段（JSON 安全）
  const full = m.buildFull({ playerId: 'A', reconnectToken: 't', hostId: 'A', spectator: false, lastProcessedSeq: 0 }, { A: 0, B: 0 });
  const inFull = full.entities.find((e) => e.id === pedDef.id)!;
  assert.ok(inFull.active);
  assert.equal(typeof inFull.pedMode, 'string');
  assert.ok(typeof inFull.vx === 'number' && typeof inFull.vz === 'number');
  assert.ok(typeof inFull.reactUntil === 'number');
  assert.ok(typeof inFull.fleeDirX === 'number' && typeof inFull.fleeDirZ === 'number');
  assert.ok(inFull.avoidSide === 1 || inFull.avoidSide === -1);
});

function m_sampleRoutePose(layout: RoundLayout, def: EntityDef): { x: number; z: number } {
  const route = layout.routes.find((r) => r.id === def.routeId)!;
  const pts = route.points;
  let total = 0;
  const lens: number[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const l = Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
    lens.push(l);
    total += l;
  }
  if (route.closed && pts.length > 2) {
    const l = Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]);
    lens.push(l);
    total += l;
  }
  let d = (def.startDist ?? 0) % total;
  if (d < 0) d += total;
  for (let i = 0; i < lens.length; i++) {
    if (d <= lens[i] || i === lens.length - 1) {
      const a = pts[i];
      const b = pts[i + 1] ?? pts[0];
      const t = lens[i] > 1e-6 ? Math.min(1, d / lens[i]) : 0;
      return { x: a[0] + (b[0] - a[0]) * t, z: a[1] + (b[1] - a[1]) * t };
    }
    d -= lens[i];
  }
  return { x: pts[0][0], z: pts[0][1] };
}

// ---------------------------------------------------------------------------
// 真实 WS：对局中行人逃离状态在重连全量中恢复，差量收敛
// ---------------------------------------------------------------------------

async function openTwo(h: Harness): Promise<[TestClient, TestClient]> {
  const a = await h.connect();
  a.send({ type: 'createRoom', name: '甲' });
  await a.waitFor((m) => m.type === 'welcome');
  const b = await h.connect();
  b.send({ type: 'joinRoom', code: a.roomId!, name: '乙' });
  await b.waitFor((m) => m.type === 'welcome');
  const code = a.roomId!;
  for (const c of [a, b]) await c.waitFor((m) => m.type === 'roomState' && m.roomId === code && m.members.length === 2);
  for (const c of [a, b]) c.send({ type: 'ready', roomId: code, ready: true });
  for (const c of [a, b]) await c.waitFor((m) => m.type === 'roomState' && m.members.length === 2 && m.members.every((x) => x.ready));
  const cp = a.waitForNew((m) => m.type === 'roomState' && m.phase === 'countdown');
  a.send({ type: 'start', roomId: code });
  await cp;
  h.clock.advance(COUNTDOWN_MS);
  for (const c of [a, b]) await c.waitFor((m) => m.type === 'full' && m.tick === -1);
  await flush();
  return [a, b];
}

test('真实 WS 重连：对局中行人受惊/逃离的权威状态随 full 完整恢复，后续差量继续收敛', async () => {
  const h = await createHarness();
  try {
    const [a, b] = await openTwo(h);
    const room = h.server.getRoom(a.roomId!)!;
    const match = room.match!;
    const matchId = a.full!.matchId;
    const seatA = match.seats.find((s) => s.playerId === a.playerId)!;
    const seatB = match.seats.find((s) => s.playerId === b.playerId)!;
    place(match, seatA.index, 75, 46, { r: 1.0 });
    place(match, seatB.index, 75, -46, { r: 1.0 });
    await advanceDrained(h, 1);
    // 选一个行人，把 A 放到其触发半径内；B 远离
    const pedId = 'ped_001';
    const ped = match.entities[pedId];
    place(match, seatA.index, ped.x + 2.2, ped.z, { r: 1.5 });
    await advanceDrained(h, 1);
    // 推进直到该行人进入 flee
    let guard = 0;
    while (match.entities[pedId].pedMode !== 'flee' && guard++ < 30) await advanceDrained(h, 1, 1);
    assert.equal(match.entities[pedId].pedMode, 'flee', '行人已被惊动并逃离');
    // 立刻把 A 移远（不再持续威胁），让行人进入 calm 以便重连后继续回收
    place(match, seatA.index, 75, 46, { r: 1.0 });
    const aSeatIndex = seatA.index;
    await a.close();
    await waitUntil(() => room.pendingDisconnects.length > 0);
    // 用新连接重连（刷新）
    const a2 = await h.connect();
    const fp = a2.waitFor((m) => m.type === 'full');
    const tickBefore = match.tick;
    a2.send({ type: 'reconnect', roomId: a.roomId!, matchId, playerId: a.playerId!, reconnectToken: a.token! });
    await flush(4);
    await advanceDrained(h, 1, 1);
    const full = (await fp) as FullSnapshot;
    await flush();
    assert.equal(full.tick, tickBefore + 1);
    assert.equal(full.you.spectator, false);
    // 全量中的行人实体状态与权威引擎一致（含 pedMode/速度/受惊/逃脱方向等）
    const fullEntities: NetEntityState[] = full.entities;
    const serverEntities = match.getEntityStates();
    assert.deepEqual(fullEntities, serverEntities, 'full.entities 与权威实体状态逐字段一致');
    const pedFull = fullEntities.find((e) => e.id === pedId)!;
    assert.equal(pedFull.active, true);
    assert.ok(pedFull.pedMode === 'flee' || pedFull.pedMode === 'calm' || pedFull.pedMode === 'walk');
    assert.ok(typeof pedFull.vx === 'number' && typeof pedFull.vz === 'number');
    assert.ok(a2.view);
    assert.deepEqual(a2.view!.entities[pedId], serverEntities.find((e) => e.id === pedId));
    // 后续差量（偶数帧携带行人状态）继续收敛到权威状态
    await advanceDrained(h, 12, 2);
    const viewPed = a2.view!.entities[pedId];
    const serverPed = match.getEntityStates().find((e) => e.id === pedId)!;
    assert.equal(a2.viewMismatches, 0);
    assert.deepEqual(viewPed, serverPed);
    assert.ok(viewPed.pedMode === 'walk' || viewPed.pedMode === 'calm' || viewPed.pedMode === 'flee');
    // 新连接下一帧可操作
    a2.send({ type: 'input', roomId: a.roomId!, matchId, seq: 1, moveX: 1, moveZ: 0 });
    await flush(4);
    const xBefore = match.seats[aSeatIndex].x;
    await advanceDrained(h, 2, 1);
    assert.ok(match.seats[aSeatIndex].x > xBefore);
  } finally {
    await h.close();
  }
});

test('快照还原：full→delta 合并行人状态字段（pedMode/vx/reactUntil 等）且重复/旧差量丢弃', () => {
  const layout = buildRoundLayout(4242);
  const m = new Match({ roomId: 'TESTRM', matchId: 'm_PED_4', seed: 4242, layout, seats: farSeats(['A', 'B'], layout) });
  place(m, 0, 75, 46, { r: 0.92 });
  place(m, 1, 75, -46, { r: 0.92 });
  const full = m.buildFull({ playerId: 'A', reconnectToken: 't', hostId: 'A', spectator: false, lastProcessedSeq: 0 }, { A: 0, B: 0 });
  let view = createViewFromFull(full);
  const acks = { A: 0, B: 0 };
  const step0 = m.stepFrame(0);
  const delta0 = m.buildDelta(step0, -1, acks, true);
  const res = applyDelta(view, delta0);
  assert.ok(res.ok);
  if (!res.ok) return;
  view = res.view;
  const ped = view.entities.ped_001;
  const serverPed = m.getEntityStates().find((e) => e.id === 'ped_001')!;
  assert.deepEqual(ped, serverPed);
  assert.equal(ped.pedMode, 'walk');
  // 下一帧继续合并（偶数帧带全部行人状态）
  const step1 = m.stepFrame(1);
  const delta1 = m.buildDelta(step1, 0, acks, true);
  const res1 = applyDelta(view, delta1);
  assert.ok(res1.ok);
  if (res1.ok) {
    const after = res1.view.entities.ped_001;
    const serverAfter = m.getEntityStates().find((e) => e.id === 'ped_001')!;
    assert.deepEqual(after, serverAfter);
    const dup = applyDelta(res1.view, delta1);
    assert.equal(dup.ok, false);
    if (!dup.ok) assert.equal(dup.reason, 'STALE_DELTA');
  }
});

// ---------------------------------------------------------------------------
// 10 辆行驶车闭环掉头路线：首段原直道 -> 半圆掉头 -> 对向车道 -> 半圆回到起点
// ---------------------------------------------------------------------------

interface CarLoopSpec {
  id: string;
  axis: 'x' | 'z';
  /** 原车道横向坐标（axis='x' 时为 z，axis='z' 时为 x）。 */
  lane: number;
  /** 对向车道横向坐标。 */
  opposite: number;
  /** 首段沿原直道的方向：+1 为 +X/+Z，-1 为 -X/-Z。 */
  dir: 1 | -1;
  /** 首段起点与终点的纵向坐标。 */
  start: number;
  end: number;
}

const CAR_LOOP_SPECS: CarLoopSpec[] = [
  { id: 'car_main_e1', axis: 'x', lane: 1.3, opposite: -1.3, dir: 1, start: -63.8, end: 54.2 },
  { id: 'car_main_e2', axis: 'x', lane: 2.75, opposite: -2.75, dir: 1, start: -63.8, end: 54.2 },
  { id: 'car_main_w1', axis: 'x', lane: -1.3, opposite: 1.3, dir: -1, start: 54.2, end: -63.8 },
  { id: 'car_main_w2', axis: 'x', lane: -2.75, opposite: 2.75, dir: -1, start: 54.2, end: -63.8 },
  { id: 'car_center_s', axis: 'z', lane: -1.4, opposite: 1.4, dir: 1, start: -55.15, end: 55.15 },
  { id: 'car_center_n', axis: 'z', lane: 1.4, opposite: -1.4, dir: -1, start: 55.15, end: -55.15 },
  { id: 'car_east_s', axis: 'z', lane: 34.9, opposite: 37.1, dir: 1, start: -55.45, end: 55.45 },
  { id: 'car_east_n', axis: 'z', lane: 37.1, opposite: 34.9, dir: -1, start: 55.45, end: -55.45 },
  { id: 'car_west_s', axis: 'z', lane: -37.1, opposite: -34.9, dir: 1, start: -55.45, end: 55.45 },
  { id: 'car_west_n', axis: 'z', lane: -34.9, opposite: -37.1, dir: -1, start: 55.45, end: -55.45 },
];
const CAR_LOOP_SPEC_BY_ID = new Map(CAR_LOOP_SPECS.map((s) => [s.id, s]));
const CAR_BODY_HALF_WIDTH = 0.61;

interface RectLike { x0: number; x1: number; z0: number; z1: number }

// 与 baseWorld.buildOuterParkBoundary 的道路端花箱行一致（保守取整行外包条带）。
const ROAD_END_PLANTER_STRIPS: RectLike[] = [
  { x0: -68.92, x1: -68.08, z0: -3.9, z1: 3.9 },
  { x0: -3.9, x1: 3.9, z0: -58.92, z1: -58.08 },
  { x0: -3.9, x1: 3.9, z0: 58.08, z1: 58.92 },
  { x0: 32.9, x1: 39.1, z0: -58.92, z1: -58.08 },
  { x0: 32.9, x1: 39.1, z0: 58.08, z1: 58.92 },
  { x0: -39.1, x1: -32.9, z0: -58.92, z1: -58.08 },
  { x0: -39.1, x1: -32.9, z0: 58.08, z1: 58.92 },
];

function carRoadRect(routeId: string): RectLike {
  if (routeId.startsWith('car_main_')) return { x0: -68, x1: 58.4, z0: -4, z1: 4 };
  if (routeId.startsWith('car_center_')) return { x0: -4, x1: 4, z0: -58, z1: 58 };
  if (routeId.startsWith('car_east_')) return { x0: 32.75, x1: 39.25, z0: -58, z1: 58 };
  if (routeId.startsWith('car_west_')) return { x0: -39.25, x1: -32.75, z0: -58, z1: 58 };
  throw new Error(`unknown car route ${routeId}`);
}

function pointRectDistance(x: number, z: number, r: RectLike): number {
  const dx = Math.max(r.x0 - x, 0, x - r.x1);
  const dz = Math.max(r.z0 - z, 0, z - r.z1);
  return Math.hypot(dx, dz);
}

function angleDelta(target: number, current: number): number {
  let d = (target - current) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
}

function assertCarPoseOnRoad(routeId: string, x: number, z: number, context: string): void {
  const road = carRoadRect(routeId);
  const m = CAR_BODY_HALF_WIDTH;
  assert.ok(
    x >= road.x0 + m - 1e-6 && x <= road.x1 - m + 1e-6 && z >= road.z0 + m - 1e-6 && z <= road.z1 - m + 1e-6,
    `${context}: (${x.toFixed(2)},${z.toFixed(2)}) 车身超出路面`,
  );
  for (const strip of ROAD_END_PLANTER_STRIPS) {
    assert.ok(
      pointRectDistance(x, z, strip) >= 0.8 - 1e-6,
      `${context}: (${x.toFixed(2)},${z.toFixed(2)}) 距花箱行不足 0.8`,
    );
  }
}

test('10 辆行驶车闭合路线：首段沿原直道、端点半圆掉头对向车道、全程在路面内且避开路口花箱、闭环首尾连续', () => {
  assert.equal(CAR_LOOP_SPECS.length, CAR_ROUTE_PLAN.length, '应覆盖全部 10 条行驶车路线');
  const layout = buildRoundLayout(4242);
  const carRoutes = layout.routes.filter((r) => r.id.startsWith('car_'));
  assert.equal(carRoutes.length, 10);
  let totalPoints = 0;
  for (const spec of CAR_LOOP_SPECS) {
    const route = layout.routes.find((r) => r.id === spec.id);
    assert.ok(route, `缺少路线 ${spec.id}`);
    assert.equal(route!.closed, true, `${spec.id} 应为闭合路线`);
    assert.equal(route!.wrap, false, `${spec.id} 不应再按开放线端点回绕`);
    assert.deepEqual(route!.points, ROUTES[spec.id].points, `${spec.id} 单机/联机共享同一路线`);
    totalPoints += route!.points.length;

    // 首段沿原直道（同车道坐标、同原方向）
    const expectedP0: [number, number] = spec.axis === 'x' ? [spec.start, spec.lane] : [spec.lane, spec.start];
    const expectedP1: [number, number] = spec.axis === 'x' ? [spec.end, spec.lane] : [spec.lane, spec.end];
    const p0 = route!.points[0];
    const p1 = route!.points[1];
    assert.ok(Math.hypot(p0[0] - expectedP0[0], p0[1] - expectedP0[1]) < 1e-9, `${spec.id} 首点在原直道起点`);
    assert.ok(Math.hypot(p1[0] - expectedP1[0], p1[1] - expectedP1[1]) < 1e-9, `${spec.id} 首段终点沿原直道`);
    const firstLen = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
    assert.ok(firstLen > 100, `${spec.id} 首段应为完整原直道较长段`);
    const firstSample = sampleRoute(spec.id, 0.01);
    assert.ok(
      Math.abs(firstSample.dx - (spec.axis === 'x' ? spec.dir : 0)) < 1e-3 &&
        Math.abs(firstSample.dz - (spec.axis === 'z' ? spec.dir : 0)) < 1e-3,
      `${spec.id} 首段方向应与原车道一致`,
    );
    assert.equal(sampleRoute(spec.id, 0).x, p0[0]);
    assert.equal(sampleRoute(spec.id, 0).z, p0[1]);
    assert.ok(Math.abs(sampleRoute(spec.id, 0).dz - firstSample.dz) < 1e-6);

    // 全环仅两条长直道：首段原车道 + 对向车道的反向直道
    const pts = route!.points;
    const segs: Array<{ a: number[]; b: number[]; len: number; ang: number }> = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      assert.ok(len > 0.1, `${spec.id} 段 ${i} 长度过短 ${len}`);
      segs.push({ a, b, len, ang: Math.atan2(b[0] - a[0], b[1] - a[1]) });
    }
    const longSegs = segs.filter((s) => s.len > 50);
    assert.equal(longSegs.length, 2, `${spec.id} 应恰有两条长直道`);
    assert.equal(longSegs[0], segs[0], `${spec.id} 首段必须是原直道`);
    const expectedOppA: [number, number] = spec.axis === 'x' ? [spec.end, spec.opposite] : [spec.opposite, spec.end];
    const expectedOppB: [number, number] = spec.axis === 'x' ? [spec.start, spec.opposite] : [spec.opposite, spec.start];
    assert.ok(Math.hypot(longSegs[1].a[0] - expectedOppA[0], longSegs[1].a[1] - expectedOppA[1]) < 0.02, `${spec.id} 对向直道起点`);
    assert.ok(Math.hypot(longSegs[1].b[0] - expectedOppB[0], longSegs[1].b[1] - expectedOppB[1]) < 0.02, `${spec.id} 对向直道终点`);

    // 折线精度：圆弧弦长不超过 0.75，整体点数控制包体大小
    const maxShortChord = Math.max(...segs.filter((s) => s.len <= 50).map((s) => s.len));
    assert.ok(maxShortChord <= 0.75, `${spec.id} 掉头圆弧折线弦长 ${maxShortChord.toFixed(3)} 过粗`);

    // 整环有向转角 = 2π（两段半圆掉头平滑接成闭环）
    let turn = 0;
    for (let i = 0; i < segs.length; i++) {
      turn += angleDelta(segs[(i + 1) % segs.length].ang, segs[i].ang);
    }
    assert.ok(Math.abs(turn - Math.PI * 2) < 0.01, `${spec.id} 整环有向转角应≈2π，实际 ${turn.toFixed(4)}`);

    // 全程采样：车身全宽在路面内，且不碰道路端花箱
    const total = routeLength(spec.id);
    for (let d = 0; d < total; d += 0.05) {
      const p = sampleRoute(spec.id, d);
      assertCarPoseOnRoad(spec.id, p.x, p.z, `${spec.id}@${d.toFixed(1)}`);
      // A turning van's corners can cross a planter even when its centre clears it.
      const road = carRoadRect(spec.id);
      for (const along of [-1.28, 1.28]) for (const across of [-0.72, 0.72]) {
        const x = p.x + p.dx * along + p.dz * across;
        const z = p.z + p.dz * along - p.dx * across;
        assert.ok(x >= road.x0 && x <= road.x1 && z >= road.z0 && z <= road.z1, `${spec.id} 车角越界 (${x},${z})`);
      }
    }

    // 首尾连续：路线末端位置收敛到起点，方向仅差半个圆弧弦角（7.5°）
    const pStart = sampleRoute(spec.id, 0);
    const pEnd = sampleRoute(spec.id, total);
    assert.ok(Math.hypot(pEnd.x - pStart.x, pEnd.z - pStart.z) < 1e-9, `${spec.id} 闭环首尾位置应重合`);
    assert.ok(Math.abs(angleDelta(Math.atan2(pEnd.dx, pEnd.dz), Math.atan2(pStart.dx, pStart.dz))) < 1e-6);
    const pBefore = sampleRoute(spec.id, total - 0.002);
    assert.ok(Math.hypot(pBefore.x - pStart.x, pBefore.z - pStart.z) <= 0.002 + 1e-6, `${spec.id} 末端应连续贴近起点`);
    const seamTurn = Math.abs(angleDelta(Math.atan2(pBefore.dx, pBefore.dz), Math.atan2(pStart.dx, pStart.dz)));
    assert.ok(seamTurn <= Math.PI / 12 + 0.01, `${spec.id} 首尾方向跳变 ${seamTurn.toFixed(4)} 过大`);
  }
  assert.ok(totalPoints <= 300, `10 条闭环路线总点数 ${totalPoints} 过多`);
  assert.ok(JSON.stringify(carRoutes).length < 8 * 1024, `行驶车路线 JSON 体积 ${JSON.stringify(carRoutes).length} 超出预算`);
});

test('真实生成地图：10 辆行驶车完整沿闭环行驶，保持身份/速度/连续位置朝向，完成两次掉头回到原车道', () => {
  const layout = buildRoundLayout(4242);
  const m = new Match({ roomId: 'TESTRM', matchId: 'm_CAR_LOOP', seed: 4242, layout, seats: farSeats(['A', 'B'], layout) });
  place(m, 0, 75, 46, { r: 0.92 });
  place(m, 1, 75, -46, { r: 0.92 });
  const defs = layout.entities.filter((d) => d.kind === 'car' && d.routeId);
  assert.equal(defs.length, 10);
  const trackers = defs.map((def) => {
    const spec = CAR_LOOP_SPEC_BY_ID.get(def.routeId!)!;
    const st = m.entities[def.id];
    const speed = def.speed ?? 0;
    const total = routeLength(def.routeId!);
    const stepDist = speed * 0.05;
    return {
      def, spec, st, speed, total, stepDist,
      startDist: st.dist ?? def.startDist ?? 0,
      origRot: st.rotY,
      prevDist: st.dist ?? def.startDist ?? 0,
      prevX: st.x, prevZ: st.z, prevRot: st.rotY,
      accTurn: 0,
      framesToLoop: Math.ceil(total / stepDist) + 2,
      frames: 0,
      loopTurn: null as number | null,
      sawOppositeLane: false,
      maxTurnStep: 0,
    };
  });
  const maxFrames = Math.max(...trackers.map((t) => t.framesToLoop));
  for (let f = 0; f < maxFrames; f++) {
    m.stepFrame(f, { A: { moveX: 0, moveZ: 0 }, B: { moveX: 0, moveZ: 0 } });
    for (const t of trackers) {
      if (t.frames >= t.framesToLoop) continue;
      t.frames += 1;
      const st = t.st;
      assert.equal(st.active, true, `${t.def.id} 帧 ${f} 应保持激活`);
      assert.equal(st.pedMode, undefined);
      const distNow = st.dist!;
      // 通过上一帧记录的路线距离增量核对恒速
      const distDelta = distNow - t.prevDist;
      assert.ok(Math.abs(distDelta - t.stepDist) < 1e-6, `${t.def.id} 帧 ${f} 路线速度应恒定: ${distDelta}`);
      t.prevDist = distNow;
      const step = Math.hypot(st.x - t.prevX, st.z - t.prevZ);
      assert.ok(Math.abs(step - t.stepDist) <= 0.02, `${t.def.id} 帧 ${f} 位移 ${step.toFixed(4)} 应≈${t.stepDist.toFixed(4)}`);
      const turnStep = Math.abs(angleDelta(st.rotY, t.prevRot));
      t.maxTurnStep = Math.max(t.maxTurnStep, turnStep);
      assert.ok(turnStep <= Math.PI / 12 + 0.01, `${t.def.id} 帧 ${f} 朝向瞬时跳变 ${turnStep.toFixed(3)}`);
      t.accTurn += angleDelta(st.rotY, t.prevRot);
      t.prevRot = st.rotY;
      t.prevX = st.x;
      t.prevZ = st.z;
      assertCarPoseOnRoad(t.def.routeId!, st.x, st.z, `${t.def.id} 帧 ${f}`);
      const laneCoord = t.spec.axis === 'x' ? st.z : st.x;
      if (Math.abs(angleDelta(st.rotY, t.origRot + Math.PI)) < 0.03 && Math.abs(laneCoord - t.spec.opposite) < 0.03) {
        t.sawOppositeLane = true;
      }
      if (t.loopTurn === null && distNow - t.startDist >= t.total) t.loopTurn = t.accTurn;
    }
  }
  for (const t of trackers) {
    assert.equal(t.st.id, t.def.id, '车辆身份保持稳定');
    assert.ok(t.loopTurn !== null, `${t.def.id} 应完成整圈闭环`);
    assert.ok(
      t.loopTurn! >= Math.PI * 2 - 0.01 && t.loopTurn! <= Math.PI * 2 + Math.PI / 12 + 0.02,
      `${t.def.id} 整圈累计转向应≈2π，实际 ${t.loopTurn!.toFixed(3)}`,
    );
    assert.ok(t.sawOppositeLane, `${t.def.id} 应实际转入对向车道行驶`);
    assert.ok(t.maxTurnStep > 0.1, `${t.def.id} 应由逐段圆弧产生连续转向`);
  }
});

test('单机 Simulation 与联机 Match 的同种子行驶车：闭环/掉头/回绕逐帧位置与朝向一致', () => {
  const layout = buildRoundLayout(4242);
  const m = new Match({ roomId: 'TESTRM', matchId: 'm_CAR_PARITY', seed: 4242, layout, seats: farSeats(['A', 'B'], layout) });
  place(m, 0, 75, 46, { r: 0.92, alive: false });
  place(m, 1, 75, -46, { r: 0.92, alive: false });
  const sim = new Simulation('race', 'playing', { mapSeed: 4242, rngSeed: 999 });
  for (const h of sim.state.holes) {
    h.alive = false;
    h.vx = 0;
    h.vz = 0;
    h.respawnAt = 9999;
  }
  const carDefs = layout.entities.filter((d) => d.kind === 'car' && d.routeId);
  assert.equal(carDefs.length, 10);
  const maxFrames = Math.max(...carDefs.map((d) => Math.ceil(routeLength(d.routeId!) / ((d.speed ?? 1) * 0.05)) + 4));
  const origRot = new Map(carDefs.map((d) => [d.id, m.entities[d.id].rotY]));
  const sawOpposite = new Map<string, boolean>(carDefs.map((d) => [d.id, false]));
  const maxDiff = new Map<string, number>(carDefs.map((d) => [d.id, 0]));
  for (let f = 0; f < maxFrames; f++) {
    m.stepFrame(f, { A: { moveX: 0, moveZ: 0 }, B: { moveX: 0, moveZ: 0 } });
    sim.step(0.05, {});
    for (const def of carDefs) {
      const serverSt = m.entities[def.id];
      const singleSt = sim.state.entities[def.id];
      assert.equal(serverSt.active, true);
      assert.equal(singleSt.active, true);
      assert.equal(singleSt.id, def.id);
      assert.ok(Number.isFinite(singleSt.x) && Number.isFinite(singleSt.z) && Number.isFinite(singleSt.rotY));
      const posDiff = Math.hypot(serverSt.x - singleSt.x, serverSt.z - singleSt.z);
      const rotDiff = Math.abs(angleDelta(serverSt.rotY, singleSt.rotY));
      const distDiff = Math.abs((serverSt.dist ?? 0) - (singleSt.dist ?? 0));
      maxDiff.set(def.id, Math.max(maxDiff.get(def.id)!, posDiff, rotDiff, distDiff));
      assert.ok(posDiff < 1e-7 && rotDiff < 1e-7 && distDiff < 1e-7, `${def.id} 帧 ${f} 单机/联机不一致 pos=${posDiff} rot=${rotDiff} dist=${distDiff}`);
      if (Math.abs(angleDelta(serverSt.rotY, origRot.get(def.id)! + Math.PI)) < 0.03) {
        // 朝向与原车道相反即已进入对向车道（掉头完成）
        sawOpposite.set(def.id, true);
      }
    }
  }
  for (const def of carDefs) {
    assert.ok(sawOpposite.get(def.id), `${def.id} 应在整圈中进入对向车道`);
    assert.ok(maxDiff.get(def.id)! < 1e-7, `${def.id} 单机/联机最大累计误差 ${maxDiff.get(def.id)}`);
  }
});

test('真实布局行驶车被吞后按原延迟同一 ID 复活，回到路线起点相位并沿闭环连续行驶', () => {
  const layout = buildRoundLayout(4242);
  const m = new Match({ roomId: 'TESTRM', matchId: 'm_CAR_RESPAWN', seed: 4242, layout, seats: farSeats(['A', 'B'], layout) });
  place(m, 1, 75, -46, { r: 0.92 });
  const carDef = layout.entities.find((d) => d.id === 'car_001' && d.kind === 'car')!;
  const car = m.entities.car_001;
  place(m, 0, car.x, car.z, { r: 2.0, score: 0, combo: 0, comboUntil: 0 });
  const eatOut = m.stepFrame(0, { A: { moveX: 0, moveZ: 0 }, B: { moveX: 0, moveZ: 0 } });
  const eat = eventsOfType(eatOut.events, 'eat').find((e) => e.entityId === 'car_001');
  assert.ok(eat, '大洞吞掉真实行驶车');
  assert.equal(car.active, false);
  const respawnAt = car.respawnAt;
  assert.ok(respawnAt >= 240 && respawnAt <= 360, `行驶车再生延迟应保持 12–18 秒: ${respawnAt}`);
  place(m, 0, 75, 46, { r: 1.0 });
  for (let f = 1; f < respawnAt; f++) m.stepFrame(f, { A: { moveX: 0, moveZ: 0 }, B: { moveX: 0, moveZ: 0 } });
  assert.equal(car.active, false, '未到再生帧前保持消失');
  m.stepFrame(respawnAt, { A: { moveX: 0, moveZ: 0 }, B: { moveX: 0, moveZ: 0 } });
  assert.equal(m.entities.car_001, car, '同一 ID/实体对象复活');
  assert.equal(car.active, true);
  assert.equal(car.respawnAt, 0);
  const speed = carDef.speed ?? 0;
  const routeId = carDef.routeId!;
  for (let n = 0; n < 8; n++) {
    if (n > 0) m.stepFrame(respawnAt + n, { A: { moveX: 0, moveZ: 0 }, B: { moveX: 0, moveZ: 0 } });
    const expected = sampleRoute(routeId, (carDef.startDist ?? 0) + speed * 0.05 * (n + 1));
    assert.ok(Math.hypot(car.x - expected.x, car.z - expected.z) < 1e-9, `复活后第 ${n + 1} 帧位置应沿路线连续前进`);
    assert.ok(Math.abs(angleDelta(car.rotY, Math.atan2(expected.dx, expected.dz))) < 1e-9, `复活后第 ${n + 1} 帧朝向应贴合路线切线`);
    assertCarPoseOnRoad(routeId, car.x, car.z, `复活 ${n + 1}`);
  }
});

test('真实 WS 联机：行驶车掉头期间全量/差量视图与服务端逐帧收敛，位置朝向连续且客户端一致', async () => {
  const h = await createHarness();
  try {
    const [a, b] = await openTwo(h);
    const room = h.server.getRoom(a.roomId!)!;
    const match = room.match!;
    const layout = a.full!.layout;
    // 全量布局中的 10 条行驶车路线都是闭合环
    for (const plan of CAR_ROUTE_PLAN) {
      const r = layout.routes.find((x) => x.id === plan.routeId);
      assert.ok(r, `full.layout 缺少 ${plan.routeId}`);
      assert.equal(r!.closed, true);
      assert.ok(r!.points.length >= 20, `${plan.routeId} 闭环采样点过少`);
    }
    const carDefs = layout.entities.filter((d) => d.kind === 'car' && d.routeId);
    assert.equal(carDefs.length, 10);

    // 选一辆最快到达掉头中段的行驶车（从当前开局相位沿路线向前扫描）
    let chosen: { def: EntityDef; route: RouteDef; speed: number; rot0: number; framesToEntry: number; framesToExit: number } | null = null;
    for (const def of carDefs) {
      const route = layout.routes.find((r) => r.id === def.routeId)!;
      const speed = def.speed ?? 1;
      const total = routeLength(def.routeId!);
      const rot0 = Math.atan2(route.points[1][0] - route.points[0][0], route.points[1][1] - route.points[0][1]);
      const curDist = match.entities[def.id].dist ?? def.startDist ?? 0;
      let dEntry = -1;
      let dExit = -1;
      for (let off = 0; off < total; off += 0.05) {
        const p = sampleRoute(def.routeId!, curDist + off);
        const turn = Math.abs(angleDelta(Math.atan2(p.dx, p.dz), rot0));
        if (dEntry < 0 && turn > 0.35) dEntry = off;
        if (dEntry >= 0 && turn > Math.PI - 0.35) {
          dExit = off;
          break;
        }
      }
      if (dEntry < 0 || dExit < 0) continue;
      const framesToEntry = Math.floor(dEntry / (speed * 0.05));
      const framesToExit = Math.ceil((dExit - dEntry) / (speed * 0.05)) + 4;
      if (!chosen || framesToEntry < chosen.framesToEntry) {
        chosen = { def, route, speed, rot0, framesToEntry, framesToExit };
      }
    }
    assert.ok(chosen, '应能定位到一段即将发生的行驶车掉头');
    const carId = chosen!.def.id;
    const speed = chosen!.speed;
    const stepDist = speed * 0.05;
    if (chosen!.framesToEntry > 2) await advanceDrained(h, chosen!.framesToEntry - 2, 8);

    let prev = { x: match.entities[carId].x, z: match.entities[carId].z, rot: match.entities[carId].rotY };
    let maxTurnProgress = 0;
    let sawTurnStep = false;
    let clientMaxTurn = 0;
    let prevClientRot: number | null = null;
    const frames = chosen!.framesToExit + 4;
    for (let k = 0; k < frames; k++) {
      await advanceDrained(h, 1, 1);
      const st = match.entities[carId];
      assert.equal(st.active, true);
      const step = Math.hypot(st.x - prev.x, st.z - prev.z);
      assert.ok(Math.abs(step - stepDist) <= 0.02, `${carId} 帧 ${match.tick} 位移 ${step.toFixed(4)} 应≈${stepDist.toFixed(4)}`);
      const turnStep = Math.abs(angleDelta(st.rotY, prev.rot));
      assert.ok(turnStep <= Math.PI / 12 + 0.01, `${carId} 帧 ${match.tick} 朝向跳变 ${turnStep.toFixed(3)}`);
      if (turnStep > 0.1) sawTurnStep = true;
      const progress = Math.abs(angleDelta(st.rotY, chosen!.rot0));
      maxTurnProgress = Math.max(maxTurnProgress, progress);
      assertCarPoseOnRoad(chosen!.def.routeId!, st.x, st.z, `${carId} WS 帧 ${match.tick}`);
      prev = { x: st.x, z: st.z, rot: st.rotY };
      if (match.tick % 2 === 0) {
        const expected = match.entityState(carId);
        for (const c of [a, b]) {
          assert.equal(c.viewMismatches, 0, '客户端差量合并不应失配');
          const viewState = c.view!.entities[carId];
          assert.deepEqual(viewState, expected, `${carId} 帧 ${match.tick} 客户端视图应与服务端一致`);
          if (prevClientRot !== null) {
            clientMaxTurn = Math.max(clientMaxTurn, Math.abs(angleDelta(viewState.rotY, prevClientRot)));
          }
          prevClientRot = viewState.rotY;
        }
      }
    }
    assert.ok(sawTurnStep, '掉头期间应出现逐段朝向转动');
    assert.ok(maxTurnProgress > Math.PI - 0.4, `应实际完成掉头转向，最大转向进度 ${maxTurnProgress.toFixed(2)}`);
    assert.ok(clientMaxTurn > 0.1, '客户端视图应连续看到掉头转向变化');
    assert.equal(a.view!.entities[carId] != null, true);
  } finally {
    await h.close();
  }
});
