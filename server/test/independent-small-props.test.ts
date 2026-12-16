// 独立小物回归：伞旁保温箱/浴巾、栈道小灯柱、码头系船柱/小石柱、沙滩贝壳/海星/草丛、
// 公园花丛、草地小雏菊与糖果石都是独立可吞 prop，保持原坐标/朝向/高度，单机与联机同图，
// 不进入小物滚动补给/单机刷新池；真实移动输入可逐件吞掉并保留相邻件。

import test from 'node:test';
import assert from 'node:assert/strict';
import type { EntityDef } from '../../src/game/sim/types';
import type { NetEvent, RoundLayout as NetRoundLayout } from '../../shared/protocol';
import { FIXED_DT, MAX_RADIUS, START_RADIUS, growthArea } from '../../src/game/sim/constants';
import { BLOCKS, PIER_CENTER, PLAY_BOUNDS, surfaceY } from '../../src/game/sim/layout';
import { generateMap, validateMap } from '../../src/game/sim/mapgen';
import { Simulation } from '../../src/game/sim/simulation';
import {
  BEACH_DECOR,
  BOARDWALK_POSTS,
  PIER_BOLLARDS,
  PIER_POSTS,
  SMALL_DECOR_META,
  SMALL_DECOR_VARIANTS,
  STARFISH,
  candyStoneSpecs,
  grassDaisySpecs,
  isSmallDecorVariant,
  parkFlowerSpecs,
  umbrellaCompanionSpecs,
  type SmallDecorSpec,
  type SmallDecorVariant,
} from '../../src/game/sim/smallProps';
import { buildRoundLayout } from '../src/layout';
import { Match } from '../src/match';
import { balancedGrowthArea } from '../src/balance';
import { isLowScorePropDef } from '../src/supply';
import { isRenewableProp } from '../../src/game/sim/renewal';
import { place, testSeat } from './helpers';

const SEED = 0x51a7c0de;
const SEEDS = [SEED, 4024384143, 12345, 4242] as const;
const EPS = 1e-9;

function dist(ax: number, az: number, bx: number, bz: number): number {
  return Math.hypot(ax - bx, az - bz);
}

function eatReach(holeR: number, def: { size: number }): number {
  return holeR + def.size * 0.28;
}

function eatable(holeR: number, def: { size: number }): boolean {
  return def.size <= holeR + EPS;
}

function inBounds(x: number, z: number, margin = 0): boolean {
  return (
    x >= PLAY_BOUNDS.minX + margin &&
    x <= PLAY_BOUNDS.maxX - margin &&
    z >= PLAY_BOUNDS.minZ + margin &&
    z <= PLAY_BOUNDS.maxZ - margin
  );
}

function smallDecor(layout: { entities: readonly EntityDef[] }, variant?: string): EntityDef[] {
  return layout.entities.filter(
    (d) => d.kind === 'prop' && isSmallDecorVariant(d.variant) && (!variant || d.variant === variant),
  );
}

function atSpec(layout: { entities: readonly EntityDef[] }, spec: SmallDecorSpec): EntityDef | undefined {
  return layout.entities.find(
    (d) =>
      d.kind === 'prop' &&
      d.variant === spec.variant &&
      Math.abs(d.x - spec.x) < 1e-6 &&
      Math.abs(d.z - spec.z) < 1e-6,
  );
}

function assertSpecEntity(def: EntityDef, spec: SmallDecorSpec, label: string): void {
  const meta = SMALL_DECOR_META[spec.variant];
  assert.equal(def.kind, 'prop', `${label}: kind`);
  assert.equal(def.variant, spec.variant, `${label}: variant`);
  assert.equal(def.routeId, undefined, `${label}: static`);
  assert.equal(def.size, meta.size, `${label}: size`);
  assert.equal(def.score, meta.score, `${label}: score`);
  assert.equal(def.solidR, meta.solidR, `${label}: solidR`);
  assert.ok(Math.abs(def.rotY - spec.rotY) < 1e-9, `${label}: rotY`);
  assert.equal(def.color, spec.color, `${label}: color`);
  assert.equal(def.color2, spec.color2, `${label}: color2`);
  assert.equal(def.accent, spec.accent, `${label}: accent`);
  assert.equal(def.baseY, surfaceY(spec.x, spec.z), `${label}: baseY`);
  assert.ok(inBounds(def.x, def.z, 0), `${label}: inside PLAY_BOUNDS`);
}

