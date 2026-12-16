import * as THREE from 'three';
import type { EntityDef, EntityState, SimState } from '../sim/types';
import { GeoBag, makeSprite, VERTEX_MAT } from './geom';
import { signTexture } from './textures';
import { buildDistrictProp } from './districtProps';
import { isSmallDecorVariant } from '../sim/smallProps';
import {
  SIGN_BG,
  SIGN_BORDER,
  SIGN_FG,
  indexOfId,
  lighten,
  signPlane,
  type EntityView,
} from './viewKit';

function baseView(def: EntityDef, group: THREE.Group): EntityView {
  group.name = `entity:${def.id}`;
  return {
    def,
    group,
    occluder: false,
    occluded: false,
    setOccluded() {},
  };
}

// ---------------------------------------------------------------------------
// Trees
// ---------------------------------------------------------------------------

export function createTreeView(def: EntityDef): EntityView {
  const group = new THREE.Group();
  const bag = new GeoBag();
  const c1 = def.color;
  const c2 = def.color2 ?? lighten(c1, 0.25);
  const bark = '#97613c';
  const barkLight = '#bd7e4f';

  if (def.variant === 'tree_palm') {
    // Curved segmented trunk
    const p0: [number, number, number] = [0, 0, 0];
    const p1: [number, number, number] = [0.14, 1.0, 0.04];
    const p2: [number, number, number] = [0.34, 2.05, 0.1];
    const p3: [number, number, number] = [0.42, 3.0, 0.14];
    bag.beam(p0, p1, 0.2, bark, 10);
    bag.beam(p1, p2, 0.17, barkLight, 10);
    bag.beam(p2, p3, 0.14, bark, 10);
    bag.cyl(0.32, 0.42, 0.22, '#d8a56a', 0, 0.11, 0, { seg: 12 });
    bag.sphere(0.27, barkLight, 0.35, 2.08, 0.1, { detail: 1 });
    const leafGeo = new THREE.ConeGeometry(0.34, 2.0, 4, 1);
    leafGeo.rotateZ(-Math.PI / 2);
    leafGeo.translate(1.0, 0, 0);
    const angles = [0.2, 1.1, 2.0, 2.9, 3.8, 4.7, 5.6];
    angles.forEach((a, i) => {
      bag.add(leafGeo.clone(), i % 2 === 0 ? c1 : lighten(c1, 0.2), 0.42, 3.02 - (i % 2) * 0.08, 0.14, {
        ry: -a,
        sy: 0.3,
        sz: 0.85,
        rx: i % 2 === 0 ? 0.16 : -0.08,
      });
    });
    leafGeo.dispose();
    // coconuts
    for (const [cx, cz] of [[0.0, 0.28], [0.32, -0.05], [-0.15, -0.24]] as Array<[number, number]>) {
      bag.sphere(0.17, c2, 0.42 + cx, 2.92, 0.14 + cz, { detail: 1 });
    }
    bag.cone(0.16, 0.34, c1, 0.42, 3.2, 0.14, { seg: 6 });
  } else {
    bag.cyl(0.3, 0.42, 0.2, barkLight, 0, 0.1, 0, { seg: 10 });
    bag.cyl(0.13, 0.2, 1.45, bark, 0, 0.82, 0, { seg: 10 });

    if (def.variant === 'tree_cone') {
      bag.cone(1.02, 1.35, lighten(c1, 0.08), 0, 1.72, 0, { seg: 8 });
      bag.cone(0.78, 1.15, c1, 0, 2.42, 0, { seg: 8 });
      bag.cone(0.52, 0.95, c2, 0, 3.04, 0, { seg: 8 });
      bag.sphere(0.1, '#ffe066', 0, 3.55, 0, { detail: 0 });
    } else {
      const tint = def.variant === 'tree_blossom' ? c1 : c1;
      bag.sphere(0.92, tint, 0, 2.12, 0, { detail: 1, sy: 0.9 });
      bag.sphere(0.64, c2, 0.48, 1.82, 0.22, { detail: 1 });
      bag.sphere(0.6, c2, -0.44, 1.9, -0.16, { detail: 1 });
      bag.sphere(0.52, tint, 0.04, 2.7, -0.08, { detail: 1 });
      bag.sphere(0.46, tint, 0.08, 1.8, 0.58, { detail: 1 });
      // little blossoms / fruits
      const dots = def.variant === 'tree_blossom'
        ? ['#fff7fb', '#ffe066', '#ffd0e2']
        : ['#ff8fb1', '#ffe066', '#fff3c4'];
      for (let i = 0; i < 6; i++) {
        const a = i * 1.7 + 0.4;
        const r = 0.62 + (i % 2) * 0.22;
        bag.sphere(0.085, dots[i % dots.length], Math.cos(a) * r, 1.85 + (i % 3) * 0.35, Math.sin(a) * r + 0.25, {
          detail: 0,
        });
      }
    }
  }
  const mesh = bag.build();
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  group.add(mesh);
  return baseView(def, group);
}

// ---------------------------------------------------------------------------
// Street furniture / props
// ---------------------------------------------------------------------------

function buildLamp(bag: GeoBag, def: EntityDef): void {
  const metal = def.color;
  bag.cyl(0.2, 0.3, 0.18, darkMetal(metal), 0, 0.09, 0, { seg: 12 });
  bag.cyl(0.11, 0.16, 0.32, lighten(metal, 0.15), 0, 0.34, 0, { seg: 12 });
  bag.cyl(0.055, 0.085, 3.1, metal, 0, 1.9, 0, { seg: 10 });
  bag.torus(0.1, 0.035, '#ffe58a', 0, 1.85, 0, { rx: Math.PI / 2, tubular: 16, radial: 6 });
  bag.torus(0.082, 0.03, '#ffe58a', 0, 3.25, 0, { rx: Math.PI / 2, tubular: 16, radial: 6 });
  // curved bracket + lantern
  bag.beam([0, 3.35, 0], [0, 3.62, 0.28], 0.045, metal, 8);
  bag.beam([0, 3.62, 0.28], [0, 3.72, 0.62], 0.045, metal, 8);
  bag.cyl(0.09, 0.14, 0.12, metal, 0, 3.64, 0.62, { seg: 10 });
  bag.sphere(0.23, def.color2 ?? '#ffe58a', 0, 3.42, 0.62, { detail: 1 });
  bag.cone(0.19, 0.18, metal, 0, 3.78, 0.62, { seg: 10 });
  bag.cyl(0.045, 0.045, 0.14, '#fff3b0', 0, 3.24, 0.62, { seg: 8 });
}

function darkMetal(hex: string): string {
  const c = new THREE.Color(hex);
  c.lerp(new THREE.Color('#141b34'), 0.25);
  return `#${c.getHexString()}`;
}

function buildBench(bag: GeoBag, def: EntityDef): void {
  const wood = def.color;
  const metal = '#3a4e73';
  // seat slats
  for (let i = 0; i < 3; i++) {
    bag.rbox(1.0, 0.07, 0.14, 0.03, wood, 0, 0.46, -0.14 + i * 0.17);
  }
  // back slats
  for (let i = 0; i < 2; i++) {
    bag.rbox(1.0, 0.13, 0.065, 0.03, i === 0 ? def.color2 ?? wood : wood, 0, 0.72 + i * 0.19, -0.27, {
      rx: -0.12,
    });
  }
  // frame legs & armrests
  for (const x of [-0.4, 0.4]) {
    bag.rbox(0.08, 0.46, 0.5, 0.03, metal, x, 0.23, 0);
    bag.rbox(0.08, 0.55, 0.075, 0.03, metal, x, 0.74, -0.26, { rx: -0.12 });
    bag.rbox(0.09, 0.06, 0.52, 0.03, metal, x, 0.64, 0.0);
  }
  bag.rbox(0.9, 0.07, 0.07, 0.03, metal, 0, 0.25, 0.2);
}

