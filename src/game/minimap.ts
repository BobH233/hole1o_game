import './minimap.css';
import { CAMERA_AZIMUTH, EAT_RATIO } from './sim/constants';
import {
  BLOCKS,
  OUTER_PARK_GROUND,
  OUTER_PARK_PATHS,
  PLAY_BOUNDS,
  ROADS_X,
  ROADS_Z,
  VIEW_WORLD,
} from './sim/layout';
import { MAP_ZONE_RECTS } from './sim/zones';
import type { EntityDef, EntityState, GameMode, HoleState, MapLayout, SimState } from './sim/types';

// ---------------------------------------------------------------------------
// Global minimap (single-player + online friend rooms).
//
// Pure helpers at the top are DOM-free so logic tests can exercise bounds,
// camera-relative projection, resource filtering, heat blurring and role
// classification directly. MinimapController owns a single small 2D canvas
// attached under #hud:
//   - base map is pre-rendered once per round/bounds/canvas size
//   - edible-resource heat is rasterised into a tiny reusable TypedArray grid
//     (and cached offscreen canvas) at ~3.5 Hz
//   - player markers are sampled at ~15 Hz
//   - layers are blitted at most once per player/heat tick; no work while hidden
//   - no per-frame layout reads, no DOM per grid cell, no extra network data
// ---------------------------------------------------------------------------

export interface MinimapBounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

export interface MinimapProjection {
  /** mapX = ax * worldX + bx * worldZ + ox (CSS pixels) */
  ax: number;
  bx: number;
  ox: number;
  /** mapY = ay * worldX + by * worldZ + oy (CSS pixels) */
  ay: number;
  by: number;
  oy: number;
  /** CSS pixels per world unit. */
  scale: number;
  size: number;
  pad: number;
  /** Half extents of the rotated bounds rectangle, in world units. */
  halfRightExtent: number;
  halfUpExtent: number;
  azimuth: number;
}

export interface MinimapSeat {
  playerId: string;
  isHuman: boolean;
  isAiFill?: boolean;
  aiControlled?: boolean;
  isSelf?: boolean;
  colorA?: string;
  colorB?: string;
}

export interface MinimapAiHoleLookup {
  [holeId: string]: { aiControlled?: boolean } | undefined;
}

export type HoleRole = 'self' | 'human' | 'ai' | 'dead';

export interface ResourceFilterContext {
  selfRadius: number;
  mode: GameMode;
  /** Whether the heat viewer is human (AI holes cannot eat landmarks in landmark mode). */
  selfIsHuman: boolean;
  online: boolean;
  /** Online gold telegraph is active: preview crates must never count as edible. */
  goldPreview: boolean;
  /** Authoritative late objective has landed (online gold active / single late drops spawned). */
  lateSpawned: boolean;
}

export interface MinimapDebugMarker {
  id: string;
  role: 'self' | 'human' | 'ai';
  color: string;
  worldX: number;
  worldZ: number;
  r: number;
  x: number;
  y: number;
}

export interface MinimapStats {
  visible: boolean;
  fog: boolean;
  size: number;
  dpr: number;
  pixelSize: number;
  cols: number;
  rows: number;
  scale: number;
  bounds: MinimapBounds;
  roundId: string;
  baseReady: boolean;
  updateCalls: number;
  activeUpdates: number;
  noWorkSkips: number;
  heatUpdates: number;
  playerUpdates: number;
  framesDrawn: number;
  baseBuilds: number;
  baseBlits: number;
  heatBlits: number;
  markerDrawOps: number;
  updateMsTotal: number;
  heatMsTotal: number;
  playerMsTotal: number;
  drawMsTotal: number;
  baseBuildMsTotal: number;
  firstActiveAt: number;
  lastActiveAt: number;
  lastHeatAt: number;
  lastPlayerAt: number;
  lastDrawAt: number;
  heatResourceCount: number;
  heatMax: number;
  heatCells: number;
  heatHasData: boolean;
  auditTotal: number;
  auditCounted: number;
  auditInactive: number;
  auditPreview: number;
  auditDormant: number;
  auditOversize: number;
  auditLandmark: number;
  markerCount: number;
  markerSelf: number;
  markerHuman: number;
  markerAi: number;
  deadHoles: number;
}

export const MINIMAP_DPR_CAP = 2;
/** ~3.57 Hz heat refresh. */
export const MINIMAP_HEAT_INTERVAL_MS = 280;
/** ~15.15 Hz player marker refresh. */
export const MINIMAP_PLAYER_INTERVAL_MS = 66;
export const MINIMAP_GRID_COLS = 56;
export const MINIMAP_GRID_ROWS_MAX = 64;
export const MINIMAP_MAX_MARKERS = 16;

export const RESOURCE_OK = 0;
export const RESOURCE_INACTIVE = 1;
export const RESOURCE_PREVIEW = 2;
export const RESOURCE_DORMANT = 3;
export const RESOURCE_OVERSIZE = 4;
export const RESOURCE_LANDMARK_RULE = 5;
export const RESOURCE_REASONS = 6;

const TAU = Math.PI * 2;
const FALLBACK_SELF_COLOR = '#ff3d9a';
const FALLBACK_AI_COLOR = '#9a6bff';

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function perfNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

// ---------------------------------------------------------------------------
// Pure helpers: bounds + camera-aligned projection
// ---------------------------------------------------------------------------

export function resolveMinimapBounds(
  bounds?: Partial<MinimapBounds> | null,
  fallback: MinimapBounds = PLAY_BOUNDS,
): MinimapBounds {
  const useFallback = (): MinimapBounds => ({
    minX: fallback.minX,
    maxX: fallback.maxX,
    minZ: fallback.minZ,
    maxZ: fallback.maxZ,
  });
  if (!bounds) return useFallback();
  const { minX, maxX, minZ, maxZ } = bounds;
  if (
    typeof minX !== 'number' ||
    typeof maxX !== 'number' ||
    typeof minZ !== 'number' ||
    typeof maxZ !== 'number' ||
    !Number.isFinite(minX) ||
    !Number.isFinite(maxX) ||
    !Number.isFinite(minZ) ||
    !Number.isFinite(maxZ) ||
    !(minX < maxX) ||
    !(minZ < maxZ)
  ) {
    return useFallback();
  }
  return { minX, maxX, minZ, maxZ };
}

function computeProjectionValues(
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
  sizeCss: number,
  padCss: number,
  azimuth: number,
): MinimapProjection {
  const w = maxX - minX;
  const h = maxZ - minZ;
  const cx = (minX + maxX) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const c = Math.cos(azimuth);
  const s = Math.sin(azimuth);
  // Ground axes matching InputController / the isometric renderer camera:
  // screen-right = (cos az, -sin az), screen-up = (-sin az, -cos az).
  const halfRightExtent = (w * Math.abs(c) + h * Math.abs(s)) * 0.5;
  const halfUpExtent = (w * Math.abs(s) + h * Math.abs(c)) * 0.5;
  const avail = Math.max(1, sizeCss - padCss * 2);
  const scale = avail / (2 * Math.max(halfRightExtent, halfUpExtent, 1e-6));
  const ax = c * scale;
  const bx = -s * scale;
  const ay = s * scale;
  const by = c * scale;
  const mid = sizeCss * 0.5;
  return {
    ax,
    bx,
    ox: mid - (cx * ax + cz * bx),
    ay,
    by,
    oy: mid - (cx * ay + cz * by),
    scale,
    size: sizeCss,
    pad: padCss,
    halfRightExtent,
    halfUpExtent,
    azimuth,
  };
}

/**
 * Fits the complete rotated playable rectangle (all four corners) inside a square
 * canvas of `sizeCss`, rotated to match the live game camera's screen orientation.
 */
