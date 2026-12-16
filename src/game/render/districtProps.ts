import * as THREE from 'three';
import type { EntityDef } from '../sim/types';
import type { GeoBag } from './geom';
import { lighten } from './viewKit';

// ---------------------------------------------------------------------------
// District props: pond, fountain, market stall, fruit crate, picnic basket,
// beach ball, skateboard, mailbox and ice-cream cart. Every model is merged
// into the caller's single GeoBag mesh (vertex colours, shared VERTEX_MAT).
// Long / front-facing props use local +X as their length and +Z as the front.
// ---------------------------------------------------------------------------

const TAU = Math.PI * 2;
type V3 = [number, number, number];

function hex(value: string | undefined, fallback: string): string {
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value) ? value : fallback;
}

/** Flat annular sector laying on the XZ plane (normals up, no z-fighting). */
function flatRing(
  bag: GeoBag,
  inner: number,
  outer: number,
  start: number,
  length: number,
  color: string,
  x = 0,
  y = 0,
  z = 0,
  seg = 24,
): void {
  const geo = new THREE.RingGeometry(inner, outer, seg, 1, start, length);
  geo.rotateX(-Math.PI / 2);
  bag.add(geo, color, x, y, z);
}

/** Low-poly capsule/pill deck: long axis X, width Z, thickness Y. */
function pillGeometry(width: number, thickness: number, length: number): THREE.BufferGeometry {
  const r = width / 2;
  const baseLen = Math.max(length, width);
  const geo = new THREE.CapsuleGeometry(r, Math.max(0.001, baseLen - width), 3, 10);
  geo.rotateZ(Math.PI / 2);
  geo.scale(length / baseLen, thickness / width, 1);
  return geo;
}

function addFlower(
  bag: GeoBag,
  x: number,
  y: number,
  z: number,
  petal: string,
  center: string,
  radius: number,
  count = 5,
): void {
  for (let i = 0; i < count; i++) {
    const a = (i / count) * TAU + 0.3;
    bag.sphere(radius * 0.55, petal, x + Math.cos(a) * radius * 0.55, y, z + Math.sin(a) * radius * 0.55, {
      detail: 0,
      sy: 0.42,
      sz: 0.9,
    });
  }
  bag.sphere(radius * 0.36, center, x, y + radius * 0.18, z, { detail: 0, sy: 0.7 });
}

function addLeaf(bag: GeoBag, x: number, y: number, z: number, color: string, size: number, ry = 0): void {
  bag.sphere(size, color, x, y, z, { detail: 0, sx: 1.25, sy: 0.32, sz: 0.62, ry });
}

function addArch(
  bag: GeoBag,
  fixedX: boolean,
  fixedCoord: number,
  centerY: number,
  baseHalf: number,
  height: number,
  color: string,
  radius: number,
  zOffset = 0,
): void {
  const pts: V3[] = [];
  const steps = 5;
  for (let i = 0; i <= steps; i++) {
    const a = (i / steps) * Math.PI;
    const along = -Math.cos(a) * baseHalf;
    const y = centerY + Math.sin(a) * height;
    if (fixedX) pts.push([fixedCoord, y, zOffset + along]);
    else pts.push([zOffset + along, y, fixedCoord]);
  }
  for (let i = 0; i < pts.length - 1; i++) bag.beam(pts[i], pts[i + 1], radius, color, 6);
}

// ---------------------------------------------------------------------------
// 1. Pond (radius 2.15) — reuses and refines the park pond details.
//    Water stays below the hole disk height so a small hole walking over the
//    centre remains clearly visible on top of the shallow blue water.
// ---------------------------------------------------------------------------

