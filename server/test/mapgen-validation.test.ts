// 地图生成校验回归：拾取物坐标必须有限且落在实际 PLAY_BOUNDS 内；合法种子不得回退。
// 另含外圈公园真实可吞树、扩展边界/地面完整性与共享联机 bounds 一致性回归。
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_PLAY_BOUNDS, type RoundLayout, type Vec2 } from '../../shared/protocol';
import {
  BOUNDARY_WALL,
  BLOCKS,
  CENTRAL_OPENING_CONES,
  OUTER_PARK_GROUND,
  OUTER_PARK_PATHS,
  OUTER_PARK_TREES,
  PED_ROUTE_PLAN,
  PED_SPAWN_CLEARANCE,
  PED_START_MIN_SPACING,
  PLAY_BOUNDS,
  ROAD_END_PLANTERS,
  ROAD_END_PLANTER_SCORE,
  ROAD_END_PLANTER_SIZE,
  ROAD_END_PLANTER_SOLID_R,
  playableGroundKind,
  ROUTES,
  sampleRoute,
  surfaceY,
  VIEW_WORLD,
} from '../../src/game/sim/layout';
import {
  MAP_ZONE_RECTS,
  NEW_PROP_META,
  NEW_PROP_VARIANTS,
  zoneHash,
  zonePointInRect,
} from '../../src/game/sim/zones';
import { WORLD_BOUNDS, growthArea } from '../../src/game/sim/constants';
import {
  FALLBACK_MAP_SEED,
  MAPGEN_VERSION,
  buildFallbackLayout,
  generateMap,
  validateMap,
} from '../../src/game/sim/mapgen';
import { Simulation } from '../../src/game/sim/simulation';
import type { MapLayout } from '../../src/game/sim/types';
import { DEFAULT_PHYSICS } from '../../client/sync/predict';
import { buildRoundLayout, collectSpawnCandidates } from '../src/layout';
import { Match } from '../src/match';
import { balancedGrowthArea } from '../src/balance';
import { isLowScorePropDef } from '../src/supply';
import { isRenewableProp } from '../../src/game/sim/renewal';
import { isSmallDecorVariant } from '../../src/game/sim/smallProps';
import { place, testSeat } from './helpers';

function withFirstPickup(layout: MapLayout, x: number, z: number): MapLayout {
  return {
    ...layout,
    pickups: layout.pickups.map((p, i) => (i === 0 ? { ...p, x, z } : p)),
  };
}

function pickupBadPosIssues(layout: MapLayout): string[] {
  return validateMap(layout).filter((issue) => issue.includes('bad pos'));
}

function mutateEntity(layout: MapLayout, id: string, patch: Record<string, unknown>): MapLayout {
  const entities = layout.entities.map((d) => (d.id === id ? { ...d, ...patch } : d));
  return { ...layout, entities, entityMap: Object.fromEntries(entities.map((d) => [d.id, d])) };
}

function outerTreeAt(layout: MapLayout, x: number, z: number) {
  return layout.entities.find((d) => d.kind === 'tree' && Math.abs(d.x - x) < 1e-6 && Math.abs(d.z - z) < 1e-6);
}

test('validateMap 按实际有效边界校验拾取物有限坐标：同值越界/单轴越界/NaN/Infinity 均拒绝', () => {
  const base = generateMap(0x51a7c0de);
  assert.deepEqual(validateMap(base), [], '基准合法地图应无校验问题');
  const pickupId = base.pickups[0].id;

  const invalidCases: Array<[string, number, number]> = [
    ['同值越界 (500,500)', 500, 500],
    ['同值越界 (-500,-500)', -500, -500],
    ['x 超过 maxX', PLAY_BOUNDS.maxX + 0.01, 0],
    ['x 小于 minX', PLAY_BOUNDS.minX - 0.01, 0],
    ['z 超过 maxZ', 0, PLAY_BOUNDS.maxZ + 0.01],
    ['z 小于 minZ', 0, PLAY_BOUNDS.minZ - 0.01],
    ['x 为 NaN', Number.NaN, 0],
    ['z 为 NaN', 0, Number.NaN],
    ['x 为 Infinity', Number.POSITIVE_INFINITY, 0],
    ['z 为 -Infinity', 0, Number.NEGATIVE_INFINITY],
  ];
  for (const [label, x, z] of invalidCases) {
    const issues = pickupBadPosIssues(withFirstPickup(base, x, z));
    assert.ok(
      issues.includes(`${pickupId} bad pos`),
      `${label}: 应报告 bad pos，实际 ${JSON.stringify(issues)}`,
    );
  }

  const boundaryCases: Array<[string, number, number]> = [
    ['左下角', PLAY_BOUNDS.minX, PLAY_BOUNDS.minZ],
    ['右上角', PLAY_BOUNDS.maxX, PLAY_BOUNDS.maxZ],
    ['右下角', PLAY_BOUNDS.maxX, PLAY_BOUNDS.minZ],
    ['左上角', PLAY_BOUNDS.minX, PLAY_BOUNDS.maxZ],
    ['x=maxX', PLAY_BOUNDS.maxX, 0],
    ['z=minZ', 0, PLAY_BOUNDS.minZ],
  ];
  for (const [label, x, z] of boundaryCases) {
    const issues = pickupBadPosIssues(withFirstPickup(base, x, z));
    assert.deepEqual(issues, [], `${label} 在有效边界内不应报 bad pos`);
  }
});

test('合法种子 generateMap 不回退，生成布局有效且拾取物坐标有限、位于 PLAY_BOUNDS 内', () => {
  const seeds = new Set<number>();
  for (let i = 0; i < 120; i++) {
    seeds.add((0x51a7c0de + Math.imul(i + 1, 0x9e3779b1)) >>> 0);
  }
  for (const edge of [0, 1, 2, 0x7fffffff, 0xffffffff, FALLBACK_MAP_SEED]) seeds.add(edge >>> 0);

  for (const seed of seeds) {
    const layout = generateMap(seed);
    assert.equal(layout.fallback, false, `seed ${seed} 不应回退`);
    assert.equal(layout.mapSeed, seed);
    assert.equal(layout.version, MAPGEN_VERSION);
    assert.ok(MAPGEN_VERSION >= 3, '外圈公园地图必须使用新版本号');
    assert.deepEqual(validateMap(layout), [], `seed ${seed} 应通过全部布局校验`);
    assert.ok(layout.attempts >= 1 && layout.attempts <= 24, `seed ${seed} attempts=${layout.attempts}`);
    assert.equal(layout.pickups.length, 8, `seed ${seed} 拾取物数量`);
    for (const p of layout.pickups) {
      assert.ok(Number.isFinite(p.x) && Number.isFinite(p.z), `seed ${seed} ${p.id} 坐标必须有限`);
      assert.ok(p.x >= PLAY_BOUNDS.minX && p.x <= PLAY_BOUNDS.maxX, `seed ${seed} ${p.id} x 越界`);
      assert.ok(p.z >= PLAY_BOUNDS.minZ && p.z <= PLAY_BOUNDS.maxZ, `seed ${seed} ${p.id} z 越界`);
    }
  }

  const fallback = buildFallbackLayout(0x1234);
  assert.deepEqual(validateMap(fallback), [], '兜底布局本身仍应通过校验');
  assert.equal(fallback.fallback, true);
  assert.equal(fallback.version, MAPGEN_VERSION);
});

test('玩家边界与共享常量同源：PLAY_BOUNDS/DEFAULT_PLAY_BOUNDS/WORLD_BOUNDS/预测默认/联机布局一致', () => {
  assert.deepEqual(PLAY_BOUNDS, { minX: -78, maxX: 76, minZ: -66, maxZ: 66 });
  assert.deepEqual({ ...DEFAULT_PLAY_BOUNDS }, PLAY_BOUNDS, '共享 DEFAULT_PLAY_BOUNDS 必须与 PLAY_BOUNDS 一致');
  assert.deepEqual(WORLD_BOUNDS, PLAY_BOUNDS, 'constants WORLD_BOUNDS 必须与 PLAY_BOUNDS 一致');
  assert.equal(DEFAULT_PHYSICS.minX, PLAY_BOUNDS.minX);
  assert.equal(DEFAULT_PHYSICS.maxX, PLAY_BOUNDS.maxX);
  assert.equal(DEFAULT_PHYSICS.minZ, PLAY_BOUNDS.minZ);
  assert.equal(DEFAULT_PHYSICS.maxZ, PLAY_BOUNDS.maxZ);

  // 外圈树位置必须完整落在可玩场内（留出树干/可吞接近余量），东侧海岸上限保持 76。
  for (const t of OUTER_PARK_TREES) {
    assert.ok(t.x >= PLAY_BOUNDS.minX + 1 && t.x <= PLAY_BOUNDS.maxX - 1, `外圈树 x=${t.x} 越界`);
    assert.ok(t.z >= PLAY_BOUNDS.minZ + 0.9 && t.z <= PLAY_BOUNDS.maxZ - 0.9, `外圈树 z=${t.z} 越界`);
    assert.equal(playableGroundKind(t.x, t.z), 'outerLawn', `外圈树 (${t.x},${t.z}) 必须立在公园草地上`);
  }
  assert.ok(OUTER_PARK_TREES.some((t) => t.x === 15 && t.z === 53.6 && t.variant === 'tree_cone' && t.color === '#ff9cc2'), '截图坐标 (15,53.6) 必须保留原粉色树');
  assert.ok(OUTER_PARK_TREES.some((t) => t.x === -66.4), '最西侧树 (x=-66.4) 必须进入可玩场');
  assert.ok(OUTER_PARK_TREES.some((t) => t.z === 57) && OUTER_PARK_TREES.some((t) => t.z === -57), '最南/北侧树 z=±57 必须进入可玩场');

  for (const seed of [11, 4242, 777, 0x51a7c0de, 0xffffffff]) {
    const m = buildRoundLayout(seed);
    assert.deepEqual(m.bounds, PLAY_BOUNDS, `联机 seed ${seed} bounds 必须复用 PLAY_BOUNDS`);
    assert.equal(m.mapVersion, MAPGEN_VERSION);
    assert.equal(m.version, `bh-mapgen-${MAPGEN_VERSION}`);
    for (const r of m.routes) {
      for (const [x, z] of r.points) {
        assert.ok(x >= PLAY_BOUNDS.minX && x <= PLAY_BOUNDS.maxX && z >= PLAY_BOUNDS.minZ && z <= PLAY_BOUNDS.maxZ, `联机 route ${r.id} 点 (${x},${z}) 越界`);
      }
    }
    for (const p of m.respawnPoints) {
      assert.ok(p.x >= PLAY_BOUNDS.minX && p.x <= PLAY_BOUNDS.maxX && p.z >= PLAY_BOUNDS.minZ && p.z <= PLAY_BOUNDS.maxZ, `联机重生点 ${p.id} 越界`);
    }
    for (const sp of m.initialSpawns) {
      assert.ok(sp.x >= PLAY_BOUNDS.minX && sp.x <= PLAY_BOUNDS.maxX && sp.z >= PLAY_BOUNDS.minZ && sp.z <= PLAY_BOUNDS.maxZ, `联机出生点 ${sp.id} 越界`);
    }
  }
});

