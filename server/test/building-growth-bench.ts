// 建筑成长节奏离线基准（确定性脚本代理，不是真人样本；只读调用真实 Simulation / Match，不改规则或数值）。
//
// 用法（仓库根目录下）：
//   cd server && node --import tsx test/building-growth-bench.ts --mode single --strategy normal
//   cd server && node --import tsx test/building-growth-bench.ts --mode single --strategy normal --ai
//   cd server && node --import tsx test/building-growth-bench.ts --mode single --strategy normal --ai --game landmark
//   cd server && node --import tsx test/building-growth-bench.ts --mode online --seats 2 --strategy normal
//   cd server && node --import tsx test/building-growth-bench.ts --mode online --seats 4 --strategy normal
//   cd server && node --import tsx test/building-growth-bench.ts --mode online --seats 8 --strategy normal
//   cd server && node --import tsx test/building-growth-bench.ts --mode online --seats 2 --aiSeats 6 --strategy normal
//
// 口径：
// - normal：每 thinkSec 真正重新选择一次最近的合法可吞目标（普通顺路清城）；
// - fast：每 thinkSec 按 (score + 190 × 成长面积) / (distance + 4) 重新选择目标；
//   单机用 growthArea，联机用 balancedGrowthArea(size, kind, 当前半径)（与 Match 结算同口径）；
// - 脚本只会对“当前能吞掉自己的更大洞”做基础远离避险（联机/带 AI 单机），不绕静态障碍、不做寻路；
// - single：60Hz 单机 Simulation；默认关闭 3 个 AI 隔离成长曲线，--ai 保留 AI 对抗；--game race|landmark；
// - online：20Hz 权威 Match（120s，脚本真人控制移动输入）；--seats N 为脚本真人数；--aiSeats M 额外补 M 个内置 AI 席位；
// - single 的 eaten / buildingsEaten / towerEats / terraceEats / deaths 只统计玩家自己；online 只统计脚本真人席位；
// - 阈值统计按全样本（未达成按本局时长 120s / 110s 截尾）给出 p25/median/p90，另列命中数与命中样本均值；
// - online 额外输出：脚本真人中“同时至少 2 人封顶”的帧占比（2H 即双方同时封顶）、t=30s 时房内后 50% 席位
//   （落后者）达成 4.35 的比例、重建高塔/中档楼出现次数（RebuildStats），以及吞食重建建筑与死亡数。

import {
  EAT_RATIO,
  FIXED_DT,
  HOLE_EAT_RATIO as SINGLE_HOLE_EAT_RATIO,
  MAX_RADIUS,
  ROUND_DURATION,
  growthArea,
} from '../../src/game/sim/constants';
import { Simulation } from '../../src/game/sim/simulation';
import {
  AI_ROSTER,
  HOLE_EAT_RATIO,
  LAST_FRAME,
  NET_START_RADIUS,
  PLAYER_COLORS,
  TICK_RATE,
} from '../../shared/protocol';
import type { EntityDef } from '../../shared/protocol';
import { buildRoundLayout } from '../src/layout';
import { Match, type MatchSeatConfig } from '../src/match';
import { balancedGrowthArea } from '../src/balance';

const BUILDING_KINDS = new Set(['house', 'building', 'tall', 'landmark']);
const THRESHOLDS = [1.45, 2.35, 2.88, 3.3, 3.75, 4.1, 4.35, 5.1, MAX_RADIUS];
const THRESHOLD_LABELS = [
  '1.45', '2.35(house)', '2.88(shop)', '3.30(large)', '3.75(tall)',
  '4.10(landmark)', '4.35(tower min)', '5.10(tower max)', '5.45(cap)',
];
const TOWER_MIN_INDEX = 6;
const DEFAULT_SEEDS = [11, 23, 37, 53, 71, 89, 107, 131, 151, 173, 197, 223];

interface Args {
  mode: 'single' | 'online';
  seats: number;
  aiSeats: number;
  game: 'race' | 'landmark';
  strategy: 'normal' | 'fast';
  seeds: number[];
  ai: boolean;
  thinkSec: number;
}

function parseArgs(): Args {
  const a: Args = {
    mode: 'single',
    seats: 2,
    aiSeats: 0,
    game: 'race',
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
    else if (k === '--aiSeats') { a.aiSeats = Number(v); i++; }
    else if (k === '--game') { a.game = v as Args['game']; i++; }
    else if (k === '--strategy') { a.strategy = v as Args['strategy']; i++; }
    else if (k === '--seeds') { a.seeds = v.split(',').map(Number); i++; }
    else if (k === '--ai') { a.ai = true; }
    else if (k === '--think') { a.thinkSec = Number(v); i++; }
  }
  return a;
}

