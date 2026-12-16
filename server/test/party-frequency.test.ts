// 彩骰分时段刷新/触发频率与安全选点回归：真实 Match + PartyDirector 跨 2/4/8 人与多种子对比，
// 覆盖到期/选点失败再投放、重建楼地块避让、礼盒概率、两轮状态重置与迟到提交隔离。
import test from 'node:test';
import assert from 'node:assert/strict';
import { COUNTDOWN_MS, FRAME_COUNT, PROTOCOL_VERSION, type PartyMessage } from '../../shared/protocol';
import { isRebuildDef } from '../../src/game/sim/rebuilding';
import { buildRoundLayout, mulberry32 } from '../src/layout';
import { Match } from '../src/match';
import {
  GAME_MARKER_TTL_TICKS,
  GAME_SLOTS,
  GAME_TRIGGER_CUTOFF_TICK,
  MAX_GAME_ROUNDS,
  MIN_GAME_TRIGGER_GAP_TICKS,
  PartyDirector,
} from '../src/party';
import { minPlayers } from '../src/partyGames';
import { advanceDrained, createHarness, flush, makeEntity, place, testLayout, testMatch, testSeat, type Harness, type TestClient } from './helpers';

type Policy = 'always' | 'never' | 'missFirst';

interface SpawnRecord {
  id: string;
  tick: number;
  x: number;
  z: number;
  expiresTick: number;
}

interface RoundRecord {
  id: string;
  game: string;
  triggerTick: number;
  results: number;
}

interface RunStats {
  playerCount: number;
  layoutSeed: number;
  spawns: SpawnRecord[];
  rounds: RoundRecord[];
  minGameGap: number;
  badConditions: string[];
}

function makeHumanMatch(layoutSeed: number, playerCount: number, matchId: string): Match {
  const layout = buildRoundLayout(layoutSeed);
  const seats = Array.from({ length: playerCount }, (_, i) => testSeat(`p${i + 1}`, {
    name: `玩家${i + 1}`,
    colorId: `c${i}`,
  }));
  return new Match({
    roomId: 'FREQ',
    matchId,
    seed: layoutSeed,
    layout,
    seats,
    supplyEnabled: false,
  });
}

