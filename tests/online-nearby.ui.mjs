// Browser integration regressions for nearby off-screen human-player pointers.
// Uses the real game page (real renderer / camera / projection / HUD DOM / CSS) with a
// deterministic fake online display frame injected through the production OnlineSession
// integration surface (window.__game.online is stubbed in-page only).
// Ephemeral Vite port; screenshots are written to a temp directory for review.
// Usage: node tests/online-nearby.ui.mjs
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SHOT_DIR = process.env.NEARBY_SHOT_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'online-nearby-screens-'));
fs.mkdirSync(SHOT_DIR, { recursive: true });

const AZ = 0.72; // matches CAMERA_AZIMUTH
const R = { x: Math.cos(AZ), z: -Math.sin(AZ) };
const F = { x: -Math.sin(AZ), z: -Math.cos(AZ) };
function at(rx, fz) {
  return { x: R.x * rx + F.x * fz, z: R.z * rx + F.z * fz };
}
const PALETTE = ['#ff3d9a', '#2fe0b0', '#9a6bff', '#ffb020', '#3d9bff', '#ff6b4a', '#8bd94a', '#ff7ac8'];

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
const overlap = (a, b, tol = 0.5) =>
  a.left < b.right - tol && a.right > b.left + tol && a.top < b.bottom - tol && a.bottom > b.top + tol;

function seat(id, index, opts = {}) {
  return {
    id,
    colorA: opts.colorA ?? PALETTE[index % PALETTE.length],
    colorB: opts.colorB ?? '#ffffff',
    isHuman: opts.isHuman ?? true,
    isAiFill: opts.isAiFill ?? false,
    aiControlled: opts.aiControlled ?? false,
    alive: opts.alive ?? true,
    aiTakeover: opts.aiTakeover ?? false,
    x: opts.x ?? 0,
    z: opts.z ?? 0,
    r: opts.r ?? 0.92,
    doubleUntil: opts.doubleUntil ?? 0,
  };
}
function makeCfg(opponents, opts = {}) {
  const self = seat('p1', 0, {
    colorA: '#ff3d9a',
    x: opts.selfX ?? 0,
    z: opts.selfZ ?? 0,
    r: opts.selfR ?? 0.92,
    alive: opts.selfAlive ?? true,
    doubleUntil: opts.doubleUntil ?? 0,
  });
  return {
    roundId: opts.roundId ?? 'nearby-match-1',
    selfId: 'p1',
    phase: opts.phase ?? 'playing',
    connection: opts.connection ?? 'connected',
    spectator: opts.spectator ?? false,
    avSpectator: opts.avSpectator ?? false,
    rttMs: opts.rttMs ?? 42,
    seats: [self, ...opponents],
  };
}
function posSeat(id, index, rx, fz, opts = {}) {
  const p = at(rx, fz);
  return seat(id, index, { ...opts, x: p.x, z: p.z });
}

async function installHarness(page) {
  await page.evaluate(() => {
    const g = window.__game;
    const online = g.online;
    const initialView = online.getViewState();
    for (const k of ['unlock', 'setPaused', 'setBgmRunning', 'start', 'tick', 'uiClick', 'uiSelect', 'bump', 'roundEnd', 'eat', 'holeEat', 'pickup', 'levelUp', 'respawn', 'goldStart', 'goldEnd', 'combo']) {
      try {
        g.audio[k] = () => {};
      } catch {
        /* ignore */
      }
    }
    const L = g.sim.layout;
    const layout = {
      version: 'test',
      mapVersion: L.version,
      mapSeed: L.mapSeed,
      bounds: { minX: -68, maxX: 76, minZ: -58, maxZ: 58 },
      entities: L.entities,
      pickups: L.pickups,
      routes: Array.isArray(L.routes) ? L.routes : Object.values(L.routes),
      respawnPoints: [],
      initialSpawns: [],
      goldSpawns: [],
      blockThemes: {},
    };
    const h = {
      active: false,
      left: false,
      ticks: 0,
      config: null,
      frame: null,
      av: null,
      view: null,
      layout,
    };
    window.__nearbyHarness = h;
    const makeStateHole = (s, local) => ({
      id: s.id,
      name: s.id,
      isHuman: local,
      colorA: s.colorA,
      colorB: s.colorB ?? '#ffffff',
      colorC: '#ffe04a',
      x: s.x,
      z: s.z,
      vx: 0,
      vz: 0,
      r: s.r ?? 0.92,
      score: 0,
      alive: s.alive !== false,
      respawnAt: 0,
      shieldUntil: 0,
      combo: 0,
      comboUntil: 0,
      magnetUntil: 0,
      boostUntil: 0,
      doubleUntil: local ? s.doubleUntil ?? 0 : 0,
      level: 1,
      eaten: 0,
    });
    h.set = (cfg) => {
      h.config = cfg;
      const selfSeat = cfg.seats.find((s) => s.id === cfg.selfId) ?? cfg.seats[0];
      const others = cfg.seats.filter((s) => s !== selfSeat);
      const simBase = g.sim.state;
      const holes = [makeStateHole(selfSeat, true), ...others.map((s) => makeStateHole(s, false))];
      const sim = {
        ...simBase,
        roundId: cfg.roundId,
        mode: 'race',
        phase: cfg.phase === 'ended' ? 'ended' : 'playing',
        now: 10,
        timeLeft: 110,
        duration: 120,
        goldRushActive: false,
        goldRushEndsAt: 0,
        lateWarned: false,
        lateSpawned: false,
        result: null,
        holes,
      };
      const frameSeats = cfg.seats.map((s, i) => ({
        playerId: s.id,
        seat: i,
        name: s.id,
        isHuman: s.isHuman !== false,
        isAiFill: Boolean(s.isAiFill),
        aiControlled: Boolean(s.aiControlled),
        isSelf: s.id === cfg.selfId,
        color: 'custom',
        colorA: s.colorA,
        colorB: s.colorB ?? '#ffffff',
        colorC: '#ffe04a',
      }));
      const avHoles = {};
      cfg.seats.forEach((s, i) => {
        avHoles[s.id] = {
          id: s.id,
          seat: i,
          name: s.id,
          isHuman: s.isHuman !== false,
          aiControlled: Boolean(s.aiTakeover ?? s.aiControlled),
          colorA: s.colorA,
          colorB: s.colorB ?? '#ffffff',
          colorC: '#ffe04a',
          x: s.x,
          z: s.z,
          vx: 0,
          vz: 0,
          r: s.r ?? 0.92,
          score: 0,
          alive: s.alive !== false,
          respawnAt: 0,
          shieldUntil: 0,
          combo: 0,
          comboUntil: 0,
          magnetUntil: 0,
          boostUntil: 0,
          doubleUntil: 0,
          level: 1,
          eaten: 0,
          buildingsEaten: 0,
          opponentsEaten: 0,
          goldCrates: 0,
        };
      });
      h.av = {
        protocolVersion: 1,
        roomId: 'ABC123',
        matchId: cfg.roundId,
        tick: 10,
        phase: cfg.phase === 'ended' ? 'ended' : 'playing',
        you: {
          playerId: cfg.selfId,
          reconnectToken: 'test',
          hostId: cfg.selfId,
          spectator: Boolean(cfg.avSpectator),
          lastProcessedSeq: 0,
        },
        seats: frameSeats,
        layout,
        holes: avHoles,
        entities: {},
        pickups: {},
        goldPreview: null,
        goldActive: false,
        acks: {},
        lastEventId: 0,
        result: null,
      };
      h.view = {
        phase: cfg.viewPhase ?? 'playing',
        connection: cfg.connection ?? 'connected',
        room: { code: 'ABC123' },
        result: null,
      };
      h.frame = {
        roundId: cfg.roundId,
        tick: 10,
        phase: cfg.phase === 'ended' ? 'ended' : 'playing',
        sim,
        selfHoleId: cfg.selfId,
        selfSeat: 0,
        seats: frameSeats,
        map: {},
        events: [],
        netEvents: [],
        result: null,
        spectator: Boolean(cfg.spectator),
        goldActive: false,
        goldPreview: null,
        rttMs: cfg.rttMs ?? 42,
        prediction: { pendingCount: 0 },
        remoteHoldingMs: 0,
        interpDelayMs: 100,
      };
      h.active = true;
      return true;
    };
    h.stop = () => {
      h.active = false;
    };
    online.sampleDisplay = () => {
      h.ticks += 1;
      return h.active ? h.frame : null;
    };
    online.getAuthoritativeView = () => (h.active ? h.av : null);
    online.getViewState = () => (h.active ? h.view : initialView);
    online.setInputEnabled = () => {};
    online.setMoveInput = () => {};
    online.leaveRoom = () => {
      h.active = false;
      h.left = true;
    };
    online.hasRound = () => false;
  });
}

