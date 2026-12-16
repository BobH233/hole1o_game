// 独立小物件回归：动态枚举真实多种子地图的全部 prop 实体（单机真实 Simulation 与
// 好友房真实 Match），逐件验证独立 id/状态、吞食门槛与距离、可达隔离触发、邻居不被
// 越界连吞；并对市场果箱、连续锥桶、路端长花箱、海滩小物等密集组做带方向接近、
// 侧吃与同帧多件覆盖，逐件核对事件归属、连击/总得分、成长、状态及联机 delta 落地。
//
// 测试保持轻量：每个种子只生成一次地图/布局；逐实体试验复用同一 Simulation/Match
// （不按实体重建地图），并固定开局时间、关闭 AI/拾取物/补给/非目标实体等干扰源。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMBO_WINDOW_FRAMES,
  EAT_RATIO,
  LAST_FRAME,
  MAX_RADIUS,
  applyDelta,
  createViewFromFull,
  type Bounds,
  type EntityDef,
  type MatchView,
  type NetEvent,
  type RoundLayout,
} from '../../shared/protocol';
import {
  COMBO_WINDOW,
  FIXED_DT,
  growthArea,
  scoreMultiplier,
} from '../../src/game/sim/constants';
import { PLAY_BOUNDS } from '../../src/game/sim/layout';
import { Simulation } from '../../src/game/sim/simulation';
import type { SimEvent } from '../../src/game/sim/types';
import { buildRoundLayout } from '../src/layout';
import { Match } from '../src/match';
import { balancedGrowthArea } from '../src/balance';
import { testSeat } from './helpers';

type EatSimEvent = Extract<SimEvent, { type: 'eat' }>;
type EatNetEvent = Extract<NetEvent, { type: 'eat' }>;

const EPS = 1e-9;
const SINGLE_RNG_SEED = 0x13572468;
/** 逐实体复用同一 Match 时保持帧号 <= 1500，避开 1700 金箱预告 / 1800 金箱落地。 */
const ONLINE_TRIAL_FRAME_CAP = 1500;
const SEEDS = [0x51a7c0de, 4024384143, 12345, 4242] as const;
const DENSE_SEEDS = [0x51a7c0de, 4024384143] as const;

function dist(ax: number, az: number, bx: number, bz: number): number {
  return Math.hypot(ax - bx, az - bz);
}

/** 真实吞食距离：洞半径 + 目标尺寸 * 0.28（单机/联机一致）。 */
function eatReach(holeR: number, def: { size: number }): number {
  return holeR + def.size * 0.28;
}

/** 真实吞食门槛：size <= holeR * EAT_RATIO。 */
function eatable(holeR: number, def: { size: number }): boolean {
  return def.size <= holeR * EAT_RATIO + EPS;
}

function inBounds(b: Bounds, x: number, z: number, margin = 0.01): boolean {
  return x >= b.minX + margin && x <= b.maxX - margin && z >= b.minZ + margin && z <= b.maxZ - margin;
}

function expectedEaten(
  props: readonly EntityDef[],
  x: number,
  z: number,
  holeR: number,
): EntityDef[] {
  return props.filter(
    (def) => eatable(holeR, def) && dist(x, z, def.x, def.z) <= eatReach(holeR, def) + EPS,
  );
}

/**
 * 在真实地图上为指定 prop 找"只覆盖它自己"的站位：
 * 以该件真实门槛（r = size）为准，位置在某件真实可吞范围内的其他 prop 均视为会同时被吞。
 * 同时校验单机同帧吞掉目标后立即成长所得的新半径：即使新半径下也不得把邻居纳入范围，
 * 避免把"靠成长顺带连吞邻居"误判成独立触发。搜索覆盖真实 360°，并优先选离邻居最远的站位。
 */
function findIsolatedWitness(
  target: EntityDef,
  allProps: readonly EntityDef[],
  holeR: number,
  bounds: Bounds,
  opts: { minFrac?: number; maxFrac?: number; angleSteps?: number } = {},
): { x: number; z: number } | null {
  const reachSelf = eatReach(holeR, target);
  const rAfterTarget = Math.min(MAX_RADIUS, Math.sqrt(holeR * holeR + growthArea(target.size)));
  const minFrac = opts.minFrac ?? 0;
  const maxFrac = opts.maxFrac ?? 0.999;
  const angleSteps = opts.angleSteps ?? 64;
  // 预先按目标位置筛选真正可能从见证点够到的邻居，避免逐角度扫全图。
  const relevant = allProps.filter(
    (def) =>
      def.id === target.id ||
      dist(def.x, def.z, target.x, target.z) <= Math.max(reachSelf, eatReach(rAfterTarget, target)) + eatReach(rAfterTarget, def) + 0.01,
  );
  const fracs = [0.999, 0.98, 0.94, 0.88, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2, 0.1, 0]
    .filter((f) => f <= maxFrac + EPS && f >= minFrac - EPS);
  let best: { x: number; z: number; margin: number } | null = null;
  for (let ai = 0; ai < angleSteps; ai++) {
    const a = (ai * Math.PI * 2) / angleSteps;
    const dx = Math.cos(a);
    const dz = Math.sin(a);
    for (const frac of fracs) {
      const x = target.x + dx * reachSelf * frac;
      const z = target.z + dz * reachSelf * frac;
      if (!inBounds(bounds, x, z, 0.005)) continue;
      const hit = expectedEaten(relevant, x, z, holeR);
      if (hit.length !== 1 || hit[0].id !== target.id) continue;
      const hitAfterGrowth = expectedEaten(relevant, x, z, rAfterTarget);
      if (hitAfterGrowth.length !== 1 || hitAfterGrowth[0].id !== target.id) continue;
      let margin = Infinity;
      for (const o of relevant) {
        if (o.id === target.id || !eatable(rAfterTarget, o)) continue;
        margin = Math.min(margin, dist(x, z, o.x, o.z) - eatReach(rAfterTarget, o));
      }
      if (!best || margin > best.margin + 1e-9) best = { x, z, margin };
    }
  }
  return best ? { x: best.x, z: best.z } : null;
}

/** 为距离边界试探选择一条在边界内、且目标自身内/外两点都合法的方向。 */
function findReachProbe(
  target: EntityDef,
  holeR: number,
  bounds: Bounds,
): { farX: number; farZ: number; nearX: number; nearZ: number; dirX: number; dirZ: number } {
  const reach = eatReach(holeR, target);
  const farD = reach + 0.01;
  const nearD = Math.max(0, reach - 0.005);
  for (let ai = 0; ai < 32; ai++) {
    const a = (ai * Math.PI * 2) / 32;
    const dx = Math.cos(a);
    const dz = Math.sin(a);
    const farX = target.x + dx * farD;
    const farZ = target.z + dz * farD;
    const nearX = target.x + dx * nearD;
    const nearZ = target.z + dz * nearD;
    if (inBounds(bounds, farX, farZ, 0.005) && inBounds(bounds, nearX, nearZ, 0.005)) {
      return { farX, farZ, nearX, nearZ, dirX: dx, dirZ: dz };
    }
  }
  throw new Error(`无法为 ${target.id} 找到边界内的吞食距离探针`);
}

