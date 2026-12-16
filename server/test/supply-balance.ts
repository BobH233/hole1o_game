// 好友房联机权威小物补给基准（离线、确定性、可复跑；不写任何文件）。
//
// 用法（server 目录下）：
//   node --import tsx test/supply-balance.ts [--max-seeds N]
//
// 口径：
// - 8 个脚本真人席（isHuman=true，无 AI），每 4 帧向“最近活跃可吞物”发送归一化移动方向，
//   死亡/复活期间按规则停手，直到 2399 帧冻结；主动吞噬不避险。
// - 对比两轮：baseline=关闭补给（MatchOptions.supplyEnabled=false），current=默认权威补给。
// - 统计不同时间点低分小物数、空区率、10 格内无食；统计整局每活席无物可吃时长，
//   重点看最后 30s（1800..2399）活着时 10 格内无食/无小物、最近可吞距离、补充量与补充点距活洞距离。

import {
  EAT_RATIO,
  LAST_FRAME,
  NET_START_RADIUS,
  PLAYER_COLORS,
  TICK_RATE,
  type EntityDef,
  type NetEntityState,
  type RoundLayout,
} from '../../shared/protocol';
import { buildRoundLayout } from '../src/layout';
import { Match, type MatchSeatConfig } from '../src/match';
import { isLowScorePropDef } from '../src/supply';

const DEFAULT_SEEDS = [11, 23, 37, 53, 12345];
const SEATS = 8;
const SAMPLE_FRAMES = [0, 300, 600, 900, 1200, 1500, 1800, 2100, LAST_FRAME];
const LATE_START = 1800;
const NEAR_RADIUS = 10;
const EPS = 1e-9;
const ZONE_COLS = 6;
const ZONE_ROWS = 5;

interface Options {
  maxSeeds: number | null;
}

function parseArgs(argv: string[]): Options {
  const opts: Options = { maxSeeds: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--max-seeds' && i + 1 < argv.length) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 1) opts.maxSeeds = Math.floor(n);
    } else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('用法: node --import tsx test/supply-balance.ts [--max-seeds N]');
      process.exit(0);
    }
  }
  return opts;
}

interface RunMetrics {
  seed: number;
  supply: boolean;
  activePropsAt: number[];
  activePoolAt: number[];
  emptyZonePctAt: number[];
  noNearPctAt: number[];
  suppliedAt: number[];
  suppliedTotal: number;
  suppliedBudget: number;
  remainingBudget: number;
  lateAliveSamples: number;
  lateNoNearPct: number;
  lateNoSmallNearPct: number;
  lateNoAnyPct: number;
  lateMeanNearest: number;
  lateMedianNearest: number;
  lateP95Nearest: number;
  lateFarPct: number;
  allNoFoodSeatSecPerSeat: number;
  allNoFoodPct: number;
  suppliedNearHoleMean: number;
  suppliedNearHoleMin: number;
  violations: string[];
  scores: number[];
  deterministicDigest: string;
}

function makeSeats(): MatchSeatConfig[] {
  return Array.from({ length: SEATS }, (_, i) => {
    const c = PLAYER_COLORS[i % PLAYER_COLORS.length];
    return { playerId: `p${i}`, name: `P${i}`, isHuman: true, colorId: c.id, colorA: c.colorA, colorB: c.colorB, colorC: c.colorC };
  });
}

function zoneIndex(layout: RoundLayout, x: number, z: number): number {
  const b = layout.bounds;
  const w = b.maxX - b.minX;
  const h = b.maxZ - b.minZ;
  const cx = w > EPS ? Math.min(ZONE_COLS - 1, Math.max(0, Math.floor(((x - b.minX) / w) * ZONE_COLS))) : 0;
  const cz = h > EPS ? Math.min(ZONE_ROWS - 1, Math.max(0, Math.floor(((z - b.minZ) / h) * ZONE_ROWS))) : 0;
  return cz * ZONE_COLS + cx;
}

