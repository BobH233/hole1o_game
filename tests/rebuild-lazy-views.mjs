// Focused lifecycle/regression test for on-demand rebuilt-building views.
//
// Covers (using the real GameRenderer + real generated layout with rebuild defs):
//  1. Inactive rebuild defs at loadRound have runtime/occluder metadata only: no view,
//     no scene group, no geometry, while baseWorld pads match the layout without rebuild defs.
//  2. First activation creates the model synchronously before render; ghost and solid share
//     the same geometry and the memory measurement dedupes by unique ArrayBuffer.
//  3. Swallow animation works, the view is retained hidden and reused on repeat activation
//     without duplicate modelling/scene nodes, and occlusion ghost switching still works.
//  4. Round replacement disposes the retained geometry/groups and clears opaque state; a fresh
//     round with an already-active rebuilt building renders correctly on the first frame.
//  5. A simultaneous first activation batch builds all active views before the first render.
//
// Ephemeral port + unique temporary report directory only. No production/shared files touched.
// Usage: node tests/rebuild-lazy-views.mjs
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const OUT = path.resolve(process.env.REBUILD_LAZY_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'black-hole-rebuild-lazy-')));
fs.mkdirSync(OUT, { recursive: true });
const SEED = 20261216;
const RNG_SEED = 123456;

