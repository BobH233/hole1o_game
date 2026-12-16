// Same-origin WebSocket transport for /ws with heartbeat, RTT estimation,
// generation-guarded events (old sockets can never deliver messages) and
// outgoing buffer limits. DOM-free apart from the default socket factory.
import {
  parseServerMessage,
  type ClientMessage,
  type ServerMessage,
} from '../../shared/protocol';
import { RttClock, type RttSample } from '../sync/clock';

export interface SocketLike {
  readyState: number;
  bufferedAmount?: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string; wasClean?: boolean }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
}

export type SocketFactory = (url: string) => SocketLike;

const SOCKET_OPEN = 1;

export function defaultSocketFactory(url: string): SocketLike {
  return new WebSocket(url) as unknown as SocketLike;
}

/** Resolves the same-origin ws/wss endpoint. Vite proxies /ws in dev and preview. */
export function resolveWsUrl(loc: Pick<Location, 'protocol' | 'host'> = window.location): string {
  const scheme = loc.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${loc.host}/ws`;
}

export interface TransportCloseInfo {
  gen: number;
  code: number;
  reason: string;
  manual: boolean;
}

export interface TransportCallbacks {
  onOpen(gen: number, nowMs: number): void;
  onMessage(message: ServerMessage, gen: number, nowMs: number): void;
  onClose(info: TransportCloseInfo, nowMs: number): void;
  onRtt(sample: RttSample, gen: number): void;
}

export interface WsTransportOptions {
  url: string;
  factory?: SocketFactory;
  now?: () => number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  connectTimeoutMs?: number;
  /** Drop outgoing messages when the socket buffer exceeds this many bytes. */
  maxBufferedBytes?: number;
}

/**
 * One live socket at a time. Every socket carries a generation number; all
 * handlers check it, so messages/close events from a replaced or closed
 * connection are discarded (old connection / old round isolation).
 */
export class WsTransport {
  private readonly opts: Required<Omit<WsTransportOptions, 'factory'>> & { factory: SocketFactory };
  private readonly callbacks: TransportCallbacks;
  private readonly clock = new RttClock();
  private socket: SocketLike | null = null;
  private gen = 0;
  private connectStartedAt = -1;
  private openedAt = -1;
  private closeNotified = true;
  private lastPingAt = -Infinity;
  private pingSeq = 0;
  private timeoutBaselineAt = -Infinity;
  private messagesReceived = 0;

  constructor(callbacks: TransportCallbacks, options: WsTransportOptions) {
    this.callbacks = callbacks;
    this.opts = {
      url: options.url,
      factory: options.factory ?? defaultSocketFactory,
      now: options.now ?? (() => performance.now()),
      heartbeatIntervalMs: options.heartbeatIntervalMs ?? 2000,
      heartbeatTimeoutMs: options.heartbeatTimeoutMs ?? 6000,
      connectTimeoutMs: options.connectTimeoutMs ?? 8000,
      maxBufferedBytes: options.maxBufferedBytes ?? 64 * 1024,
    };
  }

  get generation(): number {
    return this.gen;
  }

  get isOpen(): boolean {
    return this.socket !== null && this.openedAt >= 0 && this.socket.readyState === SOCKET_OPEN;
  }

  get isConnecting(): boolean {
    return this.socket !== null && this.openedAt < 0;
  }

  get rttMs(): number | null {
    return this.clock.rttMs;
  }

  get clockRef(): RttClock {
    return this.clock;
  }

  /** Opens a fresh socket, invalidating any previous connection immediately. */
  connect(): number {
    this.detachAndClose();
    const gen = ++this.gen;
    const now = this.opts.now();
    this.connectStartedAt = now;
    this.openedAt = -1;
    this.closeNotified = false;
    this.lastPingAt = -Infinity;
    this.timeoutBaselineAt = -Infinity;
    this.messagesReceived = 0;
    this.clock.reset();

    let socket: SocketLike;
    try {
      socket = this.opts.factory(this.opts.url);
    } catch (err) {
      this.closeNotified = true;
      const reason = err instanceof Error ? err.message : 'socket-create-failed';
      queueMicrotask(() => this.callbacks.onClose({ gen, code: 1006, reason, manual: false }, this.opts.now()));
      return gen;
    }
    this.socket = socket;

    socket.onopen = () => {
      if (gen !== this.gen) return;
      const t = this.opts.now();
      this.openedAt = t;
      this.lastPingAt = t;
      this.timeoutBaselineAt = t;
      this.callbacks.onOpen(gen, t);
    };
    socket.onmessage = (ev: { data: unknown }) => {
      if (gen !== this.gen) return;
      const now = this.opts.now();
      this.messagesReceived += 1;
      const text = typeof ev.data === 'string' ? ev.data : typeof ev.data === 'object' && ev.data !== null ? String(ev.data) : '';
      if (!text) return;
      const msg = parseServerMessage(text);
      if (!msg) return;
      if (msg.type === 'pong') {
        const id = (msg as { t?: number }).t;
        if (typeof id === 'number') {
          const sample = this.clock.onPong(id, now);
          if (sample) this.callbacks.onRtt(sample, gen);
        }
        return;
      }
      this.callbacks.onMessage(msg, gen, now);
    };
    socket.onerror = () => {
      // Browsers follow errors with a close event; tick() timeouts cover edge cases.
    };
    socket.onclose = (ev) => {
      if (gen !== this.gen) return;
      this.handleClose(gen, ev?.code ?? 1006, typeof ev?.reason === 'string' ? ev.reason : '', nowOr(this.opts.now()));
    };
    return gen;
  }

  /**
   * Sends a message if the socket is open and its buffer is below the limit.
   * Returns false when dropped (never throws).
   */
  send(message: ClientMessage): boolean {
    const socket = this.socket;
    if (!socket || this.openedAt < 0 || socket.readyState !== SOCKET_OPEN) return false;
    if ((socket.bufferedAmount ?? 0) > this.opts.maxBufferedBytes) return false;
    try {
      socket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Drives pings and timeouts. Call frequently (e.g. every 25 ms).
   * `allowTimeout=false` while the tab is hidden so background throttling
   * cannot trigger a false heartbeat failure.
   */
  tick(nowMs: number, allowTimeout = true): void {
    const socket = this.socket;
    if (!socket || this.closeNotified) return;
    if (this.openedAt < 0) {
      if (nowMs - this.connectStartedAt > this.opts.connectTimeoutMs) {
        this.abort(this.gen, 4000, 'connect-timeout', nowMs);
      }
      return;
    }
    if (nowMs - this.lastPingAt >= this.opts.heartbeatIntervalMs) {
      this.lastPingAt = nowMs;
      const id = ++this.pingSeq;
      if (this.send({ type: 'ping', t: id })) {
        this.clock.onPingSent(id, nowMs);
      }
      this.clock.prune(nowMs, this.opts.heartbeatTimeoutMs * 3);
    }
    if (!allowTimeout) return;
    const lastPong = this.clock.lastPongAtMs;
    const baseline = Math.max(
      this.openedAt,
      this.timeoutBaselineAt,
      lastPong === -Infinity ? -Infinity : lastPong,
    );
    if (nowMs - baseline > this.opts.heartbeatTimeoutMs) {
      this.abort(this.gen, 4001, 'heartbeat-timeout', nowMs);
    }
  }

  /**
   * Re-baselines the heartbeat after the tab becomes visible again / network returns.
   * If the previous socket has already been silent longer than the heartbeat timeout
   * while timers were paused (mobile background / fake-alive connection), keep the old
   * baseline so the next tick() immediately aborts and triggers a fresh reconnect.
   * Before the first pong, openedAt is the silence baseline (including openedAt === 0).
   */
  resumeHeartbeat(nowMs: number): void {
    const lastPong = this.clock.lastPongAtMs;
    const baselineAt =
      lastPong !== -Infinity
        ? lastPong
        : this.openedAt >= 0
          ? this.openedAt
          : null;
    if (baselineAt !== null && nowMs - baselineAt > this.opts.heartbeatTimeoutMs) {
      this.timeoutBaselineAt = baselineAt;
    } else {
      this.timeoutBaselineAt = nowMs;
    }
    this.lastPingAt = -Infinity;
    this.clock.prune(nowMs, 0);
  }

  /** Manual close: drops the socket silently, no onClose callback. */
  close(): void {
    this.gen += 1;
    this.closeNotified = true;
    this.detachAndClose();
  }

  /** Aborts the current connection and reports it as a non-manual close. */
  abort(gen: number, code = 4000, reason = 'aborted', nowMs = this.opts.now()): void {
    if (gen !== this.gen) return;
    this.handleClose(gen, code, reason, nowMs);
  }

  private handleClose(gen: number, code: number, reason: string, nowMs: number): void {
    if (gen !== this.gen || this.closeNotified) return;
    this.closeNotified = true;
    this.gen += 1;
    this.detachAndClose();
    this.callbacks.onClose({ gen, code, reason, manual: false }, nowMs);
  }

  private detachAndClose(): void {
    const socket = this.socket;
    this.socket = null;
    this.openedAt = -1;
    this.connectStartedAt = -1;
    if (!socket) return;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    try {
      socket.close();
    } catch {
      // ignore close failures on already-closed sockets
    }
  }

  getMessagesReceived(): number {
    return this.messagesReceived;
  }
}

function nowOr(value: number): number {
  return Number.isFinite(value) ? value : 0;
}
