// Independent verification for the late-city rebuilt building views:
//   kind='building', variant='renewal_terrace'
//   kind='tall',     variant='renewal_tower'
//
// Calls the real createBuildingView in the browser (through a temporary Vite port 0)
// and checks geometry bounds (lot footprint, grounded base, height/occluder allowance),
// merged geometry / shared materials / shadows / palette usage / occlusion toggling,
// direct geometry resource disposal, real GameRenderer round replacement disposal,
// and byte-identical baseline hashes for the ordinary house/shop/large/tall views.
// Finally captures real GameRenderer screenshots (gameplay follow camera + detail views)
// with injected defs into an independent temp directory.
//
// Usage: node tests/rebuilt-buildings.mjs
// Optional: REBUILT_OUT=/path/to/temp-dir CHROME_PATH=/path/to/chrome
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const OUT = path.resolve(process.env.REBUILT_OUT || path.join(os.tmpdir(), 'black-hole-rebuilt-buildings'));
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

let passed = 0;
function ok(cond, message, detail) {
  if (!cond) {
    const extra = detail === undefined ? '' : `\n  detail: ${typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2)}`;
    throw new Error(`ASSERT FAILED: ${message}${extra}`);
  }
  passed += 1;
  console.log(`  ✓ ${message}`);
}

const TERRACE_CASES = [
  {
    id: 'bld_terrace_min', kind: 'building', variant: 'renewal_terrace',
    x: 0, z: 0, rotY: 0, size: 3.3, score: 540, solidR: 1.8, baseY: 0.185,
    color: '#ffd166', color2: '#ff7a6e', accent: '#41c9d6', w: 3.25, d: 3.25, h: 6.0,
  },
  {
    id: 'bld_terrace_mid_a', kind: 'building', variant: 'renewal_terrace',
    x: 0, z: 0, rotY: 0, size: 3.3, score: 540, solidR: 1.8, baseY: 0.185,
    color: '#b79cff', color2: '#334f86', accent: '#ffd166', w: 4.3, d: 4.05, h: 7.6,
  },
  {
    id: 'bld_terrace_mid_b', kind: 'building', variant: 'renewal_terrace',
    x: 0, z: 0, rotY: 0, size: 3.3, score: 540, solidR: 1.8, baseY: 0.185,
    color: '#74dcc0', color2: '#ff8b72', accent: '#31bfca', w: 4.3, d: 4.05, h: 7.6,
  },
  {
    id: 'bld_terrace_max', kind: 'building', variant: 'renewal_terrace',
    x: 0, z: 0, rotY: 0, size: 3.3, score: 540, solidR: 1.8, baseY: 0.185,
    color: '#8ed6ff', color2: '#ff8b72', accent: '#ffe08a', w: 4.95, d: 4.95, h: 9.0,
  },
  {
    id: 'bld_terrace_cross_a', kind: 'building', variant: 'renewal_terrace',
    x: 0, z: 0, rotY: 0, size: 3.3, score: 540, solidR: 1.8, baseY: 0.185,
    color: '#ffa3bd', color2: '#2fb7b0', accent: '#fff1c1', w: 3.25, d: 4.95, h: 6.4,
  },
  {
    id: 'bld_terrace_cross_b', kind: 'building', variant: 'renewal_terrace',
    x: 0, z: 0, rotY: 0, size: 3.3, score: 540, solidR: 1.8, baseY: 0.185,
    color: '#ffd166', color2: '#36bfc3', accent: '#fff1c1', w: 4.95, d: 3.25, h: 8.7,
  },
];

