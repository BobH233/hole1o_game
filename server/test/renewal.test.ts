// 单机资源循环回归：只补充被吞掉的低分小 prop、延迟/上限/分布、避让洞口、
// 磁铁归位、复活点偏好与原有死亡/保护规则、重开/同种子/双模式/多种子后半场供给。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FIXED_DT,
  HOLE_EAT_RATIO,
  PLAYER_DEATH_SCORE_PENALTY,
  PLAYER_RESPAWN_DELAY,
  PLAYER_RESPAWN_FACTOR,
  PLAYER_SHIELD_TIME,
} from '../../src/game/sim/constants';
import { PLAY_BOUNDS } from '../../src/game/sim/layout';
import {
  RENEWAL_CHECK_INTERVAL,
  RENEWAL_DELAY_MIN,
  RENEWAL_DELAY_MAX,
  RENEWAL_MAX_PER_CHECK,
  RENEWAL_PER_DISTRICT_INTERVAL,
  RENEWAL_SAFE_BASE,
  RENEWAL_SAFE_PER_RADIUS,
  RENEWAL_SAFE_PLAYER_EXTRA,
  isRenewableProp,
  renewalDistrictOf,
} from '../../src/game/sim/renewal';
import { Simulation } from '../../src/game/sim/simulation';
import type { EntityDef, HoleState, SimEvent, SimState } from '../../src/game/sim/types';

const DT = FIXED_DT;
const SEEDS = [0x51a7c0de, 4024384143, 2144502216].map((s) => s >>> 0);

function makeSim(mode: 'race' | 'landmark', seed = SEEDS[0], rngSeed = seed): Simulation {
  return new Simulation(mode, 'playing', { mapSeed: seed >>> 0, rngSeed: rngSeed >>> 0 });
}

function stepFor(sim: Simulation, seconds: number, commands: Record<string, { seq: number; moveX: number; moveZ: number }> = {}): SimEvent[] {
  const events: SimEvent[] = [];
  const steps = Math.round(seconds / DT);
  for (let i = 0; i < steps; i++) events.push(...sim.step(DT, commands));
  return events;
}

function deactivateAll(sim: Simulation): void {
  for (const st of Object.values(sim.state.entities)) {
    st.active = false;
    st.grabbed = false;
    st.respawnAt = Infinity;
  }
}

function neutralizeAI(sim: Simulation): void {
  for (const h of sim.state.holes) {
    if (h.isHuman) continue;
    Object.assign(h, { alive: false, respawnAt: 999, vx: 0, vz: 0, shieldUntil: 0 });
    if (h.ai) {
      h.ai.targetId = null;
      h.ai.chaseId = null;
      h.ai.threatId = null;
      h.ai.pickupId = null;
      h.ai.thinkAt = 999;
      h.ai.wanderX = h.x;
      h.ai.wanderZ = h.z;
    }
  }
}

function farCornerFrom(x: number, z: number): { x: number; z: number } {
  const corners = [
    { x: PLAY_BOUNDS.minX + 2, z: PLAY_BOUNDS.minZ + 2 },
    { x: PLAY_BOUNDS.maxX - 2, z: PLAY_BOUNDS.minZ + 2 },
    { x: PLAY_BOUNDS.minX + 2, z: PLAY_BOUNDS.maxZ - 2 },
    { x: PLAY_BOUNDS.maxX - 2, z: PLAY_BOUNDS.maxZ - 2 },
  ];
  let best = corners[0];
  let bestD = -1;
  for (const c of corners) {
    const d = Math.hypot(c.x - x, c.z - z);
    if (d > bestD) {
      bestD = d;
      best = c;
    }
  }
  return best;
}

function playerOf(sim: Simulation): HoleState {
  const p = sim.state.holes.find((h) => h.isHuman);
  assert.ok(p, 'player hole must exist');
  return p;
}