function assertPropDefsAndInitialState(
  layoutLabel: string,
  entities: readonly EntityDef[],
  stateOf: (id: string) => { id?: string; active?: boolean; x: number; z: number; respawnAt: number } | undefined,
  bounds: Bounds,
): EntityDef[] {
  const ids = new Set<string>();
  for (const def of entities) {
    assert.equal(ids.has(def.id), false, `${layoutLabel}: 重复实体 id ${def.id}`);
    ids.add(def.id);
  }
  const props = entities.filter((d) => d.kind === 'prop');
  assert.ok(props.length > 0, `${layoutLabel}: 必须存在 prop 实体`);
  for (const def of props) {
    assert.ok(def.id.length > 0 && def.variant.length > 0, `${layoutLabel}: prop ${def.id} 缺少 id/variant`);
    assert.equal(def.routeId, undefined, `${layoutLabel}: ${def.id} 必须是静态 prop`);
    assert.ok(Number.isFinite(def.x) && Number.isFinite(def.z), `${layoutLabel}: ${def.id} 坐标必须有限`);
    assert.ok(Number.isFinite(def.size) && def.size > 0, `${layoutLabel}: ${def.id} size 必须为正`);
    assert.ok(Number.isFinite(def.score) && def.score > 0, `${layoutLabel}: ${def.id} score 必须为正`);
    assert.ok(inBounds(bounds, def.x, def.z, 0), `${layoutLabel}: ${def.id} 必须位于可玩边界内`);
    const st = stateOf(def.id);
    assert.ok(st, `${layoutLabel}: ${def.id} 必须拥有独立运行时状态`);
    assert.equal(st!.id, def.id, `${layoutLabel}: ${def.id} 状态 id 必须对应自身`);
    assert.equal(st!.active, true, `${layoutLabel}: ${def.id} 开局应为 active`);
    assert.equal(st!.x, def.x, `${layoutLabel}: ${def.id} 开局 x 应为原坐标`);
    assert.equal(st!.z, def.z, `${layoutLabel}: ${def.id} 开局 z 应为原坐标`);
    assert.equal(st!.respawnAt, 0, `${layoutLabel}: ${def.id} 开局 respawnAt 应为 0`);
  }
  return props;
}

// ---------------------------------------------------------------------------
// 单机工具
// ---------------------------------------------------------------------------

function singlePlayer(sim: Simulation) {
  const p = sim.state.holes.find((h) => h.isHuman);
  assert.ok(p, '单机玩家洞必须存在');
  return p;
}

function neutralizeSingleAI(sim: Simulation): void {
  for (const h of sim.state.holes) {
    if (h.isHuman) continue;
    h.alive = false;
    h.respawnAt = 99999;
    h.vx = 0;
    h.vz = 0;
    h.ai = undefined;
  }
}

/** 固定开局：只激活指定 props，关闭 AI/拾取/非目标/金潮/空投并重置玩家与时钟。 */
function resetSingleTrial(
  sim: Simulation,
  activeProps: readonly EntityDef[],
  player: { x: number; z: number; r: number },
  bounds: Bounds,
): void {
  const activeIds = new Set(activeProps.map((d) => d.id));
  for (const def of sim.layout.entities) {
    const st = sim.state.entities[def.id];
    assert.ok(st, `单机缺少实体状态 ${def.id}`);
    if (activeIds.has(def.id)) {
      st.active = true;
      st.x = def.x;
      st.z = def.z;
      st.rotY = def.rotY;
      st.respawnAt = 0;
      st.grabbed = false;
      st.bumpAt = 0;
    } else {
      st.active = false;
      st.respawnAt = Infinity;
      st.grabbed = false;
      st.bumpAt = 0;
    }
  }
  for (const ps of Object.values(sim.state.pickups)) {
    ps.active = false;
    ps.respawnAt = Infinity;
  }
  neutralizeSingleAI(sim);
  const s = sim.state;
  s.now = 0;
  s.timeLeft = s.duration;
  s.phase = 'playing';
  s.goldRushActive = false;
  s.goldRushTriggered = false;
  s.goldRushEndsAt = 0;
  s.landmarksEaten = 0;
  s.lastTickSecond = 99;
  s.result = null;
  s.lateWarned = false;
  s.lateSpawned = false;
  s.rngState = SINGLE_RNG_SEED >>> 0;
  const p = singlePlayer(sim);
  p.x = player.x;
  p.z = player.z;
  p.vx = 0;
  p.vz = 0;
  p.r = player.r;
  p.alive = true;
  p.respawnAt = 0;
  p.shieldUntil = 1e9;
  p.score = 0;
  p.combo = 0;
  p.comboUntil = 0;
  p.magnetUntil = 0;
  p.boostUntil = 0;
  p.doubleUntil = 0;
  p.level = 0;
  p.eaten = 0;
  assert.ok(inBounds(bounds, player.x, player.z, -0.001), '重置站位必须在边界内');
}

function eatSimEvents(events: readonly SimEvent[]): EatSimEvent[] {
  return events.filter((e): e is EatSimEvent => e.type === 'eat');
}

function verifySingleEatEvent(
  ev: EatSimEvent,
  def: EntityDef,
  combo: number,
  context: string,
): number {
  const multiplier = scoreMultiplier(combo, false, false);
  const points = Math.round(def.score * multiplier);
  assert.equal(ev.holeId, 'player', `${context}: eat 归属应为玩家`);
  assert.equal(ev.entityId, def.id, `${context}: eat entityId`);
  assert.equal(ev.kind, 'prop', `${context}: ${def.id} kind 必须为 prop`);
  assert.equal(ev.variant, def.variant, `${context}: ${def.id} variant`);
  assert.equal(ev.size, def.size, `${context}: ${def.id} size`);
  assert.equal(ev.basePoints, def.score, `${context}: ${def.id} basePoints`);
  assert.equal(ev.combo, combo, `${context}: ${def.id} combo`);
  assert.equal(ev.multiplier, multiplier, `${context}: ${def.id} multiplier`);
  assert.equal(ev.points, points, `${context}: ${def.id} points`);
  assert.ok(Math.abs(ev.x - def.x) < 1e-6 && Math.abs(ev.z - def.z) < 1e-6, `${context}: ${def.id} 事件坐标应为实物坐标`);
  for (const key of ['color', 'color2', 'label'] as const) {
    assert.equal(ev[key], def[key], `${context}: ${def.id} 事件 ${key}`);
  }
  return points;
}

// ---------------------------------------------------------------------------
// 联机工具
// ---------------------------------------------------------------------------

let matchSerial = 0;

function newOnlineMatch(layout: RoundLayout, seed: number): Match {
  matchSerial += 1;
  return new Match({
    roomId: 'ITEMSRM',
    matchId: `m_items_${seed}_${matchSerial}`,
    seed,
    layout,
    seats: [testSeat('A'), testSeat('B')],
    supplyEnabled: false,
  });
}

function fullYou(playerId: string) {
  return {
    playerId,
    reconnectToken: 'tok',
    hostId: playerId,
    spectator: false,
    lastProcessedSeq: 0,
  };
}