interface TargetView { id: string; x: number; z: number; active: boolean }
interface HoleView { x: number; z: number; r: number; alive: boolean }

type GrowthFor = (def: EntityDef) => number;

function pickTarget(
  strategy: 'normal' | 'fast',
  x: number,
  z: number,
  r: number,
  defs: EntityDef[],
  get: (id: string) => TargetView | undefined,
  growthFor: GrowthFor,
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
        : (def.score + 190 * growthFor(def)) / (d + 4);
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

/** 基础避险：若可吞自己的更大洞靠近到危险距离，则临时远离它（指数叠加，不做寻路）。 */
function prioritizeAvoidance(
  x: number,
  z: number,
  r: number,
  base: { moveX: number; moveZ: number },
  holes: HoleView[],
  eatRatio: number,
): { moveX: number; moveZ: number } {
  let ax = 0;
  let az = 0;
  let danger = false;
  for (const o of holes) {
    if (!o.alive) continue;
    if (o.r + 1e-6 < r * eatRatio) continue;
    const dx = x - o.x;
    const dz = z - o.z;
    const d = Math.hypot(dx, dz);
    const panic = o.r + 4.2 + r * 0.35;
    if (d >= panic) continue;
    danger = true;
    const strength = (panic - d) / Math.max(panic, 1e-6);
    const ux = d > 0.05 ? dx / d : 1;
    const uz = d > 0.05 ? dz / d : 0;
    ax += ux * strength;
    az += uz * strength;
  }
  if (!danger) return base;
  const len = Math.hypot(ax, az);
  if (len < 1e-6) return base;
  return { moveX: ax / len, moveZ: az / len };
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
  duration: number;
  towerSpawns: number;
  terraceSpawns: number;
}

interface RoomStats {
  seed: number;
  samples: number;
  frames: number;
  dualCapFrames: number;
  allCapFrames: number;
  towerSpawns: number;
  terraceSpawns: number;
  towerSlots: number;
  laggards: number;
  laggardHits: number;
}

function runSingle(seed: number, a: Args): { results: RunResult[]; room: null } {
  const duration = ROUND_DURATION[a.game];
  const sim = new Simulation(a.game, 'playing', { mapSeed: seed, rngSeed: (seed ^ 0x1234567) >>> 0 });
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
  const totalFrames = Math.round(duration / FIXED_DT);
  const growthFor: GrowthFor = (def) => growthArea(def.size);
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
    const think = f === 0 || f % thinkFrames === 0;
    if (think) {
      target = pickTarget(a.strategy, p.x, p.z, p.r, defs, (id) => sim.state.entities[id], growthFor);
    } else if (!target) {
      target = pickTarget(a.strategy, p.x, p.z, p.r, defs, (id) => sim.state.entities[id], growthFor);
    } else {
      const st = sim.state.entities[target.id];
      if (!st || !st.active || target.size > p.r * EAT_RATIO + 1e-6) {
        target = pickTarget(a.strategy, p.x, p.z, p.r, defs, (id) => sim.state.entities[id], growthFor);
      }
    }
    let cmd = { moveX: 0, moveZ: 0 };
    if (p.alive && target) {
      const st = sim.state.entities[target.id];
      if (st && st.active) cmd = directionTo(p.x, p.z, st.x, st.z);
      if (a.ai) {
        cmd = prioritizeAvoidance(p.x, p.z, p.r, cmd, sim.state.holes, SINGLE_HOLE_EAT_RATIO);
      }
    }
    const evs = sim.step(FIXED_DT, { player: { seq: ++seq, ...cmd } });
    for (const ev of evs) {
      if (ev.type === 'eat') {
        if (ev.holeId !== p.id) continue;
        eaten++;
        if (BUILDING_KINDS.has(ev.kind)) {
          buildingsEaten++;
          if (firstBuildingSec === null) firstBuildingSec = sim.state.now;
        }
        if (ev.variant === 'renewal_tower') towerEats++;
        if (ev.variant === 'renewal_terrace') terraceEats++;
      } else if (ev.type === 'holeEat' && ev.victimId === p.id) {
        deaths++;
      }
    }
    for (let i = 0; i < THRESHOLDS.length; i++) {
      if (thresholds[i] === null && p.r >= THRESHOLDS[i] - 1e-9) thresholds[i] = sim.state.now;
    }
    const t = sim.state.now;
    if (Math.abs(t - 30) < FIXED_DT / 2) snapshots.t30 = p.r;
    if (Math.abs(t - 60) < FIXED_DT / 2) snapshots.t60 = p.r;
    if (Math.abs(t - 90) < FIXED_DT / 2) {
      snapshots.t90 = p.r;
      buildingsLeft90 = buildings.filter((d) => sim.state.entities[d.id].active).length;
    }
    if (sim.state.phase === 'ended') {
      if (snapshots.t30 === undefined) snapshots.t30 = p.r;
      if (snapshots.t60 === undefined) snapshots.t60 = p.r;
      if (snapshots.t90 === undefined) {
        snapshots.t90 = p.r;
        buildingsLeft90 = buildings.filter((d) => sim.state.entities[d.id].active).length;
      }
      snapshots.t120 = p.r;
      break;
    }
  }
  left120 = buildings.filter((d) => sim.state.entities[d.id].active).length;
  const rb = sim.getRebuildStats();
  const finalR = p.r;
  return {
    results: [{
      thresholds,
      firstBuildingSec,
      rAt: {
        t30: snapshots.t30 ?? finalR,
        t60: snapshots.t60 ?? finalR,
        t90: snapshots.t90 ?? finalR,
        t120: snapshots.t120 ?? finalR,
      },
      buildingsLeft90,
      buildingsLeft120: left120,
      buildingsEaten,
      towerEats,
      terraceEats,
      eaten,
      score: p.score,
      deaths,
      duration,
      towerSpawns: rb.towerRebuiltTotal,
      terraceSpawns: rb.terraceRebuiltTotal,
    }],
    room: null,
  };
}

