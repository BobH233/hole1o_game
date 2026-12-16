// 建筑/高塔成长曲线专属回归：
// - 单机 growthArea：小件（<=1.9）保持原始 1.68 幂曲线；size>1.9 单调递增，不再随尺寸递减；
// - 好友房 balancedGrowthArea：吃楼系数高于旧 0.16；普通建筑/小件在 r>4.35 随半径平滑衰减，
//   真正高塔（tall，size>=4.35）保持丰厚成长且不衰减；
// - pond 等 >1.9 大 prop 不得误用小件追赶加成，修复 2.15 池塘高于 2.35 楼的倒挂；
// - 新中档楼 renewal_terrace（building，2.35~3.35）与高塔 renewal_tower（tall，4.35~5.1）门槛/成长；
// - 单机与好友房真实引擎按公式成长并受 MAX_RADIUS 封顶。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FIXED_DT,
  GROWTH_COEF,
  GROWTH_DIMINISH_POWER,
  GROWTH_DIMINISH_START,
  GROWTH_POWER,
  MAX_RADIUS,
  growthArea,
} from '../../src/game/sim/constants';
import { Simulation } from '../../src/game/sim/simulation';
import { NET_START_RADIUS } from '../../shared/protocol';
import type { EntityKind } from '../../shared/protocol';
import { balancedGrowthArea, highRadiusGrowthScale, MP_BALANCE } from '../src/balance';
import { eventsOfType, makeEntity, place, testLayout, testMatch } from './helpers';

const EPS = 1e-9;

// 新重建建筑的尺寸范围（与 src/game/sim/rebuilding.ts 的对外约定一致；这里按显式规格测试）。
const TERRACE_SIZES = [2.35, 2.85, 3.35];
const TOWER_SIZES = [4.35, 4.7, 5.1];

test('单机 growthArea：小件尺寸保持原始开局曲线（<=1.9 精确不变且连续）', () => {
  // 街头小件（0.3 锥桶/0.8 摊位伞/1.2 车/1.45 长花箱/1.55 餐车/1.9 阈值）沿用原始幂曲线。
  for (const size of [0.3, 0.38, 0.55, 0.8, 0.92, 1.05, 1.15, 1.2, 1.45, 1.55, 1.9]) {
    const expected = GROWTH_COEF * Math.pow(size, GROWTH_POWER);
    assert.ok(Math.abs(growthArea(size) - expected) <= 1e-12, `size=${size} 开局小件成长应保持不变`);
  }
  assert.equal(GROWTH_DIMINISH_START, 1.9);
  // 阈值处连续：左右极限一致（不含跳变，不会出现“刚过 1.9 收益突变”）。
  const at = growthArea(GROWTH_DIMINISH_START);
  const below = growthArea(GROWTH_DIMINISH_START - 1e-6);
  const above = growthArea(GROWTH_DIMINISH_START + 1e-6);
  assert.ok(Math.abs(below - at) < 1e-5 && Math.abs(above - at) < 1e-5, '1.9 阈值成长应连续');
});

test('单机 growthArea：size>1.9 全程严格递增，大楼/高塔不再低于小屋（旧 -0.22 幂已修复）', () => {
  // 旧的 GROWTH_DIMINISH_POWER=1.9 会让有效幂 1.68-1.9=-0.22 为负：3.3 的成长反而低于 1.9。
  assert.ok(
    GROWTH_DIMINISH_POWER < GROWTH_POWER,
    `后期有效幂 GROWTH_POWER-GROWTH_DIMINISH_POWER=${GROWTH_POWER - GROWTH_DIMINISH_POWER} 必须为正`,
  );
  assert.ok(GROWTH_POWER - GROWTH_DIMINISH_POWER > 0.5, '后期有效幂应保持明显正增长');

  let prevSize = 1.0;
  let prevArea = growthArea(prevSize);
  for (let size = 1.05; size <= MAX_RADIUS + 0.6; size += 0.05) {
    const area = growthArea(size);
    assert.ok(Number.isFinite(area) && area > 0, `size=${size.toFixed(2)} 成长必须有限且为正`);
    assert.ok(area > prevArea + EPS, `size=${size.toFixed(2)} 成长应严格大于 size=${prevSize.toFixed(2)}`);
    prevSize = size;
    prevArea = area;
  }

  // 建筑档位单调：小屋 < 商店 < 大 L 楼 < 地标 < 高塔下限 < 高塔上限。
  const ladder: Array<[string, number]> = [
    ['house', 2.35],
    ['shop', 2.88],
    ['large', 3.3],
    ['tall', 3.75],
    ['landmark', 4.1],
    ['tower_min', 4.35],
    ['tower_max', 5.1],
  ];
  for (let i = 1; i < ladder.length; i++) {
    const [prevName, prevValue] = ladder[i - 1];
    const [name, value] = ladder[i];
    assert.ok(
      growthArea(value) > growthArea(prevValue) + EPS,
      `${name}(${value}) 成长应高于 ${prevName}(${prevValue})`,
    );
  }
  // 吞楼有更明显成长，但后期不失控：最大高塔成长约为阈值 1.9 的 2~4 倍，单次吞塔不足以直接封顶。
  const ratio = growthArea(5.1) / growthArea(1.9);
  assert.ok(ratio > 1.5 && ratio < 4, `高塔/阈值成长倍率应在合理区间，实际 ${ratio.toFixed(3)}`);
  assert.ok(growthArea(5.1) < MAX_RADIUS * MAX_RADIUS, '单次高塔成长不应超过整段半径上限所需面积');
});