function resetOnlineTrial(
  match: Match,
  layout: RoundLayout,
  activeProps: readonly EntityDef[],
  player: { x: number; z: number; r: number },
  bounds: Bounds,
): void {
  const activeIds = new Set(activeProps.map((d) => d.id));
  for (const def of layout.entities) {
    const st = match.entities[def.id];
    assert.ok(st, `联机缺少实体状态 ${def.id}`);
    if (activeIds.has(def.id)) {
      st.active = true;
      st.x = def.x;
      st.z = def.z;
      st.rotY = def.rotY;
      st.respawnAt = 0;
    } else {
      st.active = false;
      st.respawnAt = 0;
    }
  }
  for (const ps of Object.values(match.pickups)) {
    ps.active = false;
    ps.respawnAt = 0;
  }
  const a = match.seats[0];
  a.x = player.x;
  a.z = player.z;
  a.vx = 0;
  a.vz = 0;
  a.r = player.r;
  a.alive = true;
  a.respawnAt = 0;
  a.shieldUntil = 1e9;
  a.score = 0;
  a.combo = 0;
  a.comboUntil = 0;
  a.magnetUntil = 0;
  a.boostUntil = 0;
  a.doubleUntil = 0;
  a.level = 0;
  a.eaten = 0;
  a.buildingsEaten = 0;
  a.opponentsEaten = 0;
  a.goldCrates = 0;
  a.ai = null;
  a.aiControlled = false;
  a.offline = false;
  a.disconnectFrame = null;
  a.takenOverAtFrame = null;
  a.zeroInputThrough = null;
  a.lastInputFrame = null;
  a.inputDx = 0;
  a.inputDz = 0;
  a.deathR = 0;
  a.pendingPartyRespawnR = null;
  // 第二席保持死亡且无复活计划，彻底避免互吞/抢食/干扰。
  const b = match.seats[1];
  b.x = 0;
  b.z = 0;
  b.vx = 0;
  b.vz = 0;
  b.r = 1;
  b.alive = false;
  b.respawnAt = 0;
  b.shieldUntil = 0;
  b.score = 0;
  b.combo = 0;
  b.comboUntil = 0;
  b.eaten = 0;
  b.ai = null;
  b.aiControlled = false;
  b.offline = false;
  b.lastInputFrame = null;
  b.inputDx = 0;
  b.inputDz = 0;
  assert.ok(inBounds(bounds, player.x, player.z, -0.001), '联机重置站位必须在边界内');
}

function eatNetEvents(events: readonly NetEvent[]): EatNetEvent[] {
  return events.filter((e): e is EatNetEvent => e.type === 'eat');
}

function verifyOnlineEatEvent(
  ev: EatNetEvent,
  def: EntityDef,
  holeId: string,
  combo: number,
  context: string,
): number {
  const multiplier = scoreMultiplier(combo, false, false);
  const points = def.score * multiplier;
  assert.equal(ev.holeId, holeId, `${context}: eat 归属应为 ${holeId}`);
  assert.equal(ev.entityId, def.id, `${context}: eat entityId`);
  assert.equal(ev.kind, 'prop', `${context}: ${def.id} kind 必须为 prop`);
  assert.equal(ev.variant, def.variant, `${context}: ${def.id} variant`);
  assert.equal(ev.size, def.size, `${context}: ${def.id} size`);
  assert.equal(ev.basePoints, def.score, `${context}: ${def.id} basePoints`);
  assert.equal(ev.combo, combo, `${context}: ${def.id} combo`);
  assert.equal(ev.multiplier, multiplier, `${context}: ${def.id} multiplier`);
  assert.equal(ev.points, points, `${context}: ${def.id} points`);
  assert.ok(Math.abs(ev.x - def.x) < 1e-6 && Math.abs(ev.z - def.z) < 1e-6, `${context}: ${def.id} 事件坐标应为实物坐标`);
  for (const key of ['color', 'color2', 'label'] as const) {
    assert.equal(ev[key], def[key], `${context}: ${def.id} 事件 ${key}`);
  }
  return points;
}

// ---------------------------------------------------------------------------
// 1. 单机：动态枚举真实多种子地图全部 prop 实体
// ---------------------------------------------------------------------------

test('单机多真实种子动态枚举全部 prop：逐件 id/状态、吞食门槛与距离、独立触发且不误吞范围外邻居', () => {
  const bounds = PLAY_BOUNDS as Bounds;
  let totalChecked = 0;
  const variantsChecked = new Set<string>();

  for (const seed of SEEDS) {
    const sim = new Simulation('race', 'playing', { mapSeed: seed, rngSeed: SINGLE_RNG_SEED });
    const label = `单机 seed=${seed}`;
    const props = assertPropDefsAndInitialState(
      label,
      sim.layout.entities,
      (id) => sim.state.entities[id],
      bounds,
    );
    const variantsInSeed = new Set(props.map((p) => p.variant));
    for (const v of variantsInSeed) variantsChecked.add(v);

    for (const target of props) {
      totalChecked += 1;
      const ctx = `${label} ${target.id}(${target.variant})`;
      const r = target.size;
      const reach = eatReach(r, target);
      const probe = findReachProbe(target, r, bounds);

      // (a) 门槛不足：略小于目标尺寸，即使站在目标中心也不能吞。
      resetSingleTrial(sim, [target], { x: target.x, z: target.z, r: Math.max(0, r - 0.002) }, bounds);
      const below = eatSimEvents(sim.step(FIXED_DT, { player: { seq: 1, moveX: 0, moveZ: 0 } }));
      assert.deepEqual(below, [], `${ctx}: 半径低于 size 门槛不得吞食`);
      assert.equal(sim.state.entities[target.id].active, true, `${ctx}: 未达门槛应保持 active`);

      // (b) 门槛恰好达标（r = size）：目标中心可吞，事件/分数/成长/状态按该件真实数值。
      resetSingleTrial(sim, [target], { x: target.x, z: target.z, r }, bounds);
      const atThreshold = eatSimEvents(sim.step(FIXED_DT, { player: { seq: 1, moveX: 0, moveZ: 0 } }));
      assert.equal(atThreshold.length, 1, `${ctx}: 门槛处应只吞目标自身`);
      const points = verifySingleEatEvent(atThreshold[0], target, 1, ctx);
      const p = singlePlayer(sim);
      assert.equal(p.score, points, `${ctx}: 总分应为该件 points`);
      assert.equal(p.eaten, 1, `${ctx}: eaten 计数`);
      assert.equal(p.combo, 1, `${ctx}: 单件连击为 1`);
      assert.ok(Math.abs(p.comboUntil - (FIXED_DT + COMBO_WINDOW)) < 1e-9, `${ctx}: 连击窗口`);
      const expectedR = Math.min(MAX_RADIUS, Math.sqrt(r * r + growthArea(target.size)));
      assert.ok(Math.abs(p.r - expectedR) < 1e-9, `${ctx}: 成长半径应逐件按 growthArea`);
      const stAfter = sim.state.entities[target.id];
      assert.equal(stAfter.active, false, `${ctx}: 被吞后状态 inactive`);
      assert.equal(stAfter.respawnAt, Infinity, `${ctx}: 静态 prop 被吞后本局不自动复活`);

      // (c) 真实距离边界：reach + 0.01 不可吞，reach - 0.005 可吞（按该件真实 reach 判定）。
      resetSingleTrial(sim, [target], { x: probe.farX, z: probe.farZ, r }, bounds);
      const tooFar = eatSimEvents(sim.step(FIXED_DT, { player: { seq: 1, moveX: 0, moveZ: 0 } }));
      assert.deepEqual(tooFar, [], `${ctx}: 距离 ${reach + 0.01} > reach ${reach} 不得吞食`);
      assert.equal(sim.state.entities[target.id].active, true, `${ctx}: 超距应保持 active`);

      resetSingleTrial(sim, [target], { x: probe.nearX, z: probe.nearZ, r }, bounds);
      const inReach = eatSimEvents(sim.step(FIXED_DT, { player: { seq: 1, moveX: 0, moveZ: 0 } }));
      assert.equal(inReach.length, 1, `${ctx}: 距离 ${reach - 0.005} 应可吞`);
      assert.equal(inReach[0].entityId, target.id, `${ctx}: 距离内吞食目标`);

      // (d) 全图所有 prop 同时 active：在只覆盖目标的真实站位触发，只有目标消失，
      //     其余 prop 全部保持 active 且位置不变（超出实际可吞范围的邻居不得被误吞）。
      const witness = findIsolatedWitness(target, props, r, bounds);
      assert.ok(witness, `${ctx}: 找不到只覆盖自身的真实站位，无法独立触发`);
      const groupSnapshot = new Map(
        props
          .filter((d) => d.id !== target.id)
          .map((d) => [d.id, { x: d.x, z: d.z }]),
      );
      resetSingleTrial(sim, props, { x: witness!.x, z: witness!.z, r }, bounds);
      const witnessed = eatSimEvents(sim.step(FIXED_DT, { player: { seq: 1, moveX: 0, moveZ: 0 } }));
      assert.deepEqual(
        witnessed.map((e) => e.entityId),
        [target.id],
        `${ctx}: 独立触发应恰好吞掉目标，不误吞范围外邻居`,
      );
      verifySingleEatEvent(witnessed[0], target, 1, `${ctx} witness`);
      assert.equal(sim.state.entities[target.id].active, false, `${ctx}: 目标应变为 inactive`);
      for (const [id, pos] of groupSnapshot) {
        const st = sim.state.entities[id];
        assert.equal(st.active, true, `${ctx}: 实际范围外邻居 ${id} 必须保持 active`);
        assert.equal(st.x, pos.x, `${ctx}: 邻居 ${id} x 不得变化`);
        assert.equal(st.z, pos.z, `${ctx}: 邻居 ${id} z 不得变化`);
      }
    }
  }

  assert.ok(totalChecked >= 4 * 300, `应覆盖多种子全部 prop，实际 ${totalChecked} 件`);
  assert.ok(variantsChecked.size >= 10, `应覆盖多种变体，实际 ${variantsChecked.size} 种`);
});

