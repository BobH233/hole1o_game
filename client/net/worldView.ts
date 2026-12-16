// Adapters between shared/protocol.ts wire types and the client's view models:
//  - RoomState  → RoomView (lobby UI)
//  - MatchResult → OnlineResultView (tied ranking + rematch panel)
//  - NetEvent   → SimEvent (for reusing single-player FX/audio handlers)
//  - MatchView + render-only positions → SimState (what the renderer consumes)
// DOM-free.

import {
  COUNTDOWN_MS,
  FRAME_COUNT,
  GOLD_PREVIEW_FRAME,
  GOLD_SPAWN_FRAME,
  MAX_MATCH_SEATS,
  TICK_MS,
  TICK_RATE,
  type FullSnapshot,
  type MatchResult,
  type MatchSeatInfo,
  type MatchView,
  type NetEntityState,
  type NetEvent,
  type NetHoleState,
  type NetPickupState,
  type PedMode,
  type RoomMember,
  type RoomState,
  type RoundLayout,
} from '../../shared/protocol';
import type {
  EntityState,
  HoleState,
  PickupState,
  RankingEntry,
  RoundResult,
  SimEvent,
  SimState,
} from '../../src/game/sim/types';
import {
  colorOption,
  colorOptionByHex,
  type MemberView,
  type OnlineResultView,
  type ResultRowView,
  type RoomView,
} from '../lobby/model';

const ERROR_TEXT: Record<string, string> = {
  ROOM_NOT_FOUND: '房间不存在或邀请已失效，请确认房间码',
  ROOM_FULL: '房间已满（最多 8 人）',
  ROOM_STARTED: '对局已经开始，只有原玩家可以重连',
  ROOM_CLOSED: '房间已结束',
  ROOM_ENDED: '房间已结束',
  MATCH_NOT_FOUND: '对局已结束',
  NOT_HOST: '只有房主可以操作',
  NOT_READY: '还有玩家未准备',
  NOT_ENOUGH_PLAYERS: '至少 2 名真人才能开局',
  NOT_IN_ROOM: '你已不在房间中',
  INVALID_NAME: '请输入昵称',
  INVALID_CODE: '请输入六位房间码',
  INVALID_MESSAGE: '请求无效',
  BAD_REQUEST: '请求无效',
  RECONNECT_EXPIRED: '重连已超时，席位已交由 AI 接管',
  RECONNECT_TOKEN_INVALID: '重连凭据已失效，请重新加入房间',
  RECONNECT_INVALID: '重连凭据已失效，请重新加入房间',
  RECONNECT_REJECTED: '重连失败，请重新加入房间',
  PROTOCOL_MISMATCH: '客户端版本不一致，请刷新页面',
  PROTOCOL_VERSION_MISMATCH: '客户端版本不一致，请刷新页面',
  RATE_LIMITED: '操作太频繁，请稍后再试',
};

/** Maps server error text; server-provided Chinese messages win when present. */
export function errorTextFromServer(code: string | undefined, message: string | undefined): string {
  const msg = (message ?? '').trim();
  if (msg) return msg;
  if (code && ERROR_TEXT[code]) return ERROR_TEXT[code];
  return code ? `操作失败（${code}）` : '操作失败，请稍后重试';
}

/** Errors that mean the seat/match cannot be recovered by retrying. */
export function isTerminalReconnectError(code: string | undefined): boolean {
  if (!code) return false;
  return [
    'ROOM_NOT_FOUND',
    'ROOM_CLOSED',
    'ROOM_ENDED',
    'MATCH_NOT_FOUND',
    'RECONNECT_EXPIRED',
    'RECONNECT_TOKEN_INVALID',
    'RECONNECT_INVALID',
    'RECONNECT_REJECTED',
    'RECONNECT_TAKEOVER',
    'NOT_RECONNECTABLE',
    'STALE_MATCH',
    'INVALID_TOKEN',
    'ALREADY_IN_ROOM',
    'FORBIDDEN',
  ].includes(code);
}

