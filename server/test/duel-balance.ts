// 双人追分与末段选择评估（离线、可复跑）。
//
// 用法（仓库根目录下）：
//   cd server && node --import tsx test/duel-balance.ts
//
// 目标：在控制双方视野、决策频率和移动能力相同的条件下，区分：
//   - 对称收集策略（双方就近 / 双方价值）下的真实末段变化；
//   - 混合收集策略（就近 vs 价值）下的策略实力差；
//   - 同等移动能力下的“适时主动截击” vs “躲避”策略对照。
//
// 边界：
// - 仅复用真实 server/src/layout.ts 的 buildRoundLayout 与 server/src/match.ts 的 Match，
//   每个逻辑帧只向 Match.stepFrame 提交归一化移动方向；不改生产代码/数值/规则。
// - 双方均无 AI 补位，均为确定性输入脚本；结果是脚本策略评估，不代表真人数据。
// - 固定 12 个种子；每个组合 12 种子 × 2 次轮换 = 24 局（≥24 局/组合）。
// - 输出：重写 docs/duel-balance.md；原始逐场 JSON 写入系统临时目录。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { EAT_RATIO, growthArea } from '../../src/game/sim/constants';
import {
  FRAME_COUNT,
  GOLD_CRATE_SCORE,
  GOLD_PREVIEW_FRAME,
  GOLD_SPAWN_FRAME,
  HOLE_EAT_RATIO,
  LAST_FRAME,
  NET_START_RADIUS,
  OPPONENT_EAT_SCORE,
  PLAYER_COLORS,
  PROTECT_FRAMES,
  RESPAWN_DELAY_FRAMES,
  TICK_RATE,
} from '../../shared/protocol';
import type {
  EntityDef,
  EntityKind,
  MatchResult,
  NetEntityState,
  NetHoleState,
  RoundLayout,
} from '../../shared/protocol';
import { Match, type MatchSeatConfig } from '../src/match';
import { buildRoundLayout } from '../src/layout';
import { LayoutNav, SEEDS } from './mp-balance';

const EPS = 1e-6;
const TICK_SEC = 1 / TICK_RATE;
const LAST_30_START_FRAME = Math.max(0, FRAME_COUNT - 30 * TICK_RATE);
const CHECK_90_FRAME = Math.max(0, LAST_30_START_FRAME - 1);
const BUILDING_KINDS = new Set<EntityKind>(['house', 'building', 'tall', 'landmark']);

// 双方共享的脚本能力参数：视野、思考频率、危险反应距离完全一致。
const VISION = 16;
const THREAT_REACT_DIST = 12;
const THINK_EVERY = 4; // 20Hz / 4 = 5Hz，有限决策频率
const VALUE_GROWTH_WEIGHT = 190;
const VALUE_DIST_PAD = 4;

export type CollectMode = 'nearest' | 'value';
export type CombatMode = 'avoid' | 'intercept';

export interface DuelStrategy {
  id: string;
  label: string;
  collect: CollectMode;
  combat: CombatMode;
}

const NEAREST_AVOID: DuelStrategy = { id: 'nearest-avoid', label: '就近·躲避', collect: 'nearest', combat: 'avoid' };
const VALUE_AVOID: DuelStrategy = { id: 'value-avoid', label: '价值·躲避', collect: 'value', combat: 'avoid' };
const NEAREST_HUNT: DuelStrategy = { id: 'nearest-hunt', label: '就近·截击', collect: 'nearest', combat: 'intercept' };
const VALUE_HUNT: DuelStrategy = { id: 'value-hunt', label: '价值·截击', collect: 'value', combat: 'intercept' };

export interface ComboDef {
  id: string;
  label: string;
  a: DuelStrategy;
  b: DuelStrategy;
  purpose: string;
}

export const COMBOS: ComboDef[] = [
  { id: 'NN', label: '就近 A vs 就近 B（双方躲避）', a: NEAREST_AVOID, b: NEAREST_AVOID, purpose: '对称收集基线' },
  { id: 'VV', label: '价值 A vs 价值 B（双方躲避）', a: VALUE_AVOID, b: VALUE_AVOID, purpose: '对称收集基线' },
  { id: 'NV', label: '就近 A vs 价值 B（双方躲避）', a: NEAREST_AVOID, b: VALUE_AVOID, purpose: '策略路线差' },
  { id: 'HN', label: '就近·截击 A vs 就近·躲避 B', a: NEAREST_HUNT, b: NEAREST_AVOID, purpose: '主动截击对照（同就近收集）' },
  { id: 'HV', label: '价值·截击 A vs 价值·躲避 B', a: VALUE_HUNT, b: VALUE_AVOID, purpose: '主动截击对照（同价值收集）' },
];

