// Independent browser verification for the online penalty client UI and P08/P10 view hooks.
// Loads the real production modules through an ephemeral Vite server, injects authoritative
// PartyState snapshots into PenaltyUI, and drives the real minimap / HoleView / renderer.
// Usage: node tests/penalty.ui.mjs
import { chromium } from 'playwright-core';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
if (!port || port === 19246) {
  await vite.close();
  throw new Error(`invalid ephemeral Vite port: ${port}`);
}
const URL = `http://127.0.0.1:${port}/?quality=low`;
console.log(`vite ${URL}`);

const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--ignore-gpu-blocklist', '--enable-webgl', '--enable-unsafe-swiftshader', '--disable-gpu-sandbox', '--mute-audio'],
});

async function openPage(viewport = { width: 1280, height: 800 }, dpr = 1) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: dpr });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  await page.goto(URL, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__game?.appPhase === 'menu', null, { timeout: 25000 });
  await page.evaluate(() => document.fonts.ready);
  await injectPenaltyUI(page);
  return { context, page, errors };
}

async function injectPenaltyUI(page) {
  await page.evaluate(async () => {
    // The main integration already owns one PenaltyUI instance; detach it so this isolated
    // harness instance is the only layer under test.
    document.querySelectorAll('.penalty-ui').forEach((node) => node.remove());
    const mod = await import('/src/game/penaltyUI.ts');
    window.__penaltyMod = mod;
    window.__puActions = [];
    window.__pu = new mod.PenaltyUI(document.getElementById('app'), (action) => {
      window.__puActions.push(action);
    });
    window.__players = [
      { playerId: 'p1', name: '我' },
      { playerId: 'p2', name: '阿澈' },
      { playerId: 'p3', name: '小满' },
      { playerId: 'p4', name: '路人' },
    ];
    window.__puUpdate = (state, selfId = 'p1', tick = 100, players = window.__players) => {
      window.__pu.update(state, selfId, tick, players);
    };
    window.__clearActions = () => {
      window.__puActions.length = 0;
    };
    window.__baseState = (over = {}) => ({ markers: [], candies: [], ...over });
  });
}

async function readUi(page) {
  return page.evaluate(() => {
    const visible = (el) => {
      if (!el) return false;
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return !el.classList.contains('is-hidden') && cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    };
    const offer = document.querySelector('.pu-offer');
    const effect = document.querySelector('.pu-effect');
    const dark = document.querySelector('.pu-dark');
    return {
      offerVisible: visible(offer),
      effectVisible: visible(effect),
      darkVisible: visible(dark),
      offerName: document.querySelector('.pu-offer-name')?.textContent ?? '',
      offerTime: document.querySelector('.pu-offer-time')?.textContent ?? '',
      offerDesc: document.querySelector('.pu-offer-desc')?.textContent ?? '',
      offerKind: offer?.dataset.kind ?? '',
      targets: [...document.querySelectorAll('.pu-target')].map((b) => ({
        id: b.dataset.targetId,
        name: b.textContent,
        selected: b.classList.contains('is-selected'),
        pressed: b.getAttribute('aria-pressed'),
        disabled: b.disabled,
      })),
      confirmDisabled: document.querySelector('.pu-confirm')?.disabled ?? null,
      abandonDisabled: document.querySelector('.pu-abandon')?.disabled ?? null,
      effectName: document.querySelector('.pu-effect-name')?.textContent ?? '',
      effectHint: document.querySelector('.pu-effect-hint')?.textContent ?? '',
      effectTime: document.querySelector('.pu-effect-time')?.textContent ?? '',
      effectKind: effect?.dataset.kind ?? '',
      darkKind: dark?.dataset.kind ?? '',
      actions: window.__puActions.slice(),
    };
  });
}

const update = (page, state, selfId = 'p1', tick = 100, players) =>
  page.evaluate(
    ({ state, selfId, tick, players }) => {
      if (players === undefined) window.__puUpdate(state, selfId, tick);
      else window.__puUpdate(state, selfId, tick, players);
    },
    { state, selfId, tick, players },
  );

