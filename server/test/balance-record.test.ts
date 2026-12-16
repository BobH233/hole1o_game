// 多人平衡记录采集与服务端生命周期测试：
// 真实 Match 采集核对、小游戏暂停/取消、重建楼塔事件、WS 结算/早退/掉线/停服/再来一局、
// 隐私白名单、开关关闭与采集异常隔离。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  AI_ROSTER,
  COUNTDOWN_MS,
  LAST_FRAME,
  MAX_RADIUS,
  PROTOCOL_VERSION,
  type PartyMessage,
} from '../../shared/protocol';
import type { PartyAction } from '../../shared/party';
import {
  BALANCE_MILESTONE_RADII,
  BALANCE_SAMPLE_INTERVAL_TICKS,
  BalanceRecorder,
  type BalanceRecord,
} from '../src/balanceRecord';
import {
  GAME_MARKER_TTL_TICKS,
  GAME_SLOTS,
  GAME_TRIGGER_CUTOFF_TICK,
  MAX_GAME_ROUNDS,
  MIN_GAME_TRIGGER_GAP_TICKS,
  PartyDirector,
} from '../src/party';
import { MAPGEN_VERSION } from '../../src/game/sim/mapgen';
import {
  advanceDrained,
  createHarness,
  flush,
  makeEntity,
  place,
  testLayout,
  testMatch,
  testSeat,
  waitUntil,
  type Harness,
  type TestClient,
} from './helpers';
import type { Match, StepOutput } from '../src/match';

async function makeTempDir(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), 'bh-balance-record-'));
}

async function listGzFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(d, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) await walk(full);
      else if (e.isFile() && e.name.endsWith('.json.gz')) out.push(full);
    }
  };
  await walk(dir);
  return out.sort();
}

async function readGzJson(file: string): Promise<BalanceRecord> {
  const text = gunzipSync(await readFile(file)).toString('utf8');
  return JSON.parse(text) as BalanceRecord;
}

async function readAllRecords(dir: string): Promise<BalanceRecord[]> {
  const files = await listGzFiles(dir);
  const out: BalanceRecord[] = [];
  for (const f of files) out.push(await readGzJson(f));
  return out;
}

function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) collectStrings(v, out);
  else if (value && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) collectStrings(v, out);
  }
  return out;
}

const TOP_LEVEL_KEYS = [
  'v',
  'startedAt',
  'reason',
  'ticks',
  'hz',
  'seed',
  'rules',
  'seats',
  'seatNames',
  'samples',
  'kills',
  'respawns',
  'games',
  'spawns',
  'seatEvents',
  'pickups',
  'penalties',
  'eatPhases',
  'rebuildEvents',
  'rebuildSummary',
  'worldSamples',
].sort();

function assertPrivacyWhitelist(
  record: BalanceRecord,
  secrets: string[],
  expectedSeatNames?: string[],
): void {
  assert.deepEqual(Object.keys(record).sort(), TOP_LEVEL_KEYS, '顶层字段必须严格为白名单');
  const seatNames = record.seatNames;
  assert.ok(Array.isArray(seatNames), 'seatNames 必须是顶层字符串数组');
  assert.equal(seatNames.length, record.seats.length, '每个席位恰好一个昵称');
  assert.ok(
    seatNames.every((name) => typeof name === 'string' && name.length > 0),
    'seatNames 每项必须是非空字符串',
  );
  if (expectedSeatNames !== undefined) {
    assert.deepEqual(seatNames, expectedSeatNames, 'seatNames 按 seat.index 映射开局展示昵称');
  }
  // 仅精确放行顶层 seatNames 内的昵称字符串；其余字符串仍只允许 reason 枚举与小游戏编号。
  const withoutSeatNames = Object.fromEntries(
    Object.entries(record).filter(([key]) => key !== 'seatNames'),
  );
  const strings = collectStrings(withoutSeatNames);
  for (const s of strings) {
    assert.ok(
      s === 'finished' || s === 'abandoned' || s === 'shutdown' || /^G\d{2}$/.test(s),
      `记录中 seatNames 之外不应出现非白名单字符串值: ${JSON.stringify(s)}`,
    );
  }
  const json = JSON.stringify(record);
  for (const secret of secrets) {
    if (!secret) continue;
    assert.equal(json.includes(secret), false, `记录不得包含隐私/身份字符串: ${secret.slice(0, 4)}…`);
  }
}

async function openRoom(h: Harness, names: string[]): Promise<TestClient[]> {
  const host = await h.connect();
  host.send({ type: 'createRoom', name: names[0] });
  await host.waitFor((m) => m.type === 'welcome');
  const clients = [host];
  for (let i = 1; i < names.length; i++) {
    const c = await h.connect();
    c.send({ type: 'joinRoom', code: host.roomId!, name: names[i] });
    await c.waitFor((m) => m.type === 'welcome');
    clients.push(c);
  }
  for (const c of clients) {
    await c.waitFor(
      (m) => m.type === 'roomState' && m.roomId === host.roomId && m.members.length === names.length,
    );
  }
  await flush();
  return clients;
}

async function readyAll(clients: TestClient[]): Promise<void> {
  const waits = clients.map((c) =>
    c.waitForNew(
      (m) =>
        m.type === 'roomState' &&
        m.members.length === clients.length &&
        m.members.every((x) => x.ready),
    ),
  );
  for (const c of clients) c.send({ type: 'ready', roomId: c.roomId!, ready: true });
  await Promise.all(waits);
  await flush();
}

async function startToFull(h: Harness, host: TestClient, clients: TestClient[]): Promise<void> {
  const countdownP = host.waitForNew((m) => m.type === 'roomState' && m.phase === 'countdown');
  const fullP = clients.map((c) => c.waitForNew((m) => m.type === 'full'));
  host.send({ type: 'start', roomId: host.roomId! });
  await countdownP;
  h.clock.advance(COUNTDOWN_MS);
  await Promise.all(fullP);
  await flush();
}

function driveFrame(rec: BalanceRecorder, match: Match, frame: number): StepOutput {
  rec.syncSeatState(match.tick);
  rec.beforeStep();
  const out = match.stepFrame(frame);
  rec.afterStep(out);
  return out;
}

