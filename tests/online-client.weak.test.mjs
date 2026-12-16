// Real-backend two-client weak-network match test.
//
//   test driver (this file, Node)                         project server (server/src/index.ts, local port)
//   ┌──────────────────────────────────────────┐          ┌──────────────────────────────────────┐
//   │ real OnlineSession (client A)            │          │ authoritative 20 Hz match            │
//   │   └─ DelayedSocket A ─ LinkShaper A ─────┼─ real ───┤ room / lobby / countdown / delta /  │
//   │ real OnlineSession (client B)            │ WebSocket│ result / reconnect (untouched)       │
//   │   └─ DelayedSocket B ─ LinkShaper B ─────┼─ local ──┤                                      │
//   └──────────────────────────────────────────┘          └──────────────────────────────────────┘
//
// Latency/jitter/stall are injected ONLY inside the clients' own WebSocket wrapper (a FIFO delay
// queue per direction; delivery timestamps are monotonic so one connection never reorders packets).
// No system network service, proxy, firewall or server code is modified. This is NOT a public
// internet measurement: both sockets connect to 127.0.0.1 on the same machine.
//
// One full 120 s round of 2400 frames (frame indices 0..2399; 2399 is the LAST frame number,
// so there are 2400 authoritative deltas in a complete round) with 2 humans + 6 AI seats:
//   1) 50 ms RTT both ways (25 ms up + 25 ms down)
//   2) 150 ms RTT with ±20 ms jitter per direction both ways
//   3) 850 ms two-way stall (queues paused, then released in original order) + recovery
//   4) swapped: A slow (150 ms RTT + jitter), B fast (50 ms RTT)
//   5) swapped: A fast (50 ms RTT), B slow (150 ms RTT + jitter)
// then rematch and a short round 2 to verify no cross-round contamination.
//
// Measured per input gesture (press → release), sampled by a 5 ms driver loop:
//   displayMs = press → first sampleDisplay() frame whose local hole pose moved ≥ 0.05 units.
//               This is render DATA only: no canvas, WebGL, renderer.sync() or compositor work is included.
//   ackMs     = press → first applied authoritative delta whose acks[selfHoleId] >= targetSeq, where
//               targetSeq = acks[selfHoleId] at press + 1 is the first input sequence emitted FOR THIS
//               PRESS. Each gesture is verified in the client wire log (shaper.upLog): the FIRST input
//               message delivered after the press must have seq === targetSeq, a non-zero direction
//               matching the pressed (dx, dz), a queuedAt timestamp at/after the press, and the ack
//               must arrive after that message was actually delivered to the WebSocket. No drawing involved.
//   firstNonZeroSendMs = press → queuedAt of that first non-zero input (the moment the session handed it
//               to the client transport, before any injected upstream delay). Proves the start is sent
//               immediately instead of waiting for the next 20 Hz slot (old behaviour: 0..50 ms wait).
//   firstNonZeroWireMs = press → time that first non-zero input was actually forwarded to the WebSocket
//               (queuedAt + injected upstream delay/jitter).
// p95 uses the nearest-rank method (sorted[ceil(0.95*n)-1]); median averages the middle two for even n.
//
// Usage: node tests/online-client.weak.test.mjs      (≈ 145 s, full match; ONLINE_WEAK_PORT overrides 18191)
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.ONLINE_WEAK_PORT || 18191);
const SERVER_ENTRY = path.join(ROOT, 'server', 'src', 'index.ts');
const HEALTH = `http://127.0.0.1:${PORT}/healthz`;
const WS_URL = `ws://127.0.0.1:${PORT}/ws`;
const REPORT_PATH = path.join(ROOT, 'tests', 'online-client-weak-report.json');

// Direction selection for gestures: movement is clamped to the play bounds (shared by prediction and
// server). A gesture aimed into the boundary has no movement space, so before pressing we keep the
// requested direction whenever it has enough runway and otherwise pick another direction from the
// same candidate set using the settled authoritative/display position and the round bounds.
const GOLD_PREVIEW_TICK = 1700, GOLD_SPAWN_TICK = 1800, GOLD_CRATE_SCORE = 520; // shared/protocol.ts GOLD_CRATE_SCORE
const GOLD_POS_EPS = 1e-4, GOLD_IDS = ['gold_01', 'gold_02', 'gold_03'];
const MIN_GESTURE_RUNWAY = 0.5; // world units; well above the 0.05 display-move threshold, not a replacement for it
const CARDINAL_DIRS = [
  { x: 1, z: 0 }, { x: -1, z: 0 }, { x: 0, z: 1 }, { x: 0, z: -1 },
];
const directionSubstitutions = [];
let lastFailureDiagnostic = null;

function round4(v) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1000) / 1000 : v;
}

function directionClearance(positions, bounds, dx, dz) {
  const len = Math.hypot(dx, dz) || 1;
  const ux = dx / len;
  const uz = dz / len;
  let minClearance = Infinity;
  for (const p of positions) {
    let c = Infinity;
    if (ux > 1e-9) c = Math.min(c, (bounds.maxX - p.x) / ux);
    else if (ux < -1e-9) c = Math.min(c, (p.x - bounds.minX) / -ux);
    if (uz > 1e-9) c = Math.min(c, (bounds.maxZ - p.z) / uz);
    else if (uz < -1e-9) c = Math.min(c, (p.z - bounds.minZ) / -uz);
    minClearance = Math.min(minClearance, c);
  }
  return Math.max(0, minClearance);
}

