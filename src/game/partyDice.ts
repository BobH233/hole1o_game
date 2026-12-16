// G01 三枚骰子的确定性三维运动与预计算收势轨迹。
// 不依赖随机数或渲染帧率：任何时刻的姿态只由（对局 id、服务器时间、权威点数）决定，
// 因此迟到结果、重连、慢帧与后台恢复都落在同一段物理轨迹上。
import {
  Matrix4,
  Quaternion,
  Vector3,
} from 'three';

export type DiePose = {
  x: number;
  y: number;
  z: number;
  /** 四元数 [x, y, z, w] */
  q: [number, number, number, number];
};

export type FaceValue = 1 | 2 | 3 | 4 | 5 | 6;

export const DIE_HALF = 0.5;
export const DIE_ROUND_RADIUS = 0.13;
export const DIE_MAX_HORIZONTAL_SUPPORT = (DIE_HALF - DIE_ROUND_RADIUS) * Math.sqrt(3) + DIE_ROUND_RADIUS;

/** 六面固定点阵，局部坐标以 -0.31..0.31 为界（圆角平面区 ±0.37 内）。 */
export const PIP_LAYOUTS: Record<FaceValue, ReadonlyArray<readonly [number, number]>> = {
  1: [[0, 0]],
  2: [[-0.23, -0.23], [0.23, 0.23]],
  3: [[-0.23, -0.23], [0, 0], [0.23, 0.23]],
  4: [[-0.23, -0.23], [0.23, -0.23], [-0.23, 0.23], [0.23, 0.23]],
  5: [[-0.23, -0.23], [0.23, -0.23], [0, 0], [-0.23, 0.23], [0.23, 0.23]],
  6: [[-0.22, -0.25], [-0.22, 0], [-0.22, 0.25], [0.22, -0.25], [0.22, 0], [0.22, 0.25]],
};

export const OPPOSITE_FACE: Record<FaceValue, FaceValue> = {
  1: 6,
  2: 5,
  3: 4,
  4: 3,
  5: 2,
  6: 1,
};

type Vec3 = readonly [number, number, number];

/** 局部面法线与贴面点阵基向量（u 向右、v 向下；u × v = -n）。 */
export const FACE_BASIS: Record<FaceValue, { n: Vec3; u: Vec3; v: Vec3 }> = {
  1: { n: [0, 1, 0], u: [1, 0, 0], v: [0, 0, 1] },
  6: { n: [0, -1, 0], u: [1, 0, 0], v: [0, 0, -1] },
  2: { n: [0, 0, 1], u: [1, 0, 0], v: [0, -1, 0] },
  5: { n: [0, 0, -1], u: [-1, 0, 0], v: [0, -1, 0] },
  3: { n: [1, 0, 0], u: [0, 0, -1], v: [0, -1, 0] },
  4: { n: [-1, 0, 0], u: [0, 0, 1], v: [0, -1, 0] },
};

export const FACES: readonly FaceValue[] = [1, 2, 3, 4, 5, 6];

export const TRAY_INNER = { hx: 2.95, hz: 1.25, corner: 0.32 };
export const TRAY_OUTER = { hx: 3.2, hz: 1.56, corner: 0.46, rimHeight: 0.14 };
export const DICE_LANES = [-1.85, 0, 1.85] as const;

const STEP_MS = 1 / 120 * 1000;
const STEP_SEC = STEP_MS / 1000;
const ARENA_X = 2.15;
const ARENA_Z = 0.42;
const ROLLING_MAX_MS = 9000;

function hashString(value: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 15;
  h = Math.imul(h, 2246822519);
  h ^= h >>> 13;
  return h >>> 0;
}

function unit(seed: string, salt: string): number {
  return hashString(`${seed}|${salt}`) / 4294967296;
}

function signed(seed: string, salt: string): number {
  return unit(seed, salt) * 2 - 1;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(t: number): number {
  const x = clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
}

function normalizeQuat(out: [number, number, number, number]): [number, number, number, number] {
  const len = Math.hypot(out[0], out[1], out[2], out[3]) || 1;
  out[0] /= len;
  out[1] /= len;
  out[2] /= len;
  out[3] /= len;
  return out;
}

/** 用四元数旋转向量的 y 分量（避免临时对象）。 */
function rotatedY(qx: number, qy: number, qz: number, qw: number, vx: number, vy: number, vz: number): number {
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  return vy + qw * ty + (qz * tx - qx * tz);
}

export function quatFromAxisAngle(ax: number, ay: number, az: number, angle: number): [number, number, number, number] {
  const len = Math.hypot(ax, ay, az) || 1;
  const s = Math.sin(angle / 2) / len;
  return [ax * s, ay * s, az * s, Math.cos(angle / 2)];
}

export function multiplyQuat(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
): [number, number, number, number] {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return normalizeQuat([
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ]);
}

export function conjugateQuat(q: readonly [number, number, number, number]): [number, number, number, number] {
  return [-q[0], -q[1], -q[2], q[3]];
}

/** 圆角立方体沿世界 Y 的最低点支撑高度（平放面为 0.5，角朝下最大约 0.771）。 */
export function supportHeight(q: readonly [number, number, number, number]): number {
  const [qx, qy, qz, qw] = q;
  const ay = Math.abs(rotatedY(qx, qy, qz, qw, 1, 0, 0));
  const by = Math.abs(rotatedY(qx, qy, qz, qw, 0, 1, 0));
  const cy = Math.abs(rotatedY(qx, qy, qz, qw, 0, 0, 1));
  return (DIE_HALF - DIE_ROUND_RADIUS) * (ay + by + cy) + DIE_ROUND_RADIUS;
}

/** 当前真实朝上的面：把六个面法线旋转到世界坐标后取 +Y 分量最大者。 */
export function faceUpFromQuaternion(q: readonly [number, number, number, number]): FaceValue {
  const [qx, qy, qz, qw] = q;
  let bestFace: FaceValue = 1;
  let bestY = -Infinity;
  for (const face of FACES) {
    const n = FACE_BASIS[face].n;
    const y = rotatedY(qx, qy, qz, qw, n[0], n[1], n[2]);
    if (y > bestY + 1e-7) {
      bestY = y;
      bestFace = face;
    }
  }
  return bestFace;
}

/** 构造一个让指定面精确朝上、点阵按托盘方向摆正（可再绕竖直轴偏航）的旋转。 */
export function quaternionForFaceUp(face: FaceValue, yaw = 0): [number, number, number, number] {
  const basis = FACE_BASIS[face];
  const local = new Matrix4().makeBasis(
    new Vector3(...basis.u),
    new Vector3(...basis.v),
    new Vector3(...basis.n),
  );
  const world = new Matrix4().makeBasis(
    new Vector3(1, 0, 0),
    new Vector3(0, 0, 1),
    new Vector3(0, 1, 0),
  );
  const rot = world.multiply(local.transpose());
  const quat = new Quaternion().setFromRotationMatrix(rot);
  if (yaw !== 0) {
    const yawQuat = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), yaw);
    quat.premultiply(yawQuat).normalize();
  }
  return [quat.x, quat.y, quat.z, quat.w];
}