const TOWER_CASES = [
  {
    id: 'tall_tower_min', kind: 'tall', variant: 'renewal_tower',
    x: 0, z: 0, rotY: 0, size: 3.75, score: 760, solidR: 1.9, baseY: 0.185,
    color: '#fff0d4', color2: '#ff8b72', accent: '#31bfca', w: 3.25, d: 3.25, h: 13.0,
  },
  {
    id: 'tall_tower_mid_a', kind: 'tall', variant: 'renewal_tower',
    x: 0, z: 0, rotY: 0, size: 3.75, score: 760, solidR: 1.9, baseY: 0.185,
    color: '#55cfcf', color2: '#334f86', accent: '#ffe08a', w: 4.2, d: 4.2, h: 14.5,
  },
  {
    id: 'tall_tower_mid_b', kind: 'tall', variant: 'renewal_tower',
    x: 0, z: 0, rotY: 0, size: 3.75, score: 760, solidR: 1.9, baseY: 0.185,
    color: '#b79cff', color2: '#334f86', accent: '#ffd166', w: 4.2, d: 4.2, h: 14.5,
  },
  {
    id: 'tall_tower_max', kind: 'tall', variant: 'renewal_tower',
    x: 0, z: 0, rotY: 0, size: 3.75, score: 760, solidR: 1.9, baseY: 0.185,
    color: '#ff8b72', color2: '#334f86', accent: '#ffe08a', w: 4.95, d: 4.95, h: 16.0,
  },
  {
    id: 'tall_tower_cross_a', kind: 'tall', variant: 'renewal_tower',
    x: 0, z: 0, rotY: 0, size: 3.75, score: 760, solidR: 1.9, baseY: 0.185,
    color: '#7cc8ff', color2: '#334f86', accent: '#ffd166', w: 3.25, d: 4.95, h: 15.2,
  },
  {
    id: 'tall_tower_cross_b', kind: 'tall', variant: 'renewal_tower',
    x: 0, z: 0, rotY: 0, size: 3.75, score: 760, solidR: 1.9, baseY: 0.185,
    color: '#74dcc0', color2: '#334f86', accent: '#ffd166', w: 4.95, d: 3.25, h: 13.6,
  },
];

// Frozen baseline hashes of the ordinary building views (captured before adding the two
// renewal variants). Any accidental change to ordinary geometry/material flags fails here.
const ORDINARY_BASELINES = {
  house_1: { hash: 'd53dc9d18fba9911', tris: 9120, meshes: 2 },
  house_2: { hash: '902427e553568111', tris: 8416, meshes: 2 },
  bld_1: { hash: 'd9243117594d511b', tris: 18787, meshes: 4 },
  bld_2: { hash: '31440ed79665567a', tris: 36928, meshes: 2 },
  bld_3: { hash: '164561eb882b1618', tris: 35241, meshes: 3 },
  tall_1: { hash: 'fa0007b31f46c066', tris: 37353, meshes: 3 },
};
const ORDINARY_DEFS = [
  {
    id: 'house_1', kind: 'house', variant: 'house_gable',
    x: 0, z: 0, rotY: 0, size: 2.35, score: 260, solidR: 1.5, baseY: 0.185,
    color: '#ffc857', color2: '#ff7a6e', accent: '#4cc9f0', w: 3.5, d: 3.3, h: 4.1,
  },
  {
    id: 'house_2', kind: 'house', variant: 'house_hip',
    x: 0, z: 0, rotY: 0, size: 2.35, score: 260, solidR: 1.5, baseY: 0.185,
    color: '#ffa3bd', color2: '#2fb7b0', accent: '#fff1c1', w: 3.6, d: 3.4, h: 4.2,
  },
  {
    id: 'bld_1', kind: 'building', variant: 'shop',
    x: 0, z: 0, rotY: 0, size: 2.88, score: 380, solidR: 1.6, baseY: 0.185,
    color: '#59d6c9', color2: '#ff7a6e', accent: '#ffe066', label: '玩具店', w: 4.1, d: 3.8, h: 4.6,
  },
  {
    id: 'bld_2', kind: 'building', variant: 'large',
    x: 0, z: 0, rotY: 0, size: 3.3, score: 540, solidR: 1.8, baseY: 0.185,
    color: '#ffd166', color2: '#ff7a6e', accent: '#41c9d6', w: 4.5, d: 4.25, h: 7.3,
  },
  {
    id: 'bld_3', kind: 'building', variant: 'large',
    x: 0, z: 0, rotY: 0, size: 3.3, score: 540, solidR: 1.8, baseY: 0.185,
    color: '#b79cff', color2: '#334f86', accent: '#ffd166', w: 4.5, d: 4.25, h: 7.3,
  },
  {
    id: 'tall_1', kind: 'tall', variant: 'tall',
    x: 0, z: 0, rotY: 0, size: 3.75, score: 760, solidR: 1.9, baseY: 0.185,
    color: '#fff0d4', color2: '#ff8b72', accent: '#31bfca', w: 4.8, d: 4.6, h: 10.4,
  },
];