function strHash(s: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function sha16File(p: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex').slice(0, 16);
}

function mean(xs: number[]): number {
  if (xs.length === 0) return NaN;
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

function sum(xs: number[]): number {
  let s = 0;
  for (const x of xs) s += x;
  return s;
}

function sortedNums(xs: number[]): number[] {
  return [...xs].sort((a, b) => a - b);
}

function median(xs: number[]): number {
  if (xs.length === 0) return NaN;
  const a = sortedNums(xs);
  const m = Math.floor(a.length / 2);
  return a.length % 2 === 1 ? a[m] : (a[m - 1] + a[m]) / 2;
}

function quantile(xs: number[], p: number): number {
  if (xs.length === 0) return NaN;
  const a = sortedNums(xs);
  return a[Math.min(a.length - 1, Math.max(0, Math.ceil(p * a.length) - 1))];
}

function fmt(x: number, digits = 1): string {
  return Number.isFinite(x) ? x.toFixed(digits) : '—';
}

function fmtPct(num: number, den: number, digits = 1): string {
  if (den === 0) return '—';
  return `${((num / den) * 100).toFixed(digits)}%`;
}

function compRanks(scores: number[]): number[] {
  return scores.map((s) => 1 + scores.filter((o) => o > s).length);
}

function r3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

// ---------------------------------------------------------------------------
// 双人脚本 Bot：所有策略共享同一视野/思考频率/移动方式；仅目标选择不同
// ---------------------------------------------------------------------------

interface Waypoint {
  x: number;
  z: number;
}

interface BotStats {
  decisions: number;
  collect: number;
  flee: number;
  intercept: number;
  detour: number;
}

interface BotCandidate {
  key: string;
  x: number;
  z: number;
  dist: number;
  value: number;
  dynamic: boolean;
}

class DuelBot {
  readonly strategy: DuelStrategy;
  readonly nav: LayoutNav;
  readonly layout: RoundLayout;
  readonly seedKey: string;
  nextThink = 0;
  dirX = 0;
  dirZ = 0;
  mode = 'idle';
  readonly stats: BotStats = { decisions: 0, collect: 0, flee: 0, intercept: 0, detour: 0 };

  private targetKey: string | null = null;
  private path: Waypoint[] = [];
  private pathIdx = 0;
  private pathRefreshAt = 0;
  private readonly ignoreUntil = new Map<string, number>();
  private stuckFrames = 0;
  private detourCount = 0;
  private wanderCount = 0;
  private lastX = 0;
  private lastZ = 0;
  private hasLast = false;

  constructor(strategy: DuelStrategy, nav: LayoutNav, seedKey: string) {
    this.strategy = strategy;
    this.nav = nav;
    this.layout = nav.layout;
    this.seedKey = seedKey;
  }

  resetForDeath(): void {
    this.dirX = 0;
    this.dirZ = 0;
    this.mode = 'dead';
    this.targetKey = null;
    this.path = [];
    this.pathIdx = 0;
    this.stuckFrames = 0;
    this.hasLast = false;
  }

  observePosition(frame: number, self: NetHoleState): void {
    if (!self.alive) {
      this.hasLast = false;
      this.stuckFrames = 0;
      return;
    }
    if (this.hasLast && (Math.abs(this.dirX) > 1e-9 || Math.abs(this.dirZ) > 1e-9)) {
      const moved = Math.hypot(self.x - this.lastX, self.z - this.lastZ);
      if (moved < 0.045) this.stuckFrames += 1;
      else this.stuckFrames = 0;
    } else {
      this.stuckFrames = 0;
    }
    this.lastX = self.x;
    this.lastZ = self.z;
    this.hasLast = true;
  }

  decide(frame: number, self: NetHoleState, opp: NetHoleState, entityStates: NetEntityState[]): void {
    this.stats.decisions += 1;
    this.nextThink = frame + THINK_EVERY;
    if (!self.alive) {
      this.dirX = 0;
      this.dirZ = 0;
      this.mode = 'dead';
      return;
    }

    // 1) 共同危险规避：能看到对手（视野 VISION），实际逃离触发距离 THREAT_REACT_DIST；
    //    对手可吞自己且双方均不在保护期时逃离。躲避型与截击型使用完全相同的规则。
    const protectedSelf = frame < self.shieldUntil;
    if (!protectedSelf && opp.alive && frame >= opp.shieldUntil) {
      const oppCanEat = opp.r + 1e-9 >= self.r * HOLE_EAT_RATIO;
      const d = Math.hypot(opp.x - self.x, opp.z - self.z);
      if (oppCanEat && d <= THREAT_REACT_DIST) {
        const dir = this.fleeDirection(self, opp, d);
        this.dirX = dir.x;
        this.dirZ = dir.z;
        this.mode = 'flee';
        this.stats.flee += 1;
        this.targetKey = null;
        this.path = [];
        this.pathIdx = 0;
        this.stuckFrames = 0;
        return;
      }
    }

    // 2) 卡滞时在思考帧改走切向方向。
    if (this.stuckFrames >= 8) {
      if (this.targetKey) this.ignoreUntil.set(this.targetKey, frame + 40);
      const dir = this.detourDirection(self);
      this.dirX = dir.x;
      this.dirZ = dir.z;
      this.mode = 'detour';
      this.stats.detour += 1;
      this.path = [];
      this.pathIdx = 0;
      this.targetKey = null;
      this.stuckFrames = 0;
      this.detourCount += 1;
      return;
    }

    // 3) 截击策略：若当前可吞对手（同等移动能力、无额外加速），且在视野内、对手不受保护，则主动截击。
    if (this.strategy.combat === 'intercept' && opp.alive && frame >= opp.shieldUntil && frame >= self.shieldUntil) {
      const canEatOpp = self.r + 1e-9 >= opp.r * HOLE_EAT_RATIO;
      const dOpp = Math.hypot(opp.x - self.x, opp.z - self.z);
      if (canEatOpp && dOpp <= VISION) {
        const p = this.nav.findPath(self.x, self.z, opp.x, opp.z, self.r);
        if (p) {
          this.targetKey = 'opp';
          this.path = p;
          this.pathIdx = 0;
          this.pathRefreshAt = frame + THINK_EVERY;
          this.mode = 'intercept';
          this.stats.intercept += 1;
          this.followPath(self, 'intercept');
          return;
        }
      }
    }

    // 4) 收集：所有策略共享同一视野 VISION、同一思考频率；仅排序规则不同。
    const defs = this.layout.entities;
    const nEnt = Math.min(defs.length, entityStates.length);
    const cands: BotCandidate[] = [];
    for (let i = 0; i < nEnt; i++) {
      const def = defs[i];
      const st = entityStates[i];
      if (!st.active) continue;
      const d = Math.hypot(st.x - self.x, st.z - self.z);
      const isGold = def.kind === 'gold';
      if (!isGold) {
        if (def.size > self.r * EAT_RATIO + EPS) continue;
        if (d > VISION) continue;
      }
      const growthBonus = isGold ? 0 : VALUE_GROWTH_WEIGHT * growthArea(def.size);
      const value = (def.score + growthBonus) / (d + VALUE_DIST_PAD);
      cands.push({ key: `e:${def.id}`, x: st.x, z: st.z, dist: d, value, dynamic: !!def.routeId });
    }
    if (this.strategy.collect === 'nearest') {
      cands.sort((a, b) => a.dist - b.dist || a.key.localeCompare(b.key));
    } else {
      cands.sort((a, b) => b.value - a.value || a.key.localeCompare(b.key));
    }

    let chosen: BotCandidate | null = null;
    let pathPoints: Waypoint[] | null = null;
    let attempts = 0;
    for (const c of cands) {
      if (attempts >= 8) break;
      if (frame < (this.ignoreUntil.get(c.key) ?? -1)) continue;
      attempts += 1;
      const reuse =
        c.key === this.targetKey &&
        this.path.length > 0 &&
        this.pathIdx < this.path.length &&
        frame < this.pathRefreshAt &&
        !c.dynamic;
      if (reuse) {
        chosen = c;
        pathPoints = this.path;
        break;
      }
      const p = this.nav.findPath(self.x, self.z, c.x, c.z, self.r);
      if (!p) {
        this.ignoreUntil.set(c.key, frame + 60);
        continue;
      }
      chosen = c;
      pathPoints = p;
      this.targetKey = c.key;
      this.path = p;
      this.pathIdx = 0;
      this.pathRefreshAt = frame + (c.dynamic ? THINK_EVERY : 42);
      break;
    }

    // 视野内没有可行动目标：在较宽范围找最近可吃物探索（仍受同一导航/视野逻辑约束），否则巡逻。
    if (!chosen) {
      let best: { def: EntityDef; st: NetEntityState; d: number } | null = null;
      for (let i = 0; i < nEnt; i++) {
        const def = defs[i];
        const st = entityStates[i];
        if (!st.active) continue;
        const isGold = def.kind === 'gold';
        if (!isGold && def.size > self.r * EAT_RATIO + EPS) continue;
        const d = Math.hypot(st.x - self.x, st.z - self.z);
        if (!isGold && d > 32) continue;
        const key = `e:${def.id}`;
        if (frame < (this.ignoreUntil.get(key) ?? -1)) continue;
        if (!best || d < best.d) best = { def, st, d };
      }
      if (best) {
        const key = `e:${best.def.id}`;
        const p = this.nav.findPath(self.x, self.z, best.st.x, best.st.z, self.r);
        if (p) {
          chosen = { key, x: best.st.x, z: best.st.z, dist: best.d, value: 0, dynamic: !!best.def.routeId };
          pathPoints = p;
          this.targetKey = key;
          this.path = p;
          this.pathIdx = 0;
          this.pathRefreshAt = frame + (chosen.dynamic ? THINK_EVERY : 42);
        } else {
          this.ignoreUntil.set(key, frame + 60);
        }
      }
      if (!chosen) {
        const b = this.nav.bounds;
        const pts: Waypoint[] = [
          ...this.layout.initialSpawns.map((s) => ({ x: s.x, z: s.z })),
          { x: (b.minX + b.maxX) / 2, z: (b.minZ + b.maxZ) / 2 },
          { x: b.minX + (b.maxX - b.minX) * 0.25, z: b.minZ + (b.maxZ - b.minZ) * 0.3 },
          { x: b.minX + (b.maxX - b.minX) * 0.75, z: b.minZ + (b.maxZ - b.minZ) * 0.7 },
        ];
        for (let tries = 0; tries < 4 && !chosen; tries++) {
          const idx = (strHash(this.seedKey) + this.wanderCount) % pts.length;
          this.wanderCount += 1;
          const p = pts[idx];
          const pth = this.nav.findPath(self.x, self.z, p.x, p.z, self.r);
          if (!pth) continue;
          chosen = { key: `w:${idx}:${this.wanderCount}`, x: p.x, z: p.z, dist: 0, value: 0, dynamic: false };
          pathPoints = pth;
          this.targetKey = chosen.key;
          this.path = pth;
          this.pathIdx = 0;
          this.pathRefreshAt = frame + 42;
        }
      }
    }

    if (!chosen || !pathPoints || pathPoints.length === 0) {
      this.dirX = 0;
      this.dirZ = 0;
      this.mode = 'idle';
      return;
    }
    this.mode = 'collect';
    this.stats.collect += 1;
    this.followPath(self, 'collect');
  }

  private followPath(self: NetHoleState, kind: 'collect' | 'intercept'): void {
    if (this.path.length === 0) {
      this.dirX = 0;
      this.dirZ = 0;
      this.mode = 'idle';
      return;
    }
    let wp = this.path[Math.min(this.pathIdx, this.path.length - 1)];
    let d = Math.hypot(wp.x - self.x, wp.z - self.z);
    const atLast = this.pathIdx >= this.path.length - 1;
    const reach = atLast ? 0.75 : 1.2;
    while (this.pathIdx < this.path.length - 1 && d < reach) {
      this.pathIdx += 1;
      wp = this.path[this.pathIdx];
      d = Math.hypot(wp.x - self.x, wp.z - self.z);
    }
    if (this.pathIdx >= this.path.length - 1 && d < 0.35) {
      if (kind === 'collect') {
        this.dirX = 0;
        this.dirZ = 0;
        this.mode = 'idle';
        return;
      }
    }
    if (d < 1e-6) {
      this.dirX = 0;
      this.dirZ = 0;
      this.mode = 'idle';
      return;
    }
    this.dirX = (wp.x - self.x) / d;
    this.dirZ = (wp.z - self.z) / d;
  }

  private fleeDirection(self: NetHoleState, opp: NetHoleState, oppDist: number): { x: number; z: number } {
    let ax = self.x - opp.x;
    let az = self.z - opp.z;
    const al = Math.hypot(ax, az);
    if (al < 1e-6) {
      const ang = (strHash(`${this.seedKey}:flee`) / 4294967296) * Math.PI * 2;
      ax = Math.cos(ang);
      az = Math.sin(ang);
    } else {
      ax /= al;
      az /= al;
    }
    const baseAngle = Math.atan2(az, ax);
    let bestX = ax;
    let bestZ = az;
    let bestScore = -Infinity;
    for (let i = 0; i < 16; i++) {
      const step = Math.ceil(i / 2) * (Math.PI / 8);
      const delta = i === 0 ? 0 : i % 2 === 1 ? step : -step;
      const ang = baseAngle + delta;
      const dx = Math.cos(ang);
      const dz = Math.sin(ang);
      const free = this.nav.rayFree(self.x, self.z, dx, dz, 3.0, self.r);
      const freeFactor = Math.min(1, free / 2.8);
      const nx = self.x + dx * 2.2;
      const nz = self.z + dz * 2.2;
      const dNew = Math.hypot(nx - opp.x, nz - opp.z);
      const gain = (dNew - Math.max(0.05, oppDist)) / 2.2;
      let score = 0.95 * freeFactor + 0.55 * gain + 0.2 * Math.cos(delta);
      if (free < 0.5) score -= 1.2;
      if (score > bestScore + 1e-9) {
        bestScore = score;
        bestX = dx;
        bestZ = dz;
      }
    }
    return { x: bestX, z: bestZ };
  }

  private detourDirection(self: NetHoleState): { x: number; z: number } {
    const cur = Math.hypot(this.dirX, this.dirZ) > 1e-6
      ? Math.atan2(this.dirZ, this.dirX)
      : (strHash(`${this.seedKey}:${this.detourCount}`) / 4294967296) * Math.PI * 2;
    const side = this.detourCount % 2 === 0 ? 1 : -1;
    const degs = [side * 90, -side * 90, side * 60, -side * 60, side * 120, -side * 120, side * 45, -side * 45, side * 135, -side * 135, 180];
    let bestX = 0;
    let bestZ = 0;
    let best = -Infinity;
    for (const deg of degs) {
      const ang = cur + (deg * Math.PI) / 180;
      const dx = Math.cos(ang);
      const dz = Math.sin(ang);
      const free = this.nav.rayFree(self.x, self.z, dx, dz, 3.0, self.r);
      if (free > best + 1e-9) {
        best = free;
        bestX = dx;
        bestZ = dz;
      }
    }
    return { x: bestX, z: bestZ };
  }
}

// ---------------------------------------------------------------------------
// 单局运行与数据采集
// ---------------------------------------------------------------------------

export type SideRole = 'A' | 'B';

export interface DuelSeatResult {
  role: SideRole;
  strategyId: string;
  strategyLabel: string;
  collect: CollectMode;
  combat: CombatMode;
  participantId: string;
  spawnIndex: number;
  /** Match 第 0 帧真实初始坐标（getHoles() 返回，而非仅布局元数据）。 */
  initialX: number;
  initialZ: number;
  spawnX: number;
  spawnZ: number;
  score90: number;
  rank90: number;
  finalScore: number;
  finalRank: number;
  champion: boolean;
  firstBuildingFrame: number | null;
  firstBuildingSec: number | null;
  eats: number;
  buildingsEaten: number;
  last30BuildingEats: number;
  goldCrates: number;
  holeEats: number;
  deaths: number;
  decisions: number;
  collectDecisions: number;
  fleeDecisions: number;
  interceptDecisions: number;
  detourDecisions: number;
  nonzeroInputFrames: number;
}

export interface DuelRunResult {
  runId: string;
  seed: number;
  comboId: string;
  rotation: number;
  seats: DuelSeatResult[];
  completeFrames: number;
  durationFrames: number;
  score90A: number;
  score90B: number;
  rank90A: number;
  rank90B: number;
  finalScoreA: number;
  finalScoreB: number;
  finalRankA: number;
  finalRankB: number;
  gap90: number;
  gapFinal: number;
  leader90: SideRole | null;
  deficit90: number;
  deficitFinal: number;
  narrowed: boolean;
  overtaken: boolean;
  caughtTie: boolean;
  heldLead: boolean;
  expanded: boolean;
  netGainTrailing: number;
  winnerChangedFrom90: boolean;
  firstBuildingRole: SideRole | null;
  firstBuildingSec: number | null;
  goldA: number;
  goldB: number;
  goldUnclaimed: number;
  remainingBuildingsAt90: number;
  remainingBuildingsEnd: number;
  last30BuildingEatsCum: number;
  last30InitialBuildingsEatenDistinct: number;
  initialBuildingsEatenDistinct: number;
  initialBuildings: number;
  holeEatsTotal: number;
  holeEatsAByA: number;
  holeEatsBByB: number;
  ruleViolations: string[];
}

export interface DuelGameOptions {
  layout: RoundLayout;
  nav: LayoutNav;
  seed: number;
  combo: ComboDef;
  rotation: number;
}

function countActiveBuildings(match: Match, layout: RoundLayout): number {
  const states = match.getEntityStates();
  let active = 0;
  const n = Math.min(layout.entities.length, states.length);
  for (let i = 0; i < n; i++) {
    if (BUILDING_KINDS.has(layout.entities[i].kind) && states[i].active) active += 1;
  }
  return active;
}

export function runDuelGame(opts: DuelGameOptions): DuelRunResult {
  const { layout: baseLayout, nav, seed, combo, rotation } = opts;
  const runId = `duel-${combo.id}-s${seed}-r${rotation}`;
  const violations: string[] = [];
  const addViolation = (msg: string) => {
    if (!violations.includes(msg)) violations.push(msg);
  };

  // 正式房主口径：每种子每组合两局都使用未经重排的真实 buildRoundLayout 首对出生点：
  // r0: seat0 = A（出生点 #1），seat1 = B（出生点 #2）；
  // r1: seat0 = B（出生点 #1），seat1 = A（出生点 #2），策略与出生点完整互换。
  const layout = baseLayout;
  const spawnIndices: [number, number] = [0, Math.min(1, layout.initialSpawns.length - 1)];
  const seatRoles: [SideRole, SideRole] = rotation === 0 ? ['A', 'B'] : ['B', 'A'];

  const seatConfigs: MatchSeatConfig[] = [];
  const strategies: DuelStrategy[] = [];
  const participantIds: string[] = [];
  for (let seat = 0; seat < 2; seat++) {
    const role = seatRoles[seat];
    const strategy = role === 'A' ? combo.a : combo.b;
    strategies.push(strategy);
    const pid = `${role}_${combo.id}`;
    participantIds.push(pid);
    const c = PLAYER_COLORS[seat % PLAYER_COLORS.length];
    seatConfigs.push({
      playerId: pid,
      name: `${role}·${strategy.label}`,
      isHuman: true,
      colorId: c.id,
      colorA: c.colorA,
      colorB: c.colorB,
      colorC: c.colorC,
    });
  }

  const match = new Match({ roomId: 'duel-balance', matchId: runId, seed, layout, seats: seatConfigs });
  const initialHoles = match.getHoles();
  const bots: DuelBot[] = strategies.map((strategy, seat) => new DuelBot(strategy, nav, `${seed}:${strategy.id}:${spawnIndices[seat]}`));

  const initialBuildingIds = new Set(layout.entities.filter((d) => BUILDING_KINDS.has(d.kind)).map((d) => d.id));
  const initialBuildings = layout.entities.filter((d) => BUILDING_KINDS.has(d.kind)).length;
  const eatenInitialBuildings = new Set<string>();
  const eatenInitialBuildingsLast30 = new Set<string>();

  const rolesBySeat = seatRoles;
  const seatIndexByRole: Record<SideRole, number> = rolesBySeat[0] === 'A' ? { A: 0, B: 1 } : { A: 1, B: 0 };
  const playerIdToSeat = new Map<string, number>();
  for (let seat = 0; seat < 2; seat++) playerIdToSeat.set(participantIds[seat], seat);

  const makeSeatResult = (seat: number): DuelSeatResult => {
    const role = rolesBySeat[seat];
    const strategy = strategies[seat];
    const spIdx = spawnIndices[seat];
    const sp = layout.initialSpawns[spIdx % Math.max(1, layout.initialSpawns.length)] ?? { x: 0, z: 0 };
    const hole0 = initialHoles[seat];
    if (!hole0 || Math.abs(hole0.x - sp.x) > 1e-6 || Math.abs(hole0.z - sp.z) > 1e-6) {
      addViolation(`座位 ${seat} 初始真实坐标与布局出生点不一致`);
    }
    return {
      role,
      strategyId: strategy.id,
      strategyLabel: strategy.label,
      collect: strategy.collect,
      combat: strategy.combat,
      participantId: participantIds[seat],
      spawnIndex: spIdx,
      initialX: hole0 ? hole0.x : r3(sp.x),
      initialZ: hole0 ? hole0.z : r3(sp.z),
      spawnX: r3(sp.x),
      spawnZ: r3(sp.z),
      score90: 0,
      rank90: 0,
      finalScore: 0,
      finalRank: 0,
      champion: false,
      firstBuildingFrame: null,
      firstBuildingSec: null,
      eats: 0,
      buildingsEaten: 0,
      last30BuildingEats: 0,
      goldCrates: 0,
      holeEats: 0,
      deaths: 0,
      decisions: 0,
      collectDecisions: 0,
      fleeDecisions: 0,
      interceptDecisions: 0,
      detourDecisions: 0,
      nonzeroInputFrames: 0,
    };
  };
  const seats: DuelSeatResult[] = [makeSeatResult(0), makeSeatResult(1)];
  const goldCrateIds = new Set(layout.goldSpawns.map((g) => g.id));
  const goldOwner = new Map<string, SideRole>();

  let score90A = 0;
  let score90B = 0;
  let rank90A = 0;
  let rank90B = 0;
  let remainingBuildingsAt90 = 0;
  let last30BuildingEatsCum = 0;
  let firstBuildingRole: SideRole | null = null;
  let firstBuildingSec: number | null = null;
  let holeEatsTotal = 0;
  let holeEatsAByA = 0;
  let holeEatsBByB = 0;
  let finalResult: MatchResult | null = null;
  let completeFrames = 0;

  for (let frame = 0; frame <= LAST_FRAME; frame++) {
    const holesBefore = match.getHoles();
    let anyThink = false;
    for (let seat = 0; seat < 2; seat++) {
      const self = holesBefore[seat];
      if (!self.alive) {
        bots[seat].resetForDeath();
        continue;
      }
      bots[seat].observePosition(frame, self);
      if (frame >= bots[seat].nextThink) anyThink = true;
    }
    const entityStates = anyThink ? match.getEntityStates() : null;
    const inputs: Record<string, { moveX: number; moveZ: number }> = {};
    for (let seat = 0; seat < 2; seat++) {
      const self = holesBefore[seat];
      if (!self.alive) continue;
      if (entityStates && frame >= bots[seat].nextThink) {
        bots[seat].decide(frame, self, holesBefore[1 - seat], entityStates);
      }
      let dx = bots[seat].dirX;
      let dz = bots[seat].dirZ;
      const mag = Math.hypot(dx, dz);
      if (!Number.isFinite(mag)) {
        dx = 0;
        dz = 0;
      } else if (mag > 1e-6) {
        dx /= mag;
        dz /= mag;
        if (Math.abs(Math.hypot(dx, dz) - 1) > 1e-6) addViolation('输入方向未归一化');
      } else {
        dx = 0;
        dz = 0;
      }
      if (dx !== 0 || dz !== 0) seats[seat].nonzeroInputFrames += 1;
      inputs[participantIds[seat]] = { moveX: dx, moveZ: dz };
    }

    const step = match.stepFrame(frame, inputs);
    completeFrames += 1;

    for (const ev of step.events) {
      if (ev.type === 'eat') {
        const seat = playerIdToSeat.get(ev.holeId);
        if (seat === undefined) continue;
        const st = seats[seat];
        if (ev.kind === 'gold') {
          st.goldCrates += 1;
          if (goldCrateIds.has(ev.entityId)) {
            if (goldOwner.has(ev.entityId)) addViolation(`金箱 ${ev.entityId} 重复结算`);
            goldOwner.set(ev.entityId, rolesBySeat[seat]);
          }
          if (ev.points !== GOLD_CRATE_SCORE) addViolation(`金箱奖励=${ev.points}（期望 ${GOLD_CRATE_SCORE}）`);
        } else {
          st.eats += 1;
          if (BUILDING_KINDS.has(ev.kind)) {
            st.buildingsEaten += 1;
            if (frame >= LAST_30_START_FRAME) {
              st.last30BuildingEats += 1;
              last30BuildingEatsCum += 1;
            }
            if (initialBuildingIds.has(ev.entityId)) {
              eatenInitialBuildings.add(ev.entityId);
              if (frame >= LAST_30_START_FRAME) eatenInitialBuildingsLast30.add(ev.entityId);
            }
            if (firstBuildingRole === null) {
              firstBuildingRole = rolesBySeat[seat];
              firstBuildingSec = (frame + 1) * TICK_SEC;
            }
            if (st.firstBuildingFrame === null) {
              st.firstBuildingFrame = frame;
              st.firstBuildingSec = (frame + 1) * TICK_SEC;
            }
          }
        }
      } else if (ev.type === 'holeEat') {
        const eaterSeat = playerIdToSeat.get(ev.eaterId);
        const victimSeat = playerIdToSeat.get(ev.victimId);
        holeEatsTotal += 1;
        if (eaterSeat !== undefined) seats[eaterSeat].holeEats += 1;
        if (victimSeat !== undefined) seats[victimSeat].deaths += 1;
        if (eaterSeat !== undefined && victimSeat !== undefined && eaterSeat !== victimSeat) {
          if (rolesBySeat[eaterSeat] === 'A' && rolesBySeat[victimSeat] === 'B') holeEatsAByA += 1;
          else if (rolesBySeat[eaterSeat] === 'B' && rolesBySeat[victimSeat] === 'A') holeEatsBByB += 1;
        }
        if (ev.points !== OPPONENT_EAT_SCORE) addViolation(`互吞奖励=${ev.points}（期望 ${OPPONENT_EAT_SCORE}）`);
      }
    }

    if (frame === CHECK_90_FRAME) {
      const rows = match.getHoles();
      const scores = rows.map((h) => h.score);
      const ranks = compRanks(scores);
      score90A = scores[seatIndexByRole.A];
      score90B = scores[seatIndexByRole.B];
      rank90A = ranks[seatIndexByRole.A];
      rank90B = ranks[seatIndexByRole.B];
      seats[seatIndexByRole.A].score90 = score90A;
      seats[seatIndexByRole.A].rank90 = rank90A;
      seats[seatIndexByRole.B].score90 = score90B;
      seats[seatIndexByRole.B].rank90 = rank90B;
      remainingBuildingsAt90 = countActiveBuildings(match, layout);
    }

    if (step.ended) {
      finalResult = step.result;
      break;
    }
  }

  if (!finalResult) throw new Error(`run ${runId} 未在最末帧结束`);
  const result = finalResult;
  if (completeFrames !== LAST_FRAME + 1) addViolation(`完成帧数=${completeFrames}（期望 ${LAST_FRAME + 1}）`);
  if (result.endedAtTick !== LAST_FRAME) addViolation(`endedAtTick=${result.endedAtTick}（期望 ${LAST_FRAME}）`);
  const rankByPlayer = new Map<string, (typeof result.ranking)[number]>();
  for (const e of result.ranking) rankByPlayer.set(e.playerId, e);
  for (let seat = 0; seat < 2; seat++) {
    const st = seats[seat];
    const entry = rankByPlayer.get(st.participantId);
    if (!entry) {
      addViolation(`结算缺少 ${st.participantId}`);
      continue;
    }
    st.finalScore = entry.score;
    st.finalRank = entry.rank;
    st.champion = entry.champion;
    if (entry.goldCrates !== st.goldCrates) addViolation(`${st.participantId} 金箱计数不一致`);
    if (entry.buildingsEaten !== st.buildingsEaten) addViolation(`${st.participantId} 吞楼计数不一致`);
    const bot = bots[seat];
    st.decisions = bot.stats.decisions;
    st.collectDecisions = bot.stats.collect;
    st.fleeDecisions = bot.stats.flee;
    st.interceptDecisions = bot.stats.intercept;
    st.detourDecisions = bot.stats.detour;
  }
  const remainingBuildingsEnd = countActiveBuildings(match, layout);
  const a = seats[seatIndexByRole.A];
  const b = seats[seatIndexByRole.B];
  const gap90 = Math.abs(score90A - score90B);
  const gapFinal = Math.abs(a.finalScore - b.finalScore);
  const leader90: SideRole | null = score90A === score90B ? null : score90A > score90B ? 'A' : 'B';
  let deficit90 = 0;
  let deficitFinal = 0;
  let narrowed = false;
  let overtaken = false;
  let caughtTie = false;
  let heldLead = false;
  let expanded = false;
  let netGainTrailing = 0;
  let winnerChangedFrom90 = false;
  if (leader90) {
    const other: SideRole = leader90 === 'A' ? 'B' : 'A';
    const l90 = leader90 === 'A' ? score90A : score90B;
    const t90 = other === 'A' ? score90A : score90B;
    const lf = leader90 === 'A' ? a.finalScore : b.finalScore;
    const tf = other === 'A' ? a.finalScore : b.finalScore;
    deficit90 = l90 - t90;
    deficitFinal = lf - tf;
    narrowed = deficitFinal < deficit90;
    overtaken = deficitFinal < 0;
    caughtTie = deficitFinal === 0;
    heldLead = deficitFinal > 0;
    expanded = deficitFinal > deficit90;
    netGainTrailing = deficit90 - deficitFinal;
    winnerChangedFrom90 = overtaken;
  }
  const goldCountA = a.goldCrates;
  const goldCountB = b.goldCrates;
  const goldUnclaimed = Math.max(0, layout.goldSpawns.length - goldCountA - goldCountB);

  return {
    runId,
    seed,
    comboId: combo.id,
    rotation,
    seats,
    completeFrames,
    durationFrames: result.durationFrames,
    score90A,
    score90B,
    rank90A,
    rank90B,
    finalScoreA: a.finalScore,
    finalScoreB: b.finalScore,
    finalRankA: a.finalRank,
    finalRankB: b.finalRank,
    gap90,
    gapFinal,
    leader90,
    deficit90,
    deficitFinal,
    narrowed,
    overtaken,
    caughtTie,
    heldLead,
    expanded,
    netGainTrailing,
    winnerChangedFrom90,
    firstBuildingRole,
    firstBuildingSec,
    goldA: goldCountA,
    goldB: goldCountB,
    goldUnclaimed,
    remainingBuildingsAt90,
    remainingBuildingsEnd,
    last30BuildingEatsCum,
    last30InitialBuildingsEatenDistinct: eatenInitialBuildingsLast30.size,
    initialBuildingsEatenDistinct: eatenInitialBuildings.size,
    initialBuildings,
    holeEatsTotal,
    holeEatsAByA,
    holeEatsBByB,
    ruleViolations: violations,
  };
}

function verifySwappedInitialPositions(r0: DuelRunResult, r1: DuelRunResult, layout: RoundLayout): string[] {
  const issues: string[] = [];
  const seatOf = (r: DuelRunResult, role: SideRole) => r.seats.find((s) => s.role === role)!;
  const close = (ax: number, az: number, bx: number, bz: number) => Math.abs(ax - bx) <= 1e-6 && Math.abs(az - bz) <= 1e-6;
  const a0 = seatOf(r0, 'A');
  const b0 = seatOf(r0, 'B');
  const a1 = seatOf(r1, 'A');
  const b1 = seatOf(r1, 'B');
  if (!close(a0.initialX, a0.initialZ, b1.initialX, b1.initialZ)) {
    issues.push(`初始真实坐标未完整互换：r0 A(${a0.initialX},${a0.initialZ}) 与 r1 B(${b1.initialX},${b1.initialZ}) 不一致`);
  }
  if (!close(b0.initialX, b0.initialZ, a1.initialX, a1.initialZ)) {
    issues.push(`初始真实坐标未完整互换：r0 B(${b0.initialX},${b0.initialZ}) 与 r1 A(${a1.initialX},${a1.initialZ}) 不一致`);
  }
  const sp = layout.initialSpawns;
  if (sp.length >= 2) {
    if (!close(a0.initialX, a0.initialZ, sp[0].x, sp[0].z)) issues.push('r0 A 未使用原布局出生点 #1');
    if (!close(b0.initialX, b0.initialZ, sp[1].x, sp[1].z)) issues.push('r0 B 未使用原布局出生点 #2');
    if (!close(b1.initialX, b1.initialZ, sp[0].x, sp[0].z)) issues.push('r1 B 未使用原布局出生点 #1');
    if (!close(a1.initialX, a1.initialZ, sp[1].x, sp[1].z)) issues.push('r1 A 未使用原布局出生点 #2');
  }
  return issues;
}

// ---------------------------------------------------------------------------
// 汇总与报告
// ---------------------------------------------------------------------------

interface ComboSummary {
  combo: ComboDef;
  runs: DuelRunResult[];
  totalRuns: number;
  tie90Runs: number;
  nonTie90Runs: number;
  gap90Mean: number;
  gap90Median: number;
  gapFinalMean: number;
  gapFinalMedian: number;
  narrowedCount: number;
  overtakenCount: number;
  caughtTieCount: number;
  heldLeadCount: number;
  expandedCount: number;
  unchangedCount: number;
  winnerChangedCount: number;
  gapWithin1: number;
  gapWithin1Overtaken: number;
  gapWithin2: number;
  gapWithin2Overtaken: number;
  gapWithin3: number;
  gapWithin3Overtaken: number;
  gapOver3: number;
  gapOver3Overtaken: number;
  netGainMean: number;
  netGainMedian: number;
  winsA: number;
  winsB: number;
  tiesFinal: number;
  meanFinalA: number;
  meanFinalB: number;
  meanRankA: number;
  meanRankB: number;
  firstA: number;
  firstB: number;
  firstNone: number;
  firstTimes: number[];
  firstRateA: number;
  firstRateB: number;
  firstMedianASec: number;
  firstMedianBSec: number;
  goldA: number;
  goldB: number;
  goldUnclaimed: number;
  goldTotal: number;
  meanGoldA: number;
  meanGoldB: number;
  remainingAt90Mean: number;
  gamesWithRemainingAt90: number;
  gamesWithLast30Eats: number;
  last30CumMean: number;
  last30DistinctMean: number;
  gamesWithRemainingAndEaten: number;
  meanLast30SideA: number;
  meanLast30SideB: number;
  holeEatsTotal: number;
  gamesWithHoleEat: number;
  holeEatsAByATotal: number;
  holeEatsBByATotal: number;
  holeEatsAByAGames: number;
  holeEatsBByAGames: number;
  deathsMean: number;
  meanDecisions: number;
  meanCollectDecisions: number;
  meanFleeDecisions: number;
  meanInterceptDecisions: number;
  meanNonzeroInputFrames: number;
  meanDetourDecisions: number;
  violations: string[];
}

function summarizeCombo(combo: ComboDef, allRuns: DuelRunResult[]): ComboSummary {
  const runs = allRuns.filter((r) => r.comboId === combo.id);
  const tie90Runs = runs.filter((r) => r.leader90 === null).length;
  const nonTieRuns = runs.filter((r) => r.leader90 !== null);
  const gap90s = runs.map((r) => r.gap90);
  const gapFinals = runs.map((r) => r.gapFinal);
  const netGains = nonTieRuns.map((r) => r.netGainTrailing);
  const sideOf = (r: DuelRunResult, role: SideRole) => r.seats.find((s) => s.role === role)!;
  const sideRuns = (role: SideRole) => runs.map((r) => sideOf(r, role));
  const aRows = sideRuns('A');
  const bRows = sideRuns('B');
  const firstTimes = runs.map((r) => r.firstBuildingSec).filter((x): x is number => x !== null);
  const firstATimes = aRows.map((s) => s.firstBuildingSec).filter((x): x is number => x !== null);
  const firstBTimes = bRows.map((s) => s.firstBuildingSec).filter((x): x is number => x !== null);
  const firstA = runs.filter((r) => r.firstBuildingRole === 'A').length;
  const firstB = runs.filter((r) => r.firstBuildingRole === 'B').length;
  const firstNone = runs.filter((r) => r.firstBuildingRole === null).length;
  const gamesWithRemainingAt90 = runs.filter((r) => r.remainingBuildingsAt90 > 0).length;
  const gamesWithLast30Eats = runs.filter((r) => r.last30BuildingEatsCum > 0).length;
  const gamesWithRemainingAndEaten = runs.filter((r) => r.remainingBuildingsAt90 > 0 && r.last30InitialBuildingsEatenDistinct > 0).length;
  const holeGamesA = aRows.filter((s) => s.holeEats > 0).length;
  const holeGamesB = bRows.filter((s) => s.holeEats > 0).length;
  const violations = runs.flatMap((r) => r.ruleViolations.map((v) => `${r.runId}: ${v}`));
  const band = (k: number) => nonTieRuns.filter((r) => r.deficit90 <= k * GOLD_CRATE_SCORE);
  const b1 = band(1);
  const b2 = band(2);
  const b3 = band(3);
  const bOver3 = nonTieRuns.filter((r) => r.deficit90 > 3 * GOLD_CRATE_SCORE);
  return {
    combo,
    runs,
    totalRuns: runs.length,
    tie90Runs,
    nonTie90Runs: nonTieRuns.length,
    gap90Mean: mean(gap90s),
    gap90Median: median(gap90s),
    gapFinalMean: mean(gapFinals),
    gapFinalMedian: median(gapFinals),
    narrowedCount: nonTieRuns.filter((r) => r.narrowed).length,
    overtakenCount: nonTieRuns.filter((r) => r.overtaken).length,
    caughtTieCount: nonTieRuns.filter((r) => r.caughtTie).length,
    heldLeadCount: nonTieRuns.filter((r) => r.heldLead).length,
    expandedCount: nonTieRuns.filter((r) => r.expanded).length,
    unchangedCount: nonTieRuns.filter((r) => r.deficitFinal === r.deficit90).length,
    winnerChangedCount: nonTieRuns.filter((r) => r.winnerChangedFrom90).length,
    gapWithin1: b1.length,
    gapWithin1Overtaken: b1.filter((r) => r.overtaken).length,
    gapWithin2: b2.length,
    gapWithin2Overtaken: b2.filter((r) => r.overtaken).length,
    gapWithin3: b3.length,
    gapWithin3Overtaken: b3.filter((r) => r.overtaken).length,
    gapOver3: bOver3.length,
    gapOver3Overtaken: bOver3.filter((r) => r.overtaken).length,
    netGainMean: mean(netGains),
    netGainMedian: median(netGains),
    winsA: runs.filter((r) => r.finalScoreA > r.finalScoreB).length,
    winsB: runs.filter((r) => r.finalScoreB > r.finalScoreA).length,
    tiesFinal: runs.filter((r) => r.finalScoreA === r.finalScoreB).length,
    meanFinalA: mean(aRows.map((s) => s.finalScore)),
    meanFinalB: mean(bRows.map((s) => s.finalScore)),
    meanRankA: mean(aRows.map((s) => s.finalRank)),
    meanRankB: mean(bRows.map((s) => s.finalRank)),
    firstA,
    firstB,
    firstNone,
    firstTimes,
    firstRateA: (aRows.filter((s) => s.firstBuildingFrame !== null).length / Math.max(1, aRows.length)) * 100,
    firstRateB: (bRows.filter((s) => s.firstBuildingFrame !== null).length / Math.max(1, bRows.length)) * 100,
    firstMedianASec: median(firstATimes),
    firstMedianBSec: median(firstBTimes),
    goldA: sum(runs.map((r) => r.goldA)),
    goldB: sum(runs.map((r) => r.goldB)),
    goldUnclaimed: sum(runs.map((r) => r.goldUnclaimed)),
    goldTotal: sum(runs.map((r) => r.goldA + r.goldB + r.goldUnclaimed)),
    meanGoldA: mean(runs.map((r) => r.goldA)),
    meanGoldB: mean(runs.map((r) => r.goldB)),
    remainingAt90Mean: mean(runs.map((r) => r.remainingBuildingsAt90)),
    gamesWithRemainingAt90,
    gamesWithLast30Eats,
    last30CumMean: mean(runs.map((r) => r.last30BuildingEatsCum)),
    last30DistinctMean: mean(runs.map((r) => r.last30InitialBuildingsEatenDistinct)),
    gamesWithRemainingAndEaten,
    meanLast30SideA: mean(aRows.map((s) => s.last30BuildingEats)),
    meanLast30SideB: mean(bRows.map((s) => s.last30BuildingEats)),
    holeEatsTotal: sum(runs.map((r) => r.holeEatsTotal)),
    gamesWithHoleEat: runs.filter((r) => r.holeEatsTotal > 0).length,
    holeEatsAByATotal: sum(runs.map((r) => r.holeEatsAByA)),
    holeEatsBByATotal: sum(runs.map((r) => r.holeEatsBByB)),
    holeEatsAByAGames: holeGamesA,
    holeEatsBByAGames: holeGamesB,
    deathsMean: mean(runs.map((r) => r.holeEatsTotal)),
    meanDecisions: mean(runs.flatMap((r) => r.seats.map((s) => s.decisions))),
    meanCollectDecisions: mean(runs.flatMap((r) => r.seats.map((s) => s.collectDecisions))),
    meanFleeDecisions: mean(runs.flatMap((r) => r.seats.map((s) => s.fleeDecisions))),
    meanInterceptDecisions: mean(runs.flatMap((r) => r.seats.map((s) => s.interceptDecisions))),
    meanNonzeroInputFrames: mean(runs.flatMap((r) => r.seats.map((s) => s.nonzeroInputFrames))),
    meanDetourDecisions: mean(runs.flatMap((r) => r.seats.map((s) => s.detourDecisions))),
    violations,
  };
}

export interface ComboPairStats {
  comboId: string;
  symmetric: boolean;
  seeds: number;
  aBothWins: number;
  bBothWins: number;
  splitWins: number;
  tieInvolved: number;
  sameSpawnWinsBoth: number;
  mirrorSeeds: number;
  swapIssues: number;
}

export function computePairStats(combo: ComboDef, allRuns: DuelRunResult[]): ComboPairStats {
  const runs = allRuns.filter((r) => r.comboId === combo.id);
  const seedSet = [...new Set(runs.map((r) => r.seed))].sort((a, b) => a - b);
  let aBothWins = 0;
  let bBothWins = 0;
  let splitWins = 0;
  let tieInvolved = 0;
  let sameSpawnWinsBoth = 0;
  let mirrorSeeds = 0;
  const winnerRole = (r: DuelRunResult): SideRole | null => (r.finalScoreA > r.finalScoreB ? 'A' : r.finalScoreB > r.finalScoreA ? 'B' : null);
  for (const seed of seedSet) {
    const r0 = runs.find((r) => r.seed === seed && r.rotation === 0);
    const r1 = runs.find((r) => r.seed === seed && r.rotation === 1);
    if (!r0 || !r1) continue;
    const w0 = winnerRole(r0);
    const w1 = winnerRole(r1);
    if (w0 && w1) {
      if (w0 === 'A' && w1 === 'A') aBothWins += 1;
      else if (w0 === 'B' && w1 === 'B') bBothWins += 1;
      else splitWins += 1;
      const sp0 = r0.seats.find((s) => s.role === w0)?.spawnIndex;
      const sp1 = r1.seats.find((s) => s.role === w1)?.spawnIndex;
      if (sp0 !== undefined && sp0 === sp1) sameSpawnWinsBoth += 1;
    } else {
      tieInvolved += 1;
    }
    if (r0.finalScoreA === r1.finalScoreB && r0.finalScoreB === r1.finalScoreA) mirrorSeeds += 1;
  }
  const swapIssues = runs.reduce(
    (n, r) => n + r.ruleViolations.filter((v) => v.includes('初始真实坐标') || v.includes('出生点 #')).length,
    0,
  );
  return {
    comboId: combo.id,
    symmetric: combo.a.id === combo.b.id,
    seeds: seedSet.length,
    aBothWins,
    bBothWins,
    splitWins,
    tieInvolved,
    sameSpawnWinsBoth,
    mirrorSeeds,
    swapIssues,
  };
}

function buildReport(layouts: Array<{ seed: number; version: string; mapVersion: number | null; fingerprint: string }>, summaries: ComboSummary[], pairStats: ComboPairStats[], meta: DuelMeta, partial: boolean): string {
  const L: string[] = [];
  const out = (s = '') => L.push(s);

  out('# 双人追分与末段选择评估报告');
  out();
  out('> 由 `cd server && node --import tsx test/duel-balance.ts` 离线运行真实 `buildRoundLayout` 与 `Match` 生成；仅向 `Match.stepFrame` 提交归一化移动方向。');
  out('> **数据性质**：双方均为确定性脚本（无 AI 补位），不是真人样本；本报告用于分离“策略路线/截击能力差”与“同等能力下末段追分表现”，不构成真人胜率或生产调参结论。');
  out();
  out('## 1. 口径、版本指纹与组合设计');
  out();
  const seedList = layouts.map((l) => l.seed);
  out(`- 种子（${seedList.length} 个${partial ? '；调试小批量，完整为 12 个' : ''}）：\`${seedList.join(', ')}\`；固定种子列表与 \`mp-balance.ts\` 相同。`);
  out('- 局数：每个组合 = 种子数 × 2 次完整互换；完整配置下每组合 12 × 2 = **24 局**（5 组合共 120 局）。');
  out('- 正式房主口径与出生点轮换：每个种子每个组合的两局都使用未经重排的真实 `buildRoundLayout(seed)` 的**首对出生点 #1/#2**：r0 为 seat0=A（#1）、seat1=B（#2）；r1 为 seat0=B（#1）、seat1=A（#2），策略与出生点完整互换（与真实两真人无 AI 的 `server.ts` 只洗牌参与者、`Match` 取原布局 #1/#2 的方式一致）。逐种子断言两局 A/B 的 `Match` 第 0 帧真实初始坐标确实互换且等于原布局 #1/#2。此前按种子奇偶交替使用 #1/#2 与 #3/#4 的混合出生点数据不作为本报告正式结论。');
  out('- 双方完全共享：无 AI 补位；相同视野半径、相同决策频率、相同 Match 移动模型（只提交移动方向，无加速/瞬移/额外能力）；不主动拾取道具，金箱在落地激活后对双方均可见（忽略 85s 预告，不蹲点）。');
  out(`- 脚本参数：视野 ${VISION} 格（可吃目标与对手观察半径）、思考间隔 ${THINK_EVERY} 帧（${(TICK_RATE / THINK_EVERY).toFixed(1)}Hz）、危险逃离触发距离 ${THREAT_REACT_DIST} 格、价值公式 \`(score + ${VALUE_GROWTH_WEIGHT} × growthArea(size)) / (distance + ${VALUE_DIST_PAD})\`（金箱 growthArea 项按 0）。`);
  out('- 统计口径：90s = 处理完倒数 30 秒开始前的最后一帧（对照运行时配置 `CHECK_90_FRAME`），终局 = 第 `LAST_FRAME` 帧结算；`90s 落后方` 仅在 90s 双方分数不同（非并列）时定义，90s 并列局单独计数、不进入落后/反超分母；`反超` = 90s 落后方终局分数严格高于 90s 领先方；`缩小差距` = 终局落后分差小于 90s 分差（包含追平/反超）；`换冠军` = 90s 唯一领先方终局分数严格低于另一方。');
  out('- 建筑口径：`house` / `building` / `tall` / `landmark` 均为建筑；90s 与终局剩余建筑由 `Match.getEntityStates()` 活跃建筑 ID 直接统计；末 30 秒吞楼区分累计事件次数与“最初一批建筑被吞去重数”，避免再生重复或负数；首楼 = 全局第一栋被吞建筑（归属与时间），并另给双方各自首楼达成率。');
  out('- 金箱口径：归属按实际 `eat` 事件计；未取箱单列；每组合总箱数 = 3 × 局数。互吞/死亡按 `holeEat` 事件计（每次互吞对应 1 次死亡）。');
  out(`- 源码指纹（SHA-256 前 16 位）：server/src/layout.ts=\`${meta.layoutTs}\`、server/src/match.ts=\`${meta.matchTs}\`、src/game/sim/mapgen.ts=\`${meta.mapgenTs}\`、src/game/sim/constants.ts=\`${meta.constantsTs}\`、shared/protocol.ts=\`${meta.protocolTs}\`、server/src/balance.ts=${meta.balanceTs ? `\`${meta.balanceTs}\`` : '（可选，未发现）'}、server/test/mp-balance.ts=\`${meta.mpBalanceTs}\`、server/test/duel-balance.ts=\`${meta.duelBalanceTs}\``);
  out(`- 运行时配置：buildRoundLayout version=${[...new Set(layouts.map((l) => l.version))].join('/')}${layouts.length ? `，mapVersion=${[...new Set(layouts.map((l) => l.mapVersion).filter((v): v is number => v !== null))].join('/')}` : ''}；FRAME_COUNT=${FRAME_COUNT}、LAST_FRAME=${LAST_FRAME}、TICK_RATE=${TICK_RATE}、LAST_30_START_FRAME=${LAST_30_START_FRAME}、CHECK_90_FRAME=${CHECK_90_FRAME}、GOLD_SPAWN_FRAME=${GOLD_SPAWN_FRAME}、GOLD_PREVIEW_FRAME=${GOLD_PREVIEW_FRAME}、GOLD_CRATE_SCORE=${GOLD_CRATE_SCORE}、HOLE_EAT_RATIO=${HOLE_EAT_RATIO}、OPPONENT_EAT_SCORE=${OPPONENT_EAT_SCORE}、PROTECT_FRAMES=${PROTECT_FRAMES}、RESPAWN_DELAY_FRAMES=${RESPAWN_DELAY_FRAMES}、NET_START_RADIUS=${NET_START_RADIUS}、EAT_RATIO=${EAT_RATIO}。`);
  out(`- 原始逐场 JSON 写入系统临时目录的 \`bh-duel-balance-results.json\`（完整路径仅见运行输出，报告不记录机器专属路径）。`);
  out();
  out('**策略定义**');
  out();
  out('| 策略 | 收集规则 | 对抗规则 |');
  out('| --- | --- | --- |');
  out(`| 就近·躲避 | 在视野 ${VISION} 格内可吞目标中选中心距最近者（金箱激活后全局可见，距离更近时优先）；否则按就近收集 | 若可观察到的对手能吞自己、双方均无保护且距离 ≤${THREAT_REACT_DIST} 格则逃离；不主动追对手 |`);
  out(`| 价值·躲避 | 在视野 ${VISION} 格内可吞目标中按 (score+${VALUE_GROWTH_WEIGHT}×growthArea)/(d+${VALUE_DIST_PAD}) 最大者（金箱不计成长项）；否则按价值收集 | 同上 |`);
  out(`| 就近·截击 | 先按对抗规则判断：若当前可吞对手、无保护且在视野 ${VISION} 格内，则主动追向对手；否则按就近收集 | 若被对手威胁（距离 ≤${THREAT_REACT_DIST}）仍会逃离 |`);
  out(`| 价值·截击 | 同上，但不截击时按价值收集 | 若被对手威胁（距离 ≤${THREAT_REACT_DIST}）仍会逃离 |`);
  out();
  out('| 组合 | 策略 A | 策略 B | 对比目的 | 局数 |');
  out('| --- | --- | --- | --- | ---: |');
  for (const s of summaries) {
    out(`| ${s.combo.id} | ${s.combo.a.label} | ${s.combo.b.label} | ${s.combo.purpose} | ${s.totalRuns} |`);
  }
  out();

  out('## 2. 90 秒领先分差、终局分差与末段追分/反超');
  out();
  out('| 组合 | 局数 | 90s并列局 | 90s非并列局 | 90s领先分差 均/中位 | 终局分差 均/中位 | 末段落后方净追分 均/中位 | 缩小差距 / 90s非并列 | 追平 / 90s非并列 | 反超(换冠军) / 90s非并列 | 扩大差距 / 90s非并列 |');
  out('| --- | ---: | ---: | ---: | --- | --- | --- | ---: | ---: | ---: | ---: |');
  for (const s of summaries) {
    out(`| ${s.combo.id} | ${s.totalRuns} | ${s.tie90Runs} | ${s.nonTie90Runs} | ${fmt(s.gap90Mean, 0)} / ${fmt(s.gap90Median, 0)} | ${fmt(s.gapFinalMean, 0)} / ${fmt(s.gapFinalMedian, 0)} | ${fmt(s.netGainMean, 0)} / ${fmt(s.netGainMedian, 0)} | ${s.narrowedCount}/${s.nonTie90Runs}（${fmtPct(s.narrowedCount, s.nonTie90Runs)}） | ${s.caughtTieCount}/${s.nonTie90Runs} | ${s.overtakenCount}/${s.nonTie90Runs}（${fmtPct(s.overtakenCount, s.nonTie90Runs)}） | ${s.expandedCount}/${s.nonTie90Runs} |`);
  }
  out();
  out('> 分母说明：追分/反超/扩大差距/守成均以“90s 非并列局”为分母；缩小差距包含追平与反超；净追分 = 90s 分差 − 终局分差，正值表示 90s 落后方在末 30 秒净缩小差距。');
  out();

  out('### 2.1 90 秒落后分差按金箱基础分分层（1 箱 = GOLD_CRATE_SCORE 分）');
  out();
  out(`> 仅统计 90s 非并列局；90s 落后分差 = 90s 领先方分数 − 90s 落后方分数；≤k 箱为累计阈值（嵌套），>3 箱为相对大分差。金箱基础分 ${GOLD_CRATE_SCORE} 分，1/2/3 箱 = ${GOLD_CRATE_SCORE} / ${GOLD_CRATE_SCORE * 2} / ${GOLD_CRATE_SCORE * 3} 分。`);
  out();
  out('| 组合 | 90s非并列局 | ≤1箱 局数/反超 | ≤2箱 局数/反超 | ≤3箱 局数/反超 | >3箱 局数/反超 |');
  out('| --- | ---: | ---: | ---: | ---: | ---: |');
  for (const s of summaries) {
    out(`| ${s.combo.id} | ${s.nonTie90Runs} | ${s.gapWithin1}/${s.gapWithin1Overtaken} | ${s.gapWithin2}/${s.gapWithin2Overtaken} | ${s.gapWithin3}/${s.gapWithin3Overtaken} | ${s.gapOver3}/${s.gapOver3Overtaken} |`);
  }
  out();
  const smallGapRuns = sum(summaries.map((s) => s.gapWithin3));
  const smallGapOvertaken = sum(summaries.map((s) => s.gapWithin3Overtaken));
  const largeGapRuns = sum(summaries.map((s) => s.gapOver3));
  const largeGapOvertaken = sum(summaries.map((s) => s.gapOver3Overtaken));
  out(`- 跨组合汇总：≤3 箱相对小分差（≤${GOLD_CRATE_SCORE * 3} 分）${smallGapRuns} 局、反超 ${smallGapOvertaken} 局（${fmtPct(smallGapOvertaken, smallGapRuns)}）；>3 箱大分差（>${GOLD_CRATE_SCORE * 3} 分）${largeGapRuns} 局、反超 ${largeGapOvertaken} 局（${fmtPct(largeGapOvertaken, largeGapRuns)}）。`);
  out();

  out('## 3. 种子配对：同策略双局胜负、同出生点双局胜与镜像性');
  out();
  out('> 每个种子每种组合有 r0（A 在 #1、B 在 #2）与 r1（B 在 #1、A 在 #2）两局，共享同一地图种子；以下“双局”指同一种子下的这两局。');
  out();
  out('| 组合 | 种子对数 | 策略A双局均胜 | 策略B双局均胜（A双局均负） | 各一胜 | 含平局 | 同一出生点赢双局种子数 | 两局分数完全镜像种子数 | 初始坐标互换断言异常 |');
  out('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const p of pairStats) {
    out(`| ${p.comboId} | ${p.seeds} | ${p.aBothWins} | ${p.bBothWins} | ${p.splitWins} | ${p.tieInvolved} | ${p.sameSpawnWinsBoth} | ${p.mirrorSeeds} | ${p.swapIssues} |`);
  }
  out();
  const symPairs = pairStats.filter((p) => p.symmetric);
  const asymPairs = pairStats.filter((p) => !p.symmetric);
  out(`- **同策略镜像样本并非独立**：${symPairs.map((p) => `${p.comboId} 镜像 ${p.mirrorSeeds}/${p.seeds} 个种子、各一胜 ${p.splitWins}/${p.seeds}、同一出生点赢双局 ${p.sameSpawnWinsBoth}/${p.seeds}`).join('；')}。NN/VV 双方规则完全相同且确定性执行，同一出生点下两局只是 A/B 标签互换，24 局实际是 12 个种子的镜像对；表中“各一胜”和“同一出生点赢双局”高比例是镜像结构本身，不能按 24 个独立样本估计显著性。策略不同组合中也存在少量镜像种子（${asymPairs.map((p) => `${p.comboId} ${p.mirrorSeeds}/${p.seeds}`).join('、')}），这些种子两局行为恰好重合（如截击未触发），同样不应视为两条独立证据。`);
  out(`- **策略不同组合的种子配对**：${asymPairs.map((p) => `${p.comboId} 中 A 双局均胜 ${p.aBothWins} 种子、B 双局均胜 ${p.bBothWins} 种子、各一胜 ${p.splitWins} 种子、同一出生点赢双局 ${p.sameSpawnWinsBoth} 种子`).join('；')}。双局均胜/均负表示该策略在互换 #1/#2 出生点后两局都赢；同一出生点赢双局表示该种子两局都由同一原始出生点所在侧获胜（无平局时与“各一胜”对应），用于区分策略优势与出生点/席位侧效应；两局共享地图种子，仍不是独立重复实验。`);
  out('- 初始坐标互换断言：逐种子比较两局 `Match` 第 0 帧 `getHoles()` 真实坐标（r0 A == r1 B、r0 B == r1 A）并核对原布局 #1/#2；异常数见上表最后一列。');
  out();

  out('## 4. 首楼与金箱归属');
  out();
  out('| 组合 | 局数 | 全局首楼 A/B/无 | 全局首楼中位时间(s) | 各侧首楼达成率 A/B（达成者中位时间 s） | 金箱归属 A/B/未取（总箱数） | 金箱取得率 | 各侧均金箱 A/B |');
  out('| --- | ---: | --- | ---: | --- | --- | ---: | --- |');
  for (const s of summaries) {
    out(`| ${s.combo.id} | ${s.totalRuns} | ${s.firstA}/${s.firstB}/${s.firstNone} | ${fmt(median(s.firstTimes), 1)} | ${fmt(s.firstRateA, 1)}% (${fmt(s.firstMedianASec, 1)}) / ${fmt(s.firstRateB, 1)}% (${fmt(s.firstMedianBSec, 1)}) | ${s.goldA}/${s.goldB}/${s.goldUnclaimed}（${s.goldTotal}） | ${fmtPct(s.goldA + s.goldB, s.goldTotal)} | ${fmt(s.meanGoldA, 2)} / ${fmt(s.meanGoldB, 2)} |`);
  }
  out();

  out('## 5. 90 秒后剩余建筑、实际末段吞楼与互吞');
  out();
  out('| 组合 | 90s剩余建筑均值 | 90s有楼可吞局数/局数 | 90s后实际吞楼局数/局数 | 末30s吞楼累计均/去重初始均 | 有楼局中实际吞到楼局数/有楼局数 | 末30s各侧吞楼均 A/B | 互吞总次数 | 有互吞局数/局数 | A吞B次数(局数) | B吞A次数(局数) | 场均死亡 |');
  out('| --- | ---: | ---: | ---: | --- | ---: | --- | ---: | ---: | --- | --- | ---: |');
  for (const s of summaries) {
    out(`| ${s.combo.id} | ${fmt(s.remainingAt90Mean, 2)} | ${s.gamesWithRemainingAt90}/${s.totalRuns} | ${s.gamesWithLast30Eats}/${s.totalRuns} | ${fmt(s.last30CumMean, 2)} / ${fmt(s.last30DistinctMean, 2)} | ${s.gamesWithRemainingAndEaten}/${s.gamesWithRemainingAt90} | ${fmt(s.meanLast30SideA, 2)} / ${fmt(s.meanLast30SideB, 2)} | ${s.holeEatsTotal} | ${s.gamesWithHoleEat}/${s.totalRuns} | ${s.holeEatsAByATotal} (${s.holeEatsAByAGames}局) | ${s.holeEatsBByATotal} (${s.holeEatsBByAGames}局) | ${fmt(s.deathsMean, 2)} |`);
  }
  out();
  out('> 说明：A 为每组合的策略 A 侧、B 为策略 B 侧；在 NN/VV 中 A/B 规则相同。`末30s吞楼累计` 为 eat 事件累计次数，`去重初始` 为初始建筑 ID 集合中被吞过的不同建筑数；当前版本无建筑再生，两列应相等；即使未来出现再生，剩余建筑始终由活跃 ID 直接统计，不会出现负数。');
  out();

  out('## 6. 双方终局胜负与脚本行为自检');
  out();
  out('| 组合 | A胜/B胜/平 | 策略A均终分 / 策略B均终分 | 策略A均名次 / 策略B均名次 | 场均决策(两侧合计) | 场均收集决策 | 场均逃离决策 | 场均截击决策 | 场均绕障决策 | 场均有效输入帧/侧 | 规则断言异常 |');
  out('| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const s of summaries) {
    out(`| ${s.combo.id} | ${s.winsA}/${s.winsB}/${s.tiesFinal} | ${fmt(s.meanFinalA, 0)} / ${fmt(s.meanFinalB, 0)} | ${fmt(s.meanRankA, 2)} / ${fmt(s.meanRankB, 2)} | ${fmt(s.meanDecisions, 0)} | ${fmt(s.meanCollectDecisions, 0)} | ${fmt(s.meanFleeDecisions, 1)} | ${fmt(s.meanInterceptDecisions, 1)} | ${fmt(s.meanDetourDecisions, 1)} | ${fmt(s.meanNonzeroInputFrames, 0)} | ${s.violations.length} |`);
  }
  out();
  const allViolations = summaries.flatMap((s) => s.violations);
  out(`- 规则断言覆盖：完成帧数 ${FRAME_COUNT}、结算帧 ${LAST_FRAME}、金箱奖励 ${GOLD_CRATE_SCORE}、互吞奖励 ${OPPONENT_EAT_SCORE}、吞楼/金箱事件与结算计数一致、输入方向归一化；异常总数：${allViolations.length}${allViolations.length ? `（${allViolations.slice(0, 8).join('；')}）` : ''}。`);
  out('- 有效输入帧/侧为单侧在一局中有非零移动方向的帧数（满帧 2400）；截击决策为截击型脚本在可吞对手且视野内时选择追向对手的思考次数（表中按全场合计，只有截击侧可能非零）。');
  out();

  out('## 7. 关键对比与解读');
  out();
  const byId = new Map(summaries.map((s) => [s.combo.id, s]));
  const nn = byId.get('NN')!;
  const vv = byId.get('VV')!;
  const nv = byId.get('NV')!;
  const hn = byId.get('HN')!;
  const hv = byId.get('HV')!;
  const nonTieAll = summaries.reduce((n, s) => n + s.nonTie90Runs, 0);
  const overAll = summaries.reduce((n, s) => n + s.overtakenCount, 0);
  const narrowAll = summaries.reduce((n, s) => n + s.narrowedCount, 0);
  out(`- **整体末段变化**：5 个组合合计 ${summaries.reduce((n, s) => n + s.totalRuns, 0)} 局，其中 90s 非并列 ${nonTieAll} 局；缩小差距 ${narrowAll}/${nonTieAll}（${fmtPct(narrowAll, nonTieAll)}），反超（换冠军） ${overAll}/${nonTieAll}（${fmtPct(overAll, nonTieAll)}）。`);
  out(`- **“末段失去选择”核对**：对称组合（同策略同能力）下，NN 90s 后仍有楼可吞 ${nn.gamesWithRemainingAt90}/${nn.totalRuns} 局、实际吞楼 ${nn.gamesWithLast30Eats}/${nn.totalRuns} 局，反超 ${nn.overtakenCount}/${nn.nonTie90Runs}；VV 仍有楼 ${vv.gamesWithRemainingAt90}/${vv.totalRuns} 局、实际吞楼 ${vv.gamesWithLast30Eats}/${vv.totalRuns} 局，反超 ${vv.overtakenCount}/${vv.nonTie90Runs}。因此低反超率不能简单归因于“90s 后没有楼可吞”；但同时也观察到 NN/VV 的 90s 分差中位分别为 ${fmt(nn.gap90Median, 0)} / ${fmt(vv.gap90Median, 0)}，末 30 秒场均吞楼仅 ${fmt(nn.last30CumMean, 2)} / ${fmt(vv.last30CumMean, 2)} 栋、单箱金箱固定 ${GOLD_CRATE_SCORE} 分；有楼可吞不等于足以反超，是否属于“选择失效”需结合数值/策略进一步实验，不能仅凭 0 或低反超率判定。`);
  const pairById = new Map(pairStats.map((p) => [p.comboId, p]));
  out(`- **种子配对观察**：同策略 NN/VV 的镜像种子数 ${pairById.get('NN')!.mirrorSeeds}/${pairById.get('NN')!.seeds} 与 ${pairById.get('VV')!.mirrorSeeds}/${pairById.get('VV')!.seeds}，两局非独立；策略不同的 NV/HN/HV 中，A 双局均胜/B 双局均胜/各一胜/同一出生点赢双局种子数分别为 ${pairById.get('NV')!.aBothWins}/${pairById.get('NV')!.bBothWins}/${pairById.get('NV')!.splitWins}/${pairById.get('NV')!.sameSpawnWinsBoth}、${pairById.get('HN')!.aBothWins}/${pairById.get('HN')!.bBothWins}/${pairById.get('HN')!.splitWins}/${pairById.get('HN')!.sameSpawnWinsBoth}、${pairById.get('HV')!.aBothWins}/${pairById.get('HV')!.bBothWins}/${pairById.get('HV')!.splitWins}/${pairById.get('HV')!.sameSpawnWinsBoth}（种子对 12）。`);
  const oneBoxRuns = sum(summaries.map((s) => s.gapWithin1));
  const oneBoxOver = sum(summaries.map((s) => s.gapWithin1Overtaken));
  const twoBoxRuns = sum(summaries.map((s) => s.gapWithin2));
  const twoBoxOver = sum(summaries.map((s) => s.gapWithin2Overtaken));
  out(`- **金箱基础分尺度下的 90s 分差**：跨组合 ≤1 箱（≤${GOLD_CRATE_SCORE} 分）${oneBoxRuns} 局/反超 ${oneBoxOver} 局；≤2 箱（≤${GOLD_CRATE_SCORE * 2} 分）${twoBoxRuns} 局/反超 ${twoBoxOver} 局；≤3 箱（≤${GOLD_CRATE_SCORE * 3} 分）${summaries.reduce((n, s) => n + s.gapWithin3, 0)} 局/反超 ${summaries.reduce((n, s) => n + s.gapWithin3Overtaken, 0)} 局；>3 箱大分差 ${summaries.reduce((n, s) => n + s.gapOver3, 0)} 局/反超 ${summaries.reduce((n, s) => n + s.gapOver3Overtaken, 0)} 局（逐组合见 2.1）。`);
  out(`- **对称基线（同等策略、同等视野/频率/移动）**：NN 反超 ${nn.overtakenCount}/${nn.nonTie90Runs}（${fmtPct(nn.overtakenCount, nn.nonTie90Runs)}），末 30 秒净追分均值 ${fmt(nn.netGainMean, 0)}（终局分差中位 ${fmt(nn.gapFinalMedian, 0)} / 90s ${fmt(nn.gap90Median, 0)}）；VV 反超 ${vv.overtakenCount}/${vv.nonTie90Runs}（${fmtPct(vv.overtakenCount, vv.nonTie90Runs)}），净追分均值 ${fmt(vv.netGainMean, 0)}。`);
  out(`- **策略路线差（就近 A vs 价值 B）**：A 胜 ${nv.winsA} / B 胜 ${nv.winsB} / 平 ${nv.tiesFinal}；均终分 A ${fmt(nv.meanFinalA, 0)} vs B ${fmt(nv.meanFinalB, 0)}；90s 领先分差中位 ${fmt(nv.gap90Median, 0)}、终局分差中位 ${fmt(nv.gapFinalMedian, 0)}；反超 ${nv.overtakenCount}/${nv.nonTie90Runs}。${nv.winsA !== nv.winsB ? '在该脚本策略集下两种收集路线存在描述性胜负差异（24 局小样本，未做显著性检验）。' : '在该脚本策略集下两种收集路线胜负场数相同，未显示路线优势。'}`);
  const comboInterceptBrief = (s: ComboSummary) => {
    const triggered = s.meanInterceptDecisions >= 0.05;
    return `${s.combo.id} 中 A 胜 ${s.winsA}/B 胜 ${s.winsB}/平 ${s.tiesFinal}，场均截击决策 ${fmt(s.meanInterceptDecisions, 1)}，互吞 A→B ${s.holeEatsAByATotal} 次（${s.holeEatsAByAGames} 局）、B→A ${s.holeEatsBByATotal} 次（${s.holeEatsBByAGames} 局）${triggered ? '' : '（截击条件几乎未触发，本组合实际接近同收集路线对称对照，不能据此评价截击强弱）'}`;
  };
  out(`- **主动截击 vs 躲避（同等移动能力、同收集路线）**：${comboInterceptBrief(hn)}；${comboInterceptBrief(hv)}。${hn.holeEatsTotal + hv.holeEatsTotal === 0 ? '本脚本参数下主动截击未产生实际互吞。' : '截击策略在触发时产生了互吞，可与躲避型对照；两组描述性胜负差同时受 24 局小样本（12 个种子配对）与出生点/席位侧效应影响，不能单独归因于截击。'}`);
  out(`- **末 30 秒是否“失去选择”**：以可吞建筑为口径，90s 有活跃剩余建筑的局数 NN ${nn.gamesWithRemainingAt90}/${nn.totalRuns}、VV ${vv.gamesWithRemainingAt90}/${vv.totalRuns}、NV ${nv.gamesWithRemainingAt90}/${nv.totalRuns}、HN ${hn.gamesWithRemainingAt90}/${hn.totalRuns}、HV ${hv.gamesWithRemainingAt90}/${hv.totalRuns}；90s 后有实际吞楼的局数分别为 ${nn.gamesWithLast30Eats}、${vv.gamesWithLast30Eats}、${nv.gamesWithLast30Eats}、${hn.gamesWithLast30Eats}、${hv.gamesWithLast30Eats}（各 /${nn.totalRuns}）；末 30 秒累计吞楼均值 ${fmt(nn.last30CumMean, 2)}、${fmt(vv.last30CumMean, 2)}、${fmt(nv.last30CumMean, 2)}、${fmt(hn.last30CumMean, 2)}、${fmt(hv.last30CumMean, 2)} 栋，金箱未取数 ${nn.goldUnclaimed}、${vv.goldUnclaimed}、${nv.goldUnclaimed}、${hn.goldUnclaimed}、${hv.goldUnclaimed}（各总箱数 ${nn.goldTotal}、${vv.goldTotal}、${nv.goldTotal}、${hn.goldTotal}、${hv.goldTotal}）。`);
  const lowBuildingLate = [nn, vv, nv, hn, hv].every((s) => s.gamesWithRemainingAt90 / Math.max(1, s.totalRuns) < 0.5 || s.gamesWithLast30Eats / Math.max(1, s.totalRuns) < 0.5);
  out(lowBuildingLate
    ? '- 在这组脚本策略下，90s 时仍有楼可吞或实际吞到楼的局数有限，末 30 秒可操作空间更多来自少量残楼与金箱；结合净追分/反超数据看，末段翻盘机会受到目标数量与分值权重共同限制。'
    : '- 在这组脚本策略下，相当比例对局在 90s 后仍有楼可吞并实际吞到楼；此时反超率高低不能只归因于建筑数量，需同时看收集路线与截击策略差异。');
  out('- 本工具的目标是区分“策略实力差”与“同等策略下末段变化”，**不预设或强迫对局翻盘**：如果对称策略下反超率低，说明在该规则与脚本行为下领先优势较稳定，属于观察结果而不是必须修正的缺陷；如果策略差明显，应先在同策略/同能力对照下评估末段，再决定是否调整数值。');
  out();

  out('## 8. 局限');
  out();
  out('- 双方均为确定性输入脚本，不是真人玩家；无情绪、语音、误导、学习与心理博弈；结果只代表这些策略在当前离线规则下的表现。');
  out('- 每种组合 24 局 = 12 固定种子 × 2 次完整互换（同一对真实布局首对出生点 #1/#2，r0 A/B、r1 B/A）；两局共享同一地图种子，不是独立重复实验；同策略 NN/VV 的 24 局为 12 个种子的镜像对，不能按 24 个独立样本计算方差或显著性；策略不同组合为 12 个配对种子样本（24 局），且仅覆盖原布局出生点 #1/#2，不枚举全部 8 个出生点；结论均为描述性，不做显著性检验。');
  out('- 策略空间受控且有限：只测就近/价值两种收集规则与“可吞且视野内即截击”的截击规则；没有主动拾取道具、没有 85s 金箱预告蹲点/远距离寻箱、没有追击/反追击等复杂战术。');
  out('- 金箱激活后对双方全局可见（模拟公共目标），若双方距离不同仍可能由路线/位置决定归属；未取箱计入分母。');
  out('- 90s 落后方/反超统计的分母是 90s 非并列局；90s 并列局单独列出，不强行定义落后方。末 30 秒吞楼区分累计事件次数与最初建筑去重数；首楼为全局第一栋建筑，不等于双方各自的第一栋楼（另列各侧达成率）。');
  out('- 所有指标来自真实 `Match` 输入输出；源码指纹与运行时配置见第 1 节，生产版本变化后需重新运行本脚本对比。');
  out();
  return L.join('\n');
}

// ---------------------------------------------------------------------------
// CLI 与主入口
// ---------------------------------------------------------------------------

interface DuelCliOptions {
  maxSeeds: number | null;
  outPath: string | null;
  jsonPath: string | null;
  help: boolean;
}

const DUEL_CLI_USAGE = [
  '用法: node --import tsx test/duel-balance.ts [选项]',
  '  --max-seeds <n>  仅运行前 n 个固定种子（小批量验证用；默认 12）',
  '  --out <路径>     指定报告输出路径（默认 docs/duel-balance.md）',
  '  --json <路径>    指定原始 JSON 输出路径（默认系统临时目录）',
  '  -h, --help       显示帮助',
].join('\n');

function parseDuelCli(argv: string[]): DuelCliOptions {
  const opts: DuelCliOptions = { maxSeeds: null, outPath: null, jsonPath: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--max-seeds' && i + 1 < argv.length) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 1) opts.maxSeeds = Math.min(SEEDS.length, Math.floor(n));
    } else if (a === '--out' && i + 1 < argv.length) {
      opts.outPath = path.resolve(argv[++i]);
    } else if (a === '--json' && i + 1 < argv.length) {
      opts.jsonPath = path.resolve(argv[++i]);
    } else if (a === '--help' || a === '-h') {
      opts.help = true;
    }
  }
  return opts;
}