test('真实 Match 采集：击杀/复活半径、里程碑、采样 flags、吞楼来源核对与隐私白名单', () => {
  const layout = testLayout({
    respawnPoints: [{ id: 'spawn_far', x: 20, z: 20 }],
    entities: [
      makeEntity({ id: 'house_1', kind: 'house', x: 1.5, z: 0, size: 0.9, score: 200 }),
      makeEntity({ id: 'tall_1', kind: 'tall', x: 2.5, z: 0, size: 0.9, score: 400 }),
      makeEntity({ id: 'gold_1', kind: 'gold', x: 3.5, z: 0, size: 1.75, score: 520 }),
      makeEntity({ id: 'landmark_1', kind: 'landmark', x: -2.5, z: 0, size: 0.9, score: 600 }),
    ],
  });
  const match = testMatch({
    ids: ['SECRET_PLAYER_A_9f3k', 'SECRET_PLAYER_B_7x2q'],
    roomId: 'SECRET_ROOM_88',
    matchId: 'SECRET_MATCH_77',
    seed: 12345,
    layout,
    seats: [
      testSeat('SECRET_PLAYER_A_9f3k', { name: 'SECRET_NICK_A_9f3k' }),
      testSeat('SECRET_PLAYER_B_7x2q', { name: 'SECRET_NICK_B_7x2q' }),
    ],
  });
  const rec = new BalanceRecorder(match, 1_700_000_000_123);
  // 席位 0 开局满半径并向左/右吞食；席位 1 在其范围内被吞并复活。
  place(match, 0, 0, 0, { r: MAX_RADIUS, shieldUntil: 0, boostUntil: 100 });
  place(match, 1, 1, 0, { r: 1.5, shieldUntil: 0 });

  const outputs: StepOutput[] = [];
  for (let f = 0; f <= 100; f++) {
    outputs.push(driveFrame(rec, match, f));
  }
  const first = outputs[0];
  assert.ok(first.events.some((e) => e.type === 'holeEat'));
  assert.ok(first.events.some((e) => e.type === 'eat' && e.holeId === 'SECRET_PLAYER_A_9f3k'));

  const record = rec.finalize('abandoned');
  assert.ok(record);
  assert.equal(rec.finalize('finished'), null, '重复 finalize 返回 null');
  assert.equal(rec.closed, true);
  assert.equal(record!.v, 1);
  assert.equal(record!.startedAt, 1_700_000_000_123);
  assert.equal(record!.reason, 'abandoned');
  assert.equal(record!.ticks, 101);
  assert.equal(record!.hz, 20);
  assert.equal(record!.seed, 12345);
  assert.equal(record!.rules.growth.buildingGrowthFactor, 0.55);
  assert.equal(record!.rules.move.baseSpeed, 11.2);
  assert.ok(record!.rules.rebuild.maxCyclesBySeats.length === 7);
  assert.equal(record!.rules.mapVersion, MAPGEN_VERSION, '记录当前地图生成版本');
  assert.deepEqual(record!.rules.party, {
    gameSlots: GAME_SLOTS.map(([minTick, maxTick]) => [minTick, maxTick]),
    maxGameRounds: MAX_GAME_ROUNDS,
    minGameTriggerGapTicks: MIN_GAME_TRIGGER_GAP_TICKS,
    gameTriggerCutoffTick: GAME_TRIGGER_CUTOFF_TICK,
    gameMarkerTtlTicks: GAME_MARKER_TTL_TICKS,
  });
  // rules 中存放的是快照副本，调用方改动不应影响 party.ts 常量。
  record!.rules.party.gameSlots[0][0] = -1;
  assert.equal(GAME_SLOTS[0][0], 480);

  assert.equal(record!.seats.length, 2);
  assert.deepEqual(record!.seats.map((s) => s.seat), [0, 1]);
  assert.equal(record!.seats[0].human, true);
  assert.equal(record!.seats[0].rank, null, '非 finished 局 rank 为 null');
  assert.equal(record!.seats[0].kills, 1);
  assert.equal(record!.seats[1].deaths, 1);
  assert.equal(record!.seats[1].respawnCount, 1);
  assert.equal(record!.seats[0].score, 260 + 200 + 400 * 2 + 600 * 2, '击杀 + 楼 + 连击倍率塔 + 地标');
  assert.equal(record!.seats[0].buildingEats, 1, '普通楼 house/building');
  assert.equal(record!.seats[0].towerEats, 1, '全部 tall 建筑（普通 tall 亦算，不含地标）');
  assert.equal(record!.seats[0].landmarkEats, 1, '地标单列');
  assert.equal(record!.seats[0].rebuiltEats, 0);
  assert.equal(record!.seats[0].buildingEats + record!.seats[0].towerEats + record!.seats[0].landmarkEats, match.seats[0].buildingsEaten);
  assert.equal(record!.seats[0].goldCrates, 0, '金箱尚未落地');
  assert.equal(record!.seats[0].capTick, 0, '开局满半径记录首次 cap tick');
  assert.equal(record!.seats[0].firstTicks.length, BALANCE_MILESTONE_RADII.length);
  assert.equal(record!.seats[0].firstTicks[BALANCE_MILESTONE_RADII.length - 1], 0);
  assert.equal(record!.seats[1].capTick, null);
  assert.equal(record!.seats[1].firstTicks[BALANCE_MILESTONE_RADII.length - 2], null);

  assert.equal(record!.kills.length, 1);
  assert.deepEqual(record!.kills[0].slice(0, 3), [0, 0, 1]);
  assert.equal(record!.kills[0][3], 545, 'killerR100');
  assert.equal(record!.kills[0][4], 150, 'victimR100');
  assert.equal(record!.respawns.length, 1);
  assert.equal(record!.respawns[0][0], 60);
  assert.equal(record!.respawns[0][1], 1);
  assert.equal(record!.respawns[0][2], 100);

  // 每 2 秒（40 帧）一采样 + 最终状态；最终帧同 tick 覆盖周期采样不重复。
  assert.equal(record!.samples.length, 2 * 3);
  assert.deepEqual(record!.samples.map((r) => r[0]), [39, 39, 79, 79, 100, 100]);
  assert.equal(record!.samples[0][1], 0);
  assert.ok((record!.samples[0][6] & 8) !== 0, 'tick39 boost flag');
  assert.equal(record!.samples[2][1], 0);
  assert.ok((record!.samples[3][6] & 16) !== 0, 'tick79 复活保护 shield flag');
  assert.equal((record!.samples[3][6] & 8) !== 0, false);
  assert.equal(record!.worldSamples.length, 3);
  assert.equal(record!.worldSamples[1][0], 79);

  // eatPhases 得分来源与最终分数核对（初始 0 分）。
  for (let seat = 0; seat < 2; seat++) {
    const sum: number = record!.eatPhases
      .filter((row) => row[1] === seat)
      .reduce((acc, row) => acc + (row[8] + row[9] + row[10] + row[11] + row[12] + row[13] + row[14] + row[15] + row[16]), 0);
    assert.equal(sum, record!.seats[seat].score, `seat ${seat} 得分来源总和等于最终分数`);
  }
  assertPrivacyWhitelist(
    record!,
    [
      'SECRET_PLAYER_A_9f3k',
      'SECRET_PLAYER_B_7x2q',
      'SECRET_ROOM_88',
      'SECRET_MATCH_77',
    ],
    ['SECRET_NICK_A_9f3k', 'SECRET_NICK_B_7x2q'],
  );
});