/** Display rooms use "第 N 局" counted locally per room; not part of the wire protocol. */
export function mapRoomState(
  room: RoomState,
  selfId: string | null,
  wallNowMs: number,
  roundNumber: number,
): RoomView {
  const countdownMs = room.phase === 'countdown' ? room.countdownMs ?? COUNTDOWN_MS : null;
  const members: MemberView[] = room.members.map((m: RoomMember) => {
    const fallback = colorOptionByHex(m.colorA) ?? colorOption(m.color);
    const isHost = m.isHost || (room.hostId !== null && m.playerId === room.hostId);
    return {
      playerId: m.playerId,
      name: m.name,
      colorId: fallback.id,
      colorA: m.colorA || fallback.colorA,
      colorB: m.colorB || fallback.colorB,
      colorC: m.colorC || fallback.colorC,
      isHost,
      isSelf: selfId !== null && m.playerId === selfId,
      ready: m.isAI ? true : m.ready,
      isAi: m.isAI,
      online: m.online !== false,
      aiTakeover: m.aiControlled && !m.isAI,
    };
  });
  return {
    roomId: room.roomId,
    code: room.roomId,
    phase: room.phase,
    hostId: room.hostId,
    aiFill: room.aiFill,
    maxPlayers: MAX_MATCH_SEATS,
    members,
    countdownEndsAt: countdownMs !== null ? wallNowMs + Math.max(0, countdownMs) : null,
    countdownSeconds: countdownMs !== null ? Math.max(0, countdownMs) / 1000 : null,
    roundId: room.matchId,
    roundNumber,
  };
}

export function resultViewFromMatchResult(
  roomCode: string,
  result: MatchResult,
  selfPlayerId: string | null,
  rematchPending: boolean,
): OnlineResultView {
  const ranking = result.ranking;
  const tiedByRank = new Map<number, number>();
  for (const e of ranking) tiedByRank.set(e.rank, (tiedByRank.get(e.rank) ?? 0) + 1);
  const rows: ResultRowView[] = ranking.map((e) => ({
    rank: e.rank,
    holeId: e.playerId,
    name: e.name,
    score: e.score,
    buildingsEaten: e.buildingsEaten,
    holesEaten: e.opponentsEaten,
    colorA: e.colorA || colorOption('pink').colorA,
    colorB: e.colorB || colorOption('pink').colorB,
    colorC: e.colorC || colorOption('pink').colorC,
    isSelf: selfPlayerId !== null && e.playerId === selfPlayerId,
    isAi: e.aiControlled || !e.isHuman,
    isChampion: e.champion || e.rank === 1,
    tiedCount: tiedByRank.get(e.rank) ?? 1,
  }));
  const selfRow = rows.find((r) => r.isSelf) ?? null;
  const championCount = rows.filter((r) => r.isChampion).length;
  return {
    roundId: result.matchId,
    roomCode: roomCode || result.roomId,
    rows,
    selfRow,
    championCount,
    selfChampion: selfRow?.isChampion ?? false,
    rematchPending,
  };
}

/** Converts one authoritative event into single-player-compatible SimEvents. */
export function netEventToSimEvents(ev: NetEvent, selfHoleId: string | null): SimEvent[] {
  switch (ev.type) {
    case 'eat':
      return [
        {
          type: 'eat',
          holeId: ev.holeId,
          entityId: ev.entityId,
          kind: ev.kind,
          variant: ev.variant,
          x: ev.x,
          z: ev.z,
          basePoints: ev.basePoints,
          points: ev.points,
          multiplier: ev.multiplier,
          combo: ev.combo,
          toX: ev.toX,
          toZ: ev.toZ,
          size: ev.size,
          color: ev.color,
          color2: ev.color2,
          label: ev.label,
          landmarkIndex: ev.landmarkIndex,
        },
      ];
    case 'holeEat':
      return [
        {
          type: 'holeEat',
          eaterId: ev.eaterId,
          victimId: ev.victimId,
          toX: ev.toX,
          toZ: ev.toZ,
          x: ev.x,
          z: ev.z,
          points: ev.points,
          multiplier: ev.multiplier,
          combo: ev.combo,
          color: ev.color,
          color2: ev.color2,
          victimWasHuman: ev.victimWasHuman,
        },
      ];
    case 'pickup':
      return [
        {
          type: 'pickup',
          holeId: ev.holeId,
          pickupId: ev.pickupId,
          pickupType: ev.pickupType,
          x: ev.x,
          z: ev.z,
          duration: ev.durationFrames / TICK_RATE,
        },
      ];
    case 'powerupEnd':
      return [{ type: 'powerupEnd', holeId: ev.holeId, pickupType: ev.pickupType }];
    case 'levelUp':
      return [{ type: 'levelUp', holeId: ev.holeId, level: ev.level, levelName: ev.levelName }];
    case 'playerDeath':
      return [
        {
          type: 'playerDeath',
          holeId: ev.holeId,
          killerId: ev.killerId,
          killerName: ev.killerName,
          penalty: ev.penalty,
          respawnAt: ev.respawnAt * (TICK_MS / 1000),
        },
      ];
    case 'holeRespawn': {
      const shieldUntil = ev.shieldUntil * (TICK_MS / 1000);
      if (selfHoleId !== null && ev.holeId === selfHoleId) {
        return [{ type: 'playerRespawn', x: ev.x, z: ev.z, r: ev.r, shieldUntil }];
      }
      return [{ type: 'holeRespawn', holeId: ev.holeId, x: ev.x, z: ev.z, r: ev.r, shieldUntil }];
    }
    case 'goldPreview':
    case 'goldSpawn':
    case 'roundEnd':
      // Not part of the single-player SimEvent union; delivered via raw `netEvents` / frame.result.
      return [];
  }
}

