// Repeatable seeded-city validation & regeneration checks (outer park bounds, real outer trees, layout connectivity).
// Usage: npm run test:map            (env: URL=http://127.0.0.1:5173/?quality=high, SEEDS=120)
import { chromium } from 'playwright-core';

const URL = process.env.URL || 'http://127.0.0.1:5173/?quality=high';
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SEED_COUNT = Math.max(100, Number(process.env.SEEDS || 120));
const SEEDS = Array.from({ length: SEED_COUNT }, (_, i) => ((0x51a7c0de + Math.imul(i + 1, 0x9e3779b1)) >>> 0));
// Expanded playable field: west/north/south outer park + unchanged east coast bound (maxX=76).
const OUTER_BOUNDS = { minX: -78, maxX: 76, minZ: -66, maxZ: 66 };

let passed = 0;
function ok(cond, message, detail) {
  if (!cond) {
    const extra = detail === undefined ? '' : `\n  detail: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
    throw new Error(`ASSERT FAILED: ${message}${extra}`);
  }
  passed += 1;
  console.log(`  ✓ ${message}`);
}

function runReachabilityInPage(args) {
  const { seed, mode, bounds } = args;
  const g = window.__game;
  const sim = g.sim;
  sim.reset(mode, 'playing', { mapSeed: seed >>> 0, rngSeed: 0x1234567 });
  const L = sim.layout;
  const defs = L.entityMap;
  const { minX, maxX, minZ, maxZ } = bounds;
  // NOTE: this grid BFS treats large scene items as opaque footprints as a conservative
  // scene-clear connectivity / layout-quality probe only. It is NOT the hole movement model
  // (holes move freely through scene props/buildings); movement itself is covered by the
  // real Simulation/Match boundary probes. Do not describe these checks as collision blockers.
  const step = 0.7;
  const nx = Math.floor((maxX - minX) / step) + 1;
  const nz = Math.floor((maxZ - minZ) / step) + 1;
  const cx = (i) => minX + i * step;
  const cz = (j) => minZ + j * step;

  const bfs = (radius, blockers, start) => {
    const vis = new Uint8Array(nx * nz);
    const free = (x, z) => {
      if (x < minX || x > maxX || z < minZ || z > maxZ) return false;
      for (const b of blockers) {
        if (Math.hypot(x - b.x, z - b.z) < b.solidR + radius * 0.38) return false;
      }
      return true;
    };
    const si = Math.round((start.x - minX) / step);
    const sj = Math.round((start.z - minZ) / step);
    const q = [];
    for (let di = -2; di <= 2; di++) {
      for (let dj = -2; dj <= 2; dj++) {
        const i = si + di, j = sj + dj;
        if (i < 0 || j < 0 || i >= nx || j >= nz) continue;
        if (free(cx(i), cz(j))) { vis[j * nx + i] = 1; q.push([i, j]); }
      }
    }
    let head = 0;
    while (head < q.length) {
      const [i, j] = q[head++];
      for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const ni = i + di, nj = j + dj;
        if (ni < 0 || nj < 0 || ni >= nx || nj >= nz) continue;
        const idx = nj * nx + ni;
        if (vis[idx]) continue;
        if (!free(cx(ni), cz(nj))) continue;
        vis[idx] = 1;
        q.push([ni, nj]);
      }
    }
    return { vis, free };
  };
  const reconDistTo = (vis, tx, tz) => {
    let best = Infinity;
    for (let j = 0; j < nz; j++) {
      for (let i = 0; i < nx; i++) {
        if (!vis[j * nx + i]) continue;
        const d = Math.hypot(cx(i) - tx, cz(j) - tz);
        if (d < best) best = d;
      }
    }
    return best;
  };

  // 1. Starting hole (r = 0.92): route from every spawn to immediate food and to at least one pickup.
  const startR = 0.92;
  const blockersSmall = L.entities.filter((d) => d.solidR > 0 && !d.routeId && d.size > startR + 1e-6 && d.id !== 'truck_01');
  const immediate = L.entities.filter((d) => (d.kind === 'ped' || d.kind === 'prop') && d.size <= startR + 1e-6 && !d.routeId);
  const spawnReport = [];
  for (const h of L.holes) {
    const { vis } = bfs(startR, blockersSmall, { x: h.spawnX, z: h.spawnZ });
    let reachItems = 0;
    for (const d of immediate) {
      const pose = d.routeId ? { x: d.x, z: d.z } : { x: d.x, z: d.z };
      // static props only here; peds start on their routes
      if (d.routeId) continue;
      if (reconDistTo(vis, pose.x, pose.z) <= startR + d.size * 0.28 + 0.1) reachItems += 1;
    }
    const reachPickup = L.pickups.some((p) => reconDistTo(vis, p.x, p.z) <= startR * 0.5 + 1.05 + 0.2);
    spawnReport.push({ id: h.id, reachItems, reachPickup });
  }

  // 2. A mid-game hole (r = 2.35, level 2 / house-eater) can walk between all four spawn districts and
  //    reach the approach ring of each of the three landmarks without crossing bigger buildings.
  const midR = 2.35;
  const blockersMid = L.entities.filter((d) => d.solidR > 0 && !d.routeId && d.size > midR + 1e-6 && d.kind !== 'cargo' && d.kind !== 'drop');
  const mid = bfs(midR, blockersMid, { x: L.holes[0].spawnX, z: L.holes[0].spawnZ });
  const landmarkReach = L.landmarkIds.map((id) => {
    const d = defs[id];
    return { id, ringDist: +reconDistTo(mid.vis, d.x, d.z).toFixed(2), reachable: reconDistTo(mid.vis, d.x, d.z) <= 4.2 };
  });
  const spawnReach = L.holes.map((h) => ({ id: h.id, dist: +reconDistTo(mid.vis, h.spawnX, h.spawnZ).toFixed(2) }));

  // 3. Landmark footprints never overlap each other or any eaten-on-landmark blockers.
  const landmarkPairs = [];
  for (let i = 0; i < L.landmarkIds.length; i++) {
    for (let j = i + 1; j < L.landmarkIds.length; j++) {
      const a = defs[L.landmarkIds[i]], b = defs[L.landmarkIds[j]];
      landmarkPairs.push(+Math.hypot(a.x - b.x, a.z - b.z).toFixed(2));
    }
  }
  // 4. Outer park treeline: real tree entities (not backdrop decor), spread over the new ring
  //    and connected to the shared city by scene-clear open routes.
  const outerTrees = L.entities.filter((d) => d.kind === 'tree' && (d.x < -58 || Math.abs(d.z) > 48));
  const outerTreeReport = outerTrees.map((d) => ({
    id: d.id,
    x: d.x,
    z: d.z,
    variant: d.variant,
    size: d.size,
    score: d.score,
    baseY: d.baseY,
    reach: +reconDistTo(mid.vis, d.x, d.z).toFixed(2),
    inBounds: d.x >= minX && d.x <= maxX && d.z >= minZ && d.z <= maxZ,
    isTree: d.kind === 'tree',
  }));
  return {
    seed: L.mapSeed,
    mode: L.mode,
    spawnReport,
    landmarkReach,
    spawnReach,
    landmarkPairs,
    landmarkIds: L.landmarkIds.slice(),
    holes: L.holes.map((h) => ({ id: h.id, x: h.spawnX, z: h.spawnZ })),
    outerTreeReport,
    outerTreeVariants: [...new Set(outerTrees.map((d) => d.variant))].sort(),
    outerTreeColors: [...new Set(outerTrees.map((d) => d.color))].length,
  };
}

function runOuterParkMovementProbe(args) {
  const { seed, bounds } = args;
  const g = window.__game;
  const sim = g.sim;
  sim.reset('race', 'playing', { mapSeed: seed >>> 0, rngSeed: 0x1234567 });
  const p = sim.state.holes.find((h) => h.isHuman);
  for (const h of sim.state.holes) if (h !== p) { h.alive = false; h.respawnAt = 999; }
  Object.assign(p, { alive: true, respawnAt: 0, shieldUntil: 1e9, score: 0, x: 15, z: 46, r: 1.2, vx: 0, vz: 0, combo: 0, comboUntil: 0, boostUntil: 0 });
  const target = sim.layout.entities.find((d) => d.kind === 'tree' && Math.abs(d.x - 15) < 1e-6 && Math.abs(d.z - 53.6) < 1e-6);
  const eaten = [];
  let maxZ = -Infinity;
  for (let i = 0; i < 240; i++) {
    for (const ev of sim.step(1 / 60, { player: { seq: i + 1, moveX: 0, moveZ: 1 } })) {
      if (ev.type === 'eat') eaten.push(ev.entityId);
    }
    maxZ = Math.max(maxZ, p.z);
  }
  return {
    seed: sim.layout.mapSeed,
    targetId: target?.id ?? null,
    crossedOldEdge: maxZ > 47.8,
    reachedNewEdge: Math.abs(p.z - bounds.maxZ) < 1e-3,
    maxZ: +maxZ.toFixed(3),
    finalZ: +p.z.toFixed(3),
    ateTree: Boolean(target && eaten.includes(target.id)),
    score: Math.round(p.score),
    r: +p.r.toFixed(3),
    bounded: maxZ <= bounds.maxZ + 1e-6,
  };
}

function runAiGrowthInPage(args) {
  const { seed } = args;
  const g = window.__game;
  const sim = g.sim;
  const DT = 1 / 60;
  sim.reset('race', 'playing', { mapSeed: seed >>> 0, rngSeed: 0x2468ace });
  const p = sim.state.holes.find((h) => h.isHuman);
  p.alive = false;
  p.respawnAt = 999; // passive player: verify AIs keep growing on their own for the whole round
  const ai = sim.state.holes.filter((h) => !h.isHuman);
  const rec = Object.fromEntries(ai.map((h) => [h.id, { first: 0, second: 0, r0: h.r, eaten: 0 }]));
  let finite = true;
  for (let step = 0; step < 7400 && sim.state.phase !== 'ended'; step++) {
    const evs = sim.step(DT, {});
    for (const ev of evs) {
      if (ev.type === 'eat' && ev.holeId !== 'player') {
        const t = rec[ev.holeId];
        if (t) {
          if (sim.state.now <= 60) t.first += 1;
          else t.second += 1;
        }
      }
      if (ev.type === 'eat' && ev.holeId === 'player') {
        // player is dead; nothing
      }
    }
    const s = sim.state;
    if (!s.holes.every((h) => Number.isFinite(h.x) && Number.isFinite(h.z) && Number.isFinite(h.r) && Number.isFinite(h.score))) finite = false;
  }
  const s = sim.state;
  return {
    seed: s.mapSeed,
    ended: s.phase === 'ended',
    elapsed: +s.now.toFixed(2),
    finite,
    ai: ai.map((h) => ({ id: h.id, r: +h.r.toFixed(2), score: Math.round(h.score), eaten: h.eaten, first: rec[h.id].first, second: rec[h.id].second })),
  };
}

function installRoundSceneAudit() {
  window.__mapcheckAuditRoundScene = () => {
    const g = window.__game;
    const L = g.sim.layout;
    const S = g.sim.state;
    const audit = g.renderer.getDebugAudit();
    const inactiveRebuildIds = [];
    const inactiveOrdinaryIds = [];
    const expectedViewIds = [];
    const missingEntityStateIds = [];
    for (const def of L.entities) {
      const st = S.entities[def.id];
      if (!st) missingEntityStateIds.push(def.id);
      const active = Boolean(st && st.active);
      const isRebuild = def.id.startsWith('rebuild_');
      if (isRebuild && !active) inactiveRebuildIds.push(def.id);
      else expectedViewIds.push(def.id);
      if (!isRebuild && !active) inactiveOrdinaryIds.push(def.id);
    }
    expectedViewIds.sort();
    inactiveRebuildIds.sort();
    inactiveOrdinaryIds.sort();
    missingEntityStateIds.sort();
    const expectedPickupIds = L.pickups.map((p) => p.id).sort();
    const actualViewIds = audit.viewIds.slice().sort();
    const actualPickupIds = audit.pickupIds.slice().sort();
    const expectedSet = new Set(expectedViewIds);
    const actualSet = new Set(actualViewIds);
    const expectedPickupSet = new Set(expectedPickupIds);
    const missingViewIds = expectedViewIds.filter((id) => !actualSet.has(id));
    const extraViewIds = actualViewIds.filter((id) => !expectedSet.has(id));
    const duplicateViewIds = [...new Set(actualViewIds.filter((id, i) => actualViewIds.indexOf(id) !== i))];
    const missingInactiveOrdinaryIds = inactiveOrdinaryIds.filter((id) => !actualSet.has(id));
    const staleInactiveRebuildViewIds = inactiveRebuildIds.filter((id) => actualSet.has(id));
    const missingPickupIds = expectedPickupIds.filter((id) => !actualPickupIds.includes(id));
    const extraPickupIds = actualPickupIds.filter((id) => !expectedPickupSet.has(id));
    const duplicatePickupIds = [...new Set(actualPickupIds.filter((id, i) => actualPickupIds.indexOf(id) !== i))];

    const entityGroupCounts = {};
    const pickupGroupCounts = {};
    const otherChildren = [];
    for (const child of g.renderer.objectsLayer.children) {
      const name = typeof child?.name === 'string' ? child.name : '';
      if (name.startsWith('entity:')) {
        const id = name.slice('entity:'.length);
        entityGroupCounts[id] = (entityGroupCounts[id] || 0) + 1;
      } else if (name.startsWith('pickup:')) {
        const id = name.slice('pickup:'.length);
        pickupGroupCounts[id] = (pickupGroupCounts[id] || 0) + 1;
      } else {
        otherChildren.push(name);
      }
    }
    const entityGroupIds = Object.keys(entityGroupCounts);
    const pickupGroupIds = Object.keys(pickupGroupCounts);
    const duplicateEntityGroupIds = entityGroupIds.filter((id) => entityGroupCounts[id] > 1);
    const unexpectedEntityGroupIds = entityGroupIds.filter((id) => !expectedSet.has(id));
    const missingEntityGroupIds = expectedViewIds.filter((id) => !entityGroupCounts[id]);
    const duplicatePickupGroupIds = pickupGroupIds.filter((id) => pickupGroupCounts[id] > 1);
    const unexpectedPickupGroupIds = pickupGroupIds.filter((id) => !expectedPickupSet.has(id));
    const missingPickupGroupIds = expectedPickupIds.filter((id) => !pickupGroupCounts[id]);
    const unexpectedOtherChildren = otherChildren.filter((name) => name !== 'late-drop-markers');
    const lateMarkerGroupCount = otherChildren.filter((name) => name === 'late-drop-markers').length;
    const expectedChildren = expectedViewIds.length + expectedPickupIds.length + 1;
    const viewsMatch =
      missingEntityStateIds.length === 0 &&
      missingViewIds.length === 0 &&
      extraViewIds.length === 0 &&
      duplicateViewIds.length === 0 &&
      missingInactiveOrdinaryIds.length === 0 &&
      staleInactiveRebuildViewIds.length === 0 &&
      actualViewIds.length === expectedViewIds.length;
    const pickupsMatch =
      missingPickupIds.length === 0 &&
      extraPickupIds.length === 0 &&
      duplicatePickupIds.length === 0 &&
      actualPickupIds.length === expectedPickupIds.length;
    const sceneGraphMatch =
      duplicateEntityGroupIds.length === 0 &&
      unexpectedEntityGroupIds.length === 0 &&
      missingEntityGroupIds.length === 0 &&
      duplicatePickupGroupIds.length === 0 &&
      unexpectedPickupGroupIds.length === 0 &&
      missingPickupGroupIds.length === 0 &&
      unexpectedOtherChildren.length === 0 &&
      lateMarkerGroupCount === 1 &&
      audit.objectsChildren === expectedChildren;
    return {
      expectedViewIds,
      actualViewIds,
      missingViewIds,
      extraViewIds,
      duplicateViewIds,
      inactiveRebuildIds,
      inactiveOrdinaryIds,
      missingInactiveOrdinaryIds,
      staleInactiveRebuildViewIds,
      missingEntityStateIds,
      expectedPickupIds,
      actualPickupIds,
      missingPickupIds,
      extraPickupIds,
      duplicatePickupIds,
      duplicateEntityGroupIds,
      unexpectedEntityGroupIds,
      missingEntityGroupIds,
      duplicatePickupGroupIds,
      unexpectedPickupGroupIds,
      missingPickupGroupIds,
      unexpectedOtherChildren,
      lateMarkerGroupCount,
      viewsMatch,
      pickupsMatch,
      sceneGraphMatch,
      expectedEntityViewCount: expectedViewIds.length,
      entityCount: L.entities.length,
      expectedChildren,
      objectsChildren: audit.objectsChildren,
      lateMarkers: audit.lateMarkers,
      lateCount: L.late.drops.length,
    };
  };
}

const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--ignore-gpu-blocklist', '--enable-webgl', '--enable-unsafe-swiftshader', '--disable-gpu-sandbox', '--mute-audio'],
});

try {
  const context = await browser.newContext({ viewport: { width: 1024, height: 700 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.goto(URL, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__game?.appPhase === 'menu', null, { timeout: 8000 });
  await page.waitForTimeout(300);

  // Ground-facing regression: dry sand is a FrontSide mesh with upward (+Y) normals.
  const sandNormals = await page.evaluate(() => {
    const out = [];
    window.__game.renderer.scene.traverse((obj) => {
      if (!obj.isMesh || !obj.material || !obj.material.color) return;
      const hex = `#${obj.material.color.getHexString()}`;
      if (hex !== '#ffe2a0') return;
      const normal = obj.geometry.getAttribute('normal');
      let minY = Infinity;
      for (let i = 0; i < normal.count; i++) minY = Math.min(minY, normal.getY(i));
      out.push({ hex, side: obj.material.side, minY: +minY.toFixed(3), vertices: normal.count });
    });
    return out;
  });
  ok(sandNormals.length === 1 && sandNormals.every((m) => m.side === 0 && m.minY >= 0.99), 'dry sand mesh is FrontSide with upward (+Y) normals', sandNormals);

  // Boundary wall / zone paving presence and four-side + four-corner coverage regression.
  const boundaryAudit = await page.evaluate((B) => {
    const scene = window.__game.renderer.scene;
    let wall = null;
    let zoneMesh = null;
    scene.traverse((obj) => {
      if (!obj.isMesh) return;
      if (obj.name === 'city-boundary-wall') wall = obj;
      if (obj.name === 'zone-ground-paving') zoneMesh = obj;
    });
    const scan = (mesh) => {
      if (!mesh) return null;
      const pos = mesh.geometry.getAttribute('position');
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      let west = 0, east = 0, north = 0, south = 0;
      const corners = [0, 0, 0, 0];
      const cxW = B.minX - 1.35, cxE = B.maxX + 1.35, czN = B.minZ - 1.35, czS = B.maxZ + 1.35;
      for (let i = 0; i < pos.count; i++) {
        const x = pos.getX(i), z = pos.getZ(i);
        minX = Math.min(minX, x); maxX = Math.max(maxX, x);
        minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
        if (x < B.minX - 1.0) west += 1;
        if (x > B.maxX + 1.0) east += 1;
        if (z < B.minZ - 1.0) north += 1;
        if (z > B.maxZ + 1.0) south += 1;
        if (Math.hypot(x - cxW, z - czN) < 0.8) corners[0] += 1;
        if (Math.hypot(x - cxE, z - czN) < 0.8) corners[1] += 1;
        if (Math.hypot(x - cxW, z - czS) < 0.8) corners[2] += 1;
        if (Math.hypot(x - cxE, z - czS) < 0.8) corners[3] += 1;
      }
      return { vertices: pos.count, minX, maxX, minZ, maxZ, west, east, north, south, corners };
    };
    return { wall: scan(wall), zone: scan(zoneMesh) };
  }, OUTER_BOUNDS);
  {
    const w = boundaryAudit.wall;
    ok(
      w && w.vertices > 500 && w.west > 20 && w.east > 20 && w.north > 20 && w.south > 20 && w.corners.every((n) => n > 10),
      'continuous toy-city wall exists on all four sides and all four corners',
      w,
    );
    ok(
      w && w.minX <= OUTER_BOUNDS.minX - 1.5 && w.maxX >= OUTER_BOUNDS.maxX + 1.5 && w.minZ <= OUTER_BOUNDS.minZ - 1.5 && w.maxZ >= OUTER_BOUNDS.maxZ + 1.5,
      'boundary wall + stone plinth sit outside the real clamp bounds (shifted ~1.12 for small-hole visibility)',
      { bounds: OUTER_BOUNDS, wall: w },
    );
    ok(boundaryAudit.zone && boundaryAudit.zone.vertices > 1500, 'seeded zone ground paving mesh is present', { zone: boundaryAudit.zone && { vertices: boundaryAudit.zone.vertices, minX: boundaryAudit.zone.minX, maxX: boundaryAudit.zone.maxX, minZ: boundaryAudit.zone.minZ, maxZ: boundaryAudit.zone.maxZ } });
  }

  // ---- 1. 100+ seed layout validation -------------------------------------
  console.log(`\n[mapcheck] ${SEED_COUNT} seeded city layouts`);
  const batch = await page.evaluate((seeds) => {
    const g = window.__game;
    const out = { rows: [], minImmediate: 1e9, maxImmediate: 0, minNear: 1e9, minPotential: 1e9, fallbacks: 0, attemptsMax: 0, themesSet: {} };
    for (const seed of seeds) {
      const s = g.debug.mapSummary(seed);
      const im = s.desc.immediatePerSpawn, nr = s.desc.immediateNearPerSpawn, po = s.desc.potentialPerSpawn;
      out.minImmediate = Math.min(out.minImmediate, ...im);
      out.maxImmediate = Math.max(out.maxImmediate, ...im);
      out.minNear = Math.min(out.minNear, ...nr);
      out.minPotential = Math.min(out.minPotential, ...po);
      if (s.fallback) out.fallbacks += 1;
      out.attemptsMax = Math.max(out.attemptsMax, s.attempts);
      const tkey = Object.keys(s.blockThemes).map((k) => s.blockThemes[k][0]).join('');
      out.themesSet[tkey] = (out.themesSet[tkey] || 0) + 1;
      out.rows.push({
        seed, fingerprint: s.fingerprint, issues: s.issues.slice(0, 3), fallback: s.fallback, attempts: s.attempts,
        counts: s.counts, pickupTypes: s.pickupTypes,
        houseCount: s.desc.houses, shopCount: s.desc.shops, largeCount: s.desc.larges, tallCount: s.desc.talls,
        parked: s.desc.parked, trees: s.desc.trees, peds: s.desc.peds, cars: s.desc.movingCars,
        landmarks: s.landmarks, lateZones: s.lateZones, lateDrops: s.lateDrops,
        holes: s.holes, starter: s.starter,
      });
    }
    const fb = g.debug.fallbackSummary();
    out.fallbackIssues = fb.issues.slice(0, 4);
    out.fallbackStarter = fb.starter;
    out.mapgen = g.debug.mapgen;
    return out;
  }, SEEDS);
  const issueRows = batch.rows.filter((r) => r.issues.length > 0);
  ok(issueRows.length === 0, `all ${SEED_COUNT} seeds pass pre-generation validation (0 issues)`, issueRows.slice(0, 3));
  ok(batch.fallbacks === 0, 'no fallback needed across the seed batch (finite retry loop finds valid layouts)', { fallbacks: batch.fallbacks, fallbackIssues: batch.fallbackIssues });
  ok(batch.attemptsMax <= 24 && batch.rows.every((r) => r.attempts >= 1 && r.attempts <= 24), 'generation succeeds within the bounded retry budget', { attemptsMax: batch.attemptsMax });
  const fingerprints = new Set(batch.rows.map((r) => r.fingerprint));
  ok(fingerprints.size === SEED_COUNT, 'every seed produces a distinct city fingerprint (not just a recolor/phase change)', { unique: fingerprints.size });
  const variants = Object.keys(batch.themesSet).length;
  ok(variants >= 8, 'block theme assignments vary widely across seeds', { distinctThemeLayouts: variants });
  ok(batch.rows.every((r) => r.houseCount === 16 && r.shopCount === 14 && r.largeCount === 10 && r.tallCount === 6), 'all seeds keep the same building tier budget (16 houses / 14 shops / 10 large / 6 tall)', batch.rows.find((r) => r.houseCount !== 16 || r.tallCount !== 6)?.counts);
  // 53 = PED_ROUTE_PLAN total after the density phase (29 original + 13 inner extras + 11 outer-park peds).
  const EXPECTED_PEDS = 53;
  ok(batch.rows.every((r) => r.parked === 15 && r.peds === EXPECTED_PEDS && r.cars === 10 && r.trees >= 52), 'parked cars, 53 pedestrians, traffic and 52+ real trees stay within stable counts', { parked: batch.rows[0].parked, peds: batch.rows[0].peds, expectedPeds: EXPECTED_PEDS, cars: batch.rows[0].cars, trees: batch.rows[0].trees });
  ok(batch.rows.every((r) => r.pickupTypes.magnet === 3 && r.pickupTypes.boost === 3 && r.pickupTypes.double === 2), 'every city keeps the 3/3/2 pickup mix');
  ok(batch.rows.every((r) => r.landmarks.length === 3 && new Set(r.landmarks.map((l) => l.id)).size === 3 && r.landmarks.every((l) => Math.abs(l.x) <= 76 && Math.abs(l.z) <= 48)), 'every city has three distinct landmark IDs inside the play field');
  ok(batch.rows.every((r) => r.lateDrops.length === 9 && r.lateDrops.filter((d) => d.kind === 'cargo').length === 3 && r.lateDrops.filter((d) => d.kind === 'drop').length === 6), 'every city carries 3 cargo + 6 small drops for the late event');
  ok(batch.rows.every((r) => r.lateDrops.every((d) => Number.isFinite(d.x) && Number.isFinite(d.z)) && r.lateZones.length === 3), 'late drop coordinates are finite and grouped in three zones');
  ok(batch.rows.every((r) => r.starter.every((s) => s.immediate >= 8 && s.immediateNear >= 3 && s.potential >= 10 && s.near >= 1)), 'every spawn has >= 8 immediately-edible (r=0.92) items, >= 3 within 8m, >= 10 soon-edible items and a nearby pickup', batch.rows.map((r) => r.starter.map((s) => `${s.immediate}/${s.immediateNear}/${s.potential}/${s.near}`)).filter((x) => x.some((v) => { const [a, b, c, d] = v.split('/').map(Number); return a < 8 || b < 3 || c < 10 || d < 1; })).slice(0, 3));
  const immSpread = batch.rows.map((r) => Math.max(...r.starter.map((s) => s.immediate)) / Math.min(...r.starter.map((s) => s.immediate)));
  ok(Math.max(...immSpread) <= 3.2, 'immediate starter resources stay reasonably close between the four spawn districts', { maxRatio: +Math.max(...immSpread).toFixed(2), worstSeed: batch.rows[immSpread.indexOf(Math.max(...immSpread))].seed });
  ok(batch.fallbackIssues.length === 0 && batch.fallbackStarter.every((s) => s.immediate >= 8 && s.immediateNear >= 3), 'the deterministic playable fallback layout is valid and has real immediate starter food', batch.fallbackIssues);
  console.log(`  stats: immediate ${batch.minImmediate}–${batch.maxImmediate}, within-8m min ${batch.minNear}, potential min ${batch.minPotential}, attempts max ${batch.attemptsMax}, mapgen v${batch.mapgen.version}, fallback seed ${batch.mapgen.fallbackSeed}`);

  // ---- 2. Same-seed reproduction & cross-mode determinism -----------------
  console.log('\n[mapcheck] same-seed reproduction / mode independence');
  const repro = await page.evaluate((seeds) => {
    const g = window.__game;
    const sim = g.sim;
    const [s1, s2, s3] = seeds;
    const r3 = (v) => +v.toFixed(3);
    // Canonical structural fingerprint of gameplay layout: themes + building geometry/variants
    // + landmark/ pickup / parked car / spawn structure. Deliberately EXCLUDES mapSeed, round id,
    // entity ids, colours, labels, decorative props/trees and pedestrian/car starting phases.
    const canonical = (layout) => ({
      themes: Object.keys(layout.blockThemes).sort().map((id) => `${id}:${layout.blockThemes[id]}`),
      buildings: layout.entities
        .filter((d) => d.kind === 'house' || d.kind === 'building' || d.kind === 'tall')
        .map((d) => [d.kind, d.variant, r3(d.x), r3(d.z), r3(d.w ?? 0), r3(d.d ?? 0), r3(d.h ?? 0), r3(d.size), d.score, r3(d.rotY ?? 0)])
        .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]) || a[2] - b[2] || a[3] - b[3]),
      landmarks: layout.landmarkIds.map((id) => { const d = layout.entityMap[id]; return [d.variant, r3(d.x), r3(d.z), r3(d.size)]; }),
      pickups: layout.pickups.map((p) => [p.type, r3(p.x), r3(p.z)]).sort((a, b) => a[1] - b[1] || a[2] - b[2]),
      parked: layout.parkedIds.map((id) => { const d = layout.entityMap[id]; return [d.variant, r3(d.x), r3(d.z), r3(d.rotY)]; }).sort((a, b) => a[1] - b[1] || a[2] - b[2]),
      holes: layout.holes.map((h) => [h.id, r3(h.spawnX), r3(h.spawnZ)]),
      late: layout.late.drops.map((d) => [d.entityId, d.kind, r3(d.x), r3(d.z)]),
    });
    const canonStr = (layout) => JSON.stringify(canonical(layout));
    const snap = (layout, state) => ({
      seed: layout.mapSeed,
      fp: g.debug.mapInfo().fingerprint,
      themes: JSON.stringify(layout.blockThemes),
      holes: layout.holes.map((h) => [h.spawnX, h.spawnZ]),
      landmarks: layout.landmarkIds.map((id) => { const d = layout.entityMap[id]; return [d.x, d.z]; }),
      pickups: layout.pickups.map((p) => [p.id, p.type, p.x, p.z]),
      parked: layout.parkedIds.map((id) => { const d = layout.entityMap[id]; return [d.x, d.z, d.rotY, d.variant]; }),
      buildings: layout.entities.filter((d) => ['house', 'building', 'tall'].includes(d.kind)).map((d) => [d.id, d.x, d.z, d.variant, d.w, d.d, d.h]),
      entities: Object.values(state.entities).map((e) => [e.id, +e.x.toFixed(3), +e.z.toFixed(3), +e.rotY.toFixed(3)]),
      holesState: state.holes.map((h) => [h.id, h.x, h.z]),
      canon: canonStr(layout),
    });
    sim.reset('race', 'playing', { mapSeed: s1, rngSeed: 77 });
    const a = snap(sim.layout, sim.state);
    const mapA = JSON.stringify(a);
    sim.reset('race', 'playing', { mapSeed: s2, rngSeed: 77 });
    const other = snap(sim.layout, sim.state);
    sim.reset('race', 'playing', { mapSeed: s1, rngSeed: 77 });
    const b = snap(sim.layout, sim.state);
    const mapB = JSON.stringify(b);
    sim.reset('landmark', 'playing', { mapSeed: s1, rngSeed: 77 });
    const lm = snap(sim.layout, sim.state);
    // Negative control for the structural comparator: a deep copy of the same canonical layout is equal,
    // while changing one building's size/position or one theme must be detected as a different structure.
    // (Seed / entity-id / colour / decor differences alone are intentionally ignored by `canonical`.)
    const baseObj = canonical(sim.layout);
    const copyEqual = JSON.stringify(JSON.parse(JSON.stringify(baseObj))) === JSON.stringify(baseObj);
    const nMoved = JSON.parse(JSON.stringify(baseObj));
    nMoved.buildings[0][2] = +(nMoved.buildings[0][2] + 0.5).toFixed(3);
    const detectsMove = JSON.stringify(nMoved) !== JSON.stringify(baseObj);
    const nResized = JSON.parse(JSON.stringify(baseObj));
    nResized.buildings[0][4] = +(nResized.buildings[0][4] + 0.25).toFixed(3);
    const detectsResize = JSON.stringify(nResized) !== JSON.stringify(baseObj);
    const nTheme = JSON.parse(JSON.stringify(baseObj));
    nTheme.themes = nTheme.themes.map((t, i) => (i === 0 ? t.replace(/:.*/, ':sweet') : t));
    const detectsTheme = JSON.stringify(nTheme) !== JSON.stringify(baseObj);
    // Same-seed clone through the real state reset (not just object copy): layout object is regenerated.
    const cloneObj = JSON.parse(mapA);
    const cloneMatches = JSON.stringify(cloneObj) === JSON.stringify(JSON.parse(mapB));
    // Seed-only / version-only / id-only / colour-only / decorative-prop-only differences must NOT
    // count as a structural layout change: mutate a shallow copy of the live layout in exactly those
    // dimensions and confirm the canonical structure stays identical.
    const metaMut = {
      ...sim.layout,
      mapSeed: 424242,
      version: 999,
      entities: sim.layout.entities.map((d) =>
        ['prop', 'tree', 'ped', 'gold', 'cargo', 'drop'].includes(d.kind) || (d.kind === 'car' && d.routeId)
          ? { ...d, id: `${d.id}_alt`, x: d.x + 17, z: d.z - 11, color: '#000000', color2: '#000000', variant: 'decor_changed' }
          : d),
    };
    const ignoreMeta = canonStr(metaMut) === canonStr(sim.layout);
    // stepping determinism: same seed + same rng seed → identical state after N steps
    sim.reset('race', 'playing', { mapSeed: s1, rngSeed: 999 });
    for (let i = 0; i < 240; i++) sim.step(1 / 60, { player: { seq: i + 1, moveX: 1, moveZ: 0 } });
    const run1 = { rng: sim.state.rngState >>> 0, entities: sim.layout.entities.length, holes: sim.state.holes.map((h) => [h.x, h.z, h.score, h.r]), ents: Object.values(sim.state.entities).slice(0, 60).map((e) => [e.id, e.x, e.z, e.active]) };
    sim.reset('race', 'playing', { mapSeed: s1, rngSeed: 999 });
    for (let i = 0; i < 240; i++) sim.step(1 / 60, { player: { seq: i + 1, moveX: 1, moveZ: 0 } });
    const run2 = { rng: sim.state.rngState >>> 0, entities: sim.layout.entities.length, holes: sim.state.holes.map((h) => [h.x, h.z, h.score, h.r]), ents: Object.values(sim.state.entities).slice(0, 60).map((e) => [e.id, e.x, e.z, e.active]) };
    return {
      s1, s2, s3, mapA, mapB, lmJson: JSON.stringify(lm),
      sameArch: a.canon === b.canon,
      lmSameArch: a.canon === lm.canon,
      otherArchDiffers: a.canon !== other.canon,
      otherThemesOrBuildings: a.themes !== other.themes || a.buildings.map((x) => x.slice(1).join(',')).sort().join('|') !== other.buildings.map((x) => x.slice(1).join(',')).sort().join('|'),
      comparator: { copyEqual, detectsMove, detectsResize, detectsTheme, cloneMatches, ignoreMeta },
      runSame: JSON.stringify(run1) === JSON.stringify(run2),
      thirdSeed: g.debug.mapSummary(s3),
      summaryA: g.debug.mapSummary(s1),
      canonSample: baseObj.buildings.slice(0, 2),
    };
  }, [SEEDS[0], SEEDS[1], SEEDS[2]]);
  ok(repro.mapA === repro.mapB && repro.sameArch, 'same mapSeed regenerates byte-identical layout, spawns, pickups, parked cars, buildings, entity poses and canonical structure', { seed: repro.s1 });
  ok(repro.lmSameArch, 'race and landmark modes share the same canonical city structure (themes, building geometry, pickups, parked cars, landmarks, spawns) for the same seed');
  ok(repro.otherArchDiffers && repro.otherThemesOrBuildings, 'a different mapSeed changes the canonical city structure (theme layout and/or building positions/sizes/variants), not just seed/entity ids/decor', { s1: repro.s1, s2: repro.s2, sample: repro.canonSample });
  ok(repro.comparator.copyEqual && repro.comparator.detectsMove && repro.comparator.detectsResize && repro.comparator.detectsTheme && repro.comparator.cloneMatches, 'comparator negative control: deep-copied layout matches, while moving/resizing one building or changing one theme is flagged', repro.comparator);
  ok(repro.comparator.ignoreMeta, 'canonical structure excludes mapSeed / round metadata so those alone never fake a layout change');
  ok(repro.runSame, 'same mapSeed + same rngSeed reproduces identical simulation state after 240 steps');
  ok(repro.summaryA.fingerprint !== repro.thirdSeed.fingerprint, 'third seed has its own fingerprint');

  // ---- 3. Reachability & landmark checks on sample seeds ------------------
  console.log('\n[mapcheck] reachability / landmark readiness');
  for (const seed of SEEDS.slice(0, 3)) {
    for (const mode of ['race', 'landmark']) {
      const r = await page.evaluate(runReachabilityInPage, { seed, mode, bounds: OUTER_BOUNDS });
      ok(r.spawnReport.every((s) => s.reachItems >= 4 && s.reachPickup), `seed ${seed} ${mode}: scene-clear layout path from every spawn to immediate food and a pickup`, r.spawnReport);
      ok(r.landmarkReach.every((l) => l.reachable), `seed ${seed} ${mode}: scene-clear approach ring to all three landmarks`, r.landmarkReach);
      ok(r.spawnReach.every((s) => s.dist <= 4.2), `seed ${seed} ${mode}: all spawn districts stay scene-clear connected`, r.spawnReach);
      ok(r.landmarkPairs.every((d) => d >= 15), `seed ${seed} ${mode}: landmarks stay well separated`, r.landmarkPairs);
      ok(r.outerTreeReport.length === 26 && r.outerTreeVariants.join(',') === 'tree_blossom,tree_cone,tree_round' && r.outerTreeColors >= 5, `seed ${seed} ${mode}: 26 real outer-park trees keep round/cone/blossom and 5-colour variety`, { count: r.outerTreeReport.length, variants: r.outerTreeVariants, colors: r.outerTreeColors });
      ok(r.outerTreeReport.every((t) => t.isTree && t.inBounds && t.reach <= 2 && t.size <= 1.25 && t.baseY === 0.02), `seed ${seed} ${mode}: every outer tree is an in-bounds edible tree entity on park lawn connected to the city`, r.outerTreeReport.filter((t) => !(t.isTree && t.inBounds && t.reach <= 2 && t.size <= 1.25 && t.baseY === 0.02)).slice(0, 3));
    }
  }

  // ---- 3b. Real single-player movement/boundary regression -----------------
  console.log('\n[mapcheck] real single-player outer-park boundary & edible tree probe');
  for (const seed of SEEDS.slice(0, 2)) {
    const r = await page.evaluate(runOuterParkMovementProbe, { seed, bounds: OUTER_BOUNDS });
    ok(r.targetId && r.crossedOldEdge && r.reachedNewEdge && r.bounded && r.ateTree && r.score > 0 && r.r > 1.2, `seed ${seed}: hole crosses old z=47.8, reaches new maxZ=${OUTER_BOUNDS.maxZ}, eats the (15,53.6) outer-park tree and stays in bounds`, r);
  }

  // ---- 4. AI sustained development on passive-player rounds ---------------
  console.log('\n[mapcheck] AI development without player');
  for (const seed of SEEDS.slice(0, 3)) {
    const r = await page.evaluate(runAiGrowthInPage, { seed });
    ok(r.ended && Math.abs(r.elapsed - 120) < 0.1 && r.finite, `seed ${seed}: passive round ends cleanly at 120s with finite values`, r);
    ok(r.ai.every((h) => h.r >= 2.5 && h.second >= 15 && h.first >= 15 && h.eaten >= 40), `seed ${seed}: every AI keeps eating and growing through both halves of the round`, r.ai);
    ok(r.ai.some((h) => h.r >= 4.5 && h.score >= 20000), `seed ${seed}: at least one autonomous AI reaches late-game size/score`, r.ai);
  }

  // ---- 5. Continuous restart in the live game (no stale views, fresh layouts)
  console.log('\n[mapcheck] live start / restart / mode switch');
  await page.addInitScript(installRoundSceneAudit);
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__game?.appPhase === 'menu', null, { timeout: 8000 });
  await page.waitForTimeout(400);
  const menuInfo = await page.evaluate(() => {
    const g = window.__game;
    const mi = g.debug.mapInfo();
    const scene = window.__mapcheckAuditRoundScene();
    return { seed: g.sim.layout.mapSeed, fp: mi.fingerprint, issues: mi.summary.issues, ...scene, pickupCount: g.sim.layout.pickups.length };
  });
  ok(
    menuInfo.issues.length === 0 && menuInfo.viewsMatch && menuInfo.pickupsMatch && menuInfo.sceneGraphMatch && menuInfo.objectsChildren === menuInfo.expectedChildren,
    'menu attract scene renders exact expected views (only inactive rebuild defs unmodelled; inactive ordinary objects kept) with no duplicates or stale groups',
    menuInfo,
  );
  await page.click('#btn-start');
  await page.waitForFunction(() => window.__game.appPhase === 'playing');
  await page.waitForTimeout(320);
  const seenSeeds = new Set([menuInfo.seed]);
  const seenFps = new Set([menuInfo.fp]);
  const readRound = async () => page.evaluate(() => {
    const g = window.__game;
    const scene = window.__mapcheckAuditRoundScene();
    return {
      seed: g.sim.layout.mapSeed, fp: g.debug.mapInfo().fingerprint, phase: g.appPhase, mode: g.sim.state.mode,
      issues: g.debug.validateLayout(),
      ...scene,
      holesAtSpawn: g.sim.state.holes.every((h) => Math.hypot(h.x - h.vx, h.z - h.vz) >= 0 && (h.id !== 'player' ? true : h.x === 0 && h.z === 0)),
      allInactiveGold: Object.values(g.sim.state.entities).filter((e) => (e.id.startsWith('gold_') || e.id.startsWith('cargo_') || e.id.startsWith('drop_')) && e.active).length === 0,
      scoreZero: g.sim.state.holes.every((h) => h.score === 0),
    };
  });
  let last = await readRound();
  ok(last.seed !== menuInfo.seed && last.fp !== menuInfo.fp, 'first round after page load uses a fresh layout different from the menu preview', { menuSeed: menuInfo.seed, roundSeed: last.seed });
  ok(last.viewsMatch && last.pickupsMatch && last.sceneGraphMatch && last.objectsChildren === last.expectedChildren && last.lateMarkers === last.lateCount, 'round loads one view per expected entity (only inactive rebuild defs unmodelled), pickup and a 9-marker late-drop group', last);
  seenSeeds.add(last.seed); seenFps.add(last.fp);
  for (let i = 0; i < 6; i++) {
    await page.click('#btn-pause');
    await page.waitForFunction(() => window.__game.appPhase === 'paused');
    await page.click('#btn-pause-replay');
    await page.waitForFunction(() => window.__game.appPhase === 'playing');
    await page.waitForTimeout(260);
    const r = await readRound();
    ok(r.issues.length === 0 && r.viewsMatch && r.pickupsMatch && r.sceneGraphMatch && r.objectsChildren === r.expectedChildren && r.lateMarkers === r.lateCount, `restart #${i + 1}: fresh layout is valid and scene graph has no stale views`, r);
    ok(!seenSeeds.has(r.seed) && !seenFps.has(r.fp), `restart #${i + 1}: produces a new unused layout (seed ${r.seed})`, { seed: r.seed });
    ok(r.allInactiveGold && r.scoreZero && r.objectsChildren === r.expectedEntityViewCount + 8 + 1, `restart #${i + 1}: scores, gold crates and late drops reset cleanly`, r);
    seenSeeds.add(r.seed); seenFps.add(r.fp); last = r;
  }
  // mode switch → landmark with a fresh seeded layout, same layout IDs from mode-independent mapSeed
  await page.click('#btn-pause');
  await page.waitForFunction(() => window.__game.appPhase === 'paused');
  await page.click('#btn-pause-home');
  await page.waitForFunction(() => window.__game.appPhase === 'menu');
  await page.waitForTimeout(220);
  await page.click('[data-mode="landmark"]');
  await page.waitForTimeout(120);
  await page.click('#btn-start');
  await page.waitForFunction(() => window.__game.appPhase === 'playing');
  await page.waitForTimeout(320);
  const lmRound = await readRound();
  ok(lmRound.mode === 'landmark' && lmRound.issues.length === 0 && lmRound.viewsMatch && lmRound.pickupsMatch && lmRound.sceneGraphMatch && lmRound.objectsChildren === lmRound.expectedChildren, 'mode switch starts a valid landmark round with matching scene graph', lmRound);
  // same seeded layout in both modes through the live UI path
  const liveSeedCheck = await page.evaluate((seed) => {
    const g = window.__game;
    g.debug.startWithSeed('race', seed, 4242);
    const raceFp = g.debug.mapInfo().fingerprint;
    const raceLandmarks = g.sim.layout.landmarkIds.map((id) => { const d = g.sim.layout.entityMap[id]; return [+d.x.toFixed(2), +d.z.toFixed(2)]; });
    const raceScene = window.__mapcheckAuditRoundScene();
    g.debug.startWithSeed('landmark', seed, 4242);
    const lmFp = g.debug.mapInfo().fingerprint;
    const lmLm = g.sim.layout.landmarkIds.map((id) => { const d = g.sim.layout.entityMap[id]; return [+d.x.toFixed(2), +d.z.toFixed(2)]; });
    const lmScene = window.__mapcheckAuditRoundScene();
    return {
      raceFp, lmFp,
      same: raceFp === lmFp && JSON.stringify(raceLandmarks) === JSON.stringify(lmLm),
      mode: g.sim.state.mode, seed: g.sim.layout.mapSeed,
      raceViewsMatch: raceScene.viewsMatch, racePickupsMatch: raceScene.pickupsMatch, raceSceneGraphMatch: raceScene.sceneGraphMatch,
      raceObjectsChildren: raceScene.objectsChildren, raceExpectedChildren: raceScene.expectedChildren,
      raceViews: raceScene.actualViewIds.length, raceExpectedViews: raceScene.expectedEntityViewCount, raceEntities: raceScene.entityCount,
      raceInactiveRebuildCount: raceScene.inactiveRebuildIds.length, raceInactiveOrdinaryCount: raceScene.inactiveOrdinaryIds.length,
      lmViewsMatch: lmScene.viewsMatch, lmPickupsMatch: lmScene.pickupsMatch, lmSceneGraphMatch: lmScene.sceneGraphMatch,
      lmObjectsChildren: lmScene.objectsChildren, lmExpectedChildren: lmScene.expectedChildren,
      lmViews: lmScene.actualViewIds.length, lmExpectedViews: lmScene.expectedEntityViewCount, lmEntities: lmScene.entityCount,
      lmInactiveRebuildCount: lmScene.inactiveRebuildIds.length, lmInactiveOrdinaryCount: lmScene.inactiveOrdinaryIds.length,
    };
  }, SEEDS[4]);
  ok(
    liveSeedCheck.same && liveSeedCheck.mode === 'landmark' && liveSeedCheck.seed === SEEDS[4] &&
      liveSeedCheck.raceViewsMatch && liveSeedCheck.racePickupsMatch && liveSeedCheck.raceSceneGraphMatch &&
      liveSeedCheck.raceObjectsChildren === liveSeedCheck.raceExpectedChildren &&
      liveSeedCheck.lmViewsMatch && liveSeedCheck.lmPickupsMatch && liveSeedCheck.lmSceneGraphMatch &&
      liveSeedCheck.lmObjectsChildren === liveSeedCheck.lmExpectedChildren,
    'debug.startWithSeed pins an exact layout across modes and renderer reloads it',
    liveSeedCheck,
  );
  ok(errors.length === 0, 'mapcheck page has no console errors or page exceptions', errors.slice(0, 5));
  await context.close();
  console.log(`\nMAPCHECK PASS — ${passed} checks`);
} catch (err) {
  console.error('\nMAPCHECK FAIL');
  console.error(err?.stack || err);
  process.exitCode = 1;
} finally {
  await browser.close();
}