function chooseGestureDirection(c, profile, requested, preferredDirs, bounds, authPos, displayPos, extra = {}) {
  const len = Math.hypot(requested.x, requested.z) || 1;
  const rux = requested.x / len;
  const ruz = requested.z / len;
  const positions = [authPos, displayPos].filter(Boolean);
  const requestedClearance = directionClearance(positions, bounds, rux, ruz);
  if (requestedClearance >= MIN_GESTURE_RUNWAY) {
    return {
      dx: rux, dz: ruz, requestedDir: [rux, ruz], substituted: false, reason: null,
      requestedClearance, chosenClearance: requestedClearance,
    };
  }
  const seen = new Set([`${rux.toFixed(6)},${ruz.toFixed(6)}`]);
  const candidates = [];
  const add = (x, z) => {
    const l = Math.hypot(x, z);
    if (l < 1e-9) return;
    const ux = x / l;
    const uz = z / l;
    const key = `${ux.toFixed(6)},${uz.toFixed(6)}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ x: ux, z: uz, clearance: directionClearance(positions, bounds, ux, uz) });
  };
  for (const d of preferredDirs) add(d.x, d.z);
  for (const d of CARDINAL_DIRS) add(d.x, d.z);
  let best = null;
  for (const cand of candidates) {
    if (!best || cand.clearance > best.clearance + 1e-9) best = cand;
  }
  if (!best) best = { x: rux, z: ruz, clearance: requestedClearance };
  const reason = requestedClearance < 0.05
    ? 'requested-direction-has-no-space-at-play-bounds'
    : 'requested-direction-has-insufficient-runway-at-play-bounds';
  const record = {
    client: c.label,
    profile,
    requested: [rux, ruz],
    chosen: [best.x, best.z],
    reason,
    minRunway: MIN_GESTURE_RUNWAY,
    requestedClearance: round4(requestedClearance),
    chosenClearance: round4(best.clearance),
    positions: {
      auth: authPos ? { x: round4(authPos.x), z: round4(authPos.z) } : null,
      display: displayPos ? { x: round4(displayPos.x), z: round4(displayPos.z) } : null,
    },
    bounds: { minX: bounds.minX, maxX: bounds.maxX, minZ: bounds.minZ, maxZ: bounds.maxZ },
    tick: extra.tick ?? null,
  };
  directionSubstitutions.push(record);
  return {
    dx: best.x, dz: best.z, requestedDir: [rux, ruz], substituted: true, reason,
    requestedClearance, chosenClearance: best.clearance,
  };
}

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
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await sleep(intervalMs);
  }
  throw new Error(`TIMEOUT waiting for ${label}`);
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Client-side FIFO delay queue wrapped around a real WebSocket (per client).
// ---------------------------------------------------------------------------
class LinkShaper {
  constructor(label, seed) {
    this.label = label;
    this.rng = mulberry32(seed);
    this.up = { base: 0, jitter: 0 };
    this.down = { base: 0, jitter: 0 };
    this.paused = false;
    this.sockets = new Set();
    this.upLog = [];
    this.downLog = [];
    this.onServerDelivered = null;
    this.stats = { upDelivered: 0, downDelivered: 0, maxUpQueue: 0, maxDownQueue: 0, maxUpBufferMs: 0, maxDownBufferMs: 0 };
  }
  setDelay(upBaseMs, downBaseMs, upJitterMs = 0, downJitterMs = 0) {
    this.up = { base: upBaseMs, jitter: upJitterMs };
    this.down = { base: downBaseMs, jitter: downJitterMs };
  }
  sample(dir) {
    const cfg = dir === 'up' ? this.up : this.down;
    const j = cfg.jitter > 0 ? (this.rng() * 2 - 1) * cfg.jitter : 0;
    return Math.max(0, cfg.base + j);
  }
  pause() {
    this.paused = true;
  }
  resume() {
    this.paused = false;
    for (const s of this.sockets) s.resumeQueues();
  }
  queued() {
    let up = 0;
    let down = 0;
    for (const s of this.sockets) {
      up += s.upQ.length;
      down += s.downQ.length;
    }
    return { up, down };
  }
}

class DelayedSocket {
  constructor(url, shaper) {
    this.url = url;
    this.shaper = shaper;
    this.readyState = 0;
    this.bufferedAmount = 0;
    this.upQ = [];
    this.downQ = [];
    this.lastUpDue = 0;
    this.lastDownDue = 0;
    this.upTimer = null;
    this.downTimer = null;
    this.closed = false;
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    shaper.sockets.add(this);
    const real = new WebSocket(url);
    this.real = real;
    real.onopen = () => {
      if (this.closed) return;
      this.readyState = 1;
      if (this.onopen) this.onopen({});
    };
    real.onmessage = (ev) => {
      if (this.closed) return;
      const now = performance.now();
      const due = Math.max(this.lastDownDue, now + this.shaper.sample('down'));
      this.lastDownDue = due;
      this.shaper.stats.maxDownBufferMs = Math.max(this.shaper.stats.maxDownBufferMs, due - now);
      this.downQ.push({ data: ev.data, due });
      this.shaper.stats.maxDownQueue = Math.max(this.shaper.stats.maxDownQueue, this.downQ.length);
      this.armDown();
    };
    real.onclose = (ev) => {
      if (this.closed) return;
      this.closed = true;
      this.readyState = 3;
      this.clearTimers();
      this.upQ = [];
      this.downQ = [];
      this.shaper.sockets.delete(this);
      if (this.onclose) this.onclose({ code: ev.code, reason: ev.reason, wasClean: ev.wasClean });
    };
    real.onerror = (ev) => {
      if (this.onerror) this.onerror(ev);
    };
  }

  send(data) {
    if (this.readyState !== 1) throw new Error('socket not open');
    const now = performance.now();
    // Monotonic due time = strict FIFO per connection; jitter can delay but never reorder.
    const due = Math.max(this.lastUpDue, now + this.shaper.sample('up'));
    this.lastUpDue = due;
    this.shaper.stats.maxUpBufferMs = Math.max(this.shaper.stats.maxUpBufferMs, due - now);
    this.upQ.push({ data, due, queuedAt: now });
    this.shaper.stats.maxUpQueue = Math.max(this.shaper.stats.maxUpQueue, this.upQ.length);
    this.armUp();
  }

  armUp() {
    if (this.upTimer !== null || this.closed || this.shaper.paused || this.upQ.length === 0) return;
    const delay = Math.max(0, this.upQ[0].due - performance.now());
    this.upTimer = setTimeout(() => {
      this.upTimer = null;
      this.flushUp();
    }, delay);
  }

  flushUp() {
    if (this.closed || this.shaper.paused) return;
    const now = performance.now();
    let guard = 0;
    while (this.upQ.length > 0 && this.upQ[0].due <= now + 0.7 && guard < 400) {
      guard += 1;
      const item = this.upQ.shift();
      try {
        if (this.real.readyState === 1) this.real.send(item.data);
      } catch {
        /* socket closing */
      }
      this.shaper.stats.upDelivered += 1;
      try {
        const m = JSON.parse(item.data);
        this.shaper.upLog.push({ at: performance.now(), queuedAt: item.queuedAt, type: m.type, seq: m.seq, moveX: m.moveX, moveZ: m.moveZ, matchId: m.matchId, roomId: m.roomId, t: m.t });
      } catch {
        /* ignore */
      }
    }
    if (this.upQ.length > 0) this.armUp();
  }

  armDown() {
    if (this.downTimer !== null || this.closed || this.shaper.paused || this.downQ.length === 0) return;
    const delay = Math.max(0, this.downQ[0].due - performance.now());
    this.downTimer = setTimeout(() => {
      this.downTimer = null;
      this.flushDown();
    }, delay);
  }

  flushDown() {
    if (this.closed || this.shaper.paused) return;
    const now = performance.now();
    let guard = 0;
    while (this.downQ.length > 0 && this.downQ[0].due <= now + 0.7 && guard < 400) {
      guard += 1;
      const item = this.downQ.shift();
      let parsed = null;
      try {
        parsed = JSON.parse(item.data);
        this.shaper.downLog.push({ at: performance.now(), type: parsed.type, tick: parsed.tick, baseTick: parsed.baseTick, matchId: parsed.matchId, protocolVersion: parsed.protocolVersion, roomId: parsed.roomId });
      } catch {
        /* ignore */
      }
      this.shaper.stats.downDelivered += 1;
      if (this.onmessage) this.onmessage({ data: item.data });
      // Synchronous after the session applied this wire message: samples gold frames 1700/1800
      // even when several deltas flush in one batch.
      if (parsed && typeof this.shaper.onServerDelivered === 'function') this.shaper.onServerDelivered(parsed);
    }
    if (this.downQ.length > 0) this.armDown();
  }

  resumeQueues() {
    this.armUp();
    this.armDown();
  }

  clearTimers() {
    if (this.upTimer !== null) {
      clearTimeout(this.upTimer);
      this.upTimer = null;
    }
    if (this.downTimer !== null) {
      clearTimeout(this.downTimer);
      this.downTimer = null;
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.clearTimers();
    this.upQ = [];
    this.downQ = [];
    this.shaper.sockets.delete(this);
    const real = this.real;
    real.onopen = null;
    real.onmessage = null;
    real.onerror = null;
    real.onclose = null;
    try {
      real.close();
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------------------
// Stats helpers
// ---------------------------------------------------------------------------
function medianSorted(s) {
  const n = s.length;
  if (n === 0) return null;
  return n % 2 === 1 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}
function p95NearestRank(s) {
  if (s.length === 0) return null;
  const idx = Math.max(0, Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1));
  return s[idx];
}
function summarize(values) {
  const s = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (s.length === 0) return { n: 0, min: null, median: null, p95: null, max: null, mean: null };
  const r = (v) => Math.round(v * 10) / 10;
  return {
    n: s.length,
    min: r(s[0]),
    median: r(medianSorted(s)),
    p95: r(p95NearestRank(s)),
    max: r(s[s.length - 1]),
    mean: r(s.reduce((a, b) => a + b, 0) / s.length),
  };
}
function summarizeGestures(list) {
  const valid = list.filter((g) => g.valid);
  const bound = valid.filter((g) => g.ackBoundOk === true);
  return {
    gestures: list.length,
    valid: valid.length,
    ackBoundVerified: bound.length,
    firstNonZeroSendMs: summarize(valid.map((g) => g.firstNonZeroSendMs)),
    firstNonZeroWireMs: summarize(valid.map((g) => g.firstNonZeroWireMs)),
    firstSeqRange: valid.length ? [Math.min(...valid.map((g) => g.firstSeq)), Math.max(...valid.map((g) => g.firstSeq))] : null,
    ackValueMinusFirstSeq: valid.length ? Math.min(...valid.map((g) => g.ackValue - g.firstSeq)) : null,
    invalid: list.filter((g) => !g.valid).map((g) => ({ profile: g.profile, reason: g.reason })),
    displayMs: summarize(valid.map((g) => g.displayMs)),
    ackMs: summarize(valid.map((g) => g.ackMs)),
    authMoveMs: summarize(valid.map((g) => g.authMoveMs).filter((v) => typeof v === 'number')),
    computeAuthMoveMs: summarize(valid.map((g) => g.ackMs - g.displayMs)),
    settleMs: summarize(valid.map((g) => g.settleMs)),
    settleError: summarize(valid.map((g) => g.settleError)),
    pendingAfter: summarize(valid.map((g) => g.pending)),
    offsetAfter: summarize(valid.map((g) => g.offset)),
  };
}
function fmtStat(name, s) {
  if (!s || s.n === 0) return `${name}: n=0`;
  return `${name}: n=${s.n} median=${s.median}ms p95=${s.p95}ms [min ${s.min}, max ${s.max}]`;
}

// ---------------------------------------------------------------------------
// Authoritative gold-spawn-frame criterion: frame 1800 emits goldSpawn before
// city-item claims, so a crate may spawn and be eaten in the same frame. Validate
// delivered delta 1800 and the view applied right after it (fail-fast asserts).
// ---------------------------------------------------------------------------
const isGoldEatEvent = (ev) => Boolean(ev) && ev.type === 'eat' && (ev.kind === 'gold' || (typeof ev.entityId === 'string' && ev.entityId.startsWith('gold_')));
const isGoldLifecycleEvent = (ev) => Boolean(ev) && (ev.type === 'goldPreview' || ev.type === 'goldSpawn' || isGoldEatEvent(ev));
const nearGold = (a, b) => typeof a === 'number' && Number.isFinite(a) && Math.abs(a - b) <= GOLD_POS_EPS;

function assertGoldSpawnFrame({ matchId, goldSpawns, clients, spawnTick = GOLD_SPAWN_TICK, previewTick = GOLD_PREVIEW_TICK, goldScore = GOLD_CRATE_SCORE }) {
  const ids = goldSpawns.map((g) => g?.id);
  assert.equal(ids.length, 3, 'goldSpawns: three crates'); assert.equal(new Set(ids).size, 3, 'goldSpawns: unique ids'); assert.ok(ids.every((id) => typeof id === 'string' && id.length > 0), 'goldSpawns: non-empty ids');
  const byId = new Map(goldSpawns.map((g) => [g.id, g])), idSet = new Set(ids);
  const sameIds = (list) => Array.isArray(list) && list.length === ids.length && new Set(list).size === ids.length && list.every((id) => idSet.has(id));
  const eatOf = (events) => (Array.isArray(events) ? events : []).filter(isGoldEatEvent);
  const per = {};
  for (const label of ['A', 'B']) {
    const ev = clients[label];
    assert.ok(ev, `${label}: client gold evidence`);
    const { delta, view, prevView, goldEvents } = ev;
    assert.ok(delta, `${label}: delta at frame ${spawnTick} captured`);
    assert.deepEqual([delta.type, delta.protocolVersion, delta.matchId, delta.baseTick, delta.tick, delta.phase, delta.goldActive], ['delta', 1, matchId, spawnTick - 1, spawnTick, 'playing', true], `${label}: delta ${spawnTick} envelope/base state`);
    assert.ok(Array.isArray(delta.events) && Array.isArray(delta.entities), `${label}: delta ${spawnTick} events/entities arrays`);
    assert.ok(view?.entities && typeof view.entities === 'object' && view?.holes && typeof view.holes === 'object', `${label}: applied view ${spawnTick} captured with entities/holes`);
    assert.deepEqual([view.matchId, view.tick, view.goldActive], [matchId, spawnTick, true], `${label}: applied view ${spawnTick} identity/goldActive`);
    assert.ok(prevView, `${label}: applied view ${spawnTick - 1} captured`);
    assert.deepEqual([prevView.matchId, prevView.tick, prevView.goldActive], [matchId, spawnTick - 1, false], `${label}: view ${spawnTick - 1} identity/goldActive`);
    for (const g of goldSpawns) assert.equal(prevView.entities?.[g.id]?.active, false, `${label}: crate ${g.id} inactive at ${spawnTick - 1}`);
    const spawnEvs = delta.events.filter((e) => e?.type === 'goldSpawn'), spawnEv = spawnEvs[0];
    assert.equal(spawnEvs.length, 1, `${label}: exactly one delta goldSpawn at ${spawnTick}`); assert.equal(spawnEv?.tick, spawnTick, `${label}: delta goldSpawn tick`); assert.ok(sameIds((spawnEv?.crates ?? []).map((c) => c?.id)), `${label}: delta goldSpawn crate ids`);
    for (const g of goldSpawns) { const got = (spawnEv?.crates ?? []).find((c) => c?.id === g.id); assert.ok(got && nearGold(got.x, g.x) && nearGold(got.z, g.z), `${label}: delta goldSpawn ${g.id} position`); }
    const goldEats = eatOf(delta.events);
    for (const e of goldEats) {
      assert.ok(idSet.has(e.entityId), `${label}: delta gold eat id ${e.entityId}`); assert.equal(e.kind, 'gold', `${label}: delta gold eat kind ${e.entityId}`); assert.equal(e.tick, spawnTick, `${label}: delta gold eat tick for ${e.entityId}`);
      assert.deepEqual([e.points, e.basePoints, e.multiplier, e.combo], [goldScore, goldScore, 1, 0], `${label}: delta gold eat score for ${e.entityId}`);
      const g = byId.get(e.entityId); assert.ok(g && nearGold(e.x, g.x) && nearGold(e.z, g.z), `${label}: delta gold eat position for ${e.entityId}`);
    }
    const crates = {};
    for (const g of goldSpawns) {
      const entries = delta.entities.filter((e) => e?.id === g.id), de = entries[0], ve = view.entities?.[g.id];
      assert.equal(entries.length, 1, `${label}: one delta entity for ${g.id}`); assert.equal(typeof de?.active, 'boolean', `${label}: delta ${g.id} active boolean`); assert.ok(nearGold(de?.x, g.x) && nearGold(de?.z, g.z), `${label}: delta ${g.id} position`);
      assert.ok(ve, `${label}: view entity ${g.id} present`); assert.equal(typeof ve?.active, 'boolean', `${label}: view ${g.id} active boolean`); assert.ok(nearGold(ve?.x, g.x) && nearGold(ve?.z, g.z), `${label}: view ${g.id} position`); assert.equal(ve.respawnAt, 0, `${label}: view ${g.id} respawnAt 0`);
      assert.equal(de.active, ve.active, `${label}: delta/view active agree for ${g.id}`);
      const eats = goldEats.filter((e) => e.entityId === g.id);
      if (de.active) assert.equal(eats.length, 0, `${label}: active ${g.id} has no eat event`);
      else {
        assert.ok(eats.length > 0, `${label}: inactive ${g.id} missing same-frame eat`); assert.equal(eats.length, 1, `${label}: duplicate same-frame eat for ${g.id}`);
        assert.ok(typeof eats[0].holeId === 'string' && eats[0].holeId.length > 0, `${label}: ${g.id} eat missing eater`); assert.ok(view.holes[eats[0].holeId], `${label}: ${g.id} eater ${eats[0].holeId} not in view`);
      }
      crates[g.id] = { active: de.active, deltaActive: de.active, viewActive: ve.active, eaterId: eats.length === 1 ? eats[0].holeId : null, eatEventId: eats.length === 1 ? eats[0].id : null };
    }
    const eatCounts = new Map();
    for (const e of goldEats) eatCounts.set(e.holeId, (eatCounts.get(e.holeId) ?? 0) + 1);
    for (const [eaterId, n] of eatCounts) {
      const prevH = prevView.holes?.[eaterId], curH = view.holes?.[eaterId];
      assert.ok(prevH && curH, `${label}: eater ${eaterId} present in views`); assert.equal(curH.goldCrates, (prevH.goldCrates ?? 0) + n, `${label}: eater ${eaterId} goldCrates count`); assert.ok(curH.score >= prevH.score + n * goldScore - 1e-6, `${label}: eater ${eaterId} score +${n * goldScore}`);
    }
    const scoped = (Array.isArray(goldEvents) ? goldEvents : []).filter((x) => x?.matchId === matchId);
    const previews = scoped.filter((x) => x.event?.type === 'goldPreview');
    assert.equal(previews.length, 1, `${label}: one lifecycle goldPreview`); assert.deepEqual([previews[0]?.frameTick, previews[0]?.event.tick], [previewTick, previewTick], `${label}: lifecycle goldPreview frame/tick`); assert.ok(sameIds((previews[0]?.event.crates ?? []).map((c) => c?.id)), `${label}: lifecycle goldPreview crate ids`);
    const lifeSpawns = scoped.filter((x) => x.event?.type === 'goldSpawn');
    assert.equal(lifeSpawns.length, 1, `${label}: one lifecycle goldSpawn`); assert.deepEqual([lifeSpawns[0]?.frameTick, lifeSpawns[0]?.event.tick], [spawnTick, spawnTick], `${label}: lifecycle goldSpawn frame/tick`); assert.ok(sameIds((lifeSpawns[0]?.event.crates ?? []).map((c) => c?.id)), `${label}: lifecycle goldSpawn crate ids`);
    for (const g of goldSpawns) { const got = (lifeSpawns[0]?.event.crates ?? []).find((c) => c?.id === g.id); assert.ok(got && nearGold(got.x, g.x) && nearGold(got.z, g.z), `${label}: lifecycle goldSpawn ${g.id} position`); }
    const lifeEats = scoped.filter((x) => isGoldEatEvent(x.event));
    for (const x of lifeEats) {
      assert.ok(idSet.has(x.event.entityId), `${label}: lifecycle gold eat id ${x.event.entityId}`); assert.equal(x.event.kind, 'gold', `${label}: lifecycle gold eat kind ${x.event.entityId}`);
      assert.equal(x.event.tick, x.frameTick, `${label}: lifecycle gold eat event/frame tick for ${x.event.entityId}`); assert.ok(typeof x.event.tick === 'number' && x.event.tick >= spawnTick, `${label}: early gold eat ${x.event.entityId} at tick ${x.event.tick}`);
    }
    for (const g of goldSpawns) {
      const ticks = lifeEats.filter((x) => x.event.entityId === g.id).map((x) => x.event.tick);
      if (crates[g.id].active) {
        assert.ok(!ticks.includes(spawnTick), `${label}: active ${g.id} eaten at spawn tick`); assert.ok(ticks.length <= 1, `${label}: duplicate lifecycle eat for active ${g.id}`);
      } else {
        assert.ok(ticks.some((t) => t === spawnTick), `${label}: inactive ${g.id} missing same-frame lifecycle eat`); assert.equal(ticks.filter((t) => t === spawnTick).length, 1, `${label}: duplicate same-frame lifecycle eat for ${g.id}`);
        assert.ok(ticks.every((t) => t === spawnTick), `${label}: late lifecycle eat for inactive ${g.id}`);
      }
    }
    per[label] = { crates, spawnEvent: spawnEv, goldEvents: scoped };
  }
  const [ca, cb] = [clients.A, clients.B], eatsA = eatOf(ca.delta.events), eatsB = eatOf(cb.delta.events), summary = {};
  for (const g of goldSpawns) {
    const a = per.A.crates[g.id], b = per.B.crates[g.id];
    const da = ca.delta.entities.find((e) => e?.id === g.id), db = cb.delta.entities.find((e) => e?.id === g.id);
    assert.equal(a.active, b.active, `A/B active agree for ${g.id}`); assert.equal(a.viewActive, b.viewActive, `A/B viewActive agree for ${g.id}`); assert.ok(nearGold(da?.x, db?.x) && nearGold(da?.z, db?.z), `A/B crate position agree for ${g.id}`);
    const ea = eatsA.filter((e) => e.entityId === g.id), eb = eatsB.filter((e) => e.entityId === g.id);
    assert.equal(ea.length, eb.length, `A/B eat count agree for ${g.id}`); if (ea.length === 1) assert.deepEqual(ea[0], eb[0], `A/B eat event identical for ${g.id}`); assert.equal(a.eaterId, b.eaterId, `A/B eater agree for ${g.id}`);
    if (!a.active && a.eaterId) { const ha = ca.view.holes[a.eaterId], hb = cb.view.holes[b.eaterId]; assert.deepEqual([ha?.goldCrates, ha?.score], [hb?.goldCrates, hb?.score], `A/B eater state agree for ${g.id}`); }
    summary[g.id] = { id: g.id, activeA: a.active, activeB: b.active, deltaActiveA: a.deltaActive, deltaActiveB: b.deltaActive, viewActiveA: a.viewActive, viewActiveB: b.viewActive, eaterIdA: a.eaterId, eaterIdB: b.eaterId, eatEventIdA: a.eatEventId, eatEventIdB: b.eatEventId, xA: da.x, xB: db.x, zA: da.z, zB: db.z, spawnTick, eatenSameFrame: a.active === false && b.active === false };
  }
  assert.deepEqual(per.A.spawnEvent, per.B.spawnEvent, 'A/B goldSpawn event identical');
  assert.deepEqual(per.A.goldEvents.map((x) => ({ frameTick: x.frameTick, event: x.event })), per.B.goldEvents.map((x) => ({ frameTick: x.frameTick, event: x.event })), 'A/B gold lifecycle identical');
  assert.equal(ca.view.goldActive, cb.view.goldActive, 'A/B goldActive equal');
  return { ok: true, crates: summary, spawnEventIds: { A: per.A.spawnEvent?.id ?? null, B: per.B.spawnEvent?.id ?? null } };
}

function makeGoldFixture() {
  const matchId = 'm_gold_selftest';
  const goldSpawns = [{ id: 'gold_01', x: 10, z: 2, rotY: 0 }, { id: 'gold_02', x: 20, z: -3, rotY: 0.7 }, { id: 'gold_03', x: 30, z: 4, rotY: 1.4 }];
  const crates = goldSpawns.map(({ id, x, z }) => ({ id, x, z }));
  const preview = { id: 101, tick: GOLD_PREVIEW_TICK, type: 'goldPreview', crates };
  const spawn = { id: 102, tick: GOLD_SPAWN_TICK, type: 'goldSpawn', crates };
  const eat = { id: 103, tick: GOLD_SPAWN_TICK, type: 'eat', holeId: 'seat_eater', entityId: 'gold_02', kind: 'gold', x: 20, z: -3, basePoints: GOLD_CRATE_SCORE, points: GOLD_CRATE_SCORE, multiplier: 1, combo: 0 };
  const entity = (g, active) => ({ id: g.id, active, x: g.x, z: g.z, rotY: g.rotY, respawnAt: 0 }), hole = (id, goldCrates, score) => ({ id, goldCrates, score });
  const entities = (activeOf) => Object.fromEntries(goldSpawns.map((g) => [g.id, entity(g, activeOf(g.id))]));
  const makeClient = () => ({
    delta: { type: 'delta', protocolVersion: 1, matchId, baseTick: GOLD_SPAWN_TICK - 1, tick: GOLD_SPAWN_TICK, phase: 'playing', goldActive: true, entities: goldSpawns.map((g) => entity(g, g.id !== 'gold_02')), events: [structuredClone(spawn), structuredClone(eat)] },
    view: { matchId, tick: GOLD_SPAWN_TICK, goldActive: true, entities: entities((id) => id !== 'gold_02'), holes: { seat_eater: hole('seat_eater', 2, 1420), seat_other: hole('seat_other', 0, 300) } },
    prevView: { matchId, tick: GOLD_SPAWN_TICK - 1, goldActive: false, entities: entities(() => false), holes: { seat_eater: hole('seat_eater', 1, 900), seat_other: hole('seat_other', 0, 300) } },
    goldEvents: [{ matchId, frameTick: GOLD_PREVIEW_TICK, event: structuredClone(preview) }, { matchId, frameTick: GOLD_SPAWN_TICK, event: structuredClone(spawn) }, { matchId, frameTick: GOLD_SPAWN_TICK, event: structuredClone(eat) }],
  });
  return { matchId, goldSpawns, clients: { A: makeClient(), B: makeClient() } };
}

function runGoldSpawnCriterionSelfTests() {
  const positive = assertGoldSpawnFrame(makeGoldFixture());
  assert.equal(positive.crates.gold_02.eatenSameFrame, true, 'positive fixture must model a same-frame eat');
  const both = (f, fn) => { fn(f.clients.A); fn(f.clients.B); }, deltaEat = (c) => c.delta.events.find((e) => e.type === 'eat'), lifeEat = (c) => c.goldEvents.find((x) => x.event.type === 'eat');
  const spawnEvents = (c) => [c.delta.events.find((e) => e.type === 'goldSpawn'), c.goldEvents.find((x) => x.event.type === 'goldSpawn').event];
  const cases = [
    ['missing goldSpawn event', (f) => both(f, (c) => { c.delta.events = c.delta.events.filter((e) => e.type !== 'goldSpawn'); c.goldEvents = c.goldEvents.filter((x) => x.event.type !== 'goldSpawn'); }), /exactly one delta goldSpawn/],
    ['missing crate in goldSpawn event', (f) => both(f, (c) => spawnEvents(c).forEach((e) => { e.crates = e.crates.filter((g) => g.id !== 'gold_03'); })), /delta goldSpawn crate ids/],
    ['missing delta entity for crate', (f) => both(f, (c) => { c.delta.entities = c.delta.entities.filter((e) => e.id !== 'gold_03'); }), /one delta entity for gold_03/],
    ['missing view entity for crate', (f) => both(f, (c) => { delete c.view.entities.gold_03; }), /view entity gold_03 present/],
    ['wrong gold ID in spawn event', (f) => both(f, (c) => spawnEvents(c).forEach((e) => { e.crates.find((g) => g.id === 'gold_03').id = 'gold_04'; })), /delta goldSpawn crate ids/],
    ['wrong gold ID in eat event', (f) => both(f, (c) => { deltaEat(c).entityId = 'gold_04'; lifeEat(c).event.entityId = 'gold_04'; }), /delta gold eat id gold_04/],
    ['eat event tick early (1799) in frame 1800 delta', (f) => both(f, (c) => { deltaEat(c).tick = GOLD_SPAWN_TICK - 1; const x = lifeEat(c); x.frameTick = GOLD_SPAWN_TICK - 1; x.event.tick = GOLD_SPAWN_TICK - 1; }), /delta gold eat tick for gold_02/],
    ['eat event tick late (1801) in frame 1800 delta', (f) => both(f, (c) => { deltaEat(c).tick = GOLD_SPAWN_TICK + 1; }), /delta gold eat tick for gold_02/],
    ['late eat at 1801 in lifecycle evidence for crate inactive at 1800', (f) => both(f, (c) => { const x = lifeEat(c); x.frameTick = GOLD_SPAWN_TICK + 1; x.event.tick = GOLD_SPAWN_TICK + 1; }), /inactive gold_02 missing same-frame lifecycle eat/],
    ['late extra lifecycle eat after same-frame eat', (f) => both(f, (c) => { const x = lifeEat(c); c.goldEvents.push({ matchId: f.matchId, frameTick: GOLD_SPAWN_TICK + 1, event: { ...structuredClone(x.event), id: x.event.id + 100, tick: GOLD_SPAWN_TICK + 1 } }); }), /late lifecycle eat for inactive gold_02/],
    ['missing eat event for inactive crate', (f) => both(f, (c) => { c.delta.events = c.delta.events.filter((e) => e.type !== 'eat'); c.goldEvents = c.goldEvents.filter((x) => x.event.type !== 'eat'); }), /inactive gold_02 missing same-frame eat/],
    ['duplicate eat event for same crate', (f) => both(f, (c) => { const ev = deltaEat(c); c.delta.events.push({ ...structuredClone(ev), id: ev.id + 100 }); }), /duplicate same-frame eat for gold_02/],
    ['active crate also has eat event', (f) => both(f, (c) => { const ev = deltaEat(c); c.delta.events.push({ ...structuredClone(ev), id: ev.id + 100, entityId: 'gold_01', x: 10, z: 2 }); }), /active gold_01 has no eat event/],
    ['inactive crate without eat event', (f) => both(f, (c) => { c.delta.entities.find((e) => e.id === 'gold_03').active = false; c.view.entities.gold_03.active = false; }), /inactive gold_03 missing same-frame eat/],
    ['wrong reward points on eat event', (f) => both(f, (c) => { deltaEat(c).points = 300; }), /delta gold eat score for gold_02/],
    ['wrong crate position in delta/view', (f) => both(f, (c) => { c.delta.entities.find((e) => e.id === 'gold_01').x += 1; c.view.entities.gold_01.x += 1; }), /delta gold_01 position/],
    ['delta and applied view disagree on active flag', (f) => both(f, (c) => { c.view.entities.gold_03.active = false; }), /delta\/view active agree for gold_03/],
    ['crate already active before spawn frame', (f) => both(f, (c) => { c.prevView.entities.gold_02.active = true; }), /crate gold_02 inactive at 1799/],
    ['delta 1800 missing on a client', (f) => { f.clients.A.delta = null; }, /delta at frame 1800 captured/],
    ['goldActive false in delta 1800', (f) => both(f, (c) => { c.delta.goldActive = false; }), /delta 1800 envelope\/base state/],
    ['eater goldCrates not incremented on client B', (f) => { f.clients.B.view.holes.seat_eater.goldCrates = 1; }, /eater seat_eater goldCrates count/],
    ['client B reports different eater for same crate', (f) => { const b = f.clients.B; deltaEat(b).holeId = 'seat_other'; lifeEat(b).event.holeId = 'seat_other'; b.view.holes.seat_eater = { id: 'seat_eater', goldCrates: 1, score: 900 }; b.view.holes.seat_other = { id: 'seat_other', goldCrates: 1, score: 820 }; }, /A\/B eat event identical/],
    ['client B active flag disagrees with client A', (f) => { const b = f.clients.B; b.delta.entities.find((e) => e.id === 'gold_01').active = false; b.view.entities.gold_01.active = false; const ev = { ...structuredClone(deltaEat(b)), id: deltaEat(b).id + 100, entityId: 'gold_01', x: 10, z: 2 }; b.delta.events.push(ev); b.view.holes.seat_eater.goldCrates = 3; b.view.holes.seat_eater.score = 1940; b.goldEvents.push({ matchId: f.matchId, frameTick: GOLD_SPAWN_TICK, event: structuredClone(ev) }); }, /A\/B active agree for gold_01/],
  ];
  const names = [];
  for (const [name, mutate, expected] of cases) { const f = makeGoldFixture(); mutate(f); assert.throws(() => assertGoldSpawnFrame(f), expected, `negative case "${name}"`); names.push(name); }
  return { positive: true, negativeCount: cases.length, negativeCases: names };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
if (!fs.existsSync(SERVER_ENTRY)) {
  console.log('SKIP: server/src/index.ts is not present in this checkout');
  process.exit(0);
}

console.log('\n[W0] deterministic gold-spawn frame criterion self-test');
const goldCriterionSelfTest = runGoldSpawnCriterionSelfTests();
console.log(`  ✓ same-frame-eat positive fixture accepted; ${goldCriterionSelfTest.negativeCount} negative cases rejected: ${goldCriterionSelfTest.negativeCases.join('; ')}`);

let serverProc = null;
let serverLog = '';
let vite = null;
const sessions = [];
let exitCode = 0;
try {
  serverProc = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: path.join(ROOT, 'server'),
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', HEARTBEAT_INTERVAL_MS: '0', BALANCE_RECORD_DIR: 'off' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProc.stdout.on('data', (d) => (serverLog += String(d)));
  serverProc.stderr.on('data', (d) => (serverLog += String(d)));
  await waitFor(async () => {
    if (serverProc.exitCode !== null) throw new Error(`server exited:\n${serverLog}`);
    try {
      return (await fetch(HEALTH)).ok;
    } catch {
      return false; // server process still starting up
    }
  }, 'server healthz', 20000, 100);
  console.log(`real server ready on 127.0.0.1:${PORT} (loopback, client-side FIFO delay queues, real WebSocket)`);

  vite = await createServer({
    root: ROOT, configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null },
  });
  const { OnlineSession, MemoryCredentialStore } = await vite.ssrLoadModule('/client/net/session.ts');

  const POLL_MS = 5;
  const POLL_INTERVAL = 5;

  function makeClient(label, name, colorId, seed) {
    const shaper = new LinkShaper(label, seed);
    const sockets = [];
    const events = { roundStarts: [], roundEnds: [] };
    const startSnapshots = [];
    const session = new OnlineSession({
      credentialStore: new MemoryCredentialStore(),
      transport: {
        url: WS_URL,
        factory: (url) => {
          const s = new DelayedSocket(url, shaper);
          sockets.push(s);
          return s;
        },
      },
      onRoundStart: (info) => {
        events.roundStarts.push(info);
        // Capture the authoritative state exactly as the round-start full snapshot installed it
        // (before any later delta can legitimately add points).
        const v = session.getAuthoritativeView();
        startSnapshots.push({
          matchId: info.matchId,
          tick: v ? v.tick : null,
          scores: v ? Object.fromEntries(Object.keys(v.holes).map((id) => [id, v.holes[id].score])) : {},
          allZero: v ? Object.values(v.holes).every((h) => h.score === 0) : false,
          resultAttached: v ? v.result !== null : null,
          eventsQueued: null,
        });
      },
      onRoundEnd: (res) => events.roundEnds.push(res),
    });
    const gold = { prevView: null, delta: null, view: null, events: [] };
    session.updateProfile({ name, colorId });
    const c = {
      label, name, shaper, sockets, events, startSnapshots, session,
      selfId: null, currentProfile: 'lobby(0ms)',
      lastDisplay: null, lastFrameAt: 0, frames: 0, driver: null,
      lastSim: null, firstWarnTick: null, firstSpawnTick: null, allGoldActiveAt: null,
      gold, displayGoldAtPreview: null, displayGoldAtSpawn: null,
      gesture: null, lastGestureDiag: null, eventsLog: [], connectionAnomalies: [],
    };
    shaper.onServerDelivered = (message) => {
      const { type, tick, matchId } = message;
      if (type === 'delta' && Array.isArray(message.events)) for (const event of message.events) if (isGoldLifecycleEvent(event)) gold.events.push({ matchId, frameTick: tick, event });
      if (type !== 'delta' && type !== 'full') return;
      if (tick === GOLD_SPAWN_TICK - 1) gold.prevView = session.getAuthoritativeView();
      else if (tick === GOLD_SPAWN_TICK) { gold.delta = message; gold.view = session.getAuthoritativeView(); }
      if (tick === GOLD_PREVIEW_TICK || tick === GOLD_SPAWN_TICK) driverTick(c);
    };
    c.press = (dx, dz) => session.setMoveInput(dx, dz);
    c.release = () => session.setMoveInput(0, 0);
    sessions.push(c);
    return c;
  }

  const A = makeClient('A', '疾风', 'pink', 1337);
  const B = makeClient('B', '慢半拍', 'mint', 7331);

  function driverTick(c) {
    const now = performance.now();
    const frame = c.session.sampleDisplay(now);
    if (!frame) return;
    c.frames += 1;
    c.lastFrameAt = now;
    const local = frame.sim.holes[0];
    c.lastDisplay = { x: local.x, z: local.z };
    c.lastSim = {
      mapSeed: frame.sim.mapSeed,
      mapVersion: frame.sim.mapVersion,
      lateWarned: frame.sim.lateWarned,
      lateSpawned: frame.sim.lateSpawned,
      lateWarnAt: frame.sim.lateWarnAt,
      lateSpawnAt: frame.sim.lateSpawnAt,
      tick: frame.tick,
    };
    if (frame.sim.lateWarned && c.firstWarnTick === null) c.firstWarnTick = frame.tick;
    if (frame.sim.lateSpawned && c.firstSpawnTick === null) c.firstSpawnTick = frame.tick;
    if (c.allGoldActiveAt === null && frame.sim.entities.gold_01 && frame.sim.entities.gold_02 && frame.sim.entities.gold_03 && frame.sim.entities.gold_01.active && frame.sim.entities.gold_02.active && frame.sim.entities.gold_03.active) {
      c.allGoldActiveAt = frame.tick;
    }
    if (frame.tick === GOLD_PREVIEW_TICK || frame.tick === GOLD_SPAWN_TICK) {
      const entities = Object.fromEntries(GOLD_IDS.map((id) => [id, typeof frame.sim.entities[id]?.active === 'boolean' ? { active: frame.sim.entities[id].active } : null]));
      const snap = { tick: frame.tick, lateWarned: frame.sim.lateWarned, lateSpawned: frame.sim.lateSpawned, goldActive: frame.goldActive, entities };
      c[frame.tick === GOLD_PREVIEW_TICK ? 'displayGoldAtPreview' : 'displayGoldAtSpawn'] = snap;
    }
    if (frame.events.length > 0 || frame.netEvents.length > 0) {
      const src = frame.netEvents.length > 0 ? frame.netEvents : frame.events;
      for (const ev of src) c.eventsLog.push({ matchId: frame.roundId, tick: frame.tick, type: ev.type });
    }
    const st = c.session.getViewState();
    if (c.watchConnection && st.connection !== 'connected') {
      c.connectionAnomalies.push({ at: now, connection: st.connection, phase: st.phase });
    }
    const g = c.gesture;
    if (g && g.active) {
      const view = c.session.getAuthoritativeView();
      const auth = view && view.holes ? view.holes[c.selfId] : null;
      const ack = view && view.acks ? view.acks[c.selfId] ?? 0 : 0;
      if (auth && !auth.alive) g.diedDuring = true;
      const dispD = Math.hypot(local.x - g.baseDisplay.x, local.z - g.baseDisplay.z);
      if (dispD > (g.maxDisplayDisp || 0)) g.maxDisplayDisp = dispD;
      if (g.displayAt === null && dispD >= 0.05) g.displayAt = now;
      // Ack timing is bound to THIS gesture: wait until the server acknowledges at least the first
      // input sequence emitted after the press (targetSeq = pre-press acks[self] + 1).
      if (g.ackAt === null && ack >= g.targetSeq) {
        g.ackAt = now;
        g.ackValue = ack;
      }
      if (auth) {
        const authD = Math.hypot(auth.x - g.authBase.x, auth.z - g.authBase.z);
        if (authD > (g.maxAuthDisp || 0)) g.maxAuthDisp = authD;
        if (g.authMoveAt === null && authD >= 0.05) g.authMoveAt = now;
      }
    }
  }
  function startDriver(c) {
    c.driver = setInterval(() => driverTick(c), POLL_INTERVAL);
  }
  function stopDriver(c) {
    if (c.driver !== null) {
      clearInterval(c.driver);
      c.driver = null;
    }
  }

  async function waitAlive(c, timeoutMs = 9000) {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      const v = c.session.getAuthoritativeView();
      const h = v && v.holes ? v.holes[c.selfId] : null;
      if (v && v.phase === 'playing' && h && h.alive) return true;
      await sleep(25);
    }
    return false;
  }
  async function waitSettled(c, timeoutMs = 4000) {
    const t0 = performance.now();
    let last = null;
    while (performance.now() - t0 < timeoutMs) {
      const view = c.session.getAuthoritativeView();
      const auth = view && view.holes ? view.holes[c.selfId] : null;
      const disp = c.lastDisplay;
      const diag = c.session.getPredictionDiagnostics();
      if (view && auth && disp) {
        const err = Math.hypot(disp.x - auth.x, disp.z - auth.z);
        last = { err, pending: diag.pendingCount, offset: diag.offsetMagnitude, v: Math.hypot(auth.vx, auth.vz), alive: auth.alive };
        if (!auth.alive) {
          // Dead holes do not move; convergence means display sits on the authoritative dead pose.
          if (diag.pendingCount === 0 && diag.offsetMagnitude === 0 && err < 0.02) return { ms: performance.now() - t0, timedOut: false, ...last };
        } else if (diag.pendingCount === 0 && diag.offsetMagnitude === 0 && last.v < 0.05 && err < 0.02) {
          return { ms: performance.now() - t0, timedOut: false, ...last };
        }
      }
      await sleep(8);
    }
    return { ms: performance.now() - t0, timedOut: true, ...(last ?? {}) };
  }

  function buildGestureDiagnostic(c, g, extra = {}) {
    const view = c.session.getAuthoritativeView();
    const auth = view && view.holes ? view.holes[c.selfId] : null;
    const disp = c.lastDisplay;
    const pred = c.session.getPredictionDiagnostics();
    const st = c.session.getViewState();
    const layout = view && view.layout ? view.layout : null;
    const bounds = layout ? layout.bounds : null;
    const upIdx = g.upIndexAtPress ?? c.shaper.upLog.length;
    const sentAfter = c.shaper.upLog.slice(upIdx);
    const inputsAfter = view ? sentAfter.filter((m) => m.type === 'input' && m.matchId === view.matchId) : [];
    const firstInput = inputsAfter[0] || null;
    const sentBefore = view ? c.shaper.upLog.slice(0, upIdx).filter((m) => m.type === 'input' && m.matchId === view.matchId) : [];
    const lastSeqBefore = sentBefore.reduce((mx, m) => Math.max(mx, m.seq || 0), 0);
    const lastSeqAfter = inputsAfter.length > 0 ? inputsAfter[inputsAfter.length - 1].seq : null;
    const safeInput = (m) => (m ? { seq: m.seq, moveX: m.moveX, moveZ: m.moveZ, queuedAt: m.queuedAt, at: m.at } : null);
    return {
      reason: extra.reason ?? null,
      client: c.label,
      profile: g.profile ?? g.label ?? c.currentProfile,
      round: layout ? { seed: layout.seed, mapSeed: layout.mapSeed, mapVersion: layout.mapVersion, mapLabel: layout.version } : null,
      tick: view ? view.tick : null,
      phase: st.phase,
      connection: st.connection,
      seat: view && Array.isArray(view.seats) ? (view.seats.find((s) => s.playerId === c.selfId)?.seat ?? null) : null,
      bounds: bounds ? { minX: bounds.minX, maxX: bounds.maxX, minZ: bounds.minZ, maxZ: bounds.maxZ } : null,
      direction: {
        requested: g.requestedDir ?? null,
        pressed: g.dx !== undefined && g.dz !== undefined ? [g.dx, g.dz] : null,
        substituted: Boolean(g.directionSubstituted),
        substitutionReason: g.directionSubstitutionReason ?? null,
        requestedClearance: g.directionRequestedClearance !== undefined ? round4(g.directionRequestedClearance) : null,
        chosenClearance: g.directionChosenClearance !== undefined ? round4(g.directionChosenClearance) : null,
      },
      start: g.pressAt === undefined ? null : {
        tick: g.startTick ?? null,
        auth: g.authBase ? { x: round4(g.authBase.x), z: round4(g.authBase.z), vx: round4(g.authVel?.vx ?? 0), vz: round4(g.authVel?.vz ?? 0) } : null,
        display: g.baseDisplay ? { x: round4(g.baseDisplay.x), z: round4(g.baseDisplay.z) } : null,
        displayFrameAgeMs: g.baseDisplayAgeMs !== undefined ? round4(g.baseDisplayAgeMs) : null,
        seqBefore: g.seqBefore ?? null,
        targetSeq: g.targetSeq ?? null,
        upLogIndex: g.upIndexAtPress ?? null,
      },
      end: {
        tick: view ? view.tick : null,
        auth: auth ? {
          x: round4(auth.x), z: round4(auth.z), vx: round4(auth.vx), vz: round4(auth.vz),
          r: round4(auth.r), alive: auth.alive, respawnAt: auth.respawnAt, shieldUntil: auth.shieldUntil,
        } : null,
        display: disp ? { x: round4(disp.x), z: round4(disp.z) } : null,
        ackSeqNow: view && view.acks ? view.acks[c.selfId] ?? 0 : null,
        displayAt: g.displayAt ?? null,
        ackAt: g.ackAt ?? null,
        ackValue: g.ackValue ?? null,
        authMoveAt: g.authMoveAt ?? null,
        maxDisplayDisp: round4(g.maxDisplayDisp ?? 0),
        maxAuthDisp: round4(g.maxAuthDisp ?? 0),
        diedDuring: Boolean(g.diedDuring),
      },
      wire: {
        firstInput: safeInput(firstInput),
        inputsAfterPressCount: inputsAfter.length,
        inputsAfterPress: inputsAfter.slice(0, 6).map(safeInput),
        lastSeqBeforePress: lastSeqBefore,
        lastSeqAfterPress: lastSeqAfter,
      },
      predictor: pred ? {
        initialized: pred.initialized,
        predicted: { x: round4(pred.predicted.x), z: round4(pred.predicted.z), vx: round4(pred.predicted.vx), vz: round4(pred.predicted.vz) },
        offsetMagnitude: round4(pred.offsetMagnitude),
        pendingCount: pred.pendingCount,
        ackSeq: pred.ackSeq,
        tick: pred.tick,
        alive: pred.alive,
        lastMode: pred.lastMode,
        lastError: round4(pred.lastError),
        corrections: pred.corrections,
        snaps: pred.snaps,
      } : null,
      ...extra,
    };
  }

  async function runGesture(c, label, dx, dz, holdMs = 300, options = {}) {
    if (!(await waitAlive(c, 9000))) return { valid: false, profile: label, reason: 'dead-at-start' };
    const preSettled = await waitSettled(c, 3500);
    const view = c.session.getAuthoritativeView();
    const auth = view && view.holes ? view.holes[c.selfId] : null;
    const stBefore = c.session.getViewState();
    if (!auth || !auth.alive || !c.lastDisplay) return { valid: false, profile: label, reason: 'dead-at-start', preSettled };
    const reqLen = Math.hypot(dx, dz) || 1;
    const reqUx = dx / reqLen;
    const reqUz = dz / reqLen;
    const gBase = { label, profile: label };
    if (preSettled.timedOut) {
      const diag = buildGestureDiagnostic(c, gBase, { reason: 'pre-settle-timeout', preSettled });
      c.lastGestureDiag = diag;
      return { valid: false, profile: label, reason: 'pre-settle-timeout', preSettled, diag };
    }
    if (stBefore.connection !== 'connected' || stBefore.phase !== 'playing' || view.phase !== 'playing') {
      const diag = buildGestureDiagnostic(c, gBase, { reason: 'not-live-for-input', preSettled });
      c.lastGestureDiag = diag;
      return { valid: false, profile: label, reason: 'not-live-for-input', preSettled, diag };
    }
    const bounds = view.layout && view.layout.bounds;
    if (!bounds || !Number.isFinite(bounds.minX) || !Number.isFinite(bounds.maxX) || !Number.isFinite(bounds.minZ) || !Number.isFinite(bounds.maxZ)) {
      const diag = buildGestureDiagnostic(c, gBase, { reason: 'missing-round-bounds', preSettled });
      c.lastGestureDiag = diag;
      return { valid: false, profile: label, reason: 'missing-round-bounds', preSettled, diag };
    }
    const preferredDirs = options.preferredDirs && options.preferredDirs.length > 0 ? options.preferredDirs : [{ x: reqUx, z: reqUz }];
    const choice = chooseGestureDirection(c, label, { x: reqUx, z: reqUz }, preferredDirs, bounds, auth, c.lastDisplay, { tick: view.tick });
    const pressDx = choice.dx;
    const pressDz = choice.dz;
    const pressAt = performance.now();
    const seqBefore = view.acks[c.selfId] ?? 0;
    const g = {
      active: true, pressAt, label, profile: label,
      requestedDir: [reqUx, reqUz],
      dx: pressDx, dz: pressDz,
      directionSubstituted: choice.substituted,
      directionSubstitutionReason: choice.reason,
      directionRequestedClearance: choice.requestedClearance,
      directionChosenClearance: choice.chosenClearance,
      baseDisplay: { x: c.lastDisplay.x, z: c.lastDisplay.z },
      authBase: { x: auth.x, z: auth.z },
      authVel: { vx: auth.vx, vz: auth.vz },
      startTick: view.tick,
      baseDisplayAgeMs: pressAt - c.lastFrameAt,
      seqBefore,
      // First input sequence that can be emitted for THIS press (no input is in flight after waitSettled).
      targetSeq: seqBefore + 1,
      upIndexAtPress: c.shaper.upLog.length,
      displayAt: null, ackAt: null, ackValue: null, authMoveAt: null,
      maxDisplayDisp: 0, maxAuthDisp: 0, diedDuring: false,
    };
    c.gesture = g;
    c.session.setMoveInput(pressDx, pressDz);
    await sleep(holdMs);
    const releaseAt = performance.now();
    c.session.setMoveInput(0, 0);
    const waitUntil = performance.now() + 2600;
    while (performance.now() < waitUntil && (g.displayAt === null || g.ackAt === null)) await sleep(6);
    g.active = false;
    const aliveAfter = (c.session.getAuthoritativeView().holes[c.selfId] || {}).alive !== false;
    const settled = await waitSettled(c, 4200);
    c.gesture = null;
    const makeDiag = (reason, extra = {}) => {
      const d = buildGestureDiagnostic(c, g, { reason, settled, ...extra });
      c.lastGestureDiag = d;
      return d;
    };
    // Being swallowed during a gesture stops local prediction; classify it as eaten (the existing
    // retryable game event), never as a missing-display anomaly. Real no-move/no-ack while alive
    // still fail below without retry.
    if (g.diedDuring || !aliveAfter) {
      const reason = g.ackAt === null ? 'eaten-no-ack' : 'eaten-during';
      return { valid: false, profile: label, reason, pressAt, dx: pressDx, dz: pressDz, diag: makeDiag(reason) };
    }
    if (g.displayAt === null) {
      return { valid: false, profile: label, reason: 'no-display-move', pressAt, dx: pressDx, dz: pressDz, diag: makeDiag('no-display-move') };
    }
    if (g.ackAt === null) {
      return { valid: false, profile: label, reason: 'no-ack', pressAt, dx: pressDx, dz: pressDz, diag: makeDiag('no-ack') };
    }
    const finalView = c.session.getAuthoritativeView();
    const finalAuth = finalView.holes[c.selfId];
    const finalDisp = c.lastDisplay;
    const diag = c.session.getPredictionDiagnostics();
    const settleError = Math.hypot(finalDisp.x - finalAuth.x, finalDisp.z - finalAuth.z);
    // Bind the ack sample to the wire: the FIRST input message delivered after this press must be
    // seq === targetSeq with a non-zero direction matching the pressed (dx, dz); it must have been
    // queued at/after the press and forwarded to the WebSocket before the measured ack arrived.
    const sentAfterPress = c.shaper.upLog.slice(g.upIndexAtPress);
    const inputsAfterPress = sentAfterPress.filter((m) => m.type === 'input' && m.matchId === finalView.matchId);
    const firstInput = inputsAfterPress[0] || null;
    const sentBeforePress = c.shaper.upLog.slice(0, g.upIndexAtPress).filter((m) => m.type === 'input' && m.matchId === finalView.matchId);
    const lastSeqBeforePress = sentBeforePress.reduce((mx, m) => Math.max(mx, m.seq || 0), 0);
    const ux = pressDx;
    const uz = pressDz;
    const firstIsNonZero = Boolean(firstInput) && (firstInput.moveX !== 0 || firstInput.moveZ !== 0);
    const directionMatches = Boolean(firstInput) && Math.abs(firstInput.moveX - ux) < 1e-6 && Math.abs(firstInput.moveZ - uz) < 1e-6;
    const ackBoundOk =
      Boolean(firstInput) &&
      firstInput.seq === g.targetSeq &&
      firstIsNonZero &&
      directionMatches &&
      lastSeqBeforePress < g.targetSeq &&
      typeof firstInput.queuedAt === 'number' &&
      firstInput.queuedAt >= pressAt - 2 &&
      firstInput.at >= firstInput.queuedAt - 2 &&
      g.ackValue !== null &&
      g.ackValue >= g.targetSeq &&
      g.ackAt >= firstInput.at - 2;
    if (!ackBoundOk) {
      const reason = !firstInput || firstInput.seq !== g.targetSeq || !firstIsNonZero ? 'first-input-not-gesture-seq' : !directionMatches ? 'first-input-direction-mismatch' : 'ack-not-bound-to-gesture-seq';
      return {
        valid: false, profile: label, pressAt, targetSeq: g.targetSeq, ackValue: g.ackValue, dx: pressDx, dz: pressDz,
        reason,
        firstInput: firstInput ? { seq: firstInput.seq, moveX: firstInput.moveX, moveZ: firstInput.moveZ, queuedAt: firstInput.queuedAt, at: firstInput.at } : null,
        diag: makeDiag(reason, { lastSeqBeforePress }),
      };
    }
    const finalDiag = buildGestureDiagnostic(c, g, { reason: null, settled });
    c.lastGestureDiag = finalDiag;
    return {
      valid: true, profile: label, pressAt, releaseAt, holdMs: releaseAt - pressAt,
      requestedDir: [reqUx, reqUz], directionSubstituted: choice.substituted, directionSubstitutionReason: choice.reason,
      firstSeq: g.targetSeq, seqBefore: g.seqBefore, ackValue: g.ackValue, ackBoundOk,
      firstDir: [firstInput.moveX, firstInput.moveZ], pressedDir: [ux, uz],
      firstNonZeroQueuedAt: firstInput.queuedAt,
      firstNonZeroDeliveredAt: firstInput.at,
      firstNonZeroSendMs: firstInput.queuedAt - pressAt,
      firstNonZeroWireMs: firstInput.at - pressAt,
      displayMs: g.displayAt - pressAt,
      ackMs: g.ackAt - pressAt,
      authMoveMs: g.authMoveAt !== null ? g.authMoveAt - pressAt : null,
      settleMs: settled.ms, settledOk: !settled.timedOut,
      settleError, pending: diag.pendingCount, offset: diag.offsetMagnitude,
    };
  }

  const retryLog = [];
  async function runPhase(c, label, targetCount, dirs, out) {
    c.currentProfile = label;
    let valid = 0;
    let attempts = 0;
    while (valid < targetCount && attempts < targetCount + 6) {
      attempts += 1;
      const dir = dirs[valid % dirs.length];
      const g = await runGesture(c, label, dir.x, dir.z, 300, { preferredDirs: dirs });
      if (g.valid) {
        if (!g.settledOk) {
          const diag = c.lastGestureDiag;
          lastFailureDiagnostic = diag;
          throw new Error(`anomaly: ${c.label} ${label} did not converge after release (${JSON.stringify(g)})\n  diagnostic: ${JSON.stringify(diag)}`);
        }
        out.push(g);
        valid += 1;
      } else if (g.reason.startsWith('dead') || g.reason === 'eaten-during' || g.reason === 'eaten-no-ack') {
        retryLog.push({ client: c.label, profile: label, reason: g.reason, diag: g.diag ?? null });
        await sleep(120);
      } else {
        // Missing display movement / missing ack / prediction preconditions are anomalies and must not be hidden.
        lastFailureDiagnostic = g.diag ?? c.lastGestureDiag ?? null;
        throw new Error(`anomaly: ${c.label} gesture failed on ${label}: ${g.reason}\n  diagnostic: ${JSON.stringify(lastFailureDiagnostic)}`);
      }
    }
    if (valid < targetCount) throw new Error(`anomaly: ${c.label} only completed ${valid}/${targetCount} gestures on ${label}`);
  }

  function setProfiles(aUp, aDown, aJu, aJd, bUp, bDown, bJu, bJd) {
    A.shaper.setDelay(aUp, aDown, aJu, aJd);
    B.shaper.setDelay(bUp, bDown, bJu, bJd);
  }

  function snapshotView(view) {
    // Everything authoritative except the per-client `you` block.
    return {
      protocolVersion: view.protocolVersion,
      roomId: view.roomId,
      matchId: view.matchId,
      tick: view.tick,
      phase: view.phase,
      holes: view.holes,
      entities: view.entities,
      pickups: view.pickups,
      goldPreview: view.goldPreview,
      goldActive: view.goldActive,
      acks: view.acks,
      lastEventId: view.lastEventId,
      result: view.result,
    };
  }

  // Comparison monitor: every 5 ms, when both clients hold the same tick, their authoritative
  // world snapshots must be deeply identical.
  const compare = {
    running: false,
    timer: null,
    comparedKeys: new Set(),
    comparedTicks: 0,
    comparedInRound1: 0,
    minTick: Infinity,
    maxTick: -Infinity,
    mismatches: [],
    round1MatchId: null,
    perRound: new Map(),
  };
  function compareTick() {
    if (!compare.running) return;
    const va = A.session.getAuthoritativeView();
    const vb = B.session.getAuthoritativeView();
    if (!va || !vb) return;
    if (va.tick !== vb.tick) return;
    const key = `${va.matchId}:${va.tick}`;
    if (compare.comparedKeys.has(key)) return;
    compare.comparedKeys.add(key);
    compare.comparedTicks += 1;
    const roundKey = va.matchId;
    compare.perRound.set(roundKey, (compare.perRound.get(roundKey) || 0) + 1);
    if (va.matchId === compare.round1MatchId) {
      compare.comparedInRound1 += 1;
      compare.minTick = Math.min(compare.minTick, va.tick);
      compare.maxTick = Math.max(compare.maxTick, va.tick);
    }
    const sa = snapshotView(va);
    const sb = snapshotView(vb);
    if (!isDeepStrictEqual(sa, sb)) {
      if (compare.mismatches.length < 5) compare.mismatches.push({ tick: va.tick, matchId: va.matchId });
    }
  }
  function startCompare() {
    compare.running = true;
    compare.timer = setInterval(compareTick, 5);
  }
  function stopCompare() {
    compare.running = false;
    if (compare.timer !== null) {
      clearInterval(compare.timer);
      compare.timer = null;
    }
  }

  // =========================================================================
  console.log('\n[W1] setup: real room, 8 seats with AI fill, 3 s countdown, start');
  A.session.createRoom();
  await waitFor(() => A.session.getViewState().phase === 'lobby', 'A lobby');
  const roomCode = A.session.getViewState().room.code;
  ok(/^[A-Z0-9]{6}$/.test(roomCode), 'server issued a six-character room code', roomCode);
  B.session.joinRoom(roomCode);
  await waitFor(() => B.session.getViewState().phase === 'lobby' && A.session.getViewState().room.members.length === 2, 'B joined');
  A.session.setAiFill(true);
  await waitFor(() => B.session.getViewState().room.aiFill === true && A.session.getViewState().room.aiFill === true, 'AI fill on both');
  A.session.setReady(true);
  B.session.setReady(true);
  await waitFor(() => A.session.getViewState().room.members.filter((m) => m.ready).length === 2, 'both ready');
  startDriver(A);
  startDriver(B);
  const tStartCommand = performance.now();
  A.session.startGame();
  await waitFor(() => A.session.getViewState().phase === 'countdown' && B.session.getViewState().phase === 'countdown', 'countdown');
  const tCountdown = performance.now();
  ok(A.session.getViewState().room.countdownEndsAt !== null && A.session.getViewState().room.countdownEndsAt - Date.now() > 1500, 'server countdown is running (~3 s)');
  await waitFor(() => A.session.getViewState().phase === 'playing' && B.session.getViewState().phase === 'playing', 'both playing', 8000, 20);
  const tPlaying0 = performance.now();
  A.selfId = A.events.roundStarts[0].selfId;
  B.selfId = B.events.roundStarts[0].selfId;
  const r1 = {
    matchId: A.events.roundStarts[0].matchId,
    seed: A.events.roundStarts[0].map.seed,
    mapSeed: A.events.roundStarts[0].map.mapSeed,
    mapVersion: A.events.roundStarts[0].map.mapVersion,
    mapLabel: A.events.roundStarts[0].map.version,
    blockThemes: A.events.roundStarts[0].map.blockThemes,
    roundNumber: A.events.roundStarts[0].roundNumber,
  };
  ok(A.events.roundStarts.length === 1 && B.events.roundStarts.length === 1 && B.events.roundStarts[0].matchId === r1.matchId, 'both clients start the same round 1', r1);
  ok(A.events.roundStarts[0].seats.length === 8 && A.events.roundStarts[0].seats.filter((s) => s.isHuman).length === 2 && B.events.roundStarts[0].map.seed === r1.seed, 'round 1 has 8 seats (2 humans + 6 AI) and matching map seed');
  ok(r1.mapSeed === r1.seed && Number.isFinite(r1.mapVersion) && A.events.roundStarts[0].map.mapVersion === B.events.roundStarts[0].map.mapVersion && A.events.roundStarts[0].map.mapSeed === B.events.roundStarts[0].map.mapSeed, 'map info carries the server layout seed and numeric map version on both clients', { seed: r1.seed, mapSeed: r1.mapSeed, mapVersion: r1.mapVersion, label: r1.mapLabel });
  ok(A.events.roundStarts[0].map.lateWarnAt > 85 && A.events.roundStarts[0].map.lateWarnAt < 85.1 && A.events.roundStarts[0].map.lateSpawnAt > 90 && A.events.roundStarts[0].map.lateSpawnAt < 90.1 && A.events.roundStarts[0].map.goldSpawns.length === 3, 'map info exposes the three online gold spawns and their late timings', A.events.roundStarts[0].map.goldSpawns);
  {
    const infoThemes = A.events.roundStarts[0].map.blockThemes;
    const serverThemes = A.session.getAuthoritativeView().layout.blockThemes;
    const themeKeys = infoThemes ? Object.keys(infoThemes) : [];
    ok(themeKeys.length > 0 && isDeepStrictEqual(infoThemes, serverThemes) && A.events.roundStarts[0].map.blockThemes !== serverThemes && themeKeys.every((k) => typeof infoThemes[k] === 'string' && ['grass', 'park', 'plaza', 'sweet', 'stone'].includes(infoThemes[k])), 'OnlineMapInfo preserves the server layout blockThemes (copy) alongside numeric mapVersion/mapSeed', { keys: themeKeys.length, sample: themeKeys.slice(0, 4).map((k) => [k, infoThemes[k]]), mapVersion: r1.mapVersion });
  }
  ok(A.selfId !== B.selfId && A.events.roundStarts[0].selfSeat !== B.events.roundStarts[0].selfSeat, 'each client is mapped to its own seat', { a: A.selfId, b: B.selfId });
  ok(tPlaying0 - tCountdown >= 2400, 'countdown lasted about 3 s before frame 0', Math.round(tPlaying0 - tCountdown));
  compare.round1MatchId = r1.matchId;
  A.watchConnection = true;
  B.watchConnection = true;
  startCompare();

  // Verify Shaper actually delays: no delay override yet, so set profiles right away.
  const gestures = { A: [], B: [] };
  const dirsA = [{ x: 1, z: 0 }, { x: -1, z: 0 }, { x: 0, z: 1 }, { x: 0, z: -1 }];
  const dirsB = [{ x: 0, z: 1 }, { x: 0, z: -1 }, { x: -1, z: 0 }, { x: 1, z: 0 }];

  // =========================================================================
  console.log('\n[W2] phase 1 — 50 ms RTT both clients (25 ms up + 25 ms down)');
  setProfiles(25, 25, 0, 0, 25, 25, 0, 0);
  A.currentProfile = 'p50-both';
  B.currentProfile = 'p50-both';
  await sleep(150); // let the new profile apply before the first press
  await Promise.all([runPhase(A, 'p50-both', 3, dirsA, gestures.A), runPhase(B, 'p50-both', 3, dirsB, gestures.B)]);
  ok(gestures.A.filter((g) => g.profile === 'p50-both').length === 3 && gestures.B.filter((g) => g.profile === 'p50-both').length === 3, '50 ms RTT: 3 gestures per client completed');

  // =========================================================================
  console.log('\n[W3] phase 2 — 150 ms RTT + ±20 ms jitter per direction (FIFO preserved)');
  setProfiles(75, 75, 20, 20, 75, 75, 20, 20);
  await sleep(120);
  await Promise.all([runPhase(A, 'p150-jitter-both', 3, dirsA, gestures.A), runPhase(B, 'p150-jitter-both', 3, dirsB, gestures.B)]);
  ok(gestures.A.filter((g) => g.profile === 'p150-jitter-both').length === 3 && gestures.B.filter((g) => g.profile === 'p150-jitter-both').length === 3, '150 ms RTT + jitter: 3 gestures per client completed');

  // =========================================================================
  console.log('\n[W4] phase 3 — 850 ms two-way stall, release queues in original order, recovery');
  const stall = await (async () => {
    // Keep the jittery 150 ms profile for realism; ensure both are idle & alive first.
    for (const c of [A, B]) {
      if (!(await waitAlive(c, 9000))) throw new Error(`anomaly: ${c.label} dead before stall`);
      const pre = await waitSettled(c, 3500);
      if (pre.timedOut) {
        const d = buildGestureDiagnostic(c, { profile: 'stall-850ms', label: 'stall-850ms' }, { reason: 'pre-stall-settle-timeout', pre });
        lastFailureDiagnostic = d;
        throw new Error(`anomaly: ${c.label} did not converge before stall: ${JSON.stringify(d)}`);
      }
      const hv = c.session.getAuthoritativeView();
      const h = hv && hv.holes ? hv.holes[c.selfId] : null;
      if (!h || !h.alive || !c.lastDisplay) throw new Error(`anomaly: ${c.label} not ready before stall`);
    }
    const upIndexBefore = { A: A.shaper.upLog.length, B: B.shaper.upLog.length };
    const tPause = performance.now();
    A.shaper.pause();
    B.shaper.pause();
    await sleep(60);
    const connectionsDuringPause = [A.session.getViewState().connection, B.session.getViewState().connection];
    const gs = {};
    for (const [c, reqDx, reqDz] of [[A, 1, 0], [B, 0, 1]]) {
      const view = c.session.getAuthoritativeView();
      const auth = view.holes[c.selfId];
      const bounds = view.layout.bounds;
      const choice = chooseGestureDirection(c, 'stall-850ms', { x: reqDx, z: reqDz }, [{ x: reqDx, z: reqDz }], bounds, auth, c.lastDisplay, { tick: view.tick });
      const dx = choice.dx;
      const dz = choice.dz;
      const seqBefore = view.acks[c.selfId] ?? 0;
      const pressAt = performance.now();
      const g = {
        active: true, pressAt, label: 'stall-850ms', profile: 'stall-850ms',
        requestedDir: [reqDx, reqDz], dx, dz,
        directionSubstituted: choice.substituted,
        directionSubstitutionReason: choice.reason,
        directionRequestedClearance: choice.requestedClearance,
        directionChosenClearance: choice.chosenClearance,
        baseDisplay: { x: c.lastDisplay.x, z: c.lastDisplay.z },
        authBase: { x: auth.x, z: auth.z },
        authVel: { vx: auth.vx, vz: auth.vz },
        startTick: view.tick,
        baseDisplayAgeMs: pressAt - c.lastFrameAt,
        seqBefore, targetSeq: seqBefore + 1, upIndexAtPress: c.shaper.upLog.length,
        displayAt: null, ackAt: null, ackValue: null, authMoveAt: null, displayAtBeforeResume: null,
        maxDisplayDisp: 0, maxAuthDisp: 0, diedDuring: false,
      };
      c.gesture = g;
      c.session.setMoveInput(dx, dz);
      gs[c.label] = g;
    }
    await sleep(170);
    A.session.setMoveInput(0, 0);
    B.session.setMoveInput(0, 0);
    // Hold the link down until 850 ms have elapsed since pause.
    const remaining = 850 - (performance.now() - tPause);
    if (remaining > 0) await sleep(remaining);
    const queuedAtResume = { A: A.shaper.queued(), B: B.shaper.queued() };
    for (const c of [A, B]) gs[c.label].displayAtBeforeResume = gs[c.label].displayAt !== null;
    const connAtResume = [A.session.getViewState().connection, B.session.getViewState().connection];
    const tResume = performance.now();
    A.shaper.resume();
    B.shaper.resume();
    const results = {};
    for (const c of [A, B]) {
      const g = gs[c.label];
      const deadline = performance.now() + 5000;
      while (performance.now() < deadline && g.ackAt === null) await sleep(6);
      g.active = false;
      const settled = await waitSettled(c, 4500);
      c.gesture = null;
      const view = c.session.getAuthoritativeView();
      const auth = view.holes[c.selfId];
      const disp = c.lastDisplay;
      const diag = c.session.getPredictionDiagnostics();
      const sentAfterPress = c.shaper.upLog.slice(g.upIndexAtPress);
      const inputsAfterPress = sentAfterPress.filter((m) => m.type === 'input' && m.matchId === view.matchId);
      const firstInput = inputsAfterPress[0] || null;
      const firstIsNonZero = Boolean(firstInput) && (firstInput.moveX !== 0 || firstInput.moveZ !== 0) && Math.abs(firstInput.moveX - g.dx) < 1e-6 && Math.abs(firstInput.moveZ - g.dz) < 1e-6;
      const ackBoundOk =
        Boolean(firstInput) &&
        firstInput.seq === g.targetSeq &&
        firstIsNonZero &&
        typeof firstInput.queuedAt === 'number' &&
        firstInput.queuedAt >= tPause - 2 &&
        firstInput.at >= tResume - 2 &&
        g.ackValue !== null &&
        g.ackValue >= g.targetSeq &&
        g.ackAt !== null &&
        g.ackAt >= firstInput.at - 2;
      results[c.label] = {
        queuedAtResume: queuedAtResume[c.label],
        firstSeq: g.targetSeq, ackValue: g.ackValue, ackBoundOk,
        firstDir: firstInput ? [firstInput.moveX, firstInput.moveZ] : null, pressedDir: [g.dx, g.dz],
        requestedDir: g.requestedDir, directionSubstituted: g.directionSubstituted,
        directionSubstitutionReason: g.directionSubstitutionReason,
        firstNonZeroQueuedAt: firstInput ? firstInput.queuedAt : null,
        firstNonZeroDeliveredAt: firstInput ? firstInput.at : null,
        firstNonZeroSendMs: firstInput ? Math.round((firstInput.queuedAt - g.pressAt) * 100) / 100 : null,
        firstNonZeroWireMs: firstInput ? Math.round((firstInput.at - g.pressAt) * 10) / 10 : null,
        firstSeqDeliveredAfterResume: Boolean(firstInput) && firstInput.at >= tResume - 2,
        displayMoveMs: g.displayAt !== null ? Math.round((g.displayAt - g.pressAt) * 10) / 10 : null,
        displayMovedBeforeResume: g.displayAt !== null && g.displayAt < tResume,
        ackAfterResumeMs: g.ackAt !== null ? Math.round((g.ackAt - tResume) * 10) / 10 : null,
        // ack for the zero vector was queued during the stall; it can only arrive after the queues resume.
        ackDuringStall: g.ackAt !== null && g.ackAt < tResume - 2,
        recovered: g.ackAt !== null && !settled.timedOut,
        settledMs: Math.round(settled.ms * 10) / 10,
        settleError: auth && disp ? Math.round(Math.hypot(disp.x - auth.x, disp.z - auth.z) * 1000) / 1000 : null,
        pending: diag.pendingCount,
        offset: diag.offsetMagnitude,
      };
    }
    return {
      pauseMs: Math.round((tResume - tPause) * 10) / 10,
      connectionsDuringPause, connAtResume, queuedAtResume, results,
      upIndexBefore,
    };
  })();
  ok(stall.pauseMs >= 840 && stall.pauseMs <= 1100, 'stall lasted about 850 ms', stall.pauseMs);
  ok(stall.connectionsDuringPause.every((c) => c === 'connected') && stall.connAtResume.every((c) => c === 'connected'), 'both clients stay connected through the 850 ms stall (no false heartbeat timeout)', stall);
  ok(stall.queuedAtResume.A.up > 0 && stall.queuedAtResume.A.down > 0 && stall.queuedAtResume.B.up > 0 && stall.queuedAtResume.B.down > 0, 'both directions queued packets on both clients while stalled', stall.queuedAtResume);
  for (const label of ['A', 'B']) {
    const r = stall.results[label];
    ok(r.displayMovedBeforeResume === true && r.displayMoveMs !== null, `${label}: local prediction still moves during the network stall`, r);
    ok(r.ackAfterResumeMs !== null && r.ackAfterResumeMs >= 0 && r.ackDuringStall === false, `${label}: authoritative ack arrives only after the queues resume`, r);
    ok(r.recovered && r.settleError !== null && r.settleError < 0.02 && r.pending === 0 && r.offset === 0, `${label}: after resume the round recovers and the display converges to authority`, r);
    ok(r.ackBoundOk === true && r.firstSeqDeliveredAfterResume === true && r.ackValue >= r.firstSeq, `${label}: stall ack sample is bound to the first input seq emitted by that press (delivered after resume, acknowledged after delivery)`, r);
    ok(Array.isArray(r.firstDir) && (r.firstDir[0] !== 0 || r.firstDir[1] !== 0) && Math.abs(r.firstDir[0] - r.pressedDir[0]) < 1e-6 && Math.abs(r.firstDir[1] - r.pressedDir[1]) < 1e-6 && r.firstNonZeroSendMs !== null && r.firstNonZeroSendMs <= 15, `${label}: stalled press queues its first non-zero input with the pressed direction immediately; it is only forwarded to the WebSocket after resume`, { dir: r.firstDir, sendMs: r.firstNonZeroSendMs, wireMs: r.firstNonZeroWireMs });
  }
  ok(A.shaper.upLog.length > stall.upIndexBefore.A && B.shaper.upLog.length > stall.upIndexBefore.B, 'queued client messages were delivered after resume, not dropped');
  ok(A.sockets.length === 1 && B.sockets.length === 1, 'no reconnect was needed during the stall', { a: A.sockets.length, b: B.sockets.length });

  // One normal jitter gesture after the stall.
  setProfiles(75, 75, 20, 20, 75, 75, 20, 20);
  await sleep(120);
  await Promise.all([runPhase(A, 'p150-jitter-after-stall', 1, [{ x: -1, z: 0 }], gestures.A), runPhase(B, 'p150-jitter-after-stall', 1, [{ x: 0, z: -1 }], gestures.B)]);

  // =========================================================================
  console.log('\n[W5] phase 4 — swapped: A slow (150 ms + jitter), B fast (50 ms)');
  setProfiles(75, 75, 20, 20, 25, 25, 0, 0);
  await sleep(120);
  await Promise.all([runPhase(A, 'swap-A-slow-B-fast', 3, dirsA, gestures.A), runPhase(B, 'swap-A-slow-B-fast', 3, dirsB, gestures.B)]);
  ok(true, 'swapped profiles round 1 completed (A slow, B fast)');

  // =========================================================================
  console.log('\n[W6] phase 5 — swapped back: A fast (50 ms), B slow (150 ms + jitter)');
  setProfiles(25, 25, 0, 0, 75, 75, 20, 20);
  await sleep(120);
  await Promise.all([runPhase(A, 'swap-A-fast-B-slow', 3, dirsA, gestures.A), runPhase(B, 'swap-A-fast-B-slow', 3, dirsB, gestures.B)]);
  ok(true, 'swapped profiles round 2 completed (A fast, B slow)');

  // Back to a calm 80 ms RTT link for the rest of the round; idle convergence checks.
  setProfiles(40, 40, 0, 0, 40, 40, 0, 0);
  await sleep(800);
  {
    const settledA = await waitSettled(A, 6000);
    const settledB = await waitSettled(B, 6000);
    ok(!settledA.timedOut && !settledB.timedOut, 'after all gestures and releases, both clients converge to authority (idle)', { a: settledA, b: settledB });
    ok(settledA.pending === 0 && settledA.offset === 0 && settledB.pending === 0 && settledB.offset === 0, 'no unacknowledged inputs or residual visual offset remain after input stops', { a: settledA, b: settledB });
  }

  // =========================================================================
  console.log('\n[W7] wait for the real 120 s round to finish; verify frozen identical results');
  await waitFor(() => A.session.getViewState().phase === 'result' && B.session.getViewState().phase === 'result', 'both result', 135000, 100);
  const tResult = performance.now();
  await sleep(250); // allow the 5 ms compare loop to observe final tick 2399 on both sides
  stopCompare();
  A.watchConnection = false;
  B.watchConnection = false;
  const resViewA = A.session.getViewState().result;
  const resViewB = B.session.getViewState().result;
  const viewA = A.session.getAuthoritativeView();
  const viewB = B.session.getAuthoritativeView();
  ok(viewA.tick === 2399 && viewB.tick === 2399 && viewA.phase === 'ended' && viewB.phase === 'ended', 'both clients end on authoritative tick 2399', { a: viewA.tick, b: viewB.tick });
  ok(viewA.matchId === r1.matchId && viewB.matchId === r1.matchId && resViewA.roundId === r1.matchId && resViewB.roundId === r1.matchId, 'both results belong to round 1');
  ok(resViewA.rows.length === 8 && resViewB.rows.length === 8, 'round 1 result ranks all 8 seats');
  ok(isDeepStrictEqual(viewA.result, viewB.result), 'frozen raw MatchResult (ranking, scores, winners) is deeply identical on both clients');
  // Rows carry viewer-specific fields (isSelf, and selfChampion/own isChampion depend on the viewer),
  // so compare the public ranking with isSelf stripped, then check each viewer's own row separately.
  const publicRows = (rows) => rows.map(({ isSelf: _isSelf, ...rest }) => rest);
  ok(isDeepStrictEqual(publicRows(resViewA.rows), publicRows(resViewB.rows)) && resViewA.championCount === resViewB.championCount, 'public ranking rows (isSelf stripped), champion count and tie info are identical on both clients');
  const rankOk = resViewA.rows.every((r) => r.rank === 1 + resViewA.rows.filter((o) => o.score > r.score).length);
  ok(rankOk, 'ranks equal 1 + number of strictly higher scores (ties share rank)', resViewA.rows.map((r) => [r.holeId, r.score, r.rank]));
  ok(resViewA.rows.filter((r) => r.isChampion).length === resViewA.championCount && resViewA.championCount >= 1, 'all top scorers are champions', { count: resViewA.championCount });
  const checkOwnRow = (label, client, resView, raw) => {
    const ownRows = resView.rows.filter((r) => r.isSelf);
    ok(ownRows.length === 1 && ownRows[0].holeId === client.selfId, `${label}: exactly one row is marked isSelf and it is the client's own seat`, ownRows);
    const own = ownRows[0];
    const rawEntry = raw.ranking.find((e) => e.playerId === client.selfId);
    const inWinners = Array.isArray(raw.winners) && raw.winners.includes(client.selfId);
    ok(rawEntry && own.rank === rawEntry.rank && own.score === rawEntry.score && own.holeId === rawEntry.playerId, `${label}: own row mirrors the frozen raw ranking entry for that seat`, { own, rawEntry });
    ok(own.isChampion === (rawEntry.rank === 1) && own.isChampion === inWinners, `${label}: own isChampion equals rank 1 and raw winners membership`, { isChampion: own.isChampion, rank: rawEntry.rank, inWinners });
    ok(resView.selfChampion === inWinners && resView.selfChampion === own.isChampion, `${label}: selfChampion equals raw winners membership and the own row flag`, { selfChampion: resView.selfChampion, inWinners, ownChampion: own.isChampion });
    ok(resView.championCount === raw.winners.length && resView.championCount === resView.rows.filter((r) => r.isChampion).length, `${label}: championCount equals raw winners length`, { championCount: resView.championCount, winners: raw.winners.length });
  };
  checkOwnRow('A', A, resViewA, viewA.result);
  checkOwnRow('B', B, resViewB, viewB.result);
  // selfChampion is viewer-specific: it must never be compared across clients for equality.
  ok(resViewA.selfChampion === viewA.result.winners.includes(A.selfId) && resViewB.selfChampion === viewB.result.winners.includes(B.selfId), 'each viewer\'s selfChampion follows its own seat in the raw winners (may legitimately differ between clients)', { a: resViewA.selfChampion, b: resViewB.selfChampion, winners: viewA.result.winners });
  // Idle local display equals authoritative pose on both clients at the end.
  const finalDispA = A.lastDisplay;
  const finalDispB = B.lastDisplay;
  const finalErrA = Math.hypot(finalDispA.x - viewA.holes[A.selfId].x, finalDispA.z - viewA.holes[A.selfId].z);
  const finalErrB = Math.hypot(finalDispB.x - viewB.holes[B.selfId].x, finalDispB.z - viewB.holes[B.selfId].z);
  ok(finalErrA < 0.02 && finalErrB < 0.02, 'final local display positions sit on authoritative poses', { a: finalErrA, b: finalErrB });
  // Frozen: nothing changes after the round.
  const frozenKey = JSON.stringify([viewA.tick, resViewA.rows.map((r) => [r.holeId, r.score, r.rank, r.buildingsEaten, r.holesEaten])]);
  await sleep(1300);
  ok(JSON.stringify([A.session.getAuthoritativeView().tick, A.session.getViewState().result.rows.map((r) => [r.holeId, r.score, r.rank, r.buildingsEaten, r.holesEaten])]) === frozenKey, 'result stays frozen after the round');
  ok(A.session.getViewState().result.rematchPending === false && B.session.getViewState().result.rematchPending === false, 'no rematch requested yet');
  ok(A.session.getViewState().error === null && B.session.getViewState().error === null, 'neither client recorded a server error during the whole round', { a: A.session.getViewState().error, b: B.session.getViewState().error });
  ok(A.firstWarnTick === 1700 && B.firstWarnTick === 1700 && A.firstSpawnTick === 1800 && B.firstSpawnTick === 1800, 'SimState lateWarned/lateSpawned flip exactly on authoritative frames 1700 (telegraph) and 1800 (spawn) on both clients', { a: [A.firstWarnTick, A.firstSpawnTick], b: [B.firstWarnTick, B.firstSpawnTick] });
  // Frame 1800: goldSpawn is emitted before city-item claims, so a crate may spawn and be eaten
  // within frame 1800. Validate delivered delta 1800 + the view applied right after it.
  const goldSpawnsR1 = A.events.roundStarts[0].map.goldSpawns;
  ok(Array.isArray(goldSpawnsR1) && goldSpawnsR1.map((g) => g.id).join(',') === GOLD_IDS.join(',') && isDeepStrictEqual(goldSpawnsR1, B.events.roundStarts[0].map.goldSpawns), 'round 1 declares exactly gold_01..gold_03 with identical spawn positions on both clients', goldSpawnsR1);
  const goldEvidence = (c) => ({ ...c.gold, goldEvents: c.gold.events });
  const goldFrame = assertGoldSpawnFrame({ matchId: r1.matchId, goldSpawns: goldSpawnsR1, clients: { A: goldEvidence(A), B: goldEvidence(B) } });
  ok(goldFrame.ok === true, 'frame 1800 authoritative delta and immediately applied view satisfy the per-crate gold spawn/eat criterion on both clients', goldFrame.crates);
  ok(
    [A, B].every((c) => {
      const p = c.displayGoldAtPreview, s = c.displayGoldAtSpawn;
      return Boolean(p && s) && p.tick === GOLD_PREVIEW_TICK && p.lateWarned === true && p.lateSpawned === false && p.goldActive === false && GOLD_IDS.every((id) => p.entities[id]?.active === false) &&
        s.tick === GOLD_SPAWN_TICK && s.lateWarned === true && s.lateSpawned === true && s.goldActive === true && GOLD_IDS.every((id) => s.entities[id]?.active === goldFrame.crates[id].activeA);
    }),
    'client display captured synchronously after authoritative frames 1700/1800 keeps late timing and per-crate active flags',
    { preview: { A: A.displayGoldAtPreview, B: B.displayGoldAtPreview }, spawn: { A: A.displayGoldAtSpawn, B: B.displayGoldAtSpawn }, authoritative: Object.fromEntries(GOLD_IDS.map((id) => [id, goldFrame.crates[id].activeA])) },
  );
  ok(
    Boolean(A.lastSim && B.lastSim) &&
      A.lastSim.mapSeed === r1.mapSeed && B.lastSim.mapSeed === r1.mapSeed &&
      A.lastSim.mapVersion === r1.mapVersion && B.lastSim.mapVersion === r1.mapVersion &&
      A.lastSim.lateWarned === true && B.lastSim.lateWarned === true && A.lastSim.lateSpawned === true && B.lastSim.lateSpawned === true &&
      Math.abs(A.lastSim.lateWarnAt - 85.05) < 1e-9 && Math.abs(A.lastSim.lateSpawnAt - 90.05) < 1e-9 &&
      Math.abs(B.lastSim.lateWarnAt - 85.05) < 1e-9 && Math.abs(B.lastSim.lateSpawnAt - 90.05) < 1e-9,
    'final SimState keeps the server mapSeed/mapVersion and late timing constants',
    { a: A.lastSim, b: B.lastSim, expected: { mapSeed: r1.mapSeed, mapVersion: r1.mapVersion } },
  );

  // Compare monitor summary.
  ok(compare.comparedKeys.size >= 400 && compare.comparedInRound1 >= 400, 'many same-tick authoritative snapshots were compared across both clients', { keys: compare.comparedKeys.size, round1: compare.comparedInRound1, range: [compare.minTick, compare.maxTick] });
  ok(compare.mismatches.length === 0, 'every same-tick authoritative snapshot is deeply identical (holes, entities, pickups, gold, acks, phase)', compare.mismatches);
  ok(compare.comparedKeys.has(`${r1.matchId}:2399`), 'the final tick 2399 snapshot was compared as well');
  ok(compare.minTick <= 30, 'same-tick comparison started near the beginning of the round', compare.minTick);

  // Wire order & anomaly checks (from the FIFO delay queues).
  const wire = { A: {}, B: {} };
  for (const c of [A, B]) {
    const key = c.label;
    const up = c.shaper.upLog;
    const down = c.shaper.downLog;
    const r1Inputs = up.filter((m) => m.type === 'input' && m.matchId === r1.matchId);
    let seqOk = r1Inputs.length > 0 && r1Inputs[0].seq === 1;
    for (let i = 1; i < r1Inputs.length; i++) if (r1Inputs[i].seq !== r1Inputs[i - 1].seq + 1) seqOk = false;
    const r1Down = down.filter((m) => m.type === 'full' || m.type === 'delta' || m.type === 'result');
    const fulls = r1Down.filter((m) => m.type === 'full');
    const deltas = r1Down.filter((m) => m.type === 'delta');
    const results = r1Down.filter((m) => m.type === 'result');
    // 120 s at 20 Hz = 2400 frames numbered 0..2399; tick 2399 is the last frame index, so a complete
    // round has exactly 2400 delta messages (not 2399).
    let chainOk = fulls.length === 1 && deltas.length === 2400;
    let prevTick = fulls.length === 1 ? fulls[0].tick : null;
    if (chainOk) {
      for (const d of deltas) {
        if (d.baseTick !== prevTick || d.tick !== prevTick + 1) {
          chainOk = false;
          break;
        }
        prevTick = d.tick;
      }
    }
    const requestFulls = up.filter((m) => m.type === 'requestFull').length;
    wire[key] = { inputMessages: r1Inputs.length, seqOk, fulls: fulls.length, deltas: deltas.length, results: results.length, chainOk, requestFulls, reconnectMessages: up.filter((m) => m.type === 'reconnect').length };
    ok(seqOk, `${key}: input messages reached the server in strict sequence order (no gaps/reordering)`, wire[key]);
    ok(chainOk && prevTick === 2399, `${key}: exactly 2400 deltas arrived in order for frames 0..2399 (2399 is the last frame number, not the count; baseTick→tick chain intact, no missing frame)`, wire[key]);
    ok(requestFulls === 0 && wire[key].reconnectMessages === 0 && c.sockets.length === 1 && c.connectionAnomalies.length === 0, `${key}: no BASE_MISMATCH/requestFull, no reconnect, connection stayed connected (FIFO link)`, wire[key]);
    ok(results.length === 1, `${key}: exactly one result envelope received`);
  }
  ok(A.shaper.stats.maxUpQueue >= 1 && A.shaper.stats.maxDownQueue >= 1 && A.shaper.stats.maxUpBufferMs >= 20 && A.shaper.stats.maxDownBufferMs >= 20, 'delay queues were actually exercised (buffers held packets)', { A: A.shaper.stats, B: B.shaper.stats });

  // =========================================================================
  console.log('\n[W8] latency statistics (input → local display data / authoritative ack)');
  const statsA = summarizeGestures(gestures.A);
  const statsB = summarizeGestures(gestures.B);
  const statsAll = summarizeGestures([...gestures.A, ...gestures.B]);
  const profileNames = [...new Set([...gestures.A, ...gestures.B].map((g) => g.profile))];
  const byProfile = {};
  for (const p of profileNames) {
    byProfile[p] = {
      A: summarizeGestures(gestures.A.filter((g) => g.profile === p)),
      B: summarizeGestures(gestures.B.filter((g) => g.profile === p)),
      all: summarizeGestures([...gestures.A, ...gestures.B].filter((g) => g.profile === p)),
    };
  }
  const printClient = (label, s) => {
    console.log(`  [${label}] ${fmtStat('display→move', s.displayMs)}`);
    console.log(`  [${label}] ${fmtStat('firstNonZero send (session→transport)', s.firstNonZeroSendMs)}`);
    console.log(`  [${label}] ${fmtStat('input→ack  ', s.ackMs)}`);
    console.log(`  [${label}] settle error (world units): max=${s.settleError.max}, pendingAfter max=${s.pendingAfter.max}, offsetAfter max=${s.offsetAfter.max}`);
  };
  printClient('all', statsAll);
  printClient('A', statsA);
  printClient('B', statsB);
  for (const p of profileNames) {
    console.log(`  profile ${p}:`);
    console.log(`    A ${fmtStat('display', byProfile[p].A.displayMs)} | ${fmtStat('ack', byProfile[p].A.ackMs)}`);
    console.log(`    B ${fmtStat('display', byProfile[p].B.displayMs)} | ${fmtStat('ack', byProfile[p].B.ackMs)}`);
  }
  ok(statsAll.displayMs.n >= 22 && statsAll.ackMs.n === statsAll.displayMs.n, 'both latency metrics have the same sample count (>= 22 valid gestures)', { display: statsAll.displayMs.n, ack: statsAll.ackMs.n });
  ok(statsAll.displayMs.n === statsA.displayMs.n + statsB.displayMs.n && statsA.displayMs.n === statsB.displayMs.n, 'each client contributed the same number of valid samples', { A: statsA.displayMs.n, B: statsB.displayMs.n });
  const allValidGestures = [...gestures.A, ...gestures.B].filter((g) => g.valid);
  ok(statsAll.ackBoundVerified === allValidGestures.length && statsA.ackBoundVerified === statsA.valid && statsB.ackBoundVerified === statsB.valid, 'every normal ack sample is bound to the first input seq emitted by its own press and verified in the client wire log', { verified: statsAll.ackBoundVerified, valid: allValidGestures.length, A: statsA.ackBoundVerified, B: statsB.ackBoundVerified });
  ok(allValidGestures.every((g) => g.firstSeq === g.seqBefore + 1 && g.ackValue >= g.firstSeq && g.ackBoundOk === true), 'per-gesture condition: firstSeq = pre-press acks[self]+1, delivered after press, ackValue >= firstSeq and acked after delivery', allValidGestures.slice(0, 3).map((g) => ({ firstSeq: g.firstSeq, seqBefore: g.seqBefore, ackValue: g.ackValue })));
  ok(allValidGestures.every((g) => (g.firstDir[0] !== 0 || g.firstDir[1] !== 0) && Math.abs(g.firstDir[0] - g.pressedDir[0]) < 1e-6 && Math.abs(g.firstDir[1] - g.pressedDir[1]) < 1e-6), 'the first input after each press carries the pressed non-zero direction (wire moveX/moveZ checked)', allValidGestures.slice(0, 3).map((g) => ({ firstDir: g.firstDir, pressedDir: g.pressedDir })));
  ok(statsAll.firstNonZeroSendMs.n === allValidGestures.length && statsAll.firstNonZeroSendMs.median <= 5 && statsAll.firstNonZeroSendMs.p95 <= 15, 'first non-zero intent is handed to the transport immediately at press (not after a 0-50 ms sampling slot wait)', statsAll.firstNonZeroSendMs);
  ok(statsAll.firstNonZeroWireMs.median >= statsAll.firstNonZeroSendMs.median, 'first non-zero input actually reaches the WebSocket after queuedAt (injected upstream delay applied)', { send: statsAll.firstNonZeroSendMs, wire: statsAll.firstNonZeroWireMs });
  ok(statsAll.displayMs.median < 120 && statsAll.displayMs.p95 < 250, 'local prediction moves the display quickly even under long RTT (median < 120 ms, p95 < 250 ms)', statsAll.displayMs);
  ok(statsAll.ackMs.median > statsAll.displayMs.median && statsAll.ackMs.p95 < 1500, 'authoritative ack arrives later than local prediction and stays well inside the stall-free link budget (< 1500 ms)', { ack: statsAll.ackMs, display: statsAll.displayMs });
  ok(statsAll.settleError.max < 0.02 && statsAll.pendingAfter.max === 0 && statsAll.offsetAfter.max === 0, 'every gesture converged after release: max display↔authority error < 0.02, no pending inputs, no residual offset', statsAll.settleError);
  // Slow links must show higher ack latency than fast links on the same client (swap proves it follows the link, not the seat).
  const aFast = [...gestures.A.filter((g) => g.profile === 'p50-both' || g.profile === 'swap-A-fast-B-slow')].map((g) => g.ackMs);
  const aSlow = [...gestures.A.filter((g) => g.profile === 'p150-jitter-both' || g.profile === 'p150-jitter-after-stall' || g.profile === 'swap-A-slow-B-fast')].map((g) => g.ackMs);
  const bFast = [...gestures.B.filter((g) => g.profile === 'p50-both' || g.profile === 'swap-A-slow-B-fast')].map((g) => g.ackMs);
  const bSlow = [...gestures.B.filter((g) => g.profile === 'p150-jitter-both' || g.profile === 'p150-jitter-after-stall' || g.profile === 'swap-A-fast-B-slow')].map((g) => g.ackMs);
  const medA = { fast: summarize(aFast).median, slow: summarize(aSlow).median };
  const medB = { fast: summarize(bFast).median, slow: summarize(bSlow).median };
  ok(medA.slow > medA.fast + 30 && medB.slow > medB.fast + 30, 'ack latency follows each client\'s current link profile (slow profile median > fast profile median + 30 ms)', { A: medA, B: medB });
  ok(statsA.displayMs.median < 120 && statsB.displayMs.median < 120, 'display-move latency is dominated by local prediction, not by the link (both clients)', { A: statsA.displayMs, B: statsB.displayMs });

  // =========================================================================
  console.log('\n[W9] 再来一局 → round 2 starts clean (no cross-round contamination)');
  const eventsBeforeRound2 = { A: A.eventsLog.length, B: B.eventsLog.length };
  const rematchGate = [A, B].map((c) => c.session.getAuthoritativeView().matchId);
  ok(rematchGate.every((m) => m === r1.matchId), 'still on round 1 match before rematch');
  A.session.rematch();
  await waitFor(() => A.session.getViewState().phase === 'lobby' && B.session.getViewState().phase === 'lobby', 'both back to lobby', 6000);
  await sleep(120);
  const lobby = A.session.getViewState().room;
  ok(lobby.code === roomCode && lobby.roundNumber === 2 && A.session.getViewState().result === null && B.session.getViewState().result === null, 'rematch returns both clients to the same room lobby (round 2), results cleared', { code: lobby.code, roundNumber: lobby.roundNumber });
  const lobbyCredA = A.session.getCredential();
  const lobbyCredB = B.session.getCredential();
  ok(
    lobbyCredA && lobbyCredB && lobbyCredA.lobby === true && lobbyCredB.lobby === true &&
      lobbyCredA.matchId === '' && lobbyCredB.matchId === '' && A.session.hasStoredCredential() && B.session.hasStoredCredential() &&
      A.session.getAuthoritativeView() === null && B.session.getAuthoritativeView() === null,
    'round 1 view is cleared and its credential converts to a lobby seat credential on both clients',
    { a: lobbyCredA, b: lobbyCredB },
  );
  ok(A.events.roundEnds.length === 1 && B.events.roundEnds.length === 1, 'round 1 finalized exactly once per client');
  // Configure a fast link for the short round 2 sanity gesture.
  setProfiles(25, 25, 0, 0, 25, 25, 0, 0);
  const hostId = lobby.hostId;
  const hostC = hostId === A.selfId ? A : B;
  const otherC = hostC === A ? B : A;
  otherC.session.setReady(true);
  hostC.session.setReady(true);
  await waitFor(() => A.session.getViewState().room.members.filter((m) => m.ready).length === 2 && B.session.getViewState().room.members.filter((m) => m.ready).length === 2, 'both ready for round 2');
  const eventsCountBeforeStart = { A: A.eventsLog.length, B: B.eventsLog.length };
  hostC.session.startGame();
  await waitFor(() => A.session.getViewState().phase === 'playing' && B.session.getViewState().phase === 'playing', 'round 2 playing', 9000, 20);
  await sleep(250);
  const r2InfoA = A.events.roundStarts[1];
  const r2InfoB = B.events.roundStarts[1];
  ok(A.events.roundStarts.length === 2 && B.events.roundStarts.length === 2 && r2InfoA.matchId === r2InfoB.matchId, 'round 2 starts on both clients', { m1: r1.matchId, m2: r2InfoA.matchId });
  ok(r2InfoA.matchId !== r1.matchId && r2InfoA.map.seed !== r1.seed && r2InfoB.map.seed === r2InfoA.map.seed, 'round 2 uses a new matchId and a new map seed', { m1: r1.matchId, m2: r2InfoA.matchId, s1: r1.seed, s2: r2InfoA.map.seed });
  ok(r2InfoA.roundNumber === 2 && r2InfoB.roundNumber === 2, 'round 2 reports round number 2');
  const v2A = A.session.getAuthoritativeView();
  const v2B = B.session.getAuthoritativeView();
  ok(A.startSnapshots.length === 2 && B.startSnapshots.length === 2, 'each client captured a snapshot at both round starts', { a: A.startSnapshots.length, b: B.startSnapshots.length });
  const s2A = A.startSnapshots[1];
  const s2B = B.startSnapshots[1];
  ok(s2A.allZero && s2B.allZero && Object.keys(s2A.scores).length === 8 && Object.keys(s2B.scores).length === 8 && s2A.scores[A.selfId] === 0 && s2B.scores[B.selfId] === 0, 'the round-2 full snapshot installs all 8 seats with zero score (no round-1 points carried over)', { a: s2A, b: s2B });
  ok(s2A.resultAttached === false && s2B.resultAttached === false && s2A.matchId === r2InfoA.matchId && s2B.matchId === r2InfoA.matchId, 'the round-2 full snapshot carries no round-1 result', { a: s2A, b: s2B });
  ok(v2A.matchId === r2InfoA.matchId && v2B.matchId === r2InfoA.matchId && v2A.tick < 60 && v2B.tick < 60, 'round 2 view starts from a fresh tick', { a: v2A.tick, b: v2B.tick });
  ok(v2A.result === null && v2B.result === null, 'round-1 result is not attached to the round-2 view', { a: v2A.result, b: v2B.result });
  ok(v2A.holes[A.selfId].score < 200 && v2B.holes[B.selfId].score < 200, 'round-2 human scores are only small fresh-start gains, never round-1 totals', { a: v2A.holes[A.selfId].score, b: v2B.holes[B.selfId].score, round1: [viewA.holes[A.selfId].score, viewB.holes[B.selfId].score] });
  ok(A.session.getCredential().matchId === r2InfoA.matchId && B.session.getCredential().matchId === r2InfoA.matchId, 'round 2 credential points to the new match');
  // Events emitted after round 2 started must never carry round 1's matchId, and round 1 events never reappear.
  const newEventsA = A.eventsLog.slice(eventsCountBeforeStart.A);
  const newEventsB = B.eventsLog.slice(eventsCountBeforeStart.B);
  ok(newEventsA.every((e) => e.matchId === r2InfoA.matchId) && newEventsB.every((e) => e.matchId === r2InfoA.matchId), 'events after round 2 start belong only to round 2 (no old-round events replayed)', { a: newEventsA.slice(0, 3), b: newEventsB.slice(0, 3) });
  ok(A.events.roundEnds.length === 1 && B.events.roundEnds.length === 1 && (A.session.getViewState().result === null || A.session.getViewState().result.roundId === r2InfoA.matchId), 'round 1 result is not re-applied during round 2');
  ok(A.connectionAnomalies.length === 0 && B.connectionAnomalies.length === 0, 'no connection anomalies were observed during the whole match');
  void eventsBeforeRound2;
  // One sanity gesture in round 2 on the fresh connection baseline.
  const r2Gestures = { A: [], B: [] };
  await Promise.all([runPhase(A, 'round2-50ms', 1, [{ x: 1, z: 0 }], r2Gestures.A), runPhase(B, 'round2-50ms', 1, [{ x: 0, z: 1 }], r2Gestures.B)]);
  ok(r2Gestures.A[0].valid && r2Gestures.B[0].valid && r2Gestures.A[0].settledOk && r2Gestures.B[0].settledOk, 'movement, ack and convergence work in round 2', { a: { display: r2Gestures.A[0].displayMs, ack: r2Gestures.A[0].ackMs }, b: { display: r2Gestures.B[0].displayMs, ack: r2Gestures.B[0].ackMs } });
  const r2InputsA = A.shaper.upLog.filter((m) => m.type === 'input' && m.matchId === r2InfoA.matchId);
  const r2InputsB = B.shaper.upLog.filter((m) => m.type === 'input' && m.matchId === r2InfoA.matchId);
  ok(r2InputsA.length >= 2 && r2InputsA[0].seq === 1 && r2InputsA.every((m, i) => i === 0 || m.seq === r2InputsA[i - 1].seq + 1), 'A: round 2 input sequence restarts at 1 and is contiguous', r2InputsA.map((m) => m.seq));
  ok(r2InputsB.length >= 2 && r2InputsB[0].seq === 1 && r2InputsB.every((m, i) => i === 0 || m.seq === r2InputsB[i - 1].seq + 1), 'B: round 2 input sequence restarts at 1 and is contiguous', r2InputsB.map((m) => m.seq));
  // Stop drivers & leave.
  stopDriver(A);
  stopDriver(B);
  A.session.leaveRoom();
  B.session.leaveRoom();
  await sleep(150);
  ok(A.session.getViewState().phase === 'entry' && B.session.getViewState().phase === 'entry', 'both clients leave cleanly');

  // =========================================================================
  // Report
  const substitutionCounts = {
    total: directionSubstitutions.length,
    A: directionSubstitutions.filter((r) => r.client === 'A').length,
    B: directionSubstitutions.filter((r) => r.client === 'B').length,
    byReason: directionSubstitutions.reduce((acc, r) => {
      acc[r.reason] = (acc[r.reason] || 0) + 1;
      return acc;
    }, {}),
  };
  console.log(`  direction substitutions at play bounds: ${substitutionCounts.total} (A=${substitutionCounts.A}, B=${substitutionCounts.B})`);
  const report = {
    generatedAt: new Date().toISOString(),
    measurement: {
      environment: 'loopback 127.0.0.1, real project server process + real WebSocket, latency injected by client-side FIFO delay queues',
      publicNetwork: false,
      drawingIncluded: false,
      displayMs: 'press → first sampleDisplay() frame whose local hole pose moved ≥ 0.05 world units (render data; excludes canvas/WebGL/renderer.sync)',
      ackMs: 'press → first applied authoritative delta whose acks[selfHoleId] >= targetSeq, where targetSeq = acks[selfHoleId] at press + 1 is the first input sequence emitted for this press (no display involved). Each gesture is bound and verified in the client wire log: the FIRST input message delivered after the press must have seq === targetSeq and a non-zero direction matching the pressed (dx,dz), queuedAt at/after the press, delivered before the measured ack, and ackValue >= targetSeq; samples failing this binding fail the test.',
      firstNonZeroSendMs: 'press → queuedAt of the first non-zero input (session handed it to the client transport, before injected upstream delay). Shows the immediate start does not wait for the next 20 Hz slot.',
      firstNonZeroWireMs: 'press → time the first non-zero input was actually forwarded to the WebSocket (queuedAt + injected upstream delay/jitter).',
      ackSeqBinding: 'targetSeq = acks[selfHoleId] + 1 at press; inputs are emitted only after the press (waitSettled guarantees pending=0 before pressing), so no historical ack can satisfy acks[selfHoleId] >= targetSeq. The stall gesture uses the same rule and additionally requires the first input to be delivered only after the queues resume.',
      directionSelection: 'Before each press, using the settled authoritative and display positions plus the round bounds, the requested direction is kept when its runway to the boundary is ≥ 0.5 world units; otherwise another direction is chosen (largest runway) and the substitution + reason are recorded. The 0.05 display-move threshold and all latency/convergence assertions are unchanged.',
      driverPollMs: POLL_MS,
      p95: 'nearest-rank',
      notes: 'Latency values include driver-loop quantization (≈5-8 ms on Node timers); world units are the game sim units.',
    },
    server: { port: PORT, heartbeatIntervalMs: 0, note: 'server-side heartbeat sweep disabled via env; client heartbeat (2 s ping / 6 s timeout) stayed active' },
    countdownMs: Math.round(tPlaying0 - tCountdown),
    round1: {
      matchId: r1.matchId, seed: r1.seed, mapSeed: r1.mapSeed, mapVersion: r1.mapVersion, mapLabel: r1.mapLabel, blockThemes: r1.blockThemes,
      lateObjective: { firstWarnTick: { A: A.firstWarnTick, B: B.firstWarnTick }, firstSpawnTick: { A: A.firstSpawnTick, B: B.firstSpawnTick }, goldSpawnFrame: GOLD_SPAWN_TICK, goldPreviewFrame: GOLD_PREVIEW_TICK, allThreeGoldCratesSimultaneouslyActiveFromTick: { A: A.allGoldActiveAt, B: B.allGoldActiveAt }, lateWarnAt: 85.05, lateSpawnAt: 90.05 },
      goldSpawnFrame: { tick: GOLD_SPAWN_TICK, spawnEventIds: goldFrame.spawnEventIds, crates: goldFrame.crates, displayAtPreview: { A: A.displayGoldAtPreview, B: B.displayGoldAtPreview }, displayAtSpawn: { A: A.displayGoldAtSpawn, B: B.displayGoldAtSpawn } },
      goldSpawnCriterionSelfTest: { positiveFixtureAccepted: goldCriterionSelfTest.positive, negativeFixtureCount: goldCriterionSelfTest.negativeCount, negativeCases: goldCriterionSelfTest.negativeCases },
      seats: 8, humans: 2, aiFill: 6,
      startedAtMs: Math.round(tResult - tPlaying0),
      comparedTicks: compare.comparedKeys.size,
      comparedTicksRound1: compare.comparedInRound1,
      comparedTickRange: [compare.minTick, compare.maxTick],
      mismatches: compare.mismatches,
      finalTick: viewA.tick,
      publicRanking: publicRows(resViewA.rows).map((r) => ({ holeId: r.holeId, name: r.name, rank: r.rank, score: r.score, buildingsEaten: r.buildingsEaten, holesEaten: r.holesEaten, isChampion: r.isChampion, tiedCount: r.tiedCount })),
      viewers: {
        A: { selfPlayerId: A.selfId, selfRowHoleId: resViewA.selfRow ? resViewA.selfRow.holeId : null, selfChampion: resViewA.selfChampion, inRawWinners: viewA.result.winners.includes(A.selfId) },
        B: { selfPlayerId: B.selfId, selfRowHoleId: resViewB.selfRow ? resViewB.selfRow.holeId : null, selfChampion: resViewB.selfChampion, inRawWinners: viewB.result.winners.includes(B.selfId) },
      },
      rawWinners: viewA.result.winners,
      championCount: resViewA.championCount,
      wire,
      shaper: { A: A.shaper.stats, B: B.shaper.stats },
    },
    latency: {
      firstNonZeroDispatch: {
        sendMs: statsAll.firstNonZeroSendMs,
        wireMs: statsAll.firstNonZeroWireMs,
        definition: 'sendMs = press → queuedAt (session→client transport, before injected up delay); wireMs = press → actual WebSocket forward (after injected up delay/jitter)',
      },
      ackSeqBinding: {
        normalGesturesValid: allValidGestures.length,
        normalGesturesAckBoundVerified: statsAll.ackBoundVerified,
        stallGesturesVerified: ['A', 'B'].filter((l) => stall.results[l].ackBoundOk === true && stall.results[l].firstSeqDeliveredAfterResume === true).length,
        perGestureFirstSeqRange: statsAll.firstSeqRange,
        rule: 'targetSeq = acks[selfHoleId] at press + 1; ackMs ends at first applied delta with acks[selfHoleId] >= targetSeq; wire log verified the FIRST input after press has seq === targetSeq, matching non-zero direction, queuedAt >= press, delivered before ack; stall gestures require delivery only after queues resume',
      },
      all: { displayMs: statsAll.displayMs, ackMs: statsAll.ackMs, authMoveMs: statsAll.authMoveMs, settleMs: statsAll.settleMs, settleError: statsAll.settleError },
      A: statsA, B: statsB,
      byProfile: Object.fromEntries(profileNames.map((p) => [p, { A: byProfile[p].A, B: byProfile[p].B, all: byProfile[p].all }])),
      slowVsFastAckMedianMs: { A: medA, B: medB },
    },
    directionSelection: {
      minRunway: MIN_GESTURE_RUNWAY,
      displayMoveThreshold: 0.05,
      counts: substitutionCounts,
      substitutions: directionSubstitutions,
    },
    stall,
    retries: retryLog,
    round2: {
      matchId: r2InfoA.matchId, seed: r2InfoA.map.seed, tickAtCheck: v2A.tick, roundNumber: r2InfoA.roundNumber,
      gestureA: { displayMs: r2Gestures.A[0].displayMs, ackMs: r2Gestures.A[0].ackMs, settleError: r2Gestures.A[0].settleError },
      gestureB: { displayMs: r2Gestures.B[0].displayMs, ackMs: r2Gestures.B[0].ackMs, settleError: r2Gestures.B[0].settleError },
      inputSeqA: r2InputsA.map((m) => m.seq), inputSeqB: r2InputsB.map((m) => m.seq),
    },
  };
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
  console.log(`\nreport written to ${path.relative(ROOT, REPORT_PATH)}`);
  console.log(`LIVE WEAK-NETWORK PASS — ${passed} checks (1 full 120 s round + rematch sanity; not a public-network measurement)`);
} catch (err) {
  exitCode = 1;
  console.error('\nLIVE WEAK-NETWORK FAIL');
  console.error(err?.stack || err);
  if (lastFailureDiagnostic) {
    try {
      console.error('--- failure diagnostic (seed/positions/direction/velocity/seq/ack; no room credentials) ---\n' + JSON.stringify(lastFailureDiagnostic, null, 2));
    } catch {
      /* diagnostics only */
    }
  }
  try {
    if (typeof serverLog === 'string' && serverLog.trim()) console.error('--- server log (tail) ---\n' + serverLog.slice(-2000));
  } catch {
    /* diagnostics only */
  }
} finally {
  for (const c of sessions) {
    try {
      if (c.driver !== null) clearInterval(c.driver);
      c.session.destroy();
    } catch {
      /* ignore */
    }
  }
  if (vite) await vite.close();
  if (serverProc && serverProc.exitCode === null) {
    serverProc.kill('SIGTERM');
    await sleep(300);
    if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
  }
  process.exit(exitCode);
}