// ---------------------------------------------------------------------------
// 2. 联机：动态枚举真实多种子地图全部 prop 实体（Match 权威帧）
// ---------------------------------------------------------------------------

test('联机多真实种子动态枚举全部 prop：逐件门槛/距离/独立 id 状态，Match 吞食与 changedEntities 按件结算', () => {
  const bounds = PLAY_BOUNDS as Bounds;
  let totalChecked = 0;
  const variantsChecked = new Set<string>();

  for (const seed of SEEDS) {
    const layout = buildRoundLayout(seed);
    const label = `联机 seed=${seed}`;
    let matchRef: Match = newOnlineMatch(layout, seed);
    const props = assertPropDefsAndInitialState(
      label,
      layout.entities,
      (id) => matchRef.entities[id],
      bounds,
    );
    const ensureBudget = (frames: number) => {
      if (matchRef.tick + frames > ONLINE_TRIAL_FRAME_CAP || matchRef.tick + frames > LAST_FRAME) {
        matchRef = newOnlineMatch(layout, seed);
      }
    };
    for (const v of new Set(props.map((p) => p.variant))) variantsChecked.add(v);

    for (const target of props) {
      totalChecked += 1;
      const ctx = `${label} ${target.id}(${target.variant})`;
      const r = target.size;
      const reach = eatReach(r, target);
      const probe = findReachProbe(target, r, bounds);
      const witness = findIsolatedWitness(target, props, r, bounds);
      assert.ok(witness, `${ctx}: 联机找不到只覆盖自身的真实站位`);

      // (a) 门槛不足
      ensureBudget(1);
      resetOnlineTrial(matchRef!, layout, [target], { x: target.x, z: target.z, r: Math.max(0, r - 0.002) }, bounds);
      let frame = matchRef!.tick + 1;
      let out = matchRef!.stepFrame(frame, { A: { moveX: 0, moveZ: 0 } });
      assert.deepEqual(eatNetEvents(out.events), [], `${ctx}: 低于 size 门槛不得吞食`);
      assert.equal(matchRef!.entities[target.id].active, true, `${ctx}: 未达门槛保持 active`);

      // (b) 门槛恰好达标
      ensureBudget(1);
      resetOnlineTrial(matchRef!, layout, [target], { x: target.x, z: target.z, r }, bounds);
      frame = matchRef!.tick + 1;
      out = matchRef!.stepFrame(frame, { A: { moveX: 0, moveZ: 0 } });
      const thresholdEats = eatNetEvents(out.events);
      assert.equal(thresholdEats.length, 1, `${ctx}: 门槛处应只吞目标自身`);
      const points = verifyOnlineEatEvent(thresholdEats[0], target, 'A', 1, ctx);
      const seat = matchRef!.seats[0];
      assert.equal(seat.score, points, `${ctx}: 联机总分应为该件 points`);
      assert.equal(seat.eaten, 1, `${ctx}: 联机 eaten 计数`);
      assert.equal(seat.combo, 1, `${ctx}: 联机单件连击`);
      assert.equal(seat.comboUntil, frame + COMBO_WINDOW_FRAMES, `${ctx}: 联机连击窗口`);
      const expectedR = Math.min(MAX_RADIUS, Math.sqrt(r * r + balancedGrowthArea(target.size, 'prop', r)));
      assert.ok(Math.abs(seat.r - expectedR) < 1e-9, `${ctx}: 联机成长半径按 balancedGrowthArea`);
      const tState = matchRef!.entities[target.id];
      assert.equal(tState.active, false, `${ctx}: 被吞后 inactive`);
      assert.equal(tState.respawnAt, 0, `${ctx}: 禁用补给后静态 prop 不排回归`);
      assert.deepEqual(
        out.changedEntities.map((e) => [e.id, e.active]),
        [[target.id, false]],
        `${ctx}: changedEntities 应精确广播该目标 inactive`,
      );

      // (c) 距离边界
      ensureBudget(1);
      resetOnlineTrial(matchRef!, layout, [target], { x: probe.farX, z: probe.farZ, r }, bounds);
      frame = matchRef!.tick + 1;
      out = matchRef!.stepFrame(frame, { A: { moveX: 0, moveZ: 0 } });
      assert.deepEqual(eatNetEvents(out.events), [], `${ctx}: 距离 ${reach + 0.01} 不得吞食`);
      assert.equal(matchRef!.entities[target.id].active, true, `${ctx}: 超距保持 active`);

      ensureBudget(1);
      resetOnlineTrial(matchRef!, layout, [target], { x: probe.nearX, z: probe.nearZ, r }, bounds);
      frame = matchRef!.tick + 1;
      out = matchRef!.stepFrame(frame, { A: { moveX: 0, moveZ: 0 } });
      const reachEats = eatNetEvents(out.events);
      assert.equal(reachEats.length, 1, `${ctx}: 距离 ${reach - 0.005} 应可吞`);
      assert.equal(reachEats[0].entityId, target.id, `${ctx}: 距离内吞食目标`);

      // (d) 全图所有 prop 同时 active：只覆盖目标的真实站位只吞目标。
      ensureBudget(1);
      resetOnlineTrial(matchRef!, layout, props, { x: witness!.x, z: witness!.z, r }, bounds);
      frame = matchRef!.tick + 1;
      out = matchRef!.stepFrame(frame, { A: { moveX: 0, moveZ: 0 } });
      const witnessed = eatNetEvents(out.events);
      assert.deepEqual(
        witnessed.map((e) => e.entityId),
        [target.id],
        `${ctx}: 联机独立触发不得误吞范围外邻居`,
      );
      verifyOnlineEatEvent(witnessed[0], target, 'A', 1, `${ctx} witness`);
      assert.equal(matchRef!.entities[target.id].active, false, `${ctx}: 目标 inactive`);
      assert.deepEqual(
        out.changedEntities.map((e) => [e.id, e.active]),
        [[target.id, false]],
        `${ctx}: 联机 changedEntities 只应包含该目标`,
      );
      for (const other of props) {
        if (other.id === target.id) continue;
        const st = matchRef!.entities[other.id];
        assert.equal(st.active, true, `${ctx}: 联机范围外邻居 ${other.id} 必须保持 active`);
        assert.equal(st.x, other.x, `${ctx}: 联机邻居 ${other.id} x 不变`);
        assert.equal(st.z, other.z, `${ctx}: 联机邻居 ${other.id} z 不变`);
      }
    }
  }

  assert.ok(totalChecked >= 4 * 300, `联机应覆盖多种子全部 prop，实际 ${totalChecked} 件`);
  assert.ok(variantsChecked.size >= 10, `联机应覆盖多种变体，实际 ${variantsChecked.size} 种`);
});