const clickTarget = (page, id) => page.locator(`.pu-target[data-target-id="${id}"]`).click();
const clickConfirm = (page) => page.locator('.pu-confirm').click();
const clickAbandon = (page) => page.locator('.pu-abandon').click();
const settleFrames = (page, n = 3) =>
  page.evaluate(
    (count) =>
      new Promise((resolve) => {
        let left = count;
        const step = () => {
          left -= 1;
          if (left <= 0) resolve(true);
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
    n,
  );

try {
  const { context, page, errors } = await openPage({ width: 1280, height: 800 }, 1);

  console.log('\n[A1] PenaltyUI lifecycle: hidden without party state, non-blocking shell');
  {
    await update(page, undefined);
    let ui = await readUi(page);
    ok(!ui.offerVisible && !ui.effectVisible && !ui.darkVisible, 'undefined state hides picker / effect / P01 overlay');
    const shell = await page.evaluate(() => {
      const layer = document.querySelector('.penalty-ui');
      const cs = getComputedStyle(layer);
      const hud = document.getElementById('hud');
      return {
        exists: Boolean(layer),
        parentId: layer?.parentElement?.id ?? '',
        pointerEvents: cs.pointerEvents,
        zIndex: Number(cs.zIndex),
        hudZ: Number(getComputedStyle(hud).zIndex),
        visibleText: [...(layer?.querySelectorAll('*') ?? [])]
          .filter((el) => getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0)
          .map((el) => el.textContent?.trim() ?? '')
          .join(''),
      };
    });
    ok(shell.exists && shell.parentId === 'app', 'PenaltyUI mounts a single layer under the supplied root');
    ok(shell.pointerEvents === 'none' && shell.zIndex < shell.hudZ, 'layer is click-through and sits below the HUD stacking layer', shell);
    ok(shell.visibleText === '', 'empty UI renders no visible stale text');
  }

  console.log('\n[A2] offer picker: explicit real-target selection, confirm/abandon, no auto-lock (including 2p)');
  {
    const offer = { id: 'o-1', kind: 'P04', owner: 'p1', targets: ['p2', 'p3', 'ghost', 'p1'], untilTick: 220 };
    await update(page, await page.evaluate((offer) => window.__baseState({ offer }), offer), 'p1', 100);
    let ui = await readUi(page);
    ok(ui.offerVisible && ui.offerName === '糖浆路面' && ui.offerTime === '剩余 6 秒', 'owner sees the rolled effect and 6 s countdown', ui);
    ok(ui.offerDesc.includes('转向'), 'picker describes the effect counterplay', ui.offerDesc);
    ok(ui.targets.length === 2 && ui.targets[0].id === 'p2' && ui.targets[1].id === 'p3', 'only eligible real opponents from offer.targets + players are listed (no self, no ghosts)', ui.targets);
    ok(ui.targets.every((t) => !t.selected && t.pressed === 'false') && ui.confirmDisabled === true, 'no target preselected and confirm disabled before explicit choice', ui.targets);
    ok(ui.actions.length === 0, 'rendering an offer sends nothing automatically');

    // Two-player room: one opponent only, still must be explicitly selected + confirmed.
    await update(page, { markers: [], candies: [], offer: { id: 'o-2p', kind: 'P01', owner: 'p1', targets: ['p2'], untilTick: 220 } }, 'p1', 100, [
      { playerId: 'p1', name: '我' },
      { playerId: 'p2', name: '阿澈' },
    ]);
    ui = await readUi(page);
    ok(ui.targets.length === 1 && ui.targets[0].id === 'p2' && !ui.targets[0].selected && ui.confirmDisabled, '2-player room with a single target is not auto-locked');
    await sleep(160);
    ui = await readUi(page);
    ok(ui.actions.length === 0, 'waiting never auto-confirms a two-player offer');
    await clickTarget(page, 'p2');
    ui = await readUi(page);
    ok(ui.targets[0].selected && ui.confirmDisabled === false && ui.actions.length === 0, 'clicking the only target selects it without sending yet', ui);
    await clickConfirm(page);
    ui = await readUi(page);
    ok(JSON.stringify(ui.actions) === JSON.stringify([{ type: 'target', id: 'o-2p', target: 'p2' }]), 'confirm sends exactly one target action', ui.actions);
    ok(ui.targets[0].disabled && ui.confirmDisabled && ui.abandonDisabled, 'after sending, duplicate clicks are blocked while awaiting server state');
    await page.evaluate(() => window.__puUpdate(window.__baseState({ offer: { id: 'o-2p', kind: 'P01', owner: 'p1', targets: ['p2'], untilTick: 220 } }), 'p1', 100));
    await page.locator('.pu-confirm').click({ force: true }).catch(() => {});
    ui = await readUi(page);
    ok(ui.actions.length === 1, 'same pending offer never re-sends on repeated update/click');

    await update(page, { markers: [], candies: [], offer: { id: 'o-2p', kind: 'P01', owner: 'p1', targets: ['p2'], untilTick: 220 } }, 'p1', 115);
    ok(!(await readUi(page)).abandonDisabled, 'stale pending target unlocks after missing acknowledgement');
    await page.evaluate(() => {
      const send = window.__pu.send;
      window.__pu.send = () => false;
      document.querySelector('.pu-abandon').click();
      window.__pu.send = send;
    });
    ok(!(await readUi(page)).abandonDisabled, 'failure to send does not lock the offer');

    // Abandon path sends target:null.
    await page.evaluate(() => window.__clearActions());
    await update(page, { markers: [], candies: [], offer: { id: 'o-3', kind: 'P07', owner: 'p1', targets: ['p2', 'p3'], untilTick: 220 } }, 'p1', 100);
    await clickTarget(page, 'p3');
    await clickAbandon(page);
    ui = await readUi(page);
    ok(JSON.stringify(ui.actions) === JSON.stringify([{ type: 'target', id: 'o-3', target: null }]), 'abandon sends target:null for this offer', ui.actions);
    ok(ui.abandonDisabled && ui.confirmDisabled, 'abandon pending disables further actions');

    // New offer id resets selection and pending state.
    await page.evaluate(() => window.__clearActions());
    await update(page, { markers: [], candies: [], offer: { id: 'o-4', kind: 'P10', owner: 'p1', targets: ['p2', 'p3'], untilTick: 220 } }, 'p1', 100);
    ui = await readUi(page);
    ok(ui.offerVisible && ui.targets.every((t) => !t.selected) && ui.confirmDisabled === true && ui.abandonDisabled === false, 'new offer starts with an empty selection, disabled confirm and enabled abandon', ui);
    ok(ui.targets.every((t) => !t.disabled), 'new offer clears previous pending lock');

    // Not the owner: no picker at all.
    await update(page, { markers: [], candies: [], offer: { id: 'o-5', kind: 'P02', owner: 'p3', targets: ['p1', 'p2'], untilTick: 220 } }, 'p1', 100);
    ui = await readUi(page);
    ok(!ui.offerVisible && ui.actions.length === 0, 'offer owned by another player never shows a picker or sends actions');
  }

  console.log('\n[A3] invalidation, target list changes, 20 Hz tick countdown, expiry');
  {
    await page.evaluate(() => window.__clearActions());
    await update(page, { markers: [], candies: [], offer: { id: 'o-inv', kind: 'P08', owner: 'p1', targets: ['p2', 'p3'], untilTick: 220 } }, 'p1', 100);
    await clickTarget(page, 'p2');
    let ui = await readUi(page);
    ok(ui.targets.find((t) => t.id === 'p2').selected && !ui.confirmDisabled, 'target p2 selected before invalidation');

    // p2 dies/leaves: offer same id, targets now only p3. Selection must clear, never auto-reassign.
    await update(page, { markers: [], candies: [], offer: { id: 'o-inv', kind: 'P08', owner: 'p1', targets: ['p3'], untilTick: 220 } }, 'p1', 100);
    ui = await readUi(page);
    ok(ui.targets.length === 1 && ui.targets[0].id === 'p3' && !ui.targets[0].selected, 'invalid selected target is removed and p3 is NOT auto-selected', ui.targets);
    ok(ui.confirmDisabled === true && ui.actions.length === 0, 'confirm disabled after invalidation; no action auto-sent', ui);
    await update(page, { markers: [], candies: [], offer: { id: 'o-inv', kind: 'P08', owner: 'p1', targets: ['p3'], untilTick: 220 } }, 'p1', 100);
    await clickTarget(page, 'p3');
    await clickConfirm(page);
    ui = await readUi(page);
    ok(JSON.stringify(ui.actions) === JSON.stringify([{ type: 'target', id: 'o-inv', target: 'p3' }]), 'reselecting valid p3 then confirming sends p3');

    // Selected target missing from players list also clears.
    await page.evaluate(() => window.__clearActions());
    await update(page, { markers: [], candies: [], offer: { id: 'o-gone', kind: 'P02', owner: 'p1', targets: ['p2'], untilTick: 220 } }, 'p1', 100, [
      { playerId: 'p1', name: '我' },
      { playerId: 'p2', name: '阿澈' },
    ]);
    await clickTarget(page, 'p2');
    await update(page, { markers: [], candies: [], offer: { id: 'o-gone', kind: 'P02', owner: 'p1', targets: ['p2'], untilTick: 220 } }, 'p1', 100, [
      { playerId: 'p1', name: '我' },
    ]);
    ui = await readUi(page);
    ok(ui.targets.length === 0 && ui.confirmDisabled && ui.actions.length === 0, 'target disappearing from players list drops the selection with empty-state hint');

    // Tick-driven countdown at 20 Hz.
    await page.evaluate(() => window.__clearActions());
    const offerTick = { id: 'o-tick', kind: 'P04', owner: 'p1', targets: ['p2'], untilTick: 220 };
    await update(page, { markers: [], candies: [], offer: offerTick }, 'p1', 100);
    ui = await readUi(page);
    ok(ui.offerTime === '剩余 6 秒', 'tick 100 / untilTick 220 shows 6 s (120 ticks / 20Hz)');
    await sleep(260);
    ui = await readUi(page);
    ok(ui.offerTime === '剩余 6 秒', 'wall-clock delay alone does not change countdown or expire offer');
    await update(page, { markers: [], candies: [], offer: offerTick }, 'p1', 102);
    ui = await readUi(page);
    ok(ui.offerTime === '剩余 5.9 秒', 'tick +2 updates countdown to 5.9 s using 20 Hz tick units', ui.offerTime);
    await update(page, { markers: [], candies: [], offer: offerTick }, 'p1', 120);
    ui = await readUi(page);
    ok(ui.offerTime === '剩余 5 秒', 'tick +20 decrements countdown by exactly 1 second', ui.offerTime);
    await update(page, { markers: [], candies: [], offer: offerTick }, 'p1', 219);
    ui = await readUi(page);
    ok(ui.offerTime === '剩余 0.1 秒' && ui.offerVisible, 'last tick before deadline shows 0.1 s and remains interactable', ui.offerTime);
    await update(page, { markers: [], candies: [], offer: offerTick }, 'p1', 220);
    ui = await readUi(page);
    ok(!ui.offerVisible && ui.actions.length === 0, 'deadline tick hides/clears offer without sending an action');
  }

  console.log('\n[A4] mini-game freeze: hidden and selection preserved, timer paused');
  {
    await page.evaluate(() => window.__clearActions());
    const offer = { id: 'o-game', kind: 'P04', owner: 'p1', targets: ['p2', 'p3'], untilTick: 220 };
    await update(page, { markers: [], candies: [], offer }, 'p1', 100);
    await clickTarget(page, 'p2');
    await page.evaluate((offer) => {
      window.__puUpdate(window.__baseState({ game: { id: 'g1' }, offer }), 'p1', 100);
    }, offer);
    let ui = await readUi(page);
    ok(!ui.offerVisible && !ui.effectVisible && !ui.darkVisible, 'active party mini-game hides picker and penalty overlays');
    ok(ui.actions.length === 0, 'opening mini-game sends no implicit action');
    await page.evaluate((offer) => {
      window.__puUpdate(window.__baseState({ game: { id: 'g1' }, offer }), 'p1', 170);
    }, offer);
    ui = await readUi(page);
    ok(!ui.offerVisible && ui.actions.length === 0, 'mini-game duration is hidden and still no auto action');
    // Server did not extend untilTick in this case; local freeze must still preserve remaining 6s + selection.
    await update(page, { markers: [], candies: [], offer }, 'p1', 170);
    ui = await readUi(page);
    ok(ui.offerVisible && ui.offerTime === '剩余 6 秒', 'after mini-game the frozen remaining time is retained (tick 170 - 70 frozen ticks)', ui.offerTime);
    ok(ui.targets.find((t) => t.id === 'p2')?.selected && !ui.confirmDisabled, 'after mini-game the preserved p2 selection is still selected and confirmable', ui.targets);
    ok(ui.actions.length === 0, 'returning from mini-game does not auto-send preserved selection');
    await clickConfirm(page);
    ui = await readUi(page);
    ok(JSON.stringify(ui.actions) === JSON.stringify([{ type: 'target', id: 'o-game', target: 'p2' }]), 'preserved selection can be explicitly confirmed after mini-game');
  }

  console.log('\n[A5] active-effect prompts for P01/P02/P04/P07/P08/P09/P10; expired/other-target hidden');
  {
    const expect = {
      P01: ['视野变暗', '中央'],
      P02: ['定身', '无法移动'],
      P04: ['糖浆路面', '转向'],
      P07: ['消化不良', '1/3'],
      P08: ['迷雾导航', '热区'],
      P09: ['尾巴漏糖', '糖果'],
      P10: ['纸箱伪装', '纸箱'],
    };
    for (const [kind, [name, hint]] of Object.entries(expect)) {
      await page.evaluate(
        ({ kind }) => {
          window.__puUpdate(
            window.__baseState({ effect: { id: `e-${kind}`, kind, target: 'p1', untilTick: 180, progress: kind === 'P07' ? 1 : kind === 'P09' ? 2 : undefined } }),
            'p1',
            100,
          );
        },
        { kind },
      );
      const ui = await readUi(page);
      ok(ui.effectVisible && ui.effectName === name && ui.effectHint.includes(hint), `${kind} effect prompt shows ${name} and actionable hint`, { hint: ui.effectHint });
      ok(ui.effectKind === kind && ui.effectTime === '4秒', `${kind} prompt keeps tick-derived remaining time and kind`, { time: ui.effectTime, kind: ui.effectKind });
      ok(ui.darkVisible === (kind === 'P01'), `${kind === 'P01' ? 'P01 shows dark vignette' : `${kind} shows no dark vignette`}`);
    }
    await update(page, { markers: [], candies: [], effect: { id: 'e-other', kind: 'P01', target: 'p2', untilTick: 180 } }, 'p1', 100);
    let ui = await readUi(page);
    ok(!ui.effectVisible && !ui.darkVisible, 'effect targeting another player does not affect self UI or vignette');
    await update(page, { markers: [], candies: [], effect: { id: 'e-exp', kind: 'P01', target: 'p1', untilTick: 180 } }, 'p1', 180);
    ui = await readUi(page);
    ok(!ui.effectVisible && !ui.darkVisible, 'expired effect hides prompt and P01 vignette');
  }

  console.log('\n[B1] P01 dark vision keeps center clear, pointer-through and HUD visible in live round');
  {
    await page.evaluate(() => window.__game.debug.startWithSeed('race', 424242, 7));
    await settleFrames(page, 5);
    await sleep(120);
    await update(page, { markers: [], candies: [], effect: { id: 'e-p01', kind: 'P01', target: 'p1', untilTick: 160 } }, 'p1', 100);
    const p01 = await page.evaluate(() => {
      const dark = document.querySelector('.pu-dark');
      const cs = getComputedStyle(dark);
      const hud = document.getElementById('hud');
      const score = document.querySelector('.score-card');
      const timer = document.getElementById('hud-timer');
      const layer = document.querySelector('.penalty-ui');
      const center = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
      return {
        display: cs.display,
        visibility: cs.visibility,
        pointerEvents: cs.pointerEvents,
        backgroundImage: cs.backgroundImage,
        opacity: cs.opacity,
        rect: (() => { const r = dark.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })(),
        viewport: { w: innerWidth, h: innerHeight },
        hudDisplay: getComputedStyle(hud).display,
        hudVisible: !hud.classList.contains('is-hidden'),
        scoreVisible: getComputedStyle(score).display !== 'none' && score.getBoundingClientRect().width > 0,
        timerText: timer?.textContent ?? '',
        hudZ: Number(getComputedStyle(hud).zIndex),
        layerZ: Number(getComputedStyle(layer).zIndex),
        centerHitIsCanvas: center?.id === 'game' || center?.tagName === 'CANVAS',
        centerHitClass: center?.className ?? '',
      };
    });
    ok(p01.display !== 'none' && p01.visibility === 'visible' && p01.rect.w >= p01.viewport.w - 1 && p01.rect.h >= p01.viewport.h - 1, 'P01 vignette covers the full viewport', p01.rect);
    ok(p01.pointerEvents === 'none', 'P01 vignette never intercepts pointer/touch input', p01.pointerEvents);
    ok(/radial-gradient/i.test(p01.backgroundImage), 'P01 uses radial vignette', p01.backgroundImage);
    ok(/rgba\(3,\s*6,\s*18,\s*0\)\s*0%/.test(p01.backgroundImage) && /rgba\(3,\s*6,\s*18,\s*0\)\s*42%/.test(p01.backgroundImage), 'P01 center stays transparent through 42%', p01.backgroundImage);
    ok(/rgba\(1,\s*3,\s*10,\s*0\.96\)/.test(p01.backgroundImage), 'P01 outer edge darkens almost fully', p01.backgroundImage);
    ok(p01.hudVisible && p01.hudDisplay !== 'none' && p01.scoreVisible && p01.timerText.length > 0, 'HUD, score card and timer remain visible during P01', p01);
    ok(p01.layerZ < p01.hudZ, 'P01 overlay paints below the HUD layer', { layerZ: p01.layerZ, hudZ: p01.hudZ });
    ok(p01.centerHitIsCanvas, 'center of screen remains click-through to the game canvas', { hit: p01.centerHitClass });
    await update(page, undefined);
    const clearedUi = await readUi(page);
    ok(!clearedUi.darkVisible, 'leaving party state removes P01 vignette');
  }

  console.log('\n[B2] P08 minimap setFog: hides heat, keeps base + player markers, restores heat');
  {
    await settleFrames(page, 4);
    await sleep(420);
    const readMap = () =>
      page.evaluate(() => {
        const c = document.querySelector('#mini-map canvas');
        const ctx = c.getContext('2d');
        const img = ctx.getImageData(0, 0, c.width, c.height).data;
        const snap = window.__game.minimap.getDebugSnapshot();
        const dpr = snap.dpr || 1;
        const markerPx = snap.markers.map((m) => ({ x: m.x * dpr, y: m.y * dpr }));
        const nearMarker = (x, y) => markerPx.some((m) => Math.hypot(x - m.x, y - m.y) <= 13 * dpr);
        let warm = 0;
        let nonBlank = 0;
        for (let i = 0; i < img.length; i += 4) {
          const r = img[i], g = img[i + 1], b = img[i + 2], a = img[i + 3];
          if (a > 0) nonBlank += 1;
          if (!(a > 120 && r > 186 && g > 74 && r - b > 62 && r > g)) continue;
          const px = (i / 4) % c.width;
          const py = Math.floor(i / 4 / c.width);
          if (!nearMarker(px, py)) warm += 1;
        }
        const self = snap.markers.find((m) => m.role === 'self');
        let selfWhite = 0;
        if (self) {
          for (let a = 0; a < 24; a++) {
            const ang = (a / 24) * Math.PI * 2;
            for (let rad = 2; rad <= 10; rad += 0.5) {
              const px = Math.round(self.x * dpr + Math.cos(ang) * rad * dpr);
              const py = Math.round(self.y * dpr + Math.sin(ang) * rad * dpr);
              if (px < 0 || py < 0 || px >= c.width || py >= c.height) continue;
              const i = (py * c.width + px) * 4;
              if (img[i] >= 236 && img[i + 1] >= 232 && img[i + 2] >= 220) selfWhite += 1;
            }
          }
        }
        return {
          warm,
          nonBlank,
          selfWhite,
          stats: window.__game.minimap.getStats(),
          snap,
        };
      });
    const before = await readMap();
    ok(before.stats.visible && before.stats.heatHasData && before.stats.heatResourceCount > 100, 'baseline minimap visible with real edible heat', { resources: before.stats.heatResourceCount });
    ok(before.warm > 50 && before.selfWhite >= 8, 'baseline minimap draws warm heat pixels and self marker ring', { warm: before.warm, selfWhite: before.selfWhite });
    const baselineHeatBlits = before.stats.heatBlits;
    const baselineHeatUpdates = before.stats.heatUpdates;

    await page.evaluate(() => window.__game.minimap.setFog(true));
    await settleFrames(page, 4);
    await sleep(160);
    const fogged = await readMap();
    ok(fogged.stats.fog === true && fogged.snap.fog === true, 'minimap reports fog active in stats + debug snapshot');
    ok(fogged.warm === 0, 'P08 fog removes every warm heat pixel from the rendered canvas', { warm: fogged.warm });
    ok(fogged.nonBlank > 1000, 'P08 fog retains the base map (canvas not blank)');
    ok(fogged.snap.markers.length === before.snap.markers.length && fogged.snap.markerRoles.self === 1 && fogged.selfWhite >= 8, 'P08 fog preserves all player markers including self ring', { markers: fogged.snap.markers.length, selfWhite: fogged.selfWhite });
    ok(fogged.stats.playerUpdates > before.stats.playerUpdates, 'player marker updates continue while fogged');
    await sleep(220);
    const foggedLater = await readMap();
    ok(foggedLater.stats.heatBlits === baselineHeatBlits && foggedLater.stats.heatUpdates === baselineHeatUpdates, 'fog skips heat blits/computation (no wasted heat work)', { blits: [baselineHeatBlits, foggedLater.stats.heatBlits], updates: [baselineHeatUpdates, foggedLater.stats.heatUpdates] });
    ok(foggedLater.warm === 0 && foggedLater.selfWhite >= 8, 'fog stays active across frames with markers still drawn');

    await page.evaluate(() => window.__game.minimap.setFog(false));
    await settleFrames(page, 3);
    await sleep(120);
    const cleared = await readMap();
    ok(cleared.stats.fog === false && cleared.warm > 50 && cleared.stats.heatHasData, 'clearing fog restores warm heat pixels', { warm: cleared.warm });
    ok(cleared.stats.heatBlits > baselineHeatBlits && cleared.stats.heatUpdates > baselineHeatUpdates, 'clearing fog recomputes/blits heat layer again');
    ok(cleared.selfWhite >= 8 && cleared.snap.markers.length === before.snap.markers.length, 'markers remain intact after fog clears');

    await page.evaluate(() => window.__game.minimap.setFog(true));
    await page.evaluate(() => window.__game.minimap.reset());
    const afterReset = await page.evaluate(() => window.__game.minimap.getStats());
    ok(afterReset.fog === false, 'reset() clears P08 fog state');
  }

  console.log('\n[B3] P10 HoleView setBoxDisguise: identical neutral box, real size/shield/label preserved');
  {
    const result = await page.evaluate(async () => {
      const { HoleView } = await import('/src/game/render/holeView.ts');
      const mk = (id, name, colorA, colorB, r) => {
        const hv = new HoleView({ id, name, isHuman: true, colorA, colorB, colorC: '#ffe04a', spawnX: 0, spawnZ: 0 });
        const hole = { id, name, isHuman: true, colorA, colorB, colorC: '#ffe04a', x: 12, z: -7, vx: 0, vz: 0, r, score: 0, alive: true, respawnAt: 0, shieldUntil: 5, combo: 0, comboUntil: 0, magnetUntil: 0, boostUntil: 0, doubleUntil: 0, level: 1, eaten: 0 };
        hv.update(1 / 60, 1.4, hole, 0.03, 1, true);
        return { hv, hole };
      };
      const a = mk('a', '阿澈', '#ff3d9a', '#22e3ff', 2.4);
      const b = mk('b', '小满', '#2fe0b0', '#ffb020', 1.1);
      const boxA = a.hv.container.getObjectByName('box-disguise');
      const boxAChildrenBefore = boxA.children.length;
      const initial = {
        boxHidden: boxA.visible === false,
        diskVisible: a.hv.container.getObjectByName('hole-disk').visible,
        labelVisible: a.hv.label.visible,
        shieldVisible: a.hv.shield.visible,
      };
      a.hv.setBoxDisguise(true);
      a.hv.setBoxDisguise(true);
      b.hv.setBoxDisguise(true);
      a.hv.update(1 / 60, 1.5, a.hole, 0.03, 1, true);
      const boxB = b.hv.container.getObjectByName('box-disguise');
      const colors = [];
      let hasTexture = false;
      for (const hv of [a.hv, b.hv]) {
        hv.container.getObjectByName('box-disguise').traverse((o) => {
          if (o.isMesh) {
            const mat = o.material;
            if (mat.map) hasTexture = true;
            if (mat.color) colors.push(mat.color.getHexString());
          }
        });
      }
      const childSig = (hv) =>
        hv.container.getObjectByName('box-disguise').children
          .map((m) => {
            const p = m.geometry.parameters;
            return `${m.geometry.type}:${p.width}x${p.height}x${p.depth}:${m.material.color.getHexString()}:${m.position.y.toFixed(3)}`;
          })
          .join('|');
      const disguised = {
        boxVisible: boxA.visible,
        boxBVisible: boxB.visible,
        diskHidden: a.hv.container.getObjectByName('hole-disk').visible === false,
        rimHidden: a.hv.rim.visible === false,
        accentHidden: a.hv.accentRim.visible === false,
        lipHidden: a.hv.innerLip.visible === false,
        arcHidden: a.hv.arcGroup.visible === false,
        sparkHidden: a.hv.sparkGroup.visible === false,
        labelVisible: a.hv.label.visible,
        labelY: a.hv.label.position.y,
        boxTop: 1.05 * a.hole.r,
        shieldVisible: a.hv.shield.visible,
        bodyScaleA: a.hv.body.scale.x,
        bodyScaleB: b.hv.body.scale.x,
        expectedScaleA: a.hole.r,
        expectedScaleB: b.hole.r,
        posX: a.hv.container.position.x,
        posZ: a.hv.container.position.z,
        boxAChildrenBefore,
        boxAChildrenAfter: boxA.children.length,
        identicalStructure: childSig(a.hv) === childSig(b.hv),
        colors: [...new Set(colors)],
        hasTexture,
        opponentColorsLeaked: colors.some((c) => ['ff3d9a', '22e3ff', '2fe0b0', 'ffb020', 'ffe04a'].includes(c)),
        isBoxDisguised: a.hv.isBoxDisguised(),
      };
      a.hv.setBoxDisguise(false);
      const restored = {
        boxHidden: boxA.visible === false,
        diskVisible: a.hv.container.getObjectByName('hole-disk').visible,
        rimVisible: a.hv.rim.visible,
        accentVisible: a.hv.accentRim.visible,
        lipVisible: a.hv.innerLip.visible,
        arcVisible: a.hv.arcGroup.visible,
        sparkVisible: a.hv.sparkGroup.visible,
        isBoxDisguised: a.hv.isBoxDisguised(),
      };
      return { initial, disguised, restored };
    });
    ok(result.initial.boxHidden && result.initial.diskVisible && result.initial.labelVisible && result.initial.shieldVisible, 'HoleView starts with normal hole visual and hidden box model', result.initial);
    ok(result.disguised.boxVisible && result.disguised.boxBVisible && result.disguised.diskHidden && result.disguised.rimHidden && result.disguised.accentHidden && result.disguised.lipHidden && result.disguised.arcHidden && result.disguised.sparkHidden, 'setBoxDisguise(true) swaps hole visuals for the box model', result.disguised);
    ok(result.disguised.isBoxDisguised === true && result.disguised.boxAChildrenAfter === result.disguised.boxAChildrenBefore, 'setBoxDisguise is idempotent and does not add resources on repeated calls');
    ok(result.disguised.identicalStructure, 'all disguised opponents use the exact same box geometry/colors/placement (equal-looking boxes)');
    ok(!result.disguised.hasTexture && !result.disguised.opponentColorsLeaked && result.disguised.colors.length <= 3, 'box uses only neutral cardboard materials (no textures / opponent colors leaked)', result.disguised.colors);
    ok(Math.abs(result.disguised.bodyScaleA - result.disguised.expectedScaleA) < 1e-6 && Math.abs(result.disguised.bodyScaleB - result.disguised.expectedScaleB) < 1e-6, 'real hole radius scale is preserved for different opponents (danger size retained)', { a: result.disguised.bodyScaleA, b: result.disguised.bodyScaleB });
    ok(result.disguised.posX === 12 && result.disguised.posZ === -7, 'position/footprint anchor is unchanged', { x: result.disguised.posX, z: result.disguised.posZ });
    ok(result.disguised.labelVisible && result.disguised.labelY > result.disguised.boxTop, 'floating name/threat label stays visible above the taller box', { labelY: result.disguised.labelY, boxTop: result.disguised.boxTop });
    ok(result.disguised.shieldVisible, 'respawn protection shield remains visible during box disguise');
    ok(result.restored.boxHidden && result.restored.diskVisible && result.restored.rimVisible && result.restored.accentVisible && result.restored.lipVisible && result.restored.arcVisible && result.restored.sparkVisible && result.restored.isBoxDisguised === false, 'setBoxDisguise(false) restores the original hole visual');

    // Real renderer hole view integration (renderer.sync keeps updating the disguised view normally).
    const live = await page.evaluate(async () => {
      const g = window.__game;
      const holes = g.sim.state.holes;
      const opponent = holes.find((h) => !h.isHuman) ?? holes[1];
      const hv = g.renderer.getHoleView(opponent.id);
      if (!hv) return { missing: true };
      hv.setBoxDisguise(true);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const box = hv.container.getObjectByName('box-disguise');
      const during = {
        boxVisible: box?.visible === true,
        diskHidden: hv.container.getObjectByName('hole-disk')?.visible === false,
        containerVisible: hv.container.visible,
        labelVisible: hv.label.visible,
        scaleMatches: Math.abs(hv.body.scale.x - opponent.r) < 1e-6,
        xMatches: Math.abs(hv.container.position.x - opponent.x) < 1e-6,
        zMatches: Math.abs(hv.container.position.z - opponent.z) < 1e-6,
      };
      hv.setBoxDisguise(false);
      await new Promise((resolve) => requestAnimationFrame(resolve));
      return { missing: false, during, afterBox: box?.visible, afterDisk: hv.container.getObjectByName('hole-disk')?.visible, selfBox: g.renderer.getHoleView(g.sim.state.holes.find((h) => h.isHuman).id)?.container.getObjectByName('box-disguise')?.visible };
    });
    ok(!live.missing && live.during.boxVisible && live.during.diskHidden && live.during.containerVisible && live.during.labelVisible, 'real renderer HoleView supports box disguise while keeping label/container visible', live);
    ok(live.during.scaleMatches && live.during.xMatches && live.during.zMatches, 'disguised opponent keeps real radius scale and live position', live.during);
    ok(live.afterBox === false && live.afterDisk === true && live.selfBox === false, 'opponent restores after setBoxDisguise(false); local self view untouched');
  }

  // P01/P08/P10 effect state while mini-game active also hides overlay controls (already checked offer; check effect too).
  console.log('\n[B4] mini-game hides P01 dark overlay and effect prompt without sending actions');
  {
    await page.evaluate(() => {
      window.__clearActions();
      window.__puUpdate(
        window.__baseState({
          game: { id: 'g2' },
          effect: { id: 'e-game-p01', kind: 'P01', target: 'p1', untilTick: 180 },
          offer: { id: 'o-game-2', kind: 'P04', owner: 'p1', targets: ['p2'], untilTick: 180 },
        }),
        'p1',
        100,
      );
    });
    const ui = await readUi(page);
    ok(!ui.darkVisible && !ui.effectVisible && !ui.offerVisible && ui.actions.length === 0, 'mini-game hides P01/effect/offer and sends nothing');
    await update(page, { markers: [], candies: [] });
  }

  ok(errors.length === 0, 'desktop penalty flow: no page/console errors', errors.slice(0, 5));
  await context.close();

  console.log('\n[C1] mobile 320x568 + landscape 844x390: picker fits viewport, touch-friendly, non-blocking');
  for (const vp of [{ width: 320, height: 568 }, { width: 844, height: 390 }]) {
    const { context: mctx, page: mpage, errors: merr } = await openPage(vp, 2);
    await mpage.evaluate(() => window.__game.debug.startWithSeed('race', 424242, 7));
    await settleFrames(mpage, 4);
    await update(mpage, { markers: [], candies: [], offer: { id: 'o-m', kind: 'P07', owner: 'p1', targets: ['p2', 'p3', 'p4'], untilTick: 220 } }, 'p1', 100);
    const geo = await mpage.evaluate(() => {
      const offer = document.querySelector('.pu-offer');
      const r = offer.getBoundingClientRect();
      const layer = document.querySelector('.penalty-ui');
      const targets = [...document.querySelectorAll('.pu-target')].map((b) => {
        const br = b.getBoundingClientRect();
        return { id: b.dataset.targetId, w: br.width, h: br.height, left: br.left, right: br.right, top: br.top, bottom: br.bottom };
      });
      const confirm = document.querySelector('.pu-confirm').getBoundingClientRect();
      const abandon = document.querySelector('.pu-abandon').getBoundingClientRect();
      const hitOutside = document.elementFromPoint(4, innerHeight - 4);
      return {
        viewport: { w: innerWidth, h: innerHeight },
        rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
        layerPointer: getComputedStyle(layer).pointerEvents,
        offerPointer: getComputedStyle(offer).pointerEvents,
        targets,
        confirm: { w: confirm.width, h: confirm.height, left: confirm.left, right: confirm.right, bottom: confirm.bottom },
        abandon: { w: abandon.width, h: abandon.height, left: abandon.left, right: abandon.right, bottom: abandon.bottom },
        hitOutsideId: hitOutside?.id ?? '',
        areaRatio: (r.width * r.height) / (innerWidth * innerHeight),
        font: getComputedStyle(document.querySelector('.pu-target')).fontSize,
      };
    });
    const label = `${vp.width}x${vp.height}`;
    ok(geo.rect.left >= 0 && geo.rect.top >= 0 && geo.rect.right <= geo.viewport.w && geo.rect.bottom <= geo.viewport.h, `${label}: picker stays fully inside viewport`, geo.rect);
    ok(geo.rect.width <= geo.viewport.w - 8 && geo.areaRatio < 0.48, `${label}: compact non-modal card (does not cover the screen)`, { width: geo.rect.width, areaRatio: +geo.areaRatio.toFixed(2) });
    ok(geo.layerPointer === 'none' && geo.offerPointer === 'auto', `${label}: layer is click-through, only card receives pointer events`, geo);
    ok(geo.hitOutsideId === 'game', `${label}: touches outside the card still reach the game canvas`, geo.hitOutsideId);
    ok(geo.targets.length === 3 && geo.targets.every((t) => t.left >= 0 && t.right <= geo.viewport.w && t.top >= 0 && t.bottom <= geo.viewport.h && t.h >= 34 && t.w >= 44), `${label}: all target buttons fit and are touch-sized`, geo.targets);
    ok(geo.confirm.left >= 0 && geo.confirm.right <= geo.viewport.w && geo.confirm.bottom <= geo.viewport.h && geo.confirm.h >= 36, `${label}: confirm button fits viewport with touch height`, geo.confirm);
    ok(geo.abandon.left >= 0 && geo.abandon.right <= geo.viewport.w && geo.abandon.bottom <= geo.viewport.h && geo.abandon.h >= 36, `${label}: abandon button fits viewport with touch height`, geo.abandon);
    // Real touch/click flow still works at phone size.
    await clickTarget(mpage, 'p3');
    await clickConfirm(mpage);
    const actions = await mpage.evaluate(() => window.__puActions);
    ok(actions.length === 1 && actions[0].target === 'p3' && actions[0].id === 'o-m', `${label}: target + confirm works with real clicks at phone size`, actions);
    // P01 overlay + effect on phone remains inside and non-blocking.
    await update(mpage, { markers: [], candies: [], effect: { id: 'e-m', kind: 'P01', target: 'p1', untilTick: 160 } }, 'p1', 100);
    const effGeo = await mpage.evaluate(() => {
      const e = document.querySelector('.pu-effect');
      const d = document.querySelector('.pu-dark');
      const r = e.getBoundingClientRect();
      const er = d.getBoundingClientRect();
      return {
        visible: !e.classList.contains('is-hidden') && getComputedStyle(e).display !== 'none',
        rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom },
        viewport: { w: innerWidth, h: innerHeight },
        darkPointer: getComputedStyle(d).pointerEvents,
        darkCovers: er.width >= innerWidth - 1 && er.height >= innerHeight - 1,
        hit: document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.id ?? '',
      };
    });
    ok(effGeo.visible && effGeo.rect.left >= 0 && effGeo.rect.right <= effGeo.viewport.w && effGeo.rect.top >= 0 && effGeo.rect.bottom <= effGeo.viewport.h, `${label}: effect prompt fits inside viewport`, effGeo);
    ok(effGeo.darkPointer === 'none' && effGeo.darkCovers && effGeo.hit === 'game', `${label}: P01 covers viewport without blocking input`, effGeo);
    ok(merr.length === 0, `${label}: no page/console errors`, merr.slice(0, 5));
    await mctx.close();
  }

  console.log(`\nPENALTY UI PASS — ${passed} checks`);
} catch (err) {
  console.error('\nPENALTY UI FAIL');
  console.error(err?.stack || err);
  process.exitCode = 1;
} finally {
  await browser.close().catch(() => {});
  await vite.close().catch(() => {});
}
