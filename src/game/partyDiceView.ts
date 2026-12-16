// G01 三维骰子场景：Canvas 2D 投影绘制真实圆角立方体、固定六面点阵、贴地软阴影与桌盘。
// 运动状态全部来自 partyDice.ts 的确定性轨迹，本文件只负责把状态画出来并接入界面。
import {
  PerspectiveCamera,
  Vector3,
} from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import {
  DIE_ROUND_RADIUS,
  FACE_BASIS,
  FACES,
  PIP_LAYOUTS,
  SETTLE_DURATION_MS,
  TRAY_INNER,
  TRAY_OUTER,
  buildSettleTrajectory,
  faceUpFromQuaternion,
  rollingFrame,
  sampleSettleTrajectory,
  supportHeight,
  type DiceFrame,
  type DiceTrajectory,
  type DiePose,
  type FaceValue,
} from './partyDice';

export interface G01Target {
  playerId: string;
  name: string;
  dice: [FaceValue, FaceValue, FaceValue];
  isSelf: boolean;
}

export interface G01SyncOptions {
  gameId: string;
  startMs: number;
  deadlineMs: number;
  closeMs: number;
  phase: 'rolling' | 'closed' | 'results';
  nowMs: number;
  target: G01Target | null;
}

export interface G01Snapshot {
  state: 'idle' | 'rolling' | 'settling' | 'settled';
  gameId: string;
  mode: 'stage' | 'showcase';
  reducedMotion: boolean;
  poses: DiePose[];
  topFaces: FaceValue[];
  target: G01Target | null;
  collisions: number;
  collisionEvents: Array<{ timeMs: number; a: number; b: number; speed: number }>;
  settleStartMs: number;
  settleDurationMs: number;
}

interface DieMesh {
  triCount: number;
  verts: Float32Array;
  normals: Float32Array;
  triNormals: Float32Array;
  centroids: Float32Array;
}

let sharedMesh: DieMesh | null = null;

function getDieMesh(): DieMesh {
  if (sharedMesh) return sharedMesh;
  // 108 个三角面/颗：圆角边有 3 段细分，低性能设备也能逐帧绘制三颗。
  const geometry = new RoundedBoxGeometry(1, 1, 1, 1, DIE_ROUND_RADIUS);
  const posAttr = geometry.getAttribute('position');
  const normAttr = geometry.getAttribute('normal');
  const vertCount = posAttr.count;
  const triCount = Math.floor(vertCount / 3);
  const verts = new Float32Array(posAttr.array as ArrayLike<number>);
  const normals = new Float32Array(normAttr.array as ArrayLike<number>);
  const triNormals = new Float32Array(triCount * 3);
  const centroids = new Float32Array(triCount * 3);
  for (let t = 0; t < triCount; t++) {
    const o = t * 9;
    let nx = normals[o] + normals[o + 3] + normals[o + 6];
    let ny = normals[o + 1] + normals[o + 4] + normals[o + 7];
    let nz = normals[o + 2] + normals[o + 5] + normals[o + 8];
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len;
    ny /= len;
    nz /= len;
    triNormals[t * 3] = nx;
    triNormals[t * 3 + 1] = ny;
    triNormals[t * 3 + 2] = nz;
    centroids[t * 3] = (verts[o] + verts[o + 3] + verts[o + 6]) / 3;
    centroids[t * 3 + 1] = (verts[o + 1] + verts[o + 4] + verts[o + 7]) / 3;
    centroids[t * 3 + 2] = (verts[o + 2] + verts[o + 5] + verts[o + 8]) / 3;
  }
  geometry.dispose();
  sharedMesh = { triCount, verts, normals, triNormals, centroids };
  return sharedMesh;
}

const PALETTE_STEPS = 64;

function makePalette(steps: number, from: readonly [number, number, number], to: readonly [number, number, number]): string[] {
  const out: string[] = [];
  for (let i = 0; i < steps; i++) {
    const t = i / (steps - 1);
    const r = Math.round(from[0] + (to[0] - from[0]) * t);
    const g = Math.round(from[1] + (to[1] - from[1]) * t);
    const b = Math.round(from[2] + (to[2] - from[2]) * t);
    out.push(`rgb(${r},${g},${b})`);
  }
  return out;
}

const DIE_PALETTE = makePalette(PALETTE_STEPS, [146, 132, 114], [255, 253, 247]);
const NAVY_PIP_PALETTE = makePalette(16, [11, 15, 34], [52, 66, 112]);
const RED_PIP_PALETTE = makePalette(16, [92, 16, 28], [228, 70, 82]);

const LIGHT = new Vector3(-0.42, 0.82, 0.4).normalize();
const CAM_DIR = new Vector3(0, 1.65, 0.95).normalize();
const CAM_TARGET = new Vector3(0, 0.2, 0);
const FOV = 32;
const PIP_RADIUS = 0.078;
const PIP_SEGMENTS = 12;
const SHADOW_RGB = '5, 18, 24';

const TRAY_FIT_POINTS: Array<[number, number, number]> = (() => {
  const pts: Array<[number, number, number]> = [];
  const ox = TRAY_OUTER.hx;
  const oz = TRAY_OUTER.hz;
  const rim = TRAY_OUTER.rimHeight;
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      pts.push([sx * ox, rim, sz * oz]);
      pts.push([sx * ox, -0.22, sz * oz]);
    }
  }
  pts.push([0, rim, -oz]);
  pts.push([0, rim, oz]);
  return pts;
})();

const THROW_FIT_POINTS: Array<[number, number, number]> = (() => {
  const pts: Array<[number, number, number]> = [];
  const starts: Array<[number, number]> = [[-1.62, 0.13], [-0.16, -0.17], [1.3, 0.07]];
  for (const [x, z] of starts) {
    for (const dx of [-0.55, 0.55]) {
      for (const dz of [-0.35, 0.35]) {
        pts.push([x + dx, 2.32, z + dz]);
      }
    }
    pts.push([x, 2.4, z]);
  }
  return pts;
})();