// ---------------------------------------------------------------------------
// 密集组公共识别与场景规划
// ---------------------------------------------------------------------------

interface DenseGroup {
  name: string;
  members: EntityDef[];
  target: EntityDef;
  sideWitness: { x: number; z: number };
  approach: { startX: number; startZ: number; moveX: number; moveZ: number };
  multi: {
    x: number;
    z: number;
    r: number;
    expected: EntityDef[];
    expectedSingle: EntityDef[];
  };
}

function connectedComponents(items: readonly EntityDef[], adjacency: number): EntityDef[][] {
  const seen = new Set<string>();
  const comps: EntityDef[][] = [];
  for (const start of items) {
    if (seen.has(start.id)) continue;
    seen.add(start.id);
    const stack = [start];
    const comp: EntityDef[] = [];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      comp.push(cur);
      for (const other of items) {
        if (seen.has(other.id)) continue;
        if (dist(cur.x, cur.z, other.x, other.z) <= adjacency + EPS) {
          seen.add(other.id);
          stack.push(other);
        }
      }
    }
    if (comp.length >= 2) comps.push(comp);
  }
  return comps;
}

function groupByLayoutOrder(group: readonly EntityDef[], props: readonly EntityDef[]): EntityDef[] {
  const index = new Map(props.map((d, i) => [d.id, i]));
  return [...group].sort((a, b) => (index.get(a.id) ?? 0) - (index.get(b.id) ?? 0));
}

/**
 * 规划一个方向性接近路线：优先走与密集排列垂直的侧向，保证从起点到目标（及轻微过冲）
 * 全部在边界内，且全程不进入任何同组其他可吞 prop 的真实范围。
 */
function planApproach(
  target: EntityDef,
  group: readonly EntityDef[],
  holeR: number,
  bounds: Bounds,
): { startX: number; startZ: number; moveX: number; moveZ: number } {
  const reachSelf = eatReach(holeR, target);
  const startDist = reachSelf + 1.5;
  const others = group.filter((d) => d.id !== target.id);
  // 单机同帧吞掉目标后会立即成长；接近路线对邻居按成长后半径留足安全余量。
  const rAfterTarget = Math.min(MAX_RADIUS, Math.sqrt(holeR * holeR + growthArea(target.size)));
  const candidates: Array<{ x: number; z: number }> = [];
  // 先尝试与最近邻连线的垂直方向（侧向接近），再尝试从邻件反向/背向及完整罗盘。
  for (const o of others) {
    const vx = o.x - target.x;
    const vz = o.z - target.z;
    const len = Math.hypot(vx, vz);
    if (len < EPS) continue;
    const nx = -vz / len;
    const nz = vx / len;
    candidates.push({ x: nx, z: nz }, { x: -nx, z: -nz });
    candidates.push({ x: -vx / len, z: -vz / len });
  }
  for (let k = 0; k < 24; k++) {
    const a = (k * Math.PI * 2) / 24;
    candidates.push({ x: Math.cos(a), z: Math.sin(a) });
  }
  for (const c of candidates) {
    const len = Math.hypot(c.x, c.z);
    if (len < EPS) continue;
    const dirX = c.x / len;
    const dirZ = c.z / len;
    // 采样从起点经目标到轻微过冲的整条直线，边界与邻居范围都必须安全。
    let safe = true;
    for (let i = 0; i <= 80 && safe; i++) {
      const t = i / 80;
      const off = startDist + (0.4 - startDist) * t;
      const px = target.x + dirX * off;
      const pz = target.z + dirZ * off;
      if (!inBounds(bounds, px, pz, 0.02)) {
        safe = false;
        break;
      }
      for (const o of others) {
        const checkR = eatable(holeR, o) ? Math.max(holeR, rAfterTarget) : rAfterTarget;
        if (!eatable(checkR, o)) continue;
        if (dist(px, pz, o.x, o.z) <= eatReach(checkR, o) + EPS) {
          safe = false;
          break;
        }
      }
    }
    if (!safe) continue;
    return {
      startX: target.x + dirX * startDist,
      startZ: target.z + dirZ * startDist,
      // 从起点向目标移动，输入方向与起点偏移相反。
      moveX: -dirX,
      moveZ: -dirZ,
    };
  }
  throw new Error(`无法为 ${target.id} 规划安全接近路线`);
}

/** 单机同帧逐件结算：按布局顺序逐件判定门槛/距离，每吞一件立即更新半径。 */
function expectedSingleFrameEats(
  group: readonly EntityDef[],
  x: number,
  z: number,
  holeR: number,
): { eaten: EntityDef[]; r: number } {
  let r = holeR;
  const eaten: EntityDef[] = [];
  for (const def of group) {
    if (!eatable(r, def)) continue;
    if (dist(x, z, def.x, def.z) > eatReach(r, def) + EPS) continue;
    eaten.push(def);
    r = Math.min(MAX_RADIUS, Math.sqrt(r * r + growthArea(def.size)));
  }
  return { eaten, r };
}

function planMultiCover(
  group: readonly EntityDef[],
  bounds: Bounds,
): { x: number; z: number; r: number; expected: EntityDef[]; expectedSingle: EntityDef[] } {
  let best: {
    x: number;
    z: number;
    r: number;
    expected: EntityDef[];
    expectedSingle: EntityDef[];
  } | null = null;
  for (let i = 0; i < group.length; i++) {
    for (let j = i + 1; j < group.length; j++) {
      const a = group[i];
      const b = group[j];
      const d = dist(a.x, a.z, b.x, b.z);
      if (d < EPS) continue;
      const x = (a.x + b.x) / 2;
      const z = (a.z + b.z) / 2;
      if (!inBounds(bounds, x, z, 0.05)) continue;
      const half = d / 2;
      const rNeeded = Math.max(a.size, b.size, half - 0.28 * a.size, half - 0.28 * b.size);
      const r = rNeeded + 0.03;
      if (!Number.isFinite(r) || r > MAX_RADIUS) continue;
      // 联机本帧全部按帧初 r0 判定；单机按布局顺序逐件判定并即时成长。
      const expected = expectedEaten(group, x, z, r);
      const expectedSingle = expectedSingleFrameEats(group, x, z, r).eaten;
      if (
        expected.length < 2 ||
        expected.length >= group.length ||
        expectedSingle.length < 2 ||
        expectedSingle.length >= group.length ||
        !expected.some((e) => e.id === a.id) ||
        !expected.some((e) => e.id === b.id) ||
        !expectedSingle.some((e) => e.id === a.id) ||
        !expectedSingle.some((e) => e.id === b.id)
      ) {
        continue;
      }
      if (!best || r < best.r) best = { x, z, r, expected, expectedSingle };
    }
  }
  if (!best) throw new Error('无法为密集组找到至少两件、且留有未覆盖邻居的同帧覆盖站位');
  return best;
}