function placePlayerOnProp(sim: Simulation, def: EntityDef, radius = 1.2): void {
  const p = playerOf(sim);
  Object.assign(p, {
    x: def.x,
    z: def.z,
    vx: 0,
    vz: 0,
    r: Math.max(radius, def.size + 0.05),
    alive: true,
    respawnAt: 0,
    shieldUntil: 1e9,
    score: 0,
    combo: 0,
    comboUntil: 0,
    magnetUntil: 0,
    boostUntil: 0,
    doubleUntil: 0,
  });
}

function movePlayerFar(sim: Simulation, fromX: number, fromZ: number): void {
  const p = playerOf(sim);
  const c = farCornerFrom(fromX, fromZ);
  Object.assign(p, {
    x: c.x,
    z: c.z,
    vx: 0,
    vz: 0,
    alive: true,
    respawnAt: 0,
    shieldUntil: 1e9,
    magnetUntil: 0,
  });
}

function eatStaticProp(sim: Simulation, def: EntityDef, now = sim.state.now): SimEvent {
  const st = sim.state.entities[def.id];
  Object.assign(st, {
    active: true,
    respawnAt: 0,
    x: def.x,
    z: def.z,
    rotY: def.rotY,
    grabbed: false,
    bumpAt: 0,
  });
  placePlayerOnProp(sim, def);
  const evs = sim.step(DT, {});
  const eat = evs.find((e) => e.type === 'eat' && e.entityId === def.id);
  assert.ok(eat, `expected test prop ${def.id} to be eaten at t=${now}`);
  return eat;
}

function eligibleDefs(sim: Simulation): EntityDef[] {
  return sim.layout.entities.filter(isRenewableProp);
}

function assertRestoredAtHome(sim: Simulation, def: EntityDef): void {
  const st = sim.state.entities[def.id];
  assert.equal(st.active, true, `${def.id} 应已回到地图`);
  assert.equal(st.respawnAt, 0);
  assert.equal(st.grabbed, false);
  assert.ok(Math.abs(st.x - def.x) < 1e-9, `${def.id} x 应回到出生坐标`);
  assert.ok(Math.abs(st.z - def.z) < 1e-9, `${def.id} z 应回到出生坐标`);
  assert.ok(Math.abs(st.rotY - def.rotY) < 1e-9, `${def.id} 朝向应恢复`);
}

function assertSafeFromHoles(sim: Simulation, def: EntityDef): void {
  for (const h of sim.state.holes) {
    if (!h.alive && !h.isHuman) continue;
    const safeR = RENEWAL_SAFE_BASE + h.r * RENEWAL_SAFE_PER_RADIUS + (h.isHuman ? RENEWAL_SAFE_PLAYER_EXTRA : 0);
    const d = Math.hypot(def.x - h.x, def.z - h.z);
    assert.ok(d >= safeR - 1e-6, `${def.id} 回补时离洞口 ${h.id} 太近: ${d.toFixed(2)} < ${safeR.toFixed(2)}`);
  }
}

test('单机回补：被吞小 prop 延迟 20s 后回到原 id/坐标，两单机模式一致，且不扰动游戏随机流', () => {
  for (const mode of ['race', 'landmark'] as const) {
    const sim = makeSim(mode, SEEDS[0], 0x13572468);
    deactivateAll(sim);
    neutralizeAI(sim);
    const target = eligibleDefs(sim)[0];
    assert.ok(target, '真实地图应有可回补小 prop');
    const rngBefore = sim.state.rngState >>> 0;
    eatStaticProp(sim, target);
    const st = sim.state.entities[target.id];
    assert.equal(st.active, false);
    assert.equal(st.respawnAt, Infinity, '被吞小 prop 的原始 respawnAt 仍是 Infinity，只走独立回补机制');
    movePlayerFar(sim, target.x, target.z);

    // 20s 内不得复活（只做等待，不发生其它吃掉/回补）。
    stepFor(sim, RENEWAL_DELAY_MIN - 1.5);
    assert.equal(st.active, false, `${mode}: 回补不应早于延迟下限`);
    // 延迟上限 26s + 4s 检查间隔；35s 内必须回到原坐标。
    stepFor(sim, 35);
    assertRestoredAtHome(sim, target);
    assertSafeFromHoles(sim, target);
    // 独立随机流：静态 prop 被吃/回补没有消耗 SimState.rngState。
    assert.equal(sim.state.rngState >>> 0, rngBefore, `${mode}: 单机回补不得扰动 rngState`);
  }
});