test('好友房 balancedGrowthArea：吃楼系数高于旧 0.16；高距普通建筑/小物平滑衰减，真正高塔保持丰厚', () => {
  const factor = MP_BALANCE.buildingGrowthFactor;
  assert.ok(factor > 0.16, `吃楼系数应高于旧值 0.16，实际 ${factor}`);
  assert.ok(factor <= 0.75 && factor < 1, '吃楼成长仍应低于单机基础，避免无限滚大');
  assert.ok(MP_BALANCE.ordinaryHighRadiusMinFactor > 0 && MP_BALANCE.ordinaryHighRadiusMinFactor < 1);
  assert.equal(MP_BALANCE.towerGrowthMinSize, 4.35);

  // 高半径衰减曲线：<=4.35 恒为 1；之后严格平滑递减到 minFactor，无硬切跳变。
  const minFactor = MP_BALANCE.ordinaryHighRadiusMinFactor;
  assert.equal(highRadiusGrowthScale(MP_BALANCE.highRadiusDecayStart, minFactor), 1);
  assert.ok(Math.abs(highRadiusGrowthScale(MP_BALANCE.highRadiusDecayEnd, minFactor) - minFactor) < 1e-12);
  assert.ok(Math.abs(highRadiusGrowthScale(MAX_RADIUS, minFactor) - minFactor) < 1e-12);
  const nearStart = highRadiusGrowthScale(MP_BALANCE.highRadiusDecayStart + 1e-4, minFactor);
  assert.ok(Math.abs(nearStart - 1) < 1e-6, '4.35 边界应连续，不出现硬切');
  let prevScale = 1;
  for (let r = 4.35; r <= MAX_RADIUS + 1e-9; r += 0.05) {
    const scale = highRadiusGrowthScale(r, minFactor);
    assert.ok(scale <= prevScale + 1e-12 && scale >= minFactor - 1e-12, `r=${r.toFixed(2)} 衰减应单调且不低于下限`);
    prevScale = scale;
  }

  // 真正高塔（tall，size>=4.35）保持丰厚成长：任意半径均 × factor，不随半径衰减。
  for (const size of TOWER_SIZES) {
    for (const kind of ['tall'] as const) {
      for (const r of [NET_START_RADIUS, 4.1, 4.35, 5.1, 5.45]) {
        const expected = growthArea(size) * factor;
        assert.ok(Math.abs(balancedGrowthArea(size, kind, r) - expected) <= 1e-12, `高塔 ${size}@${r} 应保持不衰减`);
        assert.ok(balancedGrowthArea(size, kind, r) < growthArea(size));
      }
    }
  }

  // 普通建筑/地标（含重建中档楼 building 2.35~3.35、旧 tall<4.35 尺寸）：r<=4.35 为 ×factor，高半径再乘衰减。
  for (const size of [...TERRACE_SIZES, 3.75, 4.1]) {
    for (const kind of ['house', 'building', 'landmark', ...(size < 4.35 ? ['tall'] as const : [])] as EntityKind[]) {
      for (const r of [NET_START_RADIUS, 2.35, 2.85, 3.35, 4.35, 5.1, 5.45]) {
        const expected = growthArea(size) * factor * highRadiusGrowthScale(r, minFactor);
        assert.ok(Math.abs(balancedGrowthArea(size, kind, r) - expected) <= 1e-12, `${kind}/${size}@${r} 应走普通建筑曲线`);
        assert.ok(balancedGrowthArea(size, kind, r) < growthArea(size));
      }
      assert.ok(
        balancedGrowthArea(size, kind, 5.45) < balancedGrowthArea(size, kind, 4.35) * 0.2,
        `${kind}/${size} 在 r>4.35 后应明显减弱`,
      );
    }
  }
  // 高塔成长严格高于同条件普通建筑/中档楼，且高半径下优势扩大。
  assert.ok(balancedGrowthArea(5.1, 'tall', 5.1) > balancedGrowthArea(4.35, 'tall', 5.1));
  assert.ok(balancedGrowthArea(4.35, 'tall', 4.35) > balancedGrowthArea(3.35, 'building', 4.35));
  assert.ok(
    balancedGrowthArea(5.1, 'tall', 5.45) > balancedGrowthArea(3.3, 'building', 5.45) * 5,
    '高半径时真正高塔应远高于普通建筑收益',
  );
  assert.ok(
    balancedGrowthArea(5.1, 'tall', 5.1) > growthArea(2.35) * 0.16 * 4,
    '吞塔相对旧版吃楼成长应有明显体感提升',
  );

  // 普通小物：低半径追赶保持不变；r>4.35 后同样平滑衰减。
  for (const kind of ['ped', 'prop', 'tree', 'car'] as const) {
    const base = growthArea(0.8);
    assert.ok(Math.abs(balancedGrowthArea(0.8, kind, NET_START_RADIUS) - base * MP_BALANCE.smallGrowthBoostMax) < 1e-9);
    assert.ok(Math.abs(balancedGrowthArea(0.8, kind, MP_BALANCE.smallGrowthBoostEndRadius) - base) < 1e-9);
    const hi = balancedGrowthArea(0.8, kind, 5.45);
    assert.ok(hi > 0 && hi < base * minFactor + 1e-9, '高半径小物成长应平滑减弱');
  }

  // >1.9 大 prop（pond 2.15）不得误用小件追赶；同等可吞条件下 2.35 楼收益高于 2.15 池塘，消除倒挂。
  for (const r of [2.15, 2.35, 2.85, 3.5, 4.35, 5.1, 5.45]) {
    const pond = balancedGrowthArea(2.15, 'prop', r);
    const house = balancedGrowthArea(2.35, 'house', r);
    const expectedPond = growthArea(2.15) * factor * highRadiusGrowthScale(r, minFactor);
    assert.ok(Math.abs(pond - expectedPond) <= 1e-12, `pond@${r} 应按大件曲线而非小件追赶`);
    assert.ok(house > pond, `同等条件 house(2.35)@${r} 应高于 pond(2.15)`);
  }
  // 其他 >1.9 的非建筑大件也统一按大件曲线处理。
  for (const kind of ['prop', 'car', 'tree', 'ped'] as const) {
    const expected = growthArea(2.15) * factor * highRadiusGrowthScale(5.1, minFactor);
    assert.ok(Math.abs(balancedGrowthArea(2.15, kind, 5.1) - expected) <= 1e-12);
  }
});

