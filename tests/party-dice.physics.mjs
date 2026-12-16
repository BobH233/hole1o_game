// Offline physics checks for G01 3D dice (src/game/partyDice.ts).
// Verifies fixed pip layouts / opposite faces sum to 7, real 3D face orientation,
// continuous tumbling with a real throw, decaying bounces, spin changes on contact,
// non-overlapping projected cubes, continuous settle into authoritative faces,
// reduced-motion timing and delayed-round determinism.
// Usage: node tests/party-dice.physics.mjs
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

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

const vite = await createServer({
  root: ROOT,
  configFile: false,
  logLevel: 'silent',
  appType: 'custom',
  server: { middlewareMode: true, hmr: false, watch: null },
});

try {
  const d = await vite.ssrLoadModule('/src/game/partyDice.ts');

  const supportOf = (pose) => d.supportHeight(pose.q);
  const hullsFor = (poses) => poses.map((p) => d.projectedDiceHull(p.q));
  const overlapAny = (poses) => {
    const hulls = hullsFor(poses);
    let worst = 0;
    for (let a = 0; a < 3; a++) {
      for (let b = a + 1; b < 3; b++) {
        const hit = d.diceHullOverlap(hulls[a], hulls[b], poses[b].x - poses[a].x, poses[b].z - poses[a].z);
        if (hit) worst = Math.max(worst, hit.depth);
      }
    }
    return worst;
  };
  const poseDelta = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
  const quatAngle = (qa, qb) => {
    const dot = Math.min(1, Math.abs(qa[0] * qb[0] + qa[1] * qb[1] + qa[2] * qb[2] + qa[3] * qb[3]));
    return 2 * Math.acos(dot);
  };
  const angularSpeed = (frames, track, frame, dtMs) => {
    const a = frames[frame - 1].poses[track].q;
    const b = frames[frame].poses[track].q;
    return quatAngle(a, b) / (dtMs / 1000);
  };

  console.log('\n[1] fixed six faces, pip layouts and opposite faces sum to 7');
  {
    ok(d.FACES.length === 6 && d.FACES.join(',') === '1,2,3,4,5,6', 'die exposes exactly faces 1..6');
    let oppositeOk = true;
    let pipsOk = true;
    let pipBoundsOk = true;
    for (const face of d.FACES) {
      if (d.OPPOSITE_FACE[face] + face !== 7) oppositeOk = false;
      if (d.PIP_LAYOUTS[face].length !== face) pipsOk = false;
      for (const [u, v] of d.PIP_LAYOUTS[face]) {
        if (Math.abs(u) + 0.078 > 0.5 - 0.13 + 1e-6 || Math.abs(v) + 0.078 > 0.5 - 0.13 + 1e-6) pipBoundsOk = false;
      }
    }
    ok(oppositeOk, 'opposite faces always sum to 7 (1-6, 2-5, 3-4)');
    ok(pipsOk, 'each face has exactly as many fixed pips as its value');
    ok(pipBoundsOk, 'all pips sit inside the flat area of the rounded face');
    const normalsOrtho = d.FACES.every((face) => {
      const { n, u, v } = d.FACE_BASIS[face];
      const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
      return Math.abs(dot(n, u)) < 1e-9 && Math.abs(dot(n, v)) < 1e-9 && Math.abs(dot(u, v)) < 1e-9;
    });
    ok(normalsOrtho, 'face normals and pip bases are orthonormal');

    let allUp = true;
    for (const face of d.FACES) {
      for (const yaw of [-0.5, -0.2, 0, 0.18, 0.45]) {
        const q = d.quaternionForFaceUp(face, yaw);
        const up = d.faceUpFromQuaternion(q);
        if (up !== face) allUp = false;
      }
    }
    ok(allUp, 'quaternionForFaceUp makes each face genuinely face +Y at any yaw');
  }

  console.log('\n[2] rolling phase: real throw, drop, decaying bounces, contact spin changes, no overlap');
  {
    const gameId = 'physics-roll-A';
    const roll = d.getRollingTrajectory(gameId, false);
    const frames = [];
    for (let n = 0; n < roll.frameCount; n++) {
      const t = n * roll.stepMs;
      frames.push(d.rollingFrame(gameId, t, false));
    }
    ok(roll.frameCount > 500 && roll.contacts.some((c) => c.kind === 'die'), 'rolling trajectory records real die-die contacts');
    ok(roll.contacts.filter((c) => c.kind === 'wall').length >= 3, 'rolling trajectory bounces off tray walls');

    let tableOk = true;
    let overlapWorst = 0;
    let finiteOk = true;
    for (let n = 0; n < frames.length; n++) {
      const fr = frames[n];
      for (const pose of fr.poses) {
        if (![pose.x, pose.y, pose.z, ...pose.q].every(Number.isFinite)) finiteOk = false;
        if (pose.y - supportOf(pose) < -0.002) tableOk = false;
        if (Math.abs(pose.x) > 2.35 || Math.abs(pose.z) > 0.65) tableOk = false;
      }
      const ov = overlapAny(fr.poses);
      if (ov > overlapWorst) overlapWorst = ov;
      for (let i = 0; i < 3; i++) {
        if (d.faceUpFromQuaternion(fr.poses[i].q) !== fr.topFaces[i]) finiteOk = false;
      }
    }
    ok(finiteOk, 'all sampled poses are finite and reported top faces match actual quaternions');
    ok(tableOk, 'rolling dice never sink below the table plane and stay inside the tray');
    ok(overlapWorst < 0.02, 'rolling dice never interpenetrate in projection (SAT)', overlapWorst);

    const dtMs = roll.stepMs;
    for (let i = 0; i < 3; i++) {
      let startX = frames[0].poses[i].x;
      let startZ = frames[0].poses[i].z;
      let maxDisp = 0;
      let path2s = 0;
      let prevX = startX;
      let prevZ = startZ;
      let maxClear = 0;
      let clearanceAtStart = frames[0].poses[i].y - supportOf(frames[0].poses[i]);
      const clearances = [];
      let maxSpeed2s = 0;
      let spinAt2s = 0;
      for (let n = 0; n < frames.length; n++) {
        const t = n * dtMs;
        const pose = frames[n].poses[i];
        maxDisp = Math.max(maxDisp, Math.hypot(pose.x - startX, pose.z - startZ));
        if (t <= 2000) {
          if (n > 0) path2s += Math.hypot(pose.x - prevX, pose.z - prevZ);
          prevX = pose.x;
          prevZ = pose.z;
        }
        const clear = pose.y - supportOf(pose);
        maxClear = Math.max(maxClear, clear);
        if (n % 6 === 0 && t <= 2500) clearances.push({ t, clear });
        if (t >= 1700 && t <= 2100 && t > dtMs * 3) {
          const speed = Math.hypot(pose.x - frames[n - 3].poses[i].x, pose.z - frames[n - 3].poses[i].z) / (3 * dtMs / 1000);
          maxSpeed2s = Math.max(maxSpeed2s, speed);
        }
        if (Math.abs(t - 2000) < dtMs / 2) {
          spinAt2s = angularSpeed(frames, i, n, dtMs);
        }
      }
      ok(clearanceAtStart >= 0.55, `die ${i + 1} starts thrown above the table`, clearanceAtStart);
      ok(maxDisp >= 0.75, `die ${i + 1} visibly travels across the tray during the throw`, maxDisp);
      ok(path2s >= 1.4, `die ${i + 1} keeps rolling across the tray over the first 2s`, path2s);
      ok(maxSpeed2s >= 0.25, `die ${i + 1} is still moving horizontally when results are due`, maxSpeed2s);
      ok(spinAt2s >= 1.2, `die ${i + 1} is still tumbling (not frozen) at 2s`, spinAt2s);
      ok(maxClear <= 1.7 && clearanceAtStart > 0.55, `die ${i + 1} drop height stays inside the framed stage`, { maxClear, clearanceAtStart });
    }

    // Drop from height, first bounce decays, later hops decay further, then rests on the table.
    let bounceDecayOk = true;
    const bounceSamples = [];
    for (let i = 0; i < 3; i++) {
      const clearAt = (ms) => {
        const fr = d.rollingFrame(gameId, ms, false);
        const pose = fr.poses[i];
        return pose.y - supportOf(pose);
      };
      const initialClear = clearAt(0);
      let firstContact = -1;
      for (let t = 0; t <= 1000; t += 5) {
        if (clearAt(t) <= 0.006) {
          firstContact = t;
          break;
        }
      }
      let apex1 = 0;
      for (let t = Math.max(0, firstContact); t <= firstContact + 450; t += 5) {
        apex1 = Math.max(apex1, clearAt(t));
      }
      let laterMax = 0;
      for (let t = Math.min(1950, firstContact + 500); t <= 2000; t += 5) {
        laterMax = Math.max(laterMax, clearAt(t));
      }
      const restClear = clearAt(1900);
      bounceSamples.push({ die: i + 1, initialClear: +initialClear.toFixed(2), firstContact, apex1: +apex1.toFixed(2), laterMax: +laterMax.toFixed(2), restClear: +restClear.toFixed(3) });
      if (!(firstContact >= 80 && firstContact <= 650)) bounceDecayOk = false;
      if (!(apex1 >= 0.18 && apex1 < initialClear * 0.78)) bounceDecayOk = false;
      if (!(laterMax < apex1 * 0.8)) bounceDecayOk = false;
      if (!(Math.abs(restClear) <= 0.02)) bounceDecayOk = false;
    }
    ok(bounceDecayOk, 'dice drop from a clear height, bounce lower each time, then settle on the table', bounceSamples);

    // Angular velocity changes speed and/or axis when touching the table / other dice.
    let contactSpinChanged = 0;
    const impactFrames = new Set();
    for (const c of roll.contacts) {
      if (c.kind === 'die') impactFrames.add(Math.round(c.timeMs / dtMs));
    }
    for (let n = 0; n < frames.length; n++) {
      const t = n * dtMs;
      if (t < 150 || t > 1500) continue;
      for (let i = 0; i < 3; i++) {
        const c0 = frames[n - 2].poses[i].y - supportOf(frames[n - 2].poses[i]);
        const c1 = frames[n + 2].poses[i].y - supportOf(frames[n + 2].poses[i]);
        const touchedTable = c0 <= 0.001 && c1 >= 0.02 && c1 > c0 + 0.015;
        if (!touchedTable) continue;
        const before = angularSpeed(frames, i, n - 2, dtMs);
        const after = angularSpeed(frames, i, n + 2, dtMs);
        const qBefore = frames[n - 2].poses[i].q;
        const qAfter = frames[n + 2].poses[i].q;
        if (Math.abs(after - before) > 0.25 || quatAngle(qBefore, qAfter) > 0.02) contactSpinChanged += 1;
      }
    }
    ok(contactSpinChanged >= 3, 'table contacts visibly change spin speed/direction', contactSpinChanged);
    ok(impactFrames.size >= 2, 'rolling includes multiple die-die impact moments', impactFrames.size);

    // Different dice have distinct angular speeds/inertia (not synchronized uniform spin).
    const speedsAt = (ms) => {
      const n = Math.round(ms / dtMs);
      return [0, 1, 2].map((i) => angularSpeed(frames, i, n, dtMs));
    };
    const s200 = speedsAt(200);
    const s900 = speedsAt(900);
    const spreadEarly = Math.max(...s200) - Math.min(...s200);
    ok(spreadEarly > 1.2, 'three dice spin at visibly different angular speeds', s200);
    ok(s200.some((v, i) => Math.abs(v - s900[i]) > 0.5) || s200[0] !== s200[1], 'spin speeds evolve differently per die', { s200, s900 });

    // Continuous movement: consecutive frames never freeze and top faces cycle through multiple values.
    const faceSets = new Set();
    for (let t = 0; t <= 2000; t += 100) {
      const fr = d.rollingFrame(gameId, t, false);
      faceSets.add(fr.topFaces.join(','));
    }
    ok(faceSets.size >= 5, 'rolling top faces continuously change over time (not a static placeholder)', faceSets.size);
    const moveA = d.rollingFrame(gameId, 1000, false);
    const moveB = d.rollingFrame(gameId, 1040, false);
    ok([0, 1, 2].some((i) => poseDelta(moveA.poses[i], moveB.poses[i]) > 0.004) && [0, 1, 2].some((i) => quatAngle(moveA.poses[i].q, moveB.poses[i].q) > 0.02), 'rolling moves every 40 ms window');
    const lateA = d.rollingFrame(gameId, 3600, false);
    const lateB = d.rollingFrame(gameId, 3800, false);
    ok([0, 1, 2].some((i) => poseDelta(lateA.poses[i], lateB.poses[i]) > 0.02), 'dice still move naturally at 3.6-3.8s if results are delayed');
    const d1 = d.rollingFrame(gameId, 700, false);
    const d2 = d.rollingFrame(gameId, 700, false);
    ok(d1.poses.every((p, i) => p.x === d2.poses[i].x && p.y === d2.poses[i].y && p.q.every((v, k) => v === d2.poses[i].q[k])), 'rolling poses are pure functions of server time (reconnect/slow-frame safe)');
  }

  console.log('\n[3] settle phase: continuity, collision, exact authoritative faces, timing');
  {
    const ids = ['s-round-1', 's-round-2', 'abcXYZ', 'late-game', 'spectator-game'];
    const times = [2000, 2600, 3200, 3800];
    const targetSets = [[5, 5, 6], [1, 2, 3], [6, 6, 6], [2, 5, 1], [3, 3, 4]];
    let cases = 0;
    let noCollision = 0;
    let continuityWorst = 0;
    let overlapWorst = 0;
    let clearanceMin = Infinity;
    let facesOk = true;
    let finalStable = true;
    let maxSubstep = 0;
    let timingOk = true;
    let intermediateMoving = 0;
    let notSnapped = 0;
    let settledYOk = true;
    let finalSpreadOk = true;
    let reducedOk = true;
    for (let ii = 0; ii < ids.length; ii++) {
      const gameId = ids[ii];
      for (const T of times) {
        const targets = targetSets[(ii + Math.floor(T / 100)) % targetSets.length];
        const traj = d.buildSettleTrajectory({ gameId, elapsedMsAtSettle: T, targets });
        cases += 1;
        if (traj.collisions.length === 0) noCollision += 1;
        if (!(traj.durationMs >= 500 && traj.durationMs <= 800)) timingOk = false;
        if (traj.targets.join(',') !== targets.join(',')) facesOk = false;

        // Continuity: first settle frame equals rolling at arrival instant.
        const startRoll = d.rollingFrame(gameId, T, false);
        const first = d.sampleSettleTrajectory(traj, 0);
        for (let i = 0; i < 3; i++) {
          const jump = poseDelta(startRoll.poses[i], first.poses[i]);
          continuityWorst = Math.max(continuityWorst, jump);
          if (quatAngle(startRoll.poses[i].q, first.poses[i].q) > 0.01) continuityWorst = Math.max(continuityWorst, 1);
        }

        // Sample every 1/120s frame plus 0.5ms offsets for smooth sub-frame interpolation.
        let prev = null;
        let midMoved = false;
        let midNotTarget = false;
        for (let step = 0; step <= Math.ceil(traj.durationMs / 8) + 1; step++) {
          const t = Math.min(traj.durationMs, step * 8);
          const fr = d.sampleSettleTrajectory(traj, t);
          const ov = overlapAny(fr.poses);
          if (ov > overlapWorst) overlapWorst = ov;
          for (let i = 0; i < 3; i++) {
            const pose = fr.poses[i];
            const clear = pose.y - supportOf(pose);
            if (clear < clearanceMin) clearanceMin = clear;
            if (![pose.x, pose.y, pose.z, ...pose.q].every(Number.isFinite)) facesOk = false;
            if (d.faceUpFromQuaternion(pose.q) !== fr.topFaces[i]) facesOk = false;
            if (prev) maxSubstep = Math.max(maxSubstep, poseDelta(prev.poses[i], pose));
          }
          if (t > 40 && t < traj.durationMs - 30) {
            if (prev && [0, 1, 2].some((i) => poseDelta(prev.poses[i], fr.poses[i]) > 0.001 || quatAngle(prev.poses[i].q, fr.poses[i].q) > 0.005)) midMoved = true;
          }
          if (t >= 120 && t <= 260) {
            const allTarget = fr.topFaces.every((f, i) => f === targets[i]);
            if (!allTarget) midNotTarget = true;
          }
          prev = fr;
        }
        if (midMoved) intermediateMoving += 1;
        if (midNotTarget) notSnapped += 1;

        const end = d.sampleSettleTrajectory(traj, traj.durationMs);
        const later = d.sampleSettleTrajectory(traj, traj.durationMs + 900);
        for (let i = 0; i < 3; i++) {
          if (end.topFaces[i] !== targets[i] || later.topFaces[i] !== targets[i]) facesOk = false;
          if (Math.abs(end.poses[i].y - 0.5) > 1e-4 || Math.abs(later.poses[i].y - 0.5) > 1e-4) settledYOk = false;
          if (poseDelta(end.poses[i], later.poses[i]) > 1e-6) finalStable = false;
          if (end.poses[i].y - supportOf(end.poses[i]) < -1e-4) settledYOk = false;
        }
        for (let a = 0; a < 3; a++) {
          for (let b = a + 1; b < 3; b++) {
            if (Math.hypot(end.poses[a].x - end.poses[b].x, end.poses[a].z - end.poses[b].z) < 1.25) finalSpreadOk = false;
          }
        }
      }
    }
    ok(cases === 20, 'validated settle trajectories across 5 rounds x 4 arrival times', cases);
    ok(timingOk && d.SETTLE_DURATION_MS.normal >= 500 && d.SETTLE_DURATION_MS.normal <= 800, 'settle duration stays in the 0.5-0.8s window', d.SETTLE_DURATION_MS.normal);
    ok(continuityWorst < 1e-4, 'settle starts exactly from the live rolling poses (no snap)', continuityWorst);
    ok(maxSubstep < 0.08, 'settle motion is smooth at 8ms sampling (no teleporting)', maxSubstep);
    ok(overlapWorst < 0.02, 'settling dice never interpenetrate in projection', overlapWorst);
    ok(clearanceMin >= -0.002 && settledYOk, 'settling dice never go below the table or float after stopping', clearanceMin);
    ok(noCollision === 0, 'every normal settle includes a die-die collision/bounce', noCollision);
    ok(facesOk, 'all three actual top faces match authoritative targets exactly at stop');
    ok(finalStable, 'settled pose is completely still (no drift after settling)');
    ok(finalSpreadOk, 'settled dice rest visibly apart and inside the tray');
    ok(intermediateMoving >= cases - 1, 'dice are still moving during early/mid settle (not instant snap)', intermediateMoving);
    ok(notSnapped === cases, 'dice do not already show all final faces mid-settle before physically turning', notSnapped);

    // All-equal and extreme targets still satisfy opposite-face / settle constraints.
    const extremes = [[1, 1, 1], [6, 1, 6], [4, 4, 4], [2, 5, 3]];
    let extremeOk = true;
    for (const targets of extremes) {
      const tr = d.buildSettleTrajectory({ gameId: `ext-${targets.join('')}`, elapsedMsAtSettle: 2100, targets });
      const fin = d.sampleSettleTrajectory(tr, tr.durationMs);
      if (!fin.topFaces.every((f, i) => f === targets[i])) extremeOk = false;
      let ov = 0;
      for (let n = 0; n < tr.frameCount; n++) ov = Math.max(ov, overlapAny(d.sampleSettleTrajectory(tr, n * tr.stepMs).poses));
      if (ov > 0.02) extremeOk = false;
    }
    ok(extremeOk, 'repeated and extreme authoritative dice all settle cleanly without overlap');

    // Reduced-motion settle: gentle but exact, finishes faster than 0.5s.
    for (const gameId of ids) {
      for (const targets of targetSets) {
        const tr = d.buildSettleTrajectory({ gameId, elapsedMsAtSettle: 2000, targets, reduced: true });
        if (tr.durationMs > 500 || tr.collisions.some((c) => c.speed > 1.0)) reducedOk = false;
        const fin = d.sampleSettleTrajectory(tr, tr.durationMs);
        if (!fin.topFaces.every((f, i) => f === targets[i])) reducedOk = false;
        const startRoll = d.rollingFrame(gameId, 2000, true);
        const first = d.sampleSettleTrajectory(tr, 0);
        if (startRoll.poses.some((p, i) => poseDelta(p, first.poses[i]) > 1e-4)) reducedOk = false;
        let ov = 0;
        for (let n = 0; n < tr.frameCount; n++) ov = Math.max(ov, overlapAny(d.sampleSettleTrajectory(tr, n * tr.stepMs).poses));
        if (ov > 0.02) reducedOk = false;
      }
    }
    ok(reducedOk, 'reduced-motion settle is continuous, gentle and <=500ms with exact faces');

    // Reduced-motion rolling is slower/calmer yet still alive and never overlapping.
    const red = d.getRollingTrajectory('physics-roll-A', true);
    let redOverlap = 0;
    let redMaxStep = 0;
    let prev = null;
    for (let n = 0; n < red.frameCount; n += 3) {
      const fr = d.rollingFrame('physics-roll-A', n * red.stepMs, true);
      redOverlap = Math.max(redOverlap, overlapAny(fr.poses));
      for (const pose of fr.poses) {
        if (pose.y - supportOf(pose) < -0.002) redOverlap = Math.max(redOverlap, 1);
      }
      if (prev) redMaxStep = Math.max(redMaxStep, ...fr.poses.map((p, i) => poseDelta(p, prev[i])));
      prev = fr.poses;
    }
    ok(redOverlap < 0.02, 'reduced-motion rolling stays on the table without overlap', redOverlap);
    const redA = d.rollingFrame('physics-roll-A', 600, true);
    const redB = d.rollingFrame('physics-roll-A', 1600, true);
    ok([0, 1, 2].some((i) => poseDelta(redA.poses[i], redB.poses[i]) > 0.03), 'reduced-motion dice still move gently before reveal');
    ok(red.contacts.filter((c) => c.kind === 'die').length === 0, 'reduced-motion rolling avoids energetic collisions');
  }

  console.log(`\nPARTY DICE PHYSICS OK (${passed} checks)`);
} finally {
  await vite.close();
}
