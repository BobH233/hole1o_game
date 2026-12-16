// Standalone real-browser regression test for the coast water / zone paving depth fixes.
// Verifies the ocean wave trough envelope stays above every lower water plane, audits all
// coast/ground horizontal top faces for near-coplanar overlaps, checks that physical
// surface heights are untouched, and writes moved-camera screenshots to a temp directory.
//
// Usage: node tests/coast-rendering.mjs
// Optional: COAST_OUT=/path/to/temp-dir CHROME_PATH=/path/to/chrome
// The Vite server always binds an ephemeral 127.0.0.1 port (never a fixed port).
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const OUT = process.env.COAST_OUT
  ? path.resolve(process.env.COAST_OUT)
  : fs.mkdtempSync(path.join(os.tmpdir(), 'black-hole-coast-rendering-'));
fs.mkdirSync(OUT, { recursive: true });

let passed = 0;
function ok(cond, message, detail) {
  if (!cond) {
    const extra = detail === undefined ? '' : `\n  detail: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
    throw new Error(`ASSERT FAILED: ${message}${extra}`);
  }
  passed += 1;
  console.log(`  ✓ ${message}`);
}

const vite = await createServer({
  root: ROOT,
  configFile: false,
  logLevel: 'silent',
  server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false, watch: null },
});
await vite.listen();
const address = vite.httpServer?.address();
const port = address && typeof address === 'object' ? address.port : 0;
if (!port) {
  await vite.close();
  throw new Error('failed to bind ephemeral Vite port');
}

let browser = null;
try {
  browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--ignore-gpu-blocklist', '--enable-webgl', '--enable-unsafe-swiftshader', '--disable-gpu-sandbox', '--mute-audio'],
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  await page.goto(`http://127.0.0.1:${port}/?quality=high`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__game?.appPhase === 'menu', null, { timeout: 20000 });
  // Freeze the menu rAF loop so renderer.sync()/render() calls are deterministic.
  await page.evaluate(() => {
    window.requestAnimationFrame = () => 0;
  });
  await page.waitForTimeout(150);

  console.log('\n[coast] water trough envelope');
  const water = await page.evaluate(() => {
    const g = window.__game;
    g.renderer.sync(g.sim.state, [], 0, 0);
    g.renderer.render();
    const scene = g.renderer.scene;
    const ocean = scene.getObjectByName('ocean-surface');
    const backdrop = scene.getObjectByName('water-backdrop');
    const deep = scene.getObjectByName('ocean-deep-plane');
    const vs = String(ocean?.material?.vertexShader ?? '');
    const ampMatch = vs.match(/float\s+amp\s*=\s*([0-9.]+)\s*\+\s*([0-9.]+)\s*\*\s*smoothstep/);
    return {
      oceanY: ocean?.position?.y ?? null,
      backdropY: backdrop?.position?.y ?? null,
      deepY: deep?.position?.y ?? null,
      ampA: ampMatch ? Number(ampMatch[1]) : null,
      ampB: ampMatch ? Number(ampMatch[2]) : null,
      hasWaveTerms: vs.includes('sin(wp.x * 0.24 + uTime * 1.2)') && vs.includes('sin(wp.z * 0.37 - uTime * 0.9)'),
      hasTimeUniform: Boolean(ocean?.material?.uniforms?.uTime),
      oceanVertices: ocean?.geometry?.getAttribute('position')?.count ?? 0,
    };
  });
  const maxAmp = (water.ampA ?? 0) + (water.ampB ?? 0);
  const troughY = (water.oceanY ?? 0) - maxAmp;
  ok(water.oceanY !== null && water.backdropY !== null && water.deepY !== null, 'ocean, backdrop and deep-water meshes exist', water);
  ok(water.ampA === 0.018 && water.ampB === 0.045 && water.hasWaveTerms && water.hasTimeUniform && water.oceanVertices > 1000, 'WATER_VERT still animates the original wave field on a subdivided surface', water);
  ok(water.backdropY <= troughY - 0.05, 'water backdrop stays >= 50 mm below the deepest wave trough', { troughY: +troughY.toFixed(4), backdropY: water.backdropY, clearance: +(water.backdropY - troughY).toFixed(4) });
  ok(water.deepY <= troughY - 0.15, 'deep-water plane stays >= 150 mm below the deepest wave trough', { troughY: +troughY.toFixed(4), deepY: water.deepY, clearance: +(water.deepY - troughY).toFixed(4) });

  console.log('\n[coast] paving / boardwalk / sand top-face overlap audit');
  const audit = await page.evaluate(() => {
    const g = window.__game;
    g.renderer.sync(g.sim.state, [], 0, 0);
    g.renderer.render();
    const scene = g.renderer.scene;
    scene.updateMatrixWorld(true);
    const names = new Set([
      'water-backdrop',
      'outer-ground',
      'zone-ground-paving',
      'boardwalk-base',
      'boardwalk-deck',
      'beach-sand',
      'beach-wet-strip',
      'ocean-deep-plane',
    ]);
    const tris = [];
    const meshes = [];
    const oceanSurfaces = [];
    scene.traverse((o) => {
      if (o.isMesh && o.name === 'ocean-surface') oceanSurfaces.push(o);
      if (!o.isMesh || !names.has(o.name)) return;
      const geo = o.geometry;
      const pos = geo.getAttribute('position');
      const idx = geo.index;
      meshes.push({
        name: o.name,
        triangles: idx ? idx.count / 3 : pos.count / 3,
        vertices: pos.count,
      });
      const m = o.matrixWorld.elements;
      const get = (i) => {
        const x = pos.getX(i);
        const y = pos.getY(i);
        const z = pos.getZ(i);
        return [
          m[0] * x + m[4] * y + m[8] * z + m[12],
          m[1] * x + m[5] * y + m[9] * z + m[13],
          m[2] * x + m[6] * y + m[10] * z + m[14],
        ];
      };
      const count = idx ? idx.count : pos.count;
      for (let k = 0; k < count; k += 3) {
        const ia = idx ? idx.getX(k) : k;
        const ib = idx ? idx.getX(k + 1) : k + 1;
        const ic = idx ? idx.getX(k + 2) : k + 2;
        const a = get(ia);
        const b = get(ib);
        const c = get(ic);
        const ux = b[0] - a[0];
        const uy = b[1] - a[1];
        const uz = b[2] - a[2];
        const vx = c[0] - a[0];
        const vy = c[1] - a[1];
        const vz = c[2] - a[2];
        const nx = uy * vz - uz * vy;
        const ny = uz * vx - ux * vz;
        const nz = ux * vy - uy * vx;
        const len = Math.hypot(nx, ny, nz);
        if (len < 1e-9) continue;
        if (ny / len < 0.999) continue; // upward-facing horizontal face only
        if (Math.abs(a[1] - b[1]) > 1e-4 || Math.abs(a[1] - c[1]) > 1e-4) continue;
        tris.push({
          mesh: o.name,
          a: [a[0], a[2]],
          b: [b[0], b[2]],
          c: [c[0], c[2]],
          y: (a[1] + b[1] + c[1]) / 3,
        });
      }
    });

    const polyArea2 = (p) => {
      let s = 0;
      for (let i = 0; i < p.length; i++) {
        const q = p[(i + 1) % p.length];
        s += p[i][0] * q[1] - q[0] * p[i][1];
      }
      return s / 2;
    };
    const clipArea = (poly, cp) => {
      const orient = polyArea2(cp) >= 0 ? 1 : -1;
      const inside = (p, a, b) => orient * ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])) >= -1e-12;
      const intersect = (p, q, a, b) => {
        const denom = (q[0] - p[0]) * (b[1] - a[1]) - (q[1] - p[1]) * (b[0] - a[0]);
        if (Math.abs(denom) < 1e-15) return q;
        const t = ((a[0] - p[0]) * (b[1] - a[1]) - (a[1] - p[1]) * (b[0] - a[0])) / denom;
        return [p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])];
      };
      let out = poly;
      for (let i = 0; i < cp.length; i++) {
        const a = cp[i];
        const b = cp[(i + 1) % cp.length];
        const inp = out;
        out = [];
        if (!inp.length) break;
        for (let j = 0; j < inp.length; j++) {
          const cur = inp[j];
          const prev = inp[(j + inp.length - 1) % inp.length];
          const cin = inside(cur, a, b);
          const pin = inside(prev, a, b);
          if (cin) {
            if (!pin) out.push(intersect(prev, cur, a, b));
            out.push(cur);
          } else if (pin) {
            out.push(intersect(prev, cur, a, b));
          }
        }
      }
      return Math.abs(polyArea2(out));
    };

    const issues = [];
    let minSharedGap = Infinity;
    const MIN_GAP = 0.01;
    for (let i = 0; i < tris.length; i++) {
      const A = tris[i];
      const ax0 = Math.min(A.a[0], A.b[0], A.c[0]);
      const ax1 = Math.max(A.a[0], A.b[0], A.c[0]);
      const az0 = Math.min(A.a[1], A.b[1], A.c[1]);
      const az1 = Math.max(A.a[1], A.b[1], A.c[1]);
      for (let j = i + 1; j < tris.length; j++) {
        const B = tris[j];
        const dy = Math.abs(A.y - B.y);
        if (dy >= MIN_GAP) continue;
        const bx0 = Math.min(B.a[0], B.b[0], B.c[0]);
        const bx1 = Math.max(B.a[0], B.b[0], B.c[0]);
        const bz0 = Math.min(B.a[1], B.b[1], B.c[1]);
        const bz1 = Math.max(B.a[1], B.b[1], B.c[1]);
        if (ax0 >= bx1 - 1e-6 || bx0 >= ax1 - 1e-6 || az0 >= bz1 - 1e-6 || bz0 >= az1 - 1e-6) continue;
        const area = clipArea([A.a, A.b, A.c], [B.a, B.b, B.c]);
        if (area > 1e-4) {
          issues.push({
            a: A.mesh,
            b: B.mesh,
            yA: +A.y.toFixed(4),
            yB: +B.y.toFixed(4),
            gap: +dy.toFixed(4),
            area: +area.toFixed(4),
            x: +((Math.max(ax0, bx0) + Math.min(ax1, bx1)) / 2).toFixed(2),
            z: +((Math.max(az0, bz0) + Math.min(az1, bz1)) / 2).toFixed(2),
          });
        }
      }
    }

    // Minimum vertical gap among genuinely overlapping top faces (any gap >= MIN_GAP).
    for (let i = 0; i < tris.length; i++) {
      const A = tris[i];
      const ax0 = Math.min(A.a[0], A.b[0], A.c[0]);
      const ax1 = Math.max(A.a[0], A.b[0], A.c[0]);
      const az0 = Math.min(A.a[1], A.b[1], A.c[1]);
      const az1 = Math.max(A.a[1], A.b[1], A.c[1]);
      for (let j = i + 1; j < tris.length; j++) {
        const B = tris[j];
        const dy = Math.abs(A.y - B.y);
        if (dy < MIN_GAP || dy > minSharedGap) continue;
        const bx0 = Math.min(B.a[0], B.b[0], B.c[0]);
        const bx1 = Math.max(B.a[0], B.b[0], B.c[0]);
        const bz0 = Math.min(B.a[1], B.b[1], B.c[1]);
        const bz1 = Math.max(B.a[1], B.b[1], B.c[1]);
        if (ax0 >= bx1 - 1e-6 || bx0 >= ax1 - 1e-6 || az0 >= bz1 - 1e-6 || bz0 >= az1 - 1e-6) continue;
        if (clipArea([A.a, A.b, A.c], [B.a, B.b, B.c]) > 1e-4) minSharedGap = dy;
      }
    }

    const countName = (name) => meshes.filter((m) => m.name === name).length;
    const info = g.renderer.renderer.info.render;
    return {
      meshes,
      topTriangles: tris.length,
      issues: issues.slice(0, 12),
      issueCount: issues.length,
      minSharedGap: Number.isFinite(minSharedGap) ? +minSharedGap.toFixed(4) : null,
      singleMeshes: {
        zone: countName('zone-ground-paving'),
        deck: countName('boardwalk-deck'),
        base: countName('boardwalk-base'),
        sand: countName('beach-sand'),
        ocean: oceanSurfaces.length,
      },
      drawCalls: info.calls,
      renderedTriangles: info.triangles,
    };
  });
  ok(audit.meshes.length >= 8 && audit.topTriangles > 1000, 'all coast/ground layers are present for the depth audit', audit.meshes);
  ok(audit.issueCount === 0, 'no overlapping upward top faces sit closer than 10 mm vertically', audit.issues);
  ok(audit.minSharedGap !== null && audit.minSharedGap >= 0.0119, 'minimum overlapping top-face clearance is >= 12 mm', { minSharedGap: audit.minSharedGap });
  ok(
    audit.singleMeshes.zone === 1 && audit.singleMeshes.deck === 1 && audit.singleMeshes.base === 1 && audit.singleMeshes.sand === 1 && audit.singleMeshes.ocean === 1,
    'coast ground layers remain one mesh each (no extra draw calls)',
    audit.singleMeshes,
  );

  console.log('\n[coast] gameplay surface heights unchanged');
  const heights = await page.evaluate(async () => {
    const { surfaceY, playableGroundKind } = await import('/src/game/sim/layout.ts');
    const points = [
      ['north market', -10, -62.5, 0.02, 'zone'],
      ['south garden', 20, 62.5, 0.02, 'zone'],
      ['north boardwalk end', 63.5, -62.5, 0.13, 'boardwalk'],
      ['south boardwalk end', 63.5, 62.5, 0.13, 'boardwalk'],
      ['north beach end', 72, -62.5, 0.055, 'beach'],
      ['south beach end', 72, 62.5, 0.055, 'beach'],
      ['boardwalk middle', 63.5, 0, 0.13, 'boardwalk'],
      ['pier', 72, 35.2, 0.23, 'pier'],
    ];
    return points.map(([label, x, z, expected, kind]) => ({
      label,
      x,
      z,
      expected,
      y: surfaceY(x, z),
      kind,
      actualKind: playableGroundKind(x, z),
    }));
  });
  ok(
    heights.every((h) => Math.abs(h.y - h.expected) < 1e-9 && h.actualKind === h.kind),
    'surfaceY / playableGroundKind match the original gameplay constants at both coasts',
    heights,
  );

  console.log('\n[coast] moved-camera screenshots');
  const views = [
    ['01-menu-overview', null],
    ['02-ocean-high-angle', [100, 70, 90, 190, 0, 0]],
    ['03-north-market', [-20, 55, -105, -10, 0, -62.5]],
    ['04-north-boardwalk-end', [45, 32, -82, 63.5, 0, -62.5]],
    ['05-south-garden', [40, 55, 105, 20, 0, 62.5]],
    ['06-south-boardwalk-end', [45, 32, 82, 63.5, 0, 62.5]],
    ['07-south-beach-end', [90, 30, 72, 72, 0, 62.5]],
    ['08-west-sports', [-118, 40, -35, -73, 0, 0]],
  ];
  const shots = [];
  for (const [name, setup] of views) {
    const dataUrl = await page.evaluate((setup) => {
      const g = window.__game;
      const r = g.renderer;
      if (setup) {
        const cam = r.camera;
        cam.position.set(setup[0], setup[1], setup[2]);
        cam.lookAt(setup[3], setup[4], setup[5]);
        cam.updateMatrixWorld();
        r.render();
      } else {
        // restore the real menu camera, then freeze-time render it
        r.sync(g.sim.state, [], 0, 0);
        r.render();
      }
      return r.renderer.domElement.toDataURL('image/png');
    }, setup);
    const buf = Buffer.from(String(dataUrl).split(',')[1] || '', 'base64');
    const file = path.join(OUT, `${name}.png`);
    fs.writeFileSync(file, buf);
    shots.push({ name, bytes: buf.length, file });
    ok(buf.length > 10_000, `captured ${name}.png`, { bytes: buf.length });
  }

  // A second nearby camera for the ocean/north/south close views: catches any geometry
  // that visibly pops or overlaps while moving the camera.
  for (const [name, setup] of [
    ['02b-ocean-moved', [112, 76, 96, 190, 0, 0]],
    ['04b-north-boardwalk-moved', [50, 35, -78, 63.5, 0, -62.5]],
    ['06b-south-boardwalk-moved', [50, 35, 78, 63.5, 0, 62.5]],
  ]) {
    const dataUrl = await page.evaluate((setup) => {
      const r = window.__game.renderer;
      const cam = r.camera;
      cam.position.set(setup[0], setup[1], setup[2]);
      cam.lookAt(setup[3], setup[4], setup[5]);
      cam.updateMatrixWorld();
      r.render();
      return r.renderer.domElement.toDataURL('image/png');
    }, setup);
    const buf = Buffer.from(String(dataUrl).split(',')[1] || '', 'base64');
    const file = path.join(OUT, `${name}.png`);
    fs.writeFileSync(file, buf);
    shots.push({ name, bytes: buf.length, file });
  }

  ok(errors.length === 0, 'no page/console errors during the browser run', errors);
  console.log(`  stats: topFaces=${audit.topTriangles} overlaps=${audit.issueCount} minGap=${audit.minSharedGap}m drawCalls=${audit.drawCalls} renderedTriangles=${audit.renderedTriangles}`);
  console.log(`  water: trough=${troughY.toFixed(3)} backdrop=${water.backdropY} deep=${water.deepY}`);
  console.log(`  screenshots (${shots.length}): ${OUT}`);
  for (const s of shots) console.log(`    ${s.file} (${s.bytes} bytes)`);
  console.log(`\n[coast] PASS (${passed} checks)`);
} finally {
  if (browser) await browser.close();
  await vite.close();
}