// ---------------------------------------------------------------------------
// 圆角立方体在桌面平面上的真实投影碰撞（2D SAT，锐角立方体包络略保守）
// ---------------------------------------------------------------------------

type Point2 = [number, number];

export function projectedDiceHull(q: readonly [number, number, number, number]): number[] {
  const [x, y, z, w] = q;
  const r00 = 1 - 2 * (y * y + z * z);
  const r01 = 2 * (x * y - w * z);
  const r02 = 2 * (x * z + w * y);
  const r20 = 2 * (x * z - w * y);
  const r21 = 2 * (y * z + w * x);
  const r22 = 1 - 2 * (x * x + y * y);
  const pts: Point2[] = [];
  for (let sx = -1; sx <= 1; sx += 2) {
    for (let sy = -1; sy <= 1; sy += 2) {
      for (let sz = -1; sz <= 1; sz += 2) {
        const lx = sx * DIE_HALF;
        const ly = sy * DIE_HALF;
        const lz = sz * DIE_HALF;
        pts.push([r00 * lx + r01 * ly + r02 * lz, r20 * lx + r21 * ly + r22 * lz]);
      }
    }
  }
  pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o: Point2, a: Point2, b: Point2): number => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: Point2[] = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 1e-8) lower.pop();
    lower.push(p);
  }
  const upper: Point2[] = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 1e-8) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  const hull = lower.concat(upper);
  const flat: number[] = [];
  for (const p of hull) flat.push(p[0], p[1]);
  return flat;
}

/** 返回把 A 推离 B 的最小平移（方向 A→B，深度>0），不相交返回 null。 */
export function diceHullOverlap(hullA: readonly number[], hullB: readonly number[], cx: number, cz: number): { nx: number; nz: number; depth: number } | null {
  let bestDepth = Infinity;
  let bestNx = 0;
  let bestNz = 0;
  for (let poly = 0; poly < 2; poly++) {
    const hull = poly === 0 ? hullA : hullB;
    const count = hull.length / 2;
    for (let i = 0; i < count; i++) {
      const j = (i + 1) % count;
      const ex = hull[j * 2] - hull[i * 2];
      const ez = hull[j * 2 + 1] - hull[i * 2 + 1];
      const len = Math.hypot(ex, ez);
      if (len < 1e-6) continue;
      const ax = -ez / len;
      const az = ex / len;
      let minA = Infinity;
      let maxA = -Infinity;
      for (let k = 0; k < hullA.length; k += 2) {
        const p = hullA[k] * ax + hullA[k + 1] * az;
        if (p < minA) minA = p;
        if (p > maxA) maxA = p;
      }
      let minB = Infinity;
      let maxB = -Infinity;
      for (let k = 0; k < hullB.length; k += 2) {
        const p = (hullB[k] + cx) * ax + (hullB[k + 1] + cz) * az;
        if (p < minB) minB = p;
        if (p > maxB) maxB = p;
      }
      const penA = maxA - minB;
      const penB = maxB - minA;
      if (penA <= 0 || penB <= 0) return null;
      const depth = Math.min(penA, penB);
      if (depth < bestDepth) {
        bestDepth = depth;
        if (cx * ax + cz * az >= 0) {
          bestNx = ax;
          bestNz = az;
        } else {
          bestNx = -ax;
          bestNz = -az;
        }
      }
    }
  }
  if (!Number.isFinite(bestDepth)) return null;
  return { nx: bestNx, nz: bestNz, depth: bestDepth };
}
const projectedHull = projectedDiceHull;
const satOverlap = diceHullOverlap;

export function sanitizeDiceValues(raw: unknown): [FaceValue, FaceValue, FaceValue] | null {
  if (!Array.isArray(raw) || raw.length < 3) return null;
  const out: FaceValue[] = [];
  for (let i = 0; i < 3; i++) {
    const n = Number(raw[i]);
    if (!Number.isFinite(n)) return null;
    out.push(clamp(Math.round(n), 1, 6) as FaceValue);
  }
  return [out[0], out[1], out[2]];
}

// ---------------------------------------------------------------------------
// 起掷 → 揭晓前的持续滚动（预计算 120Hz 物理轨迹，可任意跳时采样）
// ---------------------------------------------------------------------------

interface RollingTrack {
  x: Float32Array;
  y: Float32Array;
  z: Float32Array;
  q: Float32Array;
}

interface RollingBody {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  q: [number, number, number, number];
  wx: number;
  wy: number;
  wz: number;
  grounded: boolean;
  impacts: number;
}

export interface RollingContactEvent {
  timeMs: number;
  a: number;
  b: number;
  kind: 'die' | 'wall';
  speed: number;
}

export interface RollingTrajectory {
  stepMs: number;
  durationMs: number;
  frameCount: number;
  reduced: boolean;
  tracks: [RollingTrack, RollingTrack, RollingTrack];
  contacts: RollingContactEvent[];
}

