// Standalone regression for the online HUD latency chip (real DOM, responsive layout, state transitions).
// No backend server is required: the chip is driven through the production GameUI with real WebSocket-shaped status data.
// Usage: node tests/online-latency.ui.mjs
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = Number(process.env.ONLINE_LATENCY_UI_PORT || 5314);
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

async function setStatus(page, info) {
  await page.evaluate((status) => {
    window.__game.ui.updateOnlineStatus(status);
  }, info);
  await page.waitForTimeout(30);
}

async function readChip(page) {
  return page.evaluate(() => {
    const chip = document.getElementById('hud-online');
    const text = document.getElementById('hud-online-text');
    const signal = chip.querySelector('.online-signal');
    const rectOf = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    };
    const cs = getComputedStyle(chip);
    return {
      display: cs.display,
      text: text.textContent,
      className: chip.className,
      tone: chip.dataset.tone ?? '',
      pointerEvents: cs.pointerEvents,
      background: cs.backgroundImage,
      color: getComputedStyle(signal).color,
      hasSignalSvg: Boolean(signal && signal.querySelector('svg') && signal.querySelectorAll('rect').length === 3),
      chipRect: rectOf(chip),
      textScrollWidth: text.scrollWidth,
      textClientWidth: text.clientWidth,
      parentClass: chip.parentElement?.className ?? '',
    };
  });
}

