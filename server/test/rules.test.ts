// 规则级精确 tick 测试（不经过网络，逐帧复现 docs/multiplayer-acceptance.md 的 B/C/D 与同步边界）。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMBO_WINDOW_FRAMES,
  GOLD_CRATE_SCORE,
  HOLE_EAT_RATIO,
  OPPONENT_EAT_SCORE,
  PICKUP_DURATION_FRAMES,
  PICKUP_RESPAWN_FRAMES,
  PROTECT_FRAMES,
  START_RADIUS,
  TICK_MS,
  applyDelta,
  createViewFromFull,
  stepMovement,
  type NetEvent,
} from '../../shared/protocol';
import {
  goldEntity,
  makeEntity,
  makePickup,
  place,
  stepTo,
  testLayout,
  testMatch,
  testSeat,
  eventsOfType,
} from './helpers';

function approx(actual: number, expected: number, eps = 1e-6): void {
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${expected} ± ${eps}, got ${actual}`);
}

// ---------------------------------------------------------------------------
// B1 半径与洞口门槛
// ---------------------------------------------------------------------------

test('B1 半径与洞口门槛：仅 R=1.25r 且中心恰在洞口边界时被吞', () => {
  // ① R < 1.25r，B 中心在 A 洞内 → 不吞
  {
    const m = testMatch({ ids: ['A', 'B'] });
    place(m, 0, 0, 0, { r: 2.0 });
    place(m, 1, 0.5, 0, { r: 2.0 });
    const out = m.stepFrame(0);
    assert.equal(eventsOfType(out.events, 'holeEat').length, 0);
    assert.equal(m.seats[1].alive, true);
  }
  // ② R = 1.25r，B 中心在 A 洞外（边缘重叠）→ 不吞
  {
    const m = testMatch({ ids: ['A', 'B'] });
    place(m, 0, 0, 0, { r: 2.5 });
    place(m, 1, 2.6, 0, { r: 2.0 });
    const out = m.stepFrame(0);
    assert.equal(eventsOfType(out.events, 'holeEat').length, 0);
    assert.equal(m.seats[1].alive, true);
  }
  // ③ R = 1.25r，B 中心恰在 A 洞口边界 → A 吞 B
  {
    const m = testMatch({ ids: ['A', 'B'] });
    place(m, 0, 0, 0, { r: 2.5, score: 100 });
    place(m, 1, 2.5, 0, { r: 2.0, score: 500 });
    const out = m.stepFrame(0);
    const eats = eventsOfType(out.events, 'holeEat');
    assert.equal(eats.length, 1);
    assert.equal(eats[0].eaterId, 'A');
    assert.equal(eats[0].victimId, 'B');
    assert.equal(eats[0].points, OPPONENT_EAT_SCORE);
    assert.equal(eats[0].tick, 0);
    assert.equal(eats[0].id, 1);
    assert.equal(m.seats[1].alive, false);
    assert.equal(m.seats[1].respawnAt, 60);
    // 被吞者保留全部积分；吞者固定 +260 且首版不增加体型
    assert.equal(m.seats[1].score, 500);
    assert.equal(m.seats[0].score, 100 + OPPONENT_EAT_SCORE);
    assert.equal(m.seats[0].r, 2.5);
    assert.equal(m.seats[0].opponentsEaten, 1);
  }
});

// ---------------------------------------------------------------------------
// B2 先移动、帧初半径、下帧增长
// ---------------------------------------------------------------------------

test('B2① 先移动再裁决：B 在帧 0 移入 A 洞口内即被吞', () => {
  const m = testMatch({ ids: ['A', 'B'] });
  place(m, 0, 0, 0, { r: 2.5 });
  place(m, 1, 2.56, 0, { r: 2.0 });
  // 帧 0 输入使 B 向左加速：vx = -62*0.05 = -3.1，位移 -0.155 → x = 2.405 <= 2.5
  const out = m.stepFrame(0, { B: { moveX: -1, moveZ: 0 } });
  const eats = eventsOfType(out.events, 'holeEat');
  assert.equal(eats.length, 1);
  assert.equal(eats[0].eaterId, 'A');
  assert.equal(eats[0].victimId, 'B');
  assert.equal(m.seats[1].alive, false);
  assert.equal(eats[0].tick, 0);
});

test('B2② 帧初半径判定：帧 N 吃小件后帧末成长达标，同帧不能连吞，帧 N+1 才能吞', () => {
  // 使用普通小件（非建筑）作为“城市目标”：小件在低半径有成长加成，能稳定把 A 从 1.15 推过 1.25；
  // 不改动玩法数值来迁就测试初值，并严格验证“帧初不达标 / 帧末达标 / 本帧不连吞 / 下一帧才吞”。
  const layout = testLayout({
    entities: [makeEntity({ id: 'snack_test', kind: 'prop', x: 0, z: 0, size: 1.15, score: 50, solidR: 0 })],
  });
  const m = testMatch({ ids: ['A', 'B'], layout });
  place(m, 0, 0, 0, { r: 1.15 });
  place(m, 1, 0.4, 0, { r: 1.0 });
  // 帧 0 开始前：A 半径未达 1.25 × B 半径，B 中心已在 A 洞内（0.4 < 1.15），若误用帧末成长会连吞。
  assert.ok(m.seats[0].r < 1.25 * m.seats[1].r, '帧初 A 半径必须未达到互吞门槛');
  assert.ok(Math.hypot(m.seats[1].x - m.seats[0].x, m.seats[1].z - m.seats[0].z) <= m.seats[0].r, 'B 中心在 A 洞内');
  const bScoreBefore = m.seats[1].score;
  const out0 = m.stepFrame(0);
  const eat0 = eventsOfType(out0.events, 'eat');
  assert.equal(eat0.length, 1);
  assert.equal(eat0[0].entityId, 'snack_test');
  assert.equal(eat0[0].holeId, 'A');
  assert.equal(eventsOfType(out0.events, 'holeEat').length, 0, '帧 0 不能使用帧末新半径连吞 B');
  assert.equal(m.seats[1].alive, true);
  assert.equal(m.seats[0].opponentsEaten, 0);
  assert.equal(m.seats[1].score, bScoreBefore);
  // 帧 0 结束时 A 的半径已经超过门槛，且 B 中心仍在新半径内 → 下一帧必然吞掉。
  assert.ok(m.seats[0].r > 1.25 * m.seats[1].r, `A 应在帧 0 结束时成长到 >1.25，实际 ${m.seats[0].r}`);
  assert.ok(Math.hypot(m.seats[1].x - m.seats[0].x, m.seats[1].z - m.seats[0].z) <= m.seats[0].r, 'B 中心在 A 新半径内');
  const out1 = m.stepFrame(1);
  const eats = eventsOfType(out1.events, 'holeEat');
  assert.equal(eats.length, 1);
  assert.equal(eats[0].tick, 1);
  assert.equal(eats[0].eaterId, 'A');
  assert.equal(eats[0].victimId, 'B');
  assert.equal(m.seats[0].opponentsEaten, 1);
  assert.equal(m.seats[1].alive, false);
});

// ---------------------------------------------------------------------------
// B3 争抢同一建筑/道具：最近者胜，等距按固定席位号；双倍下帧生效
// ---------------------------------------------------------------------------

function contestRound(kind: 'building' | 'pickup', aX: number, bX: number, swapInputOrder: boolean): string | null {
  const layout =
    kind === 'building'
      ? testLayout({ entities: [makeEntity({ id: 'bld_test', kind: 'house', x: 0, z: 0, size: 0.5, score: 100 })] })
      : testLayout({ pickups: [makePickup({ id: 'pickup_test', type: 'double', x: 0, z: 0 })] });
  // 席位顺序：B 为 seat 0（开局抽签 B 优先于 A）
  const m = testMatch({ ids: ['B', 'A'], layout });
  place(m, 0, bX, 0, { r: 1.5 }); // B
  place(m, 1, aX, 0, { r: 1.5 }); // A
  const a = { moveX: 0, moveZ: 0 };
  const b = { moveX: 0, moveZ: 0 };
  const inputs = swapInputOrder ? { A: a, B: b } : { B: b, A: a };
  const out = m.stepFrame(0, inputs);
  if (kind === 'building') {
    const eats = eventsOfType(out.events, 'eat');
    assert.equal(eats.length, 1, '每个目标只结算一次');
    assert.equal(m.entities.bld_test.active, false);
    return eats[0].holeId;
  }
  const picks = eventsOfType(out.events, 'pickup');
  assert.equal(picks.length, 1, '每个目标只结算一次');
  assert.equal(m.pickups.pickup_test.active, false);
  assert.equal(m.pickups.pickup_test.respawnAt, PICKUP_RESPAWN_FRAMES);
  const winner = picks[0].holeId;
  // 帧 T 拾取：T 帧不生效，T+1..T+N 生效，until = T+1+N
  const w = m.seats.find((s) => s.playerId === winner)!;
  assert.equal(w.doubleUntil, 1 + PICKUP_DURATION_FRAMES.double);
  return winner;
}

test('B3 争抢建筑：移动后更近者胜，等距按席位顺序 B 优先，与输入顺序无关', () => {
  for (const swap of [false, true]) {
    assert.equal(contestRound('building', -1.2, 1.3, swap), 'A'); // A 更近 (1.2 < 1.3)
    assert.equal(contestRound('building', -1.35, 1.2, swap), 'B'); // B 更近 (1.2 < 1.35)
    assert.equal(contestRound('building', -1.25, 1.25, swap), 'B'); // 等距 → B 席位靠前
  }
});

test('B3 争抢道具：移动后更近者胜，等距按席位顺序 B 优先，与输入顺序无关', () => {
  for (const swap of [false, true]) {
    assert.equal(contestRound('pickup', -1.2, 1.3, swap), 'A');
    assert.equal(contestRound('pickup', -1.35, 1.2, swap), 'B');
    assert.equal(contestRound('pickup', -1.25, 1.25, swap), 'B');
  }
});

test('B3 同帧取得双倍积分道具与建筑：本帧不享受新倍率，下一帧生效', () => {
  const layout = testLayout({
    entities: [
      makeEntity({ id: 'bld_1', kind: 'house', x: 0, z: 0, size: 0.4, score: 100 }),
      makeEntity({ id: 'bld_2', kind: 'house', x: 1.75, z: 0, size: 0.4, score: 100 }),
    ],
    pickups: [makePickup({ id: 'pickup_double', type: 'double', x: 0, z: 0 })],
  });
  const m = testMatch({ ids: ['A', 'B'], layout });
  place(m, 0, 0, 0, { r: 1.5 });
  place(m, 1, 50, -40, { r: 1.5 });
  const out0 = m.stepFrame(0);
  const eat0 = eventsOfType(out0.events, 'eat');
  assert.equal(eat0.length, 1);
  assert.equal(eat0[0].holeId, 'A');
  assert.equal(eat0[0].points, 100, '帧 0 不享受新双倍');
  assert.equal(eat0[0].multiplier, 1);
  const pick = eventsOfType(out0.events, 'pickup');
  assert.equal(pick.length, 1);
  assert.equal(pick[0].tick, 0);
  assert.equal(m.seats[0].doubleUntil, 1 + PICKUP_DURATION_FRAMES.double);
  // 帧 1：双倍生效；连击第 2 次 → scoreMultiplier(2, true, false) = min(4, 2×2) = 4
  const out1 = m.stepFrame(1, { A: { moveX: 1, moveZ: 0 } });
  const eat1 = eventsOfType(out1.events, 'eat');
  assert.equal(eat1.length, 1);
  assert.equal(eat1[0].entityId, 'bld_2');
  assert.equal(eat1[0].combo, 2);
  assert.equal(eat1[0].multiplier, 4);
  assert.equal(eat1[0].points, 400);
  // 连击窗口：帧 1 后直到 1+60 仍可续
  assert.equal(COMBO_WINDOW_FRAMES, 60);
});

// ---------------------------------------------------------------------------
// B4 同帧连锁与大者优先
// ---------------------------------------------------------------------------

test('B4 同帧连锁：A 吞 B；B 不吞 C、不取得 X；C 存活；B 不扣分', () => {
  const layout = testLayout({
    pickups: [makePickup({ id: 'pickup_x', type: 'double', x: 2.5, z: 3.0 })],
  });
  const m = testMatch({ ids: ['A', 'B', 'C'], layout });
  place(m, 0, 0, 0, { r: 2.6, score: 100 });
  place(m, 1, 2.5, 0, { r: 2.0, score: 500 });
  place(m, 2, 4.3, 0, { r: 0.5, score: 300 });
  const out = m.stepFrame(0);
  const holeEats = eventsOfType(out.events, 'holeEat');
  assert.equal(holeEats.length, 1);
  assert.equal(holeEats[0].eaterId, 'A');
  assert.equal(holeEats[0].victimId, 'B');
  assert.equal(m.seats[1].alive, false);
  assert.equal(m.seats[2].alive, true, 'C 仍存活');
  assert.equal(m.seats[1].score, 500, 'B 不因被吞扣分');
  assert.equal(m.seats[0].score, 100 + OPPONENT_EAT_SCORE);
  assert.equal(m.pickups.pickup_x.active, true, 'X 不为 B 所有且仍在地图上');
  assert.equal(eventsOfType(out.events, 'pickup').length, 0);
  assert.equal(m.seats[1].doubleUntil, 0);
  assert.equal(m.seats[1].opponentsEaten, 0);
  assert.equal(m.seats[2].opponentsEaten, 0);
});

// ---------------------------------------------------------------------------
// C1 复活时刻、半径与位置
// ---------------------------------------------------------------------------

function killBAtZero(opts: {
  layout: ReturnType<typeof testLayout>;
  bR: number;
  aR: number;
  bScore?: number;
}) {
  const m = testMatch({ ids: ['A', 'B'], layout: opts.layout });
  place(m, 0, 0, 0, { r: opts.aR });
  place(m, 1, 0.5, 0, { r: opts.bR, score: opts.bScore ?? 0 });
  const out0 = m.stepFrame(0);
  assert.equal(eventsOfType(out0.events, 'holeEat').length, 1);
  return m;
}

test('C1 复活时刻 T+60、半径 0.85 且不低于初始半径、点位优先远离最近威胁', () => {
  const r = START_RADIUS; // 0.92
  const twoPoints = [
    { id: 'spawn_a', x: 10 * r, z: 0 }, // 距 A 10r
    { id: 'spawn_b', x: -20 * r, z: 0 }, // 距 A 20r
  ];
  const layout = testLayout({ respawnPoints: twoPoints });

  for (const [bR, expectedR] of [
    [2 * r, 2 * r * 0.85],
    [r, r],
  ] as Array<[number, number]>) {
    const aR = bR >= 2 * r ? 2.8 : 2.0;
    const m = killBAtZero({ layout, bR, aR, bScore: 777 });
    assert.equal(m.seats[1].alive, false);
    assert.equal(m.seats[1].respawnAt, 60);
    stepTo(m, 59);
    assert.equal(m.seats[1].alive, false, 'T+59 仍不能移动和争抢');
    assert.equal(m.seats[1].score, 777, '保留原分数');
    const [out60] = stepTo(m, 60);
    assert.equal(m.seats[1].alive, true, 'T+60 帧开始复活');
    approx(m.seats[1].r, expectedR, 1e-9);
    assert.equal(m.seats[1].x, -20 * r, '优先选择离威胁 A 20r 的点');
    assert.equal(m.seats[1].z, 0);
    assert.equal(m.seats[1].shieldUntil, 60 + PROTECT_FRAMES);
    const respawns = eventsOfType(out60.events, 'holeRespawn');
    assert.equal(respawns.length, 1);
    assert.equal(respawns[0].tick, 60);
    assert.equal(respawns[0].holeId, 'B');
    assert.equal(respawns[0].shieldUntil, 100);
    assert.equal(m.seats[1].score, 777);
  }
});

test('C1 复活点等距时：三倍复活半径内可吞物品总分高者优先，再按候选点 ID 升序', () => {
  const r = START_RADIUS;
  const newR = r; // B 被吞前半径 r，复活半径 r
  // 两个候选点与 A 等距 5
  const basePoints = [
    { id: 'spawn_02', x: 5, z: 0 },
    { id: 'spawn_01', x: -5, z: 0 },
  ];
  // 场景一：spawn_02 附近食物总分高（50 > 10）→ 选 spawn_02
  {
    const layout = testLayout({
      respawnPoints: basePoints,
      entities: [
        makeEntity({ id: 'food_hi', kind: 'prop', x: 5.5, z: 0, size: 0.3, score: 50 }),
        makeEntity({ id: 'food_lo', kind: 'prop', x: -5.2, z: 0, size: 0.3, score: 10 }),
      ],
    });
    const m = killBAtZero({ layout, bR: r, aR: 2.0 });
    stepTo(m, 60);
    assert.equal(m.seats[1].x, 5);
    assert.ok(3 * newR > 0.5);
    // 食物即使在 3r 内但不可吞（size 过大）不计分
  }
  // 场景二：等距且食物总分相同 → 候选点 ID 较小者 spawn_01
  {
    const layout = testLayout({
      respawnPoints: basePoints,
      entities: [
        makeEntity({ id: 'food_a', kind: 'prop', x: 5.3, z: 0, size: 0.3, score: 30 }),
        makeEntity({ id: 'food_b', kind: 'prop', x: -5.3, z: 0, size: 0.3, score: 30 }),
        makeEntity({ id: 'food_big', kind: 'house', x: 4.6, z: 0, size: 5, score: 999 }), // 不可吞，不计分
      ],
    });
    const m = killBAtZero({ layout, bR: r, aR: 2.0 });
    stepTo(m, 60);
    assert.equal(m.seats[1].x, -5);
  }
});

// ---------------------------------------------------------------------------
// C2 保护期 T+60..T+99，T+100 恢复互吞；保护期可拾取
// ---------------------------------------------------------------------------

test('C2 保护期：T+60 至 T+99 双向不能互吞，T+100 由大洞吞掉小洞；保护期可吃物品', () => {
  // 单复活点 (0,0)，A 守在复活点
  const layout = testLayout({
    respawnPoints: [{ id: 'spawn_01', x: 0, z: 0 }],
    entities: [makeEntity({ id: 'item_far', kind: 'prop', x: 40, z: 0, size: 0.3, score: 30 })],
  });
  // 第一轮：A 为 B 的两倍 (2.72 vs 1.36)
  {
    const m = killBAtZero({ layout, bR: 1.6, aR: 2.72 });
    stepTo(m, 59);
    const [out60] = stepTo(m, 60);
    assert.equal(m.seats[1].alive, true);
    approx(m.seats[1].r, 1.36, 1e-9);
    approx(m.seats[0].r, 2.72, 1e-9);
    assert.equal(m.seats[1].x, 0);
    assert.equal(m.seats[1].shieldUntil, 100);
    assert.equal(
      eventsOfType(out60.events, 'holeEat').length,
      0,
      'T+60 保护期不能互吞',
    );
    let eaten = false;
    for (let f = 61; f <= 99; f++) {
      const o = m.stepFrame(f);
      if (eventsOfType(o.events, 'holeEat').length > 0) eaten = true;
    }
    assert.equal(eaten, false, 'T+61..T+99 不能互吞');
    assert.equal(m.seats[1].alive, true);
    const out100 = m.stepFrame(100);
    const eats = eventsOfType(out100.events, 'holeEat');
    assert.equal(eats.length, 1);
    assert.equal(eats[0].eaterId, 'A');
    assert.equal(eats[0].victimId, 'B');
    assert.equal(eats[0].tick, 100);
  }
  // 第二轮：复活后布置为 B 为 A 的两倍（2.0 vs 1.0），B 在保护期能拾取 A 够不到的食物
  {
    const m = killBAtZero({ layout, bR: 1.6, aR: 2.72 });
    stepTo(m, 60);
    // 布置：同心 (0,0)，B 半径 2.0，A 半径 1.0；把物品移到 (1.5,0)
    place(m, 0, 0, 0, { r: 1.0, score: 0 });
    place(m, 1, 0, 0, { r: 2.0, score: 0 });
    m.entities.item_far.x = 1.5;
    m.entities.item_far.z = 0;
    let eatenBefore100 = false;
    let bPicked = false;
    for (let f = 61; f <= 99; f++) {
      const o = m.stepFrame(f);
      if (eventsOfType(o.events, 'holeEat').length > 0) eatenBefore100 = true;
      const picks = eventsOfType(o.events, 'eat');
      if (picks.length > 0) {
        bPicked = picks[0].holeId === 'B';
        assert.equal(picks[0].tick, 61);
      }
    }
    assert.equal(eatenBefore100, false, 'T+61..T+99 B 虽更大也不能吞 A');
    assert.equal(m.seats[0].alive, true);
    assert.equal(bPicked, true, '保护期内 B 能拾取物品');
    assert.equal(m.seats[1].score, 30);
    const out100 = m.stepFrame(100);
    const eats = eventsOfType(out100.events, 'holeEat');
    assert.equal(eats.length, 1);
    assert.equal(eats[0].eaterId, 'B');
    assert.equal(eats[0].victimId, 'A');
    assert.equal(eats[0].tick, 100);
  }
});

// ---------------------------------------------------------------------------
// D1 最后 30 秒共享金箱
// ---------------------------------------------------------------------------

test('D1 金箱：1700 预告，1799 不可领取，1800 落地三个；等距按席位顺序，固定 520 分且不受双倍/体型影响', () => {
  const golds = [
    { id: 'gold_01', x: 10, z: 0, rotY: 0 },
    { id: 'gold_02', x: 20, z: 0, rotY: 0.7 },
    { id: 'gold_03', x: 30, z: 0, rotY: 1.4 },
  ];
  const layout = testLayout({
    goldSpawns: golds,
    entities: golds.map((g) => goldEntity(g.id, g.x, g.z)),
  });
  const m = testMatch({ ids: ['A', 'B'], layout });
  place(m, 0, 0, 0, { r: 1.0, doubleUntil: 2500 }); // 甲有双倍且席位靠前
  place(m, 1, 0, 5, { r: 1.0 });

  stepTo(m, 1699);
  assert.equal(m.goldPreview, null);
  assert.equal(m.goldActive, false);
  assert.equal(m.entities.gold_01.active, false);

  // 帧 1700：预告三个落点，仍不可领取
  const [out1700] = stepTo(m, 1700);
  assert.equal(out1700.events.filter((e) => e.type === 'goldPreview').length, 1);
  const preview = m.goldPreview as Array<{ id: string }> | null;
  assert.equal(preview?.length, 3);
  assert.deepEqual(preview?.map((g) => g.id), ['gold_01', 'gold_02', 'gold_03']);
  assert.equal(m.goldActive, false);
  for (const g of golds) assert.equal(m.entities[g.id].active, false);

  stepTo(m, 1799);
  assert.equal(m.goldActive, false);
  for (const g of golds) assert.equal(m.entities[g.id].active, false, '1799 仍不可领取');

  // 帧 1800：三个共享金箱出现
  const [out1800] = stepTo(m, 1800);
  assert.equal(eventsOfType(out1800.events, 'goldSpawn').length, 1);
  assert.equal(m.goldActive, true);
  for (const g of golds) assert.equal(m.entities[g.id].active, true);

  // 两人同时等距触及第一箱 → 甲（席位靠前）获得；双倍不放大金箱分；体型不变
  place(m, 0, 10, 0.5, { r: 1.0, doubleUntil: 2500 });
  place(m, 1, 10, -0.5, { r: 1.0 });
  const rBefore = m.seats.map((s) => s.r);
  const scoreBefore = m.seats.map((s) => s.score);
  const out1801 = m.stepFrame(1801);
  const eat1 = eventsOfType(out1801.events, 'eat');
  assert.equal(eat1.length, 1);
  assert.equal(eat1[0].kind, 'gold');
  assert.equal(eat1[0].entityId, 'gold_01');
  assert.equal(eat1[0].holeId, 'A');
  assert.equal(eat1[0].points, GOLD_CRATE_SCORE);
  assert.equal(eat1[0].multiplier, 1);
  assert.equal(eat1[0].combo, 0);
  assert.equal(GOLD_CRATE_SCORE, 2 * 260, '相当于两栋普通住宅基础分');
  approx(m.seats[0].score - scoreBefore[0], GOLD_CRATE_SCORE, 1e-9);
  approx(m.seats[0].r, rBefore[0], 1e-9);
  assert.equal(m.seats[0].goldCrates, 1);
  assert.equal(m.seats[0].doubleUntil, 2500, '双倍状态不受金箱影响');
  assert.equal(m.entities.gold_01.active, false);

  // 乙单独取得第二箱
  place(m, 1, 20, 0, { r: 1.0 });
  const out1802 = m.stepFrame(1802);
  const eat2 = eventsOfType(out1802.events, 'eat');
  assert.equal(eat2.length, 1);
  assert.equal(eat2[0].entityId, 'gold_02');
  assert.equal(eat2[0].holeId, 'B');
  assert.equal(eat2[0].points, GOLD_CRATE_SCORE);
  approx(m.seats[1].score - scoreBefore[1], GOLD_CRATE_SCORE, 1e-9);
  approx(m.seats[1].r, rBefore[1], 1e-9);
  // 共享世界只剩第三箱可见/可领取
  const activeGolds = golds.filter((g) => m.entities[g.id].active).map((g) => g.id);
  assert.deepEqual(activeGolds, ['gold_03']);
  // 金箱任意体型可吞：初始半径以下也行（不设最小体型）
  place(m, 0, 30, 0, { r: 0.2 });
  const out1803 = m.stepFrame(1803);
  const eat3 = eventsOfType(out1803.events, 'eat');
  assert.equal(eat3.length, 1);
  assert.equal(eat3[0].holeId, 'A');
  assert.equal(eat3[0].entityId, 'gold_03');
  assert.equal(m.seats[0].goldCrates, 2);
});

// ---------------------------------------------------------------------------
// D2 最后一帧计分 / 无有效 2400
// ---------------------------------------------------------------------------

test('D2 帧 2399 内完成的得分计入最终判分；不存在帧 2400，迟到输入不改写结果', () => {
  const layout = testLayout({
    entities: [makeEntity({ id: 'last_house', kind: 'house', x: 30, z: 0, size: 0.5, score: 60 })],
  });
  const m = testMatch({ ids: ['A', 'B'], layout });
  place(m, 0, 0, 0, { r: 1.0, score: 100 });
  place(m, 1, 50, 0, { r: 1.0, score: 50 });
  stepTo(m, 2398);
  assert.equal(m.phase, 'playing');
  assert.equal(m.entities.last_house.active, true);
  assert.equal(m.tick, 2398);
  place(m, 1, 30, 0, { r: 1.0, score: 50 });
  // 迟到的输入在帧 2399 之后到达：对局已经结束，不处理
  const out = m.stepFrame(2399, { A: { moveX: 1, moveZ: 0 } });
  assert.equal(m.phase, 'ended');
  assert.equal(m.tick, 2399);
  assert.equal(out.ended, true);
  const eats = eventsOfType(out.events, 'eat');
  assert.equal(eats.length, 1);
  assert.equal(eats[0].tick, 2399);
  assert.equal(eats[0].holeId, 'B');
  assert.equal(m.seats[1].score, 110);
  const result = m.result!;
  assert.ok(result);
  assert.equal(result.endedAtTick, 2399);
  assert.equal(result.durationFrames, 2400);
  assert.deepEqual(result.winners, ['B']);
  assert.equal(result.ranking[0].playerId, 'B');
  assert.equal(result.ranking[0].rank, 1);
  assert.equal(result.ranking[1].rank, 2);
  assert.ok(Object.isFrozen(result), '结算冻结');
  // 不存在帧 2400：调用被拒绝，终态与分数不变
  assert.throws(() => m.stepFrame(2400, { B: { moveX: 1, moveZ: 0 } }));
  assert.deepEqual(m.result, result);
  assert.equal(m.seats[0].score, 100);
  assert.equal(m.seats[1].score, 110);
  // 重复读取同一冻结结果
  assert.strictEqual(JSON.stringify(m.result), JSON.stringify(result));
});

test('D2 帧 2399 新得分不足以反超时名次不变；结算后事件不再改变', () => {
  const m = testMatch({ ids: ['A', 'B'] });
  place(m, 0, 0, 0, { r: 1.0, score: 100 });
  place(m, 1, 30, 0, { r: 1.0, score: 50 });
  stepTo(m, 2399);
  assert.equal(m.phase, 'ended');
  assert.deepEqual(m.result!.winners, ['A']);
  assert.equal(m.result!.ranking[0].score, 100);
  assert.equal(m.result!.ranking[1].score, 50);
});

// ---------------------------------------------------------------------------
// D3 同分并列
// ---------------------------------------------------------------------------

test('D3 同分并列：所有最高分玩家同获冠军，不产生唯一胜者', () => {
  for (const ids of [
    ['A', 'B'],
    ['B', 'A'],
    ['A', 'B', 'C'],
  ]) {
    const m = testMatch({ ids });
    if (ids.length === 2) {
      place(m, 0, 0, 0, { r: 1.0, score: 500 });
      place(m, 1, 30, 0, { r: 1.0, score: 500 });
      stepTo(m, 2399);
      const r = m.result!;
      assert.deepEqual([...r.winners].sort(), ['A', 'B']);
      assert.equal(r.ranking.length, 2);
      assert.deepEqual(r.ranking.map((e) => e.rank), [1, 1]);
      assert.ok(r.ranking.every((e) => e.champion));
      assert.deepEqual(r.ranking.map((e) => e.score), [500, 500]);
    } else {
      place(m, 0, 0, 0, { r: 1.0, score: 500 });
      place(m, 1, 30, 0, { r: 1.0, score: 500 });
      place(m, 2, 60, 0, { r: 1.0, score: 200 });
      stepTo(m, 2399);
      const r = m.result!;
      assert.deepEqual([...r.winners].sort(), ['A', 'B']);
      const byId = Object.fromEntries(r.ranking.map((e) => [e.playerId, e]));
      assert.equal(byId.A.rank, 1);
      assert.equal(byId.B.rank, 1);
      assert.equal(byId.C.rank, 3);
      assert.equal(byId.A.champion, true);
      assert.equal(byId.B.champion, true);
      assert.equal(byId.C.champion, false);
    }
  }
});

// ---------------------------------------------------------------------------
// 输入保持 T+5 归零 / 共享移动模型 / 道具时序 / 磁力边界
// ---------------------------------------------------------------------------

test('输入保持：帧 T 采用的输入覆盖 T..T+4，无更新时 T+5 移动前方向归零', () => {
  const layout = testLayout({ bounds: { minX: -1000, maxX: 1000, minZ: -1000, maxZ: 1000 } });
  const m = testMatch({ ids: ['A', 'B'], layout });
  place(m, 0, 0, 0, { r: 1.0 });
  place(m, 1, 500, 0, { r: 1.0 });
  // 帧 0 采用向右输入
  m.stepFrame(0, { A: { moveX: 1, moveZ: 0 } });
  const a = m.seats[0];
  assert.equal(a.lastInputFrame, 0);
  const vx0 = a.vx;
  assert.ok(vx0 > 0);
  let xPrev = a.x;
  for (let f = 1; f <= 4; f++) {
    m.stepFrame(f, {});
    assert.ok(a.vx > 0, `帧 ${f} 仍应使用上次方向`);
    assert.ok(a.x > xPrev);
    xPrev = a.x;
  }
  const vx4 = a.vx;
  // 帧 5：方向归零，开始减速（减速度 50*0.05=2.5）
  m.stepFrame(5, {});
  approx(a.vx, Math.max(0, vx4 - 50 * 0.05), 1e-9);
  assert.ok(a.vx < vx4);
  // 松手立即发送零向量（新序号）在帧 6 立即减速
  m.stepFrame(6, { A: { moveX: 0, moveZ: 0 } });
  assert.equal(a.lastInputFrame, 6);
  const vxAfterZero = a.vx;
  m.stepFrame(7, {});
  assert.ok(a.vx < vxAfterZero, '零向量输入立即生效并持续保持');
});

test('共享移动模型与服务端无碰撞移动一致（客户端预测可复用）', () => {
  const layout = testLayout({ bounds: { minX: -1000, maxX: 1000, minZ: -1000, maxZ: 1000 } });
  const m = testMatch({ ids: ['A', 'B'], layout });
  place(m, 0, 0, 0, { r: 1.5, boostUntil: 10 });
  place(m, 1, 800, 0, { r: 1.0 });
  let pred = { x: 0, z: 0, vx: 0, vz: 0, r: 1.5, alive: true, boostUntil: 10 };
  const dirs = [
    { x: 1, z: 0 },
    { x: 0.7, z: 0.7 },
    { x: 0, z: 0 },
    { x: -1, z: 0.2 },
  ];
  for (let f = 0; f < 12; f++) {
    const input = dirs[Math.floor(f / 3) % dirs.length];
    const out = m.stepFrame(f, { A: { moveX: input.x, moveZ: input.z } });
    pred = { ...stepMovement(pred, input, f, layout.bounds, TICK_MS / 1000), r: pred.r, alive: true, boostUntil: 10 };
    const a = m.seats[0];
    approx(a.x, pred.x, 1e-9);
    approx(a.z, pred.z, 1e-9);
    approx(a.vx, pred.vx, 1e-9);
    approx(a.vz, pred.vz, 1e-9);
    void out;
  }
});

test('道具时序：T 帧拾取，T+1..T+N 有效，T+N+1 帧开始到期并发出 powerupEnd；同类刷新、异类并存', () => {
  const layout = testLayout({
    pickups: [
      makePickup({ id: 'pickup_double', type: 'double', x: 0, z: 0 }),
      makePickup({ id: 'pickup_boost', type: 'boost', x: 0, z: 0 }),
    ],
  });
  const m = testMatch({ ids: ['A', 'B'], layout });
  place(m, 0, 0, 0, { r: 2.5 });
  place(m, 1, 50, -40, { r: 1.0 });
  const out0 = m.stepFrame(0);
  const picks = eventsOfType(out0.events, 'pickup');
  assert.equal(picks.length, 2);
  const doublePick = picks.find((p) => p.pickupType === 'double')!;
  assert.equal(doublePick.until, 1 + PICKUP_DURATION_FRAMES.double);
  const boostPick = picks.find((p) => p.pickupType === 'boost')!;
  assert.equal(boostPick.until, 1 + PICKUP_DURATION_FRAMES.boost);
  assert.equal(m.seats[0].doubleUntil, 1 + PICKUP_DURATION_FRAMES.double);
  assert.equal(m.seats[0].boostUntil, 1 + PICKUP_DURATION_FRAMES.boost);
  place(m, 0, 20, 0, { r: 2.5 }); // 离开道具点，避免 11 秒后道具再生被再次拾取
  // 推进到 double 最后有效帧 T+N（220）：仍有效
  const last = PICKUP_DURATION_FRAMES.double;
  let endedDouble: number[] = [];
  for (let f = 1; f <= last + 2 && m.phase === 'playing'; f++) {
    const out = m.stepFrame(f);
    for (const e of eventsOfType(out.events, 'powerupEnd')) {
      if (e.holeId === 'A' && e.pickupType === 'double') endedDouble.push(f);
    }
    if (f === last) {
      assert.ok(m.seats[0].doubleUntil > f, 'T+N 帧仍有效');
      assert.equal(m.seats[0].boostUntil, 0, 'boost 更早到期');
    }
  }
  assert.deepEqual(endedDouble, [last + 1], 'T+N+1 帧开始时到期');
});

test('磁力只扩大普通小件收集范围，不影响建筑、玩家、道具与金箱', () => {
  const layout = testLayout({
    entities: [
      makeEntity({ id: 'ped_near', kind: 'ped', x: 6, z: 0, size: 0.3, score: 10, solidR: 0 }),
      makeEntity({ id: 'house_far', kind: 'house', x: 6, z: 0, size: 0.5, score: 100, solidR: 0 }),
      makeEntity({ id: 'gold_far', kind: 'gold', x: 6, z: 0, size: 1.75, score: 520, solidR: 0 }),
    ],
    pickups: [makePickup({ id: 'pickup_double', type: 'double', x: 6, z: 0 })],
    goldSpawns: [{ id: 'gold_far', x: 6, z: 0, rotY: 0 }],
  });
  const m = testMatch({ ids: ['A', 'B'], layout });
  place(m, 0, 0, 0, { r: 2.0, magnetUntil: 100 });
  place(m, 1, 50, -40, { r: 2.0 });
  // 磁力范围 = 8.4 + 2*2.2 = 12.8；普通小件在 6 处被吸到，建筑/道具/金箱（未激活）不受影响
  const out = m.stepFrame(0);
  const eats = eventsOfType(out.events, 'eat');
  assert.deepEqual(eats.map((e) => e.entityId), ['ped_near']);
  assert.equal(eventsOfType(out.events, 'pickup').length, 0);
  assert.equal(m.entities.house_far.active, true);
  // 玩家在磁力范围内不会被吸/吞（距离 6，A 半径 2 不含 B）
  place(m, 1, 6, 0, { r: 1.0 });
  const out2 = m.stepFrame(1);
  assert.equal(eventsOfType(out2.events, 'holeEat').length, 0);
});

test('行人/车辆再生后同一 ID 可重新争抢；静态建筑被吃后永久消失', () => {
  const layout = testLayout({
    entities: [
      makeEntity({ id: 'ped_x', kind: 'ped', x: 0, z: 0, size: 0.3, score: 10, routeId: 'route_loop', startDist: 0, speed: 1 }),
      makeEntity({ id: 'bld_x', kind: 'house', x: 0.3, z: 0, size: 0.5, score: 100, solidR: 0 }),
    ],
    routes: [{ id: 'route_loop', points: [[0, 0], [0, 0.0001]], closed: false, wrap: true }],
  });
  const m = testMatch({ ids: ['A', 'B'], layout });
  place(m, 0, 0, 0, { r: 1.0 });
  place(m, 1, 50, -40, { r: 1.0 });
  const o0 = m.stepFrame(0);
  assert.deepEqual(eventsOfType(o0.events, 'eat').map((e) => e.entityId).sort(), ['bld_x', 'ped_x']);
  assert.equal(m.entities.ped_x.active, false);
  const respawnAt = m.entities.ped_x.respawnAt;
  assert.ok(respawnAt >= 80 && respawnAt <= 140, `ped respawnAt ${respawnAt}`);
  assert.equal(m.entities.bld_x.respawnAt, 0);
  place(m, 0, 20, 0, { r: 1.0 }); // 离开再生点
  stepTo(m, respawnAt - 1);
  assert.equal(m.entities.ped_x.active, false);
  const [ore] = stepTo(m, respawnAt);
  assert.equal(m.entities.ped_x.active, true);
  assert.equal(eventsOfType(ore.events, 'eat').length, 0, '再生帧若不在洞内不被吃');
  // 同一 ID 再生后再次进入洞口可重新争抢
  place(m, 0, m.entities.ped_x.x, m.entities.ped_x.z, { r: 1.0 });
  const out2 = stepTo(m, respawnAt + 1)[0];
  const eats2 = eventsOfType(out2.events, 'eat');
  assert.equal(eats2.length, 1);
  assert.equal(eats2[0].entityId, 'ped_x');
  assert.equal(m.entities.bld_x.active, false);
});

test('快照还原辅助：applyDelta 基准不符返回 BASE_MISMATCH，重复/旧局差量与重复事件被丢弃', () => {
  const layout = testLayout({
    entities: [makeEntity({ id: 'e1', kind: 'house', x: 0, z: 0, size: 0.4, score: 100 })],
  });
  const m = testMatch({ ids: ['A', 'B'], layout });
  place(m, 0, 0, 0, { r: 1.5 });
  place(m, 1, 50, -40, { r: 1.5 });
  const full = m.buildFull(
    { playerId: 'A', reconnectToken: 'tok', hostId: 'A', spectator: false, lastProcessedSeq: 0 },
    { A: 0, B: 0 },
  );
  let view = createViewFromFull(full);
  assert.equal(view.tick, -1);
  assert.equal(view.you.playerId, 'A');
  const grants = m.seats.map(() => 0);
  const acks = { A: 0, B: 0 };
  const s1 = m.stepFrame(0);
  const d1 = m.buildDelta(s1, m.tick - 1, acks);
  const r1 = applyDelta(view, d1);
  assert.ok(r1.ok);
  if (!r1.ok) return;
  view = r1.view;
  assert.equal(view.tick, 0);
  assert.equal(view.entities.e1.active, false);
  assert.equal(r1.events.length, d1.events.length);
  // 重复差量丢弃
  const again = applyDelta(view, d1);
  assert.equal(again.ok, false);
  if (!again.ok) assert.equal(again.reason, 'STALE_DELTA');
  // 旧局差量丢弃
  const s2 = m.stepFrame(1);
  const d2 = m.buildDelta(s2, 0, acks);
  const wrongMatch = applyDelta(view, { ...d2, matchId: 'm_OTHER_1' });
  assert.equal(wrongMatch.ok, false);
  if (!wrongMatch.ok) assert.equal(wrongMatch.reason, 'MATCH_MISMATCH');
  // 跳过一帧后的差量：基准不符需请求全量
  applyDelta(view, d2);
  const s3 = m.stepFrame(2);
  void grants;
  const d3 = m.buildDelta(s3, 1, acks);
  const mismatch = applyDelta(view, d3);
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) assert.equal(mismatch.reason, 'BASE_MISMATCH');
  void TICK_MS;
});


test('快照 JSON 安全：全量/差量中所有数值有限且无 Infinity/NaN', () => {
  const m = testMatch({ ids: ['A', 'B'], layout: testLayout({ entities: [makeEntity({ id: 'house_json', kind: 'house', x: 0, z: 0, size: 0.5, score: 100 })] }) });
  place(m, 0, 0, 0, { r: 1.5, score: 123 });
  const full = m.buildFull(
    { playerId: 'A', reconnectToken: 't', hostId: 'A', spectator: false, lastProcessedSeq: 0 },
    { A: 0, B: 0 },
  );
  const step = m.stepFrame(0);
  const delta = m.buildDelta(step, -1, { A: 0, B: 0 }, true);
  for (const [label, payload] of [
    ['full', JSON.stringify(full)],
    ['delta', JSON.stringify(delta)],
  ] as Array<[string, string]>) {
    assert.equal(/Infinity|NaN/.test(payload), false, `${label} 不应含 Infinity/NaN`);
  }
  const scan = (v: unknown): void => {
    if (typeof v === 'number') assert.ok(Number.isFinite(v), '有限数值');
    else if (Array.isArray(v)) v.forEach(scan);
    else if (v && typeof v === 'object') {
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        if (['result', 'goldPreview', 'label', 'color', 'color2', 'name', 'routeId', 'variant', 'accent'].includes(k)) continue;
        scan(val);
      }
    }
  };
  scan(full);
  scan(delta);
  for (const e of full.entities) assert.ok(Number.isFinite(e.respawnAt) && e.respawnAt >= 0);
  for (const h of full.holes) {
    for (const k of ['respawnAt', 'shieldUntil', 'comboUntil', 'magnetUntil', 'boostUntil', 'doubleUntil'] as const) {
      assert.ok(Number.isFinite(h[k]) && h[k] >= 0, `${k} 有限非负`);
    }
  }
});


// ---------------------------------------------------------------------------
// B4 共同目标（验收文档新增）与互吞竞争：先半径大、再中心近、最后席位
// ---------------------------------------------------------------------------

test('B4 共同目标：较大者稍远仍胜；同半径更近者胜；完全等距按席位；均只记一次互吞奖励', () => {
  // 席位顺序 B 在 A 前；C 半径 1 在原点；A 在 -x 侧、B 在 +x 侧
  const runRound = (aR: number, aDist: number, bR: number, bDist: number) => {
    const m = testMatch({ ids: ['B', 'A', 'C'] });
    place(m, 0, bDist, 0, { r: bR, score: 0 }); // B seat 0
    place(m, 1, -aDist, 0, { r: aR, score: 0 }); // A seat 1
    place(m, 2, 0, 0, { r: 1.0, score: 0 }); // C seat 2
    const out = m.stepFrame(0);
    return { m, eats: eventsOfType(out.events, 'holeEat') };
  };
  // 第一轮：A 半径 3、距离 2.8；B 半径 2.5、距离 2.0 → 较大者 A 吞 C（即使 B 更近）
  {
    const { m, eats } = runRound(3.0, 2.8, 2.5, 2.0);
    assert.equal(eats.length, 1);
    assert.equal(eats[0].eaterId, 'A');
    assert.equal(eats[0].victimId, 'C');
    assert.equal(eats[0].points, OPPONENT_EAT_SCORE);
    assert.equal(eats[0].multiplier, 1);
    assert.equal(m.seats[1].opponentsEaten, 1);
    assert.equal(m.seats[0].opponentsEaten, 0);
    assert.equal(m.seats[1].score, OPPONENT_EAT_SCORE);
    assert.equal(m.seats[0].score, 0);
    assert.equal(m.seats[2].alive, false);
    assert.equal(m.seats[2].respawnAt, 60);
    assert.equal(m.seats[2].score, 0);
  }
  // 第二轮：B 半径提高到 3（与 A 同半径），B 距离 2.0 更近 → B 吞 C
  {
    const { m, eats } = runRound(3.0, 2.8, 3.0, 2.0);
    assert.equal(eats.length, 1);
    assert.equal(eats[0].eaterId, 'B');
    assert.equal(eats[0].victimId, 'C');
    assert.equal(m.seats[0].score, OPPONENT_EAT_SCORE);
    assert.equal(m.seats[1].score, 0);
    assert.equal(m.seats[0].opponentsEaten, 1);
  }
  // 第三轮：B 距离改为 2.8（与 A 完全等距、同半径）→ 席位靠前的 B 胜出
  {
    const { m, eats } = runRound(3.0, 2.8, 3.0, 2.8);
    assert.equal(eats.length, 1);
    assert.equal(eats[0].eaterId, 'B');
    assert.equal(eats[0].victimId, 'C');
    assert.equal(m.seats[0].score, OPPONENT_EAT_SCORE);
    assert.equal(m.seats[1].score, 0);
  }
  // 普通物品：保持第一轮位置（A 半径 3 距离 2.8，B 半径 2.5 距离 2.0），双方都能吃
  // → 城市物品仍只按距离与席位，B 凭更近取得
  {
    const layout = testLayout({
      entities: [makeEntity({ id: 'shared_item', kind: 'prop', x: 0, z: 0, size: 0.4, score: 50 })],
    });
    const m = testMatch({ ids: ['B', 'A', 'C'], layout });
    place(m, 0, 2.0, 0, { r: 2.5 });
    place(m, 1, -2.8, 0, { r: 3.0 });
    place(m, 2, 40, -40, { r: 1.0, alive: false }); // C 不干扰
    const out = m.stepFrame(0);
    const eats = eventsOfType(out.events, 'eat');
    assert.equal(eats.length, 1);
    assert.equal(eats[0].entityId, 'shared_item');
    assert.equal(eats[0].holeId, 'B', '普通物品按较近距离归 B，而非较大半径的 A');
    assert.equal(m.entities.shared_item.active, false);
  }
});

test('互吞竞争交叉回归：较大者稍远仍胜、同半径更近者胜、完全等距按席位、较小竞争者同帧被吞不得争抢', () => {
  // 1) 较大者稍远：A(r=2.9) 距 V=2.8；B(r=2.4) 距 V=1.2；A、B 互不在对方洞内
  {
    const m = testMatch({ ids: ['A', 'B', 'V'] });
    place(m, 0, 0, 0, { r: 2.9 });
    place(m, 1, 4.0, 0, { r: 2.4 });
    place(m, 2, 2.8, 0, { r: 1.0 });
    const out = m.stepFrame(0);
    const eats = eventsOfType(out.events, 'holeEat');
    assert.equal(eats.length, 1);
    assert.equal(eats[0].eaterId, 'A', '半径大者优先于更近的较小吞者');
    assert.equal(eats[0].victimId, 'V');
  }
  // 2) 同半径更近：A seat0 r=2 距 V=1.9；B seat1 r=2 距 V=0.8 → B 胜
  {
    const m = testMatch({ ids: ['A', 'B', 'V'] });
    place(m, 0, 0, 0, { r: 2.0 });
    place(m, 1, 2.7, 0, { r: 2.0 });
    place(m, 2, 1.9, 0, { r: 1.0 });
    const out = m.stepFrame(0);
    const eats = eventsOfType(out.events, 'holeEat');
    assert.equal(eats.length, 1);
    assert.equal(eats[0].eaterId, 'B');
    assert.equal(eats[0].victimId, 'V');
  }
  // 3) 完全等距（同半径）：A/B 对称距 V 1.0；席位靠前者胜（两种席位顺序都验证）
  for (const ids of [
    ['A', 'B', 'V'],
    ['B', 'A', 'V'],
  ]) {
    const m = testMatch({ ids });
    place(m, 0, -1.0, 0, { r: 2.0 });
    place(m, 1, 1.0, 0, { r: 2.0 });
    place(m, 2, 0, 0, { r: 1.0 });
    const out = m.stepFrame(0);
    const eats = eventsOfType(out.events, 'holeEat');
    assert.equal(eats.length, 1);
    assert.equal(eats[0].eaterId, ids[0], '完全等距按固定席位号');
    assert.equal(eats[0].victimId, 'V');
  }
  // 4) 较小竞争者同帧被吞：A(r=3.0) 吞 B(r=1.5)；B 原本是 V(r=0.5) 的合格吞者（半径大于 D），
  //    但 B 已被 A 吞掉，不得再吃 V → 同帧 V 归 D(r=1.2, 距离 1.1)；B 不得分
  {
    const m = testMatch({ ids: ['A', 'B', 'D', 'V'] });
    place(m, 0, 0, 0, { r: 3.0 });
    place(m, 1, 2.5, 0, { r: 1.5 });
    place(m, 2, 3.6, 1.1, { r: 1.2 });
    place(m, 3, 3.6, 0, { r: 0.5 });
    const out = m.stepFrame(0);
    const eats = eventsOfType(out.events, 'holeEat');
    assert.deepEqual(
      eats.map((e) => [e.eaterId, e.victimId]),
      [
        ['A', 'B'],
        ['D', 'V'],
      ],
    );
    assert.equal(m.seats[1].score, 0, '被吞的较小竞争者不得争抢/得分');
    assert.equal(m.seats[1].opponentsEaten, 0);
    assert.equal(m.seats[0].opponentsEaten, 1);
    assert.equal(m.seats[2].opponentsEaten, 1);
    assert.equal(m.seats[3].alive, false);
  }
  // 5) 较小竞争者同帧被吞且无其他合格者：V 存活（B 不能出手）
  {
    const m = testMatch({ ids: ['A', 'B', 'V'] });
    place(m, 0, 0, 0, { r: 3.0 });
    place(m, 1, 2.5, 0, { r: 1.5 });
    place(m, 2, 3.6, 0, { r: 0.5 });
    const out = m.stepFrame(0);
    const eats = eventsOfType(out.events, 'holeEat');
    assert.equal(eats.length, 1);
    assert.equal(eats[0].eaterId, 'A');
    assert.equal(eats[0].victimId, 'B');
    assert.equal(m.seats[0].opponentsEaten, 1, 'A 吞 B 只得一次奖励');
    assert.equal(m.seats[1].opponentsEaten, 0);
    assert.equal(m.seats[2].alive, true, 'C/V 在 A 洞外存活');
    assert.equal(m.seats[2].score, 0);
  }
});

test('联机城市倍率使用单机 scoreMultiplier(combo, double, false) 并封顶 4 倍', async () => {
  const { scoreMultiplier, comboMultiplier, MAX_MULTIPLIER } = await import('../../src/game/sim/constants');
  assert.equal(MAX_MULTIPLIER, 4);
  assert.equal(comboMultiplier(6), 3);
  assert.equal(scoreMultiplier(6, true, false), 4, '连击 3 档 × 双倍 2 被 MAX_MULTIPLIER=4 封顶');
  assert.equal(scoreMultiplier(6, false, false), 3);
  assert.equal(scoreMultiplier(0, true, true), 4, '即使叠加金潮也不会超过 4');
  const layout = testLayout({
    entities: Array.from({ length: 6 }, (_, i) =>
      makeEntity({ id: `snack_${i + 1}`, kind: 'prop', x: 0, z: 0, size: 0.3, score: 100 }),
    ),
  });
  const m = testMatch({ ids: ['A', 'B'], layout });
  place(m, 0, 0, 0, { r: 2.0, doubleUntil: 100 });
  place(m, 1, 50, -40, { r: 1.0 });
  const out = m.stepFrame(0);
  const eats = eventsOfType(out.events, 'eat');
  assert.equal(eats.length, 6);
  // 同一帧连续 6 次：连击 1..6，对应组合档 1,2,2,3,3,3；双倍下封顶 4
  assert.deepEqual(eats.map((e) => e.combo), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(eats.map((e) => e.multiplier), [2, 4, 4, 4, 4, 4]);
  assert.deepEqual(eats.map((e) => e.points), [200, 400, 400, 400, 400, 400]);
  assert.equal(m.seats[0].score, 2200);
});


// ---------------------------------------------------------------------------
// 联机平衡成长曲线（server/src/balance.ts）：小件低半径加成/上限、吃楼抑制、席位一致、半径封顶
// ---------------------------------------------------------------------------

test('成长曲线：小件低半径加成（峰值/线性回落/结束后 1x）与高半径平滑衰减、普通建筑高半径衰减、真正高塔不衰减、加成有上限', async () => {
  const { balancedGrowthArea, MP_BALANCE } = await import('../src/balance');
  const { growthArea, MAX_RADIUS } = await import('../../src/game/sim/constants');
  const { NET_START_RADIUS } = await import('../../shared/protocol');
  // 独立计算高半径衰减（不复用被测 highRadiusGrowthScale）：
  // r<=4.35 为 1；4.35..5.45 smoothstep 平滑降到 minFactor；超出区间按端点 clamp。
  const decayStart = MP_BALANCE.highRadiusDecayStart;
  const decayEnd = MP_BALANCE.highRadiusDecayEnd;
  const decayMin = MP_BALANCE.ordinaryHighRadiusMinFactor;
  const independentDecay = (r: number): number => {
    if (r <= decayStart) return 1;
    const clamped = Math.min(1, Math.max(0, (r - decayStart) / (decayEnd - decayStart)));
    const step = clamped * clamped * (3 - 2 * clamped);
    return 1 - (1 - decayMin) * step;
  };
  // 参数约束（板块上限）：加成峰值有限且 >1，回落终点高于初始半径，吃楼系数在 (0,1)，高半径衰减参数合法。
  assert.ok(MP_BALANCE.smallGrowthBoostMax > 1 && MP_BALANCE.smallGrowthBoostMax <= 2.5);
  assert.ok(MP_BALANCE.smallGrowthBoostEndRadius > NET_START_RADIUS);
  assert.ok(MP_BALANCE.buildingGrowthFactor > 0 && MP_BALANCE.buildingGrowthFactor < 1);
  assert.equal(decayEnd, MAX_RADIUS, '高半径衰减终点为半径上限');
  assert.ok(decayStart > 0 && decayStart < decayEnd, '高半径衰减区间有效');
  assert.ok(decayMin > 0 && decayMin < 1, '普通目标高半径保留系数在 (0,1)');
  assert.ok(MP_BALANCE.towerGrowthMinSize > 0 && MP_BALANCE.towerGrowthMinSize < MAX_RADIUS, '真正高塔尺寸下限合法');
  assert.ok(MP_BALANCE.aiSpeedBonus >= 0 && MP_BALANCE.aiChaseWeight > 0 && MP_BALANCE.aiChaseWeight <= 1);
  assert.equal(MP_BALANCE.aiThinkBase + MP_BALANCE.aiThinkSpan <= 10, true);
  // 小件（ped/prop/tree/car）：初始半径处恰好为峰值倍率；到结束半径恢复 1x；中间线性回落；
  // r>4.35 叠加高半径平滑衰减，超过上限后保持 decayMin。
  for (const kind of ['ped', 'prop', 'tree', 'car'] as const) {
    for (const size of [0.3, 0.8, 1.2]) {
      const base = growthArea(size);
      assert.ok(Math.abs(balancedGrowthArea(size, kind, NET_START_RADIUS) - base * MP_BALANCE.smallGrowthBoostMax) < 1e-9, `${kind} 初始峰值`);
      assert.ok(Math.abs(balancedGrowthArea(size, kind, MP_BALANCE.smallGrowthBoostEndRadius) - base) < 1e-9, `${kind} 结束半径恢复 1x`);
      assert.ok(Math.abs(balancedGrowthArea(size, kind, MP_BALANCE.smallGrowthBoostEndRadius + 3) - base * decayMin) < 1e-9, `${kind} 超过衰减上限后保持下限倍率`);
      let prev = Infinity;
      for (let r = NET_START_RADIUS; r <= MP_BALANCE.smallGrowthBoostEndRadius + 0.5; r += 0.1) {
        const cur = balancedGrowthArea(size, kind, r);
        assert.ok(cur <= prev + 1e-9, `${kind} 加成随半径单调不增`);
        assert.ok(cur <= base * MP_BALANCE.smallGrowthBoostMax + 1e-9, '小件成长不超过峰值上限');
        assert.ok(cur >= base - 1e-9, '小件成长不低于单机基础');
        prev = cur;
      }
      for (let r = decayStart; r <= MAX_RADIUS + 0.5; r += 0.1) {
        const cur = balancedGrowthArea(size, kind, r);
        assert.ok(Math.abs(cur - base * independentDecay(r)) < 1e-9, `${kind} 小件高半径衰减与独立计算一致`);
        assert.ok(cur <= prev + 1e-9, `${kind} 高半径段随半径单调不增`);
        assert.ok(cur >= base * decayMin - 1e-9, '小件高半径衰减不低于下限');
        prev = cur;
      }
      for (const r of [4.6, 5.0, 5.1, MAX_RADIUS]) {
        const cur = balancedGrowthArea(size, kind, r);
        assert.ok(Math.abs(cur - base * independentDecay(r)) < 1e-9, `${kind} r=${r} 高半径衰减独立计算`);
        assert.ok(cur < base, `${kind} r=${r} 高半径成长低于单机基础`);
      }
      const mid = (NET_START_RADIUS + MP_BALANCE.smallGrowthBoostEndRadius) / 2;
      const tMid = (MP_BALANCE.smallGrowthBoostEndRadius - mid) / (MP_BALANCE.smallGrowthBoostEndRadius - NET_START_RADIUS);
      assert.ok(Math.abs(balancedGrowthArea(size, kind, mid) - base * (1 + (MP_BALANCE.smallGrowthBoostMax - 1) * tMid)) < 1e-9, '线性回落');
    }
  }
  // 普通建筑（house/building/landmark 全部尺寸，以及 size<4.35 的普通 tall 楼）：
  // 任意半径均为单机成长 × buildingGrowthFactor × 高半径衰减；r<=4.35 衰减为 1，超过后平滑减弱。
  const ordinaryBuildings: Array<{ kind: 'house' | 'building' | 'tall' | 'landmark'; size: number }> = [];
  for (const kind of ['house', 'building', 'landmark'] as const) {
    for (const size of [2.35, 2.88, 3.3, 3.75, 4.1]) ordinaryBuildings.push({ kind, size });
  }
  for (const size of [2.35, 2.88, 3.3, 3.75, 4.1]) ordinaryBuildings.push({ kind: 'tall', size });
  for (const { kind, size } of ordinaryBuildings) {
    for (const r of [NET_START_RADIUS, 2.35, 3.3, decayStart, 5.0, MAX_RADIUS]) {
      const got = balancedGrowthArea(size, kind, r);
      const expected = growthArea(size) * MP_BALANCE.buildingGrowthFactor * independentDecay(r);
      assert.ok(Math.abs(got - expected) < 1e-9, `${kind} size=${size} r=${r} 普通吃楼抑制与高半径衰减一致`);
      assert.ok(got < growthArea(size), '吃楼成长低于单机基础（抑制滚大）');
    }
  }
  // 真正高塔（kind='tall' 且 size>=4.35）：保持单机成长 × buildingGrowthFactor，不乘高半径衰减。
  for (const size of [MP_BALANCE.towerGrowthMinSize, 4.7, 5.1]) {
    const expected = growthArea(size) * MP_BALANCE.buildingGrowthFactor;
    for (const r of [NET_START_RADIUS, 2.35, 3.3, decayStart, 5.0, MAX_RADIUS]) {
      const got = balancedGrowthArea(size, 'tall', r);
      assert.ok(Math.abs(got - expected) < 1e-9, `真正高塔 size=${size} r=${r} 不受高半径衰减`);
      assert.ok(got < growthArea(size), '高塔成长低于单机基础（抑制滚大）');
    }
    assert.ok(
      balancedGrowthArea(size, 'tall', MAX_RADIUS) > growthArea(size) * MP_BALANCE.buildingGrowthFactor * independentDecay(MAX_RADIUS) + 1e-9,
      '真正高塔在高半径处明显高于普通衰减目标',
    );
  }
  // 小件与建筑使用同一纯函数，无席位/角色分支：任意席位同半径吃同类目标成长完全相同。
  assert.equal(balancedGrowthArea(0.8, 'prop', 1.4), balancedGrowthArea(0.8, 'prop', 1.4));
  assert.equal(balancedGrowthArea(2.88, 'building', 2.5), balancedGrowthArea(2.88, 'building', 2.5));
});

test('成长曲线引擎回归：小件低半径成长更快、吃楼成长被抑制、同类目标对各席位一致、半径不超过 MAX_RADIUS', async () => {
  const { MP_BALANCE } = await import('../src/balance');
  const { growthArea, MAX_RADIUS } = await import('../../src/game/sim/constants');
  // 1) 小件：同样 r=1.2 吃 size=0.8 小件，成长后半径平方增量 = growthArea(0.8) × 低半径加成。
  {
    const layout = testLayout({
      entities: [makeEntity({ id: 'prop_a', kind: 'prop', x: 0, z: 0, size: 0.8, score: 20, solidR: 0 })],
    });
    const m = testMatch({ ids: ['A', 'B'], layout });
    place(m, 0, 0, 0, { r: 1.2 });
    place(m, 1, 50, -40, { r: 0.92 });
    m.stepFrame(0);
    const r = m.seats[0].r;
    const t = Math.min(1, (MP_BALANCE.smallGrowthBoostEndRadius - 1.2) / (MP_BALANCE.smallGrowthBoostEndRadius - 0.92));
    const expected = Math.sqrt(1.2 * 1.2 + growthArea(0.8) * (1 + (MP_BALANCE.smallGrowthBoostMax - 1) * t));
    assert.ok(Math.abs(r - expected) < 1e-9, `小件成长 ${r} 应≈${expected}`);
    assert.ok(r > Math.sqrt(1.2 * 1.2 + growthArea(0.8)), '低半径小件成长高于单机');
  }
  // 2) 建筑：r=2.5 吃 size=2.35 住宅，增量 = growthArea(2.35) × buildingGrowthFactor（明显低于单机）。
  {
    const layout = testLayout({
      entities: [makeEntity({ id: 'house_a', kind: 'house', x: 0, z: 0, size: 2.35, score: 260, solidR: 0 })],
    });
    const m = testMatch({ ids: ['A', 'B'], layout });
    place(m, 0, 0, 0, { r: 2.5 });
    place(m, 1, 50, -40, { r: 0.92 });
    m.stepFrame(0);
    const r = m.seats[0].r;
    const expected = Math.sqrt(2.5 * 2.5 + growthArea(2.35) * MP_BALANCE.buildingGrowthFactor);
    assert.ok(Math.abs(r - expected) < 1e-9, `吃楼成长 ${r} 应≈${expected}`);
    assert.ok(r < Math.sqrt(2.5 * 2.5 + growthArea(2.35)), '吃楼成长低于单机');
  }
  // 3) 对所有席位规则一致：A/B 同为真人，同 r 同帧各吃一个同 size 小件，成长后半径相同；同帧各吃一个同 size 住宅也相同。
  {
    const layout = testLayout({
      entities: [
        makeEntity({ id: 'prop_a', kind: 'prop', x: 0, z: 0, size: 0.8, score: 20, solidR: 0 }),
        makeEntity({ id: 'prop_b', kind: 'prop', x: 40, z: 0, size: 0.8, score: 20, solidR: 0 }),
      ],
    });
    const m = testMatch({ ids: ['A', 'B'], layout });
    place(m, 0, 0, 0, { r: 1.2 });
    place(m, 1, 40, 0, { r: 1.2 });
    m.stepFrame(0);
    assert.equal(m.seats[0].r, m.seats[1].r, '小件成长对所有席位一致');
    const layoutB = testLayout({
      entities: [
        makeEntity({ id: 'house_a', kind: 'house', x: 0, z: 0, size: 2.35, score: 260, solidR: 0 }),
        makeEntity({ id: 'house_b', kind: 'house', x: 40, z: 0, size: 2.35, score: 260, solidR: 0 }),
      ],
    });
    const mb = testMatch({ ids: ['A', 'B'], layout: layoutB });
    place(mb, 0, 0, 0, { r: 2.5 });
    place(mb, 1, 40, 0, { r: 2.5 });
    mb.stepFrame(0);
    assert.equal(mb.seats[0].r, mb.seats[1].r, '吃楼成长对所有席位一致');
  }
  // 4) 半径上限：r 接近上限时连续吃多个目标仍不超过 MAX_RADIUS。
  {
    const entities = Array.from({ length: 10 }, (_, i) =>
      makeEntity({ id: `tall_cap_${i + 1}`, kind: 'tall', x: 0, z: 0, size: 3.0, score: 700, solidR: 0 }),
    );
    const m = testMatch({ ids: ['A', 'B'], layout: testLayout({ entities }) });
    place(m, 0, 0, 0, { r: 5.4 });
    place(m, 1, 50, -40, { r: 0.92 });
    const out = m.stepFrame(0);
    assert.equal(eventsOfType(out.events, 'eat').length, 10);
    assert.ok(m.seats[0].r <= MAX_RADIUS + 1e-12, `半径不得超过上限，实际 ${m.seats[0].r}`);
    assert.ok(Math.abs(m.seats[0].r - MAX_RADIUS) < 1e-9, '吃满后封顶 MAX_RADIUS');
  }
});