test('外圈 26 棵树全部是真实可吞 tree 实体：保留位置/配色/锥形圆锥与花树多样性，禁止假树残留', () => {
  assert.equal(OUTER_PARK_TREES.length, 26);
  const variants = new Set(OUTER_PARK_TREES.map((t) => t.variant));
  assert.deepEqual([...variants].sort(), ['tree_blossom', 'tree_cone', 'tree_round']);
  assert.ok(new Set(OUTER_PARK_TREES.map((t) => t.color)).size >= 5, '保留原外圈五套配色');

  for (const seed of [0x51a7c0de, 12345, 1, 0, FALLBACK_MAP_SEED]) {
    const layout = generateMap(seed);
    const outer = layout.entities.filter(
      (d) => d.kind === 'tree' && (d.x < -58 || Math.abs(d.z) > 48),
    );
    assert.equal(outer.length, OUTER_PARK_TREES.length, `seed ${seed} 外圈真实树数量`);
    for (const spec of OUTER_PARK_TREES) {
      const matches = layout.entities.filter(
        (d) => d.kind === 'tree' && Math.abs(d.x - spec.x) < 1e-6 && Math.abs(d.z - spec.z) < 1e-6,
      );
      assert.equal(matches.length, 1, `seed ${seed} (${spec.x},${spec.z}) 应有且仅有一棵真实树`);
      const d = matches[0];
      assert.equal(d.variant, spec.variant);
      assert.equal(d.color, spec.color);
      assert.equal(d.color2, spec.color2);
      assert.equal(d.size, spec.size);
      assert.equal(d.score, spec.score);
      assert.equal(d.solidR, 0.34);
      assert.equal(d.routeId, undefined);
      assert.equal(d.baseY, surfaceY(d.x, d.z), '外圈树底部高度必须贴合地表');
      assert.ok(d.size <= 1.25, '外圈树必须可被成长后的洞吞食');
      assert.ok(/^tree_\d+$/.test(d.id));
    }
    assert.ok(layout.entities.filter((d) => d.kind === 'tree').length >= 26 + OUTER_PARK_TREES.length);
    // 无重复坐标/重复 id
    assert.equal(new Set(layout.entities.map((d) => d.id)).size, layout.entities.length);
  }

  // validateMap 能识别外圈树缺失/变色/尺寸错误/底部高度错误
  const base = generateMap(0x51a7c0de);
  const spec = OUTER_PARK_TREES.find((t) => t.x === 15 && t.z === 53.6)!;
  const tree = outerTreeAt(base, spec.x, spec.z)!;
  assert.ok(tree);
  assert.ok(validateMap(mutateEntity(base, tree.id, { color: '#000000' })).some((i) => i.includes('outer tree color mismatch')));
  assert.ok(validateMap(mutateEntity(base, tree.id, { size: 3.5 })).some((i) => i.includes('outer tree stats mismatch')));
  assert.ok(validateMap(mutateEntity(base, tree.id, { baseY: 9 })).some((i) => i.includes('outer tree baseY mismatch')));
  const missing = { ...base, entities: base.entities.filter((d) => d.id !== tree.id) };
  assert.ok(validateMap(missing).some((i) => i.includes('outer park tree missing/duplicate')));
});

test('地面完整性与四角/沙滩接缝：可玩矩形内无空隙，外圈草地、木栈道延长段与沙滩连续，高度合理', () => {
  const B = PLAY_BOUNDS;
  const step = 0.5;
  for (let x = B.minX; x <= B.maxX + 1e-9; x += step) {
    for (let z = B.minZ; z <= B.maxZ + 1e-9; z += step) {
      const kind = playableGroundKind(x, z);
      assert.ok(kind, `playable point (${x.toFixed(1)},${z.toFixed(1)}) has no ground`);
    }
  }
  assert.equal(playableGroundKind(B.minX, B.minZ), 'outerLawn');
  assert.equal(playableGroundKind(B.minX, B.maxZ), 'outerLawn');
  assert.equal(playableGroundKind(B.maxX, B.minZ), 'beach');
  assert.equal(playableGroundKind(B.maxX, B.maxZ), 'beach');
  assert.equal(playableGroundKind(15, B.maxZ), 'outerLawn');
  assert.equal(playableGroundKind(15, B.minZ), 'outerLawn');
  assert.equal(playableGroundKind(15, 58), 'outerLawn');
  assert.equal(playableGroundKind(-58.39, 55), 'outerLawn');
  assert.equal(playableGroundKind(-59.9, 55), 'outerLawn');
  // expanded themed zones (land uses 'zone'; deck/sand ends keep their surface kinds)
  assert.equal(playableGroundKind(0, -62), 'zone');
  assert.equal(playableGroundKind(0, 62), 'zone');
  assert.equal(playableGroundKind(-73, 0), 'zone');
  assert.equal(playableGroundKind(-73, -62), 'zone');
  assert.equal(playableGroundKind(-73, 62), 'zone');
  assert.equal(playableGroundKind(63, -62), 'boardwalk');
  assert.equal(playableGroundKind(63, 62), 'boardwalk');
  assert.equal(playableGroundKind(72, -62), 'beach');
  assert.equal(playableGroundKind(72, 62), 'beach');
  // boardwalk 延长段覆盖新 z 边界；沙滩从 68.6 接缝连续到东侧边界
  assert.equal(playableGroundKind(58.4, 58), 'boardwalk');
  assert.equal(playableGroundKind(68.6, 58), 'boardwalk');
  assert.equal(playableGroundKind(68.61, 58), 'beach');
  assert.equal(playableGroundKind(76, 58), 'beach');
  assert.equal(playableGroundKind(76, -58), 'beach');
  assert.equal(playableGroundKind(58.4, 0), 'boardwalk');
  assert.equal(playableGroundKind(58.2, 10), 'cityApron');
  assert.equal(playableGroundKind(58.39, 0), 'road');
  // 路径与草地互不重叠（像素级定义矩形不相交）
  const rects = [OUTER_PARK_GROUND.west, OUTER_PARK_GROUND.north, OUTER_PARK_GROUND.south];
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i], b = rects[j];
      const overlap = a.x0 < b.x1 - 1e-6 && a.x1 > b.x0 + 1e-6 && a.z0 < b.z1 - 1e-6 && a.z1 > b.z0 + 1e-6;
      assert.equal(overlap, false, `outer lawn pieces ${i}/${j} 不应重复重叠`);
    }
  }
  const pathRects = [OUTER_PARK_PATHS.west, OUTER_PARK_PATHS.north, OUTER_PARK_PATHS.south];
  for (let i = 0; i < pathRects.length; i++) {
    for (let j = i + 1; j < pathRects.length; j++) {
      const a = pathRects[i], b = pathRects[j];
      const overlap = a.x0 < b.x1 - 1e-6 && a.x1 > b.x0 + 1e-6 && a.z0 < b.z1 - 1e-6 && a.z1 > b.z0 + 1e-6;
      assert.equal(overlap, false, `outer path pieces ${i}/${j} 不应重复重叠`);
    }
  }
  // 底部高度与可视地表对应：外圈草地 default 0.02、木栈道 0.13、沙滩 0.055；不落入海面/负高度
  assert.equal(surfaceY(15, 55), 0.02);
  assert.equal(surfaceY(-68, -58), 0.02);
  assert.equal(surfaceY(0, -62), 0.02);
  assert.equal(surfaceY(0, 62), 0.02);
  assert.equal(surfaceY(-73, 0), 0.02);
  assert.equal(surfaceY(63, 58), VIEW_WORLD.boardwalk.y);
  assert.equal(surfaceY(76, 58), VIEW_WORLD.beach.y);
  assert.equal(surfaceY(76, 66), VIEW_WORLD.beach.y);
  assert.equal(surfaceY(76, 0), VIEW_WORLD.beach.y);
  for (const t of OUTER_PARK_TREES) {
    assert.equal(surfaceY(t.x, t.z), 0.02);
    assert.ok(t.x <= 76, '外圈树不得漂到东侧海面');
  }
});

