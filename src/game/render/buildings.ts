import * as THREE from 'three';
import type { EntityDef } from '../sim/types';
import { GeoBag, GHOST_MAT } from './geom';
import { buildRenewalTerrace, buildRenewalTower } from './rebuiltBuildings';
import { signTexture } from './textures';
import {
  SIGN_BG,
  SIGN_BORDER,
  SIGN_FG,
  indexOfId,
  lighten,
  signPlane,
  type EntityView,
} from './viewKit';

const FRAME = '#fff4e0';
const GLASS_DARK = '#2f5079';
const GLASS_MID = '#3f6b93';
const GLASS_LIT = '#ffe2a0';
const GOLD = '#ffd86b';

const LARGE_NAMES = ['云朵公馆', '海风大厦', '星愿酒店', '彩虹公寓', '晴空中心', '珊瑚大厦', '潮汐公馆', '贝壳大厦'];
const TALL_NAMES = ['珍珠饭店', '蓝鲸酒店', '海景大厦', '星港酒店', '假日公寓', '天际酒店'];

function glassFor(idx: number, row: number, col: number): string {
  const n = (row * 5 + col * 3 + idx) % 7;
  return n === 0 ? GLASS_LIT : n === 2 || n === 5 ? GLASS_MID : GLASS_DARK;
}

function addWindowZ(
  bag: GeoBag,
  x: number,
  y: number,
  zFace: number,
  w: number,
  h: number,
  glass: string,
  frame = FRAME,
): void {
  bag.box(w + 0.18, h + 0.18, 0.1, frame, x, y, zFace + 0.02);
  bag.rbox(w, h, 0.1, 0.04, glass, x, y, zFace + 0.08);
  bag.box(w + 0.28, 0.1, 0.18, frame, x, y - h / 2 - 0.1, zFace + 0.08);
  bag.box(0.055, h, 0.085, frame, x, y, zFace + 0.145);
  bag.box(w, 0.055, 0.085, frame, x, y, zFace + 0.145);
}

function addWindowX(
  bag: GeoBag,
  xFace: number,
  y: number,
  z: number,
  w: number,
  h: number,
  glass: string,
  frame = FRAME,
): void {
  bag.box(0.1, h + 0.18, w + 0.18, frame, xFace + 0.02, y, z);
  bag.rbox(0.1, h, w, 0.04, glass, xFace + 0.08, y, z);
  bag.box(0.18, 0.1, w + 0.28, frame, xFace + 0.08, y - h / 2 - 0.1, z);
  bag.box(0.085, h, 0.055, frame, xFace + 0.145, y, z);
  bag.box(0.085, 0.055, w, frame, xFace + 0.145, y, z);
}

function addRoofAirConditioner(bag: GeoBag, x: number, yBase: number, z: number): void {
  bag.rbox(0.95, 0.5, 0.72, 0.12, '#eef2f7', x, yBase + 0.25, z);
  bag.cyl(0.25, 0.25, 0.06, '#4d5f7c', x, yBase + 0.53, z, { seg: 18 });
  bag.cyl(0.11, 0.11, 0.075, '#c9d4e2', x, yBase + 0.55, z, { seg: 14 });
  bag.box(0.55, 0.12, 0.03, '#9aaabd', x, yBase + 0.26, z + 0.37);
}

function addRoofTank(bag: GeoBag, x: number, yBase: number, z: number, color: string): void {
  bag.cyl(0.32, 0.35, 0.68, color, x, yBase + 0.34, z, { seg: 16 });
  bag.torus(0.35, 0.045, FRAME, x, yBase + 0.5, z, { rx: Math.PI / 2, tubular: 20, radial: 6 });
  bag.cone(0.4, 0.26, FRAME, x, yBase + 0.81, z, { seg: 16 });
  bag.sphere(0.07, GOLD, x, yBase + 0.97, z, { detail: 0 });
}

