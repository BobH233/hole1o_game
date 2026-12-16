// 多人实局重建供给基准（离线确定性脚本代理，不是真人遥测；只通过真实 Match 的移动输入驱动，不写分数/半径/坐标）。
//
// 用法（仓库根目录下）：
//   cd server && node --import tsx test/rebuilding-bench.ts
//   cd server && node --import tsx test/rebuilding-bench.ts --seats 2,4,8 --seeds 11,23,37,53,71,89
//   cd server && node --import tsx test/rebuilding-bench.ts --rebuild off          # 关闭重建对照（仅本脚本内拦截 step）
//   cd server && node --import tsx test/rebuilding-bench.ts --json                  # 机器可读汇总
//
// 口径：
// - 真实 Match + buildRoundLayout（默认开启小物补给，不关闭任何真实规则），2/4/8 个真人席位，20Hz 逐帧真实移动输入；
// - 每 0.3s 重新找目标：优先吃“可吃的大楼”（house/building/tall/landmark，含重建中档楼/塔楼），没有可吃大楼才吃小物；
// - 不同席位混合 4 种确定性路线人格（贪最近楼、贪高分/大体积楼、顺时针绕城环、逆时针绕城环），避免所有人同路；
// - 可吃判定与 Match 一致：size <= seat.r * EAT_RATIO；
// - 最后 60s = [60,120]s，最后 30s = [90,120]s；断粮时间只累计“存活且当前有 0 栋可吃大楼”的连续时长，
//   死亡/等待复活帧既不计时也不会被算入断粮时长（并会打断连续断粮段）；
// - 离开再回来（回访）：同址相邻两代重建（原楼→第 1 次重建，或第 N 次重建→第 N+1 次重建）由同一席位吞掉，
//   从吞掉上一代到吞掉下一代之间该席位持续存活（无死亡/等待复活）、无位置瞬移，且存活期间曾离该地块中心 >= 18 单位；
// - 半径封顶 = 首次达到 MAX_RADIUS(5.45)，耗时只统计触顶席位（未触顶为删失样本）。
//
// 样本限制：脚本代理不是真人样本；固定有限种子；单局时长 120s；直线趋近目标、不做人类绕路/犹豫；
// 不能替代真实玩家遥测，只用于同地图同参数下隔离对比重建规则改动。

import { EAT_RATIO, MAX_RADIUS } from '../../src/game/sim/constants';
import * as rebuildingModule from '../../src/game/sim/rebuilding';
import {
  LAST_FRAME,
  MOVE_MODEL,
  PLAYER_COLORS,
  TICK_RATE,
} from '../../shared/protocol';
import type { EntityDef, RoundLayout } from '../../shared/protocol';
import { buildRoundLayout } from '../src/layout';
import { Match, type MatchSeatConfig } from '../src/match';

const DT = 1 / TICK_RATE;
const BUILDING_KINDS = new Set(['house', 'building', 'tall', 'landmark']);
const ORDINARY_KINDS = new Set(['house', 'building', 'tall']);
const WINDOWS = [
  { key: 'last60', start: 60, end: 120 },
  { key: 'last30', start: 90, end: 120 },
] as const;
type WindowKey = (typeof WINDOWS)[number]['key'];

const DEFAULT_SEEDS = [11, 23, 37, 53, 71, 89];
const DEFAULT_SEATS = [2, 4, 8];
const LEAVE_DISTANCE = 18;
// 合法单帧位移上界（当前最终移速含 boost）：约 0.88u/帧；留 1.5x 余量，超过即视为瞬移/传送。
const MAX_LEGIT_TARGET_SPEED = Math.max(
  MOVE_MODEL.baseSpeed + MOVE_MODEL.radiusSpeed * MOVE_MODEL.minRadius,
  MOVE_MODEL.baseSpeed + MOVE_MODEL.radiusSpeed * MOVE_MODEL.maxRadius,
) * MOVE_MODEL.boostFactor;
const TELEPORT_STEP_LIMIT = MAX_LEGIT_TARGET_SPEED * DT * 1.5;
const MILESTONES = [2.35, 3.3, 4.35, MAX_RADIUS] as const;
const MILESTONE_LABELS = ['2.35', '3.30', '4.35', '5.45(cap)'] as const;

/** 初版重建规则（12s 冷却、同时 3 栋、每次 2 栋、一地一次、窗口 35%-85%）的导出常量快照，
 *  仅用于运行时标注当前工作区规则是否已经变化/加速，不参与模拟。 */
const INITIAL_REBUILD_RULE_CONSTANTS: Record<string, number | string | boolean> = {
  REBUILD_ACTIVE_OVERLAP_MARGIN: 0.1,
  REBUILD_CHECK_INTERVAL_SECONDS: 2,
  REBUILD_COOLDOWN_SECONDS: 12,
  REBUILD_EVENT_CLEARANCE: 1.4,
  REBUILD_HOLE_SAFE_BASE: 7,
  REBUILD_HOLE_SAFE_FOOTPRINT_FACTOR: 0.5,
  REBUILD_HOLE_SAFE_PER_RADIUS: 1.4,
  REBUILD_ID_PREFIX: 'rebuild_',
  REBUILD_MAX_ACTIVE: 3,
  REBUILD_MAX_PER_CHECK: 2,
  REBUILD_MIN_SPACING: 14,
  REBUILD_MOVING_CAR_CLEARANCE: 2.4,
  REBUILD_PED_CLEARANCE: 3,
  REBUILD_PICKUP_CLEARANCE: 0.9,
  REBUILD_TERRACE_HEIGHT_MAX: 9,
  REBUILD_TERRACE_HEIGHT_MIN: 6,
  REBUILD_TERRACE_SCORE_MAX: 480,
  REBUILD_TERRACE_SCORE_MIN: 340,
  REBUILD_TERRACE_SIZE_MAX: 3.35,
  REBUILD_TERRACE_SIZE_MIN: 2.35,
  REBUILD_TERRACE_VARIANT: 'renewal_terrace',
  REBUILD_TOWER_HEIGHT_MAX: 16,
  REBUILD_TOWER_HEIGHT_MIN: 13,
  REBUILD_TOWER_SCORE_MAX: 900,
  REBUILD_TOWER_SCORE_MIN: 760,
  REBUILD_TOWER_SIZE_MAX: 5.1,
  REBUILD_TOWER_SIZE_MIN: 4.35,
  REBUILD_TOWER_VARIANT: 'renewal_tower',
  REBUILD_WINDOW_END_FRACTION: 0.85,
  REBUILD_WINDOW_START_FRACTION: 0.35,
};

interface Args {
  seats: number[];
  seeds: number[];
  rebuild: 'on' | 'off';
  thinkSec: number;
  json: boolean;
  label: string | null;
}