// ---------------------------------------------------------------------------
// Single-player / online trial helpers
// ---------------------------------------------------------------------------

function resetSingle(
  sim: Simulation,
  active: readonly EntityDef[],
  player: { x: number; z: number; r: number },
): void {
  const activeIds = new Set(active.map((d) => d.id));
  for (const def of sim.layout.entities) {
    const st = sim.state.entities[def.id];
    if (activeIds.has(def.id)) {
      Object.assign(st, {
        active: true,
        x: def.x,
        z: def.z,
        rotY: def.rotY,
        respawnAt: 0,
        grabbed: false,
        bumpAt: 0,
      });
    } else {
      st.active = false;
      st.respawnAt = Infinity;
      st.grabbed = false;
      st.bumpAt = 0;
    }
  }
  for (const p of Object.values(sim.state.pickups)) {
    p.active = false;
    p.respawnAt = Infinity;
  }
  for (const h of sim.state.holes) {
    if (h.isHuman) continue;
    h.alive = false;
    h.respawnAt = 99999;
    h.vx = 0;
    h.vz = 0;
    h.ai = undefined;
  }
  const s = sim.state;
  s.now = 0;
  s.timeLeft = s.duration;
  s.phase = 'playing';
  s.goldRushActive = false;
  s.goldRushTriggered = false;
  s.goldRushEndsAt = 0;
  s.landmarksEaten = 0;
  s.lastTickSecond = 99;
  s.result = null;
  s.lateWarned = false;
  s.lateSpawned = false;
  s.rngState = 0x13572468;
  const p = s.holes.find((h) => h.isHuman)!;
  Object.assign(p, {
    x: player.x,
    z: player.z,
    vx: 0,
    vz: 0,
    r: player.r,
    alive: true,
    respawnAt: 0,
    shieldUntil: 1e9,
    score: 0,
    combo: 0,
    comboUntil: 0,
    magnetUntil: 0,
    boostUntil: 0,
    doubleUntil: 0,
    level: 0,
    eaten: 0,
  });
}

function resetOnline(
  match: Match,
  layout: NetRoundLayout,
  active: readonly EntityDef[],
  player: { x: number; z: number; r: number },
): void {
  const activeIds = new Set(active.map((d) => d.id));
  for (const def of layout.entities) {
    const st = match.entities[def.id];
    if (activeIds.has(def.id)) {
      Object.assign(st, { active: true, x: def.x, z: def.z, rotY: def.rotY, respawnAt: 0 });
    } else {
      st.active = false;
      st.respawnAt = 0;
    }
  }
  for (const p of Object.values(match.pickups)) {
    p.active = false;
    p.respawnAt = 0;
  }
  const a = match.seats[0];
  a.x = player.x;
  a.z = player.z;
  a.vx = 0;
  a.vz = 0;
  a.r = player.r;
  a.alive = true;
  a.respawnAt = 0;
  a.shieldUntil = 1e9;
  a.score = 0;
  a.combo = 0;
  a.comboUntil = 0;
  a.magnetUntil = 0;
  a.boostUntil = 0;
  a.doubleUntil = 0;
  a.level = 0;
  a.eaten = 0;
  a.ai = null;
  a.aiControlled = false;
  a.offline = false;
  a.lastInputFrame = null;
  a.inputDx = 0;
  a.inputDz = 0;
  const b = match.seats[1];
  b.x = 0;
  b.z = 0;
  b.vx = 0;
  b.vz = 0;
  b.r = 1;
  b.alive = false;
  b.respawnAt = 0;
  b.shieldUntil = 0;
  b.score = 0;
  b.combo = 0;
  b.comboUntil = 0;
  b.eaten = 0;
  b.ai = null;
  b.aiControlled = false;
  b.offline = false;
  b.lastInputFrame = null;
  b.inputDx = 0;
  b.inputDz = 0;
}

