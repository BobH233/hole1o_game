// 建筑成长节奏离线基准（确定性脚本代理，不是真人样本；只读调用真实 Simulation / Match，不改规则或数值）。
//
// 用法（仓库根目录下）：
//   cd server && node --import tsx test/building-growth-bench.ts --mode single --strategy normal --seeds 11,23,37,53
//   cd server && node --import tsx test/building-growth-bench.ts --mode online --seats 8 --strategy normal
//
// 口径：
// - normal：每 0.4s 选择最近的合法可吞目标（普通顺路清城）；
// - fast：每 0.4s 按 (score + 190 × growthArea(size)) / (distance + 4) 选目标（高分/优先建筑快速清城）；
// - single：60Hz 单机 Simulation（race，120s）；默认关闭 3 个 AI 隔离成长曲线，--ai 保留 AI 对抗；
// - online：20Hz 权威 Match（120s，固定席位真人脚本，控制移动输入）；--seats N 控制 2/8 席；
// - 记录达到各门槛（含新中档楼/高塔尺寸 2.35~3.35 与 4.35~5.1）的时间、封顶 5.45 的时间、
//   各时点半径、剩余原始建筑与吞食重建建筑数量。输出为固定种子聚合，可复跑。

import {
  EAT_RATIO,
  FIXED_DT,
  MAX_RADIUS,
  growthArea,
} from '../../src/game/sim/constants';
import { Simulation } from '../../src/game/sim/simulation';
import { PLAYER_COLORS, LAST_FRAME, NET_START_RADIUS, TICK_RATE } from '../../shared/protocol';
import type { EntityDef } from '../../shared/protocol';
import { buildRoundLayout } from '../src/layout';
import { Match, type MatchSeatConfig } from '../src/match';

const BUILDING_KINDS = new Set(['house', 'building', 'tall', 'landmark']);
const THRESHOLDS = [1.45, 2.35, 2.88, 3.3, 3.75, 4.1, 4.35, 5.1, MAX_RADIUS];
const THRESHOLD_LABELS = [
  '1.45', '2.35(house)', '2.88(shop)', '3.30(large)', '3.75(tall)',
  '4.10(landmark)', '4.35(tower min)', '5.10(tower max)', '5.45(cap)',
];
const DEFAULT_SEEDS = [11, 23, 37, 53, 71, 89, 107, 131, 151, 173, 197, 223];

interface Args {
  mode: 'single' | 'online';
  seats: number;
  strategy: 'normal' | 'fast';
  seeds: number[];
  ai: boolean;
  thinkSec: number;
}

function parseArgs(): Args {
  const a: Args = {
    mode: 'single',
    seats: 2,
    strategy: 'normal',
    seeds: DEFAULT_SEEDS,
    ai: false,
    thinkSec: 0.4,
  };
  for (let i = 2; i < process.argv.length; i++) {
    const k = process.argv[i];
    const v = process.argv[i + 1];
    if (k === '--mode') { a.mode = v as Args['mode']; i++; }
    else if (k === '--seats') { a.seats = Number(v); i++; }
    else if (k === '--strategy') { a.strategy = v as Args['strategy']; i++; }
    else if (k === '--seeds') { a.seeds = v.split(',').map(Number); i++; }
    else if (k === '--ai') { a.ai = true; }
    else if (k === '--think') { a.thinkSec = Number(v); i++; }
  }
  return a;
}

interface TargetView { id: string; x: number; z: number; active: boolean }

function pickTarget(
  strategy: 'normal' | 'fast',
  x: number,
  z: number,
  r: number,
  defs: EntityDef[],
  get: (id: string) => TargetView | undefined,
): EntityDef | null {
  let best: EntityDef | null = null;
  let bestScore = -Infinity;
  let fallback: EntityDef | null = null;
  let fallbackD = Infinity;
  for (const def of defs) {
    if (def.kind === 'gold') continue;
    const st = get(def.id);
    if (!st || !st.active) continue;
    const d = Math.hypot(st.x - x, st.z - z);
    if (def.size <= r * EAT_RATIO + 1e-6) {
      const score = strategy === 'normal'
        ? -d + def.score * 0.0001
        : (def.score + 190 * growthArea(def.size)) / (d + 4);
      if (score > bestScore) { bestScore = score; best = def; }
    } else if (d < fallbackD) {
      fallbackD = d;
      fallback = def;
    }
  }
  return best ?? fallback;
}