function parseArgs(): Args {
  const args: Args = {
    seats: DEFAULT_SEATS,
    seeds: DEFAULT_SEEDS,
    rebuild: 'on',
    thinkSec: 0.3,
    json: false,
    label: null,
  };
  for (let i = 2; i < process.argv.length; i++) {
    const k = process.argv[i];
    const v = process.argv[i + 1];
    if (k === '--seats' && v) {
      args.seats = v.split(',').map(Number).filter((n) => Number.isFinite(n));
      i++;
    } else if (k === '--seeds' && v) {
      args.seeds = v.split(',').map(Number).filter((n) => Number.isFinite(n));
      i++;
    } else if (k === '--rebuild' && v) {
      args.rebuild = v === 'off' ? 'off' : 'on';
      i++;
    } else if (k === '--think' && v) {
      args.thinkSec = Math.max(0.05, Number(v) || 0.3);
      i++;
    } else if (k === '--json') {
      args.json = true;
    } else if (k === '--label' && v) {
      args.label = v;
      i++;
    }
  }
  return args;
}

function collectRuleConstants(): {
  constants: Record<string, number | string | boolean>;
  hash: string;
  initial: boolean;
  changed: string[];
  added: string[];
} {
  const constants: Record<string, number | string | boolean> = {};
  const mod = rebuildingModule as unknown as Record<string, unknown>;
  for (const key of Object.keys(rebuildingModule).sort()) {
    if (!key.startsWith('REBUILD_')) continue;
    const v = mod[key];
    if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') constants[key] = v;
  }
  const serialized = JSON.stringify(constants);
  let h = 0x811c9dc5;
  for (let i = 0; i < serialized.length; i++) {
    h ^= serialized.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  const changed: string[] = [];
  const added: string[] = [];
  for (const [key, value] of Object.entries(constants)) {
    if (!(key in INITIAL_REBUILD_RULE_CONSTANTS)) added.push(key);
    else if (INITIAL_REBUILD_RULE_CONSTANTS[key] !== value) {
      changed.push(`${key}=${String(value)} (initial ${String(INITIAL_REBUILD_RULE_CONSTANTS[key])})`);
    }
  }
  const removed = Object.keys(INITIAL_REBUILD_RULE_CONSTANTS).filter((k) => !(k in constants));
  for (const key of removed) changed.push(`${key}<absent> (initial ${String(INITIAL_REBUILD_RULE_CONSTANTS[key])})`);
  return {
    constants,
    hash: (h >>> 0).toString(16),
    initial: changed.length === 0 && added.length === 0,
    changed,
    added,
  };
}

function disableRebuilding(): void {
  const mod = rebuildingModule as unknown as {
    RebuildingSystem?: { prototype: { step: (view: unknown) => unknown } };
  };
  if (!mod.RebuildingSystem) throw new Error('RebuildingSystem export missing; cannot disable rebuilding');
  mod.RebuildingSystem.prototype.step = () => [];
}

function isRebuildEntity(def: EntityDef | undefined): boolean {
  if (!def) return false;
  return def.id.startsWith('rebuild_') || def.variant.startsWith('renewal_');
}

function isOriginalOrdinary(def: EntityDef): boolean {
  return !isRebuildEntity(def) && ORDINARY_KINDS.has(def.kind);
}

function isRebuildTower(def: EntityDef | undefined, variant: string): boolean {
  if (def) return def.variant.includes('tower') || def.kind === 'tall';
  return variant.includes('tower');
}

type Persona = 'hunter' | 'big-game' | 'cw-loop' | 'ccw-loop';
const PERSONA_CYCLE: Persona[] = ['hunter', 'big-game', 'cw-loop', 'ccw-loop'];

function personaFor(seed: number, seatIndex: number, seatCount: number): Persona {
  if (seatCount === 2) return seatIndex === 0 ? 'hunter' : 'ccw-loop';
  const offset = ((seed % 4) + 4) % 4;
  return PERSONA_CYCLE[(seatIndex + offset) % 4];
}

interface LoopPlan {
  points: Array<{ x: number; z: number }>;
  index: number;
  direction: 1 | -1;
}

function nearestWaypointIndex(plan: LoopPlan, x: number, z: number): number {
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i < plan.points.length; i++) {
    const d = Math.hypot(plan.points[i].x - x, plan.points[i].z - z);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

function makeLoopPlan(
  layout: RoundLayout,
  seed: number,
  seatIndex: number,
  seatCount: number,
  direction: 1 | -1,
  start: { x: number; z: number },
): LoopPlan {
  const b = layout.bounds;
  const cx = (b.minX + b.maxX) / 2;
  const cz = (b.minZ + b.maxZ) / 2;
  const halfX = (b.maxX - b.minX) / 2;
  const halfZ = (b.maxZ - b.minZ) / 2;
  const inset = 10 + ((seatIndex + (seed >>> 0)) % 3) * 3;
  const rx = Math.max(12, halfX - inset - (seatIndex % 2) * 4);
  const rz = Math.max(12, halfZ - inset - (seatIndex % 2) * 4);
  const n = 8;
  const phase = ((seatIndex + (seed % 5) * 0.37) / Math.max(2, seatCount)) * Math.PI * 2;
  const points: Array<{ x: number; z: number }> = [];
  for (let i = 0; i < n; i++) {
    const ang = phase + direction * ((i * Math.PI * 2) / n);
    points.push({ x: cx + Math.cos(ang) * rx, z: cz + Math.sin(ang) * rz });
  }
  const plan: LoopPlan = { points, index: 0, direction };
  plan.index = nearestWaypointIndex(plan, start.x, start.z);
  return plan;
}

interface SeatAgent {
  persona: Persona;
  loop: LoopPlan;
  targetEntityId: string | null;
  useWaypoint: boolean;
  forceThink: boolean;
  wasAlive: boolean;
}

interface MatchContext {
  match: Match;
  buildingDefs: EntityDef[];
  foodDefs: EntityDef[];
}

function selectTarget(
  persona: Persona,
  seat: { x: number; z: number; r: number },
  match: Match,
  ctx: MatchContext,
): EntityDef | null {
  const rLimit = seat.r * EAT_RATIO + 1e-9;
  const loopLimited = persona === 'cw-loop' || persona === 'ccw-loop';
  const buildingLimit = loopLimited ? 34 : Infinity;
  let bestBuilding: EntityDef | null = null;
  let bestBuildingScore = -Infinity;
  for (const def of ctx.buildingDefs) {
    const st = match.entities[def.id];
    if (!st || !st.active) continue;
    if (def.size > rLimit) continue;
    const d = Math.hypot(st.x - seat.x, st.z - seat.z);
    if (d > buildingLimit) continue;
    const score = persona === 'big-game'
      ? (def.score + 200 * def.size * def.size) / (d + 6)
      : -d + def.size * 0.01;
    if (score > bestBuildingScore) {
      bestBuildingScore = score;
      bestBuilding = def;
    }
  }
  if (bestBuilding) return bestBuilding;

  const foodLimit = loopLimited ? 20 : Infinity;
  let bestFood: EntityDef | null = null;
  let bestFoodScore = -Infinity;
  for (const def of ctx.foodDefs) {
    const st = match.entities[def.id];
    if (!st || !st.active) continue;
    if (def.size > rLimit) continue;
    const d = Math.hypot(st.x - seat.x, st.z - seat.z);
    if (d > foodLimit) continue;
    const score = persona === 'big-game'
      ? (def.score + 30 * def.size * def.size) / (d + 4)
      : -d + def.size * 0.01;
    if (score > bestFoodScore) {
      bestFoodScore = score;
      bestFood = def;
    }
  }
  return bestFood;
}

function directionTo(x: number, z: number, tx: number, tz: number): { moveX: number; moveZ: number } {
  const dx = tx - x;
  const dz = tz - z;
  const d = Math.hypot(dx, dz);
  if (d < 0.05) return { moveX: 0, moveZ: 0 };
  return { moveX: dx / d, moveZ: dz / d };
}

function advanceWaypoint(plan: LoopPlan, seat: { x: number; z: number }): { x: number; z: number } {
  for (let guard = 0; guard < 3; guard++) {
    const p = plan.points[plan.index];
    if (Math.hypot(seat.x - p.x, seat.z - p.z) >= 4.5) break;
    plan.index = (plan.index + 1) % plan.points.length;
  }
  return plan.points[plan.index];
}

interface LotRevisitTrack {
  /** 上一代被吞建筑：0 = 原楼，>=1 = 第 N 次重建。 */
  generation: number;
  /** 吞掉上一代建筑的席位。 */
  seatIndex: number;
  eatFrame: number;
  lotX: number;
  lotZ: number;
  leftArea: boolean;
  /** 吞掉上一代后是否持续存活且无瞬移；死亡/等待复活/瞬移都会置 false。 */
  valid: boolean;
  invalidReason: 'death' | 'teleport' | null;
  lastX: number;
  lastZ: number;
}

interface WindowAcc {
  start: number;
  end: number;
  frameSamples: number;
  aliveSamples: number;
  eatableSum: number;
  eatableOrdinarySum: number;
  hasEatableSamples: number;
  worldEatableUnionSum: number;
  activeRebuildSum: number;
  activeOriginalOrdinarySum: number;
  eatenOriginalOrdinary: number;
  eatenOriginalLandmark: number;
  eatenRebuildTerrace: number;
  eatenRebuildTower: number;
  rebuildActivations: number;
  rebuildTowerActivations: number;
  rebuildEats: number;
  sourceEaterAteRebuild: number;
  leaveReturnEats: number;
}

function makeWindowAcc(start: number, end: number): WindowAcc {
  return {
    start,
    end,
    frameSamples: 0,
    aliveSamples: 0,
    eatableSum: 0,
    eatableOrdinarySum: 0,
    hasEatableSamples: 0,
    worldEatableUnionSum: 0,
    activeRebuildSum: 0,
    activeOriginalOrdinarySum: 0,
    eatenOriginalOrdinary: 0,
    eatenOriginalLandmark: 0,
    eatenRebuildTerrace: 0,
    eatenRebuildTower: 0,
    rebuildActivations: 0,
    rebuildTowerActivations: 0,
    rebuildEats: 0,
    sourceEaterAteRebuild: 0,
    leaveReturnEats: 0,
  };
}

function inWindow(t: number, acc: { start: number; end: number }): boolean {
  // Sample end-of-frame state on (start, end]: first window sample is start+0.05s, giving exact 60s/30s windows.
  return t > acc.start + 1e-9 && t <= acc.end + 1e-9;
}

interface OverallCounts {
  eatenOriginalOrdinary: number;
  eatenOriginalLandmark: number;
  eatenRebuildTerrace: number;
  eatenRebuildTower: number;
  rebuildActivations: number;
  rebuildTowerActivations: number;
  rebuildEats: number;
  sourceEaterAteRebuild: number;
  leaveReturnEats: number;
}

interface SeatRun {
  index: number;
  persona: Persona;
  maxGap: Record<WindowKey, number>;
  hadEatable: Record<WindowKey, boolean>;
  r60: number;
  r90: number;
  r120: number;
  finalR: number;
  capTime: number | null;
  milestoneTimes: Array<number | null>;
}

interface RunResult {
  seed: number;
  seats: number;
  seatRuns: SeatRun[];
  windows: Record<WindowKey, WindowAcc>;
  overall: OverallCounts;
}

function makeSeats(count: number): MatchSeatConfig[] {
  return Array.from({ length: count }, (_, i) => {
    const c = PLAYER_COLORS[i % PLAYER_COLORS.length];
    return {
      playerId: `p${i}`,
      name: `P${i}`,
      isHuman: true,
      colorId: c.id,
      colorA: c.colorA,
      colorB: c.colorB,
      colorC: c.colorC,
    };
  });
}

function runMatch(seed: number, seatCount: number, args: Args): RunResult {
  const layout = buildRoundLayout(seed);
  const seats = makeSeats(seatCount);
  const match = new Match({
    roomId: 'REBUILDBENCH',
    matchId: `m_rebuild_bench_${seed}_${seatCount}`,
    seed,
    layout,
    seats,
  });

  const defs = layout.entities;
  const defById = new Map(defs.map((d) => [d.id, d]));
  const originalOrdinary = defs.filter(isOriginalOrdinary);
  const originalLandmark = defs.filter((d) => !isRebuildEntity(d) && d.kind === 'landmark');
  const rebuildDefs = defs.filter(isRebuildEntity);
  const buildingDefs = defs.filter((d) => BUILDING_KINDS.has(d.kind) || isRebuildEntity(d));
  const foodDefs = defs.filter((d) => !BUILDING_KINDS.has(d.kind) && !isRebuildEntity(d)
    && d.kind !== 'gold' && d.kind !== 'cargo' && d.kind !== 'drop');

  const originalByCoord = new Map<string, string>();
  for (const d of [...originalOrdinary, ...originalLandmark]) {
    originalByCoord.set(`${d.x.toFixed(3)},${d.z.toFixed(3)}`, d.id);
  }
  const rebuildSourceMap = new Map<string, string>();
  for (const d of rebuildDefs) {
    const key = `${d.x.toFixed(3)},${d.z.toFixed(3)}`;
    const sourceId = originalByCoord.get(key)
      ?? (d.id.startsWith('rebuild_') ? d.id.slice('rebuild_'.length) : undefined);
    if (sourceId) rebuildSourceMap.set(d.id, sourceId);
  }

  const seatIndexByPlayerId = new Map(match.seats.map((s) => [s.playerId, s.index]));
  const windowAcc: Record<WindowKey, WindowAcc> = {
    last60: makeWindowAcc(60, 120),
    last30: makeWindowAcc(90, 120),
  };
  const overall: OverallCounts = {
    eatenOriginalOrdinary: 0,
    eatenOriginalLandmark: 0,
    eatenRebuildTerrace: 0,
    eatenRebuildTower: 0,
    rebuildActivations: 0,
    rebuildTowerActivations: 0,
    rebuildEats: 0,
    sourceEaterAteRebuild: 0,
    leaveReturnEats: 0,
  };

  const agents: SeatAgent[] = match.seats.map((s, i) => {
    const persona = personaFor(seed, i, seatCount);
    const direction = persona === 'ccw-loop' ? -1 : 1;
    return {
      persona,
      loop: makeLoopPlan(layout, seed, i, seatCount, direction, { x: s.x, z: s.z }),
      targetEntityId: null,
      useWaypoint: true,
      forceThink: true,
      wasAlive: true,
    };
  });
  const ctx: MatchContext = { match, buildingDefs, foodDefs };
  const thinkFrames = Math.max(1, Math.round(args.thinkSec * TICK_RATE));

  const seatMaxGap: Array<Record<WindowKey, number>> = match.seats.map(() => ({ last60: 0, last30: 0 }));
  const seatCurGap: Array<Record<WindowKey, number>> = match.seats.map(() => ({ last60: 0, last30: 0 }));
  const seatHadEatable: Array<Record<WindowKey, boolean>> = match.seats.map(() => ({ last60: false, last30: false }));
  const seatMilestones: Array<Array<number | null>> = match.seats.map(() => MILESTONES.map(() => null));
  const seatCapTime: Array<number | null> = match.seats.map(() => null);
  let r60: number[] = match.seats.map((s) => s.r);
  let r90: number[] = match.seats.map((s) => s.r);
  let r120: number[] = match.seats.map((s) => s.r);

  // 原楼吞食者（用于 sourceEaterAteRebuild 口径）与同址相邻代回访跟踪分离，避免多轮重建共用静态 ID 时串代。
  const originalEaterBySource = new Map<string, number>();
  const lotCenterBySource = new Map<string, { x: number; z: number }>();
  for (const d of originalOrdinary) lotCenterBySource.set(d.id, { x: d.x, z: d.z });
  const lotRevisitBySource = new Map<string, LotRevisitTrack>();
  const rebuildGenerationByDef = new Map<string, number>(rebuildDefs.map((d) => [d.id, 0]));
  const rebuildActivePrev = new Map<string, boolean>(rebuildDefs.map((d) => [d.id, false]));
  const setLotRevisitBaseline = (
    sourceId: string,
    generation: number,
    seatIndex: number,
    frame: number,
  ): void => {
    const seat = match.seats[seatIndex];
    const center = lotCenterBySource.get(sourceId) ?? { x: seat.x, z: seat.z };
    lotRevisitBySource.set(sourceId, {
      generation,
      seatIndex,
      eatFrame: frame,
      lotX: center.x,
      lotZ: center.z,
      leftArea: false,
      valid: true,
      invalidReason: null,
      lastX: seat.x,
      lastZ: seat.z,
    });
  };

  for (let frame = 0; frame <= LAST_FRAME; frame++) {
    const inputs: Record<string, { moveX: number; moveZ: number }> = {};
    for (const s of match.seats) {
      const agent = agents[s.index];
      if (!s.alive) {
        agent.targetEntityId = null;
        agent.useWaypoint = true;
        agent.wasAlive = false;
        continue;
      }
      if (!agent.wasAlive) {
        agent.forceThink = true;
        agent.wasAlive = true;
      }
      if (frame % thinkFrames === 0 || agent.forceThink) {
        agent.forceThink = false;
        const chosen = selectTarget(agent.persona, s, match, ctx);
        if (chosen) {
          agent.targetEntityId = chosen.id;
          agent.useWaypoint = false;
        } else {
          if (!agent.useWaypoint) {
            agent.loop.index = nearestWaypointIndex(agent.loop, s.x, s.z);
          }
          agent.targetEntityId = null;
          agent.useWaypoint = true;
        }
      }
      let dir = { moveX: 0, moveZ: 0 };
      if (!agent.useWaypoint && agent.targetEntityId) {
        const st = match.entities[agent.targetEntityId];
        const def = defById.get(agent.targetEntityId);
        if (st && st.active && def && def.size <= s.r * EAT_RATIO + 1e-9) {
          dir = directionTo(s.x, s.z, st.x, st.z);
        } else {
          agent.targetEntityId = null;
          agent.useWaypoint = true;
          agent.loop.index = nearestWaypointIndex(agent.loop, s.x, s.z);
        }
      }
      if (agent.useWaypoint) {
        const wp = advanceWaypoint(agent.loop, s);
        dir = directionTo(s.x, s.z, wp.x, wp.z);
      }
      inputs[s.playerId] = dir;
    }

    const out = match.stepFrame(frame, inputs);
    const tSec = (frame + 1) / TICK_RATE;

    // 回访连续性验证：先按本帧结束时的存活/位置检查上一代吞楼席位。
    // 死亡/等待复活或位置瞬移（超过合法单帧位移上界）会使该代回访证据失效；存活连续且离地块中心 >= LEAVE_DISTANCE 记为已离开。
    for (const track of lotRevisitBySource.values()) {
      if (!track.valid) continue;
      const seat = match.seats[track.seatIndex];
      if (!seat.alive) {
        track.valid = false;
        track.invalidReason = 'death';
        continue;
      }
      const stepDist = Math.hypot(seat.x - track.lastX, seat.z - track.lastZ);
      if (stepDist > TELEPORT_STEP_LIMIT) {
        track.valid = false;
        track.invalidReason = 'teleport';
        continue;
      }
      track.lastX = seat.x;
      track.lastZ = seat.z;
      if (Math.hypot(seat.x - track.lotX, seat.z - track.lotZ) >= LEAVE_DISTANCE) {
        track.leftArea = true;
      }
    }

    // 事件：吞食原楼/地标/重建楼，记录实际被吞与同址相邻代离开再回来证据。
    for (const ev of out.events) {
      if (ev.type !== 'eat') continue;
      const eaterIndex = seatIndexByPlayerId.get(ev.holeId);
      if (eaterIndex === undefined) continue;
      const def = defById.get(ev.entityId);
      const rebuild = def ? isRebuildEntity(def) : (ev.entityId.startsWith('rebuild_') || ev.variant.startsWith('renewal_'));
      const origOrdinary = def ? isOriginalOrdinary(def) : (!rebuild && ORDINARY_KINDS.has(ev.kind));
      const origLandmark = def ? (!isRebuildEntity(def) && def.kind === 'landmark') : (!rebuild && ev.kind === 'landmark');

      if (origOrdinary) {
        if (!originalEaterBySource.has(ev.entityId)) {
          originalEaterBySource.set(ev.entityId, eaterIndex);
        }
        // 原楼作为该地块第 0 代基线，供后续第一次重建的回访判定。
        setLotRevisitBaseline(ev.entityId, 0, eaterIndex, frame);
        overall.eatenOriginalOrdinary++;
        for (const w of WINDOWS) {
          if (inWindow(tSec, windowAcc[w.key])) windowAcc[w.key].eatenOriginalOrdinary++;
        }
      } else if (origLandmark) {
        overall.eatenOriginalLandmark++;
        for (const w of WINDOWS) {
          if (inWindow(tSec, windowAcc[w.key])) windowAcc[w.key].eatenOriginalLandmark++;
        }
      }
      if (rebuild) {
        const tower = isRebuildTower(def, ev.variant);
        const sourceId = def ? rebuildSourceMap.get(def.id) : undefined;
        const originalEaterIndex = sourceId ? originalEaterBySource.get(sourceId) : undefined;
        const sourceEaterSame = originalEaterIndex === eaterIndex;
        const prevTrack = sourceId ? lotRevisitBySource.get(sourceId) : undefined;
        // 重建体静态 ID 可跨轮复用：只在“上一代→当前代”相邻时比较，且必须同一席位。
        const observedGen = def ? (rebuildGenerationByDef.get(def.id) ?? 0) : 0;
        const eatGen = observedGen > 0 ? observedGen : prevTrack ? prevTrack.generation + 1 : 1;
        const adjacentPrev = !!prevTrack && prevTrack.generation === eatGen - 1;
        const sameSeatPrev = adjacentPrev && prevTrack!.seatIndex === eaterIndex;
        const leftReturn = sameSeatPrev && prevTrack!.valid && prevTrack!.leftArea;
        if (tower) overall.eatenRebuildTower++;
        else overall.eatenRebuildTerrace++;
        overall.rebuildEats++;
        if (sourceEaterSame) overall.sourceEaterAteRebuild++;
        if (leftReturn) overall.leaveReturnEats++;
        for (const w of WINDOWS) {
          if (!inWindow(tSec, windowAcc[w.key])) continue;
          const acc = windowAcc[w.key];
          if (tower) acc.eatenRebuildTower++;
          else acc.eatenRebuildTerrace++;
          acc.rebuildEats++;
          if (sourceEaterSame) acc.sourceEaterAteRebuild++;
          if (leftReturn) acc.leaveReturnEats++;
        }
        // 当前代成为下一次重建的“上一代”基线（重新开始连续存活/离开判定）。
        if (sourceId) setLotRevisitBaseline(sourceId, eatGen, eaterIndex, frame);
      }
    }

    // 重建体活跃状态转换（支持当前规则的同址有限多轮重建；静态 ID 每次重新激活都记为新一代）。
    let activeRebuildNow = 0;
    for (const def of rebuildDefs) {
      const active = match.entities[def.id]?.active ?? false;
      if (active) activeRebuildNow++;
      const prev = rebuildActivePrev.get(def.id) ?? false;
      if (active && !prev) {
        rebuildGenerationByDef.set(def.id, (rebuildGenerationByDef.get(def.id) ?? 0) + 1);
        const tower = isRebuildTower(def, def.variant);
        overall.rebuildActivations++;
        if (tower) overall.rebuildTowerActivations++;
        for (const w of WINDOWS) {
          if (!inWindow(tSec, windowAcc[w.key])) continue;
          windowAcc[w.key].rebuildActivations++;
          if (tower) windowAcc[w.key].rebuildTowerActivations++;
        }
      }
      rebuildActivePrev.set(def.id, active);
    }
    let activeOrigOrdNow = 0;
    for (const def of originalOrdinary) {
      if (match.entities[def.id]?.active) activeOrigOrdNow++;
    }

    // 每个存活席位当前可吃大楼数（所有大楼/普通楼），以及全图被任一存活玩家可吃的唯一大楼数。
    const activeBuildings: EntityDef[] = [];
    for (const def of buildingDefs) {
      const st = match.entities[def.id];
      if (st && st.active) activeBuildings.push(def);
    }
    const aliveSeats = match.seats.filter((s) => s.alive);
    let worldUnion = 0;
    for (const def of activeBuildings) {
      for (const s of aliveSeats) {
        if (def.size <= s.r * EAT_RATIO + 1e-9) {
          worldUnion++;
          break;
        }
      }
    }
    const eatableBySeat = new Array<number>(match.seats.length).fill(0);
    const eatableOrdinaryBySeat = new Array<number>(match.seats.length).fill(0);
    for (const s of match.seats) {
      if (!s.alive) continue;
      const limit = s.r * EAT_RATIO + 1e-9;
      for (const def of activeBuildings) {
        if (def.size <= limit) {
          eatableBySeat[s.index]++;
          if (ORDINARY_KINDS.has(def.kind)) eatableOrdinaryBySeat[s.index]++;
        }
      }
    }

    // 半径里程碑 / 封顶 / 不变量检查。
    for (const s of match.seats) {
      if (!Number.isFinite(s.r) || !Number.isFinite(s.x) || !Number.isFinite(s.z)) {
        throw new Error(`non-finite seat state seed=${seed} seats=${seatCount} frame=${frame}`);
      }
      if (s.r > MAX_RADIUS + 1e-6) {
        throw new Error(`radius exceeded cap seed=${seed} seats=${seatCount} frame=${frame} r=${s.r}`);
      }
      for (let k = 0; k < MILESTONES.length; k++) {
        if (seatMilestones[s.index][k] === null && s.r >= MILESTONES[k] - 1e-9) {
          seatMilestones[s.index][k] = tSec;
        }
      }
      if (seatCapTime[s.index] === null && s.r >= MAX_RADIUS - 1e-9) {
        seatCapTime[s.index] = tSec;
      }
    }

    for (const w of WINDOWS) {
      const acc = windowAcc[w.key];
      if (!inWindow(tSec, acc)) continue;
      acc.frameSamples++;
      acc.worldEatableUnionSum += worldUnion;
      acc.activeRebuildSum += activeRebuildNow;
      acc.activeOriginalOrdinarySum += activeOrigOrdNow;
      for (const s of match.seats) {
        if (!s.alive) {
          // 死亡/等待复活帧：不计入存活样本、不计断粮时长，并打断当前连续断粮段（死亡等待不并入断粮）。
          seatCurGap[s.index][w.key] = 0;
          continue;
        }
        acc.aliveSamples++;
        const count = eatableBySeat[s.index];
        acc.eatableSum += count;
        acc.eatableOrdinarySum += eatableOrdinaryBySeat[s.index];
        if (count > 0) {
          acc.hasEatableSamples++;
          seatHadEatable[s.index][w.key] = true;
          seatCurGap[s.index][w.key] = 0;
        } else {
          seatCurGap[s.index][w.key] += DT;
          if (seatCurGap[s.index][w.key] > seatMaxGap[s.index][w.key]) {
            seatMaxGap[s.index][w.key] = seatCurGap[s.index][w.key];
          }
        }
      }
    }

    if (frame === Math.round(60 * TICK_RATE) - 1) r60 = match.seats.map((s) => s.r);
    if (frame === Math.round(90 * TICK_RATE) - 1) r90 = match.seats.map((s) => s.r);
    if (frame === LAST_FRAME) r120 = match.seats.map((s) => s.r);
  }

  if (args.rebuild === 'off' && overall.rebuildActivations > 0) {
    throw new Error(`rebuild=off control still had ${overall.rebuildActivations} activations`);
  }

  const seatRuns: SeatRun[] = match.seats.map((s, i) => ({
    index: i,
    persona: agents[i].persona,
    maxGap: { last60: seatMaxGap[i].last60, last30: seatMaxGap[i].last30 },
    hadEatable: { last60: seatHadEatable[i].last60, last30: seatHadEatable[i].last30 },
    r60: r60[i] ?? s.r,
    r90: r90[i] ?? s.r,
    r120: r120[i] ?? s.r,
    finalR: s.r,
    capTime: seatCapTime[i],
    milestoneTimes: seatMilestones[i].map((v) => v),
  }));

  return { seed, seats: seatCount, seatRuns, windows: windowAcc, overall };
}

function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN;
}

function median(xs: number[]): number {
  if (!xs.length) return NaN;
  const a = [...xs].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

function p90(xs: number[]): number {
  if (!xs.length) return NaN;
  const a = [...xs].sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.ceil(0.9 * a.length) - 1)];
}