test('单机回补：大件/高价值/特殊 prop 被吞后不会重刷；磁铁拉走的 prop 回补回出生坐标', () => {
  {
    const sim = makeSim('race', SEEDS[0], 0x2468ace);
    deactivateAll(sim);
    neutralizeAI(sim);
    const big = sim.layout.entities.find((d) => d.kind === 'prop' && !isRenewableProp(d));
    assert.ok(big, '真实地图应有非回补类大/特殊 prop');
    eatStaticProp(sim, big);
    assert.equal(sim.state.entities[big.id].active, false);
    movePlayerFar(sim, big.x, big.z);
    stepFor(sim, 45);
    assert.equal(sim.state.entities[big.id].active, false, `非普通小 prop ${big.id} 不应被回补`);
  }
  {
    const sim = makeSim('race', SEEDS[0], 0x2468ace);
    deactivateAll(sim);
    neutralizeAI(sim);
    const target = eligibleDefs(sim).find((d) => Math.abs(d.x) < 55 && Math.abs(d.z) < 45) ?? eligibleDefs(sim)[0];
    Object.assign(sim.state.entities[target.id], {
      active: true,
      respawnAt: 0,
      x: target.x,
      z: target.z,
      rotY: target.rotY,
      grabbed: false,
      bumpAt: 0,
    });
    const p = playerOf(sim);
    const ox = target.x > 0 ? -3 : 3;
    const oz = target.z > 0 ? -3 : 3;
    const px = Math.min(PLAY_BOUNDS.maxX - 1, Math.max(PLAY_BOUNDS.minX + 1, target.x + ox));
    const pz = Math.min(PLAY_BOUNDS.maxZ - 1, Math.max(PLAY_BOUNDS.minZ + 1, target.z + oz));
    Object.assign(p, {
      x: px,
      z: pz,
      vx: 0,
      vz: 0,
      r: 1.0,
      alive: true,
      respawnAt: 0,
      shieldUntil: 1e9,
      score: 0,
      combo: 0,
      comboUntil: 0,
      magnetUntil: 999,
      boostUntil: 0,
      doubleUntil: 0,
    });
    let eatEv: Extract<SimEvent, { type: 'eat' }> | null = null;
    for (let i = 0; i < 180 && !eatEv; i++) {
      for (const ev of sim.step(DT, {})) {
        if (ev.type === 'eat' && ev.entityId === target.id) eatEv = ev;
      }
    }
    assert.ok(eatEv, '磁铁应将目标 prop 拉到洞口并吞掉');
    const draggedDist = Math.hypot(eatEv.x - target.x, eatEv.z - target.z);
    assert.ok(draggedDist > 0.15, `目标应在被拖离出生点后被吞（实际偏移 ${draggedDist.toFixed(2)}）`);
    assert.equal(sim.state.entities[target.id].active, false);
    movePlayerFar(sim, target.x, target.z);
    stepFor(sim, 35);
    assertRestoredAtHome(sim, target);
  }
});