function buildPond(bag: GeoBag, def: EntityDef): void {
  const flowerA = hex(def.color, '#ff9cc2');
  const flowerB = hex(def.color2, '#fff7ec');
  const sand = '#f7d9a3';
  const sandDark = '#e7b87b';
  const rimCream = '#fff0d0';
  const rimBlue = '#9ff3f3';
  const waterOuter = '#55d5e2';
  const waterMid = '#7ee6ef';
  const waterLight = '#a9f2f6';
  const foam = '#e8fcff';
  const reedGreen = '#4fbf77';
  const reedDark = '#38a663';
  const cattail = '#9b6b42';

  // Beach-sand apron + low-poly toy pebbles around the rim.
  bag.cyl(2.15, 2.15, 0.024, sand, 0, 0.012, 0, { seg: 20 });
  flatRing(bag, 2.02, 2.15, 0, TAU, sandDark, 0, 0.0245, 0, 20);
  const pebbleCols = ['#fff2d6', '#ffd2b8', '#bfeee0', '#ffe29d'];
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * TAU + 0.26;
    const r = 2.045 + (i % 2) * 0.018;
    bag.sphere(0.085 + (i % 3) * 0.012, pebbleCols[i % pebbleCols.length], Math.cos(a) * r, 0.052, Math.sin(a) * r, {
      detail: 0,
      sy: 0.52,
      sx: 1.2,
      ry: -a,
    });
  }

  // Raised cream stone coping ring (a rounded torus has no solid cap, so the
  // pond centre stays open for small holes to roll across the shallow water).
  bag.torus(1.9, 0.09, rimCream, 0, 0.04, 0, { rx: Math.PI / 2, tubular: 24, radial: 7 });
  bag.torus(1.895, 0.028, '#ffd7a6', 0, 0.122, 0, { rx: Math.PI / 2, tubular: 22, radial: 5 });

  // Clear shallow water: nested bright-blue discs, max water height 0.046.
  bag.cyl(1.88, 1.88, 0.018, waterOuter, 0, 0.031, 0, { seg: 20 });
  bag.torus(1.8, 0.032, rimBlue, 0, 0.047, 0, { rx: Math.PI / 2, tubular: 24, radial: 5 });
  bag.cyl(1.28, 1.28, 0.004, waterMid, 0, 0.041, 0, { seg: 18 });
  bag.cyl(0.78, 0.78, 0.004, waterLight, 0, 0.043, 0, { seg: 16 });
  const rippleY = 0.0452;
  flatRing(bag, 0.50, 0.535, 0.15, 1.15, foam, 0, rippleY, 0, 14);
  flatRing(bag, 0.50, 0.535, 3.2, 0.9, foam, 0, rippleY, 0, 12);
  flatRing(bag, 0.86, 0.89, 2.35, 0.85, foam, 0, rippleY, 0, 12);
  flatRing(bag, 0.86, 0.89, 5.3, 0.9, foam, 0, rippleY, 0, 12);
  flatRing(bag, 1.34, 1.37, 0.9, 0.8, '#d6faff', 0, rippleY, 0, 12);
  flatRing(bag, 1.34, 1.37, 4.0, 0.75, '#d6faff', 0, rippleY, 0, 12);

  // Lily pads with blossoms, kept around the outer water ring.
  const pads: Array<{ x: number; z: number; r: number; color: string; blossom?: string }> = [
    { x: -1.03, z: 0.42, r: 0.29, color: '#5fcf7a', blossom: flowerA },
    { x: 0.92, z: -0.76, r: 0.24, color: '#7de08e', blossom: flowerB },
    { x: -0.32, z: -1.1, r: 0.21, color: '#6bd884' },
    { x: 1.34, z: 0.22, r: 0.16, color: '#5fcf7a' },
  ];
  for (const pad of pads) {
    bag.cyl(pad.r, pad.r, 0.024, pad.color, pad.x, 0.047, pad.z, { seg: 10 });
    bag.cyl(pad.r * 0.72, pad.r * 0.72, 0.006, lighten(pad.color, 0.2), pad.x - pad.r * 0.08, 0.061, pad.z + pad.r * 0.06, {
      seg: 8,
    });
    if (pad.blossom) {
      addFlower(bag, pad.x + 0.02, 0.078, pad.z - 0.01, pad.blossom, '#ffe066', Math.min(0.16, pad.r * 0.58), 5);
    }
  }

  // White park duck (refines the old baseWorld pond duck) + tiny wake ripples.
  const dx = 0.84;
  const dz = 0.9;
  const dy = 0.045;
  flatRing(bag, 0.24, 0.265, -0.7, 1.4, foam, dx - 0.06, 0.0462, dz - 0.04, 10);
  bag.sphere(0.22, '#fff8ea', dx, dy + 0.1, dz, { detail: 1, sx: 1.18, sy: 0.78 });
  bag.sphere(0.13, '#fff8ea', dx + 0.17, dy + 0.31, dz, { detail: 1 });
  bag.cone(0.072, 0.17, '#ffb12e', dx + 0.34, dy + 0.29, dz, { rz: -Math.PI / 2, seg: 6 });
  bag.sphere(0.024, '#26304f', dx + 0.245, dy + 0.37, dz + 0.09, { detail: 0 });
  bag.sphere(0.024, '#26304f', dx + 0.245, dy + 0.37, dz - 0.09, { detail: 0 });
  bag.sphere(0.15, '#f1e4cc', dx - 0.03, dy + 0.13, dz + 0.13, { detail: 1, sx: 0.95, sy: 0.72, sz: 0.38, ry: 0.25 });
  bag.cone(0.085, 0.16, '#fff8ea', dx - 0.24, dy + 0.2, dz, { rz: 0.85, seg: 6 });

  // Reeds / cattails at the old park pond angles, refined with blades.
  const clusters: Array<[number, number]> = [
    [2.1, 3],
    [3.6, 2],
    [5.0, 3],
  ];
  for (const [angle, count] of clusters) {
    for (let k = 0; k < count; k++) {
      const a = angle + k * 0.14;
      const r = 1.86 + k * 0.035;
      const rx = Math.cos(a) * r;
      const rz = Math.sin(a) * r;
      const h = 0.74 + k * 0.08;
      const tilt = k % 2 === 0 ? 0.12 : -0.09;
      bag.cyl(0.03, 0.045, h, k % 2 === 0 ? reedGreen : reedDark, rx, 0.078 + h / 2, rz, { seg: 5, rz: tilt });
      bag.cyl(0.062, 0.062, 0.2, cattail, rx + Math.sin(tilt) * (h / 2), 0.078 + h + 0.08, rz, { seg: 6, rz: tilt });
      bag.cyl(0.012, 0.012, 0.12, '#7a5434', rx + Math.sin(tilt) * (h / 2), 0.078 + h + 0.24, rz, { seg: 4, rz: tilt });
      // leafy blade at the waterline
      bag.cone(0.055, 0.42, k % 2 === 0 ? '#6ed58a' : reedGreen, rx - Math.cos(a) * 0.08, 0.25, rz - Math.sin(a) * 0.08, {
        rz: tilt + 0.35,
        seg: 5,
        sz: 0.45,
      });
    }
  }
}

// ---------------------------------------------------------------------------
// 2. Fountain (radius 1.55, size 1.6)
// ---------------------------------------------------------------------------

