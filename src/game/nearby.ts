import { surfaceY } from './sim/layout';

// ---------------------------------------------------------------------------
// Nearby off-screen human-player pointers (online friend rooms only).
//
// Pure geometry / hysteresis / placement lives at the top of this file so it can be
// exercised without a DOM. NearbyMarkerLayer owns the small pooled DOM overlay and
// all layout measurements happen only after invalidateLayout() (resize / HUD change).
// ---------------------------------------------------------------------------

export interface NearbyRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface NearbyVec2 {
  x: number;
  y: number;
}

export interface NearbyViewPoint {
  x: number;
  y: number;
  z: number;
}

export interface NearbyProjection {
  /** Same CSS-pixel projection as GameRenderer.worldToScreen; visible is only a depth hint. */
  project(x: number, y: number, z: number): { x: number; y: number; visible: boolean };
  /** Point transformed into camera space (camera looks down -Z; z < 0 is in front). */
  viewSpace(x: number, y: number, z: number): NearbyViewPoint;
}

export interface NearbySeat {
  playerId: string;
  seat?: number;
  name?: string;
  isHuman: boolean;
  isAiFill?: boolean;
  aiControlled?: boolean;
  isSelf?: boolean;
  colorA: string;
  colorB?: string;
}

export interface NearbyHole {
  id: string;
  x: number;
  z: number;
  r: number;
  alive: boolean;
  colorA?: string;
  colorB?: string;
}

export interface NearbyUpdateInput {
  roundId: string;
  selfHoleId: string;
  seats: readonly NearbySeat[];
  /** frame.sim.holes — already holds the render-time (interpolated / predicted) display positions. */
  holes: readonly NearbyHole[];
  /** Latest authoritative aiControlled lookup (frame.seats may still be from an older full snapshot). */
  isAiControlled?: (playerId: string) => boolean;
  projection: NearbyProjection;
}

export interface NearbySafeInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface NearbyLayoutGeometry {
  width: number;
  height: number;
  compact: boolean;
  safeInsets: NearbySafeInsets;
  obstacles: readonly NearbyRect[];
  joystick?: NearbyRect | null;
}

export interface NearbyMarkerItem {
  id: string;
  colorA: string;
  colorB: string;
  distance: number;
  /** CSS degrees clockwise from up, matching the arrow's default upward orientation. */
  angle: number;
  /** Viewport CSS pixels (layer subtracts its container origin). */
  x: number;
  y: number;
}

export const NEARBY_RANGE_BASE = 24;
export const NEARBY_RANGE_RADIUS_SCALE = 2.2;
export const NEARBY_RANGE_EXIT_MARGIN = 4;
export const NEARBY_SCREEN_SHOW_PAD = 4;
export const NEARBY_SCREEN_HIDE_INSET = 6;
export const NEARBY_CAMERA_NEAR = 0.5;
export const NEARBY_MARKER_SIZE = 44;
export const NEARBY_MARKER_SIZE_COMPACT = 36;
/** Graceful fallback colour if a seat has no colour (matches the default lobby pink). */
const FALLBACK_COLOR_A = '#ff3d9a';
const FALLBACK_COLOR_B = '#22e3ff';

export function nearbyEnterRange(selfRadius: number): number {
  const r = Number.isFinite(selfRadius) ? selfRadius : 1;
  return NEARBY_RANGE_BASE + Math.max(0, r - 1) * NEARBY_RANGE_RADIUS_SCALE;
}

export function nearbyExitRange(selfRadius: number): number {
  return nearbyEnterRange(selfRadius) + NEARBY_RANGE_EXIT_MARGIN;
}

export function isCompactViewport(width: number, height: number): boolean {
  return width <= 760 || height <= 620;
}

export function nearbyMarkerSize(compact: boolean): number {
  return compact ? NEARBY_MARKER_SIZE_COMPACT : NEARBY_MARKER_SIZE;
}

/**
 * Only live, human-controlled seats other than the local player qualify.
 * Protocol has no live `offline` flag during the reconnect grace window, so seats in grace
 * stay eligible; once the server hands a seat to AI, both the seat flag and the latest
 * authoritative `holes[id].aiControlled` exclude it immediately.
 */
