import type { EntityDef } from '../sim/types';
import { GeoBag } from './geom';
import { indexOfId, lighten } from './viewKit';

const FRAME = '#fff4e0';
const CREAM = '#fff6e6';
const GLASS_DARK = '#2f5079';
const GLASS_MID = '#3f6b93';
const GLASS_LIT = '#ffe2a0';
const GLASS_SHEEN = '#8fd2f2';
const GOLD = '#ffd86b';
const BUSH_A = '#59cc72';
const BUSH_B = '#46c47a';

// ---------------------------------------------------------------------------
// Shared small facade/planter helpers for the two rebuilt landmark buildings.
// Everything is emitted into one GeoBag so the view stays a single merged mesh.
// ---------------------------------------------------------------------------

function addPaneZ(
  bag: GeoBag,
  x: number,
  y: number,
  faceZ: number,
  dir: number,
  w: number,
  h: number,
  glass: string,
  frame = FRAME,
): void {
  const s = dir < 0 ? -1 : 1;
  bag.box(w + 0.16, h + 0.16, 0.10, frame, x, y, faceZ + s * 0.02);
  bag.box(w, h, 0.06, glass, x, y, faceZ + s * 0.075);
  bag.box(w + 0.22, 0.07, 0.14, frame, x, y - h / 2 - 0.085, faceZ + s * 0.05);
  bag.box(0.045, h, 0.04, frame, x, y, faceZ + s * 0.12);
  bag.box(w, 0.045, 0.04, frame, x, y, faceZ + s * 0.12);
}

function addPaneX(
  bag: GeoBag,
  faceX: number,
  dir: number,
  y: number,
  z: number,
  w: number,
  h: number,
  glass: string,
  frame = FRAME,
): void {
  const s = dir < 0 ? -1 : 1;
  bag.box(0.10, h + 0.16, w + 0.16, frame, faceX + s * 0.02, y, z);
  bag.box(0.06, h, w, glass, faceX + s * 0.075, y, z);
  bag.box(0.14, 0.07, w + 0.22, frame, faceX + s * 0.05, y - h / 2 - 0.085, z);
  bag.box(0.04, h, 0.045, frame, faceX + s * 0.12, y, z);
  bag.box(0.04, 0.045, w, frame, faceX + s * 0.12, y, z);
}

function addFrontAwning(
  bag: GeoBag,
  cx: number,
  faceZ: number,
  yAttach: number,
  width: number,
  depth: number,
  color: string,
  stripes = 4,
): void {
  const tilt = 0.22;
  const segH = 0.10;
  const cos = Math.cos(tilt);
  const sin = Math.sin(tilt);
  const segW = width / stripes;
  const zc = faceZ - 0.02 + (depth / 2) * cos + (segH / 2) * sin;
  const yc = yAttach - (depth / 2) * sin;
  for (let i = 0; i < stripes; i++) {
    const sx = cx - width / 2 + segW * (i + 0.5);
    bag.box(segW - 0.012, segH, depth, i % 2 === 0 ? color : CREAM, sx, yc, zc, { rx: tilt });
  }
  bag.box(width + 0.12, 0.11, 0.10, FRAME, cx, yAttach + 0.02, faceZ + 0.02);
}

function addWindowBoxZ(
  bag: GeoBag,
  cx: number,
  faceZ: number,
  y: number,
  width: number,
  accent: string,
  seed: number,
): void {
  bag.box(width, 0.12, 0.16, accent, cx, y, faceZ + 0.10);
  for (let k = -1; k <= 1; k++) {
    const px = cx + k * width * 0.30;
    bag.sphere(0.05, k % 2 === 0 ? BUSH_A : BUSH_B, px, y + 0.095, faceZ + 0.10 + (k === 0 ? 0.015 : -0.01), {
      detail: 0,
    });
    if (k !== 0) {
      bag.sphere(0.04, (k + seed) % 2 === 0 ? accent : '#fff1c1', px + 0.025, y + 0.135, faceZ + 0.135, {
        detail: 0,
      });
    }
  }
}

function addWindowBoxX(
  bag: GeoBag,
  faceX: number,
  y: number,
  cz: number,
  width: number,
  accent: string,
  seed: number,
): void {
  bag.box(0.16, 0.12, width, accent, faceX + 0.10, y, cz);
  for (let k = -1; k <= 1; k++) {
    const pz = cz + k * width * 0.30;
    bag.sphere(0.05, k % 2 === 0 ? BUSH_A : BUSH_B, faceX + 0.10 + (k === 0 ? 0.015 : -0.01), y + 0.095, pz, {
      detail: 0,
    });
    if (k !== 0) {
      bag.sphere(0.04, (k + seed) % 2 === 0 ? accent : '#fff1c1', faceX + 0.135, y + 0.135, pz + 0.025, {
        detail: 0,
      });
    }
  }
}

