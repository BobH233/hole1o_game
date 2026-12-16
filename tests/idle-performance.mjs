// Idle-work regressions: repeated HUD state must not rewrite styles/text/classes,
// finished or cleared particles must not re-upload buffers (while rings keep animating),
// and duplicate resize notifications must not resize the WebGL renderer twice.
// Usage: node tests/idle-performance.mjs
// The Vite server always binds an ephemeral 127.0.0.1 port (never a fixed port such as 19246).
import { chromium } from 'playwright-core';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const DT = 1 / 60;

let passed = 0;
function near(a, b, eps) {
  return Math.abs(a - b) <= eps;
}
function ok(cond, message, detail) {
  if (!cond) {
    const extra = detail === undefined ? '' : `\n  detail: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
    throw new Error(`ASSERT FAILED: ${message}${extra}`);
  }
  passed += 1;
  console.log(`  ✓ ${message}`);
}

const vite = await createServer({
  root: ROOT,
  configFile: false,
  logLevel: 'silent',
  server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false, watch: null },
});
await vite.listen();
const address = vite.httpServer?.address();
const port = address && typeof address === 'object' ? address.port : 0;
if (!port) {
  await vite.close();
  throw new Error('failed to bind ephemeral Vite port');
}

let browser = null;
try {
  browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--ignore-gpu-blocklist', '--enable-webgl', '--enable-unsafe-swiftshader', '--disable-gpu-sandbox', '--mute-audio'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  await page.goto(`http://127.0.0.1:${port}/?quality=high`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__game?.appPhase === 'menu', null, { timeout: 20000 });

  // -------------------------------------------------------------------------
  // FxSystem particle lifecycle / ring independence (isolated instance)
  // -------------------------------------------------------------------------
  console.log('\n[FxSystem lifecycle]');
  const fx = await page.evaluate(async () => {
    const DT = 1 / 60;
    const { FxSystem } = await import('/src/game/render/fx.ts');
    const sys = new FxSystem();
    const attrs = ['position', 'aColor', 'aSize', 'aAlpha'].map((n) => sys.points.geometry.attributes[n]);
    const versions = () => attrs.map((a) => a.version);
    const diff = (before, after) => after.map((v, i) => v - before[i]);
    const out = {};

    let v = versions();
    sys.update(DT);
    out.idleInitial = diff(v, versions());

    sys.ring(0, 0.5, 0, '#ff0000', 1, 3, 0.5, 0.9);
    const ring = sys.rings.find((r) => r.active);
    v = versions();
    sys.update(0.1);
    out.ringWhileIdle = {
      uploads: diff(v, versions()),
      active: ring.active,
      visible: ring.mesh.visible,
      scale: ring.mesh.scale.x,
      opacity: ring.material.opacity,
    };
    sys.update(0.5);
    out.ringFinished = { active: ring.active, visible: ring.mesh.visible };

    // Start a particle and check the first visible update.
    sys.emit(0, 1, 0, 1, 2, 0, '#ffffff', 0.3, 0.1, 0, 0);
    v = versions();
    sys.update(0.05);
    out.activeUpdate = {
      uploads: diff(v, versions()),
      size: sys.sizes[0],
      alpha: sys.alphas[0],
      x: sys.positions[0],
      y: sys.positions[1],
    };

    // A frozen frame (dt=0) with no new emit must not re-upload identical data.
    v = versions();
    sys.update(0);
    out.frozenNoEmit = diff(v, versions());

    // A new emit on a frozen frame must still upload once.
    sys.emit(1, 1, 0, 0, 0, 0, '#ffffff', 0.2, 0.5);
    v = versions();
    sys.update(0);
    out.frozenEmit = diff(v, versions());

    // Finish every particle: this last update must clear sizes/alphas and upload the zeros once.
    v = versions();
    sys.update(0.6);
    out.finishUpdate = {
      uploads: diff(v, versions()),
      sizesZero: sys.sizes.every((n) => n === 0),
      alphasZero: sys.alphas.every((n) => n === 0),
    };
    v = versions();
    for (let i = 0; i < 30; i++) sys.update(DT);
    out.idleAfterFinish = diff(v, versions());

    // clear() on an already-idle system has nothing to upload.
    v = versions();
    sys.clear();
    sys.update(DT);
    out.clearWhenIdle = diff(v, versions());

    // Re-activation after idle uploads fresh particle data.
    sys.emit(2, 1, 0, 0, 1, 0, '#ffffff', 0.4, 1, 0, 0);
    v = versions();
    sys.update(DT);
    out.reactivate = {
      uploads: diff(v, versions()),
      size: Math.max(...sys.sizes),
      alpha: Math.max(...sys.alphas),
    };

    // clear() while particles are alive uploads zero sizes/alphas immediately, then stays idle.
    sys.emit(3, 1, 0, 0, 1, 0, '#ffffff', 0.4, 1, 0, 0);
    sys.update(0.01);
    const activeBeforeClear = sys.sizes.some((n) => n > 0) && sys.alphas.some((n) => n > 0);
    v = versions();
    sys.clear();
    out.clearWhileActive = {
      uploads: diff(v, versions()),
      activeBeforeClear,
      sizesZero: sys.sizes.every((n) => n === 0),
      alphasZero: sys.alphas.every((n) => n === 0),
    };
    v = versions();
    for (let i = 0; i < 20; i++) sys.update(DT);
    out.idleAfterClear = diff(v, versions());

    // Re-emit after clear uploads again.
    sys.emit(4, 1, 0, 0, 1, 0, '#ffffff', 0.4, 0.5, 0, 0);
    v = versions();
    sys.update(DT);
    out.reemitAfterClear = { uploads: diff(v, versions()), hasSize: sys.sizes.some((n) => n > 0) };

    // clear() followed by emit() before the next update keeps the new particle visible.
    sys.clear();
    sys.emit(5, 1, 0, 0, 1, 0, '#ffffff', 0.4, 0.5, 0, 0);
    v = versions();
    sys.update(DT);
    out.clearThenEmit = { uploads: diff(v, versions()), hasSize: sys.sizes.some((n) => n > 0) };

    // Rings still animate while the particle system is completely idle and upload nothing.
    sys.clear();
    sys.ring(0, 0.2, 0, '#00ff00', 1, 2, 0.4, 0.8);
    const ring2 = sys.rings.find((r) => r.active);
    v = versions();
    sys.update(0.1);
    out.ringIdle2 = {
      uploads: diff(v, versions()),
      active: ring2.active,
      scale: ring2.mesh.scale.x,
      opacity: ring2.material.opacity,
    };
    v = versions();
    sys.update(1);
    out.ringDone2 = { uploads: diff(v, versions()), active: ring2.active, visible: ring2.mesh.visible };
    return out;
  });

  const allZero = (arr) => arr.every((n) => n === 0);
  const allUpload = (arr) => arr.every((n) => n === 1);
  ok(allZero(fx.idleInitial), 'idle particle system performs no buffer uploads', fx.idleInitial);
  ok(allZero(fx.ringWhileIdle.uploads), 'ring update does not upload particle buffers while idle', fx.ringWhileIdle);
  ok(fx.ringWhileIdle.active && fx.ringWhileIdle.visible && fx.ringWhileIdle.scale > 1 && fx.ringWhileIdle.opacity < 0.8 && fx.ringWhileIdle.opacity > 0.4, 'ring advances independently while particles are idle', fx.ringWhileIdle);
  ok(!fx.ringFinished.active && !fx.ringFinished.visible, 'ring hides itself when finished', fx.ringFinished);
  ok(allUpload(fx.activeUpdate.uploads), 'active particle uploads all four buffers', fx.activeUpdate.uploads);
  ok(near(fx.activeUpdate.size, 0.2325, 1e-4) && near(fx.activeUpdate.alpha, 1, 1e-4) && near(fx.activeUpdate.x, 0.05, 1e-4) && near(fx.activeUpdate.y, 1.1, 1e-4), 'active particle simulation values unchanged', fx.activeUpdate);
  ok(allZero(fx.frozenNoEmit), 'frozen frame without new emits skips particle uploads', fx.frozenNoEmit);
  ok(allUpload(fx.frozenEmit), 'frozen frame with a new emit uploads once', fx.frozenEmit);
  ok(allUpload(fx.finishUpdate.uploads) && fx.finishUpdate.sizesZero && fx.finishUpdate.alphasZero, 'last particle expiry zeroes sizes/alphas and uploads the clear', fx.finishUpdate);
  ok(allZero(fx.idleAfterFinish), 'frames after last particle expiry do not upload', fx.idleAfterFinish);
  ok(allZero(fx.clearWhenIdle), 'clear on an idle system does not upload', fx.clearWhenIdle);
  ok(allUpload(fx.reactivate.uploads) && fx.reactivate.size > 0 && fx.reactivate.alpha > 0, 're-activation after idle uploads again', fx.reactivate);
  ok(allUpload(fx.clearWhileActive.uploads) && fx.clearWhileActive.activeBeforeClear && fx.clearWhileActive.sizesZero && fx.clearWhileActive.alphasZero, 'clear while active zeroes and uploads immediately', fx.clearWhileActive);
  ok(allZero(fx.idleAfterClear), 'frames after clear stay idle without uploads', fx.idleAfterClear);
  ok(allUpload(fx.reemitAfterClear.uploads) && fx.reemitAfterClear.hasSize, 're-emit after clear uploads again', fx.reemitAfterClear);
  ok(allUpload(fx.clearThenEmit.uploads) && fx.clearThenEmit.hasSize, 'clear followed by emit before update keeps new particle data', fx.clearThenEmit);
  ok(allZero(fx.ringIdle2.uploads) && fx.ringIdle2.active && fx.ringIdle2.scale > 1 && fx.ringIdle2.opacity < 0.8, 'ring still updates with idle particles after clear', fx.ringIdle2);
  ok(allZero(fx.ringDone2.uploads) && !fx.ringDone2.active && !fx.ringDone2.visible, 'ring finishes independently with no particle uploads', fx.ringDone2);

  // Real game loop in menu: burst -> expire -> idle frames never bump attribute versions.
  console.log('\n[Integrated renderer loop]');
  const integrated = await page.evaluate(async () => {
    const g = window.__game;
    const sys = g.renderer.fx;
    const attrs = ['position', 'aColor', 'aSize', 'aAlpha'].map((n) => sys.points.geometry.attributes[n]);
    sys.burst(0, 1, 0, ['#ffffff', '#ffcc00'], 24, { life: 0.2 });
    await new Promise((r) => setTimeout(r, 900));
    const v0 = attrs.map((a) => a.version);
    await new Promise((r) => setTimeout(r, 450));
    const v1 = attrs.map((a) => a.version);
    return { idleUploads: v1.map((v, i) => v - v0[i]), sizesZero: sys.sizes.every((n) => n === 0) };
  });
  ok(integrated.sizesZero && allZero(integrated.idleUploads), 'real menu loop: expired particles stop uploading on idle frames', integrated);

  // Duplicate resize notifications (window resize + ResizeObserver) must call renderer.resize once.
  console.log('\n[Resize dedupe]');
  await page.evaluate(() => {
    const g = window.__game;
    window.__resizeLog = [];
    const orig = g.renderer.resize.bind(g.renderer);
    g.renderer.resize = (w, h) => {
      window.__resizeLog.push([w, h]);
      return orig(w, h);
    };
  });
  await page.setViewportSize({ width: 1024, height: 700 });
  await page.waitForTimeout(450);
  const resizeA = await page.evaluate(() => window.__resizeLog.slice());
  ok(resizeA.length === 1 && resizeA[0][0] === 1024 && resizeA[0][1] === 700, 'one viewport change calls renderer.resize once', resizeA);
  await page.evaluate(() => window.dispatchEvent(new Event('resize')));
  await page.waitForTimeout(200);
  const resizeB = await page.evaluate(() => ({
    log: window.__resizeLog.slice(),
    cw: document.getElementById('game').width,
    ch: document.getElementById('game').height,
  }));
  ok(resizeB.log.length === 1 && resizeB.cw === 1024 && resizeB.ch === 700, 'duplicate same-size resize event is ignored', resizeB);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.waitForTimeout(450);
  const resizeC = await page.evaluate(() => {
    const g = window.__game;
    const cw = document.getElementById('game').width;
    const ch = document.getElementById('game').height;
    return { log: window.__resizeLog.slice(), cw, ch, aspect: g.renderer.camera.aspect };
  });
  ok(resizeC.log.length === 2 && resizeC.cw === 1280 && resizeC.ch === 800 && near(resizeC.aspect, 1280 / 800, 1e-6), 'real viewport change still resizes canvas and camera', resizeC);

  // -------------------------------------------------------------------------
  // HUD no-op writes and cache invalidation
  // -------------------------------------------------------------------------
  console.log('\n[HUD idempotence]');
  const hud = await page.evaluate(() => {
    const g = window.__game;
    const ui = g.ui;
    const records = g.records;
    ui.enterGameplay();

    const styleWrites = [];
    const wrapStyle = (el) => {
      if (!el || el.__idleWrapped) return;
      el.__idleWrapped = true;
      const real = el.style;
      const proxy = new Proxy(real, {
        get(t, p) {
          if (p === 'setProperty') {
            return (name, value, priority) => {
              styleWrites.push(`setProperty:${name}`);
              return t.setProperty(name, value, priority);
            };
          }
          const v = Reflect.get(t, p, t);
          return typeof v === 'function' ? v.bind(t) : v;
        },
        set(t, p, v) {
          styleWrites.push(`set:${String(p)}`);
          return Reflect.set(t, p, v, t);
        },
      });
      Object.defineProperty(el, 'style', { configurable: true, get() { return proxy; } });
    };
    const wrapTree = (root) => {
      wrapStyle(root);
      root.querySelectorAll('*').forEach(wrapStyle);
    };
    const roots = ['hud', 'landmark-pointers', 'respawn-banner', 'joystick', 'fx-layer'].map((id) => document.getElementById(id));
    const observer = new MutationObserver(() => {});
    for (const root of roots) {
      observer.observe(root, { attributes: true, attributeFilter: ['style', 'class'], subtree: true, childList: true, characterData: true });
    }
    const takeMutations = () =>
      observer.takeRecords().map((rec) => {
        const target = rec.target;
        const name = target.id || (typeof target.className === 'string' ? target.className : target.nodeName);
        return `${rec.type}:${name}:${rec.attributeName || ''}`;
      });
    const resetLogs = () => {
      takeMutations();
      styleWrites.length = 0;
    };
    const measureRepeat = (label, fn, wrapNewRoots = []) => {
      for (const root of wrapNewRoots) wrapTree(root);
      resetLogs();
      fn();
      const mutations = takeMutations();
      const writes = styleWrites.slice();
      return { label, mutations, writes };
    };
    const baseline = structuredClone(g.sim.state);
    const landmarkIds = g.debug.landmarkIds.slice();
    const makeRace = () => {
      const s = structuredClone(baseline);
      s.phase = 'playing';
      s.mode = 'race';
      s.now = 20.5;
      s.timeLeft = 87.3;
      s.duration = 120;
      s.goldRushActive = true;
      s.goldRushEndsAt = s.now + 5.2;
      s.lateWarned = false;
      s.lateSpawned = false;
      const human = s.holes.find((h) => h.isHuman);
      human.alive = true;
      human.respawnAt = 0;
      human.score = 12345;
      human.r = 4.2;
      human.combo = 3;
      human.comboUntil = s.now + 3;
      human.magnetUntil = s.now + 8.4;
      human.boostUntil = s.now + 2.3;
      human.doubleUntil = s.now + 1.7;
      return s;
    };
    const results = { ok: true };

    // --- offline race HUD ---
    const raceA = makeRace();
    const firstMutations = (() => {
      ui.updateHud(raceA, records);
      return takeMutations().length;
    })();
    wrapTree(roots[0]);
    const noopRace = measureRepeat('race-noop', () => ui.updateHud(raceA, records));
    results.firstRaceMutations = firstMutations;
    results.raceText = {
      score: document.getElementById('hud-score').textContent,
      timer: document.getElementById('hud-timer').textContent,
      growth: document.getElementById('hud-growth-fill').getAttribute('style') || '',
      events: document.getElementById('hud-events').innerHTML,
      powerups: document.querySelectorAll('#powerups .powerup-chip').length,
      leaderboard: document.querySelectorAll('#lb-rows .lb-row').length,
      objectiveHidden: document.getElementById('hud-objective').classList.contains('is-hidden'),
      timerUrgent: document.getElementById('timer-wrap').classList.contains('urgent'),
    };

    const raceB = makeRace();
    raceB.timeLeft = 84.2;
    raceB.now = 24.1;
    raceB.goldRushActive = false;
    const raceBHuman = raceB.holes.find((h) => h.isHuman);
    raceBHuman.score = 15678;
    raceBHuman.r = 3.5;
    raceBHuman.combo = 0;
    raceBHuman.magnetUntil = raceB.now + 4.2;
    raceBHuman.boostUntil = 0;
    raceBHuman.doubleUntil = 0;
    resetLogs();
    ui.updateHud(raceB, records);
    const changedMutations = takeMutations();
    const changedWrites = styleWrites.slice();
    const raceBText = {
      score: document.getElementById('hud-score').textContent,
      timer: document.getElementById('hud-timer').textContent,
      growthStyle: document.getElementById('hud-growth-fill').getAttribute('style') || '',
      events: document.getElementById('hud-events').innerHTML,
      puTime: document.querySelector('#powerups .powerup-chip[data-pu="magnet"] .pu-time')?.textContent ?? '',
      puBarStyle: document.querySelector('#powerups .powerup-chip[data-pu="magnet"] .pu-bar span')?.getAttribute('style') ?? '',
      chips: document.querySelectorAll('#powerups .powerup-chip').length,
    };
    wrapTree(roots[0]);
    const noopRaceB = measureRepeat('race-changed-noop', () => ui.updateHud(raceB, records));

    // --- landmark objective visibility and cache invalidation across mode switches ---
    const landmark = structuredClone(raceB);
    landmark.mode = 'landmark';
    landmark.landmarksEaten = 1;
    landmark.entities[landmarkIds[0]].active = false;
    const landmarkA = measureRepeat('landmark-first', () => ui.updateHud(landmark, records));
    const landmarkVisible = {
      hidden: document.getElementById('hud-objective').classList.contains('is-hidden'),
      html: document.getElementById('hud-objective').innerHTML,
    };
    const noopLandmark = measureRepeat('landmark-noop', () => ui.updateHud(landmark, records));
    const raceAgain = structuredClone(landmark);
    raceAgain.mode = 'race';
    ui.updateHud(raceAgain, records);
    const raceAgainHidden = document.getElementById('hud-objective').classList.contains('is-hidden');
    const noopRaceAgain = measureRepeat('race-again-noop', () => ui.updateHud(raceAgain, records));

    // --- power-up expiry and re-acquisition ---
    const noPu = structuredClone(raceAgain);
    const noPuHuman = noPu.holes.find((h) => h.isHuman);
    noPuHuman.magnetUntil = 0;
    noPuHuman.boostUntil = 0;
    noPuHuman.doubleUntil = 0;
    ui.updateHud(noPu, records);
    const chipsAfterExpire = document.querySelectorAll('#powerups .powerup-chip').length;
    const reacquired = structuredClone(noPu);
    const reHuman = reacquired.holes.find((h) => h.isHuman);
    reHuman.magnetUntil = reacquired.now + 6.1;
    resetLogs();
    ui.updateHud(reacquired, records);
    const reacquireWrites = styleWrites.slice();
    const chip = document.querySelector('#powerups .powerup-chip[data-pu="magnet"]');
    const reacquiredDom = {
      chips: document.querySelectorAll('#powerups .powerup-chip').length,
      time: chip?.querySelector('.pu-time')?.textContent ?? '',
      bar: chip?.querySelector('.pu-bar span')?.getAttribute('style') ?? '',
    };
    const noopReacquired = measureRepeat('reacquired-noop', () => ui.updateHud(reacquired, records), [document.getElementById('powerups')]);
    const reacquiredTick = structuredClone(reacquired);
    reacquiredTick.now += 0.5;
    reacquiredTick.timeLeft = reacquired.timeLeft;
    resetLogs();
    ui.updateHud(reacquiredTick, records);
    const reacquiredTickWrites = styleWrites.slice();
    const reacquiredTickText = document.querySelector('#powerups .powerup-chip[data-pu="magnet"] .pu-time')?.textContent ?? '';

    // --- offline respawn countdown ---
    const respawnBase = structuredClone(noPu);
    respawnBase.now = 30;
    respawnBase.holes.find((h) => h.isHuman).alive = false;
    ui.showRespawn('测试对手', 50, 34.2);
    resetLogs();
    ui.updateHud(respawnBase, records);
    const respawnFirstWrites = styleWrites.slice();
    const respawnFirstText = document.querySelector('#respawn-banner em')?.textContent ?? '';
    const noopRespawn = measureRepeat('respawn-noop', () => ui.updateHud(respawnBase, records));
    const respawnNext = structuredClone(respawnBase);
    respawnNext.now = 30.5;
    resetLogs();
    ui.updateHud(respawnNext, records);
    const respawnNextText = document.querySelector('#respawn-banner em')?.textContent ?? '';
    const noopRespawnNext = measureRepeat('respawn-next-noop', () => ui.updateHud(respawnNext, records));
    ui.hideRespawn();

    // --- online HUD: status chip, late gold badge, respawn neutral countdown ---
    ui.enterOnlineGameplay();
    const onlineState = structuredClone(noPu);
    onlineState.now = 86.0;
    onlineState.timeLeft = 34;
    onlineState.goldRushActive = false;
    onlineState.lateWarned = true;
    onlineState.lateSpawned = false;
    onlineState.lateSpawnAt = 90.05;
    onlineState.entities.gold_test = { active: true };
    const onlineHuman = onlineState.holes.find((h) => h.isHuman);
    onlineHuman.alive = false;
    onlineHuman.respawnAt = 90.5;
    const onlineCtx = {
      roomCode: 'ROOM42',
      seats: onlineState.holes.map((h, i) => ({
        playerId: h.id,
        seat: i,
        name: h.name,
        isAiFill: false,
        aiControlled: false,
        isSelf: h.isHuman,
      })),
      spectator: false,
    };
    const status = { roomCode: 'ROOM42', rttMs: 42, connection: 'connected', spectator: false };
    ui.updateOnlineStatus(status);
    const statusFirst = {
      text: document.getElementById('hud-online-text').textContent,
      tone: document.getElementById('hud-online').dataset.tone || '',
    };
    const noopStatus = measureRepeat('online-status-noop', () => ui.updateOnlineStatus(status));
    ui.updateHud(onlineState, records, onlineCtx);
    const onlineText = {
      badge: document.getElementById('hud-events').textContent,
      respawn: document.querySelector('#respawn-banner em')?.textContent ?? '',
      rank: document.getElementById('hud-rank-mini').textContent,
      leaderboard: document.querySelectorAll('#lb-rows .lb-row').length,
      bestLabel: document.getElementById('hud-best-label').textContent,
      best: document.getElementById('hud-best').textContent,
    };
    wrapTree(roots[0]);
    const noopOnlineHud = measureRepeat('online-hud-noop', () => ui.updateHud(onlineState, records, onlineCtx));
    const onlineNext = structuredClone(onlineState);
    onlineNext.now += 0.5;
    onlineNext.lateSpawnAt = onlineState.lateSpawnAt;
    onlineNext.holes.find((h) => h.isHuman).respawnAt = onlineState.holes.find((h) => h.isHuman).respawnAt;
    resetLogs();
    ui.updateHud(onlineNext, records, onlineCtx);
    const onlineNextWrites = styleWrites.slice();
    const onlineNextText = document.querySelector('#respawn-banner em')?.textContent ?? '';
    const noopOnlineNext = measureRepeat('online-next-noop', () => ui.updateHud(onlineNext, records, onlineCtx));
    const reconnectStatus = { roomCode: 'ROOM42', rttMs: null, connection: 'reconnecting', spectator: false };
    ui.updateOnlineStatus(reconnectStatus);
    const statusNext = {
      text: document.getElementById('hud-online-text').textContent,
      className: document.getElementById('hud-online').className,
    };
    const noopReconnect = measureRepeat('online-status-reconnect-noop', () => ui.updateOnlineStatus(reconnectStatus));
    ui.hideOnlineStatus();
    ui.updateOnlineStatus(status);
    const statusRestored = {
      text: document.getElementById('hud-online-text').textContent,
      tone: document.getElementById('hud-online').dataset.tone || '',
    };

    // --- landmark edge pointers ---
    ui.enterGameplay();
    const pointerItems = [
      { index: 0, x: 100.04, y: 200.06, angle: 30, distance: 12.4 },
      { index: 2, x: 80.2, y: 300.7, angle: 130, distance: 55.6 },
    ];
    resetLogs();
    ui.updateLandmarkPointers(pointerItems);
    const pointerFirstMutations = takeMutations().length;
    wrapTree(roots[1]);
    const noopPointers = measureRepeat('pointers-noop', () => ui.updateLandmarkPointers(pointerItems.map((p) => ({ ...p }))));
    const pointerDom = [...document.querySelectorAll('#landmark-pointers .lm-pointer')].map((el) => ({
      left: el.getAttribute('style') || '',
      dist: el.querySelector('.lm-dist')?.textContent ?? '',
      arrow: el.querySelector('.lm-arrow')?.getAttribute('style') ?? '',
      distStyle: el.querySelector('.lm-dist')?.getAttribute('style') ?? '',
    }));
    const pointerItemsMoved = pointerItems.map((p) => ({ ...p, x: p.x + 5, y: p.y - 4, angle: p.angle + 15, distance: p.distance + 10 }));
    resetLogs();
    ui.updateLandmarkPointers(pointerItemsMoved);
    const pointerMoveWrites = styleWrites.slice();
    const pointerMovedDom = [...document.querySelectorAll('#landmark-pointers .lm-pointer')].map((el) => ({
      left: el.getAttribute('style') || '',
      dist: el.querySelector('.lm-dist')?.textContent ?? '',
    }));
    const noopPointersMoved = measureRepeat('pointers-moved-noop', () => ui.updateLandmarkPointers(pointerItemsMoved.map((p) => ({ ...p }))));
    ui.clearLandmarkPointers();
    ui.updateLandmarkPointers(pointerItems.map((p) => ({ ...p })));
    const pointerRestored = [...document.querySelectorAll('#landmark-pointers .lm-pointer')].map((el) => ({
      style: el.getAttribute('style') || '',
      arrow: el.querySelector('.lm-arrow')?.getAttribute('style') ?? '',
      distStyle: el.querySelector('.lm-dist')?.getAttribute('style') ?? '',
      dist: el.querySelector('.lm-dist')?.textContent ?? '',
    }));
    ui.updateLandmarkPointers([pointerItems[0]]);
    ui.updateLandmarkPointers(pointerItems.map((p) => ({ ...p })));
    wrapTree(roots[1]);
    const noopPointersRebuilt = measureRepeat('pointers-rebuilt-noop', () => ui.updateLandmarkPointers(pointerItems.map((p) => ({ ...p }))));

    // --- virtual joystick repeated style writes ---
    const joy = { active: true, startX: 320, startY: 420, knobX: 340, knobY: 405, pointerType: 'touch' };
    ui.setJoystick(joy);
    wrapTree(roots[3]);
    const noopJoystick = measureRepeat('joystick-noop', () => ui.setJoystick({ ...joy }));
    const joyMoved = { ...joy, knobX: 350, knobY: 390 };
    resetLogs();
    ui.setJoystick(joyMoved);
    const joyMoveWrites = styleWrites.slice();
    const joyDom = {
      base: document.getElementById('joy-base').getAttribute('style') || '',
      knob: document.getElementById('joy-knob').getAttribute('style') || '',
    };
    const noopJoystickMoved = measureRepeat('joystick-moved-noop', () => ui.setJoystick({ ...joyMoved }));
    resetLogs();
    ui.setJoystick({ active: false });
    const joyHiddenMutations = takeMutations();
    ui.setJoystick({ ...joyMoved });
    const joyShowAgainMutations = takeMutations();
    const joyShowAgainWrites = styleWrites.slice();
    ui.enterGameplay();
    ui.setJoystick({ ...joyMoved });
    const joyAfterResetWrites = styleWrites.slice();
    ui.hideJoystick();

    results.details = {
      raceBText,
      landmarkVisible,
      raceAgainHidden,
      chipsAfterExpire,
      reacquiredDom,
      reacquireWrites,
      reacquiredTickWrites,
      reacquiredTickText,
      respawnFirstWrites,
      respawnFirstText,
      respawnNextText,
      statusFirst,
      onlineText,
      onlineNextWrites,
      onlineNextText,
      statusNext,
      statusRestored,
      pointerFirstMutations,
      pointerDom,
      pointerMoveWrites,
      pointerMovedDom,
      pointerRestored,
      joyMoveWrites,
      joyDom,
      joyHiddenMutations,
      joyShowAgainMutations,
      joyShowAgainWrites,
      joyAfterResetWrites,
    };
    results.noops = {
      noopRace,
      noopRaceB,
      noopLandmark,
      noopRaceAgain,
      noopReacquired,
      noopRespawn,
      noopRespawnNext,
      noopStatus,
      noopOnlineHud,
      noopOnlineNext,
      noopReconnect,
      noopPointers,
      noopPointersMoved,
      noopPointersRebuilt,
      noopJoystick,
      noopJoystickMoved,
    };
    results.changedMutations = changedMutations;
    results.changedWrites = changedWrites;
    return results;
  });

  const noopClean = (entry) => entry.mutations.length === 0 && entry.writes.length === 0;
  for (const [name, entry] of Object.entries(hud.noops)) {
    ok(noopClean(entry), `repeating identical ${name.replace(/^noop/, 'HUD')} state makes no DOM/style writes`, entry);
  }
  ok(hud.firstRaceMutations > 0 && hud.raceText.score === '12,345' && hud.raceText.powerups === 3 && hud.raceText.leaderboard === 4 && hud.raceText.objectiveHidden, 'initial race HUD renders scores, power-ups, ranking and hidden objective', hud.raceText);
  ok(hud.changedMutations.length > 0 && hud.changedWrites.some((w) => w === 'setProperty:--p') && hud.changedWrites.some((w) => w === 'set:width'), 'changed HUD state still updates ring/growth styles and text', { mutations: hud.changedMutations.length, writes: hud.changedWrites, text: hud.details.raceBText });
  ok(hud.details.raceBText.score === '15,678' && hud.details.raceBText.timer !== '01:27' && hud.details.raceBText.puTime !== '' && hud.details.raceBText.puBarStyle.includes('width'), 'changed HUD values are reflected in the DOM', hud.details.raceBText);
  ok(!hud.details.landmarkVisible.hidden && hud.details.landmarkVisible.html.includes('1/3'), 'landmark objective pill shows and updates', hud.details.landmarkVisible);
  ok(hud.details.raceAgainHidden, 'race mode hides the landmark objective pill', hud.details.raceAgainHidden);
  ok(hud.details.chipsAfterExpire === 0 && hud.details.reacquiredDom.chips === 1 && hud.details.reacquiredDom.time === '6.1s' && hud.details.reacquiredDom.bar.includes('width') && !hud.details.reacquiredDom.bar.includes('0%'), 'power-up chips rebuild after expiry and re-acquisition', hud.details.reacquiredDom);
  ok(hud.details.reacquiredTickWrites.length > 0 && hud.details.reacquiredTickText !== '6.1s', 're-acquired power-up writes fresh time/bar values as they tick', { tickWrites: hud.details.reacquiredTickWrites, tickText: hud.details.reacquiredTickText });
  ok(hud.details.respawnFirstWrites.length === 0 && hud.details.respawnFirstText === '4.2s' && hud.details.respawnNextText === '3.7s', 'respawn countdown updates text only when the decimal changes', { firstWrites: hud.details.respawnFirstWrites, firstText: hud.details.respawnFirstText, nextText: hud.details.respawnNextText });
  ok(hud.details.statusFirst.text === '延迟 42 ms' && hud.details.statusFirst.tone === 'low' && hud.details.statusNext.text === '重连中' && hud.details.statusRestored.text === '延迟 42 ms' && hud.details.statusRestored.tone === 'low', 'online status chip updates on change and restores after hide', { first: hud.details.statusFirst, next: hud.details.statusNext, restored: hud.details.statusRestored });
  ok(hud.details.onlineText.badge.includes('金箱预告') && hud.details.onlineText.respawn === '4.5s' && hud.details.onlineText.leaderboard === 4 && hud.details.onlineText.bestLabel === '房间' && hud.details.onlineText.best === 'ROOM42', 'online HUD renders late badge, respawn countdown and room best', hud.details.onlineText);
  ok(hud.details.onlineText.respawn === '4.5s' && hud.details.onlineNextText === '4.0s', 'online respawn countdown ticks correctly after cache hit', { before: hud.details.onlineText.respawn, after: hud.details.onlineNextText });
  ok(hud.details.pointerFirstMutations > 0 && hud.details.pointerDom.length === 2 && hud.details.pointerDom[0].dist === '12m' && hud.details.pointerDom[0].left.includes('left') && hud.details.pointerDom[0].arrow.includes('transform') && hud.details.pointerDom[0].distStyle.includes('translateY'), 'landmark pointers render styles and distances', hud.details.pointerDom);
  ok(hud.details.pointerMoveWrites.length > 0 && hud.details.pointerMovedDom[0].left !== hud.details.pointerDom[0].left && hud.details.pointerMovedDom[0].dist !== hud.details.pointerDom[0].dist, 'moved landmark pointers update positions and distances', { moved: hud.details.pointerMovedDom, writes: hud.details.pointerMoveWrites });
  ok(hud.details.pointerRestored.length === 2 && hud.details.pointerRestored[0].style.includes('left') && hud.details.pointerRestored[0].arrow.includes('transform') && hud.details.pointerRestored[0].distStyle.includes('translateY') && hud.details.pointerRestored[0].dist === '12m', 'clearing and rebuilding landmark pointers reapplies cached styles', hud.details.pointerRestored);
  ok(hud.details.joyMoveWrites.length > 0 && hud.details.joyDom.base.includes('left') && hud.details.joyDom.knob.includes('transform'), 'joystick styles update when moved', { writes: hud.details.joyMoveWrites, dom: hud.details.joyDom });
  ok(hud.details.joyHiddenMutations.some((m) => m.includes(':class')) && hud.details.joyShowAgainMutations.some((m) => m.includes(':class')) && hud.details.joyShowAgainWrites.length === 0, 'hiding/showing joystick toggles visibility without rewriting unchanged styles', { hide: hud.details.joyHiddenMutations, show: hud.details.joyShowAgainMutations, writes: hud.details.joyShowAgainWrites });
  ok(hud.details.joyAfterResetWrites.length > 0, 'entering gameplay clears HUD style cache so joystick styles are written again', hud.details.joyAfterResetWrites);

  ok(errors.length === 0, 'no page or console errors during idle checks', errors);
  console.log(`\nIDLE PERFORMANCE PASS — ${passed} checks`);
} catch (err) {
  console.error('\nIDLE PERFORMANCE FAIL');
  console.error(err?.stack || err);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await vite.close();
}