test('单机真实模拟边界回归：可从截图路径 (15,47.8)→(15,53.6) 穿过旧边界吞树并抵达新边界，东西边界方向正确', () => {
  const seed = 0x51a7c0de;
  const makeSim = () => {
    const sim = new Simulation('race', 'playing', { mapSeed: seed, rngSeed: 0x1234567 });
    const p = sim.state.holes.find((h) => h.isHuman)!;
    for (const h of sim.state.holes) if (h !== p) { h.alive = false; h.respawnAt = 999; }
    Object.assign(p, { alive: true, respawnAt: 0, shieldUntil: 1e9, score: 0, vx: 0, vz: 0, combo: 0, comboUntil: 0, boostUntil: 0 });
    return { sim, p };
  };
  const target = outerTreeAt(generateMap(seed), 15, 53.6)!;
  assert.ok(target, '真实单机地图应有 (15,53.6) 可吞树');

  // south: from z=46 past old edge 47.8 toward pink tree 53.6 to new maxZ=58
  {
    const { sim, p } = makeSim();
    Object.assign(p, { x: 15, z: 46, r: 1.2 });
    const eaten: string[] = [];
    let maxZ = -Infinity;
    for (let i = 0; i < 240; i++) {
      for (const ev of sim.step(1 / 60, { player: { seq: i + 1, moveX: 0, moveZ: 1 } })) {
        if (ev.type === 'eat') eaten.push(ev.entityId);
      }
      maxZ = Math.max(maxZ, p.z);
      assert.ok(p.z <= PLAY_BOUNDS.maxZ + 1e-6, `south step ${i} 越界 z=${p.z}`);
    }
    assert.ok(maxZ > 47.8 + 5, `应越过旧边界 47.8 抵达树附近，实际 maxZ=${maxZ}`);
    assert.ok(Math.abs(p.z - PLAY_BOUNDS.maxZ) < 1e-3, `应被新 maxZ=${PLAY_BOUNDS.maxZ} 钳制，实际 ${p.z}`);
    assert.ok(eaten.includes(target.id), `应真实吞掉 (15,53.6) 的树 ${target.id}，实际 ${JSON.stringify(eaten.slice(0, 8))}`);
    assert.ok(p.score > 0 && p.r > 1.2, '吞掉外圈树应得分并成长');
  }
  // north: z=-46 -> minZ=-58
  {
    const { sim, p } = makeSim();
    Object.assign(p, { x: 15, z: -46, r: 1.0 });
    for (let i = 0; i < 220; i++) sim.step(1 / 60, { player: { seq: i + 1, moveX: 0, moveZ: -1 } });
    assert.ok(Math.abs(p.z - PLAY_BOUNDS.minZ) < 1e-3, `north 应到 minZ=${PLAY_BOUNDS.minZ}，实际 ${p.z}`);
  }
  // west: x=-56 -> minX=-68 (old minX=-57 must be crossed)
  {
    const { sim, p } = makeSim();
    Object.assign(p, { x: -56, z: 20, r: 1.2 });
    for (let i = 0; i < 240; i++) sim.step(1 / 60, { player: { seq: i + 1, moveX: -1, moveZ: 0 } });
    assert.ok(Math.abs(p.x - PLAY_BOUNDS.minX) < 1e-3, `west 应到 minX=${PLAY_BOUNDS.minX}，实际 ${p.x}`);
    assert.equal(playableGroundKind(p.x, p.z) !== null, true, '西边界钳制点必须有地面');
  }
  // east: keep coast maxX=76 and beach surface height
  {
    const { sim, p } = makeSim();
    Object.assign(p, { x: 70, z: 0, r: 0.92 });
    for (let i = 0; i < 240; i++) sim.step(1 / 60, { player: { seq: i + 1, moveX: 1, moveZ: 0 } });
    assert.ok(Math.abs(p.x - PLAY_BOUNDS.maxX) < 1e-3, `east 应保持海岸上限 maxX=${PLAY_BOUNDS.maxX}，实际 ${p.x}`);
    assert.equal(playableGroundKind(p.x, p.z), 'beach');
    assert.equal(surfaceY(p.x, p.z), VIEW_WORLD.beach.y);
  }
});

test('联机真实布局 Match 边界回归：A 席越过旧 z=47.8 抵达新边界并吞掉外圈树，联机 bounds 与地面/树一致', () => {
  const seed = 0x51a7c0de;
  const layout: RoundLayout = buildRoundLayout(seed);
  const target = outerTreeAt(layout as unknown as MapLayout, 15, 53.6);
  assert.ok(target, '真实联机布局应保留 (15,53.6) 外圈树');
  const m = new Match({
    roomId: 'TESTRM',
    matchId: 'm_OUTER_BOUNDS',
    seed,
    layout,
    seats: [testSeat('A'), testSeat('B')],
  });
  place(m, 0, 15, 46, { r: 1.2, alive: true, score: 0, combo: 0, comboUntil: 0, shieldUntil: 1e9 });
  place(m, 1, -50, 0, { r: 0.92, alive: true, score: 0, combo: 0, comboUntil: 0, shieldUntil: 1e9 });
  const a = m.seats[0];
  const eaten: string[] = [];
  let maxZ = -Infinity;
  for (let f = 0; f < 160; f++) {
    const out = m.stepFrame(f, { A: { moveX: 0, moveZ: 1 }, B: { moveX: 0, moveZ: 0 } });
    for (const ev of out.events) {
      if (ev.type === 'eat') eaten.push(ev.entityId);
    }
    maxZ = Math.max(maxZ, a.z);
    assert.ok(a.z <= m.bounds.maxZ + 1e-6, `联机第 ${f} 帧越界 z=${a.z}`);
  }
  assert.ok(maxZ > 47.8 + 5, `联机 A 席应越过旧边界，实际 maxZ=${maxZ}`);
  assert.ok(Math.abs(a.z - m.bounds.maxZ) < 1e-3, `联机 A 席应被新 maxZ 钳制，实际 ${a.z}`);
  assert.ok(eaten.includes(target.id), `联机 A 席应吞掉外圈树 ${target.id}，实际 ${JSON.stringify(eaten.slice(0, 8))}`);
  assert.ok(a.score > 0 && a.r > 1.2, '联机吞掉外圈树应正常计分/成长');
  assert.equal(playableGroundKind(a.x, a.z), 'outerLawn');
  // 真实联机布局保留完整外圈树，且过滤单机金箱/空投规则不变
  for (const spec of OUTER_PARK_TREES) {
    assert.equal(layout.entities.filter((d) => d.kind === 'tree' && d.x === spec.x && d.z === spec.z).length, 1);
  }
  assert.equal(layout.entities.filter((d) => d.kind === 'cargo' || d.kind === 'drop').length, 0);
  assert.equal(layout.entities.filter((d) => d.kind === 'gold').length, 3);
  assert.equal(layout.initialSpawns.length, 8);
  assert.equal(layout.respawnPoints.length >= 10, true);
  assert.ok(layout.initialSpawns.every((p) => p.x >= PLAY_BOUNDS.minX && p.x <= PLAY_BOUNDS.maxX && p.z >= PLAY_BOUNDS.minZ && p.z <= PLAY_BOUNDS.maxZ));
  // 所有真实出生点均不压在外圈树/地形边界上
  for (const sp of layout.initialSpawns) {
    for (const spec of OUTER_PARK_TREES) {
      assert.ok(Math.hypot(sp.x - spec.x, sp.z - spec.z) > 1.5, `出生点 ${sp.id} 不应压住外圈树`);
    }
    assert.ok(playableGroundKind(sp.x, sp.z) !== null);
  }
});

function pointSegDist(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const l2 = dx * dx + dz * dz || 1;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / l2));
  return Math.hypot(px - (ax + dx * t), pz - (az + dz * t));
}

function routePointDist(px: number, pz: number, routeId: string): number {
  const r = ROUTES[routeId];
  let min = Infinity;
  for (let i = 0; i < r.points.length - 1; i++) {
    const a = r.points[i];
    const b = r.points[i + 1];
    min = Math.min(min, pointSegDist(px, pz, a[0], a[1], b[0], b[1]));
  }
  if (r.closed) {
    const a = r.points[r.points.length - 1];
    const b = r.points[0];
    min = Math.min(min, pointSegDist(px, pz, a[0], a[1], b[0], b[1]));
  }
  return min;
}

function pedInitialPoses(layout: MapLayout): Array<{ id: string; x: number; z: number; routeId: string }> {
  return layout.entities
    .filter((d) => d.kind === 'ped')
    .map((d) => {
      const p = sampleRoute(d.routeId!, d.startDist ?? 0);
      return { id: d.id, x: p.x, z: p.z, routeId: d.routeId! };
    });
}

