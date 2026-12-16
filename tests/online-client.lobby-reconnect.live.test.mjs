// Real WebSocket + OnlineSession regression for pre-start lobby persistence/auto-reconnect:
// host alone creates → network drops (no auto tick while offline) → friend joins original code →
// host reconnects with same credential/host rights → friend refreshes into same seat (old socket replaced) →
// host starts normally → mid-round 15 s auto reconnect still works.
// Boots server/src/index.ts on a random free port (never 19246 / shared fixture ports).
// Usage: node tests/online-client.lobby-reconnect.live.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_ENTRY = path.join(ROOT, 'server', 'src', 'index.ts');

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
async function waitFor(fn, label, timeoutMs = 10000, intervalMs = 25) {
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

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

if (!fs.existsSync(SERVER_ENTRY)) {
  console.log('SKIP: server/src/index.ts is not present in this checkout');
  process.exit(0);
}

async function rawConnect(url) {
  const ws = new WebSocket(url);
  const c = { ws, messages: [] };
  ws.addEventListener('message', (ev) => {
    try {
      c.messages.push(JSON.parse(String(ev.data)));
    } catch {
      /* ignore malformed */
    }
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', () => reject(new Error('raw websocket error')), { once: true });
  });
  c.send = (msg) => ws.send(JSON.stringify(msg));
  return c;
}

function waitRaw(c, pred, label, timeoutMs = 10000) {
  return waitFor(() => c.messages.find(pred), label, timeoutMs, 10);
}

async function setupStaleLobbyRoom(wsUrl, label) {
  const host = await rawConnect(wsUrl);
  host.send({ type: 'createRoom', name: `${label}房主`, capabilities: ['lobbyReconnect'] });
  const hostWelcome = await waitRaw(host, (m) => m.type === 'welcome', `${label} host welcome`);
  const code = hostWelcome.roomId;
  const friend = await rawConnect(wsUrl);
  friend.send({ type: 'joinRoom', code, name: `${label}队友`, capabilities: ['lobbyReconnect'] });
  await waitRaw(friend, (m) => m.type === 'welcome', `${label} friend welcome`);
  await waitRaw(host, (m) => m.type === 'roomState' && m.members.length === 2, `${label} host sees friend`);
  await waitRaw(friend, (m) => m.type === 'roomState' && m.roomId === code && m.members.length === 2, `${label} friend sees room`);
  const stale = await rawConnect(wsUrl);
  stale.send({ type: 'joinRoom', code, name: `${label}离线`, capabilities: ['lobbyReconnect'] });
  const staleWelcome = await waitRaw(stale, (m) => m.type === 'welcome', `${label} stale welcome`);
  await waitRaw(host, (m) => m.type === 'roomState' && m.members.length === 3, `${label} host sees stale member`);
  await waitRaw(stale, (m) => m.type === 'roomState' && m.roomId === code && m.members.length === 3, `${label} stale sees room`);
  const staleCred = {
    v: 1,
    roomId: code,
    matchId: '',
    playerId: staleWelcome.playerId,
    reconnectToken: staleWelcome.reconnectToken,
    roundNumber: 1,
    lobby: true,
    lobbyReconnect: true,
    lobbyGraceMs: 30000,
  };
  stale.ws.close();
  await waitRaw(host, (m) => m.type === 'roomState' && m.members.some((x) => x.playerId === staleCred.playerId && x.online === false), `${label} host sees stale offline`);
  host.send({ type: 'ready', roomId: code, ready: true });
  friend.send({ type: 'ready', roomId: code, ready: true });
  await waitRaw(host, (m) => m.type === 'roomState' && m.members.filter((x) => x.online).length === 2 && m.members.filter((x) => x.online).every((x) => x.ready), `${label} online members ready`);
  host.send({ type: 'start', roomId: code });
  await waitRaw(host, (m) => m.type === 'roomState' && m.phase === 'countdown', `${label} countdown started`);
  return { host, friend, code, staleCred };
}

async function startManualClockServer() {
  const port = await freePort();
  const controlPort = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-lobby-reconnect-helper-'));
  helperDir = dir;
  const helperPath = path.join(dir, 'manual-server.mts');
  const importUrl = (rel) => pathToFileURL(path.join(ROOT, rel)).href;
  fs.writeFileSync(
    helperPath,
    `// Temporary test helper generated by tests/online-client.lobby-reconnect.live.test.mjs.
import http from 'node:http';
import { GameServer } from ${JSON.stringify(importUrl('server/src/server.ts'))};
import { ManualClock } from ${JSON.stringify(importUrl('server/src/clock.ts'))};
import { defaultTestConfig } from ${JSON.stringify(importUrl('server/src/config.ts'))};
import { buildRoundLayout } from ${JSON.stringify(importUrl('server/src/layout.ts'))};

const port = Number(process.env.MANUAL_PORT);
const controlPort = Number(process.env.MANUAL_CONTROL_PORT);
const clock = new ManualClock();
const server = new GameServer({
  config: defaultTestConfig({ port, host: '127.0.0.1', countdownMs: 3000, balanceRecordDir: null }),
  clock,
  layoutFactory: (seed: number) => buildRoundLayout(seed),
});
await server.listen(port, '127.0.0.1');
const stateOf = (code: string) => {
  const room = server.rooms.get(String(code || '').toUpperCase());
  if (!room) return { missing: true };
  return { phase: room.phase, tick: room.match?.tick ?? -1, humans: room.humans.length };
};
const send = (res: any, status: number, body: unknown) => {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
};
const readJson = (req: any) => new Promise<any>((resolve) => {
  let raw = '';
  req.on('data', (d: any) => (raw += String(d)));
  req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); } });
});
const control = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/advance') {
      const body = await readJson(req);
      const room = server.rooms.get(String(body.code || '').toUpperCase());
      if (!room) { send(res, 404, { error: 'room missing' }); return; }
      const frames = Math.max(0, Math.floor(Number(body.frames) || 0));
      if (frames > 0) {
        let left = frames;
        while (left > 0 && room.phase === 'playing' && room.match) {
          const n = Math.min(8, left);
          clock.advance(n * 50);
          left -= n;
          await new Promise((r) => setTimeout(r, 1));
        }
      } else {
        clock.advance(Math.max(0, Math.floor(Number(body.ms) || 0)));
      }
      await new Promise((r) => setTimeout(r, 5));
      send(res, 200, stateOf(room.code));
      return;
    }
    send(res, 404, { error: 'not found' });
  } catch (err: any) {
    send(res, 400, { error: String(err?.message ?? err) });
  }
});
await new Promise<void>((resolve) => control.listen(controlPort, '127.0.0.1', () => resolve()));
process.stdout.write(JSON.stringify({ ready: true, port, controlPort }) + '\\n');
const shutdown = async () => {
  try { control.close(); } catch { /* ignore */ }
  try { await server.close(); } catch { /* ignore */ }
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
`,
  );
  const proc = spawn(process.execPath, ['--import', 'tsx', helperPath], {
    cwd: path.join(ROOT, 'server'),
    env: { ...process.env, MANUAL_PORT: String(port), MANUAL_CONTROL_PORT: String(controlPort), BALANCE_RECORD_DIR: 'off' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  helperProc = proc;
  let log = '';
  proc.stdout.on('data', (d) => (log += String(d)));
  proc.stderr.on('data', (d) => (log += String(d)));
  await waitFor(async () => {
    if (proc.exitCode !== null) throw new Error(`manual server exited:\n${log}`);
    const res = await fetch(`http://127.0.0.1:${port}/healthz`);
    return res.ok;
  }, 'manual-clock server healthz', 20000);
  return {
    port,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    async advance(body) {
      const res = await fetch(`http://127.0.0.1:${controlPort}/advance`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`advance failed: ${res.status}`);
      return res.json();
    },
  };
}

let serverProc = null;
let helperProc = null;
let helperDir = null;
let vite = null;
try {
  const PORT = await freePort();
  const HEALTH = `http://127.0.0.1:${PORT}/healthz`;
  const WS_URL = `ws://127.0.0.1:${PORT}/ws`;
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
  console.log(`real server ready on random port ${PORT}`);

  vite = await createServer({
    root: ROOT, configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null },
  });
  const { OnlineSession, MemoryCredentialStore } = await vite.ssrLoadModule('/client/net/session.ts');

  const clients = [];
  function makeClient(name, colorId, store = new MemoryCredentialStore(), autoTick = true, url = WS_URL) {
    const sockets = [];
    const events = { roundStarts: [], roundEnds: [], phase: [] };
    const session = new OnlineSession({
      credentialStore: store,
      autoTick,
      transport: {
        url,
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
    const c = { name, session, sockets, events, store };
    clients.push(c);
    return c;
  }
  const rawOpen = (c) => c.sockets.at(-1)?.readyState === 1;
  const stateOf = (c) => c.session.getViewState();

  // =======================================================================
  console.log('\n[L1] host alone creates room → socket drops while offline → seat retained with host rights');
  // Host session has autoTick disabled so the test can hold it "offline" while the friend joins.
  const A = makeClient('手机房主', 'grape', new MemoryCredentialStore(), false);
  ok(A.sockets.length === 0, 'no socket before entering online lobby');
  A.session.createRoom();
  await waitFor(() => stateOf(A).phase === 'lobby' && stateOf(A).room, 'host lobby');
  const code = stateOf(A).room.code;
  const hostId = A.session.getCredential().playerId;
  const hostToken = A.session.getCredential().reconnectToken;
  const hostColor = stateOf(A).room.members.find((m) => m.isSelf).colorId;
  ok(/^[A-Z0-9]{6}$/.test(code) && stateOf(A).room.members.length === 1, 'host alone is in a real room');
  const initialCred = A.session.getCredential();
  ok(initialCred && initialCred.lobby === true && initialCred.matchId === '' && initialCred.lobbyGraceMs === 180000 && initialCred.reconnectToken === hostToken, 'host holds a 3 minute lobby credential from welcome', initialCred);

  // Drop the host socket without ticking its auto-reconnect loop.
  A.sockets.at(-1).close();
  await waitFor(() => stateOf(A).phase === 'lobby' && stateOf(A).connection === 'reconnecting', 'host enters lobby reconnect');
  ok(stateOf(A).reconnectWindowMs === 180000 && A.session.hasStoredCredential(), 'host lobby drop enters 3 minute reconnect state and keeps credential');
  ok(!rawOpen(A), 'host socket is closed while offline');

  // =======================================================================
  console.log('\n[L2] friend joins original invite code while host is offline; host stays host; no duplicate seat on reconnect');
  const B = makeClient('朋友', 'pink');
  const inviteOnlyCode = new URL(`http://example.test/?room=${code}`).searchParams.get('room');
  ok(inviteOnlyCode === code && !String(inviteOnlyCode).includes(hostToken), 'invite link carries only the six-character room code, never the host token');
  B.session.joinRoom(inviteOnlyCode);
  await waitFor(() => stateOf(B).phase === 'lobby' && stateOf(B).room, 'friend joins lobby while host offline');
  const bJoined = stateOf(B).room;
  const offlineHost = bJoined.members.find((m) => m.playerId === hostId);
  ok(bJoined.members.length === 2 && offlineHost && offlineHost.isHost === true && offlineHost.online === false && offlineHost.name === '手机房主' && offlineHost.colorId === hostColor, 'friend sees offline host seat, colour and host badge (LobbyUI offline state)', offlineHost);
  const friendSelf = bJoined.members.find((m) => m.isSelf);
  ok(friendSelf && friendSelf.isHost === false && friendSelf.online === true, 'friend joins as normal member waiting for host');
  const bCred = B.session.getCredential();
  ok(bCred && bCred.lobby === true && bCred.lobbyGraceMs === 30000 && bCred.playerId === friendSelf.playerId, 'friend holds a short-window lobby credential', bCred);

  // Host comes back online: one tick starts the real replacement WebSocket + lobby reconnect.
  A.session.tick(performance.now());
  await waitFor(() => stateOf(A).connection === 'connected' && stateOf(A).phase === 'lobby' && A.sockets.length === 2 && rawOpen(A), 'host auto reconnects into lobby');
  await waitFor(() => stateOf(B).room.members.every((m) => m.online), 'friend sees host back online');
  const aBack = stateOf(A);
  const bAfterHost = stateOf(B).room;
  const hostSelfBack = aBack.room.members.find((m) => m.isSelf);
  ok(aBack.room.members.length === 2 && hostSelfBack && hostSelfBack.isSelf && hostSelfBack.isHost && hostSelfBack.name === '手机房主' && hostSelfBack.colorId === hostColor, 'host reconnect restores same identity, name, colour and host privilege', hostSelfBack);
  ok(aBack.room.members.some((m) => m.playerId === friendSelf.playerId && m.name === '朋友'), 'host sees friend list after reconnect');
  ok(bAfterHost.members.length === 2 && bAfterHost.hostId === hostId && bAfterHost.members.find((m) => m.playerId === hostId).isHost === true, 'server kept 2 seats and original hostId (no duplicate seat)');
  ok(aBack.room.members.filter((m) => m.playerId === hostId).length === 1 && aBack.room.members.filter((m) => m.isSelf).length === 1, 'no duplicate seat for reconnecting host');
  ok(A.session.getCredential().reconnectToken === hostToken && A.session.getCredential().playerId === hostId, 'host reuses same playerId and credential');

  // =======================================================================
  console.log('\n[L3] same-tab refresh of friend restores same seat, old connection gets 4001 replaced');
  const B2 = makeClient('朋友', 'pink', B.store);
  ok(B2.session.restore(code) === true && B2.sockets.length === 1 && stateOf(B2).connection === 'reconnecting', 'refreshed friend tab restores from sessionStorage credential');
  await waitFor(() => stateOf(B2).connection === 'connected' && stateOf(B2).phase === 'lobby' && stateOf(B).phase === 'entry', 'refreshed tab takes over lobby seat');
  const b2State = stateOf(B2);
  const b2Self = b2State.room.members.find((m) => m.isSelf);
  ok(b2Self && b2Self.playerId === friendSelf.playerId && b2Self.name === '朋友' && b2Self.colorId === friendSelf.colorId && b2Self.isHost === false, 'refreshed lobby seat keeps same playerId, name and colour', b2Self);
  ok(b2State.room.members.length === 2 && b2State.room.hostId === hostId, 'room still has exactly two seats after friend refresh');
  ok(stateOf(B).error && stateOf(B).error.includes('接管') && !B.session.hasStoredCredential(), 'old friend page retires with takeover notice and cleared credential', stateOf(B).error);
  await waitFor(() => stateOf(B2).room && stateOf(A).room && stateOf(A).room.members.every((m) => m.online), 'host sees refreshed friend online');

  // =======================================================================
  console.log('\n[L4] host still starts normally → countdown → playing; mid-round 15 s reconnect does not regress');
  A.session.setReady(true);
  B2.session.setReady(true);
  await waitFor(() => stateOf(A).room.members.every((m) => m.ready) && stateOf(B2).room.members.every((m) => m.ready), 'both ready');
  A.session.startGame();
  await waitFor(() => stateOf(A).phase === 'countdown' && stateOf(B2).phase === 'countdown', 'countdown after host reconnect');
  await waitFor(() => stateOf(A).phase === 'playing' && stateOf(B2).phase === 'playing', 'playing started by reconnected host', 10000);
  const matchId = A.session.getAuthoritativeView().matchId;
  ok(matchId && matchId === B2.session.getAuthoritativeView().matchId && A.session.getAuthoritativeView().seats.length === 2, 'both clients share the same 2-seat match', { a: matchId, b: B2.session.getAuthoritativeView().matchId });
  ok(stateOf(A).room?.hostId === hostId, 'reconnected host still owns room in match');

  // Mid-round drop + automatic 15 s reconnect on refreshed friend.
  const tickBefore = B2.session.getAuthoritativeView().tick;
  B2.sockets.at(-1).close();
  await waitFor(() => stateOf(B2).phase === 'playing' && stateOf(B2).connection === 'reconnecting', 'mid-round drop enters reconnect');
  ok(stateOf(B2).reconnectWindowMs === 15000, 'mid-round reconnect window remains 15 s');
  await waitFor(() => stateOf(B2).phase === 'playing' && stateOf(B2).connection === 'connected' && B2.session.getAuthoritativeView().tick > tickBefore + 1, 'mid-round auto reconnect restores same round', 10000);
  ok(B2.session.getAuthoritativeView().matchId === matchId && B2.session.getAuthoritativeView().you.playerId === friendSelf.playerId, 'mid-round reconnect keeps same match and seat');

  // Cleanup through active leave.
  A.session.leaveRoom();
  B2.session.leaveRoom();
  await waitFor(() => stateOf(A).phase === 'entry' && stateOf(B2).phase === 'entry', 'both left');
  ok(!A.session.hasStoredCredential() && !B2.session.hasStoredCredential(), 'active leave releases lobby/round credentials');

  // =======================================================================
  console.log('\n[L5] stale lobby credential restores into already playing room → immediate terminal stop, credential cleared, accurate Chinese reason');
  const started = await setupStaleLobbyRoom(WS_URL, '开局');
  await waitRaw(started.host, (m) => m.type === 'full', 'playing room host full', 15000);
  await waitRaw(started.friend, (m) => m.type === 'full', 'playing room friend full', 15000);
  const startedStore = new MemoryCredentialStore();
  startedStore.save(started.staleCred);
  const S = makeClient('离线客人', 'coral', startedStore);
  ok(S.session.restore(started.code) === true && S.sockets.length === 1, 'playing-room stale lobby restore opens one reconnect socket');
  await waitFor(() => stateOf(S).phase === 'entry' && stateOf(S).connection === 'idle' && stateOf(S).error, 'playing-room terminal error returns to entry');
  ok(stateOf(S).error === '对局已开始，原大厅席位已释放，请重新加入', 'playing-room terminal error shows accurate Chinese reason', stateOf(S).error);
  ok(!S.session.hasStoredCredential() && startedStore.load() === null, 'playing-room terminal error clears stored lobby credential');
  const playingSocketsAfter = S.sockets.length;
  await sleep(900);
  ok(S.sockets.length === playingSocketsAfter && !rawOpen(S), 'playing-room terminal error stops reconnect retries immediately');
  started.host.ws.close();
  started.friend.ws.close();

  // =======================================================================
  console.log('\n[L6] stale lobby credential restores into ended room (real WS + ManualClock) → immediate terminal stop, credential cleared, accurate Chinese reason');
  const manual = await startManualClockServer();
  const ended = await setupStaleLobbyRoom(manual.wsUrl, '终局');
  const startedState = await manual.advance({ code: ended.code, ms: 3000 });
  ok(startedState.phase === 'playing', 'manual-clock room starts playing after countdown', startedState);
  const endedState = await manual.advance({ code: ended.code, frames: 2400 });
  ok(endedState.phase === 'ended' && endedState.tick === 2399, 'manual-clock room reaches ended phase at tick 2399', endedState);
  const endedHealth = await (await fetch(`http://127.0.0.1:${manual.port}/healthz`)).json();
  ok(endedHealth.roomsByPhase?.ended === 1, 'real server healthz reports ended room', endedHealth);
  const endedStore = new MemoryCredentialStore();
  endedStore.save(ended.staleCred);
  const E = makeClient('离线客人', 'coral', endedStore, true, manual.wsUrl);
  ok(E.session.restore(ended.code) === true && E.sockets.length === 1, 'ended-room stale lobby restore opens one reconnect socket');
  await waitFor(() => stateOf(E).phase === 'entry' && stateOf(E).connection === 'idle' && stateOf(E).error, 'ended-room terminal error returns to entry');
  ok(stateOf(E).error === '对局已结束，原大厅席位已释放，请重新加入', 'ended-room terminal error shows accurate Chinese reason', stateOf(E).error);
  ok(!E.session.hasStoredCredential() && endedStore.load() === null, 'ended-room terminal error clears stored lobby credential');
  const endedSocketsAfter = E.sockets.length;
  await sleep(900);
  ok(E.sockets.length === endedSocketsAfter && !rawOpen(E), 'ended-room terminal error stops reconnect retries immediately');
  ended.host.ws.close();
  ended.friend.ws.close();

  console.log(`\nLOBBY RECONNECT LIVE PASS — ${passed} checks`);
} catch (err) {
  console.error('\nLOBBY RECONNECT LIVE FAIL');
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
} finally {
  try {
    if (vite) await vite.close();
  } catch {
    /* ignore */
  }
  if (serverProc && serverProc.exitCode === null) {
    serverProc.kill('SIGTERM');
    await sleep(250);
    if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
  }
  if (helperProc && helperProc.exitCode === null) {
    helperProc.kill('SIGTERM');
    await sleep(250);
    if (helperProc.exitCode === null) helperProc.kill('SIGKILL');
  }
  try {
    if (helperDir) fs.rmSync(helperDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