function fixed(v: number, digits = 2): string {
  return Number.isFinite(v) ? v.toFixed(digits) : '-';
}

interface WindowSummary {
  window: WindowKey;
  frameSamples: number;
  alivePlayerSamples: number;
  meanEatablePerAlivePlayer: number;
  meanEatableOrdinaryPerAlivePlayer: number;
  meanWorldEatableUnionPerFrame: number;
  hasEatablePlayerShare: number;
  seatsEverHadEatable: number;
  seatRuns: number;
  eaten: {
    originalOrdinary: { total: number; perMatch: number };
    originalLandmark: { total: number; perMatch: number };
    originalTotal: { total: number; perMatch: number };
    rebuildTerrace: { total: number; perMatch: number };
    rebuildTower: { total: number; perMatch: number };
    rebuildTotal: { total: number; perMatch: number };
  };
  rebuildActivations: { total: number; perMatch: number; towerTotal: number };
  meanActiveRebuildPerFrame: number;
  meanActiveOriginalOrdinaryPerFrame: number;
  maxNoFoodGapSec: number;
  meanNoFoodGapSec: number;
  p90NoFoodGapSec: number;
  rebuildEats: number;
  sourceEaterAteRebuild: number;
  leaveReturnEats: number;
  leaveReturnShareOfRebuildEats: number;
  leaveReturnPerMatch: number;
}