function buildTrash(bag: GeoBag, def: EntityDef): void {
  const body = def.color;
  bag.cyl(0.27, 0.32, 0.7, body, 0, 0.38, 0, { seg: 16 });
  bag.cyl(0.31, 0.31, 0.1, def.color2 ?? '#fff1d6', 0, 0.74, 0, { seg: 16 });
  bag.torus(0.29, 0.035, def.color2 ?? '#fff1d6', 0, 0.58, 0, { rx: Math.PI / 2, tubular: 20, radial: 6 });
  bag.torus(0.29, 0.035, def.color2 ?? '#fff1d6', 0, 0.16, 0, { rx: Math.PI / 2, tubular: 20, radial: 6 });
  bag.box(0.28, 0.11, 0.08, '#26304f', 0, 0.79, 0.25);
  bag.cyl(0.31, 0.34, 0.08, '#2c3c5e', 0, 0.04, 0, { seg: 16 });
}

function buildHydrant(bag: GeoBag, def: EntityDef): void {
  const red = def.color;
  const gold = def.color2 ?? '#ffd166';
  bag.cyl(0.24, 0.28, 0.1, '#a83a3a', 0, 0.05, 0, { seg: 14 });
  bag.cyl(0.16, 0.19, 0.55, red, 0, 0.36, 0, { seg: 14 });
  bag.sphere(0.19, red, 0, 0.66, 0, { detail: 1, sy: 0.85 });
  bag.torus(0.18, 0.035, gold, 0, 0.56, 0, { rx: Math.PI / 2, tubular: 18, radial: 6 });
  bag.cyl(0.08, 0.1, 0.14, gold, 0, 0.85, 0, { seg: 10 });
  bag.cyl(0.1, 0.1, 0.16, gold, 0.22, 0.46, 0, { rz: Math.PI / 2, seg: 10 });
  bag.cyl(0.1, 0.1, 0.16, gold, -0.22, 0.46, 0, { rz: Math.PI / 2, seg: 10 });
  bag.cyl(0.11, 0.11, 0.13, gold, 0, 0.44, 0.21, { rx: Math.PI / 2, seg: 10 });
}

function buildPlanter(bag: GeoBag, def: EntityDef): void {
  const pot = def.color;
  const leaf = def.color2 ?? '#59cc72';
  bag.cyl(0.36, 0.45, 0.16, darkenHex(pot, 0.12), 0, 0.08, 0, { seg: 16 });
  bag.cyl(0.35, 0.42, 0.42, pot, 0, 0.36, 0, { seg: 16 });
  bag.cyl(0.38, 0.38, 0.1, lighten(pot, 0.3), 0, 0.58, 0, { seg: 16 });
  bag.cyl(0.31, 0.31, 0.05, '#6b4530', 0, 0.62, 0, { seg: 16 });
  bag.sphere(0.34, leaf, 0, 0.86, 0, { detail: 1 });
  bag.sphere(0.25, lighten(leaf, 0.16), 0.22, 0.8, 0.16, { detail: 1 });
  bag.sphere(0.24, leaf, -0.22, 0.82, -0.1, { detail: 1 });
  const flowers = ['#ff8fb1', '#ffe066', '#fff7ec', '#ff9f6e'];
  for (let i = 0; i < 5; i++) {
    const a = i * 1.37 + 0.3;
    bag.sphere(0.075, flowers[i % flowers.length], Math.cos(a) * 0.27, 1.03 + (i % 2) * 0.08, Math.sin(a) * 0.27, {
      detail: 0,
    });
  }
}

function buildPlanterLong(bag: GeoBag, def: EntityDef): void {
  const len = def.w ?? 1.78;
  const thick = def.d ?? 0.84;
  const yOff = def.baseY ?? 0;
  const baseTop = 0.015 + 0.42;
  bag.rbox(len, 0.42, thick, 0.12, '#f3d9b8', 0, 0.015 + 0.21 - yOff, 0);
  bag.box(len * 0.84, 0.05, thick * 0.84, '#b97e52', 0, baseTop + 0.01 - yOff, 0);
  const n = Math.max(2, Math.round(len / 0.58));
  const flowerCols = ['#ff8fb1', '#ffe066', '#fff7ec', '#b79cff'];
  for (let i = 0; i < n; i++) {
    const t = (i + 0.5) / n - 0.5;
    const px = t * len;
    bag.sphere(0.25 + (i % 2) * 0.03, i % 2 === 0 ? '#4fc76a' : '#36bf93', px, baseTop + 0.14 - yOff, 0, { detail: 1, sy: 0.82 });
    bag.sphere(0.075, flowerCols[i % flowerCols.length], px + 0.14, baseTop + 0.3 - yOff, -0.08, { detail: 0, sy: 0.75 });
    bag.sphere(0.07, flowerCols[(i + 2) % flowerCols.length], px - 0.13, baseTop + 0.28 - yOff, 0.1, { detail: 0, sy: 0.75 });
  }
}

function darkenHex(hex: string, amount: number): string {
  const c = new THREE.Color(hex);
  c.lerp(new THREE.Color('#2a1b2e'), amount);
  return `#${c.getHexString()}`;
}

function buildCone(bag: GeoBag, def: EntityDef): void {
  const orange = def.color;
  const white = def.color2 ?? '#fff6e5';
  bag.rbox(0.44, 0.08, 0.44, 0.035, orange, 0, 0.04, 0);
  bag.cone(0.2, 0.68, orange, 0, 0.42, 0, { seg: 12 });
  bag.cyl(0.14, 0.16, 0.13, white, 0, 0.46, 0, { seg: 12 });
  bag.cyl(0.08, 0.09, 0.08, white, 0, 0.61, 0, { seg: 12 });
}