test('单机真实 Simulation：建筑按 growthArea 成长，高塔级面积有效，半径封顶 5.45', () => {
  const seed = 0x51a7c0de;
  const sim = new Simulation('race', 'playing', { mapSeed: seed, rngSeed: 0x2468ace });
  const player = sim.state.holes.find((h) => h.isHuman)!;
  for (const h of sim.state.holes) {
    if (h === player) continue;
    h.alive = false;
    h.respawnAt = 999999;
    if (h.ai) h.ai.thinkAt = 999999;
  }
  Object.assign(player, {
    alive: true,
    respawnAt: 0,
    shieldUntil: 1e9,
    vx: 0,
    vz: 0,
    combo: 0,
    comboUntil: 0,
    score: 0,
  });
  // 选一栋真实普通建筑（非重建定义）验证引擎确实调用 growthArea。
  const def = sim.layout.entities.find(
    (d) => !d.id.startsWith('rebuild_') && (d.kind === 'house' || d.kind === 'building' || d.kind === 'tall') && d.size > GROWTH_DIMINISH_START,
  );
  assert.ok(def, '真实地图应包含尺寸 > 1.9 的普通建筑');
  const beforeR = def!.size;
  Object.assign(player, { x: def!.x, z: def!.z, r: beforeR });
  const events = sim.step(FIXED_DT, { player: { seq: 1, moveX: 0, moveZ: 0 } });
  const eat = events.find((e) => e.type === 'eat' && e.entityId === def!.id);
  assert.ok(eat, `应吞掉真实建筑 ${def!.id}`);
  const expected = Math.min(MAX_RADIUS, Math.sqrt(beforeR * beforeR + growthArea(def!.size)));
  assert.ok(Math.abs(player.r - expected) < 1e-9, `单机建筑成长 ${player.r} 应≈${expected}`);

  // 半径封顶：接近上限时吞最大建筑仍钳制到 MAX_RADIUS。
  const largest = sim.layout.entities
    .filter((d) => !d.id.startsWith('rebuild_') && ['house', 'building', 'tall', 'landmark'].includes(d.kind))
    .sort((a, b) => b.size - a.size)[0];
  assert.ok(largest, '真实地图应有建筑可吞');
  for (const d of sim.layout.entities) {
    if (d.id === largest!.id) continue;
    const st = sim.state.entities[d.id];
    if (st) st.active = false;
  }
  sim.state.entities[largest!.id].active = true;
  Object.assign(player, { x: largest!.x, z: largest!.z, r: MAX_RADIUS - 0.01, alive: true });
  sim.step(FIXED_DT, { player: { seq: 2, moveX: 0, moveZ: 0 } });
  assert.equal(player.r, MAX_RADIUS, '单机半径必须封顶 MAX_RADIUS');
});

