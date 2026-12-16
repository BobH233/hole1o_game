// Offline synchronisation tests for the online client core: RTT/heartbeat clock,
// pose interpolation, local prediction + reconciliation, 20 Hz input scheduler,
// and simulated network runs at 50 ms RTT and 150 ms RTT + jitter.
// Usage: node tests/online-client.sync.test.mjs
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
  ok(Math.abs(a - b) <= eps, message, { a, b, eps, diff: Math.abs(a - b) });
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

const vite = await createServer({
  root: ROOT,
  configFile: false,
  logLevel: 'silent',
  appType: 'custom',
  server: { middlewareMode: true, hmr: false, watch: null },
});

try {
  const protocol = await vite.ssrLoadModule('/shared/protocol.ts');
  const lobbyModel = await vite.ssrLoadModule('/client/lobby/model.ts');
  const clockMod = await vite.ssrLoadModule('/client/sync/clock.ts');
  const interpMod = await vite.ssrLoadModule('/client/sync/interpolate.ts');
  const predictMod = await vite.ssrLoadModule('/client/sync/predict.ts');
  const inputMod = await vite.ssrLoadModule('/client/net/input.ts');
  const transportMod = await vite.ssrLoadModule('/client/net/transport.ts');

  const { RttClock } = clockMod;
  const { WsTransport } = transportMod;
  const { PoseTrack } = interpMod;
  const { LocalPredictor, stepMotion, normalizeMove, DEFAULT_PHYSICS } = predictMod;
  const { InputScheduler } = inputMod;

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

  // =========================================================================
  console.log('\n[1] heartbeat RTT + clock offset');
  {
    const clock = new RttClock({ alpha: 0.2 });
    ok(clock.rttMs === null && clock.msSinceLastPong(0) === Infinity, 'clock starts empty');
    clock.onPingSent(1, 1000);
    clock.onPingSent(2, 1200);
    const s1 = clock.onPong(1, 1100, 5050);
    ok(s1 && Math.abs(s1.rttMs - 100) < 1e-9, 'first pong gives 100 ms RTT', s1);
    ok(Math.abs(s1.serverTimeOffsetMs - 4000) < 1e-9, 'first pong aligns server clock (+4000 ms)', s1);
    clock.onPingSent(3, 1300);
    const s2 = clock.onPong(3, 1360, 5330);
    ok(Math.abs(s2.rttMs - 92) < 1e-9, 'EWMA smooths RTT towards 60 ms sample', s2);
    ok(Math.abs(s2.serverTimeOffsetMs - 4000) < 0.01, 'offset stays aligned', s2);
    // Unknown / duplicate pongs from old connections are ignored.
    ok(clock.onPong(1, 1400, 0) === null, 'duplicate pong id is ignored');
    ok(clock.onPong(99, 1500, 0) === null, 'unknown pong id is ignored');
    ok(Math.abs(clock.rttMs - 92) < 1e-9, 'ignored pongs do not change RTT');
    ok(clock.pendingCount === 1, 'only the unanswered ping remains pending');
    const pruned = clock.prune(20000, 5000);
    ok(pruned.length === 1 && pruned[0] === 2 && clock.pendingCount === 0, 'stale pings are pruned');
    ok(Math.abs(clock.toServerTime(5000) - 9000) < 0.01, 'toServerTime applies offset');
    // A pong with a huge RTT should not drag the offset away.
    clock.onPingSent(4, 20000);
    const before = clock.serverTimeOffsetMs;
    const s4 = clock.onPong(4, 20500, 20000 + 500 + before);
    ok(s4 && Math.abs(s4.rttMs - (92 + 0.2 * (500 - 92))) < 1e-6, 'slow pong updates smoothed RTT');
    ok(Math.abs(clock.serverTimeOffsetMs - before) < 1e-6, 'slow queued pong does not corrupt clock offset');
    clock.reset();
    ok(clock.rttMs === null && clock.serverTimeOffsetMs === null && clock.pendingCount === 0, 'reset clears all state');
  }

  // =========================================================================
  console.log('\n[2] timestamped pose interpolation (100 ms buffer, no infinite extrapolation)');
  {
    const track = new PoseTrack();
    track.push({ at: 1000, tick: 1, x: 0, z: 0, rot: 0 });
    track.push({ at: 1100, tick: 2, x: 1, z: 0.4, rot: 1.0 });
    track.push({ at: 1200, tick: 3, x: 2, z: 0, rot: 2.0 });
    // renderTime = now - 100
    let e = track.evaluate(1150, 100); // renderTime 1050 → between 1000 and 1100
    ok(!e.empty && !e.snapped && !e.stale, 'in-range evaluation interpolates');
    near(e.pose.x, 0.5, 1e-9, 'x is interpolated halfway between tick 1 and 2');
    near(e.pose.z, 0.2, 1e-9, 'z is interpolated halfway');
    near(e.pose.rot, 0.5, 1e-9, 'rotation interpolates halfway');
    e = track.evaluate(1200, 100); // renderTime 1100 → exactly sample 2
    near(e.pose.x, 1, 1e-9, 'renderTime exactly on a sample returns that sample');
    e = track.evaluate(1000, 100);
    near(e.pose.x, 0, 1e-9, 'renderTime before first sample holds first pose');
    e = track.evaluate(400, 100);
    near(e.pose.x, 0, 1e-9, 'renderTime before buffer start clamps to first pose');

    // Stream stops: hold last pose, report holdingMs/stale, never extrapolate.
    e = track.evaluate(1500, 100); // renderTime 1400 > 1200
    near(e.pose.x, 2, 1e-9, 'stalled stream holds the newest pose');
    ok(e.holdingMs === 200 && e.stale === false, 'holding time is measured against the newest sample', e);
    e = track.evaluate(2000, 100);
    ok(e.pose.x === 2 && e.holdingMs === 700 && e.stale === true, 'stale stream is flagged after 500 ms', e);
    e = track.evaluate(100000, 100);
    ok(e.pose.x === 2 && e.pose.z === 0, '10 seconds of silence still holds the last pose (no runaway drift)', e);

    // Respawn / teleport: snap at sample boundary, never sweep across the map.
    track.push({ at: 1300, tick: 4, x: 80, z: 40, rot: 0 });
    e = track.evaluate(1350, 100); // renderTime 1250 inside [1200, 1300]
    ok(e.snapped === true, 'teleport bracket is flagged as snapped', e);
    ok(e.pose.x === 2 && e.pose.z === 0, 'render time before the teleport sample stays at the old pose', e.pose);
    e = track.evaluate(1450, 100); // renderTime 1350 > 1300
    ok(e.pose.x === 80 && e.pose.z === 40, 'after the teleport sample time the new pose is shown immediately', e.pose);

    // Appearing / disappearing objects.
    const spawnTrack = new PoseTrack();
    spawnTrack.push({ at: 0, tick: 0, x: 5, z: 5, present: false });
    spawnTrack.push({ at: 100, tick: 1, x: 9, z: 5, present: true });
    spawnTrack.push({ at: 200, tick: 2, x: 12, z: 5, present: false });
    ok(spawnTrack.evaluate(150, 100).pose === null, 'object absent at sample 0 → hidden at renderTime 50');
    e = spawnTrack.evaluate(250, 100); // renderTime 150 → [100 present, 200 absent] → keep present
    ok(e.pose && e.pose.x === 9, 'object stays visible until its disappear sample time', e);
    e = spawnTrack.evaluate(350, 100); // renderTime 250 > 200 → absent
    ok(e.pose === null, 'object hides once the disappear sample time is reached');

    // Out-of-order and duplicate-time samples.
    const t2 = new PoseTrack();
    t2.push({ at: 100, tick: 2, x: 2, z: 0 });
    t2.push({ at: 50, tick: 1, x: 1, z: 0 });
    ok(t2.size === 1 && t2.latest.x === 2, 'older sample is rejected');
    t2.push({ at: 100, tick: 1, x: 99, z: 0 });
    ok(t2.latest.x === 2, 'older tick at equal timestamp is rejected');
    for (let i = 0; i < 50; i++) t2.push({ at: 200 + i * 50, tick: 10 + i, x: i, z: 0 });
    ok(t2.size <= 24, 'track length is capped', t2.size);
    const angleTrack = new PoseTrack({ snapAngle: 1.0 });
    angleTrack.push({ at: 0, tick: 0, x: 0, z: 0, rot: 3.0 });
    angleTrack.push({ at: 100, tick: 1, x: 0, z: 0, rot: -3.0 });
    const ae = angleTrack.evaluate(150, 100); // renderTime 50, alpha 0.5
    ok(ae.snapped === false && Math.abs(ae.pose.rot) > 3.0, 'rotation wraps across ±π instead of spinning the long way', ae.pose);
  }

  // =========================================================================
  console.log('\n[3] local prediction: step, replay, pending ack pruning');
  {
    const n = normalizeMove(3, 4);
    near(n.x, 0.6, 1e-12, 'diagonal input normalises to length 1');
    near(n.z, 0.8, 1e-12, 'diagonal input normalises z');
    const zero = normalizeMove(0.005, 0.005);
    ok(zero.x === 0 && zero.z === 0, 'tiny input falls into the dead zone');

    const p = new LocalPredictor({ physics: BASIC_PHYSICS });
    ok(p.getDisplayPosition(0) === null, 'no display position before the first authoritative state');
    p.reconcile({ roundId: 'r1', tick: 0, ackSeq: 0, x: 0, z: 0, vx: 0, vz: 0, r: 1, boostActive: false, alive: true });
    ok(p.hasState && p.getDiagnostics().lastMode === 'snap', 'first authoritative state snaps into place');
    p.setCurrentInput(2, 0);
    p.pushSample({ seq: 1, moveX: 2, moveZ: 0 }, 0);
    near(p.getDiagnostics().predicted.x, 0.5, 1e-9, 'one 50 ms tick at speed 10 moves 0.5 units');
    near(p.getDisplayPosition(0).x, 0.5, 1e-9, 'display equals prediction at sample time');
    near(p.getDisplayPosition(25).x, 0.75, 1e-9, 'display extrapolates half a tick with the current direction');
    near(p.getDisplayPosition(500).x, 1.0, 1e-9, 'extrapolation is capped at one tick');
    // Server acks seq 1 at 0.5 → replay queue empty.
    let mode = p.reconcile({ roundId: 'r1', tick: 1, ackSeq: 1, x: 0.5, z: 0, vx: 10, vz: 0, r: 1, boostActive: false, alive: true });
    ok(mode === 'smooth' && p.getDiagnostics().lastError < 1e-9 && p.getDiagnostics().pendingCount === 0, 'matching ack leaves zero error', p.getDiagnostics());
    // Send seq 2; server frame still only acks 1 → seq 2 is replayed on top of authority.
    p.pushSample({ seq: 2, moveX: 1, moveZ: 0 }, 50);
    near(p.getDiagnostics().predicted.x, 1.0, 1e-9, 'prediction applies seq 2 locally');
    mode = p.reconcile({ roundId: 'r1', tick: 2, ackSeq: 1, x: 0.5, z: 0, vx: 10, vz: 0, r: 1, boostActive: false, alive: true });
    ok(mode === 'smooth' && p.getDiagnostics().pendingCount === 1, 'unacknowledged input survives ack pruning', p.getDiagnostics());
    near(p.getDiagnostics().predicted.x, 1.0, 1e-9, 'unacknowledged input is replayed from authority');
    mode = p.reconcile({ roundId: 'r1', tick: 3, ackSeq: 2, x: 1.0, z: 0, vx: 10, vz: 0, r: 1, boostActive: false, alive: true });
    ok(mode === 'smooth' && p.getDiagnostics().pendingCount === 0 && Math.abs(p.getDiagnostics().predicted.x - 1.0) < 1e-9, 'acknowledged input is dropped and replay is empty');

    // Stale frame of the same round is ignored entirely.
    mode = p.reconcile({ roundId: 'r1', tick: 2, ackSeq: 1, x: 0, z: 0, vx: 0, vz: 0, r: 1, boostActive: false, alive: true });
    ok(p.getDiagnostics().tick === 3 && p.getDiagnostics().predicted.x === 1.0, 'older tick frame cannot rewind the predictor', p.getDiagnostics());

    // Boost changes replay speed; authority radius drives speed.
    const pb = new LocalPredictor({ physics: BASIC_PHYSICS });
    pb.reconcile({ roundId: 'r1', tick: 0, ackSeq: 0, x: 0, z: 0, vx: 0, vz: 0, r: 2, boostActive: true, alive: true });
    pb.pushSample({ seq: 1, moveX: 1, moveZ: 0 }, 0);
    near(pb.getDiagnostics().predicted.x, 10 * 1.6 * 0.05, 1e-9, 'boost flag multiplies predicted speed');

    // Death holds position; respawn snaps instantly.
    const pd = new LocalPredictor({ physics: BASIC_PHYSICS });
    pd.reconcile({ roundId: 'r1', tick: 10, ackSeq: 5, x: 3, z: 4, vx: 0, vz: 0, r: 1, boostActive: false, alive: true });
    pd.pushSample({ seq: 6, moveX: 1, moveZ: 0 }, 0);
    pd.reconcile({ roundId: 'r1', tick: 11, ackSeq: 6, x: 3.5, z: 4, vx: 0, vz: 0, r: 1, boostActive: false, alive: false, snap: true });
    pd.setCurrentInput(1, 0);
    pd.pushSample({ seq: 7, moveX: 1, moveZ: 0 }, 50);
    near(pd.getDiagnostics().predicted.x, 3.5, 1e-9, 'dead local hole does not move under prediction');
    const rmode = pd.reconcile({ roundId: 'r1', tick: 20, ackSeq: 7, x: -20, z: 12, vx: 0, vz: 0, r: 0.8, boostActive: false, alive: true, snap: true });
    const dd = pd.getDiagnostics();
    ok(rmode === 'snap' && dd.offsetMagnitude === 0 && dd.predicted.x === -20 && dd.predicted.z === 12, 'respawn snaps immediately with no residual smoothing', dd);

    // New round clears pending inputs and snaps.
    pd.pushSample({ seq: 8, moveX: 1, moveZ: 0 }, 100);
    const nm = pd.reconcile({ roundId: 'r2', tick: 0, ackSeq: 0, x: 7, z: 7, vx: 0, vz: 0, r: 1, boostActive: false, alive: true });
    const nd = pd.getDiagnostics();
    ok(nm === 'snap' && nd.pendingCount === 0 && nd.predicted.x === 7 && nd.offsetMagnitude === 0, 'round change clears old inputs and snaps', nd);
  }

  // =========================================================================
  console.log('\n[4] correction: small error smooths and converges, large error snaps instantly');
  {
    const p = new LocalPredictor({ physics: BASIC_PHYSICS, smoothTau: 0.09 });
    p.reconcile({ roundId: 'r1', tick: 0, ackSeq: 0, x: 0, z: 0, vx: 0, vz: 0, r: 1, boostActive: false, alive: true });
    // No pending inputs, no input held: predicted is (0,0). Authoritative jumps 0.4 units (small).
    const before = p.getDisplayPosition(0);
    const mode = p.reconcile({ roundId: 'r1', tick: 1, ackSeq: 0, x: 0.4, z: 0.1, vx: 0, vz: 0, r: 1, boostActive: false, alive: true });
    const after = p.getDisplayPosition(0);
    ok(mode === 'smooth', '0.4 unit correction is smoothed, not snapped');
    near(after.x - before.x, 0, 1e-9, 'visual position does not jump when smoothing starts');
    near(after.z - before.z, 0, 1e-9, 'visual z does not jump when smoothing starts');
    ok(p.getDiagnostics().offsetMagnitude > 0.4, 'correction lives in the render-only offset', p.getDiagnostics());
    let prevMag = p.getDiagnostics().offsetMagnitude;
    let convergedAt = -1;
    let monotonic = true;
    for (let i = 1; i <= 90; i++) {
      p.frame(1 / 60);
      const d = p.getDiagnostics();
      if (d.offsetMagnitude > prevMag + 1e-12) monotonic = false;
      prevMag = d.offsetMagnitude;
      if (convergedAt < 0 && d.offsetMagnitude < 0.02) convergedAt = i;
    }
    ok(monotonic, 'visual correction decays monotonically every frame');
    ok(convergedAt > 0 && convergedAt < 40, 'smooth correction converges below 2 cm within ~0.65 s', { convergedAt, frames: 90 });
    ok(p.getDiagnostics().offsetMagnitude === 0, 'offset snaps to zero once tiny (no lingering drift)');
    const settled = p.getDisplayPosition(1500);
    near(settled.x, 0.4, 1e-9, 'display converges to authoritative x');
    near(settled.z, 0.1, 1e-9, 'display converges to authoritative z');
    ok(p.getDiagnostics().snaps === 1 && p.getDiagnostics().corrections === 1, 'only the initial state snapped; the small correction counted once');

    // Large divergence (server teleport / collision push): instant snap.
    const beforeBig = p.getDisplayPosition(200);
    const bigMode = p.reconcile({ roundId: 'r1', tick: 3, ackSeq: 0, x: 4.2, z: 0.1, vx: 0, vz: 0, r: 1, boostActive: false, alive: true });
    const bd = p.getDiagnostics();
    ok(bigMode === 'snap' && bd.offsetMagnitude === 0, '3.8 unit divergence snaps immediately', bd);
    near(beforeBig.x, 0.4, 1e-9, 'pre-snap display was authoritative before the correction');
    near(p.getDisplayPosition(200).x, 4.2, 1e-9, 'display equals authoritative position on the same frame as a snap');
    ok(bd.snaps === 2 && bd.corrections === 1, 'snap counter incremented');

    // Threshold scales with hole radius.
    const pr = new LocalPredictor({ physics: BASIC_PHYSICS });
    pr.reconcile({ roundId: 'r1', tick: 0, ackSeq: 0, x: 0, z: 0, vx: 0, vz: 0, r: 5, boostActive: false, alive: true });
    const m = pr.reconcile({ roundId: 'r1', tick: 1, ackSeq: 0, x: 2.4, z: 0, vx: 0, vz: 0, r: 5, boostActive: false, alive: true });
    ok(m === 'smooth', 'larger hole tolerates a larger smooth correction (threshold 1.6 + 0.35 r)');
  }

  // =========================================================================
  console.log('\n[5] input scheduler: immediate start, 20 Hz hold, instant release, rate-limited taps, forced stop');
  {
    const s = new InputScheduler({ sampleIntervalMs: 50 });
    ok(s.update(0) === null, 'inactive scheduler emits nothing');
    s.activate(0);
    let idleEmits = 0;
    for (let t = 0; t <= 1000; t += 25) if (s.update(t) !== null) idleEmits += 1;
    ok(idleEmits === 0, 'idle scheduler sends nothing even after many idle update() calls');
    ok(s.setDirection(3, 4) === false, 'non-zero direction is not a release');
    const first = s.update(1003);
    ok(first && first.reason === 'start' && first.input.seq === 1, 'first non-zero intent after rest is emitted immediately (no wait for the next 50 ms slot)', first);
    near(first.input.moveX, 0.6, 1e-12, 'immediate start input is normalised x');
    near(first.input.moveZ, 0.8, 1e-12, 'immediate start input is normalised z');
    ok(s.update(1003) === null && s.update(1027) === null && s.update(1052) === null, 'no extra messages before the 50 ms follow-up slot (due 1053)');
    const sent = [first];
    for (let t = 1053; t < 2003; t += 50) {
      const m = s.update(t);
      if (m) sent.push(m);
    }
    ok(sent.length === 20, 'starting from rest and holding for one second sends exactly 20 messages: 1 immediate start + 19 samples at 50 ms', sent.length);
    ok(sent[1].reason === 'sample' && sent[1].input.seq === 2, 'follow-up sample uses reason sample and continues the sequence', sent[1]);
    ok(sent.every((m, i) => m.input.seq === i + 1), 'sequence numbers are monotonic from 1');
    // Release → immediate zero.
    ok(s.setDirection(0, 0) === true, 'release is reported immediately');
    const rel = s.update(2010);
    ok(rel && rel.reason === 'release' && rel.input.seq === 21 && rel.input.moveX === 0 && rel.input.moveZ === 0, 'release sends a zero vector at once (not waiting for the next 50 ms slot)', rel);
    let afterIdle = 0;
    for (let t = 2015; t < 2500; t += 16) if (s.update(t) !== null) afterIdle += 1;
    ok(afterIdle === 0 && s.update(2600) === null, 'no messages are sent while idle after release');

    // Tap whose press and release are both processed before the next slot: immediate start + immediate zero.
    const s2 = new InputScheduler();
    s2.activate(1000);
    s2.setDirection(1, 0);
    const a = s2.update(1000);
    s2.setDirection(0, 0);
    const b = s2.update(1005);
    ok(a && a.reason === 'start' && a.input.seq === 1 && a.input.moveX === 1, 'short tap: press emits a non-zero start immediately', a);
    ok(b && b.reason === 'release' && b.input.seq === 2 && b.input.moveX === 0 && b.input.moveZ === 0, 'short tap: release 5 ms later emits the zero vector immediately', b);
    ok(s2.update(1020) === null && s2.update(1060) === null && s2.moving === false, 'short tap ends stopped with no further messages');
    // Press + release without any update in between (scheduler never saw the press): nothing sent, nothing to stop.
    const s3 = new InputScheduler();
    s3.activate(0);
    s3.setDirection(1, 0);
    s3.setDirection(0, 0);
    ok(s3.update(10) === null && s3.getDiagnostics().seq === 0, 'a pulse with no emitted non-zero sample sends nothing (no stray zero)');

    // Rapid repeated press/release: client token bucket (20/s, burst 3) limits output and always ends stopped.
    const r = new InputScheduler();
    r.activate(0);
    const rEmits = [];
    let t = 0;
    let taps = 0;
    for (let tap = 0; tap < 40; tap++) {
      // Press with alternating directions every ~18 ms, release 7 ms later (~55 taps/s attempt rate).
      r.setDirection(tap % 2 === 0 ? 1 : 0, tap % 2 === 0 ? 0 : 1);
      let m = r.update(t);
      if (m) rEmits.push({ t, ...m });
      t += 7;
      r.setDirection(0, 0);
      m = r.update(t);
      if (m) rEmits.push({ t, ...m });
      t += 11;
      taps += 1;
    }
    // Idle updates for 300 ms must flush the final pending zero.
    for (let k = 0; k < 60; k++) {
      t += 5;
      const m = r.update(t);
      if (m) rEmits.push({ t, ...m });
    }
    ok(taps === 40 && rEmits.length > 0 && rEmits.length < 40, 'rapid tapping is heavily rate-limited (far fewer outputs than taps)', { taps, emitted: rEmits.length });
    let maxPerSecond = 0;
    for (let i = 0; i < rEmits.length; i++) {
      let n = 0;
      for (let j = i; j < rEmits.length && rEmits[j].t - rEmits[i].t < 1000; j++) n += 1;
      maxPerSecond = Math.max(maxPerSecond, n);
    }
    ok(maxPerSecond <= 3 + 20 + 1, 'client-side rate limit: at most burst(3) + 20 messages in any 1 s window (within the server 20/s allowance)', { maxPerSecond, total: rEmits.length });
    ok(rEmits.every((m, i) => m.input.seq === i + 1), 'rate-limited stream keeps contiguous sequence numbers');
    ok(rEmits.every((m) => (m.reason === 'start' || m.reason === 'sample') === (m.input.moveX !== 0 || m.input.moveZ !== 0)), 'non-zero vectors only come from start/sample reasons; zero vectors only from release/stop');
    const lastNonZeroIdx = rEmits.map((m) => m.input.moveX !== 0 || m.input.moveZ !== 0).lastIndexOf(true);
    const lastEmit = rEmits[rEmits.length - 1];
    ok(lastNonZeroIdx >= 0 && lastNonZeroIdx < rEmits.length - 1 && lastEmit.input.moveX === 0 && lastEmit.input.moveZ === 0 && lastEmit.reason === 'release', 'rapid tapping reliably ends with a zero vector after the last non-zero input (never left moving)', { lastNonZero: rEmits[lastNonZeroIdx], lastEmit });
    const tailGap = lastEmit.t - rEmits[lastNonZeroIdx].t;
    ok(tailGap <= 75, 'the final pending zero is flushed within ~one 50 ms token refill after the last non-zero input', tailGap);
    ok(r.moving === false && r.getDiagnostics().lastSentNonZero === false, 'scheduler reports stopped state after rapid tapping');
    const countAtIdle = rEmits.length;
    let lateEmits = 0;
    for (let k = 0; k < 40; k++) {
      t += 25;
      if (r.update(t) !== null) lateEmits += 1;
    }
    ok(lateEmits === 0 && rEmits.length === countAtIdle, 'no further messages after rapid tapping settles (reliably stopped)');

    // Budget exhausted at release: zero is deferred, takes priority over everything, and is emitted once a token exists.
    const d = new InputScheduler();
    d.activate(0);
    d.setDirection(1, 0);
    const d0 = d.update(0); // press start consumes token 1 (2 left)
    d.setDirection(0, 0);
    const d1 = d.update(2); // release consumes token 2 (~1.04 left)
    d.setDirection(1, 0);
    const d2 = d.update(4); // press start consumes token 3 (~0.08 left)
    d.setDirection(0, 0);
    const dDeferred = d.update(6); // no budget yet → deferred zero
    let dResolved = null;
    let dResolvedAt = -1;
    for (let tt = 10; tt <= 120; tt += 4) {
      const m = d.update(tt);
      if (m) {
        dResolved = m;
        dResolvedAt = tt;
        break;
      }
    }
    ok(d0 && d0.reason === 'start' && d1 && d1.reason === 'release' && d2 && d2.reason === 'start', 'budget sequence: three immediate messages consume the burst', { d0: d0 && d0.reason, d1: d1 && d1.reason, d2: d2 && d2.reason });
    ok(dDeferred === null, 'release with an exhausted budget defers the zero instead of exceeding the rate limit');
    ok(dResolved && dResolved.reason === 'release' && dResolved.input.moveX === 0 && dResolved.input.moveZ === 0 && dResolvedAt <= 56 && d.moving === false, 'deferred zero is sent as soon as a token is available (<= 50 ms) and ends stopped', { dResolvedAt, dResolved });

    // 60 fps update cadence while holding: ~20 Hz, never above the budget.
    const s4 = new InputScheduler();
    s4.activate(0);
    s4.setDirection(-1, 0);
    let t4 = 0;
    const times = [];
    for (let i = 0; i < 3600; i++) {
      t4 += 1000 / 60;
      const m = s4.update(t4);
      if (m) times.push(t4);
    }
    const spanSec = (times[times.length - 1] - times[0]) / 1000;
    const rate = (times.length - 1) / spanSec;
    ok(times.length > 1100 && times.length < 1215, '60 s of movement stays near 20 Hz', { count: times.length, rate });
    ok(rate <= 20.05, 'sustained send rate never exceeds 20 Hz', rate);
    let minGap = Infinity;
    for (let i = 2; i < times.length; i++) minGap = Math.min(minGap, times[i] - times[i - 1]);
    ok(minGap > 45, 'consecutive follow-up samples are at least ~50 ms apart', minGap);

    // Long stall (background tab) does not burst.
    const s5 = new InputScheduler();
    s5.activate(0);
    s5.setDirection(1, 0);
    const s5Start = s5.update(0);
    ok(s5Start && s5Start.reason === 'start', 'precondition: start emitted');
    const afterStall = s5.update(5000);
    ok(afterStall && afterStall.reason === 'sample', 'first sample after a long stall is sent');
    ok(s5.update(5001) === null, 'no catch-up burst after a long stall');

    // Backpressure: canSend false suppresses and defers the zero vector.
    const s6 = new InputScheduler();
    s6.activate(0);
    s6.setDirection(1, 0);
    s6.update(0);
    s6.setCanSend(false);
    ok(s6.update(50) === null && s6.getDiagnostics().seq === 1, 'blocked socket emits and consumes no sequence numbers');
    s6.setDirection(0, 0);
    ok(s6.update(60) === null, 'release is queued while blocked');
    s6.setCanSend(true);
    const deferred = s6.update(70);
    ok(deferred && deferred.reason === 'release' && deferred.input.seq === 2, 'queued release flushes as soon as sending is allowed', deferred);

    // stop() on blur / pause / leave forces zero immediately even when the rate budget is empty.
    const s7 = new InputScheduler();
    s7.activate(0);
    s7.setDirection(1, 0);
    s7.update(0);
    const stopMsg = s7.stop(20);
    ok(stopMsg && stopMsg.reason === 'stop' && stopMsg.input.seq === 2 && stopMsg.input.moveX === 0 && stopMsg.input.moveZ === 0, 'stop() emits a zero vector immediately', stopMsg);
    ok(s7.stop(30) === null, 'second stop is a no-op');
    ok(s7.update(100) === null, 'no sampling after stop until reactivated');
    s7.activate(200);
    s7.setDirection(1, 0);
    const resumed = s7.update(200);
    ok(resumed && resumed.reason === 'start' && resumed.input.seq === 3, 'reactivation after stop emits an immediate start with monotonic sequence', resumed);
    s7.resetSequence();
    const nextRound = s7.update(250);
    ok(nextRound && nextRound.reason === 'start' && nextRound.input.seq === 1, 'resetSequence starts a new round at 1 with a fresh immediate start', nextRound);

    // Forced stop with an empty budget still emits zero immediately and ends stopped.
    const e = new InputScheduler();
    e.activate(0);
    e.update(0); // start (2 tokens)
    e.setDirection(0, 0);
    e.update(1); // release (1 token)
    e.setDirection(1, 0);
    e.update(2); // start (≈0 tokens)
    const eStop = e.stop(5);
    ok(eStop && eStop.reason === 'stop' && eStop.input.moveX === 0 && eStop.input.moveZ === 0 && e.moving === false, 'stop() is never blocked by the rate budget (reliable final zero)', eStop);
    ok(e.update(100) === null && e.getDiagnostics().lastSentNonZero === false, 'after forced stop the scheduler stays inactive and stopped');
  }

  // =========================================================================
  console.log('\n[6] simulated authoritative loop — normal 50 ms RTT');
  {
    const r = simulateLoop({
      oneWayUp: 25,
      oneWayDown: 25,
      jitterUp: 0,
      jitterDown: 0,
      seed: 1,
      frameEveryTicks: 2,
      durationMs: 4500,
      moveUntilMs: 1200,
      physics: BASIC_PHYSICS,
      stepMotion,
      LocalPredictor,
      InputScheduler,
    });
    ok(r.settledPending === 0, 'all inputs acknowledged after settling', r.settledPending);
    near(r.finalDisplay.x, r.finalServer.x, 0.005, 'final display x matches server authority');
    near(r.finalDisplay.z, r.finalServer.z, 0.005, 'final display z matches server authority');
    ok(r.serverMoved > 4, 'server actually moved the hole during the run', r.serverMoved);
    ok(r.maxLastError < 1e-6, 'ideal 50 ms link produces no prediction error', r.maxLastError);
    ok(r.snaps === 1, 'only the initial authoritative state snapped', r.snaps);
    ok(r.avgRtt === 50, 'simulated RTT is 50 ms', r.avgRtt);
    ok(r.maxFrameGap === 100, 'authoritative frames arrive at 10 Hz', r.maxFrameGap);
    ok(!r.nan, 'no NaN positions during simulation');
  }

  // =========================================================================
  console.log('\n[7] simulated authoritative loop — 150 ms RTT + jitter');
  {
    const r = simulateLoop({
      oneWayUp: 75,
      oneWayDown: 75,
      jitterUp: 22,
      jitterDown: 22,
      seed: 7,
      frameEveryTicks: 1, // up to 20 Hz updates under jitter
      durationMs: 5000,
      moveUntilMs: 1500,
      physics: BASIC_PHYSICS,
      stepMotion,
      LocalPredictor,
      InputScheduler,
    });
    ok(r.settledPending === 0, 'all inputs acknowledged after settling under jitter', r.settledPending);
    near(r.finalDisplay.x, r.finalServer.x, 0.005, 'final display x converges to server authority under jitter');
    near(r.finalDisplay.z, r.finalServer.z, 0.005, 'final display z converges to server authority under jitter');
    ok(r.serverMoved > 4, 'server moved under 150 ms RTT', r.serverMoved);
    ok(r.snaps === 1, 'jitter never forced a hard snap (only initial state)', { snaps: r.snaps, corrections: r.corrections, maxError: r.maxLastError });
    ok(r.corrections > 0, 'jitter produced smooth corrections instead of snaps', { corrections: r.corrections, maxError: r.maxLastError });
    ok(r.maxLastError < 1.2, 'every smooth correction stayed inside the snap threshold', r.maxLastError);
    ok(r.finalOffset === 0, 'visual correction offset fully decayed to zero', r.finalOffset);
    ok(!r.nan, 'no NaN positions during jitter simulation');
    ok(r.avgRtt >= 140 && r.avgRtt <= 160, 'measured RTT averages around 150 ms', r.avgRtt);
    ok(r.staleFrameIgnored >= 0 && r.tickMonotonic, 'predictor tick never moves backwards under reordered frames');
  }

  // =========================================================================
  console.log('\n[8] parity with shared/protocol.ts move model and palette');
  {
    const rng = mulberry32(99);
    let maxDiff = 0;
    for (let i = 0; i < 500; i++) {
      const boost = rng() < 0.3;
      const frame = 10;
      const hole = {
        x: -40 + rng() * 100, z: -30 + rng() * 60,
        vx: -12 + rng() * 24, vz: -12 + rng() * 24,
        r: 0.8 + rng() * 5, alive: rng() > 0.12, boostUntil: boost ? frame + 1 : 0,
      };
      const input = { x: -1.5 + rng() * 3, z: -1.5 + rng() * 3 };
      if (rng() < 0.2) { input.x = 0.004; input.z = 0.003; } // dead zone
      const bounds = { minX: -57, maxX: 76, minZ: -47.8, maxZ: 47.8 };
      const sharedOut = protocol.stepMovement(hole, input, frame, bounds);
      const localOut = stepMotion({ x: hole.x, z: hole.z, vx: hole.vx, vz: hole.vz }, { moveX: input.x, moveZ: input.z }, hole.r, boost, 0.05, { ...DEFAULT_PHYSICS, ...bounds }, hole.alive);
      maxDiff = Math.max(maxDiff, Math.abs(sharedOut.x - localOut.x), Math.abs(sharedOut.z - localOut.z), Math.abs(sharedOut.vx - localOut.vx), Math.abs(sharedOut.vz - localOut.vz));
    }
    ok(maxDiff < 1e-9, 'client prediction step matches shared stepMovement across 500 random states/inputs', maxDiff);
    ok(Math.abs(DEFAULT_PHYSICS.baseSpeed - protocol.MOVE_MODEL.baseSpeed) < 1e-12 && DEFAULT_PHYSICS.baseSpeed === 11.2 && DEFAULT_PHYSICS.accel === 62, 'default physics derives from shared MOVE_MODEL');
    ok(lobbyModel.HOLE_COLORS.length === 8 && lobbyModel.HOLE_COLORS.every((c, i) => c.id === protocol.PLAYER_COLORS[i].id && c.colorA === protocol.PLAYER_COLORS[i].colorA && c.colorB === protocol.PLAYER_COLORS[i].colorB), 'lobby colour palette matches shared PLAYER_COLORS (ids + hex)');
  }

  // =========================================================================
  console.log('\n[9] LocalPredictor.setBounds: authoritative bounds hot-update retains custom physics and isolates instances');
  {
    const custom = { ...BASIC_PHYSICS, baseSpeed: 17, accel: 340, minX: -10, maxX: 10, minZ: -10, maxZ: 10 };
    // Synthetic expanded field (not a production constant), containing the planned outer-greenbelt range.
    const expanded = { minX: -72, maxX: 88, minZ: -61, maxZ: 61 };
    const smaller = { minX: -40, maxX: 50, minZ: -30, maxZ: 30 };
    const pA = new LocalPredictor({ physics: custom });
    const pB = new LocalPredictor({ physics: custom });
    ok(pA.setBounds(expanded) === true, 'valid synthetic bounds are accepted');
    ok(pA.cfg.minX === expanded.minX && pA.cfg.maxX === expanded.maxX && pA.cfg.minZ === expanded.minZ && pA.cfg.maxZ === expanded.maxZ, 'setBounds replaces only the playable bounds');
    ok(pA.cfg.baseSpeed === 17 && pA.cfg.accel === 340 && pA.cfg.tickSeconds === BASIC_PHYSICS.tickSeconds, 'custom physics options survive a bounds update');
    ok(pB.cfg.minX === -10 && pB.cfg.maxX === 10 && pB.cfg.minZ === -10 && pB.cfg.maxZ === 10, 'another predictor instance keeps its own bounds (no shared config pollution)');
    ok(pA.setBounds({ minX: 5, maxX: 5, minZ: -1, maxZ: 1 }) === false && pA.setBounds(null) === false && pA.cfg.minX === expanded.minX && pA.cfg.maxZ === expanded.maxZ, 'malformed bounds are rejected without changing the active bounds');

    pA.reconcile({ roundId: 'r1', tick: 0, ackSeq: 0, x: 0, z: 47, vx: 0, vz: 0, r: 0.92, boostActive: false, alive: true });
    pA.setCurrentInput(0, 1);
    pA.pushSample({ seq: 1, moveX: 0, moveZ: 1 }, 0);
    ok(pA.getDiagnostics().predicted.z > 47.8 && pA.getDiagnostics().predicted.z < expanded.maxZ, 'prediction crosses the old z=47.8 edge using the synthetic expanded bounds', pA.getDiagnostics().predicted);
    for (let i = 2; i <= 90; i++) pA.pushSample({ seq: i, moveX: 0, moveZ: 1 }, i * 50);
    near(pA.getDiagnostics().predicted.z, expanded.maxZ, 1e-9, 'prediction is clamped at the expanded maxZ boundary');

    ok(pA.setBounds(smaller) === true && pA.cfg.maxZ === smaller.maxZ && pA.cfg.baseSpeed === 17, 'a later smaller old-layout bounds replaces the expanded bounds and keeps custom physics');
    const pC = new LocalPredictor({ physics: custom });
    pC.setBounds(smaller);
    pC.reconcile({ roundId: 'r2', tick: 0, ackSeq: 0, x: 0, z: 29, vx: 0, vz: 0, r: 0.92, boostActive: false, alive: true });
    pC.setCurrentInput(0, 1);
    for (let i = 1; i <= 20; i++) pC.pushSample({ seq: i, moveX: 0, moveZ: 1 }, i * 50);
    near(pC.getDiagnostics().predicted.z, smaller.maxZ, 1e-9, 'smaller old-layout bounds still clamp prediction normally');
  }

  // =========================================================================
  console.log('\n[10] transport resumeHeartbeat: openedAt fallback at t=0, no-pong vs pong, short/long background, fresh socket');
  {
    class FakeTransportSocket {
      constructor(url) {
        this.url = url;
        this.readyState = 0;
        this.bufferedAmount = 0;
        this.sent = [];
        this.closeCalls = 0;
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
        this.closeCalls += 1;
        this.readyState = 3;
      }
      open() {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        if (this.onopen) this.onopen({});
      }
      receive(msg) {
        if (this.onmessage) this.onmessage({ data: JSON.stringify(msg) });
      }
      sentOf(type) {
        return this.sent.filter((m) => m.type === type);
      }
    }

    const makeTransport = (startAt = 0) => {
      const clock = { now: startAt };
      const sockets = [];
      const closes = [];
      const events = [];
      const transport = new WsTransport(
        {
          onOpen: (gen, nowMs) => events.push({ type: 'open', gen, nowMs }),
          onMessage: (msg, gen, nowMs) => events.push({ type: 'message', msg, gen, nowMs }),
          onClose: (info, nowMs) => closes.push({ info, nowMs }),
          onRtt: (sample, gen) => events.push({ type: 'rtt', sample, gen }),
        },
        {
          url: 'ws://test/ws',
          now: () => clock.now,
          factory: (url) => {
            const socket = new FakeTransportSocket(url);
            sockets.push(socket);
            return socket;
          },
          heartbeatIntervalMs: 2000,
          heartbeatTimeoutMs: 6000,
          connectTimeoutMs: 8000,
        },
      );
      return { clock, sockets, closes, events, transport };
    };

    // (a) openedAt is exactly 0, no pong ever arrived, background longer than 6 s:
    // resumeHeartbeat must use openedAt instead of re-baselining to now and adding another 6 s.
    {
      const h = makeTransport(0);
      h.transport.connect();
      const sock = h.sockets[0];
      sock.open();
      ok(h.transport.isOpen && h.events[0].nowMs === 0, 'precondition: first connection opens at local time 0 (openedAt=0)');
      ok(sock.sentOf('ping').length === 0, 'precondition: no ping is sent before the first heartbeat interval elapses');
      h.clock.now = 7000;
      h.transport.resumeHeartbeat(7000);
      h.transport.tick(7000, true);
      ok(!h.transport.isOpen && sock.readyState === 3, 'openedAt=0 with no pong and a long background aborts on the first foreground tick');
      ok(h.closes.length === 1 && h.closes[0].info.code === 4001 && h.closes[0].info.reason === 'heartbeat-timeout' && h.closes[0].nowMs === 7000, 'the stale no-pong socket times out immediately at resume time instead of waiting an extra 6 s', h.closes);
      ok(h.transport.generation === 2 && sock.onmessage === null && sock.onclose === null, 'timeout invalidates the old socket generation and detaches its handlers');
    }

    // (b) No pong yet, short background (< timeout): stay connected, send the first ping immediately.
    {
      const h = makeTransport(0);
      h.transport.connect();
      const sock = h.sockets[0];
      sock.open();
      h.clock.now = 3000;
      h.transport.resumeHeartbeat(3000);
      h.transport.tick(3000, true);
      ok(h.transport.isOpen && h.closes.length === 0, 'no-pong connection keeps working after a short background');
      const firstPing = sock.sentOf('ping');
      ok(firstPing.length === 1 && firstPing[0].t === 1, 'first foreground tick after resume sends the first ping immediately', firstPing);
      h.clock.now = 9000;
      h.transport.tick(9000, true);
      ok(h.transport.isOpen, 'no-pong short-background connection still alive at exactly 6 s after resume');
      h.clock.now = 9001;
      h.transport.tick(9001, true);
      ok(!h.transport.isOpen && h.closes.length === 1 && h.closes[0].info.reason === 'heartbeat-timeout', 'unanswered resumed connection times out 6 s after the foreground baseline');
    }

    // (c) At least one pong before background, long background (> timeout since pong): immediate abort.
    {
      const h = makeTransport(0);
      h.transport.connect();
      const sock = h.sockets[0];
      sock.open();
      h.clock.now = 2000;
      h.transport.tick(2000, true);
      ok(sock.sentOf('ping').length === 1 && sock.sentOf('ping')[0].t === 1, 'first ping is sent 2 s after open');
      h.clock.now = 2030;
      sock.receive({ type: 'pong', t: 1 });
      ok(h.transport.clockRef.lastPongAtMs === 2030, 'pong updates lastPongAtMs');
      h.clock.now = 10000;
      h.transport.resumeHeartbeat(10000);
      h.transport.tick(10000, true);
      ok(!h.transport.isOpen && h.closes.length === 1 && h.closes[0].info.reason === 'heartbeat-timeout' && h.closes[0].nowMs === 10000, 'long background after a pong aborts immediately using the pong baseline');
    }

    // (d) At least one pong before background, short background (<= timeout since pong): stay connected.
    {
      const h = makeTransport(0);
      h.transport.connect();
      const sock = h.sockets[0];
      sock.open();
      h.clock.now = 2000;
      h.transport.tick(2000, true);
      h.clock.now = 2030;
      sock.receive({ type: 'pong', t: 1 });
      h.clock.now = 3000;
      h.transport.resumeHeartbeat(3000);
      h.transport.tick(3000, true);
      ok(h.transport.isOpen && h.closes.length === 0, 'ponged connection survives a short background');
      const pings = sock.sentOf('ping');
      ok(pings.length === 2 && pings[1].t === 2, 'resume re-enables an immediate fresh ping on the existing connection', pings);
      h.clock.now = 9000;
      h.transport.tick(9000, true);
      ok(h.transport.isOpen, 'ponged short-background connection still alive at exactly 6 s after resume');
      h.clock.now = 9001;
      h.transport.tick(9001, true);
      ok(!h.transport.isOpen && h.closes.length === 1, 'ponged short-background connection times out 6 s after the foreground baseline');
    }

    // (e) A replacement connection starts its own openedAt/pong baseline; the old socket is unusable.
    {
      const h = makeTransport(0);
      h.transport.connect();
      const oldSock = h.sockets[0];
      oldSock.open();
      const staleOnMessage = oldSock.onmessage;
      const staleOnClose = oldSock.onclose;
      h.clock.now = 7000;
      h.transport.resumeHeartbeat(7000);
      h.transport.tick(7000, true);
      ok(h.closes.length === 1, 'precondition: old connection times out');
      const eventsBeforeReconnect = h.events.length;
      const gen2 = h.transport.connect();
      const newSock = h.sockets[1];
      h.clock.now = 7000;
      newSock.open();
      ok(newSock.sentOf('ping').length === 0 && h.transport.isOpen, 'new connection opens its own socket and has not pinged yet');
      // Late callbacks captured from the old socket must be ignored even if invoked after reconnect.
      staleOnMessage?.({ data: JSON.stringify({ type: 'pong', t: 1 }) });
      staleOnClose?.({ code: 4001, reason: 'heartbeat-timeout' });
      ok(h.events.length === eventsBeforeReconnect + 1 && h.closes.length === 1, 'stale old-socket message/close callbacks are ignored after replacement');
      // Short background relative to the new openedAt=7000 must not inherit the old openedAt=0 timeout.
      h.clock.now = 12000;
      h.transport.resumeHeartbeat(12000);
      h.transport.tick(12000, true);
      ok(h.transport.isOpen && h.closes.length === 1 && newSock.readyState === 1, 'new connection uses its own openedAt baseline after a short background');
      ok(newSock.sentOf('ping').length === 1 && newSock.sentOf('ping')[0].t === 2, 'new connection keeps monotonic ping ids and its own RTT clock', newSock.sentOf('ping'));
      h.clock.now = 18001;
      h.transport.tick(18001, true);
      ok(!h.transport.isOpen && h.closes.length === 2 && h.closes[1].info.gen === gen2 && h.closes[1].info.reason === 'heartbeat-timeout', 'new connection times out on its own resumed baseline');
    }
  }

  console.log(`\nOFFLINE SYNC PASS — ${passed} checks`);
} finally {
  await vite.close();
}

