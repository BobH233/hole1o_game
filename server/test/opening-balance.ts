// 开局密度与平衡评估（离线、可独立运行；程序玩家估计，不是真人样本）。
//
// 用法（server 目录下）：
//   node --import tsx test/opening-balance.ts
// 环境变量：
//   OPENING_SEEDS=8   缩减种子数（1..32，默认 32）
//   OPENING_JSON=1    改为输出 JSON
//
// 边界：只读调用真实单机 Simulation（60Hz，玩家1+AI3）与好友房 buildRoundLayout
// 首对出生点 + Match（20Hz，两真人无 AI 补位），不改产品规则或数值；8 人仅抽验
// 真实 8 席 Match 初始（tick=-1）开局资源，不跑 30s 对局。不写任何文件。

import {
  EAT_RATIO,
  FIXED_DT,
  MAX_LEVEL,
  START_RADIUS,
  levelForRadius,
} from '../../src/game/sim/constants';
import { Simulation } from '../../src/game/sim/simulation';
import {
  NET_START_RADIUS,
  PLAYER_COLORS,
  TICK_RATE,
  type EntityDef,
  type EntityKind,
  type NetEntityState,
  type NetHoleState,
  type RoundLayout,
} from '../../shared/protocol';
import { buildRoundLayout } from '../src/layout';
import { Match, type MatchSeatConfig } from '../src/match';

const EPS = 1e-6;
const BASE_SEED = 0x51a7c0de;
const SEED_STRIDE = 0x9e3779b1;
const DEFAULT_SEEDS = 32;
const OPENING_SEC = 30;
const SHORT_GAP_SEC = 1.0;
const DIRS = 16;
const RAY_LEN = 10;
const EAT_REACH = 0.28;
const BUILDING_KINDS = new Set<EntityKind>(['house', 'building', 'tall', 'landmark']);
const NON_FOOD_KINDS = new Set<EntityKind>(['gold', 'cargo', 'drop']);

interface WorldEntity {
  def: EntityDef;
  active: boolean;
  x: number;
  z: number;
}

interface FoodPoint {
  id: string;
  size: number;
  x: number;
  z: number;
  static: boolean;
  reach: number;
}

interface DensityField {
  staticFoods: FoodPoint[];
  peds: Array<{ x: number; z: number }>;
  rayFoods: FoodPoint[];
}

interface SpawnDensity {
  static5: number;
  static8: number;
  ped5: number;
  ped8: number;
  dir0: number;
  dirGe3: number;
  inReach: number;
}

interface HoleLike {
  x: number;
  z: number;
  r: number;
}

interface NumStat {
  n: number;
  mean: number | null;
  median: number | null;
  min: number | null;
  max: number | null;
}

interface DensitySummary {
  n: number;
  static5: NumStat;
  ped5: NumStat;
  static8: NumStat;
  ped8: NumStat;
  dirZeroPct: number | null;
  dirGe3Pct: number | null;
}

interface SeatRun {
  firstEatSec: number | null;
  firstBuildingSec: number | null;
  eatsAt3: number;
  eatsAt10: number;
  eatsAt30: number;
  radiusAt10: number;
  radiusAt30: number;
  maxLevelAt10: boolean;
  maxLevelAt30: boolean;
  scoreAt30: number;
  shortGapPairs: number;
  consecutivePairs: number;
}

interface NearestSummary {
  n: number;
  firstEatSec: NumStat;
  firstEatAchievedPct: number | null;
  firstBuildingSec: NumStat;
  firstBuildingAchievedPct: number | null;
  firstBuildingMissingPct: number | null;
  eatsAt3: NumStat;
  eatsAt10: NumStat;
  eatsAt30: NumStat;
  radiusAt10: NumStat;
  radiusAt30: NumStat;
  maxLevelAt10Pct: number | null;
  maxLevelAt30Pct: number | null;
  scoreAt30: NumStat;
  shortGapPairs: NumStat;
  shortGapPairSharePct: number | null;
}

interface PairDiffRow {
  key: string;
  label: string;
  n: number;
  side0Mean: number | null;
  side1Mean: number | null;
  signedMeanDiff: number | null;
  absMeanDiff: number | null;
  absMedianDiff: number | null;
}

interface IdleOne {
  eats: number;
  holeEats: number;
}

interface IdleSummary {
  games: number;
  eatEvents: number;
  holeEatEvents: number;
  gamesWithEvents: number;
  badSeeds: number[];
}

function parseSeedCount(): number {
  const raw = process.env.OPENING_SEEDS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_SEEDS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > DEFAULT_SEEDS) {
    throw new Error(`OPENING_SEEDS 需为 1..${DEFAULT_SEEDS} 的整数，收到 ${JSON.stringify(raw)}`);
  }
  return n;
}

function seedsFor(count: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < count; i++) out.push((BASE_SEED + Math.imul(i + 1, SEED_STRIDE)) >>> 0);
  return out;
}

function mean(xs: number[]): number | null {
  if (xs.length === 0) return null;
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const a = [...xs].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 === 1 ? a[m] : (a[m - 1] + a[m]) / 2;
}

