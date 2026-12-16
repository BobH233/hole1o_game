// 好友房多人玩法平衡评估（离线、可复跑）。
//
// 用法（仓库根目录下）：
//   cd server && node --import tsx test/mp-balance.ts
//
// 边界：
// - 只读调用真实 server/src/layout.ts 的 buildRoundLayout(seed) 与 server/src/match.ts 的 Match，
//   调用方式与服务端一致：每帧把脚本真人的方向输入传给 Match.stepFrame，不改任何生产状态/数值/规则。
// - 真人席位由确定性输入脚本占据（有限视野、有限思考频率、只发送移动方向），与 AI 补位严格区分；
//   脚本结果不是真人玩家数据，也不据此报告真人胜率。
// - 输出：重写 docs/mp-balance.md（完整报告），原始 JSON 写到系统临时目录。
// - 若其他并行迁移导致 layout/match 导出暂时不可用，脚本会明确写出受阻位置并以非零状态退出，不伪造数据。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { EAT_RATIO, LEVELS, MAX_LEVEL, MAX_RADIUS, growthArea, levelForRadius } from '../../src/game/sim/constants';
import {
  AI_ROSTER,
  FRAME_COUNT,
  GOLD_CRATE_SCORE,
  GOLD_PREVIEW_FRAME,
  GOLD_SPAWN_FRAME,
  HOUSE_BASE_SCORE,
  HOLE_EAT_RATIO,
  LAST_FRAME,
  MAX_MATCH_SEATS,
  MOVE_MODEL,
  NET_START_RADIUS,
  OPPONENT_EAT_SCORE,
  PLAYER_COLORS,
  PROTECT_FRAMES,
  RESPAWN_DELAY_FRAMES,
  RESPAWN_RADIUS_FACTOR,
  TICK_RATE,
} from '../../shared/protocol';
import type {
  EntityDef,
  EntityKind,
  MatchResult,
  NetEntityState,
  NetHoleState,
  NetPickupState,
  PickupType,
  RoundLayout,
} from '../../shared/protocol';
import type { Match, MatchSeatConfig } from '../src/match';

const EPS = 1e-6;
const TICK_SEC = 1 / TICK_RATE;
const LAST_30_START_FRAME = Math.max(0, FRAME_COUNT - 30 * TICK_RATE);
const BUILDING_KINDS = new Set<EntityKind>(['house', 'building', 'tall', 'landmark']);
const SMALL_KINDS = new Set<EntityKind>(['ped', 'prop', 'tree', 'car']);

export const SEEDS = [11, 23, 37, 53, 71, 89, 107, 131, 151, 173, 197, 223];

export type CategoryId = '2h' | '2h6ai' | '8h';

export interface CategoryDef {
  id: CategoryId;
  label: string;
  humans: number;
  ai: number;
  slots: number;
}

export const CATEGORIES: CategoryDef[] = [
  { id: '2h', label: '2 脚本真人（无 AI）', humans: 2, ai: 0, slots: 2 },
  { id: '2h6ai', label: '2 脚本真人 + 6 AI', humans: 2, ai: 6, slots: 8 },
  { id: '8h', label: '8 脚本真人', humans: 8, ai: 0, slots: 8 },
];

export interface Persona {
  id: string;
  label: string;
  /** 有限思考频率：每隔多少逻辑帧重新决策一次（20Hz 下 3~6 帧 ≈ 3.3~6.7Hz）。 */
  thinkEvery: number;
  /** 有限视野：只评估该半径内的可吃目标（金箱公告除外，见报告说明）。 */
  foodVision: number;
  threatVision: number;
  caution: number;
  buildingPref: number;
  smallPref: number;
  goldInterest: number;
  pickupInterest: number;
}

export const PERSONAS: Persona[] = [
  { id: 'S0', label: '稳健', thinkEvery: 4, foodVision: 16, threatVision: 10, caution: 1.0, buildingPref: 1.0, smallPref: 1.05, goldInterest: 0.75, pickupInterest: 1.0 },
  { id: 'S1', label: '贪吃', thinkEvery: 5, foodVision: 20, threatVision: 8, caution: 0.8, buildingPref: 1.25, smallPref: 0.95, goldInterest: 0.95, pickupInterest: 0.9 },
  { id: 'S2', label: '谨慎', thinkEvery: 4, foodVision: 14, threatVision: 13, caution: 1.3, buildingPref: 0.95, smallPref: 1.05, goldInterest: 0.35, pickupInterest: 1.0 },
  { id: 'S3', label: '机会', thinkEvery: 5, foodVision: 17, threatVision: 10, caution: 1.0, buildingPref: 1.0, smallPref: 1.0, goldInterest: 0.85, pickupInterest: 1.4 },
  { id: 'S4', label: '冲刺', thinkEvery: 3, foodVision: 13, threatVision: 7, caution: 0.7, buildingPref: 1.15, smallPref: 0.9, goldInterest: 0.9, pickupInterest: 0.8 },
  { id: 'S5', label: '搜刮', thinkEvery: 5, foodVision: 19, threatVision: 9, caution: 0.9, buildingPref: 0.85, smallPref: 1.25, goldInterest: 0.55, pickupInterest: 1.2 },
  { id: 'S6', label: '均衡', thinkEvery: 6, foodVision: 15, threatVision: 11, caution: 1.1, buildingPref: 1.0, smallPref: 1.0, goldInterest: 0.7, pickupInterest: 1.0 },
  { id: 'S7', label: '稳妥', thinkEvery: 5, foodVision: 18, threatVision: 12, caution: 1.2, buildingPref: 1.05, smallPref: 1.1, goldInterest: 0.45, pickupInterest: 1.15 },
];

type Role = 'script' | 'ai';

interface Participant {
  id: string;
  name: string;
  role: Role;
  persona?: Persona;
  ai?: { aggression: number; caution: number; speed: number };
}

