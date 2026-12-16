import type { PartyAction, PartyState } from './party';
// 黑洞大冒险 · 好友联机共享协议（纯 TypeScript，无 DOM / Node / 三方依赖）
//
// 客户端与服务端都 import 本文件：
//   - 类型：消息、快照、差量、事件、布局、结算
//   - 常量：20Hz 帧时基、金箱/复活/保护/道具/连击/输入保持的精确帧数
//   - 共享移动模型：客户端本地预演与服务端权威移动使用同一套加速度/速度公式
//   - 快照还原辅助：createViewFromFull / applyDelta / applyFull（差量基准不符时返回 BASE_MISMATCH）
//
// 帧语义（全部以服务端帧号 tick 为准，0..2399 为有效帧）：
//   - tick 表示“最后一帧已处理完的帧号”；帧 0 处理前为 -1。
//   - EXCLUSIVE 截止字段（shieldUntil / magnetUntil / boostUntil / doubleUntil）：
//       在帧 f 仍有效当且仅当 f < until；帧 f === until 开始时到期。
//       道具在帧 T 拾取、持续 N 帧：T+1..T+N 有效，until = T+N+1。
//   - 保护：帧 T 被吞，T+60 开始时复活，T+60..T+99 受保护（shieldUntil = T+100）。
//   - comboUntil 为 INCLUSIVE 的最后有效帧：帧 T 吃到的连击到帧 T+60 仍可续上，T+61 开始时清零。
//   - respawnAt：角色/行人/车辆/道具计划再次出现的帧号；0 表示没有计划（静态物被吃后不再出现）。
//   - 输入：帧 T 最后采用某输入后覆盖 T..T+4；若无更新，帧 T+5 移动前方向归零。
//   - 金箱：帧 1700 预告 3 个落点，帧 1800 开始生成并可争夺；金箱不参与体型与倍率计算。

import type {
  EntityDef,
  EntityKind,
  PickupDef,
  PickupType,
  RouteDef,
  Vec2,
} from '../src/game/sim/types';

export type { EntityDef, EntityKind, PickupDef, PickupType, RouteDef, Vec2 };
export type PedMode = 'walk' | 'react' | 'flee' | 'calm';

export const PROTOCOL_VERSION = 1;

export const TICK_RATE = 20;
export const TICK_MS = 1000 / TICK_RATE;
export const FRAME_COUNT = 2400;
export const LAST_FRAME = FRAME_COUNT - 1;
export const COUNTDOWN_MS = 3000;
export const GOLD_PREVIEW_FRAME = 1700;
export const GOLD_SPAWN_FRAME = 1800;
export const RECONNECT_GRACE_FRAMES = 300;
/** 开局前（大厅/倒计时）房主掉线保留席位与原房主权限 3 分钟；普通成员保留较短重连窗口。 */
export const LOBBY_RECONNECT_HOST_MS = 3 * 60 * 1000;
export const LOBBY_RECONNECT_MEMBER_MS = 30 * 1000;
/** 客户端在 createRoom/joinRoom 声明、服务端在 welcome 回显的可选能力。 */
export const LOBBY_RECONNECT_CAPABILITY = 'lobbyReconnect';
export const RESPAWN_DELAY_FRAMES = 60;
export const PROTECT_FRAMES = 40;
export const INPUT_TTL_FRAMES = 5;
export const COMBO_WINDOW_FRAMES = 60;
export const PICKUP_RESPAWN_FRAMES = 220;
export const PICKUP_COLLECT_RADIUS = 1.05;
export const HOLE_EAT_RATIO = 1.25;
export const RESPAWN_RADIUS_FACTOR = 0.85;
export const NET_START_RADIUS = 0.92;
export const START_RADIUS = NET_START_RADIUS;
export const MIN_RADIUS = 1.05;
export const MAX_RADIUS = 5.45;
export const EAT_RATIO = 1.0;
export const HOUSE_BASE_SCORE = 260;
export const OPPONENT_EAT_SCORE = 260; // 一栋普通住宅基础分，独立于连击/双倍/金箱
export const GOLD_CRATE_SCORE = 520; // 两栋普通住宅基础分，不受倍率影响
export const MAGNET_RANGE_BASE = 8.4;
export const MAGNET_RANGE_PER_RADIUS = 2.2;

export const PICKUP_DURATION_FRAMES: Record<PickupType, number> = {
  magnet: 180, // 9s
  boost: 110, // 5.5s
  double: 220, // 11s
};