interface RadiusSummary {
  meanR60: number;
  meanR90: number;
  meanR120: number;
  meanFinalR: number;
  minFinalR: number;
  maxFinalR: number;
  capHitSeats: number;
  seatRuns: number;
  capHitShare: number;
  capTimeMeanHitOnly: number;
  capTimeMedianHitOnly: number;
  capTimeP90HitOnly: number;
  capTimeMaxHitOnly: number;
  milestones: Array<{
    label: string;
    hitSeats: number;
    meanHitOnly: number;
    medianHitOnly: number;
  }>;
}

interface GroupSummary {
  seats: number;
  matches: number;
  seatRuns: number;
  windows: Record<WindowKey, WindowSummary>;
  radius: RadiusSummary;
  overall: {
    eatenOriginalOrdinary: number;
    eatenOriginalLandmark: number;
    eatenRebuildTerrace: number;
    eatenRebuildTower: number;
    rebuildActivations: number;
    rebuildTowerActivations: number;
    rebuildEats: number;
    sourceEaterAteRebuild: number;
    leaveReturnEats: number;
  };
}

function summarizeWindow(runs: RunResult[], key: WindowKey): WindowSummary {
  const matches = runs.length;
  const seatRunsAll = runs.flatMap((r) => r.seatRuns);
  let frameSamples = 0;
  let aliveSamples = 0;
  let eatableSum = 0;
  let eatableOrdinarySum = 0;
  let hasEatableSamples = 0;
  let worldUnion = 0;
  let activeRebuild = 0;
  let activeOrig = 0;
  let eatenOrigOrd = 0;
  let eatenOrigLm = 0;
  let eatenRebTerrace = 0;
  let eatenRebTower = 0;
  let activations = 0;
  let towerActivations = 0;
  let rebuildEats = 0;
  let sourceEaterAte = 0;
  let leaveReturn = 0;
  for (const r of runs) {
    const acc = r.windows[key];
    frameSamples += acc.frameSamples;
    aliveSamples += acc.aliveSamples;
    eatableSum += acc.eatableSum;
    eatableOrdinarySum += acc.eatableOrdinarySum;
    hasEatableSamples += acc.hasEatableSamples;
    worldUnion += acc.worldEatableUnionSum;
    activeRebuild += acc.activeRebuildSum;
    activeOrig += acc.activeOriginalOrdinarySum;
    eatenOrigOrd += acc.eatenOriginalOrdinary;
    eatenOrigLm += acc.eatenOriginalLandmark;
    eatenRebTerrace += acc.eatenRebuildTerrace;
    eatenRebTower += acc.eatenRebuildTower;
    activations += acc.rebuildActivations;
    towerActivations += acc.rebuildTowerActivations;
    rebuildEats += acc.rebuildEats;
    sourceEaterAte += acc.sourceEaterAteRebuild;
    leaveReturn += acc.leaveReturnEats;
  }
  const gaps = seatRunsAll.map((s) => s.maxGap[key]);
  const hadEver = seatRunsAll.filter((s) => s.hadEatable[key]).length;
  return {
    window: key,
    frameSamples,
    alivePlayerSamples: aliveSamples,
    meanEatablePerAlivePlayer: aliveSamples ? eatableSum / aliveSamples : NaN,
    meanEatableOrdinaryPerAlivePlayer: aliveSamples ? eatableOrdinarySum / aliveSamples : NaN,
    meanWorldEatableUnionPerFrame: frameSamples ? worldUnion / frameSamples : NaN,
    hasEatablePlayerShare: aliveSamples ? hasEatableSamples / aliveSamples : NaN,
    seatsEverHadEatable: hadEver,
    seatRuns: seatRunsAll.length,
    eaten: {
      originalOrdinary: { total: eatenOrigOrd, perMatch: eatenOrigOrd / matches },
      originalLandmark: { total: eatenOrigLm, perMatch: eatenOrigLm / matches },
      originalTotal: { total: eatenOrigOrd + eatenOrigLm, perMatch: (eatenOrigOrd + eatenOrigLm) / matches },
      rebuildTerrace: { total: eatenRebTerrace, perMatch: eatenRebTerrace / matches },
      rebuildTower: { total: eatenRebTower, perMatch: eatenRebTower / matches },
      rebuildTotal: {
        total: eatenRebTerrace + eatenRebTower,
        perMatch: (eatenRebTerrace + eatenRebTower) / matches,
      },
    },
    rebuildActivations: { total: activations, perMatch: activations / matches, towerTotal: towerActivations },
    meanActiveRebuildPerFrame: frameSamples ? activeRebuild / frameSamples : NaN,
    meanActiveOriginalOrdinaryPerFrame: frameSamples ? activeOrig / frameSamples : NaN,
    maxNoFoodGapSec: gaps.length ? Math.max(...gaps) : 0,
    meanNoFoodGapSec: gaps.length ? mean(gaps) : 0,
    p90NoFoodGapSec: gaps.length ? p90(gaps) : 0,
    rebuildEats,
    sourceEaterAteRebuild: sourceEaterAte,
    leaveReturnEats: leaveReturn,
    leaveReturnShareOfRebuildEats: rebuildEats ? leaveReturn / rebuildEats : 0,
    leaveReturnPerMatch: leaveReturn / matches,
  };
}