function buildCart(bag: GeoBag, def: EntityDef, extras: THREE.Object3D[]): void {
  const body = def.color;
  const roof = def.color2 ?? '#ffe6a8';
  // chassis + wheels
  bag.rbox(1.55, 0.72, 0.95, 0.16, body, 0, 0.86, 0);
  bag.rbox(1.66, 0.12, 1.04, 0.05, '#fff1d8', 0, 1.27, 0);
  for (const x of [-0.52, 0.52]) {
    for (const z of [-0.45, 0.45]) {
      bag.cyl(0.27, 0.27, 0.15, '#2c3654', x, 0.28, z, { rx: Math.PI / 2, seg: 16 });
      bag.cyl(0.12, 0.12, 0.17, '#ffe08a', x, 0.28, z, { rx: Math.PI / 2, seg: 12 });
    }
  }
  // striped front panel
  for (let i = 0; i < 5; i++) {
    bag.box(0.24, 0.5, 0.05, i % 2 === 0 ? '#fff4df' : roof, -0.56 + i * 0.28, 0.86, 0.5);
  }
  // corner posts
  for (const x of [-0.72, 0.72]) {
    for (const z of [-0.42, 0.42]) {
      bag.cyl(0.045, 0.045, 0.95, '#fff1d8', x, 1.76, z, { seg: 8 });
    }
  }
  // counter goodies
  bag.cyl(0.2, 0.16, 0.16, '#ffe08a', -0.48, 1.43, 0.1, { seg: 14 });
  bag.sphere(0.17, '#ff8fb1', -0.48, 1.55, 0.1, { detail: 1 });
  bag.cyl(0.15, 0.15, 0.32, '#36c8c8', 0.46, 1.49, -0.08, { seg: 12 });
  bag.sphere(0.18, '#fff6e4', 0.46, 1.72, -0.08, { detail: 1 });
  // canopy stripes
  for (let i = 0; i < 6; i++) {
    const px = -0.95 + (1.9 / 6) * (i + 0.5);
    bag.rbox(1.9 / 6 - 0.01, 0.15, 1.22, 0.05, i % 2 === 0 ? roof : '#fff6e8', px, 2.26, 0);
  }
  // scalloped valance
  for (let i = 0; i < 7; i++) {
    const px = -0.82 + (1.64 / 6) * i;
    bag.sphere(0.14, i % 2 === 0 ? roof : '#fff6e8', px, 2.12, 0.63, { detail: 0, sy: 0.7, sz: 0.45 });
  }
  // sign backing + front sign
  bag.rbox(1.45, 0.56, 0.08, 0.06, '#fff6e4', 0, 1.78, 0.5);
  const tex = signTexture(def.label ?? '小吃', SIGN_BG, SIGN_FG, '#fff3d4');
  const sign = signPlane(def.label ?? '', SIGN_BG, SIGN_FG, '#fff3d4', 1.32, tex);
  sign.position.set(0, 1.78, 0.552);
  extras.push(sign);
}

function buildUmbrella(bag: GeoBag, def: EntityDef): void {
  const c1 = def.color;
  const c2 = def.color2 ?? '#fff1c1';
  bag.cyl(0.055, 0.065, 2.15, '#fff1dc', 0, 1.08, 0, { seg: 8 });
  bag.sphere(0.11, c2, 0, 2.2, 0, { detail: 1 });
  // canopy: 8 panels alternating colours
  const panels = 8;
  const r = 1.22;
  const h = 0.52;
  for (let i = 0; i < panels; i++) {
    const a0 = (i / panels) * Math.PI * 2;
    const a1 = ((i + 1) / panels) * Math.PI * 2;
    const geo = new THREE.BufferGeometry();
    const pos = new Float32Array([
      0, 2.3, 0,
      Math.cos(a0) * r, 1.84, Math.sin(a0) * r,
      Math.cos(a1) * r, 1.84, Math.sin(a1) * r,
    ]);
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.computeVertexNormals();
    bag.add(geo, i % 2 === 0 ? c1 : '#fff6e8', 0, 0, 0);
  }
  bag.torus(r - 0.02, 0.045, c2, 0, 1.84, 0, { rx: Math.PI / 2, tubular: 36, radial: 6 });
  void h;
}

// Umbrella towel & cooler: separate swallowable props using the exact old
// offsets/rotations (mapgen derives their world centres from the umbrella).
function buildBeachTowel(bag: GeoBag, def: EntityDef): void {
  const main = def.color;
  const stripe = def.color2 ?? '#ff7a6e';
  bag.rbox(0.9, 0.055, 1.65, 0.02, main, 0, 0.04, 0);
  const sin = Math.sin(0.3);
  const cos = Math.cos(0.3);
  // Old stripe centres sat at umbrella-local (0.72, 0.28 + 0.54) and (0.72, 0.28 - 0.06),
  // each rotated +0.3; convert those deltas into this prop's rotated local frame.
  bag.rbox(0.9, 0.06, 0.22, 0.02, stripe, -0.54 * sin, 0.065, 0.54 * cos);
  bag.rbox(0.9, 0.06, 0.22, 0.02, stripe, 0.06 * sin, 0.065, -0.06 * cos);
}

function buildBeachCooler(bag: GeoBag, def: EntityDef): void {
  bag.rbox(0.42, 0.32, 0.32, 0.08, def.color, 0, 0.22, 0);
  bag.rbox(0.44, 0.08, 0.34, 0.04, def.color2 ?? '#fff6e8', 0, 0.4, 0);
}

function buildBoardwalkPost(bag: GeoBag, def: EntityDef): void {
  const yOff = def.baseY ?? 0;
  // Original static mesh was placed on boardwalk top y=0.13.
  bag.cyl(0.11, 0.13, 0.55, def.color, 0, 0.4 - yOff, 0, { seg: 8 });
  bag.sphere(0.17, def.color2 ?? '#ffe066', 0, 0.72 - yOff, 0, { detail: 1 });
}

function buildPierBollard(bag: GeoBag, def: EntityDef): void {
  bag.cyl(0.17, 0.21, 0.55, def.color, 0, 0.27, 0, { seg: 10 });
  bag.sphere(0.2, def.color, 0, 0.56, 0, { detail: 1 });
  bag.torus(0.2, 0.055, def.color2 ?? '#ffd166', 0, 0.43, 0, { rx: Math.PI / 2, tubular: 16, radial: 6 });
}

function buildPierPost(bag: GeoBag, def: EntityDef): void {
  bag.cyl(0.3, 0.36, 0.62, def.color, 0, 0.31, 0, { seg: 12 });
  bag.sphere(0.28, def.color2 ?? '#ff8b72', 0, 0.72, 0, { detail: 1 });
}

function buildBeachShell(bag: GeoBag, def: EntityDef): void {
  bag.sphere(0.07, def.color, 0, 0.075, 0, { detail: 0 });
}

function buildGrassTuft(bag: GeoBag, def: EntityDef): void {
  for (let k = -1; k <= 1; k++) {
    bag.cone(0.08, 0.42, def.color, k * 0.12, 0.195, (k % 2) * 0.06, { rz: k * 0.24, seg: 5 });
  }
}

function buildStarfish(bag: GeoBag, def: EntityDef): void {
  bag.cyl(0.22, 0.24, 0.06, def.color, 0, 0.035, 0, { seg: 10 });
  bag.sphere(0.1, def.color2 ?? '#ffb38f', 0, 0.075, 0, { detail: 0 });
}

function buildParkFlower(bag: GeoBag, def: EntityDef): void {
  bag.sphere(0.11, def.color, 0, 0.115, 0, { detail: 0 });
  bag.sphere(0.08, def.accent ?? '#4fbf77', 0.14, 0.065, 0.08, { detail: 0 });
}

function buildGrassDaisy(bag: GeoBag, def: EntityDef): void {
  bag.sphere(0.07, def.color, 0, 0.045, 0, { detail: 0 });
}

function buildCandyStone(bag: GeoBag, def: EntityDef): void {
  bag.sphere(0.15, def.color, 0, 0.075, 0, { detail: 1, sy: 0.75 });
}