const rollingCache = new Map<string, RollingTrajectory>();

function buildRollingTrajectory(gameId: string, reduced: boolean): RollingTrajectory {
  const frameCount = Math.floor(ROLLING_MAX_MS / STEP_MS) + 1;
  const dt = STEP_SEC;
  const gravity = reduced ? 12 : 19;
  const restitution = reduced ? 0.14 : 0.6;
  const friction = reduced ? 0.06 : 0.06;
  const airDrag = 0.01;
  const spinFriction = reduced ? 0.1 : 0.09;
  const spinAirDrag = 0.03;
  const wallRest = reduced ? 0.45 : 0.86;
  const bounceThreshold = reduced ? 0.22 : 0.6;

  const bodies: Array<RollingBody & { hull: number[] }> = [];
  for (let i = 0; i < 3; i++) {
    // 起掷位置集中在左侧/中间，三枚骰子从高处落下后向桌面右侧滚散开去。
    const startX = reduced ? [-1.5, 0.0, 1.45][i] : [-1.62, -0.16, 1.3][i];
    const startZ = [0.13, -0.17, 0.07][i];
    const yaw = signed(gameId, `yaw0${i}`) * 0.32 + [0.2, 0.55, -0.28][i];
    const tiltAxis: [number, number, number] = [
      unit(gameId, `ta${i}`) - 0.5 + 0.4,
      (unit(gameId, `tb${i}`) - 0.5) * 0.22,
      unit(gameId, `tc${i}`) - 0.5 + 0.35,
    ];
    const tilt = unit(gameId, `tl${i}`) * 0.85 + 0.85;
    const q0 = multiplyQuat(
      quatFromAxisAngle(0, 1, 0, yaw),
      quatFromAxisAngle(tiltAxis[0], tiltAxis[1], tiltAxis[2], tilt),
    );
    const support = supportHeight(q0);
    const drop = reduced
      ? [0.36, 0.48, 0.3][i] * (0.92 + unit(gameId, `dh${i}`) * 0.16)
      : [0.78, 1.0, 0.72][i] * (0.93 + unit(gameId, `dh${i}`) * 0.16);
    const spinAxisBase = [
      [1, 0.55, 0.35],
      [-0.5, 0.85, 0.45],
      [0.65, -0.4, 0.8],
    ][i];
    const spinSign = unit(gameId, `ssign${i}`) > 0.5 ? 1 : -1;
    const spinMag = reduced
      ? [1.65, 1.95, 1.38][i] * (0.92 + unit(gameId, `sm${i}`) * 0.16)
      : [11.2, 13.4, 10.0][i] * (0.9 + unit(gameId, `sm${i}`) * 0.2);
    const axisLen = Math.hypot(spinAxisBase[0], spinAxisBase[1] + signed(gameId, `sa${i}`) * 0.18, spinAxisBase[2] + signed(gameId, `sb${i}`) * 0.18);
    const ax = spinAxisBase[0] / axisLen;
    const ay = (spinAxisBase[1] + signed(gameId, `sa${i}`) * 0.18) / axisLen;
    const az = (spinAxisBase[2] + signed(gameId, `sb${i}`) * 0.18) / axisLen;
    const jitter = 0.92 + unit(gameId, `vj${i}`) * 0.16;
    const vx = reduced
      ? [0.26, 0.12, 0.2][i] * jitter
      : [1.7, 1.85, 1.75][i] * jitter;
    const vz = reduced
      ? [0.02, -0.025, 0.015][i]
      : [0.16, -0.14, 0.1][i] * (0.8 + unit(gameId, `vzj${i}`) * 0.4);
    const vy = reduced ? 0 : [-0.35, 0.3, -0.2][i];
    bodies.push({
      x: startX,
      y: support + drop,
      z: startZ,
      vx,
      vy,
      vz,
      q: q0,
      wx: ax * spinMag * spinSign,
      wy: ay * spinMag * spinSign,
      wz: az * spinMag * spinSign,
      grounded: false,
      impacts: 0,
      hull: projectedHull(q0),
    });
  }
  // 起掷瞬间若两枚骰子投影重叠，预先沿最小穿透方向错开少量，避免首帧跳变。
  for (let pass = 0; pass < 2; pass++) {
    for (let a = 0; a < 3; a++) {
      for (let b = a + 1; b < 3; b++) {
        const A = bodies[a];
        const B = bodies[b];
        const hit = satOverlap(A.hull, B.hull, B.x - A.x, B.z - A.z);
        if (!hit) continue;
        A.x -= hit.nx * hit.depth * 0.5;
        A.z -= hit.nz * hit.depth * 0.5;
        B.x += hit.nx * hit.depth * 0.5;
        B.z += hit.nz * hit.depth * 0.5;
      }
    }
  }

  const tracks: [RollingTrack, RollingTrack, RollingTrack] = [0, 1, 2].map(() => ({
    x: new Float32Array(frameCount),
    y: new Float32Array(frameCount),
    z: new Float32Array(frameCount),
    q: new Float32Array(frameCount * 4),
  })) as [RollingTrack, RollingTrack, RollingTrack];
  const contacts: RollingContactEvent[] = [];
  const qDelta = new Quaternion();
  const qTmp = new Quaternion();

  const record = (frame: number, i: number): void => {
    const b = bodies[i];
    const t = tracks[i];
    t.x[frame] = b.x;
    t.y[frame] = b.y;
    t.z[frame] = b.z;
    t.q[frame * 4] = b.q[0];
    t.q[frame * 4 + 1] = b.q[1];
    t.q[frame * 4 + 2] = b.q[2];
    t.q[frame * 4 + 3] = b.q[3];
  };
  for (let i = 0; i < 3; i++) record(0, i);

  let groundedPairs = new Set<string>();

  for (let frame = 1; frame < frameCount; frame++) {
    const tMs = frame * STEP_MS;
    for (let i = 0; i < 3; i++) {
      const b = bodies[i];
      // 姿态积分 + 持续摩擦衰减：不同骰子拥有不同初始角速度与转动惯量。
      const mag = Math.hypot(b.wx, b.wy, b.wz);
      if (mag > 1e-5) {
        qDelta.setFromAxisAngle(new Vector3(b.wx / mag, b.wy / mag, b.wz / mag), mag * dt);
        qTmp.set(b.q[0], b.q[1], b.q[2], b.q[3]).premultiply(qDelta).normalize();
        b.q = [qTmp.x, qTmp.y, qTmp.z, qTmp.w];
      }
      const spinDecay = Math.exp(-(b.grounded ? spinFriction : spinAirDrag) * dt);
      b.wx *= spinDecay;
      b.wy *= spinDecay;
      b.wz *= spinDecay;

      const support = supportHeight(b.q);
      if (b.grounded) {
        // 贴桌滚动：转轴变化时圆心随最低点支撑高度起伏；水平速度受桌面摩擦减速。
        b.y = support;
        const damp = Math.exp(-friction * dt);
        b.vx *= damp;
        b.vz *= damp;
      } else {
        b.vy -= gravity * dt;
        b.y += b.vy * dt;
        b.vx *= Math.exp(-airDrag * dt);
        b.vz *= Math.exp(-airDrag * dt);
        if (b.y <= support) {
          b.y = support;
          const impactSpeed = -b.vy;
          if (impactSpeed > bounceThreshold) {
            b.grounded = false;
            b.vy = impactSpeed * restitution;
          } else {
            b.vy = 0;
            b.grounded = true;
          }
          if (impactSpeed > 0.35) {
            b.impacts += 1;
            // 触桌瞬间：转速下降、转轴受切向摩擦扭转，并改变水平滚动方向/阻尼。
            const spinKeep = reduced ? 0.78 : 0.8 + unit(gameId, `sk${i}${b.impacts}`) * 0.1;
            const twist = signed(gameId, `tw${i}${b.impacts}`) * (reduced ? 0.1 : 0.42);
            const shift = b.impacts % 2 === 0 ? 1 : -1;
            const cosT = Math.cos(twist * shift);
            const sinT = Math.sin(twist * shift);
            const nwx = b.wx * cosT + b.wz * sinT;
            const nwz = -b.wx * sinT + b.wz * cosT;
            b.wx = nwx * spinKeep + (reduced ? 0 : b.vz * 0.32);
            b.wy = b.wy * spinKeep * (0.82 + unit(gameId, `wy${i}${b.impacts}`) * 0.36) + (reduced ? 0 : signed(gameId, `wyk${i}${b.impacts}`) * 0.9);
            b.wz = nwz * spinKeep - (reduced ? 0 : b.vx * 0.32);
            const slideKeep = reduced ? 0.95 : 0.97;
            b.vx *= slideKeep;
            b.vz *= slideKeep;
            if (!reduced) {
              const kick = signed(gameId, `dk${i}${b.impacts}`) * 0.16;
              const vx = b.vx * Math.cos(kick) - b.vz * Math.sin(kick);
              const vz = b.vx * Math.sin(kick) + b.vz * Math.cos(kick);
              b.vx = vx;
              b.vz = vz;
            }
          }
        }
      }

      b.x += b.vx * dt;
      b.z += b.vz * dt;

      // 桌盘内壁反弹（保持骰子在托盘内）。
      let wallSpeed = 0;
      if (b.x < -ARENA_X) {
        b.x = -ARENA_X;
        wallSpeed = Math.max(wallSpeed, Math.abs(b.vx));
        b.vx = Math.abs(b.vx) * wallRest;
        if (!reduced) b.wy += signed(gameId, `wxl${i}`) * 0.6;
      } else if (b.x > ARENA_X) {
        b.x = ARENA_X;
        wallSpeed = Math.max(wallSpeed, Math.abs(b.vx));
        b.vx = -Math.abs(b.vx) * wallRest;
        if (!reduced) b.wy -= signed(gameId, `wxr${i}`) * 0.6;
      }
      if (b.z < -ARENA_Z) {
        b.z = -ARENA_Z;
        wallSpeed = Math.max(wallSpeed, Math.abs(b.vz));
        b.vz = Math.abs(b.vz) * wallRest;
      } else if (b.z > ARENA_Z) {
        b.z = ARENA_Z;
        wallSpeed = Math.max(wallSpeed, Math.abs(b.vz));
        b.vz = -Math.abs(b.vz) * wallRest;
      }
      if (wallSpeed > 0.35) {
        contacts.push({ timeMs: tMs, a: i, b: i, kind: 'wall', speed: wallSpeed });
      }
    }

    // 骰子互碰：用真实朝向的立方体桌面投影做 SAT 分离，接触时交换冲量并改变转轴。
    for (let i = 0; i < 3; i++) bodies[i].hull = projectedHull(bodies[i].q);
    for (let pass = 0; pass < 6; pass++) {
      let any = false;
      for (let a = 0; a < 3; a++) {
        for (let b = a + 1; b < 3; b++) {
          const A = bodies[a];
          const B = bodies[b];
          const hit = satOverlap(A.hull, B.hull, B.x - A.x, B.z - A.z);
          if (!hit) continue;
          const { nx, nz, depth } = hit;
          A.x -= nx * depth * 0.5;
          A.z -= nz * depth * 0.5;
          B.x += nx * depth * 0.5;
          B.z += nz * depth * 0.5;
          const vn = (B.vx - A.vx) * nx + (B.vz - A.vz) * nz;
          const pairKey = `${frame}:${a}:${b}:${pass}`;
          if (vn < -0.04) {
            const speed = -vn;
            const e = reduced ? 0.06 : 0.78;
            const j = -(1 + e) * vn * 0.5;
            A.vx -= j * nx;
            A.vz -= j * nz;
            B.vx += j * nx;
            B.vz += j * nz;
            if (pass === 0 && speed > 0.25 && !groundedPairs.has(pairKey)) {
              groundedPairs.add(pairKey);
              contacts.push({ timeMs: tMs, a, b, kind: 'die', speed });
            }
            if (!reduced) {
              const kick = Math.min(1.5, speed * 0.55);
              A.wx += -nz * kick;
              A.wz += nx * kick;
              A.wy += (unit(gameId, `ck${a}${b}${frame}`) - 0.5) * 1.2;
              B.wx -= -nz * kick * 0.55;
              B.wz -= nx * kick * 0.55;
              B.wy -= (unit(gameId, `ckb${a}${b}${frame}`) - 0.5) * 1.0;
            }
          }
          any = true;
        }
      }
      if (!any) break;
    }
    for (let i = 0; i < 3; i++) record(frame, i);
  }

  return {
    stepMs: STEP_MS,
    durationMs: (frameCount - 1) * STEP_MS,
    frameCount,
    reduced,
    tracks,
    contacts,
  };
}