function summarizeRadius(runs: RunResult[]): RadiusSummary {
  const seatRunsAll = runs.flatMap((r) => r.seatRuns);
  const caps = seatRunsAll.map((s) => s.capTime).filter((t): t is number => t !== null);
  const milestones = MILESTONES.map((_, k) => {
    const hits = seatRunsAll
      .map((s) => s.milestoneTimes[k])
      .filter((t): t is number => t !== null);
    return {
      label: MILESTONE_LABELS[k],
      hitSeats: hits.length,
      meanHitOnly: hits.length ? mean(hits) : NaN,
      medianHitOnly: hits.length ? median(hits) : NaN,
    };
  });
  return {
    meanR60: mean(seatRunsAll.map((s) => s.r60)),
    meanR90: mean(seatRunsAll.map((s) => s.r90)),
    meanR120: mean(seatRunsAll.map((s) => s.r120)),
    meanFinalR: mean(seatRunsAll.map((s) => s.finalR)),
    minFinalR: seatRunsAll.length ? Math.min(...seatRunsAll.map((s) => s.finalR)) : NaN,
    maxFinalR: seatRunsAll.length ? Math.max(...seatRunsAll.map((s) => s.finalR)) : NaN,
    capHitSeats: caps.length,
    seatRuns: seatRunsAll.length,
    capHitShare: seatRunsAll.length ? caps.length / seatRunsAll.length : 0,
    capTimeMeanHitOnly: caps.length ? mean(caps) : NaN,
    capTimeMedianHitOnly: caps.length ? median(caps) : NaN,
    capTimeP90HitOnly: caps.length ? p90(caps) : NaN,
    capTimeMaxHitOnly: caps.length ? Math.max(...caps) : NaN,
    milestones,
  };
}

