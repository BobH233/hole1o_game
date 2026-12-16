// 对局记录平衡分析 CLI 回归：已知指标、分组、乱序容错、坏文件/未支持版本、未完局与 AI 席位区分。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { analyzeBalanceDir, formatReportText, parseCliArgs } from '../src/analyzeBalance';
import { buildBalanceRules } from '../src/balanceRecord';

const FLAG_ALIVE = 1;
const FLAG_AI = 2;
const FLAG_OFFLINE = 4;

function assertClose(actual: number | null, expected: number, eps = 1e-9): void {
  assert.ok(actual !== null, `expected ${expected}, got null`);
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${expected}, got ${actual}`);
}

function seat(partial: {
  human: boolean;
  score: number;
  rank: number | null;
  capTick?: number | null;
  towerEats?: number;
  buildingEats?: number;
  kills?: number;
  deaths?: number;
}): Record<string, unknown> {
  return {
    human: partial.human,
    score: partial.score,
    rank: partial.rank,
    kills: partial.kills ?? 0,
    deaths: partial.deaths ?? 0,
    capTick: partial.capTick ?? null,
    towerEats: partial.towerEats ?? 0,
    buildingEats: partial.buildingEats ?? 0,
  };
}

function sample(
  tick: number,
  seatIndex: number,
  r100: number,
  score: number,
  flags: number,
  edibleBuildings: number,
): unknown[] {
  return [tick, seatIndex, 100, 200, r100, score, flags, edibleBuildings, 'optional-extra'];
}

function writeGz(root: string, relativePath: string, content: unknown): number {
  const target = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const gz = content instanceof Buffer ? zlib.gzipSync(content) : zlib.gzipSync(JSON.stringify(content));
  fs.writeFileSync(target, gz);
  return gz.length;
}

function makeFinishedA1(): Record<string, unknown> {
  const a1Samples = [
    // 乱序样本；最后30秒从 2400 - 30*20 = 1800 起。
    // 2320 在 seat1 于 2300 被吞之后：击杀后的离线不应反过来排除已完成的人类再被吞。
    sample(2320, 0, 400, 480, 0, 4),
    sample(2320, 1, 320, 300, FLAG_ALIVE | FLAG_OFFLINE, 0),
    sample(2320, 2, 180, 100, FLAG_ALIVE | FLAG_AI, 0),

    sample(2400, 0, 545, 500, FLAG_ALIVE, 1),
    sample(2400, 1, 320, 300, FLAG_ALIVE, 0),
    sample(2400, 2, 180, 100, FLAG_ALIVE | FLAG_AI, 1),

    sample(1900, 0, 400, 400, 0, 5),
    sample(1900, 1, 310, 280, FLAG_ALIVE | FLAG_AI, 0),
    sample(1900, 2, 180, 100, FLAG_ALIVE | FLAG_AI, 0),

    sample(1820, 2, 180, 100, FLAG_ALIVE | FLAG_AI, 0),
    sample(1820, 0, 400, 460, FLAG_ALIVE, 0),
    sample(1820, 1, 310, 260, FLAG_ALIVE, 0),

    sample(1800, 1, 300, 250, FLAG_ALIVE, 0),
    sample(1800, 2, 180, 100, FLAG_ALIVE | FLAG_AI, 0),
    sample(1800, 0, 420, 450, FLAG_ALIVE, 1),

    sample(1920, 2, 180, 100, FLAG_ALIVE | FLAG_AI, 2),
    sample(1920, 0, 430, 480, FLAG_ALIVE, 2),
    sample(1920, 1, 310, 280, FLAG_ALIVE, 0),

    sample(1860, 2, 180, 100, FLAG_ALIVE | FLAG_AI, 0),
    sample(1860, 0, 410, 465, FLAG_ALIVE, 1),
    sample(1860, 1, 305, 255, FLAG_ALIVE | FLAG_OFFLINE, 0),

    // 复活观察窗内 AI 接管 / 离线样本（均在最后30秒之前）。
    sample(1360, 0, 260, 250, FLAG_ALIVE, 1),
    sample(1360, 1, 240, 300, FLAG_ALIVE | FLAG_AI, 1),
    sample(1360, 2, 170, 100, FLAG_ALIVE | FLAG_AI, 1),
    sample(1560, 0, 280, 320, FLAG_ALIVE, 1),
    sample(1560, 1, 240, 300, FLAG_ALIVE | FLAG_OFFLINE, 1),
    sample(1560, 2, 170, 100, FLAG_ALIVE | FLAG_AI, 1),

    // 50% 检查点（tick 1200）与开局样本；tick1200 太早，不计入最后30秒。
    sample(1200, 1, 220, 300, FLAG_ALIVE, 1),
    sample(1200, 2, 160, 100, FLAG_ALIVE | FLAG_AI, 1),
    sample(1200, 0, 210, 200, FLAG_ALIVE, 0),
    sample(0, 0, 92, 0, FLAG_ALIVE, 2),
    sample(0, 1, 92, 0, FLAG_ALIVE, 1),
    sample(0, 2, 92, 0, FLAG_ALIVE | FLAG_AI, 5),
  ];

  return {
    v: 1,
    startedAt: 1765800000000,
    reason: 'finished',
    ticks: 2400,
    hz: 20,
    seed: 123,
    rules: 'rules-v1',
    seats: [
      seat({ human: true, score: 500, rank: 1, kills: 1, deaths: 1, capTick: 1000, towerEats: 2, buildingEats: 5 }),
      seat({ human: true, score: 300, rank: 2, kills: 0, deaths: 2, capTick: null, towerEats: 0, buildingEats: 2 }),
      seat({ human: false, score: 100, rank: 3, kills: 1, deaths: 0, capTick: 500, towerEats: 1, buildingEats: 1 }),
    ],
    samples: a1Samples,
    kills: [
      [1400, 0, 1, 200, 120],
      [500, 1, 0, 150, 100],
      [1740, 1, 0, 150, 100],
      [2140, 1, 0, 150, 100],
      [2300, 0, 1, 300, 110],
      [360, 0, 2, 150, 100],
    ],
    respawns: [
      [2300, 1, 2340], // 结束前不足完整 5s 观察窗
      [400, 0, 440.5], // shieldUntil 可为 0.1 帧精度；[440.5,540.5) 内 500 再被吞
      [800, 1, 840], // [840,940) 内无死亡
      [1300, 1, 1340], // 1360 样本为 AI 控制，排除
      [1500, 1, 1540], // 1560 样本离线，排除
      [1700, 0, 1740], // 1740 恰在窗口左端（含），计入再被吞
      [2000, 0, 2040], // 2140 恰在窗口右端（不含），不计再被吞
      [2200, 1, 2240], // [2240,2340) 内 2300 再被吞；2320 的离线发生在被吞之后，不排除
      [300, 2, 340], // AI 席位，非真人
    ],
    games: [
      [1200, 'G01', [-5, 5, 0]],
      [700, 'G01', [10, -10, 0]],
      [300, 'G02', [0, 20, -20]],
    ],
  };
}

function makeAbandonedSameGroup(): Record<string, unknown> {
  return {
    v: 1,
    startedAt: 1765800100000,
    reason: 'abandoned',
    ticks: 800,
    hz: 20,
    seed: 124,
    rules: 'rules-v1',
    seats: [
      seat({ human: true, score: 9999, rank: null, capTick: 100, towerEats: 99, buildingEats: 99 }),
      seat({ human: true, score: 1, rank: null, capTick: null, towerEats: 99 }),
      seat({ human: false, score: 0, rank: null, capTick: 50, towerEats: 99 }),
    ],
    samples: [
      sample(700, 0, 545, 9999, FLAG_ALIVE, 0),
      sample(700, 1, 545, 9999, FLAG_ALIVE, 0),
      sample(700, 2, 545, 9999, FLAG_ALIVE | FLAG_AI, 0),
    ],
    kills: [[100, 0, 1, 200, 100]],
    respawns: [[100, 1, 140]],
    games: [[200, 'G01', [100, -100, 0]]],
  };
}

function makeShutdownSameGroup(): Record<string, unknown> {
  return {
    v: 1,
    startedAt: 1765800200000,
    reason: 'shutdown',
    ticks: 100,
    hz: 20,
    seed: 125,
    rules: 'rules-v1',
    seats: [
      seat({ human: true, score: 0, rank: null, capTick: 50, towerEats: 5 }),
      seat({ human: true, score: 0, rank: null, capTick: null }),
      seat({ human: false, score: 0, rank: null, capTick: null }),
    ],
    samples: [],
    kills: [],
    respawns: [],
    games: [],
  };
}

function makeFinishedB1(): Record<string, unknown> {
  return {
    v: 1,
    startedAt: 1765800300000,
    reason: 'finished',
    ticks: 1200,
    hz: 20,
    seed: 201,
    rules: { a: 1, b: 2 },
    seats: [
      seat({ human: true, score: 100, rank: 1, capTick: null }),
      seat({ human: true, score: 50, rank: 2, capTick: 600 }),
    ],
    samples: [
      sample(1200, 1, 200, 50, FLAG_ALIVE, 2),
      sample(1200, 0, 300, 100, FLAG_ALIVE, 0),
      sample(600, 1, 180, 40, FLAG_ALIVE, 2),
      sample(600, 0, 260, 50, FLAG_ALIVE, 0),
      sample(0, 0, 92, 0, FLAG_ALIVE, 1),
      sample(0, 1, 92, 0, FLAG_ALIVE, 1),
    ],
    kills: [],
    respawns: [],
    games: [[100, 'G09', [10, -10]]],
  };
}

function makeShutdownB2(): Record<string, unknown> {
  return {
    v: 1,
    startedAt: 1765800400000,
    reason: 'shutdown',
    ticks: 0,
    hz: 20,
    seed: 202,
    rules: { b: 2, a: 1 }, // 键顺序不同，应归入同一规则分组
    seats: [
      seat({ human: true, score: 0, rank: null }),
      seat({ human: true, score: 0, rank: null }),
    ],
    samples: [],
    kills: [],
    respawns: [],
    games: [],
  };
}

test('平衡分析 CLI：已知指标、分组、乱序、坏数据、未完局与 AI 区分', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-balance-analyze-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const sizeA1 = writeGz(root, '2026-12-15/a1.json.gz', makeFinishedA1());
  const sizeAbandoned = writeGz(root, '2026-12-15/abandoned.json.gz', makeAbandonedSameGroup());
  const sizeShutdownA = writeGz(root, '2026-12-15/shutdown.json.gz', makeShutdownSameGroup());
  const sizeB1 = writeGz(root, '2026-12-16/nested/b1.json.gz', makeFinishedB1());
  const sizeB2 = writeGz(root, '2026-12-16/nested/b2.json.gz', makeShutdownB2());

  writeGz(root, '2026-12-16/bad/bad-gzip.json.gz', Buffer.from('not a gzip file'));
  writeGz(root, '2026-12-16/bad/bad-json.json.gz', Buffer.from('{"v":1,'));
  writeGz(root, '2026-12-16/bad/unsupported.json.gz', { v: 2, reason: 'finished' });
  writeGz(root, '2026-12-16/bad/invalid-schema.json.gz', {
    v: 1,
    startedAt: 1,
    reason: 'finished',
    ticks: 100,
    hz: 20,
    seed: 1,
    rules: 'x',
    seats: [],
    samples: [],
    kills: [],
    respawns: [],
    games: [],
  });
  fs.mkdirSync(path.join(root, '2026-12-17-empty'), { recursive: true });
  fs.writeFileSync(path.join(root, 'ignored.json'), '{}');

  const report = analyzeBalanceDir(root);
  assert.equal(report.files.scanned, 9);
  assert.equal(report.files.valid, 5);
  assert.equal(report.files.invalid, 3);
  assert.equal(report.files.unsupportedVersion, 1);
  assert.equal(report.files.compressedBytes.n, 5);
  assert.equal(report.files.compressedBytes.total, sizeA1 + sizeAbandoned + sizeShutdownA + sizeB1 + sizeB2);

  assert.deepEqual(report.totals, { games: 5, finished: 2, abandoned: 1, shutdown: 2, interrupted: 3 });
  assert.equal(report.groups.length, 2);

  const groupA = report.groups.find((g) => g.rules === 'rules-v1');
  assert.ok(groupA);
  assert.equal(groupA.humans, 2);
  assert.equal(groupA.ai, 1);
  assert.deepEqual(groupA.games, { total: 3, finished: 1, abandoned: 1, shutdown: 1, interrupted: 2 });
  assert.equal(groupA.compressedBytes.n, 3);
  assert.equal(groupA.compressedBytes.total, sizeA1 + sizeAbandoned + sizeShutdownA);

  // 真人封顶：AI 的 capTick 不计入；未封顶单独计数且不进入封顶时间分布。
  assert.equal(groupA.finishedHumanCap.seats, 2);
  assert.equal(groupA.finishedHumanCap.capped, 1);
  assert.equal(groupA.finishedHumanCap.uncapped, 1);
  assertClose(groupA.finishedHumanCap.capRate, 0.5);
  assert.equal(groupA.finishedHumanCap.gamesWithAnyCap, 1);
  assert.equal(groupA.finishedHumanCap.cappedSeconds.n, 1);
  assertClose(groupA.finishedHumanCap.cappedSeconds.mean, 50);
  assertClose(groupA.finishedHumanCap.cappedSeconds.max, 50);

  // 分组按原始 human 席位；中途被 AI 接管的原真人仍计入原真人数，但单独给出接管口径。
  assert.deepEqual(groupA.originalHumanTakeover, {
    scope: 'finished',
    originalHumanSeats: 2,
    aiControlledObserved: 1,
    offlineObserved: 1,
    noAiObserved: 1,
  });

  // 领先者：50% 处 seat1 领先但最终胜者 seat0；最后30秒起点 seat0 领先并获胜。
  assert.equal(groupA.leaderWin.mid.eligible, 1);
  assert.equal(groupA.leaderWin.mid.wins, 0);
  assertClose(groupA.leaderWin.mid.rate, 0);
  assert.equal(groupA.leaderWin.last30Start.eligible, 1);
  assert.equal(groupA.leaderWin.last30Start.wins, 1);
  assertClose(groupA.leaderWin.last30Start.rate, 1);

  // 复活保护结束后 5s 窗口 [shieldUntil, shieldUntil+5*hz)：
  // 左端含（1740 计入）、右端不含（2140 不计入），被吞后发生的离线不排除已成立事件。
  assert.equal(groupA.respawnRecatch.total, 9);
  assert.equal(groupA.respawnRecatch.human, 8);
  assert.equal(groupA.respawnRecatch.eligible, 5);
  assert.equal(groupA.respawnRecatch.recaught, 3);
  assertClose(groupA.respawnRecatch.rate, 0.6);
  assert.deepEqual(groupA.respawnRecatch.excluded, {
    nonHuman: 1,
    insufficientWindow: 1,
    aiControlled: 1,
    offline: 1,
    anomalous: 0,
  });

  // 最后30秒：9 个活跃真人采样中 5 个无可见活楼；AI/死亡/离线/太早样本均排除。
  assert.equal(groupA.last30NoEdibleBuilding.samples, 9);
  assert.equal(groupA.last30NoEdibleBuilding.zeroEdibleSamples, 5);
  assertClose(groupA.last30NoEdibleBuilding.rate, 5 / 9);
  assert.equal(groupA.last30NoEdibleBuilding.gamesWithSamples, 1);

  // 高塔吞食按真人/AI席位分别汇总，不含中断局。
  assert.deepEqual(groupA.towerEats.human, {
    seats: 2,
    total: 2,
    perSeatMean: 1,
    seatsWithAny: 1,
    anyRate: 0.5,
  });
  assert.deepEqual(groupA.towerEats.ai, {
    seats: 1,
    total: 1,
    perSeatMean: 1,
    seatsWithAny: 1,
    anyRate: 1,
  });

  // 小游戏频次与分数流动（乱序 games 不影响结果）。
  assert.equal(groupA.minigames.events, 3);
  assert.equal(groupA.minigames.gamesWithEvents, 1);
  assertClose(groupA.minigames.perFinishedGame, 3);
  assertClose(groupA.minigames.perFinishedMinute, 1.5);
  assert.equal(groupA.minigames.totalAbsScoreFlow, 70);
  assertClose(groupA.minigames.meanAbsScoreFlowPerEvent, 70 / 3);
  assert.equal(groupA.minigames.totalPositiveScoreFlow, 35);
  assert.equal(groupA.minigames.netDeltaSum, 0);
  assert.equal(groupA.minigames.maxSingleDelta, 20);
  assert.equal(groupA.minigames.nonzeroParticipantDeltas, 6);
  assert.deepEqual(groupA.minigames.byGame, [
    { id: 'G01', events: 2, totalAbsScoreFlow: 30, meanAbsScoreFlowPerEvent: 15 },
    { id: 'G02', events: 1, totalAbsScoreFlow: 40, meanAbsScoreFlowPerEvent: 40 },
  ]);

  // 规则对象按键稳定排序后合并分组；2 真人 0 AI 与 2 真人 1 AI 分开。
  const groupB = report.groups.find((g) => g.rules === '{"a":1,"b":2}');
  assert.ok(groupB);
  assert.equal(groupB.humans, 2);
  assert.equal(groupB.ai, 0);
  assert.deepEqual(groupB.games, { total: 2, finished: 1, abandoned: 0, shutdown: 1, interrupted: 1 });
  assert.equal(groupB.compressedBytes.n, 2);
  assert.equal(groupB.compressedBytes.total, sizeB1 + sizeB2);
  assert.equal(groupB.finishedHumanCap.seats, 2);
  assert.equal(groupB.finishedHumanCap.capped, 1);
  assert.equal(groupB.finishedHumanCap.uncapped, 1);
  assertClose(groupB.finishedHumanCap.cappedSeconds.mean, 30);
  assert.deepEqual(groupB.originalHumanTakeover, {
    scope: 'finished',
    originalHumanSeats: 2,
    aiControlledObserved: 0,
    offlineObserved: 0,
    noAiObserved: 2,
  });
  assertClose(groupB.leaderWin.mid.rate, 1);
  assertClose(groupB.leaderWin.last30Start.rate, 1);
  assert.equal(groupB.respawnRecatch.eligible, 0);
  assert.equal(groupB.respawnRecatch.rate, null);
  assert.equal(groupB.last30NoEdibleBuilding.samples, 4);
  assert.equal(groupB.last30NoEdibleBuilding.zeroEdibleSamples, 2);
  assertClose(groupB.last30NoEdibleBuilding.rate, 0.5);
  assert.equal(groupB.towerEats.human.seats, 2);
  assert.equal(groupB.towerEats.human.total, 0);
  assert.equal(groupB.towerEats.ai.seats, 0);
  assert.equal(groupB.towerEats.ai.perSeatMean, null);
  assert.equal(groupB.minigames.events, 1);
  assert.equal(groupB.minigames.totalAbsScoreFlow, 20);
  assertClose(groupB.minigames.perFinishedMinute, 1);

  const text = formatReportText(report);
  assert.match(text, /复活保护结束后5秒内再被吞: 3\/5 = 60\.0%/);
  assert.match(text, /最后30秒活人无可吃楼采样/);
  assert.match(text, /未封顶 1/);
  assert.match(text, /含中途 AI 接管，仍计入原真人/);
  assert.match(text, /观测到 AI 接管 1/);
});


function makeSeatEventRespawnRecord(): Record<string, unknown> {
  return {
    v: 1,
    startedAt: 1765800500000,
    reason: 'finished',
    ticks: 2400,
    hz: 20,
    seed: 301,
    rules: 'rules-seat-events',
    seats: [
      seat({ human: true, score: 400, rank: 1 }),
      seat({ human: true, score: 300, rank: 2 }),
      seat({ human: true, score: 200, rank: 3 }),
      seat({ human: true, score: 100, rank: 4 }),
    ],
    samples: [
      sample(460, 0, 200, 150, FLAG_ALIVE, 2),
      sample(520, 0, 210, 160, FLAG_ALIVE, 2),
      sample(160, 1, 180, 120, FLAG_ALIVE, 2),
      sample(780, 2, 190, 130, FLAG_ALIVE, 2),
      sample(1100, 3, 170, 110, FLAG_ALIVE, 2),
    ],
    kills: [
      [500, 1, 0, 200, 120],
      [200, 0, 1, 200, 120],
      [800, 0, 2, 200, 120],
    ],
    respawns: [
      [400, 0, 440], // 470 掉线、490 重连均在两次采样之间且早于 500 再被吞：离线排除
      [100, 1, 140], // 180 主动离房 AI 接管早于 200 再被吞：AI 控制排除
      [700, 2, 740], // 800 再被吞；850/870 的掉线与接管发生在击杀之后，不反向排除
      [1000, 3, 1040], // 无再被吞；1140 恰在观察窗右端（不含），不排除
    ],
    games: [],
    // 故意乱序，分析端应先按 tick 排序；码值为 1 掉线 / 2 重连 / 3/4 AI 接管。
    // [800,2,1] 与击杀帧同 tick：事件 tick 是最后已完成帧，变化从下一帧生效，属于击杀之后，不排除。
    seatEvents: [
      [850, 2, 1],
      [870, 2, 3],
      [800, 2, 1],
      [490, 0, 2],
      [470, 0, 1],
      [1140, 3, 4],
      [180, 1, 4],
    ],
  };
}

test('复活统计结合 seatEvents 排除采样间短时掉线/接管，击杀后事件不反向排除', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-balance-seat-events-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeGz(root, '2026-12-15/seat-events.json.gz', makeSeatEventRespawnRecord());

  const report = analyzeBalanceDir(root);
  assert.equal(report.files.valid, 1);
  const group = report.groups.find((g) => g.rules === 'rules-seat-events');
  assert.ok(group);
  assert.equal(group.respawnRecatch.total, 4);
  assert.equal(group.respawnRecatch.human, 4);
  assert.equal(group.respawnRecatch.eligible, 2);
  assert.equal(group.respawnRecatch.recaught, 1);
  assertClose(group.respawnRecatch.rate, 0.5);
  assert.deepEqual(group.respawnRecatch.excluded, {
    nonHuman: 0,
    insufficientWindow: 0,
    aiControlled: 1,
    offline: 1,
    anomalous: 0,
  });
});

test('rules 含地图版本与小游戏投放规则后按完整指纹分组，旧 v1 无 seatEvents 仍可分析', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-balance-rules-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const base = JSON.parse(JSON.stringify(buildBalanceRules())) as Record<string, unknown>;
  const changedMap = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
  changedMap.mapVersion = (changedMap.mapVersion as number) + 1;
  const changedParty = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
  (changedParty.party as { gameSlots: number[][] }).gameSlots[0][0] += 1;

  const makeRecord = (rules: unknown, withSeatEvents: boolean): Record<string, unknown> => ({
    v: 1,
    startedAt: 1765800600000,
    reason: 'shutdown',
    ticks: 120,
    hz: 20,
    seed: 401,
    rules,
    seats: [
      seat({ human: true, score: 0, rank: null }),
      seat({ human: true, score: 0, rank: null }),
    ],
    samples: [],
    kills: [],
    respawns: [],
    games: [],
    ...(withSeatEvents ? { seatEvents: [] } : {}),
  });

  writeGz(root, '2026-12-15/new-base.json.gz', makeRecord(base, true));
  writeGz(root, '2026-12-15/new-map.json.gz', makeRecord(changedMap, true));
  writeGz(root, '2026-12-15/new-party.json.gz', makeRecord(changedParty, true));
  writeGz(root, '2026-12-15/old-v1.json.gz', makeRecord({ version: 1, tickRate: 20 }, false));

  const report = analyzeBalanceDir(root);
  assert.equal(report.files.valid, 4);
  assert.equal(report.groups.length, 4, '完整 rules 指纹不同必须分组，旧 v1 规则仍单独成组');
  assert.equal(new Set(report.groups.map((g) => g.rules)).size, 4);
  assert.ok(report.groups.some((g) => g.rules === '{"tickRate":20,"version":1}'));
  assert.equal(report.groups.every((g) => g.humans === 2 && g.ai === 0), true);
});

test('seatNames 可选：新版字符串数组校验、不参与分组也不进入 CLI 文本/JSON，旧版缺字段照常分析', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-balance-seat-names-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const names = ['中文😀甲', 'Ｂｅｔａ🍵乙'];
  writeGz(root, '2026-12-15/with-names.json.gz', {
    ...makeFinishedB1(),
    startedAt: 1765800700000,
    seatNames: names,
  });
  writeGz(root, '2026-12-15/legacy-no-names.json.gz', {
    ...makeFinishedB1(),
    startedAt: 1765800700001,
  });
  writeGz(root, '2026-12-15/bad-length.json.gz', {
    ...makeFinishedB1(),
    startedAt: 1765800700002,
    seatNames: ['只给一个'],
  });
  writeGz(root, '2026-12-15/bad-type.json.gz', {
    ...makeFinishedB1(),
    startedAt: 1765800700003,
    seatNames: ['甲', 2],
  });

  const report = analyzeBalanceDir(root);
  assert.equal(report.files.scanned, 4);
  assert.equal(report.files.valid, 2);
  assert.equal(report.files.invalid, 2);
  assert.equal(report.files.unsupportedVersion, 0);
  assert.equal(report.groups.length, 1, '昵称不作为分组键，含与不含 seatNames 的旧新记录同组');
  assert.equal(report.groups[0].humans, 2);
  assert.equal(report.groups[0].ai, 0);
  assert.equal(report.groups[0].games.total, 2);
  assert.equal(report.groups[0].games.finished, 2);

  const json = JSON.stringify(report);
  const text = formatReportText(report);
  for (const name of names) {
    assert.equal(json.includes(name), false, `JSON 聚合输出不得暴露昵称: ${name}`);
    assert.equal(text.includes(name), false, `文本报告不得暴露昵称: ${name}`);
  }

  const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  for (const extraArgs of [['--json'], []]) {
    const res = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'src/analyzeBalance.ts', '--dir', root, ...extraArgs],
      { cwd: serverDir, encoding: 'utf8' },
    );
    assert.equal(res.status, 0, res.stderr);
    for (const name of names) {
      assert.equal(res.stdout.includes(name), false, `CLI 输出不得暴露昵称: ${name}`);
      assert.equal(res.stderr.includes(name), false, `CLI 错误输出不得暴露昵称: ${name}`);
    }
  }
});

test('平衡分析：空目录与仅空日期目录不报错', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-balance-empty-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '2026-12-15'), { recursive: true });
  fs.mkdirSync(path.join(root, '2026-12-16', 'nested'), { recursive: true });

  const report = analyzeBalanceDir(root);
  assert.equal(report.files.scanned, 0);
  assert.equal(report.files.valid, 0);
  assert.equal(report.files.invalid, 0);
  assert.equal(report.files.unsupportedVersion, 0);
  assert.equal(report.files.compressedBytes.total, 0);
  assert.equal(report.files.compressedBytes.mean, null);
  assert.deepEqual(report.totals, { games: 0, finished: 0, abandoned: 0, shutdown: 0, interrupted: 0 });
  assert.deepEqual(report.groups, []);
  assert.match(formatReportText(report), /没有可分析的有效对局记录/);
});

test('平衡分析 CLI 参数与子进程 --json/--dir 输出', (t) => {
  assert.throws(() => parseCliArgs([]), /--dir/);
  assert.throws(() => parseCliArgs(['--bogus']), /未知参数/);
  assert.deepEqual(parseCliArgs(['--dir', 'x', '--json']), { dir: 'x', json: true, help: false });
  assert.deepEqual(parseCliArgs(['--dir=y']), { dir: 'y', json: false, help: false });

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-balance-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeGz(root, '2026-12-15/one.json.gz', makeFinishedB1());
  writeGz(root, '2026-12-15/unsupported.json.gz', { v: 99 });

  const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'src/analyzeBalance.ts', '--dir', root, '--json'],
    { cwd: serverDir, encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.files.scanned, 2);
  assert.equal(parsed.files.valid, 1);
  assert.equal(parsed.files.unsupportedVersion, 1);
  assert.equal(parsed.groups.length, 1);

  const missingDir = spawnSync(process.execPath, ['--import', 'tsx', 'src/analyzeBalance.ts'], {
    cwd: serverDir,
    encoding: 'utf8',
  });
  assert.notEqual(missingDir.status, 0);
  assert.match(missingDir.stderr, /--dir/);
});