test('单机回补：驻点玩家/存活 AI 压住刷新点时不弹出；离开后才恢复', () => {
  {
    const sim = makeSim('race', SEEDS[0], 0x31415926);
    deactivateAll(sim);
    neutralizeAI(sim);
    const target = eligibleDefs(sim)[1];
    eatStaticProp(sim, target);
    const p = playerOf(sim);
    // 玩家原地驻点（刚吞完，位置就在 prop 出生点）。
    Object.assign(p, { x: target.x, z: target.z, vx: 0, vz: 0, alive: true, shieldUntil: 1e9, magnetUntil: 0, score: 0, r: 0.92 });
    stepFor(sim, 50);
    assert.equal(sim.state.entities[target.id].active, false, '玩家驻点时不得在脚下重刷');
    movePlayerFar(sim, target.x, target.z);
    stepFor(sim, RENEWAL_CHECK_INTERVAL + 0.5);
    assertRestoredAtHome(sim, target);
  }
  {
    const sim = makeSim('race', SEEDS[0], 0x31415926);
    deactivateAll(sim);
    neutralizeAI(sim);
    const target = eligibleDefs(sim)[2];
    eatStaticProp(sim, target);
    movePlayerFar(sim, target.x, target.z);
    const ai = sim.state.holes.find((h) => !h.isHuman) as HoleState;
    Object.assign(ai, {
      x: target.x,
      z: target.z,
      vx: 0,
      vz: 0,
      r: 1.0,
      alive: true,
      respawnAt: 0,
      shieldUntil: 1e9,
    });
    if (ai.ai) {
      ai.ai.targetId = null;
      ai.ai.chaseId = null;
      ai.ai.threatId = null;
      ai.ai.pickupId = null;
      ai.ai.thinkAt = 999;
      ai.ai.wanderX = target.x;
      ai.ai.wanderZ = target.z;
    }
    stepFor(sim, 50);
    assert.equal(sim.state.entities[target.id].active, false, 'AI 驻点时不得在脚下重刷');
    // 把 AI 移到远处并冻结。
    const far = farCornerFrom(target.x, target.z);
    Object.assign(ai, { x: far.x, z: far.z, vx: 0, vz: 0 });
    if (ai.ai) {
      ai.ai.wanderX = far.x;
      ai.ai.wanderZ = far.z;
    }
    stepFor(sim, RENEWAL_CHECK_INTERVAL + 0.5);
    assertRestoredAtHome(sim, target);
  }
});

