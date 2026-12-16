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
} from '../../shared/protocol';
import { buildRoundLayout, collectSpawnCandidates } from '../src/layout';
import { MAPGEN_VERSION } from '../../src/game/sim/mapgen';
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

const BOUNDS = { minX: -57, maxX: 76, minZ: -47.8, maxZ: 47.8 };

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
  if (x < BOUNDS.minX || x > BOUNDS.maxX || z < BOUNDS.minZ || z > BOUNDS.maxZ) return 'out-of-bounds';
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
    assert.equal(peds.length, 29, `seed ${seed} 应有 29 个行人`);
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
      foods.length < staticFoods.length + 29 + 10,
      '食物统计不应把 29 个占位行人全部堆到原点虚增',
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
  assert.equal(pedDefs.length, 29);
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

test('路边静止车与行驶车：静止车仅可被足够大的洞吞掉且不再生；行驶车移动/被吞后 12–18 秒再生并可再争抢', () => {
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
  // 洞放远处，先观察车辆与行人
  place(m, 0, 60, 40, { r: 1.0 });
  place(m, 1, 60, -40, { r: 1.0 });
  const parked0 = { x: m.entities.parked_01.x, z: m.entities.parked_01.z, rotY: m.entities.parked_01.rotY };
  for (let f = 0; f < 20; f++) m.stepFrame(f);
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

  // 小洞（r < 车 size）不能吞静止车，并被静止车推出/阻挡
  const seatA = m.seats[0];
  const seatB = m.seats[1];
  // 把 A 放到静止车正上方偏右，向 -x 驶向车，观察推出不重叠
  place(m, 0, 1.55, 0, { r: 0.92 });
  place(m, 1, 60, -40, { r: 1.0 });
  // 帧 20..30：A 静止在 1.55 车旁（间距 1.55 > 0.82+0.92*0.38=1.17，无碰撞），车仍不动
  const out = m.stepFrame(20, { A: { moveX: -1, moveZ: 0 } });
  assert.equal(m.entities.parked_01.active, true);
  assert.equal(eventsOfType(out.events, 'eat').some((e) => e.entityId === 'parked_01'), false);
  // 强制与车重叠：下一帧推出后应保持最小间距 solidR + r*0.38
  seatA.x = 0.2;
  seatA.z = 0;
  seatA.vx = 0;
  seatA.vz = 0;
  for (let f = 21; f < 24; f++) m.stepFrame(f, { A: { moveX: 0, moveZ: 0 } });
  const gap = Math.hypot(seatA.x - 0, seatA.z - 0);
  assert.ok(gap >= 0.82 + 0.92 * 0.38 - 1e-6, `小洞被静止车推出，间距 ${gap}`);
  assert.equal(m.entities.parked_01.active, true);

  // 足够大的洞 (r = 1.25 >= size 1.2) 吞掉静止车：记分、消失、不再生（respawnAt=0）
  place(m, 0, 0, 0, { r: 1.25, score: 0 });
  place(m, 1, 60, -40, { r: 1.0 });
  const scoreBefore = seatA.score;
  const eatOut = m.stepFrame(24, { A: { moveX: 0, moveZ: 0 } });
  const parkedEat = eventsOfType(eatOut.events, 'eat').find((e) => e.entityId === 'parked_01');
  assert.ok(parkedEat, '大洞吞掉静止车');
  assert.equal(parkedEat!.holeId, 'A');
  assert.equal(m.entities.parked_01.active, false);
  assert.equal(m.entities.parked_01.respawnAt, 0);
  assert.ok(seatA.score > scoreBefore, '获得静止车分数');
  // 推进若干帧后静止车仍不出现
  place(m, 0, 60, 40, { r: 2.0 });
  for (let f = 25; f < 60; f++) m.stepFrame(f);
  assert.equal(m.entities.parked_01.active, false);

  // 吞掉行驶车：在车当前位置放足够大的洞
  const carNow = { x: m.entities.car_001.x, z: m.entities.car_001.z };
  place(m, 0, carNow.x, carNow.z, { r: 1.25, score: 0 });
  const carEatOut = m.stepFrame(60, { A: { moveX: 0, moveZ: 0 } });
  const carEat = eventsOfType(carEatOut.events, 'eat').find((e) => e.entityId === 'car_001');
  assert.ok(carEat, '大洞吞掉行驶车');
  assert.equal(m.entities.car_001.active, false);
  const respawnAt = m.entities.car_001.respawnAt;
  assert.ok(respawnAt >= 60 + 240 && respawnAt <= 60 + 360, `行驶车再生延迟应在 12–18 秒: ${respawnAt - 60} 帧`);
  place(m, 0, 60, 40, { r: 2.0 });
  let f = 61;
  for (; f < respawnAt; f++) m.stepFrame(f);
  assert.equal(m.entities.car_001.active, false, '未到再生帧不出现');
  m.stepFrame(respawnAt);
  assert.equal(m.entities.car_001.active, true, '到帧后同一 ID 再生');
  assert.equal(m.entities.car_001.respawnAt, 0);
  assert.ok(Math.abs(m.entities.car_001.x - 0) < 0.5 && Math.abs(m.entities.car_001.z - 10) < 0.01, '从路线起点再生');
  // 再生后可再次被争抢
  place(m, 0, m.entities.car_001.x, m.entities.car_001.z, { r: 1.25, score: 0 });
  const againOut = m.stepFrame(respawnAt + 1, { A: { moveX: 0, moveZ: 0 } });
  assert.ok(eventsOfType(againOut.events, 'eat').some((e) => e.entityId === 'car_001' && e.holeId === 'A'));
  void seatB;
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
