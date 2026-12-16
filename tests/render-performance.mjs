// Renderer sync performance benchmark + renderer behaviour regressions in real Chrome.
// Measures GameRenderer.sync() CPU time (without render()) and draw calls / triangles
// on the real generated city and on a synthetic expanded city (+130 static props),
// then checks that optimizations preserve poses, magnet grab/release, coordinate sync,
// surface settling, sinking, same-id reactivation, online snapshot / round switch and menu.
//
// Usage:
//   node tests/render-performance.mjs
//   PERF_OUT=/tmp/render-perf.json node tests/render-performance.mjs
//   PERF_BENCH_ONLY=1 PERF_OUT=/tmp/render-perf-baseline.json node tests/render-performance.mjs
//   PERF_BASELINE=/tmp/render-perf-baseline.json node tests/render-performance.mjs
//
// The Vite server always binds an ephemeral 127.0.0.1 port (never a fixed port such as 19246).
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const BENCH_ONLY = process.env.PERF_BENCH_ONLY === '1';
const PERF_OUT = process.env.PERF_OUT || '';
const PERF_BASELINE = process.env.PERF_BASELINE || '';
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
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  await page.goto(`http://127.0.0.1:${port}/?quality=high`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__game?.appPhase === 'menu', null, { timeout: 20000 });

  console.log('\n[benchmark] real Chrome GameRenderer.sync() + draw calls');
  const perf = await page.evaluate(
    ({ DT, extraCount }) => {
      const g = window.__game;
      const renderer = g.renderer;
      g.debug.setQuality('high');
      const FRAMES = 180;
      const BATCHES = 6;
      const WARMUP = 36;

      g.sim.reset('race', 'playing', { mapSeed: 12345, rngSeed: 12345 });
      const baseLayout = g.sim.layout;
      const baseState = g.sim.state;

      const cloneHoles = (holes) => holes.map((h) => ({ ...h }));
      const clonePickups = (pickups) => Object.fromEntries(Object.entries(pickups).map(([id, p]) => [id, { ...p }]));
      const baseScenarioState = {
        ...baseState,
        roundId: 'perf-base',
        holes: cloneHoles(baseState.holes),
        pickups: clonePickups(baseState.pickups),
        entities: Object.fromEntries(Object.entries(baseState.entities).map(([id, st]) => [id, { ...st }])),
      };

      // Synthetic map expansion: +130 real tree-view prop instances with stable unique IDs.
      const propTemplates = baseLayout.entities.filter((d) => d.kind === 'prop');
      if (!propTemplates.length) throw new Error('layout has no prop templates');
      const extraDefs = [];
      for (let i = 0; i < extraCount; i++) {
        const tpl = propTemplates[i % propTemplates.length];
        const col = i % 13;
        const row = Math.floor(i / 13);
        extraDefs.push({
          ...tpl,
          id: `perf_prop_${String(i + 1).padStart(3, '0')}`,
          x: -54 + col * 9.2,
          z: -56 + row * 11.5,
          rotY: (i * 0.73) % (Math.PI * 2),
        });
      }
      const expandedLayout = {
        ...baseLayout,
        entities: baseLayout.entities.concat(extraDefs),
        entityMap: { ...baseLayout.entityMap, ...Object.fromEntries(extraDefs.map((d) => [d.id, d])) },
        entityIds: baseLayout.entityIds.concat(extraDefs.map((d) => d.id)),
      };
      const expandedEntities = Object.fromEntries(
        Object.entries(baseState.entities).map(([id, st]) => [id, { ...st }]),
      );
      for (const def of extraDefs) {
        expandedEntities[def.id] = {
          id: def.id,
          active: true,
          x: def.x,
          z: def.z,
          rotY: def.rotY,
          respawnAt: 0,
          grabbed: false,
          bumpAt: 0,
        };
      }
      const expandedState = {
        ...baseState,
        roundId: 'perf-expanded',
        holes: cloneHoles(baseState.holes),
        pickups: clonePickups(baseState.pickups),
        entities: expandedEntities,
      };
      const menuState = {
        ...expandedState,
        roundId: 'perf-menu',
        phase: 'ready',
        holes: cloneHoles(baseState.holes),
        pickups: clonePickups(baseState.pickups),
        entities: Object.fromEntries(Object.entries(expandedEntities).map(([id, st]) => [id, { ...st }])),
      };

      const countKinds = (layout) => {
        const kinds = {};
        for (const d of layout.entities) kinds[d.kind] = (kinds[d.kind] || 0) + 1;
        return kinds;
      };

      const runScenario = (name, state, layout) => {
        renderer.loadRound(state, layout);
        for (let i = 0; i < WARMUP; i++) renderer.sync(state, [], DT, DT);
        renderer.render();
        const info = renderer.renderer.info;
        const metrics = {
          name,
          entities: layout.entities.length,
          kinds: countKinds(layout),
          roundId: state.roundId,
          phase: state.phase,
          framesPerBatch: FRAMES,
          batches: BATCHES,
          drawCalls: info.render.calls,
          triangles: info.render.triangles,
          lines: info.render.lines,
          points: info.render.points,
          geometries: info.memory.geometries,
          textures: info.memory.textures,
        };
        const batchMeans = [];
        let last = 0;
        for (let b = 0; b < BATCHES; b++) {
          const t0 = performance.now();
          for (let i = 0; i < FRAMES; i++) last += renderer.sync(state, [], DT, DT);
          const total = performance.now() - t0;
          batchMeans.push(total / FRAMES);
        }
        batchMeans.sort((a, b) => a - b);
        const mean = batchMeans.reduce((s, v) => s + v, 0) / batchMeans.length;
        const median = batchMeans[Math.floor(batchMeans.length / 2)];
        return {
          ...metrics,
          syncMsMean: +mean.toFixed(4),
          syncMsMedian: +median.toFixed(4),
          syncMsMin: +batchMeans[0].toFixed(4),
          syncMsMax: +batchMeans[batchMeans.length - 1].toFixed(4),
          // Keeps the loop observably live for the JS engine without leaking into output.
          _sink: Number.isFinite(last) ? 0 : 1,
        };
      };

      const scenarios = [
        runScenario('playing-base', baseScenarioState, baseLayout),
        runScenario('playing-expanded', expandedState, expandedLayout),
        runScenario('menu-expanded', menuState, expandedLayout),
      ];

      // Secondary allocation regression probe for worldToScreen (called dozens of times/frame
      // by nearby player markers and DOM popups). Not part of the sync timing above.
      renderer.loadRound(baseScenarioState, baseLayout);
      renderer.sync(baseScenarioState, [], DT, DT);
      const pts = [];
      for (let i = 0; i < 64; i++) {
        pts.push([-60 + ((i * 17) % 120), 0.2 + (i % 5) * 0.4, -50 + ((i * 29) % 100)]);
      }
      const PROJ_REPS = 4000;
      const projectAll = () => {
        let acc = 0;
        for (let rep = 0; rep < PROJ_REPS; rep++) {
          for (let i = 0; i < pts.length; i++) {
            const s = renderer.worldToScreen(pts[i][0], pts[i][1], pts[i][2]);
            acc += s.x * 0.0001 + s.y * 0.0001 + (s.visible ? 1e-6 : 0);
          }
        }
        return acc;
      };
      for (let i = 0; i < 4; i++) projectAll();
      const projMeans = [];
      for (let b = 0; b < 7; b++) {
        const t0 = performance.now();
        const acc = projectAll();
        const total = performance.now() - t0;
        projMeans.push((total / (PROJ_REPS * pts.length)) * 1000); // microseconds per call
        if (!Number.isFinite(acc)) throw new Error('worldToScreen returned non-finite');
      }
      projMeans.sort((a, b) => a - b);

      return {
        viewport: { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio },
        quality: renderer.getQuality(),
        scenarios,
        worldToScreenMicrosPerCall: +projMeans[Math.floor(projMeans.length / 2)].toFixed(4),
        worldToScreenCallsPerBatch: PROJ_REPS * pts.length,
      };
    },
    { DT, extraCount: 130 },
  );

  for (const s of perf.scenarios) {
    delete s._sink;
    console.log(
      `  ${s.name}: entities=${s.entities} sync median=${s.syncMsMedian.toFixed(4)}ms/frame ` +
        `(mean ${s.syncMsMean.toFixed(4)}, min ${s.syncMsMin.toFixed(4)}, max ${s.syncMsMax.toFixed(4)}) ` +
        `drawCalls=${s.drawCalls} tris=${s.triangles}`,
    );
  }
  console.log(`  worldToScreen: ${perf.worldToScreenMicrosPerCall.toFixed(4)} µs/call (${perf.worldToScreenCallsPerBatch} calls/batch)`);

  ok(errors.length === 0, 'benchmark page ran real GameRenderer.sync()/render() without runtime errors', errors);
  ok(perf.quality === 'high', 'benchmark uses fixed high quality (real shadows/settings)', perf.quality);
  ok(perf.scenarios.length === 3 && perf.scenarios[0].entities > 0, 'benchmark covered real, expanded and menu scenes', perf.scenarios.map((s) => [s.name, s.entities]));
  for (const s of perf.scenarios) {
    ok(s.syncMsMedian > 0 && s.syncMsMedian < 200, `${s.name}: sync timing is finite and plausible`, s.syncMsMedian);
    ok(s.drawCalls > 0 && s.triangles > 0, `${s.name}: rendered scene has draw calls and geometry (nothing culled away)`, { calls: s.drawCalls, tris: s.triangles });
    ok(s.kinds.prop >= 200 && (s.name === 'playing-base' || s.entities - s.kinds.prop >= 0), `${s.name}: scene entity counts present`, s.kinds);
  }
  ok(perf.scenarios[1].entities === perf.scenarios[0].entities + 130, 'synthetic expansion adds exactly 130 props');

  let baseline = null;
  if (PERF_BASELINE) {
    baseline = JSON.parse(fs.readFileSync(PERF_BASELINE, 'utf8'));
    console.log(`\n[baseline compare] ${PERF_BASELINE}`);
    for (const s of perf.scenarios) {
      const b = baseline.scenarios.find((x) => x.name === s.name);
      ok(Boolean(b), `${s.name}: baseline entry exists`);
      ok(b.entities === s.entities && b.kinds && JSON.stringify(b.kinds) === JSON.stringify(s.kinds), `${s.name}: same entity layout/kinds as baseline`);
      ok(b.drawCalls === s.drawCalls && b.triangles === s.triangles, `${s.name}: draw calls and triangles identical to baseline (no culling/quality loss)`, { baseline: { calls: b.drawCalls, triangles: b.triangles }, current: { calls: s.drawCalls, triangles: s.triangles } });
      const speedup = b.syncMsMedian / s.syncMsMedian;
      console.log(
        `  ${s.name}: baseline sync ${b.syncMsMedian.toFixed(4)}ms -> ${s.syncMsMedian.toFixed(4)}ms ` +
          `(${((1 - s.syncMsMedian / b.syncMsMedian) * 100).toFixed(1)}% lower, ${speedup.toFixed(2)}x); ` +
          `drawCalls ${b.drawCalls} -> ${s.drawCalls}; tris ${b.triangles} -> ${s.triangles}`,
      );
      perf.scenarios.find((x) => x.name === s.name).baselineSyncMsMedian = b.syncMsMedian;
      perf.scenarios.find((x) => x.name === s.name).syncSpeedup = +speedup.toFixed(3);
    }
    const bProj = baseline.worldToScreenMicrosPerCall;
    if (bProj > 0) {
      console.log(
        `  worldToScreen microbenchmark (informational; allocation removal is the goal): ` +
          `baseline ${bProj.toFixed(4)}µs -> ${perf.worldToScreenMicrosPerCall.toFixed(4)}µs/call`,
      );
    }
  }

  if (BENCH_ONLY) {
    if (PERF_OUT) fs.writeFileSync(PERF_OUT, `${JSON.stringify(perf, null, 2)}\n`);
    console.log(`\nRENDER PERF BENCHMARK ONLY — ${perf.scenarios.length} scenarios${PERF_OUT ? `, written to ${PERF_OUT}` : ''}`);
  } else {
    console.log('\n[regressions] static skip, magnet grab/release, sync coords, sink + reactivation, online/menu, worldToScreen');
    const reg = await page.evaluate(
      ({ DT }) => {
        const g = window.__game;
        const renderer = g.renderer;
        g.debug.setQuality('high');
        const V3 = renderer.tmpDir.constructor;
        g.sim.reset('race', 'playing', { mapSeed: 12345, rngSeed: 12345 });
        const layout = g.sim.layout;
        const base = g.sim.state;

        const findDef = (kind, variant) => layout.entities.find((d) => d.kind === kind && (variant === undefined || d.variant === variant));
        const defs = {
          prop: findDef('prop'),
          tree: findDef('tree'),
          house: findDef('house'),
          building: findDef('building'),
          car: findDef('car'),
          ped: findDef('ped'),
          gold: findDef('gold'),
          drop: findDef('drop'),
          landmark: findDef('landmark'),
        };
        for (const [k, d] of Object.entries(defs)) if (!d) throw new Error(`layout missing ${k}`);

        const makeState = (opts = {}) => {
          const holesSpec = opts.holes ?? [{ isHuman: true, x: 0, z: 0, r: 1.15 }];
          const holes = holesSpec.map((h, i) => {
            const src = base.holes[i % base.holes.length];
            return {
              ...src,
              id: h.id ?? (h.isHuman ? 'player' : `ai_${i}`),
              name: h.id ?? src.name,
              isHuman: Boolean(h.isHuman),
              x: h.x,
              z: h.z,
              vx: 0,
              vz: 0,
              r: h.r ?? 1.15,
              alive: h.alive ?? true,
              respawnAt: 0,
              shieldUntil: 0,
              boostUntil: 0,
              combo: 0,
              comboUntil: 0,
            };
          });
          return {
            ...base,
            roundId: opts.roundId ?? 'perf-reg',
            phase: opts.phase ?? 'playing',
            mode: 'race',
            holes,
            entities: opts.entities ?? base.entities,
            pickups: opts.pickups ?? base.pickups,
          };
        };
        const cloneEntities = () => Object.fromEntries(Object.entries(base.entities).map(([id, st]) => [id, { ...st }]));
        const syncFrames = (state, frames, events = null) => {
          for (let i = 0; i < frames; i++) renderer.sync(state, i === 0 && events ? events : [], DT, DT);
        };
        const cloneEntity = (entities, id, patch) => {
          entities[id] = { ...entities[id], ...patch };
        };
        const near = (a, b, eps) => Math.abs(a - b) <= eps;
        const auditDefinitionViews = (defsList, viewIds) => {
          const expected = [];
          const skippedInactiveRebuild = [];
          const hiddenOrdinary = [];
          for (const d of defsList) {
            const rebuild = d.id.startsWith('rebuild_');
            const active = Boolean(d.active);
            if (rebuild && !active) skippedInactiveRebuild.push(d.id);
            else expected.push(d.id);
            if (!rebuild && !active) hiddenOrdinary.push(d.id);
          }
          expected.sort();
          skippedInactiveRebuild.sort();
          hiddenOrdinary.sort();
          const actual = viewIds.slice().sort();
          const expectedSet = new Set(expected);
          const actualSet = new Set(actual);
          return {
            expectedCount: expected.length,
            actualCount: actual.length,
            expected,
            actual,
            skippedInactiveRebuild,
            hiddenOrdinaryCount: hiddenOrdinary.length,
            missing: expected.filter((id) => !actualSet.has(id)),
            extra: actual.filter((id) => !expectedSet.has(id)),
            skippedWithViews: skippedInactiveRebuild.filter((id) => actualSet.has(id)),
            hiddenOrdinaryMissing: hiddenOrdinary.filter((id) => !actualSet.has(id)),
            uniqueActual: actualSet.size === actual.length,
            exact: actual.length === expected.length && actual.every((id, i) => id === expected[i]),
          };
        };
        const defsWithState = (state) => layout.entities.map((d) => ({ id: d.id, active: Boolean(state.entities[d.id]?.active) }));
        const poseOf = (view) => ({
          visible: view.group.visible,
          x: view.group.position.x,
          y: view.group.position.y,
          z: view.group.position.z,
          rx: view.group.rotation.x,
          ry: view.group.rotation.y,
          rz: view.group.rotation.z,
          sx: view.group.scale.x,
          sy: view.group.scale.y,
          sz: view.group.scale.z,
        });
        const spyVector = (v) => {
          const writes = { x: 0, y: 0, z: 0 };
          const restore = [];
          for (const k of ['x', 'y', 'z']) {
            let val = v[k];
            Object.defineProperty(v, k, {
              configurable: true,
              enumerable: true,
              get() {
                return val;
              },
              set(nv) {
                writes[k] += 1;
                val = nv;
              },
            });
            restore.push(() => {
              Object.defineProperty(v, k, { value: val, writable: true, enumerable: true, configurable: true });
            });
          }
          return {
            writes,
            restore() {
              for (const fn of restore) fn();
            },
          };
        };
        const spyEulerWrites = (group) => {
          let calls = 0;
          const quat = group.quaternion;
          const orig = quat.setFromEuler;
          quat.setFromEuler = function (...args) {
            calls += 1;
            return orig.apply(this, args);
          };
          return {
            get calls() {
              return calls;
            },
            restore() {
              delete quat.setFromEuler;
            },
          };
        };
        const spyScaleWrites = (group) => {
          let calls = 0;
          const scale = group.scale;
          const orig = scale.setScalar;
          scale.setScalar = function (...args) {
            calls += 1;
            return orig.apply(this, args);
          };
          const restore = () => {
            delete scale.setScalar;
          };
          const proxies = ['x', 'y', 'z'].map((k) => {
            let val = scale[k];
            Object.defineProperty(scale, k, {
              configurable: true,
              enumerable: true,
              get() {
                return val;
              },
              set(nv) {
                calls += 1;
                val = nv;
              },
            });
            return () => Object.defineProperty(scale, k, { value: val, writable: true, enumerable: true, configurable: true });
          });
          return {
            get calls() {
              return calls;
            },
            restore() {
              restore();
              for (const fn of proxies) fn();
            },
          };
        };

        // Safe open spot far from every static occluder.
        const occluderDefs = layout.entities.filter((d) => ['house', 'building', 'tall', 'landmark'].includes(d.kind));
        let openPoint = { x: 0, z: 0 };
        {
          let best = -1;
          for (let x = -56; x <= 68; x += 4) {
            for (let z = -46; z <= 46; z += 4) {
              let dmin = Infinity;
              for (const d of occluderDefs) dmin = Math.min(dmin, Math.hypot(x - d.x, z - d.z));
              if (dmin > best) {
                best = dmin;
                openPoint = { x, z };
              }
            }
          }
        }

        // ---- A. static settled poses: correct values + no redundant writes ----------
        const stableState = makeState({ roundId: 'reg-stable' });
        renderer.loadRound(stableState, layout);
        syncFrames(stableState, 50);
        const staticIds = [defs.prop.id, defs.tree.id, defs.house.id, defs.building.id];
        const staticPoseChecks = [];
        for (const id of staticIds) {
          const def = layout.entityMap[id];
          const st = stableState.entities[id];
          const view = renderer.views.get(id);
          const p = poseOf(view);
          staticPoseChecks.push({
            id,
            kind: def.kind,
            poseOk:
              p.visible === true &&
              near(p.x, st.x, 1e-9) &&
              near(p.z, st.z, 1e-9) &&
              near(p.ry, st.rotY, 1e-9) &&
              p.rx === 0 &&
              p.rz === 0 &&
              near(p.sx, 1, 1e-9) &&
              near(p.sy, 1, 1e-9) &&
              near(p.sz, 1, 1e-9),
          });
        }
        const stableSpies = staticIds.map((id) => {
          const group = renderer.views.get(id).group;
          return {
            id,
            group,
            pos: spyVector(group.position),
            euler: spyEulerWrites(group),
            scale: spyScaleWrites(group),
          };
        });
        syncFrames(stableState, 20);
        const stableWrites = stableSpies.map((s) => ({
          id: s.id,
          posWrites: s.pos.writes.x + s.pos.writes.y + s.pos.writes.z,
          eulerWrites: s.euler.calls,
          scaleWrites: s.scale.calls,
        }));
        for (const s of stableSpies) {
          s.pos.restore();
          s.euler.restore();
          s.scale.restore();
        }
        // World matrix stays live enough for rendering/culling/shadows after skipped pose updates.
        renderer.render();
        const staticMatrixChecks = staticIds.map((id) => {
          const view = renderer.views.get(id);
          const g = view.group;
          g.updateMatrixWorld();
          const e = g.matrixWorld.elements;
          return {
            id,
            translationOk: near(e[12], g.position.x, 1e-6) && near(e[13], g.position.y, 1e-6) && near(e[14], g.position.z, 1e-6),
            finite: e.every((v) => Number.isFinite(v)),
          };
        });

        // ---- B. synced coordinate changes + surface transition ----------------------
        const moveEnts = cloneEntities();
        const propStart = { x: 10, z: -10 }; // block C2 surface 0.185
        const propRoad = { x: 0, z: 10 }; // center avenue surface 0.035
        cloneEntity(moveEnts, defs.prop.id, { x: propStart.x, z: propStart.z, rotY: 0.25, active: true });
        const moveState = makeState({ roundId: 'reg-move', entities: moveEnts });
        renderer.loadRound(moveState, layout);
        syncFrames(moveState, 50);
        const moveView = renderer.views.get(defs.prop.id);
        const moveGroup = moveView.group;
        const yStart = moveGroup.position.y;
        const moveSt = moveState.entities[defs.prop.id];
        const eulerSpy = spyEulerWrites(moveGroup);
        moveSt.x = propRoad.x;
        moveSt.z = propRoad.z;
        moveSt.rotY = 1.234;
        renderer.sync(moveState, [], DT, DT);
        const afterOne = { ...poseOf(moveView), eulerCalls: eulerSpy.calls };
        const yMid = afterOne.y;
        syncFrames(moveState, 25);
        const midStable = { ...poseOf(moveView), eulerCalls: eulerSpy.calls };
        syncFrames(moveState, 80);
        const settledRoad = poseOf(moveView);
        eulerSpy.restore();
        const coordMove = {
          yStart,
          yMid,
          midStableY: midStable.y,
          settledRoad,
          afterOne,
          xzUpdated: afterOne.x === propRoad.x && afterOne.z === propRoad.z,
          rotUpdated: afterOne.ry === 1.234,
          yTransitions: yMid < yStart && yMid > 0.035 + 1e-6 && settledRoad.y < 0.035 + 1e-3,
          eulerSettledNoWrites: midStable.eulerCalls === afterOne.eulerCalls,
        };
        // Move back up to a block surface via a fresh state object (new snapshot object).
        const moveState2 = {
          ...moveState,
          entities: {
            ...moveState.entities,
            [defs.prop.id]: { ...moveSt, x: 12, z: -12, rotY: 0.7 },
          },
        };
        renderer.sync(moveState2, [], DT, DT);
        const backFirstY = renderer.views.get(defs.prop.id).group.position.y;
        syncFrames(moveState2, 80);
        const settledBlock = poseOf(renderer.views.get(defs.prop.id));
        const coordMoveUp = {
          backFirstY,
          settledBlock,
          xyUpdated: settledBlock.x === 12 && settledBlock.z === -12 && near(settledBlock.ry, 0.7, 1e-9),
          yRisesSmoothly: backFirstY > 0.035 + 1e-6 && backFirstY < 0.185 + 1e-6 && settledBlock.y > 0.185 - 1e-3,
        };

        // ---- C. magnet grab / release on static prop + car exclusion ----------------
        const grabEnts = cloneEntities();
        cloneEntity(grabEnts, defs.prop.id, { x: 10, z: -10, rotY: 0.4, active: true });
        cloneEntity(grabEnts, defs.car.id, { x: 8, z: -8, rotY: 0.2, active: true });
        const grabState = makeState({ roundId: 'reg-grab', entities: grabEnts });
        renderer.loadRound(grabState, layout);
        syncFrames(grabState, 50);
        const grapPropView = renderer.views.get(defs.prop.id);
        const grabPropSt = grabState.entities[defs.prop.id];
        grabPropSt.grabbed = true;
        let tiltSeen = false;
        let grabTracker = true;
        let grabSawYBetween = false;
        for (let i = 0; i < 12; i++) {
          grabPropSt.x -= 0.55;
          grabPropSt.z += 0.55;
          renderer.sync(grabState, [], DT, DT);
          const p = poseOf(grapPropView);
          if (!near(p.x, grabPropSt.x, 1e-9) || !near(p.z, grabPropSt.z, 1e-9)) grabTracker = false;
          if (Math.abs(p.rx) > 1e-4 || Math.abs(p.rz) > 1e-4) tiltSeen = true;
          if (p.y > 0.035 + 1e-5 && p.y < 0.185 - 1e-5) grabSawYBetween = true;
        }
        const grabCarView = renderer.views.get(defs.car.id);
        const grabCarSt = grabState.entities[defs.car.id];
        grabCarSt.grabbed = true;
        grabCarSt.x += 0.5;
        grabCarSt.z -= 0.5;
        renderer.sync(grabState, [], DT, DT);
        const carGrabbedPose = poseOf(grabCarView);
        const grabMidPose = poseOf(grapPropView);
        grabPropSt.grabbed = false;
        renderer.sync(grabState, [], DT, DT);
        const releasedPose = poseOf(grapPropView);
        syncFrames(grabState, 90);
        const grabSettled = poseOf(grapPropView);
        const magnet = {
          grabTracker,
          tiltSeen,
          grabSawYBetween,
          grabMidPose,
          releasedPose,
          grabSettled,
          carGrabbedPose,
          releasedClearsTilt: releasedPose.rx === 0 && releasedPose.rz === 0,
          carNoTilt: carGrabbedPose.rx === 0 && carGrabbedPose.rz === 0,
          grabKeepsMovedXZ: near(grabSettled.x, grabPropSt.x, 1e-9) && near(grabSettled.z, grabPropSt.z, 1e-9),
          settledNearSurface: near(grabSettled.y, 0.035, 1e-3) || near(grabSettled.y, 0.185, 1e-3),
        };

        // ---- D. sink animation + same-id reactivation at original spot ---------------
        const goldDef = defs.gold;
        const goldEnts = cloneEntities();
        cloneEntity(goldEnts, goldDef.id, { active: true, x: goldDef.x, z: goldDef.z, rotY: goldDef.rotY, grabbed: false });
        const goldState = makeState({ roundId: 'reg-gold-respawn', entities: goldEnts });
        renderer.loadRound(goldState, layout);
        syncFrames(goldState, 45);
        const goldView = renderer.views.get(goldDef.id);
        const goldGroup = goldView.group;
        const goldBefore = poseOf(goldView);
        const localId = goldState.holes.find((h) => h.isHuman).id;
        const eatEnts = { ...goldState.entities, [goldDef.id]: { ...goldState.entities[goldDef.id], active: false, grabbed: false } };
        const eatState = { ...goldState, entities: eatEnts };
        const eatEv = {
          type: 'eat',
          holeId: localId,
          entityId: goldDef.id,
          kind: goldDef.kind,
          variant: goldDef.variant,
          x: goldDef.x,
          z: goldDef.z,
          basePoints: goldDef.score,
          points: goldDef.score,
          multiplier: 1,
          combo: 1,
          toX: goldState.holes[0].x,
          toZ: goldState.holes[0].z,
          size: goldDef.size,
          color: goldDef.color,
          color2: goldDef.color2,
        };
        renderer.sync(eatState, [eatEv], DT, DT);
        const sinkStart = { ...poseOf(goldView), sinking: Boolean(renderer.entityRuntime.get(goldDef.id)?.sink) };
        syncFrames(eatState, 6);
        const sinkMid = { ...poseOf(goldView), sinking: Boolean(renderer.entityRuntime.get(goldDef.id)?.sink) };
        syncFrames(eatState, 50);
        const sinkEnd = { ...poseOf(goldView), sinking: Boolean(renderer.entityRuntime.get(goldDef.id)?.sink) };
        // Same stable ID becomes active again at its original layout spot (second supply).
        const respawnEnts = {
          ...eatState.entities,
          [goldDef.id]: {
            ...eatState.entities[goldDef.id],
            active: true,
            x: goldDef.x,
            z: goldDef.z,
            rotY: goldDef.rotY,
            grabbed: false,
            respawnAt: 0,
          },
        };
        const respawnState = { ...eatState, entities: respawnEnts };
        renderer.sync(respawnState, [], DT, DT);
        const reactFirst = poseOf(goldView);
        syncFrames(respawnState, 45);
        const reactSettled = poseOf(goldView);
        // Route entity reactivation: a pedestrian hidden after being eaten reappears at its resupply point.
        const pedDef = defs.ped;
        const pedEnts = cloneEntities();
        cloneEntity(pedEnts, pedDef.id, { active: true, x: pedDef.x, z: pedDef.z, rotY: pedDef.rotY, grabbed: false });
        const pedState = makeState({ roundId: 'reg-ped-respawn', entities: pedEnts });
        renderer.loadRound(pedState, layout);
        syncFrames(pedState, 10);
        const pedView = renderer.views.get(pedDef.id);
        const pedEntsOff = { ...pedState.entities, [pedDef.id]: { ...pedState.entities[pedDef.id], active: false } };
        const pedStateOff = { ...pedState, entities: pedEntsOff };
        syncFrames(pedStateOff, 3);
        const pedHidden = !pedView.group.visible && renderer.entityRuntime.get(pedDef.id)?.simActive === false;
        const respawnX = pedDef.x + 2.5;
        const respawnZ = pedDef.z - 1.5;
        const pedEntsOn = {
          ...pedEntsOff,
          [pedDef.id]: { ...pedEntsOff[pedDef.id], active: true, x: respawnX, z: respawnZ, rotY: 1.1, respawnAt: 0 },
        };
        const pedStateOn = { ...pedStateOff, entities: pedEntsOn };
        renderer.sync(pedStateOn, [], DT, DT);
        const pedReactFirst = { ...poseOf(pedView), debug: renderer.getPedDebug(pedDef.id) };
        syncFrames(pedStateOn, 45);
        const pedReactSettled = { ...poseOf(pedView), debug: renderer.getPedDebug(pedDef.id) };
        const sinkRespawn = {
          goldBefore,
          sinkStart,
          sinkMid,
          sinkEnd,
          reactFirst,
          reactSettled,
          pedHidden,
          pedReactFirst,
          pedReactSettled,
          reactAtOriginal:
            reactFirst.x === goldDef.x &&
            reactFirst.z === goldDef.z &&
            near(reactFirst.ry, goldDef.rotY, 1e-9) &&
            reactFirst.rx === 0 &&
            reactFirst.rz === 0,
          reactPopVisible: reactFirst.visible && reactFirst.sx > 0.04 && reactFirst.sx < 0.95,
          reactSettledOne: reactSettled.visible && near(reactSettled.sx, 1, 1e-9) && near(reactSettled.sy, 1, 1e-9) && near(reactSettled.sz, 1, 1e-9),
          pedReactAtNewSpot:
            pedReactFirst.visible &&
            near(pedReactFirst.x, respawnX, 1e-9) &&
            near(pedReactFirst.z, respawnZ, 1e-9) &&
            near(pedReactFirst.ry, 1.1, 1e-9) &&
            pedReactFirst.sx < 0.95 &&
            near(pedReactSettled.sx, 1, 1e-9) &&
            Boolean(pedReactSettled.debug) &&
            pedReactSettled.debug.phase !== undefined,
        };

        // ---- E. online full snapshot / round switch / menu ---------------------------
        const onlineEnts = cloneEntities();
        cloneEntity(onlineEnts, defs.house.id, { active: true, x: defs.house.x, z: defs.house.z, rotY: defs.house.rotY });
        cloneEntity(onlineEnts, defs.prop.id, { active: true, x: defs.prop.x, z: defs.prop.z, rotY: defs.prop.rotY });
        cloneEntity(onlineEnts, defs.tree.id, { active: true, x: defs.tree.x, z: defs.tree.z, rotY: defs.tree.rotY });
        cloneEntity(onlineEnts, defs.drop.id, { active: false, x: defs.drop.x, z: defs.drop.z, rotY: defs.drop.rotY });
        const onlineA = makeState({
          roundId: 'm_PERF_ONLINE_A',
          entities: onlineEnts,
          holes: [
            { id: 'p_remote', isHuman: false, x: openPoint.x, z: openPoint.z },
            { id: 'p_local', isHuman: true, x: defs.house.x, z: defs.house.z },
            { id: 'ai_1', isHuman: false, x: openPoint.x, z: openPoint.z },
          ],
        });
        renderer.loadRound(onlineA, layout);
        syncFrames(onlineA, 12);
        const onlineHouseView = renderer.views.get(defs.house.id);
        const onlineFaded = onlineHouseView.occluded;
        // Full snapshot replacement: same roundId, brand-new state/entities object, moved prop,
        // deactivated tree, activated drop, local hole moved to open point.
        const snapEnts = cloneEntities();
        cloneEntity(snapEnts, defs.house.id, { active: true, x: defs.house.x, z: defs.house.z, rotY: defs.house.rotY });
        cloneEntity(snapEnts, defs.prop.id, { active: true, x: 14, z: -14, rotY: 2.1 });
        cloneEntity(snapEnts, defs.tree.id, { active: false });
        cloneEntity(snapEnts, defs.drop.id, { active: true, x: defs.drop.x, z: defs.drop.z, rotY: defs.drop.rotY });
        const onlineSnap = makeState({
          roundId: 'm_PERF_ONLINE_A',
          entities: snapEnts,
          holes: [
            { id: 'p_remote', isHuman: false, x: openPoint.x, z: openPoint.z },
            { id: 'p_local', isHuman: true, x: openPoint.x, z: openPoint.z },
            { id: 'ai_1', isHuman: false, x: openPoint.x, z: openPoint.z },
          ],
        });
        renderer.sync(onlineSnap, [], DT, DT);
        const propSnapView = renderer.views.get(defs.prop.id);
        const treeSnapView = renderer.views.get(defs.tree.id);
        const dropSnapView = renderer.views.get(defs.drop.id);
        const snapFirst = {
          prop: poseOf(propSnapView),
          treeVisible: treeSnapView.group.visible,
          drop: poseOf(dropSnapView),
        };
        syncFrames(onlineSnap, 35);
        const snapSettled = {
          prop: poseOf(propSnapView),
          treeVisible: treeSnapView.group.visible,
          drop: poseOf(dropSnapView),
          houseOccluded: onlineHouseView.occluded,
        };
        const auditBeforeNewRound = renderer.getDebugAudit();
        // New online round / rematch: setLayout gets a new layout object and sync sees a new roundId.
        const layout2 = {
          ...layout,
          entities: layout.entities,
          entityMap: layout.entityMap,
          entityIds: layout.entityIds,
        };
        renderer.setLayout(layout2);
        const roundBEnts = cloneEntities();
        cloneEntity(roundBEnts, defs.prop.id, { active: true, x: defs.prop.x, z: defs.prop.z, rotY: defs.prop.rotY });
        cloneEntity(roundBEnts, defs.drop.id, { active: false });
        const onlineB = makeState({
          roundId: 'm_PERF_ONLINE_B',
          entities: roundBEnts,
          holes: [{ id: 'p_local', isHuman: true, x: openPoint.x, z: openPoint.z }],
        });
        renderer.sync(onlineB, [], DT, DT); // triggers loadRound(onlineB) for new roundId
        syncFrames(onlineB, 4);
        const auditAfterNewRound = renderer.getDebugAudit();
        const roundBViewAudit = auditDefinitionViews(defsWithState(onlineB), auditAfterNewRound.viewIds);
        const roundB = {
          prop: poseOf(renderer.views.get(defs.prop.id)),
          dropVisible: renderer.views.get(defs.drop.id).group.visible,
          houseOccluded: renderer.views.get(defs.house.id).occluded,
          anyOccluded: [...renderer.views.values()].some((v) => v.occluded),
          auditStable:
            auditBeforeNewRound.viewIds.length === auditAfterNewRound.viewIds.length &&
            auditBeforeNewRound.pickupIds.length === auditAfterNewRound.pickupIds.length &&
            auditBeforeNewRound.objectsChildren === auditAfterNewRound.objectsChildren,
          viewCount: auditAfterNewRound.viewIds.length,
          entityCount: layout.entities.length,
          viewAudit: roundBViewAudit,
        };
        // Menu / ready phase.
        const menuEnts = cloneEntities();
        cloneEntity(menuEnts, defs.prop.id, { active: true, x: defs.prop.x, z: defs.prop.z, rotY: defs.prop.rotY });
        const menuState = makeState({
          roundId: 'reg-menu',
          phase: 'ready',
          entities: menuEnts,
          holes: [{ isHuman: true, x: openPoint.x, z: openPoint.z }],
        });
        renderer.loadRound(menuState, layout);
        syncFrames(menuState, 15);
        const menu = {
          anyOccluded: [...renderer.views.values()].some((v) => v.occluded),
          prop: poseOf(renderer.views.get(defs.prop.id)),
          propSt: menuState.entities[defs.prop.id],
          houseVisible: renderer.views.get(defs.house.id).group.visible,
          landmarkTargetVisible: renderer.views.get(defs.landmark.id).target?.visible ?? false,
          ferrisPoseFinite: (() => {
            const lv = renderer.views.get(defs.landmark.id);
            return lv.group.children.every((c) => Number.isFinite(c.position.x) && Number.isFinite(c.rotation.y));
          })(),
        };
        const onlineMenu = {
          onlineFaded,
          snapFirst,
          snapSettled,
          roundB,
          menu,
        };

        // ---- F. worldToScreen numerical equivalence + reusable scratch correctness ---
        const projState = makeState({ roundId: 'reg-proj' });
        renderer.loadRound(projState, layout);
        syncFrames(projState, 3);
        const camera = renderer.camera;
        const camInfo = renderer.getCameraInfo();
        const pts = [
          [0, 0.185, 0],
          [10, 0.5, -10],
          [-45, 1.2, 35],
          [72, 0.3, 35.2],
          [-68, 4, -58],
          [(camera.position.x + camInfo.focusX) / 2, 0.8, (camera.position.z + camInfo.focusZ) / 2],
          [camera.position.x * 2, camera.position.y * 2 + 10, camera.position.z * 2],
        ];
        const projChecks = [];
        for (const [x, y, z] of pts) {
          const expected = new V3(x, y, z).project(camera);
          const expectedOut = {
            x: (expected.x * 0.5 + 0.5) * renderer.viewportW,
            y: (-expected.y * 0.5 + 0.5) * renderer.viewportH,
            visible: expected.z > -1 && expected.z < 1,
          };
          const actualA = renderer.worldToScreen(x, y, z);
          renderer.worldToScreen(99, 1, -99); // interleave a different call
          const actualB = renderer.worldToScreen(x, y, z);
          projChecks.push({
            x,
            y,
            z,
            match:
              near(actualA.x, expectedOut.x, 1e-9) &&
              near(actualA.y, expectedOut.y, 1e-9) &&
              actualA.visible === expectedOut.visible &&
              near(actualB.x, actualA.x, 0) &&
              near(actualB.y, actualA.y, 0),
          });
        }
        const r1 = renderer.worldToScreen(0, 0, 0);
        const r1x = r1.x;
        r1.x = 123456;
        const r2 = renderer.worldToScreen(0, 0, 0);
        const worldToScreen = {
          checks: projChecks,
          allMatch: projChecks.every((c) => c.match),
          resultIndependent: r2.x === r1x && r2.x !== 123456,
          scratchNotReturned: !(r2 === r1),
        };

        // ---- G. visual / quality configuration preserved ------------------------------
        const visualDebugAudit = renderer.getDebugAudit();
        const visualViewAudit = auditDefinitionViews(defsWithState(projState), visualDebugAudit.viewIds);
        const visual = {
          shadowMapEnabled: renderer.renderer.shadowMap.enabled,
          sunCastShadow: renderer.sun.castShadow,
          sunShadowSize: [renderer.sun.shadow.mapSize.x, renderer.sun.shadow.mapSize.y],
          toneMapping: renderer.renderer.toneMapping,
          outputColorSpace: renderer.renderer.outputColorSpace,
          bgHex: renderer.scene.background?.getHexString?.() ?? null,
          cameraFov: camera.fov,
          cameraNear: camera.near,
          cameraFar: camera.far,
          objectsChildren: visualDebugAudit.objectsChildren,
          entityCount: layout.entities.length,
          pickupCount: layout.pickups.length,
          viewAudit: visualViewAudit,
        };

        return {
          testDefs: {
            drop: { x: defs.drop.x, z: defs.drop.z, rotY: defs.drop.rotY },
            prop: { x: defs.prop.x, z: defs.prop.z, rotY: defs.prop.rotY },
          },
          staticPoseChecks,
          stableWrites,
          staticMatrixChecks,
          coordMove,
          coordMoveUp,
          magnet,
          sinkRespawn,
          onlineMenu,
          worldToScreen,
          visual,
        };
      },
      { DT },
    );

    ok(errors.length === 0, 'regression page ran without runtime errors', errors);
    ok(reg.staticPoseChecks.every((c) => c.poseOk), 'settled static props keep exact synced pose', reg.staticPoseChecks);
    ok(
      reg.stableWrites.every((w) => w.posWrites === 0 && w.eulerWrites === 0 && w.scaleWrites === 0),
      'settled static props skip redundant position / rotation / scale writes on stable frames',
      reg.stableWrites,
    );
    ok(reg.staticMatrixChecks.every((c) => c.translationOk && c.finite), 'static entities keep correct finite world matrices for rendering', reg.staticMatrixChecks);

    ok(
      reg.coordMove.xzUpdated && reg.coordMove.rotUpdated && reg.coordMove.yTransitions && reg.coordMove.eulerSettledNoWrites,
      'synced coordinate + rotation changes update immediately and y settles smoothly to the new surface',
      reg.coordMove,
    );
    ok(
      reg.coordMoveUp.xyUpdated && reg.coordMoveUp.yRisesSmoothly,
      'new snapshot object moves a previously settled static prop back up to block height',
      reg.coordMoveUp,
    );

    ok(
      reg.magnet.grabTracker && reg.magnet.tiltSeen && reg.magnet.grabSawYBetween,
      'magnet-grabbed static prop tracks moved coordinates, tilts and smooths surface height every frame',
      reg.magnet,
    );
    ok(
      reg.magnet.releasedClearsTilt && reg.magnet.grabKeepsMovedXZ && reg.magnet.settledNearSurface && reg.magnet.carNoTilt,
      'magnet release clears tilt once, keeps moved position and settles on new surface; car excludes tilt',
      reg.magnet,
    );

    ok(
      reg.sinkRespawn.goldBefore.visible &&
        near(reg.sinkRespawn.goldBefore.sx, 1, 1e-9) &&
        reg.sinkRespawn.sinkStart.sinking &&
        reg.sinkRespawn.sinkMid.sinking &&
        reg.sinkRespawn.sinkMid.visible &&
        reg.sinkRespawn.sinkMid.sx < 0.95 &&
        !reg.sinkRespawn.sinkEnd.sinking &&
        !reg.sinkRespawn.sinkEnd.visible &&
        near(reg.sinkRespawn.sinkEnd.sx, 1, 1e-9) &&
        reg.sinkRespawn.sinkEnd.rx === 0 &&
        reg.sinkRespawn.sinkEnd.rz === 0,
      'eat sink animates, scales down and hides cleanly at completion',
      reg.sinkRespawn,
    );
    ok(
      reg.sinkRespawn.reactAtOriginal && reg.sinkRespawn.reactPopVisible && reg.sinkRespawn.reactSettledOne,
      'same-id second supply at original spot becomes visible again with pop-in and restored pose',
      reg.sinkRespawn,
    );
    ok(reg.sinkRespawn.pedHidden && reg.sinkRespawn.pedReactAtNewSpot, 'route pedestrian same-id respawn is visible again at its new resupply coordinates', reg.sinkRespawn);

    const om = reg.onlineMenu;
    ok(om.onlineFaded, 'online local player under a house triggers local occlusion fade before snapshot', om);
    ok(
      om.snapFirst.prop.x === 14 &&
        om.snapFirst.prop.z === -14 &&
        near(om.snapFirst.prop.ry, 2.1, 1e-9) &&
        om.snapFirst.treeVisible === false &&
        om.snapFirst.drop.visible === true &&
        near(om.snapFirst.drop.x, reg.testDefs.drop.x, 1e-9) &&
        near(om.snapSettled.prop.sx, 1, 1e-9) &&
        om.snapSettled.treeVisible === false &&
        om.snapSettled.drop.visible === true &&
        near(om.snapSettled.drop.sx, 1, 1e-9) &&
        om.snapSettled.houseOccluded === false,
      'online full snapshot with new state/entities object applies position, active and dropped-supply changes; occlusion restores after leaving',
      om.snapSettled,
    );
    ok(
      om.roundB.prop.x === reg.testDefs.prop.x &&
        om.roundB.prop.z === reg.testDefs.prop.z &&
        om.roundB.dropVisible === false &&
        om.roundB.houseOccluded === false &&
        om.roundB.anyOccluded === false &&
        om.roundB.auditStable &&
        om.roundB.viewCount === om.roundB.viewAudit.expectedCount &&
        om.roundB.viewAudit.exact &&
        om.roundB.viewAudit.uniqueActual &&
        om.roundB.viewAudit.missing.length === 0 &&
        om.roundB.viewAudit.extra.length === 0 &&
        om.roundB.viewAudit.skippedInactiveRebuild.length > 0 &&
        om.roundB.viewAudit.skippedWithViews.length === 0 &&
        om.roundB.viewAudit.hiddenOrdinaryMissing.length === 0 &&
        om.roundB.viewAudit.expectedCount + om.roundB.viewAudit.skippedInactiveRebuild.length === om.roundB.entityCount,
      'online rematch/new layout object + new roundId rebuilds exact views for all non-skipped definitions with poses reset and no leaked fades',
      om.roundB,
    );
    ok(
      om.menu.anyOccluded === false &&
        om.menu.prop.visible &&
        om.menu.prop.x === om.menu.propSt.x &&
        om.menu.prop.z === om.menu.propSt.z &&
        near(om.menu.prop.ry, om.menu.propSt.rotY, 1e-9) &&
        om.menu.houseVisible &&
        om.menu.landmarkTargetVisible === false &&
        om.menu.ferrisPoseFinite,
      'menu/ready round shows city props at correct poses with no occlusion ghosts and hidden landmark targets',
      om.menu,
    );

    ok(reg.worldToScreen.allMatch && reg.worldToScreen.resultIndependent && reg.worldToScreen.scratchNotReturned, 'worldToScreen matches fresh Vector3 projection across points and returns independent results', reg.worldToScreen);

    ok(
      reg.visual.shadowMapEnabled === true &&
        reg.visual.sunCastShadow === true &&
        reg.visual.sunShadowSize[0] === 2048 &&
        reg.visual.sunShadowSize[1] === 2048 &&
        reg.visual.toneMapping === 7 /* NeutralToneMapping */ &&
        reg.visual.bgHex !== null &&
        reg.visual.cameraFov === 36 &&
        reg.visual.viewAudit.exact &&
        reg.visual.viewAudit.uniqueActual &&
        reg.visual.viewAudit.missing.length === 0 &&
        reg.visual.viewAudit.extra.length === 0 &&
        reg.visual.viewAudit.skippedInactiveRebuild.length > 0 &&
        reg.visual.viewAudit.skippedWithViews.length === 0 &&
        reg.visual.viewAudit.hiddenOrdinaryMissing.length === 0 &&
        reg.visual.viewAudit.expectedCount + reg.visual.viewAudit.skippedInactiveRebuild.length === reg.visual.entityCount &&
        reg.visual.objectsChildren === reg.visual.viewAudit.expectedCount + reg.visual.pickupCount + 1,
      'high-quality shadows, tone mapping, background and scene graph child count preserved for exact visible-definition views',
      reg.visual,
    );

    if (PERF_OUT) {
      fs.writeFileSync(PERF_OUT, `${JSON.stringify({ ...perf, regressions: reg }, null, 2)}\n`);
    }
    console.log(`\nRENDER PERFORMANCE + REGRESSION PASS — ${passed} checks`);
  }
} finally {
  if (browser) await browser.close();
  await vite.close();
}
