// OnlineSession: the single integration point for friend-room multiplayer.
//
//  - Implements LobbyController so LobbyUI can drive entry / room / countdown / result.
//  - Connects to the same-origin /ws endpoint only after the player enters online mode
//    (create, join, or restore of a tab-local reconnect credential).
//  - Keeps the authoritative MatchView (shared/protocol.ts) strictly separate from the
//    render-only prediction/interpolation layers.
//  - Exposes the main-flow hook API: setMoveInput / setInputEnabled / sampleDisplay /
//    leaveRoom / restore / destroy.
import {
  FRAME_COUNT,
  LOBBY_RECONNECT_CAPABILITY,
  LOBBY_RECONNECT_HOST_MS,
  LOBBY_RECONNECT_MEMBER_MS,
  MAX_MATCH_SEATS,
  PROTOCOL_VERSION,
  RECONNECT_GRACE_FRAMES,
  TICK_MS,
  applyDelta,
  createViewFromFull,
  type ClientMessage,
  type DeltaMessage,
  type ErrorMessage,
  type FullSnapshot,
  type GoldCratePosition,
  type InputMessage,
  type LeaveMessage,
  type LeftMessage,
  type MatchResult,
  type MatchView,
  type NetEvent,
  type PartyMessage,
  type ReconnectMessage,
  type ResultMessage,
  type RoomMember,
  type RoomState,
  type ServerMessage,
  type TransferHostMessage,
  type WelcomeMessage,
} from '../../shared/protocol';
import type { PartyAction, PartyGame, PartyState } from '../../shared/party';
import type { SimEvent, SimState } from '../../src/game/sim/types';
import type { LobbyController } from '../lobby/controller';
import {
  buildResultView,
  colorOption,
  createInitialLobbyState,
  sanitizeRoomCode,
  saveProfile,
  truncateNickname,
  type ConnectionState,
  type LobbyViewState,
  type OnlinePhase,
  type OnlineResultView,
  type PlayerProfile,
  type RoomView,
} from '../lobby/model';
import { InputScheduler } from './input';
import {
  LocalPredictor,
  P04_SPEED_FACTOR,
  normalizeMove,
  type AuthoritativeMotion,
  type MotionModifiers,
  type MoveInput,
  type PhysicsConfig,
  type PredictorDiagnostics,
  type PredictorOptions,
} from '../sync/predict';
import { PoseTrack } from '../sync/interpolate';
import {
  WsTransport,
  resolveWsUrl,
  type TransportCallbacks,
  type TransportCloseInfo,
  type WsTransportOptions,
} from './transport';
import {
  buildSimState,
  errorTextFromServer,
  isTerminalReconnectError,
  mapInfoFromLayout,
  mapNetEvents,
  mapRoomState,
  pedVisualFromNetEntity,
  resultViewFromMatchResult,
  seatInfos,
  type OnlineMapInfo,
  type OnlineSeatInfo,
  type VisualEntityPose,
  type VisualHolePose,
  type VisualOverrides,
  type VisualPedState,
} from './worldView';
import type { RttSample } from '../sync/clock';

export const RECONNECT_GRACE_MS = RECONNECT_GRACE_FRAMES * TICK_MS; // 15 s
const ENTRY_TIMEOUT_MS = 10000;
const HOST_TRANSFER_TIMEOUT_MS = 5000;
const PED_TRACK_MAX_SAMPLES = 24;

interface PedTrackSample {
  at: number;
  tick: number;
  ped: VisualPedState | null;
}

/**
 * Picks the pedestrian state belonging to the interpolated render time using the same rule as
 * PoseTrack: the newest sample with at <= renderTime (the "from" sample of the active bracket),
 * or the first sample when renderTime precedes the buffer, or the latest sample while holding.
 * Discrete mode switches therefore happen exactly when the interpolated pose reaches that sample.
 */
function samplePedAt(samples: readonly PedTrackSample[], renderTimeMs: number): VisualPedState | null {
  let pick = samples[0];
  for (let i = samples.length - 1; i >= 0; i--) {
    if (samples[i].at <= renderTimeMs) {
      pick = samples[i];
      break;
    }
  }
  return pick.ped;
}
const RECONNECT_RESPONSE_TIMEOUT_MS = 5000;
const FULL_REQUEST_THROTTLE_MS = 250;

// The authoritative view replaces its goldPreview array on each preview delta/full, so deriving
// one frozen copy per source array keeps old display frames stable without re-copying every frame.
const goldPreviewCopyCache = new WeakMap<readonly GoldCratePosition[], GoldCratePosition[]>();

function copyGoldPreview(preview: readonly GoldCratePosition[]): GoldCratePosition[] {
  const cached = goldPreviewCopyCache.get(preview);
  if (cached) return cached;
  const copies = preview.map((c) => Object.freeze({ ...c }) as GoldCratePosition);
  Object.freeze(copies);
  goldPreviewCopyCache.set(preview, copies);
  return copies;
}

export interface ReconnectCredential {
  v: 1;
  roomId: string;
  /** 对局/结算凭据的 matchId；开局前大厅/倒计时席位凭据为空字符串。 */
  matchId: string;
  playerId: string;
  reconnectToken: string;
  roundNumber: number;
  /** 开局前（大厅/倒计时）席位恢复凭据。 */
  lobby?: boolean;
  /** 服务端 welcome 曾确认支持大厅席位恢复（跨刷新/再来一局保留能力判断）。 */
  lobbyReconnect?: boolean;
  /** 本席位开局前掉线的客户端重连窗口（房主 3 分钟，普通成员短时）。 */
  lobbyGraceMs?: number;
}

export interface CredentialStore {
  load(): ReconnectCredential | null;
  save(credential: ReconnectCredential): void;
  clear(): void;
}

export const RECONNECT_STORAGE_KEY = 'bh.online.reconnect.v1';

function isValidCredential(v: unknown): v is ReconnectCredential {
  if (!v || typeof v !== 'object') return false;
  const c = v as Partial<ReconnectCredential>;
  if (
    c.v !== 1 ||
    typeof c.roomId !== 'string' ||
    c.roomId.length === 0 ||
    typeof c.matchId !== 'string' ||
    typeof c.playerId !== 'string' ||
    c.playerId.length === 0 ||
    typeof c.reconnectToken !== 'string' ||
    c.reconnectToken.length === 0
  ) {
    return false;
  }
  if (c.lobby === true) {
    if (c.matchId !== '') return false;
  } else if (c.lobby === undefined && c.matchId.length > 0) {
    // Legacy v1 round credential.
  } else if (c.lobby === false && c.matchId.length > 0) {
    // Explicit non-lobby credential.
  } else {
    return false;
  }
  if (c.lobbyReconnect !== undefined && typeof c.lobbyReconnect !== 'boolean') return false;
  if (c.lobbyGraceMs !== undefined && (!Number.isFinite(c.lobbyGraceMs) || c.lobbyGraceMs <= 0)) return false;
  return true;
}

/** Per-tab (sessionStorage) credential store; falls back to memory when storage is unavailable. */
export class SessionCredentialStore implements CredentialStore {
  private memory: ReconnectCredential | null = null;
  private readonly key: string;

  constructor(key = RECONNECT_STORAGE_KEY) {
    this.key = key;
  }

  load(): ReconnectCredential | null {
    try {
      const raw = sessionStorage.getItem(this.key);
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        if (isValidCredential(parsed)) return { ...parsed, roundNumber: Number.isFinite(parsed.roundNumber) ? parsed.roundNumber : 1 };
      }
      return this.memory;
    } catch {
      return this.memory;
    }
  }

  save(credential: ReconnectCredential): void {
    this.memory = { ...credential };
    try {
      sessionStorage.setItem(this.key, JSON.stringify(credential));
    } catch {
      // storage blocked: memory copy still covers reload-free reconnects
    }
  }

  clear(): void {
    this.memory = null;
    try {
      sessionStorage.removeItem(this.key);
    } catch {
      // ignore
    }
  }
}

export class MemoryCredentialStore implements CredentialStore {
  private value: ReconnectCredential | null = null;
  load(): ReconnectCredential | null {
    return this.value ? { ...this.value } : null;
  }
  save(credential: ReconnectCredential): void {
    this.value = { ...credential };
  }
  clear(): void {
    this.value = null;
  }
}

export interface OnlineDisplayFrame {
  roundId: string;
  tick: number;
  phase: 'playing' | 'ended';
  /** Render-ready state. Local hole uses predicted display position; scores/radius/entities are authoritative. */
  sim: SimState;
  /** Local hole ID for this client (never assume 'player' or seat 0). */
  selfHoleId: string;
  selfSeat: number | null;
  seats: OnlineSeatInfo[];
  /** Server map initialisation data for this match. */
  map: OnlineMapInfo;
  /** One-shot mapped events since the previous sampleDisplay call. */
  events: SimEvent[];
  /** Raw authoritative events (incl. goldPreview / goldSpawn) since the previous call. */
  netEvents: NetEvent[];
  result: OnlineResultView | null;
  spectator: boolean;
  goldActive: boolean;
  goldPreview: GoldCratePosition[] | null;
  rttMs: number | null;
  prediction: PredictorDiagnostics;
  remoteHoldingMs: number;
  interpDelayMs: number;
  /** Authoritative party (friend-room minigame + penalty) state; omitted until first party message. */
  party?: PartyState;
  /** Estimated current server time (ms) for party timers/animations. */
  partyNowMs?: number;
}

export interface OnlineRoundInfo {
  roomId: string;
  matchId: string;
  roundNumber: number;
  selfId: string;
  selfSeat: number | null;
  map: OnlineMapInfo;
  seats: OnlineSeatInfo[];
}