test('开局合规（增密后）：新老行人相位远离全部保留/实际候选出生点，跨路线开场间距≥0.6，新小物不压出生点，好友房30s静置零误吞', () => {
  const totalPeds = PED_ROUTE_PLAN.reduce((n, p) => n + p.count, 0);
  assert.equal(totalPeds, 53, '29 旧行人 + 13 城区增密 + 11 外圈行人');
  assert.ok(PED_START_MIN_SPACING >= 0.6);
  const seeds = [
    11, 23, 37, 53, 71, 89, 107, 131, 151, 173, 197, 223,
    2771129525, 891247598, 0x51a7c0de, 4024384143, 2383852608, 743321073,
  ];
  for (const seed of seeds) {
    const map = generateMap(seed);
    const peds = pedInitialPoses(map);
    assert.equal(peds.length, totalPeds, `seed ${seed} 行人总数`);
    assert.equal(peds[0].id, 'ped_001');
    assert.equal(peds[28].id, 'ped_029');
    assert.equal(peds.find((p) => p.id === 'ped_026')?.routeId, 'ped_loop_west_x', '旧 ped_026 路线/身份保持不变');
    assert.equal(peds.find((p) => p.id === 'ped_002')?.routeId, 'ped_loop_b2', '旧 ped_002 路线/身份保持不变');

    // 单机实际出生点（4 洞初始点 + 全部重生池）与行人初始位置
    const singleSpawns: Vec2[] = [
      ...map.holes.map((h) => ({ x: h.spawnX, z: h.spawnZ })),
      ...map.playerSpawns,
      ...map.aiSpawns,
    ];
    for (const p of peds) {
      for (const sp of singleSpawns) {
        assert.ok(
          Math.hypot(p.x - sp.x, p.z - sp.z) >= PED_SPAWN_CLEARANCE - 1e-5,
          `seed ${seed} 单机 ${p.id} 距出生点 (${sp.x},${sp.z}) 过近`,
        );
      }
    }
    // 跨路线/同路线任意两名行人开场中心间距至少约 0.6（实际 >=1.0）
    let minGap = Infinity;
    for (let i = 0; i < peds.length; i++) {
      for (let j = i + 1; j < peds.length; j++) {
        const gap = Math.hypot(peds[i].x - peds[j].x, peds[i].z - peds[j].z);
        if (gap < minGap) minGap = gap;
      }
    }
    assert.ok(minGap >= PED_START_MIN_SPACING - 1e-5, `seed ${seed} 开场行人最小间距 ${minGap.toFixed(3)} < ${PED_START_MIN_SPACING}`);
    if (seed === 2771129525) {
      const a = peds.find((p) => p.id === 'ped_026')!;
      const b = peds.find((p) => p.id === 'ped_002')!;
      assert.ok(Math.hypot(a.x - b.x, a.z - b.z) >= 0.6, 'seed 2771129525 ped_026/ped_002 不再开场重叠');
    }

    // 新小物（含外圈与中央锥桶）避开所有出生候选的自动吞食圈且留余量
    const props = map.entities.filter((d) => d.kind === 'prop');
    assert.ok(props.length >= 320, `seed ${seed} 静物密度 ${props.length}`);
    const openingEdibleStatic = map.entities.filter(
      (d) =>
        !d.routeId &&
        d.kind !== 'ped' &&
        d.kind !== 'tree' &&
        d.kind !== 'car' &&
        d.kind !== 'gold' &&
        d.kind !== 'cargo' &&
        d.kind !== 'drop' &&
        d.kind !== 'landmark' &&
        d.size <= 0.92 + 1e-9,
    ).length;
    assert.ok(openingEdibleStatic >= 280 && openingEdibleStatic <= 520, `seed ${seed} 开局可吞静物 ${openingEdibleStatic} 不在扩图并独立小物后的合理区间`);
    for (const d of props) {
      for (const sp of singleSpawns) {
        const margin = Math.hypot(d.x - sp.x, d.z - sp.z) - (0.92 + d.size * 0.28);
        assert.ok(margin >= 0.5, `seed ${seed} ${d.id} 距单机出生点 (${sp.x},${sp.z}) 余量 ${margin.toFixed(2)}`);
      }
    }

    // 联机真实布局：全部实际候选出生点（raw respawn 池 + 生成器合格候选 + 最终 8 席）
    const L = buildRoundLayout(seed);
    const rlPeds = pedInitialPoses(L as unknown as MapLayout);
    const candidates = collectSpawnCandidates(L, L.respawnPoints, false);
    const actualSpawns = [...L.respawnPoints, ...L.initialSpawns, ...candidates.map((c) => ({ x: c.x, z: c.z }))];
    for (const p of rlPeds) {
      for (const sp of actualSpawns) {
        assert.ok(
          Math.hypot(p.x - sp.x, p.z - sp.z) >= PED_SPAWN_CLEARANCE - 1e-5,
          `seed ${seed} 联机 ${p.id} 距实际候选出生点 (${sp.x},${sp.z}) 过近`,
        );
      }
    }
  }

  // 发现问题的两个种子：真实好友房双人 Match 30s 无输入不得发生任何吞食/互吞
  for (const seed of [2771129525, 891247598]) {
    const layout = buildRoundLayout(seed);
    const match = new Match({
      roomId: 'TESTRM',
      matchId: `m_IDLE_${seed}`,
      seed,
      layout,
      seats: [testSeat('A'), testSeat('B')],
    });
    let eats = 0;
    let holeEats = 0;
    for (let frame = 0; frame < 600; frame++) {
      const out = match.stepFrame(frame, {});
      for (const ev of out.events) {
        if (ev.type === 'eat') eats += 1;
        if (ev.type === 'holeEat') holeEats += 1;
      }
    }
    assert.equal(eats, 0, `seed ${seed} 好友房静置30s不应自动吞食`);
    assert.equal(holeEats, 0, `seed ${seed} 好友房静置30s不应互吞`);
  }
});

test('中央出生增密：中心5格内有合规静物，至少两个直线方向10格内可连吞≥3，锥桶不占车道/斑马线/行人路线', () => {
  assert.equal(CENTRAL_OPENING_CONES.length, 12);
  assert.equal(PED_ROUTE_PLAN[0].count, 2, '前17条原计划保持旧ID映射');
  const directDirs = [0, 4, 8, 12]; // east(+x), south(+z), west(-x), north(-z) in 16-direction indexing

  for (const seed of [0x51a7c0de, 2771129525, 891247598]) {
    const layout = generateMap(seed);
    // 12 个中央锥桶全部真实生成且位于路面高度
    for (const spec of CENTRAL_OPENING_CONES) {
      const hits = layout.entities.filter(
        (d) => d.kind === 'prop' && Math.abs(d.x - spec.x) < 1e-6 && Math.abs(d.z - spec.z) < 1e-6,
      );
      assert.equal(hits.length, 1, `seed ${seed} 中央锥桶 (${spec.x},${spec.z}) 缺失/重复`);
      const d = hits[0];
      assert.equal(d.variant, 'cone');
      assert.equal(d.size, 0.3);
      assert.equal(d.score, 8);
      assert.equal(d.solidR, 0.22);
      assert.equal(d.baseY, surfaceY(d.x, d.z));
      assert.equal(d.baseY, 0.035, '锥桶落在中央路面高度');
    }

    // 中心 5 格内静态可吞食物（初始 r=0.92，EAT_RATIO=1）
    const static5 = layout.entities.filter(
      (d) =>
        d.kind !== 'ped' &&
        !d.routeId &&
        d.kind !== 'gold' &&
        d.kind !== 'cargo' &&
        d.kind !== 'drop' &&
        d.size <= 0.92 + 1e-9 &&
        Math.hypot(d.x, d.z) <= 5 + 1e-9,
    );
    assert.ok(static5.length >= 4, `seed ${seed} 中心5格静物 ${static5.length} < 4`);

    // 16 方向直走射线（长 10 格）能连吃 >=3 的方向至少两个；四个正方向均应满足
    const foods = layout.entities.filter(
      (d) =>
        d.kind !== 'ped' &&
        !d.routeId &&
        d.kind !== 'gold' &&
        d.kind !== 'cargo' &&
        d.kind !== 'drop' &&
        d.size <= 0.92 + 1e-9,
    );
    const r0 = 0.92;
    const dirHits: number[] = [];
    for (let k = 0; k < 16; k++) {
      const ang = (k * Math.PI * 2) / 16;
      const dx = Math.cos(ang);
      const dz = Math.sin(ang);
      let hits = 0;
      for (const f of foods) {
        const reach = r0 + f.size * 0.28;
        const ex = f.x;
        const ez = f.z;
        const proj = ex * dx + ez * dz;
        const perp2 = Math.max(0, ex * ex + ez * ez - proj * proj);
        const reach2 = reach * reach;
        if (perp2 > reach2 + 1e-9) continue;
        const half = Math.sqrt(Math.max(0, reach2 - perp2));
        if (proj + half >= -1e-9 && proj - half <= 10 + 1e-9) hits += 1;
      }
      dirHits.push(hits);
    }
    assert.ok(dirHits.filter((h) => h >= 3).length >= 2, `seed ${seed} 可连吃>=3的方向不足: ${dirHits.join(',')}`);
    for (const k of directDirs) assert.ok(dirHits[k] >= 3, `seed ${seed} 方向#${k} 连吃${dirHits[k]}<3`);

    // 锥桶不堵车：距所有行驶车道路中心线 >= 1.0 格（车半宽0.61+锥桶半径0.22后仍留净距）
    // 不放斑马线：与两条主斑马带保持净距；不堵行人：距所有行人路线 >=0.55
    for (const c of CENTRAL_OPENING_CONES) {
      let minCarLane = Infinity;
      for (const r of Object.values(ROUTES)) {
        if (!r.id.startsWith('car_')) continue;
        let min = Infinity;
        for (let i = 0; i < r.points.length - 1; i++) {
          const a = r.points[i];
          const b = r.points[i + 1];
          min = Math.min(min, pointSegDist(c.x, c.z, a[0], a[1], b[0], b[1]));
        }
        minCarLane = Math.min(minCarLane, min);
      }
      assert.ok(minCarLane >= 1.0, `中央锥桶 (${c.x},${c.z}) 距行车中心线 ${minCarLane.toFixed(2)} 过近`);
      let minPedRoute = Infinity;
      for (const r of Object.values(ROUTES)) {
        if (!r.id.startsWith('ped_loop_')) continue;
        minPedRoute = Math.min(minPedRoute, routePointDist(c.x, c.z, r.id));
      }
      assert.ok(minPedRoute >= 0.55, `中央锥桶 (${c.x},${c.z}) 距行人路线 ${minPedRoute.toFixed(2)} 过近`);
      // 斑马线矩形（与 baseWorld 标线一致）：东/西向过街带与南/北向过街带
      const r = 0.22;
      const inRectExpanded = (x0: number, x1: number, z0: number, z1: number): boolean => {
        const dx = Math.max(x0 - c.x, 0, c.x - x1);
        const dz = Math.max(z0 - c.z, 0, c.z - z1);
        return Math.hypot(dx, dz) < r - 1e-9;
      };
      assert.equal(inRectExpanded(4.55, 7.05, -3.45, 3.45), false, `锥桶 (${c.x},${c.z}) 压东侧斑马线`);
      assert.equal(inRectExpanded(-7.05, -4.55, -3.45, 3.45), false, `锥桶 (${c.x},${c.z}) 压西侧斑马线`);
      assert.equal(inRectExpanded(-3.4, 3.4, 4.125, 6.675), false, `锥桶 (${c.x},${c.z}) 压南侧斑马线`);
      assert.equal(inRectExpanded(-3.4, 3.4, -6.675, -4.125), false, `锥桶 (${c.x},${c.z}) 压北侧斑马线`);
    }
  }
});