test('小游戏暂停跨帧只记一次；取消记零分且不重记；partyPoints 与分数变化一致', () => {
  // 1) 正常结算：G09，A 出 rock 胜 B scissors，按 LIGHT 档 1000 分各转 15。
  const match = testMatch({ ids: ['A', 'B'], layout: testLayout() });
  place(match, 0, 0, 0, { r: 2, score: 1000 });
  place(match, 1, 20, 20, { r: 2, score: 1000 });
  const rec = new BalanceRecorder(match, 1_700_000_000_000);
  for (let f = 0; f <= 10; f++) driveFrame(rec, match, f);
  const party = new PartyDirector(match, () => 0.75);
  party['markers'] = [{ kind: 'game', id: 'game', x: 0, z: 0, expiresTick: 100 }];
  party.afterStep(1000);
  assert.equal(party.paused, true);
  const game = party.view('A', 1000).game!;
  assert.equal(game.game, 'G09');
  const pauseTick = match.tick;
  assert.equal(pauseTick, 10);

  const pauseStep = (now: number) => {
    rec.beforePause(party, now);
    party.advancePause(now);
    rec.afterPause(party, now);
  };
  // 在开放窗口内提交（openMs <= now < deadlineMs）。
  pauseStep(game.openMs - 100);
  assert.equal(party.act('A', { type: 'answer', id: game.id, choice: 'rock' }, game.openMs + 10), true);
  assert.equal(party.act('B', { type: 'answer', id: game.id, choice: 'scissors' }, game.openMs + 10), true);
  // 跨多帧推进到结算，结算后继续暂停若干帧不重记。
  for (let now = game.openMs; now <= game.deadlineMs + 100; now += 50) pauseStep(now);
  assert.equal(match.seats[0].score, 1015);
  assert.equal(match.seats[1].score, 985);
  for (let i = 0; i < 5; i++) pauseStep(game.deadlineMs + 200 + i * 50);
  // 到 close 恢复后继续调用无重复。
  pauseStep(game.closeMs + 100);
  assert.equal(party.paused, false);
  pauseStep(game.closeMs + 200);
  const record = rec.finalize('shutdown')!;
  assert.equal(record.games.length, 1);
  assert.deepEqual(record.games[0], [pauseTick, 'G09', [15, -15], 0]);
  const partyPoints = record.eatPhases.filter((r) => r[1] === 0).reduce((a, r) => a + r[15], 0);
  assert.equal(partyPoints, 15);
  const partyPointsB = record.eatPhases.filter((r) => r[1] === 1).reduce((a, r) => a + r[15], 0);
  assert.equal(partyPointsB, -15);
  assertPrivacyWhitelist(record, ['rock', 'scissors']);

  // 2) 取消：G01 开局后两名玩家都 AI 接管，截止时 eligible 为空 -> cancelled，记零分一次。
  const match2 = testMatch({ ids: ['C', 'D'], layout: testLayout() });
  place(match2, 0, 0, 0, { r: 2, score: 1000 });
  place(match2, 1, 20, 20, { r: 2, score: 1000 });
  const rec2 = new BalanceRecorder(match2, 1_700_000_000_000);
  match2.tick = 10;
  const party2 = new PartyDirector(match2, () => 0);
  party2['markers'] = [{ kind: 'game', id: 'g1', x: 0, z: 0, expiresTick: 100 }];
  party2.afterStep(500);
  const game2 = party2.view('C', 500).game!;
  assert.equal(game2.game, 'G01');
  rec2.beforePause(party2, 500);
  party2.advancePause(500);
  rec2.afterPause(party2, 500);
  match2.seats[0].aiControlled = true;
  match2.seats[1].aiControlled = true;
  rec2.beforePause(party2, game2.deadlineMs + 10);
  party2.advancePause(game2.deadlineMs + 10);
  rec2.afterPause(party2, game2.deadlineMs + 10);
  assert.equal(party2.view('C', game2.deadlineMs + 10).game?.cancelled, true);
  for (let i = 0; i < 4; i++) {
    const now = game2.deadlineMs + 60 + i * 50;
    rec2.beforePause(party2, now);
    party2.advancePause(now);
    rec2.afterPause(party2, now);
  }
  const nowClose = game2.closeMs + 100;
  rec2.beforePause(party2, nowClose);
  party2.advancePause(nowClose);
  rec2.afterPause(party2, nowClose);
  assert.equal(party2.paused, false);
  const record2 = rec2.finalize('abandoned')!;
  assert.deepEqual(record2.games, [[10, 'G01', [0, 0], 1]]);
  assert.deepEqual(match2.seats.slice(0, 2).map((s) => s.score), [1000, 1000]);
});