/** 与服务端权威规则一致的数值常量（客户端预演/UI 可读）。 */
export const NET_RULES = {
  protocolVersion: PROTOCOL_VERSION,
  tickRate: TICK_RATE,
  tickMs: TICK_MS,
  frameCount: FRAME_COUNT,
  lastFrame: LAST_FRAME,
  countdownMs: COUNTDOWN_MS,
  goldPreviewFrame: GOLD_PREVIEW_FRAME,
  goldSpawnFrame: GOLD_SPAWN_FRAME,
  reconnectGraceFrames: RECONNECT_GRACE_FRAMES,
  lobbyReconnectHostMs: LOBBY_RECONNECT_HOST_MS,
  lobbyReconnectMemberMs: LOBBY_RECONNECT_MEMBER_MS,
  respawnDelayFrames: RESPAWN_DELAY_FRAMES,
  protectFrames: PROTECT_FRAMES,
  inputTtlFrames: INPUT_TTL_FRAMES,
  comboWindowFrames: COMBO_WINDOW_FRAMES,
  pickupRespawnFrames: PICKUP_RESPAWN_FRAMES,
  pickupDurationFrames: PICKUP_DURATION_FRAMES,
  holeEatRatio: HOLE_EAT_RATIO,
  respawnRadiusFactor: RESPAWN_RADIUS_FACTOR,
  startRadius: NET_START_RADIUS,
  maxRadius: MAX_RADIUS,
  opponentEatScore: OPPONENT_EAT_SCORE,
  goldCrateScore: GOLD_CRATE_SCORE,
  houseBaseScore: HOUSE_BASE_SCORE,
} as const;

/** 可玩区域（服务端以布局 bounds 为准，默认与单机一致）。 */
/** 与 src/game/sim/layout.ts 的 PLAY_BOUNDS 保持一致（由地图/边界一致性测试守护）。 */
export const DEFAULT_PLAY_BOUNDS = { minX: -78, maxX: 76, minZ: -66, maxZ: 66 } as const;
export interface Bounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

/** 共享移动模型常量，与 src/game/sim/constants.ts 当前单机数值对齐；radiusSpeed 为负：小洞更快、大洞稍慢。 */
export const MOVE_MODEL = {
  baseSpeed: 11.2,
  radiusSpeed: -0.38,
  accel: 62,
  decel: 50,
  boostFactor: 1.62,
  minRadius: MIN_RADIUS,
  maxRadius: MAX_RADIUS,
  stopDeadzone: 0.02,
} as const;

// ---------------------------------------------------------------------------
// 颜色与 AI 名册
// ---------------------------------------------------------------------------

export interface ColorTheme {
  id: string;
  colorA: string;
  colorB: string;
  colorC: string;
}

export const PLAYER_COLORS: readonly ColorTheme[] = [
  { id: 'pink', colorA: '#ff3d9a', colorB: '#22e3ff', colorC: '#ffe04a' },
  { id: 'mint', colorA: '#2fe0b0', colorB: '#baffea', colorC: '#ffffff' },
  { id: 'grape', colorA: '#9a6bff', colorB: '#e3d0ff', colorC: '#ffffff' },
  { id: 'sun', colorA: '#ffb020', colorB: '#ffe58a', colorC: '#ffffff' },
  { id: 'sky', colorA: '#3d9bff', colorB: '#bfe4ff', colorC: '#ffffff' },
  { id: 'coral', colorA: '#ff6b4a', colorB: '#ffd0bf', colorC: '#ffffff' },
  { id: 'lime', colorA: '#8bd94a', colorB: '#e2ffbf', colorC: '#ffffff' },
  { id: 'rose', colorA: '#ff7ac8', colorB: '#ffd9ee', colorC: '#ffffff' },
] as const;

export interface AIRosterEntry {
  name: string;
  aggression: number;
  caution: number;
  speed: number;
}

export const AI_ROSTER: readonly AIRosterEntry[] = [
  { name: '桃桃', aggression: 0.96, caution: 0.8, speed: 6.35 },
  { name: '薄荷', aggression: 0.64, caution: 1.06, speed: 6.05 },
  { name: '葡萄', aggression: 0.8, caution: 0.95, speed: 6.2 },
  { name: '布丁', aggression: 0.72, caution: 1.0, speed: 6.1 },
  { name: '可乐', aggression: 0.88, caution: 0.86, speed: 6.28 },
  { name: '星星', aggression: 0.58, caution: 1.08, speed: 6.0 },
  { name: '团团', aggression: 0.76, caution: 0.98, speed: 6.16 },
  { name: '糯米', aggression: 0.68, caution: 1.02, speed: 6.08 },
] as const;

/** 人类席位被 AI 接管时使用的默认 AI 参数。 */
export const TAKEOVER_AI: AIRosterEntry = { name: '', aggression: 0.82, caution: 0.94, speed: 6.25 };
export const MAX_ROOM_HUMANS = 8;
export const MIN_ROOM_HUMANS = 2;
/** 大厅空位 AI 补位后总席位。 */
export const MAX_MATCH_SEATS = 8;

