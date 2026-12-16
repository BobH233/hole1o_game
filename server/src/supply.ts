// 联机权威小杂物滚动补给：只回收真实地图上原本存在且被吞过的低分小 prop
// （kind=prop、size<=0.92、score<=40），不新增实体/协议字段。每 1 秒检查一次，
// 按分区枯竭程度与参加席位数小批量补给；使用独立确定性随机流，不消耗 Match 主 RNG。
// 候选位置避开 spawn/respawn/pickup/gold 驻点；补给时避开所有活洞的可吞范围与磁铁范围，
// 回到原出生位（防御挂机刷分/磁铁位移）。

import {
  MAGNET_RANGE_BASE,
  MAGNET_RANGE_PER_RADIUS,
  MAX_MATCH_SEATS,
  MIN_ROOM_HUMANS,
  type EntityDef,
  type RoundLayout,
} from '../../shared/protocol';
import { isSmallDecorVariant } from '../../src/game/sim/smallProps';

export const SUPPLY_MAX_PROP_SIZE = 0.92 + 1e-9;
/** 低分上限：正常小杂物 <=30；排除任何低体量但高分的异常道具（<=40 仍保留全部现有小杂物）。 */
export const SUPPLY_MAX_PROP_SCORE = 40;
/** 每 20 帧（1 秒）检查并最多补充一轮极少量小物，避免每帧扫全量候选。 */
export const SUPPLY_INTERVAL_FRAMES = 20;
/** 同一小物被吞后的冷却（120 帧 = 6 秒），到期后按分区预算滚动回归。 */
export const SUPPLY_COOLDOWN_FRAMES = 120;
export const SUPPLY_ZONE_COLS = 6;
export const SUPPLY_ZONE_ROWS = 5;
/** 候选原位到出生/复活/道具/金箱驻点的最小距离。 */
export const SUPPLY_ANCHOR_CLEARANCE = 2.5;
/** 活洞可吞范围外的安全余量；磁铁生效时同样避开其吸附范围。 */
export const SUPPLY_SAFE_MARGIN = 2.0;

export const SUPPLY_TARGET_BASE_FRAC = 0.1;
export const SUPPLY_TARGET_SEAT_FRAC = 0.02;
/** 6–8 席满房额外提高活跃目标（2–4 席保持原值不受影响）：8 席为 40% 活跃目标。 */
export const SUPPLY_FULL_SEAT_BOOST = 0.035;
export const SUPPLY_WAVE_PER_SEAT = 0.75;
export const SUPPLY_MAX_WAVE = 10;
export const SUPPLY_BUDGET_BASE = 1.0;
export const SUPPLY_BUDGET_PER_SEAT = 0.18;
/** 6–8 席整局预算额外抬升（2–4 席保持原倍数）：8 席为候选池 4 倍，足以覆盖满房全程且不末尾耗尽。 */
export const SUPPLY_FULL_BUDGET_BOOST = 0.39;

const EPS = 1e-9;
const EAT_REACH_FACTOR = 0.28;

function clampSeats(seats: number): number {
  const n = Number.isFinite(seats) ? Math.floor(seats) : MIN_ROOM_HUMANS;
  return Math.min(MAX_MATCH_SEATS, Math.max(MIN_ROOM_HUMANS, n));
}

/** 小杂物几何判定：kind=prop 且 size<=0.92（不含路线动态物与微型静态氛围小物）。 */
export function isSmallPropDef(def: EntityDef): boolean {
  return def.kind === 'prop' && !def.routeId && def.size <= SUPPLY_MAX_PROP_SIZE && !isSmallDecorVariant(def.variant);
}

/** 严格低分小杂物判定：kind=prop 且 size<=0.92 且 score<=40（排除 cart/sandcastle/建筑/金箱/地标等）。 */
export function isLowScorePropDef(def: EntityDef): boolean {
  return isSmallPropDef(def) && def.score <= SUPPLY_MAX_PROP_SCORE;
}

/** 单局目标活跃低分小物数（按候选池规模与参加席位数缩放）。 */
export function supplyTargetTotal(poolSize: number, seatCount: number): number {
  if (poolSize <= 0) return 0;
  const seats = clampSeats(seatCount);
  const frac =
    SUPPLY_TARGET_BASE_FRAC +
    SUPPLY_TARGET_SEAT_FRAC * seats +
    Math.max(0, seats - 4) * SUPPLY_FULL_SEAT_BOOST;
  return Math.max(1, Math.round(poolSize * frac));
}