export function getRollingTrajectory(gameId: string, reduced = false): RollingTrajectory {
  const key = `${gameId}|${reduced ? 1 : 0}`;
  const cached = rollingCache.get(key);
  if (cached) {
    rollingCache.delete(key);
    rollingCache.set(key, cached);
    return cached;
  }
  const built = buildRollingTrajectory(gameId, reduced);
  rollingCache.set(key, built);
  if (rollingCache.size > 6) {
    const oldest = rollingCache.keys().next().value;
    if (oldest !== undefined) rollingCache.delete(oldest);
  }
  return built;
}

const _rollA = new Quaternion();
const _rollB = new Quaternion();
const _rollOut = new Quaternion();

function sampleTrackAt(track: RollingTrack, tMs: number, durationMs: number): DiePose {
  const frame = clamp(tMs / STEP_MS, 0, Math.round(durationMs / STEP_MS));
  const i0 = Math.floor(frame);
  const i1 = Math.min(i0 + 1, Math.round(durationMs / STEP_MS));
  const f = frame - i0;
  if (f < 1e-6 || i0 === i1) {
    return {
      x: track.x[i0],
      y: track.y[i0],
      z: track.z[i0],
      q: [track.q[i0 * 4], track.q[i0 * 4 + 1], track.q[i0 * 4 + 2], track.q[i0 * 4 + 3]],
    };
  }
  _rollA.set(track.q[i0 * 4], track.q[i0 * 4 + 1], track.q[i0 * 4 + 2], track.q[i0 * 4 + 3]);
  _rollB.set(track.q[i1 * 4], track.q[i1 * 4 + 1], track.q[i1 * 4 + 2], track.q[i1 * 4 + 3]);
  _rollOut.copy(_rollA).slerp(_rollB, f);
  const q: [number, number, number, number] = [_rollOut.x, _rollOut.y, _rollOut.z, _rollOut.w];
  return {
    x: track.x[i0] + (track.x[i1] - track.x[i0]) * f,
    y: Math.max(track.y[i0] + (track.y[i1] - track.y[i0]) * f, supportHeight(q)),
    z: track.z[i0] + (track.z[i1] - track.z[i0]) * f,
    q,
  };
}

