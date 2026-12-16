import * as THREE from 'three';
import { GeoBag, VERTEX_MAT } from './geom';
import { tileTexture, signTexture } from './textures';
import { BLOCKS, BOUNDARY_WALL, OUTER_PARK_GROUND, OUTER_PARK_PATHS, PARK_POND, PLAY_BOUNDS, ROADS_X, ROADS_Z, VIEW_WORLD, type BlockDef } from '../sim/layout';
import { MAP_ZONE_RECTS, zoneHash, zonePointInRect, type ZoneRect } from '../sim/zones';
import type { MapLayout } from '../sim/types';

const WATER_VERT = /* glsl */ `
  uniform float uTime;
  varying vec3 vWorld;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    float amp = 0.018 + 0.045 * smoothstep(86.0, 108.0, wp.x);
    wp.y += (sin(wp.x * 0.24 + uTime * 1.2) * 0.6 + sin(wp.z * 0.37 - uTime * 0.9) * 0.4) * amp;
    vWorld = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

// WATER_VERT displaces every ocean vertex by at most 0.018 + 0.045 = 0.063.
// With the ocean rest plane at y = -0.04, the lowest possible trough is -0.103.
// Keep every under-water plane comfortably below that envelope so wave troughs
// never poke through a lower flat surface.
const WATER_REST_Y = -0.04;
const WATER_MAX_AMPLITUDE = 0.018 + 0.045;
const WATER_TROUGH_Y = WATER_REST_Y - WATER_MAX_AMPLITUDE;
const WATER_BACKDROP_Y = -0.18;
const WATER_DEEP_Y = -0.32;

const WATER_FRAG = /* glsl */ `
  precision highp float;
  uniform float uTime;
  varying vec3 vWorld;
  void main() {
    float x = vWorld.x;
    float z = vWorld.z;
    vec3 shallow = vec3(0.38, 0.88, 0.88);
    vec3 mid = vec3(0.12, 0.69, 0.86);
    vec3 deep = vec3(0.05, 0.48, 0.78);
    vec3 col = mix(shallow, mid, smoothstep(82.0, 110.0, x));
    col = mix(col, deep, smoothstep(112.0, 225.0, x));

    // Soft layered ripple ribbons drifting toward the shore.
    float a = sin(z * 0.62 + x * 0.34 - uTime * 1.05);
    float b = sin(z * 1.32 - x * 0.58 + uTime * 1.55 + a * 0.7);
    float ribbon = smoothstep(0.72, 0.98, a * 0.55 + b * 0.45);
    col = mix(col, vec3(0.62, 0.95, 0.95), ribbon * 0.17);

    // Broad soft light swells drifting across the open water.
    float swell = sin(z * 0.34 + x * 0.25 + uTime * 0.55 + sin(z * 0.09 - uTime * 0.22) * 1.2);
    float swell2 = sin(z * 0.58 - x * 0.2 - uTime * 0.8 + sin(x * 0.07) * 1.4);
    float sheen = smoothstep(0.55, 0.95, swell * 0.58 + swell2 * 0.42);
    col += vec3(0.2, 0.32, 0.3) * sheen * 0.38;

    // Crisp little white horse-shoes of foam, sparse and diagonally aligned.
    float row = z * 0.42 + x * 0.3 + uTime * 0.38;
    float cell = sin(row * 2.0) * sin((z * 0.2 - x * 0.36) * 2.0 + 1.7);
    float cap = smoothstep(0.86, 0.97, cell) * smoothstep(0.55, 0.8, sin(row * 0.35 + 0.8));
    col += vec3(0.75, 0.95, 0.95) * cap * 0.28;

    // Parallel surf lines near the beach.
    float surfZone = smoothstep(88.0, 81.2, x);
    float phase = x * 1.9 + sin(z * 0.19 + uTime * 0.3) * 1.1 - uTime * 1.3;
    float band = smoothstep(0.55, 0.96, sin(phase) * 0.5 + 0.5);
    float foam = smoothstep(85.0, 81.3, x);
    col = mix(col, vec3(0.78, 0.96, 0.96), surfZone * 0.18);
    col = mix(col, vec3(0.94, 0.995, 0.985), foam * band * 0.8);

    gl_FragColor = vec4(col, 1.0);
    #include <colorspace_fragment>
  }