/** 找一条从边界内出发、直线接近目标且全程不进入同组其他可吞物范围的移动路线。 */
function planMoveApproach(
  target: EntityDef,
  group: readonly EntityDef[],
  holeR: number,
): { startX: number; startZ: number; moveX: number; moveZ: number } {
  const reachSelf = eatReach(holeR, target);
  const startDist = reachSelf + 1.25;
  // Stop at the first safe contact band just inside the target reach (a 1/60s
  // movement step can cross the threshold by ~0.15), not at the target centre.
  const endDist = Math.max(0, reachSelf - 0.18);
  const rAfter = Math.min(MAX_RADIUS, Math.sqrt(holeR * holeR + growthArea(target.size)));
  const others = group.filter((d) => d.id !== target.id);
  const dirs: Array<{ x: number; z: number }> = [];
  for (const o of others) {
    const vx = o.x - target.x;
    const vz = o.z - target.z;
    const len = Math.hypot(vx, vz);
    if (len < EPS) continue;
    dirs.push({ x: -vx / len, z: -vz / len }, { x: -vz / len, z: vx / len }, { x: vz / len, z: -vx / len });
  }
  for (let k = 0; k < 36; k++) {
    const a = (k * Math.PI * 2) / 36;
    dirs.push({ x: Math.cos(a), z: Math.sin(a) });
  }
  for (const d of dirs) {
    const len = Math.hypot(d.x, d.z);
    if (len < EPS) continue;
    const dx = d.x / len;
    const dz = d.z / len;
    let safe = true;
    for (let i = 0; i <= 64 && safe; i++) {
      const t = i / 64;
      const off = startDist + (endDist - startDist) * t;
      const px = target.x + dx * off;
      const pz = target.z + dz * off;
      if (!inBounds(px, pz, 0.03)) {
        safe = false;
        break;
      }
      for (const o of others) {
        const checkR = eatable(holeR, o) ? Math.max(holeR, rAfter) : rAfter;
        if (!eatable(checkR, o)) continue;
        if (dist(px, pz, o.x, o.z) <= eatReach(checkR, o) + EPS) {
          safe = false;
          break;
        }
      }
    }
    if (!safe) continue;
    return {
      startX: target.x + dx * startDist,
      startZ: target.z + dz * startDist,
      moveX: -dx,
      moveZ: -dz,
    };
  }
  throw new Error(`no safe approach for ${target.id}`);
}

// ---------------------------------------------------------------------------
// 1. Layout / metadata / placement regression
// ---------------------------------------------------------------------------