// ---------------------------------------------------------------------------
// 布局（每房独立；当前固定地图版本，后续可替换为按种子生成）
// ---------------------------------------------------------------------------

export interface GoldSpawnDef {
  id: string;
  x: number;
  z: number;
  rotY: number;
}

export interface RespawnPointDef {
  id: string;
  x: number;
  z: number;
}

export interface RoundLayout {
  /** 地图版本文本标签（如 "bh-mapgen-3"）；客户端/服务端可校验。 */
  version: string;
  /** 本局地图种子（同一房间下一局更换）；与 mapSeed 相同。 */
  seed: number;
  /** 单机生成器数值版本号（MapLayout.version）；真实服务端布局总会填写。 */
  mapVersion?: number;
  /** 本局地图种子数值（MapLayout.mapSeed）；真实服务端布局总会填写。 */
  mapSeed?: number;
  /** 生成器为每个街区选取的主题（A1..D4）；真实服务端布局总会填写。 */
  blockThemes?: Record<string, string>;
  bounds: Bounds;
  /** 完整可渲染实体定义（含 3 个金箱 def，kind === 'gold'；不含单机金箱）。 */
  entities: EntityDef[];
  pickups: PickupDef[];
  routes: RouteDef[];
  /** 复活候选点，按 id 升序用于复活平局决胜。 */
  respawnPoints: RespawnPointDef[];
  /** 开局出生点（分散街区）。 */
  initialSpawns: RespawnPointDef[];
  /** 本局三个金箱落点。 */
  goldSpawns: GoldSpawnDef[];
}

// ---------------------------------------------------------------------------
// 运行时状态（字段语义沿用 src/game/sim/types.ts 的 HoleState / EntityState 等）
// ---------------------------------------------------------------------------

export interface NetHoleState {
  /** 稳定玩家 ID，也是洞 ID；一局内不变。 */
  id: string;
  /** 开局抽定的固定席位顺序（0 起），重连不改变。 */
  seat: number;
  name: string;
  /** 原始席位是否为真人（AI 补位为 false；被接管的真人为 true）。 */
  isHuman: boolean;
  /** 当前是否由 AI 控制（AI 补位恒为 true；真人掉线超时/主动退出后为 true）。 */
  aiControlled: boolean;
  colorA: string;
  colorB: string;
  colorC: string;
  x: number;
  z: number;
  vx: number;
  vz: number;
  r: number;
  score: number;
  alive: boolean;
  /** 计划复活帧号；0 表示无（存活时为 0）。 */
  respawnAt: number;
  /** 保护截止帧（exclusive）；0 表示无保护。 */
  shieldUntil: number;
  combo: number;
  /** 连击最后有效帧（inclusive）；<= 当前帧且 combo>0 时仍有效。 */
  comboUntil: number;
  /** 以下均为 exclusive 截止帧，0 表示未激活。 */
  magnetUntil: number;
  boostUntil: number;
  doubleUntil: number;
  level: number;
  /** 吞掉的城市物品总数（不含金箱）。 */
  eaten: number;
  /** 吞楼数：house / building / tall / landmark。 */
  buildingsEaten: number;
  /** 吞掉对手次数。 */
  opponentsEaten: number;
  /** 获得的金箱数。 */
  goldCrates: number;
}

export interface NetEntityState {
  id: string;
  active: boolean;
  x: number;
  z: number;
  rotY: number;
  /** 再次出现的帧号；0 表示无计划（被吃后永久消失）。 */
  respawnAt: number;
  /** 行人/车辆沿路线距离。 */
  dist?: number;
  /** 动态速度（单位/秒）；行人使用，车辆由 rotY/路线给出。 */
  vx?: number;
  vz?: number;
  /** 行人行为状态：正常行走 / 受惊停顿 / 逃离 / 冷静返回路线；车辆无此字段。 */
  pedMode?: PedMode;
  /** 受惊停顿结束帧（帧号，可含小数）；仅行人。 */
  reactUntil?: number;
  /** 最近一次感知到的威胁位置/洞 ID；仅行人。 */
  alertX?: number;
  alertZ?: number;
  threatHoleId?: string | null;
  /** 逃离方向与绕障持久侧；仅行人。 */
  fleeDirX?: number;
  fleeDirZ?: number;
  avoidSide?: 1 | -1;
}

export interface NetPickupState {
  id: string;
  active: boolean;
  respawnAt: number;
}

export interface GoldCratePosition {
  id: string;
  x: number;
  z: number;
}

/** 单帧状态变化（服务端内部/测试可用）。 */
export interface FrameDeltaState {
  holes: NetHoleState[];
  entities: NetEntityState[];
  pickups: NetPickupState[];
  goldPreview?: GoldCratePosition[];
  goldActive?: boolean;
}