function makeSeats(humans: number, aiSeats: number): MatchSeatConfig[] {
  const seats: MatchSeatConfig[] = [];
  for (let i = 0; i < humans; i++) {
    const c = PLAYER_COLORS[i % PLAYER_COLORS.length];
    seats.push({
      playerId: `p${i}`,
      name: `P${i}`,
      isHuman: true,
      colorId: c.id,
      colorA: c.colorA,
      colorB: c.colorB,
      colorC: c.colorC,
    });
  }
  for (let i = 0; i < aiSeats; i++) {
    const idx = humans + i;
    const c = PLAYER_COLORS[idx % PLAYER_COLORS.length];
    const r = AI_ROSTER[i % AI_ROSTER.length];
    seats.push({
      playerId: `ai${i}`,
      name: r.name,
      isHuman: false,
      colorId: c.id,
      colorA: c.colorA,
      colorB: c.colorB,
      colorC: c.colorC,
      ai: { aggression: r.aggression, caution: r.caution, speed: r.speed },
    });
  }
  return seats;
}

function runOnline(seed: number, a: Args): { results: RunResult[]; room: RoomStats } {
  const layout = buildRoundLayout(seed);
  const seats = makeSeats(a.seats, a.aiSeats);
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
  const humans = a.seats;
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
  let processedFrames = 0;
  let dualCapFrames = 0;
  let allCapFrames = 0;
  const duration = (LAST_FRAME + 1) / TICK_RATE;
  for (let frame = 0; frame <= LAST_FRAME; frame++) {
    const inputs: Record<string, { moveX: number; moveZ: number }> = {};
    for (let si = 0; si < humans; si++) {
      const s = match.seats[si];
      if (!s.alive) continue;
      const growthFor: GrowthFor = (def) => balancedGrowthArea(def.size, def.kind, s.r);
      const think = frame === 0 || frame % thinkFrames === 0;
      if (think) {
        targets[si] = pickTarget(a.strategy, s.x, s.z, s.r, defs, (id) => {
          const rr = match.entities[id];
          return rr ? { id: rr.id, x: rr.x, z: rr.z, active: rr.active } : undefined;
        }, growthFor);
      } else if (!targets[si]) {
        targets[si] = pickTarget(a.strategy, s.x, s.z, s.r, defs, (id) => {
          const rr = match.entities[id];
          return rr ? { id: rr.id, x: rr.x, z: rr.z, active: rr.active } : undefined;
        }, growthFor);
      } else {
        const t = targets[si]!;
        const st = match.entities[t.id];
        if (!st || !st.active || t.size > s.r * EAT_RATIO + 1e-6) {
          targets[si] = pickTarget(a.strategy, s.x, s.z, s.r, defs, (id) => {
            const rr = match.entities[id];
            return rr ? { id: rr.id, x: rr.x, z: rr.z, active: rr.active } : undefined;
          }, growthFor);
        }
      }
      const t = targets[si];
      let cmd = { moveX: 0, moveZ: 0 };
      if (t) {
        const st = match.entities[t.id];
        if (st && st.active) cmd = directionTo(s.x, s.z, st.x, st.z);
      }
      // 基础避险：只观察存活的其它席位（含 AI 席位），不读取隐藏信息。
      cmd = prioritizeAvoidance(
        s.x,
        s.z,
        s.r,
        cmd,
        match.seats.map((o) => ({ x: o.x, z: o.z, r: o.r, alive: o.alive })),
        HOLE_EAT_RATIO,
      );
      inputs[s.playerId] = cmd;
    }
    const out = match.stepFrame(frame, inputs);
    processedFrames++;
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
    let cappedHumans = 0;
    for (let si = 0; si < humans; si++) {
      if (match.seats[si].r >= MAX_RADIUS - 1e-9) cappedHumans++;
    }
    if (cappedHumans >= 2) dualCapFrames++;
    if (humans >= 2 && cappedHumans === humans) allCapFrames++;
    if (frame === Math.round(90 * TICK_RATE) - 1 || frame === LAST_FRAME) {
      const left = buildings.filter((d) => match.entities[d.id].active).length;
      if (frame === LAST_FRAME) buildingsLeft120 = left;
      else buildingsLeft90 = left;
    }
    if (out.ended) break;
  }
  const rb = match.getRebuildStats();
  const humanSamples: RunResult[] = [];
  for (let si = 0; si < humans; si++) {
    const s = match.seats[si];
    humanSamples.push({
      thresholds: thresholdsSeat[si],
      firstBuildingSec: firstBuildingSeat[si],
      rAt: {
        t30: rSnap[si].t30 ?? s.r,
        t60: rSnap[si].t60 ?? s.r,
        t90: rSnap[si].t90 ?? s.r,
        t120: rSnap[si].t120 ?? s.r,
      },
      buildingsLeft90,
      buildingsLeft120,
      buildingsEaten: buildingsEatenSeat[si],
      towerEats: towerSeat[si],
      terraceEats: terraceSeat[si],
      eaten: eatenSeat[si],
      score: s.score,
      deaths: deathsSeat[si],
      duration,
      towerSpawns: rb.towerRebuiltTotal,
      terraceSpawns: rb.terraceRebuiltTotal,
    });
  }
  // 落后者定义：t=30s 时按半径排序，脚本真人席位中后 ceil(N/2) 名（2H 为落后一方，8H 为后 4 名）。
  const order = Array.from({ length: humans }, (_, i) => i)
    .sort((i, j) => (humanSamples[i].rAt.t30 - humanSamples[j].rAt.t30) || (i - j));
  const laggardCount = Math.ceil(humans / 2);
  let laggardHits = 0;
  for (let k = 0; k < laggardCount; k++) {
    const si = order[k];
    if (humanSamples[si].thresholds[TOWER_MIN_INDEX] !== null) laggardHits++;
  }
  return {
    results: humanSamples,
    room: {
      seed,
      samples: humans,
      frames: processedFrames,
      dualCapFrames,
      allCapFrames,
      towerSpawns: rb.towerRebuiltTotal,
      terraceSpawns: rb.terraceRebuiltTotal,
      towerSlots: rb.towerSlots,
      laggards: laggardCount,
      laggardHits,
    },
  };
}