function makeView(def: EntityDef, group: THREE.Group, bag: GeoBag, extras: THREE.Object3D[]): EntityView {
  const mesh = bag.build();
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  group.add(mesh);
  for (const e of extras) group.add(e);
  const solid: THREE.Mesh[] = [mesh];
  const ghosts = solid.map((sm) => {
    const g = new THREE.Mesh(sm.geometry, GHOST_MAT);
    g.position.copy(sm.position);
    g.quaternion.copy(sm.quaternion);
    g.scale.copy(sm.scale);
    g.visible = false;
    group.add(g);
    return g;
  });
  const view: EntityView = {
    def,
    group,
    occluder: true,
    occluded: false,
    setOccluded(v: boolean) {
      if (view.occluded === v) return;
      view.occluded = v;
      for (const m of solid) m.visible = !v;
      for (const e of extras) e.visible = !v;
      for (const g of ghosts) g.visible = v;
    },
  };
  return view;
}

function buildHouse(def: EntityDef, bag: GeoBag): void {
  const idx = indexOfId(def.id);
  const w = def.w ?? 3.5;
  const d = def.d ?? 3.3;
  const h = def.h ?? 4.0;
  const body = def.color;
  const roof = def.color2 ?? '#ff7a6e';
  const accent = def.accent ?? '#4cc9f0';
  const baseY = 0.26;
  const wallH = 2.3;
  const topWall = baseY + wallH;
  const roofH = Math.max(1.15, h - 2.5);

  bag.rbox(w + 0.4, 0.26, d + 0.4, 0.1, FRAME, 0, 0.13, 0);
  bag.rbox(w, wallH, d, 0.2, body, 0, baseY + wallH / 2, 0);

  // A soft accent belt gives every house a toy-like base.
  bag.rbox(w + 0.07, 0.24, d + 0.07, 0.08, lighten(body, 0.35), 0, baseY + 0.16, 0);

  if (def.variant === 'house_gable') {
    bag.prism(w + 0.55, roofH, d + 0.55, roof, 0, topWall - 0.02, 0);
    bag.rbox(w + 0.6, 0.12, d + 0.58, 0.04, FRAME, 0, topWall, 0);
    bag.box(0.2, 0.13, d + 0.64, lighten(roof, 0.25), 0, topWall + roofH, 0);
    // chimney
    const cx = w * 0.24;
    const cz = -d * 0.13;
    bag.box(0.48, 0.9, 0.48, '#fff1de', cx, topWall + roofH * 0.62 + 0.25, cz);
    bag.box(0.58, 0.13, 0.58, lighten(roof, 0.15), cx, topWall + roofH * 0.62 + 0.74, cz);
    // attic round window in the gable
    const ay = topWall + roofH * 0.42;
    const az = d / 2 + 0.275;
    bag.cyl(0.23, 0.23, 0.08, GLASS_MID, 0, ay, az + 0.02, { rx: Math.PI / 2, seg: 18 });
    bag.torus(0.25, 0.06, FRAME, 0, ay, az + 0.09, { tubular: 20, radial: 6 });
    bag.box(0.04, 0.4, 0.05, FRAME, 0, ay, az + 0.09);
    bag.box(0.4, 0.04, 0.05, FRAME, 0, ay, az + 0.09);
  } else {
    // Hip roof: a rotated 4-sided cone scaled to the footprint.
    const roofGeo = new THREE.ConeGeometry(1, roofH, 4, 1);
    roofGeo.rotateY(Math.PI / 4);
    bag.add(roofGeo, roof, 0, topWall - 0.02 + roofH / 2, 0, {
      sx: (w / 2 + 0.36) / 0.7071,
      sz: (d / 2 + 0.36) / 0.7071,
    });
    bag.rbox(w + 0.55, 0.14, d + 0.55, 0.05, FRAME, 0, topWall, 0);
    bag.sphere(0.15, GOLD, 0, topWall + roofH + 0.08, 0, { detail: 0 });
  }

  // Door + little canopy
  const zFace = d / 2;
  bag.rbox(0.96, 1.56, 0.1, 0.08, FRAME, 0, baseY + 0.78, zFace + 0.03);
  bag.rbox(0.76, 1.4, 0.12, 0.08, accent, 0, baseY + 0.7, zFace + 0.07);
  bag.rbox(0.34, 0.42, 0.06, 0.03, GLASS_DARK, 0, baseY + 0.98, zFace + 0.14);
  bag.sphere(0.055, GOLD, 0.22, baseY + 0.66, zFace + 0.15, { detail: 0 });
  bag.rbox(1.15, 0.12, 0.5, 0.05, lighten(roof, 0.1), 0, baseY + 1.72, zFace + 0.24, { rx: 0.18 });

  // Flower-box windows, front
  for (const side of [-1, 1]) {
    const wx = side * w * 0.3;
    const wy = baseY + 1.24;
    addWindowZ(bag, wx, wy, zFace, 0.64, 0.74, side < 0 ? GLASS_DARK : GLASS_MID);
    bag.box(0.7, 0.15, 0.22, accent, wx, wy - 0.5, zFace + 0.2);
    const flowerColors = ['#ff8fb1', '#ffe066', '#ff9cc2', '#fff4e0'];
    for (let k = -1; k <= 1; k++) {
      bag.sphere(0.075, flowerColors[(k + 2 + idx) % flowerColors.length], wx + k * 0.19, wy - 0.39, zFace + 0.24, {
        detail: 0,
      });
      bag.sphere(0.07, '#59cc72', wx + k * 0.19 + 0.05, wy - 0.42, zFace + 0.19, { detail: 0 });
    }
  }
  // Side windows (+X, the face turned toward the camera)
  for (const side of [-1, 1]) {
    addWindowX(bag, w / 2, baseY + 1.24, side * d * 0.22, 0.6, 0.72, side < 0 ? GLASS_MID : GLASS_DARK);
  }
  // Tiny corner lanterns by the door
  for (const side of [-1, 1]) {
    bag.cyl(0.05, 0.06, 0.1, '#3b4d73', side * 0.58, baseY + 1.22, zFace + 0.08, { seg: 8 });
    bag.sphere(0.085, '#ffe58a', side * 0.58, baseY + 1.3, zFace + 0.08, { detail: 0 });
  }
}