async function settleFrames(page, n = 3) {
  await page.evaluate(
    (count) =>
      new Promise((resolve) => {
        let left = count;
        const step = () => {
          left -= 1;
          if (left <= 0) resolve(true);
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
    n,
  );
}

async function setCfg(page, cfg, frames = 3) {
  await page.evaluate((c) => window.__nearbyHarness.set(c), cfg);
  await settleFrames(page, frames);
}

async function readMarkers(page) {
  return page.evaluate(() => {
    const container = document.getElementById('nearby-markers');
    const items = [...container.querySelectorAll('.nearby-marker')].map((el) => {
      const r = el.getBoundingClientRect();
      const hole = el.querySelector('.nm-hole');
      const hr = hole.getBoundingClientRect();
      const arrow = el.querySelector('.nm-arrow');
      const rotor = el.querySelector('.nm-rotor');
      const cs = getComputedStyle(el);
      const hcs = getComputedStyle(hole);
      const rcs = getComputedStyle(rotor);
      return {
        id: el.dataset.hole ?? '',
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
        cx: (r.left + r.right) / 2,
        cy: (r.top + r.bottom) / 2,
        angle: parseFloat(el.style.getPropertyValue('--nm-angle') || '0') || 0,
        angleStyle: el.style.getPropertyValue('--nm-angle'),
        color: el.style.getPropertyValue('--nm-color'),
        holeColor: hcs.borderTopColor,
        holeBackground: hcs.backgroundImage,
        holeRect: { left: hr.left, top: hr.top, right: hr.right, bottom: hr.bottom },
        arrowCount: el.querySelectorAll('svg.nm-arrow path').length,
        arrowPathFill: arrow?.querySelector('path') ? getComputedStyle(arrow.querySelector('path')).fill : '',
        arrowPathStroke: arrow?.querySelector('path') ? getComputedStyle(arrow.querySelector('path')).stroke : '',
        rotorTransform: rcs.transform,
        text: el.textContent.trim(),
        pointerEvents: cs.pointerEvents,
        display: cs.display,
      };
    });
    const hitAt = [];
    for (const item of items) {
      const hit = document.elementFromPoint(item.cx, item.cy);
      hitAt.push({ id: item.id, hitInNearby: Boolean(hit && hit.closest && hit.closest('#nearby-markers')) });
    }
    const containerStyle = getComputedStyle(container);
    return {
      items,
      hitAt,
      childCount: container.childElementCount,
      containerPointerEvents: containerStyle.pointerEvents,
      compact: container.classList.contains('is-compact'),
      ariaHidden: container.getAttribute('aria-hidden'),
    };
  });
}

async function readHud(page) {
  return page.evaluate(() => {
    const selectors = ['.score-card', '.growth-card', '#timer-wrap', '#hud-objective', '#hud-events', '.top-actions', '#leaderboard', '#hud-online', '.hud-hint', '.powerup-chip', '#mini-map', '#toast', '#respawn-banner'];
    const rects = [];
    for (const selector of selectors) {
      for (const el of document.querySelectorAll(selector)) {
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
        const r = el.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) continue;
        rects.push({ selector, left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height });
      }
    }
    const joy = document.getElementById('joystick');
    let joyRect = null;
    if (joy && !joy.classList.contains('is-hidden')) {
      const base = document.getElementById('joy-base').getBoundingClientRect();
      joyRect = { left: base.left, top: base.top, right: base.right, bottom: base.bottom };
    }
    const hud = document.getElementById('hud');
    const score = document.querySelector('.score-card')?.getBoundingClientRect();
    const leaderboard = document.querySelector('#leaderboard')?.getBoundingClientRect();
    const onlineChip = document.querySelector('#hud-online')?.getBoundingClientRect();
    return {
      rects,
      joyRect,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      hudHidden: hud.classList.contains('is-hidden'),
      hudDisplay: getComputedStyle(hud).display,
      score: score ? { left: score.left, top: score.top, right: score.right, bottom: score.bottom } : null,
      leaderboard: leaderboard ? { left: leaderboard.left, top: leaderboard.top, right: leaderboard.right, bottom: leaderboard.bottom } : null,
      onlineChip: onlineChip
        ? { left: onlineChip.left, top: onlineChip.top, right: onlineChip.right, bottom: onlineChip.bottom, text: document.getElementById('hud-online-text')?.textContent ?? '' }
        : null,
      lbRows: document.querySelectorAll('#lb-rows .lb-row').length,
      onlineDisplay: getComputedStyle(document.getElementById('hud-online')).display,
      pauseClass: document.getElementById('screen-pause').className,
      onlinePauseClass: document.getElementById('screen-online-pause').className,
      resultClass: document.getElementById('screen-result').className,
      menuClass: document.getElementById('screen-menu').className,
      activeElementId: document.activeElement?.id ?? '',
    };
  });
}

async function readProjectionAngle(page, targetX, targetZ) {
  return page.evaluate(
    async ({ targetX, targetZ }) => {
      const { surfaceY } = await import('/src/game/sim/layout.ts');
      const g = window.__game;
      const h = window.__nearbyHarness;
      const self = h.config.seats.find((s) => s.id === h.config.selfId);
      const sy = surfaceY(self.x, self.z) + 0.03;
      const ty = surfaceY(targetX, targetZ) + 0.03;
      const ps = g.renderer.worldToScreen(self.x, sy, self.z);
      const pt = g.renderer.worldToScreen(targetX, ty, targetZ);
      const dx = pt.x - ps.x;
      const dy = pt.y - ps.y;
      const expected = ((Math.atan2(dx, -dy) * 180) / Math.PI + 360) % 360;
      const cam = g.renderer.getCameraInfo();
      return { ps, pt, expected, cam, vw: window.innerWidth, vh: window.innerHeight };
    },
    { targetX, targetZ },
  );
}

async function readToastVisual(page) {
  return page.evaluate(() => {
    const el = document.getElementById('toast');
    if (!el) return null;
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return {
      display: cs.display,
      visibility: cs.visibility,
      className: el.className,
      text: el.textContent,
      width: r.width,
      height: r.height,
      left: r.left,
      top: r.top,
      right: r.right,
      bottom: r.bottom,
      centerX: (r.left + r.right) / 2,
      centerY: (r.top + r.bottom) / 2,
      rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
      animationName: cs.animationName,
      animations: typeof el.getAnimations === 'function' ? el.getAnimations().length : 0,
    };
  });
}

async function deriveTargetForScreenPoint(page, px, py) {
  return page.evaluate(
    async ({ px, py }) => {
      const g = window.__game;
      const h = window.__nearbyHarness;
      const { surfaceY } = await import('/src/game/sim/layout.ts');
      const self = h.frame.sim.holes.find((x) => x.isHuman);
      if (!self) return null;
      const selfScreen = g.renderer.worldToScreen(self.x, surfaceY(self.x, self.z) + 0.03, self.z);
      const desiredAngle = Math.atan2(px - selfScreen.x, -(py - selfScreen.y));
      const distance = 22; // inside the ~24 nearby enter range, far enough to be off-screen
      const screenDirError = (tx, tz) => {
        const ts = g.renderer.worldToScreen(tx, surfaceY(tx, tz) + 0.03, tz);
        const dx = ts.x - selfScreen.x;
        const dy = ts.y - selfScreen.y;
        if (Math.hypot(dx, dy) < 0.5) return { err: Infinity, ts };
        let err = Math.abs(Math.atan2(dx, -dy) - desiredAngle);
        if (err > Math.PI) err = 2 * Math.PI - err;
        return { err, ts };
      };
      let best = null;
      const steps = 3600;
      for (let i = 0; i < steps; i++) {
        const phi = (i / steps) * Math.PI * 2;
        const tx = self.x + Math.cos(phi) * distance;
        const tz = self.z + Math.sin(phi) * distance;
        const res = screenDirError(tx, tz);
        if (!best || res.err < best.err) best = { phi, err: res.err, ts: res.ts };
      }
      let lo = best.phi - (Math.PI * 2) / steps;
      let hi = best.phi + (Math.PI * 2) / steps;
      for (let round = 0; round < 18; round++) {
        const m1 = lo + (hi - lo) / 3;
        const m2 = hi - (hi - lo) / 3;
        const e1 = screenDirError(self.x + Math.cos(m1) * distance, self.z + Math.sin(m1) * distance).err;
        const e2 = screenDirError(self.x + Math.cos(m2) * distance, self.z + Math.sin(m2) * distance).err;
        if (e1 <= e2) hi = m2;
        else lo = m1;
      }
      const phi = (lo + hi) / 2;
      const target = { x: self.x + Math.cos(phi) * distance, z: self.z + Math.sin(phi) * distance };
      const finalRes = screenDirError(target.x, target.z);
      return {
        perimeterPoint: { x: px, y: py },
        selfScreen,
        target,
        distance,
        targetScreen: finalRes.ts,
        angleErrorRad: finalRes.err,
      };
    },
    { px, py },
  );
}

async function checkMarkerGeometry(page, label, { expectCompact = null, allowIds = null } = {}) {
  const m = await readMarkers(page);
  const hud = await readHud(page);
  const vw = hud.viewport.width;
  const vh = hud.viewport.height;
  if (expectCompact !== null) {
    ok(m.compact === expectCompact, `${label}: container compact class matches viewport (${expectCompact})`, { compact: m.compact, viewport: hud.viewport });
    for (const item of m.items) {
      const expectedSize = expectCompact ? 36 : 44;
      ok(Math.abs(item.width - expectedSize) < 0.6 && Math.abs(item.height - expectedSize) < 0.6, `${label}: marker ${item.id} uses ${expectedSize}px compact/desktop box`, { width: item.width, height: item.height });
    }
  }
  for (const item of m.items) {
    if (allowIds && !allowIds.includes(item.id)) continue;
    ok(item.left >= -0.5 && item.top >= -0.5 && item.right <= vw + 0.5 && item.bottom <= vh + 0.5, `${label}: marker ${item.id} stays inside viewport/safe edge`, item);
    for (const hre of hud.rects) {
      ok(!overlap(item, hre, 0.5), `${label}: marker ${item.id} does not overlap HUD element ${hre.selector}`, { marker: item, hud: hre });
    }
    if (hud.joyRect) ok(!overlap(item, hud.joyRect, 0.5), `${label}: marker ${item.id} does not overlap joystick base`, { marker: item, joy: hud.joyRect });
    ok(item.pointerEvents === 'none' && item.text === '' && item.arrowCount === 1, `${label}: marker ${item.id} is a non-interactive icon-only pointer`, item);
    ok(m.hitAt[idIndex(m.hitAt, item.id)]?.hitInNearby === false, `${label}: marker ${item.id} does not intercept hit testing`, m.hitAt);
  }
  for (let i = 0; i < m.items.length; i++) {
    for (let j = i + 1; j < m.items.length; j++) {
      ok(!overlap(m.items[i], m.items[j], 0.5), `${label}: markers ${m.items[i].id}/${m.items[j].id} do not overlap`, { a: m.items[i], b: m.items[j] });
    }
  }
  return { markers: m, hud };
}
function idIndex(list, id) {
  return list.findIndex((x) => x.id === id);
}

// ---------------------------------------------------------------------------
// Vite ephemeral port
// ---------------------------------------------------------------------------
const vite = await createServer({
  root: ROOT,
  configFile: false,
  logLevel: 'silent',
  server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false, watch: null },
});
await vite.listen();
const address = vite.httpServer?.address();
const port = address && typeof address === 'object' ? address.port : 0;
if (!port || port === 19246) {
  await vite.close();
  throw new Error(`invalid ephemeral Vite port: ${port}`);
}
const BASE = `http://127.0.0.1:${port}`;
const URL = `${BASE}/?quality=low`;
console.log(`vite ${BASE} | screenshots ${SHOT_DIR}`);

const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--ignore-gpu-blocklist', '--enable-webgl', '--enable-unsafe-swiftshader', '--disable-gpu-sandbox', '--mute-audio'],
});