test('独立小物目录：原坐标/朝向/高度/元数据、单机联机一致、不采低分补给/刷新池、不与其它实体重叠', () => {
  for (const seed of SEEDS) {
    const map = generateMap(seed);
    const online = buildRoundLayout(seed);
    assert.deepEqual(validateMap(map), [], `seed ${seed} validateMap`);
    const variantsSeen = new Set<string>();
    for (const variant of SMALL_DECOR_VARIANTS) {
      if (smallDecor(map, variant).length > 0) variantsSeen.add(variant);
    }
    assert.ok(variantsSeen.size >= 8, `seed ${seed} should contain most small decor types: ${[...variantsSeen]}`);
    // All fixed accessible groups keep their original authoritative coordinates.
    for (const spec of BOARDWALK_POSTS) {
      const d = atSpec(map, spec);
      assert.ok(d, `seed ${seed} missing boardwalk post at (${spec.x},${spec.z})`);
      assertSpecEntity(d!, spec, `seed ${seed} boardwalk_post`);
    }
    for (const spec of PIER_BOLLARDS) {
      const d = atSpec(map, spec);
      assert.ok(d, `seed ${seed} missing pier bollard at (${spec.x.toFixed(2)},${spec.z.toFixed(2)})`);
      assertSpecEntity(d!, spec, `seed ${seed} pier_bollard`);
    }
    assert.equal(PIER_BOLLARDS.length, 7, 'all 7 pier bollards are independent entities');
    assert.equal(smallDecor(map, 'pier_bollard').length, 7, 'no pier bollard left static/duplicated');
    for (let i = 0; i < PIER_BOLLARDS.length; i++) {
      const b = PIER_BOLLARDS[i];
      assert.ok(inBounds(b.x, b.z, 0.25), `pier bollard ${i} must be inside playable bound with margin`);
      assert.ok(Math.hypot(b.x - PIER_CENTER.x, b.z - PIER_CENTER.z) <= PIER_CENTER.r - 0.1, `pier bollard ${i} stays on pier`);
      assert.ok(Math.hypot(b.x - PIER_CENTER.x, b.z - PIER_CENTER.z) >= 3.42, `pier bollard ${i} clears lighthouse plinth`);
      for (let j = i + 1; j < PIER_BOLLARDS.length; j++) {
        const o = PIER_BOLLARDS[j];
        assert.ok(dist(b.x, b.z, o.x, o.z) >= 1.5, `pier bollards ${i}/${j} keep clear spacing`);
      }
    }
    if (seed === SEED) {
      for (const spec of PIER_POSTS) {
        const d = atSpec(map, spec);
        assert.ok(d, `seed ${seed} missing pier stone post`);
        assertSpecEntity(d!, spec, `seed ${seed} pier_post`);
      }
    }
    for (const spec of STARFISH) {
      const d = atSpec(map, spec);
      assert.ok(d, `seed ${seed} missing starfish at (${spec.x},${spec.z})`);
      assertSpecEntity(d!, spec, `seed ${seed} starfish`);
    }
    for (const spec of parkFlowerSpecs()) {
      const d = atSpec(map, spec);
      assert.ok(d, `seed ${seed} missing park flower at (${spec.x.toFixed(2)},${spec.z.toFixed(2)})`);
      assertSpecEntity(d!, spec, `seed ${seed} park_flower`);
    }
    // Beach decor / candy stones / daisies are subsets of the original fixed formulas
    // (only items overlapping another solid entity or spawn/lane clearance are omitted).
    const expectedBeach = new Map(BEACH_DECOR.map((s) => [`${s.variant}:${s.x.toFixed(4)},${s.z.toFixed(4)}`, s]));
    for (const d of smallDecor(map).filter((x) => x.variant === 'beach_shell' || x.variant === 'grass_tuft')) {
      const key = `${d.variant}:${d.x.toFixed(4)},${d.z.toFixed(4)}`;
      const spec = expectedBeach.get(key);
      assert.ok(spec, `seed ${seed} ${d.id} not from original beach decor formula`);
      assertSpecEntity(d, spec!, `seed ${seed} ${d.variant}`);
    }
    const sweetId = Object.keys(map.blockThemes).find((id) => map.blockThemes[id] === 'sweet')!;
    const sweetBlock = BLOCKS.find((b) => b.id === sweetId)!;
    const candySpecs = new Map(
      candyStoneSpecs({ x: (sweetBlock.x0 + sweetBlock.x1) / 2, z: (sweetBlock.z0 + sweetBlock.z1) / 2 }).map((s) => [
        `${s.x.toFixed(4)},${s.z.toFixed(4)}`,
        s,
      ]),
    );
    for (const d of smallDecor(map, 'candy_stone')) {
      const spec = candySpecs.get(`${d.x.toFixed(4)},${d.z.toFixed(4)}`);
      assert.ok(spec, `seed ${seed} ${d.id} not from original candy ring formula`);
      assertSpecEntity(d, spec!, `seed ${seed} candy_stone`);
    }
    const daisySpecs = new Map<string, SmallDecorSpec>();
    for (const b of BLOCKS) {
      if (map.blockThemes[b.id] !== 'grass') continue;
      for (const s of grassDaisySpecs(b)) daisySpecs.set(`${s.x.toFixed(4)},${s.z.toFixed(4)}`, s);
    }
    for (const d of smallDecor(map, 'grass_daisy')) {
      const spec = daisySpecs.get(`${d.x.toFixed(4)},${d.z.toFixed(4)}`);
      assert.ok(spec, `seed ${seed} ${d.id} not from original grass daisy formula`);
      assertSpecEntity(d, spec!, `seed ${seed} grass_daisy`);
    }

    // Umbrella towels/coolers are separate entities at exact old local offsets/rotations.
    const umbrellas = map.entities.filter((d) => d.kind === 'prop' && d.variant === 'umbrella');
    assert.equal(umbrellas.length, 6, `seed ${seed} umbrellas`);
    for (const u of umbrellas) {
      const companions = umbrellaCompanionSpecs({
        x: u.x,
        z: u.z,
        rotY: u.rotY,
        color: u.color,
        color2: u.color2,
      });
      assert.equal(companions.length, 2);
      for (const spec of companions) {
        const d = atSpec(map, spec);
        if (!d) {
          // Only omitted when the exact old offset would interpenetrate another solid prop/tree.
          const meta = SMALL_DECOR_META[spec.variant];
          const conflict = [
            ...map.entities.filter((x) => x.kind === 'prop' && x.id !== u.id),
            ...map.entities.filter((x) => x.kind === 'tree'),
          ].some((x) => dist(x.x, x.z, spec.x, spec.z) < x.solidR + meta.solidR - 1e-6);
          assert.ok(conflict, `seed ${seed} ${u.id} companion ${spec.variant} missing without overlap conflict`);
          continue;
        }
        assertSpecEntity(d!, spec, `seed ${seed} ${u.id} ${spec.variant}`);
      }
    }
    for (const u of umbrellas) {
      const specs = umbrellaCompanionSpecs({ x: u.x, z: u.z, rotY: u.rotY, color: u.color, color2: u.color2 });
      assert.ok(atSpec(map, specs[0]), `seed ${seed} ${u.id} missing towel`);
      assert.ok(atSpec(map, specs[1]), `seed ${seed} ${u.id} missing cooler`);
    }

    const decor = smallDecor(map);
    assert.ok(decor.length >= 90, `seed ${seed} small decor count ${decor.length}`);
    const ids = new Set<string>();
    for (const d of decor) {
      assert.equal(ids.has(d.id), false, `duplicate small decor id ${d.id}`);
      ids.add(d.id);
      assert.equal(isLowScorePropDef(d), false, `${d.id} must stay out of online supply pool`);
      assert.equal(isRenewableProp(d), false, `${d.id} must stay out of single renewal pool`);
      assert.ok(d.score > 0 && d.size > 0 && d.size <= START_RADIUS + EPS, `${d.id} valid swallow metadata`);
    }
    // No same-position conflict / interpenetration with any other solid entity.
    for (let i = 0; i < decor.length; i++) {
      const a = decor[i];
      for (let j = i + 1; j < decor.length; j++) {
        const b = decor[j];
        assert.ok(
          dist(a.x, a.z, b.x, b.z) >= a.solidR + b.solidR - 1e-6,
          `seed ${seed} small decor overlap ${a.id}/${b.id}`,
        );
      }
      for (const other of map.entities) {
        if (other.id === a.id) continue;
        if (other.kind === 'prop') {
          assert.ok(
            dist(a.x, a.z, other.x, other.z) >= a.solidR + other.solidR - 1e-6,
            `seed ${seed} ${a.id} overlaps prop ${other.id}`,
          );
        } else if (other.kind === 'tree') {
          assert.ok(dist(a.x, a.z, other.x, other.z) >= 0.34 + a.solidR - 1e-6, `seed ${seed} ${a.id} overlaps tree ${other.id}`);
        } else if (other.kind === 'landmark') {
          const lr = other.variant === 'landmark_ferris' ? 3.6 : other.variant === 'landmark_cupcake' ? 3.2 : 3.15;
          assert.ok(dist(a.x, a.z, other.x, other.z) >= lr + a.solidR - 1e-6, `seed ${seed} ${a.id} overlaps landmark`);
        } else if (other.kind === 'house' || other.kind === 'building' || other.kind === 'tall') {
          const dx = Math.max(Math.abs(a.x - other.x) - (other.w ?? 4) / 2, 0);
          const dz = Math.max(Math.abs(a.z - other.z) - (other.d ?? 4) / 2, 0);
          assert.ok(Math.hypot(dx, dz) >= a.solidR - 1e-6, `seed ${seed} ${a.id} overlaps building ${other.id}`);
        }
      }
    }

    // Single-player map and online friend-room layout carry the exact same small decor defs.
    for (const d of decor) {
      const od = online.entities.find((x) => x.id === d.id);
      assert.ok(od, `seed ${seed} online missing ${d.id}`);
      assert.equal(isSmallDecorVariant(od!.variant), true, `seed ${seed} online ${d.id} variant`);
      for (const key of ['kind', 'variant', 'x', 'z', 'rotY', 'size', 'score', 'solidR', 'baseY', 'color', 'color2', 'accent'] as const) {
        assert.equal(od![key], d[key], `seed ${seed} online ${d.id} ${key}`);
      }
    }
    const onlineDecorCount = smallDecor(online).length;
    assert.equal(onlineDecorCount, decor.length, `seed ${seed} single/online small decor counts match`);
  }
});