// ---------------------------------------------------------------------------
// 事件（每个事件有唯一递增 id 与发生帧 tick）
// ---------------------------------------------------------------------------

interface EventBase {
  id: number;
  tick: number;
}

export type NetEvent =
  | (EventBase & {
      type: 'eat';
      holeId: string;
      entityId: string;
      kind: EntityKind;
      variant: string;
      x: number;
      z: number;
      basePoints: number;
      points: number;
      multiplier: number;
      combo: number;
      toX: number;
      toZ: number;
      size: number;
      color: string;
      color2?: string;
      label?: string;
      landmarkIndex?: 0 | 1 | 2;
    })
  | (EventBase & {
      type: 'holeEat';
      eaterId: string;
      victimId: string;
      x: number;
      z: number;
      toX: number;
      toZ: number;
      /** 固定 260，独立于连击与倍率。 */
      points: number;
      multiplier: 1;
      combo: 0;
      color: string;
      color2: string;
      /** 被吞者是否为原真人席位（含已被 AI 接管的真人席位）。 */
      victimWasHuman: boolean;
    })
  | (EventBase & {
      type: 'pickup';
      holeId: string;
      pickupId: string;
      pickupType: PickupType;
      x: number;
      z: number;
      /** 持续帧数 N：T+1..T+N 有效。 */
      durationFrames: number;
      /** exclusive 截止帧。 */
      until: number;
    })
  | (EventBase & { type: 'powerupEnd'; holeId: string; pickupType: PickupType })
  | (EventBase & { type: 'levelUp'; holeId: string; level: number; levelName: string; r: number })
  | (EventBase & {
      type: 'playerDeath';
      holeId: string;
      killerId: string;
      killerName: string;
      /** 按网络规则被吞者不扣分。 */
      penalty: 0;
      respawnAt: number;
    })
  | (EventBase & {
      type: 'holeRespawn';
      holeId: string;
      x: number;
      z: number;
      r: number;
      shieldUntil: number;
    })
  | (EventBase & { type: 'goldPreview'; crates: GoldCratePosition[] })
  | (EventBase & { type: 'goldSpawn'; crates: GoldCratePosition[] })
  | (EventBase & { type: 'roundEnd'; result: MatchResult });

// ---------------------------------------------------------------------------
// 结算（仅服务端生成，冻结后重复请求返回同一对象）
// ---------------------------------------------------------------------------

export interface MatchRankingEntry {
  playerId: string;
  seat: number;
  name: string;
  isHuman: boolean;
  /** AI 补位为 true；被 AI 接管的真人席位为 true 且 isHuman=true。 */
  aiControlled: boolean;
  /** 名次：同分并列（1 + 分数严格高于自己的人数）。 */
  rank: number;
  /** 是否并列冠军（所有最高分玩家均为 true）。 */
  champion: boolean;
  score: number;
  r: number;
  alive: boolean;
  eaten: number;
  buildingsEaten: number;
  opponentsEaten: number;
  goldCrates: number;
  colorA: string;
  colorB: string;
  colorC: string;
}

export interface MatchResult {
  kind: 'result';
  protocolVersion: number;
  roomId: string;
  matchId: string;
  seed: number;
  layoutVersion: string;
  endedAtTick: number;
  durationFrames: number;
  /** 所有最高分玩家（rank === 1），不按加入顺序/房主/延迟区分先后。 */
  winners: string[];
  /** 按 score 降序展示；同分者 rank 相同，展示顺序仅按固定席位号稳定排列。 */
  ranking: MatchRankingEntry[];
}

// ---------------------------------------------------------------------------
// 房间 / 对局信息
// ---------------------------------------------------------------------------

export type RoomPhase = 'lobby' | 'countdown' | 'playing' | 'ended';

export interface RoomMember {
  playerId: string;
  name: string;
  color: string; // 主题 id
  colorA: string;
  colorB: string;
  colorC: string;
  isHost: boolean;
  ready: boolean;
  seat: number | null;
  isAI: boolean;
  aiControlled: boolean;
  /** 大厅/倒计时：该成员当前连接是否在线；缺省视为在线（兼容旧服务端）。 */
  online?: boolean;
}

export interface RoomState {
  type: 'roomState';
  protocolVersion: number;
  roomId: string; // 六位邀请码
  phase: Exclude<RoomPhase, 'ended'> | 'ended';
  hostId: string | null;
  aiFill: boolean;
  /** 大厅/倒计时：在线真人成员；开局时：全部席位（真人 + AI 补位），按席位顺序。 */
  members: RoomMember[];
  humanCount: number;
  aiCount: number;
  totalSeats: number;
  matchId: string | null;
  /** 倒计时阶段剩余毫秒（仅 countdown 提供，用于客户端本地倒计）。 */
  countdownMs?: number;
}