export function rollingPose(gameId: string, index: number, elapsedMs: number, reduced = false): DiePose {
  const traj = getRollingTrajectory(gameId, reduced);
  const t = clamp(Number.isFinite(elapsedMs) ? elapsedMs : 0, 0, traj.durationMs);
  return sampleTrackAt(traj.tracks[clamp(index, 0, 2)], t, traj.durationMs);
}

/** 起掷阶段空间角速度（用于收势起点的惯性衔接）。 */
function rollingAngularVelocity(gameId: string, index: number, elapsedMs: number, reduced: boolean): [number, number, number] {
  const dtMs = 0.5;
  const a = rollingPose(gameId, index, elapsedMs - dtMs, reduced).q;
  const b = rollingPose(gameId, index, elapsedMs + dtMs, reduced).q;
  const dq = multiplyQuat(b, conjugateQuat(a));
  let [x, y, z, w] = dq;
  if (w < 0) {
    x = -x;
    y = -y;
    z = -z;
    w = -w;
  }
  const sinHalf = Math.hypot(x, y, z);
  if (sinHalf < 1e-8) return [0, 0, 0];
  const angle = 2 * Math.atan2(sinHalf, w);
  const scale = angle / sinHalf / (dtMs / 1000);
  return [x * scale, y * scale, z * scale];
}

// ---------------------------------------------------------------------------
// 结果到达后的收势轨迹（预计算、逐帧采样）
// ---------------------------------------------------------------------------

export interface DiceCollisionEvent {
  timeMs: number;
  a: number;
  b: number;
  /** 接触前的法向接近速度（世界单位/秒） */
  speed: number;
}

export interface DiceTrajectory {
  stepMs: number;
  durationMs: number;
  frameCount: number;
  reduced: boolean;
  targets: [FaceValue, FaceValue, FaceValue];
  collisions: DiceCollisionEvent[];
  tracks: Array<{
    durationMs: number;
    x: Float32Array;
    y: Float32Array;
    z: Float32Array;
    q: Float32Array;
  }>;
}

export interface DiceFrame {
  poses: [DiePose, DiePose, DiePose];
  topFaces: [FaceValue, FaceValue, FaceValue];
}

interface SettleBody {
  index: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vz: number;
  h: number;
  vy: number;
  q: [number, number, number, number];
  wx: number;
  wy: number;
  wz: number;
  qFinal: [number, number, number, number];
  steps: number;
  done: boolean;
  finalX: number;
  finalZ: number;
  finalQ: [number, number, number, number];
  blendStart: number;
  inertiaDamp: number;
  hull: number[];
}

export interface BuildTrajectoryOptions {
  gameId: string;
  /** 收势开始瞬间，相对本局 startMs 的服务器时间。 */
  elapsedMsAtSettle: number;
  targets: readonly [number, number, number];
  reduced?: boolean;
}

interface BuildAttemptResult {
  tracks: DiceTrajectory['tracks'];
  collisions: DiceCollisionEvent[];
}