function simulate(layoutSeed: number, playerCount: number, directorSeed: number, policy: Policy): RunStats {
  const match = makeHumanMatch(layoutSeed, playerCount, `m_freq_${layoutSeed}_${playerCount}_${policy}`);
  const director = new PartyDirector(match, mulberry32(directorSeed));
  const rebuildDefs = match.layout.entities.filter(isRebuildDef);
  const spawns: SpawnRecord[] = [];
  const rounds: RoundRecord[] = [];
  const seenIds = new Set<string>();
  const badConditions: string[] = [];
  let pendingPick: { id: string; tick: number } | undefined;
  let gameSpawnCount = 0;
  let activeRoundId: string | undefined;
  let now = 1000;

  for (let tick = 0; tick < FRAME_COUNT; tick++) {
    match.tick = tick;
    now += 50;
    if (!director.paused && pendingPick && tick >= pendingPick.tick) {
      const marker = director.view('p1', now).markers.find(m => m.id === pendingPick!.id && m.kind === 'game');
      if (marker) {
        // 模拟本轮拾取者走到彩骰处；不同轮可换人。
        const seat = match.seats[(gameSpawnCount - 1) % playerCount];
        place(match, seat.index, marker.x, marker.z);
      }
      pendingPick = undefined;
    }
    director.afterStep(now);

    const state = director.view('p1', now);
    const gameMarkers = state.markers.filter(m => m.kind === 'game');
    if (gameMarkers.length > 1) badConditions.push(`stacked game markers at ${tick}`);
    for (let i = 0; i < state.markers.length; i++) {
      for (let j = i + 1; j < state.markers.length; j++) {
        const a = state.markers[i], b = state.markers[j];
        if (Math.hypot(a.x - b.x, a.z - b.z) < 5 - 1e-9) badConditions.push(`overlap markers ${a.id}/${b.id} at ${tick}`);
      }
    }
    for (const m of state.markers) {
      if (seenIds.has(m.id)) continue;
      seenIds.add(m.id);
      if (m.kind !== 'game') continue;
      gameSpawnCount += 1;
      spawns.push({ id: m.id, tick, x: m.x, z: m.z, expiresTick: m.expiresTick });
      if (tick >= GAME_TRIGGER_CUTOFF_TICK) badConditions.push(`game spawn after cutoff at ${tick}`);
      if (m.expiresTick > GAME_TRIGGER_CUTOFF_TICK) badConditions.push(`game marker lives past cutoff ${m.expiresTick}`);
      if (m.expiresTick > tick + GAME_MARKER_TTL_TICKS) badConditions.push(`game marker TTL too long ${m.expiresTick - tick}`);
      for (const s of match.seats) {
        if (!s.alive) continue;
        if (Math.hypot(s.x - m.x, s.z - m.z) < s.r + 3 - 1e-9) badConditions.push(`game marker under player ${s.playerId} at ${tick}`);
      }
      for (const p of match.layout.pickups) {
        if (Math.hypot(p.x - m.x, p.z - m.z) < 2 - 1e-9) badConditions.push(`game marker on pickup ${p.id} at ${tick}`);
      }
      for (const def of rebuildDefs) {
        const clearance = Math.max(def.solidR, Math.hypot(def.w ?? 0, def.d ?? 0) / 2) + 1.1;
        if (Math.hypot(def.x - m.x, def.z - m.z) < clearance - 1e-9) {
          badConditions.push(`game marker near rebuild lot ${def.id} at ${tick}`);
        }
        // 实际建筑占地（含旋转外接圆）也不得覆盖标记。
        const hx = (def.w ?? 4) / 2, hz = (def.d ?? 4) / 2;
        const dx = Math.max(Math.abs(m.x - def.x) - hx, 0);
        const dz = Math.max(Math.abs(m.z - def.z) - hz, 0);
        if (Math.hypot(dx, dz) < 1e-9) badConditions.push(`game marker inside rebuild footprint ${def.id} at ${tick}`);
      }
      if (policy !== 'never' && !(policy === 'missFirst' && gameSpawnCount === 1)) {
        pendingPick = { id: m.id, tick: tick + 1 };
      }
    }

    if (director.paused) {
      const game = state.game!;
      if (activeRoundId !== game.id) {
        activeRoundId = game.id;
        if (!spawns.some(s => s.id === game.id)) badConditions.push(`round ${game.id} lacks matching marker`);
        if (minPlayers(game.game) > playerCount) badConditions.push(`${game.game} requires more than ${playerCount} online humans`);
        if (tick >= GAME_TRIGGER_CUTOFF_TICK) badConditions.push(`round triggered after cutoff at ${tick}`);
        const openNow = Math.max(now, game.openMs + 1);
        director.advancePause(openNow);
        const open = director.view('p1', openNow).game!;
        if (open.game !== 'G01') {
          const choices = open.question.choices;
          if (choices.length === 0) badConditions.push(`${open.game} has no choices at open`);
          else {
            for (const s of match.seats) {
              const ok = director.act(s.playerId, { type: 'answer', id: open.id, choice: choices[s.index % choices.length].id }, openNow);
              if (!ok) badConditions.push(`answer rejected for ${s.playerId} in ${open.id}`);
            }
          }
        }
        director.advancePause(game.deadlineMs + 1);
        const settled = director.view('p1', game.deadlineMs + 1).game!;
        const results = settled.results ?? [];
        if (results.length !== playerCount) badConditions.push(`round ${game.id} settled ${results.length}/${playerCount}`);
        if (settled.cancelled) badConditions.push(`round ${game.id} unexpectedly cancelled`);
        rounds.push({ id: game.id, game: game.game, triggerTick: tick, results: results.length });
        director.advancePause(game.closeMs + 1);
        if (director.paused) badConditions.push(`round ${game.id} failed to resume`);
        now = Math.max(now, game.closeMs + 60);
        activeRoundId = undefined;
        pendingPick = undefined;
      }
    }
  }

  if (new Set(spawns.map(s => s.id)).size !== spawns.length) badConditions.push('duplicate marker ids');
  if (new Set(rounds.map(r => r.id)).size !== rounds.length) badConditions.push('duplicate round ids');
  if (rounds.length > MAX_GAME_ROUNDS) badConditions.push(`too many rounds ${rounds.length}`);
  let minGameGap = Number.POSITIVE_INFINITY;
  for (let i = 1; i < rounds.length; i++) {
    const gap = rounds[i].triggerTick - rounds[i - 1].triggerTick;
    minGameGap = Math.min(minGameGap, gap);
    if (gap < MIN_GAME_TRIGGER_GAP_TICKS) badConditions.push(`round gap ${gap} < ${MIN_GAME_TRIGGER_GAP_TICKS}`);
  }
  return { playerCount, layoutSeed, spawns, rounds, minGameGap, badConditions };
}

