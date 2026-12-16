// 好友房多人平衡调优参数与纯函数（仅影响成长曲线与 AI 决策/速度）。
// 所有席位共享同一套成长公式；AI 参数对所有 AI 席位（含补位与接管）一致。
// 不涉及：协议、移动模型、互吞/复活/倍率/金箱/计分仲裁。

import { MAX_RADIUS, growthArea } from '../../src/game/sim/constants';
import { NET_START_RADIUS, type EntityKind } from '../../shared/protocol';

export const MP_BALANCE = {
  /** 低半径吃普通小件的成长加成：r<=初始半径时乘以此值，随半径升高线性回落到 1。 */
  smallGrowthBoostMax: 2.05,
  smallGrowthBoostEndRadius: 2.85,
  /**
   * 吃楼（house/building/tall/landmark，含重建的中档楼 building 与高塔 tall）的成长系数。
   * 相对单机仍有 45% 抑制以避免连续吃楼无限滚大，但明显高于旧的 0.16，吃楼手感更清晰。
   */
  buildingGrowthFactor: 0.55,
  /** AI 移动速度加成（所有 AI 席位一致；仍低于真人速度基线）。 */
  aiSpeedBonus: 0.9,
  aiRadiusSpeed: 0.28,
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

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** 联机权威成长：在单机 growthArea 基础上叠加小件低半径追赶与吃楼抑制。 */
export function balancedGrowthArea(defSize: number, kind: EntityKind, currentRadius: number): number {
  let area = growthArea(defSize);
  if (SMALL_FOOD_KINDS.has(kind)) {
    const span = MP_BALANCE.smallGrowthBoostEndRadius - NET_START_RADIUS;
    const t = span > 1e-6 ? clamp((MP_BALANCE.smallGrowthBoostEndRadius - currentRadius) / span, 0, 1) : 0;
    area *= 1 + (MP_BALANCE.smallGrowthBoostMax - 1) * t;
  } else if (BUILDING_KINDS.has(kind)) {
    area *= MP_BALANCE.buildingGrowthFactor;
  }
  return area;
}

/** AI 移动速度（线性叠加在单机 AI 基础速度上）。 */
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