export function mapNetEvents(events: readonly NetEvent[], selfHoleId: string | null): { simEvents: SimEvent[]; rawEvents: NetEvent[] } {
  const simEvents: SimEvent[] = [];
  const rawEvents: NetEvent[] = [];
  for (const ev of events) {
    if (ev.type === 'roundEnd') continue;
    rawEvents.push(ev);
    const mapped = netEventToSimEvents(ev, selfHoleId);
    for (const m of mapped) simEvents.push(m);
  }
  return { simEvents, rawEvents };
}

export interface VisualHolePose {
  x: number;
  z: number;
  vx: number;
  vz: number;
}

/**
 * Pedestrian animation state carried by one authoritative sample, already normalised to
 * SimState units (reactUntil converted from server frames to gameplay seconds).
 * Kept separate from pose so session tracks can align discrete mode changes with the
 * 100 ms interpolated pose and never leak a previous life's state into a respawn.
 */
export interface VisualPedState {
  pedMode: PedMode;
  vx?: number;
  vz?: number;
  alertX?: number;
  alertZ?: number;
  threatHoleId?: string | null;
  /** Gameplay seconds (server frame × 0.05). */
  reactUntil?: number;
  fleeDirX?: number;
  fleeDirZ?: number;
  avoidSide?: 1 | -1;
}

/** Fields accepted when normalising a wire entity (full/delta) or an already-normalised visual state. */
export interface PedStateSource {
  active?: boolean;
  pedMode?: PedMode;
  vx?: number;
  vz?: number;
  alertX?: number;
  alertZ?: number;
  threatHoleId?: string | null;
  reactUntil?: number;
  fleeDirX?: number;
  fleeDirZ?: number;
  avoidSide?: 1 | -1;
}

/**
 * Extracts the pedestrian animation state from an authoritative wire entity/sample.
 * Returns null when the entity is inactive (important: shared applyDelta keeps old ped fields
 * on inactive entities, so dead entities must never expose them) or is not a pedestrian.
 * `reactUntil` arrives as a server frame (may be fractional) and is converted to SimState seconds.
 */
export function pedVisualFromNetEntity(source: PedStateSource | null | undefined): VisualPedState | null {
  if (!source || source.active === false || source.pedMode === undefined) return null;
  const out: VisualPedState = { pedMode: source.pedMode };
  if (typeof source.vx === 'number' && Number.isFinite(source.vx)) out.vx = source.vx;
  if (typeof source.vz === 'number' && Number.isFinite(source.vz)) out.vz = source.vz;
  if (typeof source.alertX === 'number' && Number.isFinite(source.alertX)) out.alertX = source.alertX;
  if (typeof source.alertZ === 'number' && Number.isFinite(source.alertZ)) out.alertZ = source.alertZ;
  if (source.threatHoleId !== undefined) out.threatHoleId = source.threatHoleId;
  if (typeof source.reactUntil === 'number' && Number.isFinite(source.reactUntil)) out.reactUntil = frameSec(source.reactUntil);
  if (typeof source.fleeDirX === 'number' && Number.isFinite(source.fleeDirX)) out.fleeDirX = source.fleeDirX;
  if (typeof source.fleeDirZ === 'number' && Number.isFinite(source.fleeDirZ)) out.fleeDirZ = source.fleeDirZ;
  if (source.avoidSide === 1 || source.avoidSide === -1) out.avoidSide = source.avoidSide;
  return out;
}