function buildFountain(bag: GeoBag, def: EntityDef): void {
  const stone = '#fff2df';
  const stoneShade = '#f3d4b2';
  const water = '#55d5e2';
  const waterLight = '#8eeaf1';
  const waterFoam = '#e7fcff';
  const pink = hex(def.color, '#ff9fc4');
  const gold = hex(def.color2, '#ffd166');
  const mint = hex(def.accent, '#7fe0d4');

  // Wide circular plaza plinth with pastel paving wedges.
  bag.cyl(1.55, 1.55, 0.028, '#ffe9cf', 0, 0.014, 0, { seg: 20 });
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * TAU;
    flatRing(bag, 1.37, 1.53, a + 0.04, TAU / 8 - 0.08, i % 2 === 0 ? '#ffd8c2' : '#bfeee6', 0, 0.0292, 0, 5);
  }
  flatRing(bag, 0.55, 1.24, 0, TAU, '#fff5e5', 0, 0.0294, 0, 20);

  // Low bowl wall: rounded stone torus so the water sits shallow and clear
  // (well below a small hole's disk when it rolls across the basin).
  bag.torus(1.38, 0.15, stone, 0, 0.115, 0, { rx: Math.PI / 2, tubular: 24, radial: 7 });
  bag.torus(1.5, 0.036, gold, 0, 0.115, 0, { rx: Math.PI / 2, tubular: 24, radial: 5 });
  bag.torus(1.38, 0.036, pink, 0, 0.248, 0, { rx: Math.PI / 2, tubular: 22, radial: 5 });
  // 8 pastel bollard studs around the rim wall.
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * TAU + 0.39;
    bag.sphere(0.07, i % 2 === 0 ? mint : pink, Math.cos(a) * 1.46, 0.15, Math.sin(a) * 1.46, { detail: 0, sz: 0.85 });
  }

  // Shallow water discs, max height 0.046.
  bag.cyl(1.27, 1.27, 0.016, water, 0, 0.032, 0, { seg: 20 });
  bag.cyl(0.98, 0.98, 0.004, waterLight, 0, 0.041, 0, { seg: 18 });
  bag.cyl(0.64, 0.64, 0.004, '#b4f5f8', 0, 0.043, 0, { seg: 16 });
  flatRing(bag, 0.74, 0.775, 0.2, 1.1, waterFoam, 0, 0.0452, 0, 12);
  flatRing(bag, 0.74, 0.775, 3.4, 0.9, waterFoam, 0, 0.0452, 0, 12);
  flatRing(bag, 1.08, 1.11, 4.3, 0.8, '#d6faff', 0, 0.0452, 0, 10);
  flatRing(bag, 1.08, 1.11, 1.4, 0.75, '#d6faff', 0, 0.0452, 0, 10);

  // Three mini lily pads with blossoms floating in the basin ring.
  const pads: Array<[number, number, string, string]> = [
    [2.35, 1.04, '#6bd98a', pink],
    [5.55, 1.07, '#7de08e', '#fff7ec'],
    [0.7, 1.08, '#5fcf7a', '#ffe066'],
  ];
  for (const [a, r, leaf, blossom] of pads) {
    const px = Math.cos(a) * r;
    const pz = Math.sin(a) * r;
    bag.cyl(0.135, 0.135, 0.02, leaf, px, 0.052, pz, { seg: 8 });
    addFlower(bag, px, 0.075, pz, blossom, '#ffe066', 0.085, 5);
  }

  // Layered central pedestal.
  bag.cyl(0.42, 0.48, 0.14, stone, 0, 0.11, 0, { seg: 14 });
  bag.cyl(0.32, 0.39, 0.15, stoneShade, 0, 0.245, 0, { seg: 12 });
  bag.torus(0.35, 0.045, mint, 0, 0.322, 0, { rx: Math.PI / 2, tubular: 16, radial: 5 });
  bag.cyl(0.2, 0.27, 0.42, stone, 0, 0.52, 0, { seg: 12 });
  bag.torus(0.245, 0.045, gold, 0, 0.66, 0, { rx: Math.PI / 2, tubular: 16, radial: 5 });
  bag.cyl(0.35, 0.22, 0.14, stoneShade, 0, 0.77, 0, { seg: 14 });

  // Upper shallow bowl.
  bag.cyl(0.79, 0.32, 0.22, stone, 0, 0.92, 0, { seg: 18 });
  bag.torus(0.79, 0.055, gold, 0, 1.025, 0, { rx: Math.PI / 2, tubular: 22, radial: 6 });
  bag.cyl(0.71, 0.71, 0.012, water, 0, 1.036, 0, { seg: 18 });
  bag.cyl(0.49, 0.49, 0.004, waterLight, 0, 1.043, 0, { seg: 14 });
  flatRing(bag, 0.26, 0.295, 0.5, 1.1, waterFoam, 0, 1.0465, 0, 10);
  flatRing(bag, 0.26, 0.295, 3.55, 0.9, waterFoam, 0, 1.0465, 0, 10);
  // Little scalloped motif under the bowl.
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * TAU;
    bag.sphere(0.085, i % 2 === 0 ? pink : mint, Math.cos(a) * 0.55, 0.86, Math.sin(a) * 0.55, {
      detail: 0,
      sy: 0.65,
      sz: 0.8,
      ry: -a,
    });
  }

  // Nozzle + toy water jet.
  bag.cyl(0.13, 0.21, 0.2, stoneShade, 0, 1.11, 0, { seg: 10 });
  bag.cyl(0.06, 0.09, 0.42, '#9deff8', 0, 1.42, 0, { seg: 8 });
  bag.sphere(0.19, '#a8f2fa', 0, 1.62, 0, { detail: 1, sy: 1.08 });
  bag.sphere(0.13, '#d8fbff', 0, 1.84, 0, { detail: 1 });
  bag.sphere(0.075, '#ffffff', 0, 1.99, 0, { detail: 0 });
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * TAU + 0.2;
    const r = 0.27 + (i % 2) * 0.06;
    bag.sphere(0.062 + (i % 2) * 0.016, i % 2 === 0 ? '#e2fdff' : '#a9f2fa', Math.cos(a) * r, 1.58 + (i % 3) * 0.11, Math.sin(a) * r, {
      detail: 0,
    });
  }

  // Four arcing spill streams from the upper bowl into the basin.
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * TAU + Math.PI / 4;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    const pts: V3[] = [
      [ca * 0.74, 1.02, sa * 0.74],
      [ca * 0.9, 0.9, sa * 0.9],
      [ca * 1.0, 0.66, sa * 1.0],
      [ca * 1.04, 0.36, sa * 1.04],
      [ca * 1.03, 0.1, sa * 1.03],
    ];
    for (let k = 0; k < pts.length - 1; k++) bag.beam(pts[k], pts[k + 1], 0.026, '#c5f6fc', 5);
    for (let k = 1; k < pts.length - 1; k++) {
      bag.sphere(0.046 + (k === 2 ? 0.01 : 0), '#e0fcff', pts[k][0], pts[k][1], pts[k][2], { detail: 0 });
    }
    bag.sphere(0.06, waterFoam, pts[4][0], 0.075, pts[4][2], { detail: 0, sy: 0.55 });
  }
}

// ---------------------------------------------------------------------------
// 3. Market stall (length 2.4, width 1.6, size 1.35)
// ---------------------------------------------------------------------------