function stat(xs: number[]): NumStat {
  if (xs.length === 0) return { n: 0, mean: null, median: null, min: null, max: null };
  return {
    n: xs.length,
    mean: mean(xs),
    median: median(xs),
    min: Math.min(...xs),
    max: Math.max(...xs),
  };
}

function pct(num: number, den: number): number | null {
  return den > 0 ? (num / den) * 100 : null;
}

function fmt(v: number | null | undefined, digits = 2): string {
  return v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(digits);
}

function fmtPct(v: number | null | undefined, digits = 1): string {
  return v === null || v === undefined || !Number.isFinite(v) ? '—' : `${v.toFixed(digits)}%`;
}

function worldFromSim(sim: Simulation): WorldEntity[] {
  return sim.layout.entities.map((def) => {
    const st = sim.state.entities[def.id];
    return { def, active: Boolean(st?.active), x: st?.x ?? def.x, z: st?.z ?? def.z };
  });
}

function worldFromMatch(layout: RoundLayout, states: NetEntityState[]): WorldEntity[] {
  return layout.entities.map((def, i) => {
    const st = states[i];
    return { def, active: Boolean(st?.active), x: st?.x ?? def.x, z: st?.z ?? def.z };
  });
}

function buildDensityField(ents: WorldEntity[], r0: number): DensityField {
  const staticFoods: FoodPoint[] = [];
  const peds: Array<{ x: number; z: number }> = [];
  const rayFoods: FoodPoint[] = [];
  const maxSize = r0 * EAT_RATIO + EPS;
  for (const e of ents) {
    if (!e.active) continue;
    if (e.def.kind === 'ped') peds.push({ x: e.x, z: e.z });
    if (NON_FOOD_KINDS.has(e.def.kind)) continue;
    if (e.def.size > maxSize) continue;
    const f: FoodPoint = {
      id: e.def.id,
      size: e.def.size,
      x: e.x,
      z: e.z,
      static: !e.def.routeId,
      reach: r0 + e.def.size * EAT_REACH,
    };
    rayFoods.push(f);
    if (f.static) staticFoods.push(f);
  }
  return { staticFoods, peds, rayFoods };
}

function measureSpawn(sx: number, sz: number, field: DensityField): SpawnDensity {
  let static5 = 0;
  let static8 = 0;
  let ped5 = 0;
  let ped8 = 0;
  for (const f of field.staticFoods) {
    const d = Math.hypot(f.x - sx, f.z - sz);
    if (d <= 5 + EPS) static5 += 1;
    if (d <= 8 + EPS) static8 += 1;
  }
  for (const p of field.peds) {
    const d = Math.hypot(p.x - sx, p.z - sz);
    if (d <= 5 + EPS) ped5 += 1;
    if (d <= 8 + EPS) ped8 += 1;
  }
  let dir0 = 0;
  let dirGe3 = 0;
  let inReach = 0;
  for (const f of field.rayFoods) {
    if (Math.hypot(f.x - sx, f.z - sz) <= f.reach + EPS) inReach += 1;
  }
  for (let k = 0; k < DIRS; k++) {
    const ang = (k * Math.PI * 2) / DIRS;
    const dx = Math.cos(ang);
    const dz = Math.sin(ang);
    let hits = 0;
    for (const f of field.rayFoods) {
      const ex = f.x - sx;
      const ez = f.z - sz;
      const proj = ex * dx + ez * dz;
      const perp2 = Math.max(0, ex * ex + ez * ez - proj * proj);
      const reach2 = f.reach * f.reach;
      if (perp2 > reach2 + EPS) continue;
      const half = Math.sqrt(Math.max(0, reach2 - perp2));
      if (proj + half >= -EPS && proj - half <= RAY_LEN + EPS) hits += 1;
    }
    if (hits === 0) dir0 += 1;
    if (hits >= 3) dirGe3 += 1;
  }
  return { static5, static8, ped5, ped8, dir0, dirGe3, inReach };
}

function summarizeDensity(rows: SpawnDensity[]): DensitySummary {
  const zeroDirs = rows.reduce((n, r) => n + r.dir0, 0);
  const ge3Dirs = rows.reduce((n, r) => n + r.dirGe3, 0);
  return {
    n: rows.length,
    static5: stat(rows.map((r) => r.static5)),
    ped5: stat(rows.map((r) => r.ped5)),
    static8: stat(rows.map((r) => r.static8)),
    ped8: stat(rows.map((r) => r.ped8)),
    dirZeroPct: pct(zeroDirs, rows.length * DIRS),
    dirGe3Pct: pct(ge3Dirs, rows.length * DIRS),
  };
}

function dirFromTarget(hx: number, hz: number, tx: number, tz: number): { x: number; z: number } {
  const d = Math.hypot(tx - hx, tz - hz);
  if (!(d > 1e-9)) return { x: 0, z: 0 };
  return { x: (tx - hx) / d, z: (tz - hz) / d };
}