export interface VisualEntityPose {
  x: number;
  z: number;
  rotY: number;
  dist?: number;
  active: boolean;
  /**
   * Pedestrian state aligned with this pose sample.
   *  - undefined: no state track (fall back to the authoritative entity's ped fields),
   *  - null: tracked non-ped or inactive/respawning entity (never fall back to stale merged fields),
   *  - object: ped animation fields for this sample/life.
   */
  ped?: VisualPedState | null;
}

export interface VisualOverrides {
  /** Render-only position per hole id (local prediction for self, interpolated pose for remotes). */
  holes?: ReadonlyMap<string, VisualHolePose>;
  /** Render-only pose for dynamic entities driven by interpolation tracks. */
  entities?: ReadonlyMap<string, VisualEntityPose>;
  /** Interpolated pose per remote hole (falls back to authoritative state). */
  fallbackHolePose?: (hole: NetHoleState, seat: MatchSeatInfo) => VisualHolePose;
}

function frameSec(frame: number): number {
  return frame * (TICK_MS / 1000);
}

/** Freezes derived read-only values that may be shared by multiple display frames. */
function frozen<T>(value: T): T {
  Object.freeze(value);
  return value;
}

// Derived read-only metadata caches. Keys are authoritative object references that are replaced
// (never mutated in place) by createViewFromFull / applyDelta, so invalidation is automatic on a
// new round, reconnect/recovery full snapshot, pickup/entity change, etc.
const layoutIdentityCache = new WeakMap<RoundLayout, OnlineMapIdentity>();
const mapInfoCache = new WeakMap<RoundLayout, OnlineMapInfo>();
const seatInfosCache = new WeakMap<readonly MatchSeatInfo[], { selfId: string; seats: OnlineSeatInfo[] }>();
const orderedSeatsCache = new WeakMap<readonly MatchSeatInfo[], { selfId: string; seats: readonly MatchSeatInfo[] }>();
const entityStateCache = new WeakMap<NetEntityState, EntityState>();
const pickupStateCache = new WeakMap<NetPickupState, PickupState>();
const entityKeysCache = new WeakMap<Record<string, NetEntityState>, string[]>();
const pickupKeysCache = new WeakMap<Record<string, NetPickupState>, string[]>();

function exclusiveUntilSec(until: number): number {
  return until * (TICK_MS / 1000);
}

/** comboUntil is inclusive in the protocol; SimState expects an exclusive deadline in seconds. */
function comboUntilSec(until: number): number {
  return (until + 1) * (TICK_MS / 1000);
}

/**
 * Online gold-crate timings expressed in SimState time (`now = (tick + 1) * TICK_MS / 1000`).
 * The server telegraphs the 3 gold crates while processing frame GOLD_PREVIEW_FRAME (1700) and
 * spawns them while processing GOLD_SPAWN_FRAME (1800), so the corresponding SimState `now`
 * values are (frame + 1) * 0.05 s: 85.05 s (warn) and 90.05 s (spawn). The UI's countdown
 * `ceil(lateSpawnAt - now)` therefore shows 5 s on the preview frame and 1 s on frame 1799.
 */
export const ONLINE_GOLD_WARN_AT = (GOLD_PREVIEW_FRAME + 1) * (TICK_MS / 1000);
export const ONLINE_GOLD_SPAWN_AT = (GOLD_SPAWN_FRAME + 1) * (TICK_MS / 1000);