test('真实 Match 跨 2/4/8 人与多种子的彩骰刷新/触发统计对比、安全选点与重建地块避让', () => {
  const layoutSeeds = [0x51a7c0de, 12345, 4242, 2026, 7919, 31337];
  const playerCounts = [2, 4, 8];
  const summaries: Record<string, { spawns: number; rounds: number; minSpawns: number; maxSpawns: number; minGap: number }> = {};

  for (const playerCount of playerCounts) {
    let totalSpawns = 0, totalRounds = 0;
    let minSpawns = Infinity, maxSpawns = 0, minGap = Infinity;
    for (const layoutSeed of layoutSeeds) {
      const always = simulate(layoutSeed, playerCount, layoutSeed ^ 0x1234abcd, 'always');
      const missFirst = simulate(layoutSeed, playerCount, layoutSeed ^ 0x1234abcd, 'missFirst');
      const never = simulate(layoutSeed, playerCount, layoutSeed ^ 0x1234abcd, 'never');
      for (const run of [always, missFirst, never]) {
        assert.deepEqual(run.badConditions, [], `${playerCount} players seed ${layoutSeed}: ${run.badConditions.join('; ')}`);
      }
      assert.equal(always.spawns.length, 2, 'picking both rounds yields two appearances/triggers');
      assert.equal(always.rounds.length, 2);
      assert.equal(missFirst.spawns.length, 3, 'missing first appearance re-drops in later slots');
      assert.equal(missFirst.rounds.length, 2);
      assert.equal(never.spawns.length, 3, 'ignored markers keep one chance per slot and stop at three');
      assert.equal(never.rounds.length, 0);
      assert.equal(always.minGameGap >= MIN_GAME_TRIGGER_GAP_TICKS, true);
      assert.equal(missFirst.minGameGap >= MIN_GAME_TRIGGER_GAP_TICKS, true);
      const allSpawns = [...always.spawns, ...missFirst.spawns, ...never.spawns];
      totalSpawns += allSpawns.length;
      totalRounds += always.rounds.length + missFirst.rounds.length + never.rounds.length;
      minSpawns = Math.min(minSpawns, always.spawns.length, missFirst.spawns.length, never.spawns.length);
      maxSpawns = Math.max(maxSpawns, always.spawns.length, missFirst.spawns.length, never.spawns.length);
      minGap = Math.min(minGap, always.minGameGap, missFirst.minGameGap);
      // 三个时段的投放时间应分别落在对应窗口内。
      for (const spawn of never.spawns) {
        const slot = GAME_SLOTS.find(([min, max]) => spawn.tick >= min && spawn.tick <= max);
        assert.ok(slot, `spawn at tick ${spawn.tick} must lie inside a configured time slot`);
      }
    }
    summaries[`${playerCount}p`] = { spawns: totalSpawns, rounds: totalRounds, minSpawns, maxSpawns, minGap };
  }
  // 2/4/8 人同种子统计一致：每种子每策略的投放次数与触发次数不因人数变化而改变。
  const countKeys = (s: typeof summaries[string]) => ({ spawns: s.spawns, rounds: s.rounds, minSpawns: s.minSpawns, maxSpawns: s.maxSpawns });
  assert.deepEqual(countKeys(summaries['2p']), countKeys(summaries['4p']));
  assert.deepEqual(countKeys(summaries['2p']), countKeys(summaries['8p']));
  for (const key of ['2p', '4p', '8p']) assert.ok(summaries[key].minGap >= MIN_GAME_TRIGGER_GAP_TICKS);
  assert.equal(summaries['2p'].spawns, layoutSeeds.length * (2 + 3 + 3));
  assert.equal(summaries['2p'].rounds, layoutSeeds.length * (2 + 2 + 0));
  assert.deepEqual([summaries['2p'].minSpawns, summaries['2p'].maxSpawns], [2, 3]);
  assert.ok(summaries['2p'].minGap >= MIN_GAME_TRIGGER_GAP_TICKS);
});