function directionTo(x: number, z: number, tx: number, tz: number): { moveX: number; moveZ: number } {
  const dx = tx - x;
  const dz = tz - z;
  const d = Math.hypot(dx, dz);
  if (d < 0.05) return { moveX: 0, moveZ: 0 };
  return { moveX: dx / d, moveZ: dz / d };
}

interface RunResult {
  thresholds: Array<number | null>;
  firstBuildingSec: number | null;
  rAt: { t30: number; t60: number; t90: number; t120: number };
  buildingsLeft90: number;
  buildingsLeft120: number;
  buildingsEaten: number;
  towerEats: number;
  terraceEats: number;
  eaten: number;
  score: number;
  deaths: number;
}

function runSingle(seed: number, a: Args): RunResult[] {
  const sim = new Simulation('race', 'playing', { mapSeed: seed, rngSeed: (seed ^ 0x1234567) >>> 0 });
  const defs = sim.layout.entities;
  const p = sim.state.holes.find((h) => h.isHuman)!;
  if (!a.ai) {
    for (const h of sim.state.holes) {
      if (h === p) continue;
      h.alive = false;
      h.respawnAt = 999999;
      if (h.ai) h.ai.thinkAt = 999999;
    }
  }
  const buildings = defs.filter((d) => BUILDING_KINDS.has(d.kind) && !d.id.startsWith('rebuild_'));
  const thinkFrames = Math.max(1, Math.round(a.thinkSec / FIXED_DT));
  const totalFrames = Math.round(120 / FIXED_DT);
  let target: EntityDef | null = null;
  let seq = 0;
  let firstBuildingSec: number | null = null;
  let buildingsEaten = 0;
  let towerEats = 0;
  let terraceEats = 0;
  let eaten = 0;
  let deaths = 0;
  let buildingsLeft90 = 0;
  let left120 = 0;
  const thresholds: Array<number | null> = THRESHOLDS.map(() => null);
  const snapshots: Record<string, number> = {};
  for (let f = 0; f < totalFrames; f++) {
    if (f % thinkFrames === 0 || !target) {
      const st = target ? sim.state.entities[target.id] : null;
      if (!target || !st || !st.active || target.size > p.r * EAT_RATIO + 1e-6) target = null;
      if (!target) {
        target = pickTarget(a.strategy, p.x, p.z, p.r, defs, (id) => sim.state.entities[id]);
      }
    }
    let cmd = { moveX: 0, moveZ: 0 };
    if (p.alive && target) {
      const st = sim.state.entities[target.id];
      if (st && st.active) cmd = directionTo(p.x, p.z, st.x, st.z);
    }
    const evs = sim.step(FIXED_DT, { player: { seq: ++seq, ...cmd } });
    for (const ev of evs) {
      if (ev.type === 'eat') {
        eaten++;
        if (ev.holeId === p.id) {
          if (BUILDING_KINDS.has(ev.kind)) {
            buildingsEaten++;
            if (firstBuildingSec === null) firstBuildingSec = sim.state.now;
          }
          if (ev.variant === 'renewal_tower') towerEats++;
          if (ev.variant === 'renewal_terrace') terraceEats++;
        }
      } else if (ev.type === 'holeEat' && ev.victimId === p.id) {
        deaths++;
      }
    }
    for (let i = 0; i < THRESHOLDS.length; i++) {
      if (thresholds[i] === null && p.r >= THRESHOLDS[i] - 1e-9) thresholds[i] = sim.state.now;
    }
    const t = (f + 1) * FIXED_DT;
    if (Math.abs(t - 30) < FIXED_DT / 2) snapshots.t30 = p.r;
    if (Math.abs(t - 60) < FIXED_DT / 2) snapshots.t60 = p.r;
    if (Math.abs(t - 90) < FIXED_DT / 2) {
      snapshots.t90 = p.r;
      buildingsLeft90 = buildings.filter((d) => sim.state.entities[d.id].active).length;
    }
    if (Math.abs(t - 120) < FIXED_DT / 2) snapshots.t120 = p.r;
  }
  left120 = buildings.filter((d) => sim.state.entities[d.id].active).length;
  return [{
    thresholds,
    firstBuildingSec,
    rAt: {
      t30: snapshots.t30 ?? p.r,
      t60: snapshots.t60 ?? p.r,
      t90: snapshots.t90 ?? p.r,
      t120: snapshots.t120 ?? p.r,
    },
    buildingsLeft90,
    buildingsLeft120: left120,
    buildingsEaten,
    towerEats,
    terraceEats,
    eaten,
    score: p.score,
    deaths,
  }];
}