export function toHoleState(
  h: NetHoleState,
  seat: MatchSeatInfo | undefined,
  isLocal: boolean,
  pose: VisualHolePose,
): HoleState {
  return {
    id: h.id,
    name: seat?.name ?? h.name,
    // SimState.isHuman marks the LOCAL hole only (current renderer treats it as the camera/HUD player).
    isHuman: isLocal,
    colorA: h.colorA,
    colorB: h.colorB,
    colorC: h.colorC,
    x: pose.x,
    z: pose.z,
    vx: pose.vx,
    vz: pose.vz,
    r: h.r,
    score: h.score,
    alive: h.alive,
    respawnAt: frameSec(h.respawnAt),
    shieldUntil: exclusiveUntilSec(h.shieldUntil),
    combo: h.combo,
    comboUntil: comboUntilSec(h.comboUntil),
    magnetUntil: exclusiveUntilSec(h.magnetUntil),
    boostUntil: exclusiveUntilSec(h.boostUntil),
    doubleUntil: exclusiveUntilSec(h.doubleUntil),
    level: h.level,
    eaten: h.eaten,
  };
}

const compatibleResultCache = new WeakMap<MatchResult, { selfId: string; tick: number; value: RoundResult }>();

function compatibleResult(view: MatchView): RoundResult | null {
  const r = view.result;
  if (!r) return null;
  const selfId = view.you.playerId;
  const cached = compatibleResultCache.get(r);
  if (cached && cached.selfId === selfId && cached.tick === view.tick) return cached.value;
  const self = r.ranking.find((e) => e.playerId === selfId) ?? null;
  const ranking: RankingEntry[] = r.ranking.map((e) =>
    frozen({
      holeId: e.playerId,
      name: e.name,
      score: e.score,
      r: e.r,
      isHuman: e.playerId === selfId,
      colorA: e.colorA,
      colorB: e.colorB,
    }),
  );
  const value = frozen<RoundResult>({
    mode: 'race',
    outcome: (self?.rank ?? 2) === 1 ? 'win' : 'lose',
    reason: 'timeout',
    playerRank: self?.rank ?? r.ranking.length,
    ranking: frozen(ranking),
    playerScore: self?.score ?? 0,
    landmarksEaten: 0,
    elapsed: (view.tick + 1) * (TICK_MS / 1000),
    duration: FRAME_COUNT / TICK_RATE,
  });
  compatibleResultCache.set(r, { selfId, tick: view.tick, value });
  return value;
}

function orderedSeats(view: MatchView): readonly MatchSeatInfo[] {
  const selfId = view.you.playerId;
  const cached = orderedSeatsCache.get(view.seats);
  if (cached && cached.selfId === selfId) return cached.seats;
  const seats = [...view.seats].sort((a, b) => a.seat - b.seat);
  const ordered = frozen(seats.filter((s) => s.playerId === selfId).concat(seats.filter((s) => s.playerId !== selfId)));
  orderedSeatsCache.set(view.seats, { selfId, seats: ordered });
  return ordered;
}

function entityStateFor(id: string, e: NetEntityState, pose: VisualEntityPose | undefined): EntityState {
  if (!pose) {
    const cached = entityStateCache.get(e);
    if (cached && cached.id === id) return cached;
  }
  const active = pose ? pose.active : e.active;
  const state: EntityState = {
    id,
    active,
    x: pose ? pose.x : e.x,
    z: pose ? pose.z : e.z,
    rotY: pose ? pose.rotY : e.rotY,
    respawnAt: frameSec(e.respawnAt),
    grabbed: false,
    bumpAt: 0,
    dist: pose && pose.dist !== undefined ? pose.dist : e.dist,
  };
  // Pedestrian animation data (mode, velocity, alert target, flee steering, …) drives props.ts.
  // Only active entities expose it: inactive/respawning entities never inherit a previous life's
  // merged fields. Tracked entities use the state sample aligned with the interpolated pose;
  // untracked entities (e.g. straight from a full snapshot) use their authoritative fields.
  const pedSource = pose && pose.ped !== undefined ? pose.ped : pedVisualFromNetEntity(e);
  if (active && pedSource) {
    state.pedMode = pedSource.pedMode;
    if (pedSource.vx !== undefined) state.vx = pedSource.vx;
    if (pedSource.vz !== undefined) state.vz = pedSource.vz;
    if (pedSource.alertX !== undefined) state.alertX = pedSource.alertX;
    if (pedSource.alertZ !== undefined) state.alertZ = pedSource.alertZ;
    if (pedSource.threatHoleId !== undefined) state.threatHoleId = pedSource.threatHoleId;
    if (pedSource.reactUntil !== undefined) state.reactUntil = pedSource.reactUntil;
    if (pedSource.fleeDirX !== undefined) state.fleeDirX = pedSource.fleeDirX;
    if (pedSource.fleeDirZ !== undefined) state.fleeDirZ = pedSource.fleeDirZ;
    if (pedSource.avoidSide !== undefined) state.avoidSide = pedSource.avoidSide;
  }
  if (!pose) {
    frozen(state);
    entityStateCache.set(e, state);
  }
  return state;
}