function nearestSimDirection(sim: Simulation, h: HoleLike): { x: number; z: number } {
  let bestD = Infinity;
  let bestId = '';
  let tx = 0;
  let tz = 0;
  for (const def of sim.layout.entities) {
    if (NON_FOOD_KINDS.has(def.kind)) continue;
    if (def.size > h.r * EAT_RATIO + EPS) continue;
    const st = sim.state.entities[def.id];
    if (!st?.active) continue;
    const d = Math.hypot(st.x - h.x, st.z - h.z);
    const id = def.id;
    if (d < bestD - EPS || (Math.abs(d - bestD) <= EPS && id < bestId)) {
      bestD = d;
      bestId = id;
      tx = st.x;
      tz = st.z;
    }
  }
  return Number.isFinite(bestD) ? dirFromTarget(h.x, h.z, tx, tz) : { x: 0, z: 0 };
}

function nearestMatchDirection(
  h: HoleLike,
  defs: EntityDef[],
  states: NetEntityState[],
): { x: number; z: number } {
  let bestD = Infinity;
  let bestId = '';
  let tx = 0;
  let tz = 0;
  const n = Math.min(defs.length, states.length);
  for (let i = 0; i < n; i++) {
    const def = defs[i];
    const st = states[i];
    if (!st.active) continue;
    if (NON_FOOD_KINDS.has(def.kind)) continue;
    if (def.size > h.r * EAT_RATIO + EPS) continue;
    const d = Math.hypot(st.x - h.x, st.z - h.z);
    if (d < bestD - EPS || (Math.abs(d - bestD) <= EPS && def.id < bestId)) {
      bestD = d;
      bestId = def.id;
      tx = st.x;
      tz = st.z;
    }
  }
  return Number.isFinite(bestD) ? dirFromTarget(h.x, h.z, tx, tz) : { x: 0, z: 0 };
}

function isMaxLevel(radius: number): boolean {
  return levelForRadius(radius) >= MAX_LEVEL;
}

function emptySeatRun(): SeatRun {
  return {
    firstEatSec: null,
    firstBuildingSec: null,
    eatsAt3: 0,
    eatsAt10: 0,
    eatsAt30: 0,
    radiusAt10: NET_START_RADIUS,
    radiusAt30: NET_START_RADIUS,
    maxLevelAt10: false,
    maxLevelAt30: false,
    scoreAt30: 0,
    shortGapPairs: 0,
    consecutivePairs: 0,
  };
}

function recordEat(run: SeatRun, t: number, lastEat: number | null, kind: EntityKind): number {
  run.eatsAt30 += 1;
  if (run.firstEatSec === null) run.firstEatSec = t;
  if (lastEat !== null) {
    run.consecutivePairs += 1;
    if (t - lastEat <= SHORT_GAP_SEC + EPS) run.shortGapPairs += 1;
  }
  if (BUILDING_KINDS.has(kind) && run.firstBuildingSec === null) run.firstBuildingSec = t;
  return t;
}

function runSpNearest(sim: Simulation): SeatRun {
  const run = emptySeatRun();
  const snap3 = Math.round(3 / FIXED_DT);
  const snap10 = Math.round(10 / FIXED_DT);
  const snap30 = Math.round(OPENING_SEC / FIXED_DT);
  let lastEat: number | null = null;
  let seq = 0;
  for (let step = 1; step <= snap30; step++) {
    const h = sim.state.holes.find((x) => x.id === 'player');
    const dir = h && h.alive ? nearestSimDirection(sim, h) : { x: 0, z: 0 };
    seq += 1;
    const events = sim.step(FIXED_DT, { player: { seq, moveX: dir.x, moveZ: dir.z } });
    const t = step * FIXED_DT;
    for (const ev of events) {
      if (ev.type === 'eat' && ev.holeId === 'player') lastEat = recordEat(run, t, lastEat, ev.kind);
    }
    if (step === snap3) run.eatsAt3 = run.eatsAt30;
    if (step === snap10) {
      run.eatsAt10 = run.eatsAt30;
      const p = sim.state.holes.find((x) => x.id === 'player');
      run.radiusAt10 = p?.r ?? START_RADIUS;
      run.maxLevelAt10 = isMaxLevel(run.radiusAt10);
    }
    if (step === snap30) {
      const p = sim.state.holes.find((x) => x.id === 'player');
      run.radiusAt30 = p?.r ?? START_RADIUS;
      run.maxLevelAt30 = isMaxLevel(run.radiusAt30);
      run.scoreAt30 = p?.score ?? 0;
    }
  }
  return run;
}

function runSpIdle(seed: number, steps: number): IdleOne {
  const sim = new Simulation('race', 'playing', { mapSeed: seed, rngSeed: seed });
  let eats = 0;
  let holeEats = 0;
  for (let step = 0; step < steps; step++) {
    for (const ev of sim.step(FIXED_DT, {})) {
      if (ev.type === 'eat' && ev.holeId === 'player') eats += 1;
      if (ev.type === 'holeEat' && ev.eaterId === 'player') holeEats += 1;
    }
  }
  return { eats, holeEats };
}

function makeHumanSeats(count: number): MatchSeatConfig[] {
  const out: MatchSeatConfig[] = [];
  for (let i = 0; i < count; i++) {
    const c = PLAYER_COLORS[i % PLAYER_COLORS.length];
    out.push({
      playerId: `p${i + 1}`,
      name: `脚本${i + 1}`,
      isHuman: true,
      colorId: c.id,
      colorA: c.colorA,
      colorB: c.colorB,
      colorC: c.colorC,
    });
  }
  return out;
}

