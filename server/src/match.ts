// 权威联机对局引擎（与传输层无关，纯帧驱动，可在测试中逐 tick 复现）。
//
// 每帧顺序（帧 f = 0..2399）：
//   1. 帧初到期：道具/连击/复活/保护、行人车辆再生、道具再生、1700 金箱预告、1800 金箱落地
//   2. 保存本帧判定快照：r0、保护、boost/double/magnet 状态
//   3. 行驶车辆沿路线前进；玩家按输入/AI 移动（仅边界钳制，可自由穿过场景物）；行人行走/受惊/逃离/回路线
//   4. 玩家互吞：按帧初半径降序逐组处理；同目标先半径大、再中心近、最后席位；已死亡者不得争抢
//   5. 城市物品 / 金箱争抢：最近的合格幸存者，等距按席位号；积分与成长此时统一更新
//   6. 道具争抢：最近的合格幸存者，等距按席位号；T+1 帧起生效
//   7. 帧 2399 结束后冻结结算；不存在帧 2400

import {
  EAT_RATIO,
  LEVELS,
  MAX_RADIUS,
  levelForRadius,
  scoreMultiplier,
} from '../../src/game/sim/constants';
import { RebuildingSystem, isRebuildDef, type RebuildStats } from '../../src/game/sim/rebuilding';
import {
  balancedAIAccel,
  balancedAIChaseWeight,
  balancedAISpeed,
  balancedAIThinkDelay,
  balancedGrowthArea,
} from './balance';
import {
  COMBO_WINDOW_FRAMES,
  GOLD_CRATE_SCORE,
  GOLD_PREVIEW_FRAME,
  GOLD_SPAWN_FRAME,
  HOLE_EAT_RATIO,
  INPUT_TTL_FRAMES,
  LAST_FRAME,
  MAGNET_RANGE_BASE,
  MAGNET_RANGE_PER_RADIUS,
  MAX_MATCH_SEATS,
  MIN_ROOM_HUMANS,
  MOVE_MODEL,
  OPPONENT_EAT_SCORE,
  PICKUP_COLLECT_RADIUS,
  PICKUP_DURATION_FRAMES,
  PICKUP_RESPAWN_FRAMES,
  PROTECT_FRAMES,
  RESPAWN_DELAY_FRAMES,
  RESPAWN_RADIUS_FACTOR,
  NET_START_RADIUS,
  TAKEOVER_AI,
  TICK_MS,
  approachVelocity,
  normalizeMoveInput,
  targetVelocityFor,
} from '../../shared/protocol';
import {
  SupplyManager,
  isSmallPropDef,
  type SupplyStats,
} from './supply';
import {
  P04_SPEED_FACTOR,
  P04_TURN_MIN_COS,
  P07_CLEAR_ITEMS,
  P09_CANDY_DURATION_FRAMES,
  P09_CANDY_SCORE,
  P09_DISTANCE_PER_CANDY,
  P09_MAX_CANDIES,
  PENALTY_DURATION_FRAMES,
  isP07AllowedProp,
  isPenaltyId,
  type PenaltyEffectRuntime,
} from './penalties';
import type { Candy, PartyResult, PenaltyEffect, PenaltyId } from '../../shared/party';
import type {
  DeltaMessage,
  EntityDef,
  EntityKind,
  FullSnapshot,
  FullYouInfo,
  GoldCratePosition,
  GoldSpawnDef,
  HoleDelta,
  MatchRankingEntry,
  MatchResult,
  MatchSeatInfo,
  NetEntityState,
  NetEvent,
  NetHoleState,
  NetPickupState,
  PedMode,
  PickupType,
  RoundLayout,
} from '../../shared/protocol';

export interface MatchSeatConfig {
  playerId: string;
  name: string;
  /** 原始席位是否为真人。 */
  isHuman: boolean;
  colorId?: string;
  colorA: string;
  colorB: string;
  colorC: string;
  /** AI 补位席位参数；真人席位忽略。 */
  ai?: { aggression: number; caution: number; speed: number };
}

export interface MatchOptions {
  roomId: string;
  matchId: string;
  seed: number;
  layout: RoundLayout;
  /** 已按开局抽定的固定席位顺序排列（索引即 seat）。 */
  seats: MatchSeatConfig[];
  /** 仅基准/回归对照用：false 关闭权威小物补给（默认开启）。 */
  supplyEnabled?: boolean;
}

export interface AIState {
  targetId: string | null;
  wanderX: number;
  wanderZ: number;
  thinkAt: number;
  chaseId: string | null;
  threatId: string | null;
  panicUntil: number;
  aggression: number;
  caution: number;
  speed: number;
  stuckFrames: number;
  pushing: boolean;
  lastX: number;
  lastZ: number;
  lastPreyId: string | null;
  lastPreyAt: number;
}

export interface MatchSeat extends Omit<MatchSeatConfig, 'ai'> {
  index: number;
  colorId: string;
  isHuman: boolean;
  aiControlled: boolean;
  /** 真人掉线后等待重连（未接管）。 */
  offline: boolean;
  disconnectFrame: number | null;
  /** 被 AI 永久接管的帧（主动退出/超时）。 */
  takenOverAtFrame: number | null;
  /** 重连帧强制零输入（该帧方向归零且不采纳新输入）。 */
  zeroInputThrough: number | null;
  lastInputFrame: number | null;
  inputDx: number;
  inputDz: number;
  /** 被吞前半径，用于 T+60 复活计算。 */
  deathR: number;
  /** 小游戏结算时等待复活者暂存的复活半径（复活时优先使用并清空）。 */
  pendingPartyRespawnR: number | null;
  ai: AIState | null;
  // 运行时洞状态
  x: number;
  z: number;
  vx: number;
  vz: number;
  r: number;
  score: number;
  alive: boolean;
  respawnAt: number;
  shieldUntil: number;
  combo: number;
  comboUntil: number;
  magnetUntil: number;
  boostUntil: number;
  doubleUntil: number;
  level: number;
  eaten: number;
  buildingsEaten: number;
  opponentsEaten: number;
  goldCrates: number;
}

export interface EntityRuntime {
  id: string;
  active: boolean;
  x: number;
  z: number;
  rotY: number;
  respawnAt: number;
  dist?: number;
  dir?: 1 | -1;
  vx?: number;
  vz?: number;
  pedMode?: PedMode;
  reactUntil?: number;
  alertX?: number;
  alertZ?: number;
  threatHoleId?: string | null;
  fleeDirX?: number;
  fleeDirZ?: number;
  avoidSide?: 1 | -1;
}

interface PedTraits {
  walkSpeed: number;
  fleeSpeed: number;
  reaction: number;
  vision: number;
  avoidSide: 1 | -1;
}

interface PedObstacle {
  id: string;
  shape: 'aabb' | 'circle';
  hx: number;
  hz: number;
  r: number;
}

// 行人行为常量：与单机 src/game/sim/simulation.ts 当前语义对齐（20Hz 帧步长）。
const PED_RADIUS = 0.23;
const PED_LOOKAHEAD = 1.15;
const PED_AVOID_STEP = 0.82;
const PED_AVOID_MARGIN = 0.08;
const PED_TRIGGER_BASE = 2.75;
const PED_TRIGGER_PER_RADIUS = 1.1;
const PED_TRIGGER_MAX_RADIUS = 4.2;
const PED_KEEP_FACTOR = 1.34;
const PED_AVOID_BASE_ANGLES = [0.42, 0.78, 1.1, 1.4, 1.75, 2.1, 2.5, 3.05] as const;
/** Conservative axis prefilter margin (coordinates stay far below 1e3). */
const DIST_PREFILTER_MARGIN = 1e-9;
const PED_GRID_CELL = 4;

export interface StepOutput {
  tick: number;
  events: NetEvent[];
  /** 本帧状态真正变化的实体（被吃、再生、金箱激活）。 */
  changedEntities: NetEntityState[];
  /** 本帧结束时所有活跃行人/车辆的位置（可按频率随差量下发，例如 10Hz）。 */
  routeEntities: NetEntityState[];
  changedPickups: NetPickupState[];
  goldPreview?: GoldCratePosition[];
  goldActiveChanged?: boolean;
  ended: boolean;
  result: MatchResult | null;
}

interface RouteInternal {
  points: Array<[number, number]>;
  segLens: number[];
  total: number;
}

const PICKUP_TYPES: PickupType[] = ['magnet', 'boost', 'double'];
const PICKUP_UNTIL_KEY = {
  magnet: 'magnetUntil',
  boost: 'boostUntil',
  double: 'doubleUntil',
} as const;
const SMALL_KINDS = new Set<EntityKind>(['ped', 'prop', 'tree', 'car']);
const BUILDING_KINDS = new Set<EntityKind>(['house', 'building', 'tall', 'landmark']);
const DT = TICK_MS / 1000;
const EPS = 1e-9;
/** 复活选点：威胁距离差在此容差内视作安全性相当，优先附近仍有可吞小物的候选。 */
const RESPAWN_SAFETY_TOL = 2.0;

/** 仅用于输出快照的数值量化（内部模拟保持完整精度）。 */
function q(v: number, digits: number): number {
  if (!Number.isFinite(v)) return 0;
  const m = 10 ** digits;
  const r = Math.round(v * m) / m;
  return Object.is(r, -0) ? 0 : r;
}

type EventPayload = NetEvent extends infer E
  ? E extends { id: number; tick: number }
    ? Omit<E, 'id' | 'tick'>
    : never
  : never;
type PushEvent = (ev: EventPayload) => void;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function wrapAngle(a: number): number {
  return Math.atan2(Math.sin(a), Math.cos(a));
}

function turnToward(current: number, target: number, maxDelta: number): number {
  const delta = wrapAngle(target - current);
  return current + clamp(delta, -maxDelta, maxDelta);
}

function pedTriggerRadius(holeRadius: number, traits: PedTraits): number {
  return (PED_TRIGGER_BASE + Math.min(holeRadius, PED_TRIGGER_MAX_RADIUS) * PED_TRIGGER_PER_RADIUS) * traits.vision;
}

function approachPed(st: EntityRuntime, tvx: number, tvz: number, maxDelta: number): void {
  const vx = st.vx ?? 0;
  const vz = st.vz ?? 0;
  const dvx = tvx - vx;
  const dvz = tvz - vz;
  const dl = Math.hypot(dvx, dvz);
  if (dl <= maxDelta || dl < 1e-6) {
    st.vx = tvx;
    st.vz = tvz;
    return;
  }
  const k = maxDelta / dl;
  st.vx = vx + dvx * k;
  st.vz = vz + dvz * k;
}

/** 仅测试用：可在构造 Match 前微调参数（例如强制 AI 不行动）。 */
export class Match {
  readonly roomId: string;
  readonly matchId: string;
  readonly seed: number;
  readonly layout: RoundLayout;
  readonly seats: MatchSeat[];
  readonly bounds: RoundLayout['bounds'];
  /** 帧号 -> 已处理帧；帧 0 处理前为 -1。 */
  tick = -1;
  phase: 'playing' | 'ended' = 'playing';
  goldPreview: GoldCratePosition[] | null = null;
  goldActive = false;
  result: MatchResult | null = null;
  nextEventId = 1;

  readonly entities: Record<string, EntityRuntime> = {};
  readonly pickups: Record<string, { id: string; active: boolean; respawnAt: number }> = {};
  private readonly entityDefs: EntityDef[];
  private readonly entityDefById: Record<string, EntityDef> = {};
  private readonly routeDefs: EntityDef[] = [];
  private readonly pedRouteDefs: EntityDef[] = [];
  private readonly vehicleRouteDefs: EntityDef[] = [];
  private readonly pedTraits: Map<string, PedTraits> = new Map();
  private readonly pedObstacles: PedObstacle[] = [];
  private pedGrid: Array<number[] | undefined> = [];
  private pedGridNx = 0;
  private pedGridNz = 0;
  private pedGridBuilt = false;
  private readonly routes: Map<string, RouteInternal> = new Map();
  private readonly goldSpawns: GoldSpawnDef[];
  private readonly supply: SupplyManager;
  private readonly rebuilding: RebuildingSystem;
  private rngState: number;
  private penaltyEffect: PenaltyEffectRuntime | null = null;
  private penaltyCandies: Candy[] = [];
  private nextCandySeq = 0;

