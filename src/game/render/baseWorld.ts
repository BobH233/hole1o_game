import * as THREE from 'three';
import { GeoBag, VERTEX_MAT } from './geom';
import { waterFoamTexture, tileTexture, signTexture } from './textures';
import { BLOCKS, ROADS_X, ROADS_Z, VIEW_WORLD, type BlockDef } from '../sim/layout';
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
    // Pond in the south-west quadrant
    const px = -26.0;
    const pz = -36.3;
    bag.cyl(2.05, 2.15, 0.04, '#f7d9a3', px, 0.2, pz, { seg: 26 });
    bag.cyl(1.68, 1.68, 0.045, '#55d5e2', px, 0.222, pz, { seg: 26 });
    bag.torus(1.64, 0.06, '#9ff3f3', px, 0.245, pz, { rx: Math.PI / 2, tubular: 36, radial: 6 });
    // lily pads + duck
    bag.cyl(0.28, 0.28, 0.025, '#5fcf7a', px - 0.65, 0.252, pz + 0.35, { seg: 10 });
    bag.cyl(0.22, 0.22, 0.025, '#7de08e', px + 0.5, 0.252, pz - 0.55, { seg: 10 });
    bag.sphere(0.07, '#ff9cc2', px - 0.65, 0.29, pz + 0.35, { detail: 0 });
    bag.sphere(0.2, '#fff8ea', px + 0.35, 0.31, pz + 0.55, { detail: 1, sx: 1.15 });
    bag.sphere(0.12, '#fff8ea', px + 0.52, 0.48, pz + 0.55, { detail: 1 });
    bag.cone(0.07, 0.16, '#ffb12e', px + 0.68, 0.47, pz + 0.55, { rz: -Math.PI / 2, seg: 6 });
    // little reeds at the pond rim
    for (const [a, n] of [[2.1, 3], [3.6, 2], [5.0, 3]] as Array<[number, number]>) {
      for (let k = 0; k < n; k++) {
        const rx = px + Math.cos(a + k * 0.14) * (1.85 + k * 0.04);
        const rz = pz + Math.sin(a + k * 0.14) * (1.85 + k * 0.04);
        bag.cyl(0.035, 0.05, 0.75 + k * 0.08, '#4fbf77', rx, 0.58, rz, { seg: 6, rz: 0.12 });
        bag.cyl(0.07, 0.07, 0.22, '#9b6b42', rx, 1.0 + k * 0.06, rz, { seg: 6 });
      }
    }
    // tiny flower patches
    const flowerCols = ['#ff8fb1', '#ffe066', '#fff7ec', '#b79cff'];
    for (let i = 0; i < 14; i++) {
      const a = i * 2.13;
      const r = 2.3 + (i % 4) * 1.15;
      const fx = cx + Math.cos(a) * r * 1.45;
      const fz = cz + Math.sin(a) * r * 0.9;
      if (Math.abs(fx - hx) < 6.0 && Math.abs(fz - hz) < 6.0) continue;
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

function addDecorTree(bag: GeoBag, x: number, z: number, s: number, kind: number): void {
  const seeds = [
    ['#55c96b', '#8ce17a'],
    ['#2fb98f', '#63d9b4'],
    ['#ff9cc2', '#ffd0e2'],
    ['#7bcf68', '#b7ed8e'],
    ['#38c4a0', '#7ee3c5'],
  ];
  const c = seeds[kind % seeds.length];
  bag.cyl(0.16 * s, 0.26 * s, 1.6 * s, '#96613d', x, 0.8 * s, z, { seg: 8 });
  bag.cyl(0.34 * s, 0.42 * s, 0.16, '#b97e52', x, 0.08, z, { seg: 8 });
  if (kind % 3 === 1) {
    bag.cone(1.15 * s, 1.55 * s, c[0], x, 1.85 * s, z, { seg: 7 });
    bag.cone(0.88 * s, 1.3 * s, c[1], x, 2.55 * s, z, { seg: 7 });
    bag.cone(0.58 * s, 1.05 * s, c[0], x, 3.15 * s, z, { seg: 7 });
  } else {
    bag.sphere(1.12 * s, c[0], x, 2.15 * s, z, { detail: 1, sy: 0.92 });
    bag.sphere(0.8 * s, c[1], x + 0.55 * s, 1.8 * s, z + 0.25 * s, { detail: 1 });
    bag.sphere(0.7 * s, c[1], x - 0.5 * s, 1.9 * s, z - 0.2 * s, { detail: 1 });
    bag.sphere(0.62 * s, c[0], x + 0.05 * s, 2.95 * s, z - 0.1 * s, { detail: 1 });
  }
}

function addDecorBush(bag: GeoBag, x: number, z: number, s: number, color: string): void {
  bag.sphere(0.55 * s, color, x, 0.42 * s, z, { detail: 1, sy: 0.8 });
  bag.sphere(0.4 * s, '#8ce17a', x + 0.45 * s, 0.34 * s, z + 0.15 * s, { detail: 1, sy: 0.8 });
  bag.sphere(0.36 * s, color, x - 0.42 * s, 0.3 * s, z - 0.1 * s, { detail: 1, sy: 0.8 });
}

function buildBackdrop(parent: THREE.Group): void {
  // huge pastel base plane (keeps viewport full at every camera angle)
  const base = new THREE.Mesh(
    new THREE.PlaneGeometry(520, 440),
    new THREE.MeshStandardMaterial({ color: '#dcefdc', roughness: 1 }),
  );
  base.rotation.x = -Math.PI / 2;
  base.position.set(40, -0.35, 0);
  base.receiveShadow = true;
  parent.add(base);

  // outer green belt around the street grid (kept a hair below road level)
  const belt = new GeoBag();
  belt.box(15.5, 0.07, 104, '#8ed87a', -66.25, -0.02, 0);
  belt.box(118, 0.07, 12.5, '#8ed87a', -0.2, -0.02, -56.2);
  belt.box(118, 0.07, 12.5, '#8ed87a', -0.2, -0.02, 56.2);
  // cream walking loop around outer grid
  belt.box(2.1, 0.076, 104, '#f8e9d0', -59.9, -0.021, 0);
  belt.box(118, 0.076, 2.1, '#f8e9d0', -0.2, -0.021, -49.2);
  belt.box(118, 0.076, 2.1, '#f8e9d0', -0.2, -0.021, 49.2);
  const beltMesh = belt.build(VERTEX_MAT);
  beltMesh.receiveShadow = true;
  parent.add(beltMesh);

  // outer tree frames (non-eatable scenery)
  const decor = new GeoBag();
  const westZ = [-53, -45, -37, -19, -11, 10, 18, 35, 43, 51];
  westZ.forEach((z, i) => addDecorTree(decor, -64.2 - (i % 2) * 2.2, z, 1.2 + (i % 3) * 0.16, i));
  const tbX = [-54, -45, -28, -16, 15, 27, 44, 54];
  tbX.forEach((x, i) => {
    addDecorTree(decor, x, -53.6 - (i % 2) * 3.4, 1.15 + (i % 3) * 0.2, i + 1);
    addDecorTree(decor, x, 53.6 + (i % 2) * 3.4, 1.15 + ((i + 2) % 3) * 0.2, i + 3);
  });
  // outer bushes + flowers
  for (let i = 0; i < 26; i++) {
    const x = -73 + i * 5.1;
    addDecorBush(decor, x, -61.6 + (i % 2) * 0.9, 0.85 + (i % 3) * 0.12, i % 2 ? '#4fc76a' : '#36bf93');
    addDecorBush(decor, x, 61.6 - (i % 2) * 0.9, 0.85 + ((i + 1) % 3) * 0.12, i % 2 ? '#36bf93' : '#4fc76a');
  }
  for (let i = 0; i < 12; i++) {
    const z = -54 + i * 9.6;
    if (Math.abs(Math.abs(z) - 26) < 5 || Math.abs(z) < 5) continue;
    addDecorBush(decor, -73.4, z, 1.0, i % 2 ? '#4fc76a' : '#3bc59a');
  }
  const decorMesh = decor.build(VERTEX_MAT);
  decorMesh.castShadow = true;
  decorMesh.receiveShadow = true;
  parent.add(decorMesh);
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
  const boardBase = new GeoBag();
  boardBase.box(10.2, 0.17, 112, '#d99552', 63.5, 0.045, 0);
  // borders along the deck
  boardBase.box(0.22, 0.06, 112, '#fff0d6', 58.5, 0.146, 0);
  boardBase.box(0.22, 0.06, 112, '#fff0d6', 68.5, 0.146, 0);
  const boardBaseMesh = boardBase.build(VERTEX_MAT);
  boardBaseMesh.receiveShadow = true;
  group.add(boardBaseMesh);
  const boardDeck = addTexturedPlane(group, tileTexture('boardwalk'), 58.4, 68.6, -56, 56, 0.132, 3.4, 6.4, 0.82);

  // -------------------------------------------------------------------------
  // Beach (curved shoreline) + wet sand ribbon + shoreline foam
  // -------------------------------------------------------------------------
  const sandTop = 0.055;
  {
    const pos: number[] = [];
    const uv: number[] = [];
    const idx: number[] = [];
    const steps = 64;
    const xStart = 68.6;
    for (let i = 0; i <= steps; i++) {
      const z = -59 + (i / steps) * 118;
      const sx = shoreX(z);
      pos.push(xStart, sandTop, z, sx, sandTop, z);
      uv.push(0, i / steps, 1, i / steps);
      if (i < steps) {
        const a = i * 2;
        idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    const sand = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: '#ffe2a0', roughness: 0.96 }));
    sand.receiveShadow = true;
    group.add(sand);

    // wet sand strip
    const wpos: number[] = [];
    const widx: number[] = [];
    for (let i = 0; i <= steps; i++) {
      const z = -59 + (i / steps) * 118;
      const sx = shoreX(z);
      wpos.push(sx - 1.15, sandTop + 0.008, z, sx + 0.02, sandTop + 0.008, z);
      if (i < steps) {
        const a = i * 2;
        widx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
    }
    const wgeo = new THREE.BufferGeometry();
    wgeo.setAttribute('position', new THREE.Float32BufferAttribute(wpos, 3));
    wgeo.setIndex(widx);
    wgeo.computeVertexNormals();
    const wet = new THREE.Mesh(wgeo, new THREE.MeshStandardMaterial({ color: '#f6d393', roughness: 1 }));
    wet.receiveShadow = true;
    group.add(wet);

    // under-sand skirt (beach side wall down into water)
    const skirtPos: number[] = [];
    const skirtIdx: number[] = [];
    for (let i = 0; i <= steps; i++) {
      const z = -59 + (i / steps) * 118;
      const sx = shoreX(z);
      skirtPos.push(sx, sandTop, z, sx + 0.2, -0.2, z);
      if (i < steps) {
        const a = i * 2;
        skirtIdx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
    }
    const sgeo = new THREE.BufferGeometry();
    sgeo.setAttribute('position', new THREE.Float32BufferAttribute(skirtPos, 3));
    sgeo.setIndex(skirtIdx);
    sgeo.computeVertexNormals();
    const skirt = new THREE.Mesh(sgeo, new THREE.MeshStandardMaterial({ color: '#d9b677', roughness: 1, side: THREE.DoubleSide }));
    group.add(skirt);
  }

  // animated foam ribbon along the shoreline
  const foamTex = waterFoamTexture();
  foamTex.wrapS = THREE.ClampToEdgeWrapping;
  foamTex.wrapT = THREE.RepeatWrapping;
  foamTex.needsUpdate = true;
  let foamMesh: THREE.Mesh | null = null;
  {
    const fpos: number[] = [];
    const fuv: number[] = [];
    const fidx: number[] = [];
    const steps = 80;
    for (let i = 0; i <= steps; i++) {
      const z = -59 + (i / steps) * 118;
      const sx = shoreX(z);
      fpos.push(sx - 0.85, 0.098, z, sx + 1.35, 0.098, z);
      fuv.push(0, z * 0.16, 1, z * 0.16);
      if (i < steps) {
        const a = i * 2;
        fidx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
    }
    const fgeo = new THREE.BufferGeometry();
    fgeo.setAttribute('position', new THREE.Float32BufferAttribute(fpos, 3));
    fgeo.setAttribute('uv', new THREE.Float32BufferAttribute(fuv, 2));
    fgeo.setIndex(fidx);
    fgeo.computeVertexNormals();
    const fmat = new THREE.MeshBasicMaterial({
      map: foamTex,
      transparent: true,
      opacity: 0.95,
      depthWrite: false,
      toneMapped: false,
      side: THREE.DoubleSide,
    });
    foamMesh = new THREE.Mesh(fgeo, fmat);
    foamMesh.renderOrder = 2;
    group.add(foamMesh);
  }

  // -------------------------------------------------------------------------
  // Ocean
  // -------------------------------------------------------------------------
  let oceanMat: THREE.ShaderMaterial;
  {
    const geo = new THREE.PlaneGeometry(330, 300, 56, 72);
    geo.rotateX(-Math.PI / 2);
    oceanMat = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 } },
      vertexShader: WATER_VERT,
      fragmentShader: WATER_FRAG,
      side: THREE.DoubleSide,
    });
    const ocean = new THREE.Mesh(geo, oceanMat);
    ocean.position.set(78 + 165, -0.04, 0);
    group.add(ocean);
    // under-ocean plane to hide the backdrop at any viewing distance
    const under = new THREE.Mesh(
      new THREE.PlaneGeometry(600, 600),
      new THREE.MeshBasicMaterial({ color: '#0f77b0' }),
    );
    under.rotation.x = -Math.PI / 2;
    under.position.set(78 + 300, -0.4, 0);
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
  for (const [x, z] of [[77.2, -8], [73.2, 31.5], [76.6, 40.8]] as Array<[number, number]>) {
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
    foamTex.offset.y = -ambientTime * 0.055;
    if (foamMesh) (foamMesh.material as THREE.MeshBasicMaterial).opacity = 0.82 + Math.sin(ambientTime * 1.3) * 0.12;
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
