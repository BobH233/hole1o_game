// 多人对局平衡采集器（仅内存聚合，不写盘；由 GameServer 在生命周期点驱动）。
// 记录只包含固定白名单字段、局内席位索引与顶层 seatNames（按 seat 索引记录开局展示昵称，
// 每局一份，含补位 AI），不保存账号、IP、房间码、matchId、playerId、token、问答选择/文本或原始消息；
// 昵称不写入文件名、日志、HTTP/CLI 输出，也不作为分组键。任何异常都不应影响对局、时钟或 RNG。
// 格式说明见 docs/balance-record.md。

import {
  COMBO_WINDOW_FRAMES,
  EAT_RATIO,
  FRAME_COUNT,
  GOLD_CRATE_SCORE,
  GOLD_PREVIEW_FRAME,
  GOLD_SPAWN_FRAME,
  HOLE_EAT_RATIO,
  MAX_RADIUS,
  MOVE_MODEL,
  NET_START_RADIUS,
  OPPONENT_EAT_SCORE,
  PICKUP_DURATION_FRAMES,
  PICKUP_RESPAWN_FRAMES,
  PROTECT_FRAMES,
  RESPAWN_DELAY_FRAMES,
  RESPAWN_RADIUS_FACTOR,
  TICK_RATE,
  type EntityKind,
  type PickupType,
} from '../../shared/protocol';
import { GROWTH_COEF, GROWTH_DIMINISH_POWER, GROWTH_DIMINISH_START, GROWTH_POWER, LEVELS } from '../../src/game/sim/constants';
import {
  REBUILD_HOLE_SAFE_BASE,
  REBUILD_HOLE_SAFE_FOOTPRINT_FACTOR,
  REBUILD_HOLE_SAFE_PER_RADIUS,
  REBUILD_MIN_SPACING,
  REBUILD_MP_ACTIVE_CONSUME_BONUS_MAX,
  REBUILD_MP_ACTIVE_MAX,
  REBUILD_MP_ACTIVE_MIN,
  REBUILD_MP_ACTIVE_PER_SEAT,
  REBUILD_MP_CHECK_INTERVAL_SECONDS,
  REBUILD_MP_END_BEFORE_SECONDS,
  REBUILD_MP_FAR_COOLDOWN_MAX,
  REBUILD_MP_FAR_COOLDOWN_MIN,
  REBUILD_MP_FAR_TIER_DISTANCE,
  REBUILD_MP_MID_COOLDOWN_MAX,
  REBUILD_MP_MID_COOLDOWN_MIN,
  REBUILD_MP_MID_TIER_DISTANCE,
  REBUILD_MP_PER_CHECK_MAX,
  REBUILD_MP_PER_CHECK_MIN,
  REBUILD_MP_TOWER_ACTIVE_FRACTION,
  REBUILD_MP_TOWER_PER_CHECK_MAX,
  REBUILD_MP_WINDOW_START_FRACTION,
  isRebuildDef,
  isTowerRebuildDef,
  mpMaxRebuildCycles,
  rebuildSourceIdOf,
} from '../../src/game/sim/rebuilding';
import {
  P04_SPEED_FACTOR,
  P07_CLEAR_ITEMS,
  P09_CANDY_DURATION_FRAMES,
  P09_CANDY_SCORE,
  P09_DISTANCE_PER_CANDY,
  P09_MAX_CANDIES,
  PENALTY_DURATION_FRAMES,
} from './penalties';
import {
  SUPPLY_BUDGET_BASE,
  SUPPLY_BUDGET_PER_SEAT,
  SUPPLY_COOLDOWN_FRAMES,
  SUPPLY_FULL_BUDGET_BOOST,
  SUPPLY_FULL_SEAT_BOOST,
  SUPPLY_INTERVAL_FRAMES,
  SUPPLY_MAX_PROP_SCORE,
  SUPPLY_MAX_PROP_SIZE,
  SUPPLY_MAX_WAVE,
  SUPPLY_TARGET_BASE_FRAC,
  SUPPLY_TARGET_SEAT_FRAC,
  SUPPLY_WAVE_PER_SEAT,
} from './supply';
import { MP_BALANCE } from './balance';
import { MAPGEN_VERSION } from '../../src/game/sim/mapgen';
import type { Match, MatchSeat, StepOutput } from './match';
import {
  GAME_MARKER_TTL_TICKS,
  GAME_SLOTS,
  GAME_TRIGGER_CUTOFF_TICK,
  MAX_GAME_ROUNDS,
  MIN_GAME_TRIGGER_GAP_TICKS,
  type PartyDirector,
} from './party';

export const BALANCE_RECORD_VERSION = 1 as const;
export const BALANCE_RECORD_HZ = TICK_RATE;
/** 每 40 帧（2 秒）采样一次；最终状态另补一份（同帧覆盖周期采样）。 */
export const BALANCE_SAMPLE_INTERVAL_TICKS = 2 * TICK_RATE;
/** 每 200 帧（10 秒）归并一个吞食/得分阶段。 */
export const BALANCE_PHASE_TICKS = 10 * TICK_RATE;
/** 首次达到的半径门槛：四个等级门槛 + 满半径上限。 */
export const BALANCE_MILESTONE_RADII: readonly number[] = [
  ...LEVELS.slice(1).map((l) => l.min),
  MAX_RADIUS,
];

export type BalanceReason = 'finished' | 'abandoned' | 'shutdown';