test('选点失败与无人拾取到期后重新投放；最后约 15 秒不再投放或触发', () => {
  const matchId = 'm_redrop';
  const layout = testLayout();
  const match = testMatch({ matchId, layout });
  match.tick = 0;
  place(match, 0, 0, 0, { r: 2 });
  place(match, 1, 20, 20, { r: 2 });
  // 前三次随机：时段起点 480、不刷礼盒、问答时间；之后全部 0 使候选点固定在 (7, 0)。
  const sequence = [0, 0.99, 0];
  let index = 0;
  const random = () => (index < sequence.length ? sequence[index++] : 0);
  const director = new PartyDirector(match, random);
  assert.equal(director['penaltyTick'], -1);
  // 在 (7,0) 放一个尚未激活的重建楼定义：必须避让，整次选点失败。
  const blocked = makeEntity({
    id: 'rebuild_house_block',
    kind: 'building',
    x: 7, z: 0, w: 20, d: 20, solidR: 4.3,
  });
  match.layout.entities = [blocked];
  match.entities[blocked.id] = { id: blocked.id, active: false, x: blocked.x, z: blocked.z, rotY: 0, respawnAt: 0 } as never;
  match.tick = 480;
  director.afterStep(1000);
  assert.equal(director.view('A', 1000).markers.length, 0, 'inactive rebuild lot blocks candidate');
  // 障碍解除后，重试窗口内再次投放。
  match.layout.entities = [];
  delete match.entities[blocked.id];
  match.tick = 500;
  director.afterStep(1100);
  const first = director.view('A', 1100).markers.find(m => m.kind === 'game');
  assert.ok(first, 'spawn retried after failed placement');
  assert.equal(first.expiresTick, 500 + GAME_MARKER_TTL_TICKS);
  assert.equal(Math.hypot(first.x - 7, first.z), 0);

  // 无人拾取，到期后下一时段再次投放，且每次 ID 独立唯一。
  const seen = new Set<string>([first.id]);
  const later: SpawnRecord[] = [{ id: first.id, tick: 500, x: first.x, z: first.z, expiresTick: first.expiresTick }];
  let previousId = first.id;
  for (let tick = 501; tick < FRAME_COUNT; tick++) {
    match.tick = tick;
    director.afterStep(1000 + tick * 50);
    const marker = director.view('A', 1000 + tick * 50).markers.find(m => m.kind === 'game');
    if (marker && marker.id !== previousId) {
      assert.equal(seen.has(marker.id), false, 'each spawn gets an independent id');
      seen.add(marker.id);
      previousId = marker.id;
      later.push({ id: marker.id, tick, x: marker.x, z: marker.z, expiresTick: marker.expiresTick });
      assert.ok(tick < GAME_TRIGGER_CUTOFF_TICK);
      assert.ok(marker.expiresTick <= GAME_TRIGGER_CUTOFF_TICK);
    }
  }
  assert.equal(later.length, 3, 'at most three appearance opportunities across the match');
  assert.equal(seen.size, 3);
  assert.ok(later.every(s => s.tick < GAME_TRIGGER_CUTOFF_TICK));
  assert.equal(director.view('A', 1000 + FRAME_COUNT * 50).markers.length, 0);
  assert.equal(director.paused, false);
});

