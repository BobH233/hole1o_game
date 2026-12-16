// 测试公共工具：手动时钟 + 真实 WS 客户端 + 引擎测试布局。

import WebSocket from 'ws';
import {
  PLAYER_COLORS,
  applyDelta,
  createViewFromFull,
  parseServerMessage,
  type ClientMessage,
  type DeltaMessage,
  type EntityDef,
  type FullSnapshot,
  type MatchView,
  type NetEvent,
  type PickupDef,
  type ResultMessage,
  type RoomState,
  type RoundLayout,
  type ServerMessage,
  type WelcomeMessage,
} from '../../shared/protocol';
import { ManualClock } from '../src/clock';
import { defaultTestConfig, type ServerConfig } from '../src/config';
import { buildRoundLayout, mulberry32 } from '../src/layout';
import { Match, type MatchOptions, type MatchSeatConfig, type StepOutput } from '../src/match';
import { GameServer } from '../src/server';

export interface HarnessOptions {
  clock?: ManualClock;
  config?: Partial<ServerConfig>;
  random?: () => number;
  layoutFactory?: (seed: number) => RoundLayout;
  randomBytes?: (n: number) => Buffer;
}

export interface Harness {
  server: GameServer;
  clock: ManualClock;
  url: string;
  port: number;
  clients: TestClient[];
  connect(): Promise<TestClient>;
  advance(ms: number): void;
  advanceFrames(n: number): void;
  close(): Promise<void>;
}

export async function createHarness(opts: HarnessOptions = {}): Promise<Harness> {
  const clock = opts.clock ?? new ManualClock();
  const config = defaultTestConfig({ port: 0, ...(opts.config ?? {}) });
  const server = new GameServer({
    config,
    clock,
    random: opts.random ?? mulberry32(0x1234abcd),
    layoutFactory: opts.layoutFactory ?? buildRoundLayout,
    randomBytes: opts.randomBytes,
  });
  const info = await server.listen(0, '127.0.0.1');
  const url = `ws://127.0.0.1:${info.port}/ws`;
  const clients: TestClient[] = [];
  const harness: Harness = {
    server,
    clock,
    url,
    port: info.port,
    clients,
    async connect() {
      const c = new TestClient(url);
      clients.push(c);
      await c.opened;
      return c;
    },
    advance(ms: number) {
      clock.advance(ms);
    },
    advanceFrames(n: number) {
      clock.advance(n * 50);
    },
    async close() {
      for (const c of clients) {
        try {
          c.ws.terminate();
        } catch {
          /* ignore */
        }
      }
      await server.close();
    },
  };
  return harness;
}