function buildRoster(cat: CategoryDef): Participant[] {
  const out: Participant[] = [];
  for (let i = 0; i < cat.humans; i++) {
    const p = PERSONAS[i % PERSONAS.length];
    out.push({ id: `script_${p.id}`, name: `脚本${p.id}·${p.label}`, role: 'script', persona: p });
  }
  for (let i = 0; i < cat.ai; i++) {
    const r = AI_ROSTER[i % AI_ROSTER.length];
    out.push({
      id: `ai_${i + 1}`,
      name: `AI·${r.name}`,
      role: 'ai',
      ai: { aggression: r.aggression, caution: r.caution, speed: r.speed },
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function r3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function sha12(parts: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 12);
}

function strHash(s: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function hash01(s: string): number {
  return strHash(s) / 4294967296;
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
  const idx = Math.min(a.length - 1, Math.max(0, Math.ceil(p * a.length) - 1));
  return a[idx];
}

function fmt(x: number, digits = 1): string {
  if (!Number.isFinite(x)) return '—';
  return x.toFixed(digits);
}

function fmtPct(num: number, den: number, digits = 1): string {
  if (den === 0) return '—';
  return `${((num / den) * 100).toFixed(digits)}%`;
}

function meanDigits(xs: number[], digits = 1): string {
  if (xs.length === 0) return '—';
  return fmt(mean(xs), digits);
}

function medianDigits(xs: number[], digits = 1): string {
  if (xs.length === 0) return '—';
  return fmt(median(xs), digits);
}

function compRanks(scores: number[]): number[] {
  return scores.map((s) => 1 + scores.filter((o) => o > s).length);
}

// ---------------------------------------------------------------------------
// 静态地图导航（仅由 buildRoundLayout 的公开布局数据构建；不复制生成器）
// ---------------------------------------------------------------------------

interface SolidObstacle {
  id: string;
  x: number;
  z: number;
  solidR: number;
  size: number;
}

interface Waypoint {
  x: number;
  z: number;
}

class NumHeap {
  private f: number[] = [];
  private v: number[] = [];
  get size(): number {
    return this.v.length;
  }
  clear(): void {
    this.f.length = 0;
    this.v.length = 0;
  }
  push(f: number, v: number): void {
    const fs = this.f;
    const vs = this.v;
    let i = vs.length;
    fs.push(f);
    vs.push(v);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (fs[p] <= f) break;
      fs[i] = fs[p];
      vs[i] = vs[p];
      i = p;
    }
    fs[i] = f;
    vs[i] = v;
  }
  pop(): number {
    const fs = this.f;
    const vs = this.v;
    const top = vs[0];
    const lastF = fs.pop()!;
    const lastV = vs.pop()!;
    const n = vs.length;
    if (n > 0) {
      let i = 0;
      while (true) {
        let c = i * 2 + 1;
        if (c >= n) break;
        if (c + 1 < n && fs[c + 1] < fs[c]) c += 1;
        if (fs[c] >= lastF) break;
        fs[i] = fs[c];
        vs[i] = vs[c];
        i = c;
      }
      fs[i] = lastF;
      vs[i] = lastV;
    }
    return top;
  }
}

export class LayoutNav {
  readonly layout: RoundLayout;
  readonly bounds: RoundLayout['bounds'];
  readonly obstacles: SolidObstacle[];
  readonly cell = 2.0;
  readonly bin = 4.0;
  private readonly cols: number;
  private readonly rows: number;
  private readonly grids = new Map<number, Uint8Array>();
  private readonly bins = new Map<string, SolidObstacle[]>();
  private readonly gScore: Float32Array;
  private readonly came: Int32Array;
  private readonly seen: Uint32Array;
  private readonly closed: Uint32Array;
  private searchId = 0;
  private readonly heap = new NumHeap();

  constructor(layout: RoundLayout) {
    this.layout = layout;
    this.bounds = layout.bounds;
    const b = layout.bounds;
    this.cols = Math.max(1, Math.floor((b.maxX - b.minX) / this.cell));
    this.rows = Math.max(1, Math.floor((b.maxZ - b.minZ) / this.cell));
    const n = this.cols * this.rows;
    this.gScore = new Float32Array(n);
    this.came = new Int32Array(n);
    this.seen = new Uint32Array(n);
    this.closed = new Uint32Array(n);
    this.obstacles = layout.entities
      .filter((d) => d.solidR > 0 && d.kind !== 'gold' && !d.routeId)
      .map((d) => ({ id: d.id, x: d.x, z: d.z, solidR: d.solidR, size: d.size }));
    for (const o of this.obstacles) {
      const reach = o.solidR + MAX_RADIUS * 0.38 + 0.3;
      const c0 = Math.floor((o.x - reach - b.minX) / this.bin);
      const c1 = Math.floor((o.x + reach - b.minX) / this.bin);
      const r0 = Math.floor((o.z - reach - b.minZ) / this.bin);
      const r1 = Math.floor((o.z + reach - b.minZ) / this.bin);
      for (let rr = r0; rr <= r1; rr++) {
        for (let cc = c0; cc <= c1; cc++) {
          const key = `${cc},${rr}`;
          let list = this.bins.get(key);
          if (!list) {
            list = [];
            this.bins.set(key, list);
          }
          list.push(o);
        }
      }
    }
  }

  private bucketAt(x: number, z: number): SolidObstacle[] | undefined {
    const cc = Math.floor((x - this.bounds.minX) / this.bin);
    const rr = Math.floor((z - this.bounds.minZ) / this.bin);
    return this.bins.get(`${cc},${rr}`);
  }

  /** 从 (x,z) 沿单位方向 (dx,dz) 未被静态不可吞障碍阻挡的自由长度（上限 maxDist）。 */
  rayFree(x: number, z: number, dx: number, dz: number, maxDist: number, r: number): number {
    const step = 0.4;
    const b = this.bounds;
    for (let d = step; d <= maxDist + EPS; d += step) {
      const px = x + dx * d;
      const pz = z + dz * d;
      if (px < b.minX + 0.2 || px > b.maxX - 0.2 || pz < b.minZ + 0.2 || pz > b.maxZ - 0.2) {
        return Math.max(0, d - step);
      }
      const list = this.bucketAt(px, pz);
      if (!list) continue;
      for (const o of list) {
        if (o.size <= r * EAT_RATIO + EPS) continue; // 可吞目标不阻挡
        const rr = o.solidR + r * 0.38 + 0.15;
        const ex = px - o.x;
        const ez = pz - o.z;
        if (ex * ex + ez * ez < rr * rr) return Math.max(0, d - step);
      }
    }
    return maxDist;
  }

  private gridFor(r: number): Uint8Array {
    const bucket = Math.max(0, Math.floor(r * 4));
    const cached = this.grids.get(bucket);
    if (cached) return cached;
    const rUsed = Math.max(NET_START_RADIUS, bucket / 4);
    const blocked = new Uint8Array(this.cols * this.rows);
    const b = this.bounds;
    for (const o of this.obstacles) {
      if (o.size <= rUsed * EAT_RATIO + EPS) continue;
      const R = o.solidR + rUsed * 0.38 + 0.5;
      const c0 = Math.max(0, Math.floor((o.x - R - b.minX) / this.cell));
      const c1 = Math.min(this.cols - 1, Math.floor((o.x + R - b.minX) / this.cell));
      const r0 = Math.max(0, Math.floor((o.z - R - b.minZ) / this.cell));
      const r1 = Math.min(this.rows - 1, Math.floor((o.z + R - b.minZ) / this.cell));
      for (let rr = r0; rr <= r1; rr++) {
        for (let cc = c0; cc <= c1; cc++) {
          const cx = b.minX + (cc + 0.5) * this.cell;
          const cz = b.minZ + (rr + 0.5) * this.cell;
          const ex = cx - o.x;
          const ez = cz - o.z;
          if (ex * ex + ez * ez <= R * R) blocked[rr * this.cols + cc] = 1;
        }
      }
    }
    this.grids.set(bucket, blocked);
    return blocked;
  }

  private cellOf(x: number, z: number): { c: number; r: number } {
    const c = Math.min(this.cols - 1, Math.max(0, Math.floor((x - this.bounds.minX) / this.cell)));
    const r = Math.min(this.rows - 1, Math.max(0, Math.floor((z - this.bounds.minZ) / this.cell)));
    return { c, r };
  }

  private nearestFreeCell(c0: number, r0: number, blocked: Uint8Array, maxRing: number): number {
    const inBounds = (c: number, r: number) => c >= 0 && c < this.cols && r >= 0 && r < this.rows;
    if (inBounds(c0, r0) && !blocked[r0 * this.cols + c0]) return r0 * this.cols + c0;
    let best = -1;
    let bestD = Infinity;
    for (let rr = Math.max(0, r0 - maxRing); rr <= Math.min(this.rows - 1, r0 + maxRing); rr++) {
      for (let cc = Math.max(0, c0 - maxRing); cc <= Math.min(this.cols - 1, c0 + maxRing); cc++) {
        if (blocked[rr * this.cols + cc]) continue;
        const d = (cc - c0) * (cc - c0) + (rr - r0) * (rr - r0);
        if (d < bestD) {
          bestD = d;
          best = rr * this.cols + cc;
        }
      }
    }
    return best;
  }

  /** 粗网格 A*（2 格）寻路；返回路径点（含最终目标点），不可达返回 null。 */
  findPath(sx: number, sz: number, tx: number, tz: number, r: number): Waypoint[] | null {
    const b = this.bounds;
    const ctx = Math.min(b.maxX, Math.max(b.minX, tx));
    const ctz = Math.min(b.maxZ, Math.max(b.minZ, tz));
    const blocked = this.gridFor(r);
    const sc = this.cellOf(sx, sz);
    const gc = this.cellOf(ctx, ctz);
    const start = this.nearestFreeCell(sc.c, sc.r, blocked, 2);
    const goal = this.nearestFreeCell(gc.c, gc.r, blocked, 3);
    if (start < 0 || goal < 0) return null;
    if (start === goal) return [{ x: ctx, z: ctz }];
    const cols = this.cols;
    const rows = this.rows;
    const id = ++this.searchId;
    const heap = this.heap;
    heap.clear();
    const gr = Math.floor(goal / cols);
    const gcc = goal % cols;
    const h = (node: number) => {
      const nr = Math.floor(node / cols);
      const nc = node % cols;
      const dx = Math.abs(nc - gcc);
      const dz = Math.abs(nr - gr);
      return Math.max(dx, dz) + 0.41421356 * Math.min(dx, dz);
    };
    this.gScore[start] = 0;
    this.came[start] = -1;
    this.seen[start] = id;
    heap.push(h(start), start);
    let found = false;
    let expanded = 0;
    while (heap.size > 0) {
      const node = heap.pop();
      if (this.closed[node] === id) continue;
      this.closed[node] = id;
      if (node === goal) {
        found = true;
        break;
      }
      if (++expanded > 2800) break;
      const nr = Math.floor(node / cols);
      const nc = node % cols;
      const g0 = this.gScore[node];
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          if (dr === 0 && dc === 0) continue;
          const tr = nr + dr;
          const tc = nc + dc;
          if (tr < 0 || tr >= rows || tc < 0 || tc >= cols) continue;
          const nn = tr * cols + tc;
          if (blocked[nn]) continue;
          if (dr !== 0 && dc !== 0) {
            if (blocked[nr * cols + tc] || blocked[tr * cols + nc]) continue;
          }
          const step = dr !== 0 && dc !== 0 ? 1.41421356 : 1;
          const ng = g0 + step;
          if (this.seen[nn] === id && ng >= this.gScore[nn] - 1e-9) continue;
          this.seen[nn] = id;
          this.gScore[nn] = ng;
          this.came[nn] = node;
          heap.push(ng + h(nn), nn);
        }
      }
    }
    if (!found) return null;
    const cells: number[] = [];
    for (let cur = goal; cur !== -1 && cur !== start; cur = this.came[cur]) cells.push(cur);
    cells.reverse();
    const out: Waypoint[] = cells.map((node) => {
      const rr = Math.floor(node / cols);
      const cc = node % cols;
      return { x: b.minX + (cc + 0.5) * this.cell, z: b.minZ + (rr + 0.5) * this.cell };
    });
    out.push({ x: ctx, z: ctz });
    return out;
  }
}

// ---------------------------------------------------------------------------
// 确定性真人输入脚本（有限视野 + 有限思考频率 + 只发送移动方向）
// ---------------------------------------------------------------------------

interface BotObservable {
  self: NetHoleState;
  holes: NetHoleState[];
  entityStates: NetEntityState[];
  pickupStates: NetPickupState[];
}

interface TargetCandidate {
  key: string;
  kind: 'entity' | 'pickup' | 'preview' | 'explore' | 'wander';
  x: number;
  z: number;
  value: number;
  dynamic: boolean;
}

class ScriptBot {
  readonly persona: Persona;
  readonly nav: LayoutNav;
  readonly layout: RoundLayout;
  readonly seedKey: string;
  nextThink = 0;
  dirX = 0;
  dirZ = 0;
  mode = 'idle';
  decisions = 0;

  private targetKey: string | null = null;
  private targetKind: TargetCandidate['kind'] | null = null;
  private targetX = 0;
  private targetZ = 0;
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

  constructor(persona: Persona, nav: LayoutNav, seedKey: string) {
    this.persona = persona;
    this.nav = nav;
    this.layout = nav.layout;
    this.seedKey = seedKey;
  }

  resetForDeath(): void {
    this.dirX = 0;
    this.dirZ = 0;
    this.mode = 'dead';
    this.targetKey = null;
    this.targetKind = null;
    this.path = [];
    this.pathIdx = 0;
    this.stuckFrames = 0;
    this.hasLast = false;
  }

  /** 每帧更新位置卡滞计数（不决策）。 */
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

  decide(frame: number, obs: BotObservable): void {
    this.decisions += 1;
    this.nextThink = frame + this.persona.thinkEvery;
    const self = obs.self;
    if (!self.alive) {
      this.dirX = 0;
      this.dirZ = 0;
      this.mode = 'dead';
      return;
    }
    const px = this.persona;

    // 1) 危险规避：只看得到威胁视野内、当前能吞掉自己的对手。
    const protectedSelf = frame < self.shieldUntil;
    const threats: Array<{ hole: NetHoleState; d: number }> = [];
    if (!protectedSelf) {
      for (const o of obs.holes) {
        if (o.id === self.id || !o.alive) continue;
        if (o.r + 1e-9 < self.r * HOLE_EAT_RATIO) continue;
        if (frame < o.shieldUntil) continue; // 对方保护期内不能吞人
        const d = Math.hypot(o.x - self.x, o.z - self.z);
        const detect = (px.threatVision + o.r * HOLE_EAT_RATIO) * px.caution;
        if (d <= detect) threats.push({ hole: o, d });
      }
      threats.sort((a, b) => a.d / a.hole.r - b.d / b.hole.r || a.hole.id.localeCompare(b.hole.id));
    }
    if (threats.length > 0) {
      const dir = this.fleeDirection(self, threats);
      this.dirX = dir.x;
      this.dirZ = dir.z;
      this.mode = 'flee';
      this.targetKey = null;
      this.targetKind = null;
      this.path = [];
      this.pathIdx = 0;
      this.stuckFrames = 0;
      return;
    }

    // 2) 连续卡滞时在思考帧改走切向绕行，避免长时间顶墙。
    if (this.stuckFrames >= 8) {
      if (this.targetKey) this.ignoreUntil.set(this.targetKey, frame + 40);
      const dir = this.detourDirection(self);
      this.dirX = dir.x;
      this.dirZ = dir.z;
      this.mode = 'detour';
      this.path = [];
      this.pathIdx = 0;
      this.targetKey = null;
      this.targetKind = null;
      this.stuckFrames = 0;
      this.detourCount += 1;
      return;
    }

    // 3) 候选目标：有限视野内可吃目标 + 道具 + 全局播报的金箱。
    const candidates: TargetCandidate[] = [];
    const states = obs.entityStates;
    const defs = this.layout.entities;
    const nEnt = Math.min(states.length, defs.length);
    for (let i = 0; i < nEnt; i++) {
      const def = defs[i];
      const st = states[i];
      if (!st.active) continue;
      const d = Math.hypot(st.x - self.x, st.z - self.z);
      if (def.kind === 'gold') {
        if (frame < GOLD_SPAWN_FRAME) continue;
        if (d > 70) continue;
        const value = (GOLD_CRATE_SCORE * (1 + px.goldInterest) * 1.55 * (0.94 + 0.12 * hash01(`${px.id}:gold:${def.id}`))) / (d + 5);
        candidates.push({ key: `e:${def.id}`, kind: 'entity', x: st.x, z: st.z, value, dynamic: false });
        continue;
      }
      if (def.size > self.r * EAT_RATIO + EPS) continue;
      if (d > px.foodVision) continue;
      let base = def.score + 190 * growthArea(def.size);
      if (BUILDING_KINDS.has(def.kind)) base *= px.buildingPref;
      else base *= px.smallPref;
      base *= 0.94 + 0.12 * hash01(`${px.id}:${def.id}`);
      const value = base / (d + 4);
      candidates.push({ key: `e:${def.id}`, kind: 'entity', x: st.x, z: st.z, value, dynamic: !!def.routeId });
    }
    if (frame >= GOLD_PREVIEW_FRAME && frame < GOLD_SPAWN_FRAME && px.goldInterest >= 0.55) {
      for (const g of this.layout.goldSpawns) {
        const d = Math.hypot(g.x - self.x, g.z - self.z);
        const value = (GOLD_CRATE_SCORE * px.goldInterest * 0.8) / (d + 5);
        candidates.push({ key: `gprev:${g.id}`, kind: 'preview', x: g.x, z: g.z, value, dynamic: false });
      }
    }
    const nPick = Math.min(obs.pickupStates.length, this.layout.pickups.length);
    for (let i = 0; i < nPick; i++) {
      const def = this.layout.pickups[i];
      const ps = obs.pickupStates[i];
      if (!ps.active) continue;
      const d = Math.hypot(def.x - self.x, def.z - self.z);
      if (d > px.foodVision * 0.9) continue;
      const typeFactor = def.type === 'double' ? 1.25 : def.type === 'magnet' ? 1.0 : 0.95;
      const value = (120 * px.pickupInterest * typeFactor) / (d + 4);
      candidates.push({ key: `p:${def.id}`, kind: 'pickup', x: def.x, z: def.z, value, dynamic: false });
    }
    candidates.sort((a, b) => b.value - a.value || a.key.localeCompare(b.key));
    if (candidates.length > 0) {
      const current = this.targetKey ? candidates.find((c) => c.key === this.targetKey) : undefined;
      if (current && current.value >= candidates[0].value * 0.86) {
        const idx = candidates.indexOf(current);
        candidates.splice(idx, 1);
        candidates.unshift(current);
      }
    }

    let chosen: TargetCandidate | null = null;
    let pathPoints: Waypoint[] | null = null;
    if (candidates.length > 0) {
      let attempts = 0;
      for (const c of candidates) {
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
        const pathFound = this.nav.findPath(self.x, self.z, c.x, c.z, self.r);
        if (!pathFound) {
          this.ignoreUntil.set(c.key, frame + 60);
          continue;
        }
        chosen = c;
        pathPoints = pathFound;
        this.targetKey = c.key;
        this.targetKind = c.kind;
        this.targetX = c.x;
        this.targetZ = c.z;
        this.path = pathFound;
        this.pathIdx = 0;
        this.pathRefreshAt = frame + (c.dynamic ? 5 : 42);
        break;
      }
    }

    // 视野内没有可行动目标：在更宽范围内找最近可吃物探索，仍没有则轮换巡逻点。
    if (!chosen) {
      let bestExplore: { def: EntityDef; st: NetEntityState; d: number } | null = null;
      for (let i = 0; i < nEnt; i++) {
        const def = defs[i];
        const st = states[i];
        if (!st.active || def.kind === 'gold') continue;
        if (def.size > self.r * EAT_RATIO + EPS) continue;
        const d = Math.hypot(st.x - self.x, st.z - self.z);
        if (d > 32) continue;
        if (frame < (this.ignoreUntil.get(`e:${def.id}`) ?? -1)) continue;
        if (!bestExplore || d < bestExplore.d) bestExplore = { def, st, d };
      }
      if (bestExplore) {
        const key = `e:${bestExplore.def.id}`;
        const pathFound = this.nav.findPath(self.x, self.z, bestExplore.st.x, bestExplore.st.z, self.r);
        if (pathFound) {
          chosen = { key, kind: 'entity', x: bestExplore.st.x, z: bestExplore.st.z, value: 0, dynamic: !!bestExplore.def.routeId };
          this.targetKey = key;
          this.targetKind = 'entity';
          this.targetX = bestExplore.st.x;
          this.targetZ = bestExplore.st.z;
          this.path = pathFound;
          this.pathIdx = 0;
          this.pathRefreshAt = frame + (chosen.dynamic ? 5 : 42);
        } else {
          this.ignoreUntil.set(key, frame + 60);
        }
      }
      if (!chosen) {
        const b = this.nav.bounds;
        const pts: Waypoint[] = [
          ...this.layout.initialSpawns.map((p) => ({ x: p.x, z: p.z })),
          { x: (b.minX + b.maxX) / 2, z: (b.minZ + b.maxZ) / 2 },
          { x: b.minX + (b.maxX - b.minX) * 0.25, z: b.minZ + (b.maxZ - b.minZ) * 0.3 },
          { x: b.minX + (b.maxX - b.minX) * 0.75, z: b.minZ + (b.maxZ - b.minZ) * 0.7 },
        ];
        for (let tries = 0; tries < 4 && !chosen; tries++) {
          const idx = (strHash(this.seedKey + ':' + px.id) + this.wanderCount) % pts.length;
          this.wanderCount += 1;
          const p = pts[idx];
          const key = `w:${idx}:${this.wanderCount}`;
          const pathFound = this.nav.findPath(self.x, self.z, p.x, p.z, self.r);
          if (!pathFound) continue;
          chosen = { key, kind: 'wander', x: p.x, z: p.z, value: 0, dynamic: false };
          this.targetKey = key;
          this.targetKind = 'wander';
          this.targetX = p.x;
          this.targetZ = p.z;
          this.path = pathFound;
          this.pathIdx = 0;
          this.pathRefreshAt = frame + 42;
        }
      }
    }

    if (!chosen || !this.path || this.path.length === 0) {
      this.dirX = 0;
      this.dirZ = 0;
      this.mode = 'idle';
      return;
    }

    // 推进路径点并输出朝当前路径点的单位方向。
    let wp = this.path[Math.min(this.pathIdx, this.path.length - 1)];
    let d = Math.hypot(wp.x - self.x, wp.z - self.z);
    const atLast = this.pathIdx >= this.path.length - 1;
    const reach = atLast ? (chosen.kind === 'preview' ? 0.9 : 0.75) : 1.2;
    while (this.pathIdx < this.path.length - 1 && d < reach) {
      this.pathIdx += 1;
      wp = this.path[this.pathIdx];
      d = Math.hypot(wp.x - self.x, wp.z - self.z);
    }
    const finalPoint = this.pathIdx >= this.path.length - 1;
    if (finalPoint && d < (chosen.kind === 'preview' ? 0.8 : 0.35)) {
      this.dirX = 0;
      this.dirZ = 0;
      this.mode = chosen.kind === 'preview' ? 'waitGold' : 'idle';
      return;
    }
    if (d < 1e-6) {
      this.dirX = 0;
      this.dirZ = 0;
      this.mode = 'idle';
      return;
    }
    this.dirX = (wp.x - self.x) / d;
    this.dirZ = (wp.z - self.z) / d;
    this.mode = 'seek';
  }

  private fleeDirection(
    self: NetHoleState,
    threats: Array<{ hole: NetHoleState; d: number }>,
  ): { x: number; z: number } {
    const nav = this.nav;
    const primary = threats[0];
    let ax = self.x - primary.hole.x;
    let az = self.z - primary.hole.z;
    const al = Math.hypot(ax, az);
    if (al < 1e-6) {
      const ang = hash01(`${this.persona.id}:${self.id}`) * Math.PI * 2;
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
      const free = nav.rayFree(self.x, self.z, dx, dz, 3.0, self.r);
      const freeFactor = Math.min(1, free / 2.8);
      let minGain = Infinity;
      for (const t of threats) {
        const dOld = Math.max(0.05, t.d);
        const nx = self.x + dx * 2.2;
        const nz = self.z + dz * 2.2;
        const dNew = Math.hypot(nx - t.hole.x, nz - t.hole.z);
        minGain = Math.min(minGain, (dNew - dOld) / 2.2);
      }
      let score = 0.95 * freeFactor + 0.55 * minGain + 0.2 * Math.cos(delta);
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
    const cur = Math.hypot(this.dirX, this.dirZ) > 1e-6 ? Math.atan2(this.dirZ, this.dirX) : hash01(`${this.persona.id}:${this.detourCount}`) * Math.PI * 2;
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
// 布局分析（只读 RoundLayout）
// ---------------------------------------------------------------------------

export interface SpawnStat {
  index: number;
  x: number;
  z: number;
  edible4: number;
  edible8: number;
  score4: number;
  score8: number;
  nearestEdible: number | null;
  clearance: number;
}

export interface LayoutLog {
  seed: number;
  version: string;
  mapVersion: number | null;
  fingerprint: string;
  nonGoldFingerprint: string;
  entityFingerprint: string;
  pickupFingerprint: string;
  spawnFingerprint: string;
  respawnFingerprint: string;
  goldFingerprint: string;
  counts: Record<string, number>;
  buildings: number;
  smalls: number;
  staticSmallProps: number;
  pickups: number;
  spawnStats: SpawnStat[];
  goldSpawns: Array<{ id: string; x: number; z: number }>;
  goldMinDist: number;
  goldPairDists: number[];
  issues: string[];
}

export function analyzeLayout(seed: number, layout: RoundLayout, initialStates: NetEntityState[]): LayoutLog {
  const counts: Record<string, number> = {};
  for (const d of layout.entities) counts[d.kind] = (counts[d.kind] ?? 0) + 1;
  const buildings = layout.entities.filter((d) => BUILDING_KINDS.has(d.kind)).length;
  const smalls = layout.entities.filter((d) => SMALL_KINDS.has(d.kind)).length;
  const staticSmallProps = layout.entities.filter((d) => SMALL_KINDS.has(d.kind) && !d.routeId && d.kind !== 'ped').length;
  const issues: string[] = [];

  const goldDefs = layout.entities.filter((d) => d.kind === 'gold');
  if (goldDefs.length !== 3) issues.push(`金箱实体数=${goldDefs.length}（期望 3）`);
  if (layout.goldSpawns.length !== 3) issues.push(`goldSpawns 数=${layout.goldSpawns.length}（期望 3）`);
  for (const g of goldDefs) {
    if (g.score !== GOLD_CRATE_SCORE) issues.push(`金箱 ${g.id} 分值=${g.score}（期望 ${GOLD_CRATE_SCORE}）`);
  }
  for (const gs of layout.goldSpawns) {
    const d = goldDefs.find((x) => x.id === gs.id);
    if (!d) issues.push(`goldSpawns ${gs.id} 缺少对应实体定义`);
    else if (Math.abs(d.x - gs.x) > 1e-6 || Math.abs(d.z - gs.z) > 1e-6) {
      issues.push(`金箱 ${gs.id} 实体位置与 goldSpawns 不一致`);
    }
  }
  if ((counts.cargo ?? 0) > 0 || (counts.drop ?? 0) > 0) {
    issues.push(`联机布局包含单机后期事件实体（cargo=${counts.cargo ?? 0}, drop=${counts.drop ?? 0}）`);
  }
  const ids = new Set<string>();
  for (const d of layout.entities) {
    if (ids.has(d.id)) issues.push(`重复实体 ID ${d.id}`);
    ids.add(d.id);
    if (!Number.isFinite(d.x) || !Number.isFinite(d.z) || !Number.isFinite(d.size) || !Number.isFinite(d.solidR)) {
      issues.push(`实体 ${d.id} 存在非有限数值`);
    }
  }
  const spawns = layout.initialSpawns;
  if (spawns.length < MAX_MATCH_SEATS) {
    issues.push(`initialSpawns 仅 ${spawns.length} 个，8 席会循环复用出生点`);
  }

  // 出生可吃资源严格按真实 Match 初始时刻（tick=-1）的 entities[id] 坐标、active 与初始半径可吃阈值统计；
  // 路线行人/车辆此时位于路线起点，绝不能用 EntityDef.x/z（路线实体为 0,0 占位）冒充实际位置。
  const stateById = new Map<string, NetEntityState>();
  for (const st of initialStates) stateById.set(st.id, st);
  const staticSolids = layout.entities
    .filter((d) => d.solidR > 0 && d.kind !== 'gold' && !d.routeId && d.size > NET_START_RADIUS * EAT_RATIO + EPS)
    .map((d) => {
      const st = stateById.get(d.id);
      if (!st) issues.push(`初始 Match 状态缺少实体 ${d.id}`);
      return { x: st ? st.x : d.x, z: st ? st.z : d.z, solidR: d.solidR, active: st ? st.active : false };
    })
    .filter((o) => o.active);
  const edibleDefs: Array<{ x: number; z: number; score: number; size: number; id: string; route: boolean }> = [];
  for (const d of layout.entities) {
    const st = stateById.get(d.id);
    if (!st) {
      issues.push(`初始 Match 状态缺少实体 ${d.id}`);
      continue;
    }
    if (!st.active) continue;
    if (d.kind === 'gold') continue;
    if (d.size > NET_START_RADIUS * EAT_RATIO + EPS) continue;
    edibleDefs.push({ x: st.x, z: st.z, score: d.score, size: d.size, id: d.id, route: !!d.routeId });
  }
  const spawnStats: SpawnStat[] = spawns.map((sp, i) => {
    let edible4 = 0;
    let edible8 = 0;
    let score4 = 0;
    let score8 = 0;
    let nearestEdible: number | null = null;
    for (const d of edibleDefs) {
      const dist = Math.hypot(d.x - sp.x, d.z - sp.z);
      if (nearestEdible === null || dist < nearestEdible) nearestEdible = dist;
      if (dist <= 4 + EPS) {
        edible4 += 1;
        score4 += d.score;
      }
      if (dist <= 8 + EPS) {
        edible8 += 1;
        score8 += d.score;
      }
    }
    let clearance = Infinity;
    for (const o of staticSolids) {
      const dist = Math.hypot(o.x - sp.x, o.z - sp.z) - (o.solidR + NET_START_RADIUS * 0.38);
      if (dist < clearance) clearance = dist;
    }
    if (!Number.isFinite(clearance)) clearance = 999;
    if (clearance < 0) issues.push(`出生点 #${i + 1} 与不可吞障碍重叠（余量 ${fmt(clearance, 2)}）`);
    if (edible8 === 0) issues.push(`出生点 #${i + 1} 8 格内无可吃目标`);
    if (sp.x < layout.bounds.minX || sp.x > layout.bounds.maxX || sp.z < layout.bounds.minZ || sp.z > layout.bounds.maxZ) {
      issues.push(`出生点 #${i + 1} 越界`);
    }
    return { index: i, x: r3(sp.x), z: r3(sp.z), edible4, edible8, score4, score8, nearestEdible, clearance: r3(clearance) };
  });

  const goldSpawns = layout.goldSpawns.map((g) => ({ id: g.id, x: r3(g.x), z: r3(g.z) }));
  const goldPairDists: number[] = [];
  for (let i = 0; i < goldSpawns.length; i++) {
    for (let j = i + 1; j < goldSpawns.length; j++) {
      goldPairDists.push(Math.hypot(goldSpawns[i].x - goldSpawns[j].x, goldSpawns[i].z - goldSpawns[j].z));
    }
  }
  const goldMinDist = goldPairDists.length ? Math.min(...goldPairDists) : 0;
  if (goldMinDist < 12) issues.push(`金箱最近间距 ${fmt(goldMinDist, 1)} < 12，需复核“相距较远”`);

  const nonGoldEntities = layout.entities
    .filter((d) => d.kind !== 'gold')
    .map((d) => [
      d.id, d.kind, d.variant, r3(d.x), r3(d.z), r3(d.size), d.score, r3(d.solidR),
      d.w != null ? r3(d.w) : null, d.d != null ? r3(d.d) : null,
      d.routeId ?? null, d.startDist != null ? r3(d.startDist) : null, d.speed != null ? r3(d.speed) : null,
    ])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const goldEntities = layout.entities
    .filter((d) => d.kind === 'gold')
    .map((d) => [d.id, r3(d.x), r3(d.z), d.score])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const pickups = layout.pickups
    .map((p) => [p.id, p.type, r3(p.x), r3(p.z)])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const routes = layout.routes
    .map((r) => [r.id, r.closed, r.wrap, r.points.map((p) => [r3(p[0]), r3(p[1])])])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const spawnsFp = layout.initialSpawns.map((s) => [s.id, r3(s.x), r3(s.z)]);
  const respawnFp = layout.respawnPoints.map((s) => [s.id, r3(s.x), r3(s.z)]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const bounds = [r3(layout.bounds.minX), r3(layout.bounds.maxX), r3(layout.bounds.minZ), r3(layout.bounds.maxZ)];

  const entityFingerprint = sha12(nonGoldEntities);
  const pickupFingerprint = sha12(pickups);
  const spawnFingerprint = sha12(spawnsFp);
  const respawnFingerprint = sha12(respawnFp);
  const goldFingerprint = sha12([goldEntities, goldSpawns]);
  const nonGoldFingerprint = sha12({ bounds, nonGoldEntities, pickups, routes, spawnsFp, respawnFp });
  const fingerprint = sha12({ nonGoldFingerprint, goldFingerprint });

  const layoutExtra = layout as RoundLayout & { mapVersion?: number };
  return {
    seed,
    version: layout.version,
    mapVersion: typeof layoutExtra.mapVersion === 'number' ? layoutExtra.mapVersion : null,
    fingerprint,
    nonGoldFingerprint,
    entityFingerprint,
    pickupFingerprint,
    spawnFingerprint,
    respawnFingerprint,
    goldFingerprint,
    counts,
    buildings,
    smalls,
    staticSmallProps,
    pickups: layout.pickups.length,
    spawnStats,
    goldSpawns,
    goldMinDist: r3(goldMinDist),
    goldPairDists: goldPairDists.map((d) => r3(d)),
    issues,
  };
}

// ---------------------------------------------------------------------------
// 单场运行与数据采集
// ---------------------------------------------------------------------------

export interface SeatRunResult {
  seat: number;
  playerId: string;
  participantId: string;
  name: string;
  role: Role;
  personaId: string | null;
  spawn: { x: number; z: number };
  spawnEdible4: number;
  spawnEdible8: number;
  spawnScore8: number;
  spawnNearestEdible: number | null;
  score10: number;
  r10: number;
  score30: number;
  r30: number;
  level30: number;
  firstBuildingFrame: number | null;
  firstBuildingSec: number | null;
  firstBuildingId: string | null;
  firstBuildingKind: string | null;
  maxLevelFrame: number | null;
  maxLevelSec: number | null;
  deaths: number;
  rapidRedeaths: number;
  eats: number;
  smallEaten: number;
  buildingsEaten: number;
  buildingsEatenLast30: number;
  goldCrates: number;
  finalRank: number;
  finalScore: number;
  finalR: number;
  finalLevel: number;
  champion: boolean;
  score85: number;
  rank85: number;
  score90: number;
  rank90: number;
  score120: number;
  rank120: number;
  goldScore: number;
  goldShare: number;
  adjustedScore: number;
  adjustedRank: number;
  adjustedChampion: boolean;
  rankChangedByAdjust: boolean;
  decisions: number;
  nonzeroInputFrames: number;
  maxSlowSec: number;
  slowSpells1s: number;
}

export interface GoldCrateRun {
  id: string;
  index: number;
  x: number;
  z: number;
  taken: boolean;
  frame: number | null;
  delayFrames: number | null;
  winnerParticipantId: string | null;
  winnerSeat: number | null;
  winnerRole: Role | null;
  winnerRankBefore: number | null;
  winnerScoreBefore: number | null;
  gapToLeaderBefore: number | null;
  winnerFinalRank: number | null;
  winnerIsFinalChampion: boolean | null;
  points: number | null;
  multiplier: number | null;
}

export interface RunResult {
  id: string;
  seed: number;
  category: CategoryId;
  rotation: number;
  seatsTotal: number;
  scriptSeats: number;
  aiSeats: number;
  durationFrames: number;
  seats: SeatRunResult[];
  goldCrates: GoldCrateRun[];
  initialBuildings: number;
  buildingsAt90: number;
  buildingsEatenLast30: number;
  buildingsEnd: number;
  buildingsEatenTotal: number;
  /** 最初一批建筑（初始 ID 集合）被至少吞过一次的去重数；建筑再生也不重复计数。 */
  initialBuildingsEatenDistinct: number;
  /** 最后 30 秒内被吞过的最初建筑去重数。 */
  initialBuildingsEatenLast30Distinct: number;
  smallInitial: number;
  smallEatenTotal: number;
  scores85: number[];
  scores90: number[];
  scores120: number[];
  top1Gap85: number;
  top1Gap90: number;
  top1Gap120: number;
  top1BottomGap85: number;
  top1BottomGap90: number;
  top1BottomGap120: number;
  rankChanges85to90: number;
  rankChanges90to120: number;
  rankChanges85to120: number;
  finalChampionCount: number;
  finalChampionRank1At85: boolean;
  finalChampionRank1At90: boolean;
  holeEats: number;
  killMatrix: { scriptKillsScript: number; scriptKillsAi: number; aiKillsScript: number; aiKillsAi: number };
  totalDeaths: number;
  rapidRedeaths: number;
  maxDeathsOneSeat: number;
  goldTakenCount: number;
  uniqueGoldWinners: number;
  allThreeSameWinner: boolean;
  allThreeSameWinnerAndLeader: boolean;
  cratesToRank1Before: number;
  cratesToFinalChampion: number;
  cratesWithin2s: number;
  cratesWithin5s: number;
  cratesWithin10s: number;
  goldTotalScore: number;
  totalScoreAll: number;
  goldShareAll: number;
  seatsWithGold: number;
  adjustedChampionChanged: boolean;
  adjustedRankChanges: number;
  ruleViolations: string[];
  goldPreviewEvents: number;
  goldSpawnEvents: number;
  /** 仅 2 席（2H）房间统计：区分“都满级互吞不了”与“根本没碰面”。 */
  pairMetrics: PairMetrics | null;
}

export interface PairMetrics {
  framesBothAlive: number;
  /** 帧初双方存活且半径差满足 HOLE_EAT_RATIO 的帧数。 */
  framesRadiusCanEat: number;
  /** 半径满足且双方均不在保护期。 */
  framesCanEatUnprotected: number;
  /** 半径满足、无保护且帧初中心距 ≤ 较大洞半径（进入即可吞距离）。 */
  framesInEatRange: number;
  /** 帧初双方均存活且均已达最高级（同为最大半径，半径比 1.0）。 */
  framesBothMaxLevel: number;
  framesWithin8: number;
  framesWithin6: number;
  framesWithin4: number;
  /** 中心距 ≤8 的相遇事件数（相隔 >20 帧视为新一次相遇）。 */
  encounterEpisodes: number;
  minCenterDist: number | null;
  maxRadiusDiff: number;
  meanRadiusDiff: number;
}

export interface RunMeta {
  layoutTsSha256: string;
  matchTsSha256: string;
  mapgenTsSha256: string;
  constantsTsSha256: string;
  protocolTsSha256: string;
  /** 可选：服务端平衡参数文件，存在时纳入源码指纹。 */
  balanceTsSha256: string | null;
  /** 仅当显式 --baseline 时为 true，报告顶部与正文才标记为旧快照基线。 */
  baseline: boolean;
}

export interface RunOptions {
  layout: RoundLayout;
  layoutLog: LayoutLog;
  nav: LayoutNav;
  MatchCtor: typeof Match;
  category: CategoryDef;
  seed: number;
  rotation: number;
}

export function runMatch(opts: RunOptions): RunResult {
  const { layout, layoutLog, nav, MatchCtor, category, seed, rotation } = opts;
  const roster = buildRoster(category);
  const slots = category.slots;
  const runId = `${category.id}-s${seed}-r${rotation}`;
  const seatConfigs: MatchSeatConfig[] = [];
  const participants: Participant[] = [];
  for (let i = 0; i < slots; i++) {
    const p = roster[(i + rotation) % slots];
    const c = PLAYER_COLORS[i % PLAYER_COLORS.length];
    participants.push(p);
    seatConfigs.push({
      playerId: p.id,
      name: p.name,
      isHuman: p.role === 'script',
      colorId: c.id,
      colorA: c.colorA,
      colorB: c.colorB,
      colorC: c.colorC,
      ...(p.ai ? { ai: { ...p.ai } } : {}),
    });
  }
  const match = new MatchCtor({
    roomId: 'mp-balance',
    matchId: runId,
    seed,
    layout,
    seats: seatConfigs,
  });

  const violations: string[] = [];
  const violationsSeen = new Set<string>();
  const addViolation = (msg: string) => {
    if (!violationsSeen.has(msg)) {
      violationsSeen.add(msg);
      violations.push(msg);
    }
  };

  const spawns = layout.initialSpawns;
  const seatResults: SeatRunResult[] = participants.map((p, seat) => {
    const spawn = spawns.length > 0 ? spawns[seat % spawns.length] : { x: 0, z: 0 };
    const spStat = layoutLog.spawnStats[seat % Math.max(1, layoutLog.spawnStats.length)];
    return {
      seat,
      playerId: p.id,
      participantId: p.id,
      name: p.name,
      role: p.role,
      personaId: p.persona ? p.persona.id : null,
      spawn: { x: r3(spawn.x), z: r3(spawn.z) },
      spawnEdible4: spStat?.edible4 ?? 0,
      spawnEdible8: spStat?.edible8 ?? 0,
      spawnScore8: spStat?.score8 ?? 0,
      spawnNearestEdible: spStat?.nearestEdible ?? null,
      score10: 0, r10: NET_START_RADIUS, score30: 0, r30: NET_START_RADIUS, level30: 0,
      firstBuildingFrame: null, firstBuildingSec: null, firstBuildingId: null, firstBuildingKind: null,
      maxLevelFrame: null, maxLevelSec: null,
      deaths: 0, rapidRedeaths: 0,
      eats: 0, smallEaten: 0, buildingsEaten: 0, buildingsEatenLast30: 0, goldCrates: 0,
      finalRank: 0, finalScore: 0, finalR: 0, finalLevel: 0, champion: false,
      score85: 0, rank85: 0, score90: 0, rank90: 0, score120: 0, rank120: 0,
      goldScore: 0, goldShare: 0, adjustedScore: 0, adjustedRank: 0, adjustedChampion: false, rankChangedByAdjust: false,
      decisions: 0, nonzeroInputFrames: 0, maxSlowSec: 0, slowSpells1s: 0,
    };
  });
  const seatByPlayer = new Map<string, SeatRunResult>();
  for (const s of seatResults) seatByPlayer.set(s.playerId, s);

  const goldCrates: GoldCrateRun[] = layout.goldSpawns.map((g, i) => ({
    id: g.id,
    index: i,
    x: r3(g.x),
    z: r3(g.z),
    taken: false,
    frame: null,
    delayFrames: null,
    winnerParticipantId: null,
    winnerSeat: null,
    winnerRole: null,
    winnerRankBefore: null,
    winnerScoreBefore: null,
    gapToLeaderBefore: null,
    winnerFinalRank: null,
    winnerIsFinalChampion: null,
    points: null,
    multiplier: null,
  }));
  const crateById = new Map<string, GoldCrateRun>();
  for (const c of goldCrates) crateById.set(c.id, c);

  const bots = new Map<number, ScriptBot>();
  for (const p of participants) {
    if (p.role === 'script' && p.persona) {
      const seat = participants.indexOf(p);
      bots.set(seat, new ScriptBot(p.persona, nav, `${seed}:${seat}`));
    }
  }

  const slowFrames = new Array<number>(slots).fill(0);
  const nonzeroIntent = new Array<boolean>(slots).fill(false);
  const lastDeathFrame = new Map<string, number | null>();
  const lastDeathR = new Map<string, number>();
  const prevDeathBySeat = new Array<number | null>(slots).fill(null);

  const initialBuildingIds = new Set(layout.entities.filter((d) => BUILDING_KINDS.has(d.kind)).map((d) => d.id));
  const eatenInitialBuildings = new Set<string>();
  const eatenInitialBuildingsLast30 = new Set<string>();
  const initialBuildings = layoutLog.buildings;
  const initialSmalls = layout.entities.filter((d) => SMALL_KINDS.has(d.kind) && !d.routeId).length;
  let eatenBuildings = 0;
  let eatenSmall = 0;
  let buildingsAt90 = initialBuildings;
  let buildingsEatenLast30 = 0;
  const countActiveBuildings = (): number => {
    const states = match.getEntityStates();
    let active = 0;
    const n = Math.min(layout.entities.length, states.length);
    for (let i = 0; i < n; i++) {
      if (BUILDING_KINDS.has(layout.entities[i].kind) && states[i].active) active += 1;
    }
    return active;
  };
  let previewEvents = 0;
  let spawnEvents = 0;
  const killMatrix = { scriptKillsScript: 0, scriptKillsAi: 0, aiKillsScript: 0, aiKillsAi: 0 };
  let holeEats = 0;
  let totalDeaths = 0;
  let rapidRedeathsTotal = 0;
  let scores85: number[] = new Array(slots).fill(0);
  let scores90: number[] = new Array(slots).fill(0);
  let scores120: number[] = new Array(slots).fill(0);
  let finalResult: MatchResult | null = null;
  const pairCounters = slots === 2
    ? {
        framesBothAlive: 0,
        framesRadiusCanEat: 0,
        framesCanEatUnprotected: 0,
        framesInEatRange: 0,
        framesBothMaxLevel: 0,
        framesWithin8: 0,
        framesWithin6: 0,
        framesWithin4: 0,
        encounterEpisodes: 0,
        minCenterDist: Infinity,
        maxRadiusDiff: 0,
        sumRadiusDiff: 0,
      }
    : null;
  let lastCloseFrame = -10000;

  for (let frame = 0; frame <= LAST_FRAME; frame++) {
    const holesBefore = match.getHoles();
    const entityStates = match.getEntityStates();
    const pickupStates = match.getPickupStates();
    const scoresBefore = holesBefore.map((h) => h.score);

    if (pairCounters && holesBefore[0] && holesBefore[1]) {
      const a = holesBefore[0];
      const b = holesBefore[1];
      if (a.alive && b.alive) {
        pairCounters.framesBothAlive += 1;
        const d = Math.hypot(a.x - b.x, a.z - b.z);
        if (d < pairCounters.minCenterDist) pairCounters.minCenterDist = d;
        const diff = Math.abs(a.r - b.r);
        pairCounters.sumRadiusDiff += diff;
        if (diff > pairCounters.maxRadiusDiff) pairCounters.maxRadiusDiff = diff;
        const aCan = a.r + 1e-9 >= b.r * HOLE_EAT_RATIO;
        const bCan = b.r + 1e-9 >= a.r * HOLE_EAT_RATIO;
        if (aCan || bCan) {
          pairCounters.framesRadiusCanEat += 1;
          const unprotected = !(frame < a.shieldUntil) && !(frame < b.shieldUntil);
          if (unprotected) {
            pairCounters.framesCanEatUnprotected += 1;
            const eater = aCan && (!bCan || a.r >= b.r) ? a : b;
            if (d <= eater.r + 1e-9) pairCounters.framesInEatRange += 1;
          }
        }
        if (a.level >= MAX_LEVEL && b.level >= MAX_LEVEL) pairCounters.framesBothMaxLevel += 1;
        if (d <= 8 + EPS) {
          pairCounters.framesWithin8 += 1;
          if (frame - lastCloseFrame > 20) pairCounters.encounterEpisodes += 1;
          lastCloseFrame = frame;
        }
        if (d <= 6 + EPS) pairCounters.framesWithin6 += 1;
        if (d <= 4 + EPS) pairCounters.framesWithin4 += 1;
      }
    }

    const inputs: Record<string, { moveX: number; moveZ: number }> = {};
    for (let seat = 0; seat < slots; seat++) {
      nonzeroIntent[seat] = false;
      const p = participants[seat];
      const bot = bots.get(seat);
      if (!bot) continue;
      const self = holesBefore[seat];
      if (!self.alive) {
        bot.resetForDeath();
        continue;
      }
      bot.observePosition(frame, self);
      if (frame >= bot.nextThink) {
        bot.decide(frame, { self, holes: holesBefore, entityStates, pickupStates });
      }
      let dx = bot.dirX;
      let dz = bot.dirZ;
      const mag = Math.hypot(dx, dz);
      if (!Number.isFinite(mag)) {
        dx = 0;
        dz = 0;
      } else if (mag > 1e-6) {
        dx /= mag;
        dz /= mag;
        if (Math.abs(Math.hypot(dx, dz) - 1) > 1e-6) addViolation('脚本输入方向未归一化');
      } else {
        dx = 0;
        dz = 0;
      }
      if (dx !== 0 || dz !== 0) nonzeroIntent[seat] = true;
      inputs[p.id] = { moveX: dx, moveZ: dz };
    }

    const step = match.stepFrame(frame, inputs);

    for (const ev of step.events) {
      if (ev.type === 'goldPreview') {
        if (frame !== GOLD_PREVIEW_FRAME) addViolation(`金箱预告帧=${frame}（期望 ${GOLD_PREVIEW_FRAME}）`);
        if (ev.crates.length !== 3) addViolation(`金箱预告数量=${ev.crates.length}`);
        previewEvents += 1;
      } else if (ev.type === 'goldSpawn') {
        if (frame !== GOLD_SPAWN_FRAME) addViolation(`金箱落地帧=${frame}（期望 ${GOLD_SPAWN_FRAME}）`);
        if (ev.crates.length !== 3) addViolation(`金箱落地数量=${ev.crates.length}`);
        spawnEvents += 1;
      } else if (ev.type === 'eat') {
        const st = seatByPlayer.get(ev.holeId);
        if (!st) continue;
        if (ev.kind === 'gold') {
          const crate = crateById.get(ev.entityId);
          if (!crate) {
            addViolation(`金箱事件未知 entityId=${ev.entityId}`);
          } else {
            if (crate.taken) addViolation(`金箱 ${crate.id} 被结算多次`);
            const winnerSeat = st.seat;
            const scoreBefore = scoresBefore[winnerSeat];
            const rankBefore = 1 + scoresBefore.filter((s) => s > scoreBefore).length;
            const leaderBefore = Math.max(...scoresBefore);
            crate.taken = true;
            crate.frame = frame;
            crate.delayFrames = frame - GOLD_SPAWN_FRAME;
            crate.winnerParticipantId = st.participantId;
            crate.winnerSeat = winnerSeat;
            crate.winnerRole = st.role;
            crate.winnerRankBefore = rankBefore;
            crate.winnerScoreBefore = scoreBefore;
            crate.gapToLeaderBefore = leaderBefore - scoreBefore;
            crate.points = ev.points;
            crate.multiplier = ev.multiplier;
          }
          if (ev.points !== GOLD_CRATE_SCORE) addViolation(`金箱奖励分=${ev.points}（期望 ${GOLD_CRATE_SCORE}）`);
          if (ev.multiplier !== 1) addViolation(`金箱倍率=${ev.multiplier}（期望 1）`);
          st.goldCrates += 1;
        } else {
          st.eats += 1;
          if (BUILDING_KINDS.has(ev.kind)) {
            st.buildingsEaten += 1;
            eatenBuildings += 1;
            if (initialBuildingIds.has(ev.entityId)) {
              eatenInitialBuildings.add(ev.entityId);
              if (frame >= LAST_30_START_FRAME) eatenInitialBuildingsLast30.add(ev.entityId);
            }
            if (frame >= LAST_30_START_FRAME) {
              buildingsEatenLast30 += 1;
              st.buildingsEatenLast30 += 1;
            }
            if (st.firstBuildingFrame === null) {
              st.firstBuildingFrame = frame;
              st.firstBuildingSec = (frame + 1) * TICK_SEC;
              st.firstBuildingId = ev.entityId;
              st.firstBuildingKind = ev.kind;
            }
          } else {
            st.smallEaten += 1;
            eatenSmall += 1;
          }
        }
      } else if (ev.type === 'pickup') {
        const def = layout.pickups.find((p) => p.id === ev.pickupId);
        const expectType = def?.type;
        if (expectType && expectType !== ev.pickupType) addViolation(`道具 ${ev.pickupId} 类型不符`);
      } else if (ev.type === 'levelUp') {
        const st = seatByPlayer.get(ev.holeId);
        if (st && ev.level >= MAX_LEVEL && st.maxLevelFrame === null) {
          st.maxLevelFrame = frame;
          st.maxLevelSec = (frame + 1) * TICK_SEC;
        }
      } else if (ev.type === 'holeEat') {
        const eater = seatByPlayer.get(ev.eaterId);
        const victim = seatByPlayer.get(ev.victimId);
        holeEats += 1;
        if (ev.points !== OPPONENT_EAT_SCORE) addViolation(`互吞奖励分=${ev.points}（期望 ${OPPONENT_EAT_SCORE}）`);
        if (ev.multiplier !== 1 || ev.combo !== 0) addViolation('互吞奖励受倍率/连击影响');
        if (eater && victim) {
          if (eater.role === 'script' && victim.role === 'script') killMatrix.scriptKillsScript += 1;
          else if (eater.role === 'script' && victim.role === 'ai') killMatrix.scriptKillsAi += 1;
          else if (eater.role === 'ai' && victim.role === 'script') killMatrix.aiKillsScript += 1;
          else killMatrix.aiKillsAi += 1;
        }
      } else if (ev.type === 'playerDeath') {
        const victim = seatByPlayer.get(ev.holeId);
        totalDeaths += 1;
        if (ev.penalty !== 0) addViolation(`被吞扣分=${ev.penalty}（设计为不扣分）`);
        if (victim) {
          victim.deaths += 1;
          const prev = prevDeathBySeat[victim.seat];
          if (prev !== null && frame - prev <= 200) {
            victim.rapidRedeaths += 1;
            rapidRedeathsTotal += 1;
          }
          prevDeathBySeat[victim.seat] = frame;
          lastDeathFrame.set(victim.playerId, frame);
          lastDeathR.set(victim.playerId, holesBefore[victim.seat].r);
        }
      } else if (ev.type === 'holeRespawn') {
        const st = seatByPlayer.get(ev.holeId);
        const deathFrame = lastDeathFrame.get(ev.holeId);
        if (deathFrame !== undefined && deathFrame !== null) {
          if (frame - deathFrame !== RESPAWN_DELAY_FRAMES) {
            addViolation(`复活延迟=${frame - deathFrame} 帧（期望 ${RESPAWN_DELAY_FRAMES}）`);
          }
          if (ev.shieldUntil - frame !== PROTECT_FRAMES) {
            addViolation(`复活保护=${ev.shieldUntil - frame} 帧（期望 ${PROTECT_FRAMES}）`);
          }
          const dr = lastDeathR.get(ev.holeId) ?? NET_START_RADIUS;
          const expectR = Math.min(MAX_RADIUS, Math.max(NET_START_RADIUS, dr * RESPAWN_RADIUS_FACTOR));
          if (Math.abs(ev.r - expectR) > 0.02) {
            addViolation(`复活半径=${fmt(ev.r, 3)}（期望≈${fmt(expectR, 3)}）`);
          }
          lastDeathFrame.set(ev.holeId, null);
        }
        void st;
      }
    }

    // 结算后状态（只读）。
    const seatsAfter = match.seats;
    if (frame === 199) {
      for (const st of seatResults) {
        st.score10 = seatsAfter[st.seat].score;
        st.r10 = seatsAfter[st.seat].r;
      }
    } else if (frame === 599) {
      for (const st of seatResults) {
        st.score30 = seatsAfter[st.seat].score;
        st.r30 = seatsAfter[st.seat].r;
        st.level30 = seatsAfter[st.seat].level;
      }
    } else if (frame === 1699) {
      scores85 = seatsAfter.map((s) => s.score);
      const ranks = compRanks(scores85);
      for (const st of seatResults) {
        st.score85 = scores85[st.seat];
        st.rank85 = ranks[st.seat];
      }
    } else if (frame === 1799) {
      buildingsAt90 = countActiveBuildings();
      scores90 = seatsAfter.map((s) => s.score);
      const ranks = compRanks(scores90);
      for (const st of seatResults) {
        st.score90 = scores90[st.seat];
        st.rank90 = ranks[st.seat];
      }
    }

    // 脚本诊断：只在有移动意图且存活时统计“实际位移过小”的卡滞。
    for (let seat = 0; seat < slots; seat++) {
      const bot = bots.get(seat);
      if (!bot) continue;
      const st = seatResults[seat];
      if (nonzeroIntent[seat]) st.nonzeroInputFrames += 1;
      if (nonzeroIntent[seat] && holesBefore[seat].alive && seatsAfter[seat].alive) {
        const moved = Math.hypot(seatsAfter[seat].x - holesBefore[seat].x, seatsAfter[seat].z - holesBefore[seat].z);
        if (moved < 0.05) {
          slowFrames[seat] += 1;
          if (slowFrames[seat] === 20) st.slowSpells1s += 1;
        } else {
          slowFrames[seat] = 0;
        }
        if (slowFrames[seat] / TICK_RATE > st.maxSlowSec) st.maxSlowSec = slowFrames[seat] / TICK_RATE;
      } else {
        slowFrames[seat] = 0;
      }
    }

    if (step.ended) {
      finalResult = step.result;
      break;
    }
  }

  for (const [seat, bot] of bots) seatResults[seat].decisions = bot.decisions;
  const buildingsEnd = countActiveBuildings();

  if (!finalResult) {
    throw new Error(`run ${runId} 未在 ${LAST_FRAME} 帧结束`);
  }
  const result = finalResult;
  if (result.endedAtTick !== LAST_FRAME) addViolation(`endedAtTick=${result.endedAtTick}（期望 ${LAST_FRAME}）`);
  if (result.durationFrames !== LAST_FRAME + 1) addViolation(`durationFrames=${result.durationFrames}`);
  const rankByPlayer = new Map<string, (typeof result.ranking)[number]>();
  for (const e of result.ranking) rankByPlayer.set(e.playerId, e);
  scores120 = seatResults.map((st) => rankByPlayer.get(st.playerId)?.score ?? 0);
  const finalChamps = result.ranking.filter((e) => e.champion).map((e) => e.playerId);
  const maxFinal = Math.max(...scores120);
  for (const e of result.ranking) {
    if (e.champion !== (e.score === maxFinal)) addViolation(`冠军标记不符 ${e.playerId}`);
  }
  for (const st of seatResults) {
    const entry = rankByPlayer.get(st.playerId);
    if (!entry) {
      addViolation(`结算缺少 ${st.playerId}`);
      continue;
    }
    st.finalRank = entry.rank;
    st.finalScore = entry.score;
    st.finalR = entry.r;
    st.finalLevel = levelForRadius(entry.r);
    st.champion = entry.champion;
    st.score120 = entry.score;
    st.rank120 = entry.rank;
    if (entry.goldCrates !== st.goldCrates) addViolation(`席位 ${st.seat} 金箱计数与事件不一致`);
    if (entry.buildingsEaten !== st.buildingsEaten) addViolation(`席位 ${st.seat} 吞楼计数与事件不一致`);
    st.goldScore = st.goldCrates * GOLD_CRATE_SCORE;
    st.goldShare = st.finalScore > 0 ? st.goldScore / st.finalScore : 0;
    st.adjustedScore = st.finalScore - st.goldScore;
  }
  const adjustedScores = seatResults.map((s) => s.adjustedScore);
  const adjustedRanks = compRanks(adjustedScores);
  const maxAdjusted = Math.max(...adjustedScores);
  seatResults.forEach((st, i) => {
    st.adjustedRank = adjustedRanks[i];
    st.adjustedChampion = st.adjustedScore === maxAdjusted;
    st.rankChangedByAdjust = st.adjustedRank !== st.finalRank;
  });
  const adjustedChamps = seatResults.filter((s) => s.adjustedChampion).map((s) => s.participantId).sort();
  const finalChampsSorted = [...finalChamps].sort();
  const adjustedChampionChanged =
    adjustedChamps.length !== finalChampsSorted.length || adjustedChamps.some((id, i) => id !== finalChampsSorted[i]);
  const adjustedRankChanges = seatResults.filter((s) => s.rankChangedByAdjust).length;

  for (const c of goldCrates) {
    if (!c.taken) continue;
    const winner = seatResults.find((s) => s.participantId === c.winnerParticipantId);
    if (winner) {
      c.winnerFinalRank = winner.finalRank;
      c.winnerIsFinalChampion = winner.champion;
    }
  }

  const takenCrates = goldCrates.filter((c) => c.taken);
  const uniqueWinners = new Set(takenCrates.map((c) => c.winnerParticipantId)).size;
  const allThreeSame = takenCrates.length === 3 && uniqueWinners === 1;
  const allThreeSameLeader = allThreeSame && takenCrates.every((c) => c.winnerRankBefore === 1);
  const gaps = (scores: number[]) => {
    const a = sortedNums(scores);
    return { top: a.length >= 2 ? a[a.length - 1] - a[a.length - 2] : 0, bottom: a.length >= 1 ? a[a.length - 1] - a[0] : 0 };
  };
  const g85 = gaps(scores85);
  const g90 = gaps(scores90);
  const g120 = gaps(scores120);
  const rankChanges = (a: number[], b: number[]) => a.reduce((n, v, i) => n + (v !== b[i] ? 1 : 0), 0);
  const ranks85 = seatResults.map((s) => s.rank85);
  const ranks90 = seatResults.map((s) => s.rank90);
  const ranks120 = seatResults.map((s) => s.rank120);
  const championSeats = seatResults.filter((s) => s.champion);
  const finalChampionRank1At85 = championSeats.every((s) => s.rank85 === 1);
  const finalChampionRank1At90 = championSeats.every((s) => s.rank90 === 1);

  const totalScoreAll = sum(seatResults.map((s) => s.finalScore));
  const goldTotalScore = sum(seatResults.map((s) => s.goldScore));
  const pairMetrics: PairMetrics | null = pairCounters
    ? {
        framesBothAlive: pairCounters.framesBothAlive,
        framesRadiusCanEat: pairCounters.framesRadiusCanEat,
        framesCanEatUnprotected: pairCounters.framesCanEatUnprotected,
        framesInEatRange: pairCounters.framesInEatRange,
        framesBothMaxLevel: pairCounters.framesBothMaxLevel,
        framesWithin8: pairCounters.framesWithin8,
        framesWithin6: pairCounters.framesWithin6,
        framesWithin4: pairCounters.framesWithin4,
        encounterEpisodes: pairCounters.encounterEpisodes,
        minCenterDist: Number.isFinite(pairCounters.minCenterDist) ? pairCounters.minCenterDist : null,
        maxRadiusDiff: pairCounters.maxRadiusDiff,
        meanRadiusDiff: pairCounters.framesBothAlive > 0 ? pairCounters.sumRadiusDiff / pairCounters.framesBothAlive : 0,
      }
    : null;

  return {
    id: runId,
    seed,
    category: category.id,
    rotation,
    seatsTotal: slots,
    scriptSeats: category.humans,
    aiSeats: category.ai,
    durationFrames: LAST_FRAME + 1,
    seats: seatResults,
    goldCrates,
    initialBuildings,
    buildingsAt90,
    buildingsEatenLast30,
    buildingsEnd,
    buildingsEatenTotal: eatenBuildings,
    initialBuildingsEatenDistinct: eatenInitialBuildings.size,
    initialBuildingsEatenLast30Distinct: eatenInitialBuildingsLast30.size,
    smallInitial: initialSmalls,
    smallEatenTotal: eatenSmall,
    scores85,
    scores90,
    scores120,
    top1Gap85: g85.top,
    top1Gap90: g90.top,
    top1Gap120: g120.top,
    top1BottomGap85: g85.bottom,
    top1BottomGap90: g90.bottom,
    top1BottomGap120: g120.bottom,
    rankChanges85to90: rankChanges(ranks85, ranks90),
    rankChanges90to120: rankChanges(ranks90, ranks120),
    rankChanges85to120: rankChanges(ranks85, ranks120),
    finalChampionCount: finalChamps.length,
    finalChampionRank1At85,
    finalChampionRank1At90,
    holeEats,
    killMatrix,
    totalDeaths,
    rapidRedeaths: rapidRedeathsTotal,
    maxDeathsOneSeat: Math.max(...seatResults.map((s) => s.deaths)),
    goldTakenCount: takenCrates.length,
    uniqueGoldWinners: uniqueWinners,
    allThreeSameWinner: allThreeSame,
    allThreeSameWinnerAndLeader: allThreeSameLeader,
    cratesToRank1Before: takenCrates.filter((c) => c.winnerRankBefore === 1).length,
    cratesToFinalChampion: takenCrates.filter((c) => c.winnerIsFinalChampion).length,
    cratesWithin2s: takenCrates.filter((c) => (c.delayFrames ?? Infinity) <= 40).length,
    cratesWithin5s: takenCrates.filter((c) => (c.delayFrames ?? Infinity) <= 100).length,
    cratesWithin10s: takenCrates.filter((c) => (c.delayFrames ?? Infinity) <= 200).length,
    goldTotalScore,
    totalScoreAll,
    goldShareAll: totalScoreAll > 0 ? goldTotalScore / totalScoreAll : 0,
    seatsWithGold: seatResults.filter((s) => s.goldCrates > 0).length,
    adjustedChampionChanged,
    adjustedRankChanges,
    ruleViolations: violations,
    goldPreviewEvents: previewEvents,
    goldSpawnEvents: spawnEvents,
    pairMetrics,
  };
}

// ---------------------------------------------------------------------------
// 聚合与 Markdown 报告
// ---------------------------------------------------------------------------

interface FlatSeat extends SeatRunResult {
  category: CategoryId;
  seed: number;
  runId: string;
}

interface CategoryStats {
  cat: CategoryDef;
  runs: RunResult[];
  seats: FlatSeat[];
}

function groupCategory(runs: RunResult[], cat: CategoryDef): CategoryStats {
  const catRuns = runs.filter((r) => r.category === cat.id);
  const seats: FlatSeat[] = [];
  for (const r of catRuns) {
    for (const s of r.seats) seats.push({ ...s, category: cat.id, seed: r.seed, runId: r.id });
  }
  return { cat, runs: catRuns, seats };
}

function roleSeats(stats: CategoryStats, role: Role): FlatSeat[] {
  return stats.seats.filter((s) => s.role === role);
}

function seatStatRow(rows: FlatSeat[]): {
  n: number;
  edible4: number;
  edible8: number;
  score10: number;
  r10: number;
  score30: number;
  r30: number;
  firstBuildingPct: number;
  maxLevelPct: number;
  meanRank: number;
  meanFinal: number;
} {
  return {
    n: rows.length,
    edible4: mean(rows.map((s) => s.spawnEdible4)),
    edible8: mean(rows.map((s) => s.spawnEdible8)),
    score10: mean(rows.map((s) => s.score10)),
    r10: mean(rows.map((s) => s.r10)),
    score30: mean(rows.map((s) => s.score30)),
    r30: mean(rows.map((s) => s.r30)),
    firstBuildingPct: rows.length ? (rows.filter((s) => s.firstBuildingFrame !== null).length / rows.length) * 100 : NaN,
    maxLevelPct: rows.length ? (rows.filter((s) => s.maxLevelFrame !== null).length / rows.length) * 100 : NaN,
    meanRank: mean(rows.map((s) => s.finalRank)),
    meanFinal: mean(rows.map((s) => s.finalScore)),
  };
}

export function buildReport(layouts: LayoutLog[], runs: RunResult[], meta?: RunMeta): string {
  const L: string[] = [];
  const out = (s = '') => L.push(s);
  const distinct = (xs: string[]) => new Set(xs).size;

  const isBaseline = meta?.baseline === true;
  out(isBaseline ? '# 好友房多人玩法平衡评估报告（基线）' : '# 好友房多人玩法平衡评估报告');
  out(isBaseline ? '<!-- mp-balance:baseline -->' : '<!-- mp-balance:generated -->');
  out();
  out('> 本文件由 `cd server && node --import tsx test/mp-balance.ts` 离线计算生成；固定种子、确定性脚本，可复跑。');
  out('> **数据性质**：表中的“脚本真人”是占据真人席位、通过移动输入驱动的确定性脚本，不是真人玩家样本；报告不声称真人胜率。');
  out();
  out('## 1. 口径与复跑');
  out();
  const seedList = layouts.map((l) => l.seed);
  out(`- 种子（${seedList.length} 个${seedList.length < SEEDS.length ? `；调试小批量，完整配置为 ${SEEDS.length} 个` : ''}）：\`${seedList.join(', ')}\`；同一地图上三类房间分别运行，并循环轮换所有参与者占据每个席位（2 人房 2 次、8 席房 8 次）。`);
  out('- 三类房间：' + CATEGORIES.map((c) => `\`${c.id}\`=${c.label}`).join('；') + '。');
  out('- 脚本真人：只读取公开状态/地图数据，只向 `Match.stepFrame` 提交归一化移动方向；有限视野、每 3~6 帧思考一次、带危险规避/寻食/卡滞绕行。AI 席位由 `Match` 内置 AI 控制（`isHuman=false`）。');
  out(`- 时间点：85s（处理完第 1699 帧）、90s（处理完第 1799 帧，最后 30 秒起点）、120s（第 2399 帧结算）。事件时刻 = (帧号+1)/20 秒。`);
  const initBuildingVals = [...new Set(layouts.map((l) => l.buildings))].sort((a, b) => a - b);
  const landmarkVals = [...new Set(layouts.map((l) => l.counts.landmark ?? 0))].sort((a, b) => a - b);
  out(`- 首屋 = 首次吞掉建筑类目标（\`house\` / \`building\` / \`tall\` / \`landmark\`；本轮初始建筑 ${initBuildingVals.join('/')} 栋，其中 landmark ${landmarkVals.join('/')} 座）；最高级 = 首次达到 LEVELS 最高级（\`${LEVELS[MAX_LEVEL].name}\`，半径 ≥ ${LEVELS[MAX_LEVEL].min}）。`);
  out(`- 连死 = 同一席位两次被吞间隔 ≤ 10 秒（复活延迟 ${RESPAWN_DELAY_FRAMES / TICK_RATE}s、保护 ${PROTECT_FRAMES / TICK_RATE}s，因此能计入最快连死）。`);
  out(`- 扣除金箱分排名 = 用 \`最终分 - 金箱数 × ${GOLD_CRATE_SCORE}\` 重新排序的**静态计分对照**，不代表路线反事实（没吃到金箱的路线、位置与后续吞楼都会改变）。`);
  out('- 生产数值/实现未修改；原始逐场 JSON 写入系统临时目录的 `bh-mp-balance-results.json`（完整路径仅见运行输出，不在报告记录机器专属路径）。');
  const layoutVersions = [...new Set(layouts.map((l) => l.version))].sort();
  const mapVersions = [...new Set(layouts.map((l) => l.mapVersion).filter((x): x is number => x !== null))].sort((a, b) => a - b);
  const aiSpeeds = AI_ROSTER.map((r) => r.speed);
  const runtimeConfig = `buildRoundLayout version=${layoutVersions.join('/')}${mapVersions.length ? `, mapVersion=${mapVersions.join('/')}` : ''}; FRAME_COUNT=${FRAME_COUNT}, LAST_FRAME=${LAST_FRAME}, TICK_RATE=${TICK_RATE}, LAST_30_START_FRAME=${LAST_30_START_FRAME}, GOLD_PREVIEW_FRAME=${GOLD_PREVIEW_FRAME}, GOLD_SPAWN_FRAME=${GOLD_SPAWN_FRAME}, NET_START_RADIUS=${NET_START_RADIUS}, EAT_RATIO=${EAT_RATIO}, MAX_RADIUS=${MAX_RADIUS}, MAX_LEVEL=${MAX_LEVEL}(${LEVELS[MAX_LEVEL].name}≥${LEVELS[MAX_LEVEL].min}), HOLE_EAT_RATIO=${HOLE_EAT_RATIO}, RESPAWN_DELAY_FRAMES=${RESPAWN_DELAY_FRAMES}, PROTECT_FRAMES=${PROTECT_FRAMES}, RESPAWN_RADIUS_FACTOR=${RESPAWN_RADIUS_FACTOR}, GOLD_CRATE_SCORE=${GOLD_CRATE_SCORE}, OPPONENT_EAT_SCORE=${OPPONENT_EAT_SCORE}, HOUSE_BASE_SCORE=${HOUSE_BASE_SCORE}, BUILDING_KINDS=${[...BUILDING_KINDS].join('/')}, MOVE_MODEL.baseSpeed=${MOVE_MODEL.baseSpeed}, MOVE_MODEL.radiusSpeed=${MOVE_MODEL.radiusSpeed}, AI_ROSTER.speed=${Math.min(...aiSpeeds)}~${Math.max(...aiSpeeds)}`;
  out(isBaseline ? '- **报告性质：基线（Baseline）**。本次运行显式传入 `--baseline`，标记为旧版源码快照独立副本的离线基线报告，用于与后续并行调参结果对照；不代表当前仓库生产代码。' : '- 报告性质：普通运行（未带 `--baseline` 旧基线标记）。本报告按本次实际加载的源码与运行时配置生成，请以本节源码哈希为准。');
  out('- 运行版本锚点：' + (meta
    ? `server/src/layout.ts SHA-256(前16)=\`${meta.layoutTsSha256}\`、server/src/match.ts=\`${meta.matchTsSha256}\`、src/game/sim/mapgen.ts=\`${meta.mapgenTsSha256}\`、src/game/sim/constants.ts=\`${meta.constantsTsSha256}\`、shared/protocol.ts=\`${meta.protocolTsSha256}\`、server/src/balance.ts=${meta.balanceTsSha256 ? `\`${meta.balanceTsSha256}\`` : '（可选，本次未发现）'}`
    : '未提供源码哈希（仅直接调用库函数时）'));
  out(`- 运行时配置（由本次导入的源码常量实际读取）：${runtimeConfig}。`);
  out('- 选点口径：每个种子的地图、出生点、复活点与金箱落点全部取自本次真实调用 `buildRoundLayout(seed)` 的返回值，不硬编码选点实现细节、阈值或历史数值；源码版本由上方哈希锚定。出生可吃资源与全部对局指标均由真实 `Match` 初始/逐帧状态复算。');
  out('- 复跑与基线保护：命令参数 `[--baseline] [--overwrite-baseline] [--out <路径>] [--max-seeds <n>] [--json <路径>]`。仅显式传 `--baseline` 时报告顶部/正文才带旧基线标记；若默认输出 `docs/mp-balance.md` 已是带基线标记的报告，普通运行不会覆盖它（会改写系统临时目录的 `bh-mp-balance-report.md` 并打印路径），确需覆盖须显式传 `--overwrite-baseline` 或 `--out`。');
  out();

  // ---- 布局 ----
  const ngDistinct = distinct(layouts.map((l) => l.nonGoldFingerprint));
  const goldDistinct = distinct(layouts.map((l) => l.goldFingerprint));
  const entDistinct = distinct(layouts.map((l) => l.entityFingerprint));
  const pickDistinct = distinct(layouts.map((l) => l.pickupFingerprint));
  const spawnDistinct = distinct(layouts.map((l) => l.spawnFingerprint));
  const respawnDistinct = distinct(layouts.map((l) => l.respawnFingerprint));
  out('## 2. 地图布局差异与出生区资源');
  out();
  out(`- 非金箱布局指纹去重：**${ngDistinct} / ${layouts.length}**（实体部分 ${entDistinct}、道具 ${pickDistinct}、出生点 ${spawnDistinct}、复活点 ${respawnDistinct}）；金箱落点指纹去重：${goldDistinct} / ${layouts.length}。`);
  if (ngDistinct <= 1) {
    out('- **结论：各房间的非金箱布局完全一致，种子差异只体现在金箱落点换位，不满足“每房布局有实质差异”的目标。**');
  } else if (ngDistinct <= 2) {
    out('- **结论：非金箱布局仅有极少变化（≤2 种），实质差异有限。**');
  } else {
    out(`- **结论：多种子下建筑/道具/出生与复活点等非金箱内容发生了实质变化（${ngDistinct} 种不同布局），不是只换金箱。**`);
  }
  const goldMinAll = layouts.map((l) => l.goldMinDist);
  out(`- 三角落金箱最近两两间距：均值 ${fmt(mean(goldMinAll), 1)}，最小 ${fmt(Math.min(...goldMinAll), 1)}（${layouts.find((l) => l.goldMinDist === Math.min(...goldMinAll))?.seed} 号种子）。`);
  const allSpawnStats = layouts.flatMap((l) => l.spawnStats);
  const allEdible4 = allSpawnStats.map((s) => s.edible4);
  const allEdible8 = allSpawnStats.map((s) => s.edible8);
  out(`- 全部种子出生点（n=${allSpawnStats.length}）：初始半径可吃目标数 4 格内 ${fmt(Math.min(...allEdible4), 0)}~${fmt(Math.max(...allEdible4), 0)}（均 ${fmt(mean(allEdible4), 1)}），8 格内 ${fmt(Math.min(...allEdible8), 0)}~${fmt(Math.max(...allEdible8), 0)}（均 ${fmt(mean(allEdible8), 1)}）；8 格可吃基础分 ${fmt(Math.min(...allSpawnStats.map((s) => s.score8)), 0)}~${fmt(Math.max(...allSpawnStats.map((s) => s.score8)), 0)}。`);
  const allIssues = layouts.flatMap((l) => l.issues.map((x) => `种子 ${l.seed}：${x}`));
  out(`- 布局静态检查问题数：${allIssues.length}。` + (allIssues.length ? `示例：${allIssues.slice(0, 8).join('；')}${allIssues.length > 8 ? ' …' : ''}` : '未发现金箱数量/分值/出生点卡障碍等问题。'));
  out(`- 出生可吃资源口径：逐个种子构造真实 \`Match\` 后、未推进任何帧（tick=-1）调用 \`getEntityStates()\`，按真实初始坐标与 \`active\`、\`size <= NET_START_RADIUS(${NET_START_RADIUS}) × EAT_RATIO(${EAT_RATIO})\` 判定可吃，再统计出生点 4/8 格内数量与基础分；路线行人/车辆采用其路线起点真实坐标，不使用 \`EntityDef.x/z\` 占位，也不依赖生产选点自带计数。`);
  out();
  out('| 种子 | 非金指纹 | 建筑 | 小件/车/行人 | 道具 | 出生点 | 8格可吃(席1..N) | 金箱最小间距 | 布局问题 |');
  out('| --- | --- | ---: | ---: | ---: | ---: | --- | ---: | ---: |');
  for (const l of layouts) {
    const vec = l.spawnStats.map((s) => s.edible8).join('/');
    out(`| ${l.seed} | \`${l.nonGoldFingerprint.slice(0, 8)}\` | ${l.buildings} | ${l.smalls} | ${l.pickups} | ${l.spawnStats.length} | ${vec} | ${fmt(l.goldMinDist, 1)} | ${l.issues.length} |`);
  }
  out();
  out('**各出生点可吃资源（跨种子汇总）与脚本在席位上的初期成长差异**');
  out();
  const catStats = CATEGORIES.map((c) => groupCategory(runs, c));
  const aggregatePair = (rs: RunResult[]) => {
    const ms = rs.map((r) => r.pairMetrics).filter((m): m is PairMetrics => m !== null);
    const alive = sum(ms.map((m) => m.framesBothAlive));
    const dists = ms.map((m) => m.minCenterDist).filter((x): x is number => x !== null);
    const pct = (n: number) => (alive > 0 ? (n / alive) * 100 : 0);
    return {
      runs: ms.length,
      framesBothAliveMean: mean(ms.map((m) => m.framesBothAlive)),
      radiusPct: pct(sum(ms.map((m) => m.framesRadiusCanEat))),
      unprotectedPct: pct(sum(ms.map((m) => m.framesCanEatUnprotected))),
      inRangePct: pct(sum(ms.map((m) => m.framesInEatRange))),
      bothMaxPct: pct(sum(ms.map((m) => m.framesBothMaxLevel))),
      within8Pct: pct(sum(ms.map((m) => m.framesWithin8))),
      within6Pct: pct(sum(ms.map((m) => m.framesWithin6))),
      within4Pct: pct(sum(ms.map((m) => m.framesWithin4))),
      episodesMean: mean(ms.map((m) => m.encounterEpisodes)),
      zeroEpisodeRuns: ms.filter((m) => m.encounterEpisodes === 0).length,
      minDistMean: dists.length > 0 ? mean(dists) : NaN,
      minDistMin: dists.length > 0 ? Math.min(...dists) : null,
      maxDiffMean: mean(ms.map((m) => m.maxRadiusDiff)),
      meanDiffMean: mean(ms.map((m) => m.meanRadiusDiff)),
      killsTotal: sum(rs.map((r) => r.holeEats)),
      killsPerRun: mean(rs.map((r) => r.holeEats)),
    };
  };
  for (const cs of catStats) {
    const roles: Role[] = cs.cat.ai > 0 ? ['script', 'ai'] : ['script'];
    out(`### ${cs.cat.label}`);
    out();
    out('| 角色 | 席位 | 样本 | 出生≤4格可吃 | 出生≤8格可吃 | 10s均分 | 10s均半径 | 30s均分 | 30s均半径 | 首屋达成 | 最高级达成 | 均名次 | 均终分 |');
    out('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const role of roles) {
      for (let seat = 0; seat < cs.cat.slots; seat++) {
        const rows = cs.seats.filter((s) => s.role === role && s.seat === seat);
        if (rows.length === 0) continue;
        const r = seatStatRow(rows);
        out(`| ${role === 'script' ? '脚本真人' : 'AI'} | ${seat} | ${r.n} | ${fmt(r.edible4, 1)} | ${fmt(r.edible8, 1)} | ${fmt(r.score10, 0)} | ${fmt(r.r10, 2)} | ${fmt(r.score30, 0)} | ${fmt(r.r30, 2)} | ${fmt(r.firstBuildingPct, 0)}% | ${fmt(r.maxLevelPct, 0)}% | ${fmt(r.meanRank, 2)} | ${fmt(r.meanFinal, 0)} |`);
      }
    }
    out();
  }

  // ---- 脚本质量 ----
  out('## 3. 脚本代理设置与质量自检');
  out();
  out('| 脚本 | 性格 | 思考间隔(帧/≈Hz) | 食物视野 | 威胁视野 | 谨慎系数 | 建筑偏好 | 小件偏好 | 金箱倾向 | 道具倾向 |');
  out('| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const p of PERSONAS) {
    out(`| ${p.id} | ${p.label} | ${p.thinkEvery} / ${fmt(TICK_RATE / p.thinkEvery, 1)}Hz | ${p.foodVision} | ${p.threatVision} | ${p.caution} | ${p.buildingPref} | ${p.smallPref} | ${p.goldInterest} | ${p.pickupInterest} |`);
  }
  out();
  const allScriptSeats = runs.flatMap((r) => r.seats.filter((s) => s.role === 'script'));
  const botRuns = allScriptSeats.length;
  const botDecisions = mean(allScriptSeats.map((s) => s.decisions));
  const botNonzero = mean(allScriptSeats.map((s) => s.nonzeroInputFrames / (LAST_FRAME + 1)));
  const botEats = mean(allScriptSeats.map((s) => s.eats));
  const zeroEat = allScriptSeats.filter((s) => s.eats === 0).length;
  const zeroScore = allScriptSeats.filter((s) => s.finalScore === 0).length;
  const ateBuildingPct = (allScriptSeats.filter((s) => s.firstBuildingFrame !== null).length / botRuns) * 100;
  const maxLevelPctAll = (allScriptSeats.filter((s) => s.maxLevelFrame !== null).length / botRuns) * 100;
  const slowSpellBots = allScriptSeats.filter((s) => s.slowSpells1s > 0).length;
  const slow2sBots = allScriptSeats.filter((s) => s.maxSlowSec >= 2).length;
  const meanSlowSpells = mean(allScriptSeats.map((s) => s.slowSpells1s));
  const maxSlowSec = Math.max(...allScriptSeats.map((s) => s.maxSlowSec));
  out(`- 脚本真人席位样本 n=${botRuns}：平均决策 ${fmt(botDecisions, 0)} 次/场（≈${fmt(TICK_RATE / mean(PERSONAS.map((p) => p.thinkEvery)), 1)}Hz 以内，远低于 20Hz 模拟）；有移动方向输入的帧占比 ${fmt(botNonzero * 100, 1)}%。`);
  out(`- 实际收集：平均吞物 ${fmt(botEats, 1)} 个/场，0 吞物 ${zeroEat}/${botRuns}（${fmtPct(zeroEat, botRuns)}），0 分 ${zeroScore}/${botRuns}；吞到首栋建筑 ${fmt(ateBuildingPct, 1)}%，达到最高级 ${fmt(maxLevelPctAll, 1)}%。`);
  out(`- 卡滞：平均 ≥1 秒卡滞 ${fmt(meanSlowSpells, 2)} 次/场；出现 ≥1 秒卡滞的样本 ${slowSpellBots}/${botRuns}（${fmtPct(slowSpellBots, botRuns)}），出现 ≥2 秒卡滞 ${slow2sBots}/${botRuns}（${fmtPct(slow2sBots, botRuns)}），最长连续低速 ${fmt(maxSlowSec, 2)} 秒。`);
  const qualityWarnings: string[] = [];
  if (botRuns === 0 || zeroEat / Math.max(1, botRuns) > 0.05) qualityWarnings.push('0 吞物脚本样本超过 5%');
  if (botNonzero < 0.5) qualityWarnings.push('脚本移动输入帧占比过低（<50%）');
  if (slowSpellBots / Math.max(1, botRuns) > 0.1) qualityWarnings.push('出现 ≥1 秒卡滞的脚本样本超过 10%');
  if (meanSlowSpells > 0.5) qualityWarnings.push('场均 ≥1 秒卡滞超过 0.5 次');
  out('- 自检结论：' + (qualityWarnings.length ? `**需关注**：${qualityWarnings.join('；')}。` : '脚本能持续收集且未出现普遍性长时间卡墙；仍只是规则化脚本，不等同真人。'));
  const personaIds = [...new Set(allScriptSeats.map((s) => s.personaId).filter((x): x is string => !!x))];
  out();
  out('| 脚本 | 样本 | 均决策/场 | 均吞物 | 均分 | 均名次 | 首屋达成 | 最高级达成 | 均被吞 | 连死/场 | 金箱/场 | 有≥1s卡滞样本 |');
  out('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const pid of personaIds) {
    const rows = allScriptSeats.filter((s) => s.personaId === pid);
    const p = PERSONAS.find((x) => x.id === pid);
    out(`| ${pid}${p ? '·' + p.label : ''} | ${rows.length} | ${fmt(mean(rows.map((s) => s.decisions)), 0)} | ${fmt(mean(rows.map((s) => s.eats)), 1)} | ${fmt(mean(rows.map((s) => s.finalScore)), 0)} | ${fmt(mean(rows.map((s) => s.finalRank)), 2)} | ${fmtPct(rows.filter((s) => s.firstBuildingFrame !== null).length, rows.length, 0)} | ${fmtPct(rows.filter((s) => s.maxLevelFrame !== null).length, rows.length, 0)} | ${fmt(mean(rows.map((s) => s.deaths)), 2)} | ${fmt(mean(rows.map((s) => s.rapidRedeaths)), 2)} | ${fmt(mean(rows.map((s) => s.goldCrates)), 2)} | ${fmtPct(rows.filter((s) => s.slowSpells1s > 0).length, rows.length, 0)} |`);
  }
  out();

  // ---- 各类房间汇总 ----
  out('## 4. 各类房间对局指标');
  out();
  out('### 4.1 首屋时间与最高级时间');
  out();
  out('| 类别 | 角色 | 席位数 | 首屋达成率（未达人数） | 首屋均时/中位/P90 (s) | 最高级达成率（未达人数） | 最高级均时/中位/P90 (s) |');
  out('| --- | --- | ---: | --- | --- | --- | --- |');
  for (const cs of catStats) {
    const roles: Role[] = cs.cat.ai > 0 ? ['script', 'ai'] : ['script'];
    for (const role of roles) {
      const rows = cs.seats.filter((s) => s.role === role);
      const fb = rows.map((s) => s.firstBuildingSec).filter((x): x is number => x !== null);
      const ml = rows.map((s) => s.maxLevelSec).filter((x): x is number => x !== null);
      out(`| ${cs.cat.id} | ${role === 'script' ? '脚本真人' : 'AI'} | ${rows.length} | ${fmtPct(fb.length, rows.length)}（${rows.length - fb.length}） | ${fmt(mean(fb), 1)} / ${fmt(median(fb), 1)} / ${fmt(quantile(fb, 0.9), 1)} | ${fmtPct(ml.length, rows.length)}（${rows.length - ml.length}） | ${fmt(mean(ml), 1)} / ${fmt(median(ml), 1)} / ${fmt(quantile(ml, 0.9), 1)} |`);
    }
  }
  out();
  out('### 4.2 互吞、死亡与连续死亡');
  out();
  out('| 类别 | 互吞次数(场均) | 有互吞场次 | 场均死亡 | 有死亡场次 | 死亡席位占比 | 连死≤10s(场均) | 单席单场最多死 | 吞噬关系 |');
  out('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const cs of catStats) {
    const nRuns = cs.runs.length;
    const eats = sum(cs.runs.map((r) => r.holeEats));
    const totalDeaths = sum(cs.seats.map((s) => s.deaths));
    const seatSamples = cs.seats.length;
    const deadSeats = cs.seats.filter((s) => s.deaths > 0).length;
    const km = { scriptKillsScript: 0, scriptKillsAi: 0, aiKillsScript: 0, aiKillsAi: 0 };
    for (const r of cs.runs) {
      km.scriptKillsScript += r.killMatrix.scriptKillsScript;
      km.scriptKillsAi += r.killMatrix.scriptKillsAi;
      km.aiKillsScript += r.killMatrix.aiKillsScript;
      km.aiKillsAi += r.killMatrix.aiKillsAi;
    }
    const rel = `脚本→脚本 ${km.scriptKillsScript}，脚本→AI ${km.scriptKillsAi}，AI→脚本 ${km.aiKillsScript}，AI→AI ${km.aiKillsAi}`;
    out(`| ${cs.cat.id} | ${eats}（${fmt(eats / nRuns, 2)}） | ${fmtPct(cs.runs.filter((r) => r.holeEats > 0).length, nRuns)} | ${fmt(totalDeaths / nRuns, 2)} | ${fmtPct(cs.runs.filter((r) => r.totalDeaths > 0).length, nRuns)} | ${fmtPct(deadSeats, seatSamples)} | ${fmt(sum(cs.runs.map((r) => r.rapidRedeaths)) / nRuns, 2)}（共 ${sum(cs.runs.map((r) => r.rapidRedeaths))}） | ${Math.max(...cs.runs.map((r) => r.maxDeathsOneSeat))} | ${rel} |`);
  }
  out();
  {
    const twoH = catStats.find((c) => c.cat.id === '2h')!;
    const pm = aggregatePair(twoH.runs);
    out('### 4.2b 两人房互吞条件与近距离相遇（2H）');
    out();
    out(`> 仅在 2 席房间逐帧按帧初状态统计：双活帧中半径是否达到 \`HOLE_EAT_RATIO\`（≥${HOLE_EAT_RATIO} 倍）、双方是否均无保护、是否已进入可吞距离（中心距 ≤ 较大洞半径）；并统计中心距 ≤8/≤6/≤4 格的帧占比与近距离相遇事件（≤8 格连续帧算一次，间隔 >1 秒算新一次）。用于区分“都满级时半径相同无法互吞”与“根本没碰面”。`);
    out();
    out('| 指标 | 2H 实测 |');
    out('| --- | ---: |');
    out(`| 场均双活帧数 | ${fmt(pm.framesBothAliveMean, 1)} 帧（${fmt(pm.framesBothAliveMean / TICK_RATE, 1)}s） |`);
    out(`| 双活帧中半径差可互吞（≥${HOLE_EAT_RATIO} 倍）占比 | ${fmt(pm.radiusPct, 2)}% |`);
    out(`| 其中双方均无保护占比 | ${fmt(pm.unprotectedPct, 2)}% |`);
    out(`| 其中已进入可吞距离（中心距≤较大洞半径）占比 | ${fmt(pm.inRangePct, 2)}% |`);
    out(`| 双方均已最高级（同半径 ${MAX_RADIUS}，差 0）帧占比 | ${fmt(pm.bothMaxPct, 2)}% |`);
    out(`| 中心距 ≤8 / ≤6 / ≤4 格帧占比 | ${fmt(pm.within8Pct, 2)}% / ${fmt(pm.within6Pct, 2)}% / ${fmt(pm.within4Pct, 2)}% |`);
    out(`| 场均近距离相遇事件（≤8 格，>1s 断句） | ${fmt(pm.episodesMean, 2)}；0 次相遇场次 ${pm.zeroEpisodeRuns}/${pm.runs} |`);
    out(`| 单场最小中心距 均值 / 全局最小 | ${fmt(pm.minDistMean, 1)} / ${fmt(pm.minDistMin ?? NaN, 2)} |`);
    out(`| 最大半径差均值 / 平均半径差均值 | ${fmt(pm.maxDiffMean, 2)} / ${fmt(pm.meanDiffMean, 2)} |`);
    out(`| 实际互吞次数（总 / 场均） | ${pm.killsTotal} / ${fmt(pm.killsPerRun, 2)} |`);
    out();
  }
  out('### 4.3 最后 30 秒剩余建筑与实际吞楼');
  out();
  out('> 口径：90s 与终局剩余建筑均由 `Match.getEntityStates()` 的活跃建筑 ID 直接统计（建筑包含 `house` / `building` / `tall` / `landmark`）；累计吞楼 = 建筑被吞事件累计次数；最初建筑被吞去重 = 初始建筑 ID 集合中至少被吞过一次的个数（若未来支持建筑再生，重复吞同一栋不会重复计入，也不会出现负数）。');
  out();
  out('| 类别 | 初始建筑(均,min~max) | 90s剩余(均,占初始) | 末30s吞楼 累计/去重初始(均,栋) | 末30s占90s剩余(去重初始) | 120s剩余(均,占初始,各场剩余%区间) | 累计吞楼次数/场 | 最初建筑被吞去重/初始 | 末30s吞楼占最初被吞去重 |');
  out('| --- | --- | --- | --- | ---: | --- | ---: | ---: | ---: |');
  for (const cs of catStats) {
    const rs = cs.runs;
    const init = rs.map((r) => r.initialBuildings);
    const at90 = rs.map((r) => r.buildingsAt90);
    const last30Cum = rs.map((r) => r.buildingsEatenLast30);
    const last30Distinct = rs.map((r) => r.initialBuildingsEatenLast30Distinct);
    const end = rs.map((r) => r.buildingsEnd);
    const distinctTotal = rs.map((r) => r.initialBuildingsEatenDistinct);
    const cumTotal = rs.map((r) => r.buildingsEatenTotal);
    const eatenPct = rs.map((r, i) => (r.initialBuildings > 0 ? (distinctTotal[i] / r.initialBuildings) * 100 : 0));
    const remainPct = rs.map((r) => (r.initialBuildings > 0 ? (r.buildingsEnd / r.initialBuildings) * 100 : 0));
    out(`| ${cs.cat.id} | ${fmt(mean(init), 1)} (${Math.min(...init)}~${Math.max(...init)}) | ${fmt(mean(at90), 1)} (${fmtPct(sum(at90), sum(init))}) | ${fmt(mean(last30Cum), 1)} / ${fmt(mean(last30Distinct), 1)} | ${fmtPct(sum(last30Distinct), sum(at90))} | ${fmt(mean(end), 1)} (${fmtPct(sum(end), sum(init))}, ${fmt(Math.min(...remainPct), 0)}%~${fmt(Math.max(...remainPct), 0)}%) | ${fmt(mean(cumTotal), 1)} | ${fmt(mean(distinctTotal), 1)} / ${fmt(mean(init), 1)} (${fmt(mean(eatenPct), 1)}%) | ${fmtPct(sum(last30Distinct), sum(distinctTotal))} |`);
  }
  out();
  out('### 4.4 85 / 90 / 120 秒分差与名次变动');
  out();
  out('| 类别 | 85s前二差(均/中位) | 90s前二差(均/中位) | 120s前二差(均/中位) | 85/90/120s首尾差(均) | 名次变动均数 85→90 / 90→120 / 85→120 | 终冠军85s已第1 | 终冠军90s已第1 | 并列冠军场次 |');
  out('| --- | --- | --- | --- | --- | --- | ---: | ---: | ---: |');
  for (const cs of catStats) {
    const rs = cs.runs;
    out(`| ${cs.cat.id} | ${fmt(mean(rs.map((r) => r.top1Gap85)), 0)} / ${fmt(median(rs.map((r) => r.top1Gap85)), 0)} | ${fmt(mean(rs.map((r) => r.top1Gap90)), 0)} / ${fmt(median(rs.map((r) => r.top1Gap90)), 0)} | ${fmt(mean(rs.map((r) => r.top1Gap120)), 0)} / ${fmt(median(rs.map((r) => r.top1Gap120)), 0)} | ${fmt(mean(rs.map((r) => r.top1BottomGap85)), 0)} / ${fmt(mean(rs.map((r) => r.top1BottomGap90)), 0)} / ${fmt(mean(rs.map((r) => r.top1BottomGap120)), 0)} | ${fmt(mean(rs.map((r) => r.rankChanges85to90)), 2)} / ${fmt(mean(rs.map((r) => r.rankChanges90to120)), 2)} / ${fmt(mean(rs.map((r) => r.rankChanges85to120)), 2)} | ${fmtPct(rs.filter((r) => r.finalChampionRank1At85).length, rs.length)} | ${fmtPct(rs.filter((r) => r.finalChampionRank1At90).length, rs.length)} | ${rs.filter((r) => r.finalChampionCount > 1).length} |`);
  }
  out();
  out('### 4.5 金箱取得、当时名次与静态扣分对照');
  out();
  out('| 类别 | 取得数/总数 | 场均取得 | 3箱全取场次 | 3箱同席(占全取场次) | 3箱同一且均为当时第1 | 拿箱前第1名占比 | 终冠军拿箱占比 | ≤2s/≤5s/≤10s取得占比 | 延迟均/中位/P90(s) |');
  out('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |');
  for (const cs of catStats) {
    const rs = cs.runs;
    const crates = rs.flatMap((r) => r.goldCrates);
    const taken = crates.filter((c) => c.taken);
    const delays = taken.map((c) => c.delayFrames ?? 0).map((f) => f / TICK_RATE);
    const allTakenRuns = rs.filter((r) => r.goldTakenCount === 3).length;
    const sameRuns = rs.filter((r) => r.allThreeSameWinner).length;
    const sameLeaderRuns = rs.filter((r) => r.allThreeSameWinnerAndLeader).length;
    const rank1 = taken.filter((c) => c.winnerRankBefore === 1).length;
    const finalChamp = taken.filter((c) => c.winnerIsFinalChampion).length;
    const within = (sec: number) => taken.filter((c) => (c.delayFrames ?? Infinity) <= sec * TICK_RATE).length;
    out(`| ${cs.cat.id} | ${taken.length}/${crates.length} | ${fmt(mean(rs.map((r) => r.goldTakenCount)), 2)} | ${allTakenRuns}/${rs.length} | ${sameRuns}/${allTakenRuns} | ${sameLeaderRuns}/${rs.length} | ${fmtPct(rank1, taken.length)} | ${fmtPct(finalChamp, taken.length)} | ${fmtPct(within(2), taken.length)} / ${fmtPct(within(5), taken.length)} / ${fmtPct(within(10), taken.length)} | ${fmt(mean(delays), 1)} / ${fmt(median(delays), 1)} / ${fmt(quantile(delays, 0.9), 1)} |`);
  }
  out();
  out('| 类别 | 金箱分占全场总分 | 冠军金箱分占其终分(均) | 有金箱分席位占比 | 扣金箱分后冠军变化场次 | 扣分后名次变化席位数/场(均) | 扣分后有席位名次变化场次 |');
  out('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const cs of catStats) {
    const rs = cs.runs;
    const champs = cs.seats.filter((s) => s.champion);
    const champGoldShare = mean(champs.map((s) => s.goldShare));
    out(`| ${cs.cat.id} | ${fmtPct(sum(rs.map((r) => r.goldTotalScore)), sum(rs.map((r) => r.totalScoreAll)))} | ${fmt(champGoldShare * 100, 1)}% | ${fmtPct(cs.seats.filter((s) => s.goldCrates > 0).length, cs.seats.length)} | ${rs.filter((r) => r.adjustedChampionChanged).length}/${rs.length}（${fmtPct(rs.filter((r) => r.adjustedChampionChanged).length, rs.length)}） | ${fmt(mean(rs.map((r) => r.adjustedRankChanges)), 2)} | ${rs.filter((r) => r.adjustedRankChanges > 0).length}/${rs.length} |`);
  }
  out();
  out('> 注：扣除金箱分后的排名只是静态计分对照，不代表“没拿金箱就会按原路线继续得分”的反事实结果。');
  out();
  out('**按金箱序号汇总（全部类别）**');
  out();
  out('| 金箱 | 取得/总次数 | 达成率 | 均延迟(s) | 中位延迟(s) | 拿箱前第1名占比 | 终冠军取得占比 |');
  out('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  const allCrates = runs.flatMap((r) => r.goldCrates);
  for (let idx = 0; idx < 3; idx++) {
    const cs = allCrates.filter((c) => c.index === idx);
    const tk = cs.filter((c) => c.taken);
    const d = tk.map((c) => (c.delayFrames ?? 0) / TICK_RATE);
    out(`| gold_${String(idx + 1).padStart(2, '0')} | ${tk.length}/${cs.length} | ${fmtPct(tk.length, cs.length)} | ${fmt(mean(d), 1)} | ${fmt(median(d), 1)} | ${fmtPct(tk.filter((c) => c.winnerRankBefore === 1).length, tk.length)} | ${fmtPct(tk.filter((c) => c.winnerIsFinalChampion).length, tk.length)} |`);
  }
  out();
  out('**按类别 × 金箱序号：实际取得与拿箱者当时名次（拿箱前分数排名，1 为当时第 1）**');
  out();
  out('| 类别 | 金箱 | 取得场次/总场次 | 均延迟(s) | 拿箱前第1名占比 | 拿箱前均名次 | 终冠军取得占比 |');
  out('| --- | --- | ---: | ---: | ---: | ---: | ---: |');
  for (const cs of catStats) {
    for (let idx = 0; idx < 3; idx++) {
      const cr = cs.runs.flatMap((r) => r.goldCrates.filter((c) => c.index === idx));
      const tk = cr.filter((c) => c.taken);
      const delays = tk.map((c) => (c.delayFrames ?? 0) / TICK_RATE);
      const ranks = tk.map((c) => c.winnerRankBefore).filter((x): x is number => x !== null);
      out(`| ${cs.cat.id} | gold_${String(idx + 1).padStart(2, '0')} | ${tk.length}/${cr.length} | ${fmt(mean(delays), 1)} | ${fmtPct(tk.filter((c) => c.winnerRankBefore === 1).length, tk.length)} | ${fmt(mean(ranks), 2)} | ${fmtPct(tk.filter((c) => c.winnerIsFinalChampion).length, tk.length)} |`);
    }
  }
  out();

  // ---- 逐种子结果 ----
  out('### 4.6 首屋、最后 30 秒吞楼、90 秒到终局名次变动与冠军分差（按模式/角色）');
  out();
  out('| 模式 | 角色 | 首屋达成数/总席次 | 首屋未达成数 | 首屋达成者中位时间(s) | 末30s吞楼席次样本/总席次 | 末30s有吞楼的不同席位索引数/模式席位数 | 末30s有吞楼局数/相关局数 | 该角色末30s吞楼均/场 |');
  out('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const cs of catStats) {
    const roles: Role[] = cs.cat.ai > 0 ? ['script', 'ai'] : ['script'];
    for (const role of roles) {
      const rows = cs.seats.filter((s) => s.role === role);
      const reached = rows.filter((s) => s.firstBuildingFrame !== null);
      const times = reached.map((s) => s.firstBuildingSec).filter((x): x is number => x !== null);
      const last30Rows = rows.filter((s) => s.buildingsEatenLast30 > 0);
      const distinctIdx = new Set(last30Rows.map((s) => s.seat)).size;
      const runsWith = new Set(last30Rows.map((s) => s.runId)).size;
      out(`| ${cs.cat.id} | ${role === 'script' ? '脚本' : 'AI'} | ${reached.length}/${rows.length} | ${rows.length - reached.length} | ${fmt(median(times), 1)} | ${last30Rows.length}/${rows.length} | ${distinctIdx}/${cs.cat.slots} | ${runsWith}/${cs.runs.length} | ${fmt(sum(rows.map((s) => s.buildingsEatenLast30)) / Math.max(1, cs.runs.length), 2)} |`);
    }
  }
  out();
  out('| 模式 | 局数 | 90s→终局名次变动席次/总席次 | 场均名次变动席位数 | 有排名变动局数/总局数 | 冠军分差中位数(第1-第2, 120s) | 冠军分差均值 |');
  out('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const cs of catStats) {
    const changed = cs.seats.filter((s) => s.rank90 !== s.rank120).length;
    const runsAny = cs.runs.filter((r) => r.rankChanges90to120 > 0).length;
    const gaps = cs.runs.map((r) => r.top1Gap120);
    out(`| ${cs.cat.id} | ${cs.runs.length} | ${changed}/${cs.seats.length} | ${fmt(mean(cs.runs.map((r) => r.rankChanges90to120)), 2)} | ${runsAny}/${cs.runs.length} | ${fmt(median(gaps), 0)} | ${fmt(mean(gaps), 0)} |`);
  }
  out();
  out('| 模式 | 角色 | 90s→终局名次变动席次/该角色总席次 | 占比 | 该角色场均变动席位数 | 有该角色变动的局数/相关局数 | 该角色夺冠局数 | 该角色夺冠局冠军分差中位数 |');
  out('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const cs of catStats) {
    const roles: Role[] = cs.cat.ai > 0 ? ['script', 'ai'] : ['script'];
    for (const role of roles) {
      const rows = cs.seats.filter((s) => s.role === role);
      const changed = rows.filter((s) => s.rank90 !== s.rank120);
      const runsWith = new Set(changed.map((s) => s.runId)).size;
      const champRuns = cs.runs.filter((r) => r.seats.some((s) => s.champion && s.role === role));
      out(`| ${cs.cat.id} | ${role === 'script' ? '脚本' : 'AI'} | ${changed.length}/${rows.length} | ${fmtPct(changed.length, rows.length)} | ${fmt(changed.length / Math.max(1, cs.runs.length), 2)} | ${runsWith}/${cs.runs.length} | ${champRuns.length} | ${fmt(median(champRuns.map((r) => r.top1Gap120)), 0)} |`);
    }
  }
  out();
  {
    const e = catStats.find((c) => c.cat.id === '8h')!;
    const eRows = e.seats.filter((s) => s.role === 'script');
    const eReached = eRows.filter((s) => s.firstBuildingFrame !== null);
    const eTimes = eReached.map((s) => s.firstBuildingSec).filter((x): x is number => x !== null);
    const eLast30 = eRows.filter((s) => s.buildingsEatenLast30 > 0);
    const eChanged = eRows.filter((s) => s.rank90 !== s.rank120);
    const eRunsLast30 = new Set(eLast30.map((s) => s.runId)).size;
    const eRunsChanged = new Set(eChanged.map((s) => s.runId)).size;
    const eGaps = e.runs.map((r) => r.top1Gap120);
    out(`- **8 人局聚焦**：首屋达成 ${eReached.length}/${eRows.length}、未达成 ${eRows.length - eReached.length}，达成者中位时间 ${fmt(median(eTimes), 1)}s；最后 30 秒吞楼的席次样本 ${eLast30.length}/${eRows.length}（场均 ${fmt(sum(eRows.map((s) => s.buildingsEatenLast30)) / e.runs.length, 2)} 栋），涉及不同席位索引 ${new Set(eLast30.map((s) => s.seat)).size}/${e.cat.slots}，有该行为的局数 ${eRunsLast30}/${e.runs.length}；90s→终局名次变动 ${eChanged.length}/${eRows.length} 席、有变动的局数 ${eRunsChanged}/${e.runs.length}；冠军分差中位数 ${fmt(median(eGaps), 0)}（均值 ${fmt(mean(eGaps), 0)}）。`);
    const mx = catStats.find((c) => c.cat.id === '2h6ai')!;
    const roleBrief = (role: Role) => {
      const rows = mx.seats.filter((s) => s.role === role);
      const reached = rows.filter((s) => s.firstBuildingFrame !== null);
      const times = reached.map((s) => s.firstBuildingSec).filter((x): x is number => x !== null);
      const last30 = rows.filter((s) => s.buildingsEatenLast30 > 0);
      const changed = rows.filter((s) => s.rank90 !== s.rank120);
      return `${role === 'script' ? '脚本' : 'AI'} 首屋 ${reached.length}/${rows.length}（中位 ${fmt(median(times), 1)}s）、末30s吞楼 ${last30.length}/${rows.length} 席样本（${new Set(last30.map((s) => s.runId)).size}/${mx.runs.length} 局）、90s→终局名次变动 ${changed.length}/${rows.length}`;
    };
    out(`- **2 脚本 + 6 AI 分角色对照**：${roleBrief('script')}；${roleBrief('ai')}。`);
  }
  out();

  out('## 5. 逐种子结果（各席轮换平均）');
  out();
  out('| 种子 | 2H 终余楼占比 / 互吞场均 | 2H+6AI 终余楼占比 / 互吞场均 / 3箱同席场次 | 8H 终余楼占比 / 互吞场均 / 连死场均 |');
  out('| --- | --- | --- | --- |');
  for (const l of layouts) {
    const cells: string[] = [];
    for (const cid of ['2h', '2h6ai', '8h'] as CategoryId[]) {
      const rs = runs.filter((r) => r.seed === l.seed && r.category === cid);
      const remainPct = mean(rs.map((r) => (r.initialBuildings > 0 ? (r.buildingsEnd / r.initialBuildings) * 100 : 0)));
      const he = mean(rs.map((r) => r.holeEats));
      if (cid === '2h') cells.push(`${fmt(remainPct, 1)}% / ${fmt(he, 2)}`);
      else if (cid === '2h6ai') cells.push(`${fmt(remainPct, 1)}% / ${fmt(he, 2)} / ${rs.filter((r) => r.allThreeSameWinner).length}/${rs.length}`);
      else cells.push(`${fmt(remainPct, 1)}% / ${fmt(he, 2)} / ${fmt(mean(rs.map((r) => r.rapidRedeaths)), 2)}`);
    }
    out(`| ${l.seed} | ${cells.join(' | ')} |`);
  }
  out();

  // ---- 汇总（供规则审计与结论共用） ----
  const s2 = catStats.find((c) => c.cat.id === '2h')!;
  const s26 = catStats.find((c) => c.cat.id === '2h6ai')!;
  const s8 = catStats.find((c) => c.cat.id === '8h')!;
  const catSummary = (cs: CategoryStats) => {
    const rs = cs.runs;
    const init = sum(rs.map((r) => r.initialBuildings));
    const at90 = sum(rs.map((r) => r.buildingsAt90));
    const last30 = sum(rs.map((r) => r.buildingsEatenLast30));
    const end = sum(rs.map((r) => r.buildingsEnd));
    const eatenDistinct = sum(rs.map((r) => r.initialBuildingsEatenDistinct));
    const crates = rs.flatMap((r) => r.goldCrates);
    const taken = crates.filter((c) => c.taken);
    return {
      endRemainPct: init > 0 ? (end / init) * 100 : 0,
      at90RemainPct: init > 0 ? (at90 / init) * 100 : 0,
      eatenPct: init > 0 ? (eatenDistinct / init) * 100 : 0,
      at90Mean: at90 / rs.length,
      last30PerRun: last30 / rs.length,
      deathsPerRun: sum(rs.map((r) => r.totalDeaths)) / rs.length,
      holeEatsPerRun: sum(rs.map((r) => r.holeEats)) / rs.length,
      zeroHoleEatRuns: rs.filter((r) => r.holeEats === 0).length,
      rapidPerRun: sum(rs.map((r) => r.rapidRedeaths)) / rs.length,
      takeRate: taken.length / Math.max(1, crates.length),
      uniqueWinners: mean(rs.map((r) => r.uniqueGoldWinners)),
      allSamePct: (rs.filter((r) => r.allThreeSameWinner).length / rs.length) * 100,
      rank1Share: taken.length ? (taken.filter((c) => c.winnerRankBefore === 1).length / taken.length) * 100 : 0,
      within2s: taken.length ? (taken.filter((c) => (c.delayFrames ?? Infinity) <= 40).length / taken.length) * 100 : 0,
      delayMedian: median(taken.map((c) => (c.delayFrames ?? 0) / TICK_RATE)),
      goldShare: sum(rs.map((r) => r.goldTotalScore)) / Math.max(1, sum(rs.map((r) => r.totalScoreAll))) * 100,
      adjChampChangePct: (rs.filter((r) => r.adjustedChampionChanged).length / rs.length) * 100,
      maxLevelPct: (cs.seats.filter((s) => s.maxLevelFrame !== null).length / Math.max(1, cs.seats.length)) * 100,
      firstBuildingPct: (cs.seats.filter((s) => s.firstBuildingFrame !== null).length / Math.max(1, cs.seats.length)) * 100,
      top1Gap120: mean(rs.map((r) => r.top1Gap120)),
      top1Gap85: mean(rs.map((r) => r.top1Gap85)),
      rankChanges85to120: mean(rs.map((r) => r.rankChanges85to120)),
      rankChanges90to120: mean(rs.map((r) => r.rankChanges90to120)),
      champLead85Pct: (rs.filter((r) => r.finalChampionRank1At85).length / rs.length) * 100,
      champLead90Pct: (rs.filter((r) => r.finalChampionRank1At90).length / rs.length) * 100,
    };
  };
  const a2 = catSummary(s2);
  const a26 = catSummary(s26);
  const a8 = catSummary(s8);
  const pm2 = aggregatePair(s2.runs);
  const seatEarly = (cs: CategoryStats, role: Role) => {
    const vals: number[] = [];
    for (let seat = 0; seat < cs.cat.slots; seat++) {
      const rows = cs.seats.filter((s) => s.role === role && s.seat === seat);
      if (rows.length) vals.push(mean(rows.map((s) => s.score30)));
    }
    return vals;
  };

  // ---- 规则审计 ----
  const violations = runs.flatMap((r) => r.ruleViolations.map((v) => `${r.id}: ${v}`));
  const previewBad = runs.filter((r) => r.goldPreviewEvents !== 1).length;
  const spawnBad = runs.filter((r) => r.goldSpawnEvents !== 1).length;
  out('## 6. 规则与设计对照审计');
  out();
  out(`- 运行时断言覆盖：金箱预告/落地帧与数量、金箱奖励 ${GOLD_CRATE_SCORE}/倍率 1、互吞奖励 ${OPPONENT_EAT_SCORE}/不受倍率与连击、被吞不扣分、复活延迟 ${RESPAWN_DELAY_FRAMES} 帧/保护 ${PROTECT_FRAMES} 帧/半径 ${RESPAWN_RADIUS_FACTOR}、结算帧 ${LAST_FRAME}（共 ${FRAME_COUNT} 帧）、吞楼/金箱事件与结算计数一致、名次与冠军标记。`);
  out(`- 违规/不一致事件：${violations.length ? violations.slice(0, 12).join('；') + (violations.length > 12 ? ` … 共 ${violations.length} 条` : '') : '0 条'}；金箱预告事件异常场次 ${previewBad}，落地事件异常场次 ${spawnBad}。`);
  const ruleNotes: string[] = [];
  if (ngDistinct <= 1) ruleNotes.push('“每房更换地图种子/每房布局有实质差异”：当前种子只改变金箱落点（见第 2 节）。');
  const worstSpawn = layouts
    .flatMap((l) => l.spawnStats.map((sp) => ({ seed: l.seed, sp })))
    .sort((a, b) => a.sp.edible8 - b.sp.edible8 || a.seed - b.seed)[0];
  if (Math.min(...allEdible8) === 0 || Math.max(...allEdible8) > Math.max(1, Math.min(...allEdible8)) * 1.8) {
    const s8SeatValsForNote = seatEarly(s8, 'script');
    ruleNotes.push(`“出生区附近备有同等分值的小件/每处出生区有成长路径”（设计对照）：各出生点 8 格可吃数范围 ${Math.min(...allEdible8)}~${Math.max(...allEdible8)}，最多/最少 ${fmt(Math.max(...allEdible8) / Math.max(1, Math.min(...allEdible8)), 1)} 倍；最少为种子 ${worstSpawn.seed} 出生点 #${worstSpawn.sp.index + 1} 的 ${worstSpawn.sp.edible8} 个。同榜观察：2H 两席 30s 均分 ${fmt(mean(s2.seats.filter((s) => s.seat === 0).map((s) => s.score30)), 0)} vs ${fmt(mean(s2.seats.filter((s) => s.seat === 1).map((s) => s.score30)), 0)}，8H 各席 30s 均分最高/最低 ${fmt(Math.max(...s8SeatValsForNote) / Math.max(1, Math.min(...s8SeatValsForNote)), 2)} 倍。两者相关不等于出生资源是唯一原因，需消融验证。`);
  }
  if (Math.min(...goldMinAll) < 12) ruleNotes.push(`“三个相距较远的路口”：存在最近间距 ${fmt(Math.min(...goldMinAll), 1)} 的种子，建议复核落点池间距。`);
  if (allIssues.length) ruleNotes.push(`布局静态检查发现 ${allIssues.length} 条问题：${allIssues.slice(0, 5).join('；')}。`);
  const maxGoldShare = Math.max(a2.goldShare, a26.goldShare, a8.goldShare);
  const maxAdjChampPct = Math.max(a2.adjChampChangePct, a26.adjChampChangePct, a8.adjChampChangePct);
  if (maxGoldShare < 5 || maxAdjChampPct < 5) {
    const avgChampFinal = mean(runs.flatMap((r) => r.seats.filter((st) => st.champion).map((st) => st.finalScore)));
    ruleNotes.push(`“每箱奖励相当于两栋普通住宅的分数/领先者守点与继续吞楼取舍/复活小洞追分”（设计对照）：实测金箱分仅占全场总分 ${fmt(a2.goldShare, 1)}% / ${fmt(a26.goldShare, 1)}% / ${fmt(a8.goldShare, 1)}%（2H / 2H+6AI / 8H），静态扣除金箱分后冠军变化 ${fmt(a2.adjChampChangePct, 1)}% / ${fmt(a26.adjChampChangePct, 1)}% / ${fmt(a8.adjChampChangePct, 1)}% 的场次；终分前二差均值达 ${fmt(a2.top1Gap120, 0)} / ${fmt(a26.top1Gap120, 0)} / ${fmt(a8.top1Gap120, 0)}。单箱固定 ${GOLD_CRATE_SCORE} 分（三箱 ${GOLD_CRATE_SCORE * 3} 分）相对本轮冠军均分 ${fmt(avgChampFinal, 0)} 占比很小，在本基线中难以改变冠军归属。`);
  }
  if (Math.max(a2.at90RemainPct, a26.at90RemainPct, a8.at90RemainPct) < 15) {
    ruleNotes.push(`“最后 30 秒：领先者要在守点和继续吞楼之间选择”（设计对照）：90s 时建筑剩余 ${fmt(a2.at90RemainPct, 1)}% / ${fmt(a26.at90RemainPct, 1)}% / ${fmt(a8.at90RemainPct, 1)}%（场均约 ${fmt(a2.at90Mean, 1)} / ${fmt(a26.at90Mean, 1)} / ${fmt(a8.at90Mean, 1)} 栋），最后 30 秒吞楼场均 ${fmt(a2.last30PerRun, 1)} / ${fmt(a26.last30PerRun, 1)} / ${fmt(a8.last30PerRun, 1)} 栋；在本脚本高分吞楼路线下，末段“继续吞楼”的空间很小。`);
  }
  if (pm2.runs > 0 && pm2.bothMaxPct > 30 && a2.holeEatsPerRun < 0.5) {
    ruleNotes.push(`“截住对手能得分/互吞与复活”（设计对照）：2H 双活帧中双方均最高级（同半径 ${MAX_RADIUS}）占 ${fmt(pm2.bothMaxPct, 1)}%，半径差达到 ${HOLE_EAT_RATIO} 倍的帧占 ${fmt(pm2.radiusPct, 2)}%，场均 ≤8 格近距相遇 ${fmt(pm2.episodesMean, 2)} 次、实际互吞 ${fmt(a2.holeEatsPerRun, 2)} 次/场；这是脚本高分寻食+规避策略下的观察，不构成“必须强制互吞”的设计结论。`);
  }
  ruleNotes.push(`运行时配置备注：AI 名册 speed 范围 ${Math.min(...aiSpeeds)}~${Math.max(...aiSpeeds)}，低于 MOVE_MODEL.baseSpeed=${MOVE_MODEL.baseSpeed}（Match 内 AI 移速另含半径项，未在本报告硬编码公式）；2 真人+6AI 中脚本与 AI 表现差异与该配置同时存在，不能仅凭本实验归因，如需确认可做同速消融。`);
  for (const n of ruleNotes) out(`- ${n}`);
  out();

  // ---- 结论与建议 ----
  out('## 7. 基线实测解读与可选实验方向');
  out();
  out('> 以下为旧版快照基线（Baseline）数据的解读与可选实验方向，不是必须执行的生产改动；是否强化互吞、延长对局目标等取决于产品目标。');
  out();
  const baselineSamePct = (cs: CategoryStats) => (cs.cat.slots === 2 ? 25 : 100 / (cs.cat.slots * cs.cat.slots));
  const baselineRank1Pct = (cs: CategoryStats) => 100 / cs.cat.slots;
  const avgChampFinal = mean(runs.flatMap((r) => r.seats.filter((st) => st.champion).map((st) => st.finalScore)));

  out('### 金箱是否被同一领先者全拿');
  out(`- 同席全取：2H ${fmt(a2.allSamePct, 1)}%（2 人随机基线约 ${fmt(baselineSamePct(s2), 1)}%）/ 2H+6AI ${fmt(a26.allSamePct, 1)}%（8 席随机约 ${fmt(baselineSamePct(s26), 1)}%）/ 8H ${fmt(a8.allSamePct, 1)}%；拿箱前为当时第 1 名的箱占比 ${fmt(a2.rank1Share, 1)}% / ${fmt(a26.rank1Share, 1)}% / ${fmt(a8.rank1Share, 1)}%（席内均匀基线 ${fmt(baselineRank1Pct(s2), 1)}% / ${fmt(baselineRank1Pct(s26), 1)}% / ${fmt(baselineRank1Pct(s8), 1)}%）；场均取得 ${fmt(a2.takeRate * 3, 2)} / ${fmt(a26.takeRate * 3, 2)} / ${fmt(a8.takeRate * 3, 2)} 箱；落地 2 秒内取得占比 ${fmt(a2.within2s, 1)}% / ${fmt(a26.within2s, 1)}% / ${fmt(a8.within2s, 1)}%，拿箱延迟中位 ${fmt(a2.delayMedian, 1)} / ${fmt(a26.delayMedian, 1)} / ${fmt(a8.delayMedian, 1)} 秒。`);
  const allTakeEvidence = [s2, s26, s8].some((cs, i) => {
    const a = [a2, a26, a8][i];
    return a.allSamePct >= Math.max(35, baselineSamePct(cs) * 2) || a.rank1Share >= 60;
  });
  if (allTakeEvidence) {
    out('- **基线观察：存在同一席位集中包揽三箱的迹象**（按全取同席与当时第 1 名占比阈值）。若希望增加后段变数，可测试每人最多 1 箱、落点远离当时领先者或调整预告提前量，并复测后来者追分机会。');
  } else {
    const rankElevated = a26.rank1Share > baselineRank1Pct(s26) * 1.5 || a8.rank1Share > baselineRank1Pct(s8) * 1.5;
    out(`- **基线观察：未发现“金箱一出就被同一领先者全拿”。** 2H 同席全取 ${fmt(a2.allSamePct, 1)}%，2H+6AI 与 8H 为 ${fmt(a26.allSamePct, 1)}% / ${fmt(a8.allSamePct, 1)}%。${rankElevated ? `8 席房中单箱更常被当时第 1 名拿到（2H+6AI ${fmt(a26.rank1Share, 1)}%、8H ${fmt(a8.rank1Share, 1)}%，高于均匀基线 ${fmt(baselineRank1Pct(s26), 1)}%），但未形成一人包圆。` : ''} 本轮更突出的现象是**落地即被取走**：8H 有 ${fmt(a8.within2s, 1)}% 的金箱在落地 2 秒内被取走、中位延迟 ${fmt(a8.delayMedian, 1)} 秒；这与脚本会在预告后前往落点等待的策略一致（是否真人同样如此需另行测试）。若希望落地后仍有争夺，可测试缩短预告提前量（当前 ${(GOLD_SPAWN_FRAME - GOLD_PREVIEW_FRAME) / TICK_RATE} 秒）或调整落点距离，而不是默认限制拿箱人数。`);
  }
  out();

  out('### 两人房是否太空 / 八人房是否过挤（仅就基线脚本策略而言）');
  out(`- 2H：全场吞掉建筑 ${fmt(a2.eatenPct, 1)}%，90s 剩 ${fmt(a2.at90RemainPct, 1)}% 建筑，120s 剩 ${fmt(a2.endRemainPct, 1)}%；场均互吞 ${fmt(a2.holeEatsPerRun, 2)} 次（${a2.zeroHoleEatRuns}/${s2.runs.length} 场为 0）、死亡 ${fmt(a2.deathsPerRun, 2)} 次；场均金箱取得 ${fmt(a2.takeRate * 3, 2)}/3。`);
  out(`- 8H：全场吞掉建筑 ${fmt(a8.eatenPct, 1)}%，90s 剩 ${fmt(a8.at90RemainPct, 1)}%，120s 剩 ${fmt(a8.endRemainPct, 1)}%；场均互吞 ${fmt(a8.holeEatsPerRun, 2)} 次、死亡 ${fmt(a8.deathsPerRun, 2)} 次、连死 ${fmt(a8.rapidPerRun, 2)} 次；被吞过的席位样本 ${fmt((s8.seats.filter((s) => s.deaths > 0).length / Math.max(1, s8.seats.length)) * 100, 1)}%；首屋达成 ${fmt(a8.firstBuildingPct, 1)}%、最高级达成 ${fmt(a8.maxLevelPct, 1)}%；120s 前二分差中位数 ${fmt(median(s8.runs.map((r) => r.top1Gap120)), 0)}；85s 时终冠军已第 1 的场次占 ${fmt(a8.champLead85Pct, 1)}%。`);
  const aiRows = s26.seats.filter((s) => s.role === 'ai');
  const aiFirstPct = (aiRows.filter((s) => s.firstBuildingFrame !== null).length / Math.max(1, aiRows.length)) * 100;
  const aiMaxPct = (aiRows.filter((s) => s.maxLevelFrame !== null).length / Math.max(1, aiRows.length)) * 100;
  out(`- 2H+6AI：全场吞掉建筑 ${fmt(a26.eatenPct, 1)}%、90s 剩 ${fmt(a26.at90RemainPct, 1)}%，120s 剩 ${fmt(a26.endRemainPct, 1)}%；场均死亡 ${fmt(a26.deathsPerRun, 2)} 次、连死 ${fmt(a26.rapidPerRun, 2)} 次；最高级达成 ${fmt(a26.maxLevelPct, 1)}%；AI 席位首屋达成 ${fmt(aiFirstPct, 1)}% / 最高级 ${fmt(aiMaxPct, 1)}%（见 4.1，差异与 AI 名册速度参数同时存在，未做同速消融）。`);
  const twoHMaxSecs = s2.seats.map((s) => s.maxLevelSec).filter((x): x is number => x !== null);
  const twoHMaxPct = (s2.seats.filter((s) => s.maxLevelFrame !== null).length / Math.max(1, s2.seats.length)) * 100;
  if (a2.endRemainPct > 40) {
    out(`- **基线观察：2 人房地图剩余建筑较多**（120s 仍剩 ${fmt(a2.endRemainPct, 1)}% 建筑未动）。若希望提高消耗速度，可测试为 2 人房按人数压缩可玩面积或加快前期成长，并复测首屋/最高级时间。`);
  } else {
    let diag2: string;
    let advice2: string;
    const noMeet = pm2.episodesMean === 0 || pm2.zeroEpisodeRuns === pm2.runs;
    const lockAfterMax = pm2.bothMaxPct > 30;
    if (noMeet) {
      diag2 = `根本没碰面（${pm2.runs} 场中 ${pm2.zeroEpisodeRuns} 场无 ≤8 格相遇）`;
      advice2 = '② 仅当设计目标希望增加遭遇时，可小步测试缩小 2 人房可玩边界或设置中央高价值点；0 互吞本身不是缺陷证据；';
    } else if (lockAfterMax) {
      diag2 = `两种因素并存：① 后半段缺少互吞半径条件——双活帧中 ${fmt(pm2.bothMaxPct, 1)}% 双方都已满级（同半径 ${MAX_RADIUS}、比值 1.0），半径差达到 ${HOLE_EAT_RATIO} 倍的帧占 ${fmt(pm2.radiusPct, 2)}%（主要在前半段）；② 前半段也未形成吞噬——场均 ≤8 格近距相遇 ${fmt(pm2.episodesMean, 2)} 次、${pm2.zeroEpisodeRuns}/${pm2.runs} 场完全没靠近到 8 格内，≤8 格帧占 ${fmt(pm2.within8Pct, 2)}%，进入可吞距离的帧占 ${fmt(pm2.inRangePct, 2)}%（单场最小中心距均 ${fmt(pm2.minDistMean, 1)}）。即既有“都满级时半径相同无法互吞”，也有“实际近距离接触不足/脚本规避”，不能归因于地图空旷`;
      advice2 = `② 仅当设计目标希望提高 2H 互吞互动时，才值得把“延后满级/调整成长曲线”作为候选实验（2H 脚本最高级达成率 ${fmt(twoHMaxPct, 1)}%、满级均时 ${fmt(mean(twoHMaxSecs), 1)}s；达最高级后双方同为 ${MAX_RADIUS} 半径，半径比 1.0 < ${HOLE_EAT_RATIO}）；互吞是可选得分手段，本基线不据此要求强制互吞，若以吞楼/金箱竞速为目标 0 互吞可接受；`;
    } else if (pm2.radiusPct >= 1 && a2.holeEatsPerRun < 0.5) {
      diag2 = `存在可互吞半径窗口（双活帧 ${fmt(pm2.radiusPct, 2)}% 达到 ${HOLE_EAT_RATIO} 倍，其中无保护 ${fmt(pm2.unprotectedPct, 2)}%，已入可吞距离 ${fmt(pm2.inRangePct, 2)}%）且场均近距相遇 ${fmt(pm2.episodesMean, 2)} 次，但实际互吞仍为 0；与脚本优先规避、不主动狩猎的策略一致`;
      advice2 = `② 该窗口下 0 互吞是脚本策略结果，应先让真人复测追逐/反打意愿；不应把 0 互吞直接解读为必须强制互吞；`;
    } else {
      diag2 = `场均近距相遇 ${fmt(pm2.episodesMean, 2)} 次、可互吞帧占 ${fmt(pm2.radiusPct, 2)}%、实际可吞距离帧占 ${fmt(pm2.inRangePct, 2)}%、实际互吞 ${fmt(a2.holeEatsPerRun, 2)} 次/场`;
      advice2 = '② 结合近距相遇与半径条件继续观察；互吞为可选得分方式；';
    }
    out(`- **基线观察：2 人房主要表现为建筑消耗快、互吞为 0，不能据此判定“地图太空”**：${fmt(a2.eatenPct, 1)}% 建筑被吞、90s 只剩 ${fmt(a2.at90Mean, 1)} 栋，${s2.runs.length} 场中 ${a2.zeroHoleEatRuns} 场互吞为 0，终冠军有 ${fmt(a2.champLead85Pct, 1)}% 在 85s 已领先。**0 互吞不能直接判定地图空旷，也不意味着必须强制互吞**（本脚本优先寻食与规避、不主动狩猎）；帧级统计显示：${diag2}。可选实验方向：① 若希望最后 30 秒仍有“吞楼 vs 守箱”取舍，可做建筑总量上调或中期成长放缓的梯度测试（观察 90s 剩余建筑从当前 ${fmt(a2.at90RemainPct, 1)}% 向 15%~25% 靠近）；${advice2}③ 用真人复测确认追逐意愿与互吞表现（见局限）。`);
  }
  const seatDeathPct8 = (s8.seats.filter((s) => s.deaths > 0).length / Math.max(1, s8.seats.length)) * 100;
  const overcrowded8 = a8.deathsPerRun > 3 || a8.rapidPerRun > 0.3 || seatDeathPct8 > 30;
  const growthStrapped8 = a8.maxLevelPct < 60 || a8.firstBuildingPct < 70 || a8.at90RemainPct < 15;
  if (overcrowded8) {
    out(`- **基线观察：8 人房出现较高互吞/死亡或连死**（场均互吞/死亡 ${fmt(a8.deathsPerRun, 2)} 次、连死 ${fmt(a8.rapidPerRun, 2)} 次、死亡席位 ${fmt(seatDeathPct8, 1)}%、90s 剩余建筑 ${fmt(a8.at90RemainPct, 1)}%、最高级达成 ${fmt(a8.maxLevelPct, 1)}%）。若希望缓解，可做复活保护（当前 ${PROTECT_FRAMES} 帧）、复活点远离威胁权重、出生点间距等梯度实验，并复测连死。`);
  } else if (growthStrapped8) {
    out(`- **基线观察：8 人房不是高死亡型拥挤，而是“发育受限 + 建筑较早清空（分数/等级分化大）”**：场均互吞/死亡 ${fmt(a8.deathsPerRun, 2)} 次、连死 ${fmt(a8.rapidPerRun, 2)} 次、被吞过的席位 ${fmt(seatDeathPct8, 1)}%，物理冲突不密集；但首屋未达 ${fmt(100 - a8.firstBuildingPct, 1)}%、最高级达成 ${fmt(a8.maxLevelPct, 1)}%、90s 剩余建筑 ${fmt(a8.at90RemainPct, 1)}%、120s 前二分差中位数 ${fmt(median(s8.runs.map((r) => r.top1Gap120)), 0)}，且出生点 30s 均分最高/最低 ${fmt((() => { const v = seatEarly(s8, 'script'); return Math.max(...v) / Math.max(1, Math.min(...v)); })(), 2)} 倍。该结果来自高分吞楼+规避脚本，不能直接代表真人；若希望改善追赶体验，可做以下可选梯度实验：① 出生点资源/开局发育均衡（当前 8 格可吃数范围 ${Math.min(...allEdible8)}~${Math.max(...allEdible8)}，需消融验证是否为主因）；② 建筑/小件总量或中期成长曲线，按 90s 剩余建筑 15%~25%、最高级达成 ≥60%、首屋达成 ≥70% 作为观察区间；③ 若后续版本出现高连死，再单独测试复活保护（当前 ${PROTECT_FRAMES} 帧）等对抗参数；④ 用真人复测狩猎/截胡与真实体验。`);
  } else {
    out(`- 8 人房未出现明显高死亡或发育受限：90s 剩余建筑 ${fmt(a8.at90RemainPct, 1)}%、场均死亡 ${fmt(a8.deathsPerRun, 2)}、连死 ${fmt(a8.rapidPerRun, 2)}、最高级达成 ${fmt(a8.maxLevelPct, 1)}%。`);
  }
  out();

  out('### 出生公平、早期成长与金箱分权重');
  const spawnRatio = Math.max(...allEdible8) / Math.max(1, Math.min(...allEdible8));
  const s8seat30 = seatEarly(s8, 'script');
  const s8ratio = Math.max(...s8seat30) / Math.max(1, Math.min(...s8seat30));
  const s2seat30 = seatEarly(s2, 'script');
  out(`- 出生资源差异：8 格可吃数最多/最少 = ${fmt(spawnRatio, 1)} 倍（${Math.min(...allEdible8)}~${Math.max(...allEdible8)}）；2H 两席 30s 均分 ${fmt(s2seat30[0] ?? NaN, 0)} vs ${fmt(s2seat30[1] ?? NaN, 0)}；8H 各席 30s 均分最高/最低 = ${fmt(s8ratio, 2)} 倍（${fmt(Math.min(...s8seat30), 0)}~${fmt(Math.max(...s8seat30), 0)}）。${spawnRatio > 1.8 || s8ratio > 1.5 ? `出生资源与早期成长差异同时存在（相关不等于因果，需消融）；若希望改善开局公平，可测试统一各出生点 4~8 格内小件数量与分值档位（当前最少为种子 ${worstSpawn.seed} 出生点 #${worstSpawn.sp.index + 1} 的 ${worstSpawn.sp.edible8} 个），并逐出生点验证不依赖道具的前期成长路径。` : '出生点早期成长差异在可接受范围，但仍建议对每个种子保留逐出生点成长校验。'}`);
  out(`- 金箱分权重：全场金箱分占总分 ${fmt(a2.goldShare, 1)}% / ${fmt(a26.goldShare, 1)}% / ${fmt(a8.goldShare, 1)}%（2H / 2H+6AI / 8H）；静态扣除金箱分后冠军变化场次占比 ${fmt(a2.adjChampChangePct, 1)}% / ${fmt(a26.adjChampChangePct, 1)}% / ${fmt(a8.adjChampChangePct, 1)}%，名次变化席位数/场 ${fmt(mean(s2.runs.map((r) => r.adjustedRankChanges)), 2)} / ${fmt(mean(s26.runs.map((r) => r.adjustedRankChanges)), 2)} / ${fmt(mean(s8.runs.map((r) => r.adjustedRankChanges)), 2)}（静态计分对照，非路线反事实）。`);
  if (maxGoldShare > 25 || maxAdjChampPct > 35) {
    out('- **基线观察：金箱分权重偏高**；若希望降低单一目标对总分的影响，可测试下调单箱分值或改为追赶型收益，并复测 90s 后名次变动。');
  } else if (maxGoldShare < 5 || maxAdjChampPct < 5) {
    const targetLo = Math.max(GOLD_CRATE_SCORE + 1, Math.round((avgChampFinal * 0.02) / 100) * 100);
    const targetHi = Math.max(targetLo, Math.round((avgChampFinal * 0.04) / 100) * 100);
    out(`- **基线观察：金箱分权重低**：单箱固定 ${GOLD_CRATE_SCORE} 分（三箱 ${GOLD_CRATE_SCORE * 3} 分）仅占全场总分约 ${fmt((a2.goldShare + a26.goldShare + a8.goldShare) / 3, 1)}%，而本轮冠军均分 ${fmt(avgChampFinal, 0)}、终分前二差均值 ${fmt(a2.top1Gap120, 0)} / ${fmt(a26.top1Gap120, 0)} / ${fmt(a8.top1Gap120, 0)}。若设计上希望金箱能影响末段追分，可把“单箱约当前冠军均分的 2%~4%（本轮约 ${targetLo}~${targetHi} 分）”作为起点做梯度测试，或保留 ${GOLD_CRATE_SCORE} 分并增加按分差的追赶机制；同时复测静态扣分后冠军变化率与 90s→终局名次变动，并观察是否需要“每人最多 1 箱/落点远离领先者”防止扩大差距。若设计目标只是提供额外争夺点而非决定冠军，当前低权重也可接受。`);
  } else {
    out('- 金箱分权重处于中间区间，未单独主导胜负；建议继续观察扣分后名次变化与末段名次变动是否匹配设计预期。');
  }
  out(`- 最后 30 秒节奏：三类房 90s 剩余建筑 ${fmt(a2.at90RemainPct, 1)}% / ${fmt(a26.at90RemainPct, 1)}% / ${fmt(a8.at90RemainPct, 1)}%，末 30s 场均吞楼 ${fmt(a2.last30PerRun, 1)} / ${fmt(a26.last30PerRun, 1)} / ${fmt(a8.last30PerRun, 1)} 栋；85s 领先者最终夺冠的场次占 ${fmt(a2.champLead85Pct, 1)}% / ${fmt(a26.champLead85Pct, 1)}% / ${fmt(a8.champLead85Pct, 1)}%，85→120s 名次变动 ${fmt(a2.rankChanges85to120, 2)} / ${fmt(a26.rankChanges85to120, 2)} / ${fmt(a8.rankChanges85to120, 2)} 席/场。${Math.max(a2.at90RemainPct, a26.at90RemainPct, a8.at90RemainPct) < 15 ? '在本脚本高分吞楼路线下，90s 时建筑已接近清空；若希望最后 30 秒同时存在吞楼、守箱与名次变化，可做建筑总量上调或中期成长放缓的梯度实验（以 90s 剩余建筑 15%~25% 为观察目标）。' : '末段仍有一定建筑与名次变化空间。'}`);
  out();

  // ---- 局限 ----
  out('## 8. 局限');
  out();
  out('- **高分路线与规避策略局限**：脚本按分值/成长/连击/双倍/金箱选择高分路线，并在危险时优先规避，不主动追猎更小的洞。因此低互吞/低死亡、建筑快速清空、金箱落地即被取走等现象都带有该策略印记；结果不能直接外推为真人行为，也不构成“必须强制互吞”或“必须增加死亡”的依据。');
  out('- **互吞是可选得分手段**：规则中吞楼、金箱、互吞都可得分；本报告不把 0 互吞或低互吞解读为设计缺陷或必须强制互吞。若产品目标是休闲竞速，0 互吞可以接受；若目标是强化对抗互动，应另设真人实验与对抗型脚本验证。');
  out('- 真人席位由确定性输入脚本占据，虽然具备有限视野、思考频率、躲危险、寻食与绕障，但不具备真人情绪、语音协作、误导/反追击心理与学习适应；结果是“脚本代理下的玩法评估”，不能当作真人胜率或真人体验的直接测量。');
  out(`- 每个种子只做循环轮换席位（每名参与者遍历每个席位一次），不是所有排列的完整枚举；结论受限于这 ${SEEDS.length} 个固定种子与本次源码版本（见第 1 节哈希）。`);
  out('- 扣除金箱分后的排名是静态计分对照，不是路线/行为反事实重跑。');
  out('- 金箱是全局预告目标，脚本对金箱的感知不受普通食物视野半径限制；且脚本在预告后会主动前往落点并原地等待（脚本策略），这会压低拿箱延迟；真人可能选择继续吞楼而不守点，具体延迟与归属统计见 4.5。');
  out(`- 2 真人+6AI 中 AI 名册 speed 参数低于 MOVE_MODEL.baseSpeed（详见第 1 节运行时配置），且 AI 不读取脚本内部状态；该类别用于观察混合房动态，不是纯真人 8 人代理，脚本与 AI 差异也未做同速消融。`);
  out(isBaseline ? '- 本报告为显式 `--baseline` 标记的旧版快照基线，服务端并行调参后的生产版本须以相同脚本重新运行后对比；不要把基线数值当作当前生产结果。' : '- 本报告为普通运行结果；若与已保留的基线对比，请结合第 1 节源码哈希与运行时配置确认差异来源。');
  out();
  return L.join('\n');
}

// ---------------------------------------------------------------------------
// 主入口：动态加载真实 layout / match，受阻时写明确的阻塞报告
// ---------------------------------------------------------------------------

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const REPORT_PATH = path.join(REPO_ROOT, 'docs/mp-balance.md');
const JSON_OUT_PATH = path.join(os.tmpdir(), 'bh-mp-balance-results.json');

function buildBlockedReport(errorText: string): string {
  const firstLines = errorText.split('\n').slice(0, 12).join('\n');
  return [
    '# 好友房多人玩法平衡评估报告（当前受阻，未产出对局数据）',
    '',
    '> 本文件由 `cd server && node --import tsx test/mp-balance.ts` 生成。当前真实模块加载或调用失败，脚本已停止，**没有伪造或估算任何对局数据**。',
    '',
    '## 复跑命令',
    '',
    '```bash',
    'cd server && node --import tsx test/mp-balance.ts',
    '```',
    '',
    '## 受阻位置与原始错误',
    '',
    '- 入口：`server/test/mp-balance.ts` 动态导入 `../src/layout` 的 `buildRoundLayout(seed)` 与 `../src/match` 的 `Match`，并调用 `Match.stepFrame`。',
    '- 错误原文：',
    '',
    '```text',
    firstLines,
    '```',
    '',
    '## 测试口径',
    '',
    `- 固定 ${SEEDS.length} 个种子：\`${SEEDS.join(', ')}\`；三类房间（2 脚本真人、2 脚本真人+6 AI、8 脚本真人），同一地图轮换全部席位。`,
    '- 脚本真人只提交归一化移动方向，有限视野与有限思考频率，具备危险规避、寻食与卡滞绕行；与 `Match` 内置 AI 区分。',
    '- 输出：完整报告覆盖本文件；原始逐场 JSON 写入系统临时目录的 `bh-mp-balance-results.json`（报告不记录机器专属路径）。',
    '',
  ].join('\n');
}

export interface CliOptions {
  baseline: boolean;
  overwriteBaseline: boolean;
  outPath: string | null;
  maxSeeds: number | null;
  jsonPath: string | null;
  help: boolean;
}

const CLI_USAGE = [
  '用法: node --import tsx test/mp-balance.ts [选项]',
  '  --baseline              显式将本次报告标记为旧版快照基线（顶部/正文带基线标记）',
  '  --overwrite-baseline    允许普通运行覆盖已有基线标记的 docs/mp-balance.md',
  '  --out <路径>            显式指定报告输出路径（会按显式意图写入该路径）',
  '  --max-seeds <n>         仅运行前 n 个固定种子（小批量验证用；默认全部）',
  '  --json <路径>           显式指定原始 JSON 输出路径（默认系统临时目录）',
  '  -h, --help              显示本帮助',
].join('\n');

export function parseCliArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    baseline: false,
    overwriteBaseline: false,
    outPath: null,
    maxSeeds: null,
    jsonPath: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--baseline') opts.baseline = true;
    else if (a === '--overwrite-baseline') opts.overwriteBaseline = true;
    else if (a === '--out' && i + 1 < argv.length) opts.outPath = path.resolve(argv[++i]);
    else if (a === '--json' && i + 1 < argv.length) opts.jsonPath = path.resolve(argv[++i]);
    else if (a === '--max-seeds' && i + 1 < argv.length) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 1) opts.maxSeeds = Math.min(SEEDS.length, Math.floor(n));
    } else if (a === '--help' || a === '-h') opts.help = true;
  }
  return opts;
}

function isBaselineReport(filePath: string): boolean {
  try {
    const head = fs.readFileSync(filePath, 'utf8').slice(0, 800);
    if (head.includes('<!-- mp-balance:baseline -->')) return true;
    const firstHeading = head.split('\n').find((line) => line.startsWith('# ')) ?? '';
    return firstHeading.includes('（基线）');
  } catch {
    return false;
  }
}

function resolveReportPath(opts: CliOptions): { mdPath: string; redirected: boolean } {
  const target = opts.outPath ?? REPORT_PATH;
  if (!opts.outPath && isBaselineReport(target) && !opts.baseline && !opts.overwriteBaseline) {
    return { mdPath: path.join(os.tmpdir(), 'bh-mp-balance-report.md'), redirected: true };
  }
  return { mdPath: target, redirected: false };
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    console.log(CLI_USAGE);
    return;
  }
  let buildRoundLayout: ((seed: number) => RoundLayout) | null = null;
  let MatchCtor: typeof Match | null = null;
  try {
    const layoutMod = await import('../src/layout');
    if (typeof layoutMod.buildRoundLayout !== 'function') {
      throw new Error('server/src/layout.ts 未导出 buildRoundLayout(seed)');
    }
    buildRoundLayout = layoutMod.buildRoundLayout as (seed: number) => RoundLayout;
  } catch (err) {
    await writeBlocked(err, 'layout', opts);
    return;
  }
  try {
    const matchMod = await import('../src/match');
    if (typeof matchMod.Match !== 'function') {
      throw new Error('server/src/match.ts 未导出 Match');
    }
    MatchCtor = matchMod.Match as typeof Match;
  } catch (err) {
    await writeBlocked(err, 'match', opts);
    return;
  }

  const hashFile = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex').slice(0, 16);
  const balancePath = path.join(REPO_ROOT, 'server/src/balance.ts');
  const meta: RunMeta = {
    layoutTsSha256: hashFile(path.join(REPO_ROOT, 'server/src/layout.ts')),
    matchTsSha256: hashFile(path.join(REPO_ROOT, 'server/src/match.ts')),
    mapgenTsSha256: hashFile(path.join(REPO_ROOT, 'src/game/sim/mapgen.ts')),
    constantsTsSha256: hashFile(path.join(REPO_ROOT, 'src/game/sim/constants.ts')),
    protocolTsSha256: hashFile(path.join(REPO_ROOT, 'shared/protocol.ts')),
    balanceTsSha256: fs.existsSync(balancePath) ? hashFile(balancePath) : null,
    baseline: opts.baseline,
  };
  const seedsToRun = opts.maxSeeds ? SEEDS.slice(0, opts.maxSeeds) : SEEDS;
  console.log(`[mp-balance] 开始：${seedsToRun.length} 个种子 × ${CATEGORIES.length} 类房间，在线程内离线调用真实 Match（${opts.baseline ? '显式基线标记 --baseline' : '普通运行'}）`);
  const layouts: LayoutLog[] = [];
  const runs: RunResult[] = [];
  const layoutCache = new Map<number, { layout: RoundLayout; log: LayoutLog; nav: LayoutNav }>();
  for (let si = 0; si < seedsToRun.length; si++) {
    const seed = seedsToRun[si];
    const layout = buildRoundLayout(seed);
    const probeSeats: MatchSeatConfig[] = [0, 1].map((i) => {
      const c = PLAYER_COLORS[i % PLAYER_COLORS.length];
      return {
        playerId: `probe_${i}`,
        name: `probe_${i}`,
        isHuman: false,
        colorId: c.id,
        colorA: c.colorA,
        colorB: c.colorB,
        colorC: c.colorC,
        ai: { aggression: 0.5, caution: 0.5, speed: 1 },
      };
    });
    const probeMatch = new MatchCtor({ roomId: 'mp-balance-probe', matchId: `probe-${seed}`, seed, layout, seats: probeSeats });
    const initialStates = probeMatch.getEntityStates();
    const log = analyzeLayout(seed, layout, initialStates);
    const nav = new LayoutNav(layout);
    layouts.push(log);
    layoutCache.set(seed, { layout, log, nav });
    for (const cat of CATEGORIES) {
      for (let rot = 0; rot < cat.slots; rot++) {
        runs.push(runMatch({ layout, layoutLog: log, nav, MatchCtor, category: cat, seed, rotation: rot }));
      }
    }
    console.log(`[mp-balance] 种子 ${si + 1}/${seedsToRun.length}（${seed}）完成，累计 ${runs.length} 场`);
  }

  const md = buildReport(layouts, runs, meta);
  const { mdPath, redirected } = resolveReportPath(opts);
  fs.mkdirSync(path.dirname(mdPath), { recursive: true });
  fs.writeFileSync(mdPath, md, 'utf8');

  const catStats = CATEGORIES.map((c) => groupCategory(runs, c));
  const raw = {
    kind: 'mp-balance-raw-v1',
    command: 'cd server && node --import tsx test/mp-balance.ts' + (opts.baseline ? ' --baseline' : ''),
    options: opts,
    meta,
    config: {
      seeds: seedsToRun,
      categories: CATEGORIES,
      personas: PERSONAS,
      frames: LAST_FRAME + 1,
      tickRate: TICK_RATE,
      constants: {
        goldCrateScore: GOLD_CRATE_SCORE,
        opponentEatScore: OPPONENT_EAT_SCORE,
        houseBaseScore: HOUSE_BASE_SCORE,
        goldPreviewFrame: GOLD_PREVIEW_FRAME,
        goldSpawnFrame: GOLD_SPAWN_FRAME,
        startRadius: NET_START_RADIUS,
        maxLevel: MAX_LEVEL,
        buildingKinds: [...BUILDING_KINDS],
      },
    },
    layouts,
    runs,
    ruleViolations: runs.flatMap((r) => r.ruleViolations.map((v) => `${r.id}: ${v}`)),
    summary: catStats.map((cs) => ({
      category: cs.cat.id,
      runs: cs.runs.length,
      seats: cs.seats.length,
      meanChampionScore: mean(cs.seats.filter((s) => s.champion).map((s) => s.finalScore)),
      meanTop1Gap120: mean(cs.runs.map((r) => r.top1Gap120)),
      meanHoleEatsPerRun: mean(cs.runs.map((r) => r.holeEats)),
      meanDeathsPerRun: mean(cs.runs.map((r) => r.totalDeaths)),
    })),
  };
  const jsonPath = opts.jsonPath ?? JSON_OUT_PATH;
  fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
  fs.writeFileSync(jsonPath, JSON.stringify(raw), 'utf8');
  console.log(`[mp-balance] 报告已写入 ${mdPath}`);
  if (redirected) {
    console.log('[mp-balance] 已检测到现有报告为基线文档，普通运行默认不覆盖它（改写临时报告路径）；确需覆盖请显式传 --overwrite-baseline 或 --out。');
  }
  console.log(`[mp-balance] 原始 JSON（${fs.statSync(jsonPath).size} bytes）写入 ${jsonPath}`);
  for (const s of raw.summary) {
    console.log(
      `[mp-balance] ${s.category}: runs=${s.runs} 冠军均分=${fmt(s.meanChampionScore, 0)} 120s前二差=${fmt(s.meanTop1Gap120, 0)} 场均互吞=${fmt(s.meanHoleEatsPerRun, 2)} 场均死亡=${fmt(s.meanDeathsPerRun, 2)}`,
    );
  }
  if (raw.ruleViolations.length > 0) {
    console.warn(`[mp-balance] 规则审计发现 ${raw.ruleViolations.length} 条问题，详见报告第 6 节`);
  }
}

async function writeBlocked(err: unknown, stage: 'layout' | 'match', opts: CliOptions): Promise<void> {
  const e = err instanceof Error ? err : new Error(String(err));
  const text = `${e.name}: ${e.message}\n${e.stack ?? ''}`;
  const md = buildBlockedReport(text);
  const { mdPath, redirected } = resolveReportPath(opts);
  fs.mkdirSync(path.dirname(mdPath), { recursive: true });
  fs.writeFileSync(mdPath, md, 'utf8');
  try {
    fs.writeFileSync(
      path.join(os.tmpdir(), 'bh-mp-balance-blocked.json'),
      JSON.stringify({ stage, error: text, command: 'cd server && node --import tsx test/mp-balance.ts' }, null, 2),
      'utf8',
    );
  } catch {
    // 忽略临时目录写入失败
  }
  console.error(`[mp-balance] 受阻于 ${stage} 模块加载，未运行任何对局、未伪造数据。`);
  console.error(`[mp-balance] 原因：${e.name}: ${e.message}`);
  console.error(`[mp-balance] 已写入受阻说明：${mdPath}`);
  if (redirected) console.error('[mp-balance] 现有基线报告未被覆盖（默认不覆盖基线；确需覆盖请显式传 --overwrite-baseline 或 --out）。');
  process.exitCode = 1;
}

const isDirectRun =
  process.argv[1] !== undefined &&
  (path.resolve(process.argv[1]) === __filename || path.resolve(process.argv[1]) === path.resolve(__dirname, 'mp-balance.ts'));

if (isDirectRun) {
  main(process.argv.slice(2)).catch((err) => {
    console.error('[mp-balance] 未捕获错误：', err);
    process.exitCode = 1;
  });
}