export function isNearbySeatEligible(
  seat: NearbySeat | null | undefined,
  selfHoleId: string,
  isAiControlled?: (playerId: string) => boolean,
): boolean {
  if (!seat) return false;
  if (seat.playerId === selfHoleId || seat.isSelf) return false;
  if (!seat.isHuman || seat.isAiFill || seat.aiControlled) return false;
  if (isAiControlled && isAiControlled(seat.playerId)) return false;
  return true;
}

/** Adapter around the live renderer: real-time camera matrix + real projection. */
export function createNearbyProjection(renderer: {
  worldToScreen(x: number, y: number, z: number): { x: number; y: number; visible: boolean };
  camera: { matrixWorldInverse: { elements: ArrayLike<number> } };
}): NearbyProjection {
  return {
    project(x, y, z) {
      return renderer.worldToScreen(x, y, z);
    },
    viewSpace(x, y, z) {
      const e = renderer.camera.matrixWorldInverse.elements;
      return {
        x: e[0] * x + e[4] * y + e[8] * z + e[12],
        y: e[1] * x + e[5] * y + e[9] * z + e[13],
        z: e[2] * x + e[6] * y + e[10] * z + e[14],
      };
    },
  };
}

export interface NearbyHoleProjection {
  center: NearbyVec2;
  centerInFront: boolean;
  /** Projected 8-point bounding box of the hole disc; null if any rim point is behind the camera. */
  box: NearbyRect | null;
  viewX: number;
  viewY: number;
  viewZ: number;
}

export function projectNearbyHole(
  hole: Pick<NearbyHole, 'x' | 'z' | 'r'>,
  projection: NearbyProjection,
): NearbyHoleProjection {
  const gy = surfaceY(hole.x, hole.z) + 0.03;
  const centerView = projection.viewSpace(hole.x, gy, hole.z);
  const centerInFront = centerView.z < -NEARBY_CAMERA_NEAR;
  const centerProj = projection.project(hole.x, gy, hole.z);
  const center = { x: centerProj.x, y: centerProj.y };
  let box: NearbyRect | null = null;
  if (centerInFront && Number.isFinite(center.x) && Number.isFinite(center.y)) {
    const radius = Math.max(0, Number.isFinite(hole.r) ? hole.r : 0);
    let minX = center.x;
    let maxX = center.x;
    let minY = center.y;
    let maxY = center.y;
    let valid = true;
    if (radius > 1e-4) {
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2;
        const px = hole.x + Math.cos(a) * radius;
        const pz = hole.z + Math.sin(a) * radius;
        const vs = projection.viewSpace(px, gy, pz);
        if (vs.z >= -NEARBY_CAMERA_NEAR) {
          valid = false;
          break;
        }
        const p = projection.project(px, gy, pz);
        if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) {
          valid = false;
          break;
        }
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
      }
    }
    if (valid) box = { left: minX, top: minY, right: maxX, bottom: maxY };
  }
  return {
    center,
    centerInFront,
    box,
    viewX: centerView.x,
    viewY: centerView.y,
    viewZ: centerView.z,
  };
}

export function isBoxFullyOutside(
  box: NearbyRect,
  width: number,
  height: number,
  pad: number = NEARBY_SCREEN_SHOW_PAD,
): boolean {
  return box.right < -pad || box.left > width + pad || box.bottom < -pad || box.top > height + pad;
}

export function isPointInsideInset(
  x: number,
  y: number,
  width: number,
  height: number,
  inset: number,
): boolean {
  return x >= inset && x <= width - inset && y >= inset && y <= height - inset;
}

/**
 * Per-player hysteresis state for range + screen-edge transitions. Resets completely on
 * round / local-identity change or whenever the local player is ineligible.
 */
export class NearbyMarkerModel {
  private roundKey = '';
  private readonly inRange = new Set<string>();
  private readonly offscreen = new Set<string>();

  reset(): void {
    this.roundKey = '';
    this.inRange.clear();
    this.offscreen.clear();
  }

