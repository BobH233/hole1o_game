import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

/** Shared materials keep draw calls and memory low across the procedurally built city. */
export const VERTEX_MAT = new THREE.MeshStandardMaterial({
  vertexColors: true,
  roughness: 0.72,
  metalness: 0.02,
});
export const GHOST_MAT = new THREE.MeshBasicMaterial({
  vertexColors: true,
  transparent: true,
  opacity: 0.17,
  depthWrite: false,
  toneMapped: false,
});

type V3 = [number, number, number];

export interface TransformOpts {
  rx?: number;
  ry?: number;
  rz?: number;
  sx?: number;
  sy?: number;
  sz?: number;
}

const _color = new THREE.Color();
const _matrix = new THREE.Matrix4();
const _pos = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _euler = new THREE.Euler();
const _scale = new THREE.Vector3();

/** Adds a vertex colour attribute and normalises to non-indexed geometry. */
export function coloredGeometry(source: THREE.BufferGeometry, color: string | THREE.Color, opts: TransformOpts = {}): THREE.BufferGeometry {
  const g = source.index ? source.toNonIndexed() : source.clone();
  if (source !== g) source.dispose();
  if (g.getAttribute('normal') === undefined) g.computeVertexNormals();
  if (g.getAttribute('uv') === undefined) {
    const count = g.getAttribute('position').count;
    g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(count * 2), 2));
  }
  _color.set(color);
  const count = g.getAttribute('position').count;
  const colors = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    colors[i * 3] = _color.r;
    colors[i * 3 + 1] = _color.g;
    colors[i * 3 + 2] = _color.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  if (opts.rx || opts.ry || opts.rz || opts.sx !== undefined || opts.sy !== undefined || opts.sz !== undefined) {
    _euler.set(opts.rx ?? 0, opts.ry ?? 0, opts.rz ?? 0);
    _quat.setFromEuler(_euler);
    _scale.set(opts.sx ?? 1, opts.sy ?? 1, opts.sz ?? 1);
    _matrix.compose(_pos.set(0, 0, 0), _quat, _scale);
    g.applyMatrix4(_matrix);
  }
  return g;
}

/** Accumulates vertex-coloured primitives and merges them into a single mesh. */
export class GeoBag {
  readonly parts: THREE.BufferGeometry[] = [];

  add(geo: THREE.BufferGeometry, color: string, x = 0, y = 0, z = 0, opts: TransformOpts = {}): this {
    const g = coloredGeometry(geo, color, opts);
    g.translate(x, y, z);
    this.parts.push(g);
    return this;
  }

  box(w: number, h: number, d: number, color: string, x = 0, y = 0, z = 0, opts: TransformOpts = {}): this {
    return this.add(new THREE.BoxGeometry(w, h, d), color, x, y, z, opts);
  }

  rbox(w: number, h: number, d: number, radius: number, color: string, x = 0, y = 0, z = 0, opts: TransformOpts = {}, segments = 2): this {
    const r = Math.min(radius, w / 2 - 0.001, h / 2 - 0.001, d / 2 - 0.001);
    return this.add(new RoundedBoxGeometry(w, h, d, segments, Math.max(0.001, r)), color, x, y, z, opts);
  }

  cyl(rTop: number, rBot: number, h: number, color: string, x = 0, y = 0, z = 0, opts: TransformOpts & { seg?: number; open?: boolean } = {}): this {
    const { seg = 18, open = false, ...rest } = opts;
    return this.add(new THREE.CylinderGeometry(rTop, rBot, h, seg, 1, open), color, x, y, z, rest);
  }

  cone(r: number, h: number, color: string, x = 0, y = 0, z = 0, opts: TransformOpts & { seg?: number } = {}): this {
    const { seg = 14, ...rest } = opts;
    return this.add(new THREE.ConeGeometry(r, h, seg, 1), color, x, y, z, rest);
  }

  sphere(r: number, color: string, x = 0, y = 0, z = 0, opts: TransformOpts & { detail?: number; ws?: number; hs?: number } = {}): this {
    const { detail, ws, hs, ...rest } = opts;
    const geo = detail !== undefined ? new THREE.IcosahedronGeometry(r, detail) : new THREE.SphereGeometry(r, ws ?? 14, hs ?? 10);
    return this.add(geo, color, x, y, z, rest);
  }

  torus(r: number, tube: number, color: string, x = 0, y = 0, z = 0, opts: TransformOpts & { radial?: number; tubular?: number } = {}): this {
    const { radial = 8, tubular = 28, ...rest } = opts;
    return this.add(new THREE.TorusGeometry(r, tube, radial, tubular), color, x, y, z, rest);
  }

  prism(w: number, h: number, d: number, color: string, x = 0, y = 0, z = 0, opts: TransformOpts = {}): this {
    return this.add(gableGeometry(w, h, d), color, x, y, z, opts);
  }

  /** A cylinder beam connecting two arbitrary points (legs, spokes, windmill sails). */
  beam(a: V3, b: V3, radius: number, color: string, seg = 8): this {
    const dir = new THREE.Vector3(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    const len = dir.length();
    if (len < 1e-5) return this;
    const geo = new THREE.CylinderGeometry(radius, radius, len, seg, 1);
    _quat.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().normalize());
    geo.applyQuaternion(_quat);
    const g = coloredGeometry(geo, color);
    g.translate((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2);
    this.parts.push(g);
    return this;
  }

  build(material: THREE.Material = VERTEX_MAT): THREE.Mesh {
    if (this.parts.length === 0) {
      return new THREE.Mesh(new THREE.BufferGeometry(), material);
    }
    const merged = mergeGeometries(this.parts, false);
    for (const p of this.parts) p.dispose();
    this.parts.length = 0;
    if (!merged) throw new Error('GeoBag merge failed');
    merged.computeBoundingSphere();
    return new THREE.Mesh(merged, material);
  }
}

/** Triangular prism: ridge runs along Z, base sits on y = 0, apex at y = h. */
export function gableGeometry(w: number, h: number, d: number): THREE.BufferGeometry {
  const hw = w / 2;
  const hd = d / 2;
  const A: V3 = [-hw, 0, hd];
  const B: V3 = [hw, 0, hd];
  const C: V3 = [0, h, hd];
  const D: V3 = [-hw, 0, -hd];
  const E: V3 = [hw, 0, -hd];
  const F: V3 = [0, h, -hd];
  const pos: number[] = [];
  const tri = (a: V3, b: V3, c: V3) => pos.push(...a, ...b, ...c);
  const quad = (a: V3, b: V3, c: V3, d2: V3) => {
    tri(a, b, c);
    tri(a, c, d2);
  };
  // front (+z) and back (-z)
  tri(A, B, C);
  tri(E, D, F);
  // slopes
  quad(A, C, F, D);
  quad(B, E, F, C);
  // bottom
  quad(A, D, E, B);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array((pos.length / 3) * 2), 2));
  geo.computeVertexNormals();
  return geo;
}

export function makeSprite(tex: THREE.Texture, width: number, height: number, depthTest = false): THREE.Sprite {
  const mat = new THREE.SpriteMaterial({
    map: tex,
    transparent: true,
    depthTest,
    depthWrite: false,
    toneMapped: false,
  });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(width, height, 1);
  sprite.renderOrder = depthTest ? 4 : 40;
  return sprite;
}
