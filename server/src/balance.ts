// 好友房多人平衡调优参数与纯函数（仅影响成长曲线与 AI 决策/速度）。
// 所有席位共享同一套成长公式；AI 参数对所有 AI 席位（含补位与接管）一致。
// 不涉及：协议、移动模型、互吞/复活/倍率/金箱/计分仲裁。

import { GROWTH_DIMINISH_START, MAX_RADIUS, growthArea } from '../../src/game/sim/constants';
import { NET_START_RADIUS, type EntityKind } from '../../shared/protocol';

export const MP_BALANCE = {
  /** 低半径吃普通小件的成长加成：r<=初始半径时乘以此值，随半径升高线性回落到 1。 */
  smallGrowthBoostMax: 2.05,
  smallGrowthBoostEndRadius: 2.85,
  /**
   * 大件（>1.9）与吃楼（house/building/tall/landmark）的成长系数。
   * 相对单机仍有 45% 抑制以避免连续吃楼无限滚大，但明显高于旧的 0.16，吃楼手感更清晰。
   */
  buildingGrowthFactor: 0.55,
  /**
   * 高半径平滑衰减：r>4.35 起普通小物/普通建筑收益随半径平滑减弱，
   * 到 MAX_RADIUS=5.45 时保留 ordinaryHighRadiusMinFactor 倍；真正高塔（tall, size>=4.35）不衰减。
   */
  highRadiusDecayStart: 4.35,
  highRadiusDecayEnd: MAX_RADIUS,
  ordinaryHighRadiusMinFactor: 0.10,
  /** 真正高塔判定尺寸下限（与重建高塔最小尺寸一致）。 */
  towerGrowthMinSize: 4.35,
  /** AI 移动速度固定加成（所有 AI 席位一致；按原中等体型折算，仍低于真人速度基线）。 */
  aiSpeedBonus: 1.81,
  aiRadiusSpeed: 0,
  /** AI 决策间隔帧数（4~6 帧，更接近真人脚本的决策频率）。 */
  aiThinkBase: 4,
  aiThinkSpan: 3,
  /** AI 追击其他洞的收益权重（降低后更专注于合法可吃目标）。 */
  aiChaseWeight: 0.22,
  /** AI 加速度（原 34）。 */
  aiAccel: 42,
} as const;

const SMALL_FOOD_KINDS = new Set<EntityKind>(['ped', 'prop', 'tree', 'car']);
const BUILDING_KINDS = new Set<EntityKind>(['house', 'building', 'tall', 'landmark']);
/** 小件追赶只适用于原始小件尺寸；超过 1.9 的大 prop（如 pond 2.15）不得误吃小件加成。 */
const SMALL_FOOD_MAX_SIZE = GROWTH_DIMINISH_START;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(t: number): number {
  const x = clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
}

/** 高半径平滑衰减：r<=4.35 为 1，smoothstep 平滑降到 MAX_RADIUS 处的 minFactor。 */
export function highRadiusGrowthScale(currentRadius: number, minFactor: number): number {
  const start = MP_BALANCE.highRadiusDecayStart;
  const end = MP_BALANCE.highRadiusDecayEnd;
  if (currentRadius <= start || end <= start) return 1;
  const t = smoothstep((currentRadius - start) / (end - start));
  return 1 - (1 - minFactor) * t;
}

/** 联机权威成长：在单机 growthArea 基础上叠加小件低半径追赶、大件/吃楼抑制与高半径平滑衰减。 */
export function balancedGrowthArea(defSize: number, kind: EntityKind, currentRadius: number): number {
  let area = growthArea(defSize);
  const isSmallFood = SMALL_FOOD_KINDS.has(kind) && defSize <= SMALL_FOOD_MAX_SIZE;
  const isTrueTower = kind === 'tall' && defSize >= MP_BALANCE.towerGrowthMinSize;
  if (isTrueTower) {
    // 真正高塔保持丰厚成长，不随高半径衰减。
    return area * MP_BALANCE.buildingGrowthFactor;
  }
  if (isSmallFood) {
    const span = MP_BALANCE.smallGrowthBoostEndRadius - NET_START_RADIUS;
    const t = span > 1e-6 ? clamp((MP_BALANCE.smallGrowthBoostEndRadius - currentRadius) / span, 0, 1) : 0;
    area *= 1 + (MP_BALANCE.smallGrowthBoostMax - 1) * t;
  } else if (BUILDING_KINDS.has(kind) || defSize > SMALL_FOOD_MAX_SIZE) {
    // 普通建筑/地标与 >1.9 的大件（含 pond 等大 prop）统一走大件抑制，避免倒挂。
    area *= MP_BALANCE.buildingGrowthFactor;
  }
  return area * highRadiusGrowthScale(currentRadius, MP_BALANCE.ordinaryHighRadiusMinFactor);
}

/** AI 移动速度（线性叠加在单机 AI 基础速度上；半径项为 0，不随体型增大加速）。 */
export function balancedAISpeed(baseSpeed: number, r0: number): number {
  return baseSpeed + MP_BALANCE.aiSpeedBonus + Math.min(r0, MAX_RADIUS) * MP_BALANCE.aiRadiusSpeed;
}

/** AI 下次思考间隔（帧）。 */
export function balancedAIThinkDelay(rand01: number): number {
  return MP_BALANCE.aiThinkBase + Math.floor(rand01 * MP_BALANCE.aiThinkSpan);
}

/** AI 追击收益权重。 */
export function balancedAIChaseWeight(value: number): number {
  return value * MP_BALANCE.aiChaseWeight;
}

/** AI 加速度（每帧最大速度变化）。 */
export function balancedAIAccel(): number {
  return MP_BALANCE.aiAccel;
}