  update(input: NearbyUpdateInput, geometry: NearbyLayoutGeometry): NearbyMarkerItem[] {
    const key = `${input.roundId}\u0000${input.selfHoleId}`;
    if (key !== this.roundKey) {
      this.roundKey = key;
      this.inRange.clear();
      this.offscreen.clear();
    }

    const holeById = new Map<string, NearbyHole>();
    for (const h of input.holes) holeById.set(h.id, h);
    const self = holeById.get(input.selfHoleId);
    if (!self || !self.alive) {
      this.inRange.clear();
      this.offscreen.clear();
      return [];
    }

    const eligible = new Map<string, NearbySeat>();
    for (const seat of input.seats) {
      if (isNearbySeatEligible(seat, input.selfHoleId, input.isAiControlled)) eligible.set(seat.playerId, seat);
    }
    // Drop hysteresis memory for seats that are gone / excluded (AI fill/takeover, self, dead).
    for (const id of [...this.inRange]) {
      if (!eligible.has(id)) {
        this.inRange.delete(id);
        this.offscreen.delete(id);
      }
    }
    for (const id of [...this.offscreen]) {
      if (!eligible.has(id)) this.offscreen.delete(id);
    }

    const width = geometry.width;
    const height = geometry.height;
    const selfGy = surfaceY(self.x, self.z) + 0.03;
    const selfProjected = input.projection.project(self.x, selfGy, self.z);
    const anchor: NearbyVec2 = {
      x: Number.isFinite(selfProjected.x) ? selfProjected.x : width / 2,
      y: Number.isFinite(selfProjected.y) ? selfProjected.y : height / 2,
    };

    const enterRange = nearbyEnterRange(self.r);
    const exitRange = nearbyExitRange(self.r);
    const hideInset = Math.min(NEARBY_SCREEN_HIDE_INSET, width / 4, height / 4);
    const candidates: Array<{
      id: string;
      colorA: string;
      colorB: string;
      distance: number;
      dx: number;
      dy: number;
      angle: number;
    }> = [];

    for (const seat of eligible.values()) {
      const id = seat.playerId;
      const hole = holeById.get(id);
      if (!hole || !hole.alive) {
        this.inRange.delete(id);
        this.offscreen.delete(id);
        continue;
      }
      const dxWorld = hole.x - self.x;
      const dzWorld = hole.z - self.z;
      const distance = Math.hypot(dxWorld, dzWorld);
      const wasInRange = this.inRange.has(id);
      const inRangeNow = wasInRange ? distance <= exitRange : distance <= enterRange;
      if (!inRangeNow) {
        this.inRange.delete(id);
        this.offscreen.delete(id);
        continue;
      }
      this.inRange.add(id);

      const projected = projectNearbyHole(hole, input.projection);
      const outsideForShow =
        !projected.box || isBoxFullyOutside(projected.box, width, height, NEARBY_SCREEN_SHOW_PAD);
      const insideForHide =
        projected.centerInFront &&
        isPointInsideInset(projected.center.x, projected.center.y, width, height, hideInset);
      const wasOffscreen = this.offscreen.has(id);
      const offscreenNow = wasOffscreen ? !insideForHide : outsideForShow;
      if (!offscreenNow) {
        this.offscreen.delete(id);
        continue;
      }
      this.offscreen.add(id);

      let dirX = 0;
      let dirY = -1;
      let hasDir = false;
      if (
        projected.centerInFront &&
        Number.isFinite(projected.center.x) &&
        Number.isFinite(projected.center.y)
      ) {
        const tx = projected.center.x - anchor.x;
        const ty = projected.center.y - anchor.y;
        const len = Math.hypot(tx, ty);
        if (len > 1e-4) {
          dirX = tx / len;
          dirY = ty / len;
          hasDir = true;
        }
      }
      if (!hasDir) {
        // Behind-camera fallback: camera-space vector avoids the perspective backside flip.
        const vx = projected.viewX;
        const vy = -projected.viewY;
        const len = Math.hypot(vx, vy);
        if (len > 1e-4) {
          dirX = vx / len;
          dirY = vy / len;
        }
      }
      const angle = ((Math.atan2(dirX, -dirY) * 180) / Math.PI + 360) % 360;
      candidates.push({
        id,
        colorA: seat.colorA || hole.colorA || FALLBACK_COLOR_A,
        colorB: seat.colorB || hole.colorB || FALLBACK_COLOR_B,
        distance,
        dx: dirX,
        dy: dirY,
        angle,
      });
    }

    return placeNearbyMarkers(candidates, anchor, geometry);
  }
}