test('中秋/末段重建楼地块避让彩骰与礼盒，候选点仍充足', () => {
  for (const layoutSeed of [0x51a7c0de, 12345, 4242]) {
    const match = makeHumanMatch(layoutSeed, 4, `m_safe_${layoutSeed}`);
    const director = new PartyDirector(match, mulberry32(layoutSeed ^ 0x55aa));
    const rebuildDefs = match.layout.entities.filter(isRebuildDef);
    assert.ok(rebuildDefs.length > 0, 'real layout carries inactive rebuild definitions');
    assert.ok(rebuildDefs.every(def => match.entities[def.id]?.active !== true), 'rebuild defs are inactive initially');
    match.tick = 480;
    const now = 2000;
    const spawned = director['spawn']('game');
    assert.equal(spawned, true, 'safe candidate still exists with rebuild lots avoided');
    assert.equal(director['spawn']('penalty'), true, 'penalty uses the same safe selection');
    const markers = director.view('p1', now).markers;
    assert.equal(markers.length, 2);
    for (const marker of markers) {
      for (const def of rebuildDefs) {
        const clearance = Math.max(def.solidR, Math.hypot(def.w ?? 0, def.d ?? 0) / 2) + 1.1;
        assert.ok(Math.hypot(def.x - marker.x, def.z - marker.z) >= clearance - 1e-9,
          `marker ${marker.kind} must keep clear of inactive rebuild lot ${def.id}`);
      }
      for (const seat of match.seats) {
        if (!seat.alive) continue;
        assert.ok(Math.hypot(seat.x - marker.x, seat.z - marker.z) >= seat.r + 3 - 1e-9,
          'marker must not spawn under a player');
      }
    }
  }
});

test('礼盒刷新概率保持约 20%，且每次独立唯一 ID', () => {
  let withPenalty = 0;
  const trials = 1000;
  for (let seed = 1; seed <= trials; seed++) {
    const match = testMatch({ matchId: `m_pen_${seed}` });
    match.tick = 0;
    place(match, 0, 0, 0, { r: 2 });
    place(match, 1, 20, 20, { r: 2 });
    // 构造只消费随机数决定是否刷礼盒，不推进游戏；保留 20% 概率。
    const director = new PartyDirector(match, mulberry32(seed * 1103515245));
    if (director['penaltyTick'] >= 0) withPenalty += 1;
  }
  assert.ok(withPenalty > 160 && withPenalty < 240, `penalty spawn rate ${withPenalty}/${trials} should stay near 20%`);
});

test('两轮状态重置：settled/openSent/missedTracking 不残留，旧轮迟到提交不影响第二轮', () => {
  const match = testMatch({ matchId: 'm_reset' });
  match.tick = 0;
  place(match, 0, 0, 0, { r: 2, score: 2000 });
  place(match, 1, 10, 10, { r: 2, score: 2000 });
  // 构造(3)+第一轮抽 G07(1)+G07 题目随机(7)+下一轮定时(1)+第二轮抽 G09(1)。
  const sequence = [0, 0.99, 0, 0.62, ...Array(7).fill(0.5), 0.5, 0.72];
  let idx = 0;
  const random = () => (idx < sequence.length ? sequence[idx++] : 0.5);
  const director = new PartyDirector(match, random);
  director['polls']['nextTick'] = Number.POSITIVE_INFINITY;
  director['markers'] = [{ kind: 'game', id: 'round-one', x: 0, z: 0, expiresTick: 100 }];
  director.afterStep(1000);
  const first = director.view('A', 1000).game!;
  assert.equal(first.game, 'G07');
  assert.equal(first.id, 'round-one');
  // 第一轮 G07：换位期间玩家离线触发 missedTracking，整轮取消。
  match.applyDisconnect(1, 0);
  director.advancePause(first.openMs);
  director.advancePause(first.deadlineMs);
  const firstSettled = director.view('A', first.deadlineMs).game!;
  assert.equal(firstSettled.cancelled, true);
  assert.deepEqual(match.seats.slice(0, 2).map(s => s.score), [2000, 2000]);
  assert.equal(director['missedTracking'], true);
  assert.equal(director['openSent'], true);
  assert.equal(director['settled'], true);
  director.advancePause(first.closeMs);
  assert.equal(director.paused, false);
  assert.equal(director.view('A', first.closeMs).game, undefined);
  // 重连恢复后进入第二轮：所有单轮状态必须重置。
  match.applyReconnect(1, 1);
  match.tick = 20;
  director['markers'] = [{ kind: 'game', id: 'round-two', x: 0, z: 0, expiresTick: 200 }];
  director.afterStep(10000);
  const second = director.view('A', 10000).game!;
  assert.equal(second.id, 'round-two');
  assert.notEqual(second.id, first.id);
  assert.equal(second.game, 'G09');
  assert.equal(director['settled'], false);
  assert.equal(director['openSent'], false);
  assert.equal(director['missedTracking'], false);
  // 截止前与开放前旧轮提交都无效；第二轮正常开放并锁定作答。
  assert.equal(director.act('A', { type: 'answer', id: 'round-one', choice: 'rock' }, second.openMs - 1), false);
  director.advancePause(second.openMs);
  assert.equal(director['openSent'], true);
  assert.equal(director['missedTracking'], false);
  assert.equal(director.act('A', { type: 'answer', id: 'round-one', choice: 'rock' }, second.openMs), false);
  assert.equal(director.act('A', { type: 'answer', id: 'round-two', choice: 'rock' }, second.openMs), true);
  assert.equal(director.act('B', { type: 'answer', id: 'round-two', choice: 'scissors' }, second.openMs), true);
  assert.equal(director.act('A', { type: 'answer', id: 'round-two', choice: 'paper' }, second.openMs), false);
  assert.equal(director.view('A', second.openMs).game?.locked, 'rock');
  assert.equal(director.view('B', second.openMs).game?.locked, 'scissors');
  director.advancePause(second.deadlineMs);
  const secondSettled = director.view('A', second.deadlineMs).game!;
  assert.equal(secondSettled.cancelled, undefined);
  assert.equal(secondSettled.results?.length, 2);
  const scores = match.seats.slice(0, 2).map(s => s.score);
  assert.equal(scores[0] + scores[1], 4000);
  assert.notEqual(scores[0], scores[1]);
  assert.equal(director['settled'], true);
  director.advancePause(second.closeMs);
  assert.equal(director.paused, false);
  assert.equal(director['settled'], false);
  assert.equal(director['openSent'], false);
  assert.equal(director['missedTracking'], false);
  // 第二轮结束后迟到的旧提交不能产生任何状态变化。
  assert.equal(director.act('A', { type: 'answer', id: 'round-two', choice: 'paper' }, second.closeMs + 1), false);
  assert.equal(director.view('A', second.closeMs + 1).game, undefined);
});


