// 联机权威低分小物滚动补给回归：低分限定 / 冷却避让 / 唯一 ID 与预算 / 同种子与主 RNG 隔离 /
// full+delta 协议 / 原位复活与挂机避让 / 复活安全档内优先小物 / 重开重置。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PLAYER_COLORS,
  PROTECT_FRAMES,
  applyDelta,
  createViewFromFull,
  type FullSnapshot,
  type RoundLayout,
} from '../../shared/protocol';
import { buildRoundLayout } from '../src/layout';
import { Match, type MatchOptions, type MatchSeatConfig } from '../src/match';
import {
  SUPPLY_ANCHOR_CLEARANCE,
  SUPPLY_COOLDOWN_FRAMES,
  SUPPLY_INTERVAL_FRAMES,
  SUPPLY_SAFE_MARGIN,
  SupplyManager,
  isLowScorePropDef,
  supplyTargetTotal,
  supplyTotalBudget,
  supplyWaveBudget,
  type SupplyHoleView,
} from '../src/supply';
import { makeEntity, place, stepTo, testLayout, testMatch } from './helpers';

const FAR_SPAWNS = [
  { id: 'sp_1', x: -55, z: -32 },
  { id: 'sp_2', x: -55, z: -20 },
  { id: 'sp_3', x: -55, z: -8 },
  { id: 'sp_4', x: -55, z: 4 },
  { id: 'sp_5', x: -55, z: 16 },
  { id: 'sp_6', x: -55, z: 28 },
  { id: 'sp_7', x: 50, z: 30 },
  { id: 'sp_8', x: 55, z: 15 },
];

function supplyLayout(entities: RoundLayout['entities'], extra: Partial<RoundLayout> = {}): RoundLayout {
  return testLayout({
    bounds: { minX: -60, maxX: 60, minZ: -40, maxZ: 40 },
    entities,
    respawnPoints: [{ id: 'spawn_far', x: -55, z: -32 }],
    initialSpawns: FAR_SPAWNS,
    ...extra,
  });
}

function eightSeats(): MatchSeatConfig[] {
  return Array.from({ length: 8 }, (_, i) => {
    const c = PLAYER_COLORS[i % PLAYER_COLORS.length];
    return { playerId: `P${i}`, name: `P${i}`, isHuman: true, colorId: c.id, colorA: c.colorA, colorB: c.colorB, colorC: c.colorC };
  });
}

function lowProp(id: string, x: number, z: number, over: Partial<ReturnType<typeof makeEntity>> = {}) {
  return makeEntity({ id, kind: 'prop', variant: 'cone', x, z, size: 0.3, score: 8, solidR: 0.22, ...over });
}

const safeHole = (x: number, z: number, over: Partial<SupplyHoleView> = {}): SupplyHoleView => ({
  alive: true,
  x,
  z,
  r: 2,
  magnetUntil: 0,
  ...over,
});

test('低分限定：isLowScorePropDef 仅接受 kind=prop 且 size<=0.92 且 score<=40（低分上限），排除中大型/建筑/金箱/摊位/地标', () => {
  assert.equal(isLowScorePropDef(lowProp('ok', 0, 0, { size: 0.92, score: 40 })), true);
  assert.equal(isLowScorePropDef(lowProp('big', 0, 0, { size: 0.9201 })), false);
  assert.equal(isLowScorePropDef(lowProp('rich', 0, 0, { size: 0.3, score: 41 })), false);
  for (const kind of ['house', 'building', 'tall', 'landmark', 'gold', 'car', 'tree', 'ped', 'cargo', 'drop'] as const) {
    assert.equal(isLowScorePropDef(makeEntity({ id: `k_${kind}`, kind, size: 0.2, score: 1 })), false, kind);
  }
  const mixed = supplyLayout([
    lowProp('prop_small', 10, 0),
    lowProp('prop_high_score', 12, 0, { score: 41 }),
    lowProp('prop_too_big', 14, 0, { size: 0.95, score: 45 }),
    lowProp('prop_cart', 16, 0, { variant: 'cart', size: 1.55, score: 140 }),
    lowProp('prop_pond', 18, 0, { variant: 'pond', size: 2.15, score: 180 }),
    lowProp('prop_stall', 20, 0, { variant: 'market_stall', size: 1.35, score: 80 }),
    makeEntity({ id: 'bld', kind: 'house', x: 22, z: 0, size: 2.3, score: 260 }),
    makeEntity({ id: 'lm', kind: 'landmark', x: 24, z: 0, size: 4.1, score: 1500 }),
    makeEntity({ id: 'gold_x', kind: 'gold', x: 26, z: 0, size: 1.75, score: 520 }),
  ]);
  const mgr = new SupplyManager(mixed, 7, 8);
  assert.equal(mgr.poolSize, 1);
  assert.equal(mgr.isPoolId('prop_small'), true);
  for (const id of ['prop_high_score', 'prop_too_big', 'prop_cart', 'prop_pond', 'prop_stall', 'bld', 'lm', 'gold_x']) {
    assert.equal(mgr.isPoolId(id), false, `${id} 不应进入补给池`);
  }
  // 真实地图：所有候选均为低分小 prop，且存在被排除的中大型 prop/建筑/金箱。
  const real = buildRoundLayout(12345);
  const poolDefs = real.entities.filter(isLowScorePropDef);
  assert.ok(poolDefs.length > 200, '真实地图应有充足低分小物候选');
  assert.ok(poolDefs.every((d) => d.kind === 'prop' && d.size <= 0.92 + 1e-9 && d.score <= 40));
  assert.ok(real.entities.some((d) => d.kind === 'prop' && d.size > 0.92), '地图包含中大型 prop（不应被补给）');
});