test('单机回补：批量/街区间隔/总量上限受控，只回补符合条件的小 prop，行人车辆原再生不受影响', () => {
  // 快速压力局：把地图上所有可回补小 prop 逐一吞掉后把玩家移远，观察回补节奏与上限。
  {
    const sim = makeSim('race', SEEDS[1], SEEDS[1]);
    const eligible = eligibleDefs(sim);
    assert.ok(eligible.length > 100, '真实地图应包含足够多普通小 prop');
    deactivateAll(sim);
    neutralizeAI(sim);
    const eatAt = new Map<string, number>();
    for (const def of eligible) {
      const ev = eatStaticProp(sim, def);
      assert.equal(ev.type, 'eat');
      eatAt.set(def.id, sim.state.now);
    }
    const p = playerOf(sim);
    movePlayerFar(sim, 0, 0);
    // 加长本局时长以充分触摸总量上限（不改任何计分/成长/难度规则）。
    const maxPerRound = Math.max(12, Math.floor(eligible.length * 0.3));
    const observation = RENEWAL_DELAY_MAX + (Math.ceil(maxPerRound / RENEWAL_MAX_PER_CHECK) + 2) * RENEWAL_CHECK_INTERVAL;
    sim.state.duration = sim.state.now + observation + 20;
    sim.state.timeLeft = sim.state.duration - sim.state.now;
    const prevActive = new Map<string, boolean>(eligible.map((d) => [d.id, false]));
    const lastDistrictRenew = new Map<string, number>();
    const renewals: Array<{ id: string; t: number; district: string }> = [];

    for (let step = 0; step < Math.ceil(observation / DT) && sim.state.phase !== 'ended'; step++) {
      sim.step(DT, {});
      const batch: Array<{ id: string; district: string }> = [];
      for (const def of eligible) {
        const active = Boolean(sim.state.entities[def.id]?.active);
        if (!prevActive.get(def.id) && active) {
          assertRestoredAtHome(sim, def);
          assertSafeFromHoles(sim, def);
          const eatenAt = eatAt.get(def.id);
          assert.ok(eatenAt !== undefined, `${def.id} 不能凭空出现（必须曾被吞掉）`);
          assert.ok(
            sim.state.now - eatenAt >= RENEWAL_DELAY_MIN - 1e-6,
            `${def.id} 回补间隔过短 ${(sim.state.now - eatenAt).toFixed(2)}s`,
          );
          const district = renewalDistrictOf(def.x, def.z);
          const lastD = lastDistrictRenew.get(district);
          if (lastD !== undefined) {
            assert.ok(
              sim.state.now - lastD >= RENEWAL_PER_DISTRICT_INTERVAL - 1e-6,
              `街区 ${district} 补给间隔过短 ${(sim.state.now - lastD).toFixed(2)}s`,
            );
          }
          lastDistrictRenew.set(district, sim.state.now);
          renewals.push({ id: def.id, t: sim.state.now, district });
          batch.push({ id: def.id, district });
          assert.equal(def.kind, 'prop');
          assert.ok(def.size <= 0.92 + 1e-9);
        }
        prevActive.set(def.id, active);
      }
      if (batch.length) {
        assert.ok(batch.length <= RENEWAL_MAX_PER_CHECK, `单次补给批量过大 ${batch.length}`);
        const districts = new Set(batch.map((b) => b.district));
        assert.equal(districts.size, batch.length, '同批补给应分散在不同街区');
      }
    }
    assert.equal(renewals.length, maxPerRound, `压力局应精确触及每局回补上限 ${maxPerRound}`);
    // 上限耗尽后继续推进也不会额外回补。
    stepFor(sim, 16);
    assert.equal(eligible.filter((d) => sim.state.entities[d.id]?.active).length, maxPerRound);
  }

  // 行人/车辆仍按原规则（4–7s / 12–18s）独立重生，不受回补机制影响。
  {
    const sim = makeSim('race', SEEDS[0], 0x55aa55aa);
    neutralizeAI(sim);
    const pedDef = sim.layout.entities.find((d) => d.kind === 'ped' && Boolean(d.routeId));
    const carDef = sim.layout.entities.find((d) => d.kind === 'car' && Boolean(d.routeId));
    assert.ok(pedDef && carDef, '真实地图应有行人与行驶车辆');
    const p = playerOf(sim);
    // 只保留目标行人和玩家来验证原 4–7s 重生。
    deactivateAll(sim);
    const pedSt = sim.state.entities[pedDef.id];
    pedSt.active = true;
    Object.assign(p, {
      x: pedSt.x,
      z: pedSt.z,
      vx: 0,
      vz: 0,
      r: 5.0,
      alive: true,
      respawnAt: 0,
      shieldUntil: 1e9,
      score: 0,
      combo: 0,
      comboUntil: 0,
      magnetUntil: 0,
      doubleUntil: 0,
    });
    let pedEatAt: number | null = null;
    for (let i = 0; i < 30 && pedEatAt === null; i++) {
      for (const ev of sim.step(DT, {})) {
        if (ev.type === 'eat' && ev.entityId === pedDef.id) {
          pedEatAt = sim.state.now;
          const delay = pedSt.respawnAt - sim.state.now;
          assert.ok(delay >= 4 - 1e-6 && delay <= 7 + 1e-6, `ped 原重生延迟应保持 4–7s，实际 ${delay}`);
        }
      }
    }
    assert.ok(pedEatAt !== null, '测试应吞到行人');
    movePlayerFar(sim, pedDef.x, pedDef.z);
    stepFor(sim, 7.2);
    assert.equal(pedSt.active, true, '行人应按原延迟重生');
    assert.equal(pedSt.respawnAt, 0);

    // 行驶车辆：只保留目标车辆验证原 12–18s 重生。
    const sim2 = makeSim('race', SEEDS[0], 0x55aa55aa);
    neutralizeAI(sim2);
    deactivateAll(sim2);
    const carDef2 = sim2.layout.entities.find((d) => d.kind === 'car' && Boolean(d.routeId));
    assert.ok(carDef2);
    const carSt = sim2.state.entities[carDef2.id];
    carSt.active = true;
    const p2 = playerOf(sim2);
    Object.assign(p2, {
      x: carSt.x,
      z: carSt.z,
      vx: 0,
      vz: 0,
      r: 5.0,
      alive: true,
      respawnAt: 0,
      shieldUntil: 1e9,
      score: 0,
      combo: 0,
      comboUntil: 0,
      magnetUntil: 0,
      doubleUntil: 0,
    });
    let carEatAt: number | null = null;
    for (let i = 0; i < 30 && carEatAt === null; i++) {
      for (const ev of sim2.step(DT, {})) {
        if (ev.type === 'eat' && ev.entityId === carDef2.id) {
          carEatAt = sim2.state.now;
          const delay = carSt.respawnAt - sim2.state.now;
          assert.ok(delay >= 12 - 1e-6 && delay <= 18 + 1e-6, `car 原重生延迟应保持 12–18s，实际 ${delay}`);
        }
      }
    }
    assert.ok(carEatAt !== null, '测试应吞到行驶车辆');
    movePlayerFar(sim2, carDef2.x, carDef2.z);
    stepFor(sim2, 18.3);
    assert.equal(carSt.active, true, '车辆应按原延迟重生');
    assert.equal(carSt.respawnAt, 0);
  }
});