export interface MatchSeatInfo {
  playerId: string;
  seat: number;
  name: string;
  isHuman: boolean;
  isAI: boolean;
  aiControlled: boolean;
  color: string;
  colorA: string;
  colorB: string;
  colorC: string;
}

export interface FullYouInfo {
  /** 本连接绑定的本地玩家 ID；客户端必须以它作为本地洞 ID（各视角不同）。 */
  playerId: string;
  /** 本局重连凭据，仅下发给本人，不广播。 */
  reconnectToken: string;
  hostId: string | null;
  /** true 表示已接入但不再拥有控制权（超时 AI 接管后重连/观战）。 */
  spectator: boolean;
  lastProcessedSeq: number;
}

export interface FullSnapshot {
  type: 'full';
  protocolVersion: number;
  roomId: string;
  matchId: string;
  /** 最后已处理帧号；帧 0 之前为 -1。 */
  tick: number;
  phase: 'playing' | 'ended';
  you: FullYouInfo;
  seats: MatchSeatInfo[];
  layout: RoundLayout;
  holes: NetHoleState[];
  /** 全量实体（静态 + 动态 + 金箱）。 */
  entities: NetEntityState[];
  pickups: NetPickupState[];
  goldPreview: GoldCratePosition[] | null;
  goldActive: boolean;
  /** 各玩家已处理（采用）的输入序号。 */
  acks: Record<string, number>;
  /** 已分配的最大事件 id；full 不重放历史事件。 */
  lastEventId: number;
  result: MatchResult | null;
}