export interface OnlineClientOptions {
  /** Optional transport overrides (tests inject a fake socket factory / url / timeouts). */
  transport?: Partial<WsTransportOptions>;
  /** Monotonic clock in ms (defaults to performance.now). */
  now?: () => number;
  /** Wall clock in ms for UI countdown deadlines (defaults to Date.now). */
  wallNow?: () => number;
  interpDelayMs?: number;
  physics?: Partial<PhysicsConfig>;
  predictor?: Partial<PredictorOptions>;
  /** Run the internal 25 ms timer for heartbeat / input pacing / reconnect backoff (default true). */
  autoTick?: boolean;
  tickIntervalMs?: number;
  credentialStore?: CredentialStore;
  onPhaseChange?: (phase: OnlinePhase, result: OnlineResultView | null) => void;
  onRoundStart?: (info: OnlineRoundInfo) => void;
  onRoundEnd?: (result: OnlineResultView) => void;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isValidPartyAction(action: unknown): action is PartyAction {
  if (!action || typeof action !== 'object') return false;
  const a = action as { type?: unknown; id?: unknown; choice?: unknown; target?: unknown };
  if (typeof a.id !== 'string' || a.id.length === 0) return false;
  if (a.type === 'poll') return a.choice === null || a.choice === 0 || a.choice === 1;
  if (a.type === 'answer') return typeof a.choice === 'string';
  if (a.type === 'target') return a.target === null || typeof a.target === 'string';
  return false;
}

function isValidPartyState(v: unknown): v is PartyState {
  if (!v || typeof v !== 'object') return false;
  const s = v as Partial<PartyState>;
  if (!Array.isArray(s.markers) || !Array.isArray(s.candies)) return false;
  const q = s.funPrompt;
  const news = s.funAnswer;
  if (q && news) return false;
  if (q && (typeof q.id !== 'string' || typeof q.prompt !== 'string' || !isFiniteNumber(q.untilTick) ||
      !Array.isArray(q.choices) || q.choices.length !== 2 || !q.choices.every(v => typeof v === 'string'))) return false;
  if (news && (typeof news.id !== 'string' || typeof news.name !== 'string' || typeof news.line !== 'string' || !isFiniteNumber(news.untilTick))) return false;
  if (s.game !== undefined && s.game !== null) {
    const g = s.game as Partial<PartyGame>;
    if (!g || typeof g !== 'object') return false;
    if (typeof g.id !== 'string' || typeof g.game !== 'string') return false;
    if (!Array.isArray(g.players)) return false;
    if (!g.question || typeof g.question !== 'object' || !Array.isArray(g.question.choices)) return false;
    if (!isFiniteNumber(g.startMs) || !isFiniteNumber(g.openMs) || !isFiniteNumber(g.deadlineMs) || !isFiniteNumber(g.closeMs)) {
      return false;
    }
  }
  if (s.offer !== undefined && s.offer !== null) {
    const o = s.offer;
    if (!o || typeof o !== 'object' || typeof o.id !== 'string' || !Array.isArray(o.targets) || !isFiniteNumber(o.untilTick)) {
      return false;
    }
  }
  if (s.effect !== undefined && s.effect !== null) {
    const e = s.effect;
    if (
      !e ||
      typeof e !== 'object' ||
      typeof e.id !== 'string' ||
      typeof e.target !== 'string' ||
      typeof e.kind !== 'string' ||
      !isFiniteNumber(e.untilTick)
    ) {
      return false;
    }
  }
  return true;
}

function clonePartyState(state: PartyState): PartyState {
  const out: PartyState = {
    markers: state.markers.map((m) => ({ ...m })),
    candies: state.candies.map((c) => ({ ...c })),
  };
  if (state.game) {
    const g = state.game;
    const q = g.question;
    out.game = {
      ...g,
      players: g.players.map((p) => ({ ...p })),
      question: {
        ...q,
        choices: q.choices.map((c) => ({ ...c })),
        ...(Array.isArray(q.items) ? { items: [...q.items] } : {}),
        ...(Array.isArray(q.swaps) ? { swaps: q.swaps.map((sw) => [sw[0], sw[1]] as [number, number]) } : {}),
        ...(Array.isArray(q.roads) ? { roads: q.roads.map((r) => ({ ...r })) } : {}),
      },
      ...(Array.isArray(g.results)
        ? {
            results: g.results.map((r) => ({
              ...r,
              ...(Array.isArray(r.dice) ? { dice: [...r.dice] } : {}),
            })),
          }
        : {}),
    };
  }
  if (state.funPrompt) out.funPrompt = { ...state.funPrompt, choices: [...state.funPrompt.choices] };
  if (state.funAnswer) out.funAnswer = { ...state.funAnswer };
  if (state.offer) out.offer = { ...state.offer, targets: [...state.offer.targets] };
  if (state.effect) out.effect = { ...state.effect };
  return out;
}

function defaultMonotonicNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

function defaultWallNow(): number {
  return Date.now();
}

export class OnlineSession implements LobbyController {
  private readonly options: OnlineClientOptions;
  private readonly now: () => number;
  private readonly wallNow: () => number;
  private readonly store: CredentialStore;
  private readonly transport: WsTransport;
  private readonly wsUrl: string;
  private readonly releaseTransports = new Set<WsTransport>();
  private readonly predictor: LocalPredictor;
  private readonly scheduler: InputScheduler;
  private readonly interpDelayMs: number;

  private state: LobbyViewState;
  private readonly listeners = new Set<(state: LobbyViewState) => void>();

  // Identity / room
  private selfId: string | null = null;
  private credential: ReconnectCredential | null = null;
  /** Server advertised lobby/countdown seat resume in welcome (capability negotiation). */
  private lobbyReconnectSupported = false;
  private room: RoomState | null = null;
  private lastRoomId: string | null = null;
  private roomRoundNumber = 0;
  private lastFullMatchId: string | null = null;
  private resultView: OnlineResultView | null = null;
  private rematchPending = false;
  private lastNotifiedPhase: OnlinePhase | null = null;
  /**
   * Sticky lobby error for a failed start (server: error START_FAILED, immediately followed by
   * roomState(lobby, nobody ready)). Kept across those lobby snapshots so the reason stays visible
   * and players can ready up again; cleared on the next local lobby interaction, a successful
   * countdown/start, leaving the room, or switching rooms/rounds.
   */
  private lobbyFailure: string | null = null;

  // Authoritative world (never mutated by prediction/interpolation)
  private view: MatchView | null = null;
  private lastWorldAt = 0;
  private spectator = false;
  private pendingEnded = false;
  private pendingSimEvents: SimEvent[] = [];
  private pendingRawEvents: NetEvent[] = [];
  private readonly holeTracks = new Map<string, PoseTrack>();
  private readonly entityTracks = new Map<string, PoseTrack>();
  /** IDs of layout entities that have a routeId (periodic server pose updates: pedestrians / moving cars). */
  private readonly routeEntityIds = new Set<string>();
  /** Pedestrian animation-state samples kept in lockstep with each entity pose sample (same `at` clock). */
  private readonly pedTracks = new Map<string, PedTrackSample[]>();
  private fullRequestAt = -Infinity;

  // Local input / prediction
  private inputRaw = { x: 0, z: 0 };
  private inputEnabled = true;
  private pageActive = true;
  private lastTickAt = 0;
  private lastRttUiAt = -Infinity;

  // Party state (friend-room minigames + penalties)
  private party: PartyState | null = null;
  /** Estimated server time (ms) at partyRecvAt, derived from serverMs + RTT/2. */
  private partyAnchorServerMs = 0;
  /** Local monotonic receive time of the latest accepted party message. */
  private partyRecvAt = 0;
  private partyLastTick = -Infinity;
  private partyLastServerMs = -Infinity;
  /** True while a minigame is active: world tick, local prediction and movement input are frozen. */
  private partyFrozen = false;
  /** Tick of a full snapshot accepted while the minigame pause was active. */
  private partyFullTickDuringPause: number | null = null;
  /** Same-tick recovery full expected right after the server resumes from a minigame. */
  private partyResumeExpectedTick: number | null = null;

  // Connection / reconnect
  private pendingCommand: ClientMessage | null = null;
  private pendingPurpose: 'entry' | 'reconnect' | null = null;
  private entryTimeoutAt: number | null = null;
  private reconnectActive = false;
  private reconnectDeadlineMono = 0;
  private reconnectNextAttemptAt = 0;
  private reconnectAttempt = 0;
  private awaitingReconnectFullSince = -1;
  private reconnectCounter = 0;
  private requestCounter = 0;
  /** Local deadline for a transferHost request (covers silently dropped/rate-limited messages). */
  private transferHostDeadlineMono: number | null = null;

  // Timer
  private ticker: ReturnType<typeof setInterval> | null = null;
  private destroyed = false;

  constructor(options: OnlineClientOptions = {}) {
    this.options = options;
    this.now = options.now ?? defaultMonotonicNow;
    this.wallNow = options.wallNow ?? defaultWallNow;
    this.store = options.credentialStore ?? new SessionCredentialStore();
    this.interpDelayMs = Math.max(0, options.interpDelayMs ?? 100);

    const profile = this.loadInitialProfile();
    this.state = createInitialLobbyState(profile);
    this.predictor = new LocalPredictor({ physics: options.physics, ...(options.predictor ?? {}) });
    this.scheduler = new InputScheduler({ sampleIntervalMs: 50 });

    let url = options.transport?.url;
    if (!url) {
      url = typeof window !== 'undefined' && window.location ? resolveWsUrl(window.location) : 'ws://127.0.0.1:8080/ws';
    }
    const callbacks: TransportCallbacks = {
      onOpen: (gen, nowMs) => this.handleOpen(gen, nowMs),
      onMessage: (message, gen, nowMs) => this.handleMessage(message, gen, nowMs),
      onClose: (info, nowMs) => this.handleClose(info, nowMs),
      onRtt: (sample, gen) => this.handleRtt(sample, gen),
    };
    this.wsUrl = url;
    this.transport = new WsTransport(callbacks, { ...(options.transport ?? {}), url, now: this.now });
    this.lastTickAt = this.now();
    this.bindPageEvents();
  }