export interface BalanceRules {
  version: number;
  mapVersion: number;
  tickRate: number;
  frameCount: number;
  startRadius: number;
  maxRadius: number;
  eatRatio: number;
  holeEatRatio: number;
  respawnDelayFrames: number;
  respawnRadiusFactor: number;
  protectFrames: number;
  move: {
    baseSpeed: number;
    radiusSpeed: number;
    minRadius: number;
    maxRadius: number;
    accel: number;
    decel: number;
    boostFactor: number;
    stopDeadzone: number;
  };
  growth: {
    coef: number;
    power: number;
    diminishStart: number;
    diminishPower: number;
    smallBoostMax: number;
    smallBoostEndRadius: number;
    buildingGrowthFactor: number;
    highRadiusDecayStart: number;
    highRadiusDecayEnd: number;
    ordinaryHighRadiusMinFactor: number;
    towerGrowthMinSize: number;
  };
  ai: {
    speedBonus: number;
    radiusSpeed: number;
    thinkBase: number;
    thinkSpan: number;
    chaseWeight: number;
    accel: number;
  };
  score: {
    opponentEat: number;
    goldCrate: number;
    comboWindowFrames: number;
    pickupRespawnFrames: number;
    goldPreviewFrame: number;
    goldSpawnFrame: number;
    pickupDuration: { magnet: number; boost: number; double: number };
  };
  rebuild: {
    windowStartFraction: number;
    endBeforeSeconds: number;
    checkIntervalSeconds: number;
    maxCyclesBySeats: number[];
    farTierDistance: number;
    midTierDistance: number;
    farCooldownMin: number;
    farCooldownMax: number;
    midCooldownMin: number;
    midCooldownMax: number;
    activePerSeat: number;
    activeMin: number;
    activeMax: number;
    activeConsumeBonusMax: number;
    perCheckMin: number;
    perCheckMax: number;
    towerActiveFraction: number;
    towerPerCheckMax: number;
    minSpacing: number;
    holeSafeBase: number;
    holeSafePerRadius: number;
    holeSafeFootprintFactor: number;
  };
  supply: {
    maxPropSize: number;
    maxPropScore: number;
    intervalFrames: number;
    cooldownFrames: number;
    targetBaseFrac: number;
    targetSeatFrac: number;
    fullSeatBoost: number;
    wavePerSeat: number;
    maxWave: number;
    budgetBase: number;
    budgetPerSeat: number;
    fullBudgetBoost: number;
  };
  party: {
    gameSlots: number[][];
    maxGameRounds: number;
    minGameTriggerGapTicks: number;
    gameTriggerCutoffTick: number;
    gameMarkerTtlTicks: number;
  };
  penalties: {
    P01: number;
    P02: number;
    P04: number;
    P07: number;
    P08: number;
    P09: number;
    P10: number;
    p04SpeedFactor: number;
    p07ClearItems: number;
    p09DistancePerCandy: number;
    p09MaxCandies: number;
    p09CandyDurationFrames: number;
    p09CandyScore: number;
  };
}

