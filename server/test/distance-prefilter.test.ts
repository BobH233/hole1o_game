// 轴向距离粗筛/行人障碍网格回归：浮点吞食边界、移动障碍后的行人清障与确定性复演。
import test from 'node:test';
import assert from 'node:assert/strict';
import { EAT_RATIO } from '../../src/game/sim/constants';
import { PLAY_BOUNDS } from '../../src/game/sim/layout';
import { Simulation } from '../../src/game/sim/simulation';
import { makeEntity, testLayout, testMatch } from './helpers';

const DT = 1 / 60;

function isolatePlayer(sim: Simulation, radius: number): void {
  const s = sim.state;
  s.phase = 'playing';
  s.now = 0;
  s.timeLeft = 100;
  s.duration = 100;
  s.lastTickSecond = 99;
  s.lateWarned = true;
  s.lateSpawned = true;
  for (const st of Object.values(s.entities)) {
    st.active = false;
    st.grabbed = false;
    st.respawnAt = Infinity;
  }
  for (const ps of Object.values(s.pickups)) {
    ps.active = false;
    ps.respawnAt = 0;
  }
  for (const h of s.holes) {
    h.alive = false;
    h.respawnAt = 0;
    h.vx = 0;
    h.vz = 0;
  }
  const p = s.holes.find((h) => h.isHuman)!;
  Object.assign(p, {
    alive: true,
    x: 0,
    z: 0,
    vx: 0,
    vz: 0,
    r: radius,
    score: 0,
    shieldUntil: 0,
    combo: 0,
    comboUntil: 0,
    magnetUntil: 0,
    boostUntil: 0,
    doubleUntil: 0,
  });
}

test('吞食轴向粗筛保留精确浮点边界：恰在 reach 上被吞，超出 1e-9 不吞', () => {
  const sim = new Simulation('race', 'playing', { mapSeed: 12345, rngSeed: 0x2468ace });
  isolatePlayer(sim, 2);
  const player = sim.state.holes.find((h) => h.isHuman)!;
  const def = sim.layout.entities.find((d) => d.kind === 'prop' && !d.routeId && d.size <= player.r * EAT_RATIO)!;
  assert.ok(def, '地图应有可吞小 prop');
  const reach = player.r + def.size * 0.28;
  const st = sim.state.entities[def.id];

  // 恰在边界（dx = reach, dz = 0）：原条件 d > reach 为假，应被吞。
  Object.assign(st, { active: true, grabbed: false, respawnAt: 0, x: reach, z: 0 });
  const eaten = sim.step(DT, {});
  assert.ok(eaten.some((e) => e.type === 'eat' && e.entityId === def.id), 'exact reach should eat');
  assert.equal(st.active, false);
  assert.ok(player.r > 2, 'eating should grow radius');

  // 超出边界 1e-9：d > reach，不应被吞。
  const sim2 = new Simulation('race', 'playing', { mapSeed: 12345, rngSeed: 0x2468ace });
  isolatePlayer(sim2, 2);
  const st2 = sim2.state.entities[def.id];
  Object.assign(st2, { active: true, grabbed: false, respawnAt: 0, x: reach + 1e-9, z: 0 });
  const ev2 = sim2.step(DT, {});
  assert.ok(!ev2.some((e) => e.type === 'eat' && e.entityId === def.id), 'just beyond reach should not eat');
  assert.equal(st2.active, true);
});