/** 单次检查（每秒）最多补充数量：随席位数增加，但封顶保持克制。 */
export function supplyWaveBudget(seatCount: number): number {
  const seats = clampSeats(seatCount);
  const base = Math.max(1, Math.ceil(seats * SUPPLY_WAVE_PER_SEAT));
  const fullRoom = seats >= 6 ? seats + 2 : 0;
  return Math.min(SUPPLY_MAX_WAVE, Math.max(base, fullRoom));
}

/** 整局总补充数量预算（候选池的有限倍数，随席位数增加；重开新 Match 重置）。 */
export function supplyTotalBudget(poolSize: number, seatCount: number): number {
  if (poolSize <= 0) return 0;
  const seats = clampSeats(seatCount);
  const mult =
    SUPPLY_BUDGET_BASE +
    SUPPLY_BUDGET_PER_SEAT * seats +
    Math.max(0, seats - 4) * SUPPLY_FULL_BUDGET_BOOST;
  return Math.max(1, Math.round(poolSize * mult));
}

export interface SupplyEntityView {
  active: boolean;
  x: number;
  z: number;
}

export interface SupplyHoleView {
  alive: boolean;
  x: number;
  z: number;
  r: number;
  magnetUntil: number;
}

export interface SupplyActivation {
  id: string;
  x: number;
  z: number;
  rotY: number;
}

export interface SupplyTickResult {
  activated: SupplyActivation[];
}

export interface SupplyStats {
  poolSize: number;
  budget: number;
  supplied: number;
  remainingBudget: number;
  targetTotal: number;
  activeTotal: number;
  emptyZones: number;
  zoneCount: number;
}

interface Anchor {
  x: number;
  z: number;
}

export class SupplyManager {
  readonly poolSize: number;
  readonly budget: number;
  private readonly enabled: boolean;
  private readonly seatCount: number;
  private readonly defs: EntityDef[] = [];
  private readonly zoneOf: number[] = [];
  private readonly zoneCandidates: number[][] = [];
  private readonly zoneTotal: number[] = [];
  /** 0/-1 表示未排期（初始或刚补出）；>0 表示被吞后到期的补给帧。 */
  private readonly readyAt: number[] = [];
  private readonly indexById = new Map<string, number>();
  private readonly zoneCols = SUPPLY_ZONE_COLS;
  private readonly zoneRows = SUPPLY_ZONE_ROWS;
  private readonly bounds: RoundLayout['bounds'];
  private rngState: number;
  private supplied = 0;

  constructor(layout: RoundLayout, seed: number, seatCount: number, enabled = true) {
    this.enabled = enabled;
    this.bounds = layout.bounds;
    this.seatCount = clampSeats(seatCount);
    this.zoneCandidates = Array.from({ length: this.zoneCols * this.zoneRows }, () => []);
    this.zoneTotal = new Array(this.zoneCols * this.zoneRows).fill(0);
    this.rngState = ((seed >>> 0) ^ 0x85ebca6b) >>> 0 || 0x1b873593;

    const anchors: Anchor[] = [];
    for (const p of layout.initialSpawns) anchors.push({ x: p.x, z: p.z });
    for (const p of layout.respawnPoints) anchors.push({ x: p.x, z: p.z });
    for (const p of layout.pickups) anchors.push({ x: p.x, z: p.z });
    for (const p of layout.goldSpawns) anchors.push({ x: p.x, z: p.z });

    for (const def of layout.entities) {
      if (!isLowScorePropDef(def)) continue;
      let awayFromAnchors = true;
      for (const a of anchors) {
        if (Math.hypot(def.x - a.x, def.z - a.z) < SUPPLY_ANCHOR_CLEARANCE - EPS) {
          awayFromAnchors = false;
          break;
        }
      }
      if (!awayFromAnchors) continue;
      const idx = this.defs.length;
      const zone = this.zoneIndex(def.x, def.z);
      this.defs.push(def);
      this.zoneOf.push(zone);
      this.zoneCandidates[zone].push(idx);
      this.zoneTotal[zone] += 1;
      this.readyAt.push(0);
      this.indexById.set(def.id, idx);
    }
    this.poolSize = this.defs.length;
    this.budget = supplyTotalBudget(this.poolSize, this.seatCount);
  }