function addGardenBox(
  bag: GeoBag,
  x: number,
  yBase: number,
  z: number,
  width: number,
  depth: number,
  potColor: string,
  accent: string,
  seed: number,
): void {
  const ph = 0.16;
  bag.rbox(width, ph, depth, 0.035, potColor, x, yBase + ph / 2 - 0.006, z, {}, 1);
  const top = yBase + ph - 0.006;
  const r = Math.min(0.14, width * 0.32, depth * 0.45);
  const n = width >= 0.27 ? 3 : 2;
  for (let i = 0; i < n; i++) {
    const t = n === 3 ? i - 1 : i === 0 ? -1 : 1;
    const ox = t * width * (n === 3 ? 0.27 : 0.20);
    const oz = ((i + seed) % 2 === 0 ? -1 : 1) * depth * 0.06;
    bag.sphere(r, i % 2 === 0 ? BUSH_A : BUSH_B, x + ox, top + r * 0.72, z + oz, {
      detail: 1,
      sy: 0.82,
      sz: 0.92,
    });
  }
  for (let k = 0; k < 2; k++) {
    const ox = (k === 0 ? -1 : 1) * width * 0.20;
    const oz = (k === 0 ? 1 : -1) * depth * 0.18;
    bag.sphere(Math.max(0.042, r * 0.55), k === 0 ? accent : '#fff2b0', x + ox, top + r * 1.28, z + oz, {
      detail: 0,
    });
  }
}

// ---------------------------------------------------------------------------
// renewal_terrace — stepped candy-coloured terrace apartment with small balconies,
// roof pergola and planted corner gardens.
// ---------------------------------------------------------------------------

function addTerraceRailsL(
  bag: GeoBag,
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  y: number,
): void {
  const rx0 = x0 + 0.05;
  const rx1 = x1 - 0.05;
  const rz0 = z0 + 0.05;
  const rz1 = z1 - 0.05;
  const yTop = y + 0.30;
  // Top rails: front (+Z) spans full width, right (+X) wraps toward the back.
  bag.box(rx1 - 0.03 - rx0, 0.06, 0.06, FRAME, (rx0 + rx1 - 0.03) / 2, yTop, rz1);
  bag.box(0.06, 0.06, rz1 - rz0, FRAME, rx1, yTop, (rz0 + rz1) / 2);
  const posts: Array<[number, number]> = [
    [rx0, rz1],
    [rx1, rz1],
    [rx1, rz0],
    [(rx0 + rx1) / 2, rz1],
    [rx1, (rz0 + rz1) / 2],
  ];
  for (const [px, pz] of posts) bag.box(0.08, 0.34, 0.08, FRAME, px, y + 0.165, pz);
}

function addTerraceRailsFull(
  bag: GeoBag,
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  y: number,
): void {
  const rx0 = x0 + 0.05;
  const rx1 = x1 - 0.05;
  const rz0 = z0 + 0.05;
  const rz1 = z1 - 0.05;
  const yTop = y + 0.30;
  const xm = (rx0 + rx1) / 2;
  const zm = (rz0 + rz1) / 2;
  bag.box(rx1 - rx0, 0.06, 0.06, FRAME, xm, yTop, rz1);
  bag.box(rx1 - rx0, 0.06, 0.06, FRAME, xm, yTop, rz0);
  bag.box(0.06, 0.06, rz1 - rz0 - 0.06, FRAME, rx1, yTop, zm);
  bag.box(0.06, 0.06, rz1 - rz0 - 0.06, FRAME, rx0, yTop, zm);
  const posts: Array<[number, number]> = [
    [rx0, rz1],
    [rx1, rz1],
    [rx1, rz0],
    [rx0, rz0],
    [xm, rz1],
    [xm, rz0],
    [rx1, zm],
    [rx0, zm],
  ];
  for (const [px, pz] of posts) bag.box(0.08, 0.34, 0.08, FRAME, px, y + 0.165, pz);
}

function addFrontBalcony(
  bag: GeoBag,
  cx: number,
  faceZ: number,
  yTop: number,
  width: number,
  slabColor: string,
  accent: string,
  seed: number,
): void {
  bag.rbox(width, 0.08, 0.24, 0.03, slabColor, cx, yTop - 0.04, faceZ + 0.11, {}, 1);
  const n = Math.max(3, Math.min(7, Math.round(width / 0.18)));
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1) - 0.5;
    bag.box(0.035, 0.24, 0.035, FRAME, cx + t * width * 0.78, yTop + 0.121, faceZ + 0.19);
  }
  bag.box(width, 0.055, 0.06, FRAME, cx, yTop + 0.25, faceZ + 0.215);
  for (const side of [-1, 1]) {
    bag.box(0.05, 0.055, 0.18, FRAME, cx + side * (width / 2 - 0.025), yTop + 0.25, faceZ + 0.095);
  }
  const fbW = Math.max(0.26, width * 0.58);
  bag.box(fbW, 0.11, 0.13, accent, cx, yTop + 0.0525, faceZ + 0.12);
  for (let k = -1; k <= 1; k++) {
    const px = cx + k * fbW * 0.30;
    bag.sphere(0.055, k === 0 ? BUSH_A : BUSH_B, px, yTop + 0.15, faceZ + 0.12 + (k % 2) * 0.018, { detail: 0 });
    if (k !== 0) {
      bag.sphere(0.042, (k + seed) % 2 === 0 ? accent : '#fff1c1', px + 0.02, yTop + 0.19, faceZ + 0.14, {
        detail: 0,
      });
    }
  }
}

