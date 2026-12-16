// Pure logic / placement / hysteresis regressions for nearby off-screen player pointers.
// No browser required: loads src/game/nearby.ts through Vite's SSR module loader.
// Usage: node tests/online-nearby.logic.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const vite = await createServer({
  root: ROOT,
  configFile: false,
  logLevel: 'silent',
  server: { middlewareMode: true, hmr: false, watch: null },
});

let passed = 0;
function ok(cond, message, detail) {
  if (!cond) {
    const extra = detail === undefined ? '' : `\n  detail: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
    throw new Error(`ASSERT FAILED: ${message}${extra}`);
  }
  passed += 1;
  console.log(`  ✓ ${message}`);
}

function overlap(a, b, tolerance = 0.001) {
  return a.left < b.right - tolerance && a.right > b.left + tolerance && a.top < b.bottom - tolerance && a.bottom > b.top + tolerance;
}
function markerBox(item, compact) {
  const half = (compact ? 36 : 44) / 2;
  return { left: item.x - half, top: item.y - half, right: item.x + half, bottom: item.y + half };
}

try {
  const mod = await vite.ssrLoadModule('/src/game/nearby.ts');
  const {
    NEARBY_RANGE_BASE,
    NEARBY_RANGE_EXIT_MARGIN,
    NEARBY_MARKER_SIZE,
    NEARBY_MARKER_SIZE_COMPACT,
    nearbyEnterRange,
    nearbyExitRange,
    isCompactViewport,
    nearbyMarkerSize,
    isNearbySeatEligible,
    createNearbyProjection,
    projectNearbyHole,
    isBoxFullyOutside,
    isPointInsideInset,
    NearbyMarkerModel,
    placeNearbyMarkers,
  } = mod;

  console.log('\n[L1] range scaling + hysteresis constants + viewport sizes');
  ok(NEARBY_RANGE_BASE === 24 && NEARBY_RANGE_EXIT_MARGIN === 4, 'base nearby range ~24 with 4-unit exit hysteresis');
  ok(nearbyEnterRange(0.92) === 24 && nearbyEnterRange(1) === 24, 'enter range stays 24 at starting/small radius');
  ok(nearbyEnterRange(5.45) > 24 && nearbyEnterRange(5.45) < 36, 'larger hole radius widens the nearby range');
  ok(nearbyExitRange(1) === 28 && nearbyExitRange(3) === nearbyEnterRange(3) + 4, 'exit range always adds the hysteresis margin');
  ok(isCompactViewport(390, 844) && isCompactViewport(844, 390) && !isCompactViewport(1280, 800), 'compact mode covers portrait and short landscape phones, not desktop');
  ok(nearbyMarkerSize(true) === NEARBY_MARKER_SIZE_COMPACT && nearbyMarkerSize(false) === NEARBY_MARKER_SIZE, 'marker size matches compact/desktop CSS sizes');

  console.log('\n[L2] seat eligibility: self / AI fill / takeover / stale frame.seats authoritative check');
  const human = { playerId: 'p2', isHuman: true, isAiFill: false, aiControlled: false, colorA: '#3d9bff' };
  ok(!isNearbySeatEligible({ ...human, playerId: 'self' }, 'self', () => false), 'self seat excluded');
  ok(!isNearbySeatEligible({ ...human, isSelf: true }, 'self', () => false), 'self seat excluded by isSelf flag');
  ok(isNearbySeatEligible(human, 'self', () => false), 'live human opponent included');
  ok(isNearbySeatEligible(human, 'self', () => false), 'human in reconnect grace (no offline flag) remains eligible');
  ok(!isNearbySeatEligible({ ...human, isHuman: false, isAiFill: true }, 'self', () => false), 'AI fill excluded');
  ok(!isNearbySeatEligible({ ...human, aiControlled: true }, 'self', () => false), 'static aiControlled takeover excluded');
  ok(!isNearbySeatEligible(human, 'self', (id) => id === 'p2'), 'latest authoritative aiControlled overrides stale frame.seats');
  ok(!isNearbySeatEligible(null, 'self', () => false), 'missing seat excluded');

  console.log('\n[L3] projection adapter, radius-aware box, behind-camera fallback');
  const identityProjection = createNearbyProjection({
    worldToScreen: (x, y, z) => ({ x: x * 2, y: y * 3, visible: true }),
    camera: { matrixWorldInverse: { elements: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 20, 30, 1] } },
  });
  const viewPt = identityProjection.viewSpace(1, 2, 3);
  ok(viewPt.x === 11 && viewPt.y === 22 && viewPt.z === 33, 'createNearbyProjection transforms world → camera space with matrixWorldInverse', viewPt);
  const projected = identityProjection.project(2, 3, 4);
  ok(projected.x === 4 && projected.y === 9, 'createNearbyProjection delegates to renderer.worldToScreen', projected);

  // Fake scale projector: screen = viewport center + world * scale; camera space always in front.
  function makeFakeProjection(width, height, scale) {
    return {
      project(x, _y, z) {
        return { x: width / 2 + x * scale, y: height / 2 + z * scale, visible: true };
      },
      viewSpace(x, _y, z) {
        return { x: x * scale, y: -z * scale, z: -10 };
      },
    };
  }

  console.log('\n[L4] four screen directions + edge placement with oblique-camera direction');
  {
    const W = 240, H = 240;
    const proj = makeFakeProjection(W, H, 12);
    const geom = { width: W, height: H, compact: true, safeInsets: { top: 0, right: 0, bottom: 0, left: 0 }, obstacles: [] };
    const dirs = [
      { id: 'right', x: 12, z: 0, angle: 90, side: 'right' },
      { id: 'left', x: -12, z: 0, angle: 270, side: 'left' },
      { id: 'top', x: 0, z: -12, angle: 0, side: 'top' },
      { id: 'bottom', x: 0, z: 12, angle: 180, side: 'bottom' },
    ];
    for (const d of dirs) {
      const model = new NearbyMarkerModel();
      const markers = model.update(
        {
          roundId: 'r',
          selfHoleId: 'self',
          seats: [{ playerId: d.id, isHuman: true, isAiFill: false, aiControlled: false, colorA: '#3d9bff' }],
          holes: [
            { id: 'self', x: 0, z: 0, r: 0.92, alive: true },
            { id: d.id, x: d.x, z: d.z, r: 0.92, alive: true },
          ],
          projection: proj,
        },
        geom,
      );
      ok(markers.length === 1 && markers[0].id === d.id, `${d.side}: offscreen nearby target produces one marker`, markers);
      const angleDiff = Math.abs(((markers[0].angle - d.angle + 540) % 360) - 180);
      ok(angleDiff < 1, `${d.side}: arrow angle matches the projected screen direction (${d.angle}°)`, { got: markers[0].angle, angleDiff });
      const half = 18;
      if (d.side === 'right') ok(Math.abs(markers[0].x - (W - 4 - half)) < 0.01 && Math.abs(markers[0].y - H / 2) < 0.01, 'right marker sits on the right safe edge');
      if (d.side === 'left') ok(Math.abs(markers[0].x - (4 + half)) < 0.01 && Math.abs(markers[0].y - H / 2) < 0.01, 'left marker sits on the left safe edge');
      if (d.side === 'top') ok(Math.abs(markers[0].y - (4 + half)) < 0.01 && Math.abs(markers[0].x - W / 2) < 0.01, 'top marker sits on the top safe edge');
      if (d.side === 'bottom') ok(Math.abs(markers[0].y - (H - 4 - half)) < 0.01 && Math.abs(markers[0].x - W / 2) < 0.01, 'bottom marker sits on the bottom safe edge');
    }
  }

  console.log('\n[L5] on-screen / near radius / screen-threshold hysteresis / behind camera');
  {
    const W = 100, H = 100;
    const proj = makeFakeProjection(W, H, 8); // 1 world unit = 8 px; target radius scales too
    const geom = { width: W, height: H, compact: true, safeInsets: { top: 0, right: 0, bottom: 0, left: 0 }, obstacles: [] };
    const makeInput = (x, r = 0.5, extra = {}) => ({
      roundId: 'r',
      selfHoleId: 'self',
      seats: [{ playerId: 'p2', isHuman: true, isAiFill: false, aiControlled: false, colorA: '#3d9bff', ...extra }],
      holes: [
        { id: 'self', x: 0, z: 0, r: 0.5, alive: true },
        { id: 'p2', x, z: 0, r, alive: true },
      ],
      projection: proj,
    });
    const model = new NearbyMarkerModel();
    // On-screen (center inside viewport, small radius): no marker.
    ok(model.update(makeInput(2, 0.5), geom).length === 0, 'fully on-screen target has no marker');
    // Partially visible with a big radius: center outside viewport, but box still overlaps → no marker.
    // center screen = 50 + 6.75*8 = 104 (>100), radius 1.5*8 = 12 → box left ~92 < 100.
    ok(model.update(makeInput(6.75, 1.5), geom).length === 0, 'center outside viewport but disc still visible (radius-aware) → no marker');
    // Move further out past radius + show pad: box fully outside → marker appears.
    const shown = model.update(makeInput(9, 1.5), geom);
    ok(shown.length === 1, 'fully outside viewport past radius + pad → marker appears', shown);
    // Move back so center is just outside viewport: hysteresis keeps marker while already shown.
    ok(model.update(makeInput(6.75, 1.5), geom).length === 1, 'shown marker stays while disc overlaps edge (screen hysteresis)');
    // Center 2px inside viewport: still held until center clears hide inset (6px).
    ok(model.update(makeInput(6.25, 1.5), geom).length === 1, 'marker persists until center is inside viewport by hide inset');
    // Center safely inside by inset → marker disappears.
    ok(model.update(makeInput(5.5, 1.5), geom).length === 0, 'marker disappears once center is clearly on-screen');
    // Move back to partially overlap (no fresh show) → remains absent.
    ok(model.update(makeInput(6.75, 1.5), geom).length === 0, 'after hiding, partial visibility does not immediately re-show (threshold hysteresis)');
    // Box fully outside again → shows again.
    ok(model.update(makeInput(9, 1.5), geom).length === 1, 're-shows after leaving viewport past the threshold');

    // Behind-camera / perspective backside: projection would flip, model must use camera-space direction.
    const behindProjection = {
      project(x, _y, z) {
        if (x === 10) return { x: -500, y: -500, visible: true };
        return { x: 250, y: 200, visible: true }; // self
      },
      viewSpace(x, _y, z) {
        if (x === 10) return { x: 30, y: 40, z: 5 }; // behind camera (+z), up-right in camera space
        return { x: 0, y: 0, z: -10 }; // self in front
      },
    };
    const behindModel = new NearbyMarkerModel();
    const behind = behindModel.update(
      {
        roundId: 'r',
        selfHoleId: 'self',
        seats: [{ playerId: 'p2', isHuman: true, isAiFill: false, aiControlled: false, colorA: '#3d9bff' }],
        holes: [
          { id: 'self', x: 0, z: 0, r: 0.5, alive: true },
          { id: 'p2', x: 10, z: 0, r: 0.5, alive: true },
        ],
        projection: behindProjection,
      },
      { width: 500, height: 400, compact: false, safeInsets: { top: 0, right: 0, bottom: 0, left: 0 }, obstacles: [] },
    );
    ok(behind.length === 1, 'behind-camera nearby hole still gets a direction marker');
    ok(behind[0].angle > 0 && behind[0].angle < 90, 'behind-camera arrow points up-right from camera-space vector, not flipped projection', behind[0]);
    ok(behind[0].y <= 400 - 22 - 6 + 0.01 && behind[0].x >= 22 + 6 - 0.01, 'behind-camera marker placed on the top/right perimeter', behind[0]);
  }

  console.log('\n[L6] range hysteresis + dead/self-dead/reset behavior');
  {
    const W = 200, H = 200;
    const proj = makeFakeProjection(W, H, 12);
    const geom = { width: W, height: H, compact: true, safeInsets: { top: 0, right: 0, bottom: 0, left: 0 }, obstacles: [] };
    const model = new NearbyMarkerModel();
    const input = (x, opts = {}) => ({
      roundId: opts.roundId ?? 'r',
      selfHoleId: opts.selfId ?? 'self',
      seats: [{ playerId: 'p2', isHuman: true, isAiFill: false, aiControlled: false, colorA: '#3d9bff' }],
      holes: [
        { id: opts.selfId ?? 'self', x: 0, z: 0, r: 1, alive: opts.selfAlive !== false },
        { id: 'p2', x, z: 0, r: 0.5, alive: opts.pAlive !== false },
      ],
      projection: proj,
      isAiControlled: opts.isAiControlled,
    });
    ok(model.update(input(20), geom).length === 1, 'offscreen nearby target at 20 shows');
    ok(model.update(input(25.5), geom).length === 1, 'target at 25.5 stays shown inside 24→28 exit hysteresis');
    ok(model.update(input(28.5), geom).length === 0, 'target at 28.5 leaves range and hides');
    ok(model.update(input(25.5), geom).length === 0, 're-entering at 25.5 from outside does not show (enter ≤24)');
    ok(model.update(input(23.8), geom).length === 1, 'target re-enters at 23.8 and shows');
    ok(model.update(input(23.8, { pAlive: false }), geom).length === 0, 'dead remote player hides');
    ok(model.update(input(23.8, { pAlive: true }), geom).length === 1, 'respawned remote player re-shows');
    ok(model.update(input(23.8, { selfAlive: false }), geom).length === 0, 'dead self clears markers');
    ok(model.update(input(30, { selfAlive: true }), geom).length === 0, 'after self death/respawn hysteresis state is fresh');
    ok(model.update(input(20, { roundId: 'r2' }), geom).length === 1, 'new round can show again');
    ok(model.update(input(20, { isAiControlled: () => true }), geom).length === 0, 'dynamic authoritative AI takeover hides immediately even when seat flag is stale false');
    ok(model.update(input(20, { isAiControlled: () => false }), geom).length === 1, 'still-human remote returns if not taken over');
  }

  console.log('\n[L7] placement regression: clipped forbidden-interval bug (top-right HUD) + bottom joystick');
  {
    const obstacles = [
      { left: 230, top: 0, right: 390, bottom: 180 },
      { left: 0, top: 0, right: 145, bottom: 120 },
    ];
    const geom = {
      width: 390,
      height: 705,
      compact: true,
      safeInsets: { top: 0, right: 0, bottom: 0, left: 0 },
      obstacles,
      joystick: null,
    };
    const items = placeNearbyMarkers(
      [{ id: 'p2', colorA: '#3d9bff', colorB: '#fff', distance: 10, dx: 0.5, dy: -1, angle: -63.4 }],
      { x: 195, y: 353 },
      geom,
    );
    ok(items.length === 1, 'exact top-right repro still produces a marker');
    const box = markerBox(items[0], true);
    ok(items[0].x <= 390 - 18 - 4 + 0.01 && items[0].y >= 18 + 4 - 0.01, 'marker stays inside the compact safe perimeter', items[0]);
    ok(!overlap(box, obstacles[0]) && !overlap(box, obstacles[1]), 'marker box does not intersect either expanded/HUD obstacle at the top-right corner', { item: items[0], box });
    ok(box.left >= obstacles[0].left - 0.01 || box.right <= obstacles[1].right + 0.01 || box.bottom <= obstacles[1].bottom + 0.01 || box.top >= obstacles[0].top + 0.01, 'marker is actually outside obstacle bounds', { box, obstacles });

    // Same bug on the bottom edge with an active joystick rect (116px base square).
    const joystick = { left: 280, top: 560, right: 396, bottom: 676 };
    const bottomGeom = { ...geom, joystick };
    const bottomItems = placeNearbyMarkers(
      [{ id: 'p2', colorA: '#3d9bff', colorB: '#fff', distance: 10, dx: 0.9, dy: 1, angle: 138 }],
      { x: 195, y: 353 },
      bottomGeom,
    );
    ok(bottomItems.length === 1, 'bottom-right joystick scenario still produces a marker');
    const bbox = markerBox(bottomItems[0], true);
    ok(!overlap(bbox, joystick) && !overlap(bbox, obstacles[0]) && !overlap(bbox, obstacles[1]), 'marker avoids the joystick square and HUD obstacles', { item: bottomItems[0], bbox });
    ok(bottomItems[0].x >= 18 + 4 - 0.01 && bottomItems[0].x <= 390 - 18 - 4 + 0.01 && bottomItems[0].y <= 705 - 18 - 4 + 0.01, 'bottom marker stays inside the safe perimeter', bottomItems[0]);
  }

  console.log('\n[L8] four corners + safe-area insets + multi same-side + crowding priority');
  {
    const W = 390, H = 705;
    const insets = { top: 20, right: 14, bottom: 18, left: 12 };
    const geom = {
      width: W,
      height: H,
      compact: true,
      safeInsets: insets,
      obstacles: [],
      joystick: null,
    };
    const corners = [
      { dx: 1, dy: -1, name: 'top-right' },
      { dx: -1, dy: -1, name: 'top-left' },
      { dx: 1, dy: 1, name: 'bottom-right' },
      { dx: -1, dy: 1, name: 'bottom-left' },
    ];
    const cands = corners.map((c, i) => ({
      id: `c${i}`,
      colorA: '#ffb020',
      colorB: '#fff',
      distance: 10 + i,
      dx: c.dx / Math.SQRT2,
      dy: c.dy / Math.SQRT2,
      angle: 0,
    }));
    const placed = placeNearbyMarkers(cands, { x: 195, y: 353 }, geom);
    ok(placed.length === 4, 'four corner-direction markers all placed');
    const cornerObstacles = [
      { left: 300, top: insets.top, right: W - insets.right, bottom: 130 },
      { left: insets.left, top: insets.top, right: 120, bottom: 120 },
      { left: 280, top: H - 150, right: W - insets.right, bottom: H - insets.bottom },
      { left: insets.left, top: H - 140, right: 110, bottom: H - insets.bottom },
    ];
    const cornerGeom = { ...geom, obstacles: cornerObstacles };
    const placed2 = placeNearbyMarkers(cands, { x: 195, y: 353 }, cornerGeom);
    ok(placed2.length === 4, 'four corner markers placed with all four corner HUD obstacles present');
    for (const item of placed2) {
      const b = markerBox(item, true);
      ok(b.left >= insets.left + 4 - 0.01 && b.right <= W - insets.right - 4 + 0.01 && b.top >= insets.top + 4 - 0.01 && b.bottom <= H - insets.bottom - 4 + 0.01,
        'corner marker respects safe-area insets and safe edge gap', { item, b });
      for (const o of cornerObstacles) ok(!overlap(b, o), 'corner marker avoids every corner HUD obstacle', { item, obstacle: o });
    }
    for (let i = 0; i < placed2.length; i++) {
      for (let j = i + 1; j < placed2.length; j++) {
        ok(!overlap(markerBox(placed2[i], true), markerBox(placed2[j], true)), 'corner markers do not overlap each other');
      }
    }

    // Same-side multi-player placement: all 7 stay clear of each other and preserve nearest-first ideal ordering.
    const sameSide = Array.from({ length: 7 }, (_, i) => ({
      id: `p${i + 1}`,
      colorA: '#8bd94a',
      colorB: '#fff',
      distance: 8 + i * 2,
      dx: 1,
      dy: 0,
      angle: 90,
    }));
    const sideGeom = {
      width: 390,
      height: 705,
      compact: true,
      safeInsets: { top: 0, right: 0, bottom: 0, left: 0 },
      obstacles: [{ left: 290, top: 0, right: 390, bottom: 180 }],
      joystick: { left: 8, top: 500, right: 124, bottom: 616 },
    };
    const sidePlaced = placeNearbyMarkers(sameSide, { x: 195, y: 353 }, sideGeom);
    ok(sidePlaced.length === 7, 'seven same-direction players on a phone all get markers');
    for (const item of sidePlaced) {
      const b = markerBox(item, true);
      ok(b.left >= 4 - 0.01 && b.right <= 390 - 4 + 0.01 && b.top >= 4 - 0.01 && b.bottom <= 705 - 4 + 0.01, 'same-side marker stays in the safe perimeter', item);
      ok(!overlap(b, sideGeom.obstacles[0]) && !overlap(b, sideGeom.joystick), 'same-side marker avoids HUD and joystick', item);
    }
    for (let i = 0; i < sidePlaced.length; i++) {
      for (let j = i + 1; j < sidePlaced.length; j++) {
        ok(!overlap(markerBox(sidePlaced[i], true), markerBox(sidePlaced[j], true)), 'same-side markers never overlap', { a: sidePlaced[i], b: sidePlaced[j] });
      }
    }
    const nearest = sidePlaced.find((x) => x.id === 'p1');
    const farthest = sidePlaced.find((x) => x.id === 'p7');
    const idealY = 353;
    ok(Math.abs(nearest.x - (390 - 18 - 4)) < 0.01 && Math.abs(nearest.y - idealY) <= Math.abs(farthest.y - idealY), 'nearest same-side marker takes the ideal edge slot; farther markers slide away');

    // Extreme crowding: tiny perimeter with obstacles blocks most edges; nearest candidates keep the slots.
    const tiny = {
      width: 160,
      height: 140,
      compact: true,
      safeInsets: { top: 0, right: 0, bottom: 0, left: 0 },
      obstacles: [
        { left: 0, top: 0, right: 160, bottom: 60 }, // blocks top edge and upper sides
        { left: 0, top: 60, right: 110, bottom: 140 }, // leaves only a narrow right-side slot
      ],
      joystick: null,
    };
    const crowd = Array.from({ length: 12 }, (_, i) => ({
      id: `near${String(i).padStart(2, '0')}`,
      colorA: '#ff4f93',
      colorB: '#fff',
      distance: 5 + i,
      dx: 1,
      dy: 0,
      angle: 90,
    }));
    const crowdPlaced = placeNearbyMarkers(crowd, { x: 80, y: 70 }, tiny);
    ok(crowdPlaced.length >= 1 && crowdPlaced.length < crowd.length, 'extreme crowding drops farthest candidates when the perimeter is full', crowdPlaced);
    const placedIds = crowdPlaced.map((x) => x.id);
    const expectedPrefix = crowd.slice(0, crowdPlaced.length).map((c) => c.id);
    ok(JSON.stringify(placedIds) === JSON.stringify(expectedPrefix), 'crowding keeps nearest players first (prefix of distance-sorted candidates)', { placedIds, expectedPrefix });
    for (const item of crowdPlaced) {
      const b = markerBox(item, true);
      for (const o of tiny.obstacles) ok(!overlap(b, o), 'crowded marker still never overlaps an obstacle', { item, o });
      for (const o of crowdPlaced) if (o !== item) ok(!overlap(b, markerBox(o, true)), 'crowded markers do not overlap each other');
    }
  }

  console.log(`\nONLINE NEARBY LOGIC PASS — ${passed} checks`);
} catch (err) {
  console.error('\nONLINE NEARBY LOGIC FAIL');
  console.error(err?.stack || err);
  process.exitCode = 1;
} finally {
  await vite.close();
}