export function computeMinimapProjection(
  bounds: MinimapBounds,
  sizeCss: number,
  padCss: number,
  azimuth: number = CAMERA_AZIMUTH,
): MinimapProjection {
  const b = resolveMinimapBounds(bounds);
  return computeProjectionValues(b.minX, b.maxX, b.minZ, b.maxZ, sizeCss, padCss, azimuth);
}

export function worldToMinimap(proj: MinimapProjection, x: number, z: number): { x: number; y: number } {
  return {
    x: proj.ox + proj.ax * x + proj.bx * z,
    y: proj.oy + proj.ay * x + proj.by * z,
  };
}

// ---------------------------------------------------------------------------
// Pure helpers: resource filtering + heat grid
// ---------------------------------------------------------------------------

export function resourceRejectReason(
  def: EntityDef,
  st: EntityState | undefined,
  ctx: ResourceFilterContext,
): number {
  const landed = ctx.lateSpawned === true;

  // Gold / late objective rules. The landed state wins defensively over any stale telegraph
  // flag: real friend rooms keep `goldPreview` non-null from frame 1700 onward, including
  // after frame 1800 (`goldActive`/`lateSpawned` true) and in reconnect full snapshots.
  if (def.kind === 'gold') {
    if (ctx.online) {
      if (!landed) return ctx.goldPreview ? RESOURCE_PREVIEW : RESOURCE_DORMANT;
      if (!st || !st.active) return RESOURCE_INACTIVE;
      // Authoritative online rule (server match.ts): landed + active gold is edible at ANY radius.
      return RESOURCE_OK;
    }
    // Single-player gold rush rules stay unchanged (active + real size threshold).
    if (ctx.goldPreview && !landed) return RESOURCE_PREVIEW;
    if (!st || !st.active) return RESOURCE_INACTIVE;
    if (!(def.size <= ctx.selfRadius * EAT_RATIO + 1e-9)) return RESOURCE_OVERSIZE;
    return RESOURCE_OK;
  }
  if (def.kind === 'cargo' || def.kind === 'drop') {
    if (!landed) return ctx.goldPreview ? RESOURCE_PREVIEW : RESOURCE_DORMANT;
    if (!st || !st.active) return RESOURCE_INACTIVE;
    if (!(def.size <= ctx.selfRadius * EAT_RATIO + 1e-9)) return RESOURCE_OVERSIZE;
    return RESOURCE_OK;
  }
  if (!st || !st.active) return RESOURCE_INACTIVE;
  // Landmark challenge: AI holes are not allowed to swallow landmarks; only humans see them
  // as edible heat. Race mode treats landmarks as regular high-value edible resources.
  if (def.kind === 'landmark' && ctx.mode === 'landmark' && !ctx.selfIsHuman) return RESOURCE_LANDMARK_RULE;
  // Regular entities use the simulation size threshold (size <= radius * EAT_RATIO).
  if (!(def.size <= ctx.selfRadius * EAT_RATIO + 1e-9)) return RESOURCE_OVERSIZE;
  return RESOURCE_OK;
}

export function isResourceEdible(def: EntityDef, st: EntityState | undefined, ctx: ResourceFilterContext): boolean {
  return resourceRejectReason(def, st, ctx) === RESOURCE_OK;
}

/** Relative heat weight: dense low-tier food dominates early, valuables pop late. */
export function resourceHeatWeight(def: EntityDef): number {
  switch (def.kind) {
    case 'gold':
      return 4;
    case 'cargo':
      return 3;
    case 'landmark':
      return 3.5;
    case 'drop':
      return 1.5;
    case 'tall':
    case 'building':
    case 'house':
      return 1.5;
    default:
      return 1;
  }
}

export function classifyHoleRole(
  hole: Pick<HoleState, 'id' | 'alive' | 'isHuman'>,
  selfHoleId: string,
  seats?: readonly MinimapSeat[] | null,
  aiHoles?: MinimapAiHoleLookup | null,
): HoleRole {
  if (!hole.alive) return 'dead';
  if (hole.id === selfHoleId) return 'self';
  if (seats) {
    const seat = findSeat(seats, hole.id);
    if (seat) {
      if (!seat.isHuman || seat.isAiFill || seat.aiControlled) return 'ai';
      if (aiHoles && aiHoles[hole.id]?.aiControlled === true) return 'ai';
      return 'human';
    }
  }
  return hole.isHuman ? 'human' : 'ai';
}

function findSeat(seats: readonly MinimapSeat[], id: string): MinimapSeat | null {
  for (let i = 0; i < seats.length; i++) {
    if (seats[i].playerId === id) return seats[i];
  }
  return null;
}

const HEAT_LUT = (() => {
  const lut = new Uint8ClampedArray(256 * 4);
  const stops: Array<[number, number, number, number, number]> = [
    [0.0, 255, 184, 40, 0],
    [0.16, 255, 176, 36, 0],
    [0.26, 255, 162, 28, 86],
    [0.42, 255, 134, 22, 178],
    [0.62, 255, 98, 24, 228],
    [0.82, 255, 180, 50, 245],
    [1.0, 255, 248, 180, 255],
  ];
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let a = stops[0];
    let b = stops[stops.length - 1];
    for (let k = 0; k < stops.length - 1; k++) {
      if (t >= stops[k][0] && t <= stops[k + 1][0]) {
        a = stops[k];
        b = stops[k + 1];
        break;
      }
    }
    const span = b[0] - a[0];
    const f = span > 1e-6 ? (t - a[0]) / span : 0;
    const p = i * 4;
    lut[p] = a[1] + (b[1] - a[1]) * f;
    lut[p + 1] = a[2] + (b[2] - a[2]) * f;
    lut[p + 2] = a[3] + (b[3] - a[3]) * f;
    lut[p + 3] = a[4] + (b[4] - a[4]) * f;
  }
  return lut;
})();

/**
 * Separable 5-tap soft blur on a small reusable grid (in-place safe only via separate buffers).
 * `src` -> `tmp` (horizontal) -> `dst` (vertical). All arrays share the cols*rows count.
 */
export function blurHeatGrid(
  src: Float32Array,
  tmp: Float32Array,
  dst: Float32Array,
  cols: number,
  rows: number,
): void {
  const inv = 1 / 16;
  for (let y = 0; y < rows; y++) {
    const row = y * cols;
    for (let x = 0; x < cols; x++) {
      const xm2 = x >= 2 ? x - 2 : 0;
      const xm1 = x >= 1 ? x - 1 : 0;
      const xp1 = x + 1 < cols ? x + 1 : cols - 1;
      const xp2 = x + 2 < cols ? x + 2 : cols - 1;
      tmp[row + x] =
        (src[row + xm2] + 4 * src[row + xm1] + 6 * src[row + x] + 4 * src[row + xp1] + src[row + xp2]) * inv;
    }
  }
  for (let y = 0; y < rows; y++) {
    const ym2 = (y >= 2 ? y - 2 : 0) * cols;
    const ym1 = (y >= 1 ? y - 1 : 0) * cols;
    const y0 = y * cols;
    const yp1 = (y + 1 < rows ? y + 1 : rows - 1) * cols;
    const yp2 = (y + 2 < rows ? y + 2 : rows - 1) * cols;
    for (let x = 0; x < cols; x++) {
      dst[y0 + x] =
        (tmp[ym2 + x] + 4 * tmp[ym1 + x] + 6 * tmp[y0 + x] + 4 * tmp[yp1 + x] + tmp[yp2 + x]) * inv;
    }
  }
}

