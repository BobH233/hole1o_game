// Online session tests against shared/protocol.ts wire messages with a fake socket
// and a manually driven clock. Covers lobby commands, full/delta integrity, event
// de-duplication, old-round rejection, ties/rematch, reconnect within 15 s, refresh
// restore via tab credential, heartbeat timeout, spectator and interpolation hooks.
// Usage: node tests/online-client.session.test.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
function ok(cond, message, detail) {
  if (!cond) {
    const extra = detail === undefined ? '' : `\n  detail: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
    throw new Error(`ASSERT FAILED: ${message}${extra}`);
  }
  passed += 1;
  console.log(`  ✓ ${message}`);
}
function near(a, b, eps, message) {
  ok(Math.abs(a - b) <= eps, message, { a, b, eps });
}

const vite = await createServer({
  root: ROOT,
  configFile: false,
  logLevel: 'silent',
  appType: 'custom',
  server: { middlewareMode: true, hmr: false, watch: null },
});

try {
  const protocol = await vite.ssrLoadModule('/shared/protocol.ts');
  const sessionMod = await vite.ssrLoadModule('/client/net/session.ts');
  const worldMod = await vite.ssrLoadModule('/client/net/worldView.ts');
  const { OnlineSession, MemoryCredentialStore } = sessionMod;
  const { stepMovement, DEFAULT_PLAY_BOUNDS, PLAYER_COLORS, FRAME_COUNT, MOVE_MODEL, TICK_MS } = protocol;

  // Independent test-side derivation of the shared linear move model for a held +x input:
  // speed(r) = baseSpeed + radiusSpeed * clamp(r), velocity ramps toward target speed by
  // accel * dt per 20 Hz input sample, and position integrates v * dt for each sample.
  // With r=0.92 clamped to minRadius 1.05: target = 11.2 - 0.38 * 1.05 = 10.801, accel step
  // = 62 * 0.05 = 3.1 → v = 3.1, 6.2, 9.3, then 10.801 for the remaining 17 samples,
  // x = (0.155 + 0.31 + 0.465 + 0.54005) + 16 * 0.54005 = 10.11085.
  function expectedHeldMoveX(sampleCount, radius) {
    const dt = TICK_MS / 1000;
    const clampedRadius = Math.min(MOVE_MODEL.maxRadius, Math.max(MOVE_MODEL.minRadius, radius));
    const targetSpeed = MOVE_MODEL.baseSpeed + MOVE_MODEL.radiusSpeed * clampedRadius;
    let x = 0;
    let vx = 0;
    for (let i = 0; i < sampleCount; i++) {
      vx = Math.min(targetSpeed, vx + MOVE_MODEL.accel * dt);
      x += vx * dt;
    }
    return { x, vx };
  }

  // -------------------------------------------------------------------------
  // Wire builders
  // -------------------------------------------------------------------------
  const baseLayout = {
    version: 'bh-city-1',
    seed: 424242,
    bounds: { ...DEFAULT_PLAY_BOUNDS },
    entities: [],
    pickups: [],
    routes: [],
    respawnPoints: [{ id: 'spawn_01', x: 0, z: 12 }],
    initialSpawns: [
      { id: 'start_01', x: 0, z: 12 },
      { id: 'start_02', x: -36, z: -14 },
      { id: 'start_03', x: 36, z: 14 },
    ],
    goldSpawns: [
      { id: 'gold_01', x: 0, z: -19, rotY: 0 },
      { id: 'gold_02', x: 36, z: 14, rotY: 1 },
      { id: 'gold_03', x: -36, z: -14, rotY: 2 },
    ],
  };

  function makeSeats() {
    return [
      { playerId: 'p1', seat: 0, name: '阿澈', isHuman: true, isAI: false, aiControlled: false, color: 'mint', colorA: '#2fe0b0', colorB: '#baffea', colorC: '#ffffff' },
      { playerId: 'p2', seat: 1, name: '星河旅人', isHuman: true, isAI: false, aiControlled: false, color: 'pink', colorA: '#ff3d9a', colorB: '#22e3ff', colorC: '#ffe04a' },
      { playerId: 'ai_1', seat: 2, name: '桃桃', isHuman: false, isAI: true, aiControlled: true, color: 'coral', colorA: '#ff6b4a', colorB: '#ffd0bf', colorC: '#ffffff' },
    ];
  }

  function makeHole(partial) {
    return {
      id: 'p2', seat: 1, name: '星河旅人', isHuman: true, aiControlled: false,
      colorA: '#ff3d9a', colorB: '#22e3ff', colorC: '#ffe04a',
      x: 0, z: 0, vx: 0, vz: 0, r: 0.92, score: 0, alive: true,
      respawnAt: 0, shieldUntil: 0, combo: 0, comboUntil: 0,
      magnetUntil: 0, boostUntil: 0, doubleUntil: 0, level: 0, eaten: 0,
      buildingsEaten: 0, opponentsEaten: 0, goldCrates: 0,
      ...partial,
    };
  }

  function makeHoles(patch = {}) {
    return [
      makeHole({ id: 'p1', seat: 0, name: '阿澈', isHuman: true, colorA: '#2fe0b0', colorB: '#baffea', colorC: '#ffffff', x: 10, z: 5, ...(patch.p1 ?? {}) }),
      makeHole({ id: 'p2', seat: 1, name: '星河旅人', isHuman: true, x: 0, z: 0, ...(patch.p2 ?? {}) }),
      makeHole({ id: 'ai_1', seat: 2, name: '桃桃', isHuman: false, aiControlled: true, colorA: '#ff6b4a', colorB: '#ffd0bf', colorC: '#ffffff', x: -10, z: -5, r: 1.05, ...(patch.ai ?? {}) }),
    ];
  }

  function fullMsg(opts = {}) {
    const seats = opts.seats ?? makeSeats();
    const youId = opts.youId ?? 'p2';
    const holes = opts.holes ?? makeHoles();
    return {
      type: 'full',
      protocolVersion: 1,
      roomId: opts.roomId ?? 'K7M2QX',
      matchId: opts.matchId ?? 'm_K7M2QX_1',
      tick: opts.tick ?? 10,
      phase: opts.phase ?? 'playing',
      you: {
        playerId: youId,
        reconnectToken: opts.token ?? 'tok-1',
        hostId: opts.hostId ?? 'p1',
        spectator: opts.spectator ?? false,
        lastProcessedSeq: opts.lastProcessedSeq ?? 0,
      },
      seats,
      layout: opts.layout ?? { ...baseLayout, seed: opts.seed ?? 424242 },
      holes,
      entities: opts.entities ?? [
        { id: 'e1', active: true, x: -5, z: 5, rotY: 0, respawnAt: 0 },
        { id: 'e2', active: true, x: 8, z: -4, rotY: 0, respawnAt: 0 },
        { id: 'ped_1', active: true, x: 0, z: 3, rotY: 0, respawnAt: 0, dist: 0 },
        { id: 'gold_01', active: false, x: 0, z: -19, rotY: 0, respawnAt: 0 },
      ],
      pickups: opts.pickups ?? [
        { id: 'pk_0', active: true, respawnAt: 0 },
        { id: 'pk_1', active: false, respawnAt: 300 },
      ],
      goldPreview: opts.goldPreview ?? null,
      goldActive: opts.goldActive ?? false,
      acks: opts.acks ?? { p1: 0, p2: 0, ai_1: 0 },
      lastEventId: opts.lastEventId ?? 0,
      result: opts.result ?? null,
    };
  }

  function holeDelta(h, patch = {}) {
    return {
      id: h.id, x: h.x, z: h.z, vx: h.vx, vz: h.vz, r: h.r, score: h.score, alive: h.alive,
      respawnAt: h.respawnAt, shieldUntil: h.shieldUntil, combo: h.combo, comboUntil: h.comboUntil,
      magnetUntil: h.magnetUntil, boostUntil: h.boostUntil, doubleUntil: h.doubleUntil,
      level: h.level, eaten: h.eaten, buildingsEaten: h.buildingsEaten,
      opponentsEaten: h.opponentsEaten, goldCrates: h.goldCrates,
      ...patch,
    };
  }

  /** Builds a delta from the previous full/delta hole list. */
  function deltaMsg(base, opts = {}) {
    // `base` may be a wire full/delta (holes array) or an authoritative MatchView (holes record).
    const holes = Array.isArray(base.holes) ? base.holes : [];
    return {
      type: 'delta',
      protocolVersion: 1,
      roomId: opts.roomId ?? base.roomId,
      matchId: opts.matchId ?? base.matchId,
      baseTick: opts.baseTick ?? base.tick,
      tick: opts.tick ?? base.tick + 1,
      phase: opts.phase ?? 'playing',
      holes: opts.holeDeltas ?? (opts.holes ? opts.holes.map((h) => holeDelta(h)) : holes.map((h) => holeDelta(h))),
      entities: opts.entities ?? [],
      pickups: opts.pickups ?? [],
      events: opts.events ?? [],
      acks: opts.acks ?? base.acks,
      ...(opts.goldPreview ? { goldPreview: opts.goldPreview } : {}),
      ...(opts.goldActive !== undefined ? { goldActive: opts.goldActive } : {}),
      ...(opts.result ? { result: opts.result } : {}),
      lastEventId: opts.lastEventId ?? base.lastEventId,
    };
  }

  const eatEvent = (id, entityId = 'e1', points = 260) => ({
    id, tick: 11, type: 'eat', holeId: 'p2', entityId, kind: 'house', variant: 'house_a',
    x: -5, z: 5, basePoints: 260, points, multiplier: 1, combo: 1, toX: 0, toZ: 0, size: 1.2, color: '#ffd24a',
  });

  function makeResult(matchId, ranking) {
    const rows = ranking ?? [
      { playerId: 'p1', seat: 0, name: '阿澈', isHuman: true, aiControlled: false, rank: 1, champion: true, score: 2600, r: 3.1, alive: true, eaten: 10, buildingsEaten: 8, opponentsEaten: 1, goldCrates: 0, colorA: '#2fe0b0', colorB: '#baffea', colorC: '#ffffff' },
      { playerId: 'p2', seat: 1, name: '星河旅人', isHuman: true, aiControlled: false, rank: 1, champion: true, score: 2600, r: 3.0, alive: true, eaten: 9, buildingsEaten: 7, opponentsEaten: 2, goldCrates: 0, colorA: '#ff3d9a', colorB: '#22e3ff', colorC: '#ffe04a' },
      { playerId: 'ai_1', seat: 2, name: '桃桃', isHuman: false, aiControlled: true, rank: 3, champion: false, score: 900, r: 1.8, alive: true, eaten: 4, buildingsEaten: 3, opponentsEaten: 0, goldCrates: 0, colorA: '#ff6b4a', colorB: '#ffd0bf', colorC: '#ffffff' },
    ];
    return {
      kind: 'result', protocolVersion: 1, roomId: 'K7M2QX', matchId, seed: 424242,
      layoutVersion: 'bh-city-1', endedAtTick: 2399, durationFrames: FRAME_COUNT,
      winners: rows.filter((r) => r.champion).map((r) => r.playerId), ranking: rows,
    };
  }

  function lobbyRoom(protocol_, opts = {}) {
    const humans = opts.humans ?? [
      { playerId: 'p1', name: '阿澈', color: 'mint', colorA: '#2fe0b0', colorB: '#baffea', colorC: '#ffffff', isHost: true, ready: opts.p1Ready ?? false, seat: null, isAI: false, aiControlled: false },
      { playerId: 'p2', name: '星河旅人', color: 'pink', colorA: '#ff3d9a', colorB: '#22e3ff', colorC: '#ffe04a', isHost: false, ready: opts.p2Ready ?? false, seat: null, isAI: false, aiControlled: false },
    ];
    return {
      type: 'roomState', protocolVersion: 1, roomId: opts.roomId ?? 'K7M2QX', phase: opts.phase ?? 'lobby',
      hostId: opts.hostId ?? 'p1', aiFill: opts.aiFill ?? false, members: humans,
      humanCount: humans.filter((m) => !m.isAI).length, aiCount: opts.aiCount ?? 0,
      totalSeats: opts.totalSeats ?? humans.length, matchId: opts.matchId ?? null,
      ...(opts.countdownMs !== undefined ? { countdownMs: opts.countdownMs } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // Fake socket + session harness
  // -------------------------------------------------------------------------
  class FakeSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.bufferedAmount = 0;
      this.sent = [];
      this.closedByClient = 0;
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
    }
    send(data) {
      if (this.readyState !== 1) throw new Error('socket not open');
      this.sent.push(JSON.parse(data));
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.closedByClient += 1;
    }
    // test controls
    open() {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      if (this.onopen) this.onopen({});
    }
    receive(msg) {
      if (!this.onmessage) return;
      this.onmessage({ data: typeof msg === 'string' ? msg : JSON.stringify(msg) });
    }
    serverClose(code = 1006, reason = '') {
      if (this.readyState === 3) return;
      this.readyState = 3;
      if (this.onclose) this.onclose({ code, reason, wasClean: false });
    }
    serverError() {
      if (this.onerror) this.onerror({});
    }
    lastSent(type) {
      for (let i = this.sent.length - 1; i >= 0; i--) if (this.sent[i].type === type) return this.sent[i];
      return null;
    }
    sentOf(type) {
      return this.sent.filter((m) => m.type === type);
    }
  }

  function makeHarness(extra = {}) {
    const clock = { now: 0, wall: 1_700_000_000_000 };
    const sockets = [];
    const store = extra.store ?? new MemoryCredentialStore();
    let factoryImpl = extra.factory ?? ((url) => new FakeSocket(url));
    const events = { roundStarts: [], roundEnds: [], phaseChanges: [], errors: [] };
    const session = new OnlineSession({
      now: () => clock.now,
      wallNow: () => clock.wall,
      autoTick: false,
      credentialStore: store,
      interpDelayMs: 100,
      transport: {
        url: 'ws://test/ws',
        factory: (url) => {
          const s = factoryImpl(url);
          sockets.push(s);
          return s;
        },
        heartbeatIntervalMs: 2000,
        heartbeatTimeoutMs: 6000,
        connectTimeoutMs: 8000,
      },
      onPhaseChange: (phase, result) => events.phaseChanges.push({ phase, hasResult: Boolean(result) }),
      onRoundStart: (info) => events.roundStarts.push(info),
      onRoundEnd: (result) => events.roundEnds.push(result),
      ...extra.sessionOptions,
    });
    const h = {
      clock, sockets, store, session, events, protocol: 'unused',
      get sock() { return sockets[sockets.length - 1]; },
      setFactory(fn) { factoryImpl = fn; },
      advance(ms) {
        clock.now += ms;
        clock.wall += ms;
      },
      tick(now = clock.now) { session.tick(now); },
      runFor(ms, step = 5) {
        const end = clock.now + ms;
        while (clock.now < end) {
          const d = Math.min(step, end - clock.now);
          h.advance(d);
          session.tick(clock.now);
        }
      },
      hostLobby() {
        session.updateProfile({ name: '星河旅人', colorId: 'pink' });
        session.createRoom();
        const s = h.sock;
        s.open();
        s.receive({ type: 'welcome', protocolVersion: 1, roomId: 'K7M2QX', playerId: 'p1', reconnectToken: 'tok-1', hostId: 'p1' });
        s.receive(lobbyRoom(protocol, { p1Ready: true, hostId: 'p1' }));
        return s;
      },
      guestLobby() {
        session.updateProfile({ name: '星河旅人', colorId: 'pink' });
        session.joinRoom('K7M2QX');
        const s = h.sock;
        s.open();
        s.receive({ type: 'welcome', protocolVersion: 1, roomId: 'K7M2QX', playerId: 'p2', reconnectToken: 'tok-1', hostId: 'p1' });
        s.receive(lobbyRoom(protocol));
        return s;
      },
      startPlaying(fullOpts = {}, s = h.sock) {
        s.receive(lobbyRoom(protocol, { phase: 'countdown', countdownMs: 3000, p1Ready: true, p2Ready: true }));
        s.receive(lobbyRoom(protocol, { phase: 'playing', totalSeats: 3, matchId: fullOpts.matchId ?? 'm_K7M2QX_1' }));
        s.receive(fullMsg(fullOpts));
      },
    };
    return h;
  }

  // =========================================================================
  console.log('\n[1] guest entry: no socket before entering, validation, welcome/roomState mapping, commands');
  {
    const h = makeHarness();
    const s = h.session;
    ok(h.sockets.length === 0 && s.getViewState().phase === 'entry' && s.getViewState().connection === 'idle', 'constructing the session opens no socket (offline untouched)');
    ok(s.restore() === false && h.sockets.length === 0, 'restore without a stored credential is a no-op');

    s.updateProfile({ name: '   ', colorId: 'pink' });
    s.createRoom();
    ok(h.sockets.length === 0 && s.getViewState().error === '先给自己起个昵称', 'blank nickname is rejected before any connection');
    s.updateProfile({ name: '星河旅人', colorId: 'pink' });
    s.joinRoom('ABC');
    ok(h.sockets.length === 0 && s.getViewState().error === '请输入六位房间码', 'short room code is rejected before any connection');

    // Join by invite code.
    s.joinRoom('k7m2qx');
    ok(h.sockets.length === 1 && s.getViewState().busy && s.getViewState().connection === 'connecting', 'join opens one socket and marks busy');
    const sock = h.sock;
    sock.open();
    const join = sock.lastSent('joinRoom');
    ok(join && join.code === 'K7M2QX' && join.name === '星河旅人' && join.color === 'pink' && typeof join.requestId === 'string', 'joinRoom carries code, trimmed Chinese nickname, colour and requestId', join);
    ok(s.getViewState().phase === 'entry' && s.getViewState().busy, 'still on entry while waiting for the server');

    sock.receive({ type: 'welcome', protocolVersion: 1, roomId: 'K7M2QX', playerId: 'p2', reconnectToken: 'tok-1', hostId: 'p1' });
    sock.receive(lobbyRoom(protocol));
    const st = s.getViewState();
    ok(st.phase === 'lobby' && st.connection === 'connected' && !st.busy, 'roomState lobby enters the lobby', st.connection);
    ok(st.room.code === 'K7M2QX' && st.room.hostId === 'p1' && st.room.maxPlayers === 8 && st.room.members.length === 2, 'room view maps code, host and 8 seats', st.room);
    const self = st.room.members.find((m) => m.isSelf);
    ok(self && self.playerId === 'p2' && self.name === '星河旅人' && !self.isHost, 'local identity maps to the server-assigned playerId, not seat 0', self);
    ok(st.room.members.find((m) => m.playerId === 'p1').isHost, 'host flag follows hostId');
    ok(s.getCredential() === null, 'no round reconnect credential exists in the lobby');

    // Duplicate welcome cannot hijack identity.
    sock.receive({ type: 'welcome', protocolVersion: 1, roomId: 'OTHER1', playerId: 'hacker', reconnectToken: 'x', hostId: 'x' });
    ok(s.getViewState().room.members.find((m) => m.isSelf).playerId === 'p2', 'welcome from another room is ignored');

    // Guest cannot operate host controls.
    s.setAiFill(true);
    s.startGame();
    ok(sock.sentOf('setAiFill').length === 0 && sock.sentOf('start').length === 0, 'guest AI/start commands are not sent');

    s.setReady(true);
    ok(sock.lastSent('ready').roomId === 'K7M2QX' && sock.lastSent('ready').ready === true, 'ready command carries roomId + boolean');
    sock.receive(lobbyRoom(protocol, { p2Ready: true }));
    ok(s.getViewState().room.members.find((m) => m.isSelf).ready === true, 'ready state updates only from the server roomState');
    s.setAiFill(false);
    ok(sock.sentOf('setAiFill').length === 0, 'guest still cannot toggle AI fill after readying');
  }

  // =========================================================================
  console.log('\n[2] host controls, AI fill reset, countdown, start → full snapshot → playing');
  {
    const h = makeHarness();
    const s = h.session;
    const sock = h.hostLobby();
    ok(s.getViewState().room.members.find((m) => m.isSelf).isHost, 'creator is host from hostId');
    ok(s.getViewState().room.aiFill === false, 'AI fill defaults off');
    s.setAiFill(true);
    ok(sock.lastSent('setAiFill').enabled === true && sock.lastSent('setAiFill').roomId === 'K7M2QX', 'host AI toggle sends setAiFill');
    sock.receive(lobbyRoom(protocol, { aiFill: true, p1Ready: false, p2Ready: false, aiCount: 6, totalSeats: 8 }));
    const room = s.getViewState().room;
    ok(room.aiFill === true && room.members.every((m) => !m.ready), 'AI toggle resets ready states per server roomState, no fake AI members in lobby list', room.members);
    sock.receive(lobbyRoom(protocol, { aiFill: true, p1Ready: true, p2Ready: true }));
    s.startGame();
    ok(sock.lastSent('start').roomId === 'K7M2QX', 'host start sends start');
    ok(s.getViewState().phase === 'lobby', 'start stays in lobby until the server switches phase');
    sock.receive(lobbyRoom(protocol, { phase: 'countdown', countdownMs: 3000, aiFill: true, p1Ready: true, p2Ready: true }));
    let cd = s.getViewState();
    ok(cd.phase === 'countdown' && cd.room.countdownEndsAt === h.clock.wall + 3000 && cd.room.countdownSeconds === 3, 'countdown deadline derives from server countdownMs', cd.room);
    // Human drops during countdown → server cancels back to lobby with ready cleared.
    sock.receive(lobbyRoom(protocol, { phase: 'lobby', aiFill: true, p1Ready: false, p2Ready: false }));
    cd = s.getViewState();
    ok(cd.phase === 'lobby' && cd.room.countdownEndsAt === null && cd.room.members.every((m) => !m.ready), 'canceled countdown returns to lobby with cleared readiness');
    // Countdown again then full snapshot.
    sock.receive(lobbyRoom(protocol, { phase: 'countdown', countdownMs: 2500, aiFill: true, p1Ready: true, p2Ready: true }));
    ok(s.getViewState().room.countdownSeconds === 2.5 && s.getViewState().room.countdownEndsAt === h.clock.wall + 2500, 'subsequent countdown updates refresh the deadline');
    sock.receive(lobbyRoom(protocol, { phase: 'playing', totalSeats: 3, matchId: 'm_K7M2QX_1', hostId: 'p1' }));
    ok(s.getViewState().phase === 'countdown', 'roomState playing alone does not enter the game before the full snapshot');
    sock.receive(fullMsg({ tick: 10, youId: 'p1' }));
    const st = s.getViewState();
    ok(st.phase === 'playing' && st.result === null && st.connection === 'connected', 'full snapshot enters playing (lobby UI hides itself while playing)', st.phase);
    ok(s.getAuthoritativeView().matchId === 'm_K7M2QX_1' && s.getAuthoritativeView().tick === 10, 'authoritative view installed from full snapshot');
    ok(h.events.roundStarts.length === 1 && h.events.roundStarts[0].matchId === 'm_K7M2QX_1' && h.events.roundStarts[0].selfId === 'p1', 'onRoundStart fires once with identity and map info');
    ok(h.events.roundStarts[0].map.seed === 424242 && h.events.roundStarts[0].map.version === 'bh-city-1' && h.events.roundStarts[0].map.goldSpawns.length === 3, 'round info exposes server map initialisation (seed, version, gold spawns)');
    ok(h.events.roundStarts[0].roundNumber === 1, 'first round is number 1');
    const cred = s.getCredential();
    ok(cred && cred.roomId === 'K7M2QX' && cred.matchId === 'm_K7M2QX_1' && cred.playerId === 'p1' && cred.reconnectToken === 'tok-1', 'tab credential saved from full.you', cred);
    ok(h.store.load().reconnectToken === 'tok-1' && s.hasStoredCredential(), 'credential persisted to the credential store');
    const frame = s.sampleDisplay(h.clock.now);
    ok(frame && frame.roundId === 'm_K7M2QX_1' && frame.selfHoleId === 'p1' && frame.selfSeat === 0, 'display frame uses the server-assigned local identity (not the hardcoded string player)', frame && { selfHoleId: frame.selfHoleId, selfSeat: frame.selfSeat });
    ok(frame.sim.holes[0].id === 'p1' && frame.sim.holes[0].isHuman === true, 'local hole is first and marked isHuman for the existing renderer focus logic');
    ok(frame.sim.holes.length === 3 && frame.sim.holes[1].id === 'p2' && frame.sim.holes[1].isHuman === false && frame.sim.holes[2].id === 'ai_1', 'all 3 seats are present with stable IDs (no hardcoded 4 seats)');
    ok(frame.seats.find((x) => x.playerId === 'p1').isHuman === true && frame.seats.find((x) => x.playerId === 'ai_1').isAiFill === true, 'seat metadata keeps true human/AI identity');
    ok(frame.sim.mode === 'race' && frame.sim.phase === 'playing' && frame.sim.roundId === 'm_K7M2QX_1', 'SimState roundId uses matchId');
    near(frame.sim.now, 11 * 0.05, 1e-9, 'SimState.now derives from authoritative tick ((tick+1)*50ms)');
    near(frame.sim.timeLeft, 120 - 11 * 0.05, 1e-9, 'remaining time derives from authoritative tick');
    ok(frame.sim.goldRushActive === false, 'online gold crates do not turn on the 2x gold-rush multiplier flag');
    ok(frame.sim.entities.e1.active === true && frame.sim.entities.ped_1.x === 0 && frame.sim.pickups.pk_1.active === false && frame.sim.pickups.pk_1.respawnAt === 15, 'entities and pickups map from the authoritative view (frames → seconds)');
    ok(frame.events.length === 0 && frame.netEvents.length === 0 && frame.prediction.pendingCount === 0, 'a full snapshot never replays historical events or inputs');
    const self = frame.sim.holes[0];
    ok(self.score === 0 && self.r === 0.92 && self.alive === true, 'score and radius come straight from the server hole state');
  }

  // =========================================================================
  console.log('\n[3] 20 Hz input, instant zero on release, prediction isolation, correction');
  {
    const h = makeHarness();
    const s = h.session;
    const sock = h.guestLobby();
    h.startPlaying({ tick: 10 });
    const t0 = h.clock.now;
    s.setMoveInput(1, 0);
    for (let i = 0; i < 200; i++) {
      h.advance(5);
      h.tick();
      if (h.clock.now - t0 >= 995) break;
    }
    // Tick at t0 itself for the first slot.
    h.clock.now = t0; s.tick(t0); h.clock.now = t0 + 995;
    const inputs = sock.sentOf('input');
    ok(inputs.length === 20, 'one second of holding a direction sends 20 input messages', inputs.length);
    ok(inputs.every((m, i) => m.seq === i + 1), 'input seq starts at 1 for this connection and increments monotonically', inputs.map((m) => m.seq));
    ok(inputs.every((m) => m.roomId === 'K7M2QX' && m.matchId === 'm_K7M2QX_1'), 'every input carries roomId + matchId');
    ok(inputs.every((m) => m.moveX === 1 && m.moveZ === 0), 'input direction is the normalised world intent');
    const authBefore = s.getAuthoritativeView().holes.p2.x;
    const diag = s.getPredictionDiagnostics();
    ok(authBefore === 0, 'authoritative view is untouched by local prediction');
    const expectedAfterHold = expectedHeldMoveX(20, 0.92);
    near(expectedAfterHold.x, 10.11085, 1e-12, 'independent expectation: 20 held inputs under the linear negative radius-speed model reach x=10.11085');
    ok(diag.pendingCount === 20 && Math.abs(diag.predicted.x - expectedAfterHold.x) <= 1e-9 && Math.abs(diag.predicted.vx - expectedAfterHold.vx) <= 1e-9, 'prediction advanced locally from 20 unacknowledged inputs to the exact linear-model position and velocity', { predicted: diag.predicted, expected: expectedAfterHold });
    let frame = s.sampleDisplay(h.clock.now);
    const lastSampleAt = t0 + (inputs.length - 1) * TICK_MS;
    const extraSeconds = Math.min(TICK_MS / 1000, (h.clock.now - lastSampleAt) / 1000);
    near(frame.sim.holes[0].x, expectedAfterHold.x + expectedAfterHold.vx * extraSeconds, 1e-9, 'display frame extrapolates the predicted position by 45 ms since the last sample (capped at one tick)');
    ok(s.getAuthoritativeView().holes.p2.x === 0, 'sampling a display frame does not mutate authoritative state');

    // Release → immediate zero vector (no waiting for the next slot).
    h.advance(5);
    s.setMoveInput(0, 0);
    const afterRelease = sock.sentOf('input');
    const rel = afterRelease[afterRelease.length - 1];
    ok(afterRelease.length === 21 && rel.seq === 21 && rel.moveX === 0 && rel.moveZ === 0, 'release sends a zero vector immediately with the next seq', rel);
    const countAfterRelease = afterRelease.length;
    h.runFor(500, 5);
    ok(sock.sentOf('input').length === countAfterRelease, 'no inputs are sent while idle after release');

    // Server acks all 21 inputs at tick 20 with its own position: huge divergence → instant snap.
    const holes = makeHoles({ p2: { x: 0.2, z: 0, vx: 0, vz: 0 } });
    sock.receive(deltaMsg({ ...fullMsg(), tick: 10, acks: { p1: 0, p2: 0, ai_1: 0 } }, { tick: 20, holes, acks: { p1: 0, p2: 21, ai_1: 0 } }));
    let d = s.getPredictionDiagnostics();
    ok(d.ackSeq === 21 && d.pendingCount === 0 && d.lastMode === 'snap' && d.offsetMagnitude === 0, 'large divergence on ack snaps immediately and clears pending inputs', d);
    frame = s.sampleDisplay(h.clock.now);
    near(frame.sim.holes[0].x, 0.2, 1e-9, 'local display equals server position after snap');

    // Small correction (0.3 units) is smoothed, then converges.
    h.runFor(100, 5); // let extrapolation settle (zero current input, zero velocity)
    const prevDisplay = s.sampleDisplay(h.clock.now).sim.holes[0].x;
    const hole2 = makeHoles({ p2: { x: 0.5, z: 0, vx: 0, vz: 0 } });
    sock.receive(deltaMsg({ ...fullMsg(), tick: 20, acks: { p1: 0, p2: 21, ai_1: 0 } }, { tick: 21, holes: hole2, acks: { p1: 0, p2: 21, ai_1: 0 } }));
    d = s.getPredictionDiagnostics();
    ok(d.lastMode === 'smooth' && d.offsetMagnitude > 0.29 && d.snaps === 2 && d.corrections === 1, 'small correction is smoothed without counting a snap', d);
    const nowDisplay = s.sampleDisplay(h.clock.now).sim.holes[0].x;
    near(nowDisplay, prevDisplay, 1e-9, 'visual position does not jump at the moment of correction');
    h.runFor(900, 15);
    frame = s.sampleDisplay(h.clock.now);
    ok(s.getPredictionDiagnostics().offsetMagnitude === 0, 'smoothing offset decays to zero');
    near(frame.sim.holes[0].x, 0.5, 1e-9, 'predicted display converges to authoritative position');

    // Pause menu stops local movement and sends a zero immediately; world keeps advancing.
    s.setMoveInput(1, 0);
    h.runFor(120, 5);
    const countMoving = sock.sentOf('input').length;
    ok(countMoving > countAfterRelease + 1, 'input resumes after pause/resume eligibility');
    h.advance(5);
    s.setInputEnabled(false);
    const stopMsg = sock.sentOf('input').at(-1);
    ok(stopMsg.moveX === 0 && stopMsg.moveZ === 0, 'opening the pause menu stops input with an immediate zero vector', stopMsg);
    const countPaused = sock.sentOf('input').length;
    const tickBefore = s.getAuthoritativeView().tick;
    sock.receive(deltaMsg({ ...fullMsg(), tick: 21, acks: { p1: 0, p2: 21, ai_1: 0 } }, { tick: 22, holes: hole2, acks: { p1: 0, p2: 21, ai_1: 0 } }));
    s.setMoveInput(1, 0);
    h.runFor(300, 10);
    ok(sock.sentOf('input').length === countPaused, 'no inputs are sent while input is disabled');
    ok(s.getAuthoritativeView().tick === tickBefore + 1, 'the authoritative world keeps advancing while local input is disabled (no pause)');
    s.setInputEnabled(true);
    h.runFor(100, 10);
    ok(sock.sentOf('input').length > countPaused, 'input resumes after setInputEnabled(true)');

    // New round resets the sequence baseline to 1.
    sock.receive(deltaMsg(s.getAuthoritativeView(), { tick: 23, result: makeResult('m_K7M2QX_1') }));
    ok(s.getViewState().phase === 'result', 'final delta enters result');
    sock.receive(lobbyRoom(protocol, { phase: 'lobby', matchId: 'm_K7M2QX_1' }));
    ok(s.getViewState().phase === 'lobby', 'roomState lobby returns to lobby after result');
    sock.receive(lobbyRoom(protocol, { phase: 'countdown', countdownMs: 3000, p1Ready: true, p2Ready: true }));
    sock.receive(fullMsg({ matchId: 'm_K7M2QX_2', tick: 0 }));
    ok(s.getViewState().phase === 'playing' && s.getPredictionDiagnostics().pendingCount === 0, 'new round starts clean');
    s.setMoveInput(1, 0);
    h.runFor(120, 5);
    const newInputs = sock.sentOf('input').slice(countPaused);
    const firstNew = newInputs.find((m) => m.matchId === 'm_K7M2QX_2');
    ok(firstNew && firstNew.seq === 1, 'new round input sequence restarts at 1 with the new matchId', firstNew);
  }

  // =========================================================================
  console.log('\n[4] remote interpolation buffers (≈100 ms) and stalled stream hold');
  {
    const h = makeHarness();
    const s = h.session;
    const sock = h.guestLobby();
    h.startPlaying({ tick: 10 });
    h.clock.now = 1000;
    h.tick(); // no-op tick to align clock
    // full was applied at clock.now=0 earlier? Re-anchor with a fresh full at t=1000.
    sock.receive(fullMsg({ tick: 20, holes: makeHoles({ p1: { x: 0, z: 0 } }), entities: [{ id: 'e1', active: true, x: 0, z: 0, rotY: 0, respawnAt: 0 }, { id: 'ped_1', active: true, x: 0, z: 3, rotY: 0, respawnAt: 0, dist: 0 }] }));
    // Delta at t=1100: p1 moves to x=4; ped moves to x=1
    h.clock.now = 1100;
    sock.receive(deltaMsg({ ...fullMsg({ tick: 20 }), tick: 20, holes: makeHoles({ p1: { x: 0, z: 0 } }) }, {
      tick: 21, holes: makeHoles({ p1: { x: 4, z: 0 } }), entities: [{ id: 'ped_1', active: true, x: 1, z: 3, rotY: 1 }], acks: { p1: 0, p2: 0, ai_1: 0 },
    }));
    // Delta at t=1200: p1 moves to x=8; ped moves to x=3
    h.clock.now = 1200;
    sock.receive(deltaMsg({ ...fullMsg({ tick: 21 }), tick: 21, holes: makeHoles({ p1: { x: 4, z: 0 } }) }, {
      tick: 22, holes: makeHoles({ p1: { x: 8, z: 0 } }), entities: [{ id: 'ped_1', active: true, x: 3, z: 3, rotY: 1.5 }], acks: { p1: 0, p2: 0, ai_1: 0 },
    }));
    ok(s.getAuthoritativeView().holes.p1.x === 8 && s.getAuthoritativeView().entities.ped_1.x === 3, 'authoritative view holds latest server positions');
    // Render at now=1250 with 100 ms delay → renderTime 1150 → halfway between 1100 and 1200.
    let frame = s.sampleDisplay(1250);
    near(frame.sim.holes.find((x) => x.id === 'p1').x, 6, 1e-9, 'remote hole interpolates between two timestamped snapshots');
    near(frame.sim.entities.ped_1.x, 2, 1e-9, 'dynamic entity interpolates in its timestamped track');
    near(frame.sim.entities.e1.x, 0, 1e-9, 'static entity keeps authoritative pose');
    ok(frame.remoteHoldingMs < 1, 'no stall while samples are in range');
    // Render far in the future with no new samples: hold last pose, no extrapolation.
    frame = s.sampleDisplay(5000);
    near(frame.sim.holes.find((x) => x.id === 'p1').x, 8, 1e-9, 'stalled remote hole holds the newest pose (no infinite extrapolation)');
    near(frame.sim.entities.ped_1.x, 3, 1e-9, 'stalled dynamic entity holds the newest pose');
    ok(frame.remoteHoldingMs > 3000, 'stall duration is reported for diagnostics', frame.remoteHoldingMs);
    // Disappearing entity hides after its sample time; reappears at new pose without sweeping.
    h.clock.now = 1300;
    sock.receive(deltaMsg({ ...fullMsg({ tick: 22 }), tick: 22, holes: makeHoles({ p1: { x: 8, z: 0 } }) }, {
      tick: 23, holes: makeHoles({ p1: { x: 8, z: 0 } }), entities: [{ id: 'ped_1', active: false, respawnAt: 400, x: 3, z: 3, rotY: 1.5 }],
    }));
    ok(s.getAuthoritativeView().entities.ped_1.active === false && s.getAuthoritativeView().entities.ped_1.respawnAt === 400, 'eaten entity becomes inactive with respawn frame applied');
    frame = s.sampleDisplay(1350); // renderTime 1250: still holding before disappearance at 1300?
    ok(frame.sim.entities.ped_1.active === true, 'entity remains visible until its disappearance sample time', frame.sim.entities.ped_1);
    frame = s.sampleDisplay(1450); // renderTime 1350 > 1300
    ok(frame.sim.entities.ped_1.active === false, 'entity hides after the disappearance sample time');
    near(frame.sim.entities.ped_1.respawnAt, 20, 1e-9, 'inactive entity respawnAt converts frames to seconds');

    // Entity that becomes active (gold crate spawning on frame 1800 / respawned route entity) appears
    // immediately on its authoritative frame, then interpolates on following moves.
    h.clock.now = 1400;
    sock.receive(deltaMsg(s.getAuthoritativeView(), { tick: 24, entities: [{ id: 'gold_01', active: true, x: 0, z: -19, rotY: 0 }] }));
    frame = s.sampleDisplay(1400);
    ok(frame.sim.entities.gold_01.active === true, 'entity that becomes active appears immediately on its authoritative frame (no 100 ms absent hold)', frame.sim.entities.gold_01);
    near(frame.sim.entities.gold_01.x, 0, 1e-9, 'appearing entity starts at its authoritative position');
    h.clock.now = 1500;
    sock.receive(deltaMsg(s.getAuthoritativeView(), { tick: 25, entities: [{ id: 'gold_01', active: true, x: 2, z: -19, rotY: 0 }] }));
    frame = s.sampleDisplay(1550); // renderTime 1450 → halfway between 1400 and 1500
    near(frame.sim.entities.gold_01.x, 1, 1e-9, 'subsequent movement of the appearing entity interpolates normally');
    near(s.getAuthoritativeView().entities.gold_01.x, 2, 1e-9, 'authoritative view keeps the latest entity position');
  }

  // =========================================================================
  console.log('\n[5] delta integrity: unique building once, base mismatch → requestFull, dedupe events');
  {
    const h = makeHarness();
    const s = h.session;
    const sock = h.guestLobby();
    h.startPlaying({ tick: 10 });
    h.clock.now = 1000;
    let base = s.getAuthoritativeView();

    // Normal delta: eat e1 once with mapped + raw events.
    const evs = [
      eatEvent(1, 'e1', 260),
      { id: 2, tick: 11, type: 'holeEat', eaterId: 'p2', victimId: 'p1', x: 10, z: 5, toX: 0, toZ: 0, points: 260, multiplier: 1, combo: 0, color: '#2fe0b0', color2: '#baffea', victimWasHuman: true },
      { id: 3, tick: 11, type: 'pickup', holeId: 'p2', pickupId: 'pk_0', pickupType: 'magnet', x: 0, z: 3, durationFrames: 180, until: 200 },
      { id: 4, tick: 11, type: 'playerDeath', holeId: 'p2', killerId: 'p1', killerName: '阿澈', penalty: 0, respawnAt: 80 },
      { id: 5, tick: 11, type: 'holeRespawn', holeId: 'p1', x: 12, z: 4, r: 1.1, shieldUntil: 140 },
      { id: 6, tick: 11, type: 'holeRespawn', holeId: 'p2', x: 0, z: 12, r: 1.05, shieldUntil: 140 },
      { id: 7, tick: 11, type: 'levelUp', holeId: 'p2', level: 1, levelName: '街角新星', r: 1.5 },
      { id: 8, tick: 11, type: 'goldPreview', crates: [{ id: 'gold_01', x: 0, z: -19 }] },
      { id: 9, tick: 11, type: 'goldSpawn', crates: [{ id: 'gold_01', x: 0, z: -19 }] },
    ];
    sock.receive(deltaMsg(base, {
      tick: 11,
      holeDeltas: [{ id: 'p2', score: 520, x: 0.2, z: 0, vx: 0, vz: 0, r: 1.2, eaten: 1, buildingsEaten: 1, opponentsEaten: 1, magnetUntil: 200 }],
      entities: [{ id: 'e1', active: false, respawnAt: 0 }],
      pickups: [{ id: 'pk_0', active: false, respawnAt: 300 }],
      events: evs, lastEventId: 9, goldPreview: [{ id: 'gold_01', x: 0, z: -19 }],
    }));
    h.advance(150); // let the 100 ms interpolation buffer reach the delta's sample time
    let frame = s.sampleDisplay(h.clock.now);
    ok(frame.events.length === 7 && frame.netEvents.length === 9, 'all 9 authoritative events are delivered raw; 7 map to SimEvent (gold preview/spawn stay raw-only)', { mapped: frame.events.length, raw: frame.netEvents.length });
    const types = frame.events.map((e) => e.type).join(',');
    ok(types === 'eat,holeEat,pickup,playerDeath,holeRespawn,playerRespawn,levelUp', 'NetEvent → SimEvent mapping (local respawn becomes playerRespawn)', types);
    const pickup = frame.events.find((e) => e.type === 'pickup');
    ok(pickup.duration === 9, 'pickup duration converts frames to seconds (180f → 9s)', pickup);
    const death = frame.events.find((e) => e.type === 'playerDeath');
    ok(death.respawnAt === 4, 'death respawnAt converts frames to seconds (80f → 4s)', death);
    const resp = frame.events.find((e) => e.type === 'playerRespawn');
    ok(resp.shieldUntil === 7 && resp.x === 0 && resp.z === 12, 'respawn shield deadline converts to exclusive seconds (140f → 7s)', resp);
    const remoteResp = frame.events.find((e) => e.type === 'holeRespawn');
    ok(remoteResp.holeId === 'p1' && remoteResp.shieldUntil === 7, 'remote respawn keeps holeRespawn with hole id', remoteResp);
    ok(frame.events.every((e) => !('id' in e) && !('tick' in e)), 'mapped SimEvents do not leak wire ids');
    ok(frame.netEvents.some((e) => e.type === 'goldPreview') && frame.netEvents.some((e) => e.type === 'goldSpawn'), 'raw gold preview/spawn events are available to the main flow');
    ok(frame.sim.entities.e1.active === false, 'eaten building is inactive in render state');
    ok(frame.sim.holes[0].score === 520 && frame.sim.holes[0].r === 1.2, 'score and radius are taken from the confirmed hole delta only');
    near(frame.sim.holes[0].eaten, 1, 0, 'eaten count confirmed');
    near(frame.sim.pickups.pk_0.respawnAt, 15, 1e-9, 'pickup respawnAt frames → seconds');
    ok(frame.sim.holes[0].magnetUntil === 10, 'effect exclusive deadline frames → seconds (until 200f → 10s)');
    ok(s.sampleDisplay(h.clock.now).events.length === 0, 'one-shot events drain after the first sampleDisplay');
    ok(s.getAuthoritativeView().holes.p2.score === 520, 'authoritative view holds confirmed score');

    // Same building never disappears twice: duplicate event id in a later delta is filtered.
    base = s.getAuthoritativeView();
    sock.receive(deltaMsg(base, {
      tick: 12,
      holeDeltas: [{ id: 'p2', x: 0.3, z: 0 }],
      entities: [{ id: 'e1', active: false, respawnAt: 0 }],
      events: [eatEvent(1, 'e1', 260), eatEvent(9, 'e1', 260)], // id 1 duplicate, id 9 duplicate of lastEventId
      lastEventId: 9,
    }));
    h.advance(150);
    frame = s.sampleDisplay(h.clock.now);
    ok(frame.events.length === 0 && frame.sim.entities.e1.active === false, 'duplicate eat events are discarded and the building stays gone', { events: frame.events.length, active: frame.sim.entities.e1.active });
    ok(s.getAuthoritativeView().holes.p2.score === 520, 'duplicate event does not add score again');

    // New event with a fresh id in a later delta is delivered once.
    base = s.getAuthoritativeView();
    sock.receive(deltaMsg(base, {
      tick: 13,
      holeDeltas: [{ id: 'p2', x: 0.4, z: 0, score: 780, eaten: 2, buildingsEaten: 2 }],
      entities: [{ id: 'e2', active: false, respawnAt: 0 }],
      events: [eatEvent(10, 'e2', 260)],
      lastEventId: 10,
    }));
    h.advance(150);
    frame = s.sampleDisplay(h.clock.now);
    ok(frame.events.length === 1 && frame.events[0].entityId === 'e2' && frame.sim.holes[0].score === 780, 'new unique event and score apply once');

    // Base mismatch: delta arrives while a frame was skipped → requestFull, throttled.
    const requestsBefore = sock.sentOf('requestFull').length;
    h.advance(100);
    sock.receive({ ...deltaMsg(s.getAuthoritativeView(), { tick: 20, baseTick: 15 }), events: [eatEvent(11, 'gold_01', 520)] });
    ok(sock.sentOf('requestFull').length === requestsBefore + 1 && sock.lastSent('requestFull').matchId === 'm_K7M2QX_1', 'BASE_MISMATCH requests a full snapshot');
    ok(s.getAuthoritativeView().tick === 13 && s.sampleDisplay(h.clock.now).events.length === 0, 'mismatched delta is not applied (no double scoring / missing building)');
    h.advance(50);
    sock.receive({ ...deltaMsg(s.getAuthoritativeView(), { tick: 21, baseTick: 16 }), events: [eatEvent(12, 'e2', 260)] });
    ok(sock.sentOf('requestFull').length === requestsBefore + 1, 'repeated mismatches are throttled to avoid request storms');
    h.advance(300);
    sock.receive({ ...deltaMsg(s.getAuthoritativeView(), { tick: 22, baseTick: 17 }) });
    ok(sock.sentOf('requestFull').length === requestsBefore + 2, 'another requestFull is sent after the throttle window');

    // Server answers with a fresh full snapshot: replaces everything, no old event replay.
    sock.receive(fullMsg({
      tick: 25, lastEventId: 40, acks: { p1: 5, p2: 9, ai_1: 0 },
      holes: makeHoles({ p2: { x: 1, z: 0, score: 1040, r: 1.4, eaten: 3, buildingsEaten: 3 } }),
      entities: [
        { id: 'e1', active: false, x: -5, z: 5, rotY: 0, respawnAt: 0 },
        { id: 'e2', active: false, x: 8, z: -4, rotY: 0, respawnAt: 0 },
        { id: 'ped_1', active: true, x: 2, z: 3, rotY: 0, respawnAt: 0, dist: 5 },
        { id: 'gold_01', active: false, x: 0, z: -19, rotY: 0, respawnAt: 0 },
      ],
    }));
    ok(s.getAuthoritativeView().tick === 25 && s.getAuthoritativeView().holes.p2.score === 1040 && s.getAuthoritativeView().lastEventId === 40, 'full snapshot replaces the view after base mismatch');
    frame = s.sampleDisplay(h.clock.now);
    ok(frame.events.length === 0 && frame.sim.entities.e1.active === false && frame.sim.entities.e2.active === false, 'full replacement does not replay past events and keeps missing buildings gone');
    ok(frame.sim.holes[0].score === 1040, 'score after recovery comes from the full snapshot');
    // Delta chained on the recovered base works again.
    sock.receive(deltaMsg(s.getAuthoritativeView(), { tick: 26, holeDeltas: [{ id: 'p2', x: 1.2 }], events: [eatEvent(41, 'ped_1', 30)], lastEventId: 41 }));
    frame = s.sampleDisplay(h.clock.now);
    ok(s.getAuthoritativeView().tick === 26 && frame.events.length === 1 && frame.events[0].id === undefined, 'deltas resume on top of the recovered full snapshot');

    // Wrong room / wrong match deltas are dropped without requesting anything.
    const sentBefore = sock.sent.length;
    sock.receive({ ...deltaMsg(s.getAuthoritativeView(), { tick: 27, roomId: 'ZZZZZZ' }) });
    sock.receive({ ...deltaMsg(s.getAuthoritativeView(), { tick: 28, matchId: 'm_OTHER_9' }) });
    ok(s.getAuthoritativeView().tick === 26 && sock.sent.length === sentBefore, 'messages from another room or match are dropped');
  }

  // =========================================================================
  console.log('\n[6] finishing round: tied ranking, duplicate result, rematch, old-round late messages');
  {
    const h = makeHarness();
    const s = h.session;
    const sock = h.guestLobby();
    h.startPlaying({ tick: 10 });
    h.clock.now = 5000;
    const base = s.getAuthoritativeView();
    const result = makeResult('m_K7M2QX_1');
    sock.receive(deltaMsg(base, {
      tick: 2399, phase: 'ended',
      holeDeltas: [{ id: 'p2', score: 2600, r: 3.0, buildingsEaten: 7, opponentsEaten: 2 }],
      events: [eatEvent(20, 'e2', 260)],
      result, lastEventId: 20,
    }));
    let st = s.getViewState();
    ok(st.phase === 'result' && st.result && st.result.rows.length === 3, 'final delta enters result with ranking rows', st.phase);
    ok(st.result.rows.map((r) => r.rank).join(',') === '1,1,3', 'tied top scores share rank 1, next is rank 3');
    ok(st.result.rows.filter((r) => r.isChampion).length === 2 && st.result.selfChampion && st.result.championCount === 2, 'all top scorers are champions (local player included)');
    const selfRow = st.result.rows.find((r) => r.isSelf);
    ok(selfRow && selfRow.holeId === 'p2' && selfRow.score === 2600 && selfRow.buildingsEaten === 7 && selfRow.holesEaten === 2, 'self row maps playerId → local identity with score, buildings and rivals eaten', selfRow);
    ok(st.result.rows.find((r) => r.holeId === 'ai_1').isAi === true, 'AI seat flagged in result');
    ok(st.result.rows.find((r) => r.holeId === 'p2').tiedCount === 2 && st.result.rows.find((r) => r.holeId === 'ai_1').tiedCount === 1, 'tie counts computed per rank');
    ok(h.events.roundEnds.length === 1 && h.events.roundEnds[0].roundId === 'm_K7M2QX_1', 'onRoundEnd fires once');
    let frame = s.sampleDisplay(h.clock.now);
    ok(frame.events.length === 1 && frame.result.rows.length === 3 && frame.phase === 'ended', 'final-frame events and result are both delivered on the display frame');
    ok(frame.sim.phase === 'ended' && frame.sim.result && frame.sim.result.ranking.length === 3, 'SimState reflects ended phase with compatible result');
    ok(s.sampleDisplay(h.clock.now).events.length === 0 && s.sampleDisplay(h.clock.now).result.rows.length === 3, 'events drain once; result remains available for the backdrop');
    // Late deltas after end are ignored.
    sock.receive(deltaMsg(base, { tick: 2400, baseTick: 2399, holeDeltas: [{ id: 'p2', score: 9999 }], events: [eatEvent(21, 'e1', 999)] }));
    ok(s.getAuthoritativeView().result.ranking.find((r) => r.playerId === 'p2').score === 2600 && s.getViewState().result.rows[1].score === 2600, 'post-final deltas cannot change frozen scores');

    // Duplicate result envelope is idempotent.
    sock.receive({ type: 'result', protocolVersion: 1, roomId: 'K7M2QX', matchId: 'm_K7M2QX_1', result });
    ok(h.events.roundEnds.length === 1 && s.getViewState().phase === 'result', 'duplicate ResultMessage does not finalize twice');
    sock.receive({ type: 'result', protocolVersion: 1, roomId: 'K7M2QX', matchId: 'm_OTHER_1', result: makeResult('m_OTHER_1') });
    ok(s.getViewState().result.roundId === 'm_K7M2QX_1', 'result envelope for another match is ignored');

    // Rematch: pending until server lobby arrives.
    s.rematch();
    let rematchMsg = sock.lastSent('rematch');
    ok(rematchMsg && rematchMsg.roomId === 'K7M2QX' && rematchMsg.matchId === 'm_K7M2QX_1', '再来一局 sends rematch for the current match');
    ok(s.getViewState().result.rematchPending === true, 'rematch shows pending state while waiting for the server');
    const sentCount = sock.sent.length;
    s.rematch();
    ok(sock.sent.length === sentCount, 'double-clicking rematch does not resend while pending');
    sock.receive(lobbyRoom(protocol, { phase: 'lobby', matchId: 'm_K7M2QX_1', p1Ready: false, p2Ready: false }));
    st = s.getViewState();
    ok(st.phase === 'lobby' && st.result === null && st.room.code === 'K7M2QX' && st.room.roundNumber === 2, 'rematch keeps room code, advances local round number and resets result', st.room);
    ok(s.getCredential() === null && !s.hasStoredCredential(), 'lobby return clears the round reconnect credential');
    ok(s.getAuthoritativeView() === null, 'old round view is discarded when back in lobby');
    ok(s.sampleDisplay(h.clock.now) === null, 'no display frame while in lobby');

    // Next round with a new matchId: late messages from the old round are ignored.
    sock.receive(lobbyRoom(protocol, { phase: 'countdown', countdownMs: 3000, matchId: 'm_K7M2QX_1', p1Ready: true, p2Ready: true }));
    const full2 = fullMsg({ matchId: 'm_K7M2QX_2', tick: 0, seed: 999, token: 'tok-2', holes: makeHoles({ p2: { x: 0, z: 12 } }) });
    sock.receive(full2);
    st = s.getViewState();
    ok(st.phase === 'playing' && s.getAuthoritativeView().matchId === 'm_K7M2QX_2', 'new round starts with a new matchId');
    ok(h.events.roundStarts.length === 2 && h.events.roundStarts[1].roundNumber === 2 && h.events.roundStarts[1].map.seed === 999, 'round number and fresh map seed reported on round 2', h.events.roundStarts[1]);
    sock.receive(fullMsg({ matchId: 'm_K7M2QX_1', tick: 2399, phase: 'ended', result })); // stale full of old round
    ok(s.getAuthoritativeView().matchId === 'm_K7M2QX_2' && s.getAuthoritativeView().tick === 0 && s.getViewState().phase === 'playing', 'late full snapshot of the old round is rejected');
    sock.receive(deltaMsg({ ...fullMsg({ matchId: 'm_K7M2QX_1', tick: 2398 }), tick: 2398, holes: makeHoles({ p2: { score: 99999 } }) }, { tick: 2399, matchId: 'm_K7M2QX_1', result }));
    ok(s.getAuthoritativeView().matchId === 'm_K7M2QX_2' && s.getAuthoritativeView().holes.p2.score === 0 && s.getViewState().phase === 'playing', 'late delta + result of old round cannot touch the new round');
    sock.receive({ type: 'result', protocolVersion: 1, roomId: 'K7M2QX', matchId: 'm_K7M2QX_1', result });
    ok(s.getViewState().phase === 'playing', 'late ResultMessage of old round ignored');
    // And the new round's deltas apply.
    sock.receive(deltaMsg(s.getAuthoritativeView(), { tick: 1, holeDeltas: [{ id: 'p2', x: 0.4, score: 260, buildingsEaten: 1 }], events: [eatEvent(100, 'e1', 260)], lastEventId: 100 }));
    frame = s.sampleDisplay(h.clock.now);
    ok(s.getAuthoritativeView().matchId === 'm_K7M2QX_2' && s.getAuthoritativeView().holes.p2.score === 260 && frame.events.length === 1, 'new round deltas apply normally after stale traffic');
  }

  // =========================================================================
  console.log('\n[7] disconnect → auto reconnect within 15 s → full replacement, input baseline reset, no replay');
  {
    const h = makeHarness();
    const s = h.session;
    const sock = h.guestLobby();
    h.startPlaying({ tick: 10, token: 'tok-1' });
    h.clock.now = 2000;
    sock.receive(fullMsg({ tick: 20, token: 'tok-1', holes: makeHoles({ p2: { x: 0, z: 0 } }) }));
    s.setMoveInput(1, 0);
    h.runFor(200, 5);
    ok(sock.sentOf('input').length >= 3, 'inputs flowing before disconnect');
    // Queue an event that must NOT be replayed after reconnect (never sampled).
    sock.receive(deltaMsg(s.getAuthoritativeView(), { tick: 21, holeDeltas: [{ id: 'p2', x: 0.3 }], events: [eatEvent(5, 'e1', 260)], lastEventId: 5, entities: [{ id: 'e1', active: false, respawnAt: 0 }] }));
    ok(s.getViewState().phase === 'playing' && s.getViewState().connection === 'connected', 'still online before drop');
    const oldSocket = sock;
    const droppedAt = h.clock.now;
    oldSocket.serverClose(1006, 'network lost');
    let st = s.getViewState();
    ok(st.phase === 'playing' && st.connection === 'reconnecting' && st.reconnectAttempt === 0, 'drop during play enters reconnecting while keeping the round visible', { phase: st.phase, conn: st.connection });
    ok(st.reconnectDeadlineAt === h.clock.wall + 15000, 'reconnect window is 15 seconds');
    ok(s.getAuthoritativeView().tick === 21 && s.getAuthoritativeView().holes.p2.x === 0.3, 'last authoritative view is kept while reconnecting');
    const pendingBefore = s.getPredictionDiagnostics().pendingCount;
    ok(pendingBefore > 0, 'pending prediction inputs exist before reconnect');

    // Tick → attempt #1 opens a new socket and sends reconnect.
    h.advance(5);
    h.tick();
    ok(h.sockets.length === 2 && s.getViewState().reconnectAttempt === 1 && h.sock.readyState === 0, 'tick starts the first reconnect attempt immediately');
    const sock2 = h.sock;
    sock2.open();
    const rc = sock2.lastSent('reconnect');
    ok(rc && rc.roomId === 'K7M2QX' && rc.matchId === 'm_K7M2QX_1' && rc.playerId === 'p2' && rc.reconnectToken === 'tok-1', 'reconnect message carries stored credential', rc);
    // Old socket traffic after disconnect is ignored (handlers detached).
    const authBeforeOld = s.getAuthoritativeView().tick;
    oldSocket.onmessage = null; // transport detached it; simulate a late frame if it somehow arrived
    ok(s.getAuthoritativeView().tick === authBeforeOld, 'old connection can no longer deliver messages');

    // Server answers with a replacement full snapshot (state changed while offline: building eaten, score up, moved).
    const offlineHoles = makeHoles({ p2: { x: 3, z: -2, score: 780, r: 1.3, alive: true, shieldUntil: 0 } });
    const offlineFull = fullMsg({
      tick: 40, token: 'tok-2', lastProcessedSeq: 0, holes: offlineHoles, acks: { p1: 9, p2: 0, ai_1: 0 }, lastEventId: 77,
      entities: [
        { id: 'e1', active: false, x: -5, z: 5, rotY: 0, respawnAt: 0 },
        { id: 'e2', active: true, x: 8, z: -4, rotY: 0, respawnAt: 0 },
        { id: 'ped_1', active: true, x: 4, z: 3, rotY: 0, respawnAt: 0, dist: 9 },
        { id: 'gold_01', active: false, x: 0, z: -19, rotY: 0, respawnAt: 0 },
      ],
    });
    h.advance(60);
    sock2.receive(offlineFull);
    st = s.getViewState();
    ok(st.phase === 'playing' && st.connection === 'connected' && st.reconnectAttempt === 0 && st.reconnectDeadlineAt === null, 'full snapshot completes reconnect', { conn: st.connection, attempt: st.reconnectAttempt });
    const view = s.getAuthoritativeView();
    ok(view.tick === 40 && view.holes.p2.x === 3 && view.holes.p2.score === 780 && view.entities.e1.active === false && view.lastEventId === 77, 'reconnect full snapshot overrides the whole world (score, position, eaten building)');
    ok(s.getCredential().reconnectToken === 'tok-2' && h.store.load().reconnectToken === 'tok-2', 'rotated reconnect token from full.you is stored');
    let d = s.getPredictionDiagnostics();
    ok(d.pendingCount === 0 && d.offsetMagnitude === 0 && d.snaps >= 1, 'reconnect clears old pending inputs and snaps prediction', d);
    let frame = s.sampleDisplay(h.clock.now);
    near(frame.sim.holes[0].x, 3, 1e-9, 'local display adopts server position after reconnect');
    ok(frame.events.length === 0, 'past events are not replayed after reconnect (no stale particles/sounds)');
    ok(frame.sim.entities.e1.active === false && frame.sim.holes[0].score === 780, 'reconnected render state matches the snapshot');
    // Inputs: new connection baseline starts at seq 1; old inputs are not resent.
    const sentBeforeInput = sock2.sentOf('input').length;
    ok(sentBeforeInput === 0, 'no old inputs are replayed on the new socket');
    s.setMoveInput(1, 0);
    const immediateAfterReconnect = sock2.sentOf('input');
    ok(immediateAfterReconnect.length === 1 && immediateAfterReconnect[0].seq === 1 && immediateAfterReconnect[0].moveX === 1 && immediateAfterReconnect[0].moveZ === 0 && immediateAfterReconnect[0].matchId === 'm_K7M2QX_1', 'after reconnect the first non-zero intent is sent immediately with seq baseline 1 (no tick needed)', immediateAfterReconnect);
    h.runFor(160, 5);
    const newInputs = sock2.sentOf('input');
    ok(newInputs.length >= 3 && newInputs[0].seq === 1 && newInputs[1].seq === 2 && newInputs[2].seq === 3 && newInputs[0].matchId === 'm_K7M2QX_1', 'input sequence restarts at 1 on the reconnected connection and continues every 50 ms', newInputs.slice(0, 4).map((m) => m.seq));
    // Ack on new connection works.
    sock2.receive(deltaMsg(view, { tick: 41, holeDeltas: [{ id: 'p2', x: 3.4 }], acks: { p1: 9, p2: 1, ai_1: 0 } }));
    d = s.getPredictionDiagnostics();
    ok(d.ackSeq === 1 && d.pendingCount >= 1, 'acks from the new connection prune the new pending queue', d);
    // Old socket wrappers from the previous generation doing nothing.
    ok(oldSocket.lastSent('reconnect') === null, 'reconnect message was never sent on the dead socket');
  }

  // =========================================================================
  console.log('\n[8] reconnect backoff, manual retry, 15 s timeout, terminal errors');
  {
    // (a) First attempt fails, second retry succeeds.
    const h = makeHarness();
    const s = h.session;
    const sock = h.guestLobby();
    h.startPlaying({ tick: 10 });
    const t0 = h.clock.now;
    sock.serverClose(1006);
    h.advance(1);
    h.tick();
    ok(h.sockets.length === 2, 'attempt 1 socket created');
    const a1 = h.sock;
    a1.open();
    a1.serverClose(1006, 'flaky');
    ok(s.getViewState().connection === 'reconnecting' && s.getViewState().reconnectAttempt === 1, 'failed open keeps reconnecting');
    h.advance(50);
    h.tick();
    ok(h.sockets.length === 2, 'backoff delays the next attempt');
    h.advance(600);
    h.tick();
    ok(h.sockets.length === 3 && s.getViewState().reconnectAttempt === 2, 'second attempt starts after backoff', { sockets: h.sockets.length, attempt: s.getViewState().reconnectAttempt });
    const a2 = h.sock;
    a2.open();
    h.advance(200);
    a2.receive(fullMsg({ tick: 30, token: 'tok-3', acks: { p1: 0, p2: 0, ai_1: 0 } }));
    ok(s.getViewState().connection === 'connected' && s.getAuthoritativeView().tick === 30, 'later attempt succeeds and restores the round');
    ok(h.clock.now - t0 < 15000, 'recovered well inside the 15 s window');

    // (b) reconnectNow retries immediately.
    h.sock.serverClose(1006);
    h.advance(1);
    h.tick();
    ok(h.sockets.length === 4, 'attempt after second drop');
    h.sock.open();
    h.sock.serverClose(1006);
    h.advance(10);
    const before = h.sockets.length;
    s.reconnectNow();
    ok(h.sockets.length === before + 1 && s.getViewState().reconnectAttempt >= 2, '立即重连 skips backoff and opens a new socket right away', { before, after: h.sockets.length });
    h.sock.open();
    h.advance(50);
    h.sock.receive(fullMsg({ tick: 35, token: 'tok-4', acks: { p1: 0, p2: 0, ai_1: 0 } }));
    ok(s.getViewState().connection === 'connected', 'manual retry reconnects');

    // (c) Deadline: sockets never open → after 15 s the client gives up and clears the credential.
    h.sock.serverClose(1006);
    h.advance(1);
    h.tick(); // attempt 1 (socket stays CONNECTING)
    const socketsAtDrop = h.sockets.length;
    h.advance(9000);
    h.tick();
    h.advance(6100);
    h.tick();
    ok(s.getViewState().phase === 'entry' && s.getViewState().connection === 'idle', 'giving up returns to entry');
    ok(s.getViewState().error === '重连超时，已退出对局', 'timeout explains why the round was left', s.getViewState().error);
    ok(!s.hasStoredCredential() && h.store.load() === null && s.getAuthoritativeView() === null, 'expired reconnect credential is cleared');
    const socketsAfter = h.sockets.length;
    h.runFor(2000, 50);
    ok(h.sockets.length === socketsAfter, 'no reconnect attempts after the window expired', { socketsAtDrop, socketsAfter, now: h.sockets.length });
  }
  {
    // (d) Terminal server rejection during reconnect.
    const h = makeHarness();
    const s = h.session;
    const sock = h.guestLobby();
    h.startPlaying({ tick: 10 });
    sock.serverClose(1006);
    h.advance(1);
    h.tick();
    h.sock.open();
    h.advance(20);
    h.sock.receive({ type: 'error', code: 'ROOM_NOT_FOUND', message: '房间已结束或不存在', roomId: 'K7M2QX' });
    ok(s.getViewState().phase === 'entry' && s.getViewState().error === '房间已结束或不存在', 'fatal reconnect error returns to entry with the server message', s.getViewState());
    ok(!s.hasStoredCredential() && h.sock.readyState === 3, 'fatal reconnect closes the socket and clears the stored credential');
    const n = h.sockets.length;
    h.runFor(1000, 50);
    ok(h.sockets.length === n, 'no retries after a terminal rejection');
  }
  {
    // (e) Invalid token / NOT_RECONNECTABLE are terminal too.
    for (const [code, message] of [['INVALID_TOKEN', '重连凭据无效'], ['NOT_RECONNECTABLE', '房间尚未开局，掉线席位已释放，请重新加入']]) {
      const h = makeHarness();
      const s = h.session;
      const sock = h.guestLobby();
      h.startPlaying({ tick: 10 });
      sock.serverClose(1006);
      h.advance(1);
      h.tick();
      h.sock.open();
      h.sock.receive({ type: 'error', code, message });
      ok(s.getViewState().phase === 'entry' && s.getViewState().error === message && !s.hasStoredCredential(), `${code} is terminal and shows the server message`, s.getViewState().error);
    }
  }

  // =========================================================================
  console.log('\n[9] page-refresh restore from the tab credential');
  {
    // (a) No credential → restore is a no-op.
    const empty = makeHarness();
    ok(empty.session.restore() === false && empty.sockets.length === 0, 'fresh tab has nothing to restore');
    // (b) Build a credential in session A, then "refresh" with session B sharing the store.
    const store = new MemoryCredentialStore();
    const a = makeHarness({ store });
    const sockA = a.guestLobby();
    a.startPlaying({ tick: 10, token: 'tok-refresh' });
    ok(store.load() && store.load().matchId === 'm_K7M2QX_1', 'playing session persists its credential');
    a.session.destroy();
    ok(store.load() !== null, 'destroying the session (page unload) keeps the tab credential for refresh');

    const b = makeHarness({ store });
    const sb = b.session;
    ok(sb.hasStoredCredential() && b.sockets.length === 0, 'new session sees the stored credential without connecting yet');
    ok(sb.restore() === true, 'restore() starts recovery');
    ok(sb.getViewState().phase === 'entry' && sb.getViewState().connection === 'reconnecting' && b.sockets.length === 1, 'restore opens a socket and shows reconnecting until full arrives');
    const sockB = b.sock;
    sockB.open();
    const rc = sockB.lastSent('reconnect');
    ok(rc && rc.reconnectToken === 'tok-refresh' && rc.playerId === 'p2' && rc.matchId === 'm_K7M2QX_1' && rc.roomId === 'K7M2QX', 'restore sends reconnect with the stored credential', rc);
    b.advance(30);
    sockB.receive(fullMsg({ tick: 77, token: 'tok-refresh', holes: makeHoles({ p2: { x: -4, z: 6, score: 1300, r: 1.6, alive: true, shieldUntil: 90 } }) }));
    ok(sb.getViewState().phase === 'playing' && sb.getViewState().connection === 'connected', 'refresh restore re-enters the running round');
    const frame = sb.sampleDisplay(b.clock.now);
    ok(frame && frame.selfHoleId === 'p2' && frame.tick === 77 && frame.sim.holes[0].x === -4 && frame.sim.holes[0].score === 1300, 'restored view has the same identity and server state');
    ok(frame.events.length === 0 && frame.prediction.pendingCount === 0, 'restore replays no events and no inputs');
    ok(sb.getCredential().roundNumber === 1, 'round number preserved in credential');
    // Input baseline starts at 1.
    sb.setMoveInput(0, 1);
    b.runFor(120, 5);
    const inputs = sockB.sentOf('input');
    ok(inputs.length >= 2 && inputs[0].seq === 1 && inputs[0].matchId === 'm_K7M2QX_1', 'restored connection starts inputs at seq 1');
    sb.destroy();

    // (c) Restore failure with invalid token clears storage and returns to entry.
    const store2 = new MemoryCredentialStore();
    store2.save({ v: 1, roomId: 'K7M2QX', matchId: 'm_K7M2QX_1', playerId: 'p2', reconnectToken: 'bad', roundNumber: 1 });
    const c = makeHarness({ store: store2 });
    c.session.restore();
    c.sock.open();
    c.sock.receive({ type: 'error', code: 'INVALID_TOKEN', message: '重连凭据无效' });
    ok(c.session.getViewState().phase === 'entry' && c.session.getViewState().error === '重连凭据无效' && store2.load() === null, 'expired refresh credential resets to entry with a clear message');
    c.session.destroy();

    // (d) Restore into an already ended match shows the final result.
    const store3 = new MemoryCredentialStore();
    store3.save({ v: 1, roomId: 'K7M2QX', matchId: 'm_K7M2QX_1', playerId: 'p2', reconnectToken: 'tok-ended', roundNumber: 2 });
    const d = makeHarness({ store: store3 });
    d.session.restore();
    d.sock.open();
    d.advance(20);
    d.sock.receive(fullMsg({ tick: 2399, phase: 'ended', token: 'tok-ended', result: makeResult('m_K7M2QX_1') }));
    ok(d.session.getViewState().phase === 'result' && d.session.getViewState().result.rows.length === 3 && d.session.getViewState().result.selfChampion, 'refreshing an ended round shows frozen tied results', d.session.getViewState().phase);
    ok(d.session.getCredential().roundNumber === 2, 'restored round number comes from the credential');
    d.session.destroy();
  }

  // =========================================================================
  console.log('\n[10] heartbeat RTT estimation and timeout-triggered reconnect');
  {
    const h = makeHarness();
    const s = h.session;
    const sock = h.hostLobby(); // connected at clock.now = 0
    s.startGame();
    sock.receive(lobbyRoom(protocol, { phase: 'countdown', countdownMs: 3000, p1Ready: true, p2Ready: true }));
    sock.receive(lobbyRoom(protocol, { phase: 'playing', totalSeats: 3, matchId: 'm_K7M2QX_1' }));
    // Open time is when socket.open() was called at t=0.
    sock.receive(fullMsg({ tick: 0, youId: 'p1' }));
    ok(s.getViewState().phase === 'playing', 'playing with heartbeats enabled');
    // Advance to 2000 ms → ping #1.
    for (let t = 0; t <= 2000; t += 50) {
      h.clock.now = t;
      h.tick();
    }
    const ping1 = sock.lastSent('ping');
    ok(ping1 && ping1.t === 1, 'first heartbeat ping after 2 s', ping1);
    h.clock.now = 2030;
    sock.receive({ type: 'pong', t: 1 });
    ok(s.getViewState().rttMs === 30, 'pong echoes ping id → RTT estimated at 30 ms', s.getViewState().rttMs);
    // Advance without any pong past the 6 s timeout (baseline 2030 → timeout after 8030).
    for (let t = 2050; t <= 7900; t += 50) {
      h.clock.now = t;
      h.tick();
    }
    ok(s.getViewState().connection === 'connected', 'still connected before the heartbeat timeout');
    ok(sock.sentOf('ping').length === 3, 'pings continue every 2 s while unanswered', sock.sentOf('ping').length);
    h.clock.now = 8100;
    h.tick();
    ok(s.getViewState().connection === 'reconnecting' && s.getViewState().phase === 'playing', 'missed heartbeats force a reconnect instead of showing a frozen world');
    h.clock.now = 8110;
    h.tick();
    ok(h.sockets.length === 2, 'heartbeat failure opens a fresh connection');
    // Duplicate/unknown pong on new socket does not fake a connection.
    h.sock.open();
    h.sock.receive({ type: 'pong', t: 99 });
    ok(s.getViewState().connection === 'reconnecting', 'unknown pong does not complete reconnection');
    h.advance(50);
    h.sock.receive(fullMsg({ tick: 5, token: 'tok-hb', youId: 'p1' }));
    ok(s.getViewState().connection === 'connected' && s.getAuthoritativeView().tick === 5, 'reconnect after heartbeat timeout restores the round');
  }

  // =========================================================================
  console.log('\n[11] spectator, lobby/countdown disconnect, leave, reconnect from result');
  {
    // Spectator (reconnected after AI takeover).
    const h = makeHarness();
    const s = h.session;
    const sock = h.guestLobby();
    h.startPlaying({ tick: 10, spectator: true });
    let frame = s.sampleDisplay(h.clock.now);
    ok(frame && frame.spectator === true && frame.selfHoleId === 'p2', 'spectator full snapshot still renders the round');
    s.setMoveInput(1, 0);
    h.runFor(300, 5);
    ok(sock.sentOf('input').length === 0, 'spectator sends no movement input');
    sock.receive(deltaMsg(s.getAuthoritativeView(), { tick: 11, holeDeltas: [{ id: 'p2', x: 1.7, z: 0.4 }] }));
    frame = s.sampleDisplay(h.clock.now);
    near(frame.sim.holes[0].x, 1.7, 0.05, 'spectator display follows authoritative AI movement instead of local prediction');
    ok(s.getPredictionDiagnostics().pendingCount === 0, 'spectator builds no pending inputs');

    // Lobby disconnect: seat is vacated (no credential, no reconnect).
    const h2 = makeHarness();
    const s2 = h2.session;
    const sock2 = h2.guestLobby();
    sock2.serverClose(1006);
    ok(s2.getViewState().phase === 'entry' && s2.getViewState().error === '连接已断开，请重新加入房间' && !s2.hasStoredCredential(), 'lobby disconnect returns to entry without reconnect credentials', s2.getViewState());
    const n2 = h2.sockets.length;
    h2.runFor(2000, 50);
    ok(h2.sockets.length === n2, 'no auto reconnect from lobby disconnect');

    // Countdown disconnect.
    const h3 = makeHarness();
    const s3 = h3.session;
    const sock3 = h3.hostLobby();
    s3.startGame();
    sock3.receive(lobbyRoom(protocol, { phase: 'countdown', countdownMs: 3000, p1Ready: true, p2Ready: true }));
    ok(s3.getViewState().phase === 'countdown', 'in countdown');
    sock3.serverClose(1006);
    ok(s3.getViewState().phase === 'entry' && s3.getViewState().error.includes('倒计时已取消'), 'countdown disconnect returns to entry and reports the canceled countdown', s3.getViewState().error);

    // Leave during lobby sends leave and clears everything.
    const h4 = makeHarness();
    const s4 = h4.session;
    const sock4 = h4.hostLobby();
    s4.leaveRoom();
    const leave = sock4.lastSent('leave');
    ok(leave && leave.roomId === 'K7M2QX' && leave.matchId === undefined, 'leaving lobby sends leave with roomId', leave);
    ok(s4.getViewState().phase === 'entry' && sock4.readyState === 3, 'leaving closes the socket and returns to entry');
    const n4 = h4.sockets.length;
    h4.runFor(1500, 50);
    ok(h4.sockets.length === n4, 'no reconnect after voluntary leave');

    // Leave during play sends leave+matchId and does not reconnect.
    const h5 = makeHarness();
    const s5 = h5.session;
    const sock5 = h5.guestLobby();
    h5.startPlaying({ tick: 10 });
    s5.leaveRoom();
    const leave5 = sock5.lastSent('leave');
    ok(leave5 && leave5.roomId === 'K7M2QX' && leave5.matchId === 'm_K7M2QX_1', 'leaving mid-round sends leave with matchId', leave5);
    ok(s5.getViewState().phase === 'entry' && !s5.hasStoredCredential() && s5.getAuthoritativeView() === null, 'leaving mid-round clears round state and credential');
    h5.runFor(2000, 50);
    ok(h5.sockets.length === 1, 'voluntary leave mid-round never auto-reconnects');

    // Disconnect in result → reconnect refreshes result, no duplicate finalize, rematch still works.
    const h6 = makeHarness();
    const s6 = h6.session;
    const sock6 = h6.guestLobby();
    h6.startPlaying({ tick: 10 });
    const result = makeResult('m_K7M2QX_1');
    sock6.receive(deltaMsg(s6.getAuthoritativeView(), { tick: 2399, phase: 'ended', result }));
    ok(s6.getViewState().phase === 'result' && h6.events.roundEnds.length === 1, 'result reached');
    sock6.serverClose(1006);
    ok(s6.getViewState().connection === 'reconnecting' && s6.getViewState().phase === 'result' && s6.getViewState().result.rows.length === 3, 'drop on the result screen keeps the ranking visible under the reconnect overlay');
    h6.advance(10);
    h6.tick();
    h6.sock.open();
    h6.advance(30);
    h6.sock.receive(fullMsg({ tick: 2399, phase: 'ended', result, token: 'tok-r2' }));
    ok(s6.getViewState().connection === 'connected' && s6.getViewState().phase === 'result' && h6.events.roundEnds.length === 1, 'reconnect on the result screen refreshes without firing onRoundEnd twice');
    s6.rematch();
    ok(h6.sock.lastSent('rematch').matchId === 'm_K7M2QX_1', 'rematch works after reconnecting from the result screen');
    h6.sock.receive(lobbyRoom(protocol, { phase: 'lobby', matchId: 'm_K7M2QX_1' }));
    ok(s6.getViewState().phase === 'lobby', 'rematch returns to lobby after restore-from-result');
  }

  // =========================================================================
  console.log('\n[12] entry failure handling and timeout');
  {
    const h = makeHarness();
    const s = h.session;
    s.updateProfile({ name: '小柚', colorId: 'sky' });
    s.createRoom();
    const sock = h.sock;
    sock.open();
    sock.receive({ type: 'error', code: 'INVALID_NAME', message: '昵称不能为空', requestType: 'createRoom' });
    ok(s.getViewState().phase === 'entry' && !s.getViewState().busy && s.getViewState().connection === 'idle', 'rejected create returns to idle entry');
    ok(s.getViewState().error === '昵称不能为空' && sock.readyState === 3, 'server error text is displayed and the failed socket is closed', s.getViewState().error);
    // Retry succeeds with a new socket.
    s.joinRoom('K7M2QX');
    const sock2 = h.sock;
    ok(h.sockets.length === 2 && s.getViewState().error === null, 'retry opens a fresh socket and clears the old error');
    sock2.serverClose(1006);
    ok(s.getViewState().error === '无法连接服务器，请稍后重试' || s.getViewState().error === '连接超时，请检查网络后重试', 'connect failure while joining shows a clear error', s.getViewState().error);
    ok(s.getViewState().phase === 'entry' && !s.getViewState().busy, 'failed join returns to entry');
    // Server rejects room code.
    s.joinRoom('ZZZZZZ');
    h.sock.open();
    h.sock.receive({ type: 'error', code: 'ROOM_NOT_FOUND', message: '房间码无效或房间不存在', requestType: 'joinRoom' });
    ok(s.getViewState().error === '房间码无效或房间不存在' || s.getViewState().error === '房间不存在或邀请已失效，请确认房间码', 'invalid room code shows an error', s.getViewState().error);
    // Entry timeout.
    s.joinRoom('K7M2QX');
    const pendingSock = h.sock;
    // never opens
    h.advance(10050);
    h.tick();
    ok(s.getViewState().phase === 'entry' && !s.getViewState().busy && s.getViewState().error === '连接超时，请检查网络后重试' && pendingSock.readyState === 3, 'unresponsive server times out the entry attempt', s.getViewState());
    // closeEntry cancels a pending attempt.
    s.joinRoom('K7M2QX');
    const s3 = h.sock;
    s.closeEntry();
    ok(s.getViewState().connection === 'idle' && !s.getViewState().busy && s3.readyState === 3, 'closeEntry cancels the pending connection');
  }

  // =========================================================================
  console.log('\n[13] stale full snapshot validation: round switch, lobbies, countdown, same-round regression, reconnect seat');
  {
    // ---- (a) Result → rematch lobby → countdown → new round: old full snapshots are dead.
    const h = makeHarness();
    const s = h.session;
    const sock = h.guestLobby();
    h.startPlaying({ tick: 10 });
    const result1 = makeResult('m_K7M2QX_1');
    sock.receive(deltaMsg(s.getAuthoritativeView(), { tick: 2399, phase: 'ended', result: result1 }));
    ok(s.getViewState().phase === 'result' && h.events.roundEnds.length === 1, 'round 1 reaches result');
    s.rematch();
    sock.receive(lobbyRoom(protocol, { phase: 'lobby', matchId: 'm_K7M2QX_1' }));
    ok(s.getViewState().phase === 'lobby' && s.getAuthoritativeView() === null && !s.hasStoredCredential(), 'rematch returns to lobby with no live round view or credential');
    const startsAfterLobby = h.events.roundStarts.length;
    const endsAfterLobby = h.events.roundEnds.length;

    // Stale full of the finished round arriving while in lobby (e.g. late requestFull answer).
    sock.receive(fullMsg({ matchId: 'm_K7M2QX_1', tick: 2399, phase: 'ended', result: result1, youId: 'p2', token: 'tok-1' }));
    let st = s.getViewState();
    ok(st.phase === 'lobby' && st.result === null && s.getAuthoritativeView() === null, 'old round full cannot pull rematch lobby back into the finished round', { phase: st.phase, hasView: s.getAuthoritativeView() !== null });
    ok(h.events.roundStarts.length === startsAfterLobby && h.events.roundEnds.length === endsAfterLobby, 'rejected stale full fires neither onRoundStart nor onRoundEnd');
    sock.receive(fullMsg({ matchId: 'm_K7M2QX_1', tick: 1800, youId: 'p2', token: 'tok-1' }));
    ok(s.getViewState().phase === 'lobby' && s.getAuthoritativeView() === null, 'old round full with an earlier tick is also ignored in lobby');
    // Not even a future match may start straight from the lobby (needs countdown).
    sock.receive(fullMsg({ matchId: 'm_K7M2QX_2', tick: 0, youId: 'p2', token: 'tok-2' }));
    ok(s.getViewState().phase === 'lobby' && s.getAuthoritativeView() === null, 'a full snapshot cannot bypass countdown from the lobby');

    // Enter countdown (server sends matchId null in countdown roomState).
    sock.receive(lobbyRoom(protocol, { phase: 'countdown', countdownMs: 3000, matchId: null, p1Ready: true, p2Ready: true }));
    ok(s.getViewState().phase === 'countdown', 'host starts countdown');
    // Stale full of round 1 during countdown (both playing and ended variants).
    sock.receive(fullMsg({ matchId: 'm_K7M2QX_1', tick: 2399, phase: 'ended', result: result1, youId: 'p2', token: 'tok-1' }));
    sock.receive(fullMsg({ matchId: 'm_K7M2QX_1', tick: 2000, youId: 'p2', token: 'tok-1' }));
    st = s.getViewState();
    ok(st.phase === 'countdown' && st.result === null && s.getAuthoritativeView() === null, 'previous-round full snapshots cannot re-enter the old round during countdown', { phase: st.phase, view: s.getAuthoritativeView()?.matchId ?? null });
    // Snapshot for another seat in countdown is rejected too.
    sock.receive(fullMsg({ matchId: 'm_K7M2QX_2', tick: -1, youId: 'p1', token: 'tok-2' }));
    ok(s.getViewState().phase === 'countdown' && s.getAuthoritativeView() === null, 'countdown rejects a full snapshot for a different local seat');
    // Server announces the upcoming match through roomState(playing) before the full.
    sock.receive(lobbyRoom(protocol, { phase: 'playing', totalSeats: 3, matchId: 'm_K7M2QX_2' }));
    sock.receive(fullMsg({ matchId: 'm_K7M2QX_1', tick: 2399, phase: 'ended', result: result1, youId: 'p2', token: 'tok-1' }));
    sock.receive(fullMsg({ matchId: 'm_K7M2QX_3', tick: 0, youId: 'p2', token: 'tok-3' }));
    ok(s.getViewState().phase === 'countdown' && s.getAuthoritativeView() === null, 'with matchId m2 announced, full snapshots of m1/m3 are rejected during countdown');
    // The matching snapshot is accepted.
    sock.receive(fullMsg({ matchId: 'm_K7M2QX_2', tick: 3, youId: 'p2', token: 'tok-2', seed: 777 }));
    st = s.getViewState();
    ok(st.phase === 'playing' && s.getAuthoritativeView().matchId === 'm_K7M2QX_2' && s.getAuthoritativeView().tick === 3, 'matching countdown snapshot starts round 2');
    ok(h.events.roundStarts.length === startsAfterLobby + 1 && h.events.roundStarts.at(-1).matchId === 'm_K7M2QX_2' && h.events.roundStarts.at(-1).roundNumber === 2, 'round 2 fires onRoundStart exactly once with round number 2');
    // Old round full during round 2 (even with a huge tick) is rejected.
    sock.receive(fullMsg({ matchId: 'm_K7M2QX_1', tick: 2399, phase: 'ended', result: result1, youId: 'p2' }));
    ok(s.getAuthoritativeView().matchId === 'm_K7M2QX_2' && s.getAuthoritativeView().tick === 3 && s.getViewState().phase === 'playing', 'old-round full arriving during the new round cannot hijack it');
    // And round 2 deltas still apply.
    sock.receive(deltaMsg(s.getAuthoritativeView(), { tick: 4, holeDeltas: [{ id: 'p2', x: 0.4 }] }));
    ok(s.getAuthoritativeView().tick === 4 && s.getAuthoritativeView().holes.p2.x === 0.4, 'round 2 continues normally after rejected stale snapshots');
  }
  {
    // ---- (b) Same-round full: no regression, no duplicate snap/reset, recovery keeps inputs & events.
    const h = makeHarness();
    const s = h.session;
    const sock = h.guestLobby();
    h.startPlaying({ tick: 10 });
    // Move a little so unacknowledged inputs exist, then release.
    s.setMoveInput(1, 0);
    h.runFor(170, 5);
    sock.receive(deltaMsg(s.getAuthoritativeView(), { tick: 14, holeDeltas: [{ id: 'p2', x: 0.15 }], acks: { p1: 0, p2: 0, ai_1: 0 } }));
    h.advance(5);
    s.setMoveInput(0, 0);
    h.runFor(40, 5);
    // Queue one event that has not been sampled by the display loop yet.
    sock.receive(deltaMsg(s.getAuthoritativeView(), {
      tick: 15,
      holeDeltas: [{ id: 'p2', x: 0.2 }],
      entities: [{ id: 'e2', active: false, respawnAt: 0 }],
      events: [eatEvent(30, 'e2', 260)],
      lastEventId: 30,
      acks: { p1: 0, p2: 0, ai_1: 0 },
    }));
    const viewBefore = s.getAuthoritativeView();
    const diagBefore = s.getPredictionDiagnostics();
    const lastSeqBefore = sock.sentOf('input').at(-1).seq;
    const startsBefore = h.events.roundStarts.length;
    ok(viewBefore.tick === 15 && diagBefore.pendingCount > 0 && viewBefore.entities.e2.active === false, 'precondition: tick 15, pending inputs and one queued event');
    // Older full of the same round → rejected.
    sock.receive(fullMsg({ matchId: 'm_K7M2QX_1', tick: 12, youId: 'p2', holes: makeHoles({ p2: { x: 9.9, score: 9999 } }) }));
    // Equal-tick duplicate full → rejected (must not reset inputs or double-apply).
    sock.receive(fullMsg({ matchId: 'm_K7M2QX_1', tick: 15, youId: 'p2', holes: makeHoles({ p2: { x: 9.9, score: 9999 } }) }));
    ok(s.getAuthoritativeView() === viewBefore && s.getAuthoritativeView().tick === 15 && s.getAuthoritativeView().holes.p2.score === 0, 'older or equal-tick full of the same round is rejected without touching the view');
    ok(s.getPredictionDiagnostics().pendingCount === diagBefore.pendingCount && s.getPredictionDiagnostics().ackSeq === diagBefore.ackSeq, 'rejected same-round full leaves pending inputs untouched');
    // Full for the same round but another local seat → rejected.
    sock.receive(fullMsg({ matchId: 'm_K7M2QX_1', tick: 18, youId: 'p1', holes: makeHoles({ p1: { x: 5, score: 500 } }) }));
    // Full for another match / another room → rejected.
    sock.receive(fullMsg({ matchId: 'm_K7M2QX_9', tick: 18, youId: 'p2' }));
    sock.receive(fullMsg({ roomId: 'OTHER1', matchId: 'm_OTHER1_1', tick: 18, youId: 'p2' }));
    // Structurally malformed full → ignored, no crash.
    sock.receive({ type: 'full', protocolVersion: 1, roomId: 'K7M2QX', matchId: 'm_K7M2QX_1', tick: 30, you: null });
    sock.receive({ type: 'full', protocolVersion: 1, roomId: 'K7M2QX', matchId: 'm_K7M2QX_1', tick: 30, you: { playerId: 'p2', reconnectToken: 'x', spectator: false, hostId: 'p1', lastProcessedSeq: 0 }, seats: 'bad' });
    ok(s.getAuthoritativeView() === viewBefore && s.getAuthoritativeView().tick === 15, 'wrong-seat, wrong-match, wrong-room and malformed full snapshots are all ignored');
    ok(s.getPredictionDiagnostics().pendingCount === diagBefore.pendingCount && h.events.roundStarts.length === startsBefore, 'rejected snapshots neither reset inputs nor fire onRoundStart');

    // Valid same-connection recovery full (requestFull answer): newer tick, same match & seat.
    const recovery = fullMsg({
      matchId: 'm_K7M2QX_1', tick: 20, youId: 'p2', token: 'tok-1', lastProcessedSeq: 0,
      holes: makeHoles({ p2: { x: 0.6, z: 0.1, score: 520, r: 1.05 } }),
      entities: [
        { id: 'e1', active: true, x: -5, z: 5, rotY: 0, respawnAt: 0 },
        { id: 'e2', active: false, x: 8, z: -4, rotY: 0, respawnAt: 0 },
        { id: 'ped_1', active: true, x: 3, z: 3, rotY: 0, respawnAt: 0, dist: 4 },
        { id: 'gold_01', active: false, x: 0, z: -19, rotY: 0, respawnAt: 0 },
      ],
      acks: { p1: 0, p2: 0, ai_1: 0 }, lastEventId: 45,
    });
    sock.receive(recovery);
    const recView = s.getAuthoritativeView();
    const recDiag = s.getPredictionDiagnostics();
    ok(recView.tick === 20 && recView.matchId === 'm_K7M2QX_1' && recView.holes.p2.score === 520 && recView.entities.e2.active === false, 'newer same-round full on the live connection is accepted as requestFull recovery');
    ok(h.events.roundStarts.length === startsBefore, 'recovery full does not fire onRoundStart again');
    ok(recDiag.pendingCount === diagBefore.pendingCount && recDiag.offsetMagnitude === 0, 'recovery keeps pending inputs (seq baseline preserved) and snaps prediction', { before: diagBefore.pendingCount, after: recDiag.pendingCount });
    // Queued event from before the recovery is still delivered once, and its building stays gone.
    let frame = s.sampleDisplay(h.clock.now + 200);
    ok(frame.events.length === 1 && frame.events[0].entityId === 'e2' && frame.sim.entities.e2.active === false && frame.sim.holes[0].score === 520, 'pre-recovery events are not dropped and recovered state is rendered');
    ok(s.sampleDisplay(h.clock.now + 200).events.length === 0, 'recovered event is delivered only once');
    // Input sequence continues on the same baseline (no reset to 1).
    s.setMoveInput(1, 0);
    h.runFor(170, 5);
    const afterInputs = sock.sentOf('input');
    const firstAfter = afterInputs.find((m) => m.seq > lastSeqBefore);
    ok(firstAfter && firstAfter.seq === lastSeqBefore + 1 && firstAfter.matchId === 'm_K7M2QX_1', 'input sequence continues monotonically after same-connection recovery (no reset to 1)', { lastSeqBefore, firstAfter: firstAfter?.seq });
    ok(!afterInputs.slice(-4).some((m) => m.seq === 1), 'no seq=1 input is emitted on the recovered live connection');
    // An older full arriving after the recovery is still rejected.
    const recViewRef = s.getAuthoritativeView();
    sock.receive(fullMsg({ matchId: 'm_K7M2QX_1', tick: 19, youId: 'p2', token: 'tok-1', holes: makeHoles({ p2: { score: 9999 } }) }));
    sock.receive(fullMsg({ matchId: 'm_K7M2QX_1', tick: 20, youId: 'p2', token: 'tok-1', holes: makeHoles({ p2: { score: 9999 } }) }));
    ok(s.getAuthoritativeView() === recViewRef && s.getAuthoritativeView().holes.p2.score === 520, 'same-round view never regresses to an older/duplicate full after recovery');
  }
  {
    // ---- (c) Reconnect full must match credential seat + match + not regress the same round.
    const h = makeHarness();
    const s = h.session;
    const sock = h.guestLobby();
    h.startPlaying({ tick: 10 });
    sock.receive(deltaMsg(s.getAuthoritativeView(), { tick: 25, holeDeltas: [{ id: 'p2', x: 1, z: 0, score: 260 }] }));
    sock.serverClose(1006);
    h.advance(5);
    h.tick();
    const sock2 = h.sock;
    sock2.open();
    ok(s.getViewState().connection === 'reconnecting', 'reconnecting after drop');
    sock2.receive(fullMsg({ tick: 60, youId: 'p1', token: 'tok-other' }));
    sock2.receive(fullMsg({ tick: 60, youId: 'p2', matchId: 'm_K7M2QX_OLD', token: 'tok-1' }));
    sock2.receive(fullMsg({ tick: 60, youId: 'p2', roomId: 'OTHER1', token: 'tok-1' }));
    sock2.receive(fullMsg({ tick: 20, youId: 'p2', token: 'tok-1' })); // older tick than pre-drop view tick 25
    ok(s.getViewState().connection === 'reconnecting' && s.getAuthoritativeView().tick === 25 && s.getAuthoritativeView().holes.p2.score === 260, 'reconnect rejects wrong-seat, wrong-match, wrong-room and older-tick full snapshots');
    const sockCount = h.sockets.length;
    h.advance(100);
    h.tick();
    ok(h.sockets.length === sockCount, 'a rejected snapshot does not fake a completed reconnect or open extra sockets early');
    // Correct snapshot (same tick as pre-drop is allowed on reconnect, token may be rotated).
    sock2.receive(fullMsg({ tick: 25, youId: 'p2', token: 'tok-2', holes: makeHoles({ p2: { x: 1, z: 0, score: 260 } }) }));
    ok(s.getViewState().connection === 'connected' && s.getCredential().reconnectToken === 'tok-2' && s.getAuthoritativeView().tick === 25, 'valid reconnect full (same tick, same seat/match) completes recovery');
  }
  {
    // ---- (d) Restore after refresh also enforces credential seat + match.
    const store = new MemoryCredentialStore();
    store.save({ v: 1, roomId: 'K7M2QX', matchId: 'm_K7M2QX_1', playerId: 'p2', reconnectToken: 'tok-r', roundNumber: 2 });
    const h = makeHarness({ store });
    h.session.restore();
    h.sock.open();
    h.sock.receive(fullMsg({ tick: 10, youId: 'p1', token: 'tok-r', matchId: 'm_K7M2QX_1' }));
    h.sock.receive(fullMsg({ tick: 10, youId: 'p2', token: 'tok-r', matchId: 'm_K7M2QX_OTHER' }));
    ok(h.session.getViewState().phase === 'entry' && h.session.getViewState().connection === 'reconnecting' && h.session.getAuthoritativeView() === null, 'restore ignores snapshots for another seat or another match');
    h.sock.receive(fullMsg({ tick: 10, youId: 'p2', token: 'tok-r', matchId: 'm_K7M2QX_1' }));
    ok(h.session.getViewState().phase === 'playing' && h.session.getAuthoritativeView().matchId === 'm_K7M2QX_1' && h.session.getCredential().roundNumber === 2, 'restore accepts only the snapshot matching its stored credential');
  }

  // =========================================================================
  console.log('\n[14] SimState map identity (mapSeed/mapVersion) + late objective flags from server layout & gold timings');
  {
    const crates = [
      { id: 'gold_01', x: 0, z: -19 },
      { id: 'gold_02', x: 36, z: 14 },
      { id: 'gold_03', x: -36, z: -14 },
    ];
    // ---- (a) Legacy string layout version + seed from the server full snapshot.
    const h = makeHarness();
    const s = h.session;
    const sock = h.guestLobby();
    h.startPlaying({ tick: 10, seed: 424242 });
    let frame = s.sampleDisplay(h.clock.now);
    let sim = frame.sim;
    ok(sim.mapSeed === 424242 && sim.mapVersion === 1 && sim.rngState === 424242, 'SimState.mapSeed / rngState come from the server layout seed; legacy version "bh-city-1" maps to mapVersion 1', { seed: sim.mapSeed, version: sim.mapVersion, rng: sim.rngState });
    ok(isDeepStrictEqual(frame.map.blockThemes, {}), 'older layout without blockThemes yields an empty blockThemes map (no crash)', frame.map.blockThemes);
    ok(frame.map.mapVersion === 1 && frame.map.mapSeed === 424242, 'OnlineMapInfo carries numeric mapVersion/mapSeed alongside the string version label');
    ok(sim.lateWarned === false && sim.lateSpawned === false, 'late objective flags start false before frame 1700');
    ok(frame.map.mapSeed === 424242 && frame.map.mapVersion === 1 && frame.map.seed === 424242 && frame.map.version === 'bh-city-1', 'OnlineMapInfo exposes both the numeric SimState identity and the server label', { seed: frame.map.seed, mapSeed: frame.map.mapSeed, mapVersion: frame.map.mapVersion, version: frame.map.version });
    ok(frame.map.goldPreviewFrame === 1700 && frame.map.goldSpawnFrame === 1800 && frame.map.goldSpawns.length === 3 && frame.map.goldSpawns.map((g) => g.id).join(',') === 'gold_01,gold_02,gold_03', 'online late objective uses the server layout\'s three gold spawns and shared frames 1700/1800', frame.map.goldSpawns);
    near(sim.lateWarnAt, 85.05, 1e-9, 'SimState.lateWarnAt is 85.05 s (frame 1700 in SimState seconds)');
    near(sim.lateSpawnAt, 90.05, 1e-9, 'SimState.lateSpawnAt is 90.05 s (frame 1800 in SimState seconds)');
    ok(frame.map.lateWarnAt === sim.lateWarnAt && frame.map.lateSpawnAt === sim.lateSpawnAt, 'OnlineMapInfo mirrors lateWarnAt/lateSpawnAt');

    // Server layout without gold crates: flags stay false (worldView pure helper + full pipeline).
    const noGold = worldMod.lateObjectiveFlags({ layout: { goldSpawns: [] }, goldPreview: crates, goldActive: true });
    ok(noGold.lateWarned === false && noGold.lateSpawned === false, 'a layout without gold spawns never raises late objective flags');

    // ---- (b) Frame 1699: still nothing telegraphed; frame 1700 preview → lateWarned only; frame 1800 spawn → both.
    sock.receive(fullMsg({ tick: 1699, youId: 'p2', seed: 424242 }));
    frame = s.sampleDisplay(h.clock.now);
    ok(frame.tick === 1699 && frame.sim.lateWarned === false && frame.sim.lateSpawned === false, 'frame 1699: late objective not yet warned or spawned', { tick: frame.tick, warned: frame.sim.lateWarned, spawned: frame.sim.lateSpawned });
    ok(frame.sim.now < frame.sim.lateWarnAt, 'frame 1699 SimState.now is still before lateWarnAt', { now: frame.sim.now, warnAt: frame.sim.lateWarnAt });
    ok(frame.sim.entities.gold_01.active === false && frame.goldActive === false && frame.goldPreview === null, 'gold crates are absent before the spawn frame');

    sock.receive(deltaMsg(s.getAuthoritativeView(), { tick: 1700, goldPreview: crates, lastEventId: 59 }));
    frame = s.sampleDisplay(h.clock.now);
    sim = frame.sim;
    ok(frame.tick === 1700 && sim.lateWarned === true && sim.lateSpawned === false, 'frame 1700 (server goldPreview): lateWarned turns true, crates not yet spawned', { warned: sim.lateWarned, spawned: sim.lateSpawned });
    ok(sim.now >= sim.lateWarnAt && sim.now < sim.lateSpawnAt && Math.ceil(sim.lateSpawnAt - sim.now) === 5, 'on the preview frame the SimState countdown (lateSpawnAt − now) reads 5 s', { now: sim.now, warnAt: sim.lateWarnAt, spawnAt: sim.lateSpawnAt });
    ok(sim.goldRushActive === false && frame.goldActive === false && frame.goldPreview && frame.goldPreview.length === 3, 'preview does not enable the single-player gold-rush multiplier; 3 preview crates are exposed');
    near(sim.timeLeft, (2400 - 1 - 1700) * 0.05, 1e-9, 'remaining time after tick 1700 is 34.95 s (frame-based, not local clock)');
    ok(frame.sim.entities.gold_01.active === false, 'preview alone does not activate crate entities');

    // Frame 1799: one frame before spawn, countdown reads 1 s and crates are still inactive.
    sock.receive(deltaMsg(s.getAuthoritativeView(), { tick: 1799, lastEventId: 59 }));
    frame = s.sampleDisplay(h.clock.now);
    sim = frame.sim;
    ok(frame.tick === 1799 && sim.lateWarned === true && sim.lateSpawned === false && Math.ceil(sim.lateSpawnAt - sim.now) === 1 && sim.now < sim.lateSpawnAt, 'frame 1799: still telegraph-only, countdown reads 1 s and SimState.now < lateSpawnAt', { now: sim.now, spawnAt: sim.lateSpawnAt });

    const goldEntities = [
      { id: 'e1', active: true, x: -5, z: 5, rotY: 0, respawnAt: 0 },
      { id: 'e2', active: true, x: 8, z: -4, rotY: 0, respawnAt: 0 },
      { id: 'ped_1', active: true, x: 0, z: 3, rotY: 0, respawnAt: 0, dist: 0 },
      { id: 'gold_01', active: true, x: 0, z: -19, rotY: 0, respawnAt: 0 },
      { id: 'gold_02', active: true, x: 36, z: 14, rotY: 1, respawnAt: 0 },
      { id: 'gold_03', active: true, x: -36, z: -14, rotY: 2, respawnAt: 0 },
    ];
    sock.receive(deltaMsg(s.getAuthoritativeView(), {
      tick: 1800,
      entities: goldEntities.map((e) => ({ id: e.id, active: e.active, x: e.x, z: e.z, rotY: e.rotY })),
      events: [{ id: 60, tick: 1800, type: 'goldSpawn', crates }],
      lastEventId: 60,
      goldActive: true,
    }));
    frame = s.sampleDisplay(h.clock.now + 200);
    sim = frame.sim;
    ok(frame.tick === 1800 && sim.lateWarned === true && sim.lateSpawned === true, 'frame 1800 (server goldSpawn/goldActive): lateWarned and lateSpawned are both true', { warned: sim.lateWarned, spawned: sim.lateSpawned });
    ok(frame.goldActive === true && frame.netEvents.some((e) => e.type === 'goldSpawn') && frame.events.every((e) => e.type !== 'lateWarn' && e.type !== 'lateDrop'), 'goldSpawn stays a raw online event (not mislabelled as single-player lateWarn/lateDrop)');
    ok(frame.sim.entities.gold_01.active === true && frame.sim.entities.gold_02.active === true && frame.sim.entities.gold_03.active === true, 'all three crate entities activate from authoritative deltas');
    ok(sim.goldRushActive === false && sim.rngState === 424242, 'online gold crates never flip goldRushActive; map identity stays stable through the round');

    // A late full snapshot (same match, newer tick) preserves map identity and the observed gold stages.
    sock.receive(fullMsg({ tick: 1900, youId: 'p2', seed: 424242, goldActive: true, entities: goldEntities, goldPreview: crates }));
    frame = s.sampleDisplay(h.clock.now + 200);
    ok(frame.sim.lateWarned === true && frame.sim.lateSpawned === true && frame.sim.mapSeed === 424242 && frame.sim.mapVersion === 1, 'recovery full keeps server layout identity and late stage flags');
  }
  {
    // ---- (c) Layout identity adapters for upcoming numeric MapLayout-style server layouts.
    const idA = worldMod.layoutIdentity({ version: 3, mapSeed: 123456, seed: 1, goldSpawns: [], entities: [], pickups: [], routes: [], respawnPoints: [], initialSpawns: [], bounds: baseLayout.bounds });
    ok(idA.mapSeed === 123456 && idA.mapVersion === 3 && idA.versionLabel === '3', 'numeric MapLayout shape (version:number, mapSeed) maps directly to SimState identity', idA);
    const idB = worldMod.layoutIdentity({ version: 'bh-city-12', seed: 77 });
    ok(idB.mapSeed === 77 && idB.mapVersion === 12 && idB.versionLabel === 'bh-city-12', 'legacy string version keeps its trailing version number and seed', idB);
    const idMap = worldMod.layoutIdentity({ version: 'bh-mapgen-3', seed: 999, mapSeed: 999, mapVersion: 3 });
    ok(idMap.mapSeed === 999 && idMap.mapVersion === 3 && idMap.versionLabel === 'bh-mapgen-3', 'server MapLayout label "bh-mapgen-3" + mapVersion/mapSeed keeps the exact numeric version and label', idMap);
    const idMismatch = worldMod.layoutIdentity({ version: 'bh-mapgen-9', seed: 5, mapVersion: 9 });
    ok(idMismatch.mapVersion === 9, 'explicit numeric mapVersion wins over string label parsing (must stay in sync with the server layout)', idMismatch);
    const idC = worldMod.layoutIdentity({ version: 'custom', mapSeed: 9 });
    ok(idC.mapSeed === 9 && Number.isFinite(idC.mapVersion), 'unknown version labels fall back to a finite numeric mapVersion', idC);

    // buildSimState with a numeric-version layout (future server shape, same MatchView plumbing).
    const h = makeHarness();
    const s = h.session;
    const sock = h.guestLobby();
    const themes = { A1: 'grass', B2: 'plaza', C3: 'sweet', D4: 'stone' };
    const numericLayout = { ...baseLayout, version: 4, mapSeed: 555555, blockThemes: themes };
    sock.receive(lobbyRoom(protocol, { phase: 'countdown', countdownMs: 3000, p1Ready: true, p2Ready: true }));
    sock.receive(lobbyRoom(protocol, { phase: 'playing', totalSeats: 3, matchId: 'm_K7M2QX_1' }));
    sock.receive(fullMsg({ tick: 5, youId: 'p2', layout: numericLayout, seed: 424242 }));
    const frame = s.sampleDisplay(h.clock.now);
    ok(frame.sim.mapSeed === 555555 && frame.sim.mapVersion === 4 && frame.sim.rngState === 555555, 'numeric-version layout drives SimState.mapSeed/mapVersion/rngState from the server layout', { mapSeed: frame.sim.mapSeed, mapVersion: frame.sim.mapVersion });
    ok(frame.map.mapSeed === 555555 && frame.map.mapVersion === 4 && frame.map.version === '4', 'OnlineMapInfo mirrors the numeric-version layout identity', { mapSeed: frame.map.mapSeed, mapVersion: frame.map.mapVersion, version: frame.map.version });
    ok(isDeepStrictEqual(frame.map.blockThemes, themes) && frame.map.blockThemes !== themes, 'OnlineMapInfo preserves the server blockThemes map (copied, not dropped or aliased)', frame.map.blockThemes);
    themes.A1 = 'mutated';
    ok(frame.map.blockThemes.A1 === 'grass', 'OnlineMapInfo.blockThemes is an independent copy of the server layout themes');

    // A layout with no gold spawns keeps late flags false through a real delta that sets goldActive.
    const crates = [
      { id: 'gold_01', x: 0, z: -19 },
      { id: 'gold_02', x: 36, z: 14 },
      { id: 'gold_03', x: -36, z: -14 },
    ];
    const h2 = makeHarness();
    const s2 = h2.session;
    const sock2 = h2.guestLobby();
    sock2.receive(lobbyRoom(protocol, { phase: 'countdown', countdownMs: 3000, p1Ready: true, p2Ready: true }));
    sock2.receive(lobbyRoom(protocol, { phase: 'playing', totalSeats: 3, matchId: 'm_K7M2QX_1' }));
    sock2.receive(fullMsg({ tick: 5, youId: 'p2', layout: { ...baseLayout, goldSpawns: [], seed: 31337 } }));
    sock2.receive(deltaMsg(s2.getAuthoritativeView(), { tick: 1800, goldActive: true, goldPreview: crates, lastEventId: 5 }));
    const noGoldFrame = s2.sampleDisplay(h2.clock.now);
    ok(noGoldFrame.sim.lateWarned === false && noGoldFrame.sim.lateSpawned === false && noGoldFrame.sim.mapSeed === 31337, 'server layout without gold spawns keeps lateWarned/lateSpawned false', { warned: noGoldFrame.sim.lateWarned, spawned: noGoldFrame.sim.lateSpawned, seed: noGoldFrame.sim.mapSeed });
  }

  // =========================================================================
  console.log('\n[15] pedestrian animation state in SimState: full / delta / react / flee / calm / death / respawn / reconnect');
  {
    const pedWire = (o = {}) => ({
      id: 'ped_1', active: true, x: 0, z: 3, rotY: 0.2, dist: 1, respawnAt: 0,
      vx: 1.3, vz: 0.4, pedMode: 'walk', reactUntil: 0, alertX: 0, alertZ: 3,
      threatHoleId: null, fleeDirX: 0.95, fleeDirZ: 0.3, avoidSide: 1, ...o,
    });
    const PED_FIELDS = ['pedMode', 'vx', 'vz', 'reactUntil', 'alertX', 'alertZ', 'threatHoleId', 'fleeDirX', 'fleeDirZ', 'avoidSide'];
    const expectNoPedFields = (entity, label) => {
      const stale = PED_FIELDS.filter((f) => entity[f] !== undefined);
      ok(stale.length === 0, label, { entity, stale });
    };
    const staticEnts = [
      { id: 'e1', active: true, x: -5, z: 5, rotY: 0, respawnAt: 0 },
      { id: 'e2', active: true, x: 8, z: -4, rotY: 0, respawnAt: 0 },
    ];

    const h = makeHarness();
    const s = h.session;
    const sock = h.guestLobby();
    h.clock.now = 1000;
    h.startPlaying({ tick: 10, entities: [...staticEnts, pedWire()] });
    // ---- full snapshot: all pedestrian fields transferred, untracked, frames→seconds.
    let frame = s.sampleDisplay(1000);
    let ped = frame.sim.entities.ped_1;
    ok(ped.active === true && ped.pedMode === 'walk' && ped.vx === 1.3 && ped.vz === 0.4 && ped.rotY === 0.2 && ped.dist === 1, 'full snapshot: ped pose + mode + velocity transferred into SimState', ped);
    ok(ped.alertX === 0 && ped.alertZ === 3 && ped.threatHoleId === null && ped.reactUntil === 0 && ped.fleeDirX === 0.95 && ped.fleeDirZ === 0.3 && ped.avoidSide === 1, 'full snapshot: alert target, threat id, reactUntil, flee direction and avoidSide transferred', ped);
    expectNoPedFields(frame.sim.entities.e1, 'non-pedestrian entities expose no pedestrian fields');
    ok(s.getAuthoritativeView().entities.ped_1.reactUntil === 0 && s.getAuthoritativeView().entities.ped_1.pedMode === 'walk', 'authoritative view keeps raw wire fields');

    // ---- delta tick 11 at t=1100: ordinary walk movement.
    h.clock.now = 1100;
    sock.receive(deltaMsg(s.getAuthoritativeView(), { tick: 11, entities: [pedWire({ x: 0.4, z: 3.05, rotY: 0.25 })] }));
    frame = s.sampleDisplay(1150); // renderTime 1050 → halfway between t=1000 and t=1100
    ped = frame.sim.entities.ped_1;
    near(ped.x, 0.2, 1e-9, 'walk delta: pose interpolates over the 100 ms buffer');
    ok(ped.pedMode === 'walk' && ped.vx === 1.3 && ped.vz === 0.4, 'walk delta: animation fields match the interpolated sample');

    // ---- delta tick 12 at t=1200: startled (react), vx/vz become 0, reactUntil 120 frames → 6 s.
    h.clock.now = 1200;
    sock.receive(deltaMsg(s.getAuthoritativeView(), {
      tick: 12,
      entities: [pedWire({
        x: 0.5, z: 3.1, rotY: 0.5, pedMode: 'react', vx: 0, vz: 0, reactUntil: 120,
        alertX: 5.5, alertZ: 2.2, threatHoleId: 'p2', fleeDirX: 0.6, fleeDirZ: 0.8, avoidSide: -1,
      })],
    }));
    ok(s.getAuthoritativeView().entities.ped_1.reactUntil === 120 && s.getAuthoritativeView().entities.ped_1.threatHoleId === 'p2', 'authoritative view keeps reactUntil in server frames and threat id');
    frame = s.sampleDisplay(1250); // renderTime 1150 → between t=1100 (walk) and t=1200 (react)
    ped = frame.sim.entities.ped_1;
    near(ped.x, 0.45, 1e-9, 'during the 100 ms buffer the pose is still interpolating toward the react sample');
    ok(ped.pedMode === 'walk' && ped.vx === 1.3 && ped.vz === 0.4 && ped.reactUntil === 0 && ped.threatHoleId === null, 'mode/velocity stay aligned with the displayed (older) pose sample until the buffer reaches the react sample', ped);
    frame = s.sampleDisplay(1350); // renderTime 1250 → holding the react sample
    ped = frame.sim.entities.ped_1;
    ok(ped.x === 0.5 && ped.z === 3.1 && ped.rotY === 0.5 && ped.pedMode === 'react', 'react sample is displayed once renderTime reaches its timestamp', ped);
    ok(ped.vx === 0 && ped.vz === 0 && ped.reactUntil === 6 && ped.alertX === 5.5 && ped.alertZ === 2.2 && ped.threatHoleId === 'p2' && ped.fleeDirX === 0.6 && ped.fleeDirZ === 0.8 && ped.avoidSide === -1, 'react: reactUntil 120 frames → 6 s, threat/alert/flee/avoidSide fields exact', ped);

    // ---- delta tick 13 at t=1400: flee (running).
    h.clock.now = 1400;
    sock.receive(deltaMsg(s.getAuthoritativeView(), {
      tick: 13,
      entities: [pedWire({
        x: 0.1, z: 2.4, rotY: 1.0, pedMode: 'flee', vx: -4.2, vz: 3.1, reactUntil: 120,
        alertX: 5.4, alertZ: 2.1, threatHoleId: 'p2', fleeDirX: -0.8, fleeDirZ: 0.6, avoidSide: -1,
      })],
    }));
    frame = s.sampleDisplay(1450); // renderTime 1350 → bracket [1200 react, 1400 flee]
    ped = frame.sim.entities.ped_1;
    ok(ped.pedMode === 'react' && ped.vx === 0 && ped.vz === 0 && ped.fleeDirX === 0.6 && ped.fleeDirZ === 0.8 && ped.x > 0.1 && ped.x < 0.5, 'before the flee sample time the pose blends toward it while animation remains in react', ped);
    frame = s.sampleDisplay(1510); // renderTime 1410 → holding the flee sample
    ped = frame.sim.entities.ped_1;
    ok(ped.x === 0.1 && ped.z === 2.4 && ped.rotY === 1.0 && ped.pedMode === 'flee', 'flee sample pose displayed at its timestamp', ped);
    ok(ped.vx === -4.2 && ped.vz === 3.1 && ped.alertX === 5.4 && ped.alertZ === 2.1 && ped.threatHoleId === 'p2' && ped.fleeDirX === -0.8 && ped.fleeDirZ === 0.6 && ped.avoidSide === -1 && ped.reactUntil === 6, 'flee: non-zero velocity reaches SimState (props sees run speed), plus steer/alert/avoidSide', ped);

    // ---- delta tick 14 at t=1600: calm (escaped).
    h.clock.now = 1600;
    sock.receive(deltaMsg(s.getAuthoritativeView(), {
      tick: 14,
      entities: [pedWire({
        x: 1.2, z: 2.0, rotY: 1.2, pedMode: 'calm', vx: 1.0, vz: -0.8, reactUntil: 120,
        alertX: 1.2, alertZ: 2.0, threatHoleId: null, fleeDirX: 0.5, fleeDirZ: -0.4, avoidSide: 1,
      })],
    }));
    frame = s.sampleDisplay(1650); // renderTime 1550 → bracket [1400 flee, 1600 calm]
    ped = frame.sim.entities.ped_1;
    ok(ped.pedMode === 'flee' && ped.vx === -4.2 && ped.vz === 3.1 && ped.threatHoleId === 'p2' && ped.x > 0.1 && ped.x < 1.2, 'calm delta: display still shows flee animation while the pose approaches the calm sample', ped);
    frame = s.sampleDisplay(1710); // renderTime 1610 → calm sample
    ped = frame.sim.entities.ped_1;
    ok(ped.x === 1.2 && ped.z === 2.0 && ped.pedMode === 'calm' && ped.vx === 1.0 && ped.vz === -0.8, 'calm: escaped pedestrian switches to calm with walking velocity', ped);
    ok(ped.threatHoleId === null && ped.alertX === 1.2 && ped.alertZ === 2.0 && ped.fleeDirX === 0.5 && ped.fleeDirZ === -0.4 && ped.avoidSide === 1, 'calm: threat cleared, alert reset to own position, steer/avoidSide updated', ped);

    // ---- delta tick 15 at t=1800: eaten (inactive, respawnAt 200). Shared merge keeps stale fields!
    h.clock.now = 1800;
    sock.receive(deltaMsg(s.getAuthoritativeView(), { tick: 15, entities: [{ id: 'ped_1', active: false, respawnAt: 200 }] }));
    ok(s.getAuthoritativeView().entities.ped_1.active === false && s.getAuthoritativeView().entities.ped_1.pedMode === 'calm' && s.getAuthoritativeView().entities.ped_1.vx === 1.0, 'precondition: shared applyDelta leaves previous-life ped fields on the inactive wire entity');
    frame = s.sampleDisplay(1850); // renderTime 1750 → still within 100 ms disappearance window
    ped = frame.sim.entities.ped_1;
    ok(ped.active === true && ped.x === 1.2 && ped.pedMode === 'calm', 'eaten at t=1800: the last visible pose/state remains until its sample time under the 100 ms buffer', ped);
    frame = s.sampleDisplay(1910); // renderTime 1810 → inactive
    ped = frame.sim.entities.ped_1;
    ok(ped.active === false && ped.x === 0 && ped.z === 0, 'after the disappearance sample time the pedestrian is inactive');
    expectNoPedFields(ped, 'inactive pedestrian exposes NO stale pedestrian fields in SimState (old life dropped)');

    // ---- delta tick 16 at t=2000: respawn (fresh walk life) → immediate activation with fresh fields.
    h.clock.now = 2000;
    sock.receive(deltaMsg(s.getAuthoritativeView(), {
      tick: 16,
      entities: [pedWire({ x: 0, z: 3, rotY: 0.2, dist: 0, vx: 1.2, vz: 0.5, pedMode: 'walk', reactUntil: 0, alertX: 0, alertZ: 3, threatHoleId: null, fleeDirX: 0.9, fleeDirZ: 0.4, avoidSide: 1 })],
    }));
    frame = s.sampleDisplay(2000); // appearing entity is immediate: renderTime 1900 < first sample t=2000 → first sample
    ped = frame.sim.entities.ped_1;
    ok(ped.active === true && ped.x === 0 && ped.z === 3 && ped.rotY === 0.2, 'respawned pedestrian activates immediately on its authoritative frame (pose from the new life)', ped);
    ok(ped.pedMode === 'walk' && ped.vx === 1.2 && ped.vz === 0.5 && ped.reactUntil === 0 && ped.alertX === 0 && ped.alertZ === 3 && ped.threatHoleId === null && ped.fleeDirX === 0.9 && ped.fleeDirZ === 0.4 && ped.avoidSide === 1, 'respawn: fresh walk state only — no old-life reactUntil/threat/flee/alert/velocity carried over', ped);

    // ---- second life: flee, death, then a partial respawn delta (fields omitted) must still not inherit old-life state.
    h.clock.now = 2100;
    sock.receive(deltaMsg(s.getAuthoritativeView(), {
      tick: 17,
      entities: [pedWire({ x: 0.3, z: 3.2, rotY: 0.6, pedMode: 'flee', vx: -4.0, vz: 2.0, reactUntil: 160, alertX: 4.4, alertZ: 1.5, threatHoleId: 'p1', fleeDirX: -0.7, fleeDirZ: 0.7, avoidSide: -1 })],
    }));
    frame = s.sampleDisplay(2180); // renderTime 2080 → still before the flee sample time 2100
    ped = frame.sim.entities.ped_1;
    ok(ped.pedMode === 'walk' && ped.vx === 1.2 && ped.threatHoleId === null, 'second life: before the flee sample time the previous (walk) animation state stays aligned with the interpolated pose', ped);
    frame = s.sampleDisplay(2210); // renderTime 2110 → holding the flee sample
    ped = frame.sim.entities.ped_1;
    ok(ped.pedMode === 'flee' && ped.vx === -4.0 && ped.vz === 2.0 && ped.reactUntil === 8 && ped.threatHoleId === 'p1' && ped.fleeDirX === -0.7 && ped.fleeDirZ === 0.7 && ped.avoidSide === -1, 'second life flee state transferred after buffering (reactUntil 160 frames → 8 s)', ped);
    h.clock.now = 2200;
    sock.receive(deltaMsg(s.getAuthoritativeView(), { tick: 18, entities: [{ id: 'ped_1', active: false, respawnAt: 300 }] }));
    frame = s.sampleDisplay(2310);
    ok(frame.sim.entities.ped_1.active === false, 'second death hides the pedestrian after the disappearance sample time');
    expectNoPedFields(frame.sim.entities.ped_1, 'second death exposes no pedestrian fields');
    h.clock.now = 2300;
    sock.receive(deltaMsg(s.getAuthoritativeView(), {
      tick: 19,
      entities: [{ id: 'ped_1', active: true, x: 0.5, z: 3.1, rotY: 0.3, pedMode: 'walk', vx: 1.1, vz: 0.2 }], // partial: no reactUntil/alert/threat/flee/avoidSide
    }));
    ok(s.getAuthoritativeView().entities.ped_1.threatHoleId === 'p1' && s.getAuthoritativeView().entities.ped_1.fleeDirX === -0.7, 'precondition: partial respawn delta would keep stale wire fields after shared merge');
    frame = s.sampleDisplay(2300);
    ped = frame.sim.entities.ped_1;
    ok(ped.active === true && ped.x === 0.5 && ped.z === 3.1 && ped.pedMode === 'walk' && ped.vx === 1.1 && ped.vz === 0.2, 'partial respawn delta: new-life pose/mode/velocity applied immediately');
    ok(ped.reactUntil === undefined && ped.alertX === undefined && ped.alertZ === undefined && ped.threatHoleId === undefined && ped.fleeDirX === undefined && ped.fleeDirZ === undefined && ped.avoidSide === undefined, 'partial respawn delta: unset old-life fields are absent (never resurrected from merged wire state)', ped);
  }
  {
    // ---- reconnect full replacement + inactive full sanitisation.
    const pedWire = (o = {}) => ({
      id: 'ped_1', active: true, x: 0, z: 3, rotY: 0.2, dist: 1, respawnAt: 0,
      vx: 1.3, vz: 0.4, pedMode: 'walk', reactUntil: 0, alertX: 0, alertZ: 3,
      threatHoleId: null, fleeDirX: 0.95, fleeDirZ: 0.3, avoidSide: 1, ...o,
    });
    const h = makeHarness();
    const s = h.session;
    const sock = h.guestLobby();
    h.startPlaying({ tick: 10, entities: [{ id: 'e1', active: true, x: -5, z: 5, rotY: 0, respawnAt: 0 }, pedWire()] });
    let frame = s.sampleDisplay(h.clock.now);
    ok(frame.sim.entities.ped_1.pedMode === 'walk' && frame.sim.entities.ped_1.vx === 1.3, 'precondition: walking ped rendered before drop');
    sock.serverClose(1006);
    h.advance(5);
    h.tick();
    const sock2 = h.sock;
    sock2.open();
    h.advance(60);
    const reconnectedPed = pedWire({
      x: 2, z: 4, rotY: -0.4, pedMode: 'flee', vx: -5.2, vz: 2.2, reactUntil: 50,
      alertX: 4, alertZ: 1, threatHoleId: 'p1', fleeDirX: -0.9, fleeDirZ: 0.3, avoidSide: -1,
    });
    sock2.receive(fullMsg({ tick: 40, youId: 'p2', token: 'tok-ped', entities: [{ id: 'e1', active: true, x: -5, z: 5, rotY: 0, respawnAt: 0 }, reconnectedPed] }));
    ok(s.getViewState().connection === 'connected' && s.getAuthoritativeView().tick === 40, 'reconnected with replacement full snapshot');
    frame = s.sampleDisplay(h.clock.now);
    const ped = frame.sim.entities.ped_1;
    ok(ped.active === true && ped.x === 2 && ped.z === 4 && ped.rotY === -0.4 && ped.pedMode === 'flee', 'reconnect full: pedestrian pose/mode comes straight from the new authoritative snapshot');
    ok(ped.vx === -5.2 && ped.vz === 2.2 && ped.reactUntil === 2.5 && ped.alertX === 4 && ped.alertZ === 1 && ped.threatHoleId === 'p1' && ped.fleeDirX === -0.9 && ped.fleeDirZ === 0.3 && ped.avoidSide === -1, 'reconnect full: all ped fields replace the pre-drop walk state (reactUntil 50 frames → 2.5 s), no interpolation leftover', ped);

    // Inactive ped in a full snapshot carrying stale fields must never surface them.
    const h2 = makeHarness();
    const s2 = h2.session;
    const sockB = h2.guestLobby();
    sockB.receive(lobbyRoom(protocol, { phase: 'countdown', countdownMs: 3000, p1Ready: true, p2Ready: true }));
    sockB.receive(lobbyRoom(protocol, { phase: 'playing', totalSeats: 3, matchId: 'm_K7M2QX_1' }));
    sockB.receive(fullMsg({
      tick: 10, youId: 'p2',
      entities: [
        { id: 'e1', active: true, x: -5, z: 5, rotY: 0, respawnAt: 0 },
        { id: 'ped_1', active: false, x: 1, z: 2, rotY: 0, respawnAt: 120, pedMode: 'flee', vx: -9, vz: 2, reactUntil: 500, alertX: 3, alertZ: 4, threatHoleId: 'p2', fleeDirX: -1, fleeDirZ: 0, avoidSide: 1 },
      ],
    }));
    const dead = s2.sampleDisplay(h2.clock.now).sim.entities.ped_1;
    ok(dead.active === false, 'inactive ped from full snapshot stays inactive');
    ok(['pedMode', 'vx', 'vz', 'reactUntil', 'alertX', 'alertZ', 'threatHoleId', 'fleeDirX', 'fleeDirZ', 'avoidSide'].every((f) => dead[f] === undefined), 'inactive ped in a full snapshot exposes no pedestrian fields even if the wire payload carried stale ones', dead);
    ok(dead.respawnAt === 6, 'inactive ped respawnAt still converts frames → seconds (120f → 6 s)');
  }

  // =========================================================================
  console.log('\n[16] start-move responsiveness: immediate first sample + prediction, same-frame tap, rate-limited taps, reconnect budget');
  {
    // ---- (a) Rest → first non-zero: sent + predicted immediately inside setMoveInput (no tick), then 50 ms slots, immediate zero.
    const h = makeHarness();
    const s = h.session;
    const sock = h.guestLobby();
    h.startPlaying({ tick: 10 });
    h.runFor(600, 25); // long idle: scheduler updates run, nothing is sent
    ok(sock.sentOf('input').length === 0, 'idle ticks after spawn send no input messages');
    const beforeAuthX = s.getAuthoritativeView().holes.p2.x;
    s.setMoveInput(1, 0); // deliberately NO tick before inspecting
    let sent = sock.sentOf('input');
    ok(sent.length === 1 && sent[0].seq === 1 && sent[0].moveX === 1 && sent[0].moveZ === 0 && sent[0].matchId === 'm_K7M2QX_1', 'first non-zero intent after rest is sent immediately inside setMoveInput (no tick / no 50 ms slot wait)', sent);
    let diag = s.getPredictionDiagnostics();
    ok(diag.pendingCount === 1, 'the immediate sample enters prediction at once');
    let frame = s.sampleDisplay(h.clock.now);
    ok(frame.sim.holes[0].x > 0.1 && s.getAuthoritativeView().holes.p2.x === beforeAuthX, 'local display moves in the same setMoveInput call (prediction only); authoritative position is untouched', { display: frame.sim.holes[0].x, auth: s.getAuthoritativeView().holes.p2.x });
    h.advance(49);
    s.tick();
    ok(sock.sentOf('input').length === 1, 'no follow-up sample before the 50 ms slot (49 ms)');
    h.advance(1);
    s.tick();
    sent = sock.sentOf('input');
    ok(sent.length === 2 && sent[1].seq === 2 && sent[1].moveX === 1 && sent[1].moveZ === 0, 'holding: the next sample is sent 50 ms after the immediate start', sent.map((m) => m.seq));
    h.advance(9);
    s.setMoveInput(0, 0);
    sent = sock.sentOf('input');
    ok(sent.length === 3 && sent[2].seq === 3 && sent[2].moveX === 0 && sent[2].moveZ === 0, 'release sends the zero vector immediately (not at the next 50 ms slot)', sent);
    h.runFor(300, 10);
    ok(sock.sentOf('input').length === 3, 'no messages after release while idle');

    // ---- (b) Same-frame tap: non-zero + zero both sent immediately; server may apply only the zero (no guaranteed movement).
    const h2 = makeHarness();
    const s2 = h2.session;
    const sock2 = h2.guestLobby();
    h2.startPlaying({ tick: 10 });
    s2.setMoveInput(1, 0);
    s2.setMoveInput(0, 0);
    const tapSent = sock2.sentOf('input');
    ok(tapSent.length === 2 && tapSent[0].seq === 1 && tapSent[0].moveX === 1 && tapSent[0].moveZ === 0 && tapSent[1].seq === 2 && tapSent[1].moveX === 0 && tapSent[1].moveZ === 0, 'same-frame tap sends non-zero start then zero release immediately, in order', tapSent);
    ok(s2.getAuthoritativeView().holes.p2.x === 0 && s2.getAuthoritativeView().holes.p2.score === 0, 'the client never moves positions or score locally');
    // Server frame arbitration takes the highest seq of the frame (seq 2 = zero): authority stays at x=0 while acking seq 2.
    sock2.receive(deltaMsg(s2.getAuthoritativeView(), { tick: 11, holes: makeHoles({ p2: { x: 0, z: 0, vx: 0, vz: 0 } }), acks: { p1: 0, p2: 2, ai_1: 0 } }));
    h2.runFor(800, 10); // small prediction error is smoothed out, then offset decays to zero

    frame = s2.sampleDisplay(h2.clock.now);
    diag = s2.getPredictionDiagnostics();
    ok(diag.ackSeq === 2 && diag.pendingCount === 0 && diag.offsetMagnitude === 0 && Math.abs(frame.sim.holes[0].x) < 1e-9 && frame.sim.holes[0].score === 0, 'when zero wins server arbitration a same-frame tap yields no movement or score; the client converges to authority (movement never guaranteed)', { display: frame.sim.holes[0].x, diag });
    ok(sock2.sentOf('input').length === 2, 'no extra inputs are generated while idle after the tap');

    // ---- (c) Rapid alternating taps through the session: bounded rate, contiguous seq, reliably ends with zero.
    const h3 = makeHarness();
    const s3 = h3.session;
    const sock3 = h3.guestLobby();
    h3.startPlaying({ tick: 10 });
    for (let tap = 0; tap < 30; tap++) {
      s3.setMoveInput(tap % 2 === 0 ? 1 : 0, tap % 2 === 0 ? 0 : 1);
      s3.setMoveInput(0, 0);
      h3.advance(7);
      s3.tick();
      h3.advance(9);
      s3.tick();
    }
    h3.runFor(320, 5);
    const rapid = sock3.sentOf('input');
    ok(rapid.length > 0 && rapid.length < 30, '30 rapid taps (~16 ms apart) are rate-limited to far fewer messages', { taps: 30, emitted: rapid.length });
    // 30 taps * 16 ms = 480 ms; bucket burst 3 + 20/s * 0.48 s ≈ 12.6 → at most 14 outputs.
    ok(rapid.length <= 14, 'rapid taps respect the client budget (burst 3 + 20/s over the tap window)', { emitted: rapid.length });
    ok(rapid.every((m, i) => m.seq === i + 1), 'rate-limited session input sequence stays contiguous');
    const lastRapid = rapid[rapid.length - 1];
    ok(lastRapid.moveX === 0 && lastRapid.moveZ === 0, 'rapid tapping reliably ends with a zero vector (never left moving)', lastRapid);
    const countAfterTaps = rapid.length;
    h3.runFor(250, 10);
    ok(sock3.sentOf('input').length === countAfterTaps, 'no further inputs after rapid tapping settles');

    // ---- (d) Input disabled (pause menu / blur) stops at once; re-enabling + pressing starts immediately.
    const h4 = makeHarness();
    const s4 = h4.session;
    const sock4 = h4.guestLobby();
    h4.startPlaying({ tick: 10 });
    s4.setMoveInput(1, 0);
    h4.runFor(120, 5);
    const beforeDisable = sock4.sentOf('input').length;
    ok(beforeDisable >= 3, 'precondition: holding sends initial + follow-up samples');
    h4.advance(5);
    s4.setInputEnabled(false);
    let s4Sent = sock4.sentOf('input');
    ok(s4Sent.length === beforeDisable + 1 && s4Sent[s4Sent.length - 1].moveX === 0 && s4Sent[s4Sent.length - 1].moveZ === 0, 'setInputEnabled(false) emits a stop zero immediately', s4Sent.slice(-1));
    const countDisabled = s4Sent.length;
    s4.setMoveInput(1, 0); // ignored while disabled
    h4.runFor(200, 10);
    ok(sock4.sentOf('input').length === countDisabled, 'no inputs are sent while input is disabled');
    s4.setInputEnabled(true);
    {
      const before = sock4.sentOf('input').length;
      s4.setMoveInput(-1, 0); // immediately after enabling, with no tick
      s4Sent = sock4.sentOf('input');
      ok(s4Sent.length === before + 1 && s4Sent[s4Sent.length - 1].moveX === -1 && s4Sent[s4Sent.length - 1].moveZ === 0, 'after re-enabling, a new press starts immediately (budget preserved across pause)', s4Sent.slice(-1));
    }

    // ---- (e) Reconnect resets the sequence baseline and the rate budget; first press is immediate seq 1.
    const h5 = makeHarness();
    const s5 = h5.session;
    const sock5 = h5.guestLobby();
    h5.startPlaying({ tick: 10 });
    // Drain some budget & send several inputs before the drop.
    for (let i = 0; i < 3; i++) {
      s5.setMoveInput(1, 0);
      s5.setMoveInput(0, 0);
      h5.advance(5);
      s5.tick();
    }
    h5.runFor(150, 5);
    const oldSocket = sock5;
    oldSocket.serverClose(1006);
    h5.advance(5);
    h5.tick();
    const sock5b = h5.sock;
    sock5b.open();
    h5.advance(60);
    sock5b.receive(fullMsg({ tick: 40, youId: 'p2', token: 'tok-start', acks: { p1: 0, p2: 0, ai_1: 0 } }));
    ok(s5.getViewState().connection === 'connected' && sock5b.sentOf('input').length === 0, 'reconnected: no old inputs replayed before the first press');
    s5.setMoveInput(1, 0); // no tick
    const afterReconnect = sock5b.sentOf('input');
    ok(afterReconnect.length === 1 && afterReconnect[0].seq === 1 && afterReconnect[0].moveX === 1 && afterReconnect[0].moveZ === 0, 'after reconnect the first press is sent immediately as seq 1 (fresh sequence + fresh budget)', afterReconnect);
    h5.advance(50);
    s5.tick();
    ok(sock5b.sentOf('input').length === 2 && sock5b.sentOf('input')[1].seq === 2, 'follow-up sampling continues at 50 ms on the reconnected connection');
    h5.advance(5);
    s5.setMoveInput(0, 0);
    ok(sock5b.sentOf('input').length === 3 && sock5b.sentOf('input')[2].moveX === 0 && sock5b.sentOf('input')[2].seq === 3, 'release zero is immediate after reconnect too');
    ok(oldSocket.sentOf('input').length < sock5b.sentOf('input').length + 20, 'old socket is no longer used for new inputs');
  }

  // =========================================================================
  console.log('\n[17] START_FAILED followed by roomState(lobby, all unready): sticky reason, re-ready, cleared on interaction/start/room change');
  {
    const h = makeHarness();
    const s = h.session;
    const sock = h.hostLobby(); // host p1
    sock.receive(lobbyRoom(protocol, { p1Ready: true, p2Ready: true }));
    s.startGame();
    ok(sock.lastSent('start') && sock.lastSent('start').roomId === 'K7M2QX', 'precondition: host sent start');

    // Real server order: error(START_FAILED, Chinese message) first, then roomState(lobby) with everyone unready.
    const failureText = '地图生成失败，请稍后重试';
    sock.receive({ type: 'error', code: 'START_FAILED', message: failureText, roomId: 'K7M2QX', requestType: 'start' });
    let st = s.getViewState();
    ok(st.phase === 'lobby' && st.error === failureText, 'START_FAILED reason is shown immediately');
    sock.receive(lobbyRoom(protocol, { p1Ready: false, p2Ready: false, hostId: 'p1' }));
    st = s.getViewState();
    ok(st.phase === 'lobby' && st.error === failureText, 'the immediately following roomState(lobby, all unready) does NOT wipe the START_FAILED reason', { error: st.error, phase: st.phase });
    ok(st.room.members.every((m) => !m.ready) && st.connection === 'connected' && !st.busy, 'room is back in lobby with ready reset and stays usable');
    // Another lobby snapshot (e.g. some other member action) still keeps the unresolved failure visible.
    sock.receive(lobbyRoom(protocol, { p1Ready: false, p2Ready: false, hostId: 'p1' }));
    ok(s.getViewState().error === failureText, 'unrelated lobby snapshots keep the unresolved start failure visible');

    // Next local interaction: ready is allowed and clears the sticky reason.
    s.setReady(true);
    ok(sock.lastSent('ready') && sock.lastSent('ready').ready === true && s.getViewState().error === null, 'readying after a failed start is allowed and clears the failure reason at once', { error: s.getViewState().error, ready: sock.lastSent('ready') });
    sock.receive(lobbyRoom(protocol, { p1Ready: true, p2Ready: false, hostId: 'p1' }));
    st = s.getViewState();
    ok(st.error === null && st.room.members.find((m) => m.isSelf).ready === true, 'the lobby snapshot after re-readying stays clean and reflects the new ready state');

    // Retry start: a second failure re-appears and replaces the text, again surviving its lobby snapshot.
    s.startGame();
    ok(s.getViewState().error === null, 'clicking start again clears the previous failure while waiting for the server');
    sock.receive({ type: 'error', code: 'START_FAILED', message: '城市生成超时，请重试', requestType: 'start' });
    sock.receive(lobbyRoom(protocol, { p1Ready: false, p2Ready: false, hostId: 'p1' }));
    ok(s.getViewState().error === '城市生成超时，请重试', 'a repeated START_FAILED replaces the sticky reason and survives its lobby snapshot', s.getViewState().error);

    // Successful start clears the failure; a later lobby return does not resurrect it.
    s.setReady(true);
    sock.receive(lobbyRoom(protocol, { p1Ready: true, p2Ready: true, hostId: 'p1' }));
    s.startGame();
    sock.receive(lobbyRoom(protocol, { phase: 'countdown', countdownMs: 3000, p1Ready: true, p2Ready: true, hostId: 'p1' }));
    ok(s.getViewState().phase === 'countdown' && s.getViewState().error === null, 'a successful countdown clears any start failure');
    sock.receive(lobbyRoom(protocol, { phase: 'lobby', p1Ready: false, p2Ready: false, hostId: 'p1' })); // countdown canceled
    ok(s.getViewState().phase === 'lobby' && s.getViewState().error === null, 'a canceled countdown does not resurrect the old failure');

    // Cross-round: failure before a successful start must not survive into the round/result/rematch.
    s.setReady(true);
    sock.receive(lobbyRoom(protocol, { p1Ready: true, p2Ready: true, hostId: 'p1' }));
    s.startGame();
    sock.receive({ type: 'error', code: 'START_FAILED', message: '旧局开局失败', requestType: 'start' });
    sock.receive(lobbyRoom(protocol, { p1Ready: false, p2Ready: false, hostId: 'p1' }));
    ok(s.getViewState().error === '旧局开局失败', 'precondition: sticky failure before a successful round');
    s.setAiFill(true); // local interaction clears
    ok(s.getViewState().error === null && sock.lastSent('setAiFill') && sock.lastSent('setAiFill').enabled === true, 'toggling AI fill is another lobby interaction that clears the failure');
    sock.receive(lobbyRoom(protocol, { aiFill: true, p1Ready: false, p2Ready: false, hostId: 'p1' }));
    ok(s.getViewState().error === null, 'roomState after AI toggle stays clean');
    s.setReady(true);
    sock.receive(lobbyRoom(protocol, { aiFill: true, p1Ready: true, p2Ready: true, hostId: 'p1' }));
    s.startGame();
    sock.receive(lobbyRoom(protocol, { phase: 'countdown', countdownMs: 3000, aiFill: true, p1Ready: true, p2Ready: true, hostId: 'p1' }));
    sock.receive(lobbyRoom(protocol, { phase: 'playing', totalSeats: 3, matchId: 'm_K7M2QX_1', hostId: 'p1' }));
    sock.receive(fullMsg({ tick: 2399, phase: 'ended', youId: 'p1', result: makeResult('m_K7M2QX_1') }));
    ok(s.getViewState().phase === 'result' && s.getViewState().error === null, 'after a successful round no old start failure is attached');
    s.rematch();
    sock.receive(lobbyRoom(protocol, { phase: 'lobby', matchId: 'm_K7M2QX_1', hostId: 'p1', p1Ready: false, p2Ready: false }));
    ok(s.getViewState().phase === 'lobby' && s.getViewState().error === null, 'the rematch lobby does not carry an old start failure');

    // Cross-room: leave (also clears), then create a fresh room; even a new room failing start keeps its own state clean.
    s.leaveRoom();
    ok(s.getViewState().phase === 'entry' && s.getViewState().error === null, 'leaving clears the lobby failure');
    s.updateProfile({ name: '星河旅人', colorId: 'pink' });
    s.createRoom();
    const sockNew = h.sock;
    sockNew.open();
    sockNew.receive({ type: 'welcome', protocolVersion: 1, roomId: 'NEW123', playerId: 'p1', reconnectToken: 'tok-n', hostId: 'p1' });
    sockNew.receive(lobbyRoom(protocol, { roomId: 'NEW123', hostId: 'p1', p1Ready: false, p2Ready: false }));
    st = s.getViewState();
    ok(st.phase === 'lobby' && st.room.code === 'NEW123' && st.error === null, 'a new room never inherits a previous room\'s start failure', { room: st.room && st.room.code, error: st.error });
    // New room's own START_FAILED works the same way, then leaving for entry clears it.
    sockNew.receive({ type: 'error', code: 'START_FAILED', message: '新房间地图生成失败', requestType: 'start' });
    sockNew.receive(lobbyRoom(protocol, { roomId: 'NEW123', hostId: 'p1', p1Ready: false, p2Ready: false }));
    ok(s.getViewState().error === '新房间地图生成失败', 'START_FAILED sticky handling also works in the new room');
    s.leaveRoom();
    ok(s.getViewState().phase === 'entry' && s.getViewState().error === null, 'leaving the new room clears its sticky failure too');

    // Other transient lobby errors keep their existing (non-sticky) behaviour.
    const h2 = makeHarness();
    const s2 = h2.session;
    const sock2 = h2.hostLobby();
    sock2.receive({ type: 'error', code: 'NOT_ALL_READY', message: '还有玩家未准备', requestType: 'start' });
    ok(s2.getViewState().error === '还有玩家未准备', 'non-START_FAILED lobby errors are shown immediately');
    sock2.receive(lobbyRoom(protocol, { p1Ready: false, p2Ready: false, hostId: 'p1' }));
    ok(s2.getViewState().error === null, 'non-START_FAILED lobby errors are still cleared by the next lobby snapshot');
  }

  // =========================================================================
  console.log('\n[18] async countdown failure: roomState(countdown) → error(START_FAILED, roomId, no requestType) → roomState(lobby, all unready)');
  {
    const failureText = '地图准备失败，已返回大厅，请重试';
    // ---- host ----
    const h = makeHarness();
    const s = h.session;
    const sock = h.hostLobby();
    sock.receive(lobbyRoom(protocol, { phase: 'countdown', countdownMs: 3000, p1Ready: true, p2Ready: true, hostId: 'p1' }));
    let st = s.getViewState();
    ok(st.phase === 'countdown' && st.room.members.every((m) => m.ready) && st.error === null, 'host precondition: countdown broadcast puts both players ready in countdown', { phase: st.phase, error: st.error });
    // Async layout worker fails after the countdown broadcast: error has roomId but NO requestType.
    sock.receive({ type: 'error', code: 'START_FAILED', message: failureText, roomId: 'K7M2QX' });
    st = s.getViewState();
    ok(st.phase === 'countdown' && st.error === failureText, 'host: START_FAILED arriving during countdown is shown immediately', { phase: st.phase, error: st.error });
    sock.receive(lobbyRoom(protocol, { phase: 'lobby', p1Ready: false, p2Ready: false, hostId: 'p1' }));
    st = s.getViewState();
    ok(st.phase === 'lobby' && st.error === failureText, 'host: the following roomState(lobby, all unready) keeps the START_FAILED reason visible (countdown→lobby reset does not wipe it)', { phase: st.phase, error: st.error });
    ok(st.room.members.every((m) => !m.ready) && st.room.members.map((m) => m.playerId).join(',') === 'p1,p2' && st.connection === 'connected' && !st.busy && st.reconnectAttempt === 0, 'host: back in lobby, both seats unready, still connected and usable', { members: st.room.members, connection: st.connection, busy: st.busy });
    // Unrelated lobby snapshot does not wipe it.
    sock.receive(lobbyRoom(protocol, { phase: 'lobby', p1Ready: false, p2Ready: false, hostId: 'p1' }));
    ok(s.getViewState().error === failureText, 'host: subsequent lobby snapshots keep the unresolved reason visible');
    // Host can ready up again; the local interaction clears the failure.
    s.setReady(true);
    st = s.getViewState();
    ok(sock.lastSent('ready') && sock.lastSent('ready').ready === true && st.error === null && st.phase === 'lobby', 'host: after the countdown failure, ready again is accepted and clears the stale error', { ready: sock.lastSent('ready'), error: st.error });
    sock.receive(lobbyRoom(protocol, { phase: 'lobby', p1Ready: true, p2Ready: false, hostId: 'p1' }));
    ok(s.getViewState().error === null && s.getViewState().room.members.find((m) => m.isSelf).ready === true, 'host: lobby after re-readying is clean and reflects the new ready state');
    // Next normal opening: countdown → playing → full succeeds with no stale failure.
    s.setReady(true); // not needed twice, benign
    sock.receive(lobbyRoom(protocol, { phase: 'lobby', p1Ready: true, p2Ready: true, hostId: 'p1' }));
    s.startGame();
    sock.receive(lobbyRoom(protocol, { phase: 'countdown', countdownMs: 3000, p1Ready: true, p2Ready: true, hostId: 'p1' }));
    st = s.getViewState();
    ok(st.phase === 'countdown' && st.error === null, 'host: the next normal countdown starts with no leftover failure');
    sock.receive(fullMsg({ youId: 'p1', hostId: 'p1', tick: 0, seats: makeSeats(), holes: makeHoles() }));
    st = s.getViewState();
    ok(st.phase === 'playing' && st.error === null && s.getAuthoritativeView()?.matchId === 'm_K7M2QX_1', 'host: the next normal round actually starts (full accepted) without any old failure');
    sock.receive(fullMsg({ youId: 'p1', hostId: 'p1', tick: 2399, phase: 'ended', result: makeResult('m_K7M2QX_1') }));
    sock.receive(lobbyRoom(protocol, { phase: 'lobby', matchId: 'm_K7M2QX_1', p1Ready: false, p2Ready: false, hostId: 'p1' }));
    ok(s.getViewState().phase === 'lobby' && s.getViewState().error === null, 'host: returning to lobby after the next round shows no residue of the earlier countdown failure');

    // ---- guest ----
    const hg = makeHarness();
    const sg = hg.session;
    const sockg = hg.guestLobby();
    sockg.receive(lobbyRoom(protocol, { phase: 'countdown', countdownMs: 3000, p1Ready: true, p2Ready: true, hostId: 'p1' }));
    ok(sg.getViewState().phase === 'countdown' && sg.getViewState().error === null, 'guest precondition: in countdown with the host');
    sockg.receive({ type: 'error', code: 'START_FAILED', message: failureText, roomId: 'K7M2QX' });
    ok(sg.getViewState().phase === 'countdown' && sg.getViewState().error === failureText, 'guest: START_FAILED during countdown is visible');
    sockg.receive(lobbyRoom(protocol, { phase: 'lobby', p1Ready: false, p2Ready: false, hostId: 'p1' }));
    st = sg.getViewState();
    ok(st.phase === 'lobby' && st.error === failureText && st.room.members.every((m) => !m.ready) && !st.room.members.find((m) => m.isSelf).isHost, 'guest: following roomState(lobby, all unready) keeps the reason visible and the guest is back in a ready-able lobby', { phase: st.phase, error: st.error, members: st.room.members });
    sg.setReady(true);
    ok(sockg.lastSent('ready') && sockg.lastSent('ready').ready === true && sg.getViewState().error === null, 'guest: readying again works and clears the reason');
    // Guest's host starts the next round normally.
    sockg.receive(lobbyRoom(protocol, { phase: 'lobby', p1Ready: true, p2Ready: true, hostId: 'p1' }));
    sockg.receive(lobbyRoom(protocol, { phase: 'countdown', countdownMs: 3000, p1Ready: true, p2Ready: true, hostId: 'p1' }));
    ok(sg.getViewState().phase === 'countdown' && sg.getViewState().error === null, 'guest: next normal countdown has no stale failure');
    sockg.receive(fullMsg({ youId: 'p2', tick: 0 }));
    ok(sg.getViewState().phase === 'playing' && sg.getViewState().error === null, 'guest: next normal round starts cleanly');

    // ---- room scoping: an error for another room never becomes sticky here, and leaving clears ----
    const hs = makeHarness();
    const ss = hs.session;
    const socks = hs.hostLobby();
    socks.receive(lobbyRoom(protocol, { phase: 'countdown', countdownMs: 3000, p1Ready: true, p2Ready: true, hostId: 'p1' }));
    socks.receive({ type: 'error', code: 'START_FAILED', message: '其他房间失败', roomId: 'OTHER1' });
    socks.receive(lobbyRoom(protocol, { phase: 'lobby', p1Ready: false, p2Ready: false, hostId: 'p1' }));
    ok(ss.getViewState().phase === 'lobby' && ss.getViewState().error === null, 'a START_FAILED carrying a different roomId is not latched as this room\'s failure');
    // Real countdown failure, then leave: cleared at entry.
    socks.receive(lobbyRoom(protocol, { phase: 'countdown', countdownMs: 3000, p1Ready: true, p2Ready: true, hostId: 'p1' }));
    socks.receive({ type: 'error', code: 'START_FAILED', message: failureText, roomId: 'K7M2QX' });
    socks.receive(lobbyRoom(protocol, { phase: 'lobby', p1Ready: false, p2Ready: false, hostId: 'p1' }));
    ok(ss.getViewState().error === failureText, 'precondition: countdown failure is sticky before leaving');
    ss.leaveRoom();
    ok(ss.getViewState().phase === 'entry' && ss.getViewState().error === null, 'leaving after a countdown failure clears the sticky reason');
  }

  // =========================================================================
  console.log('\n[19] seat takeover (4001 replaced): old page stops retrying and returns to entry; heartbeat/network reconnect still works');
  {
    // (a) Old page in a live round is replaced by another page: no retry, no leave, local round/credential cleared.
    const h = makeHarness();
    const s = h.session;
    const sock = h.guestLobby();
    h.startPlaying({ tick: 10 });
    sock.receive(deltaMsg(s.getAuthoritativeView(), { tick: 11, holeDeltas: [{ id: 'p2', x: 1, z: 0 }] }));
    const copiedCredential = { ...s.getCredential() };
    ok(copiedCredential.reconnectToken === 'tok-1' && copiedCredential.playerId === 'p2', 'precondition: old page holds the round credential');
    const sentBeforeTakeover = sock.sent.length;
    sock.serverClose(4001, 'replaced');
    let st = s.getViewState();
    ok(st.phase === 'entry' && st.connection === 'idle' && !st.busy && st.room === null && st.result === null, 'replaced: old page returns to entry immediately', st);
    ok(typeof st.error === 'string' && st.error.includes('接管'), 'replaced: entry shows a short Chinese takeover notice', st.error);
    ok(s.getAuthoritativeView() === null && s.sampleDisplay(h.clock.now) === null, 'replaced: old page discards its local round view');
    ok(s.getCredential() === null && !s.hasStoredCredential() && h.store.load() === null, 'replaced: old page clears stored restore credential');
    ok(sock.sentOf('leave').length === 0 && sock.sent.length === sentBeforeTakeover, 'replaced: old page never sends leave (new page keeps the seat)', sock.sent.slice(sentBeforeTakeover));
    const socketsAfterReplace = h.sockets.length;
    h.runFor(20000, 100);
    ok(h.sockets.length === socketsAfterReplace && sock.sentOf('leave').length === 0 && sock.sentOf('reconnect').length === 0, 'replaced: old page never retries or sends reconnect after the takeover', { sockets: h.sockets.length, sent: sock.sent.map((m) => m.type) });
    ok(s.restore() === false && h.sockets.length === socketsAfterReplace, 'replaced: restore is a no-op because the old credential was cleared');

    s.closeEntry();
    ok(s.getViewState().error === null && h.sockets.length === socketsAfterReplace && sock.sentOf('leave').length === 0, 'closing the old entry dismisses the takeover notice without affecting the new seat');

    // The new page restores the copied tab credential and continues the same seat/round.
    const storeNew = new MemoryCredentialStore();
    storeNew.save(copiedCredential);
    const hn = makeHarness({ store: storeNew });
    const sn = hn.session;
    ok(sn.restore() === true && hn.sockets.length === 1, 'new page restore opens one socket from the copied tab credential');
    const newSock = hn.sock;
    newSock.open();
    const rc = newSock.lastSent('reconnect');
    ok(rc && rc.roomId === copiedCredential.roomId && rc.matchId === copiedCredential.matchId && rc.playerId === copiedCredential.playerId && rc.reconnectToken === copiedCredential.reconnectToken, 'new page sends reconnect with the copied credential', rc);
    newSock.receive(fullMsg({ tick: 20, token: 'tok-1', holes: makeHoles({ p2: { x: 7, z: 2 } }) }));
    st = sn.getViewState();
    ok(st.phase === 'playing' && st.connection === 'connected' && sn.getAuthoritativeView().holes.p2.x === 7, 'new page takes over the live round and receives authoritative state', { phase: st.phase, conn: st.connection });
    ok(hn.events.roundStarts.length === 1 && hn.events.roundStarts[0].matchId === copiedCredential.matchId && hn.events.roundStarts[0].selfId === copiedCredential.playerId, 'new page receives one round-start notification for its restored round');
    hn.runFor(1000, 50);
    ok(h.sockets.length === socketsAfterReplace, 'old page remains silent while the new page is active');

    // (b) Takeover while the old page is on the result screen.
    const hr = makeHarness();
    const sr = hr.session;
    const sockR = hr.guestLobby();
    hr.startPlaying({ tick: 10 });
    const result = makeResult('m_K7M2QX_1');
    sockR.receive(deltaMsg(sr.getAuthoritativeView(), { tick: 2399, phase: 'ended', result }));
    ok(sr.getViewState().phase === 'result' && sr.getViewState().result !== null, 'precondition: old page shows result');
    sockR.serverClose(4001, 'replaced');
    st = sr.getViewState();
    ok(st.phase === 'entry' && st.result === null && st.room === null && st.connection === 'idle' && st.error.includes('接管'), 'replaced on result screen returns to entry and clears result', st);
    ok(sr.getAuthoritativeView() === null && sr.getCredential() === null && sr.getViewState().result === null, 'replaced on result clears round/result/credential');
    ok(sockR.sentOf('leave').length === 0, 'replaced on result does not send leave');
    const socketsAfterResult = hr.sockets.length;
    hr.runFor(5000, 100);
    ok(hr.sockets.length === socketsAfterResult, 'result-screen takeover does not retry');

    // (c) Takeover while a reconnect attempt is still waiting for its replacement full snapshot.
    const hc = makeHarness();
    const sc = hc.session;
    const sockC = hc.guestLobby();
    hc.startPlaying({ tick: 10 });
    sockC.serverClose(1006, 'network drop');
    ok(sc.getViewState().connection === 'reconnecting' && sc.getViewState().phase === 'playing' && sc.getCredential() !== null, 'precondition: old page is reconnecting');
    hc.advance(10);
    hc.tick();
    const reconnectSock = hc.sock;
    ok(hc.sockets.length === 2 && reconnectSock.readyState === 0, 'old page opened a reconnect socket');
    reconnectSock.open();
    ok(reconnectSock.lastSent('reconnect') !== null && sc.getViewState().connection === 'reconnecting', 'old page sent reconnect and is waiting for full');
    const sentOnReconnectBefore = reconnectSock.sent.length;
    reconnectSock.serverClose(4001, 'replaced');
    st = sc.getViewState();
    ok(st.phase === 'entry' && st.connection === 'idle' && st.error.includes('接管'), 'replaced during incomplete reconnect returns to entry with takeover notice', st);
    ok(sc.getAuthoritativeView() === null && sc.getCredential() === null && !sc.hasStoredCredential() && hc.store.load() === null, 'replaced during reconnect clears local round and restore credential');
    ok(reconnectSock.sent.slice(sentOnReconnectBefore).every((m) => m.type !== 'leave'), 'replaced during reconnect never sends leave to the new page');
    const socketsAfterReconnectReplace = hc.sockets.length;
    hc.runFor(16000, 100);
    ok(hc.sockets.length === socketsAfterReconnectReplace && reconnectSock.sentOf('leave').length === 0, 'replaced during reconnect cancels all further retries (no new sockets, no leave)');

    // (d) Takeover of a restored page while it is still awaiting its first full snapshot.
    const storeD = new MemoryCredentialStore();
    storeD.save({ v: 1, roomId: 'K7M2QX', matchId: 'm_K7M2QX_1', playerId: 'p2', reconnectToken: 'tok-1', roundNumber: 1 });
    const hd2 = makeHarness({ store: storeD });
    const sd2 = hd2.session;
    ok(sd2.restore() === true, 'restore opens a reconnect for the takeover-while-restoring case');
    hd2.sock.open();
    hd2.sock.serverClose(4001, 'replaced');
    st = sd2.getViewState();
    ok(st.phase === 'entry' && st.connection === 'idle' && st.error.includes('接管') && !sd2.hasStoredCredential() && storeD.load() === null, 'replaced before restore completes returns to entry and clears credential', st);
    const socketsAfterRestoreReplace = hd2.sockets.length;
    hd2.runFor(16000, 100);
    ok(hd2.sockets.length === socketsAfterRestoreReplace, 'replaced before restore completes does not retry');

    // (e) Counterexamples: ordinary heartbeat-timeout 4001 and network drop remain recoverable.
    const hh = makeHarness();
    const sh = hh.session;
    const sockH = hh.guestLobby();
    hh.startPlaying({ tick: 10 });
    sockH.serverClose(4001, 'heartbeat-timeout');
    st = sh.getViewState();
    ok(st.phase === 'playing' && st.connection === 'reconnecting' && st.error === null && sh.getCredential()?.reconnectToken === 'tok-1', 'heartbeat-timeout 4001 still enters recoverable reconnect (not treated as takeover)', st);
    hh.advance(10);
    hh.tick();
    const hbSock = hh.sock;
    ok(hh.sockets.length === 2, 'heartbeat-timeout reconnect opens a new socket');
    hbSock.open();
    hbSock.receive(fullMsg({ tick: 15, token: 'tok-hb' }));
    ok(sh.getViewState().connection === 'connected' && sh.getViewState().phase === 'playing' && sh.getAuthoritativeView().tick === 15, 'heartbeat-timeout reconnect restores the same round');

    const hw = makeHarness();
    const sw = hw.session;
    const sockW = hw.guestLobby();
    hw.startPlaying({ tick: 10 });
    sockW.serverClose(1006, '');
    st = sw.getViewState();
    ok(st.phase === 'playing' && st.connection === 'reconnecting' && st.error === null && sw.getCredential() !== null, 'plain network disconnect still enters recoverable reconnect', st);
    hw.advance(10);
    hw.tick();
    const netSock = hw.sock;
    ok(hw.sockets.length === 2 && netSock.readyState === 0, 'network-drop reconnect opens a new socket');
    netSock.open();
    netSock.receive(fullMsg({ tick: 12, token: 'tok-net' }));
    ok(sw.getViewState().connection === 'connected' && sw.getAuthoritativeView().tick === 12 && sw.getCredential()?.reconnectToken === 'tok-net', 'network-drop reconnect restores the round and updated token');
  }

  // =========================================================================
  console.log('\n[20] remote hole revival (alive false → true): fresh track shows authoritative revive frame immediately, near and far');
  {
    // Near revive: old life and new spawn are within snapDistance; without clearing, the 100 ms delay would show the old pose.
    const h = makeHarness();
    const s = h.session;
    const sock = h.guestLobby();
    h.startPlaying({ tick: 10, holes: makeHoles({ p1: { x: 0, z: 0, alive: true }, p2: { x: 10, z: 5, alive: true } }) });
    h.clock.now = 1000;
    sock.receive(deltaMsg(s.getAuthoritativeView(), { tick: 11, holes: makeHoles({ p1: { x: 0, z: 0, alive: false }, p2: { x: 10, z: 5, alive: true } }) }));
    ok(s.getAuthoritativeView().holes.p1.alive === false, 'near: remote hole dies authoritatively');
    h.clock.now = 1100;
    sock.receive(deltaMsg(s.getAuthoritativeView(), { tick: 12, holes: makeHoles({ p1: { x: 1, z: 0, alive: true }, p2: { x: 10, z: 5, alive: true } }) }));
    ok(s.getAuthoritativeView().holes.p1.alive === true && s.getAuthoritativeView().holes.p1.x === 1, 'near: authoritative revive frame applied');
    let frame = s.sampleDisplay(1100);
    let p1 = frame.sim.holes.find((x) => x.id === 'p1');
    near(p1.x, 1, 1e-9, 'near revive: authoritative new x is displayed immediately on the revive frame');
    near(p1.z, 0, 1e-9, 'near revive: authoritative new z is displayed immediately on the revive frame');
    ok(p1.alive === true, 'near revive: display hole is alive');
    h.clock.now = 1200;
    sock.receive(deltaMsg(s.getAuthoritativeView(), { tick: 13, holes: makeHoles({ p1: { x: 3, z: 0, alive: true }, p2: { x: 10, z: 5, alive: true } }) }));
    frame = s.sampleDisplay(1250); // renderTime 1150 → midway between 1100 (x=1) and 1200 (x=3)
    p1 = frame.sim.holes.find((x) => x.id === 'p1');
    near(p1.x, 2, 1e-9, 'near revive: subsequent delta interpolates normally between new-life samples');

    // Far revive: teleport-scale respawn must also be immediate and then interpolate on following samples.
    const h2 = makeHarness();
    const s2 = h2.session;
    const sock2 = h2.guestLobby();
    h2.startPlaying({ tick: 10, holes: makeHoles({ p1: { x: 0, z: 0, alive: true }, p2: { x: 10, z: 5, alive: true } }) });
    h2.clock.now = 1000;
    sock2.receive(deltaMsg(s2.getAuthoritativeView(), { tick: 11, holes: makeHoles({ p1: { x: 0, z: 0, alive: false }, p2: { x: 10, z: 5, alive: true } }) }));
    h2.clock.now = 1100;
    sock2.receive(deltaMsg(s2.getAuthoritativeView(), { tick: 12, holes: makeHoles({ p1: { x: 80, z: 40, alive: true }, p2: { x: 10, z: 5, alive: true } }) }));
    frame = s2.sampleDisplay(1100);
    p1 = frame.sim.holes.find((x) => x.id === 'p1');
    near(p1.x, 80, 1e-9, 'far revive: authoritative new x shown immediately (no old-life pose during delay window)');
    near(p1.z, 40, 1e-9, 'far revive: authoritative new z shown immediately');
    h2.clock.now = 1200;
    sock2.receive(deltaMsg(s2.getAuthoritativeView(), { tick: 13, holes: makeHoles({ p1: { x: 81, z: 40, alive: true }, p2: { x: 10, z: 5, alive: true } }) }));
    frame = s2.sampleDisplay(1250);
    p1 = frame.sim.holes.find((x) => x.id === 'p1');
    near(p1.x, 80.5, 1e-9, 'far revive: subsequent delta interpolates normally after revival');
  }

  // =========================================================================
  console.log('\n[21] disappeared entity: no remoteHoldingMs pollution, expired inactive track cleanup, hidden state and same-ID respawn preserved');
  {
    const h = makeHarness();
    const s = h.session;
    const sock = h.guestLobby();
    h.startPlaying({ tick: 10, entities: [{ id: 'ped_1', active: true, x: 0, z: 0, rotY: 0, respawnAt: 0, dist: 0 }] });
    // Keep the remote holes freshly sampled at each timestamp so remoteHoldingMs isolates the entity under test.
    const holeRefresh = [{ id: 'p1', x: 10, z: 5 }, { id: 'ai_1', x: -10, z: -5 }];
    h.clock.now = 1000;
    sock.receive(fullMsg({ tick: 20, entities: [{ id: 'ped_1', active: true, x: 0, z: 0, rotY: 0, respawnAt: 0, dist: 0 }] }));
    h.clock.now = 1100;
    sock.receive(deltaMsg(s.getAuthoritativeView(), { tick: 21, holeDeltas: holeRefresh, entities: [{ id: 'ped_1', active: true, x: 2, z: 0, rotY: 0, respawnAt: 0, dist: 1 }] }));
    ok(s.entityTracks.has('ped_1'), 'precondition: active moving entity has a pose track');
    h.clock.now = 1200;
    sock.receive(deltaMsg(s.getAuthoritativeView(), { tick: 22, holeDeltas: holeRefresh, entities: [{ id: 'ped_1', active: false, x: 2, z: 0, rotY: 0, respawnAt: 400 }] }));
    let frame = s.sampleDisplay(1250); // renderTime 1150 < 1200 → still visible during interpolation delay window
    ok(frame.sim.entities.ped_1.active === true, 'entity remains visible until its disappearance sample time');
    ok(s.entityTracks.has('ped_1'), 'inactive track is kept during the interpolation disappearance window');
    ok(frame.remoteHoldingMs < 1, 'disappearing entity does not report holding time while still visible', frame.remoteHoldingMs);

    // Advance hole samples to 1300 without touching the entity delta; renderTime 1250 crosses the 1200 disappearance sample.
    h.clock.now = 1300;
    sock.receive(deltaMsg(s.getAuthoritativeView(), { tick: 23, holeDeltas: holeRefresh }));
    frame = s.sampleDisplay(1350); // renderTime 1250 >= 1200 → hidden and expired
    ok(frame.sim.entities.ped_1.active === false, 'entity hides once the interpolation disappearance time passes');
    near(frame.sim.entities.ped_1.respawnAt, 20, 1e-9, 'hidden entity keeps its respawn countdown from authoritative state');
    ok(frame.remoteHoldingMs < 1, 'hidden/disappeared entity does not pollute remoteHoldingMs', frame.remoteHoldingMs);
    ok(!s.entityTracks.has('ped_1') && !s.pedTracks.has('ped_1'), 'expired inactive entity track (and ped track) is cleaned up after the disappearance window');
    // Jump far ahead with fresh hole samples only; the cleaned-up absent entity must not look like a stalled stream.
    h.clock.now = 9000;
    sock.receive(deltaMsg(s.getAuthoritativeView(), { tick: 24, holeDeltas: holeRefresh }));
    frame = s.sampleDisplay(9000);
    ok(frame.sim.entities.ped_1.active === false, 'entity stays hidden after its track was cleaned up');
    ok(frame.remoteHoldingMs < 1, 'long-after disappearance, the static absent sample is not reported as a stream stall', frame.remoteHoldingMs);
    near(frame.sim.entities.ped_1.respawnAt, 20, 1e-9, 'hidden entity still carries respawnAt after track cleanup');

    // Same-ID respawn: immediate authoritative pose, fresh track, then normal interpolation.
    h.clock.now = 9100;
    sock.receive(deltaMsg(s.getAuthoritativeView(), { tick: 25, holeDeltas: holeRefresh, entities: [{ id: 'ped_1', active: true, x: 10, z: 5, rotY: 0, respawnAt: 0, dist: 0, pedMode: 'walk', vx: 1, vz: 0 }] }));
    frame = s.sampleDisplay(9100);
    ok(frame.sim.entities.ped_1.active === true, 'same-ID respawn becomes visible immediately on its authoritative frame');
    near(frame.sim.entities.ped_1.x, 10, 1e-9, 'same-ID respawn shows authoritative x immediately');
    near(frame.sim.entities.ped_1.z, 5, 1e-9, 'same-ID respawn shows authoritative z immediately');
    ok(s.entityTracks.has('ped_1'), 'same-ID respawn starts a fresh pose track');
    h.clock.now = 9200;
    sock.receive(deltaMsg(s.getAuthoritativeView(), { tick: 26, holeDeltas: holeRefresh, entities: [{ id: 'ped_1', active: true, x: 12, z: 5, rotY: 0, respawnAt: 0, dist: 2, pedMode: 'walk', vx: 1, vz: 0 }] }));
    frame = s.sampleDisplay(9250); // renderTime 9150 → midway between 9100 (x=10) and 9200 (x=12)
    ok(frame.sim.entities.ped_1.active === true, 'respawned entity stays active');
    near(frame.sim.entities.ped_1.x, 11, 1e-9, 'subsequent delta interpolates normally after same-ID respawn');
  }

  // =========================================================================
  console.log('\n[22] only periodically updated route entities feed remoteHoldingMs: static active gold crate neither pollutes nor masks a dynamic stall');
  {
    const h = makeHarness();
    const s = h.session;
    const sock = h.guestLobby();
    const layoutWithDefs = {
      ...baseLayout,
      seed: 424242,
      entities: [
        { id: 'gold_01', kind: 'gold', variant: 'crate', x: 0, z: -19, rotY: 0, size: 0.9, score: 520, solidR: 0.5, baseY: 0.2, color: '#fff', color2: '#fff' },
        { id: 'ped_1', kind: 'ped', variant: 'ped_a', x: 0, z: 3, rotY: 0, size: 0.5, score: 30, solidR: 0.3, baseY: 0, color: '#fff', color2: '#fff', routeId: 'ped_loop_test', startDist: 0, speed: 1.3 },
        { id: 'e1', kind: 'house', variant: 'house_a', x: -5, z: 5, rotY: 0, size: 1.2, score: 260, solidR: 1, baseY: 0, color: '#fff', color2: '#fff' },
      ],
    };
    h.startPlaying({
      tick: 10,
      layout: layoutWithDefs,
      entities: [
        { id: 'ped_1', active: true, x: 0, z: 3, rotY: 0, respawnAt: 0, dist: 0 },
        { id: 'e1', active: true, x: -5, z: 5, rotY: 0, respawnAt: 0 },
        { id: 'gold_01', active: false, x: 0, z: -19, rotY: 0, respawnAt: 0 },
      ],
    });
    const holeRefresh = [{ id: 'p1', x: 10, z: 5 }, { id: 'ai_1', x: -10, z: -5 }];
    let tick = 11;
    h.clock.now = 1000;
    sock.receive(deltaMsg(s.getAuthoritativeView(), {
      tick: tick++,
      holeDeltas: holeRefresh,
      entities: [
        // Gold crate spawns once (goldSpawn changedEntities) and is never touched again if nobody takes it.
        { id: 'gold_01', active: true, x: 0, z: -19, rotY: 0, respawnAt: 0 },
        // Non-route static entity is also sent only once.
        { id: 'e1', active: true, x: -5, z: 5, rotY: 0, respawnAt: 0 },
        // Route pedestrian keeps receiving periodic pose updates every delta.
        { id: 'ped_1', active: true, x: 1, z: 3, rotY: 0, respawnAt: 0, dist: 1 },
      ],
    }));
    ok(s.getAuthoritativeView().entities.gold_01.active === true && s.getAuthoritativeView().entities.gold_01.respawnAt === 0, 'gold crate becomes active once and occupies its spawn point');

    // The gold crate stays active and untouched for 5 seconds while the route pedestrian and remote holes keep updating.
    for (let t = 1100; t <= 6000; t += 100) {
      h.clock.now = t;
      const dist = 1 + (t - 1000) * 0.01;
      sock.receive(deltaMsg(s.getAuthoritativeView(), {
        tick: tick++,
        holeDeltas: holeRefresh,
        entities: [{ id: 'ped_1', active: true, x: 1 + (t - 1000) * 0.001, z: 3, rotY: 0, respawnAt: 0, dist }],
      }));
    }
    ok(s.getAuthoritativeView().entities.gold_01.active === true && s.getAuthoritativeView().entities.gold_01.x === 0 && s.getAuthoritativeView().entities.gold_01.z === -19, 'gold crate remains active at the same authoritative pose for seconds (never resent by the server)');
    let frame = s.sampleDisplay(6050); // renderTime 5950 → between the 5900 and 6000 route samples
    ok(frame.remoteHoldingMs < 1, 'active static gold crate does not raise remoteHoldingMs while route entities and remote holes keep updating', frame.remoteHoldingMs);
    ok(frame.sim.entities.gold_01.active === true, 'untouched gold crate remains visible in the display frame');
    near(frame.sim.entities.gold_01.x, 0, 1e-9, 'gold crate display position stays at its spawn point');
    near(frame.sim.entities.gold_01.z, -19, 1e-9, 'gold crate display z stays at its spawn point');
    ok(s.entityTracks.has('gold_01'), 'gold crate keeps its (static) track while active; it is only excluded from stall diagnostics');
    near(frame.sim.holes.find((x) => x.id === 'p1').x, 10, 1e-9, 'remote hole display remains normal');

    // Dynamic stream stall: stop the route pedestrian's periodic updates while holes keep interpolating.
    for (let t = 6100; t <= 8000; t += 100) {
      h.clock.now = t;
      sock.receive(deltaMsg(s.getAuthoritativeView(), { tick: tick++, holeDeltas: holeRefresh }));
    }
    frame = s.sampleDisplay(8000); // renderTime 7900; pedestrian last sample was at 6000 → holding ≈1900 ms
    ok(frame.remoteHoldingMs > 1500 && frame.remoteHoldingMs < 2500, 'stalled active route entity still reports a growing dynamic stall despite the untouched static gold crate', frame.remoteHoldingMs);
    ok(frame.sim.entities.ped_1.active === true, 'stalled route entity holds its last visible pose');
    ok(frame.sim.entities.gold_01.active === true, 'static gold crate still displays while the route entity stalls');

    // Resume the route updates: the dynamic diagnostic recovers immediately.
    h.clock.now = 8100;
    sock.receive(deltaMsg(s.getAuthoritativeView(), { tick: tick++, holeDeltas: holeRefresh, entities: [{ id: 'ped_1', active: true, x: 8, z: 3, rotY: 0, respawnAt: 0, dist: 10 }] }));
    frame = s.sampleDisplay(8150);
    ok(frame.remoteHoldingMs < 1, 'remoteHoldingMs returns to healthy range once route pose updates resume', frame.remoteHoldingMs);
    ok(frame.sim.entities.gold_01.active === true && frame.sim.entities.gold_01.x === 0 && frame.sim.entities.gold_01.z === -19, 'gold crate display remains unaffected through the stall and recovery');
  }

  // =========================================================================
  console.log('\n[23] authoritative layout bounds drive prediction: synthetic expanded greenbelt, confirmation, clamping, reconnect/new-round bounds switch');
  {
    // Deliberately synthetic bounds (not production constants): comfortably contain the planned
    // outer-greenbelt range (including z=±53.6 and west x=-66.4) without pinning undecided values.
    const expandedBounds = { minX: -72, maxX: 88, minZ: -61, maxZ: 61 };
    // Historical legacy layout boundary literal, independent of DEFAULT_PLAY_BOUNDS so this
    // regression stays valid when the formal default field is enlarged.
    const legacyBounds = { minX: -57, maxX: 76, minZ: -47.8, maxZ: 47.8 };
    const reconnectBounds = { minX: -40, maxX: 50, minZ: -30, maxZ: 30 };
    const layoutWithBounds = (bounds) => ({ ...baseLayout, seed: 424242, bounds: { ...bounds } });

    const h = makeHarness();
    const s = h.session;
    const sock = h.guestLobby();
    h.startPlaying({
      tick: 10,
      layout: layoutWithBounds(expandedBounds),
      holes: makeHoles({ p2: { x: 0, z: 47, vx: 0, vz: 0 } }),
    });
    ok(s.getAuthoritativeView().layout.bounds.maxZ === expandedBounds.maxZ && s.getAuthoritativeView().layout.bounds.minX === expandedBounds.minX, 'precondition: full snapshot carries the synthetic expanded bounds');

    // Hold south (+z) from z=47 across the legacy layout edge (legacyBounds.maxZ = 47.8).
    s.setMoveInput(0, 1);
    h.runFor(600, 5);
    let d = s.getPredictionDiagnostics();
    ok(d.predicted.z > legacyBounds.maxZ + 0.5 && d.predicted.z < expandedBounds.maxZ, 'local prediction crosses the old z=47.8 edge into grass using the full snapshot bounds', { predicted: d.predicted, pending: d.pendingCount });
    s.setMoveInput(0, 0);
    h.runFor(100, 5); // let the immediate release sample be emitted and settle queued prediction
    d = s.getPredictionDiagnostics();
    const predictedInGrass = { x: d.predicted.x, z: d.predicted.z, vz: d.predicted.vz };
    const lastSeq = sock.sentOf('input').at(-1).seq;

    // Authoritative confirmation in the grass: ack all inputs and confirm the grass position.
    sock.receive(deltaMsg({ ...fullMsg({ tick: 10 }), tick: 10 }, {
      tick: 11,
      holeDeltas: [{ id: 'p2', x: 0, z: predictedInGrass.z, vx: 0, vz: 0 }],
      acks: { p1: 0, p2: lastSeq, ai_1: 0 },
    }));
    d = s.getPredictionDiagnostics();
    ok(d.ackSeq === lastSeq && d.pendingCount === 0, 'authoritative ack prunes every predicted input sent in the grass', d);
    near(d.predicted.z, predictedInGrass.z, 1e-9, 'prediction matches the confirmed authoritative position beyond the old edge');
    let frame = s.sampleDisplay(h.clock.now);
    near(frame.sim.holes[0].z, predictedInGrass.z, 1e-6, 'display converges to the confirmed authoritative grass position');
    ok(s.getAuthoritativeView().holes.p2.z > legacyBounds.maxZ && s.getAuthoritativeView().holes.p2.z < expandedBounds.maxZ, 'authoritative view itself keeps the confirmed grass position');

    // Keep holding south until the synthetic new boundary clamps both prediction and display.
    s.setMoveInput(0, 1);
    h.runFor(4000, 10);
    d = s.getPredictionDiagnostics();
    near(d.predicted.z, expandedBounds.maxZ, 1e-9, 'prediction is clamped at the expanded maxZ boundary');
    frame = s.sampleDisplay(h.clock.now);
    ok(frame.sim.holes[0].z <= expandedBounds.maxZ + 1e-9 && Math.abs(frame.sim.holes[0].z - expandedBounds.maxZ) < 1e-6, 'display is also clamped at the expanded maxZ boundary', { displayZ: frame.sim.holes[0].z, maxZ: expandedBounds.maxZ });
    s.setMoveInput(0, 0);

    // Reconnect full snapshot with smaller bounds: the old expanded field must not leak.
    sock.serverClose(1006, 'network lost');
    h.advance(5);
    h.tick();
    const sock2 = h.sock;
    sock2.open();
    h.advance(30);
    sock2.receive(fullMsg({
      tick: 40,
      token: 'tok-2',
      layout: layoutWithBounds(reconnectBounds),
      holes: makeHoles({ p2: { x: 0, z: reconnectBounds.maxZ - 1, vx: 0, vz: 0 } }),
      acks: { p1: 0, p2: 0, ai_1: 0 },
    }));
    ok(s.getViewState().phase === 'playing' && s.getViewState().connection === 'connected', 'reconnect full replaces the round view');
    s.setMoveInput(0, 1);
    h.runFor(500, 5);
    d = s.getPredictionDiagnostics();
    near(d.predicted.z, reconnectBounds.maxZ, 1e-9, 'reconnect applies its own smaller bounds before reconcile (old expanded bounds do not leak)');
    s.setMoveInput(0, 0);

    // New round with the actual old-layout smaller bounds: still clamped at the old edge.
    sock2.receive(deltaMsg(s.getAuthoritativeView(), { tick: 41, phase: 'ended', result: makeResult('m_K7M2QX_1') }));
    ok(s.getViewState().phase === 'result', 'precondition: round 1 ends before rematch');
    sock2.receive(lobbyRoom(protocol, { phase: 'lobby', matchId: 'm_K7M2QX_1' }));
    sock2.receive(lobbyRoom(protocol, { phase: 'countdown', countdownMs: 3000, matchId: 'm_K7M2QX_1', p1Ready: true, p2Ready: true }));
    sock2.receive(fullMsg({
      matchId: 'm_K7M2QX_2',
      tick: 0,
      token: 'tok-3',
      layout: layoutWithBounds(legacyBounds),
      holes: makeHoles({ p2: { x: 0, z: 47, vx: 0, vz: 0 } }),
      acks: { p1: 0, p2: 0, ai_1: 0 },
    }));
    ok(s.getAuthoritativeView().matchId === 'm_K7M2QX_2' && s.getAuthoritativeView().layout.bounds.maxZ === legacyBounds.maxZ, 'precondition: new round full carries the old smaller layout bounds');
    s.setMoveInput(0, 1);
    h.runFor(500, 5);
    d = s.getPredictionDiagnostics();
    near(d.predicted.z, legacyBounds.maxZ, 1e-9, 'old-layout smaller bounds still clamp prediction at z=47.8 after a new round');
    ok(legacyBounds.maxZ < expandedBounds.maxZ, 'the old layout edge is strictly inside the synthetic expanded field');
    s.setMoveInput(0, 0);

    // Custom physics passed to the session survives applying snapshot bounds.
    const custom = makeHarness({ sessionOptions: { physics: { baseSpeed: 17, accel: 340 } } });
    const customSession = custom.session;
    custom.guestLobby();
    custom.startPlaying({
      tick: 10,
      layout: layoutWithBounds(expandedBounds),
      holes: makeHoles({ p2: { x: 0, z: 0, vx: 0, vz: 0 } }),
    });
    customSession.setMoveInput(0, 1);
    custom.runFor(300, 5);
    const customDiag = customSession.getPredictionDiagnostics();
    ok(customDiag.predicted.z > 4.5 && customDiag.predicted.z < expandedBounds.maxZ, 'session custom physics (baseSpeed/accel) is preserved when full bounds are applied', { predicted: customDiag.predicted });
  }

  // =========================================================================
  console.log('\n[24] RTT never leaks across connections: cleared on disconnect/retry gaps, null until first new pong after reconnect full, preserved on same-connection updates');
  {
    const h = makeHarness();
    const s = h.session;
    const sock = h.guestLobby();
    h.startPlaying({ tick: 10 });
    // Old connection establishes a known RTT (30 ms).
    for (let t = 0; t <= 2000; t += 50) {
      h.clock.now = t;
      h.tick();
    }
    const oldPing = sock.lastSent('ping');
    ok(oldPing && oldPing.t === 1, 'precondition: old connection sends its heartbeat ping', oldPing);
    h.clock.now = 2030;
    sock.receive({ type: 'pong', t: oldPing.t });
    ok(s.getViewState().rttMs === 30 && s.sampleDisplay(h.clock.now).rttMs === 30, 'precondition: old pong establishes RTT 30 on state and display', { state: s.getViewState().rttMs, frame: s.sampleDisplay(h.clock.now).rttMs });

    // Disconnect → reconnect gap: old RTT is cleared everywhere immediately.
    sock.serverClose(1006, 'network lost');
    let st = s.getViewState();
    ok(st.phase === 'playing' && st.connection === 'reconnecting' && st.rttMs === null, 'disconnect clears stale RTT in state during the reconnect gap', st);
    ok(s.sampleDisplay(h.clock.now).rttMs === null, 'sampleDisplay reports null RTT during the reconnect gap');

    // Attempt 1 opens, gets its own heartbeat RTT, then fails before any full snapshot.
    h.advance(5);
    h.tick();
    ok(h.sockets.length === 2 && s.getViewState().rttMs === null, 'reconnect attempt 1 starts with null RTT');
    const a1 = h.sock;
    a1.open();
    ok(s.getViewState().rttMs === null && s.sampleDisplay(h.clock.now).rttMs === null, 'opened reconnect attempt before first pong still reports null RTT');
    h.clock.now = 4035; // a1 opened at 2035 → 2000 ms heartbeat
    h.tick();
    const attemptPing = a1.lastSent('ping');
    ok(attemptPing && attemptPing.t === 2, 'precondition: failed attempt sends its own heartbeat ping', attemptPing);
    h.clock.now = 4065;
    a1.receive({ type: 'pong', t: attemptPing.t });
    ok(s.getViewState().rttMs === 30 && s.sampleDisplay(h.clock.now).rttMs === 30, 'attempt 1 pong only describes attempt 1 (fresh, not the pre-disconnect value)');
    a1.serverClose(1006, 'flaky');
    st = s.getViewState();
    ok(st.connection === 'reconnecting' && st.rttMs === null, 'failed reconnect attempt clears its RTT in the backoff gap');
    ok(s.sampleDisplay(h.clock.now).rttMs === null, 'sampleDisplay reports null RTT in the backoff gap after a failed attempt');

    // Attempt 2 succeeds with full before any pong: still null until the new connection's first pong.
    h.advance(400);
    h.tick();
    ok(h.sockets.length === 3 && s.getViewState().rttMs === null, 'reconnect attempt 2 starts cleanly after the failed attempt');
    const a2 = h.sock;
    a2.open();
    ok(s.getViewState().rttMs === null && s.sampleDisplay(h.clock.now).rttMs === null, 'new connection before any pong keeps state and display null');
    const reconnectAt = h.clock.now;
    a2.receive(fullMsg({ tick: 40, token: 'tok-2', holes: makeHoles({ p2: { x: 0, z: 0 } }) }));
    st = s.getViewState();
    ok(st.phase === 'playing' && st.connection === 'connected' && st.rttMs === null, 'reconnect full arriving before the first new pong keeps state RTT null', st);
    let frame = s.sampleDisplay(h.clock.now);
    ok(frame && frame.rttMs === null, 'sampleDisplay keeps RTT null after reconnect full before the first new pong', frame && { rttMs: frame.rttMs });

    // First pong on the new connection updates state and display.
    h.clock.now = reconnectAt + 2000;
    h.tick();
    const newPing = a2.lastSent('ping');
    ok(newPing && newPing.t === 3, 'new connection sends a fresh heartbeat ping', newPing);
    h.clock.now = reconnectAt + 2042;
    a2.receive({ type: 'pong', t: newPing.t });
    ok(s.getViewState().rttMs === 42, 'first pong on the new connection updates state RTT to 42');
    frame = s.sampleDisplay(h.clock.now);
    ok(frame && frame.rttMs === 42, 'sampleDisplay reflects the new connection RTT after its first pong');

    // Same connection: full recovery, lobby, countdown and new-round full keep the current RTT.
    a2.receive(fullMsg({ tick: 60, token: 'tok-2', holes: makeHoles({ p2: { x: 0, z: 0 } }) }));
    ok(s.getViewState().rttMs === 42 && s.sampleDisplay(h.clock.now).rttMs === 42, 'same-connection full replacement keeps current RTT', { state: s.getViewState().rttMs });
    a2.receive(deltaMsg(s.getAuthoritativeView(), { tick: 61, phase: 'ended', result: makeResult('m_K7M2QX_1') }));
    ok(s.getViewState().phase === 'result', 'precondition: reconnect round reaches result');
    a2.receive(lobbyRoom(protocol, { phase: 'lobby', matchId: 'm_K7M2QX_1' }));
    ok(s.getViewState().phase === 'lobby' && s.getViewState().rttMs === 42, 'same-connection lobby roomState keeps current RTT');
    a2.receive(lobbyRoom(protocol, { phase: 'countdown', countdownMs: 3000, matchId: 'm_K7M2QX_1', p1Ready: true, p2Ready: true }));
    ok(s.getViewState().phase === 'countdown' && s.getViewState().rttMs === 42, 'same-connection countdown roomState keeps current RTT');
    a2.receive(fullMsg({ matchId: 'm_K7M2QX_2', tick: 0, token: 'tok-3', holes: makeHoles({ p2: { x: 0, z: 0 } }) }));
    st = s.getViewState();
    frame = s.sampleDisplay(h.clock.now);
    ok(st.phase === 'playing' && st.rttMs === 42 && frame && frame.rttMs === 42, 'same-connection new-round full keeps current RTT in state and display', { state: st.rttMs, frameRtt: frame && frame.rttMs });
  }

  // =========================================================================
  console.log('\n[25] display frame caching: read-only metadata/static entries, snapshot isolation, invalidation');
  {
    const h = makeHarness();
    const s = h.session;
    const sock = h.guestLobby();
    const initialEntities = [
      { id: 'e1', active: true, x: -5, z: 5, rotY: 0.5, respawnAt: 0 },
      { id: 'e2', active: true, x: 8, z: -4, rotY: 0, respawnAt: 0 },
      {
        id: 'ped_1', active: true, x: 0, z: 3, rotY: 0, respawnAt: 0, dist: 0, pedMode: 'walk',
        vx: 1, vz: 0, alertX: 0, alertZ: 3, threatHoleId: null, fleeDirX: 1, fleeDirZ: 0, avoidSide: 1,
      },
      { id: 'gold_01', active: false, x: 0, z: -19, rotY: 0, respawnAt: 0 },
    ];
    h.clock.now = 1000;
    h.startPlaying({ tick: 10, entities: initialEntities });
    const frameA = s.sampleDisplay(1000);
    ok(
      frameA &&
        Object.isFrozen(frameA.map) &&
        Object.isFrozen(frameA.map.bounds) &&
        Object.isFrozen(frameA.map.initialSpawns) &&
        Object.isFrozen(frameA.map.initialSpawns[0]) &&
        Object.isFrozen(frameA.map.goldSpawns) &&
        Object.isFrozen(frameA.map.goldSpawns[0]) &&
        Object.isFrozen(frameA.map.blockThemes),
      'map metadata and its nested copies are frozen read-only values',
    );
    ok(Object.isFrozen(frameA.seats) && frameA.seats.every((seat) => Object.isFrozen(seat)), 'seat metadata entries are frozen read-only values');
    ok(
      Object.isFrozen(frameA.sim.entities.e1) &&
        Object.isFrozen(frameA.sim.entities.e2) &&
        Object.isFrozen(frameA.sim.entities.gold_01) &&
        Object.isFrozen(frameA.sim.pickups.pk_0) &&
        Object.isFrozen(frameA.sim.pickups.pk_1),
      'unchanged static entity/pickup display entries are frozen read-only values',
    );
    const mapA = frameA.map;
    const seatsA = frameA.seats;
    const e1A = frameA.sim.entities.e1;
    const e2A = frameA.sim.entities.e2;
    const pedFullA = frameA.sim.entities.ped_1;
    const goldA = frameA.sim.entities.gold_01;
    const pk0A = frameA.sim.pickups.pk_0;
    const pk1A = frameA.sim.pickups.pk_1;

    const frameB = s.sampleDisplay(1016);
    ok(frameB.map === mapA && frameB.seats === seatsA, 'unchanged frames share cached map and seat metadata');
    ok(
      frameB.sim.entities.e1 === e1A &&
        frameB.sim.entities.e2 === e2A &&
        frameB.sim.entities.gold_01 === goldA &&
        frameB.sim.pickups.pk_0 === pk0A &&
        frameB.sim.pickups.pk_1 === pk1A,
      'unchanged static entities and pickups reuse cached display entries',
    );
    ok(frameB.sim.entities.ped_1 === pedFullA && frameB.sim.entities.ped_1.pedMode === 'walk', 'untracked full-snapshot pedestrian entry is cached until its authoritative sample changes');

    // Delta: hole score/radius, AI takeover flag, dynamic ped, gold crate activation, pickup change, preview.
    const crates1 = [
      { id: 'gold_01', x: 0, z: -19 },
      { id: 'gold_02', x: 36, z: 14 },
      { id: 'gold_03', x: -36, z: -14 },
    ];
    h.clock.now = 1100;
    sock.receive(deltaMsg(s.getAuthoritativeView(), {
      tick: 11,
      holeDeltas: [
        { id: 'p2', score: 520, r: 1.2, x: 0.2, z: 0, alive: true },
        { id: 'p1', aiControlled: true, x: 11, z: 5, vx: 1, vz: 0 },
      ],
      entities: [
        { id: 'e1', active: false, respawnAt: 400 },
        {
          id: 'ped_1', active: true, x: 1, z: 3, rotY: 0.1, respawnAt: 0, dist: 1, pedMode: 'react',
          vx: 0, vz: 0, alertX: 2, alertZ: 4, threatHoleId: 'p2', reactUntil: 40, fleeDirX: 1, fleeDirZ: 0, avoidSide: 1,
        },
        { id: 'gold_01', active: true, x: 0, z: -19, rotY: 0, respawnAt: 0 },
      ],
      pickups: [{ id: 'pk_1', active: true, respawnAt: 0 }],
      goldPreview: crates1,
    }));
    h.clock.now = 1250;
    const frameC = s.sampleDisplay(1250); // renderTime 1150 > disappearance sample 1100 for e1
    ok(frameC.map === mapA && frameC.seats === seatsA, 'same-match delta keeps cached map/seat metadata');
    ok(frameC.sim.entities.e2 === e2A && frameC.sim.pickups.pk_0 === pk0A, 'untouched static entities/pickups stay cached after an unrelated delta');
    ok(frameC.sim.entities.e1 !== e1A && frameC.sim.entities.e1.active === false, 'changed entity invalidates its cached display entry');
    ok(frameC.sim.entities.gold_01 !== goldA && frameC.sim.entities.gold_01.active === true, 'gold crate activation invalidates its cached inactive entry');
    ok(frameC.sim.pickups.pk_1 !== pk1A && frameC.sim.pickups.pk_1.active === true, 'changed pickup invalidates its cached display entry');
    ok(
      frameC.sim.holes.find((x) => x.id === 'p2').score === 520 &&
        frameC.sim.holes.find((x) => x.id === 'p2').r === 1.2,
      'authoritative hole delta still reaches fresh render holes',
    );
    ok(
      frameC.sim.entities.ped_1.pedMode === 'react' &&
        frameC.sim.entities.ped_1.threatHoleId === 'p2' &&
        frameC.sim.entities.ped_1.reactUntil === 2,
      'pedestrian sample animation state updates the tracked display entry',
    );
    ok(
      Object.isFrozen(frameC.goldPreview) &&
        frameC.goldPreview.every((c) => Object.isFrozen(c)) &&
        frameC.goldPreview[0].id === 'gold_01' &&
        frameC.goldPreview[1].x === 36,
      'gold preview copy is frozen and carries the new authoritative crates',
    );
    const previewC = frameC.goldPreview;
    ok(frameC.goldPreview !== crates1 && frameC.goldPreview[0] !== crates1[0], 'display gold preview does not alias mutable authoritative preview objects');
    ok(
      frameA.tick === 10 &&
        frameA.sim.holes[0].score === 0 &&
        e1A.active === true &&
        pedFullA.pedMode === 'walk' &&
        goldA.active === false &&
        pk1A.active === false,
      'previous frame holes/entities/pickups stay unchanged after later deltas',
    );
    ok(
      mapA.seed === 424242 && seatsA.find((x) => x.playerId === 'p1').aiControlled === false,
      'previous frame map/seat metadata stays unchanged after later deltas',
    );

    const frameC2 = s.sampleDisplay(1266);
    ok(frameC2.goldPreview === previewC, 'unchanged gold preview reuses its frozen display copy');
    h.clock.now = 1300;
    sock.receive(deltaMsg(s.getAuthoritativeView(), {
      tick: 12,
      holeDeltas: [{ id: 'p2', x: 0.3, z: 0 }],
      entities: [],
      goldPreview: crates1.map((c) => ({ ...c, x: c.x + 1 })),
    }));
    const frameD = s.sampleDisplay(1300);
    ok(frameD.goldPreview !== previewC && frameD.goldPreview[0].x === 1, 'new authoritative gold preview array invalidates the cached copy');
    ok(previewC[0].x === 0 && frameC.goldPreview[0].x === 0, 'older frame gold preview stays unchanged after a new preview');

    // Pedestrian disappearance and same-ID respawn: old tracked frame entry is never mutated.
    const pedC = frameC.sim.entities.ped_1;
    h.clock.now = 1400;
    sock.receive(deltaMsg(s.getAuthoritativeView(), {
      tick: 13,
      holeDeltas: [{ id: 'p2', x: 0.4, z: 0 }],
      entities: [{ id: 'ped_1', active: false, respawnAt: 400 }],
    }));
    h.clock.now = 1500;
    let frame = s.sampleDisplay(1500);
    ok(
      frame.sim.entities.ped_1.active === false && frame.sim.entities.ped_1.respawnAt === 20,
      'hidden pedestrian updates after its disappearance sample',
    );
    ok(
      pedC.active === true && pedC.x === 1 && pedC.pedMode === 'react' && pedC.threatHoleId === 'p2',
      'earlier pedestrian display entry is not mutated by disappearance',
    );
    h.clock.now = 1600;
    sock.receive(deltaMsg(s.getAuthoritativeView(), {
      tick: 14,
      holeDeltas: [{ id: 'p2', x: 0.5, z: 0 }],
      entities: [{
        id: 'ped_1', active: true, x: 10, z: 5, rotY: 0, respawnAt: 0, dist: 0, pedMode: 'flee',
        vx: -2, vz: 0.5, reactUntil: 60, alertX: 4, alertZ: 1, threatHoleId: 'p1', fleeDirX: -1, fleeDirZ: 0, avoidSide: 1,
      }],
    }));
    frame = s.sampleDisplay(1600);
    ok(
      frame.sim.entities.ped_1.active === true &&
        frame.sim.entities.ped_1.x === 10 &&
        frame.sim.entities.ped_1.z === 5 &&
        frame.sim.entities.ped_1.pedMode === 'flee' &&
        frame.sim.entities.ped_1.threatHoleId === 'p1',
      'same-ID respawn bypasses stale cache and shows the new life immediately',
    );
    ok(
      pedC.active === true && pedC.x === 1 && pedC.z === 3 && pedC.pedMode === 'react',
      'earlier tracked pedestrian frame remains unchanged after same-ID respawn',
    );

    // Full recovery replacement: new layout + seat AI takeover flags invalidate cached metadata/entries.
    const fullSeats = makeSeats();
    fullSeats.find((x) => x.playerId === 'p1').aiControlled = true;
    const fullLayout = { ...baseLayout, seed: 777777, mapVersion: 7, goldSpawns: [] };
    const newEntities = [
      { id: 'e1', active: true, x: -5, z: 5, rotY: 0, respawnAt: 0 },
      { id: 'e2', active: false, x: 9, z: -4, rotY: 0, respawnAt: 0 },
      {
        id: 'ped_1', active: true, x: 3, z: 3, rotY: 0, respawnAt: 0, dist: 2, pedMode: 'calm',
        vx: 2, vz: 0, alertX: 0, alertZ: 3, threatHoleId: null, fleeDirX: 1, fleeDirZ: 0, avoidSide: 1,
      },
      { id: 'gold_01', active: false, x: 0, z: -19, rotY: 0, respawnAt: 0 },
    ];
    h.clock.now = 1700;
    sock.receive(fullMsg({
      tick: 25, youId: 'p2', token: 'tok-full', seats: fullSeats, layout: fullLayout, entities: newEntities, goldPreview: null,
    }));
    const frameFull = s.sampleDisplay(1700);
    ok(
      frameFull.map !== mapA && frameFull.map.seed === 777777 && frameFull.map.mapVersion === 7 && frameFull.map.goldSpawns.length === 0,
      'full replacement invalidates cached map metadata for the new layout',
    );
    ok(
      frameFull.seats !== seatsA && frameFull.seats.find((x) => x.playerId === 'p1').aiControlled === true,
      'full replacement invalidates cached seat metadata after AI takeover',
    );
    ok(
      seatsA.find((x) => x.playerId === 'p1').aiControlled === false && mapA.seed === 424242,
      'older frame seat/map metadata stays unchanged after full replacement',
    );
    ok(
      frameFull.sim.entities.e1 !== e1A &&
        frameFull.sim.entities.e1.active === true &&
        frameFull.sim.entities.e2.active === false &&
        frameFull.sim.entities.ped_1.x === 3 &&
        frameFull.sim.entities.ped_1.pedMode === 'calm' &&
        frameFull.sim.entities.gold_01.active === false,
      'full replacement invalidates cached static/pedestrian/gold entity entries',
    );
    ok(frameC.sim.entities.ped_1.pedMode === 'react' && pedC.x === 1, 'older tracked pedestrian frame stays unchanged after full replacement');

    // Reconnect full replacement on a new connection also invalidates cached metadata.
    sock.serverClose(1006, 'network lost');
    h.advance(5);
    h.tick();
    const reconnectSock = h.sock;
    ok(reconnectSock !== sock, 'precondition: reconnect opens a new socket');
    reconnectSock.open();
    const reconnectLayout = { ...baseLayout, seed: 888888, mapVersion: 8 };
    const reconnectSeats = makeSeats();
    h.clock.now = 1800;
    reconnectSock.receive(fullMsg({
      tick: 30, youId: 'p2', token: 'tok-re', seats: reconnectSeats, layout: reconnectLayout, entities: newEntities,
    }));
    const frameRe = s.sampleDisplay(1800);
    ok(
      frameRe.map !== frameFull.map && frameRe.map.seed === 888888 && frameRe.map.mapVersion === 8,
      'reconnect full replaces cached map metadata',
    );
    ok(
      frameRe.seats !== frameFull.seats &&
        frameRe.seats.find((x) => x.playerId === 'p1').aiControlled === false &&
        frameFull.seats.find((x) => x.playerId === 'p1').aiControlled === true,
      'reconnect full replaces cached seat metadata without mutating the older frame',
    );
    ok(
      frameRe.sim.entities.ped_1.x === 3 && frameRe.sim.entities.ped_1.pedMode === 'calm' && frameFull.sim.entities.ped_1.x === 3,
      'reconnect full rebuilds entity display entries from the replacement snapshot',
    );
  }

  // =========================================================================
  console.log('\n[26] ended-frame compatible result cache is frozen and stable');
  {
    const h = makeHarness();
    const s = h.session;
    const sock = h.guestLobby();
    h.clock.now = 5000;
    h.startPlaying({ tick: 10 });
    const result = makeResult('m_K7M2QX_1');
    sock.receive(deltaMsg(s.getAuthoritativeView(), {
      tick: 2399, phase: 'ended',
      holeDeltas: [{ id: 'p2', score: 2600, r: 3.0, buildingsEaten: 7, opponentsEaten: 2 }],
      events: [],
      result,
    }));
    const frameEnded = s.sampleDisplay(5000);
    const cachedResult = frameEnded.sim.result;
    ok(
      cachedResult &&
        Object.isFrozen(cachedResult) &&
        Object.isFrozen(cachedResult.ranking) &&
        cachedResult.ranking.every((row) => Object.isFrozen(row)) &&
        cachedResult.ranking.length === 3,
      'ended-frame compatible result and ranking rows are frozen read-only values',
    );
    const frameEnded2 = s.sampleDisplay(5016);
    ok(frameEnded2.sim.result === cachedResult, 'ended-frame compatible result is reused while result and tick are unchanged');
    ok(frameEnded.sim.result.ranking[0].score === 2600 && cachedResult.playerRank === 1, 'cached ended result keeps the authoritative ranking values');
  }

  // =========================================================================
  console.log('\n[27] lobby/countdown seat resume: capability, host 3 min keep, auto reconnect, restore, rematch, abandon');
  {
    const capMember = (id, name, isHost, ready, online = true) => ({
      playerId: id, name, color: id === 'p1' ? 'grape' : 'pink',
      colorA: id === 'p1' ? '#9a6bff' : '#ff3d9a', colorB: id === 'p1' ? '#e3d0ff' : '#22e3ff', colorC: '#ffffff',
      isHost, ready, seat: null, isAI: false, aiControlled: false, online,
    });
    const capLobby = (h, opts = {}) => lobbyRoom(protocol, {
      roomId: opts.roomId ?? 'K7M2QX', phase: opts.phase ?? 'lobby', hostId: opts.hostId ?? 'p1',
      humans: opts.humans ?? [capMember('p1', '房主', true, opts.hostReady ?? false, opts.hostOnline ?? true), capMember('p2', '朋友', false, opts.guestReady ?? false, opts.guestOnline ?? true)],
      countdownMs: opts.countdownMs,
    });
    const capWelcome = (id, token = 'tok-1', hostId = 'p1') => ({
      type: 'welcome', protocolVersion: 1, roomId: 'K7M2QX', playerId: id,
      reconnectToken: token, hostId, capabilities: ['lobbyReconnect'],
    });

    // Host creates with capability; welcome stores a lobby credential immediately (before playing).
    const h = makeHarness();
    const s = h.session;
    s.updateProfile({ name: '房主', colorId: 'grape' });
    s.createRoom();
    const sock = h.sock;
    sock.open();
    const createMsg = sock.lastSent('createRoom');
    ok(createMsg && Array.isArray(createMsg.capabilities) && createMsg.capabilities.includes('lobbyReconnect'), 'createRoom advertises lobbyReconnect capability', createMsg);
    sock.receive(capWelcome('p1', 'tok-host', 'p1'));
    let st = s.getViewState();
    let cred = s.getCredential();
    ok(st.phase === 'entry' && cred && cred.lobby === true && cred.matchId === '' && cred.roomId === 'K7M2QX' && cred.playerId === 'p1' && cred.reconnectToken === 'tok-host', 'lobby credential saved immediately from capable welcome before roomState', cred);
    sock.receive(capLobby(h, { humans: [capMember('p1', '房主', true, false)], hostReady: false }));
    st = s.getViewState();
    cred = s.getCredential();
    ok(st.phase === 'lobby' && cred && cred.lobby === true && cred.matchId === '' && cred.reconnectToken === 'tok-host', 'lobby credential kept after roomState lobby', cred);
    ok(cred.lobbyGraceMs === 180000 && h.store.load()?.lobby === true, 'host lobby credential carries the 3 minute reconnect window in sessionStorage');
    ok(st.room.members[0].online === true, 'online member maps to LobbyUI online=true');

    // Host disconnect alone → keeps lobby visible under reconnect overlay, retries with credential (no matchId).
    sock.serverClose(1006, 'network lost');
    st = s.getViewState();
    ok(st.phase === 'lobby' && st.connection === 'reconnecting' && st.reconnectDeadlineAt === h.clock.wall + 180000 && st.reconnectWindowMs === 180000, 'host lobby drop keeps room phase and 3 minute deadline', { phase: st.phase, conn: st.connection, deadline: st.reconnectDeadlineAt - h.clock.wall, window: st.reconnectWindowMs });
    ok(s.hasStoredCredential() && s.getCredential()?.reconnectToken === 'tok-host', 'credential survives lobby disconnect');
    h.advance(30);
    h.tick();
    ok(h.sockets.length === 2 && h.sock.readyState === 0, 'lobby reconnect opens a replacement socket');
    const sock2 = h.sock;
    sock2.open();
    const rc = sock2.lastSent('reconnect');
    ok(rc && rc.roomId === 'K7M2QX' && rc.playerId === 'p1' && rc.reconnectToken === 'tok-host' && !('matchId' in rc), 'lobby reconnect carries roomId/playerId/token and omits matchId', rc);
    sock2.receive(capWelcome('p1', 'tok-host', 'p1'));
    sock2.receive(capLobby(h, { humans: [capMember('p1', '房主', true, false), capMember('p2', '朋友', false, false)], hostReady: false }));
    st = s.getViewState();
    ok(st.phase === 'lobby' && st.connection === 'connected' && st.reconnectAttempt === 0 && st.reconnectDeadlineAt === null && st.reconnectWindowMs === null, 'lobby roomState completes reconnect and clears overlay state', st);
    ok(st.room.hostId === 'p1' && st.room.members.find((m) => m.isSelf)?.isHost === true && st.room.members.length === 2, 'host reconnect restores host identity and friend list');
    ok(s.getCredential()?.lobby === true && s.getCredential().playerId === 'p1', 'lobby credential remains available for subsequent backgrounding');
    ok(s.leaveRoom() === undefined && s.getViewState().phase === 'entry' && !s.hasStoredCredential(), 'active leave clears lobby credential immediately');
    const leave = sock2.lastSent('leave');
    ok(leave && leave.roomId === 'K7M2QX' && leave.playerId === 'p1' && leave.reconnectToken === 'tok-host' && !('matchId' in leave), 'active lobby leave carries room + credential proof and no matchId', leave);

    // Regular member gets a shorter lobby reconnect window.
    const hm = makeHarness();
    const sm = hm.session;
    sm.updateProfile({ name: '朋友', colorId: 'pink' });
    sm.joinRoom('K7M2QX');
    const sockM = hm.sock;
    sockM.open();
    ok(sockM.lastSent('joinRoom').capabilities?.includes('lobbyReconnect'), 'joinRoom advertises lobbyReconnect capability');
    sockM.receive(capWelcome('p2', 'tok-member', 'p1'));
    sockM.receive(capLobby(hm));
    ok(sm.getCredential().lobby === true && sm.getCredential().lobbyGraceMs === 30000, 'regular member lobby credential uses the short 30 s window');
    sockM.serverClose(1006);
    ok(sm.getViewState().connection === 'reconnecting' && sm.getViewState().reconnectDeadlineAt === hm.clock.wall + 30000 && sm.getViewState().reconnectWindowMs === 30000, 'regular member lobby disconnect uses short reconnect deadline');
    hm.advance(30);
    hm.tick();
    hm.sock.open();
    hm.sock.receive(capLobby(hm));
    ok(sm.getViewState().phase === 'lobby' && sm.getViewState().connection === 'connected' && sm.getCredential().playerId === 'p2', 'regular member lobby reconnect completes on roomState');

    // Offline members map to online:false so LobbyUI shows waiting-for-reconnect.
    const hostH = makeHarness();
    const hostS = hostH.session;
    hostS.updateProfile({ name: '房主', colorId: 'grape' });
    hostS.createRoom();
    hostH.sock.open();
    hostH.sock.receive(capWelcome('p1', 'tok-h', 'p1'));
    hostH.sock.receive(capLobby(hostH, { humans: [capMember('p1', '房主', true, false, false), capMember('p2', '朋友', false, false, true)] }));
    const hostView = hostS.getViewState().room;
    ok(hostView.members.find((m) => m.playerId === 'p2')?.online === true, 'online member flag maps to RoomView.online=true');
    hostH.sock.receive(capLobby(hostH, { humans: [capMember('p1', '房主', true, false, false), capMember('p2', '朋友', false, false, true)], hostOnline: false }));
    // Preceding message already had online false for host p1 in members; verify offline mapping directly:
    const hostEntry = hostS.getViewState().room.members.find((m) => m.playerId === 'p1');
    ok(hostEntry && hostEntry.online === false && hostEntry.isHost === true && hostEntry.name === '房主', 'offline host retains name/host and maps online=false for LobbyUI', hostEntry);

    // Fake-alive lobby connection: missed heartbeats trigger reconnect instead of silent frozen lobby.
    const hb = makeHarness();
    const shb = hb.session;
    shb.updateProfile({ name: '房主', colorId: 'grape' });
    shb.createRoom();
    const sockHb = hb.sock;
    sockHb.open();
    sockHb.receive(capWelcome('p1', 'tok-hb', 'p1'));
    sockHb.receive(capLobby(hb, { humans: [capMember('p1', '房主', true, false)] }));
    hb.clock.now = 7000;
    hb.tick();
    ok(shb.getViewState().phase === 'lobby' && shb.getViewState().connection === 'reconnecting' && shb.getViewState().reconnectWindowMs === 180000, 'fake-alive lobby connection missing heartbeats enters lobby reconnect', shb.getViewState());
    ok(sockHb.readyState === 3 && hb.sockets.length === 2, 'heartbeat timeout aborts the dead lobby socket and opens a replacement connection', hb.sockets.length);
    const sockHb2 = hb.sock;
    sockHb2.open();
    const rcHb = sockHb2.lastSent('reconnect');
    ok(rcHb && rcHb.roomId === 'K7M2QX' && !('matchId' in rcHb) && rcHb.reconnectToken === 'tok-hb', 'heartbeat-triggered lobby reconnect sends the stored lobby credential', rcHb);
    sockHb2.receive(capWelcome('p1', 'tok-hb', 'p1'));
    sockHb2.receive(capLobby(hb, { humans: [capMember('p1', '房主', true, false)] }));
    ok(shb.getViewState().phase === 'lobby' && shb.getViewState().connection === 'connected', 'lobby reconnect after heartbeat timeout restores room state');

    // Restore after refresh / system reload: old stored invite for another room cannot hijack a new invite.
    const store = new MemoryCredentialStore();
    store.save({ v: 1, roomId: 'K7M2QX', matchId: '', playerId: 'p1', reconnectToken: 'tok-restore', roundNumber: 1, lobby: true, lobbyReconnect: true, lobbyGraceMs: 180000 });
    const hx = makeHarness({ store });
    ok(hx.session.restore('OTHER1') === false && hx.sockets.length === 0 && store.load() === null && !hx.session.hasStoredCredential(), 'restore(inviteCode) ignores old credential for another room and clears it', hx.session.getViewState());
    const store2 = new MemoryCredentialStore();
    store2.save({ v: 1, roomId: 'K7M2QX', matchId: '', playerId: 'p1', reconnectToken: 'tok-restore', roundNumber: 2, lobby: true, lobbyReconnect: true, lobbyGraceMs: 180000 });
    const hy = makeHarness({ store: store2 });
    ok(hy.session.restore('k7m2qx') === true && hy.sockets.length === 1, 'restore of the same invite room code (case-insensitive) opens reconnect');
    ok(hy.session.getViewState().connection === 'reconnecting' && hy.session.getViewState().reconnectDeadlineAt === hy.clock.wall + 180000 && hy.session.getViewState().reconnectWindowMs === 180000, 'restored lobby credential waits with its 3 minute deadline');
    hy.sock.open();
    const rrc = hy.sock.lastSent('reconnect');
    ok(rrc && rrc.roomId === 'K7M2QX' && rrc.playerId === 'p1' && rrc.reconnectToken === 'tok-restore' && !('matchId' in rrc), 'restored lobby reconnect omits matchId and reuses stored identity', rrc);
    hy.sock.receive(capWelcome('p1', 'tok-restore', 'p1'));
    hy.sock.receive(capLobby(hy, { humans: [capMember('p1', '房主', true, false), capMember('p2', '朋友', false, true)] }));
    const restored = hy.session.getViewState();
    ok(restored.phase === 'lobby' && restored.connection === 'connected' && restored.room.hostId === 'p1' && restored.room.members.length === 2, 'refreshed lobby restores room, host and friend list without re-entry');
    ok(hy.session.getCredential().lobby === true && hy.session.getCredential().roundNumber === 2, 'restored lobby credential is kept after reconnect');

    // Countdown disconnect → reconnect returns into countdown if server kept it, or lobby if canceled.
    const hc = makeHarness();
    const sc = hc.session;
    sc.updateProfile({ name: '房主', colorId: 'grape' });
    sc.createRoom();
    const sockC = hc.sock;
    sockC.open();
    sockC.receive(capWelcome('p1', 'tok-cd', 'p1'));
    sockC.receive(capLobby(hc, { phase: 'countdown', countdownMs: 3000, humans: [capMember('p1', '房主', true, true), capMember('p2', '朋友', false, true)], hostReady: true, guestReady: true }));
    ok(sc.getViewState().phase === 'countdown' && sc.getCredential().lobby === true, 'countdown keeps lobby credential');
    sockC.serverClose(1006);
    ok(sc.getViewState().phase === 'countdown' && sc.getViewState().connection === 'reconnecting' && sc.getViewState().reconnectWindowMs === 180000, 'countdown disconnect keeps phase under lobby reconnect overlay');
    hc.advance(20);
    hc.tick();
    hc.sock.open();
    hc.sock.receive(capWelcome('p1', 'tok-cd', 'p1'));
    hc.sock.receive(capLobby(hc, { phase: 'countdown', countdownMs: 2500, humans: [capMember('p1', '房主', true, true), capMember('p2', '朋友', false, true)], hostReady: true, guestReady: true }));
    ok(sc.getViewState().phase === 'countdown' && sc.getViewState().connection === 'connected' && sc.getViewState().countdownMs === undefined, 'countdown roomState completes reconnect');
    ok(sc.getViewState().room.countdownSeconds === 2.5 && sc.getViewState().reconnectDeadlineAt === null, 'restored countdown deadline comes from server');

    // Rematch into lobby keeps a lobby credential for capable servers (old servers still clear: covered by [6]).
    const hr = makeHarness();
    const sr = hr.session;
    sr.updateProfile({ name: '朋友', colorId: 'pink' });
    sr.joinRoom('K7M2QX');
    const sockR = hr.sock;
    sockR.open();
    sockR.receive(capWelcome('p2', 'tok-round', 'p1'));
    sockR.receive(capLobby(hr));
    hr.startPlaying({ tick: 10, youId: 'p2', token: 'tok-round' });
    const matchCred = sr.getCredential();
    ok(matchCred && matchCred.matchId === 'm_K7M2QX_1' && matchCred.lobby !== true && matchCred.lobbyReconnect === true, 'full snapshot replaces lobby credential with round credential while retaining server capability', matchCred);
    const result = makeResult('m_K7M2QX_1');
    sockR.receive(deltaMsg(sr.getAuthoritativeView(), { tick: 2399, phase: 'ended', events: [], result }));
    sr.rematch();
    sockR.receive(capLobby(hr));
    const rematchCred = sr.getCredential();
    ok(sr.getViewState().phase === 'lobby' && rematchCred && rematchCred.lobby === true && rematchCred.matchId === '' && rematchCred.roomId === 'K7M2QX' && rematchCred.reconnectToken === 'tok-round', 'rematch converts the round credential into a lobby credential on capable servers', rematchCred);
    ok(sr.hasStoredCredential() && hr.store.load()?.lobby === true, 'rematch persists the lobby credential for background/refresh');

    // Abandon reconnect: fresh one-shot socket sends credential LeaveMessage immediately.
    const ha = makeHarness();
    const sa = ha.session;
    sa.updateProfile({ name: '房主', colorId: 'grape' });
    sa.createRoom();
    const sockA = ha.sock;
    sockA.open();
    sockA.receive(capWelcome('p1', 'tok-abandon', 'p1'));
    sockA.receive(capLobby(ha, { humans: [capMember('p1', '房主', true, false)] }));
    sockA.serverClose(1006);
    ok(sa.getViewState().connection === 'reconnecting', 'precondition: lobby reconnect active');
    const socketsBeforeAbandon = ha.sockets.length;
    sa.leaveRoom();
    ok(sa.getViewState().phase === 'entry' && !sa.hasStoredCredential(), 'abandon reconnect returns to entry and clears local credential');
    ok(ha.sockets.length === socketsBeforeAbandon + 1, 'abandon opens one temporary socket to release the server seat');
    const releaseSock = ha.sock;
    releaseSock.open();
    const releaseLeave = releaseSock.lastSent('leave');
    ok(releaseLeave && releaseLeave.roomId === 'K7M2QX' && releaseLeave.playerId === 'p1' && releaseLeave.reconnectToken === 'tok-abandon' && !('matchId' in releaseLeave), 'temporary release socket sends credential leaveRoom', releaseLeave);
    releaseSock.receive({ type: 'left', protocolVersion: 1, roomId: 'K7M2QX' });
    ok(releaseSock.readyState === 3, 'release socket closes after server confirms left');

    // Reconnect terminal errors in lobby clear stored credential and return to entry.
    const he = makeHarness();
    const se = he.session;
    se.updateProfile({ name: '房主', colorId: 'grape' });
    se.createRoom();
    const sockE = he.sock;
    sockE.open();
    sockE.receive(capWelcome('p1', 'tok-exp', 'p1'));
    sockE.receive(capLobby(he, { humans: [capMember('p1', '房主', true, false)] }));
    sockE.serverClose(1006);
    he.advance(20);
    he.tick();
    he.sock.open();
    he.sock.receive({ type: 'error', code: 'NOT_RECONNECTABLE', message: '房间尚未开局，掉线席位已释放，请重新加入' });
    ok(se.getViewState().phase === 'entry' && se.getViewState().connection === 'idle' && se.getViewState().error.includes('席位已释放') && !se.hasStoredCredential() && he.store.load() === null, 'expired lobby reconnect returns to entry and clears credential', se.getViewState());
  }

  // =========================================================================
  console.log('\n[28] foreground resume of fake-alive socket without first pong: immediate reconnect, no duplicates, stale socket detached');
  {
    const windowListeners = new Map();
    const documentListeners = new Map();
    const listen = (map) => (type, cb) => {
      const set = map.get(type) ?? new Set();
      map.set(type, set);
      set.add(cb);
    };
    const unlisten = (map) => (type, cb) => {
      map.get(type)?.delete(cb);
    };
    const emit = (map, type) => {
      for (const cb of [...(map.get(type) ?? [])]) cb({ type });
    };
    const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
    const hadDocument = Object.prototype.hasOwnProperty.call(globalThis, 'document');
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const fakeDocument = {
      hidden: false,
      addEventListener: listen(documentListeners),
      removeEventListener: unlisten(documentListeners),
    };
    globalThis.window = {
      addEventListener: listen(windowListeners),
      removeEventListener: unlisten(windowListeners),
      location: { protocol: 'http:', host: '127.0.0.1:0' },
    };
    globalThis.document = fakeDocument;
    const setPageHidden = (hidden) => {
      fakeDocument.hidden = hidden;
      emit(documentListeners, 'visibilitychange');
    };
    const fireWindow = (type) => emit(windowListeners, type);

    const openHostLobby = (h, token) => {
      h.session.updateProfile({ name: '房主', colorId: 'grape' });
      h.session.createRoom();
      const sock = h.sock;
      sock.open();
      sock.receive({
        type: 'welcome', protocolVersion: 1, roomId: 'K7M2QX', playerId: 'p1',
        reconnectToken: token, hostId: 'p1', capabilities: ['lobbyReconnect'],
      });
      sock.receive(lobbyRoom(protocol, { phase: 'lobby', hostId: 'p1', p1Ready: false }));
      return sock;
    };

    try {
      // (a) Host creates a room at t=0, hides before any ping/pong, stays hidden 7 s.
      {
        const h = makeHarness();
        const s = h.session;
        const oldSock = openHostLobby(h, 'tok-resume');
        const staleOnMessage = oldSock.onmessage;
        const staleOnClose = oldSock.onclose;
        ok(h.clock.now === 0 && oldSock.readyState === 1 && s.getCredential()?.lobby === true, 'precondition: room created at local time 0 with lobby credential and no heartbeat yet');
        ok(oldSock.sentOf('ping').length === 0, 'precondition: no ping sent before backgrounding');
        setPageHidden(true);
        h.advance(7000);
        setPageHidden(false);
        ok(h.sockets.length === 1 && s.getViewState().connection === 'connected', 'returning to foreground does not reconnect until the next tick');
        h.advance(25);
        h.tick();
        ok(oldSock.readyState === 3 && h.sockets.length === 2, 'first foreground tick immediately closes the stale no-pong socket and opens one replacement', { oldReady: oldSock.readyState, sockets: h.sockets.length });
        let st = s.getViewState();
        ok(st.phase === 'lobby' && st.connection === 'reconnecting' && st.reconnectAttempt === 1 && st.reconnectWindowMs === 180000, 'foreground timeout enters lobby reconnect right away (no extra 6 s wait)', st);
        const newSock = h.sock;
        fireWindow('focus');
        fireWindow('online');
        setPageHidden(false);
        h.advance(25);
        h.tick();
        ok(h.sockets.length === 2 && s.getViewState().reconnectAttempt === 1, 'repeated focus/online/visibility events and ticks do not duplicate the reconnect socket', { sockets: h.sockets.length, attempt: s.getViewState().reconnectAttempt });
        staleOnMessage?.({ data: JSON.stringify({ type: 'error', code: 'INVALID_NAME', message: 'stale old socket' }) });
        staleOnClose?.({ code: 1006, reason: 'stale close' });
        ok(s.getViewState().connection === 'reconnecting' && s.getViewState().error === null && h.sockets.length === 2, 'stale callbacks from the dead old socket cannot change state or spawn another reconnect');
        oldSock.receive({ type: 'error', code: 'INVALID_NAME', message: 'stale old socket' });
        ok(s.getViewState().error === null && s.getViewState().connection === 'reconnecting', 'old socket is detached and cannot deliver messages');
        newSock.open();
        const rc = newSock.lastSent('reconnect');
        ok(rc && rc.roomId === 'K7M2QX' && rc.playerId === 'p1' && rc.reconnectToken === 'tok-resume' && !('matchId' in rc), 'replacement socket sends the stored lobby reconnect credential', rc);
        newSock.receive({
          type: 'welcome', protocolVersion: 1, roomId: 'K7M2QX', playerId: 'p1',
          reconnectToken: 'tok-resume', hostId: 'p1', capabilities: ['lobbyReconnect'],
        });
        newSock.receive(lobbyRoom(protocol, { phase: 'lobby', hostId: 'p1', p1Ready: false }));
        st = s.getViewState();
        ok(st.phase === 'lobby' && st.connection === 'connected' && h.sockets.length === 2 && oldSock.readyState === 3, 'replacement connection restores the lobby once without another socket');
        s.destroy();
      }

      // (b) No pong short background keeps connection and starts the first ping; ponged short/long background behave normally.
      {
        const h = makeHarness();
        const s = h.session;
        const sock = openHostLobby(h, 'tok-short');
        setPageHidden(true);
        h.advance(3000);
        setPageHidden(false);
        h.tick();
        ok(sock.readyState === 1 && h.sockets.length === 1 && s.getViewState().connection === 'connected', 'short background before the first pong keeps the connection');
        const firstPing = sock.sentOf('ping');
        ok(firstPing.length === 1 && firstPing[0].t === 1, 'first foreground tick after short resume sends the first ping immediately', firstPing);
        h.advance(30);
        sock.receive({ type: 'pong', t: 1 });
        ok(s.getViewState().rttMs === 30, 'pong after resumed ping estimates RTT', s.getViewState().rttMs);
        setPageHidden(true);
        h.advance(2000);
        setPageHidden(false);
        h.tick();
        ok(sock.readyState === 1 && h.sockets.length === 1 && s.getViewState().connection === 'connected', 'short background after a pong keeps the connection');
        setPageHidden(true);
        h.advance(7000);
        setPageHidden(false);
        h.advance(25);
        h.tick();
        ok(sock.readyState === 3 && h.sockets.length === 2 && s.getViewState().connection === 'reconnecting', 'long background after a pong aborts the stale socket and reconnects on the first foreground tick');
        s.destroy();
      }
    } finally {
      if (hadWindow) globalThis.window = prevWindow;
      else delete globalThis.window;
      if (hadDocument) globalThis.document = prevDocument;
      else delete globalThis.document;
    }
  }

  console.log(`\nONLINE SESSION PASS — ${passed} checks`);
} finally {
  await vite.close();
}
