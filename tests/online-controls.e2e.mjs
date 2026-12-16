// Short standalone real-backend regression for online controls/pause/reconnect/leave.
// Spawns its own temporary server + Vite proxy ports and kills only those child processes.
// Usage: node tests/online-controls.e2e.mjs
// Optional: ONLINE_CONTROLS_E2E_PORT (default 18261), ONLINE_CONTROLS_E2E_VITE_PORT (default 5211), CHROME_PATH.
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SERVER_PORT = Number(process.env.ONLINE_CONTROLS_E2E_PORT || 18261);
const VITE_PORT = Number(process.env.ONLINE_CONTROLS_E2E_VITE_PORT || 5211);
const BASE = `http://127.0.0.1:${VITE_PORT}`;
const HEALTH = `http://127.0.0.1:${SERVER_PORT}/healthz`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
function ok(cond, message, detail) {
  if (!cond) {
    const extra = detail === undefined ? '' : `\n  detail: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
    throw new Error(`ASSERT FAILED: ${message}${extra}`);
  }
  passed += 1;
  console.log(`  ✓ ${message}`);
}
async function waitUntil(fn, label, timeoutMs = 15000, intervalMs = 50) {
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

const procs = [];
function spawnProc(cmd, args, opts) {
  const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', ...opts });
  let log = '';
  p.stdout.on('data', (d) => (log += String(d)));
  p.stderr.on('data', (d) => (log += String(d)));
  p.getLog = () => log;
  procs.push(p);
  return p;
}
function stopProcs() {
  for (const p of procs) {
    if (!p.pid) continue;
    try {
      if (process.platform !== 'win32') process.kill(-p.pid, 'SIGTERM');
      else p.kill('SIGTERM');
    } catch {
      try { p.kill('SIGTERM'); } catch { /* ignore */ }
    }
  }
}
process.on('exit', stopProcs);
async function portResponding(url) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(1200) });
    return r.ok;
  } catch {
    return false;
  }
}

let browser = null;
try {
  if (await portResponding(HEALTH) || await portResponding(`${BASE}/`)) {
    throw new Error(`temporary ports ${SERVER_PORT}/${VITE_PORT} are already serving something; refusing to reuse them. Set ONLINE_CONTROLS_E2E_PORT / ONLINE_CONTROLS_E2E_VITE_PORT.`);
  }
  const srvProc = spawnProc(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: path.join(ROOT, 'server'),
    env: { ...process.env, PORT: String(SERVER_PORT), HOST: '127.0.0.1', BALANCE_RECORD_DIR: 'off' },
  });
  await waitUntil(async () => {
    if (srvProc.exitCode !== null) throw new Error(`temporary server exited early (${srvProc.exitCode}):\n${srvProc.getLog()}`);
    return await portResponding(HEALTH);
  }, 'temporary server /healthz', 25000, 150);
  const viteProc = spawnProc(path.join(ROOT, 'node_modules', '.bin', 'vite'), ['--host', '127.0.0.1', '--port', String(VITE_PORT), '--strictPort', '--bypass-lock'], {
    cwd: ROOT,
    env: { ...process.env, BH_WS_TARGET: `ws://127.0.0.1:${SERVER_PORT}` },
  });
  await waitUntil(async () => {
    if (viteProc.exitCode !== null) throw new Error(`temporary vite exited early (${viteProc.exitCode}):\n${viteProc.getLog()}`);
    return await portResponding(`${BASE}/`);
  }, 'temporary vite server', 30000, 150);
  console.log(`temporary server :${SERVER_PORT} + vite proxy :${VITE_PORT}`);

  browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--ignore-gpu-blocklist', '--enable-webgl', '--enable-unsafe-swiftshader', '--disable-gpu-sandbox', '--mute-audio'],
  });

  async function newClient(name, contextOptions, pointerType) {
    const context = await browser.newContext({ ...contextOptions });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE }).catch(() => {});
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
    return { name, context, page, errors, pointerType };
  }
  async function openGame(client, roomCode = '') {
    await client.page.goto(`${BASE}/?quality=high${roomCode ? `&room=${roomCode}` : ''}`, { waitUntil: 'domcontentloaded' });
    await client.page.waitForFunction(() => window.__game?.appPhase === 'menu', null, { timeout: 15000 });
    await client.page.evaluate(() => document.fonts.ready);
    await client.page.waitForTimeout(250);
  }
  const info = (c) => c.page.evaluate(() => window.__game.debug.onlineInfo());
  const auth = (c) => c.page.evaluate(() => {
    const v = window.__game.online.getAuthoritativeView();
    if (!v) return null;
    const h = v.holes[v.you.playerId];
    return { tick: v.tick, phase: v.phase, matchId: v.matchId, self: h ? { x: h.x, z: h.z, alive: h.alive, r: h.r } : null };
  });
  const hud = (c) => c.page.evaluate(() => ({
    singlePauseVisible: !document.getElementById('screen-pause').classList.contains('is-hidden'),
    onlinePauseVisible: !document.getElementById('screen-online-pause').classList.contains('is-hidden'),
    entryVisible: Boolean(document.querySelector('.mp-entry')),
    joystickHidden: document.getElementById('joystick').classList.contains('is-hidden'),
  }));
  const inputState = (c) => c.page.evaluate(() => {
    const g = window.__game;
    const notPrevented = window.dispatchEvent(new KeyboardEvent('keydown', { code: 'ArrowRight', key: 'ArrowRight', bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'ArrowRight', key: 'ArrowRight', bubbles: true, cancelable: true }));
    return {
      enabled: g.input.isEnabled(),
      arrowConsumed: !notPrevented,
      joystickHidden: document.getElementById('joystick').classList.contains('is-hidden'),
    };
  });
  const probeJoystick = (c, pointerType) => c.page.evaluate((pt) => {
    const canvas = document.getElementById('game');
    const r = canvas.getBoundingClientRect();
    const pointerId = pt === 'touch' ? 41 : 42;
    const fire = (type, buttons, x, y) => canvas.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId, pointerType: pt, button: 0, buttons, isPrimary: true }));
    const x = r.left + r.width / 2;
    const y = r.top + r.height * 0.55;
    fire('pointerdown', 1, x, y);
    const joyAfterDown = !document.getElementById('joystick').classList.contains('is-hidden');
    fire('pointermove', 1, x + 44, y);
    const joyAfterMove = !document.getElementById('joystick').classList.contains('is-hidden');
    fire('pointerup', 0, x + 44, y);
    return { joyAfterDown, joyAfterMove };
  }, pointerType);
  const steerTowardCenter = (c) => c.page.evaluate((pointerType) => new Promise((resolve) => {
    const g = window.__game;
    const v = g.online.getAuthoritativeView();
    const h = v.holes[v.you.playerId];
    const b = v.layout.bounds;
    const before = { x: h.x, z: h.z };
    const cx = (b.minX + b.maxX) / 2;
    const cz = (b.minZ + b.maxZ) / 2;
    const dx = cx - h.x, dz = cz - h.z;
    const l = Math.hypot(dx, dz) || 1;
    const ux = dx / l, uz = dz / l;
    const AZ = 0.72;
    const RX = Math.cos(AZ), RZ = -Math.sin(AZ), UX = -Math.sin(AZ), UZ = -Math.cos(AZ);
    let sx = ux * RX + uz * RZ;
    let sy = ux * UX + uz * UZ;
    const sl = Math.hypot(sx, sy) || 1;
    sx /= sl;
    sy /= sl;
    const canvas = document.getElementById('game');
    const r = canvas.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height * 0.55;
    const pointerId = pointerType === 'touch' ? 77 : 78;
    const fire = (type, px, py, buttons) => canvas.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, clientX: px, clientY: py, pointerId, pointerType, button: 0, buttons, isPrimary: true,
    }));
    fire('pointerdown', x, y, 1);
    fire('pointermove', x + sx * 70, y - sy * 70, 1);
    const joyShownDuring = !document.getElementById('joystick').classList.contains('is-hidden');
    setTimeout(() => {
      fire('pointerup', x + sx * 70, y - sy * 70, 0);
      setTimeout(() => {
        const v2 = g.online.getAuthoritativeView();
        const h2 = v2.holes[v2.you.playerId];
        resolve({
          moved: Math.hypot(h2.x - before.x, h2.z - before.z),
          joyShownDuring,
          joyHiddenAfter: document.getElementById('joystick').classList.contains('is-hidden'),
          before,
          after: { x: h2.x, z: h2.z },
        });
      }, 160);
    }, 650);
  }), c.pointerType);

  const A = await newClient('host', { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 }, 'mouse');
  const B = await newClient('guest', { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, 'touch');
  await openGame(A);

  console.log('\n[S1] create/join/ready/start real room');
  await A.page.click('#btn-online');
  await waitUntil(() => A.page.evaluate(() => window.__game.online.getViewState().phase === 'entry' && Boolean(document.querySelector('.mp-entry'))), 'host entry form', 4000, 50);
  await A.page.fill('[data-field="name"]', '控件测');
  const entryError = A.page.locator('.mp-entry [data-error]');
  for (let attempt = 1; attempt <= 2; attempt++) {
    await A.page.fill('[data-field="code"]', 'K7M2QX');
    await A.page.click('[data-action="join"]');
    await A.page.waitForFunction(() => window.__game.online.getViewState().error !== null, null, { timeout: 5000 });
    ok((await entryError.textContent()).includes('不存在'), `missing room shows a server error on attempt ${attempt}`);
    await A.page.click('[data-action="close"]');
    await A.page.click('#btn-online');
    ok((await entryError.textContent()) === '', `reopening friend rooms clears the previous error after attempt ${attempt}`);
  }
  await A.page.click('[data-action="create"]');
  await waitUntil(async () => (await info(A)).phase === 'lobby', 'host lobby', 8000, 60);
  const roomCode = (await A.page.locator('[data-room-code]').innerText()).trim();
  ok(/^[A-Z0-9]{6}$/.test(roomCode), 'host creates a room', roomCode);
  await openGame(B, roomCode);
  await waitUntil(() => B.page.evaluate(() => Boolean(document.querySelector('.mp-entry')) && document.querySelector('[data-field="code"]')?.value === new URLSearchParams(location.search).get('room')), 'guest invite form', 4000, 50);
  await B.page.fill('[data-field="name"]', '触控测');
  await B.page.click('[data-action="join"]');
  await waitUntil(async () => (await info(B)).phase === 'lobby', 'guest lobby', 8000, 60);
  await A.page.click('[data-action="ready"]');
  await B.page.click('[data-action="ready"]');
  await waitUntil(async () => {
    const r = await A.page.evaluate(() => window.__game.online.getViewState().room?.members.filter((m) => !m.isAi).every((m) => m.ready));
    return r === true;
  }, 'both ready', 5000, 60);
  await A.page.click('[data-action="start"]');
  await waitUntil(async () => (await info(A)).phase === 'playing' && (await info(A)).inLiveUi === true, 'host live', 12000, 60);
  await waitUntil(async () => (await info(B)).phase === 'playing' && (await info(B)).inLiveUi === true, 'guest live', 12000, 60);
  await A.page.waitForTimeout(300);
  ok((await inputState(A)).enabled && (await inputState(B)).enabled, 'both live clients start with InputController enabled');

  console.log('\n[S2] desktop click #btn-pause → online menu; no single pause; server keeps ticking; resume restores input');
  const guard = await A.page.evaluate(() => {
    const g = window.__game;
    g.pauseGame();
    return {
      appPhase: g.appPhase,
      singlePauseVisible: !document.getElementById('screen-pause').classList.contains('is-hidden'),
      onlinePauseVisible: !document.getElementById('screen-online-pause').classList.contains('is-hidden'),
      inputEnabled: g.input.isEnabled(),
    };
  });
  ok(guard.appPhase === 'playing' && !guard.singlePauseVisible && !guard.onlinePauseVisible && guard.inputEnabled, 'pauseGame() is a guarded no-op during a live online round', guard);
  const tick0 = (await auth(A)).tick;
  await A.page.click('#btn-pause');
  await waitUntil(async () => (await info(A)).pauseOpen === true, 'desktop menu open', 3000, 30);
  const deskHud = await hud(A);
  const deskInput = await inputState(A);
  const deskJoy = await probeJoystick(A, 'mouse');
  ok(deskHud.onlinePauseVisible && !deskHud.singlePauseVisible, 'desktop #btn-pause opens online menu only');
  ok(!deskInput.enabled && !deskInput.arrowConsumed && !deskJoy.joyAfterDown && !deskJoy.joyAfterMove, 'desktop online menu disables InputController: no arrow consumption, no joystick', { input: deskInput, joy: deskJoy });
  await A.page.waitForTimeout(600);
  const tick1 = (await auth(A)).tick;
  ok(tick1 > tick0 + 5, 'server keeps ticking while desktop online menu is open', { before: tick0, after: tick1 });
  await A.page.click('#btn-online-resume');
  await waitUntil(async () => (await info(A)).pauseOpen === false, 'desktop menu closed', 3000, 30);
  await A.page.waitForTimeout(100);
  const deskResumeInput = await inputState(A);
  ok(deskResumeInput.enabled && deskResumeInput.arrowConsumed && deskResumeInput.joystickHidden, 'desktop resume re-enables InputController', deskResumeInput);
  const deskMove = await steerTowardCenter(A);
  ok(deskMove.moved > 0.5 && deskMove.joyShownDuring && deskMove.joyHiddenAfter, 'desktop client moves again after resume via real pointer input', deskMove);

  console.log('\n[S3] mobile real touch tap #btn-pause / resume; server keeps ticking; touch input restored');
  const tick2 = (await auth(B)).tick;
  await B.page.tap('#btn-pause');
  await waitUntil(async () => (await info(B)).pauseOpen === true, 'mobile menu open', 3000, 30);
  const mobHud = await hud(B);
  const mobInput = await inputState(B);
  const mobJoy = await probeJoystick(B, 'touch');
  ok(mobHud.onlinePauseVisible && !mobHud.singlePauseVisible, 'mobile real touch tap #btn-pause opens online menu only');
  ok(!mobInput.enabled && !mobInput.arrowConsumed && !mobJoy.joyAfterDown && !mobJoy.joyAfterMove, 'mobile online menu disables InputController: no arrow consumption, no joystick from canvas touch', { input: mobInput, joy: mobJoy });
  await B.page.waitForTimeout(600);
  const tick3 = (await auth(B)).tick;
  ok(tick3 > tick2 + 5, 'server keeps ticking while mobile touch-tapped online menu is open', { before: tick2, after: tick3 });
  await B.page.tap('#btn-online-resume');
  await waitUntil(async () => (await info(B)).pauseOpen === false, 'mobile menu closed', 3000, 30);
  await B.page.waitForTimeout(100);
  const mobResumeInput = await inputState(B);
  ok(mobResumeInput.enabled && mobResumeInput.arrowConsumed, 'mobile touch tap resume re-enables InputController', mobResumeInput);
  const mobMove = await steerTowardCenter(B);
  ok(mobMove.moved > 0.5 && mobMove.joyShownDuring && mobMove.joyHiddenAfter, 'mobile client moves again after touch resume via touch pointer input', mobMove);

  console.log('\n[S4] Escape path opens/closes the same online menu');
  await A.page.keyboard.press('Escape');
  await waitUntil(async () => (await info(A)).pauseOpen === true, 'Esc open', 2500, 30);
  const escHud = await hud(A);
  ok(escHud.onlinePauseVisible && !escHud.singlePauseVisible, 'Escape opens online menu (not single pause)');
  await A.page.keyboard.press('Escape');
  await waitUntil(async () => (await info(A)).pauseOpen === false, 'Esc close', 2500, 30);
  ok((await inputState(A)).enabled, 'Escape close restores input');

  console.log('\n[S5] forced spectator frame disables input and sends no inputs; restoring normal frame re-enables');
  await A.page.evaluate(() => {
    const g = window.__game;
    const tr = g.online.transport;
    if (!tr.__sendWrapped) {
      tr.__sendWrapped = true;
      window.__sentInputs = 0;
      const origSend = tr.send.bind(tr);
      tr.send = (m) => {
        if (m && m.type === 'input') window.__sentInputs += 1;
        return origSend(m);
      };
    }
    const o = g.online;
    if (!o.__origSampleDisplay) o.__origSampleDisplay = o.sampleDisplay.bind(o);
    o.sampleDisplay = (now) => {
      const f = o.__origSampleDisplay(now);
      if (f) f.spectator = true;
      return f;
    };
  });
  await A.page.waitForTimeout(180);
  const specInput = await inputState(A);
  const specJoy = await probeJoystick(A, 'mouse');
  ok(!specInput.enabled && !specInput.arrowConsumed && specJoy.joyAfterDown === false, 'spectator frame disables InputController: arrows not consumed and drag shows no joystick', { input: specInput, joy: specJoy });
  await A.page.evaluate(() => { window.__sentInputs = 0; });
  await A.page.waitForTimeout(300);
  const specSent = await A.page.evaluate(() => window.__sentInputs);
  ok(specSent === 0, 'spectator frame stops network movement input sampling (0 input frames sent)', specSent);
  await A.page.evaluate(() => {
    const o = window.__game.online;
    o.sampleDisplay = o.__origSampleDisplay;
  });
  await A.page.waitForTimeout(180);
  ok((await inputState(A)).enabled, 'leaving spectator state re-enables InputController');
  const afterSpecMove = await steerTowardCenter(A);
  ok(afterSpecMove.moved > 0.5, 'normal playback moves again after spectator state clears', afterSpecMove);

  console.log('\n[S6] socket drop → reconnect disables then restores InputController; movement works');
  await A.page.evaluate(() => {
    const inp = window.__game.input;
    if (inp.__logWrapped) return;
    inp.__logWrapped = true;
    inp.__log = [];
    const orig = inp.setEnabled.bind(inp);
    inp.setEnabled = (v) => {
      inp.__log.push(v);
      return orig(v);
    };
    window.__cStates = [];
    window.__game.online.subscribe((s) => window.__cStates.push(s.connection));
  });
  const beforeDrop = await auth(A);
  await A.page.evaluate(() => window.__game.online.transport.socket.close());
  const reconnected = await waitUntil(async () => {
    const i = await info(A);
    const a = await auth(A);
    return i.connection === 'connected' && a && a.tick > beforeDrop.tick + 2 ? { i, a } : null;
  }, 'reconnect same round', 12000, 40);
  await A.page.waitForTimeout(140);
  const reconnectLog = await A.page.evaluate(() => ({ log: window.__game.input.__log, states: window.__cStates, sent: window.__sentInputs }));
  ok(reconnectLog.states.includes('reconnecting') && reconnectLog.log.includes(false) && reconnectLog.log[reconnectLog.log.length - 1] === true, 'reconnect disables InputController while down then re-enables it when live resumes', reconnectLog);
  ok(reconnected.a.matchId === beforeDrop.matchId && (await inputState(A)).enabled, 'reconnect keeps same match and live input');
  const reconnectedMove = await steerTowardCenter(A);
  ok(reconnectedMove.moved > 0.5, 'client moves again after reconnect', reconnectedMove);

  console.log('\n[S7] mobile touch leave and desktop click leave disable input; other client stays running');
  const tickBeforeLeave = (await auth(A)).tick;
  await B.page.tap('#btn-pause');
  await waitUntil(async () => (await info(B)).pauseOpen === true, 'mobile menu before leave', 2500, 30);
  await B.page.tap('#btn-online-leave');
  await waitUntil(async () => (await info(B)).phase === 'entry', 'mobile leaves to entry', 5000, 50);
  await B.page.waitForTimeout(160);
  const leftB = await inputState(B);
  const leftBJoy = await probeJoystick(B, 'touch');
  ok(!leftB.enabled && !leftB.arrowConsumed && !leftBJoy.joyAfterDown && leftBJoy.joyAfterMove === false, 'mobile touch exit disables InputController: no arrows consumed, no joystick', { input: leftB, joy: leftBJoy });
  ok((await auth(A)).tick > tickBeforeLeave + 0 && (await info(A)).phase === 'playing', 'guest leaving does not stop the server or the other client');
  const tickAfterGuestLeave = (await auth(A)).tick;
  await A.page.waitForTimeout(450);
  ok((await auth(A)).tick > tickAfterGuestLeave + 3, 'round keeps advancing after guest touch exit');
  await A.page.click('#btn-pause');
  await waitUntil(async () => (await info(A)).pauseOpen === true, 'desktop menu before leave', 2500, 30);
  await A.page.click('#btn-online-leave');
  await waitUntil(async () => (await info(A)).phase === 'entry', 'desktop leaves to entry', 5000, 50);
  await A.page.waitForTimeout(160);
  const leftA = await inputState(A);
  const leftAJoy = await probeJoystick(A, 'mouse');
  ok(!leftA.enabled && !leftA.arrowConsumed && !leftAJoy.joyAfterDown, 'desktop click exit disables InputController: no arrows consumed, no joystick', { input: leftA, joy: leftAJoy });

  ok(A.errors.length === 0 && B.errors.length === 0, 'no page/console errors in either browser', { a: A.errors.slice(0, 5), b: B.errors.slice(0, 5) });
  console.log(`\nONLINE CONTROLS E2E PASS — ${passed} checks`);
  await A.context.close();
  await B.context.close();
} catch (err) {
  console.error('\nONLINE CONTROLS E2E FAIL');
  console.error(err?.stack || err);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  stopProcs();
}
