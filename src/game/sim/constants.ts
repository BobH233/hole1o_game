import type { GameMode, PickupType } from './types';

export const FIXED_DT = 1 / 60;

/** Isometric camera azimuth shared by the renderer and the screen-relative input mapper. */
export const CAMERA_AZIMUTH = 0.72;

export const ROUND_DURATION: Record<GameMode, number> = {
  race: 120,
  landmark: 110,
};

export const START_RADIUS = 0.92;
export const MIN_RADIUS = 1.05;
export const MAX_RADIUS = 5.45;
export const EAT_RATIO = 1.0;
/** Area gained is a power curve so bigger meals stay meaningful without snowballing the whole city. */
export const GROWTH_COEF = 0.23;
export const GROWTH_POWER = 1.68;
export function growthArea(size: number): number {
  return GROWTH_COEF * Math.pow(size, GROWTH_POWER);
}

export const HOLE_GROWTH_FACTOR = 0.16;
export const HOLE_EAT_BASE_POINTS = 360;
export const HOLE_EAT_SCORE_PCT = 0.12;
export const HOLE_EAT_POINTS_CAP = 900;

export const HOLE_EAT_RATIO = 1.16;
export const PLAYER_RESPAWN_DELAY = 2.4;
export const AI_RESPAWN_DELAY = 5.0;
export const PLAYER_RESPAWN_FACTOR = 0.68;
export const AI_RESPAWN_FACTOR = 0.74;
export const PLAYER_SHIELD_TIME = 4.0;
export const AI_SHIELD_TIME = 4.5;

export const PLAYER_BASE_SPEED = 8.8;
export const PLAYER_RADIUS_SPEED = 0.42;
export const PLAYER_ACCEL = 62;
export const PLAYER_DECEL = 50;
export const BOOST_FACTOR = 1.62;

export const MAGNET_DURATION = 9;
export const BOOST_DURATION = 5.5;
export const DOUBLE_DURATION = 11;
export const PICKUP_DURATION: Record<PickupType, number> = {
  magnet: MAGNET_DURATION,
  boost: BOOST_DURATION,
  double: DOUBLE_DURATION,
};
export const PICKUP_RESPAWN_DELAY = 11;
export const PICKUP_COLLECT_RADIUS = 1.05;
export const MAGNET_RANGE_BASE = 8.4;
export const MAGNET_RANGE_PER_RADIUS = 2.2;

export const COMBO_WINDOW = 3.0;
export const GOLD_RUSH_START = 45;
export const GOLD_RUSH_DURATION = 16;
export const GOLD_RUSH_MULTIPLIER = 2;
export const GOLD_CRATE_SCORE = 300;
export const GOLD_CRATE_SIZE = 1.75;

export const WORLD_BOUNDS = {
  minX: -57,
  maxX: 76,
  minZ: -47.8,
  maxZ: 47.8,
};

export const LEVELS = [
  { min: 0, name: '小不点' },
  { min: 1.45, name: '街角新星' },
  { min: 2.35, name: '小屋克星' },
  { min: 3.3, name: '楼房终结者' },
  { min: 4.1, name: '城市主宰' },
] as const;

export const MAX_LEVEL = LEVELS.length - 1;

export function levelForRadius(r: number): number {
  let level = 0;
  for (let i = 0; i < LEVELS.length; i++) {
    if (r + 1e-6 >= LEVELS[i].min) level = i;
  }
  return level;
}

export function comboMultiplier(combo: number): number {
  return Math.min(5, 1 + Math.floor(combo / 2));
}