function pickupStateFor(id: string, p: NetPickupState): PickupState {
  const cached = pickupStateCache.get(p);
  if (cached && cached.id === id) return cached;
  const state = frozen<PickupState>({ id, active: p.active, respawnAt: frameSec(p.respawnAt) });
  pickupStateCache.set(p, state);
  return state;
}

function recordKeys<T>(cache: WeakMap<Record<string, T>, string[]>, record: Record<string, T>): string[] {
  let keys = cache.get(record);
  if (!keys) {
    keys = Object.keys(record);
    cache.set(record, keys);
  }
  return keys;
}

/**
 * Builds the render-ready SimState from authoritative MatchView plus render-only
 * pose overrides. The authoritative view itself is never mutated.
 *
 * Hole order: local hole first, then remaining seats in seat order. `isHuman`
 * is true only for the local hole so the existing single-player camera/HUD
 * focus logic keeps working; use frame.seats for true human/AI metadata.
 */
export function buildSimState(view: MatchView, overrides: VisualOverrides = {}): SimState {
  const localId = view.you.playerId;
  const holes: HoleState[] = [];
  for (const seat of orderedSeats(view)) {
    const h = view.holes[seat.playerId];
    if (!h) continue;
    const isLocal = seat.playerId === localId;
    const override = overrides.holes?.get(seat.playerId);
    const pose: VisualHolePose = override ?? {
      x: h.x,
      z: h.z,
      vx: h.vx,
      vz: h.vz,
    };
    holes.push(toHoleState(h, seat, isLocal, pose));
  }

  const entities: Record<string, EntityState> = {};
  const entityOverrides = overrides.entities;
  for (const id of recordKeys(entityKeysCache, view.entities)) {
    const e: NetEntityState = view.entities[id];
    entities[id] = entityStateFor(id, e, entityOverrides?.get(id));
  }

  const pickups: Record<string, PickupState> = {};
  for (const id of recordKeys(pickupKeysCache, view.pickups)) {
    pickups[id] = pickupStateFor(id, view.pickups[id]);
  }

  const now = (view.tick + 1) * (TICK_MS / 1000);
  const duration = FRAME_COUNT / TICK_RATE;
  const result = compatibleResult(view);
  const identity = layoutIdentity(view.layout);
  const late = lateObjectiveFlags(view);
  return {
    roundId: view.matchId,
    mode: 'race',
    phase: view.phase === 'ended' ? 'ended' : 'playing',
    now,
    timeLeft: Math.max(0, duration - now),
    duration,
    // Online gold crates are not a 2x score rush; keep the single-player multiplier flag off.
    goldRushStart: GOLD_PREVIEW_FRAME / TICK_RATE,
    goldRushDuration: (FRAME_COUNT - GOLD_PREVIEW_FRAME) / TICK_RATE,
    goldRushActive: false,
    goldRushEndsAt: 0,
    goldRushTriggered: view.goldActive || view.goldPreview !== null,
    holes,
    entities,
    pickups,
    landmarksEaten: 0,
    result,
    rngState: identity.mapSeed,
    lastTickSecond: 99,
    // Map identity always comes from the server's RoundLayout for this match (never single-player layout globals).
    mapSeed: identity.mapSeed,
    mapVersion: identity.mapVersion,
    // Online late objective = the server layout's three gold crates: telegraphed at frame 1700 and
    // spawned at frame 1800 (shared GOLD_PREVIEW_FRAME / GOLD_SPAWN_FRAME). Only authoritative state
    // (goldPreview / goldActive applied from full & delta) decides these flags; never the local clock.
    lateWarned: late.lateWarned,
    lateSpawned: late.lateSpawned,
    // Telegraph / spawn timestamps in SimState seconds, derived from the shared online gold frames.
    lateWarnAt: ONLINE_GOLD_WARN_AT,
    lateSpawnAt: ONLINE_GOLD_SPAWN_AT,
  };
}