export function buildBalanceRules(layoutMapVersion: number = MAPGEN_VERSION): BalanceRules {
  return {
    version: BALANCE_RECORD_VERSION,
    mapVersion: Number.isFinite(layoutMapVersion) ? layoutMapVersion : MAPGEN_VERSION,
    tickRate: TICK_RATE,
    frameCount: FRAME_COUNT,
    startRadius: NET_START_RADIUS,
    maxRadius: MAX_RADIUS,
    eatRatio: EAT_RATIO,
    holeEatRatio: HOLE_EAT_RATIO,
    respawnDelayFrames: RESPAWN_DELAY_FRAMES,
    respawnRadiusFactor: RESPAWN_RADIUS_FACTOR,
    protectFrames: PROTECT_FRAMES,
    move: {
      baseSpeed: MOVE_MODEL.baseSpeed,
      radiusSpeed: MOVE_MODEL.radiusSpeed,
      minRadius: MOVE_MODEL.minRadius,
      maxRadius: MOVE_MODEL.maxRadius,
      accel: MOVE_MODEL.accel,
      decel: MOVE_MODEL.decel,
      boostFactor: MOVE_MODEL.boostFactor,
      stopDeadzone: MOVE_MODEL.stopDeadzone,
    },
    growth: {
      coef: GROWTH_COEF,
      power: GROWTH_POWER,
      diminishStart: GROWTH_DIMINISH_START,
      diminishPower: GROWTH_DIMINISH_POWER,
      smallBoostMax: MP_BALANCE.smallGrowthBoostMax,
      smallBoostEndRadius: MP_BALANCE.smallGrowthBoostEndRadius,
      buildingGrowthFactor: MP_BALANCE.buildingGrowthFactor,
      highRadiusDecayStart: MP_BALANCE.highRadiusDecayStart,
      highRadiusDecayEnd: MP_BALANCE.highRadiusDecayEnd,
      ordinaryHighRadiusMinFactor: MP_BALANCE.ordinaryHighRadiusMinFactor,
      towerGrowthMinSize: MP_BALANCE.towerGrowthMinSize,
    },
    ai: {
      speedBonus: MP_BALANCE.aiSpeedBonus,
      radiusSpeed: MP_BALANCE.aiRadiusSpeed,
      thinkBase: MP_BALANCE.aiThinkBase,
      thinkSpan: MP_BALANCE.aiThinkSpan,
      chaseWeight: MP_BALANCE.aiChaseWeight,
      accel: MP_BALANCE.aiAccel,
    },
    score: {
      opponentEat: OPPONENT_EAT_SCORE,
      goldCrate: GOLD_CRATE_SCORE,
      comboWindowFrames: COMBO_WINDOW_FRAMES,
      pickupRespawnFrames: PICKUP_RESPAWN_FRAMES,
      goldPreviewFrame: GOLD_PREVIEW_FRAME,
      goldSpawnFrame: GOLD_SPAWN_FRAME,
      pickupDuration: {
        magnet: PICKUP_DURATION_FRAMES.magnet,
        boost: PICKUP_DURATION_FRAMES.boost,
        double: PICKUP_DURATION_FRAMES.double,
      },
    },
    rebuild: {
      windowStartFraction: REBUILD_MP_WINDOW_START_FRACTION,
      endBeforeSeconds: REBUILD_MP_END_BEFORE_SECONDS,
      checkIntervalSeconds: REBUILD_MP_CHECK_INTERVAL_SECONDS,
      maxCyclesBySeats: [2, 3, 4, 5, 6, 7, 8].map((n) => mpMaxRebuildCycles(n)),
      farTierDistance: REBUILD_MP_FAR_TIER_DISTANCE,
      midTierDistance: REBUILD_MP_MID_TIER_DISTANCE,
      farCooldownMin: REBUILD_MP_FAR_COOLDOWN_MIN,
      farCooldownMax: REBUILD_MP_FAR_COOLDOWN_MAX,
      midCooldownMin: REBUILD_MP_MID_COOLDOWN_MIN,
      midCooldownMax: REBUILD_MP_MID_COOLDOWN_MAX,
      activePerSeat: REBUILD_MP_ACTIVE_PER_SEAT,
      activeMin: REBUILD_MP_ACTIVE_MIN,
      activeMax: REBUILD_MP_ACTIVE_MAX,
      activeConsumeBonusMax: REBUILD_MP_ACTIVE_CONSUME_BONUS_MAX,
      perCheckMin: REBUILD_MP_PER_CHECK_MIN,
      perCheckMax: REBUILD_MP_PER_CHECK_MAX,
      towerActiveFraction: REBUILD_MP_TOWER_ACTIVE_FRACTION,
      towerPerCheckMax: REBUILD_MP_TOWER_PER_CHECK_MAX,
      minSpacing: REBUILD_MIN_SPACING,
      holeSafeBase: REBUILD_HOLE_SAFE_BASE,
      holeSafePerRadius: REBUILD_HOLE_SAFE_PER_RADIUS,
      holeSafeFootprintFactor: REBUILD_HOLE_SAFE_FOOTPRINT_FACTOR,
    },
    supply: {
      maxPropSize: SUPPLY_MAX_PROP_SIZE,
      maxPropScore: SUPPLY_MAX_PROP_SCORE,
      intervalFrames: SUPPLY_INTERVAL_FRAMES,
      cooldownFrames: SUPPLY_COOLDOWN_FRAMES,
      targetBaseFrac: SUPPLY_TARGET_BASE_FRAC,
      targetSeatFrac: SUPPLY_TARGET_SEAT_FRAC,
      fullSeatBoost: SUPPLY_FULL_SEAT_BOOST,
      wavePerSeat: SUPPLY_WAVE_PER_SEAT,
      maxWave: SUPPLY_MAX_WAVE,
      budgetBase: SUPPLY_BUDGET_BASE,
      budgetPerSeat: SUPPLY_BUDGET_PER_SEAT,
      fullBudgetBoost: SUPPLY_FULL_BUDGET_BOOST,
    },
    party: {
      gameSlots: GAME_SLOTS.map(([minTick, maxTick]) => [minTick, maxTick]),
      maxGameRounds: MAX_GAME_ROUNDS,
      minGameTriggerGapTicks: MIN_GAME_TRIGGER_GAP_TICKS,
      gameTriggerCutoffTick: GAME_TRIGGER_CUTOFF_TICK,
      gameMarkerTtlTicks: GAME_MARKER_TTL_TICKS,
    },
    penalties: {
      P01: PENALTY_DURATION_FRAMES.P01,
      P02: PENALTY_DURATION_FRAMES.P02,
      P04: PENALTY_DURATION_FRAMES.P04,
      P07: PENALTY_DURATION_FRAMES.P07,
      P08: PENALTY_DURATION_FRAMES.P08,
      P09: PENALTY_DURATION_FRAMES.P09,
      P10: PENALTY_DURATION_FRAMES.P10,
      p04SpeedFactor: P04_SPEED_FACTOR,
      p07ClearItems: P07_CLEAR_ITEMS,
      p09DistancePerCandy: P09_DISTANCE_PER_CANDY,
      p09MaxCandies: P09_MAX_CANDIES,
      p09CandyDurationFrames: P09_CANDY_DURATION_FRAMES,
      p09CandyScore: P09_CANDY_SCORE,
    },
  };
}

export interface BalanceSeatRecord {
  seat: number;
  human: boolean;
  score: number;
  rank: number | null;
  kills: number;
  deaths: number;
  capTick: number | null;
  towerEats: number;
  buildingEats: number;
  // 以下为扩展紧凑统计（固定含义见 docs/balance-record.md）
  landmarkEats: number;
  smallEats: number;
  goldCrates: number;
  rebuiltEats: number;
  respawnCount: number;
  firstTicks: Array<number | null>;
  spawnX10: number;
  spawnZ10: number;
  takeoverTick: number | null;
  disconnectTick: number | null;
  aiControlled: boolean;
  offline: boolean;
}

export interface BalanceRecord {
  v: 1;
  startedAt: number;
  reason: BalanceReason;
  ticks: number;
  hz: number;
  seed: number;
  rules: BalanceRules;
  seats: BalanceSeatRecord[];
  /** 可选扩展（新版记录恒有，旧 v1 可能缺失）：按 seat.index 映射开局最终展示昵称，含补位 AI。 */
  seatNames?: string[];
  samples: number[][];
  kills: number[][];
  respawns: number[][];
  games: Array<[number, string, number[], number]>;
  spawns: number[][];
  seatEvents: number[][];
  pickups: number[][];
  penalties: number[][];
  eatPhases: number[][];
  rebuildEvents: number[][];
  rebuildSummary: Record<string, number>;
  worldSamples: number[][];
}