const lastPartyOf = (c: TestClient) => (c.messages.filter(m => m.type === 'party') as PartyMessage[]).at(-1)!;

async function openGameWs(h: Harness, count: number): Promise<TestClient[]> {
  const host = await h.connect();
  host.send({ type: 'createRoom', name: '测试1' });
  await host.waitFor(m => m.type === 'welcome');
  const clients = [host];
  for (let i = 1; i < count; i++) {
    const c = await h.connect();
    c.send({ type: 'joinRoom', code: host.roomId!, name: `测试${i + 1}` });
    await c.waitFor(m => m.type === 'welcome');
    clients.push(c);
  }
  for (const c of clients) {
    await c.waitFor(m => m.type === 'roomState' && m.roomId === host.roomId && m.members.length === count);
  }
  await flush();
  for (const c of clients) c.send({ type: 'ready', roomId: c.roomId!, ready: true });
  for (const c of clients) {
    await c.waitFor(m => m.type === 'roomState' && m.members.length === count && m.members.every(x => x.ready));
  }
  await flush();
  const cp = host.waitForNew(m => m.type === 'roomState' && m.phase === 'countdown');
  host.send({ type: 'start', roomId: host.roomId! });
  await cp;
  h.clock.advance(COUNTDOWN_MS);
  for (const c of clients) await c.waitFor(m => m.type === 'full');
  await flush();
  return clients;
}

async function wsAdvanceUntil(h: Harness, pred: () => boolean, maxFrames = 2400): Promise<void> {
  let left = maxFrames;
  while (left > 0 && !pred()) {
    const n = Math.min(20, left);
    await advanceDrained(h, n, n);
    left -= n;
  }
  assert.ok(pred(), 'WS condition not reached');
}