function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN;
}

function quantileSorted(sorted: number[], q: number): number {
  if (!sorted.length) return NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function quantileAll(values: Array<number | null>, censor: number, q: number): number {
  const sorted = values.map((v) => (v === null ? censor : v)).sort((a, b) => a - b);
  return quantileSorted(sorted, q);
}

function main(): void {
  const a = parseArgs();
  const samples: RunResult[] = [];
  const rooms: RoomStats[] = [];
  for (const seed of a.seeds) {
    const out = a.mode === 'single' ? runSingle(seed, a) : runOnline(seed, a);
    samples.push(...out.results);
    if (out.room) rooms.push(out.room);
  }
  const lines: string[] = [];
  lines.push(
    `# mode=${a.mode} game=${a.game} seats=${a.seats} aiSeats=${a.aiSeats} strategy=${a.strategy} ai=${a.ai} seeds=${a.seeds.length} samples=${samples.length} rooms=${rooms.length}`,
  );
  const censor = samples.length ? samples[0].duration : 120;
  for (let i = 0; i < THRESHOLDS.length; i++) {
    const vals = samples.map((r) => r.thresholds[i]);
    const achieved = vals.filter((t): t is number => t !== null);
    const p25 = quantileAll(vals, censor, 0.25);
    const p50 = quantileAll(vals, censor, 0.5);
    const p90 = quantileAll(vals, censor, 0.9);
    lines.push(
      `threshold ${THRESHOLD_LABELS[i]}: hit ${achieved.length}/${samples.length} (${(100 * achieved.length / Math.max(1, samples.length)).toFixed(1)}%) all[p25=${p25.toFixed(1)} median=${p50.toFixed(1)} p90=${p90.toFixed(1)}] hitMean=${achieved.length ? mean(achieved).toFixed(1) : '-'}`,
    );
  }
  const fb = samples.map((r) => r.firstBuildingSec).filter((t): t is number => t !== null);
  lines.push(`firstBuilding: hit ${fb.length}/${samples.length} mean=${fb.length ? mean(fb).toFixed(1) : '-'}`);
  lines.push(
    `radius@30/60/90/120: ${mean(samples.map((r) => r.rAt.t30)).toFixed(2)} / ${mean(samples.map((r) => r.rAt.t60)).toFixed(2)} / ${mean(samples.map((r) => r.rAt.t90)).toFixed(2)} / ${mean(samples.map((r) => r.rAt.t120)).toFixed(2)}`,
  );
  lines.push(
    `buildingsLeft90/120: ${mean(samples.map((r) => r.buildingsLeft90)).toFixed(1)} / ${mean(samples.map((r) => r.buildingsLeft120)).toFixed(1)}; buildingsEaten=${mean(samples.map((r) => r.buildingsEaten)).toFixed(1)} towerEats=${mean(samples.map((r) => r.towerEats)).toFixed(2)} terraceEats=${mean(samples.map((r) => r.terraceEats)).toFixed(2)} eaten=${mean(samples.map((r) => r.eaten)).toFixed(1)} score=${mean(samples.map((r) => r.score)).toFixed(0)} deaths=${mean(samples.map((r) => r.deaths)).toFixed(2)}`,
  );
  if (rooms.length) {
    const dualPct = rooms.map((rm) => 100 * rm.dualCapFrames / Math.max(1, rm.frames));
    const allPct = rooms.map((rm) => 100 * rm.allCapFrames / Math.max(1, rm.frames));
    const laggards = rooms.reduce((s, rm) => s + rm.laggards, 0);
    const lagHits = rooms.reduce((s, rm) => s + rm.laggardHits, 0);
    lines.push(
      `dualCapFramePct(>=2 scripted capped): mean=${mean(dualPct).toFixed(1)}% median=${quantileSorted([...dualPct].sort((x, y) => x - y), 0.5).toFixed(1)}%; allScriptCappedFramePct=${mean(allPct).toFixed(1)}%`,
    );
    lines.push(
      `laggards@30s hit 4.35: ${lagHits}/${laggards} (${(100 * lagHits / Math.max(1, laggards)).toFixed(1)}%)`,
    );
    lines.push(
      `rebuild: towerSpawns/room=${mean(rooms.map((r) => r.towerSpawns)).toFixed(2)} (total=${rooms.reduce((s, r) => s + r.towerSpawns, 0)}, initialTowerSlots/room=${mean(rooms.map((r) => r.towerSlots)).toFixed(1)}) terraceSpawns/room=${mean(rooms.map((r) => r.terraceSpawns)).toFixed(2)}`,
    );
  } else {
    lines.push(
      `rebuild: towerSpawns/run=${mean(samples.map((r) => r.towerSpawns)).toFixed(2)} (total=${samples.reduce((s, r) => s + r.towerSpawns, 0)}) terraceSpawns/run=${mean(samples.map((r) => r.terraceSpawns)).toFixed(2)}`,
    );
  }
  lines.push(
    `gainAtSizes: ${[0.3, 0.8, 1.2, 1.45, 1.9, 2.15, 2.35, 2.88, 3.3, 3.75, 4.1, 4.35, 5.1].map((s) => `${s}:${growthArea(s).toFixed(3)}`).join(' ')}`,
  );
  lines.push(`startR=${NET_START_RADIUS}`);
  console.log(lines.join('\n'));
}

main();
