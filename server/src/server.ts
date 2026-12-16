// 联机服务端：HTTP 静态资源 + /healthz + 同源 /ws 的权威房间服务器。

import http from 'node:http';
import { PartyDirector } from './party';
import crypto from 'node:crypto';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import {
  AI_ROSTER,
  COUNTDOWN_MS,
  FRAME_COUNT,
  LOBBY_RECONNECT_CAPABILITY,
  MAX_MATCH_SEATS,
  MAX_ROOM_HUMANS,
  MIN_ROOM_HUMANS,
  NET_RULES,
  PLAYER_COLORS,
  PROTOCOL_VERSION,
  TICK_MS,
  type ClientMessage,
  type ColorTheme,
  type CreateRoomMessage,
  type DeltaMessage,
  type ErrorMessage,
  type FullSnapshot,
  type InputMessage,
  type JoinRoomMessage,
  type LeaveMessage,
  type MatchResult,
  type MatchSeatInfo,
  type ReadyMessage,
  type ReconnectMessage,
  type RematchMessage,
  type ResultMessage,
  type RoomMember,
  type RoomPhase,
  type RoomState,
  type RoundLayout,
  type ServerMessage,
  type SetAiFillMessage,
  type StartMessage,
  type TransferHostMessage,
  type WelcomeMessage,
} from '../../shared/protocol';
import { systemClock, type Clock } from './clock';
import { loadConfigFromEnv, type ServerConfig } from './config';
import { BalanceStore } from './balanceStore';
import { BalanceRecorder } from './balanceRecord';
import { mulberry32 } from './layout';
import { Match, type MatchSeatConfig, type StepOutput } from './match';
import { serveStatic } from './static';
import { LayoutPrepPool, validatePreparedLayout, type LayoutPrepHandle } from './layoutWorkerHost';

export interface HumanMember {
  playerId: string;
  name: string;
  colorId: string;
  colorA: string;
  colorB: string;
  colorC: string;
  reconnectToken: string;
  joinSeq: number;
  conn: ClientConnection | null;
  /** 连接绑定代次：每次绑定/重连新连接递增；连接关闭不变，用于拒绝被接管后的旧连接离开请求。 */
  connEpoch: number;
  seatIndex: number | null;
  ready: boolean;
  offlineSinceMs: number | null;
  /** 客户端声明支持大厅/倒计时席位恢复（旧客户端为 false，保持掉线即释放）。 */
  lobbyResume: boolean;
}

export interface ClientConnection {
  id: number;
  ws: WebSocket;
  alive: boolean;
  closed: boolean;
  room: Room | null;
  playerId: string | null;
  spectator: boolean;
  pendingInputs: InputMessage[];
  lastSeq: number;
  msgBucket: { tokens: number; at: number };
  inputBucket: { tokens: number; at: number };
  needsFull: boolean;
  needsParty?: boolean;
  sentFullTick: number | null;
  bytesSent: number;
  messagesSent: number;
  /** 刚发送的大 full 造成的超软积压允许排空到的缓冲上限；0 表示无宽限（硬阈值仍最优先）。 */
  fullDrainCeiling: number;
  /** 大 full 排空宽限截止的单调时钟毫秒；到期后软阈值重新严格生效。 */
  fullDrainUntilMs: number;
}

interface EncodedDelta {
  payload: string;
  bytes: number;
}

export type FrameControl =
  | { kind: 'reconnect'; conn: ClientConnection; msg: ReconnectMessage }
  | {
      kind: 'leave';
      conn: ClientConnection;
      msg: LeaveMessage;
      /** 受理时绑定的已验证成员身份/席位/连接代次，防止关闭后被当作丢弃或被重连接管误伤。 */
      member: HumanMember;
      playerId: string;
      seatIndex: number | null;
      connEpoch: number;
      matchId: string | null;
    };

export interface LayoutPrepJob {
  id: number;
  room: Room;
  seed: number;
  cancelled: boolean;
  settled: boolean;
  layout: RoundLayout | null;
  handle: LayoutPrepHandle | null;
}

export interface Room {
  code: string;
  phase: RoomPhase;
  hostId: string | null;
  aiFill: boolean;
  humans: HumanMember[];
  match: Match | null;
  party?: PartyDirector;
  lastResult: MatchResult | null;
  /** 最近几局冻结结算（按 matchId），用于旧局 getResult 幂等；有界 */
  resultHistory: Map<string, MatchResult>;
  joinCounter: number;
  roundCounter: number;
  prevSeed: number | null;
  timer: unknown | null;
  countdownEndsAt: number;
  matchStartAt: number;
  lastBroadcastTick: number;
  /** 当前倒计时期间的地图准备任务；取消/离房/重开/删除时清空并使回调失效。 */
  layoutJob: LayoutPrepJob | null;
  /** 倒计时是否已到点（若地图尚未备好则到点后等待准备完成立即开局）。 */
  countdownElapsed: boolean;
  frameControls: FrameControl[];
  pendingDisconnects: number[];
  acks: Record<string, number>;
  createdAtMs: number;
  lastActivityMs: number;
  endedAtMs: number | null;
  endedOfflineSinceMs: number | null;
  deleted: boolean;
  /** 当前进行中多人局的平衡采集器；lobby/ending/已记录或关闭记录时为 null。 */
  balance: BalanceRecorder | null;
}

export interface GameServerOptions {
  config?: ServerConfig;
  clock?: Clock;
  random?: () => number;
  randomBytes?: (n: number) => Buffer;
  layoutFactory?: (seed: number) => RoundLayout;
}

export interface ListenInfo {
  port: number;
  host: string;
}

const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_LENGTH = 6;

/** 慢客户端背压决策（纯函数便于测试）：send=正常发差量；skip=跳过并标记待全量；terminate=断开。 */
export function decideBackpressure(
  bufferedAmount: number,
  softBytes: number,
  hardBytes: number,
): 'send' | 'skip' | 'terminate' {
  if (bufferedAmount > hardBytes) return 'terminate';
  if (bufferedAmount > softBytes) return 'skip';
  return 'send';
}

/** 刚发送的大 full 越过软阈值后的有界排空宽限：额外余量上限与最长有效时间。 */
const FULL_DRAIN_HEADROOM_BYTES = 64 * 1024;
const FULL_DRAIN_GRACE_MS = 3000;

function sanitizeName(raw: unknown, maxLength: number): string | null {
  if (typeof raw !== 'string') return null;
  // 移除无显示字符（保留 emoji 所需的 ZWJ U+200D），逐字保留可见 emoji 序列。
  let cleaned = raw
    .replace(/[\u00ad\u180e\u200b\u200c\u2060-\u2064\ufeff]/g, '')
    .replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u009f]/g, '');
  // 空白（含换行/制表/全角空格）统一折叠为单个空格并去首尾，与客户端清洗一致。
  cleaned = cleaned.replace(/\s+/g, ' ').trim();
  if (cleaned.length === 0) return null;
  const chars = Array.from(cleaned);
  const display = chars.length > maxLength ? chars.slice(0, maxLength).join('') : cleaned;
  if (nicknameKey(display).length === 0) return null;
  return display;
}

/** 房间内昵称查重键：以实际展示名为准，忽略首尾空白、大小写与全半角兼容差异，
 * 并移除 Unicode 默认可忽略字符（ZWJ/ZWNJ、变体选择符、方向控制等不可见字符），
 * 防止夹入不可见字符绕过重名检查；展示名本身仍保留正常 emoji ZWJ 组合。 */