test('驻点避让：原位落在出生/复活/道具/金箱驻点净空内的 prop 不进入补给池', () => {
  const layout = supplyLayout(
    [lowProp('near_anchor', 0, 0), lowProp('far_prop', 12, 0)],
    { respawnPoints: [{ id: 'spawn_anchor', x: 0, z: 0 }] },
  );
  const mgr = new SupplyManager(layout, 3, 8);
  assert.equal(mgr.poolSize, 1);
  assert.equal(mgr.isPoolId('near_anchor'), false);
  assert.equal(mgr.isPoolId('far_prop'), true);
  const due = mgr.noteEaten('near_anchor', 0);
  assert.equal(due, undefined, '非补给池对象被吞后不安排补给');
  assert.equal(SUPPLY_ANCHOR_CLEARANCE, 2.5);
});

test('冷却、安全避让与磁铁避让：未吞不补、未到期不补、活洞/磁铁范围内不补，离开后下个检查帧补；无 retimed 字段', () => {
  const prop = lowProp('prop_low', 10, 0, { rotY: 0.7 });
  const layout = supplyLayout([prop]);
  const mgr = new SupplyManager(layout, 123, 2);
  const entities: Record<string, { active: boolean; x: number; z: number }> = {
    prop_low: { active: false, x: 999, z: -999 },
  };
  const holeFar = safeHole(-30, 0);

  // 从未被吞过的 inactive 不补
  assert.deepEqual(mgr.tick(120, entities, [holeFar]).activated, []);

  const due = mgr.noteEaten('prop_low', 0);
  const expectedDue = Math.ceil((0 + SUPPLY_COOLDOWN_FRAMES) / SUPPLY_INTERVAL_FRAMES) * SUPPLY_INTERVAL_FRAMES;
  assert.equal(due, expectedDue);
  assert.equal(mgr.tick(119, entities, [holeFar]).activated.length, 0);

  // 活洞可吞范围 + 安全余量内（r=2, size=.3 → 2 + .084 + 2 = 4.084；距离 4 被拒）
  const blockDist = 2 + 0.3 * 0.28 + SUPPLY_SAFE_MARGIN - 0.1;
  const blocked = mgr.tick(expectedDue, entities, [safeHole(10 + blockDist, 0)]);
  assert.equal(blocked.activated.length, 0);
  assert.deepEqual(Object.keys(blocked), ['activated'], '不返回/广播 retimed');

  // 磁铁生效范围内即使超出普通可吞范围也不补
  const mgrMagnet = new SupplyManager(layout, 123, 2);
  mgrMagnet.noteEaten('prop_low', 0);
  const magnetBlocked = mgrMagnet.tick(expectedDue, entities, [safeHole(15, 0, { magnetUntil: 200 })]);
  assert.equal(magnetBlocked.activated.length, 0);
  // 磁铁到期后同位置安全，即可补出
  const afterMagnet = mgrMagnet.tick(200, entities, [safeHole(15, 0, { magnetUntil: 200 })]);
  assert.equal(afterMagnet.activated.length, 1);
  assert.deepEqual(afterMagnet.activated[0], { id: 'prop_low', x: 10, z: 0, rotY: 0.7 });

  // 普通安全位置：到期帧补出且回原出生位；同帧重复 tick 不重复选同一 ID
  const ok = mgr.tick(expectedDue, entities, [holeFar]);
  assert.equal(ok.activated.length, 1);
  assert.deepEqual(ok.activated[0], { id: 'prop_low', x: 10, z: 0, rotY: 0.7 });
  assert.equal(mgr.tick(expectedDue, entities, [holeFar]).activated.length, 0);
});