function buildMarketStall(bag: GeoBag, def: EntityDef): void {
  const main = hex(def.color, '#ff8b72');
  const cream = hex(def.color2, '#fff3dc');
  const accent = hex(def.accent, '#43c9c4');
  const wood = '#d99a5b';
  const woodDark = '#b97a42';
  const woodLight = '#f0c98e';
  const leaf = '#4fc76a';

  // Thin striped ground mat (kept below the hole disk).
  bag.box(2.28, 0.02, 1.4, '#f7e2c0', 0, 0.01, 0);
  for (let i = 0; i < 6; i++) {
    bag.box(0.2, 0.004, 1.3, i % 2 === 0 ? main : accent, -0.95 + i * 0.38, 0.022, 0);
  }

  // Four timber posts.
  const postXs = [-1.1, 1.1];
  for (const x of postXs) {
    bag.box(0.09, 1.94, 0.09, woodLight, x, 0.99, -0.64);
    bag.box(0.09, 1.66, 0.09, woodLight, x, 0.85, 0.64);
    bag.sphere(0.07, accent, x, 1.69, 0.64, { detail: 0 });
  }
  // Top beams under the canopy.
  bag.box(2.2, 0.055, 0.07, wood, 0, 1.955, -0.64);
  bag.box(2.2, 0.055, 0.07, wood, 0, 1.705, 0.64);

  // Back display wall + two shelves.
  bag.rbox(2.16, 0.94, 0.08, 0.04, cream, 0, 1.12, -0.68, {}, 1);
  bag.box(2.08, 0.07, 0.035, accent, 0, 1.53, -0.635);
  bag.box(1.98, 0.055, 0.22, woodLight, 0, 1.12, -0.56);
  bag.box(1.98, 0.055, 0.22, woodLight, 0, 1.41, -0.56);
  // Shelf goods: jam jars on the low shelf, fruit baskets on the high shelf.
  const jarCols = ['#ffd166', '#ff9fb8', '#8be0c0', '#ffb36b'];
  for (let i = 0; i < 4; i++) {
    const x = -0.72 + i * 0.29;
    bag.cyl(0.075, 0.08, 0.17, jarCols[i], x, 1.235, -0.55, { seg: 8 });
    bag.cyl(0.085, 0.085, 0.045, cream, x, 1.345, -0.55, { seg: 8 });
    bag.cyl(0.06, 0.06, 0.02, i % 2 === 0 ? cream : '#fff1c1', x, 1.376, -0.55, { seg: 8 });
  }
  for (let i = 0; i < 2; i++) {
    const x = 0.28 + i * 0.42;
    bag.cyl(0.14, 0.11, 0.13, woodLight, x, 1.5, -0.54, { seg: 10 });
    bag.sphere(0.075, i === 0 ? '#ff8a5c' : '#ff5a6e', x - 0.04, 1.59, -0.54, { detail: 0 });
    bag.sphere(0.07, i === 0 ? '#ffe066' : '#8bd86b', x + 0.06, 1.585, -0.52, { detail: 0 });
  }

  // Counter body raised on four short legs (open space underneath keeps the
  // stall light and lets a small hole peek out when rolling across it).
  for (const sx of [-1, 1]) for (const sz of [0.18, 0.62]) {
    bag.box(0.11, 0.3, 0.11, woodDark, sx * 0.92, 0.15, sz);
  }
  bag.rbox(2.0, 0.56, 0.54, 0.07, wood, 0, 0.58, 0.4, {}, 1);
  for (let i = 0; i < 8; i++) {
    const x = -0.875 + (1.75 / 8) * (i + 0.5);
    bag.box(0.212, 0.46, 0.025, i % 2 === 0 ? main : cream, x, 0.57, 0.68);
  }
  bag.rbox(2.06, 0.09, 0.64, 0.04, '#fff1d6', 0, 0.89, 0.4, {}, 1);
  bag.box(1.64, 0.045, 0.035, woodDark, 0, 0.33, 0.686);
  // Round fruit emblem on the counter front (no text).
  bag.cyl(0.18, 0.18, 0.025, cream, 0, 0.57, 0.706, { rx: Math.PI / 2, seg: 14 });
  bag.cyl(0.12, 0.12, 0.03, '#ffa33d', 0, 0.56, 0.718, { rx: Math.PI / 2, seg: 12 });
  addLeaf(bag, 0.07, 0.7, 0.722, leaf, 0.07, 0.5);
  // Side emblem (+X face).
  bag.cyl(0.17, 0.17, 0.028, cream, 1.01, 0.58, 0.34, { rz: -Math.PI / 2, seg: 12 });
  bag.cyl(0.11, 0.11, 0.032, accent, 1.026, 0.58, 0.34, { rz: -Math.PI / 2, seg: 10 });
  bag.sphere(0.045, '#ffe066', 1.044, 0.58, 0.34, { detail: 0 });

  // Striped awning sloping toward +Z, with a scalloped valance.
  const stripes = 8;
  const stripeW = 2.4 / stripes;
  for (let i = 0; i < stripes; i++) {
    const x = -1.2 + stripeW * (i + 0.5);
    const col = i % 2 === 0 ? main : cream;
    bag.box(stripeW - 0.006, 0.07, 1.56, col, x, 1.88, 0, { rx: 0.22 });
    bag.box(stripeW - 0.012, 0.18, 0.045, col, x, 1.6, 0.742);
    bag.sphere(0.145, col, x, 1.55, 0.742, { detail: 0, sy: 0.72, sz: 0.3 });
  }
  // Slim cream trim along the awning's two side edges.
  for (const x of [-1.185, 1.185]) {
    bag.box(0.045, 0.085, 1.56, cream, x, 1.88, 0, { rx: 0.22 });
  }

  // Three fruit crates on the counter.
  const crates: Array<{ x: number; fruits: Array<[number, number, number, number, string]> }> = [
    {
      x: -0.62,
      fruits: [
        [-0.14, 0.11, -0.07, 0.115, '#ff5a6e'],
        [0.03, 0.13, 0.04, 0.12, '#ff6f7f'],
        [0.16, 0.1, -0.08, 0.105, '#ff5a6e'],
        [-0.03, 0.09, -0.13, 0.1, '#ff7f8f'],
        [-0.09, 0.1, 0.14, 0.1, '#ff5a6e'],
      ],
    },
    {
      x: 0,
      fruits: [
        [-0.14, 0.11, 0.03, 0.115, '#ffa33d'],
        [0.03, 0.12, -0.08, 0.115, '#ffb347'],
        [0.16, 0.09, 0.07, 0.1, '#ffe066'],
        [-0.04, 0.1, 0.14, 0.105, '#ffa33d'],
        [0.08, 0.08, 0.15, 0.09, '#ffe066'],
      ],
    },
    {
      x: 0.62,
      fruits: [
        [-0.15, 0.1, -0.06, 0.11, '#8bd86b'],
        [-0.02, 0.12, 0.06, 0.115, '#b79cff'],
        [0.13, 0.1, 0.04, 0.11, '#8bd86b'],
        [0.07, 0.11, -0.11, 0.105, '#b79cff'],
        [-0.07, 0.08, 0.14, 0.09, '#ffb347'],
      ],
    },
  ];
  for (const crate of crates) {
    bag.box(0.54, 0.15, 0.4, woodLight, crate.x, 0.99, 0.39);
    bag.box(0.58, 0.045, 0.44, wood, crate.x, 1.06, 0.39);
    for (const [fx, fy, fz, fr, col] of crate.fruits) {
      bag.sphere(fr, col, crate.x + fx, 1.03 + fy, 0.39 + fz, { detail: 0, sy: 0.94 });
    }
  }
  // Little green leaves / stems on the fruit heaps.
  addLeaf(bag, -0.61, 1.2, 0.36, leaf, 0.07, 0.4);
  addLeaf(bag, 0.58, 1.19, 0.44, leaf, 0.075, 1.3);
  addLeaf(bag, 0.08, 1.17, 0.46, leaf, 0.065, 0.7);
}

// ---------------------------------------------------------------------------
// 4. Fruit crate (width 0.82, size 0.5)
// ---------------------------------------------------------------------------