function buildSandcastle(bag: GeoBag, def: EntityDef): void {
  const sand = def.color;
  const light = def.color2 ?? '#ffe5aa';
  bag.cyl(0.72, 0.82, 0.14, lighten(sand, 0.18), 0, 0.07, 0, { seg: 18 });
  bag.cyl(0.55, 0.68, 0.58, sand, 0, 0.42, 0, { seg: 16 });
  bag.cyl(0.36, 0.42, 0.42, lighten(sand, 0.1), 0, 0.9, 0, { seg: 14 });
  bag.cone(0.44, 0.42, light, 0, 1.32, 0, { seg: 14 });
  // corner towers
  for (const [x, z] of [[-0.52, 0.42], [0.52, 0.42], [-0.52, -0.42], [0.52, -0.42]] as Array<[number, number]>) {
    bag.cyl(0.19, 0.24, 0.72, lighten(sand, 0.06), x, 0.45, z, { seg: 12 });
    bag.cone(0.26, 0.36, light, x, 0.99, z, { seg: 12 });
  }
  // crenellated walls
  for (let i = -2; i <= 2; i++) {
    bag.rbox(0.17, 0.2, 0.16, 0.03, sand, i * 0.24, 0.82, 0.5);
    bag.rbox(0.17, 0.2, 0.16, 0.03, sand, i * 0.24, 0.82, -0.5);
  }
  bag.rbox(1.0, 0.3, 0.14, 0.04, sand, 0, 0.7, 0.5);
  // flag
  bag.cyl(0.025, 0.03, 0.8, '#fff1d8', 0, 1.82, 0, { seg: 6 });
  bag.box(0.38, 0.22, 0.04, '#ff6b81', 0.21, 2.08, 0);
  // shells
  bag.sphere(0.09, '#fff7e8', 0.34, 0.16, 0.68, { detail: 0 });
  bag.sphere(0.08, '#ffb4c6', -0.3, 0.15, 0.7, { detail: 0 });
}

function buildBeachball(bag: GeoBag, def: EntityDef): void {
  const c1 = def.color;
  const c2 = def.color2 ?? '#fff1c1';
  bag.sphere(0.37, c1, 0, 0.4, 0, { detail: 2 });
  bag.torus(0.365, 0.06, c2, 0, 0.4, 0, { tubular: 30, radial: 8 });
  const t2 = bag.torus(0.365, 0.06, '#fff6e8', 0, 0.4, 0, { ry: Math.PI / 2, tubular: 30, radial: 8 });
  void t2;
  bag.torus(0.365, 0.055, c2, 0, 0.4, 0, { ry: Math.PI / 4, tubular: 30, radial: 8 });
  bag.cyl(0.07, 0.07, 0.04, '#fff6e8', 0, 0.78, 0, { seg: 10 });
}

export function createPropView(def: EntityDef): EntityView {
  const group = new THREE.Group();
  const bag = new GeoBag();
  const extras: THREE.Object3D[] = [];
  if (!buildDistrictProp(bag, def)) {
    switch (def.variant) {
      case 'lamp': buildLamp(bag, def); break;
      case 'bench': buildBench(bag, def); break;
      case 'trash': buildTrash(bag, def); break;
      case 'hydrant': buildHydrant(bag, def); break;
      case 'planter': buildPlanter(bag, def); break;
      case 'planter_long': buildPlanterLong(bag, def); break;
      case 'cone': buildCone(bag, def); break;
      case 'cart': buildCart(bag, def, extras); break;
      case 'umbrella': buildUmbrella(bag, def); break;
      case 'beach_towel': buildBeachTowel(bag, def); break;
      case 'beach_cooler': buildBeachCooler(bag, def); break;
      case 'boardwalk_post': buildBoardwalkPost(bag, def); break;
      case 'pier_bollard': buildPierBollard(bag, def); break;
      case 'pier_post': buildPierPost(bag, def); break;
      case 'beach_shell': buildBeachShell(bag, def); break;
      case 'grass_tuft': buildGrassTuft(bag, def); break;
      case 'starfish': buildStarfish(bag, def); break;
      case 'park_flower': buildParkFlower(bag, def); break;
      case 'grass_daisy': buildGrassDaisy(bag, def); break;
      case 'candy_stone': buildCandyStone(bag, def); break;
      case 'sandcastle': buildSandcastle(bag, def); break;
      case 'beachball': buildBeachball(bag, def); break;
      default: bag.box(0.6, 0.6, 0.6, def.color, 0, 0.3, 0);
    }
  }
  const mesh = bag.build();
  mesh.castShadow = !isSmallDecorVariant(def.variant);
  mesh.receiveShadow = true;
  group.add(mesh);
  for (const e of extras) group.add(e);
  return baseView(def, group);
}

// ---------------------------------------------------------------------------
// Pedestrians
// ---------------------------------------------------------------------------