test('同一波同区多轮：ID 唯一、预算只在真实补出时扣减；从未被吞的 inactive 永远不补', () => {
  const props = Array.from({ length: 10 }, (_, i) =>
    lowProp(`prop_${i}`, 1 + i * 0.4, 1, { size: 0.3, score: 8 }),
  );
  const layout = supplyLayout(props);
  const mgr = new SupplyManager(layout, 11, 8);
  assert.equal(mgr.poolSize, 10);
  assert.equal(mgr.budget, supplyTotalBudget(10, 8));
  const entities: Record<string, { active: boolean; x: number; z: number }> = {};
  for (const p of props) entities[p.id] = { active: false, x: 999, z: 999 };
  // 仅前 9 个被吞，prop_9 保持从未被吞的 inactive
  for (let i = 0; i < 9; i++) {
    const due = mgr.noteEaten(`prop_${i}`, 0);
    assert.ok(due && due > 0);
  }
  const hole = safeHole(-30, 0);
  const out = mgr.tick(120, entities, [hole]);
  const ids = out.activated.map((a) => a.id);
  assert.ok(ids.length >= 2, `同区多轮应一次补出多个，实际 ${ids.length}`);
  assert.equal(new Set(ids).size, ids.length, '同一波 activated ID 不得重复');
  assert.equal(ids.includes('prop_9'), false, '从未被吞的 inactive 不得补给');
  const stats = mgr.stats(entities, [hole]);
  assert.equal(stats.supplied, ids.length, '预算按唯一真实补出数扣减');
  assert.equal(stats.remainingBudget, mgr.budget - ids.length);
  // 模拟 Match 在本 tick 返回后才 active=true：紧接着再 tick 不会重选/虚扣
  for (const id of ids) entities[id].active = true;
  const again = mgr.tick(140, entities, [hole]);
  assert.equal(again.activated.length, 0);
  assert.equal(mgr.stats(entities, [hole]).supplied, ids.length);
  assert.equal(mgr.stats(entities, [hole]).remainingBudget, mgr.budget - ids.length);
  // 即使调用方尚未写回 active，同一 tick 已选中的 ID 也因 readyAt 清零被跳过
  const fresh = new SupplyManager(layout, 11, 8);
  for (let i = 0; i < 9; i++) fresh.noteEaten(`prop_${i}`, 0);
  const first = fresh.tick(120, entitiesForInactive(props), [hole]).activated.map((a) => a.id);
  const second = fresh.tick(140, entitiesForInactive(props), [hole]).activated.map((a) => a.id);
  assert.equal(first.some((id) => second.includes(id)), false, '已补未回写 active 的 ID 不得跨 tick 重复补');
});

function entitiesForInactive(props: ReturnType<typeof lowProp>[]) {
  const entities: Record<string, { active: boolean; x: number; z: number }> = {};
  for (const p of props) entities[p.id] = { active: false, x: 0, z: 0 };
  return entities;
}

test('整局预算封顶：预算耗尽后不再补，noteEaten 不再给出回归帧', () => {
  const layout = supplyLayout([lowProp('only', 10, 0)]);
  const mgr = new SupplyManager(layout, 5, 2);
  assert.equal(mgr.budget, supplyTotalBudget(1, 2));
  assert.equal(mgr.budget, 1);
  const entities = { only: { active: false, x: 10, z: 0 } };
  assert.equal(mgr.noteEaten('only', 0), 120);
  const first = mgr.tick(120, entities, [safeHole(-30, 0)]);
  assert.equal(first.activated.length, 1);
  assert.equal(mgr.stats(entities, [safeHole(-30, 0)]).remainingBudget, 0);
  entities.only.active = true;
  entities.only.active = false;
  assert.equal(mgr.noteEaten('only', 140), undefined);
  assert.equal(mgr.tick(260, entities, [safeHole(-30, 0)]).activated.length, 0);
});