function buildShop(def: EntityDef, bag: GeoBag, extras: THREE.Object3D[]): void {
  const idx = indexOfId(def.id);
  const w = def.w ?? 4.1;
  const d = def.d ?? 3.8;
  const h = def.h ?? 4.5;
  const body = def.color;
  const roof = def.color2 ?? '#ff7a6e';
  const accent = def.accent ?? '#ffd166';
  const wallBase = 0.25;
  const topWall = h - 0.42;
  const bodyH = topWall - wallBase;
  const zFace = d / 2;
  const xFace = w / 2;

  bag.rbox(w + 0.3, 0.22, d + 0.3, 0.08, FRAME, 0, 0.12, 0);
  bag.rbox(w, bodyH, d, 0.24, body, 0, wallBase + bodyH / 2, 0);
  bag.rbox(w + 0.06, 0.3, d + 0.06, 0.1, lighten(body, 0.32), 0, wallBase + 0.16, 0);

  // flat roof with parapet
  bag.rbox(w - 0.34, 0.15, d - 0.34, 0.05, roof, 0, topWall + 0.05, 0);
  bag.rbox(w + 0.04, 0.38, 0.24, 0.07, roof, 0, topWall + 0.18, d / 2 - 0.12);
  bag.rbox(w + 0.04, 0.38, 0.24, 0.07, roof, 0, topWall + 0.18, -d / 2 + 0.12);
  bag.rbox(0.24, 0.38, d + 0.04, 0.07, roof, xFace - 0.12, topWall + 0.18, 0);
  bag.rbox(0.24, 0.38, d + 0.04, 0.07, roof, -xFace + 0.12, topWall + 0.18, 0);

  // Roof clutter
  addRoofAirConditioner(bag, -w * 0.19, topWall + 0.13, -d * 0.14);
  addRoofTank(bag, w * 0.24, topWall + 0.13, -d * 0.12, def.accent ?? roof);
  // coiled hose / vent pipe
  bag.cyl(0.16, 0.16, 0.3, '#e4ebf2', w * 0.36, topWall + 0.28, d * 0.2, { seg: 12 });

  // Storefront on +Z
  const wx = -w * 0.16;
  const wWin = w * 0.4;
  bag.rbox(wWin + 0.2, 1.5, 0.12, 0.09, FRAME, wx, 1.3, zFace + 0.03);
  bag.rbox(wWin, 1.3, 0.1, 0.07, GLASS_MID, wx, 1.3, zFace + 0.1);
  bag.box(0.055, 1.3, 0.085, FRAME, wx, 1.3, zFace + 0.16);
  bag.box(wWin, 0.055, 0.085, FRAME, wx, 1.52, zFace + 0.16);
  bag.box(wWin + 0.32, 0.1, 0.24, FRAME, wx, 0.51, zFace + 0.1);
  // goodies in the window
  bag.sphere(0.13, accent, wx - wWin * 0.28, 0.74, zFace + 0.2, { detail: 1 });
  bag.box(0.24, 0.28, 0.12, '#fff3d4', wx + wWin * 0.2, 0.75, zFace + 0.19);
  bag.sphere(0.09, '#ff8fb1', wx + wWin * 0.04, 0.68, zFace + 0.2, { detail: 1 });
  // little display shelf
  bag.box(wWin, 0.06, 0.16, FRAME, wx, 0.82, zFace + 0.17);

  // Door on the right
  const dx = w * 0.3;
  bag.rbox(0.96, 1.86, 0.12, 0.09, FRAME, dx, 1.12, zFace + 0.03);
  bag.rbox(0.78, 1.66, 0.14, 0.09, accent, dx, 1.08, zFace + 0.07);
  bag.rbox(0.44, 0.62, 0.08, 0.05, GLASS_MID, dx, 1.38, zFace + 0.15);
  bag.box(0.045, 0.62, 0.07, FRAME, dx, 1.38, zFace + 0.2);
  bag.sphere(0.06, GOLD, dx + 0.24, 1.02, zFace + 0.16, { detail: 0 });
  bag.rbox(1.16, 0.1, 0.52, 0.04, FRAME, dx, 0.17, zFace + 0.3);

  // Striped awning
  const awW = w * 0.88;
  const segs = 6;
  const segW = awW / segs;
  const awY = 2.3;
  for (let i = 0; i < segs; i++) {
    const sx = -awW / 2 + segW * (i + 0.5);
    const color = i % 2 === 0 ? accent : '#fff6e6';
    bag.rbox(segW - 0.015, 0.12, 1.0, 0.045, color, sx, awY, zFace + 0.49, { rx: 0.25 });
  }
  bag.rbox(awW + 0.12, 0.14, 0.14, 0.05, '#fff6e6', 0, awY + 0.1, zFace + 0.06);
  // scalloped edge
  const drops = 8;
  for (let i = 0; i < drops; i++) {
    const sx = -awW / 2 + (awW / drops) * (i + 0.5);
    bag.sphere(segW * 0.36, i % 2 === 0 ? accent : '#fff6e6', sx, awY - 0.17, zFace + 1.0, {
      detail: 0,
      sy: 0.62,
      sz: 0.45,
    });
  }

  // Signs on the two camera-facing walls
  const signW = Math.min(2.7, w * 0.62);
  const signY = topWall - 0.54;
  const tex = signTexture(def.label ?? '商店', SIGN_BG, SIGN_FG, accent);
  const front = signPlane(def.label ?? '', SIGN_BG, SIGN_FG, accent, signW, tex);
  front.position.set(0, signY, zFace + 0.105);
  extras.push(front);
  const side = signPlane(def.label ?? '', SIGN_BG, SIGN_FG, accent, signW * 0.82, tex);
  side.rotation.y = Math.PI / 2;
  side.position.set(xFace + 0.105, signY, 0);
  extras.push(side);
  // sign backing bar
  bag.rbox(signW + 0.12, 0.08, 0.1, 0.04, lighten(roof, 0.1), 0, signY + signW / 5.334 + 0.04, zFace + 0.05);

  // Side windows (+X)
  for (const zSide of [-1, 1]) {
    addWindowX(bag, xFace, 1.55, zSide * d * 0.22, 0.62, 0.78, glassFor(idx, 0, zSide + 1));
    addWindowX(bag, xFace, 3.08, zSide * d * 0.22, 0.62, 0.72, glassFor(idx, 1, zSide + 1));
    // flower box under the upper window
    bag.box(0.2, 0.14, 0.7, accent, xFace + 0.16, 2.6, zSide * d * 0.22);
    bag.sphere(0.075, '#59cc72', xFace + 0.2, 2.69, zSide * d * 0.22, { detail: 0 });
    bag.sphere(0.07, '#ff8fb1', xFace + 0.23, 2.72, zSide * d * 0.22 + 0.15, { detail: 0 });
    bag.sphere(0.07, '#ffe066', xFace + 0.23, 2.72, zSide * d * 0.22 - 0.15, { detail: 0 });
  }
}

