// 街区重建回归：原址独立 ID 静态定义、单独可复现种子、中后段窗口/冷却/分散分批、
// 活洞附近推迟、行人与活动物避让、被吞不二次重建、低/高成长路线（中档楼 vs 高门槛塔楼）、
// 单机双模式与好友房吞食计分/成长、联机 full/delta 与重连恢复、动态障碍网格、跨局重置。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FIXED_DT,
  MAX_RADIUS,
  growthArea,
  scoreMultiplier,
} from '../../src/game/sim/constants';
import {
  PLAYER_COLORS,
  applyDelta,
  createViewFromFull,
  type EntityDef,
  type MatchView,
  type NetEvent,
  type RoundLayout,
} from '../../shared/protocol';
import { generateMap, layoutFingerprint } from '../../src/game/sim/mapgen';
import { Simulation } from '../../src/game/sim/simulation';
import {
  REBUILD_ACTIVE_OVERLAP_MARGIN,
  REBUILD_CHECK_INTERVAL_SECONDS,
  REBUILD_COOLDOWN_SECONDS,
  REBUILD_HOLE_SAFE_BASE,
  REBUILD_HOLE_SAFE_FOOTPRINT_FACTOR,
  REBUILD_HOLE_SAFE_PER_RADIUS,
  REBUILD_MAX_ACTIVE,
  REBUILD_MAX_PER_CHECK,
  REBUILD_MIN_SPACING,
  REBUILD_MP_ACTIVE_MAX,
  REBUILD_MP_ACTIVE_MIN,
  REBUILD_MP_CHECK_INTERVAL_SECONDS,
  REBUILD_MP_END_BEFORE_SECONDS,
  REBUILD_MP_FAR_COOLDOWN_MAX,
  REBUILD_MP_FAR_COOLDOWN_MIN,
  REBUILD_MP_FAR_TIER_DISTANCE,
  REBUILD_MP_MAX_CYCLES,
  REBUILD_MP_MID_COOLDOWN_MAX,
  REBUILD_MP_MID_COOLDOWN_MIN,
  REBUILD_MP_MID_TIER_DISTANCE,
  REBUILD_MP_TOWER_ACTIVE_FRACTION,
  REBUILD_PED_CLEARANCE,
  REBUILD_TERRACE_HEIGHT_MAX,
  REBUILD_TERRACE_HEIGHT_MIN,
  REBUILD_TERRACE_SIZE_MAX,
  REBUILD_TERRACE_SIZE_MIN,
  REBUILD_TOWER_HEIGHT_MAX,
  REBUILD_TOWER_HEIGHT_MIN,
  REBUILD_TOWER_SIZE_MAX,
  REBUILD_TOWER_SIZE_MIN,
  REBUILD_TOWER_VARIANT,
  REBUILD_TERRACE_VARIANT,
  RebuildingSystem,
  REBUILD_ID_PREFIX,
  createRebuildDefs,
  isRebuildDef,
  isRebuildSourceDef,
  mpRebuildActiveCap,
  mpMaxRebuildCycles,
  mpRebuildDelay,
  mpRebuildMaxPerCheck,
  mpRebuildTowerActiveCap,
  mpRebuildWindow,
  isTowerRebuildDef,
  rebuildWindow,
  withRebuildDefs,
  withoutRebuildDefs,
} from '../../src/game/sim/rebuilding';
import { buildRoundLayout } from '../src/layout';
import { Match } from '../src/match';
import { balancedGrowthArea } from '../src/balance';
import { place, testSeat } from './helpers';

const DT = FIXED_DT;
const SEEDS = [0x51a7c0de, 12345, 4242, 1];

function playerOf(sim: Simulation) {
  const p = sim.state.holes.find((h) => h.isHuman);
  assert.ok(p, 'player hole must exist');
  return p;
}

function neutralizeAI(sim: Simulation): void {
  for (const h of sim.state.holes) {
    if (h.isHuman) continue;
    h.alive = false;
    h.respawnAt = 9999;
    h.vx = 0;
    h.vz = 0;
    h.ai = undefined;
  }
}

function deactivateWorld(sim: Simulation): void {
  for (const st of Object.values(sim.state.entities)) {
    st.active = false;
    st.grabbed = false;
    st.respawnAt = Infinity;
  }
  for (const ps of Object.values(sim.state.pickups)) {
    ps.active = false;
    ps.respawnAt = Infinity;
  }
}

function resetPlayer(sim: Simulation, x: number, z: number, r: number): void {
  const p = playerOf(sim);
  Object.assign(p, {
    x,
    z,
    vx: 0,
    vz: 0,
    r,
    alive: true,
    respawnAt: 0,
    shieldUntil: 1e9,
    score: 0,
    combo: 0,
    comboUntil: 0,
    doubleUntil: 0,
    magnetUntil: 0,
    boostUntil: 0,
    level: 0,
    eaten: 0,
  });
}

function activateSource(sim: Simulation, id: string): EntityDef {
  const def = sim.layout.entityMap[id];
  assert.ok(def, `missing source def ${id}`);
  Object.assign(sim.state.entities[id], {
    active: true,
    grabbed: false,
    respawnAt: 0,
    bumpAt: 0,
    x: def.x,
    z: def.z,
    rotY: def.rotY,
  });
  return def;
}

function farCornerFrom(px: number, pz: number): { x: number; z: number } {
  const corners = [
    { x: -75, z: -63 },
    { x: 73, z: -63 },
    { x: -75, z: 63 },
    { x: 73, z: 63 },
  ];
  let best = corners[0];
  let bestD = -1;
  for (const c of corners) {
    const d = Math.hypot(c.x - px, c.z - pz);
    if (d > bestD) {
      bestD = d;
      best = c;
    }
  }
  return best;
}

function cornerFarthestFromAll(points: Array<{ x: number; z: number }>): { x: number; z: number } {
  const corners = [
    { x: -75, z: -63 },
    { x: 73, z: -63 },
    { x: -75, z: 63 },
    { x: 73, z: 63 },
  ];
  let best = corners[0];
  let bestScore = -Infinity;
  for (const c of corners) {
    let minD = Infinity;
    for (const p of points) minD = Math.min(minD, Math.hypot(c.x - p.x, c.z - p.z));
    if (minD > bestScore) {
      bestScore = minD;
      best = c;
    }
  }
  return best;
}

function advanceTo(sim: Simulation, target: number): void {
  const limit = Math.ceil((target - sim.state.now) / DT) + 4;
  for (let i = 0; i < limit && sim.state.now < target - 1e-9 && sim.state.phase !== 'ended'; i++) {
    sim.step(DT, {});
  }
}

function eatSourceAt(sim: Simulation, sourceId: string, r: number) {
  const def = activateSource(sim, sourceId);
  resetPlayer(sim, def.x, def.z, Math.max(r, def.size + 0.01));
  const events = sim.step(DT, {});
  const eat = events.find((e) => e.type === 'eat' && e.entityId === sourceId);
  assert.ok(eat, `expected ${sourceId} to be swallowed`);
  const eatenAt = sim.state.now;
  const c = farCornerFrom(def.x, def.z);
  resetPlayer(sim, c.x, c.z, playerOf(sim).r);
  return { def, eatenAt, eat };
}

function rebuildIdOf(sourceId: string): string {
  return `${REBUILD_ID_PREFIX}${sourceId}`;
}

function makeOnlineMatch(
  seed: number,
  opts: { seatCount?: number; supplyEnabled?: boolean; layout?: RoundLayout; matchId?: string } = {},
): { layout: RoundLayout; match: Match } {
  const layout = opts.layout ?? buildRoundLayout(seed);
  const seatCount = Math.max(2, Math.min(8, opts.seatCount ?? 2));
  const fullSeats = Array.from({ length: seatCount }, (_, i) => {
    const c = PLAYER_COLORS[i % PLAYER_COLORS.length];
    return testSeat(`P${i + 1}`, { colorId: c.id, colorA: c.colorA, colorB: c.colorB, colorC: c.colorC });
  });
  const match = new Match({
    roomId: 'REBUILDRM',
    matchId: opts.matchId ?? `m_rebuild_${seed}`,
    seed,
    layout,
    seats: fullSeats,
    supplyEnabled: opts.supplyEnabled ?? false,
  });
  return { layout, match };
}

function activateMatchSource(layout: RoundLayout, match: Match, id: string): EntityDef {
  const def = layout.entities.find((d) => d.id === id);
  assert.ok(def, `missing source def ${id}`);
  const st = match.entities[id];
  assert.ok(st, `missing source state ${id}`);
  Object.assign(st, { active: true, x: def.x, z: def.z, rotY: def.rotY, respawnAt: 0 });
  return def;
}

function deactivateMatchWorld(match: Match): void {
  for (const st of Object.values(match.entities)) {
    st.active = false;
    st.respawnAt = 0;
  }
  for (const ps of Object.values(match.pickups)) {
    ps.active = false;
    ps.respawnAt = 0;
  }
}

function pinMatchSeatsFar(match: Match, points: Array<{ x: number; z: number }>): void {
  const c = cornerFarthestFromAll(points);
  for (const s of match.seats) {
    place(match, s.index, c.x, c.z, {
      r: 4.0,
      alive: true,
      shieldUntil: 1e9,
      score: 0,
      boostUntil: 0,
      doubleUntil: 0,
      magnetUntil: 0,
      combo: 0,
      comboUntil: 0,
    });
  }
}