test('席位缩放：2–4 席目标/波次/预算保持低档不受满房抬高影响；6–8 席约 40% 目标且封顶克制', () => {
  assert.equal(supplyTargetTotal(300, 2), Math.round(300 * 0.14));
  assert.equal(supplyTargetTotal(300, 4), Math.round(300 * 0.18));
  assert.equal(supplyTargetTotal(300, 8), Math.round(300 * 0.4));
  assert.deepEqual([2, 3, 4, 5, 6, 7, 8].map((s) => supplyWaveBudget(s)), [2, 3, 3, 4, 8, 9, 10]);
  assert.equal(supplyTotalBudget(300, 2), Math.round(300 * 1.36));
  assert.equal(supplyTotalBudget(300, 4), Math.round(300 * 1.72));
  assert.equal(supplyTotalBudget(300, 8), Math.round(300 * 4.0));
  assert.ok(supplyTargetTotal(300, 8) > supplyTargetTotal(300, 6));
});

test('权威 full + delta + changedEntities：被吞下发 respawnAt，补给激活下发 active/坐标/rotY/0；同 ID 再激活可合并', () => {
  const props = [lowProp('p_a', 0, 0), lowProp('p_b', 1, 0), lowProp('p_c', 0, 1), lowProp('p_d', 1, 1)];
  const layout = supplyLayout(props);
  const opts: MatchOptions = { roomId: 'R', matchId: 'm_supply_proto', seed: 7, layout, seats: eightSeats() };
  const m = new Match(opts);
  const you = { playerId: 'P0', reconnectToken: 'tok', hostId: 'P0', spectator: false, lastProcessedSeq: 0 };
  const acks = { P0: 0 };
  const initialRng = (m as unknown as { rngState: number }).rngState;

  // 帧 0：P0 位于小物堆中心吃掉全部 4 个 low prop；其余席远离
  place(m, 0, 0.5, 0.5, { r: 3 });
  for (let i = 1; i < 8; i++) place(m, i, 40 + i, 30, { r: 1 });
  let view = createViewFromFull(m.buildFull(you, acks) as FullSnapshot);
  const step0 = m.stepFrame(0);
  const delta0 = m.buildDelta(step0, -1, acks);
  const applied0 = applyDelta(view, delta0);
  assert.ok(applied0.ok);
  if (!applied0.ok) return;
  view = applied0.view;
  const due = Math.ceil((0 + SUPPLY_COOLDOWN_FRAMES) / SUPPLY_INTERVAL_FRAMES) * SUPPLY_INTERVAL_FRAMES;
  for (const p of props) {
    assert.equal(m.entities[p.id].active, false);
    assert.equal(m.entities[p.id].respawnAt, due, '被吞后写回最早回归帧');
    assert.equal(view.entities[p.id].active, false);
    assert.equal(view.entities[p.id].respawnAt, due);
    assert.ok(delta0.entities.some((e) => e.id === p.id && e.active === false && e.respawnAt === due));
  }
  // 移开 P0，模拟磁铁/位移把失活实体坐标改掉，验证激活时归还原位
  place(m, 0, 35, 20, { r: 1 });
  for (const p of props) {
    m.entities[p.id].x = 888;
    m.entities[p.id].z = -777;
    m.entities[p.id].rotY = 2.5;
  }
  stepTo(m, due - 1);
  view = createViewFromFull(m.buildFull(you, acks) as FullSnapshot);
  assert.equal(view.tick, due - 1);
  const stepDue = m.stepFrame(due);
  const deltaDue = m.buildDelta(stepDue, due - 1, acks);
  const activated = stepDue.changedEntities.filter((e) => e.active);
  assert.ok(activated.length > 0, '到期补给帧应激活小物');
  assert.equal(activated.length, m.getSupplyStats().supplied, '激活数量与预算扣减一致');
  for (const e of activated) {
    const def = props.find((p) => p.id === e.id)!;
    assert.equal(e.active, true);
    assert.equal(e.x, def.x);
    assert.equal(e.z, def.z);
    assert.equal(e.rotY, def.rotY);
    assert.equal(e.respawnAt, 0);
    assert.equal(m.entities[e.id].x, def.x);
    assert.equal(m.entities[e.id].z, def.z);
    assert.equal(m.entities[e.id].respawnAt, 0);
    const raw = deltaDue.entities.find((d) => d.id === e.id)!;
    assert.ok(raw && raw.active === true && raw.x === def.x && raw.z === def.z);
  }
  const appliedDue = applyDelta(view, deltaDue);
  assert.ok(appliedDue.ok, 'BASE_MISMATCH 不应发生');
  if (!appliedDue.ok) return;
  view = appliedDue.view;
  for (const e of activated) {
    assert.equal(view.entities[e.id].active, true, '同 ID inactive→active 合并显示');
    assert.equal(view.entities[e.id].respawnAt, 0);
    assert.equal(view.entities[e.id].x, e.x);
    assert.equal(view.entities[e.id].z, e.z);
  }
  const full = m.buildFull(you, acks);
  for (const e of activated) {
    const fe = full.entities.find((x) => x.id === e.id)!;
    assert.equal(fe.active, true);
    assert.equal(fe.respawnAt, 0);
    assert.equal(fe.x, e.x);
    assert.equal(fe.z, e.z);
  }
  // 整段只有静态小物/真人席，无路线/道具/AI：补给独立 RNG 不扰动 Match 主 RNG 流
  assert.equal((m as unknown as { rngState: number }).rngState, initialRng);
});