export interface EntityDelta {
  id: string;
  active: boolean;
  x?: number;
  z?: number;
  rotY?: number;
  respawnAt?: number;
  dist?: number;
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

export interface PickupDelta {
  id: string;
  active: boolean;
  respawnAt: number;
}

/** 差量中的洞状态：只带动态字段，客户端按 id 合并进 full 中的完整 NetHoleState（静态身份/颜色不变）。 */
export type HoleDelta = Partial<NetHoleState> & { id: string };

export interface DeltaMessage {
  type: 'delta';
  protocolVersion: number;
  roomId: string;
  matchId: string;
  /** 客户端应用此差量前必须已持有 tick === baseTick 的前一状态。 */
  baseTick: number;
  tick: number;
  phase: 'playing' | 'ended';
  /** 全部席位的最新动态状态（合并进视图；静态字段见 full.seats / full.holes）。 */
  holes: HoleDelta[];
  /** 实体变化：被吃/再生的实体、金箱激活；偶数帧附带全部活跃行人/车辆位置（10Hz）。 */
  entities: EntityDelta[];
  /** 本帧变化的道具（拾取/再生）。 */
  pickups: PickupDelta[];
  events: NetEvent[];
  acks: Record<string, number>;
  goldPreview?: GoldCratePosition[];
  goldActive?: boolean;
  lastEventId: number;
  /** 仅最后一帧（tick 2399）携带。 */
  result?: MatchResult;
}

// ---------------------------------------------------------------------------
// 客户端 -> 服务端消息
// ---------------------------------------------------------------------------

export interface CreateRoomMessage {
  type: 'createRoom';
  name: string;
  color?: string;
  requestId?: string;
  /** 可选客户端能力（如 'lobbyReconnect'）；旧客户端省略。 */
  capabilities?: string[];
}
export interface JoinRoomMessage {
  type: 'joinRoom';
  code: string;
  name: string;
  color?: string;
  requestId?: string;
  /** 可选客户端能力（如 'lobbyReconnect'）；旧客户端省略。 */
  capabilities?: string[];
}
export interface ReadyMessage {
  type: 'ready';
  roomId: string;
  ready: boolean;
}
export interface SetAiFillMessage {
  type: 'setAiFill';
  roomId: string;
  enabled: boolean;
}
export interface TransferHostMessage {
  type: 'transferHost';
  roomId: string;
  targetPlayerId: string;
}
export interface StartMessage {
  type: 'start';
  roomId: string;
}
export interface LeaveMessage {
  type: 'leave';
  roomId: string;
  matchId?: string;
  /** 放弃重连/后台释放时可选携带凭据，在未绑定连接上验证后立即离房。 */
  playerId?: string;
  reconnectToken?: string;
}
export interface RematchMessage {
  type: 'rematch';
  roomId: string;
  matchId: string;
}
export interface ReconnectMessage {
  type: 'reconnect';
  roomId: string;
  /** 对局/结算阶段必填；大厅/倒计时席位恢复时省略或为空（兼容旧客户端的局中重连仍始终携带）。 */
  matchId?: string;
  playerId: string;
  reconnectToken: string;
}
export interface InputMessage {
  type: 'input';
  roomId: string;
  matchId: string;
  /** 单调递增输入序号（每连接从 1 起即可；重连后序号基线重置，客户端可按 1 重新开始）。 */
  seq: number;
  moveX: number;
  moveZ: number;
}
export interface RequestFullMessage {
  type: 'requestFull';
  roomId: string;
  matchId: string;
}
export interface GetResultMessage {
  type: 'getResult';
  roomId: string;
  matchId: string;
}
export interface PingMessage {
  type: 'ping';
  t?: number;
}

export interface PartyActionMessage {
  type: 'partyAction';
  protocolVersion: number;
  roomId: string;
  matchId: string;
  action: PartyAction;
}

export type ClientMessage =
  | PartyActionMessage
  | CreateRoomMessage
  | JoinRoomMessage
  | ReadyMessage
  | SetAiFillMessage
  | TransferHostMessage
  | StartMessage
  | LeaveMessage
  | RematchMessage
  | ReconnectMessage
  | InputMessage
  | RequestFullMessage
  | GetResultMessage
  | PingMessage;

// ---------------------------------------------------------------------------
// 服务端 -> 客户端消息
// ---------------------------------------------------------------------------

export interface WelcomeMessage {
  type: 'welcome';
  protocolVersion: number;
  roomId: string;
  playerId: string;
  reconnectToken: string;
  hostId: string | null;
  requestId?: string;
  /** 服务端确认支持的可选能力；仅当客户端声明时回显，旧客户端忽略未知字段。 */
  capabilities?: string[];
}

export interface ErrorMessage {
  type: 'error';
  code: string;
  message: string;
  roomId?: string;
  matchId?: string;
  requestType?: string;
  requestId?: string;
}

export interface ResultMessage {
  type: 'result';
  protocolVersion: number;
  roomId: string;
  matchId: string;
  result: MatchResult;
}

export interface LeftMessage {
  type: 'left';
  protocolVersion: number;
  roomId: string;
}

export interface PongMessage {
  type: 'pong';
  t?: number;
}

export interface PartyMessage {
  type: 'party';
  protocolVersion: number;
  roomId: string;
  matchId: string;
  tick: number;
  serverMs: number;
  state: PartyState;
}

export type ServerMessage =
  | PartyMessage
  | WelcomeMessage
  | RoomState
  | ErrorMessage
  | FullSnapshot
  | DeltaMessage
  | ResultMessage
  | LeftMessage
  | PongMessage;

// ---------------------------------------------------------------------------
// 共享移动模型（与服务端权威移动的加速/减速/速度公式一致）
// ---------------------------------------------------------------------------

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** 归一化移动输入：非有限值归零；长度 < 0.02 视为松手；长度 > 1 截断为单位向量。 */
export function normalizeMoveInput(moveX: number, moveZ: number): { x: number; z: number } {
  if (!Number.isFinite(moveX) || !Number.isFinite(moveZ)) return { x: 0, z: 0 };
  const len = Math.hypot(moveX, moveZ);
  if (len < MOVE_MODEL.stopDeadzone) return { x: 0, z: 0 };
  const k = len > 1 ? 1 / len : 1;
  return { x: moveX * k, z: moveZ * k };
}

/** 目标速度（方向 * 当前腿速）；boostActive 为本帧判定捕获的加速状态。 */
export function targetVelocityFor(
  radius: number,
  boostActive: boolean,
  input: { x: number; z: number },
): { vx: number; vz: number } {
  const speed =
    (MOVE_MODEL.baseSpeed + MOVE_MODEL.radiusSpeed * clamp(radius, MOVE_MODEL.minRadius, MOVE_MODEL.maxRadius)) *
    (boostActive ? MOVE_MODEL.boostFactor : 1);
  const n = normalizeMoveInput(input.x, input.z);
  if (Math.hypot(n.x, n.z) > MOVE_MODEL.stopDeadzone) return { vx: n.x * speed, vz: n.z * speed };
  return { vx: 0, vz: 0 };
}

/** 以有限加速度逼近目标速度（服务端 20Hz 步长 dt=0.05）。 */
export function approachVelocity(
  vx: number,
  vz: number,
  tvx: number,
  tvz: number,
  maxDelta: number,
): { vx: number; vz: number } {
  const dvx = tvx - vx;
  const dvz = tvz - vz;
  const dl = Math.hypot(dvx, dvz);
  if (dl <= maxDelta || dl < 1e-6) return { vx: tvx, vz: tvz };
  const k = maxDelta / dl;
  return { vx: vx + dvx * k, vz: vz + dvz * k };
}

export interface MovementHole {
  x: number;
  z: number;
  vx: number;
  vz: number;
  r: number;
  alive: boolean;
  boostUntil: number;
}

/**
 * 客户端本地预演/共享移动一步（黑洞仅受可玩边界钳制，可自由穿过场景建筑与静物，不命中即不吞食）。
 * input 为原始输入（内部归一化）。frame 为要推进到的逻辑帧号。
 */
export function stepMovement(
  h: MovementHole,
  input: { x: number; z: number },
  frame: number,
  bounds: Bounds = DEFAULT_PLAY_BOUNDS,
  dt: number = TICK_MS / 1000,
): { x: number; z: number; vx: number; vz: number } {
  if (!h.alive) return { x: h.x, z: h.z, vx: 0, vz: 0 };
  const n = normalizeMoveInput(input.x, input.z);
  const moving = Math.hypot(n.x, n.z) > MOVE_MODEL.stopDeadzone;
  const target = targetVelocityFor(h.r, frame < h.boostUntil, n);
  const maxDelta = (moving ? MOVE_MODEL.accel : MOVE_MODEL.decel) * dt;
  const v = approachVelocity(h.vx, h.vz, target.vx, target.vz, maxDelta);
  return {
    x: clamp(h.x + v.vx * dt, bounds.minX, bounds.maxX),
    z: clamp(h.z + v.vz * dt, bounds.minZ, bounds.maxZ),
    vx: v.vx,
    vz: v.vz,
  };
}

/** 第 T 帧采用的输入在 T..T+4 有效；T+5 移动前归零。 */
export function isInputFresh(lastInputFrame: number | null, frame: number): boolean {
  return lastInputFrame !== null && frame >= lastInputFrame && frame <= lastInputFrame + INPUT_TTL_FRAMES - 1;
}

/** 供 UI 计算效果剩余时间（秒，基于当前已处理帧 tick）。 */
export function effectRemainingSeconds(until: number, tick: number): number {
  return Math.max(0, until - tick) / TICK_RATE;
}

// ---------------------------------------------------------------------------
// 快照还原辅助（客户端渲染层可直接使用）
// ---------------------------------------------------------------------------

export interface MatchView {
  protocolVersion: number;
  roomId: string;
  matchId: string;
  /** 最后已应用的帧号；full 为 -1 表示尚未推进。 */
  tick: number;
  phase: 'playing' | 'ended';
  you: FullYouInfo;
  seats: MatchSeatInfo[];
  layout: RoundLayout;
  holes: Record<string, NetHoleState>;
  entities: Record<string, NetEntityState>;
  pickups: Record<string, NetPickupState>;
  goldPreview: GoldCratePosition[] | null;
  goldActive: boolean;
  acks: Record<string, number>;
  lastEventId: number;
  result: MatchResult | null;
}

/** 由 full 全量快照创建全新视图（重连/请求全量时调用，旧视图应整体丢弃）。 */
export function createViewFromFull(full: FullSnapshot): MatchView {
  const holes: Record<string, NetHoleState> = {};
  for (const h of full.holes) holes[h.id] = { ...h };
  const entities: Record<string, NetEntityState> = {};
  for (const e of full.entities) entities[e.id] = { ...e };
  const pickups: Record<string, NetPickupState> = {};
  for (const p of full.pickups) pickups[p.id] = { ...p };
  return {
    protocolVersion: full.protocolVersion,
    roomId: full.roomId,
    matchId: full.matchId,
    tick: full.tick,
    phase: full.phase,
    you: { ...full.you },
    seats: full.seats.map((s) => ({ ...s })),
    layout: full.layout,
    holes,
    entities,
    pickups,
    goldPreview: full.goldPreview ? full.goldPreview.map((c) => ({ ...c })) : null,
    goldActive: full.goldActive,
    acks: { ...full.acks },
    lastEventId: full.lastEventId,
    result: full.result,
  };
}

export type ApplyDeltaResult =
  | { ok: true; view: MatchView; events: NetEvent[]; duplicateEvents: number }
  | { ok: false; reason: 'BASE_MISMATCH' | 'MATCH_MISMATCH' | 'STALE_DELTA'; view: MatchView };

/**
 * 应用一条差量，返回新视图与“首次出现”的事件列表（重复事件自动丢弃）。
 * - 局 ID/房间不符：MATCH_MISMATCH（丢弃，不改变视图）。
 * - tick <= 当前 tick：STALE_DELTA（重复/旧差量，丢弃）。
 * - baseTick !== 当前 tick：BASE_MISMATCH（客户端应发送 requestFull 请求全量）。
 * - 事件 id <= lastEventId 的被过滤，不重复触发特效/音效。
 */
export function applyDelta(view: MatchView, delta: DeltaMessage): ApplyDeltaResult {
  if (delta.roomId !== view.roomId || delta.matchId !== view.matchId) {
    return { ok: false, reason: 'MATCH_MISMATCH', view };
  }
  if (delta.tick <= view.tick) {
    return { ok: false, reason: 'STALE_DELTA', view };
  }
  if (delta.baseTick !== view.tick) {
    return { ok: false, reason: 'BASE_MISMATCH', view };
  }
  const holes: Record<string, NetHoleState> = { ...view.holes };
  for (const h of delta.holes) {
    const prev = holes[h.id];
    if (prev) holes[h.id] = { ...prev, ...h, id: h.id };
  }
  const entities: Record<string, NetEntityState> = { ...view.entities };
  for (const e of delta.entities) {
    const prev = entities[e.id];
    const next: NetEntityState = prev ? { ...prev } : { id: e.id, active: e.active, x: 0, z: 0, rotY: 0, respawnAt: 0 };
    next.active = e.active;
    if (e.x !== undefined) next.x = e.x;
    if (e.z !== undefined) next.z = e.z;
    if (e.rotY !== undefined) next.rotY = e.rotY;
    if (e.active) next.respawnAt = e.respawnAt ?? 0;
    else if (e.respawnAt !== undefined) next.respawnAt = e.respawnAt;
    if (e.dist !== undefined) next.dist = e.dist;
    if (e.vx !== undefined) next.vx = e.vx;
    if (e.vz !== undefined) next.vz = e.vz;
    if (e.pedMode !== undefined) next.pedMode = e.pedMode;
    if (e.reactUntil !== undefined) next.reactUntil = e.reactUntil;
    if (e.alertX !== undefined) next.alertX = e.alertX;
    if (e.alertZ !== undefined) next.alertZ = e.alertZ;
    if (e.threatHoleId !== undefined) next.threatHoleId = e.threatHoleId;
    if (e.fleeDirX !== undefined) next.fleeDirX = e.fleeDirX;
    if (e.fleeDirZ !== undefined) next.fleeDirZ = e.fleeDirZ;
    if (e.avoidSide !== undefined) next.avoidSide = e.avoidSide;
    entities[e.id] = next;
  }
  const pickups: Record<string, NetPickupState> = { ...view.pickups };
  for (const p of delta.pickups) pickups[p.id] = { ...p };

  let lastEventId = view.lastEventId;
  const fresh: NetEvent[] = [];
  let duplicateEvents = 0;
  for (const ev of delta.events) {
    if (ev.id <= view.lastEventId) {
      duplicateEvents += 1;
      continue;
    }
    if (ev.id > lastEventId) lastEventId = ev.id;
    fresh.push(ev);
  }
  if (delta.lastEventId > lastEventId) lastEventId = delta.lastEventId;

  const nextView: MatchView = {
    ...view,
    tick: delta.tick,
    phase: delta.phase,
    holes,
    entities,
    pickups,
    goldPreview: delta.goldPreview ? delta.goldPreview.map((c) => ({ ...c })) : view.goldPreview,
    goldActive: delta.goldActive !== undefined ? delta.goldActive : view.goldActive,
    acks: { ...delta.acks },
    lastEventId,
    result: delta.result !== undefined ? delta.result : view.result,
  };
  return { ok: true, view: nextView, events: fresh, duplicateEvents };
}

/** 用新的全量快照整体替换视图（旧 matchId 的旧状态立即作废）。 */
export function applyFull(_previous: MatchView | null, full: FullSnapshot): { view: MatchView; events: [] } {
  return { view: createViewFromFull(full), events: [] };
}

/** 本地玩家对应的洞状态（各客户端视角的本地 ID 不同）。 */
export function getLocalHole(view: MatchView): NetHoleState | null {
  return view.holes[view.you.playerId] ?? null;
}

/** 活跃实体 + 对应定义（供渲染层构建/更新场景）。 */
export function listActiveEntities(view: MatchView): Array<{ def: EntityDef; state: NetEntityState }> {
  const defs = new Map(view.layout.entities.map((d) => [d.id, d]));
  const out: Array<{ def: EntityDef; state: NetEntityState }> = [];
  for (const id of Object.keys(view.entities)) {
    const state = view.entities[id];
    const def = defs.get(id);
    if (def && state.active) out.push({ def, state });
  }
  return out;
}

/** 解析客户端收到的原始 JSON 文本；无效消息返回 null（由调用方记录/忽略）。 */
export function parseServerMessage(raw: string): ServerMessage | null {
  try {
    const v = JSON.parse(raw) as ServerMessage;
    if (!v || typeof v !== 'object' || typeof (v as { type?: unknown }).type !== 'string') return null;
    return v;
  } catch {
    return null;
  }
}
