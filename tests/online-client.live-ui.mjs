// End-to-end browser verification against the real authoritative server:
// real LobbyUI + real OnlineSession + real /ws WebSocket through the Vite dev proxy.
// Covers guest invite links (fresh incognito), same-name players, expired invite with
// in-place code replacement, host AI fill/ready/start, 3 s countdown, live play frames,
// page-refresh reconnect (sessionStorage credential), and leaving to the entry form.
// Usage: node tests/online-client.live-ui.mjs
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'tests', 'online-client-screens');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SERVER_PORT = Number(process.env.ONLINE_LIVE_UI_SERVER_PORT || 18183);
const VITE_PORT = Number(process.env.ONLINE_LIVE_UI_PORT || 5198);
const BASE = `http://127.0.0.1:${VITE_PORT}`;
const LIVE = `${BASE}/client/dev/liveHarness.html`;
const HEALTH = `http://127.0.0.1:${SERVER_PORT}/healthz`;
fs.mkdirSync(OUT, { recursive: true });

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
async function waitFor(fn, label, timeoutMs = 10000, intervalMs = 40) {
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

const SERVER_ENTRY = path.join(ROOT, 'server', 'src', 'index.ts');
if (!fs.existsSync(SERVER_ENTRY)) {
  console.log('SKIP: server/src/index.ts is not present in this checkout');
  process.exit(0);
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

let browser = null;
try {
  spawnProc(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: path.join(ROOT, 'server'),
    env: { ...process.env, PORT: String(SERVER_PORT), HOST: '127.0.0.1', HEARTBEAT_INTERVAL_MS: '0' },
  });
  await waitFor(async () => (await fetch(HEALTH)).ok, 'server healthz', 20000, 100);

  spawnProc(path.join(ROOT, 'node_modules', '.bin', 'vite'), ['--host', '127.0.0.1', '--port', String(VITE_PORT), '--strictPort', '--bypass-lock'], {
    cwd: ROOT,
    env: { ...process.env, BH_WS_TARGET: `ws://127.0.0.1:${SERVER_PORT}` },
  });
  await waitFor(async () => {
    try {
      return (await fetch(LIVE)).ok;
    } catch {
      return false;
    }
  }, 'vite dev server', 25000, 120);
  console.log(`real server :${SERVER_PORT} + vite proxy :${VITE_PORT} ready`);

  browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--ignore-gpu-blocklist', '--enable-unsafe-swiftshader', '--mute-audio'],
  });

  async function newPage(viewport, extra = {}) {
    const context = await browser.newContext({ viewport, deviceScaleFactor: 1, ...extra });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
    // Observe outgoing input frames on the real WebSocket (never messages carrying credentials).
    await context.addInitScript(() => {
      window.__liveWsInputs = [];
      const NativeWS = window.WebSocket;
      if (!NativeWS || NativeWS.prototype.__liveInputWireObserver) return;
      const originalSend = NativeWS.prototype.send;
      Object.defineProperty(NativeWS.prototype, '__liveInputWireObserver', { value: true });
      NativeWS.prototype.send = function (data) {
        try {
          if (typeof data === 'string') {
            const msg = JSON.parse(data);
            if (msg && msg.type === 'input') {
              const log = window.__liveWsInputs || (window.__liveWsInputs = []);
              log.push({
                at: performance.now(),
                matchId: typeof msg.matchId === 'string' ? msg.matchId : null,
                seq: msg.seq,
                moveX: msg.moveX,
                moveZ: msg.moveZ,
              });
              if (log.length > 600) log.splice(0, log.length - 600);
            }
          }
        } catch {
          /* ignore non-JSON frames */
        }
        return originalSend.apply(this, arguments);
      };
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(`console: ${m.text()}`);
    });
    page.__errors = errors;
    return { context, page };
  }
  async function openLive(page, query = '') {
    await page.goto(`${LIVE}${query}`, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__live && window.__live.ready);
    await page.evaluate(() => document.fonts.ready);
  }
  const phaseOf = (page) => page.evaluate(() => window.__live.session.getViewState().phase);
  const health = async () => (await fetch(HEALTH)).json();
  async function waitPhase(page, phase, timeout = 12000) {
    await page.waitForFunction((p) => window.__live.session.getViewState().phase === p, phase, { timeout });
    await page.waitForTimeout(60);
  }
  const liveFrame = (page) => page.evaluate(() => window.__live.lastFrame());

  // -----------------------------------------------------------------------
  // Live keyboard-movement gestures (U3/U4): real keyboard + real WS only.
  // The live round has AI opponents that can eat a human (3 s respawn, then a
  // short spawn shield). Every gesture therefore:
  //   1. waits until the local seat is alive, non-spectator, connected, input
  //      enabled/ticking, prediction settled, and the pressed direction has
  //      bounds/obstacle clearance for the original displacement threshold;
  //   2. captures a fresh baseline AFTER respawn/settle so respawn teleport is
  //      never counted as keyboard movement;
  //   3. records before/after alive, spectator, tick, pose, ack, wire input
  //      frames and whether the input was swallowed, and never records tokens;
  //   4. fails on no movement / swallowed input; only a gesture interrupted by
  //      authoritative death/respawn is re-run from a fresh baseline (bounded).
  // Camera-relative direction mapping matches client/dev/liveHarness.ts.
  // -----------------------------------------------------------------------
  const CAMERA_AZIMUTH = 0.72;
  const KEY_DIRS = Object.freeze({
    KeyW: { x: -Math.sin(CAMERA_AZIMUTH), z: -Math.cos(CAMERA_AZIMUTH) },
    KeyS: { x: Math.sin(CAMERA_AZIMUTH), z: Math.cos(CAMERA_AZIMUTH) },
    KeyA: { x: -Math.cos(CAMERA_AZIMUTH), z: Math.sin(CAMERA_AZIMUTH) },
    KeyD: { x: Math.cos(CAMERA_AZIMUTH), z: -Math.sin(CAMERA_AZIMUTH) },
  });
  const KEY_ORDER = ['KeyW', 'KeyD', 'KeyS', 'KeyA'];
  const round3 = (v) => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : v);
  const run3 = (x, z) => [round3(x), round3(z)];

  const controlSnapshot = (page) => page.evaluate(() => {
    const s = window.__live.session;
    const st = s.getViewState();
    const v = s.getAuthoritativeView();
    const f = window.__live.lastFrame();
    const d = s.getPredictionDiagnostics();
    const selfId = v && v.you ? v.you.playerId : null;
    const local = v && selfId ? v.holes[selfId] : null;
    const events = window.__live.eventsLog ? window.__live.eventsLog() : [];
    return {
      at: performance.now(),
      phase: st.phase,
      connection: st.connection,
      restored: window.__live.restored === true,
      roundId: v ? v.matchId : null,
      tick: v ? v.tick : null,
      frameTick: f ? f.tick : null,
      alive: local ? local.alive : null,
      respawnAt: local ? local.respawnAt : null,
      shieldUntil: local ? local.shieldUntil : null,
      spectator: v && v.you ? Boolean(v.you.spectator) : null,
      lastProcessedSeq: v && v.you ? v.you.lastProcessedSeq : null,
      pose: local ? { x: local.x, z: local.z, vx: local.vx, vz: local.vz, r: local.r, score: local.score } : null,
      display: f ? { x: f.x, z: f.z } : null,
      ack: v && selfId ? (v.acks[selfId] ?? 0) : null,
      prediction: {
        ackSeq: d.ackSeq,
        pendingCount: d.pendingCount,
        offsetMagnitude: d.offsetMagnitude,
        alive: d.alive,
        lastMode: d.lastMode,
        predicted: d.predicted ? { x: d.predicted.x, z: d.predicted.z } : null,
      },
      scheduler: s.scheduler ? {
        active: s.scheduler.isActive,
        seq: s.scheduler.seq,
        emitted: s.scheduler.emittedCount,
        started: s.scheduler.startedCount,
        lastSentNonZero: s.scheduler.lastSentNonZero,
      } : null,
      inputEnabled: typeof s.inputEnabled === 'boolean' ? s.inputEnabled : null,
      pageActive: typeof s.pageActive === 'boolean' ? s.pageActive : null,
      hidden: document.hidden === true,
      visibilityState: document.visibilityState,
      hasFocus: document.hasFocus(),
      inputRaw: s.inputRaw ? { x: s.inputRaw.x, z: s.inputRaw.z } : null,
      eventLogLength: events.length,
      recentEvents: events.slice(-16),
    };
  });

  function readinessIssues(snap, requireRestored) {
    const issues = [];
    if (!snap) return ['no-snapshot'];
    if (snap.phase !== 'playing') issues.push(`phase=${snap.phase}`);
    if (snap.connection !== 'connected') issues.push(`connection=${snap.connection}`);
    if (requireRestored && !snap.restored) issues.push('restored=false');
    if (!(typeof snap.tick === 'number' && snap.tick > 0)) issues.push(`tick=${snap.tick}`);
    if (snap.alive !== true) issues.push(`alive=${snap.alive}`);
    if (snap.respawnAt !== 0) issues.push(`respawnAt=${snap.respawnAt}`);
    if (snap.spectator !== false) issues.push(`spectator=${snap.spectator}`);
    if (!(snap.scheduler && snap.scheduler.active === true)) issues.push(`schedulerActive=${snap.scheduler && snap.scheduler.active}`);
    if (snap.inputEnabled !== true) issues.push(`inputEnabled=${snap.inputEnabled}`);
    if (snap.pageActive !== true) issues.push(`pageActive=${snap.pageActive}`);
    if (snap.hidden) issues.push('documentHidden=true');
    if (!snap.prediction) issues.push('no-prediction');
    else {
      if (snap.prediction.pendingCount !== 0) issues.push(`pending=${snap.prediction.pendingCount}`);
      if (snap.prediction.alive !== true) issues.push(`predictionAlive=${snap.prediction.alive}`);
      if (!(snap.prediction.offsetMagnitude < 0.05)) issues.push(`offset=${round3(snap.prediction.offsetMagnitude)}`);
    }
    if (!snap.pose) issues.push('no-pose');
    else if (Math.hypot(snap.pose.vx, snap.pose.vz) >= 0.05) issues.push(`velocity=${round3(Math.hypot(snap.pose.vx, snap.pose.vz))}`);
    if (!snap.inputRaw) issues.push('no-inputRaw');
    else if (Math.abs(snap.inputRaw.x) > 1e-9 || Math.abs(snap.inputRaw.z) > 1e-9) issues.push(`inputRaw=${round3(snap.inputRaw.x)},${round3(snap.inputRaw.z)}`);
    if (!snap.display) issues.push('no-display');
    else if (snap.pose && Math.hypot(snap.display.x - snap.pose.x, snap.display.z - snap.pose.z) >= 0.08) {
      issues.push(`displayError=${round3(Math.hypot(snap.display.x - snap.pose.x, snap.display.z - snap.pose.z))}`);
    }
    return issues;
  }

  const runwayProbe = (page, dirs) => page.evaluate((dirs) => {
    const s = window.__live.session;
    const v = s.getAuthoritativeView();
    const local = v && v.you ? v.holes[v.you.playerId] : null;
    if (!v || !v.layout || !local) return null;
    const b = v.layout.bounds;
    const runways = {};
    for (const key of Object.keys(dirs)) {
      const dx = dirs[key].x;
      const dz = dirs[key].z;
      let bound = Infinity;
      if (dx > 1e-9) bound = Math.min(bound, (b.maxX - local.x) / dx);
      else if (dx < -1e-9) bound = Math.min(bound, (local.x - b.minX) / -dx);
      if (dz > 1e-9) bound = Math.min(bound, (b.maxZ - local.z) / dz);
      else if (dz < -1e-9) bound = Math.min(bound, (local.z - b.minZ) / -dz);
      bound = Math.max(0, bound);
      let obstacle = Infinity;
      let nearest = null;
      for (const def of v.layout.entities) {
        if (!def || !def.solidR || def.kind === 'gold') continue;
        if (def.size <= local.r + 1e-9) continue; // edible objects do not obstruct the hole
        const st = v.entities ? v.entities[def.id] : null;
        if (st && st.active === false) continue;
        const ox = st && Number.isFinite(st.x) ? st.x : def.x;
        const oz = st && Number.isFinite(st.z) ? st.z : def.z;
        const radius = def.solidR + local.r * 0.38; // server resolveSolidCollisions: solidR + r0 * 0.38
        const relX = ox - local.x;
        const relZ = oz - local.z;
        const proj = relX * dx + relZ * dz;
        if (proj <= 0) continue;
        const perpSq = relX * relX + relZ * relZ - proj * proj;
        if (perpSq >= radius * radius) continue;
        const hit = Math.max(0, proj - Math.sqrt(radius * radius - perpSq));
        if (hit < obstacle) {
          obstacle = hit;
          nearest = { id: def.id, kind: def.kind, x: Math.round(ox * 1000) / 1000, z: Math.round(oz * 1000) / 1000, size: def.size, solidR: def.solidR };
        }
      }
      obstacle = Math.max(0, obstacle);
      runways[key] = {
        clearance: Math.round(Math.min(bound, obstacle) * 1000) / 1000,
        boundClearance: Math.round(bound * 1000) / 1000,
        obstacleClearance: Math.round(obstacle * 1000) / 1000,
        nearestObstacle: nearest,
      };
    }
    return runways;
  }, dirs);

  async function waitForMoveReady(page, label, { requestedKey, threshold, requireRestored, timeoutMs = 12000 }) {
    const minRunway = threshold + 1.0;
    const deadline = Date.now() + timeoutMs;
    let lastSnap = null;
    let lastRunways = null;
    let lastIssues = [];
    while (Date.now() < deadline) {
      lastSnap = await controlSnapshot(page);
      lastIssues = readinessIssues(lastSnap, requireRestored);
      if (lastIssues.length > 0) {
        await sleep(40);
        continue;
      }
      const runways = await runwayProbe(page, KEY_DIRS);
      lastRunways = runways;
      // Re-confirm after probing the map so a key is pressed only while still controllable.
      const snap = await controlSnapshot(page);
      const issues = readinessIssues(snap, requireRestored);
      if (issues.length > 0) {
        lastSnap = snap;
        lastIssues = issues;
        await sleep(40);
        continue;
      }
      if (!runways) {
        lastIssues = ['no-layout-for-runway'];
        await sleep(40);
        continue;
      }
      let key = requestedKey;
      if (!(runways[key] && runways[key].clearance >= minRunway)) {
        let bestKey = null;
        for (const candidate of KEY_ORDER) {
          const r = runways[candidate];
          if (!r || r.clearance < minRunway) continue;
          if (bestKey === null || r.clearance > runways[bestKey].clearance) bestKey = candidate;
        }
        if (bestKey === null) {
          lastSnap = snap;
          lastIssues = [`runway<${minRunway} for every key`, `requested ${requestedKey} clearance=${runways[requestedKey]?.clearance}`];
          await sleep(40);
          continue;
        }
        key = bestKey;
        console.log(`  · ${label}: requested ${requestedKey} clearance ${runways[requestedKey]?.clearance} < ${minRunway}; using real key ${key} (clearance ${runways[key].clearance})`);
      }
      return { ok: true, snap, key, dir: KEY_DIRS[key], requestedKey, runway: runways[key], runways, minRunway };
    }
    return { ok: false, snap: lastSnap, runways: lastRunways, issues: lastIssues, requestedKey, threshold, minRunway, requireRestored };
  }

  async function runKeyboardMove(page, label, opts) {
    const {
      requestedKey,
      holdMs,
      settleMs,
      threshold,
      displacementCheck = 'distance',
      requireRestored = false,
      maxAttempts = 3,
    } = opts;
    const attempts = [];
    for (let attemptNo = 1; attemptNo <= maxAttempts; attemptNo++) {
      const ready = await waitForMoveReady(page, label, { requestedKey, threshold, requireRestored });
      if (!ready.ok) {
        ok(false, `${label} — controllable/alive/settled/runway precondition not met before pressing ${requestedKey}`, {
          attempt: attemptNo,
          issues: ready.issues,
          minRunway: ready.minRunway,
          snapshot: ready.snap,
          runways: ready.runways,
          attempts,
        });
      }
      const before = ready.snap;
      const key = ready.key;
      const dir = ready.dir;
      const arm = await page.evaluate(() => ({
        pressAt: performance.now(),
        wireStart: Array.isArray(window.__liveWsInputs) ? window.__liveWsInputs.length : 0,
      }));
      let keyReleased = false;
      try {
        await page.keyboard.down(key);
        await page.waitForTimeout(holdMs);
        await page.keyboard.up(key);
        keyReleased = true;
        await page.waitForTimeout(settleMs);
      } finally {
        if (!keyReleased) await page.keyboard.up(key).catch(() => {});
      }
      const after = await controlSnapshot(page);
      const wire = await page.evaluate((start) => (Array.isArray(window.__liveWsInputs) ? window.__liveWsInputs.slice(start) : []), arm.wireStart);
      const newEvents = await page.evaluate((startLen) => {
        const log = window.__live.eventsLog ? window.__live.eventsLog() : [];
        return log.length >= startLen ? log.slice(startLen) : log;
      }, before.eventLogLength);
      const inputsAfter = wire.filter((m) => m && m.matchId === after.roundId);
      const nonzeroAfter = inputsAfter.filter((m) => m.moveX !== 0 || m.moveZ !== 0);
      const firstNonzero = nonzeroAfter[0] || null;
      const seqBefore = before.scheduler ? before.scheduler.seq : null;
      const ackBefore = before.ack;
      const ackAfter = after.ack;
      const expectedSeq = typeof seqBefore === 'number' ? seqBefore + 1 : typeof ackBefore === 'number' ? ackBefore + 1 : null;
      const directionMatched = Boolean(firstNonzero) && Math.abs(firstNonzero.moveX - dir.x) < 1e-6 && Math.abs(firstNonzero.moveZ - dir.z) < 1e-6;
      const seqMatched = Boolean(firstNonzero) && expectedSeq !== null && firstNonzero.seq === expectedSeq;
      const ackAdvanced = typeof ackBefore === 'number' && typeof ackAfter === 'number' && ackAfter > ackBefore;
      const ackReachedTarget = typeof ackAfter === 'number' && expectedSeq !== null && ackAfter >= expectedSeq;
      const clientSwallowed = !firstNonzero || !seqMatched || !directionMatched;
      const serverSwallowed = Boolean(firstNonzero) && !ackReachedTarget;
      const swallowReason = !firstNonzero
        ? 'no-nonzero-input-sent-over-ws'
        : !seqMatched
          ? `first-ws-input-seq-${firstNonzero.seq}-expected-${expectedSeq}`
          : !directionMatched
            ? 'first-ws-input-direction-mismatch'
            : serverSwallowed
              ? `server-ack-${ackAfter}-below-target-${expectedSeq}`
              : null;
      const swallowed = {
        any: clientSwallowed || serverSwallowed,
        client: clientSwallowed,
        server: serverSwallowed,
        reason: swallowReason,
      };
      const deathInterrupted = Boolean(
        before.alive === true &&
        (after.alive !== true ||
          after.respawnAt !== 0 ||
          after.prediction.alive !== true ||
          (after.shieldUntil ?? 0) !== (before.shieldUntil ?? 0)),
      );
      const lostControl = after.spectator !== false;
      const dx = before.pose && after.pose ? after.pose.x - before.pose.x : 0;
      const dz = before.pose && after.pose ? after.pose.z - before.pose.z : 0;
      const distance = Math.hypot(dx, dz);
      const along = dx * dir.x + dz * dir.z;
      let measured = along;
      let metric = 'alongChosenDirection';
      if (displacementCheck === 'east-x' && key === 'KeyD') {
        measured = dx; // original assertion: holding D moves the host hole east (authX delta)
        metric = 'authXDelta';
      } else if (displacementCheck === 'distance') {
        measured = distance;
        metric = 'distance';
      }
      const thresholdOk = measured > threshold;
      const inputHealthy =
        !swallowed.any &&
        !deathInterrupted &&
        after.alive === true &&
        after.spectator === false &&
        after.prediction.alive === true &&
        typeof before.tick === 'number' &&
        typeof after.tick === 'number' &&
        after.tick > before.tick;
      const passed = thresholdOk && inputHealthy;
      const detail = {
        attempt: attemptNo,
        requestedKey,
        key,
        fallbackKey: key !== requestedKey,
        holdMs,
        settleMs,
        threshold,
        metric,
        minRunway: ready.minRunway,
        runway: ready.runway,
        runways: ready.runways,
        before,
        after,
        timing: {
          wireInputDelayMs: firstNonzero ? round3(firstNonzero.at - arm.pressAt) : null,
          beforeTick: before.tick,
          afterTick: after.tick,
          tickDelta: typeof after.tick === 'number' && typeof before.tick === 'number' ? after.tick - before.tick : null,
        },
        wire: {
          inputsAfterPress: inputsAfter.length,
          nonzeroInputsAfterPress: nonzeroAfter.length,
          firstNonzeroSeq: firstNonzero ? firstNonzero.seq : null,
          firstNonzeroDir: firstNonzero ? run3(firstNonzero.moveX, firstNonzero.moveZ) : null,
          pressedDir: run3(dir.x, dir.z),
          expectedSeq,
          directionMatched,
          seqMatched,
          ackAdvanced,
          ackReachedTarget,
        },
        displacement: {
          dx: round3(dx),
          dz: round3(dz),
          distance: round3(distance),
          along: round3(along),
          authXDelta: round3(dx),
          zDelta: round3(dz),
          measured: round3(measured),
          metric,
          threshold,
          thresholdOk,
        },
        swallowed,
        deathInterrupted,
        lostControl,
        newEvents,
        inputHealthy,
        passed,
      };
      attempts.push(detail);
      if (passed) return { ...detail, attempts };
      if (deathInterrupted && !lostControl && attemptNo < maxAttempts) {
        console.log(`  ↻ ${label}: attempt ${attemptNo} interrupted by authoritative death/respawn (alive ${before.alive}→${after.alive}, respawnAt ${before.respawnAt}→${after.respawnAt}, tick ${before.tick}→${after.tick}); waiting for respawn and rerunning the gesture from a fresh baseline`);
        continue;
      }
      return { ...detail, attempts };
    }
    return { passed: false, attempts };
  }

  // =======================================================================
  console.log('\n[U1] fresh incognito host + invite link guest (mobile) + same nicknames over real /ws');
  const { context: ctxA, page: pageA } = await newPage({ width: 1280, height: 800 });
  await openLive(pageA);
  await pageA.waitForTimeout(150);
  const idleHealth = await health();
  ok(idleHealth.connections === 0, 'opening the page does not connect to the server before entering multiplayer', idleHealth);
  ok((await phaseOf(pageA)) === 'entry' && (await pageA.locator('.mp-entry').count()) === 1, 'entry form shown; offline menu is untouched');
  await pageA.fill('[data-field="name"]', '星河旅人');
  await pageA.click('[data-action="create"]');
  await waitPhase(pageA, 'lobby');
  const code = await pageA.locator('[data-room-code]').innerText();
  ok(/^[A-Z0-9]{6}$/.test(code), 'host created a real room via /ws', code);

  const { context: ctxB, page: pageB } = await newPage({ width: 390, height: 844 });
  await openLive(pageB, `?room=${code}`);
  await pageB.waitForTimeout(200);
  const inviteBoot = await pageB.evaluate(() => ({
    title: document.querySelector('.mp-title')?.textContent,
    name: document.querySelector('[data-field="name"]')?.value,
    focused: document.activeElement?.dataset?.field,
    code: document.querySelector('[data-field="code"]')?.value,
    color: document.querySelector('.mp-color.is-selected')?.dataset.color,
    storage: sessionStorage.getItem('bh.online.reconnect.v1'),
  }));
  ok(inviteBoot.title === '加入好友的房间' && inviteBoot.code === code && inviteBoot.name === '' && inviteBoot.focused === 'name', 'fresh incognito invite link lands on the nickname form with the room code prefilled', inviteBoot);
  ok(inviteBoot.color === 'pink' && inviteBoot.storage === null, 'default colour preselected and no round credential exists before playing');
  await pageB.screenshot({ path: path.join(OUT, 'live-invite-mobile.png') });
  await pageB.fill('[data-field="name"]', '星河旅人');
  await pageB.press('[data-field="name"]', 'Enter');
  await waitPhase(pageB, 'lobby');
  await pageA.waitForFunction(() => window.__live.session.getViewState().room?.members.length === 2);
  await pageA.waitForTimeout(80);
  const lobbyBoth = await Promise.all([pageA.evaluate(() => window.__live.session.getViewState().room), pageB.evaluate(() => window.__live.session.getViewState().room)]);
  const [roomA, roomB] = lobbyBoth;
  ok(roomA.code === code && roomB.code === code && roomA.members.length === 2 && roomB.members.length === 2, 'both browsers are in the same real room');
  const aSelf = roomA.members.find((m) => m.isSelf);
  const bSelf = roomB.members.find((m) => m.isSelf);
  ok(aSelf.playerId !== bSelf.playerId && aSelf.name === '星河旅人' && bSelf.name === '星河旅人', 'same Chinese nickname allowed for two distinct players', { a: aSelf.playerId, b: bSelf.playerId });
  ok(aSelf.isHost && !bSelf.isHost && aSelf.colorId !== bSelf.colorId, 'host is creator; guest gets a free colour automatically');
  await pageA.screenshot({ path: path.join(OUT, 'live-lobby-host.png') });
  await pageB.screenshot({ path: path.join(OUT, 'live-lobby-guest-mobile.png') });

  // =======================================================================
  console.log('\n[U2] expired invite link → error → edit code in place → real join → leave');
  const { context: ctxC, page: pageC } = await newPage({ width: 1024, height: 768 });
  await openLive(pageC, '?room=000000');
  await pageC.fill('[data-field="name"]', '小柚');
  await pageC.press('[data-field="name"]', 'Enter');
  await pageC.waitForFunction(() => window.__live.session.getViewState().error !== null);
  await pageC.waitForTimeout(60);
  const expired = await pageC.evaluate(() => ({
    phase: window.__live.session.getViewState().phase,
    error: document.querySelector('[data-error]')?.textContent.trim(),
    name: document.querySelector('[data-field="name"]')?.value,
    code: document.querySelector('[data-field="code"]')?.value,
  }));
  ok(expired.phase === 'entry' && expired.error.includes('房间') && expired.name === '小柚' && expired.code === '000000', 'invalid invite shows the real server error and keeps nickname/code editable', expired);
  await pageC.fill('[data-field="code"]', code.toLowerCase());
  await pageC.press('[data-field="code"]', 'Enter');
  await waitPhase(pageC, 'lobby');
  await pageA.waitForFunction(() => window.__live.session.getViewState().room?.members.length === 3);
  ok((await pageC.locator('[data-room-code]').innerText()) === code, 'editing the code in place joins the real room (lowercase input normalised)');
  await pageC.click('.mp-room-head-actions [data-action="leave"]');
  await waitPhase(pageC, 'entry');
  await waitFor(() => pageA.evaluate(() => window.__live.session.getViewState().room?.members.length === 2), 'host sees C leave');
  ok(true, 'leaving the lobby removes the player for everyone in the room');
  await ctxC.close();

  // =======================================================================
  console.log('\n[U3] host AI fill / ready / start → 3 s countdown → live play on both browsers');
  await pageA.click('[data-action="toggle-ai"]');
  await waitFor(() => pageB.evaluate(() => window.__live.session.getViewState().room?.aiFill === true), 'guest sees AI fill');
  const afterAi = await pageB.evaluate(() => ({
    ai: document.querySelector('[data-action="toggle-ai"]')?.getAttribute('aria-checked'),
    disabled: document.querySelector('[data-action="toggle-ai"]')?.disabled,
    readyText: document.querySelector('[data-action="ready"]')?.textContent.trim(),
  }));
  ok(afterAi.ai === 'true' && afterAi.disabled === true && afterAi.readyText === '准备', 'guest sees AI fill on (read-only) and readiness reset');
  await pageA.click('[data-action="ready"]');
  await pageB.click('[data-action="ready"]');
  await waitFor(() => pageA.evaluate(() => document.querySelector('[data-action="start"]')?.disabled === false), 'host start enabled');
  await pageB.screenshot({ path: path.join(OUT, 'live-lobby-ready-mobile.png') });
  await pageA.click('[data-action="start"]');
  await waitPhase(pageA, 'countdown');
  await waitPhase(pageB, 'countdown');
  const cdView = await pageB.evaluate(() => ({
    num: document.querySelector('[data-count-num]')?.textContent,
    title: document.querySelector('[data-count-title]')?.textContent,
    roomHidden: !document.querySelector('.mp-room'),
  }));
  ok(['3', '2'].includes(cdView.num) && cdView.title === '准备开战' && cdView.roomHidden, 'both browsers show the server-driven 3 s countdown', cdView);
  await pageA.waitForTimeout(280); // settle the enter animation before the screenshot
  await pageA.screenshot({ path: path.join(OUT, 'live-countdown.png') });
  await waitPhase(pageA, 'playing', 9000);
  await waitPhase(pageB, 'playing', 9000);
  await pageA.waitForTimeout(250);
  const playUi = await Promise.all([
    pageA.evaluate(() => ({ lobbyHidden: document.querySelector('.mp-lobby').classList.contains('is-hidden'), panels: document.querySelectorAll('.mp-panel').length, debugHidden: document.getElementById('live-game').classList.contains('is-hidden'), frame: window.__live.lastFrame() })),
    pageB.evaluate(() => ({ lobbyHidden: document.querySelector('.mp-lobby').classList.contains('is-hidden'), panels: document.querySelectorAll('.mp-panel').length, debugHidden: document.getElementById('live-game').classList.contains('is-hidden'), frame: window.__live.lastFrame() })),
  ]);
  ok(playUi[0].lobbyHidden && playUi[1].lobbyHidden && playUi[0].panels === 0 && playUi[1].panels === 0, 'lobby disappears completely once both clients are in the round');
  ok(playUi[0].frame && playUi[1].frame && playUi[0].frame.roundId === playUi[1].frame.roundId && playUi[0].frame.seats === 8 && playUi[1].frame.seats === 8, 'both clients receive 8-seat round frames for the same match', { a: playUi[0].frame?.roundId, b: playUi[1].frame?.roundId });
  ok(playUi[0].frame.selfHoleId !== playUi[1].frame.selfHoleId && playUi[0].frame.tick > 0 && playUi[1].frame.tick > 0, 'each browser maps a different local hole ID');
  ok((await health()).connections >= 2, 'server reports two live WebSocket connections through the Vite proxy');

  // Host moves with the keyboard → local prediction display + authoritative movement.
  const moveA = await runKeyboardMove(pageA, 'host keyboard movement', {
    requestedKey: 'KeyD',
    holdMs: 900,
    settleMs: 650,
    threshold: 1.5,
    displacementCheck: 'east-x',
  });
  ok(moveA.after.tick > moveA.before.tick + 15, 'authoritative tick advances during live play', {
    before: moveA.before,
    after: moveA.after,
    key: moveA.key,
    tickDelta: moveA.timing.tickDelta,
    swallowed: moveA.swallowed,
    deathInterrupted: moveA.deathInterrupted,
  });
  const hostMoveMessage = moveA.key === 'KeyD'
    ? 'holding D moves the host hole east on the real server'
    : `holding ${moveA.key} moves the host hole on the real server (requested D lacked runway)`;
  ok(moveA.passed, hostMoveMessage, moveA);
  ok(Math.abs(moveA.after.display.x - moveA.after.pose.x) < 0.08, 'local display converges to the server position after release', {
    display: moveA.after.display,
    auth: moveA.after.pose,
    offset: moveA.after.prediction.offsetMagnitude,
    before: moveA.before,
    after: moveA.after,
    key: moveA.key,
    swallowed: moveA.swallowed,
    deathInterrupted: moveA.deathInterrupted,
  });
  // Guest sees host move.
  await waitFor(async () => {
    const auth = await pageB.evaluate(() => {
      const f = window.__live.lastFrame();
      return f;
    });
    return auth && auth.tick > 0;
  }, 'guest frames');
  await pageA.screenshot({ path: path.join(OUT, 'live-playing-host.png') });
  await pageB.screenshot({ path: path.join(OUT, 'live-playing-guest-mobile.png') });

  // Guest moves with the keyboard in its own browser.
  const moveB = await runKeyboardMove(pageB, 'guest keyboard movement', {
    requestedKey: 'KeyW',
    holdMs: 800,
    settleMs: 650,
    threshold: 1.5,
    displacementCheck: 'distance',
  });
  ok(moveB.passed, 'guest keyboard input moves its own real server hole', moveB);

  // Same-tick cross-client consistency via the harness tick snapshots.
  let common = null;
  for (let i = 0; i < 60 && !common; i++) {
    const [fa, fb] = await Promise.all([liveFrame(pageA), liveFrame(pageB)]);
    if (fa.tick === fb.tick) {
      const snapped = await Promise.all([pageA.evaluate((t) => window.__live.tickSnapshot(t), fa.tick), pageB.evaluate((t) => window.__live.tickSnapshot(t), fb.tick)]);
      if (snapped[0] && snapped[1]) {
        common = { tick: fa.tick, same: JSON.stringify(snapped[0]) === JSON.stringify(snapped[1]) };
      }
    } else await sleep(15);
  }
  ok(common && common.same, 'both browsers hold identical authoritative hole snapshots at the same tick', common);

  // =======================================================================
  console.log('\n[U4] refresh the guest tab → automatic reconnect from sessionStorage, same seat, no re-entry');
  const beforeRefresh = await pageB.evaluate(() => ({
    frame: window.__live.lastFrame(),
    cred: JSON.parse(sessionStorage.getItem('bh.online.reconnect.v1') || 'null'),
  }));
  ok(beforeRefresh.cred && beforeRefresh.cred.matchId === beforeRefresh.frame.roundId, 'guest tab stores its round reconnect credential in sessionStorage');
  await pageB.reload({ waitUntil: 'domcontentloaded' });
  await pageB.waitForFunction(() => window.__live && window.__live.ready);
  // Without any clicks the page restores itself into the playing round.
  await pageB.waitForFunction(() => window.__live.session.getViewState().phase === 'playing' && window.__live.session.getViewState().connection === 'connected', null, { timeout: 10000 });
  await pageB.waitForTimeout(350);
  const afterRefresh = await pageB.evaluate(() => ({
    phase: window.__live.session.getViewState().phase,
    frame: window.__live.lastFrame(),
    lobbyHidden: document.querySelector('.mp-lobby').classList.contains('is-hidden'),
    entryVisible: Boolean(document.querySelector('.mp-entry')),
    cred: JSON.parse(sessionStorage.getItem('bh.online.reconnect.v1') || 'null'),
    restored: window.__live.restored,
  }));
  ok(afterRefresh.restored === true && afterRefresh.phase === 'playing' && afterRefresh.lobbyHidden && !afterRefresh.entryVisible, 'refreshing mid-round restores straight into the game (no entry form, no re-typing nickname)', { restored: afterRefresh.restored, phase: afterRefresh.phase });
  ok(afterRefresh.frame && afterRefresh.frame.roundId === beforeRefresh.frame.roundId && afterRefresh.frame.selfHoleId === beforeRefresh.frame.selfHoleId, 'refresh reconnect restores the same match and same local seat identity', { before: beforeRefresh.frame.selfHoleId, after: afterRefresh.frame?.selfHoleId });
  ok(afterRefresh.cred && afterRefresh.cred.reconnectToken === beforeRefresh.cred.reconnectToken && afterRefresh.cred.playerId === beforeRefresh.cred.playerId, 'credential unchanged and reused after refresh');
  ok(afterRefresh.frame.tick > beforeRefresh.frame.tick, 'reconnected view resumes at a newer authoritative tick', { before: beforeRefresh.frame.tick, after: afterRefresh.frame.tick });
  await pageB.waitForTimeout(200);
  // Input still works after refresh reconnect. The precondition waits for the restored seat to be
  // alive, non-spectator, settled, controllable and pointed at a direction with enough runway;
  // the baseline is captured after that wait so respawn teleport is never credited as input.
  const moveRefresh = await runKeyboardMove(pageB, 'keyboard movement works after the refresh reconnect', {
    requestedKey: 'KeyS',
    holdMs: 700,
    settleMs: 550,
    threshold: 1.2,
    displacementCheck: 'distance',
    requireRestored: true,
  });
  ok(moveRefresh.passed, 'keyboard movement works after the refresh reconnect', moveRefresh);
  await pageB.screenshot({ path: path.join(OUT, 'live-after-refresh-mobile.png') });
  ok(pageA.__errors.length === 0 && pageB.__errors.length === 0, 'no page/console errors in either browser during live play and refresh restore', [...pageA.__errors, ...pageB.__errors]);

  // =======================================================================
  console.log('\n[U5] leaving the round from the in-game overlay');
  await pageB.click('#live-leave');
  await waitPhase(pageB, 'entry');
  await pageB.waitForTimeout(100);
  ok((await pageB.locator('.mp-entry').count()) === 1 && (await pageB.evaluate(() => sessionStorage.getItem('bh.online.reconnect.v1'))) === null, 'guest leaving shows the entry form again and clears the tab credential');
  await pageA.click('#live-leave');
  await waitPhase(pageA, 'entry');
  await waitFor(async () => (await health()).connections === 0, 'server sees sockets close', 5000, 100);
  ok(true, 'both sockets closed after leaving (server connections back to 0)');

  await ctxA.close();
  await ctxB.close();
  console.log(`\nLIVE BROWSER E2E PASS — ${passed} checks`);
} catch (err) {
  console.error('\nLIVE BROWSER E2E FAIL');
  console.error(err?.stack || err);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  for (const p of procs) {
    if (p.exitCode === null) p.kill('SIGTERM');
  }
  await sleep(200);
  for (const p of procs) {
    if (p.exitCode === null) p.kill('SIGKILL');
  }
  process.exit(process.exitCode ?? 0);
}