async function readLayout(page) {
  return page.evaluate(() => {
    const rectOf = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, display: cs.display };
    };
    const overlap = (a, b) => Boolean(a && b && a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5);
    const chip = rectOf('#hud-online');
    const leaderboard = rectOf('#leaderboard');
    const timer = rectOf('#timer-wrap');
    const score = rectOf('.score-card');
    const growth = rectOf('.growth-card');
    const actions = rectOf('.top-actions');
    const bottom = rectOf('.hud-bottom');
    const chipEl = document.getElementById('hud-online');
    const hit = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const target = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return Boolean(target && (target === el || el.contains(target)));
    };
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      chip,
      leaderboard,
      timer,
      score,
      growth,
      actions,
      bottom,
      overlaps: {
        timer: overlap(chip, timer),
        leaderboard: overlap(chip, leaderboard),
        score: overlap(chip, score),
        growth: overlap(chip, growth),
        actions: overlap(chip, actions),
        bottom: overlap(chip, bottom),
      },
      rightAlignedWithLeaderboard: Boolean(chip && leaderboard && Math.abs(chip.right - leaderboard.right) <= 2),
      belowLeaderboard: Boolean(chip && leaderboard && chip.top >= leaderboard.bottom - 0.5),
      withinViewport: Boolean(chip && chip.left >= -0.5 && chip.right <= window.innerWidth + 0.5 && chip.top >= -0.5 && chip.bottom <= window.innerHeight + 0.5),
      textFits: (() => {
        const t = document.getElementById('hud-online-text');
        return Boolean(t && t.scrollWidth <= t.clientWidth + 1);
      })(),
      hitPause: hit('#btn-pause'),
      hitMute: hit('#btn-mute'),
      joystickHidden: document.getElementById('joystick').classList.contains('is-hidden'),
    };
  });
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

  console.log('\n[L1] single-player hides the latency chip completely');
  await page.click('#btn-start');
  await page.waitForFunction(() => window.__game.appPhase === 'playing', null, { timeout: 4000 });
  await sleep(150);
  const sp = await readChip(page);
  ok(sp.display === 'none' && !sp.text.includes('延迟'), 'offline single-player HUD keeps #hud-online hidden with no latency text', sp);
  await page.evaluate(() => window.__game.goHome());
  await page.waitForFunction(() => window.__game.appPhase === 'menu', null, { timeout: 3000 });

  console.log('\n[L2] online normal / threshold / missing / reconnect / spectator states');
  await page.evaluate(() => window.__game.ui.enterOnlineGameplay());
  await setStatus(page, { roomCode: 'ABC123', rttMs: 42, connection: 'connected', spectator: false });
  const low = await readChip(page);
  ok(low.display !== 'none' && low.text === '延迟 42 ms', 'normal friend match shows 延迟 42 ms', low);
  ok(!low.text.includes('ABC123'), 'chip does not repeat the room code', low.text);
  ok(low.hasSignalSvg && low.tone === 'low' && low.className.includes('is-low'), 'low latency uses the signal icon in the green/low state', low);
  ok(low.parentClass.includes('hud-right') && low.color === 'rgb(95, 240, 168)', 'chip lives in the top-right HUD column and its signal is green', low);
  ok(low.pointerEvents === 'none', 'chip does not intercept map/pointer input', low.pointerEvents);

  // Displayed integer is held briefly against sub-second jitter.
  await setStatus(page, { roomCode: 'ABC123', rttMs: 43, connection: 'connected', spectator: false });
  const held = await readChip(page);
  ok(held.text === '延迟 42 ms', 'a 1 ms change right after the first sample does not flicker the number', held.text);
  await page.waitForTimeout(1050);
  await setStatus(page, { roomCode: 'ABC123', rttMs: 79, connection: 'connected', spectator: false });
  const lowEdge = await readChip(page);
  ok(lowEdge.text === '延迟 79 ms' && lowEdge.tone === 'low', '79 ms remains green/low', lowEdge);

  await page.waitForTimeout(1050);
  await setStatus(page, { roomCode: 'ABC123', rttMs: 80, connection: 'connected', spectator: false });
  const mid = await readChip(page);
  ok(mid.text === '延迟 80 ms' && mid.tone === 'mid' && mid.color === 'rgb(255, 209, 92)', '80 ms switches to yellow/medium', mid);

  await page.waitForTimeout(1050);
  await setStatus(page, { roomCode: 'ABC123', rttMs: 149, connection: 'connected', spectator: false });
  const midEdge = await readChip(page);
  ok(midEdge.text === '延迟 149 ms' && midEdge.tone === 'mid', '149 ms remains yellow/medium', midEdge);

  await page.waitForTimeout(1050);
  await setStatus(page, { roomCode: 'ABC123', rttMs: 150, connection: 'connected', spectator: false });
  const high = await readChip(page);
  ok(high.text === '延迟 150 ms' && high.tone === 'high' && high.color === 'rgb(255, 107, 122)', '150 ms switches to red/high', high);

  await setStatus(page, { roomCode: 'ABC123', rttMs: null, connection: 'connected', spectator: false });
  const noData = await readChip(page);
  ok(noData.text === '延迟 -- ms' && noData.tone === 'idle', 'connected without an RTT sample shows 延迟 -- ms', noData);
  ok(noData.color === 'rgb(184, 195, 223)', 'unknown latency uses the neutral signal colour', noData.color);

  await setStatus(page, { roomCode: 'ABC123', rttMs: 42, connection: 'connected', spectator: false });
  await setStatus(page, { roomCode: 'ABC123', rttMs: 42, connection: 'reconnecting', spectator: false });
  const reconnecting = await readChip(page);
  ok(reconnecting.text === '重连中' && !/\d/.test(reconnecting.text) && !reconnecting.text.includes('42'), 'reconnecting drops the stale latency number', reconnecting);
  ok(reconnecting.tone === 'reconnecting' && reconnecting.className.includes('is-reconnecting') && reconnecting.color === 'rgb(255, 107, 122)', 'reconnecting shows the red signal state', reconnecting);

  await setStatus(page, { roomCode: 'ABC123', rttMs: null, connection: 'connected', spectator: false });
  const afterReconnect = await readChip(page);
  ok(afterReconnect.text === '延迟 -- ms' && !afterReconnect.text.includes('42'), 'connected after reconnect with no fresh sample never resurrects the old number', afterReconnect);

  await setStatus(page, { roomCode: 'ABC123', rttMs: 42, connection: 'connected', spectator: true });
  const spectator = await readChip(page);
  ok(spectator.text === '观战中 · 延迟 42 ms' && spectator.tone === 'low', 'spectator keeps both 观战中 state and live latency', spectator);

  await setStatus(page, { roomCode: 'ABC123', rttMs: 42, connection: 'reconnecting', spectator: true });
  const spectatorReconnect = await readChip(page);
  ok(spectatorReconnect.text === '观战中 · 重连中' && !/\d/.test(spectatorReconnect.text), 'spectator reconnect keeps 观战中 and hides the stale number', spectatorReconnect);

  await setStatus(page, { roomCode: 'ABC123', rttMs: null, connection: 'connected', spectator: true });
  const spectatorNoData = await readChip(page);
  ok(spectatorNoData.text === '观战中 · 延迟 -- ms', 'spectator without a sample keeps 观战中 and 延迟 -- ms', spectatorNoData);


  console.log('\n[L2b] unchanged status skips DOM writes; hide clears cache so same-value re-entry rewrites');
  await setStatus(page, { roomCode: 'ABC123', rttMs: 42, connection: 'connected', spectator: false });
  const mutationCheck = await page.evaluate(async () => {
    const chip = document.getElementById('hud-online');
    const text = document.getElementById('hud-online-text');
    const records = [];
    const observer = new MutationObserver((list) => {
      for (const m of list) records.push(`${m.type}:${m.attributeName ?? m.target.nodeName}`);
    });
    observer.observe(chip, { attributes: true, attributeFilter: ['class', 'data-tone'] });
    observer.observe(text, { childList: true, characterData: true, subtree: true });
    const wait = () => new Promise((r) => setTimeout(r, 30));
    const ui = window.__game.ui;
    const status = { roomCode: 'ABC123', rttMs: 42, connection: 'connected', spectator: false };
    for (let i = 0; i < 8; i += 1) ui.updateOnlineStatus(status);
    await wait();
    const sameStatusMutations = records.length;
    // A sub-second 1 ms RTT change keeps the displayed integer; the visible state must stay untouched too.
    ui.updateOnlineStatus({ ...status, rttMs: 43 });
    await wait();
    const heldStatusMutations = records.length;
    ui.hideOnlineStatus();
    await wait();
    const hidden = {
      text: text.textContent,
      tone: chip.dataset.tone ?? '',
      className: chip.className,
      mutations: records.length - heldStatusMutations,
    };
    const beforeReentry = records.length;
    ui.updateOnlineStatus(status);
    await wait();
    const reentered = {
      text: text.textContent,
      tone: chip.dataset.tone ?? '',
      className: chip.className,
      mutations: records.length - beforeReentry,
    };
    observer.disconnect();
    return { sameStatusMutations, heldStatusMutations, hidden, reentered };
  });
  ok(mutationCheck.sameStatusMutations === 0, 'repeated identical status frames cause zero attribute/text mutations', mutationCheck);
  ok(mutationCheck.heldStatusMutations === 0, 'unchanged visible state despite 1 ms RTT jitter causes zero DOM mutations', mutationCheck);
  ok(mutationCheck.hidden.text === '' && mutationCheck.hidden.tone === '' && !mutationCheck.hidden.className.includes('is-low'), 'hiding clears text, tone and state classes', mutationCheck.hidden);
  ok(mutationCheck.reentered.text === '延迟 42 ms' && mutationCheck.reentered.tone === 'low' && mutationCheck.reentered.className.includes('is-low') && mutationCheck.reentered.mutations > 0, 'same-value re-entry after hide rewrites text/classes because the cache was cleared', mutationCheck.reentered);

  await page.evaluate(() => window.__game.ui.hideOnlineStatus());
  await page.evaluate(() => window.__game.ui.enterGameplay());
  const hiddenAgain = await readChip(page);
  ok(hiddenAgain.display === 'none', 'leaving online gameplay hides the chip again', hiddenAgain);

  console.log('\n[L3] real DOM layout and hit targets across desktop, narrow portrait and landscape phones');
  await page.evaluate(() => window.__game.ui.enterOnlineGameplay());
  const viewports = [
    { name: 'desktop', width: 1280, height: 800 },
    { name: 'phone-portrait', width: 360, height: 740 },
    { name: 'phone-small-portrait', width: 320, height: 568 },
    { name: 'phone-landscape', width: 740, height: 360 },
    { name: 'phone-landscape-small', width: 667, height: 375 },
  ];
  for (const vp of viewports) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.waitForTimeout(80);
    const status = vp.name.includes('portrait-small') || vp.name.includes('landscape') ? { roomCode: 'ABC123', rttMs: 42, connection: 'connected', spectator: true } : { roomCode: 'ABC123', rttMs: 42, connection: 'connected', spectator: false };
    await setStatus(page, status);
    const layout = await readLayout(page);
    const chip = await readChip(page);
    ok(chip.display !== 'none' && chip.text.includes('延迟 42 ms'), `${vp.name}: latency chip is rendered with live text`, chip);
    ok(layout.withinViewport && layout.rightAlignedWithLeaderboard && layout.belowLeaderboard, `${vp.name}: chip sits under the ranking card aligned to its right edge inside the viewport`, layout);
    ok(!layout.overlaps.timer && !layout.overlaps.leaderboard && !layout.overlaps.score && !layout.overlaps.growth && !layout.overlaps.actions && !layout.overlaps.bottom, `${vp.name}: chip overlaps no timer, ranking card, score/growth card, action buttons or bottom HUD`, layout.overlaps);
    ok(layout.timer && layout.timer.width > 0 && layout.timer.height > 0 && layout.hitPause && layout.hitMute, `${vp.name}: timer stays laid out and mute/pause buttons remain clickable`, { timer: layout.timer, hitPause: layout.hitPause, hitMute: layout.hitMute });
    ok(layout.textFits, `${vp.name}: latency/spectator text is not truncated`, { text: chip.text, scroll: chip.textScrollWidth, client: chip.textClientWidth });
  }

  // Showing/hiding the chip must not squeeze or move the timer.
  await page.setViewportSize({ width: 740, height: 360 });
  await page.waitForTimeout(80);
  const timerBefore = await page.evaluate(() => {
    const r = document.getElementById('timer-wrap').getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  });
  await page.evaluate(() => { document.getElementById('hud-online').style.display = 'none'; });
  await page.waitForTimeout(40);
  const timerAfter = await page.evaluate(() => {
    const r = document.getElementById('timer-wrap').getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  });
  ok(timerBefore.left === timerAfter.left && timerBefore.top === timerAfter.top && timerBefore.width === timerAfter.width && timerBefore.height === timerAfter.height, 'timer geometry is identical with and without the latency chip', { timerBefore, timerAfter });

  // A displaced touch joystick in the lower-left/center must not intersect the top-right chip.
  await page.evaluate(() => { document.getElementById('hud-online').style.display = ''; });
  const joyCheck = await page.evaluate(() => {
    const chipEl = document.getElementById('hud-online');
    const chip = chipEl.getBoundingClientRect();
    const joy = document.getElementById('joystick');
    joy.classList.remove('is-hidden');
    const base = document.getElementById('joy-base');
    base.style.left = '140px';
    base.style.top = '250px';
    const jr = base.getBoundingClientRect();
    const overlap = chip.left < jr.right && chip.right > jr.left && chip.top < jr.bottom && chip.bottom > jr.top;
    joy.classList.add('is-hidden');
    base.style.left = '';
    base.style.top = '';
    return { overlap, chip: { left: chip.left, right: chip.right, top: chip.top, bottom: chip.bottom }, joy: { left: jr.left, right: jr.right, top: jr.top, bottom: jr.bottom } };
  });
  ok(!joyCheck.overlap, 'touch joystick never collides with the top-right latency chip', joyCheck);

  ok(errors.length === 0, 'no page/console errors', errors.slice(0, 5));
  console.log(`\nONLINE LATENCY UI PASS — ${passed} checks`);
  await context.close();
} catch (err) {
  console.error('\nONLINE LATENCY UI FAIL');
  console.error(err?.stack || err);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  if (vite) vite.kill('SIGTERM');
}