function clamp(v: number, lo: number, hi: number): number {
  if (lo > hi) return (lo + hi) / 2;
  return v < lo ? lo : v > hi ? hi : v;
}

function mergeIntervals(intervals: Array<[number, number]>): Array<[number, number]> {
  if (intervals.length <= 1) return intervals;
  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: Array<[number, number]> = [intervals[0]];
  for (let i = 1; i < intervals.length; i++) {
    const cur = intervals[i];
    const last = out[out.length - 1];
    if (cur[0] <= last[1]) {
      if (cur[1] > last[1]) last[1] = cur[1];
    } else {
      out.push(cur);
    }
  }
  return out;
}

/**
 * Nearest coordinate in [lo, hi] outside all forbidden intervals.
 * Forbidden intervals must stay UNCLIPPED: an interval that runs past hi still forbids hi
 * itself, so clipping its end to hi before tracking `cursor` would wrongly free the endpoint.
 */
function nearestAllowedOnEdge(
  lo: number,
  hi: number,
  ideal: number,
  forbidden: Array<[number, number]>,
): number | null {
  if (hi < lo) return null;
  let cursor = lo;
  let best: number | null = null;
  let bestDist = Infinity;
  const consider = (value: number): void => {
    if (value < lo || value > hi) return;
    const d = Math.abs(value - ideal);
    if (d < bestDist - 1e-9) {
      bestDist = d;
      best = value;
    }
  };
  for (const [s0, e0] of forbidden) {
    if (e0 < cursor) continue;
    if (s0 > hi) break;
    const segEnd = Math.min(s0, hi);
    if (segEnd >= cursor) {
      if (ideal >= cursor && ideal <= segEnd) return ideal;
      consider(cursor);
      consider(segEnd);
    }
    if (e0 > cursor) cursor = e0;
    if (cursor > hi) return best;
  }
  if (cursor <= hi) {
    if (ideal >= cursor && ideal <= hi) return ideal;
    consider(cursor);
    consider(hi);
  }
  return best;
}

function markerRectClear(x: number, y: number, forbiddenRects: readonly NearbyRect[]): boolean {
  for (const fr of forbiddenRects) {
    // forbiddenRects are already expanded by the marker half-size + clearance/gap,
    // so the marker center must simply stay outside every forbidden rect.
    if (x > fr.left && x < fr.right && y > fr.top && y < fr.bottom) return false;
  }
  return true;
}

export interface NearbyPlacementCandidate {
  id: string;
  colorA: string;
  colorB: string;
  distance: number;
  dx: number;
  dy: number;
  angle: number;
}

/**
 * Places markers on the safe-area-inset perimeter, nearest player first. Each marker is
 * pushed along the perimeter to the nearest valid point that clears expanded HUD obstacles,
 * the dynamic joystick rect, and already placed markers. If extreme crowding leaves no room,
 * the farther candidate is dropped (nearest-first priority).
 */
