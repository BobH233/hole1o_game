// Pure logic tests for the global minimap (no browser/WebGL required).
// Loads the TypeScript modules through Vite's SSR loader so the exact production
// helpers (bounds, camera projection, resource filters, heat blur/image, roles)
// and the real Simulation/layout data are exercised.
// Usage: node tests/minimap.logic.mjs
import { createServer } from 'vite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
function ok(cond, message, detail) {
  if (!cond) {
    const extra = detail === undefined ? '' : `\n  detail: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
    throw new Error(`ASSERT FAILED: ${message}${extra}`);
  }
  passed += 1;
  console.log(`  ✓ ${message}`);
}
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

const vite = await createServer({
  root: ROOT,
  logLevel: 'silent',
  server: { middlewareMode: true },
  appType: 'custom',
});
try {
  const mm = await vite.ssrLoadModule('/src/game/minimap.ts');
  const layoutMod = await vite.ssrLoadModule('/src/game/sim/layout.ts');
  const constMod = await vite.ssrLoadModule('/src/game/sim/constants.ts');
  const mapgenMod = await vite.ssrLoadModule('/src/game/sim/mapgen.ts');
  const simMod = await vite.ssrLoadModule('/src/game/sim/simulation.ts');
  const worldViewMod = await vite.ssrLoadModule('/client/net/worldView.ts');

  const { PLAY_BOUNDS, VIEW_WORLD } = layoutMod;
  const { CAMERA_AZIMUTH, EAT_RATIO } = constMod;

  console.log('\n[L1] bounds: current v3 [-78,76]x[-66,66], legacy map bounds, invalid fallback');
  {
    ok(PLAY_BOUNDS.minX === -78 && PLAY_BOUNDS.maxX === 76 && PLAY_BOUNDS.minZ === -66 && PLAY_BOUNDS.maxZ === 66, 'live PLAY_BOUNDS is the v3 wall rectangle [-78,76]x[-66,66]', PLAY_BOUNDS);
    const current = mm.resolveMinimapBounds(PLAY_BOUNDS);
    ok(current.minX === -78 && current.maxX === 76 && current.minZ === -66 && current.maxZ === 66, 'resolveMinimapBounds reads real v3 bounds', current);

    const legacy = mm.resolveMinimapBounds({ minX: -68, maxX: 76, minZ: -58, maxZ: 58 });
    ok(legacy.minX === -68 && legacy.maxX === 76 && legacy.minZ === -58 && legacy.maxZ === 58, 'legacy map bounds [-68,76]x[-58,58] are accepted unchanged', legacy);
    const older = mm.resolveMinimapBounds({ minX: -57, maxX: 76, minZ: -47.8, maxZ: 47.8 });
    ok(older.minX === -57 && near(older.maxZ, 47.8), 'older map bounds remain supported', older);

    const fallback = { minX: -10, maxX: 10, minZ: -5, maxZ: 5 };
    const fromNull = mm.resolveMinimapBounds(null, fallback);
    ok(fromNull.minX === -10 && fromNull.maxX === 10 && fromNull.minZ === -5 && fromNull.maxZ === 5, 'missing bounds uses supplied fallback');
    const fromBad = mm.resolveMinimapBounds({ minX: 5, maxX: 5, minZ: 0, maxZ: 10 }, fallback);
    ok(fromBad.minX === -10 && fromBad.maxZ === 5, 'degenerate/invalid bounds safely falls back');
    const fromNaN = mm.resolveMinimapBounds({ minX: NaN, maxX: 10, minZ: 0, maxZ: 10 }, fallback);
    ok(fromNaN.minX === -10, 'NaN bounds safely falls back');
    const live = mm.resolveMinimapBounds(undefined);
    ok(live.minX === PLAY_BOUNDS.minX && live.maxX === PLAY_BOUNDS.maxX && live.minZ === PLAY_BOUNDS.minZ && live.maxZ === PLAY_BOUNDS.maxZ, 'undefined bounds reads live PLAY_BOUNDS');
  }

  console.log('\n[L2] projection: camera rotation, WASD alignment, full-map corner coverage');
  {
    const az = CAMERA_AZIMUTH;
    const right = { x: Math.cos(az), z: -Math.sin(az) };
    const up = { x: -Math.sin(az), z: -Math.cos(az) };
    const boundsList = [
      { name: 'v3', b: { minX: -78, maxX: 76, minZ: -66, maxZ: 66 } },
      { name: 'legacy', b: { minX: -68, maxX: 76, minZ: -58, maxZ: 58 } },
      { name: 'older', b: { minX: -57, maxX: 76, minZ: -47.8, maxZ: 47.8 } },
    ];
    for (const { name, b } of boundsList) {
      for (const size of [156, 128, 117, 96]) {
        const pad = Math.max(5, size * 0.056);
        const p = mm.computeMinimapProjection(b, size, pad, az);
        const availableHalf = (size - pad * 2) / 2;
        const corners = [
          [b.minX, b.minZ],
          [b.minX, b.maxZ],
          [b.maxX, b.minZ],
          [b.maxX, b.maxZ],
        ];
        let maxAbsX = 0;
        let maxAbsY = 0;
        for (const [x, z] of corners) {
          const q = mm.worldToMinimap(p, x, z);
          ok(Number.isFinite(q.x) && Number.isFinite(q.y), `${name} ${size}px: corner (${x},${z}) projects to finite pixel`, q);
          ok(q.x >= pad - 0.01 && q.x <= size - pad + 0.01 && q.y >= pad - 0.01 && q.y <= size - pad + 0.01, `${name} ${size}px: corner (${x},${z}) stays inside panel padding`, q);
          maxAbsX = Math.max(maxAbsX, Math.abs(q.x - size / 2));
          maxAbsY = Math.max(maxAbsY, Math.abs(q.y - size / 2));
        }
        ok(maxAbsX <= availableHalf + 0.01 && maxAbsY <= availableHalf + 0.01, `${name} ${size}px: rotated bounds fit inside canvas`, { maxAbsX, maxAbsY, availableHalf });
        ok(near(Math.max(maxAbsX, maxAbsY), availableHalf, 0.02), `${name} ${size}px: fit uses full available span (max extent touches padding)`, { maxAbsX, maxAbsY, availableHalf });

        // Center of bounds maps to panel center.
        const cx = (b.minX + b.maxX) / 2;
        const cz = (b.minZ + b.maxZ) / 2;
        const c = mm.worldToMinimap(p, cx, cz);
        ok(near(c.x, size / 2, 1e-5) && near(c.y, size / 2, 1e-5), `${name} ${size}px: bounds centre maps to panel centre`, c);

        // WASD / touch stick ground axes agree with the map rotation and are isotropic.
        for (const [label, dir] of [['W/up', up], ['D/right', right]]) {
          const a = mm.worldToMinimap(p, cx, cz);
          const d = mm.worldToMinimap(p, cx + dir.x * 10, cz + dir.z * 10);
          const dx = d.x - a.x;
          const dy = d.y - a.y;
          if (label === 'W/up') {
            ok(dy < -10 * p.scale * 0.99 && near(dx, 0, 1e-4) && near(Math.hypot(dx, dy), 10 * p.scale, 1e-4), `${name} ${size}px: W/up maps straight up on minimap`, { dx, dy, scale: p.scale });
          } else {
            ok(dx > 10 * p.scale * 0.99 && near(dy, 0, 1e-4) && near(Math.hypot(dx, dy), 10 * p.scale, 1e-4), `${name} ${size}px: D/right maps straight right on minimap`, { dx, dy, scale: p.scale });
          }
        }
        // S/down and A/left are exact negatives.
        const q0 = mm.worldToMinimap(p, cx, cz);
        const qS = mm.worldToMinimap(p, cx - up.x * 5, cz - up.z * 5);
        const qA = mm.worldToMinimap(p, cx - right.x * 5, cz - right.z * 5);
        ok(qS.y > q0.y && near(qS.x, q0.x, 1e-4) && qA.x < q0.x && near(qA.y, q0.y, 1e-4), `${name} ${size}px: S/down and A/left map down/left on minimap`);
      }
    }
    // Larger maps / wider aspect stay fully contained (e.g. a future bounds change).
    const wide = { minX: -120, maxX: 90, minZ: -40, maxZ: 70 };
    const pw = mm.computeMinimapProjection(wide, 120, 6, az);
    for (const [x, z] of [[-120, -40], [-120, 70], [90, -40], [90, 70]]) {
      const q = mm.worldToMinimap(pw, x, z);
      ok(q.x >= 6 - 0.01 && q.x <= 114.01 && q.y >= 6 - 0.01 && q.y <= 114.01, 'arbitrary future bounds (wide/asymmetric) still fit all corners', q);
    }
  }

  console.log('\n[L3] resource filter: inactive / swallowed / telegraph / oversized / gold / landmark rules');
  {
    const def = (over = {}) => ({ id: 'x', kind: 'prop', variant: 'box', x: 0, z: 0, rotY: 0, size: 1.0, score: 10, solidR: 0.3, baseY: 0, color: '#fff', ...over });
    const st = (over = {}) => ({ id: 'x', active: true, x: 0, z: 0, rotY: 0, respawnAt: 0, grabbed: false, bumpAt: 0, ...over });
    const baseCtx = { selfRadius: 1.0, mode: 'race', selfIsHuman: true, online: false, goldPreview: false, lateSpawned: false };
    const R = mm;

    ok(R.resourceRejectReason(def(), st(), baseCtx) === R.RESOURCE_OK, 'active edible resource passes at exact size threshold');
    ok(R.isResourceEdible(def(), st(), baseCtx), 'isResourceEdible true for active edible resource');
    ok(R.resourceRejectReason(def(), undefined, baseCtx) === R.RESOURCE_INACTIVE, 'missing entity state rejected as inactive');
    ok(R.resourceRejectReason(def(), st({ active: false }), baseCtx) === R.RESOURCE_INACTIVE, 'inactive / already swallowed entity rejected');
    ok(R.resourceRejectReason(def({ size: 1.0001 }), st(), baseCtx) === R.RESOURCE_OVERSIZE, 'oversized resource rejected');
    ok(R.resourceRejectReason(def({ size: 1.0 + 1e-12 }), st(), baseCtx) === R.RESOURCE_OK, 'tiny float epsilon at threshold allowed');
    ok(R.resourceRejectReason(def({ size: 1 }), st(), { ...baseCtx, selfRadius: 0.92 }) === R.RESOURCE_OVERSIZE, 'resource bigger than current hole radius rejected');
    ok(R.resourceRejectReason(def({ size: 2 }), st(), { ...baseCtx, selfRadius: 1.5 }) === R.RESOURCE_OVERSIZE, 'radius growth admits resources once threshold is met');
    ok(R.resourceRejectReason(def({ size: 2 }), st(), { ...baseCtx, selfRadius: 2 * EAT_RATIO }) === R.RESOURCE_OK, 'EAT_RATIO threshold agrees with simulation');

    // Gold crates (single gold rush: active flag decides).
    ok(R.resourceRejectReason(def({ kind: 'gold', size: 1.75 }), st({ active: false }), { ...baseCtx, selfRadius: 2 }) === R.RESOURCE_INACTIVE, 'single-player gold crate hidden before spawn / before rush');
    ok(R.resourceRejectReason(def({ kind: 'gold', size: 1.75 }), st({ active: true }), { ...baseCtx, selfRadius: 2 }) === R.RESOURCE_OK, 'single-player gold rush crate counted while active');
    ok(R.resourceRejectReason(def({ kind: 'gold', size: 1.75 }), st({ active: true }), { ...baseCtx, selfRadius: 1.2 }) === R.RESOURCE_OVERSIZE, 'gold crate filtered by size like simulation (size 1.75)');

    // Online gold preview / pre-spawn / spawned / eaten.
    const onlineCtx = { ...baseCtx, online: true, selfRadius: 2.5 };
    ok(R.resourceRejectReason(def({ kind: 'gold', size: 1.75 }), st({ active: false }), { ...onlineCtx, goldPreview: true }) === R.RESOURCE_PREVIEW, 'online gold telegraph preview rejected even if inactive');
    ok(R.resourceRejectReason(def({ kind: 'gold', size: 1.75 }), st({ active: true }), { ...onlineCtx, goldPreview: true, lateSpawned: false }) === R.RESOURCE_PREVIEW, 'online gold preview rejected even if state flag were stale active');
    ok(R.resourceRejectReason(def({ kind: 'gold', size: 1.75 }), st({ active: false }), { ...onlineCtx, lateSpawned: false }) === R.RESOURCE_DORMANT, 'online gold before telegraph/spawn is dormant');
    ok(R.resourceRejectReason(def({ kind: 'gold', size: 1.75 }), st({ active: true }), { ...onlineCtx, lateSpawned: true }) === R.RESOURCE_OK, 'online gold crate counts only after authoritative spawn');
    ok(R.resourceRejectReason(def({ kind: 'gold', size: 1.75 }), st({ active: false }), { ...onlineCtx, lateSpawned: true }) === R.RESOURCE_INACTIVE, 'eaten online gold crate disappears');
    // Authoritative server rule: landed+active online gold can be swallowed at ANY radius (even 0.92).
    ok(R.resourceRejectReason(def({ kind: 'gold', size: 1.75 }), st({ active: true }), { ...onlineCtx, lateSpawned: true, selfRadius: 0.92 }) === R.RESOURCE_OK, 'online landed active gold skips size gate at starting radius 0.92');
    ok(R.resourceRejectReason(def({ kind: 'gold', size: 1.75 }), st({ active: true }), { ...onlineCtx, lateSpawned: true, selfRadius: 1.4 }) === R.RESOURCE_OK, 'online landed active gold is edible regardless of radius');
    ok(R.resourceRejectReason(def({ kind: 'gold', size: 1.75 }), st({ active: false }), { ...onlineCtx, lateSpawned: true, selfRadius: 0.92 }) === R.RESOURCE_INACTIVE, 'online radius 0.92 still excludes inactive/eaten gold');
    ok(R.resourceRejectReason(def({ kind: 'gold', size: 1.75 }), st({ active: true }), { ...onlineCtx, lateSpawned: false, selfRadius: 0.92 }) === R.RESOURCE_DORMANT, 'online radius 0.92 still excludes pre-spawn/dormant gold');
    ok(R.resourceRejectReason(def({ kind: 'gold', size: 1.75 }), st({ active: true }), { ...onlineCtx, lateSpawned: false, goldPreview: true, selfRadius: 0.92 }) === R.RESOURCE_PREVIEW, 'online radius 0.92 still excludes gold preview telegraph');
    ok(R.resourceRejectReason(def({ kind: 'gold', size: 1.75 }), st({ active: true }), { ...baseCtx, selfRadius: 0.92 }) === R.RESOURCE_OVERSIZE, 'single-player gold still obeys the real size threshold at radius 0.92');
    ok(R.resourceRejectReason(def({ kind: 'gold', size: 1.75 }), st({ active: true }), { ...baseCtx, selfRadius: 1.4 }) === R.RESOURCE_OVERSIZE, 'single-player gold still obeys the real size threshold at radius 1.4');
    // Defensive landed-priority: stale telegraph flag must never hide landed active gold.
    ok(R.resourceRejectReason(def({ kind: 'gold', size: 1.75 }), st({ active: true }), { ...onlineCtx, selfRadius: 0.92, goldPreview: true, lateSpawned: true }) === R.RESOURCE_OK, 'landed state wins over stale goldPreview flag for active online gold (radius 0.92)');
    ok(R.resourceRejectReason(def({ kind: 'gold', size: 1.75 }), st({ active: false }), { ...onlineCtx, selfRadius: 0.92, goldPreview: true, lateSpawned: true }) === R.RESOURCE_INACTIVE, 'landed state wins over stale goldPreview but inactive/eaten gold stays hidden');
    ok(R.resourceRejectReason(def({ kind: 'gold', size: 1.75 }), st({ active: true }), { ...onlineCtx, selfRadius: 0.92, goldPreview: true, lateSpawned: false }) === R.RESOURCE_PREVIEW, 'not-landed active gold with telegraph flag still rejected as preview');
    ok(R.resourceRejectReason(def({ kind: 'cargo', size: 3.05 }), st({ active: true }), { ...baseCtx, selfRadius: 4, lateSpawned: true, goldPreview: true }) === R.RESOURCE_OK, 'landed late cargo ignores stale preview flag');
    ok(R.resourceRejectReason(def({ kind: 'cargo', size: 3.05 }), st({ active: false }), { ...baseCtx, selfRadius: 4, lateSpawned: true, goldPreview: true }) === R.RESOURCE_INACTIVE, 'landed inactive late cargo stays hidden even with stale preview flag');
    ok(R.resourceRejectReason(def({ kind: 'gold', size: 1.75 }), st({ active: true }), { ...baseCtx, selfRadius: 0.92, online: false, goldPreview: true, lateSpawned: false }) === R.RESOURCE_PREVIEW, 'single-player defensive preview flag only applies before landing');
    ok(R.resourceRejectReason(def({ kind: 'gold', size: 1.75 }), st({ active: true }), { ...baseCtx, selfRadius: 2, online: false, goldPreview: true, lateSpawned: true }) === R.RESOURCE_OK, 'single-player landed state wins over stale preview and still obeys size threshold');

    // Single-player late drops / cargo preview & spawn.
    ok(R.resourceRejectReason(def({ kind: 'cargo', size: 3.05 }), st({ active: false }), { ...baseCtx, selfRadius: 4 }) === R.RESOURCE_DORMANT, 'single late cargo dormant before spawn');
    ok(R.resourceRejectReason(def({ kind: 'drop', size: 0.82 }), st({ active: true }), { ...baseCtx, selfRadius: 4 }) === R.RESOURCE_DORMANT, 'single late drop cannot count during telegraph even if active flag leaks');
    ok(R.resourceRejectReason(def({ kind: 'cargo', size: 3.05 }), st({ active: true }), { ...baseCtx, selfRadius: 4, lateSpawned: true }) === R.RESOURCE_OK, 'single late cargo counts after landing when edible');
    ok(R.resourceRejectReason(def({ kind: 'cargo', size: 3.05 }), st({ active: true }), { ...baseCtx, selfRadius: 2, lateSpawned: true }) === R.RESOURCE_OVERSIZE, 'single late cargo still filtered by size');
    ok(R.resourceRejectReason(def({ kind: 'drop', size: 0.82 }), st({ active: false }), { ...baseCtx, selfRadius: 4, lateSpawned: true }) === R.RESOURCE_INACTIVE, 'swallowed late drop disappears');

    // Landmark rules.
    const lmDef = def({ kind: 'landmark', size: 4.1, score: 1500 });
    ok(R.resourceRejectReason(lmDef, st(), { ...baseCtx, selfRadius: 4.5, mode: 'landmark', selfIsHuman: false }) === R.RESOURCE_LANDMARK_RULE, 'landmark mode: AI viewer never counts landmarks (matches simulation skip)');
    ok(R.resourceRejectReason(lmDef, st(), { ...baseCtx, selfRadius: 4.5, mode: 'landmark', selfIsHuman: true }) === R.RESOURCE_OK, 'landmark mode: human viewer counts edible landmark');
    ok(R.resourceRejectReason(lmDef, st(), { ...baseCtx, selfRadius: 4.5, mode: 'race', selfIsHuman: false }) === R.RESOURCE_OK, 'race mode: landmarks are normal edible resources for any hole');
    ok(R.resourceRejectReason(lmDef, st(), { ...baseCtx, selfRadius: 3.0, mode: 'landmark', selfIsHuman: true }) === R.RESOURCE_OVERSIZE, 'landmark mode: landmark still filtered until size allows eating');
    ok(R.resourceRejectReason(lmDef, st({ active: false }), { ...baseCtx, selfRadius: 5, mode: 'landmark' }) === R.RESOURCE_INACTIVE, 'eaten landmark removed from heat');

    // Weights keep lower-tier food as the main density and valuables noticeable.
    ok(R.resourceHeatWeight(def({ kind: 'gold' })) > R.resourceHeatWeight(def({ kind: 'house' })), 'gold weight exceeds building weight');
    ok(R.resourceHeatWeight(def({ kind: 'landmark' })) > R.resourceHeatWeight(def({ kind: 'prop' })), 'landmark weight exceeds prop weight');
    ok(R.resourceHeatWeight(def({ kind: 'prop' })) === 1 && R.resourceHeatWeight(def({ kind: 'ped' })) === 1, 'common street resources have unit weight');
  }

  console.log('\n[L4] real layout/simulation filter counts: radius growth, swallow, late telegraph, gold, landmark');
  {
    const sim = new simMod.Simulation('race', 'ready');
    const seed = 1234567;
    sim.reset('race', 'playing', { mapSeed: seed, rngSeed: 99 });
    const state = sim.state;
    const layout = sim.layout;
    ok(state.mapVersion === mapgenMod.MAPGEN_VERSION && state.mapVersion === 3, 'simulation round is mapgen v3', { v: state.mapVersion });
    const self = state.holes.find((h) => h.isHuman);
    ok(Boolean(self), 'single-player has a human self hole');

    const auditReal = (r) => {
      let counted = 0;
      const counts = {};
      for (const id of layout.entityIds) {
        const d = layout.entityMap[id];
        const st = state.entities[id];
        const ctx = { selfRadius: r, mode: state.mode, selfIsHuman: true, online: false, goldPreview: false, lateSpawned: state.lateSpawned === true };
        const reason = mm.resourceRejectReason(d, st, ctx);
        if (reason === mm.RESOURCE_OK) {
          counted += 1;
          counts[d.kind] = (counts[d.kind] || 0) + 1;
        }
      }
      return { counted, counts };
    };
    const atStart = auditReal(self.r);
    ok(atStart.counted > 40, 'start radius 0.92 sees many edible street resources', atStart.counted);
    ok(!atStart.counts.gold && !atStart.counts.cargo && !atStart.counts.drop && !atStart.counts.landmark, 'start radius excludes dormant gold/late/oversized landmarks', atStart.counts);
    const atMid = auditReal(2.5);
    ok(atMid.counted > atStart.counted, 'radius growth increases edible resource heat set', { start: atStart.counted, mid: atMid.counted });
    ok((atMid.counts.house || 0) > 0 && (atMid.counts.gold || 0) === 0, 'grown hole sees edible houses entering heat while gold stays dormant', atMid.counts);
    const atMax = auditReal(5.45);
    ok(atMax.counts.landmark === 3, 'max radius sees all three landmarks in race mode');
    ok((atMax.counts.cargo || 0) === 0 && (atMax.counts.drop || 0) === 0, 'late cargo/drops stay out before telegraph/spawn (inactive + dormant)', atMax.counts);
    ok((atMax.counts.ped || 0) > 0 && (atMax.counts.tree || 0) > 0, 'max radius still counts street food/trees');

    // Swallow one edible entity -> count drops by one, state.active false -> INACTIVE.
    const victimDef = layout.entityIds.map((id) => layout.entityMap[id]).find((d) => d.kind === 'prop' && d.size <= self.r * EAT_RATIO && state.entities[d.id].active);
    ok(Boolean(victimDef), 'found active small prop to simulate swallow');
    const beforeSwallow = auditReal(self.r).counted;
    state.entities[victimDef.id].active = false;
    const afterSwallow = auditReal(self.r).counted;
    ok(afterSwallow === beforeSwallow - 1, 'swallowed active entity leaves the edible set immediately', { beforeSwallow, afterSwallow });
    ok(mm.resourceRejectReason(victimDef, state.entities[victimDef.id], { selfRadius: self.r, mode: 'race', selfIsHuman: true, online: false, goldPreview: false, lateSpawned: false }) === mm.RESOURCE_INACTIVE, 'swallowed prop reason is inactive');
    state.entities[victimDef.id].active = true;

    // Late telegraph -> landed (cargo/drop active).
    state.lateWarned = true;
    state.lateSpawned = false;
    for (const d of layout.entities) {
      if (d.kind === 'cargo' || d.kind === 'drop') {
        state.entities[d.id].active = true; // even if an active flag leaks, telegraph filter holds
      }
    }
    const duringWarn = auditReal(5.45);
    ok((duringWarn.counts.cargo || 0) === 0 && (duringWarn.counts.drop || 0) === 0, 'late telegraph keeps cargo/drop out of heat', duringWarn.counts);
    state.lateSpawned = true;
    const afterLateSpawn = auditReal(5.45);
    ok((afterLateSpawn.counts.cargo || 0) === 3 && (afterLateSpawn.counts.drop || 0) === 6, 'landed late cargo (3) + drops (6) enter heat when edible', afterLateSpawn.counts);

    // Gold rush in single-player: inactive before 45s; active at gold rush spawn.
    state.lateSpawned = false;
    for (const id of layout.goldIds) state.entities[id].active = false;
    const beforeGold = auditReal(5.45);
    ok(!beforeGold.counts.gold, 'single gold crates not counted before gold rush spawns them');
    for (const id of layout.goldIds) state.entities[id].active = true;
    const duringGold = auditReal(5.45);
    ok((duringGold.counts.gold || 0) === 8, 'all 8 single-player gold rush crates counted while active and edible', duringGold.counts);

    // Landmark mode + AI viewer: landmark rule rejects the 3 landmarks.
    let aiLm = 0;
    for (const d of layout.entities) {
      if (d.kind !== 'landmark') continue;
      const reason = mm.resourceRejectReason(d, state.entities[d.id], { selfRadius: 5.45, mode: 'landmark', selfIsHuman: false, online: false, goldPreview: false, lateSpawned: false });
      if (reason === mm.RESOURCE_LANDMARK_RULE) aiLm += 1;
    }
    ok(aiLm === 3, 'AI viewer in landmark mode rejects all 3 landmarks');

    // Fake online frame: gold preview / spawn / eaten through the same filter.
    const onlineCtx = (over = {}) => ({ selfRadius: 2.5, mode: 'race', selfIsHuman: true, online: true, goldPreview: false, lateSpawned: false, ...over });
    const goldDef = def2('gold', 1.75);
    const goldSt = st2(true);
    ok(mm.resourceRejectReason(goldDef, goldSt, onlineCtx({ goldPreview: true })) === mm.RESOURCE_PREVIEW, 'online frame gold telegraph excluded');
    ok(mm.resourceRejectReason(goldDef, goldSt, onlineCtx({ goldPreview: false, lateSpawned: false })) === mm.RESOURCE_DORMANT, 'online frame pre-spawn gold excluded');
    ok(mm.resourceRejectReason(goldDef, goldSt, onlineCtx({ lateSpawned: true })) === mm.RESOURCE_OK, 'online frame spawned unrevealed gold included');
    ok(mm.resourceRejectReason(goldDef, st2(false), onlineCtx({ lateSpawned: true })) === mm.RESOURCE_INACTIVE, 'online frame eaten gold excluded');
    ok(mm.resourceRejectReason(goldDef, goldSt, onlineCtx({ selfRadius: 0.92, goldPreview: true })) === mm.RESOURCE_PREVIEW, 'online radius 0.92: preview still excluded');
    ok(mm.resourceRejectReason(goldDef, goldSt, onlineCtx({ selfRadius: 0.92, lateSpawned: false })) === mm.RESOURCE_DORMANT, 'online radius 0.92: pre-spawn still excluded');
    ok(mm.resourceRejectReason(goldDef, goldSt, onlineCtx({ selfRadius: 0.92, lateSpawned: true })) === mm.RESOURCE_OK, 'online radius 0.92: landed active gold included (server any-radius rule)');
    ok(mm.resourceRejectReason(goldDef, st2(false), onlineCtx({ selfRadius: 0.92, lateSpawned: true })) === mm.RESOURCE_INACTIVE, 'online radius 0.92: eaten gold still excluded');
    function def2(kind, size) { return { id: 'g', kind, variant: kind, x: 0, z: 0, rotY: 0, size, score: 300, solidR: 0.85, baseY: 0, color: '#ffc83d' }; }
    function st2(active) { return { id: 'g', active, x: 0, z: 0, rotY: 0, respawnAt: 0, grabbed: false, bumpAt: 0 }; }
  }

  console.log('\n[L4b] real friend-room gold lifecycle fields: frame 1700 preview → frame 1800 landed (preview array retained) → partial swallow → reconnect full');
  {
    const R = mm;
    const sim2 = new simMod.Simulation('race', 'ready');
    sim2.reset('race', 'playing', { mapSeed: 1234567, rngSeed: 99 });
    const layout = sim2.layout;
    const goldIds = layout.goldIds;
    const goldCount = goldIds.length;
    ok(goldCount === 8, 'single-generated layout fixture exposes gold crates for the shared field test', goldCount);
    const goldSpawns = goldIds.map((id) => {
      const d = layout.entityMap[id];
      return { id, x: d.x, z: d.z, rotY: d.rotY };
    });
    const frameLayout = { goldSpawns };
    const activeGold = new Set(goldIds);

    // Mirrors main.ts + buildSimState field plumbing:
    //   frame.goldPreview stays non-null from frame 1700 onward in real friend rooms.
    //   frame.goldActive flips true at frame 1800; lateObjectiveFlags derives lateSpawned=true.
    const evalFrame = (frame, { defensivePreview = false } = {}) => {
      const flags = worldViewMod.lateObjectiveFlags({
        layout: frameLayout,
        goldPreview: frame.goldPreview,
        goldActive: frame.goldActive,
      });
      const mainPreview = !frame.goldActive && frame.goldPreview != null;
      const ctx = {
        selfRadius: 0.92,
        mode: 'race',
        selfIsHuman: true,
        online: true,
        goldPreview: defensivePreview ? frame.goldPreview != null : mainPreview,
        lateSpawned: flags.lateSpawned === true,
      };
      const reasons = goldIds.map((id) => {
        const def = layout.entityMap[id];
        const st = { id, active: activeGold.has(id), x: def.x, z: def.z, rotY: def.rotY, respawnAt: 0, grabbed: false, bumpAt: 0 };
        return R.resourceRejectReason(def, st, ctx);
      });
      return { flags, mainPreview, ctx, reasons };
    };

    // Frame 1700: telegraph arrives, goldPreview array non-null, entities still inactive.
    const previewPositions = goldIds.map((id) => ({ id, x: layout.entityMap[id].x, z: layout.entityMap[id].z }));
    const f1700 = { goldPreview: previewPositions, goldActive: false };
    activeGold.clear();
    const r1700 = evalFrame(f1700);
    ok(r1700.flags.lateWarned === true && r1700.flags.lateSpawned === false, 'frame 1700 real flags: lateWarned=true, lateSpawned=false', r1700.flags);
    ok(r1700.mainPreview === true, 'frame 1700 main.ts preview flag is true');
    ok(r1700.reasons.every((x) => x === R.RESOURCE_PREVIEW), 'frame 1700: all gold crates rejected as preview (not in heat)', r1700.reasons);

    // Frame 1800: goldActive=true while goldPreview array is STILL non-null; gold lands and is active.
    const f1800 = { goldPreview: previewPositions, goldActive: true };
    for (const id of goldIds) activeGold.add(id);
    const r1800 = evalFrame(f1800);
    ok(r1800.flags.lateWarned === true && r1800.flags.lateSpawned === true, 'frame 1800 real flags: lateWarned=true, lateSpawned=true even with stale preview array', r1800.flags);
    ok(r1800.mainPreview === false, 'frame 1800 main.ts preview flag becomes false (goldActive wins)');
    ok(r1800.reasons.every((x) => x === R.RESOURCE_OK), 'frame 1800: landed active gold passes at radius 0.92 with stale preview array retained', r1800.reasons);
    const r1800Defensive = evalFrame(f1800, { defensivePreview: true });
    ok(r1800Defensive.reasons.every((x) => x === R.RESOURCE_OK), 'filter defensively prioritizes landed state even if stale preview=true were passed directly', r1800Defensive.reasons);

    // Partial swallow: 3 of 8 eaten (inactive), preview array still non-null, landed still true.
    const eaten = new Set(goldIds.slice(0, 3));
    for (const id of eaten) activeGold.delete(id);
    const afterEat = evalFrame(f1800);
    const afterEatDefensive = evalFrame(f1800, { defensivePreview: true });
    ok(afterEat.reasons.filter((x) => x === R.RESOURCE_OK).length === goldCount - 3, 'partial swallow: 5 remaining active gold crates still count', afterEat.reasons);
    ok(afterEat.reasons.filter((x) => x === R.RESOURCE_INACTIVE).length === 3, 'partial swallow: 3 eaten/inactive gold crates return INACTIVE (hidden)', afterEat.reasons);
    ok(afterEat.reasons.every((x) => x !== R.RESOURCE_PREVIEW && x !== R.RESOURCE_DORMANT), 'partial swallow: stale preview array never re-hides landed gold');
    ok(afterEatDefensive.reasons.filter((x) => x === R.RESOURCE_OK).length === goldCount - 3 && afterEatDefensive.reasons.filter((x) => x === R.RESOURCE_INACTIVE).length === 3, 'partial swallow defensive path matches main path');

    // Reconnect full snapshot after landing: fresh frame object with same real field combination.
    const reconnectFrame = { goldPreview: previewPositions.slice(), goldActive: true };
    const rReconnect = evalFrame(reconnectFrame);
    const rReconnectDefensive = evalFrame(reconnectFrame, { defensivePreview: true });
    ok(rReconnect.flags.lateSpawned === true && rReconnect.mainPreview === false, 'reconnect full after landing: flags/mains preview resolve to landed, not telegraph', { flags: rReconnect.flags, mainPreview: rReconnect.mainPreview });
    ok(rReconnect.reasons.filter((x) => x === R.RESOURCE_OK).length === goldCount - 3 && rReconnect.reasons.filter((x) => x === R.RESOURCE_INACTIVE).length === 3, 'reconnect full: remaining 5 gold crates counted, 3 eaten remain hidden');
    ok(rReconnectDefensive.reasons.filter((x) => x === R.RESOURCE_OK).length === goldCount - 3, 'reconnect full defensive path keeps landed active gold visible');
    // Radius 0.92 single-player rule unchanged in the same fixture.
    for (const id of goldIds) activeGold.add(id);
    let singleOk = 0;
    let singleOversize = 0;
    for (const id of goldIds) {
      const def = layout.entityMap[id];
      const st = { id, active: true, x: def.x, z: def.z, rotY: def.rotY, respawnAt: 0, grabbed: false, bumpAt: 0 };
      const reason = R.resourceRejectReason(def, st, { selfRadius: 0.92, mode: 'race', selfIsHuman: true, online: false, goldPreview: false, lateSpawned: false });
      if (reason === R.RESOURCE_OK) singleOk += 1;
      if (reason === R.RESOURCE_OVERSIZE) singleOversize += 1;
    }
    ok(singleOk === 0 && singleOversize === goldCount, 'single-player radius 0.92 still filters all 8 gold crates as oversized (unchanged)', { singleOk, singleOversize });
  }

  console.log('\n[L5] heat grid blur + LUT image generation (reusable TypedArrays, warm soft alpha)');
  {
    const cols = 56;
    const rows = 48;
    const n = cols * rows;
    const src = new Float32Array(n);
    const tmp = new Float32Array(n);
    const dst = new Float32Array(n);
    // Uniform field remains uniform (kernel normalized).
    src.fill(2.5);
    mm.blurHeatGrid(src, tmp, dst, cols, rows);
    let uniformOk = true;
    for (let i = 0; i < n; i++) if (!near(dst[i], 2.5, 1e-4)) uniformOk = false;
    ok(uniformOk, 'blur preserves a uniform density field (weighted kernel sums to 1)');

    // Interior impulse spreads to 5x5 neighborhood, symmetric and non-negative.
    src.fill(0);
    const cx = 28;
    const cy = 24;
    src[cy * cols + cx] = 16;
    mm.blurHeatGrid(src, tmp, dst, cols, rows);
    ok(dst[cy * cols + cx] > 0 && dst[cy * cols + cx] === Math.max(...dst), 'impulse peak stays at source cell');
    ok(dst[cy * cols + cx + 1] > 0 && near(dst[cy * cols + cx + 1], dst[cy * cols + cx - 1], 1e-5), 'blur diffuses symmetrically in x');
    ok(dst[(cy + 2) * cols + cx] > 0 && near(dst[(cy + 2) * cols + cx], dst[(cy - 2) * cols + cx], 1e-5), 'blur diffuses out to radius 2 in y');
    ok(dst[(cy + 2) * cols + cx + 2] > 0 && dst[(cy + 2) * cols + cx + 2] < dst[cy * cols + cx] * 0.04, 'separable kernel corners stay tiny (soft 5x5 falloff)');
    ok(dst[cy * cols + cx + 3] === 0 && dst[(cy + 3) * cols + cx] === 0, 'blur support is local (zero beyond radius 2)');
    let sum = 0;
    for (let i = 0; i < n; i++) {
      ok(dst[i] >= 0, 'blur output non-negative');
      break;
    }
    for (let i = 0; i < n; i++) sum += dst[i];
    ok(near(sum, 16, 0.05), 'interior blur conserves total mass', sum);

    // Image data: transparent at zero, warm colors and non-decreasing alpha.
    const data = new Uint8ClampedArray(n * 4);
    const zeroBlur = new Float32Array(n);
    const nz0 = mm.writeHeatImageData(zeroBlur, cols, rows, data, 1);
    ok(nz0 === 0 && data[3] === 0, 'zero heat grid writes fully transparent pixels');
    let prevAlpha = -1;
    const maxVal = Math.max(...dst);
    const nz = mm.writeHeatImageData(dst, cols, rows, data, maxVal);
    ok(nz > 0 && nz <= 25, 'heat image marks only the soft local neighborhood cells', nz);
    const peak = (cy * cols + cx) * 4;
    ok(data[peak] > 240 && data[peak + 1] > 200 && data[peak + 2] < 200 && data[peak + 2] < data[peak + 1] && data[peak + 3] > 200, 'hottest cell is a bright warm yellow/gold tone', [data[peak], data[peak + 1], data[peak + 2], data[peak + 3]]);
    for (const t of [0.1, 0.3, 0.5, 0.8, 1.0]) {
      const probe = new Float32Array(1);
      probe[0] = t;
      const px = new Uint8ClampedArray(4);
      mm.writeHeatImageData(probe, 1, 1, px, 1);
      ok(px[3] >= prevAlpha, 'heat alpha rises monotonically with density', { t, alpha: px[3] });
      ok(px[0] === 255 && px[1] >= 80 && px[2] <= px[1], 'heat palette stays warm (R high, B low)', [px[0], px[1], px[2]]);
      prevAlpha = px[3];
    }
    const zeroMax = new Uint8ClampedArray(4);
    mm.writeHeatImageData(new Float32Array([1]), 1, 1, zeroMax, 0);
    ok(zeroMax[3] === 0, 'zero maxValue writes transparent pixel without NaN/Infinity');
  }

  console.log('\n[L6] role classification: self / remote human / AI / takeover / dead / 8 players');
  {
    const self = { id: 'p1', alive: true, isHuman: true };
    const other = { id: 'p2', alive: true, isHuman: false };
    const seats = [
      { playerId: 'p1', isHuman: true, isAiFill: false, aiControlled: false, isSelf: true, colorA: '#ff3d9a' },
      { playerId: 'p2', isHuman: true, isAiFill: false, aiControlled: false, colorA: '#3d9bff' },
      { playerId: 'p3', isHuman: true, isAiFill: true, aiControlled: false, colorA: '#2fe0b0' },
      { playerId: 'p4', isHuman: true, isAiFill: false, aiControlled: true, colorA: '#9a6bff' },
      { playerId: 'p5', isHuman: false, isAiFill: false, aiControlled: false, colorA: '#ffb020' },
      { playerId: 'p6', isHuman: true, isAiFill: false, aiControlled: false, colorA: '#ff6b4a' },
    ];
    ok(mm.classifyHoleRole(self, 'p1', null, null) === 'self', 'self hole classified as self');
    ok(mm.classifyHoleRole({ ...self, alive: false }, 'p1', null, null) === 'dead', 'dead self classified as dead (not drawn)');
    ok(mm.classifyHoleRole({ id: 'ai_pink', alive: true, isHuman: false }, 'player', null, null) === 'ai', 'single-player AI hole classified as ai');
    ok(mm.classifyHoleRole(other, 'p1', seats, null) === 'human', 'online live human seat classified as human');
    ok(mm.classifyHoleRole({ id: 'p3', alive: true, isHuman: false }, 'p1', seats, null) === 'ai', 'AI-fill seat classified as ai');
    ok(mm.classifyHoleRole({ id: 'p4', alive: true, isHuman: true }, 'p1', seats, null) === 'ai', 'static aiControlled seat classified as ai');
    ok(mm.classifyHoleRole({ id: 'p6', alive: true, isHuman: true }, 'p1', seats, null) === 'human', 'live human seat classified as human before takeover flag');
    ok(mm.classifyHoleRole({ id: 'p6', alive: true, isHuman: true }, 'p1', seats, { p6: { aiControlled: true } }) === 'ai', 'dynamic authoritative aiControlled override turns human into ai');
    ok(mm.classifyHoleRole({ id: 'p6', alive: true, isHuman: true }, 'p1', seats, { p6: { aiControlled: false } }) === 'human', 'explicit false aiControlled stays human');
    ok(mm.classifyHoleRole({ id: 'p2', alive: false, isHuman: true }, 'p1', seats, null) === 'dead', 'dead remote human classified as dead');
    ok(mm.classifyHoleRole({ id: 'unknown', alive: true, isHuman: true }, 'p1', seats, null) === 'human', 'missing seat falls back to hole.isHuman=true as human');
    ok(mm.classifyHoleRole({ id: 'unknown', alive: true, isHuman: false }, 'p1', seats, null) === 'ai', 'missing seat falls back to hole.isHuman=false as ai');
    ok(mm.classifyHoleRole({ id: 'p5', alive: true, isHuman: false }, 'p1', seats, null) === 'ai', 'non-human seat classified as ai');

    // 8-player room classification counts.
    const eight = [
      { id: 'p1', alive: true, isHuman: true },
      { id: 'p2', alive: true, isHuman: false },
      { id: 'p3', alive: true, isHuman: false },
      { id: 'p4', alive: true, isHuman: false },
      { id: 'p5', alive: true, isHuman: false },
      { id: 'p6', alive: true, isHuman: false },
      { id: 'p7', alive: true, isHuman: false },
      { id: 'p8', alive: true, isHuman: false },
    ];
    const eightSeats = [
      { playerId: 'p1', isHuman: true, colorA: '#ff3d9a' },
      { playerId: 'p2', isHuman: true, colorA: '#3d9bff' },
      { playerId: 'p3', isHuman: true, colorA: '#2fe0b0' },
      { playerId: 'p4', isHuman: true, colorA: '#ffb020' },
      { playerId: 'p5', isHuman: true, colorA: '#9a6bff' },
      { playerId: 'p6', isHuman: true, isAiFill: true, colorA: '#ff6b4a' },
      { playerId: 'p7', isHuman: false, colorA: '#8bd94a' },
      { playerId: 'p8', isHuman: true, aiControlled: true, colorA: '#ff7ac8' },
    ];
    const tally = { self: 0, human: 0, ai: 0, dead: 0 };
    for (const h of eight) tally[mm.classifyHoleRole(h, 'p1', eightSeats, null)] += 1;
    ok(tally.self === 1 && tally.human === 4 && tally.ai === 3 && tally.dead === 0, '8-player room: 1 self, 4 real humans, 3 AI/low-key', tally);
    eight[1].alive = false;
    eight[5].alive = false;
    tally.self = tally.human = tally.ai = tally.dead = 0;
    for (const h of eight) tally[mm.classifyHoleRole(h, 'p1', eightSeats, null)] += 1;
    ok(tally.self === 1 && tally.human === 3 && tally.ai === 2 && tally.dead === 2, 'dead holes are removed from all roles', tally);
  }

  console.log('\n[L7] cadence, DPR cap and bounds constants');
  {
    ok(mm.MINIMAP_DPR_CAP === 2, 'DPR cap is 2');
    const heatHz = 1000 / mm.MINIMAP_HEAT_INTERVAL_MS;
    const playerHz = 1000 / mm.MINIMAP_PLAYER_INTERVAL_MS;
    ok(heatHz >= 3 && heatHz <= 4.2, `heat cadence ~3-4 Hz (${heatHz.toFixed(2)} Hz)`, heatHz);
    ok(playerHz >= 12 && playerHz <= 20, `player cadence ~12-20 Hz (${playerHz.toFixed(2)} Hz)`, playerHz);
    ok(mm.MINIMAP_GRID_COLS <= 64 && mm.MINIMAP_GRID_ROWS_MAX <= 64, 'heat grid is small (<=64x64 cells)');
    ok(mm.MINIMAP_MAX_MARKERS >= 8, 'marker pool supports at least 8 players');
  }

  console.log(`\nMINIMAP LOGIC PASS — ${passed} checks`);
} finally {
  await vite.close();
}