function makeMatch(layout: RoundLayout, seed: number, tag: string, seats: MatchSeatConfig[]): Match {
  return new Match({ roomId: 'opening-balance', matchId: `${tag}-${seed}`, seed, layout, seats });
}

function runMpNearest(match: Match, layout: RoundLayout): { seats: [SeatRun, SeatRun]; holeEatEvents: number } {
  const seats: [SeatRun, SeatRun] = [emptySeatRun(), emptySeatRun()];
  const lastEat: [number | null, number | null] = [null, null];
  const ids = ['p1', 'p2'];
  const frames = OPENING_SEC * TICK_RATE;
  const f3 = 3 * TICK_RATE - 1;
  const f10 = 10 * TICK_RATE - 1;
  const f30 = frames - 1;
  let holeEatEvents = 0;
  for (let frame = 0; frame < frames; frame++) {
    const holes = match.getHoles();
    const states = match.getEntityStates();
    const inputs: Record<string, { moveX: number; moveZ: number }> = {};
    for (let s = 0; s < 2; s++) {
      const h = holes[s];
      const dir = h.alive ? nearestMatchDirection(h, layout.entities, states) : { x: 0, z: 0 };
      inputs[ids[s]] = { moveX: dir.x, moveZ: dir.z };
    }
    const step = match.stepFrame(frame, inputs);
    const t = (frame + 1) / TICK_RATE;
    for (const ev of step.events) {
      if (ev.type === 'eat') {
        if (ev.holeId === ids[0]) {
          lastEat[0] = recordEat(seats[0], t, lastEat[0], ev.kind);
        } else if (ev.holeId === ids[1]) {
          lastEat[1] = recordEat(seats[1], t, lastEat[1], ev.kind);
        }
      } else if (ev.type === 'holeEat') {
        holeEatEvents += 1;
      }
    }
    if (frame === f3) {
      for (const run of seats) run.eatsAt3 = run.eatsAt30;
    }
    if (frame === f10) {
      const now = match.getHoles();
      for (let s = 0; s < 2; s++) {
        seats[s].eatsAt10 = seats[s].eatsAt30;
        seats[s].radiusAt10 = now[s].r;
        seats[s].maxLevelAt10 = isMaxLevel(now[s].r);
      }
    }
    if (frame === f30) {
      const now = match.getHoles();
      for (let s = 0; s < 2; s++) {
        seats[s].radiusAt30 = now[s].r;
        seats[s].maxLevelAt30 = isMaxLevel(now[s].r);
        seats[s].scoreAt30 = now[s].score;
      }
    }
  }
  return { seats, holeEatEvents };
}

function runMpIdle(layout: RoundLayout, seed: number): IdleOne {
  const match = makeMatch(layout, seed, 'idle2', makeHumanSeats(2));
  let eats = 0;
  let holeEats = 0;
  const frames = OPENING_SEC * TICK_RATE;
  for (let frame = 0; frame < frames; frame++) {
    const step = match.stepFrame(frame, {});
    for (const ev of step.events) {
      if (ev.type === 'eat') eats += 1;
      else if (ev.type === 'holeEat') holeEats += 1;
    }
  }
  return { eats, holeEats };
}

function summarizeRuns(runs: SeatRun[]): NearestSummary {
  const n = runs.length;
  const firstEat = runs.map((r) => r.firstEatSec).filter((x): x is number => x !== null);
  const firstBuilding = runs.map((r) => r.firstBuildingSec).filter((x): x is number => x !== null);
  const pairs = runs.reduce((s, r) => s + r.consecutivePairs, 0);
  const shortPairs = runs.reduce((s, r) => s + r.shortGapPairs, 0);
  return {
    n,
    firstEatSec: stat(firstEat),
    firstEatAchievedPct: pct(firstEat.length, n),
    firstBuildingSec: stat(firstBuilding),
    firstBuildingAchievedPct: pct(firstBuilding.length, n),
    firstBuildingMissingPct: pct(n - firstBuilding.length, n),
    eatsAt3: stat(runs.map((r) => r.eatsAt3)),
    eatsAt10: stat(runs.map((r) => r.eatsAt10)),
    eatsAt30: stat(runs.map((r) => r.eatsAt30)),
    radiusAt10: stat(runs.map((r) => r.radiusAt10)),
    radiusAt30: stat(runs.map((r) => r.radiusAt30)),
    maxLevelAt10Pct: pct(runs.filter((r) => r.maxLevelAt10).length, n),
    maxLevelAt30Pct: pct(runs.filter((r) => r.maxLevelAt30).length, n),
    scoreAt30: stat(runs.map((r) => r.scoreAt30)),
    shortGapPairs: stat(runs.map((r) => r.shortGapPairs)),
    shortGapPairSharePct: pct(shortPairs, pairs),
  };
}