function buildLarge(def: EntityDef, bag: GeoBag, extras: THREE.Object3D[]): void {
  const idx = indexOfId(def.id);
  const w = def.w ?? 4.6;
  const d = def.d ?? 4.3;
  const h = def.h ?? 7.2;
  const body = def.color;
  const roof = def.color2 ?? '#ff7a6e';
  const accent = def.accent ?? '#31bfca';
  const wallTop = h - 0.42;
  const baseY = 0.3;
  const zFace = d / 2;
  const xFace = w / 2;
  const zBand = d / 2 + 0.08;
  const xBand = w / 2 + 0.08;
  const name = LARGE_NAMES[idx % LARGE_NAMES.length];

  bag.rbox(w + 0.36, 0.24, d + 0.36, 0.09, FRAME, 0, 0.12, 0);
  bag.rbox(w, wallTop - baseY, d, 0.24, body, 0, baseY + (wallTop - baseY) / 2, 0);
  // wider, lighter lobby band
  bag.rbox(w + 0.16, 1.12, d + 0.16, 0.2, lighten(body, 0.26), 0, baseY + 0.56, 0);

  // parapet + roof
  bag.rbox(w - 0.34, 0.15, d - 0.34, 0.05, roof, 0, wallTop + 0.05, 0);
  bag.rbox(w + 0.04, 0.38, 0.24, 0.07, roof, 0, wallTop + 0.18, d / 2 - 0.12);
  bag.rbox(w + 0.04, 0.38, 0.24, 0.07, roof, 0, wallTop + 0.18, -d / 2 + 0.12);
  bag.rbox(0.24, 0.38, d + 0.04, 0.07, roof, xFace - 0.12, wallTop + 0.18, 0);
  bag.rbox(0.24, 0.38, d + 0.04, 0.07, roof, -xFace + 0.12, wallTop + 0.18, 0);

  // vertical accent pilasters
  for (const side of [-1, 1]) {
    bag.box(0.26, wallTop - 1.45, 0.16, accent, side * (w / 2 - 0.12), 1.42 + (wallTop - 1.45) / 2, zFace + 0.03);
    bag.box(0.16, wallTop - 1.45, 0.26, accent, xFace + 0.03, 1.42 + (wallTop - 1.45) / 2, side * (d / 2 - 0.12));
  }

  // Upper windows
  const cols = [-w * 0.28, 0, w * 0.28];
  let row = 0;
  for (let y = 2.85; y + 0.58 <= wallTop; y += 1.12, row++) {
    for (let c = 0; c < cols.length; c++) {
      addWindowZ(bag, cols[c], y, zFace, 0.68, 0.8, glassFor(idx, row, c));
    }
    for (let c = 0; c < 3; c++) {
      const z = (c - 1) * d * 0.27;
      addWindowX(bag, xFace, y, z, 0.68, 0.8, glassFor(idx, row + 2, c + 1));
    }
    // slim floor line below each row
    bag.box(w + 0.04, 0.07, 0.06, lighten(body, 0.45), 0, y - 0.56, zFace + 0.03);
    bag.box(0.06, 0.07, d + 0.04, lighten(body, 0.45), xFace + 0.03, y - 0.56, 0);
  }

  // Lobby storefronts on the wider band
  for (const side of [-1, 1]) {
    const wx = side * w * 0.3;
    const wWin = w * 0.24;
    bag.rbox(wWin + 0.18, 1.28, 0.12, 0.08, FRAME, wx, 1.12, zBand + 0.03);
    bag.rbox(wWin, 1.1, 0.1, 0.07, GLASS_MID, wx, 1.12, zBand + 0.1);
    bag.box(0.055, 1.1, 0.085, FRAME, wx, 1.12, zBand + 0.16);
    bag.box(wWin, 0.055, 0.085, FRAME, wx, 1.28, zBand + 0.16);
    bag.box(wWin + 0.28, 0.1, 0.22, FRAME, wx, 0.44, zBand + 0.08);
    // side lobby windows
    const wz = side * d * 0.24;
    bag.rbox(0.12, 1.28, 0.95, 0.08, FRAME, xBand + 0.03, 1.12, wz);
    bag.rbox(0.1, 1.1, 0.79, 0.07, GLASS_MID, xBand + 0.1, 1.12, wz);
    bag.box(0.085, 1.1, 0.055, FRAME, xBand + 0.16, 1.12, wz);
    bag.box(0.085, 0.055, 0.79, FRAME, xBand + 0.16, 1.28, wz);
  }

  // Central entrance + striped canopy
  bag.rbox(1.36, 1.92, 0.14, 0.1, FRAME, 0, 1.24, zBand + 0.02);
  bag.rbox(1.06, 1.72, 0.16, 0.1, accent, 0, 1.16, zBand + 0.07);
  bag.rbox(0.7, 1.08, 0.08, 0.05, GLASS_MID, 0, 1.42, zBand + 0.15);
  bag.box(0.05, 1.08, 0.08, FRAME, 0, 1.42, zBand + 0.2);
  bag.sphere(0.065, GOLD, 0.35, 1.14, zBand + 0.17, { detail: 0 });
  bag.rbox(1.9, 0.11, 0.55, 0.05, FRAME, 0, 0.15, zBand + 0.36);
  const canW = 2.2;
  for (let i = 0; i < 5; i++) {
    const sx = -canW / 2 + (canW / 5) * (i + 0.5);
    bag.rbox(canW / 5 - 0.015, 0.11, 0.92, 0.045, i % 2 === 0 ? accent : '#fff6e6', sx, 2.22, zBand + 0.42, {
      rx: 0.24,
    });
  }
  bag.rbox(canW + 0.1, 0.12, 0.13, 0.05, '#fff6e6', 0, 2.32, zBand + 0.02);

  // Rooftop personality: water tower + stairwell OR a rooftop billboard.
  const yBase = wallTop + 0.13;
  if (idx % 2 === 0) {
    const sx = -w * 0.2;
    const sz = -d * 0.14;
    bag.rbox(1.25, 1.0, 1.35, 0.12, lighten(body, 0.32), sx, yBase + 0.5, sz);
    bag.rbox(0.62, 0.95, 0.1, 0.06, accent, sx, yBase + 0.48, sz + 0.68);
    bag.rbox(1.42, 0.14, 1.52, 0.05, roof, sx, yBase + 1.04, sz);
    bag.torus(0.27, 0.055, GOLD, sx, yBase + 0.3, sz + 0.42, { rx: Math.PI / 2, tubular: 16, radial: 6 });
    // water tank on legs
    const tx = w * 0.22;
    const tz = -d * 0.1;
    for (const lx of [-0.42, 0.42]) {
      for (const lz of [-0.42, 0.42]) {
        bag.beam([tx + lx, yBase, tz + lz], [tx + lx * 0.8, yBase + 0.72, tz + lz * 0.8], 0.06, '#3b4d73', 6);
      }
    }
    bag.box(1.0, 0.09, 1.0, '#3b4d73', tx, yBase + 0.72, tz);
    bag.cyl(0.62, 0.62, 0.95, accent, tx, yBase + 1.24, tz, { seg: 18 });
    bag.torus(0.63, 0.055, FRAME, tx, yBase + 1.4, tz, { rx: Math.PI / 2, tubular: 22, radial: 6 });
    bag.torus(0.63, 0.055, FRAME, tx, yBase + 1.7, tz, { rx: Math.PI / 2, tubular: 22, radial: 6 });
    bag.cone(0.72, 0.38, roof, tx, yBase + 1.9, tz, { seg: 18 });
    bag.sphere(0.1, GOLD, tx, yBase + 2.12, tz, { detail: 0 });
    // planters on the stairwell roof
    bag.sphere(0.25, '#59cc72', sx - 0.3, yBase + 1.25, sz - 0.2, { detail: 1 });
    bag.sphere(0.2, '#7ee07c', sx + 0.28, yBase + 1.22, sz + 0.15, { detail: 1 });
  } else {
    // Rooftop billboard
    const bx = 0;
    const bz = -d * 0.1;
    for (const lx of [-0.72, 0.72]) {
      bag.beam([bx + lx, yBase, bz], [bx + lx, yBase + 0.95, bz], 0.075, '#3b4d73', 8);
    }
    bag.box(1.9, 0.08, 0.08, '#3b4d73', bx, yBase + 0.45, bz);
    bag.rbox(2.4, 1.36, 0.18, 0.09, roof, bx, yBase + 1.55, bz);
    const board = signPlane(name, SIGN_BG, SIGN_FG, accent, 2.18, signTexture(name, SIGN_BG, SIGN_FG, accent));
    board.position.set(bx, yBase + 1.55, bz + 0.12);
    extras.push(board);
    addRoofAirConditioner(bag, -w * 0.24, yBase, d * 0.18);
    addRoofTank(bag, w * 0.26, yBase, -d * 0.16, accent);
  }
}

