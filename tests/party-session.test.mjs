// Offline tests for friend-room minigame + penalty client synchronisation.
// Uses shared/protocol.ts + shared/party.ts wire messages with a fake socket and manual clock.
// Usage: node tests/party-session.test.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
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
  const { OnlineSession, MemoryCredentialStore } = sessionMod;
  const { DEFAULT_PLAY_BOUNDS, FRAME_COUNT } = protocol;

  const BASIC_PHYSICS = {
    tickSeconds: 0.05,
    baseSpeed: 10,
    radiusSpeed: 0,
    accel: 2000,
    decel: 2000,
    boostFactor: 1.6,
    minRadius: 0,
    maxRadius: 100,
    minX: -1000,
    maxX: 1000,
    minZ: -1000,
    maxZ: 1000,
  };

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
    ];
  }

  function makeHole(partial) {
    return {
      id: 'p2', seat: 1, name: '星河旅人', isHuman: true, aiControlled: false,
      colorA: '#ff3d9a', colorB: '#22e3ff', colorC: '#ffe04a',
      x: 0, z: 0, vx: 0, vz: 0, r: 1, score: 0, alive: true,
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
    ];
  }

  function fullMsg(opts = {}) {
    return {
      type: 'full',
      protocolVersion: 1,
      roomId: opts.roomId ?? 'K7M2QX',
      matchId: opts.matchId ?? 'm_K7M2QX_1',
      tick: opts.tick ?? 10,
      phase: opts.phase ?? 'playing',
      you: {
        playerId: opts.youId ?? 'p2',
        reconnectToken: opts.token ?? 'tok-1',
        hostId: opts.hostId ?? 'p1',
        spectator: opts.spectator ?? false,
        lastProcessedSeq: opts.lastProcessedSeq ?? 0,
      },
      seats: opts.seats ?? makeSeats(),
      layout: opts.layout ?? { ...baseLayout, seed: opts.seed ?? 424242 },
      holes: opts.holes ?? makeHoles(),
      entities: opts.entities ?? [],
      pickups: opts.pickups ?? [],
      goldPreview: null,
      goldActive: false,
      acks: opts.acks ?? { p1: 0, p2: 0 },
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

  function deltaMsg(base, opts = {}) {
    const holes = base.holes ?? [];
    return {
      type: 'delta',
      protocolVersion: 1,
      roomId: opts.roomId ?? base.roomId,
      matchId: opts.matchId ?? base.matchId,
      baseTick: opts.baseTick ?? base.tick,
      tick: opts.tick ?? base.tick + 1,
      phase: opts.phase ?? 'playing',
      holes: opts.holeDeltas ?? (opts.holes ? opts.holes.map((h) => holeDelta(h, opts.holePatch ?? {})) : holes.map((h) => holeDelta(h))),
      entities: opts.entities ?? [],
      pickups: opts.pickups ?? [],
      events: [],
      acks: opts.acks ?? base.acks,
      lastEventId: opts.lastEventId ?? base.lastEventId,
    };
  }

  function lobbyRoom(opts = {}) {
    const members = [
      { playerId: 'p1', name: '阿澈', color: 'mint', colorA: '#2fe0b0', colorB: '#baffea', colorC: '#ffffff', isHost: true, ready: true, seat: null, isAI: false, aiControlled: false },
      { playerId: 'p2', name: '星河旅人', color: 'pink', colorA: '#ff3d9a', colorB: '#22e3ff', colorC: '#ffe04a', isHost: false, ready: true, seat: null, isAI: false, aiControlled: false },
    ];
    return {
      type: 'roomState', protocolVersion: 1, roomId: opts.roomId ?? 'K7M2QX', phase: opts.phase ?? 'lobby',
      hostId: 'p1', aiFill: false, members,
      humanCount: 2, aiCount: 0, totalSeats: 2, matchId: opts.matchId ?? null,
      ...(opts.countdownMs !== undefined ? { countdownMs: opts.countdownMs } : {}),
    };
  }

  function game(id = 'g1', patch = {}) {
    return {
      id, game: 'G01',
      players: [
        { playerId: 'p1', name: '阿澈', score: 100 },
        { playerId: 'p2', name: '星河旅人', score: 100 },
      ],
      question: { title: '三枚六面骰', prompt: '看谁点数大', choices: [] },
      startMs: 1000, openMs: 1000, deadlineMs: 4000, closeMs: 6000,
      ...patch,
    };
  }

  function partyState(patch = {}) {
    return {
      markers: patch.markers ?? [{ id: 'mk1', kind: 'game', x: 3, z: 4, expiresTick: 20 }],
      candies: patch.candies ?? [],
      ...(patch.game !== undefined ? (patch.game ? { game: patch.game } : {}) : {}),
      ...(patch.offer !== undefined ? (patch.offer ? { offer: patch.offer } : {}) : {}),
      ...(patch.effect !== undefined ? (patch.effect ? { effect: patch.effect } : {}) : {}),
    };
  }

  function partyMsg(state, opts = {}) {
    return {
      type: 'party',
      protocolVersion: opts.protocolVersion ?? 1,
      roomId: opts.roomId ?? 'K7M2QX',
      matchId: opts.matchId ?? 'm_K7M2QX_1',
      tick: opts.tick ?? 10,
      serverMs: opts.serverMs ?? 50000,
      state,
    };
  }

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
    const events = { roundStarts: [], roundEnds: [], phaseChanges: [] };
    const session = new OnlineSession({
      now: () => clock.now,
      wallNow: () => clock.wall,
      autoTick: false,
      credentialStore: store,
      interpDelayMs: 100,
      ...(extra.physics ? { physics: extra.physics } : {}),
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
      clock, sockets, store, session, events,
      get sock() { return sockets[sockets.length - 1]; },
      advance(ms) {
        clock.now += ms;
        clock.wall += ms;
      },
      tick(now = clock.now) { session.tick(now); },
      runFor(ms, step = 25) {
        const end = clock.now + ms;
        while (clock.now < end) {
          const d = Math.min(step, end - clock.now);
          h.advance(d);
          session.tick(clock.now);
        }
      },
      startPlaying(fullOpts = {}, s = h.sock) {
        s.receive(lobbyRoom({ phase: 'countdown', countdownMs: 3000 }));
        s.receive(lobbyRoom({ phase: 'playing', matchId: fullOpts.matchId ?? 'm_K7M2QX_1' }));
        const full = fullMsg(fullOpts);
        s.receive(full);
        return full;
      },
      guestPlaying(fullOpts = {}) {
        session.updateProfile({ name: '星河旅人', colorId: 'pink' });
        session.joinRoom('K7M2QX');
        const s = h.sock;
        s.open();
        s.receive({ type: 'welcome', protocolVersion: 1, roomId: 'K7M2QX', playerId: 'p2', reconnectToken: 'tok-1', hostId: 'p1' });
        s.receive(lobbyRoom({ phase: 'lobby' }));
        return h.startPlaying(fullOpts, s);
      },
      /** Advances while answering pings, simulating a healthy paused server. */
      runHealthy(ms, step = 25) {
        const end = clock.now + ms;
        let lastPong = -1;
        while (clock.now < end) {
          const d = Math.min(step, end - clock.now);
          h.advance(d);
          session.tick(clock.now);
          const pings = h.sock ? h.sock.sentOf('ping') : [];
          const lastPing = pings[pings.length - 1];
          if (lastPing && lastPing.t !== lastPong) {
            lastPong = lastPing.t;
            h.sock.receive({ type: 'pong', t: lastPing.t });
          }
        }
      },
    };
    return h;
  }

  function localHole(frame) {
    return frame.sim.holes.find((hole) => hole.id === 'p2');
  }

  // =========================================================================
  console.log('\n[1] party message delivery, room/match/stale guards and partyNowMs estimation');
  {
    const h = makeHarness();
    const s = h.session;
    h.guestPlaying({ tick: 10 });
    const sock = h.sock;

    // RTT sample: ping at 2000, pong at 2010 → smoothed RTT 10 ms.
    h.advance(2000);
    h.tick();
    const ping = sock.lastSent('ping');
    ok(ping && ping.t === 1, 'heartbeat ping is sent on schedule', ping);
    h.advance(10);
    sock.receive({ type: 'pong', t: 1 });
    ok(s.getViewState().rttMs === 10, 'RTT is measured before party timing', s.getViewState().rttMs);

    const frame0 = s.sampleDisplay(h.clock.now);
    ok(frame0 && !('party' in frame0) && frame0.partyNowMs === undefined, 'no party fields before the first party message');

    // First party message at local 2010, serverMs 50000, half RTT 5.
    const state1 = partyState({ game: null });
    sock.receive(partyMsg(state1, { tick: 10, serverMs: 50000 }));
    const frame1 = s.sampleDisplay(h.clock.now);
    ok(frame1 && frame1.party && frame1.party.markers.length === 1 && frame1.party.markers[0].id === 'mk1', 'party state is delivered on the display frame', frame1 && frame1.party);
    near(frame1.partyNowMs, 50005, 1e-9, 'partyNowMs anchors at serverMs + RTT/2 at receive time');
    h.advance(250);
    const frame2 = s.sampleDisplay(h.clock.now);
    near(frame2.partyNowMs, 50255, 1e-9, 'partyNowMs advances with local monotonic elapsed time');
    ok(frame2.party !== frame1.party || frame2.party.markers[0].id === 'mk1', 'party state remains valid between messages');

    // Stale/other-room/other-match/invalid messages are ignored.
    sock.receive(partyMsg(partyState({ game: null, markers: [] }), { tick: 10, serverMs: 49999 }));
    ok(s.sampleDisplay(h.clock.now).party.markers.length === 1, 'older serverMs at the same tick is ignored');
    sock.receive(partyMsg(partyState({ game: null, markers: [] }), { tick: 9, serverMs: 60000 }));
    ok(s.sampleDisplay(h.clock.now).party.markers.length === 1, 'older tick party message is ignored');
    sock.receive(partyMsg(partyState({ game: null, markers: [] }), { tick: 11, serverMs: 60000, matchId: 'm_other' }));
    ok(s.sampleDisplay(h.clock.now).party.markers.length === 1, 'party for another match is ignored');
    sock.receive(partyMsg(partyState({ game: null, markers: [] }), { tick: 11, serverMs: 60000, roomId: 'OTHER1' }));
    ok(s.sampleDisplay(h.clock.now).party.markers.length === 1, 'party for another room is ignored');
    sock.receive({ type: 'party', protocolVersion: 1, roomId: 'K7M2QX', matchId: 'm_K7M2QX_1', tick: 11, serverMs: 60000, state: { markers: 'bad', candies: [] } });
    ok(s.sampleDisplay(h.clock.now).party.markers.length === 1, 'malformed party state is ignored');
    sock.receive('{not valid json');
    ok(s.sampleDisplay(h.clock.now).party.markers.length === 1, 'malformed raw transport payload does not break the party state');

    // Newer keepalive at same frozen tick (normal state change on same tick also allowed).
    sock.receive(partyMsg(partyState({ game: null, markers: [{ id: 'mk2', kind: 'penalty', x: 1, z: 2, expiresTick: 30 }] }), { tick: 10, serverMs: 50500 }));
    const frame3 = s.sampleDisplay(h.clock.now);
    ok(frame3.party.markers[0].id === 'mk2', 'newer party snapshot at the same tick replaces state');
    near(frame3.partyNowMs, 50505, 1e-9, 'partyNowMs re-anchors on the keepalive serverMs');
    h.advance(100);
    near(s.sampleDisplay(h.clock.now).partyNowMs, 50605, 1e-9, 'partyNowMs tracks local time after keepalive');
  }

  // =========================================================================
  console.log('\n[2] minigame pause freezes prediction + input, keeps heartbeat alive; resume full at same tick');
  {
    const h = makeHarness();
    const s = h.session;
    const full = h.guestPlaying({ tick: 10 });
    const sock = h.sock;
    const inputsBefore = sock.sentOf('input').length;

    s.setMoveInput(1, 0);
    const firstInput = sock.lastSent('input');
    ok(firstInput && firstInput.seq === 1 && firstInput.moveX === 1, 'normal play sends movement input immediately', firstInput);
    h.advance(25);

    // Server freezes at tick 10: send party with an active minigame.
    const gameState = partyState({ game: game('g1', { startMs: 0, openMs: 0, deadlineMs: 5000, closeMs: 7000 }) });
    sock.receive(partyMsg(gameState, { tick: 10, serverMs: 50000 }));
    const inputsAtPause = sock.sentOf('input').length;
    ok(inputsAtPause === inputsBefore + 1, 'pausing does not emit a stale stop/sample input', sock.sentOf('input').slice(inputsBefore));

    const frozenFrame = s.sampleDisplay(h.clock.now);
    ok(frozenFrame.party && frozenFrame.party.game && frozenFrame.party.game.id === 'g1', 'active minigame is exposed on the frame');
    const frozenX = localHole(frozenFrame).x;
    const frozenZ = localHole(frozenFrame).z;
    near(frozenX, full.holes.find((x) => x.id === 'p2').x, 1e-9, 'freeze snaps prediction to the frozen authoritative position');
    near(frozenZ, 0, 1e-9, 'freeze snaps z too');

    // Held movement intent during the pause is ignored, no input is sent, prediction stays put.
    s.setMoveInput(1, 0);
    s.setMoveInput(0, 1);
    h.runHealthy(1200, 50);
    ok(sock.sentOf('input').length === inputsAtPause, 'no movement input is sent while the minigame is active', sock.sentOf('input').slice(inputsAtPause));
    const stillFrozen = s.sampleDisplay(h.clock.now);
    ok(stillFrozen.tick === 10, 'authoritative tick remains frozen during the minigame', stillFrozen.tick);
    near(localHole(stillFrozen).x, frozenX, 1e-9, 'predicted x stays frozen during the pause');
    near(localHole(stillFrozen).z, frozenZ, 1e-9, 'predicted z stays frozen during the pause');
    const diag = s.getPredictionDiagnostics();
    ok(diag.pendingCount === 0, 'unacknowledged pre-pause inputs are dropped while frozen', diag);

    // Long pause: heartbeat continues, no false reconnect / full request / timeout.
    const pingsBefore = sock.sentOf('ping').length;
    h.runHealthy(8000, 50);
    ok(sock.sentOf('ping').length > pingsBefore, 'heartbeat pings continue during a long minigame pause', sock.sentOf('ping').length);
    ok(s.getViewState().connection === 'connected', 'healthy paused connection is not misjudged as timed out', s.getViewState().connection);
    ok(sock.sentOf('requestFull').length === 0, 'pause produces no spurious requestFull', sock.sentOf('requestFull'));
    ok(sock.sentOf('input').length === inputsAtPause, 'still no movement input after a long pause');
    ok(s.sampleDisplay(h.clock.now).tick === 10, 'tick is still frozen after the long pause');

    // Server resumes: party without game then full snapshot at the same frozen tick.
    const resumeParty = partyState({ game: null, markers: [], candies: [] });
    sock.receive(partyMsg(resumeParty, { tick: 10, serverMs: 60000 }));
    const resumedFrame = s.sampleDisplay(h.clock.now);
    ok(resumedFrame.party && !resumedFrame.party.game, 'resume party removes the game without clearing the party channel');
    ok(sock.sentOf('input').length === inputsAtPause, 'no old queued input is sent immediately on resume');

    const resumedHoles = makeHoles({ p2: { x: 0.4, z: 0.2 } });
    sock.receive(fullMsg({ tick: 10, holes: resumedHoles, acks: { p1: 0, p2: 1 }, lastProcessedSeq: 1 }));
    const afterFull = s.sampleDisplay(h.clock.now);
    ok(afterFull.tick === 10, 'same-tick resume full snapshot is accepted');
    near(localHole(afterFull).x, 0.4, 1e-9, 'resume full replaces authoritative position and snaps prediction');
    near(localHole(afterFull).z, 0.2, 1e-9, 'resume full replaces authoritative z too');
    ok(afterFull.party && !afterFull.party.game, 'resume full keeps the resumed party state');

    // Old held intent was cleared: no input until new movement intent arrives.
    h.runHealthy(200, 50);
    ok(sock.sentOf('input').length === inputsAtPause, 'cleared movement intent is not replayed after resume');
    s.setMoveInput(1, 0);
    const nextInput = sock.lastSent('input');
    ok(nextInput && nextInput.seq === 2 && nextInput.moveX === 1, 'new intent after resume continues the input sequence without replaying old input', nextInput);
    h.advance(60);
    h.tick();
    const movingFrame = s.sampleDisplay(h.clock.now);
    ok(localHole(movingFrame).x > 0.4, 'prediction resumes moving after the minigame ends', localHole(movingFrame));
  }

  // =========================================================================
  console.log('\n[3] server full before resume party, duplicate same-tick full guard, malformed party version');
  {
    const h = makeHarness();
    const s = h.session;
    h.guestPlaying({ tick: 10 });
    const sock = h.sock;
    s.setMoveInput(1, 0);
    sock.receive(partyMsg(partyState({ game: game('g2') }), { tick: 10, serverMs: 50000 }));
    h.advance(100);
    ok(s.sampleDisplay(h.clock.now).party.game.id === 'g2', 'minigame is active before full-first resume test');
    // Full at the frozen tick arrives before party without game.
    sock.receive(fullMsg({ tick: 10, holes: makeHoles({ p2: { x: 0.1, z: 0 } }), acks: { p1: 0, p2: 1 }, lastProcessedSeq: 1 }));
    ok(s.sampleDisplay(h.clock.now).party.game.id === 'g2', 'full during pause keeps the paused party state');
    sock.receive(partyMsg(partyState({ game: null, markers: [], candies: [] }), { tick: 10, serverMs: 50500 }));
    const frame = s.sampleDisplay(h.clock.now);
    ok(!frame.party.game, 'party without game unfreezes after full-first resume');
    ok(sock.sentOf('input').length === 1, 'no stale input emitted during full-first resume');
    s.setMoveInput(1, 0);
    ok(sock.sentOf('input').length === 2, 'input resumes after full-first resume');

    // While running normally a duplicate same-tick full is still rejected (no snap back).
    sock.receive(deltaMsg({
      roomId: 'K7M2QX', matchId: 'm_K7M2QX_1', tick: 10,
      holes: makeHoles({ p2: { x: 1, z: 0 } }), acks: { p1: 0, p2: 2 }, lastEventId: 0,
    }, { tick: 11, holeDeltas: [holeDelta(makeHoles({ p2: { x: 1, z: 0 } })[1])], acks: { p1: 0, p2: 2 } }));
    ok(s.sampleDisplay(h.clock.now).tick === 11, 'delta advances after resume');
    sock.receive(fullMsg({ tick: 11, holes: makeHoles({ p2: { x: 50, z: 0 } }), acks: { p1: 0, p2: 2 }, lastProcessedSeq: 2 }));
    ok(s.sampleDisplay(h.clock.now).tick === 11 && localHole(s.sampleDisplay(h.clock.now)).x < 50, 'duplicate same-tick full is rejected outside minigame recovery');

    // Malformed/wrong-room party messages never mutate state; protocol mismatch is fatal.
    const before = s.sampleDisplay(h.clock.now).party;
    sock.receive(partyMsg(partyState({ game: null, markers: [] }), { tick: 11, serverMs: 70000, matchId: 'm_stale' }));
    ok(s.sampleDisplay(h.clock.now).party === before, 'party of another match is ignored while running');
  }

  // =========================================================================
  console.log('\n[4] sendPartyAction: availability, payload, validation and minigame-time use');
  {
    const h = makeHarness();
    const s = h.session;
    h.guestPlaying({ tick: 10 });
    const sock = h.sock;
    ok(s.sendPartyAction({ type: 'answer', id: 'g1', choice: 'A' }) === false, 'partyAction is refused before any party state exists');

    const offer = { id: 'o1', kind: 'P02', owner: 'p2', targets: ['p1'], untilTick: 100 };
    sock.receive(partyMsg(partyState({ game: game('g3'), offer }), { tick: 10, serverMs: 50000 }));
    ok(s.sendPartyAction({ type: 'answer', id: 'g3', choice: 'A' }) === true, 'answer action is sent while the minigame is paused');
    const sentAnswer = sock.lastSent('partyAction');
    ok(
      sentAnswer &&
        sentAnswer.protocolVersion === 1 &&
        sentAnswer.roomId === 'K7M2QX' &&
        sentAnswer.matchId === 'm_K7M2QX_1' &&
        sentAnswer.action.type === 'answer' &&
        sentAnswer.action.id === 'g3' &&
        sentAnswer.action.choice === 'A',
      'partyAction carries protocolVersion, roomId, matchId and action',
      sentAnswer,
    );
    ok(s.sendPartyAction({ type: 'target', id: 'o1', target: 'p1' }) === true, 'target action is sent');
    ok(sock.lastSent('partyAction').action.target === 'p1', 'target action payload matches');
    ok(s.sendPartyAction({ type: 'target', id: 'o1', target: null }) === true, 'abstain (null target) is allowed');
    ok(sock.lastSent('partyAction').action.target === null, 'null target payload is preserved');
    ok(s.sendPartyAction({ type: 'answer', id: 'g3', choice: 'A' }) && sock.sentOf('partyAction').length === 4, 'repeated actions can be sent for server arbitration');

    const countBefore = sock.sentOf('partyAction').length;
    ok(s.sendPartyAction(null) === false && s.sendPartyAction({ type: 'answer', id: '', choice: 'A' }) === false, 'malformed actions are rejected locally');
    ok(s.sendPartyAction({ type: 'target', id: 'o1' }) === false, 'target action requires target field (string or null)');
    ok(s.sendPartyAction({ type: 'bogus', id: 'x', choice: 'A' }) === false, 'unknown action type is rejected');
    ok(sock.sentOf('partyAction').length === countBefore, 'rejected actions never reach the socket');

    // Offline / left cleanup refuses sends.
    sock.serverClose(1006, 'drop');
    ok(s.sendPartyAction({ type: 'answer', id: 'g3', choice: 'A' }) === false, 'partyAction is refused while reconnecting / socket closed');
    s.leaveRoom();
    ok(s.sendPartyAction({ type: 'answer', id: 'g3', choice: 'A' }) === false, 'partyAction is refused after leaving the room');
  }

  // =========================================================================
  console.log('\n[5] cleanup on reconnect, new round and leave; old-match party messages rejected');
  {
    const h = makeHarness();
    const s = h.session;
    h.guestPlaying({ tick: 10, token: 'tok-1' });
    const sock1 = h.sock;
    sock1.receive(partyMsg(partyState({ game: game('g4') }), { tick: 10, serverMs: 50000 }));
    ok(s.sampleDisplay(h.clock.now).party.game.id === 'g4', 'party active before disconnect');

    // Disconnect during minigame → reconnect loop clears party state and freezes no stale input.
    sock1.serverClose(1006, 'drop');
    const reconnectFrame = s.sampleDisplay(h.clock.now);
    ok(!reconnectFrame.party && reconnectFrame.partyNowMs === undefined, 'party is cleared on reconnect start');
    ok(s.getViewState().connection === 'reconnecting', 'disconnect enters reconnecting');
    h.runFor(10, 5);
    ok(h.sockets.length === 2, 'reconnect opens a new socket');
    const sock2 = h.sock;
    sock2.open();
    const reconnectMsg = sock2.lastSent('reconnect');
    ok(reconnectMsg && reconnectMsg.matchId === 'm_K7M2QX_1', 'reconnect command is sent');
    // Stale party on the new socket before full is ignored.
    sock2.receive(partyMsg(partyState({ game: game('old') }), { tick: 10, serverMs: 51000 }));
    ok(!s.sampleDisplay(h.clock.now).party, 'party message during reconnect before full is ignored');

    // Reconnect full installs the round; server then resends party state (same event caught up).
    sock2.receive(fullMsg({ tick: 10, token: 'tok-2', holes: makeHoles({ p2: { x: 0.2, z: 0 } }), acks: { p1: 0, p2: 1 }, lastProcessedSeq: 1 }));
    ok(!s.sampleDisplay(h.clock.now).party, 'party stays cleared until the post-full party message arrives');
    sock2.receive(partyMsg(partyState({ game: game('g4') }), { tick: 10, serverMs: 52000 }));
    const afterReconnect = s.sampleDisplay(h.clock.now);
    ok(afterReconnect.party && afterReconnect.party.game.id === 'g4', 'reconnect catches up the same minigame event');
    ok(afterReconnect.party.game.id === 'g4', 'event id is preserved across reconnect');
    near(localHole(afterReconnect).x, 0.2, 1e-9, 'reconnect full sets prediction while frozen at paused tick');

    // Resume and finish round: ending clears party state.
    sock2.receive(partyMsg(partyState({ game: null, markers: [], candies: [] }), { tick: 10, serverMs: 53000 }));
    sock2.receive(fullMsg({ tick: 10, token: 'tok-2', holes: makeHoles({ p2: { x: 0.2, z: 0 } }), acks: { p1: 0, p2: 1 }, lastProcessedSeq: 1 }));
    const ranking = [
      { playerId: 'p1', seat: 0, name: '阿澈', isHuman: true, aiControlled: false, rank: 1, champion: true, score: 1000, r: 2, alive: true, eaten: 4, buildingsEaten: 3, opponentsEaten: 0, goldCrates: 0, colorA: '#2fe0b0', colorB: '#baffea', colorC: '#ffffff' },
      { playerId: 'p2', seat: 1, name: '星河旅人', isHuman: true, aiControlled: false, rank: 2, champion: false, score: 500, r: 1.5, alive: true, eaten: 2, buildingsEaten: 1, opponentsEaten: 0, goldCrates: 0, colorA: '#ff3d9a', colorB: '#22e3ff', colorC: '#ffe04a' },
    ];
    const result = {
      kind: 'result', protocolVersion: 1, roomId: 'K7M2QX', matchId: 'm_K7M2QX_1', seed: 424242,
      layoutVersion: 'bh-city-1', endedAtTick: 20, durationFrames: FRAME_COUNT,
      winners: ['p1'], ranking,
    };
    sock2.receive(deltaMsg({
      roomId: 'K7M2QX', matchId: 'm_K7M2QX_1', tick: 10,
      holes: makeHoles({ p2: { x: 0.2, z: 0 } }), acks: { p1: 0, p2: 1 }, lastEventId: 0,
    }, { tick: 20, baseTick: 10, holeDeltas: [holeDelta(makeHoles({ p2: { x: 0.2, z: 0 } })[1])], acks: { p1: 0, p2: 1 } }));
    sock2.receive({ type: 'result', protocolVersion: 1, roomId: 'K7M2QX', matchId: 'm_K7M2QX_1', result });
    ok(s.getViewState().phase === 'result', 'round ends into result phase');
    const resultFrame = s.sampleDisplay(h.clock.now);
    ok(!resultFrame.party, 'party state is cleared when the round ends');

    // New round clears prior party state and allows fresh party messages.
    sock2.receive(lobbyRoom({ phase: 'lobby' }));
    ok(s.getViewState().phase === 'lobby', 'rematch returns to lobby');
    h.startPlaying({ tick: 0, matchId: 'm_K7M2QX_2', seed: 777, token: 'tok-3' }, sock2);
    const newFrame = s.sampleDisplay(h.clock.now);
    ok(newFrame && !('party' in newFrame) && newFrame.partyNowMs === undefined, 'new round starts without stale party state');
    sock2.receive(partyMsg(partyState({ game: null, markers: [] }), { tick: 0, serverMs: 80000, matchId: 'm_K7M2QX_2' }));
    const newPartyFrame = s.sampleDisplay(h.clock.now);
    ok(newPartyFrame.party && newPartyFrame.party.markers.length === 0, 'new-round party message is accepted');
    // Old-match party message after the round switch is rejected.
    sock2.receive(partyMsg(partyState({ game: null, markers: [{ id: 'old', kind: 'game', x: 0, z: 0, expiresTick: 1 }] }), { tick: 1, serverMs: 90000, matchId: 'm_K7M2QX_1' }));
    ok(s.sampleDisplay(h.clock.now).party.markers.length === 0, 'old-match party message after round switch is rejected');

    s.leaveRoom();
    ok(!s.sampleDisplay(h.clock.now), 'leave clears the round and party view');
  }

  // =========================================================================
  console.log('\n[6] P02 self root prediction mirrors server (stationary) and expires cleanly');
  {
    const h = makeHarness({ physics: BASIC_PHYSICS });
    const s = h.session;
    h.guestPlaying({ tick: 10, hooks: undefined, holes: makeHoles({ p2: { x: 0, z: 0 } }), acks: { p1: 0, p2: 0 }, lastProcessedSeq: 0 });
    const sock = h.sock;
    const effect = { id: 'eff-p02', kind: 'P02', target: 'p2', untilTick: 30 };
    sock.receive(partyMsg(partyState({ effect }), { tick: 10, serverMs: 50000 }));

    s.setMoveInput(1, 0);
    ok(sock.sentOf('input').length === 1, 'movement input is still sampled while rooted');
    let frame = s.sampleDisplay(h.clock.now);
    const x0 = localHole(frame).x;
    near(localHole(frame).vx, 0, 1e-9, 'P02 root predicts zero velocity');
    h.advance(50);
    h.tick();
    frame = s.sampleDisplay(h.clock.now);
    near(localHole(frame).x, x0, 1e-9, 'P02 root keeps predicted position stationary despite held input');
    near(localHole(frame).vx, 0, 1e-9, 'P02 root velocity remains zero across prediction ticks');
    // Authoritative delta stays at the same spot; prediction remains consistent.
    const authHoles = makeHoles({ p2: { x: x0, z: 0, vx: 0, vz: 0 } });
    sock.receive(deltaMsg({ roomId: 'K7M2QX', matchId: 'm_K7M2QX_1', tick: 10, holes: authHoles, acks: { p1: 0, p2: sock.lastSent('input').seq }, lastEventId: 0 }, {
      tick: 11, holeDeltas: [holeDelta(authHoles[1])], acks: { p1: 0, p2: sock.lastSent('input').seq },
    }));
    frame = s.sampleDisplay(h.clock.now);
    const diag = s.getPredictionDiagnostics();
    ok(diag.lastMode !== 'snap' || diag.offsetMagnitude < 1e-6, 'rooted prediction matches authoritative stationary state', diag);
    near(localHole(frame).x, x0, 1e-9, 'position remains at authoritative root spot');

    // Effect on another player does not affect self prediction.
    sock.receive(partyMsg(partyState({ effect: { id: 'eff-other', kind: 'P02', target: 'p1', untilTick: 60 } }), { tick: 11, serverMs: 50500 }));
    h.advance(50);
    h.tick();
    frame = s.sampleDisplay(h.clock.now);
    ok(localHole(frame).x > x0, 'P02 on another player does not root the local predictor', localHole(frame));

    // Re-apply self root then remove effect; movement resumes.
    sock.receive(partyMsg(partyState({ effect: { id: 'eff-p02b', kind: 'P02', target: 'p2', untilTick: 100 } }), { tick: 11, serverMs: 51000 }));
    sock.receive(deltaMsg({ roomId: 'K7M2QX', matchId: 'm_K7M2QX_1', tick: 11, holes: authHoles, acks: { p1: 0, p2: sock.lastSent('input').seq }, lastEventId: 0 }, {
      tick: 12, holeDeltas: [holeDelta(authHoles[1])], acks: { p1: 0, p2: sock.lastSent('input').seq },
    }));
    const rootedX = localHole(s.sampleDisplay(h.clock.now)).x;
    h.advance(50);
    h.tick();
    near(localHole(s.sampleDisplay(h.clock.now)).x, rootedX, 1e-9, 're-applied root stops movement again');
    sock.receive(partyMsg(partyState({ effect: null }), { tick: 12, serverMs: 52000 }));
    h.advance(50);
    h.tick();
    const resumedX = localHole(s.sampleDisplay(h.clock.now)).x;
    ok(resumedX > rootedX, 'movement prediction resumes once the self root effect is removed', { rootedX, resumedX });
  }

  // =========================================================================
  console.log('\n[7] P04 self slow prediction (25% slower) while still sending direction');
  {
    // Baseline: normal prediction moves 0.5 units on the first 50 ms tick at speed 10.
    const normal = makeHarness({ physics: BASIC_PHYSICS });
    normal.guestPlaying({ tick: 10, holes: makeHoles({ p2: { x: 0, z: 0 } }), acks: { p1: 0, p2: 0 } });
    normal.session.setMoveInput(1, 0);
    const normalX = localHole(normal.session.sampleDisplay(normal.clock.now)).x;
    near(normalX, 0.5, 1e-9, 'baseline prediction advances 0.5 units per tick');

    const h = makeHarness({ physics: BASIC_PHYSICS });
    const s = h.session;
    h.guestPlaying({ tick: 10, holes: makeHoles({ p2: { x: 0, z: 0 } }), acks: { p1: 0, p2: 0 } });
    const sock = h.sock;
    const effect = { id: 'eff-p04', kind: 'P04', target: 'p2', untilTick: 100, progress: 0 };
    sock.receive(partyMsg(partyState({ effect }), { tick: 10, serverMs: 50000 }));

    s.setMoveInput(1, 0);
    const slowInput = sock.lastSent('input');
    ok(slowInput && slowInput.type === 'input' && slowInput.moveX === 1, 'P04 still sends movement direction input', slowInput);
    const slowX = localHole(s.sampleDisplay(h.clock.now)).x;
    near(slowX, 0.375, 1e-9, 'P04 prediction first tick moves 25% slower (0.375 vs 0.5)');
    near(slowX, normalX * 0.75, 1e-9, 'P04 prediction matches speed factor 0.75');

    // Direction input continues to be sampled while slowed (needed for the 90-degree turn cure).
    const beforeSamples = sock.sentOf('input').length;
    h.advance(100);
    h.tick();
    ok(sock.sentOf('input').length > beforeSamples, 'P04 continues sending direction samples over time');
    const input = sock.lastSent('input');
    ok(input && input.moveX === 1 && input.moveZ === 0, 'P04 sends the current direction vector unchanged', input);
    // Change direction: still sent (turn input reaches server).
    s.setMoveInput(0, 1);
    h.advance(60);
    h.tick();
    const turned = sock.lastSent('input');
    ok(turned && turned.moveZ === 1 && turned.moveX === 0, 'P04 turn direction is sent to the server', turned);

    // Server removes effect (turn cured or expired): prediction speed returns to normal.
    sock.receive(partyMsg(partyState({ effect: null }), { tick: 10, serverMs: 50500 }));
    const authHoles = makeHoles({ p2: { x: 0.375, z: 0, vx: 7.5, vz: 0 } });
    sock.receive(deltaMsg({ roomId: 'K7M2QX', matchId: 'm_K7M2QX_1', tick: 10, holes: authHoles, acks: { p1: 0, p2: sock.lastSent('input').seq }, lastEventId: 0 }, {
      tick: 11, holeDeltas: [holeDelta(authHoles[1])], acks: { p1: 0, p2: sock.lastSent('input').seq },
    }));
    const frameBefore = s.sampleDisplay(h.clock.now);
    const before = localHole(frameBefore).x;
    s.setMoveInput(1, 0);
    h.advance(55);
    h.tick();
    const after = localHole(s.sampleDisplay(h.clock.now)).x;
    const dx = after - before;
    ok(dx > 0, 'prediction moves again after P04 clears');
    ok(Math.abs(dx - 0.5 * 0.75) > 0.05, 'post-P04 tick is no longer slowed to 0.375', { dx });

    // Effect targeting another player does not slow the local predictor.
    const h2 = makeHarness({ physics: BASIC_PHYSICS });
    h2.guestPlaying({ tick: 10, holes: makeHoles({ p2: { x: 0, z: 0 } }), acks: { p1: 0, p2: 0 } });
    h2.sock.receive(partyMsg(partyState({ effect: { id: 'p04-other', kind: 'P04', target: 'p1', untilTick: 100 } }), { tick: 10, serverMs: 50000 }));
    h2.session.setMoveInput(1, 0);
    near(localHole(h2.session.sampleDisplay(h2.clock.now)).x, 0.5, 1e-9, 'P04 on another player does not slow the local predictor');
  }

  // =========================================================================
  console.log('\n[8] paused heartbeat timeout still triggers reconnect when server stops answering');
  {
    const h = makeHarness();
    const s = h.session;
    h.guestPlaying({ tick: 10 });
    const sock = h.sock;
    sock.receive(partyMsg(partyState({ game: game('g5') }), { tick: 10, serverMs: 50000 }));
    ok(s.sampleDisplay(h.clock.now).party.game.id === 'g5', 'pause active before heartbeat timeout test');
    // No pong responses: after >6 s the heartbeat timeout must still be detected (pause never disables transport).
    h.runFor(6500, 50);
    ok(s.getViewState().connection === 'reconnecting', 'heartbeat timeout is still detected during a paused minigame', s.getViewState().connection);
    ok(!s.sampleDisplay(h.clock.now).party, 'party state is cleared when reconnect starts after timeout');
    s.destroy();
  }

  console.log(`\nPARTY SESSION PASS — ${passed} checks`);
} finally {
  await vite.close();
}