export function createPedView(def: EntityDef): EntityView {
  const group = new THREE.Group();
  const rig = new THREE.Group();
  group.add(rig);
  const idx = indexOfId(def.id);
  const variant = def.variant;
  const shirt = def.color;
  const accent = def.color2 ?? '#fff1c1';
  const skins = ['#ffd8b8', '#f7c59f', '#dfa47a', '#c18763', '#8f5e44'];
  const hairs = ['#3a2a2a', '#6b4226', '#26305a', '#d9a441', '#ff8fb1', '#4a3d6b'];
  const skin = skins[idx % skins.length];
  const hair = hairs[(idx * 3 + 1) % hairs.length];
  const pants = darkenHex(accent, 0.35);

  // ---- legs: one shared geometry, each mesh pivots at its hip -----------------
  const legBag = new GeoBag();
  if (variant === 'ped_b') {
    legBag.cyl(0.065, 0.075, 0.34, skin, 0, -0.19, 0, { seg: 8 });
  } else {
    legBag.rbox(0.18, 0.35, 0.21, 0.07, pants, 0, -0.18, 0);
  }
  legBag.rbox(0.19, 0.12, 0.3, 0.055, '#303b5c', 0, -0.42, 0.045);
  const legMeshForGeo = legBag.build(VERTEX_MAT);
  const legGeo = legMeshForGeo.geometry;
  const legL = new THREE.Mesh(legGeo, VERTEX_MAT);
  const legR = new THREE.Mesh(legGeo, VERTEX_MAT);
  legL.position.set(-0.125, 0.48, 0);
  legR.position.set(0.125, 0.48, 0);
  rig.add(legL, legR);

  // ---- arms: shared geometry, each mesh pivots at its shoulder ----------------
  const armBag = new GeoBag();
  armBag.rbox(0.14, 0.36, 0.16, 0.065, lighten(shirt, 0.17), 0, -0.17, 0);
  armBag.sphere(0.075, skin, 0, -0.375, 0.025, { detail: 1 });
  const armMeshForGeo = armBag.build(VERTEX_MAT);
  const armGeo = armMeshForGeo.geometry;
  const armL = new THREE.Mesh(armGeo, VERTEX_MAT);
  const armR = new THREE.Mesh(armGeo, VERTEX_MAT);

  // ---- upper body pivots at the hips so leaning keeps the legs planted --------
  const upper = new THREE.Group();
  upper.position.set(0, 0.48, 0);
  rig.add(upper);

  const torsoBag = new GeoBag();
  if (variant === 'ped_b') {
    torsoBag.cyl(0.24, 0.4, 0.58, shirt, 0, 0.22, 0, { seg: 12 });
    torsoBag.torus(0.27, 0.05, accent, 0, -0.04, 0, { rx: Math.PI / 2, tubular: 18, radial: 6 });
    torsoBag.sphere(0.1, lighten(shirt, 0.18), -0.24, 0.36, 0, { detail: 1 });
    torsoBag.sphere(0.1, lighten(shirt, 0.18), 0.24, 0.36, 0, { detail: 1 });
  } else {
    torsoBag.rbox(0.5, 0.52, 0.36, 0.16, shirt, 0, 0.23, 0);
    if (variant === 'ped_c') torsoBag.rbox(0.42, 0.48, 0.22, 0.1, accent, 0, 0.25, -0.26);
    torsoBag.torus(0.2, 0.045, lighten(shirt, 0.28), 0, 0.495, 0, { rx: Math.PI / 2, tubular: 18, radial: 6 });
  }
  const torsoMesh = torsoBag.build(VERTEX_MAT);
  torsoMesh.castShadow = true;
  torsoMesh.receiveShadow = false;
  upper.add(torsoMesh);

  const armPivotL = new THREE.Group();
  armPivotL.position.set(-0.31, 0.39, 0);
  armPivotL.add(armL);
  upper.add(armPivotL);
  const armPivotR = new THREE.Group();
  armPivotR.position.set(0.31, 0.39, 0);
  armPivotR.add(armR);
  upper.add(armPivotR);

  // ---- head pivots at the neck so it can whip toward a nearby threat ----------
  const headPivot = new THREE.Group();
  headPivot.position.set(0, 0.52, 0);
  upper.add(headPivot);
  const headBag = new GeoBag();
  headBag.sphere(0.235, hair, 0, 0.24, -0.045, { detail: 2 });
  headBag.sphere(0.225, skin, 0, 0.16, 0.035, { detail: 2 });
  headBag.sphere(0.05, skin, 0.22, 0.15, 0.02, { detail: 1 });
  headBag.sphere(0.05, skin, -0.22, 0.15, 0.02, { detail: 1 });
  headBag.sphere(0.028, '#242a47', -0.08, 0.2, 0.235, { detail: 0 });
  headBag.sphere(0.028, '#242a47', 0.08, 0.2, 0.235, { detail: 0 });
  if (variant === 'ped_c') {
    headBag.cyl(0.25, 0.25, 0.12, accent, 0, 0.37, -0.01, { seg: 14 });
    headBag.rbox(0.32, 0.055, 0.26, 0.05, accent, 0, 0.33, 0.25);
  } else if (variant === 'ped_b') {
    headBag.sphere(0.11, hair, 0, 0.45, -0.1, { detail: 1 });
    headBag.sphere(0.1, accent, -0.22, 0.35, 0.0, { detail: 1 });
    headBag.sphere(0.1, accent, 0.22, 0.35, 0.0, { detail: 1 });
  } else {
    headBag.cyl(0.38, 0.4, 0.05, accent, 0, 0.35, 0.0, { seg: 16 });
    headBag.cyl(0.2, 0.25, 0.18, accent, 0, 0.45, 0.0, { seg: 14 });
  }
  const headMesh = headBag.build(VERTEX_MAT);
  headMesh.receiveShadow = false;
  headPivot.add(headMesh);

  // ---- procedural animation state (purely visual, driven by simulation data) --
  const basePhase = (idx * 2.17) % (Math.PI * 2);
  let phase = basePhase;
  let runBlend = 0;
  let reactBlend = 0;
  let grabBlend = 0;
  let alertBlend = 0;
  let lookYaw = 0;
  let bobY = 0;
  let lean = 0.035;
  let prevMode = 'walk';
  let modeTime = 10;
  let lastSpeed = 0;

  const resetVisual = (): void => {
    phase = basePhase;
    runBlend = 0;
    reactBlend = 0;
    grabBlend = 0;
    alertBlend = 0;
    lookYaw = 0;
    bobY = 0;
    lean = 0.035;
    prevMode = 'walk';
    modeTime = 10;
    lastSpeed = 0;
    rig.position.set(0, 0, 0);
    rig.rotation.set(0, 0, 0);
    upper.rotation.set(0, 0, 0);
    headPivot.rotation.set(0, 0, 0);
    legL.rotation.x = 0;
    legR.rotation.x = 0;
    armPivotL.rotation.set(0, 0, 0);
    armPivotR.rotation.set(0, 0, 0);
  };

  const updatePed = (ambientTime: number, dt: number, st?: EntityState, _simState?: SimState): void => {
    if (!st) return;
    const stepDt = dt > 0 ? Math.min(0.05, dt) : 0;
    const mode = st.pedMode ?? 'walk';
    if (mode !== prevMode) {
      prevMode = mode;
      modeTime = 0;
    } else {
      modeTime += stepDt;
    }
    const grabbed = Boolean(st.grabbed);
    const speed = grabbed ? 0 : Math.hypot(st.vx ?? 0, st.vz ?? 0);
    lastSpeed = speed;
    const walkRef = def.speed ?? 1.3;
    const blend = (cur: number, target: number, rate: number): number =>
      cur + (target - cur) * (1 - Math.exp(-rate * stepDt));

    runBlend = blend(runBlend, mode === 'flee' && !grabbed ? 1 : 0, 10);
    reactBlend = blend(reactBlend, mode === 'react' && !grabbed ? 1 : 0, 16);
    grabBlend = blend(grabBlend, grabbed ? 1 : 0, 14);
    const lookTarget =
      mode === 'react' && !grabbed
        ? 1
        : mode === 'flee' && !grabbed && modeTime < 0.5
          ? 0.75 * Math.max(0, 1 - modeTime / 0.5)
          : 0;
    alertBlend = blend(alertBlend, lookTarget, mode === 'react' ? 22 : 10);

    // Cadence: strolling ~1 cycle/s; sprinting ~2.4 cycles/s (clearly faster than a stroll).
    const rate = speed <= 1.8 ? speed * 6.25 : 10.1 + (speed - 1.8) * 4.6;
    if (grabbed) phase += stepDt * (6 + 16 * grabBlend);
    else phase += stepDt * rate;
    if (phase > Math.PI * 2) phase -= Math.PI * 2 * Math.floor(phase / (Math.PI * 2));

    const gait = Math.min(2.7, Math.max(0, speed / walkRef));
    const strideAmp = (0.5 + 0.42 * runBlend) * Math.min(1.25, gait) * (1 - 0.92 * reactBlend);
    const swing = Math.sin(phase);
    let legLx = swing * strideAmp;
    let legRx = -legLx;
    let armLx = -swing * (0.42 + 0.48 * runBlend) * Math.min(1.2, gait) * (1 - 0.55 * reactBlend);
    let armRx = -armLx;
    let armLz = -0.1;
    let armRz = 0.1;

    // Startled: arms fly up, knees straighten, torso rocks back.
    if (reactBlend > 0.001) {
      armLx = armLx * (1 - 0.5 * reactBlend) - 1.68 * reactBlend;
      armRx = armRx * (1 - 0.5 * reactBlend) - 1.56 * reactBlend;
      armLz -= 0.46 * reactBlend;
      armRz += 0.46 * reactBlend;
    }

    // Magnet capture: limbs and coat flail while the pedestrian is dragged off its feet.
    if (grabBlend > 0.001) {
      const flailA = Math.sin(ambientTime * 17 + idx * 1.3);
      const flailB = Math.cos(ambientTime * 14 + idx * 0.7);
      legLx = legLx * (1 - grabBlend) + (flailA * 0.85 + 0.25) * grabBlend;
      legRx = legRx * (1 - grabBlend) + (-flailA * 0.85 - 0.2) * grabBlend;
      armLx = armLx * (1 - grabBlend) + (-2.25 + flailB * 0.65) * grabBlend;
      armRx = armRx * (1 - grabBlend) + (-2.25 - flailB * 0.65) * grabBlend;
      armLz -= 0.65 * grabBlend;
      armRz += 0.65 * grabBlend;
    }

    const stepLift = Math.abs(Math.cos(phase));
    const bobTarget =
      speed > 0.08
        ? (0.028 * Math.min(1.1, gait) * (1 - runBlend * 0.2) + 0.036 * runBlend) * stepLift
        : 0;
    const leanTarget = 0.035 + 0.16 * runBlend * Math.min(1, gait / 2) - 0.11 * reactBlend;
    bobY = blend(bobY, bobTarget, 18);
    lean = blend(lean, leanTarget, 12);

    const sway =
      Math.sin(phase) * 0.034 * (1 - runBlend * 0.45) * (speed > 0.2 ? 1 : 0) +
      Math.sin(ambientTime * 11 + idx) * 0.014 * reactBlend * (1 - grabBlend);

    rig.position.y = bobY - 0.03 * reactBlend + grabBlend * (0.34 + 0.06 * Math.sin(ambientTime * 15 + idx));
    rig.rotation.x = grabBlend * (0.28 + 0.12 * Math.sin(ambientTime * 13 + idx));
    rig.rotation.z = grabBlend * 0.3 * Math.sin(ambientTime * 12 + idx * 0.8);
    upper.rotation.x = lean * (1 - grabBlend);
    upper.rotation.z = sway;

    let targetLook = 0;
    if (alertBlend > 0.01 && st.alertX !== undefined && st.alertZ !== undefined) {
      const yawToAlert = Math.atan2(st.alertX - st.x, st.alertZ - st.z);
      targetLook = Math.max(-1.35, Math.min(1.35, Math.atan2(Math.sin(yawToAlert - st.rotY), Math.cos(yawToAlert - st.rotY))));
    }
    lookYaw = blend(lookYaw, targetLook * alertBlend, 24);
    headPivot.rotation.y =
      lookYaw +
      Math.sin(phase * 2 + idx) * 0.025 * (1 - reactBlend) * (1 - grabBlend) +
      grabBlend * 0.25 * Math.sin(ambientTime * 10 + idx);
    headPivot.rotation.x = 0.03 * runBlend - 0.04 * reactBlend;

    legL.rotation.x = legLx;
    legR.rotation.x = legRx;
    armPivotL.rotation.x = armLx;
    armPivotR.rotation.x = armRx;
    armPivotL.rotation.z = armLz;
    armPivotR.rotation.z = armRz;
  };

  const view = baseView(def, group);
  view.update = updatePed;
  view.resetVisual = resetVisual;
  view.pedDebug = () => ({
    mode: prevMode,
    phase,
    speed: lastSpeed,
    legL: legL.rotation.x,
    legR: legR.rotation.x,
    armL: armPivotL.rotation.x,
    armR: armPivotR.rotation.x,
    headYaw: headPivot.rotation.y,
    rigY: rig.position.y,
    upperLean: upper.rotation.x,
    runBlend,
    reactBlend,
    grabBlend,
  });
  return view;
}