const NORMAL_SETTLE_STEPS = [76, 86, 92]; // 633ms / 717ms / 767ms，逐颗错峰停稳
const REDUCED_SETTLE_STEPS = [38, 44, 36]; // 317ms / 367ms / 300ms

function buildSettleAttempt(
  opts: BuildTrajectoryOptions,
  targets: [FaceValue, FaceValue, FaceValue],
  impulseScale: number,
  offsetZPending: number,
): BuildAttemptResult {
  const reduced = Boolean(opts.reduced);
  const gameId = opts.gameId;
  const stepsForDie = reduced ? REDUCED_SETTLE_STEPS : NORMAL_SETTLE_STEPS;
  const maxSteps = Math.max(...stepsForDie);
  const stepMs = STEP_MS;
  const frameCount = maxSteps + 1;
  const durationMs = maxSteps * stepMs;
  const dtMs = 0.5;

  const startPoses = [0, 1, 2].map((i) => rollingPose(gameId, i, opts.elapsedMsAtSettle, reduced));
  const order = [0, 1, 2].sort((a, b) => startPoses[a].x - startPoses[b].x || a - b);
  const groupCenter = clamp(signed(gameId, `gc${offsetZPending}`) * 0.08, -0.08, 0.08);
  const slotX = [groupCenter - 1.38, groupCenter, groupCenter + 1.38];
  const slotZ = [-0.15, 0.16, -0.05];

  const bodies: SettleBody[] = [];
  for (let orderPos = 0; orderPos < 3; orderPos++) {
    const i = order[orderPos];
    const start = startPoses[i];
    const omega = rollingAngularVelocity(gameId, i, opts.elapsedMsAtSettle, reduced);
    const before = rollingPose(gameId, i, opts.elapsedMsAtSettle - dtMs, reduced);
    const after = rollingPose(gameId, i, opts.elapsedMsAtSettle + dtMs, reduced);
    const driftVx = (after.x - before.x) / (2 * dtMs / 1000);
    const driftVz = (after.z - before.z) / (2 * dtMs / 1000);
    const hNow = Math.max(0, start.y - supportHeight(start.q));
    const hBefore = Math.max(0, before.y - supportHeight(before.q));
    const hAfter = Math.max(0, after.y - supportHeight(after.q));
    const vyRaw = (hAfter - hBefore) / (2 * dtMs / 1000);
    const vy = clamp(vyRaw, reduced ? -0.2 : -3.6, reduced ? 0.2 : 3.6);
    const yaw = signed(gameId, `yaw${i}`) * (reduced ? 0.07 : 0.2);
    const qFinal = quaternionForFaceUp(targets[i], yaw);
    // 收势开始时给两侧骰子一个朝内的轻微冲量，与仍在滚动的速度叠加，制造可信碰撞后错开。
    const baseKick = reduced ? 0 : 1.55;
    let kickDir = 0;
    if (orderPos === 0) kickDir = 1;
    else if (orderPos === 2) kickDir = -1;
    else kickDir = signed(gameId, `midkick${offsetZPending}`) > 0 ? 1 : -1;
    const kick = kickDir * baseKick * impulseScale * (orderPos === 1 ? 0.6 : 1);
    bodies.push({
      index: i,
      x: start.x,
      y: start.y,
      z: start.z,
      vx: driftVx + kick,
      vz: driftVz + (reduced ? 0 : signed(gameId, `vz${orderPos}`) * 0.12),
      h: hNow,
      vy,
      q: [...start.q],
      wx: omega[0],
      wy: omega[1],
      wz: omega[2],
      qFinal,
      steps: stepsForDie[i],
      done: false,
      finalX: slotX[orderPos] + signed(gameId, `fx${i}`) * 0.02,
      finalZ: slotZ[orderPos] + signed(gameId, `fz${i}`) * 0.025,
      finalQ: qFinal,
      blendStart: Math.floor(stepsForDie[i] * (reduced ? 0.14 : 0.36)),
      inertiaDamp: reduced ? 3.8 : [4.6, 5.4, 4.9][i] + unit(gameId, `damp${i}`) * 0.5,
      hull: projectedHull(start.q),
    });
  }

  const tracks: DiceTrajectory['tracks'] = [0, 1, 2].map(() => ({
    durationMs,
    x: new Float32Array(frameCount),
    y: new Float32Array(frameCount),
    z: new Float32Array(frameCount),
    q: new Float32Array(frameCount * 4),
  }));
  const collisions: DiceCollisionEvent[] = [];
  const qFree = new Quaternion();
  const qOut = new Quaternion();
  const qFinalQ = new Quaternion();
  const qDelta = new Quaternion();
  const dt = stepMs / 1000;
  const gravity = reduced ? 10 : 25;
  const restitution = reduced ? 0.08 : 0.4;
  const stageFrac = reduced ? 0.1 : 0.17;

  const record = (frame: number, body: SettleBody): void => {
    const track = tracks[body.index];
    let q = body.q;
    let x = body.x;
    let z = body.z;
    let y = supportHeight(q) + (body.done ? 0 : Math.max(0, body.h));
    if (body.done) {
      q = body.finalQ;
      x = body.finalX;
      z = body.finalZ;
      y = supportHeight(q);
    }
    track.x[frame] = x;
    track.y[frame] = y;
    track.z[frame] = z;
    track.q[frame * 4] = q[0];
    track.q[frame * 4 + 1] = q[1];
    track.q[frame * 4 + 2] = q[2];
    track.q[frame * 4 + 3] = q[3];
  };

  for (const body of bodies) record(0, body);

  for (let frame = 1; frame < frameCount; frame++) {
    const active: SettleBody[] = [];
    for (const b of bodies) {
      if (b.done || frame >= b.steps) {
        if (!b.done) {
          b.done = true;
          b.x = b.finalX;
          b.z = b.finalZ;
          b.vx = 0;
          b.vz = 0;
          b.h = 0;
          b.vy = 0;
          b.y = supportHeight(b.finalQ);
          b.q = [...b.finalQ];
        }
        record(frame, b);
        continue;
      }
      active.push(b);
      const u = frame / b.steps;
      const kp = reduced ? 18 : 24;
      const kd = reduced ? 8.8 : 9.6;
      const ax = kp * (b.finalX - b.x) - kd * b.vx;
      const az = kp * (b.finalZ - b.z) - kd * b.vz;
      b.vx += ax * dt;
      b.vz += az * dt;
      b.x += b.vx * dt;
      b.z += b.vz * dt;
      if (b.x < -ARENA_X) {
        b.x = -ARENA_X;
        b.vx = Math.abs(b.vx) * 0.35;
      } else if (b.x > ARENA_X) {
        b.x = ARENA_X;
        b.vx = -Math.abs(b.vx) * 0.35;
      }
      if (b.z < -ARENA_Z) {
        b.z = -ARENA_Z;
        b.vz = Math.abs(b.vz) * 0.35;
      } else if (b.z > ARENA_Z) {
        b.z = ARENA_Z;
        b.vz = -Math.abs(b.vz) * 0.35;
      }
      if (u <= 0.72) {
        b.vy -= gravity * dt;
        b.h += b.vy * dt;
        if (b.h <= 0) {
          b.h = 0;
          if (b.vy < 0) {
            const rebound = -b.vy * restitution;
            b.vy = rebound < 0.34 ? 0 : rebound;
          }
        }
      } else {
        b.h = Math.max(0, b.h * Math.max(0, 1 - (u - 0.72) / 0.12));
        b.vy = 0;
      }
      const omegaMag = Math.hypot(b.wx, b.wy, b.wz);
      if (omegaMag > 1e-5) {
        const ang = omegaMag * dt;
        qDelta.setFromAxisAngle(new Vector3(b.wx / omegaMag, b.wy / omegaMag, b.wz / omegaMag), ang);
        qFree.set(b.q[0], b.q[1], b.q[2], b.q[3]);
        qFree.premultiply(qDelta).normalize();
        b.q = [qFree.x, qFree.y, qFree.z, qFree.w];
      }
      const decay = Math.exp(-b.inertiaDamp * dt);
      b.wx *= decay;
      b.wy *= decay;
      b.wz *= decay;
      if (frame >= b.blendStart) {
        const alpha = smoothstep((frame - b.blendStart + 1) / (b.steps - b.blendStart));
        qFree.set(b.q[0], b.q[1], b.q[2], b.q[3]);
        qFinalQ.set(b.finalQ[0], b.finalQ[1], b.finalQ[2], b.finalQ[3]);
        qOut.copy(qFree).slerp(qFinalQ, alpha);
        if (alpha >= 1) {
          b.q = [...b.finalQ];
        } else {
          b.q = [qOut.x, qOut.y, qOut.z, qOut.w];
        }
      }
      b.y = supportHeight(b.q) + Math.max(0, b.h);
      record(frame, b);
    }

    if (active.length > 1) {
      for (const b of active) b.hull = projectedHull(b.q);
      for (let pass = 0; pass < 6; pass++) {
        let hadContact = false;
        for (let a = 0; a < active.length; a++) {
          for (let b = a + 1; b < active.length; b++) {
            const A = active[a];
            const B = active[b];
            const hit = satOverlap(A.hull, B.hull, B.x - A.x, B.z - A.z);
            if (!hit) continue;
            hadContact = true;
            const { nx, nz, depth } = hit;
            A.x -= nx * depth * 0.5;
            A.z -= nz * depth * 0.5;
            B.x += nx * depth * 0.5;
            B.z += nz * depth * 0.5;
            const vn = (B.vx - A.vx) * nx + (B.vz - A.vz) * nz;
            if (vn < -0.04) {
              const speed = -vn;
              const j = -(1 + restitution) * vn * 0.5;
              A.vx -= j * nx;
              A.vz -= j * nz;
              B.vx += j * nx;
              B.vz += j * nz;
              if (pass === 0 && speed > 0.25) {
                collisions.push({ timeMs: frame * stepMs, a: A.index, b: B.index, speed });
              }
              if (!reduced) {
                const kick = Math.min(1.4, speed * 0.65);
                A.wx += -nz * kick;
                A.wz += nx * kick;
                A.wy += 0.35 * kick;
                B.wx += -nz * kick * 0.6;
                B.wz += nx * kick * 0.6;
              }
            }
            A.x = clamp(A.x, -ARENA_X, ARENA_X);
            B.x = clamp(B.x, -ARENA_X, ARENA_X);
            A.z = clamp(A.z, -ARENA_Z, ARENA_Z);
            B.z = clamp(B.z, -ARENA_Z, ARENA_Z);
          }
        }
        if (!hadContact) break;
      }
      // 碰撞修正后同步写入当前帧位置。
      for (const b of active) record(frame, b);
    }
  }

  // 末段贴近最终落点收尾，确保停稳时完全静止在目标位置上。
  for (const b of bodies) {
    const track = tracks[b.index];
    const startFrame = Math.max(1, b.steps - Math.ceil(b.steps * stageFrac));
    for (let frame = startFrame; frame <= b.steps; frame++) {
      const t = (frame - startFrame) / Math.max(1, b.steps - startFrame);
      const s = smoothstep(t);
      track.x[frame] = track.x[frame] * (1 - s) + b.finalX * s;
      track.z[frame] = track.z[frame] * (1 - s) + b.finalZ * s;
    }
    for (let frame = b.steps; frame < frameCount; frame++) {
      track.x[frame] = b.finalX;
      track.z[frame] = b.finalZ;
      track.y[frame] = supportHeight(b.finalQ);
      track.q[frame * 4] = b.finalQ[0];
      track.q[frame * 4 + 1] = b.finalQ[1];
      track.q[frame * 4 + 2] = b.finalQ[2];
      track.q[frame * 4 + 3] = b.finalQ[3];
    }
  }

  // 保守校正：任何一帧都按真实朝向消除桌面投影重叠（末段归位不产生穿插）。
  const _hulls: number[][] = [[], [], []];
  const _qs: Array<[number, number, number, number]> = [[0, 0, 0, 1], [0, 0, 0, 1], [0, 0, 0, 1]];
  for (let frame = 0; frame < frameCount; frame++) {
    for (let i = 0; i < 3; i++) {
      const q = _qs[i];
      q[0] = tracks[i].q[frame * 4];
      q[1] = tracks[i].q[frame * 4 + 1];
      q[2] = tracks[i].q[frame * 4 + 2];
      q[3] = tracks[i].q[frame * 4 + 3];
      _hulls[i] = projectedHull(q);
    }
    for (let pass = 0; pass < 6; pass++) {
      let any = false;
      for (let a = 0; a < 3; a++) {
        for (let b = a + 1; b < 3; b++) {
          const hit = satOverlap(_hulls[a], _hulls[b], tracks[b].x[frame] - tracks[a].x[frame], tracks[b].z[frame] - tracks[a].z[frame]);
          if (!hit) continue;
          any = true;
          const push = hit.depth * 0.5;
          tracks[a].x[frame] -= hit.nx * push;
          tracks[a].z[frame] -= hit.nz * push;
          tracks[b].x[frame] += hit.nx * push;
          tracks[b].z[frame] += hit.nz * push;
        }
      }
      if (!any) break;
    }
  }

  return { tracks, collisions };
}

