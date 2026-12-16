// Real-browser integration + layout + lifecycle + performance checks for the global minimap.
// Uses the real game page (real renderer / HUD DOM / CSS / main frame loop / Simulation).
// Online scenarios inject deterministic display frames through the existing OnlineSession
// display surface (window.__game.online is stubbed in-page only; no network / server needed).
// Ephemeral Vite port; screenshots + perf JSON go to a temp directory for review.
// Usage: node tests/minimap.ui.mjs
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SHOT_DIR = process.env.MINIMAP_SHOT_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'minimap-screens-'));
fs.mkdirSync(SHOT_DIR, { recursive: true });

const AZ = 0.72; // CAMERA_AZIMUTH
const R = { x: Math.cos(AZ), z: -Math.sin(AZ) };
const F = { x: -Math.sin(AZ), z: -Math.cos(AZ) };
const atCam = (rx, fz) => ({ x: R.x * rx + F.x * fz, z: R.z * rx + F.z * fz });
const PALETTE = ['#ff3d9a', '#3d9bff', '#2fe0b0', '#ffb020', '#9a6bff', '#ff6b4a', '#8bd94a', '#ff7ac8'];
const V3 = { minX: -78, maxX: 76, minZ: -66, maxZ: 66 };
const LEGACY = { minX: -68, maxX: 76, minZ: -58, maxZ: 58 };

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

const vite = await createServer({
  root: ROOT,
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

async function openPage(viewport, deviceScaleFactor = 1) {
  const context = await browser.newContext({ viewport, deviceScaleFactor });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  await page.goto(URL, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__game?.appPhase === 'menu', null, { timeout: 25000 });
  await page.evaluate(() => document.fonts.ready);
  await sleep(80);
  return { context, page, errors };
}

async function screenshot(page, name) {
  const file = path.join(SHOT_DIR, name);
  await page.screenshot({ path: file });
  console.log(`  📷 ${file}`);
  return file;
}
async function cropMinimap(page, name) {
  const el = await page.$('#mini-map');
  if (!el) return null;
  const file = path.join(SHOT_DIR, name);
  await el.screenshot({ path: file });
  console.log(`  📷 ${file}`);
  return file;
}

const settleFrames = (page, n = 3) =>
  page.evaluate(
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

async function startSingle(page, mode = 'race', seed = 424242, rng = 7) {
  await page.evaluate(({ mode, seed, rng }) => window.__game.debug.startWithSeed(mode, seed, rng), { mode, seed, rng });
  await settleFrames(page, 4);
}

const readStats = (page) => page.evaluate(() => window.__game.minimap.getStats());
const readSnap = (page) => page.evaluate(() => window.__game.minimap.getDebugSnapshot());

async function readGeometry(page) {
  return page.evaluate(() => {
    const mm = document.getElementById('mini-map');
    if (!mm) return { missing: true };
    const r = mm.getBoundingClientRect();
    const cs = getComputedStyle(mm);
    const canvas = mm.querySelector('canvas');
    const cr = canvas ? canvas.getBoundingClientRect() : null;
    const selectors = [
      '.score-card', '.growth-card', '#timer-wrap', '#hud-objective', '#hud-events', '.top-actions', '#leaderboard',
      '#hud-online', '.hud-hint', '.powerup-chip', '#toast', '#respawn-banner', '.nearby-marker',
    ];
    const others = [];
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        const s = getComputedStyle(el);
        if (s.display === 'none' || s.visibility === 'hidden') continue;
        const b = el.getBoundingClientRect();
        if (b.width < 1 || b.height < 1) continue;
        others.push({ selector: sel, left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width, height: b.height });
      }
    }
    const joy = document.getElementById('joy-base');
    if (joy && !document.getElementById('joystick').classList.contains('is-hidden')) {
      const b = joy.getBoundingClientRect();
      others.push({ selector: '#joystick .joy-base', left: b.left, top: b.top, right: b.right, bottom: b.bottom });
    }
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    const corners = [...document.querySelectorAll('*')].filter((el) => el.textContent && el.textContent.trim() && mm.contains(el)).length;
    return {
      missing: false,
      rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
      canvasRect: cr ? { left: cr.left, top: cr.top, width: cr.width, height: cr.height } : null,
      viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
      display: cs.display,
      visibility: cs.visibility,
      pointerEvents: cs.pointerEvents,
      borderRadius: parseFloat(cs.borderTopLeftRadius) || 0,
      backdropFilter: cs.backdropFilter || cs.webkitBackdropFilter || 'none',
      backgroundImage: cs.backgroundImage,
      borderTopColor: cs.borderTopColor,
      boxShadow: cs.boxShadow,
      hiddenClass: mm.classList.contains('is-hidden'),
      parentId: mm.parentElement?.id ?? '',
      ariaHidden: mm.getAttribute('aria-hidden'),
      text: mm.textContent.trim(),
      childCount: mm.childElementCount,
      canvasTag: canvas?.tagName ?? '',
      canvasWidth: canvas?.width ?? 0,
      canvasHeight: canvas?.height ?? 0,
      canvasCssW: canvas?.clientWidth ?? 0,
      hitInMinimap: Boolean(hit && hit.closest && hit.closest('#mini-map')),
      hitTag: hit?.tagName ?? '',
      hitId: hit?.id ?? '',
      hasNonCanvasText: corners > 0,
      overlaps: others.filter((o) => o.left < r.right - 0.5 && o.right > r.left + 0.5 && o.top < r.bottom - 0.5 && o.bottom > r.top + 0.5),
      others,
    };
  });
}

async function readCanvasPixels(page, kind) {
  return page.evaluate((which) => {
    const c = document.querySelector('#mini-map canvas');
    if (!c) return null;
    const ctx = c.getContext('2d');
    const img = ctx.getImageData(0, 0, c.width, c.height).data;
    const w = c.width;
    const h = c.height;
    let warm = 0;
    let nonBlank = 0;
    let alphaSum = 0;
    for (let i = 0; i < img.length; i += 4) {
      const r = img[i], g = img[i + 1], b = img[i + 2], a = img[i + 3];
      if (a > 0) {
        nonBlank += 1;
        alphaSum += a;
      }
      // Strong warm/yellow/orange heat pixels vs the cool dark base.
      if (a > 120 && r > 186 && g > 74 && r - b > 62 && r > g) warm += 1;
    }
    if (which === 'simple') return { warm, nonBlank, alphaSum, width: w, height: h };
    const snap = window.__game.minimap.getDebugSnapshot();
    const dpr = snap.dpr || 1;
    const whiteRing = (marker) => {
      let count = 0;
      let total = 0;
      for (let a = 0; a < 24; a++) {
        const ang = (a / 24) * Math.PI * 2;
        for (let rad = 2; rad <= 10; rad += 0.5) {
          const px = Math.round(marker.x * dpr + Math.cos(ang) * rad * dpr);
          const py = Math.round(marker.y * dpr + Math.sin(ang) * rad * dpr);
          if (px < 0 || py < 0 || px >= w || py >= h) continue;
          const i = (py * w + px) * 4;
          total += 1;
          if (img[i] >= 236 && img[i + 1] >= 232 && img[i + 2] >= 220) count += 1;
        }
      }
      return { count, total };
    };
    const centerColor = (marker) => {
      const px = Math.min(w - 1, Math.max(0, Math.round(marker.x * dpr)));
      const py = Math.min(h - 1, Math.max(0, Math.round(marker.y * dpr)));
      // Average a small 3x3 area around the marker centre.
      let r = 0, g = 0, b = 0, n = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const x = px + dx, y = py + dy;
          if (x < 0 || y < 0 || x >= w || y >= h) continue;
          const i = (y * w + x) * 4;
          r += img[i]; g += img[i + 1]; b += img[i + 2]; n += 1;
        }
      }
      return n ? [Math.round(r / n), Math.round(g / n), Math.round(b / n)] : [0, 0, 0];
    };
    const markers = snap.markers.map((m) => ({
      id: m.id, role: m.role, color: m.color,
      white: whiteRing(m),
      center: centerColor(m),
      x: +(m.x * dpr).toFixed(1), y: +(m.y * dpr).toFixed(1),
    }));
    return { warm, nonBlank, alphaSum, width: w, height: h, markers, dpr };
  }, kind ?? 'simple');
}

// Counts bright warm heat pixels in the rendered minimap canvas around projected gold-crate positions.
// Proves the actual heat layer (not only audit counters) reflects the landed crates.
async function warmNearGold(page, ids) {
  return page.evaluate((ids) => {
    const canvas = document.querySelector('#mini-map canvas');
    if (!canvas) return { exists: false };
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    const img = ctx.getImageData(0, 0, w, h).data;
    const snap = window.__game.minimap.getDebugSnapshot();
    const p = snap.projection;
    const dpr = snap.dpr || 1;
    const L = window.__game.sim.layout;
    const rad = Math.max(5, 6.5 * dpr);
    const out = {};
    for (const id of ids) {
      const d = L.entityMap[id];
      if (!d) {
        out[id] = { missing: true };
        continue;
      }
      const cx = (p.ox + p.ax * d.x + p.bx * d.z) * dpr;
      const cy = (p.oy + p.ay * d.x + p.by * d.z) * dpr;
      let warm = 0;
      let total = 0;
      const x0 = Math.max(0, Math.floor(cx - rad));
      const x1 = Math.min(w - 1, Math.ceil(cx + rad));
      const y0 = Math.max(0, Math.floor(cy - rad));
      const y1 = Math.min(h - 1, Math.ceil(cy + rad));
      for (let py = y0; py <= y1; py++) {
        for (let px = x0; px <= x1; px++) {
          const i = (py * w + px) * 4;
          const r = img[i], g = img[i + 1], b = img[i + 2], a = img[i + 3];
          total += 1;
          if (a > 120 && r > 186 && g > 74 && r - b > 62 && r > g) warm += 1;
        }
      }
      out[id] = { warm, total, cx: +cx.toFixed(1), cy: +cy.toFixed(1) };
    }
    return out;
  }, ids);
}