// ---------------------------------------------------------------------------
// Cars
// ---------------------------------------------------------------------------

function addWheels(bag: GeoBag, halfW: number, zs: number[], r = 0.22): void {
  for (const x of [-halfW, halfW]) {
    for (const z of zs) {
      bag.cyl(r, r, 0.17, '#28314c', x, r, z, { rz: Math.PI / 2, seg: 14 });
      bag.cyl(r * 0.48, r * 0.48, 0.19, '#f4ead4', x, r, z, { rz: Math.PI / 2, seg: 10 });
    }
  }
}

function buildCompact(bag: GeoBag, def: EntityDef): void {
  const body = def.color;
  const trim = def.color2 ?? '#fff1c1';
  const glass = '#3a6088';
  bag.rbox(1.08, 0.42, 2.02, 0.2, body, 0, 0.5, 0);
  bag.rbox(1.0, 0.16, 2.06, 0.06, lighten(body, 0.25), 0, 0.35, 0);
  bag.rbox(0.92, 0.46, 1.06, 0.2, body, 0, 0.88, -0.1);
  bag.rbox(0.82, 0.05, 0.98, 0.03, lighten(body, 0.36), 0, 1.12, -0.1);
  // windscreen + rear + side glass
  bag.rbox(0.76, 0.3, 0.08, 0.05, glass, 0, 0.9, 0.44, { rx: -0.32 });
  bag.rbox(0.72, 0.26, 0.08, 0.05, glass, 0, 0.9, -0.65, { rx: 0.34 });
  for (const x of [-0.47, 0.47]) {
    bag.rbox(0.05, 0.26, 0.62, 0.04, glass, x, 0.92, -0.1);
  }
  // bumpers, lights, plate
  bag.rbox(1.04, 0.16, 0.16, 0.07, trim, 0, 0.36, 1.0);
  bag.rbox(1.04, 0.16, 0.16, 0.07, trim, 0, 0.36, -1.0);
  for (const x of [-0.33, 0.33]) {
    bag.sphere(0.09, '#fff3b0', x, 0.56, 1.015, { detail: 1, sz: 0.5 });
    bag.box(0.2, 0.09, 0.03, '#ff6b6b', x, 0.56, -1.02);
  }
  bag.box(0.34, 0.12, 0.03, '#fff6e4', 0, 0.42, 1.08);
  // mirrors
  for (const x of [-0.58, 0.58]) bag.sphere(0.07, body, x, 0.92, 0.32, { detail: 0 });
  // wheels
  addWheels(bag, 0.52, [-0.64, 0.64]);
  // roof stripe / tiny luggage
  bag.rbox(0.5, 0.06, 0.22, 0.03, trim, 0, 1.16, -0.38);
  // shadow underside
  bag.box(0.9, 0.05, 1.7, '#1f2742', 0, 0.24, 0);
}

function buildTaxi(bag: GeoBag, def: EntityDef): void {
  buildCompact(bag, def);
  // checker band + roof light
  bag.rbox(0.42, 0.2, 0.26, 0.07, '#fff7df', 0, 1.25, -0.08);
  bag.box(0.44, 0.05, 0.27, '#2e3a5c', 0, 1.28, -0.08);
  for (const x of [-0.545, 0.545]) {
    for (let i = 0; i < 5; i++) {
      bag.box(0.025, 0.12, 0.2, i % 2 === 0 ? '#2e3a5c' : '#fff7df', x, 0.6, -0.65 + i * 0.3);
    }
  }
}

function buildVan(bag: GeoBag, def: EntityDef): void {
  const body = def.color;
  const trim = def.color2 ?? '#fff1c1';
  const glass = '#365b84';
  bag.rbox(1.2, 0.9, 2.36, 0.22, body, 0, 0.76, 0);
  bag.rbox(1.22, 0.24, 2.38, 0.08, lighten(body, 0.26), 0, 0.42, 0);
  bag.rbox(1.14, 0.26, 1.55, 0.14, body, 0, 1.27, -0.3);
  bag.rbox(1.0, 0.52, 0.08, 0.05, glass, 0, 1.02, 1.08, { rx: -0.2 });
  for (const x of [-0.61, 0.61]) {
    bag.rbox(0.06, 0.36, 0.72, 0.04, glass, x, 1.03, 0.45);
  }
  bag.rbox(1.02, 0.6, 0.08, 0.05, glass, 0, 1.02, -1.15, { rx: 0.12 });
  // roof rack + surfboard
  bag.rbox(0.9, 0.06, 0.08, 0.03, '#3a4e73', 0, 1.45, -0.75);
  bag.rbox(0.9, 0.06, 0.08, 0.03, '#3a4e73', 0, 1.45, 0.2);
  bag.rbox(0.34, 0.1, 2.08, 0.1, trim, 0, 1.53, -0.32);
  bag.rbox(0.34, 0.06, 0.5, 0.08, def.color2 ?? '#fff1c1', 0, 1.59, 0.68);
  // bumpers and lights
  bag.rbox(1.18, 0.18, 0.16, 0.07, trim, 0, 0.38, 1.17);
  bag.rbox(1.18, 0.18, 0.16, 0.07, trim, 0, 0.38, -1.17);
  for (const x of [-0.36, 0.36]) {
    bag.sphere(0.1, '#fff3b0', x, 0.62, 1.175, { detail: 1, sz: 0.5 });
    bag.box(0.2, 0.12, 0.03, '#ff6b6b', x, 0.7, -1.19);
  }
  for (const x of [-0.64, 0.64]) bag.sphere(0.075, body, x, 1.0, 0.86, { detail: 0 });
  addWheels(bag, 0.58, [-0.76, 0.76], 0.25);
  bag.box(1.0, 0.05, 2.0, '#1f2742', 0, 0.26, 0);
}