test('第二阶段增密：外圈行人/小物真实存在，静物总数与前30秒持续抢食保持', () => {
  const outerRouteIds = PED_ROUTE_PLAN.filter((p) => p.routeId.startsWith('ped_loop_outer')).map((p) => p.routeId);
  assert.equal(outerRouteIds.length, 7);
  assert.equal(outerRouteIds.reduce((n, id) => n + PED_ROUTE_PLAN.filter((p) => p.routeId === id).reduce((m, p) => m + p.count, 0), 0), 11);

  for (const seed of [0x51a7c0de, 2771129525, 891247598]) {
    const layout = generateMap(seed);
    const outerPeds = layout.entities.filter((d) => d.kind === 'ped' && d.routeId?.startsWith('ped_loop_outer'));
    assert.equal(outerPeds.length, 11);
    const outerProps = layout.entities.filter(
      (d) =>
        d.kind === 'prop' &&
        d.variant !== 'planter_long' &&
        !isSmallDecorVariant(d.variant) &&
        !NEW_PROP_VARIANTS.includes(d.variant as never) &&
        (d.x < -58 || Math.abs(d.z) > 48),
    );
    assert.equal(outerProps.length, 36, `seed ${seed} 外圈小物数量`);
    assert.deepEqual([...new Set(outerProps.map((d) => d.variant))].sort(), ['bench', 'cone', 'planter', 'trash']);
    for (const d of outerProps) {
      assert.ok(d.x >= PLAY_BOUNDS.minX && d.x <= PLAY_BOUNDS.maxX && d.z >= PLAY_BOUNDS.minZ && d.z <= PLAY_BOUNDS.maxZ);
      assert.equal(playableGroundKind(d.x, d.z), 'outerLawn');
      assert.equal(d.baseY, surfaceY(d.x, d.z));
      assert.ok(d.size <= 0.92, '外圈小物应在初始体型可吞范围');
      for (const t of OUTER_PARK_TREES) {
        assert.ok(Math.hypot(d.x - t.x, d.z - t.z) > 0.34 + d.solidR, `外圈小物 ${d.id} 压住树 (${t.x},${t.z})`);
      }
      for (const r of Object.values(ROUTES)) {
        if (!r.id.startsWith('ped_loop_')) continue;
        assert.ok(routePointDist(d.x, d.z, r.id) >= 0.23 + d.solidR + 0.1 - 1e-6, `外圈小物 ${d.id} 堵住行人路线 ${r.id}`);
      }
    }
    assert.ok(layout.entities.filter((d) => d.kind === 'prop').length >= 320, '扩图后静物总量保持增密后水平');
  }

  // 固定就近策略前30秒：首吃快、3s内已连吃、30s持续吞食（保留成长曲线，不调数值）
  const runNearestOpening = (seed: number) => {
    const sim = new Simulation('race', 'playing', { mapSeed: seed, rngSeed: seed });
    const DT = 1 / 60;
    let seq = 0;
    let firstEat: number | null = null;
    let eats3 = 0;
    let eats10 = 0;
    let eats30 = 0;
    let maxGap = 0;
    let lastEatAt: number | null = null;
    let gapAfterFirst = 0;
    for (let step = 1; step <= 1800; step++) {
      const h = sim.state.holes.find((x) => x.isHuman)!;
      let bestId: string | null = null;
      let bestDist = Infinity;
      let tx = 0;
      let tz = 0;
      if (h.alive) {
        for (const def of sim.layout.entities) {
          if (def.kind === 'gold' || def.kind === 'cargo' || def.kind === 'drop') continue;
          if (def.size > h.r * 1.0 + 1e-9) continue;
          const st = sim.state.entities[def.id];
          if (!st?.active) continue;
          const d = Math.hypot(st.x - h.x, st.z - h.z);
          if (d < bestDist) {
            bestDist = d;
            bestId = def.id;
            tx = st.x;
            tz = st.z;
          }
        }
      }
      const moveX = bestId ? (tx - h.x) / (bestDist || 1) : 0;
      const moveZ = bestId ? (tz - h.z) / (bestDist || 1) : 0;
      const events = sim.step(DT, { player: { seq: ++seq, moveX, moveZ } });
      const t = step * DT;
      for (const ev of events) {
        if (ev.type === 'eat' && ev.holeId === 'player') {
          if (firstEat === null) firstEat = t;
          else {
            gapAfterFirst = Math.max(gapAfterFirst, t - (lastEatAt ?? t));
            maxGap = Math.max(maxGap, t - (lastEatAt ?? t));
          }
          lastEatAt = t;
          eats30 += 1;
          if (t <= 3 + 1e-6) eats3 += 1;
          if (t <= 10 + 1e-6) eats10 += 1;
        }
      }
    }
    return { firstEat, eats3, eats10, eats30, maxGap, gapAfterFirst };
  };
  for (const seed of [0x51a7c0de, 4024384143]) {
    const r = runNearestOpening(seed);
    assert.ok(r.firstEat !== null && r.firstEat <= 2.0, `seed ${seed} 首吃过慢 ${r.firstEat}`);
    assert.ok(r.eats3 >= 3, `seed ${seed} 前3秒连吃不足 ${r.eats3}`);
    assert.ok(r.eats10 >= 10, `seed ${seed} 前10秒吞食不足 ${r.eats10}`);
    assert.ok(r.eats30 >= 35, `seed ${seed} 前30秒持续抢食不足 ${r.eats30}`);
    assert.ok(r.maxGap <= 4.0, `seed ${seed} 前30秒出现 ${r.maxGap.toFixed(2)}s 抢食断档`);
  }
});

function measureLayoutFirstPair(layout: RoundLayout): {
  distance: number;
  itemsGap: number;
  baseGap: number;
  slot0: { x: number; z: number; items8: number; base8: number };
  slot1: { x: number; z: number; items8: number; base8: number };
} {
  const eatableMax = 0.92 + 1e-9;
  const foods: Array<{ x: number; z: number; score: number }> = [];
  for (const d of layout.entities) {
    if (d.kind === 'gold' || d.kind === 'cargo' || d.kind === 'drop' || d.kind === 'landmark') continue;
    if (d.size > eatableMax) continue;
    let x = d.x;
    let z = d.z;
    if (d.routeId) {
      const p = sampleRoute(d.routeId, d.startDist ?? 0);
      x = p.x;
      z = p.z;
    }
    foods.push({ x, z, score: d.score });
  }
  const slots = layout.initialSpawns.slice(0, 2).map((sp) => {
    let items8 = 0;
    let base8 = 0;
    for (const f of foods) {
      if (Math.hypot(f.x - sp.x, f.z - sp.z) <= 8 + 1e-9) {
        items8 += 1;
        base8 += f.score;
      }
    }
    return { x: sp.x, z: sp.z, items8, base8 };
  });
  return {
    distance: Math.hypot(slots[0].x - slots[1].x, slots[0].z - slots[1].z),
    itemsGap: Math.abs(slots[0].items8 - slots[1].items8),
    baseGap: Math.abs(slots[0].base8 - slots[1].base8),
    slot0: slots[0],
    slot1: slots[1],
  };
}

test('联机配对公平回归（固定种子 4284243755 / 2700214878）：公平合格且距离>=24的首对优先，旧失衡组合不再被选中', () => {
  for (const seed of [4284243755, 2700214878]) {
    const layout = buildRoundLayout(seed);
    const m = measureLayoutFirstPair(layout);
    assert.ok(m.distance >= 24 - 1e-9, `seed ${seed} 首对距离 ${m.distance.toFixed(2)} < 24`);
    assert.ok(m.itemsGap <= 1, `seed ${seed} 首对 8 格可吞数量差 ${m.itemsGap} > 1`);
    assert.ok(m.baseGap <= 30, `seed ${seed} 首对 8 格基础分差 ${m.baseGap} > 30（旧失衡 32/39 应已修复）`);
    // 若存在公平合格且 >=28 的组合优先选它；否则必须落在公平合格的 >=24 次选；两种都满足既有硬门槛。
    if (m.distance >= 28 - 1e-9) {
      assert.ok(m.baseGap <= 30, `seed ${seed} 首选 >=28 配对仍应公平合格`);
    } else {
      assert.ok(m.distance >= 24 - 1e-9, `seed ${seed} 次选配对不得放宽距离下限`);
      assert.ok(m.baseGap <= 30, `seed ${seed} 次选配对不得放宽公平基准`);
    }
  }
});