test('单机复活选点：保留死亡/护盾/大洞距离规则，并优先仍有可吃资源的安全点', () => {
  const spawnA = { x: -50, z: 40 };
  const spawnB = { x: 50, z: 40 };
  const setupDeath = (sim: Simulation) => {
    deactivateAll(sim);
    neutralizeAI(sim);
    sim.layout.playerSpawns = [spawnA, spawnB];
    // 只激活一个靠近 spawnA 的可吃小 prop，spawnB 周围为空。
    const prop = sim.layout.entities.find(isRenewableProp);
    assert.ok(prop);
    const st = sim.state.entities[prop.id];
    st.active = true;
    st.x = spawnA.x + 4;
    st.z = spawnA.z;
    const p = playerOf(sim);
    Object.assign(p, {
      x: 0,
      z: 0,
      vx: 0,
      vz: 0,
      r: 2.5,
      alive: true,
      respawnAt: 0,
      shieldUntil: 0,
      score: 1000,
      combo: 3,
      comboUntil: sim.state.now + 5,
      magnetUntil: 0,
      boostUntil: 0,
      doubleUntil: 0,
    });
    const killer = sim.state.holes.find((h) => h.id === 'ai_grape') as HoleState;
    Object.assign(killer, { x: 0.4, z: 0, vx: 0, vz: 0, r: 4.0, alive: true, respawnAt: 0, shieldUntil: 0 });
    if (killer.ai) killer.ai.thinkAt = 999;
    return { p, killer, prop };
  };

  // 1) 等距安全时：有可吃资源的 spawnA 优先，死亡惩罚/复活延迟/护盾保持原规则。
  {
    const sim = makeSim('race', SEEDS[0], 0x777001);
    const { p, killer } = setupDeath(sim);
    const evs = sim.step(DT, {});
    const death = evs.find((e) => e.type === 'playerDeath');
    assert.ok(death, '玩家应被明显更大的 AI 吞掉');
    assert.equal(p.alive, false);
    assert.equal(p.score, 1000 - 120, `死亡惩罚应保持 12%：${(1000 * PLAYER_DEATH_SCORE_PENALTY).toFixed(0)}`);
    assert.equal(death.penalty, 120);
    assert.ok(Math.abs(p.r - 2.5 * PLAYER_RESPAWN_FACTOR) < 1e-9);
    assert.ok(Math.abs(p.respawnAt - (sim.state.now + PLAYER_RESPAWN_DELAY)) < 1e-6);
    // 移走击杀者，避免干扰复活选点安全项。
    Object.assign(killer, { alive: false, respawnAt: 999, vx: 0, vz: 0 });
    let respawn: Extract<SimEvent, { type: 'playerRespawn' }> | null = null;
    for (let i = 0; i < 240 && !respawn; i++) {
      for (const ev of sim.step(DT, {})) {
        if (ev.type === 'playerRespawn') respawn = ev;
      }
    }
    assert.ok(respawn, '玩家应延迟后复活');
    assert.equal(respawn.x, spawnA.x, '有可吃资源的同等安全点应优先');
    assert.equal(respawn.z, spawnA.z);
    assert.ok(Math.abs(respawn.shieldUntil - (sim.state.now + PLAYER_SHIELD_TIME)) < 1e-6, '复活保护盾保持原规则');
    assert.equal(p.alive, true);
    assert.equal(p.score, 880);
  }

  // 2) 有资源但紧邻大 AI 的点仍让位于安全点（保持大洞距离优先）。
  {
    const sim = makeSim('race', SEEDS[0], 0x777001);
    const { p, killer } = setupDeath(sim);
    const evs = sim.step(DT, {});
    assert.ok(evs.some((e) => e.type === 'playerDeath'));
    // 击杀者停在 spawnA 附近（对复活半径属于危险大洞，距离 12 小于 10+0.8*4=13.2）。
    Object.assign(killer, { x: spawnA.x, z: spawnA.z + 12, vx: 0, vz: 0, r: 4.0, alive: true, respawnAt: 0, shieldUntil: 0 });
    if (killer.ai) {
      killer.ai.thinkAt = 999;
      killer.ai.wanderX = killer.x;
      killer.ai.wanderZ = killer.z;
    }
    let respawn: Extract<SimEvent, { type: 'playerRespawn' }> | null = null;
    for (let i = 0; i < 240 && !respawn; i++) {
      for (const ev of sim.step(DT, {})) {
        if (ev.type === 'playerRespawn') respawn = ev;
      }
    }
    assert.ok(respawn);
    assert.equal(respawn.x, spawnB.x, '大洞附近即使有资源也不应压过安全点');
    assert.equal(respawn.z, spawnB.z);
    assert.equal(p.alive, true);
  }
});