test('重建楼/塔生成与消耗事件、吞食阶段统计可核对', () => {
  const layout = testLayout({
    entities: [
      makeEntity({ id: 'house_src', kind: 'house', x: 0, z: 0, size: 1, score: 100, solidR: 2, w: 4, d: 4 }),
      makeEntity({
        id: 'rebuild_house_src',
        kind: 'building',
        variant: 'renewal_terrace',
        x: 0,
        z: 0,
        size: 2.5,
        score: 300,
        solidR: 1.7,
        w: 4,
        d: 4,
        h: 7,
      }),
      makeEntity({ id: 'tall_src', kind: 'tall', x: 30, z: 30, size: 1, score: 100, solidR: 2, w: 4, d: 4 }),
      makeEntity({
        id: 'rebuild_tall_src',
        kind: 'tall',
        variant: 'renewal_tower',
        x: 30,
        z: 30,
        size: 4.5,
        score: 800,
        solidR: 1.7,
        w: 4,
        d: 4,
        h: 14,
      }),
    ],
  });
  const match = testMatch({ ids: ['S0', 'S1'], layout });
  const rec = new BalanceRecorder(match, 1_700_000_000_000);
  // 开局把两个洞放在原点附近吞掉原楼，再移远让中后段重建在远处空址生成。
  place(match, 0, 0, 0, { r: 1, score: 0 });
  place(match, 1, -50, -40, { r: 1, score: 0 });
  let out0: StepOutput | null = null;
  for (let f = 0; f <= 490; f++) {
    if (f === 1) {
      place(match, 0, 50, 40, { r: 1, score: match.seats[0].score });
    }
    if (f === 481) {
      place(match, 0, 0, 0, { r: 3, score: match.seats[0].score });
    }
    if (f === 0) {
      rec.syncSeatState(match.tick);
      rec.beforeStep();
      out0 = match.stepFrame(f);
      rec.afterStep(out0);
    } else {
      driveFrame(rec, match, f);
    }
  }
  assert.ok(out0!.events.some((e) => e.type === 'eat' && e.entityId === 'house_src'));
  const record = rec.finalize('shutdown')!;
  // 原楼帧0被吞；frame480 远处 terrace 重建生成；frame481 被半径3的洞吞掉。
  const sourceEaten = record.rebuildEvents.filter((e) => e[1] === 0 && e[2] === 1);
  assert.ok(sourceEaten.some((e) => e[0] === 0 && e[3] === 0));
  const spawned = record.rebuildEvents.filter((e) => e[2] === 2);
  assert.ok(spawned.length >= 1, '应记录重建生成事件');
  const terraceSpawn = spawned.find((e) => e[1] === 1);
  assert.ok(terraceSpawn, '重建楼生成');
  assert.equal(terraceSpawn![3], -1);
  assert.ok(terraceSpawn![0] >= 480);
  const rebuiltEaten = record.rebuildEvents.filter((e) => e[2] === 3);
  assert.ok(rebuiltEaten.length >= 1, '应记录重建体被吞事件');
  assert.equal(rebuiltEaten[0][1], 1);
  assert.equal(rebuiltEaten[0][3], 0);
  const lotId = terraceSpawn![4];
  assert.ok(lotId >= 0, '重建事件带紧凑地块编号');
  assert.equal(sourceEaten[0][4], lotId, '原楼被吞与重建生成同地块编号');
  assert.equal(rebuiltEaten[0][4], lotId, '重建生成与重建体被吞同地块编号');
  assert.ok(record.seats[0].rebuiltEats >= 1);
  assert.ok(record.rebuildSummary.rebuiltTotal >= 1);
  assert.equal(record.seats[0].buildingEats, 2, '原楼 + 重建楼');
  const sumPoints = record.eatPhases
    .filter((r) => r[1] === 0)
    .reduce((a, r) => a + r[8] + r[9] + r[10] + r[11] + r[12] + r[13] + r[14] + r[15] + r[16], 0);
  assert.equal(sumPoints, record.seats[0].score);
});

test('采集器不影响真实 Match：开启采集与不采集逐帧状态/事件完全一致', () => {
  const make = () => {
    const layout = testLayout({
      entities: [
        makeEntity({ id: 'h1', kind: 'house', x: 0, z: 0, size: 0.9, score: 200 }),
        makeEntity({ id: 'p1', kind: 'prop', x: 0.5, z: 0, size: 0.5, score: 10 }),
        makeEntity({ id: 't1', kind: 'tree', x: -0.5, z: 0, size: 0.5, score: 15 }),
      ],
    });
    const m = testMatch({ ids: ['A', 'B'], layout, seed: 777 });
    place(m, 0, 0, 0, { r: 1, score: 0 });
    place(m, 1, 5, 5, { r: 1, score: 0 });
    return m;
  };
  const plain = make();
  const observed = make();
  const rec = new BalanceRecorder(observed, 1_700_000_000_000);
  const plainEvents: string[] = [];
  const observedEvents: string[] = [];
  for (let f = 0; f < 500; f++) {
    const outPlain = plain.stepFrame(f);
    plainEvents.push(JSON.stringify(outPlain.events));
    rec.beforeStep();
    const outObs = observed.stepFrame(f);
    rec.afterStep(outObs);
    observedEvents.push(JSON.stringify(outObs.events));
  }
  assert.equal(observed.tick, plain.tick);
  assert.deepEqual(observedEvents, plainEvents);
  assert.equal(JSON.stringify(observed.getHoles()), JSON.stringify(plain.getHoles()));
  assert.equal(JSON.stringify(observed.getEntityStates()), JSON.stringify(plain.getEntityStates()));
  assert.equal(JSON.stringify(observed.getPickupStates()), JSON.stringify(plain.getPickupStates()));
  assert.equal(JSON.stringify(observed.getRebuildStats()), JSON.stringify(plain.getRebuildStats()));
  const record = rec.finalize('abandoned')!;
  assert.equal(record.seats[0].buildingEats, 1);
  assert.equal(record.seats[0].smallEats, 2);
  assert.equal(record.seats[0].score, 250);
  assert.equal(record.seats[0].capTick, null);
  assert.equal(record.samples.length % 2, 0);
  assert.ok(record.samples.length >= 2 * BALANCE_SAMPLE_INTERVAL_TICKS / BALANCE_SAMPLE_INTERVAL_TICKS);
});