export class TestClient {
  ws: WebSocket;
  opened: Promise<void>;
  messages: ServerMessage[] = [];
  waiters: Array<{ pred: (m: ServerMessage) => boolean; resolve: (m: ServerMessage) => void; from: number }> = [];
  welcome: WelcomeMessage | null = null;
  roomStates: RoomState[] = [];
  roomState: RoomState | null = null;
  full: FullSnapshot | null = null;
  view: MatchView | null = null;
  deltas: DeltaMessage[] = [];
  events: NetEvent[] = [];
  results: ResultMessage[] = [];
  errors: Array<Extract<ServerMessage, { type: 'error' }>> = [];
  left = false;
  closed = false;
  closeCode: number | null = null;
  viewMismatches = 0;
  bytesReceived = 0;
  private closeWaiters: Array<() => void> = [];

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.opened = new Promise((resolve, reject) => {
      this.ws.once('open', () => resolve());
      this.ws.once('error', (err) => reject(err));
    });
    this.ws.on('message', (data) => {
      const text = Buffer.isBuffer(data) ? data.toString('utf8') : Array.isArray(data) ? Buffer.concat(data).toString('utf8') : Buffer.from(data as ArrayBuffer).toString('utf8');
      this.bytesReceived += Buffer.byteLength(text);
      const msg = parseServerMessage(text);
      if (!msg) return;
      this.messages.push(msg);
      this.onMessage(msg);
      this.notifyWaiters(msg, this.messages.length - 1);
    });
    this.ws.on('close', (code) => {
      this.closed = true;
      this.closeCode = code;
      for (const w of this.closeWaiters) w();
      this.closeWaiters = [];
    });
    this.ws.on('error', () => {
      /* close 事件处理 */
    });
  }

  get playerId(): string | null {
    return this.welcome?.playerId ?? this.full?.you.playerId ?? null;
  }
  get roomId(): string | null {
    return this.welcome?.roomId ?? this.full?.roomId ?? null;
  }
  get token(): string | null {
    return this.welcome?.reconnectToken ?? this.full?.you.reconnectToken ?? null;
  }
  get hostId(): string | null {
    return this.roomState?.hostId ?? this.full?.you.hostId ?? this.welcome?.hostId ?? null;
  }

  private onMessage(msg: ServerMessage): void {
    if (msg.type === 'welcome') this.welcome = msg;
    else if (msg.type === 'roomState') {
      this.roomState = msg;
      this.roomStates.push(msg);
    } else if (msg.type === 'full') {
      this.full = msg;
      this.view = createViewFromFull(msg);
    } else if (msg.type === 'delta') {
      this.deltas.push(msg);
      for (const ev of msg.events) this.events.push(ev);
      if (this.view) {
        const res = applyDelta(this.view, msg);
        if (res.ok) {
          this.view = res.view;
          this.events = this.events.slice(); // 保留所有收到的原始事件，视图内 lastEventId 独立
        } else {
          this.viewMismatches += 1;
        }
      }
    } else if (msg.type === 'result') {
      this.results.push(msg);
    } else if (msg.type === 'error') {
      this.errors.push(msg);
    } else if (msg.type === 'left') {
      this.left = true;
    }
  }

  private notifyWaiters(msg: ServerMessage, index: number): void {
    const remaining: typeof this.waiters = [];
    for (const w of this.waiters) {
      if (index >= w.from && w.pred(msg)) {
        w.resolve(msg);
      } else {
        remaining.push(w);
      }
    }
    this.waiters = remaining;
  }

  send(msg: ClientMessage): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  waitFor(pred: (m: ServerMessage) => boolean, timeoutMs = 4000): Promise<ServerMessage> {
    return this.waitForFrom(pred, timeoutMs, 0);
  }

  /** 只匹配调用之后新到达的消息。 */
  waitForNew(pred: (m: ServerMessage) => boolean, timeoutMs = 4000): Promise<ServerMessage> {
    return this.waitForFrom(pred, timeoutMs, this.messages.length);
  }

  private waitForFrom(pred: (m: ServerMessage) => boolean, timeoutMs: number, from: number): Promise<ServerMessage> {
    for (let i = from; i < this.messages.length; i++) {
      if (pred(this.messages[i])) return Promise.resolve(this.messages[i]);
    }
    const where = new Error('waitFor registration');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(new Error(`waitFor timeout (messages=${this.messages.length})\n${where.stack}`));
      }, timeoutMs);
      const waiter = {
        pred,
        from,
        resolve: (m: ServerMessage) => {
          clearTimeout(timer);
          resolve(m);
        },
      };
      this.waiters.push(waiter);
    });
  }

  waitClose(timeoutMs = 4000): Promise<number | null> {
    if (this.closed) return Promise.resolve(this.closeCode);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('waitClose timeout')), timeoutMs);
      this.closeWaiters.push(() => {
        clearTimeout(timer);
        resolve(this.closeCode);
      });
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.ws.close();
    await this.waitClose().catch(() => undefined);
  }
}

/** 等待若干轮事件循环，让 WS 消息送达。 */
export async function flush(turns = 2): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

/** 逐小段推进帧并让真实 WS 套接字排空（避免同步推进整局触发慢客户端背压）。 */
export async function advanceDrained(harness: Harness, frames: number, chunk = 8): Promise<void> {
  let left = frames;
  while (left > 0) {
    const n = Math.min(chunk, left);
    harness.clock.advance(n * 50);
    left -= n;
    await flush(2);
  }
}

export function bytesOutFor(server: GameServer, playerId: string): number {
  for (const c of server.connections) if (c.playerId === playerId) return c.bytesSent;
  return 0;
}


export async function waitUntil(pred: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil timeout');
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
}

// ---------------------------------------------------------------------------
// 引擎测试数据
// ---------------------------------------------------------------------------

const DEFAULT_STARTS: Array<[number, number]> = [
  [-50, -40],
  [-40, 40],
  [40, -40],
  [50, 40],
  [0, -45],
  [0, 45],
  [55, 0],
  [-55, 0],
];

export function testLayout(partial: Partial<RoundLayout> = {}): RoundLayout {
  return {
    version: 'test-layout-1',
    seed: partial.seed ?? 1,
    bounds: partial.bounds ?? { minX: -57, maxX: 76, minZ: -47.8, maxZ: 47.8 },
    entities: partial.entities ?? [],
    pickups: partial.pickups ?? [],
    routes: partial.routes ?? [],
    respawnPoints: partial.respawnPoints ?? [{ id: 'spawn_01', x: 0, z: 0 }],
    initialSpawns:
      partial.initialSpawns ??
      DEFAULT_STARTS.map(([x, z], i) => ({ id: `start_${String(i + 1).padStart(2, '0')}`, x, z })),
    goldSpawns: partial.goldSpawns ?? [],
  };
}