test('同局同种子可重演；重开（新 Match）重置补给状态且旧局不受影响', () => {
  const props = [lowProp('p_a', 0, 0), lowProp('p_b', 1, 0), lowProp('p_c', 0, 1), lowProp('p_d', 1, 1)];
  const layout = supplyLayout(props);
  const opts: MatchOptions = { roomId: 'R', matchId: 'm_replay', seed: 9, layout, seats: eightSeats() };
  const run = (m: Match) => {
    place(m, 0, 0.5, 0.5, { r: 3 });
    for (let i = 1; i < 8; i++) place(m, i, 40 + i, 30, { r: 1 });
    m.stepFrame(0);
    place(m, 0, 35, 20, { r: 1 });
    const trace: string[] = [];
    for (let f = 1; f <= 240; f++) {
      const out = m.stepFrame(f);
      for (const e of out.changedEntities) if (props.some((p) => p.id === e.id)) trace.push(`${f}:${e.id}:${e.active ? 1 : 0}:${e.x},${e.z}`);
    }
    return { trace, stats: m.getSupplyStats(), entities: JSON.stringify(m.getEntityStates()) };
  };
  const a = new Match({ ...opts, matchId: 'm_run_a' });
  const b = new Match({ ...opts, matchId: 'm_run_a' });
  const ra = run(a);
  const rb = run(b);
  assert.deepEqual(ra.trace, rb.trace, '同种子同输入补给轨迹一致');
  assert.deepEqual(ra.stats, rb.stats);
  assert.equal(ra.entities, rb.entities);
  assert.ok(ra.stats.supplied > 0);
  const statsBefore = { ...ra.stats };
  // 重开：新 Match 同种子/布局，补给状态清零，不沿用上一局预算/冷却/RNG
  const fresh = new Match({ ...opts, matchId: 'm_run_a' });
  const freshStats = fresh.getSupplyStats();
  assert.equal(freshStats.supplied, 0);
  assert.equal(freshStats.remainingBudget, freshStats.budget);
  assert.equal(freshStats.activeTotal, freshStats.poolSize);
  const rf = run(fresh);
  assert.deepEqual(rf.trace, ra.trace, '重开后同输入可复现');
  assert.deepEqual(rf.stats, ra.stats);
  assert.deepEqual(a.getSupplyStats(), statsBefore, '旧局状态不受新局影响');
});

test('补给避让不产生额外 changedEntities 广播；活洞离开后下一检查帧恢复原位', () => {
  const prop = lowProp('p_camp', 10, 0);
  const layout = supplyLayout([prop]);
  const m = testMatch({ ids: ['A', 'B'], layout });
  place(m, 0, 10, 0, { r: 1 });
  place(m, 1, -30, 0, { r: 1 });
  m.stepFrame(0);
  assert.equal(m.entities.p_camp.active, false);
  const due = m.entities.p_camp.respawnAt;
  assert.ok(due > 0);
  // A 驻守原位：到期帧位于活洞可吞范围+安全余量内，不补且不广播无变化 respawnAt
  let blocked: ReturnType<Match['stepFrame']> | null = null;
  for (let f = 1; f <= due; f++) blocked = m.stepFrame(f);
  assert.equal(m.entities.p_camp.active, false);
  assert.equal(blocked!.changedEntities.some((e) => e.id === 'p_camp'), false);
  // A 离开后，下个 1 秒检查帧补出并回原位
  place(m, 0, -25, 0, { r: 1 });
  let out: ReturnType<Match['stepFrame']> | null = null;
  for (let f = due + 1; f <= due + SUPPLY_INTERVAL_FRAMES; f++) out = m.stepFrame(f);
  const ch = out!.changedEntities.find((e) => e.id === 'p_camp');
  assert.ok(ch && ch.active && ch.x === 10 && ch.z === 0 && ch.respawnAt === 0);
  assert.equal(m.entities.p_camp.active, true);
});