// ---------------------------------------------------------------------------
// 2. Umbrella / cooler / towel + contiguous posts: real movement & scoring
// ---------------------------------------------------------------------------

function firstUmbrellaGroup(layout: { entities: readonly EntityDef[] }): EntityDef[] {
  for (const u of layout.entities.filter((d) => d.kind === 'prop' && d.variant === 'umbrella')) {
    const specs = umbrellaCompanionSpecs({ x: u.x, z: u.z, rotY: u.rotY, color: u.color, color2: u.color2 });
    const towel = atSpec(layout, specs[0]);
    const cooler = atSpec(layout, specs[1]);
    if (towel && cooler) return [u, towel, cooler];
  }
  throw new Error('no umbrella with both towel and cooler');
}

test('伞/毛巾/保温箱与连续码头系船柱：真实移动逐件吞、邻件保留、分数成长与单机/联机一致', () => {
  const map = generateMap(SEED);
  const online = buildRoundLayout(SEED);
  const groups = [
    { name: 'umbrella-set', defs: firstUmbrellaGroup(map) },
    { name: 'pier-bollards', defs: map.entities.filter((d) => d.kind === 'prop' && d.variant === 'pier_bollard') },
  ];
  assert.equal(groups[0].defs.length, 3);
  assert.equal(groups[0].defs[1].variant, 'beach_towel');
  assert.equal(groups[0].defs[2].variant, 'beach_cooler');
  assert.equal(groups[1].defs.length, 7, 'all 7 pier bollards are independently swallowable');

  const sim = new Simulation('race', 'playing', { mapSeed: SEED, rngSeed: 0x2468ace });
  let singleSeq = 0;
  for (const group of groups) {
    for (const target of group.defs) {
      const r = target.size;
      const approach = planMoveApproach(target, group.defs, r);
      resetSingle(sim, group.defs, { x: approach.startX, z: approach.startZ, r });
      const beforePos = new Map(group.defs.filter((d) => d.id !== target.id).map((d) => [d.id, { x: d.x, z: d.z }]));
      let eaten = false;
      const events: Extract<ReturnType<Simulation['step']>[number], { type: 'eat' }>[] = [];
      for (let i = 0; i < 180 && !eaten; i++) {
        const evs = sim.step(FIXED_DT, {
          player: { seq: ++singleSeq, moveX: approach.moveX, moveZ: approach.moveZ },
        });
        for (const ev of evs) {
          if (ev.type !== 'eat') continue;
          events.push(ev);
          if (ev.entityId === target.id) eaten = true;
        }
      }
      assert.ok(eaten, `单机 ${group.name} ${target.id} should be swallowed by real movement`);
      assert.deepEqual(events.map((e) => e.entityId), [target.id], `单机 ${group.name} ${target.id} must not swallow neighbors`);
      const ev = events[0];
      assert.equal(ev.kind, 'prop');
      assert.equal(ev.variant, target.variant);
      assert.equal(ev.size, target.size);
      assert.equal(ev.basePoints, target.score);
      assert.equal(ev.points, target.score);
      assert.equal(ev.multiplier, 1);
      assert.ok(Math.abs(ev.x - target.x) < 1e-6 && Math.abs(ev.z - target.z) < 1e-6);
      const p = sim.state.holes.find((h) => h.isHuman)!;
      assert.ok(inBounds(p.x, p.z, 0), `单机 ${group.name} ${target.id} 吞食站位必须在合法洞心边界内`);
      assert.equal(p.score, target.score);
      assert.equal(p.eaten, 1);
      const expectedR = Math.min(MAX_RADIUS, Math.sqrt(r * r + growthArea(target.size)));
      assert.ok(Math.abs(p.r - expectedR) < 1e-9, `单机成长半径 ${p.r} != ${expectedR}`);
      assert.equal(sim.state.entities[target.id].active, false);
      for (const [id, pos] of beforePos) {
        const st = sim.state.entities[id];
        assert.equal(st.active, true, `单机邻居 ${id} must remain active`);
        assert.equal(st.x, pos.x);
        assert.equal(st.z, pos.z);
      }
    }
  }

  // Online Match: same groups, real move inputs, delta state and balanced growth.
  const match = new Match({
    roomId: 'ITEMSRM',
    matchId: 'm_SMALL_PROPS',
    seed: SEED,
    layout: online,
    seats: [testSeat('A'), testSeat('B')],
    supplyEnabled: false,
  });
  let frame = 0;
  const onlineDefs = online.entities as unknown as EntityDef[];
  for (const group of groups) {
    const netGroup = group.defs.map((d) => onlineDefs.find((x) => x.id === d.id)!);
    assert.ok(netGroup.every(Boolean));
    for (let gi = 0; gi < group.defs.length; gi++) {
      const target = netGroup[gi];
      const r = target.size;
      const approach = planMoveApproach(target, netGroup, r);
      resetOnline(match, online, netGroup, { x: approach.startX, z: approach.startZ, r });
      let eaten = false;
      const events: Extract<NetEvent, { type: 'eat' }>[] = [];
      const witnessedChanged: Array<[string, boolean]> = [];
      for (let i = 0; i < 180 && !eaten; i++) {
        const out = match.stepFrame(frame++, {
          A: { moveX: approach.moveX, moveZ: approach.moveZ },
          B: { moveX: 0, moveZ: 0 },
        });
        for (const ev of out.events) {
          if (ev.type !== 'eat') continue;
          events.push(ev);
          if (ev.entityId === target.id) eaten = true;
        }
        if (eaten) {
          for (const ce of out.changedEntities) witnessedChanged.push([ce.id, ce.active]);
        }
      }
      assert.ok(eaten, `联机 ${group.name} ${target.id} should be swallowed by real movement`);
      assert.deepEqual(events.map((e) => e.entityId), [target.id], `联机 ${group.name} ${target.id} must not swallow neighbors`);
      const ev = events[0];
      assert.equal(ev.variant, target.variant);
      assert.equal(ev.size, target.size);
      assert.equal(ev.basePoints, target.score);
      assert.equal(ev.points, target.score);
      assert.equal(ev.multiplier, 1);
      assert.ok(Math.abs(ev.x - target.x) < 1e-6 && Math.abs(ev.z - target.z) < 1e-6);
      const seat = match.seats[0];
      assert.ok(inBounds(seat.x, seat.z, 0), `联机 ${group.name} ${target.id} 吞食站位必须在合法洞心边界内`);
      assert.equal(seat.score, target.score);
      assert.equal(seat.eaten, 1);
      const expectedR = Math.min(MAX_RADIUS, Math.sqrt(r * r + balancedGrowthArea(target.size, 'prop', r)));
      assert.ok(Math.abs(seat.r - expectedR) < 1e-9, `联机成长半径 ${seat.r} != ${expectedR}`);
      assert.equal(match.entities[target.id].active, false);
      assert.deepEqual(witnessedChanged, [[target.id, false]], `联机 changedEntities ${target.id}`);
      for (const other of netGroup) {
        if (other.id === target.id) continue;
        const st = match.entities[other.id];
        assert.equal(st.active, true, `联机邻居 ${other.id} must remain active`);
        assert.equal(st.x, other.x);
        assert.equal(st.z, other.z);
      }
    }
  }
});