async function openPage(viewport) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  await page.goto(URL, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__game?.appPhase === 'menu', null, { timeout: 20000 });
  await page.evaluate(() => document.fonts.ready);
  await installHarness(page);
  await sleep(120);
  return { context, page, errors };
}

async function screenshot(page, name) {
  const file = path.join(SHOT_DIR, name);
  await page.screenshot({ path: file });
  console.log(`  📷 ${file}`);
  return file;
}

try {
  // =========================================================================
  // Desktop integration
  // =========================================================================
  console.log('\n[U1] desktop: real page HUD DOM ids, four-direction projection, marker visuals');
  {
    const { context, page, errors } = await openPage({ width: 1280, height: 800 });

    // Real production HUD DOM ids/classes that the marker layer measures.
    const domIds = await page.evaluate(() => {
      const ids = ['hud', 'hud-score', 'timer-wrap', 'hud-objective', 'hud-events', 'leaderboard', 'hud-online', 'powerups', 'toast', 'respawn-banner', 'nearby-markers', 'joystick', 'joy-base'];
      return Object.fromEntries(ids.map((id) => [id, Boolean(document.getElementById(id))]));
    });
    ok(Object.values(domIds).every(Boolean), 'real index.html exposes every HUD id/container the nearby layer relies on', domIds);
    ok(
      await page.evaluate(() => {
        const el = document.getElementById('nearby-markers');
        return Boolean(el && el.closest('#hud')) && el.getAttribute('aria-hidden') === 'true';
      }),
      '#nearby-markers lives inside #hud as an aria-hidden overlay',
    );

    // Direction cases in the real oblique camera. Desktop offscreen band covers right/bottom/left
    // (far-forward ground within 24 world units is still inside the 1280x800 viewport).
    const cases = [
      { id: 'p2', label: 'right', res: posSeat('p2', 4, 22, 0), colorA: PALETTE[4] },
      { id: 'p2', label: 'left', res: posSeat('p2', 4, -22, 0), colorA: PALETTE[4] },
      { id: 'p2', label: 'bottom', res: posSeat('p2', 4, 0, -22), colorA: PALETTE[4] },
      { id: 'p2', label: 'bottom-right', res: posSeat('p2', 4, 17, -17), colorA: PALETTE[4] },
    ];
    for (const c of cases) {
      const cfg = makeCfg([c.res]);
      await setCfg(page, cfg);
      const { markers } = await checkMarkerGeometry(page, `desktop ${c.label}`, { expectCompact: false });
      ok(markers.items.length === 1 && markers.items[0].id === 'p2', `desktop ${c.label}: exactly one p2 marker`, markers.items);
      const m = markers.items[0];
      const proj = await readProjectionAngle(page, c.res.x, c.res.z);
      const diff = Math.abs(((m.angle - proj.expected + 540) % 360) - 180);
      ok(diff < 1.2, `desktop ${c.label}: arrow angle agrees with real renderer projection (${proj.expected.toFixed(1)}°)`, { angle: m.angle, expected: proj.expected, ps: proj.ps, pt: proj.pt });
      ok(m.color === c.colorA && m.holeColor === 'rgb(61, 155, 255)' && m.holeBackground.includes('radial-gradient'), `desktop ${c.label}: marker hole uses opponent colour + black-hole disc`, { color: m.color, holeColor: m.holeColor });
      ok(m.arrowPathFill === 'rgb(255, 253, 244)' && m.arrowPathStroke === 'rgb(18, 27, 63)', 'desktop: arrow is high-contrast white with dark outline', { fill: m.arrowPathFill, stroke: m.arrowPathStroke });
      const rotor = m.rotorTransform.match(/matrix\(([^)]+)\)/);
      const cssAngle = rotor ? ((Math.atan2(Number(rotor[1].split(',')[1]), Number(rotor[1].split(',')[0])) * 180) / Math.PI + 360) % 360 : NaN;
      const angleDiff = Math.abs(((cssAngle - m.angle + 540) % 360) - 180);
      ok(angleDiff < 1.5, `desktop ${c.label}: rotor CSS transform rotates to the same target direction`, { cssAngle, angle: m.angle });
      const hud = await readHud(page);
      ok(hud.onlineDisplay !== 'none' && hud.onlineChip && hud.onlineChip.text.includes('42'), 'desktop: live latency chip is rendered in the real HUD', hud.onlineChip);
      ok(hud.lbRows === 2, 'desktop: leaderboard rows exist for the two seats', hud.lbRows);
    }

    // Screenshot with four offscreen players around the desktop edges.
    await setCfg(page, makeCfg([
      posSeat('p2', 1, 22, 0),
      posSeat('p3', 2, -22, 0),
      posSeat('p4', 3, 0, -22),
      posSeat('p5', 4, 16, -16),
    ]));
    const four = await checkMarkerGeometry(page, 'desktop four markers', { expectCompact: false });
    ok(four.markers.items.length === 4, 'desktop screenshot state shows four direction markers', four.markers.items.map((x) => x.id));
    const desktopMinimap = await page.evaluate(() => {
      const el = document.getElementById('mini-map');
      const r = el.getBoundingClientRect();
      return { display: getComputedStyle(el).display, width: r.width, height: r.height };
    });
    ok(desktopMinimap.display !== 'none' && desktopMinimap.width >= 150, 'desktop: real MinimapController #mini-map is visible at desktop size', desktopMinimap);
    await sleep(80);
    await screenshot(page, 'desktop-four-directions.png');

    console.log('\n[U2] desktop: on-screen / far / near-range hysteresis / radius + screen-threshold hysteresis');
    {
      // On-screen target near the local player.
      await setCfg(page, makeCfg([posSeat('p2', 1, 2, 1)]));
      let m = await readMarkers(page);
      ok(m.items.length === 0, 'on-screen nearby player produces no marker');

      // Far target (well outside nearby range).
      await setCfg(page, makeCfg([posSeat('p2', 1, -30, 0)]));
      m = await readMarkers(page);
      ok(m.items.length === 0, 'far target outside nearby range produces no marker');

      // Range hysteresis: enter at <=24, stay until 28, fresh re-entry requires <=24.
      await setCfg(page, makeCfg([posSeat('p2', 1, 20, 0)]));
      m = await readMarkers(page);
      ok(m.items.length === 1, 'nearby offscreen target at 20 shows marker');
      await setCfg(page, makeCfg([posSeat('p2', 1, 25.5, 0)]));
      m = await readMarkers(page);
      ok(m.items.length === 1, 'target at 25.5 remains inside 24→28 exit hysteresis');
      await setCfg(page, makeCfg([posSeat('p2', 1, 28.5, 0)]));
      m = await readMarkers(page);
      ok(m.items.length === 0, 'target at 28.5 leaves range and hides marker');
      await setCfg(page, makeCfg([posSeat('p2', 1, 25.5, 0)]));
      m = await readMarkers(page);
      ok(m.items.length === 0, 're-entering at 25.5 from outside stays hidden (threshold hysteresis)');
      await setCfg(page, makeCfg([posSeat('p2', 1, 23.8, 0)]));
      m = await readMarkers(page);
      ok(m.items.length === 1, 're-entering at 23.8 shows marker again');

      // Radius + screen hysteresis with a large hole near the right viewport edge.
      // First return to a clearly on-screen state so the previous marker hysteresis is cleared.
      await setCfg(page, makeCfg([posSeat('p2', 1, 2, 0, { r: 2.5 })]));
      m = await readMarkers(page);
      ok(m.items.length === 0, 'large hole on-screen clears previous marker');
      await setCfg(page, makeCfg([posSeat('p2', 1, 18, 0, { r: 2.5 })]));
      m = await readMarkers(page);
      ok(m.items.length === 0, 'fresh state: large hole center just past edge but disc still overlaps viewport (radius-aware) → no marker');
      await setCfg(page, makeCfg([posSeat('p2', 1, 22, 0, { r: 2.5 })]));
      m = await readMarkers(page);
      ok(m.items.length === 1, 'large hole fully past edge by show threshold → marker appears');
      await setCfg(page, makeCfg([posSeat('p2', 1, 18, 0, { r: 2.5 })]));
      m = await readMarkers(page);
      ok(m.items.length === 1, 'shown marker persists when large hole disc overlaps viewport edge (screen hysteresis)');
      await setCfg(page, makeCfg([posSeat('p2', 1, 16.5, 0, { r: 2.5 })]));
      m = await readMarkers(page);
      ok(m.items.length === 0, 'marker hides once hole center is clearly back inside viewport');
      await setCfg(page, makeCfg([posSeat('p2', 1, 18, 0, { r: 2.5 })]));
      m = await readMarkers(page);
      ok(m.items.length === 0, 'partial overlap does not immediately re-show after hiding');
    }

    console.log('\n[U3] desktop: AI fill / static takeover / dynamic authoritative takeover filtering');
    {
      // p2: live human; p3: AI fill; p4: static aiControlled human takeover; p5: live human (grace-like).
      await setCfg(page, makeCfg([
        posSeat('p2', 1, 22, 0),
        posSeat('p3', 2, -22, 0, { isHuman: false, isAiFill: true, aiControlled: true, aiTakeover: true }),
        posSeat('p4', 3, 0, -22, { isHuman: true, aiControlled: true, aiTakeover: true }),
        posSeat('p5', 4, 0, -21, { isHuman: true }),
      ]));
      let m = await readMarkers(page);
      ok(m.items.map((x) => x.id).sort().join(',') === 'p2,p5', 'AI fill + static AI takeover seats are excluded; live humans (including grace-period human) remain', m.items.map((x) => x.id));

      // Dynamic takeover: frame.seats (from old full) still says p2 aiControlled=false,
      // but latest authoritative holes[p2].aiControlled=true — marker must disappear immediately.
      await setCfg(page, makeCfg([
        posSeat('p2', 1, 22, 0, { isHuman: true, aiControlled: false, aiTakeover: true }),
        posSeat('p5', 4, 0, -21, { isHuman: true }),
      ]));
      m = await readMarkers(page);
      ok(m.items.map((x) => x.id).join(',') === 'p5', 'stale frame.seats is overridden by authoritative holes[id].aiControlled → takeover marker disappears immediately', m.items.map((x) => x.id));

      // Takeover status reverts only if authoritative says human again (hypothetical fresh snapshot) → returns.
      await setCfg(page, makeCfg([posSeat('p2', 1, 22, 0, { isHuman: true, aiControlled: false, aiTakeover: false })]));
      m = await readMarkers(page);
      ok(m.items.map((x) => x.id).join(',') === 'p2', 'human-controlled remote returns when authoritative flag is false');

      // Dead remote hidden and hysteresis reset.
      await setCfg(page, makeCfg([posSeat('p2', 1, 22, 0, { alive: false })]));
      m = await readMarkers(page);
      ok(m.items.length === 0, 'dead remote player has no marker');
      await setCfg(page, makeCfg([posSeat('p2', 1, 22, 0, { alive: true })]));
      m = await readMarkers(page);
      ok(m.items.length === 1, 'respawned remote player shows marker again');
    }

    console.log('\n[U4] desktop: same-side spacing, nearest priority, DOM reuse + zero per-frame layout measurement');
    {
      const sameCfg = makeCfg([
        posSeat('p2', 1, 19, -4),
        posSeat('p3', 2, 21, 0),
        posSeat('p4', 3, 23, 4),
      ]);
      await setCfg(page, sameCfg);
      const { markers } = await checkMarkerGeometry(page, 'desktop same-side');
      ok(markers.items.length === 3 && new Set(markers.items.map((x) => x.id)).size === 3, 'three same-direction players all get distinct non-overlapping markers', markers.items.map((x) => [x.id, x.cx, x.cy]));
      const nearest = markers.items.find((x) => x.id === 'p2');
      ok(
        nearest &&
          Math.abs(nearest.cx - (1280 - 22 - 6)) < 0.6 &&
          nearest.cy > 450 &&
          nearest.cy < 570 &&
          nearest.angle > 90 &&
          nearest.angle < 105,
        'nearest same-side player takes the ideal right-edge slot for its oblique-camera direction',
        nearest,
      );
      await sleep(60);
      await screenshot(page, 'desktop-same-side.png');

      // DOM reuse + no per-frame layout measurement while the marker stays live.
      const reuse = await page.evaluate(async () => {
        const cfg = window.__nearbyHarness.config;
        const container = document.getElementById('nearby-markers');
        const beforeEls = [...container.children];
        let added = 0;
        let removed = 0;
        const observer = new MutationObserver((list) => {
          for (const m of list) {
            added += m.addedNodes.length;
            removed += m.removedNodes.length;
          }
        });
        observer.observe(container, { childList: true });
        const origRect = Element.prototype.getBoundingClientRect;
        let rectCalls = 0;
        let counting = true;
        Element.prototype.getBoundingClientRect = function (...args) {
          if (counting) rectCalls += 1;
          return origRect.apply(this, args);
        };
        const waitFrames = (n) =>
          new Promise((resolve) => {
            let left = n;
            const step = () => {
              left -= 1;
              if (left <= 0) resolve(true);
              else requestAnimationFrame(step);
            };
            requestAnimationFrame(step);
          });
        // Slightly move the opponents over 12 frames: marker transforms update, DOM stays reused, no layout reads.
        const base = JSON.parse(JSON.stringify(cfg));
        for (let i = 0; i < 12; i++) {
          const next = JSON.parse(JSON.stringify(base));
          for (const s of next.seats) {
            if (s.id === 'p2') { s.x += 0.06 * i; s.z -= 0.02 * i; }
            if (s.id === 'p3') { s.x += 0.04 * i; s.z += 0.01 * i; }
            if (s.id === 'p4') { s.x += 0.05 * i; s.z += 0.02 * i; }
          }
          window.__nearbyHarness.set(next);
          await waitFrames(1);
        }
        await waitFrames(2);
        counting = false;
        Element.prototype.getBoundingClientRect = origRect;
        observer.disconnect();
        const afterEls = [...container.children];
        return {
          beforeCount: beforeEls.length,
          afterCount: afterEls.length,
          sameElements: beforeEls.length === afterEls.length && beforeEls.every((el, i) => el === afterEls[i]),
          added,
          removed,
          rectCalls,
          markerCount: container.querySelectorAll('.nearby-marker').length,
        };
      });
      ok(reuse.beforeCount === 3 && reuse.afterCount === 3 && reuse.sameElements && reuse.added === 0 && reuse.removed === 0, 'live marker DOM elements are reused across frames without childList rebuilds', reuse);
      ok(reuse.rectCalls === 0, 'steady-state marker updates perform zero getBoundingClientRect/layout measurements', reuse);
    }

    console.log('\n[U5] desktop: pause / reconnect / spectator / self-death / round switch / result / exit / single-player cleanup');
    {
      const baseCfg = makeCfg([posSeat('p2', 1, 22, 0)]);
      await setCfg(page, baseCfg);
      ok((await readMarkers(page)).items.length === 1, 'lifecycle baseline marker visible');

      // Pause via the real HUD button.
      await page.click('#btn-pause');
      await settleFrames(page, 3);
      let hud = await readHud(page);
      let m = await readMarkers(page);
      ok(hud.onlinePauseClass.includes('is-hidden') === false && m.items.length === 0 && m.childCount === 0, 'online pause clears every marker with no DOM residue', { pause: hud.onlinePauseClass, m: m.childCount });
      await page.click('#btn-online-resume');
      await settleFrames(page, 4);
      m = await readMarkers(page);
      ok(m.items.length === 1 && (await readHud(page)).onlinePauseClass.includes('is-hidden'), 'resuming online play restores markers');

      // Reconnect.
      await setCfg(page, { ...baseCfg, connection: 'reconnecting' });
      m = await readMarkers(page);
      ok(m.items.length === 0 && m.childCount === 0, 'reconnecting clears markers');
      await setCfg(page, baseCfg);
      m = await readMarkers(page);
      ok(m.items.length === 1, 'reconnected play restores markers');

      // Spectator.
      await setCfg(page, { ...baseCfg, spectator: true, avSpectator: true });
      m = await readMarkers(page);
      ok(m.items.length === 0 && m.childCount === 0, 'spectator mode clears markers');
      await setCfg(page, baseCfg);
      m = await readMarkers(page);
      ok(m.items.length === 1, 'returning from spectator restores markers');

      // Self death / respawn.
      await setCfg(page, makeCfg([posSeat('p2', 1, 22, 0)], { selfAlive: false }));
      m = await readMarkers(page);
      ok(m.items.length === 0 && m.childCount === 0, 'self death clears markers');
      await setCfg(page, baseCfg);
      m = await readMarkers(page);
      ok(m.items.length === 1, 'self respawn restores markers');

      // Round switch: new match id + swapped self identity (p2 is local now, p1 is remote).
      const round2 = {
        ...makeCfg([posSeat('p1', 1, 22, 0), posSeat('p3', 2, -22, 0)], { roundId: 'nearby-match-2' }),
        selfId: 'p2',
      };
      // Build p2's own local seat explicitly.
      round2.seats = [
        seat('p2', 0, { colorA: '#2fe0b0', x: 0, z: 0, r: 0.92 }),
        seat('p1', 1, { colorA: '#ff3d9a', ...at(22, 0) }),
        seat('p3', 2, { colorA: '#9a6bff', ...at(-22, 0) }),
      ];
      await setCfg(page, round2, 5);
      m = await readMarkers(page);
      ok(m.items.length === 2 && m.items.every((x) => x.id !== 'p2') && m.items.map((x) => x.id).sort().join(',') === 'p1,p3', 'round switch / new self identity replaces old markers with no stale self marker', m.items.map((x) => x.id));

      // Authoritative end/result.
      await setCfg(page, { ...baseCfg, phase: 'ended' }, 5);
      m = await readMarkers(page);
      hud = await readHud(page);
      ok(m.items.length === 0 && m.childCount === 0, 'ended/result frame clears markers');

      // Reactivate a fresh match for exit test.
      await setCfg(page, { ...baseCfg, roundId: 'nearby-match-3' }, 5);
      m = await readMarkers(page);
      ok(m.items.length === 1, 'fresh match after result shows marker (state reset)');
      await page.click('#btn-pause');
      await settleFrames(page, 2);
      await page.click('#btn-online-leave');
      await settleFrames(page, 5);
      m = await readMarkers(page);
      ok(m.items.length === 0 && m.childCount === 0, 'leaving online match clears markers without residue', m);
      // Single-player gameplay never shows nearby markers.
      await page.evaluate(() => {
        window.__game.lobby.hide();
        window.__game.startRound('race');
      });
      await settleFrames(page, 8);
      m = await readMarkers(page);
      const sp = await page.evaluate(() => ({ phase: window.__game.appPhase, hudHidden: document.getElementById('hud').classList.contains('is-hidden') }));
      ok(sp.phase === 'playing' && m.items.length === 0 && m.childCount === 0, 'single-player gameplay keeps nearby marker container empty', { sp, m: m.childCount });
      ok(errors.length === 0, 'no page/console errors on desktop flow', errors.slice(0, 5));
    }

    await context.close();
  }

  // =========================================================================
  // Phone portrait
  // =========================================================================
  console.log('\n[U6] phone portrait: compact markers, up-diagonal directions, real HUD geometry, powerup layout refresh, joystick avoidance');
  {
    const { context, page, errors } = await openPage({ width: 390, height: 844 });

    // Targets around the phone portrait: right/left/bottom plus upper-diagonal (real offscreen directions).
    await setCfg(page, makeCfg([
      posSeat('p2', 1, 22, 0),
      posSeat('p3', 2, -22, 0),
      posSeat('p4', 3, 0, -21),
      posSeat('p5', 4, 16, 16),
      posSeat('p6', 5, -16, 16),
    ]));
    const portrait = await checkMarkerGeometry(page, 'portrait', { expectCompact: true });
    ok(portrait.markers.items.length === 5, 'portrait: five nearby offscreen players all get compact markers', portrait.markers.items.map((x) => [x.id, x.cx, x.cy, x.angle]));
    ok(portrait.hud.leaderboard && portrait.hud.onlineChip && portrait.hud.onlineChip.top >= portrait.hud.leaderboard.bottom - 1, 'portrait: real right-column ranking mini + latency chip are visible and measured', { lb: portrait.hud.leaderboard, chip: portrait.hud.onlineChip });
    const upLike = portrait.markers.items.filter((x) => x.angle < 80 || x.angle > 280);
    ok(upLike.length >= 2, 'portrait: upper-diagonal offscreen targets point upward-ish (oblique camera projection)', portrait.markers.items.map((x) => [x.id, x.angle]));
    await sleep(80);
    await screenshot(page, 'portrait-four-directions.png');

    // Real HUD size change refresh: powerup chip appears at bottom center (height 0 → chip height).
    const powerRectOf = () =>
      page.evaluate(() => {
        const el = document.getElementById('powerups');
        const r = el.getBoundingClientRect();
        return { height: r.height, rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom }, chips: el.querySelectorAll('.powerup-chip').length };
      });
    const powerBefore = await powerRectOf();
    await setCfg(page, makeCfg([posSeat('p2', 1, 22, 0), posSeat('p7', 6, 0, -21)], { doubleUntil: 50 }));
    await settleFrames(page, 4);
    // Immediate check while chipIn animation is still running: layout boxes must already
    // use the settled (untransformed) chip geometry, not the animating scale/translate rect.
    const hudWithPower = await readHud(page);
    const mWithPower = await readMarkers(page);
    const powerAfter = await powerRectOf();
    ok(powerAfter.chips === 1 && powerAfter.height > powerBefore.height + 1, 'portrait: real powerup chip grows #powerups geometry', { before: powerBefore, after: powerAfter });
    ok(hudWithPower.rects.some((r) => r.selector === '.powerup-chip'), 'portrait: actual powerup chip box is now a measured HUD obstacle', hudWithPower.rects.map((r) => r.selector));
    ok(mWithPower.items.length >= 1, 'portrait: markers remain active after HUD layout change');
    for (const item of mWithPower.items) {
      for (const hre of hudWithPower.rects) ok(!overlap(item, hre, 0.5), 'portrait: marker avoids dynamically grown HUD after size change', { item, hud: hre });
    }
    await screenshot(page, 'portrait-powerup-hud.png');

    // Joystick avoidance: place joy-base right on the marker's current left-edge position and verify it moves away.
    const leftMarker = mWithPower.items.find((x) => x.id === 'p2') || mWithPower.items[0];
    ok(Boolean(leftMarker), 'portrait: have a visible marker to test joystick avoidance');
    await page.evaluate(
      ({ cx, cy }) => {
        window.__game.ui.setJoystick({ active: true, pointerType: 'touch', startX: cx, startY: cy, knobX: cx, knobY: cy });
      },
      { cx: leftMarker.cx, cy: leftMarker.cy },
    );
    await settleFrames(page, 4);
    const joy = await checkMarkerGeometry(page, 'portrait joystick');
    ok(joy.hud.joyRect && joy.hud.joyRect.right - joy.hud.joyRect.left > 100, 'portrait: joystick base is visible with real geometry', joy.hud.joyRect);
    await sleep(80);
    await screenshot(page, 'portrait-joystick-hud.png');
    await page.evaluate(() => window.__game.ui.hideJoystick());
    await settleFrames(page, 4);

    // Narrow-screen centered toast avoidance against real DOM visual ranges.
    // #toast uses left:50% + persistent translateX(-50%); animation scale/translate must be ignored.
    const markerHalf = 18;
    const markerEdgeGap = 4;
    await setCfg(page, makeCfg([]));
    await page.evaluate(() => window.__game.ui.hideToast());
    await settleFrames(page, 4);
    const toastViewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));

    const wideToastText = '金箱落地 · 先到先得 · 双倍积分最后冲刺';
    await page.evaluate((text) => window.__game.ui.toast(text, 'gold', 9000), wideToastText);
    await sleep(420);
    await settleFrames(page, 3);
    const wideToast = await readToastVisual(page);
    ok(wideToast && wideToast.display !== 'none' && wideToast.width > 300, 'narrow portrait: wide real #toast is visible with broad visual range', wideToast);
    ok(Math.abs(wideToast.centerX - toastViewport.width / 2) < 1, 'narrow portrait: wide #toast visual box is centered on the real viewport', wideToast);
    const wideLeftPoint = {
      x: markerHalf + markerEdgeGap,
      y: Math.min(toastViewport.height - markerHalf - markerEdgeGap, Math.max(markerHalf + markerEdgeGap, wideToast.centerY)),
    };
    ok(
      wideLeftPoint.x > wideToast.rect.left + 0.5 &&
        wideLeftPoint.x < wideToast.rect.right - 0.5 &&
        wideLeftPoint.y > wideToast.rect.top + 0.5 &&
        wideLeftPoint.y < wideToast.rect.bottom - 0.5,
      'narrow portrait: derived left-edge marker point lies inside the real wide toast visual box',
      { point: wideLeftPoint, toast: wideToast.rect },
    );
    const wideDir = await deriveTargetForScreenPoint(page, wideLeftPoint.x, wideLeftPoint.y);
    ok(wideDir && wideDir.angleErrorRad < 0.002, 'narrow portrait: derived offscreen target aims at the wide toast left edge', wideDir);
    await setCfg(page, makeCfg([seat('p2', 1, { x: wideDir.target.x, z: wideDir.target.z })]));
    await settleFrames(page, 4);
    const wideShown = await checkMarkerGeometry(page, 'narrow portrait wide toast');
    ok(wideShown.markers.items.length === 1 && wideShown.markers.items[0].id === 'p2', 'narrow portrait: wide toast state keeps one nearby marker');
    const wideToastLive = await readToastVisual(page);
    const wideMarker = wideShown.markers.items[0];
    ok(!overlap(wideMarker, wideToastLive.rect, 0.5), 'narrow portrait: left-edge arrow avoids the real wide #toast visual range', { marker: wideMarker, toast: wideToastLive.rect });
    ok(
      Math.hypot(wideMarker.cx - wideLeftPoint.x, wideMarker.cy - wideLeftPoint.y) > 20,
      'narrow portrait: wide centered toast pushes the left-edge marker along the perimeter (threshold preserved)',
      { marker: wideMarker, ideal: wideLeftPoint },
    );
    await sleep(60);
    await screenshot(page, 'portrait-wide-toast.png');

    // Hide recovery: marker returns to the derived ideal point inside the former toast range.
    await page.evaluate(() => window.__game.ui.hideToast());
    await settleFrames(page, 4);
    const wideHidden = await readMarkers(page);
    ok(
      wideHidden.items.length === 1 &&
        Math.abs(wideHidden.items[0].cx - wideLeftPoint.x) < 1 &&
        Math.abs(wideHidden.items[0].cy - wideLeftPoint.y) < 1.5 &&
        overlap(wideHidden.items[0], wideToast.rect, 0.5),
      'narrow portrait: hiding wide toast returns the left-edge marker to its ideal point inside the former toast range',
      { marker: wideHidden.items[0], ideal: wideLeftPoint, formerToast: wideToast.rect },
    );
    const hiddenToastVisual = await readToastVisual(page);
    ok(hiddenToastVisual.display === 'none', 'narrow portrait: hidden toast is absent from the real HUD visual range', hiddenToastVisual);

    // Re-show restarts toastIn: settled centered box must apply immediately while scale animation runs.
    await page.evaluate((text) => window.__game.ui.toast(text, 'gold', 9000), wideToastText);
    await settleFrames(page, 2);
    const animToast = await readToastVisual(page);
    const animMarkers = await readMarkers(page);
    ok(
      animToast.animations > 0 || animToast.animationName.includes('toastIn') || Math.abs(animToast.width - wideToast.width) > 1,
      'narrow portrait: toastIn animation is active for the mid-animation check',
      animToast,
    );
    ok(
      animMarkers.items.length === 1 &&
        !overlap(animMarkers.items[0], wideToast.rect, 0.5) &&
        Math.hypot(animMarkers.items[0].cx - wideLeftPoint.x, animMarkers.items[0].cy - wideLeftPoint.y) > 20,
      'narrow portrait: mid toastIn scale animation still avoids the settled real wide toast box',
      { marker: animMarkers.items[0], settledToast: wideToast.rect, animToast },
    );
    await page.evaluate(() => window.__game.ui.hideToast());
    await settleFrames(page, 4);

    // Short centered toast: real visual box is far from the right edge, so the right-edge marker
    // must not be falsely displaced (an uncentered offsetLeft-only box would span center..center+width).
    const shortToastText = '金箱落地 · 先到先得';
    await page.evaluate((text) => window.__game.ui.toast(text, 'gold', 9000), shortToastText);
    await sleep(420);
    await settleFrames(page, 3);
    const shortToast = await readToastVisual(page);
    ok(shortToast && shortToast.display !== 'none' && shortToast.width > 150 && shortToast.width < 300, 'narrow portrait: short real #toast has compact visual range', shortToast);
    ok(Math.abs(shortToast.centerX - toastViewport.width / 2) < 1, 'narrow portrait: short #toast visual box is centered on the real viewport', shortToast);
    const shortRightPoint = {
      x: toastViewport.width - markerHalf - markerEdgeGap,
      y: Math.min(toastViewport.height - markerHalf - markerEdgeGap, Math.max(markerHalf + markerEdgeGap, shortToast.centerY)),
    };
    ok(
      shortToast.rect.right + markerHalf + markerEdgeGap < shortRightPoint.x &&
        shortToast.centerX + shortToast.width > shortRightPoint.x,
      'narrow portrait: short toast real right edge clears the right marker while an uncentered offsetLeft box would have covered it',
      { toast: shortToast.rect, rightPoint: shortRightPoint },
    );
    const shortDir = await deriveTargetForScreenPoint(page, shortRightPoint.x, shortRightPoint.y);
    ok(shortDir && shortDir.angleErrorRad < 0.002, 'narrow portrait: derived offscreen target aims at the short toast right edge', shortDir);
    await setCfg(page, makeCfg([seat('p2', 1, { x: shortDir.target.x, z: shortDir.target.z })]));
    await settleFrames(page, 4);
    const shortShown = await checkMarkerGeometry(page, 'narrow portrait short toast');
    const shortToastLive = await readToastVisual(page);
    const shortMarker = shortShown.markers.items[0];
    ok(
      shortShown.markers.items.length === 1 &&
        Math.abs(shortMarker.cx - shortRightPoint.x) < 1 &&
        Math.abs(shortMarker.cy - shortRightPoint.y) < 1.5,
      'narrow portrait: right-edge marker is not falsely displaced by the short centered toast',
      { marker: shortMarker, ideal: shortRightPoint, toast: shortToastLive.rect },
    );
    ok(!overlap(shortMarker, shortToastLive.rect, 0.5), 'narrow portrait: short toast marker does not overlap the real toast visual range');
    await page.evaluate(() => window.__game.ui.hideToast());
    await settleFrames(page, 4);
    const shortHidden = await readToastVisual(page);
    const shortMarkersAfter = await readMarkers(page);
    ok(
      shortHidden.display === 'none' &&
        shortMarkersAfter.items.length === 1 &&
        Math.abs(shortMarkersAfter.items[0].cx - shortRightPoint.x) < 1 &&
        Math.abs(shortMarkersAfter.items[0].cy - shortRightPoint.y) < 1.5,
      'narrow portrait: hiding short toast leaves the right-edge marker stable at its ideal point',
      { marker: shortMarkersAfter.items[0], ideal: shortRightPoint, toast: shortHidden },
    );

    // Mini-map avoidance against the real MinimapController (#mini-map created by minimap.ts).
    // Never overwrite the controller's inline styles/geometry: use its own is-hidden class and
    // real responsive CSS breakpoint sizes via viewport resize. Derive the target direction from
    // the real minimap rect (its intersection midpoint with the compact safe right edge) instead
    // of hard-coding CSS offsets, so hidden arrows land in the original minimap area.
    await setCfg(page, makeCfg([]));
    await settleFrames(page, 4);
    const realMinimap = await page.evaluate(() => {
      const el = document.getElementById('mini-map');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return {
        className: el.className,
        display: cs.display,
        width: r.width,
        height: r.height,
        rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
      };
    });
    ok(realMinimap && realMinimap.display !== 'none' && realMinimap.width > 90, 'portrait: real MinimapController #mini-map is visible during live online play', realMinimap);
    const minimapDirection = await page.evaluate(async (rect) => {
      const g = window.__game;
      const h = window.__nearbyHarness;
      const { surfaceY } = await import('/src/game/sim/layout.ts');
      const W = window.innerWidth;
      const H = window.innerHeight;
      // Compact marker geometry from nearby.ts (36px box, 4px edge gap).
      const half = 18;
      const edgeGap = 4;
      const safe = { left: half + edgeGap, top: half + edgeGap, right: W - half - edgeGap, bottom: H - half - edgeGap };
      let perimeterPoint = null;
      // Right safe-edge intersection midpoint with the real minimap rect (its right edge region).
      const rx = safe.right;
      if (rx >= rect.left && rx <= rect.right) {
        const y0 = Math.max(rect.top, safe.top);
        const y1 = Math.min(rect.bottom, safe.bottom);
        if (y1 >= y0) perimeterPoint = { x: rx, y: (y0 + y1) / 2 };
      }
      if (!perimeterPoint && safe.bottom >= rect.top && safe.bottom <= rect.bottom) {
        const x0 = Math.max(rect.left, safe.left);
        const x1 = Math.min(rect.right, safe.right);
        if (x1 >= x0) perimeterPoint = { x: (x0 + x1) / 2, y: safe.bottom };
      }
      if (!perimeterPoint) return null;
      const self = h.frame.sim.holes.find((x) => x.isHuman);
      if (!self) return null;
      const selfScreen = g.renderer.worldToScreen(self.x, surfaceY(self.x, self.z) + 0.03, self.z);
      const desiredDx = perimeterPoint.x - selfScreen.x;
      const desiredDy = perimeterPoint.y - selfScreen.y;
      const desiredAngle = Math.atan2(desiredDx, -desiredDy);
      const distance = 22; // inside the ~24 nearby enter range, far enough to be off-screen
      const screenDirError = (tx, tz) => {
        const ts = g.renderer.worldToScreen(tx, surfaceY(tx, tz) + 0.03, tz);
        const dx = ts.x - selfScreen.x;
        const dy = ts.y - selfScreen.y;
        if (Math.hypot(dx, dy) < 0.5) return { err: Infinity, ts };
        let err = Math.abs(Math.atan2(dx, -dy) - desiredAngle);
        if (err > Math.PI) err = 2 * Math.PI - err;
        return { err, ts };
      };
      // Solve the actual world direction whose projected ground centre points from the self
      // screen position through the real minimap's right-edge midpoint (surface height included).
      let best = null;
      const steps = 3600;
      for (let i = 0; i < steps; i++) {
        const phi = (i / steps) * Math.PI * 2;
        const tx = self.x + Math.cos(phi) * distance;
        const tz = self.z + Math.sin(phi) * distance;
        const res = screenDirError(tx, tz);
        if (!best || res.err < best.err) best = { phi, err: res.err, ts: res.ts };
      }
      let lo = best.phi - (Math.PI * 2) / steps;
      let hi = best.phi + (Math.PI * 2) / steps;
      for (let round = 0; round < 18; round++) {
        const m1 = lo + (hi - lo) / 3;
        const m2 = hi - (hi - lo) / 3;
        const e1 = screenDirError(self.x + Math.cos(m1) * distance, self.z + Math.sin(m1) * distance).err;
        const e2 = screenDirError(self.x + Math.cos(m2) * distance, self.z + Math.sin(m2) * distance).err;
        if (e1 <= e2) hi = m2;
        else lo = m1;
      }
      const phi = (lo + hi) / 2;
      const target = { x: self.x + Math.cos(phi) * distance, z: self.z + Math.sin(phi) * distance };
      const finalRes = screenDirError(target.x, target.z);
      return { perimeterPoint, safe, selfScreen, target, distance, targetScreen: finalRes.ts, angleErrorRad: finalRes.err };
    }, realMinimap.rect);
    ok(
      minimapDirection &&
        minimapDirection.perimeterPoint.x >= realMinimap.rect.left &&
        minimapDirection.perimeterPoint.x <= realMinimap.rect.right &&
        minimapDirection.perimeterPoint.y >= realMinimap.rect.top &&
        minimapDirection.perimeterPoint.y <= realMinimap.rect.bottom,
      'portrait: derived target direction uses the real #mini-map right-edge safe-perimeter midpoint',
      minimapDirection,
    );
    await setCfg(page, makeCfg([seat('p2', 1, { x: minimapDirection.target.x, z: minimapDirection.target.z })]));
    await settleFrames(page, 4);
    const visibleMinimap = await checkMarkerGeometry(page, 'portrait real mini-map');
    ok(visibleMinimap.markers.items.length === 1 && visibleMinimap.markers.items[0].id === 'p2', 'portrait: real mini-map state keeps one nearby marker for target');
    const minimapHudRect = visibleMinimap.hud.rects.find((r) => r.selector === '#mini-map');
    ok(Boolean(minimapHudRect), 'portrait: visible #mini-map is included in measured HUD obstacles', visibleMinimap.hud.rects.map((r) => r.selector));
    // Production hidden mechanism: MinimapController.hide() adds the is-hidden class (display:none).
    await page.evaluate(() => document.getElementById('mini-map').classList.add('is-hidden'));
    await settleFrames(page, 4);
    const hiddenMinimap = await readMarkers(page);
    const hiddenHud = await readHud(page);
    const expectedCorner = minimapDirection.perimeterPoint;
    ok(
      hiddenMinimap.items.length === 1 &&
        Math.abs(hiddenMinimap.items[0].cx - expectedCorner.x) < 1 &&
        Math.abs(hiddenMinimap.items[0].cy - expectedCorner.y) < 1.5,
      'portrait: hidden #mini-map no longer blocks the bottom-right edge (marker returns to derived real-minimap perimeter point)',
      { marker: hiddenMinimap.items[0], expected: expectedCorner },
    );
    ok(!hiddenHud.rects.some((r) => r.selector === '#mini-map'), 'portrait: hidden #mini-map is absent from measured HUD obstacles');
    ok(overlap(hiddenMinimap.items[0], realMinimap.rect, 0.5), 'portrait: hidden #mini-map area is usable again by the marker', { marker: hiddenMinimap.items[0], minimap: realMinimap.rect });
    // Re-show via production class removal (no window resize / manual layout invalidation).
    await page.evaluate(() => document.getElementById('mini-map').classList.remove('is-hidden'));
    await settleFrames(page, 4);
    const reshownMinimap = await checkMarkerGeometry(page, 'portrait real mini-map reshown');
    ok(
      reshownMinimap.markers.items.length === 1 &&
        Math.abs(reshownMinimap.markers.items[0].cy - hiddenMinimap.items[0].cy) > 20 &&
        !overlap(reshownMinimap.markers.items[0], realMinimap.rect, 0.5),
      'portrait: re-shown real #mini-map pushes the marker away again',
      { hidden: hiddenMinimap.items[0], shown: reshownMinimap.markers.items[0], minimap: realMinimap.rect },
    );
    await sleep(60);
    await screenshot(page, 'portrait-minimap-hud.png');

    // Resize to landscape phone: compact class persists, layout/HUD obstacles are remeasured for new size.
    await page.setViewportSize({ width: 844, height: 390 });
    await settleFrames(page, 6);
    await setCfg(page, makeCfg([
      posSeat('p2', 1, 12, -19),
      posSeat('p3', 2, -12, -19),
      posSeat('p4', 3, 0, -22),
    ]));
    await settleFrames(page, 4);
    const landscape = await checkMarkerGeometry(page, 'landscape', { expectCompact: true });
    ok(landscape.markers.items.length >= 2, 'landscape: markers render after resize with recalculated geometry', landscape.markers.items.map((x) => [x.id, x.cx, x.cy]));
    ok(landscape.hud.viewport.width === 844 && landscape.hud.viewport.height === 390, 'landscape: viewport actually resized');
    const landscapeMinimap = await page.evaluate(() => {
      const el = document.getElementById('mini-map');
      const r = el.getBoundingClientRect();
      return { display: getComputedStyle(el).display, width: r.width, height: r.height, rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom } };
    });
    ok(
      landscapeMinimap.display !== 'none' &&
        landscapeMinimap.width > 80 &&
        Math.abs(landscapeMinimap.width - realMinimap.width) > 1 &&
        landscape.hud.rects.some((r) => r.selector === '#mini-map'),
      'landscape: real #mini-map switches to its responsive phone-landscape size and is remeasured',
      { portrait: realMinimap, landscape: landscapeMinimap },
    );
    await sleep(80);
    await screenshot(page, 'landscape-hud.png');
    ok(errors.length === 0, 'no page/console errors on portrait/landscape flow', errors.slice(0, 5));

    await context.close();
  }

  console.log(`\nONLINE NEARBY UI PASS — ${passed} checks`);
  console.log(`SCREENSHOTS: ${SHOT_DIR}`);
  if (process.env.NEARBY_SHOT_DIR) {
    // explicit dir supplied: keep it
  }
} catch (err) {
  console.error('\nONLINE NEARBY UI FAIL');
  console.error(err?.stack || err);
  process.exitCode = 1;
} finally {
  await browser.close().catch(() => {});
  await vite.close().catch(() => {});
}