interface LayoutIdentitySource {
  version?: unknown;
  mapVersion?: unknown;
  layoutVersion?: unknown;
  seed?: unknown;
  mapSeed?: unknown;
}

export interface OnlineMapIdentity {
  /** Seed of the server-provided round layout (SimState.mapSeed / rngState). */
  mapSeed: number;
  /** Numeric generator/layout version (SimState.mapVersion). */
  mapVersion: number;
  /** Human-readable layout label for UI / diagnostics. */
  versionLabel: string;
}

/**
 * Normalises the server layout identity into the numeric fields SimState expects.
 * Accepts both the current shared protocol shape (`version: 'bh-city-1'`, `seed`) and the
 * upcoming MapLayout-style shape (`version: number`, `mapSeed`), so the client keeps
 * compiling while the server switches generators.
 */
export function layoutIdentity(layout: RoundLayout): OnlineMapIdentity {
  const cached = layoutIdentityCache.get(layout);
  if (cached) return cached;
  const raw = layout as unknown as LayoutIdentitySource;
  const seedCandidate = typeof raw.mapSeed === 'number' && Number.isFinite(raw.mapSeed) ? raw.mapSeed : raw.seed;
  const mapSeed = typeof seedCandidate === 'number' && Number.isFinite(seedCandidate) ? seedCandidate >>> 0 : 0;
  const numericVersion =
    typeof raw.mapVersion === 'number' && Number.isFinite(raw.mapVersion)
      ? raw.mapVersion
      : typeof raw.version === 'number' && Number.isFinite(raw.version)
        ? raw.version
        : null;
  const labelCandidate = typeof raw.version === 'string' ? raw.version : typeof raw.layoutVersion === 'string' ? raw.layoutVersion : null;
  let mapVersion: number;
  if (numericVersion !== null) {
    mapVersion = Math.trunc(numericVersion) >>> 0;
  } else {
    // Legacy labels such as 'bh-city-1' carry the generator version as their trailing number.
    const match = /(\d+)\s*$/.exec(labelCandidate ?? '');
    mapVersion = match ? Number(match[1]) >>> 0 : 0;
  }
  const versionLabel = labelCandidate ?? String(numericVersion ?? mapVersion);
  const identity = frozen<OnlineMapIdentity>({ mapSeed, mapVersion, versionLabel });
  layoutIdentityCache.set(layout, identity);
  return identity;
}

/**
 * Late public objective flags for the online round.
 * Ground truth is the authoritative MatchView only: `goldPreview` is non-null from the
 * telegraph frame (1700) and `goldActive` turns true at the spawn frame (1800). When the
 * server layout explicitly declares no late crates (empty goldSpawns/goldIds), neither flag
 * is raised. Layouts using a newer field naming (neither list present) still follow the
 * authoritative view stages, so a future server layout never hides the late objective.
 */
export function lateObjectiveFlags(view: Pick<MatchView, 'layout' | 'goldPreview' | 'goldActive'>): { lateWarned: boolean; lateSpawned: boolean } {
  const layout = view.layout as unknown as { goldSpawns?: unknown; goldIds?: unknown };
  const declaredSpawns = Array.isArray(layout.goldSpawns) ? layout.goldSpawns.length : null;
  const declaredIds = Array.isArray(layout.goldIds) ? layout.goldIds.length : null;
  if ((declaredSpawns !== null && declaredSpawns === 0) || (declaredIds !== null && declaredIds === 0)) {
    return { lateWarned: false, lateSpawned: false };
  }
  return {
    lateWarned: view.goldPreview !== null || view.goldActive === true,
    lateSpawned: view.goldActive === true,
  };
}

export interface OnlineSeatInfo {
  playerId: string;
  seat: number;
  name: string;
  isHuman: boolean;
  isAiFill: boolean;
  aiControlled: boolean;
  isSelf: boolean;
  color: string;
  colorA: string;
  colorB: string;
  colorC: string;
}