test('扩图 v3 主题区与可吞池塘：新边界/三块风格区/两端海滨覆盖，park_pond 固定实体，新变体齐全且种子变化、不动既有核心', () => {
  assert.deepEqual(PLAY_BOUNDS, { minX: -78, maxX: 76, minZ: -66, maxZ: 66 });
  assert.ok(BOUNDARY_WALL.gap >= 1.0 && BOUNDARY_WALL.gap <= 1.25, '城墙外移约初始半径+视角余量');
  assert.ok(BOUNDARY_WALL.gap >= 0.92 + 0.15);
  assert.ok(BOUNDARY_WALL.thickness > 0 && BOUNDARY_WALL.thickness <= 0.6);
  assert.ok(BOUNDARY_WALL.height >= 0.7 && BOUNDARY_WALL.height <= 0.9);
  // 四边/四角 plinth+wall 公式：真实边界四边外扩 gap 至墙内沿，四角一致
  const B = PLAY_BOUNDS;
  const gap = BOUNDARY_WALL.gap;
  assert.deepEqual(
    { w: B.minX - gap, e: B.maxX + gap, n: B.minZ - gap, s: B.maxZ + gap },
    { w: -79.12, e: 77.12, n: -67.12, s: 67.12 },
  );
  const expectedCounts: Record<string, number> = {
    pond: 2, fountain: 1, market_stall: 14, fruit_crate: 37, picnic_basket: 27,
    beach_ball: 20, skateboard: 20, mailbox: 10, ice_cart: 5,
  };
  const signatures = new Set<string>();
  const seeds = [0x51a7c0de, 4024384143, 11, 23, 2771129525, 891247598, 4284243755, 2700214878, 12345, 1];
  for (const seed of seeds) {
    const layout = generateMap(seed);
    assert.deepEqual(validateMap(layout), [], `seed ${seed} 扩图布局应通过校验`);
    // park_pond fixed entity replaces static pond decoration
    const pond = layout.entityMap.park_pond;
    assert.ok(pond, `seed ${seed} 应有固定 park_pond`);
    assert.equal(pond.kind, 'prop');
    assert.equal(pond.variant, 'pond');
    assert.equal(pond.x, -26.0);
    assert.equal(pond.z, -36.3);
    assert.equal(pond.size, 2.15);
    assert.equal(pond.solidR, 2.1);
    assert.equal(pond.score, 180);
    assert.equal(pond.baseY, surfaceY(pond.x, pond.z));
    // New variant catalogue complete, correct metadata/colors, count add target 100..150
    const newProps = layout.entities.filter((d) => d.kind === 'prop' && (NEW_PROP_VARIANTS as readonly string[]).includes(d.variant));
    assert.ok(newProps.length >= 100 && newProps.length <= 150, `seed ${seed} 新增静态小件 ${newProps.length} 不在 100..150`);
    assert.equal(newProps.length, Object.values(expectedCounts).reduce((a, b) => a + b, 0));
    for (const variant of NEW_PROP_VARIANTS) {
      const meta = NEW_PROP_META[variant];
      const list = newProps.filter((d) => d.variant === variant);
      assert.ok(list.length >= 1, `seed ${seed} 缺少新变体 ${variant}`);
      assert.equal(list.length, expectedCounts[variant], `seed ${seed} ${variant} 数量`);
      for (const d of list) {
        assert.equal(d.kind, 'prop');
        assert.equal(d.size, meta.size);
        assert.equal(d.solidR, meta.solidR);
        assert.match(d.color, /^#[0-9a-f]{6}$/i);
        assert.match(d.color2 ?? '', /^#[0-9a-f]{6}$/i);
        assert.match(d.accent ?? '', /^#[0-9a-f]{6}$/i);
        assert.equal(d.baseY, surfaceY(d.x, d.z));
        assert.ok(d.x >= B.minX && d.x <= B.maxX && d.z >= B.minZ && d.z <= B.maxZ);
      }
    }
    // New water features beyond fixed park pond: 1-2 swallowable fountain/pond in south garden
    const gardenWater = newProps.filter(
      (d) => d.id !== 'park_pond' && (d.variant === 'pond' || d.variant === 'fountain') && zonePointInRect(MAP_ZONE_RECTS.southGarden, d.x, d.z),
    );
    assert.ok(gardenWater.length >= 1 && gardenWater.length <= 2, `seed ${seed} 水景区新增水体 ${gardenWater.length}`);
    assert.ok(gardenWater.some((d) => d.variant === 'pond'));
    assert.ok(gardenWater.some((d) => d.variant === 'fountain'));
    // Every zone (three themed land strips + four coast-end plazas) has seeded new props
    for (const key of Object.keys(MAP_ZONE_RECTS) as Array<keyof typeof MAP_ZONE_RECTS>) {
      const r = MAP_ZONE_RECTS[key];
      const inZone = newProps.filter((d) => zonePointInRect(r, d.x, d.z));
      assert.ok(inZone.length >= 2, `seed ${seed} 区域 ${key} 新小物过少 (${inZone.length})`);
    }
    // Central neighbourhood gets a small varied new-clutter group (not just the pre-existing cones).
    const centralNew = newProps.filter((d) => d.id !== 'park_pond' && Math.hypot(d.x, d.z) <= 16);
    assert.ok(centralNew.length >= 4, `seed ${seed} 中心新杂物过少 ${centralNew.length}`);
    assert.ok(new Set(centralNew.map((d) => d.variant)).size >= 4, `seed ${seed} 中心新杂物种类不足`);
    // No new prop blocks ped routes / moving lanes (explicit double check beyond validator)
    for (const d of newProps) {
      for (const r of Object.values(ROUTES)) {
        if (!r.id.startsWith('ped_loop_')) continue;
        assert.ok(routePointDist(d.x, d.z, r.id) >= 0.23 + d.solidR + 0.05 - 1e-6, `seed ${seed} ${d.id} 堵住 ${r.id}`);
      }
    }
    // New props never overlap each other (placement clearance includes conservative footprints).
    for (let i = 0; i < newProps.length; i++) {
      const a = newProps[i];
      const ra = NEW_PROP_META[a.variant as keyof typeof NEW_PROP_META].placeR;
      for (let j = i + 1; j < newProps.length; j++) {
        const b = newProps[j];
        const rb = NEW_PROP_META[b.variant as keyof typeof NEW_PROP_META].placeR;
        assert.ok(
          Math.hypot(a.x - b.x, a.z - b.z) >= ra + rb - 1e-5,
          `seed ${seed} 新道具重叠 ${a.id} / ${b.id}`,
        );
      }
    }
    signatures.add(newProps.map((d) => `${d.id}@${d.x.toFixed(2)},${d.z.toFixed(2)}:${d.color}`).join('|'));
  }
  assert.ok(signatures.size >= 8, `新区域/道具应随种子成组变化，实际 ${signatures.size}/10 种不同`);
  // zoneHash varies across seeds (paving color variation seed source)
  assert.notEqual(zoneHash(0x51a7c0de, 0x4e4f5254), zoneHash(4024384143, 0x4e4f5254));
  // Old fixed late drops remain valid and independent from new zones
  const base = generateMap(0x51a7c0de);
  assert.equal(base.late.drops.length, 9);
  assert.equal(base.late.zones.length, 3);
});


test('楼间庭院：真实可吞树木与成对长椅、花盆，单机和好友房布局相同', () => {
  for (const seed of [11, 15, 23, 102, 1000, 1001, 4024384143]) {
    const map = generateMap(seed);
    assert.deepEqual(validateMap(map), []);
    const online = new Map(buildRoundLayout(seed).entities.map((d) => [d.id, d]));
    for (const b of BLOCKS) {
      if (map.blockThemes[b.id] === 'park') continue;
      const inside = map.entities.filter((d) => d.x >= b.x0 + 2.5 && d.x <= b.x1 - 2.5 && d.z >= b.z0 + 2.5 && d.z <= b.z1 - 2.5);
      const bench = inside.find((d) => d.variant === 'bench');
      const tree = inside.find((d) => d.kind === 'tree');
      assert.ok(bench && tree, `${seed} ${b.id} 缺庭院摆设`);
      const pot = inside.find((d) => d.variant === 'planter' && Math.abs(Math.hypot(bench.x - d.x, bench.z - d.z) - 1.65) < 1e-6);
      assert.ok(pot, `${seed} ${b.id} 长椅旁缺花盆`);
      for (const d of [bench, pot, tree]) {
        assert.ok(d.score > 0 && d.size <= (d.kind === 'tree' ? 1.15 : 0.92));
        const net = online.get(d.id);
        assert.ok(net && net.x === d.x && net.z === d.z && net.size === d.size && net.score === d.score);
      }
    }
  }
});


// ---------------------------------------------------------------------------
// 路尽头长花箱：每个长箱独立可吞实体（无静态替身 / 单机联机渲染一致）
// ---------------------------------------------------------------------------

function roadPlanterAt(layout: MapLayout, spec: (typeof ROAD_END_PLANTERS)[number]) {
  return layout.entities.find(
    (d) =>
      d.kind === 'prop' &&
      d.variant === 'planter_long' &&
      Math.abs(d.x - spec.x) < 1e-6 &&
      Math.abs(d.z - spec.z) < 1e-6,
  );
}

function roadPlanterApproach(spec: (typeof ROAD_END_PLANTERS)[number], distance: number) {
  if (!spec.alongX) {
    // Vertical rows at x=-68.5: approach perpendicular from the playable east side, moving -X.
    return { x: spec.x + distance, z: spec.z, moveX: -1, moveZ: 0 };
  }
  // Horizontal rows at z=±58.5: approach from inside the map, moving toward the row.
  if (spec.z > 0) return { x: spec.x, z: spec.z - distance, moveX: 0, moveZ: 1 };
  return { x: spec.x, z: spec.z + distance, moveX: 0, moveZ: -1 };
}

function planterNeighbors(layout: MapLayout, target: { id: string; x: number; z: number }) {
  return layout.entities.filter((d) => {
    if (d.id === target.id || d.kind !== 'prop' || d.variant !== 'planter_long') return false;
    const sameRow = Math.abs(d.x - target.x) < 1e-6 || Math.abs(d.z - target.z) < 1e-6;
    return sameRow && Math.hypot(d.x - target.x, d.z - target.z) <= 2.5;
  });
}

test('路尽头 30 个长花箱均为独立可吞 prop 实体：原位置/朝向/长度不变，门槛1.0/分值50/碰撞0.85，单机与联机布局一致，不进门禁/补给/刷新旧规则', () => {
  const seed = 0x51a7c0de;
  const map = generateMap(seed);
  assert.equal(ROAD_END_PLANTERS.length, 30);
  assert.equal(ROAD_END_PLANTER_SIZE, 1.0);
  assert.equal(ROAD_END_PLANTER_SCORE, 50);
  assert.equal(ROAD_END_PLANTER_SOLID_R, 0.85);
  assert.equal(ROAD_END_PLANTERS.filter((p) => p.alongX).length, 20);
  assert.equal(ROAD_END_PLANTERS.filter((p) => !p.alongX).length, 10);
  const planters = map.entities.filter((d) => d.kind === 'prop' && d.variant === 'planter_long');
  assert.equal(planters.length, 30, '30 个长箱必须是 30 个独立实体，而不是整排合并');
  assert.equal(new Set(planters.map((d) => d.id)).size, 30);
  assert.equal(new Set(planters.map((d) => `${d.x.toFixed(4)},${d.z.toFixed(4)}`)).size, 30);
  for (const spec of ROAD_END_PLANTERS) {
    const d = roadPlanterAt(map, spec);
    assert.ok(d, `缺少 (${spec.x},${spec.z}) 长花箱实体`);
    assert.equal(d!.kind, 'prop');
    assert.equal(d!.variant, 'planter_long');
    assert.equal(d!.routeId, undefined);
    assert.equal(d!.size, ROAD_END_PLANTER_SIZE);
    assert.equal(d!.score, ROAD_END_PLANTER_SCORE);
    assert.equal(d!.solidR, ROAD_END_PLANTER_SOLID_R);
    assert.ok(Math.abs(d!.rotY - spec.rotY) < 1e-9, `朝向不符 (${spec.x},${spec.z})`);
    assert.ok(Math.abs((d!.w ?? 0) - spec.length) < 1e-9, `长度不符 (${spec.x},${spec.z})`);
    assert.ok(Math.abs((d!.d ?? 0) - spec.thickness) < 1e-9, `宽度不符 (${spec.x},${spec.z})`);
    assert.equal(d!.baseY, surfaceY(spec.x, spec.z));
    assert.equal(isLowScorePropDef(d!), false, '长花箱不进入联机低分小物滚动补给池');
    assert.equal(isRenewableProp(d!), false, '长花箱不进入单机低分小物刷新池');
  }
  // 相邻长箱不重叠（碰撞中心间距 >= 两个 solidR 之和；同排矩形半长之和也不重叠，实际间距 2.0 / 2.1667）。
  for (let i = 0; i < planters.length; i++) {
    for (let j = i + 1; j < planters.length; j++) {
      const a = planters[i], b = planters[j];
      const dist = Math.hypot(a.x - b.x, a.z - b.z);
      assert.ok(dist >= a.solidR + b.solidR, `长花箱碰撞重叠 ${a.id}/${b.id} d=${dist}`);
      const sameRow = Math.abs(a.x - b.x) < 1e-6 || Math.abs(a.z - b.z) < 1e-6;
      if (sameRow && dist <= 2.5) {
        assert.ok(dist >= ((a.w ?? 0) + (b.w ?? 0)) / 2, `同排长箱位置重叠 ${a.id}/${b.id} d=${dist}`);
      }
    }
  }
  // 单机与联机（好友房适配）实体相同：不丢、不改尺寸，ID/位置/朝向一致。
  for (const s of [seed, 4242, 12345]) {
    const m = generateMap(s);
    const online = buildRoundLayout(s);
    assert.deepEqual(validateMap(m), [], `seed ${s} 地图校验应通过`);
    const local = m.entities.filter((d) => d.variant === 'planter_long');
    const net = online.entities.filter((d) => d.variant === 'planter_long');
    assert.equal(local.length, 30);
    assert.equal(net.length, 30);
    for (const d of local) {
      const od = net.find((x) => x.id === d.id);
      assert.ok(od, `联机布局缺少 ${d.id}`);
      assert.equal(od!.kind, d.kind);
      assert.equal(od!.variant, d.variant);
      assert.equal(od!.x, d.x);
      assert.equal(od!.z, d.z);
      assert.equal(od!.rotY, d.rotY);
      assert.equal(od!.size, d.size);
      assert.equal(od!.score, d.score);
      assert.equal(od!.solidR, d.solidR);
      assert.equal(od!.w, d.w);
      assert.equal(od!.d, d.d);
    }
  }
  // validateMap 能识别缺失、挪位、错误朝向/尺寸。
  const target = planters.find((d) => d.x === -68.5 && d.z === -1)!;
  assert.ok(target);
  assert.ok(validateMap(mutateEntity(map, target.id, { rotY: 0 })).some((i) => i.includes('rotation mismatch')));
  assert.ok(validateMap(mutateEntity(map, target.id, { size: 9 })).some((i) => i.includes('stats mismatch')));
  assert.ok(validateMap(mutateEntity(map, target.id, { x: target.x + 0.5 })).some((i) => i.includes('missing/duplicate')));
  const missing = { ...map, entities: map.entities.filter((d) => d.id !== target.id) };
  assert.ok(validateMap(missing).some((i) => i.includes('road-end planter count')));
});

test('单机真实布局移动输入：逐一可吞全部 30 个路尽头长花箱，吞一留邻，门槛=单箱尺寸 1.0、分值=50', () => {
  const seed = 0x51a7c0de;
  const layout = generateMap(seed);
  const sim = new Simulation('race', 'playing', { mapSeed: seed, rngSeed: 0x2468ace });
  const player = sim.state.holes.find((h) => h.isHuman)!;
  for (const h of sim.state.holes) if (h !== player) { h.alive = false; h.respawnAt = 9999; }
  Object.assign(player, { alive: true, respawnAt: 0, shieldUntil: 1e9, vx: 0, vz: 0, combo: 0, comboUntil: 0, score: 0 });
  let seq = 0;
  for (const spec of ROAD_END_PLANTERS) {
    // Independent trial per box on the same real round/layout: restore all boxes active.
    for (const d of layout.entities) {
      if (d.kind === 'prop' && d.variant === 'planter_long') {
        Object.assign(sim.state.entities[d.id], { active: true, respawnAt: 0 });
      }
    }
    const def = roadPlanterAt(layout, spec);
    assert.ok(def, `真实布局缺少 (${spec.x},${spec.z})`);
    const st = sim.state.entities[def!.id];
    assert.equal(st.active, true);
    const neighbors = planterNeighbors(layout, def!);
    const neighborBefore = neighbors.map((d) => ({ id: d.id, x: sim.state.entities[d.id].x, z: sim.state.entities[d.id].z, active: sim.state.entities[d.id].active }));
    assert.ok(neighbors.length >= 1, `长箱 ${def!.id} 应有同排相邻箱`);
    const approach = roadPlanterApproach(spec, 2.1);
    const beforeScore = player.score;
    const beforeR = 1.0;
    Object.assign(player, { x: approach.x, z: approach.z, r: beforeR, vx: 0, vz: 0, combo: 0, comboUntil: 0 });
    let targetEvent: Extract<import('../../src/game/sim/types').SimEvent, { type: 'eat' }> | null = null;
    const eatenThisMove: string[] = [];
    for (let i = 0; i < 90 && !targetEvent; i++) {
      const events = sim.step(1 / 60, { player: { seq: ++seq, moveX: approach.moveX, moveZ: approach.moveZ } });
      for (const ev of events) {
        if (ev.type !== 'eat') continue;
        eatenThisMove.push(ev.entityId);
        if (ev.entityId === def!.id) targetEvent = ev;
      }
    }
    assert.ok(targetEvent, `移动输入未能吞掉 ${def!.id} (${spec.x},${spec.z})`);
    assert.deepEqual(eatenThisMove, [def!.id], `吞 ${def!.id} 时不应误吞其他/相邻箱`);
    assert.equal(targetEvent!.holeId, player.id);
    assert.equal(targetEvent!.kind, 'prop');
    assert.equal(targetEvent!.variant, 'planter_long');
    assert.equal(targetEvent!.size, 1.0);
    assert.equal(targetEvent!.basePoints, 50);
    assert.equal(targetEvent!.points, 50);
    assert.equal(targetEvent!.multiplier, 1);
    assert.ok(Math.abs(targetEvent!.x - spec.x) < 1e-6 && Math.abs(targetEvent!.z - spec.z) < 1e-6);
    assert.equal(st.active, false, '被吞长箱状态应变为 inactive');
    assert.equal(player.score, beforeScore + targetEvent!.points, '吞食后分数按事件 points 增加');
    const expectedR = Math.min(5.45, Math.sqrt(beforeR * beforeR + growthArea(ROAD_END_PLANTER_SIZE)));
    assert.ok(Math.abs(player.r - expectedR) < 1e-6, `半径成长=${player.r} 期望 ${expectedR}`);
    for (const nb of neighborBefore) {
      const nst = sim.state.entities[nb.id];
      assert.equal(nst.active, true, `邻箱 ${nb.id} 必须留存`);
      assert.equal(nst.x, nb.x);
      assert.equal(nst.z, nb.z);
    }
  }
  assert.equal(sim.state.holes.filter((h) => h.isHuman).length, 1);

  // 门槛验证：单箱尺寸 1.0、分值 50；临界下方 0.99 不可吞，正好 1.0 与 1.35 可吞且只吞目标箱、不吞同排邻箱。
  const boundaryTargets = [
    // 四箱排 (x=-68.5, 宽 8，单箱长 1.78) 的中间箱，两侧各有邻箱。
    ROAD_END_PLANTERS.find((p) => Math.abs(p.x + 68.5) < 1e-6 && Math.abs(p.z + 1) < 1e-6)!,
    // 三箱排 (z=58.5, x=36, 宽 6.5，单箱长 1.85) 的最右箱。
    ROAD_END_PLANTERS.find((p) => p.z === 58.5 && p.x > 36)!,
  ];
  assert.ok(boundaryTargets.every(Boolean));
  const threeBoxDef = roadPlanterAt(layout, boundaryTargets[1])!;
  assert.ok(Math.abs((threeBoxDef.w ?? 0) - 1.85) < 1e-9, '三箱排最右箱长度应为 1.85');
  const sim2 = new Simulation('race', 'playing', { mapSeed: seed, rngSeed: 0x13579 });
  const p2 = sim2.state.holes.find((h) => h.isHuman)!;
  for (const h of sim2.state.holes) if (h !== p2) { h.alive = false; h.respawnAt = 9999; }
  const resetPlanters = () => {
    for (const d of layout.entities) {
      if (d.kind === 'prop' && d.variant === 'planter_long') {
        Object.assign(sim2.state.entities[d.id], { active: true, respawnAt: 0 });
      }
    }
  };
  for (const spec of boundaryTargets) {
    const def = roadPlanterAt(layout, spec)!;
    const adjacent = planterNeighbors(layout, def);
    assert.equal(adjacent.length, spec === boundaryTargets[0] ? 2 : 1);

    resetPlanters();
    Object.assign(p2, { alive: true, respawnAt: 0, shieldUntil: 1e9, x: spec.x, z: spec.z, r: 0.99, vx: 0, vz: 0, combo: 0, comboUntil: 0, score: 0 });
    for (let i = 0; i < 12; i++) {
      const evs = sim2.step(1 / 60, { player: { seq: ++seq, moveX: 0, moveZ: 0 } });
      assert.equal(evs.some((e) => e.type === 'eat' && e.variant === 'planter_long'), false, `半径 0.99 < 1.0 不应吞长花箱 (${spec.x},${spec.z})`);
    }
    assert.equal(sim2.state.entities[def.id].active, true);
    for (const nb of adjacent) assert.equal(sim2.state.entities[nb.id].active, true, `临界下方不得吞邻箱 ${nb.id}`);

    for (const r of [1.0, 1.35]) {
      resetPlanters();
      Object.assign(p2, { alive: true, respawnAt: 0, shieldUntil: 1e9, x: spec.x, z: spec.z, r, vx: 0, vz: 0, combo: 0, comboUntil: 0, score: 0 });
      const evAtThreshold = sim2.step(1 / 60, { player: { seq: ++seq, moveX: 0, moveZ: 0 } });
      const eatAtThreshold = evAtThreshold.filter((e): e is Extract<typeof e, { type: 'eat' }> => e.type === 'eat');
      assert.deepEqual(eatAtThreshold.map((e) => e.entityId), [def.id], `半径 ${r} 时仅吞目标箱 (${spec.x},${spec.z})`);
      assert.equal(eatAtThreshold[0].size, 1.0);
      assert.equal(eatAtThreshold[0].basePoints, 50);
      assert.equal(eatAtThreshold[0].points, 50);
      assert.equal(eatAtThreshold[0].multiplier, 1);
      assert.equal(p2.score, 50);
      assert.equal(sim2.state.entities[def.id].active, false);
      const expectedR = Math.min(5.45, Math.sqrt(r * r + growthArea(1.0)));
      assert.ok(Math.abs(p2.r - expectedR) < 1e-6, `半径 ${r} 吞食后成长=${p2.r} 期望 ${expectedR}`);
      for (const nb of adjacent) {
        const nst = sim2.state.entities[nb.id];
        assert.equal(nst.active, true, `半径 ${r} 吞食不得带走邻箱 ${nb.id}`);
        assert.equal(nst.x, nb.x);
        assert.equal(nst.z, nb.z);
      }
      for (let i = 0; i < 6; i++) {
        const later = sim2.step(1 / 60, { player: { seq: ++seq, moveX: 0, moveZ: 0 } });
        assert.equal(later.some((e) => e.type === 'eat' && e.variant === 'planter_long'), false, `半径 ${r} 吞食后中心重叠也不得继续吞邻箱`);
      }
      for (const nb of adjacent) assert.equal(sim2.state.entities[nb.id].active, true, `半径 ${r} 吞食后邻箱必须留存 ${nb.id}`);
    }
  }
});

test('联机真实布局移动输入：Match 中逐一可吞 30 个长花箱，门槛 1.0/分值 50，单箱事件/成长与邻箱留存正常', () => {
  const seed = 0x51a7c0de;
  const layout = buildRoundLayout(seed);
  const m = new Match({
    roomId: 'TESTRM',
    matchId: 'm_ROAD_PLANTER',
    seed,
    layout,
    seats: [testSeat('A'), testSeat('B')],
  });
  const a = m.seats[0];
  place(m, 1, 0, -40, { r: 0.92, alive: true, shieldUntil: 1e9, vx: 0, vz: 0 });
  // 初始全部 30 个长箱处于激活可互动态。
  for (const spec of ROAD_END_PLANTERS) {
    const def = roadPlanterAt(layout as unknown as MapLayout, spec);
    assert.ok(def);
    assert.equal(m.entities[def!.id]?.active, true);
  }
  let frame = 0;
  let eatenTotal = 0;
  for (const spec of ROAD_END_PLANTERS) {
    // Independent trial per box on the same real Match/layout: restore all boxes active.
    for (const d of layout.entities) {
      if (d.kind === 'prop' && d.variant === 'planter_long') {
        const s = m.entities[d.id];
        s.active = true;
        s.respawnAt = 0;
      }
    }
    const def = roadPlanterAt(layout as unknown as MapLayout, spec)!;
    const st = m.entities[def.id];
    assert.equal(st.active, true);
    const neighbors = planterNeighbors(layout as unknown as MapLayout, def);
    const neighborBefore = neighbors.map((d) => ({ id: d.id, x: m.entities[d.id].x, z: m.entities[d.id].z }));
    const approach = roadPlanterApproach(spec, 2.1);
    const beforeScore = a.score;
    const beforeR = 1.0;
    place(m, 0, approach.x, approach.z, { r: beforeR, alive: true, shieldUntil: 1e9, score: beforeScore, combo: 0, comboUntil: 0, vx: 0, vz: 0 });
    let targetEvent: Extract<import('../../shared/protocol').NetEvent, { type: 'eat' }> | null = null;
    const eatenThisMove: string[] = [];
    for (let i = 0; i < 8 && !targetEvent; i++) {
      const out = m.stepFrame(frame++, {
        A: { moveX: approach.moveX, moveZ: approach.moveZ },
        B: { moveX: 0, moveZ: 0 },
      });
      for (const ev of out.events) {
        if (ev.type !== 'eat') continue;
        eatenThisMove.push(ev.entityId);
        if (ev.entityId === def.id) targetEvent = ev;
      }
    }
    assert.ok(targetEvent, `联机移动输入未能吞掉 ${def.id} (${spec.x},${spec.z})`);
    assert.deepEqual(eatenThisMove, [def.id], `联机吞 ${def.id} 时不应误吞其他/相邻箱`);
    assert.equal(targetEvent!.holeId, a.playerId);
    assert.equal(targetEvent!.kind, 'prop');
    assert.equal(targetEvent!.variant, 'planter_long');
    assert.equal(targetEvent!.size, 1.0);
    assert.equal(targetEvent!.basePoints, 50);
    assert.equal(targetEvent!.points, 50);
    assert.equal(targetEvent!.multiplier, 1);
    assert.ok(Math.abs(targetEvent!.x - spec.x) < 1e-6 && Math.abs(targetEvent!.z - spec.z) < 1e-6);
    assert.equal(st.active, false);
    assert.equal(a.score, beforeScore + targetEvent!.points);
    const expectedR = Math.min(5.45, Math.sqrt(beforeR * beforeR + balancedGrowthArea(ROAD_END_PLANTER_SIZE, 'prop', beforeR)));
    assert.ok(Math.abs(a.r - expectedR) < 1e-6, `联机半径成长=${a.r} 期望 ${expectedR}`);
    for (const nb of neighborBefore) {
      const nst = m.entities[nb.id];
      assert.equal(nst.active, true, `联机邻箱 ${nb.id} 必须留存`);
      assert.equal(nst.x, nb.x);
      assert.equal(nst.z, nb.z);
    }
    eatenTotal += 1;
  }
  assert.equal(eatenTotal, 30);
  // 最后一轮吞食后：目标 inactive、同排邻箱仍 active、respawning 仍为 0（不进入滚动补给）。
  const lastSpec = ROAD_END_PLANTERS[ROAD_END_PLANTERS.length - 1];
  const lastDef = roadPlanterAt(layout as unknown as MapLayout, lastSpec)!;
  const lastNeighbors = planterNeighbors(layout as unknown as MapLayout, lastDef);
  assert.equal(m.entities[lastDef.id].active, false);
  assert.equal(m.entities[lastDef.id].respawnAt, 0);
  for (const nb of lastNeighbors) assert.equal(m.entities[nb.id].active, true);

  // 联机门槛验证：与单机同口径，临界下方 0.99 不可吞，正好 1.0 与 1.35 只吞目标箱（分值 50）并留存邻箱。
  const onlineRestorePlanters = () => {
    for (const d of layout.entities) {
      if (d.kind === 'prop' && d.variant === 'planter_long') {
        const s = m.entities[d.id];
        s.active = true;
        s.respawnAt = 0;
      }
    }
  };
  const onlineBoundaryTargets = [
    ROAD_END_PLANTERS.find((p) => Math.abs(p.x + 68.5) < 1e-6 && Math.abs(p.z + 1) < 1e-6)!,
    ROAD_END_PLANTERS.find((p) => p.z === 58.5 && p.x > 36)!,
  ];
  assert.ok(onlineBoundaryTargets.every(Boolean));
  const onlineThreeBoxDef = roadPlanterAt(layout as unknown as MapLayout, onlineBoundaryTargets[1])!;
  assert.ok(Math.abs((onlineThreeBoxDef.w ?? 0) - 1.85) < 1e-9, '联机三箱排最右箱长度应为 1.85');
  for (const spec of onlineBoundaryTargets) {
    const def = roadPlanterAt(layout as unknown as MapLayout, spec)!;
    const adjacent = planterNeighbors(layout as unknown as MapLayout, def);
    assert.equal(adjacent.length, spec === onlineBoundaryTargets[0] ? 2 : 1);
    const neighborBefore = adjacent.map((d) => ({ id: d.id, x: m.entities[d.id].x, z: m.entities[d.id].z }));
    onlineRestorePlanters();
    place(m, 0, spec.x, spec.z, { r: 0.99, alive: true, shieldUntil: 1e9, score: 0, combo: 0, comboUntil: 0, vx: 0, vz: 0 });
    for (let i = 0; i < 12; i++) {
      const out = m.stepFrame(frame++, { A: { moveX: 0, moveZ: 0 }, B: { moveX: 0, moveZ: 0 } });
      assert.equal(out.events.some((e) => e.type === 'eat' && e.variant === 'planter_long'), false, `联机半径 0.99 < 1.0 不应吞长花箱 (${spec.x},${spec.z})`);
    }
    assert.equal(m.entities[def.id].active, true);
    for (const nb of neighborBefore) assert.equal(m.entities[nb.id].active, true, `联机临界下方不得吞邻箱 ${nb.id}`);
    for (const r of [1.0, 1.35]) {
      onlineRestorePlanters();
      place(m, 0, spec.x, spec.z, { r, alive: true, shieldUntil: 1e9, score: 0, combo: 0, comboUntil: 0, vx: 0, vz: 0 });
      const out = m.stepFrame(frame++, { A: { moveX: 0, moveZ: 0 }, B: { moveX: 0, moveZ: 0 } });
      const eatEvents = out.events.filter((e): e is Extract<import('../../shared/protocol').NetEvent, { type: 'eat' }> => e.type === 'eat' && e.variant === 'planter_long');
      assert.deepEqual(eatEvents.map((e) => e.entityId), [def.id], `联机半径 ${r} 时仅吞目标箱 (${spec.x},${spec.z})`);
      assert.equal(eatEvents[0].size, 1.0);
      assert.equal(eatEvents[0].basePoints, 50);
      assert.equal(eatEvents[0].points, 50);
      assert.equal(eatEvents[0].multiplier, 1);
      assert.equal(a.score, 50);
      assert.equal(m.entities[def.id].active, false);
      const expectedR = Math.min(5.45, Math.sqrt(r * r + balancedGrowthArea(1.0, 'prop', r)));
      assert.ok(Math.abs(a.r - expectedR) < 1e-6, `联机半径 ${r} 成长=${a.r} 期望 ${expectedR}`);
      for (const nb of neighborBefore) {
        const nst = m.entities[nb.id];
        assert.equal(nst.active, true, `联机半径 ${r} 吞食不得带走邻箱 ${nb.id}`);
        assert.equal(nst.x, nb.x);
        assert.equal(nst.z, nb.z);
      }
      for (let i = 0; i < 6; i++) {
        const later = m.stepFrame(frame++, { A: { moveX: 0, moveZ: 0 }, B: { moveX: 0, moveZ: 0 } });
        assert.equal(later.events.some((e) => e.type === 'eat' && e.variant === 'planter_long'), false, `联机半径 ${r} 吞食后中心重叠也不得继续吞邻箱`);
      }
      for (const nb of neighborBefore) assert.equal(m.entities[nb.id].active, true, `联机半径 ${r} 吞食后邻箱必须留存 ${nb.id}`);
    }
  }
});