function makeSeats(count: number): MatchSeatConfig[] {
  return Array.from({ length: count }, (_, i) => {
    const c = PLAYER_COLORS[i % PLAYER_COLORS.length];
    return {
      playerId: `p${i}`,
      name: `P${i}`,
      isHuman: true,
      colorId: c.id,
      colorA: c.colorA,
      colorB: c.colorB,
      colorC: c.colorC,
    };
  });
}

function runOnline(seed: number, a: Args): RunResult[] {
  const layout = buildRoundLayout(seed);
  const seats = makeSeats(a.seats);
  const match = new Match({
    roomId: 'GROWTHBENCH',
    matchId: `m_growth_${seed}`,
    seed,
    layout,
    seats,
  });
  const defs = layout.entities as EntityDef[];
  const buildings = defs.filter((d) => BUILDING_KINDS.has(d.kind) && !d.id.startsWith('rebuild_'));
  const thinkFrames = Math.max(1, Math.round(a.thinkSec * TICK_RATE));
  const targets: Array<EntityDef | null> = seats.map(() => null);
  const thresholdsSeat: Array<Array<number | null>> = seats.map(() => THRESHOLDS.map(() => null));
  const firstBuildingSeat: Array<number | null> = seats.map(() => null);
  const eatenSeat: number[] = seats.map(() => 0);
  const buildingsEatenSeat: number[] = seats.map(() => 0);
  const towerSeat: number[] = seats.map(() => 0);
  const terraceSeat: number[] = seats.map(() => 0);
  const deathsSeat: number[] = seats.map(() => 0);
  const rSnap: Array<Record<string, number>> = seats.map(() => ({}));
  let buildingsLeft90 = 0;
  let buildingsLeft120 = 0;
  for (let frame = 0; frame <= LAST_FRAME; frame++) {
    const inputs: Record<string, { moveX: number; moveZ: number }> = {};
    for (const s of match.seats) {
      if (!s.alive) continue;
      if (frame % thinkFrames === 0 || !targets[s.index]) {
        const t = targets[s.index];
        const st = t ? match.entities[t.id] : null;
        if (!st || !st.active || t!.size > s.r * EAT_RATIO + 1e-6) targets[s.index] = null;
        if (!targets[s.index]) {
          targets[s.index] = pickTarget(a.strategy, s.x, s.z, s.r, defs, (id) => {
            const rr = match.entities[id];
            return rr ? { id: rr.id, x: rr.x, z: rr.z, active: rr.active } : undefined;
          });
        }
      }
      const t = targets[s.index];
      if (t) {
        const st = match.entities[t.id];
        if (st && st.active) inputs[s.playerId] = directionTo(s.x, s.z, st.x, st.z);
      }
    }
    const out = match.stepFrame(frame, inputs);
    const tSec = (frame + 1) / TICK_RATE;
    for (const ev of out.events) {
      if (ev.type === 'eat') {
        const si = match.seats.findIndex((s) => s.playerId === ev.holeId);
        if (si < 0) continue;
        eatenSeat[si]++;
        if (BUILDING_KINDS.has(ev.kind)) {
          buildingsEatenSeat[si]++;
          if (firstBuildingSeat[si] === null) firstBuildingSeat[si] = tSec;
        }
        if (ev.variant === 'renewal_tower') towerSeat[si]++;
        if (ev.variant === 'renewal_terrace') terraceSeat[si]++;
      } else if (ev.type === 'holeEat') {
        const vi = match.seats.findIndex((s) => s.playerId === ev.victimId);
        if (vi >= 0) deathsSeat[vi]++;
      }
    }
    for (const s of match.seats) {
      for (let k = 0; k < THRESHOLDS.length; k++) {
        if (thresholdsSeat[s.index][k] === null && s.r >= THRESHOLDS[k] - 1e-9) {
          thresholdsSeat[s.index][k] = tSec;
        }
      }
      if (Math.abs(tSec - 30) < 0.025) rSnap[s.index].t30 = s.r;
      if (Math.abs(tSec - 60) < 0.025) rSnap[s.index].t60 = s.r;
      if (Math.abs(tSec - 90) < 0.025) rSnap[s.index].t90 = s.r;
      if (Math.abs(tSec - 120) < 0.025) rSnap[s.index].t120 = s.r;
    }
    if (frame === Math.round(90 * TICK_RATE) - 1 || frame === LAST_FRAME) {
      const left = buildings.filter((d) => match.entities[d.id].active).length;
      if (frame === LAST_FRAME) buildingsLeft120 = left;
      else buildingsLeft90 = left;
    }
    if (out.ended) break;
  }
  return match.seats.map((s) => ({
    thresholds: thresholdsSeat[s.index],
    firstBuildingSec: firstBuildingSeat[s.index],
    rAt: {
      t30: rSnap[s.index].t30 ?? s.r,
      t60: rSnap[s.index].t60 ?? s.r,
      t90: rSnap[s.index].t90 ?? s.r,
      t120: rSnap[s.index].t120 ?? s.r,
    },
    buildingsLeft90,
    buildingsLeft120,
    buildingsEaten: buildingsEatenSeat[s.index],
    towerEats: towerSeat[s.index],
    terraceEats: terraceSeat[s.index],
    eaten: eatenSeat[s.index],
    score: s.score,
    deaths: deathsSeat[s.index],
  }));
}