export function seatInfos(view: MatchView): OnlineSeatInfo[] {
  const selfId = view.you.playerId;
  const cached = seatInfosCache.get(view.seats);
  if (cached && cached.selfId === selfId) return cached.seats;
  const seats = frozen(
    [...view.seats]
      .sort((a, b) => a.seat - b.seat)
      .map((s) =>
        frozen<OnlineSeatInfo>({
          playerId: s.playerId,
          seat: s.seat,
          name: s.name,
          isHuman: s.isHuman,
          isAiFill: s.isAI,
          aiControlled: s.aiControlled,
          isSelf: s.playerId === selfId,
          color: s.color,
          colorA: s.colorA,
          colorB: s.colorB,
          colorC: s.colorC,
        }),
      ),
  );
  seatInfosCache.set(view.seats, { selfId, seats });
  return seats;
}

/** Server-provided map initialisation data for the current match. */
export interface OnlineMapInfo {
  /** Human-readable layout version label (legacy string or String(numeric version)). */
  version: string;
  /** Alias of mapSeed kept for existing callers. */
  seed: number;
  /** Server layout seed → SimState.mapSeed / rngState. */
  mapSeed: number;
  /** Server layout version (numeric) → SimState.mapVersion. */
  mapVersion: number;
  bounds: RoundLayout['bounds'];
  initialSpawns: RoundLayout['initialSpawns'];
  respawnPoints: RoundLayout['respawnPoints'];
  goldSpawns: RoundLayout['goldSpawns'];
  /** Server-chosen block themes (A1…D4 → grass/park/plaza/sweet/stone) for the formal renderer. */
  blockThemes: Record<string, string>;
  /** Shared-protocol frames for the online late objective (telegraph / spawn of the 3 gold crates). */
  goldPreviewFrame: number;
  goldSpawnFrame: number;
  /** Same two moments in SimState seconds: (frame + 1) * 0.05 s → 85.05 s / 90.05 s. */
  lateWarnAt: number;
  lateSpawnAt: number;
  entityDefs: number;
  pickupCount: number;
  routeCount: number;
}

export function mapInfoFromLayout(layout: RoundLayout): OnlineMapInfo {
  const cached = mapInfoCache.get(layout);
  if (cached) return cached;
  const identity = layoutIdentity(layout);
  const rawThemes = (layout as unknown as { blockThemes?: unknown }).blockThemes;
  const blockThemes: Record<string, string> = {};
  if (rawThemes && typeof rawThemes === 'object') {
    for (const [blockId, theme] of Object.entries(rawThemes as Record<string, unknown>)) {
      if (typeof theme === 'string') blockThemes[blockId] = theme;
    }
  }
  const info = frozen<OnlineMapInfo>({
    version: identity.versionLabel,
    seed: identity.mapSeed,
    mapSeed: identity.mapSeed,
    mapVersion: identity.mapVersion,
    bounds: frozen({ ...layout.bounds }),
    initialSpawns: frozen(layout.initialSpawns.map((p) => frozen({ ...p }))),
    respawnPoints: frozen(layout.respawnPoints.map((p) => frozen({ ...p }))),
    goldSpawns: frozen((Array.isArray(layout.goldSpawns) ? layout.goldSpawns : []).map((g) => frozen({ ...g }))),
    blockThemes: frozen(blockThemes),
    goldPreviewFrame: GOLD_PREVIEW_FRAME,
    goldSpawnFrame: GOLD_SPAWN_FRAME,
    lateWarnAt: ONLINE_GOLD_WARN_AT,
    lateSpawnAt: ONLINE_GOLD_SPAWN_AT,
    entityDefs: layout.entities.length,
    pickupCount: layout.pickups.length,
    routeCount: layout.routes.length,
  });
  mapInfoCache.set(layout, info);
  return info;
}

export function snapshotYou(full: FullSnapshot): { selfId: string; reconnectToken: string; hostId: string | null; spectator: boolean } {
  return {
    selfId: full.you.playerId,
    reconnectToken: full.you.reconnectToken,
    hostId: full.you.hostId,
    spectator: full.you.spectator,
  };
}