`;

function shoreX(z: number): number {
  return 80.6 + Math.sin(z * 0.21) * 0.85 + Math.sin(z * 0.073 + 1.2) * 0.75;
}

type GroundRect = { x0: number; x1: number; z0: number; z1: number };

/** Splits a rectangle into non-overlapping pieces after removing the given holes. */
function subtractRects(rect: GroundRect, holes: GroundRect[]): GroundRect[] {
  let pieces: GroundRect[] = [{ ...rect }];
  const eps = 1e-7;
  for (const hole of holes) {
    const next: GroundRect[] = [];
    for (const p of pieces) {
      const x0 = Math.max(p.x0, hole.x0);
      const x1 = Math.min(p.x1, hole.x1);
      const z0 = Math.max(p.z0, hole.z0);
      const z1 = Math.min(p.z1, hole.z1);
      if (x1 - x0 <= eps || z1 - z0 <= eps) {
        next.push(p);
        continue;
      }
      if (z0 - p.z0 > eps) next.push({ x0: p.x0, x1: p.x1, z0: p.z0, z1: z0 });
      if (p.z1 - z1 > eps) next.push({ x0: p.x0, x1: p.x1, z0: z1, z1: p.z1 });
      if (x0 - p.x0 > eps) next.push({ x0: p.x0, x1: x0, z0, z1 });
      if (p.x1 - x1 > eps) next.push({ x0: x1, x1: p.x1, z0, z1 });
    }
    pieces = next;
  }
  return pieces;
}

/** Builds one upward-facing XZ patch geometry (optionally with continuous tile UVs). */
function makeGroundPatchGeometry(
  rects: GroundRect[],
  y: number,
  uv?: { x0: number; z1: number; tileU: number; tileV: number },
): THREE.BufferGeometry {
  const pos: number[] = [];
  const norm: number[] = [];
  const uvs: number[] = [];
  const push = (x: number, z: number): void => {
    pos.push(x, y, z);
    norm.push(0, 1, 0);
    if (uv) uvs.push((x - uv.x0) / uv.tileU, (uv.z1 - z) / uv.tileV);
  };
  for (const r of rects) {
    if (r.x1 - r.x0 <= 1e-6 || r.z1 - r.z0 <= 1e-6) continue;
    push(r.x0, r.z0);
    push(r.x0, r.z1);
    push(r.x1, r.z1);
    push(r.x0, r.z0);
    push(r.x1, r.z1);
    push(r.x1, r.z0);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
  if (uv) geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.computeBoundingSphere();
  return geo;
}

function wetStripRect(): GroundRect {
  const b = VIEW_WORLD.beach;
  const cx = b.x1 - 0.48;
  const cz = (b.z0 + b.z1) / 2;
  const w = 0.85;
  const d = b.z1 - b.z0 - 0.3;
  return { x0: cx - w / 2, x1: cx + w / 2, z0: cz - d / 2, z1: cz + d / 2 };
}

function boardwalkEndPavingRect(key: 'northBoardwalkEnd' | 'southBoardwalkEnd'): GroundRect {
  const r = MAP_ZONE_RECTS[key];
  return { x0: r.x0 + 0.16, x1: r.x1 - 0.2, z0: r.z0 + 0.16, z1: r.z1 - 0.16 };
}

function beachEndPavingRect(key: 'northBeachEnd' | 'southBeachEnd'): GroundRect {
  const r = MAP_ZONE_RECTS[key];
  const north = key === 'northBeachEnd';
  // Stop at the wet-sand strip instead of drawing two near-coplanar layers.
  return {
    x0: r.x0 + 0.25,
    x1: Math.min(r.x1 - 0.1, wetStripRect().x0),
    z0: r.z0 + (north ? 0.18 : 0.15),
    z1: r.z1 - (north ? 0.15 : 0.18),
  };
}

function addTexturedPlane(
  parent: THREE.Group,
  tex: THREE.Texture,
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  y: number,
  tileU: number,
  tileV: number,
  roughness = 0.86,
): THREE.Mesh {
  const w = x1 - x0;
  const d = z1 - z0;
  const geo = new THREE.PlaneGeometry(w, d);
  geo.rotateX(-Math.PI / 2);
  const uv = geo.getAttribute('uv');
  for (let i = 0; i < uv.count; i++) {
    uv.setXY(i, (uv.getX(i) * w) / tileU, (uv.getY(i) * d) / tileV);
  }
  const mat = new THREE.MeshStandardMaterial({ map: tex, roughness, metalness: 0.0 });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.set((x0 + x1) / 2, y, (z0 + z1) / 2);
  mesh.receiveShadow = true;
  parent.add(mesh);
  return mesh;
}

function buildInnerSurface(block: BlockDef, parent: THREE.Group, grassMat: THREE.MeshStandardMaterial): void {
  const x0 = block.x0 + 1.1;
  const x1 = block.x1 - 1.1;
  const z0 = block.z0 + 1.1;
  const z1 = block.z1 - 1.1;
  if (block.theme === 'plaza' || block.theme === 'stone') {
    addTexturedPlane(parent, tileTexture('plaza'), x0, x1, z0, z1, 0.188, block.theme === 'stone' ? 4.4 : 4.0, block.theme === 'stone' ? 4.4 : 4.0);
  } else if (block.theme === 'sweet') {
    addTexturedPlane(parent, tileTexture('sweet'), x0, x1, z0, z1, 0.188, 4.0, 4.0);
  } else if (block.theme === 'park') {
    addTexturedPlane(parent, tileTexture('plaza'), x0, x1, z0, z1, 0.186, 5.6, 5.6, 0.95).material = grassMat;
  } else {
    // grass lawn
    const geo = new THREE.PlaneGeometry(x1 - x0, z1 - z0);
    geo.rotateX(-Math.PI / 2);
    const mesh = new THREE.Mesh(geo, grassMat);
    mesh.position.set((x0 + x1) / 2, 0.188, (z0 + z1) / 2);
    mesh.receiveShadow = true;
    parent.add(mesh);
  }
}

function buildBlockDetails(block: BlockDef, parent: THREE.Group, bag: GeoBag, deco: GeoBag): void {
  const cx = (block.x0 + block.x1) / 2;
  const cz = (block.z0 + block.z1) / 2;
  if (block.theme === 'park') {
    // Hub plaza under the ferris wheel
    const hx = -18.4;
    const hz = -38.3;
    bag.cyl(5.35, 5.45, 0.045, '#ffe9cb', hx, 0.2, hz, { seg: 36 });
    bag.torus(5.22, 0.13, '#ffc2d1', hx, 0.228, hz, { rx: Math.PI / 2, tubular: 52, radial: 8 });
    bag.torus(4.5, 0.06, '#ffd166', hx, 0.232, hz, { rx: Math.PI / 2, tubular: 48, radial: 6 });
    // Path from main boulevard to the wheel
    bag.rbox(2.7, 0.04, 5.5, 0.3, '#eacba4', hx, 0.2, -29.5);
    bag.rbox(2.25, 0.05, 5.5, 0.25, '#fff0d4', hx, 0.205, -29.5);
    // stepping stones across the lawn
    for (let i = 0; i < 4; i++) {
      bag.cyl(0.34, 0.38, 0.035, '#fff0d4', hx + 2.2 + i * 1.15, 0.2, -33.0 - i * 0.42, { seg: 12 });
    }
    // tiny flower patches
    const flowerCols = ['#ff8fb1', '#ffe066', '#fff7ec', '#b79cff'];
    for (let i = 0; i < 14; i++) {
      const a = i * 2.13;
      const r = 2.3 + (i % 4) * 1.15;
      const fx = cx + Math.cos(a) * r * 1.45;
      const fz = cz + Math.sin(a) * r * 0.9;
      if (Math.abs(fx - hx) < 6.0 && Math.abs(fz - hz) < 6.0) continue;
      if (Math.hypot(fx - PARK_POND.x, fz - PARK_POND.z) < PARK_POND.r + 0.35) continue;
      deco.sphere(0.11, flowerCols[i % flowerCols.length], fx, 0.3, fz, { detail: 0 });
      deco.sphere(0.08, '#4fbf77', fx + 0.14, 0.25, fz + 0.08, { detail: 0 });
    }
  }
  if (block.theme === 'sweet') {
    // Sweets plaza: big round carpet + candy pebbles around the block centre (cupcake tower site)
    const tx = cx;
    const tz = cz;
    bag.cyl(6.4, 6.5, 0.035, '#ffd9da', tx, 0.196, tz, { seg: 44 });
    bag.cyl(5.85, 5.9, 0.04, '#fff0dc', tx, 0.204, tz, { seg: 44 });
    bag.torus(6.42, 0.15, '#ff9db5', tx, 0.222, tz, { rx: Math.PI / 2, tubular: 56, radial: 8 });
    bag.torus(5.68, 0.075, '#5fd8d2', tx, 0.235, tz, { rx: Math.PI / 2, tubular: 52, radial: 6 });
    bag.torus(4.95, 0.05, '#ffd166', tx, 0.24, tz, { rx: Math.PI / 2, tubular: 48, radial: 6 });
    const candy = ['#ff8fb1', '#5fd8d2', '#ffd166', '#b79cff', '#74dcc0', '#ff9f6e'];
    for (let i = 0; i < 18; i++) {
      const a = (i / 18) * Math.PI * 2 + 0.12;
      const r = 7.15 + (i % 2) * 0.32;
      const x = tx + Math.cos(a) * r;
      const z = tz + Math.sin(a) * r;
      // keep the entrance lanes clear
      if (Math.abs(x - tx) < 1.6 || Math.abs(z - tz) < 1.6) continue;
      bag.sphere(0.15, candy[i % candy.length], x, 0.26, z, { detail: 1, sy: 0.75 });
    }
  }
  if (block.theme === 'grass') {
    // scattered tiny daisies
    const cols = ['#fff7ec', '#ffe37a', '#ffb1c8'];
    for (let i = 0; i < 16; i++) {
      const fx = block.x0 + 1.8 + ((i * 37 + block.x0 * 7) % 1000) / 1000 * (block.x1 - block.x0 - 3.6);
      const fz = block.z0 + 1.8 + ((i * 61 + block.z0 * 11 + 300) % 1000) / 1000 * (block.z1 - block.z0 - 3.6);
      deco.sphere(0.07, cols[i % cols.length], fx, 0.23, fz, { detail: 0 });
    }
  }
}

function buildMarkings(white: GeoBag, yellow: GeoBag, dark: GeoBag): void {
  const y = 0.033;
  const t = 0.014;
  // ---------------- main boulevard z = 0 (x from -68..58.4) ----------------
  const mainSegs: Array<[number, number]> = [[-68, -41.6], [-30.6, -7.2], [7.2, 30.6], [41.6, 58.4]];
  for (const [x0, x1] of mainSegs) {
    const len = x1 - x0;
    const cx = (x0 + x1) / 2;
    // double yellow centre line
    yellow.box(len, t, 0.11, '#ffd45c', cx, y, 0.15);
    yellow.box(len, t, 0.11, '#ffd45c', cx, y, -0.15);
    // dashed lane lines
    for (const z of [2.02, -2.02]) {
      for (let x = x0 + 0.8; x < x1 - 1.2; x += 3.4) {
        white.box(1.7, t, 0.1, '#fff3dc', x + 0.85, y, z);
      }
    }
    // edge lines
    white.box(len, t, 0.09, '#fff3dc', cx, y, 3.72);
    white.box(len, t, 0.09, '#fff3dc', cx, y, -3.72);
  }
  // ---------------- side horizontal streets z = -26, 26 ----------------
  for (const zc of [-26, 26]) {
    const segs: Array<[number, number]> = [[-68, -41.6], [-30.4, -7.2], [7.2, 30.4], [41.6, 58.4]];
    for (const [x0, x1] of segs) {
      const len = x1 - x0;
      const cx = (x0 + x1) / 2;
      yellow.box(len, t, 0.11, '#ffe07a', cx, y, zc);
      for (let x = x0 + 0.7; x < x1 - 1.0; x += 3.2) {
        white.box(1.5, t, 0.09, '#fff3dc', x + 0.75, y, zc + 1.5);
        white.box(1.5, t, 0.09, '#fff3dc', x + 0.75, y, zc - 1.5);
      }
    }
  }
  // ---------------- vertical avenues ----------------
  const zSegs: Array<[number, number]> = [[-58, -31.9], [-20.1, -7.2], [7.2, 20.1], [31.9, 58]];
  for (const road of ROADS_Z) {
    const width = road.x1 - road.x0;
    for (const [z0, z1] of zSegs) {
      const len = z1 - z0;
      const cz = (z0 + z1) / 2;
      if (width > 7) {
        yellow.box(0.11, t, len, '#ffd45c', road.cx + 0.15, y, cz);
        yellow.box(0.11, t, len, '#ffd45c', road.cx - 0.15, y, cz);
        for (const x of [road.cx + 2.05, road.cx - 2.05]) {
          for (let z = z0 + 0.8; z < z1 - 1.2; z += 3.4) {
            white.box(0.1, t, 1.7, '#fff3dc', x, y, z + 0.85);
          }
        }
        white.box(0.09, t, len, '#fff3dc', road.cx + 3.72, y, cz);
        white.box(0.09, t, len, '#fff3dc', road.cx - 3.72, y, cz);
      } else {
        yellow.box(0.11, t, len, '#ffe07a', road.cx, y, cz);
        for (const x of [road.cx + 1.55, road.cx - 1.55]) {
          for (let z = z0 + 0.7; z < z1 - 1.0; z += 3.2) {
            white.box(0.09, t, 1.45, '#fff3dc', x, y, z + 0.7);
          }
        }
      }
    }
  }

  // ---------------- zebra crossings ----------------
  const zebraX = (cx: number, cz: number, halfRoad: number, barLen = 2.5) => {
    const inner = halfRoad - 0.35;
    const n = Math.max(4, Math.round((inner * 2) / 0.8));
    for (let i = 0; i < n; i++) {
      const z = cz - inner + ((i + 0.5) * inner * 2) / n;
      white.box(barLen, t, 0.46, '#fff5e6', cx, y, z);
    }
  };
  const zebraZ = (cx: number, cz: number, halfRoad: number, barLen = 2.5) => {
    const inner = halfRoad - 0.35;
    const n = Math.max(4, Math.round((inner * 2) / 0.8));
    for (let i = 0; i < n; i++) {
      const x = cx - inner + ((i + 0.5) * inner * 2) / n;
      white.box(0.46, t, barLen, '#fff5e6', x, y, cz);
    }
  };
  // Across main boulevard
  for (const cx of [-41.8, -30.2, -5.8, 5.8, 30.2, 41.8]) zebraX(cx, 0, 3.45, 2.5);
  // Across north & south side streets near the central avenue
  for (const zc of [-26, 26]) for (const cx of [-5.8, 5.8]) zebraX(cx, zc, 2.55, 2.45);
  // Across vertical avenues at the cross-street crossings
  for (const zc of [-5.4, 5.4]) {
    for (const road of ROADS_Z) {
      zebraZ(road.cx, zc, (road.x1 - road.x0) / 2 - 0.25, 2.55);
    }
  }
  for (const zc of [-31.4, -20.6, 20.6, 31.4]) zebraZ(0, zc, 3.45, 2.5);
  // Boardwalk continuation of the boulevard crossing
  for (let i = 0; i < 8; i++) {
    white.box(2.6, 0.016, 0.42, '#fff6e8', 59.85, 0.135, -3.1 + i * 0.88);
  }

  // ---------------- stop lines ----------------
  const stop = 0.32;
  // main blvd around central + east/west intersections
  for (const x of [-7.0, 7.0, -41.0, 41.0, 30.0, -30.0]) {
    // eastbound lanes (z > 0) stop before intersection, westbound lanes (z < 0) on the far side
    white.box(stop, t, 3.3, '#fff5e6', x, y, 2.0);
    white.box(stop, t, 3.3, '#fff5e6', x, y, -2.0);
  }
  // vertical avenues around intersections
  for (const road of ROADS_Z) {
    for (const z of [-7.0, 7.0, -20.4, 20.4, -31.1, 31.1]) {
      white.box(3.1, t, stop, '#fff5e6', road.cx + 1.95, y, z);
      white.box(3.1, t, stop, '#fff5e6', road.cx - 1.95, y, z);
    }
  }

  // ---------------- manhole covers & drain grates ----------------
  for (const [x, z] of [[-22, -1.2], [22, 1.2], [36, 12], [-36, -12], [16.8, 26], [-16.8, -26], [0, 15], [0, -15]] as Array<[number, number]>) {
    dark.cyl(0.52, 0.52, 0.022, '#3f4f68', x, y + 0.002, z, { seg: 20 });
    dark.torus(0.4, 0.07, '#687893', x, y + 0.014, z, { rx: Math.PI / 2, tubular: 20, radial: 6 });
  }
}

function buildBackdrop(parent: THREE.Group): void {
  // Outside the city walls the world is open water/moat on every side, never walkable park.
  const base = new THREE.Mesh(
    new THREE.PlaneGeometry(520, 440),
    new THREE.MeshStandardMaterial({ color: '#58c2d2', roughness: 0.5, metalness: 0.03 }),
  );
  base.name = 'water-backdrop';
  base.rotation.x = -Math.PI / 2;
  base.position.set(40, WATER_BACKDROP_Y, 0);
  base.receiveShadow = true;
  parent.add(base);

  // Enterable land covers exactly the walled field (trimmed so outside = water backdrop).
  // Lawn pieces are cut around zones and outer paths so no two ground top faces overlap.
  const ground = new GeoBag();
  const lawnTop = 0.015;
  const lawnThickness = 0.4;
  const groundHoles: GroundRect[] = [
    MAP_ZONE_RECTS.westSports,
    MAP_ZONE_RECTS.northMarket,
    MAP_ZONE_RECTS.southGarden,
    OUTER_PARK_PATHS.west,
    OUTER_PARK_PATHS.north,
    OUTER_PARK_PATHS.south,
  ];
  for (const r of [OUTER_PARK_GROUND.west, OUTER_PARK_GROUND.north, OUTER_PARK_GROUND.south]) {
    for (const piece of subtractRects(r, groundHoles)) {
      ground.box(piece.x1 - piece.x0, lawnThickness, piece.z1 - piece.z0, '#8ed87a', (piece.x0 + piece.x1) / 2, lawnTop - lawnThickness / 2, (piece.z0 + piece.z1) / 2);
    }
  }
  // cream walking loop around the old city grid (disjoint strips: no coplanar double drawing)
  const pathTop = 0.017;
  for (const r of [OUTER_PARK_PATHS.west, OUTER_PARK_PATHS.north, OUTER_PARK_PATHS.south]) {
    ground.box(r.x1 - r.x0, 0.05, r.z1 - r.z0, '#f8e9d0', (r.x0 + r.x1) / 2, pathTop - 0.025, (r.z0 + r.z1) / 2);
  }
  const groundMesh = ground.build(VERTEX_MAT);
  groundMesh.name = 'outer-ground';
  groundMesh.receiveShadow = true;
  parent.add(groundMesh);

  buildOuterParkBoundary(parent);
}

/**
 * Continuous toy-city low wall exactly on PLAY_BOUNDS (inner face flush with the invisible
 * movement limit), plus the old road-end planter rows at the inner grid edge. One merged
 * mesh keeps the whole boundary to a single draw call.
 */
function buildOuterParkBoundary(parent: THREE.Group): void {
  const B = PLAY_BOUNDS;
  const bag = new GeoBag();
  const halfT = BOUNDARY_WALL.thickness / 2;
  // Wall/corner columns sit outward by initial hole radius (0.92) + view margin (~0.2)
  // so a small hole clamped on the invisible limit stays fully visible in front of the wall.
  const wallGap = BOUNDARY_WALL.gap;
  const westCx = B.minX - wallGap - halfT;
  const eastCx = B.maxX + wallGap + halfT;
  const northCz = B.minZ - wallGap - halfT;
  const southCz = B.maxZ + wallGap + halfT;
  const wallBase = -0.08;
  const warm = ['#f3e4c9', '#e8d5b7', '#faecd5'];
  const blue = ['#8fa8c1', '#7d99b4', '#a6bdd2'];
  const caps = ['#fff0d8', '#e9d7ba', '#f6e6cc'];
  const accents = ['#ffd166', '#59d6c9', '#ff8fb1', '#b79cff', '#ff9c6b'];
  let accentIndex = 0;

  // Light stone plinth fills the band from the real limit line to the wall foot (no grass,
  // no walkable gap, continuous through corner/boardwalk/beach seams).
  const addPlinth = (x0: number, x1: number, z0: number, z1: number, top: number, trimSide: 'x0' | 'x1' | 'z0' | 'z1', color = '#f5ead6'): void => {
    const bottom = -0.085;
    bag.box(x1 - x0, top - bottom, z1 - z0, color, (x0 + x1) / 2, (top + bottom) / 2, (z0 + z1) / 2);
    // narrow outer blue-grey stone band along the wall foot
    const trim = 0.18;
    if (trimSide === 'z0') bag.box(x1 - x0, 0.007, trim, '#c8d6e2', (x0 + x1) / 2, top + 0.0035, z0 + trim / 2);
    else if (trimSide === 'z1') bag.box(x1 - x0, 0.007, trim, '#c8d6e2', (x0 + x1) / 2, top + 0.0035, z1 - trim / 2);
    else if (trimSide === 'x0') bag.box(trim, 0.007, z1 - z0, '#c8d6e2', x0 + trim / 2, top + 0.0035, (z0 + z1) / 2);
    else bag.box(trim, 0.007, z1 - z0, '#c8d6e2', x1 - trim / 2, top + 0.0035, (z0 + z1) / 2);
  };
  const W = B.minX;
  const E = B.maxX;
  const N = B.minZ;
  const S = B.maxZ;
  // west / east bands (full height along the boundary)
  addPlinth(W - wallGap, W, N, S, 0.032, 'x0');
  addPlinth(E, E + wallGap, N, S, 0.062, 'x1', '#f3ead8');
  // north / south bands split by ground heights: land -> boardwalk deck -> beach sand
  for (const [z0, z1, side] of [[N - wallGap, N, 'z0'] as [number, number, 'z0'], [S, S + wallGap, 'z1'] as [number, number, 'z1']]) {
    addPlinth(W, 58.4, z0, z1, 0.032, side);
    addPlinth(58.4, 68.6, z0, z1, 0.137, side, '#f1e6d0');
    addPlinth(68.6, E + wallGap, z0, z1, 0.063, side, '#f3ead8');
  }

  const addPost = (x: number, z: number, size: number, isCorner: boolean): void => {
    const bodyTop = isCorner ? 0.78 : 0.74;
    const capTop = bodyTop + 0.1;
    const bodyColor = isCorner ? '#9db5cc' : (accentIndex % 2 === 0 ? '#8ea8c2' : '#eeddc0');
    bag.box(size + 0.14, 0.12, size + 0.14, '#7f9ab6', x, wallBase + 0.06, z);
    bag.box(size, bodyTop - wallBase, size, bodyColor, x, (bodyTop + wallBase) / 2, z);
    bag.box(size + 0.14, 0.1, size + 0.14, '#fff1dc', x, bodyTop + 0.05, z);
    bag.sphere(0.075, accents[accentIndex % accents.length], x, capTop + 0.055, z, { detail: 1, sy: 0.85 });
    accentIndex += 1;
  };

  const addWallRun = (horizontal: boolean, fixed: number, from: number, to: number): void => {
    const len = to - from;
    const segs = Math.max(1, Math.round(len / 2.35));
    const segLen = len / segs;
    for (let i = 0; i < segs; i++) {
      const mid = from + (i + 0.5) * segLen;
      const lower = (i + (horizontal ? 0 : 1)) % 2 === 0 ? warm[i % warm.length] : blue[i % blue.length];
      const upper = (i + (horizontal ? 1 : 0)) % 3 === 0 ? blue[(i + 1) % blue.length] : warm[(i + 1) % warm.length];
      const cap = caps[(i + (horizontal ? 0 : 2)) % caps.length];
      if (horizontal) {
        bag.box(segLen, 0.37, 0.46, lower, mid, wallBase + 0.185, fixed);
        bag.box(segLen, 0.29, 0.42, upper, mid, wallBase + 0.37 + 0.145, fixed);
        bag.box(segLen, 0.12, 0.56, cap, mid, wallBase + 0.66 + 0.06, fixed);
      } else {
        bag.box(0.46, 0.37, segLen, lower, fixed, wallBase + 0.185, mid);
        bag.box(0.42, 0.29, segLen, upper, fixed, wallBase + 0.37 + 0.145, mid);
        bag.box(0.56, 0.12, segLen, cap, fixed, wallBase + 0.66 + 0.06, mid);
      }
      if (i % 4 === 1) {
        // small pastel stone ornament on the outer face
        const col = accents[(i + accentIndex) % accents.length];
        if (horizontal) bag.sphere(0.075, col, mid, wallBase + 0.42, fixed + (fixed < 0 ? -0.2 : 0.2), { detail: 0 });
        else bag.sphere(0.075, col, fixed + (fixed < 0 ? -0.2 : 0.2), wallBase + 0.42, mid, { detail: 0 });
      }
    }
    const posts = Math.max(2, Math.round(len / 8.6));
    for (let k = 1; k < posts; k++) {
      const pos = from + (len * k) / posts;
      if (horizontal) addPost(pos, fixed, 0.46, false);
      else addPost(fixed, pos, 0.46, false);
    }
  };

  // Four continuous sides: north/south span wall-to-wall, west/east span north-to-south.
  addWallRun(true, northCz, westCx, eastCx);
  addWallRun(true, southCz, westCx, eastCx);
  addWallRun(false, westCx, northCz, southCz);
  addWallRun(false, eastCx, northCz, southCz);
  addPost(westCx, northCz, 0.68, true);
  addPost(eastCx, northCz, 0.68, true);
  addPost(westCx, southCz, 0.68, true);
  addPost(eastCx, southCz, 0.68, true);

  // Old grid road-end flower boxes at x=-68.5 / z=+/-58.5 remain as inner park gates.
  const flowerCols = ['#ff8fb1', '#ffe066', '#fff7ec', '#b79cff'];
  const addPlanter = (cx: number, cz: number, alongX: boolean, len: number): void => {
    const thick = 0.84;
    const sx = alongX ? len : thick;
    const sz = alongX ? thick : len;
    const baseTop = 0.015 + 0.42;
    bag.rbox(sx, 0.42, sz, 0.12, '#f3d9b8', cx, 0.015 + 0.21, cz);
    bag.box(sx * 0.84, 0.05, sz * 0.84, '#b97e52', cx, baseTop + 0.01, cz);
    const n = Math.max(2, Math.round(len / 0.58));
    for (let i = 0; i < n; i++) {
      const t = (i + 0.5) / n - 0.5;
      const px = cx + (alongX ? t * len : 0);
      const pz = cz + (alongX ? 0 : t * len);
      bag.sphere(0.25 + (i % 2) * 0.03, i % 2 === 0 ? '#4fc76a' : '#36bf93', px, baseTop + 0.14, pz, { detail: 1, sy: 0.82 });
      bag.sphere(0.075, flowerCols[i % flowerCols.length], px + 0.14, baseTop + 0.3, pz - 0.08, { detail: 0, sy: 0.75 });
      bag.sphere(0.07, flowerCols[(i + 2) % flowerCols.length], px - 0.13, baseTop + 0.28, pz + 0.1, { detail: 0, sy: 0.75 });
    }
  };
  const addRoadEndRow = (cx: number, cz: number, width: number, alongX: boolean): void => {
    const n = width >= 7 ? 4 : 3;
    const spacing = width / n;
    const len = Math.min(1.85, spacing - 0.22);
    for (let i = 0; i < n; i++) {
      const offset = (i - (n - 1) / 2) * spacing;
      addPlanter(cx + (alongX ? offset : 0), cz + (alongX ? 0 : offset), alongX, len);
    }
  };
  for (const [z, width] of [[-26, 6], [0, 8], [26, 6]] as Array<[number, number]>) {
    addRoadEndRow(-68.5, z, width, false);
  }
  for (const z of [-58.5, 58.5]) {
    for (const [x, width] of [[-36, 6.5], [0, 8], [36, 6.5]] as Array<[number, number]>) {
      addRoadEndRow(x, z, width, true);
    }
  }

  const boundaryMesh = bag.build(VERTEX_MAT);
  boundaryMesh.name = 'city-boundary-wall';
  boundaryMesh.receiveShadow = true;
  boundaryMesh.castShadow = true;
  parent.add(boundaryMesh);
}

/** Seeded colour-block paving, field lines, paths, stall mats and water plazas for the new zones. */
function buildZoneGround(layout: MapLayout, parent: THREE.Group): void {
  const bag = new GeoBag();
  const addTile = (x0: number, x1: number, z0: number, z1: number, color: string, top: number, h?: number): void => {
    if (x1 - x0 <= 1e-4 || z1 - z0 <= 1e-4) return;
    const height = h ?? Math.max(0.008, top - 0.006);
    bag.box(x1 - x0, height, z1 - z0, color, (x0 + x1) / 2, top - height / 2, (z0 + z1) / 2);
  };
  const fillTiles = (r: ZoneRect, pal: string[], cols: number, rows: number, top: number, salt: number, shift = 0): void => {
    const w = (r.x1 - r.x0) / cols;
    const d = (r.z1 - r.z0) / rows;
    const s = (zoneHash(layout.mapSeed, salt) % pal.length + shift) % pal.length;
    for (let j = 0; j < rows; j++) {
      for (let i = 0; i < cols; i++) {
        const idx = (i * 3 + j * 5 + (i * j) % 4 + s) % pal.length;
        addTile(r.x0 + i * w, r.x0 + (i + 1) * w, r.z0 + j * d, r.z0 + (j + 1) * d, pal[idx], top);
      }
    }
  };
  const addBorder = (r: ZoneRect, color: string, top: number, t = 0.16): void => {
    addTile(r.x0, r.x1, r.z0, r.z0 + t, color, top);
    addTile(r.x0, r.x1, r.z1 - t, r.z1, color, top);
    addTile(r.x0, r.x0 + t, r.z0 + t, r.z1 - t, color, top);
    addTile(r.x1 - t, r.x1, r.z0 + t, r.z1 - t, color, top);
  };
  const addFrameRect = (x0: number, x1: number, z0: number, z1: number, ix0: number, ix1: number, iz0: number, iz1: number, color: string, top: number): void => {
    addTile(x0, x1, z0, iz0, color, top);
    addTile(x0, x1, iz1, z1, color, top);
    addTile(x0, ix0, iz0, iz1, color, top);
    addTile(ix1, x1, iz0, iz1, color, top);
  };

  // Ground layers use >= 12 mm vertical clearance wherever footprints overlap so
  // far/high-angle depth precision never flips between stacked surfaces.
  const landTop = 0.02;
  const landTrimTop = landTop + 0.012;
  const ringTop = landTrimTop + 0.012;
  const deckTop = 0.1345;
  const deckTrimTop = deckTop + 0.0175;
  const deckMatTop = deckTop + 0.014;
  const sandTop = 0.059;
  const sandTrimTop = sandTop + 0.018;

  // ---- North market: warm terracotta/cream tile carpet + aisle + stall mats.
  const north = MAP_ZONE_RECTS.northMarket;
  const warmPal = ['#f2c9a0', '#f7dfc0', '#e8aa80', '#ffd9ad', '#edcbb0', '#f9e9d2'];
  fillTiles(north, warmPal, 45, 2, landTop, 0x4e4f5254);
  addTile(north.x0 + 0.16, north.x1 - 0.16, north.z0 + 4.1, north.z1 - 0.62, '#f8ebd4', landTrimTop);
  addBorder(north, '#fff1dc', landTrimTop);

  // ---- South picnic/water garden: sage/lilac/sand patchwork + inner path + water plazas.
  const south = MAP_ZONE_RECTS.southGarden;
  const gardenPal = ['#cfe6b8', '#e7f0ca', '#f4e0c7', '#d9d1ee', '#bfe6df', '#f7e1e6', '#e4edc3'];
  fillTiles(south, gardenPal, 45, 2, landTop, 0x4741524e);
  addTile(south.x0 + 0.16, south.x1 - 0.16, south.z0 + 0.6, south.z0 + 1.35, '#f7e8ce', landTrimTop);
  addBorder(south, '#fff1dc', landTrimTop);
  for (const def of layout.entities) {
    if (def.kind !== 'prop' || (def.variant !== 'pond' && def.variant !== 'fountain')) continue;
    if (!zonePointInRect(south, def.x, def.z)) continue;
    const rad = def.variant === 'pond' ? 2.15 : 1.55;
    // Annular apron starts exactly at the prop footprint, leaving the prop top unobstructed.
    const apronTopR = rad + 0.62;
    const apronBotR = rad + 0.72;
    const apronH = 0.03;
    bag.add(new THREE.RingGeometry(rad, apronTopR, 40).rotateX(-Math.PI / 2), '#f7ead0', def.x, ringTop, def.z);
    bag.add(new THREE.CylinderGeometry(apronTopR, apronBotR, apronH, 40, 1, true), '#f7ead0', def.x, ringTop - apronH / 2, def.z);
    bag.torus(rad + 0.42, 0.065, def.variant === 'pond' ? '#59d6c9' : '#ffd166', def.x, ringTop + 0.002, def.z, { rx: Math.PI / 2, tubular: 42, radial: 6 });
  }

  // ---- West sports/playground strip: four distinct activity courts/play pads.
  const west = MAP_ZONE_RECTS.westSports;
  const segs: Array<{ z0: number; z1: number; pal: string[]; salt: number; kind: 'courtA' | 'play' | 'courtB' | 'skate' }> = [
    { z0: -57.8, z1: -29.0, pal: ['#3f8fb5', '#4aa3c4', '#2f7fa6', '#58b4cf', '#3b9abf'], salt: 0x53504f41, kind: 'courtA' },
    { z0: -29.0, z1: -8.0, pal: ['#ffd166', '#ff9fb8', '#7fd6e8', '#b79cff', '#8fe0b5', '#ffb27a'], salt: 0x504c4159, kind: 'play' },
    { z0: -8.0, z1: 25.0, pal: ['#e8936d', '#f0a77f', '#d9795a', '#f4c19a', '#62a9c4', '#e3a17a'], salt: 0x434f5254, kind: 'courtB' },
    { z0: 25.0, z1: 57.8, pal: ['#a8d98b', '#c4e7a6', '#f5e6c8', '#93cfaf', '#ffe0a8', '#bfe6df'], salt: 0x534b4154, kind: 'skate' },
  ];
  for (const seg of segs) {
    const r: ZoneRect = { x0: west.x0, x1: west.x1, z0: seg.z0, z1: seg.z1 };
    const cols = seg.kind === 'play' ? 4 : 3;
    const rows = Math.max(2, Math.round((seg.z1 - seg.z0) / 2.6));
    fillTiles(r, seg.pal, cols, rows, landTop, seg.salt);
    const lineCol = '#fff6e6';
    const lineTop = landTrimTop;
    if (seg.kind === 'courtA' || seg.kind === 'courtB') {
      const mid = (seg.z0 + seg.z1) / 2;
      const cx = (west.x0 + west.x1) / 2;
      const lw = 0.1;
      // outer court lines (verticals butt between horizontals instead of overlapping them)
      addTile(west.x0 + 0.55, west.x1 - 0.55, seg.z0 + 0.55, seg.z0 + 0.55 + lw, lineCol, lineTop);
      addTile(west.x0 + 0.55, west.x1 - 0.55, seg.z1 - 0.55 - lw, seg.z1 - 0.55, lineCol, lineTop);
      addTile(west.x0 + 0.55, west.x0 + 0.55 + lw, seg.z0 + 0.55 + lw, seg.z1 - 0.55 - lw, lineCol, lineTop);
      addTile(west.x1 - 0.55 - lw, west.x1 - 0.55, seg.z0 + 0.55 + lw, seg.z1 - 0.55 - lw, lineCol, lineTop);
      // mid line + circle
      addTile(west.x0 + 0.65, west.x1 - 0.65, mid - lw / 2, mid + lw / 2, lineCol, lineTop);
      bag.torus(1.55, 0.06, lineCol, cx, lineTop + 0.001, mid, { rx: Math.PI / 2, tubular: 40, radial: 6 });
      // key boxes near both ends (set just inside the outer court line)
      for (const z of [seg.z0 + 1.6, seg.z1 - 1.6]) {
        addTile(cx - 1.0, cx + 1.0, z - 0.95, z - 0.87, lineCol, lineTop);
        addTile(cx - 1.0, cx - 0.92, z - 0.87, z + 0.87, lineCol, lineTop);
        addTile(cx + 0.92, cx + 1.0, z - 0.87, z + 0.87, lineCol, lineTop);
        addTile(cx - 1.0, cx + 1.0, z + 0.87, z + 0.95, lineCol, lineTop);
      }
    } else if (seg.kind === 'play') {
      // Hopscotch / play grid accents (frame and inset are disjoint same-height pieces)
      const mid = (seg.z0 + seg.z1) / 2;
      const cx = (west.x0 + west.x1) / 2;
      for (let i = 0; i < 5; i++) {
        const z = mid - 4.8 + i * 2.4;
        const off = i % 2 === 0 ? 0 : 0.9;
        addFrameRect(cx - 0.45 + off, cx + 0.45 + off, z - 0.42, z + 0.42, cx - 0.33 + off, cx + 0.33 + off, z - 0.3, z + 0.3, i % 2 === 0 ? '#fff6e6' : '#fff0f5', lineTop);
        addTile(cx - 0.33 + off, cx + 0.33 + off, z - 0.3, z + 0.3, seg.pal[(i + 1) % seg.pal.length], lineTop);
      }
      const discTop = lineTop + 0.004;
      for (let i = 0; i < 4; i++) {
        bag.cyl(0.48, 0.48, 0.018, seg.pal[(i + 2) % seg.pal.length], west.x0 + 1.25 + (i % 2) * 5.3, discTop - 0.009, mid - 3.2 + i * 2.2, { seg: 22 });
      }
    } else {
      // Skate/play loop line + cones/rings
      const cx = (west.x0 + west.x1) / 2;
      const mid = (seg.z0 + seg.z1) / 2;
      addTile(cx - 1.75, cx + 1.75, seg.z0 + 1.2, seg.z0 + 1.3, lineCol, lineTop);
      addTile(cx - 1.75, cx + 1.75, seg.z1 - 1.3, seg.z1 - 1.2, lineCol, lineTop);
      addTile(cx - 1.75, cx - 1.65, seg.z0 + 1.3, seg.z1 - 1.3, lineCol, lineTop);
      addTile(cx + 1.65, cx + 1.75, seg.z0 + 1.3, seg.z1 - 1.3, lineCol, lineTop);
      for (const dz of [-8, 7]) {
        bag.torus(1.15, 0.07, '#ffd166', cx, lineTop + 0.001, mid + dz, { rx: Math.PI / 2, tubular: 36, radial: 6 });
      }
    }
  }
  for (let i = 0; i < segs.length - 1; i++) {
    addTile(west.x0 + 0.16, west.x1 - 0.16, segs[i].z1 - 0.14, segs[i].z1 + 0.14, '#fff1dc', landTrimTop);
  }
  addBorder(west, '#fff1dc', landTrimTop);

  // ---- Boardwalk / beach end plazas (cover both coast ends inside the walls).
  const nbw = MAP_ZONE_RECTS.northBoardwalkEnd;
  const bwWarm = ['#f4cfa8', '#ffe3bf', '#e8ad84', '#ffd6a0', '#f7ddb9'];
  const bwGarden = ['#d9ecc8', '#f6e1d0', '#d8d0f0', '#bfe6df', '#f7e1e6'];
  const bwN = boardwalkEndPavingRect('northBoardwalkEnd');
  const bwS = boardwalkEndPavingRect('southBoardwalkEnd');
  fillTiles(bwN, bwWarm, 5, 2, deckTop, 0x4e42574e, 0);
  fillTiles(bwS, bwGarden, 5, 2, deckTop, 0x53425753, 0);
  addBorder(bwN, '#fff1d8', deckTrimTop, 0.12);
  addBorder(bwS, '#fff1d8', deckTrimTop, 0.12);
  const sandN = beachEndPavingRect('northBeachEnd');
  const sandS = beachEndPavingRect('southBeachEnd');
  const sandWarm = ['#ffd9a3', '#ffe8bd', '#f7c58f', '#fff1d6'];
  const sandFloral = ['#ffd9c8', '#f7e5b8', '#cfe7df', '#e6d9f5', '#ffe8d2'];
  fillTiles(sandN, sandWarm, 4, 2, sandTop, 0x53414e44, 0);
  fillTiles(sandS, sandFloral, 4, 2, sandTop, 0x53464c4f, 0);
  addBorder(sandN, '#fff3dc', sandTrimTop, 0.1);
  addBorder(sandS, '#fff3dc', sandTrimTop, 0.1);

  // Stall mats under every market_stall (north market land strip + boardwalk end).
  // Build concentric color bands from disjoint flat frames; the center under the
  // prop's own mat is left uncovered to avoid competing top faces.
  for (const def of layout.entities) {
    if (def.kind !== 'prop' || def.variant !== 'market_stall') continue;
    const onLand = zonePointInRect(north, def.x, def.z);
    const onDeck = zonePointInRect(nbw, def.x, def.z);
    if (!onLand && !onDeck) continue;
    const top = onDeck ? deckMatTop : landTrimTop + 0.002;
    const h = 0.018;
    const ry = def.rotY ?? 0;
    const cos = Math.cos(ry);
    const sin = Math.sin(ry);
    const put = (lx: number, lz: number, w: number, d: number, color: string): void => {
      const wx = def.x + lx * cos + lz * sin;
      const wz = def.z - lx * sin + lz * cos;
      bag.box(w, h, d, color, wx, top - h / 2, wz, { ry });
    };
    const putRing = (ow: number, od: number, iw: number, id: number, color: string): void => {
      const tx = (ow - iw) / 2;
      const tz = (od - id) / 2;
      put(0, -(id / 2 + tz / 2), ow, tz, color);
      put(0, id / 2 + tz / 2, ow, tz, color);
      put(-(iw / 2 + tx / 2), 0, tx, id, color);
      put(iw / 2 + tx / 2, 0, tx, id, color);
    };
    putRing(2.78, 2.15, 2.6, 1.82, '#fff3dc');
    putRing(2.6, 1.82, 2.28, 1.4, def.color2 ?? '#ffe066');
  }

  const mesh = bag.build(VERTEX_MAT);
  mesh.name = 'zone-ground-paving';
  mesh.receiveShadow = true;
  parent.add(mesh);
}

export interface BaseWorldHandle {
  group: THREE.Group;
  update(ambientTime: number, dt: number): void;
  /** Rebuilds the theme-dependent city layer (ground surfaces, borders, pads, block decor). */
  applyLayout(layout: MapLayout): void;
}

export function createBaseWorld(): BaseWorldHandle {
  const group = new THREE.Group();
  group.name = 'city-base';

  buildBackdrop(group);

  // -------------------------------------------------------------------------
  // City slab + block bases + textured inner surfaces + details
  // -------------------------------------------------------------------------
  const slab = new GeoBag();
  slab.box(VIEW_WORLD.city.x1 - VIEW_WORLD.city.x0, 0.08, VIEW_WORLD.city.z1 - VIEW_WORLD.city.z0, '#f7e7cd', (VIEW_WORLD.city.x0 + VIEW_WORLD.city.x1) / 2, -0.04, (VIEW_WORLD.city.z0 + VIEW_WORLD.city.z1) / 2);
  const slabMesh = slab.build(VERTEX_MAT);
  slabMesh.receiveShadow = true;
  group.add(slabMesh);

  const grassMat = new THREE.MeshStandardMaterial({ color: '#8edb76', roughness: 0.95, metalness: 0 });
  const blocksLayer = new THREE.Group();
  blocksLayer.name = 'city-layout-layer';
  group.add(blocksLayer);

  // Static curb blocks (same footprint for every layout).
  for (const b of BLOCKS) {
    const bw = b.x1 - b.x0;
    const bd = b.z1 - b.z0;
    const cx = (b.x0 + b.x1) / 2;
    const cz = (b.z0 + b.z1) / 2;
    const curbGeo = new THREE.BoxGeometry(bw, 0.22, bd);
    const curb = new THREE.Mesh(curbGeo, new THREE.MeshStandardMaterial({ color: '#fff0da', roughness: 0.88 }));
    curb.position.set(cx, 0.07, cz);
    curb.receiveShadow = true;
    group.add(curb);
  }

  const disposeBlocksLayer = (): void => {
    for (let i = blocksLayer.children.length - 1; i >= 0; i--) {
      const child = blocksLayer.children[i];
      child.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (mesh.geometry) mesh.geometry.dispose();
        const mat = mesh.material as THREE.Material | THREE.MeshStandardMaterial | undefined;
        if (mat && mat !== grassMat && mat !== VERTEX_MAT) {
          const tex = (mat as THREE.MeshStandardMaterial).map;
          if (tex) tex.dispose();
          mat.dispose();
        }
      });
      blocksLayer.remove(child);
    }
  };

  const applyLayout = (layout: MapLayout): void => {
    disposeBlocksLayer();
    // themed ground surfaces + color-framed sidewalk borders
    for (const b of BLOCKS) {
      const theme = layout.blockThemes[b.id] ?? b.theme;
      buildInnerSurface({ ...b, theme }, blocksLayer, grassMat);
    }
    const blockDeco = new GeoBag();
    for (const b of BLOCKS) {
      const theme = layout.blockThemes[b.id] ?? b.theme;
      const x0 = b.x0 + 1.02;
      const x1 = b.x1 - 1.02;
      const z0 = b.z0 + 1.02;
      const z1 = b.z1 - 1.02;
      const c = theme === 'park' || theme === 'grass' ? '#f6dfbe' : theme === 'sweet' ? '#ffb7c3' : '#f6ddba';
      const t = 0.13;
      blockDeco.box(x1 - x0, 0.018, t, c, (x0 + x1) / 2, 0.189, z0);
      blockDeco.box(x1 - x0, 0.018, t, c, (x0 + x1) / 2, 0.189, z1);
      blockDeco.box(t, 0.018, z1 - z0, c, x0, 0.189, (z0 + z1) / 2);
      blockDeco.box(t, 0.018, z1 - z0, c, x1, 0.189, (z0 + z1) / 2);
    }
    const blockDecoMesh = blockDeco.build(VERTEX_MAT);
    blockDecoMesh.receiveShadow = true;
    blocksLayer.add(blockDecoMesh);

    // building ground pads so houses sit on tidy lots rather than raw grass
    const pads = new GeoBag();
    for (const def of layout.entities) {
      if (def.kind === 'house' || def.kind === 'building' || def.kind === 'tall') {
        pads.rbox((def.w ?? 4) + 1.05, 0.026, (def.d ?? 4) + 1.05, 0.28, '#ffeacb', def.x, 0.178, def.z);
      }
    }
    const padsMesh = pads.build(VERTEX_MAT);
    padsMesh.receiveShadow = true;
    blocksLayer.add(padsMesh);

    // block decor: park hub/pond (B1), sweet plaza rings, grass daisies
    const blockBag = new GeoBag();
    const daisyBag = new GeoBag();
    for (const b of BLOCKS) {
      const theme = layout.blockThemes[b.id] ?? b.theme;
      buildBlockDetails({ ...b, theme }, blocksLayer, blockBag, daisyBag);
    }
    const detailsMesh = blockBag.build(VERTEX_MAT);
    detailsMesh.receiveShadow = true;
    blocksLayer.add(detailsMesh);
    const daisyMesh = daisyBag.build(VERTEX_MAT);
    blocksLayer.add(daisyMesh);
    buildZoneGround(layout, blocksLayer);
  };

  // -------------------------------------------------------------------------
  // Roads + markings
  // -------------------------------------------------------------------------
  const roads = new GeoBag();
  // horizontal strips
  for (const r of ROADS_X) {
    const isMain = r.id === 'blvd';
    roads.box(r.x1 - r.x0, 0.04, r.z1 - r.z0, isMain ? '#566981' : '#5e7289', (r.x0 + r.x1) / 2, 0.0, (r.z0 + r.z1) / 2);
  }
  // vertical strips split between horizontal bands to avoid z-fighting
  const zBands: Array<[number, number]> = [[-58, -29], [-23, -4], [4, 23], [29, 58]];
  for (const r of ROADS_Z) {
    for (const [z0, z1] of zBands) {
      roads.box(r.x1 - r.x0, 0.04, z1 - z0, r.x1 - r.x0 > 7 ? '#566981' : '#5e7289', r.cx, 0.0, (z0 + z1) / 2);
    }
  }
  const roadsMesh = roads.build(VERTEX_MAT);
  roadsMesh.receiveShadow = true;
  group.add(roadsMesh);

  const white = new GeoBag();
  const yellow = new GeoBag();
  const dark = new GeoBag();
  buildMarkings(white, yellow, dark);
  const whiteMesh = white.build(VERTEX_MAT);
  whiteMesh.receiveShadow = true;
  group.add(whiteMesh);
  const yellowMesh = yellow.build(VERTEX_MAT);
  yellowMesh.receiveShadow = true;
  group.add(yellowMesh);
  const darkMesh = dark.build(VERTEX_MAT);
  group.add(darkMesh);

  // -------------------------------------------------------------------------
  // Boardwalk
  // -------------------------------------------------------------------------
  const bw = VIEW_WORLD.boardwalk;
  const bwDepth = bw.z1 - bw.z0;
  const bwCz = (bw.z0 + bw.z1) / 2;
  const boardBase = new GeoBag();
  // Solid slab top stays well below the textured deck plane (0.132) so the two
  // surfaces never compete in the depth buffer at distance.
  boardBase.box(bw.x1 - bw.x0, 0.145, bwDepth, '#d99552', (bw.x0 + bw.x1) / 2, 0.0325, bwCz);
  // borders along the deck (extend down past the slab top to close the side face)
  boardBase.box(0.22, 0.075, bwDepth, '#fff0d6', bw.x0 + 0.1, 0.1385, bwCz);
  boardBase.box(0.22, 0.075, bwDepth, '#fff0d6', bw.x1 - 0.1, 0.1385, bwCz);
  const boardBaseMesh = boardBase.build(VERTEX_MAT);
  boardBaseMesh.name = 'boardwalk-base';
  boardBaseMesh.receiveShadow = true;
  group.add(boardBaseMesh);
  // One merged deck mesh with cut-outs under the end plazas: keeps the same
  // single draw call and keeps the continuous plank UVs, without a hidden deck
  // layer sitting 2.5 mm under the plaza tiles.
  const deckRect: GroundRect = { x0: bw.x0, x1: bw.x1, z0: bw.z0, z1: bw.z1 };
  const deckHoles = [boardwalkEndPavingRect('northBoardwalkEnd'), boardwalkEndPavingRect('southBoardwalkEnd')];
  const boardDeckGeo = makeGroundPatchGeometry(subtractRects(deckRect, deckHoles), 0.132, {
    x0: bw.x0,
    z1: bw.z1,
    tileU: 3.4,
    tileV: 6.4,
  });
  const boardDeckMat = new THREE.MeshStandardMaterial({ map: tileTexture('boardwalk'), roughness: 0.82, metalness: 0.0 });
  const boardDeck = new THREE.Mesh(boardDeckGeo, boardDeckMat);
  boardDeck.name = 'boardwalk-deck';
  boardDeck.receiveShadow = true;
  group.add(boardDeck);

  // -------------------------------------------------------------------------
  // Beach inside the east stone sea wall (water/moat outside on every side)
  // -------------------------------------------------------------------------
  const sandTop = 0.055;
  const beach = VIEW_WORLD.beach;
  {
    const wetRect = wetStripRect();
    // Dry sand is one mesh with the wet strip and end-plaza footprints removed,
    // so the 3 mm wet strip and 4 mm sand-end tiles never share top faces with it.
    const sandHoles: GroundRect[] = [
      beachEndPavingRect('northBeachEnd'),
      beachEndPavingRect('southBeachEnd'),
      wetRect,
    ];
    const sandGeo = makeGroundPatchGeometry(subtractRects({ x0: beach.x0, x1: beach.x1, z0: beach.z0, z1: beach.z1 }, sandHoles), sandTop);
    const sand = new THREE.Mesh(
      sandGeo,
      new THREE.MeshStandardMaterial({ color: '#ffe2a0', roughness: 0.96 }),
    );
    sand.name = 'beach-sand';
    sand.receiveShadow = true;
    group.add(sand);
    // narrow wet-sand strip along the sea wall (same rect/coords as the sand cut-out)
    const wet = new THREE.Mesh(
      makeGroundPatchGeometry([wetRect], sandTop + 0.003),
      new THREE.MeshStandardMaterial({ color: '#f0cd8c', roughness: 1 }),
    );
    wet.name = 'beach-wet-strip';
    wet.receiveShadow = true;
    group.add(wet);
  }

  // -------------------------------------------------------------------------
  // Ocean / moat just outside the east wall
  // -------------------------------------------------------------------------
  let oceanMat: THREE.ShaderMaterial;
  {
    const OCEAN_X0 = 76.18;
    const OCEAN_W = 332;
    const geo = new THREE.PlaneGeometry(OCEAN_W, 320, 56, 72);
    geo.rotateX(-Math.PI / 2);
    oceanMat = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 } },
      vertexShader: WATER_VERT,
      fragmentShader: WATER_FRAG,
      side: THREE.DoubleSide,
    });
    const ocean = new THREE.Mesh(geo, oceanMat);
    ocean.name = 'ocean-surface';
    ocean.position.set(OCEAN_X0 + OCEAN_W / 2, WATER_REST_Y, 0);
    group.add(ocean);
    // deep-water plane below the ocean/backdrop to hide any horizon gaps
    const under = new THREE.Mesh(
      new THREE.PlaneGeometry(620, 620),
      new THREE.MeshBasicMaterial({ color: '#0f77b0' }),
    );
    under.name = 'ocean-deep-plane';
    under.rotation.x = -Math.PI / 2;
    under.position.set(OCEAN_X0 + 300, WATER_DEEP_Y, 0);
    group.add(under);
  }

  // -------------------------------------------------------------------------
  // Pier under the lighthouse
  // -------------------------------------------------------------------------
  {
    const p = VIEW_WORLD.pier;
    const pier = new GeoBag();
    pier.cyl(p.r, p.r + 0.12, 0.26, '#efe1c8', p.x, p.y - 0.13, p.z, { seg: 44 });
    pier.cyl(p.r - 0.55, p.r - 0.55, 0.03, '#fff2dc', p.x, p.y + 0.03, p.z, { seg: 40 });
    pier.torus(p.r - 0.1, 0.13, '#fff4e0', p.x, p.y + 0.035, p.z, { rx: Math.PI / 2, tubular: 60, radial: 8 });
    pier.torus(p.r - 0.75, 0.075, '#ffc2a8', p.x, p.y + 0.045, p.z, { rx: Math.PI / 2, tubular: 56, radial: 6 });
    // radial paving spokes
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      pier.box(0.14, 0.02, p.r - 1.25, '#e6d4b8', p.x + ca * ((p.r + 1.1) / 2), p.y + 0.062, p.z + sa * ((p.r + 1.1) / 2), { ry: -a + Math.PI / 2 });
    }
    // mooring bollards around the seaward rim
    for (let i = 0; i < 7; i++) {
      const a = -1.25 + i * 0.42;
      const bx = p.x + Math.cos(a) * (p.r - 0.45);
      const bz = p.z + Math.sin(a) * (p.r - 0.45);
      pier.cyl(0.17, 0.21, 0.55, '#334f86', bx, p.y + 0.27, bz, { seg: 10 });
      pier.sphere(0.2, '#334f86', bx, p.y + 0.56, bz, { detail: 1 });
      pier.torus(0.2, 0.055, '#ffd166', bx, p.y + 0.43, bz, { rx: Math.PI / 2, tubular: 16, radial: 6 });
    }
    // stone edge posts near the walkway
    for (const s of [-1, 1]) {
      pier.cyl(0.3, 0.36, 0.62, '#fff0d8', p.x - 4.9, p.y + 0.31, p.z + s * 1.9, { seg: 12 });
      pier.sphere(0.28, '#ff8b72', p.x - 4.9, p.y + 0.72, p.z + s * 1.9, { detail: 1 });
    }
    const pierMesh = pier.build(VERTEX_MAT);
    pierMesh.receiveShadow = true;
    pierMesh.castShadow = true;
    group.add(pierMesh);
  }

  // -------------------------------------------------------------------------
  // Beach props fixed to the scenery: buoys, grass tufts, starfish, shells
  // -------------------------------------------------------------------------
  const sandDeco = new GeoBag();
  for (let i = 0; i < 42; i++) {
    const z = -55 + ((i * 97) % 111);
    const x = 70.0 + ((i * 53) % 90) / 10;
    if (x > beach.x1 - 0.35 || Math.abs(z) > beach.z1 - 1) continue;
    if (Math.hypot(x - 72, z - 35.2) < 6.6) continue;
    const tuft = i % 4 === 0;
    if (tuft) {
      for (let k = -1; k <= 1; k++) {
        sandDeco.cone(0.08, 0.42, '#78c96f', x + k * 0.12, 0.25, z + (k % 2) * 0.06, { rz: k * 0.24, seg: 5 });
      }
    } else {
      sandDeco.sphere(0.07, i % 2 === 0 ? '#ffb1c8' : '#fff6e8', x, 0.13, z, { detail: 0 });
    }
  }
  // starfish
  for (const [x, z] of [[74.8, -8], [73.2, 24.5], [74.8, 44.8]] as Array<[number, number]>) {
    sandDeco.cyl(0.22, 0.24, 0.06, '#ff8c69', x, 0.09, z, { seg: 10 });
    sandDeco.sphere(0.1, '#ffb38f', x, 0.13, z, { detail: 0 });
  }
  const sandDecoMesh = sandDeco.build(VERTEX_MAT);
  sandDecoMesh.receiveShadow = true;
  group.add(sandDecoMesh);

  // -------------------------------------------------------------------------
  // Moving boats & gulls = living backdrop
  // -------------------------------------------------------------------------
  const boats: Array<{ group: THREE.Group; baseX: number; baseZ: number; phase: number; speed: number }> = [];
  const boatSpecs: Array<{ x: number; z: number; hull: string; trim: string; phase: number; speed: number; sail?: boolean }> = [
    { x: 92.5, z: -34, hull: '#ff7a6e', trim: '#fff4df', phase: 0.4, speed: 1.25, sail: true },
    { x: 104, z: 22, hull: '#ffd166', trim: '#36c8c8', phase: 2.2, speed: -0.95 },
    { x: 96, z: 45, hull: '#36c8c8', trim: '#fff4df', phase: 4.1, speed: 1.05, sail: true },
    { x: 115, z: -6, hull: '#b79cff', trim: '#ffd166', phase: 1.3, speed: -0.8 },
  ];
  for (const b of boatSpecs) {
    const bag = new GeoBag();
    bag.rbox(2.7, 0.7, 1.25, 0.32, b.hull, 0, 0.36, 0);
    bag.box(2.2, 0.14, 1.32, b.trim, 0, 0.65, 0);
    bag.rbox(0.95, 0.55, 0.9, 0.16, b.trim, -0.25, 0.96, 0);
    if (b.sail) {
      bag.cyl(0.055, 0.065, 3.0, '#8a5a3c', 0.35, 2.0, 0, { seg: 8 });
      bag.cone(0.95, 2.2, '#fff6e8', 0.45, 1.95, 0.02, { seg: 4, rz: 0.12, sx: 0.85, sz: 0.2 });
    } else {
      bag.cyl(0.06, 0.07, 1.3, '#8a5a3c', 0.5, 1.25, 0, { seg: 8 });
      bag.box(0.2, 0.36, 0.04, b.hull, 0.75, 1.7, 0);
    }
    const mesh = bag.build(VERTEX_MAT);
    mesh.castShadow = true;
    const g = new THREE.Group();
    g.add(mesh);
    g.position.set(b.x, -0.02, b.z);
    g.rotation.y = b.speed > 0 ? 0 : Math.PI;
    group.add(g);
    boats.push({ group: g, baseX: b.x, baseZ: b.z, phase: b.phase, speed: b.speed });
  }

  const gulls: Array<{ group: THREE.Group; wingL: THREE.Mesh; wingR: THREE.Mesh; cx: number; cz: number; r: number; h: number; phase: number; speed: number }> = [];
  const gullMat = new THREE.MeshBasicMaterial({ color: '#fffdf5', toneMapped: false });
  const gullWingGeo = new THREE.BoxGeometry(0.75, 0.06, 0.23);
  gullWingGeo.translate(0.375, 0, 0);
  for (let i = 0; i < 6; i++) {
    const g = new THREE.Group();
    const body = new THREE.Mesh(new THREE.SphereGeometry(0.16, 8, 6), gullMat);
    body.scale.set(1.3, 0.7, 0.8);
    g.add(body);
    const wingL = new THREE.Mesh(gullWingGeo, gullMat);
    const wingR = new THREE.Mesh(gullWingGeo, gullMat);
    wingR.scale.x = -1;
    g.add(wingL, wingR);
    g.scale.setScalar(1.3);
    group.add(g);
    gulls.push({
      group: g,
      wingL,
      wingR,
      cx: 90 + (i % 3) * 7,
      cz: [-26, 8, 36, -10, 24, -40][i],
      r: 6 + (i % 4) * 1.8,
      h: 7.5 + (i % 3) * 1.4,
      phase: i * 1.4,
      speed: 0.26 + (i % 3) * 0.04,
    });
  }

  // boardwalk flower boxes / rail posts for visual rhythm (non-eatable tiny decor)
  const tinyDecor = new GeoBag();
  for (let z = -50; z <= 50; z += 10) {
    if (Math.abs(z - 35.2) < 8.5) continue;
    tinyDecor.cyl(0.11, 0.13, 0.55, '#fff1da', 59.2, 0.4, z, { seg: 8 });
    tinyDecor.sphere(0.17, '#ffe066', 59.2, 0.72, z, { detail: 1 });
  }
  const tinyMesh = tinyDecor.build(VERTEX_MAT);
  tinyMesh.castShadow = true;
  group.add(tinyMesh);
  void boardDeck;
  void signTexture;

  const update = (ambientTime: number, dt: number): void => {
    oceanMat.uniforms.uTime.value = ambientTime;
    for (const b of boats) {
      b.group.position.x = b.baseX + Math.sin(ambientTime * 0.22 + b.phase) * 1.6;
      b.group.position.z = b.baseZ + ambientTime * 0.22 * b.speed;
      if (b.group.position.z > 70) b.group.position.z = -70;
      if (b.group.position.z < -70) b.group.position.z = 70;
      b.group.position.y = -0.025 + Math.sin(ambientTime * 1.6 + b.phase) * 0.12;
      b.group.rotation.z = Math.sin(ambientTime * 1.25 + b.phase) * 0.07;
      b.group.rotation.x = Math.sin(ambientTime * 1.05 + b.phase * 1.7) * 0.045;
    }
    for (const gl of gulls) {
      const a = ambientTime * gl.speed + gl.phase;
      gl.group.position.set(gl.cx + Math.cos(a) * gl.r, gl.h + Math.sin(ambientTime * 1.1 + gl.phase) * 0.4, gl.cz + Math.sin(a) * gl.r);
      gl.group.rotation.y = -a + (gl.speed > 0 ? 0 : Math.PI);
      const flap = Math.sin(ambientTime * 6.5 + gl.phase) * 0.55;
      gl.wingL.rotation.z = flap;
      gl.wingR.rotation.z = -flap;
    }
    void dt;
  };

  return { group, update, applyLayout };
}