test('单机回补：重开清空回补计时，同种子完整可重演', () => {
  // 重开重置：先吞掉一个 prop 并等到它处于待回补窗口，再 reset 同种子，不应残留旧计时。
  {
    const sim = makeSim('race', SEEDS[0], 0x1234567);
    deactivateAll(sim);
    neutralizeAI(sim);
    const target = eligibleDefs(sim)[3];
    eatStaticProp(sim, target);
    movePlayerFar(sim, target.x, target.z);
    stepFor(sim, 19.5); // readyAt 已接近或到达旧延迟窗口，但尚未回补（检查间隔内）
    sim.reset('race', 'playing', { mapSeed: SEEDS[0], rngSeed: 0x1234567 });
    const st = sim.state.entities[target.id];
    assert.equal(st.active, true, '重开后地图实体恢复初始状态');
    assert.equal(st.respawnAt, 0);
    assert.ok(Math.abs(st.x - target.x) < 1e-9 && Math.abs(st.z - target.z) < 1e-9);
    // 关闭 AI 与行人/车辆，只观察是否有旧回补计时泄漏：20s 内任何 prop 都不应无故重新激活。
    deactivateAll(sim);
    neutralizeAI(sim);
    const before = new Map(eligibleDefs(sim).map((d) => [d.id, false]));
    for (let i = 0; i < Math.round(19 / DT); i++) {
      sim.step(DT, {});
      for (const d of eligibleDefs(sim)) {
        const active = Boolean(sim.state.entities[d.id].active);
        assert.equal(active, before.get(d.id), `重开后不应有旧回补计时提前激活 ${d.id}`);
      }
    }
  }

  // 同种子完整可重演（含回补对象/时间/结果）。
  const run = (mode: 'race' | 'landmark') => {
    const sim = makeSim(mode, SEEDS[2], 0x89abcdef);
    const eligible = eligibleDefs(sim);
    const prev = new Map(eligible.map((d) => [d.id, true]));
    const renewals: Array<{ id: string; t: number }> = [];
    for (let i = 0; i < 32 * 60 && sim.state.phase !== 'ended'; i++) {
      sim.step(DT, {});
      for (const d of eligible) {
        const active = Boolean(sim.state.entities[d.id]?.active);
        if (!prev.get(d.id) && active) renewals.push({ id: d.id, t: +sim.state.now.toFixed(6) });
        prev.set(d.id, active);
      }
    }
    return { snap: JSON.stringify(sim.getSnapshot()), renewals };
  };
  for (const mode of ['race', 'landmark'] as const) {
    const a = run(mode);
    const b = run(mode);
    assert.equal(a.snap, b.snap, `${mode}: 同种子同输入 32s 状态应完全一致`);
    assert.deepEqual(a.renewals, b.renewals, `${mode}: 同种子回补序列应一致`);
    assert.ok(a.renewals.length > 0, `${mode}: 32s 内应已出现可比对回补`);
  }
});