function buildFruitCrate(bag: GeoBag, def: EntityDef): void {
  const fruitA = hex(def.color, '#ff9f43');
  const fruitB = hex(def.color2, '#ff5a6e');
  const wood = '#e2a35f';
  const woodLight = '#f2c486';
  const woodDark = '#b97a42';
  const leaf = '#4fc76a';

  // Slatted crate, overall footprint 0.82 x 0.82.
  bag.box(0.70, 0.06, 0.70, woodDark, 0, 0.04, 0);
  bag.box(0.72, 0.27, 0.72, '#a86a3d', 0, 0.2, 0);
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    bag.box(0.08, 0.35, 0.08, wood, sx * 0.36, 0.2, sz * 0.36);
  }
  for (const y of [0.135, 0.305]) {
    for (const s of [-1, 1]) {
      bag.box(0.74, 0.085, 0.032, y > 0.2 ? wood : woodLight, 0, y, s * 0.394);
      bag.box(0.032, 0.085, 0.74, y > 0.2 ? woodLight : wood, s * 0.394, y, 0);
    }
  }
  // Corner braces.
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    bag.box(0.095, 0.045, 0.095, woodDark, sx * 0.365, 0.365, sz * 0.365);
  }

  // Heaped fruit, readable from the isometric camera (+X/+Z).
  const fruits: Array<[number, number, number, number, string, number]> = [
    [0.02, 0.46, 0.01, 0.16, fruitA, 1],
    [-0.19, 0.45, 0.13, 0.13, fruitB, 1],
    [0.2, 0.45, 0.16, 0.125, '#8bd86b', 1],
    [-0.13, 0.44, -0.17, 0.12, '#ffe066', 0],
    [0.16, 0.44, -0.18, 0.12, fruitB, 0],
  ];
  for (const [x, y, z, r, col, detail] of fruits) {
    bag.sphere(r, col, x, y, z, {
      detail,
      sx: col === '#ffe066' ? 1.22 : 1,
      sy: 0.92,
      sz: col === '#ffe066' ? 0.88 : 0.96,
    });
  }
  // Grape cluster tucked at the front-right.
  const grapes: Array<[number, number, number]> = [
    [0.28, 0.35, 0.27],
    [0.34, 0.38, 0.23],
    [0.24, 0.4, 0.2],
    [0.32, 0.44, 0.27],
    [0.21, 0.33, 0.27],
  ];
  for (const [x, y, z] of grapes) bag.sphere(0.058, '#b79cff', x, y, z, { detail: 0 });
  // Stems and leaves.
  bag.cyl(0.013, 0.013, 0.08, '#7a5434', 0.02, 0.63, 0.01, { seg: 5, rz: 0.25 });
  addLeaf(bag, 0.12, 0.6, 0.02, leaf, 0.085, 0.35);
  addLeaf(bag, -0.06, 0.585, 0.07, '#6ed58a', 0.065, -0.5);
  bag.cyl(0.012, 0.012, 0.07, '#7a5434', -0.18, 0.57, 0.14, { seg: 5, rz: -0.2 });
  addLeaf(bag, -0.25, 0.55, 0.16, leaf, 0.06, 1.2);
}

// ---------------------------------------------------------------------------
// 5. Picnic basket (width 0.85, size 0.5)
// ---------------------------------------------------------------------------

function buildPicnicBasket(bag: GeoBag, def: EntityDef): void {
  const wicker = '#e2aa63';
  const wickerDark = '#c98b4a';
  const wickerLight = '#f1c582';
  const clothRed = hex(def.color, '#ff6b7a');
  const clothCream = hex(def.color2, '#fff3dc');
  const leaf = '#4fc76a';

  // Stacked wicker bands form the rounded basket body, 0.85 wide.
  bag.rbox(0.76, 0.1, 0.48, 0.1, wickerDark, 0, 0.1, 0, {}, 1);
  bag.rbox(0.82, 0.12, 0.54, 0.12, wicker, 0, 0.21, 0, {}, 1);
  bag.rbox(0.84, 0.12, 0.56, 0.12, wickerDark, 0, 0.33, 0, {}, 1);
  bag.rbox(0.85, 0.06, 0.58, 0.08, wickerLight, 0, 0.4, 0, {}, 1);
  // Short weave ribs on the visible +Z / +X faces and matching back/left sides.
  for (let i = 0; i < 5; i++) {
    const x = -0.28 + i * 0.14;
    bag.box(0.032, 0.22, 0.02, i % 2 === 0 ? wickerLight : '#d79c59', x, 0.225, 0.278);
    bag.box(0.032, 0.22, 0.02, i % 2 === 0 ? wickerLight : '#d79c59', x, 0.225, -0.278);
  }
  for (let i = 0; i < 3; i++) {
    const z = -0.15 + i * 0.15;
    bag.box(0.02, 0.22, 0.032, i % 2 === 0 ? wickerLight : '#d79c59', 0.418, 0.225, z);
    bag.box(0.02, 0.22, 0.032, i % 2 === 0 ? wickerLight : '#d79c59', -0.418, 0.225, z);
  }
  // Darker interior lip under the folded rim.
  bag.box(0.76, 0.035, 0.48, '#a86a3d', 0, 0.43, 0);

  // Gingham picnic cloth visible inside and hanging over the front edge.
  for (let row = 0; row < 2; row++) {
    for (let col = 0; col < 5; col++) {
      const c = (row + col) % 2 === 0 ? clothRed : clothCream;
      bag.box(0.12, 0.018, 0.1, c, -0.26 + col * 0.13, 0.442, 0.02 + row * 0.105);
    }
  }
  // Draped cloth flap over the +Z rim.
  for (let col = 0; col < 4; col++) {
    const c = col % 2 === 0 ? clothRed : clothCream;
    bag.box(0.11, 0.12, 0.022, c, -0.05 + col * 0.11, 0.37, 0.292);
    bag.box(0.11, 0.075, 0.022, col % 2 === 0 ? clothCream : clothRed, -0.05 + col * 0.11, 0.3, 0.297);
  }

  // Goodies peeking out: baguette, apples and a small green bottle.
  bag.rbox(0.14, 0.48, 0.14, 0.06, '#e2a75f', 0.19, 0.58, -0.04, { rz: -0.24, rx: 0.1 }, 1);
  bag.rbox(0.15, 0.055, 0.15, 0.025, '#f0bd77', 0.138, 0.69, -0.02, { rz: -0.24, rx: 0.1 }, 1);
  bag.rbox(0.14, 0.05, 0.145, 0.025, '#cb8f4a', 0.235, 0.57, -0.055, { rz: -0.24, rx: 0.1 }, 1);
  bag.sphere(0.11, '#ff5a6e', -0.16, 0.51, 0.07, { detail: 1, sy: 0.92 });
  bag.sphere(0.085, '#ff7f8f', -0.02, 0.5, -0.14, { detail: 1, sy: 0.92 });
  bag.sphere(0.07, '#ffe066', 0.07, 0.5, 0.13, { detail: 0 });
  bag.cyl(0.012, 0.012, 0.08, '#7a5434', -0.16, 0.625, 0.07, { seg: 5, rz: 0.2 });
  addLeaf(bag, -0.23, 0.61, 0.08, leaf, 0.065, 0.4);
  bag.cyl(0.045, 0.055, 0.22, '#58bf7a', -0.29, 0.53, -0.12, { seg: 8 });
  bag.cyl(0.032, 0.045, 0.13, '#4aa96a', -0.31, 0.68, -0.12, { seg: 6 });
  bag.sphere(0.034, '#ffe066', -0.31, 0.76, -0.12, { detail: 0 });

  // Open lid hinged at the back; cream inner lining faces the camera.
  bag.rbox(0.8, 0.065, 0.46, 0.08, '#e7b06a', 0, 0.66, -0.14, { rx: -0.82 }, 1);
  bag.rbox(0.72, 0.022, 0.37, 0.05, '#f6d9a6', 0, 0.624, -0.104, { rx: -0.82 }, 1);
  // Small checkered cloth patch on the lid's outer face.
  bag.box(0.16, 0.03, 0.16, clothRed, -0.18, 0.7, -0.18, { rx: -0.82, ry: 0.1 });

  // One arched swing handle with a red cloth grip wrap.
  addArch(bag, false, 0.07, 0.39, 0.34, 0.44, wickerDark, 0.036);
  bag.box(0.17, 0.082, 0.082, clothRed, 0, 0.838, 0.07);
  bag.box(0.035, 0.086, 0.086, clothCream, -0.045, 0.838, 0.07);
  bag.box(0.035, 0.086, 0.086, clothCream, 0.045, 0.838, 0.07);
}