function buildTruck(bag: GeoBag, def: EntityDef, extras: THREE.Object3D[]): void {
  const body = def.color;
  const cream = def.color2 ?? '#fff1c1';
  const accent = def.accent ?? '#36c8c8';
  const glass = '#365b84';
  bag.rbox(1.34, 1.28, 2.5, 0.26, body, 0, 1.03, -0.15);
  bag.rbox(1.25, 0.78, 0.86, 0.22, lighten(body, 0.3), 0, 0.83, 1.38);
  bag.rbox(1.16, 0.48, 0.08, 0.05, glass, 0, 1.02, 1.78, { rx: -0.18 });
  bag.rbox(1.38, 0.14, 2.56, 0.06, cream, 0, 1.69, -0.15);
  bag.rbox(1.32, 0.26, 2.46, 0.08, cream, 0, 0.46, -0.15);
  // serving hatch on +X side
  bag.rbox(0.08, 0.72, 1.18, 0.05, cream, 0.68, 1.02, -0.3);
  bag.rbox(0.06, 0.54, 0.95, 0.04, '#2f5079', 0.73, 1.02, -0.3);
  bag.rbox(0.28, 0.08, 1.25, 0.04, cream, 0.86, 1.42, -0.3);
  // bottle / cones on counter
  bag.cyl(0.07, 0.07, 0.22, accent, 0.84, 1.55, -0.58, { seg: 8 });
  bag.sphere(0.1, '#ffd166', 0.84, 1.68, -0.58, { detail: 1 });
  // bumpers + lights
  bag.rbox(1.3, 0.16, 0.16, 0.07, cream, 0, 0.4, 1.81);
  bag.rbox(1.36, 0.18, 0.16, 0.07, cream, 0, 0.38, -1.38);
  for (const x of [-0.38, 0.38]) {
    bag.sphere(0.11, '#fff3b0', x, 0.72, 1.81, { detail: 1, sz: 0.5 });
    bag.box(0.2, 0.14, 0.03, '#ff6b6b', x, 0.72, -1.42);
  }
  // giant ice-cream cone on the roof
  bag.cyl(0.3, 0.42, 0.1, '#fff6e8', 0, 1.8, 0.2, { seg: 16 });
  bag.cone(0.3, 0.86, '#e8ab63', 0, 2.25, 0.2, { seg: 14, rx: Math.PI });
  bag.sphere(0.38, '#ff9fc4', 0, 2.72, 0.2, { detail: 2 });
  bag.sphere(0.3, cream, 0, 3.06, 0.2, { detail: 2 });
  bag.sphere(0.13, '#ff5a6e', 0, 3.34, 0.2, { detail: 1 });
  bag.cyl(0.025, 0.03, 0.28, '#5a7d3b', 0, 3.52, 0.2, { seg: 6 });
  // long rainbow stripe along the +X side
  for (let i = 0; i < 6; i++) {
    bag.box(0.04, 0.2, 0.26, i % 2 === 0 ? accent : cream, 0.69, 0.72, -1.05 + i * 0.3);
  }
  addWheels(bag, 0.64, [-0.78, 1.12], 0.27);
  const tex = signTexture(def.label ?? '冰淇淋', SIGN_BG, SIGN_FG, accent);
  const side = signPlane(def.label ?? '', SIGN_BG, SIGN_FG, accent, 1.35, tex);
  side.rotation.y = Math.PI / 2;
  side.position.set(0.7, 1.46, -0.3);
  extras.push(side);
  const front = signPlane(def.label ?? '', SIGN_BG, SIGN_FG, accent, 1.2, tex);
  front.position.set(0, 1.34, 1.82);
  extras.push(front);
}

export function createCarView(def: EntityDef): EntityView {
  const group = new THREE.Group();
  const bag = new GeoBag();
  const extras: THREE.Object3D[] = [];
  if (def.variant === 'taxi' || def.variant === 'parked_taxi') buildTaxi(bag, def);
  else if (def.variant === 'van' || def.variant === 'parked_van') buildVan(bag, def);
  else if (def.variant === 'truck') buildTruck(bag, def, extras);
  else buildCompact(bag, def);
  const mesh = bag.build();
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  group.add(mesh);
  for (const e of extras) group.add(e);
  return baseView(def, group);
}

// ---------------------------------------------------------------------------
// Gold gift crates (gold rush)
// ---------------------------------------------------------------------------

export function createGoldView(def: EntityDef): EntityView {
  const group = new THREE.Group();
  const spin = new THREE.Group();
  group.add(spin);
  const bag = new GeoBag();
  const gold = def.color;
  const orange = def.color2 ?? '#ff7a3d';
  const cream = def.accent ?? '#fff3b0';
  bag.rbox(0.98, 0.96, 0.98, 0.14, gold, 0, 0.64, 0);
  bag.rbox(1.08, 0.2, 1.08, 0.08, lighten(gold, 0.32), 0, 1.17, 0);
  bag.box(1.01, 0.2, 0.24, orange, 0, 0.65, 0);
  bag.box(0.24, 0.2, 1.01, orange, 0, 0.65, 0);
  bag.box(1.1, 0.21, 0.24, orange, 0, 1.17, 0);
  bag.box(0.24, 0.21, 1.1, orange, 0, 1.17, 0);
  // bow loops
  for (const sx of [-1, 1]) {
    bag.torus(0.2, 0.075, orange, sx * 0.24, 1.44, 0, {
      rx: Math.PI / 2,
      ry: 0,
      rz: 0,
      sx: 1.25,
      sy: 0.75,
      tubular: 20,
      radial: 8,
    });
  }
  bag.sphere(0.14, cream, 0, 1.42, 0, { detail: 1 });
  // little stars on sides
  for (const [x, y, z, ry] of [[0.5, 0.86, 0.22, 0], [0.22, 0.86, 0.5, Math.PI / 2]] as Array<[number, number, number, number]>) {
    bag.cone(0.15, 0.15, cream, x, y, z, { rz: Math.PI, ry, seg: 4 });
  }
  const mesh = bag.build();
  mesh.castShadow = true;
  spin.add(mesh);
  const glow = new THREE.Mesh(
    new THREE.CircleGeometry(1.25, 28),
    new THREE.MeshBasicMaterial({
      color: gold,
      transparent: true,
      opacity: 0.3,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      toneMapped: false,
    }),
  );
  glow.rotation.x = -Math.PI / 2;
  glow.position.y = 0.04;
  group.add(glow);
  const star = makeSprite(
    (() => {
      const canvas = document.createElement('canvas');
      canvas.width = 64;
      canvas.height = 64;
      const ctx = canvas.getContext('2d')!;
      ctx.translate(32, 32);
      ctx.fillStyle = '#fff8d6';
      ctx.beginPath();
      for (let i = 0; i < 8; i++) {
        const r = i % 2 === 0 ? 26 : 7;
        const a = (i / 8) * Math.PI * 2;
        if (i === 0) ctx.moveTo(Math.cos(a) * r, Math.sin(a) * r);
        else ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r);
      }
      ctx.closePath();
      ctx.fill();
      const tex = new THREE.CanvasTexture(canvas);
      tex.colorSpace = THREE.SRGBColorSpace;
      return tex;
    })(),
    0.65,
    0.65,
    false,
  );
  star.position.set(0.6, 2.1, 0);
  spin.add(star);

  const view = baseView(def, group);
  const baseY = 0;
  void baseY;
  view.update = (t: number) => {
    spin.rotation.y = t * 1.15 + def.x;
    spin.position.y = Math.sin(t * 2.4 + def.z) * 0.08;
    star.position.y = 2.15 + Math.sin(t * 3.4) * 0.12;
    star.material.rotation = t * 0.8;
    (glow.material as THREE.MeshBasicMaterial).opacity = 0.22 + 0.12 * (0.5 + 0.5 * Math.sin(t * 3.2));
  };
  return view;
}