test('磁铁移动障碍后行人避障仍使用最新障碍位置且逐帧可复演', () => {
  const make = (): Simulation => {
    const sim = new Simulation('race', 'playing', { mapSeed: 12345, rngSeed: 0x55aa55aa });
    isolatePlayer(sim, 5.45);
    const player = sim.state.holes.find((h) => h.isHuman)!;
    player.magnetUntil = 1e9;
    // 选一棵外圈树与一名行人，并排放在玩家磁铁范围内：同帧磁铁先移动树，再拉动行人做障碍清障。
    const treeDef = sim.layout.entities.find((d) => d.kind === 'tree' && !d.routeId)!;
    const pedDef = sim.layout.entities.find((d) => d.kind === 'ped' && !!d.routeId)!;
    const tree = sim.state.entities[treeDef.id];
    const ped = sim.state.entities[pedDef.id];
    player.x = treeDef.x + 3.2;
    player.z = treeDef.z;
    Object.assign(tree, { active: true, grabbed: false, respawnAt: 0, x: treeDef.x, z: treeDef.z });
    Object.assign(ped, { active: true, grabbed: false, respawnAt: 0, x: treeDef.x + 0.9, z: treeDef.z, pedMode: 'flee', vx: 0, vz: 0 });
    return sim;
  };
  const a = make();
  const b = make();
  const s = a.state;
  const treeId = a.layout.entities.find((d) => d.kind === 'tree' && !d.routeId)!.id;
  const pedId = a.layout.entities.find((d) => d.kind === 'ped' && !!d.routeId)!.id;
  const treeX0 = s.entities[treeId].x;
  let moved = false;
  for (let f = 0; f < 90; f++) {
    const evA = a.step(DT, {});
    const evB = b.step(DT, {});
    assert.equal(JSON.stringify(evA), JSON.stringify(evB), `events deterministic frame ${f}`);
    assert.equal(JSON.stringify(a.getSnapshot()), JSON.stringify(b.getSnapshot()), `snapshot deterministic frame ${f}`);
    const tree = s.entities[treeId];
    if (tree.x !== treeX0) moved = true;
    const ped = s.entities[pedId];
    if (!ped || !ped.active || ped.grabbed) continue;
    // 清障后行人不应仍压在有效障碍内部（与实际逻辑使用相同形状判定）。
    const clear = 0.23 - 1e-6;
    for (const d of a.layout.entities) {
      if (d.routeId) continue;
      const isObstacle =
        d.kind === 'house' || d.kind === 'building' || d.kind === 'tall' || d.kind === 'cargo' ||
        d.kind === 'landmark' || d.kind === 'tree' || d.kind === 'car' || d.kind === 'drop';
      if (!isObstacle) continue;
      const os = s.entities[d.id];
      if (!os.active) continue;
      const dx = ped.x - os.x;
      const dz = ped.z - os.z;
      if (d.kind === 'house' || d.kind === 'building' || d.kind === 'tall' || d.kind === 'cargo') {
        const ex = (d.w ?? 4) / 2 + clear;
        const ez = (d.d ?? 4) / 2 + clear;
        assert.ok(!(Math.abs(dx) < ex && Math.abs(dz) < ez), `ped ${pedId} inside aabb ${d.id} at frame ${f}`);
      } else {
        const r =
          d.kind === 'landmark'
            ? (d.variant === 'landmark_ferris' ? 3.5 : d.variant === 'landmark_cupcake' ? 3.2 : 2.95)
            : d.kind === 'tree' ? 0.24 : d.kind === 'car' ? d.solidR : 0.42;
        assert.ok(Math.hypot(dx, dz) >= r + clear, `ped ${pedId} inside circle ${d.id} at frame ${f}`);
      }
      assert.ok(ped.x >= PLAY_BOUNDS.minX && ped.x <= PLAY_BOUNDS.maxX && ped.z >= PLAY_BOUNDS.minZ && ped.z <= PLAY_BOUNDS.maxZ);
    }
  }
  assert.ok(moved, 'magnet should have moved the tree obstacle');
});

test('行人被首个障碍推过地图边界后仍按顺序处理第二个障碍（单机与联机）', () => {
  const sim = new Simulation('race', 'playing', { mapSeed: 11, rngSeed: 1 });
  const pedId = sim.layout.entities.find((d) => d.kind === 'ped')!.id;
  for (const sign of [1, -1]) {
    const cars = [
      makeEntity({ id: 'first', kind: 'car', x: 0, z: sign * 65.1, solidR: 1 }),
      makeEntity({ id: 'second', kind: 'car', x: 0.4, z: sign * 65.8, solidR: 1.2 }),
    ];
    const ped = makeEntity({ id: pedId, kind: 'ped', x: 0, z: sign * 65.5 });
    const match = testMatch({ layout: testLayout({ bounds: PLAY_BOUNDS, entities: [...cars, ped] }) });
    sim['pedObstacles'] = cars.map(({ id, solidR }) => ({ id, shape: 'circle', hx: 0, hz: 0, r: solidR }));
    sim['pedGridDirty'] = true;
    const local = sim.state.entities[pedId];
    for (const car of cars) sim.state.entities[car.id] = { ...local, x: car.x, z: car.z, active: true };
    Object.assign(local, { x: ped.x, z: ped.z, vx: 0, vz: 0 });
    sim['resolvePedObstacles'](local);
    const online = match.entities[pedId];
    match['resolvePedObstacles'](online);
    for (const st of [local, online]) {
      // Reference position after two ordered passes of the original linear scan.
      assert.ok(Math.abs(st.x + 0.9683) < 0.0001, `second obstacle skipped: x=${st.x}`);
      assert.equal(st.z, sign * 65.8);
    }
  }
});