const SHOTS = [
  {
    file: '01-renewal-terrace-gameplay.png',
    def: {
      id: 'bld_terrace_shot_01', kind: 'building', variant: 'renewal_terrace',
      x: -18, z: 13, rotY: 0, size: 3.3, score: 540, solidR: 1.8, baseY: 0.185,
      color: '#ffd166', color2: '#ff7a6e', accent: '#41c9d6', w: 4.35, d: 4.05, h: 7.7,
    },
    mode: 'follow',
    holeX: -15.4,
    holeZ: 15.4,
  },
  {
    file: '02-renewal-terrace-detail.png',
    def: {
      id: 'bld_terrace_shot_02', kind: 'building', variant: 'renewal_terrace',
      x: 18, z: 13, rotY: 0, size: 3.3, score: 540, solidR: 1.8, baseY: 0.185,
      color: '#b79cff', color2: '#334f86', accent: '#ffd166', w: 4.4, d: 4.2, h: 8.4,
    },
    mode: 'detail',
    tx: 18, ty: 4.2, tz: 13, dist: 21, az: 0.72, elev: 0.34,
  },
  {
    file: '03-renewal-tower-gameplay.png',
    def: {
      id: 'tall_tower_shot_03', kind: 'tall', variant: 'renewal_tower',
      x: -18, z: 13, rotY: 0, size: 3.75, score: 760, solidR: 1.9, baseY: 0.185,
      color: '#55cfcf', color2: '#334f86', accent: '#ffe08a', w: 4.35, d: 4.25, h: 14.5,
    },
    mode: 'follow',
    holeX: -11.99,
    holeZ: 7.73,
    holeR: 2.45,
  },
  {
    file: '04-renewal-tower-detail.png',
    def: {
      id: 'tall_tower_shot_04', kind: 'tall', variant: 'renewal_tower',
      x: 18, z: 13, rotY: 0, size: 3.75, score: 760, solidR: 1.9, baseY: 0.185,
      color: '#fff0d4', color2: '#ff8b72', accent: '#31bfca', w: 4.6, d: 4.4, h: 15.5,
    },
    mode: 'detail',
    tx: 18, ty: 8.0, tz: 13, dist: 36, az: 0.72, elev: 0.28,
  },
  {
    file: '05-renewal-tower-deck-crown.png',
    def: {
      id: 'tall_tower_shot_05', kind: 'tall', variant: 'renewal_tower',
      x: 18, z: 13, rotY: 0, size: 3.75, score: 760, solidR: 1.9, baseY: 0.185,
      color: '#fff0d4', color2: '#ff8b72', accent: '#31bfca', w: 4.6, d: 4.4, h: 15.5,
    },
    mode: 'detail',
    tx: 18, ty: 12.3, tz: 13, dist: 20, az: 0.72, elev: 0.26,
  },
];

const vite = await createServer({
  root: ROOT,
  configFile: false,
  logLevel: 'silent',
  server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false, watch: null },
});
await vite.listen();
const address = vite.httpServer?.address();
const port = address && typeof address === 'object' ? address.port : 0;
if (!port || port === 19246) {
  await vite.close();
  throw new Error(`failed to bind an ephemeral local Vite port (got ${port})`);
}