function findDenseGroup(
  name: string,
  props: readonly EntityDef[],
  members: readonly EntityDef[],
  bounds: Bounds,
): DenseGroup {
  const group = groupByLayoutOrder(members, props);
  assert.ok(group.length >= 3, `${name}: 密集组至少应有 3 件，实际 ${group.length}`);
  // 选几何中心附近的成员作为带方向目标（连续排列的中间件，两侧都有邻居）。
  const cx = group.reduce((s, d) => s + d.x, 0) / group.length;
  const cz = group.reduce((s, d) => s + d.z, 0) / group.length;
  const target = [...group].sort(
    (a, b) => dist(a.x, a.z, cx, cz) - dist(b.x, b.z, cx, cz) || a.id.localeCompare(b.id),
  )[0];
  const holeR = target.size;
  const sideWitness = findIsolatedWitness(target, group, holeR, bounds, {
    minFrac: 0.5,
    maxFrac: 0.999,
    angleSteps: 96,
  });
  assert.ok(sideWitness, `${name}: 目标 ${target.id} 找不到侧向隔离站位`);
  const approach = planApproach(target, group, holeR, bounds);
  const multi = planMultiCover(group, bounds);
  return { name, members: group, target, sideWitness: sideWitness!, approach, multi };
}

function denseGroupsForLayout(layoutTag: string, entities: readonly EntityDef[], bounds: Bounds): DenseGroup[] {
  const props = entities.filter((d) => d.kind === 'prop');
  const byVariant = (variant: string) => props.filter((d) => d.variant === variant);
  const largest = (items: readonly EntityDef[], adjacency: number, min: number): EntityDef[] => {
    const comps = connectedComponents(items, adjacency).filter((c) => c.length >= min);
    comps.sort((a, b) => b.length - a.length || a[0].id.localeCompare(b[0].id));
    assert.ok(comps.length > 0, `${layoutTag}: 找不到足够大的密集组`);
    return comps[0];
  };

  // 市场相邻果箱：5 件一行、间距约 1.12 的真实果箱链。
  const fruitCrates = largest(byVariant('fruit_crate'), 1.5, 3);
  // 连续锥桶：中央开口处含间距 0.85 相邻锥桶的连续链（同链 3 件）。
  const coneItems = byVariant('cone');
  const coneComps = connectedComponents(coneItems, 4.2);
  const coneChain = coneComps
    .filter((c) => c.length >= 3 && c.some((a) => c.some((b) => a.id !== b.id && dist(a.x, a.z, b.x, b.z) <= 1.5)))
    .sort((a, b) => b.length - a.length || a[0].id.localeCompare(b[0].id))[0];
  assert.ok(coneChain, `${layoutTag}: 找不到连续锥桶组`);
  // 路端长花箱：同排间距 2.0 的连续长箱。
  const planterLong = largest(byVariant('planter_long'), 2.3, 3);
  // 海滩小物：东侧沙滩 (x>=68.5) 尺寸<=0.8 的小 prop，按 1.4 邻接动态聚组（自动纳入未来新变体）。
  const beachSmall = props.filter((d) => d.x >= 68.5 && d.size <= 0.8);
  const beachGroup = largest(beachSmall, 1.4, 3);

  return [
    findDenseGroup('市场相邻果箱', props, fruitCrates, bounds),
    findDenseGroup('连续锥桶', props, coneChain, bounds),
    findDenseGroup('路端长花箱', props, planterLong, bounds),
    findDenseGroup('海滩小物', props, beachGroup, bounds),
  ];
}

// ---------------------------------------------------------------------------
// 3. 单机密集组：方向性接近 / 侧吃 / 同帧多件覆盖
// ---------------------------------------------------------------------------

test('单机密集组（果箱/锥桶/长花箱/海滩小物）：方向接近、侧吃、同帧多件覆盖逐件校验事件/连击/总分/状态', () => {
  for (const seed of DENSE_SEEDS) {
    const sim = new Simulation('race', 'playing', { mapSeed: seed, rngSeed: SINGLE_RNG_SEED });
    const bounds = PLAY_BOUNDS as Bounds;
    const groups = denseGroupsForLayout(`单机 seed=${seed}`, sim.layout.entities, bounds);

    for (const group of groups) {
      const ctx = `单机 seed=${seed} ${group.name}`;
      const target = group.target;
      const r = target.size;
      let seq = 0;

      // --- 带方向接近：从组外侧垂直方向持续输入移动，直至吞掉目标 ---
      resetSingleTrial(
        sim,
        group.members,
        { x: group.approach.startX, z: group.approach.startZ, r },
        bounds,
      );
      const startX = singlePlayer(sim).x;
      const startZ = singlePlayer(sim).z;
      const approachEats: EatSimEvent[] = [];
      for (let i = 0; i < 150; i++) {
        const p = singlePlayer(sim);
        const toX = target.x - p.x;
        const toZ = target.z - p.z;
        const len = Math.hypot(toX, toZ);
        const moveX = len > EPS ? toX / len : group.approach.moveX;
        const moveZ = len > EPS ? toZ / len : group.approach.moveZ;
        const evs = sim.step(FIXED_DT, { player: { seq: ++seq, moveX, moveZ } });
        approachEats.push(...eatSimEvents(evs));
        if (!sim.state.entities[target.id].active) break;
      }
      const pApproach = singlePlayer(sim);
      assert.ok(
        dist(startX, startZ, pApproach.x, pApproach.z) > 0.5,
        `${ctx}/${target.id}: 必须以真实移动输入接近目标`,
      );
      assert.deepEqual(
        approachEats.map((e) => e.entityId),
        [target.id],
        `${ctx}/${target.id}: 方向接近只应吞掉目标，不误吞同组邻居`,
      );
      const approachPoints = verifySingleEatEvent(approachEats[0], target, 1, `${ctx} approach`);
      assert.equal(pApproach.score, approachPoints, `${ctx}/${target.id}: 方向接近总分`);
      assert.equal(pApproach.combo, 1, `${ctx}/${target.id}: 方向接近连击`);
      assert.equal(pApproach.eaten, 1, `${ctx}/${target.id}: 方向接近 eaten`);
      assert.equal(sim.state.entities[target.id].active, false, `${ctx}/${target.id}: 方向接近后目标 inactive`);
      for (const other of group.members) {
        if (other.id === target.id) continue;
        assert.equal(sim.state.entities[other.id].active, true, `${ctx}/${target.id}: 方向接近不得吞掉邻居 ${other.id}`);
        assert.equal(sim.state.entities[other.id].x, other.x, `${ctx}/${target.id}: 邻居 ${other.id} x 不变`);
        assert.equal(sim.state.entities[other.id].z, other.z, `${ctx}/${target.id}: 邻居 ${other.id} z 不变`);
      }

      // --- 侧吃：站在目标侧向隔离站位，单帧只吞目标 ---
      resetSingleTrial(
        sim,
        group.members,
        { x: group.sideWitness.x, z: group.sideWitness.z, r },
        bounds,
      );
      const sideEats = eatSimEvents(sim.step(FIXED_DT, { player: { seq: ++seq, moveX: 0, moveZ: 0 } }));
      assert.deepEqual(sideEats.map((e) => e.entityId), [target.id], `${ctx}/${target.id}: 侧吃应只吞目标`);
      const sidePoints = verifySingleEatEvent(sideEats[0], target, 1, `${ctx} side`);
      assert.equal(singlePlayer(sim).score, sidePoints, `${ctx}/${target.id}: 侧吃总分`);
      assert.equal(sim.state.entities[target.id].active, false, `${ctx}/${target.id}: 侧吃后目标 inactive`);
      for (const other of group.members) {
        if (other.id === target.id) continue;
        assert.equal(sim.state.entities[other.id].active, true, `${ctx}/${target.id}: 侧吃不得误吞邻居 ${other.id}`);
      }

      // --- 同帧多件覆盖：真实范围内多件分别产生 eat 事件，连击/总分/成长逐件累计 ---
      const multi = group.multi;
      const expectedSingle = multi.expectedSingle;
      assert.ok(expectedSingle.length >= 2, `${ctx}: 同帧覆盖至少两件`);
      resetSingleTrial(sim, group.members, { x: multi.x, z: multi.z, r: multi.r }, bounds);
      const multiEats = eatSimEvents(sim.step(FIXED_DT, { player: { seq: ++seq, moveX: 0, moveZ: 0 } }));
      assert.deepEqual(
        multiEats.map((e) => e.entityId),
        expectedSingle.map((d) => d.id),
        `${ctx}: 同帧覆盖应按布局顺序逐件产生 eat 事件`,
      );
      let totalPoints = 0;
      let expectedR = multi.r;
      const pMulti = singlePlayer(sim);
      expectedSingle.forEach((def, i) => {
        const pts = verifySingleEatEvent(multiEats[i], def, i + 1, `${ctx} multi[${i}]`);
        totalPoints += pts;
        expectedR = Math.min(MAX_RADIUS, Math.sqrt(expectedR * expectedR + growthArea(def.size)));
        assert.equal(sim.state.entities[def.id].active, false, `${ctx}: 多件覆盖 ${def.id} inactive`);
        assert.equal(sim.state.entities[def.id].respawnAt, Infinity, `${ctx}: 多件覆盖 ${def.id} 不复活`);
      });
      assert.equal(pMulti.score, totalPoints, `${ctx}: 多件覆盖总得分应为逐件 points 之和`);
      assert.equal(pMulti.eaten, expectedSingle.length, `${ctx}: 多件覆盖 eaten 累计`);
      assert.equal(pMulti.combo, expectedSingle.length, `${ctx}: 多件覆盖连击逐件累计`);
      assert.ok(Math.abs(pMulti.comboUntil - (FIXED_DT + COMBO_WINDOW)) < 1e-9, `${ctx}: 多件覆盖连击窗口`);
      assert.ok(Math.abs(pMulti.r - expectedR) < 1e-9, `${ctx}: 多件覆盖成长半径逐件累计`);
      const expectedIds = new Set(expectedSingle.map((d) => d.id));
      for (const other of group.members) {
        if (expectedIds.has(other.id)) continue;
        assert.equal(sim.state.entities[other.id].active, true, `${ctx}: 真实范围外邻居 ${other.id} 必须留存`);
        assert.equal(sim.state.entities[other.id].x, other.x, `${ctx}: 范围外邻居 ${other.id} x 不变`);
        assert.equal(sim.state.entities[other.id].z, other.z, `${ctx}: 范围外邻居 ${other.id} z 不变`);
      }
    }
  }
});