function addSideBalcony(
  bag: GeoBag,
  faceX: number,
  cz: number,
  yTop: number,
  width: number,
  slabColor: string,
  accent: string,
  seed: number,
): void {
  bag.rbox(0.24, 0.08, width, 0.03, slabColor, faceX + 0.11, yTop - 0.04, cz, {}, 1);
  const n = Math.max(3, Math.min(7, Math.round(width / 0.18)));
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1) - 0.5;
    bag.box(0.035, 0.24, 0.035, FRAME, faceX + 0.19, yTop + 0.121, cz + t * width * 0.78);
  }
  bag.box(0.06, 0.055, width, FRAME, faceX + 0.215, yTop + 0.25, cz);
  for (const side of [-1, 1]) {
    bag.box(0.18, 0.055, 0.05, FRAME, faceX + 0.095, yTop + 0.25, cz + side * (width / 2 - 0.025));
  }
  const fbW = Math.max(0.26, width * 0.58);
  bag.box(0.13, 0.11, fbW, accent, faceX + 0.12, yTop + 0.0525, cz);
  for (let k = -1; k <= 1; k++) {
    const pz = cz + k * fbW * 0.30;
    bag.sphere(0.055, k === 0 ? BUSH_A : BUSH_B, faceX + 0.12 + (k % 2) * 0.018, yTop + 0.15, pz, { detail: 0 });
    if (k !== 0) {
      bag.sphere(0.042, (k + seed) % 2 === 0 ? accent : '#fff1c1', faceX + 0.14, yTop + 0.19, pz + 0.02, {
        detail: 0,
      });
    }
  }
}

function terraceGlass(seed: number, row: number, col: number, face: number): string {
  const n = (row * 5 + col * 3 + face * 2 + seed) % 8;
  if (n === 0) return GLASS_LIT;
  if (n === 2 || n === 5) return GLASS_DARK;
  return GLASS_MID;
}

