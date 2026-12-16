// 多人限定惩罚道具（仅 P01/P02/P04/P07/P08/P09/P10）与小游戏分数体型结算的独立测试。

import test from 'node:test';
import assert from 'node:assert/strict';
import { MOVE_MODEL, type RoundLayout } from '../../shared/protocol';
import type { PenaltyId } from '../../shared/party';
import type { Match } from '../src/match';
import {
  eventsOfType,
  makeEntity,
  place,
  stepTo,
  testLayout,
  testMatch,
  testSeat,
} from './helpers';

function approx(actual: number, expected: number, eps = 1e-6): void {
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${expected} ± ${eps}, got ${actual}`);
}

function emptyLayout(): RoundLayout {
  return testLayout({ entities: [], pickups: [], routes: [], goldSpawns: [] });
}

// ---------------------------------------------------------------------------
// 目标校验、快照、到期与重连保留
// ---------------------------------------------------------------------------

test('applyPenalty 只允许存活、未离开、非 AI、无盾且当前无效果的真人目标', () => {
  const seats = [
    testSeat('A'),
    testSeat('B'),
    testSeat('C', { isHuman: false, ai: { aggression: 0.5, caution: 0.5, speed: 1 } }),
  ];
  const m = testMatch({ layout: emptyLayout(), seats });
  place(m, 0, -20, -20);
  place(m, 1, 20, 20);
  place(m, 2, 30, -20);

  assert.equal(m.applyPenalty('', 'P01', 'B', 0), false);
  assert.equal(m.applyPenalty('x', 'P03' as PenaltyId, 'B', 0), false);
  assert.equal(m.applyPenalty('x', 'P01', 'no_such', 0), false);
  assert.equal(m.applyPenalty('x', 'P01', 'C', 0), false, 'AI 席位不可选');

  m.seats[1].shieldUntil = 40;
  assert.equal(m.applyPenalty('x', 'P01', 'B', 0), false, '护盾生效中不可选');
  assert.equal(m.applyPenalty('x', 'P01', 'B', 39), false);
  assert.equal(m.applyPenalty('x', 'P01', 'B', 40), true, '护盾在 until 帧开始已到期');

  m.seats[1].shieldUntil = 0;
  m.seats[1].alive = false;
  assert.equal(m.applyPenalty('x', 'P01', 'B', 40), false, '等待复活者不可选');
  m.seats[1].alive = true;
  m.seats[1].respawnAt = 0;

  assert.equal(m.applyPenalty('first', 'P01', 'B', 40), true);
  assert.equal(m.applyPenalty('second', 'P02', 'A', 41), false, '已有当前效果时不可叠加');
  assert.equal(m.applyVoluntaryLeave(1, 41), true);
  assert.equal(m.penaltyState().effect, undefined, '离开（AI 接管）立即清理效果');
});

test('penaltyState 返回快照副本，重连保留同一事件 ID 与剩余计时', () => {
  const m = testMatch({ layout: emptyLayout() });
  place(m, 0, -20, -20);
  place(m, 1, 20, 20);
  assert.equal(m.applyPenalty('evt-1', 'P01', 'B', 0), true);

  const s0 = m.penaltyState();
  assert.equal(s0.effect?.id, 'evt-1');
  assert.equal(s0.effect?.kind, 'P01');
  assert.equal(s0.effect?.target, 'B');
  assert.equal(s0.effect?.untilTick, 60);
  assert.deepEqual(s0.candies, []);
  s0.effect!.untilTick = 9999;
  assert.equal(m.penaltyState().effect?.untilTick, 60, '外部修改快照不影响权威状态');

  // 断线不清效果；重连后仍保留同一事件与剩余绝对截止帧。
  m.applyDisconnect(1, 0);
  m.stepFrame(0);
  m.applyReconnect(1, 10);
  assert.equal(m.penaltyState().effect?.id, 'evt-1');
  assert.equal(m.penaltyState().effect?.untilTick, 60);
  stepTo(m, 59);
  assert.equal(m.penaltyState().effect?.id, 'evt-1', '帧 59 仍有效');
  m.stepFrame(60);
  assert.equal(m.penaltyState().effect, undefined, '帧 60 开始时到期');
});

test('P01/P08/P10 只管理计时且时长正确，不限制移动', () => {
  const cases: Array<{ kind: PenaltyId; frames: number }> = [
    { kind: 'P01', frames: 60 },
    { kind: 'P08', frames: 80 },
    { kind: 'P10', frames: 60 },
  ];
  for (const { kind, frames } of cases) {
    const m = testMatch({ layout: emptyLayout() });
    place(m, 0, -20, -20);
    place(m, 1, 0, 0);
    assert.equal(m.applyPenalty(`e-${kind}`, kind, 'B', 0), true);
    const beforeX = m.seats[1].x;
    m.stepFrame(0, { B: { moveX: 1, moveZ: 0 } });
    assert.ok(m.seats[1].x > beforeX, `${kind} 不应限制移动`);
    stepTo(m, frames - 1);
    assert.equal(m.penaltyState().effect?.kind, kind, `${kind} 在截止帧前仍有效`);
    m.stepFrame(frames);
    assert.equal(m.penaltyState().effect, undefined, `${kind} 到期清除`);
  }
});

// ---------------------------------------------------------------------------
// P02 定身
// ---------------------------------------------------------------------------

test('P02 定身 16 帧：立即止动、不能移动但可被正常吞噬', () => {
  const m = testMatch({ layout: emptyLayout() });
  place(m, 0, -20, -20, { r: 1 });
  place(m, 1, 10, 10, { r: 1 });
  assert.equal(m.applyPenalty('p2', 'P02', 'B', 0), true);
  const x0 = m.seats[1].x;
  const z0 = m.seats[1].z;
  for (let f = 0; f < 16; f++) {
    m.stepFrame(f, { B: { moveX: 1, moveZ: 1 } });
    const s = m.seats[1];
    assert.equal(s.x, x0, `帧 ${f} 定身期间位置不变`);
    assert.equal(s.z, z0);
    assert.equal(s.vx, 0);
    assert.equal(s.vz, 0);
    assert.equal(m.penaltyState().effect?.kind, 'P02');
  }
  m.stepFrame(16, { B: { moveX: 1, moveZ: 0 } });
  assert.ok(m.seats[1].x > x0, '第 16 帧（0.8 秒后）恢复移动');
  assert.equal(m.penaltyState().effect, undefined);

  // 定身不提供吞噬保护
  const m2 = testMatch({ layout: emptyLayout() });
  place(m2, 0, 0, 0, { r: 2.5 });
  place(m2, 1, 2.5, 0, { r: 2 });
  assert.equal(m2.applyPenalty('p2b', 'P02', 'B', 0), true);
  const out = m2.stepFrame(0);
  assert.equal(eventsOfType(out.events, 'holeEat').length, 1);
  assert.equal(m2.seats[1].alive, false);
  assert.equal(m2.penaltyState().effect, undefined, '死亡立即移除效果');
});

// ---------------------------------------------------------------------------
// P04 糖浆路面
// ---------------------------------------------------------------------------

test('P04 糖浆路面：减速 25%，非零输入转过 90° 提前解除', () => {
  const m = testMatch({ layout: emptyLayout() });
  place(m, 0, -20, -20);
  place(m, 1, 0, 0, { r: 0.92 });
  assert.equal(m.applyPenalty('p4', 'P04', 'B', 0), true);
  for (let f = 0; f < 10; f++) {
    m.stepFrame(f, { B: { moveX: 1, moveZ: 0 } });
  }
  const fullSpeed = MOVE_MODEL.baseSpeed + MOVE_MODEL.radiusSpeed * MOVE_MODEL.minRadius;
  approx(m.seats[1].vx, fullSpeed * 0.75);
  assert.equal(m.penaltyState().effect?.kind, 'P04');

  // 45° 转向不解除，且方向基准保持在最初的东向。
  m.stepFrame(10, { B: { moveX: 1, moveZ: 1 } });
  assert.equal(m.penaltyState().effect?.kind, 'P04');
  // 从基准方向转到北向（90°）主动解除，本帧起不再减速。
  m.stepFrame(11, { B: { moveX: 0, moveZ: 1 } });
  assert.equal(m.penaltyState().effect, undefined, '90° 转向立即解除');
  stepTo(m, 20, () => ({ B: { moveX: 0, moveZ: 1 } }));
  approx(m.seats[1].vz, fullSpeed);
});

test('P04 零输入不解除；静止施加后以首次非零输入为基准', () => {
  const m = testMatch({ layout: emptyLayout() });
  place(m, 0, -20, -20);
  place(m, 1, 0, 0);
  assert.equal(m.applyPenalty('p4z', 'P04', 'B', 0), true);
  for (let f = 0; f < 4; f++) m.stepFrame(f);
  assert.equal(m.penaltyState().effect?.kind, 'P04');
  m.stepFrame(4, { B: { moveX: 0, moveZ: -1 } });
  assert.equal(m.penaltyState().effect?.kind, 'P04', '首次非零输入只建立基准');
  m.stepFrame(5, { B: { moveX: 1, moveZ: 0 } });
  assert.equal(m.penaltyState().effect, undefined, '第二次输入与基准成 90° 解除');
});

// ---------------------------------------------------------------------------
// P07 消化不良
// ---------------------------------------------------------------------------

test('P07 消化不良：仅可吞很小 prop（<=0.92×EAT_RATIO），吞满 3 件提前解除', () => {
  const entities = [
    makeEntity({ id: 'small_1', kind: 'prop', x: 0, z: 0, size: 0.5, score: 10 }),
    makeEntity({ id: 'house_1', kind: 'house', x: 10, z: 0, size: 0.5, score: 100 }),
    makeEntity({ id: 'big_prop', kind: 'prop', x: 20, z: 0, size: 0.93, score: 30 }),
    makeEntity({ id: 'small_2', kind: 'prop', x: 30, z: 0, size: 0.92, score: 20 }),
    makeEntity({ id: 'small_3', kind: 'prop', x: 40, z: 0, size: 0.3, score: 30 }),
  ];
  const m = testMatch({ layout: testLayout({ entities, pickups: [] }) });
  place(m, 0, 10, 0, { r: 1.5 });
  place(m, 1, -40, 40, { r: 1 });

  assert.equal(m.applyPenalty('p7', 'P07', 'A', 0), true);
  assert.equal(m.penaltyState().effect?.progress, 0);

  let out = m.stepFrame(0);
  assert.equal(eventsOfType(out.events, 'eat').length, 0, '不能吞建筑');
  assert.equal(m.entities.house_1.active, true);
  assert.equal(m.penaltyState().effect?.progress, 0);

  // 大 prop 超过 0.92 上限：不可吞
  place(m, 0, 20, 0);
  out = m.stepFrame(1);
  assert.equal(eventsOfType(out.events, 'eat').length, 0, '不能吞大 prop');
  assert.equal(m.entities.big_prop.active, true);

  // 第 1 件小 prop：计入进度
  place(m, 0, 0, 0);
  out = m.stepFrame(2);
  assert.equal(eventsOfType(out.events, 'eat')[0]?.entityId, 'small_1');
  assert.equal(m.penaltyState().effect?.progress, 1);

  // 恰好 0.92 的小 prop：可吞，进度 2
  place(m, 0, 30, 0);
  out = m.stepFrame(3);
  assert.equal(eventsOfType(out.events, 'eat')[0]?.entityId, 'small_2');
  assert.equal(m.penaltyState().effect?.progress, 2);

  // 第 3 件：本帧仍吞下并结算，随后效果提前解除
  place(m, 0, 40, 0);
  out = m.stepFrame(4);
  assert.equal(eventsOfType(out.events, 'eat')[0]?.entityId, 'small_3');
  assert.equal(m.penaltyState().effect, undefined, '吞满 3 件普通小物提前解除');
  assert.ok(m.seats[0].score >= 60);

  // 效果解除后建筑恢复可吞
  place(m, 0, 10, 0, { r: Math.max(1.5, m.seats[0].r) });
  out = m.stepFrame(5);
  assert.equal(eventsOfType(out.events, 'eat')[0]?.entityId, 'house_1');
  assert.equal(m.entities.house_1.active, false);
});

// ---------------------------------------------------------------------------
// P09 尾巴漏糖
// ---------------------------------------------------------------------------

test('P09 尾巴漏糖：每走 3 格掉 1 颗、最多 4 颗，每颗 3 秒后消失', () => {
  const m = testMatch({ layout: emptyLayout() });
  place(m, 0, 0, 0, { r: 1 });
  place(m, 1, 60, 40, { r: 1 });
  assert.equal(m.applyPenalty('p9', 'P09', 'A', 0), true);
  assert.equal(m.penaltyState().effect?.kind, 'P09');

  const seen = new Set<string>();
  const spawned: Array<{ id: string; until: number }> = [];
  let maxSeen = 0;
  for (let f = 0; f < 80; f++) {
    m.stepFrame(f, { A: { moveX: 1, moveZ: 0 } });
    const st = m.penaltyState();
    maxSeen = Math.max(maxSeen, st.candies.length);
    for (const c of st.candies) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      assert.equal(c.owner, 'A');
      assert.equal(c.untilTick, f + 60, '糖果从生成帧起 60 帧（3 秒）有效');
      spawned.push({ id: c.id, until: c.untilTick });
    }
  }
  assert.ok(spawned.length >= 1, '移动 3 格后应留下糖果');
  assert.equal(spawned.length, 4, '单次效果最多生成 4 颗糖');
  assert.equal(maxSeen, 4);
  assert.equal(m.penaltyState().effect?.kind, 'P09', '第 80 个有效帧内仍生效');
  m.stepFrame(80);
  assert.equal(m.penaltyState().effect, undefined, 'P09 持续 4 秒（80 帧）后结束');
  // 糖果独立于效果到期，3 秒后消失。
  const last = spawned[spawned.length - 1];
  assert.ok(last.until > m.tick, '最后一颗糖在效果结束时仍存在');
  stepTo(m, last.until - 1);
  assert.ok(m.penaltyState().candies.some((c) => c.id === last.id));
  m.stepFrame(last.until);
  assert.ok(!m.penaltyState().candies.some((c) => c.id === last.id));
  stepTo(m, 200);
  assert.deepEqual(m.penaltyState().candies, []);
});

test('P09 糖果仅其他在线真人可吃：+5 分、不受倍率、不成长，目标不扣分', () => {
  const seats = [
    testSeat('A'),
    testSeat('B'),
    testSeat('C', { isHuman: false, ai: { aggression: 0.5, caution: 0.5, speed: 1 } }),
  ];
  const m = testMatch({ layout: emptyLayout(), seats });
  place(m, 0, 0, 0, { r: 1 });
  place(m, 1, -30, -30, { r: 1 });
  place(m, 2, 30, -30, { r: 1 });
  assert.equal(m.applyPenalty('p9e', 'P09', 'A', 0), true);

  let candy: { id: string; x: number; z: number } | null = null;
  for (let f = 0; f < 30 && !candy; f++) {
    m.stepFrame(f, { A: { moveX: 1, moveZ: 0 } });
    const list = m.penaltyState().candies;
    if (list.length > 0) candy = { id: list[0].id, x: list[0].x, z: list[0].z };
  }
  assert.ok(candy, '应生成至少一颗糖果');
  const ownerScore = m.seats[0].score;
  const nextFrame = m.tick + 1;

  // 目标自己停在糖果上不能吃自己的糖。
  place(m, 0, candy!.x, candy!.z, { vx: 0, vz: 0, r: 1 });
  m.stopPartyMovement();
  m.stepFrame(nextFrame);
  assert.ok(m.penaltyState().candies.some((c) => c.id === candy!.id), '目标不能吃自己的糖');
  assert.equal(m.seats[0].score, ownerScore);

  // 离线真人与 AI 都不能吃。
  const frame = m.tick + 1;
  place(m, 1, candy!.x, candy!.z, { r: 1, score: 100 });
  place(m, 2, candy!.x, candy!.z, { r: 1 });
  m.seats[1].offline = true;
  m.seats[1].doubleUntil = frame + 100;
  m.seats[1].combo = 2;
  m.seats[1].comboUntil = frame + 100;
  m.stepFrame(frame);
  assert.ok(m.penaltyState().candies.some((c) => c.id === candy!.id), '离线者/AI 不能吃糖');
  assert.equal(m.seats[1].score, 100);

  // 同一真人重连在线后成为最近合法吃糖者：固定 +5，不成长、不改连击、目标不扣分。
  const ownerBefore = m.seats[0].score;
  const rBefore = m.seats[1].r;
  const eatenBefore = m.seats[1].eaten;
  const comboSaved = m.seats[1].combo;
  m.seats[1].offline = false;
  m.seats[2].x = 50;
  m.seats[2].z = 30;
  m.stepFrame(m.tick + 1);
  assert.ok(!m.penaltyState().candies.some((c) => c.id === candy!.id), '其他在线真人吃掉糖果');
  assert.equal(m.seats[1].score, 105);
  assert.equal(m.seats[1].r, rBefore);
  assert.equal(m.seats[1].eaten, eatenBefore);
  assert.equal(m.seats[1].combo, comboSaved);
  assert.equal(m.seats[0].score, ownerBefore, '目标不扣分');
});

test('P09 目标死亡立即清除效果，已留下糖果继续存在', () => {
  const m = testMatch({ layout: emptyLayout() });
  place(m, 0, 0, 0, { r: 1 });
  place(m, 1, 30, 30, { r: 1 });
  assert.equal(m.applyPenalty('p9d', 'P09', 'A', 0), true);
  let spawned = false;
  for (let f = 0; f < 30 && !spawned; f++) {
    m.stepFrame(f, { A: { moveX: 1, moveZ: 0 } });
    spawned = m.penaltyState().candies.length > 0;
  }
  assert.equal(spawned, true);
  const candiesBefore = m.penaltyState().candies.length;
  // 让 B 吞掉 A（拉开体型差并贴近）。
  const f = m.tick + 1;
  place(m, 0, 20, 20, { r: 1, alive: true });
  place(m, 1, 20, 20, { r: 3, alive: true, shieldUntil: 0 });
  // A 半径小于 B；改为让 A 在 B 洞口内：B=3, A=1.5 满足 1.25 门槛
  place(m, 0, 20, 20, { r: 1.5, alive: true });
  place(m, 1, 20, 20, { r: 3, alive: true, shieldUntil: 0 });
  m.stepFrame(f, { A: { moveX: 0, moveZ: 0 } });
  assert.equal(m.seats[0].alive, false);
  assert.equal(m.penaltyState().effect, undefined);
  assert.ok(m.penaltyState().candies.length >= Math.min(1, candiesBefore));
});

// ---------------------------------------------------------------------------
// 小游戏结算与暂停清场
// ---------------------------------------------------------------------------

test('applyPartyResults 原子更新分数与半径；等待复活者按复活半径缩放', () => {
  const m = testMatch({ layout: emptyLayout() });
  place(m, 0, -20, -20, { r: 2, score: 100 });
  place(m, 1, 20, 20, { r: 2, score: 100 });
  const calls: Array<[number, number]> = [];
  m.applyPartyResults(
    [
      { playerId: 'A', delta: 10, won: true },
      { playerId: 'B', delta: -15, won: false },
      { playerId: 'ghost', delta: 99, won: true },
    ],
    (r, delta) => {
      calls.push([r, delta]);
      return r * (1 + delta / 100);
    },
  );
  assert.equal(m.seats[0].score, 110);
  assert.equal(m.seats[1].score, 85);
  approx(m.seats[0].r, 2.2);
  approx(m.seats[1].r, 1.7);
  assert.deepEqual(calls, [[2, 10], [2, -15]]);

  // 等待复活者：分数立即更新，半径缩放暂存并在复活时应用到复活半径。
  const s = m.seats[1];
  const oldR = s.r;
  s.alive = false;
  s.respawnAt = 10;
  s.deathR = 2;
  s.pendingPartyRespawnR = null;
  s.score = 200;
  m.applyPartyResults([{ playerId: 'B', delta: 1, won: true }], (r, d) => r + d * 0.1);
  assert.equal(s.score, 201, '等待复活者分数立即更新');
  assert.equal(s.alive, false);
  approx(s.r, oldR, 1e-9);
  stepTo(m, 10);
  assert.equal(s.alive, true);
  // 复活基础半径 = max(0.92, 2×0.85) = 1.7；应用 scale 后 = 1.8。
  approx(s.r, 1.8);
  assert.equal(s.pendingPartyRespawnR, null);
});

test('applyPartyResults 在 scale 抛错时不产生部分修改', () => {
  const m = testMatch({ layout: emptyLayout() });
  place(m, 0, -20, -20, { r: 2, score: 100 });
  place(m, 1, 20, 20, { r: 2, score: 100 });
  let calls = 0;
  assert.throws(() => {
    m.applyPartyResults(
      [
        { playerId: 'A', delta: 10, won: true },
        { playerId: 'B', delta: -5, won: false },
      ],
      (r, d) => {
        calls += 1;
        if (calls === 2) throw new Error('scale failed');
        return r + d;
      },
    );
  }, /scale failed/);
  assert.equal(m.seats[0].score, 100);
  assert.equal(m.seats[1].score, 100);
  assert.equal(m.seats[0].r, 2);
  assert.equal(m.seats[1].r, 2);
});

test('stopPartyMovement 清空输入方向与速度遗留，不改体型和计时', () => {
  const m = testMatch({ layout: emptyLayout() });
  place(m, 0, -20, -20, { r: 1 });
  place(m, 1, 0, 0, { r: 1 });
  assert.equal(m.applyPenalty('p4s', 'P04', 'B', 0), true);
  m.stepFrame(0, {
    A: { moveX: 0, moveZ: 1 },
    B: { moveX: 1, moveZ: 0 },
  });
  const rA = m.seats[0].r;
  const rB = m.seats[1].r;
  const scoreA = m.seats[0].score;
  const until = m.penaltyState().effect!.untilTick;
  const xA = m.seats[0].x;
  const zA = m.seats[0].z;
  const xB = m.seats[1].x;
  const zB = m.seats[1].z;
  assert.ok(Math.hypot(m.seats[0].vx, m.seats[0].vz) > 0);
  assert.ok(Math.hypot(m.seats[1].vx, m.seats[1].vz) > 0);

  m.stopPartyMovement();
  for (const s of m.seats) {
    assert.equal(s.inputDx, 0);
    assert.equal(s.inputDz, 0);
    assert.equal(s.lastInputFrame, null);
    assert.equal(s.vx, 0);
    assert.equal(s.vz, 0);
  }
  assert.equal(m.seats[0].r, rA);
  assert.equal(m.seats[1].r, rB);
  assert.equal(m.seats[0].score, scoreA);
  assert.equal(m.penaltyState().effect?.untilTick, until, '暂停/恢复不改效果计时');
  assert.equal(m.seats[0].x, xA);
  assert.equal(m.seats[0].z, zA);
  assert.equal(m.seats[1].x, xB);
  assert.equal(m.seats[1].z, zB);

  // 下一帧无新输入时不因遗留速度漂移。
  m.stepFrame(1);
  assert.equal(m.seats[0].x, xA);
  assert.equal(m.seats[0].z, zA);
  assert.equal(m.seats[1].x, xB);
  assert.equal(m.seats[1].z, zB);
});

test('P07 即使体型足够也不能吞掉另一名玩家，效果解除后恢复', () => {
  const m = testMatch({ layout: emptyLayout() });
  place(m, 0, 0, 0, { r: 2.5 });
  place(m, 1, 1, 0, { r: 1.1 });
  assert.ok(m.applyPenalty('p7-vs-hole', 'P07', 'A', 0));
  for (let f = 0; f < 80; f++) m.stepFrame(f);
  assert.ok(m.seats[1].alive);
  m.stepFrame(80);
  assert.equal(m.seats[1].alive, false);
});

test('小游戏转分后同步更新跨过体型门槛的等级', () => {
  const m = testMatch({ layout: emptyLayout() });
  place(m, 0, 0, 0, { r: 1.44, score: 2000 });
  place(m, 1, 12, 12, { r: 1.46, score: 2000 });
  m.seats[1].level = 1;
  m.applyPartyResults([
    { playerId: 'A', delta: 50, won: true }, { playerId: 'B', delta: -50, won: false },
  ], (radius, delta) => radius + Math.sign(delta) * 0.02);
  assert.deepEqual(m.seats.slice(0, 2).map(s => s.level), [1, 0]);
});
