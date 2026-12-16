import * as THREE from 'three';
import type { EntityDef } from '../sim/types';
import { GeoBag, GHOST_MAT, VERTEX_MAT } from './geom';
import { clockTexture } from './textures';
import {
  addLandmarkOverlay,
  updateLandmarkOverlay,
  type EntityView,
  type LandmarkOverlay,
} from './viewKit';

function lightenHex(hex: string, amount: number): string {
  const c = new THREE.Color(hex);
  c.lerp(new THREE.Color('#ffffff'), amount);
  return `#${c.getHexString()}`;
}

// ---------------------------------------------------------------------------
// Candy Ferris wheel
// ---------------------------------------------------------------------------

function buildFerris(def: EntityDef): { group: THREE.Group; update: (t: number) => void } {
  const group = new THREE.Group();
  const bag = new GeoBag();
  const pink = def.color;
  const gold = def.color2 ?? '#ffd166';
  const teal = def.accent ?? '#5ad8e6';
  const hubY = 5.15;
  const R = 4.25;
  const topBase = 0.24;

  // Round plaza pad + bollards
  bag.cyl(3.55, 3.65, 0.24, '#ffe9d2', 0, 0.12, 0, { seg: 40 });
  bag.torus(3.38, 0.09, pink, 0, 0.25, 0, { rx: Math.PI / 2, tubular: 48, radial: 8 });
  bag.torus(3.12, 0.045, gold, 0, 0.26, 0, { rx: Math.PI / 2, tubular: 48, radial: 6 });
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2 + 0.26;
    const x = Math.cos(a) * 3.58;
    const z = Math.sin(a) * 3.58;
    const c = i % 2 === 0 ? pink : teal;
    bag.cyl(0.13, 0.16, 0.42, '#fff4e2', x, 0.35, z, { seg: 10 });
    bag.sphere(0.18, c, x, 0.62, z, { detail: 1 });
  }

  // A-frame supports (front and back pairs) + crossbars
  for (const zs of [-0.62, 0.62]) {
    bag.beam([-2.55, topBase, zs], [-0.28, hubY, zs * 0.15], 0.2, '#fff4e2', 12);
    bag.beam([2.55, topBase, zs], [0.28, hubY, zs * 0.15], 0.2, '#fff4e2', 12);
    bag.beam([-1.72, 2.85, zs * 0.8], [1.72, 2.85, zs * 0.8], 0.13, teal, 10);
    bag.beam([-1.2, 1.4, zs * 0.95], [1.2, 1.4, zs * 0.95], 0.1, pink, 10);
    for (const s of [-1, 1]) {
      bag.sphere(0.3, pink, s * 2.55, topBase + 0.12, zs, { detail: 1, sy: 0.65 });
    }
  }
  // Cross ties
  bag.beam([-2.2, 0.4, -0.62], [-2.2, 0.4, 0.62], 0.12, teal, 8);
  bag.beam([2.2, 0.4, -0.62], [2.2, 0.4, 0.62], 0.12, teal, 8);
  // Hub axle
  bag.cyl(0.32, 0.32, 1.75, '#334f86', 0, hubY, 0, { rx: Math.PI / 2, seg: 16 });
  bag.sphere(0.42, gold, 0, hubY, 0.95, { detail: 1 });

  const baseMesh = bag.build();
  baseMesh.castShadow = true;
  baseMesh.receiveShadow = true;
  group.add(baseMesh);

  // Rotating wheel
  const wheel = new THREE.Group();
  wheel.position.set(0, hubY, 0);
  group.add(wheel);
  const wb = new GeoBag();
  wb.torus(R, 0.17, pink, 0, 0, 0, { tubular: 64, radial: 10 });
  wb.torus(R - 0.62, 0.065, gold, 0, 0, 0, { tubular: 56, radial: 8 });
  wb.cyl(0.56, 0.56, 0.34, '#fff4e2', 0, 0, 0.1, { rx: Math.PI / 2, seg: 24 });
  wb.cyl(0.36, 0.36, 0.4, gold, 0, 0, 0.18, { rx: Math.PI / 2, seg: 20 });
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    wb.beam([ca * 0.4, sa * 0.4, 0], [ca * (R - 0.1), sa * (R - 0.1), 0], 0.06, '#fff4e2', 8);
    const a2 = a + Math.PI / 12;
    wb.beam(
      [ca * (R - 0.62), sa * (R - 0.62), 0],
      [Math.cos(a2) * (R - 0.05), Math.sin(a2) * (R - 0.05), 0],
      0.042,
      gold,
      6,
    );
    const lc = i % 2 === 0 ? '#fff1a8' : teal;
    wb.sphere(0.13, lc, ca * R, sa * R, 0.2, { detail: 0 });
  }
  // Spokes at 30° for a denser fairground look
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2 + Math.PI / 12;
    wb.beam(
      [Math.cos(a) * 0.5, Math.sin(a) * 0.5, 0],
      [Math.cos(a) * (R - 0.62), Math.sin(a) * (R - 0.62), 0],
      0.04,
      pink,
      6,
    );
  }
  const wheelMesh = wb.build();
  wheelMesh.castShadow = true;
  wheel.add(wheelMesh);

  // Passenger gondolas stay upright while the wheel turns.
  const cabinColors = ['#ff8b72', '#ffd166', '#36c8c8', '#b79cff', '#74dcc0', '#ff8fb1'];
  const pivots: THREE.Group[] = [];
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * Math.PI * 2;
    const pivot = new THREE.Group();
    pivot.position.set(Math.cos(a) * (R - 0.02), Math.sin(a) * (R - 0.02), 0.28);
    pivot.rotation.z = -a;
    const c = cabinColors[i % cabinColors.length];
    const cb = new GeoBag();
    cb.cyl(0.055, 0.055, 0.44, '#334f86', 0, -0.22, 0, { seg: 6 });
    cb.rbox(1.16, 0.17, 0.92, 0.08, lightenHex(c, 0.25), 0, -0.42, 0);
    cb.rbox(0.98, 0.74, 0.78, 0.22, c, 0, -0.86, 0);
    cb.rbox(0.7, 0.42, 0.08, 0.05, '#fff6e4', 0, -0.84, 0.38);
    cb.rbox(0.56, 0.3, 0.08, 0.04, '#315a83', 0, -0.84, 0.43);
    cb.box(0.055, 0.3, 0.08, '#fff6e4', 0, -0.84, 0.475);
    cb.rbox(0.08, 0.3, 0.42, 0.04, '#315a83', 0.48, -0.84, 0);
    cb.rbox(0.08, 0.3, 0.42, 0.04, '#315a83', -0.48, -0.84, 0);
    cb.rbox(1.04, 0.13, 0.84, 0.06, '#fff4e2', 0, -1.26, 0);
    const cm = cb.build();
    cm.castShadow = true;
    pivot.add(cm);
    wheel.add(pivot);
    pivots.push(pivot);
  }

  const update = (t: number) => {
    const ang = t * 0.24;
    wheel.rotation.z = ang;
    for (const p of pivots) p.rotation.z = -ang;
  };
  return { group, update };
}