test('WS 正常结算 + 再来一局 + 优雅停服：每局独立 gzip JSON，隐私白名单且字段可核对', async () => {
  const root = await makeTempDir();
  const dir = path.join(root, 'records');
  const h = await createHarness({
    config: { balanceRecordDir: dir },
    layoutFactory: (seed) => testLayout({ seed }),
  });
  try {
    const names = ['SECRET_HOST_7f3a', 'SECRET_GUES_5c1d'];
    const [host, guest] = await openRoom(h, names);
    const roomCode = host.roomId!;
    const clientSecrets = [roomCode, host.playerId!, guest.playerId!, host.token!, guest.token!];
    await readyAll([host, guest]);
    await startToFull(h, host, [host, guest]);
    const room = h.server.getRoom(roomCode)!;
    assert.ok(room.balance, '开启记录时进行中局持有采集器');
    const match1 = room.match!;
    const m1 = match1.matchId;
    const seatA = match1.seats.find((s) => s.playerId === host.playerId)!;
    const seatB = match1.seats.find((s) => s.playerId === guest.playerId)!;
    place(match1, seatA.index, 0, 0, { score: 500, r: 2 });
    place(match1, seatB.index, 10, 0, { score: 300, r: 1.5 });

    await advanceDrained(h, 2400, 32);
    await host.waitFor((m) => m.type === 'result', 5000);
    await guest.waitFor((m) => m.type === 'result', 5000);
    await flush();
    assert.equal(match1.tick, LAST_FRAME);
    assert.equal(room.phase, 'ended');
    assert.equal(room.balance, null, '结算后采集器已交付并清空，避免重复记录');
    const result1 = host.results[0].result;
    const expectedRank = new Map(result1.ranking.map((r) => [r.seat, r.rank]));
    const expectedSeatNames1 = [...result1.ranking]
      .sort((a, b) => a.seat - b.seat)
      .map((r) => r.name);
    assert.deepEqual([...expectedSeatNames1].sort(), [...names].sort());

    // 再来一局：回大厅、更新对局、独立采集新记录。
    const lobbyP = host.waitForNew((m) => m.type === 'roomState' && m.phase === 'lobby');
    host.send({ type: 'rematch', roomId: roomCode, matchId: m1 });
    await lobbyP;
    await flush();
    await readyAll([host, guest]);
    const fullP = host.waitForNew((m) => m.type === 'full' && m.matchId !== m1);
    const fullBP = guest.waitForNew((m) => m.type === 'full' && m.matchId !== m1);
    const countdown2P = host.waitForNew((m) => m.type === 'roomState' && m.phase === 'countdown');
    host.send({ type: 'start', roomId: roomCode });
    await countdown2P;
    h.clock.advance(COUNTDOWN_MS);
    await fullP;
    await fullBP;
    await flush();
    const match2 = room.match!;
    const m2 = match2.matchId;
    assert.ok(host.full, '第二局应有全量快照');
    const expectedSeatNames2 = [...host.full.seats]
      .sort((a, b) => a.seat - b.seat)
      .map((s) => s.name);
    assert.notEqual(m2, m1);
    assert.ok(room.balance, '第二局开始新的采集器');
    await advanceDrained(h, 100, 16);
    const secondTicks = match2.tick + 1;

    // 停服：第二局未完成应记 shutdown 并排空队列；重复 close 不重记。
    await h.close();
    await h.server.close();
    const files = await listGzFiles(dir);
    assert.equal(files.length, 2, '恰好两局各一份记录');
    for (const file of files) {
      const rel = path.relative(dir, file);
      for (const name of names) assert.equal(rel.includes(name), false, '记录文件名/路径不得含昵称');
    }
    const records = await readAllRecords(dir);
    const finishedRec = records.find((r) => r.reason === 'finished')!;
    const shutdownRec = records.find((r) => r.reason === 'shutdown')!;
    assert.ok(finishedRec && shutdownRec);

    assert.equal(finishedRec.v, 1);
    assert.equal(finishedRec.ticks, 2400);
    assert.equal(finishedRec.hz, 20);
    assert.equal(finishedRec.seed, match1.seed);
    assert.ok(Number.isInteger(finishedRec.startedAt) && finishedRec.startedAt > 1_600_000_000_000);
    assert.equal(finishedRec.kills.length, 0);
    assert.equal(finishedRec.respawns.length, 0);
    assert.equal(finishedRec.seats.length, 2);
    assert.deepEqual(finishedRec.seats.map((s) => s.seat), [0, 1]);
    assert.ok(finishedRec.seats.every((s) => s.human === true));
    assert.equal(finishedRec.seats.find((s) => s.seat === seatA.index)!.score, 500);
    assert.equal(finishedRec.seats.find((s) => s.seat === seatB.index)!.score, 300);
    for (const s of finishedRec.seats) assert.equal(s.rank, expectedRank.get(s.seat));
    // 每 2 秒（40 帧）每席一行 + 最终帧：2400/40 = 60 个时刻 * 2 席。
    assert.equal(finishedRec.samples.length, 60 * 2);
    assert.equal(finishedRec.samples[0][0], 39);
    assert.equal(finishedRec.samples[finishedRec.samples.length - 1][0], LAST_FRAME);
    assert.equal(finishedRec.samples[finishedRec.samples.length - 1][1], 1);
    assert.equal(finishedRec.samples[0].length, 16);
    const spawnAt = (seat: number) => {
      const sp = match1.layout.initialSpawns[seat % match1.layout.initialSpawns.length];
      return [seat, Math.round(sp.x * 10), Math.round(sp.z * 10)];
    };
    assert.deepEqual(finishedRec.spawns, [spawnAt(0), spawnAt(1)], 'spawns 按席位顺序记录开局出生点');
    for (const seat of [0, 1]) {
      const recSeat = finishedRec.seats.find((s) => s.seat === seat)!;
      assert.equal(recSeat.spawnX10, spawnAt(seat)[1]);
      assert.equal(recSeat.spawnZ10, spawnAt(seat)[2]);
    }
    assert.equal(finishedRec.worldSamples.length, 60);
    assertPrivacyWhitelist(finishedRec, [...clientSecrets, m1], expectedSeatNames1);

    assert.equal(shutdownRec.v, 1);
    assert.equal(shutdownRec.reason, 'shutdown');
    assert.equal(shutdownRec.ticks, secondTicks);
    assert.equal(shutdownRec.seed, match2.seed);
    assert.notEqual(shutdownRec.seed, finishedRec.seed);
    assert.ok(shutdownRec.seats.every((s) => s.rank === null));
    assert.equal(shutdownRec.samples.at(-1)![0], Math.max(0, match2.tick));
    assertPrivacyWhitelist(shutdownRec, [...clientSecrets, m2], expectedSeatNames2);
    assert.notEqual(JSON.stringify(finishedRec.samples), JSON.stringify(shutdownRec.samples));
  } finally {
    await h.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('seatNames 开局快照：后续改名/控制状态变化不影响，按 seat.index 每席一份', () => {
  const match = testMatch({
    ids: ['PLAYER_ONE_4c9', 'PLAYER_TWO_7a2', 'PLAYER_AI_8b1'],
    seats: [
      testSeat('PLAYER_ONE_4c9', { name: '中文😀甲' }),
      testSeat('PLAYER_TWO_7a2', { name: 'Ｂｅｔａ🍵乙' }),
      testSeat('PLAYER_AI_8b1', { name: '桃桃', isHuman: false }),
    ],
  });
  const rec = new BalanceRecorder(match, 1_700_000_000_000);
  match.seats[0].name = '后来改名';
  match.seats[1].offline = true;
  match.seats[1].aiControlled = true;
  const record = rec.finalize('shutdown')!;
  assert.deepEqual(record.seatNames, ['中文😀甲', 'Ｂｅｔａ🍵乙', '桃桃']);
  assertPrivacyWhitelist(
    record,
    ['PLAYER_ONE_4c9', 'PLAYER_TWO_7a2', 'PLAYER_AI_8b1'],
    ['中文😀甲', 'Ｂｅｔａ🍵乙', '桃桃'],
  );
});

test('WS seatNames：中文/非ASCII安全清洗、补位AI全收录、离房转AI保留原名且日志/文件名不泄露', async () => {
  const root = await makeTempDir();
  const dir = path.join(root, 'seat-names');
  const h = await createHarness({
    config: { balanceRecordDir: dir },
    layoutFactory: (seed) => testLayout({ seed }),
  });
  const logs: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  const originalWarn = console.warn;
  console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
  console.error = (...args: unknown[]) => logs.push(args.map(String).join(' '));
  console.warn = (...args: unknown[]) => logs.push(args.map(String).join(' '));
  try {
    const rawNames = ['  中文😀\t甲\u200b  ', ' Ａ"乙\\🍵\u0007 '];
    const expectedHumanNames = ['中文😀 甲', 'Ａ"乙\\🍵'];
    const [host, guest] = await openRoom(h, rawNames);
    const code = host.roomId!;
    host.send({ type: 'setAiFill', roomId: code, enabled: true });
    await host.waitFor((m) => m.type === 'roomState' && m.aiFill === true);
    await readyAll([host, guest]);
    await startToFull(h, host, [host, guest]);
    const room = h.server.getRoom(code)!;
    const match = room.match!;
    assert.equal(match.seats.length, 8, '2 真人 + 6 补位 AI');
    assert.ok(host.full, '开局应收到全量快照');
    const expectedSeatNames = [...host.full.seats]
      .sort((a, b) => a.seat - b.seat)
      .map((s) => s.name);
    assert.equal(expectedSeatNames.length, 8);
    assert.deepEqual(
      match.seats
        .filter((s) => s.isHuman)
        .map((s) => s.name)
        .sort(),
      [...expectedHumanNames].sort(),
      '服务端清洗后保留中文/全角/emoji 与可见符号，移除控制/不可见字符并折叠空白',
    );
    const aiNames = match.seats.filter((s) => !s.isHuman).map((s) => s.name);
    assert.equal(aiNames.length, 6);
    const rosterNames = new Set(AI_ROSTER.map((r) => r.name));
    assert.ok(aiNames.every((name) => rosterNames.has(name)), '补位 AI 使用最终展示昵称');
    assert.equal(new Set(expectedSeatNames).size, 8, '真实与补位 AI 展示名均唯一');

    await advanceDrained(h, 20, 8);
    host.send({ type: 'leave', roomId: code, matchId: match.matchId });
    guest.send({ type: 'leave', roomId: code, matchId: match.matchId });
    await flush(4);
    await advanceDrained(h, 2, 8);
    await flush();
    await waitUntil(() => h.server.getRoom(code) === undefined);
    await h.close();
    await h.server.close();

    const files = await listGzFiles(dir);
    assert.equal(files.length, 1);
    const rel = path.relative(dir, files[0]);
    for (const name of expectedSeatNames) {
      assert.equal(rel.includes(name), false, '记录文件名/路径不得含昵称');
      assert.ok(logs.every((line) => !line.includes(name)), '运行日志不得含昵称');
    }
    const rec = await readGzJson(files[0]);
    assert.equal(rec.reason, 'abandoned');
    assert.ok(rec.seats.every((s) => s.aiControlled), '全员离房后席位均已转 AI');
    assert.deepEqual(rec.seatNames, expectedSeatNames, '离房转 AI 后仍保留开局展示名与 AI 补位名');
    assert.deepEqual(
      [...rec.seatNames!].sort(),
      [...expectedHumanNames, ...aiNames].sort(),
    );
    assertPrivacyWhitelist(
      rec,
      [code, match.matchId, host.playerId!, guest.playerId!, host.token!, guest.token!],
      expectedSeatNames,
    );
  } finally {
    console.log = originalLog;
    console.error = originalError;
    console.warn = originalWarn;
    await h.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('WS 早退与全员掉线删房记 abandoned；重复关闭不重记', async () => {
  const root = await makeTempDir();
  const dir1 = path.join(root, 'leave');
  const dir2 = path.join(root, 'disconnect');
  try {
    // 1) 所有真人主动离房 -> 删房 abandoned。
    const h1 = await createHarness({
      config: { balanceRecordDir: dir1 },
      layoutFactory: (seed) => testLayout({ seed }),
    });
    try {
      const [host, guest] = await openRoom(h1, ['早退甲', '早退乙']);
      const code = host.roomId!;
      await readyAll([host, guest]);
      await startToFull(h1, host, [host, guest]);
      const room = h1.server.getRoom(code)!;
      const match = room.match!;
      const m = match.matchId;
      assert.ok(host.full);
      const expectedNames = [...host.full.seats]
        .sort((a, b) => a.seat - b.seat)
        .map((s) => s.name);
      assert.deepEqual([...expectedNames].sort(), ['早退甲', '早退乙'].sort());
      await advanceDrained(h1, 80, 16);
      const completedBeforeLeave = match.tick + 1;
      host.send({ type: 'leave', roomId: code, matchId: m });
      guest.send({ type: 'leave', roomId: code, matchId: m });
      await flush(4);
      await advanceDrained(h1, 2, 16);
      await flush();
      assert.equal(h1.server.getRoom(code), undefined, '所有真人离开后删房');
      await h1.close();
      await h1.server.close();
      const files = await listGzFiles(dir1);
      assert.equal(files.length, 1);
      const rec = await readGzJson(files[0]);
      assert.equal(rec.reason, 'abandoned');
      assert.equal(rec.ticks, completedBeforeLeave);
      assert.ok(rec.seats.every((s) => s.rank === null));
      assert.ok(rec.seats.some((s) => s.aiControlled), '离房席位转为 AI 接管');
      assert.ok(rec.samples.at(-1)![0] <= Math.max(0, rec.ticks - 1));
      assert.deepEqual(rec.seatNames, expectedNames, '离房转 AI 后仍按席位保留开局原名');
      assertPrivacyWhitelist(rec, [code, m, host.token!, guest.token!], expectedNames);
    } finally {
      await h1.close();
    }

    // 2) 所有真人掉线：300 帧后 AI 接管并删房 -> abandoned。
    const h2 = await createHarness({
      config: { balanceRecordDir: dir2 },
      layoutFactory: (seed) => testLayout({ seed }),
    });
    try {
      const [host, guest] = await openRoom(h2, ['掉线甲', '掉线乙']);
      const code = host.roomId!;
      await readyAll([host, guest]);
      await startToFull(h2, host, [host, guest]);
      const room = h2.server.getRoom(code)!;
      const match = room.match!;
      const m = match.matchId;
      assert.ok(host.full);
      const expectedNames = [...host.full.seats]
        .sort((a, b) => a.seat - b.seat)
        .map((s) => s.name);
      assert.deepEqual([...expectedNames].sort(), ['掉线甲', '掉线乙'].sort());
      await advanceDrained(h2, 50, 16);
      host.ws.close();
      guest.ws.close();
      await waitUntil(() => room.humans.every((mem) => mem.conn === null));
      await advanceDrained(h2, 305, 16);
      await flush();
      assert.equal(h2.server.getRoom(code), undefined, '全员掉线超过重连窗口后删房');
      await h2.close();
      await h2.server.close();
      const files = await listGzFiles(dir2);
      assert.equal(files.length, 1);
      const rec = await readGzJson(files[0]);
      assert.equal(rec.reason, 'abandoned');
      assert.ok(rec.ticks > 50 && rec.ticks <= 50 + 305);
      assert.ok(rec.seatEvents.some((e) => e[2] === 1), '掉线事件');
      assert.ok(rec.seatEvents.some((e) => e[2] === 3), '超时 AI 接管事件');
      assert.ok(rec.seats.every((s) => s.human === true && s.rank === null));
      assert.ok(rec.seats.some((s) => s.aiControlled));
      assert.deepEqual(rec.seatNames, expectedNames, '掉线超时 AI 接管后仍按席位保留开局原名');
      assertPrivacyWhitelist(rec, [code, m, host.token!, guest.token!], expectedNames);
    } finally {
      await h2.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('大厅/倒计时不落盘；关闭记录开关无记录器且不调用 save；采集异常不影响对局主循环', async () => {
  const root = await makeTempDir();
  const dirLobby = path.join(root, 'lobby');
  const dirThrow = path.join(root, 'throw');
  try {
    // 大厅/倒计时中途停服：不记录。
    const hLobby = await createHarness({
      config: { balanceRecordDir: dirLobby },
      layoutFactory: (seed) => testLayout({ seed }),
    });
    try {
      const [host, guest] = await openRoom(hLobby, ['大厅甲', '大厅乙']);
      await readyAll([host, guest]);
      host.send({ type: 'start', roomId: host.roomId! });
      await host.waitFor((m) => m.type === 'roomState' && m.phase === 'countdown');
      const room = hLobby.server.getRoom(host.roomId!)!;
      assert.equal(room.balance, null, '倒计时阶段尚未开局不创建采集器');
      await hLobby.close();
      assert.equal((await listGzFiles(dirLobby)).length, 0, '大厅/倒计时关闭不产生记录');
    } finally {
      await hLobby.close();
    }

    // 关闭记录：无采集器，save 不被调用。
    const hOff = await createHarness({
      config: { balanceRecordDir: null },
      layoutFactory: (seed) => testLayout({ seed }),
    });
    try {
      const store = (hOff.server as unknown as { balanceStore: { enabled: boolean; save: (r: object) => void } }).balanceStore;
      assert.equal(store.enabled, false);
      let saveCalls = 0;
      const originalSave = store.save.bind(store);
      store.save = (r: object) => {
        saveCalls += 1;
        originalSave(r);
      };
      const [host, guest] = await openRoom(hOff, ['关闭甲', '关闭乙']);
      await readyAll([host, guest]);
      await startToFull(hOff, host, [host, guest]);
      const room = hOff.server.getRoom(host.roomId!)!;
      assert.equal(room.balance, null, '关闭记录时房间不创建采集器');
      await advanceDrained(hOff, 80, 16);
      assert.equal(room.match!.tick, 79);
      await hOff.close();
      await hOff.server.close();
      assert.equal(saveCalls, 0, '关闭记录时 save 从不调用');
    } finally {
      await hOff.close();
    }

    // 采集器抛异常：被服务端旁路隔离，对局继续推进、停服正常。
    const hThrow = await createHarness({
      config: { balanceRecordDir: dirThrow },
      layoutFactory: (seed) => testLayout({ seed }),
    });
    try {
      const [host, guest] = await openRoom(hThrow, ['异常甲', '异常乙']);
      await readyAll([host, guest]);
      await startToFull(hThrow, host, [host, guest]);
      const room = hThrow.server.getRoom(host.roomId!)!;
      const match = room.match!;
      await advanceDrained(hThrow, 3, 16);
      const tickBefore = match.tick;
      room.balance = {
        syncSeatState() {
          throw new Error('boom');
        },
        beforeStep() {
          throw new Error('boom');
        },
        afterStep() {
          throw new Error('boom');
        },
        beforePause() {
          throw new Error('boom');
        },
        afterPause() {
          throw new Error('boom');
        },
        recordPenalty() {
          throw new Error('boom');
        },
        finalize() {
          throw new Error('boom');
        },
      } as unknown as BalanceRecorder;
      const errors: string[] = [];
      const originalError = console.error;
      console.error = (...args: unknown[]) => {
        errors.push(args.map((a) => String(a)).join(' '));
      };
      try {
        await advanceDrained(hThrow, 10, 16);
        await flush();
        assert.equal(match.tick, tickBefore + 10, '采集异常不影响时钟/帧推进');
        assert.equal(host.deltas.length > 0, true, '客户端继续收到差量');
        await hThrow.close();
        await hThrow.server.close();
      } finally {
        console.error = originalError;
      }
      assert.equal((await listGzFiles(dirThrow)).length, 0, '采集器异常时不写出损坏记录');
      assert.ok(errors.length >= 1 && errors.length <= 3, '采集异常有按局限次告警');
      assert.ok(errors.every((line) => line.includes('balance record failed stage=')));
      assert.ok(errors.every((line) => !line.includes('boom')), '告警不含异常内容');
      assert.ok(errors.every((line) => !line.includes('异常甲') && !line.includes(host.roomId!)), '告警不含玩家/房间信息');
    } finally {
      await hThrow.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('WS 小游戏结算与惩罚道具：games/penalties 准确落盘且不含题面/选择/文本', async () => {
  const root = await makeTempDir();
  const dir = path.join(root, 'party');
  const h = await createHarness({
    config: { balanceRecordDir: dir },
    layoutFactory: (seed) => testLayout({ seed }),
  });
  try {
    const [host, guest] = await openRoom(h, ['小游戏甲', '小游戏乙']);
    const roomCode = host.roomId!;
    await readyAll([host, guest]);
    await startToFull(h, host, [host, guest]);
    const room = h.server.getRoom(roomCode)!;
    const match = room.match!;
    const seatA = match.seats.find((s) => s.playerId === host.playerId)!;
    const seatB = match.seats.find((s) => s.playerId === guest.playerId)!;
    place(match, seatA.index, 0, 0, { score: 1000, r: 2, shieldUntil: 0 });
    place(match, seatB.index, 12, 12, { score: 1000, r: 2, shieldUntil: 0 });
    const director = new PartyDirector(match, () => 0.76);
    room.party = director;

    const lastParty = (c: TestClient) => (c.messages.filter((m) => m.type === 'party') as PartyMessage[]).at(-1)!;
    const envelope = { type: 'partyAction', protocolVersion: PROTOCOL_VERSION, matchId: match.matchId, roomId: roomCode } as const;

    // 惩罚道具：宿主拾取并指向对手。
    director['markers'] = [{ kind: 'penalty', id: 'pen', x: 0, z: 0, expiresTick: 20 }];
    await advanceDrained(h, 1, 1);
    await host.waitFor((m) => m.type === 'party' && !!m.state.offer);
    await flush();
    const offer = lastParty(host).state.offer!;
    assert.deepEqual(offer.targets, [guest.playerId]);
    host.send({ ...envelope, action: { type: 'target', id: offer.id, target: guest.playerId } });
    await flush(4);
    assert.equal(match.penaltyState().effect?.kind, offer.kind);
    const penaltyTick = match.tick;

    // 小游戏：强制 G09，双方出不同拳，截止后转分。
    director['markers'] = [{ kind: 'game', id: 'gm', x: 0, z: 0, expiresTick: 20 }];
    await advanceDrained(h, 1, 1);
    await host.waitFor((m) => m.type === 'party' && !!m.state.game);
    await flush();
    const game = lastParty(host).state.game!;
    assert.equal(game.game, 'G09');
    const gameTick = match.tick;
    h.advance(game.openMs - h.clock.now() + 50);
    await flush();
    host.send({ ...envelope, action: { type: 'answer', id: game.id, choice: 'rock' } });
    guest.send({ ...envelope, action: { type: 'answer', id: game.id, choice: 'scissors' } });
    await flush(4);
    h.advance(game.deadlineMs - h.clock.now() + 50);
    await host.waitFor((m) => m.type === 'party' && !!m.state.game?.results);
    await flush();
    assert.deepEqual(match.seats.slice(0, 2).map((s) => s.score).sort((a, b) => a - b), [985, 1015]);
    h.advance(game.closeMs - h.clock.now() + 100);
    await flush();
    assert.equal(director.paused, false);

    await h.close();
    await h.server.close();
    const files = await listGzFiles(dir);
    assert.equal(files.length, 1);
    const rec = await readGzJson(files[0]);
    assert.equal(rec.reason, 'shutdown');
    assert.equal(rec.penalties.length, 1);
    assert.deepEqual(rec.penalties[0], [penaltyTick, seatB.index, seatA.index, 6]);
    assert.equal(rec.games.length, 1);
    const expectedDeltas = [0, 0];
    expectedDeltas[seatA.index] = 15;
    expectedDeltas[seatB.index] = -15;
    assert.deepEqual(rec.games[0], [gameTick, 'G09', expectedDeltas, 0]);
    assert.equal(rec.seats.find((s) => s.seat === seatA.index)!.score, 1015);
    assert.equal(rec.seats.find((s) => s.seat === seatB.index)!.score, 985);
    const json = JSON.stringify(rec);
    for (const text of ['猜拳擂台', '石头', '剪刀', '布', 'rock', 'scissors', 'paper', game.question.title, game.question.prompt]) {
      assert.equal(json.includes(text), false, `不得包含题面/选择文本: ${text}`);
    }
    assertPrivacyWhitelist(rec, [roomCode, match.matchId, host.playerId!, guest.playerId!, host.token!, guest.token!]);
  } finally {
    await h.close();
    await rm(root, { recursive: true, force: true });
  }
});