export function placeNearbyMarkers(
  candidates: readonly NearbyPlacementCandidate[],
  anchor: NearbyVec2,
  geometry: NearbyLayoutGeometry,
): NearbyMarkerItem[] {
  const compact = geometry.compact;
  const size = nearbyMarkerSize(compact);
  const half = size / 2;
  const edgeGap = compact ? 4 : 6;
  const obstacleClearance = compact ? 4 : 6;
  const markerGap = compact ? 6 : 8;
  const minX = geometry.safeInsets.left + half + edgeGap;
  const maxX = geometry.width - geometry.safeInsets.right - half - edgeGap;
  const minY = geometry.safeInsets.top + half + edgeGap;
  const maxY = geometry.height - geometry.safeInsets.bottom - half - edgeGap;
  if (maxX < minX || maxY < minY) return [];
  const ax = clamp(anchor.x, minX, maxX);
  const ay = clamp(anchor.y, minY, maxY);

  const baseObstacles: NearbyRect[] = [...geometry.obstacles];
  if (geometry.joystick) baseObstacles.push(geometry.joystick);

  const placedRects: NearbyRect[] = [];
  const items: NearbyMarkerItem[] = [];

  const ordered = [...candidates].sort((a, b) => {
    if (a.distance !== b.distance) return a.distance - b.distance;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  for (const c of ordered) {
    let t = Infinity;
    if (c.dx > 1e-6) t = Math.min(t, (maxX - ax) / c.dx);
    else if (c.dx < -1e-6) t = Math.min(t, (minX - ax) / c.dx);
    if (c.dy > 1e-6) t = Math.min(t, (maxY - ay) / c.dy);
    else if (c.dy < -1e-6) t = Math.min(t, (minY - ay) / c.dy);
    if (!Number.isFinite(t) || t < 0) t = 0;
    const idealX = clamp(ax + c.dx * t, minX, maxX);
    const idealY = clamp(ay + c.dy * t, minY, maxY);

    const forbiddenRects: NearbyRect[] = [];
    for (const o of baseObstacles) {
      forbiddenRects.push({
        left: o.left - half - obstacleClearance,
        top: o.top - half - obstacleClearance,
        right: o.right + half + obstacleClearance,
        bottom: o.bottom + half + obstacleClearance,
      });
    }
    for (const p of placedRects) {
      forbiddenRects.push({
        left: p.left - half - markerGap,
        top: p.top - half - markerGap,
        right: p.right + half + markerGap,
        bottom: p.bottom + half + markerGap,
      });
    }

    const edges: Array<{ horizontal: boolean; fixed: number; lo: number; hi: number; ideal: number }> = [
      { horizontal: true, fixed: minY, lo: minX, hi: maxX, ideal: idealX },
      { horizontal: false, fixed: maxX, lo: minY, hi: maxY, ideal: idealY },
      { horizontal: true, fixed: maxY, lo: minX, hi: maxX, ideal: idealX },
      { horizontal: false, fixed: minX, lo: minY, hi: maxY, ideal: idealY },
    ];
    let best: NearbyVec2 | null = null;
    let bestD2 = Infinity;
    for (const edge of edges) {
      const intervals: Array<[number, number]> = [];
      for (const fr of forbiddenRects) {
        if (edge.horizontal) {
          if (edge.fixed > fr.top && edge.fixed < fr.bottom) {
            if (fr.right >= edge.lo && fr.left <= edge.hi) intervals.push([fr.left, fr.right]);
          }
        } else if (edge.fixed > fr.left && edge.fixed < fr.right) {
          if (fr.bottom >= edge.lo && fr.top <= edge.hi) intervals.push([fr.top, fr.bottom]);
        }
      }
      const merged = mergeIntervals(intervals);
      const coord = nearestAllowedOnEdge(edge.lo, edge.hi, edge.ideal, merged);
      if (coord === null) continue;
      const pointx = edge.horizontal ? coord : edge.fixed;
      const pointy = edge.horizontal ? edge.fixed : coord;
      if (!markerRectClear(pointx, pointy, forbiddenRects)) continue;
      const d2 = (pointx - idealX) * (pointx - idealX) + (pointy - idealY) * (pointy - idealY);
      if (d2 < bestD2 - 1e-9) {
        bestD2 = d2;
        best = { x: pointx, y: pointy };
      }
    }
    if (!best) continue;
    placedRects.push({
      left: best.x - half,
      top: best.y - half,
      right: best.x + half,
      bottom: best.y + half,
    });
    items.push({
      id: c.id,
      colorA: c.colorA,
      colorB: c.colorB,
      distance: c.distance,
      angle: c.angle,
      x: best.x,
      y: best.y,
    });
  }
  return items;
}

// ---------------------------------------------------------------------------
// DOM layer
// ---------------------------------------------------------------------------

interface MarkerSlot {
  el: HTMLElement;
  colorA: string;
  colorB: string;
  transform: string;
  angle: string;
  holeId: string;
}

interface MeasuredLayout {
  width: number;
  height: number;
  origin: NearbyVec2;
  compact: boolean;
  safeInsets: NearbySafeInsets;
  obstacles: NearbyRect[];
}

const OBSTACLE_SELECTORS = [
  '.score-card',
  '.growth-card',
  '#timer-wrap',
  '#hud-objective',
  '#hud-events',
  '.top-actions',
  '#leaderboard',
  '#hud-online',
  '.hud-hint',
  // Measure the real chips, not the full-width #powerups flex container: when empty (or with
  // one centered chip) the container box would otherwise block the whole bottom edge.
  '.powerup-chip',
  '#mini-map',
  '#toast',
  '#respawn-banner',
];

function createMarkerElement(): HTMLElement {
  const el = document.createElement('div');
  el.className = 'nearby-marker';
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML =
    '<span class="nm-hole"></span>' +
    '<span class="nm-rotor">' +
    '<svg class="nm-arrow" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<path d="M12 2.4 20.4 15.4c.8 1.2-.1 2.6-1.5 2.6H5.1c-1.4 0-2.3-1.4-1.5-2.6L12 2.4z"/>' +
    '</svg>' +
    '</span>';
  return el;
}

function parsePx(value: string): number {
  const n = Number.parseFloat(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Layout box ignoring CSS transforms/animation. HUD badges and power-up chips pop in with
 * scale/translate keyframes; using getBoundingClientRect() mid-animation would measure a
 * smaller/shifted box and let a pointer overlap the settled HUD element.
 * The two fixed centered overlays position themselves with left/top:50% plus persistent
 * translate percentages, which offsetLeft/offsetTop ignore; align those with CSS directly.
 */
function untransformedBox(el: HTMLElement): NearbyRect {
  let left = 0;
  let top = 0;
  let node: HTMLElement | null = el;
  while (node) {
    left += node.offsetLeft;
    top += node.offsetTop;
    const parent = node.offsetParent as HTMLElement | null;
    if (parent) {
      left += parent.clientLeft;
      top += parent.clientTop;
    }
    node = parent;
  }
  const width = el.offsetWidth;
  const height = el.offsetHeight;
  // CSS: #toast { left: 50%; transform: translateX(-50%); }
  if (el.id === 'toast') left -= width / 2;
  // CSS: #respawn-banner { left: 50%; top: 50%; transform: translate(-50%, -50%); }
  else if (el.id === 'respawn-banner') {
    left -= width / 2;
    top -= height / 2;
  }
  return { left, top, right: left + width, bottom: top + height };
}

export class NearbyMarkerLayer {
  private readonly container: HTMLElement;
  private readonly model = new NearbyMarkerModel();
  private readonly active = new Map<string, MarkerSlot>();
  private readonly pool: HTMLElement[] = [];
  private dirty = true;
  private layout: MeasuredLayout | null = null;
  private probe: HTMLElement | null = null;
  private minimapEl: HTMLElement | null = null;
  private minimapResize: ResizeObserver | null = null;
  private minimapMutate: MutationObserver | null = null;

  constructor(container: HTMLElement) {
    this.container = container;
    this.container.classList.add('nearby-markers');
    this.container.setAttribute('aria-hidden', 'true');
  }

  invalidateLayout(): void {
    this.dirty = true;
  }

  /** Remove all live markers immediately (DOM is emptied; elements return to the pool). */
  clear(): void {
    this.model.reset();
    for (const slot of this.active.values()) {
      if (slot.el.parentElement === this.container) this.container.removeChild(slot.el);
      slot.el.removeAttribute('data-hole');
      this.pool.push(slot.el);
    }
    this.active.clear();
  }

  /**
   * #mini-map may be created later, hidden/shown or resized without a window resize. Watch it
   * directly (cheap id lookup per update + observers only when present) so obstacle layout is
   * re-measured on changes, never every frame.
   */
  private watchMinimap(): void {
    const el = document.getElementById('mini-map');
    if (el === this.minimapEl) return;
    this.minimapResize?.disconnect();
    this.minimapResize = null;
    this.minimapMutate?.disconnect();
    this.minimapMutate = null;
    this.minimapEl = el;
    this.dirty = true;
    if (!el) return;
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => {
        this.dirty = true;
      });
      ro.observe(el);
      this.minimapResize = ro;
    }
    if (typeof MutationObserver !== 'undefined') {
      const mo = new MutationObserver(() => {
        this.dirty = true;
      });
      mo.observe(el, { attributes: true, attributeFilter: ['class', 'style', 'hidden', 'width', 'height'] });
      this.minimapMutate = mo;
    }
  }

  update(input: NearbyUpdateInput, joystick: NearbyRect | null = null): void {
    this.watchMinimap();
    if (this.dirty || !this.layout) {
      this.layout = this.measureLayout();
      this.dirty = false;
    }
    const layout = this.layout;
    this.container.classList.toggle('is-compact', layout.compact);
    const geometry: NearbyLayoutGeometry = {
      width: layout.width,
      height: layout.height,
      compact: layout.compact,
      safeInsets: layout.safeInsets,
      obstacles: layout.obstacles,
      joystick,
    };
    const items = this.model.update(input, geometry);
    this.apply(items, layout);
  }

  private ensureProbe(): HTMLElement {
    if (this.probe) return this.probe;
    const probe = document.createElement('div');
    probe.setAttribute('aria-hidden', 'true');
    probe.style.cssText =
      'position:fixed;left:0;top:0;width:0;height:0;visibility:hidden;pointer-events:none;' +
      'padding-top:env(safe-area-inset-top,0px);padding-right:env(safe-area-inset-right,0px);' +
      'padding-bottom:env(safe-area-inset-bottom,0px);padding-left:env(safe-area-inset-left,0px);';
    document.body.appendChild(probe);
    this.probe = probe;
    return probe;
  }

  private measureLayout(): MeasuredLayout {
    const canvas = document.getElementById('game');
    const canvasRect = canvas?.getBoundingClientRect();
    const containerRect = this.container.getBoundingClientRect();
    const width = canvasRect && canvasRect.width > 0 ? canvasRect.width : window.innerWidth;
    const height = canvasRect && canvasRect.height > 0 ? canvasRect.height : window.innerHeight;
    const probeStyle = getComputedStyle(this.ensureProbe());
    const safeInsets: NearbySafeInsets = {
      top: parsePx(probeStyle.paddingTop),
      right: parsePx(probeStyle.paddingRight),
      bottom: parsePx(probeStyle.paddingBottom),
      left: parsePx(probeStyle.paddingLeft),
    };
    const obstacles: NearbyRect[] = [];
    const seen = new Set<Element>();
    for (const selector of OBSTACLE_SELECTORS) {
      for (const el of document.querySelectorAll(selector)) {
        if (seen.has(el)) continue;
        seen.add(el);
        const cs = getComputedStyle(el as HTMLElement);
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
        // Do not skip opacity 0: pop-in animations start transparent but still occupy/hit
        // their settled HUD box; untransformedBox already measures the final layout box.
        const r = untransformedBox(el as HTMLElement);
        if (r.right - r.left < 1 || r.bottom - r.top < 1) continue;
        obstacles.push(r);
      }
    }
    return {
      width,
      height,
      origin: { x: containerRect.left, y: containerRect.top },
      compact: isCompactViewport(width, height),
      safeInsets,
      obstacles,
    };
  }

  private acquire(id: string): MarkerSlot {
    let slot = this.active.get(id);
    if (slot) return slot;
    const el = this.pool.pop() ?? createMarkerElement();
    el.dataset.hole = id;
    this.container.appendChild(el);
    slot = { el, colorA: '', colorB: '', transform: '', angle: '', holeId: id };
    this.active.set(id, slot);
    return slot;
  }

  private apply(items: readonly NearbyMarkerItem[], layout: MeasuredLayout): void {
    const liveIds = new Set<string>();
    for (const item of items) {
      liveIds.add(item.id);
      const slot = this.acquire(item.id);
      if (slot.holeId !== item.id) {
        slot.holeId = item.id;
        slot.el.dataset.hole = item.id;
      }
      if (slot.colorA !== item.colorA) {
        slot.colorA = item.colorA;
        slot.el.style.setProperty('--nm-color', item.colorA);
      }
      if (slot.colorB !== item.colorB) {
        slot.colorB = item.colorB;
        slot.el.style.setProperty('--nm-color-b', item.colorB);
      }
      const x = item.x - layout.origin.x;
      const y = item.y - layout.origin.y;
      const transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) translate(-50%, -50%)`;
      if (slot.transform !== transform) {
        slot.transform = transform;
        slot.el.style.transform = transform;
      }
      const angle = `${item.angle.toFixed(1)}deg`;
      if (slot.angle !== angle) {
        slot.angle = angle;
        slot.el.style.setProperty('--nm-angle', angle);
      }
    }
    for (const [id, slot] of [...this.active.entries()]) {
      if (liveIds.has(id)) continue;
      if (slot.el.parentElement === this.container) this.container.removeChild(slot.el);
      slot.el.removeAttribute('data-hole');
      slot.holeId = '';
      this.pool.push(slot.el);
      this.active.delete(id);
    }
  }
}