function run(seed: number, supply: boolean): RunMetrics {
  const layout = buildRoundLayout(seed);
  const seats = makeSeats();
  const match = new Match({
    roomId: 'SUPPLYBENCH',
    matchId: `m_supply_${supply ? 'on' : 'off'}_${seed}`,
    seed,
    layout,
    seats,
    supplyEnabled: supply,
  });
  const lowProps = layout.entities.filter(isLowScorePropDef);
  const lowIds = new Set(lowProps.map((d) => d.id));
  const defById = new Map<string, EntityDef>(layout.entities.map((d) => [d.id, d]));
  const initialActive = new Map<string, boolean>();
  for (const d of layout.entities) initialActive.set(d.id, d.kind !== 'gold');
  let prevActive = new Map(initialActive);

  const targets: Array<EntityDef | null> = seats.map(() => null);
  const thinkAt = seats.map(() => 0);
  const seedState = (seed ^ 0x9e3779b9) >>> 0;
  const activePropsAt: number[] = [];
  const activePoolAt: number[] = [];
  const emptyZonePctAt: number[] = [];
  const noNearPctAt: number[] = [];
  const suppliedAt: number[] = [];

  let suppliedTotal = 0;
  let suppliedDetected = 0;
  let suppliedNearSum = 0;
  let suppliedNearMin = Infinity;
  let lateAliveSamples = 0;
  let lateNoNear = 0;
  let lateNoSmallNear = 0;
  let lateNoAny = 0;
  let lateNearestSum = 0;
  const lateNearest: number[] = [];
  let allAliveSamples = 0;
  let allNoFood = 0;
  const violations: string[] = [];
  let trace = seedState;
  const avoidViolation = (msg: string): void => {
    if (violations.length < 8) violations.push(msg);
  };

  for (let frame = 0; frame <= LAST_FRAME; frame++) {
    const holeSnapshot = frame % 20 === 0
      ? match.seats.filter((s) => s.alive).map((s) => ({ x: s.x, z: s.z, r: s.r, magnetUntil: s.magnetUntil }))
      : null;
    const inputs: Record<string, { moveX: number; moveZ: number }> = {};
    for (const s of match.seats) {
      if (!s.alive) continue;
      if (frame >= thinkAt[s.index]) {
        thinkAt[s.index] = frame + 4;
        let best: EntityDef | null = null;
        let bestD = Infinity;
        for (const def of layout.entities) {
          if (def.size > s.r * EAT_RATIO + EPS) continue;
          const st = match.entities[def.id];
          if (!st.active) continue;
          const d = Math.hypot(st.x - s.x, st.z - s.z);
          if (d < bestD) {
            bestD = d;
            best = def;
          }
        }
        targets[s.index] = best;
      }
      const t = targets[s.index];
      if (!t) continue;
      const st = match.entities[t.id];
      if (!st.active || t.size > s.r * EAT_RATIO + EPS) {
        targets[s.index] = null;
        continue;
      }
      const dx = st.x - s.x;
      const dz = st.z - s.z;
      const d = Math.hypot(dx, dz);
      if (d > 0.05) inputs[s.playerId] = { moveX: dx / d, moveZ: dz / d };
    }

    const out = match.stepFrame(frame, inputs);
    trace = (Math.imul(trace ^ (frame + 1), 16777619) + out.events.length + out.changedEntities.length) >>> 0;

    for (const e of out.changedEntities as NetEntityState[]) {
      const was = prevActive.get(e.id) ?? false;
      if (e.active && !was && lowIds.has(e.id)) {
        suppliedDetected += 1;
        const def = defById.get(e.id)!;
        if (
          Math.abs(e.x - def.x) > 1e-3 + EPS ||
          Math.abs(e.z - def.z) > 1e-3 + EPS ||
          Math.abs(e.rotY - def.rotY) > 1e-4 + EPS ||
          e.respawnAt !== 0
        ) {
          avoidViolation(`frame ${frame} ${e.id} 未回原位/未清零 respawnAt`);
        }
        let nearest = Infinity;
        if (holeSnapshot) {
          for (const h of holeSnapshot) nearest = Math.min(nearest, Math.hypot(def.x - h.x, def.z - h.z));
          suppliedNearSum += nearest;
          suppliedNearMin = Math.min(suppliedNearMin, nearest);
        }
      }
      if (e.active && !was && !lowIds.has(e.id) && defById.get(e.id)?.kind === 'prop') {
        avoidViolation(`frame ${frame} 非法激活非低分小物 ${e.id}`);
      }
      prevActive.set(e.id, e.active);
    }

    // 每帧邻域/无物可吃（只统计活着席位；半径 10 格内的可吞物）。
    const activeEatables: Array<{ x: number; z: number; size: number; small: boolean }> = [];
    for (const def of layout.entities) {
      const st = match.entities[def.id];
      if (!st.active) continue;
      activeEatables.push({ x: st.x, z: st.z, size: def.size, small: lowIds.has(def.id) });
    }
    for (const s of match.seats) {
      if (!s.alive) continue;
      allAliveSamples += 1;
      let nearest = Infinity;
      let any = false;
      let near = false;
      let smallNear = false;
      for (const e of activeEatables) {
        if (e.size > s.r * EAT_RATIO + EPS) continue;
        any = true;
        const d = Math.hypot(e.x - s.x, e.z - s.z);
        if (d < nearest) nearest = d;
        if (d <= NEAR_RADIUS + EPS) {
          near = true;
          if (e.small) smallNear = true;
        }
      }
      if (!any) allNoFood += 1;
      if (frame >= LATE_START) {
        lateAliveSamples += 1;
        if (!near) lateNoNear += 1;
        if (!smallNear) lateNoSmallNear += 1;
        if (!any) lateNoAny += 1;
        const capped = Number.isFinite(nearest) ? nearest : 120;
        lateNearestSum += capped;
        lateNearest.push(capped);
      }
    }

    if (SAMPLE_FRAMES.includes(frame)) {
      let activeProps = 0;
      const zoneActive = new Array<number>(ZONE_COLS * ZONE_ROWS).fill(0);
      for (const def of lowProps) {
        if (!match.entities[def.id].active) continue;
        activeProps += 1;
        zoneActive[zoneIndex(layout, def.x, def.z)] += 1;
      }
      const emptyZones = zoneActive.filter((n) => n === 0).length;
      let alive = 0;
      let starving = 0;
      for (const s of match.seats) {
        if (!s.alive) continue;
        alive += 1;
        let near = false;
        for (const def of layout.entities) {
          if (def.size > s.r * EAT_RATIO + EPS) continue;
          const st = match.entities[def.id];
          if (!st.active) continue;
          if (Math.hypot(st.x - s.x, st.z - s.z) <= NEAR_RADIUS + EPS) {
            near = true;
            break;
          }
        }
        if (!near) starving += 1;
      }
      const stats = match.getSupplyStats();
      activePropsAt.push(activeProps);
      activePoolAt.push(stats.activeTotal);
      emptyZonePctAt.push(activeProps === 0 ? 100 : (emptyZones / (ZONE_COLS * ZONE_ROWS)) * 100);
      noNearPctAt.push(alive > 0 ? (starving / alive) * 100 : 0);
      suppliedAt.push(stats.supplied);
      suppliedTotal = stats.supplied;
    }
  }

  const stats = match.getSupplyStats();
  if (supply && suppliedDetected !== stats.supplied) {
    avoidViolation(`补充统计不一致: changed=${suppliedDetected}, stats=${stats.supplied}`);
  }
  const denom = Math.max(1, lateAliveSamples);
  const sortedNearest = lateNearest.slice().sort((a, b) => a - b);
  const pct = (p: number) => sortedNearest.length > 0 ? sortedNearest[Math.min(sortedNearest.length - 1, Math.floor(sortedNearest.length * p))] : NaN;
  return {
    seed,
    supply,
    activePropsAt,
    activePoolAt,
    emptyZonePctAt,
    noNearPctAt,
    suppliedAt,
    suppliedTotal: stats.supplied,
    suppliedBudget: stats.budget,
    remainingBudget: stats.remainingBudget,
    lateAliveSamples,
    lateNoNearPct: (lateNoNear / denom) * 100,
    lateNoSmallNearPct: (lateNoSmallNear / denom) * 100,
    lateNoAnyPct: (lateNoAny / denom) * 100,
    lateMeanNearest: lateNearestSum / denom,
    lateMedianNearest: pct(0.5),
    lateP95Nearest: pct(0.95),
    lateFarPct: sortedNearest.length > 0 ? (sortedNearest.filter((d) => d > NEAR_RADIUS).length / sortedNearest.length) * 100 : 0,
    allNoFoodSeatSecPerSeat: allNoFood / TICK_RATE / SEATS,
    allNoFoodPct: allAliveSamples > 0 ? (allNoFood / allAliveSamples) * 100 : 0,
    suppliedNearHoleMean: suppliedDetected > 0 ? suppliedNearSum / suppliedDetected : NaN,
    suppliedNearHoleMin: suppliedDetected > 0 ? suppliedNearMin : NaN,
    violations,
    scores: match.seats.map((s) => s.score),
    deterministicDigest: trace.toString(16).padStart(8, '0'),
  };
}

