// 只读离线平衡分析 CLI：递归读取服务器对局记录 *.json.gz，按规则版本与席位构成分组输出指标。
// 不访问服务、不写文件、不引入额外依赖；每次只解压并分析一局。
// 可选顶层 seatNames 仅做契约校验，不进入报告、文本/JSON 输出，也不参与分组。
//
// 用法（server 目录下）：
//   node --import tsx src/analyzeBalance.ts --dir <记录目录> [--json]

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const RECORD_VERSION = 1;
const RESPAWN_WINDOW_SECONDS = 5;
const LAST_WINDOW_SECONDS = 30;
const LOW_SAMPLE_N = 20;

const FLAG_ALIVE = 1;
const FLAG_AI = 2;
const FLAG_OFFLINE = 4;

const SEAT_EVENT_DISCONNECT = 1;
const SEAT_EVENT_RECONNECT = 2;
const SEAT_EVENT_TAKEOVER_TIMEOUT = 3;
const SEAT_EVENT_TAKEOVER_LEAVE = 4;

type Reason = 'finished' | 'abandoned' | 'shutdown';
type SampleRow = [number, number, number, number, number, number, number, number, ...unknown[]];
type KillRow = [number, number, number, number, number, ...unknown[]];
type RespawnRow = [number, number, number, ...unknown[]];
type MiniGameRow = [number, string, number[], ...unknown[]];
type SeatEventRow = [number, number, number, ...unknown[]];

interface SeatRecord {
  human: boolean;
  score: number;
  rank: number | null;
  kills: number;
  deaths: number;
  capTick: number | null;
  towerEats: number;
  buildingEats: number;
  /** 来自采集端扩展字段（若存在）的接管/离线记录，用于席位口径统计。 */
  recordedAiControlled: boolean;
  recordedOffline: boolean;
}

interface GameRecord {
  v: 1;
  startedAt: number;
  reason: Reason;
  ticks: number;
  hz: number;
  seed: number;
  rules: unknown;
  seats: SeatRecord[];
  samples: SampleRow[];
  kills: KillRow[];
  respawns: RespawnRow[];
  games: MiniGameRow[];
  seatEvents: SeatEventRow[];
}

interface ParsedSample {
  tick: number;
  seat: number;
  score: number;
  flags: number;
  edibleBuildings: number;
}

interface NumericSummary {
  n: number;
  mean: number | null;
  min: number | null;
  p50: number | null;
  p90: number | null;
  max: number | null;
}

interface SizeSummary {
  n: number;
  total: number;
  mean: number | null;
  min: number | null;
  max: number | null;
}

interface LeaderBucket {
  eligible: number;
  wins: number;
  ties: number;
  missingSamples: number;
  noWinner: number;
}

interface RespawnAccumulator {
  total: number;
  nonHuman: number;
  insufficientWindow: number;
  aiControlled: number;
  offline: number;
  anomalous: number;
  eligible: number;
  recaught: number;
}

interface GroupAccumulator {
  rules: string;
  humans: number;
  ai: number;
  finished: number;
  abandoned: number;
  shutdown: number;
  sizes: number[];
  humanSeats: number;
  humanCapped: number;
  humanUncapped: number;
  humanAiObserved: number;
  humanOfflineObserved: number;
  cappedSeconds: number[];
  gamesWithAnyCap: number;
  leaderMid: LeaderBucket;
  leaderLast30Start: LeaderBucket;
  respawns: RespawnAccumulator;
  last30Samples: number;
  last30Zero: number;
  last30GamesWithSamples: number;
  towerHumanSeats: number;
  towerHumanTotal: number;
  towerHumanAny: number;
  towerAiSeats: number;
  towerAiTotal: number;
  towerAiAny: number;
  finishedSeconds: number;
  minigameEvents: number;
  minigameGamesWithEvents: number;
  minigameByGame: Map<string, { events: number; absFlow: number }>;
  minigameAbsFlow: number;
  minigamePositiveFlow: number;
  minigameNetSum: number;
  minigameMaxSingleDelta: number;
  minigameNonzeroDeltas: number;
}

export interface BalanceReport {
  dir: string;
  files: {
    scanned: number;
    valid: number;
    invalid: number;
    unsupportedVersion: number;
    compressedBytes: SizeSummary;
  };
  totals: {
    games: number;
    finished: number;
    abandoned: number;
    shutdown: number;
    interrupted: number;
  };
  groups: Array<{
    rules: string;
    humans: number;
    ai: number;
    games: {
      total: number;
      finished: number;
      abandoned: number;
      shutdown: number;
      interrupted: number;
    };
    compressedBytes: SizeSummary;
    finishedHumanCap: {
      seats: number;
      capped: number;
      uncapped: number;
      capRate: number | null;
      gamesWithAnyCap: number;
      cappedSeconds: NumericSummary;
    };
    originalHumanTakeover: {
      scope: 'finished';
      originalHumanSeats: number;
      aiControlledObserved: number;
      offlineObserved: number;
      noAiObserved: number;
    };
    leaderWin: {
      mid: LeaderStats;
      last30Start: LeaderStats;
    };
    respawnRecatch: {
      total: number;
      human: number;
      eligible: number;
      recaught: number;
      rate: number | null;
      excluded: {
        nonHuman: number;
        insufficientWindow: number;
        aiControlled: number;
        offline: number;
        anomalous: number;
      };
    };
    last30NoEdibleBuilding: {
      samples: number;
      zeroEdibleSamples: number;
      rate: number | null;
      gamesWithSamples: number;
    };
    towerEats: {
      human: SeatValueStats;
      ai: SeatValueStats;
    };
    minigames: {
      events: number;
      gamesWithEvents: number;
      perFinishedGame: number | null;
      perFinishedMinute: number | null;
      totalAbsScoreFlow: number;
      meanAbsScoreFlowPerEvent: number | null;
      totalPositiveScoreFlow: number;
      netDeltaSum: number;
      maxSingleDelta: number | null;
      nonzeroParticipantDeltas: number;
      byGame: Array<{
        id: string;
        events: number;
        totalAbsScoreFlow: number;
        meanAbsScoreFlowPerEvent: number | null;
      }>;
    };
  }>;
}