const SMALL_KINDS = new Set<EntityKind>(['ped', 'prop', 'tree', 'car']);
const BUILDING_KINDS = new Set<EntityKind>(['house', 'building']);
/** 所有 tall 建筑（普通 tall 与重建塔），不含 house/building 普通楼与地标。 */
const TOWER_KINDS = new Set<EntityKind>(['tall']);
const LANDMARK_KINDS = new Set<EntityKind>(['landmark']);

function isCityBuildingKind(kind: EntityKind): boolean {
  return BUILDING_KINDS.has(kind) || TOWER_KINDS.has(kind) || LANDMARK_KINDS.has(kind);
}

const PICKUP_CODES: Record<PickupType, number> = { magnet: 1, boost: 2, double: 3 };
export const BALANCE_PENALTY_CODES: Record<string, number> = {
  P01: 1,
  P02: 2,
  P04: 3,
  P07: 4,
  P08: 5,
  P09: 6,
  P10: 7,
};

/** 席位状态事件码：1=掉线开始，2=重连恢复，3=离线超时 AI 接管，4=主动离房/AI 接管。 */
export const BALANCE_SEAT_EVENT = {
  disconnect: 1,
  reconnect: 2,
  takeoverTimeout: 3,
  takeoverLeave: 4,
} as const;

/**
 * 重建事件行：[tick, kindCode, actionCode, seat, lot]；
 * kindCode 0=原楼址/塔址 1=重建楼(terrace) 2=重建塔(tower)；
 * actionCode 1=原建筑被吞 2=重建生成 3=重建体被吞；lot 为紧凑地块编号（无对应重建地块为 -1）。
 */
export const BALANCE_REBUILD_EVENT = {
  sourceKind: 0,
  terraceKind: 1,
  towerKind: 2,
  sourceEaten: 1,
  spawned: 2,
  rebuiltEaten: 3,
} as const;

export const BALANCE_SAMPLE_FLAGS = {
  alive: 1,
  aiControlled: 2,
  offline: 4,
  boost: 8,
  shield: 16,
} as const;

interface SeatStateSnapshot {
  offline: boolean;
  aiControlled: boolean;
}

interface ActiveGame {
  id: string;
  gameId: string;
  tick: number;
  beforeScores: number[];
  cancelled: boolean;
  recorded: boolean;
}

interface PhaseStats {
  phase: number;
  seat: number;
  smallCount: number;
  buildingCount: number;
  towerCount: number;
  landmarkCount: number;
  goldCount: number;
  rebuiltCount: number;
  smallPoints: number;
  buildingPoints: number;
  towerPoints: number;
  landmarkPoints: number;
  goldPoints: number;
  rebuiltPoints: number;
  opponentPoints: number;
  partyPoints: number;
  otherPoints: number;
}

interface EntityInfo {
  kind: EntityKind;
  isRebuild: boolean;
  isTowerRebuild: boolean;
  /** 重建地块紧凑编号；无对应重建地块为 -1（仅内部使用，不暴露实体 ID）。 */
  lot: number;
}