function buildTall(def: EntityDef, bag: GeoBag, extras: THREE.Object3D[]): void {
  const idx = indexOfId(def.id);
  const w = def.w ?? 4.9;
  const d = def.d ?? 4.6;
  const h = def.h ?? 10;
  const body = def.color;
  const roof = def.color2 ?? '#ff7a6e';
  const accent = def.accent ?? '#31bfca';
  const towerTop = h - 1.3;
  const zFace = d / 2;
  const xFace = w / 2;
  const zBand = d / 2 + 0.13;
  const xBand = w / 2 + 0.13;
  const podiumTop = 2.25;
  const name = TALL_NAMES[idx % TALL_NAMES.length];

  bag.rbox(w + 0.5, 0.26, d + 0.5, 0.1, FRAME, 0, 0.13, 0);
  // Podium
  bag.rbox(w + 0.26, podiumTop - 0.3, d + 0.26, 0.22, lighten(body, 0.24), 0, 0.3 + (podiumTop - 0.3) / 2, 0);
  bag.rbox(w + 0.44, 0.16, d + 0.44, 0.05, roof, 0, podiumTop + 0.02, 0);
  // Tower shaft
  const shaftH = towerTop - podiumTop;
  bag.rbox(w, shaftH, d, 0.24, body, 0, podiumTop + shaftH / 2, 0);

  // Podium entrance + canopy
  bag.rbox(1.62, 2.04, 0.14, 0.1, FRAME, 0, 1.32, zBand + 0.02);
  bag.rbox(1.26, 1.82, 0.16, 0.1, darkenAccent(accent), 0, 1.24, zBand + 0.07);
  bag.rbox(0.86, 1.16, 0.08, 0.06, GLASS_MID, 0, 1.48, zBand + 0.15);
  bag.box(0.055, 1.16, 0.08, FRAME, 0, 1.48, zBand + 0.2);
  bag.sphere(0.07, GOLD, 0.42, 1.2, zBand + 0.17, { detail: 0 });
  bag.rbox(2.3, 0.12, 0.6, 0.05, FRAME, 0, 0.16, zBand + 0.42);
  for (let i = 0; i < 5; i++) {
    const sx = -1.35 + (2.7 / 5) * (i + 0.5);
    bag.rbox(2.7 / 5 - 0.015, 0.11, 0.92, 0.045, i % 2 === 0 ? accent : '#fff6e6', sx, 2.34, zBand + 0.46, {
      rx: 0.24,
    });
  }
  bag.rbox(2.8, 0.12, 0.13, 0.05, '#fff6e6', 0, 2.44, zBand + 0.02);
  // Podium storefronts
  for (const side of [-1, 1]) {
    const wx = side * w * 0.3;
    const wWin = w * 0.24;
    bag.rbox(wWin + 0.18, 1.26, 0.12, 0.08, FRAME, wx, 1.16, zBand + 0.03);
    bag.rbox(wWin, 1.08, 0.1, 0.07, GLASS_MID, wx, 1.16, zBand + 0.1);
    bag.box(0.055, 1.08, 0.085, FRAME, wx, 1.16, zBand + 0.16);
    bag.box(wWin, 0.055, 0.085, FRAME, wx, 1.6, zBand + 0.16);
    for (const zSide of [-1, 1]) {
      const wz = zSide * d * 0.25;
      bag.rbox(0.12, 1.26, wWin + 0.18, 0.08, FRAME, xBand + 0.03, 1.16, wz);
      bag.rbox(0.1, 1.08, wWin, 0.07, GLASS_MID, xBand + 0.1, 1.16, wz);
      bag.box(0.085, 1.08, 0.055, FRAME, xBand + 0.16, 1.16, wz);
      bag.box(0.085, 0.055, wWin, FRAME, xBand + 0.16, 1.6, wz);
    }
  }

  // Hotel plaque on the tower front above the canopy
  const tex = signTexture(name, SIGN_BG, SIGN_FG, accent);
  const plaque = signPlane(name, SIGN_BG, SIGN_FG, accent, 2.25, tex);
  plaque.position.set(0, 2.98, zFace + 0.11);
  extras.push(plaque);

  // Windows + balcony bands on the shaft
  const cols = [-w * 0.28, 0, w * 0.28];
  let row = 0;
  let firstRowY = 0;
  let lastRowY = 0;
  for (let y = 3.4; y + 0.56 <= towerTop; y += 1.3, row++) {
    if (row === 0) firstRowY = y;
    lastRowY = y;
    for (let c = 0; c < cols.length; c++) {
      addWindowZ(bag, cols[c], y, zFace, 0.68, 0.82, glassFor(idx + 3, row, c));
    }
    for (let c = 0; c < 3; c++) {
      const z = (c - 1) * d * 0.27;
      addWindowX(bag, xFace, y, z, 0.68, 0.82, glassFor(idx + 3, row + 1, c + 2));
    }
    if (row > 0) {
      bag.rbox(w + 0.24, 0.16, d + 0.24, 0.06, accent, 0, y - 0.65, 0);
    }
  }
  if (firstRowY > 0 && firstRowY - 0.65 > podiumTop + 0.3) {
    bag.rbox(w + 0.12, 0.14, d + 0.12, 0.05, lighten(body, 0.42), 0, firstRowY - 0.68, 0);
  }
  // thin vertical accent stripes between window columns
  for (const sx of [-w * 0.14, w * 0.14]) {
    bag.box(0.1, Math.max(0.5, lastRowY - firstRowY + 0.8), 0.08, accent, sx, (firstRowY + lastRowY) / 2, zFace + 0.02);
  }

  // Crown: slab, lantern block, cap and spire
  bag.rbox(w + 0.3, 0.28, d + 0.3, 0.08, roof, 0, towerTop + 0.1, 0);
  bag.rbox(w * 0.6, 0.74, d * 0.6, 0.15, accent, 0, towerTop + 0.56, 0);
  bag.rbox(w * 0.44, 0.28, d * 0.44, 0.09, roof, 0, towerTop + 1.05, 0);
  // little crown windows
  for (const sx of [-w * 0.13, w * 0.13]) {
    bag.box(0.3, 0.34, 0.08, GLASS_LIT, sx, towerTop + 0.57, d * 0.3 + 0.02);
  }
  bag.cyl(0.07, 0.15, 0.95, GOLD, 0, towerTop + 1.66, 0, { seg: 10 });
  bag.sphere(0.2, GOLD, 0, towerTop + 2.17, 0, { detail: 1 });
  // corner finials
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      bag.sphere(0.18, roof, sx * (w / 2 - 0.16), towerTop + 0.42, sz * (d / 2 - 0.16), { detail: 0 });
    }
  }
}

function darkenAccent(accent: string): string {
  const c = new THREE.Color(accent);
  c.lerp(new THREE.Color('#1a2248'), 0.28);
  return `#${c.getHexString()}`;
}

export function createBuildingView(def: EntityDef): EntityView {
  const group = new THREE.Group();
  group.name = `entity:${def.id}`;
  const bag = new GeoBag();
  const extras: THREE.Object3D[] = [];
  if (def.kind === 'house') buildHouse(def, bag);
  else if (def.kind === 'building') {
    if (def.variant === 'shop') buildShop(def, bag, extras);
    else if (def.variant === 'renewal_terrace') buildRenewalTerrace(def, bag);
    else buildLarge(def, bag, extras);
  } else if (def.kind === 'tall' && def.variant === 'renewal_tower') buildRenewalTower(def, bag);
  else buildTall(def, bag, extras);
  return makeView(def, group, bag, extras);
}