function summarizeGroup(seats: number, runs: RunResult[]): GroupSummary {
  const totalOverall = runs.reduce<OverallCounts>((acc, r) => ({
    eatenOriginalOrdinary: acc.eatenOriginalOrdinary + r.overall.eatenOriginalOrdinary,
    eatenOriginalLandmark: acc.eatenOriginalLandmark + r.overall.eatenOriginalLandmark,
    eatenRebuildTerrace: acc.eatenRebuildTerrace + r.overall.eatenRebuildTerrace,
    eatenRebuildTower: acc.eatenRebuildTower + r.overall.eatenRebuildTower,
    rebuildActivations: acc.rebuildActivations + r.overall.rebuildActivations,
    rebuildTowerActivations: acc.rebuildTowerActivations + r.overall.rebuildTowerActivations,
    rebuildEats: acc.rebuildEats + r.overall.rebuildEats,
    sourceEaterAteRebuild: acc.sourceEaterAteRebuild + r.overall.sourceEaterAteRebuild,
    leaveReturnEats: acc.leaveReturnEats + r.overall.leaveReturnEats,
  }), {
    eatenOriginalOrdinary: 0,
    eatenOriginalLandmark: 0,
    eatenRebuildTerrace: 0,
    eatenRebuildTower: 0,
    rebuildActivations: 0,
    rebuildTowerActivations: 0,
    rebuildEats: 0,
    sourceEaterAteRebuild: 0,
    leaveReturnEats: 0,
  });
  return {
    seats,
    matches: runs.length,
    seatRuns: runs.reduce((n, r) => n + r.seatRuns.length, 0),
    windows: {
      last60: summarizeWindow(runs, 'last60'),
      last30: summarizeWindow(runs, 'last30'),
    },
    radius: summarizeRadius(runs),
    overall: totalOverall,
  };
}