test('好友房真实 Match：中档楼/高塔按公式成长、高距普通楼衰减、高塔不衰减、受封顶，小件节奏一致', () => {
  const factor = MP_BALANCE.buildingGrowthFactor;
  const minFactor = MP_BALANCE.ordinaryHighRadiusMinFactor;

  // 1) 中档楼（building / renewal_terrace 尺寸 3.35，r=3.4<=4.35 不衰减）。
  {
    const layout = testLayout({
      entities: [makeEntity({ id: 'renewal_terrace_a', kind: 'building', variant: 'renewal_terrace', x: 0, z: 0, size: 3.35, score: 420 })],
    });
    const m = testMatch({ ids: ['A', 'B'], layout });
    place(m, 0, 0, 0, { r: 3.4, shieldUntil: 1e9 });
    place(m, 1, 50, -40, { r: 0.92, shieldUntil: 1e9 });
    const out = m.stepFrame(0);
    const eats = eventsOfType(out.events, 'eat');
    assert.equal(eats.length, 1);
    assert.equal(eats[0].entityId, 'renewal_terrace_a');
    const expected = Math.sqrt(3.4 * 3.4 + growthArea(3.35) * factor);
    assert.ok(Math.abs(m.seats[0].r - expected) < 1e-9, `中档楼成长 ${m.seats[0].r} 应≈${expected}`);
    assert.ok(m.seats[0].r < Math.sqrt(3.4 * 3.4 + growthArea(3.35)), '联机吃楼仍低于单机基础');
  }

  // 2) 高塔（tall / renewal_tower 尺寸 5.1，r=5.1 高半径仍不衰减）：达到门槛后可吞、成长显著高于旧版且不直接封顶。
  {
    const layout = testLayout({
      entities: [makeEntity({ id: 'renewal_tower_a', kind: 'tall', variant: 'renewal_tower', x: 0, z: 0, size: 5.1, score: 880 })],
    });
    const m = testMatch({ ids: ['A', 'B'], layout });
    place(m, 0, 0, 0, { r: 5.1, shieldUntil: 1e9 });
    place(m, 1, 50, -40, { r: 0.92, shieldUntil: 1e9 });
    const out = m.stepFrame(0);
    assert.equal(eventsOfType(out.events, 'eat').length, 1);
    const area = growthArea(5.1) * factor;
    const expected = Math.sqrt(5.1 * 5.1 + area);
    assert.ok(Math.abs(m.seats[0].r - expected) < 1e-9, `高塔成长 ${m.seats[0].r} 应≈${expected}`);
    assert.ok(expected < MAX_RADIUS, '满门槛吞高塔不应直接顶到 5.45 上限');
    assert.ok(area > growthArea(2.35) * 0.16 * 4, '高塔成长相对旧版吃楼系数应有明显提升');
  }

  // 3) 高半径普通建筑（house 3.3 @ r=5.1）按衰减后公式成长，明显低于同条件高塔。
  {
    const layout = testLayout({
      entities: [makeEntity({ id: 'house_high', kind: 'house', x: 0, z: 0, size: 3.3, score: 260 })],
    });
    const m = testMatch({ ids: ['A', 'B'], layout });
    place(m, 0, 0, 0, { r: 5.1, shieldUntil: 1e9 });
    place(m, 1, 50, -40, { r: 0.92, shieldUntil: 1e9 });
    const out = m.stepFrame(0);
    assert.equal(eventsOfType(out.events, 'eat').length, 1);
    const area = growthArea(3.3) * factor * highRadiusGrowthScale(5.1, minFactor);
    const expected = Math.sqrt(5.1 * 5.1 + area);
    assert.ok(Math.abs(m.seats[0].r - expected) < 1e-9, `高半径普通建筑成长 ${m.seats[0].r} 应≈${expected}`);
    assert.ok(area < growthArea(5.1) * factor * 0.3, '高半径普通建筑收益应明显低于高塔');
  }

  // 4) pond（prop 2.15）不得吃小件低半径追赶：r=2.15 时成长=growthArea(2.15)*factor，低于 house 2.35。
  {
    const layout = testLayout({
      entities: [makeEntity({ id: 'pond_high', kind: 'prop', variant: 'pond', x: 0, z: 0, size: 2.15, score: 180 })],
    });
    const m = testMatch({ ids: ['A', 'B'], layout });
    place(m, 0, 0, 0, { r: 2.15, shieldUntil: 1e9 });
    place(m, 1, 50, -40, { r: 0.92, shieldUntil: 1e9 });
    const out = m.stepFrame(0);
    assert.equal(eventsOfType(out.events, 'eat').length, 1);
    const pondArea = growthArea(2.15) * factor;
    const houseArea = balancedGrowthArea(2.35, 'house', 2.15);
    assert.ok(pondArea < houseArea, '2.15 池塘成长应低于 2.35 楼');
    const expected = Math.sqrt(2.15 * 2.15 + pondArea);
    assert.ok(Math.abs(m.seats[0].r - expected) < 1e-9, '联机池塘不误吃小件追赶');
  }

  // 5) 半径封顶：接近上限时吞高塔钳制到 MAX_RADIUS。
  {
    const layout = testLayout({
      entities: [makeEntity({ id: 'renewal_tower_cap', kind: 'tall', variant: 'renewal_tower', x: 0, z: 0, size: 4.35, score: 800 })],
    });
    const m = testMatch({ ids: ['A', 'B'], layout });
    place(m, 0, 0, 0, { r: MAX_RADIUS - 0.01, shieldUntil: 1e9 });
    place(m, 1, 50, -40, { r: 0.92, shieldUntil: 1e9 });
    const out = m.stepFrame(0);
    assert.equal(eventsOfType(out.events, 'eat').length, 1);
    assert.equal(m.seats[0].r, MAX_RADIUS, '联机半径必须封顶 5.45');
  }

  // 6) 小件开局节奏保留：初始半径吃 size=0.8 小件仍乘峰值 2.05，r>=2.85 恢复单机基础。
  {
    const layout = testLayout({
      entities: [makeEntity({ id: 'small_open', kind: 'prop', x: 0, z: 0, size: 0.8, score: 20 })],
    });
    const m = testMatch({ ids: ['A', 'B'], layout });
    place(m, 0, 0, 0, { r: NET_START_RADIUS, shieldUntil: 1e9 });
    place(m, 1, 50, -40, { r: 0.92, shieldUntil: 1e9 });
    m.stepFrame(0);
    const expected = Math.sqrt(NET_START_RADIUS * NET_START_RADIUS + growthArea(0.8) * MP_BALANCE.smallGrowthBoostMax);
    assert.ok(Math.abs(m.seats[0].r - expected) < 1e-9, '联机开局小件仍保留低半径加成');
  }
});