test('多人复活：远离大洞与保护期不变；安全性相差 2 格内优先附近仍有小物，超出仍优先更远安全点', () => {
  const foodProps = [lowProp('food_near_b1', -8.5, 2.5), lowProp('food_near_b2', -8.5, -2.5)];
  const layout = supplyLayout(foodProps, {
    respawnPoints: [
      { id: 'spawn_a', x: -10, z: 0 },
      { id: 'spawn_b', x: -8.5, z: 0 },
    ],
  });
  const m = testMatch({ ids: ['A', 'B'], layout });
  place(m, 0, 0, 0, { r: 2.8 });
  place(m, 1, 0.5, 0, { r: 1.0 });
  m.stepFrame(0);
  assert.equal(m.seats[1].alive, false);
  assert.equal(m.seats[1].respawnAt, 60);
  stepTo(m, 60);
  assert.equal(m.seats[1].alive, true);
  assert.equal(m.seats[1].x, -8.5, '威胁距离差 1.5<=2 时优先附近有小物的 spawn_b');
  assert.equal(m.seats[1].shieldUntil, 60 + PROTECT_FRAMES);

  const layoutFar = supplyLayout(foodProps, {
    respawnPoints: [
      { id: 'spawn_a', x: -10, z: 0 },
      { id: 'spawn_b', x: -8.5, z: 0 },
      { id: 'spawn_c', x: -13, z: 0 },
    ],
  });
  const m2 = testMatch({ ids: ['A', 'B'], layout: layoutFar });
  place(m2, 0, 0, 0, { r: 2.8 });
  place(m2, 1, 0.5, 0, { r: 1.0 });
  m2.stepFrame(0);
  stepTo(m2, 60);
  assert.equal(m2.seats[1].x, -13, '更远安全点（差 4.5>2）仍优先于有小物但更靠近大洞的点');
  assert.equal(m2.seats[1].shieldUntil, 60 + PROTECT_FRAMES);

  // 无威胁（nearestThreat=Infinity）：Infinity-Infinity 不得产生 NaN；同分按候选 id 升序。
  const layoutNoThreat = supplyLayout(
    [lowProp('food_hi', 5.5, 0, { score: 50 }), lowProp('food_lo', -5.5, 0, { score: 10 })],
    { respawnPoints: [{ id: 'spawn_02', x: 5, z: 0 }, { id: 'spawn_01', x: -5, z: 0 }] },
  );
  const m3 = testMatch({ ids: ['A', 'B'], layout: layoutNoThreat });
  place(m3, 0, 30, 0, { r: 0.5 });
  place(m3, 1, 30, 0, { r: 0.9, alive: false });
  m3.seats[1].respawnAt = 60;
  m3.seats[1].deathR = 0.92;
  stepTo(m3, 60);
  assert.equal(m3.seats[1].x, 5, '无威胁时 3r 内可吞总分高者优先（含 50 分小 prop）');
  const layoutTie = supplyLayout(
    [lowProp('food_a', 5.5, 2.5, { score: 10 }), lowProp('food_b', -5.5, 2.5, { score: 10 })],
    { respawnPoints: [{ id: 'spawn_02', x: 5, z: 0 }, { id: 'spawn_01', x: -5, z: 0 }] },
  );
  const m4 = testMatch({ ids: ['A', 'B'], layout: layoutTie });
  place(m4, 0, 30, 0, { r: 0.5 });
  place(m4, 1, 30, 0, { r: 0.9, alive: false });
  m4.seats[1].respawnAt = 60;
  m4.seats[1].deathR = 0.92;
  stepTo(m4, 60);
  assert.equal(m4.seats[1].x, -5, '无威胁且总分/小物相同时按候选 id 升序（Infinity 等距）');
});