function formatWindow(ws: WindowSummary): string[] {
  const e = ws.eaten;
  return [
    `  ${ws.window === 'last60' ? 'last 60s [60,120]' : 'last 30s [90,120]'}:`,
    `    activeEatableBuildings: perAlivePlayer=${fixed(ws.meanEatablePerAlivePlayer)} (ordinaryOnly=${fixed(ws.meanEatableOrdinaryPerAlivePlayer)}), worldUniqueEatable/frame=${fixed(ws.meanWorldEatableUnionPerFrame)}`,
    `    hasEatablePlayerShare=${(ws.hasEatablePlayerShare * 100).toFixed(1)}% of alive player-frames; seatsEverHadEatable=${ws.seatsEverHadEatable}/${ws.seatRuns}`,
    `    eatenPerMatch: originalOrdinary=${fixed(e.originalOrdinary.perMatch)} (total ${e.originalOrdinary.total}), originalLandmark=${fixed(e.originalLandmark.perMatch)} (total ${e.originalLandmark.total}), originalTotal=${fixed(e.originalTotal.perMatch)} (total ${e.originalTotal.total}), rebuildTerrace=${fixed(e.rebuildTerrace.perMatch)} (total ${e.rebuildTerrace.total}), rebuildTower=${fixed(e.rebuildTower.perMatch)} (total ${e.rebuildTower.total}), rebuildTotal=${fixed(e.rebuildTotal.perMatch)} (total ${e.rebuildTotal.total})`,
    `    rebuildActivationsPerMatch=${fixed(ws.rebuildActivations.perMatch)} (total ${ws.rebuildActivations.total}, tower ${ws.rebuildActivations.towerTotal}); activeRebuilt/frame=${fixed(ws.meanActiveRebuildPerFrame)}; activeOriginalOrdinary/frame=${fixed(ws.meanActiveOriginalOrdinaryPerFrame)}`,
    `    maxNoFoodGapSec: max=${fixed(ws.maxNoFoodGapSec)} meanPerSeat=${fixed(ws.meanNoFoodGapSec)} p90=${fixed(ws.p90NoFoodGapSec)} (alive-only; dead/respawn-wait frames excluded and break continuous gap)`,
    `    leaveReturn: rebuildEats=${ws.rebuildEats}, sourceEaterAteRebuild=${ws.sourceEaterAteRebuild}, nonDeathLeft>=${LEAVE_DISTANCE}u&returnedEat=${ws.leaveReturnEats} (${(ws.leaveReturnShareOfRebuildEats * 100).toFixed(1)}% of rebuildEats, ${fixed(ws.leaveReturnPerMatch)}/match; adjacent same-lot generation only, excludes death/respawn/teleport)`,
  ];
}

