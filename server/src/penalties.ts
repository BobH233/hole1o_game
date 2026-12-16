// 多人限定惩罚道具的权威参数与判定辅助（P01/P02/P04/P07/P08/P09/P10）。
//
// 计时统一为帧（20Hz）：untilTick 为 EXCLUSIVE 截止帧，效果在 frame < untilTick 时有效。
// 服务器在帧间确认目标时传入当前已处理帧号，Match 会从下一个未处理帧开始计时。

import { TICK_RATE, type EntityDef } from '../../shared/protocol';
import type { PenaltyEffect, PenaltyId } from '../../shared/party';
import { EAT_RATIO } from '../../src/game/sim/constants';

export const PENALTY_DURATION_FRAMES: Record<PenaltyId, number> = {
  P01: 3 * TICK_RATE, // 视野变暗 3 秒
  P02: Math.round(0.8 * TICK_RATE), // 定身 0.8 秒（16 帧）
  P04: 3 * TICK_RATE, // 糖浆路面至多 3 秒
  P07: 4 * TICK_RATE, // 消化不良至多 4 秒
  P08: 4 * TICK_RATE, // 迷雾导航 4 秒
  P09: 4 * TICK_RATE, // 尾巴漏糖持续 4 秒
  P10: 3 * TICK_RATE, // 纸箱伪装 3 秒
};

export const P04_SPEED_FACTOR = 0.75;
export const P04_TURN_MIN_COS = 1e-6;

export const P07_CLEAR_ITEMS = 3;
export const P07_SMALL_PROP_MAX_SIZE = 0.92 * EAT_RATIO;

export const P09_DISTANCE_PER_CANDY = 3;
export const P09_MAX_CANDIES = 4;
export const P09_CANDY_DURATION_FRAMES = 3 * TICK_RATE;
export const P09_CANDY_SCORE = 5;

const EPS = 1e-9;

export function isPenaltyId(kind: unknown): kind is PenaltyId {
  return typeof kind === 'string' && Object.prototype.hasOwnProperty.call(PENALTY_DURATION_FRAMES, kind);
}

/** P07 期间唯一可吞的普通小物：无路线的 prop 且尺寸不超过 0.92 × EAT_RATIO。 */
export function isP07AllowedProp(def: EntityDef): boolean {
  return def.kind === 'prop' && !def.routeId && def.size <= P07_SMALL_PROP_MAX_SIZE + EPS;
}

/** 运行时效果：公开字段与 shared PenaltyEffect 一致，额外保存实现所需的内部进度。 */
export interface PenaltyEffectRuntime extends PenaltyEffect {
  targetIndex: number;
  /** P04：施加时的移动方向基准（用于检测 90° 主动转向）。 */
  turnDirX?: number;
  turnDirZ?: number;
  /** P09：效果期间累计移动距离与已生成糖果数。 */
  distance?: number;
  spawned?: number;
}