let browser = null;
let report = null;
try {
  browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--ignore-gpu-blocklist', '--enable-webgl', '--enable-unsafe-swiftshader', '--disable-gpu-sandbox', '--mute-audio'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  await page.goto(`http://127.0.0.1:${port}/?quality=high`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__game?.appPhase === 'menu', null, { timeout: 20000 });
  await page.evaluate(() => {
    window.requestAnimationFrame = () => 0;
  });
  await page.waitForTimeout(150);
  console.log(`[rebuilt-buildings] ephemeral local port ${port}, output ${OUT}`);

  // =========================================================================
  // 1. Real createBuildingView: geometry, bounds, materials, palette, dispose
  //    and frozen ordinary-building baselines.
  // =========================================================================
  console.log('\n[rebuilt-buildings] real createBuildingView geometry / material / disposal / ordinary baselines');
  const direct = await page.evaluate(
    async ({ terraceCases, towerCases, ordinaryDefs }) => {
      const buildings = await import('/src/game/render/buildings.ts');
      const geom = await import('/src/game/render/geom.ts');
      const { createBuildingView } = buildings;
      const { VERTEX_MAT, GHOST_MAT } = geom;

      function hashView(view) {
        let h1 = 0x811c9dc5;
        let h2 = 0x9e3779b9;
        const mixByte = (b) => {
          h1 ^= b;
          h1 = Math.imul(h1, 0x01000193) >>> 0;
          h2 ^= b;
          h2 = Math.imul(h2 ^ (h2 >>> 13), 0x5bd1e995) >>> 0;
        };
        const mixStr = (s) => {
          for (let i = 0; i < s.length; i++) mixByte(s.charCodeAt(i) & 255);
        };
        view.group.traverse((o) => {
          if (!o.isMesh) return;
          const g = o.geometry;
          mixStr(o.material === VERTEX_MAT ? 'V' : o.material === GHOST_MAT ? 'G' : 'O');
          mixStr(String(o.visible));
          mixStr(String(o.castShadow));
          mixStr(String(o.receiveShadow));
          for (const k of Object.keys(g.attributes).sort()) {
            const a = g.attributes[k];
            mixStr(k);
            mixStr(String(a.itemSize));
            mixStr(String(a.count));
            const bytes = new Uint8Array(a.array.buffer, a.array.byteOffset, a.array.byteLength);
            for (let i = 0; i < bytes.length; i++) mixByte(bytes[i]);
          }
        });
        return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
      }

      function srgbToLinear(v) {
        return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
      }
      function linHex(hex) {
        return [
          srgbToLinear(parseInt(hex.slice(1, 3), 16) / 255),
          srgbToLinear(parseInt(hex.slice(3, 5), 16) / 255),
          srgbToLinear(parseInt(hex.slice(5, 7), 16) / 255),
        ];
      }
      function hasPaletteColor(colAttr, hex) {
        const [tr, tg, tb] = linHex(hex);
        let best = Infinity;
        for (let i = 0; i < colAttr.count; i++) {
          const d = Math.max(
            Math.abs(colAttr.getX(i) - tr),
            Math.abs(colAttr.getY(i) - tg),
            Math.abs(colAttr.getZ(i) - tb),
          );
          if (d < best) best = d;
          if (best < 0.0025) return true;
        }
        return false;
      }

      function inspect(def) {
        const view = createBuildingView(def);
        const children = view.group.children;
        const meshes = [];
        let sprites = 0;
        let other = 0;
        view.group.traverse((o) => {
          if (o.isMesh) meshes.push(o);
          else if (o.isSprite) sprites += 1;
          else if (o !== view.group) other += 1;
        });
        const solid = meshes.find((m) => m.material === VERTEX_MAT);
        const ghost = meshes.find((m) => m.material === GHOST_MAT);
        const geo = solid?.geometry;
        geo.computeBoundingBox();
        const bb = geo.boundingBox;
        const pos = geo.getAttribute('position');
        const col = geo.getAttribute('color');
        const norm = geo.getAttribute('normal');
        const uv = geo.getAttribute('uv');
        const colors = new Set();
        let nan = 0;
        for (const name of Object.keys(geo.attributes)) {
          const arr = geo.attributes[name].array;
          for (let i = 0; i < arr.length; i++) if (!Number.isFinite(arr[i])) nan += 1;
        }
        for (let i = 0; i < col.count; i++) colors.add(`${col.getX(i).toFixed(3)},${col.getY(i).toFixed(3)},${col.getZ(i).toFixed(3)}`);
        const materialSet = new Set(meshes.map((m) => m.material));

        // Occlusion toggle: ghost mesh shares the solid geometry and takes over visibility.
        const initial = { solid: solid.visible, ghost: ghost.visible };
        view.setOccluded(true);
        const occluded = { solid: solid.visible, ghost: ghost.visible };
        view.setOccluded(false);
        const restored = { solid: solid.visible, ghost: ghost.visible };

        const uniqueGeos = new Set(meshes.map((m) => m.geometry));
        const disposeCounts = new Map();
        for (const g of uniqueGeos) {
          disposeCounts.set(g, 0);
          g.addEventListener('dispose', () => disposeCounts.set(g, disposeCounts.get(g) + 1));
        }
        const stats = {
          id: def.id,
          kind: def.kind,
          variant: def.variant,
          w: def.w,
          d: def.d,
          h: def.h,
          groupChildren: children.length,
          meshCount: meshes.length,
          spriteCount: sprites,
          otherCount: other,
          solidIsVertexMat: Boolean(solid),
          ghostIsGhostMat: Boolean(ghost),
          onlySharedMaterials:
            materialSet.size === (solid && ghost ? 2 : 1) &&
            materialSet.has(VERTEX_MAT) &&
            (solid && ghost ? materialSet.has(GHOST_MAT) : true),
          ghostSharesGeometry: Boolean(solid && ghost && ghost.geometry === geo),
          vertexColors: VERTEX_MAT.vertexColors === true,
          opaqueMaterial: VERTEX_MAT.transparent === false && VERTEX_MAT.opacity === 1 && !VERTEX_MAT.map,
          castShadow: solid?.castShadow === true,
          receiveShadow: solid?.receiveShadow === true,
          attributesOk: Boolean(pos && col && norm && uv && col.itemSize === 3 && norm.itemSize === 3 && uv.itemSize === 2),
          nan,
          triangles: Math.round(pos.count / 3),
          uniqueColors: colors.size,
          min: bb.min.toArray(),
          max: bb.max.toArray(),
          hasBody: hasPaletteColor(col, def.color),
          hasColor2: def.color2 ? hasPaletteColor(col, def.color2) : true,
          hasAccent: def.accent ? hasPaletteColor(col, def.accent) : true,
          initial,
          occluded,
          restored,
          occluder: view.occluder === true,
          hash: hashView(view),
          geometryCount: uniqueGeos.size,
        };
        // Direct geometry resource disposal: every owned geometry is released exactly once.
        for (const g of uniqueGeos) g.dispose();
        stats.disposeEvents = [...disposeCounts.values()];
        stats.disposedOnce = stats.disposeEvents.every((n) => n === 1);
        return stats;
      }

      const newCases = [...terraceCases, ...towerCases].map(inspect);
      const ordinary = {};
      for (const def of ordinaryDefs) {
        const view = createBuildingView(def);
        let meshes = 0;
        let tris = 0;
        view.group.traverse((o) => {
          if (o.isMesh) {
            meshes += 1;
            tris += o.geometry.getAttribute('position').count / 3;
          }
        });
        ordinary[def.id] = { hash: hashView(view), tris: Math.round(tris), meshes };
      }
      // Shared material instances across every created view.
      let materialUuids = new Set();
      for (const def of [...terraceCases.slice(0, 2), ...towerCases.slice(0, 2), ...ordinaryDefs]) {
        const v = createBuildingView(def);
        v.group.traverse((o) => {
          if (o.isMesh && (o.material === VERTEX_MAT || o.material === GHOST_MAT)) materialUuids.add(o.material.uuid);
        });
      }
      return {
        newCases,
        ordinary,
        sharedMaterialUuids: [...materialUuids],
        expectedMaterialUuids: [VERTEX_MAT.uuid, GHOST_MAT.uuid],
      };
    },
    { terraceCases: TERRACE_CASES, towerCases: TOWER_CASES, ordinaryDefs: ORDINARY_DEFS },
  );

  ok(errors.length === 0, 'page loaded with the real game renderer and no runtime errors', errors);
  for (const s of direct.newCases) {
    const hw = s.w / 2;
    const hd = s.d / 2;
    const groundOk = Math.abs(s.min[1]) <= 0.002 && s.min[1] >= -0.002;
    const lotOk =
      s.min[0] >= -hw - 1e-3 && s.max[0] <= hw + 1e-3 &&
      s.min[2] >= -hd - 1e-3 && s.max[2] <= hd + 1e-3;
    // Stricter than renderer topExtra (terrace building 1.0 / tower tall 1.3): stay under h+1.0 for both.
    const heightOk = s.max[1] <= s.h + 1.0 + 1e-3 && s.max[1] > s.h;
    ok(groundOk, `${s.id}: base sits exactly on the ground (minY=${s.min[1].toFixed(4)})`, s.min);
    ok(
      lotOk,
      `${s.id}: footprint stays strictly inside the ${s.w}×${s.d} lot (x ${s.min[0].toFixed(3)}..${s.max[0].toFixed(3)}, z ${s.min[2].toFixed(3)}..${s.max[2].toFixed(3)})`,
      { min: s.min, max: s.max, hw, hd },
    );
    ok(
      heightOk,
      `${s.id}: height reaches h and tops out within the occlusion allowance (maxY ${s.max[1].toFixed(3)} vs h=${s.h}, h+1.0=${(s.h + 1).toFixed(2)})`,
      { maxY: s.max[1], h: s.h },
    );
    ok(
      s.groupChildren === 2 && s.meshCount === 2 && s.spriteCount === 0 && s.otherCount === 0 && s.geometryCount === 1,
      `${s.id}: single merged solid mesh + shared-geometry ghost, no extras/sprites/texts`,
      s,
    );
    ok(
      s.solidIsVertexMat && s.ghostIsGhostMat && s.onlySharedMaterials && s.ghostSharesGeometry &&
        s.vertexColors && s.opaqueMaterial && s.castShadow && s.receiveShadow,
      `${s.id}: uses existing VERTEX_MAT/GHOST_MAT, opaque vertex colours and normal cast/receive shadows`,
      s,
    );
    ok(
      s.attributesOk && s.nan === 0 && s.uniqueColors >= 10 && s.triangles >= 3000 && s.triangles <= 12500,
      `${s.id}: ${s.triangles} triangles / ${s.uniqueColors} colours, finite colour/normal/uv attributes within budget`,
      s,
    );
    ok(
      s.hasBody && s.hasColor2 && s.hasAccent,
      `${s.id}: geometry actually uses def.color, def.color2 and def.accent`,
      { color: s.hasBody, color2: s.hasColor2, accent: s.hasAccent },
    );
    ok(
      s.occluder && s.initial.solid && !s.initial.ghost && !s.occluded.solid && s.occluded.ghost && s.restored.solid && !s.restored.ghost,
      `${s.id}: occluder flag and setOccluded(true/false) solid<->ghost switching work`,
      { initial: s.initial, occluded: s.occluded, restored: s.restored },
    );
    ok(
      s.disposedOnce && s.disposeEvents.length === 1 && s.disposeEvents[0] === 1,
      `${s.id}: direct geometry resource disposal releases every owned geometry once`,
      s.disposeEvents,
    );
  }
  ok(
    direct.sharedMaterialUuids.length === 2 &&
      direct.expectedMaterialUuids.every((u) => direct.sharedMaterialUuids.includes(u)),
    'all new and ordinary building views share the same existing VERTEX_MAT/GHOST_MAT instances (only extra sign materials on ordinary buildings)',
    direct.sharedMaterialUuids,
  );

  // Palette variation on identical dimensions still changes vertex colours / details.
  const tA = direct.newCases.find((s) => s.id === 'bld_terrace_mid_a');
  const tB = direct.newCases.find((s) => s.id === 'bld_terrace_mid_b');
  const wA = direct.newCases.find((s) => s.id === 'tall_tower_mid_a');
  const wB = direct.newCases.find((s) => s.id === 'tall_tower_mid_b');
  ok(tA.hash !== tB.hash && wA.hash !== wB.hash, 'changing palette/def details changes the generated geometry for both variants', {
    terrace: [tA.hash, tB.hash],
    tower: [wA.hash, wB.hash],
  });

  // Ordinary baseline hashes/counts frozen.
  for (const def of ORDINARY_DEFS) {
    const actual = direct.ordinary[def.id];
    const expected = ORDINARY_BASELINES[def.id];
    ok(
      actual && actual.hash === expected.hash && actual.tris === expected.tris && actual.meshes === expected.meshes,
      `${def.id} (${def.kind}/${def.variant}): ordinary building view is byte-identical to baseline`,
      { actual, expected },
    );
  }

  // =========================================================================
  // 2. Real GameRenderer round replacement disposal + injected screenshots.
  // =========================================================================
  console.log('\n[rebuilt-buildings] GameRenderer resource disposal and injected gameplay screenshots');
  const rendererDispose = await page.evaluate(
    async ({ defs }) => {
      const g = window.__game;
      const r = g.renderer;
      const baseLayout = g.sim.layout;
      const baseState = g.sim.state;
      const localSrc = baseState.holes.find((h) => h.isHuman) ?? baseState.holes[0];
      const makeLayout = (entities) => ({
        ...baseLayout,
        version: baseLayout.version,
        entities,
        entityMap: Object.fromEntries(entities.map((d) => [d.id, d])),
        entityIds: entities.map((d) => d.id),
        pickups: [],
        goldIds: [],
        parkedIds: [],
        landmarkIds: [],
        blockThemes: { ...baseLayout.blockThemes },
        late: { ...baseLayout.late, drops: [], zones: [] },
      });
      const makeState = (entities, roundId, holeX, holeZ) => {
        const entityStates = {};
        for (const d of entities) {
          entityStates[d.id] = {
            id: d.id, active: true, x: d.x, z: d.z, rotY: d.rotY, respawnAt: 0, grabbed: false, bumpAt: 0,
          };
        }
        const local = {
          ...localSrc,
          id: 'player', name: '你', isHuman: true,
          x: holeX, z: holeZ, vx: 0, vz: 0, r: 1.15,
          score: 0, alive: true, respawnAt: 0, shieldUntil: 0,
          combo: 0, comboUntil: 0, magnetUntil: 0, boostUntil: 0, doubleUntil: 0, level: 0, eaten: 0,
        };
        return {
          ...baseState,
          roundId, mode: 'race', phase: 'playing', now: 0, timeLeft: 100, duration: 120,
          holes: [local], entities: entityStates, pickups: {},
          landmarksEaten: 0, goldRushActive: false, lateWarned: false, lateSpawned: false,
        };
      };

      const layout = makeLayout(defs);
      r.setLayout(layout);
      const state1 = makeState(defs, 'rebuilt-dispose-1', -15.4, 15.4);
      r.loadRound(state1);
      r.sync(state1, [], 1 / 60, 1 / 60);
      r.render();

      const oldViews = defs.map((d) => r.views.get(d.id));
      const oldGroups = oldViews.map((v) => v.group);
      const oldGeoms = new Set();
      let rendererMeshes = 0;
      const materials = new Set();
      for (const v of oldViews) {
        v.group.traverse((o) => {
          if (!o.isMesh) return;
          rendererMeshes += 1;
          oldGeoms.add(o.geometry);
          materials.add(o.material);
        });
      }
      const disposeCounts = new Map();
      for (const geo of oldGeoms) {
        disposeCounts.set(geo, 0);
        geo.addEventListener('dispose', () => disposeCounts.set(geo, disposeCounts.get(geo) + 1));
      }

      // Loading another round destroys and rebuilds every object layer child.
      const state2 = makeState(defs, 'rebuilt-dispose-2', -15.4, 15.4);
      r.loadRound(state2);
      const allDetached = oldGroups.every((gr) => !r.objectsLayer.children.includes(gr));
      const counts = [...disposeCounts.values()];
      const newViews = defs.map((d) => r.views.get(d.id));
      const newGeometryFresh = newViews.every((v) => {
        let fresh = true;
        v.group.traverse((o) => {
          if (o.isMesh && oldGeoms.has(o.geometry)) fresh = false;
        });
        return fresh;
      });
      r.sync(state2, [], 1 / 60, 1 / 60);
      r.render();
      return {
        rendererMeshes,
        oldGeometryCount: oldGeoms.size,
        disposeCounts: counts,
        allDetached,
        newGeometryFresh,
        oldDisposed: counts.length > 0 && counts.every((n) => n >= 1),
        materialsCount: materials.size,
        drawCalls: r.renderer.info.render.calls,
      };
    },
    {
      defs: [
        {
          id: 'bld_terrace_renderer_dispose', kind: 'building', variant: 'renewal_terrace',
          x: -18, z: 13, rotY: 0, size: 3.3, score: 540, solidR: 1.8, baseY: 0.185,
          color: '#ffd166', color2: '#ff7a6e', accent: '#41c9d6', w: 4.35, d: 4.05, h: 7.7,
        },
        {
          id: 'tall_tower_renderer_dispose', kind: 'tall', variant: 'renewal_tower',
          x: 18, z: 13, rotY: 0, size: 3.75, score: 760, solidR: 1.9, baseY: 0.185,
          color: '#55cfcf', color2: '#334f86', accent: '#ffe08a', w: 4.35, d: 4.25, h: 14.5,
        },
      ],
    },
  );
  ok(rendererDispose.rendererMeshes === 4 && rendererDispose.oldGeometryCount === 2, 'real GameRenderer builds two renewal views as solid+ghost meshes', rendererDispose);
  ok(rendererDispose.materialsCount === 2, 'real GameRenderer renewal views only use the two existing shared materials', rendererDispose);
  ok(
    rendererDispose.oldDisposed && rendererDispose.allDetached && rendererDispose.newGeometryFresh,
    'real GameRenderer loadRound replacement disposes old renewal geometries, detaches old groups and allocates fresh geometry',
    rendererDispose,
  );
  ok(rendererDispose.drawCalls > 0, `renderer still draws the rebuilt city after disposal (${rendererDispose.drawCalls} draw calls)`, rendererDispose);

  // Real GameRenderer screenshots with injected defs, using the actual WebGL canvas.
  await page.evaluate(() => {
    const g = window.__game;
    const r = g.renderer;
    const baseLayout = g.sim.layout;
    const baseState = g.sim.state;
    const localSrc = baseState.holes.find((h) => h.isHuman) ?? baseState.holes[0];
    function setCamera(tx, ty, tz, dist, az = 0.72, elev = 0.62) {
      const hx = Math.sin(az) * Math.cos(elev);
      const hy = Math.sin(elev);
      const hz = Math.cos(az) * Math.cos(elev);
      r.camera.position.set(tx + hx * dist, ty + hy * dist, tz + hz * dist);
      r.camera.lookAt(tx, ty, tz);
      r.camera.updateMatrixWorld();
      r.shake = 0;
    }
    window.__rebuiltShot = async (def, opts) => {
      const layout = {
        ...baseLayout,
        version: baseLayout.version,
        entities: [def],
        entityMap: { [def.id]: def },
        entityIds: [def.id],
        pickups: [],
        goldIds: [],
        parkedIds: [],
        landmarkIds: [],
        blockThemes: { ...baseLayout.blockThemes },
        late: { ...baseLayout.late, drops: [], zones: [] },
      };
      const entities = {
        [def.id]: { id: def.id, active: true, x: def.x, z: def.z, rotY: def.rotY, respawnAt: 0, grabbed: false, bumpAt: 0 },
      };
      const detail = opts.mode === 'detail';
      const holeX = detail ? def.x + 5 : opts.holeX;
      const holeZ = detail ? def.z + 5 : opts.holeZ;
      const local = {
        ...localSrc,
        id: 'player', name: '你', isHuman: true,
        x: holeX, z: holeZ, vx: 0, vz: 0, r: opts.holeR ?? 1.15,
        score: 0, alive: true, respawnAt: 0, shieldUntil: 0,
        combo: 0, comboUntil: 0, magnetUntil: 0, boostUntil: 0, doubleUntil: 0, level: 0, eaten: 0,
      };
      const state = {
        ...baseState,
        roundId: `rebuilt-shot-${def.id}-${opts.mode}`,
        mode: 'race', phase: 'playing', now: 0, timeLeft: 100, duration: 120,
        holes: [local], entities, pickups: {},
        landmarksEaten: 0, goldRushActive: false, lateWarned: false, lateSpawned: false,
      };
      r.setLayout(layout);
      r.loadRound(state);
      // Let the real gameplay camera/lighting settle around the local hole.
      for (let i = 0; i < 24; i++) r.sync(state, [], 1 / 24, 1 / 24);
      const holesWereVisible = r.holesLayer.visible;
      if (detail) {
        r.holesLayer.visible = false;
        setCamera(opts.tx ?? def.x, opts.ty ?? 1.2, opts.tz ?? def.z, opts.dist, opts.az ?? 0.72, opts.elev ?? 0.35);
      }
      r.render();
      const gl = r.renderer.getContext();
      const dataUrl = r.renderer.domElement.toDataURL('image/png');
      if (detail) r.holesLayer.visible = holesWereVisible;
      return {
        dataUrl,
        width: gl.drawingBufferWidth,
        height: gl.drawingBufferHeight,
        viewVisible: r.views.get(def.id)?.group.visible === true,
        drawCalls: r.renderer.info.render.calls,
      };
    };
  });

  const shots = [];
  for (const shot of SHOTS) {
    const res = await page.evaluate(
      ({ def, opts }) => window.__rebuiltShot(def, opts),
      { def: shot.def, opts: { mode: shot.mode, holeX: shot.holeX, holeZ: shot.holeZ, holeR: shot.holeR, tx: shot.tx, ty: shot.ty, tz: shot.tz, dist: shot.dist, az: shot.az, elev: shot.elev } },
    );
    const buf = Buffer.from(String(res.dataUrl).split(',')[1] || '', 'base64');
    const filePath = path.join(OUT, shot.file);
    fs.writeFileSync(filePath, buf);
    const pngOk = buf.length > 24 && buf.toString('ascii', 1, 4) === 'PNG';
    const width = buf.length >= 24 ? buf.readUInt32BE(16) : 0;
    const height = buf.length >= 24 ? buf.readUInt32BE(20) : 0;
    ok(
      pngOk && width === res.width && height === res.height && res.width > 0 && res.height > 0 && buf.length > 12000 && res.viewVisible && res.drawCalls > 0,
      `${shot.file}: real WebGL screenshot captured (${width}×${height}, ${buf.length} bytes, ${res.drawCalls} draw calls)`,
      { filePath, bytes: buf.length, ...res, dataUrl: undefined },
    );
    shots.push({ name: shot.file, path: filePath, bytes: buf.length, width, height });
  }
  ok(errors.length === 0, 'no runtime errors during createBuildingView checks, disposal, or screenshot rendering', errors);

  report = {
    generatedAt: new Date().toISOString(),
    browser: await browser.version(),
    baseUrl: `http://127.0.0.1:${port}`,
    outputDir: OUT,
    passed,
    newVariants: direct.newCases,
    ordinaryBaselines: direct.ordinary,
    rendererDisposal: rendererDispose,
    screenshots: shots,
  };
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`\nREBUILT BUILDINGS PASS — ${passed} checks`);
  console.log(`Screenshots: ${OUT}`);
  for (const s of shots) console.log(`  - ${s.path}`);
} finally {
  if (browser) await browser.close();
  await vite.close();
}
