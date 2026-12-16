// ---------------------------------------------------------------------------
// Small, physically separate scenery objects that used to be baked into the
// static world meshes or into a larger prop model (umbrella towel/cooler,
// boardwalk lamp-posts, pier bollards/posts, beach shells/grass/starfish,
// park flower clumps, grass daisies and sweet-plaza candy stones).
//
// They are now real individual entities: each has its own stable id, eat
// threshold, collision footprint, score, growth, disappearance and view. All
// coordinates/orientations/heights are derived from the original static
// render formulas so the scene stays visually identical.
// ---------------------------------------------------------------------------

import { BLOCKS, PARK_HUB, PARK_POND, PLAY_BOUNDS, VIEW_WORLD, type BlockDef } from './layout';

export const SMALL_DECOR_VARIANTS = [
  'beach_towel',
  'beach_cooler',
  'beach_shell',
  'starfish',
  'grass_tuft',
  'boardwalk_post',
  'pier_bollard',
  'pier_post',
  'park_flower',
  'grass_daisy',
  'candy_stone',
] as const;

export type SmallDecorVariant = (typeof SMALL_DECOR_VARIANTS)[number];

const SMALL_DECOR_VARIANT_SET = new Set<string>(SMALL_DECOR_VARIANTS);

/** True for the tiny scenery props that must stay out of supply/renewal pools. */
export function isSmallDecorVariant(variant: string): boolean {
  return SMALL_DECOR_VARIANT_SET.has(variant);
}

export interface SmallDecorMeta {
  /** Eat threshold rank (swappable when hole radius >= size). */
  size: number;
  score: number;
  /** Footprint radius for spacing / validation checks. */
  solidR: number;
  color: string;
  color2?: string;
  accent?: string;
}

export const SMALL_DECOR_META: Record<SmallDecorVariant, SmallDecorMeta> = {
  beach_towel: { size: 0.46, score: 10, solidR: 0.3, color: '#fff1c1', color2: '#ff7a6e' },
  beach_cooler: { size: 0.34, score: 8, solidR: 0.24, color: '#36c8c8', color2: '#fff6e8' },
  beach_shell: { size: 0.18, score: 2, solidR: 0.09, color: '#ffb1c8' },
  starfish: { size: 0.3, score: 4, solidR: 0.24, color: '#ff8c69', color2: '#ffb38f' },
  grass_tuft: { size: 0.32, score: 3, solidR: 0.16, color: '#78c96f' },
  boardwalk_post: { size: 0.4, score: 5, solidR: 0.15, color: '#fff1da', color2: '#ffe066' },
  pier_bollard: { size: 0.45, score: 6, solidR: 0.22, color: '#334f86', color2: '#ffd166' },
  pier_post: { size: 0.62, score: 10, solidR: 0.36, color: '#fff0d8', color2: '#ff8b72' },
  park_flower: { size: 0.22, score: 2, solidR: 0.16, color: '#ff8fb1', accent: '#4fbf77' },
  grass_daisy: { size: 0.14, score: 1, solidR: 0.07, color: '#fff7ec' },
  candy_stone: { size: 0.28, score: 3, solidR: 0.15, color: '#ff8fb1' },
};

export interface SmallDecorSpec {
  variant: SmallDecorVariant;
  x: number;
  z: number;
  rotY: number;
  color: string;
  color2?: string;
  accent?: string;
}

const TAU = Math.PI * 2;

function spec(
  variant: SmallDecorVariant,
  x: number,
  z: number,
  rotY = 0,
  color?: string,
  color2?: string,
  accent?: string,
): SmallDecorSpec {
  const meta = SMALL_DECOR_META[variant];
  return {
    variant,
    x,
    z,
    rotY,
    color: color ?? meta.color,
    color2: color2 ?? meta.color2,
    accent: accent ?? meta.accent,
  };
}

// ---- Boardwalk miniature lamp-posts (old baseWorld tinyDecor) --------------
export const BOARDWALK_POSTS: readonly SmallDecorSpec[] = (() => {
  const out: SmallDecorSpec[] = [];
  for (let z = -50; z <= 50; z += 10) {
    if (Math.abs(z - 35.2) < 8.5) continue;
    out.push(spec('boardwalk_post', 59.2, z));
  }
  return out;
})();

// ---- Pier mooring bollards + stone edge posts ------------------------------
// All 7 seaward bollards are individual swallowable props. The three original
// seaward-most points would sit just beyond PLAY_BOUNDS.maxX (x up to ~77.35),
// so those are pulled slightly inward along their own ray from the pier centre
// to stay inside the playable bound with a 0.3m margin, preserving the arc
// angle, pier placement and clear spacing (~1.6m+ between neighbours).
export const PIER_BOLLARDS: readonly SmallDecorSpec[] = (() => {
  const p = VIEW_WORLD.pier;
  const capX = PLAY_BOUNDS.maxX - 0.3;
  const out: SmallDecorSpec[] = [];
  for (let i = 0; i < 7; i++) {
    const a = -1.25 + i * 0.42;
    let x = p.x + Math.cos(a) * (p.r - 0.45);
    let z = p.z + Math.sin(a) * (p.r - 0.45);
    if (x > capX) {
      const scale = (capX - p.x) / (x - p.x);
      x = capX;
      z = p.z + (z - p.z) * scale;
    }
    out.push(spec('pier_bollard', x, z));
  }
  return out;
})();