// ---------------------------------------------------------------------------
// 3. Representative movement swallowing for every small-decor variant
// ---------------------------------------------------------------------------

test('每种独立小物均可由真实移动输入逐件吞食：票面分数/成长/消失按件结算（单机）', () => {
  const map = generateMap(SEED);
  const sim = new Simulation('race', 'playing', { mapSeed: SEED, rngSeed: 0x97531 });
  let seq = 0;
  for (const variant of SMALL_DECOR_VARIANTS) {
    const target = smallDecor(map, variant)[0];
    assert.ok(target, `seed ${SEED} missing variant ${variant}`);
    const r = target.size;
    const reach = eatReach(r, target);
    // Approach from a safe in-bounds direction (no neighbors active in this per-variant probe).
    let plan: { startX: number; startZ: number; moveX: number; moveZ: number } | null = null;
    for (let k = 0; k < 24 && !plan; k++) {
      const a = (k * Math.PI * 2) / 24;
      const dx = Math.cos(a);
      const dz = Math.sin(a);
      const startDist = reach + 1.1;
      let ok = true;
      for (let i = 0; i <= 16 && ok; i++) {
        const off = startDist + (0.2 - startDist) * (i / 16);
        if (!inBounds(target.x + dx * off, target.z + dz * off, 0.05)) ok = false;
      }
      if (ok) plan = { startX: target.x + dx * startDist, startZ: target.z + dz * startDist, moveX: -dx, moveZ: -dz };
    }
    assert.ok(plan, `no safe movement approach for ${variant}`);
    resetSingle(sim, [target], { x: plan!.startX, z: plan!.startZ, r });
    let ev: Extract<ReturnType<Simulation['step']>[number], { type: 'eat' }> | null = null;
    for (let i = 0; i < 180 && !ev; i++) {
      for (const e of sim.step(FIXED_DT, { player: { seq: ++seq, moveX: plan!.moveX, moveZ: plan!.moveZ } })) {
        if (e.type === 'eat' && e.entityId === target.id) ev = e;
      }
    }
    assert.ok(ev, `${variant} should be swallowed via movement`);
    assert.equal(ev!.variant, variant);
    assert.equal(ev!.basePoints, target.score);
    assert.equal(ev!.points, target.score);
    const p = sim.state.holes.find((h) => h.isHuman)!;
    assert.equal(p.score, target.score);
    const expectedR = Math.min(MAX_RADIUS, Math.sqrt(r * r + growthArea(target.size)));
    assert.ok(Math.abs(p.r - expectedR) < 1e-9);
    assert.equal(sim.state.entities[target.id].active, false);
    assert.equal(sim.state.entities[target.id].respawnAt, Infinity);
  }
});

test('validateMap 能识别独立小物元数据/高度错误', () => {
  const map = generateMap(SEED);
  const target = smallDecor(map, 'beach_towel')[0];
  assert.ok(target);
  const mutate = (patch: Record<string, unknown>) => {
    const entities = map.entities.map((d) => (d.id === target.id ? { ...d, ...patch } : d));
    return { ...map, entities, entityMap: Object.fromEntries(entities.map((d) => [d.id, d])) };
  };
  assert.ok(validateMap(mutate({ size: 9 })).some((i) => i.includes('small decor stats mismatch')));
  assert.ok(validateMap(mutate({ score: 999 })).some((i) => i.includes('small decor stats mismatch')));
  assert.ok(validateMap(mutate({ baseY: 7 })).some((i) => i.includes('small decor baseY mismatch')));
  assert.ok(validateMap(mutate({ routeId: 'ped_loop_center' })).some((i) => i.includes('small decor must be static')));
});
