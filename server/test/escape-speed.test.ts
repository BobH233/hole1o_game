// 反向移速曲线与逃离/反超实测：
// - 单机、服务端、客户端预测共享 base=11.2 / radiusSpeed=-0.38（小洞更快、大洞稍慢、加速道具仍单调递减）；
// - 真实 Match 双真人：小洞被吞复活保护结束后，大洞在后同向满速追赶，小洞能拉开距离；
// - 加速道具反超、斜向输入、AI 补位/接管/单机 AI 去半径加速与逃生加成、客户端预测一致性和外推速度上界。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BOOST_FACTOR,
  FIXED_DT,
  MAX_RADIUS,
  MIN_RADIUS,
  PLAYER_ACCEL,
  PLAYER_BASE_SPEED,
  PLAYER_DECEL,
  PLAYER_RADIUS_SPEED,
} from '../../src/game/sim/constants';
import { Simulation } from '../../src/game/sim/simulation';
import {
  AI_ROSTER,
  DEFAULT_PLAY_BOUNDS,
  HOLE_EAT_RATIO,
  MAX_RADIUS as PROTOCOL_MAX_RADIUS,
  MIN_RADIUS as PROTOCOL_MIN_RADIUS,
  MOVE_MODEL,
  PICKUP_DURATION_FRAMES,
  PROTECT_FRAMES,
  RESPAWN_DELAY_FRAMES,
  TAKEOVER_AI,
  TICK_MS,
  stepMovement,
  targetVelocityFor,
} from '../../shared/protocol';
import {
  DEFAULT_PHYSICS,
  LocalPredictor,
  P04_SPEED_FACTOR,
  stepMotion,
} from '../../client/sync/predict';
import { MP_BALANCE, balancedAISpeed } from '../src/balance';
import {
  eventsOfType,
  makePickup,
  place,
  testLayout,
  testMatch,
  testSeat,
} from './helpers';

const MID_RADIUS = (MIN_RADIUS + MAX_RADIUS) / 2;
const OLD_AI_SPEED_BONUS = 0.9;
const OLD_AI_RADIUS_SPEED = 0.28;
const EPS = 1e-9;

