// 地图生成校验回归：拾取物坐标必须有限且落在实际 PLAY_BOUNDS 内；合法种子不得回退。
import test from 'node:test';
import assert from 'node:assert/strict';
import { PLAY_BOUNDS } from '../../src/game/sim/layout';
import {
  FALLBACK_MAP_SEED,
  buildFallbackLayout,
  generateMap,
  validateMap,
} from '../../src/game/sim/mapgen';
import type { MapLayout } from '../../src/game/sim/types';

function withFirstPickup(layout: MapLayout, x: number, z: number): MapLayout {
  return {
    ...layout,
    pickups: layout.pickups.map((p, i) => (i === 0 ? { ...p, x, z } : p)),
  };
}

function pickupBadPosIssues(layout: MapLayout): string[] {
  return validateMap(layout).filter((issue) => issue.includes('bad pos'));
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
    assert.deepEqual(validateMap(layout), [], `seed ${seed} 应通过全部布局校验`);
    assert.ok(layout.attempts >= 1 && layout.attempts <= 24, `seed ${seed} attempts=${layout.attempts}`);
    assert.equal(layout.pickups.length, 8, `seed ${seed} 拾取物数量`);
    for (const p of layout.pickups) {
      assert.ok(Number.isFinite(p.x) && Number.isFinite(p.z), `seed ${seed} ${p.id} 坐标必须有限`);
      assert.ok(p.x >= PLAY_BOUNDS.minX && p.x <= PLAY_BOUNDS.maxX, `seed ${seed} ${p.id} x 越界`);
      assert.ok(p.z >= PLAY_BOUNDS.minZ && p.z <= PLAY_BOUNDS.maxZ, `seed ${seed} ${p.id} z 越界`);
    }
  }

  assert.deepEqual(validateMap(buildFallbackLayout(0x1234)), [], '兜底布局本身仍应通过校验');
});