export function makeEntity(partial: Partial<EntityDef> & { id: string; kind: EntityDef['kind'] }): EntityDef {
  return {
    variant: partial.variant ?? partial.kind,
    x: partial.x ?? 0,
    z: partial.z ?? 0,
    rotY: partial.rotY ?? 0,
    size: partial.size ?? 1,
    score: partial.score ?? 100,
    solidR: partial.solidR ?? 0,
    baseY: partial.baseY ?? 0,
    color: partial.color ?? '#ffffff',
    color2: partial.color2,
    label: partial.label,
    ...partial,
  } as EntityDef;
}

export function makePickup(partial: Partial<PickupDef> & { id: string; type: PickupDef['type']; x: number; z: number }): PickupDef {
  return { baseY: 0, ...partial };
}

export function goldEntity(id: string, x: number, z: number): EntityDef {
  return makeEntity({ id, kind: 'gold', x, z, size: 1.75, score: 520, solidR: 0 });
}

export function testSeat(playerId: string, overrides: Partial<MatchSeatConfig> = {}): MatchSeatConfig {
  const theme = PLAYER_COLORS[0];
  return {
    playerId,
    name: playerId,
    isHuman: true,
    colorId: theme.id,
    colorA: theme.colorA,
    colorB: theme.colorB,
    colorC: theme.colorC,
    ...overrides,
  };
}

export function testMatch(overrides: Partial<MatchOptions> & { ids?: string[] } = {}): Match {
  const ids = overrides.ids ?? ['A', 'B'];
  const seats = overrides.seats ?? ids.map((id, i) => testSeat(id, { colorId: PLAYER_COLORS[i % 8].id, ...PLAYER_COLORS[i % 8] }));
  return new Match({
    roomId: overrides.roomId ?? 'TESTRM',
    matchId: overrides.matchId ?? 'm_TEST_1',
    seed: overrides.seed ?? 1,
    layout: overrides.layout ?? testLayout(),
    seats,
  });
}

/** 把洞放到指定位置/半径（仅测试布置用）。 */
export function place(
  match: Match,
  index: number,
  x: number,
  z: number,
  extra: Partial<{ r: number; alive: boolean; shieldUntil: number; score: number; vx: number; vz: number; boostUntil: number; doubleUntil: number; magnetUntil: number; combo: number; comboUntil: number }> = {},
): void {
  const s = match.seats[index];
  s.x = x;
  s.z = z;
  s.vx = extra.vx ?? 0;
  s.vz = extra.vz ?? 0;
  if (extra.r !== undefined) s.r = extra.r;
  if (extra.alive !== undefined) s.alive = extra.alive;
  if (extra.shieldUntil !== undefined) s.shieldUntil = extra.shieldUntil;
  if (extra.score !== undefined) s.score = extra.score;
  if (extra.boostUntil !== undefined) s.boostUntil = extra.boostUntil;
  if (extra.doubleUntil !== undefined) s.doubleUntil = extra.doubleUntil;
  if (extra.magnetUntil !== undefined) s.magnetUntil = extra.magnetUntil;
  if (extra.combo !== undefined) s.combo = extra.combo;
  if (extra.comboUntil !== undefined) s.comboUntil = extra.comboUntil;
}

/** 推进到指定帧（含），返回所有 StepOutput。 */
export function stepTo(
  match: Match,
  targetFrame: number,
  inputsFor?: (frame: number) => Record<string, { moveX: number; moveZ: number }> | undefined,
): StepOutput[] {
  const outs: StepOutput[] = [];
  while (match.tick < targetFrame && match.phase === 'playing') {
    const f = match.tick + 1;
    outs.push(match.stepFrame(f, inputsFor ? inputsFor(f) : undefined));
  }
  return outs;
}

export function eventsOfType<T extends NetEvent['type']>(events: NetEvent[], type: T): Extract<NetEvent, { type: T }>[] {
  return events.filter((e) => e.type === type) as Extract<NetEvent, { type: T }>[];
}

/** 确定性随机字节（仅测试用）。 */
export function deterministicBytes(seed = 7): (n: number) => Buffer {
  const rng = mulberry32(seed);
  return (n: number) => {
    const b = Buffer.alloc(n);
    for (let i = 0; i < n; i++) b[i] = Math.floor(rng() * 256);
    return b;
  };
}
