import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const URL = process.env.URL || 'http://127.0.0.1:5173/?quality=high';
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const OUT = process.env.OUT || 'tests/screens';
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

function fmt(n) {
  return Math.round(n).toLocaleString('en-US');
}

async function waitFor(page, fn, arg, timeout = 5000) {
  await page.waitForFunction(fn, arg, { timeout });
}

const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--ignore-gpu-blocklist', '--enable-webgl', '--enable-unsafe-swiftshader', '--disable-gpu-sandbox', '--mute-audio'],
});

const SECTIONS = process.env.SECTIONS ? process.env.SECTIONS.split(',') : null;
const want = (name) => !SECTIONS || SECTIONS.includes(name);
try {
  if (want('desktop')) await desktopFlow();
  if (want('rules')) await rulesFlow();
  if (want('mobile')) await mobileFlow();
  if (want('landscape')) await landscapeFlow();
  console.log(`\nSMOKE PASS — ${passed} checks`);
} catch (err) {
  console.error('\nSMOKE FAIL');
  console.error(err?.stack || err);
  process.exitCode = 1;
} finally {
  await browser.close();
}

// ===========================================================================
// Desktop: menus, controls, pickups, growth, gold rush, AI duel, results
// ===========================================================================
async function desktopFlow() {
  console.log('\n[desktop] boot & menu');
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console: ${msg.text()}`);
  });
  await page.goto(URL, { waitUntil: 'networkidle' });
  await waitFor(page, () => window.__game?.appPhase === 'menu');
  await page.waitForTimeout(800);

  const boot = await page.evaluate(() => {
    const g = window.__game;
    const q = (sel) => document.querySelector(sel);
    const rect = (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom }; };
    return {
      issues: g.debug.validateLayout(),
      fatalHidden: q('#fatal').classList.contains('is-hidden'),
      menuVisible: !q('#screen-menu').classList.contains('is-hidden'),
      hudHidden: q('#hud').classList.contains('is-hidden'),
      title: q('.title').getAttribute('aria-label'),
      modes: [...document.querySelectorAll('.mode-btn')].map((b) => b.dataset.mode),
      startText: q('#btn-start').textContent.trim(),
      canvas: rect(q('#game')),
      startBtn: rect(q('#btn-start')),
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
      zcoolLoaded: document.fonts.check('400 40px "ZCOOL KuaiLe"'),
      fredokaLoaded: document.fonts.check('700 30px "Fredoka"'),
      ids: {
        entities: Object.keys(g.sim.state.entities).sort(),
        holes: g.sim.state.holes.map((h) => h.id),
        pickups: Object.keys(g.sim.state.pickups).sort(),
      },
      viewIds: g.renderer.getViewIds().slice().sort(),
      renderCalls: g.renderer.renderer.info.render.calls,
      renderTris: g.renderer.renderer.info.render.triangles,
    };
  });
  ok(boot.issues.length === 0, 'layout validation has no overlaps / bad ids', boot.issues);
  ok(boot.fatalHidden && boot.menuVisible && boot.hudHidden, 'menu is the initial screen and WebGL booted');
  ok(boot.title === '黑洞大冒险' && /黑洞/.test(await page.locator('.title').innerText()), 'title copy is rendered');
  ok(boot.startText.includes('开始吞噬'), 'primary start button shows 开始吞噬');
  ok(boot.modes.join(',') === 'race,landmark', 'two modes are present');
  ok(boot.canvas.x === 0 && boot.canvas.y === 0 && boot.canvas.w === 1440 && boot.canvas.h === 900, 'canvas fills the viewport');
  ok(boot.scrollW <= boot.innerW && boot.startBtn.w >= 180 && boot.startBtn.bottom < 900, 'menu has no overflow and CTA fits');
  ok(boot.zcoolLoaded && boot.fredokaLoaded, 'local display fonts are loaded');
  ok(boot.ids.entities.length > 200 && boot.ids.entities.length === boot.viewIds.length, 'every eatable definition has a render view', {
    entities: boot.ids.entities.length,
    views: boot.viewIds.length,
  });
  ok(new Set(boot.ids.entities).size === boot.ids.entities.length, 'eatable IDs are unique and stable');
  ok(boot.ids.holes.join(',') === 'player,ai_pink,ai_mint,ai_grape', 'hole IDs are stable', boot.ids.holes);
  ok(boot.ids.pickups.join(',') === 'pickup_0,pickup_1,pickup_2,pickup_3,pickup_4,pickup_5,pickup_6,pickup_7', 'pickup pad IDs are stable');
  ok(boot.renderCalls > 40 && boot.renderTris > 100000, 'title scene is a live 3D render', { calls: boot.renderCalls, tris: boot.renderTris });
  await page.screenshot({ path: path.join(OUT, 'menu-desktop.png') });

  await page.click('[data-mode="landmark"]');
  await page.waitForTimeout(120);
  let menu = await page.evaluate(() => ({
    sel: [...document.querySelectorAll('.mode-btn')].map((b) => b.getAttribute('aria-selected')),
    active: document.querySelector('.mode-btn.is-active')?.dataset.mode,
    best: document.querySelector('#menu-best').textContent,
    wins: document.querySelector('#menu-wins').textContent,
    fastestHidden: document.querySelector('#menu-fastest').classList.contains('is-hidden'),
  }));
  ok(menu.active === 'landmark' && menu.sel.join(',') === 'false,true', 'landmark mode tab activates');
  ok(menu.best === '本地最佳 --' && menu.wins === '通关 0 次' && menu.fastestHidden, 'landmark record row starts empty');
  await page.click('[data-mode="race"]');
  await page.waitForTimeout(100);

  // ---- start race with one click -----------------------------------------
  await page.click('#btn-start');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(380);
  const started = await page.evaluate(() => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    const q = (s) => document.querySelector(s);
    return {
      simPhase: g.sim.state.phase,
      mode: g.sim.state.mode,
      menuHidden: q('#screen-menu').classList.contains('is-hidden'),
      hudVisible: !q('#hud').classList.contains('is-hidden'),
      score: p.score,
      r: p.r,
      x: p.x,
      z: p.z,
      timer: q('#hud-timer').textContent,
      scoreText: q('#hud-score').textContent,
      level: q('#hud-level').textContent,
      next: q('#hud-next').textContent,
      lbRows: document.querySelectorAll('#lb-rows .lb-row').length,
      meRows: document.querySelectorAll('#lb-rows .lb-row.is-me').length,
      noObjective: q('#hud-objective').classList.contains('is-hidden'),
      activeEntities: Object.values(g.sim.state.entities).filter((e) => e.active).length,
      ids: Object.keys(g.sim.state.entities).sort(),
      timeLeft: g.sim.state.timeLeft,
      duration: g.sim.state.duration,
    };
  });
  ok(started.menuHidden && started.hudVisible && started.simPhase === 'playing' && started.mode === 'race', 'start begins the race immediately');
  ok(started.duration === 120 && started.timeLeft > 118 && started.timeLeft <= 120, 'race uses a 120 second countdown', started.timeLeft);
  ok(/^0[12]:[0-5][0-9]$/.test(started.timer), 'HUD timer is rendered', started.timer);
  ok(started.score === 0 && started.scoreText === '0' && Math.abs(started.r - 0.92) < 1e-6, 'player starts fresh at radius 0.92');
  ok(Math.abs(started.x) < 2 && Math.abs(started.z) < 2, 'player spawns at the central crossing');
  ok(started.level.includes('Lv.1') && started.next.includes('下一阶'), 'growth HUD shows level and next tier');
  ok(started.lbRows === 4 && started.meRows === 1 && started.noObjective, 'leaderboard has 4 stable holes and race hides landmark objective');
  ok(JSON.stringify(started.ids) === JSON.stringify(boot.ids.entities), 'entity IDs stay identical across menu → round reset');
  ok(started.activeEntities >= 240, 'city starts populated', started.activeEntities);
  await page.waitForTimeout(1000); // let the opening toast fade

  // ---- keyboard movement (screen-relative) + release-to-stop ---------------
  console.log('\n[desktop] controls');
  await page.evaluate(() => {
    window.__game.debug.setPlayer(0, 0, 0.92);
    window.__game.debug.setHole('player', { vx: 0, vz: 0 });
  });
  await page.waitForTimeout(100);
  const beforeW = await page.evaluate(() => { const p = window.__game.sim.state.holes.find((h) => h.isHuman); return { x: p.x, z: p.z }; });
  await page.keyboard.down('KeyW');
  await page.waitForTimeout(850);
  await page.keyboard.up('KeyW');
  const afterW = await page.evaluate(() => {
    const p = window.__game.sim.state.holes.find((h) => h.isHuman);
    return { x: p.x, z: p.z, eaten: p.eaten, score: p.score, r: p.r };
  });
  const dxW = afterW.x - beforeW.x;
  const dzW = afterW.z - beforeW.z;
  ok(dxW < -2 && dzW < -2, 'W moves up-screen along the isometric ground axes', { dxW, dzW });
  ok(Math.abs(dxW / dzW - Math.tan(0.72)) < 0.2, 'W follows the camera azimuth');
  ok(afterW.score > 0 && afterW.eaten >= 1 && afterW.r > 0.92, 'moving through the crossing eats items and grows the hole', afterW);
  await page.waitForTimeout(360);
  let speed = await page.evaluate(() => { const p = window.__game.sim.state.holes.find((h) => h.isHuman); return Math.hypot(p.vx, p.vz); });
  ok(speed < 0.45, 'releasing keyboard stops the hole', speed);

  async function checkKey(code, expectedX, expectedZ, label) {
    await page.evaluate(() => {
      window.__game.debug.setPlayer(0, 0);
      window.__game.debug.setHole('player', { vx: 0, vz: 0 });
    });
    await page.waitForTimeout(90);
    const b = await page.evaluate(() => { const p = window.__game.sim.state.holes.find((h) => h.isHuman); return { x: p.x, z: p.z }; });
    await page.keyboard.down(code);
    await page.waitForTimeout(380);
    await page.keyboard.up(code);
    const a = await page.evaluate(() => { const p = window.__game.sim.state.holes.find((h) => h.isHuman); return { x: p.x, z: p.z }; });
    const dx = a.x - b.x;
    const dz = a.z - b.z;
    const len = Math.hypot(dx, dz) || 1;
    const dot = (dx / len) * expectedX + (dz / len) * expectedZ;
    ok(dot > 0.82 && len > 1.2, `${label} moves in the expected screen direction`, { dx: +dx.toFixed(2), dz: +dz.toFixed(2), dot: +dot.toFixed(2) });
    await page.waitForTimeout(280);
  }
  await checkKey('KeyS', Math.sin(0.72), Math.cos(0.72), 'S');
  await checkKey('KeyD', Math.cos(0.72), -Math.sin(0.72), 'D');
  await checkKey('KeyA', -Math.cos(0.72), Math.sin(0.72), 'A');
  await checkKey('ArrowUp', -Math.sin(0.72), -Math.cos(0.72), 'ArrowUp');
  await checkKey('ArrowLeft', -Math.cos(0.72), Math.sin(0.72), 'ArrowLeft');
  await checkKey('ArrowRight', Math.cos(0.72), -Math.sin(0.72), 'ArrowRight');
  await checkKey('ArrowDown', Math.sin(0.72), Math.cos(0.72), 'ArrowDown');

  // mouse drag
  async function dragOnce(start, end, hold = 330) {
    await page.evaluate(() => {
      window.__game.debug.setPlayer(0, 0);
      window.__game.debug.setHole('player', { vx: 0, vz: 0 });
    });
    await page.waitForTimeout(90);
    const b = await page.evaluate(() => { const p = window.__game.sim.state.holes.find((h) => h.isHuman); return { x: p.x, z: p.z }; });
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(end.x, end.y, { steps: 5 });
    const joy = await page.evaluate(() => ({
      visible: !document.getElementById('joystick').classList.contains('is-hidden'),
      left: parseFloat(document.getElementById('joy-base').style.left || '0'),
      top: parseFloat(document.getElementById('joy-base').style.top || '0'),
    }));
    await page.waitForTimeout(hold);
    const a = await page.evaluate(() => { const p = window.__game.sim.state.holes.find((h) => h.isHuman); return { x: p.x, z: p.z }; });
    await page.mouse.up();
    return { dx: a.x - b.x, dz: a.z - b.z, joy };
  }
  const dragRight = await dragOnce({ x: 720, y: 560 }, { x: 800, y: 560 });
  ok(dragRight.joy.visible && Math.abs(dragRight.joy.left - 720) < 1 && Math.abs(dragRight.joy.top - 560) < 1, 'joystick appears at the drag origin');
  ok(dragRight.dx > 1.6 && dragRight.dz < -1.2, 'mouse drag right moves screen-right', dragRight);
  await page.waitForTimeout(370);
  const postDrag = await page.evaluate(() => ({
    speed: Math.hypot(window.__game.sim.state.holes.find((h) => h.isHuman).vx, window.__game.sim.state.holes.find((h) => h.isHuman).vz),
    joyHidden: document.getElementById('joystick').classList.contains('is-hidden'),
  }));
  ok(postDrag.speed < 0.45 && postDrag.joyHidden, 'releasing the mouse stops the hole and hides the joystick', postDrag);
  const dragUp = await dragOnce({ x: 720, y: 580 }, { x: 720, y: 505 });
  ok(dragUp.dx < -1.2 && dragUp.dz < -1.5, 'mouse drag up moves up-screen', dragUp);
  await page.waitForTimeout(360);

  // ---- pause, mute, blur auto-pause, resume, replay -----------------------
  console.log('\n[desktop] pause / mute / visibility');
  await page.click('#btn-pause');
  await waitFor(page, () => window.__game.appPhase === 'paused');
  await page.waitForTimeout(150);
  const pausedA = await page.evaluate(() => ({
    now: window.__game.sim.state.now,
    pauseVisible: !document.getElementById('screen-pause').classList.contains('is-hidden'),
    hudHidden: document.getElementById('hud').classList.contains('is-hidden'),
    score: document.getElementById('pause-score').textContent,
    time: document.getElementById('pause-time').textContent,
  }));
  await page.waitForTimeout(450);
  const pausedB = await page.evaluate(() => ({ now: window.__game.sim.state.now }));
  ok(pausedA.pauseVisible && pausedA.hudHidden && pausedB.now === pausedA.now, 'pause freezes simulation time and swaps overlays');
  ok(/^\d/.test(pausedA.score) && /^0[12]:\d\d$/.test(pausedA.time), 'pause shows compact score/time summary', pausedA);
  await page.screenshot({ path: path.join(OUT, 'pause.png') });

  // mute from pause overlay
  await page.click('#btn-pause-mute');
  let muteState = await page.evaluate(() => ({
    cls: document.getElementById('app').classList.contains('is-muted'),
    stored: localStorage.getItem('blackhole_muted_v1'),
    label: document.getElementById('pause-mute-label').textContent,
  }));
  ok(muteState.cls && muteState.stored === '1' && muteState.label === '声音已关', 'mute toggles from the pause panel and persists');
  await page.click('#btn-pause-mute');
  muteState = await page.evaluate(() => ({
    cls: document.getElementById('app').classList.contains('is-muted'),
    stored: localStorage.getItem('blackhole_muted_v1'),
    label: document.getElementById('pause-mute-label').textContent,
  }));
  ok(!muteState.cls && muteState.stored === '0' && muteState.label === '声音开启', 'unmute works from pause');

  await page.click('#btn-resume');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(320);
  const resumed = await page.evaluate(() => ({
    now: window.__game.sim.state.now,
    pauseHidden: document.getElementById('screen-pause').classList.contains('is-hidden'),
    hudVisible: !document.getElementById('hud').classList.contains('is-hidden'),
  }));
  ok(resumed.pauseHidden && resumed.hudVisible && resumed.now > pausedB.now + 0.15, 'resume continues from the frozen time');

  // blur auto-pauses and clears held keys
  await page.keyboard.down('KeyD');
  await page.waitForTimeout(120);
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await waitFor(page, () => window.__game.appPhase === 'paused');
  await page.keyboard.up('KeyD');
  const blurNow = await page.evaluate(() => window.__game.sim.state.now);
  await page.waitForTimeout(260);
  const blurNow2 = await page.evaluate(() => window.__game.sim.state.now);
  ok(blurNow2 === blurNow, 'window blur auto-pauses and stops the clock');
  await page.click('#btn-resume');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(420);
  const afterBlur = await page.evaluate(() => {
    const p = window.__game.sim.state.holes.find((h) => h.isHuman);
    return { speed: Math.hypot(p.vx, p.vz) };
  });
  ok(afterBlur.speed < 0.6, 'input captured before blur does not stick after resume', afterBlur);

  // replay from pause
  await page.click('#btn-pause');
  await waitFor(page, () => window.__game.appPhase === 'paused');
  await page.click('#btn-pause-replay');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(300);
  const replayed = await page.evaluate(() => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    return {
      score: p.score, r: p.r, x: p.x, z: p.z, timeLeft: g.sim.state.timeLeft,
      pauseHidden: document.getElementById('screen-pause').classList.contains('is-hidden'),
      hudVisible: !document.getElementById('hud').classList.contains('is-hidden'),
      pickupsActive: Object.values(g.sim.state.pickups).filter((p2) => p2.active).length,
      goldActive: Object.values(g.sim.state.entities).filter((e) => e.id.startsWith('gold_') && e.active).length,
    };
  });
  ok(replayed.score === 0 && Math.abs(replayed.r - 0.92) < 1e-6 && replayed.timeLeft > 118, 'pause → 重开本局 resets player and clock', replayed);
  ok(replayed.pauseHidden && replayed.hudVisible && replayed.pickupsActive === 8 && replayed.goldActive === 0, 'restart restores HUD, pickups and hides gold crates');

  // ---- pickups: magnet / boost / double ---------------------------------
  console.log('\n[desktop] pickups');
  await page.evaluate(() => window.__game.debug.setPlayer(0, 11.2, 0.92));
  await waitFor(page, () => window.__game.sim.state.pickups.pickup_0.active === false);
  await page.waitForTimeout(120);
  let pick = await page.evaluate(() => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    return {
      magnetLeft: p.magnetUntil - g.sim.state.now,
      chip: document.querySelector('.powerup-chip.magnet')?.innerText || '',
      bar: document.querySelector('.powerup-chip.magnet .pu-bar span')?.style.width || '',
      eaten: p.eaten,
      grabbed: Object.values(g.sim.state.entities).filter((e) => e.grabbed).length,
    };
  });
  ok(pick.magnetLeft > 7.5 && pick.magnetLeft <= 9, 'magnet pickup starts the 9s vortex timer', pick);
  ok(pick.chip.includes('磁力漩涡') && parseFloat(pick.bar) > 60, 'magnet chip shows name, countdown and bar', pick);
  await page.waitForTimeout(420);
  const magnetEffect = await page.evaluate(() => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    return { eaten: p.eaten, grabbed: Object.values(g.sim.state.entities).filter((e) => e.grabbed).length };
  });
  ok(magnetEffect.eaten > pick.eaten || magnetEffect.grabbed > 0, 'magnet vortex actually pulls nearby objects toward the hole', { pick, magnetEffect });
  await page.evaluate(() => { const g = window.__game; g.debug.setHole('player', { magnetUntil: 0 }); });
  await page.waitForTimeout(220);
  ok(await page.evaluate(() => !document.querySelector('.powerup-chip.magnet')), 'magnet chip disappears once its timer ends');

  // boost
  await page.evaluate(() => window.__game.debug.setPlayer(-12.5, 0, 0.92));
  await waitFor(page, () => window.__game.sim.state.pickups.pickup_2.active === false);
  await page.waitForTimeout(120);
  pick = await page.evaluate(() => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    return {
      left: p.boostUntil - g.sim.state.now,
      chip: document.querySelector('.powerup-chip.boost')?.innerText || '',
      bar: document.querySelector('.powerup-chip.boost .pu-bar span')?.style.width || '',
    };
  });
  ok(pick.left > 5.0 && pick.left <= 5.5 + 0.05 && pick.chip.includes('冲刺') && parseFloat(pick.bar) > 80, 'boost pickup starts the 5.5s dash timer with chip', pick);
  await page.evaluate(() => { window.__game.debug.setPlayer(0, 0); window.__game.debug.setHole('player', { vx: 0, vz: 0 }); });
  await page.waitForTimeout(80);
  await page.keyboard.down('KeyD');
  await page.waitForTimeout(420);
  const boostSpeed = await page.evaluate(() => { const p = window.__game.sim.state.holes.find((h) => h.isHuman); return Math.hypot(p.vx, p.vz); });
  await page.keyboard.up('KeyD');
  ok(boostSpeed > 13.0, 'dash makes the hole noticeably faster', boostSpeed);
  await page.waitForTimeout(280);
  await page.evaluate(() => { const g = window.__game; g.debug.setHole('player', { boostUntil: g.sim.state.now + 0.1 }); });
  await page.waitForTimeout(430);
  ok(await page.evaluate(() => !document.querySelector('.powerup-chip.boost')), 'boost chip expires with its timer');

  // double points
  await page.evaluate(() => { window.__game.debug.setPlayer(12.5, 0, 0.92); window.__game.debug.setHole('player', { vx: 0, vz: 0 }); });
  await waitFor(page, () => window.__game.sim.state.pickups.pickup_1.active === false);
  await page.waitForTimeout(120);
  pick = await page.evaluate(() => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    return {
      left: p.doubleUntil - g.sim.state.now,
      chip: document.querySelector('.powerup-chip.double')?.innerText || '',
      mult: document.getElementById('hud-mult').textContent,
      multHidden: document.getElementById('hud-mult').classList.contains('is-hidden'),
    };
  });
  ok(pick.left > 9.5 && pick.left <= 11.05 && pick.chip.includes('双倍积分') && !pick.multHidden && pick.mult === '×2', 'double-points pickup shows its 11s chip and ×2 badge', pick);

  const doubleTest = await page.evaluate(() => {
    const g = window.__game;
    const defs = g.debug.defs();
    const houseId = Object.keys(defs).find((id) => defs[id].kind === 'house' && Math.abs(defs[id].x - 9.3) < 0.2 && Math.abs(defs[id].z + 41.3) < 0.2);
    return { houseId };
  });
  ok(!!doubleTest.houseId, 'can locate a deterministic house by stable ID', doubleTest);
  await page.evaluate(() => {
    window.__dbgPopups = [];
    const orig = window.__game.ui.popupScore.bind(window.__game.ui);
    window.__game.ui.popupScore = (...args) => {
      window.__dbgPopups.push({ text: `+${args[2]}`, opts: args[3], t: Math.round(performance.now()) });
      return orig(...args);
    };
  });
  await page.evaluate(() => {
    const g = window.__game;
    const now = g.sim.state.now;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    g.debug.setHole('player', { combo: 0, comboUntil: 0, magnetUntil: 0, boostUntil: 0, doubleUntil: now + 9, vx: 0, vz: 0 });
    g.debug.setPlayer(9.3, -38.2, 2.6);
    window.__doubleBase = p.score;
  });
  await waitFor(page, (id) => window.__game.sim.state.entities[id].active === false, doubleTest.houseId);
  const scoreDelta = await page.evaluate(() => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    return { delta: p.score - (window.__doubleBase || 0), total: p.score, r: p.r, mult: document.getElementById('hud-mult').textContent };
  });
  // Base house score 260, fresh combo ×1, double ×2 = 520. No other edible object is in reach.
  ok(scoreDelta.delta === 520, 'double points doubles a fresh 260-point house to 520', scoreDelta);
  await page.waitForTimeout(300);
  const popupInfo = await page.evaluate(() => ({
    texts: [...document.querySelectorAll('.popup.score')].map((el) => el.innerText.replace(/\s+/g, ' ')),
    dbg: window.__dbgPopups,
  }));
  ok(popupInfo.texts.some((t) => t.includes('+520') && t.includes('×2')), 'floating score popup shows doubled points and multiplier', popupInfo);

  await page.evaluate(() => { const g = window.__game; g.debug.setHole('player', { combo: 0, comboUntil: 0, doubleUntil: g.sim.state.now + 0.1 }); });
  await page.waitForTimeout(450);
  let expiry = await page.evaluate(() => ({
    chip: !!document.querySelector('.powerup-chip.double'),
    multHidden: document.getElementById('hud-mult').classList.contains('is-hidden'),
    anyChip: !!document.querySelector('.powerup-chip'),
  }));
  ok(!expiry.chip && expiry.multHidden && !expiry.anyChip, 'double-points chip and ×2 badge expire cleanly', expiry);
  await page.evaluate(() => { const g = window.__game; g.sim.state.pickups.pickup_1.respawnAt = g.sim.state.now + 0.08; });
  await waitFor(page, () => window.__game.sim.state.pickups.pickup_1.active === true);
  ok(true, 'collected pickup pad respawns after its cooldown');
  await page.screenshot({ path: path.join(OUT, 'pickup-expired.png') });

  // ---- building swallow + growth + screenshot ----------------------------
  console.log('\n[desktop] building swallow & growth');
  await page.click('#btn-pause');
  await waitFor(page, () => window.__game.appPhase === 'paused');
  await page.click('#btn-pause-replay');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(280);
  const beforeBuilding = await page.evaluate(() => {
    const g = window.__game;
    const defs = g.debug.defs();
    const nearby = Object.keys(defs).filter((id) => ['house', 'building', 'tall'].includes(defs[id].kind) && g.sim.state.entities[id].active && Math.hypot(defs[id].x + 19.4, defs[id].z + 15.0) < 7);
    return { nearby };
  });
  await page.evaluate(() => window.__game.debug.setPlayer(-19.4, -13.72, 3.95));
  await waitFor(page, () => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    return p.r > 4.1 && p.level >= 4;
  }, null, 4000);
  await page.waitForTimeout(250);
  const midEat = await page.evaluate(() => ({
    toast: document.getElementById('toast').textContent,
    toastVisible: !document.getElementById('toast').classList.contains('is-hidden'),
    popups: document.querySelectorAll('.popup.score').length,
    level: document.getElementById('hud-level').textContent,
    next: document.getElementById('hud-next').textContent,
  }));
  ok(midEat.level.includes('城市主宰') && midEat.next.includes('全城通吃'), 'growth HUD upgrades to Lv.5 / 全城通吃', midEat);
  ok(midEat.toastVisible && midEat.toast.includes('进化') && midEat.toast.includes('城市主宰'), 'level-up toast announces the new tier', midEat.toast);
  ok(midEat.popups >= 1, 'score popups appear above the hole while swallowing', midEat.popups);
  await page.screenshot({ path: path.join(OUT, 'eat-building-mid.png') });
  await page.waitForTimeout(720);
  const afterBuilding = await page.evaluate((nearby) => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    return {
      r: p.r, score: p.score, level: p.level, eaten: p.eaten,
      remainingNearby: nearby.filter((id) => g.sim.state.entities[id].active),
      hudScore: document.getElementById('hud-score').textContent,
      lbMe: document.querySelector('#lb-rows .lb-row.is-me .lb-score')?.textContent,
      meRank: document.querySelector('#lb-rows .lb-row.is-me')?.dataset.rank,
    };
  }, beforeBuilding.nearby);
  ok(afterBuilding.r > 4.1 && afterBuilding.level >= 4, 'player grows from r=3.95 to landmark-capable size by swallowing buildings', afterBuilding);
  ok(afterBuilding.remainingNearby.length < beforeBuilding.nearby.length, 'at least one building is removed from the world', { before: beforeBuilding.nearby, after: afterBuilding.remainingNearby });
  ok(afterBuilding.hudScore === fmt(afterBuilding.score) && afterBuilding.score >= 500, 'score counter reflects swallowed buildings', afterBuilding);
  ok(afterBuilding.eaten >= 1 && afterBuilding.lbMe === fmt(afterBuilding.score), 'leaderboard tracks the new score and rank', afterBuilding);
  await page.screenshot({ path: path.join(OUT, 'eat-building-after.png') });

  // ---- gold rush ----------------------------------------------------------
  console.log('\n[desktop] gold rush');
  await page.click('#btn-pause');
  await waitFor(page, () => window.__game.appPhase === 'paused');
  await page.click('#btn-pause-replay');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(260);
  await page.evaluate(() => {
    const g = window.__game;
    const s = g.sim.state;
    // Keep the gold-rush measurement deterministic: no wandering pedestrians/traffic in reach.
    for (const [id, st] of Object.entries(s.entities)) {
      if (id.startsWith('ped_') || id.startsWith('car_')) { st.active = false; st.respawnAt = 9999; }
    }
    g.debug.setPlayer(0, -15.6, 2.0);
    g.debug.setHole('player', { vx: 0, vz: 0, combo: 0, comboUntil: 0 });
    s.goldRushStart = s.now + 0.08;
    s.goldRushTriggered = false;
  });
  await waitFor(page, () => window.__game.sim.state.goldRushActive === true, null, 3000);
  await page.waitForTimeout(180);
  const gold = await page.evaluate(() => {
    const g = window.__game;
    return {
      goldActive: Object.values(g.sim.state.entities).filter((e) => e.id.startsWith('gold_') && e.active).length,
      toast: document.getElementById('toast').textContent,
      badge: document.querySelector('.event-badge.gold')?.innerText || '',
      mult: document.getElementById('hud-mult').textContent,
      multHidden: document.getElementById('hud-mult').classList.contains('is-hidden'),
      pScore: g.sim.state.holes.find((h) => h.isHuman).score,
    };
  });
  ok(gold.goldActive === 8, 'gold rush activates all 8 golden crates', gold);
  ok(gold.toast.includes('金潮来袭') && gold.badge.includes('金潮 ×2') && !gold.multHidden && gold.mult === '×2', 'gold rush toast, HUD badge and ×2 tag are shown', gold);
  await page.screenshot({ path: path.join(OUT, 'gold-rush.png') });
  await page.evaluate(() => { window.__game.debug.setPlayer(0, 18.8, 2.0); window.__game.debug.setHole('player', { combo: 0, comboUntil: 0, vx: 0, vz: 0 }); });
  await waitFor(page, () => window.__game.sim.state.entities.gold_01.active === false, null, 3000);
  await page.waitForTimeout(240);
  const goldEat = await page.evaluate(() => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    return { score: p.score, combo: p.combo, crates: Object.values(g.sim.state.entities).filter((e) => e.id.startsWith('gold_') && e.active).length };
  });
  ok(goldEat.score === 600 && goldEat.combo === 1, 'a golden crate scores 300 × 2 = 600 during the rush', goldEat);
  await page.evaluate(() => { const g = window.__game; g.sim.state.goldRushEndsAt = g.sim.state.now + 0.08; });
  await waitFor(page, () => window.__game.sim.state.goldRushActive === false, null, 3000);
  await page.waitForTimeout(220);
  const goldEnd = await page.evaluate(() => ({
    active: Object.values(window.__game.sim.state.entities).filter((e) => e.id.startsWith('gold_') && e.active).length,
    badge: !!document.querySelector('.event-badge.gold'),
    multHidden: document.getElementById('hud-mult').classList.contains('is-hidden'),
  }));
  ok(goldEnd.active === 0 && !goldEnd.badge && goldEnd.multHidden, 'gold rush ends: leftover crates vanish and the ×2 badge clears', goldEnd);

  // ---- AI duel → player death, penalty, protected respawn -----------------
  console.log('\n[desktop] AI duel, death, respawn');
  await page.evaluate(() => {
    const g = window.__game;
    const s = g.sim.state;
    const set = (id, patch) => g.debug.setHole(id, patch);
    set('player', { x: 0, z: 0, vx: 0, vz: 0, r: 3.0, score: 1000, alive: true, respawnAt: 0, shieldUntil: 0, combo: 0, comboUntil: 0, magnetUntil: 0, boostUntil: 0, doubleUntil: 0 });
    set('ai_pink', { x: 3.6, z: 0, vx: 0, vz: 0, r: 4.2, alive: true, respawnAt: 0, shieldUntil: 0, score: 500 });
    set('ai_mint', { x: 61, z: 42, vx: 0, vz: 0, r: 1.0, alive: true, respawnAt: 0, shieldUntil: 0, score: 100 });
    set('ai_grape', { x: 61, z: -42, vx: 0, vz: 0, r: 1.0, alive: true, respawnAt: 0, shieldUntil: 0, score: 100 });
    const pink = s.holes.find((h) => h.id === 'ai_pink');
    if (pink.ai) { pink.ai.targetId = null; pink.ai.chaseId = null; pink.ai.threatId = null; pink.ai.thinkAt = 0; }
    const mint = s.holes.find((h) => h.id === 'ai_mint');
    if (mint.ai) { mint.ai.thinkAt = 9; mint.ai.wanderX = 61; mint.ai.wanderZ = 42; }
    const grape = s.holes.find((h) => h.id === 'ai_grape');
    if (grape.ai) { grape.ai.thinkAt = 9; grape.ai.wanderX = 61; grape.ai.wanderZ = -42; }
  });
  await waitFor(page, () => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    const b = document.getElementById('respawn-banner');
    return !p.alive && !b.classList.contains('is-hidden');
  }, null, 3000);
  const dead = await page.evaluate(() => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    return { text: document.getElementById('respawn-text').innerText, score: p.score, alive: p.alive, respawnAt: p.respawnAt, now: g.sim.state.now, hasPen: !!document.querySelector('.respawn-pen') };
  });
  ok(dead.text.includes('桃桃') && dead.text.includes('后重生') && dead.hasPen, 'respawn banner names the killer, penalty and countdown', dead);
  ok(dead.score <= 800 && dead.score >= 700, 'being swallowed costs 20% of the score', dead);
  await page.screenshot({ path: path.join(OUT, 'respawn.png') });
  await waitFor(page, () => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    return p.alive && document.getElementById('respawn-banner').classList.contains('is-hidden');
  }, null, 6000);
  await page.waitForTimeout(140);
  const respawned = await page.evaluate(() => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    return { r: p.r, alive: p.alive, shieldLeft: p.shieldUntil - g.sim.state.now, score: p.score, toast: document.getElementById('toast').textContent };
  });
  ok(respawned.alive && Math.abs(respawned.r - 3.0 * 0.68) < 0.08, 'respawn trades size for a shorter radius (×0.68) and returns control', respawned);
  ok(respawned.shieldLeft > 2.6, 'respawn grants a protective shield bubble', respawned.shieldLeft);
  ok(respawned.toast.includes('护盾'), 'shield respawn gives immediate feedback', respawned.toast);

  // ---- race result, records, one-click replay, home -----------------------
  console.log('\n[desktop] race result & replay');
  await page.click('#btn-pause');
  await waitFor(page, () => window.__game.appPhase === 'paused');
  await page.click('#btn-pause-replay');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(280);
  await page.evaluate(() => {
    const g = window.__game;
    const s = g.sim.state;
    g.debug.setHole('player', { score: 2500, r: 3.2 });
    g.debug.setHole('ai_pink', { score: 800, alive: false, respawnAt: 900, x: 61, z: 42 });
    g.debug.setHole('ai_mint', { score: 500, alive: false, respawnAt: 900, x: 61, z: 40 });
    g.debug.setHole('ai_grape', { score: 200, alive: false, respawnAt: 900, x: 61, z: -42 });
    g.debug.setTimeLeft(0.85);
  });
  await waitFor(page, () => window.__game.appPhase === 'result', null, 5000);
  await page.waitForTimeout(500);
  const raceResult = await page.evaluate(() => {
    const g = window.__game;
    const res = g.sim.state.result;
    return {
      title: document.getElementById('result-title').textContent,
      eyebrow: document.getElementById('result-eyebrow').textContent,
      sub: document.getElementById('result-sub').textContent,
      scoreText: document.getElementById('result-score').textContent,
      bestText: document.getElementById('result-best').textContent,
      newBest: !document.getElementById('result-newbest').classList.contains('is-hidden'),
      rows: [...document.querySelectorAll('#result-ranking .res-row')].map((r) => ({ rank: r.dataset.rank, me: r.classList.contains('is-me'), text: r.innerText.replace(/\s+/g, ' ') })),
      resultHidden: document.getElementById('screen-result').classList.contains('is-hidden'),
      hudHidden: document.getElementById('hud').classList.contains('is-hidden'),
      outcome: res.outcome, score: res.playerScore, playerRank: res.playerRank, mode: res.mode,
      records: g.records,
      stored: JSON.parse(localStorage.getItem('blackhole_records_v2') || 'null'),
    };
  });
  ok(!raceResult.resultHidden && raceResult.hudHidden && raceResult.mode === 'race' && raceResult.outcome === 'win' && raceResult.playerRank === 1, 'race ends at time 0 with a win for the top score', raceResult);
  ok(raceResult.title === '全城第一！' && raceResult.eyebrow === '争霸赛 · 120 秒' && raceResult.sub.includes('领先第二名'), 'race win result copy is clear', raceResult);
  ok(raceResult.scoreText === fmt(raceResult.score) && raceResult.bestText === fmt(raceResult.score) && raceResult.newBest, 'result shows score, local best and new-record badge', raceResult);
  ok(raceResult.rows.length === 4 && raceResult.rows[0].rank === '1' && raceResult.rows[0].me && /^1\s+你/.test(raceResult.rows[0].text.replace(/\s+/g, ' ').trim()), 'result ranking lists all four holes with the player highlighted first', raceResult.rows);
  ok(raceResult.records.race.best === raceResult.score && raceResult.records.race.wins === 1 && raceResult.stored.race.best === raceResult.score, 'local records persist race best and champion count');
  const sortedScores = raceResult.rows.map((r) => Number(r.text.match(/([\d,]+)$/)?.[1]?.replace(/,/g, '') || 0));
  ok(sortedScores.every((v, i) => i === 0 || sortedScores[i - 1] >= v), 'ranking rows are sorted by score descending', sortedScores);
  await page.screenshot({ path: path.join(OUT, 'result-race.png') });

  await page.click('#btn-again');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(180);
  const again = await page.evaluate(() => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    return {
      score: p.score, r: p.r, timeLeft: g.sim.state.timeLeft, simPhase: g.sim.state.phase,
      resultHidden: document.getElementById('screen-result').classList.contains('is-hidden'),
      hudVisible: !document.getElementById('hud').classList.contains('is-hidden'),
      timer: document.getElementById('hud-timer').textContent,
      best: document.getElementById('hud-best').textContent,
      activePickups: Object.values(g.sim.state.pickups).filter((x) => x.active).length,
      landmarksActive: ['landmark_ferris', 'landmark_clock', 'landmark_light'].filter((id) => g.sim.state.entities[id].active).length,
      goldActive: Object.values(g.sim.state.entities).filter((e) => e.id.startsWith('gold_') && e.active).length,
      result: g.sim.state.result,
    };
  });
  ok(again.score < 80 && again.r < 1.05 && again.timeLeft > 118 && again.simPhase === 'playing', '再来一局 starts a clean round', again);
  ok(again.resultHidden && again.hudVisible && /^0[12]:[0-5][0-9]$/.test(again.timer) && again.best === fmt(raceResult.score), 'replay restores HUD, timer, and keeps local best', again);
  ok(again.activePickups === 8 && again.landmarksActive === 3 && again.goldActive === 0 && again.result === null, 'replay resets pickups, landmarks, gold crates and result state', again);

  await page.click('#btn-pause');
  await waitFor(page, () => window.__game.appPhase === 'paused');
  await page.click('#btn-pause-home');
  await waitFor(page, () => window.__game.appPhase === 'menu');
  await page.waitForTimeout(220);
  const home = await page.evaluate(() => ({
    menuHidden: document.getElementById('screen-menu').classList.contains('is-hidden'),
    hudHidden: document.getElementById('hud').classList.contains('is-hidden'),
    pauseHidden: document.getElementById('screen-pause').classList.contains('is-hidden'),
    best: document.getElementById('menu-best').textContent,
    wins: document.getElementById('menu-wins').textContent,
    activeMode: document.querySelector('.mode-btn.is-active')?.dataset.mode,
    fastestHidden: document.getElementById('menu-fastest').classList.contains('is-hidden'),
  }));
  ok(!home.menuHidden && home.hudHidden && home.pauseHidden && home.activeMode === 'race', 'pause → 主界面 returns to the menu');
  ok(home.best.includes(fmt(raceResult.score)) && home.wins === '冠军 1 次' && home.fastestHidden, 'menu record reflects the saved race best and titles', home);

  // menu mute button
  const muteBefore = await page.evaluate(() => document.getElementById('app').classList.contains('is-muted'));
  await page.click('#btn-menu-mute');
  const muteAfter = await page.evaluate(() => ({ cls: document.getElementById('app').classList.contains('is-muted'), stored: localStorage.getItem('blackhole_muted_v1') }));
  ok(muteAfter.cls !== muteBefore && muteAfter.stored === (muteAfter.cls ? '1' : '0'), 'menu mute button toggles sound');
  if (muteAfter.cls) await page.click('#btn-menu-mute');

  // ---- landmark challenge: win, records, failure --------------------------
  console.log('\n[desktop] landmark challenge');
  await page.click('[data-mode="landmark"]');
  await page.waitForTimeout(120);
  const menuLandmark = await page.evaluate(() => ({
    active: document.querySelector('.mode-btn.is-active')?.dataset.mode,
    best: document.getElementById('menu-best').textContent,
    wins: document.getElementById('menu-wins').textContent,
    fastestHidden: document.getElementById('menu-fastest').classList.contains('is-hidden'),
  }));
  ok(menuLandmark.active === 'landmark' && menuLandmark.best === '本地最佳 --' && menuLandmark.wins === '通关 0 次' && menuLandmark.fastestHidden, 'landmark menu starts with its own empty record');
  await page.click('#btn-start');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(700);
  const lmStart = await page.evaluate(() => {
    const g = window.__game;
    const q = (s) => document.querySelector(s);
    const ptrs = [...document.querySelectorAll('.lm-pointer')].map((el) => {
      const r = el.getBoundingClientRect();
      return { lm: el.dataset.lm, x: r.x, y: r.y, right: r.right, bottom: r.bottom, num: el.querySelector('.lm-num')?.textContent, dist: el.querySelector('.lm-dist')?.textContent };
    });
    return {
      mode: g.sim.state.mode, duration: g.sim.state.duration, timeLeft: g.sim.state.timeLeft,
      objHidden: q('#hud-objective').classList.contains('is-hidden'),
      objText: q('#hud-objective').innerText.replace(/\s+/g, ' '),
      dotsDone: document.querySelectorAll('#hud-objective .obj-dot.is-done').length,
      ptrs, vw: window.innerWidth, vh: window.innerHeight,
      simPhase: g.sim.state.phase,
    };
  });
  ok(lmStart.mode === 'landmark' && lmStart.duration === 110 && lmStart.timeLeft > 108 && lmStart.timeLeft <= 110, 'landmark mode uses a 110 second countdown');
  ok(!lmStart.objHidden && lmStart.objText.includes('0/3') && lmStart.dotsDone === 0, 'landmark objective pill shows 0/3');
  ok(lmStart.ptrs.length >= 1 && lmStart.ptrs.length <= 3, 'off-screen landmarks get edge pointers', lmStart.ptrs);
  ok(lmStart.ptrs.every((p) => p.x >= 0 && p.right <= lmStart.vw && p.y >= 0 && p.bottom <= lmStart.vh && /^[1-3]$/.test(p.num) && /^\d+m$/.test(p.dist)), 'landmark pointers stay inside the viewport with number and distance', lmStart.ptrs);
  await page.waitForTimeout(900);
  await page.screenshot({ path: path.join(OUT, 'landmark-start.png') });

  // swallow 2. cake clock tower
  await page.evaluate(() => window.__game.debug.setPlayer(18.4, 8.45, 4.3));
  await waitFor(page, () => {
    const g = window.__game;
    return g.sim.state.landmarksEaten >= 1 && g.sim.state.entities.landmark_clock.active === false;
  }, null, 4000);
  await page.waitForTimeout(240);
  const lm1 = await page.evaluate(() => ({
    text: document.getElementById('hud-objective').innerText.replace(/\s+/g, ' '),
    done: document.querySelectorAll('#hud-objective .obj-dot.is-done').length,
    doneNums: [...document.querySelectorAll('#hud-objective .obj-dot.is-done')].map((el) => el.textContent),
    ptrs: [...document.querySelectorAll('.lm-pointer')].map((el) => el.dataset.lm),
    r: window.__game.sim.state.holes.find((h) => h.isHuman).r,
    ptrCount: document.querySelectorAll('.lm-pointer').length,
  }));
  ok(lm1.done === 1 && lm1.doneNums.join(',') === '2' && lm1.text.includes('1/3'), 'objective marks the cake clock tower as swallowed (1/3)', lm1);
  ok(!lm1.ptrs.includes('1'), 'edge pointer disappears once landmark 2 is gone', lm1.ptrs);
  await page.screenshot({ path: path.join(OUT, 'landmark-1of3.png') });

  // swallow 1. candy ferris wheel, then 3. windmill lighthouse
  await page.evaluate(() => window.__game.debug.setPlayer(-18.4, -33.8, 4.35));
  await waitFor(page, () => window.__game.sim.state.entities.landmark_ferris.active === false, null, 4000);
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(OUT, 'landmark-2of3.png') });
  await page.evaluate(() => window.__game.debug.setPlayer(72.0, 30.9, 4.4));
  await waitFor(page, () => window.__game.appPhase === 'result', null, 5000);
  await page.waitForTimeout(520);
  const lmResult = await page.evaluate(() => {
    const g = window.__game;
    const res = g.sim.state.result;
    return {
      title: document.getElementById('result-title').textContent,
      eyebrow: document.getElementById('result-eyebrow').textContent,
      sub: document.getElementById('result-sub').textContent,
      scoreText: document.getElementById('result-score').textContent,
      bestText: document.getElementById('result-best').textContent,
      newBest: !document.getElementById('result-newbest').classList.contains('is-hidden'),
      rows: document.querySelectorAll('#result-ranking .res-row').length,
      mode: res.mode, outcome: res.outcome, reason: res.reason, eaten: res.landmarksEaten, elapsed: res.elapsed, score: res.playerScore,
      records: g.records,
      ptrCount: document.querySelectorAll('.lm-pointer').length,
    };
  });
  ok(lmResult.mode === 'landmark' && lmResult.outcome === 'win' && lmResult.reason === 'landmarks' && lmResult.eaten === 3, 'swallowing all three landmarks wins immediately before time expires', lmResult);
  ok(lmResult.elapsed < 110 && lmResult.title === '地标全吞！' && lmResult.eyebrow.includes('挑战成功') && lmResult.sub.includes('用时') && lmResult.sub.includes('三座地标'), 'landmark win result shows completion time and success copy', lmResult);
  ok(lmResult.rows === 4 && lmResult.scoreText === fmt(lmResult.score) && lmResult.bestText === fmt(lmResult.score) && lmResult.newBest, 'landmark result shows score, best and full ranking');
  ok(lmResult.records.landmark.wins === 1 && lmResult.records.landmark.best === lmResult.score && lmResult.records.landmark.fastestMs !== null && lmResult.records.landmark.fastestMs > 0, 'landmark records save best, clears and fastest time', lmResult.records.landmark);
  ok(lmResult.ptrCount === 0, 'landmark pointers are cleared on the result screen');
  await page.screenshot({ path: path.join(OUT, 'result-landmark.png') });

  await page.click('#btn-result-home');
  await waitFor(page, () => window.__game.appPhase === 'menu');
  await page.waitForTimeout(280);
  const lmHome = await page.evaluate(() => ({
    mode: document.querySelector('.mode-btn.is-active')?.dataset.mode,
    best: document.getElementById('menu-best').textContent,
    wins: document.getElementById('menu-wins').textContent,
    fastest: document.getElementById('menu-fastest').textContent,
    fastestHidden: document.getElementById('menu-fastest').classList.contains('is-hidden'),
  }));
  ok(lmHome.mode === 'landmark' && lmHome.best.includes(fmt(lmResult.score)) && lmHome.wins === '通关 1 次' && !lmHome.fastestHidden && lmHome.fastest.startsWith('最快'), 'menu shows landmark best, clears and fastest time', lmHome);
  await page.screenshot({ path: path.join(OUT, 'menu-landmark.png') });

  // landmark failure path
  await page.click('#btn-start');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(380);
  await page.evaluate(() => {
    const g = window.__game;
    g.debug.setHole('player', { score: 0, r: 0.92 });
    g.debug.setTimeLeft(0.85);
  });
  await waitFor(page, () => window.__game.appPhase === 'result', null, 5000);
  await page.waitForTimeout(480);
  const lmFail = await page.evaluate(() => {
    const g = window.__game;
    const res = g.sim.state.result;
    return {
      title: document.getElementById('result-title').textContent,
      eyebrow: document.getElementById('result-eyebrow').textContent,
      sub: document.getElementById('result-sub').textContent,
      newBestHidden: document.getElementById('result-newbest').classList.contains('is-hidden'),
      panelLose: document.getElementById('result-panel').classList.contains('is-lose'),
      reason: res.reason, outcome: res.outcome, eaten: res.landmarksEaten,
      wins: g.records.landmark.wins, best: g.records.landmark.best,
    };
  });
  ok(lmFail.reason === 'timeout' && lmFail.outcome === 'lose' && lmFail.reason !== 'landmarks' && lmFail.eaten < 3, 'landmark timeout without 3 landmarks is a loss');
  ok(lmFail.title === '挑战失败' && lmFail.eyebrow.includes('挑战失败') && /已吞地标 \d \/ 3/.test(lmFail.sub) && lmFail.panelLose, 'landmark failure copy states how many landmarks were eaten', lmFail);
  ok(lmFail.wins === 1 && lmFail.best === lmResult.records.landmark.best && lmFail.newBestHidden, 'failed run does not inflate landmark records', lmFail);
  await page.screenshot({ path: path.join(OUT, 'result-landmark-lose.png') });
  await page.click('#btn-result-home');
  await waitFor(page, () => window.__game.appPhase === 'menu');

  // ---- keyboard shortcuts: P / Escape / M --------------------------------
  console.log('\n[desktop] keyboard shortcuts');
  await page.click('[data-mode="race"]');
  await page.click('#btn-start');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.keyboard.press('KeyP');
  await waitFor(page, () => window.__game.appPhase === 'paused');
  await page.keyboard.press('Escape');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  ok(true, 'P pauses and Escape resumes');
  const mutedNow = await page.evaluate(() => document.getElementById('app').classList.contains('is-muted'));
  await page.keyboard.press('KeyM');
  const mutedNext = await page.evaluate(() => document.getElementById('app').classList.contains('is-muted'));
  ok(mutedNext !== mutedNow, 'M toggles mute');
  if (mutedNext) await page.keyboard.press('KeyM');

  await page.waitForTimeout(200);
  ok(errors.length === 0, 'desktop session has no console errors or page exceptions', errors.slice(0, 10));
  await context.close();
}

// ===========================================================================
// Rule-level checks in a second page: AI behaviour, chase/flee, respawn,
// fixed-step bot feasibility and snapshot serialisability.
// ===========================================================================
async function rulesFlow() {
  console.log('\n[rules] pure simulation via page evaluate');
  const context = await browser.newContext({ viewport: { width: 1024, height: 700 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.goto(URL, { waitUntil: 'networkidle' });
  await waitFor(page, () => window.__game?.appPhase === 'menu');
  await page.waitForTimeout(500);

  const report = await page.evaluate(() => {
    const g = window.__game;
    const sim = g.sim;
    const defs = g.debug.defs();
    const DT = 1 / 60;
    const out = {};

    const distance = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
    const hole = (id) => sim.state.holes.find((h) => h.id === id);
    const deactivateAll = () => { for (const st of Object.values(sim.state.entities)) st.active = false; };
    const zeroAll = () => { for (const h of sim.state.holes) { h.vx = 0; h.vz = 0; if (h.ai) { h.ai.targetId = null; h.ai.chaseId = null; h.ai.threatId = null; h.ai.thinkAt = 0; } } };

    // --- 1. independent AI foraging over a passive 120s race -----------------
    sim.reset('race', 'playing');
    const aiEat10 = { ai_pink: 0, ai_mint: 0, ai_grape: 0 };
    const aiScores = [];
    let snap10 = null;
    for (let i = 0; i < 120 * 60 && sim.state.phase !== 'ended'; i++) {
      const ev = sim.step(DT, {});
      if (sim.state.now <= 10.5) {
        for (const e of ev) if (e.type === 'eat' && e.holeId !== 'player') aiEat10[e.holeId] += 1;
      }
      if (!snap10 && sim.state.now >= 10) snap10 = sim.state.holes.filter((h) => !h.isHuman).map((h) => ({ id: h.id, r: +h.r.toFixed(2), score: h.score, eaten: h.eaten }));
      for (const e of ev) if (e.type === 'roundEnd') aiScores.push(sim.state.holes.filter((h) => !h.isHuman).map((h) => ({ id: h.id, r: +h.r.toFixed(2), score: h.score, eaten: h.eaten, alive: h.alive })));
    }
    out.ai = {
      eat10: aiEat10, snap10, end: sim.state.holes.filter((h) => !h.isHuman).map((h) => ({ id: h.id, r: +h.r.toFixed(2), score: h.score, eaten: h.eaten, alive: h.alive })),
      ended: sim.state.phase === 'ended', elapsed: sim.state.now, ranking: sim.state.result?.ranking?.map((r) => ({ id: r.holeId, score: r.score })),
    };

    // --- 2. flee from a bigger hole, chase a smaller hole, penalties --------
    sim.reset('race', 'playing');
    deactivateAll();
    zeroAll();
    Object.assign(hole('player'), { x: -20, z: 20, vx: 0, vz: 0, r: 4.8, alive: true, respawnAt: 0, shieldUntil: 0, score: 0, combo: 0, comboUntil: 0, magnetUntil: 0, boostUntil: 0, doubleUntil: 0 });
    Object.assign(hole('ai_mint'), { x: -12, z: 20, vx: 0, vz: 0, r: 1.0, alive: true, respawnAt: 0, shieldUntil: 0, score: 0 });
    Object.assign(hole('ai_pink'), { x: 55, z: 42, vx: 0, vz: 0, r: 0.92, alive: true, respawnAt: 0, shieldUntil: 0, score: 0 });
    Object.assign(hole('ai_grape'), { x: 55, z: -42, vx: 0, vz: 0, r: 0.92, alive: true, respawnAt: 0, shieldUntil: 0, score: 0 });
    for (const id of ['ai_pink', 'ai_grape']) { const h = hole(id); h.ai.thinkAt = 999; h.ai.wanderX = h.x; h.ai.wanderZ = h.z; }
    const mintStartDist = distance(hole('ai_mint'), hole('player'));
    let fleeEvents = 0;
    for (let i = 0; i < 90; i++) {
      for (const e of sim.step(DT, {})) if (e.type === 'holeEat' || e.type === 'playerDeath') fleeEvents += 1;
    }
    out.flee = { start: +mintStartDist.toFixed(2), end: +distance(hole('ai_mint'), hole('player')).toFixed(2), mintAlive: hole('ai_mint').alive, events: fleeEvents, mintR: +hole('ai_mint').r.toFixed(2) };

    // fresh state for chase
    sim.reset('race', 'playing');
    deactivateAll();
    zeroAll();
    Object.assign(hole('player'), { x: -20, z: 20, vx: 0, vz: 0, r: 2.0, alive: true, respawnAt: 0, shieldUntil: 0, score: 1000, combo: 0, comboUntil: 0, magnetUntil: 0, boostUntil: 0, doubleUntil: 0 });
    Object.assign(hole('ai_pink'), { x: -13, z: 20, vx: 0, vz: 0, r: 3.0, alive: true, respawnAt: 0, shieldUntil: 0, score: 200 });
    Object.assign(hole('ai_mint'), { x: 55, z: 42, vx: 0, vz: 0, r: 0.92, alive: false, respawnAt: 999, shieldUntil: 0, score: 0 });
    Object.assign(hole('ai_grape'), { x: 55, z: -42, vx: 0, vz: 0, r: 0.92, alive: false, respawnAt: 999, shieldUntil: 0, score: 0 });
    const chaseEvents = [];
    let chaseKilled = false;
    for (let i = 0; i < 150 && !chaseKilled; i++) {
      for (const e of sim.step(DT, {})) {
        if (e.type === 'holeEat') {
          chaseEvents.push({ type: e.type, eater: e.eaterId, victim: e.victimId, points: e.points, victimWasHuman: e.victimWasHuman, t: +sim.state.now.toFixed(2) });
          if (e.victimWasHuman) chaseKilled = true;
        }
        if (e.type === 'playerDeath') {
          chaseEvents.push({ type: e.type, penalty: e.penalty, killer: e.killerName, respawnAt: +e.respawnAt.toFixed(2) });
          chaseKilled = true;
        }
      }
    }
    const afterKill = hole('player');
    const deadState = { alive: afterKill.alive, score: afterKill.score, r: +afterKill.r.toFixed(2), respawnAt: +afterKill.respawnAt.toFixed(2), killer: hole('ai_pink').ai ? hole('ai_pink').ai.chaseId : null };
    // step forward until respawn event
    const respawnEvents = [];
    for (let i = 0; i < 200 && !respawnEvents.some((e) => e.type === 'playerRespawn'); i++) {
      for (const e of sim.step(DT, {})) {
        if (['playerRespawn', 'holeRespawn', 'holeEat', 'playerDeath'].includes(e.type)) {
          respawnEvents.push({ type: e.type, ...(e.type === 'playerRespawn' ? { r: +e.r.toFixed(2), shieldLeft: +(e.shieldUntil - sim.state.now).toFixed(2) } : {}) });
          if (e.type === 'holeEat' && e.victimWasHuman) chaseEvents.push({ type: e.type, eater: e.eaterId, victim: e.victimId, points: e.points, victimWasHuman: e.victimWasHuman, t: +sim.state.now.toFixed(2) });
        }
      }
    }
    const respawned = hole('player');
    out.chase = { chaseEvents, deadState, respawnEvents, respawned: { alive: respawned.alive, score: respawned.score, r: +respawned.r.toFixed(2), shieldLeft: +(respawned.shieldUntil - sim.state.now).toFixed(2) } };

    // shield protection: big hole parked on top of shielded player must not eat it
    Object.assign(hole('player'), { x: -20, z: 20, r: 1.2, alive: true, shieldUntil: sim.state.now + 3, vx: 0, vz: 0, respawnAt: 0 });
    Object.assign(hole('ai_pink'), { x: -19, z: 20, r: 4.0, alive: true, respawnAt: 0, shieldUntil: 0, vx: 0, vz: 0 });
    hole('ai_pink').ai.thinkAt = 0;
    let shieldDeaths = 0;
    for (let i = 0; i < 36; i++) for (const e of sim.step(DT, {})) if (e.type === 'playerDeath' || (e.type === 'holeEat' && e.victimWasHuman)) shieldDeaths += 1;
    out.shield = { deaths: shieldDeaths, playerAlive: hole('player').alive, separation: +distance(hole('player'), hole('ai_pink')).toFixed(2) };

    // --- 3. player eats AI: score, growth, AI penalty, delayed shielded respawn
    sim.reset('race', 'playing');
    deactivateAll();
    zeroAll();
    Object.assign(hole('player'), { x: -20, z: 20, vx: 0, vz: 0, r: 4.0, alive: true, respawnAt: 0, shieldUntil: 0, score: 0, combo: 0, comboUntil: 0, magnetUntil: 0, boostUntil: 0, doubleUntil: 0 });
    Object.assign(hole('ai_grape'), { x: -16, z: 20, vx: 0, vz: 0, r: 1.2, alive: true, respawnAt: 0, shieldUntil: 0, score: 1000 });
    Object.assign(hole('ai_pink'), { x: 55, z: 42, vx: 0, vz: 0, r: 0.92, alive: false, respawnAt: 999, shieldUntil: 0, score: 0 });
    Object.assign(hole('ai_mint'), { x: 55, z: -42, vx: 0, vz: 0, r: 0.92, alive: false, respawnAt: 999, shieldUntil: 0, score: 0 });
    const pRBefore = hole('player').r;
    const aiEvents = [];
    for (let i = 0; i < 360; i++) {
      for (const e of sim.step(DT, {})) {
        if (['holeEat', 'holeRespawn', 'playerDeath'].includes(e.type)) aiEvents.push({ type: e.type, eater: e.eaterId, victim: e.victimId, points: e.points, combo: e.combo, t: +sim.state.now.toFixed(2), ...(e.type === 'holeRespawn' ? { holeId: e.holeId, r: +e.r.toFixed(2), shieldLeft: +(e.shieldUntil - sim.state.now).toFixed(2) } : {}) });
      }
    }
    out.playerEatsAI = {
      events: aiEvents,
      player: { r: +hole('player').r.toFixed(2), rBefore: +pRBefore.toFixed(2), score: hole('player').score },
      grape: { alive: hole('ai_grape').alive, r: +hole('ai_grape').r.toFixed(2), score: hole('ai_grape').score, shieldLeft: +(hole('ai_grape').shieldUntil - sim.state.now).toFixed(2) },
    };

    // --- 4. snapshot serialisability & determinism helpers ------------------
    const snap = sim.getSnapshot();
    const json = JSON.stringify(snap);
    const roundTrip = JSON.parse(json);
    out.snapshot = {
      bytes: json.length,
      holeIds: snap.holes.map((h) => h.id),
      entityCount: snap.entities.length,
      pickupIds: snap.pickups.map((p) => p.id),
      hasRoundId: typeof snap.roundId === 'string' && snap.roundId.startsWith('local-'),
      mode: roundTrip.mode,
      phase: roundTrip.phase,
      sortKeySample: snap.entities.slice(0, 3).map((e) => e.id),
    };

    // --- 5. fixed-step greedy bot: feasibility, pacing, building swallows -----
    function runBot(mode) {
      sim.reset(mode, 'playing');
      let targetId = null;
      let thinkAt = 0;
      let stuck = 0;
      let avoidUntil = 0;
      let avoidX = 0;
      let avoidZ = 0;
      let avoidSign = 1;
      const log = { eats: {}, kills: {}, holeEats: 0, deaths: 0, levelUps: [], pickups: 0, landmarks: [] };
      let ended = false;
      let steps = 0;
      for (let step = 0; step < 7800 && !ended; step++) {
        steps = step;
        const s = sim.state;
        const p = s.holes.find((h) => h.isHuman);
        const now = s.now;
        let mx = 0;
        let mz = 0;
        if (p.alive) {
          const valid = (id) => {
            if (!id) return false;
            const st = s.entities[id];
            const def = defs[id];
            return !!(st && st.active && def && def.size <= p.r * 1.03);
          };
          if (now >= thinkAt || !valid(targetId)) {
            thinkAt = now + 0.22;
            let bestId = null;
            let bestVal = -Infinity;
            for (const id of Object.keys(defs)) {
              const def = defs[id];
              const st = s.entities[id];
              if (!st || !st.active || def.size > p.r * 1.03) continue;
              if (def.kind === 'gold' && !s.goldRushActive) continue;
              const d = Math.hypot(st.x - p.x, st.z - p.z);
              let val;
              if (mode === 'landmark' && def.kind === 'landmark') val = 1e9 - d;
              else {
                val = (def.score + def.size * 20) / (d + 6);
                if (def.kind === 'landmark') val *= 1.1;
                if (id === targetId) val *= 1.18;
                if (d < p.r + 2) val *= 1.6;
              }
              if (val > bestVal) { bestVal = val; bestId = id; }
            }
            targetId = bestId;
          }
          if (now < avoidUntil) { mx = avoidX; mz = avoidZ; }
          else if (targetId) {
            const st = s.entities[targetId];
            const dx = st.x - p.x;
            const dz = st.z - p.z;
            const d = Math.hypot(dx, dz) || 1;
            mx = dx / d;
            mz = dz / d;
          }
          // A competent human backs off when a clearly bigger hole closes in.
          if (now >= p.shieldUntil) {
            let threat = null;
            let threatDist = Infinity;
            for (const o of s.holes) {
              if (o === p || !o.alive || o.shieldUntil > now) continue;
              if (o.r < p.r * 1.12) continue;
              const d = Math.hypot(o.x - p.x, o.z - p.z);
              const trigger = 8.0 + o.r * 1.8;
              if (d < trigger && d < threatDist) { threat = o; threatDist = d; }
            }
            if (threat) {
              const dx = p.x - threat.x;
              const dz = p.z - threat.z;
              const dl = Math.hypot(dx, dz) || 1;
              mx = dx / dl;
              mz = dz / dl;
            }
          }
        }
        const events = sim.step(DT, { player: { seq: step + 1, moveX: mx, moveZ: mz } });
        const p2 = sim.state.holes.find((h) => h.isHuman);
        if (p2.alive && (mx !== 0 || mz !== 0)) {
          if (Math.hypot(p2.vx, p2.vz) < 1.2) {
            stuck += DT;
            if (stuck > 0.35) {
              stuck = 0;
              avoidSign = -avoidSign;
              const ax = mx * avoidSign * 0.2 - mz * avoidSign;
              const az = mz * avoidSign * 0.2 + mx * avoidSign;
              const al = Math.hypot(ax, az) || 1;
              avoidX = ax / al; avoidZ = az / al;
              avoidUntil = sim.state.now + 0.7;
              targetId = null;
              thinkAt = sim.state.now + 0.05;
            }
          } else stuck = Math.max(0, stuck - DT * 1.5);
        }
        for (const ev of events) {
          if (ev.type === 'eat' && ev.holeId === 'player') {
            log.eats[ev.kind] = (log.eats[ev.kind] || 0) + 1;
            if (ev.kind === 'landmark') log.landmarks.push({ t: +sim.state.now.toFixed(1), id: ev.entityId });
          } else if (ev.type === 'eat' && ev.holeId !== 'player') log.kills[ev.kind] = (log.kills[ev.kind] || 0) + 1;
          else if (ev.type === 'holeEat') log.holeEats += 1;
          else if (ev.type === 'playerDeath') log.deaths += 1;
          else if (ev.type === 'pickup') log.pickups += 1;
          else if (ev.type === 'levelUp') log.levelUps.push({ t: +sim.state.now.toFixed(1), level: ev.level, name: ev.levelName });
          else if (ev.type === 'roundEnd') ended = true;
        }
      }
      const s = sim.state;
      const p = s.holes.find((h) => h.isHuman);
      const finite = s.holes.every((h) => [h.x, h.z, h.r, h.score, h.vx, h.vz].every(Number.isFinite)) && Object.values(s.entities).every((e) => Number.isFinite(e.x) && Number.isFinite(e.z));
      return {
        mode, ended, phase: s.phase, steps, elapsed: +s.now.toFixed(2),
        result: s.result ? { outcome: s.result.outcome, reason: s.result.reason, rank: s.result.playerRank, elapsed: +s.result.elapsed.toFixed(2), landmarksEaten: s.result.landmarksEaten, score: s.result.playerScore } : null,
        player: { r: +p.r.toFixed(2), score: p.score, eaten: p.eaten, alive: p.alive },
        holes: s.holes.map((h) => ({ id: h.id, r: +h.r.toFixed(2), score: h.score, eaten: h.eaten })),
        log, finite,
        remaining: {
          landmarks: Object.keys(defs).filter((id) => defs[id].kind === 'landmark' && s.entities[id].active).length,
          house: Object.keys(defs).filter((id) => defs[id].kind === 'house' && s.entities[id].active).length,
          building: Object.keys(defs).filter((id) => defs[id].kind === 'building' && s.entities[id].active).length,
          tall: Object.keys(defs).filter((id) => defs[id].kind === 'tall' && s.entities[id].active).length,
        },
      };
    }
    out.botRace = runBot('race');
    out.botLandmark = runBot('landmark');

    // deterministic AI snapshot replay check: same seed → same final scores
    sim.reset('race', 'playing');
    const seed = sim.state.rngState;
    for (let i = 0; i < 300; i++) sim.step(DT, {});
    const score1 = sim.state.holes.map((h) => h.score).join(',');
    const state2 = sim.state;
    // restoring is not a public API yet, but snapshots carry rngState for a server/replay layer.
    out.deterministicSeed = { seed: seed >>> 0, scoresAfter300: score1, rngAfter: state2.rngState >>> 0, roundId: state2.roundId };

    return out;
  });
  const { ai, flee, chase, shield, playerEatsAI, snapshot, botRace, botLandmark } = report;

  ok(ai.eat10.ai_pink >= 3 && ai.eat10.ai_mint >= 3 && ai.eat10.ai_grape >= 3, 'all three AI holes forage and eat independently in the first 10s', ai.eat10);
  ok(ai.snap10.every((h) => h.r > 1.0 && h.score > 0), 'every AI is visibly growing by 10s', ai.snap10);
  ok(ai.ended && Math.abs(ai.elapsed - 120) < 0.05 && ai.ranking.length === 4, 'passive 120s race ends at exactly 120s with 4 ranked holes', { elapsed: ai.elapsed, ranking: ai.ranking });
  ok(ai.end.some((h) => h.r >= 4.0 && h.score >= 5000), 'at least one autonomous AI reaches building-eating scale on its own', ai.end);
  ok(ai.ranking.every((r, i) => i === 0 || ai.ranking[i - 1].score >= r.score), 'final ranking is sorted by score');

  ok(flee.end > flee.start + 2.2 && flee.mintAlive && flee.events === 0, 'a smaller AI flees from a much bigger hole and survives', flee);
  const eatEv = chase.chaseEvents.find((e) => e.type === 'holeEat');
  const deathEv = chase.chaseEvents.find((e) => e.type === 'playerDeath');
  ok(!!eatEv && eatEv.eater === 'ai_pink' && eatEv.victim === 'player' && eatEv.victimWasHuman, 'a bigger AI hunts and swallows the smaller player hole', chase.chaseEvents);
  ok(!!deathEv && deathEv.killer === '桃桃' && Math.round(deathEv.respawnAt * 60) >= 1, 'player death emits a named killer and a respawn timer', deathEv);
  ok(chase.deadState.alive === false && chase.deadState.score === 800 && Math.abs(chase.deadState.r - 2.0 * 0.68) < 0.03, 'player death applies 20% score loss and radius ×0.68', chase.deadState);
  ok(chase.respawnEvents.some((e) => e.type === 'playerRespawn') && chase.respawned.alive && chase.respawned.shieldLeft > 3.0, 'player respawns with a fresh protection shield', { events: chase.respawnEvents, respawned: chase.respawned });
  ok(shield.deaths === 0 && shield.playerAlive && shield.separation > 2.6, 'shielded player cannot be swallowed and is kept separate from larger holes', shield);

  const peEat = playerEatsAI.events.find((e) => e.type === 'holeEat');
  const peResp = playerEatsAI.events.find((e) => e.type === 'holeRespawn');
  ok(!!peEat && peEat.eater === 'player' && peEat.victim === 'ai_grape' && peEat.points >= 360, 'player can swallow a smaller AI for bonus points', peEat);
  ok(playerEatsAI.player.r > playerEatsAI.player.rBefore && playerEatsAI.player.score >= 360, 'eating an AI hole also grows the player', playerEatsAI.player);
  ok(!!peResp && (peResp.holeId ?? peResp.victim) === 'ai_grape' && peResp.t > 5 && peResp.r > 1.0 && peResp.shieldLeft > 3.0, 'swallowed AI respawns later, smaller and shielded', peResp);
  ok(playerEatsAI.grape.score === 880, 'swallowed AI loses 12% score (1000 → 880)', playerEatsAI.grape);
  ok(JSON.parse(JSON.stringify(playerEatsAI.grape)).alive === true, 'AI state is plain JSON data');

  ok(snapshot.bytes > 5000 && snapshot.entityCount > 200 && snapshot.holeIds.join(',') === 'player,ai_pink,ai_mint,ai_grape' && snapshot.pickupIds.join(',') === 'pickup_0,pickup_1,pickup_2,pickup_3,pickup_4,pickup_5,pickup_6,pickup_7' && snapshot.hasRoundId && snapshot.mode === 'race' && (snapshot.phase === 'playing' || snapshot.phase === 'ended'), 'getSnapshot() returns a JSON-safe, stable-ID state snapshot', { bytes: snapshot.bytes, entityCount: snapshot.entityCount, holeIds: snapshot.holeIds, hasRoundId: snapshot.hasRoundId });

  // Bot feasibility & pacing
  const br = botRace;
  const bl = botLandmark;
  console.log('  botRace debug:', JSON.stringify({ log: br.log, holes: br.holes, player: br.player, result: br.result }));
  ok(br.ended && br.phase === 'ended' && Math.abs(br.elapsed - 120) < 0.1 && br.result && br.result.reason === 'timeout' && br.result.rank === 1, 'race bot finishes a full 120s round and wins', { elapsed: br.elapsed, result: br.result, player: br.player });
  ok(br.log.eats.building >= 3 && (br.log.eats.tall || 0) >= 1, 'greedy but human-speed bot reaches and swallows multiple buildings in one round', br.log.eats);
  const brLevel4 = br.log.levelUps.find((l) => l.level === 4);
  const brLevel3 = br.log.levelUps.find((l) => l.level === 3);
  ok(brLevel3 && brLevel4 && brLevel3.t >= 14 && brLevel4.t >= 22 && brLevel4.t <= 70, 'progression is neither instant nor unreachable (building tier ≈ mid-game, not first 20s)', br.log.levelUps);
  ok(br.finite, 'no NaN / infinite coordinates or scores after a full round');
  ok(br.log.deaths <= 3, 'a competent run is not chain-killed by AI', { deaths: br.log.deaths });

  ok(bl.ended && bl.result && bl.result.outcome === 'win' && bl.result.reason === 'landmarks' && bl.result.landmarksEaten === 3, 'landmark challenge is winnable before the timer by swallowing all three landmarks', { result: bl.result, elapsed: bl.elapsed });
  ok(bl.elapsed < 100 && bl.log.landmarks.length === 3 && bl.log.landmarks.every((l) => l.t > 20), 'landmark clears happen after a real growth phase, with comfortable time left for humans', { elapsed: bl.elapsed, landmarks: bl.log.landmarks, levels: bl.log.levelUps });
  const blLevel4 = bl.log.levelUps.find((l) => l.level === 4);
  ok(blLevel4 && blLevel4.t >= 20 && blLevel4.t <= 70, 'landmark bot reaches city-ruler size in a realistic mid-game window', blLevel4);
  ok(bl.finite && bl.remaining.landmarks === 0, 'landmark round ends with finite state and zero remaining landmarks');
  ok(report.deterministicSeed.seed !== 0 && report.deterministicSeed.scoresAfter300.length > 0, 'RNG seed and state are carried inside the JSON-safe state', report.deterministicSeed);
  if (errors.length) ok(false, 'rule page has no page exceptions', errors);
  console.log('  botRace summary:', JSON.stringify({ levels: br.log.levelUps, eats: br.log.eats, score: br.player.score, holes: br.holes }));
  console.log('  botLandmark summary:', JSON.stringify({ levels: bl.log.levelUps, landmarks: bl.log.landmarks, elapsed: bl.elapsed, score: bl.player.score }));
  console.log('  AI passive 120s:', JSON.stringify(ai.end));
  await context.close();
}

// ===========================================================================
// Mobile portrait: layout, real touch drag, joystick, pause, result, mode
// ===========================================================================
async function mobileFlow() {
  console.log('\n[mobile 390×844] touch & responsive layout');
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.goto(URL, { waitUntil: 'networkidle' });
  await waitFor(page, () => window.__game?.appPhase === 'menu');
  await page.waitForTimeout(900);

  const menu = await page.evaluate(() => {
    const rect = (sel) => { const el = document.querySelector(sel); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom }; };
    const hintTouch = document.querySelector('.hint-touch');
    const hintDesk = document.querySelector('.hint-desktop');
    return {
      inner: [window.innerWidth, window.innerHeight],
      scroll: [document.documentElement.scrollWidth, document.documentElement.scrollHeight],
      brand: rect('.menu-brand'), title: rect('.title'), modes: rect('.mode-switch'), actions: rect('.menu-actions'), record: rect('.menu-record'), hint: rect('.menu-hint'),
      hintTouchDisplay: getComputedStyle(hintTouch).display, hintDeskDisplay: getComputedStyle(hintDesk).display,
      start: rect('#btn-start'),
      canvas: rect('#game'),
      fpsHint: document.querySelector('.lb-mini') ? getComputedStyle(document.querySelector('.lb-mini')).display : null,
    };
  });
  ok(menu.inner[0] === 390 && menu.inner[1] === 844, 'mobile viewport matches 390×844');
  ok(menu.scroll[0] <= 390, 'mobile menu has no horizontal overflow', menu.scroll);
  ok(menu.hintTouchDisplay !== 'none' && menu.hintDeskDisplay === 'none', 'mobile menu shows the touch hint instead of WASD');
  for (const key of ['brand', 'title', 'modes', 'actions', 'record', 'hint', 'start']) {
    const r = menu[key];
    ok(r && r.x >= -1 && r.right <= 391 && r.bottom <= 844 && r.y >= 0, `mobile menu ${key} stays inside the viewport`, r);
  }
  ok(menu.start.h >= 46 && menu.start.w >= 220, 'mobile start CTA is large enough for a thumb', menu.start);
  await page.screenshot({ path: path.join(OUT, 'menu-mobile.png') });

  await page.tap('#btn-start');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(850);
  const hud = await page.evaluate(() => {
    const rect = (sel) => { const el = document.querySelector(sel); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom }; };
    const q = (s) => document.querySelector(s);
    return {
      score: rect('.score-card'), growth: rect('.growth-card'), timer: rect('.timer-wrap'), actions: rect('.top-actions'), lb: rect('.leaderboard'),
      lbRowsDisplay: getComputedStyle(q('.lb-rows')).display, lbMiniDisplay: getComputedStyle(q('.lb-mini')).display,
      hudHintDisplay: getComputedStyle(q('.hud-hint')).display,
      scroll: [document.documentElement.scrollWidth, window.innerWidth],
      timerText: q('#hud-timer').textContent, levelText: q('#hud-level').textContent,
      powerups: rect('#powerups'),
      startVisible: !q('#screen-menu').classList.contains('is-hidden'),
    };
  });
  ok(!hud.startVisible && hud.lbMiniDisplay !== 'none' && hud.lbRowsDisplay === 'none' && hud.hudHintDisplay === 'none', 'mobile HUD uses compact rank pill and hides desktop hints', { lbMini: hud.lbMiniDisplay, lbRows: hud.lbRowsDisplay });
  ok(hud.scroll[0] <= 390, 'mobile gameplay has no horizontal overflow', hud.scroll);
  for (const key of ['score', 'growth', 'timer', 'actions', 'lb']) {
    const r = hud[key];
    ok(r && r.x >= 0 && r.right <= 390.5 && r.y >= 0 && r.bottom <= 844, `mobile HUD ${key} fits the viewport`, r);
  }
  ok(hud.score.right <= hud.timer.x + 0.5 && hud.timer.right <= hud.lb.x + 0.5, 'score, timer and rank columns do not overlap in portrait', { score: hud.score.right, timer: [hud.timer.x, hud.timer.right], lb: hud.lb.x });
  ok(hud.growth.bottom < 170 && hud.timer.bottom < 150, 'top HUD stays compact above the playfield', { growthBottom: hud.growth.bottom, timerBottom: hud.timer.bottom });
  await page.screenshot({ path: path.join(OUT, 'play-mobile.png') });

  // real touch drag through CDP
  const cdp = await context.newCDPSession(page);
  async function touchDrag(start, end, holdMs = 360) {
    await page.evaluate(() => {
      window.__game.debug.setPlayer(0, 0, 0.92);
      window.__game.debug.setHole('player', { vx: 0, vz: 0 });
    });
    await page.waitForTimeout(110);
    const b = await page.evaluate(() => { const p = window.__game.sim.state.holes.find((h) => h.isHuman); return { x: p.x, z: p.z }; });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: start.x, y: start.y, id: 11 }] });
    for (let i = 1; i <= 5; i++) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: start.x + ((end.x - start.x) * i) / 5, y: start.y + ((end.y - start.y) * i) / 5, id: 11 }] });
      await page.waitForTimeout(24);
    }
    const joy = await page.evaluate(() => {
      const el = document.getElementById('joystick');
      const base = document.getElementById('joy-base').getBoundingClientRect();
      const knob = document.getElementById('joy-knob').getBoundingClientRect();
      return { visible: !el.classList.contains('is-hidden'), bx: base.x + base.width / 2, by: base.y + base.height / 2, kx: knob.x + knob.width / 2, ky: knob.y + knob.height / 2 };
    });
    await page.waitForTimeout(holdMs);
    const a = await page.evaluate(() => { const p = window.__game.sim.state.holes.find((h) => h.isHuman); return { x: p.x, z: p.z }; });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    return { dx: a.x - b.x, dz: a.z - b.z, joy };
  }
  const td = await touchDrag({ x: 195, y: 470 }, { x: 262, y: 470 });
  ok(td.joy.visible && Math.abs(td.joy.bx - 195) < 1.5 && Math.abs(td.joy.by - 470) < 1.5, 'touch drag spawns a virtual joystick at the finger origin', { joy: td.joy, dx: td.dx, dz: td.dz });
  ok(td.joy.kx - td.joy.bx > 18, 'joystick knob follows the finger displacement', { knobDx: td.joy.kx - td.joy.bx });
  ok(td.dx > 1.6 && td.dz < -1.2, 'touch drag right steers the hole screen-right', { dx: +td.dx.toFixed(2), dz: +td.dz.toFixed(2) });
  await page.waitForTimeout(360);
  const afterTouch = await page.evaluate(() => {
    const p = window.__game.sim.state.holes.find((h) => h.isHuman);
    return { speed: Math.hypot(p.vx, p.vz), joyHidden: document.getElementById('joystick').classList.contains('is-hidden') };
  });
  ok(afterTouch.speed < 0.45 && afterTouch.joyHidden, 'lifting the finger stops the hole and hides the joystick', afterTouch);
  const tdUp = await touchDrag({ x: 195, y: 500 }, { x: 195, y: 430 });
  ok(tdUp.dx < -1.2 && tdUp.dz < -1.5, 'touch drag up steers up-screen', { dx: +tdUp.dx.toFixed(2), dz: +tdUp.dz.toFixed(2) });
  await page.waitForTimeout(330);

  // mobile pause overlay
  await page.tap('#btn-pause');
  await waitFor(page, () => window.__game.appPhase === 'paused');
  await page.waitForTimeout(250);
  const pauseM = await page.evaluate(() => {
    const r = document.getElementById('result-panel');
    const p = document.querySelector('.pause-panel').getBoundingClientRect();
    return { x: p.x, y: p.y, w: p.width, h: p.height, right: p.right, bottom: p.bottom };
  });
  ok(pauseM.x >= 0 && pauseM.right <= 390 && pauseM.y >= 0 && pauseM.bottom <= 844, 'mobile pause panel fits the viewport', pauseM);
  await page.screenshot({ path: path.join(OUT, 'pause-mobile.png') });
  await page.tap('#btn-resume');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(320);

  // mobile race result
  await page.evaluate(() => {
    const g = window.__game;
    g.debug.setHole('player', { score: 1880, r: 3.2 });
    g.debug.setHole('ai_pink', { score: 640 });
    g.debug.setHole('ai_mint', { score: 420 });
    g.debug.setHole('ai_grape', { score: 200 });
    g.debug.setTimeLeft(0.85);
  });
  await waitFor(page, () => window.__game.appPhase === 'result', null, 5000);
  await page.waitForTimeout(520);
  const resultM = await page.evaluate(() => {
    const panel = document.getElementById('result-panel');
    const r = panel.getBoundingClientRect();
    const buttons = [...document.querySelectorAll('#screen-result .btn')].map((b) => { const q = b.getBoundingClientRect(); return { x: q.x, y: q.y, right: q.right, bottom: q.bottom, h: q.height }; });
    return {
      x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom,
      scrollH: panel.scrollHeight, clientH: panel.clientHeight,
      buttons, title: document.getElementById('result-title').textContent, eyebrow: document.getElementById('result-eyebrow').textContent,
      score: document.getElementById('result-score').textContent, best: document.getElementById('result-best').textContent, actualScore: window.__game.sim.state.result.playerScore,
      rows: document.querySelectorAll('#result-ranking .res-row').length,
    };
  });
  ok(resultM.x >= 0 && resultM.right <= 390 && resultM.y >= 0 && resultM.bottom <= 844, 'mobile result panel fits fully on screen', resultM);
  ok(resultM.buttons.length === 2 && resultM.buttons.every((b) => b.x >= 0 && b.right <= 390 && b.bottom <= resultM.bottom && b.h >= 40), 'both mobile result buttons are inside the panel and touch-sized', resultM.buttons);
  ok(resultM.score === fmt(resultM.actualScore) && resultM.best === fmt(resultM.actualScore) && resultM.rows === 4 && (resultM.title === '全城第一！' || /第 \d 名/.test(resultM.title)), 'mobile result shows score, best and ranking', { title: resultM.title, score: resultM.score, best: resultM.best });
  await page.screenshot({ path: path.join(OUT, 'result-mobile.png') });
  await page.tap('#btn-again');
  await waitFor(page, () => window.__game.appPhase === 'playing');

  // mobile landmark pointers
  await page.tap('#btn-pause');
  await waitFor(page, () => window.__game.appPhase === 'paused');
  await page.tap('#btn-pause-home');
  await waitFor(page, () => window.__game.appPhase === 'menu');
  await page.tap('[data-mode="landmark"]');
  await page.waitForTimeout(150);
  await page.tap('#btn-start');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(1700);
  const lmM = await page.evaluate(() => {
    const ptrs = [...document.querySelectorAll('.lm-pointer')].map((el) => {
      const r = el.getBoundingClientRect();
      return { lm: el.dataset.lm, x: r.x, y: r.y, right: r.right, bottom: r.bottom, num: el.querySelector('.lm-num')?.textContent, dist: el.querySelector('.lm-dist')?.textContent };
    });
    const obj = document.getElementById('hud-objective').getBoundingClientRect();
    return { ptrs, vw: window.innerWidth, vh: window.innerHeight, obj: { x: obj.x, y: obj.y, right: obj.right, bottom: obj.bottom }, timer: document.getElementById('hud-timer').textContent };
  });
  ok(lmM.ptrs.length >= 1 && lmM.ptrs.length <= 3, 'mobile landmark mode shows edge pointers', lmM.ptrs);
  ok(lmM.ptrs.every((p) => p.x >= 0 && p.right <= 390.5 && p.y >= 150 && p.bottom <= 844 && /^[1-3]$/.test(p.num) && /^\d+m$/.test(p.dist)), 'mobile landmark pointers are on-screen below the top HUD', lmM.ptrs);
  await page.screenshot({ path: path.join(OUT, 'landmark-mobile.png') });
  ok(errors.length === 0, 'mobile session has no console errors or page exceptions', errors.slice(0, 8));
  await context.close();
}

// ===========================================================================
// Short landscape phone: compact menu + HUD sanity
// ===========================================================================
async function landscapeFlow() {
  console.log('\n[landscape 844×390] compact layout');
  const context = await browser.newContext({ viewport: { width: 844, height: 390 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.goto(URL, { waitUntil: 'networkidle' });
  await waitFor(page, () => window.__game?.appPhase === 'menu');
  await page.waitForTimeout(800);
  const menu = await page.evaluate(() => {
    const content = document.querySelector('.menu-content').getBoundingClientRect();
    const items = {}; const add = (name, sel) => { const r = document.querySelector(sel).getBoundingClientRect(); items[name] = { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom }; };
    add('brand', '.menu-brand'); add('title', '.title'); add('modes', '.mode-switch'); add('actions', '.menu-actions'); add('record', '.menu-record'); add('hint', '.menu-hint');
    return { content: { x: content.x, y: content.y, right: content.right, bottom: content.bottom }, items, vw: window.innerWidth, vh: window.innerHeight, scrollW: document.documentElement.scrollWidth };
  });
  ok(menu.scrollW <= 844, 'landscape menu has no horizontal overflow');
  for (const key of ['brand', 'title', 'modes', 'actions', 'record', 'hint']) {
    const r = menu.items[key];
    ok(r.x >= 0 && r.right <= 844 && r.y >= 0 && r.bottom <= 390, `landscape menu ${key} fits the short viewport`, r);
  }
  await page.screenshot({ path: path.join(OUT, 'menu-landscape.png') });
  await page.tap('#btn-start');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(900);
  const hud = await page.evaluate(() => {
    const rect = (sel) => { const el = document.querySelector(sel); const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom }; };
    return { score: rect('.score-card'), growth: rect('.growth-card'), timer: rect('.timer-wrap'), actions: rect('.top-actions'), lb: rect('.leaderboard'), powerups: rect('#powerups'), vw: window.innerWidth, vh: window.innerHeight };
  });
  ok(hud.score.right < hud.timer.x && hud.timer.right < hud.actions.x && hud.score.bottom <= 390 && hud.timer.bottom <= 390, 'landscape HUD top row fits without overlaps', hud);
  await page.screenshot({ path: path.join(OUT, 'play-landscape.png') });
  ok(errors.length === 0, 'landscape session has no page exceptions', errors);
  await context.close();
}