export function buildRenewalTerrace(def: EntityDef, bag: GeoBag): void {
  const idx = indexOfId(def.id);
  const w = def.w ?? 4.2;
  const d = def.d ?? 4.1;
  const h = def.h ?? 7.4;
  const body = def.color;
  const roof = def.color2 ?? '#ff8b72';
  const accent = def.accent ?? '#41c9d6';
  const bodyLight = lighten(body, 0.36);
  const slabAlt = lighten(roof, 0.12);

  // Cream stone plinth, seated exactly on the ground.
  bag.rbox(w * 0.90, 0.20, d * 0.88, 0.07, FRAME, 0, 0.10, 0, {}, 2);

  // Four staggered apartment volumes stepping back toward -X/-Z.
  const cx = [0, -0.065 * w, -0.14 * w, -0.20 * w];
  const cz = [0, -0.075 * d, -0.13 * d, -0.17 * d];
  const vw = [0.80 * w, 0.62 * w, 0.46 * w, 0.32 * w];
  const vd = [0.76 * d, 0.60 * d, 0.46 * d, 0.34 * d];
  const bottom = 0.16;
  const wallTop = h - 0.25;
  const span = wallTop - bottom;
  const y1 = bottom + span * 0.27;
  const y2 = bottom + span * 0.52;
  const y3 = bottom + span * 0.77;
  const y4 = wallTop;
  const top = [y1, y2, y3, y4];
  const bot = [bottom, y1, y2, y3];

  for (let i = 0; i < 4; i++) {
    const fh = top[i] - bot[i];
    const radius = Math.max(0.04, Math.min(0.20, vw[i] * 0.12, vd[i] * 0.12, fh * 0.14));
    bag.rbox(vw[i], fh, vd[i], radius, body, cx[i], bot[i] + fh / 2, cz[i], {}, 2);
  }
  // Light candy belt wrapping the ground-floor wall.
  bag.rbox(vw[0] + 0.06, 0.16, vd[0] + 0.06, 0.05, bodyLight, 0, 0.285, 0, {}, 1);

  // Colored roof/terrace slabs with cream railings on the exposed edges.
  for (let i = 0; i < 4; i++) {
    const sw = vw[i] + 0.16;
    const sd = vd[i] + 0.16;
    bag.rbox(sw, 0.14, sd, 0.05, i % 2 === 0 ? roof : slabAlt, cx[i], top[i], cz[i], {}, 1);
    const x0 = cx[i] - sw / 2;
    const x1 = cx[i] + sw / 2;
    const z0 = cz[i] - sd / 2;
    const z1 = cz[i] + sd / 2;
    if (i === 3) addTerraceRailsFull(bag, x0, x1, z0, z1, top[i] + 0.07);
    else addTerraceRailsL(bag, x0, x1, z0, z1, top[i] + 0.07);
  }

  // Ground floor facade (widest volume, centered at origin).
  const groundFaceZ = vd[0] / 2;
  const groundFaceX = vw[0] / 2;
  const doorW = Math.min(0.95, Math.max(0.74, vw[0] * 0.30));
  const doorFrameW = doorW + 0.18;
  const doorH = Math.min(1.55, Math.max(0.82, (y1 - 0.26) * 0.78));
  const doorFrameBottom = 0.20;
  const doorFrameH = doorH + 0.12;
  const doorFrameTop = doorFrameBottom + doorFrameH;
  const doorTop = doorFrameBottom + doorH;
  const zDoor = groundFaceZ;

  // Entrance frame, candy door, glazed panel, knob and stoop.
  bag.box(doorFrameW, doorFrameH, 0.10, FRAME, 0, doorFrameBottom + doorFrameH / 2, zDoor + 0.02);
  bag.box(doorW, doorH, 0.10, accent, 0, doorFrameBottom + doorH / 2, zDoor + 0.065);
  bag.box(doorW * 0.42, doorH * 0.50, 0.06, GLASS_MID, 0, doorFrameBottom + doorH * 0.58, zDoor + 0.12);
  bag.box(0.04, doorH * 0.50, 0.04, FRAME, 0, doorFrameBottom + doorH * 0.58, zDoor + 0.145);
  bag.box(doorW * 0.42, 0.04, 0.04, FRAME, 0, doorFrameBottom + doorH * 0.58, zDoor + 0.145);
  bag.sphere(Math.min(0.055, Math.max(0.035, doorW * 0.06)), GOLD, doorW * 0.28, doorFrameBottom + doorH * 0.44, zDoor + 0.15, {
    detail: 0,
  });
  bag.box(doorFrameW + 0.26, 0.07, 0.22, FRAME, 0, 0.235, zDoor + 0.11);
  bag.box(doorW * 0.78, 0.03, 0.12, accent, 0, 0.285, zDoor + 0.08);
  // Flat candy canopy over the entrance.
  bag.rbox(doorFrameW + 0.55, 0.10, 0.30, 0.04, roof, 0, doorFrameTop + 0.07, zDoor + 0.15, {}, 1);

  // Front ground-floor windows + candy-striped awnings + flower boxes.
  const frontWinW = Math.max(0.34, Math.min(0.82, (vw[0] - doorFrameW) / 2 - 0.28));
  const frontWinH = Math.max(0.45, Math.min(1.15, (y1 - 0.32) * 0.62));
  const winCY = 0.24 + (y1 - 0.24) * 0.55;
  const frontWinX = doorFrameW / 2 + 0.18 + frontWinW / 2;
  const frontFrameTop = winCY + (frontWinH + 0.16) / 2;
  for (const side of [-1, 1]) {
    const wx = side * frontWinX;
    const glass = side < 0 ? GLASS_MID : GLASS_DARK;
    addPaneZ(bag, wx, winCY, groundFaceZ, 1, frontWinW, frontWinH, glass);
    addFrontAwning(bag, wx, groundFaceZ, frontFrameTop - 0.02, frontWinW + 0.22, 0.26, accent, 4);
    addWindowBoxZ(bag, wx, groundFaceZ, winCY - frontWinH / 2 - 0.17, frontWinW + 0.12, accent, idx + side);
  }

  // Ground right (+X), back (-Z) and left (-X) windows.
  const gSideW = Math.max(0.42, Math.min(0.8, vd[0] * 0.28));
  for (const side of [-1, 1]) {
    const z = side * vd[0] * 0.25;
    addPaneX(bag, groundFaceX, 1, winCY, z, gSideW, frontWinH, terraceGlass(idx, 0, side + 1, 2));
    addWindowBoxX(bag, groundFaceX, winCY - frontWinH / 2 - 0.17, z, gSideW + 0.12, accent, idx + side + 3);
    addPaneX(bag, -groundFaceX, -1, winCY, z, gSideW, frontWinH, terraceGlass(idx, 0, side + 2, 3));
  }
  const backWinW = Math.max(0.42, Math.min(0.78, vw[0] * 0.28));
  for (const side of [-1, 1]) {
    const x = side * vw[0] * 0.25;
    addPaneZ(bag, x, winCY, -groundFaceZ, -1, backWinW, frontWinH, terraceGlass(idx, 1, side + 1, 1));
  }

  // Upper floors: windows on all four faces + small planted balconies on the camera faces.
  for (let i = 1; i < 4; i++) {
    const frontZ = cz[i] + vd[i] / 2;
    const backZ = cz[i] - vd[i] / 2;
    const rightX = cx[i] + vw[i] / 2;
    const leftX = cx[i] - vw[i] / 2;
    const fh = top[i] - bot[i];
    const winY = bot[i] + fh * 0.52;
    const frontW = Math.min(0.62, vw[i] * 0.30);
    const frontH = Math.min(0.86, fh * 0.46);
    const sideW = Math.min(0.58, vd[i] * 0.30);
    const winOffX = vw[i] * 0.23;
    const winOffZ = vd[i] * 0.23;
    for (const side of [-1, 1]) {
      const gzFront = terraceGlass(idx, i + 1, side + 1, 0);
      const gzBack = terraceGlass(idx, i + 1, side + 2, 1);
      const gxRight = terraceGlass(idx, i + 2, side + 1, 2);
      const gxLeft = terraceGlass(idx, i + 2, side + 2, 3);
      addPaneZ(bag, cx[i] + side * winOffX, winY, frontZ, 1, frontW, frontH, gzFront);
      addPaneZ(bag, cx[i] + side * winOffX, winY, backZ, -1, frontW, frontH, gzBack);
      addPaneX(bag, rightX, 1, winY, cz[i] + side * winOffZ, sideW, frontH, gxRight);
      addPaneX(bag, leftX, -1, winY, cz[i] + side * winOffZ, sideW, frontH, gxLeft);
    }
    const balconyTop = winY - frontH / 2 - 0.035;
    const slabColor = i % 2 === 0 ? slabAlt : roof;
    addFrontBalcony(bag, cx[i], frontZ, balconyTop, vw[i] * 0.86, slabColor, accent, idx + i);
    addSideBalcony(bag, rightX, cz[i], balconyTop, vd[i] * 0.86, slabColor, accent, idx + i + 2);
  }

  // Corner gardens on the three open stepped terraces.
  for (let i = 0; i < 3; i++) {
    const sw = vw[i] + 0.16;
    const sd = vd[i] + 0.16;
    const slabRight = cx[i] + sw / 2;
    const slabFront = cz[i] + sd / 2;
    const gx = slabRight - 0.29;
    const gz = slabFront - 0.26;
    addGardenBox(bag, gx, top[i] + 0.07, gz, 0.32, 0.24, i % 2 === 0 ? accent : lighten(roof, 0.18), accent, idx + i);
  }

  // Roof terrace: pergola + garden planter inside the top rail.
  const roofY = top[3] + 0.07;
  const pW = vw[3] * 0.44;
  const pD = vd[3] * 0.42;
  const pcx = cx[3] - vw[3] * 0.12;
  const pcz = cz[3] - vd[3] * 0.12;
  const postH = 0.54;
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      bag.box(0.07, postH, 0.07, accent, pcx + sx * pW / 2, roofY + postH / 2 - 0.005, pcz + sz * pD / 2);
    }
  }
  for (const sz of [-1, 1]) {
    bag.box(pW + 0.22, 0.09, 0.08, FRAME, pcx, roofY + postH + 0.035, pcz + sz * pD / 2);
  }
  for (const t of [-0.32, 0, 0.32]) {
    bag.box(0.07, 0.055, pD + 0.20, roof, pcx + t * pW, roofY + postH + 0.1025, pcz);
  }
  addGardenBox(
    bag,
    cx[3] + vw[3] * 0.34,
    roofY,
    cz[3] + vd[3] * 0.35,
    0.24,
    0.18,
    accent,
    accent,
    idx + 5,
  );
}