interface TrayGeometryCache {
  outer: number[][];
  inner: number[][];
}

function roundedRectPoints(hx: number, hz: number, radius: number, y: number, segments = 5): number[][] {
  const r = Math.min(radius, hx, hz);
  const pts: number[][] = [];
  const corners: Array<[number, number, number]> = [
    [hx - r, hz - r, 0],
    [-(hx - r), hz - r, Math.PI / 2],
    [-(hx - r), -(hz - r), Math.PI],
    [hx - r, -(hz - r), Math.PI * 1.5],
  ];
  for (const [cx, cz, start] of corners) {
    for (let i = 0; i <= segments; i++) {
      const a = start + (i / segments) * (Math.PI / 2);
      pts.push([cx + Math.cos(a) * r, y, cz + Math.sin(a) * r]);
    }
  }
  return pts;
}

export class DiceScene {
  readonly root: HTMLDivElement;
  private readonly row: HTMLDivElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly proxies: HTMLDivElement[] = [];
  private readonly readout: HTMLDivElement;
  private readonly note: HTMLDivElement;

  private ctx: CanvasRenderingContext2D | null = null;
  private mode: 'stage' | 'showcase' = 'stage';
  private state: 'idle' | 'rolling' | 'settling' | 'settled' = 'idle';
  private gameId = '';
  private startMs = 0;
  private deadlineMs = 0;
  private closeMs = 0;
  private liveRollingSeen = false;
  private target: G01Target | null = null;
  private targetKey = '';
  private settleTrajectory: DiceTrajectory | null = null;
  private settleStartMs = 0;
  private lastNowMs = 0;
  private lastReduced = false;
  private reducedMotion: boolean;
  private currentFrame: DiceFrame | null = null;
  private lastDrawnNow = Number.NaN;
  private lastDrawnState = '';
  private lastDrawnSize = '';
  private needsResize = true;
  private settledDrawn = false;

  private cssW = 0;
  private cssH = 0;
  private dpr = 1;
  private vp = new Float32Array(16);
  private camX = 0;
  private camY = 0;
  private camZ = 0;
  private trayCanvas: HTMLCanvasElement | null = null;

  private resizeObserver: ResizeObserver | null = null;
  private mql: MediaQueryList | null = null;
  private destroyed = false;

  // 绘制用临时缓冲区，避免逐帧分配。
  private readonly triScratch = new Float32Array(9);
  private readonly pipScratch = new Float32Array(PIP_SEGMENTS * 3);
  private readonly dieScratchX = new Float32Array(1024);
  private readonly dieScratchY = new Float32Array(1024);