// ---------------------------------------------------------------------------
// Cupcake clock tower
// ---------------------------------------------------------------------------

function buildCupcake(def: EntityDef): { group: THREE.Group; extras: THREE.Object3D[] } {
  const group = new THREE.Group();
  const extras: THREE.Object3D[] = [];
  const bag = new GeoBag();
  const pink = def.color;
  const cream = def.color2 ?? '#ffe2b0';
  const teal = def.accent ?? '#4fd1c5';

  // Tiered round cake stand
  bag.cyl(3.1, 3.2, 0.25, '#fff1dd', 0, 0.125, 0, { seg: 36 });
  bag.cyl(2.72, 2.86, 0.25, '#ffd7cf', 0, 0.375, 0, { seg: 36 });
  bag.cyl(2.38, 2.5, 0.26, '#fff1dd', 0, 0.63, 0, { seg: 36 });
  bag.torus(2.95, 0.07, pink, 0, 0.25, 0, { rx: Math.PI / 2, tubular: 44, radial: 8 });
  // little candy bollards around the stand
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2;
    const x = Math.cos(a) * 3.02;
    const z = Math.sin(a) * 3.02;
    bag.cyl(0.08, 0.1, 0.34, '#fff4e2', x, 0.4, z, { seg: 8 });
    bag.sphere(0.15, i % 2 === 0 ? teal : '#ff7fa6', x, 0.66, z, { detail: 1 });
  }

  // Fluted cupcake wrapper
  const wrapBottom = 0.76;
  const wrapH = 4.35;
  const wrapTop = wrapBottom + wrapH;
  bag.cyl(1.86, 2.2, wrapH, pink, 0, wrapBottom + wrapH / 2, 0, { seg: 32 });
  bag.torus(2.17, 0.1, cream, 0, wrapBottom + 0.1, 0, { rx: Math.PI / 2, tubular: 40, radial: 8 });
  bag.torus(1.84, 0.1, lightenHex(pink, 0.25), 0, wrapTop - 0.06, 0, { rx: Math.PI / 2, tubular: 40, radial: 8 });
  const ribCount = 18;
  for (let i = 0; i < ribCount; i++) {
    const a = (i / ribCount) * Math.PI * 2;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    bag.beam(
      [ca * 2.21, wrapBottom + 0.12, sa * 2.21],
      [ca * 1.88, wrapTop - 0.12, sa * 1.88],
      0.115,
      i % 2 === 0 ? teal : lightenHex(pink, 0.32),
      6,
    );
  }

  // Clocks on +Z and +X faces
  const clockTex = clockTexture();
  const clockMat = new THREE.MeshBasicMaterial({ map: clockTex, transparent: true, toneMapped: false });
  const addClock = (x: number, y: number, z: number, face: 'z' | 'x') => {
    bag.cyl(1.1, 1.1, 0.22, '#ffcf5c', face === 'z' ? x : x - 0.04, y, face === 'z' ? z : z, {
      rx: face === 'z' ? Math.PI / 2 : 0,
      rz: face === 'x' ? -Math.PI / 2 : 0,
      seg: 30,
    });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1.86, 1.86), clockMat);
    if (face === 'z') mesh.position.set(x, y, z + 0.125);
    else {
      mesh.rotation.y = Math.PI / 2;
      mesh.position.set(x + 0.125, y, z);
    }
    mesh.renderOrder = 3;
    extras.push(mesh);
    // tiny decorative bolts around the clock frame
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2 + Math.PI / 8;
      const rr = 1.16;
      if (face === 'z') {
        bag.sphere(0.09, lightenHex(pink, 0.3), x + Math.cos(a) * rr, y + Math.sin(a) * rr, z + 0.11, { detail: 0 });
      } else {
        bag.sphere(0.09, lightenHex(pink, 0.3), x + 0.11, y + Math.sin(a) * rr, z + Math.cos(a) * rr, { detail: 0 });
      }
    }
  };
  addClock(0, 2.92, 2.0, 'z');
  addClock(2.0, 2.92, 0, 'x');

  // Frosting tower: stacked soft blobs
  const tiers: Array<[number, number, number, number]> = [
    [2.15, 5.42, 0.58, 0],
    [1.72, 6.12, 0.64, 1],
    [1.32, 6.76, 0.7, 0],
    [0.92, 7.28, 0.8, 1],
  ];
  for (const [r, y, sy, light] of tiers) {
    bag.sphere(r, light ? lightenHex(cream, 0.35) : cream, 0, y, 0, {
      ws: 22,
      hs: 14,
      sy,
    });
  }
  // Frosting drips around the first tier
  for (let i = 0; i < 14; i++) {
    const a = (i / 14) * Math.PI * 2 + 0.2;
    const r = 1.98;
    const y = 4.92 + Math.sin(i * 1.9) * 0.14;
    bag.sphere(0.3 + (i % 3) * 0.04, i % 3 === 0 ? '#ffb1cc' : cream, Math.cos(a) * r, y, Math.sin(a) * r, {
      detail: 1,
      sy: 1.25,
    });
  }
  // Pink drizzle ring between tiers
  for (let i = 0; i < 11; i++) {
    const a = (i / 11) * Math.PI * 2 + 0.4;
    bag.sphere(0.22, '#ff8fb1', Math.cos(a) * 1.52, 5.88, Math.sin(a) * 1.52, { detail: 1, sy: 1.22 });
  }
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    bag.sphere(0.18, '#ff7fa6', Math.cos(a) * 1.12, 6.56, Math.sin(a) * 1.12, { detail: 1, sy: 1.2 });
  }

  // Sprinkles: deterministic scatter over the frosting
  const sprinkleColors = ['#4fd1c5', '#ff7fa6', '#ffe066', '#7cc8ff', '#ff9f6e', '#fffaf0'];
  let seed = 7;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  for (let i = 0; i < 30; i++) {
    const tier = tiers[i % tiers.length];
    const r = tier[0];
    const y = tier[1];
    const sy = tier[2];
    const ang = rand() * Math.PI * 2;
    const el = 0.25 + rand() * 1.05;
    const rr = Math.cos(el) * r * 0.94;
    const py = y + Math.sin(el) * r * sy * 0.94;
    const px = Math.cos(ang) * rr;
    const pz = Math.sin(ang) * rr;
    bag.rbox(0.26, 0.075, 0.09, 0.035, sprinkleColors[i % sprinkleColors.length], px, py, pz, {
      ry: -ang + 0.6,
      rz: (rand() - 0.5) * 1.6,
    });
  }

  // Big cherry + stem + leaf on top
  bag.sphere(0.48, '#ff4d6d', 0, 8.08, 0, { ws: 18, hs: 12 });
  bag.sphere(0.12, '#ffd0d8', 0.2, 8.25, 0.3, { ws: 8, hs: 6 });
  bag.beam([0, 8.48, 0], [0.3, 9.05, 0.04], 0.055, '#6b4a2e', 7);
  bag.sphere(0.27, '#59cc72', 0.52, 9.0, 0.04, { detail: 1, sx: 1.28, sy: 0.45, sz: 0.75, rz: -0.35 });
  bag.sphere(0.2, '#74dca0', 0.16, 9.08, 0.02, { detail: 1, sx: 1.2, sy: 0.45, sz: 0.7, rz: 0.5 });

  const mesh = bag.build();
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  group.add(mesh);
  for (const e of extras) group.add(e);
  return { group, extras };
}