function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN;
}

function median(xs: number[]): number {
  if (!xs.length) return NaN;
  const a = [...xs].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

function main(): void {
  const a = parseArgs();
  const results = a.seeds.flatMap((seed) => a.mode === 'single' ? runSingle(seed, a) : runOnline(seed, a));
  const lines: string[] = [];
  lines.push(`# mode=${a.mode} seats=${a.seats} strategy=${a.strategy} ai=${a.ai} seeds=${a.seeds.length} samples=${results.length}`);
  for (let i = 0; i < THRESHOLDS.length; i++) {
    const achieved = results.map((r) => r.thresholds[i]).filter((t): t is number => t !== null);
    const sorted = [...achieved].sort((x, y) => x - y);
    const p90 = achieved.length ? sorted[Math.min(sorted.length - 1, Math.ceil(0.9 * sorted.length) - 1)] : NaN;
    lines.push(
      `threshold ${THRESHOLD_LABELS[i]}: hit ${achieved.length}/${results.length} mean=${achieved.length ? mean(achieved).toFixed(1) : '-'} median=${achieved.length ? median(achieved).toFixed(1) : '-'} p90=${achieved.length ? p90.toFixed(1) : '-'}`,
    );
  }
  const fb = results.map((r) => r.firstBuildingSec).filter((t): t is number => t !== null);
  lines.push(`firstBuilding: hit ${fb.length}/${results.length} mean=${fb.length ? mean(fb).toFixed(1) : '-'} median=${fb.length ? median(fb).toFixed(1) : '-'}`);
  lines.push(
    `radius@30/60/90/120: ${mean(results.map((r) => r.rAt.t30)).toFixed(2)} / ${mean(results.map((r) => r.rAt.t60)).toFixed(2)} / ${mean(results.map((r) => r.rAt.t90)).toFixed(2)} / ${mean(results.map((r) => r.rAt.t120)).toFixed(2)}`,
  );
  lines.push(
    `buildingsLeft@90/120: ${mean(results.map((r) => r.buildingsLeft90)).toFixed(1)} / ${mean(results.map((r) => r.buildingsLeft120)).toFixed(1)}; buildingsEaten=${mean(results.map((r) => r.buildingsEaten)).toFixed(1)} towerEats=${mean(results.map((r) => r.towerEats)).toFixed(2)} terraceEats=${mean(results.map((r) => r.terraceEats)).toFixed(2)} eaten=${mean(results.map((r) => r.eaten)).toFixed(1)} score=${mean(results.map((r) => r.score)).toFixed(0)} deaths=${mean(results.map((r) => r.deaths)).toFixed(2)}`,
  );
  lines.push(
    `gainAtSizes: ${[0.3, 0.8, 1.2, 1.45, 1.9, 2.35, 2.88, 3.3, 3.75, 4.1, 4.35, 5.1].map((s) => `${s}:${growthArea(s).toFixed(3)}`).join(' ')}`,
  );
  lines.push(`startR=${NET_START_RADIUS}`);
  console.log(lines.join('\n'));
}

main();