// ---------------------------------------------------------------------------
// 6. Beach ball (diameter 0.66, size 0.38)
// ---------------------------------------------------------------------------

function buildBeachBall(bag: GeoBag, def: EntityDef): void {
  const c1 = hex(def.color, '#ff6b7a');
  const c2 = hex(def.color2, '#ffd166');
  const c3 = hex(def.accent, '#6fd3ff');
  const palette = [c1, '#fff7ec', c3, c2, '#b79cff', '#8be8b0', '#ff9f6b', '#ff8fb1'];
  const r = 0.33;
  const panels = palette.length;
  for (let i = 0; i < panels; i++) {
    const phi = (i / panels) * TAU;
    const geo = new THREE.SphereGeometry(r, 2, 9, phi, TAU / panels);
    bag.add(geo, palette[i], 0, r, 0);
  }
  // White polar caps slightly proud of the panels.
  bag.add(new THREE.SphereGeometry(r + 0.002, 12, 2, 0, TAU, 0, 0.36), '#fff8ec', 0, r, 0);
  bag.add(new THREE.SphereGeometry(r + 0.002, 12, 2, 0, TAU, Math.PI - 0.36, 0.36), '#fff8ec', 0, r, 0);
  // Small white valve button on top.
  bag.cyl(0.045, 0.05, 0.014, '#eef4f8', 0, r + 0.329, 0, { seg: 10 });
  bag.cyl(0.022, 0.022, 0.018, '#c3d0db', 0, r + 0.339, 0, { seg: 8 });
}

// ---------------------------------------------------------------------------
// 7. Skateboard (length 1.0, width 0.34, size 0.48)
// ---------------------------------------------------------------------------

function buildSkateboard(bag: GeoBag, def: EntityDef): void {
  const deck = hex(def.color, '#ff8b72');
  const cream = hex(def.color2, '#fff3d4');
  const accent = hex(def.accent, '#36c8c8');
  const maple = '#d99a5b';
  const metal = '#b8c4d2';

  // Wheels + trucks.
  const wheelR = 0.072;
  for (const x of [-0.32, 0.32]) {
    bag.cyl(0.022, 0.022, 0.29, metal, x, wheelR, 0, { rx: Math.PI / 2, seg: 6 });
    bag.box(0.075, 0.09, 0.13, '#9fb2c4', x, 0.115, 0);
    bag.rbox(0.13, 0.03, 0.16, 0.015, metal, x, 0.145, 0, {}, 1);
    for (const z of [-0.135, 0.135]) {
      bag.cyl(wheelR, wheelR, 0.068, '#ffe066', x, wheelR, z, { rx: Math.PI / 2, seg: 12 });
      bag.cyl(0.036, 0.036, 0.074, accent, x, wheelR, z, { rx: Math.PI / 2, seg: 8 });
      bag.cyl(0.018, 0.018, 0.08, '#334f6e', x, wheelR, z, { rx: Math.PI / 2, seg: 6 });
    }
  }

  // Maple underside layer + colorful top deck (pill shape, upturned kicktails).
  bag.add(pillGeometry(0.31, 0.022, 0.66), maple, 0, 0.168, 0);
  bag.add(pillGeometry(0.32, 0.05, 0.68), deck, 0, 0.198, 0);
  bag.add(pillGeometry(0.31, 0.05, 0.27), deck, 0.377, 0.222, 0, { rz: 0.42 });
  bag.add(pillGeometry(0.31, 0.05, 0.27), deck, -0.377, 0.222, 0, { rz: -0.42 });

  // Deck graphics: cream center band, teal diamond and small dots.
  bag.box(0.46, 0.006, 0.11, cream, 0, 0.226, 0);
  bag.box(0.115, 0.008, 0.115, accent, 0, 0.229, 0, { ry: Math.PI / 4 });
  bag.sphere(0.032, '#ffe066', 0, 0.236, 0, { detail: 0, sy: 0.4 });
  bag.box(0.055, 0.006, 0.1, accent, -0.26, 0.226, 0);
  bag.box(0.055, 0.006, 0.1, accent, 0.26, 0.226, 0);
  // Small cream stripes on the kicktails.
  bag.box(0.14, 0.006, 0.085, cream, 0.411, 0.268, 0, { rz: 0.42 });
  bag.box(0.14, 0.006, 0.085, cream, -0.411, 0.268, 0, { rz: -0.42 });
}

// ---------------------------------------------------------------------------
// 8. Mailbox (width 0.6, size 0.6)
// ---------------------------------------------------------------------------

