// Independent verification for the round-build rounded-box template cache.
// Phase 1 (Node + Vite SSR): compares GeoBag.rbox / coloredGeometry output against
// the pre-optimization baseline implementation byte-for-byte (attributes, colours,
// transforms, translations, groups), plus deep-copy isolation, cache limits,
// LRU order, oversized bypass, nested scopes and public colouredGeometry ownership.
// Phase 2 (real headless Chrome): verifies the real renderer's synchronous round
// build uses the cache, stays within the 64-entry/byte budget, releases templates
// after normal and throwing builds, and applies a layout only once per setLayout+loadRound.
//
// Usage: node tests/geometry-cache.mjs
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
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

function arrayBytes(array) {
  return Buffer.from(array.buffer, array.byteOffset, array.byteLength);
}

function totalAttributeBytes(geometry) {
  let bytes = 0;
  for (const key of Object.keys(geometry.attributes)) bytes += geometry.attributes[key].array.byteLength;
  if (geometry.index) bytes += geometry.index.array.byteLength;
  return bytes;
}

function assertSameGeometry(actual, expected, label) {
  if (!actual || !expected) throw new Error(`${label}: missing geometry`);
  if (actual === expected) throw new Error(`${label}: expected an independent geometry`);
  const aKeys = Object.keys(actual.attributes).sort();
  const eKeys = Object.keys(expected.attributes).sort();
  ok(JSON.stringify(aKeys) === JSON.stringify(eKeys), `${label}: same attribute set`, { actual: aKeys, expected: eKeys });
  for (const key of aKeys) {
    const a = actual.attributes[key];
    const e = expected.attributes[key];
    ok(
      a.itemSize === e.itemSize &&
        a.count === e.count &&
        a.normalized === e.normalized &&
        a.array.constructor.name === e.array.constructor.name &&
        a.array.length === e.array.length,
      `${label}: ${key} attribute layout matches baseline`,
      { actual: [a.itemSize, a.count, a.array.constructor.name, a.array.length], expected: [e.itemSize, e.count, e.array.constructor.name, e.array.length] },
    );
    ok(arrayBytes(a.array).equals(arrayBytes(e.array)), `${label}: ${key} vertex bytes identical to baseline`);
  }
  ok(actual.index === expected.index, `${label}: index matches baseline (${actual.index === null ? 'non-indexed' : 'indexed'})`);
  ok(actual.drawRange.start === expected.drawRange.start && actual.drawRange.count === expected.drawRange.count, `${label}: drawRange matches baseline`);
  ok(JSON.stringify(actual.groups) === JSON.stringify(expected.groups), `${label}: groups match baseline`);
  ok(JSON.stringify(actual.morphAttributes) === JSON.stringify(expected.morphAttributes), `${label}: morphAttributes match baseline`);
  return totalAttributeBytes(actual);
}

// ---------------------------------------------------------------------------
// Baseline copies of the pre-optimization helpers (ef6564a) used as oracle.
// ---------------------------------------------------------------------------
function baselineColoredGeometry(source, color, opts = {}) {
  const g = source.index ? source.toNonIndexed() : source.clone();
  if (source !== g) source.dispose();
  if (g.getAttribute('normal') === undefined) g.computeVertexNormals();
  if (g.getAttribute('uv') === undefined) {
    const count = g.getAttribute('position').count;
    g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(count * 2), 2));
  }
  const c = new THREE.Color(color);
  const count = g.getAttribute('position').count;
  const colors = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    colors[i * 3] = c.r;
    colors[i * 3 + 1] = c.g;
    colors[i * 3 + 2] = c.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  if (opts.rx || opts.ry || opts.rz || opts.sx !== undefined || opts.sy !== undefined || opts.sz !== undefined) {
    const quat = new THREE.Quaternion().setFromEuler(new THREE.Euler(opts.rx ?? 0, opts.ry ?? 0, opts.rz ?? 0));
    const scale = new THREE.Vector3(opts.sx ?? 1, opts.sy ?? 1, opts.sz ?? 1);
    g.applyMatrix4(new THREE.Matrix4().compose(new THREE.Vector3(0, 0, 0), quat, scale));
  }
  return g;
}