test('真实 WebSocket server 2/4/8 人不同种子整局：两轮触发/作答/结算/恢复与统计一致', async () => {
  const summary: Record<number, { seeds: number[]; spawns: number; rounds: number; games: string[] }> = {};
  for (const count of [2, 4, 8]) {
    const seed = (0x51a7c0de + count * 1009) >>> 0;
    const h = await createHarness({ random: mulberry32(seed), layoutFactory: s => buildRoundLayout(s) });
    try {
      const clients = await openGameWs(h, count);
      const host = clients[0];
      const room = h.server.getRoom(host.roomId!)!;
      const match = room.match!;
      room.party = new PartyDirector(match, mulberry32(seed ^ 0x9e3779b9));
      const seenSpawns = new Set<string>();
      const games: string[] = [];
      const triggerTicks: number[] = [];
      let previousTrigger = -Infinity;
      for (let roundIndex = 0; roundIndex < 2; roundIndex++) {
        await wsAdvanceUntil(h, () => {
          for (const m of host.messages) {
            if (m.type !== 'party' || m.matchId !== match.matchId) continue;
            for (const marker of m.state.markers) if (marker.kind === 'game') seenSpawns.add(marker.id);
          }
          return !!lastPartyOf(host)?.state.markers.find(m => m.kind === 'game');
        });
        const marker = lastPartyOf(host).state.markers.find(m => m.kind === 'game')!;
        assert.equal(seenSpawns.has(marker.id), true);
        assert.equal(seenSpawns.size, roundIndex + 1, 'one new appearance per slot while picking promptly');
        // 让不同真人拾取，并由真实 WS 广播进入小游戏。
        const picker = clients[roundIndex % clients.length];
        const pickerSeat = match.seats.find(s => s.playerId === picker.playerId)!;
        place(match, pickerSeat.index, marker.x, marker.z);
        await advanceDrained(h, 1, 1);
        await host.waitFor(m => m.type === 'party' && m.matchId === match.matchId && m.state.game?.id === marker.id);
        await flush();
        const game = lastPartyOf(host).state.game!;
        const frozen = match.tick;
        assert.ok(minPlayers(game.game) <= count);
        if (triggerTicks.length) assert.ok(frozen - triggerTicks[triggerTicks.length - 1] >= MIN_GAME_TRIGGER_GAP_TICKS);
        triggerTicks.push(frozen);
        games.push(game.game);
        h.advance(Math.max(0, game.openMs - h.clock.now()) + 60);
        await flush(4);
        if (game.game !== 'G01') {
          const choices = lastPartyOf(host).state.game!.question.choices;
          const envelope = { type: 'partyAction', protocolVersion: PROTOCOL_VERSION, roomId: room.code, matchId: match.matchId } as const;
          for (const c of clients) {
            c.send({ ...envelope, action: { type: 'answer', id: game.id, choice: choices[c === host ? 0 : 1 % choices.length].id } });
          }
          await flush(4);
        }
        h.advance(Math.max(0, game.deadlineMs - h.clock.now()) + 60);
        await host.waitFor(m => m.type === 'party' && m.matchId === match.matchId && m.state.game?.id === game.id && !!m.state.game.results);
        await flush();
        assert.equal(lastPartyOf(host).state.game?.results?.length, count);
        const closeAt = lastPartyOf(host).state.game!.closeMs;
        h.advance(Math.max(0, closeAt - h.clock.now()) + 60);
        await advanceDrained(h, 4, 4);
        await flush();
        assert.equal(room.party.paused, false);
        assert.ok(match.tick > frozen);
      }
      // 已触发两轮后继续到尾声，不再出现彩骰或第三轮。
      const fromIndex = host.messages.length;
      await wsAdvanceUntil(h, () => match.tick >= GAME_TRIGGER_CUTOFF_TICK + 80);
      const markersAfter: string[] = [];
      for (const m of host.messages.slice(fromIndex)) {
        if (m.type !== 'party' || m.matchId !== match.matchId) continue;
        for (const marker of m.state.markers) if (marker.kind === 'game') markersAfter.push(marker.id);
      }
      assert.deepEqual(markersAfter, [], 'no game marker after the second trigger');
      assert.equal(lastPartyOf(host).state.game, undefined);
      assert.equal(triggerTicks.length, 2);
      summary[count] = { seeds: [match.seed], spawns: seenSpawns.size, rounds: triggerTicks.length, games };
    } finally { await h.close(); }
  }
  for (const count of [2, 4, 8]) {
    assert.equal(summary[count].spawns, 2);
    assert.equal(summary[count].rounds, 2);
  }
  assert.deepEqual(summary[2].games.length, 2);
  assert.deepEqual(summary[4].games.length, 2);
  assert.deepEqual(summary[8].games.length, 2);
  assert.equal(new Set([summary[2].seeds[0], summary[4].seeds[0], summary[8].seeds[0]]).size, 3, 'different match seeds across 2/4/8 players');
});