// ---------------------------------------------------------------------------
// renewal_tower — late-game signature stepped skyscraper with reflective ribbon
// windows, a cantilevered sky observation deck and a golden crown.
// ---------------------------------------------------------------------------

function paletteSignature(def: EntityDef): number {
  const s = `${def.color}|${def.color2 ?? ''}|${def.accent ?? ''}|${indexOfId(def.id)}`;
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) >>> 0;
  return h;
}

function towerGlass(seed: number, row: number, col: number, face: number, style: number): string {
  const n = (seed * 3 + row * 7 + col * 5 + face * 2 + style * 4) % 9;
  if (n === 0) return GLASS_LIT;
  if (n === 3 || n === 6) return GLASS_DARK;
  return GLASS_MID;
}

function distributedRows(lo: number, hi: number, step: number): number[] {
  if (hi <= lo) return [lo];
  const n = Math.max(1, Math.floor((hi - lo) / step + 1e-6) + 1);
  if (n === 1) return [(lo + hi) / 2];
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(lo + ((hi - lo) * i) / (n - 1));
  return out;
}

function addBandZ(
  bag: GeoBag,
  cx: number,
  faceZ: number,
  dir: number,
  bw: number,
  y: number,
  bandH: number,
  cols: number,
  seed: number,
  row: number,
  face: number,
  style: number,
): void {
  const s = dir < 0 ? -1 : 1;
  const gap = 0.09;
  const panelW = (bw - (cols - 1) * gap) / cols;
  for (let c = 0; c < cols; c++) {
    const x = cx - bw / 2 + panelW / 2 + c * (panelW + gap);
    bag.box(panelW, bandH, 0.08, towerGlass(seed, row, c, face, style), x, y, faceZ + s * 0.035);
  }
  for (let c = 1; c < cols; c++) {
    const x = cx - bw / 2 + c * (panelW + gap) - gap / 2;
    bag.box(gap, bandH + 0.08, 0.06, FRAME, x, y, faceZ + s * 0.075);
  }
  for (const end of [-1, 1]) {
    bag.box(0.08, bandH + 0.08, 0.06, FRAME, cx + end * (bw / 2 - 0.04), y, faceZ + s * 0.075);
  }
  for (const v of [-1, 1]) {
    bag.box(bw + 0.10, 0.09, 0.08, FRAME, cx, y + v * (bandH / 2 + 0.035), faceZ + s * 0.015);
  }
  bag.box(bw - 0.04, Math.max(0.08, bandH * 0.18), 0.03, GLASS_SHEEN, cx, y + bandH * 0.2, faceZ + s * 0.08);
}

function addBandX(
  bag: GeoBag,
  faceX: number,
  dir: number,
  cz: number,
  bd: number,
  y: number,
  bandH: number,
  cols: number,
  seed: number,
  row: number,
  face: number,
  style: number,
): void {
  const s = dir < 0 ? -1 : 1;
  const gap = 0.09;
  const panelW = (bd - (cols - 1) * gap) / cols;
  for (let c = 0; c < cols; c++) {
    const z = cz - bd / 2 + panelW / 2 + c * (panelW + gap);
    bag.box(0.08, bandH, panelW, towerGlass(seed, row, c, face, style), faceX + s * 0.035, y, z);
  }
  for (let c = 1; c < cols; c++) {
    const z = cz - bd / 2 + c * (panelW + gap) - gap / 2;
    bag.box(0.06, bandH + 0.08, gap, FRAME, faceX + s * 0.075, y, z);
  }
  for (const end of [-1, 1]) {
    bag.box(0.06, bandH + 0.08, 0.08, FRAME, faceX + s * 0.075, y, cz + end * (bd / 2 - 0.04));
  }
  for (const v of [-1, 1]) {
    bag.box(0.08, 0.09, bd + 0.10, FRAME, faceX + s * 0.015, y + v * (bandH / 2 + 0.035), cz);
  }
  bag.box(0.03, Math.max(0.08, bandH * 0.18), bd - 0.04, GLASS_SHEEN, faceX + s * 0.08, y + bandH * 0.2, cz);
}