function buildReport(args: Args, rule: ReturnType<typeof collectRuleConstants>) {
  const groups: GroupSummary[] = [];
  for (const seats of args.seats) {
    const runs: RunResult[] = [];
    for (const seed of args.seeds) runs.push(runMatch(seed, seats, args));
    groups.push(summarizeGroup(seats, runs));
  }
  const label = args.label ?? (
    args.rebuild === 'off'
      ? 'rebuild-off-control'
      : rule.initial
        ? 'initial-rules-12s-3active-once'
        : 'changed-or-accelerated-rules'
  );
  return {
    meta: {
      label,
      rebuildMode: args.rebuild,
      ruleSignature: rule.hash,
      initialRules: rule.initial,
      rulesChangedFromInitial12s3ActiveOnce: !rule.initial,
      changedRuleConstants: rule.changed,
      addedRuleConstants: rule.added,
      ruleConstants: rule.constants,
      options: {
        seats: args.seats,
        seeds: args.seeds,
        thinkSec: args.thinkSec,
        supplyEnabled: true,
        tickRate: TICK_RATE,
        durationSec: (LAST_FRAME + 1) / TICK_RATE,
        movementOnlyInput: true,
      },
      definitions: {
        buildingKinds: [...BUILDING_KINDS],
        ordinaryBuildingKinds: [...ORDINARY_KINDS],
        eatableRule: 'def.size <= seat.r * EAT_RATIO',
        activeEatableBuildings: 'mean per alive player-frame of active eatable building entities; worldUniqueEatable = unique active buildings eatable by >=1 alive seat',
        eaten: 'actual Match eat events; original = non-rebuild building entities; rebuild = rebuild_*/renewal_* entities; static rebuild IDs are reused across finite cycles, each activation counts as a new generation',
        maxNoFoodGapSec: 'longest continuous alive time with zero active eatable buildings inside window (per seat); dead/respawn-wait frames are not counted in duration and reset/break an ongoing gap',
        leaveReturn: `same-lot ADJACENT generations only (original -> rebuild cycle 1, or rebuild cycle N -> N+1; static rebuild ID generation tracked by activation): the same seat swallowed the immediately preceding generation and the next rebuilt copy, remained continuously alive with no death/respawn wait between them, never exceeded plausible per-frame move step (> ${fixed(TELEPORT_STEP_LIMIT, 2)}u/frame invalidates as teleport), and left the lot center >= ${LEAVE_DISTANCE} units while alive before returning`,
        sourceEaterAteRebuild: 'eater of the original source building also swallowed any rebuilt copy at the same lot (not restricted to adjacent generation; diagnostic only)',
        radiusCap: 'first time reaching MAX_RADIUS; cap time mean/median/p90 only over seats that hit cap (censored otherwise)',
      },
      limitations: [
        'deterministic scripted movement agents, not human telemetry',
        'finite fixed seed sample and 120s rounds',
        'straight-line target approach without human hesitation/detours',
        'measurement only: no score/radius/position mutation, only per-frame move inputs to real Match',
      ],
    },
    groups,
  };
}

function printText(report: ReturnType<typeof buildReport>): void {
  const m = report.meta;
  const lines: string[] = [];
  lines.push(`# rebuilding-bench label=${m.label} rebuild=${m.rebuildMode} ruleHash=${m.ruleSignature} initialRules=${m.initialRules}`);
  lines.push(`# ruleStatus: ${m.initialRules ? 'INITIAL (12s cooldown, max 3 active, 2/check, once per lot, window 35%-85%)' : 'CHANGED from initial 12s/3active/once snapshot (accelerated or custom; see constants)'}`);
  if (m.changedRuleConstants.length) lines.push(`# changedRuleConstants: ${m.changedRuleConstants.join('; ')}`);
  if (m.addedRuleConstants.length) lines.push(`# addedRuleConstants: ${m.addedRuleConstants.join(', ')}`);
  lines.push(`# config: seats=${m.options.seats.join(',')} seeds=${m.options.seeds.join(',')} think=${m.options.thinkSec}s supply=default(${m.options.supplyEnabled}) rebuild=${m.rebuildMode}`);
  lines.push(`# movement: real Match 20Hz per-frame move inputs only; mixed personas hunter/big-game/cw-loop/ccw-loop; prioritize eatable buildings`);
  lines.push(`# windows: last60=[60,120]s last30=[90,120]s; noFoodGap=alive-only time with zero eatable buildings; dead/respawn-wait frames excluded and break gap; coverage=hasEatablePlayerShare of alive player-frames`);
  lines.push(`# leaveReturn: same-lot adjacent generation + same seat + continuous alive (no death/respawn/teleport >${fixed(TELEPORT_STEP_LIMIT, 2)}u/frame) + left>=${LEAVE_DISTANCE}u before returning eat`);
  lines.push(`# limitations: ${m.limitations.join('; ')}`);
  for (const g of report.groups) {
    lines.push('');
    lines.push(`## seats=${g.seats} matches=${g.matches} seatRuns=${g.seatRuns}`);
    for (const w of WINDOWS) lines.push(...formatWindow(g.windows[w.key]));
    const r = g.radius;
    lines.push(`  radius & cap (whole 0-120s): meanR@60/90/120=${fixed(r.meanR60)}/${fixed(r.meanR90)}/${fixed(r.meanR120)} finalMean=${fixed(r.meanFinalR)} finalRange=${fixed(r.minFinalR)}..${fixed(r.maxFinalR)}`);
    lines.push(`    capHit=${r.capHitSeats}/${r.seatRuns} (${(r.capHitShare * 100).toFixed(1)}%) capTime(hit-only) mean=${fixed(r.capTimeMeanHitOnly)} median=${fixed(r.capTimeMedianHitOnly)} p90=${fixed(r.capTimeP90HitOnly)} max=${fixed(r.capTimeMaxHitOnly)}`);
    lines.push(`    milestones(hit/mean/median): ${r.milestones.map((ms) => `${ms.label}:${ms.hitSeats}/${r.seatRuns} ${fixed(ms.meanHitOnly)}s/${fixed(ms.medianHitOnly)}s`).join(' | ')}`);
    const o = g.overall;
    lines.push(`  wholeMatch [0,120] totals: originalOrdinary=${o.eatenOriginalOrdinary} originalLandmark=${o.eatenOriginalLandmark} rebuildTerrace=${o.eatenRebuildTerrace} rebuildTower=${o.eatenRebuildTower} rebuildActivations=${o.rebuildActivations} (tower ${o.rebuildTowerActivations}) sourceEaterAteRebuild=${o.sourceEaterAteRebuild} leaveReturnEats=${o.leaveReturnEats}`);
  }
  console.log(lines.join('\n'));
}

function main(): void {
  const args = parseArgs();
  const rule = collectRuleConstants();
  if (args.rebuild === 'off') disableRebuilding();
  const report = buildReport(args, rule);
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  printText(report);
  console.log('');
  console.log('# rerun: cd server && node --import tsx test/rebuilding-bench.ts'
    + ` --seats ${args.seats.join(',')} --seeds ${args.seeds.join(',')} --think ${args.thinkSec}`
    + (args.rebuild === 'off' ? ' --rebuild off' : ''));
}

main();