async function installOnlineHarness(page) {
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
      bounds: { minX: -78, maxX: 76, minZ: -66, maxZ: 66 },
      entities: L.entities,
      pickups: L.pickups,
      routes: Object.values(L.routes),
      respawnPoints: [],
      initialSpawns: [],
      goldSpawns: L.goldIds.map((id) => {
        const d = L.entityMap[id];
        return { id, x: d.x, z: d.z, rotY: d.rotY };
      }),
      blockThemes: L.blockThemes,
    };

    const h = { active: false, left: false, config: null, frame: null, av: null, view: null, layout };
    window.__mmOnline = h;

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
      doubleUntil: 0,
      level: 1,
      eaten: 0,
    });

    h.set = (cfg) => {
      h.config = cfg;
      const bounds = cfg.bounds ?? { minX: -78, maxX: 76, minZ: -66, maxZ: 66 };
      layout.bounds.minX = bounds.minX;
      layout.bounds.maxX = bounds.maxX;
      layout.bounds.minZ = bounds.minZ;
      layout.bounds.maxZ = bounds.maxZ;
      const seatsCfg = cfg.seats;
      const selfSeat = seatsCfg.find((s) => s.id === cfg.selfId) ?? seatsCfg[0];
      const others = seatsCfg.filter((s) => s !== selfSeat);
      const simBase = g.sim.state;
      // Fresh entity state from the real layout; active defaults mirror makeRound.
      const entities = {};
      for (const def of L.entities) {
        const base = simBase.entities[def.id];
        entities[def.id] = base
          ? { ...base, active: base.active }
          : { id: def.id, active: def.kind !== 'gold' && def.kind !== 'cargo' && def.kind !== 'drop', x: def.x, z: def.z, rotY: def.rotY, respawnAt: 0, grabbed: false, bumpAt: 0 };
      }
      for (const kind of cfg.activateKinds ?? []) {
        for (const def of L.entities) if (def.kind === kind) entities[def.id].active = true;
      }
      for (const kind of cfg.deactivateKinds ?? []) {
        for (const def of L.entities) if (def.kind === kind) entities[def.id].active = false;
      }
      for (const id of cfg.deactivateIds ?? []) if (entities[id]) entities[id].active = false;
      for (const id of cfg.activateIds ?? []) if (entities[id]) entities[id].active = true;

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
        lateWarned: Boolean(cfg.lateWarned ?? cfg.goldPreview),
        lateSpawned: Boolean(cfg.lateSpawned),
        result: null,
        holes: [makeStateHole(selfSeat, true), ...others.map((s) => makeStateHole(s, false))],
        entities,
      };
      const frameSeats = seatsCfg.map((s, i) => ({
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
      const takeoverSet = new Set(cfg.aiTakeoverIds ?? []);
      seatsCfg.forEach((s, i) => {
        avHoles[s.id] = {
          id: s.id,
          seat: i,
          name: s.id,
          isHuman: s.isHuman !== false,
          aiControlled: Boolean(takeoverSet.has(s.id) || s.aiControlled),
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
      const av = {
        protocolVersion: 1,
        roomId: 'MMROOM',
        matchId: cfg.roundId,
        tick: 10,
        phase: cfg.phase === 'ended' ? 'ended' : 'playing',
        you: { playerId: cfg.selfId, reconnectToken: 'test', hostId: cfg.selfId, spectator: Boolean(cfg.avSpectator), lastProcessedSeq: 0 },
        seats: frameSeats,
        layout,
        holes: avHoles,
        entities: {},
        pickups: {},
        goldPreview: cfg.goldPreview ? L.goldIds.map((id) => ({ id, x: L.entityMap[id].x, z: L.entityMap[id].z })) : null,
        goldActive: Boolean(cfg.lateSpawned),
        acks: {},
        lastEventId: 0,
        result: null,
      };
      const view = {
        phase: cfg.viewPhase ?? 'playing',
        connection: cfg.connection ?? 'connected',
        room: { code: 'MMROOM' },
        result: null,
      };
      h.av = av;
      h.view = view;
      h.frame = {
        roundId: cfg.roundId,
        tick: 10,
        phase: cfg.phase === 'ended' ? 'ended' : 'playing',
        sim,
        selfHoleId: cfg.selfId,
        selfSeat: 0,
        seats: frameSeats,
        map: { bounds: { ...bounds } },
        events: [],
        netEvents: [],
        result: null,
        spectator: Boolean(cfg.spectator),
        goldActive: Boolean(cfg.lateSpawned),
        goldPreview: cfg.goldPreview ? L.goldIds.map((id) => ({ id, x: L.entityMap[id].x, z: L.entityMap[id].z })) : null,
        rttMs: 42,
        prediction: { pendingCount: 0 },
        remoteHoldingMs: 0,
        interpDelayMs: 100,
      };
      h.active = true;
      return true;
    };
    h.setActive = (active) => {
      h.active = active;
    };
    online.sampleDisplay = () => (h.active ? h.frame : null);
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

function seat(id, index, opts = {}) {
  return {
    id,
    colorA: opts.colorA ?? PALETTE[index % PALETTE.length],
    colorB: '#ffffff',
    isHuman: opts.isHuman ?? true,
    isAiFill: opts.isAiFill ?? false,
    aiControlled: opts.aiControlled ?? false,
    alive: opts.alive ?? true,
    x: opts.x ?? 0,
    z: opts.z ?? 0,
    r: opts.r ?? 2.2,
  };
}
function eightPlayerCfg(over = {}) {
  return {
    roundId: over.roundId ?? 'mm-match-1',
    selfId: 'p1',
    phase: over.phase ?? 'playing',
    connection: over.connection ?? 'connected',
    spectator: over.spectator ?? false,
    avSpectator: over.avSpectator ?? false,
    bounds: over.bounds ?? V3,
    goldPreview: over.goldPreview ?? false,
    lateSpawned: over.lateSpawned ?? false,
    activateKinds: over.activateKinds,
    deactivateIds: over.deactivateIds,
    activateIds: over.activateIds,
    aiTakeoverIds: over.aiTakeoverIds,
    seats: over.seats ?? [
      seat('p1', 0, { colorA: '#ff3d9a', x: 0, z: 0, r: over.selfR ?? 2.2, alive: over.selfAlive ?? true }),
      seat('p2', 1, { colorA: '#3d9bff', x: atCam(22, 0).x, z: atCam(22, 0).z, r: 2.0 }),
      seat('p3', 2, { colorA: '#2fe0b0', x: -28, z: 22, r: 1.8 }),
      seat('p4', 3, { colorA: '#ffb020', x: 24, z: -14, r: 2.4 }),
      seat('p5', 4, { colorA: '#9a6bff', x: -12, z: -26, r: 1.2 }),
      seat('p6', 5, { colorA: '#ff6b4a', x: 8, z: 20, r: 1.5, isHuman: false, isAiFill: true }),
      seat('p7', 6, { colorA: '#8bd94a', x: -24, z: -8, r: 1.0, isHuman: false }),
      seat('p8', 7, { colorA: '#ff7ac8', x: 16, z: 8, r: 1.6, aiControlled: true }),
    ],
    ...over,
  };
}

try {
  // =========================================================================
  // SUITE A — desktop single-player: geometry, direction, heat, lifecycle
  // =========================================================================
  console.log('\n[A1] desktop single-player: DOM/CSS shell, real layout, HUD clearance, roles');
  let desktopPerf = null;
  let mobilePerf = null;
  {
    const { context, page, errors } = await openPage({ width: 1280, height: 800 }, 1);
    const boot = await readGeometry(page);
    const bootStats = await readStats(page);
    ok(!boot.missing && boot.parentId === 'hud' && boot.canvasTag === 'CANVAS', '#mini-map is programmatically inside #hud with a single canvas', { parentId: boot.parentId, canvas: boot.canvasTag });
    ok(boot.hiddenClass && bootStats.visible === false && bootStats.updateCalls === 0, 'menu: minimap exists hidden and performs zero work before a round starts', { hidden: boot.hiddenClass, updates: bootStats.updateCalls });
    ok(boot.text === '' && !boot.hasNonCanvasText && boot.ariaHidden === 'true' && boot.childCount === 1, 'no explanatory text/legend; only one canvas child, aria-hidden', { text: boot.text, childCount: boot.childCount });
    ok(boot.pointerEvents === 'none', 'container has pointer-events: none (never blocks HUD / touch input)', boot.pointerEvents);

    await startSingle(page, 'race', 424242, 7);
    await sleep(340);
    const geo = await readGeometry(page);
    const stats = await readStats(page);
    const snap = await readSnap(page);
    ok(geo.display !== 'none' && !geo.hiddenClass && stats.visible, 'single-player race: minimap becomes visible on first live frame');
    ok(geo.rect.left >= 0 && geo.rect.top >= 0 && geo.rect.right <= geo.viewport.width && geo.rect.bottom <= geo.viewport.height, 'desktop: minimap stays inside viewport', geo.rect);
    ok(geo.overlaps.length === 0, 'desktop: minimap overlaps no existing HUD element', geo.overlaps);
    ok(geo.pointerEvents === 'none' && !geo.hitInMinimap, 'hit-testing at the minimap center passes through (pointer-events none)', { hit: geo.hitTag, id: geo.hitId });
    ok(geo.borderRadius >= 12, 'rounded dark panel', { radius: geo.borderRadius });
    ok(geo.backdropFilter === 'none', 'no backdrop-filter / prefixed blur on the minimap panel (cheap HUD compositing)', geo.backdropFilter);
    ok(geo.backgroundImage.includes('linear-gradient') && geo.backgroundImage.includes('rgba'), 'semi-transparent dark gradient background', geo.backgroundImage);
    ok(geo.canvasWidth === Math.round(geo.canvasCssW * 1) && geo.canvasHeight === geo.canvasWidth, 'canvas backing store matches CSS size × capped DPR (desktop DPR 1)', { cw: geo.canvasWidth, css: geo.canvasCssW });
    ok(snap.bounds.minX === -78 && snap.bounds.maxX === 76 && snap.bounds.minZ === -66 && snap.bounds.maxZ === 66, 'reads live v3 PLAY_BOUNDS [-78,76]×[-66,66]', snap.bounds);
    ok(snap.projection && snap.projection.azimuth === AZ, 'projection uses real camera azimuth 0.72', snap.projection?.azimuth);
    // All four bounds corners stay inside the padded canvas.
    const proj = snap.projection;
    for (const [x, z] of [[-78, -66], [-78, 66], [76, -66], [76, 66]]) {
      const px = proj.ox + proj.ax * x + proj.bx * z;
      const py = proj.oy + proj.ay * x + proj.by * z;
      ok(px >= proj.pad - 0.02 && px <= proj.size - proj.pad + 0.02 && py >= proj.pad - 0.02 && py <= proj.size - proj.pad + 0.02, `map corner (${x},${z}) fits inside the panel`, { px, py, pad: proj.pad });
    }
    ok(snap.markerRoles.self === 1 && snap.markerRoles.human === 0 && snap.markerRoles.ai === 3 && snap.markers.length === 4, 'single-player roles: 1 self + 3 low-key AI, no remote humans', snap.markerRoles);
    ok(stats.heatResourceCount > 100 && stats.auditCounted === stats.heatResourceCount && stats.auditDormant >= 9 && stats.auditOversize > 0 && stats.auditInactive > 0, 'heat audit filters dormant late drops/gold, oversized and inactive entities', { counted: stats.auditCounted, dormant: stats.auditDormant, oversize: stats.auditOversize, inactive: stats.auditInactive });
    ok(stats.baseBuilds === 1 && stats.cols === 56 && stats.rows === 48 && stats.heatCells > 0 && stats.heatMax > 0, 'base map pre-rendered once; 56×48 reusable heat grid populated', { baseBuilds: stats.baseBuilds, cols: stats.cols, rows: stats.rows, cells: stats.heatCells });
    const px0 = await readCanvasPixels(page);
    ok(px0.warm > 50 && px0.nonBlank === px0.width * px0.height, 'heat layer paints a meaningful number of bright warm pixels over the base', { warm: px0.warm, total: px0.width * px0.height });
    await screenshot(page, 'desktop-single.png');
    await cropMinimap(page, 'desktop-minimap.png');

    console.log('\n[A2] WASD + camera orientation agreement (real keyboard + real renderer camera)');
    {
      const cam = await page.evaluate(() => window.__game.renderer.getCameraInfo());
      const dx = cam.x - cam.focusX;
      const dz = cam.z - cam.focusZ;
      const len = Math.hypot(dx, dz);
      const camForwardGround = { x: -dx / len, z: -dz / len }; // up on screen
      const camRight = { x: camForwardGround.z * -1, z: camForwardGround.x }; // (cos az, -sin az)
      const camUp = { x: -Math.sin(AZ), z: -Math.cos(AZ) };
      // Camera right should match the known azimuth-derived right axis.
      const cr = { x: Math.cos(AZ), z: -Math.sin(AZ) };
      ok(Math.abs(camRight.x - cr.x) < 1e-3 && Math.abs(camRight.z - cr.z) < 1e-3, 'real renderer camera right axis matches CAMERA_AZIMUTH ground axes', { camRight, cr });
      ok(Math.hypot(camForwardGround.x - camUp.x, camForwardGround.z - camUp.z) < 1e-3, 'real renderer camera up-on-screen ground axis matches azimuth up vector', { camForwardGround, camUp });

      const keyCases = [
        { key: 'KeyW', label: 'W', axis: 'up' },
        { key: 'KeyS', label: 'S', axis: 'down' },
        { key: 'KeyA', label: 'A', axis: 'left' },
        { key: 'KeyD', label: 'D', axis: 'right' },
      ];
      for (const tc of keyCases) {
        await page.evaluate(() => window.__game.debug.setPlayer(0, 0, 1));
        await sleep(130);
        const before = await page.evaluate(() => {
          const g = window.__game;
          const h = g.sim.state.holes.find((x) => x.isHuman);
          const snap = g.minimap.getDebugSnapshot();
          const self = snap.markers.find((m) => m.role === 'self');
          const ps = g.renderer.worldToScreen(h.x, 0.1, h.z);
          return { x: h.x, z: h.z, mx: self.x, my: self.y, psx: ps.x, psy: ps.y };
        });
        await page.keyboard.down(tc.key);
        await sleep(260);
        await page.keyboard.up(tc.key);
        await sleep(110);
        const after = await page.evaluate(() => {
          const g = window.__game;
          const h = g.sim.state.holes.find((x) => x.isHuman);
          const snap = g.minimap.getDebugSnapshot();
          const self = snap.markers.find((m) => m.role === 'self');
          const ps = g.renderer.worldToScreen(h.x, 0.1, h.z);
          return { x: h.x, z: h.z, mx: self.x, my: self.y, psx: ps.x, psy: ps.y, hand: g.input.sample() };
        });
        const wdx = after.x - before.x;
        const wdz = after.z - before.z;
        const mdx = after.mx - before.mx;
        const mdy = after.my - before.my;
        const sdx = after.psx - before.psx;
        const sdy = after.psy - before.psy;
        ok(Math.hypot(wdx, wdz) > 0.5, `${tc.label}: hole actually moved under real key press`, { wdx, wdz });
        // Map delta must be perpendicular along the expected screen axis.
        if (tc.axis === 'up') ok(mdy < -0.2 && Math.abs(mdx) < Math.abs(mdy) * 0.12, 'W moves the self dot straight up on the minimap', { mdx, mdy });
        if (tc.axis === 'down') ok(mdy > 0.2 && Math.abs(mdx) < Math.abs(mdy) * 0.12, 'S moves the self dot straight down on the minimap', { mdx, mdy });
        if (tc.axis === 'left') ok(mdx < -0.2 && Math.abs(mdy) < Math.abs(mdx) * 0.12, 'A moves the self dot straight left on the minimap', { mdx, mdy });
        if (tc.axis === 'right') ok(mdx > 0.2 && Math.abs(mdy) < Math.abs(mdx) * 0.12, 'D moves the self dot straight right on the minimap', { mdx, mdy });
        // Actual 3D camera projection of the same world displacement around the current camera
        // focus (the camera follows the player, so project a local ground vector instead of the
        // moving hole itself) must point in the same screen direction as the minimap dot.
        const screenVec = await page.evaluate(
          ({ dx, dz }) => {
            const g = window.__game;
            const cam = g.renderer.getCameraInfo();
            const a = g.renderer.worldToScreen(cam.focusX, 0.1, cam.focusZ);
            const b = g.renderer.worldToScreen(cam.focusX + dx, 0.1, cam.focusZ + dz);
            return { x: b.x - a.x, y: b.y - a.y };
          },
          { dx: wdx, dz: wdz },
        );
        ok(Math.hypot(screenVec.x, screenVec.y) > 0.5, `${tc.label}: real 3D camera projects the ground displacement`, screenVec);
        const mapAngle = Math.atan2(mdx, -mdy);
        const screenAngle = Math.atan2(screenVec.x, -screenVec.y);
        let diff = Math.abs(mapAngle - screenAngle);
        if (diff > Math.PI) diff = Math.PI * 2 - diff;
        ok(diff < 0.06, `${tc.label}: minimap direction agrees with real 3D camera screen direction`, { mapDeg: (mapAngle * 180) / Math.PI, screenDeg: (screenAngle * 180) / Math.PI, diffDeg: (diff * 180) / Math.PI, screenVec });
      }
      // Drag direction (screen-relative touch/mouse input) matches too.
      await page.evaluate(() => window.__game.debug.setPlayer(0, 0, 1));
      await sleep(130);
      const dragBefore = await page.evaluate(() => {
        const snap = window.__game.minimap.getDebugSnapshot();
        const self = snap.markers.find((m) => m.role === 'self');
        return { mx: self.x, my: self.y, x: window.__game.sim.state.holes.find((h) => h.isHuman).x };
      });
      await page.mouse.move(640, 420);
      await page.mouse.down();
      await page.mouse.move(720, 420, { steps: 4 });
      await sleep(240);
      await page.mouse.up();
      await sleep(110);
      const dragAfter = await page.evaluate(() => {
        const snap = window.__game.minimap.getDebugSnapshot();
        const self = snap.markers.find((m) => m.role === 'self');
        return { mx: self.x, my: self.y, x: window.__game.sim.state.holes.find((h) => h.isHuman).x, z: window.__game.sim.state.holes.find((h) => h.isHuman).z };
      });
      ok(dragAfter.mx - dragBefore.mx > 0.2 && Math.abs(dragAfter.my - dragBefore.my) < 0.15, 'rightward pointer drag moves the self dot right on the minimap', { dx: dragAfter.mx - dragBefore.mx, dy: dragAfter.my - dragBefore.my });
    }

    console.log('\n[A3] heat changes with real radius growth + swallowed resources; warm pixels & counts');
    {
      await page.evaluate(() => window.__game.debug.setPlayer(0, 0, 0.92));
      await sleep(420);
      const s1 = await readStats(page);
      const p1 = await readCanvasPixels(page);
      await page.evaluate(() => window.__game.debug.setPlayer(0, 0, 2.5));
      await sleep(420);
      const s2 = await readStats(page);
      const p2 = await readCanvasPixels(page);
      await page.evaluate(() => window.__game.debug.setPlayer(0, 0, 5.45));
      await sleep(420);
      const s3 = await readStats(page);
      const p3 = await readCanvasPixels(page);
      ok(s1.heatResourceCount < s2.heatResourceCount && s2.heatResourceCount < s3.heatResourceCount, 'edible heat resource count grows with hole radius', [s1.heatResourceCount, s2.heatResourceCount, s3.heatResourceCount]);
      ok(s1.auditOversize > s2.auditOversize && s2.auditOversize > s3.auditOversize, 'oversized filter shrinks as the hole grows', [s1.auditOversize, s2.auditOversize, s3.auditOversize]);
      ok(s3.auditCounted > s1.auditCounted && s3.auditInactive > 0 && s3.auditDormant >= 9, 'audit totals track filter buckets (late drops still dormant in single race)', { counted: s3.auditCounted, inactive: s3.auditInactive, dormant: s3.auditDormant });
      ok(p3.warm > p1.warm, 'warm heat pixel area increases after radius growth (bright patches more prominent)', { r092: p1.warm, r25: p2.warm, r545: p3.warm });
      ok(s3.heatUpdates > s1.heatUpdates && s3.heatCells !== s1.heatCells, 'heat cache refreshes over time as the edible set changes', { updates: [s1.heatUpdates, s2.heatUpdates, s3.heatUpdates], cells: [s1.heatCells, s2.heatCells, s3.heatCells] });
      await screenshot(page, 'desktop-single-max-radius.png');
      await cropMinimap(page, 'desktop-minimap-max-radius.png');
    }

    console.log('\n[A4] pause/resume: hidden does no work, cached base reused, canvas cleared and restored');
    {
      const beforePause = await readStats(page);
      await page.evaluate(() => window.__game.pauseGame());
      await sleep(120);
      const p0 = await readStats(page);
      const pxPaused = await readCanvasPixels(page);
      await sleep(450);
      const p1 = await readStats(page);
      ok(p0.visible === false && p1.updateCalls === p0.updateCalls && p1.heatUpdates === p0.heatUpdates && p1.framesDrawn === p0.framesDrawn, 'paused: minimap hidden and performs zero updates/draws', { before: p0.updateCalls, after: p1.updateCalls });
      ok(pxPaused.alphaSum === 0, 'paused: canvas cleared (no stale map left behind)', { alphaSum: pxPaused.alphaSum });
      await page.evaluate(() => window.__game.resumeGame());
      await sleep(380);
      const r1 = await readStats(page);
      ok(r1.visible === true && r1.updateCalls > p1.updateCalls && r1.heatUpdates > p1.heatUpdates && r1.framesDrawn > p1.framesDrawn, 'resume: updates and drawing restart immediately');
      ok(r1.baseBuilds === beforePause.baseBuilds, 'resume: base map cache is reused (no rebuild on pause/resume)', { before: beforePause.baseBuilds, after: r1.baseBuilds });
    }

    console.log('\n[A5] dead self hidden (map remains), result cleanup, restart rebuild, home cleanup');
    {
      await page.evaluate(() => {
        const g = window.__game;
        const p = g.sim.state.holes.find((h) => h.isHuman);
        p.alive = false;
        p.respawnAt = 0;
      });
      await sleep(170);
      const deadSnap = await readSnap(page);
      ok(deadSnap.markers.every((m) => m.id !== 'player') && deadSnap.markerRoles.self === 0 && deadSnap.deadHoles >= 1, 'dead self is not drawn as a marker', deadSnap.markerRoles);
      ok(deadSnap.visible && deadSnap.markers.length >= 3, 'other players remain visible while self is dead');
      await page.evaluate(() => {
        const p = window.__game.sim.state.holes.find((h) => h.isHuman);
        p.alive = true;
      });
      await sleep(170);
      const aliveSnap = await readSnap(page);
      ok(aliveSnap.markerRoles.self === 1, 'self marker returns after respawn');

      const beforeEnd = await readStats(page);
      await page.evaluate(() => window.__game.debug.setTimeLeft(0.05));
      await page.waitForFunction(() => window.__game.appPhase === 'result', null, { timeout: 4000 });
      await sleep(120);
      const end0 = await readStats(page);
      const endPx = await readCanvasPixels(page);
      await sleep(350);
      const end1 = await readStats(page);
      ok(end0.visible === false && end1.updateCalls === end0.updateCalls && end1.framesDrawn === end0.framesDrawn, 'result: minimap hidden, updates/draws stop', { visible: end0.visible, calls: end1.updateCalls });
      ok(endPx.alphaSum === 0, 'result: canvas cleared');
      const resultGeo = await readGeometry(page);
      ok(resultGeo.hiddenClass || resultGeo.display === 'none', 'result: container hidden in DOM');

      const oldRound = end1.roundId;
      await page.click('#btn-again');
      await page.waitForFunction(() => window.__game.appPhase === 'playing', null, { timeout: 4000 });
      await sleep(420);
      const restart = await readStats(page);
      const restartSnap = await readSnap(page);
      ok(restart.visible && restart.roundId !== oldRound && restartSnap.roundId === restart.roundId, 'restart/new round: minimap resets and follows the new round id', { oldRound, newRound: restart.roundId });
      ok(restart.baseBuilds === beforeEnd.baseBuilds + 1, 'restart: base map rebuilt exactly once for the new round', { before: beforeEnd.baseBuilds, after: restart.baseBuilds });
      ok(restartSnap.markerRoles.self === 1 && restart.heatResourceCount > 100 && restart.heatHasData, 'restart: players and heat repopulated without stale layer', { roles: restartSnap.markerRoles, resources: restart.heatResourceCount });

      await page.evaluate(() => window.__game.pauseGame());
      await sleep(60);
      await page.click('#btn-pause-home');
      await page.waitForFunction(() => window.__game.appPhase === 'menu', null, { timeout: 3000 });
      await sleep(150);
      const home0 = await readStats(page);
      await sleep(300);
      const home1 = await readStats(page);
      ok(home0.visible === false && home1.updateCalls === home0.updateCalls && home1.framesDrawn === home0.framesDrawn, 'home/menu: minimap cleanup stops all work', { visible: home0.visible, calls: home1.updateCalls });
      const homePx = await readCanvasPixels(page);
      ok(homePx.alphaSum === 0, 'home/menu: canvas cleared');
    }

    console.log('\n[A6] landmark mode single-player: mode switch works, human landmark rule counted at large size');
    {
      await page.evaluate(() => window.__game.debug.startWithSeed('landmark', 13579, 3));
      await settleFrames(page, 4);
      await page.evaluate(() => window.__game.debug.setPlayer(0, 0, 5.45));
      await sleep(420);
      const lm = await readStats(page);
      const snap = await readSnap(page);
      ok(lm.visible && lm.roundId.startsWith('local-') && snap.bounds.maxX === 76, 'landmark round shows minimap with live bounds');
      ok(lm.heatResourceCount > 400 && lm.auditLandmark === 0, 'human self in landmark mode sees landmarks as edible heat when large enough', { counted: lm.heatResourceCount, auditLandmark: lm.auditLandmark });
      await page.evaluate(() => window.__game.debug.setPlayer(0, 0, 0.92));
      await sleep(420);
      const lmSmall = await readStats(page);
      ok(lmSmall.heatResourceCount < lm.heatResourceCount && lmSmall.auditOversize > lm.auditOversize, 'small hole in landmark mode filters oversized landmarks/resources', { small: lmSmall.heatResourceCount, big: lm.heatResourceCount });
      await screenshot(page, 'desktop-landmark.png');
      await page.evaluate(() => window.__game.goHome());
      await sleep(120);
      ok(errors.length === 0, 'desktop single-player flow: no page/console errors', errors.slice(0, 5));
    }

    // Performance sample 1: real single-player desktop run.
    {
      await page.evaluate(() => window.__game.debug.startWithSeed('race', 20261216, 17));
      await settleFrames(page, 6);
      await sleep(700);
      const t0 = Date.now();
      await page.evaluate(() => window.__game.minimap.resetStats());
      await sleep(4200);
      const s = await readStats(page);
      const elapsedMs = Date.now() - t0;
      desktopPerf = {
        viewport: '1280x800@1x',
        elapsedMs,
        updateCalls: s.updateCalls,
        activeUpdates: s.activeUpdates,
        heatUpdates: s.heatUpdates,
        playerUpdates: s.playerUpdates,
        framesDrawn: s.framesDrawn,
        baseBuilds: s.baseBuilds,
        heatHz: +(s.heatUpdates / (elapsedMs / 1000)).toFixed(2),
        playerHz: +(s.playerUpdates / (elapsedMs / 1000)).toFixed(2),
        drawHz: +(s.framesDrawn / (elapsedMs / 1000)).toFixed(2),
        avgUpdateMs: +(s.updateMsTotal / Math.max(1, s.updateCalls)).toFixed(4),
        avgHeatMs: +(s.heatMsTotal / Math.max(1, s.heatUpdates)).toFixed(4),
        avgPlayerMs: +(s.playerMsTotal / Math.max(1, s.playerUpdates)).toFixed(4),
        avgDrawMs: +(s.drawMsTotal / Math.max(1, s.framesDrawn)).toFixed(4),
        baseBuildMs: +s.baseBuildMsTotal.toFixed(3),
        heatResourceCount: s.heatResourceCount,
        heatGrid: `${s.cols}x${s.rows}`,
        matrix: `${s.pixelSize}x${s.pixelSize}px (DPR ${s.dpr})`,
        pctPerFrameAt60fps: +((s.updateMsTotal / elapsedMs) * 100).toFixed(3),
      };
      console.log('  DESKTOP PERF', JSON.stringify(desktopPerf));
      ok(desktopPerf.heatHz >= 2.6 && desktopPerf.heatHz <= 4.1, `desktop perf: heat layer runs ~3-4 Hz (${desktopPerf.heatHz} Hz)`);
      ok(desktopPerf.playerHz >= 10 && desktopPerf.playerHz <= 17.5, `desktop perf: player layer runs ~12-20 Hz (${desktopPerf.playerHz} Hz)`);
      ok(desktopPerf.drawHz <= desktopPerf.playerHz + desktopPerf.heatHz + 1, 'desktop perf: canvas redraws are throttled by player/heat tick (not every RAF)', { drawHz: desktopPerf.drawHz, playerHz: desktopPerf.playerHz, rafHz: +(desktopPerf.updateCalls / (elapsedMs / 1000)).toFixed(1) });
      ok(desktopPerf.baseBuilds === 0, 'desktop perf: no base-map rebuild during steady play', desktopPerf.baseBuilds);
      ok(desktopPerf.avgUpdateMs < 1.5 && desktopPerf.avgHeatMs < 1.5 && desktopPerf.avgDrawMs < 1.5, 'desktop perf: average controller overhead is well under 1.5 ms/frame', { avgUpdateMs: desktopPerf.avgUpdateMs, avgHeatMs: desktopPerf.avgHeatMs, avgDrawMs: desktopPerf.avgDrawMs });
      ok(desktopPerf.pctPerFrameAt60fps < 3, 'desktop perf: total main-thread share < 3%', desktopPerf.pctPerFrameAt60fps);
    }
    await context.close();
  }

  // =========================================================================
  // SUITE B — online friend-room simulation: order, 8 players, filters, lifecycle
  // =========================================================================
  console.log('\n[B1] online: first frame visibility ordering with nearby markers + 8 players');
  let onlineDesktopFiles = [];
  {
    const { context, page, errors } = await openPage({ width: 1280, height: 800 }, 1);
    // Keep the gold fixture reproducible, including the spot at (-13, -26).
    await page.evaluate(() => window.__game.sim.reset('race', 'menu', { mapSeed: 42, rngSeed: 1 }));
    await installOnlineHarness(page);
    // Record the minimap's visibility at the exact moment nearby marker layout runs.
    await page.evaluate(() => {
      const g = window.__game;
      const orig = g.ui.updateNearbyMarkers.bind(g.ui);
      window.__mmNearbyOrder = [];
      g.ui.updateNearbyMarkers = (input) => {
        const mm = document.getElementById('mini-map');
        window.__mmNearbyOrder.push({
          hidden: mm.classList.contains('is-hidden'),
          display: getComputedStyle(mm).display,
          visible: g.minimap.getStats().visible,
        });
        return orig(input);
      };
    });
    const cfg = eightPlayerCfg();
    await page.evaluate((c) => window.__mmOnline.set(c), cfg);
    await settleFrames(page, 4);
    await sleep(160);
    const order = await page.evaluate(() => window.__mmNearbyOrder.slice(0, 3));
    ok(order.length >= 1 && order[0].hidden === false && order[0].display !== 'none' && order[0].visible === true, 'syncOnlineMinimap runs before syncNearbyMarkers: nearby sees the visible minimap on the very first live frame', order);
    const geo = await readGeometry(page);
    const snap = await readSnap(page);
    const stats = await readStats(page);
    ok(geo.display !== 'none' && stats.visible && geo.overlaps.length === 0, 'online live: minimap visible on first frame and clears all HUD/nearby markers', geo.overlaps);
    const nearby = await page.evaluate(() => {
      const el = document.querySelector('.nearby-marker');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const mm = document.getElementById('mini-map').getBoundingClientRect();
      return {
        rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
        mm: { left: mm.left, top: mm.top, right: mm.right, bottom: mm.bottom },
        overlap: r.left < mm.right && r.right > mm.left && r.top < mm.bottom && r.bottom > mm.top,
      };
    });
    ok(!nearby || !nearby.overlap, 'nearby direction marker avoids the #mini-map obstacle box', nearby);
    ok(snap.markerRoles.self === 1 && snap.markerRoles.human === 4 && snap.markerRoles.ai === 3 && snap.markers.length === 8, 'online 8-player room: 1 self + 4 real humans + 3 AI markers', snap.markerRoles);
    ok(snap.bounds.minX === -78 && snap.bounds.maxX === 76 && snap.bounds.minZ === -66 && snap.bounds.maxZ === 66, 'online frame reads real bounds from existing display frame/layout', snap.bounds);
    // Every marker stays inside the panel and all map corners fit.
    const p = snap.projection;
    for (const m of snap.markers) {
      ok(m.x >= p.pad - 0.5 && m.x <= p.size - p.pad + 0.5 && m.y >= p.pad - 0.5 && m.y <= p.size - p.pad + 0.5, `8p marker ${m.id} (${m.role}) inside minimap padding`, { x: m.x, y: m.y });
    }
    const selfColor = snap.markers.find((m) => m.role === 'self').color;
    const humanColors = snap.markers.filter((m) => m.role === 'human').map((m) => m.color).sort();
    ok(selfColor === '#ff3d9a' && humanColors.join(',') === ['#2fe0b0', '#3d9bff', '#9a6bff', '#ffb020'].sort().join(','), 'self uses own color; other real humans use their seat colors', { selfColor, humanColors });
    const pixels8 = await readCanvasPixels(page, 'markers');
    const selfPx8 = pixels8.markers.find((m) => m.role === 'self');
    ok(selfPx8 && selfPx8.white.count > 0, 'self marker has a bright white ring even in a crowded 8-player map', selfPx8?.white);
    await screenshot(page, 'online-desktop-8p.png');
    onlineDesktopFiles.push(await cropMinimap(page, 'online-desktop-8p-minimap.png'));
    // Isolated 3-marker frame (still real online rendering) so ring pixels are not contaminated by neighbours.
    const iso = eightPlayerCfg({
      roundId: 'mm-iso-1',
      seats: [
        seat('p1', 0, { colorA: '#ff3d9a', x: 0, z: 0, r: 2.2 }),
        seat('p2', 1, { colorA: '#3d9bff', ...atCam(-35, -25), r: 2.2 }),
        seat('p6', 5, { colorA: '#ff6b4a', ...atCam(35, -20), r: 1.2, isHuman: false, isAiFill: true }),
      ],
    });
    await page.evaluate((c) => window.__mmOnline.set(c), iso);
    await settleFrames(page, 4);
    await sleep(360);
    const isoPx = await readCanvasPixels(page, 'markers');
    const selfPx = isoPx.markers.find((m) => m.role === 'self');
    const humanPx = isoPx.markers.find((m) => m.role === 'human');
    const aiPx = isoPx.markers.find((m) => m.role === 'ai');
    ok(selfPx && humanPx && aiPx, 'isolated online render paints self, human and AI markers', isoPx.markers.map((m) => [m.id, m.role]));
    ok(selfPx.white.count >= 8, 'self marker has a solid bright white ring on canvas pixels', selfPx.white);
    ok(selfPx.white.count > humanPx.white.count, 'self white outline is thicker/stronger than other humans', { self: selfPx.white.count, human: humanPx.white.count });
    ok(aiPx.white.count <= humanPx.white.count && aiPx.white.count < selfPx.white.count, 'AI marker has no prominent white outline (low-key)', { ai: aiPx.white.count, human: humanPx.white.count, self: selfPx.white.count });
    const brightness = (c) => c[0] + c[1] + c[2];
    ok(selfPx.center[0] > 190 && selfPx.center[1] < 150 && selfPx.center[2] > 110, 'self marker center is vivid pink', selfPx.center);
    ok(humanPx.center[2] > 190 && humanPx.center[0] < 130, 'remote human marker center is its vivid seat color (blue)', humanPx.center);
    ok(brightness(aiPx.center) < brightness(humanPx.center) * 0.82 && brightness(aiPx.center) < brightness(selfPx.center) * 0.82, 'AI marker is muted/quieter than self and real humans', { ai: aiPx.center, human: humanPx.center, self: selfPx.center });
    await cropMinimap(page, 'online-desktop-3roles-minimap.png');
    // Back to the 8-player frame for the remaining checks.
    const cfgBack = eightPlayerCfg();
    await page.evaluate((c) => window.__mmOnline.set(c), cfgBack);
    await settleFrames(page, 4);
    await sleep(340);
    ok((await readSnap(page)).markers.length === 8, 'returns to 8-player online frame after isolated pixel check');

    console.log('\n[B2] online layer filtering: dead / AI takeover / gold preview / spawn / eaten / legacy bounds');
    {
      const base = eightPlayerCfg();
      // Dead remote human disappears; dead self disappears while map remains.
      const deadHuman = { ...base, seats: base.seats.map((s) => (s.id === 'p2' ? { ...s, alive: false } : s)) };
      await page.evaluate((c) => window.__mmOnline.set(c), deadHuman);
      await settleFrames(page, 3);
      await sleep(160);
      let sn = await readSnap(page);
      ok(sn.markers.length === 7 && sn.markerRoles.human === 3 && sn.deadHoles === 1 && !sn.markers.some((m) => m.id === 'p2'), 'dead remote human excluded from markers/heat', sn.markerRoles);
      const deadSelf = { ...base, seats: base.seats.map((s) => (s.id === 'p1' ? { ...s, alive: false } : s)) };
      await page.evaluate((c) => window.__mmOnline.set(c), deadSelf);
      await settleFrames(page, 3);
      await sleep(160);
      sn = await readSnap(page);
      ok(sn.markerRoles.self === 0 && sn.markers.length === 7 && sn.visible, 'dead self marker omitted while map and others stay visible', sn.markerRoles);
      // Dynamic authoritative AI takeover.
      await page.evaluate((c) => window.__mmOnline.set(c), { ...base, aiTakeoverIds: ['p2'] });
      await settleFrames(page, 3);
      await sleep(160);
      sn = await readSnap(page);
      ok(sn.markerRoles.human === 3 && sn.markerRoles.ai === 4 && sn.markers.find((m) => m.id === 'p2')?.role === 'ai', 'dynamic aiTakeover turns a human marker into low-key AI', sn.markerRoles);

      // Gold preview -> dormant -> spawned -> eaten (at starting radius 0.92: authoritative online
      // gold skips the size gate, while preview/dormant/inactive gold stays filtered).
      const goldIds = await page.evaluate(() => window.__game.sim.layout.goldIds.slice());
      const goldCount = goldIds.length;
      const rCfg = { ...base, seats: base.seats.map((s) => (s.id === 'p1' ? { ...s, r: 0.92 } : s)) };
      await page.evaluate((c) => window.__mmOnline.set(c), { ...rCfg, goldPreview: true, lateSpawned: false, activateKinds: ['gold'] });
      await settleFrames(page, 3);
      await sleep(360);
      let st = await readStats(page);
      ok(st.auditPreview >= goldCount, 'gold telegraph preview excluded from heat (auditPreview counts gold crates)', { preview: st.auditPreview, goldCount, counted: st.auditCounted });
      const previewCount = st.heatResourceCount;
      await page.evaluate((c) => window.__mmOnline.set(c), { ...rCfg, goldPreview: false, lateSpawned: false, activateKinds: ['gold'] });
      await settleFrames(page, 3);
      await sleep(360);
      st = await readStats(page);
      let snGold = await readSnap(page);
      const selfR = snGold.markers.find((m) => m.role === 'self')?.r;
      ok(Math.abs(selfR - 0.92) < 1e-6, 'online gold rule test uses starting radius 0.92', selfR);
      ok(st.auditDormant >= goldCount && st.auditPreview === 0, 'online radius 0.92: pre-spawn gold is dormant (not counted even if active flag leaks)', { dormant: st.auditDormant, preview: st.auditPreview });
      const dormantCount = st.heatResourceCount;
      ok(previewCount === dormantCount, 'radius 0.92: preview/dormant heat resource counts match (both exclude gold)', { previewCount, dormantCount });
      await page.evaluate((c) => window.__mmOnline.set(c), { ...rCfg, goldPreview: false, lateSpawned: true, activateKinds: ['gold'] });
      await settleFrames(page, 3);
      await sleep(360);
      st = await readStats(page);
      ok(st.heatResourceCount === dormantCount + goldCount && st.auditPreview === 0 && st.auditDormant < goldCount, 'online radius 0.92: landed active gold crates enter heat without size filter (authoritative server rule)', { before: dormantCount, after: st.heatResourceCount, goldCount });
      const spawnedPx = await readCanvasPixels(page);
      const spawnedCells = st.heatCells;
      await screenshot(page, 'online-desktop-gold.png');
      // Eat one gold crate: active false -> inactive, count -1, warm cells/pixels change.
      await page.evaluate((c) => window.__mmOnline.set(c), { ...rCfg, goldPreview: false, lateSpawned: true, activateKinds: ['gold'], deactivateIds: [goldIds[0]] });
      await settleFrames(page, 3);
      await sleep(360);
      st = await readStats(page);
      ok(st.heatResourceCount === dormantCount + goldCount - 1 && st.auditInactive > 0, 'online radius 0.92: eaten/inactive gold crate disappears from heat', { counted: st.heatResourceCount });
      ok(st.auditOversize > 0 && dormantCount > 0, 'online radius 0.92 keeps oversized non-gold entities and dormant resources filtered', { oversize: st.auditOversize, counted: st.auditCounted, dormant: st.auditDormant });
      ok(spawnedCells > 0 && spawnedPx.warm > 30, 'spawned-gold heat renders warm pixels', { cells: spawnedCells, warm: spawnedPx.warm });

      // Legacy map bounds still supported by the same controller, then switch back to v3.
      const beforeBounds = await readStats(page);
      const legacyCfg = { ...rCfg, bounds: LEGACY, goldPreview: false, lateSpawned: false };
      await page.evaluate((c) => window.__mmOnline.set(c), legacyCfg);
      await settleFrames(page, 3);
      await sleep(380);
      sn = await readSnap(page);
      st = await readStats(page);
      ok(sn.bounds.minX === -68 && sn.bounds.maxX === 76 && sn.bounds.minZ === -58 && sn.bounds.maxZ === 58 && sn.projection.azimuth === AZ, 'legacy bounds frame updates minimap bounds/projection', sn.bounds);
      ok(st.baseBuilds === beforeBounds.baseBuilds + 1, 'bounds change rebuilds base map once', { before: beforeBounds.baseBuilds, after: st.baseBuilds });
      const lp = sn.projection;
      for (const [x, z] of [[-68, -58], [-68, 58], [76, -58], [76, 58]]) {
        const px = lp.ox + lp.ax * x + lp.bx * z;
        const py = lp.oy + lp.ay * x + lp.by * z;
        ok(px >= lp.pad - 0.02 && px <= lp.size - lp.pad + 0.02 && py >= lp.pad - 0.02 && py <= lp.size - lp.pad + 0.02, `legacy corner (${x},${z}) fits`, { px, py });
      }
      await page.evaluate((c) => window.__mmOnline.set(c), { ...rCfg, bounds: V3, goldPreview: false, lateSpawned: false });
      await settleFrames(page, 3);
      await sleep(360);
      sn = await readSnap(page);
      ok(sn.bounds.minX === -78 && sn.bounds.maxZ === 66 && (await readStats(page)).baseBuilds === beforeBounds.baseBuilds + 2, 'switching back to v3 bounds also rebuilds cleanly');
    }

    console.log('\n[B2b] online real gold lifecycle: frame 1700 preview → frame 1800 landed with preview array retained → partial swallow → reconnect full (radius 0.92, actual heat)');
    {
      const goldIds = await page.evaluate(() => window.__game.sim.layout.goldIds.slice());
      const goldCount = goldIds.length;
      const cfg0 = eightPlayerCfg({ roundId: 'mm-gold-real' });
      // Players paint over heat. Move p5 off the (-13, -26) crate for the pixel probes.
      const tinySeats = cfg0.seats.map((s) => {
        if (s.id === 'p1') return { ...s, r: 0.92 };
        if (s.id === 'p5') return { ...s, x: -58, z: -44 };
        return s;
      });
      const baseGoldCfg = { ...cfg0, seats: tinySeats, bounds: V3 };

      // Frame 1700: goldPreview non-null, goldActive/lateSpawned false, entities inactive.
      const cfgPreview = { ...baseGoldCfg, goldPreview: true, lateSpawned: false };
      await page.evaluate((c) => window.__mmOnline.set(c), cfgPreview);
      await settleFrames(page, 4);
      await sleep(400);
      const sPreview = await readStats(page);
      const snapPreview = await readSnap(page);
      const warmPreviewById = await warmNearGold(page, goldIds);
      const warmPreviewSum = Object.values(warmPreviewById).reduce((a, b) => a + (b.warm || 0), 0);
      const selfRPreview = snapPreview.markers.find((m) => m.role === 'self')?.r;
      const framePreview = await page.evaluate(() => {
        const f = window.__mmOnline.frame;
        return { previewNonNull: f.goldPreview != null, previewLen: f.goldPreview ? f.goldPreview.length : 0, goldActive: f.goldActive, lateSpawned: f.sim.lateSpawned };
      });
      ok(Math.abs(selfRPreview - 0.92) < 1e-6, 'gold lifecycle UI uses starting radius 0.92', selfRPreview);
      ok(framePreview.previewNonNull && framePreview.previewLen === goldCount && framePreview.goldActive === false && framePreview.lateSpawned === false, 'frame 1700 harness mirrors real preview fields (goldPreview non-null, not landed)', framePreview);
      ok(sPreview.auditPreview >= goldCount && sPreview.heatResourceCount > 0, 'frame 1700: all gold crates are filtered as preview; base edible heat still renders', { preview: sPreview.auditPreview, counted: sPreview.heatResourceCount });
      const previewCount = sPreview.heatResourceCount;
      const previewWarm = (await readCanvasPixels(page)).warm;

      // Frame 1800: goldActive=true + lateSpawned=true while the SAME non-null goldPreview array stays.
      const cfgLanded = { ...cfgPreview, lateSpawned: true, activateKinds: ['gold'] };
      await page.evaluate((c) => window.__mmOnline.set(c), cfgLanded);
      await settleFrames(page, 4);
      await sleep(420);
      const sLanded = await readStats(page);
      const snapLanded = await readSnap(page);
      const pxLanded = await readCanvasPixels(page);
      const warmLandedById = await warmNearGold(page, goldIds);
      const warmLandedSum = Object.values(warmLandedById).reduce((a, b) => a + (b.warm || 0), 0);
      const frameLanded = await page.evaluate(() => {
        const f = window.__mmOnline.frame;
        return { previewNonNull: f.goldPreview != null, previewLen: f.goldPreview ? f.goldPreview.length : 0, goldActive: f.goldActive, lateSpawned: f.sim.lateSpawned };
      });
      ok(frameLanded.previewNonNull && frameLanded.previewLen === goldCount && frameLanded.goldActive === true && frameLanded.lateSpawned === true, 'frame 1800 harness keeps goldPreview non-null while goldActive=true and lateSpawned=true (real friend-room combo)', frameLanded);
      ok(sLanded.auditPreview === 0 && sLanded.auditDormant === 0, 'frame 1800: stale preview array no longer rejects landed gold (auditPreview/auditDormant = 0)', { preview: sLanded.auditPreview, dormant: sLanded.auditDormant, inactive: sLanded.auditInactive });
      ok(sLanded.heatResourceCount === previewCount + goldCount, 'frame 1800: heat resource count increases by all landed gold crates at radius 0.92', { previewCount, landedCount: sLanded.heatResourceCount, goldCount });
      ok(warmLandedSum > warmPreviewSum, 'frame 1800: actual warm heat pixels around gold locations increase after landing', { previewWarmSum: warmPreviewSum, landedWarmSum: warmLandedSum, previewWarm, landedWarm: pxLanded.warm });
      ok(pxLanded.warm > previewWarm || sLanded.heatCells !== sPreview.heatCells, 'frame 1800: rendered heat layer visibly changes after gold enters the heat set', { previewWarm, landedWarm: pxLanded.warm, previewCells: sPreview.heatCells, landedCells: sLanded.heatCells });
      for (const id of goldIds) {
        ok(warmLandedById[id].warm > 0, `frame 1800: warm heat spot rendered around landed gold ${id}`, warmLandedById[id]);
      }
      const snapSelfR = snapLanded.markers.find((m) => m.role === 'self')?.r;
      ok(Math.abs(snapSelfR - 0.92) < 1e-6, 'frame 1800: radius 0.92 self still sees landed gold in heat', snapSelfR);
      await screenshot(page, 'online-gold-1800-landed-preview-retained.png');
      await cropMinimap(page, 'online-gold-1800-minimap.png');

      // Partial swallow: 3 crates eaten (inactive); remaining 5 still heat hotspots.
      const eatenIds = goldIds.slice(0, 3);
      const remainingIds = goldIds.slice(3);
      const cfgPartial = { ...cfgLanded, deactivateIds: eatenIds };
      await page.evaluate((c) => window.__mmOnline.set(c), cfgPartial);
      await settleFrames(page, 4);
      await sleep(420);
      const sPartial = await readStats(page);
      const warmPartialById = await warmNearGold(page, remainingIds);
      ok(sPartial.heatResourceCount === previewCount + goldCount - eatenIds.length, 'partial swallow: heat count drops by exactly the 3 swallowed gold crates, remaining 5 stay', { landed: sLanded.heatResourceCount, partial: sPartial.heatResourceCount });
      ok(sPartial.auditPreview === 0 && sPartial.auditDormant === 0 && sPartial.auditInactive >= eatenIds.length, 'partial swallow: eaten crates become inactive; stale preview still ignored', { preview: sPartial.auditPreview, dormant: sPartial.auditDormant, inactive: sPartial.auditInactive });
      for (const id of remainingIds) {
        ok(warmPartialById[id].warm > 0, `partial swallow: remaining landed gold ${id} still has warm heat pixels`, warmPartialById[id]);
      }

      // Reconnect full snapshot after landing: same real fields (stale non-null preview array,
      // goldActive=true, lateSpawned=true), 5 active gold crates, 3 eaten inactive.
      const baseBeforeReconnect = sPartial.baseBuilds;
      await page.evaluate((c) => window.__mmOnline.set(c), { ...cfgPartial, connection: 'reconnecting' });
      await settleFrames(page, 3);
      await sleep(150);
      const down = await readStats(page);
      await page.evaluate((c) => window.__mmOnline.set(c), { ...cfgPartial, connection: 'connected' });
      await settleFrames(page, 4);
      await sleep(420);
      const sReconnect = await readStats(page);
      const snapReconnect = await readSnap(page);
      const warmReconnect = await warmNearGold(page, remainingIds);
      const frameReconnect = await page.evaluate(() => {
        const f = window.__mmOnline.frame;
        return { previewNonNull: f.goldPreview != null, goldActive: f.goldActive, lateSpawned: f.sim.lateSpawned };
      });
      ok(down.visible === false, 'reconnect grace: minimap hides while connection is not connected');
      ok(sReconnect.visible && frameReconnect.previewNonNull && frameReconnect.goldActive === true && frameReconnect.lateSpawned === true, 'reconnect full after landing arrives with the real retained-preview + landed field combo and shows the minimap', frameReconnect);
      ok(sReconnect.heatResourceCount === previewCount + goldCount - eatenIds.length, 'reconnect full: 5 remaining landed gold crates still in heat; 3 eaten excluded', { reconnect: sReconnect.heatResourceCount, expected: previewCount + goldCount - eatenIds.length });
      ok(sReconnect.auditPreview === 0 && sReconnect.auditDormant === 0 && sReconnect.auditInactive >= eatenIds.length, 'reconnect full: stale preview array never re-hides remaining gold; eaten inactive', { preview: sReconnect.auditPreview, dormant: sReconnect.auditDormant, inactive: sReconnect.auditInactive });
      ok(sReconnect.baseBuilds === baseBeforeReconnect, 'reconnect full (same round): cached base map reused, no rebuild', { before: baseBeforeReconnect, after: sReconnect.baseBuilds });
      for (const id of remainingIds) {
        ok(warmReconnect[id].warm > 0, `reconnect full: remaining gold ${id} renders warm heat pixels`, warmReconnect[id]);
      }
      ok(Math.abs((snapReconnect.markers.find((m) => m.role === 'self') || {}).r - 0.92) < 1e-6, 'reconnect full: radius 0.92 self restored');
      await screenshot(page, 'online-gold-reconnect-landed-partial.png');
    }

    console.log('\n[B3] online lifecycle: pause, reconnect, spectator, ended, rematch identity switch, leave');
    {
      const base = eightPlayerCfg({ roundId: 'mm-life-1' });
      await page.evaluate((c) => window.__mmOnline.set(c), base);
      await settleFrames(page, 4);
      await sleep(300);
      // Pause via real button.
      await page.click('#btn-pause');
      await sleep(140);
      const pa0 = await readStats(page);
      const paPx = await readCanvasPixels(page);
      await sleep(420);
      const pa1 = await readStats(page);
      ok(pa0.visible === false && pa1.updateCalls === pa0.updateCalls && pa1.framesDrawn === pa0.framesDrawn, 'online pause: minimap hidden, updates stop while server frames continue', { hidden: pa0.visible, calls: [pa0.updateCalls, pa1.updateCalls] });
      ok(paPx.alphaSum === 0, 'online pause: canvas cleared');
      await page.click('#btn-online-resume');
      await sleep(360);
      const pr = await readStats(page);
      ok(pr.visible && pr.updateCalls > pa1.updateCalls && pr.framesDrawn > pa1.framesDrawn, 'online resume: minimap returns immediately');

      // Reconnect.
      await page.evaluate((c) => window.__mmOnline.set(c), { ...base, connection: 'reconnecting' });
      await settleFrames(page, 3);
      await sleep(140);
      const rc0 = await readStats(page);
      await sleep(380);
      const rc1 = await readStats(page);
      ok(rc0.visible === false && rc1.updateCalls === rc0.updateCalls, 'online reconnect: minimap hidden and idle', { visible: rc0.visible, calls: [rc0.updateCalls, rc1.updateCalls] });
      await page.evaluate((c) => window.__mmOnline.set(c), base);
      await settleFrames(page, 3);
      await sleep(340);
      const rc2 = await readStats(page);
      ok(rc2.visible && rc2.framesDrawn > rc1.framesDrawn, 'online reconnect complete: minimap resumes');

      // Spectator (frame and authoritative view flags).
      await page.evaluate((c) => window.__mmOnline.set(c), { ...base, spectator: true, avSpectator: true });
      await settleFrames(page, 3);
      await sleep(140);
      const sp0 = await readStats(page);
      await sleep(360);
      const sp1 = await readStats(page);
      ok(sp0.visible === false && sp1.updateCalls === sp0.updateCalls && (await readCanvasPixels(page)).alphaSum === 0, 'online spectator: minimap cleared/hidden and idle', { visible: sp0.visible });
      await page.evaluate((c) => window.__mmOnline.set(c), base);
      await settleFrames(page, 3);
      await sleep(340);
      ok((await readStats(page)).visible === true, 'online spectator -> player: minimap restores');

      // Ended/result.
      await page.evaluate((c) => window.__mmOnline.set(c), { ...base, phase: 'ended' });
      await settleFrames(page, 4);
      await sleep(160);
      const en0 = await readStats(page);
      await sleep(360);
      const en1 = await readStats(page);
      const enGeo = await readGeometry(page);
      ok(en0.visible === false && en1.framesDrawn === en0.framesDrawn && (await readCanvasPixels(page)).alphaSum === 0, 'online ended/result: minimap hidden + canvas cleared + idle', { visible: en0.visible });
      ok(enGeo.hiddenClass || enGeo.display === 'none', 'online result: container hidden');

      // New match (rematch) with swapped self identity: reset + rebuild, roles follow new self.
      const baseStats = await readStats(page);
      const rematch = {
        ...base,
        roundId: 'mm-life-2',
        selfId: 'p2',
        seats: base.seats.map((s) => (s.id === 'p2' ? { ...s, x: 0, z: 0 } : s.id === 'p1' ? { ...s, x: atCam(22, 0).x, z: atCam(22, 0).z } : s)),
      };
      await page.evaluate((c) => window.__mmOnline.set(c), rematch);
      await settleFrames(page, 4);
      await sleep(380);
      const rmStats = await readStats(page);
      const rmSnap = await readSnap(page);
      ok(rmStats.visible && rmSnap.roundId === 'mm-life-2' && rmStats.baseBuilds === baseStats.baseBuilds + 1, 'online rematch/new round: minimap reset and base rebuilt once', { roundId: rmSnap.roundId, baseBuilds: rmStats.baseBuilds });
      ok(rmSnap.markers.find((m) => m.role === 'self')?.id === 'p2' && rmSnap.markerRoles.self === 1 && rmSnap.markers.length === 8, 'online rematch: self identity moves to p2 without stale p1 self', rmSnap.markers.filter((m) => m.role === 'self'));
      ok(rmSnap.markers.filter((m) => m.role === 'human').some((m) => m.id === 'p1'), 'online rematch: previous self becomes a normal remote human');
      await screenshot(page, 'online-desktop-rematch.png');

      // Leave match through the real pause menu.
      await page.click('#btn-pause');
      await sleep(100);
      await page.click('#btn-online-leave');
      await settleFrames(page, 6);
      await sleep(140);
      const lv0 = await readStats(page);
      const lv1 = await page.evaluate(() => window.__mmOnline.left);
      await sleep(340);
      const lv2 = await readStats(page);
      ok(lv1 === true && lv0.visible === false && lv2.updateCalls === lv0.updateCalls && (await readCanvasPixels(page)).alphaSum === 0, 'online leave: minimap cleaned up, canvas cleared, no residual work', { left: lv1, visible: lv0.visible });
      ok(errors.length === 0, 'online desktop flow: no page/console errors', errors.slice(0, 5));
    }
    await context.close();
  }

  // =========================================================================
  // SUITE C — mobile / 320px / landscape geometry + DPR cap
  // =========================================================================
  console.log('\n[C1] 320px portrait: compact size, HUD/powerups clear, 8-player online fits');
  let mobile320Files = [];
  {
    const { context, page, errors } = await openPage({ width: 320, height: 568 }, 2);
    await page.evaluate(() => {
      const g = window.__game;
      g.debug.startWithSeed('race', 424242, 7);
      g.debug.grantPickup('magnet', 30);
      g.debug.grantPickup('boost', 30);
      g.debug.grantPickup('double', 30);
    });
    await settleFrames(page, 5);
    await sleep(380);
    const geo = await readGeometry(page);
    const stats = await readStats(page);
    ok(geo.rect.width >= 92 && geo.rect.width <= 104 && Math.abs(geo.rect.width - geo.rect.height) < 0.6, '320px: compact ~94-96px square anchored bottom-right', geo.rect);
    ok(geo.rect.left >= 0 && geo.rect.top >= 0 && geo.rect.right <= 320 && geo.rect.bottom <= 568, '320px: stays inside viewport', geo.rect);
    ok(geo.overlaps.length === 0, '320px portrait with 3 powerups: minimap overlaps no HUD element / chip', geo.overlaps);
    ok(geo.canvasWidth === Math.round(geo.canvasCssW * 2) && stats.dpr === 2, '320px DPR 2: canvas backing = CSS size × 2 (capped DPR)', { canvasWidth: geo.canvasWidth, css: geo.canvasCssW, dpr: stats.dpr });
    ok(!geo.hitInMinimap && geo.pointerEvents === 'none', '320px: minimap does not intercept touch/pointer');
    await screenshot(page, 'mobile-320-single.png');
    // 8-player online layout at 320px.
    await installOnlineHarness(page);
    await page.evaluate((c) => window.__mmOnline.set(c), eightPlayerCfg({ roundId: 'mm-320' }));
    await settleFrames(page, 4);
    await sleep(360);
    const geo2 = await readGeometry(page);
    const snap2 = await readSnap(page);
    ok(geo2.overlaps.length === 0 && geo2.rect.right <= 320 && geo2.rect.bottom <= 568, '320px online 8p: minimap clears top cards, latency chip, buttons, powerups', geo2.overlaps);
    ok(snap2.markers.length === 8 && snap2.markerRoles.self === 1 && snap2.markerRoles.human === 4 && snap2.markerRoles.ai === 3, '320px online 8p: all 8 markers drawn', snap2.markerRoles);
    for (const m of snap2.markers) {
      ok(m.x >= 4 && m.x <= snap2.size - 4 && m.y >= 4 && m.y <= snap2.size - 4, `320px 8p marker ${m.id} inside minimap`, { x: m.x, y: m.y });
    }
    const px = await readCanvasPixels(page, 'simple');
    ok(px.warm > 20, '320px: warm heat spots remain visible at compact size', { warm: px.warm });
    await screenshot(page, 'online-mobile-320-8p.png');
    mobile320Files.push(await cropMinimap(page, 'online-mobile-320-minimap.png'));
    ok(errors.length === 0, '320px flow: no page/console errors', errors.slice(0, 5));
    await context.close();
  }

  console.log('\n[C2] 390px portrait DPR 3 (cap 2) + performance sample');
  {
    const { context, page, errors } = await openPage({ width: 390, height: 844 }, 3);
    await startSingle(page, 'race', 20261216, 17);
    await sleep(380);
    const geo = await readGeometry(page);
    const stats = await readStats(page);
    ok(geo.viewport.dpr === 3 && stats.dpr === 2 && geo.canvasWidth === Math.round(geo.canvasCssW * 2), 'DPR 3 device: minimap caps backing store at DPR 2', { deviceDpr: geo.viewport.dpr, canvasDpr: stats.dpr, canvasWidth: geo.canvasWidth, css: geo.canvasCssW });
    ok(geo.rect.width >= 112 && geo.rect.width <= 120 && geo.overlaps.length === 0, '390px portrait: ~117px panel clear of HUD', { rect: geo.rect, overlaps: geo.overlaps });
    await page.evaluate(() => {
      const g = window.__game;
      g.debug.grantPickup('magnet', 30);
      g.debug.grantPickup('boost', 30);
      g.debug.grantPickup('double', 30);
    });
    await settleFrames(page, 3);
    const geoP = await readGeometry(page);
    ok(geoP.overlaps.length === 0, '390px portrait with 3 powerups: no HUD overlap', geoP.overlaps);
    await screenshot(page, 'mobile-390-single.png');
    // Performance sample 2 on mobile.
    await sleep(500);
    const t0 = Date.now();
    await page.evaluate(() => window.__game.minimap.resetStats());
    await sleep(3600);
    const s = await readStats(page);
    const elapsedMs = Date.now() - t0;
    mobilePerf = {
      viewport: '390x844@3x(cap2)',
      elapsedMs,
      updateCalls: s.updateCalls,
      heatUpdates: s.heatUpdates,
      playerUpdates: s.playerUpdates,
      framesDrawn: s.framesDrawn,
      baseBuilds: s.baseBuilds,
      heatHz: +(s.heatUpdates / (elapsedMs / 1000)).toFixed(2),
      playerHz: +(s.playerUpdates / (elapsedMs / 1000)).toFixed(2),
      drawHz: +(s.framesDrawn / (elapsedMs / 1000)).toFixed(2),
      avgUpdateMs: +(s.updateMsTotal / Math.max(1, s.updateCalls)).toFixed(4),
      avgHeatMs: +(s.heatMsTotal / Math.max(1, s.heatUpdates)).toFixed(4),
      avgPlayerMs: +(s.playerMsTotal / Math.max(1, s.playerUpdates)).toFixed(4),
      avgDrawMs: +(s.drawMsTotal / Math.max(1, s.framesDrawn)).toFixed(4),
      baseBuildMs: +s.baseBuildMsTotal.toFixed(3),
      heatResourceCount: s.heatResourceCount,
      heatGrid: `${s.cols}x${s.rows}`,
      matrix: `${s.pixelSize}x${s.pixelSize}px (DPR ${s.dpr})`,
      pctPerFrameAt60fps: +((s.updateMsTotal / elapsedMs) * 100).toFixed(3),
    };
    console.log('  MOBILE PERF', JSON.stringify(mobilePerf));
    ok(mobilePerf.heatHz >= 2.6 && mobilePerf.heatHz <= 4.1, `mobile perf: heat layer ~3-4 Hz (${mobilePerf.heatHz} Hz)`);
    ok(mobilePerf.playerHz >= 10 && mobilePerf.playerHz <= 17.5, `mobile perf: player layer ~12-20 Hz (${mobilePerf.playerHz} Hz)`);
    ok(mobilePerf.baseBuilds === 0 && mobilePerf.avgUpdateMs < 1.5 && mobilePerf.avgDrawMs < 1.5, 'mobile perf: cached base, sub-1.5ms average controller/draw cost', { baseBuilds: mobilePerf.baseBuilds, avgUpdateMs: mobilePerf.avgUpdateMs, avgDrawMs: mobilePerf.avgDrawMs });
    ok(errors.length === 0, '390px flow: no page/console errors', errors.slice(0, 5));
    await context.close();
  }

  console.log('\n[C3] landscape phones: 844x390 + 667x375 + 568x320 clear HUD/powerups');
  for (const vp of [{ width: 844, height: 390 }, { width: 667, height: 375 }, { width: 568, height: 320 }]) {
    const { context, page, errors } = await openPage(vp, 2);
    await page.evaluate(() => {
      const g = window.__game;
      g.debug.startWithSeed('race', 424242, 7);
      g.debug.grantPickup('magnet', 30);
      g.debug.grantPickup('boost', 30);
      g.debug.grantPickup('double', 30);
    });
    await settleFrames(page, 5);
    await sleep(360);
    const geo = await readGeometry(page);
    const label = `${vp.width}x${vp.height}`;
    ok(geo.rect.left >= 0 && geo.rect.top >= 0 && geo.rect.right <= vp.width && geo.rect.bottom <= vp.height, `${label} landscape: minimap inside viewport`, geo.rect);
    ok(geo.overlaps.length === 0, `${label} landscape with 3 powerups: minimap overlaps no HUD element`, geo.overlaps);
    ok(geo.rect.width >= 100 && geo.rect.width <= 132, `${label}: compact landscape size`, geo.rect.width);
    await screenshot(page, `landscape-${vp.width}x${vp.height}.png`);
    if (vp.width === 667) {
      await installOnlineHarness(page);
      await page.evaluate((c) => window.__mmOnline.set(c), eightPlayerCfg({ roundId: 'mm-land' }));
      await settleFrames(page, 4);
      await sleep(360);
      const geo2 = await readGeometry(page);
      const snap2 = await readSnap(page);
      ok(geo2.overlaps.length === 0 && snap2.markers.length === 8, `${label} online 8p: minimap clears HUD and shows all 8 markers`, { overlaps: geo2.overlaps, markers: snap2.markers.length });
      await screenshot(page, 'online-landscape-667-8p.png');
    }
    ok(errors.length === 0, `${label} landscape: no page/console errors`, errors.slice(0, 5));
    await context.close();
  }

  // =========================================================================
  // Environment + perf summary
  // =========================================================================
  const env = await (async () => {
    const { context, page } = await openPage({ width: 800, height: 600 }, 1);
    const info = await page.evaluate(() => ({
      userAgent: navigator.userAgent,
      platform: navigator.platform,
      hardwareConcurrency: navigator.hardwareConcurrency,
      deviceMemory: navigator.deviceMemory ?? null,
      language: navigator.language,
    }));
    await context.close();
    return info;
  })();
  const perfReport = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    browser: env,
    renderer: 'Chromium headless + SwiftShader WebGL (quality=low), real game rAF loop',
    desktop: desktopPerf,
    mobile: mobilePerf,
  };
  fs.writeFileSync(path.join(SHOT_DIR, 'perf.json'), JSON.stringify(perfReport, null, 2));
  console.log('\nENV', JSON.stringify({ node: process.version, ...env }));
  console.log('PERF', JSON.stringify({ desktop: desktopPerf, mobile: mobilePerf }));

  console.log(`\nMINIMAP UI PASS — ${passed} checks`);
  console.log(`SCREENSHOTS + perf.json: ${SHOT_DIR}`);
  for (const f of [...onlineDesktopFiles, ...mobile320Files]) if (f) console.log(`  crop: ${f}`);
} catch (err) {
  console.error('\nMINIMAP UI FAIL');
  console.error(err?.stack || err);
  process.exitCode = 1;
} finally {
  await browser.close().catch(() => {});
  await vite.close().catch(() => {});
}
