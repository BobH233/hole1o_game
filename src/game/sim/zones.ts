// ---------------------------------------------------------------------------
// Expanded-map themed zones (v3): west playground/sports strip, north market
// and south picnic/water garden, plus the boardwalk/beach end plazas.
// Pure data only (no DOM / Three.js) so layout, mapgen, renderer and tests can
// share the same rectangles, prop metadata and deterministic colour helpers.
// ---------------------------------------------------------------------------

export interface ZoneRect {
  x0: number;
  x1: number;
  z0: number;
  z1: number;
}

/** Paved/matted new-zone footprints (y top = 0.02 on land, overlays on deck/sand ends). */
export const MAP_ZONE_RECTS = {
  westSports: { x0: -77.2, x1: -69.4, z0: -57.8, z1: 57.8 },
  northMarket: { x0: -77.2, x1: 58.4, z0: -65.4, z1: -59.4 },
  southGarden: { x0: -77.2, x1: 58.4, z0: 59.4, z1: 65.4 },
  northBoardwalkEnd: { x0: 58.4, x1: 68.6, z0: -65.4, z1: -59.4 },
  southBoardwalkEnd: { x0: 58.4, x1: 68.6, z0: 59.4, z1: 65.4 },
  northBeachEnd: { x0: 68.6, x1: 75.4, z0: -65.4, z1: -59.4 },
  southBeachEnd: { x0: 68.6, x1: 75.4, z0: 59.4, z1: 65.4 },
} as const;

export type NewPropVariant =
  | 'pond'
  | 'fountain'
  | 'market_stall'
  | 'fruit_crate'
  | 'picnic_basket'
  | 'beach_ball'
  | 'skateboard'
  | 'mailbox'
  | 'ice_cart';

/** Ordered variant catalogue for the expanded-map props (all are kind:'prop'). */
export const NEW_PROP_VARIANTS: readonly NewPropVariant[] = [
  'pond',
  'fountain',
  'market_stall',
  'fruit_crate',
  'picnic_basket',
  'beach_ball',
  'skateboard',
  'mailbox',
  'ice_cart',
];

export interface NewPropMeta {
  size: number;
  solidR: number;
  /** Conservative circular clearance radius used for placement (max footprint half-extent). */
  placeR: number;
  score: number;
  radius?: number;
  length?: number;
  width?: number;
  diameter?: number;
}

/** Shared gameplay + footprint metadata; props.ts models the matching visuals. */
export const NEW_PROP_META: Record<NewPropVariant, NewPropMeta> = {
  pond: { size: 2.15, solidR: 2.1, placeR: 2.15, score: 180, radius: 2.15 },
  fountain: { size: 1.6, solidR: 1.5, placeR: 1.55, score: 180, radius: 1.55 },
  market_stall: { size: 1.35, solidR: 0.9, placeR: 1.2, score: 80, length: 2.4, width: 1.6 },
  fruit_crate: { size: 0.5, solidR: 0.41, placeR: 0.41, score: 16, width: 0.82 },
  picnic_basket: { size: 0.5, solidR: 0.42, placeR: 0.43, score: 18, width: 0.85 },
  beach_ball: { size: 0.38, solidR: 0.33, placeR: 0.33, score: 12, diameter: 0.66 },
  skateboard: { size: 0.48, solidR: 0.34, placeR: 0.5, score: 14, length: 1.0, width: 0.34 },
  mailbox: { size: 0.6, solidR: 0.3, placeR: 0.3, score: 16, width: 0.6 },
  ice_cart: { size: 1.15, solidR: 0.7, placeR: 0.9, score: 100, length: 1.8, width: 1.2 },
};

export interface NewPropPalette {
  color: string;
  color2: string;
  accent: string;
}

/** Semantic colour palettes used by mapgen (data) and the cooperating prop views. */
export const NEW_PROP_PALETTES: Record<NewPropVariant, readonly NewPropPalette[]> = {
  pond: [
    { color: '#4fc3e8', color2: '#bfeef5', accent: '#f7d9a3' },
    { color: '#3fb7d9', color2: '#d5f6fb', accent: '#f3cf98' },
  ],
  fountain: [
    { color: '#7dd9f0', color2: '#ffffff', accent: '#ffd166' },
    { color: '#64c8ec', color2: '#fff6e0', accent: '#ff9c6b' },
  ],
  market_stall: [
    { color: '#ff8b72', color2: '#fff1c1', accent: '#36c8c8' },
    { color: '#59d6c9', color2: '#ffe066', accent: '#ff8b72' },
    { color: '#ffd166', color2: '#ff8b72', accent: '#36bfc3' },
    { color: '#b79cff', color2: '#fff1c1', accent: '#ff8fb1' },
    { color: '#7fd6ff', color2: '#fff7e8', accent: '#ffd166' },
  ],
  fruit_crate: [
    { color: '#c9844d', color2: '#ff8b72', accent: '#ffd166' },
    { color: '#b87445', color2: '#ffd166', accent: '#7ee3c5' },
    { color: '#d3925a', color2: '#b79cff', accent: '#fff1c1' },
    { color: '#c27c49', color2: '#7fd6ff', accent: '#ff9c6b' },
  ],
  picnic_basket: [
    { color: '#d99a5b', color2: '#fff1c1', accent: '#ff8fb1' },
    { color: '#c9874f', color2: '#fff0d4', accent: '#59d6c9' },
    { color: '#e0a668', color2: '#fff7e8', accent: '#ffd166' },
  ],
  beach_ball: [
    { color: '#ff7a6e', color2: '#fff1c1', accent: '#36c8c8' },
    { color: '#36c8c8', color2: '#ffe066', accent: '#ff8fb1' },
    { color: '#ffd166', color2: '#ff7a6e', accent: '#7cc8ff' },
    { color: '#ff8fb1', color2: '#ffffff', accent: '#5fd8d2' },
  ],
  skateboard: [
    { color: '#5b6ee1', color2: '#ffd166', accent: '#ff8b72' },
    { color: '#ff8b72', color2: '#ffe066', accent: '#36c8c8' },
    { color: '#36bfc3', color2: '#fff1c1', accent: '#ff8fb1' },
    { color: '#b79cff', color2: '#baffea', accent: '#ffd166' },
  ],
  mailbox: [
    { color: '#334f86', color2: '#ff8b72', accent: '#fff1c1' },
    { color: '#2f9f9b', color2: '#ffe066', accent: '#fff7e8' },
    { color: '#ff6b6b', color2: '#fff1c1', accent: '#36c8c8' },
  ],
  ice_cart: [
    { color: '#ff8fb1', color2: '#fff1c1', accent: '#36c8c8' },
    { color: '#7fd6ff', color2: '#fff7e8', accent: '#ffd166' },
    { color: '#b79cff', color2: '#ffe6f0', accent: '#59d6c9' },
  ],
};

/** Small deterministic integer hash (independent of mapgen's gameplay PRNG). */
export function zoneHash(seed: number, salt: number): number {
  let h = (seed ^ Math.imul(salt + 1, 0x9e3779b1)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

export function zonePointInRect(r: ZoneRect, x: number, z: number): boolean {
  return x >= r.x0 && x <= r.x1 && z >= r.z0 && z <= r.z1;
}