/** Writes the warm translucent heat image into an RGBA buffer (same size as cols*rows). */
export function writeHeatImageData(
  blurred: Float32Array,
  cols: number,
  rows: number,
  data: Uint8ClampedArray,
  maxValue: number,
): number {
  const n = cols * rows;
  const invMax = maxValue > 0 ? 1 / maxValue : 0;
  let nonzero = 0;
  for (let i = 0; i < n; i++) {
    const v = blurred[i];
    let li = 0;
    if (v > 0 && invMax > 0) {
      const t = v * invMax;
      if (t > 0) {
        const idx = t >= 1 ? 255 : (t * 255) | 0;
        li = idx * 4;
        if (HEAT_LUT[li + 3] > 0) nonzero += 1;
      }
    }
    const p = i * 4;
    data[p] = HEAT_LUT[li];
    data[p + 1] = HEAT_LUT[li + 1];
    data[p + 2] = HEAT_LUT[li + 2];
    data[p + 3] = HEAT_LUT[li + 3];
  }
  return nonzero;
}

function gridRowsForBounds(cols: number, minX: number, maxX: number, minZ: number, maxZ: number): number {
  const w = Math.max(1e-3, maxX - minX);
  const h = Math.max(1e-3, maxZ - minZ);
  return clamp(Math.round((cols * h) / w), 24, MINIMAP_GRID_ROWS_MAX);
}

// ---------------------------------------------------------------------------
// Pure base-map geometry helpers (screen-space water detail)
// ---------------------------------------------------------------------------

