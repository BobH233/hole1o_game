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

// ---- Growth ---------------------------------------------------------------
// Small street food (ped/prop/tree/car, size <= 1.9) keeps its full early
// payoff on the original 1.68 power curve. Larger targets (buildings, landmarks,
// towers, freight cargo) must stay strictly more valuable as they grow: the
// softening exponent is 0.68, leaving an effective late exponent of
// GROWTH_POWER - GROWTH_DIMINISH_POWER = 1.0 (area grows linearly with size).
// The previous 1.9 softening made the late exponent negative (-0.22), so a
// tower paid less growth than a small house.
export const GROWTH_COEF = 0.23;
export const GROWTH_POWER = 1.68;
export const GROWTH_DIMINISH_START = 1.9;
export const GROWTH_DIMINISH_POWER = 0.68;
/** Growth area for a swallowed target; continuous and strictly increasing in size. */
export function growthArea(size: number): number {
  const base = GROWTH_COEF * Math.pow(size, GROWTH_POWER);
  if (size <= GROWTH_DIMINISH_START) return base;
  return base * Math.pow(GROWTH_DIMINISH_START / size, GROWTH_DIMINISH_POWER);
}

export const HOLE_GROWTH_FACTOR = 0.16;
export const HOLE_EAT_BASE_POINTS = 360;
export const HOLE_EAT_SCORE_PCT = 0.12;
export const HOLE_EAT_POINTS_CAP = 900;

export const HOLE_EAT_RATIO = 1.16;
export const PLAYER_RESPAWN_DELAY = 2.0;
export const AI_RESPAWN_DELAY = 5.0;
/** Softer death knocks: smaller size/score loss, faster return and a longer shield. */
export const PLAYER_RESPAWN_FACTOR = 0.8;
export const AI_RESPAWN_FACTOR = 0.74;
export const PLAYER_DEATH_SCORE_PENALTY = 0.12;
export const AI_DEATH_SCORE_PENALTY = 0.12;
export const PLAYER_SHIELD_TIME = 5.0;
export const AI_SHIELD_TIME = 4.5;

export const PLAYER_BASE_SPEED = 11.2;
export const PLAYER_RADIUS_SPEED = -0.38;
export const PLAYER_ACCEL = 62;
export const PLAYER_DECEL = 50;
export const BOOST_FACTOR = 1.62;

export const MAGNET_DURATION = 7;
export const BOOST_DURATION = 5;
export const DOUBLE_DURATION = 8;
export const PICKUP_DURATION: Record<PickupType, number> = {
  magnet: MAGNET_DURATION,
  boost: BOOST_DURATION,
  double: DOUBLE_DURATION,
};
export const PICKUP_RESPAWN_DELAY = 14;
export const PICKUP_COLLECT_RADIUS = 1.05;
export const MAGNET_RANGE_BASE = 8.4;
export const MAGNET_RANGE_PER_RADIUS = 2.2;

// ---- Scoring --------------------------------------------------------------
// Every hole shares the same base scoring, combo and pickup rules. Multipliers
// are multiplicative on paper but capped at MAX_MULTIPLIER so a lucky stack can
// never run the score away from the field.
export const COMBO_WINDOW = 3.0;
export const COMBO_CAP = 3;
export const DOUBLE_MULT = 2;
export const GOLD_MULT = 2;
export const MAX_MULTIPLIER = 4;
export const GOLD_RUSH_START = 45;
export const GOLD_RUSH_DURATION = 16;
export const GOLD_CRATE_SCORE = 300;
export const GOLD_CRATE_SIZE = 1.75;

// ---- Late-game public objective (race, final 30 seconds) ------------------
export const LATE_EVENT_TIME_LEFT = 30;
export const LATE_WARN_LEAD = 6;
export const CARGO_SCORE = 900;
export const CARGO_SIZE = 3.05;
export const DROP_SCORE = 160;
export const DROP_SIZE = 0.82;
export const LATE_CARGO_COUNT = 3;
export const LATE_DROP_PER_ZONE = 2;

export const WORLD_BOUNDS = {
  minX: -78,
  maxX: 76,
  minZ: -66,
  maxZ: 66,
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
  return Math.min(COMBO_CAP, 1 + Math.floor(combo / 2));
}

/** Total score multiplier shared by every hole (player and AI). */
export function scoreMultiplier(combo: number, doubleActive: boolean, goldActive: boolean): number {
  return Math.min(MAX_MULTIPLIER, comboMultiplier(combo) * (doubleActive ? DOUBLE_MULT : 1) * (goldActive ? GOLD_MULT : 1));
}

/** Multiplier shown on the HUD for active pickups / gold rush (before combo). */
export function bonusMultiplier(doubleActive: boolean, goldActive: boolean): number {
  return Math.min(MAX_MULTIPLIER, (doubleActive ? DOUBLE_MULT : 1) * (goldActive ? GOLD_MULT : 1));
}