export interface DuelMeta {
  layoutTs: string;
  matchTs: string;
  mapgenTs: string;
  constantsTs: string;
  protocolTs: string;
  balanceTs: string | null;
  mpBalanceTs: string;
  duelBalanceTs: string;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const REPORT_PATH = path.join(REPO_ROOT, 'docs/duel-balance.md');
const JSON_OUT_PATH = path.join(os.tmpdir(), 'bh-duel-balance-results.json');

export function main(argv: string[] = process.argv.slice(2)): void {
  const opts = parseDuelCli(argv);
  if (opts.help) {
    console.log(DUEL_CLI_USAGE);
    return;
  }
  const hashFile = (p: string) => sha16File(p);
  const balancePath = path.join(REPO_ROOT, 'server/src/balance.ts');
  const meta: DuelMeta = {
    layoutTs: hashFile(path.join(REPO_ROOT, 'server/src/layout.ts')),
    matchTs: hashFile(path.join(REPO_ROOT, 'server/src/match.ts')),
    mapgenTs: hashFile(path.join(REPO_ROOT, 'src/game/sim/mapgen.ts')),
    constantsTs: hashFile(path.join(REPO_ROOT, 'src/game/sim/constants.ts')),
    protocolTs: hashFile(path.join(REPO_ROOT, 'shared/protocol.ts')),
    balanceTs: fs.existsSync(balancePath) ? hashFile(balancePath) : null,
    mpBalanceTs: hashFile(path.join(REPO_ROOT, 'server/test/mp-balance.ts')),
    duelBalanceTs: hashFile(__filename),
  };
  const seedsToRun = opts.maxSeeds ? SEEDS.slice(0, opts.maxSeeds) : SEEDS;
  console.log(`[duel-balance] 开始：${seedsToRun.length} 个种子 × ${COMBOS.length} 组合 × 2 次完整互换 = ${seedsToRun.length * COMBOS.length * 2} 局`);
  const layouts: Array<{ seed: number; version: string; mapVersion: number | null; fingerprint: string }> = [];
  const runs: DuelRunResult[] = [];
  for (let si = 0; si < seedsToRun.length; si++) {
    const seed = seedsToRun[si];
    const layout = buildRoundLayout(seed);
    const nav = new LayoutNav(layout);
    const layoutExtra = layout as RoundLayout & { mapVersion?: number };
    const fp = crypto.createHash('sha256').update(JSON.stringify({
      version: layout.version,
      seed,
      bounds: layout.bounds,
      entities: layout.entities.map((d) => [d.id, d.kind, d.x, d.z, d.size, d.score, d.routeId ?? null]),
      pickups: layout.pickups.map((p) => [p.id, p.type, p.x, p.z]),
      spawns: layout.initialSpawns.map((s) => [s.id, s.x, s.z]),
    })).digest('hex').slice(0, 12);
    layouts.push({ seed, version: layout.version, mapVersion: typeof layoutExtra.mapVersion === 'number' ? layoutExtra.mapVersion : null, fingerprint: fp });
    for (const combo of COMBOS) {
      const r0 = runDuelGame({ layout, nav, seed, combo, rotation: 0 });
      const r1 = runDuelGame({ layout, nav, seed, combo, rotation: 1 });
      const swapIssues = verifySwappedInitialPositions(r0, r1, layout);
      if (swapIssues.length > 0) {
        r0.ruleViolations.push(...swapIssues);
        r1.ruleViolations.push(...swapIssues);
      }
      runs.push(r0, r1);
    }
    console.log(`[duel-balance] 种子 ${si + 1}/${seedsToRun.length}（${seed}）完成，累计 ${runs.length} 局`);
  }
  const summaries = COMBOS.map((c) => summarizeCombo(c, runs));
  const pairStats = COMBOS.map((c) => computePairStats(c, runs));
  const md = buildReport(layouts, summaries, pairStats, meta, seedsToRun.length < SEEDS.length);
  const outPath = opts.outPath ?? REPORT_PATH;
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, md, 'utf8');
  const raw = {
    kind: 'duel-balance-raw-v1',
    command: 'cd server && node --import tsx test/duel-balance.ts',
    meta,
    config: {
      seeds: seedsToRun,
      combos: COMBOS,
      vision: VISION,
      threatReactDist: THREAT_REACT_DIST,
      thinkEvery: THINK_EVERY,
      valueGrowthWeight: VALUE_GROWTH_WEIGHT,
      valueDistPad: VALUE_DIST_PAD,
      last30StartFrame: LAST_30_START_FRAME,
      check90Frame: CHECK_90_FRAME,
      buildingKinds: [...BUILDING_KINDS],
    },
    layouts,
    runs,
    summaries,
    pairStats,
  };
  const jsonPath = opts.jsonPath ?? JSON_OUT_PATH;
  fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
  fs.writeFileSync(jsonPath, JSON.stringify(raw), 'utf8');
  console.log(`[duel-balance] 报告已写入 ${outPath}`);
  console.log(`[duel-balance] 原始 JSON（${fs.statSync(jsonPath).size} bytes）写入 ${jsonPath}`);
  for (const s of summaries) {
    console.log(
      `[duel-balance] ${s.combo.id}: runs=${s.totalRuns} 90s非并列=${s.nonTie90Runs} 反超=${s.overtakenCount} 缩小=${s.narrowedCount} 90s差中位=${fmt(s.gap90Median, 0)} 终局差中位=${fmt(s.gapFinalMedian, 0)} A胜/B胜=${s.winsA}/${s.winsB} 互吞=${s.holeEatsTotal}`,
    );
  }
  const violations = summaries.flatMap((s) => s.violations);
  if (violations.length > 0) console.warn(`[duel-balance] 规则断言异常 ${violations.length} 条：${violations.slice(0, 5).join('；')}`);
}

const isDirectRun =
  process.argv[1] !== undefined &&
  (path.resolve(process.argv[1]) === __filename || path.resolve(process.argv[1]) === path.resolve(__dirname, 'duel-balance.ts'));

if (isDirectRun) {
  main(process.argv.slice(2));
}