interface LeaderStats {
  eligible: number;
  wins: number;
  rate: number | null;
  ties: number;
  missingSamples: number;
  noWinner: number;
}

interface SeatValueStats {
  seats: number;
  total: number;
  perSeatMean: number | null;
  seatsWithAny: number;
  anyRate: number | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return isFiniteNumber(value) && Number.isInteger(value) && value >= 0;
}

function isSeatIndex(value: unknown, seatCount: number): value is number {
  return isNonNegativeInt(value) && value < seatCount;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? String(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`)
    .join(',')}}`;
}

function rulesLabel(rules: unknown): string {
  return typeof rules === 'string' ? rules : stableStringify(rules);
}

function versionStatus(value: unknown): 'ok' | 'unsupported' | 'invalid' {
  if (!isPlainObject(value)) return 'invalid';
  if (value.v === RECORD_VERSION) return 'ok';
  if (typeof value.v === 'number' && Number.isInteger(value.v)) return 'unsupported';
  return 'invalid';
}

function validateRecord(raw: unknown): GameRecord | null {
  if (!isPlainObject(raw)) return null;
  if (raw.v !== RECORD_VERSION) return null;
  if (!isFiniteNumber(raw.startedAt)) return null;
  if (raw.reason !== 'finished' && raw.reason !== 'abandoned' && raw.reason !== 'shutdown') return null;
  if (!isNonNegativeInt(raw.ticks)) return null;
  if (!isFiniteNumber(raw.hz) || raw.hz <= 0) return null;
  if (!isFiniteNumber(raw.seed)) return null;
  if (raw.rules === undefined || raw.rules === null) return null;
  if (!Array.isArray(raw.seats) || raw.seats.length === 0) return null;

  const seats: SeatRecord[] = [];
  for (const item of raw.seats) {
    if (!isPlainObject(item)) return null;
    if (typeof item.human !== 'boolean') return null;
    if (!isFiniteNumber(item.score)) return null;
    if (!(item.rank === null || isNonNegativeInt(item.rank))) return null;
    if (!isNonNegativeInt(item.kills)) return null;
    if (!isNonNegativeInt(item.deaths)) return null;
    if (!(item.capTick === null || isNonNegativeInt(item.capTick))) return null;
    if (!isNonNegativeInt(item.towerEats)) return null;
    if (!isNonNegativeInt(item.buildingEats)) return null;
    seats.push({
      human: item.human,
      score: item.score,
      rank: item.rank,
      kills: item.kills,
      deaths: item.deaths,
      capTick: item.capTick,
      towerEats: item.towerEats,
      buildingEats: item.buildingEats,
      recordedAiControlled: item.aiControlled === true || (item.takeoverTick !== null && item.takeoverTick !== undefined),
      recordedOffline: item.offline === true || (item.disconnectTick !== null && item.disconnectTick !== undefined),
    });
  }
  const seatCount = seats.length;

  // 可选扩展 seatNames：旧 v1 记录可缺失；若存在必须是长度等于席位数的字符串数组。
  // 分析器不保留、不输出、不用于分组，避免昵称进入任何 CLI 文本或 JSON 聚合结果。
  if (raw.seatNames !== undefined) {
    if (!Array.isArray(raw.seatNames) || raw.seatNames.length !== seatCount) return null;
    if (!raw.seatNames.every((name) => typeof name === 'string')) return null;
  }

  if (!Array.isArray(raw.samples)) return null;
  const samples: SampleRow[] = [];
  for (const row of raw.samples) {
    if (!Array.isArray(row) || row.length < 8) return null;
    for (let i = 0; i < 8; i++) {
      if (!isFiniteNumber(row[i])) return null;
    }
    if (!isNonNegativeInt(row[0])) return null;
    if (!isSeatIndex(row[1], seatCount)) return null;
    if (!isNonNegativeInt(row[6])) return null;
    if (!isNonNegativeInt(row[7])) return null;
    samples.push(row as SampleRow);
  }

  if (!Array.isArray(raw.kills)) return null;
  const kills: KillRow[] = [];
  for (const row of raw.kills) {
    if (!Array.isArray(row) || row.length < 5) return null;
    for (let i = 0; i < 5; i++) {
      if (!isFiniteNumber(row[i])) return null;
    }
    if (!isNonNegativeInt(row[0])) return null;
    if (!isSeatIndex(row[1], seatCount) || !isSeatIndex(row[2], seatCount)) return null;
    if (row[3] < 0 || row[4] < 0) return null;
    kills.push(row as KillRow);
  }

  if (!Array.isArray(raw.respawns)) return null;
  const respawns: RespawnRow[] = [];
  for (const row of raw.respawns) {
    if (!Array.isArray(row) || row.length < 3) return null;
    if (!isNonNegativeInt(row[0])) return null;
    if (!isSeatIndex(row[1], seatCount)) return null;
    // 采集端会把 shieldUntil 四舍五入到 0.1 帧，允许非整数。
    if (!isFiniteNumber(row[2]) || row[2] < 0) return null;
    respawns.push(row as RespawnRow);
  }

  if (!Array.isArray(raw.games)) return null;
  const games: MiniGameRow[] = [];
  for (const row of raw.games) {
    if (!Array.isArray(row) || row.length < 3) return null;
    if (!isNonNegativeInt(row[0])) return null;
    if (typeof row[1] !== 'string' || row[1].length === 0) return null;
    if (!Array.isArray(row[2]) || row[2].length !== seatCount) return null;
    if (!row[2].every((delta) => isFiniteNumber(delta))) return null;
    games.push(row as MiniGameRow);
  }

  // 旧 v1 记录可能没有 seatEvents：按空数组兼容，继续仅依赖 samples 判断。
  const seatEvents: SeatEventRow[] = [];
  if (raw.seatEvents !== undefined && raw.seatEvents !== null) {
    if (!Array.isArray(raw.seatEvents)) return null;
    for (const row of raw.seatEvents) {
      if (!Array.isArray(row) || row.length < 3) return null;
      if (!isNonNegativeInt(row[0])) return null;
      if (!isSeatIndex(row[1], seatCount)) return null;
      if (
        row[2] !== SEAT_EVENT_DISCONNECT &&
        row[2] !== SEAT_EVENT_RECONNECT &&
        row[2] !== SEAT_EVENT_TAKEOVER_TIMEOUT &&
        row[2] !== SEAT_EVENT_TAKEOVER_LEAVE
      ) {
        return null;
      }
      seatEvents.push(row as SeatEventRow);
    }
  }

  return {
    v: RECORD_VERSION,
    startedAt: raw.startedAt,
    reason: raw.reason,
    ticks: raw.ticks,
    hz: raw.hz,
    seed: raw.seed,
    rules: raw.rules,
    seats,
    samples,
    kills,
    respawns,
    games,
    seatEvents,
  };
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator > 0 ? numerator / denominator : null;
}

function quantile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const pos = (sorted.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function summarizeNumbers(values: number[]): NumericSummary {
  if (values.length === 0) return { n: 0, mean: null, min: null, p50: null, p90: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  let sum = 0;
  for (const v of sorted) sum += v;
  return {
    n: sorted.length,
    mean: sum / sorted.length,
    min: sorted[0],
    p50: quantile(sorted, 0.5),
    p90: quantile(sorted, 0.9),
    max: sorted[sorted.length - 1],
  };
}

function summarizeSizes(values: number[]): SizeSummary {
  if (values.length === 0) return { n: 0, total: 0, mean: null, min: null, max: null };
  let total = 0;
  let min = Infinity;
  let max = 0;
  for (const v of values) {
    total += v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return { n: values.length, total, mean: total / values.length, min, max };
}

function createLeaderBucket(): LeaderBucket {
  return { eligible: 0, wins: 0, ties: 0, missingSamples: 0, noWinner: 0 };
}

function createGroup(rules: string, humans: number, ai: number): GroupAccumulator {
  return {
    rules,
    humans,
    ai,
    finished: 0,
    abandoned: 0,
    shutdown: 0,
    sizes: [],
    humanSeats: 0,
    humanCapped: 0,
    humanUncapped: 0,
    humanAiObserved: 0,
    humanOfflineObserved: 0,
    cappedSeconds: [],
    gamesWithAnyCap: 0,
    leaderMid: createLeaderBucket(),
    leaderLast30Start: createLeaderBucket(),
    respawns: {
      total: 0,
      nonHuman: 0,
      insufficientWindow: 0,
      aiControlled: 0,
      offline: 0,
      anomalous: 0,
      eligible: 0,
      recaught: 0,
    },
    last30Samples: 0,
    last30Zero: 0,
    last30GamesWithSamples: 0,
    towerHumanSeats: 0,
    towerHumanTotal: 0,
    towerHumanAny: 0,
    towerAiSeats: 0,
    towerAiTotal: 0,
    towerAiAny: 0,
    finishedSeconds: 0,
    minigameEvents: 0,
    minigameGamesWithEvents: 0,
    minigameByGame: new Map(),
    minigameAbsFlow: 0,
    minigamePositiveFlow: 0,
    minigameNetSum: 0,
    minigameMaxSingleDelta: 0,
    minigameNonzeroDeltas: 0,
  };
}

function finalWinnerSeat(seats: SeatRecord[]): number | null {
  const rankedFirst: number[] = [];
  seats.forEach((seat, index) => {
    if (seat.rank === 1) rankedFirst.push(index);
  });
  if (rankedFirst.length === 1) return rankedFirst[0];
  if (rankedFirst.length > 1) return null;

  let best = -Infinity;
  let bestSeat: number | null = null;
  let tied = false;
  seats.forEach((seat, index) => {
    if (seat.score > best) {
      best = seat.score;
      bestSeat = index;
      tied = false;
    } else if (seat.score === best) {
      tied = true;
    }
  });
  return tied ? null : bestSeat;
}

function findLeaderAt(
  samplesBySeat: ParsedSample[][],
  targetTick: number,
): { status: 'leader'; seat: number } | { status: 'tie' } | { status: 'missing' } {
  const scores: number[] = [];
  for (const seatSamples of samplesBySeat) {
    let chosen: ParsedSample | null = null;
    for (const sample of seatSamples) {
      if (sample.tick <= targetTick) chosen = sample;
      else break;
    }
    if (!chosen) return { status: 'missing' };
    scores.push(chosen.score);
  }
  let best = -Infinity;
  let leader = -1;
  let tied = false;
  scores.forEach((score, seat) => {
    if (score > best) {
      best = score;
      leader = seat;
      tied = false;
    } else if (score === best) {
      tied = true;
    }
  });
  if (tied || leader < 0) return { status: 'tie' };
  return { status: 'leader', seat: leader };
}

function recordLeader(bucket: LeaderBucket, samplesBySeat: ParsedSample[][], targetTick: number, winner: number | null): void {
  const result = findLeaderAt(samplesBySeat, targetTick);
  if (result.status === 'missing') {
    bucket.missingSamples += 1;
  } else if (result.status === 'tie') {
    bucket.ties += 1;
  } else if (winner === null) {
    bucket.noWinner += 1;
  } else {
    bucket.eligible += 1;
    if (result.seat === winner) bucket.wins += 1;
  }
}

function processRespawn(
  group: GroupAccumulator,
  rec: GameRecord,
  samplesBySeat: ParsedSample[][],
  seatEventsBySeat: SeatEventRow[][],
  row: RespawnRow,
): void {
  const tick = row[0];
  const seat = row[1];
  const shieldUntil = row[2];
  const r = group.respawns;
  r.total += 1;

  if (!rec.seats[seat].human) {
    r.nonHuman += 1;
    return;
  }

  // ticks 是已完成帧总数（有效帧号 0..ticks-1）；保护结束后的观察窗为半开区间
  // [shieldUntil, shieldUntil + 5*hz)，因此 ticks >= windowEnd 才算完整覆盖观察窗。
  const windowEnd = shieldUntil + RESPAWN_WINDOW_SECONDS * rec.hz;
  if (rec.ticks < windowEnd) {
    r.insufficientWindow += 1;
    return;
  }

  // 以窗口内最早一次被吞作为结果事件；窗口右端点不属于 5 秒内。
  let recatchTick: number | null = null;
  for (const kill of rec.kills) {
    if (kill[2] !== seat) continue;
    const killTick = kill[0];
    if (killTick < shieldUntil || killTick >= windowEnd) continue;
    if (recatchTick === null || killTick < recatchTick) recatchTick = killTick;
  }

  // 若窗口内已完成再次被吞，只检查到该次击杀（含同帧样本/事件）为止的控制状态；
  // 之后的掉线/AI 接管不应反过来排除已经发生的人类被吞事件。
  const seatSamples = samplesBySeat[seat] ?? [];
  let aiSeen = false;
  let offlineSeen = false;
  let deadAfterShield = false;
  for (const sample of seatSamples) {
    if (sample.tick < tick) continue;
    if (recatchTick !== null) {
      if (sample.tick > recatchTick) continue;
    } else if (sample.tick >= windowEnd) {
      continue;
    }
    if ((sample.flags & FLAG_AI) !== 0) aiSeen = true;
    if ((sample.flags & FLAG_OFFLINE) !== 0) offlineSeen = true;
    if (sample.tick >= shieldUntil && (sample.flags & FLAG_ALIVE) === 0) deadAfterShield = true;
  }

  // seatEvents 补齐两次 2 秒采样之间的短时掉线/接管（event tick 为触发时最后已完成帧号，
  // 该变化从下一帧生效）。先重放复活前事件得到区间起点状态，再只消费到再次被吞帧之前
  // （tick < 击杀帧；同帧事件发生于击杀帧之后，不得反向排除）或观察窗最后一帧生效前为止。
  const seatEvents = seatEventsBySeat[seat] ?? [];
  let eventOffline = false;
  let eventAi = false;
  let eventOfflineSeen = false;
  let eventAiSeen = false;
  const applySeatEvent = (event: SeatEventRow): void => {
    if (event[2] === SEAT_EVENT_DISCONNECT) eventOffline = true;
    else if (event[2] === SEAT_EVENT_RECONNECT) eventOffline = false;
    else if (event[2] === SEAT_EVENT_TAKEOVER_TIMEOUT || event[2] === SEAT_EVENT_TAKEOVER_LEAVE) {
      eventOffline = false;
      eventAi = true;
    }
  };
  let eventIndex = 0;
  for (; eventIndex < seatEvents.length; eventIndex++) {
    const event = seatEvents[eventIndex];
    if (event[0] >= tick) break;
    applySeatEvent(event);
  }
  if (eventOffline) eventOfflineSeen = true;
  if (eventAi) eventAiSeen = true;
  for (; eventIndex < seatEvents.length; eventIndex++) {
    const event = seatEvents[eventIndex];
    if (recatchTick !== null) {
      if (event[0] >= recatchTick) break;
    } else if (event[0] >= windowEnd - 1) {
      break;
    }
    applySeatEvent(event);
    if (eventOffline) eventOfflineSeen = true;
    if (eventAi) eventAiSeen = true;
  }
  aiSeen = aiSeen || eventAiSeen;
  offlineSeen = offlineSeen || eventOfflineSeen;
  if (aiSeen) {
    r.aiControlled += 1;
    return;
  }
  if (offlineSeen) {
    r.offline += 1;
    return;
  }

  if (recatchTick !== null) {
    r.eligible += 1;
    r.recaught += 1;
    return;
  }
  if (deadAfterShield) {
    r.anomalous += 1;
    return;
  }
  r.eligible += 1;
}

function accumulateFinished(group: GroupAccumulator, rec: GameRecord): void {
  const hz = rec.hz;
  group.finishedSeconds += rec.ticks / hz;

  let anyCap = false;
  for (const seat of rec.seats) {
    if (seat.human) {
      group.humanSeats += 1;
      if (seat.capTick !== null) {
        group.humanCapped += 1;
        group.cappedSeconds.push(seat.capTick / hz);
        anyCap = true;
      } else {
        group.humanUncapped += 1;
      }
      group.towerHumanSeats += 1;
      group.towerHumanTotal += seat.towerEats;
      if (seat.towerEats > 0) group.towerHumanAny += 1;
    } else {
      group.towerAiSeats += 1;
      group.towerAiTotal += seat.towerEats;
      if (seat.towerEats > 0) group.towerAiAny += 1;
    }
  }
  if (anyCap) group.gamesWithAnyCap += 1;

  if (rec.games.length > 0) group.minigameGamesWithEvents += 1;
  for (const event of rec.games) {
    const id = event[1];
    const deltas = event[2];
    let absFlow = 0;
    let positive = 0;
    let maxSingle = 0;
    let nonzero = 0;
    let net = 0;
    for (const delta of deltas) {
      const abs = Math.abs(delta);
      absFlow += abs;
      if (delta > 0) positive += delta;
      if (abs > maxSingle) maxSingle = abs;
      if (delta !== 0) nonzero += 1;
      net += delta;
    }
    group.minigameEvents += 1;
    group.minigameAbsFlow += absFlow;
    group.minigamePositiveFlow += positive;
    group.minigameNetSum += net;
    if (maxSingle > group.minigameMaxSingleDelta) group.minigameMaxSingleDelta = maxSingle;
    group.minigameNonzeroDeltas += nonzero;
    const entry = group.minigameByGame.get(id) ?? { events: 0, absFlow: 0 };
    entry.events += 1;
    entry.absFlow += absFlow;
    group.minigameByGame.set(id, entry);
  }

  const parsed: ParsedSample[] = rec.samples.map((row) => ({
    tick: row[0],
    seat: row[1],
    score: row[5],
    flags: row[6],
    edibleBuildings: row[7],
  }));
  parsed.sort((a, b) => a.tick - b.tick || a.seat - b.seat);

  const samplesBySeat: ParsedSample[][] = rec.seats.map(() => []);
  for (const sample of parsed) samplesBySeat[sample.seat].push(sample);

  const seatEventsBySeat: SeatEventRow[][] = rec.seats.map(() => []);
  for (const event of rec.seatEvents) seatEventsBySeat[event[1]].push(event);
  for (const rows of seatEventsBySeat) rows.sort((a, b) => a[0] - b[0]);

  // 原真人席位中途被 AI 接管/离线仍计入原真人数与分组，但单独统计席位口径。
  rec.seats.forEach((seatRec, seatIndex) => {
    if (!seatRec.human) return;
    let aiObserved = seatRec.recordedAiControlled;
    let offlineObserved = seatRec.recordedOffline;
    for (const sample of samplesBySeat[seatIndex]) {
      if ((sample.flags & FLAG_AI) !== 0) aiObserved = true;
      if ((sample.flags & FLAG_OFFLINE) !== 0) offlineObserved = true;
    }
    if (aiObserved) group.humanAiObserved += 1;
    if (offlineObserved) group.humanOfflineObserved += 1;
  });

  const winner = finalWinnerSeat(rec.seats);
  recordLeader(group.leaderMid, samplesBySeat, Math.floor(rec.ticks * 0.5), winner);
  recordLeader(group.leaderLast30Start, samplesBySeat, Math.max(0, rec.ticks - LAST_WINDOW_SECONDS * hz), winner);

  for (const respawn of rec.respawns) processRespawn(group, rec, samplesBySeat, seatEventsBySeat, respawn);

  const last30Start = Math.max(0, rec.ticks - LAST_WINDOW_SECONDS * hz);
  let sawLast30Sample = false;
  for (const sample of parsed) {
    if (sample.tick < last30Start || sample.tick > rec.ticks) continue;
    if (!rec.seats[sample.seat].human) continue;
    const alive = (sample.flags & FLAG_ALIVE) !== 0;
    const aiControlled = (sample.flags & FLAG_AI) !== 0;
    const offline = (sample.flags & FLAG_OFFLINE) !== 0;
    if (!alive || aiControlled || offline) continue;
    group.last30Samples += 1;
    sawLast30Sample = true;
    if (sample.edibleBuildings === 0) group.last30Zero += 1;
  }
  if (sawLast30Sample) group.last30GamesWithSamples += 1;
}

function finalizeLeader(bucket: LeaderBucket): LeaderStats {
  return {
    eligible: bucket.eligible,
    wins: bucket.wins,
    rate: ratio(bucket.wins, bucket.eligible),
    ties: bucket.ties,
    missingSamples: bucket.missingSamples,
    noWinner: bucket.noWinner,
  };
}

function finalizeSeatValue(seats: number, total: number, withAny: number): SeatValueStats {
  return {
    seats,
    total,
    perSeatMean: ratio(total, seats),
    seatsWithAny: withAny,
    anyRate: ratio(withAny, seats),
  };
}

function finalizeGroup(group: GroupAccumulator): BalanceReport['groups'][number] {
  const r = group.respawns;
  const byGame = [...group.minigameByGame.entries()]
    .map(([id, entry]) => ({
      id,
      events: entry.events,
      totalAbsScoreFlow: entry.absFlow,
      meanAbsScoreFlowPerEvent: ratio(entry.absFlow, entry.events),
    }))
    .sort((a, b) => b.events - a.events || a.id.localeCompare(b.id));

  return {
    rules: group.rules,
    humans: group.humans,
    ai: group.ai,
    games: {
      total: group.finished + group.abandoned + group.shutdown,
      finished: group.finished,
      abandoned: group.abandoned,
      shutdown: group.shutdown,
      interrupted: group.abandoned + group.shutdown,
    },
    compressedBytes: summarizeSizes(group.sizes),
    finishedHumanCap: {
      seats: group.humanSeats,
      capped: group.humanCapped,
      uncapped: group.humanUncapped,
      capRate: ratio(group.humanCapped, group.humanSeats),
      gamesWithAnyCap: group.gamesWithAnyCap,
      cappedSeconds: summarizeNumbers(group.cappedSeconds),
    },
    originalHumanTakeover: {
      scope: 'finished',
      originalHumanSeats: group.humanSeats,
      aiControlledObserved: group.humanAiObserved,
      offlineObserved: group.humanOfflineObserved,
      noAiObserved: group.humanSeats - group.humanAiObserved,
    },
    leaderWin: {
      mid: finalizeLeader(group.leaderMid),
      last30Start: finalizeLeader(group.leaderLast30Start),
    },
    respawnRecatch: {
      total: r.total,
      human: r.total - r.nonHuman,
      eligible: r.eligible,
      recaught: r.recaught,
      rate: ratio(r.recaught, r.eligible),
      excluded: {
        nonHuman: r.nonHuman,
        insufficientWindow: r.insufficientWindow,
        aiControlled: r.aiControlled,
        offline: r.offline,
        anomalous: r.anomalous,
      },
    },
    last30NoEdibleBuilding: {
      samples: group.last30Samples,
      zeroEdibleSamples: group.last30Zero,
      rate: ratio(group.last30Zero, group.last30Samples),
      gamesWithSamples: group.last30GamesWithSamples,
    },
    towerEats: {
      human: finalizeSeatValue(group.towerHumanSeats, group.towerHumanTotal, group.towerHumanAny),
      ai: finalizeSeatValue(group.towerAiSeats, group.towerAiTotal, group.towerAiAny),
    },
    minigames: {
      events: group.minigameEvents,
      gamesWithEvents: group.minigameGamesWithEvents,
      perFinishedGame: ratio(group.minigameEvents, group.finished),
      perFinishedMinute: group.finishedSeconds > 0 ? group.minigameEvents / (group.finishedSeconds / 60) : null,
      totalAbsScoreFlow: group.minigameAbsFlow,
      meanAbsScoreFlowPerEvent: ratio(group.minigameAbsFlow, group.minigameEvents),
      totalPositiveScoreFlow: group.minigamePositiveFlow,
      netDeltaSum: group.minigameNetSum,
      maxSingleDelta: group.minigameEvents > 0 ? group.minigameMaxSingleDelta : null,
      nonzeroParticipantDeltas: group.minigameNonzeroDeltas,
      byGame,
    },
  };
}

function listGzFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.json.gz')) files.push(full);
    }
  };
  walk(root);
  files.sort();
  return files;
}

export function analyzeBalanceDir(dir: string): BalanceReport {
  const root = path.resolve(dir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`记录目录不存在或不是目录: ${root}`);
  }
  const files = listGzFiles(root);
  const groups = new Map<string, GroupAccumulator>();
  const validSizes: number[] = [];
  let valid = 0;
  let invalid = 0;
  let unsupportedVersion = 0;

  for (const file of files) {
    let compressed: Buffer;
    try {
      compressed = fs.readFileSync(file);
    } catch {
      invalid += 1;
      continue;
    }

    let parsedRaw: unknown;
    try {
      const text = zlib.gunzipSync(compressed).toString('utf8');
      parsedRaw = JSON.parse(text);
    } catch {
      invalid += 1;
      continue;
    }

    const status = versionStatus(parsedRaw);
    if (status === 'unsupported') {
      unsupportedVersion += 1;
      continue;
    }
    if (status === 'invalid') {
      invalid += 1;
      continue;
    }

    const record = validateRecord(parsedRaw);
    if (!record) {
      invalid += 1;
      continue;
    }

    valid += 1;
    validSizes.push(compressed.length);

    const rules = rulesLabel(record.rules);
    const humans = record.seats.filter((seat) => seat.human).length;
    const ai = record.seats.length - humans;
    const key = JSON.stringify([rules, humans, ai]);
    let group = groups.get(key);
    if (!group) {
      group = createGroup(rules, humans, ai);
      groups.set(key, group);
    }
    group.sizes.push(compressed.length);

    if (record.reason === 'abandoned') group.abandoned += 1;
    else if (record.reason === 'shutdown') group.shutdown += 1;
    else {
      group.finished += 1;
      accumulateFinished(group, record);
    }
  }

  const finalizedGroups = [...groups.values()]
    .map(finalizeGroup)
    .sort((a, b) => a.rules.localeCompare(b.rules) || a.humans - b.humans || a.ai - b.ai);

  const totals = finalizedGroups.reduce(
    (acc, group) => {
      acc.games += group.games.total;
      acc.finished += group.games.finished;
      acc.abandoned += group.games.abandoned;
      acc.shutdown += group.games.shutdown;
      acc.interrupted += group.games.interrupted;
      return acc;
    },
    { games: 0, finished: 0, abandoned: 0, shutdown: 0, interrupted: 0 },
  );

  return {
    dir: root,
    files: {
      scanned: files.length,
      valid,
      invalid,
      unsupportedVersion,
      compressedBytes: summarizeSizes(validSizes),
    },
    totals,
    groups: finalizedGroups,
  };
}