  constructor(options?: { reducedMotion?: boolean }) {
    const media = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null;
    this.mql = media;
    this.reducedMotion = options?.reducedMotion ?? Boolean(media?.matches);

    this.root = document.createElement('div');
    this.root.className = 'pg-dice-scene';
    this.root.dataset.state = 'idle';
    this.root.dataset.mode = 'stage';
    this.root.dataset.reducedMotion = this.reducedMotion ? 'true' : 'false';

    this.row = document.createElement('div');
    this.row.className = 'pg-dice-row';
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'pg-dice-canvas';
    this.canvas.setAttribute('aria-hidden', 'true');
    this.row.append(this.canvas);
    for (let i = 0; i < 3; i++) {
      const proxy = document.createElement('div');
      proxy.className = 'pg-die';
      proxy.dataset.index = String(i);
      proxy.dataset.face = '1';
      proxy.dataset.settled = 'false';
      proxy.setAttribute('role', 'img');
      proxy.setAttribute('aria-label', `骰子 ${i + 1}`);
      this.proxies.push(proxy);
      this.row.append(proxy);
    }

    this.readout = document.createElement('div');
    this.readout.className = 'pg-dice-readout';
    this.readout.hidden = true;
    this.readout.setAttribute('aria-live', 'polite');
    this.readout.removeAttribute('aria-label');

    this.note = document.createElement('div');
    this.note.className = 'pg-dice-note';
    this.note.textContent = '';

    this.root.append(this.row, this.readout, this.note);

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.onLayoutChange());
      this.resizeObserver.observe(this.row);
    }
    window.addEventListener('resize', this.onWindowResize);
    if (media && typeof media.addEventListener === 'function') {
      media.addEventListener('change', this.onMotionPreference);
    }
  }

  setMode(mode: 'stage' | 'showcase'): void {
    if (this.mode === mode) return;
    this.mode = mode;
    this.root.classList.toggle('is-showcase', mode === 'showcase');
    this.root.dataset.mode = mode;
    this.needsResize = true;
    this.settledDrawn = false;
  }

  private onWindowResize = (): void => {
    this.onLayoutChange();
  };

  private onLayoutChange(): void {
    if (this.destroyed) return;
    this.needsResize = true;
    if (this.cssW > 0 && this.cssH > 0) {
      const row = this.row.getBoundingClientRect();
      const w = Math.round(row.width * 100) / 100;
      const h = Math.round(row.height * 100) / 100;
      if (w < 8 || h < 8) return;
      if (Math.abs(w - this.cssW) > 0.6 || Math.abs(h - this.cssH) > 0.6) {
        if (this.resizeIfNeeded() && this.currentFrame) this.drawFrame(this.currentFrame);
      }
    } else if (this.currentFrame) {
      if (this.resizeIfNeeded()) this.drawFrame(this.currentFrame);
    }
  }

  private onMotionPreference = (ev: MediaQueryListEvent): void => {
    this.reducedMotion = ev.matches;
    this.root.dataset.reducedMotion = this.reducedMotion ? 'true' : 'false';
  };

  // -------------------------------------------------------------------------
  // 状态机
  // -------------------------------------------------------------------------

  sync(opts: G01SyncOptions): void {
    if (this.destroyed) return;
    const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : 0;
    this.lastNowMs = nowMs;
    if (opts.gameId !== this.gameId || !this.gameId) {
      this.gameId = opts.gameId;
      this.startMs = opts.startMs;
      this.deadlineMs = opts.deadlineMs;
      this.closeMs = opts.closeMs;
      this.liveRollingSeen = false;
      this.target = null;
      this.targetKey = '';
      this.settleTrajectory = null;
      this.settleStartMs = 0;
      this.settledDrawn = false;
      this.lastDrawnNow = Number.NaN;
      this.lastDrawnState = '';
      this.enterRolling();
    } else {
      this.startMs = opts.startMs;
      this.deadlineMs = opts.deadlineMs;
      this.closeMs = opts.closeMs;
    }

    if (opts.phase === 'rolling' || opts.phase === 'closed') {
      if (this.state !== 'rolling') {
        this.enterRolling();
      }
      this.liveRollingSeen = true;
      const elapsed = Math.max(0, nowMs - this.startMs);
      const frame = rollingFrame(this.gameId, elapsed, this.reducedMotion);
      this.state = 'rolling';
      this.root.dataset.state = 'rolling';
      this.note.hidden = false;
      const noteText = opts.phase === 'closed' ? '即将揭晓' : '摇骰中…';
      if (this.note.textContent !== noteText) this.note.textContent = noteText;
      this.readout.hidden = true;
      this.applyFrame(frame, nowMs);
      if (this.lastReduced !== this.reducedMotion) {
        this.lastReduced = this.reducedMotion;
        this.lastDrawnNow = Number.NaN;
      }
      this.paintIfNeeded(frame, nowMs);
      return;
    }

    // results
    const target = opts.target;
    if (!target) {
      this.target = null;
      this.targetKey = '';
      this.settleTrajectory = null;
      this.settleStartMs = 0;
      this.note.hidden = false;
      if (this.note.textContent !== '本局结束') this.note.textContent = '本局结束';
      this.readout.hidden = true;
      this.root.dataset.state = 'settled';
      this.state = 'settled';
      if (this.currentFrame) this.paintIfNeeded(this.currentFrame, nowMs);
      return;
    }
    const key = `${target.playerId}|${target.dice.join(',')}|${target.isSelf ? 1 : 0}|${target.name}`;
    if (
      this.state === 'rolling' ||
      this.state === 'idle' ||
      !this.settleTrajectory ||
      !this.target ||
      this.targetKey !== key
    ) {
      this.beginSettle(opts, target, key);
    }
    const trajectory = this.settleTrajectory;
    if (!trajectory) return;
    const elapsed = nowMs - this.settleStartMs;
    // 同局同一目标一旦停稳揭晓，服务端时钟估算回退（RTT 抖动）也必须保持最终帧与读数，
    // 不能退回 settling 或隐藏结果；新局/换目标由上方 gameId 与 targetKey 检查重新开始。
    const keepSettled = this.state === 'settled' && this.targetKey === key;
    if (keepSettled || elapsed >= trajectory.durationMs) {
      const finalFrame = sampleSettleTrajectory(trajectory, trajectory.durationMs);
      if (this.state !== 'settled') {
        this.state = 'settled';
        this.root.dataset.state = 'settled';
        this.showSettledReadout(target);
        this.note.hidden = true;
        this.note.textContent = '';
      }
      this.applyFrame(finalFrame, nowMs);
      this.paintIfNeeded(finalFrame, nowMs);
    } else {
      const clamped = Math.max(0, elapsed);
      const frame = sampleSettleTrajectory(trajectory, clamped);
      if (this.state !== 'settling') {
        this.state = 'settling';
        this.root.dataset.state = 'settling';
        this.readout.hidden = true;
        this.note.hidden = false;
        this.note.textContent = '停稳中…';
      }
      this.applyFrame(frame, nowMs);
      this.paintIfNeeded(frame, nowMs);
    }
  }

  private enterRolling(): void {
    this.state = 'rolling';
    this.root.dataset.state = 'rolling';
    this.target = null;
    this.targetKey = '';
    this.settleTrajectory = null;
    this.settleStartMs = 0;
    this.settledDrawn = false;
    this.readout.hidden = true;
    this.readout.replaceChildren();
    this.readout.removeAttribute('aria-label');
    delete this.root.dataset.follow;
    delete this.root.dataset.followName;
    delete this.root.dataset.followSelf;
    delete this.root.dataset.values;
    delete this.root.dataset.total;
    delete this.root.dataset.collisions;
    delete this.root.dataset.settleMs;
    delete this.root.dataset.settleStartMs;
    this.note.hidden = false;
    this.note.textContent = '摇骰中…';
  }

  private beginSettle(opts: G01SyncOptions, target: G01Target, key: string): void {
    // 实时看到起掷过程时，结果到达后才开始收势；若是结果阶段重连/直接进入，则按截止时刻补算，
    // 重连较晚时直接落在停稳画面上，不会卡在滚动状态。
    const anchor = this.liveRollingSeen
      ? opts.nowMs
      : Math.max(opts.startMs, Math.min(opts.nowMs, opts.deadlineMs));
    const elapsedAtSettle = Math.max(0, anchor - opts.startMs);
    const trajectory = buildSettleTrajectory({
      gameId: opts.gameId,
      elapsedMsAtSettle: elapsedAtSettle,
      targets: target.dice,
      reduced: this.reducedMotion,
    });
    this.settleTrajectory = trajectory;
    this.settleStartMs = anchor;
    this.target = target;
    this.targetKey = key;
    this.state = 'settling';
    this.settledDrawn = false;
    this.lastDrawnNow = Number.NaN;
    this.root.dataset.state = 'settling';
    this.root.dataset.follow = target.playerId;
    this.root.dataset.followName = target.name;
    this.root.dataset.followSelf = target.isSelf ? 'true' : 'false';
    this.root.dataset.collisions = String(trajectory.collisions.length);
    this.root.dataset.settleMs = String(Math.round(trajectory.durationMs));
    this.root.dataset.settleStartMs = String(anchor);
    delete this.root.dataset.values;
    delete this.root.dataset.total;
    this.readout.hidden = true;
    this.readout.replaceChildren();
    this.readout.removeAttribute('aria-label');
    this.note.hidden = false;
    this.note.textContent = '停稳中…';
  }

  private showSettledReadout(target: G01Target): void {
    const sum = target.dice[0] + target.dice[1] + target.dice[2];
    this.root.dataset.values = target.dice.join(',');
    this.root.dataset.total = String(sum);
    if (this.target !== target || this.root.dataset.follow !== target.playerId) {
      this.root.dataset.follow = target.playerId;
      this.root.dataset.followName = target.name;
      this.root.dataset.followSelf = target.isSelf ? 'true' : 'false';
    }
    this.readout.replaceChildren();
    const label = document.createElement('span');
    label.className = 'pg-dice-follow';
    label.textContent = target.isSelf ? '你的点数' : `观战中 · 跟随 ${target.name}`;
    const values = document.createElement('span');
    values.className = 'pg-dice-values';
    for (const face of target.dice) {
      const chip = document.createElement('b');
      chip.className = 'pg-dice-val';
      chip.dataset.face = String(face);
      chip.textContent = String(face);
      values.append(chip);
    }
    const eq = document.createElement('span');
    eq.className = 'pg-dice-eq';
    eq.textContent = '=';
    const total = document.createElement('b');
    total.className = 'pg-dice-total';
    total.textContent = String(sum);
    const labelText = label.textContent || '';
    this.readout.setAttribute('aria-label', `${labelText} ${target.dice.join(' ')} = ${sum}`);
    this.readout.append(label, values, eq, total);
    this.readout.hidden = false;
  }

  // -------------------------------------------------------------------------
  // DOM 同步 + 绘制调度
  // -------------------------------------------------------------------------

  private applyFrame(frame: DiceFrame, _nowMs: number): void {
    this.currentFrame = frame;
    const settled = this.state === 'settled';
    for (let i = 0; i < 3; i++) {
      const proxy = this.proxies[i];
      const pose = frame.poses[i];
      const face = frame.topFaces[i];
      proxy.dataset.face = String(face);
      proxy.dataset.topFace = String(face);
      proxy.dataset.settled = settled ? 'true' : 'false';
      proxy.dataset.x = pose.x.toFixed(3);
      proxy.dataset.y = pose.y.toFixed(3);
      proxy.dataset.z = pose.z.toFixed(3);
      proxy.dataset.q = `${pose.q[0].toFixed(4)},${pose.q[1].toFixed(4)},${pose.q[2].toFixed(4)},${pose.q[3].toFixed(4)}`;
      const label = `骰子 ${i + 1}：${face} 点`;
      if (proxy.getAttribute('aria-label') !== label) proxy.setAttribute('aria-label', label);
    }
  }

  private paintIfNeeded(frame: DiceFrame, nowMs: number): void {
    const sameMoment = this.lastDrawnNow === nowMs && !this.needsResize;
    if (this.state === 'settled' && this.settledDrawn && !this.needsResize && !sameMoment) return;
    if (sameMoment && this.lastDrawnState === this.state) return;
    this.drawFrame(frame);
    this.lastDrawnNow = nowMs;
    this.lastDrawnState = this.state;
    if (this.state === 'settled') this.settledDrawn = true;
  }

  private resizeIfNeeded(): boolean {
    const rect = this.row.getBoundingClientRect();
    const w = Math.round(rect.width * 100) / 100;
    const h = Math.round(rect.height * 100) / 100;
    if (w < 8 || h < 8) return false;
    const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
    const sizeKey = `${w}x${h}@${dpr}`;
    if (!this.needsResize && sizeKey === this.lastDrawnSize && this.ctx) return false;
    this.cssW = w;
    this.cssH = h;
    this.dpr = dpr;
    const pw = Math.max(1, Math.round(w * dpr));
    const ph = Math.max(1, Math.round(h * dpr));
    if (this.canvas.width !== pw) this.canvas.width = pw;
    if (this.canvas.height !== ph) this.canvas.height = ph;
    this.ctx = this.canvas.getContext('2d');
    if (!this.ctx) {
      this.needsResize = false;
      return false;
    }
    this.setupCamera();
    this.rebuildTrayCache();
    this.needsResize = false;
    this.lastDrawnSize = sizeKey;
    this.lastDrawnNow = Number.NaN;
    return true;
  }

  private setupCamera(): void {
    const aspect = this.cssW / Math.max(1, this.cssH);
    const camera = new PerspectiveCamera(FOV, aspect, 0.1, 80);
    const fitPoints: Array<[number, number, number]> = this.mode === 'showcase'
      ? [...TRAY_FIT_POINTS, [-2.0, 1.06, 0], [2.0, 1.06, 0]]
      : [...TRAY_FIT_POINTS, ...THROW_FIT_POINTS];
    const fits = (dist: number): boolean => {
      camera.position.copy(CAM_TARGET).addScaledVector(CAM_DIR, dist);
      camera.lookAt(CAM_TARGET);
      camera.updateMatrixWorld(true);
      camera.updateProjectionMatrix();
      for (const [x, y, z] of fitPoints) {
        const p = new Vector3(x, y, z).project(camera);
        if (Math.abs(p.x) > 0.94 || Math.abs(p.y) > 0.93 || p.z < -1 || p.z > 1) return false;
      }
      return true;
    };
    let lo = 4;
    let hi = 40;
    for (let i = 0; i < 22; i++) {
      const mid = (lo + hi) / 2;
      if (fits(mid)) hi = mid;
      else lo = mid;
    }
    const dist = hi * 1.005;
    camera.position.copy(CAM_TARGET).addScaledVector(CAM_DIR, dist);
    camera.lookAt(CAM_TARGET);
    camera.updateMatrixWorld(true);
    camera.updateProjectionMatrix();
    this.camX = camera.position.x;
    this.camY = camera.position.y;
    this.camZ = camera.position.z;
    const vp = new Float32Array(16);
    const view = camera.matrixWorldInverse.elements;
    const proj = camera.projectionMatrix.elements;
    for (let c = 0; c < 4; c++) {
      for (let r = 0; r < 4; r++) {
        let sum = 0;
        for (let k = 0; k < 4; k++) sum += proj[k * 4 + r] * view[c * 4 + k];
        vp[c * 4 + r] = sum;
      }
    }
    this.vp = vp;
  }

  private project(x: number, y: number, z: number, out: Float32Array, offset: number): void {
    const m = this.vp;
    const cx = m[0] * x + m[4] * y + m[8] * z + m[12];
    const cy = m[1] * x + m[5] * y + m[9] * z + m[13];
    const w = m[3] * x + m[7] * y + m[11] * z + m[15];
    const inv = 1 / (Math.abs(w) > 1e-5 ? w : 1e-5);
    out[offset] = (cx * inv * 0.5 + 0.5) * this.cssW;
    out[offset + 1] = (0.5 - cy * inv * 0.5) * this.cssH;
    out[offset + 2] = w;
  }

  private projectXZ(x: number, y: number, z: number): [number, number, number] {
    const tmp = this.triScratch;
    this.project(x, y, z, tmp, 0);
    return [tmp[0], tmp[1], tmp[2]];
  }

  // -------------------------------------------------------------------------
  // 桌盘缓存
  // -------------------------------------------------------------------------

  private rebuildTrayCache(): void {
    if (!this.ctx || this.cssW < 8 || this.cssH < 8) return;
    const off = this.trayCanvas ?? document.createElement('canvas');
    this.trayCanvas = off;
    off.width = Math.max(1, Math.round(this.cssW * this.dpr));
    off.height = Math.max(1, Math.round(this.cssH * this.dpr));
    const ctx = off.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.cssW, this.cssH);

    const drawPoly = (pts: number[][], y: number | null, fill: string | CanvasGradient): void => {
      ctx.beginPath();
      for (let i = 0; i < pts.length; i++) {
        const px = pts[i][0];
        const py = y === null ? pts[i][1] : y;
        const pz = pts[i][2];
        this.project(px, py, pz, this.triScratch, 0);
        if (i === 0) ctx.moveTo(this.triScratch[0], this.triScratch[1]);
        else ctx.lineTo(this.triScratch[0], this.triScratch[1]);
      }
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
    };

    const outerTopPts = roundedRectPoints(TRAY_OUTER.hx, TRAY_OUTER.hz, TRAY_OUTER.corner, TRAY_OUTER.rimHeight);
    const outerBottomPts = roundedRectPoints(TRAY_OUTER.hx + 0.03, TRAY_OUTER.hz + 0.03, TRAY_OUTER.corner, -0.2);
    const innerTopPts = roundedRectPoints(TRAY_INNER.hx, TRAY_OUTER.hz - 0.31, TRAY_INNER.corner, TRAY_OUTER.rimHeight);
    const innerFeltPts = roundedRectPoints(TRAY_INNER.hx, TRAY_OUTER.hz - 0.31, TRAY_INNER.corner, 0.012);

    // 桌盘投影：底层暗面 + 侧壁 + 顶面木框 + 内壁 + 绒面。
    ctx.save();
    ctx.shadowColor = 'rgba(18, 28, 44, 0.32)';
    ctx.shadowBlur = Math.max(6, this.cssW * 0.022);
    ctx.shadowOffsetY = Math.max(3, this.cssW * 0.012);
    drawPoly(outerBottomPts, null, '#855027');
    ctx.restore();

    for (let i = 0; i < outerTopPts.length; i++) {
      const a = outerTopPts[i];
      const b = outerTopPts[(i + 1) % outerTopPts.length];
      const a2 = outerBottomPts[i];
      const b2 = outerBottomPts[(i + 1) % outerBottomPts.length];
      const pa = this.projectXZ(a[0], a[1], a[2]);
      const pb = this.projectXZ(b[0], b[1], b[2]);
      const pc = this.projectXZ(b2[0], b2[1], b2[2]);
      const pd = this.projectXZ(a2[0], a2[1], a2[2]);
      // 只明显绘制朝向镜头的前侧壁。
      const avgZ = (a[2] + b[2]) * 0.5;
      if (avgZ < 0) continue;
      ctx.beginPath();
      ctx.moveTo(pa[0], pa[1]);
      ctx.lineTo(pb[0], pb[1]);
      ctx.lineTo(pc[0], pc[1]);
      ctx.lineTo(pd[0], pd[1]);
      ctx.closePath();
      ctx.fillStyle = avgZ > TRAY_OUTER.hz * 0.45 ? '#a86732' : '#8f5628';
      ctx.fill();
    }

    const topBack = this.projectXZ(0, TRAY_OUTER.rimHeight, -TRAY_OUTER.hz);
    const topFront = this.projectXZ(0, TRAY_OUTER.rimHeight, TRAY_OUTER.hz);
    const woodGrad = ctx.createLinearGradient(0, topBack[1], 0, topFront[1]);
    woodGrad.addColorStop(0, '#f4c785');
    woodGrad.addColorStop(0.45, '#e9b269');
    woodGrad.addColorStop(1, '#d3924b');
    drawPoly(outerTopPts, null, woodGrad);
    ctx.strokeStyle = 'rgba(255, 241, 205, 0.72)';
    ctx.lineWidth = Math.max(1, this.cssW * 0.003);
    ctx.beginPath();
    for (let i = 0; i < outerTopPts.length; i++) {
      const p = outerTopPts[i];
      this.project(p[0], p[1], p[2], this.triScratch, 0);
      if (i === 0) ctx.moveTo(this.triScratch[0], this.triScratch[1]);
      else ctx.lineTo(this.triScratch[0], this.triScratch[1]);
    }
    ctx.closePath();
    ctx.stroke();

    // 木框内壁。
    for (let i = 0; i < innerTopPts.length; i++) {
      const a = innerTopPts[i];
      const b = innerTopPts[(i + 1) % innerTopPts.length];
      const a2 = innerFeltPts[i];
      const b2 = innerFeltPts[(i + 1) % innerFeltPts.length];
      const pa = this.projectXZ(a[0], a[1], a[2]);
      const pb = this.projectXZ(b[0], b[1], b[2]);
      const pc = this.projectXZ(b2[0], b2[1], b2[2]);
      const pd = this.projectXZ(a2[0], a2[1], a2[2]);
      if ((a[2] + b[2]) * 0.5 < -0.15) continue;
      ctx.beginPath();
      ctx.moveTo(pa[0], pa[1]);
      ctx.lineTo(pb[0], pb[1]);
      ctx.lineTo(pc[0], pc[1]);
      ctx.lineTo(pd[0], pd[1]);
      ctx.closePath();
      ctx.fillStyle = '#8e572b';
      ctx.fill();
    }

    // 绒布桌面。
    const feltCenter = this.projectXZ(0, 0.012, -0.18);
    const feltFront = this.projectXZ(0, 0.012, TRAY_OUTER.hz - 0.31);
    const radius = Math.max(8, Math.abs(feltFront[1] - feltCenter[1]) * 1.9);
    const feltGrad = ctx.createRadialGradient(feltCenter[0], feltCenter[1] - radius * 0.1, radius * 0.08, feltCenter[0], feltCenter[1], radius);
    feltGrad.addColorStop(0, '#4ca295');
    feltGrad.addColorStop(0.55, '#34867c');
    feltGrad.addColorStop(1, '#1f605d');
    drawPoly(innerFeltPts, null, feltGrad);

    // 绒面轻微纹理（固定种子，静态缓存，不闪烁）。
    ctx.save();
    ctx.beginPath();
    for (let i = 0; i < innerFeltPts.length; i++) {
      const p = innerFeltPts[i];
      this.project(p[0], p[1], p[2], this.triScratch, 0);
      if (i === 0) ctx.moveTo(this.triScratch[0], this.triScratch[1]);
      else ctx.lineTo(this.triScratch[0], this.triScratch[1]);
    }
    ctx.closePath();
    ctx.clip();
    let seed = 0x9e3779b1;
    const rand = (): number => {
      seed = Math.imul(seed ^ (seed >>> 15), 0x85ebca6b) >>> 0;
      seed = (seed + 0x9e3779b9) >>> 0;
      return seed / 4294967296;
    };
    const dots = Math.min(220, Math.round(this.cssW * 0.35));
    for (let i = 0; i < dots; i++) {
      const fx = (rand() - 0.5) * 2 * (TRAY_INNER.hx - 0.1);
      const fz = (rand() - 0.5) * 2 * (TRAY_OUTER.hz - 0.4);
      const p = this.projectXZ(fx, 0.016, fz);
      ctx.fillStyle = rand() > 0.5 ? 'rgba(255,255,255,0.035)' : 'rgba(4,24,25,0.05)';
      const r = 0.6 + rand() * 1.1;
      ctx.beginPath();
      ctx.arc(p[0], p[1], r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();

    // 内沿阴影线。
    ctx.strokeStyle = 'rgba(8, 34, 34, 0.45)';
    ctx.lineWidth = Math.max(1.2, this.cssW * 0.005);
    ctx.beginPath();
    for (let i = 0; i < innerFeltPts.length; i++) {
      const p = innerFeltPts[i];
      this.project(p[0], p[1], p[2], this.triScratch, 0);
      if (i === 0) ctx.moveTo(this.triScratch[0], this.triScratch[1]);
      else ctx.lineTo(this.triScratch[0], this.triScratch[1]);
    }
    ctx.closePath();
    ctx.stroke();
  }

  // -------------------------------------------------------------------------
  // 逐帧绘制
  // -------------------------------------------------------------------------

  private drawFrame(frame: DiceFrame): void {
    if (!this.ctx) {
      if (!this.resizeIfNeeded()) return;
    }
    if (this.needsResize) {
      const resized = this.resizeIfNeeded();
      if (!resized && (!this.ctx || this.cssW < 8)) return;
    }
    const ctx = this.ctx;
    if (!ctx || !this.trayCanvas || this.cssW < 8) return;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.cssW, this.cssH);
    ctx.drawImage(this.trayCanvas, 0, 0, this.cssW, this.cssH);

    const poses = frame.poses;
    // 软阴影先画（贴地椭圆随高度扩散并变淡）。
    for (let i = 0; i < 3; i++) this.drawShadow(ctx, poses[i]);

    // 按相机深度由远到近排序，近处骰子覆盖远处。
    const order = [0, 1, 2];
    const depths = [0, 0, 0];
    for (let i = 0; i < 3; i++) {
      const p = poses[i];
      const w = this.vp[3] * p.x + this.vp[7] * p.y + this.vp[11] * p.z + this.vp[15];
      depths[i] = w;
    }
    order.sort((a, b) => depths[b] - depths[a]);
    for (const i of order) this.drawDie(ctx, poses[i], i);
  }

  private drawShadow(ctx: CanvasRenderingContext2D, pose: DiePose): void {
    const clearance = Math.max(0, pose.y - supportHeight(pose.q));
    const closeness = Math.max(0, 1 - Math.min(1, clearance / 1.6));
    const radius = 0.62 + Math.min(1.4, clearance) * 0.16;
    const alpha = 0.14 + 0.26 * closeness;
    const center = this.projectXZ(pose.x, 0.006, pose.z);
    const ax = this.projectXZ(pose.x + radius, 0.006, pose.z);
    const bx = this.projectXZ(pose.x, 0.006, pose.z + radius);
    const axx = ax[0] - center[0];
    const axy = ax[1] - center[1];
    const bxx = bx[0] - center[0];
    const bxy = bx[1] - center[1];
    ctx.save();
    ctx.transform(axx, axy, bxx, bxy, center[0], center[1]);
    const grad = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    grad.addColorStop(0, `rgba(${SHADOW_RGB},${alpha.toFixed(3)})`);
    grad.addColorStop(0.5, `rgba(${SHADOW_RGB},${(alpha * 0.62).toFixed(3)})`);
    grad.addColorStop(0.82, `rgba(${SHADOW_RGB},${(alpha * 0.2).toFixed(3)})`);
    grad.addColorStop(1, `rgba(${SHADOW_RGB},0)`);
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(0, 0, 1, 0, Math.PI * 2);
    ctx.fill();
    // 贴地接触阴影核心。
    if (closeness > 0.04) {
      const core = ctx.createRadialGradient(0, 0, 0, 0, 0, 0.62);
      core.addColorStop(0, `rgba(4, 14, 18, ${(0.34 * closeness).toFixed(3)})`);
      core.addColorStop(1, 'rgba(4, 14, 18, 0)');
      ctx.fillStyle = core;
      ctx.beginPath();
      ctx.arc(0, 0, 0.62, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  private drawDie(ctx: CanvasRenderingContext2D, pose: DiePose, index: number): void {
    const mesh = getDieMesh();
    const [qx, qy, qz, qw] = pose.q;
    const r00 = 1 - 2 * (qy * qy + qz * qz);
    const r01 = 2 * (qx * qy - qw * qz);
    const r02 = 2 * (qx * qz + qw * qy);
    const r10 = 2 * (qx * qy + qw * qz);
    const r11 = 1 - 2 * (qx * qx + qz * qz);
    const r12 = 2 * (qy * qz - qw * qx);
    const r20 = 2 * (qx * qz - qw * qy);
    const r21 = 2 * (qy * qz + qw * qx);
    const r22 = 1 - 2 * (qx * qx + qy * qy);
    const px = pose.x;
    const py = pose.y;
    const pz = pose.z;
    const camX = this.camX;
    const camY = this.camY;
    const camZ = this.camZ;
    const lx = LIGHT.x;
    const ly = LIGHT.y;
    const lz = LIGHT.z;
    const verts = mesh.verts;
    const normals = mesh.normals;
    const triNormals = mesh.triNormals;
    const centroids = mesh.centroids;
    const scratch = this.triScratch;
    const vx = this.dieScratchX;
    const vy = this.dieScratchY;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    ctx.lineJoin = 'round';
    ctx.lineWidth = 0.65;

    for (let t = 0; t < mesh.triCount; t++) {
      const o = t * 9;
      const nxL = triNormals[t * 3];
      const nyL = triNormals[t * 3 + 1];
      const nzL = triNormals[t * 3 + 2];
      const nWx = r00 * nxL + r01 * nyL + r02 * nzL;
      const nWy = r10 * nxL + r11 * nyL + r12 * nzL;
      const nWz = r20 * nxL + r21 * nyL + r22 * nzL;
      const cLx = centroids[t * 3];
      const cLy = centroids[t * 3 + 1];
      const cLz = centroids[t * 3 + 2];
      const cWx = px + r00 * cLx + r01 * cLy + r02 * cLz;
      const cWy = py + r10 * cLx + r11 * cLy + r12 * cLz;
      const cWz = pz + r20 * cLx + r21 * cLy + r22 * cLz;
      if (nWx * (camX - cWx) + nWy * (camY - cWy) + nWz * (camZ - cWz) <= 0) continue;

      const ndl = nWx * lx + nWy * ly + nWz * lz;
      const diffuse = ndl > 0 ? ndl : 0;
      const spec = diffuse > 0 ? Math.pow(diffuse, 6) * 0.07 : 0;
      const bright = Math.max(0, Math.min(1, 0.5 + 0.5 * diffuse + spec));
      const color = DIE_PALETTE[Math.round(bright * (PALETTE_STEPS - 1))];
      ctx.fillStyle = color;
      ctx.strokeStyle = color;

      ctx.beginPath();
      for (let v = 0; v < 3; v++) {
        const base = o + v * 3;
        const lx0 = verts[base];
        const ly0 = verts[base + 1];
        const lz0 = verts[base + 2];
        const wx = px + r00 * lx0 + r01 * ly0 + r02 * lz0;
        const wy = py + r10 * lx0 + r11 * ly0 + r12 * lz0;
        const wz = pz + r20 * lx0 + r21 * ly0 + r22 * lz0;
        this.project(wx, wy, wz, scratch, 0);
        const sx = scratch[0];
        const sy = scratch[1];
        vx[v] = sx;
        vy[v] = sy;
        if (v === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
        if (sx < minX) minX = sx;
        if (sx > maxX) maxX = sx;
        if (sy < minY) minY = sy;
        if (sy > maxY) maxY = sy;
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }

    // 骰子自身的点阵：只画面向镜头的面，位置由实际四元数旋转到世界坐标后投影。
    for (const face of FACES) {
      const basis = FACE_BASIS[face];
      const faceN = basis.n;
      const nWx = r00 * faceN[0] + r01 * faceN[1] + r02 * faceN[2];
      const nWy = r10 * faceN[0] + r11 * faceN[1] + r12 * faceN[2];
      const nWz = r20 * faceN[0] + r21 * faceN[1] + r22 * faceN[2];
      const fcx = px + r00 * faceN[0] * 0.5 + r01 * faceN[1] * 0.5 + r02 * faceN[2] * 0.5;
      const fcy = py + r10 * faceN[0] * 0.5 + r11 * faceN[1] * 0.5 + r12 * faceN[2] * 0.5;
      const fcz = pz + r20 * faceN[0] * 0.5 + r21 * faceN[1] * 0.5 + r22 * faceN[2] * 0.5;
      const dotCam = nWx * (camX - fcx) + nWy * (camY - fcy) + nWz * (camZ - fcz);
      if (dotCam <= 0.015) continue;
      const ndl = Math.max(0, nWx * lx + nWy * ly + nWz * lz);
      const pipPalette = face === 1 || face === 4 ? RED_PIP_PALETTE : NAVY_PIP_PALETTE;
      const pipColor = pipPalette[Math.round(Math.min(1, 0.34 + 0.66 * ndl) * (pipPalette.length - 1))];
      ctx.fillStyle = pipColor;
      const pips = PIP_LAYOUTS[face];
      const u = basis.u;
      const v = basis.v;
      const off = 0.512;
      for (const [pipU, pipV] of pips) {
        ctx.beginPath();
        for (let s = 0; s < PIP_SEGMENTS; s++) {
          const ang = (s / PIP_SEGMENTS) * Math.PI * 2;
          const du = Math.cos(ang) * PIP_RADIUS;
          const dv = Math.sin(ang) * PIP_RADIUS;
          const lx0 = faceN[0] * off + u[0] * (pipU + du) + v[0] * (pipV + dv);
          const ly0 = faceN[1] * off + u[1] * (pipU + du) + v[1] * (pipV + dv);
          const lz0 = faceN[2] * off + u[2] * (pipU + du) + v[2] * (pipV + dv);
          const wx = px + r00 * lx0 + r01 * ly0 + r02 * lz0;
          const wy = py + r10 * lx0 + r11 * ly0 + r12 * lz0;
          const wz = pz + r20 * lx0 + r21 * ly0 + r22 * lz0;
          this.project(wx, wy, wz, scratch, 0);
          if (s === 0) ctx.moveTo(scratch[0], scratch[1]);
          else ctx.lineTo(scratch[0], scratch[1]);
        }
        ctx.closePath();
        ctx.fill();
      }
    }

    // 透明语义代理：位置/尺寸跟随真实骰子投影，供无障碍与布局测试使用。
    const proxy = this.proxies[index];
    if (proxy && Number.isFinite(minX) && maxX > minX) {
      proxy.style.transform = `translate3d(${minX.toFixed(1)}px, ${minY.toFixed(1)}px, 0)`;
      proxy.style.width = `${Math.max(1, maxX - minX).toFixed(1)}px`;
      proxy.style.height = `${Math.max(1, maxY - minY).toFixed(1)}px`;
    }
  }

  // -------------------------------------------------------------------------
  // 测试/调试快照
  // -------------------------------------------------------------------------

  getSnapshot(): G01Snapshot {
    const frame = this.currentFrame;
    return {
      state: this.state,
      gameId: this.gameId,
      mode: this.mode,
      reducedMotion: this.reducedMotion,
      poses: frame ? frame.poses.map((p) => ({ x: p.x, y: p.y, z: p.z, q: [...p.q] as [number, number, number, number] })) : [],
      topFaces: frame ? [...frame.topFaces] as FaceValue[] : [],
      target: this.target ? { ...this.target, dice: [...this.target.dice] as [FaceValue, FaceValue, FaceValue] } : null,
      collisions: this.settleTrajectory?.collisions.length ?? 0,
      collisionEvents: this.settleTrajectory?.collisions.map((c) => ({ ...c })) ?? [],
      settleStartMs: this.settleStartMs,
      settleDurationMs: this.settleTrajectory?.durationMs ?? (this.reducedMotion ? SETTLE_DURATION_MS.reduced : SETTLE_DURATION_MS.normal),
    };
  }

  /** 当前实际朝上的面（从真实姿态计算，供测试验证 3D 朝向）。 */
  currentTopFaces(): FaceValue[] {
    return this.currentFrame ? [...this.currentFrame.topFaces] : [1, 1, 1];
  }

  // -------------------------------------------------------------------------
  // 清理
  // -------------------------------------------------------------------------

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    window.removeEventListener('resize', this.onWindowResize);
    if (this.mql && typeof this.mql.removeEventListener === 'function') {
      this.mql.removeEventListener('change', this.onMotionPreference);
    }
    this.mql = null;
    this.canvas.width = 0;
    this.canvas.height = 0;
    if (this.trayCanvas) {
      this.trayCanvas.width = 0;
      this.trayCanvas.height = 0;
    }
    this.trayCanvas = null;
    this.ctx = null;
    this.root.remove();
    this.currentFrame = null;
    this.settleTrajectory = null;
    this.target = null;
    this.lastDrawnNow = Number.NaN;
    this.lastDrawnState = '';
    this.lastDrawnSize = '';
  }

}