function baselineRbox(w, h, d, radius, color, x = 0, y = 0, z = 0, opts = {}, segments = 2) {
  const r = Math.min(radius, w / 2 - 0.001, h / 2 - 0.001, d / 2 - 0.001);
  const source = new RoundedBoxGeometry(w, h, d, segments, Math.max(0.001, r));
  const g = baselineColoredGeometry(source, color, opts);
  g.translate(x, y, z);
  return g;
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
  const geom = await vite.ssrLoadModule('/src/game/render/geom.ts');
  const { GeoBag, coloredGeometry, beginRoundedBoxCache, endRoundedBoxCache, getRoundedBoxCacheStats } = geom;
  const ONE_SEG2_BYTES = (() => {
    const g = new RoundedBoxGeometry(1, 1, 1, 2, 0.1);
    const bytes = totalAttributeBytes(g);
    g.dispose();
    return bytes;
  })();

  // =========================================================================
  // 1. Baseline equivalence outside the cache + public coloredGeometry ownership
  // =========================================================================
  console.log('\n[geometry-cache] baseline equivalence (uncached rbox, transforms, colouredGeometry ownership)');
  {
    const initial = getRoundedBoxCacheStats();
    ok(!initial.active && initial.entries === 0 && initial.bytes === 0, 'cache is inactive and empty before round build', initial);

    const cases = [
      { w: 1, h: 0.5, d: 0.72, radius: 0.12, color: '#eef2f7', x: 1.2, y: -0.3, z: 4.5, opts: {} },
      { w: 2.4, h: 1.36, d: 0.18, radius: 0.09, color: '#ff7a6e', x: -3, y: 2, z: 1, opts: { ry: 0.73 } },
      { w: 0.44, h: 0.08, d: 0.34, radius: 5, color: '#36c8c8', x: 0.7, y: 1.1, z: -2.2, opts: { rx: -0.32, rz: 0.17, sx: 1.2, sy: 0.8, sz: 0.9 } },
      { w: 1, h: 1, d: 1, radius: 0, color: '#fff6e8', x: 0, y: 0, z: 0, opts: { sy: 0.75 }, segments: 1 },
      { w: 0.6, h: 0.4, d: 0.5, radius: 0.2, color: new THREE.Color('#abcdef'), x: -1, y: 5, z: 9, opts: { rx: Math.PI / 2 }, segments: 3 },
    ];
    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      const bag = new GeoBag();
      bag.rbox(c.w, c.h, c.d, c.radius, c.color, c.x, c.y, c.z, c.opts, c.segments);
      ok(bag.parts.length === 1, `uncached rbox case ${i}: produces one part`);
      const expected = baselineRbox(c.w, c.h, c.d, c.radius, c.color, c.x, c.y, c.z, c.opts, c.segments);
      assertSameGeometry(bag.parts[0], expected, `uncached rbox case ${i}`);
      bag.parts[0].dispose();
      expected.dispose();
    }
    const after = getRoundedBoxCacheStats();
    ok(!after.active && after.entries === 0 && after.bytes === 0 && after.hits === 0 && after.misses === 0, 'uncached rbox never populates the template cache', after);

    // Public coloredGeometry still clones, disposes its input, and returns independent bytes.
    for (const indexed of [false, true]) {
      const makeSource = () => (indexed ? new THREE.BoxGeometry(1.2, 0.8, 0.5, 2, 1, 1) : new THREE.BoxGeometry(1.2, 0.8, 0.5));
      const src = makeSource();
      const expectedSrc = makeSource();
      let disposed = 0;
      src.addEventListener('dispose', () => { disposed += 1; });
      const out = coloredGeometry(src, '#ff8844', { rx: 0.3, sy: 1.4 });
      const expected = baselineColoredGeometry(expectedSrc, '#ff8844', { rx: 0.3, sy: 1.4 });
      assertSameGeometry(out, expected, `coloredGeometry ${indexed ? 'indexed' : 'non-indexed'}`);
      ok(disposed === 1, `coloredGeometry ${indexed ? 'indexed' : 'non-indexed'}: disposes the source once (ownership preserved)`, disposed);
      ok(out !== src, `coloredGeometry ${indexed ? 'indexed' : 'non-indexed'}: returns a new independent geometry`);
      out.dispose();
      expected.dispose();
    }
  }

  // =========================================================================
  // 2. Cached outputs match baseline, templates stay unpainted/untransformed,
  //    every hit is a deep copy, and GeoBag.build merge bytes match baseline.
  // =========================================================================
  console.log('\n[geometry-cache] cached bytes / transforms / deep-copy isolation / merged build');
  {
    beginRoundedBoxCache();
    const bag = new GeoBag();
    const specs = [
      { w: 1.55, h: 0.72, d: 0.95, radius: 0.16, color: '#ff9fb8', x: 0, y: 0.86, z: 0, opts: {} },
      { w: 1.55, h: 0.72, d: 0.95, radius: 0.16, color: '#36c8c8', x: 3, y: -1, z: 2, opts: { ry: 0.6, rz: -0.2 } },
      { w: 1.55, h: 0.72, d: 0.95, radius: 0.16, color: '#ffd166', x: -2, y: 4, z: 6, opts: { rx: 0.33, sx: 1.1, sy: 0.9, sz: 1.25 } },
    ];
    for (const s of specs) bag.rbox(s.w, s.h, s.d, s.radius, s.color, s.x, s.y, s.z, s.opts);
    for (let i = 0; i < specs.length; i++) {
      const s = specs[i];
      const expected = baselineRbox(s.w, s.h, s.d, s.radius, s.color, s.x, s.y, s.z, s.opts);
      assertSameGeometry(bag.parts[i], expected, `cached rbox call ${i}`);
      expected.dispose();
    }
    const stats = getRoundedBoxCacheStats();
    ok(stats.active && stats.entries === 1 && stats.misses === 1 && stats.hits === 2, 'repeated exact params hit the template cache twice', stats);
    ok(stats.bytes === ONE_SEG2_BYTES, 'cached template stores only uncoloured attributes (position/normal/uv)', { stats, ONE_SEG2_BYTES });
    ok(bag.parts[0].attributes.color.count === bag.parts[1].attributes.color.count, 'cached outputs receive vertex colours per call');
    ok(bag.parts[0].attributes.position.array !== bag.parts[1].attributes.position.array, 'cached hits get independent position arrays');
    ok(bag.parts[0].attributes.normal.array !== bag.parts[1].attributes.normal.array, 'cached hits get independent normal arrays');
    ok(bag.parts[0].attributes.uv.array !== bag.parts[1].attributes.uv.array, 'cached hits get independent uv arrays');
    ok(bag.parts[0].attributes.color.array !== bag.parts[1].attributes.color.array, 'cached hits get independent color arrays');
    ok(bag.parts[0].attributes.color.array[0] !== bag.parts[1].attributes.color.array[0], 'different call colours stay isolated');

    // Mutate the first output heavily; template and later outputs must remain baseline-exact.
    bag.parts[0].attributes.position.array.fill(123.5);
    bag.parts[0].attributes.color.array.fill(0.123);
    bag.parts[0].attributes.normal.array.fill(-0.5);
    const third = new GeoBag();
    third.rbox(specs[0].w, specs[0].h, specs[0].d, specs[0].radius, '#ff9fb8', 0, 0.86, 0);
    const expectedFresh = baselineRbox(specs[0].w, specs[0].h, specs[0].d, specs[0].radius, '#ff9fb8', 0, 0.86, 0);
    assertSameGeometry(third.parts[0], expectedFresh, 'later cached hit after mutating an earlier output');
    expectedFresh.dispose();
    third.parts[0].dispose();

    // Build/merge equivalence for cached rboxes vs baseline merge.
    const buildBag = new GeoBag();
    for (let i = 0; i < 4; i++) buildBag.rbox(1.2 + (i % 2) * 0.1, 0.5, 0.8, 0.1, i % 2 ? '#eef2f7' : '#ff7a6e', i, 0.5 * i, -i, { ry: i * 0.4 });
    const mesh = buildBag.build(geom.VERTEX_MAT);
    const baselineParts = [];
    for (let i = 0; i < 4; i++) {
      baselineParts.push(baselineRbox(1.2 + (i % 2) * 0.1, 0.5, 0.8, 0.1, i % 2 ? '#eef2f7' : '#ff7a6e', i, 0.5 * i, -i, { ry: i * 0.4 }));
    }
    const baselineMerged = mergeGeometries(baselineParts, false);
    baselineMerged.computeBoundingSphere();
    for (const p of baselineParts) p.dispose();
    assertSameGeometry(mesh.geometry, baselineMerged, 'GeoBag.build merged geometry');
    ok(mesh.geometry.boundingSphere !== null && baselineMerged.boundingSphere !== null, 'both merged builds compute bounding spheres');
    mesh.geometry.dispose();
    baselineMerged.dispose();

    // Templates survive part disposal performed by GeoBag.build().
    const afterBuild = new GeoBag();
    afterBuild.rbox(specs[0].w, specs[0].h, specs[0].d, specs[0].radius, '#ff9fb8', 0, 0.86, 0);
    const expectedAfterBuild = baselineRbox(specs[0].w, specs[0].h, specs[0].d, specs[0].radius, '#ff9fb8', 0, 0.86, 0);
    assertSameGeometry(afterBuild.parts[0], expectedAfterBuild, 'template still valid after GeoBag.build disposed parts');
    expectedAfterBuild.dispose();
    afterBuild.parts[0].dispose();

    endRoundedBoxCache();
    const ended = getRoundedBoxCacheStats();
    ok(!ended.active && ended.entries === 0 && ended.bytes === 0, 'ending the scope releases all templates and bytes', ended);

    const uncachedAfter = new GeoBag();
    uncachedAfter.rbox(specs[0].w, specs[0].h, specs[0].d, specs[0].radius, '#ff9fb8', 0, 0.86, 0);
    const expectedUncached = baselineRbox(specs[0].w, specs[0].h, specs[0].d, specs[0].radius, '#ff9fb8', 0, 0.86, 0);
    assertSameGeometry(uncachedAfter.parts[0], expectedUncached, 'rbox after scope end uses original baseline path');
    ok(getRoundedBoxCacheStats().entries === 0, 'rbox after scope end does not repopulate cache');
    expectedUncached.dispose();
    uncachedAfter.parts[0].dispose();
  }

  // =========================================================================
  // 3. LRU 64 entries, byte cap, oversized fallback, exact (unrounded) keys.
  // =========================================================================
  console.log('\n[geometry-cache] LRU 64 entries / byte cap / oversized fallback / exact keys');
  {
    beginRoundedBoxCache();
    for (let i = 0; i < 64; i++) new GeoBag().rbox(1 + i * 0.01, 0.5, 0.5, 0.05, '#ffffff');
    let stats = getRoundedBoxCacheStats();
    ok(stats.entries === 64 && stats.peakEntries === 64 && stats.misses === 64 && stats.hits === 0, '64 distinct keys fill exactly 64 LRU slots', stats);
    ok(stats.bytes === 64 * ONE_SEG2_BYTES && stats.peakBytes === stats.bytes && stats.bytes <= stats.maxBytes, 'template byte accounting stays under byte cap', stats);

    // Access key 0 so it becomes most-recently used.
    new GeoBag().rbox(1, 0.5, 0.5, 0.05, '#ffffff');
    stats = getRoundedBoxCacheStats();
    ok(stats.hits === 1 && stats.entries === 64, 'LRU hit does not add an entry', stats);

    // New key evicts least-recently-used key 1 (not recently hit key 0).
    new GeoBag().rbox(1 + 64 * 0.01, 0.5, 0.5, 0.05, '#ffffff');
    stats = getRoundedBoxCacheStats();
    ok(stats.entries === 64 && stats.peakEntries === 64 && stats.evictions === 1 && stats.misses === 65, 'new key beyond 64 evicts exactly the oldest entry', stats);
    new GeoBag().rbox(1, 0.5, 0.5, 0.05, '#ffffff');
    stats = getRoundedBoxCacheStats();
    ok(stats.hits === 2, 'recently used key 0 was retained by LRU', stats);
    new GeoBag().rbox(1 + 0.01, 0.5, 0.5, 0.05, '#ffffff');
    stats = getRoundedBoxCacheStats();
    ok(stats.misses === 66 && stats.evictions === 2, 'oldest untouched key 1 was evicted first', stats);

    // Near-equal parameters must never alias: full parameters form the key.
    endRoundedBoxCache();
    beginRoundedBoxCache();
    const exactA = new GeoBag();
    exactA.rbox(1, 0.5, 0.5, 0.05, '#ffffff');
    const exactB = new GeoBag();
    exactB.rbox(1.0000000001, 0.5, 0.5, 0.05, '#ffffff');
    const exactC = new GeoBag();
    exactC.rbox(1, 0.5, 0.5, 0.0500000001, '#ffffff');
    stats = getRoundedBoxCacheStats();
    ok(stats.entries === 3 && stats.misses === 3 && stats.hits === 0, 'near-equal width/radius values use distinct keys (no approximate rounding)', stats);
    const expC = baselineRbox(1, 0.5, 0.5, 0.0500000001, '#ffffff');
    assertSameGeometry(exactC.parts[0], expC, 'exact clamped radius key');
    expC.dispose();
    for (const b of [exactA, exactB, exactC]) for (const p of b.parts) p.dispose();

    // Byte cap with segments=4 templates.
    endRoundedBoxCache();
    beginRoundedBoxCache();
    const seg4 = new RoundedBoxGeometry(1, 1, 1, 4, 0.1);
    const seg4Bytes = totalAttributeBytes(seg4);
    seg4.dispose();
    const fitCount = Math.floor(getRoundedBoxCacheStats().maxBytes / seg4Bytes);
    ok(fitCount < 64 && fitCount > 2, 'segments=4 template size makes byte cap binding before 64 entries', { seg4Bytes, fitCount });
    for (let i = 0; i < fitCount + 6; i++) new GeoBag().rbox(1 + i * 0.01, 0.5, 0.5, 0.05, '#ffffff', 0, 0, 0, {}, 4);
    stats = getRoundedBoxCacheStats();
    ok(stats.entries === fitCount && stats.bytes === fitCount * seg4Bytes && stats.peakBytes <= stats.maxBytes, 'byte cap limits entries below 64 and never exceeds maxBytes', stats);
    ok(stats.evictions === 6, 'byte-cap additions evict oldest entries to stay within budget', stats);

    // Single template larger than maxBytes bypasses cache and still matches baseline.
    const beforeOversize = getRoundedBoxCacheStats();
    const huge = new GeoBag();
    huge.rbox(1, 0.5, 0.5, 0.05, '#ff9fb8', 1, 2, 3, { ry: 0.4 }, 24);
    const afterOversize = getRoundedBoxCacheStats();
    ok(afterOversize.entries === beforeOversize.entries && afterOversize.bytes === beforeOversize.bytes, 'oversized template is not stored in cache', { beforeOversize, afterOversize });
    ok(afterOversize.misses === beforeOversize.misses + 1, 'oversized miss is counted but bypasses cache', { beforeOversize, afterOversize });
    const expectedHuge = baselineRbox(1, 0.5, 0.5, 0.05, '#ff9fb8', 1, 2, 3, { ry: 0.4 }, 24);
    assertSameGeometry(huge.parts[0], expectedHuge, 'oversized rbox still matches original path');
    expectedHuge.dispose();
    huge.parts[0].dispose();

    // Nested scope only releases at outer end; cleanup on thrown build.
    new GeoBag().rbox(1, 0.5, 0.5, 0.05, '#ffffff');
    const beforeNested = getRoundedBoxCacheStats();
    beginRoundedBoxCache();
    endRoundedBoxCache();
    const afterInner = getRoundedBoxCacheStats();
    ok(afterInner.active && afterInner.entries === beforeNested.entries, 'inner nested end keeps outer scope alive', { beforeNested, afterInner });
    endRoundedBoxCache();
    ok(getRoundedBoxCacheStats().entries === 0 && getRoundedBoxCacheStats().bytes === 0, 'outer end releases templates after nested scopes');

    let caught = false;
    try {
      beginRoundedBoxCache();
      const b = new GeoBag();
      b.rbox(1.2, 0.5, 0.8, 0.1, '#ff7a6e');
      const beforeThrow = getRoundedBoxCacheStats();
      if (!beforeThrow.active || beforeThrow.entries !== 1) throw new Error('scope not populated before throw');
      throw new Error('injected-build-error');
    } catch (err) {
      caught = String(err.message).includes('injected-build-error');
    } finally {
      endRoundedBoxCache();
    }
    const afterThrow = getRoundedBoxCacheStats();
    ok(caught && !afterThrow.active && afterThrow.entries === 0 && afterThrow.bytes === 0, 'finally-cleaned throwing scope releases all templates', afterThrow);
  }

  // =========================================================================
  // 4. Real GameRenderer integration in headless Chrome.
  // =========================================================================
  console.log('\n[geometry-cache] real GameRenderer round-build scope, cleanup, applyLayout duplicates');
  browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--ignore-gpu-blocklist', '--enable-webgl', '--enable-unsafe-swiftshader', '--disable-gpu-sandbox', '--mute-audio'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  await page.goto(`http://127.0.0.1:${port}/?quality=high`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__game?.appPhase === 'menu', null, { timeout: 20000 });

  const integration = await page.evaluate(async () => {
    const geom = await import('/src/game/render/geom.ts');
    const g = window.__game;
    const renderer = g.renderer;
    const out = {};

    const runSeed = (seed) => {
      g.debug.startWithSeed('race', seed, 0x2468ace);
      const stats = geom.getRoundedBoxCacheStats();
      const audit = renderer.getDebugAudit();
      let meshes = 0;
      let vertices = 0;
      renderer.objectsLayer.traverse((obj) => {
        if (obj.isMesh && obj.geometry?.getAttribute) {
          const pos = obj.geometry.getAttribute('position');
          if (pos) {
            meshes += 1;
            vertices += pos.count;
          }
        }
      });
      return { stats, audit, meshes, vertices, roundId: g.sim.state.roundId };
    };

    out.seed1 = runSeed(4024384143);
    out.seed2 = runSeed(738385260);

    // Uncached helper call after a build must not touch the released session.
    const beforeOutside = geom.getRoundedBoxCacheStats();
    const outsideBag = new geom.GeoBag();
    outsideBag.rbox(1.3, 0.4, 0.6, 0.1, '#ff7a6e', 0, 1, 0);
    const afterOutside = geom.getRoundedBoxCacheStats();
    out.outside = { beforeOutside, afterOutside };
    for (const p of outsideBag.parts) p.dispose();

    // setLayout + loadRound with the same layout object must applyLayout once.
    const origApply = renderer.baseWorld.applyLayout;
    let applyCalls = 0;
    renderer.baseWorld.applyLayout = function (layout) {
      applyCalls += 1;
      return origApply.call(this, layout);
    };
    g.sim.reset('race', 'playing', { mapSeed: 12345, rngSeed: 12345 });
    const state = g.sim.state;
    const layout = g.sim.layout;
    const layoutCopyA = { ...layout, entities: layout.entities, entityMap: layout.entityMap, entityIds: layout.entityIds };
    renderer.setLayout(layoutCopyA);
    const afterSetOnly = applyCalls;
    renderer.loadRound(state, layoutCopyA);
    const afterSetAndLoad = applyCalls;
    renderer.setLayout(layoutCopyA);
    const afterSameSet = applyCalls;
    renderer.loadRound(state, layoutCopyA);
    const afterSameLoad = applyCalls;
    const layoutCopyB = { ...layout, entities: layout.entities, entityMap: layout.entityMap, entityIds: layout.entityIds };
    renderer.loadRound(state, layoutCopyB);
    const afterDirectNewLoad = applyCalls;

    // Throwing setLayout (layout build populated cache before throwing) must release cache.
    const origApplyForThrow = renderer.baseWorld.applyLayout;
    let throwSetCaught = false;
    renderer.baseWorld.applyLayout = function (layoutArg) {
      origApplyForThrow.call(this, layoutArg);
      throw new Error('injected-setLayout-throw');
    };
    const layoutThrowA = { ...layout, entities: layout.entities, entityMap: layout.entityMap, entityIds: layout.entityIds };
    try {
      renderer.setLayout(layoutThrowA);
    } catch (err) {
      throwSetCaught = String(err.message).includes('injected-setLayout-throw');
    }
    renderer.baseWorld.applyLayout = origApplyForThrow;
    const statsThrowSet = geom.getRoundedBoxCacheStats();
    const beforeRestore = applyCalls;
    renderer.setLayout(layoutCopyB);
    out.restoreCalls = applyCalls - beforeRestore;

    // Throwing loadRound (nested layout build populated cache before throwing) must release cache.
    let throwLoadCaught = false;
    renderer.baseWorld.applyLayout = function (layoutArg) {
      origApplyForThrow.call(this, layoutArg);
      throw new Error('injected-loadRound-throw');
    };
    const layoutThrowB = { ...layout, entities: layout.entities, entityMap: layout.entityMap, entityIds: layout.entityIds };
    try {
      renderer.loadRound(state, layoutThrowB);
    } catch (err) {
      throwLoadCaught = String(err.message).includes('injected-loadRound-throw');
    }
    renderer.baseWorld.applyLayout = origApplyForThrow;
    const statsThrowLoad = geom.getRoundedBoxCacheStats();
    const beforeRetry = applyCalls;
    renderer.loadRound(state, layoutThrowB);
    out.retryCalls = applyCalls - beforeRetry;

    // Restore real round state/layout and ensure rendering still works.
    g.debug.startWithSeed('race', 3002, 0x2468ace);
    renderer.render();
    const drawInfo = renderer.renderer.info.render;
    out.applyLayout = {
      afterSetOnly,
      afterSetAndLoad,
      afterSameSet,
      afterSameLoad,
      afterDirectNewLoad,
      throwSetCaught,
      statsThrowSet,
      throwLoadCaught,
      statsThrowLoad,
    };
    out.restored = {
      stats: geom.getRoundedBoxCacheStats(),
      roundId: g.sim.state.roundId,
      drawCalls: drawInfo.calls,
      triangles: drawInfo.triangles,
    };
    return out;
  });

  ok(errors.length === 0, 'integration page ran without runtime errors', errors);
  for (const key of ['seed1', 'seed2']) {
    const r = integration[key];
    ok(
      !r.stats.active &&
        r.stats.entries === 0 &&
        r.stats.bytes === 0 &&
        r.stats.peakEntries > 0 &&
        r.stats.peakEntries <= r.stats.maxEntries &&
        r.stats.peakBytes > 0 &&
        r.stats.peakBytes <= r.stats.maxBytes &&
        r.stats.hits > 0 &&
        r.stats.misses > 0,
      `${key}: real round build used bounded template cache and left it released`,
      r.stats,
    );
    ok(r.stats.maxEntries === 64 && r.meshes > 0 && r.vertices > 0 && Boolean(r.roundId), `${key}: loaded round has rendered rbox meshes and 64-entry cap`, { stats: r.stats, meshes: r.meshes, vertices: r.vertices, audit: r.audit });
  }
  ok(
    integration.outside.afterOutside.entries === 0 &&
      integration.outside.afterOutside.hits === integration.outside.beforeOutside.hits &&
      integration.outside.afterOutside.misses === integration.outside.beforeOutside.misses,
    'outside round-build scope the cache is inactive and untouched',
    integration.outside,
  );
  ok(integration.restoreCalls === 1, 'after a failed layout switch the old layout can be restored');
  ok(integration.retryCalls === 1, 'after a failed load the same layout can be retried');
  const al = integration.applyLayout;
  ok(al.afterSetOnly === 1 && al.afterSetAndLoad === 1, 'setLayout + loadRound with same layout applies layout exactly once', al);
  ok(al.afterSameSet - al.afterSetAndLoad === 0 && al.afterSameLoad - al.afterSetAndLoad === 0, 'repeated setLayout/loadRound on same layout does not rebuild base layout', al);
  ok(al.afterDirectNewLoad - al.afterSameLoad === 1, 'loadRound with a different layout object still applies the new layout once', al);
  ok(
    al.throwSetCaught && !al.statsThrowSet.active && al.statsThrowSet.entries === 0 && al.statsThrowSet.bytes === 0 && al.statsThrowSet.peakEntries > 0,
    'throwing setLayout releases cached templates and records peak usage',
    al.statsThrowSet,
  );
  ok(
    al.throwLoadCaught && !al.statsThrowLoad.active && al.statsThrowLoad.entries === 0 && al.statsThrowLoad.bytes === 0 && al.statsThrowLoad.peakEntries > 0,
    'throwing nested loadRound releases cached templates and records peak usage',
    al.statsThrowLoad,
  );
  ok(
    !integration.restored.stats.active &&
      integration.restored.stats.entries === 0 &&
      integration.restored.stats.bytes === 0 &&
      integration.restored.drawCalls > 0 &&
      integration.restored.triangles > 0,
    'restored round renders after injected failures with cache released',
    integration.restored,
  );

  console.log(`\nGEOMETRY CACHE PASS — ${passed} checks`);
} finally {
  if (browser) await browser.close();
  await vite.close();
}
