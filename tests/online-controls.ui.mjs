// Short standalone regression for online UI/control state (no backend server needed).
// Covers: second-death reconnect respawn banner (latest respawnAt, neutral, no old killer),
// ended-match restore hiding single-player menu/pause/result layers, gold_online popup tag/points,
// InputController disabled semantics, and single-player click/Esc pause-resume.
// Usage: node tests/online-controls.ui.mjs
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = Number(process.env.ONLINE_CONTROLS_UI_PORT || 5313);
const BASE = `http://127.0.0.1:${PORT}`;
const URL = `${BASE}/?quality=low`;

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

async function startVite() {
  const bin = path.join(ROOT, 'node_modules', '.bin', 'vite');
  const proc = spawn(bin, ['--host', '127.0.0.1', '--port', String(PORT), '--strictPort', '--bypass-lock'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  proc.stdout.on('data', (d) => (log += String(d)));
  proc.stderr.on('data', (d) => (log += String(d)));
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`vite exited early:\n${log}`);
    try {
      const res = await fetch(URL);
      if (res.ok) return proc;
    } catch {
      // not ready
    }
    await sleep(150);
  }
  proc.kill('SIGKILL');
  throw new Error(`vite did not start in time:\n${log}`);
}

let browser = null;
let vite = null;
try {
  vite = await startVite();
  browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--ignore-gpu-blocklist', '--enable-webgl', '--enable-unsafe-swiftshader', '--disable-gpu-sandbox', '--mute-audio'],
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__game?.appPhase === 'menu', null, { timeout: 15000 });
  await page.evaluate(() => document.fonts.ready);
  await sleep(200);

  console.log('\n[C1] respawn banner reconciliation (same-round reconnect after a second death)');
  const respawn = await page.evaluate(() => {
    const g = window.__game;
    const makeState = (now, alive, respawnAt) => {
      const s = JSON.parse(JSON.stringify(g.sim.state));
      s.mode = 'race';
      s.phase = 'playing';
      s.now = now;
      s.duration = 120;
      s.timeLeft = 120 - now;
      s.goldRushActive = false;
      s.lateWarned = false;
      s.lateSpawned = false;
      s.entities = {};
      const p = s.holes.find((h) => h.isHuman);
      p.alive = alive;
      p.respawnAt = respawnAt;
      p.score = 123;
      p.r = 1.1;
      p.combo = 0;
      p.comboUntil = 0;
      p.magnetUntil = 0;
      p.boostUntil = 0;
      p.doubleUntil = 0;
      return { s, p };
    };
    const ctxFor = (p) => ({
      roomCode: 'ABC123',
      spectator: false,
      seats: [{ playerId: p.id, seat: p.seat ?? 1, name: p.name, isAiFill: false, aiControlled: false, isSelf: true }],
    });
    const snap = () => ({
      hidden: document.getElementById('respawn-banner').classList.contains('is-hidden'),
      text: document.getElementById('respawn-text').innerText.replace(/\s+/g, ' '),
      hasPen: Boolean(document.querySelector('.respawn-pen')),
    });
    // Normal first death via event still names the killer/penalty while authoritative respawnAt matches.
    g.ui.showRespawn('旧击杀者', 50, 115);
    const first = snap();
    // Same-round reconnect snapshot: authoritative second death, new respawnAt, no playerDeath replay.
    const secondDead = makeState(110, false, 125);
    g.ui.updateHud(secondDead.s, g.records, ctxFor(secondDead.p));
    const second = snap();
    // Refresh-style neutral restore (no prior respawnInfo): stays neutral and uses authoritative respawnAt.
    g.ui.hideRespawn();
    const refreshDead = makeState(100, false, 130);
    g.ui.updateHud(refreshDead.s, g.records, ctxFor(refreshDead.p));
    const refresh = snap();
    // Alive snapshot clears the banner.
    const alive = makeState(101, true, 0);
    g.ui.updateHud(alive.s, g.records, ctxFor(alive.p));
    const afterAlive = snap();
    return { first, second, refresh, afterAlive };
  });
  ok(respawn.first.text.includes('旧击杀者') && !respawn.first.hidden && respawn.first.hasPen, 'normal online playerDeath still shows killer name and penalty', respawn.first);
  ok(!respawn.second.hidden && respawn.second.text.includes('重生') && !respawn.second.text.includes('吞掉') && !respawn.second.text.includes('旧击杀者') && !respawn.second.hasPen && respawn.second.text.includes('15.0s'), 'second death on same-round reconnect refreshes a neutral countdown from the latest respawnAt (15.0s), never reusing the old killer', respawn.second);
  ok(!respawn.refresh.hidden && respawn.refresh.text.includes('重生') && !respawn.refresh.text.includes('吞掉') && respawn.refresh.text.includes('30.0s'), 'refresh/full reconnect while dead rebuilds neutral countdown from authoritative respawnAt', respawn.refresh);
  ok(respawn.afterAlive.hidden && !respawn.afterAlive.text.includes('吞掉'), 'authoritative alive state hides the respawn banner');

  console.log('\n[C2] ended-match restore and online overlays clear single-player layers');
  const overlay = await page.evaluate(() => {
    const g = window.__game;
    const cls = (id) => document.getElementById(id).classList;
    g.ui.showMenu();
    g.ui.showPause(g.sim.state);
    cls('screen-result').remove('is-hidden');
    const before = {
      menuHidden: cls('screen-menu').contains('is-hidden'),
      pauseHidden: cls('screen-pause').contains('is-hidden'),
      resultHidden: cls('screen-result').contains('is-hidden'),
    };
    g.ui.showOnlineBackdropResult();
    const backdrop = {
      menuHidden: cls('screen-menu').contains('is-hidden'),
      pauseHidden: cls('screen-pause').contains('is-hidden'),
      resultHidden: cls('screen-result').contains('is-hidden'),
      onlinePauseHidden: cls('screen-online-pause').contains('is-hidden'),
      hudHidden: cls('hud').contains('is-hidden'),
      joystickHidden: cls('joystick').contains('is-hidden'),
    };
    g.ui.showMenu();
    g.ui.showPause(g.sim.state);
    cls('screen-result').remove('is-hidden');
    g.ui.leaveOnlineGameplay();
    const left = {
      pauseHidden: cls('screen-pause').contains('is-hidden'),
      resultHidden: cls('screen-result').contains('is-hidden'),
      onlinePauseHidden: cls('screen-online-pause').contains('is-hidden'),
      hudHidden: cls('hud').contains('is-hidden'),
    };
    g.ui.showMenu();
    return { before, backdrop, left };
  });
  ok(!overlay.before.menuHidden && !overlay.before.pauseHidden && !overlay.before.resultHidden, 'single-player menu/pause/result layers can be visible before online result restore', overlay.before);
  ok(overlay.backdrop.menuHidden && overlay.backdrop.pauseHidden && overlay.backdrop.resultHidden && overlay.backdrop.onlinePauseHidden && overlay.backdrop.hudHidden && overlay.backdrop.joystickHidden, 'ended-match restore hides single-player menu, pause and result layers as well as HUD/online menu/joystick', overlay.backdrop);
  ok(overlay.left.pauseHidden && overlay.left.resultHidden && overlay.left.onlinePauseHidden && overlay.left.hudHidden, 'leaving online gameplay clears stale single-player pause/result overlays', overlay.left);

  console.log('\n[C3] gold_online popup keeps 金箱 label and points');
  const popups = await page.evaluate(() => {
    const g = window.__game;
    const read = () => {
      const el = document.querySelector('.popup.score');
      return el ? { text: el.innerText.replace(/\s+/g, ' '), main: el.querySelector('.popup-main')?.textContent ?? '', tag: el.querySelector('.popup-tag')?.textContent ?? '' } : null;
    };
    g.ui.clearPopups();
    g.ui.popupScore(120, 200, 520, { kind: 'gold_online' });
    const online = read();
    g.ui.clearPopups();
    g.ui.popupScore(120, 200, 520, { kind: 'gold' });
    const singleGold = read();
    g.ui.clearPopups();
    g.ui.popupScore(120, 200, 260, { kind: 'landmark' });
    const landmark = read();
    g.ui.clearPopups();
    return { online, singleGold, landmark };
  });
  ok(popups.online && popups.online.main === '+520' && popups.online.tag.includes('金箱') && !popups.online.tag.includes('金潮'), 'gold_online popup shows +520 and the 金箱 tag (not 金潮)', popups.online);
  ok(popups.singleGold && popups.singleGold.main === '+520' && popups.singleGold.tag.includes('金潮'), 'single-player gold popup keeps its 金潮 tag', popups.singleGold);
  ok(popups.landmark && popups.landmark.main === '+260' && popups.landmark.tag.includes('地标'), 'landmark popup label unchanged', popups.landmark);

  console.log('\n[C4] InputController disabled does not consume arrows or show joystick; re-enable works');
  const inputCheck = await page.evaluate(() => {
    const g = window.__game;
    const canvas = document.getElementById('game');
    const fire = (type, pointerType, id, x, y, buttons) => canvas.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: id, pointerType, button: 0, buttons, isPrimary: true }));
    const r = canvas.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const arrow = () => {
      const notPrevented = window.dispatchEvent(new KeyboardEvent('keydown', { code: 'ArrowRight', key: 'ArrowRight', bubbles: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent('keyup', { code: 'ArrowRight', key: 'ArrowRight', bubbles: true, cancelable: true }));
      return notPrevented;
    };
    g.input.setEnabled(false);
    g.input.clear();
    const disabledArrowNotPrevented = arrow();
    fire('pointerdown', 'touch', 55, cx, cy, 1);
    fire('pointermove', 'touch', 55, cx + 50, cy, 1);
    const disabledJoyHidden = document.getElementById('joystick').classList.contains('is-hidden');
    fire('pointerup', 'touch', 55, cx + 50, cy, 0);
    g.input.setEnabled(true);
    g.input.clear();
    const enabledArrowPrevented = !arrow();
    fire('pointerdown', 'touch', 55, cx, cy, 1);
    fire('pointermove', 'touch', 55, cx + 50, cy, 1);
    const enabledJoyVisible = !document.getElementById('joystick').classList.contains('is-hidden');
    fire('pointerup', 'touch', 55, cx + 50, cy, 0);
    return { disabledArrowNotPrevented, disabledJoyHidden, enabledArrowPrevented, enabledJoyVisible, joyHiddenAfter: document.getElementById('joystick').classList.contains('is-hidden') };
  });
  ok(inputCheck.disabledArrowNotPrevented && inputCheck.disabledJoyHidden, 'disabled InputController neither consumes arrow keys nor starts a joystick from canvas press/drag', inputCheck);
  ok(inputCheck.enabledArrowPrevented && inputCheck.enabledJoyVisible && inputCheck.joyHiddenAfter, 'enabled InputController consumes arrows, shows joystick on drag and hides it on release', inputCheck);

  console.log('\n[C5] single-player click/Esc pause and resume still work');
  await page.click('#btn-start');
  await page.waitForFunction(() => window.__game.appPhase === 'playing', null, { timeout: 4000 });
  await sleep(200);
  await page.click('#btn-pause');
  await page.waitForFunction(() => window.__game.appPhase === 'paused', null, { timeout: 3000 });
  const spPaused = await page.evaluate(() => ({
    pauseVisible: !document.getElementById('screen-pause').classList.contains('is-hidden'),
    onlineVisible: !document.getElementById('screen-online-pause').classList.contains('is-hidden'),
    inputEnabled: window.__game.input.isEnabled(),
  }));
  ok(spPaused.pauseVisible && !spPaused.onlineVisible && !spPaused.inputEnabled, 'single-player click pause shows single pause only and disables InputController', spPaused);
  await page.click('#btn-resume');
  await page.waitForFunction(() => window.__game.appPhase === 'playing', null, { timeout: 3000 });
  const spResumed = await page.evaluate(() => ({
    pauseHidden: document.getElementById('screen-pause').classList.contains('is-hidden'),
    inputEnabled: window.__game.input.isEnabled(),
  }));
  ok(spResumed.pauseHidden && spResumed.inputEnabled, 'single-player click resume hides pause and enables InputController', spResumed);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => window.__game.appPhase === 'paused', null, { timeout: 3000 });
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => window.__game.appPhase === 'playing', null, { timeout: 3000 });
  ok(true, 'single-player Escape pause/resume toggle still works');

  ok(errors.length === 0, 'no page/console errors', errors.slice(0, 5));
  console.log(`\nONLINE CONTROLS UI PASS — ${passed} checks`);
  await context.close();
} catch (err) {
  console.error('\nONLINE CONTROLS UI FAIL');
  console.error(err?.stack || err);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  if (vite) vite.kill('SIGTERM');
}