function finiteNum(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function roundToInt(v: unknown, factor: number): number {
  const n = finiteNum(v);
  const r = Math.round(n * factor);
  return Object.is(r, -0) ? 0 : r;
}

function normalizeTick(tick: number): number {
  if (!Number.isFinite(tick) || tick < 0) return 0;
  return Math.floor(tick);
}

function newPhaseStats(phase: number, seat: number): PhaseStats {
  return {
    phase,
    seat,
    smallCount: 0,
    buildingCount: 0,
    towerCount: 0,
    landmarkCount: 0,
    goldCount: 0,
    rebuiltCount: 0,
    smallPoints: 0,
    buildingPoints: 0,
    towerPoints: 0,
    landmarkPoints: 0,
    goldPoints: 0,
    rebuiltPoints: 0,
    opponentPoints: 0,
    partyPoints: 0,
    otherPoints: 0,
  };
}

function hasPhaseStats(p: PhaseStats): boolean {
  return (
    p.smallCount !== 0 ||
    p.buildingCount !== 0 ||
    p.towerCount !== 0 ||
    p.landmarkCount !== 0 ||
    p.goldCount !== 0 ||
    p.rebuiltCount !== 0 ||
    p.smallPoints !== 0 ||
    p.buildingPoints !== 0 ||
    p.towerPoints !== 0 ||
    p.landmarkPoints !== 0 ||
    p.goldPoints !== 0 ||
    p.rebuiltPoints !== 0 ||
    p.opponentPoints !== 0 ||
    p.partyPoints !== 0 ||
    p.otherPoints !== 0
  );
}

export class BalanceRecorder {
  readonly match: Match;
  readonly startedAt: number;
  private closedFlag = false;

  private readonly seatIds: string[];
  private readonly idToSeat: Map<string, number>;
  private readonly initialHuman: boolean[];
  /** 开局服务端最终展示昵称快照（按 seat.index）；后续断线/重连/转 AI 不改写。 */
  private readonly seatNames: string[];
  private readonly entityInfo: Map<string, EntityInfo>;
  private readonly seatState: SeatStateSnapshot[];

  private readonly spawns: number[][] = [];
  private readonly samples: number[][] = [];
  private readonly worldSamples: number[][] = [];
  private readonly kills: number[][] = [];
  private readonly respawns: number[][] = [];
  private readonly games: Array<[number, string, number[], number]> = [];
  private readonly seatEvents: number[][] = [];
  private readonly pickups: number[][] = [];
  private readonly penalties: number[][] = [];
  private readonly rebuildEvents: number[][] = [];

  private readonly killCount: number[];
  private readonly deathCount: number[];
  private readonly respawnCount: number[];
  private readonly buildingEats: number[];
  private readonly towerEats: number[];
  private readonly landmarkEats: number[];
  private readonly smallEats: number[];
  private readonly rebuiltEats: number[];
  private readonly firstTicks: Array<Array<number | null>>;
  private readonly capTick: Array<number | null>;
  private readonly takeoverTick: Array<number | null>;
  private readonly disconnectTick: Array<number | null>;
  private readonly phaseStats = new Map<number, PhaseStats>();
  /** 已结算/取消并记入 games 的小游戏 ID，防止展示结算的后续暂停帧重复创建记录。 */
  private readonly handledGames = new Set<string>();

  private frameStartR: number[] = [];
  private frameStartScore: number[] = [];
  private activeGame: ActiveGame | null = null;
  private lastSampleTick: number | null = null;
  private lastWorldSampleTick: number | null = null;

  constructor(match: Match, startedAtMs: number) {
    this.match = match;
    this.startedAt =
      typeof startedAtMs === 'number' && Number.isFinite(startedAtMs) && startedAtMs >= 0
        ? Math.floor(startedAtMs)
        : Date.now();
    this.seatIds = match.seats.map((s) => s.playerId);
    this.idToSeat = new Map(this.seatIds.map((id, i) => [id, i]));
    this.initialHuman = match.seats.map((s) => s.isHuman);
    this.seatNames = match.seats.map((s) => s.name);
    this.seatState = match.seats.map((s) => ({ offline: s.offline, aiControlled: s.aiControlled }));

    this.entityInfo = new Map();
    const lotByRebuildId = new Map<string, number>();
    const lotBySourceId = new Map<string, number>();
    let nextLot = 0;
    for (const def of match.layout.entities) {
      if (!isRebuildDef(def)) continue;
      const lot = nextLot++;
      lotByRebuildId.set(def.id, lot);
      const sourceId = rebuildSourceIdOf(def);
      if (sourceId !== null) lotBySourceId.set(sourceId, lot);
    }
    for (const def of match.layout.entities) {
      const isRebuild = isRebuildDef(def);
      const lot = isRebuild
        ? lotByRebuildId.get(def.id) ?? -1
        : lotBySourceId.get(def.id) ?? -1;
      this.entityInfo.set(def.id, {
        kind: def.kind,
        isRebuild,
        isTowerRebuild: isTowerRebuildDef(def),
        lot,
      });
    }

    const n = match.seats.length;
    this.killCount = new Array<number>(n).fill(0);
    this.deathCount = new Array<number>(n).fill(0);
    this.respawnCount = new Array<number>(n).fill(0);
    this.buildingEats = new Array<number>(n).fill(0);
    this.towerEats = new Array<number>(n).fill(0);
    this.landmarkEats = new Array<number>(n).fill(0);
    this.smallEats = new Array<number>(n).fill(0);
    this.rebuiltEats = new Array<number>(n).fill(0);
    this.capTick = new Array<number | null>(n).fill(null);
    this.takeoverTick = new Array<number | null>(n).fill(null);
    this.disconnectTick = new Array<number | null>(n).fill(null);
    this.firstTicks = match.seats.map(() => BALANCE_MILESTONE_RADII.map(() => null));

    for (const s of match.seats) {
      this.spawns.push([s.index, roundToInt(s.x, 10), roundToInt(s.z, 10)]);
    }
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  private seatOf(playerId: string): number {
    const idx = this.idToSeat.get(playerId);
    return idx === undefined ? -1 : idx;
  }

  private phaseOf(seat: number, tick: number): PhaseStats {
    const safeTick = normalizeTick(tick);
    const phase = Math.floor(safeTick / BALANCE_PHASE_TICKS);
    const key = phase * 16 + seat;
    let entry = this.phaseStats.get(key);
    if (!entry) {
      entry = newPhaseStats(phase, seat);
      this.phaseStats.set(key, entry);
    }
    return entry;
  }

  private recordMilestones(tick: number): void {
    const t = normalizeTick(tick);
    const seats = this.match.seats;
    for (let i = 0; i < seats.length; i++) {
      const r = seats[i].r;
      if (!Number.isFinite(r)) continue;
      if (this.capTick[i] === null && r >= MAX_RADIUS - 1e-6) this.capTick[i] = t;
      const arr = this.firstTicks[i];
      for (let k = 0; k < BALANCE_MILESTONE_RADII.length; k++) {
        if (arr[k] === null && r >= BALANCE_MILESTONE_RADII[k] - 1e-6) arr[k] = t;
      }
    }
  }

  private countEdibleBuildings(seat: MatchSeat, match: Match): number {
    if (!seat.alive) return 0;
    const limit = seat.r * EAT_RATIO + 1e-9;
    if (!Number.isFinite(limit)) return 0;
    let count = 0;
    for (const def of match.layout.entities) {
      if (!isCityBuildingKind(def.kind)) continue;
      const st = match.entities[def.id];
      if (!st?.active) continue;
      if (def.size <= limit) count += 1;
    }
    return count;
  }

  private countWorld(match: Match): number[] {
    let buildings = 0;
    let rebuilds = 0;
    let towers = 0;
    let landmarks = 0;
    let smalls = 0;
    for (const def of match.layout.entities) {
      const st = match.entities[def.id];
      if (!st?.active) continue;
      const info = this.entityInfo.get(def.id);
      if (isCityBuildingKind(def.kind)) {
        buildings += 1;
        if (info?.isRebuild) rebuilds += 1;
        if (TOWER_KINDS.has(def.kind)) towers += 1;
        else if (LANDMARK_KINDS.has(def.kind)) landmarks += 1;
      } else if (SMALL_KINDS.has(def.kind)) {
        smalls += 1;
      }
    }
    return [
      roundToInt(buildings, 1),
      roundToInt(rebuilds, 1),
      roundToInt(towers, 1),
      roundToInt(landmarks, 1),
      roundToInt(smalls, 1),
    ];
  }

  private buildSampleRows(tick: number, match: Match): number[][] {
    const t = normalizeTick(tick);
    const rows: number[][] = [];
    for (const s of match.seats) {
      let flags = 0;
      if (s.alive) flags |= BALANCE_SAMPLE_FLAGS.alive;
      if (s.aiControlled) flags |= BALANCE_SAMPLE_FLAGS.aiControlled;
      if (s.offline) flags |= BALANCE_SAMPLE_FLAGS.offline;
      if (t < s.boostUntil) flags |= BALANCE_SAMPLE_FLAGS.boost;
      if (t < s.shieldUntil) flags |= BALANCE_SAMPLE_FLAGS.shield;
      rows.push([
        t,
        s.index,
        roundToInt(s.x, 10),
        roundToInt(s.z, 10),
        roundToInt(s.r, 100),
        finiteNum(s.score),
        flags,
        this.countEdibleBuildings(s, match),
        this.killCount[s.index],
        this.deathCount[s.index],
        this.buildingEats[s.index],
        this.towerEats[s.index],
        this.landmarkEats[s.index],
        this.smallEats[s.index],
        Math.max(0, Math.floor(finiteNum(s.goldCrates))),
        this.rebuiltEats[s.index],
      ]);
    }
    return rows;
  }

  private appendSample(tick: number): void {
    const t = normalizeTick(tick);
    const rows = this.buildSampleRows(t, this.match);
    if (this.lastSampleTick === t) {
      // 同帧最终状态覆盖周期采样，避免重复 tick。
      if (this.samples.length >= rows.length) {
        this.samples.splice(this.samples.length - rows.length, rows.length, ...rows);
      } else {
        this.samples.push(...rows);
      }
    } else {
      this.samples.push(...rows);
    }
    this.lastSampleTick = t;
  }

  private appendWorldSample(tick: number): void {
    const t = normalizeTick(tick);
    const row = [t, ...this.countWorld(this.match)];
    if (this.lastWorldSampleTick === t && this.worldSamples.length > 0) {
      this.worldSamples[this.worldSamples.length - 1] = row;
    } else {
      this.worldSamples.push(row);
    }
    this.lastWorldSampleTick = t;
  }

  /** 帧初控制变化后调用：记录掉线/重连/AI 接管（tick 为最后一次已完成帧号）。 */
  syncSeatState(tick: number): void {
    if (this.closedFlag) return;
    const t = normalizeTick(tick);
    const seats = this.match.seats;
    for (let i = 0; i < seats.length; i++) {
      const cur = seats[i];
      const prev = this.seatState[i];
      if (!prev.offline && cur.offline && !cur.aiControlled) {
        this.seatEvents.push([t, i, BALANCE_SEAT_EVENT.disconnect]);
        if (this.disconnectTick[i] === null) this.disconnectTick[i] = t;
      } else if (prev.offline && !cur.offline && !cur.aiControlled) {
        this.seatEvents.push([t, i, BALANCE_SEAT_EVENT.reconnect]);
      }
      if (!prev.aiControlled && cur.aiControlled) {
        const code = prev.offline
          ? BALANCE_SEAT_EVENT.takeoverTimeout
          : BALANCE_SEAT_EVENT.takeoverLeave;
        this.seatEvents.push([t, i, code]);
        if (this.takeoverTick[i] === null) this.takeoverTick[i] = t;
      }
      prev.offline = cur.offline;
      prev.aiControlled = cur.aiControlled;
    }
  }

  /** 权威 stepFrame 之前调用：保存本帧判定前的半径/分数快照（用于击杀半径与得分来源核对）。 */
  beforeStep(): void {
    if (this.closedFlag) return;
    const seats = this.match.seats;
    this.frameStartR = seats.map((s) => s.r);
    this.frameStartScore = seats.map((s) => s.score);
  }

  /** 权威 stepFrame 之后调用：消费 StepOutput 事件、更新采样与阶段统计。 */
  afterStep(step: StepOutput): void {
    if (this.closedFlag) return;
    const match = this.match;
    const seats = match.seats;
    const n = seats.length;
    const tick = normalizeTick(step.tick);
    const preR =
      this.frameStartR.length === n ? this.frameStartR : seats.map((s) => s.r);
    const preScore =
      this.frameStartScore.length === n ? this.frameStartScore : seats.map((s) => s.score);
    const knownPoints = new Array<number>(n).fill(0);

    for (const ev of step.events) {
      switch (ev.type) {
        case 'eat': {
          const seat = this.seatOf(ev.holeId);
          if (seat < 0) break;
          const info = this.entityInfo.get(ev.entityId);
          const kind = info?.kind ?? ev.kind;
          const isRebuild = info?.isRebuild ?? false;
          const points = finiteNum(ev.points);
          knownPoints[seat] += points;
          const phase = this.phaseOf(seat, tick);
          if (isRebuild) {
            phase.rebuiltCount += 1;
            phase.rebuiltPoints += points;
            this.rebuiltEats[seat] += 1;
            this.rebuildEvents.push([
              tick,
              info?.isTowerRebuild ? BALANCE_REBUILD_EVENT.towerKind : BALANCE_REBUILD_EVENT.terraceKind,
              BALANCE_REBUILD_EVENT.rebuiltEaten,
              seat,
              info?.lot ?? -1,
            ]);
            if (BUILDING_KINDS.has(kind)) this.buildingEats[seat] += 1;
            else if (TOWER_KINDS.has(kind)) this.towerEats[seat] += 1;
          } else if (BUILDING_KINDS.has(kind)) {
            phase.buildingCount += 1;
            phase.buildingPoints += points;
            this.buildingEats[seat] += 1;
            this.rebuildEvents.push([
              tick,
              BALANCE_REBUILD_EVENT.sourceKind,
              BALANCE_REBUILD_EVENT.sourceEaten,
              seat,
              info?.lot ?? -1,
            ]);
          } else if (TOWER_KINDS.has(kind)) {
            phase.towerCount += 1;
            phase.towerPoints += points;
            this.towerEats[seat] += 1;
            this.rebuildEvents.push([
              tick,
              BALANCE_REBUILD_EVENT.sourceKind,
              BALANCE_REBUILD_EVENT.sourceEaten,
              seat,
              info?.lot ?? -1,
            ]);
          } else if (LANDMARK_KINDS.has(kind)) {
            phase.landmarkCount += 1;
            phase.landmarkPoints += points;
            this.landmarkEats[seat] += 1;
          } else if (kind === 'gold') {
            phase.goldCount += 1;
            phase.goldPoints += points;
          } else {
            phase.smallCount += 1;
            phase.smallPoints += points;
            this.smallEats[seat] += 1;
          }
          break;
        }
        case 'holeEat': {
          const killer = this.seatOf(ev.eaterId);
          const victim = this.seatOf(ev.victimId);
          if (killer < 0 || victim < 0) break;
          this.kills.push([
            tick,
            killer,
            victim,
            roundToInt(preR[killer], 100),
            roundToInt(preR[victim], 100),
          ]);
          this.killCount[killer] += 1;
          this.deathCount[victim] += 1;
          const points = finiteNum(ev.points);
          knownPoints[killer] += points;
          this.phaseOf(killer, tick).opponentPoints += points;
          break;
        }
        case 'holeRespawn': {
          const seat = this.seatOf(ev.holeId);
          if (seat < 0) break;
          this.respawns.push([
            tick,
            seat,
            roundToInt(ev.shieldUntil, 1),
            roundToInt(ev.x, 10),
            roundToInt(ev.z, 10),
            roundToInt(ev.r, 100),
          ]);
          this.respawnCount[seat] += 1;
          break;
        }
        case 'pickup': {
          const seat = this.seatOf(ev.holeId);
          const code = PICKUP_CODES[ev.pickupType];
          if (seat >= 0 && code !== undefined) this.pickups.push([tick, seat, code]);
          break;
        }
        default:
          break;
      }
    }

    for (const ent of step.changedEntities) {
      if (!ent.active) continue;
      const info = this.entityInfo.get(ent.id);
      if (!info?.isRebuild) continue;
      this.rebuildEvents.push([
        tick,
        info.isTowerRebuild ? BALANCE_REBUILD_EVENT.towerKind : BALANCE_REBUILD_EVENT.terraceKind,
        BALANCE_REBUILD_EVENT.spawned,
        -1,
        info.lot,
      ]);
    }

    for (let i = 0; i < n; i++) {
      const delta = finiteNum(seats[i].score) - finiteNum(preScore[i]);
      const residual = delta - knownPoints[i];
      if (Number.isFinite(residual) && Math.abs(residual) > 1e-9) {
        this.phaseOf(i, tick).otherPoints += residual;
      }
    }

    this.recordMilestones(tick);

    const completedFrames = tick + 1;
    if (completedFrames % BALANCE_SAMPLE_INTERVAL_TICKS === 0) {
      this.appendSample(tick);
      this.appendWorldSample(tick);
    }
  }

  /** 小游戏暂停帧（advancePause 前）调用：发现新轮次并快照结算前分数。 */
  beforePause(party: PartyDirector, nowMs: number): void {
    if (this.closedFlag) return;
    if (!party.paused) return;
    const probe = this.seatIds[0];
    if (probe === undefined) return;
    const view = party.view(probe, nowMs);
    const game = view.game;
    if (!game) return;
    if (this.activeGame && this.activeGame.id !== game.id) {
      this.completeActiveGame(this.match.seats.map((s) => finiteNum(s.score)));
    }
    if (this.handledGames.has(game.id)) return;
    if (!this.activeGame) {
      this.activeGame = {
        id: game.id,
        gameId: game.game,
        tick: normalizeTick(this.match.tick),
        beforeScores: this.match.seats.map((s) => finiteNum(s.score)),
        cancelled: false,
        recorded: false,
      };
    }
    if (game.results !== undefined && this.activeGame.id === game.id) {
      this.activeGame.cancelled = !!game.cancelled;
    }
  }

  private completeActiveGame(currentScores: number[]): void {
    const active = this.activeGame;
    if (!active || active.recorded) {
      this.activeGame = null;
      return;
    }
    const deltas = active.beforeScores.map((before, i) => {
      const after = finiteNum(currentScores[i]);
      const raw = after - before;
      return Object.is(raw, -0) ? 0 : raw;
    });
    this.games.push([active.tick, active.gameId, deltas, active.cancelled ? 1 : 0]);
    for (let i = 0; i < deltas.length; i++) {
      if (deltas[i] !== 0) this.phaseOf(i, active.tick).partyPoints += deltas[i];
    }
    active.recorded = true;
    this.handledGames.add(active.id);
    this.activeGame = null;
  }

  /** 小游戏暂停帧（advancePause 后）调用：捕获结算/取消，跨暂停帧不重记不漏记。 */
  afterPause(party: PartyDirector, nowMs: number): void {
    if (this.closedFlag) return;
    const active = this.activeGame;
    if (!active) return;
    let game: ReturnType<PartyDirector['view']>['game'];
    if (party.paused) {
      const probe = this.seatIds[0];
      if (probe !== undefined) game = party.view(probe, nowMs).game;
    }
    const sameGame = !!game && game.id === active.id;
    if (sameGame && game && game.results !== undefined) {
      active.cancelled = !!game.cancelled;
    }
    const ended = !party.paused || !sameGame;
    const settled = sameGame && !!game && game.results !== undefined;
    const scores = this.match.seats.map((s) => finiteNum(s.score));
    if (!active.recorded && (settled || ended)) {
      this.completeActiveGame(scores);
    } else if (ended) {
      this.activeGame = null;
    }
    this.recordMilestones(normalizeTick(this.match.tick));
  }

  recordPenalty(tick: number, ownerSeat: number, targetSeat: number, kind: string): void {
    if (this.closedFlag) return;
    const code = BALANCE_PENALTY_CODES[kind];
    if (code === undefined) return;
    const n = this.match.seats.length;
    if (!Number.isInteger(ownerSeat) || ownerSeat < 0 || ownerSeat >= n) return;
    if (!Number.isInteger(targetSeat) || targetSeat < 0 || targetSeat >= n) return;
    this.penalties.push([normalizeTick(tick), targetSeat, ownerSeat, code]);
  }

  /** 结束/放弃/停服时生成不可再修改的最终记录；重复调用返回 null。 */
  finalize(reason: BalanceReason): BalanceRecord | null {
    if (this.closedFlag) return null;
    this.closedFlag = true;
    const match = this.match;
    const lastTick = normalizeTick(match.tick);
    const ticks = match.tick >= 0 ? Math.floor(match.tick) + 1 : 0;

    this.recordMilestones(lastTick);
    this.appendSample(lastTick);
    this.appendWorldSample(lastTick);

    let rankBySeat: Map<number, number> | null = null;
    if (reason === 'finished' && match.result) {
      rankBySeat = new Map();
      for (const entry of match.result.ranking) {
        if (typeof entry.seat === 'number' && typeof entry.rank === 'number') {
          rankBySeat.set(entry.seat, entry.rank);
        }
      }
    }

    const seats: BalanceSeatRecord[] = match.seats.map((s, i) => {
      const spawn = this.spawns[i];
      return {
        seat: s.index,
        human: this.initialHuman[i],
        score: finiteNum(s.score),
        rank: rankBySeat ? rankBySeat.get(s.index) ?? null : null,
        kills: this.killCount[i],
        deaths: this.deathCount[i],
        capTick: this.capTick[i],
        towerEats: this.towerEats[i],
        buildingEats: this.buildingEats[i],
        landmarkEats: this.landmarkEats[i],
        smallEats: this.smallEats[i],
        goldCrates: Math.max(0, Math.floor(finiteNum(s.goldCrates))),
        rebuiltEats: this.rebuiltEats[i],
        respawnCount: this.respawnCount[i],
        firstTicks: this.firstTicks[i].map((v) => (v === null ? null : v)),
        spawnX10: spawn ? spawn[1] : 0,
        spawnZ10: spawn ? spawn[2] : 0,
        takeoverTick: this.takeoverTick[i],
        disconnectTick: this.disconnectTick[i],
        aiControlled: s.aiControlled,
        offline: s.offline,
      };
    });

    const eatPhases: number[][] = [];
    const entries = [...this.phaseStats.values()]
      .filter(hasPhaseStats)
      .sort((a, b) => a.phase - b.phase || a.seat - b.seat);
    for (const p of entries) {
      eatPhases.push([
        p.phase,
        p.seat,
        p.smallCount,
        p.buildingCount,
        p.towerCount,
        p.landmarkCount,
        p.goldCount,
        p.rebuiltCount,
        finiteNum(p.smallPoints),
        finiteNum(p.buildingPoints),
        finiteNum(p.towerPoints),
        finiteNum(p.landmarkPoints),
        finiteNum(p.goldPoints),
        finiteNum(p.rebuiltPoints),
        finiteNum(p.opponentPoints),
        finiteNum(p.partyPoints),
        finiteNum(p.otherPoints),
      ]);
    }

    const rb = match.getRebuildStats();
    const rebuildSummary: Record<string, number> = {
      slots: rb.slots,
      terraceSlots: rb.terraceSlots,
      towerSlots: rb.towerSlots,
      eatenSources: rb.eatenSources,
      consumedTotal: rb.consumedTotal,
      rebuiltTotal: rb.rebuiltTotal,
      activeRebuilt: rb.activeRebuilt,
      terraceRebuiltTotal: rb.terraceRebuiltTotal,
      towerRebuiltTotal: rb.towerRebuiltTotal,
      pendingReady: rb.pendingReady,
      maxCyclesPerSlot: rb.maxCyclesPerSlot,
      maxActive: rb.maxActive,
      maxPerCheck: rb.maxPerCheck,
      towerActiveCap: rb.towerActiveCap,
    };

    const layoutMapVersion =
      typeof match.layout.mapVersion === 'number' && Number.isFinite(match.layout.mapVersion)
        ? match.layout.mapVersion
        : MAPGEN_VERSION;
    const record: BalanceRecord = {
      v: 1,
      startedAt: this.startedAt,
      reason,
      ticks,
      hz: BALANCE_RECORD_HZ,
      seed: finiteNum(match.seed),
      rules: buildBalanceRules(layoutMapVersion),
      seats,
      seatNames: this.seatNames.slice(),
      samples: this.samples.map((r) => r.slice()),
      kills: this.kills.map((r) => r.slice()),
      respawns: this.respawns.map((r) => r.slice()),
      games: this.games.map(
        (g) => [g[0], g[1], g[2].slice(), g[3]] as [number, string, number[], number],
      ),
      spawns: this.spawns.map((r) => r.slice()),
      seatEvents: this.seatEvents.map((r) => r.slice()),
      pickups: this.pickups.map((r) => r.slice()),
      penalties: this.penalties.map((r) => r.slice()),
      eatPhases,
      rebuildEvents: this.rebuildEvents.map((r) => r.slice()),
      rebuildSummary,
      worldSamples: this.worldSamples.map((r) => r.slice()),
    };
    return record;
  }
}