  private nextRand(): number {
    let t = (this.rngState = (this.rngState + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  private zoneIndex(x: number, z: number): number {
    const b = this.bounds;
    const w = b.maxX - b.minX;
    const h = b.maxZ - b.minZ;
    const cx = w > EPS ? Math.min(this.zoneCols - 1, Math.max(0, Math.floor(((x - b.minX) / w) * this.zoneCols))) : 0;
    const cz = h > EPS ? Math.min(this.zoneRows - 1, Math.max(0, Math.floor(((z - b.minZ) / h) * this.zoneRows))) : 0;
    return cz * this.zoneCols + cx;
  }

  isPoolId(id: string): boolean {
    return this.indexById.has(id);
  }

  /** 该小物被吞后记录冷却，返回计划最早回归帧（写回实体 respawnAt）；非补给池/预算耗尽返回 undefined。 */
  noteEaten(id: string, frame: number): number | undefined {
    if (!this.enabled) return undefined;
    const idx = this.indexById.get(id);
    if (idx === undefined || this.supplied >= this.budget) return undefined;
    const due = Math.ceil((frame + SUPPLY_COOLDOWN_FRAMES) / SUPPLY_INTERVAL_FRAMES) * SUPPLY_INTERVAL_FRAMES;
    this.readyAt[idx] = due;
    return due;
  }

  private zoneTargets(targetTotal: number, zones: readonly number[]): number[] {
    const out = new Array<number>(this.zoneTotal.length).fill(0);
    let remaining = targetTotal;
    const pool = zones.map((z) => ({ z, cap: this.zoneTotal[z], target: 0 }));
    let live = pool;
    while (live.length > 0 && remaining > EPS) {
      const share = remaining / live.length;
      const capped = live.filter((p) => p.cap - p.target <= share + EPS);
      if (capped.length === 0) {
        for (const p of live) p.target += share;
        break;
      }
      for (const p of capped) {
        remaining -= p.cap - p.target;
        p.target = p.cap;
      }
      live = live.filter((p) => p.target < p.cap - EPS);
    }
    for (const p of pool) out[p.z] = p.target;
    return out;
  }

  private isSafe(def: EntityDef, holes: readonly SupplyHoleView[], frame: number): boolean {
    for (const h of holes) {
      if (!h.alive) continue;
      const d = Math.hypot(def.x - h.x, def.z - h.z);
      if (d <= h.r + def.size * EAT_REACH_FACTOR + SUPPLY_SAFE_MARGIN + EPS) return false;
      if (frame < h.magnetUntil) {
        const magnet = MAGNET_RANGE_BASE + h.r * MAGNET_RANGE_PER_RADIUS + SUPPLY_SAFE_MARGIN;
        if (d <= magnet + EPS) return false;
      }
    }
    return true;
  }

  /** 仅在每 SUPPLY_INTERVAL_FRAMES 帧调用；扫描候选池一次，按分区枯竭优先滚动补充。 */
  tick(
    frame: number,
    entities: Record<string, SupplyEntityView | undefined>,
    holes: readonly SupplyHoleView[],
  ): SupplyTickResult {
    const activated: SupplyActivation[] = [];
    if (!this.enabled || this.poolSize === 0 || frame <= 0 || frame % SUPPLY_INTERVAL_FRAMES !== 0) {
      return { activated };
    }
    const remainingBudget = this.budget - this.supplied;
    if (remainingBudget <= 0) return { activated };

    const zoneCount = this.zoneCols * this.zoneRows;
    const activeByZone = new Array<number>(zoneCount).fill(0);
    let activeTotal = 0;
    for (let i = 0; i < this.defs.length; i++) {
      const st = entities[this.defs[i].id];
      if (st?.active) {
        activeByZone[this.zoneOf[i]] += 1;
        activeTotal += 1;
      }
    }
    const targetTotal = supplyTargetTotal(this.poolSize, this.seatCount);
    const gate = targetTotal * (this.seatCount >= 6 ? 1.25 : 1);
    if (activeTotal >= gate - EPS) return { activated };
    const allowZoneDeficit = activeTotal < targetTotal - EPS;
    const addCap = Math.max(1, Math.ceil(gate - activeTotal));
    const waveBudget = Math.min(supplyWaveBudget(this.seatCount), remainingBudget, addCap);
    if (waveBudget <= 0) return { activated };

    const wave = Math.floor(frame / SUPPLY_INTERVAL_FRAMES);
    const zones: number[] = [];
    for (let z = 0; z < zoneCount; z++) if (this.zoneTotal[z] > 0) zones.push(z);
    // 按可用格容量做等面积水位分配：空间密度更均匀，稀疏区域（海滩/外圈）不会长期只分到极少名额。
    const zoneTarget = this.zoneTargets(targetTotal, zones);
    const holesByZone = new Array<number>(zoneCount).fill(0);
    for (const h of holes) if (h.alive) holesByZone[this.zoneIndex(h.x, h.z)] += 1;
    // 局部资源荒：存活洞所在分区 10 格内没有活跃小物时，允许突破分区配额优先就近恢复一个（仍需安全距离）。
    const holeShort = new Array<boolean>(zoneCount).fill(false);
    for (const h of holes) {
      if (!h.alive) continue;
      const z = this.zoneIndex(h.x, h.z);
      if (holeShort[z]) continue;
      let near = false;
      for (let i = 0; i < this.defs.length; i++) {
        if (!entities[this.defs[i].id]?.active) continue;
        const def = this.defs[i];
        if (Math.hypot(def.x - h.x, def.z - h.z) <= 10 + EPS) {
          near = true;
          break;
        }
      }
      if (!near) holeShort[z] = true;
    }
    const rot = (z: number) => (((z + wave) % zoneCount) + zoneCount) % zoneCount;
    const needsMore = (z: number) =>
      holeShort[z] || (allowZoneDeficit && activeByZone[z] < zoneTarget[z] - EPS);
    const order = zones.slice().sort((a, b) => {
      const ea = activeByZone[a] === 0 ? 1 : 0;
      const eb = activeByZone[b] === 0 ? 1 : 0;
      if (ea !== eb) return eb - ea; // 空区优先
      const ha = holeShort[a] ? 2 : holesByZone[a] > 0 ? 1 : 0;
      const hb = holeShort[b] ? 2 : holesByZone[b] > 0 ? 1 : 0;
      if (ha !== hb) return hb - ha; // 相同枯竭下优先局部荒/有活洞活动的分区
      const ra = activeByZone[a] / Math.max(EPS, zoneTarget[a]);
      const rb = activeByZone[b] / Math.max(EPS, zoneTarget[b]);
      if (Math.abs(ra - rb) > EPS) return ra - rb; // 相对分区目标越枯竭越优先
      return rot(a) - rot(b); // 滚动平局，避免固定偏向低编号区
    });

    let added = 0;
    // 多轮滚动：每轮每区最多补 1 个（先补所有空区/低枯竭区，再允许同区第 2 个）。
    for (let pass = 0; pass < waveBudget && added < waveBudget; pass++) {
      let progressed = false;
      for (const z of order) {
        if (added >= waveBudget) break;
        if (!needsMore(z)) continue;
        const safe: number[] = [];
        for (const idx of this.zoneCandidates[z]) {
          const def = this.defs[idx];
          const st = entities[def.id];
          if (!st || st.active) continue;
          const ready = this.readyAt[idx];
          // 只补被吞后进入冷却并到期的对象：跳过从未被吞的 inactive 与同一波已选中的 ID（同波内尚未 active=true）。
          if (ready <= 0 || ready > frame) continue;
          if (!this.isSafe(def, holes, frame)) continue; // 避让活洞；保持到期状态，下轮洞离开即可补，不发无变化 respawnAt 广播
          safe.push(idx);
        }
        if (safe.length === 0) continue;
        let pick = safe[Math.min(safe.length - 1, Math.floor(this.nextRand() * safe.length))];
        if (holesByZone[z] > 0) {
          // 该区有活洞时，在安全距离外优先补在离活洞最近的原位（仍需移动才能吃到，防挂机）。
          let bestD = Infinity;
          for (const idx of safe) {
            const def = this.defs[idx];
            for (const h of holes) {
              if (!h.alive || this.zoneIndex(h.x, h.z) !== z) continue;
              const d = Math.hypot(def.x - h.x, def.z - h.z);
              if (d < bestD - EPS) {
                bestD = d;
                pick = idx;
              }
            }
          }
        }
        const chosen = this.defs[pick];
        this.readyAt[pick] = 0; // 同波后续轮次/后续 tick 在重新被吞前不会再被选中
        this.supplied += 1;
        added += 1;
        progressed = true;
        activeByZone[z] += 1;
        if (holeShort[z] && activeByZone[z] >= zoneTarget[z] - EPS) holeShort[z] = false;
        activated.push({ id: chosen.id, x: chosen.x, z: chosen.z, rotY: chosen.rotY });
      }
      if (!progressed) break;
    }
    return { activated };
  }

  stats(
    entities: Record<string, SupplyEntityView | undefined>,
    holes: readonly SupplyHoleView[],
  ): SupplyStats {
    const zoneCount = this.zoneCols * this.zoneRows;
    const activeByZone = new Array<number>(zoneCount).fill(0);
    let activeTotal = 0;
    for (let i = 0; i < this.defs.length; i++) {
      if (entities[this.defs[i].id]?.active) {
        activeByZone[this.zoneOf[i]] += 1;
        activeTotal += 1;
      }
    }
    let emptyZones = 0;
    for (let z = 0; z < zoneCount; z++) if (this.zoneTotal[z] > 0 && activeByZone[z] === 0) emptyZones += 1;
    return {
      poolSize: this.poolSize,
      budget: this.budget,
      supplied: this.supplied,
      remainingBudget: this.budget - this.supplied,
      targetTotal: supplyTargetTotal(this.poolSize, holes.length || this.seatCount),
      activeTotal,
      emptyZones,
      zoneCount,
    };
  }
}