function addCornerFins(
  bag: GeoBag,
  cx: number,
  cz: number,
  tw: number,
  td: number,
  y0: number,
  y1: number,
  color: string,
): void {
  const finH = y1 - y0 - 0.16;
  const finY = (y0 + y1) / 2;
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      bag.box(0.16, finH, 0.16, color, cx + sx * (tw / 2 - 0.05), finY, cz + sz * (td / 2 - 0.05));
    }
  }
}

function addTowerBands(
  bag: GeoBag,
  cx: number,
  cz: number,
  tw: number,
  td: number,
  y0: number,
  y1: number,
  inset: number,
  cols: number,
  step: number,
  maxBandH: number,
  topMargin: number,
  seed: number,
  style: number,
): void {
  const bw = tw - inset * 2;
  const bd = td - inset * 2;
  const bandH = Math.max(0.30, Math.min(maxBandH, step * 0.48));
  const lo = y0 + 0.58;
  const hi = y1 - topMargin - bandH / 2;
  const rows = distributedRows(lo, hi, step);
  for (let r = 0; r < rows.length; r++) {
    const y = rows[r];
    addBandZ(bag, cx, cz + td / 2, 1, bw, y, bandH, cols, seed, r, 0, style);
    addBandZ(bag, cx, cz - td / 2, -1, bw, y, bandH, cols, seed, r, 1, style);
    addBandX(bag, cx + tw / 2, 1, cz, bd, y, bandH, cols, seed, r, 2, style);
    addBandX(bag, cx - tw / 2, -1, cz, bd, y, bandH, cols, seed, r, 3, style);
  }
}