test('单机多种子实测：两模式后半场仍有受控供给', () => {
  for (const mode of ['race', 'landmark'] as const) {
    for (const seed of SEEDS.slice(0, 2)) {
      const sim = makeSim(mode, seed, seed);
      const eligible = eligibleDefs(sim);
      const prev = new Map(eligible.map((d) => [d.id, true]));
      let activeAt60 = 0;
      let activeAt90 = 0;
      let renewals = 0;
      const forcedRespawnTimes = [70, 95];
      let forcedIndex = 0;
      let respawnChecks = 0;
      while (sim.state.phase !== 'ended') {
        const p = playerOf(sim);
        if (forcedIndex < forcedRespawnTimes.length && sim.state.now >= forcedRespawnTimes[forcedIndex] && p.alive) {
          // 模拟后半场一次真实死亡等待，检查复活点附近仍有可吃资源（死亡/护盾细则见专门用例）。
          forcedIndex += 1;
          Object.assign(p, {
            alive: false,
            respawnAt: sim.state.now + 0.35,
            shieldUntil: 0,
            vx: 0,
            vz: 0,
            r: 1.05,
          });
        }
        const evs = sim.step(DT, {});
        for (const ev of evs) {
          if (ev.type !== 'playerRespawn') continue;
          respawnChecks += 1;
          const h = playerOf(sim);
          let nearbyEdible = 0;
          for (const id of sim.layout.entityIds) {
            const def = sim.layout.entityMap[id];
            if (def.size > h.r + 1e-9) continue;
            const st = sim.state.entities[id];
            if (!st.active) continue;
            if (Math.hypot(st.x - ev.x, st.z - ev.z) <= 12) nearbyEdible += 1;
          }
          assert.ok(nearbyEdible >= 1, `${mode}/${seed}: 后半场复活点 (${ev.x.toFixed(1)},${ev.z.toFixed(1)}) 附近没有可吃资源`);
        }
        for (const d of eligible) {
          const active = Boolean(sim.state.entities[d.id]?.active);
          if (!prev.get(d.id) && active) renewals += 1;
          prev.set(d.id, active);
        }
        if (Math.abs(sim.state.now - 60) < 0.009) {
          activeAt60 = eligible.filter((d) => sim.state.entities[d.id].active).length;
        }
        if (Math.abs(sim.state.now - 90) < 0.009) {
          activeAt90 = eligible.filter((d) => sim.state.entities[d.id].active).length;
        }
      }
      assert.ok(respawnChecks >= forcedRespawnTimes.length, `${mode}/${seed}: 应覆盖后半场两次复活检查（实际 ${respawnChecks} 次）`);
      assert.ok(Math.abs(sim.state.now - sim.state.duration) < 0.05, `${mode}/${seed}: 应跑满全局时长`);
      assert.ok(activeAt60 >= Math.floor(eligible.length * 0.4), `${mode}/${seed}: 60s 普通小 prop 供给不足 ${activeAt60}/${eligible.length}`);
      assert.ok(activeAt90 >= Math.max(45, Math.floor(eligible.length * 0.3)), `${mode}/${seed}: 90s 普通小 prop 供给不足 ${activeAt90}/${eligible.length}`);
      assert.ok(renewals > 0, `${mode}/${seed}: 后半场没有发生回补`);
      assert.ok(renewals <= Math.max(12, Math.floor(eligible.length * 0.3)), `${mode}/${seed}: 回补量 ${renewals} 超上限`);
    }
  }
});