// ---------------------------------------------------------------------------
// 4. 联机密集组：方向接近 / 侧吃 / 同帧多件覆盖 + delta 逐帧落地与 full 一致
// ---------------------------------------------------------------------------

interface OnlineScenarioResult {
  match: Match;
  view: MatchView;
  outEvents: NetEvent[];
  freshEvents: NetEvent[];
  frames: number;
}

/**
 * 在真实 Match 上执行一个密集组场景：每帧把 buildDelta 应用到真实 MatchView，
 * 断言 applyDelta 成功、fresh 事件与权威 out.events 一致，并记录事件。
 */
function runOnlineScenario(
  layout: RoundLayout,
  seed: number,
  activeProps: readonly EntityDef[],
  player: { x: number; z: number; r: number },
  bounds: Bounds,
  stepInput: (seat: { x: number; z: number }, frame: number) => { moveX: number; moveZ: number },
  stopWhen: (match: Match, eatEvents: EatNetEvent[]) => boolean,
  maxFrames: number,
): OnlineScenarioResult {
  const match = newOnlineMatch(layout, seed);
  resetOnlineTrial(match, layout, activeProps, player, bounds);
  const acks = { A: 0, B: 0 };
  let view: MatchView = createViewFromFull(match.buildFull(fullYou('A'), acks));
  const outEvents: NetEvent[] = [];
  const freshEvents: NetEvent[] = [];
  let frames = 0;
  while (frames < maxFrames) {
    const f = match.tick + 1;
    const input = stepInput(match.seats[0], f);
    const out = match.stepFrame(f, { A: input });
    const delta = match.buildDelta(out, f - 1, acks, true);
    const applied = applyDelta(view, delta);
    assert.equal(applied.ok, true, `联机 delta 落地失败 @frame ${f}: ${applied.ok ? '' : applied.reason}`);
    if (!applied.ok) throw new Error('unreachable');
    view = applied.view;
    assert.equal(view.tick, f, `delta 落地后视图 tick 应为 ${f}`);
    assert.deepEqual(
      applied.events,
      out.events,
      `delta fresh 事件应与权威事件一致 @frame ${f}`,
    );
    assert.equal(applied.duplicateEvents, 0, `delta 不应出现重复事件 @frame ${f}`);
    outEvents.push(...out.events);
    freshEvents.push(...applied.events);
    frames += 1;
    // 视图中的活跃/状态与本帧权威实体状态一致（只抽查变化实体，避免每帧全图比对开销）。
    for (const e of out.changedEntities) {
      assert.equal(view.entities[e.id].active, e.active, `视图实体 ${e.id} active 应与权威一致 @frame ${f}`);
    }
    if (stopWhen(match, eatNetEvents(freshEvents))) break;
  }
  return { match, view, outEvents, freshEvents, frames };
}

function stateOfForView(view: MatchView, id: string) {
  const state = view.entities[id];
  assert.ok(state, `视图缺少实体 ${id}`);
  return state;
}

