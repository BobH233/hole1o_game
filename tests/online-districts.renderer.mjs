// Standalone real-browser verification for the nine new district props:
// pond, fountain, market_stall, fruit_crate, picnic_basket, beach_ball,
// skateboard, mailbox, ice_cart. Uses synthetic EntityDefs (kind:'prop') in the
// real GameRenderer, real VERTEX_MAT/GeoBag pipeline, WebGL readbacks and PNG
// captures written to an independent temp directory.
//
// Usage: node tests/online-districts.renderer.mjs
// Optional: DISTRICTS_OUT=/path/to/temp-dir CHROME_PATH=/path/to/chrome
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const OUT = path.resolve(process.env.DISTRICTS_OUT || path.join(os.tmpdir(), 'black-hole-districts-renderer'));
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

const VARIANTS = ['pond', 'fountain', 'market_stall', 'fruit_crate', 'picnic_basket', 'beach_ball', 'skateboard', 'mailbox', 'ice_cart'];
const SPECS = {
  pond: { size: 2.15, color: '#ff9cc2', color2: '#fff7ec', pos: [-25.0, 9.1], cam: { dist: 8.8, lookY: 0.38, az: 0.72, elev: 0.66 } },
  fountain: { size: 1.6, color: '#ff9fc4', color2: '#ffd166', accent: '#7fe0d4', pos: [-24.8, 14.6], cam: { dist: 7.1, lookY: 0.95, az: 0.72, elev: 0.6 } },
  market_stall: { size: 1.35, color: '#ff8b72', color2: '#fff3dc', accent: '#43c9c4', pos: [-18.5, 9.1], cam: { dist: 5.6, lookY: 1.02, az: 0.7, elev: 0.56 } },
  fruit_crate: { size: 0.5, color: '#ff9f43', color2: '#ff5a6e', pos: [-24.1, 19.7], cam: { dist: 2.55, lookY: 0.32, az: 0.72, elev: 0.62 } },
  picnic_basket: { size: 0.5, color: '#ff6b7a', color2: '#fff3dc', pos: [-18.4, 19.8], cam: { dist: 2.9, lookY: 0.4, az: 0.72, elev: 0.62 } },
  beach_ball: { size: 0.38, color: '#ff6b7a', color2: '#ffd166', accent: '#4fc3f7', pos: [-12.9, 19.5], cam: { dist: 2.25, lookY: 0.33, az: 0.72, elev: 0.62 } },
  skateboard: { size: 0.48, color: '#ff8b72', color2: '#fff3d4', accent: '#36c8c8', pos: [-12.3, 14.7], cam: { dist: 2.55, lookY: 0.15, az: 0.72, elev: 0.7 } },
  mailbox: { size: 0.6, color: '#4cc9f0', color2: '#fff1d6', accent: '#ff5a5a', pos: [-18.4, 14.4], cam: { dist: 3.3, lookY: 0.56, az: 0.72, elev: 0.62 } },
  ice_cart: { size: 1.15, color: '#ff9cc2', color2: '#fff3dc', accent: '#6fe0cf', pos: [-12.2, 9.1], cam: { dist: 7.0, lookY: 1.42, az: 0.72, elev: 0.58 } },
};
const DIMS = {
  pond: { x: [4.15, 4.36], z: [4.15, 4.36], h: [0.65, 1.35] },
  fountain: { x: [2.92, 3.25], z: [2.92, 3.25], h: [1.75, 2.35] },
  market_stall: { x: [2.3, 2.5], z: [1.45, 1.72], h: [1.75, 2.25] },
  fruit_crate: { x: [0.74, 0.9], z: [0.74, 0.9], h: [0.52, 0.72] },
  picnic_basket: { x: [0.76, 0.98], z: [0.45, 0.7], h: [0.7, 1.0] },
  beach_ball: { x: [0.62, 0.72], z: [0.62, 0.72], h: [0.62, 0.72] },
  skateboard: { x: [0.92, 1.08], z: [0.3, 0.39], h: [0.24, 0.38] },
  mailbox: { x: [0.55, 0.67], z: [0.35, 0.55], h: [1.02, 1.25] },
  ice_cart: { x: [1.65, 1.95], z: [1.1, 1.26], h: [2.8, 3.55] },
};

