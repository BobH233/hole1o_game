// Real-backend two-client test: boots server/src/index.ts on a dedicated port and drives
// OnlineSession instances over real WebSocket connections (Node 22 global WebSocket).
// Fast mode: lobby, AI fill, countdown, live inputs, same-tick state agreement, drop +
// auto reconnect, leave.  Long mode (ONLINE_LONG=1): also plays the full 120 s round,
// checks frozen/tied results and 再来一局 with a new matchId + seed.
// Usage: node tests/online-client.live.test.mjs            (≈15 s)
//        ONLINE_LONG=1 node tests/online-client.live.test.mjs (≈140 s)
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.ONLINE_LIVE_PORT || 18181);
const LONG = process.env.ONLINE_LONG === '1';
const SERVER_ENTRY = path.join(ROOT, 'server', 'src', 'index.ts');
const HEALTH = `http://127.0.0.1:${PORT}/healthz`;
const WS_URL = `ws://127.0.0.1:${PORT}/ws`;

let passed = 0;
function ok(cond, message, detail) {
  if (!cond) {
    const extra = detail === undefined ? '' : `\n  detail: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
    throw new Error(`ASSERT FAILED: ${message}${extra}`);
  }
  passed += 1;
  console.log(`  ✓ ${message}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, label, timeoutMs = 8000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`TIMEOUT waiting for ${label}${lastErr ? ` (${lastErr.message})` : ''}`);
}

if (!fs.existsSync(SERVER_ENTRY)) {
  console.log('SKIP: server/src/index.ts is not present in this checkout');
  process.exit(0);
}

