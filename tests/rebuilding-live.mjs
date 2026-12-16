// Live acceptance for the rebuilt-city renewal system and the two rebuilt building views.
//
// Covers:
//  1. Single-player real Simulation + real GameRenderer driven only by real keyboard input:
//     original house visible -> swallowed by normal movement -> player leaves to a safe spot ->
//     existing rebuild system activates `renewal_terrace` remotely -> player walks back ->
//     new building visible and swallowed again. Controlled setup is limited to neutralising AI,
//     clearing pickups for the test route, and choosing the starting position/size/seed.
//  2. Authoritative Match + real multiplayer server + production OnlineSession/LobbyUI + real
//     renderer. The authoritative Match runs on a ManualClock and seats are placed/sized by the
//     test (clearly controlled branch-coverage state) so the real RebuildingSystem can be
//     observed through real full/delta WebSocket traffic, page reload reconnect (full) and
//     multiplayer multi-cycle same-lot reactivation. Also probes occlusion and minimap for
//     both `renewal_terrace` and `renewal_tower`.
//  3. Opening performance: real GameRenderer.loadRound with/without pre-placed inactive rebuild
//     definitions on the same seed/layout/state (time, geometry/material bytes, draw calls, heap).
//
// Every screenshot, event log and JSON report is written to a unique temporary directory.
// Production files are never modified. Nothing is staged or committed.
//
// Usage: node tests/rebuilding-live.mjs
// Optional env: REBUILD_LIVE_OUT=<dir> CHROME_PATH=<path>
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const OUT = path.resolve(process.env.REBUILD_LIVE_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'black-hole-rebuild-live-')));
fs.mkdirSync(OUT, { recursive: true });
const SEED = 20261216;
const RNG_SEED = 123456;
const DT = 1 / 60;
const CAMERA_AZIMUTH = 0.72;
const UP = { x: -Math.sin(CAMERA_AZIMUTH), z: -Math.cos(CAMERA_AZIMUTH) };
const RIGHT = { x: Math.cos(CAMERA_AZIMUTH), z: -Math.sin(CAMERA_AZIMUTH) };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
function ok(cond, message, detail) {
  if (!cond) {
    const extra = detail === undefined ? '' : `\n  detail: ${typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2)}`;
    throw new Error(`ASSERT FAILED: ${message}${extra}`);
  }
  passed += 1;
  console.log(`  ✓ ${message}`);
}
async function waitFor(fn, label, timeoutMs = 12000, intervalMs = 40) {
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

const procs = [];
function spawnProc(cmd, args, opts) {
  const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
  let log = '';
  p.stdout.on('data', (d) => (log += String(d)));
  p.stderr.on('data', (d) => (log += String(d)));
  p.getLog = () => log;
  procs.push(p);
  return p;
}
function stopProcs() {
  for (const p of procs) {
    try {
      p.kill('SIGTERM');
    } catch {
      /* ignore */
    }
  }
}

const evidence = {
  startedAt: new Date().toISOString(),
  outDir: OUT,
  seed: SEED,
  rngSeed: RNG_SEED,
  gitHead: null,
  productionFilesModified: false,
  controlledSetup: {},
  singlePlayer: {},
  online: {},
  performance: {},
  screenshots: [],
  limitations: [],
};
function saveEvidence() {
  evidence.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(OUT, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`);
}
async function shot(page, name) {
  const file = path.join(OUT, name);
  await page.screenshot({ path: file });
  evidence.screenshots.push(file);
  return file;
}

let browser = null;
let vite = null;
let helper = null;
try {
  try {
    const { execFileSync } = await import('node:child_process');
    evidence.gitHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {
    /* ignore */
  }
  if (!fs.existsSync(CHROME)) {
    console.log('SKIP: Chrome not available at CHROME_PATH');
    process.exit(0);
  }

  // ---------------------------------------------------------------------
  // Temporary online server (real GameServer + authoritative Match + ManualClock)
  // ---------------------------------------------------------------------
  const SERVER_PORT = await freePort();
  const CONTROL_PORT = await freePort();
  const VITE_PORT = await freePort();
  const BASE = `http://127.0.0.1:${VITE_PORT}`;
  const HEALTH = `http://127.0.0.1:${SERVER_PORT}/healthz`;
  const CONTROL = `http://127.0.0.1:${CONTROL_PORT}`;
  const HELPER = path.join(OUT, 'online-server.mts');
  const importUrl = (rel) => pathToFileURL(path.join(ROOT, rel)).href;
  fs.writeFileSync(HELPER, `// Temporary acceptance helper (generated by tests/rebuilding-live.mjs).
import http from 'node:http';
import { GameServer } from ${JSON.stringify(importUrl('server/src/server.ts'))};
import { ManualClock } from ${JSON.stringify(importUrl('server/src/clock.ts'))};
import { defaultTestConfig } from ${JSON.stringify(importUrl('server/src/config.ts'))};
import { buildRoundLayout } from ${JSON.stringify(importUrl('server/src/layout.ts'))};

const SERVER_PORT = Number(process.env.REBUILD_SERVER_PORT);
const CONTROL_PORT = Number(process.env.REBUILD_CONTROL_PORT);
const TARGET_SEED = ${SEED};
const FIXED_RANDOM = () => (TARGET_SEED + 0.5) / 0x100000000;
const clock = new ManualClock();
const server = new GameServer({
  config: defaultTestConfig({ port: SERVER_PORT, host: '127.0.0.1', countdownMs: 3000, distDir: ${JSON.stringify(path.join(ROOT, 'dist'))} }),
  clock,
  random: FIXED_RANDOM,
  layoutFactory: (seed: number) => buildRoundLayout(seed),
});
await server.listen(SERVER_PORT, '127.0.0.1');
server.httpServer.on('request', () => {});

const scenarioCache = new Map<string, any>();
const logs = new Map<string, { tracked: Set<string>; entries: any[] }>();

function getRoom(code: string) {
  const room = server.getRoom(code);
  if (!room || !room.match) throw new Error('room or match missing: ' + code);
  return room;
}

function distToSegment(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const l2 = dx * dx + dz * dz || 1;
  let t = ((px - ax) * dx + (pz - az) * dz) / l2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + dx * t), pz - (az + dz * t));
}

function buildScenario(room: any) {
  if (scenarioCache.has(room.code)) return scenarioCache.get(room.code);
  const layout = room.match.layout;
  const defs = layout.entities;
  const byId: Record<string, any> = Object.fromEntries(defs.map((d: any) => [d.id, d]));
  const staticBuildings = defs.filter((d: any) => !d.id.startsWith('rebuild_') && ['house', 'building', 'tall', 'landmark'].includes(d.kind));
  const clearance = (x: number, z: number, ignoreId?: string) => {
    let best = Infinity;
    for (const b of staticBuildings) {
      if (b.id === ignoreId) continue;
      best = Math.min(best, Math.hypot(x - b.x, z - b.z) - 0.3 * Math.max(b.w ?? 4, b.d ?? 4));
    }
    return best;
  };
  const pickSource = (kind: string, variant: string) => {
    const cands = defs.filter((d: any) => d.kind === kind && !d.id.startsWith('rebuild_') && byId['rebuild_' + d.id]?.variant === variant);
    cands.sort((a: any, b: any) => {
      const ca = clearance(a.x, a.z, a.id);
      const cb = clearance(b.x, b.z, b.id);
      if (Math.abs(cb - ca) > 0.01) return cb - ca;
      return a.id.localeCompare(b.id);
    });
    if (!cands.length) throw new Error('no source for ' + kind + '/' + variant);
    return cands[0];
  };
  const terraceSource = pickSource('house', 'renewal_terrace');
  const towerSource = pickSource('tall', 'renewal_tower');
  const terraceRebuild = byId['rebuild_' + terraceSource.id];
  const towerRebuild = byId['rebuild_' + towerSource.id];
  const bounds = layout.bounds;

  const lotViewSpot = (lot: any) => {
    let best: any = null;
    for (let r = 7; r <= 11; r += 0.5) {
      for (let k = 0; k < 16; k++) {
        const a = (k / 16) * Math.PI * 2;
        const x = +(lot.x + Math.cos(a) * r).toFixed(3);
        const z = +(lot.z + Math.sin(a) * r).toFixed(3);
        if (x < bounds.minX + 3 || x > bounds.maxX - 3 || z < bounds.minZ + 3 || z > bounds.maxZ - 3) continue;
        let c = clearance(x, z, lot.id);
        let minPickup = Infinity;
        for (const p of layout.pickups) minPickup = Math.min(minPickup, Math.hypot(p.x - x, p.z - z));
        if (minPickup < 2.5) continue;
        // avoid view spots too close to other rebuilt lots' footprints
        const score = c - Math.abs(r - 8) * 0.4;
        if (!best || score > best.score) best = { x, z, r, clearance: +c.toFixed(2), score };
      }
    }
    if (!best) throw new Error('no view spot for ' + lot.id);
    return { x: best.x, z: best.z };
  };
  const farEnough = (x: number, z: number) => {
    const dT = Math.hypot(x - terraceSource.x, z - terraceSource.z);
    const dW = Math.hypot(x - towerSource.x, z - towerSource.z);
    return Math.min(dT, dW);
  };
  const findWaitSpots = () => {
    const out: any[] = [];
    for (const minFar of [27, 25, 24.5]) {
      for (let x = bounds.minX + 5; x <= bounds.maxX - 5; x += 1.5) {
        for (let z = bounds.minZ + 5; z <= bounds.maxZ - 5; z += 1.5) {
          if (farEnough(x, z) < minFar) continue;
          if (clearance(x, z) < 8.5) continue;
          let minPickup = Infinity;
          for (const p of layout.pickups) minPickup = Math.min(minPickup, Math.hypot(p.x - x, p.z - z));
          if (minPickup < 4) continue;
          if (out.some((o) => Math.hypot(o.x - x, o.z - z) < 6)) continue;
          out.push({ x: +x.toFixed(2), z: +z.toFixed(2), distTerrace: +Math.hypot(x - terraceSource.x, z - terraceSource.z).toFixed(2), distTower: +Math.hypot(x - towerSource.x, z - towerSource.z).toFixed(2) });
          if (out.length >= 2) return out;
        }
      }
    }
    throw new Error('not enough safe wait spots');
  };
  const waits = findWaitSpots();
  const scenario = {
    matchId: room.match.matchId,
    seed: layout.mapSeed,
    terrace: {
      sourceId: terraceSource.id, rebuildId: terraceRebuild.id,
      sourceDef: terraceSource, rebuildDef: terraceRebuild,
      lot: { x: terraceRebuild.x, z: terraceRebuild.z },
      viewSpot: lotViewSpot(terraceRebuild),
      footprint: { w: terraceRebuild.w, d: terraceRebuild.d },
    },
    tower: {
      sourceId: towerSource.id, rebuildId: towerRebuild.id,
      sourceDef: towerSource, rebuildDef: towerRebuild,
      lot: { x: towerRebuild.x, z: towerRebuild.z },
      viewSpot: lotViewSpot(towerRebuild),
      footprint: { w: towerRebuild.w, d: towerRebuild.d },
    },
    waitHost: waits[0],
    waitGuest: waits[1],
    counts: { entities: defs.length, rebuildDefs: defs.filter((d: any) => d.id.startsWith('rebuild_')).length, staticBuildings: staticBuildings.length },
  };
  scenarioCache.set(room.code, scenario);
  return scenario;
}

function ensureHook(room: any, scenario: any) {
  const match = room.match;
  if (match.__rebuildLiveHook) return;
  match.__rebuildLiveHook = true;
  const tracked = new Set<string>([scenario.terrace.sourceId, scenario.terrace.rebuildId, scenario.tower.sourceId, scenario.tower.rebuildId]);
  const entry = { tracked, entries: [] as any[] };
  logs.set(match.matchId, entry);
  const orig = match.stepFrame.bind(match);
  match.stepFrame = (f: number, inputs: any) => {
    const out = orig(f, inputs);
    const item: any = { f, now: +(f * 0.05).toFixed(3), eats: [], changed: [] };
    for (const e of out.events) {
      if (e.type === 'eat' && (tracked.has(e.entityId) || e.entityId.startsWith('rebuild_') || ['house', 'building', 'tall'].includes(e.kind))) {
        item.eats.push({ holeId: e.holeId, entityId: e.entityId, kind: e.kind, variant: e.variant, points: e.points, basePoints: e.basePoints });
      }
    }
    for (const e of out.changedEntities) {
      if (tracked.has(e.id) || e.id.startsWith('rebuild_')) item.changed.push({ id: e.id, active: e.active, x: e.x, z: e.z });
    }
    if (item.eats.length || item.changed.length) entry.entries.push(item);
    return out;
  };
}

function stateOf(room: any) {
  const match = room.match;
  const scenario = scenarioCache.get(room.code);
  const ids = scenario ? [scenario.terrace.sourceId, scenario.terrace.rebuildId, scenario.tower.sourceId, scenario.tower.rebuildId] : [];
  const entities: any = {};
  for (const id of ids) {
    const st = match.entities[id];
    entities[id] = st ? { active: st.active, x: st.x, z: st.z } : null;
  }
  return {
    phase: room.phase, code: room.code, matchId: match.matchId, seed: match.layout.mapSeed,
    tick: match.tick, now: +(Math.max(0, match.tick) * 0.05).toFixed(3),
    stats: match.getRebuildStats(), entities,
    seats: match.seats.map((s: any) => ({ index: s.index, playerId: s.playerId, name: s.name, isHuman: s.isHuman, aiControlled: s.aiControlled, alive: s.alive, x: s.x, z: s.z, r: s.r, score: s.score, shieldUntil: s.shieldUntil })),
    hooked: Boolean(match.__rebuildLiveHook),
  };
}

function readJson(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

const control = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const send = (code: number, data: any) => {
    const body = JSON.stringify(data);
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  };
  try {
    if (url.pathname === '/state') {
      const room = getRoom(url.searchParams.get('code') || '');
      send(200, stateOf(room));
    } else if (url.pathname === '/scenario') {
      const room = getRoom(url.searchParams.get('code') || '');
      send(200, buildScenario(room));
    } else if (url.pathname === '/hook') {
      const room = getRoom(url.searchParams.get('code') || '');
      const scenario = buildScenario(room);
      ensureHook(room, scenario);
      send(200, { ok: true });
    } else if (url.pathname === '/log') {
      const room = getRoom(url.searchParams.get('code') || '');
      const log = logs.get(room.match.matchId);
      send(200, { entries: log ? log.entries : [], stats: room.match.getRebuildStats() });
    } else if (url.pathname === '/advanceMs' && req.method === 'POST') {
      const body = await readJson(req);
      clock.advance(Number(body.ms) || 0);
      const room = getRoom(body.code);
      send(200, stateOf(room));
    } else if (url.pathname === '/advance' && req.method === 'POST') {
      const body = await readJson(req);
      const room = getRoom(body.code);
      let left = Math.max(0, Math.floor(Number(body.frames) || 0));
      while (left > 0 && room.phase === 'playing' && room.match) {
        const n = Math.min(4, left);
        clock.advance(n * 50);
        left -= n;
        await new Promise((r) => setTimeout(r, 1));
      }
      send(200, stateOf(room));
    } else if (url.pathname === '/advanceUntil' && req.method === 'POST') {
      const body = await readJson(req);
      const room = getRoom(body.code);
      const wantActive = body.active !== false;
      const maxFrames = Math.min(2400, Math.max(1, Math.floor(Number(body.maxFrames) || 900)));
      let advanced = 0;
      while (advanced < maxFrames && room.phase === 'playing' && room.match) {
        const st = room.match.entities[body.id];
        if (st && Boolean(st.active) === wantActive) break;
        const n = Math.min(2, maxFrames - advanced);
        clock.advance(n * 50);
        advanced += n;
        await new Promise((r) => setTimeout(r, 1));
      }
      send(200, { ...stateOf(room), advanced, reached: Boolean(room.match?.entities[body.id] && Boolean(room.match.entities[body.id].active) === wantActive) });
    } else if (url.pathname === '/placeSeat' && req.method === 'POST') {
      const body = await readJson(req);
      const room = getRoom(body.code);
      const seat = room.match.seats.find((s: any) => s.playerId === body.playerId);
      if (!seat) throw new Error('seat missing: ' + body.playerId);
      seat.x = Number(body.x);
      seat.z = Number(body.z);
      seat.vx = 0;
      seat.vz = 0;
      if (body.r !== undefined) seat.r = Number(body.r);
      seat.alive = body.alive !== false;
      seat.shieldUntil = body.shieldUntil !== undefined ? Number(body.shieldUntil) : 1e9;
      seat.respawnAt = 0;
      seat.combo = 0;
      seat.comboUntil = 0;
      seat.boostUntil = 0;
      seat.doubleUntil = 0;
      seat.magnetUntil = 0;
      if (body.score !== undefined) seat.score = Number(body.score);
      send(200, stateOf(room));
    } else {
      send(404, { error: 'not found' });
    }
  } catch (err: any) {
    send(400, { error: String(err?.message ?? err) });
  }
});
await new Promise<void>((resolve) => control.listen(CONTROL_PORT, '127.0.0.1', () => resolve()));
process.stdout.write(JSON.stringify({ ready: true, serverPort: SERVER_PORT, controlPort: CONTROL_PORT }) + '\\n');
const shutdown = async () => {
  try { control.close(); } catch { /* ignore */ }
  try { await server.close(); } catch { /* ignore */ }
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
process.on('uncaughtException', (e) => { console.error(e); process.exit(1); });
`);
  helper = spawnProc(process.execPath, ['--import', 'tsx', HELPER], {
    cwd: path.join(ROOT, 'server'),
    env: { ...process.env, REBUILD_SERVER_PORT: String(SERVER_PORT), REBUILD_CONTROL_PORT: String(CONTROL_PORT) },
  });
  await waitFor(async () => {
    if (helper.exitCode !== null) throw new Error(`temporary helper exited early:\n${helper.getLog()}`);
    return helper.getLog().includes('"ready":true');
  }, 'temporary authoritative server helper', 25000, 80);
  await waitFor(async () => {
    try {
      const res = await fetch(HEALTH);
      return res.ok;
    } catch {
      return false;
    }
  }, 'helper /healthz', 15000, 80);
  console.log(`authoritative helper server :${SERVER_PORT} (control :${CONTROL_PORT})`);

  // Programmatic Vite without file watching: other agents edit this workspace concurrently and
  // must never trigger HMR/reloads in the middle of a live acceptance sequence.
  vite = await createServer({
    root: ROOT,
    configFile: false,
    logLevel: 'silent',
    server: {
      host: '127.0.0.1',
      port: VITE_PORT,
      strictPort: true,
      hmr: false,
      watch: null,
      proxy: {
        '/ws': { target: `ws://127.0.0.1:${SERVER_PORT}`, ws: true, changeOrigin: true },
      },
    },
  });
  await vite.listen();
  await waitFor(async () => {
    try {
      return (await fetch(BASE + '/')).ok;
    } catch {
      return false;
    }
  }, 'temporary vite server', 30000, 120);
  console.log(`vite dev/proxy :${VITE_PORT} -> ws://127.0.0.1:${SERVER_PORT}`);

  browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--ignore-gpu-blocklist', '--enable-webgl', '--enable-unsafe-swiftshader', '--disable-gpu-sandbox', '--mute-audio', '--enable-precise-memory-info'],
  });

  // Shared in-page helpers (real renderer view/minimap/WS observation only).
  const OBSERVER_FN = `(() => {
    function viewInfo(g, id) {
      const r = g.renderer;
      const v = r.views.get(id);
      const rt = r.entityRuntime.get(id);
      const occluderIdx = r.occluderBoxes.some((b) => b.id === id);
      const sceneGroupPresent = r.objectsLayer.children.some((c) => c.name === 'entity:' + id);
      if (!v) {
        return {
          exists: false, id, listed: false, runtimeExists: Boolean(rt), simActive: Boolean(rt?.simActive),
          occluderBox: occluderIdx, sceneGroupPresent, groupVisible: false, sinking: Boolean(rt?.sink),
        };
      }
      const isGhost = (m) => Boolean(m && m.transparent === true && m.opacity === 0.17 && m.vertexColors === true && m.depthWrite === false);
      const seenGeos = new Set();
      const seenBuffers = new Set();
      let meshes = 0, ghostMeshes = 0, originalMeshes = 0, originalVisible = 0, ghostVisible = 0, tris = 0, bytes = 0;
      v.group.traverse((o) => {
        if (!o.isMesh) return;
        meshes += 1;
        const geo = o.geometry;
        if (geo && !seenGeos.has(geo)) {
          seenGeos.add(geo);
          const idx = geo.index;
          const pos = geo.attributes.position;
          if (pos) tris += Math.floor((idx ? idx.count : pos.count) / 3);
          for (const key of Object.keys(geo.attributes)) {
            const buf = geo.attributes[key].array.buffer;
            if (buf && !seenBuffers.has(buf)) { seenBuffers.add(buf); bytes += buf.byteLength; }
          }
          if (idx) {
            const buf = idx.array.buffer;
            if (buf && !seenBuffers.has(buf)) { seenBuffers.add(buf); bytes += buf.byteLength; }
          }
        }
        if (isGhost(o.material)) { ghostMeshes += 1; if (o.visible) ghostVisible += 1; }
        else { originalMeshes += 1; if (o.visible) originalVisible += 1; }
      });
      return {
        exists: true, id, listed: true, runtimeExists: Boolean(rt), defKind: v.def?.kind ?? null, variant: v.def?.variant ?? null,
        groupVisible: v.group.visible, occluded: Boolean(v.occluded), occluder: Boolean(v.occluder), occluderBox: occluderIdx,
        sceneGroupPresent, simActive: Boolean(rt?.simActive), sinking: Boolean(rt?.sink),
        x: +v.group.position.x.toFixed(3), z: +v.group.position.z.toFixed(3),
        meshes, ghostMeshes, ghostVisible, originalMeshes, originalVisible, tris, bytes,
        geometryCount: seenGeos.size, uniqueBufferCount: seenBuffers.size, groupUuid: v.group.uuid,
        untilForId: r.occludedUntil.get(id) ?? null, objectsChildren: r.objectsLayer.children.length,
      };
    }
    function minimapSample(g, wx, wz) {
      const mm = g.minimap;
      const snap = mm.getDebugSnapshot();
      const st = mm.getStats();
      const proj = snap.projection;
      if (!proj) return { projection: null, stats: st };
      const canvas = document.querySelector('#mini-map canvas');
      let px = null;
      if (canvas) {
        const ctx = canvas.getContext('2d');
        const cssX = proj.ox + proj.ax * wx + proj.bx * wz;
        const cssY = proj.oy + proj.ay * wx + proj.by * wz;
        const x = Math.round(cssX * snap.dpr);
        const y = Math.round(cssY * snap.dpr);
        let r = 0, gcol = 0, b = 0, n = 0;
        for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 2; dy++) {
          const xx = x + dx, yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= canvas.width || yy >= canvas.height) continue;
          const d = ctx.getImageData(xx, yy, 1, 1).data;
          r += d[0]; gcol += d[1]; b += d[2]; n += 1;
        }
        if (n) px = { x, y, r: +(r / n).toFixed(1), g: +(gcol / n).toFixed(1), b: +(b / n).toFixed(1), warm: +((r + gcol * 0.5 - b * 0.6) / n).toFixed(1) };
      }
      return {
        projection: { ox: proj.ox, oy: proj.oy, ax: proj.ax, bx: proj.bx, ay: proj.ay, by: proj.by },
        pixel: px,
        stats: {
          visible: st.visible, framesDrawn: st.framesDrawn, heatUpdates: st.heatUpdates, heatResourceCount: st.heatResourceCount,
          heatMax: st.heatMax, heatHasData: st.heatHasData, auditTotal: st.auditTotal, auditCounted: st.auditCounted,
          auditInactive: st.auditInactive, auditOversize: st.auditOversize, auditDormant: st.auditDormant,
          roundId: st.roundId, size: st.size, baseReady: st.baseReady,
        },
      };
    }
    window.__rebuildObs = { viewInfo, minimapSample };
  })()`;

  // =====================================================================
  // 1. Single-player live scene with real keyboard input
  // =====================================================================
  console.log('\n[S] single-player real Simulation + real renderer + real keyboard movement');
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
    await ctx.addInitScript(() => {
      window.__rebuildWsLog = { fulls: [], deltas: [], others: 0 };
    });
    const page = await ctx.newPage();
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error') pageErrors.push(`console: ${m.text()}`); });
    await page.goto(`${BASE}/?quality=high`, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__game?.appPhase === 'menu', null, { timeout: 20000 });
    await page.evaluate(() => document.fonts.ready);
    await page.evaluate(() => {
      window.__keyLog = [];
      window.addEventListener('keydown', (e) => {
        if (['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) {
          window.__keyLog.push({ t: +performance.now().toFixed(1), type: 'down', code: e.code });
        }
      }, true);
      window.addEventListener('keyup', (e) => {
        if (['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) {
          window.__keyLog.push({ t: +performance.now().toFixed(1), type: 'up', code: e.code });
        }
      }, true);
      const g = window.__game;
      window.__simEvents = [];
      const origStep = g.sim.step.bind(g.sim);
      g.sim.step = (dt, cmds) => {
        const evs = origStep(dt, cmds);
        for (const e of evs) {
          if (window.__simEvents.length < 4000) window.__simEvents.push({ t: +g.sim.state.now.toFixed(3), ...e });
        }
        return evs;
      };
    });
    await page.evaluate(({ seed, rng }) => {
      const g = window.__game;
      g.debug.startWithSeed('race', seed, rng);
      const holes = g.sim.state.holes;
      for (const h of holes) {
        if (!h.isHuman) g.debug.setHole(h.id, { alive: false, respawnAt: 9999, vx: 0, vz: 0 });
      }
      for (const p of Object.values(g.sim.state.pickups)) {
        p.active = false;
        p.respawnAt = Infinity;
      }
    }, { seed: SEED, rng: RNG_SEED });
    await page.evaluate(OBSERVER_FN);
    await sleep(120);

    // Plan a route in the real generated layout: clear approach start, target house, open wait spot.
    const plan = await page.evaluate(() => {
      const g = window.__game;
      const L = g.sim.layout;
      const defs = L.entities;
      const byId = Object.fromEntries(defs.map((d) => [d.id, d]));
      const stat = defs.filter((d) => !d.id.startsWith('rebuild_') && ['house', 'building', 'tall', 'landmark'].includes(d.kind));
      const bounds = { minX: -78, maxX: 76, minZ: -65, maxZ: 65 };
      const segDist = (px, pz, ax, az, bx, bz) => {
        const dx = bx - ax, dz = bz - az;
        const l2 = dx * dx + dz * dz || 1;
        let t = ((px - ax) * dx + (pz - az) * dz) / l2;
        t = Math.max(0, Math.min(1, t));
        return Math.hypot(px - (ax + dx * t), pz - (az + dz * t));
      };
      const clearance = (x, z, ignoreId, ax, az, bx, bz) => {
        let best = Infinity;
        for (const b of stat) {
          if (b.id === ignoreId) continue;
          const d = ax === undefined ? Math.hypot(x - b.x, z - b.z) : segDist(b.x, b.z, ax, az, bx, bz);
          best = Math.min(best, d - 0.3 * Math.max(b.w ?? 4, b.d ?? 4));
        }
        return best;
      };
      let best = null;
      for (const h of defs) {
        if (h.kind !== 'house' || h.id.startsWith('rebuild_')) continue;
        const rb = L.entityMap['rebuild_' + h.id] || byId['rebuild_' + h.id];
        if (!rb || rb.variant !== 'renewal_terrace') continue;
        const startR = Math.max(2.5, Math.min(4.2, rb.size + 0.25));
        for (let wx = bounds.minX + 5; wx <= bounds.maxX - 5; wx += 1.5) {
          for (let wz = bounds.minZ + 5; wz <= bounds.maxZ - 5; wz += 1.5) {
            const wd = Math.hypot(wx - h.x, wz - h.z);
            if (wd < 18 || wd > 30) continue;
            const wClear = clearance(wx, wz, h.id);
            if (wClear < 7.5) continue;
            const ux = (h.x - wx) / wd, uz = (h.z - wz) / wd;
            const sx = h.x + ux * 5.2, sz = h.z + uz * 5.2;
            if (sx < bounds.minX + 3 || sx > bounds.maxX - 3 || sz < bounds.minZ + 3 || sz > bounds.maxZ - 3) continue;
            const pathClear = clearance(0, 0, h.id, sx, sz, h.x, h.z);
            const backClear = clearance(0, 0, h.id, h.x, h.z, wx, wz);
            if (pathClear < 7 || backClear < 7) continue;
            const score = Math.min(wClear, pathClear, backClear);
            if (!best || score > best.score) {
              best = {
                sourceId: h.id, rebuildId: rb.id,
                sourceDef: { id: h.id, kind: h.kind, x: h.x, z: h.z, size: h.size, w: h.w, d: h.d },
                rebuildDef: { id: rb.id, kind: rb.kind, variant: rb.variant, x: rb.x, z: rb.z, size: rb.size, h: rb.h, score: rb.score },
                start: { x: +sx.toFixed(2), z: +sz.toFixed(2), r: +startR.toFixed(2) },
                wait: { x: +wx.toFixed(2), z: +wz.toFixed(2) },
                clearance: +score.toFixed(2), waitDist: +wd.toFixed(2), pathClear: +pathClear.toFixed(2), backClear: +backClear.toFixed(2),
              };
            }
          }
        }
      }
      if (!best) throw new Error('no single-player route candidate');
      g.debug.setPlayer(best.start.x, best.start.z, best.start.r);
      return best;
    });
    evidence.controlledSetup.singlePlayer = {
      note: 'Real Simulation, real renderer, real keyboard input. Controlled setup only: AI holes neutralised, pickups cleared, chosen seed + starting position/radius. Starting position is 5.2 units from the chosen house; the whole eat -> leave -> remote activation -> return -> eat sequence is normal keyboard movement.',
      seed: SEED, rngSeed: RNG_SEED,
      aiNeutralised: true, pickupsCleared: true,
      start: plan.start, aiHoles: 'alive=false respawnAt=9999', targetSource: plan.sourceDef, targetRebuild: plan.rebuildDef,
      route: plan,
    };
    await sleep(200);
    const pre = await page.evaluate(({ sourceId, rebuildId, rebuild }) => {
      const g = window.__game;
      return {
        sourceActive: g.sim.state.entities[sourceId].active,
        rebuildActive: g.sim.state.entities[rebuildId].active,
        viewSource: window.__rebuildObs.viewInfo(g, sourceId),
        viewRebuild: window.__rebuildObs.viewInfo(g, rebuildId),
        player: (() => { const p = g.sim.state.holes.find((h) => h.isHuman); return { x: +p.x.toFixed(3), z: +p.z.toFixed(3), r: +p.r.toFixed(3) }; })(),
        minimapAtLot: window.__rebuildObs.minimapSample(g, rebuild.x, rebuild.z),
      };
    }, { sourceId: plan.sourceId, rebuildId: plan.rebuildId, rebuild: plan.rebuildDef });
    ok(pre.sourceActive && !pre.rebuildActive, 'S1 original house starts active; its renewal_terrace definition starts inactive');
    ok(pre.viewSource.exists && pre.viewSource.groupVisible && !pre.viewRebuild.exists && pre.viewRebuild.runtimeExists && pre.viewRebuild.occluderBox && !pre.viewRebuild.sceneGroupPresent, 'S1 real renderer shows the original building and leaves the inactive replacement unmodelled (runtime + occluder only, no view/scene group)', { source: pre.viewSource, rebuild: pre.viewRebuild });
    await shot(page, 'single-01-original-visible.png');
    const baseline = { pre };

    // Real keyboard steering helper: only keydown/keyup + reading Simulation state.
    const KEY_DIRS = [];
    for (const sx of [-1, 0, 1]) {
      for (const sy of [-1, 0, 1]) {
        if (sx === 0 && sy === 0) continue;
        let wx = RIGHT.x * sx + UP.x * sy, wz = RIGHT.z * sx + UP.z * sy;
        const l = Math.hypot(wx, wz); wx /= l; wz /= l;
        const keys = [];
        if (sx < 0) keys.push('KeyA');
        if (sx > 0) keys.push('KeyD');
        if (sy > 0) keys.push('KeyW');
        if (sy < 0) keys.push('KeyS');
        KEY_DIRS.push({ keys, x: wx, z: wz });
      }
    }
    let heldKeys = [];
    const setKeys = async (keys) => {
      const toRelease = heldKeys.filter((k) => !keys.includes(k));
      const toPress = keys.filter((k) => !heldKeys.includes(k));
      for (const k of toRelease) await page.keyboard.up(k).catch(() => {});
      for (const k of toPress) await page.keyboard.down(k);
      heldKeys = keys.slice();
    };
    const releaseKeys = () => setKeys([]);
    const readPlayer = () => page.evaluate(() => {
      const g = window.__game;
      const p = g.sim.state.holes.find((h) => h.isHuman);
      return { x: p.x, z: p.z, r: p.r, alive: p.alive, now: g.sim.state.now, phase: g.sim.state.phase };
    });
    const steerUntil = async (target, stop, timeoutMs = 12000) => {
      const deadline = Date.now() + timeoutMs;
      const trace = [];
      let lastSample = 0;
      while (Date.now() < deadline) {
        const st = await readPlayer();
        if (Date.now() - lastSample >= 150) {
          trace.push({ t: +((Date.now() - (deadline - timeoutMs)) / 1000).toFixed(2), x: +st.x.toFixed(2), z: +st.z.toFixed(2), r: +st.r.toFixed(2), keys: heldKeys.slice() });
          lastSample = Date.now();
        }
        if (stop(st)) {
          await releaseKeys();
          const fin = await readPlayer();
          trace.push({ t: +((Date.now() - (deadline - timeoutMs)) / 1000).toFixed(2), x: +fin.x.toFixed(2), z: +fin.z.toFixed(2), r: +fin.r.toFixed(2), keys: [] });
          return { ok: true, player: fin, trace };
        }
        if (!st.alive) break;
        const dx = target.x - st.x, dz = target.z - st.z;
        const len = Math.hypot(dx, dz) || 1;
        let best = KEY_DIRS[0], bestDot = -Infinity;
        for (const d of KEY_DIRS) {
          const dot = (d.x * dx + d.z * dz) / len;
          if (dot > bestDot) { bestDot = dot; best = d; }
        }
        if (best.keys.join() !== heldKeys.join()) await setKeys(best.keys);
        await sleep(35);
      }
      await releaseKeys();
      return { ok: false, reason: 'timeout', player: await readPlayer(), trace };
    };

    // 1) Approach the original house by real keyboard movement until the real Simulation swallows it.
    let approachTrace = [];
    {
      const deadline = Date.now() + 8000;
      const t0 = Date.now();
      let lastSample = 0;
      while (Date.now() < deadline) {
        const st = await page.evaluate((sourceId) => {
          const g = window.__game;
          const p = g.sim.state.holes.find((h) => h.isHuman);
          return { x: p.x, z: p.z, r: p.r, now: g.sim.state.now, active: g.sim.state.entities[sourceId].active };
        }, plan.sourceId);
        if (Date.now() - lastSample >= 120) {
          approachTrace.push({ t: +((Date.now() - t0) / 1000).toFixed(2), x: +st.x.toFixed(2), z: +st.z.toFixed(2), r: +st.r.toFixed(2), keys: heldKeys.slice(), sourceActive: st.active });
          lastSample = Date.now();
        }
        if (!st.active) break;
        const dx = plan.sourceDef.x - st.x, dz = plan.sourceDef.z - st.z;
        const len = Math.hypot(dx, dz) || 1;
        let best = KEY_DIRS[0], bestDot = -Infinity;
        for (const d of KEY_DIRS) {
          const dot = (d.x * dx + d.z * dz) / len;
          if (dot > bestDot) { bestDot = dot; best = d; }
        }
        if (best.keys.join() !== heldKeys.join()) await setKeys(best.keys);
        await sleep(30);
      }
      await releaseKeys();
      approachTrace.push({ t: +((Date.now() - t0) / 1000).toFixed(2), keys: [], event: 'released after original eaten' });
    }
    await sleep(900); // let the real sink animation finish
    const afterEatOriginal = await page.evaluate(({ sourceId, rebuildId, rebuild }) => {
      const g = window.__game;
      const p = g.sim.state.holes.find((h) => h.isHuman);
      return {
        sourceActive: g.sim.state.entities[sourceId].active,
        rebuildActive: g.sim.state.entities[rebuildId].active,
        stats: g.sim.getRebuildStats(),
        player: { x: +p.x.toFixed(3), z: +p.z.toFixed(3), r: +p.r.toFixed(3) },
        viewSource: window.__rebuildObs.viewInfo(g, sourceId),
        viewRebuild: window.__rebuildObs.viewInfo(g, rebuildId),
        eats: window.__simEvents.filter((e) => e.type === 'eat' && ['house', 'building', 'tall'].includes(e.kind)),
        minimapAtLot: window.__rebuildObs.minimapSample(g, rebuild.x, rebuild.z),
      };
    }, { sourceId: plan.sourceId, rebuildId: plan.rebuildId, rebuild: plan.rebuildDef });
    ok(afterEatOriginal.sourceActive === false && afterEatOriginal.rebuildActive === false, 'S2 normal keyboard movement swallows the original house; replacement is still inactive');
    const origEatEv = afterEatOriginal.eats.find((e) => e.entityId === plan.sourceId);
    ok(origEatEv && origEatEv.kind === 'house', 'S2 real Simulation emitted the eat event for the original house', origEatEv);
    ok(afterEatOriginal.stats.eatenSources === 1 && afterEatOriginal.stats.rebuiltTotal === 0, 'S2 exactly one original lot enters rebuild cooldown; no rebuild yet', afterEatOriginal.stats);
    ok(afterEatOriginal.viewSource.exists && !afterEatOriginal.viewSource.groupVisible && !afterEatOriginal.viewSource.sinking, 'S2 original building view finished its sink and is hidden', afterEatOriginal.viewSource);
    ok(afterEatOriginal.eats.filter((e) => e.kind === 'house').length === 1, 'S2 route did not accidentally swallow another house', afterEatOriginal.eats);
    await shot(page, 'single-02-original-eaten.png');

    // 2) Leave to the safe wait spot with real keyboard movement.
    const leave = await steerUntil(plan.wait, (st) => Math.hypot(st.x - plan.wait.x, st.z - plan.wait.z) < 0.7, 10000);
    ok(leave.ok && Math.hypot(leave.player.x - plan.wait.x, leave.player.z - plan.wait.z) < 1.0, 'S3 normal keyboard movement leaves the lot to a distant safe spot', leave);
    const leaveDist = Math.hypot(leave.player.x - plan.rebuildDef.x, leave.player.z - plan.rebuildDef.z);
    const safeNeed = 7 + leave.player.r * 1.4 + Math.max(plan.rebuildDef.w ?? 4, plan.rebuildDef.d ?? 4) * 0.5;
    ok(leaveDist > safeNeed, 'S3 wait spot is beyond the hard hole-safety distance', { leaveDist: +leaveDist.toFixed(2), safeNeed: +safeNeed.toFixed(2), player: leave.player });

    // 3) Wait in real time at the safe spot until the existing rebuild system activates remotely.
    // Take the minimap baseline shortly before the window opens (after any earlier prop renewals settle).
    await waitFor(async () => {
      const t = await page.evaluate(() => window.__game.sim.state.now);
      return t >= 40.8 ? t : null;
    }, 'pre-window wait time', 48000, 250);
    await sleep(320);
    const beforeAct = await page.evaluate(({ rebuild, rebuildId, sourceId }) => {
      const g = window.__game;
      return {
        now: +g.sim.state.now.toFixed(2),
        player: (() => { const p = g.sim.state.holes.find((h) => h.isHuman); return { x: +p.x.toFixed(3), z: +p.z.toFixed(3), r: +p.r.toFixed(3) }; })(),
        rebuildActive: g.sim.state.entities[rebuildId].active,
        sourceActive: g.sim.state.entities[sourceId].active,
        stats: g.sim.getRebuildStats(),
        minimapAtLot: window.__rebuildObs.minimapSample(g, rebuild.x, rebuild.z),
      };
    }, { rebuild: plan.rebuildDef, rebuildId: plan.rebuildId, sourceId: plan.sourceId });
    const waitStartMs = Date.now();
    const activated = await waitFor(async () => {
      const st = await page.evaluate((id) => {
        const g = window.__game;
        return { active: g.sim.state.entities[id].active, now: g.sim.state.now, phase: g.sim.state.phase };
      }, plan.rebuildId);
      if (st.phase === 'ended') throw new Error('round ended before rebuild activation');
      return st.active ? st : null;
    }, 'single-player remote rebuild activation', 62000, 250);
    const activationWaitMs = Date.now() - waitStartMs;
    await sleep(650); // renderer pop/settle + minimap heat refresh
    const afterAct = await page.evaluate(({ sourceId, rebuildId, rebuild }) => {
      const g = window.__game;
      const p = g.sim.state.holes.find((h) => h.isHuman);
      return {
        now: +g.sim.state.now.toFixed(2),
        player: { x: +p.x.toFixed(3), z: +p.z.toFixed(3), r: +p.r.toFixed(3) },
        sourceActive: g.sim.state.entities[sourceId].active,
        rebuildActive: g.sim.state.entities[rebuildId].active,
        rebuildPos: { x: +g.sim.state.entities[rebuildId].x.toFixed(2), z: +g.sim.state.entities[rebuildId].z.toFixed(2) },
        stats: g.sim.getRebuildStats(),
        viewSource: window.__rebuildObs.viewInfo(g, sourceId),
        viewRebuild: window.__rebuildObs.viewInfo(g, rebuildId),
        minimapAtLot: window.__rebuildObs.minimapSample(g, rebuild.x, rebuild.z),
      };
    }, { sourceId: plan.sourceId, rebuildId: plan.rebuildId, rebuild: plan.rebuildDef });
    ok(afterAct.rebuildActive && afterAct.sourceActive === false, 'S4 rebuild activates remotely while the player waits far away; source stays gone', afterAct);
    ok(Math.abs(afterAct.rebuildPos.x - plan.rebuildDef.x) < 0.01 && Math.abs(afterAct.rebuildPos.z - plan.rebuildDef.z) < 0.01, 'S4 replacement spawns at the original lot coordinates', { rebuildPos: afterAct.rebuildPos, expected: [plan.rebuildDef.x, plan.rebuildDef.z] });
    ok(afterAct.stats.rebuiltTotal === 1 && afterAct.stats.terraceRebuiltTotal === 1 && afterAct.stats.activeRebuilt === 1, 'S4 rebuild stats record one active renewal terrace', afterAct.stats);
    ok(afterAct.now >= afterAct.stats.windowStart - 0.05 && afterAct.now < afterAct.stats.windowEnd, 'S4 activation happened inside the mid/late-game rebuild window', { now: afterAct.now, win: [afterAct.stats.windowStart, afterAct.stats.windowEnd] });
    ok(afterAct.viewRebuild.exists && afterAct.viewRebuild.groupVisible && afterAct.viewRebuild.defKind === 'building' && afterAct.viewRebuild.variant === 'renewal_terrace', 'S4 real renderer shows the new renewal_terrace view at the lot', afterAct.viewRebuild);
    ok(!afterAct.viewSource.groupVisible, 'S4 original building view remains hidden; original/new are mutually exclusive', { original: afterAct.viewSource, rebuilt: afterAct.viewRebuild });
    const mmBefore = beforeAct.minimapAtLot, mmAfter = afterAct.minimapAtLot;
    const mmWarmDelta = (mmAfter.pixel && mmBefore.pixel) ? +(mmAfter.pixel.warm - mmBefore.pixel.warm).toFixed(1) : null;
    ok(mmAfter.stats.auditInactive === mmBefore.stats.auditInactive - 1 && mmAfter.stats.heatResourceCount >= mmBefore.stats.heatResourceCount, 'S4 minimap heat/filter counts the newly active rebuilt building (inactive bucket shrinks by one)', { before: mmBefore.stats, after: mmAfter.stats });
    ok(mmWarmDelta !== null && mmWarmDelta > 1, 'S4 minimap canvas got visibly warmer at the rebuilt lot after activation', { beforePixel: mmBefore.pixel, afterPixel: mmAfter.pixel, warmDelta: mmWarmDelta });
    await shot(page, 'single-03-remote-activated.png');

    // 4) Walk back with real keyboard input until the new building is swallowed.
    const returnTrace = [];
    let sawOccludedWhileReturning = false;
    {
      const deadline = Date.now() + 9000;
      const t0 = Date.now();
      let lastSample = 0;
      while (Date.now() < deadline) {
        const st = await page.evaluate(({ sourceId, rebuildId }) => {
          const g = window.__game;
          const p = g.sim.state.holes.find((h) => h.isHuman);
          const v = g.renderer.views.get(rebuildId);
          return { x: p.x, z: p.z, r: p.r, active: g.sim.state.entities[rebuildId].active, occluded: Boolean(v?.occluded), ghostVisible: window.__rebuildObs.viewInfo(g, rebuildId).ghostVisible };
        }, { sourceId: plan.sourceId, rebuildId: plan.rebuildId });
        if (st.occluded && st.ghostVisible > 0 && st.active) sawOccludedWhileReturning = true;
        if (Date.now() - lastSample >= 120) {
          returnTrace.push({ t: +((Date.now() - t0) / 1000).toFixed(2), x: +st.x.toFixed(2), z: +st.z.toFixed(2), r: +st.r.toFixed(2), keys: heldKeys.slice(), active: st.active, occluded: st.occluded });
          lastSample = Date.now();
        }
        if (!st.active) break;
        const dx = plan.rebuildDef.x - st.x, dz = plan.rebuildDef.z - st.z;
        const len = Math.hypot(dx, dz) || 1;
        let best = KEY_DIRS[0], bestDot = -Infinity;
        for (const d of KEY_DIRS) {
          const dot = (d.x * dx + d.z * dz) / len;
          if (dot > bestDot) { bestDot = dot; best = d; }
        }
        if (best.keys.join() !== heldKeys.join()) await setKeys(best.keys);
        await sleep(30);
      }
      await releaseKeys();
      returnTrace.push({ t: +((Date.now() - t0) / 1000).toFixed(2), keys: [], event: 'released after rebuilt eaten' });
    }
    await sleep(900);
    const afterEatNew = await page.evaluate(({ sourceId, rebuildId, rebuild }) => {
      const g = window.__game;
      const p = g.sim.state.holes.find((h) => h.isHuman);
      return {
        sourceActive: g.sim.state.entities[sourceId].active,
        rebuildActive: g.sim.state.entities[rebuildId].active,
        stats: g.sim.getRebuildStats(),
        player: { x: +p.x.toFixed(3), z: +p.z.toFixed(3), r: +p.r.toFixed(3), score: p.score },
        viewSource: window.__rebuildObs.viewInfo(g, sourceId),
        viewRebuild: window.__rebuildObs.viewInfo(g, rebuildId),
        eats: window.__simEvents.filter((e) => e.type === 'eat' && ['house', 'building', 'tall'].includes(e.kind)),
        simEvents: window.__simEvents.filter((e) => e.type === 'eat' && e.entityId === rebuildId),
        minimapAtLot: window.__rebuildObs.minimapSample(g, rebuild.x, rebuild.z),
      };
    }, { sourceId: plan.sourceId, rebuildId: plan.rebuildId, rebuild: plan.rebuildDef });
    ok(afterEatNew.rebuildActive === false && afterEatNew.sourceActive === false, 'S5 normal movement swallows the rebuilt renewal_terrace; original stays gone');
    const newEatEv = afterEatNew.simEvents[0];
    ok(newEatEv && newEatEv.kind === 'building' && newEatEv.variant === 'renewal_terrace' && newEatEv.basePoints === plan.rebuildDef.score, 'S5 rebuilt building is swallowed through the normal Simulation path with its own variant/score', newEatEv);
    ok(afterEatNew.stats.eatenSources === 1 && afterEatNew.stats.rebuiltTotal === 1 && afterEatNew.stats.activeRebuilt === 0, 'S5 single-player lot is spent after its one rebuild cycle (maxCyclesPerSlot=1)', afterEatNew.stats);
    ok(!afterEatNew.viewRebuild.groupVisible && !afterEatNew.viewRebuild.sinking && !afterEatNew.viewSource.groupVisible, 'S5 both original and rebuilt views are hidden after the second swallow', { original: afterEatNew.viewSource, rebuilt: afterEatNew.viewRebuild });
    const keyLog = await page.evaluate(() => window.__keyLog);
    const keyDowns = keyLog.filter((k) => k.type === 'down');
    ok(keyDowns.length >= 4 && new Set(keyDowns.map((k) => k.code)).size >= 2, 'S5 movement used real keyboard events across multiple keys', { downs: keyDowns.length, codes: [...new Set(keyDowns.map((k) => k.code))] });
    ok(pageErrors.length === 0, 'S5 single-player page produced no runtime errors', pageErrors);
    evidence.singlePlayer = {
      plan, baseline, afterEatOriginal, leave, leaveDist: +leaveDist.toFixed(2), safeNeed: +safeNeed.toFixed(2),
      beforeAct, activated, activationWaitMs, afterAct, minimapWarmDelta: mmWarmDelta,
      sawOccludedWhileReturning, returnTrace, afterEatNew,
      keyLogCount: keyLog.length, keyDowns: keyDowns.length,
      approachTrace, leaveTrace: leave.trace,
    };
    evidence.limitations.push('Single-player keeps maxCyclesPerSlot=1: after the rebuilt terrace is swallowed a second time the lot stays empty; only multiplayer rooms run multi-cycle same-lot reactivation.');
    await shot(page, 'single-04-after-second-eat.png');
    await ctx.close();
  }

  // =====================================================================
  // 2. Authoritative Match + real online server + production client + real renderer
  // =====================================================================
  console.log('\n[O] authoritative Match + real WebSocket client + production OnlineSession + real renderer');
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
    await ctx.addInitScript(() => {
      window.__wsLog = { fulls: [], deltas: [], others: 0, rebuildDeltas: 0, buildingIds: [] };
      const NativeWS = window.WebSocket;
      if (!NativeWS || NativeWS.prototype.__rebuildLiveObserver) return;
      Object.defineProperty(NativeWS.prototype, '__rebuildLiveObserver', { value: true });
      const Orig = NativeWS;
      class ObservedWS extends Orig {
        constructor(...args) {
          super(...args);
          this.addEventListener('message', (ev) => {
            try {
              const m = JSON.parse(typeof ev.data === 'string' ? ev.data : '');
              if (!m || typeof m.type !== 'string') return;
              const L = window.__wsLog;
              if (m.type === 'full') {
                const active = new Map((m.entities || []).map((e) => [e.id, e.active]));
                const activeBuildings = [];
                const activeRebuilds = [];
                const buildingIds = [];
                for (const d of (m.layout?.entities || [])) {
                  if (d.id.startsWith('rebuild_') || ['house', 'building', 'tall', 'landmark'].includes(d.kind)) {
                    buildingIds.push(d.id);
                    if (d.id.startsWith('rebuild_')) { if (active.get(d.id)) activeRebuilds.push(d.id); }
                    else if (active.get(d.id) && ['house', 'building', 'tall'].includes(d.kind)) activeBuildings.push(d.id);
                  }
                }
                L.buildingIds = buildingIds;
                if (L.fulls.length < 20) L.fulls.push({ t: +performance.now().toFixed(1), tick: m.tick, matchId: m.matchId, playerId: m.you?.playerId, activeBuildings, activeRebuilds });
              } else if (m.type === 'delta') {
                const buildingIds = new Set(L.buildingIds || []);
                const changed = [];
                for (const e of (m.entities || [])) {
                  if (e && typeof e.id === 'string' && (e.id.startsWith('rebuild_') || buildingIds.has(e.id))) {
                    changed.push({ id: e.id, active: e.active, x: e.x, z: e.z });
                  }
                }
                const events = [];
                for (const e of (m.events || [])) {
                  if (e && e.type === 'eat' && typeof e.entityId === 'string' && (e.entityId.startsWith('rebuild_') || ['house', 'building', 'tall'].includes(e.kind))) {
                    events.push({ holeId: e.holeId, entityId: e.entityId, kind: e.kind, variant: e.variant, points: e.points });
                  }
                }
                if (changed.some((c) => c.id.startsWith('rebuild_'))) L.rebuildDeltas += 1;
                if (L.deltas.length < 2000 && (changed.length || events.length)) L.deltas.push({ t: +performance.now().toFixed(1), tick: m.tick, changed, events });
              } else {
                L.others += 1;
              }
            } catch {
              /* ignore non-JSON frames */
            }
          });
        }
      }
      window.WebSocket = ObservedWS;
    });
    const page = await ctx.newPage();
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error') pageErrors.push(`console: ${m.text()}`); });
    await page.goto(`${BASE}/?quality=high`, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__game?.appPhase === 'menu', null, { timeout: 20000 });
    await page.evaluate(() => document.fonts.ready);

    // Host creates a real room through the production lobby UI.
    await page.click('#btn-online');
    await page.waitForFunction(() => window.__game.online.getViewState().phase === 'entry' && Boolean(document.querySelector('.mp-entry')), null, { timeout: 5000 });
    await page.fill('[data-field="name"]', 'LiveHost');
    await page.click('[data-action="create"]');
    await waitFor(() => page.evaluate(() => {
      const s = window.__game.online.getViewState();
      return s.phase === 'lobby' && s.room ? s.room : null;
    }), 'host lobby', 8000);
    const roomCode = await page.evaluate(() => window.__game.online.getViewState().room.code);
    ok(/^[A-Z0-9]{6}$/.test(roomCode), 'O1 real production client creates a room on the temporary server', roomCode);

    // Second real human player over a raw WebSocket (real protocol client).
    const requireWs = createRequire(path.join(ROOT, 'server', 'package.json'));
    const NodeWS = requireWs('ws');
    const guestLog = { fulls: [], deltas: 0, rebuildDeltas: [], eatEvents: [], other: 0 };
    const guest = new NodeWS(`ws://127.0.0.1:${SERVER_PORT}/ws`);
    await new Promise((resolve, reject) => { guest.once('open', resolve); guest.once('error', reject); });
    let guestRoomId = null;
    let guestPlayerId = null;
    guest.on('message', (raw) => {
      try {
        const m = JSON.parse(String(raw));
        if (m.type === 'welcome') { guestRoomId = m.roomId; guestPlayerId = m.playerId; }
        else if (m.type === 'full') {
          const active = new Map((m.entities || []).map((e) => [e.id, e.active]));
          guestLog.fulls.push({ tick: m.tick, matchId: m.matchId, activeRebuilds: [...active.entries()].filter(([id, a]) => a && id.startsWith('rebuild_')).map(([id]) => id) });
        } else if (m.type === 'delta') {
          guestLog.deltas += 1;
          for (const e of (m.entities || [])) if (e && e.id.startsWith('rebuild_')) guestLog.rebuildDeltas.push({ tick: m.tick, id: e.id, active: e.active });
          for (const e of (m.events || [])) if (e && e.type === 'eat' && (e.entityId?.startsWith('rebuild_') || ['house', 'building', 'tall'].includes(e.kind))) guestLog.eatEvents.push({ tick: m.tick, entityId: e.entityId, kind: e.kind, variant: e.variant, holeId: e.holeId });
          if (guestLog.rebuildDeltas.length > 50) guestLog.rebuildDeltas.splice(0, guestLog.rebuildDeltas.length - 50);
          if (guestLog.eatEvents.length > 50) guestLog.eatEvents.splice(0, guestLog.eatEvents.length - 50);
        } else if (m.type !== 'roomState' && m.type !== 'welcome' && m.type !== 'party') guestLog.other += 1;
      } catch {
        /* ignore */
      }
    });
    guest.send(JSON.stringify({ type: 'joinRoom', code: roomCode, name: 'LiveGuest', color: 'mint' }));
    await waitFor(() => guestRoomId, 'guest welcome', 6000);
    guest.send(JSON.stringify({ type: 'ready', roomId: guestRoomId, ready: true }));
    await page.evaluate(() => window.__game.online.setReady(true));
    await waitFor(() => page.evaluate(() => {
      const s = window.__game.online.getViewState();
      return s.room && s.room.members.length === 2 && s.room.members.every((m) => m.ready);
    }), 'both real humans ready', 6000);
    await page.evaluate(() => window.__game.online.startGame());
    await waitFor(() => page.evaluate(() => window.__game.online.getViewState().phase === 'countdown'), 'countdown phase', 5000);

    const ctl = async (pathname, body) => {
      const res = await fetch(CONTROL + pathname, body === undefined ? {} : {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(`control ${pathname}: ${JSON.stringify(data)}`);
      return data;
    };
    // Advance the manual clock exactly through the 3s countdown so the authoritative Match starts.
    const countdownState = await ctl('/advanceMs', { code: roomCode, ms: 3000 });
    ok(countdownState.phase === 'playing' && countdownState.tick === -1, 'O2 real GameServer starts the authoritative Match after countdown', countdownState);
    await ctl('/hook?code=' + roomCode);
    const scenario = await ctl('/scenario?code=' + roomCode);
    ok(scenario.terrace.rebuildDef.variant === 'renewal_terrace' && scenario.tower.rebuildDef.variant === 'renewal_tower', 'O2 scenario selected both real rebuilt models from the server layout', {
      terrace: [scenario.terrace.sourceId, scenario.terrace.rebuildId, scenario.terrace.rebuildDef.size],
      tower: [scenario.tower.sourceId, scenario.tower.rebuildId, scenario.tower.rebuildDef.size],
    });
    await waitFor(() => page.evaluate(() => {
      const g = window.__game;
      const info = g.debug.onlineInfo();
      const av = g.online.getAuthoritativeView();
      return info.inLiveUi && info.phase === 'playing' && info.connection === 'connected' && av && av.tick >= -1 ? true : null;
    }), 'production client received full and entered online live UI', 8000);
    await sleep(250);

    const hostPlayerId = await page.evaluate(() => window.__game.online.getAuthoritativeView().you.playerId);
    ok(hostPlayerId && guestPlayerId && hostPlayerId !== guestPlayerId, 'O2 host and guest are distinct real players', { hostPlayerId, guestPlayerId });
    const place = (playerId, x, z, r) => ctl('/placeSeat', { code: roomCode, playerId, x, z, r });
    const getLog = async () => ctl('/log?code=' + roomCode);
    const getState = () => ctl('/state?code=' + roomCode);
    const browserView = () => page.evaluate(() => {
      const g = window.__game;
      const v = g.online.getAuthoritativeView();
      if (!v) return null;
      const self = v.holes[v.you.playerId];
      return {
        tick: v.tick, matchId: v.matchId, selfId: v.you.playerId,
        self: self ? { x: +self.x.toFixed(3), z: +self.z.toFixed(3), r: +self.r.toFixed(3), alive: self.alive, score: self.score } : null,
        entities: Object.fromEntries(['house_004', 'rebuild_house_004', 'tall_001', 'rebuild_tall_001'].map((id) => [id, v.entities[id] ? { active: v.entities[id].active, x: v.entities[id].x, z: v.entities[id].z } : null])),
        info: g.debug.onlineInfo(),
      };
    });
    const readLive = (extra) => page.evaluate(({ extra }) => {
      const g = window.__game;
      const v = g.online.getAuthoritativeView();
      const localId = v?.you?.playerId;
      const rendererStateHole = g.renderer.state?.holes?.find((h) => h.id === localId) ?? g.renderer.state?.holes?.[0] ?? null;
      const en = extra;
      const view = (id) => {
        const r = g.renderer; const vv = r.views.get(id); const rt = r.entityRuntime.get(id);
        const occluderBox = r.occluderBoxes.some((b) => b.id === id);
        const sceneGroupPresent = r.objectsLayer.children.some((c) => c.name === 'entity:' + id);
        if (!vv) return { exists: false, listed: false, runtimeExists: Boolean(rt), simActive: Boolean(rt?.simActive), occluderBox, sceneGroupPresent, groupVisible: false, sinking: Boolean(rt?.sink) };
        const isGhost = (m) => Boolean(m && m.transparent === true && m.opacity === 0.17 && m.vertexColors === true && m.depthWrite === false);
        const seenGeos = new Set();
        const seenBuffers = new Set();
        let meshes = 0, ghostMeshes = 0, ghostVisible = 0, originalMeshes = 0, originalVisible = 0, tris = 0, bytes = 0;
        vv.group.traverse((o) => {
          if (!o.isMesh) return; meshes += 1;
          const geo = o.geometry;
          if (geo && !seenGeos.has(geo)) {
            seenGeos.add(geo);
            const idx = geo.index, pos = geo.attributes.position;
            if (pos) tris += Math.floor((idx ? idx.count : pos.count) / 3);
            for (const key of Object.keys(geo.attributes)) {
              const buf = geo.attributes[key].array.buffer;
              if (buf && !seenBuffers.has(buf)) { seenBuffers.add(buf); bytes += buf.byteLength; }
            }
            if (idx) {
              const buf = idx.array.buffer;
              if (buf && !seenBuffers.has(buf)) { seenBuffers.add(buf); bytes += buf.byteLength; }
            }
          }
          if (isGhost(o.material)) { ghostMeshes += 1; if (o.visible) ghostVisible += 1; }
          else { originalMeshes += 1; if (o.visible) originalVisible += 1; }
        });
        return {
          exists: true, listed: true, runtimeExists: Boolean(rt), defKind: vv.def?.kind ?? null, variant: vv.def?.variant ?? null, groupVisible: vv.group.visible,
          occluded: Boolean(vv.occluded), occluder: Boolean(vv.occluder), occluderBox, sceneGroupPresent,
          simActive: Boolean(rt?.simActive), sinking: Boolean(rt?.sink), x: +vv.group.position.x.toFixed(3), z: +vv.group.position.z.toFixed(3),
          meshes, ghostMeshes, ghostVisible, originalMeshes, originalVisible, tris, bytes,
          geometryCount: seenGeos.size, uniqueBufferCount: seenBuffers.size, groupUuid: vv.group.uuid,
          untilForId: r.occludedUntil.get(id) ?? null, objectsChildren: r.objectsLayer.children.length,
        };
      };
      const mm = g.minimap.getDebugSnapshot();
      const mstats = g.minimap.getStats();
      let pixel = null;
      if (mm.projection) {
        const canvas = document.querySelector('#mini-map canvas');
        if (canvas) {
          const proj = mm.projection, ctx2 = canvas.getContext('2d');
          const cssX = proj.ox + proj.ax * en.lot.x + proj.bx * en.lot.z;
          const cssY = proj.oy + proj.ay * en.lot.x + proj.by * en.lot.z;
          const x = Math.round(cssX * mm.dpr), y = Math.round(cssY * mm.dpr);
          let rr = 0, gg = 0, bb = 0, n = 0;
          for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 2; dy++) {
            const xx = x + dx, yy = y + dy;
            if (xx < 0 || yy < 0 || xx >= canvas.width || yy >= canvas.height) continue;
            const d = ctx2.getImageData(xx, yy, 1, 1).data;
            rr += d[0]; gg += d[1]; bb += d[2]; n += 1;
          }
          if (n) pixel = { x, y, r: +(rr / n).toFixed(1), g: +(gg / n).toFixed(1), b: +(bb / n).toFixed(1), warm: +((rr + gg * 0.5 - bb * 0.6) / n).toFixed(1) };
        }
      }
      return {
        onlineInfo: g.debug.onlineInfo(),
        authTick: v?.tick ?? null,
        authEntities: en.ids.reduce((acc, id) => { acc[id] = v?.entities?.[id] ? { active: v.entities[id].active, x: v.entities[id].x, z: v.entities[id].z } : null; return acc; }, {}),
        selfAuth: v ? v.holes[v.you.playerId] : null,
        rendererStateHole: rendererStateHole ? { id: rendererStateHole.id, x: +rendererStateHole.x.toFixed(2), z: +rendererStateHole.z.toFixed(2), r: +rendererStateHole.r.toFixed(2) } : null,
        camera: g.renderer.getCameraInfo(),
        views: en.ids.reduce((acc, id) => { acc[id] = view(id); return acc; }, {}),
        minimap: {
          visible: mstats.visible, roundId: mstats.roundId, heatResourceCount: mstats.heatResourceCount, auditInactive: mstats.auditInactive,
          auditCounted: mstats.auditCounted, auditOversize: mstats.auditOversize, heatHasData: mstats.heatHasData, framesDrawn: mstats.framesDrawn,
          pixel,
        },
      };
    }, { extra });
    const viewIds = [scenario.terrace.sourceId, scenario.terrace.rebuildId, scenario.tower.sourceId, scenario.tower.rebuildId];

    // Place both seats on safe distant spots (controlled branch-coverage state).
    await place(hostPlayerId, scenario.waitHost.x, scenario.waitHost.z, 4.0);
    await place(guestPlayerId, scenario.waitGuest.x, scenario.waitGuest.z, 4.0);
    await ctl('/advance', { code: roomCode, frames: 2 });
    await sleep(120);

    evidence.controlledSetup.online = {
      note: 'Authoritative Match runs on real server/src Match + GameServer with a test ManualClock. Workflow is controlled for deterministic branch coverage: seats are placed/sized by the test and frames are stepped in chunks; rebuild activation and eating still go through the real Match/RebuildingSystem and real WebSocket full/delta protocol into the production OnlineSession + renderer/minimap. No rebuild active flag is edited directly.',
      matchId: scenario.matchId, seed: scenario.seed, waitHost: scenario.waitHost, waitGuest: scenario.waitGuest,
      target: { terrace: { sourceId: scenario.terrace.sourceId, rebuildId: scenario.terrace.rebuildId }, tower: { sourceId: scenario.tower.sourceId, rebuildId: scenario.tower.rebuildId } },
    };

    // 1) Original visible in production renderer at a non-eating vantage point.
    await place(hostPlayerId, scenario.terrace.viewSpot.x, scenario.terrace.viewSpot.z, 1.2);
    await ctl('/advance', { code: roomCode, frames: 2 });
    await waitFor(async () => {
      const s = await readLive({ ids: viewIds, lot: scenario.terrace.lot });
      return s.onlineInfo.inLiveUi && Math.hypot(s.camera.focusX - scenario.terrace.viewSpot.x, s.camera.focusZ - scenario.terrace.viewSpot.z) < 4 ? s : null;
    }, 'camera settle on terrace original viewpoint', 6000, 80);
    await sleep(220);
    const tOriginal = await readLive({ ids: viewIds, lot: scenario.terrace.lot });
    const stOriginal = await getState();
    ok(stOriginal.entities[scenario.terrace.sourceId].active === true && stOriginal.entities[scenario.terrace.rebuildId].active === false, 'O3 original terrace source active and rebuild definition inactive in authoritative Match');
    ok(tOriginal.views[scenario.terrace.sourceId].groupVisible && !tOriginal.views[scenario.terrace.rebuildId].exists && tOriginal.views[scenario.terrace.rebuildId].runtimeExists && tOriginal.views[scenario.terrace.rebuildId].occluderBox && !tOriginal.views[scenario.terrace.rebuildId].sceneGroupPresent, 'O3 production renderer shows original house and leaves inactive terrace replacement unmodelled (no view/scene group)', { source: tOriginal.views[scenario.terrace.sourceId], rebuilt: tOriginal.views[scenario.terrace.rebuildId] });
    await shot(page, 'online-01-terrace-original-visible.png');

    // 2) Eat original via real Match step.
    const beforeEatTick = stOriginal.tick;
    await place(hostPlayerId, scenario.terrace.lot.x, scenario.terrace.lot.z, 4.0);
    await ctl('/advance', { code: roomCode, frames: 1 });
    await place(hostPlayerId, scenario.waitHost.x, scenario.waitHost.z, 4.0);
    await ctl('/advance', { code: roomCode, frames: 1 });
    await sleep(150);
    const logAfterOrig = await getLog();
    const origEatEntry = logAfterOrig.entries.find((e) => e.eats.some((x) => x.entityId === scenario.terrace.sourceId));
    ok(origEatEntry && origEatEntry.eats.some((x) => x.holeId === hostPlayerId && x.kind === 'house'), 'O4 authoritative Match emits real eat event when seat is placed on the original house', origEatEntry);
    ok(!logAfterOrig.entries.some((e) => e.changed.some((c) => c.id === scenario.terrace.rebuildId && c.active)), 'O4 eating original does not activate replacement before window/cooldown');
    const stAfterOrig = await getState();
    ok(stAfterOrig.entities[scenario.terrace.sourceId].active === false && stAfterOrig.entities[scenario.terrace.rebuildId].active === false, 'O4 original inactive; replacement still inactive after first eat');
    await waitFor(async () => {
      const s = await readLive({ ids: viewIds, lot: scenario.terrace.lot });
      return s.authEntities[scenario.terrace.sourceId]?.active === false && s.views[scenario.terrace.sourceId].sinking === false && s.views[scenario.terrace.sourceId].groupVisible === false ? s : null;
    }, 'eaten original sink finished and hidden', 5000, 60);
    const tAfterEat = await readLive({ ids: viewIds, lot: scenario.terrace.lot });
    await sleep(180);
    await shot(page, 'online-02-terrace-original-eaten.png');

    // 3) Remote safe activation after leave; verify via delta (not full) and mutation.
    await sleep(350);
    const beforeAct = await readLive({ ids: viewIds, lot: scenario.terrace.lot });
    const beforeActState = await getState();
    await place(hostPlayerId, scenario.waitHost.x, scenario.waitHost.z, 4.0);
    await ctl('/advance', { code: roomCode, frames: 1 });
    const reached1 = await ctl('/advanceUntil', { code: roomCode, id: scenario.terrace.rebuildId, active: true, maxFrames: 900 });
    ok(reached1.reached && reached1.entities[scenario.terrace.rebuildId].active === true && reached1.entities[scenario.terrace.sourceId].active === false, 'O5 replacement activates remotely while both seats are distant; original stays inactive', { tick: reached1.tick, entities: reached1.entities, stats: reached1.stats });
    const logAfterAct1 = await getLog();
    const act1Entry = logAfterAct1.entries.find((e) => e.changed.some((c) => c.id === scenario.terrace.rebuildId && c.active));
    ok(act1Entry && act1Entry.changed.find((c) => c.id === scenario.terrace.rebuildId && c.active).x === scenario.terrace.rebuildDef.x, 'O5 authoritative Match hook recorded the activation at the original lot coordinates', act1Entry);
    ok(reached1.stats.mode === 'multiplayer' && reached1.stats.maxCyclesPerSlot >= 2 && reached1.stats.rebuiltTotal >= 1, 'O5 multiplayer RebuildingSystem is in multi-cycle mode', reached1.stats);
    await waitFor(async () => {
      const s = await readLive({ ids: viewIds, lot: scenario.terrace.lot });
      return s.authEntities[scenario.terrace.rebuildId]?.active === true && s.views[scenario.terrace.rebuildId].groupVisible && !s.views[scenario.terrace.rebuildId].sinking ? s : null;
    }, 'client received delta and renderer shows active terrace', 5000, 60);
    await sleep(500);
    const tAct1 = await readLive({ ids: viewIds, lot: scenario.terrace.lot });
    ok(!tAct1.views[scenario.terrace.sourceId].groupVisible && tAct1.views[scenario.terrace.rebuildId].groupVisible, 'O5 client renderer keeps original hidden and shows only the new terrace (mutual exclusivity)', { original: tAct1.views[scenario.terrace.sourceId], rebuilt: tAct1.views[scenario.terrace.rebuildId] });
    ok(tAct1.views[scenario.terrace.rebuildId].defKind === 'building' && tAct1.views[scenario.terrace.rebuildId].variant === 'renewal_terrace' && tAct1.views[scenario.terrace.rebuildId].tris > 0 && tAct1.views[scenario.terrace.rebuildId].occluderBox, 'O5 new terrace model is built in the real renderer with geometry and an occluder box', tAct1.views[scenario.terrace.rebuildId]);
    const wsBeforeReload = await page.evaluate(() => JSON.parse(JSON.stringify(window.__wsLog)));
    const act1Delta = wsBeforeReload.deltas.find((d) => d.tick === act1Entry.f && d.changed.some((c) => c.id === scenario.terrace.rebuildId && c.active));
    ok(act1Delta && act1Delta.changed.some((c) => c.id === scenario.terrace.rebuildId && c.active) && wsBeforeReload.fulls.every((f) => f.tick <= beforeEatTick), 'O5 first activation arrived in a real WebSocket delta (no full snapshot after original eat)', { act1Delta, fulls: wsBeforeReload.fulls.map((f) => f.tick), beforeEatTick });
    ok(guestLog.rebuildDeltas.some((d) => d.id === scenario.terrace.rebuildId && d.active), 'O5 second real WebSocket client also received the rebuild activation delta', guestLog.rebuildDeltas.slice(-5));
    const mmBefore = beforeAct.minimap, mmAct = tAct1.minimap;
    ok(mmAct.auditInactive === mmBefore.auditInactive - 1 && mmAct.heatResourceCount >= mmBefore.heatResourceCount, 'O5 online minimap audits the newly active rebuilt building (inactive bucket -1)', { before: mmBefore, after: mmAct });
    await shot(page, 'online-03-terrace-remote-activation.png');

    // 4) Move to close viewpoint: new terrace visible then occluded under footprint (r=1.2 -> inedible, controlled probe).
    await place(hostPlayerId, scenario.terrace.viewSpot.x, scenario.terrace.viewSpot.z, 1.2);
    await ctl('/advance', { code: roomCode, frames: 2 });
    await waitFor(async () => {
      const s = await readLive({ ids: viewIds, lot: scenario.terrace.lot });
      return Math.hypot(s.camera.focusX - scenario.terrace.viewSpot.x, s.camera.focusZ - scenario.terrace.viewSpot.z) < 3.2 ? s : null;
    }, 'camera settle near new terrace', 6000, 80);
    await sleep(320);
    const tTerraceVisible = await readLive({ ids: viewIds, lot: scenario.terrace.lot });
    ok(tTerraceVisible.views[scenario.terrace.rebuildId].groupVisible && !tTerraceVisible.views[scenario.terrace.rebuildId].occluded, 'O6 new terrace is visible solid from the nearby viewpoint', tTerraceVisible.views[scenario.terrace.rebuildId]);
    await shot(page, 'online-04-terrace-visible.png');
    // controlled occlusion probe: seat under footprint but radius below terrace size so it cannot eat it.
    await place(hostPlayerId, scenario.terrace.lot.x, scenario.terrace.lot.z, 1.2);
    await ctl('/advance', { code: roomCode, frames: 2 });
    await waitFor(async () => {
      const s = await readLive({ ids: viewIds, lot: scenario.terrace.lot });
      return s.views[scenario.terrace.rebuildId].occluded && s.views[scenario.terrace.rebuildId].ghostVisible > 0 ? s : null;
    }, 'terrace occlusion ghost pass', 5000, 80);
    await sleep(160);
    const tTerraceOcc = await readLive({ ids: viewIds, lot: scenario.terrace.lot });
    ok(tTerraceOcc.views[scenario.terrace.rebuildId].occluded && tTerraceOcc.views[scenario.terrace.rebuildId].ghostVisible > 0 && tTerraceOcc.views[scenario.terrace.rebuildId].originalVisible === 0, 'O6 local hole under active renewal_terrace fades only that view to the shared ghost pass', tTerraceOcc.views[scenario.terrace.rebuildId]);
    ok(!tTerraceOcc.views[scenario.terrace.sourceId].groupVisible, 'O6 original house stays hidden during occlusion', tTerraceOcc.views[scenario.terrace.sourceId]);
    await shot(page, 'online-05-terrace-occluded-ghost.png');
    await place(hostPlayerId, scenario.terrace.viewSpot.x, scenario.terrace.viewSpot.z, 1.2);
    await ctl('/advance', { code: roomCode, frames: 3 });
    await waitFor(async () => {
      const s = await readLive({ ids: viewIds, lot: scenario.terrace.lot });
      return !s.views[scenario.terrace.rebuildId].occluded && s.views[scenario.terrace.rebuildId].ghostVisible === 0 && s.views[scenario.terrace.rebuildId].originalVisible === s.views[scenario.terrace.rebuildId].originalMeshes ? s : null;
    }, 'terrace occlusion restore', 5000, 80);
    const tTerraceRestored = await readLive({ ids: viewIds, lot: scenario.terrace.lot });
    ok(tTerraceRestored.views[scenario.terrace.rebuildId].originalVisible === tTerraceRestored.views[scenario.terrace.rebuildId].originalMeshes && tTerraceRestored.views[scenario.terrace.rebuildId].untilForId === null, 'O6 leaving the footprint restores opaque terrace art and hides ghosts', tTerraceRestored.views[scenario.terrace.rebuildId]);

    // 5) Reconnect via real page reload: fresh full snapshot must carry active rebuilt state.
    const fullsBeforeReload = wsBeforeReload.fulls.length;
    const tickBeforeReload = tTerraceRestored.authTick;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__game?.online !== undefined, null, { timeout: 12000 });
    // ManualClock: the server queues playing-room reconnect requests for the next frame start.
    await waitFor(() => page.evaluate(() => {
      const o = window.__game?.online;
      return Boolean(o && o.getViewState().connection === 'reconnecting' && o.transport && o.transport.isOpen);
    }), 'reloaded client reconnect socket open', 8000, 80);
    await sleep(120);
    await ctl('/advance', { code: roomCode, frames: 1 });
    await waitFor(async () => {
      const s = await page.evaluate(({ rebuildId, sourceId }) => {
        const g = window.__game;
        const info = g.debug.onlineInfo();
        const v = g.online.getAuthoritativeView();
        return { info, tick: v?.tick ?? null, active: v?.entities?.[rebuildId]?.active ?? null, source: v?.entities?.[sourceId]?.active ?? null };
      }, { rebuildId: scenario.terrace.rebuildId, sourceId: scenario.terrace.sourceId });
      return s.info.phase === 'playing' && s.info.inLiveUi && s.info.connection === 'connected' && s.tick !== null && s.active === true && s.source === false ? s : null;
    }, 'page reload reconnect full restores active terrace', 10000, 100);
    await sleep(450);
    const tReload = await readLive({ ids: viewIds, lot: scenario.terrace.lot });
    const wsAfterReload1 = await page.evaluate(() => JSON.parse(JSON.stringify(window.__wsLog)));
    const reloadFull = wsAfterReload1.fulls[0];
    ok(wsAfterReload1.fulls.length >= 1 && reloadFull && reloadFull.tick >= tickBeforeReload && reloadFull.activeRebuilds.includes(scenario.terrace.rebuildId) && !reloadFull.activeBuildings.includes(scenario.terrace.sourceId), 'O7 page reload reconnect receives a fresh full snapshot with active replacement and inactive original', { tickBeforeReload, reloadFull, fullsBeforeReload });
    ok(tReload.authEntities[scenario.terrace.rebuildId].active === true && tReload.authEntities[scenario.terrace.sourceId].active === false && tReload.views[scenario.terrace.rebuildId].groupVisible && !tReload.views[scenario.terrace.sourceId].groupVisible, 'O7 restored renderer shows the active renewal terrace and never revives the original', { auth: tReload.authEntities, view: tReload.views[scenario.terrace.rebuildId] });
    await shot(page, 'online-06-terrace-reconnect-full.png');

    // 6) Eat rebuilt terrace: real Match event -> delta after reconnect -> cycle 2 activation state.
    const tickEat2 = tReload.authTick;
    await place(hostPlayerId, scenario.terrace.lot.x, scenario.terrace.lot.z, 4.0);
    await ctl('/advance', { code: roomCode, frames: 1 });
    await place(hostPlayerId, scenario.waitHost.x, scenario.waitHost.z, 4.0);
    await ctl('/advance', { code: roomCode, frames: 1 });
    await sleep(120);
    const logAfterEat2 = await getLog();
    const rebuiltEatEntry = logAfterEat2.entries.find((e) => e.eats.some((x) => x.entityId === scenario.terrace.rebuildId));
    ok(rebuiltEatEntry && rebuiltEatEntry.eats.some((x) => x.holeId === hostPlayerId && x.kind === 'building' && x.variant === 'renewal_terrace'), 'O8 authoritative Match swallows the rebuilt terrace through the normal eat path', rebuiltEatEntry);
    const stAfterEat2 = await getState();
    ok(stAfterEat2.entities[scenario.terrace.rebuildId].active === false && stAfterEat2.entities[scenario.terrace.sourceId].active === false && stAfterEat2.stats.consumedTotal >= 2, 'O8 rebuilt terrace disappears; original stays inactive; lot is queued for next multiplayer cycle', { entities: stAfterEat2.entities, stats: stAfterEat2.stats });
    await waitFor(async () => {
      const s = await readLive({ ids: viewIds, lot: scenario.terrace.lot });
      return s.authEntities[scenario.terrace.rebuildId]?.active === false && s.views[scenario.terrace.rebuildId].groupVisible === false && s.views[scenario.terrace.rebuildId].sinking === false ? s : null;
    }, 'client delta hides eaten rebuilt terrace after reconnect', 5000, 60);
    const wsEat2 = await page.evaluate(() => JSON.parse(JSON.stringify(window.__wsLog)));
    ok(wsEat2.deltas.some((d) => d.tick === rebuiltEatEntry.f && d.events.some((e) => e.entityId === scenario.terrace.rebuildId) && d.changed.some((c) => c.id === scenario.terrace.rebuildId && c.active === false)), 'O8 post-reconnect client received the eat through a real delta applied on top of the reconnect full', wsEat2.deltas.filter((d) => d.events.some((e) => e.entityId === scenario.terrace.rebuildId)).slice(-2));
    const tAfterEat2 = await readLive({ ids: viewIds, lot: scenario.terrace.lot });
    ok(tAfterEat2.views[scenario.terrace.rebuildId].exists && tAfterEat2.views[scenario.terrace.rebuildId].groupVisible === false && tAfterEat2.views[scenario.terrace.rebuildId].sinking === false, 'O8 swallowed terrace view is retained hidden (bounded per-round reuse, not re-modelled on next cycle)', tAfterEat2.views[scenario.terrace.rebuildId]);
    await shot(page, 'online-07-terrace-eaten-again.png');

    // Second activation of the same lot (multiplayer multi-cycle).
    const reached2 = await ctl('/advanceUntil', { code: roomCode, id: scenario.terrace.rebuildId, active: true, maxFrames: 700 });
    ok(reached2.reached && reached2.entities[scenario.terrace.rebuildId].active === true, 'O9 same lot reactivates a second time in the multiplayer room', { tick: reached2.tick, stats: reached2.stats });
    ok(reached2.stats.rebuiltTotal >= 2 && reached2.stats.terraceRebuiltTotal >= 2 && reached2.stats.mode === 'multiplayer', 'O9 stats count the second activation of the same same-id lot', reached2.stats);
    const logAfterAct2 = await getLog();
    const act2Entry = logAfterAct2.entries.find((e) => e.f > rebuiltEatEntry.f && e.changed.some((c) => c.id === scenario.terrace.rebuildId && c.active));
    ok(act2Entry && act2Entry.f > rebuiltEatEntry.f, 'O9 hook records the distinct second activation frame', act2Entry);
    await waitFor(async () => {
      const s = await readLive({ ids: viewIds, lot: scenario.terrace.lot });
      return s.authEntities[scenario.terrace.rebuildId]?.active === true && s.views[scenario.terrace.rebuildId].groupVisible && !s.views[scenario.terrace.rebuildId].sinking ? s : null;
    }, 'client receives second activation via delta', 5000, 60);
    const wsAct2 = await page.evaluate(() => JSON.parse(JSON.stringify(window.__wsLog)));
    ok(wsAct2.deltas.some((d) => d.tick === act2Entry.f && d.changed.some((c) => c.id === scenario.terrace.rebuildId && c.active === true)), 'O9 second activation arrived in a real WebSocket delta', wsAct2.deltas.filter((d) => d.tick === act2Entry.f).slice(0, 2));
    ok(guestLog.rebuildDeltas.filter((d) => d.id === scenario.terrace.rebuildId && d.active).length >= 2, 'O9 guest WebSocket client observed both activations of the same lot', guestLog.rebuildDeltas.filter((d) => d.id === scenario.terrace.rebuildId));
    await sleep(300);
    // Move near and screenshot second activation state, then reload for full snapshot of second activation.
    await place(hostPlayerId, scenario.terrace.viewSpot.x, scenario.terrace.viewSpot.z, 1.2);
    await ctl('/advance', { code: roomCode, frames: 2 });
    await waitFor(async () => {
      const s = await readLive({ ids: viewIds, lot: scenario.terrace.lot });
      return Math.hypot(s.camera.focusX - scenario.terrace.viewSpot.x, s.camera.focusZ - scenario.terrace.viewSpot.z) < 3.5 ? s : null;
    }, 'camera settle second activation', 6000, 80);
    await sleep(280);
    const tAct2 = await readLive({ ids: viewIds, lot: scenario.terrace.lot });
    ok(tAct2.views[scenario.terrace.rebuildId].groupVisible && tAct2.minimap.heatHasData, 'O9 real renderer/minimap show the second activation state', { view: tAct2.views[scenario.terrace.rebuildId], minimap: tAct2.minimap });
    ok(
      tAct2.views[scenario.terrace.rebuildId].exists &&
        tAct2.views[scenario.terrace.rebuildId].groupUuid === tAfterEat2.views[scenario.terrace.rebuildId].groupUuid &&
        tAct2.views[scenario.terrace.rebuildId].geometryCount === tAfterEat2.views[scenario.terrace.rebuildId].geometryCount &&
        tAct2.views[scenario.terrace.rebuildId].uniqueBufferCount === tAfterEat2.views[scenario.terrace.rebuildId].uniqueBufferCount &&
        tAct2.objectsChildren === tAfterEat2.objectsChildren &&
        tAct2.views[scenario.terrace.rebuildId].meshes === tAfterEat2.views[scenario.terrace.rebuildId].meshes,
      'O9 repeat activation reuses the retained terrace view (same group/geometries, no duplicate scene object, no re-modelling)',
      { before: tAfterEat2.views[scenario.terrace.rebuildId], after: tAct2.views[scenario.terrace.rebuildId], objectsChildren: [tAfterEat2.objectsChildren, tAct2.objectsChildren] },
    );
    await shot(page, 'online-08-terrace-second-activation.png');
    const tickAct2 = tAct2.authTick;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__game?.online !== undefined, null, { timeout: 12000 });
    await waitFor(() => page.evaluate(() => {
      const o = window.__game?.online;
      return Boolean(o && o.getViewState().connection === 'reconnecting' && o.transport && o.transport.isOpen);
    }), 'reloaded client reconnect socket open (second)', 8000, 80);
    await sleep(120);
    await ctl('/advance', { code: roomCode, frames: 1 });
    await waitFor(async () => {
      const s = await page.evaluate(({ rebuildId, sourceId }) => {
        const g = window.__game;
        const info = g.debug.onlineInfo();
        const v = g.online.getAuthoritativeView();
        return { info, tick: v?.tick ?? null, active: v?.entities?.[rebuildId]?.active ?? null, source: v?.entities?.[sourceId]?.active ?? null };
      }, { rebuildId: scenario.terrace.rebuildId, sourceId: scenario.terrace.sourceId });
      return s.info.phase === 'playing' && s.info.inLiveUi && s.info.connection === 'connected' && s.tick >= tickAct2 && s.active === true && s.source === false ? s : null;
    }, 'reload full restores second activation state', 10000, 100);
    await sleep(400);
    const wsAfterReload2 = await page.evaluate(() => JSON.parse(JSON.stringify(window.__wsLog)));
    const reloadFull2 = wsAfterReload2.fulls[0];
    ok(reloadFull2 && reloadFull2.tick >= tickAct2 && reloadFull2.activeRebuilds.includes(scenario.terrace.rebuildId) && !reloadFull2.activeBuildings.includes(scenario.terrace.sourceId), 'O9 reconnect full snapshot carries the second activation state exclusively', reloadFull2);
    await shot(page, 'online-09-terrace-second-activation-reconnect.png');

    // 7) Tower model: controlled radius eat source -> remote activation -> view/occlusion/minimap -> eat tower.
    await place(hostPlayerId, scenario.tower.lot.x, scenario.tower.lot.z, 5.45);
    await ctl('/advance', { code: roomCode, frames: 1 });
    await place(hostPlayerId, scenario.waitHost.x, scenario.waitHost.z, 5.45);
    await ctl('/advance', { code: roomCode, frames: 1 });
    await sleep(120);
    const logTowerSrc = await getLog();
    const towerSrcEat = logTowerSrc.entries.find((e) => e.eats.some((x) => x.entityId === scenario.tower.sourceId));
    ok(towerSrcEat && towerSrcEat.eats.some((x) => x.holeId === hostPlayerId && x.kind === 'tall'), 'O10 authoritative Match swallows the tower source building', towerSrcEat);
    const reachedTower = await ctl('/advanceUntil', { code: roomCode, id: scenario.tower.rebuildId, active: true, maxFrames: 800 });
    ok(reachedTower.reached && reachedTower.entities[scenario.tower.rebuildId].active === true && reachedTower.entities[scenario.tower.sourceId].active === false, 'O10 renewal_tower activates at the tower lot while seats are distant', { tick: reachedTower.tick, stats: reachedTower.stats });
    ok(reachedTower.stats.towerRebuiltTotal >= 1, 'O10 tower rebuild stats increment', reachedTower.stats);
    const logTowerAct = await getLog();
    const towerActEntry = logTowerAct.entries.find((e) => e.changed.some((c) => c.id === scenario.tower.rebuildId && c.active));
    ok(towerActEntry, 'O10 hook records renewal_tower activation frame', towerActEntry);
    await waitFor(async () => {
      const s = await readLive({ ids: viewIds, lot: scenario.tower.lot });
      return s.authEntities[scenario.tower.rebuildId]?.active === true && s.views[scenario.tower.rebuildId].groupVisible ? s : null;
    }, 'client receives tower activation delta', 5000, 60);
    const wsTower = await page.evaluate(() => JSON.parse(JSON.stringify(window.__wsLog)));
    ok(wsTower.deltas.some((d) => d.tick === towerActEntry.f && d.changed.some((c) => c.id === scenario.tower.rebuildId && c.active === true)), 'O10 tower activation arrives in a real delta after reconnect full', wsTower.deltas.filter((d) => d.tick === towerActEntry.f));
    await place(hostPlayerId, scenario.tower.viewSpot.x, scenario.tower.viewSpot.z, 1.2);
    await ctl('/advance', { code: roomCode, frames: 2 });
    await waitFor(async () => {
      const s = await readLive({ ids: viewIds, lot: scenario.tower.lot });
      return Math.hypot(s.camera.focusX - scenario.tower.viewSpot.x, s.camera.focusZ - scenario.tower.viewSpot.z) < 3.5 ? s : null;
    }, 'camera settle near tower', 6000, 80);
    await sleep(320);
    const tTowerVisible = await readLive({ ids: viewIds, lot: scenario.tower.lot });
    ok(tTowerVisible.views[scenario.tower.rebuildId].defKind === 'tall' && tTowerVisible.views[scenario.tower.rebuildId].variant === 'renewal_tower' && tTowerVisible.views[scenario.tower.rebuildId].tris > 0 && tTowerVisible.views[scenario.tower.rebuildId].occluderBox, 'O10 real renderer builds renewal_tower geometry + occluder box', tTowerVisible.views[scenario.tower.rebuildId]);
    ok(!tTowerVisible.views[scenario.tower.sourceId].groupVisible, 'O10 original tall view hidden when tower active', tTowerVisible.views[scenario.tower.sourceId]);
    await shot(page, 'online-10-tower-visible.png');
    await place(hostPlayerId, scenario.tower.lot.x, scenario.tower.lot.z, 1.2);
    await ctl('/advance', { code: roomCode, frames: 2 });
    await waitFor(async () => {
      const s = await readLive({ ids: viewIds, lot: scenario.tower.lot });
      return s.views[scenario.tower.rebuildId].occluded && s.views[scenario.tower.rebuildId].ghostVisible > 0 ? s : null;
    }, 'tower occlusion ghost pass', 5000, 80);
    await sleep(160);
    const tTowerOcc = await readLive({ ids: viewIds, lot: scenario.tower.lot });
    ok(tTowerOcc.views[scenario.tower.rebuildId].occluded && tTowerOcc.views[scenario.tower.rebuildId].ghostVisible > 0 && tTowerOcc.views[scenario.tower.rebuildId].originalVisible === 0, 'O10 local hole under active renewal_tower fades it to the shared ghost pass', tTowerOcc.views[scenario.tower.rebuildId]);
    await shot(page, 'online-11-tower-occluded-ghost.png');
    await place(hostPlayerId, scenario.tower.viewSpot.x, scenario.tower.viewSpot.z, 1.2);
    await ctl('/advance', { code: roomCode, frames: 3 });
    await waitFor(async () => {
      const s = await readLive({ ids: viewIds, lot: scenario.tower.lot });
      return !s.views[scenario.tower.rebuildId].occluded && s.views[scenario.tower.rebuildId].ghostVisible === 0 ? s : null;
    }, 'tower occlusion restore', 5000, 80);
    // Eat tower via real Match step with enough radius.
    await place(hostPlayerId, scenario.tower.lot.x, scenario.tower.lot.z, 5.45);
    await ctl('/advance', { code: roomCode, frames: 1 });
    await place(hostPlayerId, scenario.waitHost.x, scenario.waitHost.z, 5.45);
    await ctl('/advance', { code: roomCode, frames: 1 });
    await sleep(150);
    const logTowerEat = await getLog();
    const towerEatEntry = logTowerEat.entries.find((e) => e.eats.some((x) => x.entityId === scenario.tower.rebuildId));
    ok(towerEatEntry && towerEatEntry.eats.some((x) => x.holeId === hostPlayerId && x.kind === 'tall' && x.variant === 'renewal_tower'), 'O11 authoritative Match swallows the rebuilt renewal_tower with its tall variant identity', towerEatEntry);
    await waitFor(async () => {
      const s = await readLive({ ids: viewIds, lot: scenario.tower.lot });
      return s.authEntities[scenario.tower.rebuildId]?.active === false && s.views[scenario.tower.rebuildId].groupVisible === false && s.views[scenario.tower.rebuildId].sinking === false ? s : null;
    }, 'client hides eaten tower', 5000, 60);
    const tTowerGone = await readLive({ ids: viewIds, lot: scenario.tower.lot });
    ok(tTowerGone.authEntities[scenario.tower.sourceId].active === false && !tTowerGone.views[scenario.tower.sourceId].groupVisible, 'O11 tower source remains inactive and hidden after tower is swallowed too', tTowerGone.views[scenario.tower.sourceId]);
    await sleep(250);
    await shot(page, 'online-12-tower-eaten.png');

    const finalState = await getState();
    const finalLog = await getLog();
    ok(pageErrors.length === 0, 'O11 online production client produced no runtime errors across reloads', pageErrors);
    const wsSummaries = await page.evaluate(() => JSON.parse(JSON.stringify(window.__wsLog)));
    evidence.online = {
      roomCode, hostPlayerId, guestPlayerId, scenario,
      tOriginal, stOriginal, origEatEntry, stAfterOrig, tAfterEat,
      beforeActState, reached1, act1Entry, tAct1, wsBeforeReload: { fulls: wsBeforeReload.fulls, deltas: wsBeforeReload.deltas.filter((d) => d.changed.some((c) => c.id.startsWith('rebuild_')) || d.events.length), rebuildDeltas: wsBeforeReload.rebuildDeltas },
      tTerraceVisible, tTerraceOcc, tTerraceRestored,
      reloadFull, tReload,
      rebuiltEatEntry, stAfterEat2, reached2, act2Entry, tAct2, reloadFull2,
      towerSrcEat, reachedTower, towerActEntry, tTowerVisible, tTowerOcc, towerEatEntry, tTowerGone,
      finalState, finalLog: finalLog.entries,
      wsAfterReload1: { fulls: wsAfterReload1.fulls, deltas: wsAfterReload1.deltas.filter((d) => d.changed.some((c) => c.id.startsWith('rebuild_')) || d.events.length).slice(0, 120) },
      wsAfterReload2: { fulls: wsAfterReload2.fulls, deltas: wsAfterReload2.deltas.filter((d) => d.changed.some((c) => c.id.startsWith('rebuild_')) || d.events.length).slice(0, 120) },
      wsTowerDeltas: wsTower.deltas.filter((d) => d.changed.some((c) => c.id === scenario.tower.rebuildId) || d.events.length).slice(-20),
      guestLog,
    };
    evidence.limitations.push('Multiplayer live branch uses a deterministic ManualClock and controlled seat placement/radius for branch coverage; the single-player section is the full real-time normal-movement scene.');
    if (guest.readyState === guest.OPEN) guest.close();
    await ctx.close();
  }

  // =====================================================================
  // 3. Opening performance: loadRound with vs without inactive rebuild definitions
  // =====================================================================
  console.log('\n[P] opening performance: pre-placed inactive rebuilt buildings vs identical layout without rebuild defs');
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error') pageErrors.push(`console: ${m.text()}`); });
    await page.goto(`${BASE}/?quality=high`, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__game?.appPhase === 'menu', null, { timeout: 20000 });
    await page.evaluate(() => document.fonts.ready);
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('HeapProfiler.enable').catch(() => {});

    const measure = async (variant) => {
      // One load in an isolated fresh page state; collect time/geometry metrics synchronously.
      const res = await page.evaluate(({ seed, rng, variant }) => {
        const g = window.__game;
        const renderer = g.renderer;
        g.debug.setQuality('high');
        g.sim.reset('race', 'playing', { mapSeed: seed, rngSeed: rng });
        const layoutWith = g.sim.layout;
        const stateWith = g.sim.state;
        const rebuildIds = new Set(layoutWith.entities.filter((d) => d.id.startsWith('rebuild_')).map((d) => d.id));
        let layout, state;
        if (variant === 'with') {
          layout = layoutWith;
          state = stateWith;
        } else {
          const entities = layoutWith.entities.filter((d) => !d.id.startsWith('rebuild_'));
          layout = {
            ...layoutWith,
            entities,
            entityMap: Object.fromEntries(entities.map((d) => [d.id, d])),
            entityIds: entities.map((d) => d.id),
          };
          state = {
            ...stateWith,
            entities: Object.fromEntries(Object.entries(stateWith.entities).filter(([id]) => !rebuildIds.has(id))),
          };
        }
        const tLayout0 = performance.now();
        renderer.setLayout(layout);
        const layoutMs = performance.now() - tLayout0;
        const t0 = performance.now();
        renderer.loadRound(state);
        const loadMs = performance.now() - t0;
        renderer.render();
        const info = renderer.renderer.info;
        const uniqueBufferBytes = (geos) => {
          const seenGeos = new Set();
          const seenBuffers = new Set();
          let bytes = 0;
          let tris = 0;
          let meshCount = 0;
          for (const geo of geos) {
            if (!geo || seenGeos.has(geo)) continue;
            seenGeos.add(geo);
            const pos = geo.attributes.position;
            if (pos) tris += Math.floor((geo.index ? geo.index.count : pos.count) / 3);
            for (const key of Object.keys(geo.attributes)) {
              const buf = geo.attributes[key].array.buffer;
              if (buf && !seenBuffers.has(buf)) { seenBuffers.add(buf); bytes += buf.byteLength; }
            }
            if (geo.index) {
              const buf = geo.index.array.buffer;
              if (buf && !seenBuffers.has(buf)) { seenBuffers.add(buf); bytes += buf.byteLength; }
            }
          }
          return { bytes, tris, geometryCount: seenGeos.size, bufferCount: seenBuffers.size };
        };
        let sceneMeshes = 0, sceneNodes = 0, rebuildMeshes = 0, rebuildViews = 0;
        const sceneGeos = [];
        const scene = renderer.scene;
        scene.traverse((o) => {
          sceneNodes += 1;
          if (o.isMesh) {
            sceneMeshes += 1;
            if (o.geometry) sceneGeos.push(o.geometry);
          }
        });
        const sceneUnique = uniqueBufferBytes(sceneGeos);
        const rebuildGeos = [];
        for (const id of rebuildIds) {
          const v = renderer.views.get(id);
          if (!v) continue;
          rebuildViews += 1;
          v.group.traverse((o) => {
            if (!o.isMesh) return;
            rebuildMeshes += 1;
            if (o.geometry) rebuildGeos.push(o.geometry);
          });
        }
        const rebuildUnique = uniqueBufferBytes(rebuildGeos);
        return {
          variant,
          layoutMs: +layoutMs.toFixed(3),
          loadMs: +loadMs.toFixed(3),
          startupMs: +(layoutMs + loadMs).toFixed(3),
          views: renderer.views.size,
          rebuildViews,
          geometries: info.memory.geometries,
          textures: info.memory.textures,
          drawCalls: info.render.calls,
          triangles: info.render.triangles,
          sceneMeshes,
          sceneNodes,
          sceneGeometries: sceneUnique.geometryCount,
          totalBuffers: sceneUnique.bufferCount,
          totalGeomBytes: sceneUnique.bytes,
          rebuildGeomBytes: rebuildUnique.bytes,
          rebuildMeshes,
          rebuildTris: rebuildUnique.tris,
          rebuildGeometries: rebuildUnique.geometryCount,
          rebuildBuffers: rebuildUnique.bufferCount,
          heapUsedBytes: performance.memory ? performance.memory.usedJSHeapSize : null,
          jsHeapLimit: performance.memory ? performance.memory.jsHeapSizeLimit : null,
        };
      }, { seed: SEED, rng: RNG_SEED, variant });
      await cdp.send('HeapProfiler.collectGarbage').catch(() => {});
      const heap = await cdp.send('Runtime.getHeapUsage').catch(() => null);
      if (heap) res.heapAfterGcBytes = heap.usedSize;
      return res;
    };

    // Warmup both variants.
    await measure('with');
    await measure('without');
    const runs = { with: [], without: [] };
    for (let i = 0; i < 7; i++) {
      const order = i % 2 === 0 ? ['with', 'without'] : ['without', 'with'];
      for (const v of order) runs[v].push(await measure(v));
    }
    const median = (arr) => {
      const s = arr.slice().sort((a, b) => a - b);
      return s[Math.floor(s.length / 2)];
    };
    const pick = (variant, key) => median(runs[variant].map((r) => r[key]));
    const summary = {};
    for (const variant of ['with', 'without']) {
      const last = runs[variant][runs[variant].length - 1];
      summary[variant] = {
        samples: runs[variant].length,
        layoutMsMedian: +pick(variant, 'layoutMs').toFixed(3),
        loadMsMedian: +pick(variant, 'loadMs').toFixed(3),
        startupMsMedian: +pick(variant, 'startupMs').toFixed(3),
        loadMsSamples: runs[variant].map((r) => r.loadMs),
        views: last.views, rebuildViews: last.rebuildViews,
        geometries: last.geometries, textures: last.textures,
        drawCalls: last.drawCalls, triangles: last.triangles,
        sceneMeshes: last.sceneMeshes, sceneNodes: last.sceneNodes,
        sceneGeometries: last.sceneGeometries, totalBuffers: last.totalBuffers,
        totalGeomBytes: last.totalGeomBytes, totalGeomMB: +(last.totalGeomBytes / 1048576).toFixed(2),
        rebuildGeomBytes: last.rebuildGeomBytes, rebuildGeomMB: +(last.rebuildGeomBytes / 1048576).toFixed(2),
        rebuildMeshes: last.rebuildMeshes, rebuildTris: last.rebuildTris,
        rebuildGeometries: last.rebuildGeometries, rebuildBuffers: last.rebuildBuffers,
        heapAfterGcBytes: last.heapAfterGcBytes ?? null,
        heapUsedBytes: last.heapUsedBytes ?? null,
      };
    }
    const extra = {
      layoutMs: +(summary.with.layoutMsMedian - summary.without.layoutMsMedian).toFixed(3),
      loadMs: +(summary.with.loadMsMedian - summary.without.loadMsMedian).toFixed(3),
      loadPct: +(((summary.with.loadMsMedian - summary.without.loadMsMedian) / summary.without.loadMsMedian) * 100).toFixed(1),
      startupMs: +(summary.with.startupMsMedian - summary.without.startupMsMedian).toFixed(3),
      startupPct: +(((summary.with.startupMsMedian - summary.without.startupMsMedian) / summary.without.startupMsMedian) * 100).toFixed(1),
      views: summary.with.views - summary.without.views,
      geometries: summary.with.geometries - summary.without.geometries,
      totalGeomMB: +(summary.with.totalGeomBytes - summary.without.totalGeomBytes) / 1048576,
      rebuildGeomMB: summary.with.rebuildGeomBytes / 1048576,
      rebuildMeshes: summary.with.rebuildMeshes,
      rebuildTris: summary.with.rebuildTris,
      drawCalls: summary.with.drawCalls - summary.without.drawCalls,
      triangles: summary.with.triangles - summary.without.triangles,
      heapMB: summary.with.heapAfterGcBytes !== null && summary.without.heapAfterGcBytes !== null
        ? +((summary.with.heapAfterGcBytes - summary.without.heapAfterGcBytes) / 1048576).toFixed(2) : null,
    };
    extra.needsDeferredModeling = extra.loadMs > 50 || Math.abs(extra.totalGeomMB) > 0.01 || summary.with.views !== summary.without.views;
    ok(pageErrors.length === 0, 'P1 benchmark page ran without errors', pageErrors);
    ok(summary.without.rebuildViews === 0 && summary.with.rebuildViews === 0, 'P1 identical seed without/with rebuild defs both build 0 inactive rebuild views on loadRound (on-demand modeling)', { with: summary.with.rebuildViews, without: summary.without.rebuildViews });
    ok(summary.with.views === summary.without.views && summary.with.sceneNodes === summary.without.sceneNodes, 'P1 inactive rebuild definitions add no view/scene-graph nodes at opening', { with: summary.with.views, without: summary.without.views, nodes: [summary.with.sceneNodes, summary.without.sceneNodes] });
    ok(summary.with.drawCalls === summary.without.drawCalls, 'P1 hidden inactive rebuild building views add no draw calls to the frame', { with: summary.with.drawCalls, without: summary.without.drawCalls });
    ok(summary.with.triangles === summary.without.triangles && summary.with.triangles > 0, 'P1 rendered triangles are identical: rebuilt replacements reuse original pads (no duplicate base-world pads under inactive defs)', { with: summary.with.triangles, without: summary.without.triangles, extra: summary.with.triangles - summary.without.triangles });
    ok(summary.with.totalGeomBytes === summary.without.totalGeomBytes && summary.with.rebuildGeomBytes === 0 && summary.with.rebuildMeshes === 0, 'P1 unique ArrayBuffer memory is identical (ghost/solid sharing deduped): no CPU geometry allocated for inactive rebuilt buildings', { geometries: [summary.with.geometries, summary.without.geometries], extraMB: +extra.totalGeomMB.toFixed(3), rebuildGeomMB: +extra.rebuildGeomMB.toFixed(3), buffers: [summary.with.totalBuffers, summary.without.totalBuffers] });
    ok(summary.with.geometries === summary.without.geometries && summary.with.sceneMeshes === summary.without.sceneMeshes, 'P1 GPU geometry and scene mesh counts match without rebuild defs', { geometries: [summary.with.geometries, summary.without.geometries], meshes: [summary.with.sceneMeshes, summary.without.sceneMeshes] });
    ok(summary.with.loadMsMedian > 0 && summary.without.loadMsMedian > 0 && summary.with.loadMsMedian < 3000, 'P1 loadRound timings are finite and plausible', { with: summary.with.loadMsMedian, without: summary.without.loadMsMedian });
    ok(extra.loadMs < 50 && extra.startupMs < 75, 'P1 opening with 46 inactive rebuild defs adds no material load/setup cost over the identical layout without them', { loadMsDelta: extra.loadMs, startupMsDelta: extra.startupMs, loadMs: [summary.without.loadMsMedian, summary.with.loadMsMedian] });

    const activation = await page.evaluate(async ({ seed, rng }) => {
      const g = window.__game;
      const renderer = g.renderer;
      const geom = await import('/src/game/render/geom.ts');
      g.debug.setQuality('high');
      g.sim.reset('race', 'playing', { mapSeed: seed, rngSeed: rng });
      const layout = g.sim.layout;
      const baseState = g.sim.state;
      const rebuildDefs = layout.entities.filter((d) => d.id.startsWith('rebuild_'));
      renderer.setLayout(layout);
      const makeState = (roundId, activeIds) => {
        const entities = { ...baseState.entities };
        for (const d of rebuildDefs) {
          entities[d.id] = { ...entities[d.id], id: d.id, x: d.x, z: d.z, rotY: d.rotY ?? 0, active: activeIds.has(d.id) };
        }
        return { ...baseState, roundId, entities };
      };
      const viewMetrics = (id) => {
        const v = renderer.views.get(id);
        if (!v) return { exists: false };
        const meshes = [];
        v.group.traverse((o) => { if (o.isMesh) meshes.push(o); });
        const solid = meshes.find((m) => m.material === geom.VERTEX_MAT);
        const ghost = meshes.find((m) => m.material === geom.GHOST_MAT);
        const seenGeos = new Set();
        const seenBuffers = new Set();
        let uniqueBytes = 0;
        let tris = 0;
        for (const m of meshes) {
          const geo = m.geometry;
          if (!geo || seenGeos.has(geo)) continue;
          seenGeos.add(geo);
          const pos = geo.attributes.position;
          if (pos) tris += Math.floor((geo.index ? geo.index.count : pos.count) / 3);
          for (const key of Object.keys(geo.attributes)) {
            const buf = geo.attributes[key].array.buffer;
            if (buf && !seenBuffers.has(buf)) { seenBuffers.add(buf); uniqueBytes += buf.byteLength; }
          }
          if (geo.index) {
            const buf = geo.index.array.buffer;
            if (buf && !seenBuffers.has(buf)) { seenBuffers.add(buf); uniqueBytes += buf.byteLength; }
          }
        }
        const solidBuffers = new Set();
        let solidOnlyBytes = 0;
        const sgeo = solid?.geometry;
        if (sgeo) {
          for (const key of Object.keys(sgeo.attributes)) {
            const buf = sgeo.attributes[key].array.buffer;
            if (buf && !solidBuffers.has(buf)) { solidBuffers.add(buf); solidOnlyBytes += buf.byteLength; }
          }
          if (sgeo.index) {
            const buf = sgeo.index.array.buffer;
            if (buf && !solidBuffers.has(buf)) { solidBuffers.add(buf); solidOnlyBytes += buf.byteLength; }
          }
        }
        return {
          exists: true, groupVisible: v.group.visible, meshes: meshes.length,
          solid: Boolean(solid), ghost: Boolean(ghost),
          ghostSharesGeometry: Boolean(solid && ghost && ghost.geometry === solid.geometry),
          geometryCount: seenGeos.size, uniqueBufferCount: seenBuffers.size,
          uniqueBytes, solidOnlyBytes, tris, occluder: Boolean(v.occluder),
          groupUuid: v.group.uuid,
        };
      };

      const tLoad0 = performance.now();
      renderer.loadRound(makeState('lazy-bench-1', new Set()));
      const loadInactiveMs = performance.now() - tLoad0;
      const inactiveViews = rebuildDefs.filter((d) => renderer.views.has(d.id)).length;

      const target = rebuildDefs.find((d) => d.variant === 'renewal_terrace') ?? rebuildDefs[0];
      const state1 = makeState('lazy-bench-1', new Set([target.id]));
      const tSingle = performance.now();
      renderer.sync(state1, [], 1 / 60, 1 / 60);
      const singleSyncMs = performance.now() - tSingle;
      const singleAfterSync = viewMetrics(target.id);
      const tSingleRender = performance.now();
      renderer.render();
      const singleRenderMs = performance.now() - tSingleRender;
      const singleViewRef = renderer.views.get(target.id);
      const singleObjectsChildren = renderer.objectsLayer.children.length;
      const singleMetrics = viewMetrics(target.id);

      renderer.sync(makeState('lazy-bench-1', new Set()), [], 1 / 60, 1 / 60);
      const repeatOffMetrics = viewMetrics(target.id);
      const tRepeat = performance.now();
      renderer.sync(state1, [], 1 / 60, 1 / 60);
      const repeatSyncMs = performance.now() - tRepeat;
      renderer.render();
      const repeatMetrics = viewMetrics(target.id);
      const repeatSameView = renderer.views.get(target.id) === singleViewRef;
      const repeatSameGroup = repeatMetrics.groupUuid === singleMetrics.groupUuid;
      const repeatObjectsChildren = renderer.objectsLayer.children.length;

      renderer.loadRound(makeState('lazy-bench-2', new Set()));
      const batchDefs = rebuildDefs.slice(0, Math.min(8, rebuildDefs.length));
      const stateBatch = makeState('lazy-bench-2', new Set(batchDefs.map((d) => d.id)));
      const tBatch = performance.now();
      renderer.sync(stateBatch, [], 1 / 60, 1 / 60);
      const batchSyncMs = performance.now() - tBatch;
      const batchAfterSync = batchDefs.map((d) => viewMetrics(d.id));
      const tBatchRender = performance.now();
      renderer.render();
      const batchRenderMs = performance.now() - tBatchRender;
      const batchObjectsChildren = renderer.objectsLayer.children.length;

      return {
        rebuildDefs: rebuildDefs.length,
        loadInactiveMs: +loadInactiveMs.toFixed(3),
        inactiveViews,
        single: {
          id: target.id, variant: target.variant,
          syncMs: +singleSyncMs.toFixed(3), renderMs: +singleRenderMs.toFixed(3),
          afterSync: singleAfterSync, metrics: singleMetrics,
        },
        repeat: {
          offExists: repeatOffMetrics.exists, offVisible: repeatOffMetrics.exists ? repeatOffMetrics.groupVisible : null,
          syncMs: +repeatSyncMs.toFixed(3), sameView: repeatSameView, sameGroup: repeatSameGroup,
          metrics: repeatMetrics, objectsChildren: [singleObjectsChildren, repeatObjectsChildren],
        },
        batch: {
          count: batchDefs.length, syncMs: +batchSyncMs.toFixed(3), renderMs: +batchRenderMs.toFixed(3),
          afterSync: batchAfterSync, objectsChildren: batchObjectsChildren,
        },
      };
    }, { seed: SEED, rng: RNG_SEED });

    ok(pageErrors.length === 0, 'P2 activation benchmark page ran without errors', pageErrors);
    ok(activation.inactiveViews === 0, 'P2 fresh round with rebuild defs has no rebuild views before activation', activation);
    ok(
      activation.single.afterSync.exists && activation.single.afterSync.groupVisible &&
        activation.single.metrics.solid && activation.single.metrics.ghost &&
        activation.single.metrics.ghostSharesGeometry && activation.single.metrics.geometryCount === 1 &&
        activation.single.metrics.meshes === 2 && activation.single.metrics.tris > 0 &&
        activation.single.metrics.uniqueBytes === activation.single.metrics.solidOnlyBytes && activation.single.metrics.uniqueBytes > 0 &&
        activation.single.metrics.uniqueBufferCount > 0 && activation.single.metrics.occluder && activation.single.afterSync.occluder,
      'P2 first activation builds the model synchronously before render; solid+ghost share one geometry/unique ArrayBuffers (deduped memory)',
      activation.single,
    );
    ok(
      activation.repeat.offExists && activation.repeat.offVisible === false &&
        activation.repeat.sameView && activation.repeat.sameGroup &&
        activation.repeat.metrics.groupVisible === true &&
        activation.repeat.metrics.geometryCount === activation.single.metrics.geometryCount &&
        activation.repeat.metrics.uniqueBytes === activation.single.metrics.uniqueBytes &&
        activation.repeat.objectsChildren[0] === activation.repeat.objectsChildren[1],
      'P2 repeat activation reuses the retained view/geometry without remodelling or adding scene nodes',
      activation.repeat,
    );
    ok(
      activation.batch.afterSync.length === activation.batch.count &&
        activation.batch.afterSync.every((m) => m.exists && m.groupVisible && m.solid && m.ghost && m.ghostSharesGeometry && m.tris > 0 && m.uniqueBytes === m.solidOnlyBytes),
      'P2 simultaneous first activation of a full batch creates every active view before the first render',
      activation.batch,
    );
    ok(
      activation.single.syncMs < 250 && activation.repeat.syncMs < 50 && activation.batch.syncMs < 400,
      'P2 activation costs stay bounded (single, repeat reuse, simultaneous batch)',
      { singleMs: activation.single.syncMs, repeatMs: activation.repeat.syncMs, batchMs: activation.batch.syncMs, batchCount: activation.batch.count },
    );

    evidence.performance = { summary, extra, activation, recommendation: extra.needsDeferredModeling ? 'deferred-modeling-regression' : 'deferred-on-demand-modeling' };
    console.log(`  loadRound median: without=${summary.without.loadMsMedian}ms with=${summary.with.loadMsMedian}ms (+${extra.loadMs}ms, +${extra.loadPct}%)`);
    console.log(`  setLayout median: without=${summary.without.layoutMsMedian}ms with=${summary.with.layoutMsMedian}ms; startup(layout+load) without=${summary.without.startupMsMedian}ms with=${summary.with.startupMsMedian}ms (+${extra.startupMs}ms)`);
    console.log(`  geometries: without=${summary.without.geometries} with=${summary.with.geometries} (+${extra.geometries}), unique ArrayBuffer bytes delta=${extra.totalGeomMB.toFixed(3)}MB (rebuild views ${summary.with.rebuildViews}, mesh ${summary.with.rebuildMeshes}, tris ${summary.with.rebuildTris})`);
    console.log(`  draw calls unchanged (${summary.with.drawCalls}); triangles delta=${summary.with.triangles - summary.without.triangles}; heap delta (GC) ≈ ${extra.heapMB ?? 'n/a'}MB`);
    console.log(`  activation cost: single=${activation.single.syncMs}ms (+render ${activation.single.renderMs}ms, ${activation.single.metrics.uniqueBytes}B unique); repeat=${activation.repeat.syncMs}ms; batch(${activation.batch.count})=${activation.batch.syncMs}ms (+render ${activation.batch.renderMs}ms)`);
    console.log(`  recommendation: ${evidence.performance.recommendation}`);
    await ctx.close();
  }

  saveEvidence();
  console.log(`\nREBUILD LIVE ACCEPTANCE PASS — ${passed} checks`);
  console.log(`evidence: ${path.join(OUT, 'evidence.json')}`);
  console.log(`screenshots (${evidence.screenshots.length}): ${OUT}`);
} catch (err) {
  evidence.error = String(err?.stack ?? err);
  saveEvidence();
  console.error(String(err?.stack ?? err));
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  if (vite) await vite.close().catch(() => {});
  stopProcs();
}
