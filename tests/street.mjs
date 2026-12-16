import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const URL = process.env.URL || 'http://127.0.0.1:5173/?quality=high';
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const OUT = process.env.OUT || 'tests/screens';
fs.mkdirSync(OUT, { recursive: true });

let passed = 0;
function ok(cond, message, detail) {
  if (!cond) {
    const extra = detail === undefined ? '' : `\n  detail: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
    throw new Error(`ASSERT FAILED: ${message}${extra}`);
  }
  passed += 1;
  console.log(`  ✓ ${message}`);
}

async function waitFor(page, fn, arg, timeout = 6000) {
  await page.waitForFunction(fn, arg, { timeout });
}

/** Load pure layout TS constants through the server's existing tsx (works with prod dist preview). */
function loadLayoutConstants() {
  const code = [
    "import { PLAY_BOUNDS, PED_ROUTE_PLAN } from '../src/game/sim/layout.ts';",
    'process.stdout.write(JSON.stringify({ PLAY_BOUNDS, PED_ROUTE_PLAN }));',
  ].join('\n');
  const raw = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
    cwd: path.join(ROOT, 'server'),
    encoding: 'utf8',
    timeout: 20000,
  });
  return JSON.parse(raw);
}

const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--ignore-gpu-blocklist', '--enable-webgl', '--enable-unsafe-swiftshader', '--disable-gpu-sandbox', '--mute-audio'],
});

try {
  await streetRulesFlow();
  await streetPoseFlow();
  await streetLiveFlow();
  console.log(`\nSTREET PASS — ${passed} checks`);
} catch (err) {
  console.error('\nSTREET FAIL');
  console.error(err?.stack || err);
  process.exitCode = 1;
} finally {
  await browser.close();
}

// ===========================================================================
// 1. Pure simulation: reactions, fleeing, obstacles, recovery, magnet,
//    respawn, parked-car layout, edibility.
// ===========================================================================
async function streetRulesFlow() {
  console.log('\n[street] pedestrian reactions / fleeing / recovery / parked cars');
  const context = await browser.newContext({ viewport: { width: 1024, height: 700 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(`console: ${msg.text()}`); });
  await page.goto(URL, { waitUntil: 'networkidle' });
  await waitFor(page, () => window.__game?.appPhase === 'menu');
  await page.waitForTimeout(450);
  const layoutConstants = loadLayoutConstants();

  const report = await page.evaluate(({ PLAY_BOUNDS, PED_ROUTE_PLAN }) => {
    const g = window.__game;
    const sim = g.sim;
    const DT = 1 / 60;
    const MAP_SEED = 0x571ee7;
    const RNG_SEED = 12321;
    // Pin the map + gameplay random streams so every probe in this flow runs on one reproducible city.
    sim.reset('race', 'playing', { mapSeed: MAP_SEED, rngSeed: RNG_SEED });
    const defs = g.debug.defs();
    const world = g.debug.world();
    const PED_IDS = Object.keys(defs).filter((id) => defs[id].kind === 'ped');
    const BUILDINGS = Object.keys(defs).filter((id) => ['house', 'building', 'tall'].includes(defs[id].kind));
    const BOUNDS = PLAY_BOUNDS;
    const pedRouteCounts = {};
    const pedMissingRoutes = [];
    for (const id of PED_IDS) {
      const rid = defs[id].routeId;
      if (!rid || !world.routes[rid]) pedMissingRoutes.push(id);
      if (rid) pedRouteCounts[rid] = (pedRouteCounts[rid] || 0) + 1;
    }
    const pedPlanCounts = {};
    let pedPlanTotal = 0;
    for (const plan of PED_ROUTE_PLAN) {
      pedPlanCounts[plan.routeId] = (pedPlanCounts[plan.routeId] || 0) + plan.count;
      pedPlanTotal += plan.count;
    }
    const pedRouteMismatches = [];
    for (const rid of new Set([...Object.keys(pedRouteCounts), ...Object.keys(pedPlanCounts)])) {
      if ((pedRouteCounts[rid] || 0) !== (pedPlanCounts[rid] || 0)) {
        pedRouteMismatches.push({ routeId: rid, actual: pedRouteCounts[rid] || 0, plan: pedPlanCounts[rid] || 0 });
      }
    }
    const pedCoverage = {
      total: PED_IDS.length,
      planTotal: pedPlanTotal,
      routeCounts: pedRouteCounts,
      planCounts: pedPlanCounts,
      missingRoutes: pedMissingRoutes,
      routeMismatches: pedRouteMismatches,
    };
    const TAU = Math.PI * 2;
    const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));
    const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
    const hole = (id) => sim.state.holes.find((h) => h.id === id);
    const dist = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
    const round = (v, n = 2) => +v.toFixed(n);
    const initialSpawns = sim.state.holes.map((h) => ({ id: h.id, x: h.x, z: h.z }));

    // Mirror the simulation's pedestrian obstacle field for collision assertions.
    const pedObs = [];
    for (const id of Object.keys(defs)) {
      const d = defs[id];
      if (d.routeId) continue;
      if (['house', 'building', 'tall'].includes(d.kind)) pedObs.push({ id, shape: 'aabb', hx: d.w / 2, hz: d.d / 2, r: 0 });
      else if (d.kind === 'landmark') pedObs.push({ id, shape: 'circle', hx: 0, hz: 0, r: d.variant === 'landmark_ferris' ? 3.5 : d.variant === 'landmark_cupcake' ? 3.2 : 2.95 });
      else if (d.kind === 'tree') pedObs.push({ id, shape: 'circle', hx: 0, hz: 0, r: 0.24 });
      else if (d.kind === 'car') pedObs.push({ id, shape: 'circle', hx: 0, hz: 0, r: d.solidR });
      else if (d.kind === 'cargo') pedObs.push({ id, shape: 'aabb', hx: d.w / 2, hz: d.d / 2, r: 0 });
      else if (d.kind === 'drop') pedObs.push({ id, shape: 'circle', hx: 0, hz: 0, r: 0.42 });
    }
    const pedClearance = (x, z, margin = 0.14) => {
      let min = Infinity;
      for (const ob of pedObs) {
        const os = sim.state.entities[ob.id];
        if (!os.active) continue;
        const dx = x - os.x;
        const dz = z - os.z;
        let c;
        if (ob.shape === 'aabb') {
          const qx = Math.abs(dx) - (ob.hx + margin);
          const qz = Math.abs(dz) - (ob.hz + margin);
          c = qx < 0 && qz < 0 ? Math.max(qx, qz) : Math.hypot(Math.max(qx, 0), Math.max(qz, 0));
        } else {
          c = Math.hypot(dx, dz) - (ob.r + margin);
        }
        if (c < min) min = c;
      }
      return min;
    };
    const setupControlled = () => {
      sim.reset('race', 'playing', { mapSeed: MAP_SEED, rngSeed: RNG_SEED });
      for (const h of sim.state.holes) {
        h.vx = 0; h.vz = 0; h.alive = false; h.respawnAt = 999; h.ai = undefined;
      }
      return hole('player');
    };
    const samples = [0.5, 1];
    const out = {};

    // ---- A. natural live opening & calm controlled walking ------------------
    // A. natural live opening (fixed seed, live holes) & calm controlled walking
    let liveModes = {};
    for (let i = 0; i < 30; i++) sim.step(DT, {});
    for (const id of PED_IDS) {
      const m = sim.state.entities[id].pedMode || 'walk';
      liveModes[m] = (liveModes[m] || 0) + 1;
    }
    const livePanic = PED_IDS.length - (liveModes.walk || 0);
    out.opening = { liveModes, livePanic };

    let p = setupControlled();
    Object.assign(p, { alive: true, x: 0, z: 0, r: 0.92, respawnAt: 0, shieldUntil: 0, vx: 0, vz: 0 });
    const startPos = {};
    const peds = PED_IDS.map((id) => {
      const st = sim.state.entities[id];
      startPos[id] = { x: st.x, z: st.z };
      return { id, st, def: defs[id], len: 0, prev: { x: st.x, z: st.z }, minClear: Infinity, modes: new Set(), maxStep: 0 };
    });
    let walkBad = 0;
    for (let i = 0; i < 120; i++) {
      sim.step(DT, {});
      for (const rec of peds) {
        const st = rec.st;
        const step = Math.hypot(st.x - rec.prev.x, st.z - rec.prev.z);
        rec.len += step;
        rec.maxStep = Math.max(rec.maxStep, step);
        rec.modes.add(st.pedMode);
        const c = pedClearance(st.x, st.z);
        if (c < rec.minClear) rec.minClear = c;
        rec.prev = { x: st.x, z: st.z };
        if (st.pedMode !== 'walk') walkBad += 1;
      }
    }
    out.pedCoverage = pedCoverage;
    out.calmWalk = {
      pedCount: peds.length,
      walkBad,
      moved: peds.map((r) => ({ id: r.id, len: round(r.len), speed: r.def.speed, minClear: round(r.minClear, 3), maxStep: round(r.maxStep, 3) })),
    };

    // ---- B. local panic: only nearby peds react -----------------------------
    p = setupControlled();
    Object.assign(p, { alive: true, x: 0, z: 0, r: 0.92, respawnAt: 0, shieldUntil: 0, vx: 0, vz: 0 });
    for (let i = 0; i < 30; i++) sim.step(DT, {});
    const target0 = sim.state.entities.ped_001;
    const px0 = target0.x + 1.6;
    const pz0 = target0.z + 0.1;
    Object.assign(p, { x: px0, z: pz0 });
    const beforeDist = {};
    for (const id of PED_IDS) beforeDist[id] = Math.hypot(sim.state.entities[id].x - px0, sim.state.entities[id].z - pz0);
    sim.step(DT, {});
    const targetModeAtTrigger = target0.pedMode;
    const panicNow = PED_IDS.filter((id) => sim.state.entities[id].pedMode !== 'walk');
    const farIds = PED_IDS.filter((id) => beforeDist[id] > 6.2);
    const farEverPanic = [];
    const farModes = {};
    for (const id of farIds) farModes[id] = new Set([sim.state.entities[id].pedMode]);
    for (let i = 0; i < 60; i++) {
      sim.step(DT, {});
      for (const id of farIds) farModes[id].add(sim.state.entities[id].pedMode);
    }
    for (const id of farIds) if ([...farModes[id]].some((m) => m !== 'walk')) farEverPanic.push(id);
    out.localPanic = {
      totalPeds: PED_IDS.length,
      panicNow,
      panicDistances: panicNow.map((id) => round(beforeDist[id])),
      targetMode: targetModeAtTrigger,
      farCount: farIds.length,
      farEverPanic,
    };

    // ---- C. reaction delay differences, body turn, sprint speed ------------
    const reactions = [];
    for (const testId of ['ped_001', 'ped_003', 'ped_005', 'ped_008']) {
      p = setupControlled();
      for (let i = 0; i < 30; i++) sim.step(DT, {});
      const st = sim.state.entities[testId];
      const sp0 = Math.hypot(st.vx || 0, st.vz || 0) || 1;
      const hx = (st.vx || 0) / sp0;
      const hz = (st.vz || 0) / sp0;
      // Stand behind and slightly to one side so the body has to turn around.
      const px = st.x - hx * 1.85 - hz * 0.35;
      const pz = st.z - hz * 1.85 + hx * 0.35;
      Object.assign(p, { alive: true, x: px, z: pz, r: 0.92, respawnAt: 0, shieldUntil: 0, vx: 0, vz: 0 });
      const reactPos = { x: st.x, z: st.z };
      const yawToThreat = () => Math.atan2(p.x - st.x, p.z - st.z);
      const diff0 = Math.abs(wrap(yawToThreat() - st.rotY));
      let reactTicks = 0;
      let reactMoved = 0;
      let reactMaxTurnStep = 0;
      let prevRot = st.rotY;
      let diffAtReactEnd = diff0;
      let modeAtStart = st.pedMode;
      // first episode: react ticks
      for (let i = 0; i < 60; i++) {
        sim.step(DT, {});
        if (st.pedMode !== 'react') break;
        reactTicks += 1;
        reactMoved = Math.max(reactMoved, Math.hypot(st.x - reactPos.x, st.z - reactPos.z));
        const stepTurn = Math.abs(wrap(st.rotY - prevRot));
        reactMaxTurnStep = Math.max(reactMaxTurnStep, stepTurn);
        prevRot = st.rotY;
        diffAtReactEnd = Math.abs(wrap(yawToThreat() - st.rotY));
      }
      // first flee window
      let fleeTicks = 0;
      let fleeSpeedMax = 0;
      let fleeMaxStep = 0;
      let fleeMinClear = Infinity;
      let prev = { x: st.x, z: st.z };
      let fleeModeAtStart = st.pedMode;
      for (let i = 0; i < 75 && st.pedMode === 'flee'; i++) {
        sim.step(DT, {});
        fleeTicks += 1;
        fleeSpeedMax = Math.max(fleeSpeedMax, Math.hypot(st.vx || 0, st.vz || 0));
        fleeMaxStep = Math.max(fleeMaxStep, Math.hypot(st.x - prev.x, st.z - prev.z));
        fleeMinClear = Math.min(fleeMinClear, pedClearance(st.x, st.z));
        prev = { x: st.x, z: st.z };
      }
      reactions.push({
        id: testId,
        modeAtStart,
        reactTicks,
        reactDur: round(reactTicks * DT, 3),
        reactMoved: round(reactMoved, 4),
        diff0: round(diff0, 2),
        diffAtReactEnd: round(diffAtReactEnd, 2),
        turnReduction: round(diff0 - diffAtReactEnd, 2),
        reactMaxTurnStep: round(reactMaxTurnStep, 3),
        fleeModeAtStart,
        fleeTicks,
        fleeSpeedMax: round(fleeSpeedMax, 2),
        fleeMaxStep: round(fleeMaxStep, 3),
        fleeMinClear: round(fleeMinClear, 2),
        endDist: round(Math.hypot(st.x - p.x, st.z - p.z), 2),
        startDist: round(Math.hypot(reactPos.x - p.x, reactPos.z - p.z), 2),
      });
    }
    out.reactions = reactions;

    // ---- D. chasing on foot at the opening still catches a pedestrian ------
    p = setupControlled();
    for (let i = 0; i < 30; i++) sim.step(DT, {});
    const prey = sim.state.entities.ped_001;
    const preySp = Math.hypot(prey.vx || 0, prey.vz || 0) || 1;
    const preyHx = (prey.vx || 0) / preySp;
    const preyHz = (prey.vz || 0) / preySp;
    Object.assign(p, { alive: true, x: prey.x - preyHx * 3.0, z: prey.z - preyHz * 3.0, r: 0.92, respawnAt: 0, shieldUntil: 0, vx: 0, vz: 0, combo: 0, comboUntil: 0 });
    let caughtTick = -1;
    const chaseModes = new Set();
    for (let i = 0; i < 180 && caughtTick < 0; i++) {
      if (prey.active) chaseModes.add(prey.pedMode);
      const dx = prey.x - p.x;
      const dz = prey.z - p.z;
      const dl = Math.hypot(dx, dz) || 1;
      const evs = sim.step(DT, { player: { seq: i + 1, moveX: dx / dl, moveZ: dz / dl } });
      for (const e of evs) if (e.type === 'eat' && e.holeId === 'player' && e.entityId === 'ped_001') caughtTick = i;
    }
    out.openingChase = { caughtTick, caughtSeconds: caughtTick < 0 ? -1 : round((caughtTick + 1) * DT, 2), chaseModes: [...chaseModes], preyActive: prey.active, playerPos: { x: round(p.x), z: round(p.z) } };

    // ---- E. flanked by two frozen holes: stable escape, no dithering --------
    p = setupControlled();
    for (let i = 0; i < 30; i++) sim.step(DT, {});
    const flankSt = sim.state.entities.ped_006;
    const ftx = flankSt.x;
    const ftz = flankSt.z;
    Object.assign(hole('ai_pink'), { alive: true, ai: undefined, x: ftx - 2.5, z: ftz, r: 1.0, respawnAt: 0, shieldUntil: 0, vx: 0, vz: 0 });
    Object.assign(hole('ai_mint'), { alive: true, ai: undefined, x: ftx + 2.5, z: ftz, r: 1.0, respawnAt: 0, shieldUntil: 0, vx: 0, vz: 0 });
    let flankFleeDir = null;
    let flankFlips = 0;
    let flankFleeTicks = 0;
    let flankReactTicks = 0;
    let flankMaxStep = 0;
    let flankMaxSpeed = 0;
    let flankClear = Infinity;
    let flankPrev = { x: flankSt.x, z: flankSt.z };
    const flankModes = [];
    for (let i = 0; i < 150; i++) {
      sim.step(DT, {});
      const mode = flankSt.pedMode;
      if (flankModes[flankModes.length - 1] !== mode) flankModes.push(mode);
      const step = Math.hypot(flankSt.x - flankPrev.x, flankSt.z - flankPrev.z);
      flankMaxStep = Math.max(flankMaxStep, step);
      flankClear = Math.min(flankClear, pedClearance(flankSt.x, flankSt.z));
      if (mode === 'react') flankReactTicks += 1;
      if (mode === 'flee') {
        flankFleeTicks += 1;
        const sp = Math.hypot(flankSt.vx || 0, flankSt.vz || 0);
        flankMaxSpeed = Math.max(flankMaxSpeed, sp);
        if (sp > 0.5) {
          const ux = (flankSt.vx || 0) / sp;
          const uz = (flankSt.vz || 0) / sp;
          if (!flankFleeDir) flankFleeDir = { x: ux, z: uz };
          else if (ux * flankFleeDir.x + uz * flankFleeDir.z < 0) flankFlips += 1;
        }
      }
      flankPrev = { x: flankSt.x, z: flankSt.z };
    }
    out.flank = {
      start: { x: round(ftx), z: round(ftz) },
      flankModes,
      flankReactTicks,
      flankFleeTicks,
      flankFlips,
      flankMaxSpeed: round(flankMaxSpeed, 2),
      flankMaxStep: round(flankMaxStep, 3),
      flankMinClear: round(flankClear, 2),
      endMode: flankSt.pedMode,
      end: { x: round(flankSt.x), z: round(flankSt.z) },
    };

    // ---- F. panic pushed straight into a building: no clipping, smooth return --
    p = setupControlled();
    for (let i = 0; i < 30; i++) sim.step(DT, {});
    let bestPair = null;
    for (const id of PED_IDS) {
      const st = sim.state.entities[id];
      for (const bid of BUILDINGS) {
        const b = defs[bid];
        const nx = Math.max(b.x - b.w / 2, Math.min(st.x, b.x + b.w / 2));
        const nz = Math.max(b.z - b.d / 2, Math.min(st.z, b.z + b.d / 2));
        const gap = Math.hypot(st.x - nx, st.z - nz);
        if (gap > 0.7 && gap < 2.0 && (!bestPair || gap < bestPair.gap)) bestPair = { id, bid, gap };
      }
    }
    const obsSt = sim.state.entities[bestPair.id];
    const nearB = defs[bestPair.bid];
    const toBx = nearB.x - obsSt.x;
    const toBz = nearB.z - obsSt.z;
    const toBl = Math.hypot(toBx, toBz) || 1;
    Object.assign(p, { alive: true, x: obsSt.x - (toBx / toBl) * 2.2, z: obsSt.z - (toBz / toBl) * 2.2, r: 0.92, respawnAt: 0, shieldUntil: 0, vx: 0, vz: 0 });
    let obsReact = 0, obsFlee = 0, obsCalm = 0, obsWalk = 0;
    let obsMaxStep = 0, obsMinClear = Infinity, obsMaxTurn = 0, obsPath = 0;
    let obsPrev = { x: obsSt.x, z: obsSt.z, rot: obsSt.rotY };
    let obsThreatAt = 180;
    let obsReturnedAt = -1;
    let obsHadFled = false;
    let obsEndMode = '';
    for (let i = 0; i < 1100; i++) {
      if (i === obsThreatAt) Object.assign(p, { x: -20, z: 26 });
      sim.step(DT, {});
      const m = obsSt.pedMode;
      if (m === 'react') obsReact += 1;
      else if (m === 'flee') { obsFlee += 1; obsHadFled = true; }
      else if (m === 'calm') obsCalm += 1;
      else if (m === 'walk') {
        obsWalk += 1;
        if (obsHadFled && obsReturnedAt < 0 && i > obsThreatAt) { obsReturnedAt = i; obsEndMode = 'walk'; break; }
      }
      const step = Math.hypot(obsSt.x - obsPrev.x, obsSt.z - obsPrev.z);
      obsPath += step;
      obsMaxStep = Math.max(obsMaxStep, step);
      obsMaxTurn = Math.max(obsMaxTurn, Math.abs(wrap(obsSt.rotY - obsPrev.rot)));
      obsMinClear = Math.min(obsMinClear, pedClearance(obsSt.x, obsSt.z));
      obsPrev = { x: obsSt.x, z: obsSt.z, rot: obsSt.rotY };
    }
    out.buildingAvoid = {
      pedId: bestPair.id,
      buildingId: bestPair.bid,
      initialGap: round(bestPair.gap),
      reactTicks: obsReact, fleeTicks: obsFlee, calmTicks: obsCalm, walkTicks: obsWalk,
      returnedAtTick: obsReturnedAt,
      returnedAfterThreatGoneSec: obsReturnedAt < 0 ? -1 : round((obsReturnedAt - obsThreatAt) * DT, 2),
      path: round(obsPath, 1),
      maxStep: round(obsMaxStep, 3),
      maxTurnStep: round(obsMaxTurn, 3),
      minClearance: round(obsMinClear, 2),
      endMode: obsEndMode,
    };

    // ---- G. map-edge / corner flee ------------------------------------------
    p = setupControlled();
    for (let i = 0; i < 30; i++) sim.step(DT, {});
    let edgeId = null;
    let edgeDist = Infinity;
    for (const id of PED_IDS) {
      const st = sim.state.entities[id];
      const dz = Math.min(st.z - BOUNDS.minZ, BOUNDS.maxZ - st.z);
      if (dz < edgeDist) { edgeDist = dz; edgeId = id; }
    }
    const edgeSt = sim.state.entities[edgeId];
    const zSign = edgeSt.z > 0 ? 1 : -1; // away from a threat placed on the interior side points toward the nearest z bound
    Object.assign(p, { alive: true, x: edgeSt.x, z: edgeSt.z - zSign * 1.8, r: 0.92, respawnAt: 0, shieldUntil: 0, vx: 0, vz: 0 });
    let edgeMaxStep = 0, edgeMinClear = Infinity, edgeMaxOut = 0, edgePath = 0, edgeFlee = 0, edgeFreeTicks = 0, edgeReact = 0, edgeCalm = 0, edgeWalk = 0, edgeReturnedAt = -1, edgeRetMode = '';
    let edgeHadFled = false;
    let edgePrev = { x: edgeSt.x, z: edgeSt.z };
    for (let i = 0; i < 900; i++) {
      if (i === 100) p.alive = false; // threat disappears after 1.67s
      sim.step(DT, {});
      const m = edgeSt.pedMode;
      if (m === 'react') edgeReact += 1;
      else if (m === 'flee') { edgeFlee += 1; edgeHadFled = true; }
      else if (m === 'calm') edgeCalm += 1;
      else if (m === 'walk') {
        edgeWalk += 1;
        if (edgeHadFled && edgeReturnedAt < 0) { edgeReturnedAt = i; edgeRetMode = m; break; }
      }
      const step = Math.hypot(edgeSt.x - edgePrev.x, edgeSt.z - edgePrev.z);
      edgePath += step;
      edgeMaxStep = Math.max(edgeMaxStep, step);
      edgeMinClear = Math.min(edgeMinClear, pedClearance(edgeSt.x, edgeSt.z));
      edgeMaxOut = Math.max(edgeMaxOut, BOUNDS.minX - edgeSt.x, edgeSt.x - BOUNDS.maxX, BOUNDS.minZ - edgeSt.z, edgeSt.z - BOUNDS.maxZ);
      if (m === 'flee' && step > 1.2 * DT) edgeFreeTicks += 1;
      edgePrev = { x: edgeSt.x, z: edgeSt.z };
    }
    out.edgeFlee = {
      pedId: edgeId,
      initialBoundaryGap: round(edgeDist),
      start: { x: round(edgeSt.x), z: round(edgeSt.z) },
      reactTicks: edgeReact, fleeTicks: edgeFlee, calmTicks: edgeCalm, walkTicks: edgeWalk, returnedAtTick: edgeReturnedAt,
      returnedAfterThreatGoneSec: edgeReturnedAt < 0 ? -1 : round((edgeReturnedAt - 100) * DT, 2),
      path: round(edgePath, 1),
      fleeMovingTicks: edgeFreeTicks,
      maxStep: round(edgeMaxStep, 3),
      minClearance: round(edgeMinClear, 2),
      maxOutOfBounds: round(edgeMaxOut, 3),
      endMode: edgeRetMode,
    };

    // ---- H. long natural walk: all peds, truck detour, no clipping / stalling --
    p = setupControlled();
    p.alive = false;
    const truckOb = pedObs.find((o) => o.id === 'truck_01');
    const truckDef = defs.truck_01;
    const natural = PED_IDS.map((id) => {
      const st = sim.state.entities[id];
      return { id, st, def: defs[id], start: { x: st.x, z: st.z }, prev: { x: st.x, z: st.z }, path: 0, maxStep: 0, minClear: Infinity, modes: new Set(), minTruck: Infinity };
    });
    let natModesBad = 0, natClearBad = 0, natMaxTurn = 0;
    for (let i = 0; i < 25 * 60; i++) {
      sim.step(DT, {});
      for (const rec of natural) {
        const st = rec.st;
        const step = Math.hypot(st.x - rec.prev.x, st.z - rec.prev.z);
        rec.path += step;
        rec.maxStep = Math.max(rec.maxStep, step);
        rec.modes.add(st.pedMode);
        if (st.pedMode !== 'walk') natModesBad += 1;
        const c = pedClearance(st.x, st.z);
        rec.minClear = Math.min(rec.minClear, c);
        if (c < 0) natClearBad += 1;
        if (rec.def.routeId === 'ped_loop_boardwalk') {
          rec.minTruck = Math.min(rec.minTruck, Math.hypot(st.x - truckDef.x, st.z - truckDef.z));
        }
        rec.prev = { x: st.x, z: st.z };
      }
    }
    out.natural25 = {
      count: natural.length,
      modesBad: natModesBad,
      clearanceBad: natClearBad,
      slowestRatio: round(Math.min(...natural.map((r) => r.path / (r.def.speed * 25))), 3),
      maxStep: round(Math.max(...natural.map((r) => r.maxStep)), 3),
      minClearance: round(Math.min(...natural.map((r) => r.minClear)), 2),
      boardwalkExpected: pedRouteCounts.ped_loop_boardwalk || 0,
      boardwalk: natural.filter((r) => r.def.routeId === 'ped_loop_boardwalk').map((r) => ({ id: r.id, path: round(r.path, 1), speed: r.def.speed, minTruckDist: round(r.minTruck), minClear: round(r.minClear, 2), maxStep: round(r.maxStep, 3) })),
      truckSolidR: truckDef.solidR,
    };

    // Deterministic boardwalk truck detour: start a real boardwalk pedestrian just before the
    // parked truck on its actual route and confirm it walks past with clearance and no clipping.
    p = setupControlled();
    p.alive = false;
    const bwRouteId = 'ped_loop_boardwalk';
    const bwProbeIds = PED_IDS.filter((id) => defs[id].routeId === bwRouteId);
    let truckProbe = null;
    if (bwProbeIds.length > 0 && world.routes[bwRouteId]) {
      const sT = sim.state;
      const probePedId = bwProbeIds[0];
      for (const [eid, st] of Object.entries(sT.entities)) {
        if (eid === probePedId || eid === 'truck_01') { st.active = true; st.respawnAt = 0; st.grabbed = false; }
        else { st.active = false; st.respawnAt = 999; }
      }
      for (const pad of Object.values(sT.pickups)) pad.active = false;
      const probePedSt = sT.entities[probePedId];
      const probeTruck = sT.entities.truck_01;
      const route = world.routes[bwRouteId];
      const pts = route.points;
      const segs = [];
      let total = 0;
      const segCount = route.closed ? pts.length : pts.length - 1;
      for (let i = 0; i < segCount; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % pts.length];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        segs.push({ a, b, len, start: total });
        total += len;
      }
      const sampleAt = (d) => {
        let dd = ((d % total) + total) % total;
        for (const sg of segs) {
          if (dd <= sg.len + 1e-9) {
            const t = sg.len > 1e-9 ? dd / sg.len : 0;
            return {
              x: sg.a[0] + (sg.b[0] - sg.a[0]) * t,
              z: sg.a[1] + (sg.b[1] - sg.a[1]) * t,
              dx: (sg.b[0] - sg.a[0]) / (sg.len || 1),
              dz: (sg.b[1] - sg.a[1]) / (sg.len || 1),
            };
          }
          dd -= sg.len;
        }
        return { x: pts[0][0], z: pts[0][1], dx: 1, dz: 0 };
      };
      let bestD = 0;
      let bestDist = Infinity;
      for (let d = 0; d < total; d += 0.05) {
        const q = sampleAt(d);
        const dd = Math.hypot(q.x - probeTruck.x, q.z - probeTruck.z);
        if (dd < bestDist) { bestDist = dd; bestD = d; }
      }
      const startD = (bestD - 3 + total) % total;
      const pose = sampleAt(startD);
      const walkSpeed = defs[probePedId].speed ?? 1.3;
      probePedSt.active = true;
      probePedSt.pedMode = 'walk';
      probePedSt.reactUntil = 0;
      probePedSt.alertX = undefined;
      probePedSt.alertZ = undefined;
      probePedSt.threatHoleId = null;
      probePedSt.grabbed = false;
      probePedSt.x = pose.x;
      probePedSt.z = pose.z;
      probePedSt.rotY = Math.atan2(pose.dx, pose.dz);
      probePedSt.dist = startD;
      probePedSt.vx = pose.dx * walkSpeed;
      probePedSt.vz = pose.dz * walkSpeed;
      probePedSt.fleeDirX = pose.dx;
      probePedSt.fleeDirZ = pose.dz;
      probePedSt.avoidSide = (parseInt(probePedId.replace(/\D+/g, ''), 10) % 2 === 0) ? 1 : -1;
      let probePath = 0;
      let probeMaxStep = 0;
      let probeMinClear = Infinity;
      let probeMinTruck = Infinity;
      let probePrev = { x: probePedSt.x, z: probePedSt.z };
      for (let i = 0; i < 360; i++) {
        sim.step(DT, {});
        const step = Math.hypot(probePedSt.x - probePrev.x, probePedSt.z - probePrev.z);
        probePath += step;
        probeMaxStep = Math.max(probeMaxStep, step);
        probeMinClear = Math.min(probeMinClear, pedClearance(probePedSt.x, probePedSt.z));
        probeMinTruck = Math.min(probeMinTruck, Math.hypot(probePedSt.x - probeTruck.x, probePedSt.z - probeTruck.z));
        probePrev = { x: probePedSt.x, z: probePedSt.z };
      }
      truckProbe = {
        id: probePedId, path: round(probePath, 1), maxStep: round(probeMaxStep, 3),
        minClear: round(probeMinClear, 3), minTruckDist: round(probeMinTruck, 2),
        start: { x: round(pose.x, 2), z: round(pose.z, 2) }, mode: probePedSt.pedMode,
      };
    }
    out.truckProbe = truckProbe;

    // ---- I. magnet pull, release without teleport, death while grabbing -----
    p = setupControlled();
    for (let i = 0; i < 30; i++) sim.step(DT, {});
    const mSt = sim.state.entities.ped_007;
    const mStart = { x: mSt.x, z: mSt.z };
    Object.assign(p, { alive: true, x: mSt.x + 4, z: mSt.z, r: 0.92, respawnAt: 0, shieldUntil: 0, vx: 0, vz: 0, magnetUntil: sim.state.now + 0.08 });
    const magnetTrace = [];
    let magnetGrabs = 0;
    let magnetPullMaxStep = 0;
    let magnetPrev = { x: mSt.x, z: mSt.z };
    let releaseStep = -1;
    let releaseMode = '';
    let wasGrabbed = false;
    let postReleaseMaxStep = 0;
    let postReleaseMinClear = Infinity;
    let postReleasePath = 0;
    let magnetEndMode = '';
    for (let i = 0; i < 420; i++) {
      sim.step(DT, {});
      if (i === 6) Object.assign(p, { x: 60, z: 40, alive: false, magnetUntil: 0 });
      const step = Math.hypot(mSt.x - magnetPrev.x, mSt.z - magnetPrev.z);
      if (mSt.grabbed) {
        magnetGrabs += 1;
        magnetPullMaxStep = Math.max(magnetPullMaxStep, step);
        wasGrabbed = true;
      } else {
        if (wasGrabbed && releaseStep < 0) {
          releaseStep = step;
          releaseMode = mSt.pedMode;
        } else if (wasGrabbed) {
          postReleaseMaxStep = Math.max(postReleaseMaxStep, step);
          postReleasePath += step;
        }
        postReleaseMinClear = Math.min(postReleaseMinClear, pedClearance(mSt.x, mSt.z));
        if (mSt.pedMode === 'walk') { magnetEndMode = 'walk'; }
      }
      magnetPrev = { x: mSt.x, z: mSt.z };
      if (i < 12 || i % 60 === 0) magnetTrace.push({ i, mode: mSt.pedMode, grabbed: mSt.grabbed, x: round(mSt.x), z: round(mSt.z) });
    }
    out.magnet = {
      start: { x: round(mStart.x), z: round(mStart.z) },
      grabs: magnetGrabs,
      pullMaxStep: round(magnetPullMaxStep, 3),
      releaseStep: round(releaseStep, 3),
      releaseMode,
      postReleaseMaxStep: round(postReleaseMaxStep, 3),
      postReleaseMinClear: round(postReleaseMinClear, 2),
      postReleasePath: round(postReleasePath, 1),
      endMode: magnetEndMode,
      trace: magnetTrace,
    };

    // magnet holder dies while ped is grabbed
    p = setupControlled();
    for (let i = 0; i < 30; i++) sim.step(DT, {});
    const dSt = sim.state.entities.ped_009;
    Object.assign(p, { alive: true, x: dSt.x + 4, z: dSt.z, r: 0.92, respawnAt: 0, shieldUntil: 0, vx: 0, vz: 0, magnetUntil: sim.state.now + 2 });
    let grabbedTicks = 0;
    let released = false;
    for (let i = 0; i < 20; i++) {
      sim.step(DT, {});
      if (i === 3) p.alive = false;
      if (dSt.grabbed) grabbedTicks += 1;
      else if (grabbedTicks > 0 && !dSt.grabbed) released = true;
    }
    out.magnetDeath = { grabbedTicks, released, grabbedAfter: dSt.grabbed, mode: dSt.pedMode, finite: [dSt.x, dSt.z, dSt.vx, dSt.vz].every(Number.isFinite) };

    // ---- J. pedestrian respawn resets all transient state --------------------
    p = setupControlled();
    for (let i = 0; i < 20; i++) sim.step(DT, {});
    const rId = 'ped_011';
    const rSt = sim.state.entities[rId];
    const rDef = defs[rId];
    Object.assign(p, { alive: true, x: rSt.x + 0.15, z: rSt.z, r: 1.5, respawnAt: 0, shieldUntil: 0, vx: 0, vz: 0, magnetUntil: 0, combo: 0, comboUntil: 0 });
    rSt.pedMode = 'flee'; rSt.vx = 2; rSt.vz = 2; rSt.grabbed = false; rSt.avoidSide = -1;
    let eatenAt = -1, respawnAt = -1;
    let rRes = null;
    for (let i = 0; i < 620; i++) {
      if (i === 1) Object.assign(p, { x: 60, z: 40 });
      const evs = sim.step(DT, {});
      for (const e of evs) if (e.type === 'eat' && e.entityId === rId) eatenAt = sim.state.now;
      if (eatenAt >= 0 && rSt.active && respawnAt < 0) {
        respawnAt = sim.state.now;
        rRes = { x: round(rSt.x), z: round(rSt.z), mode: rSt.pedMode, vx: round(rSt.vx || 0, 2), vz: round(rSt.vz || 0, 2), grabbed: rSt.grabbed, dist: round(rSt.dist || 0), alert: rSt.alertX ?? null, reactUntil: rSt.reactUntil || 0, active: rSt.active, avoidSide: rSt.avoidSide };
        break;
      }
    }
    const rStart = Math.hypot(rSt.x - rSt.x, rSt.z - rSt.z);
    // walk one more second after respawn to confirm normal stroll resumes
    let postRespawnOk = false;
    if (rRes) {
      const sx = rSt.x, sz = rSt.z;
      for (let i = 0; i < 60; i++) sim.step(DT, {});
      postRespawnOk = rSt.active && rSt.pedMode === 'walk' && Math.hypot(rSt.x - sx, rSt.z - sz) > 0.8;
    }
    out.respawn = { eatenAt: round(eatenAt), respawnAt: round(respawnAt), delay: round(respawnAt - eatenAt), respawn: rRes, startDist: round(rDef.startDist || 0), walkSpeed: round(rDef.speed || 0), postRespawnOk, start: { x: round(rSt.x), z: round(rSt.z) } };
    out.respawn = { ...out.respawn, start: undefined, rStart };

    // ---- K. parked cars: layout invariants, safety clearances, edibility -----
    const PIDS = world.parkedIds;
    const parkedDefs = PIDS.map((id) => defs[id]);
    const tau = TAU;
    const isAxisAligned = (r) => Math.abs(Math.sin(2 * r)) < 1e-6;
    const normRot = (r) => ((r % tau) + tau) % tau;
    const bodyHalf = (d) => {
      const isVan = d.variant === 'parked_van';
      return { len: isVan ? 1.28 : 1.12, wid: isVan ? 0.61 : 0.56 };
    };
    const parkedRects = parkedDefs.map((d) => {
      const hb = bodyHalf(d);
      const alongZ = Math.abs(Math.sin(d.rotY)) < 0.5;
      const x0 = d.x - (alongZ ? hb.wid : hb.len);
      const x1 = d.x + (alongZ ? hb.wid : hb.len);
      const z0 = d.z - (alongZ ? hb.len : hb.wid);
      const z1 = d.z + (alongZ ? hb.len : hb.wid);
      return { id: d.id, x0, x1, z0, z1, x: d.x, z: d.z, def: d };
    });
    const rectOverlap = (a, b, eps = 1e-6) => a.x0 < b.x1 - eps && a.x1 > b.x0 + eps && a.z0 < b.z1 - eps && a.z1 > b.z0 + eps;
    const expand = (r, m) => ({ x0: r.x0 - m, x1: r.x1 + m, z0: r.z0 - m, z1: r.z1 + m });
    // moving-lane corridors sampled from route definitions
    const movingDefs = Object.keys(defs).filter((id) => defs[id].kind === 'car' && defs[id].routeId);
    const laneSamples = [];
    for (const id of movingDefs) {
      const d = defs[id];
      const route = world.routes[d.routeId];
      const half = d.variant === 'van' ? 0.63 : 0.58;
      for (let i = 0; i < route.points.length; i++) {
        const a = route.points[i], b = route.points[(i + 1) % route.points.length];
        const n = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.25);
        for (let k = 0; k <= n; k++) {
          laneSamples.push({ car: id, x: a[0] + (b[0] - a[0]) * k / n, z: a[1] + (b[1] - a[1]) * k / n, half });
        }
      }
    }
    const pointRectDist = (x, z, r) => {
      const dx = Math.max(r.x0 - x, 0, x - r.x1);
      const dz = Math.max(r.z0 - z, 0, z - r.z1);
      return Math.hypot(dx, dz);
    };
    const segmentHitsRect = (ax, az, bx, bz, r, step = 0.2) => {
      const len = Math.hypot(bx - ax, bz - az);
      const n = Math.max(1, Math.ceil(len / step));
      for (let k = 0; k <= n; k++) {
        const t = k / n;
        const x = ax + (bx - ax) * t;
        const z = az + (bz - az) * t;
        if (x > r.x0 && x < r.x1 && z > r.z0 && z < r.z1) return true;
      }
      return false;
    };
    // zebra / stop-line zones taken from the road markings in the city renderer
    const crosswalkRects = [];
    for (const cx of [-41.8, -30.2, -5.8, 5.8, 30.2, 41.8]) crosswalkRects.push({ x0: cx - 1.25, x1: cx + 1.25, z0: -3.8, z1: 3.8 });
    for (const zc of [-26, 26]) for (const cx of [-5.8, 5.8]) crosswalkRects.push({ x0: cx - 1.225, x1: cx + 1.225, z0: zc - 2.9, z1: zc + 2.9 });
    for (const zc of [-5.4, 5.4]) for (const cx of [-36, 0, 36]) crosswalkRects.push({ x0: cx - 3.5, x1: cx + 3.5, z0: zc - 1.65, z1: zc + 1.65 });
    for (const zc of [-31.4, -20.6, 20.6, 31.4]) crosswalkRects.push({ x0: -4.4, x1: 4.4, z0: zc - 1.65, z1: zc + 1.65 });
    const stopRects = [];
    // Actual stop-line paint geometry (plus 5–8cm safety tolerance): 0.32m bars.
    for (const x of [-41, -30, -7, 7, 30, 41]) for (const z of [-2, 2]) stopRects.push({ x0: x - 0.22, x1: x + 0.22, z0: z - 1.7, z1: z + 1.7 });
    for (const cx of [-36, 0, 36]) for (const z of [-31.1, -20.4, -7, 7, 20.4, 31.1]) for (const s of [-1, 1]) stopRects.push({ x0: cx + s * 1.95 - 1.62, x1: cx + s * 1.95 + 1.62, z0: z - 0.22, z1: z + 0.22 });
    // road intersections
    const interRects = [];
    for (const hz of [[-4, 4], [-29, -23], [23, 29]]) for (const vx of [[-39.25, -32.75], [-4, 4], [32.75, 39.25]]) interRects.push({ x0: vx[0], x1: vx[1], z0: hz[0], z1: hz[1] });
    const pedRoutes = [...new Set(PED_IDS.map((id) => defs[id].routeId))];
    const goldDefs = Object.keys(defs).filter((id) => defs[id].kind === 'gold').map((id) => defs[id]);
    const pickupPads = world.pickups;

    const parkedReport = [];
    for (let i = 0; i < parkedDefs.length; i++) {
      const d = parkedDefs[i];
      const rect = parkedRects[i];
      const hb = bodyHalf(d);
      const issues = [];
      if (d.kind !== 'car' || d.routeId) issues.push('not a static car');
      if (!isAxisAligned(d.rotY)) issues.push('rotY not aligned to road axis');
      if (d.variant === 'parked_sedan' || d.variant === 'parked_van' || d.variant === 'parked_taxi') { /* known variants */ } else issues.push('unknown variant');
      // road surface (not inside any block)
      for (const b of world.blocks) {
        if (rectOverlap(rect, { x0: b.x0, x1: b.x1, z0: b.z0, z1: b.z1 }, -0.02)) issues.push(`inside block ${b.id}`);
      }
      // moving lane corridors (oriented footprint vs sampled lane points)
      let minLaneClr = Infinity;
      const sin = Math.sin(d.rotY);
      const cos = Math.cos(d.rotY);
      for (const s of laneSamples) {
        const dx = s.x - d.x;
        const dz = s.z - d.z;
        const lx = dx * cos - dz * sin;
        const lz = dx * sin + dz * cos;
        const qx = Math.abs(lx) - hb.wid;
        const qz = Math.abs(lz) - hb.len;
        const gap = qx < 0 && qz < 0 ? Math.max(qx, qz) : Math.hypot(Math.max(qx, 0), Math.max(qz, 0));
        minLaneClr = Math.min(minLaneClr, gap - s.half);
      }
      if (minLaneClr < 0.02) issues.push(`too close to moving lane (${round(minLaneClr, 2)})`);
      // intersections, zebra crossings, stop lines
      const rr = expand(rect, 0.15);
      for (const z of interRects) if (rectOverlap(rr, z)) issues.push('overlaps intersection');
      for (const z of crosswalkRects) if (rectOverlap(rr, z)) issues.push('overlaps crosswalk');
      for (const z of stopRects) if (rectOverlap(rr, z)) issues.push('overlaps stop line');
      // pickups, gold crates, initial spawns
      let minPad = Infinity;
      for (const pad of pickupPads) minPad = Math.min(minPad, pointRectDist(pad.x, pad.z, rect));
      if (minPad < 0.82 + 0.25) issues.push(`too close to pickup pad (${round(minPad, 2)})`);
      let minGold = Infinity;
      for (const gd of goldDefs) minGold = Math.min(minGold, pointRectDist(gd.x, gd.z, rect));
      if (minGold < 0.75) issues.push(`too close to gold drop (${round(minGold, 2)})`);
      let minSpawn = Infinity;
      for (const sp of initialSpawns) minSpawn = Math.min(minSpawn, pointRectDist(sp.x, sp.z, rect));
      if (minSpawn < 2.0) issues.push(`too close to initial spawn (${round(minSpawn, 2)})`);
      // parked cars must not touch any pedestrian loop (0.30 clearance)
      let minRoute = Infinity;
      let hitRoute = false;
      const routeRect = expand(rect, 0.3);
      for (const rid of pedRoutes) {
        const route = world.routes[rid];
        const pts = route.points;
        const segCount = route.closed ? pts.length : pts.length - 1;
        for (let k = 0; k < segCount; k++) {
          const a = pts[k];
          const b = pts[(k + 1) % pts.length];
          if (segmentHitsRect(a[0], a[1], b[0], b[1], routeRect)) hitRoute = true;
          // coarse min rect distance from vertices and midpoints
          for (const t of [0, 0.25, 0.5, 0.75, 1]) minRoute = Math.min(minRoute, pointRectDist(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, rect));
        }
      }
      if (hitRoute) issues.push('inside pedestrian route clearance');
      // other parked cars
      for (let j = 0; j < parkedRects.length; j++) if (j !== i && rectOverlap(expand(rect, 0.2), parkedRects[j])) issues.push(`too close to ${parkedRects[j].id}`);
      parkedReport.push({
        id: d.id, x: d.x, z: d.z, rotY: round(d.rotY, 3), variant: d.variant, size: d.size, score: d.score,
        minLaneClr: round(minLaneClr, 2), minPad: round(minPad, 2), minGold: round(minGold, 2), minSpawn: round(minSpawn, 2), routeClearance: round(minRoute - 0.0, 2),
        issues,
      });
    }
    const quadrants = [0, 0, 0, 0];
    for (const d of parkedDefs) quadrants[(d.x > 0 ? 1 : 0) + (d.z > 0 ? 2 : 0)] += 1;
    out.parked = {
      count: parkedDefs.length,
      ids: PIDS,
      quadrants,
      xRange: [round(Math.min(...parkedDefs.map((d) => d.x)), 1), round(Math.max(...parkedDefs.map((d) => d.x)), 1)],
      zRange: [round(Math.min(...parkedDefs.map((d) => d.z)), 1), round(Math.max(...parkedDefs.map((d) => d.z)), 1)],
      variants: [...new Set(parkedDefs.map((d) => d.variant))].sort(),
      issues: parkedReport.flatMap((r) => r.issues.map((s) => `${r.id}: ${s}`)),
      cars: parkedReport,
      truck: { id: defs.truck_01?.id, variant: defs.truck_01?.variant, label: defs.truck_01?.label, x: defs.truck_01?.x, z: defs.truck_01?.z, routeId: defs.truck_01?.routeId ?? null, kind: defs.truck_01?.kind },
    };

    // ---- L. free movement & edibility -------------------------------------
    // A too-small hole really traverses unedible scene props (no push-out, no accidental eat,
    // no deletion/score, no tooBig spam); a grown hole can still swallow each one for full points.
    const hasRoom = (d, span) => (d.x >= BOUNDS.minX + span && d.x <= BOUNDS.maxX - span) || (d.z >= BOUNDS.minZ + span && d.z <= BOUNDS.maxZ - span);
    const findId = (pred) => Object.keys(defs).find((id) => pred(defs[id], id) && hasRoom(defs[id], 2.8));
    const throughCases = [
      { key: 'parked', id: 'parked_01' },
      { key: 'truck', id: 'truck_01' },
      { key: 'tree', id: findId((d) => d.kind === 'tree' && d.size > 0.95) },
      { key: 'building', id: findId((d) => ['house', 'building', 'tall'].includes(d.kind) && d.size > 1.1) },
      { key: 'ferris', id: findId((d) => d.kind === 'landmark' && d.variant === 'landmark_ferris') },
    ];
    const through = {};
    for (const spec of throughCases) {
      const id = spec.id;
      const d = id ? defs[id] : null;
      if (!d) { through[spec.key] = { id: null, ok: false }; continue; }
      const axis = d.x >= BOUNDS.minX + 2.8 && d.x <= BOUNDS.maxX - 2.8 ? 'x' : 'z';
      const span = 2.8;
      const dir = axis === 'x'
        ? (d.x <= (BOUNDS.minX + BOUNDS.maxX) / 2 ? 1 : -1)
        : (d.z <= (BOUNDS.minZ + BOUNDS.maxZ) / 2 ? 1 : -1);
      const isolate = () => {
        p = setupControlled();
        const s = sim.state;
        for (const [eid, st] of Object.entries(s.entities)) {
          if (eid === id) { st.active = true; st.respawnAt = 0; st.grabbed = false; }
          else { st.active = false; st.respawnAt = 999; }
        }
        for (const pad of Object.values(s.pickups)) pad.active = false;
        return s.entities[id];
      };
      let tgt = isolate();
      const t0 = { x: tgt.x, z: tgt.z, rotY: tgt.rotY };
      const startX = axis === 'x' ? d.x - dir * span : d.x;
      const startZ = axis === 'z' ? d.z - dir * span : d.z;
      Object.assign(p, {
        alive: true, x: startX, z: startZ, r: 0.92, score: 0, respawnAt: 0, shieldUntil: 0, vx: 0, vz: 0,
        combo: 0, comboUntil: 0, magnetUntil: 0, boostUntil: 0, doubleUntil: 0,
      });
      let minDist = Infinity;
      let maxProj = -Infinity;
      let prevProj = -span;
      let pushedBack = false;
      let eatCount = 0;
      let tooBigCount = 0;
      let targetChanged = false;
      let ticks = 0;
      for (let i = 0; i < 90; i++) {
        const evs = sim.step(DT, { player: { seq: i + 1, moveX: axis === 'x' ? dir : 0, moveZ: axis === 'z' ? dir : 0 } });
        ticks += 1;
        const proj = axis === 'x' ? (p.x - d.x) * dir : (p.z - d.z) * dir;
        if (proj < prevProj - 1e-5) pushedBack = true;
        prevProj = proj;
        maxProj = Math.max(maxProj, proj);
        minDist = Math.min(minDist, Math.hypot(p.x - tgt.x, p.z - tgt.z));
        for (const e of evs) {
          if (e.type === 'tooBig') tooBigCount += 1;
          if (e.type === 'eat' && e.entityId === id) eatCount += 1;
        }
        if (!tgt.active || tgt.x !== t0.x || tgt.z !== t0.z || tgt.rotY !== t0.rotY) targetChanged = true;
        if (proj >= span - 1e-3) break;
      }
      const passed = maxProj >= span - 1e-3 && ticks < 90;
      const report = {
        id, kind: d.kind, variant: d.variant, size: d.size, score: d.score, axis, dir: round(dir),
        passed, minDist: round(minDist, 3), maxProj: round(maxProj, 2), ticks,
        pushedBack, eatCount, tooBigCount, targetActive: tgt.active, targetChanged,
        holeScore: p.score, holeR: round(p.r, 3), holeX: round(p.x, 2), holeZ: round(p.z, 2),
      };

      // Grown to the object's size: it can be swallowed and pays/grows normally.
      tgt = isolate();
      Object.assign(p, {
        alive: true, x: tgt.x, z: tgt.z, r: d.size, score: 0, respawnAt: 0, shieldUntil: 0, vx: 0, vz: 0,
        combo: 0, comboUntil: 0, magnetUntil: 0, boostUntil: 0, doubleUntil: 0,
      });
      let grownEv = null;
      for (let i = 0; i < 4; i++) {
        for (const e of sim.step(DT, {})) {
          if (e.type === 'eat' && e.entityId === id) grownEv = { points: e.points, base: e.basePoints, kind: e.kind };
        }
      }
      report.grown = {
        eaten: Boolean(grownEv), active: tgt.active, event: grownEv,
        score: p.score, r: round(p.r, 3), rBefore: d.size,
      };
      report.ok = report.passed && report.minDist < 0.3 && !report.pushedBack && report.eatCount === 0
        && report.tooBigCount === 0 && report.targetActive && !report.targetChanged
        && report.holeScore === 0 && Math.abs(report.holeR - 0.92) < 1e-6
        && report.grown.eaten && report.grown.active === false && report.grown.event
        && report.grown.event.base === d.score && report.grown.event.points === d.score
        && report.grown.score === d.score && report.grown.r > d.size;
      through[spec.key] = report;
    }

    // small stationary hole in a moving car's lane: the car drives through it without
    // eating, pushing or deleting it, and the hole keeps its position/score/size.
    p = setupControlled();
    const sSmallMv = sim.state;
    for (const [eid, st] of Object.entries(sSmallMv.entities)) {
      if (eid === 'car_002') { st.active = true; st.respawnAt = 0; }
      else { st.active = false; st.respawnAt = 999; }
    }
    for (const pad of Object.values(sSmallMv.pickups)) pad.active = false;
    const smallCar = sSmallMv.entities.car_002;
    const scStart = { x: smallCar.x, z: smallCar.z };
    Object.assign(p, {
      alive: true, x: scStart.x, z: scStart.z, r: 0.92, score: 0, respawnAt: 0, shieldUntil: 0, vx: 0, vz: 0,
      combo: 0, comboUntil: 0, magnetUntil: 0, boostUntil: 0, doubleUntil: 0,
    });
    let scMinDist = Infinity;
    let scEat = 0;
    let scTooBig = 0;
    for (let i = 0; i < 60; i++) {
      for (const e of sim.step(DT, {})) {
        if (e.type === 'eat' && e.entityId === 'car_002') scEat += 1;
        if (e.type === 'tooBig') scTooBig += 1;
      }
      scMinDist = Math.min(scMinDist, Math.hypot(p.x - smallCar.x, p.z - smallCar.z));
    }
    const smallMoving = {
      holeX: round(p.x, 3), holeZ: round(p.z, 3), startX: round(scStart.x, 3), startZ: round(scStart.z, 3),
      carActive: smallCar.active, carMoved: round(Math.hypot(smallCar.x - scStart.x, smallCar.z - scStart.z), 2),
      minDist: round(scMinDist, 3), eatCount: scEat, tooBigCount: scTooBig,
      score: p.score, r: round(p.r, 3), holeUnmoved: Math.abs(p.x - scStart.x) < 1e-9 && Math.abs(p.z - scStart.z) < 1e-9,
    };

    // big enough for parked_01
    p = setupControlled();
    Object.assign(p, { alive: true, r: 2.0, score: 0, x: defs.parked_01.x, z: defs.parked_01.z, respawnAt: 0, shieldUntil: 0, vx: 0, vz: 0, combo: 0, comboUntil: 0 });
    let parkedEatEvent = null;
    for (let i = 0; i < 8; i++) for (const e of sim.step(DT, {})) if (e.type === 'eat' && e.entityId === 'parked_01') parkedEatEvent = e;
    const parkedEaten = { active: sim.state.entities.parked_01.active, event: parkedEatEvent ? { points: parkedEatEvent.points, kind: parkedEatEvent.kind, base: parkedEatEvent.basePoints } : null };
    // stationary in front of a moving car's path: car drives into the hole and is swallowed
    p = setupControlled();
    Object.assign(p, { alive: true, r: 2.0, score: 0, respawnAt: 0, shieldUntil: 0, vx: 0, vz: 0, combo: 0, comboUntil: 0 });
    const mvId = 'car_002';
    const mvSt = sim.state.entities[mvId];
    let movingEatEvent = null;
    let movingAteTick = -1;
    let respawnSeen = false;
    let movedAway = false;
    for (let i = 0; i < 1400 && !respawnSeen; i++) {
      // Keep the hole a couple of metres ahead of the car until it drives in and is swallowed.
      if (movingAteTick < 0 && mvSt.active) Object.assign(p, { x: mvSt.x + 2.2 * Math.sin(mvSt.rotY), z: mvSt.z + 2.2 * Math.cos(mvSt.rotY) });
      const evs = sim.step(DT, {});
      for (const e of evs) {
        if (movingAteTick < 0 && e.type === 'eat' && e.entityId === mvId) {
          movingEatEvent = e;
          movingAteTick = i;
        }
      }
      // Leave the lane after the first swallow so the respawned car is not instantly eaten again.
      if (movingAteTick >= 0 && !movedAway) {
        movedAway = true;
        Object.assign(p, { x: 40, z: 42, alive: false });
      }
      if (movingAteTick >= 0 && i > movingAteTick + 10 && mvSt.active) {
        respawnSeen = true;
        out._mvRespawnPos = { x: round(mvSt.x), z: round(mvSt.z), rotY: round(mvSt.rotY, 2) };
      }
    }
    // truck_01
    p = setupControlled();
    Object.assign(p, { alive: true, r: 2.0, score: 0, x: defs.truck_01.x, z: defs.truck_01.z, respawnAt: 0, shieldUntil: 0, vx: 0, vz: 0, combo: 0, comboUntil: 0 });
    let truckEat = null;
    for (let i = 0; i < 8; i++) for (const e of sim.step(DT, {})) if (e.type === 'eat' && e.entityId === 'truck_01') truckEat = { base: e.basePoints, kind: e.kind };
    out.edibility = {
      tooSmallBlocked: Boolean(through.parked && through.parked.ok),
      through,
      smallMoving,
      parked: parkedEaten,
      moving: { eaten: movingAteTick >= 0, tick: movingAteTick, event: movingEatEvent ? { base: movingEatEvent.basePoints, kind: movingEatEvent.kind } : null, respawnSeen, activeAtEnd: mvSt.active, respawnPos: out._mvRespawnPos || null },
      truck: { inactive: !sim.state.entities.truck_01.active, event: truckEat },
    };
    delete out._mvRespawnPos;

    // ---- M. single-player AI: free through buildings, slides off bounds -------
    sim.reset('race', 'playing', { mapSeed: MAP_SEED, rngSeed: RNG_SEED });
    const aiS = sim.state;
    const playerH = aiS.holes.find((h) => h.isHuman);
    const aiH = aiS.holes.find((h) => h.id === 'ai_pink');
    playerH.alive = false; playerH.respawnAt = 9999; playerH.vx = 0; playerH.vz = 0;
    for (const h of aiS.holes) if (h !== aiH) { h.alive = false; h.respawnAt = 9999; h.vx = 0; h.vz = 0; }
    const aiBuildingId = findId((d) => ['house', 'building', 'tall'].includes(d.kind) && d.size > 1.1)
      || Object.keys(defs).find((id) => ['house', 'building', 'tall'].includes(defs[id].kind) && defs[id].size > 1.1)
      || Object.keys(defs).find((id) => defs[id].kind === 'landmark');
    const aiBuildingDef = defs[aiBuildingId];
    Object.assign(aiH, {
      alive: true, x: aiBuildingDef.x, z: aiBuildingDef.z, vx: 0, vz: 0, r: 0.92,
      respawnAt: 0, shieldUntil: aiS.now + 1000, score: 0, eaten: 0,
    });
    Object.assign(aiH.ai, { targetId: null, chaseId: null, threatId: null, pickupId: null, thinkAt: 0, stuckTime: 0, lastX: aiH.x, lastZ: aiH.z });
    const aiStart = { x: aiH.x, z: aiH.z };
    let aiPath = 0;
    let aiPrev = { x: aiH.x, z: aiH.z };
    let aiEats = 0;
    for (let i = 0; i < 180; i++) {
      for (const e of sim.step(DT, {})) if (e.type === 'eat' && e.holeId === 'ai_pink') aiEats += 1;
      aiPath += Math.hypot(aiH.x - aiPrev.x, aiH.z - aiPrev.z);
      aiPrev = { x: aiH.x, z: aiH.z };
    }
    const aiScene = {
      moved: round(aiPath, 2), displacement: round(Math.hypot(aiH.x - aiStart.x, aiH.z - aiStart.z), 2),
      eats: aiEats, stuck: round(aiH.ai.stuckTime, 2), finite: [aiH.x, aiH.z, aiH.vx, aiH.vz].every(Number.isFinite),
    };

    sim.reset('race', 'playing', { mapSeed: MAP_SEED, rngSeed: RNG_SEED });
    const edgeS = sim.state;
    const edgePlayer = edgeS.holes.find((h) => h.isHuman);
    const edgeH = edgeS.holes.find((h) => h.id === 'ai_pink');
    edgePlayer.alive = false; edgePlayer.respawnAt = 9999; edgePlayer.vx = 0; edgePlayer.vz = 0;
    for (const h of edgeS.holes) if (h !== edgeH) { h.alive = false; h.respawnAt = 9999; h.vx = 0; h.vz = 0; }
    for (const st of Object.values(edgeS.entities)) { st.active = false; st.respawnAt = 999; }
    Object.assign(edgeH, { alive: true, x: BOUNDS.maxX - 0.2, z: 0, vx: 0, vz: 0, r: 0.92, respawnAt: 0, shieldUntil: edgeS.now + 1000 });
    Object.assign(edgeH.ai, {
      targetId: null, chaseId: null, threatId: null, pickupId: null,
      wanderX: BOUNDS.maxX + 50, wanderZ: 0, thinkAt: 999999, stuckTime: 0, lastX: edgeH.x, lastZ: edgeH.z,
    });
    const saiEdgeStart = { x: edgeH.x, z: edgeH.z };
    let saiEdgePath = 0;
    let saiEdgePrev = { x: edgeH.x, z: edgeH.z };
    let saiEdgeMaxOut = 0;
    for (let i = 0; i < 90; i++) {
      sim.step(DT, {});
      saiEdgePath += Math.hypot(edgeH.x - saiEdgePrev.x, edgeH.z - saiEdgePrev.z);
      saiEdgePrev = { x: edgeH.x, z: edgeH.z };
      saiEdgeMaxOut = Math.max(saiEdgeMaxOut,
        BOUNDS.minX - edgeH.x, edgeH.x - BOUNDS.maxX,
        BOUNDS.minZ - edgeH.z, edgeH.z - BOUNDS.maxZ);
    }
    const aiEdge = {
      moved: round(saiEdgePath, 2), delta: round(Math.hypot(edgeH.x - saiEdgeStart.x, edgeH.z - saiEdgeStart.z), 2),
      maxOut: round(saiEdgeMaxOut, 3), stuck: round(edgeH.ai.stuckTime, 2),
      finite: [edgeH.x, edgeH.z, edgeH.vx, edgeH.vz].every(Number.isFinite),
    };
    out.singleAI = { aiScene, aiEdge };

    return out;
  }, layoutConstants);

  const { opening, calmWalk, localPanic, reactions, openingChase, flank, buildingAvoid, edgeFlee, natural25, truckProbe, magnet, magnetDeath, respawn, parked, edibility, singleAI, pedCoverage } = report;

  const HISTORICAL_MIN_PEDS = 29;
  const HISTORICAL_OPENING_PANIC = 3;
  const totalPeds = pedCoverage.total;
  const maxOpeningPanic = Math.max(
    HISTORICAL_OPENING_PANIC,
    Math.ceil((totalPeds * HISTORICAL_OPENING_PANIC) / HISTORICAL_MIN_PEDS),
  );
  ok(
    pedCoverage.total >= HISTORICAL_MIN_PEDS
      && pedCoverage.total === pedCoverage.planTotal
      && pedCoverage.missingRoutes.length === 0
      && pedCoverage.routeMismatches.length === 0
      && totalPeds === calmWalk.pedCount
      && totalPeds === natural25.count,
    `all layout pedestrians (>=${HISTORICAL_MIN_PEDS} historical floor) map to valid routes and PED_ROUTE_PLAN counts, with every ped covered by the walk probes`,
    { total: totalPeds, planTotal: pedCoverage.planTotal, routeCounts: pedCoverage.routeCounts, planCounts: pedCoverage.planCounts, missing: pedCoverage.missingRoutes, mismatches: pedCoverage.routeMismatches, calm: calmWalk.pedCount, natural: natural25.count },
  );
  ok(opening.liveModes.walk >= totalPeds - maxOpeningPanic && opening.livePanic <= maxOpeningPanic, `opening street stays calm: only 0–${maxOpeningPanic} of ${totalPeds} peds react in the first 0.5s with live AI`, opening.liveModes);
  ok(calmWalk.pedCount === totalPeds && calmWalk.walkBad === 0, `all ${totalPeds} peds walk their routes for 2s with no holes nearby`, { pedCount: calmWalk.pedCount, totalPeds, walkBad: calmWalk.walkBad });
  ok(calmWalk.moved.every((m) => m.len >= m.speed * 2 * 0.86 && m.len <= m.speed * 2 * 1.12), 'natural walking covers expected distance on every route', calmWalk.moved.filter((m) => m.len < m.speed * 2 * 0.86 || m.len > m.speed * 2 * 1.12));
  ok(calmWalk.moved.every((m) => m.minClear > 0.02), 'calm walking never enters buildings, landmarks, trees or parked cars', calmWalk.moved.filter((m) => m.minClear <= 0.02));

  ok(localPanic.targetMode === 'react' && localPanic.panicNow.length >= 1 && localPanic.panicNow.length <= 4, 'approaching one ped startles only a small local group, never the whole street', localPanic);
  ok(localPanic.panicDistances.every((d) => d <= 4.05), 'every immediately panicking ped was inside the local threat radius', localPanic.panicDistances);
  ok(localPanic.farCount >= 15 && localPanic.farEverPanic.length === 0, 'peds farther than 6.2m never panic during a local scare', { farCount: localPanic.farCount, farEverPanic: localPanic.farEverPanic });

  ok(reactions.every((r) => r.modeAtStart === 'walk' && r.reactTicks > 0 && r.fleeModeAtStart === 'flee' && r.fleeTicks >= 20), 'each targeted pedestrian walks, pauses in react, then sprints', reactions.map((r) => ({ id: r.id, start: r.modeAtStart, reactTicks: r.reactTicks, flee: r.fleeModeAtStart, fleeTicks: r.fleeTicks })));
  const reactDurs = reactions.map((r) => r.reactDur);
  ok(reactions.every((r) => r.reactDur >= 0.15 && r.reactDur <= 0.42) && new Set(reactDurs).size >= 3, 'startle reaction times vary slightly per pedestrian (0.17–0.39s design)', reactDurs);
  ok(reactions.every((r) => r.reactMoved === 0), 'peds plant their feet during the startled reaction pause', reactions.map((r) => r.reactMoved));
  ok(reactions.every((r) => r.diff0 > 1.2 && r.turnReduction > 0.8), 'peds turn their body from behind/side toward the threat while reacting', reactions.map((r) => ({ id: r.id, diff0: r.diff0, diffEnd: r.diffAtReactEnd, reduction: r.turnReduction })));
  ok(reactions.every((r) => r.reactMaxTurnStep <= 13 / 60 + 0.02), 'body turning is rate-limited (no snapping)', reactions.map((r) => r.reactMaxTurnStep));
  ok(reactions.every((r) => r.fleeSpeedMax >= 2.8 && r.fleeSpeedMax <= 3.45), 'sprint speed stays in the 2.9–3.38 range, far below the player hole', reactions.map((r) => ({ id: r.id, max: r.fleeSpeedMax })));
  ok(reactions.every((r) => r.endDist > r.startDist + 1.2), 'sprinting clearly increases distance from the threat', reactions.map((r) => ({ id: r.id, start: r.startDist, end: r.endDist })));
  ok(reactions.every((r) => r.fleeMaxStep <= 0.06 && r.fleeMinClear > 0.02), 'sprint movement is continuous and collision-free', reactions.map((r) => ({ id: r.id, maxStep: r.fleeMaxStep, minClear: r.fleeMinClear })));

  ok(openingChase.caughtTick >= 0 && openingChase.caughtSeconds <= 2.5, 'player can still catch and eat a fleeing pedestrian near the start within 2.5s', openingChase);
  ok(openingChase.chaseModes.some((m) => m === 'flee' || m === 'react'), 'the chased pedestrian actually attempted to flee before being swallowed', openingChase.chaseModes);

  ok(flank.flankModes[0] === 'react' && flank.flankModes.includes('flee') && flank.flankReactTicks > 5 && flank.flankFleeTicks >= 50, 'flanked by two holes, the pedestrian startles then sprints out of the corridor', flank);
  ok(flank.flankFlips === 0 && flank.flankMaxSpeed >= 2.8 && flank.flankMaxSpeed <= 3.45, 'two-sided threats do not cause repeated direction flips; escape speed stays capped', { flips: flank.flankFlips, maxSpeed: flank.flankMaxSpeed });
  ok(flank.flankMaxStep <= 0.06 && flank.flankMinClear > 0.02 && flank.endMode !== 'flee', 'flank escape is continuous, stays out of obstacles and finishes fleeing', flank);

  ok(buildingAvoid.reactTicks > 5 && buildingAvoid.fleeTicks > 20 && buildingAvoid.returnedAtTick >= 0, 'a ped chased straight at a house avoids clipping and resumes walking afterward', buildingAvoid);
  ok(buildingAvoid.minClearance >= -0.01, 'no building/fence/landmark penetration while steering around the house corner', buildingAvoid.minClearance);
  ok(buildingAvoid.maxStep <= 0.065 && buildingAvoid.maxTurnStep <= 13 / 60 + 0.025, 'corner avoidance stays continuous (no teleport or snap-turn)', buildingAvoid);
  ok(buildingAvoid.returnedAtTick >= 0 && buildingAvoid.returnedAfterThreatGoneSec <= 12, 'ped returns to its route and walking after the threat leaves', buildingAvoid);
  ok(buildingAvoid.path >= 3.5 && buildingAvoid.endMode === 'walk', 'cornered pedestrian made real progress instead of stalling', buildingAvoid);

  ok(edgeFlee.returnedAtTick >= 0 && edgeFlee.endMode === 'walk', 'a ped pushed toward the map edge slides along it and returns to a normal walk', edgeFlee);
  ok(edgeFlee.maxOutOfBounds <= 0.02 && edgeFlee.minClearance >= -0.01, 'edge/corner escape never leaves the play bounds or clips obstacles', { maxOut: edgeFlee.maxOutOfBounds, minClear: edgeFlee.minClearance });
  ok(edgeFlee.maxStep <= 0.065 && edgeFlee.returnedAfterThreatGoneSec <= 12 && edgeFlee.path >= 2.5, 'edge escape is continuous, makes progress, and recovers promptly', edgeFlee);

  ok(natural25.modesBad === 0 && natural25.clearanceBad === 0, '25s natural simulation: all peds stay in walk mode and never clip any obstacle', { modesBad: natural25.modesBad, clearanceBad: natural25.clearanceBad, minClearance: natural25.minClearance });
  ok(natural25.count === totalPeds && natural25.slowestRatio >= 0.76 && natural25.maxStep <= 0.07, '25s natural simulation: every ped keeps progressing (no stuck corners) with bounded per-tick steps', { count: natural25.count, totalPeds, slowest: natural25.slowestRatio, maxStep: natural25.maxStep });
  const bw = natural25.boardwalk;
  ok(
    natural25.boardwalkExpected > 0
      && bw.length === natural25.boardwalkExpected
      && bw.every((b) => b.path >= 24 && b.minClear > 0.01 && b.maxStep <= 0.07),
    'all boardwalk pedestrians (count from the real layout route) walk around the parked ice-cream truck without stalling or clipping',
    { expected: natural25.boardwalkExpected, boardwalk: bw },
  );
  ok(
    truckProbe
      && truckProbe.minTruckDist <= natural25.truckSolidR + 0.9
      && truckProbe.minClear > 0.01
      && truckProbe.path >= 4.5
      && truckProbe.maxStep <= 0.07
      && truckProbe.mode === 'walk',
    'a real boardwalk pedestrian walks past the ice-cream truck with clearance, steady steps and without clipping',
    { probe: truckProbe, limit: round2(natural25.truckSolidR + 0.9) },
  );

  ok(magnet.grabs >= 3 && magnet.pullMaxStep > 0.15 && magnet.pullMaxStep < 0.5, 'magnetic vortex grabs and drags a nearby pedestrian smoothly', { grabs: magnet.grabs, pullMaxStep: magnet.pullMaxStep });
  ok(magnet.releaseStep >= 0 && magnet.releaseStep <= 0.06 && (magnet.releaseMode === 'calm' || magnet.releaseMode === 'react'), 'released ped stays at its dragged position (no snap back to route)', { step: magnet.releaseStep, mode: magnet.releaseMode });
  ok(magnet.postReleaseMaxStep <= 0.06 && magnet.postReleaseMinClear > 0.01 && magnet.endMode === 'walk', 'released ped walks continuously back onto its route without clipping', { maxStep: magnet.postReleaseMaxStep, path: magnet.postReleasePath, mode: magnet.endMode, trace: magnet.trace });
  ok(magnetDeath.grabbedTicks >= 2 && magnetDeath.released && !magnetDeath.grabbedAfter && magnetDeath.finite, 'if the magnet holder is swallowed, dragged peds are released (never stuck grabbed)', magnetDeath);
  ok(respawn.eatenAt >= 0 && respawn.respawnAt > respawn.eatenAt && respawn.delay >= 4 && respawn.delay <= 7.3, 'a swallowed pedestrian respawns after its 4–7s delay', { eatenAt: respawn.eatenAt, respawnAt: respawn.respawnAt, delay: respawn.delay });
  const rr = respawn.respawn;
  ok(rr && rr.active && rr.mode === 'walk' && !rr.grabbed && rr.alert === null && rr.reactUntil === 0, 'respawned ped is reset to plain walk mode with no stale react/flee/alert/grab state', rr);
  ok(rr && Math.abs(rr.dist - respawn.startDist) < 0.35 && Math.abs(Math.hypot(rr.vx, rr.vz) - respawn.walkSpeed) < 0.08, 'respawned ped restarts at its route start with normal stroll speed', { dist: rr?.dist, startDist: respawn.startDist, speed: rr ? Math.hypot(rr.vx, rr.vz) : null, walkSpeed: respawn.walkSpeed });
  ok(respawn.postRespawnOk, 'respawned pedestrian immediately resumes a normal stroll along the route', respawn);
  const throughEntries = Object.values(edibility.through || {});
  const throughKinds = new Set(throughEntries.map((t) => t.kind));
  ok(
    throughEntries.length === 5
      && ['parked', 'truck', 'tree', 'building', 'ferris'].every((k) => edibility.through?.[k]?.id)
      && throughKinds.has('car') && throughKinds.has('tree') && throughKinds.has('landmark')
      && throughEntries.every((t) => t.ok),
    'a too-small hole freely moves through unedible buildings, ferris wheel, trees and vehicles (no push-out/accidental eat/deletion/score/tooBig spam), then swallows each after growing',
    edibility.through,
  );
  ok(
    edibility.smallMoving && edibility.smallMoving.carActive && edibility.smallMoving.carMoved > 2
      && edibility.smallMoving.holeUnmoved && edibility.smallMoving.score === 0
      && Math.abs(edibility.smallMoving.r - 0.92) < 1e-6
      && edibility.smallMoving.eatCount === 0 && edibility.smallMoving.tooBigCount === 0,
    'a moving traffic car passes through a too-small hole without eating, pushing or scoring',
    edibility.smallMoving,
  );
  ok(
    singleAI && singleAI.aiScene.moved > 2 && singleAI.aiScene.finite
      && singleAI.aiEdge.moved > 2 && singleAI.aiEdge.maxOut <= 0.001 && singleAI.aiEdge.finite,
    'single-player AI is not stuck inside/behind buildings and slides off the play boundary',
    singleAI,
  );
  ok(edibility.parked && edibility.parked.active === false && edibility.parked.event && edibility.parked.event.kind === 'car' && edibility.parked.event.base === 60, 'a large enough hole swallows a parked car (parked_01, 60 base points)', edibility.parked);
  ok(edibility.moving.eaten && edibility.moving.event && edibility.moving.event.kind === 'car' && edibility.moving.respawnSeen && edibility.moving.activeAtEnd, 'a large enough hole swallows a moving traffic car and the car later respawns on its route', edibility.moving);
  ok(edibility.truck.inactive && edibility.truck.event && edibility.truck.event.kind === 'car', 'the boardwalk ice-cream truck is still edible at large size', edibility.truck);

  ok(parked.count >= 12 && new Set(parked.ids).size === parked.count && parked.ids.every((id, i) => id === `parked_${String(i + 1).padStart(2, '0')}`), 'at least 12 kerbside parked cars carry stable sequential IDs', { count: parked.count, ids: parked.ids });
  ok(parked.quadrants.every((n) => n >= 2) && parked.xRange[0] < -30 && parked.xRange[1] > 30 && parked.zRange[0] < -20 && parked.zRange[1] > 20, 'parked cars are distributed across all four quadrants and the full city', { quadrants: parked.quadrants, x: parked.xRange, z: parked.zRange });
  ok(parked.variants.length >= 2 && parked.variants.every((v) => v.startsWith('parked_')), 'parked cars use dedicated parked_* vehicle variants', parked.variants);
  ok(parked.truck && parked.truck.id === 'truck_01' && parked.truck.variant === 'truck' && parked.truck.kind === 'car' && parked.truck.label === '冰淇淋' && parked.truck.routeId === null, 'ice-cream truck stays as a static vehicle on the boardwalk', parked.truck);
  ok(parked.issues.length === 0, 'parked cars avoid moving lanes, intersections, zebra crossings, stop lines, pickups, gold drops, spawns, ped loops and each other', parked.issues.slice(0, 8));
  ok(parked.cars.every((c) => c.minLaneClr >= 0.02), 'every parked car keeps positive clearance from all moving-lane corridors', parked.cars.filter((c) => c.minLaneClr < 0.02).map((c) => ({ id: c.id, clr: c.minLaneClr })));
  console.log('  parked summary:', JSON.stringify({ count: parked.count, quadrants: parked.quadrants, x: parked.xRange, z: parked.zRange, minLane: Math.min(...parked.cars.map((c) => c.minLaneClr)), minPickup: Math.min(...parked.cars.map((c) => c.minPad)), minSpawn: Math.min(...parked.cars.map((c) => c.minSpawn)) }));
  console.log('  reactions:', JSON.stringify(reactions.map((r) => ({ id: r.id, react: r.reactDur, turn: r.turnReduction, speed: r.fleeSpeedMax }))));
  console.log('  opening chase:', JSON.stringify(openingChase), '| natural25:', JSON.stringify({ slowest: natural25.slowestRatio, maxStep: natural25.maxStep, minClear: natural25.minClearance }));
  console.log('  buildingAvoid:', JSON.stringify(buildingAvoid));
  console.log('  edgeFlee:', JSON.stringify(edgeFlee));
  console.log('  flank:', JSON.stringify(flank));
  ok(errors.length === 0, 'street rules page has no page exceptions or console errors', errors.slice(0, 6));
  await context.close();
}

function round2(v) {
  return +v.toFixed(2);
}

// ===========================================================================
// 2. Renderer rigs: walk cycle, startle head-turn pose, sprint pose, magnet flail
// ===========================================================================
async function streetPoseFlow() {
  console.log('\n[street] pedestrian rig animation (renderer)');
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.goto(URL, { waitUntil: 'networkidle' });
  await waitFor(page, () => window.__game?.appPhase === 'menu');
  await page.waitForTimeout(500);
  await page.click('#btn-start');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(1000);
  await page.click('#btn-pause');
  await waitFor(page, () => window.__game.appPhase === 'paused');
  await page.waitForTimeout(150);

  const poses = await page.evaluate(() => {
    const g = window.__game;
    const sim = g.sim;
    const renderer = g.renderer;
    const DT = 1 / 60;
    const walkers = ['ped_001', 'ped_006', 'ped_017', 'ped_025'];
    const id = walkers.find((pid) => sim.state.entities[pid].pedMode === 'walk') || 'ped_001';
    const st = sim.state.entities[id];
    // Freeze all holes for deterministic pose sampling (simulation is already paused).
    for (const h of sim.state.holes) { h.alive = false; h.vx = 0; h.vz = 0; h.respawnAt = 999; }
    const tick = () => { renderer.sync(sim.state, [], DT, DT); return renderer.getPedDebug(id); };
    // Angles wrap every 2π, so accumulate signed shortest per-interval deltas
    // instead of taking abs(end - start), which aliases across a wrap.
    const TAU = Math.PI * 2;
    const shortestPhaseStep = (from, to) => {
      let d = (to - from) % TAU;
      if (d > Math.PI) d -= TAU;
      else if (d <= -Math.PI) d += TAU;
      return d;
    };
    const measurePhase = (phases) => {
      let total = 0;
      let minStep = Infinity;
      let maxStep = -Infinity;
      for (let i = 1; i < phases.length; i++) {
        const d = shortestPhaseStep(phases[i - 1], phases[i]);
        total += d;
        if (d < minStep) minStep = d;
        if (d > maxStep) maxStep = d;
      }
      return { total, intervals: phases.length - 1, minStep, maxStep };
    };
    // Reproducible cross-wrap sample: [2π-0.4, 0.1, 0.6] advances +0.5, +0.5
    // (total +1.0), while legacy abs(end - start) reports 2π - 1.0 ≈ 5.28.
    const wrapPhases = [TAU - 0.4, 0.1, 0.6];
    const wrapCase = measurePhase(wrapPhases);
    const wrapLegacyAbs = Math.abs(wrapPhases[wrapPhases.length - 1] - wrapPhases[0]);

    // --- walking ---
    st.pedMode = 'walk'; st.grabbed = false; st.alertX = undefined; st.alertZ = undefined; st.reactUntil = 0;
    const walkSpeed = Math.max(0.9, Math.min(1.6, Math.hypot(st.vx || 0, st.vz || 0))) || 1.3;
    st.vx = walkSpeed; st.vz = 0; st.rotY = Math.PI / 2;
    // allow any previous transient blend to settle
    for (let i = 0; i < 40; i++) tick();
    const walk = [];
    for (let i = 0; i < 34; i++) walk.push(tick());
    const walkLegAmp = Math.max(...walk.map((p) => Math.abs(p.legL)));
    const walkArmAmp = Math.max(...walk.map((p) => Math.abs(p.armL)));
    const walkOppositeLegs = walk.filter((p) => p.legL * p.legR < -0.004).length;
    const walkOppositeArms = walk.filter((p) => p.armL * p.legL < -0.004).length;
    const walkLegSignChanges = walk.reduce((n, p, i) => n + (i > 0 && Math.sign(p.legL) !== Math.sign(walk[i - 1].legL) && Math.abs(p.legL - walk[i - 1].legL) > 0.05 ? 1 : 0), 0);
    const walkPhase = measurePhase(walk.map((p) => p.phase));
    const walkPhaseDelta = walkPhase.total;
    const walkPhaseEquivalent = walkPhase.total * (16 / walkPhase.intervals);
    const walkBobRange = Math.max(...walk.map((p) => p.rigY)) - Math.min(...walk.map((p) => p.rigY));
    const walkHeadMax = Math.max(...walk.map((p) => Math.abs(p.headYaw)));
    const walkBlends = { run: Math.max(...walk.map((p) => p.runBlend)), react: Math.max(...walk.map((p) => p.reactBlend)), grab: Math.max(...walk.map((p) => p.grabBlend)) };

    // --- startled reaction: look toward a threat to the right of body facing ---
    st.pedMode = 'react'; st.grabbed = false; st.vx = 0; st.vz = 0; st.rotY = 0; st.reactUntil = sim.state.now + 5;
    st.alertX = st.x + 2.2; st.alertZ = st.z + 0.15; // yaw ≈ +1.5 rad (to the right because model faces +Z)
    const react = [];
    for (let i = 0; i < 24; i++) react.push(tick());
    const reactHead = Math.max(...react.map((p) => p.headYaw));
    const reactMinHead = Math.min(...react.map((p) => p.headYaw));
    const reactLegMax = Math.max(...react.map((p) => Math.abs(p.legL)));
    const reactArmPeak = Math.min(...react.map((p) => Math.min(p.armL, p.armR)));
    const reactBlendMax = Math.max(...react.map((p) => p.reactBlend));
    const reactHeadStepMax = Math.max(...react.slice(1).map((p, i) => Math.abs(p.headYaw - react[i].headYaw)));
    // look to the left as well (same rig can turn both ways)
    st.alertX = st.x - 2.2; st.alertZ = st.z + 0.15;
    for (let i = 0; i < 22; i++) tick();
    const leftHead = renderer.getPedDebug(id).headYaw;

    // --- sprinting away (still glancing back briefly, then looking forward) ---
    st.pedMode = 'flee'; st.grabbed = false; st.vx = 3.3; st.vz = 0; st.rotY = Math.PI / 2; st.reactUntil = 0;
    st.alertX = st.x - 2; st.alertZ = st.z + 0.2;
    const flee = [];
    for (let i = 0; i < 36; i++) flee.push(tick());
    const fleeRunMax = Math.max(...flee.map((p) => p.runBlend));
    const fleeLegAmp = Math.max(...flee.slice(12).map((p) => Math.abs(p.legL)));
    const fleeArmAmp = Math.max(...flee.slice(12).map((p) => Math.abs(p.armL)));
    const fleePhase = measurePhase(flee.slice(0, 17).map((p) => p.phase));
    const fleePhaseDelta = fleePhase.total * (16 / fleePhase.intervals);
    const fleeEarlyLook = Math.max(...flee.slice(0, 8).map((p) => Math.abs(p.headYaw)));
    const fleeLateLook = Math.abs(flee[flee.length - 1].headYaw);

    // --- magnet capture: lifts off feet and flails, then drops back cleanly ---
    st.pedMode = 'flee'; st.grabbed = true; st.vx = 0; st.vz = 0;
    const grabbed = [];
    for (let i = 0; i < 26; i++) grabbed.push(tick());
    const grabBlendMax = Math.max(...grabbed.map((p) => p.grabBlend));
    const grabRigYMax = Math.max(...grabbed.map((p) => p.rigY));
    const grabLimbVariation = Math.max(...grabbed.slice(10).map((p) => p.legL)) - Math.min(...grabbed.slice(10).map((p) => p.legL));
    st.grabbed = false; st.pedMode = 'calm'; st.vx = 0; st.vz = 0; st.pedMode = 'calm';
    const settle = [];
    for (let i = 0; i < 40; i++) settle.push(tick());
    const settleBlend = settle[settle.length - 1].grabBlend;
    const settleRigY = Math.abs(settle[settle.length - 1].rigY);

    return {
      id, walkSpeed,
      walk: { legAmp: +walkLegAmp.toFixed(2), armAmp: +walkArmAmp.toFixed(2), oppositeLegs: walkOppositeLegs, oppositeArms: walkOppositeArms, legSignChanges: walkLegSignChanges, phaseDelta: walkPhaseDelta, minPhaseStep: walkPhase.minStep, intervals: walkPhase.intervals, bobRange: +walkBobRange.toFixed(3), headMax: +walkHeadMax.toFixed(2), blends: walkBlends },
      react: { headRight: +reactHead.toFixed(2), headLeftMin: +reactMinHead.toFixed(2), legMax: +reactLegMax.toFixed(2), armPeak: +reactArmPeak.toFixed(2), blendMax: +reactBlendMax.toFixed(2), headStepMax: +reactHeadStepMax.toFixed(2), leftHead: +leftHead.toFixed(2) },
      flee: { runMax: +fleeRunMax.toFixed(2), legAmp: +fleeLegAmp.toFixed(2), armAmp: +fleeArmAmp.toFixed(2), phaseDelta16: fleePhaseDelta, walkPhaseEquivalent, minPhaseStep: fleePhase.minStep, intervals: fleePhase.intervals, earlyLook: +fleeEarlyLook.toFixed(2), lateLook: +fleeLateLook.toFixed(2) },
      grab: { blendMax: +grabBlendMax.toFixed(2), rigYMax: +grabRigYMax.toFixed(2), limbVariation: +grabLimbVariation.toFixed(2), settleBlend: +settleBlend.toFixed(2), settleRigY: +settleRigY.toFixed(3) },
      cadenceSample: { expected: 1, measured: wrapCase.total, intervals: wrapCase.intervals, minStep: wrapCase.minStep, legacyAbs: wrapLegacyAbs },
    };
  });

  const { walk, react, flee, grab, cadenceSample } = poses;
  ok(Math.abs(cadenceSample.measured - cadenceSample.expected) < 1e-9 && cadenceSample.legacyAbs > 5 && cadenceSample.minStep > 0, 'cross-wrap cadence sample accumulates signed shortest phase steps instead of abs net phase', cadenceSample);
  ok(walk.legAmp >= 0.3 && walk.legAmp <= 0.75 && walk.oppositeLegs >= 25 && walk.legSignChanges >= 1, 'walking rig visibly swings left/right legs in opposite phase', walk);
  ok(walk.armAmp >= 0.25 && walk.oppositeArms >= 22, 'walking rig swings arms opposite to the legs', walk);
  ok(walk.intervals === 33 && walk.phaseDelta >= 2.2 && walk.minPhaseStep > 0 && walk.bobRange >= 0.015 && walk.headMax < 0.12, 'walking cadence advances, body bobs, and head faces forward', walk);
  ok(walk.blends.run < 0.05 && walk.blends.react < 0.05 && walk.blends.grab < 0.05, 'plain walking keeps the stroll pose (no leftover sprint/startle/grab blend)', walk.blends);

  ok(react.blendMax >= 0.9 && react.headRight >= 0.9 && Math.abs(react.headLeftMin) < 0.35 && react.leftHead <= -0.7, 'startled pose turns the head toward the threat on both sides (right then left)', react);
  ok(react.headStepMax <= 0.75, 'head turn is smoothly interpolated, never snapped in one frame', react.headStepMax);
  ok(react.legMax <= 0.28 && react.armPeak <= -1.0, 'startled pose plants the legs and throws both arms up', react);

  ok(flee.runMax >= 0.92 && flee.legAmp >= 0.75 && flee.armAmp >= 0.65, 'sprint pose uses a larger stride and stronger arm pumping than a stroll', flee);
  ok(flee.intervals === 16 && flee.phaseDelta16 > 0 && flee.minPhaseStep > 0 && flee.phaseDelta16 > flee.walkPhaseEquivalent * 1.35, 'sprint cadence is visibly faster than walking cadence', { sprint: flee.phaseDelta16, walkSpeed: flee.walkPhaseEquivalent });
  ok(flee.earlyLook > 0.18 && flee.lateLook < 0.35 && flee.lateLook < flee.earlyLook + 0.05, 'sprinting ped glances back toward the threat then looks forward again', flee);

  ok(grab.blendMax >= 0.9 && grab.rigYMax >= 0.24 && grab.limbVariation >= 0.6, 'magnet-captured ped lifts off its feet and flails limbs', grab);
  ok(grab.settleBlend < 0.08 && grab.settleRigY < 0.08, 'after magnet release the rig settles back to the ground', grab);
  ok(errors.length === 0, 'pose page has no page exceptions', errors.slice(0, 5));
  await context.close();
}

// ===========================================================================
// 3. Live opening view: parked + moving vehicles visible together at spawn
// ===========================================================================
async function streetLiveFlow() {
  console.log('\n[street] opening-frame traffic visibility (live game)');
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.goto(URL, { waitUntil: 'networkidle' });
  await waitFor(page, () => window.__game?.appPhase === 'menu');
  await page.waitForTimeout(700);
  await page.click('#btn-start');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(280);
  const proof = await page.evaluate(() => {
    const g = window.__game;
    const s = g.sim.state;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const collect = (prefix) => Object.keys(s.entities)
      .filter((id) => id.startsWith(prefix) && s.entities[id].active)
      .map((id) => {
        const info = g.renderer.getEntityScreenInfo(id);
        return { id, x: s.entities[id].x, z: s.entities[id].z, sx: info?.x ?? -9999, sy: info?.y ?? -9999, visible: !!info?.visible, occluded: !!info?.occluded };
      });
    const parked = collect('parked_');
    const moving = collect('car_');
    const inView = (o) => o.visible && !o.occluded && o.sx > 60 && o.sx < vw - 60 && o.sy > 120 && o.sy < vh - 32;
    const pIn = parked.filter(inView);
    const mIn = moving.filter(inView);
    const pairs = [];
    for (const p of pIn) for (const m of mIn) pairs.push({ parked: p.id, moving: m.id, worldDist: +Math.hypot(p.x - m.x, p.z - m.z).toFixed(2), ps: [Math.round(p.sx), Math.round(p.sy)], ms: [Math.round(m.sx), Math.round(m.sy)] });
    pairs.sort((a, b) => a.worldDist - b.worldDist);
    return { parkedCount: parked.length, movingCount: moving.length, parkedInView: pIn.map((p) => p.id), movingInView: mIn.map((p) => p.id), pairs: pairs.slice(0, 4) };
  });
  ok(proof.parkedCount === 15 && proof.movingCount === 10, '15 parked cars and 10 moving cars are active in the opening round', proof);
  ok(proof.pairs.length >= 1 && proof.pairs[0].worldDist <= 8, 'opening frame shows a parked car and a moving car close together on screen', proof.pairs);
  ok(proof.parkedInView.length >= 3 && proof.movingInView.length >= 3, 'opening view contains several parked and moving vehicles (not just one lucky pair)', { parked: proof.parkedInView, moving: proof.movingInView });
  await page.screenshot({ path: path.join(OUT, 'after', '02-start-street.png') });
  ok(errors.length === 0, 'live opening page has no page exceptions or console errors', errors.slice(0, 5));
  await context.close();
}