function buildMailbox(bag: GeoBag, def: EntityDef): void {
  const body = hex(def.color, '#4cc9f0');
  const trim = hex(def.color2, '#fff1d6');
  const flagCol = hex(def.accent, '#ff5a5a');
  const wood = '#f1c88d';
  const woodDark = '#c98a54';
  const gold = '#ffd166';

  // Post, bracket and base.
  bag.rbox(0.28, 0.07, 0.28, 0.04, woodDark, 0, 0.075, 0, {}, 1);
  bag.rbox(0.17, 0.62, 0.17, 0.045, wood, 0, 0.4, 0, {}, 1);
  bag.rbox(0.38, 0.085, 0.24, 0.04, woodDark, 0, 0.7, 0, {}, 1);
  bag.box(0.19, 0.055, 0.19, '#fff1d6', 0, 0.52, 0);

  // Arched mailbox body: flat-bottomed box + half-round roof cylinder along X.
  bag.rbox(0.52, 0.22, 0.35, 0.065, body, 0, 0.77, 0, {}, 1);
  bag.cyl(0.175, 0.175, 0.52, body, 0, 0.86, 0, { rz: Math.PI / 2, seg: 14 });
  // Cream band and teal pin stripe on the +Z side.
  bag.box(0.52, 0.075, 0.024, trim, 0, 0.79, 0.18);
  bag.box(0.52, 0.028, 0.024, lighten(body, 0.35), 0, 0.71, 0.18);

  // Front door (+X): cream arch frame, inset colored panel and knob.
  bag.box(0.026, 0.22, 0.385, trim, 0.27, 0.77, 0);
  bag.cyl(0.195, 0.195, 0.026, trim, 0.27, 0.86, 0, { rz: Math.PI / 2, seg: 14 });
  bag.box(0.012, 0.15, 0.27, lighten(body, 0.18), 0.288, 0.77, 0);
  bag.cyl(0.145, 0.145, 0.012, lighten(body, 0.18), 0.288, 0.86, 0, { rz: Math.PI / 2, seg: 12 });
  bag.sphere(0.032, gold, 0.302, 0.82, 0, { detail: 0 });
  // Rear trim cap (-X), giving the full 0.6 width.
  bag.box(0.02, 0.22, 0.36, trim, -0.268, 0.77, 0);
  bag.cyl(0.185, 0.185, 0.02, trim, -0.268, 0.86, 0, { rz: Math.PI / 2, seg: 12 });

  // Mail slot on the +Z side with a cream envelope poking out.
  bag.box(0.25, 0.05, 0.024, '#253550', 0.01, 0.87, 0.178);
  bag.rbox(0.215, 0.165, 0.018, 0.015, '#fff8e8', 0.05, 0.945, 0.222, { rx: 0.5, rz: -0.08 }, 1);
  bag.box(0.05, 0.05, 0.008, '#ff7a8a', 0.105, 0.983, 0.238, { rx: 0.5, rz: -0.08 });

  // Classic red flag on the +Z side.
  bag.sphere(0.052, gold, -0.21, 0.82, 0.19, { detail: 0 });
  bag.beam([-0.21, 0.82, 0.19], [-0.21, 1.1, 0.19], 0.024, flagCol, 6);
  bag.rbox(0.18, 0.125, 0.035, 0.028, flagCol, -0.128, 1.085, 0.19, {}, 1);
  bag.box(0.13, 0.028, 0.03, '#ff8a7a', -0.128, 1.085, 0.198);

  // Small flower tuft at the post base.
  bag.sphere(0.09, '#59cc72', 0.18, 0.1, 0.14, { detail: 0, sy: 0.65, sx: 1.1 });
  bag.sphere(0.08, '#6ed58a', -0.17, 0.095, 0.12, { detail: 0, sy: 0.65, sx: 1.1 });
  addFlower(bag, 0.2, 0.16, 0.16, '#ff9cc2', '#ffe066', 0.075, 5);
  addFlower(bag, -0.2, 0.15, 0.13, '#fff7ec', '#ffd166', 0.065, 5);
}

// ---------------------------------------------------------------------------
// 9. Ice-cream cart (length 1.8, width 1.2, size 1.15)
// ---------------------------------------------------------------------------