function drawWaterBackground(
  ctx: CanvasRenderingContext2D,
  size: number,
  dpr: number,
): void {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const g = ctx.createLinearGradient(0, 0, size, size);
  g.addColorStop(0, 'rgba(11, 29, 54, 0.66)');
  g.addColorStop(0.55, 'rgba(6, 18, 37, 0.7)');
  g.addColorStop(1, 'rgba(3, 9, 22, 0.78)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);

  // Sparse, low-contrast swell lines only show in the empty outer corners.
  ctx.strokeStyle = 'rgba(118, 176, 210, 0.085)';
  ctx.lineWidth = 1;
  ctx.lineCap = 'round';
  const amp = Math.max(1.1, size * 0.013);
  for (let row = 0; row < 7; row++) {
    const y0 = size * (0.06 + row * 0.15);
    const phase = row * 1.63;
    ctx.beginPath();
    const step = Math.max(3, size / 34);
    for (let x = -4; x <= size + 4; x += step) {
      const y = y0 + Math.sin((x / size) * 8.5 + phase) * amp + Math.sin((x / size) * 17.3 - phase) * amp * 0.35;
      if (x <= -4 + step * 0.5) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
}

const THEME_COLORS: Record<string, string> = {
  grass: '#2b5f57',
  park: '#235659',
  plaza: '#565a6d',
  sweet: '#5e4d68',
  stone: '#46546a',
};

const ZONE_COLORS: Record<string, string> = {
  westSports: 'rgba(86, 76, 98, 0.7)',
  northMarket: 'rgba(90, 86, 84, 0.7)',
  southGarden: 'rgba(36, 86, 80, 0.7)',
  northBoardwalkEnd: 'rgba(118, 104, 96, 0.7)',
  southBoardwalkEnd: 'rgba(118, 104, 96, 0.7)',
  northBeachEnd: 'rgba(140, 134, 124, 0.7)',
  southBeachEnd: 'rgba(140, 134, 124, 0.7)',
};

const ROAD_Z_BANDS: ReadonlyArray<readonly [number, number]> = [
  [-58, -29],
  [-23, -4],
  [4, 23],
  [29, 58],
];

function shoreXAt(z: number): number {
  return 80.6 + Math.sin(z * 0.21) * 0.85 + Math.sin(z * 0.073 + 1.2) * 0.75;
}

// ---------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------

export class MinimapController {
  private readonly container: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly baseCanvas: HTMLCanvasElement;
  private readonly baseCtx: CanvasRenderingContext2D | null;
  private readonly heatCanvas: HTMLCanvasElement;
  private readonly heatCtx: CanvasRenderingContext2D | null;
  private heatImageData: ImageData | null = null;

  // Layout / projection
  private visible = false;
  /** P08 fog: hides the edible heat layer while keeping the base map and player markers. */
  private fog = false;
  private sizeDirty = true;
  private cssSize = 0;
  private dpr = 1;
  private pixelSize = 0;
  private padCss = 8;
  private proj: MinimapProjection | null = null;
  private markerScale = 1;

  // Real bounds (live PLAY_BOUNDS fallback; online layouts may supply their own)
  private bMinX = PLAY_BOUNDS.minX;
  private bMaxX = PLAY_BOUNDS.maxX;
  private bMinZ = PLAY_BOUNDS.minZ;
  private bMaxZ = PLAY_BOUNDS.maxZ;
  private cellScaleX = 1;
  private cellScaleZ = 1;

  // Round / layout identity (reset caches on switch)
  private curRoundId = '';
  private curLayout: MapLayout | null = null;
  private curSeed = -1;
  private curVersion = -1;

  // Current update context (reused references, no per-frame objects)
  private onlineMode = false;
  private selfId = 'player';
  private seats: readonly MinimapSeat[] | null = null;
  private aiHoles: MinimapAiHoleLookup | null = null;
  private goldPreviewNow = false;

  // Reusable heat grid + cache
  private cols = MINIMAP_GRID_COLS;
  private rows = 48;
  private readonly density = new Float32Array(MINIMAP_GRID_COLS * MINIMAP_GRID_ROWS_MAX);
  private readonly blurTmp = new Float32Array(MINIMAP_GRID_COLS * MINIMAP_GRID_ROWS_MAX);
  private readonly blurred = new Float32Array(MINIMAP_GRID_COLS * MINIMAP_GRID_ROWS_MAX);
  private readonly rejectScratch = new Uint16Array(RESOURCE_REASONS);
  private readonly heatFilterCtx: ResourceFilterContext = {
    selfRadius: 0,
    mode: 'race',
    selfIsHuman: true,
    online: false,
    goldPreview: false,
    lateSpawned: false,
  };
  private heatMax = 0;
  private heatHasData = false;
  private baseDirty = true;

  // Reusable player snapshot
  private markerCount = 0;
  private readonly markerId: Array<string | null> = new Array(MINIMAP_MAX_MARKERS).fill(null);
  private readonly markerColor: Array<string | null> = new Array(MINIMAP_MAX_MARKERS).fill(null);
  private readonly markerX = new Float32Array(MINIMAP_MAX_MARKERS);
  private readonly markerZ = new Float32Array(MINIMAP_MAX_MARKERS);
  private readonly markerR = new Float32Array(MINIMAP_MAX_MARKERS);
  private readonly markerRole = new Uint8Array(MINIMAP_MAX_MARKERS);
  private lastMarkerSelf = 0;
  private lastMarkerHuman = 0;
  private lastMarkerAi = 0;
  private lastDeadHoles = 0;

  // Scheduling / dirty flags
  private forceHeat = true;
  private forcePlayers = true;
  private forceDraw = true;
  private drawDirty = true;
  private heatLastAt = -1;
  private playerLastAt = -1;

  // Audit of latest heat pass
  private auditTotal = 0;
  private auditCounted = 0;
  private auditInactive = 0;
  private auditPreview = 0;
  private auditDormant = 0;
  private auditOversize = 0;
  private auditLandmark = 0;

  // Cumulative stats (resetStats() for repeatable perf runs)
  private updateCalls = 0;
  private activeUpdates = 0;
  private noWorkSkips = 0;
  private heatUpdates = 0;
  private playerUpdates = 0;
  private framesDrawn = 0;
  private baseBuilds = 0;
  private baseBlits = 0;
  private heatBlits = 0;
  private markerDrawOps = 0;
  private updateMsTotal = 0;
  private heatMsTotal = 0;
  private playerMsTotal = 0;
  private drawMsTotal = 0;
  private baseBuildMsTotal = 0;
  private firstActiveAt = -1;
  private lastActiveAt = -1;
  private lastHeatAt = -1;
  private lastPlayerAt = -1;
  private lastDrawAt = -1;
  private lastHeatResourceCount = 0;
  private lastHeatMax = 0;
  private lastHeatCells = 0;
  private lastDrawnMarkers = 0;
  private resizeObserver: ResizeObserver | null = null;

  constructor(parent?: HTMLElement | null) {
    const hud = parent ?? document.getElementById('hud') ?? document.body;
    const container = document.createElement('div');
    container.id = 'mini-map';
    container.className = 'mini-map is-hidden';
    container.setAttribute('aria-hidden', 'true');
    const canvas = document.createElement('canvas');
    canvas.className = 'mini-map-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    container.appendChild(canvas);
    hud.appendChild(container);

    this.container = container;
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');

    this.baseCanvas = document.createElement('canvas');
    this.baseCtx = this.baseCanvas.getContext('2d');

    this.heatCanvas = document.createElement('canvas');
    this.heatCtx = this.heatCanvas.getContext('2d');

    this.applyBounds(PLAY_BOUNDS.minX, PLAY_BOUNDS.maxX, PLAY_BOUNDS.minZ, PLAY_BOUNDS.maxZ);
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.invalidateLayout());
      this.resizeObserver.observe(container);
    }
  }

  /** Re-measure canvas size on the next update (resize/orientation/CSS breakpoint changes only). */
  invalidateLayout(): void {
    this.sizeDirty = true;
  }

  /**
   * P08 mist navigation: hide the edible-resource heat layer while preserving the base map and
   * every player marker (including self). Toggling is cheap; heat recomputes on the next update
   * after fog clears.
   */
  setFog(active: boolean): void {
    const next = active === true;
    if (this.fog === next) return;
    this.fog = next;
    this.forceHeat = true;
    this.forceDraw = true;
    this.drawDirty = true;
  }

  isFogged(): boolean {
    return this.fog;
  }

  /** Stop rendering and clear the visible canvas; no work is done until the next update. */
  hide(): void {
    if (!this.visible && this.container.classList.contains('is-hidden')) return;
    this.visible = false;
    this.container.classList.add('is-hidden');
    if (this.ctx && this.pixelSize > 0) {
      this.ctx.setTransform(1, 0, 0, 1, 0, 0);
      this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
    this.markerCount = 0;
    this.lastDrawnMarkers = 0;
    this.forceHeat = true;
    this.forcePlayers = true;
    this.forceDraw = true;
    this.drawDirty = true;
  }

  /** Cleanup on round switch / leave / return to menu: hide + drop all round caches. */
  reset(): void {
    this.hide();
    this.fog = false;
    this.curRoundId = '';
    this.curLayout = null;
    this.curSeed = -1;
    this.curVersion = -1;
    this.heatMax = 0;
    this.heatHasData = false;
    this.baseDirty = true;
    this.markerCount = 0;
    this.lastDrawnMarkers = 0;
    this.lastMarkerSelf = 0;
    this.lastMarkerHuman = 0;
    this.lastMarkerAi = 0;
    this.lastDeadHoles = 0;
    this.clearHeatCanvas();
    this.forceHeat = true;
    this.forcePlayers = true;
    this.forceDraw = true;
    this.drawDirty = true;
  }

  resetStats(): void {
    this.updateCalls = 0;
    this.activeUpdates = 0;
    this.noWorkSkips = 0;
    this.heatUpdates = 0;
    this.playerUpdates = 0;
    this.framesDrawn = 0;
    this.baseBuilds = 0;
    this.baseBlits = 0;
    this.heatBlits = 0;
    this.markerDrawOps = 0;
    this.updateMsTotal = 0;
    this.heatMsTotal = 0;
    this.playerMsTotal = 0;
    this.drawMsTotal = 0;
    this.baseBuildMsTotal = 0;
    this.firstActiveAt = -1;
    this.lastActiveAt = -1;
    this.lastHeatAt = -1;
    this.lastPlayerAt = -1;
    this.lastDrawAt = -1;
  }

  /** Single-player live play (self is the human hole). */
  updateSingle(nowMs: number, state: SimState, layout: MapLayout, bounds?: Partial<MinimapBounds> | null): void {
    if (typeof document !== 'undefined' && document.hidden) return;
    if (!state || !layout || state.phase === 'ended') {
      this.hide();
      return;
    }
    this.updateCalls++;
    let selfId = state.holes.length > 0 ? state.holes[0].id : 'player';
    for (let i = 0; i < state.holes.length; i++) {
      if (state.holes[i].isHuman) {
        selfId = state.holes[i].id;
        break;
      }
    }
    this.onlineMode = false;
    this.selfId = selfId;
    this.seats = null;
    this.aiHoles = null;
    this.goldPreviewNow = false;
    this.showIfNeeded();
    this.runUpdate(nowMs, state, layout, bounds);
  }

  /** Online live play (identity/AI flags come from existing display frame seats, no new data). */
  updateOnline(
    nowMs: number,
    state: SimState,
    layout: MapLayout,
    bounds: Partial<MinimapBounds> | null | undefined,
    selfHoleId: string,
    seats: readonly MinimapSeat[] | null | undefined,
    aiHoles: MinimapAiHoleLookup | null | undefined,
    goldPreview: boolean,
  ): void {
    if (typeof document !== 'undefined' && document.hidden) return;
    if (!state || !layout || state.phase === 'ended') {
      this.hide();
      return;
    }
    this.updateCalls++;
    this.onlineMode = true;
    this.selfId = selfHoleId || 'player';
    this.seats = seats ?? null;
    this.aiHoles = aiHoles ?? null;
    this.goldPreviewNow = goldPreview === true;
    this.showIfNeeded();
    this.runUpdate(nowMs, state, layout, bounds);
  }

  private showIfNeeded(): void {
    if (this.visible) return;
    this.visible = true;
    this.container.classList.remove('is-hidden');
    this.sizeDirty = true;
    this.markerCount = 0;
    this.forceHeat = true;
    this.forcePlayers = true;
    this.forceDraw = true;
    this.drawDirty = true;
  }

  private clearHeatCanvas(): void {
    if (this.heatCtx) this.heatCtx.clearRect(0, 0, this.cols, this.rows);
  }

  private applyBounds(minX: number, maxX: number, minZ: number, maxZ: number): void {
    this.bMinX = minX;
    this.bMaxX = maxX;
    this.bMinZ = minZ;
    this.bMaxZ = maxZ;
    this.cols = MINIMAP_GRID_COLS;
    this.rows = gridRowsForBounds(this.cols, minX, maxX, minZ, maxZ);
    this.cellScaleX = this.cols / Math.max(1e-3, maxX - minX);
    this.cellScaleZ = this.rows / Math.max(1e-3, maxZ - minZ);
    if (this.heatCanvas.width !== this.cols || this.heatCanvas.height !== this.rows) {
      this.heatCanvas.width = this.cols;
      this.heatCanvas.height = this.rows;
      this.heatCtx?.clearRect(0, 0, this.cols, this.rows);
    }
    this.heatImageData = this.heatCtx ? this.heatCtx.createImageData(this.cols, this.rows) : null;
    this.heatMax = 0;
    this.heatHasData = false;
    this.baseDirty = true;
  }

  private adoptBounds(input?: Partial<MinimapBounds> | null): boolean {
    const fb = PLAY_BOUNDS;
    let minX = input && typeof input.minX === 'number' ? input.minX : fb.minX;
    let maxX = input && typeof input.maxX === 'number' ? input.maxX : fb.maxX;
    let minZ = input && typeof input.minZ === 'number' ? input.minZ : fb.minZ;
    let maxZ = input && typeof input.maxZ === 'number' ? input.maxZ : fb.maxZ;
    if (
      !Number.isFinite(minX) ||
      !Number.isFinite(maxX) ||
      !Number.isFinite(minZ) ||
      !Number.isFinite(maxZ) ||
      !(minX < maxX) ||
      !(minZ < maxZ)
    ) {
      minX = fb.minX;
      maxX = fb.maxX;
      minZ = fb.minZ;
      maxZ = fb.maxZ;
    }
    if (minX === this.bMinX && maxX === this.bMaxX && minZ === this.bMinZ && maxZ === this.bMaxZ) return false;
    this.applyBounds(minX, maxX, minZ, maxZ);
    if (this.cssSize > 0) this.updateProjection();
    return true;
  }

  private updateProjection(): void {
    const pad = Math.max(5, this.cssSize * 0.056);
    this.padCss = pad;
    this.proj = computeProjectionValues(
      this.bMinX,
      this.bMaxX,
      this.bMinZ,
      this.bMaxZ,
      this.cssSize,
      pad,
      CAMERA_AZIMUTH,
    );
    this.markerScale = clamp(this.cssSize / 152, 0.8, 1.06);
    this.baseDirty = true;
  }

  private ensureSize(): boolean {
    if (!this.sizeDirty && this.pixelSize > 0) return true;
    const css = this.canvas.clientWidth || this.container.clientWidth;
    if (!(css > 0)) return false;
    const rawDpr = typeof window !== 'undefined' && window.devicePixelRatio ? window.devicePixelRatio : 1;
    const dpr = clamp(Number.isFinite(rawDpr) ? rawDpr : 1, 1, MINIMAP_DPR_CAP);
    const pixel = Math.max(1, Math.round(css * dpr));
    this.sizeDirty = false;
    if (css === this.cssSize && dpr === this.dpr && pixel === this.pixelSize && this.proj) return true;
    this.cssSize = css;
    this.dpr = dpr;
    this.pixelSize = pixel;
    if (this.canvas.width !== pixel) this.canvas.width = pixel;
    if (this.canvas.height !== pixel) this.canvas.height = pixel;
    this.updateProjection();
    this.forcePlayers = true;
    this.forceDraw = true;
    this.drawDirty = true;
    return true;
  }

  private runUpdate(
    nowMs: number,
    state: SimState,
    layout: MapLayout,
    boundsInput?: Partial<MinimapBounds> | null,
  ): void {
    const tStart = perfNow();
    let resetRound = false;
    if (
      this.curRoundId !== state.roundId ||
      this.curLayout !== layout ||
      this.curSeed !== layout.mapSeed ||
      this.curVersion !== layout.version
    ) {
      this.curRoundId = state.roundId;
      this.curLayout = layout;
      this.curSeed = layout.mapSeed;
      this.curVersion = layout.version;
      resetRound = true;
    }
    if (this.adoptBounds(boundsInput)) resetRound = true;
    if (resetRound) {
      this.heatMax = 0;
      this.heatHasData = false;
      this.markerCount = 0;
      this.lastDrawnMarkers = 0;
      this.clearHeatCanvas();
      this.baseDirty = true;
      this.forceHeat = true;
      this.forcePlayers = true;
      this.forceDraw = true;
      this.drawDirty = true;
    }
    if (!this.ensureSize()) return;
    if (this.firstActiveAt < 0) this.firstActiveAt = nowMs;
    this.lastActiveAt = nowMs;

    let didWork = false;
    if (!this.fog && (this.forceHeat || this.heatLastAt < 0 || nowMs - this.heatLastAt >= MINIMAP_HEAT_INTERVAL_MS)) {
      this.computeHeat(nowMs, state, layout);
      didWork = true;
    }
    if (this.forcePlayers || this.playerLastAt < 0 || nowMs - this.playerLastAt >= MINIMAP_PLAYER_INTERVAL_MS) {
      this.capturePlayers(nowMs, state);
      didWork = true;
    }
    if (this.forceDraw || this.drawDirty) {
      this.render(nowMs);
      didWork = true;
    }
    if (didWork) this.activeUpdates++;
    else this.noWorkSkips++;
    this.updateMsTotal += perfNow() - tStart;
  }

  private computeHeat(nowMs: number, state: SimState, layout: MapLayout): void {
    const t0 = perfNow();
    const cols = this.cols;
    const rows = this.rows;
    const n = cols * rows;
    const density = this.density;
    density.fill(0, 0, n);

    const selfHole = this.findHole(state.holes, this.selfId);
    const ctx = this.heatFilterCtx;
    ctx.selfRadius = selfHole ? selfHole.r : 0;
    ctx.mode = state.mode;
    ctx.selfIsHuman = selfHole ? selfHole.isHuman !== false : true;
    ctx.online = this.onlineMode;
    ctx.goldPreview = this.onlineMode && this.goldPreviewNow;
    ctx.lateSpawned = state.lateSpawned === true;
    const rej = this.rejectScratch;
    rej.fill(0);
    let counted = 0;
    const ids = layout.entityIds;
    const total = ids.length;
    for (let i = 0; i < total; i++) {
      const id = ids[i];
      const def = layout.entityMap[id];
      if (!def) continue;
      const st = state.entities[id];
      const reason = resourceRejectReason(def, st, ctx);
      if (reason !== RESOURCE_OK) {
        rej[reason] += 1;
        continue;
      }
      const stateEnt = st as EntityState;
      counted += 1;
      const gx = clamp(Math.floor((stateEnt.x - this.bMinX) * this.cellScaleX), 0, cols - 1);
      const gz = clamp(Math.floor((stateEnt.z - this.bMinZ) * this.cellScaleZ), 0, rows - 1);
      density[gz * cols + gx] += resourceHeatWeight(def);
    }
    this.auditTotal = total;
    this.auditCounted = counted;
    this.auditInactive = rej[RESOURCE_INACTIVE];
    this.auditPreview = rej[RESOURCE_PREVIEW];
    this.auditDormant = rej[RESOURCE_DORMANT];
    this.auditOversize = rej[RESOURCE_OVERSIZE];
    this.auditLandmark = rej[RESOURCE_LANDMARK_RULE];

    if (counted === 0) {
      this.heatHasData = false;
      this.heatMax = 0;
      this.lastHeatResourceCount = 0;
      this.lastHeatMax = 0;
      this.lastHeatCells = 0;
      this.clearHeatCanvas();
    } else {
      blurHeatGrid(density, this.blurTmp, this.blurred, cols, rows);
      let max = 0;
      const blurred = this.blurred;
      for (let i = 0; i < n; i++) {
        const v = blurred[i];
        if (v > max) max = v;
      }
      if (!(max > 0) || !this.heatImageData) {
        this.heatHasData = false;
        this.heatMax = 0;
        this.lastHeatResourceCount = counted;
        this.lastHeatMax = 0;
        this.lastHeatCells = 0;
        this.clearHeatCanvas();
      } else {
        if (this.heatMax <= 0 || max >= this.heatMax || max < this.heatMax * 0.5) {
          this.heatMax = max;
        } else {
          this.heatMax = max + (this.heatMax - max) * 0.35;
        }
        const nonzero = writeHeatImageData(blurred, cols, rows, this.heatImageData.data, this.heatMax);
        if (this.heatCtx) this.heatCtx.putImageData(this.heatImageData, 0, 0);
        this.heatHasData = true;
        this.lastHeatResourceCount = counted;
        this.lastHeatMax = max;
        this.lastHeatCells = nonzero;
      }
    }
    this.heatUpdates++;
    this.heatLastAt = nowMs;
    this.lastHeatAt = nowMs;
    this.forceHeat = false;
    this.drawDirty = true;
    this.heatMsTotal += perfNow() - t0;
  }

  private findHole(holes: readonly HoleState[], id: string): HoleState | null {
    for (let i = 0; i < holes.length; i++) {
      if (holes[i].id === id) return holes[i];
    }
    return null;
  }

  private capturePlayers(nowMs: number, state: SimState): void {
    const t0 = perfNow();
    const holes = state.holes;
    const seats = this.onlineMode ? this.seats : null;
    const aiHoles = this.onlineMode ? this.aiHoles : null;
    let count = 0;
    let selfCount = 0;
    let humanCount = 0;
    let aiCount = 0;
    let dead = 0;
    for (let i = 0; i < holes.length; i++) {
      const h = holes[i];
      const role = classifyHoleRole(h, this.selfId, seats, aiHoles);
      if (role === 'dead') {
        dead += 1;
        continue;
      }
      if (count >= MINIMAP_MAX_MARKERS) break;
      let color: string;
      if (role === 'self') {
        color = h.colorA || FALLBACK_SELF_COLOR;
        selfCount += 1;
      } else if (role === 'human') {
        const seat = seats ? findSeat(seats, h.id) : null;
        color = (seat && seat.colorA) || h.colorA || FALLBACK_SELF_COLOR;
        humanCount += 1;
      } else {
        color = h.colorA || FALLBACK_AI_COLOR;
        aiCount += 1;
      }
      this.markerId[count] = h.id;
      this.markerColor[count] = color;
      this.markerX[count] = h.x;
      this.markerZ[count] = h.z;
      this.markerR[count] = h.r;
      this.markerRole[count] = role === 'self' ? 2 : role === 'human' ? 1 : 0;
      count += 1;
    }
    this.markerCount = count;
    this.lastMarkerSelf = selfCount;
    this.lastMarkerHuman = humanCount;
    this.lastMarkerAi = aiCount;
    this.lastDeadHoles = dead;
    this.playerUpdates++;
    this.playerLastAt = nowMs;
    this.lastPlayerAt = nowMs;
    this.forcePlayers = false;
    this.drawDirty = true;
    this.playerMsTotal += perfNow() - t0;
  }

  private render(nowMs: number): void {
    const ctx = this.ctx;
    const proj = this.proj;
    if (!ctx || !proj) return;
    const t0 = perfNow();
    if (this.baseDirty || !this.baseCtx) this.buildBase();
    const dpr = this.dpr;
    const size = this.cssSize;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, this.pixelSize, this.pixelSize);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = true;

    // 1) pre-rendered base map
    if (this.baseCanvas.width > 0 && this.baseCanvas.height > 0) {
      ctx.drawImage(this.baseCanvas, 0, 0, size, size);
      this.baseBlits++;
    }

    // 2) cached warm heat layer, rotated with the same world->map transform
    //    (P08 fog hides only this layer; player markers below are still drawn)
    if (this.heatHasData && !this.fog) {
      const w = this.bMaxX - this.bMinX;
      const h = this.bMaxZ - this.bMinZ;
      const m11 = proj.ax * w / this.cols;
      const m21 = proj.ay * w / this.cols;
      const m12 = proj.bx * h / this.rows;
      const m22 = proj.by * h / this.rows;
      const tx = proj.ox + proj.ax * this.bMinX + proj.bx * this.bMinZ;
      const ty = proj.oy + proj.ay * this.bMinX + proj.by * this.bMinZ;
      ctx.setTransform(dpr * m11, dpr * m21, dpr * m12, dpr * m22, dpr * tx, dpr * ty);
      ctx.globalCompositeOperation = 'screen';
      ctx.globalAlpha = 1;
      ctx.drawImage(this.heatCanvas, 0, 0);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      this.heatBlits++;
    }

    // 3) players on top (AI -> other humans -> self)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.drawPlayers(ctx, proj);
    ctx.setTransform(1, 0, 0, 1, 0, 0);

    this.framesDrawn++;
    this.lastDrawAt = nowMs;
    this.lastDrawnMarkers = this.markerCount;
    this.forceDraw = false;
    this.drawDirty = false;
    this.drawMsTotal += perfNow() - t0;
  }

  private drawPlayers(ctx: CanvasRenderingContext2D, proj: MinimapProjection): void {
    const scale = this.markerScale;
    const ox = proj.ox;
    const bx = proj.bx;
    const oy = proj.oy;
    const ay = proj.ay;
    const count = this.markerCount;
    for (let pass = 0; pass < 3; pass++) {
      for (let i = 0; i < count; i++) {
        if (this.markerRole[i] !== pass) continue;
        const mx = ox + proj.ax * this.markerX[i] + bx * this.markerZ[i];
        const my = oy + ay * this.markerX[i] + proj.by * this.markerZ[i];
        if (!Number.isFinite(mx) || !Number.isFinite(my)) continue;
        const grow = clamp((this.markerR[i] - 0.9) / 4.4, 0, 1);
        const color = this.markerColor[i] || (pass === 2 ? FALLBACK_SELF_COLOR : FALLBACK_AI_COLOR);
        if (pass === 2) {
          const r = (3.9 + grow * 1.25) * scale;
          ctx.fillStyle = 'rgba(3, 8, 20, 0.72)';
          ctx.beginPath();
          ctx.arc(mx, my, r + 2.7, 0, TAU);
          ctx.fill();
          ctx.fillStyle = '#fffdf4';
          ctx.beginPath();
          ctx.arc(mx, my, r + 1.65, 0, TAU);
          ctx.fill();
          ctx.fillStyle = color;
          ctx.beginPath();
          ctx.arc(mx, my, r, 0, TAU);
          ctx.fill();
          ctx.fillStyle = 'rgba(255, 255, 255, 0.82)';
          ctx.beginPath();
          ctx.arc(mx - r * 0.28, my - r * 0.3, Math.max(0.7, r * 0.32), 0, TAU);
          ctx.fill();
          this.markerDrawOps++;
        } else if (pass === 1) {
          const r = (2.9 + grow * 0.75) * scale;
          ctx.fillStyle = 'rgba(3, 8, 20, 0.68)';
          ctx.beginPath();
          ctx.arc(mx, my, r + 1.8, 0, TAU);
          ctx.fill();
          ctx.fillStyle = 'rgba(255, 253, 244, 0.86)';
          ctx.beginPath();
          ctx.arc(mx, my, r + 0.7, 0, TAU);
          ctx.fill();
          ctx.fillStyle = color;
          ctx.beginPath();
          ctx.arc(mx, my, r, 0, TAU);
          ctx.fill();
          this.markerDrawOps++;
        } else {
          const r = (1.85 + grow * 0.35) * scale;
          ctx.fillStyle = 'rgba(4, 10, 22, 0.5)';
          ctx.beginPath();
          ctx.arc(mx, my, r + 1.05, 0, TAU);
          ctx.fill();
          ctx.globalAlpha = 0.58;
          ctx.fillStyle = color;
          ctx.beginPath();
          ctx.arc(mx, my, r, 0, TAU);
          ctx.fill();
          ctx.globalAlpha = 1;
          this.markerDrawOps++;
        }
      }
    }
  }

  private buildBase(): void {
    const ctx = this.baseCtx;
    if (!ctx || !this.proj) return;
    const t0 = perfNow();
    const px = this.pixelSize;
    if (this.baseCanvas.width !== px) this.baseCanvas.width = px;
    if (this.baseCanvas.height !== px) this.baseCanvas.height = px;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, px, px);

    const size = this.cssSize;
    const dpr = this.dpr;
    const proj = this.proj;
    drawWaterBackground(ctx, size, dpr);

    const ax = proj.ax;
    const bx = proj.bx;
    const ox = proj.ox;
    const ay = proj.ay;
    const by = proj.by;
    const oy = proj.oy;
    ctx.setTransform(dpr * ax, dpr * ay, dpr * bx, dpr * by, dpr * ox, dpr * oy);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    const left = this.bMinX;
    const right = this.bMaxX;
    const top = this.bMinZ;
    const bottom = this.bMaxZ;
    const w = right - left;
    const h = bottom - top;
    const pxW = 1 / Math.max(1e-6, proj.scale);
    const layout = this.curLayout;

    const fillClipped = (x0: number, z0: number, x1: number, z1: number, color: string): void => {
      const cx0 = Math.max(x0, left);
      const cx1 = Math.min(x1, right);
      const cz0 = Math.max(z0, top);
      const cz1 = Math.min(z1, bottom);
      if (cx1 <= cx0 || cz1 <= cz0) return;
      ctx.fillStyle = color;
      ctx.fillRect(cx0, cz0, cx1 - cx0, cz1 - cz0);
    };

    // Clip all interior geography to the real playable rectangle (outside corners stay water).
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, w, h);
    ctx.clip();

    // Park / enterable land inside the wall (cool, desaturated base so warm heat pops).
    ctx.fillStyle = 'rgba(20, 52, 52, 0.95)';
    ctx.fillRect(left, top, w, h);

    // City apron slab.
    const city = VIEW_WORLD.city;
    fillClipped(city.x0, city.z0, city.x1, city.z1, 'rgba(27, 39, 58, 0.94)');

    // Outer park lawn pieces (enterable everywhere inside the wall).
    for (const r of [OUTER_PARK_GROUND.west, OUTER_PARK_GROUND.north, OUTER_PARK_GROUND.south]) {
      fillClipped(r.x0, r.z0, r.x1, r.z1, 'rgba(28, 68, 62, 0.86)');
    }
    // Walking-loop paths (cool desaturated stone line).
    for (const r of [OUTER_PARK_PATHS.west, OUTER_PARK_PATHS.north, OUTER_PARK_PATHS.south]) {
      fillClipped(r.x0, r.z0, r.x1, r.z1, 'rgba(166, 184, 190, 0.3)');
    }

    // City blocks with per-round themes.
    for (let i = 0; i < BLOCKS.length; i++) {
      const b = BLOCKS[i];
      const theme = (layout && layout.blockThemes && layout.blockThemes[b.id]) || b.theme;
      ctx.fillStyle = THEME_COLORS[theme] || THEME_COLORS[b.theme] || '#4a566c';
      ctx.fillRect(b.x0, b.z0, b.x1 - b.x0, b.z1 - b.z0);
      ctx.strokeStyle = 'rgba(218, 234, 244, 0.13)';
      ctx.lineWidth = Math.max(0.5, 0.55 * pxW);
      ctx.strokeRect(b.x0 + 0.35, b.z0 + 0.35, b.x1 - b.x0 - 0.7, b.z1 - b.z0 - 0.7);
    }

    // Roads (cool slate so the warm heat layer contrasts clearly).
    for (const r of ROADS_Z) {
      for (let b = 0; b < ROAD_Z_BANDS.length; b++) {
        const band = ROAD_Z_BANDS[b];
        fillClipped(r.x0, band[0], r.x1, band[1], 'rgba(104, 124, 148, 0.85)');
      }
    }
    for (const r of ROADS_X) {
      fillClipped(r.x0, r.z0, r.x1, r.z1, r.id === 'blvd' ? 'rgba(138, 158, 182, 0.9)' : 'rgba(114, 134, 158, 0.86)');
    }
    // Main boulevard centre divider hint.
    ctx.strokeStyle = 'rgba(18, 30, 46, 0.4)';
    ctx.lineWidth = Math.max(0.45, 0.5 * pxW);
    const blvd = ROADS_X[0];
    ctx.beginPath();
    ctx.moveTo(Math.max(blvd.x0, left), 0);
    ctx.lineTo(Math.min(blvd.x1, right), 0);
    ctx.stroke();

    // Boardwalk deck (muted cool taupe).
    const bw = VIEW_WORLD.boardwalk;
    fillClipped(bw.x0, top, bw.x1, bottom, 'rgba(106, 92, 88, 0.94)');
    ctx.strokeStyle = 'rgba(222, 222, 216, 0.16)';
    ctx.lineWidth = Math.max(0.45, 0.5 * pxW);
    ctx.beginPath();
    ctx.moveTo(bw.x0 + 0.35, top);
    ctx.lineTo(bw.x0 + 0.35, bottom);
    ctx.moveTo(bw.x1 - 0.35, top);
    ctx.lineTo(bw.x1 - 0.35, bottom);
    ctx.stroke();

    // Beach: desaturated sand strip ending at the curved shoreline (clipped to the wall).
    const be = VIEW_WORLD.beach;
    const sandStart = be.x0;
    const sandEnd = Math.min(right, 90);
    ctx.fillStyle = 'rgba(126, 122, 112, 0.94)';
    ctx.beginPath();
    ctx.moveTo(sandStart, top);
    for (let k = 0; k <= 12; k++) {
      const z = top + (h * k) / 12;
      ctx.lineTo(Math.min(sandEnd, shoreXAt(z)), z);
    }
    ctx.lineTo(sandEnd, bottom);
    ctx.lineTo(sandStart, bottom);
    ctx.closePath();
    ctx.fill();
    // Wet sand + surf contour near the water edge (visible inside the east wall).
    const wetX = Math.min(right, shoreXAt(0));
    if (wetX > sandStart) {
      fillClipped(Math.max(sandStart, wetX - 3.2), top, wetX, bottom, 'rgba(154, 152, 140, 0.52)');
    }
    ctx.strokeStyle = 'rgba(220, 238, 242, 0.34)';
    ctx.lineWidth = Math.max(0.45, 0.55 * pxW);
    ctx.beginPath();
    for (let k = 0; k <= 24; k++) {
      const z = top + (h * k) / 24;
      const sx = Math.max(sandStart + 0.8, right - 1.5 + Math.sin(z * 0.16) * 0.55);
      if (k === 0) ctx.moveTo(sx, z);
      else ctx.lineTo(sx, z);
    }
    ctx.stroke();
    // Ocean beyond the actual shore when a wider bounds rectangle includes water.
    if (right > 80.2) {
      ctx.fillStyle = 'rgba(8, 28, 54, 0.94)';
      ctx.beginPath();
      ctx.moveTo(shoreXAt(top), top);
      for (let k = 1; k <= 16; k++) {
        const z = top + (h * k) / 16;
        ctx.lineTo(shoreXAt(z), z);
      }
      ctx.lineTo(right, bottom);
      ctx.lineTo(right, top);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = 'rgba(224, 248, 246, 0.55)';
      ctx.lineWidth = Math.max(0.6, 0.8 * pxW);
      ctx.beginPath();
      for (let k = 0; k <= 24; k++) {
        const z = top + (h * k) / 24;
        const sx = shoreXAt(z);
        if (k === 0) ctx.moveTo(sx, z);
        else ctx.lineTo(sx, z);
      }
      ctx.stroke();
    }

    // v3 expanded-map themed zones (lawn strips / end plazas).
    const zoneKeys = Object.keys(MAP_ZONE_RECTS) as Array<keyof typeof MAP_ZONE_RECTS>;
    for (let i = 0; i < zoneKeys.length; i++) {
      const key = zoneKeys[i];
      const r = MAP_ZONE_RECTS[key];
      const x0 = Math.max(r.x0, left);
      const x1 = Math.min(r.x1, right);
      const z0 = Math.max(r.z0, top);
      const z1 = Math.min(r.z1, bottom);
      if (x1 <= x0 || z1 <= z0) continue;
      ctx.fillStyle = ZONE_COLORS[key] || 'rgba(95, 108, 122, 0.4)';
      ctx.fillRect(x0, z0, x1 - x0, z1 - z0);
      ctx.strokeStyle = 'rgba(218, 234, 242, 0.12)';
      ctx.lineWidth = Math.max(0.4, 0.45 * pxW);
      ctx.strokeRect(x0, z0, x1 - x0, z1 - z0);
    }

    // Pier disc at the lighthouse end of the beach (muted stone/taupe).
    const pier = VIEW_WORLD.pier;
    if (pier.x + pier.r > left && pier.x - pier.r < right && pier.z + pier.r > top && pier.z - pier.r < bottom) {
      ctx.fillStyle = 'rgba(132, 130, 122, 0.8)';
      ctx.beginPath();
      ctx.arc(pier.x, pier.z, pier.r, 0, TAU);
      ctx.fill();
      ctx.strokeStyle = 'rgba(232, 240, 242, 0.26)';
      ctx.lineWidth = Math.max(0.4, 0.5 * pxW);
      ctx.stroke();
    }

    ctx.restore();

    // Clear, thin rectangular wall outline matching the real playable bounds.
    ctx.strokeStyle = 'rgba(2, 7, 16, 0.68)';
    ctx.lineWidth = Math.max(1.4 * pxW, 2.6 * pxW);
    ctx.strokeRect(left, top, w, h);
    ctx.strokeStyle = 'rgba(226, 238, 250, 0.86)';
    ctx.lineWidth = Math.max(0.8 * pxW, 1.05 * pxW);
    ctx.strokeRect(left, top, w, h);

    // Soft top sheen for a glassy panel feel.
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const sheen = ctx.createLinearGradient(0, 0, 0, size * 0.5);
    sheen.addColorStop(0, 'rgba(255, 255, 255, 0.075)');
    sheen.addColorStop(0.55, 'rgba(255, 255, 255, 0.015)');
    sheen.addColorStop(1, 'rgba(255, 255, 255, 0)');
    ctx.fillStyle = sheen;
    ctx.fillRect(0, 0, size, size * 0.5);

    this.baseDirty = false;
    this.baseBuilds++;
    this.baseBuildMsTotal += perfNow() - t0;
  }

  getStats(): MinimapStats {
    return {
      visible: this.visible,
      fog: this.fog,
      size: this.cssSize,
      dpr: this.dpr,
      pixelSize: this.pixelSize,
      cols: this.cols,
      rows: this.rows,
      scale: this.proj ? this.proj.scale : 0,
      bounds: { minX: this.bMinX, maxX: this.bMaxX, minZ: this.bMinZ, maxZ: this.bMaxZ },
      roundId: this.curRoundId,
      baseReady: !this.baseDirty,
      updateCalls: this.updateCalls,
      activeUpdates: this.activeUpdates,
      noWorkSkips: this.noWorkSkips,
      heatUpdates: this.heatUpdates,
      playerUpdates: this.playerUpdates,
      framesDrawn: this.framesDrawn,
      baseBuilds: this.baseBuilds,
      baseBlits: this.baseBlits,
      heatBlits: this.heatBlits,
      markerDrawOps: this.markerDrawOps,
      updateMsTotal: this.updateMsTotal,
      heatMsTotal: this.heatMsTotal,
      playerMsTotal: this.playerMsTotal,
      drawMsTotal: this.drawMsTotal,
      baseBuildMsTotal: this.baseBuildMsTotal,
      firstActiveAt: this.firstActiveAt,
      lastActiveAt: this.lastActiveAt,
      lastHeatAt: this.lastHeatAt,
      lastPlayerAt: this.lastPlayerAt,
      lastDrawAt: this.lastDrawAt,
      heatResourceCount: this.lastHeatResourceCount,
      heatMax: this.lastHeatMax,
      heatCells: this.lastHeatCells,
      heatHasData: this.heatHasData,
      auditTotal: this.auditTotal,
      auditCounted: this.auditCounted,
      auditInactive: this.auditInactive,
      auditPreview: this.auditPreview,
      auditDormant: this.auditDormant,
      auditOversize: this.auditOversize,
      auditLandmark: this.auditLandmark,
      markerCount: this.markerCount,
      markerSelf: this.lastMarkerSelf,
      markerHuman: this.lastMarkerHuman,
      markerAi: this.lastMarkerAi,
      deadHoles: this.lastDeadHoles,
    };
  }

  getDebugSnapshot(): {
    visible: boolean;
    fog: boolean;
    size: number;
    dpr: number;
    bounds: MinimapBounds;
    projection: MinimapProjection | null;
    roundId: string;
    baseReady: boolean;
    markers: MinimapDebugMarker[];
    markerRoles: { self: number; human: number; ai: number };
    deadHoles: number;
    heat: {
      cols: number;
      rows: number;
      max: number;
      resourceCount: number;
      cells: number;
      hasData: boolean;
      audit: { total: number; counted: number; inactive: number; preview: number; dormant: number; oversize: number; landmark: number };
    };
    siblingsInHud: boolean;
  } {
    const markers: MinimapDebugMarker[] = [];
    const proj = this.proj;
    for (let i = 0; i < this.markerCount; i++) {
      const roleNum = this.markerRole[i];
      const role: 'self' | 'human' | 'ai' = roleNum === 2 ? 'self' : roleNum === 1 ? 'human' : 'ai';
      const worldX = this.markerX[i];
      const worldZ = this.markerZ[i];
      const x = proj ? proj.ox + proj.ax * worldX + proj.bx * worldZ : 0;
      const y = proj ? proj.oy + proj.ay * worldX + proj.by * worldZ : 0;
      markers.push({
        id: this.markerId[i] || '',
        role,
        color: this.markerColor[i] || '',
        worldX,
        worldZ,
        r: this.markerR[i],
        x,
        y,
      });
    }
    return {
      visible: this.visible,
      fog: this.fog,
      size: this.cssSize,
      dpr: this.dpr,
      bounds: { minX: this.bMinX, maxX: this.bMaxX, minZ: this.bMinZ, maxZ: this.bMaxZ },
      projection: proj ? { ...proj } : null,
      roundId: this.curRoundId,
      baseReady: !this.baseDirty,
      markers,
      markerRoles: { self: this.lastMarkerSelf, human: this.lastMarkerHuman, ai: this.lastMarkerAi },
      deadHoles: this.lastDeadHoles,
      heat: {
        cols: this.cols,
        rows: this.rows,
        max: this.lastHeatMax,
        resourceCount: this.lastHeatResourceCount,
        cells: this.lastHeatCells,
        hasData: this.heatHasData,
        audit: {
          total: this.auditTotal,
          counted: this.auditCounted,
          inactive: this.auditInactive,
          preview: this.auditPreview,
          dormant: this.auditDormant,
          oversize: this.auditOversize,
          landmark: this.auditLandmark,
        },
      },
      siblingsInHud: this.container.parentElement?.id === 'hud',
    };
  }
}

export function createMinimap(parent?: HTMLElement | null): MinimapController {
  return new MinimapController(parent);
}
