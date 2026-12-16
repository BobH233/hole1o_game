// Real GameRenderer.sync()/render() regressions for local building/landmark occlusion.
// Drives the actual renderer in headless Chrome with real MapLayout/SimState data:
// local hole under/behind active inedible houses, shops, large buildings, tall buildings
// and all landmarks (ferris/cupcake/lighthouse); near-wall rays inside the old 1.2 dead zone;
// rendered canvas pixels show the local hole through the local ghost pass; unrelated/far
// objects and shared materials stay untouched; leaving/death/respawn/swallow/round/menu/online restore.
// Usage: node tests/online-occlusion.renderer.mjs
import { chromium } from 'playwright-core';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const DT = 1 / 60;
let passed = 0;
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
  const page = await browser.newPage({ viewport: { width: 1024, height: 700 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  await page.goto(`http://127.0.0.1:${port}/?quality=low`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__game?.appPhase === 'menu', null, { timeout: 15000 });

  const results = await page.evaluate(() => {
    const g = window.__game;
    const renderer = g.renderer;
    const DT = 1 / 60;
    g.sim.reset('race', 'playing', { mapSeed: 12345, rngSeed: 12345 });
    const layout = g.sim.layout;
    const base = g.sim.state;

    const findDef = (kind, variant) => layout.entities.find((d) => d.kind === kind && (variant === undefined || d.variant === variant));
    const cases = [
      { key: 'house', def: findDef('house') },
      { key: 'building_shop', def: findDef('building', 'shop') },
      { key: 'building_large', def: findDef('building', 'large') },
      { key: 'tall', def: findDef('tall') },
      { key: 'landmark_ferris', def: findDef('landmark', 'landmark_ferris') },
      { key: 'landmark_cupcake', def: findDef('landmark', 'landmark_cupcake') },
      { key: 'landmark_lighthouse', def: findDef('landmark', 'landmark_lighthouse') },
    ];
    for (const c of cases) if (!c.def) throw new Error(`layout missing ${c.key}`);

    const staticDefs = layout.entities.filter((d) => d.kind === 'house' || d.kind === 'building' || d.kind === 'tall');
    const landmarkDefs = layout.entities.filter((d) => d.kind === 'landmark');
    const allOccluderDefs = staticDefs.concat(landmarkDefs);

    function makeState(holes, opts = {}) {
      return {
        ...base,
        roundId: opts.roundId ?? 'local-occlusion-test',
        phase: opts.phase ?? 'playing',
        mode: 'race',
        holes: holes.map((h, i) => {
          const src = base.holes[i % base.holes.length];
          return {
            ...src,
            id: h.id ?? src.id,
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
        }),
        entities: opts.entities ?? base.entities,
      };
    }
    const localHole = (state) => state.holes.find((h) => h.isHuman) ?? state.holes[0];
    const syncFrames = (state, frames, opts = {}) => {
      for (let i = 0; i < frames; i++) {
        renderer.sync(state, i === 0 && opts.events ? opts.events : [], opts.dt ?? DT, opts.dt ?? DT);
      }
    };
    // Force a fresh occlusion sample without advancing the visible animation timeline.
    const probeAt = (state) => {
      renderer.ambientTime += 1;
      renderer.occlCheckAt = 0;
      renderer.sync(state, [], 0, 0);
    };
    const placeLocal = (state, x, z, r) => {
      const h = localHole(state);
      h.x = x;
      h.z = z;
      h.vx = 0;
      h.vz = 0;
      if (r !== undefined) h.r = r;
      renderer.snapCamera(state);
    };

    const isGhostMat = (m) => Boolean(m && m.transparent === true && m.opacity === 0.17 && m.vertexColors === true && m.depthWrite === false);
    function meshState(view) {
      const ghosts = [];
      const originals = [];
      view.group.traverse((obj) => {
        if (!obj.isMesh) return;
        let p = obj;
        while (p) {
          if (view.target && p === view.target) return;
          p = p.parent;
        }
        if (isGhostMat(obj.material)) ghosts.push(obj);
        else originals.push(obj);
      });
      return {
        ghostCount: ghosts.length,
        ghostVisible: ghosts.filter((m) => m.visible).length,
        originalCount: originals.length,
        originalVisible: originals.filter((m) => m.visible).length,
        ghostMaterial: ghosts[0]?.material ?? null,
        ghostMaterialProps: ghosts[0]?.material
          ? {
              transparent: ghosts[0].material.transparent,
              opacity: ghosts[0].material.opacity,
              depthWrite: ghosts[0].material.depthWrite,
              vertexColors: ghosts[0].material.vertexColors,
              toneMapped: ghosts[0].material.toneMapped,
            }
          : null,
        originalMaterials: originals.map((m) => m.material),
      };
    }
    function materialSnapshot() {
      const snap = {};
      for (const def of allOccluderDefs) {
        const view = renderer.views.get(def.id);
        if (!view) continue;
        view.group.traverse((obj) => {
          if (!obj.isMesh && !obj.isSprite) return;
          const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
          for (const m of mats) {
            if (!m || !m.uuid || snap[m.uuid]) continue;
            snap[m.uuid] = {
              type: m.type,
              transparent: m.transparent,
              opacity: m.opacity,
              depthWrite: m.depthWrite,
              depthTest: m.depthTest,
              vertexColors: m.vertexColors,
              blending: m.blending,
              color: m.color ? m.color.getHex() : null,
              map: m.map ? m.map.uuid : null,
            };
          }
        });
      }
      return snap;
    }
    function sampleHolePixel() {
      renderer.render();
      const localId = renderer.state.holes.find((h) => h.isHuman)?.id ?? renderer.state.holes[0]?.id ?? '';
      const hv = renderer.getHoleView(localId);
      if (!hv) return { missing: true };
      const p = hv.container.position;
      const scr = renderer.worldToScreen(p.x, p.y + 0.025, p.z);
      const gl = renderer.renderer.getContext();
      const dpr = renderer.renderer.getPixelRatio();
      const px = Math.round(scr.x * dpr);
      const py = Math.round(gl.drawingBufferHeight - scr.y * dpr);
      const buf = new Uint8Array(4);
      let lumSum = 0;
      let n = 0;
      for (let dx = -2; dx <= 2; dx++) {
        for (let dy = -2; dy <= 2; dy++) {
          const rx = px + dx;
          const ry = py + dy;
          if (rx < 0 || ry < 0 || rx >= gl.drawingBufferWidth || ry >= gl.drawingBufferHeight) continue;
          gl.readPixels(rx, ry, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, buf);
          lumSum += 0.2126 * buf[0] + 0.7152 * buf[1] + 0.0722 * buf[2];
          n += 1;
        }
      }
      return {
        visible: scr.visible,
        x: Math.round(scr.x),
        y: Math.round(scr.y),
        lum: n ? +(lumSum / n).toFixed(1) : -1,
        labelVisible: hv.label.visible,
        labelDepthTest: hv.label.material.depthTest,
        labelRenderOrder: hv.label.renderOrder,
        bodyVisible: hv.container.visible,
      };
    }

    // Safe open point far from every static occluder for leave/restore and respawn checks.
    let openPoint = { x: 0, z: 0 };
    {
      let best = -1;
      for (let x = -54; x <= 66; x += 4) {
        for (let z = -44; z <= 44; z += 4) {
          let d = Infinity;
          for (const def of allOccluderDefs) d = Math.min(d, Math.hypot(x - def.x, z - def.z));
          if (d > best) {
            best = d;
            openPoint = { x, z };
          }
        }
      }
    }

    const occIds = new Set(renderer.occluderBoxes.map((b) => b.id));
    const boxCount = renderer.occluderBoxes.length;
    const allIdsCovered = allOccluderDefs.every((d) => occIds.has(d.id));
    const landmarkBoxCounts = Object.fromEntries(landmarkDefs.map((d) => [d.id, renderer.occluderBoxes.filter((b) => b.id === d.id).length]));

    let sharedGhostMaterial = null;
    const under = [];
    const pixels = [];
    const leave = [];
    const far = [];
    const nearWalls = [];
    for (const c of cases) {
      const def = c.def;
      const state = makeState([{ isHuman: true, x: def.x, z: def.z, r: 1.15 }]);
      renderer.loadRound(state, layout);
      const beforeMats = materialSnapshot();
      syncFrames(state, 8);
      const view = renderer.views.get(def.id);
      const underMesh = meshState(view);
      if (!sharedGhostMaterial && underMesh.ghostMaterial) sharedGhostMaterial = underMesh.ghostMaterial;
      const ghostSharedOk = Boolean(underMesh.ghostMaterial && underMesh.ghostMaterial === sharedGhostMaterial);
      const pix = sampleHolePixel();
      // Far static occluders (>40 world units from the local hole) must stay untouched.
      const farViews = [];
      for (const d of allOccluderDefs) {
        if (d.id === def.id) continue;
        if (Math.hypot(d.x - def.x, d.z - def.z) > 45) {
          const fv = renderer.views.get(d.id);
          farViews.push({ id: d.id, occluded: fv.occluded, ...meshState(fv) });
        }
      }
      const nearFar = farViews.slice(0, 6).map((f) => ({
        id: f.id,
        occluded: f.occluded,
        ghostVisible: f.ghostVisible,
        originalsAllVisible: f.originalVisible === f.originalCount,
      }));
      under.push({
        key: c.key,
        id: def.id,
        occluded: view.occluded,
        occluderFlag: view.occluder,
        ...underMesh,
        ghostSharedOk,
        rendererState: {
          viewOccluded: renderer.getEntityScreenInfo(def.id)?.occluded,
          untilForId: renderer.occludedUntil.get(def.id) ?? null,
        },
      });
      pixels.push({ key: c.key, id: def.id, ...pix, occluded: view.occluded, ghostVisible: underMesh.ghostVisible });
      far.push({
        key: c.key,
        farCount: farViews.length,
        farOccluded: farViews.filter((f) => f.occluded).map((f) => f.id),
        farGhostVisible: farViews.filter((f) => f.ghostVisible > 0).map((f) => f.id),
        farOriginalsHidden: farViews.filter((f) => f.originalVisible !== f.originalCount).map((f) => f.id),
        sample: nearFar,
      });

      // Leave the building with real time stepping (> 0.24s hold): solid art must come back.
      placeLocal(state, openPoint.x, openPoint.z, 1.15);
      syncFrames(state, 24);
      const afterLeaveMesh = meshState(view);
      leave.push({
        key: c.key,
        id: def.id,
        occluded: view.occluded,
        ghostsVisible: afterLeaveMesh.ghostVisible,
        originalsVisible: afterLeaveMesh.originalVisible,
        originalCount: afterLeaveMesh.originalCount,
        ghostCount: afterLeaveMesh.ghostCount,
        untilForId: renderer.occludedUntil.get(def.id) ?? null,
        materialsEqual: JSON.stringify(materialSnapshot()) === JSON.stringify(beforeMats),
      });

      // Near-wall dead-zone points + larger inedible hole radius for this entity.
      const pts = [{ x: def.x, z: def.z }];
      if (def.kind === 'landmark') {
        const rot = def.rotY ?? 0;
        const cos = Math.cos(rot);
        const sin = Math.sin(rot);
        const localPts =
          def.variant === 'landmark_ferris'
            ? [
                [4.2, 0],
                [-4.2, 0],
                [0, 3.2],
                [3.2, 0],
              ]
            : [
                [2.7, 0],
                [-2.7, 0],
                [0, 2.7],
                [0, -2.7],
              ];
        for (const [lx, lz] of localPts) pts.push({ x: def.x + lx * cos + lz * sin, z: def.z - lx * sin + lz * cos });
      } else {
        const hw = (def.w ?? 4) / 2;
        const hd = (def.d ?? 4) / 2;
        pts.push(
          { x: def.x + hw - 0.18, z: def.z },
          { x: def.x - hw + 0.18, z: def.z },
          { x: def.x, z: def.z + hd - 0.18 },
          { x: def.x, z: def.z - hd + 0.18 },
          { x: def.x + hw - 0.18, z: def.z + hd - 0.18 },
        );
      }
      const nearPointMisses = [];
      const radii = [1.15, Math.max(1.15, (def.size ?? 2) * 0.85)];
      for (const r of radii) {
        for (const pt of pts) {
          placeLocal(state, pt.x, pt.z, r);
          probeAt(state);
          if (!view.occluded) nearPointMisses.push({ x: +pt.x.toFixed(2), z: +pt.z.toFixed(2), r: +r.toFixed(2) });
        }
      }
      // Open-side point of the same radius should not fade this entity.
      const reach = Math.max(1, radii[1]);
      const hw = (def.w ?? 4) / 2;
      const hd = (def.d ?? 4) / 2;
      const outsidePt =
        def.kind === 'landmark'
          ? { x: def.x + 8.5, z: def.z + 8.5 }
          : { x: def.x + hw + reach + 1.5, z: def.z };
      placeLocal(state, outsidePt.x, outsidePt.z, radii[1]);
      probeAt(state);
      const outsideFaded = view.occluded;
      let adjacentCornerFaded = null;
      if (def.kind === 'landmark') {
        const rot = def.rotY ?? 0;
        const cos = Math.cos(rot);
        const sin = Math.sin(rot);
        // Just outside the round landmark footprint at 45°: must stay opaque for a small hole.
        const [lx, lz] = def.variant === 'landmark_ferris' ? [3.2, 3.2] : [3.0, 3.0];
        placeLocal(state, def.x + lx * cos + lz * sin, def.z - lx * sin + lz * cos, 1.15);
        probeAt(state);
        adjacentCornerFaded = view.occluded;
      }
      nearWalls.push({ key: c.key, id: def.id, points: pts.length, radii, nearPointMisses, outsideFaded, adjacentCornerFaded });
    }

    // Material sharing / no cross-contamination: all ghosts share GHOST_MAT; all solid
    // materials keep their own values; no scene material property changes across a fade cycle.
    const matState = (() => {
      const def = cases[1].def; // shop has solid + sign extras
      const state = makeState([{ isHuman: true, x: def.x, z: def.z, r: 1.15 }]);
      renderer.loadRound(state, layout);
      const before = materialSnapshot();
      const ghostMats = new Set();
      const solidMats = new Set();
      let extraMatIdsBefore = null;
      for (const d of allOccluderDefs) {
        const v = renderer.views.get(d.id);
        const ms = meshState(v);
        if (ms.ghostMaterial) ghostMats.add(ms.ghostMaterial);
        for (const m of ms.originalMaterials) if (m) solidMats.add(m);
      }
      const shopView = renderer.views.get(def.id);
      extraMatIdsBefore = shopView.group.children
        .filter((o) => o.isMesh && !isGhostMat(o.material))
        .map((o) => o.material.uuid)
        .sort();
      syncFrames(state, 8);
      const ghostMat = [...ghostMats][0];
      const underMesh = meshState(shopView);
      const ghostProps = {
        transparent: ghostMat?.transparent,
        opacity: ghostMat?.opacity,
        depthWrite: ghostMat?.depthWrite,
        vertexColors: ghostMat?.vertexColors,
        toneMapped: ghostMat?.toneMapped,
      };
      const solidMat = [...solidMats].find((m) => !isGhostMat(m));
      const solidProps = {
        transparent: solidMat?.transparent,
        opacity: solidMat?.opacity,
        vertexColors: solidMat?.vertexColors,
      };
      placeLocal(state, openPoint.x, openPoint.z, 1.15);
      syncFrames(state, 24);
      const after = materialSnapshot();
      const extraMatIdsAfter = shopView.group.children
        .filter((o) => o.isMesh && !isGhostMat(o.material))
        .map((o) => o.material.uuid)
        .sort();
      return {
        ghostMaterialCount: ghostMats.size,
        solidMaterialCount: solidMats.size,
        ghostProps,
        solidProps,
        shopHasGhostAndOriginal: underMesh.ghostCount > 0 && underMesh.originalCount > 0,
        beforeAfterEqual: JSON.stringify(before) === JSON.stringify(after),
        extraMaterialRefsPreserved: JSON.stringify(extraMatIdsBefore) === JSON.stringify(extraMatIdsAfter),
        materialCount: Object.keys(before).length,
      };
    })();

    // Swallow/sink restore: eating an occluding entity restores solid art immediately and
    // keeps it solid through the sink animation (no lingering ghost).
    const swallow = [];
    for (const c of cases) {
      const def = c.def;
      const state = makeState([{ isHuman: true, x: def.x, z: def.z, r: 1.15 }]);
      renderer.loadRound(state, layout);
      syncFrames(state, 8);
      const view = renderer.views.get(def.id);
      const wasOccluded = view.occluded;
      const localId = localHole(state).id;
      const entities = { ...state.entities, [def.id]: { ...state.entities[def.id], active: false } };
      const eatState = { ...state, entities };
      const ev = {
        type: 'eat',
        holeId: localId,
        entityId: def.id,
        kind: def.kind,
        variant: def.variant ?? '',
        x: def.x,
        z: def.z,
        basePoints: 10,
        points: 10,
        multiplier: 1,
        combo: 1,
        toX: def.x,
        toZ: def.z,
        size: def.size ?? 1,
        color: '#ff8b72',
        color2: '#fff1c0',
      };
      renderer.sync(eatState, [ev], DT, DT);
      const immediate = {
        occluded: view.occluded,
        ...meshState(view),
        sinking: Boolean(renderer.entityRuntime.get(def.id)?.sink),
        untilForId: renderer.occludedUntil.get(def.id) ?? null,
      };
      syncFrames(eatState, 4);
      const mid = { occluded: view.occluded, ...meshState(view) };
      // Let the longest sink (landmark, 1.05s) finish.
      syncFrames(eatState, 80);
      const end = {
        occluded: view.occluded,
        groupVisible: view.group.visible,
        sinking: Boolean(renderer.entityRuntime.get(def.id)?.sink),
        ghostVisible: meshState(view).ghostVisible,
      };
      swallow.push({ key: c.key, id: def.id, wasOccluded, immediate, mid, end });
    }

    // Lifecycle: menu/ready, local death, local respawn, new round, local holeEat event.
    const lifecycle = {};
    {
      const def = cases[0].def;
      const state = makeState([{ isHuman: true, x: def.x, z: def.z, r: 1.15 }]);
      renderer.loadRound(state, layout);
      syncFrames(state, 8);
      const view = renderer.views.get(def.id);
      const fadeFirst = view.occluded;
      const readyState = { ...state, phase: 'ready' };
      syncFrames(readyState, 2);
      const readyMesh = meshState(view);
      lifecycle.ready = {
        wasOccluded: fadeFirst,
        occluded: view.occluded,
        ghostsVisible: readyMesh.ghostVisible,
        originalsVisible: readyMesh.originalVisible,
        originalCount: readyMesh.originalCount,
        untilSize: renderer.occludedUntil.size,
      };

      // death restores immediately even while the hole still sits under the footprint
      const deadState = { ...makeState([{ isHuman: true, x: def.x, z: def.z, r: 1.15 }]), roundId: 'local-occlusion-life', holes: state.holes.map((h) => ({ ...h, alive: false })) };
      renderer.loadRound(deadState, layout);
      const deadView = renderer.views.get(def.id);
      const playState = { ...deadState, holes: deadState.holes.map((h) => ({ ...h, alive: true })) };
      syncFrames(playState, 8);
      const deadWasOccluded = deadView.occluded;
      const deadNow = { ...playState, holes: playState.holes.map((h) => ({ ...h, alive: false })) };
      renderer.sync(deadNow, [], DT, DT);
      const deadMesh = meshState(deadView);
      lifecycle.death = {
        wasOccluded: deadWasOccluded,
        occluded: deadView.occluded,
        ghostsVisible: deadMesh.ghostVisible,
        originalsVisible: deadMesh.originalVisible,
        originalCount: deadMesh.originalCount,
        untilSize: renderer.occludedUntil.size,
      };

      // respawn at open point restores; respawn directly under a building fades again
      const respawnState = { ...deadNow, holes: deadNow.holes.map((h) => ({ ...h, alive: true, x: openPoint.x, z: openPoint.z, r: 1.15 })) };
      const respawnEvents = [{ type: 'playerRespawn', x: openPoint.x, z: openPoint.z, r: 1.15, shieldUntil: 5 }];
      renderer.sync(respawnState, respawnEvents, DT, DT);
      syncFrames(respawnState, 24);
      const respawnMesh = meshState(deadView);
      const respawnAtOpen = {
        occluded: deadView.occluded,
        ghostsVisible: respawnMesh.ghostVisible,
        originalsVisible: respawnMesh.originalVisible,
        originalCount: respawnMesh.originalCount,
      };
      const hv = renderer.getHoleView(localHole(respawnState).id);
      const respawnHoleVisible = Boolean(hv && hv.container.visible && hv.label.visible);
      lifecycle.respawn = { ...respawnAtOpen, holeVisible: respawnHoleVisible };
      const respawnUnder = { ...respawnState, holes: respawnState.holes.map((h) => ({ ...h, x: def.x, z: def.z })) };
      probeAt(respawnUnder);
      lifecycle.respawnUnder = { occluded: deadView.occluded };

      // local holeEat victim event + death state releases immediately
      const eatSeed = makeState([{ isHuman: true, x: def.x, z: def.z, r: 1.15 }], { roundId: 'local-occlusion-eaten' });
      renderer.loadRound(eatSeed, layout);
      syncFrames(eatSeed, 8);
      const evView = renderer.views.get(def.id);
      const eatWasOccluded = evView.occluded;
      const victimId = localHole(eatSeed).id;
      // Even if the alive=false snapshot arrives a frame later (online interpolation),
      // the absorb animation must release the fade immediately.
      const eatVictimState = eatSeed;
      const holeEatEvent = { type: 'holeEat', eaterId: 'ai_pink', victimId, toX: def.x, toZ: def.z, x: def.x, z: def.z, points: 25, multiplier: 1, combo: 1, color: '#ff3d9a', color2: '#22e3ff', victimWasHuman: true };
      renderer.sync(eatVictimState, [holeEatEvent], DT, DT);
      const eatVictimMesh = meshState(evView);
      lifecycle.holeEatVictim = {
        wasOccluded: eatWasOccluded,
        occluded: evView.occluded,
        ghostsVisible: eatVictimMesh.ghostVisible,
        originalsVisible: eatVictimMesh.originalVisible,
        originalCount: eatVictimMesh.originalCount,
        animActive: renderer.holeAnims.has(victimId),
      };

      // new round: old fade never carries over, new views start solid, scene child count stable
      const oldAudit = renderer.getDebugAudit();
      const round2 = makeState([{ isHuman: true, x: openPoint.x, z: openPoint.z, r: 1.15 }], { roundId: 'local-occlusion-round-2' });
      renderer.loadRound(round2, layout);
      syncFrames(round2, 3);
      const newAudit = renderer.getDebugAudit();
      const anyOccluded = [...renderer.views.values()].some((v) => v.occluded);
      const anyGhostVisible = [...renderer.views.keys()].some((id) => meshState(renderer.views.get(id)).ghostVisible > 0);
      lifecycle.roundChange = {
        anyOccluded,
        anyGhostVisible,
        untilSize: renderer.occludedUntil.size,
        childrenStable: oldAudit.objectsChildren === newAudit.objectsChildren,
        oldChildren: oldAudit.objectsChildren,
        newChildren: newAudit.objectsChildren,
      };
    }

    // Online-like state: local isHuman hole may not be first; only the local hole drives fades.
    const online = (() => {
      const localTarget = cases[1].def; // shop
      const remoteTarget = cases[0].def; // house
      const state = makeState(
        [
          { id: 'p_remote', isHuman: false, x: remoteTarget.x, z: remoteTarget.z, r: 1.15 },
          { id: 'p_local', isHuman: true, x: localTarget.x, z: localTarget.z, r: 1.15 },
          { id: 'ai_1', isHuman: false, x: openPoint.x, z: openPoint.z, r: 1.15 },
        ],
        { roundId: 'm_ONLINE_OCCLUSION' },
      );
      renderer.loadRound(state, layout);
      syncFrames(state, 8);
      const localView = renderer.views.get(localTarget.id);
      const remoteView = renderer.views.get(remoteTarget.id);
      const localMesh = meshState(localView);
      const remoteMesh = meshState(remoteView);
      const firstFade = {
        localOccluded: localView.occluded,
        localGhostVisible: localMesh.ghostVisible,
        remoteOccluded: remoteView.occluded,
        remoteGhostVisible: remoteMesh.ghostVisible,
        remoteOriginalsVisible: remoteMesh.originalVisible,
        camFocus: renderer.getCameraInfo(),
        localHoleId: localHole(state).id,
        localHoleFirst: state.holes[0].id === localHole(state).id,
      };
      // Move local under the remote house: house fades for local; old shop restores.
      placeLocal(state, remoteTarget.x, remoteTarget.z, 1.15);
      probeAt(state);
      const secondFade = {
        houseOccludedByLocal: remoteView.occluded,
        houseGhostVisible: meshState(remoteView).ghostVisible,
      };
      placeLocal(state, openPoint.x, openPoint.z, 1.15);
      syncFrames(state, 24);
      const restored = {
        houseOccluded: remoteView.occluded,
        houseGhostVisible: meshState(remoteView).ghostVisible,
        houseOriginalsVisible: meshState(remoteView).originalVisible,
        houseOriginalCount: meshState(remoteView).originalCount,
      };
      return { firstFade, secondFade, restored };
    })();

    return {
      cases: cases.map((c) => ({ key: c.key, id: c.def.id, kind: c.def.kind, variant: c.def.variant })),
      boxCount,
      staticCount: staticDefs.length,
      allIdsCovered,
      landmarkBoxCounts,
      openPoint,
      under,
      pixels,
      leave,
      far,
      nearWalls,
      materials: matState,
      swallow,
      lifecycle,
      online,
    };
  });

  ok(errors.length === 0, 'page loaded and ran real GameRenderer.sync()/render() without runtime errors', errors);
  ok(results.cases.length === 7, 'layout exercise covers house, shop, large building, tall building and all 3 landmarks', results.cases);
  ok(results.allIdsCovered, 'every active house/building/tall/landmark has an occluder envelope');
  ok(results.boxCount === results.staticCount + 4, 'occluder envelopes cover all buildings plus 4 landmark volumes (ferris wheel + plaza, cupcake, lighthouse)', { boxCount: results.boxCount, staticCount: results.staticCount });
  ok(results.landmarkBoxCounts.landmark_ferris === 2 && results.landmarkBoxCounts.landmark_clock === 1 && results.landmarkBoxCounts.landmark_light === 1, 'ferris has wheel + plaza envelopes; cupcake/lighthouse each have one tight envelope', results.landmarkBoxCounts);

  for (const c of results.cases) {
    const u = results.under.find((x) => x.key === c.key);
    ok(
      u.occluded && u.occluderFlag && u.ghostCount > 0 && u.ghostVisible === u.ghostCount && u.originalVisible === 0,
      `${c.key}: local hole under footprint fades only that view to shared ghost pass`,
      u,
    );
    ok(u.ghostSharedOk && u.ghostMaterialProps && u.ghostMaterialProps.opacity === 0.17, `${c.key}: ghost reuses shared translucent material without mutation`, { ghostSharedOk: u.ghostSharedOk, props: u.ghostMaterialProps });
    const p = results.pixels.find((x) => x.key === c.key);
    ok(
      p && p.visible && p.lum >= 0 && p.lum < 70 && p.labelVisible && p.labelDepthTest === false && p.labelRenderOrder >= 40 && p.bodyVisible,
      `${c.key}: rendered canvas shows the local dark hole disk + readable label through translucent building`,
      { ...p, canvas: 'dark disk luminance < 70', occluded: p?.occluded },
    );
    const l = results.leave.find((x) => x.key === c.key);
    ok(
      l && !l.occluded && l.ghostsVisible === 0 && l.originalsVisible === l.originalCount && l.untilForId === null,
      `${c.key}: leaving the building restores opaque art and hides ghosts`,
      l,
    );
    ok(l?.materialsEqual, `${c.key}: full scene material properties stay identical across fade/restore`, l);
    const f = results.far.find((x) => x.key === c.key);
    ok(
      f && f.farCount > 0 && f.farOccluded.length === 0 && f.farGhostVisible.length === 0 && f.farOriginalsHidden.length === 0,
      `${c.key}: distant unrelated buildings/landmarks never turn translucent`,
      f,
    );
    const nw = results.nearWalls.find((x) => x.key === c.key);
    ok(
      nw && nw.nearPointMisses.length === 0 && nw.outsideFaded === false && (c.kind !== 'landmark' || nw.adjacentCornerFaded === false),
      `${c.key}: near-wall/corner points + larger inedible radius bypass the 1.2 dead zone while open-side stays solid`,
      nw,
    );

    const s = results.swallow.find((x) => x.key === c.key);
    ok(
      s && s.wasOccluded && s.immediate.occluded === false && s.immediate.ghostVisible === 0 && s.immediate.originalVisible === s.immediate.originalCount && s.immediate.sinking && s.immediate.untilForId === null,
      `${c.key}: swallow restores solid art immediately instead of leaving a ghost`,
      s,
    );
    ok(s && s.mid.occluded === false && s.mid.ghostVisible === 0 && s.end.occluded === false && !s.end.groupVisible && !s.end.sinking && s.end.ghostVisible === 0, `${c.key}: sink animation stays opaque and hidden after completion`, s);
  }

  ok(
    results.materials.ghostMaterialCount === 1 && results.materials.solidMaterialCount >= 1 && results.materials.ghostProps.transparent === true && results.materials.ghostProps.depthWrite === false && results.materials.ghostProps.vertexColors === true && results.materials.solidProps.transparent === false && results.materials.solidProps.opacity === 1,
    'buildings + landmarks share one untouched GHOST_MAT and keep solid materials distinct',
    results.materials,
  );
  ok(results.materials.beforeAfterEqual && results.materials.extraMaterialRefsPreserved, 'no scene material is cross-contaminated or swapped by fading', results.materials);

  ok(
    results.lifecycle.ready.wasOccluded && !results.lifecycle.ready.occluded && results.lifecycle.ready.ghostsVisible === 0 && results.lifecycle.ready.originalsVisible === results.lifecycle.ready.originalCount && results.lifecycle.ready.untilSize === 0,
    'menu/ready phase clears every fade and restores opaque art',
    results.lifecycle.ready,
  );
  ok(
    results.lifecycle.death.wasOccluded && !results.lifecycle.death.occluded && results.lifecycle.death.ghostsVisible === 0 && results.lifecycle.death.originalsVisible === results.lifecycle.death.originalCount && results.lifecycle.death.untilSize === 0,
    'local death restores buildings immediately even under the footprint',
    results.lifecycle.death,
  );
  ok(
    !results.lifecycle.respawn.occluded && results.lifecycle.respawn.ghostsVisible === 0 && results.lifecycle.respawn.originalsVisible === results.lifecycle.respawn.originalCount && results.lifecycle.respawn.holeVisible,
    'local respawn restores building and local hole indicator',
    results.lifecycle.respawn,
  );
  ok(results.lifecycle.respawnUnder.occluded, 'respawn directly under a new building fades that building again', results.lifecycle.respawnUnder);
  ok(
    results.lifecycle.holeEatVictim.wasOccluded && !results.lifecycle.holeEatVictim.occluded && results.lifecycle.holeEatVictim.ghostsVisible === 0 && results.lifecycle.holeEatVictim.originalsVisible === results.lifecycle.holeEatVictim.originalCount && results.lifecycle.holeEatVictim.animActive,
    'local holeEat victim restores art during absorb animation even before alive=false arrives',
    results.lifecycle.holeEatVictim,
  );
  ok(
    !results.lifecycle.roundChange.anyOccluded && !results.lifecycle.roundChange.anyGhostVisible && results.lifecycle.roundChange.untilSize === 0 && results.lifecycle.roundChange.childrenStable,
    'round change clears fades with stable scene graph',
    results.lifecycle.roundChange,
  );

  ok(
    results.online.firstFade.localHoleFirst === false &&
      results.online.firstFade.localOccluded &&
      results.online.firstFade.localGhostVisible > 0 &&
      !results.online.firstFade.remoteOccluded &&
      results.online.firstFade.remoteGhostVisible === 0,
    'online mixed state: local hole (even when not first) fades its building; remote hole does not fade unrelated art',
    results.online.firstFade,
  );
  ok(
    results.online.secondFade.houseOccludedByLocal &&
      results.online.secondFade.houseGhostVisible > 0 &&
      !results.online.restored.houseOccluded &&
      results.online.restored.houseGhostVisible === 0 &&
      results.online.restored.houseOriginalsVisible === results.online.restored.houseOriginalCount,
    'online local hole switches buildings and restores on leave',
    results.online,
  );

  console.log(`\nONLINE OCCLUSION RENDERER PASS — ${passed} checks`);
} finally {
  if (browser) await browser.close();
  await vite.close();
}