// ---------------------------------------------------------------------------
// Windmill lighthouse
// ---------------------------------------------------------------------------

function buildLighthouse(def: EntityDef): { group: THREE.Group; update: (t: number) => void } {
  const group = new THREE.Group();
  const bag = new GeoBag();
  const coral = def.color;
  const cream = def.color2 ?? '#fff1dd';
  const gold = def.accent ?? '#ffd166';
  const navy = '#334f86';

  // Stone plinth steps
  bag.cyl(2.95, 3.15, 0.36, '#e9dcc6', 0, 0.18, 0, { seg: 32 });
  bag.torus(2.95, 0.09, '#fff4e2', 0, 0.36, 0, { rx: Math.PI / 2, tubular: 44, radial: 8 });
  bag.cyl(2.5, 2.68, 0.32, '#fff2dd', 0, 0.52, 0, { seg: 32 });
  bag.cyl(2.08, 2.2, 0.22, '#ffe3ba', 0, 0.79, 0, { seg: 32 });
  // striped warning ring stones
  for (let i = 0; i < 14; i++) {
    const a = (i / 14) * Math.PI * 2;
    bag.sphere(0.16, i % 2 === 0 ? coral : '#fff4e2', Math.cos(a) * 3.05, 0.38, Math.sin(a) * 3.05, { detail: 1 });
  }

  // Tapered striped tower (6 bands)
  const towerBot = 0.9;
  const towerTop = 6.65;
  const towerH = towerTop - towerBot;
  const rBottom = 1.95;
  const rTop = 1.2;
  const bands = 6;
  const radiusAt = (y: number) => rBottom + (rTop - rBottom) * ((y - towerBot) / towerH);
  for (let i = 0; i < bands; i++) {
    const y0 = towerBot + (towerH / bands) * i;
    const y1 = y0 + towerH / bands;
    bag.cyl(radiusAt(y1), radiusAt(y0), y1 - y0, i % 2 === 0 ? cream : coral, 0, (y0 + y1) / 2, 0, { seg: 28 });
    bag.torus(radiusAt(y1) + 0.01, 0.055, navy, 0, y1, 0, { rx: Math.PI / 2, tubular: 36, radial: 6 });
  }
  // Tower porthole windows on +Z and +X
  const windowYs = [2.2, 3.65, 5.1];
  windowYs.forEach((y, i) => {
    const r = radiusAt(y) + 0.02;
    if (i % 2 === 0) {
      bag.cyl(0.23, 0.23, 0.1, '#31547d', 0, y, r, { rx: Math.PI / 2, seg: 16 });
      bag.torus(0.27, 0.075, '#fff4e0', 0, y, r + 0.06, { tubular: 20, radial: 6 });
      bag.box(0.055, 0.46, 0.06, '#fff4e0', 0, y, r + 0.065);
    } else {
      bag.cyl(0.23, 0.23, 0.1, '#31547d', r, y, 0, { rz: -Math.PI / 2, seg: 16 });
      bag.torus(0.27, 0.075, '#fff4e0', r + 0.06, y, 0, { ry: Math.PI / 2, tubular: 20, radial: 6 });
      bag.box(0.06, 0.46, 0.055, '#fff4e0', r + 0.065, y, 0);
    }
  });
  // Little arched door on +Z near the base
  bag.rbox(0.95, 1.45, 0.14, 0.2, '#fff4e2', 0, 1.25, 1.76 - 0.16);
  bag.rbox(0.72, 1.25, 0.16, 0.16, '#2f5a86', 0, 1.22, 1.7);
  bag.sphere(0.065, gold, 0.23, 1.18, 1.8, { detail: 0 });

  // Gallery deck + railing
  bag.cyl(1.86, 1.86, 0.24, navy, 0, 6.78, 0, { seg: 28 });
  bag.torus(1.84, 0.1, gold, 0, 6.9, 0, { rx: Math.PI / 2, tubular: 40, radial: 8 });
  bag.torus(1.74, 0.075, navy, 0, 7.38, 0, { rx: Math.PI / 2, tubular: 44, radial: 8 });
  bag.torus(1.74, 0.045, navy, 0, 7.12, 0, { rx: Math.PI / 2, tubular: 44, radial: 6 });
  for (let i = 0; i < 14; i++) {
    const a = (i / 14) * Math.PI * 2;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    bag.beam([ca * 1.74, 6.88, sa * 1.74], [ca * 1.74, 7.38, sa * 1.74], 0.045, navy, 6);
  }

  // Lantern room steel frame + base
  bag.cyl(1.05, 1.05, 0.18, navy, 0, 6.98, 0, { seg: 24 });
  bag.torus(1.0, 0.085, navy, 0, 8.06, 0, { rx: Math.PI / 2, tubular: 36, radial: 8 });
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    bag.beam(
      [Math.cos(a) * 0.98, 7.0, Math.sin(a) * 0.98],
      [Math.cos(a) * 0.98, 8.06, Math.sin(a) * 0.98],
      0.055,
      navy,
      6,
    );
  }
  // Roof cone + finial
  bag.cyl(1.35, 1.35, 0.16, coral, 0, 8.12, 0, { seg: 24 });
  bag.cone(1.36, 1.62, coral, 0, 8.98, 0, { seg: 24 });
  bag.torus(1.35, 0.085, gold, 0, 8.2, 0, { rx: Math.PI / 2, tubular: 36, radial: 8 });
  bag.cyl(0.06, 0.1, 0.6, gold, 0, 10.05, 0, { seg: 8 });
  bag.sphere(0.23, gold, 0, 10.38, 0, { detail: 1 });
  // Wind vane arrow
  bag.box(0.62, 0.07, 0.07, gold, 0.04, 10.16, 0.18);
  bag.cone(0.13, 0.26, gold, 0.48, 10.16, 0.18, { rz: -Math.PI / 2, seg: 4 });

  // Windmill axle mounted on the camera-facing side
  bag.cyl(0.17, 0.17, 0.95, navy, 0, 4.85, 1.12, { rx: Math.PI / 2, seg: 14 });
  bag.sphere(0.26, gold, 0, 4.85, 1.62, { detail: 1 });

  const bodyMesh = bag.build();
  bodyMesh.castShadow = true;
  bodyMesh.receiveShadow = true;
  group.add(bodyMesh);

  // Emissive lantern glass (extra mesh so it really glows)
  const lanternMat = new THREE.MeshStandardMaterial({
    color: '#ffe680',
    emissive: '#ffb41f',
    emissiveIntensity: 0.95,
    roughness: 0.3,
    metalness: 0.05,
  });
  const lantern = new THREE.Mesh(new THREE.CylinderGeometry(0.82, 0.86, 1.0, 24, 1), lanternMat);
  lantern.position.set(0, 7.52, 0);
  group.add(lantern);

  // Rotating windmill sails
  const sails = new THREE.Group();
  sails.position.set(0, 4.85, 1.78);
  group.add(sails);
  const sb = new GeoBag();
  sb.sphere(0.36, gold, 0, 0, 0, { detail: 1 });
  sb.cyl(0.18, 0.18, 0.2, '#ff8b72', 0, 0, 0.16, { rx: Math.PI / 2, seg: 12 });
  for (let i = 0; i < 4; i++) {
    const a = (i * Math.PI) / 2 + 0.25;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    const rot = (x: number, y: number): [number, number] => [x * ca - y * sa, x * sa + y * ca];
    const put = (lx: number, ly: number) => {
      const [px, py] = rot(lx, ly);
      return [px, py] as [number, number];
    };
    // spar
    let [px, py] = put(1.55, 0);
    sb.box(2.75, 0.13, 0.14, navy, px, py, 0, { rz: a });
    // sail cloth
    [px, py] = put(1.82, 0.04);
    sb.rbox(2.05, 0.78, 0.09, 0.08, i % 2 === 0 ? '#fff4e0' : '#ffe7b0', px, py, 0.02, { rz: a });
    // coral stripe on each sail
    [px, py] = put(1.82, 0.25);
    sb.box(2.05, 0.16, 0.11, i % 2 === 0 ? coral : gold, px, py, 0.02, { rz: a });
    // lattice bars
    for (const bx of [1.05, 2.55]) {
      [px, py] = put(bx, 0.04);
      sb.box(0.1, 0.86, 0.12, navy, px, py, 0.02, { rz: a });
    }
    [px, py] = put(2.86, 0.04);
    sb.sphere(0.12, gold, px, py, 0.02, { detail: 0 });
  }
  const sailMesh = sb.build();
  sailMesh.castShadow = true;
  sails.add(sailMesh);

  // Sweeping searchlight beams
  const beamGroup = new THREE.Group();
  beamGroup.position.set(0, 7.52, 0);
  group.add(beamGroup);
  const beamMat = new THREE.MeshBasicMaterial({
    color: 0xfff2a8,
    transparent: true,
    opacity: 0.045,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
  for (const dir of [0, Math.PI]) {
    const b = new THREE.Mesh(new THREE.CylinderGeometry(1.9, 0.05, 9.5, 16, 1, true), beamMat);
    b.geometry.rotateZ(-Math.PI / 2);
    b.geometry.translate(4.75, 0, 0);
    b.rotation.y = dir;
    b.renderOrder = 4;
    beamGroup.add(b);
  }

  const update = (t: number) => {
    sails.rotation.z = t * 0.55;
    beamGroup.rotation.y = t * 0.42;
    lanternMat.emissiveIntensity = 0.82 + Math.sin(t * 3.2) * 0.22;
  };
  return { group, update };
}

// ---------------------------------------------------------------------------
// Export factory
// ---------------------------------------------------------------------------

export function createLandmarkView(def: EntityDef): EntityView {
  let group: THREE.Group;
  let update: (t: number) => void = () => {};
  let topY = 10;
  let targetY = 12;
  if (def.variant === 'landmark_ferris') {
    const built = buildFerris(def);
    group = built.group;
    update = built.update;
    topY = 10.4;
    targetY = 12.6;
  } else if (def.variant === 'landmark_cupcake') {
    const built = buildCupcake(def);
    group = built.group;
    topY = 9.2;
    targetY = 11.4;
  } else {
    const built = buildLighthouse(def);
    group = built.group;
    update = built.update;
    topY = 10.5;
    targetY = 12.7;
  }
  group.name = `entity:${def.id}`;
  // Local occlusion fade reuses the buildings' ghost pass: hide solid vertex-colour
  // meshes + non-vertex extras and show GHOST_MAT clones in the same animated parents.
  // Overlay label/target are added afterwards and stay readable while faded.
  const solidMeshes: THREE.Mesh[] = [];
  const extraMeshes: THREE.Mesh[] = [];
  group.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    if (mesh.material === VERTEX_MAT) solidMeshes.push(mesh);
    else extraMeshes.push(mesh);
  });
  const ghostMeshes: THREE.Mesh[] = [];
  for (const solid of solidMeshes) {
    const ghost = new THREE.Mesh(solid.geometry, GHOST_MAT);
    ghost.position.copy(solid.position);
    ghost.quaternion.copy(solid.quaternion);
    ghost.scale.copy(solid.scale);
    ghost.visible = false;
    solid.parent?.add(ghost);
    ghostMeshes.push(ghost);
  }
  const view: EntityView = {
    def,
    group,
    occluder: true,
    occluded: false,
    setOccluded(v: boolean) {
      if (view.occluded === v) return;
      view.occluded = v;
      for (const m of solidMeshes) m.visible = !v;
      for (const m of extraMeshes) m.visible = !v;
      for (const m of ghostMeshes) m.visible = v;
    },
  };
  const overlay: LandmarkOverlay = addLandmarkOverlay(view, def, topY, targetY);
  let targetActive = false;
  const prevSet = view.setTargetVisible!;
  view.setTargetVisible = (v: boolean) => {
    targetActive = v;
    prevSet(v);
  };
  view.update = (t: number, dt: number) => {
    update(t);
    updateLandmarkOverlay(overlay, targetActive, t);
    void dt;
  };
  return view;
}