function stepMatchTo(match: Match, targetFrame: number): void {
  while (match.tick < targetFrame && match.phase === 'playing') {
    match.stepFrame(match.tick + 1);
  }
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

test('重建静态定义：每栋普通楼原址一个独立 ID inactive 定义，原地图指纹/地标/金箱/空投/开局不变，种子可复现且跨模式一致', () => {
  for (const seed of SEEDS) {
    const base = generateMap(seed);
    const sim = new Simulation('race', 'playing', { mapSeed: seed, rngSeed: 0x2468ace });
    const layout = sim.layout;
    const baseDefs = base.entities;
    const rebuildDefs = layout.entities.filter(isRebuildDef);
    const sourceDefs = baseDefs.filter(isRebuildSourceDef);
    const expectedCount = baseDefs.filter((d) => d.kind === 'house' || d.kind === 'building' || d.kind === 'tall').length;

    assert.equal(rebuildDefs.length, expectedCount, `seed ${seed}: 每个普通楼址应有且仅有一个重建定义`);
    assert.equal(rebuildDefs.length, 46, `seed ${seed}: 真实城市普通楼数量`);
    assert.equal(layout.entities.length, baseDefs.length + rebuildDefs.length);
    // Original map entities are byte-identical prefix; rebuild defs appended only.
    assert.equal(JSON.stringify(layout.entities.slice(0, baseDefs.length)), JSON.stringify(baseDefs));
    // Original map fingerprint and objectives untouched by stripping rebuild additions.
    const stripped = withoutRebuildDefs(layout);
    assert.equal(layoutFingerprint(stripped), layoutFingerprint(base), `seed ${seed}: 原始地图指纹不变`);
    assert.deepEqual(stripped.entities, baseDefs);
    assert.deepEqual(layout.landmarkIds, base.landmarkIds);
    assert.deepEqual(layout.goldIds, base.goldIds);
    assert.deepEqual(layout.late, base.late);
    assert.deepEqual(layout.holes, base.holes, `seed ${seed}: 开局出生点不变`);

    const baseById = new Map(baseDefs.map((d) => [d.id, d]));
    const seenIds = new Set<string>();
    let towers = 0;
    let terraces = 0;
    for (const def of rebuildDefs) {
      assert.ok(!seenIds.has(def.id), `duplicate rebuild id ${def.id}`);
      assert.equal(seenIds.has(def.id), false);
      seenIds.add(def.id);
      assert.ok(def.id.startsWith(REBUILD_ID_PREFIX));
      const sourceId = def.id.slice(REBUILD_ID_PREFIX.length);
      const source = baseById.get(sourceId);
      assert.ok(source && isRebuildSourceDef(source), `${def.id} 必须对应真实普通楼原址`);
      assert.equal(def.x, source!.x);
      assert.equal(def.z, source!.z);
      assert.equal(def.rotY, source!.rotY);
      assert.equal(def.w, source!.w, `${def.id} 不得超出原地块 w`);
      assert.equal(def.d, source!.d, `${def.id} 不得超出原地块 d`);
      assert.equal(def.baseY, source!.baseY);
      assert.match(def.color, /^#[0-9a-f]{6}$/i);
      assert.match(def.color2 ?? '', /^#[0-9a-f]{6}$/i);
      assert.match(def.accent ?? '', /^#[0-9a-f]{6}$/i);
      assert.ok(def.score > 0 && def.solidR > 0);
      if (source!.kind === 'tall') {
        towers += 1;
        assert.equal(def.kind, 'tall');
        assert.equal(def.variant, REBUILD_TOWER_VARIANT);
        assert.ok(def.size >= REBUILD_TOWER_SIZE_MIN - 1e-9 && def.size <= REBUILD_TOWER_SIZE_MAX + 1e-9);
        assert.ok(def.size > 4.1 + 0.2, '塔楼门槛必须明显高于 4.1 地标');
        assert.ok(def.size <= 5.1 + 1e-9 && def.size <= MAX_RADIUS - 0.3, '塔楼必须低于当前 5.45 成长上限');
        assert.ok((def.h ?? 0) >= REBUILD_TOWER_HEIGHT_MIN - 1e-9 && (def.h ?? 0) <= REBUILD_TOWER_HEIGHT_MAX + 1e-9);
      } else {
        terraces += 1;
        assert.equal(def.kind, 'building');
        assert.equal(def.variant, REBUILD_TERRACE_VARIANT);
        assert.ok(def.size >= REBUILD_TERRACE_SIZE_MIN - 1e-9 && def.size <= REBUILD_TERRACE_SIZE_MAX + 1e-9);
        assert.ok(def.size < 4.1, '中档新楼应低于地标门槛');
        assert.ok((def.h ?? 0) >= REBUILD_TERRACE_HEIGHT_MIN - 1e-9 && (def.h ?? 0) <= REBUILD_TERRACE_HEIGHT_MAX + 1e-9);
      }
      // Never revive landmarks/gold/airdrop; rebuild defs are their own independent kinds.
      assert.notEqual(def.kind, 'landmark');
      assert.notEqual(def.kind, 'gold');
      assert.notEqual(def.kind, 'cargo');
      assert.notEqual(def.kind, 'drop');
      const st = sim.state.entities[def.id];
      assert.ok(st, `${def.id} 必须有实体状态`);
      assert.equal(st.active, false, `${def.id} 开局必须 inactive`);
      assert.equal(st.x, def.x);
      assert.equal(st.z, def.z);
    }
    assert.ok(towers > 0 && terraces > 0, '真实地图同时存在中档楼与高门槛塔楼候选');
    assert.equal(towers + terraces, rebuildDefs.length);
    assert.equal(sourceDefs.length, expectedCount);

    // Same seed reproducible, different seed changes seeded attributes.
    const defsAgain = createRebuildDefs(baseDefs, seed);
    assert.equal(JSON.stringify(defsAgain), JSON.stringify(rebuildDefs));
    const landmarkSim = new Simulation('landmark', 'playing', { mapSeed: seed, rngSeed: 0x1111 });
    assert.equal(
      JSON.stringify(landmarkSim.layout.entities.filter(isRebuildDef)),
      JSON.stringify(rebuildDefs),
      '同一 mapSeed 的两种模式共享相同静态重建定义',
    );
    // Online layout appends the same per-lot defs after original entities, keeping spawn/opening selection path.
    const online = buildRoundLayout(seed);
    assert.equal(JSON.stringify(online.entities.filter(isRebuildDef)), JSON.stringify(rebuildDefs), '联机/单机静态重建定义完全一致');
    assert.equal(new Set(online.entities.map((d) => d.id)).size, online.entities.length, '联机布局 ID 唯一');
    // Idempotent extension (no duplicate IDs if applied twice).
    const doubled = withRebuildDefs(layout, seed);
    assert.equal(doubled.entities.filter(isRebuildDef).length, rebuildDefs.length);
  }

  const seedA = generateMap(SEEDS[0]);
  const seedB = generateMap(SEEDS[1]);
  assert.notEqual(
    JSON.stringify(createRebuildDefs(seedA.entities, SEEDS[0])),
    JSON.stringify(createRebuildDefs(seedB.entities, SEEDS[1])),
    '不同种子应产生不同的重建属性/布局',
  );
});

test('无吞食不生楼：全程窗口内不激活任何重建实体；吞掉地标/金箱/空投不触发普通楼重建', () => {
  const seed = SEEDS[0];
  const sim = new Simulation('race', 'playing', { mapSeed: seed, rngSeed: 0x13572468 });
  neutralizeAI(sim);
  deactivateWorld(sim);
  const c = farCornerFrom(0, 0);
  resetPlayer(sim, c.x, c.z, 2.0);
  const rebuildIds = sim.layout.entityIds.filter((id) => sim.layout.entityMap[id] && isRebuildDef(sim.layout.entityMap[id]));
  assert.equal(rebuildIds.length, 46);
  for (let i = 0; i < Math.round(90 / DT); i++) {
    sim.step(DT, {});
    if (i % 300 === 0) {
      for (const id of rebuildIds) assert.equal(sim.state.entities[id].active, false, `无吞食时 ${id} 不应出现`);
    }
  }
  const stats = sim.getRebuildStats();
  assert.equal(stats.eatenSources, 0);
  assert.equal(stats.rebuiltTotal, 0);
  assert.equal(stats.activeRebuilt, 0);

  // Eat a landmark, an online-independent gold crate and late cargo/drop; none are tracked as rebuild sources.
  const sim2 = new Simulation('race', 'playing', { mapSeed: seed, rngSeed: 0x2222 });
  neutralizeAI(sim2);
  deactivateWorld(sim2);
  const landmark = sim2.layout.entities.find((d) => d.kind === 'landmark')!;
  const gold = sim2.layout.entities.find((d) => d.kind === 'gold')!;
  const cargo = sim2.layout.entities.find((d) => d.kind === 'cargo')!;
  const drop = sim2.layout.entities.find((d) => d.kind === 'drop')!;
  for (const def of [landmark, gold, cargo, drop]) {
    Object.assign(sim2.state.entities[def.id], { active: true, respawnAt: 0, x: def.x, z: def.z, grabbed: false });
    resetPlayer(sim2, def.x, def.z, 6.0 > MAX_RADIUS ? MAX_RADIUS : 6.0);
    playerOf(sim2).r = MAX_RADIUS;
    const evs = sim2.step(DT, {});
    assert.ok(evs.some((e) => e.type === 'eat' && e.entityId === def.id), `应真实吞掉 ${def.id}`);
    assert.equal(sim2.state.entities[def.id].active, false);
  }
  assert.equal(sim2.getRebuildStats().eatenSources, 0, '地标/金箱/空投不得进入重建源');
  // Advance to just past window start; no rebuilds, and eaten landmark is not revived.
  const c2 = farCornerFrom(landmark.x, landmark.z);
  resetPlayer(sim2, c2.x, c2.z, 1.0);
  advanceTo(sim2, rebuildWindow(sim2.state.duration).start + 3);
  for (const id of rebuildIds) {
    if (sim2.state.entities[id]) assert.equal(sim2.state.entities[id].active, false, `只有非普通楼被吞时 ${id} 不应出现`);
  }
  assert.equal(sim2.state.entities[landmark.id].active, false, '吞掉的地标不得被重建系统复活');
});

test('单机窗口/冷却/一次性激活生命周期：中后段才出现、吞后冷却、洞旁/终局前停止、被吞不二次重建', () => {
  const seed = SEEDS[2];
  // --- Start window gate + cooldown after actual swallowing ---
  const sim = new Simulation('race', 'playing', { mapSeed: seed, rngSeed: 0x3333 });
  neutralizeAI(sim);
  deactivateWorld(sim);
  // Choose a non-tall (terrace) source so the tower eatability gate is not involved.
  const source = sim.layout.entities.find((d) => isRebuildSourceDef(d) && d.kind === 'house')!;
  const sourceId = source.id;
  const rebuildId = rebuildIdOf(sourceId);
  const rebuildDef = sim.layout.entityMap[rebuildId];
  assert.ok(rebuildDef && isRebuildDef(rebuildDef));

  // Eat source before the window opens; cooldown elapses before window start.
  advanceTo(sim, 1);
  const { eatenAt } = eatSourceAt(sim, sourceId, 4.0);
  assert.equal(sim.state.entities[sourceId].active, false);
  assert.equal(sim.getRebuildStats().eatenSources, 1);
  const win = rebuildWindow(sim.state.duration);
  advanceTo(sim, win.start - 0.15);
  assert.equal(sim.state.entities[rebuildId].active, false, '中后段窗口开启前不得重建');
  advanceTo(sim, win.start + REBUILD_CHECK_INTERVAL_SECONDS + 0.2);
  assert.equal(sim.state.entities[rebuildId].active, true, '窗口开启且冷却到期后应激活原址新楼');
  const st = sim.state.entities[rebuildId];
  assert.equal(st.x, rebuildDef.x);
  assert.equal(st.z, rebuildDef.z);
  assert.equal(st.rotY, rebuildDef.rotY);
  assert.equal(st.respawnAt, 0);
  assert.equal(st.grabbed, false);
  assert.equal(sim.state.entities[sourceId].active, false, '原始楼不复活，只激活独立 ID');
  const stats1 = sim.getRebuildStats();
  assert.equal(stats1.rebuiltTotal, 1);
  assert.equal(stats1.activeRebuilt, 1);
  assert.equal(stats1.terraceRebuiltTotal, 1);
  assert.ok(eatenAt + REBUILD_COOLDOWN_SECONDS <= win.end);

  // Intermediate spacing/active cap checks while only this lot is swallowed must not duplicate.
  advanceTo(sim, win.start + 10);
  assert.equal(sim.getRebuildStats().rebuiltTotal, 1);
  assert.equal(stats1.towerSlots > 0 && stats1.terraceSlots > 0, true);

  // Eat the rebuilt building: scores/growth via normal eat path, then it must not rebuild a second time.
  const p = playerOf(sim);
  const beforeScore = p.score;
  const r0 = 4.2;
  resetPlayer(sim, rebuildDef.x, rebuildDef.z, r0);
  p.score = beforeScore;
  const eatEvents = sim.step(DT, {});
  const eatEv = eatEvents.find((e) => e.type === 'eat' && e.entityId === rebuildId);
  assert.ok(eatEv && eatEv.type === 'eat');
  assert.equal(eatEv.kind, rebuildDef.kind);
  assert.equal(eatEv.variant, rebuildDef.variant);
  assert.equal(eatEv.basePoints, rebuildDef.score);
  const expectedPoints = Math.round(rebuildDef.score * scoreMultiplier(1, false, sim.state.goldRushActive));
  assert.equal(eatEv.points, expectedPoints);
  assert.equal(sim.state.entities[rebuildId].active, false);
  const expectedR = Math.min(MAX_RADIUS, Math.sqrt(r0 * r0 + growthArea(rebuildDef.size)));
  assert.ok(Math.abs(p.r - expectedR) < 1e-9, '单机重建楼吞食成长走统一 growthArea');
  assert.ok(p.score >= beforeScore + expectedPoints);
  // Move hole far and run to end of window; no second rebuild from the same lot.
  const c = farCornerFrom(rebuildDef.x, rebuildDef.z);
  resetPlayer(sim, c.x, c.z, p.r);
  const beforeMaybe = sim.getRebuildStats().rebuiltTotal;
  advanceTo(sim, win.end - 1);
  assert.equal(sim.state.entities[rebuildId].active, false, '重建楼被吞后同一地块一局不得二次重建');
  assert.equal(sim.getRebuildStats().rebuiltTotal, beforeMaybe);
  assert.equal(sim.getRebuildStats().eatenSources, 1);

  // --- Cooldown after swallowing inside the active window ---
  const sim2 = new Simulation('race', 'playing', { mapSeed: seed, rngSeed: 0x4444 });
  neutralizeAI(sim2);
  deactivateWorld(sim2);
  const source2 = sim2.layout.entities.find((d) => isRebuildSourceDef(d) && d.kind === 'house' && d.id !== sourceId)!;
  const rebuildId2 = rebuildIdOf(source2.id);
  const win2 = rebuildWindow(sim2.state.duration);
  advanceTo(sim2, win2.start + 1);
  const { eatenAt: eatenAt2 } = eatSourceAt(sim2, source2.id, 4.0);
  // Move player far after eat (helper does). Wait until just before cooldown expires.
  advanceTo(sim2, eatenAt2 + REBUILD_COOLDOWN_SECONDS - 0.4);
  assert.equal(sim2.state.entities[rebuildId2].active, false, '吞食后冷却未满不得重建');
  // Remove any active entities and ensure hole far; advance past cooldown + next check grid.
  advanceTo(sim2, eatenAt2 + REBUILD_COOLDOWN_SECONDS + REBUILD_CHECK_INTERVAL_SECONDS + 0.4);
  assert.equal(sim2.state.entities[rebuildId2].active, true, '冷却满后的下一次检查应重建');
  assert.ok(eatenAt2 + REBUILD_COOLDOWN_SECONDS > win2.start);

  // --- Near living hole postpones until moved, and near-end stop prevents rebirth after window ---
  const sim3 = new Simulation('race', 'playing', { mapSeed: seed, rngSeed: 0x5555 });
  neutralizeAI(sim3);
  deactivateWorld(sim3);
  const source3 = sim3.layout.entities.find((d) => isRebuildSourceDef(d) && d.kind === 'house')!;
  const rebuildId3 = rebuildIdOf(source3.id);
  const rebuildDef3 = sim3.layout.entityMap[rebuildId3];
  const win3 = rebuildWindow(sim3.state.duration);
  advanceTo(sim3, 1);
  eatSourceAt(sim3, source3.id, 4.0);
  // Keep the player right beside the lot throughout the window.
  resetPlayer(sim3, rebuildDef3.x + 2.0, rebuildDef3.z, 4.0);
  advanceTo(sim3, win3.end - 0.5);
  assert.equal(sim3.state.entities[rebuildId3].active, false, '任一活洞附近必须推迟重建');
  // Move far only after window ended: still must not spawn.
  const c3 = farCornerFrom(rebuildDef3.x, rebuildDef3.z);
  resetPlayer(sim3, c3.x, c3.z, 1.0);
  advanceTo(sim3, win3.end + REBUILD_CHECK_INTERVAL_SECONDS + 1);
  assert.equal(sim3.state.entities[rebuildId3].active, false, '接近终局停止后不得再重建');
  assert.equal(sim3.getRebuildStats().rebuiltTotal, 0);
});

test('活洞与活动物体避让：任一活洞（含未移动 AI 洞）附近推迟，行人/活动物/拾取点/洞口清空后下批重建', () => {
  const seed = SEEDS[0];
  const sim = new Simulation('race', 'playing', { mapSeed: seed, rngSeed: 0x6666 });
  neutralizeAI(sim);
  deactivateWorld(sim);
  const source = sim.layout.entities.find((d) => isRebuildSourceDef(d) && d.kind === 'house')!;
  const rebuildId = rebuildIdOf(source.id);
  const def = sim.layout.entityMap[rebuildId];
  const win = rebuildWindow(sim.state.duration);
  advanceTo(sim, 1);
  eatSourceAt(sim, source.id, 4.0);
  // Park a living non-human hole (ai omitted so it does not move) beside the lot; player stays far.
  const ai = sim.state.holes.find((h) => !h.isHuman)!;
  const far = farCornerFrom(def.x, def.z);
  resetPlayer(sim, far.x, far.z, 1.0);
  ai.alive = true;
  ai.respawnAt = 0;
  ai.ai = undefined;
  ai.x = def.x + 1.5;
  ai.z = def.z;
  ai.vx = 0;
  ai.vz = 0;
  ai.r = 2.0;
  advanceTo(sim, win.start + 4.2);
  assert.equal(sim.state.entities[rebuildId].active, false, 'AI 活洞在附近也必须推迟');
  const required = REBUILD_HOLE_SAFE_BASE + ai.r * REBUILD_HOLE_SAFE_PER_RADIUS + Math.max((def.w ?? 4) / 2, (def.d ?? 4) / 2) * REBUILD_HOLE_SAFE_FOOTPRINT_FACTOR;
  assert.ok(Math.hypot(ai.x - def.x, ai.z - def.z) < required);
  // Dead hole near the lot is ignored; move it to exact site but kill it, then next check activates.
  ai.alive = false;
  ai.x = def.x;
  ai.z = def.z;
  advanceTo(sim, win.start + 4.2 + REBUILD_CHECK_INTERVAL_SECONDS);
  assert.equal(sim.state.entities[rebuildId].active, true, '目标地块没有活洞/活动物后应正常重建');

  // ---- Direct deterministic view tests for active pedestrians / moving cars / events / pickups / overlap ----
  const map = generateMap(seed);
  const augmented = withRebuildDefs(map, seed);
  const sys = new RebuildingSystem(augmented, seed);
  const src = augmented.entities.find((d) => isRebuildSourceDef(d) && d.kind === 'house')!;
  const rbId = rebuildIdOf(src.id);
  const rbDef = augmented.entityMap[rbId];
  const entityStates: Record<string, { active: boolean; x: number; z: number }> = {};
  for (const d of augmented.entities) entityStates[d.id] = { active: false, x: d.x, z: d.z };
  const holes = [{ alive: true, x: 70, z: 60, r: 1.0 }];
  const pickups: Record<string, { active: boolean }> = {};
  for (const p of augmented.pickups) pickups[p.id] = { active: false };
  const baseView = () => ({
    now: 50,
    duration: 120,
    holes,
    entities: JSON.parse(JSON.stringify(entityStates)) as typeof entityStates,
    pickups: JSON.parse(JSON.stringify(pickups)) as typeof pickups,
  });
  // Reproduce same eaten source/cooldown in a fresh system via `onBuildingEaten` (view builder uses new system).
  const makeSystem = () => {
    const s = new RebuildingSystem(augmented, seed);
    assert.equal(s.onBuildingEaten(src.id, 10), true);
    return s;
  };
  // Baseline: no obstacle -> activation at first check after cooldown (time 50 ready 22).
  {
    const s = makeSystem();
    const acts = s.step(baseView());
    assert.equal(acts.length, 1, '基线应激活目标重建楼');
    assert.equal(acts[0].id, rbId);
  }
  // Pedestrian active near site -> no activation.
  {
    const s = makeSystem();
    const ped = augmented.entities.find((d) => d.kind === 'ped')!;
    const v = baseView();
    Object.assign(v.entities[ped.id], { active: true, x: rbDef.x + 1.0, z: rbDef.z });
    assert.equal(s.step(v).length, 0, '活跃行人靠近原址应推迟');
    const v2 = baseView();
    Object.assign(v2.entities[ped.id], { active: true, x: rbDef.x + (rbDef.w ?? 4) / 2 + REBUILD_PED_CLEARANCE + 1.5, z: rbDef.z });
    // Remove active pickups/hole? hole far; should succeed once ped is far enough.
    assert.equal(s.step({ ...v2, now: 52 }).length, 1);
  }
  // Moving car active near site -> no activation; parked car at site (active) generic overlap -> no.
  {
    const s = makeSystem();
    const car = augmented.entities.find((d) => d.kind === 'car' && !!d.routeId)!;
    const v = baseView();
    Object.assign(v.entities[car.id], { active: true, x: rbDef.x + 0.5, z: rbDef.z });
    assert.equal(s.step(v).length, 0, '活跃行驶车靠近应推迟');
  }
  // Active event object near site -> no activation.
  {
    const s = makeSystem();
    const ev = augmented.entities.find((d) => d.kind === 'gold' || d.kind === 'cargo' || d.kind === 'drop')!;
    const v = baseView();
    Object.assign(v.entities[ev.id], { active: true, x: rbDef.x, z: rbDef.z });
    assert.equal(s.step(v).length, 0, '活跃金箱/空投靠近应推迟');
  }
  // Active pickup near site -> no activation.
  {
    const s = makeSystem();
    const v = baseView();
    const p = augmented.pickups[0];
    v.pickups[p.id].active = true;
    Object.assign(v.entities, v.entities);
    // Put pickup geometry via a custom layout overlay? baseView uses original pickups; choose a pickup nearest to a
    // building? Instead test direct active pickup by creating a layout with a pickup at the lot.
    const customLayout = {
      ...augmented,
      pickups: [...augmented.pickups, { id: 'pickup_lot_test', type: 'magnet' as const, x: rbDef.x, z: rbDef.z, baseY: 0 }],
    };
    const cs = new RebuildingSystem(customLayout, seed);
    cs.onBuildingEaten(src.id, 10);
    const cv = baseView();
    cv.pickups['pickup_lot_test'] = { active: true };
    assert.equal(cs.step(cv).length, 0, '活跃拾取点就在楼下应推迟');
    cv.pickups['pickup_lot_test'].active = false;
    assert.equal(cs.step({ ...cv, now: 52 }).length, 1);
  }
  // Active static prop dragged into the vacant footprint -> postponed by overlap margin.
  {
    const s = makeSystem();
    const prop = augmented.entities.find((d) => d.kind === 'prop' && !d.routeId)!;
    const v = baseView();
    Object.assign(v.entities[prop.id], { active: true, x: rbDef.x, z: rbDef.z });
    assert.equal(s.step(v).length, 0, '被拖入空地的活动静物应推迟');
    assert.ok(REBUILD_ACTIVE_OVERLAP_MARGIN > 0);
  }
  // Dispersed batch / active cap: eat several dispersed sources and check max active / spacing.
  {
    const s = new RebuildingSystem(augmented, seed);
    const sources = augmented.entities.filter((d) => isRebuildSourceDef(d) && d.kind !== 'tall');
    // Pick far-apart sources.
    const chosen: EntityDef[] = [];
    for (const cand of sources) {
      if (chosen.every((p) => Math.hypot(p.x - cand.x, p.z - cand.z) >= REBUILD_MIN_SPACING + 4)) chosen.push(cand);
      if (chosen.length >= 5) break;
    }
    assert.ok(chosen.length >= 4);
    for (const srcDef of chosen) assert.equal(s.onBuildingEaten(srcDef.id, 10), true);
    const v = baseView();
    // Use larger duration window check at time 50.
    const first = s.step(v);
    assert.ok(first.length >= 1 && first.length <= REBUILD_MAX_PER_CHECK);
    for (let i = 0; i < first.length; i++) {
      for (let j = i + 1; j < first.length; j++) {
        assert.ok(Math.hypot(first[i].x - first[j].x, first[i].z - first[j].z) >= REBUILD_MIN_SPACING - 1e-9, '同批重建应分散');
      }
      v.entities[first[i].id].active = true;
    }
    // Advance multiple checks; active rebuilt count must never exceed cap.
    let total = first.length;
    for (let t = 52; t <= 60; t += REBUILD_CHECK_INTERVAL_SECONDS) {
      const more = s.step({ ...v, now: t });
      for (const a of more) {
        assert.ok(total < REBUILD_MAX_ACTIVE || more.length === 0);
        v.entities[a.id].active = true;
        total += 1;
      }
      const activeNow = Object.values(v.entities).filter((e, idx) => isRebuildDef(augmented.entities[idx]) && e.active).length;
      assert.ok(activeNow <= REBUILD_MAX_ACTIVE, '同时活跃重建量不得超过上限');
    }
    assert.ok(total >= 1 && total <= REBUILD_MAX_ACTIVE);
  }
});

test('低成长/高成长路线：低成长只出可追赶中档楼、不可吃塔楼不提前刷；高阶洞达标后塔楼才出现；单机双模式吞食计分成长一致', () => {
  const seed = SEEDS[0];
  for (const mode of ['race', 'landmark'] as const) {
    const sim = new Simulation(mode, 'playing', { mapSeed: seed, rngSeed: 0x7777 });
    neutralizeAI(sim);
    deactivateWorld(sim);
    const tallSource = sim.layout.entities.find((d) => isRebuildSourceDef(d) && d.kind === 'tall')!;
    const houseSource = sim.layout.entities.find(
      (d) => isRebuildSourceDef(d) && d.kind === 'house' && Math.hypot(d.x - tallSource.x, d.z - tallSource.z) >= 18,
    )!;
    const towerId = rebuildIdOf(tallSource.id);
    const terraceId = rebuildIdOf(houseSource.id);
    const towerDef = sim.layout.entityMap[towerId];
    const terraceDef = sim.layout.entityMap[terraceId];
    const win = rebuildWindow(sim.state.duration);

    // Eat tall source at low radius (3.75) and wait for window start; resulting radius stays below tower min 4.35.
    advanceTo(sim, 1);
    eatSourceAt(sim, tallSource.id, tallSource.size + 0.01);
    const lowR = playerOf(sim).r;
    assert.ok(lowR < REBUILD_TOWER_SIZE_MIN - 0.15, `低成长半径 ${lowR.toFixed(2)} 应低于塔楼门槛`);
    assert.ok(lowR < towerDef.size);
    advanceTo(sim, win.start + REBUILD_CHECK_INTERVAL_SECONDS + 0.3);
    assert.equal(sim.state.entities[towerId].active, false, `${mode}: 无人能吃的塔楼不得刷出`);

    // Eat house source; mid-tier terrace should appear even while tower remains gated.
    const far = cornerFarthestFromAll([towerDef, terraceDef]);
    resetPlayer(sim, far.x, far.z, lowR);
    const houseEatenAt = sim.state.now;
    const cF = farCornerFrom(houseSource.x, houseSource.z);
    resetPlayer(sim, houseSource.x, houseSource.z, lowR);
    activateSource(sim, houseSource.id);
    const eatHouse = sim.step(DT, {}).some((e) => e.type === 'eat' && e.entityId === houseSource.id);
    assert.ok(eatHouse);
    resetPlayer(sim, cF.x, cF.z, playerOf(sim).r);
    const afterHouseR = playerOf(sim).r;
    assert.ok(afterHouseR < towerDef.size);
    advanceTo(sim, Math.max(houseEatenAt + REBUILD_COOLDOWN_SECONDS + REBUILD_CHECK_INTERVAL_SECONDS + 0.5, win.start + 2 * REBUILD_CHECK_INTERVAL_SECONDS + 0.5));
    assert.equal(sim.state.entities[terraceId].active, true, `${mode}: 中档追赶新楼应在低成长下激活`);
    assert.equal(sim.state.entities[towerId].active, false, `${mode}: 低成长期间塔楼继续推迟`);
    const tStats = sim.getRebuildStats();
    assert.equal(tStats.terraceRebuiltTotal, 1);
    assert.equal(tStats.towerRebuiltTotal, 0);

    // Escape: grow player beyond tower size but keep distant; next check activates tower.
    const c = farCornerFrom(towerDef.x, towerDef.z);
    resetPlayer(sim, c.x, c.z, MAX_RADIUS);
    advanceTo(sim, Math.min(win.end - 2, sim.state.now + REBUILD_CHECK_INTERVAL_SECONDS + 0.5));
    assert.equal(sim.state.entities[towerId].active, true, `${mode}: 高成长达标后高门槛塔楼可出现`);
    assert.ok(towerDef.size > 4.1 && towerDef.size <= MAX_RADIUS);
    assert.equal(sim.getRebuildStats().towerRebuiltTotal, 1);

    // Swallow the rebuilt terrace on one mode and verify unified score/growth/event; swallow tower too.
    const targetId = mode === 'race' ? terraceId : towerId;
    const targetDef = sim.layout.entityMap[targetId];
    const p = playerOf(sim);
    const rBefore = Math.max(targetDef.size, 4.0);
    const scoreBefore = p.score;
    resetPlayer(sim, targetDef.x, targetDef.z, rBefore);
    p.score = scoreBefore;
    const events = sim.step(DT, {});
    const ev = events.find((e) => e.type === 'eat' && e.entityId === targetId);
    assert.ok(ev && ev.type === 'eat', `${mode}: 重建实体应可被吞食`);
    assert.equal(ev.kind, targetDef.kind);
    assert.equal(ev.variant, targetDef.variant);
    assert.equal(ev.basePoints, targetDef.score);
    assert.equal(ev.points, Math.round(targetDef.score * scoreMultiplier(1, false, sim.state.goldRushActive)));
    const expectR = Math.min(MAX_RADIUS, Math.sqrt(rBefore * rBefore + growthArea(targetDef.size)));
    assert.ok(Math.abs(p.r - expectR) < 1e-9, `${mode}: 重建楼成长沿用统一公式`);
    assert.equal(sim.state.entities[targetId].active, false);
    assert.equal(sim.state.landmarksEaten, 0, '重建普通楼不改变地标目标进度');
  }
});

type EatEvent = Extract<NetEvent, { type: 'eat' }>;
function eatEventsOf(out: { events: NetEvent[] }, entityId: string): EatEvent[] {
  return out.events.filter((e): e is EatEvent => e.type === 'eat' && e.entityId === entityId);
}

function nextMatchCheckFrame(earliestSec: number, duration = 120): number {
  const startSec = mpRebuildWindow(duration).start;
  const interval = REBUILD_MP_CHECK_INTERVAL_SECONDS;
  const k = Math.max(0, Math.ceil((earliestSec - startSec) / interval - 1e-9));
  return Math.round((startSec + k * interval) * 20);
}

function placeSeatFar(match: Match, index: number, x: number, z: number, r = 4.0): void {
  place(match, index, x, z, {
    r,
    alive: true,
    shieldUntil: 1e9,
    combo: 0,
    comboUntil: 0,
    boostUntil: 0,
    doubleUntil: 0,
    magnetUntil: 0,
  });
}

test('联机完整生命周期：较早窗口/远处快速重建/暂停保持/delta/full/重连/同ID多轮二次冷却/实际次数统计/跨局重置', () => {
  const seed = SEEDS[1];
  const { layout, match } = makeOnlineMatch(seed, { seatCount: 2, supplyEnabled: false });
  deactivateMatchWorld(match);
  const acks = { P1: 0, P2: 0 };
  const rebuildDefs = layout.entities.filter(isRebuildDef);
  assert.equal(rebuildDefs.length, 46);
  const rebuildIds = new Set(rebuildDefs.map((d) => d.id));
  const full0 = match.buildFull(fullYou('P1'), acks);
  assert.equal(full0.protocolVersion, 1);
  for (const e of full0.entities) {
    if (rebuildIds.has(e.id)) assert.equal(e.active, false, `${e.id} 联机开局必须 inactive`);
  }
  assert.ok(full0.entities.some((e) => e.id.startsWith('gold_') && e.active === false));

  const source = layout.entities.find((d) => isRebuildSourceDef(d) && d.kind === 'house')!;
  const sourceId = source.id;
  const rebuildId = rebuildIdOf(sourceId);
  const rebuildDef = layout.entities.find((d) => d.id === rebuildId)!;
  const wins = mpRebuildWindow(120);
  assert.ok(wins.start < 42 && wins.end >= 118, '多人更早起补并延续到临近终局');
  assert.equal(REBUILD_MP_END_BEFORE_SECONDS, 1);
  assert.ok(REBUILD_MP_CHECK_INTERVAL_SECONDS <= 1);
  const far = cornerFarthestFromAll([source]);

  // Frame 0: seat P1 eats the source; P2 stays dead far away (one living hole for deterministic far tier).
  activateMatchSource(layout, match, sourceId);
  place(match, 0, source.x, source.z, { r: 4.0, alive: true, shieldUntil: 1e9, score: 0, combo: 0, comboUntil: 0, boostUntil: 0, doubleUntil: 0, magnetUntil: 0 });
  place(match, 1, far.x, far.z, { r: 1.0, alive: false });
  match.seats[1].respawnAt = 9999;
  const out0 = match.stepFrame(0);
  assert.ok(out0.events.some((e) => e.type === 'eat' && e.entityId === sourceId), '联机应真实吞掉原建筑');
  assert.equal(match.entities[sourceId].active, false);
  assert.equal(match.entities[rebuildId].active, false);
  assert.equal(match.getRebuildStats().eatenSources, 1);
  assert.equal(match.getRebuildStats().consumedTotal, 1);
  assert.equal(match.seats[0].score, source.score, '吞掉原楼正常计分');
  const baselineBuildings = match.seats[0].buildingsEaten;
  assert.equal(baselineBuildings, 1);
  placeSeatFar(match, 0, far.x, far.z, 4.0);

  // Mid-Wait pause: frame-based timers/state keep; stopPartyMovement does not disturb rebuilding.
  stepMatchTo(match, 300);
  const pauseStats = match.getRebuildStats();
  const pauseTick = match.tick;
  match.stopPartyMovement();
  assert.equal(match.tick, pauseTick);
  assert.deepEqual(match.getRebuildStats(), pauseStats);
  assert.equal(match.entities[rebuildId].active, false);

  const farDelay1 = mpRebuildDelay(sourceId, 0, true);
  assert.ok(farDelay1 >= REBUILD_MP_FAR_COOLDOWN_MIN && farDelay1 <= REBUILD_MP_FAR_COOLDOWN_MAX);
  // Vacant at frame 0; window starts at 24s frame 480, far delay <=6s already elapsed -> first check frame 480.
  const firstActFrame = nextMatchCheckFrame(Math.max(wins.start, farDelay1));
  assert.equal(firstActFrame, 480);
  stepMatchTo(match, firstActFrame - 1);
  assert.equal(match.entities[rebuildId].active, false);
  // Full snapshot mid-wait (before activation) + delta through activation + reconnect full after activation.
  let view: MatchView = createViewFromFull(match.buildFull(fullYou('P1'), acks));
  assert.equal(view.tick, firstActFrame - 1);
  assert.equal(view.entities[rebuildId].active, false);
  const actOut = match.stepFrame(firstActFrame);
  assert.equal(match.entities[rebuildId].active, true, '远处空地在窗口首个检查帧即快速重建');
  assert.ok(actOut.changedEntities.some((e) => e.id === rebuildId && e.active));
  let res = applyDelta(view, match.buildDelta(actOut, firstActFrame - 1, acks, true));
  assert.equal(res.ok, true);
  view = res.view;
  assert.equal(view.entities[rebuildId].active, true);
  assert.equal(view.entities[rebuildId].x, rebuildDef.x);
  assert.equal(view.entities[rebuildId].z, rebuildDef.z);
  const fullRecon = match.buildFull(fullYou('P1'), acks);
  const fresh = createViewFromFull(fullRecon);
  assert.equal(fresh.tick, firstActFrame);
  assert.equal(fresh.entities[rebuildId].active, true, '重连 full 应恢复已激活重建楼');
  assert.equal(fresh.entities[rebuildId].x, rebuildDef.x);
  assert.equal(fresh.entities[rebuildId].z, rebuildDef.z);
  assert.equal(match.getRebuildStats().rebuiltTotal, 1);
  assert.equal(match.getRebuildStats().activeRebuilt, 1);

  // Cycle 1 eat: same static ID disappears, score/growth once, then a second cooldown starts.
  const seatA = match.seats[0];
  const r0 = Math.max(rebuildDef.size + 0.05, 4.0);
  place(match, 0, rebuildDef.x, rebuildDef.z, {
    r: r0,
    alive: true,
    shieldUntil: 1e9,
    combo: 0,
    comboUntil: 0,
    boostUntil: 0,
    doubleUntil: 0,
    magnetUntil: 0,
  });
  const eat1Frame = firstActFrame + 1;
  const outEat1 = match.stepFrame(eat1Frame);
  const eat1 = eatEventsOf(outEat1, rebuildId);
  assert.equal(eat1.length, 1, '同一激活只发一次吞食分');
  assert.equal(eat1[0].kind, rebuildDef.kind);
  assert.equal(eat1[0].variant, rebuildDef.variant);
  assert.equal(eat1[0].points, rebuildDef.score);
  assert.equal(seatA.score, source.score + rebuildDef.score);
  assert.equal(seatA.buildingsEaten, baselineBuildings + 1);
  const expectedR1 = Math.min(MAX_RADIUS, Math.sqrt(r0 * r0 + balancedGrowthArea(rebuildDef.size, rebuildDef.kind, r0)));
  assert.ok(Math.abs(seatA.r - expectedR1) < 1e-9);
  assert.equal(match.entities[rebuildId].active, false);
  assert.equal(match.entities[rebuildId].respawnAt, 0);
  assert.equal(match.getRebuildStats().consumedTotal, 2);
  assert.equal(match.getRebuildStats().activeRebuilt, 0);
  assert.equal(match.getRebuildStats().rebuiltTotal, 1);
  placeSeatFar(match, 0, far.x, far.z, seatA.r);

  // Second cycle cooldown (new vacancy): same ID reactivates after distance-tiered delay; full/delta sync.
  const farDelay2 = mpRebuildDelay(sourceId, 1, true);
  assert.ok(farDelay2 >= REBUILD_MP_FAR_COOLDOWN_MIN && farDelay2 <= REBUILD_MP_FAR_COOLDOWN_MAX);
  const eatenAt2 = eat1Frame / 20;
  const secondActFrame = nextMatchCheckFrame(eatenAt2 + farDelay2);
  assert.ok(secondActFrame > eat1Frame + 20);
  stepMatchTo(match, secondActFrame - 1);
  assert.equal(match.entities[rebuildId].active, false, '第二次吞后重新进入冷却');
  // Mid-wait reconnect full sees inactive/cooldown state, then activation delta applies cleanly.
  view = createViewFromFull(match.buildFull(fullYou('P1'), acks));
  assert.equal(view.entities[rebuildId].active, false);
  const actOut2 = match.stepFrame(secondActFrame);
  assert.equal(match.entities[rebuildId].active, true, '同一地块同 ID 有限多轮重建（第2轮）');
  res = applyDelta(view, match.buildDelta(actOut2, secondActFrame - 1, acks, true));
  assert.equal(res.ok, true);
  view = res.view;
  assert.equal(view.entities[rebuildId].active, true);
  assert.equal(match.getRebuildStats().rebuiltTotal, 2, 'stats.rebuiltTotal 记录实际重建总次数');
  assert.equal(match.layout.entities.filter((d) => d.id === rebuildId).length, 1, '复用已定义 ID，不堆实体');
  assert.equal(Object.keys(match.entities).filter((id) => id === rebuildId).length, 1);

  // Cycle 2 eat -> third activation -> eat -> finite limit (no fourth rebuild).
  const scoreAfter1 = seatA.score;
  place(match, 0, rebuildDef.x, rebuildDef.z, {
    r: Math.max(rebuildDef.size + 0.05, 4.0),
    alive: true,
    shieldUntil: 1e9,
    combo: 0,
    comboUntil: 0,
    boostUntil: 0,
    doubleUntil: 0,
    magnetUntil: 0,
  });
  const eat2Frame = secondActFrame + 1;
  const outEat2 = match.stepFrame(eat2Frame);
  assert.equal(eatEventsOf(outEat2, rebuildId).length, 1);
  assert.equal(seatA.score, scoreAfter1 + rebuildDef.score);
  assert.equal(seatA.score, source.score + 2 * rebuildDef.score);
  assert.equal(seatA.buildingsEaten, baselineBuildings + 2);
  assert.equal(match.getRebuildStats().consumedTotal, 3);
  placeSeatFar(match, 0, far.x, far.z, seatA.r);

  const farDelay3 = mpRebuildDelay(sourceId, 2, true);
  const eatenAt3 = eat2Frame / 20;
  const thirdActFrame = nextMatchCheckFrame(eatenAt3 + farDelay3);
  stepMatchTo(match, thirdActFrame - 1);
  assert.equal(match.entities[rebuildId].active, false, '第三轮前仍重新冷却');
  match.stepFrame(thirdActFrame);
  assert.equal(match.entities[rebuildId].active, true, '有限多轮第3轮可再重建');
  assert.equal(match.getRebuildStats().rebuiltTotal, 3);
  assert.equal(match.getRebuildStats().towerRebuiltTotal + match.getRebuildStats().terraceRebuiltTotal, 3);

  place(match, 0, rebuildDef.x, rebuildDef.z, {
    r: Math.max(rebuildDef.size + 0.05, 4.0),
    alive: true,
    shieldUntil: 1e9,
    combo: 0,
    comboUntil: 0,
    boostUntil: 0,
    doubleUntil: 0,
    magnetUntil: 0,
  });
  const scoreBefore3 = seatA.score;
  const outEat3 = match.stepFrame(thirdActFrame + 1);
  assert.equal(eatEventsOf(outEat3, rebuildId).length, 1);
  assert.equal(seatA.score, scoreBefore3 + rebuildDef.score);
  assert.equal(seatA.score, source.score + 3 * rebuildDef.score);
  assert.equal(seatA.buildingsEaten, baselineBuildings + 3);
  assert.equal(match.entities[rebuildId].active, false);
  const consumedAtLimit = match.getRebuildStats().consumedTotal;
  assert.equal(consumedAtLimit, 3, '达到上限后再次被吞不再开启新一轮冷却');
  placeSeatFar(match, 0, far.x, far.z, seatA.r);
  seatA.alive = false;
  seatA.respawnAt = 9999;
  seatA.vx = 0;
  seatA.vz = 0;
  // Run out to near end of window: no fourth cycle and no duplicate entity/score.
  stepMatchTo(match, 2300);
  assert.equal(match.entities[rebuildId].active, false, '有限多轮耗尽后不再重建');
  assert.equal(match.getRebuildStats().rebuiltTotal, 3, 'stats 实际总次数保持 3（不会把多轮算错/重复）');
  assert.equal(seatA.score, source.score + rebuildDef.score * 3);
  assert.equal(seatA.buildingsEaten, baselineBuildings + 3);

  // Cross-match reset: new Match on same layout starts all rebuild defs inactive, stats zero.
  const { match: match2 } = makeOnlineMatch(seed, { seatCount: 2, supplyEnabled: false, layout, matchId: 'm_rebuild_reset' });
  const fullReset = match2.buildFull(fullYou('P1'), acks);
  for (const e of fullReset.entities) {
    if (rebuildIds.has(e.id)) assert.equal(e.active, false, `跨局重置后 ${e.id} 必须回到 inactive`);
  }
  assert.equal(match2.tick, -1);
  assert.equal(match2.getRebuildStats().rebuiltTotal, 0);
  assert.equal(match2.getRebuildStats().eatenSources, 0);
  assert.equal(match2.getRebuildStats().consumedTotal, 0);
});

test('多人按 2/4/8 人动态扩大同时在场上限与分批（按实际消耗递增，不超上限）', () => {
  assert.equal(mpRebuildActiveCap(2, 0), 4);
  assert.equal(mpRebuildActiveCap(4, 0), 8);
  assert.equal(mpRebuildActiveCap(8, 0), 16);
  assert.equal(REBUILD_MP_ACTIVE_MIN, 4);
  assert.ok(REBUILD_MP_ACTIVE_MAX >= 18);
  // Actual consumption raises caps/batch monotonically up to bounded ceilings.
  let prev = 0;
  for (let c = 0; c <= 40; c += 4) {
    const cap = mpRebuildActiveCap(8, c);
    assert.ok(cap >= prev && cap <= REBUILD_MP_ACTIVE_MAX);
    prev = cap;
  }
  assert.ok(mpRebuildActiveCap(8, 24) >= 18, '8 人充分消耗后同时在场量达到 18 档');
  assert.ok(mpRebuildMaxPerCheck(8, 24) >= 6);
  assert.ok(mpRebuildMaxPerCheck(8, 24) > mpRebuildMaxPerCheck(4, 24));
  assert.ok(mpRebuildMaxPerCheck(4, 24) > mpRebuildMaxPerCheck(2, 24));

  for (const seatCount of [2, 4, 8] as const) {
    const seed = SEEDS[0];
    const { layout, match } = makeOnlineMatch(seed, { seatCount, supplyEnabled: false });
    deactivateMatchWorld(match);
    const sources = layout.entities.filter(isRebuildSourceDef);
    assert.equal(sources.length, 46);
    // Scripted consumption in early frames: all 46 original buildings swallowed by the room.
    let cursor = 0;
    let frame = 0;
    while (cursor < sources.length) {
      for (let seat = 0; seat < seatCount && cursor < sources.length; seat++) {
        const src = sources[cursor++];
        activateMatchSource(layout, match, src.id);
        place(match, seat, src.x, src.z, {
          r: Math.max(4.0, src.size + 0.05),
          alive: true,
          shieldUntil: 1e9,
          score: 0,
          combo: 0,
          comboUntil: 0,
          boostUntil: 0,
          doubleUntil: 0,
          magnetUntil: 0,
        });
      }
      match.stepFrame(frame++);
    }
    assert.equal(match.getRebuildStats().eatenSources, 46, `${seatCount} 人: 46 栋原楼全部被吞`);
    assert.equal(match.getRebuildStats().consumedTotal, 46);
    assert.equal(match.getRebuildStats().maxCyclesPerSlot, mpMaxRebuildCycles(seatCount));
    assert.equal(mpMaxRebuildCycles(2), 3);
    assert.equal(mpMaxRebuildCycles(4), 4);
    assert.equal(mpMaxRebuildCycles(8), 6);
    // Keep every seat living/far at corners with a small radius (tower gate off; terraces fill the cap).
    const corners = [
      { x: -75, z: -63 }, { x: 73, z: -63 }, { x: -75, z: 63 }, { x: 73, z: 63 },
    ];
    for (let seat = 0; seat < seatCount; seat++) {
      const c = corners[seat % corners.length];
      placeSeatFar(match, seat, c.x + 0.15 * Math.floor(seat / corners.length), c.z, 2.0);
    }
    const cap = mpRebuildActiveCap(seatCount, 46);
    assert.equal(cap, seatCount === 2 ? 7 : seatCount === 4 ? 11 : 18, '按席位数+46次消耗计算动态上限');
    let observedMax = 0;
    let maxBatch = 0;
    const rebuildIds = new Set(layout.entities.filter(isRebuildDef).map((d) => d.id));
    const checkStart = Math.round(mpRebuildWindow(120).start * 20);
    while (match.tick < 800) {
      const f = match.tick + 1;
      const out = match.stepFrame(f, {});
      const activated = out.changedEntities.filter((e) => rebuildIds.has(e.id) && e.active);
      if (f >= checkStart) maxBatch = Math.max(maxBatch, activated.length);
      let activeRebuilt = 0;
      for (const id of rebuildIds) if (match.entities[id].active) activeRebuilt += 1;
      observedMax = Math.max(observedMax, activeRebuilt);
      assert.ok(activeRebuilt <= cap, `${seatCount} 人: 同时活跃重建量 ${activeRebuilt} 不得超过动态上限 ${cap}`);
    }
    assert.equal(observedMax, cap, `${seatCount} 人: 同时在场上限应被充分利用 (${cap})`);
    if (seatCount === 8) assert.ok(observedMax >= 12, '8 人场景同时在场重建楼达到 12–18 档');
    assert.ok(maxBatch <= mpRebuildMaxPerCheck(seatCount, 46), '单次检查批量不超过动态批量上限');
  }
});

test('多人距离分级与优先远处：远处 4–6s、中距 8–10s、近处硬安全持续延后，洞离开后远处优先下一批', () => {
  const seed = SEEDS[0];
  const augmented = withRebuildDefs(generateMap(seed), seed);
  const sources = augmented.entities.filter(isRebuildSourceDef);
  const src = sources.find((d) => d.kind === 'house')!;
  const rbId = rebuildIdOf(src.id);
  const makeView = (hole: { alive: boolean; x: number; z: number; r: number }, now: number) => {
    const entities: Record<string, { active: boolean; x: number; z: number }> = {};
    for (const d of augmented.entities) entities[d.id] = { active: false, x: d.x, z: d.z };
    const pickups: Record<string, { active: boolean }> = {};
    for (const p of augmented.pickups) pickups[p.id] = { active: false };
    return { now, duration: 120, holes: [hole], entities, pickups };
  };
  const runActivationAt = (holeAt: { x: number; z: number }, far: boolean) => {
    const sys = new RebuildingSystem(augmented, seed, { mode: 'multiplayer', seatCount: 2 });
    const eatAt = 25; // inside earlier multiplayer window; next checks after 24s every 2s
    assert.equal(sys.onBuildingEaten(src.id, eatAt), true);
    const delay = mpRebuildDelay(src.id, 0, far);
    const hole = { alive: true, x: holeAt.x, z: holeAt.z, r: 1.0 };
    let activatedAt = -1;
    const ents: Record<string, { active: boolean; x: number; z: number }> = {};
    for (const d of augmented.entities) ents[d.id] = { active: false, x: d.x, z: d.z };
    const pks: Record<string, { active: boolean }> = {};
    for (const p of augmented.pickups) pks[p.id] = { active: false };
    for (let f = 480; f <= 1600; f++) {
      const now = f / 20;
      const acts = sys.step({ now, duration: 120, holes: [hole], entities: ents, pickups: pks });
      if (acts.length) {
        assert.equal(activatedAt, -1);
        assert.equal(acts[0].id, rbId);
        activatedAt = now;
        ents[rbId].active = true;
        break;
      }
      if (now > 70) break;
    }
    return { delay, activatedAt };
  };
  // Far distance >=24 -> delay 4..6s; mid distance [16,24) -> delay 8..10s.
  const farRes = runActivationAt({ x: src.x + REBUILD_MP_FAR_TIER_DISTANCE + 8, z: src.z }, true);
  assert.ok(farRes.delay >= REBUILD_MP_FAR_COOLDOWN_MIN && farRes.delay <= REBUILD_MP_FAR_COOLDOWN_MAX);
  assert.ok(farRes.activatedAt >= 25 + farRes.delay - 1e-6);
  assert.ok(farRes.activatedAt <= 25 + farRes.delay + 2.01, '远处地块应在冷却到期后的下一次检查重建');
  const midDist = (REBUILD_MP_MID_TIER_DISTANCE + REBUILD_MP_FAR_TIER_DISTANCE) / 2;
  const midRes = runActivationAt({ x: src.x + midDist, z: src.z }, false);
  assert.ok(midRes.delay >= REBUILD_MP_MID_COOLDOWN_MIN && midRes.delay <= REBUILD_MP_MID_COOLDOWN_MAX);
  assert.ok(midRes.activatedAt > farRes.activatedAt, '远处地块重建快于中距');
  assert.ok(midRes.activatedAt >= 25 + midRes.delay - 1e-6);

  // Near band (<16, but outside hard safety for a small hole): continuously postponed while hole stays near.
  {
    const sys = new RebuildingSystem(augmented, seed, { mode: 'multiplayer', seatCount: 2 });
    assert.equal(sys.onBuildingEaten(src.id, 25), true);
    const ents: Record<string, { active: boolean; x: number; z: number }> = {};
    for (const d of augmented.entities) ents[d.id] = { active: false, x: d.x, z: d.z };
    const pks: Record<string, { active: boolean }> = {};
    for (const p of augmented.pickups) pks[p.id] = { active: false };
    const nearHole = { alive: true, x: src.x + 12, z: src.z, r: 1.0 };
    for (let f = 480; f < 1100; f++) {
      const acts = sys.step({ now: f / 20, duration: 120, holes: [nearHole], entities: ents, pickups: pks });
      assert.equal(acts.length, 0, '近处（硬安全距离外但近距带）持续延后不得重建');
    }
    assert.equal(ents[rbId].active, false);
    // Hole moves far away: next check should pick the now-far lot (elapsed already > far delay).
    const farHole = { alive: true, x: src.x + 60, z: src.z, r: 1.0 };
    let activatedAt = -1;
    for (let f = 1100; f < 1200; f++) {
      const acts = sys.step({ now: f / 20, duration: 120, holes: [farHole], entities: ents, pickups: pks });
      if (acts.length) {
        activatedAt = f / 20;
        ents[rbId].active = true;
        break;
      }
    }
    assert.ok(activatedAt > 0 && activatedAt <= 56.1, '洞离开近距后下一次检查即可重建');
  }

  // Hard safety preserved: a big hole inside its hard-safe radius never rebuilds the lot.
  {
    const sys = new RebuildingSystem(augmented, seed, { mode: 'multiplayer', seatCount: 2 });
    assert.equal(sys.onBuildingEaten(src.id, 25), true);
    const ents: Record<string, { active: boolean; x: number; z: number }> = {};
    for (const d of augmented.entities) ents[d.id] = { active: false, x: d.x, z: d.z };
    const pks: Record<string, { active: boolean }> = {};
    for (const p of augmented.pickups) pks[p.id] = { active: false };
    const safeR = REBUILD_HOLE_SAFE_BASE + 5.45 * REBUILD_HOLE_SAFE_PER_RADIUS + Math.max((src.w ?? 4) / 2, (src.d ?? 4) / 2) * REBUILD_HOLE_SAFE_FOOTPRINT_FACTOR;
    const holeDist = Math.max(8, safeR - 0.75);
    assert.ok(holeDist < safeR);
    const hole = { alive: true, x: src.x + holeDist, z: src.z, r: 5.45 };
    for (let f = 480; f < 1000; f++) {
      const acts = sys.step({ now: f / 20, duration: 120, holes: [hole], entities: ents, pickups: pks });
      assert.equal(acts.length, 0, '大活洞硬安全距离内始终不得重建');
    }
  }

  // Priority far over mid when both become eligible at the same check.
  {
    const midSrc = src;
    const farHole = { x: midSrc.x + 20, z: midSrc.z };
    let farSrc = sources.find(
      (d) =>
        d.kind !== 'tall' &&
        Math.hypot(d.x - farHole.x, d.z - farHole.z) >= REBUILD_MP_FAR_TIER_DISTANCE + 6 &&
        Math.hypot(d.x - midSrc.x, d.z - midSrc.z) >= 16,
    )!;
    assert.ok(farSrc, 'find far-separated source');
    const sys = new RebuildingSystem(augmented, seed, { mode: 'multiplayer', seatCount: 2 });
    const ents: Record<string, { active: boolean; x: number; z: number }> = {};
    for (const d of augmented.entities) ents[d.id] = { active: false, x: d.x, z: d.z };
    const pks: Record<string, { active: boolean }> = {};
    for (const p of augmented.pickups) pks[p.id] = { active: false };
    const hole = { alive: true, x: farHole.x, z: farHole.z, r: 1.0 };
    const dMid = mpRebuildDelay(midSrc.id, 0, false);
    const dFar = mpRebuildDelay(farSrc.id, 0, true);
    const targetCheckSec = 40; // grid multiple (24+2k)
    const midEatAt = targetCheckSec - dMid;
    const farEatAt = targetCheckSec - dFar;
    let ateMid = false;
    let ateFar = false;
    let activated: string[] = [];
    for (let f = 480; f <= 900; f++) {
      const now = f / 20;
      if (!ateMid && now >= midEatAt - 1e-6) {
        assert.equal(sys.onBuildingEaten(midSrc.id, now), true);
        ateMid = true;
      }
      if (!ateFar && now >= farEatAt - 1e-6) {
        assert.equal(sys.onBuildingEaten(farSrc.id, now), true);
        ateFar = true;
      }
      const acts = sys.step({ now, duration: 120, holes: [hole], entities: ents, pickups: pks });
      if (acts.length) {
        activated = acts.map((a) => a.id);
        for (const a of acts) ents[a.id].active = true;
        break;
      }
    }
    assert.ok(activated.includes(rebuildIdOf(farSrc.id)), '远处就绪地块应先补');
    assert.ok(activated.includes(rebuildIdOf(midSrc.id)), '同一检查可一并补中距地块');
    assert.equal(activated[0], rebuildIdOf(farSrc.id), '同批激活顺序优先远处');
  }
});

test('多人塔楼名额：已有可吃远处塔且场上无塔时首个名额优先选塔，同时保留中档楼，不让塔占满；无合格塔时空名额仍补中档楼', () => {
  const seed = SEEDS[2];
  const augmented = withRebuildDefs(generateMap(seed), seed);
  const sources = augmented.entities.filter(isRebuildSourceDef);
  const rebuildIds = new Set(augmented.entities.filter(isRebuildDef).map((d) => d.id));
  const makeEnts = () => {
    const ents: Record<string, { active: boolean; x: number; z: number }> = {};
    for (const d of augmented.entities) ents[d.id] = { active: false, x: d.x, z: d.z };
    return ents;
  };
  const makePks = () => {
    const pks: Record<string, { active: boolean }> = {};
    for (const p of augmented.pickups) pks[p.id] = { active: false };
    return pks;
  };

  // Case A: one tall + one far terrace both legal and eatable, active towers 0 -> tower is first activation,
  // and remaining slot still admits a terrace (no full tower monopoly).
  {
    const tall = sources.find((d) => d.kind === 'tall')!;
    const nearHole = { x: -75, z: -63, r: 5.45 };
    const house = sources.find((d) => d.kind === 'house' && Math.hypot(d.x - tall.x, d.z - tall.z) >= 16)!;
    assert.ok(house);
    // Place hole far from both (> far tier) on opposite side of their midpoint.
    const hole = { alive: true, x: 73, z: 63, r: 5.45 };
    const farHouse = sources.find((d) => d.kind === 'house' && Math.hypot(d.x - hole.x, d.z - hole.z) >= 28 && Math.hypot(d.x - tall.x, d.z - tall.z) >= 16);
    assert.ok(farHouse, 'find far eatable house');
    void nearHole;
    const sys = new RebuildingSystem(augmented, seed, { mode: 'multiplayer', seatCount: 2 });
    assert.equal(sys.onBuildingEaten(tall.id, 0), true);
    assert.equal(sys.onBuildingEaten(farHouse.id, 0), true);
    const ents = makeEnts();
    const pks = makePks();
    let acts: ReturnType<RebuildingSystem['step']> = [];
    for (let f = 480; f <= 520; f++) {
      acts = sys.step({ now: f / 20, duration: 120, holes: [hole], entities: ents, pickups: pks });
      if (acts.length) {
        for (const a of acts) ents[a.id].active = true;
        break;
      }
    }
    assert.ok(acts.length >= 1);
    assert.equal(acts[0].id, rebuildIdOf(tall.id), '场上有可吃远处塔且场上无塔时首个名额优先选塔');
    assert.ok(acts.some((a) => a.id === rebuildIdOf(farHouse.id)), '同批仍兼顾中档楼');
    const towerAct = acts.filter((a) => isTowerRebuildDef(augmented.entityMap[a.id])).length;
    assert.ok(towerAct <= 1);
  }

  // Case B: all tall sources + terraces swallowed, big hole -> active tower count capped by fraction,
  // terraces still fill remaining slots; repeated seeds ensure first tower not displaced by terraces.
  for (const s of [SEEDS[0], SEEDS[1], SEEDS[2], 4242]) {
    const aug = withRebuildDefs(generateMap(s), s);
    const srcs = aug.entities.filter(isRebuildSourceDef);
    const ents = makeEntsFrom(aug);
    const pks = makePksFrom(aug);
    const sys = new RebuildingSystem(aug, s, { mode: 'multiplayer', seatCount: 2 });
    for (const src of srcs) assert.equal(sys.onBuildingEaten(src.id, 0), true);
    const hole = { alive: true, x: -75, z: -63, r: MAX_RADIUS };
    let towerFirstFound = false;
    for (let f = 480; f <= 1400; f++) {
      const acts = sys.step({ now: f / 20, duration: 120, holes: [hole], entities: ents, pickups: pks });
      if (acts.length && !towerFirstFound) {
        assert.ok(acts.some((a) => isTowerRebuildDef(aug.entityMap[a.id])), `seed ${s}: 有合法可吃塔时首批必有塔`);
        towerFirstFound = true;
      }
      for (const a of acts) ents[a.id].active = true;
    }
    const st = sys.stats({ now: 75, duration: 120, entities: ents });
    let activeTowers = 0;
    let activeTerraces = 0;
    for (const d of aug.entities.filter(isRebuildDef)) {
      if (!ents[d.id].active) continue;
      if (isTowerRebuildDef(d)) activeTowers += 1;
      else activeTerraces += 1;
    }
    const cap = mpRebuildActiveCap(2, 46);
    const towerCap = mpRebuildTowerActiveCap(cap);
    assert.ok(towerFirstFound, `seed ${s}: 应至少出现一座塔楼`);
    assert.ok(activeTowers >= 1 && activeTowers <= towerCap, `seed ${s}: 塔楼数 ${activeTowers} 应在 1..${towerCap}`);
    assert.ok(activeTerraces >= 1, `seed ${s}: 中档楼仍保有供给`);
    assert.ok(st.towerRebuiltTotal <= towerCap && st.towerRebuiltTotal + st.terraceRebuiltTotal === st.rebuiltTotal);
    assert.ok(st.towerRebuiltTotal >= 1);
  }

  // Case C: tower exists but no hole is big enough -> tower gated, empty-slots are filled by terraces.
  {
    const tall = sources.find((d) => d.kind === 'tall')!;
    const house = sources.find((d) => d.kind === 'house' && Math.hypot(d.x - tall.x, d.z - tall.z) >= 16)!;
    const sys = new RebuildingSystem(augmented, seed, { mode: 'multiplayer', seatCount: 2 });
    assert.equal(sys.onBuildingEaten(tall.id, 0), true);
    assert.equal(sys.onBuildingEaten(house.id, 0), true);
    const ents = makeEnts();
    const pks = makePks();
    const hole = { alive: true, x: -75, z: -63, r: 2.0 };
    let activatedIds: string[] = [];
    for (let f = 480; f <= 700; f++) {
      const acts = sys.step({ now: f / 20, duration: 120, holes: [hole], entities: ents, pickups: pks });
      if (acts.length) {
        for (const a of acts) ents[a.id].active = true;
        activatedIds.push(...acts.map((a) => a.id));
      }
    }
    assert.ok(activatedIds.includes(rebuildIdOf(house.id)), '无合格塔时中档楼正常补出，空名额不闲置');
    assert.equal(activatedIds.includes(rebuildIdOf(tall.id)), false, '无合格塔时不得刷出无法吃的塔');
    assert.equal(sys.stats({ now: 40, duration: 120, entities: ents }).towerRebuiltTotal, 0);
  }
  void rebuildIds;
});

function makeEntsFrom(aug: ReturnType<typeof withRebuildDefs>): Record<string, { active: boolean; x: number; z: number }> {
  const ents: Record<string, { active: boolean; x: number; z: number }> = {};
  for (const d of aug.entities) ents[d.id] = { active: false, x: d.x, z: d.z };
  return ents;
}
function makePksFrom(aug: ReturnType<typeof withRebuildDefs>): Record<string, { active: boolean }> {
  const pks: Record<string, { active: boolean }> = {};
  for (const p of aug.pickups) pks[p.id] = { active: false };
  return pks;
}

test('联机低/高成长路线：低成长只出中档楼、塔楼被门槛推迟；半径达标后塔楼出现并可吞计分成长', () => {
  const seed = SEEDS[2];
  const { layout, match } = makeOnlineMatch(seed, { seatCount: 2, supplyEnabled: false });
  deactivateMatchWorld(match);
  const tallSource = layout.entities.find((d) => isRebuildSourceDef(d) && d.kind === 'tall')!;
  const houseSource = layout.entities.find(
    (d) => isRebuildSourceDef(d) && d.kind === 'house' && Math.hypot(d.x - tallSource.x, d.z - tallSource.z) >= 18,
  )!;
  const towerDef = layout.entities.find((d) => d.id === rebuildIdOf(tallSource.id))!;
  const terraceDef = layout.entities.find((d) => d.id === rebuildIdOf(houseSource.id))!;
  const towerId = towerDef.id;
  const terraceId = terraceDef.id;
  const far = cornerFarthestFromAll([tallSource, houseSource, towerDef, terraceDef]);
  // Eat both sources at frame 0/1 with modest radius; resulting radius stays below tower threshold.
  activateMatchSource(layout, match, tallSource.id);
  place(match, 0, tallSource.x, tallSource.z, { r: tallSource.size + 0.01, alive: true, shieldUntil: 1e9, score: 0, combo: 0, comboUntil: 0, boostUntil: 0, doubleUntil: 0, magnetUntil: 0 });
  place(match, 1, far.x, far.z, { r: 1.0, alive: false });
  match.seats[1].respawnAt = 9999;
  const out1 = match.stepFrame(0);
  assert.ok(out1.events.some((e) => e.type === 'eat' && e.entityId === tallSource.id));
  const lowR = match.seats[0].r;
  assert.ok(lowR < REBUILD_TOWER_SIZE_MIN - 0.1, `联机低成长半径 ${lowR.toFixed(2)} 应低于塔楼门槛`);
  placeSeatFar(match, 0, far.x, far.z, lowR);
  activateMatchSource(layout, match, houseSource.id);
  placeSeatFar(match, 0, houseSource.x, houseSource.z, match.seats[0].r);
  const out2 = match.stepFrame(1);
  assert.ok(out2.events.some((e) => e.type === 'eat' && e.entityId === houseSource.id));
  assert.ok(match.seats[0].r < towerDef.size, '低成长仍低于塔楼门槛');
  placeSeatFar(match, 0, far.x, far.z, match.seats[0].r);
  // Pass earlier multiplayer window + far/mid delay: terrace appears, tower remains gated.
  stepMatchTo(match, 700);
  assert.equal(match.entities[terraceId].active, true, '低成长联机房仍应刷出中档追赶楼');
  assert.equal(match.entities[towerId].active, false, '低成长联机房不得刷出无法吃的塔楼');
  assert.equal(match.getRebuildStats().terraceRebuiltTotal, 1);
  assert.equal(match.getRebuildStats().towerRebuiltTotal, 0);
  // Grow beyond tower size; next check activates tower.
  placeSeatFar(match, 0, far.x, far.z, MAX_RADIUS);
  stepMatchTo(match, 760);
  assert.equal(match.entities[towerId].active, true, '半径达标后塔楼应在下一批出现');
  assert.equal(match.getRebuildStats().towerRebuiltTotal, 1);
  // Eat tower and verify score/growth/event.
  place(match, 0, towerDef.x, towerDef.z, {
    r: Math.max(towerDef.size, 4.8),
    alive: true,
    shieldUntil: 1e9,
    combo: 0,
    comboUntil: 0,
    boostUntil: 0,
    doubleUntil: 0,
    magnetUntil: 0,
  });
  const r0 = match.seats[0].r;
  const scoreBefore = match.seats[0].score;
  const outTower = match.stepFrame(match.tick + 1);
  const towerEat = outTower.events.find((e) => e.type === 'eat' && e.entityId === towerId);
  assert.ok(towerEat && towerEat.type === 'eat');
  assert.equal(towerEat.kind, 'tall');
  assert.equal(towerEat.variant, REBUILD_TOWER_VARIANT);
  assert.equal(match.seats[0].score, scoreBefore + towerDef.score);
  const expR = Math.min(MAX_RADIUS, Math.sqrt(r0 * r0 + balancedGrowthArea(towerDef.size, 'tall', r0)));
  assert.ok(Math.abs(match.seats[0].r - expR) < 1e-9);
});

test('动态障碍网格：重建体激活后立即阻挡并推出行人（单机/联机），额外静态定义不影响出生与原始指纹', () => {
  const seed = SEEDS[0];
  // Single-player: ped grid is built while rebuild entity is inactive, then activated; must still push ped out.
  const sim = new Simulation('race', 'playing', { mapSeed: seed, rngSeed: 0x8888 });
  neutralizeAI(sim);
  deactivateWorld(sim);
  // Let ped grid build with one active ped while rebuild defs are inactive.
  const pedDef = sim.layout.entities.find((d) => d.kind === 'ped')!;
  const pedSt = sim.state.entities[pedDef.id];
  pedSt.active = true;
  pedSt.x = 70;
  pedSt.z = 60;
  pedSt.pedMode = 'walk';
  const far = farCornerFrom(0, 0);
  resetPlayer(sim, far.x, far.z, 1.0);
  for (let i = 0; i < 5; i++) sim.step(DT, {});
  // Now deactivate ped and run normal rebuild activation for a source.
  pedSt.active = false;
  const source = sim.layout.entities.find((d) => isRebuildSourceDef(d) && d.kind === 'house')!;
  const rebuildDef = sim.layout.entityMap[rebuildIdOf(source.id)];
  advanceTo(sim, 1);
  eatSourceAt(sim, source.id, 4.0);
  const win = rebuildWindow(sim.state.duration);
  advanceTo(sim, win.start + REBUILD_CHECK_INTERVAL_SECONDS + 0.2);
  assert.equal(sim.state.entities[rebuildDef.id].active, true);
  // Put a ped inside the newly active footprint; next step should resolve it out of the AABB.
  pedSt.active = true;
  pedSt.pedMode = 'walk';
  pedSt.x = rebuildDef.x;
  pedSt.z = rebuildDef.z;
  pedSt.vx = 0;
  pedSt.vz = 0;
  sim.step(DT, {});
  const clear = 0.23;
  const ex = (rebuildDef.w ?? 4) / 2 + clear;
  const ez = (rebuildDef.d ?? 4) / 2 + clear;
  const inside = Math.abs(pedSt.x - rebuildDef.x) < ex - 1e-4 && Math.abs(pedSt.z - rebuildDef.z) < ez - 1e-4;
  assert.equal(inside, false, '激活重建楼后行人不应留在其碰撞框内');
  assert.ok(Math.abs(pedSt.x - rebuildDef.x) >= ex - 1e-3 || Math.abs(pedSt.z - rebuildDef.z) >= ez - 1e-3);

  // Online: same obstacle grid behavior after activation.
  const { layout, match } = makeOnlineMatch(seed, { supplyEnabled: false });
  deactivateMatchWorld(match);
  pinMatchSeatsFar(match, []);
  const oPed = layout.entities.find((d) => d.kind === 'ped')!;
  const oPedSt = match.entities[oPed.id];
  oPedSt.active = true;
  oPedSt.x = 70;
  oPedSt.z = 60;
  stepMatchTo(match, 5);
  oPedSt.active = false;
  const oSource = layout.entities.find((d) => isRebuildSourceDef(d) && d.kind === 'house')!;
  const oRebuild = layout.entities.find((d) => d.id === rebuildIdOf(oSource.id))!;
  stepMatchTo(match, 820);
  activateMatchSource(layout, match, oSource.id);
  place(match, 0, oSource.x, oSource.z, { r: 4.0, alive: true, shieldUntil: 1e9, score: 0, combo: 0, comboUntil: 0, boostUntil: 0, doubleUntil: 0, magnetUntil: 0 });
  match.stepFrame(821);
  const farO = farCornerFrom(oRebuild.x, oRebuild.z);
  place(match, 0, farO.x, farO.z, { r: 4.0, alive: true, shieldUntil: 1e9 });
  stepMatchTo(match, 1080);
  assert.equal(match.entities[oRebuild.id].active, true);
  oPedSt.active = true;
  oPedSt.x = oRebuild.x;
  oPedSt.z = oRebuild.z;
  oPedSt.vx = 0;
  oPedSt.vz = 0;
  oPedSt.pedMode = 'walk';
  match.stepFrame(match.tick + 1);
  const oex = (oRebuild.w ?? 4) / 2 + clear;
  const oez = (oRebuild.d ?? 4) / 2 + clear;
  const oInside = Math.abs(oPedSt.x - oRebuild.x) < oex - 1e-3 && Math.abs(oPedSt.z - oRebuild.z) < oez - 1e-3;
  assert.equal(oInside, false, '联机激活重建楼后行人不应留在其碰撞框内');

  // Cross-round single-player reset: rebuild states inactive, stats reset, same seed reproducible.
  sim.reset('race', 'playing', { mapSeed: seed, rngSeed: 0x8888 });
  const resetStats = sim.getRebuildStats();
  assert.equal(resetStats.rebuiltTotal, 0);
  assert.equal(resetStats.eatenSources, 0);
  for (const d of sim.layout.entities.filter(isRebuildDef)) {
    assert.equal(sim.state.entities[d.id].active, false, `重开后 ${d.id} 必须回 inactive`);
  }
  assert.equal(sim.getSnapshot().entities.filter((e) => isRebuildDef(sim.layout.entityMap[e.id])).length, 46);
});

test('多人有限多轮上限按人数扩大（8 席 6 轮）：同 ID 反复吞后重冷却，耗尽后不再补，stats 为实际次数', () => {
  const seed = SEEDS[0];
  const augmented = withRebuildDefs(generateMap(seed), seed);
  const src = augmented.entities.find((d) => isRebuildSourceDef(d) && d.kind === 'house')!;
  const rbId = rebuildIdOf(src.id);
  const sys = new RebuildingSystem(augmented, seed, { mode: 'multiplayer', seatCount: 8 });
  assert.equal(sys.stats({ now: 0, duration: 120, entities: {} }).maxCyclesPerSlot, 6);
  const ents: Record<string, { active: boolean; x: number; z: number }> = {};
  for (const d of augmented.entities) ents[d.id] = { active: false, x: d.x, z: d.z };
  const pks: Record<string, { active: boolean }> = {};
  for (const p of augmented.pickups) pks[p.id] = { active: false };
  const hole = { alive: true, x: -75, z: -63, r: 4.0 };
  assert.equal(sys.onBuildingEaten(src.id, 0), true);
  const activations: number[] = [];
  const rebuiltEatAccepted: boolean[] = [];
  for (let frame = 0; frame < 2400; frame++) {
    const now = frame / 20;
    if (ents[rbId].active) {
      ents[rbId].active = false;
      rebuiltEatAccepted.push(sys.onBuildingEaten(rbId, now));
    }
    const acts = sys.step({ now, duration: 120, holes: [hole], entities: ents, pickups: pks });
    for (const a of acts) {
      ents[a.id].active = true;
      activations.push(now);
    }
  }
  assert.equal(activations.length, 6, '8 席单地块最多实际重建 6 轮');
  assert.deepEqual(rebuiltEatAccepted.slice(0, 5), [true, true, true, true, true], '前 5 次吞掉重建楼都开启下一轮冷却');
  assert.equal(rebuiltEatAccepted[5], false, '第 6 次吞掉后达到上限不再开启冷却');
  const st = sys.stats({ now: 119, duration: 120, entities: ents });
  assert.equal(st.rebuiltTotal, 6, 'stats.rebuiltTotal 记录实际重建总次数而不是地块数');
  assert.equal(st.eatenSources, 1);
  assert.equal(st.consumedTotal, 6, '实际清空事件 = 原楼 1 次 + 开启后续冷却的 5 次重建被吞');
  assert.equal(st.maxCyclesPerSlot, 6);
  assert.equal(st.towerRebuiltTotal + st.terraceRebuiltTotal, 6);
  // 4-seat room is bounded to 4 cycles, 2-seat to 3 (verified via helper + stats).
  for (const [seats, cycles] of [[2, 3], [4, 4], [6, 5], [8, 6]] as const) {
    assert.equal(mpMaxRebuildCycles(seats), cycles);
    const s2 = new RebuildingSystem(augmented, seed, { mode: 'multiplayer', seatCount: seats });
    assert.equal(s2.stats({ now: 0, duration: 120, entities: {} }).maxCyclesPerSlot, cycles);
  }
});

test('独立种子可复现且不扰动主随机流：同种子同操作激活序列一致，单机 rngState 不被重建消耗', () => {
  const seed = SEEDS[0];
  const map = generateMap(seed);
  const augmented = withRebuildDefs(map, seed);
  const sources = augmented.entities.filter((d) => isRebuildSourceDef(d) && d.kind !== 'tall');
  const chosen: EntityDef[] = [];
  for (const cand of sources) {
    if (chosen.every((p) => Math.hypot(p.x - cand.x, p.z - cand.z) >= REBUILD_MIN_SPACING + 4)) chosen.push(cand);
    if (chosen.length >= 6) break;
  }
  assert.ok(chosen.length >= 5);
  const runSystem = (runtimeSeed: number) => {
    const s = new RebuildingSystem(augmented, runtimeSeed);
    for (const src of chosen) assert.equal(s.onBuildingEaten(src.id, 10), true);
    const entities: Record<string, { active: boolean; x: number; z: number }> = {};
    for (const d of augmented.entities) entities[d.id] = { active: false, x: d.x, z: d.z };
    const pickups: Record<string, { active: boolean }> = {};
    for (const p of augmented.pickups) pickups[p.id] = { active: false };
    const holes = [{ alive: true, x: 73, z: 63, r: 5.45 }];
    const log: Array<{ now: number; ids: string[] }> = [];
    for (let now = 48; now <= 64; now += REBUILD_CHECK_INTERVAL_SECONDS) {
      const acts = s.step({ now, duration: 120, holes, entities, pickups });
      for (const a of acts) entities[a.id].active = true;
      if (acts.length) log.push({ now, ids: acts.map((a) => a.id).sort() });
    }
    return { log, stats: s.stats({ now: 65, duration: 120, entities }) };
  };
  const a = runSystem(seed);
  const b = runSystem(seed);
  assert.deepEqual(a, b, '同种子重建批次/对象序列应完全可复现');
  assert.ok(a.log.length >= 1);
  for (const entry of a.log) assert.ok(entry.ids.length <= REBUILD_MAX_PER_CHECK);

  // Single-player main gameplay RNG untouched by rebuild activation.
  const simA = new Simulation('race', 'playing', { mapSeed: seed, rngSeed: 0xabcdef });
  neutralizeAI(simA);
  deactivateWorld(simA);
  const src = simA.layout.entities.find((d) => isRebuildSourceDef(d) && d.kind === 'house')!;
  const rbId = rebuildIdOf(src.id);
  advanceTo(simA, 1);
  const rngBefore = simA.state.rngState >>> 0;
  eatSourceAt(simA, src.id, 4.0);
  const win = rebuildWindow(simA.state.duration);
  advanceTo(simA, win.start + REBUILD_CHECK_INTERVAL_SECONDS + 0.3);
  assert.equal(simA.state.entities[rbId].active, true);
  assert.equal(simA.state.rngState >>> 0, rngBefore, '重建独立 RNG 不得消耗单机主 rngState');
});