let passed = 0;
function ok(cond, message, detail) {
  if (!cond) {
    const extra = detail === undefined ? '' : `\n  detail: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
    throw new Error(`ASSERT FAILED: ${message}${extra}`);
  }
  passed += 1;
  console.log(`  ✓ ${message}`);
}
function between(v, [lo, hi]) {
  return typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
}

const screenshots = [];
async function saveCanvas(page, name) {
  const dataUrl = await page.evaluate(() => {
    const r = window.__game.renderer;
    r.render();
    return r.renderer.domElement.toDataURL('image/png');
  });
  const buf = Buffer.from(String(dataUrl).split(',')[1] || '', 'base64');
  fs.writeFileSync(path.join(OUT, name), buf);
  screenshots.push({ name, bytes: buf.length });
  return buf.length;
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
let report = null;
try {
  browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--ignore-gpu-blocklist', '--enable-webgl', '--enable-unsafe-swiftshader', '--disable-gpu-sandbox', '--mute-audio'],
  });
  const page = await browser.newPage({ viewport: { width: 1024, height: 700 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  await page.goto(`http://127.0.0.1:${port}/?quality=high`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__game?.appPhase === 'menu', null, { timeout: 20000 });
  // Stop the menu rAF loop so renderer.sync()/render() calls are deterministic.
  await page.evaluate(() => {
    window.requestAnimationFrame = () => 0;
  });
  await page.waitForTimeout(150);
  await page.evaluate(({ VARIANTS, SPECS }) => {
    const g = window.__game;
    const r = g.renderer;
    const baseLayout = g.sim.layout;
    const baseState = g.sim.state;
    const solidR = {
      pond: 2.15, fountain: 1.55, market_stall: 1.2, fruit_crate: 0.41, picnic_basket: 0.43,
      beach_ball: 0.33, skateboard: 0.5, mailbox: 0.3, ice_cart: 0.9,
    };
    const scores = {
      pond: 180, fountain: 160, market_stall: 140, fruit_crate: 18, picnic_basket: 20,
      beach_ball: 14, skateboard: 18, mailbox: 18, ice_cart: 110,
    };
    const defs = VARIANTS.map((variant) => {
      const s = SPECS[variant];
      return {
        id: `prop_${variant}_01`,
        kind: 'prop',
        variant,
        x: s.pos[0],
        z: s.pos[1],
        rotY: 0,
        size: s.size,
        score: scores[variant],
        solidR: solidR[variant],
        baseY: 0.185,
        color: s.color,
        ...(s.color2 ? { color2: s.color2 } : {}),
        ...(s.accent ? { accent: s.accent } : {}),
      };
    });
    const layout = {
      ...baseLayout,
      version: baseLayout.version,
      entities: defs,
      entityMap: Object.fromEntries(defs.map((d) => [d.id, d])),
      entityIds: defs.map((d) => d.id),
      pickups: [],
      goldIds: [],
      parkedIds: [],
      landmarkIds: [],
      blockThemes: { ...baseLayout.blockThemes, B3: 'grass' },
      late: { ...baseLayout.late, drops: [], zones: [] },
    };
    const localSrc = baseState.holes.find((h) => h.isHuman) ?? baseState.holes[0];

    function makeState(opts = {}) {
      const active = opts.active ? new Set(opts.active) : null;
      const entities = {};
      for (const d of defs) {
        entities[d.id] = {
          id: d.id,
          active: active ? active.has(d.variant) : true,
          x: d.x,
          z: d.z,
          rotY: d.rotY,
          respawnAt: 0,
          grabbed: false,
          bumpAt: 0,
        };
      }
      const holeX = opts.holeX ?? -18.4;
      const holeZ = opts.holeZ ?? 14.0;
      const local = {
        ...localSrc,
        id: 'player',
        name: '你',
        isHuman: true,
        x: holeX,
        z: holeZ,
        vx: 0,
        vz: 0,
        r: opts.holeR ?? 1.15,
        score: 0,
        alive: opts.holeAlive ?? true,
        respawnAt: 0,
        shieldUntil: 0,
        combo: 0,
        comboUntil: 0,
        magnetUntil: 0,
        boostUntil: 0,
        doubleUntil: 0,
        level: 0,
        eaten: 0,
      };
      return {
        ...baseState,
        roundId: opts.roundId ?? 'districts-renderer-test',
        mode: 'race',
        phase: 'playing',
        now: 0,
        timeLeft: 100,
        duration: 120,
        holes: [local],
        entities,
        pickups: {},
        landmarksEaten: 0,
        goldRushActive: false,
        lateWarned: false,
        lateSpawned: false,
      };
    }

    function setCamera(tx, ty, tz, dist, az = 0.72, elev = 0.62) {
      const hx = Math.sin(az) * Math.cos(elev);
      const hy = Math.sin(elev);
      const hz = Math.cos(az) * Math.cos(elev);
      r.camera.position.set(tx + hx * dist, ty + hy * dist, tz + hz * dist);
      r.camera.lookAt(tx, ty, tz);
      r.camera.updateMatrixWorld();
      r.shake = 0;
    }
    function readBuffer() {
      const gl = r.renderer.getContext();
      const w = gl.drawingBufferWidth;
      const h = gl.drawingBufferHeight;
      const data = new Uint8Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, data);
      return { data, w, h };
    }
    function lumAt(buf, x, y) {
      if (x < 0 || y < 0 || x >= buf.w || y >= buf.h) return 255;
      const i = (y * buf.w + x) * 4;
      return 0.2126 * buf.data[i] + 0.7152 * buf.data[i + 1] + 0.0722 * buf.data[i + 2];
    }
    function sampleWorld(buf, x, y, z) {
      const scr = r.worldToScreen(x, y, z);
      const dpr = r.renderer.getPixelRatio();
      const px = Math.round(scr.x * dpr);
      const py = Math.round((r.viewportH - scr.y) * dpr);
      if (px < 0 || py < 0 || px >= buf.w || py >= buf.h) return null;
      const i = (py * buf.w + px) * 4;
      return { r: buf.data[i], g: buf.data[i + 1], b: buf.data[i + 2], lum: lumAt(buf, px, py) };
    }
    function surfaceAt(x, z) {
      if (x >= -32.75 && x <= -4 && z >= 4 && z <= 23) return 0.185;
      return 0.015;
    }

    r.setLayout(layout);
    window.__D = {
      g, r, defs, layout, makeState, setCamera, readBuffer, lumAt, sampleWorld, surfaceAt, baseState,
    };
    window.__D.load = (state) => {
      r.loadRound(state);
      r.sync(state, [], 1 / 60, 1 / 60);
    };
  }, { VARIANTS, SPECS });

  // -----------------------------------------------------------------------
  // 1. Structure, shared material, geometry metadata, dimensions, triangles.
  // -----------------------------------------------------------------------
  const stats = await page.evaluate(({ VARIANTS }) => {
    const D = window.__D;
    const { r, defs, makeState } = D;
    const state = makeState({ active: VARIANTS, holeAlive: false, holeX: -18.4, holeZ: 14.0, roundId: 'districts-stats' });
    D.load(state);
    const out = {};
    for (const def of defs) {
      const view = r.views.get(def.id);
      const meshes = [];
      let sprites = 0;
      let other = 0;
      view.group.traverse((o) => {
        if (o.isMesh) meshes.push(o);
        else if (o.isSprite) sprites += 1;
        else if (o !== view.group) other += 1;
      });
      const mesh = meshes[0];
      const geo = mesh?.geometry;
      geo.computeBoundingBox();
      const bb = geo.boundingBox;
      const size = { x: bb.max.x - bb.min.x, y: bb.max.y - bb.min.y, z: bb.max.z - bb.min.z };
      const min = { x: bb.min.x, y: bb.min.y, z: bb.min.z };
      const max = { x: bb.max.x, y: bb.max.y, z: bb.max.z };
      const pos = geo.getAttribute('position');
      const col = geo.getAttribute('color');
      const norm = geo.getAttribute('normal');
      const uv = geo.getAttribute('uv');
      let nan = 0;
      for (let i = 0; i < pos.count * 3; i++) if (!Number.isFinite(pos.array[i])) nan += 1;
      const colorSet = new Set();
      for (let i = 0; i < col.count; i++) {
        const key = `${col.getX(i).toFixed(3)},${col.getY(i).toFixed(3)},${col.getZ(i).toFixed(3)}`;
        colorSet.add(key);
      }
      let centralMaxY = null;
      if (def.variant === 'pond') {
        centralMaxY = -Infinity;
        for (let i = 0; i < pos.count; i++) {
          const x = pos.getX(i);
          const y = pos.getY(i);
          const z = pos.getZ(i);
          if (x * x + z * z < 0.72 * 0.72) centralMaxY = Math.max(centralMaxY, y);
        }
        centralMaxY = +centralMaxY.toFixed(4);
      }
      const mat = mesh?.material;
      out[def.variant] = {
        id: def.id,
        kind: def.kind,
        variant: def.variant,
        groupChildren: view.group.children.length,
        meshCount: meshes.length,
        spriteCount: sprites,
        otherCount: other,
        triangles: pos.count / 3,
        vertices: pos.count,
        size: { x: +size.x.toFixed(3), y: +size.y.toFixed(3), z: +size.z.toFixed(3) },
        min: { x: +min.x.toFixed(3), y: +min.y.toFixed(3), z: +min.z.toFixed(3) },
        max: { x: +max.x.toFixed(3), y: +max.y.toFixed(3), z: +max.z.toFixed(3) },
        uniqueColors: colorSet.size,
        nan,
        hasColor: Boolean(col && col.itemSize === 3),
        hasNormal: Boolean(norm && norm.itemSize === 3),
        hasUv: Boolean(uv && uv.itemSize === 2),
        materialUuid: mat?.uuid ?? null,
        materialType: mat?.type ?? null,
        vertexColors: mat?.vertexColors === true,
        transparent: mat?.transparent === true,
        opacity: mat?.opacity ?? null,
        hasMap: Boolean(mat?.map),
        depthWrite: mat?.depthWrite ?? null,
        castShadow: mesh?.castShadow ?? false,
        receiveShadow: mesh?.receiveShadow ?? false,
        groups: geo.groups.length,
        centralMaxY,
        defSize: def.size,
        solidR: def.solidR,
      };
    }
    return {
      out,
      materialUuids: [...new Set(Object.values(out).map((o) => o.materialUuid))],
      objectsChildren: r.objectsLayer.children.length,
    };
  }, { VARIANTS });

  ok(errors.length === 0, 'page loaded and rendered in real browser without runtime errors', errors);
  ok(Object.keys(stats.out).length === 9 && VARIANTS.every((v) => stats.out[v]), 'all 9 district prop variants have live views', Object.keys(stats.out));
  ok(VARIANTS.every((v) => stats.out[v].kind === 'prop'), 'all synthetic defs are kind:prop edible props');
  for (const v of VARIANTS) {
    const s = stats.out[v];
    const d = DIMS[v];
    ok(
      s.meshCount === 1 && s.groupChildren === 1 && s.spriteCount === 0 && s.otherCount === 0 && s.groups === 0,
      `${v}: entire model is a single merged GeoBag mesh (1 draw call, no sprites/text/extras)`,
      s,
    );
    ok(
      s.materialType === 'MeshStandardMaterial' && s.vertexColors === true && s.transparent === false && s.opacity === 1 && !s.hasMap && s.depthWrite === true && s.hasColor && s.hasNormal && s.hasUv && s.nan === 0,
      `${v}: vertex-coloured opaque VERTEX_MAT-compatible geometry, no textures/NaN`,
      s,
    );
    ok(
      between(s.size.x, d.x) && between(s.size.z, d.z) && between(s.size.y, d.h),
      `${v}: dimensions match requested footprint (${s.size.x} x ${s.size.z} x ${s.size.y})`,
      { expected: d, got: s.size },
    );
    ok(s.min.y > -0.12 && s.max.y <= 3.6, `${v}: sits on the ground without excessive sunken/oversized bounds`, { minY: s.min.y, maxY: s.max.y });
    ok(s.uniqueColors >= 8, `${v}: uses a rich multi-colour toy palette (${s.uniqueColors} distinct vertex colours)`, s.uniqueColors);
    ok(s.castShadow && s.receiveShadow, `${v}: casts and receives shadows like other props`);
  }
  ok(stats.materialUuids.length === 1, 'all 9 new props share one existing VERTEX_MAT material instance', stats.materialUuids);
  const triTotal = VARIANTS.reduce((sum, v) => sum + stats.out[v].triangles, 0);
  const triMax = Math.max(...VARIANTS.map((v) => stats.out[v].triangles));
  ok(triMax <= 5200 && triTotal <= 26000, `mobile-friendly triangle budget (max ${triMax}, total ${triTotal})`, Object.fromEntries(VARIANTS.map((v) => [v, stats.out[v].triangles])));
  ok(
    stats.out.pond.centralMaxY !== null && stats.out.pond.centralMaxY < 0.05,
    `pond centre stays below the small-hole disk (max local y at r<0.72 = ${stats.out.pond.centralMaxY} < hole disk 0.053)`,
    stats.out.pond,
  );
  ok(stats.out.pond.size.x >= 4.15 && stats.out.pond.size.x <= 4.36 && stats.out.pond.size.z >= 4.15 && stats.out.pond.size.z <= 4.36, 'pond radius is 2.15 (4.3 across)', stats.out.pond.size);

  // -----------------------------------------------------------------------
  // 2. Real rendered close-ups, coverage, distinct silhouettes + screenshots.
  // -----------------------------------------------------------------------
  const closeups = {};
  for (let i = 0; i < VARIANTS.length; i++) {
    const v = VARIANTS[i];
    const result = await page.evaluate(({ v, SPECS }) => {
      const D = window.__D;
      const { r, defs, makeState } = D;
      const def = defs.find((d) => d.variant === v);
      const cam = SPECS[v].cam;
      const renderState = (active) => {
        const st = makeState({ active, holeAlive: false, holeX: def.x, holeZ: def.z, holeR: 1.15, roundId: `closeup-${v}-${active.length}` });
        D.load(st);
        D.setCamera(def.x, cam.lookY, def.z, cam.dist, cam.az, cam.elev);
        r.render();
        return D.readBuffer();
      };
      const off = renderState([]);
      const on = renderState([v]);
      let diff = 0;
      let lumSum = 0;
      let lumSq = 0;
      const colorBins = new Set();
      for (let i = 0; i < on.data.length; i += 4) {
        const dr = Math.abs(on.data[i] - off.data[i]);
        const dg = Math.abs(on.data[i + 1] - off.data[i + 1]);
        const db = Math.abs(on.data[i + 2] - off.data[i + 2]);
        if (dr + dg + db > 24) {
          diff += 1;
          const lum = 0.2126 * on.data[i] + 0.7152 * on.data[i + 1] + 0.0722 * on.data[i + 2];
          lumSum += lum;
          lumSq += lum * lum;
          colorBins.add(`${on.data[i] >> 5},${on.data[i + 1] >> 5},${on.data[i + 2] >> 5}`);
        }
      }
      const pixels = on.w * on.h;
      const coverage = diff / pixels;
      const avgLum = diff ? lumSum / diff : 0;
      const variance = diff ? Math.max(0, lumSq / diff - avgLum * avgLum) : 0;
      // Render target once more so the canvas holds the close-up for PNG capture.
      const finalBuf = renderState([v]);
      let nan = 0;
      for (let i = 0; i < finalBuf.data.length; i += 977) if (!Number.isFinite(finalBuf.data[i])) nan += 1;
      return {
        coverage: +coverage.toFixed(4),
        propPixels: diff,
        avgLum: +avgLum.toFixed(1),
        lumStd: +Math.sqrt(variance).toFixed(1),
        colorBins: colorBins.size,
        width: on.w,
        height: on.h,
        nan,
      };
    }, { v, SPECS });
    closeups[v] = result;
    const bytes = await saveCanvas(page, `${String(i + 1).padStart(2, '0')}-${v}.png`);
    ok(
      result.coverage > 0.025 && result.coverage < 0.9 && result.colorBins >= 8 && result.lumStd > 12 && bytes > 12000,
      `${v}: real WebGL render is visible, colourful and non-blank (coverage ${(result.coverage * 100).toFixed(1)}%, ${result.colorBins} colour bins)`,
      { ...result, bytes },
    );
  }
  const coverageVals = Object.values(closeups).map((c) => c.coverage);
  ok(new Set(Object.values(closeups).map((c) => `${c.propPixels}:${c.colorBins}`)).size >= 8, 'each prop renders a distinct silhouette/palette (no fallback cube duplicates)', closeups);

  // -----------------------------------------------------------------------
  // 3. Line-up showcase (desktop + mobile viewport) screenshots.
  // -----------------------------------------------------------------------
  const lineupStats = await page.evaluate(({ VARIANTS, SPECS }) => {
    const D = window.__D;
    const { r, defs, makeState } = D;
    const st = makeState({ active: VARIANTS, holeAlive: false, holeX: -18.4, holeZ: 14.2, holeR: 1.15, roundId: 'lineup-all' });
    D.load(st);
    D.setCamera(-18.4, 1.15, 14.3, 23.5, 0.72, 0.6);
    r.render();
    const on = D.readBuffer();
    const offState = makeState({ active: [], holeAlive: false, holeX: -18.4, holeZ: 14.2, holeR: 1.15, roundId: 'lineup-off' });
    D.load(offState);
    D.setCamera(-18.4, 1.15, 14.3, 23.5, 0.72, 0.6);
    r.render();
    const off = D.readBuffer();
    let diff = 0;
    for (let i = 0; i < on.data.length; i += 4) {
      if (Math.abs(on.data[i] - off.data[i]) + Math.abs(on.data[i + 1] - off.data[i + 1]) + Math.abs(on.data[i + 2] - off.data[i + 2]) > 24) diff += 1;
    }
    // Restore all-props view for capture.
    D.load(st);
    D.setCamera(-18.4, 1.15, 14.3, 23.5, 0.72, 0.6);
    r.render();
    return { coverage: +(diff / (on.w * on.h)).toFixed(4), views: defs.map((d) => r.views.get(d.id)?.group.visible), width: on.w, height: on.h };
  }, { VARIANTS, SPECS });
  const lineupBytes = await saveCanvas(page, '10-lineup-all-9.png');
  ok(lineupStats.coverage > 0.04 && lineupStats.views.every(Boolean) && lineupBytes > 15000, 'all 9 props render together in one real city scene', { ...lineupStats, bytes: lineupBytes });

  await page.setViewportSize({ width: 390, height: 844 });
  const mobileStats = await page.evaluate(({ VARIANTS, SPECS }) => {
    const D = window.__D;
    const { r, makeState } = D;
    r.resize(390, 844);
    const st = makeState({ active: VARIANTS, holeAlive: false, holeX: -18.4, holeZ: 14.2, holeR: 1.15, roundId: 'lineup-mobile' });
    D.load(st);
    D.setCamera(-18.6, 1.15, 14.2, 62, 0.14, 0.82);
    r.render();
    const buf = D.readBuffer();
    return { width: buf.w, height: buf.h };
  }, { VARIANTS, SPECS });
  const mobileBytes = await saveCanvas(page, '11-lineup-mobile.png');
  ok(mobileStats.width === 390 && mobileStats.height === 844 && mobileBytes > 12000, 'mobile portrait viewport renders the same props without errors', { ...mobileStats, bytes: mobileBytes });
  await page.setViewportSize({ width: 1024, height: 700 });
  await page.evaluate(() => window.__game.renderer.resize(1024, 700));

  // -----------------------------------------------------------------------
  // 4. Small hole (r=0.92) can roll over props; pond keeps the black hole visible.
  // -----------------------------------------------------------------------
  async function smallHoleCoverage(page, variant) {
    return await page.evaluate(({ variant, SPECS }) => {
      const D = window.__D;
      const { r, defs, makeState, surfaceAt } = D;
      const def = defs.find((d) => d.variant === variant);
      const cam = SPECS[variant].cam;
      const holeR = 0.92;
      const renderHole = (alive) => {
        const st = makeState({ active: [variant], holeAlive: alive, holeX: def.x, holeZ: def.z, holeR, roundId: `small-hole-${variant}-${alive}` });
        D.load(st);
        for (let i = 0; i < 8; i++) r.sync(st, [], 1 / 60, 1 / 60);
        D.setCamera(def.x, cam.lookY, def.z, cam.dist, cam.az, cam.elev);
        r.render();
        const buf = D.readBuffer();
        r.render();
        return { buf, st };
      };
      const off = renderHole(false);
      const on = renderHole(true);
      const sy = surfaceAt(def.x, def.z);
      const diskY = sy + 0.03 + 0.025 * holeR;
      const diskR = holeR * 1.03;
      let total = 0;
      let visible = 0;
      let dark = 0;
      const sampleR = diskR * 0.84;
      const step = 0.11;
      for (let dz = -sampleR; dz <= sampleR + 1e-6; dz += step) {
        for (let dx = -sampleR; dx <= sampleR + 1e-6; dx += step) {
          if (dx * dx + dz * dz > sampleR * sampleR) continue;
          const pOff = D.sampleWorld(off.buf, def.x + dx, diskY, def.z + dz);
          const pOn = D.sampleWorld(on.buf, def.x + dx, diskY, def.z + dz);
          if (!pOff || !pOn) continue;
          total += 1;
          const diff = (pOff.r - pOn.r) + (pOff.g - pOn.g) + (pOff.b - pOn.b);
          if (pOn.lum < 82 && diff > 22) visible += 1;
          if (pOn.lum < 60) dark += 1;
        }
      }
      const view = r.views.get(def.id);
      const hv = r.getHoleView('player');
      const result = {
        variant,
        total,
        visible,
        fraction: total ? +(visible / total).toFixed(3) : 0,
        darkFraction: total ? +(dark / total).toFixed(3) : 0,
        pondVisible: view?.group.visible,
        pondOccluded: view?.occluded,
        pondSinking: Boolean(r.entityRuntime.get(def.id)?.sink),
        holeBodyVisible: Boolean(hv?.body.visible),
        holeLabelVisible: Boolean(hv?.label.visible),
      };
      // Leave the hole-on render on the canvas for optional capture.
      renderHole(true);
      return result;
    }, { variant, SPECS });
  }
  const holeChecks = {};
  for (const v of VARIANTS) {
    const res = await smallHoleCoverage(page, v);
    holeChecks[v] = res;
    ok(
      res.total > 30 && res.visible > 0 && res.holeBodyVisible && res.holeLabelVisible && res.pondVisible && !res.pondOccluded && !res.pondSinking,
      `${v}: a small r=0.92 hole crossing the prop never disappears completely (${res.visible}/${res.total} sampled hole pixels visible)`,
      res,
    );
  }
  ok(
    holeChecks.pond.fraction >= 0.55,
    `pond: small hole rolling on the pond centre keeps most of the black-hole disk visible (${(holeChecks.pond.fraction * 100).toFixed(1)}% sampled pixels)`,
    holeChecks.pond,
  );

  // Also verify the same small-hole overlap from the real gameplay follow camera
  // (no custom beauty camera) so map integration stays readable in actual play.
  const gameplayHole = {};
  for (const v of VARIANTS) {
    gameplayHole[v] = await page.evaluate(({ variant }) => {
      const D = window.__D;
      const { r, defs, makeState, surfaceAt } = D;
      const def = defs.find((d) => d.variant === variant);
      const holeR = 0.92;
      const renderPlay = (alive) => {
        const st = makeState({ active: [variant], holeAlive: alive, holeX: def.x, holeZ: def.z, holeR, roundId: `play-hole-${variant}-${alive}` });
        D.load(st);
        for (let i = 0; i < 10; i++) r.sync(st, [], 1 / 60, 1 / 60);
        r.render();
        return D.readBuffer();
      };
      const off = renderPlay(false);
      const on = renderPlay(true);
      const diskY = surfaceAt(def.x, def.z) + 0.03 + 0.025 * holeR;
      const diskR = holeR * 1.03;
      const sampleR = diskR * 0.84;
      let total = 0;
      let visible = 0;
      for (let dz = -sampleR; dz <= sampleR + 1e-6; dz += 0.11) {
        for (let dx = -sampleR; dx <= sampleR + 1e-6; dx += 0.11) {
          if (dx * dx + dz * dz > sampleR * sampleR) continue;
          const pOff = D.sampleWorld(off, def.x + dx, diskY, def.z + dz);
          const pOn = D.sampleWorld(on, def.x + dx, diskY, def.z + dz);
          if (!pOff || !pOn) continue;
          total += 1;
          const diff = (pOff.r - pOn.r) + (pOff.g - pOn.g) + (pOff.b - pOn.b);
          if (pOn.lum < 82 && diff > 22) visible += 1;
        }
      }
      const view = r.views.get(def.id);
      const hv = r.getHoleView('player');
      return {
        variant,
        total,
        visible,
        fraction: total ? +(visible / total).toFixed(3) : 0,
        holeVisible: Boolean(hv?.container.visible && hv?.label.visible),
        propVisible: Boolean(view?.group.visible && !view?.occluded),
        cameraDist: r.getCameraInfo().dist,
      };
    }, { variant: v });
  }
  for (const v of VARIANTS) {
    const g = gameplayHole[v];
    ok(
      g.visible > 0 && g.holeVisible && g.propVisible,
      `${v}: gameplay follow camera also keeps part of the small hole visible while crossing (${g.visible}/${g.total})`,
      g,
    );
  }

  // Keep the pond + small hole frame as a screenshot.
  await page.evaluate(({ SPECS }) => {
    const D = window.__D;
    const { defs, makeState, r } = D;
    const def = defs.find((d) => d.variant === 'pond');
    const st = makeState({ active: ['pond'], holeAlive: true, holeX: def.x, holeZ: def.z, holeR: 0.92, roundId: 'pond-small-hole-shot' });
    D.load(st);
    for (let i = 0; i < 8; i++) r.sync(st, [], 1 / 60, 1 / 60);
    D.setCamera(def.x, 1.15, def.z, 11.6, 0.72, 0.58);
    r.render();
  }, { SPECS });
  await saveCanvas(page, '12-pond-small-hole.png');

  // Walk the small hole across the pond from west to east and sample every position.
  const pondWalk = await page.evaluate(({ SPECS }) => {
    const D = window.__D;
    const { r, defs, makeState, surfaceAt } = D;
    const def = defs.find((d) => d.variant === 'pond');
    const cam = SPECS.pond.cam;
    const holeR = 0.92;
    const offState = makeState({ active: ['pond'], holeAlive: false, holeX: def.x, holeZ: def.z, holeR, roundId: 'pond-walk-off' });
    D.load(offState);
    D.setCamera(def.x, cam.lookY, def.z, cam.dist, cam.az, cam.elev);
    r.render();
    const offBuf = D.readBuffer();
    const steps = [-2.5, -1.25, 0, 1.25, 2.5];
    const rows = [];
    for (let i = 0; i < steps.length; i++) {
      const hx = def.x + steps[i];
      const st = makeState({ active: ['pond'], holeAlive: true, holeX: hx, holeZ: def.z, holeR, roundId: `pond-walk-${i}` });
      D.load(st);
      const hv = r.getHoleView('player');
      D.setCamera(def.x, cam.lookY, def.z, cam.dist, cam.az, cam.elev);
      r.render();
      const onBuf = D.readBuffer();
      const diskY = surfaceAt(hx, def.z) + 0.03 + 0.025 * holeR;
      const diskR = holeR * 1.03;
      const sampleR = diskR * 0.84;
      let total = 0;
      let visible = 0;
      for (let dz = -sampleR; dz <= sampleR; dz += 0.13) {
        for (let dx = -sampleR; dx <= sampleR; dx += 0.13) {
          if (dx * dx + dz * dz > sampleR * sampleR) continue;
          const pOff = D.sampleWorld(offBuf, hx + dx, diskY, def.z + dz);
          const pOn = D.sampleWorld(onBuf, hx + dx, diskY, def.z + dz);
          if (!pOff || !pOn) continue;
          total += 1;
          if (pOn.lum < 82 && (pOff.r - pOn.r) + (pOff.g - pOn.g) + (pOff.b - pOn.b) > 22) visible += 1;
        }
      }
      const view = r.views.get(def.id);
      rows.push({
        dx: steps[i],
        fraction: total ? +(visible / total).toFixed(3) : 0,
        visible,
        total,
        pondVisible: view?.group.visible,
        pondSinking: Boolean(r.entityRuntime.get(def.id)?.sink),
        holeVisible: Boolean(hv?.container.visible && hv?.label.visible),
      });
    }
    return rows;
  }, { SPECS });
  ok(
    pondWalk.every((row) => row.visible > 0 && row.pondVisible && !row.pondSinking && row.holeVisible),
    'pond: a small hole can walk across the entire pond with the hole + pond both still visible',
    pondWalk,
  );
  ok(pondWalk[2].fraction >= 0.55, `pond: at pond centre the walked-over hole is clearly visible (${(pondWalk[2].fraction * 100).toFixed(1)}%)`, pondWalk);

  // -----------------------------------------------------------------------
  // 5. Swallow/sink: whole merged group sinks, then disappears completely.
  // -----------------------------------------------------------------------
  const sinkResults = await page.evaluate(({ VARIANTS }) => {
    const D = window.__D;
    const { r, defs, makeState } = D;
    const DT = 1 / 60;
    const out = {};
    for (const v of VARIANTS) {
      const def = defs.find((d) => d.variant === v);
      const state = makeState({ active: [v], holeAlive: false, holeX: def.x, holeZ: def.z, holeR: def.size + 0.25, roundId: `sink-${v}` });
      D.load(state);
      const view = r.views.get(def.id);
      const rt = r.entityRuntime.get(def.id);
      const startY = view.group.position.y;
      const startRotY = view.group.rotation.y;
      const childBefore = view.group.children.length;
      const childLocal = view.group.children[0].position.toArray();
      const eatState = makeState({ active: [], holeAlive: false, holeX: def.x, holeZ: def.z, holeR: def.size + 0.25, roundId: `sink-${v}` });
      const ev = {
        type: 'eat',
        holeId: 'player',
        entityId: def.id,
        kind: def.kind,
        variant: def.variant,
        x: def.x,
        z: def.z,
        basePoints: def.score,
        points: def.score,
        multiplier: 1,
        combo: 1,
        toX: def.x + 0.35,
        toZ: def.z - 0.2,
        size: def.size,
        color: def.color,
        color2: def.color2,
      };
      r.sync(eatState, [ev], DT, DT);
      const immediate = {
        activeState: eatState.entities[def.id].active,
        sink: Boolean(rt.sink),
        visible: view.group.visible,
        children: view.group.children.length,
        ghost: view.occluded,
      };
      for (let i = 0; i < 17; i++) r.sync(eatState, [], DT, DT);
      const mid = {
        sink: Boolean(rt.sink),
        visible: view.group.visible,
        yBelow: +(view.group.position.y - startY).toFixed(3),
        scale: +view.group.scale.x.toFixed(3),
        rotYDeg: +(((view.group.rotation.y - startRotY) * 180) / Math.PI).toFixed(1),
        rotZ: +view.group.rotation.z.toFixed(3),
        movedXZ: +Math.hypot(view.group.position.x - def.x, view.group.position.z - def.z).toFixed(3),
        children: view.group.children.length,
        childStillLocal: view.group.children[0].position.toArray().every((n, idx) => Math.abs(n - childLocal[idx]) < 1e-6) && childBefore === 1,
        ghost: view.occluded,
      };
      for (let i = 0; i < 24; i++) r.sync(eatState, [], DT, DT);
      const end = {
        sink: Boolean(rt.sink),
        visible: view.group.visible,
        scale: view.group.scale.x,
        rotX: view.group.rotation.x,
        rotZ: view.group.rotation.z,
        ghost: view.occluded,
        inObjectsLayer: r.objectsLayer.children.includes(view.group),
        children: view.group.children.length,
      };
      out[v] = { immediate, mid, end };
    }
    return out;
  }, { VARIANTS });

  for (const v of VARIANTS) {
    const s = sinkResults[v];
    ok(
      s.immediate.sink && s.immediate.visible && s.immediate.children === 1 && !s.immediate.ghost && s.mid.sink && s.mid.visible && s.mid.yBelow < -0.15 && s.mid.scale > 0.05 && s.mid.scale < 0.85 && Math.abs(s.mid.rotYDeg) > 30 && Math.abs(s.mid.rotZ) > 0.05 && s.mid.movedXZ > 0.05 && s.mid.children === 1 && s.mid.childStillLocal && !s.mid.ghost,
      `${v}: swallow starts a whole-group sink (merged mesh stays attached while the group spins/drops/shrinks)`,
      s,
    );
    ok(
      !s.end.sink && !s.end.visible && s.end.scale === 1 && s.end.rotX === 0 && s.end.rotZ === 0 && !s.end.ghost && s.end.inObjectsLayer && s.end.children === 1,
      `${v}: after the sink animation the entire group is hidden/cleaned with no leftover ghost`,
      s.end,
    );
  }

  // Mid-sink visual captures for pond and ice cart.
  for (const [v, fileName] of [['pond', '13-pond-sinking.png'], ['ice_cart', '14-ice-cart-sinking.png']]) {
    await page.evaluate(({ v, SPECS }) => {
      const D = window.__D;
      const { r, defs, makeState } = D;
      const def = defs.find((d) => d.variant === v);
      const cam = SPECS[v].cam;
      const holeR = def.size + 0.25;
      const state = makeState({ active: [v], holeAlive: true, holeX: def.x, holeZ: def.z, holeR, roundId: `sink-shot-${v}` });
      D.load(state);
      for (let i = 0; i < 4; i++) r.sync(state, [], 1 / 60, 1 / 60);
      const eatState = makeState({ active: [], holeAlive: true, holeX: def.x, holeZ: def.z, holeR, roundId: `sink-shot-${v}` });
      const ev = {
        type: 'eat', holeId: 'player', entityId: def.id, kind: def.kind, variant: def.variant,
        x: def.x, z: def.z, basePoints: def.score, points: def.score, multiplier: 1, combo: 1,
        toX: def.x, toZ: def.z, size: def.size, color: def.color, color2: def.color2,
      };
      r.sync(eatState, [ev], 1 / 60, 1 / 60);
      for (let i = 0; i < 15; i++) r.sync(eatState, [], 1 / 60, 1 / 60);
      if (v === 'pond') D.setCamera(def.x, 1.1, def.z, 12.2, 0.72, 0.58);
      else D.setCamera(def.x, cam.lookY, def.z, cam.dist, cam.az, cam.elev);
      r.render();
    }, { v, SPECS });
    const bytes = await saveCanvas(page, fileName);
    ok(bytes > 12000, `${v}: mid-sink screenshot captured`, { bytes });
  }

  ok(errors.length === 0, 'no runtime errors across all rendering, hole and swallow scenarios', errors);

  report = {
    generatedAt: new Date().toISOString(),
    browser: await browser.version(),
    outputDir: OUT,
    specs: SPECS,
    variants: VARIANTS,
    stats: stats.out,
    triangleTotal: triTotal,
    closeups,
    lineup: { ...lineupStats, bytes: lineupBytes },
    mobile: { ...mobileStats, bytes: mobileBytes },
    smallHole: holeChecks,
    gameplayHole,
    pondWalk,
    sink: sinkResults,
    screenshots,
    passed,
  };
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  const lines = [];
  lines.push('# District props renderer verification');
  lines.push('');
  lines.push(`- Generated: ${report.generatedAt}`);
  lines.push(`- Browser: ${report.browser}`);
  lines.push(`- Output dir: \`${OUT}\``);
  lines.push(`- Passed checks: ${passed}`);
  lines.push('');
  lines.push('| Variant | Triangles | Size X×Z×H | Colors | Close-up coverage | Small-hole visible | Sink |');
  lines.push('|---|---:|---|---:|---:|---:|---|');
  for (const v of VARIANTS) {
    const s = stats.out[v];
    const c = closeups[v];
    const h = holeChecks[v];
    lines.push(
      `| ${v} | ${s.triangles} | ${s.size.x}×${s.size.z}×${s.size.y} | ${s.uniqueColors} | ${(c.coverage * 100).toFixed(1)}% | ${h.visible}/${h.total} (${(h.fraction * 100).toFixed(1)}%) | ${sinkResults[v].end.visible ? 'still visible' : 'hidden, ghost-free'} |`,
    );
  }
  lines.push('');
  lines.push('## Screenshots');
  for (const shot of screenshots) lines.push(`- \`${path.join(OUT, shot.name)}\` (${shot.bytes} bytes)`);
  lines.push('');
  lines.push('## Notes');
  lines.push('- All 9 models are single merged GeoBag meshes sharing VERTEX_MAT (1 draw call each, no textures/sprites/text).');
  lines.push(`- Pond centre r<0.72 max local y = ${stats.out.pond.centralMaxY} (below small-hole disk y≈0.053); small-hole walk fractions: ${pondWalk.map((r) => r.fraction).join(', ')}.`);
  lines.push(`- Sink animation tested for all 9: whole group rotates/scales/drops and becomes hidden with zero ghost leftover.`);
  fs.writeFileSync(path.join(OUT, 'report.md'), lines.join('\n') + '\n');

  console.log(`\nDISTRICTS RENDERER PASS — ${passed} checks`);
  console.log(`Screenshots + report: ${OUT}`);
} finally {
  if (browser) await browser.close();
  await vite.close();
}