function buildIceCart(bag: GeoBag, def: EntityDef): void {
  const body = hex(def.color, '#ff9cc2');
  const cream = hex(def.color2, '#fff3dc');
  const mint = hex(def.accent, '#6fe0cf');
  const dark = '#334f6e';
  const wood = '#e2a35b';
  const cherry = '#ff5a6e';

  // Chassis + four chunky wheels.
  bag.rbox(1.38, 0.12, 0.9, 0.05, dark, 0.04, 0.37, 0, {}, 1);
  bag.rbox(1.44, 0.06, 0.94, 0.03, cream, 0.04, 0.3, 0, {}, 1);
  for (const x of [-0.42, 0.5]) {
    for (const z of [-0.49, 0.49]) {
      bag.cyl(0.235, 0.235, 0.12, dark, x, 0.235, z, { rx: Math.PI / 2, seg: 14 });
      bag.cyl(0.11, 0.11, 0.132, cream, x, 0.235, z, { rx: Math.PI / 2, seg: 10 });
      bag.cyl(0.055, 0.055, 0.142, mint, x, 0.235, z, { rx: Math.PI / 2, seg: 8 });
    }
  }

  // Pastel freezer body + trim bands.
  bag.rbox(1.36, 0.7, 0.92, 0.14, body, 0.05, 0.85, 0, {}, 2);
  bag.box(1.39, 0.12, 0.95, cream, 0.05, 0.54, 0);
  bag.box(1.385, 0.055, 0.94, mint, 0.05, 0.64, 0);
  // Rounded counter slab.
  bag.rbox(1.5, 0.09, 1.02, 0.045, cream, 0.05, 1.24, 0, {}, 1);

  // Front (+Z) serving panel with a little 3D ice-cream emblem (no text).
  bag.rbox(1.06, 0.36, 0.045, 0.08, cream, 0.1, 0.94, 0.466, {}, 1);
  bag.box(0.9, 0.26, 0.035, mint, 0.1, 0.94, 0.492);
  bag.add(new THREE.ConeGeometry(0.1, 0.19, 8), wood, 0.1, 0.88, 0.53, { rz: Math.PI, sz: 0.55 });
  bag.sphere(0.092, '#fff0f6', 0.1, 0.995, 0.535, { detail: 1, sy: 0.85, sz: 0.6 });
  bag.sphere(0.036, cherry, 0.1, 1.085, 0.545, { detail: 0, sz: 0.6 });
  bag.sphere(0.032, '#ffe066', -0.22, 1.01, 0.512, { detail: 0, sz: 0.4 });
  bag.sphere(0.028, '#ff8fb1', 0.39, 0.87, 0.512, { detail: 0, sz: 0.4 });
  bag.sphere(0.026, '#fff7ec', -0.12, 0.82, 0.512, { detail: 0, sz: 0.4 });

  // Short-end (+X) pastel panel.
  bag.box(0.04, 0.36, 0.64, cream, 0.733, 0.95, 0);
  bag.box(0.032, 0.3, 0.55, mint, 0.752, 0.95, 0);
  bag.sphere(0.06, '#fff0f6', 0.772, 1.0, 0.12, { detail: 0, sz: 0.3 });
  bag.sphere(0.05, '#ffe066', 0.772, 0.9, -0.08, { detail: 0, sz: 0.3 });
  bag.sphere(0.045, body, 0.772, 1.03, -0.14, { detail: 0, sz: 0.3 });

  // Canopy posts and slim crossbars.
  for (const x of [-0.64, 0.76]) {
    for (const z of [-0.45, 0.45]) {
      bag.box(0.075, 0.56, 0.075, cream, x, 1.56, z);
    }
  }
  bag.box(1.44, 0.05, 0.07, cream, 0.07, 1.82, -0.45);
  bag.box(1.44, 0.05, 0.07, cream, 0.07, 1.82, 0.45);

  // Striped canopy roof: 7 pink/cream stripes, scalloped on front and back.
  const roofCenterX = 0.07;
  const roofLen = 1.64;
  const stripes = 7;
  const stripeW = roofLen / stripes;
  for (let i = 0; i < stripes; i++) {
    const x = roofCenterX - roofLen / 2 + stripeW * (i + 0.5);
    const col = i % 2 === 0 ? body : cream;
    bag.box(stripeW - 0.006, 0.08, 1.14, col, x, 1.9, 0);
    for (const z of [-1, 1]) {
      bag.box(stripeW - 0.012, 0.17, 0.04, col, x, 1.795, z * 0.565);
      bag.sphere(0.115, col, x, 1.725, z * 0.558, { detail: 0, sy: 0.72, sz: 0.3 });
    }
  }
  // Mint side trims on the canopy ends.
  for (const x of [roofCenterX - roofLen / 2 + 0.02, roofCenterX + roofLen / 2 - 0.02]) {
    bag.box(0.045, 0.09, 1.14, mint, x, 1.9, 0);
  }

  // Push handle at the -X end.
  bag.beam([-0.63, 1.08, 0.3], [-0.855, 1.24, 0.3], 0.035, cream, 6);
  bag.beam([-0.63, 1.08, -0.3], [-0.855, 1.24, -0.3], 0.035, cream, 6);
  bag.cyl(0.042, 0.042, 0.68, mint, -0.855, 1.24, 0, { rx: Math.PI / 2, seg: 8 });
  bag.sphere(0.055, cream, -0.855, 1.24, 0.34, { detail: 0 });
  bag.sphere(0.055, cream, -0.855, 1.24, -0.34, { detail: 0 });

  // Counter top treats: sundae cups, wafer sticks and a small freezer tub.
  const cups: Array<[number, string, string]> = [
    [-0.32, mint, '#fff0f6'],
    [-0.02, cream, body],
    [0.27, body, '#ffe066'],
  ];
  for (const [x, cupCol, scoopCol] of cups) {
    bag.cyl(0.085, 0.07, 0.14, cupCol, x, 1.355, 0.22, { seg: 10 });
    bag.cyl(0.095, 0.095, 0.025, cream, x, 1.435, 0.22, { seg: 10 });
    bag.sphere(0.105, scoopCol, x, 1.505, 0.22, { detail: 1, sy: 0.85 });
    bag.sphere(0.034, cherry, x, 1.605, 0.22, { detail: 0 });
    bag.beam([x + 0.07, 1.45, 0.26], [x + 0.14, 1.6, 0.3], 0.018, wood, 5);
  }
  bag.box(0.42, 0.16, 0.3, mint, -0.33, 1.37, -0.2);
  bag.box(0.44, 0.04, 0.32, cream, -0.33, 1.47, -0.2);
  bag.sphere(0.045, '#ffd166', -0.33, 1.51, -0.2, { detail: 0, sy: 0.5 });

  // Giant soft-serve cone on the roof.
  const cx = roofCenterX;
  const roofTop = 1.94;
  bag.torus(0.27, 0.03, '#d18f49', cx, roofTop + 0.56, 0, { rx: Math.PI / 2, tubular: 14, radial: 5 });
  bag.cone(0.27, 0.58, wood, cx, roofTop + 0.29, 0, { rx: Math.PI, seg: 10 });
  bag.torus(0.2, 0.022, '#f0c07a', cx, roofTop + 0.2, 0, { rx: Math.PI / 2, tubular: 12, radial: 4 });
  bag.sphere(0.28, '#ffe6ef', cx, roofTop + 0.76, 0, { detail: 1 });
  bag.sphere(0.215, '#a4efe2', cx, roofTop + 1.02, 0.02, { detail: 1, sy: 0.92 });
  bag.sphere(0.085, cherry, cx, roofTop + 1.24, 0.03, { detail: 1, sy: 0.9 });
  bag.beam([cx, roofTop + 1.3, 0.03], [cx + 0.05, roofTop + 1.42, 0.04], 0.016, '#4a9a5f', 5);
  // A few colorful sprinkles on the lower scoop.
  const sprinkleCols = ['#ffd166', '#ff8fb1', '#8be0c0', '#fff7ec'];
  for (let i = 0; i < 5; i++) {
    const a = 0.4 + i * 1.25;
    bag.sphere(0.035, sprinkleCols[i % sprinkleCols.length], cx + Math.cos(a) * 0.23, roofTop + 0.77 + (i % 2) * 0.05, Math.sin(a) * 0.23, {
      detail: 0,
      sx: 1.3,
      sy: 0.65,
    });
  }
}

const BUILDERS: Record<string, (bag: GeoBag, def: EntityDef) => void> = {
  pond: buildPond,
  fountain: buildFountain,
  market_stall: buildMarketStall,
  fruit_crate: buildFruitCrate,
  picnic_basket: buildPicnicBasket,
  beach_ball: buildBeachBall,
  skateboard: buildSkateboard,
  mailbox: buildMailbox,
  ice_cart: buildIceCart,
};

export const DISTRICT_PROP_VARIANTS = Object.keys(BUILDERS);

/** Adds one of the new district prop models to the bag. Returns true when handled. */
export function buildDistrictProp(bag: GeoBag, def: EntityDef): boolean {
  const builder = BUILDERS[def.variant];
  if (!builder) return false;
  builder(bag, def);
  return true;
}