test('联机密集组（果箱/锥桶/长花箱/海滩小物）：方向接近、侧吃、同帧多件覆盖逐帧 delta 落地、连击/总分/状态与 full 恢复一致', () => {
  for (const seed of DENSE_SEEDS) {
    const layout = buildRoundLayout(seed);
    const bounds = layout.bounds;
    const groups = denseGroupsForLayout(`联机 seed=${seed}`, layout.entities, bounds);

    for (const group of groups) {
      const ctx = `联机 seed=${seed} ${group.name}`;
      const target = group.target;
      const r = target.size;

      // --- 带方向接近（每帧真实 delta 落地） ---
      const approachRun = runOnlineScenario(
        layout,
        seed,
        group.members,
        { x: group.approach.startX, z: group.approach.startZ, r },
        bounds,
        (seat) => {
          const dx = target.x - seat.x;
          const dz = target.z - seat.z;
          const len = Math.hypot(dx, dz);
          return len > EPS ? { moveX: dx / len, moveZ: dz / len } : { moveX: 0, moveZ: 0 };
        },
        (match, eats) => !match.entities[target.id].active && eats.some((e) => e.entityId === target.id),
        40,
      );
      assert.ok(approachRun.frames >= 2, `${ctx}/${target.id}: 联机方向接近应经过真实逐帧移动`);
      const aSeat = approachRun.match.seats[0];
      assert.ok(
        dist(group.approach.startX, group.approach.startZ, aSeat.x, aSeat.z) > 0.5,
        `${ctx}/${target.id}: 联机方向接近必须真实移动`,
      );
      const aEats = eatNetEvents(approachRun.freshEvents);
      assert.deepEqual(aEats.map((e) => e.entityId), [target.id], `${ctx}/${target.id}: 联机接近只吞目标`);
      const aPoints = verifyOnlineEatEvent(aEats[0], target, 'A', 1, `${ctx} approach`);
      assert.equal(aSeat.score, aPoints, `${ctx}/${target.id}: 联机接近总分`);
      assert.equal(aSeat.combo, 1, `${ctx}/${target.id}: 联机接近连击`);
      assert.equal(aSeat.eaten, 1, `${ctx}/${target.id}: 联机接近 eaten`);
      const targetView = stateOfForView(approachRun.view, target.id);
      assert.equal(targetView.active, false, `${ctx}/${target.id}: 联机接近后视图目标 inactive`);
      assert.equal(approachRun.view.holes['A'].score, aPoints, `${ctx}/${target.id}: 视图洞分数同步`);
      for (const other of group.members) {
        if (other.id === target.id) continue;
        assert.equal(approachRun.match.entities[other.id].active, true, `${ctx}/${target.id}: 联机接近不误吞邻居 ${other.id}`);
        assert.equal(stateOfForView(approachRun.view, other.id).active, true, `${ctx}/${target.id}: 视图邻居 ${other.id} 保持 active`);
        assert.equal(approachRun.match.entities[other.id].x, other.x, `${ctx}/${target.id}: 邻居 ${other.id} x 不变`);
        assert.equal(approachRun.match.entities[other.id].z, other.z, `${ctx}/${target.id}: 邻居 ${other.id} z 不变`);
      }
      // 重连 full 与当前 delta 视图一致。
      const acks = { A: 0, B: 0 };
      const reconnect = createViewFromFull(approachRun.match.buildFull(fullYou('A'), acks));
      assert.equal(reconnect.tick, approachRun.view.tick, `${ctx}: 重连 full tick 一致`);
      for (const m of group.members) {
        assert.equal(reconnect.entities[m.id].active, approachRun.view.entities[m.id].active, `${ctx}: full ${m.id} active 一致`);
      }

      // --- 侧吃（单帧 delta） ---
      const sideRun = runOnlineScenario(
        layout,
        seed,
        group.members,
        { x: group.sideWitness.x, z: group.sideWitness.z, r },
        bounds,
        () => ({ moveX: 0, moveZ: 0 }),
        (_m, eats) => eats.length > 0,
        1,
      );
      const sEats = eatNetEvents(sideRun.freshEvents);
      assert.deepEqual(sEats.map((e) => e.entityId), [target.id], `${ctx}/${target.id}: 联机侧吃只吞目标`);
      const sPoints = verifyOnlineEatEvent(sEats[0], target, 'A', 1, `${ctx} side`);
      assert.equal(sideRun.match.seats[0].score, sPoints, `${ctx}/${target.id}: 联机侧吃总分`);
      assert.equal(stateOfForView(sideRun.view, target.id).active, false, `${ctx}/${target.id}: 联机侧吃视图目标 inactive`);
      assert.equal(sideRun.view.holes['A'].score, sPoints, `${ctx}/${target.id}: 联机侧吃视图分数同步`);
      for (const other of group.members) {
        if (other.id === target.id) continue;
        assert.equal(sideRun.match.entities[other.id].active, true, `${ctx}/${target.id}: 联机侧吃不误吞邻居 ${other.id}`);
        assert.equal(stateOfForView(sideRun.view, other.id).active, true, `${ctx}/${target.id}: 联机侧吃视图邻居 ${other.id} 保持 active`);
      }

      // --- 同帧多件覆盖（单帧 delta，多 eat 事件分别结算） ---
      const multi = group.multi;
      assert.ok(multi.expected.length >= 2, `${ctx}: 联机同帧覆盖至少两件`);
      const multiRun = runOnlineScenario(
        layout,
        seed,
        group.members,
        { x: multi.x, z: multi.z, r: multi.r },
        bounds,
        () => ({ moveX: 0, moveZ: 0 }),
        (_m, eats) => eats.length >= multi.expected.length,
        1,
      );
      assert.equal(multiRun.frames, 1, `${ctx}: 同帧多件覆盖应在一帧内完成`);
      const mEats = eatNetEvents(multiRun.freshEvents);
      assert.deepEqual(
        mEats.map((e) => e.entityId),
        multi.expected.map((d) => d.id),
        `${ctx}: 联机同帧覆盖应按布局顺序逐件产生 delta eat 事件`,
      );
      let totalPoints = 0;
      let expectedR = multi.r;
      const mSeat = multiRun.match.seats[0];
      multi.expected.forEach((def, i) => {
        const pts = verifyOnlineEatEvent(mEats[i], def, 'A', i + 1, `${ctx} multi[${i}]`);
        totalPoints += pts;
        expectedR = Math.min(
          MAX_RADIUS,
          Math.sqrt(expectedR * expectedR + balancedGrowthArea(def.size, 'prop', expectedR)),
        );
        const mState = multiRun.match.entities[def.id];
        assert.equal(mState.active, false, `${ctx}: 联机多件覆盖 ${def.id} inactive`);
        assert.equal(mState.respawnAt, 0, `${ctx}: 联机禁用补给后 ${def.id} 不排回归`);
        assert.equal(stateOfForView(multiRun.view, def.id).active, false, `${ctx}: 视图 ${def.id} inactive`);
      });
      assert.equal(mSeat.score, totalPoints, `${ctx}: 联机多件覆盖总得分为逐件 points 之和`);
      assert.equal(mSeat.eaten, multi.expected.length, `${ctx}: 联机多件覆盖 eaten 累计`);
      assert.equal(mSeat.combo, multi.expected.length, `${ctx}: 联机多件覆盖连击逐件累计`);
      assert.equal(mSeat.comboUntil, 0 + COMBO_WINDOW_FRAMES, `${ctx}: 联机多件覆盖连击窗口`);
      assert.ok(Math.abs(mSeat.r - expectedR) < 1e-9, `${ctx}: 联机多件覆盖成长半径逐件累计`);
      const mHoleView = multiRun.view.holes['A'];
      assert.equal(mHoleView.score, totalPoints, `${ctx}: 视图总分同步`);
      assert.equal(mHoleView.eaten, multi.expected.length, `${ctx}: 视图 eaten 同步`);
      assert.equal(mHoleView.combo, multi.expected.length, `${ctx}: 视图连击同步`);
      assert.equal(mHoleView.comboUntil, 0 + COMBO_WINDOW_FRAMES, `${ctx}: 视图连击窗口同步`);
      assert.ok(Math.abs(mHoleView.r - mSeat.r) < 1e-3, `${ctx}: 视图半径同步`);

      const expectedIds = new Set(multi.expected.map((d) => d.id));
      for (const other of group.members) {
        if (expectedIds.has(other.id)) continue;
        assert.equal(multiRun.match.entities[other.id].active, true, `${ctx}: 联机范围外邻居 ${other.id} 必须留存`);
        assert.equal(stateOfForView(multiRun.view, other.id).active, true, `${ctx}: 联机视图范围外邻居 ${other.id} 保持 active`);
        assert.equal(multiRun.match.entities[other.id].x, other.x, `${ctx}: 联机范围外邻居 ${other.id} x 不变`);
        assert.equal(multiRun.match.entities[other.id].z, other.z, `${ctx}: 联机范围外邻居 ${other.id} z 不变`);
      }

      // full 快照恢复到当前帧与逐帧 delta 视图一致（实体 active 与洞核心数值）。
      const fullAfter = createViewFromFull(multiRun.match.buildFull(fullYou('A'), acks));
      assert.equal(fullAfter.tick, 0, `${ctx}: full tick 应为 0`);
      for (const def of layout.entities.filter((d) => d.kind === 'prop')) {
        assert.equal(fullAfter.entities[def.id].active, multiRun.view.entities[def.id].active, `${ctx}: full ${def.id} active 一致`);
      }
      assert.equal(fullAfter.holes['A'].score, mHoleView.score, `${ctx}: full 洞分数一致`);
      assert.equal(fullAfter.holes['A'].combo, mHoleView.combo, `${ctx}: full 洞连击一致`);
      assert.equal(fullAfter.holes['A'].eaten, mHoleView.eaten, `${ctx}: full 洞 eaten 一致`);
    }
  }
});