  constructor(opts: MatchOptions) {
    if (opts.seats.length < MIN_ROOM_HUMANS || opts.seats.length > MAX_MATCH_SEATS) {
      throw new Error(`match seats must be ${MIN_ROOM_HUMANS}..${MAX_MATCH_SEATS}`);
    }
    this.roomId = opts.roomId;
    this.matchId = opts.matchId;
    this.seed = opts.seed >>> 0;
    this.layout = opts.layout;
    this.bounds = opts.layout.bounds;
    this.rngState = (this.seed ^ 0x9e3779b9) >>> 0 || 0x1a2b3c4d;
    this.goldSpawns = opts.layout.goldSpawns.map((g) => ({ ...g }));

    for (const r of opts.layout.routes) {
      const segLens: number[] = [];
      let total = 0;
      for (let i = 0; i < r.points.length - 1; i++) {
        const l = Math.hypot(r.points[i + 1][0] - r.points[i][0], r.points[i + 1][1] - r.points[i][1]);
        segLens.push(l);
        total += l;
      }
      if (r.closed && r.points.length > 2) {
        const first = r.points[0];
        const last = r.points[r.points.length - 1];
        const l = Math.hypot(first[0] - last[0], first[1] - last[1]);
        segLens.push(l);
        total += l;
      }
      this.routes.set(r.id, { points: r.points.map((p) => [p[0], p[1]] as [number, number]), segLens, total });
    }

    this.entityDefs = opts.layout.entities;
    for (const def of this.entityDefs) {
      this.entityDefById[def.id] = def;
      if (def.routeId) this.routeDefs.push(def);
    }
    // 行人特征与局部障碍场：完全由本房布局数据推导，不使用/不修改 src 全局数组。
    for (const def of this.routeDefs) {
      if (def.kind === 'ped') {
        const n = parseInt(def.id.replace(/\D+/g, ''), 10) || 1;
        this.pedTraits.set(def.id, {
          walkSpeed: def.speed ?? 1.3,
          fleeSpeed: 2.9 + ((n * 3) % 5) * 0.12,
          reaction: 0.17 + ((n * 7) % 5) * 0.055,
          vision: 0.94 + ((n * 11) % 5) * 0.03,
          avoidSide: n % 2 === 0 ? 1 : -1,
        });
        this.pedRouteDefs.push(def);
      } else {
        this.vehicleRouteDefs.push(def);
      }
    }
    for (const def of this.entityDefs) {
      if (def.routeId) continue;
      if (def.kind === 'house' || def.kind === 'building' || def.kind === 'tall') {
        this.pedObstacles.push({ id: def.id, shape: 'aabb', hx: (def.w ?? 4) / 2, hz: (def.d ?? 4) / 2, r: 0 });
      } else if (def.kind === 'landmark') {
        const r = def.variant === 'landmark_ferris' ? 3.5 : def.variant === 'landmark_cupcake' ? 3.2 : 2.95;
        this.pedObstacles.push({ id: def.id, shape: 'circle', hx: 0, hz: 0, r });
      } else if (def.kind === 'tree') {
        this.pedObstacles.push({ id: def.id, shape: 'circle', hx: 0, hz: 0, r: 0.24 });
      } else if (def.kind === 'car') {
        // 路边静止车与可行走路线的车辆缺省为无 routeId 的静态实体；行驶车由路线驱动，不作为行人障碍。
        this.pedObstacles.push({ id: def.id, shape: 'circle', hx: 0, hz: 0, r: def.solidR });
      }
    }
    for (const def of this.entityDefs) {
      const route = def.routeId ? this.routes.get(def.routeId) : undefined;
      const pose = route ? this.sampleRouteInternal(route, def.startDist ?? 0) : { x: def.x, z: def.z, dx: 0, dz: 1 };
      const st: EntityRuntime = {
        id: def.id,
        active: def.kind !== 'gold' && !isRebuildDef(def),
        x: pose.x,
        z: pose.z,
        rotY: def.routeId ? Math.atan2(pose.dx, pose.dz) : def.rotY,
        respawnAt: 0,
        dist: def.routeId ? def.startDist ?? 0 : undefined,
        dir: def.routeId ? 1 : undefined,
      };
      this.entities[def.id] = st;
      if (def.kind === 'ped') this.initPedState(def, st, true);
    }
    for (const p of opts.layout.pickups) {
      this.pickups[p.id] = { id: p.id, active: true, respawnAt: 0 };
    }

    const spawns = opts.layout.initialSpawns;
    this.seats = opts.seats.map((cfg, index) => {
      const sp = spawns.length > 0 ? spawns[index % spawns.length] : { x: 0, z: 0 };
      const isHuman = cfg.isHuman;
      const aiControlled = !isHuman;
      const seat: MatchSeat = {
        ...cfg,
        index,
        colorId: cfg.colorId ?? '',
        isHuman,
        aiControlled,
        offline: false,
        disconnectFrame: null,
        takenOverAtFrame: null,
        zeroInputThrough: null,
        lastInputFrame: null,
        inputDx: 0,
        inputDz: 0,
        deathR: 0,
        pendingPartyRespawnR: null,
        ai: aiControlled ? this.makeAI(isHuman, cfg.ai, sp.x, sp.z) : null,
        x: sp.x,
        z: sp.z,
        vx: 0,
        vz: 0,
        r: NET_START_RADIUS,
        score: 0,
        alive: true,
        respawnAt: 0,
        shieldUntil: 0,
        combo: 0,
        comboUntil: 0,
        magnetUntil: 0,
        boostUntil: 0,
        doubleUntil: 0,
        level: 0,
        eaten: 0,
        buildingsEaten: 0,
        opponentsEaten: 0,
        goldCrates: 0,
      };
      return seat;
    });
    this.supply = new SupplyManager(opts.layout, this.seed, this.seats.length, opts.supplyEnabled !== false);
    this.rebuilding = new RebuildingSystem(opts.layout, this.seed, {
      mode: 'multiplayer',
      seatCount: this.seats.length,
    });
  }

  // -------------------------------------------------------------------------
  // 随机数（mulberry32，与单机同算法；状态随对局确定）
  // -------------------------------------------------------------------------