export function buildSettleTrajectory(opts: BuildTrajectoryOptions): DiceTrajectory {
  const reduced = Boolean(opts.reduced);
  const gameId = opts.gameId;
  const targets: [FaceValue, FaceValue, FaceValue] = [
    clamp(Math.round(opts.targets[0] || 1), 1, 6) as FaceValue,
    clamp(Math.round(opts.targets[1] || 1), 1, 6) as FaceValue,
    clamp(Math.round(opts.targets[2] || 1), 1, 6) as FaceValue,
  ];
  const maxSteps = Math.max(...(reduced ? REDUCED_SETTLE_STEPS : NORMAL_SETTLE_STEPS));
  let attempt = buildSettleAttempt(opts, targets, 1, 0);
  if (!reduced && attempt.collisions.length === 0) {
    // 若起掷速度恰好让收势没有接触，略微加大朝内冲量重算，确保收势阶段有可信的互碰/反弹。
    for (const [scale, offset] of [[1.45, 1], [1.95, 2], [2.6, 3], [3.3, 4], [4.2, 5]] as const) {
      const next = buildSettleAttempt(opts, targets, scale, offset);
      if (next.collisions.length > 0) {
        attempt = next;
        break;
      }
      attempt = next;
    }
  }
  return {
    stepMs: STEP_MS,
    durationMs: maxSteps * STEP_MS,
    frameCount: maxSteps + 1,
    reduced,
    targets,
    collisions: attempt.collisions,
    tracks: attempt.tracks,
  };
}