let passed = 0;
function ok(cond, message, detail) {
  if (!cond) {
    const extra = detail === undefined ? '' : `\n  detail: ${typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2)}`;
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
if (!port || port === 19246) {
  await vite.close();
  throw new Error(`failed to bind an ephemeral local Vite port (got ${port})`);
}

let browser = null;
try {
  browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--ignore-gpu-blocklist', '--enable-webgl', '--enable-unsafe-swiftshader', '--disable-gpu-sandbox', '--mute-audio'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
  await page.goto(`http://127.0.0.1:${port}/?quality=high`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__game?.appPhase === 'menu', null, { timeout: 20000 });
  await page.evaluate(() => { window.requestAnimationFrame = () => 0; });
  await page.waitForTimeout(150);
  console.log(`[rebuild-lazy-views] ephemeral local port ${port}, output ${OUT}`);

  const result = await page.evaluate(async ({ seed, rng }) => {
    const geom = await import('/src/game/render/geom.ts');
    const g = window.__game;
    const renderer = g.renderer;
    g.debug.setQuality('high');
    g.sim.reset('race', 'playing', { mapSeed: seed, rngSeed: rng });
    const layout = g.sim.layout;
    const baseState = g.sim.state;
    const rebuildDefs = layout.entities.filter((d) => d.id.startsWith('rebuild_'));
    const rebuildIdSet = new Set(rebuildDefs.map((d) => d.id));

    const layerStats = (layer) => {
      let meshes = 0;
      let triangles = 0;
      const seenGeos = new Set();
      if (!layer) return { meshes: 0, triangles: 0, geometries: 0 };
      layer.traverse((o) => {
        if (!o.isMesh) return;
        meshes += 1;
        const geo = o.geometry;
        if (!geo || seenGeos.has(geo)) return;
        seenGeos.add(geo);
        const pos = geo.attributes.position;
        if (pos) triangles += Math.floor((geo.index ? geo.index.count : pos.count) / 3);
      });
      return { meshes, triangles, geometries: seenGeos.size };
    };

    // ---- BaseWorld pads: layout with vs without rebuild defs must be identical.
    const entitiesWithout = layout.entities.filter((d) => !d.id.startsWith('rebuild_'));
    const layoutWithoutRebuild = {
      ...layout,
      entities: entitiesWithout,
      entityMap: Object.fromEntries(entitiesWithout.map((d) => [d.id, d])),
      entityIds: entitiesWithout.map((d) => d.id),
    };
    renderer.setLayout(layout);
    const padsWithRebuild = layerStats(renderer.scene.getObjectByName('city-layout-layer'));
    renderer.setLayout(layoutWithoutRebuild);
    const padsWithoutRebuild = layerStats(renderer.scene.getObjectByName('city-layout-layer'));
    renderer.setLayout(layout);

    const makeState = (roundId, overrides = {}, holeOverride = null) => {
      const entities = { ...baseState.entities };
      for (const d of rebuildDefs) {
        entities[d.id] = { ...entities[d.id], id: d.id, x: d.x, z: d.z, rotY: d.rotY ?? 0, active: false };
      }
      for (const [id, patch] of Object.entries(overrides)) {
        const prev = entities[id] ?? { id, x: d0(id)?.x ?? 0, z: d0(id)?.z ?? 0, rotY: 0 };
        entities[id] = { ...prev, ...patch };
      }
      const holes = baseState.holes.map((h) => (h.isHuman && holeOverride ? { ...h, ...holeOverride } : h));
      return { ...baseState, roundId, entities, holes };
    };
    const defsById = Object.fromEntries(layout.entities.map((d) => [d.id, d]));
    function d0(id) { return defsById[id]; }

    const metrics = (id) => {
      const v = renderer.views.get(id);
      const rt = renderer.entityRuntime.get(id);
      if (!v) return { exists: false, runtimeExists: Boolean(rt), simActive: Boolean(rt?.simActive), sinking: Boolean(rt?.sink) };
      const meshes = [];
      v.group.traverse((o) => { if (o.isMesh) meshes.push(o); });
      const solid = meshes.find((m) => m.material === geom.VERTEX_MAT);
      const ghost = meshes.find((m) => m.material === geom.GHOST_MAT);
      const seenGeos = new Set();
      const seenBuffers = new Set();
      let uniqueBytes = 0;
      let tris = 0;
      for (const m of meshes) {
        const geo = m.geometry;
        if (!geo || seenGeos.has(geo)) continue;
        seenGeos.add(geo);
        const pos = geo.attributes.position;
        if (pos) tris += Math.floor((geo.index ? geo.index.count : pos.count) / 3);
        for (const key of Object.keys(geo.attributes)) {
          const buf = geo.attributes[key].array.buffer;
          if (buf && !seenBuffers.has(buf)) { seenBuffers.add(buf); uniqueBytes += buf.byteLength; }
        }
        if (geo.index) {
          const buf = geo.index.array.buffer;
          if (buf && !seenBuffers.has(buf)) { seenBuffers.add(buf); uniqueBytes += buf.byteLength; }
        }
      }
      const solidBuffers = new Set();
      let solidOnlyBytes = 0;
      const sgeo = solid?.geometry;
      if (sgeo) {
        for (const key of Object.keys(sgeo.attributes)) {
          const buf = sgeo.attributes[key].array.buffer;
          if (buf && !solidBuffers.has(buf)) { solidBuffers.add(buf); solidOnlyBytes += buf.byteLength; }
        }
        if (sgeo.index) {
          const buf = sgeo.index.array.buffer;
          if (buf && !solidBuffers.has(buf)) { solidBuffers.add(buf); solidOnlyBytes += buf.byteLength; }
        }
      }
      const boxes = renderer.occluderBoxes.filter((b) => b.id === id);
      return {
        exists: true, runtimeExists: Boolean(rt), listed: renderer.views.has(id),
        groupVisible: v.group.visible, occluded: Boolean(v.occluded), occluder: Boolean(v.occluder),
        occluderBoxCount: boxes.length, occluderBoxViewBound: boxes.length > 0 && boxes.every((b) => b.view === v),
        sceneGroupPresent: renderer.objectsLayer.children.includes(v.group),
        simActive: Boolean(rt?.simActive), sinking: Boolean(rt?.sink),
        x: v.group.position.x, z: v.group.position.z,
        meshes: meshes.length, solid: Boolean(solid), ghost: Boolean(ghost),
        solidVisible: Boolean(solid?.visible), ghostVisible: Boolean(ghost?.visible),
        ghostSharesGeometry: Boolean(solid && ghost && ghost.geometry === solid.geometry),
        geometryCount: seenGeos.size, uniqueBufferCount: seenBuffers.size,
        uniqueBytes, solidOnlyBytes, tris,
        groupUuid: v.group.uuid, geometryUuid: solid?.geometry?.uuid ?? null,
        group: v.group,
      };
    };
    const strip = (m) => { const { group, ...rest } = m; void group; return rest; };

    // ---- 1. Initial inactive load: no rebuild views/models.
    const stateMain = makeState('lazy-main');
    const tInactiveLoad = performance.now();
    renderer.loadRound(stateMain);
    const inactiveLoadMs = performance.now() - tInactiveLoad;
    const human = stateMain.holes.find((h) => h.isHuman) ?? stateMain.holes[0];
    renderer.render();
    const inactive = {
      rebuildDefs: rebuildDefs.length,
      views: rebuildDefs.filter((d) => renderer.views.has(d.id)).length,
      sceneGroups: renderer.objectsLayer.children.filter((c) => c.name.startsWith('entity:rebuild_')).length,
      runtimes: rebuildDefs.filter((d) => renderer.entityRuntime.has(d.id)).length,
      occluderBoxes: rebuildDefs.filter((d) => renderer.occluderBoxes.some((b) => b.id === d.id && b.view === null)).length,
      listed: renderer.getViewIds().filter((id) => rebuildIdSet.has(id)).length,
      screenInfoNonNull: rebuildDefs.filter((d) => renderer.getEntityScreenInfo(d.id) !== null).length,
      sceneMeshes: layerStats(renderer.scene).meshes,
      sceneTriangles: layerStats(renderer.scene).triangles,
      renderTriangles: renderer.renderer.info.render.triangles,
      inactiveLoadMs: +inactiveLoadMs.toFixed(3),
      padsWithRebuild, padsWithoutRebuild,
    };

    // ---- 2. First activation (terrace) before render + memory dedupe.
    const terraceDef = rebuildDefs.find((d) => d.variant === 'renewal_terrace') ?? rebuildDefs[0];
    const terraceSourceId = terraceDef.id.slice('rebuild_'.length);
    const towerDef = rebuildDefs.find((d) => d.variant === 'renewal_tower') ?? rebuildDefs[rebuildDefs.length - 1];
    const towerSourceId = towerDef.id.slice('rebuild_'.length);
    const farHole = { x: terraceDef.x + 22, z: terraceDef.z + 22 };
    const terraceActiveState = makeState('lazy-main', {
      [terraceDef.id]: { active: true, x: terraceDef.x, z: terraceDef.z, rotY: terraceDef.rotY ?? 0 },
      [terraceSourceId]: { active: false },
    }, farHole);
    const objectsBeforeActivation = renderer.objectsLayer.children.length;
    const viewsBeforeActivation = renderer.views.size;
    const tTerrace = performance.now();
    renderer.sync(terraceActiveState, [], 1 / 60, 1 / 60);
    const terraceSyncMs = performance.now() - tTerrace;
    const terraceBeforeRender = metrics(terraceDef.id);
    const tTerraceRender = performance.now();
    renderer.render();
    const terraceRenderMs = performance.now() - tTerraceRender;
    const terraceAfterRender = metrics(terraceDef.id);
    const terraceViewRef = renderer.views.get(terraceDef.id);
    const terraceGroup = terraceAfterRender.group;
    const terraceGeom = terraceViewRef?.group.children.find((c) => c.isMesh)?.geometry ?? null;
    const geometryDisposeCounts = new Map();
    if (terraceGeom) {
      geometryDisposeCounts.set(terraceGeom, 0);
      terraceGeom.addEventListener('dispose', () => geometryDisposeCounts.set(terraceGeom, geometryDisposeCounts.get(terraceGeom) + 1));
    }
    const activation = {
      before: strip(terraceBeforeRender),
      afterRender: strip(terraceAfterRender),
      syncMs: +terraceSyncMs.toFixed(3),
      renderMs: +terraceRenderMs.toFixed(3),
      addedViews: renderer.views.size - viewsBeforeActivation,
      addedObjects: renderer.objectsLayer.children.length - objectsBeforeActivation,
      otherRebuildViews: rebuildDefs.filter((d) => d.id !== terraceDef.id && renderer.views.has(d.id)).length,
    };

    // ---- 3. Swallow animation, retained hidden view, repeat activation reuse, occlusion.
    const eatEvent = {
      type: 'eat', holeId: human.id, entityId: terraceDef.id, kind: terraceDef.kind, variant: terraceDef.variant,
      x: terraceDef.x, z: terraceDef.z, toX: terraceDef.x + 1.4, toZ: terraceDef.z - 0.9,
      color: terraceDef.color, color2: terraceDef.color2, size: terraceDef.size, points: terraceDef.score ?? 0, basePoints: terraceDef.score ?? 0,
    };
    const terraceGoneState = makeState('lazy-main', {
      [terraceDef.id]: { active: false, x: terraceDef.x, z: terraceDef.z, rotY: terraceDef.rotY ?? 0 },
      [terraceSourceId]: { active: false },
    }, farHole);
    renderer.sync(terraceGoneState, [eatEvent], 1 / 60, 1 / 60);
    const sinkStart = metrics(terraceDef.id);
    const sinkFrames = [];
    for (let i = 0; i < 120; i++) {
      renderer.sync(terraceGoneState, [], 1 / 60, 1 / 60);
      const m = metrics(terraceDef.id);
      if (i === 6) sinkFrames.push({ x: m.x, z: m.z, groupScale: m.group?.scale.x ?? null });
      if (!m.sinking) break;
    }
    const sinkEnd = metrics(terraceDef.id);
    const objectsAfterSink = renderer.objectsLayer.children.length;
    const viewsAfterSink = renderer.views.size;

    const tRepeat = performance.now();
    renderer.sync(terraceActiveState, [], 1 / 60, 1 / 60);
    const repeatSyncMs = performance.now() - tRepeat;
    renderer.render();
    const repeatMetrics = metrics(terraceDef.id);
    const repeatSameView = renderer.views.get(terraceDef.id) === terraceViewRef;
    const repeatAfter = {
      syncMs: +repeatSyncMs.toFixed(3),
      sameView: repeatSameView,
      sameGroup: repeatMetrics.groupUuid === terraceAfterRender.groupUuid,
      sameGeometry: repeatMetrics.geometryUuid === terraceAfterRender.geometryUuid,
      objectsChildrenBefore: objectsAfterSink, objectsChildrenAfter: renderer.objectsLayer.children.length,
      viewsBefore: viewsAfterSink, viewsAfter: renderer.views.size,
      disposeEvents: terraceGeom ? geometryDisposeCounts.get(terraceGeom) : null,
      metrics: strip(repeatMetrics),
    };

    // Occlusion probe: hole directly under the active rebuilt footprint.
    const occlusionUnder = makeState('lazy-main', {
      [terraceDef.id]: { active: true, x: terraceDef.x, z: terraceDef.z, rotY: terraceDef.rotY ?? 0 },
      [terraceSourceId]: { active: false },
    }, { x: terraceDef.x, z: terraceDef.z, r: 1.15 });
    renderer.occlCheckAt = 0;
    renderer.sync(occlusionUnder, [], 0.12, 0.12);
    const occluded = metrics(terraceDef.id);
    const occlusionAway = makeState('lazy-main', {
      [terraceDef.id]: { active: true, x: terraceDef.x, z: terraceDef.z, rotY: terraceDef.rotY ?? 0 },
      [terraceSourceId]: { active: false },
    }, farHole);
    renderer.sync(occlusionAway, [], 0.15, 0.15);
    renderer.sync(occlusionAway, [], 0.15, 0.15);
    const restored = metrics(terraceDef.id);
    const occlusion = {
      during: { occluded: occluded.occluded, solidVisible: occluded.solidVisible, ghostVisible: occluded.ghostVisible, uniqueBytes: occluded.uniqueBytes, solidOnlyBytes: occluded.solidOnlyBytes },
      after: { occluded: restored.occluded, solidVisible: restored.solidVisible, ghostVisible: restored.ghostVisible },
    };

    // ---- 4. Round replacement cleanup (retained hidden view + active view removed and disposed).
    const disposeCounts = new Map();
    const oldGeos = new Set();
    for (const m of [terraceGeom, ...(towerDef ? [] : [])]) if (m) oldGeos.add(m);
    // Ensure both solid and ghost geometry from the terrace view are tracked.
    terraceViewRef?.group.traverse((o) => { if (o.isMesh && o.geometry) oldGeos.add(o.geometry); });
    for (const geo of oldGeos) {
      disposeCounts.set(geo, 0);
      geo.addEventListener('dispose', () => disposeCounts.set(geo, disposeCounts.get(geo) + 1));
    }
    const oldGroup = terraceGroup;
    const oldObjectsCount = renderer.objectsLayer.children.length;
    const stateRound2 = makeState('lazy-round-2');
    renderer.loadRound(stateRound2);
    const disposeList = [...disposeCounts.values()];
    const cleanup = {
      oldGroupDetached: !renderer.objectsLayer.children.includes(oldGroup),
      oldGroupNotInViews: ![...renderer.views.values()].some((v) => v.group === oldGroup),
      oldGeometryCount: oldGeos.size,
      disposeList,
      oldDisposed: disposeList.length > 0 && disposeList.every((n) => n >= 1),
      rebuildViews: rebuildDefs.filter((d) => renderer.views.has(d.id)).length,
      terraceViewExists: renderer.views.has(terraceDef.id),
      terraceRuntimeExists: renderer.entityRuntime.has(terraceDef.id),
      rebuildBoxesBound: renderer.occluderBoxes.filter((b) => rebuildIdSet.has(b.id) && b.view !== null).length,
      auditHasRebuild: renderer.getDebugAudit().viewIds.some((id) => rebuildIdSet.has(id)),
      objectsChildren: [oldObjectsCount, renderer.objectsLayer.children.length],
    };

    // ---- 5. Full reconnect (fresh loadRound) with an already-active tower: first frame ready.
    const towerActiveState = makeState('lazy-round-3', {
      [towerDef.id]: { active: true, x: towerDef.x, z: towerDef.z, rotY: towerDef.rotY ?? 0 },
      [towerSourceId]: { active: false },
    }, { x: towerDef.x + 22, z: towerDef.z + 22 });
    const tFull = performance.now();
    renderer.loadRound(towerActiveState);
    const fullLoadMs = performance.now() - tFull;
    const towerBeforeSync = metrics(towerDef.id);
    const towerFirstRenderOk = (() => {
      try {
        renderer.render();
        return renderer.renderer.info.render.triangles > 0;
      } catch {
        return false;
      }
    })();
    const fullReconnect = {
      loadMs: +fullLoadMs.toFixed(3),
      tower: strip(towerBeforeSync),
      freshGeometry: Boolean(towerBeforeSync.geometryUuid && ![...oldGeos].some((geo) => geo.uuid === towerBeforeSync.geometryUuid)),
      inactiveTerraceExists: renderer.views.has(terraceDef.id),
      rebuildViews: rebuildDefs.filter((d) => renderer.views.has(d.id)).length,
      towerFirstRenderOk,
    };

    // ---- 6. Simultaneous first activation batch.
    const batchStateInactive = makeState('lazy-round-4');
    renderer.loadRound(batchStateInactive);
    const batchDefs = rebuildDefs.slice(0, Math.min(8, rebuildDefs.length));
    const batchOverrides = {};
    for (const d of batchDefs) batchOverrides[d.id] = { active: true, x: d.x, z: d.z, rotY: d.rotY ?? 0 };
    const batchState = makeState('lazy-round-4', batchOverrides, { x: batchDefs[0].x + 30, z: batchDefs[0].z + 30 });
    const batchObjectsBefore = renderer.objectsLayer.children.length;
    const tBatch = performance.now();
    renderer.sync(batchState, [], 1 / 60, 1 / 60);
    const batchSyncMs = performance.now() - tBatch;
    const batchBeforeRender = batchDefs.map((d) => strip(metrics(d.id)));
    const tBatchRender = performance.now();
    renderer.render();
    const batchRenderMs = performance.now() - tBatchRender;
    const batch = {
      count: batchDefs.length,
      syncMs: +batchSyncMs.toFixed(3),
      renderMs: +batchRenderMs.toFixed(3),
      addedObjects: renderer.objectsLayer.children.length - batchObjectsBefore,
      views: batchBeforeRender,
      otherRebuildViews: rebuildDefs.filter((d) => !batchDefs.some((b) => b.id === d.id) && renderer.views.has(d.id)).length,
    };

    return {
      inactive,
      activation,
      sink: {
        start: strip(sinkStart),
        mid: sinkFrames[0] ?? null,
        end: strip(sinkEnd),
        objectsChildren: objectsAfterSink,
        viewsAfter: viewsAfterSink,
      },
      repeat: repeatAfter,
      occlusion,
      cleanup,
      fullReconnect,
      batch,
    };
  }, { seed: SEED, rng: RNG_SEED });

  ok(errors.length === 0, 'test page ran with real renderer and no runtime errors', errors);
  ok(result.inactive.rebuildDefs === 46, `real seed layout carries all 46 rebuild definitions (${result.inactive.rebuildDefs})`, result.inactive);
  ok(
    result.inactive.padsWithRebuild.triangles === result.inactive.padsWithoutRebuild.triangles &&
      result.inactive.padsWithRebuild.meshes === result.inactive.padsWithoutRebuild.meshes &&
      result.inactive.padsWithRebuild.geometries === result.inactive.padsWithoutRebuild.geometries,
    'baseWorld pads are identical with/without rebuild defs (no duplicate pad mesh under replacements; original pads unchanged)',
    { withRebuild: result.inactive.padsWithRebuild, withoutRebuild: result.inactive.padsWithoutRebuild },
  );
  ok(
    result.inactive.views === 0 && result.inactive.sceneGroups === 0 && result.inactive.listed === 0 &&
      result.inactive.screenInfoNonNull === 0 && result.inactive.runtimes === result.inactive.rebuildDefs &&
      result.inactive.occluderBoxes === result.inactive.rebuildDefs,
    'inactive rebuild defs at loadRound have runtime + occluder metadata only: no view, scene group, geometry or screen projection',
    result.inactive,
  );

  const act = result.activation;
  ok(
    act.before.exists && act.before.groupVisible && act.before.solid && act.before.ghost &&
      act.before.meshes === 2 && act.before.geometryCount === 1 && act.before.tris > 0 &&
      act.before.ghostSharesGeometry && act.before.uniqueBytes === act.before.solidOnlyBytes && act.before.uniqueBytes > 0 &&
      act.before.occluder && act.before.occluderBoxCount > 0 && act.before.occluderBoxViewBound,
    'first activation creates the visible model synchronously before render; solid+ghost share geometry (unique ArrayBuffer memory deduped)',
    act.before,
  );
  ok(act.addedViews === 1 && act.addedObjects === 1 && act.otherRebuildViews === 0 && act.afterRender.groupVisible, 'first activation adds exactly one view/scene group; other inactive rebuild defs stay unmodelled', act);

  const sink = result.sink;
  ok(
    sink.start.sinking && sink.start.groupVisible &&
      sink.mid && (Math.abs(sink.mid.x - sink.start.x) > 0.01 || Math.abs(sink.mid.z - sink.start.z) > 0.01 || Math.abs(sink.mid.groupScale - 1) > 0.01) &&
      !sink.end.sinking && sink.end.exists && sink.end.groupVisible === false,
    'swallow eat event still runs the sink animation and ends hidden while retaining the view',
    sink,
  );
  ok(
    result.repeat.sameView && result.repeat.sameGroup && result.repeat.sameGeometry &&
      result.repeat.metrics.groupVisible && result.repeat.metrics.solidVisible && !result.repeat.metrics.ghostVisible &&
      result.repeat.objectsChildrenBefore === result.repeat.objectsChildrenAfter &&
      result.repeat.viewsBefore === result.repeat.viewsAfter &&
      result.repeat.disposeEvents === 0,
    'repeat activation reuses the same retained view/geometry/scene node (no duplicate modelling or disposal)',
    result.repeat,
  );
  ok(
    result.occlusion.during.occluded && !result.occlusion.during.solidVisible && result.occlusion.during.ghostVisible &&
      result.occlusion.during.uniqueBytes === result.occlusion.during.solidOnlyBytes &&
      !result.occlusion.after.occluded && result.occlusion.after.solidVisible && !result.occlusion.after.ghostVisible,
    'occlusion ghost pass still toggles on the on-demand view and restores solid art with shared-buffer memory unchanged',
    result.occlusion,
  );
  ok(
    result.cleanup.oldGroupDetached && result.cleanup.oldGroupNotInViews && result.cleanup.oldDisposed &&
      result.cleanup.oldGeometryCount === 1 &&
      result.cleanup.rebuildViews === 0 && !result.cleanup.terraceViewExists && result.cleanup.terraceRuntimeExists &&
      result.cleanup.rebuildBoxesBound === 0 && !result.cleanup.auditHasRebuild,
    'round replacement disposes/detaches the retained view geometry and clears all rebuild views/occluder bindings',
    result.cleanup,
  );
  ok(
    result.fullReconnect.tower.exists && result.fullReconnect.tower.groupVisible &&
      result.fullReconnect.tower.solid && result.fullReconnect.tower.ghost &&
      result.fullReconnect.tower.ghostSharesGeometry && result.fullReconnect.tower.tris > 0 &&
      result.fullReconnect.tower.occluderBoxViewBound && result.fullReconnect.freshGeometry &&
      !result.fullReconnect.inactiveTerraceExists && result.fullReconnect.rebuildViews === 1 &&
      result.fullReconnect.towerFirstRenderOk,
    'fresh full reconnect with an active rebuilt building renders it on the first frame with fresh geometry; inactive defs remain unmodelled',
    result.fullReconnect,
  );
  const batch = result.batch;
  ok(
    batch.views.length === batch.count && batch.count === 8 &&
      batch.views.every((m) => m.exists && m.groupVisible && m.solid && m.ghost && m.ghostSharesGeometry && m.tris > 0 && m.uniqueBytes === m.solidOnlyBytes) &&
      batch.addedObjects === batch.count && batch.otherRebuildViews === 0,
    'simultaneous first activation batch builds every active view before the first render and adds nothing for inactive defs',
    batch,
  );
  ok(batch.syncMs < 400, `simultaneous activation batch stays bounded (${batch.syncMs}ms for ${batch.count} buildings)`, batch);

  const report = {
    generatedAt: new Date().toISOString(),
    browser: await browser.version(),
    baseUrl: `http://127.0.0.1:${port}`,
    outputDir: OUT,
    passed,
    result,
  };
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`\nREBUILD LAZY VIEWS PASS — ${passed} checks`);
  console.log(`report: ${path.join(OUT, 'report.json')}`);
  console.log(`timing: inactive load=${result.inactive.inactiveLoadMs}ms, single activation=${result.activation.syncMs}ms (+render ${result.activation.renderMs}ms), repeat=${result.repeat.syncMs}ms, batch(${result.batch.count})=${result.batch.syncMs}ms`);
} finally {
  if (browser) await browser.close();
  await vite.close();
}