// ---------------------------------------------------------------------------
// Late-game public objective: freight container ("cargo") and supply pods ("drop")
// ---------------------------------------------------------------------------
export function createLateView(def: EntityDef): EntityView {
  const group = new THREE.Group();
  group.name = `entity:${def.id}`;
  const bag = new GeoBag();
  const extras: THREE.Object3D[] = [];
  const c1 = def.color;
  const c2 = def.color2 ?? '#fff1c1';
  const accent = def.accent ?? '#ffe066';
  const isCargo = def.kind === 'cargo';

  let ring: THREE.Mesh;
  let glow: THREE.Mesh;
  let beacon: THREE.Mesh | null = null;
  let glowMat: THREE.MeshBasicMaterial;
  let ringMat: THREE.MeshBasicMaterial;

  if (isCargo) {
    // Heavy pallet + corrugated freight container with rounded corners, roof trim and twin doors.
    bag.rbox(3.0, 0.2, 5.25, 0.08, '#6b4a3a', 0, 0.11, 0);
    bag.rbox(2.6, 2.2, 4.8, 0.14, c1, 0, 1.3, 0);
    bag.rbox(2.74, 0.18, 4.94, 0.1, c2, 0, 2.42, 0);
    for (const sz of [-1.85, -1.45, -1.05, -0.65, 0.65, 1.05, 1.45, 1.85]) {
      bag.box(0.07, 1.86, 0.16, c2, -1.32, 1.3, sz);
      bag.box(0.07, 1.86, 0.16, c2, 1.32, 1.3, sz);
    }
    for (const sx of [-0.78, 0.78]) {
      bag.rbox(0.52, 1.7, 0.07, 0.05, accent, sx, 1.3, 2.43);
      bag.box(0.08, 0.42, 0.09, '#33415f', sx + (sx < 0 ? 0.34 : -0.34), 1.25, 2.48);
    }
    // corner posts + hazard stripes
    for (const sx of [-1.3, 1.3]) for (const sz of [-2.4, 2.4]) bag.rbox(0.16, 2.3, 0.16, 0.05, '#33415f', sx, 1.3, sz);
    bag.box(2.62, 0.16, 5.0, '#ffd166', 0, 0.5, 0);
    // roof beacon + crown so it reads from far away
    bag.cyl(0.22, 0.28, 0.3, '#33415f', 0, 2.66, 0, { seg: 10 });
    bag.sphere(0.2, accent, 0, 2.92, 0, { detail: 1 });
    const signTex = signTexture(def.label ?? '空投', SIGN_BG, SIGN_FG, accent);
    const front = signPlane(def.label ?? '空投', SIGN_BG, SIGN_FG, accent, 2.3, signTex);
    front.position.set(0, 2.08, 2.51);
    extras.push(front);
    ring = new THREE.Mesh(
      new THREE.TorusGeometry(2.95, 0.11, 8, 48),
      new THREE.MeshBasicMaterial({ color: new THREE.Color('#ffb347'), transparent: true, opacity: 0.85, toneMapped: false }),
    );
    ring.rotation.x = Math.PI / 2;
    ring.position.y = 0.11;
    group.add(ring);
    ringMat = ring.material as THREE.MeshBasicMaterial;
    glow = new THREE.Mesh(
      new THREE.CircleGeometry(2.95, 40),
      new THREE.MeshBasicMaterial({ color: new THREE.Color('#ffb347'), transparent: true, opacity: 0.16, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false }),
    );
    glow.rotation.x = -Math.PI / 2;
    glow.position.y = 0.07;
    group.add(glow);
    glowMat = glow.material as THREE.MeshBasicMaterial;
  } else {
    // Small supply pod with striped hull and a bright parachute canopy: edible by a fresh respawn.
    bag.rbox(0.82, 0.7, 0.82, 0.14, c1, 0, 0.48, 0);
    bag.rbox(0.88, 0.16, 0.88, 0.07, c2, 0, 0.86, 0);
    bag.rbox(0.88, 0.14, 0.88, 0.06, '#33415f', 0, 0.16, 0);
    bag.box(0.18, 0.74, 0.9, c2, 0, 0.48, 0);
    bag.box(0.9, 0.74, 0.18, c2, 0, 0.48, 0);
    // parachute canopy + suspension struts
    bag.sphere(0.72, '#fff6e8', 0, 2.15, 0, { detail: 2, sy: 0.5 });
    bag.sphere(0.44, c2, 0, 2.36, 0, { detail: 1, sy: 0.5 });
    for (const [sx, sz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]] as Array<[number, number]>) {
      bag.beam([sx * 0.34, 0.9, sz * 0.34], [sx * 0.5, 1.95, sz * 0.5], 0.022, '#fff1d6', 6);
    }
    bag.sphere(0.13, accent, 0, 1.02, 0, { detail: 1 });
    ring = new THREE.Mesh(
      new THREE.TorusGeometry(0.86, 0.055, 8, 32),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(c1), transparent: true, opacity: 0.9, toneMapped: false }),
    );
    ring.rotation.x = Math.PI / 2;
    ring.position.y = 0.09;
    group.add(ring);
    ringMat = ring.material as THREE.MeshBasicMaterial;
    glow = new THREE.Mesh(
      new THREE.CircleGeometry(0.86, 28),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(c2), transparent: true, opacity: 0.2, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false }),
    );
    glow.rotation.x = -Math.PI / 2;
    glow.position.y = 0.06;
    group.add(glow);
    glowMat = glow.material as THREE.MeshBasicMaterial;
    beacon = new THREE.Mesh(
      new THREE.SphereGeometry(0.12, 10, 8),
      new THREE.MeshBasicMaterial({ color: new THREE.Color('#fff3b0'), toneMapped: false }),
    );
    beacon.position.set(0, 2.62, 0);
    group.add(beacon);
  }

  const mesh = bag.build();
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  group.add(mesh);
  for (const e of extras) group.add(e);

  const view = baseView(def, group);
  void beacon;
  view.update = (t: number) => {
    const pulse = 0.92 + Math.sin(t * 3.6 + def.x) * 0.08;
    ring.scale.setScalar(pulse);
    ringMat.opacity = 0.68 + 0.24 * (0.5 + 0.5 * Math.sin(t * 3.6 + def.x));
    glowMat.opacity = 0.14 + 0.1 * (0.5 + 0.5 * Math.sin(t * 3.1 + def.z));
    if (beacon) beacon.position.y = 2.62 + Math.sin(t * 4.2) * 0.08;
  };
  return view;
}