export function nicknameKey(name: string): string {
  return name
    .normalize('NFKC')
    .replace(/\p{Default_Ignorable_Code_Point}/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export const NAME_TAKEN_MESSAGE = '昵称已被占用，请换一个';

function normalizeCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const code = raw.trim().toUpperCase();
  return /^[A-Z0-9]{6}$/.test(code) ? code : null;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function requestsLobbyReconnect(capabilities: unknown): boolean {
  return Array.isArray(capabilities) && capabilities.includes(LOBBY_RECONNECT_CAPABILITY);
}

export class GameServer {
  readonly config: ServerConfig;
  readonly clock: Clock;
  readonly rooms = new Map<string, Room>();
  readonly connections = new Set<ClientConnection>();
  readonly httpServer: http.Server;
  readonly wss: WebSocketServer;

  private readonly balanceStore: BalanceStore;
  private readonly randomFn: () => number;
  private readonly randomBytesFn: (n: number) => Buffer;
  /** 注入的同步测试布局工厂；为 null 时使用工作线程隔离准备（生产默认）。 */
  private readonly layoutFactory: ((seed: number) => RoundLayout) | null;
  private readonly layoutPool: LayoutPrepPool;
  private layoutJobSeq = 0;
  private readonly startedAtMs: number;
  private readonly identity: string;
  private connSeq = 0;
  private sweepTimer: unknown = null;
  private heartbeatTimer: unknown = null;
  private closing = false;
  private balanceWarnCount = 0;

  constructor(options: GameServerOptions = {}) {
    this.config = options.config ?? loadConfigFromEnv();
    this.balanceStore = new BalanceStore(this.config.balanceRecordDir);
    this.clock = options.clock ?? systemClock;
    this.randomFn =
      options.random ??
      (() => crypto.randomBytes(4).readUInt32BE(0) / 0x100000000);
    this.randomBytesFn = options.randomBytes ?? ((n) => crypto.randomBytes(n));
    this.layoutFactory = options.layoutFactory ?? null;
    this.layoutPool = new LayoutPrepPool();
    this.startedAtMs = this.clock.now();
    this.identity = this.randomBytesFn(8).toString('hex');

    this.httpServer = http.createServer((req, res) => this.onHttpRequest(req, res));
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: this.config.maxPayloadBytes,
      perMessageDeflate: false,
    });
    this.httpServer.on('upgrade', (req, socket, head) => this.onUpgrade(req, socket, head));
    this.wss.on('connection', (ws) => this.onConnection(ws));

    this.scheduleSweep();
    this.scheduleHeartbeat();
  }

  // -------------------------------------------------------------------------
  // HTTP / 生命周期
  // -------------------------------------------------------------------------

  private onHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    let pathname = '/';
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      res.writeHead(400);
      res.end('bad request');
      return;
    }
    if (pathname === '/healthz') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD' });
        res.end();
        return;
      }
      const phases = { lobby: 0, countdown: 0, playing: 0, ended: 0 };
      for (const r of this.rooms.values()) phases[r.phase] += 1;
      const body = JSON.stringify({
        ok: true,
        service: 'black-hole-multiplayer',
        protocolVersion: PROTOCOL_VERSION,
        rooms: this.rooms.size,
        roomsByPhase: phases,
        connections: this.connections.size,
        uptimeSec: Math.max(0, Math.round((this.clock.now() - this.startedAtMs) / 1000)),
      });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
      });
      if (req.method === 'HEAD') res.end();
      else res.end(body);
      return;
    }
    serveStatic(req, res, this.config.distDir);
  }

  private onUpgrade(req: http.IncomingMessage, socket: import('node:stream').Duplex, head: Buffer): void {
    let pathname = '';
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (this.closing || this.connections.size >= this.config.maxConnections) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.wss.emit('connection', ws, req));
  }

  listen(port = this.config.port, host = this.config.host): Promise<ListenInfo> {
    return new Promise((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      this.httpServer.once('error', onError);
      this.httpServer.listen(port, host, () => {
        this.httpServer.off('error', onError);
        const addr = this.httpServer.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : port;
        resolve({ port: actualPort, host });
      });
    });
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    if (this.sweepTimer !== null) this.clock.clearTimeout(this.sweepTimer);
    if (this.heartbeatTimer !== null) this.clock.clearTimeout(this.heartbeatTimer);
    this.sweepTimer = null;
    this.heartbeatTimer = null;
    for (const room of this.rooms.values()) {
      this.finishBalance(room, 'shutdown');
      room.deleted = true;
      this.cancelLayoutJob(room);
      this.clearRoomTimer(room);
    }
    this.rooms.clear();
    for (const conn of this.connections) {
      conn.closed = true;
      try {
        conn.ws.terminate();
      } catch {
        /* ignore */
      }
    }
    this.connections.clear();
    await new Promise<void>((resolve) => {
      this.wss.close(() => resolve());
    });
    await new Promise<void>((resolve) => {
      try {
        this.httpServer.close(() => resolve());
        this.httpServer.closeAllConnections?.();
      } catch {
        resolve();
      }
    });
    await this.layoutPool.close();
    try {
      await this.balanceStore.close();
    } catch {
      this.warnBalance('store-close');
    }
  }

  getRoom(code: string): Room | undefined {
    return this.rooms.get(code.toUpperCase());
  }

  // -------------------------------------------------------------------------
  // 心跳与清扫
  // -------------------------------------------------------------------------

  private scheduleHeartbeat(): void {
    const interval = this.config.heartbeatIntervalMs;
    if (interval <= 0) return;
    const tick = () => {
      this.heartbeatTimer = null;
      if (this.closing) return;
      for (const conn of this.connections) {
        if (conn.closed) continue;
        if (!conn.alive) {
          try {
            conn.ws.terminate();
          } catch {
            /* ignore */
          }
          continue;
        }
        conn.alive = false;
        try {
          conn.ws.ping();
        } catch {
          /* ignore */
        }
      }
      this.scheduleHeartbeat();
    };
    this.heartbeatTimer = this.clock.setTimeout(tick, interval);
  }

  private scheduleSweep(): void {
    const tick = () => {
      this.sweepTimer = null;
      if (this.closing) return;
      this.sweep();
      this.scheduleSweep();
    };
    this.sweepTimer = this.clock.setTimeout(tick, this.config.sweepIntervalMs);
  }

  private sweep(): void {
    const now = this.clock.now();
    for (const room of [...this.rooms.values()]) {
      if (room.deleted) continue;
      if (room.phase === 'lobby') {
        this.expireLobbyOfflineMembers(room, now);
        if (room.deleted) continue;
        if (room.humans.length === 0 || now - room.lastActivityMs > this.config.lobbyIdleTtlMs) {
          this.deleteRoom(room);
        }
      } else if (room.phase === 'ended') {
        if (room.endedAtMs !== null && now - room.endedAtMs > this.config.endedTtlMs) {
          this.deleteRoom(room);
          continue;
        }
        if (this.onlineConns(room).length === 0 && room.endedOfflineSinceMs !== null) {
          if (now - room.endedOfflineSinceMs >= this.config.reconnectGraceMs) this.deleteRoom(room);
        }
      }
    }
  }

  private touch(room: Room): void {
    room.lastActivityMs = this.clock.now();
  }

  private clearRoomTimer(room: Room): void {
    if (room.timer !== null) {
      this.clock.clearTimeout(room.timer);
      room.timer = null;
    }
  }

  /** 采集旁路告警：按服务进程限次、仅固定阶段名，不输出异常内容或任何对局/玩家信息。 */
  private warnBalance(stage: string): void {
    if (this.balanceWarnCount >= 3) return;
    this.balanceWarnCount += 1;
    console.error(`[black-hole-multiplayer] balance record failed stage=${stage}`);
  }

  private safeBalance(room: Room, fn: (rec: BalanceRecorder) => void): void {
    const rec = room.balance;
    if (!rec) return;
    try {
      fn(rec);
    } catch {
      /* 平衡采集仅旁路观察；异常不得影响对局主流程 */
      this.warnBalance('hook');
    }
  }

  private finishBalance(room: Room, reason: 'finished' | 'abandoned' | 'shutdown'): void {
    const rec = room.balance;
    if (!rec) return;
    room.balance = null;
    try {
      const record = rec.finalize(reason);
      if (record) this.balanceStore.save(record);
    } catch {
      /* 采集失败不影响对局/停服/时钟/RNG */
      this.warnBalance('finalize');
    }
  }

  private deleteRoom(room: Room): void {
    if (room.deleted) return;
    this.finishBalance(room, 'abandoned');
    room.deleted = true;
    this.cancelLayoutJob(room);
    this.clearRoomTimer(room);
    this.rooms.delete(room.code);
    const conns = new Set<ClientConnection>();
    for (const h of room.humans) if (h.conn) conns.add(h.conn);
    room.humans = [];
    room.frameControls = [];
    room.pendingDisconnects = [];
    for (const conn of conns) {
      this.detachConnection(conn);
      this.closeSocket(conn, 4004, 'room closed');
    }
  }

  // -------------------------------------------------------------------------
  // 连接与令牌桶限流
  // -------------------------------------------------------------------------

  private newConnection(ws: WebSocket): ClientConnection {
    const now = this.clock.now();
    return {
      id: ++this.connSeq,
      ws,
      alive: true,
      closed: false,
      room: null,
      playerId: null,
      spectator: false,
      pendingInputs: [],
      lastSeq: 0,
      msgBucket: { tokens: 100, at: now },
      inputBucket: { tokens: 24, at: now },
      needsFull: false,
      sentFullTick: null,
      bytesSent: 0,
      messagesSent: 0,
      fullDrainCeiling: 0,
      fullDrainUntilMs: 0,
    };
  }

  private onConnection(ws: WebSocket): void {
    const conn = this.newConnection(ws);
    this.connections.add(conn);
    ws.on('pong', () => {
      conn.alive = true;
    });
    ws.on('message', (data: RawData, isBinary: boolean) => this.onRawMessage(conn, data, isBinary));
    ws.on('close', () => this.onSocketClosed(conn));
    ws.on('error', () => {
      /* close 事件随后触发；无需额外日志 */
    });
  }

  private takeToken(bucket: { tokens: number; at: number }, ratePerSec: number, capacity: number): boolean {
    const now = this.clock.now();
    const elapsed = Math.max(0, now - bucket.at);
    bucket.tokens = Math.min(capacity, bucket.tokens + (elapsed * ratePerSec) / 1000);
    bucket.at = now;
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  private onRawMessage(conn: ClientConnection, data: RawData, isBinary: boolean): void {
    if (conn.closed || this.closing || isBinary) return;
    const text = typeof data === 'string' ? data : data.toString('utf8');
    if (text.length === 0 || text.length > this.config.maxPayloadBytes) return;
    if (!this.takeToken(conn.msgBucket, this.config.maxMessagesPerSecond, 100)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    if (!isPlainObject(parsed) || typeof parsed.type !== 'string') return;
    const msg = parsed as unknown as ClientMessage;
    switch (msg.type) {
      case 'ping':
        this.sendToConn(conn, { type: 'pong', ...(typeof (parsed as { t?: unknown }).t === 'number' ? { t: (parsed as { t: number }).t } : {}) });
        return;
      case 'partyAction': {
        const room = conn.room;
        if (!room?.party || !room.match || room.phase !== 'playing' || conn.spectator || !conn.playerId ||
            msg.roomId !== room.code || msg.matchId !== room.match.matchId || msg.protocolVersion !== PROTOCOL_VERSION ||
            !isPlainObject(parsed.action) || this.findMember(room, conn.playerId)?.conn !== conn) return;
        const now = this.clock.now();
        let penaltyOwnerSeat = -1;
        let penaltyTargetSeat = -1;
        let penaltyKind: string | null = null;
        if (room.balance && msg.action.type === 'target' && msg.action.target !== null) {
          const targetPlayerId = msg.action.target;
          try {
            const offer = room.party.view(conn.playerId, now).offer;
            if (offer) {
              const ownerSeat = room.match.seats.findIndex((s) => s.playerId === conn.playerId);
              const targetSeat = room.match.seats.findIndex((s) => s.playerId === targetPlayerId);
              if (ownerSeat >= 0 && targetSeat >= 0) {
                penaltyOwnerSeat = ownerSeat;
                penaltyTargetSeat = targetSeat;
                penaltyKind = offer.kind;
              }
            }
          } catch {
            penaltyKind = null;
            this.warnBalance('penalty-hook');
          }
        }
        if (room.party.act(conn.playerId, msg.action, now)) {
          if (penaltyKind !== null) {
            const kind = penaltyKind;
            this.safeBalance(room, (rec) => {
              rec.recordPenalty(room.match?.tick ?? 0, penaltyOwnerSeat, penaltyTargetSeat, kind);
            });
          }
          if (msg.action.type === 'answer') this.sendParty(room, conn, now);
          else this.broadcastParty(room, now);
        }
        return;
      }
      case 'input':
        this.handleInput(conn, parsed);
        return;
      case 'createRoom':
        this.handleCreateRoom(conn, msg as CreateRoomMessage);
        return;
      case 'joinRoom':
        this.handleJoinRoom(conn, msg as JoinRoomMessage);
        return;
      case 'ready':
        this.handleReady(conn, msg as ReadyMessage);
        return;
      case 'setAiFill':
        this.handleSetAiFill(conn, msg as SetAiFillMessage);
        return;
      case 'transferHost':
        this.handleTransferHost(conn, msg as TransferHostMessage);
        return;
      case 'start':
        this.handleStart(conn, msg as StartMessage);
        return;
      case 'leave':
        this.handleLeave(conn, msg as LeaveMessage);
        return;
      case 'reconnect':
        this.handleReconnect(conn, msg as ReconnectMessage);
        return;
      case 'rematch':
        this.handleRematch(conn, msg as RematchMessage);
        return;
      case 'requestFull':
        this.handleRequestFull(conn, msg as unknown as { roomId: string; matchId: string });
        return;
      case 'getResult':
        this.handleGetResult(conn, msg as unknown as { roomId: string; matchId: string });
        return;
      default:
        this.sendError(conn, 'BAD_MESSAGE', '未知消息类型');
    }
  }

  private clearFullDrainGrace(conn: ClientConnection): void {
    conn.fullDrainCeiling = 0;
    conn.fullDrainUntilMs = 0;
  }

  /** 跳过恢复等待的低水位：排空到软阈值一半后再补最新 full，避免把 full 叠在残余积压上。 */
  private fullRecoveryLowWatermark(): number {
    return Math.max(0, Math.floor(this.config.backpressureSoftBytes / 2));
  }

  /** 大 full 排空宽限的清除线：低于软阈值一段余量后才清除，避免帧差量抖动在阈值边界反复跳帧。 */
  private fullDrainClearMark(): number {
    const soft = this.config.backpressureSoftBytes;
    return Math.max(0, soft - Math.floor(soft / 8));
  }

  /** 记录刚发送的大 full：仅当发送后缓冲仍高于软阈值时开启有界排空宽限；硬阈值永不放宽。 */
  private noteFullSent(conn: ClientConnection): void {
    const soft = this.config.backpressureSoftBytes;
    const buffered = conn.ws.bufferedAmount;
    if (buffered <= soft) {
      this.clearFullDrainGrace(conn);
      return;
    }
    const hard = this.config.backpressureHardBytes;
    const headroom = Math.min(FULL_DRAIN_HEADROOM_BYTES, Math.max(0, Math.floor(soft / 4)));
    const ceiling = Math.min(hard, buffered + headroom);
    conn.fullDrainCeiling = ceiling;
    conn.fullDrainUntilMs = this.clock.now() + FULL_DRAIN_GRACE_MS;
  }

  /**
   * 逐连接背压决策：基础规则保持 decideBackpressure 的软/硬阈值；
   * 仅对刚发送的大 full 在缓冲未超过有界上限且未超时期间允许继续发送差量排空，避免
   * 「full 本身超过软阈值 → 下一帧跳过 → 排空后再补 full」的循环。跳过或到达硬阈值立即清宽限。
   */
  private connectionBackpressure(conn: ClientConnection): 'send' | 'skip' | 'terminate' {
    const buffered = conn.ws.bufferedAmount;
    const base = decideBackpressure(
      buffered,
      this.config.backpressureSoftBytes,
      this.config.backpressureHardBytes,
    );
    if (base === 'terminate') {
      this.clearFullDrainGrace(conn);
      return 'terminate';
    }
    if (base === 'send') {
      if (conn.fullDrainUntilMs !== 0 && buffered <= this.fullDrainClearMark()) {
        this.clearFullDrainGrace(conn);
      }
      return 'send';
    }
    if (
      !conn.needsFull &&
      conn.fullDrainUntilMs > 0 &&
      this.clock.now() <= conn.fullDrainUntilMs &&
      buffered <= conn.fullDrainCeiling
    ) {
      return 'send';
    }
    return 'skip';
  }

  private terminateConnection(conn: ClientConnection): void {
    this.clearFullDrainGrace(conn);
    try {
      conn.ws.terminate();
    } catch {
      /* ignore */
    }
  }

  private sendToConn(conn: ClientConnection, msg: ServerMessage): number | null {
    if (conn.closed || conn.ws.readyState !== WebSocket.OPEN) return null;
    const payload = JSON.stringify(msg);
    try {
      conn.ws.send(payload);
      const bytes = Buffer.byteLength(payload);
      conn.bytesSent += bytes;
      conn.messagesSent += 1;
      return bytes;
    } catch {
      /* close 事件会处理断线 */
      return null;
    }
  }

  /** 帧内公共差量按需编码一次并缓存文本/字节数；各连接仍独立处理关闭、发送异常与统计。 */
  private sendDeltaToConn(
    conn: ClientConnection,
    delta: DeltaMessage,
    cache: { value: EncodedDelta | null },
  ): void {
    if (conn.closed || conn.ws.readyState !== WebSocket.OPEN) return;
    if (cache.value === null) {
      const payload = JSON.stringify(delta);
      cache.value = { payload, bytes: Buffer.byteLength(payload) };
    }
    const encoded = cache.value;
    try {
      conn.ws.send(encoded.payload);
      conn.bytesSent += encoded.bytes;
      conn.messagesSent += 1;
    } catch {
      /* close 事件会处理断线 */
    }
  }

  private sendError(
    conn: ClientConnection,
    code: string,
    message: string,
    extra?: { roomId?: string; matchId?: string; requestType?: string; requestId?: string },
  ): void {
    const err: ErrorMessage = { type: 'error', code, message, ...extra };
    this.sendToConn(conn, err);
  }

  private closeSocket(conn: ClientConnection, code: number, reason: string): void {
    try {
      if (conn.ws.readyState === WebSocket.OPEN || conn.ws.readyState === WebSocket.CONNECTING) {
        conn.ws.close(code, reason);
      }
    } catch {
      /* ignore */
    }
  }

  private detachConnection(conn: ClientConnection): void {
    conn.room = null;
    conn.playerId = null;
    conn.spectator = false;
    conn.pendingInputs = [];
    conn.lastSeq = 0;
    conn.needsFull = false;
    conn.needsParty = false;
    conn.sentFullTick = null;
    this.clearFullDrainGrace(conn);
  }

  private bindConnection(conn: ClientConnection, room: Room, playerId: string): void {
    conn.room = room;
    conn.playerId = playerId;
    conn.spectator = false;
    conn.pendingInputs = [];
    conn.lastSeq = 0;
    conn.needsFull = false;
    conn.needsParty = false;
    conn.sentFullTick = null;
    this.clearFullDrainGrace(conn);
  }

  private onSocketClosed(conn: ClientConnection): void {
    if (conn.closed) return;
    conn.closed = true;
    conn.alive = false;
    this.connections.delete(conn);
    const room = conn.room;
    const playerId = conn.playerId;
    if (!room || room.deleted || !playerId) {
      this.detachConnection(conn);
      return;
    }
    const member = room.humans.find((h) => h.playerId === playerId) ?? null;
    if (!member || member.conn !== conn) {
      this.detachConnection(conn);
      return;
    }
    member.conn = null;
    this.detachConnection(conn);
    if (room.phase === 'lobby' || room.phase === 'countdown') {
      if (member.lobbyResume) this.retainLobbySeatOnDisconnect(room, member);
      else this.removeFromLobbyOnDisconnect(room, member);
    } else if (room.phase === 'playing') {
      if (member.seatIndex !== null) room.pendingDisconnects.push(member.seatIndex);
      // 房主权限即时转给最早加入的在线真人；对局中不广播，避免泄露掉线信息
      this.ensureHost(room);
    } else if (room.phase === 'ended') {
      this.ensureHost(room);
      this.syncEndedOfflineTimer(room);
    }
  }

  /** 终局：统一断线与主动离开后的无人回收计时；有人在线（含重连）则取消计时。 */
  private syncEndedOfflineTimer(room: Room): void {
    if (room.phase !== 'ended' || room.deleted) return;
    if (this.onlineConns(room).length > 0) {
      room.endedOfflineSinceMs = null;
      return;
    }
    if (room.endedOfflineSinceMs === null) room.endedOfflineSinceMs = this.clock.now();
  }

  // -------------------------------------------------------------------------
  // 成员/房主/颜色辅助
  // -------------------------------------------------------------------------

  private onlineMembers(room: Room): HumanMember[] {
    return room.humans.filter((h) => h.conn !== null && !h.conn.closed);
  }

  private onlineConns(room: Room): ClientConnection[] {
    const out: ClientConnection[] = [];
    for (const h of room.humans) if (h.conn && !h.conn.closed) out.push(h.conn);
    return out;
  }

  private ensureHost(room: Room): void {
    if (room.hostId) {
      const cur = room.humans.find((h) => h.playerId === room.hostId);
      if (cur && cur.conn && !cur.conn.closed) return;
    }
    const candidates = this.onlineMembers(room).sort((a, b) => a.joinSeq - b.joinSeq);
    room.hostId = candidates.length > 0 ? candidates[0].playerId : null;
  }

  /** 开局前移除普通成员时保留离线原房主的 3 分钟房主权限；只有房主离开/超时或 hostId 失效才转交。 */
  private ensureHostAfterLobbyRemoval(room: Room, removedPlayerId: string): void {
    if (
      room.hostId === removedPlayerId ||
      room.hostId === null ||
      !room.humans.some((h) => h.playerId === room.hostId)
    ) {
      this.ensureHost(room);
    }
  }

  private findMember(room: Room | null, playerId: string | null): HumanMember | null {
    if (!room || !playerId) return null;
    return room.humans.find((h) => h.playerId === playerId) ?? null;
  }

  private isNicknameTaken(room: Room, name: string): boolean {
    const key = nicknameKey(name);
    return room.humans.some((h) => nicknameKey(h.name) === key);
  }

  private resolveColor(requested: unknown, used: Set<string>): ColorTheme {
    if (typeof requested === 'string') {
      const q = requested.trim().toLowerCase();
      const hit = PLAYER_COLORS.find((c) => c.id === q || c.colorA.toLowerCase() === q);
      if (hit && !used.has(hit.id)) return hit;
    }
    const free = PLAYER_COLORS.find((c) => !used.has(c.id));
    return free ?? PLAYER_COLORS[0];
  }

  private makePlayerId(room: Room): string {
    const used = new Set(room.humans.map((h) => h.playerId));
    for (let i = 0; i < 20; i++) {
      const id = `p${(room.joinCounter + 1).toString(36)}${this.randomBytesFn(2).toString('hex')}`;
      if (!used.has(id)) return id;
    }
    return `p${room.joinCounter + 1}_${this.randomBytesFn(4).toString('hex')}`;
  }

  private addHuman(room: Room, name: string, requestedColor: unknown, lobbyResume = false): HumanMember {
    const used = new Set(room.humans.map((h) => h.colorId));
    const theme = this.resolveColor(requestedColor, used);
    const member: HumanMember = {
      playerId: this.makePlayerId(room),
      name,
      colorId: theme.id,
      colorA: theme.colorA,
      colorB: theme.colorB,
      colorC: theme.colorC,
      reconnectToken: this.randomBytesFn(16).toString('hex'),
      joinSeq: ++room.joinCounter,
      conn: null,
      connEpoch: 0,
      seatIndex: null,
      ready: false,
      offlineSinceMs: null,
      lobbyResume,
    };
    room.humans.push(member);
    room.hostId = room.hostId ?? member.playerId;
    return member;
  }

  private buildRoomState(room: Room): RoomState {
    let members: RoomMember[];
    let humanCount = room.humans.length;
    let aiCount = 0;
    let totalSeats = room.humans.length;
    let matchId: string | null = null;
    if (room.phase === 'playing' && room.match) {
      matchId = room.match.matchId;
      const seats: MatchSeatInfo[] = room.match.getSeatInfos();
      members = seats.map((s) => ({
        playerId: s.playerId,
        name: s.name,
        color: s.color,
        colorA: s.colorA,
        colorB: s.colorB,
        colorC: s.colorC,
        isHost: room.hostId === s.playerId,
        ready: true,
        seat: s.seat,
        isAI: s.isAI,
        aiControlled: s.aiControlled,
      }));
      humanCount = seats.filter((s) => s.isHuman).length;
      aiCount = seats.filter((s) => s.isAI).length;
      totalSeats = seats.length;
    } else {
      // 大厅 / 倒计时：保留的离线席位显示为等待重连；AI 补位以 aiCount/totalSeats 表达
      members = room.humans.map((h) => ({
        playerId: h.playerId,
        name: h.name,
        color: h.colorId,
        colorA: h.colorA,
        colorB: h.colorB,
        colorC: h.colorC,
        isHost: room.hostId === h.playerId,
        ready: h.ready,
        seat: null,
        isAI: false,
        aiControlled: false,
        online: h.conn !== null && !h.conn.closed,
      }));
      aiCount = room.aiFill ? Math.max(0, MAX_MATCH_SEATS - room.humans.length) : 0;
      totalSeats = room.aiFill ? MAX_MATCH_SEATS : room.humans.length;
      matchId = null;
    }
    const state: RoomState = {
      type: 'roomState',
      protocolVersion: PROTOCOL_VERSION,
      roomId: room.code,
      phase: room.phase,
      hostId: room.hostId,
      aiFill: room.aiFill,
      members,
      humanCount,
      aiCount,
      totalSeats,
      matchId,
    };
    if (room.phase === 'countdown') {
      state.countdownMs = Math.max(0, room.countdownEndsAt - this.clock.now());
      state.matchId = null;
    }
    return state;
  }

  private broadcastRoomState(room: Room): void {
    if (room.deleted) return;
    const state = this.buildRoomState(room);
    for (const conn of this.onlineConns(room)) this.sendToConn(conn, state);
  }

  // -------------------------------------------------------------------------
  // 大厅消息
  // -------------------------------------------------------------------------

  private handleCreateRoom(conn: ClientConnection, msg: CreateRoomMessage): void {
    const requestId = typeof msg.requestId === 'string' ? msg.requestId : undefined;
    if (conn.room) {
      this.sendError(conn, 'ALREADY_IN_ROOM', '已在房间中，请先离开', { requestId });
      return;
    }
    const name = sanitizeName(msg.name, this.config.maxNameLength);
    if (name === null) {
      this.sendError(conn, 'INVALID_NAME', '请输入昵称', { requestType: 'createRoom', requestId });
      return;
    }
    if (this.rooms.size >= this.config.maxRooms) {
      this.sendError(conn, 'ROOM_LIMIT', '房间数量已达上限，请稍后再试', { requestType: 'createRoom', requestId });
      return;
    }
    const code = this.generateRoomCode();
    if (!code) {
      this.sendError(conn, 'ROOM_LIMIT', '暂时无法创建房间，请稍后再试', { requestType: 'createRoom', requestId });
      return;
    }
    const now = this.clock.now();
    const room: Room = {
      code,
      phase: 'lobby',
      hostId: null,
      aiFill: false,
      humans: [],
      match: null,
      lastResult: null,
      resultHistory: new Map(),
      joinCounter: 0,
      roundCounter: 0,
      prevSeed: null,
      timer: null,
      countdownEndsAt: 0,
      matchStartAt: 0,
      lastBroadcastTick: -1,
      layoutJob: null,
      countdownElapsed: false,
      frameControls: [],
      pendingDisconnects: [],
      acks: {},
      createdAtMs: now,
      lastActivityMs: now,
      endedAtMs: null,
      endedOfflineSinceMs: null,
      deleted: false,
      balance: null,
    };
    this.rooms.set(code, room);
    const member = this.addHuman(room, name, msg.color, requestsLobbyReconnect(msg.capabilities));
    this.bindConnection(conn, room, member.playerId);
    member.conn = conn;
    member.connEpoch += 1;
    const welcome: WelcomeMessage = {
      type: 'welcome',
      protocolVersion: PROTOCOL_VERSION,
      roomId: room.code,
      playerId: member.playerId,
      reconnectToken: member.reconnectToken,
      hostId: room.hostId,
      ...(member.lobbyResume ? { capabilities: [LOBBY_RECONNECT_CAPABILITY] } : {}),
      ...(requestId ? { requestId } : {}),
    };
    this.sendToConn(conn, welcome);
    this.broadcastRoomState(room);
  }

  private handleJoinRoom(conn: ClientConnection, msg: JoinRoomMessage): void {
    const requestId = typeof msg.requestId === 'string' ? msg.requestId : undefined;
    if (conn.room) {
      this.sendError(conn, 'ALREADY_IN_ROOM', '已在房间中，请先离开', { requestId });
      return;
    }
    const code = normalizeCode(msg.code);
    const room = code ? this.rooms.get(code) : undefined;
    if (!code || !room || room.deleted) {
      this.sendError(conn, 'ROOM_NOT_FOUND', '房间码无效或房间不存在', { requestType: 'joinRoom', requestId });
      return;
    }
    // 不等待下一次定时 sweep：加入前先按当前时间释放已到期的掉线保留席（可能顺带删房）。
    if (room.phase === 'lobby' || room.phase === 'countdown') {
      this.expireLobbyOfflineMembers(room, this.clock.now());
      if (room.deleted) {
        this.sendError(conn, 'ROOM_NOT_FOUND', '房间码无效或房间不存在', { requestType: 'joinRoom', requestId });
        return;
      }
    }
    if (room.phase !== 'lobby') {
      const codeStr = room.phase === 'countdown' ? 'ROOM_STARTED' : 'ROOM_STARTED';
      this.sendError(conn, codeStr, '房间已开始对局，无法加入', { roomId: room.code, requestType: 'joinRoom', requestId });
      return;
    }
    if (room.humans.length >= MAX_ROOM_HUMANS) {
      this.sendError(conn, 'ROOM_FULL', '房间已满员', { roomId: room.code, requestType: 'joinRoom', requestId });
      return;
    }
    const name = sanitizeName(msg.name, this.config.maxNameLength);
    if (name === null) {
      this.sendError(conn, 'INVALID_NAME', '请输入昵称', { roomId: room.code, requestType: 'joinRoom', requestId });
      return;
    }
    if (this.isNicknameTaken(room, name)) {
      this.sendError(conn, 'NAME_TAKEN', NAME_TAKEN_MESSAGE, { roomId: room.code, requestType: 'joinRoom', requestId });
      return;
    }
    const member = this.addHuman(room, name, msg.color, requestsLobbyReconnect(msg.capabilities));
    this.bindConnection(conn, room, member.playerId);
    member.conn = conn;
    member.connEpoch += 1;
    this.touch(room);
    const welcome: WelcomeMessage = {
      type: 'welcome',
      protocolVersion: PROTOCOL_VERSION,
      roomId: room.code,
      playerId: member.playerId,
      reconnectToken: member.reconnectToken,
      hostId: room.hostId,
      ...(member.lobbyResume ? { capabilities: [LOBBY_RECONNECT_CAPABILITY] } : {}),
      ...(requestId ? { requestId } : {}),
    };
    this.sendToConn(conn, welcome);
    this.broadcastRoomState(room);
  }

  private requireLobbyMember(conn: ClientConnection, roomId: unknown): { room: Room; member: HumanMember } | null {
    const room = conn.room;
    const member = this.findMember(room, conn.playerId);
    if (!room || !member) {
      this.sendError(conn, 'NOT_IN_ROOM', '尚未加入房间');
      return null;
    }
    if (roomId !== room.code) {
      this.sendError(conn, 'ROOM_MISMATCH', '房间不匹配', { roomId: room.code });
      return null;
    }
    return { room, member };
  }

  private handleReady(conn: ClientConnection, msg: ReadyMessage): void {
    const ctx = this.requireLobbyMember(conn, msg.roomId);
    if (!ctx) return;
    const { room, member } = ctx;
    if (room.phase !== 'lobby') {
      this.sendError(conn, 'BAD_PHASE', '当前阶段不能修改准备状态', { roomId: room.code });
      return;
    }
    if (typeof msg.ready !== 'boolean') {
      this.sendError(conn, 'BAD_MESSAGE', 'ready 必须为布尔值');
      return;
    }
    member.ready = msg.ready;
    this.touch(room);
    this.broadcastRoomState(room);
  }

  private handleSetAiFill(conn: ClientConnection, msg: SetAiFillMessage): void {
    const ctx = this.requireLobbyMember(conn, msg.roomId);
    if (!ctx) return;
    const { room, member } = ctx;
    if (room.phase !== 'lobby') {
      this.sendError(conn, 'BAD_PHASE', '当前阶段不能修改补位选项', { roomId: room.code });
      return;
    }
    if (room.hostId !== member.playerId) {
      this.sendError(conn, 'NOT_HOST', '只有房主可以修改 AI 补位', { roomId: room.code });
      return;
    }
    if (typeof msg.enabled !== 'boolean') {
      this.sendError(conn, 'BAD_MESSAGE', 'enabled 必须为布尔值');
      return;
    }
    if (room.aiFill !== msg.enabled) {
      room.aiFill = msg.enabled;
      for (const h of room.humans) h.ready = false; // 更改补位重置所有准备状态
    }
    this.touch(room);
    this.broadcastRoomState(room);
  }

  private handleTransferHost(conn: ClientConnection, msg: TransferHostMessage): void {
    const room = conn.room;
    const member = this.findMember(room, conn.playerId);
    if (!room || !member) {
      this.sendError(conn, 'NOT_IN_ROOM', '尚未加入房间', { requestType: 'transferHost' });
      return;
    }
    if (conn.closed || member.conn !== conn) {
      this.sendError(conn, 'NOT_IN_ROOM', '当前连接未绑定该席位', { roomId: room.code, requestType: 'transferHost' });
      return;
    }
    if (msg.roomId !== room.code) {
      this.sendError(conn, 'ROOM_MISMATCH', '房间不匹配', { roomId: room.code, requestType: 'transferHost' });
      return;
    }
    if (room.phase !== 'lobby') {
      this.sendError(conn, 'BAD_PHASE', '只有大厅阶段可以转让房主', { roomId: room.code, requestType: 'transferHost' });
      return;
    }
    if (room.hostId !== member.playerId) {
      this.sendError(conn, 'NOT_HOST', '只有房主可以转让房主', { roomId: room.code, requestType: 'transferHost' });
      return;
    }
    if (typeof msg.targetPlayerId !== 'string' || msg.targetPlayerId.length === 0) {
      this.sendError(conn, 'BAD_MESSAGE', '目标玩家无效', { roomId: room.code, requestType: 'transferHost' });
      return;
    }
    const target = room.humans.find((h) => h.playerId === msg.targetPlayerId);
    if (
      !target ||
      target.playerId === member.playerId ||
      target.conn === null ||
      target.conn.closed ||
      target.conn.room !== room ||
      target.conn.playerId !== target.playerId
    ) {
      this.sendError(conn, 'BAD_MESSAGE', '只能转让给同房间在线的其他真人玩家', { roomId: room.code, requestType: 'transferHost' });
      return;
    }
    room.hostId = target.playerId;
    this.touch(room);
    this.broadcastRoomState(room);
  }

  private handleStart(conn: ClientConnection, msg: StartMessage): void {
    const ctx = this.requireLobbyMember(conn, msg.roomId);
    if (!ctx) return;
    const { room, member } = ctx;
    if (room.phase !== 'lobby') {
      this.sendError(conn, 'BAD_PHASE', '当前不在大厅阶段', { roomId: room.code });
      return;
    }
    if (room.hostId !== member.playerId) {
      this.sendError(conn, 'NOT_HOST', '只有房主可以开始对局', { roomId: room.code });
      return;
    }
    // 离线保留席位（仅新客户端）不拖住开局：只用在线真人校验门槛，开局锁席前释放离线席位。
    const onlineHumans = this.onlineMembers(room);
    if (onlineHumans.length < MIN_ROOM_HUMANS) {
      this.sendError(conn, 'NEED_PLAYERS', '至少需要两名真人玩家', { roomId: room.code });
      return;
    }
    if (onlineHumans.length > MAX_MATCH_SEATS) {
      this.sendError(conn, 'ROOM_FULL', '席位已满', { roomId: room.code });
      return;
    }
    if (!onlineHumans.every((h) => h.ready)) {
      this.sendError(conn, 'NOT_ALL_READY', '还有玩家未准备', { roomId: room.code });
      return;
    }
    if (onlineHumans.length !== room.humans.length) {
      room.humans = onlineHumans;
    }
    this.startCountdown(room);
  }

  private startCountdown(room: Room, presetSeed?: number): void {
    if (room.phase !== 'lobby' || room.deleted) return;
    this.clearRoomTimer(room);
    this.cancelLayoutJob(room);
    room.phase = 'countdown';
    room.countdownElapsed = false;
    room.countdownEndsAt = this.clock.now() + this.config.countdownMs;
    this.touch(room);
    const seed = presetSeed !== undefined ? presetSeed >>> 0 : this.nextSeed(room);
    const job: LayoutPrepJob = {
      id: ++this.layoutJobSeq,
      room,
      seed,
      cancelled: false,
      settled: false,
      layout: null,
      handle: null,
    };
    room.layoutJob = job;
    this.broadcastRoomState(room);
    room.timer = this.clock.setTimeout(() => {
      room.timer = null;
      if (room.deleted || room.phase !== 'countdown') return;
      room.countdownElapsed = true;
      this.finishCountdown(room);
    }, this.config.countdownMs);
    this.beginLayoutPreparation(job);
  }

  private beginLayoutPreparation(job: LayoutPrepJob): void {
    const { room, seed } = job;
    if (this.layoutFactory) {
      // 测试注入的同步布局工厂：保持手动时钟/首帧确定性；异常同样只回退当前房间。
      let prepared: RoundLayout | null = null;
      let failure: string | null = null;
      let failureStage = 'layout-factory';
      try {
        prepared = this.layoutFactory(seed);
        const why = validatePreparedLayout(prepared, seed);
        if (why) {
          failure = why;
          failureStage = 'layout-validation';
        }
      } catch (err) {
        failure = err instanceof Error ? err.message : String(err);
      }
      if (room.deleted || room.layoutJob !== job || job.cancelled) return;
      if (failure !== null || prepared === null) {
        this.failLayoutJob(job, failureStage, failure ?? 'invalid layout');
        return;
      }
      this.completeLayoutJob(job, prepared);
      return;
    }
    job.handle = this.layoutPool.submit(seed, {
      onReady: (layout) => {
        this.completeLayoutJob(job, layout);
      },
      onFailed: (reason) => {
        this.failLayoutJob(job, 'layout-worker', reason);
      },
    });
    if (room.deleted || room.layoutJob !== job || job.cancelled) {
      const handle = job.handle;
      job.handle = null;
      handle?.cancel();
    }
  }

  private completeLayoutJob(job: LayoutPrepJob, layout: RoundLayout): void {
    const room = job.room;
    if (room.deleted || room.layoutJob !== job || job.cancelled || job.settled) return;
    job.settled = true;
    job.layout = layout;
    job.handle = null;
    if (room.phase !== 'countdown') return;
    if (room.countdownElapsed) this.finishCountdown(room);
  }

  private failLayoutJob(job: LayoutPrepJob, stage: string, reason: string): void {
    const room = job.room;
    if (room.deleted || room.layoutJob !== job || job.cancelled || job.settled) return;
    job.settled = true;
    this.logStartFailure(stage, reason);
    const handle = job.handle;
    job.handle = null;
    job.layout = null;
    room.layoutJob = null;
    handle?.cancel();
    if (room.phase !== 'countdown') return;
    this.clearRoomTimer(room);
    room.countdownElapsed = false;
    room.phase = 'lobby';
    for (const h of room.humans) h.ready = false;
    this.touch(room);
    if (room.humans.length === 0) {
      this.deleteRoom(room);
      return;
    }
    for (const conn of this.onlineConns(room)) {
      this.sendError(conn, 'START_FAILED', '地图准备失败，已返回大厅，请重试', { roomId: room.code });
    }
    this.broadcastRoomState(room);
  }

  /** 失败诊断只输出固定阶段与错误原因，不记录房间码、昵称、playerId、凭据等用户信息。 */
  private logStartFailure(stage: string, reason: unknown): void {
    const raw = reason instanceof Error ? reason.message : String(reason ?? 'unknown');
    const text = raw.replace(/\s+/g, ' ').trim().slice(0, 300) || 'unknown';
    console.error(`[black-hole-multiplayer] start preparation failed stage=${stage} reason=${text}`);
  }

  private cancelLayoutJob(room: Room): void {
    const job = room.layoutJob;
    room.layoutJob = null;
    if (!job) return;
    job.cancelled = true;
    job.settled = true;
    job.layout = null;
    const handle = job.handle;
    job.handle = null;
    handle?.cancel();
  }

  private cancelCountdownToLobby(room: Room, clearReady: boolean): void {
    this.clearRoomTimer(room);
    this.cancelLayoutJob(room);
    room.countdownElapsed = false;
    if (room.phase === 'countdown') room.phase = 'lobby';
    if (clearReady) for (const h of room.humans) h.ready = false;
  }

  private retainLobbySeatOnDisconnect(room: Room, member: HumanMember): void {
    const now = this.clock.now();
    const wasCountdown = room.phase === 'countdown';
    if (wasCountdown) this.cancelCountdownToLobby(room, true);
    member.ready = false;
    member.offlineSinceMs = now;
    this.touch(room);
    this.broadcastRoomState(room);
  }

  private lobbyReconnectGraceMs(room: Room, member: HumanMember): number {
    return room.hostId === member.playerId
      ? this.config.lobbyReconnectHostMs
      : this.config.lobbyReconnectMemberMs;
  }

  private expireLobbyOfflineMembers(room: Room, now: number): void {
    if (room.deleted) return;
    if (room.phase !== 'lobby' && room.phase !== 'countdown') return;
    const expired = room.humans.filter((h) => {
      if (h.conn && !h.conn.closed) return false;
      if (h.offlineSinceMs === null) return false;
      return now - h.offlineSinceMs >= this.lobbyReconnectGraceMs(room, h);
    });
    if (expired.length === 0) return;
    if (room.phase === 'countdown') this.cancelCountdownToLobby(room, true);
    const hostExpired = expired.some((h) => h.playerId === room.hostId);
    const expiredSet = new Set(expired);
    room.humans = room.humans.filter((h) => !expiredSet.has(h));
    if (hostExpired || room.hostId === null) this.ensureHost(room);
    if (room.humans.length === 0) {
      this.deleteRoom(room);
      return;
    }
    this.broadcastRoomState(room);
  }

  private removeFromLobbyOnDisconnect(room: Room, member: HumanMember): void {
    const wasCountdown = room.phase === 'countdown';
    if (wasCountdown) this.cancelCountdownToLobby(room, true);
    room.humans = room.humans.filter((h) => h !== member);
    if (wasCountdown) for (const h of room.humans) h.ready = false;
    this.ensureHostAfterLobbyRemoval(room, member.playerId);
    this.touch(room);
    if (room.humans.length === 0) {
      this.deleteRoom(room);
      return;
    }
    this.broadcastRoomState(room);
  }

  private startMatch(room: Room, seed: number, layout: RoundLayout): Match {
    room.roundCounter += 1;
    const matchId = `m_${room.code}_${room.roundCounter}`;
    const usedColors = new Set(room.humans.map((h) => h.colorId));
    const participants: MatchSeatConfig[] = room.humans.map((h) => ({
      playerId: h.playerId,
      name: h.name,
      isHuman: true,
      colorId: h.colorId,
      colorA: h.colorA,
      colorB: h.colorB,
      colorC: h.colorC,
    }));
    if (room.aiFill) {
      const usedNames = new Set(participants.map((p) => nicknameKey(p.name)));
      let aiIndex = 0;
      while (participants.length < MAX_MATCH_SEATS) {
        // 难度/属性始终按原 aiIndex 顺序配置，昵称避让只影响展示名，不改变 AI 强度。
        const roster = AI_ROSTER[aiIndex % AI_ROSTER.length];
        let name = roster.name;
        if (usedNames.has(nicknameKey(name))) {
          let chosen: string | null = null;
          for (let attempt = 1; attempt < AI_ROSTER.length; attempt++) {
            const candidate = AI_ROSTER[(aiIndex + attempt) % AI_ROSTER.length].name;
            if (!usedNames.has(nicknameKey(candidate))) {
              chosen = candidate;
              break;
            }
          }
          if (chosen !== null) {
            name = chosen;
          } else {
            const base = roster.name;
            let suffix = 2;
            while (usedNames.has(nicknameKey(`${base}${suffix}`))) suffix += 1;
            name = `${base}${suffix}`;
          }
        }
        usedNames.add(nicknameKey(name));
        const free = PLAYER_COLORS.find((c) => !usedColors.has(c.id)) ?? PLAYER_COLORS[aiIndex % PLAYER_COLORS.length];
        usedColors.add(free.id);
        aiIndex += 1;
        participants.push({
          playerId: `ai_${room.roundCounter}_${aiIndex}`,
          name,
          isHuman: false,
          colorId: free.id,
          colorA: free.colorA,
          colorB: free.colorB,
          colorC: free.colorC,
          ai: { aggression: roster.aggression, caution: roster.caution, speed: roster.speed },
        });
      }
    }
    // 开局随机分配且全局固定的席位顺序（按种子洗牌，重连不改变）
    const rng = mulberry32((seed ^ 0xa5a5a5a5) >>> 0);
    for (let i = participants.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [participants[i], participants[j]] = [participants[j], participants[i]];
    }
    const match = new Match({ roomId: room.code, matchId, seed, layout, seats: participants });
    for (const h of room.humans) {
      const seat = match.seats.find((s) => s.playerId === h.playerId);
      h.seatIndex = seat ? seat.index : null;
      h.offlineSinceMs = null;
    }
    room.acks = {};
    for (const s of match.seats) room.acks[s.playerId] = 0;
    room.frameControls = [];
    room.pendingDisconnects = [];
    room.lastBroadcastTick = -1;
    room.match = match;
    room.party = new PartyDirector(match, () => crypto.randomInt(0x100000000) / 0x100000000);
    room.phase = 'playing';
    room.matchStartAt = this.clock.now();
    room.endedAtMs = null;
    room.endedOfflineSinceMs = null;
    for (const conn of this.onlineConns(room)) {
      conn.lastSeq = 0;
      conn.spectator = false;
      conn.needsFull = false;
      conn.pendingInputs = [];
      conn.sentFullTick = null;
      this.clearFullDrainGrace(conn);
    }
    room.balance = null;
    if (this.balanceStore.enabled) {
      try {
        room.balance = new BalanceRecorder(match, Date.now());
      } catch {
        room.balance = null;
        this.warnBalance('init');
      }
    }
    return match;
  }

  private nextSeed(room: Room): number {
    let seed = Math.floor(this.randomFn() * 0xffffffff) >>> 0;
    let tries = 0;
    while (seed === room.prevSeed && tries < 8) {
      seed = Math.floor(this.randomFn() * 0xffffffff) >>> 0;
      tries += 1;
    }
    if (seed === room.prevSeed) seed = (seed + 1) >>> 0;
    room.prevSeed = seed;
    return seed;
  }

  private finishCountdown(room: Room): void {
    if (room.deleted || room.phase !== 'countdown') return;
    const job = room.layoutJob;
    if (!job) return;
    if (!job.settled) return; // 工作线程仍在生成：到点后等待准备完成再开局，不阻塞事件循环
    if (job.cancelled || !job.layout) return;
    const layout = job.layout;
    const seed = job.seed;
    room.layoutJob = null;
    try {
      this.startMatch(room, seed, layout);
    } catch (err) {
      this.returnToLobbyOnStartFailure(room, err);
      return;
    }
    this.broadcastRoomState(room);
    for (const conn of this.onlineConns(room)) {
      if (conn.ws.bufferedAmount > this.config.backpressureHardBytes) {
        this.terminateConnection(conn);
        continue;
      }
      this.sendFull(room, conn);
    }
    this.scheduleMatch(room);
  }

  private returnToLobbyOnStartFailure(room: Room, err: unknown): void {
    if (room.deleted) return;
    this.logStartFailure('start-match', err);
    this.clearRoomTimer(room);
    this.cancelLayoutJob(room);
    room.countdownElapsed = false;
    room.match = null;
    room.party = undefined;
    room.phase = 'lobby';
    for (const h of room.humans) {
      h.ready = false;
      h.seatIndex = null;
      h.offlineSinceMs = null;
    }
    room.frameControls = [];
    room.pendingDisconnects = [];
    room.acks = {};
    this.touch(room);
    if (room.humans.length === 0) {
      this.deleteRoom(room);
      return;
    }
    for (const conn of this.onlineConns(room)) {
      this.sendError(conn, 'START_FAILED', '开局准备失败，已返回大厅，请重试', { roomId: room.code });
    }
    this.broadcastRoomState(room);
  }

  // -------------------------------------------------------------------------
  // 对局调度：20Hz、单调时钟、有界追帧
  // -------------------------------------------------------------------------

  private scheduleMatch(room: Room): void {
    if (room.deleted || room.phase !== 'playing' || !room.match) return;
    this.clearRoomTimer(room);
    const nextFrame = room.match.tick + 1;
    if (nextFrame >= FRAME_COUNT) return;
    const nextDue = room.matchStartAt + (nextFrame + 1) * TICK_MS;
    const delay = room.party?.paused ? TICK_MS : Math.max(0, nextDue - this.clock.now());
    room.timer = this.clock.setTimeout(() => {
      room.timer = null;
      this.runRoomFrames(room);
    }, delay);
  }

  private runRoomFrames(room: Room): void {
    if (room.deleted || room.phase !== 'playing' || !room.match) return;
    if (room.party?.paused) {
      this.processFrame(room);
      this.scheduleMatch(room);
      return;
    }
    const dueCount = Math.min(
      FRAME_COUNT,
      Math.floor((this.clock.now() - room.matchStartAt + 1e-6) / TICK_MS),
    );
    let steps = 0;
    while (
      !room.deleted &&
      room.phase === 'playing' &&
      room.match &&
      room.match.tick + 1 < dueCount &&
      steps < this.config.maxCatchupFrames
    ) {
      this.processFrame(room);
      if (room.party?.paused) break;
      steps += 1;
    }
    if (!room.deleted && room.phase === 'playing') this.scheduleMatch(room);
  }

  private roomHasHumanInterest(room: Room, frame: number): boolean {
    if (this.onlineConns(room).length > 0) return true;
    const match = room.match;
    if (!match) return false;
    for (const h of room.humans) {
      if (h.seatIndex === null) continue;
      const seat = match.seats[h.seatIndex];
      if (!seat || seat.aiControlled) continue;
      if (seat.offline && seat.disconnectFrame !== null && frame > seat.disconnectFrame + 299) continue;
      return true;
    }
    return false;
  }

  private processFrame(room: Room): void {
    const match = room.match;
    if (!match || room.deleted) return;
    const f = match.tick + 1;

    // 1. 帧初：上一帧区间内检测到的连接断开（D = 当前帧）
    const disc = room.pendingDisconnects;
    room.pendingDisconnects = [];
    const seen = new Set<number>();
    for (const seatIndex of disc) {
      if (seen.has(seatIndex)) continue;
      seen.add(seatIndex);
      const seat = match.seats[seatIndex];
      if (seat && seat.isHuman && !seat.aiControlled) match.applyDisconnect(seat.index, f);
    }
    // 2. 帧初：D+300 到期 AI 接管（先于同帧重连请求）
    if (!room.party?.paused) match.processDeadlines(f);

    // 3. 帧初：连接变更（重连 / 主动退出），按到达顺序处理
    const controls = room.frameControls;
    room.frameControls = [];
    const reconnectedConns = new Set<ClientConnection>();
    const reconnectedSeats = new Set<number>();

    for (const ctrl of controls) {
      if (room.deleted) return;
      if (ctrl.kind === 'reconnect') {
        const conn = ctrl.conn;
        const msg = ctrl.msg;
        if (conn.closed) continue;
        if (conn.room && conn.room !== room) {
          this.sendError(conn, 'ALREADY_IN_ROOM', '该连接已绑定其他房间', { requestType: 'reconnect' });
          continue;
        }
        if (conn.room === room && conn.playerId && conn.playerId !== msg.playerId) {
          this.sendError(conn, 'ALREADY_IN_ROOM', '该连接已绑定其他席位', { requestType: 'reconnect' });
          continue;
        }
        if (msg.roomId !== room.code || msg.matchId !== match.matchId) {
          this.sendError(conn, 'STALE_MATCH', '对局已更新，请返回大厅', { roomId: room.code, matchId: match.matchId, requestType: 'reconnect' });
          continue;
        }
        const member = room.humans.find((h) => h.playerId === msg.playerId) ?? null;
        if (!member || member.reconnectToken !== msg.reconnectToken || member.seatIndex === null) {
          this.sendError(conn, 'INVALID_TOKEN', '重连凭据无效', { requestType: 'reconnect' });
          continue;
        }
        const oldConn = member.conn;
        if (oldConn && oldConn !== conn) {
          this.detachConnection(oldConn);
          this.closeSocket(oldConn, 4001, 'replaced');
        }
        const outcome = match.applyReconnect(member.seatIndex, f);
        member.conn = conn;
        // 同连接已由帧前凭据 leave 预绑定（handleCredentialLeave）时不再递增代次，
        // 否则会误使该连接自己的 leave 失效；新连接接管（oldConn !== conn）仍递增，旧连接迟到 leave 继续被拒绝。
        if (oldConn !== conn) member.connEpoch += 1;
        member.offlineSinceMs = null;
        conn.room = room;
        conn.playerId = member.playerId;
        conn.spectator = !outcome.control;
        conn.lastSeq = 0;
        conn.needsFull = false;
        conn.sentFullTick = null;
        this.clearFullDrainGrace(conn);
        if (oldConn === conn || outcome.spectator) conn.pendingInputs = [];
        room.acks[member.playerId] = 0;
        reconnectedConns.add(conn);
        reconnectedSeats.add(member.seatIndex);
        if (room.hostId === null) room.hostId = member.playerId;
        this.touch(room);
      } else {
        const { conn, msg, member: boundMember, playerId, seatIndex, connEpoch, matchId } = ctrl;
        // 受理 leave 时已验证身份/房间/局；这里只校验它仍绑定同一成员、同一席位、
        // 同一局且未被重连接管。连接在帧前关闭（onSocketClosed 仅置 conn=null，不改代次）
        // 不影响主动退出；若连接已被新页面替换则代次/持有连接已变，必须忽略旧 leave。
        if (match.matchId !== matchId) continue; // 旧局 leave 不影响新局
        if (msg.roomId !== room.code) continue;
        const member = room.humans.find((h) => h.playerId === playerId) ?? null;
        if (!member || member !== boundMember) continue;
        if (member.connEpoch !== connEpoch) continue;
        if (member.conn !== null && member.conn !== conn) continue;
        if (member.seatIndex !== seatIndex) continue;
        if (member.seatIndex !== null) match.applyVoluntaryLeave(member.seatIndex, f);
        room.humans = room.humans.filter((h) => h !== member);
        this.detachConnection(conn);
        this.sendToConn(conn, { type: 'left', protocolVersion: PROTOCOL_VERSION, roomId: room.code });
        this.ensureHost(room);
        this.touch(room);
      }
    }
    if (room.deleted) return;
    this.safeBalance(room, (rec) => rec.syncSeatState(match.tick));
    if (!this.roomHasHumanInterest(room, f)) {
      this.deleteRoom(room);
      return;
    }

    // Keep connection changes and heartbeat live without advancing gameplay or deadlines.
    if (room.party?.paused) {
      const now = this.clock.now();
      this.safeBalance(room, (rec) => rec.beforePause(room.party!, now));
      try {
        room.party.advancePause(now);
      } catch (err) {
        console.error('Party round cancelled', err);
        room.party.resume();
      }
      const resumed = !room.party.paused;
      if (resumed) room.matchStartAt = now - (match.tick + 1) * TICK_MS;
      this.safeBalance(room, (rec) => rec.afterPause(room.party!, now));
      const broadcast = room.party.shouldBroadcast(now);
      for (const conn of this.onlineConns(room)) {
        conn.pendingInputs = [];
        const full = resumed || reconnectedConns.has(conn) || conn.needsFull;
        const recoveryFull = conn.needsFull && !resumed && !reconnectedConns.has(conn);
        if (!this.canSendParty(conn, full || broadcast)) continue;
        if (full) {
          // 普通跳过后的恢复 full 先排空到低水位；恢复/重连仍即时发，避免拖延小游戏清理。
          if (recoveryFull && conn.ws.bufferedAmount > this.fullRecoveryLowWatermark()) {
            conn.needsParty = true;
            continue;
          }
          // Send the matching unfreeze alongside the full, checking the buffer only once.
          conn.needsParty = true;
          this.sendFull(room, conn);
          conn.needsFull = false;
        } else if (broadcast) this.sendParty(room, conn, now);
      }
      return;
    }

    // 4. 截取本帧各连接待处理输入：取最高有效序号（重复/过期/旧局忽略）
    const collected: Record<string, { moveX: number; moveZ: number }> = {};
    for (const h of room.humans) {
      const conn = h.conn;
      if (!conn || h.seatIndex === null) continue;
      if (reconnectedSeats.has(h.seatIndex)) continue; // 重连帧方向归零，不采纳输入
      const seat = match.seats[h.seatIndex];
      if (seat.aiControlled) continue;
      const queue = conn.pendingInputs;
      conn.pendingInputs = [];
      let best: InputMessage | null = null;
      for (const m of queue) {
        if (m.roomId !== room.code || m.matchId !== match.matchId) continue;
        if (m.seq <= conn.lastSeq) continue;
        if (!best || m.seq > best.seq) best = m;
      }
      if (best) {
        conn.lastSeq = best.seq;
        room.acks[h.playerId] = best.seq;
        collected[h.playerId] = { moveX: best.moveX, moveZ: best.moveZ };
      }
    }

    // 5. 权威推进一帧
    this.safeBalance(room, (rec) => rec.beforeStep());
    const step = match.stepFrame(f, collected);
    this.safeBalance(room, (rec) => rec.afterStep(step));

    // 6. 分发：重连/新接入发全量；其余发差量（慢客户端跳帧待全量）；终局附带冻结结算
    // 洞状态每帧下发（20Hz）；行人/车辆位置按偶数帧下发（10Hz）以控制出站量
    const includeDynamic = f % 2 === 0 || !!step.goldPreview || !!step.goldActiveChanged || step.ended;
    const delta: DeltaMessage = match.buildDelta(step, room.lastBroadcastTick, room.acks, includeDynamic);
    const deltaCache: { value: EncodedDelta | null } = { value: null };
    const conns = this.onlineConns(room);
    for (const conn of conns) {
      if (reconnectedConns.has(conn)) {
        if (conn.ws.bufferedAmount > this.config.backpressureHardBytes) {
          this.terminateConnection(conn);
          continue;
        }
        this.sendFull(room, conn);
        continue;
      }
      const decision = this.connectionBackpressure(conn);
      if (decision === 'terminate') {
        this.terminateConnection(conn);
        continue;
      }
      if (decision === 'skip') {
        conn.needsFull = true;
        this.clearFullDrainGrace(conn);
        continue;
      }
      if (conn.needsFull) {
        // 跳帧后先排空到低水位，再补一次最新 full，避免在残余积压上反复叠加大 full。
        if (conn.ws.bufferedAmount > this.fullRecoveryLowWatermark()) continue;
        this.sendFull(room, conn);
        conn.needsFull = false;
        continue;
      }
      this.sendDeltaToConn(conn, delta, deltaCache);
    }
    room.lastBroadcastTick = f;
    if (!step.ended && room.party) {
      const now = this.clock.now();
      try {
        room.party.afterStep(now);
        this.broadcastParty(room, now);
      } catch (err) {
        console.error('Party pickup cancelled', err);
        room.party.resume();
        this.broadcastParty(room, now);
      }
    }

    if (step.ended && step.result) {
      const result = step.result;
      room.phase = 'ended';
      room.party = undefined;
      room.lastResult = result;
      room.resultHistory.set(result.matchId, result);
      while (room.resultHistory.size > 4) {
        const oldest = room.resultHistory.keys().next().value;
        if (oldest === undefined) break;
        room.resultHistory.delete(oldest);
      }
      room.endedAtMs = this.clock.now();
      room.endedOfflineSinceMs = conns.length > 0 ? null : room.endedAtMs;
      for (const h of room.humans) {
        if (!h.conn && h.offlineSinceMs === null) h.offlineSinceMs = room.endedAtMs;
      }
      const envelope: ResultMessage = {
        type: 'result',
        protocolVersion: PROTOCOL_VERSION,
        roomId: room.code,
        matchId: result.matchId,
        result,
      };
      for (const conn of this.onlineConns(room)) this.sendToConn(conn, envelope);
      this.finishBalance(room, 'finished');
    }
  }

  // -------------------------------------------------------------------------
  // 对局中消息：输入 / 重连 / 退出 / 全量 / 结果 / 再来一局
  // -------------------------------------------------------------------------

  private pushPendingInput(conn: ClientConnection, msg: InputMessage): void {
    if (conn.pendingInputs.length >= this.config.maxPendingInputs) conn.pendingInputs.shift();
    conn.pendingInputs.push(msg);
  }

  private handleInput(conn: ClientConnection, raw: Record<string, unknown>): void {
    if (typeof raw.roomId !== 'string' || typeof raw.matchId !== 'string') return;
    if (typeof raw.seq !== 'number' || !Number.isInteger(raw.seq) || raw.seq < 1 || raw.seq > 2147483647) return;
    if (typeof raw.moveX !== 'number' || typeof raw.moveZ !== 'number') return;
    if (!Number.isFinite(raw.moveX) || !Number.isFinite(raw.moveZ)) return;
    if (!this.takeToken(conn.inputBucket, this.config.maxInputsPerSecond, Math.max(24, this.config.maxInputsPerSecond + 4))) {
      return;
    }
    if (conn.spectator) return;
    const msg: InputMessage = {
      type: 'input',
      roomId: raw.roomId,
      matchId: raw.matchId,
      seq: raw.seq,
      moveX: raw.moveX,
      moveZ: raw.moveZ,
    };
    const room = conn.room;
    if (room) {
      if (room.phase === 'playing' && room.match) {
        if (msg.roomId !== room.code || msg.matchId !== room.match.matchId) return; // 旧局/跨房消息直接丢弃
        if (!room.party?.paused) this.pushPendingInput(conn, msg);
      }
      return;
    }
    // 未绑定连接（例如流水线发送 reconnect+input）：仅有限缓存，待绑定后按局 ID 过滤
    this.pushPendingInput(conn, msg);
  }

  private handleReconnect(conn: ClientConnection, msg: ReconnectMessage): void {
    if (
      typeof msg.roomId !== 'string' ||
      msg.roomId.length === 0 ||
      typeof msg.playerId !== 'string' ||
      msg.playerId.length === 0 ||
      typeof msg.reconnectToken !== 'string' ||
      msg.reconnectToken.length === 0 ||
      (msg.matchId !== undefined && typeof msg.matchId !== 'string')
    ) {
      this.sendError(conn, 'BAD_MESSAGE', '重连消息参数不完整', { requestType: 'reconnect' });
      return;
    }
    const room = this.rooms.get(msg.roomId);
    if (!room || room.deleted) {
      this.sendError(conn, 'ROOM_NOT_FOUND', '房间已结束或不存在', { roomId: msg.roomId, requestType: 'reconnect' });
      return;
    }
    if (conn.room && conn.room !== room) {
      this.sendError(conn, 'ALREADY_IN_ROOM', '该连接已绑定其他房间', { requestType: 'reconnect' });
      return;
    }
    if (room.phase === 'lobby' || room.phase === 'countdown') {
      // 重连前也按当前实际时间清理到期掉线席，避免过期凭据或已删空房继续恢复。
      this.expireLobbyOfflineMembers(room, this.clock.now());
      if (room.deleted) {
        this.sendError(conn, 'ROOM_NOT_FOUND', '房间已结束或不存在', { roomId: msg.roomId, requestType: 'reconnect' });
        return;
      }
      this.handleLobbyReconnect(conn, room, msg);
      return;
    }
    if (typeof msg.matchId !== 'string' || msg.matchId.length === 0) {
      // 对局中/结算阶段缺失 matchId 只可能来自已释放的大厅凭据；明确终态让客户端清凭据并停止重试。
      const message =
        room.phase === 'ended'
          ? '对局已结束，原大厅席位已释放，请重新加入'
          : '对局已开始，原大厅席位已释放，请重新加入';
      this.sendError(conn, 'NOT_RECONNECTABLE', message, { roomId: room.code, requestType: 'reconnect' });
      return;
    }
    if (room.phase === 'ended') {
      this.handleEndedReconnect(conn, room, msg);
      return;
    }
    // 对局中：先校验局 ID/凭据（失败立即报错），有效请求加入帧初队列，
    // 在下一帧开始时按“到期 -> 重连 -> 输入”处理（确保 D+300 同帧重连不夺回控制权）。
    if (!room.match || msg.matchId !== room.match.matchId) {
      this.sendError(conn, 'STALE_MATCH', '对局已更新', { roomId: room.code, matchId: room.match?.matchId ?? undefined, requestType: 'reconnect' });
      return;
    }
    const member = room.humans.find((h) => h.playerId === msg.playerId) ?? null;
    if (!member || member.reconnectToken !== msg.reconnectToken || member.seatIndex === null) {
      this.sendError(conn, 'INVALID_TOKEN', '重连凭据无效', { roomId: room.code, requestType: 'reconnect' });
      return;
    }
    if (room.frameControls.length >= 256) {
      this.sendError(conn, 'BUSY', '请求过多，请稍后重试');
      return;
    }
    room.frameControls.push({ kind: 'reconnect', conn, msg });
  }

  /** 开局前（大厅/倒计时）凭据恢复原席位：保留名字/颜色/房主权限，替换旧连接且不新增席位。 */
  private handleLobbyReconnect(conn: ClientConnection, room: Room, msg: ReconnectMessage): void {
    const member = room.humans.find((h) => h.playerId === msg.playerId) ?? null;
    if (!member || !member.lobbyResume) {
      this.sendError(conn, 'NOT_RECONNECTABLE', '房间尚未开局，掉线席位已释放，请重新加入', { roomId: room.code, requestType: 'reconnect' });
      return;
    }
    if (member.reconnectToken !== msg.reconnectToken) {
      this.sendError(conn, 'INVALID_TOKEN', '重连凭据无效', { roomId: room.code, requestType: 'reconnect' });
      return;
    }
    if (conn.room === room && conn.playerId && conn.playerId !== member.playerId) {
      this.sendError(conn, 'ALREADY_IN_ROOM', '该连接已绑定其他席位', { requestType: 'reconnect' });
      return;
    }
    const oldConn = member.conn;
    if (oldConn && oldConn !== conn) {
      this.detachConnection(oldConn);
      this.closeSocket(oldConn, 4001, 'replaced');
    }
    if (oldConn !== conn) {
      conn.room = room;
      conn.playerId = member.playerId;
      conn.spectator = false;
      conn.pendingInputs = [];
      conn.lastSeq = 0;
      conn.needsFull = false;
      conn.needsParty = false;
      conn.sentFullTick = null;
      this.clearFullDrainGrace(conn);
    }
    member.conn = conn;
    member.connEpoch += 1;
    member.offlineSinceMs = null;
    if (room.hostId === null) room.hostId = member.playerId;
    const welcome: WelcomeMessage = {
      type: 'welcome',
      protocolVersion: PROTOCOL_VERSION,
      roomId: room.code,
      playerId: member.playerId,
      reconnectToken: member.reconnectToken,
      hostId: room.hostId,
      ...(member.lobbyResume ? { capabilities: [LOBBY_RECONNECT_CAPABILITY] } : {}),
    };
    this.sendToConn(conn, welcome);
    this.touch(room);
    this.broadcastRoomState(room);
  }

  private handleEndedReconnect(conn: ClientConnection, room: Room, msg: ReconnectMessage): void {
    const match = room.match;
    if (!match || msg.matchId !== match.matchId) {
      this.sendError(conn, 'STALE_MATCH', '对局已更新，无法恢复旧局', { roomId: room.code, matchId: match?.matchId ?? undefined, requestType: 'reconnect' });
      return;
    }
    const member = room.humans.find((h) => h.playerId === msg.playerId) ?? null;
    if (!member || member.reconnectToken !== msg.reconnectToken || member.seatIndex === null) {
      this.sendError(conn, 'INVALID_TOKEN', '重连凭据无效', { roomId: room.code, requestType: 'reconnect' });
      return;
    }
    if (conn.room === room && conn.playerId && conn.playerId !== member.playerId) {
      this.sendError(conn, 'ALREADY_IN_ROOM', '该连接已绑定其他席位', { requestType: 'reconnect' });
      return;
    }
    const oldConn = member.conn;
    if (oldConn && oldConn !== conn) {
      this.detachConnection(oldConn);
      this.closeSocket(oldConn, 4001, 'replaced');
    }
    if (conn.ws.bufferedAmount > this.config.backpressureHardBytes) {
      this.terminateConnection(conn);
      return;
    }
    const seat = match.seats[member.seatIndex];
    member.conn = conn;
    member.connEpoch += 1;
    member.offlineSinceMs = null;
    conn.room = room;
    conn.playerId = member.playerId;
    conn.spectator = seat ? seat.aiControlled : false;
    conn.pendingInputs = [];
    conn.needsFull = false;
    conn.needsParty = false;
    conn.sentFullTick = null;
    this.clearFullDrainGrace(conn);
    this.syncEndedOfflineTimer(room);
    if (room.hostId === null) room.hostId = member.playerId;
    this.sendFull(room, conn);
    this.touch(room);
  }

  /**
   * 未绑定连接上的凭据离房：用于放弃重连/后台释放，验证 (roomId, playerId, reconnectToken) 后
   * 立即移除大厅/倒计时/结算席位，或把对局中退出排入下一帧交给 AI。普通无凭据 leave 仍报 NOT_IN_ROOM。
   */
  private handleCredentialLeave(conn: ClientConnection, msg: LeaveMessage): boolean {
    if (conn.room !== null) return false;
    if (
      !msg ||
      typeof msg.roomId !== 'string' ||
      typeof msg.playerId !== 'string' ||
      msg.playerId.length === 0 ||
      typeof msg.reconnectToken !== 'string' ||
      msg.reconnectToken.length === 0
    ) {
      return false;
    }
    const room = this.rooms.get(msg.roomId);
    if (!room || room.deleted) {
      this.sendError(conn, 'ROOM_NOT_FOUND', '房间已结束或不存在', { roomId: msg.roomId });
      return true;
    }
    const member = room.humans.find((h) => h.playerId === msg.playerId) ?? null;
    if (!member || member.reconnectToken !== msg.reconnectToken) {
      this.sendError(conn, 'INVALID_TOKEN', '重连凭据无效', { roomId: room.code });
      return true;
    }
    if (room.phase === 'playing') {
      if (msg.matchId !== undefined && (!room.match || msg.matchId !== room.match.matchId)) {
        this.sendError(conn, 'STALE_MATCH', '对局已更新', { roomId: room.code, matchId: room.match?.matchId });
        return true;
      }
      if (room.frameControls.length >= 256) {
        this.sendError(conn, 'BUSY', '请求过多，请稍后重试');
        return true;
      }
      const oldConn = member.conn;
      if (oldConn && oldConn !== conn) {
        this.detachConnection(oldConn);
        this.closeSocket(oldConn, 4001, 'replaced');
      }
      conn.room = room;
      conn.playerId = member.playerId;
      conn.spectator = false;
      conn.pendingInputs = [];
      conn.lastSeq = 0;
      conn.needsFull = false;
      conn.needsParty = false;
      conn.sentFullTick = null;
      this.clearFullDrainGrace(conn);
      member.conn = conn;
      member.connEpoch += 1;
      member.offlineSinceMs = null;
      room.frameControls.push({
        kind: 'leave',
        conn,
        msg,
        member,
        playerId: member.playerId,
        seatIndex: member.seatIndex,
        connEpoch: member.connEpoch,
        matchId: room.match?.matchId ?? null,
      });
      return true;
    }
    if (room.phase === 'ended' && room.match && typeof msg.matchId === 'string' && msg.matchId !== room.match.matchId) {
      this.sendError(conn, 'STALE_MATCH', '对局已更新', { roomId: room.code, matchId: room.match.matchId });
      return true;
    }
    if (room.phase === 'countdown') this.cancelCountdownToLobby(room, true);
    const oldConn = member.conn;
    if (oldConn && oldConn !== conn) {
      this.detachConnection(oldConn);
      this.closeSocket(oldConn, 4001, 'replaced');
    }
    room.humans = room.humans.filter((h) => h !== member);
    this.touch(room);
    this.sendToConn(conn, { type: 'left', protocolVersion: PROTOCOL_VERSION, roomId: room.code });
    if (room.phase === 'lobby' || room.phase === 'countdown') this.ensureHostAfterLobbyRemoval(room, member.playerId);
    else this.ensureHost(room);
    if (room.phase === 'ended') {
      if (room.humans.length === 0) {
        this.deleteRoom(room);
        return true;
      }
      this.syncEndedOfflineTimer(room);
      return true;
    }
    if (room.humans.length === 0) {
      this.deleteRoom(room);
      return true;
    }
    this.broadcastRoomState(room);
    return true;
  }

  private handleLeave(conn: ClientConnection, msg: LeaveMessage): void {
    const room = conn.room;
    const member = this.findMember(room, conn.playerId);
    if (!room || !member || member.conn !== conn) {
      if (this.handleCredentialLeave(conn, msg)) return;
      this.sendError(conn, 'NOT_IN_ROOM', '尚未加入房间');
      return;
    }
    if (msg.roomId !== room.code) {
      this.sendError(conn, 'ROOM_MISMATCH', '房间不匹配', { roomId: room.code });
      return;
    }
    if (room.phase === 'playing') {
      if (room.match && typeof msg.matchId === 'string' && msg.matchId !== room.match.matchId) {
        this.sendError(conn, 'STALE_MATCH', '对局已更新', { roomId: room.code, matchId: room.match.matchId });
        return;
      }
      if (room.frameControls.length >= 256) {
        this.sendError(conn, 'BUSY', '请求过多，请稍后重试');
        return;
      }
      room.frameControls.push({
        kind: 'leave',
        conn,
        msg,
        member,
        playerId: member.playerId,
        seatIndex: member.seatIndex,
        connEpoch: member.connEpoch,
        matchId: room.match?.matchId ?? null,
      });
      return;
    }
    if (room.phase === 'ended' && room.match && typeof msg.matchId === 'string' && msg.matchId !== room.match.matchId) {
      this.sendError(conn, 'STALE_MATCH', '对局已更新', { roomId: room.code, matchId: room.match.matchId });
      return;
    }
    if (room.phase === 'countdown') {
      this.cancelCountdownToLobby(room, true);
    }
    room.humans = room.humans.filter((h) => h !== member);
    this.detachConnection(conn);
    this.sendToConn(conn, { type: 'left', protocolVersion: PROTOCOL_VERSION, roomId: room.code });
    if (room.phase === 'lobby' || room.phase === 'countdown') this.ensureHostAfterLobbyRemoval(room, member.playerId);
    else this.ensureHost(room);
    this.touch(room);
    if (room.phase === 'ended') {
      if (room.humans.length === 0) {
        this.deleteRoom(room);
        return;
      }
      this.syncEndedOfflineTimer(room);
      return;
    }
    if (room.humans.length === 0) {
      this.deleteRoom(room);
      return;
    }
    this.broadcastRoomState(room);
  }

  private handleRematch(conn: ClientConnection, msg: RematchMessage): void {
    const room = conn.room;
    const member = this.findMember(room, conn.playerId);
    if (!room || !member) {
      this.sendError(conn, 'NOT_IN_ROOM', '尚未加入房间');
      return;
    }
    if (msg.roomId !== room.code) {
      this.sendError(conn, 'ROOM_MISMATCH', '房间不匹配', { roomId: room.code });
      return;
    }
    if (room.phase === 'ended') {
      if (!room.match || msg.matchId !== room.match.matchId) {
        this.sendError(conn, 'STALE_MATCH', '对局已更新', { roomId: room.code });
        return;
      }
      this.transitionToLobby(room);
      return;
    }
    if (room.phase === 'lobby') {
      // 幂等：重复的“再来一局”直接返回当前大厅状态
      this.sendToConn(conn, this.buildRoomState(room));
      return;
    }
    if (room.match && msg.matchId === room.match.matchId) {
      this.sendError(conn, 'MATCH_IN_PROGRESS', '对局进行中', { roomId: room.code, matchId: room.match.matchId });
    } else {
      this.sendError(conn, 'STALE_MATCH', '对局已更新', { roomId: room.code });
    }
  }

  private transitionToLobby(room: Room): void {
    if (room.phase !== 'ended' || room.deleted) return;
    // 只保留当前在线真人；AI 补位席位清空；保留房间码与 aiFill 设置
    room.humans = room.humans.filter((h) => h.conn !== null && !h.conn.closed);
    for (const h of room.humans) {
      h.ready = false;
      h.seatIndex = null;
      h.offlineSinceMs = null;
      if (h.conn) {
        h.conn.spectator = false;
        h.conn.pendingInputs = [];
        h.conn.needsFull = false;
        h.conn.lastSeq = 0;
        this.clearFullDrainGrace(h.conn);
      }
    }
    room.match = null;
    room.party = undefined;
    room.phase = 'lobby';
    room.endedAtMs = null;
    room.endedOfflineSinceMs = null;
    room.frameControls = [];
    room.pendingDisconnects = [];
    room.acks = {};
    this.ensureHost(room);
    this.touch(room);
    if (room.humans.length === 0) {
      this.deleteRoom(room);
      return;
    }
    this.broadcastRoomState(room);
  }

  private handleRequestFull(conn: ClientConnection, msg: { roomId?: unknown; matchId?: unknown }): void {
    const room = conn.room;
    const member = this.findMember(room, conn.playerId);
    if (!room || !member) {
      this.sendError(conn, 'NOT_IN_ROOM', '尚未加入房间');
      return;
    }
    if (msg.roomId !== room.code) {
      this.sendError(conn, 'ROOM_MISMATCH', '房间不匹配', { roomId: room.code });
      return;
    }
    if (!room.match) {
      this.sendError(conn, 'NOT_IN_MATCH', '当前没有对局', { roomId: room.code });
      return;
    }
    if (msg.matchId !== room.match.matchId) {
      this.sendError(conn, 'STALE_MATCH', '对局已更新', { roomId: room.code, matchId: room.match.matchId });
      return;
    }
    this.handleFullRecoveryRequest(room, conn);
  }

  /**
   * requestFull 背压约束：播放中避免在已有积压/已有待补全时叠发 full，等排出余量后在帧循环补最新 full；
   * 结算阶段没有后续 tick 兜底，必须立即下发终局 full（仍遵守硬阈值断开）。
   */
  private handleFullRecoveryRequest(room: Room, conn: ClientConnection): void {
    const match = room.match;
    if (!match) return;
    if (room.phase === 'ended') {
      if (conn.ws.bufferedAmount > this.config.backpressureHardBytes) {
        this.terminateConnection(conn);
        return;
      }
      this.sendFull(room, conn);
      return;
    }
    if (conn.needsFull) return;
    if (conn.ws.bufferedAmount > this.config.backpressureHardBytes) {
      this.terminateConnection(conn);
      return;
    }
    if (conn.ws.bufferedAmount > this.fullRecoveryLowWatermark()) {
      conn.needsFull = true;
      this.clearFullDrainGrace(conn);
      return;
    }
    this.sendFull(room, conn);
  }

  private handleGetResult(conn: ClientConnection, msg: { roomId?: unknown; matchId?: unknown }): void {
    const room = conn.room;
    const member = this.findMember(room, conn.playerId);
    if (!room || !member) {
      this.sendError(conn, 'NOT_IN_ROOM', '尚未加入房间');
      return;
    }
    if (msg.roomId !== room.code) {
      this.sendError(conn, 'ROOM_MISMATCH', '房间不匹配', { roomId: room.code });
      return;
    }
    if (typeof msg.matchId !== 'string') {
      this.sendError(conn, 'BAD_MESSAGE', '缺少 matchId');
      return;
    }
    const frozen =
      room.resultHistory.get(msg.matchId) ??
      (room.match && room.match.matchId === msg.matchId ? room.match.result : null) ??
      (room.lastResult && room.lastResult.matchId === msg.matchId ? room.lastResult : null);
    if (frozen) {
      const envelope: ResultMessage = {
        type: 'result',
        protocolVersion: PROTOCOL_VERSION,
        roomId: room.code,
        matchId: frozen.matchId,
        result: frozen,
      };
      this.sendToConn(conn, envelope);
      return;
    }
    if (room.match && room.match.matchId === msg.matchId && !room.match.result) {
      this.sendError(conn, 'MATCH_NOT_ENDED', '对局尚未结束', { roomId: room.code, matchId: msg.matchId });
      return;
    }
    this.sendError(conn, 'STALE_MATCH', '找不到该对局的结算', { roomId: room.code });
  }

  // -------------------------------------------------------------------------
  // 全量快照
  // -------------------------------------------------------------------------

  private sendParty(room: Room, conn: ClientConnection, now: number): void {
    if (!room.match || !room.party || !conn.playerId) return;
    conn.needsParty = false;
    this.sendToConn(conn, {
      type: 'party', protocolVersion: PROTOCOL_VERSION, roomId: room.code,
      matchId: room.match.matchId, tick: room.match.tick, serverMs: now,
      state: room.party.view(conn.playerId, now),
    });
  }

  private canSendParty(conn: ClientConnection, pending: boolean): boolean {
    const decision = this.connectionBackpressure(conn);
    if (decision === 'send') return true;
    if (decision === 'terminate') {
      this.terminateConnection(conn);
    } else if (pending) {
      conn.needsFull = conn.needsParty = true;
      this.clearFullDrainGrace(conn);
    }
    return false;
  }

  private broadcastParty(room: Room, now: number): void {
    if (!room.party?.shouldBroadcast(now)) return;
    for (const conn of this.onlineConns(room)) {
      if (this.canSendParty(conn, true)) this.sendParty(room, conn, now);
    }
  }

  private sendFull(room: Room, conn: ClientConnection): void {
    const match = room.match;
    const member = this.findMember(room, conn.playerId);
    if (!match || !member) return;
    const seat = member.seatIndex !== null ? match.seats[member.seatIndex] : null;
    const spectator = conn.spectator || (seat ? seat.aiControlled : false);
    const full: FullSnapshot = match.buildFull(
      {
        playerId: member.playerId,
        reconnectToken: member.reconnectToken,
        hostId: room.hostId,
        spectator,
        lastProcessedSeq: room.acks[member.playerId] ?? 0,
      },
      room.acks,
    );
    const sentBytes = this.sendToConn(conn, full);
    conn.sentFullTick = match.tick;
    if (room.party?.active || conn.needsParty) this.sendParty(room, conn, this.clock.now());
    if (sentBytes !== null) this.noteFullSent(conn);
    else this.clearFullDrainGrace(conn);
  }

  private generateRoomCode(): string | null {
    for (let attempt = 0; attempt < 20; attempt++) {
      let code = '';
      for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
        const idx = Math.floor(this.randomFn() * ROOM_CODE_ALPHABET.length) % ROOM_CODE_ALPHABET.length;
        code += ROOM_CODE_ALPHABET[idx];
      }
      if (!this.rooms.has(code)) return code;
    }
    return null;
  }

  /** 供 /healthz 与测试读取的当前配置摘要（不含任何凭据）。 */
  protocolInfo(): { protocolVersion: number; tickRate: number; countdownMs: number; rules: typeof NET_RULES } {
    return {
      protocolVersion: PROTOCOL_VERSION,
      tickRate: NET_RULES.tickRate,
      countdownMs: COUNTDOWN_MS,
      rules: NET_RULES,
    };
  }
}