let serverProc = null;
let vite = null;
try {
  serverProc = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: path.join(ROOT, 'server'),
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', HEARTBEAT_INTERVAL_MS: '0', BALANCE_RECORD_DIR: 'off' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  serverProc.stdout.on('data', (d) => (serverLog += String(d)));
  serverProc.stderr.on('data', (d) => (serverLog += String(d)));
  await waitFor(async () => {
    if (serverProc.exitCode !== null) throw new Error(`server exited:\n${serverLog}`);
    const res = await fetch(HEALTH);
    return res.ok;
  }, 'server healthz', 20000);
  console.log(`real server ready on ${PORT}`);

  vite = await createServer({
    root: ROOT, configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null },
  });
  const { OnlineSession, MemoryCredentialStore } = await vite.ssrLoadModule('/client/net/session.ts');

  const clients = [];
  function makeClient(name, colorId, store = new MemoryCredentialStore()) {
    const sockets = [];
    const events = { roundStarts: [], roundEnds: [], phase: [] };
    const session = new OnlineSession({
      credentialStore: store,
      transport: {
        url: WS_URL,
        factory: (url) => {
          const ws = new WebSocket(url);
          sockets.push(ws);
          return ws;
        },
      },
      onRoundStart: (info) => events.roundStarts.push(info),
      onRoundEnd: (res) => events.roundEnds.push(res),
      onPhaseChange: (phase) => events.phase.push(phase),
    });
    session.updateProfile({ name, colorId });
    const c = { name, session, sockets, events };
    clients.push(c);
    return c;
  }

  async function driveInput(client, x, z, durationMs) {
    const end = Date.now() + durationMs;
    while (Date.now() < end) {
      client.session.setMoveInput(x, z);
      await sleep(10);
    }
    client.session.setMoveInput(0, 0);
  }

  // =======================================================================
  console.log('\n[L1] lobby: create, differently named guest via room code, invalid code, AI fill, ready, countdown');
  const A = makeClient('星河旅人', 'pink');
  const B = makeClient('月光旅人', 'pink');
  const C = makeClient('小柚', 'sky');
  assert.equal(A.sockets.length, 0, 'no socket before entering multiplayer');
  A.session.createRoom();
  await waitFor(() => A.session.getViewState().phase === 'lobby', 'A lobby');
  const code = A.session.getViewState().room.code;
  ok(/^[A-Z0-9]{6}$/.test(code), 'server issues a six-character room code', code);
  ok(A.session.getViewState().room.members.length === 1 && A.session.getViewState().room.members[0].isSelf && A.session.getViewState().room.members[0].isHost, 'creator is host and identified as self');

  // Wrong code first.
  C.session.joinRoom('000000');
  await waitFor(() => C.session.getViewState().error !== null, 'wrong code error');
  ok(C.session.getViewState().phase === 'entry' && C.session.getViewState().error.includes('房间'), 'wrong room code is rejected with a clear error', C.session.getViewState().error);

  // Guest B joins with a different Chinese nickname and the same colour preference.
  B.session.joinRoom(code);
  await waitFor(() => B.session.getViewState().phase === 'lobby' && A.session.getViewState().room.members.length === 2, 'B joined');
  ok(A.session.getViewState().room.code === B.session.getViewState().room.code && code === B.session.getViewState().room.code, 'both clients share the same room code');
  const aSelf = A.session.getViewState().room.members.find((m) => m.isSelf);
  const bSelf = B.session.getViewState().room.members.find((m) => m.isSelf);
  ok(aSelf.playerId !== bSelf.playerId && aSelf.name === '星河旅人' && bSelf.name === '月光旅人' && aSelf.name !== bSelf.name, 'two different Chinese nicknames get distinct IDs and stay intact', { a: { id: aSelf.playerId, name: aSelf.name }, b: { id: bSelf.playerId, name: bSelf.name } });
  ok(aSelf.isHost && !bSelf.isHost && B.session.getViewState().room.hostId === aSelf.playerId, 'host is the creator; guest is not host');
  ok(aSelf.colorId !== bSelf.colorId, 'colour conflict is resolved by the server (guest gets a free colour)', { a: aSelf.colorId, b: bSelf.colorId });

  // Third human joins then leaves from the lobby.
  C.session.joinRoom(code);
  await waitFor(() => A.session.getViewState().room.members.length === 3 && C.session.getViewState().phase === 'lobby', 'C joined');
  C.session.leaveRoom();
  await waitFor(() => A.session.getViewState().room.members.length === 2 && B.session.getViewState().room.members.length === 2, 'C left');
  ok(C.session.getViewState().phase === 'entry' && C.sockets.every((s) => s.readyState === 3), 'leaving the lobby disconnects that client', C.session.getViewState().phase);

  // Guest cannot toggle AI fill / start (server also enforces); UI does not send it, but check host flow.
  A.session.setAiFill(true);
  await waitFor(() => B.session.getViewState().room.aiFill === true, 'B sees AI fill on');
  ok(A.session.getViewState().room.members.every((m) => !m.ready) && B.session.getViewState().room.members.every((m) => !m.ready), 'enabling AI fill resets readiness on both clients');
  A.session.setReady(true);
  await waitFor(() => B.session.getViewState().room.members.every((m) => m.ready) === false, 'B sees A not ready yet');
  B.session.setReady(true);
  await waitFor(() => A.session.getViewState().room.members.filter((m) => m.ready).length === 2 && B.session.getViewState().room.members.filter((m) => m.ready).length === 2, 'both ready');
  A.session.startGame();
  await waitFor(() => A.session.getViewState().phase === 'countdown' && B.session.getViewState().phase === 'countdown', 'countdown');
  const cd = A.session.getViewState().room;
  ok(cd.countdownEndsAt !== null && cd.countdownEndsAt - Date.now() > 1500 && cd.countdownEndsAt - Date.now() <= 3000, 'countdown deadline comes from server countdownMs (≈3 s)', cd.countdownEndsAt - Date.now());
  await waitFor(() => A.session.getViewState().phase === 'playing' && B.session.getViewState().phase === 'playing', 'playing', 8000);
  ok(A.events.roundStarts.length === 1 && B.events.roundStarts.length === 1, 'both clients receive one round start');
  const rA = A.events.roundStarts[0];
  const rB = B.events.roundStarts[0];
  ok(rA.matchId === rB.matchId && rA.roomId === code && rA.roundNumber === 1 && rB.roundNumber === 1, 'same matchId on both clients', { a: rA.matchId, b: rB.matchId });
  ok(rA.seats.length === 8 && rA.seats.filter((s) => s.isHuman).length === 2 && rA.seats.filter((s) => s.isAiFill).length === 6, 'AI fill produces 8 seats: 2 humans + 6 AI', rA.seats.length);
  ok(JSON.stringify(rA.seats.map((s) => s.playerId)) === JSON.stringify(rB.seats.map((s) => s.playerId)), 'seat order is identical for all clients');
  ok(rA.seats.find((s) => s.isSelf).playerId === rA.selfId && rB.selfId !== rA.selfId, 'each client maps its own local hole ID');
  ok(rA.map.seed === rB.map.seed && rA.map.version === rB.map.version && rA.map.goldSpawns.length === 3, 'map init data (seed, version, 3 gold spawns) matches');
  ok(rA.map.mapSeed === rA.map.seed && Number.isFinite(rA.map.mapVersion) && rA.map.mapVersion === rB.map.mapVersion && rA.map.goldPreviewFrame === 1700 && rA.map.goldSpawnFrame === 1800 && Math.abs(rA.map.lateWarnAt - 85.05) < 1e-9 && Math.abs(rA.map.lateSpawnAt - 90.05) < 1e-9, 'map info exposes server layout mapSeed/mapVersion and online gold timings (1700/1800 → 85.05/90.05 s)', { seed: rA.map.seed, mapSeed: rA.map.mapSeed, mapVersion: rA.map.mapVersion, label: rA.map.version });

  // =======================================================================
  console.log('\n[L2] live round: authoritative state agreement, 20 Hz inputs, prediction + remote interpolation');
  const viewA = () => A.session.getAuthoritativeView();
  const viewB = () => B.session.getAuthoritativeView();
  const aId = rA.selfId;
  const bId = rB.selfId;
  const startA = { x: viewA().holes[aId].x, z: viewA().holes[aId].z };
  const startB = { x: viewB().holes[bId].x, z: viewB().holes[bId].z };
  const tickStart = viewA().tick;
  // Drive A and B in different directions for 1.1 s.
  await Promise.all([driveInput(A, 1, 0, 1100), driveInput(B, 0, 1, 900)]);
  await sleep(700);
  const av = viewA();
  const bv = viewB();
  const movedA = Math.hypot(av.holes[aId].x - startA.x, av.holes[aId].z - startA.z);
  const movedB = Math.hypot(bv.holes[bId].x - startB.x, bv.holes[bId].z - startB.z);
  ok(movedA > 3 && av.holes[aId].x - startA.x > 2, 'host hole moved east under real authoritative physics', { movedA, startA, now: { x: av.holes[aId].x, z: av.holes[aId].z } });
  ok(movedB > 2 && bv.holes[bId].z - startB.z > 2, 'guest hole moved south under real authoritative physics', { movedB });
  ok(av.tick > tickStart + 30 && bv.tick > tickStart + 30, 'server advances ticks at ~20 Hz', { a: av.tick, b: bv.tick, start: tickStart });
  // Both clients share identical authoritative state for the latest common tick.
  let common = null;
  for (let i = 0; i < 80 && !common; i++) {
    const ta = viewA().tick;
    const tb = viewB().tick;
    if (ta === tb && ta > 0) {
      const ha = viewA().holes;
      const hb = viewB().holes;
      const ids = Object.keys(ha).sort();
      const same = ids.length === 8 && ids.every((id) => JSON.stringify(ha[id]) === JSON.stringify(hb[id]));
      let sameEnt = true;
      for (const key of ['e1', 'e2', 'ped_1', 'gold_01'].filter((k) => viewA().entities[k] && viewB().entities[k])) {
        if (JSON.stringify(viewA().entities[key]) !== JSON.stringify(viewB().entities[key])) sameEnt = false;
      }
      common = { tick: ta, same, sameEnt };
    } else await sleep(15);
  }
  ok(common && common.same, 'at the same authoritative tick both clients hold identical hole states (score, radius, positions, effects)', common);
  ok(common && common.sameEnt, 'static/dynamic entity state agrees at the same tick');

  // Local prediction converged to authority after settling; remote hole interpolates within 0.6 units.
  const frameA = A.session.sampleDisplay(performance.now());
  const frameB = B.session.sampleDisplay(performance.now());
  const authAx = viewA().holes[aId].x;
  const authAz = viewA().holes[aId].z;
  ok(frameA && frameA.selfHoleId === aId && Math.hypot(frameA.sim.holes[0].x - authAx, frameA.sim.holes[0].z - authAz) < 0.08, 'host local display converged to authoritative position', { display: frameA.sim.holes[0], auth: { x: authAx, z: authAz } });
  const remoteAInB = frameB.sim.holes.find((h) => h.id === aId);
  ok(remoteAInB && remoteAInB.isHuman === false && Math.hypot(remoteAInB.x - authAx, remoteAInB.z - authAz) < 0.8, 'guest sees host as a remote interpolated hole near authority', { remote: remoteAInB && { x: remoteAInB.x, z: remoteAInB.z }, auth: { x: authAx, z: authAz } });
  ok(frameA.seats.filter((s) => s.isSelf).length === 1 && frameA.sim.holes.length === 8, 'display frame carries all 8 seats and one local identity');
  ok(frameA.sim.mapSeed === rA.map.mapSeed && frameA.sim.mapVersion === rA.map.mapVersion && frameA.sim.rngState === rA.map.mapSeed && frameA.sim.lateWarned === false && frameA.sim.lateSpawned === false, 'SimState maps the real server layout identity (mapSeed/mapVersion/rngState) and starts before the late objective', { sim: { mapSeed: frameA.sim.mapSeed, mapVersion: frameA.sim.mapVersion }, map: { mapSeed: rA.map.mapSeed, mapVersion: rA.map.mapVersion } });
  {
    const layoutA = viewA().layout;
    ok(frameA.map.mapVersion === layoutA.mapVersion && isDeepStrictEqual(frameA.map.blockThemes, layoutA.blockThemes) && frameA.map.blockThemes !== layoutA.blockThemes && Object.keys(frameA.map.blockThemes).length > 0, 'real server: OnlineMapInfo preserves blockThemes and numeric mapVersion from the server layout for the formal renderer', { keys: Object.keys(frameA.map.blockThemes).length, mapVersion: frameA.map.mapVersion });
    const pedEntries = Object.entries(frameA.sim.entities).filter(([, e]) => e.pedMode !== undefined);
    const pedModes = new Set(['walk', 'react', 'flee', 'calm']);
    const pedWellFormed = pedEntries.length > 0 && pedEntries.every(([id, e]) => {
      const auth = viewA().entities[id];
      return Boolean(
        auth &&
          pedModes.has(e.pedMode) &&
          Number.isFinite(e.vx) && Number.isFinite(e.vz) &&
          Number.isFinite(e.alertX) && Number.isFinite(e.alertZ) &&
          (e.threatHoleId === null || typeof e.threatHoleId === 'string') &&
          Number.isFinite(e.reactUntil) && e.reactUntil >= 0 && e.reactUntil < 15 &&
          Number.isFinite(e.fleeDirX) && Number.isFinite(e.fleeDirZ) &&
          (e.avoidSide === 1 || e.avoidSide === -1) &&
          (auth.pedMode === 'walk' || auth.pedMode === 'react' || auth.pedMode === 'flee' || auth.pedMode === 'calm'),
      );
    });
    ok(pedWellFormed, 'real server: every pedestrian in sampleDisplay carries pedMode/vx/vz/alertX/Z/threatHoleId/reactUntil(seconds)/fleeDir/avoidSide matching an authoritative pedestrian', { count: pedEntries.length, sample: pedEntries.slice(0, 2).map(([id, e]) => [id, e.pedMode, e.vx, e.vz, e.reactUntil]) });
    const walkingFast = pedEntries.some(([, e]) => e.pedMode === 'walk' && Math.hypot(e.vx ?? 0, e.vz ?? 0) > 0.2);
    ok(walkingFast, 'real server: walking pedestrians expose non-zero vx/vz so props.ts no longer falls back to a 0-speed walk');
  }
  // 20 Hz scheduler under real timers: count inputs emitted over one second.
  const before = A.sockets.at(-1);
  void before;
  // We cannot see raw sends from the session, so verify via prediction pending count and acks flow.
  const pendStart = A.session.getPredictionDiagnostics();
  ok(pendStart.ackSeq > 0 && pendStart.pendingCount <= 6, 'server acks flow back and pending inputs stay bounded', { ack: pendStart.ackSeq, pending: pendStart.pendingCount });

  // =======================================================================
  console.log('\n[L3] drop mid-round → automatic reconnect with credential → full state restoration');
  const tickBeforeDrop = viewA().tick;
  const rawSocketA = A.sockets[A.sockets.length - 1];
  rawSocketA.close();
  await waitFor(() => A.session.getViewState().connection === 'reconnecting' || A.session.getViewState().connection === 'connected', 'A notices drop', 3000, 5);
  await waitFor(() => A.session.getViewState().connection === 'connected' && viewA() && viewA().tick > tickBeforeDrop + 2, 'A reconnected', 8000, 30);
  ok(A.sockets.length === 2 && A.sockets[1].readyState === 1, 'a new WebSocket connection replaced the dropped one', A.sockets.length);
  ok(A.session.getViewState().phase === 'playing' && viewA().matchId === rA.matchId, 'reconnected into the same running round');
  ok(A.session.getCredential().playerId === aId && A.session.getCredential().matchId === rA.matchId, 'same seat credential restored');
  const frameAfterReconnect = A.session.sampleDisplay(performance.now());
  ok(frameAfterReconnect && frameAfterReconnect.selfHoleId === aId && frameAfterReconnect.sim.holes.length === 8, 'full snapshot after reconnect restores all seats and local identity');
  ok(frameAfterReconnect.prediction.pendingCount <= 1 && frameAfterReconnect.prediction.offsetMagnitude === 0, 'reconnect snaps prediction and discards old pending inputs', frameAfterReconnect.prediction);
  // Movement works again after reconnect (seq baseline reset accepted by server).
  const xBeforeMove = viewA().holes[aId].x;
  await driveInput(A, -1, 0, 600);
  await sleep(600);
  ok(viewA().holes[aId].x < xBeforeMove - 1, 'movement inputs work again on the reconnected connection (seq baseline reset)', { before: xBeforeMove, after: viewA().holes[aId].x });
  ok(B.session.getViewState().phase === 'playing' && viewB().tick > tickBeforeDrop, 'the other client kept playing through the drop');

  // Note: A (original host) dropped in L3, so the server hands host ownership to B; A's
  // reconnect returns as a normal member. Everything below uses roomState.hostId, never a hardcoded host.
  let takeoverA2 = null;
  if (!LONG) {
    console.log('\n[L3b] second page restores the same tab credential → old page receives 4001 replaced and retires cleanly');
    const credA = A.session.getCredential();
    ok(credA && credA.playerId === aId && credA.matchId === rA.matchId && credA.roomId === code, 'precondition: A holds the current round restore credential', credA);
    const takeoverStore = new MemoryCredentialStore();
    takeoverStore.save({ ...credA });
    takeoverA2 = makeClient('星河旅人', 'pink', takeoverStore);
    ok(takeoverA2.sockets.length === 0, 'new page opens no socket before restore');
    ok(takeoverA2.session.restore() === true && takeoverA2.sockets.length === 1, 'new page restores the copied credential and opens one socket');
    await waitFor(
      () => takeoverA2.session.getViewState().connection === 'connected' && takeoverA2.session.getViewState().phase === 'playing' && A.session.getViewState().phase === 'entry',
      'new page takes over and old page returns to entry',
      8000,
    );
    ok(A.session.getViewState().connection === 'idle' && typeof A.session.getViewState().error === 'string' && A.session.getViewState().error.includes('接管'), 'old page shows a short Chinese takeover notice on entry', A.session.getViewState());
    ok(A.session.getAuthoritativeView() === null && A.session.sampleDisplay(performance.now()) === null && !A.session.hasStoredCredential(), 'old page clears local round view and restore credential after takeover');
    const aSocketsAtTakeover = A.sockets.length;
    const a2ViewStart = takeoverA2.session.getAuthoritativeView();
    ok(a2ViewStart && a2ViewStart.matchId === rA.matchId && a2ViewStart.you.playerId === aId, 'new page owns the same seat and match', a2ViewStart && { matchId: a2ViewStart.matchId, you: a2ViewStart.you.playerId });
    ok(A.session.restore() === false, 'old page restore is a no-op after its credential was cleared');
    await waitFor(() => takeoverA2.session.getAuthoritativeView().tick > a2ViewStart.tick + 2, 'new page keeps receiving authoritative ticks', 5000);
    ok(A.sockets.length === aSocketsAtTakeover, 'old page never opens another retry socket after takeover');
    ok(B.session.getViewState().phase === 'playing' && B.session.getAuthoritativeView().matchId === rA.matchId, 'the other player keeps playing through the page switch');
    // The old page must not have sent leave: the new page still holds the same live seat and can move.
    const a2XBefore = takeoverA2.session.getAuthoritativeView().holes[aId].x;
    takeoverA2.session.setMoveInput(1, 0);
    await sleep(650);
    takeoverA2.session.setMoveInput(0, 0);
    await sleep(300);
    ok(takeoverA2.session.getAuthoritativeView().holes[aId].x > a2XBefore + 0.5, 'new page controls the seat (old page did not vacate it with leave)', { before: a2XBefore, after: takeoverA2.session.getAuthoritativeView().holes[aId].x });

    console.log('\n[L4] leave round');
    B.session.leaveRoom();
    await sleep(120);
    ok(B.session.getViewState().phase === 'entry' && B.sockets.every((s) => s.readyState >= 2), 'guest leave returns to entry and closes its socket');
    A.session.leaveRoom();
    takeoverA2.session.leaveRoom();
    await sleep(120);
    ok(A.session.getViewState().phase === 'entry' && !A.session.hasStoredCredential(), 'old page leave is a harmless no-op with credential cleared');
    ok(takeoverA2.session.getViewState().phase === 'entry' && !takeoverA2.session.hasStoredCredential() && takeoverA2.sockets.every((s) => s.readyState >= 2), 'new page leave returns to entry with credential cleared');
    console.log(`\nLIVE TWO-CLIENT PASS — ${passed} checks (fast mode)`);
  } else {
    // =====================================================================
    console.log('\n[L4-long] play the full 120 s round → frozen tied ranking → 再来一局');
    const timeout = 150000;
    await waitFor(() => A.session.getViewState().phase === 'result' && B.session.getViewState().phase === 'result', 'both reach result', timeout, 100);
    ok(A.events.roundEnds.length === 1 && B.events.roundEnds.length === 1, 'each client finalizes exactly once');
    const resA = A.session.getViewState().result;
    const resB = B.session.getViewState().result;
    ok(resA.roundId === rA.matchId && resB.roundId === rA.matchId, 'results belong to this match');
    ok(resA.rows.length === 8 && resB.rows.length === 8, 'result ranks all 8 seats', { a: resA.rows.length, b: resB.rows.length });
    const scores = resA.rows.map((r) => r.score);
    ok(scores.every((s, i) => i === 0 || scores[i - 1] >= s), 'rows are sorted by score descending', scores);
    const rankOk = resA.rows.every((r) => r.rank === 1 + resA.rows.filter((o) => o.score > r.score).length);
    ok(rankOk, 'ranks follow 1 + number of strictly higher scores (ties share rank)', resA.rows.map((r) => [r.score, r.rank]));
    const selfA = resA.rows.find((r) => r.isSelf);
    const selfB = resB.rows.find((r) => r.isSelf);
    ok(selfA && selfB && selfA.holeId === aId && selfB.holeId === bId, 'each client highlights its own row by local identity');
    ok(resA.selfChampion === resA.rows.some((r) => r.isSelf && r.isChampion), 'champion flag consistent with rank');
    ok(resA.rows.filter((r) => r.isChampion).length === resA.championCount && resA.championCount >= 1, 'champion count matches top rows', { champs: resA.championCount });
    ok(resA.rows.every((r) => r.buildingsEaten >= 0 && r.holesEaten >= 0 && r.score >= 0), 'result rows carry score, buildings eaten and rivals eaten');
    // Frozen: wait and ensure nothing changes.
    const frozen = JSON.stringify(resA.rows.map((r) => [r.holeId, r.score, r.rank, r.buildingsEaten, r.holesEaten]));
    await sleep(1500);
    ok(JSON.stringify(A.session.getViewState().result.rows.map((r) => [r.holeId, r.score, r.rank, r.buildingsEaten, r.holesEaten])) === frozen, 'final result stays frozen after the round');
    // Rematch.
    A.session.rematch();
    await waitFor(() => A.session.getViewState().phase === 'lobby' && B.session.getViewState().phase === 'lobby', 'both back in lobby', 5000);
    ok(A.session.getViewState().room.code === code && A.session.getViewState().room.roundNumber === 2, '再来一局 keeps the room code and advances the round number', A.session.getViewState().room.roundNumber);
    ok(A.session.getViewState().room.members.every((m) => typeof m.ready === 'boolean' && !m.ready), 'rematch resets readiness');
    const rematchCredA = A.session.getCredential();
    const rematchCredB = B.session.getCredential();
    ok(
      rematchCredA && rematchCredB && rematchCredA.lobby === true && rematchCredB.lobby === true &&
        rematchCredA.matchId === '' && rematchCredB.matchId === '' && A.session.hasStoredCredential() && B.session.hasStoredCredential(),
      'rematch replaces the old round credential with a lobby seat credential on both clients',
      { a: rematchCredA, b: rematchCredB },
    );
    // The original host A dropped in L3, so host ownership moved to B; A came back as a normal member.
    const lobbyAfter = A.session.getViewState().room;
    const hostIsB = lobbyAfter.hostId === bId;
    ok(hostIsB && lobbyAfter.members.find((m) => m.playerId === bId).isHost && !lobbyAfter.members.find((m) => m.playerId === aId).isHost, 'after the host dropped and reconnected, host ownership sits with the guest (B) in the rematch lobby', { hostId: lobbyAfter.hostId, aId, bId });
    const hostC = hostIsB ? B : A;
    const otherC = hostIsB ? A : B;
    otherC.session.setReady(true);
    hostC.session.setReady(true);
    await waitFor(() => A.session.getViewState().room.members.filter((m) => m.ready).length === 2, 'ready for round 2');
    hostC.session.startGame();
    try {
      await waitFor(() => A.session.getViewState().phase === 'playing' && A.events.roundStarts.length === 2 && B.events.roundStarts.length === 2, 'round 2 starts', 8000);
    } catch (err) {
      const dump = (c) => {
        const st = c.session.getViewState();
        return {
          phase: st.phase, conn: st.connection, error: st.error, busy: st.busy,
          room: st.room && { phase: st.room.phase, hostId: st.room.hostId, roundNumber: st.room.roundNumber, members: st.room.members.map((m) => [m.name, m.playerId, m.isSelf, m.isHost, m.ready]) },
          starts: c.events.roundStarts.map((r) => r.matchId), ends: c.events.roundEnds.map((r) => r.roundId),
          view: c.session.getAuthoritativeView() && { matchId: c.session.getAuthoritativeView().matchId, tick: c.session.getAuthoritativeView().tick },
          cred: c.session.getCredential(), sockets: c.sockets.map((s) => s.readyState),
        };
      };
      console.error('DEBUG round2 failure:', JSON.stringify({ A: dump(A), B: dump(B), serverLog: serverLog.slice(-1500) }, null, 2));
      throw err;
    }
    const rA2 = A.events.roundStarts[1];
    ok(rA2.matchId !== rA.matchId && rA2.map.seed !== rA.map.seed, 'new round uses a new matchId and a new map seed', { m1: rA.matchId, m2: rA2.matchId, s1: rA.map.seed, s2: rA2.map.seed });
    ok(rA2.roundNumber === 2 && viewA().tick < 50 && viewA().holes[aId].score === 0, 'round 2 starts fresh with cleared score/tick');
    A.session.leaveRoom();
    B.session.leaveRoom();
    console.log(`\nLIVE TWO-CLIENT PASS — ${passed} checks (long mode incl. full 120 s round + rematch)`);
  }
} catch (err) {
  console.error('\nLIVE TWO-CLIENT FAIL');
  console.error(err?.stack || err);
  try {
    console.error('--- server log (tail) ---\n' + String(serverLog ?? '').slice(-2500));
    for (const c of clients) {
      const st = c.session.getViewState();
      console.error(`--- ${c.label} state ---`, JSON.stringify({ phase: st.phase, connection: st.connection, error: st.error, busy: st.busy, room: st.room && { code: st.room.code, phase: st.room.phase }, view: c.session.getAuthoritativeView() && { matchId: c.session.getAuthoritativeView().matchId, tick: c.session.getAuthoritativeView().tick }, sockets: c.sockets.length, roundStarts: c.events.roundStarts.length }));
    }
  } catch {
    /* diagnostics only */
  }
  process.exitCode = 1;
} finally {
  if (vite) await vite.close();
  if (serverProc && serverProc.exitCode === null) {
    serverProc.kill('SIGTERM');
    await sleep(300);
    if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
  }
  process.exit(process.exitCode ?? 0);
}
