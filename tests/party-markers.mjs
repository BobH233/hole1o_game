// PartyMarkers regressions: pooled models, tick-driven animation (paused = frozen),
// surfaceY placement, expiry, clearing, disposal, and a real WebGL render smoke check.
// Usage: node tests/party-markers.mjs
import * as THREE from 'three';
import { chromium } from 'playwright-core';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
let passed = 0;

function ok(cond, message, detail) {
  if (!cond) {
    const extra = detail === undefined ? '' : `\n  detail: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
    throw new Error(`ASSERT FAILED: ${message}${extra}`);
  }
  passed += 1;
  console.log(`  ✓ ${message}`);
}

function makeState(overrides = {}) {
  return {
    markers: [
      { id: 'g-marker', kind: 'game', x: 12.5, z: -18.2, expiresTick: 520 },
      { id: 'p-marker', kind: 'penalty', x: -28.4, z: 9.6, expiresTick: 520 },
    ],
    candies: [
      { id: 'c1', owner: 'p1', x: 40.2, z: 4.1, untilTick: 260 },
      { id: 'c2', owner: 'p1', x: 82.4, z: 35.2, untilTick: 260 },
      { id: 'c3', owner: 'p2', x: -40.5, z: -50.5, untilTick: 260 },
      { id: 'c4', owner: 'p2', x: 2.5, z: 2.5, untilTick: 260 },
    ],
    ...overrides,
  };
}

function snapshotItem(group) {
  const snap = [];
  group.traverse((obj) => {
    snap.push([
      obj.name,
      obj.visible,
      ...obj.position.toArray(),
      ...obj.rotation.toArray().slice(0, 3),
      ...obj.scale.toArray(),
    ]);
  });
  return snap;
}

const vite = await createServer({
  root: ROOT,
  configFile: false,
  logLevel: 'silent',
  server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false, watch: null },
  plugins: [
    {
      name: 'party-test-entry',
      resolveId(id) {
        if (id === 'virtual:party-test-entry') return '\0virtual:party-test-entry';
        return null;
      },
      load(id) {
        if (id === '\0virtual:party-test-entry') {
          return [
            "import * as THREE from 'three';",
            "import { PartyMarkers } from '/src/game/render/partyMarkers.ts';",
            "import { surfaceY } from '/src/game/sim/layout.ts';",
            'window.__partyTest = { THREE, PartyMarkers, surfaceY };',
          ].join('\n');
        }
        return null;
      },
      configureServer(server) {
        server.middlewares.use('/__party_test.html', async (req, res) => {
          try {
            const raw = [
              '<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"><style>html,body{margin:0;background:#000}canvas{display:block}</style></head>',
              '<body><script type="module" src="/@id/virtual:party-test-entry"></script></body></html>',
            ].join('');
            const html = await server.transformIndexHtml(req.originalUrl, raw);
            res.statusCode = 200;
            res.setHeader('Content-Type', 'text/html');
            res.end(html);
          } catch (err) {
            res.statusCode = 500;
            res.end(String(err));
          }
        });
      },
    },
  ],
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
  // =========================================================================
  // 1. Module / scene-graph behavior in Node through Vite SSR
  // =========================================================================
  const { PartyMarkers } = await vite.ssrLoadModule('/src/game/render/partyMarkers.ts');
  const { surfaceY } = await vite.ssrLoadModule('/src/game/sim/layout.ts');

  {
    const scene = new THREE.Scene();
    const markers = new PartyMarkers(scene);
    const root = scene.getObjectByName('party-markers');
    ok(root instanceof THREE.Group && root === markers.root, 'constructor attaches a named party-markers root');
    ok(root.parent === scene, 'root is parented to the provided scene');
    ok(root.visible === false && root.children.length === 0, 'initially empty and hidden');

    // Clear / undefined is harmless before any state was shown.
    markers.sync(undefined, 10);
    ok(root.visible === false && root.children.length === 0, 'undefined state before first sync stays empty');

    const state = makeState();
    markers.sync(state, 120);
    ok(root.visible === true, 'root becomes visible with active markers/candies');
    const items = root.children.filter((c) => c.visible);
    ok(items.length === 6, 'renders 2 markers and 4 candies', { visible: items.length });
    const gameGroup = root.getObjectByName('party-marker:game:g-marker');
    const penaltyGroup = root.getObjectByName('party-marker:penalty:p-marker');
    const candyGroup = root.getObjectByName('party-candy:c1');
    ok(gameGroup && penaltyGroup && candyGroup, 'active items have stable descriptive names');

    // Placement uses surfaceY at road, beach, boardwalk/pier and block coordinates.
    const placements = [
      [gameGroup, 12.5, -18.2],
      [penaltyGroup, -28.4, 9.6],
      [candyGroup, 40.2, 4.1],
      [root.getObjectByName('party-candy:c2'), 82.4, 35.2],
      [root.getObjectByName('party-candy:c3'), -40.5, -50.5],
      [root.getObjectByName('party-candy:c4'), 2.5, 2.5],
    ];
    const heights = new Set();
    for (const [group, x, z] of placements) {
      const sy = surfaceY(x, z);
      heights.add(sy);
      ok(
        Math.abs(group.position.x - x) < 1e-9 &&
          Math.abs(group.position.z - z) < 1e-9 &&
          Math.abs(group.position.y - sy) < 1e-9,
        `${group.name} sits at (${x}, surfaceY=${sy}, ${z})`,
        group.position.toArray(),
      );
    }
    ok(heights.size >= 3, 'test placements cross distinct ground heights', [...heights]);

    // Models are solid 3D meshes with shadows and compact ground pads.
    const gameDie = gameGroup.getObjectByName('party-game-die');
    const penaltyBox = penaltyGroup.getObjectByName('party-penalty-box');
    const penaltyLid = penaltyGroup.getObjectByName('party-penalty-lid');
    const candySweet = candyGroup.getObjectByName('party-candy-sweet');
    ok(gameDie && gameDie.isMesh && gameDie.castShadow, 'game marker has a shadow-casting coloured die mesh');
    ok(penaltyBox && penaltyBox.isMesh && penaltyBox.castShadow, 'penalty marker has a shadow-casting gift-box mesh');
    ok(penaltyLid && penaltyLid.isMesh && penaltyLid.castShadow, 'penalty marker has a separate shadow-casting lid');
    ok(candySweet && candySweet.isMesh && candySweet.castShadow, 'candy has a shadow-casting wrapped-sweet mesh');
    for (const [group, kind] of [[gameGroup, 'game'], [penaltyGroup, 'penalty'], [candyGroup, 'candy']]) {
      const ring = group.getObjectByName(`party-${kind}-ring`);
      const shadow = group.getObjectByName(`party-${kind}-shadow`);
      ok(ring && ring.isMesh && shadow && shadow.isMesh, `${kind} has a ground ring and soft contact shadow`);
      const worldRadius = ring.scale.x;
      ok(worldRadius < 0.92 + 0.3, `${kind} ground ring (${worldRadius}) fits inside the minimum trigger distance hole.r + 0.3`);
      let meshCount = 0;
      group.traverse((o) => { if (o.isMesh) meshCount += 1; });
      ok(meshCount <= 6, `${kind} pooled item stays lightweight (${meshCount} meshes)`);
    }

    // Sharing: pooled items reuse the same template geometries/materials.
    const geometrySet = new Set();
    const materialSet = new Set();
    root.traverse((o) => {
      if (!o.isMesh) return;
      geometrySet.add(o.geometry);
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) materialSet.add(m);
    });
    ok(geometrySet.size <= 12, `shared asset geometries stay small (${geometrySet.size})`);
    ok(materialSet.size <= 14, `shared asset materials stay small (${materialSet.size})`);

    // Tick-driven animation: same tick = identical pose (paused match), advancing tick moves.
    const before = new Map(root.children.map((g) => [g.name, snapshotItem(g)]));
    markers.sync(makeState(), 120);
    markers.sync(state, 120);
    let frozen = true;
    for (const g of root.children) {
      if (JSON.stringify(snapshotItem(g)) !== JSON.stringify(before.get(g.name))) frozen = false;
    }
    ok(frozen, 'paused sync (unchanged 20 Hz tick) holds every transform exactly');

    markers.sync(state, 120.05);
    let moved = false;
    for (const g of root.children) {
      if (JSON.stringify(snapshotItem(g)) !== JSON.stringify(before.get(g.name))) moved = true;
    }
    ok(moved, 'fractional tick advance animates markers deterministically');

    // Expiry + fade-out in the last 8 ticks.
    const expiring = makeState({
      markers: [{ id: 'short', kind: 'game', x: 0, z: 0, expiresTick: 200 }],
      candies: [{ id: 'short-candy', owner: 'p1', x: 1, z: 0, untilTick: 200 }],
    });
    markers.sync(expiring, 191);
    const shortGame = root.getObjectByName('party-marker:game:short');
    ok(shortGame && shortGame.visible && shortGame.scale.x === 1, 'marker is full-size before its fade window');
    markers.sync(expiring, 196);
    ok(shortGame && shortGame.visible && shortGame.scale.x > 0 && shortGame.scale.x < 1, 'marker gently shrinks in its final ticks');
    markers.sync(expiring, 200);
    ok(!shortGame.visible && !root.getObjectByName('party-candy:short-candy').visible, 'expired marker and candy disappear at their expiry tick');
    markers.sync(expiring, 250);
    ok(root.children.every((g) => !g.visible), 'expired state leaves no visible pooled item');

    // Clearing and pooling: new ids reuse the previous objects, repeated cycles do not grow.
    const pooledBefore = [...root.children];
    const childCount = root.children.length;
    markers.sync(undefined, 260);
    ok(root.visible === false && root.children.every((g) => !g.visible), 'undefined clears all active visuals');
    markers.sync(makeState({
      markers: [
        { id: 'g2', kind: 'game', x: 6, z: 6, expiresTick: 999 },
        { id: 'p2', kind: 'penalty', x: -6, z: 6, expiresTick: 999 },
      ],
      candies: [
        { id: 'd1', owner: 'p1', x: 1, z: 1, untilTick: 999 },
        { id: 'd2', owner: 'p1', x: 2, z: 1, untilTick: 999 },
        { id: 'd3', owner: 'p2', x: 3, z: 1, untilTick: 999 },
        { id: 'd4', owner: 'p2', x: 4, z: 1, untilTick: 999 },
      ],
    }), 260);
    ok(root.children.length === childCount, 'pool size matches the previous peak', { before: childCount, after: root.children.length });
    const visibleNow = root.children.filter((c) => c.visible);
    ok(visibleNow.length === 6 && visibleNow.every((g) => pooledBefore.includes(g)), 'new ids recycle pooled groups instead of allocating');
    for (let i = 0; i < 20; i++) {
      markers.sync(undefined, 300 + i);
      markers.sync(makeState(), 300 + i);
    }
    ok(root.children.length === childCount, 'repeated clear/resync cycles never grow the scene graph');

    // Resource disposal.
    const disposeCounts = new Map();
    const watch = (res) => {
      if (!res || disposeCounts.has(res)) return;
      disposeCounts.set(res, 0);
      res.addEventListener('dispose', () => disposeCounts.set(res, disposeCounts.get(res) + 1));
    };
    const geos = new Set();
    const mats = new Set();
    const texs = new Set();
    root.traverse((o) => {
      if (!o.isMesh) return;
      geos.add(o.geometry);
      const list = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of list) {
        mats.add(m);
        if (m.map) texs.add(m.map);
      }
    });
    for (const g of geos) watch(g);
    for (const m of mats) watch(m);
    for (const t of texs) watch(t);
    const watched = disposeCounts.size;
    ok(watched >= 12, 'dispose test observes geometries, materials and the shadow texture', watched);
    markers.dispose();
    ok(root.parent === null && root.children.length === 0, 'dispose detaches and empties the root');
    ok(scene.getObjectByName('party-markers') === undefined, 'disposed root is gone from the scene');
    let allDisposedOnce = true;
    for (const count of disposeCounts.values()) if (count !== 1) allDisposedOnce = false;
    ok(allDisposedOnce, 'every unique geometry, material and texture is disposed exactly once');
    markers.dispose();
    markers.sync(state, 400);
    let stillOnce = true;
    for (const count of disposeCounts.values()) if (count !== 1) stillOnce = false;
    ok(stillOnce && scene.getObjectByName('party-markers') === undefined, 'double dispose and later sync are safe no-ops');
  }

  // =========================================================================
  // 2. Real headless WebGL render: models are visible and colour-distinct
  // =========================================================================
  browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--ignore-gpu-blocklist', '--enable-webgl', '--enable-unsafe-swiftshader', '--disable-gpu-sandbox', '--mute-audio'],
  });
  const page = await browser.newPage({ viewport: { width: 840, height: 560 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
  await page.goto(`http://127.0.0.1:${port}/__party_test.html`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => Boolean(window.__partyTest), null, { timeout: 15000 });

  const renderStats = await page.evaluate(() => {
    const { THREE, PartyMarkers, surfaceY } = window.__partyTest;
    const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    renderer.setSize(840, 560);
    renderer.setPixelRatio(1);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.toneMapping = THREE.NeutralToneMapping;
    renderer.toneMappingExposure = 1.05;
    document.body.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#9fd4f2');
    const hemi = new THREE.HemisphereLight(0xffffff, 0x7a6a9a, 1.15);
    scene.add(hemi);
    const sun = new THREE.DirectionalLight(0xfff3dd, 2.5);
    sun.position.set(-6, 12, 7);
    sun.castShadow = true;
    sun.shadow.mapSize.set(1024, 1024);
    sun.shadow.camera.left = -10;
    sun.shadow.camera.right = 10;
    sun.shadow.camera.top = 10;
    sun.shadow.camera.bottom = -10;
    scene.add(sun);

    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(40, 40),
      new THREE.MeshStandardMaterial({ color: '#b9c7bd', roughness: 0.95 }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = 0.035;
    ground.receiveShadow = true;
    scene.add(ground);

    const camera = new THREE.PerspectiveCamera(34, 840 / 560, 0.1, 100);
    camera.position.set(0.3, 6.6, 10.8);
    camera.lookAt(0, 1.0, 0);

    const markers = new PartyMarkers(scene);
    const state = {
      markers: [
        { id: 'g', kind: 'game', x: -2.8, z: 0, expiresTick: 999 },
        { id: 'p', kind: 'penalty', x: 0, z: 0, expiresTick: 999 },
      ],
      candies: [
        { id: 'c1', owner: 'p1', x: 2.5, z: -0.4, untilTick: 999 },
        { id: 'c2', owner: 'p1', x: 3.4, z: 0.7, untilTick: 999 },
      ],
    };
    markers.sync(state, 200);
    renderer.render(scene, camera);
    const gl = renderer.getContext();
    const w = 840;
    const h = 560;
    const pixels = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);

    let purple = 0;
    let pink = 0;
    let bright = 0;
    let nonBg = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const r = pixels[i];
      const g = pixels[i + 1];
      const b = pixels[i + 2];
      if (Math.abs(r - 159) + Math.abs(g - 212) + Math.abs(b - 242) > 35) nonBg += 1;
      if (b > 130 && r > 70 && b > g + 35 && r > g + 5) purple += 1;
      if (r > 190 && b > 100 && r > g + 45) pink += 1;
      if (Math.max(r, g, b) > 200 && Math.max(r, g, b) - Math.min(r, g, b) > 70) bright += 1;
    }

    const canvas = renderer.domElement;
    const dataUrl = canvas.toDataURL('image/png');

    // Dispose must clean the rendered scene too.
    markers.dispose();
    renderer.render(scene, camera);
    const rootGone = scene.getObjectByName('party-markers') === undefined;
    renderer.dispose();
    return { purple, pink, bright, nonBg, width: w, height: h, rootGone, dataUrl, surfaceYAtZero: surfaceY(0, 0) };
  });

  ok(errors.length === 0, 'browser render produced no console/page errors', errors);
  ok(renderStats.rootGone, 'dispose removes the rendered root from the live scene');
  ok(renderStats.nonBg > 20000, 'rendered frame contains scene and models', { nonBg: renderStats.nonBg });
  ok(renderStats.purple > 400, 'purple prank gift box is visibly rendered', { purple: renderStats.purple });
  ok(renderStats.pink > 300, 'bright pink candy is visibly rendered', { pink: renderStats.pink });
  ok(renderStats.bright > 1200, 'vivid party models/rings stand out from the city ground', { bright: renderStats.bright });
  ok(renderStats.dataUrl.startsWith('data:image/png;base64,'), 'rendered frame captures to PNG without WebGL errors');

  console.log(`\n[party-markers] ${passed} checks passed`);
} finally {
  if (browser) await browser.close();
  await vite.close();
}