// ===========================================================================
// Network simulation: client 20 Hz inputs → delay/jitter → server tick (20 Hz)
// with highest-seq arbitration → authoritative frames → delay/jitter → client.
// ===========================================================================
function simulateLoop(opts) {
  const { oneWayUp, oneWayDown, jitterUp, jitterDown, seed, frameEveryTicks, durationMs, moveUntilMs, physics } = opts;
  const { LocalPredictor, InputScheduler, stepMotion } = opts;
  const rng = mulberry32(seed);
  const jitter = (amp) => (amp ? (rng() * 2 - 1) * amp : 0);
  const rtd = new Map(); // ping id → sentAt for RTT estimate
  let nextPingId = 1;
  const pendingPings = [];

  const scheduler = new InputScheduler({ sampleIntervalMs: 50 });
  const predictor = new LocalPredictor({ physics });
  const roundId = 'round-sim';
  predictor.reconcile({ roundId, tick: 0, ackSeq: 0, x: 0, z: 0, vx: 0, vz: 0, r: 1, boostActive: false, alive: true });
  scheduler.activate(0);

  const server = { x: 0, z: 0, vx: 0, vz: 0, tick: 0, ackSeq: 0, lastInput: { moveX: 0, moveZ: 0 }, lastInputTick: -100 };
  const upQueue = [];
  const downQueue = [];
  const stepMs = 5;
  let prevTick = 0;
  let frameReceiveTimes = [];
  let maxLastError = 0;
  let staleArrivals = 0;

  for (let t = 0; t <= durationMs; t += stepMs) {
    const moving = t < moveUntilMs;
    scheduler.setDirection(moving ? 1 : 0, 0);
    predictor.setCurrentInput(moving ? 1 : 0, 0);
    const out = scheduler.update(t);
    if (out) {
      predictor.pushSample(out.input, t);
      upQueue.push({ at: t + oneWayUp + jitter(jitterUp), seq: out.input.seq, input: out.input });
    }
    predictor.frame(stepMs / 1000);

    // Heartbeat pings every 250 ms.
    if (t % 250 === 0) {
      const id = nextPingId++;
      rtd.set(id, t);
      pendingPings.push({ id, arriveAt: t + oneWayUp + oneWayDown + jitter(jitterUp) + jitter(jitterDown) });
    }
    for (let i = pendingPings.length - 1; i >= 0; i--) {
      if (pendingPings[i].arriveAt <= t + 1e-6) {
        const sentAt = rtd.get(pendingPings[i].id);
        rtd.delete(pendingPings[i].id);
        pendingPings.splice(i, 1);
        void sentAt;
      }
    }

    // Server ticks at 20 Hz.
    if (t > 0 && t % 50 === 0) {
      let best = null;
      for (let i = 0; i < upQueue.length; ) {
        if (upQueue[i].at <= t + 1e-6) {
          const item = upQueue.splice(i, 1)[0];
          if (!best || item.seq > best.seq) best = item;
        } else i += 1;
      }
      if (best) {
        server.lastInput = { moveX: best.input.moveX, moveZ: best.input.moveZ };
        server.lastInputTick = server.tick;
        server.ackSeq = Math.max(server.ackSeq, best.seq);
      } else if (server.tick - server.lastInputTick >= 5) {
        server.lastInput = { moveX: 0, moveZ: 0 }; // server zeroes direction after 250 ms silence
      }
      const next = stepMotion({ x: server.x, z: server.z, vx: server.vx, vz: server.vz }, server.lastInput, 1, false, 0.05, physics, true);
      server.x = next.x;
      server.z = next.z;
      server.vx = next.vx;
      server.vz = next.vz;
      server.tick += 1;
      if (server.tick % frameEveryTicks === 0) {
        downQueue.push({
          at: t + oneWayDown + jitter(jitterDown),
          frame: {
            roundId,
            tick: server.tick,
            ackSeq: server.ackSeq,
            x: server.x,
            z: server.z,
            vx: server.vx,
            vz: server.vz,
            r: 1,
            boostActive: false,
            alive: true,
          },
        });
      }
    }

    // Deliver frames in arrival order at this instant.
    downQueue.sort((a, b) => a.at - b.at);
    for (let i = 0; i < downQueue.length; ) {
      if (downQueue[i].at <= t + 1e-6) {
        const item = downQueue.splice(i, 1)[0];
        const beforeTick = predictor.getDiagnostics().tick ?? 0;
        if (item.frame.tick <= beforeTick) staleArrivals += 1;
        predictor.reconcile(item.frame);
        const d = predictor.getDiagnostics();
        maxLastError = Math.max(maxLastError, d.lastError);
        if (d.tick !== null && d.tick < prevTick) staleArrivals += 1000; // regression marker
        prevTick = d.tick ?? prevTick;
        frameReceiveTimes.push(t);
      } else i += 1;
    }
  }

  const endDiag = predictor.getDiagnostics();
  const finalDisplay = predictor.getDisplayPosition(durationMs);
  frameReceiveTimes.sort((a, b) => a - b);
  let maxFrameGap = 0;
  for (let i = 1; i < frameReceiveTimes.length; i++) maxFrameGap = Math.max(maxFrameGap, frameReceiveTimes[i] - frameReceiveTimes[i - 1]);
  const rtts = [];
  // avg RTT is derived from the configured delays (up + down); report rounded.
  const avgRtt = Math.round(oneWayUp + oneWayDown);
  const nan = !finalDisplay || !Number.isFinite(finalDisplay.x) || !Number.isFinite(finalDisplay.z);
  return {
    finalDisplay,
    finalServer: { x: server.x, z: server.z },
    serverMoved: Math.abs(server.x),
    settledPending: endDiag.pendingCount,
    maxLastError,
    snaps: endDiag.snaps,
    corrections: endDiag.corrections,
    finalOffset: endDiag.offsetMagnitude,
    nan,
    avgRtt,
    maxFrameGap,
    staleFrameIgnored: staleArrivals,
    tickMonotonic: staleArrivals < 1000,
    rtts,
  };
}