function approx(actual: number, expected: number, eps: number, label: string): void {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${label}: expected ${expected} ± ${eps}, got ${actual} (diff ${Math.abs(actual - expected)})`,
  );
}

function oldHumanSpeed(radius: number): number {
  return MOVE_MODEL.baseSpeed + MOVE_MODEL.radiusSpeed * Math.min(MAX_RADIUS, Math.max(MIN_RADIUS, radius));
}

function bareSinglePlayer(): Simulation {
  const sim = new Simulation('race', 'playing', { mapSeed: 4242, rngSeed: 0x13579bdf });
  for (const st of Object.values(sim.state.entities)) {
    st.active = false;
    st.respawnAt = 0;
  }
  for (const ps of Object.values(sim.state.pickups)) {
    ps.active = false;
    ps.respawnAt = 0;
  }
  for (const h of sim.state.holes) {
    h.alive = false;
    h.respawnAt = 0;
  }
  return sim;
}

function runSingleHuman(radius: number, boost: boolean): { speed: number; vx: number; vz: number } {
  const sim = bareSinglePlayer();
  const p = sim.state.holes.find((h) => h.isHuman);
  assert.ok(p, 'single-player human hole exists');
  p.alive = true;
  p.respawnAt = 0;
  p.x = -40;
  p.z = 0;
  p.vx = 0;
  p.vz = 0;
  p.r = radius;
  p.boostUntil = boost ? 1e9 : 0;
  p.shieldUntil = 0;
  for (let i = 0; i < 30; i++) {
    sim.step(FIXED_DT, { player: { seq: i + 1, moveX: 1, moveZ: 0 } });
  }
  return { speed: Math.hypot(p.vx, p.vz), vx: p.vx, vz: p.vz };
}

function runSingleAI(radius: number, threatened: boolean): { speed: number; x: number; z: number; base: number } {
  const sim = bareSinglePlayer();
  const player = sim.state.holes.find((h) => h.isHuman);
  assert.ok(player, 'single-player player hole exists');
  const h = sim.state.holes.find((o) => !o.isHuman && o.ai);
  assert.ok(h && h.ai, 'single-player AI hole exists');
  h.alive = true;
  h.respawnAt = 0;
  h.x = 0;
  h.z = 0;
  h.vx = 0;
  h.vz = 0;
  h.r = radius;
  h.shieldUntil = 0;
  h.boostUntil = 0;
  h.ai.targetId = null;
  h.ai.chaseId = null;
  h.ai.threatId = null;
  h.ai.pickupId = null;
  h.ai.panicUntil = 0;
  h.ai.thinkAt = 1e9;
  h.ai.wanderX = 40;
  h.ai.wanderZ = 0;
  if (threatened) {
    player.alive = true;
    player.respawnAt = 0;
    player.x = 12;
    player.z = 0;
    player.vx = 0;
    player.vz = 0;
    player.r = MAX_RADIUS;
    player.shieldUntil = 0;
  }
  const base = sim.layout.holes.find((d) => d.id === h.id)?.speed ?? 6.1;
  for (let i = 0; i < 40; i++) sim.step(FIXED_DT, {});
  return { speed: Math.hypot(h.vx, h.vz), x: h.x, z: h.z, base };
}

function runServerAI(control: 'fill' | 'takeover', radius: number): { speed: number; x: number; z: number; base: number } {
  const fillRoster = AI_ROSTER[0];
  const seats =
    control === 'fill'
      ? [
          testSeat('A'),
          testSeat('B', {
            isHuman: false,
            ai: { aggression: fillRoster.aggression, caution: fillRoster.caution, speed: fillRoster.speed },
          }),
        ]
      : [testSeat('A'), testSeat('B')];
  const layout = testLayout({
    bounds: { minX: -100, maxX: 100, minZ: -100, maxZ: 100 },
    entities: [],
    pickups: [],
    routes: [],
  });
  const m = testMatch({ layout, seats });
  place(m, 0, -80, -80, { r: 1.0, alive: false });
  place(m, 1, -20, 0, { r: radius, alive: true });
  if (control === 'takeover') {
    assert.equal(m.applyVoluntaryLeave(1, 0), true, 'human seat is taken over by AI');
  }
  const b = m.seats[1];
  assert.ok(b.ai, 'AI runtime state exists');
  b.ai.thinkAt = 1e9;
  b.ai.targetId = null;
  b.ai.chaseId = null;
  b.ai.threatId = null;
  b.ai.panicUntil = 0;
  b.ai.wanderX = 40;
  b.ai.wanderZ = 0;
  b.ai.lastX = b.x;
  b.ai.lastZ = b.z;
  for (let f = 0; f < 30; f++) m.stepFrame(f);
  return { speed: Math.hypot(b.vx, b.vz), x: b.x, z: b.z, base: b.ai.speed };
}

test('反向移速曲线参数：小洞更快、大洞稍慢、加速道具仍单调递减且保留反超机会', () => {
  assert.equal(MOVE_MODEL.baseSpeed, 11.2);
  assert.equal(MOVE_MODEL.radiusSpeed, -0.38);
  assert.equal(PLAYER_BASE_SPEED, 11.2);
  assert.equal(PLAYER_RADIUS_SPEED, -0.38);
  assert.equal(PROTOCOL_MIN_RADIUS, MIN_RADIUS);
  assert.equal(PROTOCOL_MAX_RADIUS, MAX_RADIUS);
  assert.equal(MOVE_MODEL.accel, PLAYER_ACCEL);
  assert.equal(MOVE_MODEL.decel, PLAYER_DECEL);
  assert.equal(MOVE_MODEL.accel, 62);
  assert.equal(MOVE_MODEL.decel, 50);
  assert.equal(MOVE_MODEL.boostFactor, BOOST_FACTOR);
  assert.equal(MOVE_MODEL.boostFactor, 1.62);
  assert.equal(P04_SPEED_FACTOR, 0.75, 'P04 speed factor unchanged');
  assert.equal(PROTECT_FRAMES, 40, 'respawn protect duration unchanged');
  assert.equal(RESPAWN_DELAY_FRAMES, 60, 'respawn delay unchanged');
  assert.equal(HOLE_EAT_RATIO, 1.25, 'hole eat ratio unchanged');

  assert.equal(DEFAULT_PHYSICS.baseSpeed, MOVE_MODEL.baseSpeed);
  assert.equal(DEFAULT_PHYSICS.radiusSpeed, MOVE_MODEL.radiusSpeed);
  assert.equal(DEFAULT_PHYSICS.accel, MOVE_MODEL.accel);
  assert.equal(DEFAULT_PHYSICS.decel, MOVE_MODEL.decel);
  assert.equal(DEFAULT_PHYSICS.boostFactor, MOVE_MODEL.boostFactor);
  assert.equal(DEFAULT_PHYSICS.minRadius, MOVE_MODEL.minRadius);
  assert.equal(DEFAULT_PHYSICS.maxRadius, MOVE_MODEL.maxRadius);

  const speedAt = (r: number, boost = false) => targetVelocityFor(r, boost, { x: 1, z: 0 }).vx;
  approx(speedAt(MIN_RADIUS), 10.801, 1e-12, 'unboosted speed at MIN_RADIUS');
  approx(speedAt(MAX_RADIUS), 9.129, 1e-12, 'unboosted speed at MAX_RADIUS');
  approx(speedAt(MID_RADIUS), 9.965, 1e-12, 'unboosted speed at mid radius');
  assert.ok(speedAt(MIN_RADIUS) > speedAt(MAX_RADIUS), 'small hole is faster than big hole');
  assert.equal(speedAt(0.2), speedAt(MIN_RADIUS), 'radius clamp below min');
  assert.equal(speedAt(99), speedAt(MAX_RADIUS), 'radius clamp above max');

  let prev = Infinity;
  let prevBoost = Infinity;
  for (let r = MIN_RADIUS; r <= MAX_RADIUS + 1e-9; r += 0.05) {
    const cur = speedAt(r);
    const curBoost = speedAt(r, true);
    assert.ok(cur < prev - 1e-9, `unboosted speed strictly decreases at r=${r.toFixed(2)}`);
    assert.ok(curBoost < prevBoost - 1e-9, `boosted speed strictly decreases at r=${r.toFixed(2)}`);
    approx(curBoost, cur * BOOST_FACTOR, 1e-12, `boost factor at r=${r.toFixed(2)}`);
    prev = cur;
    prevBoost = curBoost;
  }
  assert.ok(speedAt(MAX_RADIUS, true) > speedAt(MIN_RADIUS, false), 'boosted big hole can overtake unboosted small hole');
  approx(speedAt(MAX_RADIUS, true), 9.129 * 1.62, 1e-12, 'boosted big speed');
  approx(speedAt(MIN_RADIUS, true), 10.801 * 1.62, 1e-12, 'boosted small speed');

  const diag = targetVelocityFor(MAX_RADIUS, false, { x: 3, z: 4 });
  approx(diag.vx, 9.129 * 0.6, 1e-12, 'diagonal input normalizes x');
  approx(diag.vz, 9.129 * 0.8, 1e-12, 'diagonal input normalizes z');
  const stopped = targetVelocityFor(MIN_RADIUS, false, { x: 0.004, z: 0.003 });
  assert.equal(stopped.vx, 0);
  assert.equal(stopped.vz, 0);
});

test('单机玩家与 AI：玩家走反向曲线；AI 去除大体型加速、中等体型接近原值、逃生加成保留', () => {
  for (const boost of [false, true]) {
    const small = runSingleHuman(MIN_RADIUS, boost);
    const big = runSingleHuman(MAX_RADIUS, boost);
    const factor = boost ? BOOST_FACTOR : 1;
    approx(small.speed, 10.801 * factor, 1e-6, `single-player small human speed boost=${boost}`);
    approx(big.speed, 9.129 * factor, 1e-6, `single-player big human speed boost=${boost}`);
    assert.ok(small.speed > big.speed, `single-player small human faster boost=${boost}`);
  }
  const smallBoosted = runSingleHuman(MIN_RADIUS, true);
  const bigUnboosted = runSingleHuman(MAX_RADIUS, false);
  assert.ok(smallBoosted.speed > bigUnboosted.speed, 'single-player boost overtakes');

  const noThreat = [MIN_RADIUS, MID_RADIUS, MAX_RADIUS].map((r) => runSingleAI(r, false));
  const expectedSingle = noThreat[0].base + MID_RADIUS * OLD_AI_RADIUS_SPEED;
  for (const run of noThreat) {
    approx(run.speed, expectedSingle, 1e-6, 'single-player AI keeps original mid-size speed');
    approx(run.x, noThreat[0].x, 1e-6, 'single-player AI trajectory is radius-independent (x)');
    approx(run.z, noThreat[0].z, 1e-6, 'single-player AI trajectory is radius-independent (z)');
  }
  // 老模型在最大半径的速度显著高于当前值，当前不再享有该优势。
  assert.ok(expectedSingle < noThreat[0].base + MAX_RADIUS * OLD_AI_RADIUS_SPEED);

  const fleeSmall = runSingleAI(MIN_RADIUS, true);
  const fleeMid = runSingleAI(MID_RADIUS, true);
  const expectedFlee = expectedSingle * 1.13;
  approx(fleeSmall.speed, expectedFlee, 1e-6, 'single-player AI flee bonus 1.13 at small radius');
  approx(fleeMid.speed, expectedFlee, 1e-6, 'single-player AI flee bonus 1.13 at mid radius');
  assert.ok(fleeSmall.speed > expectedSingle, 'single-player AI escape state remains faster than normal');
});

test('服务端 AI 补位/接管：同基础速度下各半径一致并保持原中等体型速度，真人仍更快', () => {
  assert.equal(MP_BALANCE.aiSpeedBonus, OLD_AI_SPEED_BONUS + MID_RADIUS * OLD_AI_RADIUS_SPEED);
  assert.equal(MP_BALANCE.aiRadiusSpeed, 0);

  for (const base of [...AI_ROSTER.map((r) => r.speed), TAKEOVER_AI.speed]) {
    const expected = base + OLD_AI_SPEED_BONUS + MID_RADIUS * OLD_AI_RADIUS_SPEED;
    for (const radius of [MIN_RADIUS, 2, MID_RADIUS, 4.35, MAX_RADIUS]) {
      approx(balancedAISpeed(base, radius), expected, 1e-12, `balancedAISpeed(${base}, ${radius})`);
    }
    assert.ok(expected < base + OLD_AI_SPEED_BONUS + MAX_RADIUS * OLD_AI_RADIUS_SPEED, 'big AI no longer gets speed bonus');
    assert.ok(oldHumanSpeed(MID_RADIUS) > expected, 'mid human is still faster than AI');
    assert.ok(oldHumanSpeed(MAX_RADIUS) > expected, 'big human is still faster than AI');
  }

  for (const control of ['fill', 'takeover'] as const) {
    const runs = [MIN_RADIUS, MID_RADIUS, MAX_RADIUS].map((r) => runServerAI(control, r));
    for (const run of runs) {
      approx(run.speed, run.base + 1.81, 1e-6, `server AI ${control} speed uses fixed mid-size bonus`);
      approx(run.x, runs[0].x, 1e-6, `server AI ${control} trajectory is radius-independent (x)`);
      approx(run.z, runs[0].z, 1e-6, `server AI ${control} trajectory is radius-independent (z)`);
    }
  }
});

test('真实 Match 双真人：小洞被吞复活保护结束后，大洞在后同向满速追反而被拉开距离', () => {
  const m = testMatch({ layout: testLayout(), ids: ['A', 'B'] });
  const a = m.seats[0];
  const b = m.seats[1];
  place(m, 0, 0, 0, { r: 1.05, alive: true });
  place(m, 1, 4, 0, { r: 5.45, alive: true });

  const first = m.stepFrame(0);
  const eats = eventsOfType(first.events, 'holeEat');
  assert.equal(eats.length, 1, 'big hole eats small hole on frame 0');
  assert.equal(eats[0].eaterId, 'B');
  assert.equal(eats[0].victimId, 'A');
  assert.equal(a.alive, false);
  assert.equal(a.respawnAt, 60);
  assert.equal(b.r, 5.45, 'eating opponent does not change radius');

  // 小洞等待复活时，大洞用真人方向输入退到小洞后方（-x）并停稳。
  for (let f = 1; f <= 70; f++) {
    const out = m.stepFrame(f, { B: { moveX: -1, moveZ: 0 } });
    assert.equal(eventsOfType(out.events, 'holeEat').length, 0, `no holeEat during dead frames f=${f}`);
  }
  for (let f = 71; f <= 99; f++) {
    const out = m.stepFrame(f, { B: { moveX: 0, moveZ: 0 } });
    assert.equal(eventsOfType(out.events, 'holeEat').length, 0, `no holeEat while protected f=${f}`);
  }
  assert.equal(a.alive, true, 'small hole respawned');
  assert.equal(m.tick, 99);
  assert.equal(a.shieldUntil, 100, 'protection ends at frame 100');
  approx(a.r, 0.92, 1e-9, 'respawned small hole radius');
  assert.ok(Number.isFinite(a.shieldUntil) && m.tick + 1 >= a.shieldUntil, 'protection finished before chase');
  const gapBefore = a.x - b.x;
  assert.ok(gapBefore > 10, `big hole starts behind small hole (gap=${gapBefore})`);
  assert.ok(Math.hypot(b.vx, b.vz) < 1e-9, 'big hole is stationary before full-speed chase');

  // 保护结束后的帧 100 起，双真人同向 +x 满输入追 80 帧（4 秒）。
  for (let f = 100; f <= 179; f++) {
    const out = m.stepFrame(f, {
      A: { moveX: 1, moveZ: 0 },
      B: { moveX: 1, moveZ: 0 },
    });
    assert.equal(eventsOfType(out.events, 'holeEat').length, 0, `small hole is not caught at f=${f}`);
  }
  const gapAfter = a.x - b.x;
  assert.ok(gapAfter > gapBefore + 5, `small hole pulls away from chasing big hole (${gapBefore.toFixed(3)} -> ${gapAfter.toFixed(3)})`);
  assert.ok(a.x > b.x, 'small hole stays ahead');
  approx(Math.hypot(a.vx, a.vz), 10.801, 1e-6, 'respawned small hole steady speed');
  approx(Math.hypot(b.vx, b.vz), 9.129, 1e-6, 'big chaser steady speed');
  assert.ok(a.vx > b.vx + 1.5, 'small hole top speed exceeds big chaser');
  assert.equal(a.r, 0.92);
  assert.equal(b.r, 5.45);
});

test('真实 Match 双真人：加速道具让后方大洞反超，斜向满输入按同曲线限速', () => {
  // 加速道具反超：大洞原地拾取真实 boost 道具后追上前方小洞。
  const boostLayout = testLayout({
    bounds: { minX: -200, maxX: 200, minZ: -200, maxZ: 200 },
    entities: [],
    pickups: [makePickup({ id: 'boost_test', type: 'boost', x: -10, z: -10 })],
    routes: [],
  });
  const m = testMatch({ layout: boostLayout, ids: ['A', 'B'] });
  place(m, 0, 0, 10, { r: 1.05, alive: true });
  place(m, 1, -10, -10, { r: 5.45, alive: true });
  const f0 = m.stepFrame(0);
  const picks = eventsOfType(f0.events, 'pickup');
  assert.equal(picks.length, 1);
  assert.equal(picks[0].holeId, 'B');
  assert.equal(picks[0].pickupType, 'boost');
  assert.equal(m.seats[1].boostUntil, 1 + PICKUP_DURATION_FRAMES.boost);
  assert.equal(m.seats[0].boostUntil, 0);
  const initialGap = m.seats[0].x - m.seats[1].x;
  assert.equal(initialGap, 10);
  for (let f = 1; f <= 80; f++) {
    m.stepFrame(f, {
      A: { moveX: 1, moveZ: 0 },
      B: { moveX: 1, moveZ: 0 },
    });
  }
  const a = m.seats[0];
  const b = m.seats[1];
  approx(a.vx, 10.801, 1e-6, 'unboosted small hole speed');
  approx(b.vx, 9.129 * 1.62, 1e-6, 'boosted big hole speed');
  assert.ok(b.x > a.x, `boosted big hole overtakes small hole (gap=${(b.x - a.x).toFixed(3)})`);
  assert.ok(b.x - a.x > 3, 'overtake margin is meaningful within boost duration');

  // 斜向满输入（3,4 归一化为 0.6/0.8）：方向归一化且小洞仍快。
  const diagLayout = testLayout({
    bounds: { minX: -200, maxX: 200, minZ: -200, maxZ: 200 },
    entities: [],
    pickups: [],
    routes: [],
  });
  const d = testMatch({ layout: diagLayout, ids: ['A', 'B'] });
  place(d, 0, -100, -80, { r: 1.05, alive: true });
  place(d, 1, -100, 20, { r: 5.45, alive: true });
  const startA = { x: d.seats[0].x, z: d.seats[0].z };
  const startB = { x: d.seats[1].x, z: d.seats[1].z };
  for (let f = 0; f < 60; f++) {
    d.stepFrame(f, {
      A: { moveX: 3, moveZ: 4 },
      B: { moveX: 3, moveZ: 4 },
    });
  }
  const da = d.seats[0];
  const db = d.seats[1];
  approx(da.vx, 10.801 * 0.6, 1e-6, 'diagonal small hole vx');
  approx(da.vz, 10.801 * 0.8, 1e-6, 'diagonal small hole vz');
  approx(db.vx, 9.129 * 0.6, 1e-6, 'diagonal big hole vx');
  approx(db.vz, 9.129 * 0.8, 1e-6, 'diagonal big hole vz');
  const distA = Math.hypot(da.x - startA.x, da.z - startA.z);
  const distB = Math.hypot(db.x - startB.x, db.z - startB.z);
  assert.ok(distA > distB, `diagonal small hole travels farther (${distA.toFixed(3)} > ${distB.toFixed(3)})`);
  assert.ok(Math.abs(da.vx / da.vz - 0.6 / 0.8) < 1e-9, 'diagonal small hole direction preserved');
});

test('真实 Match 与客户端预测逐步一致；共享移动与预测外推速度上界正确', () => {
  const layout = testLayout({
    bounds: { minX: -200, maxX: 200, minZ: -200, maxZ: 200 },
    entities: [],
    pickups: [],
    routes: [],
  });
  const m = testMatch({ layout, ids: ['A', 'B'] });
  place(m, 0, -80, -80, { r: 1.05, alive: true });
  place(m, 1, -80, 40, { r: 5.45, alive: true });
  const physics = { ...DEFAULT_PHYSICS, minX: m.bounds.minX, maxX: m.bounds.maxX, minZ: m.bounds.minZ, maxZ: m.bounds.maxZ };
  const predA = { x: m.seats[0].x, z: m.seats[0].z, vx: 0, vz: 0 };
  const predB = { x: m.seats[1].x, z: m.seats[1].z, vx: 0, vz: 0 };
  let maxDiff = 0;

  const inputsFor = (f: number) => {
    if (f < 20) return { A: { moveX: 1, moveZ: 0 }, B: { moveX: 0, moveZ: 1 } };
    if (f < 40) return { A: { moveX: 3, moveZ: 4 }, B: { moveX: -4, moveZ: 3 } };
    if (f < 60) return { A: { moveX: 0, moveZ: 0 }, B: { moveX: 0, moveZ: 0 } };
    if (f < 80) return { A: { moveX: -1, moveZ: 1 }, B: { moveX: 1, moveZ: 1 } };
    return { A: { moveX: 1, moveZ: 0 }, B: { moveX: 1, moveZ: 0 } };
  };

  const unboostedTop = MOVE_MODEL.baseSpeed + MOVE_MODEL.radiusSpeed * MOVE_MODEL.minRadius; // 10.801
  for (let f = 0; f < 120; f++) {
    if (f === 80) m.seats[0].boostUntil = 140;
    const boostA = f < m.seats[0].boostUntil;
    const boostB = f < m.seats[1].boostUntil;
    const input = inputsFor(f);
    m.stepFrame(f, input);
    const stateA = { x: predA.x, z: predA.z, vx: predA.vx, vz: predA.vz };
    const stateB = { x: predB.x, z: predB.z, vx: predB.vx, vz: predB.vz };
    Object.assign(predA, stepMotion(stateA, input.A, m.seats[0].r, boostA, TICK_MS / 1000, physics, true));
    Object.assign(predB, stepMotion(stateB, input.B, m.seats[1].r, boostB, TICK_MS / 1000, physics, true));
    maxDiff = Math.max(
      maxDiff,
      Math.abs(m.seats[0].x - predA.x),
      Math.abs(m.seats[0].z - predA.z),
      Math.abs(m.seats[0].vx - predA.vx),
      Math.abs(m.seats[0].vz - predA.vz),
      Math.abs(m.seats[1].x - predB.x),
      Math.abs(m.seats[1].z - predB.z),
      Math.abs(m.seats[1].vx - predB.vx),
      Math.abs(m.seats[1].vz - predB.vz),
    );
    const capA = unboostedTop * (boostA ? BOOST_FACTOR : 1);
    const capB = unboostedTop * (boostB ? BOOST_FACTOR : 1);
    assert.ok(Math.hypot(m.seats[0].vx, m.seats[0].vz) <= capA + EPS, `server A speed <= cap at f=${f}`);
    assert.ok(Math.hypot(m.seats[1].vx, m.seats[1].vz) <= capB + EPS, `server B speed <= cap at f=${f}`);
    assert.ok(Math.hypot(predA.vx, predA.vz) <= capA + EPS, `client A predicted speed <= cap at f=${f}`);
    assert.ok(Math.hypot(predB.vx, predB.vz) <= capB + EPS, `client B predicted speed <= cap at f=${f}`);
  }
  assert.ok(maxDiff < 1e-9, `real Match and client prediction match every tick (maxDiff=${maxDiff})`);

  // 共享 stepMovement 与客户端预测在负 radiusSpeed 下也逐步一致。
  const bounds = { minX: -57, maxX: 76, minZ: -47.8, maxZ: 47.8 };
  for (const radius of [MIN_RADIUS, MID_RADIUS, MAX_RADIUS]) {
    for (const boost of [false, true]) {
      for (const input of [{ x: 1, z: 0 }, { x: 0, z: 0 }, { x: 3, z: 4 }]) {
        const frame = 10;
        const hole = {
          x: -10,
          z: 5,
          vx: 2,
          vz: -1,
          r: radius,
          alive: true,
          boostUntil: boost ? frame + 1 : 0,
        };
        const shared = stepMovement(hole, input, frame, bounds);
        const local = stepMotion(
          { x: hole.x, z: hole.z, vx: hole.vx, vz: hole.vz },
          { moveX: input.x, moveZ: input.z },
          radius,
          boost,
          TICK_MS / 1000,
          { ...DEFAULT_PHYSICS, ...bounds },
          true,
        );
        assert.ok(
          Math.abs(shared.x - local.x) < 1e-9 &&
            Math.abs(shared.z - local.z) < 1e-9 &&
            Math.abs(shared.vx - local.vx) < 1e-9 &&
            Math.abs(shared.vz - local.vz) < 1e-9,
          `shared stepMovement matches client prediction r=${radius} boost=${boost} input=${JSON.stringify(input)}`,
        );
      }
    }
  }

  // 延迟补偿外推上界：LocalPredictor 最多补一个 20Hz tick 的当前方向位移，速度不超过对应满速上限。
  const topBoosted = (MOVE_MODEL.baseSpeed + MOVE_MODEL.radiusSpeed * MOVE_MODEL.minRadius) * MOVE_MODEL.boostFactor;
  const predictor = new LocalPredictor({
    physics: { ...DEFAULT_PHYSICS, ...DEFAULT_PLAY_BOUNDS },
  });
  predictor.reconcile({
    roundId: 'speed-round',
    tick: 0,
    ackSeq: 0,
    x: 0,
    z: 0,
    vx: topBoosted,
    vz: 0,
    r: MIN_RADIUS,
    boostActive: true,
    alive: true,
  });
  predictor.setCurrentInput(1, 0);
  predictor.pushSample({ seq: 1, moveX: 1, moveZ: 0 }, 0);
  const atSample = predictor.getDisplayPosition(0);
  const atCap = predictor.getDisplayPosition(10000);
  assert.ok(atSample && atCap, 'predictor display positions exist after reconcile and sample');
  const extra = atCap.x - atSample.x;
  approx(extra, topBoosted * (TICK_MS / 1000), 1e-9, 'predictor extrapolates at most one tick of top boosted speed');
  assert.ok(extra <= topBoosted * (TICK_MS / 1000) + 1e-9, 'predictor extrapolation speed stays within cap');
  assert.ok(topBoosted <= 17.5 && unboostedTop <= 10.81, 'speed upper bounds match reverse curve');
});