  private loadInitialProfile(): PlayerProfile {
    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem('bh.online.profile.v1');
        if (raw) {
          const parsed = JSON.parse(raw) as Partial<PlayerProfile> | null;
          if (parsed && typeof parsed.name === 'string') {
            return { name: truncateNickname(parsed.name), colorId: colorOption(String(parsed.colorId ?? 'pink')).id };
          }
        }
      }
    } catch {
      // storage unavailable
    }
    return { name: '', colorId: 'pink' };
  }

  // -------------------------------------------------------------------------
  // LobbyController surface
  // -------------------------------------------------------------------------

  getViewState(): LobbyViewState {
    return this.state;
  }

  subscribe(listener: (state: LobbyViewState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  updateProfile(profile: PlayerProfile): void {
    const next: PlayerProfile = {
      name: truncateNickname(profile.name),
      colorId: colorOption(profile.colorId).id,
    };
    this.state = { ...this.state, profile: next };
    saveProfile(next);
    this.emit();
  }

  createRoom(): void {
    if (this.state.busy) return;
    const name = this.sanitizeName(this.state.profile.name);
    if (!name) {
      this.showEntryError('先给自己起个昵称');
      return;
    }
    this.beginEntryAttempt({
      type: 'createRoom',
      name,
      color: this.state.profile.colorId,
      requestId: `req-${++this.requestCounter}`,
      capabilities: [LOBBY_RECONNECT_CAPABILITY],
    });
  }

  joinRoom(code: string): void {
    if (this.state.busy) return;
    const name = this.sanitizeName(this.state.profile.name);
    const cleanCode = sanitizeRoomCode(code);
    if (!name) {
      this.showEntryError('先给自己起个昵称');
      return;
    }
    if (cleanCode.length !== 6) {
      this.showEntryError('请输入六位房间码');
      return;
    }
    this.beginEntryAttempt({
      type: 'joinRoom',
      code: cleanCode,
      name,
      color: this.state.profile.colorId,
      requestId: `req-${++this.requestCounter}`,
      capabilities: [LOBBY_RECONNECT_CAPABILITY],
    });
  }

  setReady(ready: boolean): void {
    const room = this.room;
    if (!room || room.phase !== 'lobby') return;
    this.lobbyFailure = null;
    this.state = { ...this.state, error: null };
    this.transport.send({ type: 'ready', roomId: room.roomId, ready: Boolean(ready) });
    this.emit();
  }

  setAiFill(enabled: boolean): void {
    const room = this.room;
    if (!room || room.phase !== 'lobby' || !this.isSelfHost(room)) return;
    this.lobbyFailure = null;
    this.state = { ...this.state, error: null };
    this.transport.send({ type: 'setAiFill', roomId: room.roomId, enabled: Boolean(enabled) });
    this.emit();
  }

  openHostTransfer(): void {
    const room = this.room;
    if (!room || !this.canHostTransferNow(room)) return;
    const selfId = this.selfId;
    if (!selfId || !room.members.some((m) => this.isEligibleTransferTarget(room, selfId, m.playerId))) return;
    if (this.state.transferHostOpen) return;
    this.lobbyFailure = null;
    this.transferHostDeadlineMono = null;
    this.state = {
      ...this.state,
      transferHostOpen: true,
      transferHostTargetId: null,
      transferHostSubmitting: false,
      error: null,
    };
    this.emit();
  }

  selectHostTransferTarget(playerId: string): void {
    const room = this.room;
    if (!room || !this.canHostTransferNow(room)) return;
    if (!this.state.transferHostOpen || this.state.transferHostSubmitting) return;
    const selfId = this.selfId;
    if (!selfId || typeof playerId !== 'string' || !this.isEligibleTransferTarget(room, selfId, playerId)) return;
    this.lobbyFailure = null;
    this.state = { ...this.state, transferHostTargetId: playerId, error: null };
    this.emit();
  }

  cancelHostTransfer(): void {
    if (this.state.transferHostSubmitting) return;
    if (!this.state.transferHostOpen && this.state.transferHostTargetId === null) return;
    this.transferHostDeadlineMono = null;
    this.state = {
      ...this.state,
      transferHostOpen: false,
      transferHostTargetId: null,
      transferHostSubmitting: false,
      error: null,
    };
    this.emit();
  }

  confirmHostTransfer(): void {
    const room = this.room;
    if (!room || !this.canHostTransferNow(room)) {
      if (this.state.transferHostOpen || this.state.transferHostTargetId !== null || this.state.transferHostSubmitting) {
        this.state = { ...this.state, ...this.closedHostTransferFields() };
        this.emit();
      }
      return;
    }
    if (!this.state.transferHostOpen || this.state.transferHostSubmitting) return;
    const selfId = this.selfId;
    const targetId = this.state.transferHostTargetId;
    if (!selfId || targetId === null || !this.isEligibleTransferTarget(room, selfId, targetId)) {
      this.state = { ...this.state, transferHostTargetId: null, transferHostSubmitting: false };
      this.emit();
      return;
    }
    this.lobbyFailure = null;
    this.transferHostDeadlineMono = this.now() + HOST_TRANSFER_TIMEOUT_MS;
    this.state = { ...this.state, transferHostSubmitting: true, error: null };
    const request: TransferHostMessage = { type: 'transferHost', roomId: room.roomId, targetPlayerId: targetId };
    const sent = this.transport.send(request);
    if (!sent) {
      this.transferHostDeadlineMono = null;
      this.state = { ...this.state, transferHostSubmitting: false, error: '连接状态异常，请稍后重试' };
    }
    this.emit();
  }

  startGame(): void {
    const room = this.room;
    if (!room || room.phase !== 'lobby' || !this.isSelfHost(room)) return;
    this.lobbyFailure = null;
    this.state = { ...this.state, error: null };
    this.transport.send({ type: 'start', roomId: room.roomId });
    this.emit();
  }

  rematch(): void {
    const result = this.resultView;
    if (!result || this.rematchPending) return;
    const roomId = this.view?.roomId ?? this.credential?.roomId ?? this.room?.roomId ?? result.roomCode;
    const matchId = this.view?.matchId ?? this.credential?.matchId ?? result.roundId;
    this.lobbyFailure = null;
    this.rematchPending = true;
    this.resultView = { ...result, rematchPending: true };
    this.state = { ...this.state, result: this.resultView, error: null };
    this.transport.send({ type: 'rematch', roomId, matchId });
    this.emit();
  }

  reconnectNow(): void {
    if (!this.reconnectActive) return;
    const now = this.now();
    if (now >= this.reconnectDeadlineMono) {
      this.failReconnect(this.reconnectTimeoutMessage());
      return;
    }
    // Drop any in-flight attempt and retry immediately.
    this.transport.close();
    this.pendingPurpose = null;
    this.awaitingReconnectFullSince = -1;
    this.reconnectNextAttemptAt = now;
    this.attemptReconnect(now);
  }

  leaveRoom(): void {
    const cred = this.credential;
    const roomId = this.view?.roomId ?? cred?.roomId ?? this.room?.roomId ?? null;
    const matchId = this.view?.matchId ?? (cred && !cred.lobby ? cred.matchId || undefined : undefined);
    const msg: LeaveMessage = {
      type: 'leave',
      roomId: roomId ?? '',
      ...(matchId ? { matchId } : {}),
      ...(cred && roomId === cred.roomId ? { playerId: cred.playerId, reconnectToken: cred.reconnectToken } : {}),
    };
    let sent = false;
    if (this.transport.isOpen && roomId && (this.state.phase !== 'entry' || this.room)) {
      sent = this.transport.send(msg);
    }
    // 放弃重连/离线时原连接不可用：用临时连接凭 token 验证离房，立即释放服务器席位与凭据。
    if (!sent && roomId && cred && roomId === cred.roomId) this.bestEffortRelease(msg);
    this.resetToEntry(null);
  }

  /** Fire-and-forget fresh socket used only to release a seat while the live transport is down. */
  private bestEffortRelease(msg: LeaveMessage): void {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let release: WsTransport | null = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (timer !== null) clearTimeout(timer);
      if (release) {
        this.releaseTransports.delete(release);
        release.close();
      }
    };
    const transport = new WsTransport(
      {
        onOpen: () => {
          if (!transport.send(msg)) finish();
        },
        onMessage: (message) => {
          if (message.type === 'left' || message.type === 'error') finish();
        },
        onClose: () => {
          if (timer !== null) clearTimeout(timer);
          this.releaseTransports.delete(transport);
        },
        onRtt: () => {},
      },
      { ...(this.options.transport ?? {}), url: this.wsUrl, now: this.now },
    );
    release = transport;
    this.releaseTransports.add(transport);
    transport.connect();
    if (typeof setTimeout === 'function') timer = setTimeout(finish, 2000);
  }

  closeEntry(): void {
    if (this.state.phase !== 'entry') return;
    if (this.state.busy || this.state.connection === 'connecting') {
      this.clearEntryAttempt();
      this.transport.close();
      this.state = { ...this.state, busy: false, connection: 'idle', error: null };
      this.stopTickerIfIdle();
    } else if (this.state.error !== null) {
      this.state = { ...this.state, error: null };
    } else {
      return;
    }
    this.emit();
  }

  // -------------------------------------------------------------------------
  // Main-flow hook API
  // -------------------------------------------------------------------------

  /**
   * Restores a round after a page refresh using the tab-local reconnect
   * credential. Call once at app boot; returns false (and never opens a socket)
   * when this tab has no stored credential.
   */
  restore(inviteCode = ''): boolean {
    if (this.destroyed) return false;
    if (this.reconnectActive || this.state.phase !== 'entry' || this.state.busy) return false;
    const stored = this.credential ?? this.store.load();
    if (!stored) return false;
    const invite = inviteCode ? sanitizeRoomCode(inviteCode) : '';
    if (invite && stored.roomId !== invite) {
      // A fresh invite link for another room must never be hijacked by this tab's old credential.
      this.credential = null;
      this.store.clear();
      return false;
    }
    this.credential = { ...stored };
    this.selfId = stored.playerId;
    this.roomRoundNumber = Math.max(1, stored.roundNumber || 1);
    this.lastFullMatchId = null;
    this.room = null;
    this.lobbyReconnectSupported = stored.lobbyReconnect === true || stored.lobby === true;
    const now = this.now();
    const windowMs = this.reconnectWindowMsFor(stored);
    this.clearPartyState(now);
    this.reconnectActive = true;
    this.reconnectDeadlineMono = now + windowMs;
    this.reconnectNextAttemptAt = now;
    this.reconnectAttempt = 0;
    this.awaitingReconnectFullSince = -1;
    this.state = {
      ...this.state,
      phase: 'entry',
      connection: 'reconnecting',
      busy: false,
      room: null,
      result: null,
      error: null,
      notice: null,
      reconnectAttempt: 0,
      reconnectDeadlineAt: this.wallNow() + windowMs,
      reconnectWindowMs: windowMs,
      ...this.closedHostTransferFields(),
    };
    this.lastNotifiedPhase = this.state.phase;
    this.emit();
    this.startTicker();
    this.attemptReconnect(now);
    return true;
  }

  /** True when this tab holds an unfinished round reconnect credential. */
  hasStoredCredential(): boolean {
    return this.credential !== null || this.store.load() !== null;
  }

  getCredential(): ReconnectCredential | null {
    return this.credential ? { ...this.credential } : null;
  }

  /**
   * Main loop feeds the local movement intent in world-space coordinates
   * (e.g. the moveX/moveZ from InputController.sample()) every frame.
   * Only sampled at ≤20 Hz while the round is live and input is enabled.
   */
  setMoveInput(moveX: number, moveZ: number): void {
    if (this.partyFrozen) {
      // Minigame pause: freeze movement input and never store stale intent for after resume.
      this.inputRaw = { x: 0, z: 0 };
      this.predictor.setCurrentInput(0, 0);
      return;
    }
    const n = normalizeMove(moveX, moveZ);
    const prev = this.inputRaw;
    const changed = n.x !== prev.x || n.z !== prev.z;
    this.inputRaw = { x: n.x, z: n.z };
    if (!this.scheduler.isActive) {
      this.predictor.setCurrentInput(0, 0);
      return;
    }
    this.predictor.setCurrentInput(n.x, n.z);
    this.scheduler.setDirection(n.x, n.z);
    if (changed) {
      // Evaluate once immediately on any intent change:
      //  - rest → first non-zero: sent + predicted at once when the rate budget allows (no 0–50 ms wait);
      //  - release: zero vector sent immediately (or as soon as a budget token is available);
      //  - direction change while already moving: waits for the regular 50 ms sample slot;
      //  - holding: the regular 20 Hz samples are driven by tick() only.
      const now = this.now();
      const msg = this.scheduler.update(now);
      if (msg) this.sendInput(msg.input, now);
    }
  }

  /** Stops/resumes local input without pausing the shared world (pause menu, menus). */
  setInputEnabled(enabled: boolean): void {
    if (this.inputEnabled === enabled) return;
    this.inputEnabled = enabled;
    const now = this.now();
    if (!enabled) {
      this.inputRaw = { x: 0, z: 0 };
      this.stopSampling(now);
    } else {
      this.updateInputActivity(now);
    }
  }

  /** Whether a live round view exists (playing or ended backdrop). */
  hasRound(): boolean {
    return this.view !== null;
  }

  /** Read-only access to the authoritative world (never contains predicted positions). */
  getAuthoritativeView(): Readonly<MatchView> | null {
    return this.view;
  }

  getPredictionDiagnostics(): PredictorDiagnostics {
    return this.predictor.getDiagnostics();
  }

  /**
   * Sends a minigame answer or penalty target choice for the current party state.
   * Returns false when there is no live party state / connection or the action is malformed.
   */
  sendPartyAction(action: PartyAction): boolean {
    if (this.destroyed) return false;
    const view = this.view;
    if (!view || this.reconnectActive || !this.transport.isOpen) return false;
    if (this.state.phase !== 'playing' || view.phase !== 'playing' || this.pendingEnded) return false;
    if (!this.party) return false;
    if (!isValidPartyAction(action)) return false;
    return this.transport.send({
      type: 'partyAction',
      protocolVersion: PROTOCOL_VERSION,
      roomId: view.roomId,
      matchId: view.matchId,
      action,
    });
  }

  /** RTT belongs to the currently open transport connection only (never a dropped connection). */
  private connectionRttMs(): number | null {
    if (!this.transport.isOpen) return null;
    return this.transport.rttMs;
  }

  /**
   * Builds the display frame for the main loop (call once per rendered frame).
   * Drains one-shot events; local hole position comes from the render-only
   * predictor, remote holes/entities from timestamped interpolation buffers.
   */
  sampleDisplay(nowMs: number = this.now()): OnlineDisplayFrame | null {
    const view = this.view;
    if (!view) return null;
    const localId = view.you.playerId;
    const ended = view.phase === 'ended';
    const holes = new Map<string, VisualHolePose>();
    let remoteHoldingMs = 0;

    for (const seat of view.seats) {
      const h = view.holes[seat.playerId];
      if (!h) continue;
      if (seat.playerId === localId) {
        const predicted = ended ? null : this.predictor.getDisplayPosition(nowMs);
        holes.set(seat.playerId, predicted ? { x: predicted.x, z: predicted.z, vx: predicted.vx, vz: predicted.vz } : { x: h.x, z: h.z, vx: h.vx, vz: h.vz });
      } else {
        const track = this.holeTracks.get(seat.playerId);
        if (track) {
          const ev = track.evaluate(nowMs, this.interpDelayMs);
          remoteHoldingMs = Math.max(remoteHoldingMs, ev.holdingMs);
          if (ev.pose) {
            holes.set(seat.playerId, { x: ev.pose.x, z: ev.pose.z, vx: h.vx, vz: h.vz });
            continue;
          }
        }
        holes.set(seat.playerId, { x: h.x, z: h.z, vx: h.vx, vz: h.vz });
      }
    }

    const entities = new Map<string, VisualEntityPose>();
    const renderTime = nowMs - this.interpDelayMs;
    const expiredInactiveTracks: string[] = [];
    for (const [id, track] of this.entityTracks) {
      const ev = track.evaluate(nowMs, this.interpDelayMs);
      const pedTrack = this.pedTracks.get(id);
      if (ev.pose) {
        // Only active route entities receive periodic poses every delta (peds / moving cars), so only
        // they can indicate a stalled stream. Static samples (an unconsumed gold crate after its one
        // spawn changedEntity, or a static building changed once) must never pollute remoteHoldingMs.
        // Route lookup uses a per-full Set (plus the authoritative route `dist` field), never a layout scan.
        if (this.routeEntityIds.has(id) || view.entities[id]?.dist !== undefined) {
          remoteHoldingMs = Math.max(remoteHoldingMs, ev.holdingMs);
        }
        const pose: VisualEntityPose = { x: ev.pose.x, z: ev.pose.z, rotY: ev.pose.rot, dist: ev.pose.dist, active: true };
        // Use the pedestrian state of the same sample the interpolated pose departs from
        // (renderTime in [sample.at, next.at)); equals the newest sample while holding on a stall.
        if (pedTrack && pedTrack.length > 0) pose.ped = samplePedAt(pedTrack, renderTime);
        entities.set(id, pose);
      } else {
        if (!ev.empty) {
          const pose: VisualEntityPose = { x: 0, z: 0, rotY: 0, active: false };
          if (pedTrack) pose.ped = null;
          entities.set(id, pose);
        }
        // Once the interpolation disappearance window has passed, drop the dead track. The
        // authoritative view still keeps the entity inactive/hidden (and respawnAt), and a later
        // same-ID spawn starts a fresh track exactly like any other inactive→active transition.
        const last = track.latest;
        if (last && last.present === false && renderTime >= last.at) expiredInactiveTracks.push(id);
      }
    }
    for (const id of expiredInactiveTracks) {
      this.entityTracks.delete(id);
      this.pedTracks.delete(id);
    }

    const overrides: VisualOverrides = { holes, entities };
    const sim = buildSimState(view, overrides);
    const events = this.pendingSimEvents;
    const netEvents = this.pendingRawEvents;
    this.pendingSimEvents = [];
    this.pendingRawEvents = [];

    const party = this.party;
    return {
      roundId: view.matchId,
      tick: view.tick,
      phase: view.phase,
      sim,
      selfHoleId: localId,
      selfSeat: view.seats.find((s) => s.playerId === localId)?.seat ?? null,
      seats: seatInfos(view),
      map: mapInfoFromLayout(view.layout),
      events,
      netEvents,
      result: this.resultView,
      spectator: this.spectator,
      goldActive: view.goldActive,
      goldPreview: view.goldPreview ? copyGoldPreview(view.goldPreview) : null,
      rttMs: this.connectionRttMs(),
      prediction: this.predictor.getDiagnostics(),
      remoteHoldingMs,
      interpDelayMs: this.interpDelayMs,
      ...(party
        ? {
            party,
            partyNowMs: this.partyAnchorServerMs + (nowMs - this.partyRecvAt),
          }
        : {}),
    };
  }

  /**
   * Network / input / reconnect pump. Called automatically every 25 ms when
   * autoTick is on; tests may disable autoTick and call tick(nowMs) manually.
   */
  tick(nowMs: number = this.now()): void {
    if (this.destroyed) return;
    const now = nowMs;
    const dt = Math.max(0, Math.min(0.25, (now - this.lastTickAt) / 1000));
    this.lastTickAt = now;

    // Heartbeat & connect/response timeouts (pause heartbeat timeout while hidden).
    this.transport.tick(now, this.pageActive);

    // Entry attempt timeout.
    if (this.entryTimeoutAt !== null && now > this.entryTimeoutAt && (this.state.busy || this.pendingPurpose === 'entry')) {
      this.clearEntryAttempt();
      this.transport.close();
      this.state = { ...this.state, busy: false, connection: 'idle', error: '连接超时，请检查网络后重试' };
      this.stopTickerIfIdle();
      this.emit();
    }

    // Host-transfer request timeout: the server may silently drop rate-limited messages.
    // Unlock the picker for an explicit retry; never auto-resend and still follow any late roomState.
    if (this.transferHostDeadlineMono !== null && now >= this.transferHostDeadlineMono) {
      this.transferHostDeadlineMono = null;
      if (this.state.transferHostSubmitting) {
        const room = this.room;
        const selfId = this.selfId;
        const stillValid =
          room !== null &&
          selfId !== null &&
          this.canHostTransferNow(room) &&
          this.state.transferHostOpen &&
          this.state.transferHostTargetId !== null &&
          this.isEligibleTransferTarget(room, selfId, this.state.transferHostTargetId);
        this.state = stillValid
          ? { ...this.state, transferHostSubmitting: false, error: '转让请求超时，请重试' }
          : { ...this.state, ...this.closedHostTransferFields(), error: '转让请求超时，请重试' };
        this.emit();
      }
    }

    // Reconnect scheduling.
    if (this.reconnectActive) {
      if (now >= this.reconnectDeadlineMono) {
        this.failReconnect(this.reconnectTimeoutMessage());
      } else if (this.awaitingReconnectFullSince >= 0) {
        if (now - this.awaitingReconnectFullSince > RECONNECT_RESPONSE_TIMEOUT_MS) {
          this.transport.abort(this.transport.generation, 4002, 'reconnect-timeout', now);
        }
      } else if (!this.transport.isOpen && !this.transport.isConnecting && now >= this.reconnectNextAttemptAt) {
        this.attemptReconnect(now);
      }
    }

    // Input sampling (≤20 Hz) + prediction smoothing.
    if (this.view) {
      this.updateInputActivity(now);
      if (!this.partyFrozen && this.scheduler.isActive) {
        const n = normalizeMove(this.inputRaw.x, this.inputRaw.z);
        this.scheduler.setDirection(n.x, n.z);
        this.predictor.setCurrentInput(n.x, n.z);
        const out = this.scheduler.update(now);
        if (out) this.sendInput(out.input, now);
      }
      this.predictor.frame(dt);
    }

    // RTT display updates (throttled).
    const rtt = this.connectionRttMs();
    if (rtt !== null && (this.state.rttMs === null || Math.abs(rtt - this.state.rttMs) >= 2) && now - this.lastRttUiAt >= 1000) {
      this.lastRttUiAt = now;
      this.state = { ...this.state, rttMs: Math.round(rtt) };
      this.emit();
    }

    if (!this.hasActivity()) this.stopTicker();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.unbindPageEvents();
    this.stopTicker();
    this.transport.close();
    for (const release of [...this.releaseTransports]) {
      this.releaseTransports.delete(release);
      release.close();
    }
    this.listeners.clear();
  }

  // -------------------------------------------------------------------------
  // Entry (create / join) connection
  // -------------------------------------------------------------------------

  private sanitizeName(raw: string): string {
    return truncateNickname(raw.replace(/\s+/g, ' ').trim());
  }

  private showEntryError(message: string): void {
    this.state = { ...this.state, error: message };
    this.emit();
  }

  private clearEntryAttempt(): void {
    this.pendingCommand = null;
    this.pendingPurpose = null;
    this.entryTimeoutAt = null;
  }

  private beginEntryAttempt(command: ClientMessage): void {
    this.transport.close();
    this.clearReconnectLoop();
    this.lobbyFailure = null;
    this.transferHostDeadlineMono = null;
    this.credential = null;
    this.lobbyReconnectSupported = false;
    this.store.clear();
    this.room = null;
    this.view = null;
    this.resultView = null;
    this.rematchPending = false;
    this.clearPartyState(this.now());
    this.pendingCommand = command;
    this.pendingPurpose = 'entry';
    this.entryTimeoutAt = this.now() + ENTRY_TIMEOUT_MS;
    this.state = {
      ...this.state,
      phase: 'entry',
      connection: 'connecting',
      busy: true,
      error: null,
      notice: null,
      room: null,
      result: null,
      reconnectAttempt: 0,
      reconnectDeadlineAt: null,
      reconnectWindowMs: null,
      ...this.closedHostTransferFields(),
    };
    this.startTicker();
    this.emit();
    this.transport.connect();
  }

  // -------------------------------------------------------------------------
  // Transport callbacks
  // -------------------------------------------------------------------------

  private handleOpen(_gen: number, now: number): void {
    if (this.pendingPurpose === 'entry' && this.pendingCommand) {
      const cmd = this.pendingCommand;
      this.pendingCommand = null;
      this.transport.send(cmd);
      return;
    }
    if (this.reconnectActive && this.credential) {
      this.awaitingReconnectFullSince = now;
      const cred = this.credential;
      const msg: ReconnectMessage = {
        type: 'reconnect',
        roomId: cred.roomId,
        ...(cred.matchId ? { matchId: cred.matchId } : {}),
        playerId: cred.playerId,
        reconnectToken: cred.reconnectToken,
      };
      this.transport.send(msg);
      this.pendingPurpose = null;
    }
  }

  private handleMessage(message: ServerMessage, gen: number, now: number): void {
    // Belt-and-braces generation guard: messages from a replaced socket can never reach the session.
    if (gen !== this.transport.generation) return;
    switch (message.type) {
      case 'welcome':
        this.handleWelcome(message, now);
        break;
      case 'roomState':
        this.handleRoomState(message, now);
        break;
      case 'error':
        this.handleError(message, now);
        break;
      case 'full':
        this.handleFull(message, now);
        break;
      case 'delta':
        this.handleDelta(message, now);
        break;
      case 'result':
        this.handleResult(message, now);
        break;
      case 'left':
        this.handleLeft(message, now);
        break;
      case 'party':
        this.handleParty(message, now);
        break;
      default:
        break;
    }
  }

  private handleRtt(sample: RttSample, _gen: number): void {
    const now = this.now();
    const rounded = Math.round(sample.rttMs);
    if (this.state.rttMs === null || Math.abs(rounded - this.state.rttMs) >= 2) {
      if (now - this.lastRttUiAt >= 500 || this.state.rttMs === null) {
        this.lastRttUiAt = now;
        this.state = { ...this.state, rttMs: rounded };
        if (this.state.phase === 'lobby' || this.state.phase === 'countdown') this.emit();
      }
    }
  }

  private handleClose(info: TransportCloseInfo, now: number): void {
    if (this.destroyed || info.manual) return;

    // Another tab reclaimed this seat: the server closes the old socket with 4001 'replaced'.
    // Stop retrying, drop this tab's stale round/credential and return to entry with a notice.
    // Never send 'leave' here: the seat now belongs to the new connection.
    if (info.code === 4001 && info.reason === 'replaced') {
      this.resetToEntry('对局已在其他页面接管');
      return;
    }

    // Entry attempt failed before a room was joined.
    if (this.pendingPurpose === 'entry' || (this.state.busy && this.state.phase === 'entry')) {
      this.clearEntryAttempt();
      this.state = {
        ...this.state,
        busy: false,
        connection: 'idle',
        error: info.reason === 'connect-timeout' ? '连接超时，请检查网络后重试' : '无法连接服务器，请稍后重试',
      };
      this.stopTickerIfIdle();
      this.emit();
      return;
    }

    if (this.reconnectActive) {
      // A reconnect attempt failed; schedule the next one (deadline is enforced in tick()).
      this.pendingPurpose = null;
      this.scheduleNextReconnect(now);
      return;
    }

    if ((this.state.phase === 'playing' || this.state.phase === 'result') && this.credential) {
      this.beginReconnect(now);
      return;
    }

    if (this.state.phase === 'lobby' || this.state.phase === 'countdown') {
      if (this.credential && this.credential.roomId === (this.room?.roomId ?? this.credential.roomId)) {
        this.beginReconnect(now);
        return;
      }
      // Legacy server (no lobbyReconnect capability): seats are still vacated immediately.
      this.resetToEntry(this.state.phase === 'countdown' ? '连接已断开，倒计时已取消，请重新加入房间' : '连接已断开，请重新加入房间');
      return;
    }
  }

  // -------------------------------------------------------------------------
  // Server messages
  // -------------------------------------------------------------------------

  private fatalProtocol(): void {
    this.failReconnect('客户端版本不一致，请刷新页面');
  }

  private handleWelcome(msg: WelcomeMessage, _now: number): void {
    if (msg.protocolVersion !== PROTOCOL_VERSION) {
      this.fatalProtocol();
      return;
    }
    if (this.room && msg.roomId !== this.room.roomId) return;
    if (this.credential && msg.roomId !== this.credential.roomId && !this.pendingPurpose) return;
    this.selfId = msg.playerId;
    const supportsLobbyReconnect =
      Array.isArray(msg.capabilities) && msg.capabilities.includes(LOBBY_RECONNECT_CAPABILITY);
    if (!this.reconnectActive) this.lobbyReconnectSupported = supportsLobbyReconnect;
    if (supportsLobbyReconnect && !this.reconnectActive) {
      const grace = this.lobbyGraceFor(msg.hostId, msg.playerId);
      this.credential = {
        v: 1,
        roomId: msg.roomId,
        matchId: '',
        playerId: msg.playerId,
        reconnectToken: msg.reconnectToken,
        roundNumber: Math.max(1, this.roomRoundNumber),
        lobby: true,
        lobbyReconnect: true,
        lobbyGraceMs: grace,
      };
      this.store.save(this.credential);
    }
    if (this.room && this.state.room) {
      this.state = {
        ...this.state,
        room: mapRoomState(this.room, this.selfId, this.wallNow(), this.roomRoundNumber),
      };
      this.emit();
    }
  }

  private lobbyGraceFor(hostId: string | null, playerId: string): number {
    return hostId !== null && hostId === playerId ? LOBBY_RECONNECT_HOST_MS : LOBBY_RECONNECT_MEMBER_MS;
  }

  private reconnectWindowMsFor(cred: ReconnectCredential): number {
    if (cred.lobby || this.state.phase === 'lobby' || this.state.phase === 'countdown') {
      if (cred.lobbyGraceMs && cred.lobbyGraceMs > 0) return cred.lobbyGraceMs;
      return this.lobbyGraceFor(this.room?.hostId ?? null, cred.playerId);
    }
    return RECONNECT_GRACE_MS;
  }

  /** Keeps/refreshes the pre-start seat credential across welcome, lobby snapshots and rematch. */
  private updateLobbyCredential(room: RoomState): void {
    if (!this.lobbyReconnectSupported) {
      this.clearCredential();
      return;
    }
    const selfId = this.selfId;
    if (!selfId || !room.members.some((m) => m.playerId === selfId)) return;
    if (!this.credential || this.credential.roomId !== room.roomId || this.credential.playerId !== selfId) return;
    const grace = this.lobbyGraceFor(room.hostId, selfId);
    this.credential = {
      ...this.credential,
      matchId: '',
      lobby: true,
      lobbyReconnect: true,
      lobbyGraceMs: grace,
      roundNumber: Math.max(1, this.roomRoundNumber),
    };
    this.store.save(this.credential);
  }

  private isSelfHost(room: RoomState): boolean {
    return this.selfId !== null && room.hostId === this.selfId;
  }

  private closedHostTransferFields(): {
    transferHostOpen: false;
    transferHostTargetId: null;
    transferHostSubmitting: false;
  } {
    return { transferHostOpen: false, transferHostTargetId: null, transferHostSubmitting: false };
  }

  private canHostTransferNow(room: RoomState | null): boolean {
    if (!room || room.phase !== 'lobby') return false;
    if (this.state.phase !== 'lobby' || this.state.connection !== 'connected') return false;
    if (this.reconnectActive || !this.transport.isOpen) return false;
    const selfId = this.selfId;
    if (!selfId || room.hostId !== selfId) return false;
    const self = room.members.find((m) => m.playerId === selfId);
    if (!self || self.isAI || self.aiControlled || self.online === false) return false;
    return true;
  }

  private isEligibleTransferTarget(room: RoomState, selfId: string, playerId: string): boolean {
    if (!playerId || playerId === selfId) return false;
    const member: RoomMember | undefined = room.members.find((m) => m.playerId === playerId);
    if (!member) return false;
    if (member.isAI || member.aiControlled) return false;
    if (member.online === false) return false;
    return true;
  }

  /** Drops a stale choice (target left/went offline/AI) or the whole picker when host rights/phase are gone. */
  private hostTransferFieldsForRoom(room: RoomState, phase: 'lobby' | 'countdown'): Partial<LobbyViewState> {
    const cur = this.state;
    if (!cur.transferHostOpen && cur.transferHostTargetId === null && !cur.transferHostSubmitting) return {};
    if (phase !== 'lobby' || !this.canHostTransferNow(room)) {
      this.transferHostDeadlineMono = null;
      return this.closedHostTransferFields();
    }
    const selfId = this.selfId;
    if (!selfId) {
      this.transferHostDeadlineMono = null;
      return this.closedHostTransferFields();
    }
    if (cur.transferHostTargetId !== null) {
      if (!this.isEligibleTransferTarget(room, selfId, cur.transferHostTargetId)) {
        this.transferHostDeadlineMono = null;
        return { transferHostTargetId: null, transferHostSubmitting: false };
      }
    } else if (cur.transferHostSubmitting) {
      this.transferHostDeadlineMono = null;
      return { transferHostSubmitting: false };
    }
    return {};
  }

  private handleRoomState(room: RoomState, _now: number): void {
    if (room.protocolVersion !== PROTOCOL_VERSION) {
      this.fatalProtocol();
      return;
    }
    const currentRoomId = this.room?.roomId ?? this.credential?.roomId ?? this.lastRoomId;
    const enteringFromEntry = this.pendingPurpose === 'entry' || (this.state.phase === 'entry' && !this.reconnectActive);
    if (currentRoomId && room.roomId !== currentRoomId && !enteringFromEntry) {
      return; // message for another room
    }
    if (this.pendingPurpose === 'entry') {
      this.pendingPurpose = null;
      this.entryTimeoutAt = null;
    }
    const prevRoom = this.room;
    this.room = room;
    const prevPhase = this.state.phase;
    const hostNotice =
      prevRoom && prevRoom.roomId === room.roomId && prevRoom.hostId !== room.hostId && room.hostId !== null
        ? room.hostId === this.selfId
          ? '你已成为新房主'
          : prevRoom.hostId === this.selfId
            ? (() => {
                const nextHost = room.members.find((m) => m.playerId === room.hostId);
                return nextHost ? `已将房主转让给 ${nextHost.name}` : null;
              })()
            : null
        : null;

    // Round-controlling state arrives through full / delta / result snapshots.
    if (room.phase === 'playing' || room.phase === 'ended') {
      if (this.state.room && this.state.room.code === room.roomId) {
        this.state = {
          ...this.state,
          room: mapRoomState(room, this.selfId, this.wallNow(), this.roomRoundNumber),
          ...this.closedHostTransferFields(),
        };
      }
      return;
    }

    if (room.roomId !== this.lastRoomId) {
      this.lastRoomId = room.roomId;
      const restoredRound =
        this.credential && this.credential.lobby === true && this.credential.roomId === room.roomId
          ? Math.max(1, this.credential.roundNumber)
          : 1;
      this.roomRoundNumber = restoredRound;
      this.lastFullMatchId = null;
      this.resultView = null;
      // A start failure belongs to the room it happened in; never carry it into another room.
      this.lobbyFailure = null;
    }

    if (room.phase === 'lobby') {
      if (this.reconnectActive) {
        if (this.selfId === null || !room.members.some((m) => m.playerId === this.selfId)) {
          this.resetToEntry('房间已结束，请重新创建或加入房间');
          return;
        }
        this.clearReconnectLoop();
        this.pendingPurpose = null;
      }
      if (prevPhase === 'result' || prevPhase === 'playing' || prevPhase === 'countdown' || this.view) {
        if (prevPhase === 'result') this.roomRoundNumber += 1;
        // A start failure reported while in countdown (async layout worker failed after the countdown
        // broadcast) must survive the countdown → lobby reset so the reason stays visible.
        const keepFailure = prevPhase === 'countdown' ? this.lobbyFailure : null;
        this.resetRoundState();
        if (keepFailure !== null) this.lobbyFailure = keepFailure;
        this.roomRoundNumber = Math.max(1, this.roomRoundNumber);
      }
      this.clearReconnectLoop();
      this.updateLobbyCredential(room);
      this.resultView = null;
      this.rematchPending = false;
      const rttMs = this.connectionRttMs();
      this.state = {
        ...this.state,
        phase: 'lobby',
        connection: 'connected',
        busy: false,
        // Keep a START_FAILED reason across the roomState(lobby, all unready) that immediately follows it.
        error: this.lobbyFailure ?? null,
        notice: hostNotice,
        result: null,
        room: mapRoomState(room, this.selfId, this.wallNow(), this.roomRoundNumber),
        rttMs: rttMs !== null ? Math.round(rttMs) : null,
        reconnectAttempt: 0,
        reconnectDeadlineAt: null,
        reconnectWindowMs: null,
        ...this.hostTransferFieldsForRoom(room, 'lobby'),
      };
      this.emit();
      return;
    }

    // countdown: a successful start supersedes any previous lobby start failure.
    if (this.reconnectActive) {
      if (this.selfId === null || !room.members.some((m) => m.playerId === this.selfId)) {
        this.resetToEntry('房间已结束，请重新创建或加入房间');
        return;
      }
      this.clearReconnectLoop();
      this.pendingPurpose = null;
      this.updateLobbyCredential(room);
    }
    this.lobbyFailure = null;
    if (prevPhase !== 'countdown' && prevPhase !== 'lobby') {
      this.resetRoundState();
      this.resultView = null;
      this.rematchPending = false;
    }
    const countdownRttMs = this.connectionRttMs();
    this.state = {
      ...this.state,
      phase: 'countdown',
      connection: 'connected',
      busy: false,
      error: null,
      notice: null,
      result: null,
      room: mapRoomState(room, this.selfId, this.wallNow(), this.roomRoundNumber),
      rttMs: countdownRttMs !== null ? Math.round(countdownRttMs) : null,
      reconnectAttempt: 0,
      reconnectDeadlineAt: null,
      reconnectWindowMs: null,
      ...this.closedHostTransferFields(),
    };
    this.transferHostDeadlineMono = null;
    this.emit();
  }

  /**
   * Decides whether an incoming full snapshot is valid for this connection and
   * the current state. Returns how it must be applied, or null when the snapshot
   * is stale / unrelated and must be ignored:
   *  - 'new':       first full snapshot of the upcoming round (from countdown), or restore;
   *  - 'reconnect': full replacement for the seat + matchId stored in the credential;
   *  - 'recover':   same-connection, same-round recovery (requestFull after BASE_MISMATCH);
   *                 only strictly newer than the current view so a round can never regress.
   * Lobby (after a round) and fresh entry never accept a full snapshot.
   */
  private classifyFull(
    full: FullSnapshot,
    phase: OnlinePhase,
    view: MatchView | null,
    room: RoomState | null,
    cred: ReconnectCredential | null,
    wasReconnecting: boolean,
  ): 'new' | 'reconnect' | 'recover' | null {
    // 1) Room binding.
    const knownRoom = room?.roomId ?? cred?.roomId ?? view?.roomId ?? this.lastRoomId;
    if (knownRoom !== null && full.roomId !== knownRoom) return null;

    // 2) Local seat binding: the snapshot must belong to this connection's seat.
    const expectedSelf = view && view.roomId === full.roomId ? view.you.playerId : cred?.playerId ?? this.selfId;
    if (expectedSelf !== null && full.you.playerId !== expectedSelf) return null;

    if (wasReconnecting) {
      if (!cred) return null;
      if (full.roomId !== cred.roomId || full.matchId !== cred.matchId) return null;
      // A reconnect/restore snapshot must never move the same round backwards either.
      if (view && view.roomId === full.roomId && view.matchId === full.matchId && full.tick < view.tick) return null;
      return 'reconnect';
    }

    if (phase === 'playing' || phase === 'result') {
      // A live round only accepts a replacement of the SAME match on the SAME connection.
      if (!view) return null;
      if (full.roomId !== view.roomId || full.matchId !== view.matchId) return null;
      if (full.you.playerId !== view.you.playerId) return null;
      if (full.tick < view.tick) return null; // never regress to an older full of this round
      if (full.tick === view.tick) {
        // The server freezes tick during a minigame and syncs recovery with a full snapshot
        // at the same frozen tick (before/after the party message without the game).
        const sameTickAllowed = this.partyFrozen || this.partyResumeExpectedTick === full.tick;
        if (!sameTickAllowed) return null;
      }
      return 'recover';
    }

    if (phase === 'countdown') {
      // Waiting for the upcoming round: a snapshot of the previous round is stale, and once the
      // server announced the new matchId through roomState(playing) the snapshot must match it.
      if (this.lastFullMatchId !== null && full.matchId === this.lastFullMatchId) return null;
      // roomState(playing) announces the upcoming matchId before the full snapshot; roomState(countdown)
      // carries no reliable matchId (the server sends null), so only enforce it once phase is playing.
      if (room && room.phase === 'playing' && room.matchId && full.matchId !== room.matchId) return null;
      if (this.selfId !== null && full.you.playerId !== this.selfId) return null;
      return 'new';
    }

    // lobby / entry: no running round exists; only an explicit reconnect/restore may install a full,
    // and that case was handled above. Everything else is an old snapshot (e.g. from the last round).
    return null;
  }

  private selfPenaltyModifiers(): MotionModifiers {
    const view = this.view;
    const effect = this.party?.effect;
    if (!view || !effect || effect.target !== view.you.playerId) return { rooted: false, speedFactor: undefined };
    // untilTick is exclusive (same convention as boostUntil/magnetUntil): the next predicted
    // frame is view.tick + 1.
    if (view.tick + 1 >= effect.untilTick) return { rooted: false, speedFactor: undefined };
    if (effect.kind === 'P02') return { rooted: true, speedFactor: undefined };
    if (effect.kind === 'P04') return { rooted: false, speedFactor: P04_SPEED_FACTOR };
    return { rooted: false, speedFactor: undefined };
  }

  private freezePartyWorld(now: number): void {
    this.partyFrozen = true;
    this.partyFullTickDuringPause = null;
    this.partyResumeExpectedTick = null;
    this.inputRaw = { x: 0, z: 0 };
    // Drop local movement scheduling without emitting any movement input.
    this.scheduler.deactivate();
    this.predictor.setCurrentInput(0, 0);
    this.predictor.clearPending();
    // Snap prediction onto the frozen authoritative frame, then freeze extrapolation/offset decay.
    this.reconcilePredictor(undefined, true);
    this.predictor.setFrozen(true, now);
  }

  private unfreezePartyWorld(now: number): void {
    if (!this.partyFrozen) return;
    this.partyFrozen = false;
    this.inputRaw = { x: 0, z: 0 };
    this.scheduler.deactivate();
    this.predictor.setCurrentInput(0, 0);
    this.predictor.clearPending();
    this.predictor.setFrozen(false, now);
    const fullDuringPause = this.partyFullTickDuringPause;
    this.partyFullTickDuringPause = null;
    const tick = this.view?.tick ?? null;
    // The server resumes with a party message (without game) followed/preceded by a full snapshot
    // at the same frozen tick; accept that full snapshot as the resume recovery.
    this.partyResumeExpectedTick = fullDuringPause !== null && fullDuringPause === tick ? null : tick;
    this.predictor.setModifiers(this.selfPenaltyModifiers());
    this.updateInputActivity(now);
  }

  private clearPartyState(now?: number): void {
    const wasFrozen = this.partyFrozen;
    this.party = null;
    this.partyAnchorServerMs = 0;
    this.partyRecvAt = 0;
    this.partyLastTick = -Infinity;
    this.partyLastServerMs = -Infinity;
    this.partyFrozen = false;
    this.partyFullTickDuringPause = null;
    this.partyResumeExpectedTick = null;
    this.predictor.setFrozen(false, now);
    if (wasFrozen) {
      this.inputRaw = { x: 0, z: 0 };
      this.scheduler.deactivate();
      this.predictor.setCurrentInput(0, 0);
    }
  }

  private handleParty(msg: PartyMessage, now: number): void {
    if (!msg || typeof msg !== 'object') return;
    if (msg.protocolVersion !== PROTOCOL_VERSION) {
      this.fatalProtocol();
      return;
    }
    if (
      typeof msg.roomId !== 'string' ||
      typeof msg.matchId !== 'string' ||
      !isFiniteNumber(msg.tick) ||
      !isFiniteNumber(msg.serverMs) ||
      !isValidPartyState(msg.state)
    ) {
      return;
    }
    const view = this.view;
    if (!view || this.reconnectActive) return;
    if (this.state.phase !== 'playing' || view.phase !== 'playing' || this.pendingEnded) return;
    if (msg.roomId !== view.roomId || msg.matchId !== view.matchId) return;
    if (msg.tick < view.tick) return; // stale relative to the authoritative snapshot
    if (msg.tick < this.partyLastTick) return;
    if (msg.tick === this.partyLastTick && msg.serverMs < this.partyLastServerMs) return;

    const prevHadGame = this.party?.game != null;
    const state = clonePartyState(msg.state);
    const hasGame = state.game != null;
    this.party = state;
    const rtt = this.connectionRttMs();
    this.partyAnchorServerMs = msg.serverMs + (rtt !== null ? rtt / 2 : 0);
    this.partyRecvAt = now;
    this.partyLastTick = msg.tick;
    this.partyLastServerMs = msg.serverMs;

    if (!prevHadGame && hasGame) {
      this.freezePartyWorld(now);
    } else if (prevHadGame && !hasGame) {
      this.unfreezePartyWorld(now);
    }
    this.predictor.setModifiers(this.selfPenaltyModifiers());
  }

  private handleFull(full: FullSnapshot, now: number): void {
    if (!full || typeof full !== 'object') return;
    if (full.protocolVersion !== PROTOCOL_VERSION) {
      this.fatalProtocol();
      return;
    }
    // Structural sanity: a malformed snapshot must never replace the authoritative view.
    if (
      typeof full.roomId !== 'string' ||
      full.roomId.length === 0 ||
      typeof full.matchId !== 'string' ||
      full.matchId.length === 0 ||
      typeof full.tick !== 'number' ||
      !Number.isFinite(full.tick) ||
      full.tick < -1 ||
      !full.you ||
      typeof full.you.playerId !== 'string' ||
      full.you.playerId.length === 0 ||
      typeof full.you.reconnectToken !== 'string' ||
      !Array.isArray(full.seats) ||
      !Array.isArray(full.holes) ||
      !Array.isArray(full.entities) ||
      !Array.isArray(full.pickups) ||
      !full.layout ||
      !Array.isArray(full.layout.entities)
    ) {
      return;
    }

    const wasReconnecting = this.reconnectActive;
    const category = this.classifyFull(full, this.state.phase, this.view, this.room, this.credential, wasReconnecting);
    if (category === null) return;

    const isNewMatch = category === 'new' || (category === 'reconnect' && full.matchId !== this.lastFullMatchId);
    const sameSeatRecovery = category === 'recover';
    if (this.partyFrozen && sameSeatRecovery) this.partyFullTickDuringPause = full.tick;
    if (isNewMatch || wasReconnecting) this.clearPartyState(now);
    if (sameSeatRecovery) this.partyResumeExpectedTick = null;
    if (this.roomRoundNumber < 1) this.roomRoundNumber = Math.max(1, this.credential?.roundNumber ?? 1);
    if (isNewMatch) this.roomRoundNumber = Math.max(1, this.roomRoundNumber);
    this.lastFullMatchId = full.matchId;

    this.holeTracks.clear();
    this.entityTracks.clear();
    this.pedTracks.clear();
    this.routeEntityIds.clear();
    for (const def of full.layout.entities) {
      if (def && typeof def.id === 'string' && def.routeId) this.routeEntityIds.add(def.id);
    }
    if (isNewMatch || wasReconnecting) {
      // Reconnect / new round: do not replay past particles or sounds.
      this.pendingSimEvents = [];
      this.pendingRawEvents = [];
    }
    // A successful full snapshot (new round / reconnect / recovery) supersedes any lobby start failure.
    this.lobbyFailure = null;
    this.pendingEnded = false;
    this.fullRequestAt = -Infinity;
    this.view = createViewFromFull(full);
    // Every full snapshot (new round, reconnect, restore, mid-round recovery) owns the
    // playable bounds; apply them before reconcile/replay so prediction never uses a stale
    // round's field or the compile-time default.
    this.predictor.setBounds(full.layout.bounds);
    this.lastWorldAt = now;
    this.selfId = full.you.playerId;
    this.spectator = full.you.spectator;
    const lobbyCapable = this.lobbyReconnectSupported || this.credential?.lobbyReconnect === true;
    this.credential = {
      v: 1,
      roomId: full.roomId,
      matchId: full.matchId,
      playerId: full.you.playerId,
      reconnectToken: full.you.reconnectToken,
      roundNumber: this.roomRoundNumber,
      ...(lobbyCapable
        ? {
            lobbyReconnect: true,
            lobbyGraceMs: this.lobbyGraceFor(full.you.hostId, full.you.playerId),
          }
        : {}),
    };
    this.store.save(this.credential);
    if (!this.room) this.lastRoomId = full.roomId;
    this.seedTracksFromView(now);

    if (sameSeatRecovery) {
      // Mid-round requestFull recovery on the live connection: the server still remembers our
      // input sequence baseline, so keep the scheduler/pending inputs and only snap prediction
      // onto the replaced snapshot (replaying still-unacknowledged inputs).
      this.reconcilePredictor(full.you.lastProcessedSeq, true);
    } else {
      // New round / reconnect / restore: new connection baseline → reset seq to 1 and drop pending inputs.
      this.predictor.setFrozen(false, now);
      this.predictor.clearPending();
      this.scheduler.deactivate();
      this.scheduler.resetSequence();
      this.inputRaw = { x: 0, z: 0 };
      this.predictor.setCurrentInput(0, 0);
      this.reconcilePredictor(full.you.lastProcessedSeq, true);
    }

    this.clearReconnectLoop();
    this.pendingPurpose = null;
    this.entryTimeoutAt = null;
    const fullRttMs = this.connectionRttMs();
    this.state = {
      ...this.state,
      busy: false,
      error: null,
      connection: 'connected',
      reconnectAttempt: 0,
      reconnectDeadlineAt: null,
      reconnectWindowMs: null,
      rttMs: fullRttMs !== null ? Math.round(fullRttMs) : null,
      room: this.room ? mapRoomState(this.room, this.selfId, this.wallNow(), this.roomRoundNumber) : this.state.room,
      ...this.closedHostTransferFields(),
    };
    this.transferHostDeadlineMono = null;

    if (full.phase === 'ended' || full.result) {
      if (full.result) {
        this.endRound(full.result, now);
      } else {
        this.pendingEnded = true;
        this.state = { ...this.state, phase: 'playing', result: null };
        this.resultView = null;
        this.stopSampling(now);
        this.transport.send({ type: 'getResult', roomId: this.view.roomId, matchId: this.view.matchId });
        this.emit();
      }
      this.updateInputActivity(now);
      return;
    }

    this.state = { ...this.state, phase: 'playing', result: null };
    this.resultView = null;
    this.rematchPending = false;
    this.emit();
    if (isNewMatch) this.options.onRoundStart?.(this.roundInfo());
    this.updateInputActivity(now);
  }

  private handleDelta(delta: DeltaMessage, now: number): void {
    if (delta.protocolVersion !== PROTOCOL_VERSION) {
      this.fatalProtocol();
      return;
    }
    const view = this.view;
    if (!view) {
      if (!this.reconnectActive && this.pendingEnded) this.requestFull(now);
      return;
    }
    if (this.reconnectActive) return; // wait for the replacement full snapshot
    if (delta.roomId !== view.roomId || delta.matchId !== view.matchId) return; // old room / old round
    if (delta.tick <= view.tick) return; // duplicate / stale delta
    if (this.state.phase === 'result') return;

    const prevView = view;
    const res = applyDelta(view, delta);
    if (!res.ok) {
      if (res.reason === 'BASE_MISMATCH') {
        this.requestFull(now);
      }
      return;
    }

    this.view = res.view;
    if (this.partyResumeExpectedTick !== null && res.view.tick > this.partyResumeExpectedTick) {
      this.partyResumeExpectedTick = null;
    }
    this.feedTracksOnDelta(prevView, delta, now);

    if (res.events.length > 0) {
      const mapped = mapNetEvents(res.events, this.selfId);
      for (const ev of mapped.simEvents) this.pendingSimEvents.push(ev);
      for (const ev of mapped.rawEvents) this.pendingRawEvents.push(ev);
    }

    this.reconcilePredictor(undefined, false);

    if (delta.result) {
      this.endRound(delta.result, now);
    } else if (res.view.result) {
      this.endRound(res.view.result, now);
    } else if (res.view.phase === 'ended') {
      if (!this.pendingEnded) {
        this.pendingEnded = true;
        this.stopSampling(now);
        this.transport.send({ type: 'getResult', roomId: res.view.roomId, matchId: res.view.matchId });
        this.emit();
      }
    }
    this.updateInputActivity(now);
  }

  private handleResult(msg: ResultMessage, now: number): void {
    if (msg.protocolVersion !== PROTOCOL_VERSION) {
      this.fatalProtocol();
      return;
    }
    const result = msg.result;
    if (!result) return;
    if (this.view) {
      if (msg.roomId !== this.view.roomId || result.matchId !== this.view.matchId) return;
    } else if (this.credential) {
      if (msg.roomId !== this.credential.roomId || result.matchId !== this.credential.matchId) return;
    } else if (this.state.phase !== 'result') {
      return;
    }
    this.endRound(result, now);
  }

  private handleLeft(msg: LeftMessage, _now: number): void {
    if (msg.protocolVersion !== PROTOCOL_VERSION) {
      this.fatalProtocol();
      return;
    }
    const current = this.view?.roomId ?? this.credential?.roomId ?? this.room?.roomId ?? this.lastRoomId;
    if (current && msg.roomId !== current) return;
    this.resetToEntry(null);
  }

  private handleError(msg: ErrorMessage, _now: number): void {
    const text = errorTextFromServer(msg.code, msg.message);

    if (this.reconnectActive) {
      const looksTerminal =
        isTerminalReconnectError(msg.code) ||
        msg.requestType === 'reconnect' ||
        /结束|失效|过期|不存在|接管|拒绝|关闭/.test(text);
      if (looksTerminal) {
        this.failReconnect(text);
      } else {
        this.state = { ...this.state, error: text };
        this.emit();
      }
      return;
    }

    if (this.pendingPurpose === 'entry' || (this.state.busy && this.state.phase === 'entry')) {
      this.transport.close();
      this.clearEntryAttempt();
      this.state = { ...this.state, busy: false, connection: 'idle', error: text, rttMs: null };
      this.stopTickerIfIdle();
      this.emit();
      return;
    }

    const closedCodes = ['ROOM_CLOSED', 'ROOM_ENDED', 'ROOM_NOT_FOUND', 'KICKED', 'REMOVED', 'LEFT'];
    if (msg.code && closedCodes.includes(msg.code)) {
      this.resetToEntry(text);
      return;
    }

    const transferError = msg.requestType === 'transferHost' || (!msg.requestType && this.state.transferHostSubmitting);
    if (
      transferError &&
      (msg.requestType === 'transferHost' ||
        this.state.transferHostOpen ||
        this.state.transferHostTargetId !== null ||
        this.state.transferHostSubmitting)
    ) {
      this.transferHostDeadlineMono = null;
      let next: LobbyViewState = { ...this.state, error: text, transferHostSubmitting: false };
      if (
        !this.canHostTransferNow(this.room) ||
        msg.code === 'NOT_HOST' ||
        msg.code === 'FORBIDDEN' ||
        msg.code === 'ROOM_MISMATCH' ||
        msg.code === 'BAD_PHASE' ||
        msg.code === 'NOT_IN_ROOM'
      ) {
        next = { ...next, ...this.closedHostTransferFields() };
      } else if (msg.code === 'BAD_MESSAGE' || (msg.code && /TARGET|OFFLINE|NOT_FOUND|INVALID/.test(msg.code))) {
        next = { ...next, transferHostTargetId: null };
      }
      this.state = next;
      this.emit();
      return;
    }

    if (this.rematchPending) {
      this.rematchPending = false;
      if (this.resultView) this.resultView = { ...this.resultView, rematchPending: false };
      this.state = { ...this.state, result: this.resultView };
    }
    // The server reports a failed match setup as error(START_FAILED) followed immediately by
    // roomState(lobby, nobody ready). The async layout worker can fail AFTER roomState(countdown)
    // was broadcast, so the error may arrive while the client is in countdown too. Remember the
    // reason in both phases so the following lobby snapshot (and the countdown→lobby reset) cannot
    // wipe it; it stays until the local user interacts again, a new start succeeds, or the
    // room/round changes.
    const currentRoomId = this.room?.roomId ?? this.credential?.roomId ?? this.lastRoomId;
    const sameRoom = !msg.roomId || !currentRoomId || msg.roomId === currentRoomId;
    if (
      msg.code === 'START_FAILED' &&
      sameRoom &&
      (this.state.phase === 'lobby' || this.state.phase === 'countdown')
    ) {
      this.lobbyFailure = text;
    }
    this.state = { ...this.state, error: text };
    this.emit();
  }

  // -------------------------------------------------------------------------
  // Round lifecycle
  // -------------------------------------------------------------------------

  private roundInfo(): OnlineRoundInfo {
    const view = this.view!;
    return {
      roomId: view.roomId,
      matchId: view.matchId,
      roundNumber: this.roomRoundNumber,
      selfId: view.you.playerId,
      selfSeat: view.seats.find((s) => s.playerId === view.you.playerId)?.seat ?? null,
      map: mapInfoFromLayout(view.layout),
      seats: seatInfos(view),
    };
  }

  private resetRoundState(): void {
    this.lobbyFailure = null;
    this.clearPartyState();
    this.view = null;
    this.resultView = null;
    this.rematchPending = false;
    this.spectator = false;
    this.pendingEnded = false;
    this.pendingSimEvents = [];
    this.pendingRawEvents = [];
    this.holeTracks.clear();
    this.entityTracks.clear();
    this.pedTracks.clear();
    this.routeEntityIds.clear();
    this.predictor.reset();
    this.scheduler.deactivate();
    this.scheduler.resetSequence();
    this.inputRaw = { x: 0, z: 0 };
    this.fullRequestAt = -Infinity;
  }

  private endRound(result: MatchResult, now: number): void {
    const view = this.view;
    if (view && (result.matchId !== view.matchId || result.roomId !== view.roomId)) return;
    if (!view && this.credential && (result.matchId !== this.credential.matchId || result.roomId !== this.credential.roomId)) return;

    const roomCode = this.room?.roomId ?? view?.roomId ?? this.credential?.roomId ?? result.roomId;
    const selfPlayerId = view?.you.playerId ?? this.selfId ?? this.credential?.playerId ?? null;

    if (this.state.phase === 'result' && this.resultView?.roundId === result.matchId) {
      // Duplicate / refreshed result (e.g. ResultMessage after delta.result, or reconnect to an ended match).
      this.resultView = resultViewFromMatchResult(roomCode, result, selfPlayerId, this.rematchPending);
      this.state = { ...this.state, result: this.resultView, error: null };
      this.emit();
      return;
    }

    this.pendingEnded = false;
    this.transferHostDeadlineMono = null;
    this.stopSampling(now);
    this.clearPartyState(now);
    if (view && (view.phase !== 'ended' || view.result === null)) {
      this.view = { ...view, phase: 'ended', result };
    }
    this.rematchPending = false;
    this.resultView = resultViewFromMatchResult(roomCode, result, selfPlayerId, false);
    this.state = {
      ...this.state,
      phase: 'result',
      result: this.resultView,
      error: null,
      ...this.closedHostTransferFields(),
    };
    this.emit();
    this.options.onRoundEnd?.(this.resultView);
  }

  // -------------------------------------------------------------------------
  // Prediction / interpolation plumbing
  // -------------------------------------------------------------------------

  private reconcilePredictor(ackOverride: number | undefined, snap: boolean): void {
    const view = this.view;
    if (!view) return;
    const h = view.holes[view.you.playerId];
    if (!h) return;
    const prev = this.predictor.authoritative;
    const prevAck = prev && prev.roundId === view.matchId ? prev.ackSeq : 0;
    const mapAck = view.acks[view.you.playerId];
    const ackSeq =
      typeof ackOverride === 'number' && Number.isFinite(ackOverride)
        ? ackOverride
        : ackOverride === undefined && typeof mapAck === 'number' && Number.isFinite(mapAck)
          ? mapAck
          : prevAck;
    const modifiers = this.selfPenaltyModifiers();
    const auth: AuthoritativeMotion = {
      roundId: view.matchId,
      tick: view.tick,
      ackSeq,
      x: h.x,
      z: h.z,
      vx: h.vx,
      vz: h.vz,
      r: h.r,
      boostActive: view.tick + 1 < h.boostUntil,
      alive: h.alive,
      // Spectators have no local control: follow the authoritative AI seat directly.
      snap: snap || this.spectator,
      rooted: modifiers.rooted,
      speedFactor: modifiers.speedFactor,
    };
    this.predictor.reconcile(auth);
  }

  private seedTracksFromView(now: number): void {
    const view = this.view;
    if (!view) return;
    for (const seat of view.seats) {
      if (seat.playerId === view.you.playerId) continue;
      const h = view.holes[seat.playerId];
      if (!h) continue;
      const track = new PoseTrack();
      track.push({ at: now, tick: view.tick, x: h.x, z: h.z, present: true });
      this.holeTracks.set(seat.playerId, track);
    }
  }

  private feedTracksOnDelta(prevView: MatchView, delta: DeltaMessage, now: number): void {
    const newView = this.view;
    if (!newView) return;
    const localId = newView.you.playerId;
    for (const holeDelta of delta.holes) {
      if (holeDelta.id === localId) continue;
      // Deltas carry only changed dynamic fields; the merged authoritative hole lives in newView.
      const merged = newView.holes[holeDelta.id];
      if (!merged) continue;
      const prev = prevView.holes[holeDelta.id];
      if (prev !== undefined && !prev.alive && merged.alive) {
        // Revived remote hole: never sweep from the old life's position. Start a fresh track
        // whose first sample is this authoritative frame, so it is visible immediately at the
        // new coordinates even inside the interpolation delay window; later deltas interpolate.
        const fresh = new PoseTrack();
        fresh.push({ at: now, tick: delta.tick, x: merged.x, z: merged.z, present: true });
        this.holeTracks.set(holeDelta.id, fresh);
        continue;
      }
      let track = this.holeTracks.get(holeDelta.id);
      if (!track) {
        track = new PoseTrack();
        this.holeTracks.set(holeDelta.id, track);
        if (prev) track.push({ at: this.lastWorldAt, tick: prevView.tick, x: prev.x, z: prev.z, present: true });
      }
      track.push({ at: now, tick: delta.tick, x: merged.x, z: merged.z, present: true });
    }
    for (const e of delta.entities) {
      const prev = prevView.entities[e.id];
      const next = newView.entities[e.id];
      if (!next) continue;
      // Entities that (re)appear (gold crates spawning on frame 1800, respawned pedestrians/cars, …)
      // must show at their authoritative position immediately on that frame; do not hold a previous
      // "absent" sample for the 100 ms interpolation delay. Later deltas interpolate normally.
      // Pedestrian state is taken from the RAW delta entry only, never from the merged `next`
      // entity: shared applyDelta keeps old ped fields on inactive entities, and a respawn delta
      // must start from its own fresh walk state instead of inheriting the previous life.
      const samplePed = pedVisualFromNetEntity(e);
      if (prev !== undefined && !prev.active && next.active) {
        const fresh = new PoseTrack({ snapDistance: 3.5 });
        fresh.push({ at: now, tick: delta.tick, x: next.x, z: next.z, rot: next.rotY, dist: next.dist ?? 0, present: true });
        this.entityTracks.set(e.id, fresh);
        this.pedTracks.set(e.id, [{ at: now, tick: delta.tick, ped: samplePed }]);
        continue;
      }
      let track = this.entityTracks.get(e.id);
      if (!track) {
        track = new PoseTrack({ snapDistance: 3.5 });
        this.entityTracks.set(e.id, track);
        const pedSamples: PedTrackSample[] = [];
        // Seed with the previous pose/state only for entities that were already visible (smooth movement).
        if (prev && prev.active) {
          track.push({ at: this.lastWorldAt, tick: prevView.tick, x: prev.x, z: prev.z, rot: prev.rotY, dist: prev.dist ?? 0, present: true });
          pedSamples.push({ at: this.lastWorldAt, tick: prevView.tick, ped: pedVisualFromNetEntity(prev) });
        }
        pedSamples.push({ at: now, tick: delta.tick, ped: samplePed });
        this.pedTracks.set(e.id, pedSamples.slice(-PED_TRACK_MAX_SAMPLES));
      } else {
        const pedSamples = this.pedTracks.get(e.id) ?? [];
        pedSamples.push({ at: now, tick: delta.tick, ped: samplePed });
        while (pedSamples.length > PED_TRACK_MAX_SAMPLES) pedSamples.shift();
        this.pedTracks.set(e.id, pedSamples);
      }
      track.push({ at: now, tick: delta.tick, x: next.x, z: next.z, rot: next.rotY, dist: next.dist ?? 0, present: next.active });
    }
    this.lastWorldAt = now;
  }

  private requestFull(now: number): void {
    const view = this.view;
    if (!view) return;
    if (now - this.fullRequestAt < FULL_REQUEST_THROTTLE_MS) return;
    this.fullRequestAt = now;
    this.transport.send({ type: 'requestFull', roomId: view.roomId, matchId: view.matchId });
  }

  // -------------------------------------------------------------------------
  // Input
  // -------------------------------------------------------------------------

  private sendInput(input: MoveInput, now: number): boolean {
    if (this.partyFrozen) return false;
    const view = this.view;
    if (!view) return false;
    const msg: InputMessage = {
      type: 'input',
      roomId: view.roomId,
      matchId: view.matchId,
      seq: input.seq,
      moveX: input.moveX,
      moveZ: input.moveZ,
    };
    if (!this.transport.send(msg)) return false;
    this.predictor.pushSample(input, now);
    return true;
  }

  private stopSampling(now: number): void {
    if (this.scheduler.isActive) {
      if (this.partyFrozen) {
        // Paused minigame: drop the scheduler silently; no movement input may be sent before resume.
        this.scheduler.deactivate();
      } else {
        const msg = this.scheduler.stop(now);
        if (msg) this.sendInput(msg.input, now);
      }
    }
    this.predictor.setCurrentInput(0, 0);
  }

  private updateInputActivity(now: number): void {
    const view = this.view;
    const local = view ? view.holes[view.you.playerId] : null;
    const desired =
      this.state.phase === 'playing' &&
      view !== null &&
      view.phase === 'playing' &&
      !this.pendingEnded &&
      !this.partyFrozen &&
      this.state.connection === 'connected' &&
      !this.reconnectActive &&
      !this.spectator &&
      this.inputEnabled &&
      this.pageActive &&
      local !== null &&
      local.alive;
    if (desired) {
      if (!this.scheduler.isActive) {
        this.scheduler.activate(now);
        const n = normalizeMove(this.inputRaw.x, this.inputRaw.z);
        this.predictor.setCurrentInput(n.x, n.z);
      }
    } else if (this.scheduler.isActive) {
      this.stopSampling(now);
    } else {
      this.predictor.setCurrentInput(0, 0);
    }
  }

  // -------------------------------------------------------------------------
  // Reconnect loop
  // -------------------------------------------------------------------------

  private beginReconnect(now: number): void {
    if (this.reconnectActive) return;
    this.reconnectActive = true;
    const credential = this.credential;
    const windowMs = credential ? this.reconnectWindowMsFor(credential) : RECONNECT_GRACE_MS;
    this.reconnectDeadlineMono = now + windowMs;
    this.reconnectNextAttemptAt = now;
    this.reconnectAttempt = 0;
    this.awaitingReconnectFullSince = -1;
    this.pendingCommand = null;
    this.pendingPurpose = null;
    this.pendingEnded = false;
    this.stopSampling(now);
    this.clearPartyState(now);
    this.scheduler.deactivate();
    this.inputRaw = { x: 0, z: 0 };
    this.state = {
      ...this.state,
      connection: 'reconnecting',
      busy: false,
      error: null,
      rttMs: null,
      reconnectAttempt: 0,
      reconnectDeadlineAt: this.wallNow() + windowMs,
      reconnectWindowMs: windowMs,
      ...this.closedHostTransferFields(),
    };
    this.startTicker();
    this.emit();
  }

  private attemptReconnect(now: number): void {
    if (!this.reconnectActive || !this.credential) return;
    if (now >= this.reconnectDeadlineMono) {
      this.failReconnect(this.reconnectTimeoutMessage());
      return;
    }
    this.reconnectAttempt += 1;
    this.awaitingReconnectFullSince = -1;
    this.pendingCommand = null;
    this.pendingPurpose = 'reconnect';
    this.state = {
      ...this.state,
      connection: 'reconnecting',
      rttMs: null,
      reconnectAttempt: this.reconnectAttempt,
      reconnectDeadlineAt: this.wallNow() + Math.max(0, this.reconnectDeadlineMono - now),
      reconnectWindowMs: this.state.reconnectWindowMs ?? RECONNECT_GRACE_MS,
    };
    this.startTicker();
    this.emit();
    this.transport.connect();
  }

  private scheduleNextReconnect(now: number): void {
    this.awaitingReconnectFullSince = -1;
    if (this.state.rttMs !== null) {
      this.state = { ...this.state, rttMs: null };
      this.emit();
    }
    const base = Math.min(2000, 250 * Math.pow(2, Math.max(0, this.reconnectAttempt - 1)));
    this.reconnectCounter += 1;
    const jitter = (this.reconnectCounter * 37) % 120;
    this.reconnectNextAttemptAt = now + base + jitter;
  }

  private clearReconnectLoop(): void {
    this.reconnectActive = false;
    this.awaitingReconnectFullSince = -1;
    this.pendingPurpose = null;
    this.reconnectAttempt = 0;
    this.state = { ...this.state, reconnectAttempt: 0, reconnectDeadlineAt: null, reconnectWindowMs: null };
  }

  private reconnectTimeoutMessage(): string {
    return this.credential?.lobby ? '重连超时，已退出房间' : '重连超时，已退出对局';
  }

  private failReconnect(message: string): void {
    this.resetToEntry(message);
  }

  private clearCredential(): void {
    this.credential = null;
    this.store.clear();
  }

  private resetToEntry(error: string | null): void {
    this.transport.close();
    this.clearReconnectLoop();
    this.clearEntryAttempt();
    this.clearCredential();
    this.lobbyReconnectSupported = false;
    this.lobbyFailure = null;
    this.transferHostDeadlineMono = null;
    this.room = null;
    this.lastRoomId = null;
    this.selfId = null;
    this.roomRoundNumber = 0;
    this.lastFullMatchId = null;
    this.resetRoundState();
    this.scheduler.deactivate();
    this.inputRaw = { x: 0, z: 0 };
    this.state = {
      ...createInitialLobbyState(this.state.profile),
      error,
      connection: 'idle',
    };
    this.stopTickerIfIdle();
    this.emit();
  }

  // -------------------------------------------------------------------------
  // Page lifecycle: stop local input immediately on blur / hidden tab
  // -------------------------------------------------------------------------

  private bindPageEvents(): void {
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('blur', this.handlePageBlur);
      window.addEventListener('focus', this.handlePageFocus);
      window.addEventListener('online', this.handlePageOnline);
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', this.handleVisibilityChange);
      if (typeof document.hidden === 'boolean') this.pageActive = !document.hidden;
    }
  }

  private unbindPageEvents(): void {
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('blur', this.handlePageBlur);
      window.removeEventListener('focus', this.handlePageFocus);
      window.removeEventListener('online', this.handlePageOnline);
    }
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    }
  }

  private handlePageBlur = (): void => {
    this.pageActive = false;
    this.inputRaw = { x: 0, z: 0 };
    if (this.state.phase === 'playing' || this.state.phase === 'result') this.stopSampling(this.now());
  };

  private resumeFromForeground(now: number): void {
    if (this.transport.isOpen) {
      this.transport.resumeHeartbeat(now);
    } else if (
      !this.transport.isConnecting &&
      !this.reconnectActive &&
      this.credential &&
      (this.state.phase === 'lobby' ||
        this.state.phase === 'countdown' ||
        this.state.phase === 'playing' ||
        this.state.phase === 'result')
    ) {
      // Socket was torn down while the tab was hidden without delivering onclose yet.
      this.beginReconnect(now);
    }
    if (this.reconnectActive) this.reconnectNextAttemptAt = now;
    this.updateInputActivity(now);
  }

  private handlePageFocus = (): void => {
    const hidden = typeof document !== 'undefined' && document.hidden === true;
    if (hidden) return;
    this.pageActive = true;
    this.resumeFromForeground(this.now());
  };

  private handlePageOnline = (): void => {
    const hidden = typeof document !== 'undefined' && document.hidden === true;
    const now = this.now();
    if (hidden) {
      if (this.reconnectActive) this.reconnectNextAttemptAt = now;
      return;
    }
    this.pageActive = true;
    this.resumeFromForeground(now);
  };

  private handleVisibilityChange = (): void => {
    const hidden = typeof document !== 'undefined' && document.hidden === true;
    const now = this.now();
    if (hidden) {
      this.pageActive = false;
      this.inputRaw = { x: 0, z: 0 };
      if (this.state.phase === 'playing' || this.state.phase === 'result') this.stopSampling(now);
    } else {
      this.pageActive = true;
      this.resumeFromForeground(now);
    }
  };

  // -------------------------------------------------------------------------
  // Timer & state emission
  // -------------------------------------------------------------------------

  private emit(): void {
    if (this.destroyed) return;
    this.state = { ...this.state };
    for (const listener of [...this.listeners]) listener(this.state);
    if (this.state.phase !== this.lastNotifiedPhase) {
      this.lastNotifiedPhase = this.state.phase;
      this.options.onPhaseChange?.(this.state.phase, this.resultView);
    }
  }

  private hasActivity(): boolean {
    if (this.reconnectActive || this.state.busy) return true;
    if (this.transport.isOpen || this.transport.isConnecting) return true;
    return this.state.phase === 'lobby' || this.state.phase === 'countdown' || this.state.phase === 'playing' || this.state.phase === 'result';
  }

  private startTicker(): void {
    if (this.ticker !== null || this.options.autoTick === false) return;
    if (typeof setInterval !== 'function') return;
    const interval = Math.max(10, this.options.tickIntervalMs ?? 25);
    this.ticker = setInterval(() => {
      if (this.destroyed) return;
      this.tick(this.now());
    }, interval);
  }

  private stopTicker(): void {
    if (this.ticker !== null) {
      clearInterval(this.ticker);
      this.ticker = null;
    }
  }

  private stopTickerIfIdle(): void {
    if (!this.hasActivity()) this.stopTicker();
  }
}

// Re-export a few constants/types for main-flow convenience.
export { FRAME_COUNT, MAX_MATCH_SEATS, TICK_MS, buildResultView };
export type { ConnectionState, OnlineResultView, RoomView, SimState };