function pairDiffRow(
  key: string,
  label: string,
  a: Array<number | null>,
  b: Array<number | null>,
): PairDiffRow {
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (x === null || y === null || !Number.isFinite(x) || !Number.isFinite(y)) continue;
    xs.push(x);
    ys.push(y);
  }
  const diffs = xs.map((x, i) => x - ys[i]);
  const absDiffs = diffs.map((d) => Math.abs(d));
  return {
    key,
    label,
    n: xs.length,
    side0Mean: mean(xs),
    side1Mean: mean(ys),
    signedMeanDiff: mean(diffs),
    absMeanDiff: mean(absDiffs),
    absMedianDiff: median(absDiffs),
  };
}

function summarizeIdle(rows: Array<{ seed: number; one: IdleOne }>): IdleSummary {
  let eatEvents = 0;
  let holeEatEvents = 0;
  const badSeeds: number[] = [];
  for (const { seed, one } of rows) {
    eatEvents += one.eats;
    holeEatEvents += one.holeEats;
    if (one.eats > 0 || one.holeEats > 0) badSeeds.push(seed);
  }
  return {
    games: rows.length,
    eatEvents,
    holeEatEvents,
    gamesWithEvents: badSeeds.length,
    badSeeds,
  };
}

function main(): void {
  const seedCount = parseSeedCount();
  const seeds = seedsFor(seedCount);
  const issues: string[] = [];

  const spPlayerRows: SpawnDensity[] = [];
  const spAIRows: SpawnDensity[] = [];
  const spRuns: SeatRun[] = [];
  const spIdleRows: Array<{ seed: number; one: IdleOne }> = [];

  const mpSeatRows: [SpawnDensity[], SpawnDensity[]] = [[], []];
  const mpPairDensities: Array<{ seed: number; seats: [SpawnDensity, SpawnDensity] }> = [];
  const mp8AllRows: SpawnDensity[] = [];
  const mp8SeatRows: SpawnDensity[][] = Array.from({ length: 8 }, () => []);
  const mpRuns: SeatRun[][] = [[], []];
  const mpRunsPerGame: Array<{ seed: number; seats: [SeatRun, SeatRun] }> = [];
  const mpIdleRows: Array<{ seed: number; one: IdleOne }> = [];
  let mpHoleEatEvents = 0;

  const spIdleSteps = OPENING_SEC * Math.round(1 / FIXED_DT);

  for (const seed of seeds) {
    // ---- 单机 Simulation：初始密度 + 固定就近 30s + 无输入检查 ----
    const sim = new Simulation('race', 'playing', { mapSeed: seed, rngSeed: seed });
    const spField = buildDensityField(worldFromSim(sim), START_RADIUS);
    const spHoles = sim.state.holes.slice();
    if (spHoles.length < 4) issues.push(`单机 seed=${seed} 洞数=${spHoles.length}`);
    for (let i = 0; i < spHoles.length; i++) {
      const row = measureSpawn(spHoles[i].x, spHoles[i].z, spField);
      if (i === 0) spPlayerRows.push(row);
      else spAIRows.push(row);
    }
    spRuns.push(runSpNearest(sim));
    spIdleRows.push({ seed, one: runSpIdle(seed, spIdleSteps) });

    // ---- 好友房：真实 buildRoundLayout 首对 + Match 两真人无 AI ----
    const layout = buildRoundLayout(seed);
    const match = makeMatch(layout, seed, 'open2', makeHumanSeats(2));
    const holesInit = match.getHoles();
    const statesInit = match.getEntityStates();
    for (let s = 0; s < 2; s++) {
      const sp = layout.initialSpawns[s];
      if (!sp) {
        issues.push(`好友房 seed=${seed} 缺少首对出生点 #${s + 1}`);
        continue;
      }
      if (Math.abs(holesInit[s].x - sp.x) > 2e-3 || Math.abs(holesInit[s].z - sp.z) > 2e-3) {
        issues.push(`好友房 seed=${seed} 席${s + 1}初始坐标与布局出生点不一致`);
      }
    }
    const mpField = buildDensityField(worldFromMatch(layout, statesInit), NET_START_RADIUS);
    const pairDens: [SpawnDensity, SpawnDensity] = [
      measureSpawn(holesInit[0].x, holesInit[0].z, mpField),
      measureSpawn(holesInit[1].x, holesInit[1].z, mpField),
    ];
    for (let s = 0; s < 2; s++) mpSeatRows[s].push(pairDens[s]);
    mpPairDensities.push({ seed, seats: pairDens });

    const mpRun = runMpNearest(match, layout);
    for (let s = 0; s < 2; s++) mpRuns[s].push(mpRun.seats[s]);
    mpRunsPerGame.push({ seed, seats: mpRun.seats });
    mpHoleEatEvents += mpRun.holeEatEvents;
    mpIdleRows.push({ seed, one: runMpIdle(layout, seed) });

    // ---- 8 席抽验：真实 8 人 Match tick=-1 初始状态（不推进对局） ----
    const match8 = makeMatch(layout, seed, 'open8', makeHumanSeats(8));
    const holes8 = match8.getHoles();
    const states8 = match8.getEntityStates();
    const field8 = buildDensityField(worldFromMatch(layout, states8), NET_START_RADIUS);
    if (holes8.length !== 8) issues.push(`8席 seed=${seed} 洞数=${holes8.length}`);
    for (let s = 0; s < Math.min(8, holes8.length); s++) {
      const row = measureSpawn(holes8[s].x, holes8[s].z, field8);
      mp8SeatRows[s].push(row);
      mp8AllRows.push(row);
      const sp = layout.initialSpawns[s];
      if (sp && (Math.abs(holes8[s].x - sp.x) > 2e-3 || Math.abs(holes8[s].z - sp.z) > 2e-3)) {
        issues.push(`8席 seed=${seed} 席${s + 1}初始坐标与布局出生点不一致`);
      }
    }
  }

  const spDensity = summarizeDensity(spPlayerRows);
  const spAIDensity = summarizeDensity(spAIRows);
  const mpSeatDensities = [summarizeDensity(mpSeatRows[0]), summarizeDensity(mpSeatRows[1])] as const;
  const mp8Density = summarizeDensity(mp8AllRows);
  const mp8SeatDensities = mp8SeatRows.map((rows) => summarizeDensity(rows));

  const spNearest = summarizeRuns(spRuns);
  const mpSeatNearest = [summarizeRuns(mpRuns[0]), summarizeRuns(mpRuns[1])] as const;
  const mpPooledNearest = summarizeRuns([...mpRuns[0], ...mpRuns[1]]);

  const pairRuns0 = mpRunsPerGame.map((g) => g.seats[0]);
  const pairRuns1 = mpRunsPerGame.map((g) => g.seats[1]);
  const pairDiffs: PairDiffRow[] = [
    pairDiffRow('firstEatSec', '首吃s', pairRuns0.map((r) => r.firstEatSec), pairRuns1.map((r) => r.firstEatSec)),
    pairDiffRow('eatsAt3', '吞食@3s', pairRuns0.map((r) => r.eatsAt3), pairRuns1.map((r) => r.eatsAt3)),
    pairDiffRow('eatsAt10', '吞食@10s', pairRuns0.map((r) => r.eatsAt10), pairRuns1.map((r) => r.eatsAt10)),
    pairDiffRow('eatsAt30', '吞食@30s', pairRuns0.map((r) => r.eatsAt30), pairRuns1.map((r) => r.eatsAt30)),
    pairDiffRow('shortGapPairs', '短间隔≤1s均次', pairRuns0.map((r) => r.shortGapPairs), pairRuns1.map((r) => r.shortGapPairs)),
    pairDiffRow('radiusAt10', 'r@10s', pairRuns0.map((r) => r.radiusAt10), pairRuns1.map((r) => r.radiusAt10)),
    pairDiffRow('radiusAt30', 'r@30s', pairRuns0.map((r) => r.radiusAt30), pairRuns1.map((r) => r.radiusAt30)),
    pairDiffRow('scoreAt30', '分@30s', pairRuns0.map((r) => r.scoreAt30), pairRuns1.map((r) => r.scoreAt30)),
    pairDiffRow(
      'spawnStatic8',
      '初始8格静物',
      mpPairDensities.map((d) => d.seats[0].static8),
      mpPairDensities.map((d) => d.seats[1].static8),
    ),
    pairDiffRow(
      'spawnPed8',
      '初始8格行人',
      mpPairDensities.map((d) => d.seats[0].ped8),
      mpPairDensities.map((d) => d.seats[1].ped8),
    ),
    pairDiffRow(
      'spawnDirGe3Pct',
      '初始方向≥3%',
      mpPairDensities.map((d) => (d.seats[0].dirGe3 / DIRS) * 100),
      mpPairDensities.map((d) => (d.seats[1].dirGe3 / DIRS) * 100),
    ),
  ];

  const spIdle = summarizeIdle(spIdleRows);
  const mpIdle = summarizeIdle(mpIdleRows);
  const initialInReach = {
    spPlayer: spPlayerRows.reduce((n, r) => n + r.inReach, 0),
    mpSeat1: mpPairDensities.reduce((n, d) => n + d.seats[0].inReach, 0),
    mpSeat2: mpPairDensities.reduce((n, d) => n + d.seats[1].inReach, 0),
    mp8: mp8AllRows.reduce((n, r) => n + r.inReach, 0),
  };

  const report = {
    meta: {
      seeds: seedCount,
      seedFormula: '(0x51a7c0de + Math.imul(i+1, 0x9e3779b1)) >>> 0',
      seedValues: seeds,
      contexts: {
        singlePlayer: 'Simulation 60Hz, player + 3 AI',
        friendPair: 'buildRoundLayout initialSpawns[0..1] + Match 20Hz, 2 humans no AI',
        eightSeat: 'Match 8 humans tick=-1 initial state only, no stepping',
      },
      notes:
        'Program-player estimate, not human data. Immediate edible: active non-gold/cargo/drop with size <= r*EAT_RATIO. 5/8 count = center distance. 16 rays = segment [0,10] vs eat circle radius r+size*0.28. Nearest strategy targets nearest active edible entity every step/frame with unit direction; short gap <=1s; first building = house/building/tall/landmark within 30s.',
    },
    density: {
      spPlayer: spDensity,
      spAI: spAIDensity,
      mpSeat1: mpSeatDensities[0],
      mpSeat2: mpSeatDensities[1],
      mp8: mp8Density,
      mp8Seats: mp8SeatDensities,
    },
    nearest: {
      sp: spNearest,
      mp: {
        seat1: mpSeatNearest[0],
        seat2: mpSeatNearest[1],
        pooled: mpPooledNearest,
        holeEatEvents: mpHoleEatEvents,
        pairDiffs,
      },
    },
    idle: {
      initialInReach,
      spPlayerNoInput: spIdle,
      mpPairNoInput: mpIdle,
    },
    issues,
  };

  if (process.env.OPENING_JSON === '1') {
    const text = JSON.stringify(
      report,
      (_key, value) => (typeof value === 'number' ? Math.round(value * 10000) / 10000 : value),
      2,
    );
    console.log(text);
    return;
  }

  const lines: string[] = [];
  lines.push('开局密度与平衡评估（程序玩家估计，非真人样本）');
  lines.push(
    `种子 ${seedCount}/${DEFAULT_SEEDS}: (0x51a7c0de + Math.imul(i+1, 0x9e3779b1)) >>> 0 / OPENING_SEEDS 可缩减`,
  );
  lines.push(
    '口径: 单机=真实 Simulation 60Hz(玩家+3AI)；好友房=真实 buildRoundLayout 首对 + Match 20Hz(2真人无AI)；8席=真实8人 Match tick=-1 静态开局(不推进)。',
  );
  lines.push(
    '可立即吃=活跃非金箱/货物且 size<=r*EAT_RATIO(0.92)；5/8格按中心距；16方向=前10格射线与吞食圆(r+size*0.28)相交的静物+行人去重。',
  );
  lines.push(
    `策略: 每步/帧选最近可立即吞食实体并输出朝向单位方向(正常速度、无寻路/避让/道具目标)；短间隔连吃=相邻吃间隔<=${SHORT_GAP_SEC}s；首楼=house/building/tall/landmark(前${OPENING_SEC}s未达单列)。`,
  );
  lines.push('');

  const densityCell = (s: NumStat): string =>
    s.mean === null ? '—' : `${s.mean.toFixed(2)}[${fmt(s.min, 0)}~${fmt(s.max, 0)}]`;
  lines.push('[1] 出生点开局密度（真实初始坐标；均值[最小~最大]）');
  lines.push('范围 | 样本 | 5格静物 | 5格行人 | 8格静物 | 8格行人 | 16方向零命中 | 16方向能≥3');
  for (const [label, d] of [
    ['单机-玩家', spDensity],
    ['单机-AI洞(3/局)', spAIDensity],
    ['好友房-首对席1', mpSeatDensities[0]],
    ['好友房-首对席2', mpSeatDensities[1]],
    ['好友房-8席抽验', mp8Density],
  ] as Array<[string, DensitySummary]>) {
    lines.push(
      [
        label,
        String(d.n),
        densityCell(d.static5),
        densityCell(d.ped5),
        densityCell(d.static8),
        densityCell(d.ped8),
        fmtPct(d.dirZeroPct),
        fmtPct(d.dirGe3Pct),
      ].join(' | '),
    );
  }
  lines.push('');

  const mm = (s: NumStat, digits = 2): string => `${fmt(s.mean, digits)}/${fmt(s.median, digits)}`;
  const nearestA = (label: string, s: NearestSummary): string =>
    [
      label,
      String(s.n),
      `${mm(s.firstEatSec, 2)} (${fmtPct(s.firstEatAchievedPct)})`,
      mm(s.eatsAt3, 1),
      mm(s.eatsAt10, 1),
      mm(s.eatsAt30, 1),
      `${fmt(s.shortGapPairs.mean, 2)} (${fmtPct(s.shortGapPairSharePct)})`,
    ].join(' | ');
  const nearestB = (label: string, s: NearestSummary): string =>
    [
      label,
      `${fmtPct(s.firstBuildingAchievedPct)} (未达${fmtPct(s.firstBuildingMissingPct)})`,
      mm(s.firstBuildingSec, 2),
      `${mm(s.radiusAt10, 2)} (${fmtPct(s.maxLevelAt10Pct)})`,
      `${mm(s.radiusAt30, 2)} (${fmtPct(s.maxLevelAt30Pct)})`,
      mm(s.scoreAt30, 0),
    ].join(' | ');

  const nearestRows: Array<[string, NearestSummary]> = [
    ['单机-玩家', spNearest],
    ['好友房-席1', mpSeatNearest[0]],
    ['好友房-席2', mpSeatNearest[1]],
    ['好友房-两席合计', mpPooledNearest],
  ];

  lines.push('[2] 固定就近策略前30秒（均值/中位；程序玩家正常速度输入）');
  lines.push('范围 | 样本 | 首吃s 均/中(达成%) | 吞食@3s 均/中 | 吞食@10s 均/中 | 吞食@30s 均/中 | 短间隔≤1s 均次(占相邻对%)');
  for (const [label, s] of nearestRows) lines.push(nearestA(label, s));
  lines.push('');
  lines.push('范围 | 首楼达成%(未达%) | 首楼s 均/中(达成者) | r@10s 均/中(满级%) | r@30s 均/中(满级%) | 分@30s 均/中');
  for (const [label, s] of nearestRows) lines.push(nearestB(label, s));
  lines.push('');

  lines.push(
    `[3] 双人首对开局两侧差（同种子席1−席2；前30s双人互吞事件 ${mpHoleEatEvents} 次）`,
  );
  lines.push('指标 | 配对数 | 席1均 | 席2均 | 均值差(1−2) | |差|均 | |差|中位');
  for (const row of pairDiffs) {
    const digits = row.key === 'scoreAt30' ? 0 : row.key === 'spawnDirGe3Pct' ? 1 : 2;
    lines.push(
      [
        row.label,
        String(row.n),
        fmt(row.side0Mean, digits),
        fmt(row.side1Mean, digits),
        fmt(row.signedMeanDiff, digits),
        fmt(row.absMeanDiff, digits),
        fmt(row.absMedianDiff, digits),
      ].join(' | '),
    );
  }
  lines.push('');

  lines.push('[4] 8席开局资源公平度（抽验：真实8人 Match tick=-1，均值/席）');
  lines.push('席位 | 5格静物 | 5格行人 | 8格静物 | 8格行人 | 16方向零命中 | 16方向能≥3');
  for (let s = 0; s < mp8SeatDensities.length; s++) {
    const d = mp8SeatDensities[s];
    lines.push(
      [
        `席${s + 1}`,
        fmt(d.static5.mean, 2),
        fmt(d.ped5.mean, 2),
        fmt(d.static8.mean, 2),
        fmt(d.ped8.mean, 2),
        fmtPct(d.dirZeroPct),
        fmtPct(d.dirGe3Pct),
      ].join(' | '),
    );
  }
  const seatMetrics: Array<{ label: string; values: number[]; digits: number; pctUnit?: boolean }> = [
    { label: '5格静物', values: mp8SeatDensities.map((d) => d.static5.mean ?? NaN), digits: 2 },
    { label: '5格行人', values: mp8SeatDensities.map((d) => d.ped5.mean ?? NaN), digits: 2 },
    { label: '8格静物', values: mp8SeatDensities.map((d) => d.static8.mean ?? NaN), digits: 2 },
    { label: '8格行人', values: mp8SeatDensities.map((d) => d.ped8.mean ?? NaN), digits: 2 },
    { label: '方向零命中%', values: mp8SeatDensities.map((d) => d.dirZeroPct ?? NaN), digits: 1, pctUnit: true },
    { label: '方向≥3%', values: mp8SeatDensities.map((d) => d.dirGe3Pct ?? NaN), digits: 1, pctUnit: true },
  ];
  const seatSummary = seatMetrics.map((m) => {
    const lo = Math.min(...m.values);
    const hi = Math.max(...m.values);
    const ratio = lo > 1e-9 ? `${(hi / lo).toFixed(2)}x` : '—';
    const unit = m.pctUnit ? '%' : '';
    return `${m.label} ${ratio}(${lo.toFixed(m.digits)}~${hi.toFixed(m.digits)}${unit})`;
  });
  lines.push(`8席均值最高/最低(范围): ${seatSummary.join('；')}`);
  lines.push('');

  lines.push(`[5] 无操作自动吞食检查（前${OPENING_SEC}s，无任何移动输入）`);
  lines.push(
    `初始0s已在吞食距离内: 单机玩家 ${initialInReach.spPlayer}；好友房首对席1/2 ${initialInReach.mpSeat1}/${initialInReach.mpSeat2}；8席合计 ${initialInReach.mp8}`,
  );
  lines.push(
    `单机玩家: 30s实体吞食 ${spIdle.eatEvents} 次/共${spIdle.games}局；玩家互吞 ${spIdle.holeEatEvents} 次；有事件局 ${spIdle.gamesWithEvents}${spIdle.badSeeds.length ? ` (${spIdle.badSeeds.slice(0, 5).join(',')}${spIdle.badSeeds.length > 5 ? ',…' : ''})` : ''}${spIdle.eatEvents + spIdle.holeEatEvents > 0 ? '（单机含3AI，静置时可能有AI磁力/行人把物品送入洞口）' : ''}`,
  );
  lines.push(
    `好友房双人(无AI): 30s实体吞食 ${mpIdle.eatEvents} 次/共${mpIdle.games}局；互吞 ${mpIdle.holeEatEvents} 次；有事件局 ${mpIdle.gamesWithEvents}${mpIdle.badSeeds.length ? ` (${mpIdle.badSeeds.slice(0, 5).join(',')}${mpIdle.badSeeds.length > 5 ? ',…' : ''})` : ''} => ${mpIdle.eatEvents + mpIdle.holeEatEvents === 0 ? '通过' : '需关注'}`,
  );
  lines.push(
    issues.length === 0
      ? '自检: 初始出生点坐标与布局一致；未发现内部异常。'
      : `自检异常(${issues.length}): ${issues.slice(0, 8).join('；')}${issues.length > 8 ? '；…' : ''}`,
  );
  console.log(lines.join('\n'));
}

main();