function fmtNumber(value: number | null, digits = 2): string {
  if (value === null) return '—';
  return value.toFixed(digits);
}

function fmtPercent(rate: number | null): string {
  return rate === null ? '—' : `${(rate * 100).toFixed(1)}%`;
}

function fmtRatio(numerator: number, denominator: number, rate: number | null): string {
  const warn = denominator > 0 && denominator < LOW_SAMPLE_N ? ' [样本少]' : '';
  return `${numerator}/${denominator} = ${fmtPercent(rate)}${warn}`;
}

function fmtBytes(bytes: number | null): string {
  if (bytes === null) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function fmtSizes(summary: SizeSummary): string {
  if (summary.n === 0) return 'n=0';
  return `n=${summary.n} 总计=${fmtBytes(summary.total)} 平均=${fmtBytes(summary.mean)} 最小=${fmtBytes(summary.min)} 最大=${fmtBytes(summary.max)}`;
}

function fmtNumericSummary(summary: NumericSummary, unit = ''): string {
  if (summary.n === 0) return 'n=0';
  const warn = summary.n < LOW_SAMPLE_N ? ' [样本少]' : '';
  return `n=${summary.n} 平均=${fmtNumber(summary.mean)}${unit} p50=${fmtNumber(summary.p50)}${unit} p90=${fmtNumber(summary.p90)}${unit} 最大=${fmtNumber(summary.max)}${unit}${warn}`;
}

function fmtLeader(bucket: LeaderStats): string {
  const extras: string[] = [];
  if (bucket.ties > 0) extras.push(`并列领先=${bucket.ties}`);
  if (bucket.missingSamples > 0) extras.push(`样本不足=${bucket.missingSamples}`);
  if (bucket.noWinner > 0) extras.push(`无唯一胜者=${bucket.noWinner}`);
  const suffix = extras.length > 0 ? `（${extras.join('，')}）` : '';
  return `${fmtRatio(bucket.wins, bucket.eligible, bucket.rate)}${suffix}`;
}

function fmtSeatValue(stats: SeatValueStats): string {
  return `总计=${stats.total} 每席平均=${fmtNumber(stats.perSeatMean)} 有吞食席位=${fmtRatio(
    stats.seatsWithAny,
    stats.seats,
    stats.anyRate,
  )}`;
}

function shortRules(rules: string): string {
  return rules.length > 72 ? `${rules.slice(0, 69)}...` : rules;
}

export function formatReportText(report: BalanceReport): string {
  const lines: string[] = [];
  const f = report.files;
  lines.push(`平衡分析（只读）: ${report.dir}`);
  lines.push(
    `文件: 扫描 ${f.scanned} 个 .json.gz；有效 ${f.valid}，损坏/无效 ${f.invalid}，未支持版本 ${f.unsupportedVersion}`,
  );
  lines.push(`有效记录压缩体积: ${fmtSizes(f.compressedBytes)}`);
  lines.push(
    `总对局 ${report.totals.games}：完赛 ${report.totals.finished}，中断 ${report.totals.interrupted}（abandoned ${report.totals.abandoned}，shutdown ${report.totals.shutdown}）`,
  );

  if (report.groups.length === 0) {
    lines.push('没有可分析的有效对局记录。');
    return lines.join('\n');
  }

  for (const group of report.groups) {
    lines.push('');
    lines.push(
      `组 rules=${shortRules(group.rules)} 原真人数=${group.humans} AI数=${group.ai}`,
    );
    lines.push(
      `  对局: 共 ${group.games.total}，完赛 ${group.games.finished}，中断 ${group.games.interrupted}（abandoned ${group.games.abandoned}，shutdown ${group.games.shutdown}）`,
    );
    lines.push(`  压缩体积: ${fmtSizes(group.compressedBytes)}`);

    const cap = group.finishedHumanCap;
    lines.push(
      `  真人封顶(完赛): ${fmtRatio(cap.capped, cap.seats, cap.capRate)}，未封顶 ${cap.uncapped}；封顶时间(秒)=${fmtNumericSummary(cap.cappedSeconds, 's')}；有真人封顶局数 ${cap.gamesWithAnyCap}`,
    );

    const takeover = group.originalHumanTakeover;
    lines.push(
      `  席位口径: 分组按 seats[].human 计原真人（含中途 AI 接管，仍计入原真人）；完赛原真人席位 ${takeover.originalHumanSeats}，观测到 AI 接管 ${takeover.aiControlledObserved}，离线 ${takeover.offlineObserved}，未观测到 AI 接管 ${takeover.noAiObserved}`,
    );

    lines.push(`  领先者获胜率: 50%处 ${fmtLeader(group.leaderWin.mid)}；最后30秒起点 ${fmtLeader(group.leaderWin.last30Start)}`);

    const resp = group.respawnRecatch;
    const ex = resp.excluded;
    lines.push(
      `  复活保护结束后5秒内再被吞: ${fmtRatio(resp.recaught, resp.eligible, resp.rate)}（真人复活 ${resp.human}；排除: 非真人 ${ex.nonHuman}，观察窗不足 ${ex.insufficientWindow}，AI控制 ${ex.aiControlled}，离线 ${ex.offline}，异常 ${ex.anomalous}）`,
    );

    const last30 = group.last30NoEdibleBuilding;
    lines.push(
      `  最后30秒活人无可吃楼采样: ${fmtRatio(last30.zeroEdibleSamples, last30.samples, last30.rate)}（涉及 ${last30.gamesWithSamples} 局）`,
    );

    lines.push(`  tall 建筑吞食(完赛，每真人/AI席位): 真人 ${fmtSeatValue(group.towerEats.human)}；AI ${fmtSeatValue(group.towerEats.ai)}`);

    const mg = group.minigames;
    lines.push(
      `  小游戏(完赛): ${mg.events} 次，${fmtNumber(mg.perFinishedGame)} 次/局，${fmtNumber(mg.perFinishedMinute)} 次/分钟；分数绝对流动 ${mg.totalAbsScoreFlow}，每次平均 ${fmtNumber(mg.meanAbsScoreFlowPerEvent)}，正向流入 ${mg.totalPositiveScoreFlow}，净和 ${mg.netDeltaSum}，单席最大变动 ${fmtNumber(mg.maxSingleDelta)}，非零参与 ${mg.nonzeroParticipantDeltas}`,
    );
    if (mg.byGame.length > 0) {
      const parts = mg.byGame.map(
        (item) =>
          `${item.id}: ${item.events}次(均流动 ${fmtNumber(item.meanAbsScoreFlowPerEvent)})`,
      );
      lines.push(`    玩法分布: ${parts.join('，')}`);
    }
  }
  return lines.join('\n');
}

export function parseCliArgs(argv: string[]): { dir: string; json: boolean; help: boolean } {
  let dir: string | null = null;
  let json = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dir') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error('--dir 需要一个目录路径');
      dir = value;
      i += 1;
    } else if (arg.startsWith('--dir=')) {
      const value = arg.slice('--dir='.length);
      if (value.length === 0) throw new Error('--dir 需要一个目录路径');
      dir = value;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }

  if (!help && (dir === null || dir.length === 0)) {
    throw new Error('缺少必填参数 --dir <记录目录>');
  }
  return { dir: dir ?? '', json, help };
}

const USAGE =
  '用法: node --import tsx src/analyzeBalance.ts --dir <记录目录> [--json]\n' +
  '递归读取目录内日期子目录中的 *.json.gz 对局记录并输出只读平衡统计。';

export function main(argv: string[]): number {
  let options: { dir: string; json: boolean; help: boolean };
  try {
    options = parseCliArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n${USAGE}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  try {
    const report = analyzeBalanceDir(options.dir);
    process.stdout.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatReportText(report)}\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    return 1;
  }
}

function isEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  process.exitCode = main(process.argv.slice(2));
}