  private rand(): number {
    let t = (this.rngState = (this.rngState + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  private makeAI(
    isHuman: boolean,
    params: { aggression: number; caution: number; speed: number } | undefined,
    x: number,
    z: number,
  ): AIState {
    const p = isHuman ? TAKEOVER_AI : params ?? TAKEOVER_AI;
    return {
      targetId: null,
      wanderX: x,
      wanderZ: z,
      thinkAt: 2,
      chaseId: null,
      threatId: null,
      panicUntil: 0,
      aggression: p.aggression,
      caution: p.caution,
      speed: p.speed,
      stuckFrames: 0,
      pushing: false,
      lastX: x,
      lastZ: z,
      lastPreyId: null,
      lastPreyAt: -1000,
    };
  }

  private sampleRouteInternal(route: RouteInternal, dist: number): { x: number; z: number; dx: number; dz: number } {
    if (route.total <= 1e-9) {
      const p = route.points[0] ?? [0, 0];
      return { x: p[0], z: p[1], dx: 0, dz: 1 };
    }
    let d = dist % route.total;
    if (d < 0) d += route.total;
    for (let i = 0; i < route.segLens.length; i++) {
      const len = route.segLens[i];
      if (d <= len || i === route.segLens.length - 1) {
        const a = route.points[i];
        const b = route.points[i + 1] ?? route.points[0];
        const t = len > 1e-6 ? Math.min(1, d / len) : 0;
        return {
          x: a[0] + (b[0] - a[0]) * t,
          z: a[1] + (b[1] - a[1]) * t,
          dx: (b[0] - a[0]) / (len || 1),
          dz: (b[1] - a[1]) / (len || 1),
        };
      }
      d -= len;
    }
    return { x: 0, z: 0, dx: 0, dz: 1 };
  }

  private sampleRouteLocal(routeId: string, dist: number): { x: number; z: number; dx: number; dz: number } {
    const route = this.routes.get(routeId);
    if (!route) return { x: 0, z: 0, dx: 0, dz: 1 };
    return this.sampleRouteInternal(route, dist);
  }

  /** 最近路线点（与单机 projectRoute 同算法，但仅使用本房路线数据）。 */
  private projectRouteLocal(
    routeId: string,
    x: number,
    z: number,
  ): { x: number; z: number; dist: number; distToPath: number; dx: number; dz: number } {
    const route = this.routes.get(routeId);
    if (!route) return { x, z, dist: 0, distToPath: 0, dx: 0, dz: 1 };
    let best = { x, z, dist: 0, distToPath: Infinity, dx: 0, dz: 1 };
    let acc = 0;
    for (let i = 0; i < route.segLens.length; i++) {
      const len = route.segLens[i];
      const a = route.points[i];
      const b = route.points[i + 1] ?? route.points[0];
      const ux = (b[0] - a[0]) / (len || 1);
      const uz = (b[1] - a[1]) / (len || 1);
      const tRaw = (x - a[0]) * ux + (z - a[1]) * uz;
      const along = Math.max(0, Math.min(len, tRaw));
      const px = a[0] + ux * along;
      const pz = a[1] + uz * along;
      const d = Math.hypot(x - px, z - pz);
      if (d < best.distToPath) {
        best = { x: px, z: pz, dist: acc + along, distToPath: d, dx: ux, dz: uz };
      }
      acc += len;
    }
    if (best.distToPath === Infinity) best.distToPath = 0;
    return best;
  }

  // -------------------------------------------------------------------------
  // 连接控制（由服务端在帧初调用；测试可直接调用后 stepFrame）
  // -------------------------------------------------------------------------

  /** 第 D 帧判定断线：立即停止移动/归零输入，保留席位与 15 秒重连窗口。 */
  applyDisconnect(seatIndex: number, frame: number): void {
    const s = this.seats[seatIndex];
    if (!s || !s.isHuman || s.aiControlled) return;
    if (s.offline) return;
    s.offline = true;
    s.disconnectFrame = frame;
    s.lastInputFrame = null;
    s.inputDx = 0;
    s.inputDz = 0;
    s.vx = 0;
    s.vz = 0;
  }

  /**
   * 帧初处理到期接管：D+300 帧开始时仍未重连的真人席位永久交给 AI。
   * 即使同帧有重连请求，也必须在调用本方法之后处理，从而不再交还控制权。
   */
  processDeadlines(frame: number): number[] {
    const taken: number[] = [];
    for (const s of this.seats) {
      if (!s.isHuman || s.aiControlled || !s.offline || s.disconnectFrame === null) continue;
      if (frame >= s.disconnectFrame + 300) {
        s.offline = false;
        s.aiControlled = true;
        s.takenOverAtFrame = frame;
        s.lastInputFrame = null;
        s.inputDx = 0;
        s.inputDz = 0;
        s.vx = 0;
        s.vz = 0;
        this.clearPenaltyForSeatIndex(s.index);
        s.ai = this.makeAI(s.isHuman, undefined, s.x, s.z);
        taken.push(s.index);
      }
    }
    return taken;
  }

  /** 主动退出：直接交给 AI（保留分数与体型），本局不再交还。 */
  applyVoluntaryLeave(seatIndex: number, frame: number): boolean {
    const s = this.seats[seatIndex];
    if (!s || !s.isHuman || s.aiControlled) return false;
    s.offline = false;
    s.disconnectFrame = null;
    s.aiControlled = true;
    s.takenOverAtFrame = frame;
    s.lastInputFrame = null;
    s.inputDx = 0;
    s.inputDz = 0;
    s.vx = 0;
    s.vz = 0;
    this.clearPenaltyForSeatIndex(s.index);
    s.ai = this.makeAI(s.isHuman, undefined, s.x, s.z);
    return true;
  }

  /**
   * 帧初处理重连/接管连接（必须在 processDeadlines 之后调用）。
   * - 已 AI 接管：只允许观战接入，不交还控制权。
   * - 离线且在窗口内 / 在线替换：恢复控制；本帧方向归零、不移动，下一帧起接受输入。
   */
  applyReconnect(seatIndex: number, frame: number): { control: boolean; spectator: boolean } {
    const s = this.seats[seatIndex];
    if (!s) return { control: false, spectator: false };
    if (s.aiControlled) return { control: false, spectator: true };
    s.offline = false;
    s.disconnectFrame = null;
    s.zeroInputThrough = frame;
    s.lastInputFrame = null;
    s.inputDx = 0;
    s.inputDz = 0;
    s.vx = 0;
    s.vz = 0;
    return { control: true, spectator: false };
  }

  // -------------------------------------------------------------------------
  // 多人限定惩罚道具 / 小游戏分数体型结算（由服务器接入）
  // -------------------------------------------------------------------------

  /**
   * 施加一次惩罚效果（P01/P02/P04/P07/P08/P09/P10）。
   * - 仅可选择存活、未离开、非 AI、无护盾且当前无效果的真人目标。
   * - frame 为服务器当前帧号；效果从下一个未处理帧开始计时，重连保留。
   * - 成功返回 true；非法目标、已有效果或未知类型返回 false（不产生部分修改）。
   */
  applyPenalty(id: string, kind: PenaltyId, target: string, frame: number): boolean {
    if (this.phase !== 'playing') return false;
    if (typeof id !== 'string' || id.length === 0) return false;
    if (!isPenaltyId(kind)) return false;
    if (typeof target !== 'string' || target.length === 0) return false;
    if (!Number.isFinite(frame)) return false;
    const startFrame = Math.max(Math.floor(frame), this.tick + 1);
    if (this.penaltyEffect) {
      const existingTarget = this.seats[this.penaltyEffect.targetIndex];
      if (
        startFrame >= this.penaltyEffect.untilTick ||
        !existingTarget ||
        !existingTarget.alive ||
        !existingTarget.isHuman ||
        existingTarget.aiControlled
      ) {
        this.penaltyEffect = null;
      } else {
        return false;
      }
    }
    const seat = this.seats.find((s) => s.playerId === target);
    if (!seat) return false;
    if (!seat.isHuman || seat.aiControlled || !seat.alive) return false;
    if (startFrame < seat.shieldUntil) return false;
    const duration = PENALTY_DURATION_FRAMES[kind];
    const eff: PenaltyEffectRuntime = {
      id,
      kind,
      target,
      targetIndex: seat.index,
      untilTick: startFrame + duration,
    };
    if (kind === 'P07') eff.progress = 0;
    if (kind === 'P04') {
      const dir = this.penaltyDirectionBaseline(seat, startFrame);
      if (dir) {
        eff.turnDirX = dir.x;
        eff.turnDirZ = dir.z;
      }
    }
    if (kind === 'P09') {
      eff.distance = 0;
      eff.spawned = 0;
    }
    this.penaltyEffect = eff;
    return true;
  }

  /** 当前惩罚效果与场上糖果快照（返回副本，调用方修改不会影响权威状态）。 */
  penaltyState(): { effect?: PenaltyEffect; candies: Candy[] } {
    this.prunePenalties(this.tick);
    const out: { effect?: PenaltyEffect; candies: Candy[] } = {
      candies: this.penaltyCandies.map((c) => ({ ...c })),
    };
    const e = this.penaltyEffect;
    if (e) {
      const effect: PenaltyEffect = {
        id: e.id,
        kind: e.kind,
        target: e.target,
        untilTick: e.untilTick,
      };
      if (e.progress !== undefined) effect.progress = e.progress;
      out.effect = effect;
    }
    return out;
  }

  /**
   * 原子应用小游戏结算：先完成所有分数与半径计算，再统一提交。
   * 存活者立即更新半径；等待复活者暂存以复活半径为基础缩放后的半径，复活时应用。
   */
  applyPartyResults(results: PartyResult[], scale: (r: number, delta: number) => number): void {
    if (!Array.isArray(results)) return;
    interface PendingUpdate {
      seat: MatchSeat;
      delta: number;
      nextR: number;
    }
    const bySeat = new Map<number, { seat: MatchSeat; deltas: number[] }>();
    for (const result of results) {
      if (!result || typeof result.playerId !== 'string') continue;
      const seat = this.seats.find((s) => s.playerId === result.playerId);
      if (!seat) continue;
      if (typeof result.delta !== 'number' || !Number.isFinite(result.delta)) continue;
      const entry = bySeat.get(seat.index);
      if (entry) entry.deltas.push(result.delta);
      else bySeat.set(seat.index, { seat, deltas: [result.delta] });
    }
    const pending: PendingUpdate[] = [];
    for (const { seat, deltas } of bySeat.values()) {
      let delta = 0;
      for (const d of deltas) delta += d;
      let nextR = seat.alive
        ? seat.r
        : seat.pendingPartyRespawnR ?? this.respawnBaseRadius(seat.deathR);
      for (const d of deltas) nextR = scale(nextR, d);
      pending.push({ seat, delta, nextR });
    }
    for (const { seat, delta, nextR } of pending) {
      seat.score += delta;
      if (seat.alive) {
        seat.r = nextR;
        seat.level = levelForRadius(nextR);
      } else seat.pendingPartyRespawnR = nextR;
    }
  }

  /** 小游戏暂停/恢复时清空所有席位的输入方向与移动遗留，不改体型和任何计时。 */
  stopPartyMovement(): void {
    for (const s of this.seats) {
      s.inputDx = 0;
      s.inputDz = 0;
      s.lastInputFrame = null;
      s.vx = 0;
      s.vz = 0;
      if (s.ai) s.ai.pushing = false;
    }
  }

  private penaltyDirectionBaseline(seat: MatchSeat, frame: number): { x: number; z: number } | null {
    if (
      seat.lastInputFrame !== null &&
      frame >= seat.lastInputFrame &&
      frame <= seat.lastInputFrame + INPUT_TTL_FRAMES - 1
    ) {
      const len = Math.hypot(seat.inputDx, seat.inputDz);
      if (len > MOVE_MODEL.stopDeadzone) return { x: seat.inputDx / len, z: seat.inputDz / len };
    }
    const speed = Math.hypot(seat.vx, seat.vz);
    if (speed > MOVE_MODEL.stopDeadzone) return { x: seat.vx / speed, z: seat.vz / speed };
    return null;
  }

  private seatPenaltyKind(seatIndex: number): PenaltyId | null {
    const e = this.penaltyEffect;
    return e && e.targetIndex === seatIndex ? e.kind : null;
  }

  private clearPenaltyForSeatIndex(index: number): void {
    if (this.penaltyEffect && this.penaltyEffect.targetIndex === index) this.penaltyEffect = null;
  }

  private prunePenalties(frame: number): void {
    const e = this.penaltyEffect;
    if (e) {
      const target = this.seats[e.targetIndex];
      if (
        frame >= e.untilTick ||
        !target ||
        !target.alive ||
        !target.isHuman ||
        target.aiControlled
      ) {
        this.penaltyEffect = null;
      }
    }
    if (this.penaltyCandies.length > 0) {
      this.penaltyCandies = this.penaltyCandies.filter((c) => frame < c.untilTick);
    }
  }

  private tryCancelP04(eff: PenaltyEffectRuntime, dx: number, dz: number): boolean {
    const len = Math.hypot(dx, dz);
    if (len <= MOVE_MODEL.stopDeadzone) return false;
    const nx = dx / len;
    const nz = dz / len;
    if (eff.turnDirX === undefined || eff.turnDirZ === undefined) {
      eff.turnDirX = nx;
      eff.turnDirZ = nz;
      return false;
    }
    const dot = eff.turnDirX * nx + eff.turnDirZ * nz;
    if (dot <= P04_TURN_MIN_COS) {
      if (this.penaltyEffect === eff) this.penaltyEffect = null;
      return true;
    }
    return false;
  }

  private advanceP09(eff: PenaltyEffectRuntime, seat: MatchSeat, frame: number, moved: number): void {
    if (!(moved > 0) || eff.kind !== 'P09') return;
    eff.distance = (eff.distance ?? 0) + moved;
    while (eff.distance >= P09_DISTANCE_PER_CANDY - EPS && (eff.spawned ?? 0) < P09_MAX_CANDIES) {
      eff.distance -= P09_DISTANCE_PER_CANDY;
      if (eff.distance < 0) eff.distance = 0;
      eff.spawned = (eff.spawned ?? 0) + 1;
      const id = `candy_${this.nextCandySeq++}`;
      this.penaltyCandies.push({
        id,
        owner: eff.target,
        x: seat.x,
        z: seat.z,
        untilTick: frame + P09_CANDY_DURATION_FRAMES,
      });
    }
  }

  private eatPenaltyCandies(survivors: MatchSeat[], r0: number[]): void {
    if (this.penaltyCandies.length === 0) return;
    const remaining: Candy[] = [];
    for (const candy of this.penaltyCandies) {
      let winner: MatchSeat | null = null;
      let bestD = Infinity;
      for (const s of survivors) {
        if (!s.alive || s.playerId === candy.owner) continue;
        if (!s.isHuman || s.aiControlled || s.offline) continue;
        if (this.seatPenaltyKind(s.index) === 'P07') continue;
        const reach = r0[s.index] + EPS;
        const dx = candy.x - s.x;
        const dz = candy.z - s.z;
        if (Math.abs(dx) > reach + DIST_PREFILTER_MARGIN || Math.abs(dz) > reach + DIST_PREFILTER_MARGIN) continue;
        const d = Math.hypot(dx, dz);
        if (d > reach) continue;
        if (!winner || d < bestD - EPS || (Math.abs(d - bestD) <= EPS && s.index < winner.index)) {
          winner = s;
          bestD = d;
        }
      }
      if (winner) {
        // 每颗固定 5 分：不受连击/双倍倍率影响，不增加体型与吞食计数。
        winner.score += P09_CANDY_SCORE;
      } else {
        remaining.push(candy);
      }
    }
    this.penaltyCandies = remaining;
  }

  private respawnBaseRadius(deathR: number): number {
    return Math.min(MAX_RADIUS, Math.max(NET_START_RADIUS, deathR * RESPAWN_RADIUS_FACTOR));
  }

  // -------------------------------------------------------------------------
  // 主循环
  // -------------------------------------------------------------------------

  stepFrame(frame: number, inputs?: Record<string, { moveX: number; moveZ: number }>): StepOutput {
    if (this.phase === 'ended') throw new Error('match already ended');
    if (frame !== this.tick + 1 || frame < 0 || frame > LAST_FRAME) {
      throw new Error(`unexpected frame ${frame}, expected ${this.tick + 1}`);
    }
    const events: NetEvent[] = [];
    const changedEntities = new Set<string>();
    const changedPickups = new Set<string>();
    const pushEvent: PushEvent = (ev) => {
      events.push({ ...ev, id: this.nextEventId++, tick: frame } as NetEvent);
    };

    // 0. 写入本帧采用的输入（仅在线且未接管的真人席位；重连帧不采纳）
    if (inputs) {
      for (const s of this.seats) {
        if (!s.isHuman || s.aiControlled || s.offline) continue;
        if (s.zeroInputThrough === frame) continue;
        const cmd = inputs[s.playerId];
        if (!cmd) continue;
        const n = normalizeMoveInput(cmd.moveX, cmd.moveZ);
        s.inputDx = n.x;
        s.inputDz = n.z;
        s.lastInputFrame = frame;
      }
    }

    // 1. 帧初到期：道具/连击/复活/再生/金箱事件
    this.prunePenalties(frame);
    for (const s of this.seats) {
      for (const p of PICKUP_TYPES) {
        const key = PICKUP_UNTIL_KEY[p];
        if (s[key] > 0 && s[key] <= frame) {
          s[key] = 0;
          pushEvent({ type: 'powerupEnd', holeId: s.playerId, pickupType: p });
        }
      }
      if (s.combo > 0 && frame > s.comboUntil) {
        s.combo = 0;
        s.comboUntil = 0;
      }
    }
    // 复活（席位顺序；使用当前在场存活对手作为威胁）
    for (const s of this.seats) {
      if (!s.alive && s.respawnAt > 0 && s.respawnAt <= frame) {
        this.respawnSeat(s, frame, pushEvent);
      }
    }
    // 行人/车辆再生：同一 ID 再次出现后可以重新争抢
    for (const def of this.routeDefs) {
      const st = this.entities[def.id];
      if (!st.active && st.respawnAt > 0 && st.respawnAt <= frame) {
        st.active = true;
        st.respawnAt = 0;
        st.dist = def.startDist ?? 0;
        const route = def.routeId ? this.routes.get(def.routeId) : undefined;
        const pose = route ? this.sampleRouteInternal(route, st.dist) : { x: def.x, z: def.z, dx: 0, dz: 1 };
        st.x = pose.x;
        st.z = pose.z;
        st.rotY = Math.atan2(pose.dx, pose.dz);
        if (def.kind === 'ped') this.initPedState(def, st, true);
        changedEntities.add(def.id);
      }
    }
    // 道具再生
    for (const def of this.layout.pickups) {
      const ps = this.pickups[def.id];
      if (!ps.active && ps.respawnAt > 0 && ps.respawnAt <= frame) {
        ps.active = true;
        ps.respawnAt = 0;
        changedPickups.add(def.id);
      }
    }
    // 小物滚动补给（每 1 秒一次极小批量；独立确定性随机流，不消耗主 RNG）
    const supplyOut = this.supply.tick(frame, this.entities, this.seats);
    for (const a of supplyOut.activated) {
      const st = this.entities[a.id];
      if (!st || st.active) continue;
      st.active = true;
      // 回原出生位（即使实体被磁铁/测试移动到别处，也强制归位）
      st.x = a.x;
      st.z = a.z;
      st.rotY = a.rotY;
      st.respawnAt = 0;
      changedEntities.add(a.id);
    }
    // 金箱预告 / 落地
    let goldPreviewChanged: GoldCratePosition[] | undefined;
    let goldActiveChanged: boolean | undefined;
    if (frame === GOLD_PREVIEW_FRAME) {
      this.goldPreview = this.goldSpawns.map((g) => ({ id: g.id, x: g.x, z: g.z }));
      goldPreviewChanged = this.goldPreview.map((g) => ({ ...g }));
      pushEvent({ type: 'goldPreview', crates: this.goldSpawns.map((g) => ({ id: g.id, x: g.x, z: g.z })) });
    }
    if (frame === GOLD_SPAWN_FRAME && !this.goldActive) {
      this.goldActive = true;
      goldActiveChanged = true;
      for (const g of this.goldSpawns) {
        const st = this.entities[g.id];
        const def = this.entityDefById[g.id];
        if (st) {
          st.active = true;
          st.x = def ? def.x : g.x;
          st.z = def ? def.z : g.z;
          st.rotY = def ? def.rotY : g.rotY;
          st.respawnAt = 0;
          changedEntities.add(g.id);
        }
      }
      pushEvent({ type: 'goldSpawn', crates: this.goldSpawns.map((g) => ({ id: g.id, x: g.x, z: g.z })) });
    }

    // 2. 帧初判定快照
    const r0 = this.seats.map((s) => s.r);
    const protected0 = this.seats.map((s) => frame < s.shieldUntil);
    const boostActive = this.seats.map((s) => frame < s.boostUntil);
    const doubleActive = this.seats.map((s) => frame < s.doubleUntil);
    const magnetActive = this.seats.map((s) => frame < s.magnetUntil);

    // 3a. 行驶车辆沿路线前进（行人在洞口移动结束后按其行为状态更新，见 3c）
    for (const def of this.vehicleRouteDefs) {
      const st = this.entities[def.id];
      if (!st.active) continue;
      st.dist = (st.dist ?? def.startDist ?? 0) + (def.speed ?? 1) * DT;
      const route = def.routeId ? this.routes.get(def.routeId) : undefined;
      if (route) {
        const pose = this.sampleRouteInternal(route, st.dist);
        st.x = pose.x;
        st.z = pose.z;
        st.rotY = Math.atan2(pose.dx, pose.dz);
      }
    }

    // 3b. 移动：AI 决策或输入（使用帧初半径/boost 状态），先加速度逼近再积分
    for (const s of this.seats) {
      if (!s.alive) {
        s.vx = 0;
        s.vz = 0;
        continue;
      }
      let penaltyKind = this.seatPenaltyKind(s.index);
      if (penaltyKind === 'P02') {
        // 定身：立即止动且本帧不积分位移。
        s.vx = 0;
        s.vz = 0;
        continue;
      }
      const prevX = s.x;
      const prevZ = s.z;
      if (s.aiControlled) {
        this.stepAIMovement(s, frame, r0[s.index]);
      } else {
        const reconnectZero = s.zeroInputThrough === frame;
        let dx = 0;
        let dz = 0;
        if (!reconnectZero && !s.offline && s.lastInputFrame !== null && frame - s.lastInputFrame <= INPUT_TTL_FRAMES - 1) {
          dx = s.inputDx;
          dz = s.inputDz;
        }
        if (reconnectZero) {
          s.vx = 0;
          s.vz = 0;
        }
        if (penaltyKind === 'P04' && this.penaltyEffect) {
          if (this.tryCancelP04(this.penaltyEffect, dx, dz)) penaltyKind = null;
        }
        const moving = Math.hypot(dx, dz) > MOVE_MODEL.stopDeadzone;
        const target = targetVelocityFor(r0[s.index], boostActive[s.index], { x: dx, z: dz });
        if (penaltyKind === 'P04') {
          target.vx *= P04_SPEED_FACTOR;
          target.vz *= P04_SPEED_FACTOR;
        }
        const maxDelta = (moving ? MOVE_MODEL.accel : MOVE_MODEL.decel) * DT;
        const v = approachVelocity(s.vx, s.vz, target.vx, target.vz, maxDelta);
        s.vx = v.vx;
        s.vz = v.vz;
      }
      s.x += s.vx * DT;
      s.z += s.vz * DT;
      s.x = clamp(s.x, this.bounds.minX, this.bounds.maxX);
      s.z = clamp(s.z, this.bounds.minZ, this.bounds.maxZ);
      if (penaltyKind === 'P09' && this.penaltyEffect && this.penaltyEffect.kind === 'P09') {
        const moved = Math.hypot(s.x - prevX, s.z - prevZ);
        this.advanceP09(this.penaltyEffect, s, frame, moved);
      }
    }
    // AI 卡住检测（移动与推出后）
    for (const s of this.seats) {
      if (!s.alive || !s.aiControlled || !s.ai) continue;
      this.postMoveAIStuck(s, frame);
    }
    // 3c. 行人在洞口移动之后更新：正常行走 / 受惊停顿 / 逃离 / 回路线（与单机顺序一致）
    this.updatePedestrians(frame);

    // 4. 玩家互吞：按帧初半径降序逐组处理。
    // 同一目标若有多个合格吞者：先比帧初半径（大者优先），再比中心距离（近者优先），
    // 完全等距按固定席位号；已被吞者立即退出本帧，不得再争抢任何目标。
    const aliveSet = new Set<MatchSeat>(this.seats.filter((s) => s.alive));
    const canEat = (eater: MatchSeat, victim: MatchSeat): boolean => {
      if (eater === victim || !aliveSet.has(eater) || !aliveSet.has(victim)) return false;
      if (this.seatPenaltyKind(eater.index) === 'P07') return false;
      if (protected0[eater.index] || protected0[victim.index]) return false;
      if (r0[eater.index] + EPS < r0[victim.index] * HOLE_EAT_RATIO) return false;
      const d = Math.hypot(victim.x - eater.x, victim.z - eater.z);
      return d <= r0[eater.index] + EPS;
    };
    const sortedEaters = [...aliveSet].sort((a, b) => r0[b.index] - r0[a.index] || a.index - b.index);
    let groupStart = 0;
    while (groupStart < sortedEaters.length) {
      const groupRadius = r0[sortedEaters[groupStart].index];
      let groupEnd = groupStart + 1;
      while (groupEnd < sortedEaters.length && Math.abs(r0[sortedEaters[groupEnd].index] - groupRadius) <= EPS) {
        groupEnd += 1;
      }
      const groupMembers = sortedEaters.slice(groupStart, groupEnd).filter((s) => aliveSet.has(s));
      groupStart = groupEnd;
      if (groupMembers.length === 0) continue;
      const groupSet = new Set<MatchSeat>(groupMembers);

      // 先对本组所有目标求胜者（使用同一份存活集合，避免同组内顺序影响结果）。
      const kills: Array<{ eater: MatchSeat; victim: MatchSeat }> = [];
      for (const victim of this.seats) {
        if (!aliveSet.has(victim)) continue;
        let winner: MatchSeat | null = null;
        let bestR = -Infinity;
        let bestD = Infinity;
        for (const w of this.seats) {
          if (w === victim || !aliveSet.has(w)) continue;
          if (!canEat(w, victim)) continue;
          const wr = r0[w.index];
          const wd = Math.hypot(victim.x - w.x, victim.z - w.z);
          const better =
            !winner ||
            wr > bestR + EPS ||
            (Math.abs(wr - bestR) <= EPS &&
              (wd < bestD - EPS || (Math.abs(wd - bestD) <= EPS && w.index < winner.index)));
          if (better) {
            winner = w;
            bestR = wr;
            bestD = wd;
          }
        }
        if (winner && groupSet.has(winner)) kills.push({ eater: winner, victim });
      }
      // 统一结算本组吞噬：被吞者立即从存活集合移除，后续更小半径组不得再争抢。
      kills.sort((a, b) => a.victim.index - b.victim.index);
      for (const { eater, victim } of kills) {
        if (!aliveSet.has(eater) || !aliveSet.has(victim)) continue;
        aliveSet.delete(victim);
        this.killByHole(eater, victim, frame, r0[victim.index], pushEvent);
      }
    }

    // 5. 城市物品与金箱争抢（幸存者 = 本帧未被吞且存活）
    const survivors = this.seats.filter((s) => aliveSet.has(s));
    const pickWinner = (x: number, z: number, eligible: Array<{ s: MatchSeat; d: number }>): MatchSeat | null => {
      let winner: MatchSeat | null = null;
      let bestD = Infinity;
      for (const { s, d } of eligible) {
        if (!winner || d < bestD - EPS || (Math.abs(d - bestD) <= EPS && s.index < winner.index)) {
          winner = s;
          bestD = d;
        }
      }
      return winner;
    };

    for (const def of this.entityDefs) {
      const st = this.entities[def.id];
      if (!st.active) continue;
      const eligible: Array<{ s: MatchSeat; d: number }> = [];
      if (def.kind === 'gold') {
        if (!this.goldActive || frame < GOLD_SPAWN_FRAME) continue;
        for (const s of survivors) {
          if (this.seatPenaltyKind(s.index) === 'P07') continue;
          const dx = st.x - s.x;
          const dz = st.z - s.z;
          const limit = r0[s.index] + EPS;
          if (Math.abs(dx) > limit + DIST_PREFILTER_MARGIN || Math.abs(dz) > limit + DIST_PREFILTER_MARGIN) continue;
          const d = Math.hypot(dx, dz);
          if (d <= limit) eligible.push({ s, d });
        }
      } else {
        for (const s of survivors) {
          const r = r0[s.index];
          if (this.seatPenaltyKind(s.index) === 'P07' && !isP07AllowedProp(def)) continue;
          if (def.size > r * EAT_RATIO + EPS) continue;
          const dx = st.x - s.x;
          const dz = st.z - s.z;
          const baseReach = r + def.size * 0.28 + EPS;
          const canMagnet = magnetActive[s.index] && SMALL_KINDS.has(def.kind);
          const magnetReach = canMagnet ? MAGNET_RANGE_BASE + r * MAGNET_RANGE_PER_RADIUS + EPS : -Infinity;
          const maxReach = magnetReach > baseReach ? magnetReach : baseReach;
          if (Math.abs(dx) > maxReach + DIST_PREFILTER_MARGIN || Math.abs(dz) > maxReach + DIST_PREFILTER_MARGIN) continue;
          const d = Math.hypot(dx, dz);
          let reachable = d <= baseReach;
          if (!reachable && canMagnet) {
            const magnetRange = MAGNET_RANGE_BASE + r * MAGNET_RANGE_PER_RADIUS;
            reachable = d <= magnetRange + EPS;
          }
          if (reachable) eligible.push({ s, d });
        }
      }
      const winner = pickWinner(st.x, st.z, eligible);
      if (!winner) continue;

      // 结算：对象立即从可交互集合移除；同一目标每次出现只结算一次
      const ex = st.x;
      const ez = st.z;
      st.active = false;
      if (st.pedMode !== undefined) {
        st.vx = 0;
        st.vz = 0;
      }
      if (def.kind === 'gold') {
        st.respawnAt = 0;
        changedEntities.add(def.id);
        winner.score += GOLD_CRATE_SCORE;
        winner.goldCrates += 1;
        pushEvent({
          type: 'eat',
          holeId: winner.playerId,
          entityId: def.id,
          kind: def.kind,
          variant: def.variant,
          x: ex,
          z: ez,
          basePoints: GOLD_CRATE_SCORE,
          points: GOLD_CRATE_SCORE,
          multiplier: 1,
          combo: 0,
          toX: winner.x,
          toZ: winner.z,
          size: def.size,
          color: def.color,
          color2: def.color2,
          label: def.label,
          landmarkIndex: def.landmarkIndex,
        });
        continue;
      }
      if (def.routeId) {
        const delay =
          def.kind === 'ped'
            ? 80 + Math.floor(this.rand() * 61) // 4.0–7.0s
            : 240 + Math.floor(this.rand() * 121); // 12.0–18.0s
        st.respawnAt = frame + delay;
      } else {
        // 低分小 prop 交给权威补给滚动回收（写入最早可回归帧）；其余静态物仍永久消失。
        st.respawnAt = this.supply.noteEaten(def.id, frame) ?? 0;
      }
      // 普通原始建筑/重建楼进入本局重建冷却（重建体 ID 仅多人有限后续轮次；单机只记录原楼且每址一次）。
      this.rebuilding.onBuildingEaten(def.id, frame * DT);
      changedEntities.add(def.id);

      const combo = winner.combo > 0 && frame <= winner.comboUntil ? winner.combo + 1 : 1;
      winner.combo = combo;
      winner.comboUntil = frame + COMBO_WINDOW_FRAMES;
      // 与单机共用 scoreMultiplier（组合倍率封顶 4 倍）；联机没有全图金潮，goldActive 传 false。
      const multiplier = scoreMultiplier(combo, doubleActive[winner.index], false);
      const points = def.score * multiplier;
      winner.score += points;
      winner.eaten += 1;
      if (BUILDING_KINDS.has(def.kind)) winner.buildingsEaten += 1;
      winner.r = Math.min(MAX_RADIUS, Math.sqrt(winner.r * winner.r + balancedGrowthArea(def.size, def.kind, winner.r)));
      if (this.seatPenaltyKind(winner.index) === 'P07' && isP07AllowedProp(def)) {
        const eff = this.penaltyEffect;
        if (eff && eff.kind === 'P07' && eff.targetIndex === winner.index) {
          eff.progress = (eff.progress ?? 0) + 1;
          if (eff.progress >= P07_CLEAR_ITEMS) this.penaltyEffect = null;
        }
      }
      const newLevel = levelForRadius(winner.r);
      if (newLevel > winner.level) {
        winner.level = newLevel;
        pushEvent({
          type: 'levelUp',
          holeId: winner.playerId,
          level: winner.level,
          levelName: LEVELS[winner.level].name,
          r: winner.r,
        });
      }
      pushEvent({
        type: 'eat',
        holeId: winner.playerId,
        entityId: def.id,
        kind: def.kind,
        variant: def.variant,
        x: ex,
        z: ez,
        basePoints: def.score,
        points,
        multiplier,
        combo,
        toX: winner.x,
        toZ: winner.z,
        size: def.size,
        color: def.color,
        color2: def.color2,
        label: def.label,
        landmarkIndex: def.landmarkIndex,
      });
    }

    // 5b. 惩罚糖果争抢：仅其他在线真人可吃，每颗固定 5 分、不受倍率、不成长。
    this.eatPenaltyCandies(survivors, r0);

    // 6. 道具争抢（T 帧拾取，T+1..T+N 生效）
    for (const def of this.layout.pickups) {
      const ps = this.pickups[def.id];
      if (!ps.active) continue;
      const eligible: Array<{ s: MatchSeat; d: number }> = [];
      for (const s of survivors) {
        const d = Math.hypot(def.x - s.x, def.z - s.z);
        if (d <= r0[s.index] + PICKUP_COLLECT_RADIUS + EPS) eligible.push({ s, d });
      }
      const winner = pickWinner(def.x, def.z, eligible);
      if (!winner) continue;
      ps.active = false;
      ps.respawnAt = frame + PICKUP_RESPAWN_FRAMES;
      changedPickups.add(def.id);
      const durationFrames = PICKUP_DURATION_FRAMES[def.type];
      const until = frame + 1 + durationFrames;
      winner[PICKUP_UNTIL_KEY[def.type]] = until;
      pushEvent({
        type: 'pickup',
        holeId: winner.playerId,
        pickupId: def.id,
        pickupType: def.type,
        x: def.x,
        z: def.z,
        durationFrames,
        until,
      });
    }

    // 6b. 街区重建：中后段按独立种子分批激活被吞普通楼原址的替代建筑（inactive→active）。
    const rebuildActs = this.rebuilding.step({
      now: frame * DT,
      duration: (LAST_FRAME + 1) * DT,
      holes: this.seats,
      entities: this.entities,
      pickups: this.pickups,
    });
    for (const a of rebuildActs) {
      const st = this.entities[a.id];
      if (!st) continue;
      st.active = true;
      st.x = a.x;
      st.z = a.z;
      st.rotY = a.rotY;
      st.respawnAt = 0;
      changedEntities.add(a.id);
    }

    // 7. 完成本帧
    this.tick = frame;
    let ended = false;
    if (frame === LAST_FRAME) {
      ended = true;
      this.finalize(frame, pushEvent);
    }
    const routeEntities: NetEntityState[] = [];
    for (const def of this.routeDefs) {
      if (this.entities[def.id].active) routeEntities.push(this.entityState(def.id));
    }
    return {
      tick: frame,
      events,
      changedEntities: [...changedEntities].map((id) => this.entityState(id)),
      routeEntities,
      changedPickups: [...changedPickups].map((id) => this.pickupState(id)),
      goldPreview: goldPreviewChanged,
      goldActiveChanged,
      ended,
      result: this.result,
    };
  }

  // -------------------------------------------------------------------------
  // 移动辅助
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // 行人：正常行走 → 受惊停顿 → 逃离 → 冷静返回路线（与单机 20Hz 适配，无瞬移/无穿障碍）
  // -------------------------------------------------------------------------

  /** (重新)初始化行人连续状态；resetToRouteStart=true 时回到路线定义的起点位姿。 */
  private initPedState(def: EntityDef, st: EntityRuntime, resetToRouteStart: boolean): void {
    const traits = this.pedTraits.get(def.id);
    if (!traits || !def.routeId) return;
    st.dir = 1;
    if (resetToRouteStart) st.dist = def.startDist ?? 0;
    const pose = this.sampleRouteLocal(def.routeId, st.dist ?? def.startDist ?? 0);
    if (resetToRouteStart) {
      st.x = pose.x;
      st.z = pose.z;
    }
    st.pedMode = 'walk';
    st.reactUntil = 0;
    st.alertX = undefined;
    st.alertZ = undefined;
    st.threatHoleId = null;
    st.avoidSide = traits.avoidSide;
    st.vx = pose.dx * traits.walkSpeed;
    st.vz = pose.dz * traits.walkSpeed;
    st.fleeDirX = pose.dx;
    st.fleeDirZ = pose.dz;
    st.rotY = Math.atan2(st.vx, st.vz);
  }

  private rebuildPedGrid(): void {
    const b = this.bounds;
    const cell = PED_GRID_CELL;
    const nx = Math.max(1, Math.ceil((b.maxX - b.minX) / cell));
    const nz = Math.max(1, Math.ceil((b.maxZ - b.minZ) / cell));
    const grid: Array<number[] | undefined> = new Array(nx * nz);
    const clear = PED_RADIUS + PED_AVOID_MARGIN;
    for (let i = 0; i < this.pedObstacles.length; i++) {
      const ob = this.pedObstacles[i];
      const os = this.entities[ob.id];
      if (!os) continue;
      const ox = os.x;
      const oz = os.z;
      let x0: number;
      let x1: number;
      let z0: number;
      let z1: number;
      if (ob.shape === 'aabb') {
        const ex = ob.hx + clear;
        const ez = ob.hz + clear;
        x0 = ox - ex;
        x1 = ox + ex;
        z0 = oz - ez;
        z1 = oz + ez;
      } else {
        const rr = ob.r + clear;
        x0 = ox - rr;
        x1 = ox + rr;
        z0 = oz - rr;
        z1 = oz + rr;
      }
      let ix0 = Math.floor((x0 - b.minX) / cell);
      let ix1 = Math.floor((x1 - b.minX) / cell);
      let iz0 = Math.floor((z0 - b.minZ) / cell);
      let iz1 = Math.floor((z1 - b.minZ) / cell);
      if (ix0 < 0) ix0 = 0;
      if (iz0 < 0) iz0 = 0;
      if (ix1 >= nx) ix1 = nx - 1;
      if (iz1 >= nz) iz1 = nz - 1;
      if (ix0 > ix1 || iz0 > iz1) continue;
      for (let iz = iz0; iz <= iz1; iz++) {
        for (let ix = ix0; ix <= ix1; ix++) {
          const k = iz * nx + ix;
          const bucket = grid[k];
          if (bucket) bucket.push(i);
          else grid[k] = [i];
        }
      }
    }
    this.pedGrid = grid;
    this.pedGridNx = nx;
    this.pedGridNz = nz;
    this.pedGridBuilt = true;
  }

  private pedGridAt(x: number, z: number): number[] | undefined {
    if (!this.pedGridBuilt) this.rebuildPedGrid();
    const b = this.bounds;
    // A push can temporarily move a pedestrian outside the field before the end-of-pass clamp.
    const ix = clamp(Math.floor((x - b.minX) / PED_GRID_CELL), 0, this.pedGridNx - 1);
    const iz = clamp(Math.floor((z - b.minZ) / PED_GRID_CELL), 0, this.pedGridNz - 1);
    return this.pedGrid[iz * this.pedGridNx + ix];
  }

  private pedPointFree(x: number, z: number): boolean {
    const b = this.bounds;
    if (x < b.minX + 0.3 || x > b.maxX - 0.3 || z < b.minZ + 0.3 || z > b.maxZ - 0.3) return false;
    const bucket = this.pedGridAt(x, z);
    if (!bucket) return true;
    const clear = PED_RADIUS + PED_AVOID_MARGIN;
    for (const i of bucket) {
      const ob = this.pedObstacles[i];
      const os = this.entities[ob.id];
      if (!os || !os.active) continue;
      const dx = x - os.x;
      const dz = z - os.z;
      if (ob.shape === 'aabb') {
        const ex = ob.hx + clear;
        const ez = ob.hz + clear;
        if (dx <= -ex || dx >= ex || dz <= -ez || dz >= ez) continue;
        return false;
      } else {
        const rr = ob.r + clear;
        if (Math.abs(dx) >= rr || Math.abs(dz) >= rr) continue;
        if (dx * dx + dz * dz < rr * rr) return false;
      }
    }
    return true;
  }

  private pedPathFree(x: number, z: number, dx: number, dz: number, dist: number): boolean {
    const half = dist * 0.5;
    return (
      this.pedPointFree(x + dx * half, z + dz * half) &&
      this.pedPointFree(x + dx * dist, z + dz * dist)
    );
  }

  /** 绕障选向：围绕阻挡物沿持久侧旋转，避免左右抖动；所有候选都受阻时折返。 */
  private choosePedDir(
    st: EntityRuntime,
    traits: PedTraits,
    desiredX: number,
    desiredZ: number,
    reach: number,
  ): { x: number; z: number } {
    const dl = Math.hypot(desiredX, desiredZ);
    if (dl < 1e-5) return { x: 0, z: 0 };
    const dx = desiredX / dl;
    const dz = desiredZ / dl;
    if (this.pedPathFree(st.x, st.z, dx, dz, reach)) return { x: dx, z: dz };
    const side = st.avoidSide ?? traits.avoidSide;
    for (let pass = 0; pass < 2; pass++) {
      for (const a of PED_AVOID_BASE_ANGLES) {
        const angle = pass === 0 ? a * side : -a * side;
        const c = Math.cos(angle);
        const sn = Math.sin(angle);
        const cx = dx * c - dz * sn;
        const cz = dx * sn + dz * c;
        if (this.pedPathFree(st.x, st.z, cx, cz, reach)) return { x: cx, z: cz };
      }
    }
    {
      const c = Math.cos(Math.PI);
      const sn = Math.sin(Math.PI);
      const cx = dx * c - dz * sn;
      const cz = dx * sn + dz * c;
      if (this.pedPathFree(st.x, st.z, cx, cz, reach)) return { x: cx, z: cz };
    }
    return { x: -dx, z: -dz };
  }

  /** 推出建筑/地标/树/静止车（AABB 与圆），并抵消朝向障碍的速度分量。 */
  private resolvePedObstacles(st: EntityRuntime): void {
    const b = this.bounds;
    const minX = b.minX + 0.2;
    const maxX = b.maxX - 0.2;
    const minZ = b.minZ + 0.2;
    const maxZ = b.maxZ - 0.2;
    st.x = clamp(st.x, minX, maxX);
    st.z = clamp(st.z, minZ, maxZ);
    for (let iter = 0; iter < 2; iter++) {
      let last = -1;
      for (;;) {
        const bucket = this.pedGridAt(st.x, st.z);
        if (!bucket) break;
        let idx = -1;
        for (let k = 0; k < bucket.length; k++) {
          if (bucket[k] > last) {
            idx = bucket[k];
            break;
          }
        }
        if (idx < 0) break;
        last = idx;
        const ob = this.pedObstacles[idx];
        const os = this.entities[ob.id];
        if (!os || !os.active) continue;
        const dx = st.x - os.x;
        const dz = st.z - os.z;
        if (ob.shape === 'aabb') {
          const ex = ob.hx + PED_RADIUS;
          const ez = ob.hz + PED_RADIUS;
          if (Math.abs(dx) >= ex || Math.abs(dz) >= ez) continue;
          {
            const px = ex - Math.abs(dx);
            const pz = ez - Math.abs(dz);
            if (px < pz) {
              const sign = dx >= 0 ? 1 : -1;
              st.x = os.x + sign * ex;
              if ((st.vx ?? 0) * sign < 0) st.vx = 0;
            } else {
              const sign = dz >= 0 ? 1 : -1;
              st.z = os.z + sign * ez;
              if ((st.vz ?? 0) * sign < 0) st.vz = 0;
            }
          }
        } else {
          const rr = ob.r + PED_RADIUS;
          if (Math.abs(dx) >= rr || Math.abs(dz) >= rr) continue;
          const d2 = dx * dx + dz * dz;
          if (d2 < rr * rr) {
            const d = Math.sqrt(d2);
            const nx = d < 1e-4 ? 1 : dx / d;
            const nz = d < 1e-4 ? 0 : dz / d;
            st.x = os.x + nx * rr;
            st.z = os.z + nz * rr;
            const vn = (st.vx ?? 0) * nx + (st.vz ?? 0) * nz;
            if (vn < 0) {
              st.vx = (st.vx ?? 0) - vn * nx;
              st.vz = (st.vz ?? 0) - vn * nz;
            }
          }
        }
      }
      st.x = clamp(st.x, minX, maxX);
      st.z = clamp(st.z, minZ, maxZ);
    }
  }

  private movePedByVelocity(st: EntityRuntime, dt: number): void {
    st.x += (st.vx ?? 0) * dt;
    st.z += (st.vz ?? 0) * dt;
    this.resolvePedObstacles(st);
  }

  private findPedThreat(st: EntityRuntime, traits: PedTraits, keep: boolean, preferredId?: string | null): MatchSeat | null {
    if (preferredId) {
      const preferred = this.seats.find((h) => h.playerId === preferredId);
      if (preferred && preferred.alive) {
        const radius = pedTriggerRadius(preferred.r, traits) * (keep ? PED_KEEP_FACTOR : 1);
        if (
          Math.abs(st.x - preferred.x) <= radius + DIST_PREFILTER_MARGIN &&
          Math.abs(st.z - preferred.z) <= radius + DIST_PREFILTER_MARGIN &&
          Math.hypot(st.x - preferred.x, st.z - preferred.z) < radius
        ) {
          return preferred;
        }
      }
    }
    let best: MatchSeat | null = null;
    let bestD = Infinity;
    for (const h of this.seats) {
      if (!h.alive) continue;
      const radius = pedTriggerRadius(h.r, traits) * (keep ? PED_KEEP_FACTOR : 1);
      if (Math.abs(st.x - h.x) > radius + DIST_PREFILTER_MARGIN || Math.abs(st.z - h.z) > radius + DIST_PREFILTER_MARGIN) continue;
      const d = Math.hypot(st.x - h.x, st.z - h.z);
      if (d < radius && d < bestD) {
        bestD = d;
        best = h;
      }
    }
    return best;
  }

  /** 所有在恐慌半径内的洞的加权排斥 + 上一次逃离方向滞回，并绕障；无威胁返回 any=false。 */
  private computeFleeSteer(st: EntityRuntime, traits: PedTraits, initial: boolean): { x: number; z: number; any: boolean } {
    let sumX = 0;
    let sumZ = 0;
    let nearest: MatchSeat | null = null;
    let nearestD = Infinity;
    for (const h of this.seats) {
      if (!h.alive) continue;
      const keep = pedTriggerRadius(h.r, traits) * PED_KEEP_FACTOR;
      const dx = st.x - h.x;
      const dz = st.z - h.z;
      if (Math.abs(dx) > keep + DIST_PREFILTER_MARGIN || Math.abs(dz) > keep + DIST_PREFILTER_MARGIN) continue;
      const d = Math.hypot(dx, dz);
      if (d >= keep) continue;
      if (d < nearestD) {
        nearestD = d;
        nearest = h;
      }
      const w = (keep - d) / keep;
      const w2 = Math.max(0.02, w * w);
      if (d > 1e-3) {
        sumX += (dx / d) * w2;
        sumZ += (dz / d) * w2;
      } else {
        sumX += 0.25 * (st.avoidSide ?? traits.avoidSide);
      }
    }
    if (!nearest) return { x: 0, z: 0, any: false };
    st.alertX = nearest.x;
    st.alertZ = nearest.z;
    st.threatHoleId = nearest.playerId;

    let dx = sumX;
    let dz = sumZ;
    let dl = Math.hypot(dx, dz);
    if (dl < 0.02) {
      // 多个威胁方向抵消：沿最近威胁的垂直方向逃离，选靠近当前逃离方向的一侧（平局用持久侧）。
      const ax = st.x - nearest.x;
      const az = st.z - nearest.z;
      const al = Math.hypot(ax, az) || 1;
      const ux = ax / al;
      const uz = az / al;
      let tx = -uz;
      let tz = ux;
      const rx = st.fleeDirX ?? st.vx ?? 0;
      const rz = st.fleeDirZ ?? st.vz ?? 0;
      const dot = tx * rx + tz * rz;
      if (Math.abs(dot) < 1e-3) {
        const side = st.avoidSide ?? traits.avoidSide;
        if (side < 0) {
          tx = -tx;
          tz = -tz;
        }
      } else if (dot < 0) {
        tx = -tx;
        tz = -tz;
      }
      dx = tx;
      dz = tz;
      dl = 1;
    }
    dx /= Math.max(dl, 1e-4);
    dz /= Math.max(dl, 1e-4);
    if (!initial && st.fleeDirX !== undefined && st.fleeDirZ !== undefined) {
      dx += st.fleeDirX * 0.32;
      dz += st.fleeDirZ * 0.32;
      const l = Math.hypot(dx, dz) || 1;
      dx /= l;
      dz /= l;
    }
    const steer = this.choosePedDir(st, traits, dx, dz, PED_AVOID_STEP);
    const sl = Math.hypot(steer.x, steer.z);
    if (sl < 1e-5) return { x: dx, z: dz, any: true };
    return { x: steer.x / sl, z: steer.z / sl, any: true };
  }

  private pedPointDangerous(x: number, z: number, traits: PedTraits, dangerFactor = 0.9): boolean {
    for (const h of this.seats) {
      if (!h.alive) continue;
      const r = pedTriggerRadius(h.r, traits) * dangerFactor;
      const dx = x - h.x;
      const dz = z - h.z;
      if (Math.abs(dx) >= r || Math.abs(dz) >= r) continue;
      if (dx * dx + dz * dz < r * r) return true;
    }
    return false;
  }

  private startPedReact(st: EntityRuntime, traits: PedTraits, threat: MatchSeat, frame: number, dt: number): void {
    st.pedMode = 'react';
    st.reactUntil = frame + traits.reaction / dt;
    st.threatHoleId = threat.playerId;
    st.alertX = threat.x;
    st.alertZ = threat.z;
    st.vx = 0;
    st.vz = 0;
    st.rotY = turnToward(st.rotY, Math.atan2(threat.x - st.x, threat.z - st.z), 12 * dt);
  }

  private updatePedestrians(frame: number, dt: number = DT): void {
    for (const def of this.pedRouteDefs) {
      const st = this.entities[def.id];
      if (!st.active) continue;
      const traits = this.pedTraits.get(def.id);
      if (!traits || !def.routeId) continue;
      if (st.pedMode === undefined) this.initPedState(def, st, false);
      let mode: PedMode = st.pedMode ?? 'walk';

      if (mode === 'walk' || mode === 'calm') {
        const threat = this.findPedThreat(st, traits, false);
        if (threat) {
          this.startPedReact(st, traits, threat, frame, dt);
          continue;
        }
      }

      if (mode === 'react') {
        const primary = this.findPedThreat(st, traits, true, st.threatHoleId);
        if (primary) {
          st.alertX = primary.x;
          st.alertZ = primary.z;
          st.threatHoleId = primary.playerId;
        }
        st.vx = 0;
        st.vz = 0;
        if (st.alertX !== undefined && st.alertZ !== undefined) {
          st.rotY = turnToward(st.rotY, Math.atan2(st.alertX - st.x, st.alertZ - st.z), 13 * dt);
        }
        if ((st.reactUntil ?? 0) > frame) continue;
        if (primary) {
          st.pedMode = 'flee';
          mode = 'flee';
          const steer = this.computeFleeSteer(st, traits, true);
          st.fleeDirX = steer.x;
          st.fleeDirZ = steer.z;
        } else {
          st.pedMode = 'calm';
          mode = 'calm';
        }
      }

      if (mode === 'flee') {
        const steer = this.computeFleeSteer(st, traits, false);
        if (steer.any) {
          st.fleeDirX = steer.x;
          st.fleeDirZ = steer.z;
          approachPed(st, steer.x * traits.fleeSpeed, steer.z * traits.fleeSpeed, 26 * dt);
          this.movePedByVelocity(st, dt);
          const speed = Math.hypot(st.vx ?? 0, st.vz ?? 0);
          if (speed > 0.25) st.rotY = turnToward(st.rotY, Math.atan2(st.vx ?? 0, st.vz ?? 0), 11.5 * dt);
          continue;
        }
        st.pedMode = 'calm';
        mode = 'calm';
      }

      if (mode === 'calm') {
        const threat = this.findPedThreat(st, traits, false);
        if (threat) {
          this.startPedReact(st, traits, threat, frame, dt);
          continue;
        }
        const dir = st.dir ?? 1;
        const proj = this.projectRouteLocal(def.routeId, st.x, st.z);
        const ahead = this.sampleRouteLocal(def.routeId, proj.dist + dir * PED_LOOKAHEAD);
        const ahead2 = this.sampleRouteLocal(def.routeId, proj.dist + dir * (PED_LOOKAHEAD + 1.25));
        let dx = ahead.x - st.x;
        let dz = ahead.z - st.z;
        let dl = Math.hypot(dx, dz);
        if (dl < 1e-4) {
          dx = ahead.dx * dir;
          dz = ahead.dz * dir;
          dl = 1;
        }
        // 路线前方被静止的洞守住时原地等待，避免 react→flee→calm 循环。
        const guarded =
          this.pedPointDangerous(ahead.x, ahead.z, traits, 1.02) ||
          this.pedPointDangerous(ahead2.x, ahead2.z, traits, 1.02) ||
          this.pedPointDangerous((st.x + ahead.x) * 0.5, (st.z + ahead.z) * 0.5, traits, 1.02);
        if (guarded) {
          approachPed(st, 0, 0, 16 * dt);
          this.movePedByVelocity(st, dt);
          const speed = Math.hypot(st.vx ?? 0, st.vz ?? 0);
          if (speed > 0.1) st.rotY = turnToward(st.rotY, Math.atan2(dx, dz), 6 * dt);
          continue;
        }
        if (proj.distToPath < 0.34) {
          st.dist = proj.dist;
          st.pedMode = 'walk';
          mode = 'walk';
        } else {
          const steer = this.choosePedDir(st, traits, dx / dl, dz / dl, PED_AVOID_STEP);
          approachPed(st, steer.x * traits.walkSpeed, steer.z * traits.walkSpeed, 14 * dt);
          this.movePedByVelocity(st, dt);
          const speed = Math.hypot(st.vx ?? 0, st.vz ?? 0);
          if (speed > 0.12) st.rotY = turnToward(st.rotY, Math.atan2(st.vx ?? 0, st.vz ?? 0), 8.5 * dt);
          continue;
        }
      }

      if (mode === 'walk') {
        const dir = st.dir ?? 1;
        const proj = this.projectRouteLocal(def.routeId, st.x, st.z);
        st.dist = proj.dist;
        const ahead = this.sampleRouteLocal(def.routeId, proj.dist + dir * PED_LOOKAHEAD);
        let dx = ahead.x - st.x;
        let dz = ahead.z - st.z;
        let dl = Math.hypot(dx, dz);
        if (dl < 1e-4) {
          dx = ahead.dx * dir;
          dz = ahead.dz * dir;
          dl = 1;
        }
        const steer = this.choosePedDir(st, traits, dx / dl, dz / dl, PED_AVOID_STEP);
        approachPed(st, steer.x * traits.walkSpeed, steer.z * traits.walkSpeed, 16 * dt);
        this.movePedByVelocity(st, dt);
        const speed = Math.hypot(st.vx ?? 0, st.vz ?? 0);
        if (speed > 0.12) st.rotY = turnToward(st.rotY, Math.atan2(st.vx ?? 0, st.vz ?? 0), 8.5 * dt);
      }
    }
  }

  // -------------------------------------------------------------------------
  // AI（与单机行为模型对齐，适配 20Hz 帧与多人）
  // -------------------------------------------------------------------------

  private stepAIMovement(h: MatchSeat, frame: number, r0: number): void {
    const ai = h.ai ?? (h.ai = this.makeAI(h.isHuman, undefined, h.x, h.z));
    if (!h.alive) {
      h.vx = 0;
      h.vz = 0;
      return;
    }
    let speed = balancedAISpeed(ai.speed, r0);

    // 威胁扫描（带滞回：只惧当前能吞自己的洞）
    let threat: MatchSeat | null = ai.threatId ? this.seats.find((o) => o.playerId === ai.threatId) ?? null : null;
    const threatRange = (t: MatchSeat) => 8.6 + t.r * 2.2 + Math.max(0, t.r - h.r) * 2.2;
    if (frame < h.shieldUntil) {
      threat = null;
      ai.threatId = null;
    } else {
      if (
        threat &&
        (!threat.alive ||
          frame < threat.shieldUntil ||
          threat.r < h.r * 1.09 ||
          Math.abs(h.x - threat.x) > threatRange(threat) * 1.16 + DIST_PREFILTER_MARGIN ||
          Math.abs(h.z - threat.z) > threatRange(threat) * 1.16 + DIST_PREFILTER_MARGIN ||
          Math.hypot(h.x - threat.x, h.z - threat.z) > threatRange(threat) * 1.16)
      ) {
        threat = null;
        ai.threatId = null;
      }
      if (!threat) {
        let closest = Infinity;
        for (const o of this.seats) {
          if (o === h || !o.alive || frame < o.shieldUntil) continue;
          if (o.r < h.r * 1.09) continue;
          const range = threatRange(o);
          if (Math.abs(h.x - o.x) > range + DIST_PREFILTER_MARGIN || Math.abs(h.z - o.z) > range + DIST_PREFILTER_MARGIN) continue;
          const d = Math.hypot(h.x - o.x, h.z - o.z);
          if (d < range && d < closest) {
            closest = d;
            threat = o;
          }
        }
        ai.threatId = threat ? threat.playerId : null;
      }
    }
    if (threat) {
      ai.panicUntil = frame + 10;
      speed *= 1.13;
    }

    // 思考：选择食物或更弱的洞
    if (frame >= ai.thinkAt) {
      ai.thinkAt = frame + balancedAIThinkDelay(this.rand());
      let bestId: string | null = null;
      let bestValue = 0;
      const seekRange = 30 + h.r * 3.2;
      for (const def of this.entityDefs) {
        const st = this.entities[def.id];
        const isGold = def.kind === 'gold';
        if (isGold && !st.active) continue;
        if (!isGold && def.size > r0 * EAT_RATIO * 0.985) continue;
        if (!st.active) continue;
        const dx = st.x - h.x;
        const dz = st.z - h.z;
        if (Math.abs(dx) > seekRange + DIST_PREFILTER_MARGIN || Math.abs(dz) > seekRange + DIST_PREFILTER_MARGIN) continue;
        const d = Math.hypot(dx, dz);
        if (d > seekRange) continue;
        let value = (def.score + def.size * 22) / (d + 5);
        if (d < h.r + 1.5) value *= 1.45;
        if (isGold) value *= 1.45;
        if (def.id === ai.targetId) value *= 1.12;
        if (value > bestValue) {
          bestValue = value;
          bestId = def.id;
        }
      }
      let chaseId: string | null = null;
      let chaseValue = 0;
      if (ai.aggression > 0.45) {
        for (const o of this.seats) {
          if (o === h || !o.alive || frame < o.shieldUntil) continue;
          if (h.r < o.r * 1.2) continue;
          if (o.r < h.r * 0.32) continue;
          if (o.playerId === ai.lastPreyId && frame - ai.lastPreyAt < 260) continue;
          const range = 15 + h.r * 2.4;
          if (Math.abs(o.x - h.x) > range + DIST_PREFILTER_MARGIN || Math.abs(o.z - h.z) > range + DIST_PREFILTER_MARGIN) continue;
          const d = Math.hypot(o.x - h.x, o.z - h.z);
          if (d > range) continue;
          let value = (280 + o.score * 0.2) / (d + 6);
          if (o.score > h.score * 1.2) value *= 1.25;
          if (o.playerId === ai.chaseId) value *= 1.1;
          if (value > chaseValue) {
            chaseValue = value;
            chaseId = o.playerId;
          }
        }
      }
      chaseValue = balancedAIChaseWeight(chaseValue);
      if (chaseId && chaseValue >= bestValue * 1.02) {
        ai.chaseId = chaseId;
        ai.targetId = null;
      } else if (bestId) {
        ai.targetId = bestId;
        ai.chaseId = null;
      } else {
        ai.targetId = null;
        ai.chaseId = null;
        if (Math.hypot(h.x - ai.wanderX, h.z - ai.wanderZ) < 3.5) {
          const pts = this.layout.initialSpawns;
          const p = pts.length > 0 ? pts[Math.floor(this.rand() * pts.length) % pts.length] : { x: 0, z: 0 };
          ai.wanderX = p.x;
          ai.wanderZ = p.z;
        }
      }
    }

    let chase: MatchSeat | null = ai.chaseId ? this.seats.find((o) => o.playerId === ai.chaseId) ?? null : null;
    if (chase) {
      const chaseRange = 24 + h.r * 2.5;
      const farAxis =
        Math.abs(h.x - chase.x) > chaseRange + DIST_PREFILTER_MARGIN ||
        Math.abs(h.z - chase.z) > chaseRange + DIST_PREFILTER_MARGIN;
      const d = farAxis ? Infinity : Math.hypot(h.x - chase.x, h.z - chase.z);
      if (!chase.alive || frame < chase.shieldUntil || h.r < chase.r * 1.16 || d > chaseRange) {
        ai.chaseId = null;
        chase = null;
      }
    }
    if (!chase && ai.targetId) {
      const st = this.entities[ai.targetId];
      const def = this.entityDefById[ai.targetId];
      const invalid =
        !st ||
        !st.active ||
        !def ||
        (def.kind !== 'gold' && def.size > r0 * EAT_RATIO);
      if (invalid) ai.targetId = null;
    }

    let dx = 0;
    let dz = 0;
    let hasDir = false;
    if (threat) {
      const tx = h.x - threat.x;
      const tz = h.z - threat.z;
      const d = Math.hypot(tx, tz) || 1;
      dx = tx / d;
      dz = tz / d;
      hasDir = true;
    } else if (chase) {
      const tx = chase.x + chase.vx * 0.22 - h.x;
      const tz = chase.z + chase.vz * 0.22 - h.z;
      const d = Math.hypot(tx, tz) || 1;
      dx = tx / d;
      dz = tz / d;
      hasDir = true;
    } else if (ai.targetId) {
      const st = this.entities[ai.targetId];
      const tx = st.x - h.x;
      const tz = st.z - h.z;
      const d = Math.hypot(tx, tz) || 1;
      dx = tx / d;
      dz = tz / d;
      hasDir = true;
    } else {
      const tx = ai.wanderX - h.x;
      const tz = ai.wanderZ - h.z;
      const d = Math.hypot(tx, tz);
      if (d > 0.5) {
        dx = tx / d;
        dz = tz / d;
        hasDir = true;
      }
    }
    if (hasDir) {
      const wob = Math.sin(frame * DT * 2.1 + h.x * 0.23) * 0.08;
      const nx = dx - dz * wob;
      const nz = dz + dx * wob;
      const steer = this.steerAIBoundary(h, nx, nz);
      ai.pushing = steer.hasDir;
      if (steer.hasDir) {
        const v = approachVelocity(h.vx, h.vz, steer.dx * speed, steer.dz * speed, balancedAIAccel() * DT);
        h.vx = v.vx;
        h.vz = v.vz;
      } else {
        const v = approachVelocity(h.vx, h.vz, 0, 0, 40 * DT);
        h.vx = v.vx;
        h.vz = v.vz;
      }
    } else {
      ai.pushing = false;
      const v = approachVelocity(h.vx, h.vz, 0, 0, 40 * DT);
      h.vx = v.vx;
      h.vz = v.vz;
    }
  }

  /** 与单机一致：靠近边界时去掉朝墙外的分量，沿切线滑行（角落转向场内），避免 AI 贴墙卡死。 */
  private steerAIBoundary(h: MatchSeat, dx: number, dz: number): { dx: number; dz: number; hasDir: boolean } {
    const b = this.bounds;
    const margin = 0.85;
    const nearMinX = h.x <= b.minX + margin;
    const nearMaxX = h.x >= b.maxX - margin;
    const nearMinZ = h.z <= b.minZ + margin;
    const nearMaxZ = h.z >= b.maxZ - margin;
    let x = dx;
    let z = dz;
    if (nearMinX && x < 0) x = 0;
    if (nearMaxX && x > 0) x = 0;
    if (nearMinZ && z < 0) z = 0;
    if (nearMaxZ && z > 0) z = 0;
    const len = Math.hypot(x, z);
    if (len < 0.05) {
      const atX = nearMinX || nearMaxX;
      const atZ = nearMinZ || nearMaxZ;
      if (atX && atZ) {
        const cx = (b.minX + b.maxX) * 0.5 - h.x;
        const cz = (b.minZ + b.maxZ) * 0.5 - h.z;
        const cl = Math.hypot(cx, cz) || 1;
        return { dx: cx / cl, dz: cz / cl, hasDir: true };
      }
      if (atX) {
        const sz = Math.abs(dz) > 0.05 ? Math.sign(dz) : Math.sin(h.z * 0.37 + h.x * 0.11) >= 0 ? 1 : -1;
        return { dx: 0, dz: sz, hasDir: true };
      }
      if (atZ) {
        const sx = Math.abs(dx) > 0.05 ? Math.sign(dx) : Math.sin(h.x * 0.29 + h.z * 0.13) >= 0 ? 1 : -1;
        return { dx: sx, dz: 0, hasDir: true };
      }
      return { dx: 0, dz: 0, hasDir: false };
    }
    return { dx: x / len, dz: z / len, hasDir: true };
  }

  private postMoveAIStuck(h: MatchSeat, frame: number): void {
    const ai = h.ai;
    if (!ai) return;
    const moved = Math.hypot(h.x - ai.lastX, h.z - ai.lastZ);
    ai.lastX = h.x;
    ai.lastZ = h.z;
    const actual = Math.hypot(h.vx, h.vz);
    if (ai.pushing && moved < Math.max(0.012, actual * DT * 0.25)) ai.stuckFrames += 1;
    else ai.stuckFrames = Math.max(0, ai.stuckFrames - 0.5);
    if (ai.stuckFrames * DT < 0.55) return;
    const b = this.bounds;
    let inwardX = 0;
    let inwardZ = 0;
    if (h.x < b.minX + 1.5) inwardX += 1;
    if (h.x > b.maxX - 1.5) inwardX -= 1;
    if (h.z < b.minZ + 1.5) inwardZ += 1;
    if (h.z > b.maxZ - 1.5) inwardZ -= 1;
    let ang: number;
    if (inwardX !== 0 || inwardZ !== 0) {
      const base = Math.atan2(inwardZ, inwardX);
      const side = this.rand() < 0.5 ? 1 : -1;
      ang = base + side * 0.95;
    } else {
      const nx0 = this.rand() * Math.PI * 2;
      const side = this.rand() < 0.5 ? 1 : -1;
      ang = nx0 + side * 0.4;
    }
    const tx = Math.cos(ang);
    const tz = Math.sin(ang);
    ai.wanderX = clamp(h.x + tx * 11, b.minX + 2, b.maxX - 2);
    ai.wanderZ = clamp(h.z + tz * 11, b.minZ + 2, b.maxZ - 2);
    ai.targetId = null;
    ai.chaseId = null;
    ai.thinkAt = frame + 6;
    ai.stuckFrames = 0;
    h.vx = tx * 3.5;
    h.vz = tz * 3.5;
  }

  // -------------------------------------------------------------------------
  // 互吞 / 复活
  // -------------------------------------------------------------------------

  private killByHole(
    eater: MatchSeat,
    victim: MatchSeat,
    frame: number,
    victimR: number,
    pushEvent: PushEvent,
  ): void {
    victim.alive = false;
    victim.vx = 0;
    victim.vz = 0;
    victim.deathR = victimR;
    victim.pendingPartyRespawnR = null;
    victim.respawnAt = frame + RESPAWN_DELAY_FRAMES;
    victim.shieldUntil = 0;
    this.clearPenaltyForSeatIndex(victim.index);
    victim.combo = 0;
    victim.comboUntil = 0;
    for (const p of PICKUP_TYPES) {
      const key = PICKUP_UNTIL_KEY[p];
      if (victim[key] > 0) {
        victim[key] = 0;
        pushEvent({ type: 'powerupEnd', holeId: victim.playerId, pickupType: p });
      }
    }
    // 网络规则：吞对手固定 +260（一栋普通住宅基础分），独立于连击与双倍，不加体型；被吞者保留积分。
    eater.score += OPPONENT_EAT_SCORE;
    eater.opponentsEaten += 1;
    if (eater.ai) {
      eater.ai.lastPreyId = victim.playerId;
      eater.ai.lastPreyAt = frame;
    }
    pushEvent({
      type: 'holeEat',
      eaterId: eater.playerId,
      victimId: victim.playerId,
      x: victim.x,
      z: victim.z,
      toX: eater.x,
      toZ: eater.z,
      points: OPPONENT_EAT_SCORE,
      multiplier: 1,
      combo: 0,
      color: victim.colorA,
      color2: victim.colorB,
      victimWasHuman: victim.isHuman,
    });
    pushEvent({
      type: 'playerDeath',
      holeId: victim.playerId,
      killerId: eater.playerId,
      killerName: eater.name,
      penalty: 0,
      respawnAt: victim.respawnAt,
    });
  }

  private respawnSeat(
    s: MatchSeat,
    frame: number,
    pushEvent: PushEvent,
  ): void {
    const newR = s.pendingPartyRespawnR !== null
      ? s.pendingPartyRespawnR
      : this.respawnBaseRadius(s.deathR);
    const candidates = this.layout.respawnPoints.length > 0
      ? this.layout.respawnPoints
      : this.layout.initialSpawns.length > 0
        ? this.layout.initialSpawns
        : [{ id: 'spawn_00', x: 0, z: 0 }];
    const threats = this.seats.filter(
      (o) => o !== s && o.alive && o.r + EPS >= newR * HOLE_EAT_RATIO,
    );
    const measured = candidates.map((c) => {
      let nearestThreat = Infinity;
      for (const t of threats) {
        nearestThreat = Math.min(nearestThreat, Math.hypot(c.x - t.x, c.z - t.z));
      }
      let food = 0;
      let smallCount = 0;
      let smallScore = 0;
      const foodReach = 3 * newR + EPS;
      for (const def of this.entityDefs) {
        if (def.kind === 'gold') continue;
        const st = this.entities[def.id];
        if (!st.active) continue;
        if (def.size > newR * EAT_RATIO + EPS) continue;
        const dx = st.x - c.x;
        const dz = st.z - c.z;
        if (Math.abs(dx) > foodReach + DIST_PREFILTER_MARGIN || Math.abs(dz) > foodReach + DIST_PREFILTER_MARGIN) continue;
        if (Math.hypot(dx, dz) <= foodReach) {
          food += def.score;
          if (isSmallPropDef(def)) {
            smallCount += 1;
            smallScore += def.score;
          }
        }
      }
      return { c, nearestThreat, food, smallCount, smallScore };
    });
    // 保持“优先远离大洞”：只在距最安全候选威胁距离差 <= RESPAWN_SAFETY_TOL 的
    // 可比安全档内，先按 3r 内全部可吞物总分（不因补给低分过滤漏算高分小 prop），
    // 其次附近小物数量/分值，再次威胁距离，最后候选 id；无威胁时 Infinity 视作等距。
    const maxThreat = measured.reduce((m, x) => Math.max(m, x.nearestThreat), -Infinity);
    const safetyBand = maxThreat === Infinity ? -Infinity : maxThreat - RESPAWN_SAFETY_TOL;
    const inBand = (x: (typeof measured)[number]) => x.nearestThreat >= safetyBand - EPS;
    let best = measured[0];
    for (let i = 1; i < measured.length; i++) {
      const c = measured[i];
      const cb = inBand(c);
      const bb = inBand(best);
      if (cb !== bb) {
        if (cb) best = c;
        continue;
      }
      let better: boolean;
      if (c.food !== best.food) better = c.food > best.food;
      else if (c.smallCount !== best.smallCount) better = c.smallCount > best.smallCount;
      else if (c.smallScore !== best.smallScore) better = c.smallScore > best.smallScore;
      else if (
        c.nearestThreat !== best.nearestThreat &&
        !(
          Number.isFinite(c.nearestThreat) &&
          Number.isFinite(best.nearestThreat) &&
          Math.abs(c.nearestThreat - best.nearestThreat) <= EPS
        )
      ) {
        better = c.nearestThreat > best.nearestThreat;
      } else {
        better = c.c.id < best.c.id;
      }
      if (better) best = c;
    }
    const spot = best.c;
    s.x = spot.x;
    s.z = spot.z;
    s.vx = 0;
    s.vz = 0;
    s.r = newR;
    s.alive = true;
    s.respawnAt = 0;
    s.deathR = 0;
    s.pendingPartyRespawnR = null;
    s.shieldUntil = frame + PROTECT_FRAMES;
    s.level = levelForRadius(newR);
    if (s.aiControlled) {
      s.ai = this.makeAI(s.isHuman, undefined, s.x, s.z);
      if (s.ai) {
        s.ai.wanderX = s.x;
        s.ai.wanderZ = s.z;
        s.ai.thinkAt = frame + 5;
      }
    }
    pushEvent({
      type: 'holeRespawn',
      holeId: s.playerId,
      x: s.x,
      z: s.z,
      r: s.r,
      shieldUntil: s.shieldUntil,
    });
  }

  // -------------------------------------------------------------------------
  // 结算（冻结；同分并列）
  // -------------------------------------------------------------------------

  private finalize(
    frame: number,
    pushEvent: PushEvent,
  ): void {
    this.phase = 'ended';
    const maxScore = Math.max(...this.seats.map((s) => s.score));
    const winners = this.seats.filter((s) => s.score === maxScore).map((s) => s.playerId);
    const sorted = [...this.seats].sort((a, b) => b.score - a.score || a.index - b.index);
    const ranking: MatchRankingEntry[] = sorted.map((s) => ({
      playerId: s.playerId,
      seat: s.index,
      name: s.name,
      isHuman: s.isHuman,
      aiControlled: s.aiControlled,
      rank: 1 + this.seats.filter((o) => o.score > s.score).length,
      champion: s.score === maxScore,
      score: s.score,
      r: s.r,
      alive: s.alive,
      eaten: s.eaten,
      buildingsEaten: s.buildingsEaten,
      opponentsEaten: s.opponentsEaten,
      goldCrates: s.goldCrates,
      colorA: s.colorA,
      colorB: s.colorB,
      colorC: s.colorC,
    }));
    for (const e of ranking) Object.freeze(e);
    const result: MatchResult = {
      kind: 'result',
      protocolVersion: 1,
      roomId: this.roomId,
      matchId: this.matchId,
      seed: this.seed,
      layoutVersion: this.layout.version,
      endedAtTick: frame,
      durationFrames: LAST_FRAME + 1,
      winners,
      ranking,
    };
    Object.freeze(result.winners);
    Object.freeze(result.ranking);
    Object.freeze(result);
    this.result = result;
    pushEvent({ type: 'roundEnd', result });
  }

  // -------------------------------------------------------------------------
  // 只读状态导出（全部保证 JSON 安全，无 Infinity/NaN）
  // -------------------------------------------------------------------------

  holeState(s: MatchSeat): NetHoleState {
    return {
      id: s.playerId,
      seat: s.index,
      name: s.name,
      isHuman: s.isHuman,
      aiControlled: s.aiControlled,
      colorA: s.colorA,
      colorB: s.colorB,
      colorC: s.colorC,
      x: q(s.x, 3),
      z: q(s.z, 3),
      vx: q(s.vx, 3),
      vz: q(s.vz, 3),
      r: q(s.r, 4),
      score: isFiniteNum(s.score) ? s.score : 0,
      alive: s.alive,
      respawnAt: isFiniteNum(s.respawnAt) ? s.respawnAt : 0,
      shieldUntil: isFiniteNum(s.shieldUntil) ? s.shieldUntil : 0,
      combo: s.combo,
      comboUntil: isFiniteNum(s.comboUntil) ? s.comboUntil : 0,
      magnetUntil: isFiniteNum(s.magnetUntil) ? s.magnetUntil : 0,
      boostUntil: isFiniteNum(s.boostUntil) ? s.boostUntil : 0,
      doubleUntil: isFiniteNum(s.doubleUntil) ? s.doubleUntil : 0,
      level: s.level,
      eaten: s.eaten,
      buildingsEaten: s.buildingsEaten,
      opponentsEaten: s.opponentsEaten,
      goldCrates: s.goldCrates,
    };
  }

  /** 差量用的洞动态字段（不含 seat/name/isHuman/颜色等静态身份字段）。 */
  holeDelta(s: MatchSeat): HoleDelta {
    return {
      id: s.playerId,
      aiControlled: s.aiControlled,
      x: q(s.x, 3),
      z: q(s.z, 3),
      vx: q(s.vx, 3),
      vz: q(s.vz, 3),
      r: q(s.r, 4),
      score: isFiniteNum(s.score) ? s.score : 0,
      alive: s.alive,
      respawnAt: isFiniteNum(s.respawnAt) ? s.respawnAt : 0,
      shieldUntil: isFiniteNum(s.shieldUntil) ? s.shieldUntil : 0,
      combo: s.combo,
      comboUntil: isFiniteNum(s.comboUntil) ? s.comboUntil : 0,
      magnetUntil: isFiniteNum(s.magnetUntil) ? s.magnetUntil : 0,
      boostUntil: isFiniteNum(s.boostUntil) ? s.boostUntil : 0,
      doubleUntil: isFiniteNum(s.doubleUntil) ? s.doubleUntil : 0,
      level: s.level,
      eaten: s.eaten,
      buildingsEaten: s.buildingsEaten,
      opponentsEaten: s.opponentsEaten,
      goldCrates: s.goldCrates,
    };
  }

  getHoles(): NetHoleState[] {
    return this.seats.map((s) => this.holeState(s));
  }

  entityState(id: string): NetEntityState {
    const st = this.entities[id];
    const out: NetEntityState = {
      id: st.id,
      active: st.active,
      x: q(st.x, 3),
      z: q(st.z, 3),
      rotY: q(st.rotY, 4),
      respawnAt: isFiniteNum(st.respawnAt) ? st.respawnAt : 0,
    };
    if (st.dist !== undefined) out.dist = q(st.dist, 3);
    if (st.active && st.pedMode !== undefined) {
      out.vx = q(st.vx ?? 0, 3);
      out.vz = q(st.vz ?? 0, 3);
      out.pedMode = st.pedMode;
      out.reactUntil = q(st.reactUntil ?? 0, 2);
      // 无威胁时以自身位置作为默认 alert 坐标，保证 full/delta 合并后字段完整一致。
      out.alertX = q(st.alertX ?? st.x, 3);
      out.alertZ = q(st.alertZ ?? st.z, 3);
      out.threatHoleId = st.threatHoleId ?? null;
      out.fleeDirX = q(st.fleeDirX ?? 0, 3);
      out.fleeDirZ = q(st.fleeDirZ ?? 0, 3);
      if (st.avoidSide !== undefined) out.avoidSide = st.avoidSide;
    }
    return out;
  }

  getEntityStates(): NetEntityState[] {
    return this.entityDefs.map((d) => this.entityState(d.id));
  }

  pickupState(id: string): NetPickupState {
    const p = this.pickups[id];
    return { id: p.id, active: p.active, respawnAt: isFiniteNum(p.respawnAt) ? p.respawnAt : 0 };
  }

  getPickupStates(): NetPickupState[] {
    return this.layout.pickups.map((d) => this.pickupState(d.id));
  }

  getSeatInfos(): MatchSeatInfo[] {
    return this.seats.map((s) => ({
      playerId: s.playerId,
      seat: s.index,
      name: s.name,
      isHuman: s.isHuman,
      isAI: !s.isHuman,
      aiControlled: s.aiControlled,
      color: s.colorId,
      colorA: s.colorA,
      colorB: s.colorB,
      colorC: s.colorC,
    }));
  }

  getSupplyStats(): SupplyStats {
    return this.supply.stats(this.entities, this.seats);
  }

  /** Read-only rebuild statistics for regression / diagnostics. */
  getRebuildStats(): RebuildStats {
    return this.rebuilding.stats({
      now: Math.max(0, this.tick) * DT,
      duration: (LAST_FRAME + 1) * DT,
      entities: this.entities,
    });
  }

  buildFull(you: FullYouInfo, acks: Record<string, number>): FullSnapshot {
    return {
      type: 'full',
      protocolVersion: 1,
      roomId: this.roomId,
      matchId: this.matchId,
      tick: this.tick,
      phase: this.phase,
      you,
      seats: this.getSeatInfos(),
      layout: this.layout,
      holes: this.getHoles(),
      entities: this.getEntityStates(),
      pickups: this.getPickupStates(),
      goldPreview: this.goldPreview ? this.goldPreview.map((c) => ({ ...c })) : null,
      goldActive: this.goldActive,
      acks: { ...acks },
      lastEventId: this.nextEventId - 1,
      result: this.result,
    };
  }

  buildDelta(
    step: StepOutput,
    baseTick: number,
    acks: Record<string, number>,
    includeDynamicEntities = true,
  ): DeltaMessage {
    const entityMap = new Map<string, NetEntityState>();
    for (const e of step.changedEntities) entityMap.set(e.id, e);
    if (includeDynamicEntities) {
      for (const e of step.routeEntities) if (!entityMap.has(e.id)) entityMap.set(e.id, e);
    }
    const delta: DeltaMessage = {
      type: 'delta',
      protocolVersion: 1,
      roomId: this.roomId,
      matchId: this.matchId,
      baseTick,
      tick: step.tick,
      phase: this.phase,
      holes: this.seats.map((s) => this.holeDelta(s)),
      entities: [...entityMap.values()].map((e) => ({
        id: e.id,
        active: e.active,
        x: e.x,
        z: e.z,
        rotY: e.rotY,
        ...(e.active ? {} : { respawnAt: e.respawnAt }),
        ...(e.dist !== undefined ? { dist: e.dist } : {}),
        ...(e.vx !== undefined ? { vx: e.vx } : {}),
        ...(e.vz !== undefined ? { vz: e.vz } : {}),
        ...(e.pedMode !== undefined ? { pedMode: e.pedMode } : {}),
        ...(e.reactUntil !== undefined ? { reactUntil: e.reactUntil } : {}),
        ...(e.alertX !== undefined ? { alertX: e.alertX } : {}),
        ...(e.alertZ !== undefined ? { alertZ: e.alertZ } : {}),
        ...(e.threatHoleId !== undefined ? { threatHoleId: e.threatHoleId } : {}),
        ...(e.fleeDirX !== undefined ? { fleeDirX: e.fleeDirX } : {}),
        ...(e.fleeDirZ !== undefined ? { fleeDirZ: e.fleeDirZ } : {}),
        ...(e.avoidSide !== undefined ? { avoidSide: e.avoidSide } : {}),
      })),
      pickups: step.changedPickups.map((p) => ({ id: p.id, active: p.active, respawnAt: p.respawnAt })),
      events: step.events,
      acks: { ...acks },
      lastEventId: this.nextEventId - 1,
    };
    if (step.goldPreview) delta.goldPreview = step.goldPreview;
    if (step.goldActiveChanged) delta.goldActive = true;
    if (step.result) delta.result = step.result;
    return delta;
  }
}