const _slerpA = new Quaternion();
const _slerpB = new Quaternion();
const _slerpOut = new Quaternion();

function sampleSettleTrack(track: DiceTrajectory['tracks'][number], tMs: number): DiePose {
  const last = track.q.length / 4 - 1;
  const pos = clamp(tMs / STEP_MS, 0, last);
  const i0 = Math.floor(pos);
  const i1 = Math.min(i0 + 1, last);
  const f = pos - i0;
  if (f < 1e-6 || i0 === i1) {
    return {
      x: track.x[i0],
      y: track.y[i0],
      z: track.z[i0],
      q: [track.q[i0 * 4], track.q[i0 * 4 + 1], track.q[i0 * 4 + 2], track.q[i0 * 4 + 3]],
    };
  }
  _slerpA.set(track.q[i0 * 4], track.q[i0 * 4 + 1], track.q[i0 * 4 + 2], track.q[i0 * 4 + 3]);
  _slerpB.set(track.q[i1 * 4], track.q[i1 * 4 + 1], track.q[i1 * 4 + 2], track.q[i1 * 4 + 3]);
  _slerpOut.copy(_slerpA).slerp(_slerpB, f);
  const q: [number, number, number, number] = [_slerpOut.x, _slerpOut.y, _slerpOut.z, _slerpOut.w];
  return {
    x: track.x[i0] + (track.x[i1] - track.x[i0]) * f,
    y: Math.max(track.y[i0] + (track.y[i1] - track.y[i0]) * f, supportHeight(q)),
    z: track.z[i0] + (track.z[i1] - track.z[i0]) * f,
    q,
  };
}

export function sampleSettleTrajectory(trajectory: DiceTrajectory, elapsedMs: number): DiceFrame {
  const t = clamp(Number.isFinite(elapsedMs) ? elapsedMs : 0, 0, trajectory.durationMs);
  const poses = [
    sampleSettleTrack(trajectory.tracks[0], t),
    sampleSettleTrack(trajectory.tracks[1], t),
    sampleSettleTrack(trajectory.tracks[2], t),
  ] as [DiePose, DiePose, DiePose];
  return {
    poses,
    topFaces: [
      faceUpFromQuaternion(poses[0].q),
      faceUpFromQuaternion(poses[1].q),
      faceUpFromQuaternion(poses[2].q),
    ],
  };
}

export function rollingFrame(gameId: string, elapsedMs: number, reduced = false): DiceFrame {
  const poses = [
    rollingPose(gameId, 0, elapsedMs, reduced),
    rollingPose(gameId, 1, elapsedMs, reduced),
    rollingPose(gameId, 2, elapsedMs, reduced),
  ] as [DiePose, DiePose, DiePose];
  return {
    poses,
    topFaces: [
      faceUpFromQuaternion(poses[0].q),
      faceUpFromQuaternion(poses[1].q),
      faceUpFromQuaternion(poses[2].q),
    ],
  };
}

/** 正常/低动效收势时长（毫秒），供界面与测试使用。 */
export const SETTLE_DURATION_MS = {
  normal: Math.max(...NORMAL_SETTLE_STEPS) * STEP_MS,
  reduced: Math.max(...REDUCED_SETTLE_STEPS) * STEP_MS,
};
