// Real GameRenderer.sync() regressions for camera shake feedback.
// Drives the actual renderer in headless Chrome with real SimState/events (no new test hooks):
// online local vs remote/fill-AI holeEat, levelUp and building-eat (landmark/tall/building/house),
// world animation/light FX preservation, single-player original feedback, and mixed frames.
// Usage: node tests/online-feedback.renderer.mjs
import { chromium } from 'playwright-core';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const DT = 1 / 60;
const DECAY = Math.pow(0.0025, DT);
let passed = 0;
function ok(cond, message, detail) {
  if (!cond) {
    const extra = detail === undefined ? '' : `\n  detail: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
    throw new Error(`ASSERT FAILED: ${message}${extra}`);
  }
  passed += 1;
  console.log(`  ✓ ${message}`);
}
function near(a, b, eps, message) {
  ok(Math.abs(a - b) <= eps, message, { a, b, eps, expectedAfterDecay: b });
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
  const page = await browser.newPage({ viewport: { width: 1024, height: 700 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  await page.goto(`http://127.0.0.1:${port}/?quality=low`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__game?.appPhase === 'menu', null, { timeout: 15000 });

  const results = await page.evaluate(() => {
    const g = window.__game;
    const base = g.sim.state;
    const layout = g.sim.layout;
    const DT = 1 / 60;

    const buildingDefs = {};
    for (const kind of ['landmark', 'tall', 'building', 'house']) {
      buildingDefs[kind] = layout.entities.filter((d) => d.kind === kind).map((def) => ({
        def,
        st: base.entities[def.id],
      }));
    }
    const pick = (kind) => {
      const target = buildingDefs[kind][0];
      if (!target) throw new Error(`layout has no ${kind} entity for regression test`);
      return target;
    };

    function holesFor(spec) {
      return spec.map((h, i) => {
        const src = base.holes[i % base.holes.length];
        return {
          ...src,
          id: h.id,
          name: h.id,
          isHuman: Boolean(h.isHuman),
          x: h.x ?? (i - 1) * 7,
          z: h.z ?? 2,
          vx: 0,
          vz: 0,
          r: 1.15,
          alive: true,
          respawnAt: 0,
          boostUntil: 0,
          combo: 0,
          comboUntil: 0,
        };
      });
    }

    let state = base;
    function makeEvent(e) {
      if (e.type === 'holeEat') {
        const victim = state.holes.find((h) => h.id === e.victimId);
        const eater = state.holes.find((h) => h.id === e.eaterId);
        return {
          type: 'holeEat',
          eaterId: e.eaterId,
          victimId: e.victimId,
          toX: eater ? eater.x : 0,
          toZ: eater ? eater.z : 0,
          x: victim ? victim.x : 0,
          z: victim ? victim.z : 0,
          points: 25,
          multiplier: 1,
          combo: 1,
          color: victim ? victim.colorA : '#ff3d9a',
          color2: victim ? victim.colorB : '#22e3ff',
          victimWasHuman: e.victimWasHuman,
        };
      }
      if (e.type === 'levelUp') {
        return { type: 'levelUp', holeId: e.holeId, level: 2, levelName: '测试等级' };
      }
      if (e.type === 'eat') {
        const target = pick(e.kind);
        const def = target.def;
        const hole = state.holes.find((h) => h.id === e.holeId);
        const x = target.st?.x ?? def.x;
        const z = target.st?.z ?? def.z;
        return {
          type: 'eat',
          holeId: e.holeId,
          entityId: def.id,
          kind: def.kind,
          variant: def.variant ?? '',
          x,
          z,
          basePoints: 10,
          points: 10,
          multiplier: 1,
          combo: 1,
          toX: hole?.x ?? 0,
          toZ: hole?.z ?? 0,
          size: def.size ?? 1,
          color: '#ff8b72',
          color2: '#fff1c0',
        };
      }
      throw new Error(`unknown event ${e.type}`);
    }

    function activeParticles() {
      return g.renderer.fx.pool.filter((p) => p.active).length;
    }
    function activeRings() {
      return g.renderer.fx.rings.filter((r) => r.active).length;
    }

    function runScenario(scenario) {
      state = {
        ...base,
        roundId: scenario.roundId,
        mode: 'race',
        phase: 'playing',
        holes: holesFor(scenario.holes),
      };
      const events = scenario.events.map(makeEvent);
      g.renderer.loadRound(state, layout);
      const before = {
        shake: g.renderer.shake,
        particles: activeParticles(),
        rings: activeRings(),
      };
      g.renderer.sync(state, events, DT, DT);
      return {
        beforeShake: before.shake,
        beforeParticles: before.particles,
        beforeRings: before.rings,
        shake: g.renderer.shake,
        particles: activeParticles(),
        rings: activeRings(),
        holeEatAnims: events.filter((e) => e.type === 'holeEat').map((e) => g.renderer.holeAnims.has(e.victimId)),
        eatSinks: events.filter((e) => e.type === 'eat').map((e) => Boolean(g.renderer.entityRuntime.get(e.entityId)?.sink)),
        levelUpPulses: events.filter((e) => e.type === 'levelUp').map((e) => (g.renderer.holeViews.get(e.holeId)?.pulse ?? 0) > 0),
      };
    }

    const onlineHoles = [
      { id: 'p1', isHuman: true },
      { id: 'p2', isHuman: false },
      { id: 'p3', isHuman: false },
      { id: 'ai_1', isHuman: false },
    ];
    const onlineHolesNoP3 = [
      { id: 'p1', isHuman: true },
      { id: 'p2', isHuman: false },
      { id: 'ai_1', isHuman: false },
    ];
    const offlineHoles = [
      { id: 'player', isHuman: true },
      { id: 'ai_pink', isHuman: false },
      { id: 'ai_mint', isHuman: false },
    ];

    const scenarios = [
      // ---- existing holeEat identity regressions ----
      {
        name: 'online holeEat: I eat another human -> light',
        roundId: 'm_TEST_1', holes: onlineHoles,
        events: [{ type: 'holeEat', eaterId: 'p1', victimId: 'p2', victimWasHuman: true }],
        expectedShake: 0.16,
      },
      {
        name: 'online holeEat: I am eaten -> strong',
        roundId: 'm_TEST_1', holes: onlineHoles,
        events: [{ type: 'holeEat', eaterId: 'p2', victimId: 'p1', victimWasHuman: true }],
        expectedShake: 0.32,
      },
      {
        name: 'online holeEat: I eat AI -> light',
        roundId: 'm_TEST_1', holes: onlineHolesNoP3,
        events: [{ type: 'holeEat', eaterId: 'p1', victimId: 'ai_1', victimWasHuman: false }],
        expectedShake: 0.16,
      },
      {
        name: 'online holeEat: unrelated players -> no shake',
        roundId: 'm_TEST_1', holes: onlineHoles,
        events: [{ type: 'holeEat', eaterId: 'p2', victimId: 'p3', victimWasHuman: true }],
        expectedShake: 0,
      },
      {
        name: 'online holeEat: local hole is not first in array',
        roundId: 'm_TEST_2',
        holes: [{ id: 'p2', isHuman: false }, { id: 'p7', isHuman: true }, { id: 'ai_1', isHuman: false }],
        events: [{ type: 'holeEat', eaterId: 'p7', victimId: 'p2', victimWasHuman: true }],
        expectedShake: 0.16,
      },
      {
        name: 'offline holeEat: player eats AI',
        roundId: 'local-777', holes: offlineHoles,
        events: [{ type: 'holeEat', eaterId: 'player', victimId: 'ai_pink', victimWasHuman: false }],
        expectedShake: 0.16,
      },
      {
        name: 'offline holeEat: player is eaten',
        roundId: 'local-777', holes: offlineHoles,
        events: [{ type: 'holeEat', eaterId: 'ai_pink', victimId: 'player', victimWasHuman: true }],
        expectedShake: 0.32,
      },
      {
        name: 'offline holeEat: AI eats AI keeps original world shake',
        roundId: 'local-777', holes: offlineHoles,
        events: [{ type: 'holeEat', eaterId: 'ai_pink', victimId: 'ai_mint', victimWasHuman: false }],
        expectedShake: 0.16,
      },

      // ---- levelUp: local vs remote human / fill-in AI vs offline ----
      {
        name: 'online levelUp: local player keeps strong shake',
        roundId: 'm_TEST_1', holes: onlineHoles,
        events: [{ type: 'levelUp', holeId: 'p1' }],
        expectedShake: 0.2,
      },
      {
        name: 'online levelUp: remote human -> no local shake',
        roundId: 'm_TEST_1', holes: onlineHoles,
        events: [{ type: 'levelUp', holeId: 'p2' }],
        expectedShake: 0,
      },
      {
        name: 'online levelUp: fill-in AI -> no local shake',
        roundId: 'm_TEST_1', holes: onlineHoles,
        events: [{ type: 'levelUp', holeId: 'ai_1' }],
        expectedShake: 0,
      },
      {
        name: 'offline levelUp: local player keeps original shake',
        roundId: 'local-777', holes: offlineHoles,
        events: [{ type: 'levelUp', holeId: 'player' }],
        expectedShake: 0.2,
      },
      {
        name: 'offline levelUp: AI keeps original shake',
        roundId: 'local-777', holes: offlineHoles,
        events: [{ type: 'levelUp', holeId: 'ai_pink' }],
        expectedShake: 0.2,
      },

      // ---- eat buildings: local keeps, all online remote humans/fill AI never shake ----
      ...['landmark', 'tall', 'building', 'house'].flatMap((kind) => {
        const def = pick(kind).def;
        const localShake = kind === 'landmark' ? 0.26 : kind === 'tall' || kind === 'building' ? 0.12 + (def.size ?? 1) * 0.02 : 0.07;
        return [
          {
            name: `online eat: local player eats ${kind} -> keeps strength ${localShake.toFixed(3)}`,
            roundId: 'm_TEST_1', holes: onlineHoles,
            events: [{ type: 'eat', holeId: 'p1', kind }],
            expectedShake: localShake,
          },
          {
            name: `online eat: remote human eats ${kind} -> no local shake`,
            roundId: 'm_TEST_1', holes: onlineHoles,
            events: [{ type: 'eat', holeId: 'p2', kind }],
            expectedShake: 0,
          },
          {
            name: `online eat: fill-in AI eats ${kind} -> no local shake`,
            roundId: 'm_TEST_1', holes: onlineHoles,
            events: [{ type: 'eat', holeId: 'ai_1', kind }],
            expectedShake: 0,
          },
        ];
      }),
      {
        name: 'offline eat: AI eats landmark keeps original shake',
        roundId: 'local-777', holes: offlineHoles,
        events: [{ type: 'eat', holeId: 'ai_pink', kind: 'landmark' }],
        expectedShake: 0.26,
      },
      {
        name: 'offline eat: player eats house keeps original shake',
        roundId: 'local-777', holes: offlineHoles,
        events: [{ type: 'eat', holeId: 'player', kind: 'house' }],
        expectedShake: 0.07,
      },

      // ---- mixed events in one sync frame never clear/override existing local shake ----
      {
        name: 'mixed online: local death strong then remote levelUps/eats -> keeps 0.32',
        roundId: 'm_TEST_1', holes: onlineHoles,
        events: [
          { type: 'holeEat', eaterId: 'p2', victimId: 'p1', victimWasHuman: true },
          { type: 'levelUp', holeId: 'p2' },
          { type: 'levelUp', holeId: 'ai_1' },
          { type: 'eat', holeId: 'p2', kind: 'landmark' },
          { type: 'eat', holeId: 'ai_1', kind: 'house' },
        ],
        expectedShake: 0.32,
      },
      {
        name: 'mixed online: remote levelUps/eats before local death strong -> keeps 0.32',
        roundId: 'm_TEST_1', holes: onlineHoles,
        events: [
          { type: 'levelUp', holeId: 'p2' },
          { type: 'levelUp', holeId: 'ai_1' },
          { type: 'eat', holeId: 'p2', kind: 'landmark' },
          { type: 'eat', holeId: 'ai_1', kind: 'house' },
          { type: 'holeEat', eaterId: 'p2', victimId: 'p1', victimWasHuman: true },
        ],
        expectedShake: 0.32,
      },
      {
        name: 'mixed online: local house eat 0.07 + remote landmark eat -> keeps 0.07 (no remote 0.26, no clear)',
        roundId: 'm_TEST_1', holes: onlineHoles,
        events: [
          { type: 'eat', holeId: 'p1', kind: 'house' },
          { type: 'eat', holeId: 'p2', kind: 'landmark' },
        ],
        expectedShake: 0.07,
      },
      {
        name: 'mixed online: local levelUp 0.2 + remote levelUp/eat -> keeps 0.2',
        roundId: 'm_TEST_1', holes: onlineHoles,
        events: [
          { type: 'levelUp', holeId: 'p1' },
          { type: 'levelUp', holeId: 'p2' },
          { type: 'levelUp', holeId: 'ai_1' },
          { type: 'eat', holeId: 'p2', kind: 'landmark' },
        ],
        expectedShake: 0.2,
      },
    ];

    return scenarios.map((scenario) => ({
      name: scenario.name,
      expectedShake: scenario.expectedShake,
      ...runScenario(scenario),
    }));
  });

  ok(errors.length === 0, 'page loaded and ran GameRenderer.sync without runtime errors', errors);

  for (const r of results) {
    const expectedAfter = r.expectedShake * DECAY;
    const worldFxPreserved = r.beforeParticles === 0 && r.beforeRings === 0 && r.particles > 0 && r.rings > 0;
    const eventVisualsPreserved =
      r.holeEatAnims.every(Boolean) &&
      r.eatSinks.every(Boolean) &&
      r.levelUpPulses.every(Boolean);
    const shakeMatches = r.expectedShake === 0
      ? r.shake === 0
      : Math.abs(r.shake - expectedAfter) <= 1e-6;
    ok(
      r.beforeShake === 0 && shakeMatches && worldFxPreserved && eventVisualsPreserved,
      r.name,
      {
        ...r,
        expectedAfterDecay: expectedAfter,
        worldFxPreserved,
        eventVisualsPreserved,
      },
    );
  }

  console.log(`\nONLINE FEEDBACK RENDERER PASS — ${passed} checks`);
} finally {
  if (browser) await browser.close();
  await vite.close();
}