export function buildRenewalTower(def: EntityDef, bag: GeoBag): void {
  const idx = indexOfId(def.id);
  const w = def.w ?? 4.3;
  const d = def.d ?? 4.2;
  const h = def.h ?? 14.5;
  const body = def.color;
  const roof = def.color2 ?? '#ff8b72';
  const accent = def.accent ?? '#31bfca';
  const signature = paletteSignature(def);
  const style = signature % 3;
  const bodyLight = lighten(body, 0.18);

  const yP = Math.max(2.15, h * 0.15);
  const yA = h * 0.52;
  const yB = h * 0.75;
  const yT = h - 0.30;

  // ---- Podium and plinth ------------------------------------------------
  const plinthW = w * 0.90;
  const plinthD = d * 0.88;
  bag.rbox(plinthW, 0.22, plinthD, 0.08, FRAME, 0, 0.11, 0, {}, 2);

  const pw = w * 0.80;
  const pd = d * 0.76;
  const podH = yP - 0.14;
  bag.rbox(pw, podH, pd, 0.22, bodyLight, 0, 0.14 + podH / 2, 0, {}, 2);
  // Accent lobby belt.
  bag.rbox(pw + 0.06, 0.14, pd + 0.06, 0.05, accent, 0, 0.28, 0, {}, 1);
  // Gold trim line under the roof ledge + warm roof ledge.
  bag.rbox(pw + 0.10, 0.08, pd + 0.10, 0.03, GOLD, 0, yP - 0.08, 0, {}, 1);
  bag.rbox(pw + 0.16, 0.14, pd + 0.16, 0.05, roof, 0, yP, 0, {}, 1);

  const zPod = pd / 2;
  const xPod = pw / 2;
  const doorW = Math.min(1.0, Math.max(0.72, pw * 0.27));
  const doorFrameW = doorW + 0.18;
  const doorH = Math.min(1.62, Math.max(0.85, (yP - 0.36) * 0.78));
  const doorBottom = 0.22;
  const doorTop = doorBottom + doorH;
  const doorFrameBottom = 0.20;
  const doorFrameTop = doorTop + 0.14;
  const doorFrameH = doorFrameTop - doorFrameBottom;

  // Entrance portal, canopy and stoop on +Z.
  bag.box(doorFrameW, doorFrameH, 0.10, FRAME, 0, doorFrameBottom + doorFrameH / 2, zPod + 0.02);
  bag.box(doorW, doorH, 0.10, accent, 0, doorBottom + doorH / 2, zPod + 0.065);
  bag.box(doorW * 0.44, doorH * 0.52, 0.06, GLASS_MID, 0, doorBottom + doorH * 0.58, zPod + 0.12);
  bag.box(0.04, doorH * 0.52, 0.04, FRAME, 0, doorBottom + doorH * 0.58, zPod + 0.145);
  bag.box(doorW * 0.44, 0.04, 0.04, FRAME, 0, doorBottom + doorH * 0.58, zPod + 0.145);
  bag.sphere(Math.min(0.055, Math.max(0.036, doorW * 0.06)), GOLD, doorW * 0.28, doorBottom + doorH * 0.44, zPod + 0.15, {
    detail: 0,
  });
  bag.box(doorFrameW + 0.30, 0.07, 0.18, FRAME, 0, 0.255, zPod + 0.09);
  bag.box(doorW * 0.72, 0.03, 0.12, accent, 0, 0.305, zPod + 0.09);
  addFrontAwning(bag, 0, zPod, doorFrameTop + 0.08, doorFrameW + 0.12, 0.28, accent, 4);

  // Podium storefront windows on all four faces.
  const lobbyWinH = Math.min(1.28, Math.max(0.85, (yP - 0.34) * 0.66));
  const lobbyWinY = yP * 0.50;
  const availFront = pw / 2 - 0.12 - doorFrameW / 2 - 0.08;
  const frontLobbyW = Math.max(0.36, Math.min(0.88, availFront - 0.16));
  const frontLobbyX = doorFrameW / 2 + 0.08 + (frontLobbyW + 0.16) / 2;
  const sideLobbyW = Math.max(0.42, Math.min(0.8, pd * 0.23));
  const backLobbyW = Math.max(0.42, Math.min(0.8, pw * 0.24));
  for (const side of [-1, 1]) {
    const gz = towerGlass(idx + 1, 0, side + 1, 0, style);
    addPaneZ(bag, side * frontLobbyX, lobbyWinY, zPod, 1, frontLobbyW, lobbyWinH, gz);
    addPaneZ(bag, side * pw * 0.26, lobbyWinY, -zPod, -1, backLobbyW, lobbyWinH, towerGlass(idx + 1, 1, side + 1, 1, style));
    const z = side * pd * 0.24;
    addPaneX(bag, xPod, 1, lobbyWinY, z, sideLobbyW, lobbyWinH, towerGlass(idx + 1, 0, side + 1, 2, style));
    addPaneX(bag, -xPod, -1, lobbyWinY, z, sideLobbyW, lobbyWinH, towerGlass(idx + 1, 1, side + 1, 3, style));
  }

  // ---- Tier A: broad lower shaft ---------------------------------------
  const cxA = -0.015 * w;
  const czA = -0.015 * d;
  const wA = 0.72 * w;
  const dA = 0.66 * d;
  const hA = yA - yP;
  bag.rbox(wA, hA, dA, 0.20, body, cxA, yP + hA / 2, czA, {}, 2);
  addCornerFins(bag, cxA, czA, wA, dA, yP, yA, accent);
  const stepA = Math.max(1.02, h * 0.085);
  const colsA = 4;
  addTowerBands(bag, cxA, czA, wA, dA, yP, yA, 0.18, colsA, stepA, 0.54, 0.34, idx, style);

  // Setback ledge between lower and middle shafts.
  bag.rbox(wA + 0.18, 0.06, dA + 0.18, 0.025, GOLD, cxA, yA - 0.065, czA, {}, 1);
  bag.rbox(wA + 0.14, 0.14, dA + 0.14, 0.06, roof, cxA, yA, czA, {}, 1);

  // ---- Tier B: middle shaft -------------------------------------------
  const cxB = -0.055 * w;
  const czB = -0.05 * d;
  const wB = 0.57 * w;
  const dB = 0.51 * d;
  const hB = yB - yA;
  bag.rbox(wB, hB, dB, 0.18, body, cxB, yA + hB / 2, czB, {}, 2);
  addCornerFins(bag, cxB, czB, wB, dB, yA, yB, accent);
  const stepB = Math.max(0.90, h * 0.065);
  addTowerBands(bag, cxB, czB, wB, dB, yA, yB, 0.18, 3, stepB, 0.52, 0.34, idx + 5, style);

  // ---- Sky observation deck -------------------------------------------
  const cxD = -0.02 * w;
  const czD = -0.015 * d;
  const wD = 0.84 * w;
  const dD = 0.78 * d;
  // Flared underside, gold halo rim and roof-coloured deck plate.
  bag.rbox(wD * 0.84, 0.16, dD * 0.84, 0.06, GOLD, cxD, yB + 0.03, czD, {}, 1);
  bag.rbox(wD + 0.08, 0.10, dD + 0.08, 0.04, GOLD, cxD, yB + 0.15, czD, {}, 1);
  bag.rbox(wD, 0.22, dD, 0.08, roof, cxD, yB + 0.29, czD, {}, 2);
  const deckTop = yB + 0.40;

  // Glass balustrade with gold corner/mid posts and warm corner lanterns.
  const railX0 = cxD - wD / 2 + 0.06;
  const railX1 = cxD + wD / 2 - 0.06;
  const railZ0 = czD - dD / 2 + 0.06;
  const railZ1 = czD + dD / 2 - 0.06;
  const railMidX = (railX0 + railX1) / 2;
  const railMidZ = (railZ0 + railZ1) / 2;
  for (const side of [-1, 1]) {
    for (let p = 0; p < 2; p++) {
      const zFace = side > 0 ? railZ1 : railZ0;
      const x = p === 0 ? (railX0 + railMidX) / 2 : (railMidX + railX1) / 2;
      const c = (p + (side > 0 ? 0 : 1) + style) % 5;
      const glass = c === 0 ? GLASS_LIT : c === 2 ? GLASS_DARK : GLASS_MID;
      bag.box((railX1 - railX0) / 2, 0.32, 0.045, glass, x, deckTop + 0.17, zFace);
      const xFace = side > 0 ? railX1 : railX0;
      const z = p === 0 ? (railZ0 + railMidZ) / 2 : (railMidZ + railZ1) / 2;
      const c2 = (p * 2 + (side > 0 ? 1 : 0) + style + 2) % 5;
      const glass2 = c2 === 0 ? GLASS_LIT : c2 === 2 ? GLASS_DARK : GLASS_MID;
      bag.box(0.045, 0.32, (railZ1 - railZ0) / 2, glass2, xFace, deckTop + 0.17, z);
    }
  }
  // Top rails.
  bag.box(railX1 - railX0 + 0.06, 0.06, 0.06, GOLD, railMidX, deckTop + 0.36, railZ1);
  bag.box(railX1 - railX0 + 0.06, 0.06, 0.06, GOLD, railMidX, deckTop + 0.36, railZ0);
  bag.box(0.06, 0.06, railZ1 - railZ0 - 0.06, GOLD, railX1, deckTop + 0.36, railMidZ);
  bag.box(0.06, 0.06, railZ1 - railZ0 - 0.06, GOLD, railX0, deckTop + 0.36, railMidZ);
  // Corner posts + lanterns.
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const px = sx > 0 ? railX1 : railX0;
      const pz = sz > 0 ? railZ1 : railZ0;
      bag.box(0.085, 0.44, 0.085, GOLD, px, deckTop + 0.22, pz);
      bag.sphere(0.065, '#fff1a8', px, deckTop + 0.505, pz, { detail: 1 });
    }
  }
  // Mid posts on each side.
  bag.box(0.055, 0.34, 0.055, GOLD, railMidX, deckTop + 0.17, railZ1);
  bag.box(0.055, 0.34, 0.055, GOLD, railMidX, deckTop + 0.17, railZ0);
  bag.box(0.055, 0.34, 0.055, GOLD, railX1, deckTop + 0.17, railMidZ);
  bag.box(0.055, 0.34, 0.055, GOLD, railX0, deckTop + 0.17, railMidZ);

  // ---- Upper core -------------------------------------------------------
  const cxU = -0.06 * w;
  const czU = -0.045 * d;
  const wU = 0.34 * w;
  const dU = 0.31 * d;
  const hU = yT - yB;
  bag.rbox(wU, hU, dU, 0.14, body, cxU, yB + hU / 2, czU, {}, 2);
  const stepU = Math.max(0.70, h * 0.052);
  addTowerBands(bag, cxU, czU, wU, dU, deckTop, yT, 0.12, 2, stepU, 0.48, 0.32, idx + 11, style);

  // Two small sky-garden planters on the deck front corners (inside the rail).
  const deckPlanterW = 0.24;
  const deckPlanterD = 0.18;
  for (const side of [-1, 1]) {
    addGardenBox(
      bag,
      cxD + side * (wD / 2 - 0.27),
      deckTop,
      czD + dD / 2 - 0.26,
      deckPlanterW,
      deckPlanterD,
      accent,
      accent,
      idx + (side > 0 ? 3 : 4),
    );
  }

  // ---- Golden crown -----------------------------------------------------
  const goldLight = lighten(GOLD, 0.28);
  bag.rbox(wU * 0.90, 0.18, dU * 0.90, 0.06, GOLD, cxU, yT + 0.08, czU, {}, 2);
  const cupRX = wU * 0.36;
  const cupRZ = dU * 0.36;
  bag.cyl(1, 0.62, 0.34, goldLight, cxU, yT + 0.33, czU, { seg: 8, sx: cupRX, sz: cupRZ });
  bag.torus(Math.min(wU, dU) * 0.36, 0.06, GOLD, cxU, yT + 0.52, czU, { rx: Math.PI / 2, tubular: 18, radial: 6 });
  const spikeCount = style === 1 ? 6 : 8;
  const spikeR = Math.max(0.062, Math.min(wU, dU) * 0.085);
  const spikeRX = wU * 0.29;
  const spikeRZ = dU * 0.29;
  for (let i = 0; i < spikeCount; i++) {
    const angle = (i / spikeCount) * Math.PI * 2;
    const px = cxU + Math.cos(angle) * spikeRX;
    const pz = czU + Math.sin(angle) * spikeRZ;
    const spikeH = style === 2 && i % 2 === 1 ? 0.24 : 0.32;
    bag.cone(spikeR, spikeH, GOLD, px, yT + 0.50 + spikeH / 2 - 0.02, pz, { seg: 4, ry: angle + Math.PI / 4 });
  }
  if (style === 1) {
    for (let i = 0; i < 6; i++) {
      const angle = ((i + 0.5) / 6) * Math.PI * 2;
      bag.sphere(0.03, '#fff6cf', cxU + Math.cos(angle) * spikeRX * 0.98, yT + 0.555, czU + Math.sin(angle) * spikeRZ * 0.98, {
        detail: 0,
      });
    }
  }
  // Lantern pedestal, glowing orb, spire and tip.
  bag.cyl(0.11, 0.135, 0.10, GOLD, cxU, yT + 0.545, czU, { seg: 12 });
  bag.sphere(0.145, GLASS_LIT, cxU, yT + 0.68, czU, { detail: 1 });
  bag.torus(0.145, 0.032, GOLD, cxU, yT + 0.68, czU, { rx: Math.PI / 2, tubular: 16, radial: 5 });
  bag.cyl(0.02, 0.06, 0.34, GOLD, cxU, yT + 0.97, czU, { seg: 8 });
  bag.sphere(0.05, GOLD, cxU, yT + 1.16, czU, { detail: 0 });
}