function mean(xs: number[]): number {
  return xs.length > 0 ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN;
}
function fmt(v: number, digits = 1): string {
  return Number.isFinite(v) ? v.toFixed(digits) : '—';
}

function summarize(label: string, runs: RunMetrics[]): void {
  console.log(`\n== ${label}（${runs.length} 种子均值，脚本真人 8 席，120s）==`);
  console.log('  t(s)   低分物数  空区率%  10格无食%  累计补充');
  for (let i = 0; i < SAMPLE_FRAMES.length; i++) {
    const t = (SAMPLE_FRAMES[i] + 1) / TICK_RATE;
    console.log(
      `  ${t.toFixed(0).padStart(3)}s   ${fmt(mean(runs.map((r) => r.activePropsAt[i])), 1).padStart(6)}   ` +
        `${fmt(mean(runs.map((r) => r.emptyZonePctAt[i])), 1).padStart(5)}   ` +
        `${fmt(mean(runs.map((r) => r.noNearPctAt[i])), 1).padStart(6)}   ` +
        `${fmt(mean(runs.map((r) => r.suppliedAt[i])), 0).padStart(6)}`,
    );
  }
  console.log(`  最后30s活着: 10格无食=${fmt(mean(runs.map((r) => r.lateFarPct)), 1)}%` +
    ` 无低分小物近食=${fmt(mean(runs.map((r) => r.lateNoSmallNearPct)), 1)}%` +
    ` 全图无物可吃=${fmt(mean(runs.map((r) => r.lateNoAnyPct)), 2)}%` +
    ` 最近可吞距离 中位=${fmt(mean(runs.map((r) => r.lateMedianNearest)), 2)}` +
    ` p95=${fmt(mean(runs.map((r) => r.lateP95Nearest)), 2)}` +
    ` 平均=${fmt(mean(runs.map((r) => r.lateMeanNearest)), 2)}`);
  console.log(`  整局每活席无物可吃时长=${fmt(mean(runs.map((r) => r.allNoFoodSeatSecPerSeat)), 3)}s` +
    ` (${fmt(mean(runs.map((r) => r.allNoFoodPct)), 2)}% 活席样本)`);
  console.log(`  补充总量=${fmt(mean(runs.map((r) => r.suppliedTotal)), 0)} / 预算=${fmt(mean(runs.map((r) => r.suppliedBudget)), 0)}` +
    ` 末尾剩余预算最小=${fmt(Math.min(...runs.map((r) => r.remainingBudget)), 0)}` +
    ` 补充时距最近活洞 均值=${fmt(mean(runs.filter((r) => Number.isFinite(r.suppliedNearHoleMean)).map((r) => r.suppliedNearHoleMean)), 2)}` +
    ` 最小=${fmt(Math.min(...runs.filter((r) => Number.isFinite(r.suppliedNearHoleMin)).map((r) => r.suppliedNearHoleMin)), 2)}`);
  const violations = runs.flatMap((r) => r.violations);
  console.log(`  规则违规=${violations.length}${violations.length > 0 ? ` (${violations.slice(0, 3).join('; ')})` : ''}`);
  for (const r of runs) {
    console.log(
      `  seed=${String(r.seed).padStart(5)} props@60s=${String(Math.round(r.activePropsAt[4])).padStart(3)}` +
        ` late中位=${fmt(r.lateMedianNearest, 2)} p95=${fmt(r.lateP95Nearest, 2)} >10格=${fmt(r.lateFarPct)}%` +
        ` 无物可吃=${fmt(r.allNoFoodSeatSecPerSeat, 3)}s` +
        ` 补充=${r.suppliedTotal}/${r.suppliedBudget} 余=${r.remainingBudget} 终分冠军=${Math.round(Math.max(...r.scores))} digest=${r.deterministicDigest}`,
    );
  }
}

function main(): void {
  const opts = parseArgs(process.argv.slice(2));
  const seeds = opts.maxSeeds ? DEFAULT_SEEDS.slice(0, opts.maxSeeds) : DEFAULT_SEEDS;
  console.log(`[supply-balance] seeds=${seeds.join(',')} seats=${SEATS} frames=${LAST_FRAME + 1} 目标模式=最近活跃可吞物(每4帧)`);
  const baseline: RunMetrics[] = [];
  const current: RunMetrics[] = [];
  for (const seed of seeds) {
    baseline.push(run(seed, false));
    current.push(run(seed, true));
  }
  summarize('baseline 无补给', baseline);
  summarize('current 权威低分小物补给', current);
  const bad = current.flatMap((r) => r.violations);
  if (bad.length > 0) {
    console.error(`[supply-balance] 发现 ${bad.length} 条规则违规`);
    process.exitCode = 1;
  }
}

const isDirect = process.argv[1] && process.argv[1].endsWith('supply-balance.ts');
if (isDirect) main();