export const PIER_POSTS: readonly SmallDecorSpec[] = (() => {
  const p = VIEW_WORLD.pier;
  const out: SmallDecorSpec[] = [];
  for (const s of [-1, 1]) out.push(spec('pier_post', p.x - 4.9, p.z + s * 1.9));
  return out;
})();

// ---- Beach shells, grass tufts and starfish --------------------------------
export const BEACH_DECOR: readonly SmallDecorSpec[] = (() => {
  const beach = VIEW_WORLD.beach;
  const out: SmallDecorSpec[] = [];
  for (let i = 0; i < 42; i++) {
    const z = -55 + ((i * 97) % 111);
    const x = 70.0 + ((i * 53) % 90) / 10;
    if (x > beach.x1 - 0.35 || Math.abs(z) > beach.z1 - 1) continue;
    if (Math.hypot(x - 72, z - 35.2) < 6.6) continue;
    if (i % 4 === 0) out.push(spec('grass_tuft', x, z));
    else out.push(spec('beach_shell', x, z, 0, i % 2 === 0 ? '#ffb1c8' : '#fff6e8'));
  }
  return out;
})();

export const STARFISH: readonly SmallDecorSpec[] = [
  spec('starfish', 74.8, -8),
  spec('starfish', 73.2, 24.5),
  spec('starfish', 74.8, 44.8),
];

// ---- Park flower clumps (old buildBlockDetails park theme) -----------------
const PARK_FLOWER_COLS = ['#ff8fb1', '#ffe066', '#fff7ec', '#b79cff'];

export function parkFlowerSpecs(): SmallDecorSpec[] {
  const b = BLOCKS.find((x) => x.id === 'B1')!;
  const cx = (b.x0 + b.x1) / 2;
  const cz = (b.z0 + b.z1) / 2;
  const out: SmallDecorSpec[] = [];
  for (let i = 0; i < 14; i++) {
    const a = i * 2.13;
    const r = 2.3 + (i % 4) * 1.15;
    const fx = cx + Math.cos(a) * r * 1.45;
    const fz = cz + Math.sin(a) * r * 0.9;
    if (Math.abs(fx - PARK_HUB.x) < 6.0 && Math.abs(fz - PARK_HUB.z) < 6.0) continue;
    if (Math.hypot(fx - PARK_POND.x, fz - PARK_POND.z) < PARK_POND.r + 0.35) continue;
    out.push(spec('park_flower', fx, fz, 0, PARK_FLOWER_COLS[i % PARK_FLOWER_COLS.length], undefined, '#4fbf77'));
  }
  return out;
}

// ---- Grass-block tiny daisies (old buildBlockDetails grass theme) ----------
const DAISY_COLS = ['#fff7ec', '#ffe37a', '#ffb1c8'];

export function grassDaisySpecs(b: Pick<BlockDef, 'x0' | 'x1' | 'z0' | 'z1'>): SmallDecorSpec[] {
  const out: SmallDecorSpec[] = [];
  for (let i = 0; i < 16; i++) {
    const fx = b.x0 + 1.8 + (((i * 37 + b.x0 * 7) % 1000) / 1000) * (b.x1 - b.x0 - 3.6);
    const fz = b.z0 + 1.8 + (((i * 61 + b.z0 * 11 + 300) % 1000) / 1000) * (b.z1 - b.z0 - 3.6);
    out.push(spec('grass_daisy', fx, fz, 0, DAISY_COLS[i % DAISY_COLS.length]));
  }
  return out;
}

// ---- Sweet-plaza candy stones (old buildBlockDetails sweet theme) ----------
const CANDY_COLS = ['#ff8fb1', '#5fd8d2', '#ffd166', '#b79cff', '#74dcc0', '#ff9f6e'];

export function candyStoneSpecs(center: { x: number; z: number }): SmallDecorSpec[] {
  const out: SmallDecorSpec[] = [];
  for (let i = 0; i < 18; i++) {
    const a = (i / 18) * TAU + 0.12;
    const r = 7.15 + (i % 2) * 0.32;
    const x = center.x + Math.cos(a) * r;
    const z = center.z + Math.sin(a) * r;
    if (Math.abs(x - center.x) < 1.6 || Math.abs(z - center.z) < 1.6) continue;
    out.push(spec('candy_stone', x, z, 0, CANDY_COLS[i % CANDY_COLS.length]));
  }
  return out;
}

// ---- Umbrella companions (old props.ts umbrella merged towel + cooler) -----
export interface UmbrellaCompanionInput {
  x: number;
  z: number;
  rotY: number;
  color: string;
  color2?: string;
}

export function umbrellaCompanionSpecs(umbrella: UmbrellaCompanionInput): SmallDecorSpec[] {
  const cos = Math.cos(umbrella.rotY);
  const sin = Math.sin(umbrella.rotY);
  const place = (lx: number, lz: number): { x: number; z: number } => ({
    x: umbrella.x + lx * cos + lz * sin,
    z: umbrella.z - lx * sin + lz * cos,
  });
  const towelPos = place(0.72, 0.28);
  const coolerPos = place(-0.48, 0.58);
  const towelCol = umbrella.color2 ?? '#fff1c1';
  return [
    spec('beach_towel', towelPos.x, towelPos.z, umbrella.rotY + 0.3, towelCol, umbrella.color),
    spec('beach_cooler', coolerPos.x, coolerPos.z, umbrella.rotY - 0.2),
  ];
}
