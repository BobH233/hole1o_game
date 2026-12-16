import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const URL = process.env.URL || 'http://127.0.0.1:5173/?quality=high';
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const OUT = process.env.OUT || 'tests/screens';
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

function fmt(n) {
  return Math.round(n).toLocaleString('en-US');
}

// Real renderer keeps never-activated rebuild_* definitions unmodelled; every other definition
// (including ordinary hidden/inactive ones) must have exactly one view.
function auditEntityViews(defs, viewIds) {
  const expected = [];
  const skippedInactiveRebuild = [];
  const hiddenOrdinary = [];
  for (const d of defs) {
    const rebuild = d.id.startsWith('rebuild_');
    const active = Boolean(d.active);
    if (rebuild && !active) skippedInactiveRebuild.push(d.id);
    else expected.push(d.id);
    if (!rebuild && !active) hiddenOrdinary.push(d.id);
  }
  expected.sort();
  skippedInactiveRebuild.sort();
  hiddenOrdinary.sort();
  const actual = viewIds.slice().sort();
  const expectedSet = new Set(expected);
  const actualSet = new Set(actual);
  return {
    expectedCount: expected.length,
    actualCount: actual.length,
    expected,
    actual,
    skippedInactiveRebuild,
    hiddenOrdinaryCount: hiddenOrdinary.length,
    missing: expected.filter((id) => !actualSet.has(id)),
    extra: actual.filter((id) => !expectedSet.has(id)),
    skippedWithViews: skippedInactiveRebuild.filter((id) => actualSet.has(id)),
    hiddenOrdinaryMissing: hiddenOrdinary.filter((id) => !actualSet.has(id)),
    uniqueActual: actualSet.size === actual.length,
    exact: actual.length === expected.length && actual.every((id, i) => id === expected[i]),
  };
}

async function waitFor(page, fn, arg, timeout = 5000) {
  await page.waitForFunction(fn, arg, { timeout });
}

// Shared fixed-step scripted player used by rule tests (identical policies to tests/balance.mjs).
// Strategies: nearest (0.4s nearest edible), value (0.4s value/distance), local8 (0.8s local vision + 8-way steering).
// All share the same survival reflex and stuck/progress recovery; none gets extra speed, growth or score bonuses.
function runScriptInPage(args) {
  const { mode, mapSeed, strategy, park } = args;
  const g = window.__game;
  const sim = g.sim;
  const DT = 1 / 60;
  sim.reset(mode, 'playing', {
    mapSeed: mapSeed >>> 0,
    rngSeed: (Math.imul(mapSeed ^ (mode === 'race' ? 0x1234 : 0xabcd), 0x85ebca6b) >>> 0) || 0x1a2b3c4d,
  });
  const L = sim.layout;
  const defs = L.entityMap;
  const ids = L.entityIds;
  const BLD = new Set(['house', 'building', 'tall']);
  let targetId = null, nextThink = 0, dirX = 0, dirZ = 0, stuck = 0, avoidUntil = 0, avoidX = 0, avoidZ = 0, avoidSign = 1;
  let lastTarget = null, lastThinkX = 0, lastThinkZ = 0, blockedId = null, blockedUntil = 0;
  const log = { eats: {}, houseAt: null, buildingAt: null, levelTimes: {}, maxLevel: 0, deaths: 0, latePlayerBld: 0, latePlayerCargo: 0, latePlayerDrop: 0, lateAiCargo: 0, lateAiDrop: 0, pickupsBy: {}, rank90: null };
  let ended = false;
  let parking = false;
  let parkSwitchedAt = null;
  let path = 0;
  let pickupDetourId = null;
  let pickupDetourDone = false;
  const quantize8 = (dx, dz) => {
    const l = Math.hypot(dx, dz);
    if (l < 1e-5) return [0, 0];
    const q = Math.round(Math.atan2(dz / l, dx / l) / (Math.PI / 4)) * (Math.PI / 4);
    return [Math.cos(q), Math.sin(q)];
  };
  const chooseTarget = (p, now, s, skipBlocked) => {
    if (mode === 'landmark') {
      let best = null, bd = Infinity;
      for (const id of L.landmarkIds) {
        const d = defs[id], st = s.entities[id];
        if (!st.active || d.size > p.r * 1.0) continue;
        if (skipBlocked && id === blockedId && now < blockedUntil) continue;
        const dist = Math.hypot(st.x - p.x, st.z - p.z);
        if (dist < bd) { bd = dist; best = id; }
      }
      if (best) return best;
    }
    const vision = 20 + p.r * 1.6;
    let bestId = null, bestVal = -Infinity;
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i], d = defs[id];
      if (d.kind === 'landmark' && mode === 'landmark') continue;
      if (d.size > p.r * 1.0) continue;
      const st = s.entities[id];
      if (!st.active) continue;
      if (skipBlocked && id === blockedId && now < blockedUntil) continue;
      const dist = Math.hypot(st.x - p.x, st.z - p.z);
      const val = strategy === 'nearest' ? -dist + d.score * 0.0001 : (d.score + d.size * 20) / (dist + 6);
      if (strategy === 'local8' && dist > vision) continue;
      if (val > bestVal) { bestVal = val; bestId = id; }
    }
    return bestId;
  };
  for (let step = 0; step < 8000 && !ended; step++) {
    const s = sim.state;
    const p = s.holes.find((h) => h.isHuman);
    const now = s.now;
    const prevPX = p.x, prevPZ = p.z;
    if (park && !parking && p.alive && (s.landmarksEaten >= park.afterLandmarks || now >= park.latestSeconds)) {
      parking = true;
      parkSwitchedAt = +now.toFixed(2);
      targetId = null;
      lastTarget = null;
      dirX = 0;
      dirZ = 0;
      avoidUntil = 0;
    }
    const thinkEvery = strategy === 'local8' ? 0.8 : 0.4;
    if (!parking && now >= nextThink) {
      const prevThinkX = lastThinkX, prevThinkZ = lastThinkZ;
      nextThink = now + thinkEvery;
      // Normal value play first; after the late-objective window opens, make one real steering
      // detour to the nearest available pickup using the same joystick/move inputs as gameplay.
      if (strategy === 'value' && !pickupDetourDone && now >= 100) {
        if (pickupDetourId && !(s.pickups[pickupDetourId] && s.pickups[pickupDetourId].active)) {
          pickupDetourId = null;
          pickupDetourDone = true;
        }
        if (!pickupDetourId) {
          let best = null, bd = Infinity;
          for (const pd of L.pickups) {
            const ps = s.pickups[pd.id];
            if (!ps || !ps.active) continue;
            const dist = Math.hypot(pd.x - p.x, pd.z - p.z);
            if (dist < bd) { bd = dist; best = pd; }
          }
          if (best) pickupDetourId = best.id;
        }
      }
      if (pickupDetourId) {
        const pd = L.pickups.find((q) => q.id === pickupDetourId);
        if (pd && s.pickups[pd.id] && s.pickups[pd.id].active) {
          const pdx = pd.x - p.x, pdz = pd.z - p.z;
          const pdl = Math.hypot(pdx, pdz) || 1;
          targetId = null;
          lastTarget = null;
          lastThinkX = p.x;
          lastThinkZ = p.z;
          dirX = pdx / pdl;
          dirZ = pdz / pdl;
          if (strategy === 'local8') [dirX, dirZ] = quantize8(dirX, dirZ);
        } else {
          pickupDetourId = null;
          pickupDetourDone = true;
        }
      }
      if (!pickupDetourId) {
        let justBlocked = false;
        if (lastTarget && p.alive) {
          const st0 = s.entities[lastTarget], d0 = defs[lastTarget];
          if (st0 && st0.active && d0.size <= p.r * 1.0) {
            const before = Math.hypot(prevThinkX - st0.x, prevThinkZ - st0.z);
            const after = Math.hypot(p.x - st0.x, p.z - st0.z);
            if (before - after < thinkEvery * 1.6) { blockedId = lastTarget; blockedUntil = now + 2.2; justBlocked = true; }
          }
        }
        let next = p.alive ? chooseTarget(p, now, s, true) : null;
        if (!next && p.alive) next = chooseTarget(p, now, s, false);
        targetId = next; lastTarget = next; lastThinkX = p.x; lastThinkZ = p.z;
        if (justBlocked) {
          const l0 = Math.hypot(dirX, dirZ);
          if (l0 > 1e-3) {
            avoidSign = -avoidSign;
            const a = avoidSign * 1.3, c = Math.cos(a), sn = Math.sin(a);
            avoidX = (dirX / l0) * c - (dirZ / l0) * sn;
            avoidZ = (dirX / l0) * sn + (dirZ / l0) * c;
            avoidUntil = now + 0.55;
          }
        }
        let dx = 0, dz = 0;
        if (targetId) { const st = s.entities[targetId]; dx = st.x - p.x; dz = st.z - p.z; }
        else if (mode === 'landmark' && p.alive) {
          let bd = Infinity;
          for (const id of L.landmarkIds) {
            const st = s.entities[id];
            if (!st.active) continue;
            const d = Math.hypot(st.x - p.x, st.z - p.z);
            if (d < bd) { bd = d; dx = st.x - p.x; dz = st.z - p.z; }
          }
        }
        const l = Math.hypot(dx, dz) || 1;
        dx /= l; dz /= l;
        if (strategy === 'local8' && (dx !== 0 || dz !== 0)) [dx, dz] = quantize8(dx, dz);
        dirX = dx; dirZ = dz;
      }
    }
    if (!parking && targetId) {
      const st = s.entities[targetId], d = defs[targetId];
      if (!st || !st.active || d.size > p.r * 1.0) { dirX = 0; dirZ = 0; targetId = null; }
    }
    let mx = dirX, mz = dirZ;
    if (parking) {
      mx = 0; mz = 0;
      if (p.alive) {
        const tx = park.x - p.x, tz = park.z - p.z;
        const dl = Math.hypot(tx, tz);
        if (dl > 0.4) { mx = tx / dl; mz = tz / dl; }
      }
    } else if (now < avoidUntil) { mx = avoidX; mz = avoidZ; }
    else if (p.alive && now >= p.shieldUntil) {
      let threat = null, td = Infinity;
      for (const o of s.holes) {
        if (o === p || !o.alive || o.shieldUntil > now) continue;
        if (o.r < p.r * 1.12) continue;
        const d = Math.hypot(o.x - p.x, o.z - p.z);
        const trigger = 8.0 + o.r * 1.8;
        if (d < trigger && d < td) { threat = o; td = d; }
      }
      if (threat) {
        let fx = p.x - threat.x, fz = p.z - threat.z;
        const fl = Math.hypot(fx, fz) || 1;
        fx /= fl; fz /= fl;
        if (strategy === 'local8') [fx, fz] = quantize8(fx, fz);
        mx = fx; mz = fz;
      }
    }
    const events = sim.step(DT, { player: { seq: step + 1, moveX: mx, moveZ: mz } });
    const nowT = sim.state.now;
    const p2 = sim.state.holes.find((h) => h.isHuman);
    if (p.alive && p2.alive) path += Math.hypot(p2.x - prevPX, p2.z - prevPZ);
    if (!parking && p2.alive && (mx !== 0 || mz !== 0)) {
      if (Math.hypot(p2.vx, p2.vz) < 1.2) {
        stuck += DT;
        if (stuck > 0.35) {
          stuck = 0; avoidSign = -avoidSign;
          let ax = mx * avoidSign * 0.25 - mz * avoidSign;
          let az = mz * avoidSign * 0.25 + mx * avoidSign;
          const al = Math.hypot(ax, az) || 1;
          ax /= al; az /= al;
          if (strategy === 'local8') [ax, az] = quantize8(ax, az);
          avoidX = ax; avoidZ = az; avoidUntil = nowT + 0.7; targetId = null; nextThink = nowT + 0.05;
        }
      } else stuck = Math.max(0, stuck - DT * 1.5);
    } else stuck = 0;
    if (mode === 'race' && log.rank90 === null && nowT >= 90) {
      const ranked = [...sim.state.holes].sort((a, b) => b.score - a.score || b.r - a.r);
      log.rank90 = ranked.findIndex((h) => h.isHuman) + 1;
    }
    for (const ev of events) {
      if (ev.type === 'eat') {
        if (ev.holeId === 'player') {
          log.eats[ev.kind] = (log.eats[ev.kind] || 0) + 1;
          if (BLD.has(ev.kind)) {
            if (ev.kind === 'house' && log.houseAt === null) log.houseAt = +nowT.toFixed(2);
            if ((ev.kind === 'building' || ev.kind === 'tall') && log.buildingAt === null) log.buildingAt = +nowT.toFixed(2);
            if (nowT >= 90) log.latePlayerBld += 1;
          }
          if (nowT >= 90 && ev.kind === 'cargo') log.latePlayerCargo += 1;
          if (nowT >= 90 && ev.kind === 'drop') log.latePlayerDrop += 1;
        } else if (nowT >= 90 && ev.kind === 'cargo') log.lateAiCargo += 1;
        else if (nowT >= 90 && ev.kind === 'drop') log.lateAiDrop += 1;
      } else if (ev.type === 'levelUp' && ev.holeId === 'player') {
        log.levelTimes[ev.level] = +nowT.toFixed(2);
        log.maxLevel = Math.max(log.maxLevel, ev.level);
      } else if (ev.type === 'playerDeath') log.deaths += 1;
      else if (ev.type === 'pickup') {
        log.pickupsBy[ev.holeId] = (log.pickupsBy[ev.holeId] || 0) + 1;
        if (ev.holeId === 'player' && strategy === 'value') {
          pickupDetourId = null;
          pickupDetourDone = true;
        }
      }
      else if (ev.type === 'roundEnd') ended = true;
    }
  }
  const s = sim.state;
  const p = s.holes.find((h) => h.isHuman);
  const holes = s.holes.map((h) => ({ id: h.id, r: +h.r.toFixed(2), score: Math.round(h.score), eaten: h.eaten }));
  const topAI = holes.filter((h) => h.id !== 'player').sort((a, b) => b.score - a.score)[0];
  const landmarkDistEnd = Math.min(...L.landmarkIds.map((id) => {
    const st = s.entities[id];
    return Math.hypot(p.x - st.x, p.z - st.z);
  }));
  return {
    mode, strategy, seed: L.mapSeed, ended, elapsed: +s.now.toFixed(2),
    timeLeft: +s.timeLeft.toFixed(3), phase: s.phase, landmarksEaten: s.landmarksEaten,
    path: +path.toFixed(1), landmarkDistEnd: +landmarkDistEnd.toFixed(2),
    parkState: park ? {
      parking, switchedAt: parkSwitchedAt, target: { x: park.x, z: park.z },
      endX: +p.x.toFixed(2), endZ: +p.z.toFixed(2), endDist: +Math.hypot(p.x - park.x, p.z - park.z).toFixed(2),
    } : null,
    result: s.result ? { outcome: s.result.outcome, reason: s.result.reason, rank: s.result.playerRank, elapsed: +s.result.elapsed.toFixed(2) } : null,
    won: s.result ? s.result.outcome === 'win' : false, finalRank: s.result ? s.result.playerRank : 0,
    playerScore: Math.round(p.score), topAIScore: topAI.score, margin: Math.round(p.score - topAI.score),
    playerR: +p.r.toFixed(2), holes, houseAt: log.houseAt, buildingAt: log.buildingAt, levelTimes: log.levelTimes, maxLevel: log.maxLevel,
    deaths: log.deaths, eats: log.eats, pickupsBy: log.pickupsBy, rank90: log.rank90,
    latePlayerBld: log.latePlayerBld, latePlayerCargo: log.latePlayerCargo, latePlayerDrop: log.latePlayerDrop,
    lateAiCargo: log.lateAiCargo, lateAiDrop: log.lateAiDrop,
    finite: s.holes.every((h) => [h.x, h.z, h.r, h.score, h.vx, h.vz].every(Number.isFinite)) && Object.values(s.entities).every((e) => Number.isFinite(e.x) && Number.isFinite(e.z)),
  };
}

const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--ignore-gpu-blocklist', '--enable-webgl', '--enable-unsafe-swiftshader', '--disable-gpu-sandbox', '--mute-audio'],
});

const SECTIONS = process.env.SECTIONS ? process.env.SECTIONS.split(',') : null;
const want = (name) => !SECTIONS || SECTIONS.includes(name);
try {
  if (want('desktop')) await desktopFlow();
  if (want('rules')) await rulesFlow();
  if (want('mobile')) await mobileFlow();
  if (want('landscape')) await landscapeFlow();
  console.log(`\nSMOKE PASS — ${passed} checks`);
} catch (err) {
  console.error('\nSMOKE FAIL');
  console.error(err?.stack || err);
  process.exitCode = 1;
} finally {
  await browser.close();
}

// ===========================================================================
// Desktop: menus, controls, pickups, growth, gold rush, AI duel, results
// ===========================================================================
async function desktopFlow() {
  console.log('\n[desktop] boot & menu');
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console: ${msg.text()}`);
  });
  await page.goto(URL, { waitUntil: 'networkidle' });
  await waitFor(page, () => window.__game?.appPhase === 'menu');
  await page.waitForTimeout(800);

  const boot = await page.evaluate(() => {
    const g = window.__game;
    const q = (sel) => document.querySelector(sel);
    const rect = (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom }; };
    return {
      issues: g.debug.validateLayout(),
      fatalHidden: q('#fatal').classList.contains('is-hidden'),
      menuVisible: !q('#screen-menu').classList.contains('is-hidden'),
      hudHidden: q('#hud').classList.contains('is-hidden'),
      title: q('.title').getAttribute('aria-label'),
      modes: [...document.querySelectorAll('.mode-btn')].map((b) => b.dataset.mode),
      startText: q('#btn-start').textContent.trim(),
      canvas: rect(q('#game')),
      startBtn: rect(q('#btn-start')),
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
      zcoolLoaded: document.fonts.check('400 40px "ZCOOL KuaiLe"'),
      fredokaLoaded: document.fonts.check('700 30px "Fredoka"'),
      ids: {
        entities: Object.keys(g.sim.state.entities).sort(),
        holes: g.sim.state.holes.map((h) => h.id),
        pickups: Object.keys(g.sim.state.pickups).sort(),
      },
      defs: g.sim.layout.entities.map((d) => ({ id: d.id, active: Boolean(g.sim.state.entities[d.id]?.active) })),
      viewIds: g.renderer.getViewIds().slice().sort(),
      menuSeed: g.sim.layout.mapSeed,
      menuFp: g.debug.mapInfo().fingerprint,
      mapVersion: g.sim.layout.version,
      renderCalls: g.renderer.renderer.info.render.calls,
      renderTris: g.renderer.renderer.info.render.triangles,
    };
  });
  ok(boot.issues.length === 0, 'layout validation has no overlaps / bad ids', boot.issues);
  ok(boot.fatalHidden && boot.menuVisible && boot.hudHidden, 'menu is the initial screen and WebGL booted');
  ok(boot.title === '黑洞大冒险' && /黑洞/.test(await page.locator('.title').innerText()), 'title copy is rendered');
  ok(boot.startText.includes('开始吞噬'), 'primary start button shows 开始吞噬');
  ok(boot.modes.join(',') === 'race,landmark', 'two modes are present');
  ok(boot.canvas.x === 0 && boot.canvas.y === 0 && boot.canvas.w === 1440 && boot.canvas.h === 900, 'canvas fills the viewport');
  ok(boot.scrollW <= boot.innerW && boot.startBtn.w >= 180 && boot.startBtn.bottom < 900, 'menu has no overflow and CTA fits');
  ok(boot.zcoolLoaded && boot.fredokaLoaded, 'local display fonts are loaded');
  const bootAudit = auditEntityViews(boot.defs, boot.viewIds);
  ok(
    boot.ids.entities.length > 200 &&
      bootAudit.exact &&
      bootAudit.uniqueActual &&
      bootAudit.missing.length === 0 &&
      bootAudit.extra.length === 0 &&
      bootAudit.skippedInactiveRebuild.length > 0 &&
      bootAudit.skippedWithViews.length === 0 &&
      bootAudit.hiddenOrdinaryMissing.length === 0 &&
      bootAudit.expectedCount + bootAudit.skippedInactiveRebuild.length === boot.ids.entities.length,
    'opening skips only never-activated rebuild definitions and gives every other (including hidden) entity exactly one view',
    {
      entities: boot.ids.entities.length,
      views: boot.viewIds.length,
      expectedViews: bootAudit.expectedCount,
      skippedInactiveRebuild: bootAudit.skippedInactiveRebuild.length,
      hiddenOrdinary: bootAudit.hiddenOrdinaryCount,
      missing: bootAudit.missing,
      extra: bootAudit.extra,
      skippedWithViews: bootAudit.skippedWithViews,
      hiddenOrdinaryMissing: bootAudit.hiddenOrdinaryMissing,
    },
  );
  ok(new Set(boot.ids.entities).size === boot.ids.entities.length, 'eatable IDs are unique and stable');
  ok(boot.ids.holes.join(',') === 'player,ai_pink,ai_mint,ai_grape', 'hole IDs are stable', boot.ids.holes);
  ok(boot.ids.pickups.join(',') === 'pickup_0,pickup_1,pickup_2,pickup_3,pickup_4,pickup_5,pickup_6,pickup_7', 'pickup pad IDs are stable');
  ok(boot.renderCalls > 40 && boot.renderTris > 100000, 'title scene is a live 3D render', { calls: boot.renderCalls, tris: boot.renderTris });
  await page.screenshot({ path: path.join(OUT, 'menu-desktop.png') });

  await page.click('[data-mode="landmark"]');
  await page.waitForTimeout(120);
  let menu = await page.evaluate(() => ({
    sel: [...document.querySelectorAll('.mode-btn')].map((b) => b.getAttribute('aria-selected')),
    active: document.querySelector('.mode-btn.is-active')?.dataset.mode,
    best: document.querySelector('#menu-best').textContent,
    wins: document.querySelector('#menu-wins').textContent,
    fastestHidden: document.querySelector('#menu-fastest').classList.contains('is-hidden'),
  }));
  ok(menu.active === 'landmark' && menu.sel.join(',') === 'false,true', 'landmark mode tab activates');
  ok(menu.best === '本地最佳 --' && menu.wins === '通关 0 次' && menu.fastestHidden, 'landmark record row starts empty');
  await page.click('[data-mode="race"]');
  await page.waitForTimeout(100);

  // ---- start race with one click -----------------------------------------
  await page.click('#btn-start');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(380);
  const started = await page.evaluate(() => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    const q = (s) => document.querySelector(s);
    return {
      simPhase: g.sim.state.phase,
      mode: g.sim.state.mode,
      menuHidden: q('#screen-menu').classList.contains('is-hidden'),
      hudVisible: !q('#hud').classList.contains('is-hidden'),
      score: p.score,
      r: p.r,
      x: p.x,
      z: p.z,
      timer: q('#hud-timer').textContent,
      scoreText: q('#hud-score').textContent,
      level: q('#hud-level').textContent,
      next: q('#hud-next').textContent,
      lbRows: document.querySelectorAll('#lb-rows .lb-row').length,
      meRows: document.querySelectorAll('#lb-rows .lb-row.is-me').length,
      noObjective: q('#hud-objective').classList.contains('is-hidden'),
      activeEntities: Object.values(g.sim.state.entities).filter((e) => e.active).length,
      ids: Object.keys(g.sim.state.entities).sort(),
      defs: g.sim.layout.entities.map((d) => ({ id: d.id, active: Boolean(g.sim.state.entities[d.id]?.active) })),
      viewIds: g.renderer.getViewIds().slice().sort(),
      seed: g.sim.layout.mapSeed,
      fp: g.debug.mapInfo().fingerprint,
      timeLeft: g.sim.state.timeLeft,
      duration: g.sim.state.duration,
    };
  });
  ok(started.menuHidden && started.hudVisible && started.simPhase === 'playing' && started.mode === 'race', 'start begins the race immediately');
  ok(started.duration === 120 && started.timeLeft > 118 && started.timeLeft <= 120, 'race uses a 120 second countdown', started.timeLeft);
  ok(/^0[12]:[0-5][0-9]$/.test(started.timer), 'HUD timer is rendered', started.timer);
  ok(started.score === 0 && started.scoreText === '0' && Math.abs(started.r - 0.92) < 1e-6, 'player starts fresh at radius 0.92');
  ok(Math.abs(started.x) < 2 && Math.abs(started.z) < 2, 'player spawns at the central crossing');
  ok(started.level.includes('Lv.1') && started.next.includes('下一阶'), 'growth HUD shows level and next tier');
  ok(started.lbRows === 4 && started.meRows === 1 && started.noObjective, 'leaderboard has 4 stable holes and race hides landmark objective');
  const startedAudit = auditEntityViews(started.defs, started.viewIds);
  ok(
    startedAudit.exact &&
      startedAudit.uniqueActual &&
      startedAudit.missing.length === 0 &&
      startedAudit.extra.length === 0 &&
      startedAudit.skippedInactiveRebuild.length > 0 &&
      startedAudit.skippedWithViews.length === 0 &&
      startedAudit.hiddenOrdinaryMissing.length === 0 &&
      startedAudit.expectedCount + startedAudit.skippedInactiveRebuild.length === started.ids.length,
    'freshly generated round models every entity except never-activated rebuild definitions',
    {
      entities: started.ids.length,
      views: started.viewIds.length,
      expectedViews: startedAudit.expectedCount,
      skippedInactiveRebuild: startedAudit.skippedInactiveRebuild.length,
      hiddenOrdinary: startedAudit.hiddenOrdinaryCount,
      missing: startedAudit.missing,
      extra: startedAudit.extra,
      skippedWithViews: startedAudit.skippedWithViews,
      hiddenOrdinaryMissing: startedAudit.hiddenOrdinaryMissing,
    },
  );
  ok(started.activeEntities >= 200, 'city starts populated', started.activeEntities);
  const seedProof = await page.evaluate(({ menuSeed, menuFp, roundSeed, roundFp }) => {
    const g = window.__game;
    const snap = () => {
      const L = g.sim.layout;
      const a = g.renderer.getDebugAudit();
      const ids = L.entityIds.slice().sort();
      const pickups = L.pickups.map((p) => p.id).sort();
      const p = g.sim.state.holes.find((h) => h.isHuman);
      const defs = L.entities.map((d) => ({ id: d.id, active: Boolean(g.sim.state.entities[d.id]?.active) }));
      return {
        seed: L.mapSeed, fp: g.debug.mapInfo().fingerprint, ids, views: a.viewIds, defs,
        pickupsMatch: JSON.stringify(a.pickupIds) === JSON.stringify(pickups),
        pickupCount: L.pickups.length,
        children: a.objectsChildren,
        playerStart: [p.x, p.z], themes: JSON.stringify(L.blockThemes),
      };
    };
    g.debug.startWithSeed('race', 4024384143, 0x2468ace);
    const a = snap();
    g.debug.startWithSeed('race', 738385260, 0x2468ace);
    const b = snap();
    g.debug.startWithSeed('race', 4024384143, 0x2468ace);
    const c = snap();
    return { a, b, c, menuSeed, menuFp, roundSeed, roundFp };
  }, { menuSeed: boot.menuSeed, menuFp: boot.menuFp, roundSeed: started.seed, roundFp: started.fp });
  ok(seedProof.a.fp === seedProof.c.fp && JSON.stringify(seedProof.a.ids) === JSON.stringify(seedProof.c.ids) && JSON.stringify(seedProof.a.themes) === JSON.stringify(seedProof.c.themes) && seedProof.a.playerStart.join(',') === '0,0', 'same map seed reproduces the same building/theme layout and stable entity IDs', { seed: seedProof.a.seed, entities: seedProof.a.ids.length });
  ok(seedProof.a.fp !== seedProof.b.fp && seedProof.a.themes !== seedProof.b.themes || seedProof.a.fp !== seedProof.b.fp, 'different map seeds generate different city layouts', { a: seedProof.a.fp, b: seedProof.b.fp });
  ok(seedProof.roundSeed !== seedProof.menuSeed && seedProof.roundFp !== seedProof.menuFp, 'menu preview and started round use different layouts (fresh city on start)');
  for (const snap of [seedProof.a, seedProof.b, seedProof.c]) {
    snap.viewAudit = auditEntityViews(snap.defs, snap.views);
    snap.viewsMatch =
      snap.viewAudit.exact &&
      snap.viewAudit.uniqueActual &&
      snap.viewAudit.missing.length === 0 &&
      snap.viewAudit.extra.length === 0 &&
      snap.viewAudit.skippedInactiveRebuild.length > 0 &&
      snap.viewAudit.skippedWithViews.length === 0 &&
      snap.viewAudit.hiddenOrdinaryMissing.length === 0 &&
      snap.viewAudit.expectedCount + snap.viewAudit.skippedInactiveRebuild.length === snap.ids.length;
    snap.expectChildren = snap.viewAudit.expectedCount + snap.pickupCount + 1;
  }
  ok(seedProof.a.viewsMatch && seedProof.a.pickupsMatch && seedProof.a.children === seedProof.a.expectChildren && seedProof.c.viewsMatch && seedProof.b.viewsMatch, 'renderer views and scene children follow the active layout after seeded reloads', { entities: seedProof.a.ids.length, expectedViews: seedProof.a.viewAudit.expectedCount, skipped: seedProof.a.viewAudit.skippedInactiveRebuild.length, children: seedProof.a.children, expectChildren: seedProof.a.expectChildren, missing: seedProof.a.viewAudit.missing, extra: seedProof.a.viewAudit.extra });
  await page.waitForTimeout(350);

  // ---- keyboard movement (screen-relative) + release-to-stop ---------------
  console.log('\n[desktop] controls');
  await page.evaluate(() => {
    window.__game.debug.setPlayer(0, 0, 0.92);
    window.__game.debug.setHole('player', { vx: 0, vz: 0 });
  });
  await page.waitForTimeout(100);
  const beforeW = await page.evaluate(() => { const p = window.__game.sim.state.holes.find((h) => h.isHuman); return { x: p.x, z: p.z }; });
  await page.keyboard.down('KeyW');
  await page.waitForTimeout(850);
  await page.keyboard.up('KeyW');
  const afterW = await page.evaluate(() => {
    const p = window.__game.sim.state.holes.find((h) => h.isHuman);
    return { x: p.x, z: p.z, eaten: p.eaten, score: p.score, r: p.r };
  });
  const dxW = afterW.x - beforeW.x;
  const dzW = afterW.z - beforeW.z;
  ok(dxW < -2 && dzW < -2, 'W moves up-screen along the isometric ground axes', { dxW, dzW });
  ok(Math.abs(dxW / dzW - Math.tan(0.72)) < 0.2, 'W follows the camera azimuth');
  ok(afterW.score > 0 && afterW.eaten >= 1 && afterW.r > 0.92, 'moving through the crossing eats items and grows the hole', afterW);
  await page.waitForTimeout(360);
  let speed = await page.evaluate(() => { const p = window.__game.sim.state.holes.find((h) => h.isHuman); return Math.hypot(p.vx, p.vz); });
  ok(speed < 0.45, 'releasing keyboard stops the hole', speed);

  async function checkKey(code, expectedX, expectedZ, label) {
    await page.evaluate(() => {
      window.__game.debug.setPlayer(0, 0);
      window.__game.debug.setHole('player', { vx: 0, vz: 0 });
    });
    await page.waitForTimeout(90);
    const b = await page.evaluate(() => { const p = window.__game.sim.state.holes.find((h) => h.isHuman); return { x: p.x, z: p.z }; });
    await page.keyboard.down(code);
    await page.waitForTimeout(380);
    await page.keyboard.up(code);
    const a = await page.evaluate(() => { const p = window.__game.sim.state.holes.find((h) => h.isHuman); return { x: p.x, z: p.z }; });
    const dx = a.x - b.x;
    const dz = a.z - b.z;
    const len = Math.hypot(dx, dz) || 1;
    const dot = (dx / len) * expectedX + (dz / len) * expectedZ;
    ok(dot > 0.82 && len > 1.2, `${label} moves in the expected screen direction`, { dx: +dx.toFixed(2), dz: +dz.toFixed(2), dot: +dot.toFixed(2) });
    await page.waitForTimeout(280);
  }
  await checkKey('KeyS', Math.sin(0.72), Math.cos(0.72), 'S');
  await checkKey('KeyD', Math.cos(0.72), -Math.sin(0.72), 'D');
  await checkKey('KeyA', -Math.cos(0.72), Math.sin(0.72), 'A');
  await checkKey('ArrowUp', -Math.sin(0.72), -Math.cos(0.72), 'ArrowUp');
  await checkKey('ArrowLeft', -Math.cos(0.72), Math.sin(0.72), 'ArrowLeft');
  await checkKey('ArrowRight', Math.cos(0.72), -Math.sin(0.72), 'ArrowRight');
  await checkKey('ArrowDown', Math.sin(0.72), Math.cos(0.72), 'ArrowDown');

  // mouse drag
  async function dragOnce(start, end, hold = 330) {
    await page.evaluate(() => {
      window.__game.debug.setPlayer(0, 0);
      window.__game.debug.setHole('player', { vx: 0, vz: 0 });
    });
    await page.waitForTimeout(90);
    const b = await page.evaluate(() => { const p = window.__game.sim.state.holes.find((h) => h.isHuman); return { x: p.x, z: p.z }; });
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(end.x, end.y, { steps: 5 });
    const joy = await page.evaluate(() => ({
      visible: !document.getElementById('joystick').classList.contains('is-hidden'),
      left: parseFloat(document.getElementById('joy-base').style.left || '0'),
      top: parseFloat(document.getElementById('joy-base').style.top || '0'),
    }));
    await page.waitForTimeout(hold);
    const a = await page.evaluate(() => { const p = window.__game.sim.state.holes.find((h) => h.isHuman); return { x: p.x, z: p.z }; });
    await page.mouse.up();
    return { dx: a.x - b.x, dz: a.z - b.z, joy };
  }
  const dragRight = await dragOnce({ x: 720, y: 560 }, { x: 800, y: 560 });
  ok(dragRight.joy.visible && Math.abs(dragRight.joy.left - 720) < 1 && Math.abs(dragRight.joy.top - 560) < 1, 'joystick appears at the drag origin');
  ok(dragRight.dx > 1.6 && dragRight.dz < -1.2, 'mouse drag right moves screen-right', dragRight);
  await page.waitForTimeout(370);
  const postDrag = await page.evaluate(() => ({
    speed: Math.hypot(window.__game.sim.state.holes.find((h) => h.isHuman).vx, window.__game.sim.state.holes.find((h) => h.isHuman).vz),
    joyHidden: document.getElementById('joystick').classList.contains('is-hidden'),
  }));
  ok(postDrag.speed < 0.45 && postDrag.joyHidden, 'releasing the mouse stops the hole and hides the joystick', postDrag);
  const dragUp = await dragOnce({ x: 720, y: 580 }, { x: 720, y: 505 });
  ok(dragUp.dx < -1.2 && dragUp.dz < -1.5, 'mouse drag up moves up-screen', dragUp);
  await page.waitForTimeout(360);

  // ---- pause, mute, blur auto-pause, resume, replay -----------------------
  console.log('\n[desktop] pause / mute / visibility');
  await page.click('#btn-pause');
  await waitFor(page, () => window.__game.appPhase === 'paused');
  await page.waitForTimeout(150);
  const pausedA = await page.evaluate(() => ({
    now: window.__game.sim.state.now,
    pauseVisible: !document.getElementById('screen-pause').classList.contains('is-hidden'),
    hudHidden: document.getElementById('hud').classList.contains('is-hidden'),
    score: document.getElementById('pause-score').textContent,
    time: document.getElementById('pause-time').textContent,
  }));
  await page.waitForTimeout(450);
  const pausedB = await page.evaluate(() => ({ now: window.__game.sim.state.now }));
  ok(pausedA.pauseVisible && pausedA.hudHidden && pausedB.now === pausedA.now, 'pause freezes simulation time and swaps overlays');
  ok(/^\d/.test(pausedA.score) && /^0[12]:\d\d$/.test(pausedA.time), 'pause shows compact score/time summary', pausedA);
  await page.screenshot({ path: path.join(OUT, 'pause.png') });

  // mute from pause overlay
  await page.click('#btn-pause-mute');
  let muteState = await page.evaluate(() => ({
    cls: document.getElementById('app').classList.contains('is-muted'),
    stored: localStorage.getItem('blackhole_muted_v1'),
    label: document.getElementById('pause-mute-label').textContent,
  }));
  ok(muteState.cls && muteState.stored === '1' && muteState.label === '声音已关', 'mute toggles from the pause panel and persists');
  await page.click('#btn-pause-mute');
  muteState = await page.evaluate(() => ({
    cls: document.getElementById('app').classList.contains('is-muted'),
    stored: localStorage.getItem('blackhole_muted_v1'),
    label: document.getElementById('pause-mute-label').textContent,
  }));
  ok(!muteState.cls && muteState.stored === '0' && muteState.label === '声音开启', 'unmute works from pause');

  await page.click('#btn-resume');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(320);
  const resumed = await page.evaluate(() => ({
    now: window.__game.sim.state.now,
    pauseHidden: document.getElementById('screen-pause').classList.contains('is-hidden'),
    hudVisible: !document.getElementById('hud').classList.contains('is-hidden'),
  }));
  ok(resumed.pauseHidden && resumed.hudVisible && resumed.now > pausedB.now + 0.15, 'resume continues from the frozen time');

  // blur auto-pauses and clears held keys
  await page.keyboard.down('KeyD');
  await page.waitForTimeout(120);
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await waitFor(page, () => window.__game.appPhase === 'paused');
  await page.keyboard.up('KeyD');
  const blurNow = await page.evaluate(() => window.__game.sim.state.now);
  await page.waitForTimeout(260);
  const blurNow2 = await page.evaluate(() => window.__game.sim.state.now);
  ok(blurNow2 === blurNow, 'window blur auto-pauses and stops the clock');
  await page.click('#btn-resume');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(420);
  const afterBlur = await page.evaluate(() => {
    const p = window.__game.sim.state.holes.find((h) => h.isHuman);
    return { speed: Math.hypot(p.vx, p.vz) };
  });
  ok(afterBlur.speed < 0.6, 'input captured before blur does not stick after resume', afterBlur);

  // tab hidden auto-pauses as well
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await waitFor(page, () => window.__game.appPhase === 'paused');
  const hiddenNow = await page.evaluate(() => window.__game.sim.state.now);
  await page.waitForTimeout(240);
  const hiddenNow2 = await page.evaluate(() => window.__game.sim.state.now);
  ok(hiddenNow2 === hiddenNow, 'switching the page to hidden auto-pauses the clock');
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.click('#btn-resume');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(180);

  // replay from pause
  await page.click('#btn-pause');
  await waitFor(page, () => window.__game.appPhase === 'paused');
  await page.click('#btn-pause-replay');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(300);
  const replayed = await page.evaluate(() => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    return {
      score: p.score, r: p.r, x: p.x, z: p.z, timeLeft: g.sim.state.timeLeft,
      pauseHidden: document.getElementById('screen-pause').classList.contains('is-hidden'),
      hudVisible: !document.getElementById('hud').classList.contains('is-hidden'),
      pickupsActive: Object.values(g.sim.state.pickups).filter((p2) => p2.active).length,
      goldActive: Object.values(g.sim.state.entities).filter((e) => e.id.startsWith('gold_') && e.active).length,
    };
  });
  ok(replayed.score === 0 && Math.abs(replayed.r - 0.92) < 1e-6 && replayed.timeLeft > 118, 'pause → 重开本局 resets player and clock', replayed);
  ok(replayed.pauseHidden && replayed.hudVisible && replayed.pickupsActive === 8 && replayed.goldActive === 0, 'restart restores HUD, pickups and hides gold crates');

  // ---- pickups: magnet / boost / double ---------------------------------
  console.log('\n[desktop] pickups');
  // Keep the seeded control round deterministic: park the three AIs while probing pickups/buildings/gold.
  await page.evaluate(() => {
    const g = window.__game;
    for (const id of ['ai_pink', 'ai_mint', 'ai_grape']) g.debug.setHole(id, { alive: false, respawnAt: 900, vx: 0, vz: 0 });
  });
  async function grabPickup(type) {
    const pad = await page.evaluate((type) => {
      const g = window.__game;
      const p = g.sim.layout.pickups.find((pd) => pd.type === type && g.sim.state.pickups[pd.id].active);
      if (!p) return null;
      g.debug.setHole('player', { magnetUntil: 0, boostUntil: 0, doubleUntil: 0 });
      g.debug.setPlayer(p.x, p.z, 0.92);
      g.debug.setHole('player', { vx: 0, vz: 0 });
      return { id: p.id, type: p.type, x: p.x, z: p.z };
    }, type);
    ok(!!pad, `an active ${type} pickup pad exists in the generated city`, pad);
    await waitFor(page, (id) => window.__game.sim.state.pickups[id].active === false, pad.id);
    return pad;
  }
  const magnetPad = await grabPickup('magnet');
  await page.waitForTimeout(120);
  let pick = await page.evaluate(() => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    return {
      magnetLeft: p.magnetUntil - g.sim.state.now,
      chip: document.querySelector('.powerup-chip.magnet')?.innerText || '',
      bar: document.querySelector('.powerup-chip.magnet .pu-bar span')?.style.width || '',
      eaten: p.eaten,
      grabbed: Object.values(g.sim.state.entities).filter((e) => e.grabbed).length,
    };
  });
  ok(pick.magnetLeft > 5.5 && pick.magnetLeft <= 7.05, 'magnet pickup starts the 7s vortex timer', pick);
  ok(pick.chip.includes('磁力漩涡') && parseFloat(pick.bar) > 60, 'magnet chip shows name, countdown and bar', pick);
  await page.waitForTimeout(420);
  const magnetEffect = await page.evaluate(() => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    return { eaten: p.eaten, grabbed: Object.values(g.sim.state.entities).filter((e) => e.grabbed).length };
  });
  ok(magnetEffect.eaten > pick.eaten || magnetEffect.grabbed > 0, 'magnet vortex actually pulls nearby objects toward the hole', { pick, magnetEffect });
  await page.evaluate(() => { const g = window.__game; g.debug.setHole('player', { magnetUntil: 0 }); });
  await page.waitForTimeout(220);
  ok(await page.evaluate(() => !document.querySelector('.powerup-chip.magnet')), 'magnet chip disappears once its timer ends');

  // boost
  await grabPickup('boost');
  await page.waitForTimeout(120);
  pick = await page.evaluate(() => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    return {
      left: p.boostUntil - g.sim.state.now,
      chip: document.querySelector('.powerup-chip.boost')?.innerText || '',
      bar: document.querySelector('.powerup-chip.boost .pu-bar span')?.style.width || '',
    };
  });
  ok(pick.left > 3.8 && pick.left <= 5.05 && pick.chip.includes('冲刺') && parseFloat(pick.bar) > 80, 'boost pickup starts the 5s dash timer with chip', pick);
  // Find an obstacle-free lane along the KeyD world direction so a collision cannot skew the speed reading.
  const boostLane = await page.evaluate(() => {
    const g = window.__game; const s = g.sim.state; const L = g.sim.layout;
    const az = 0.72; const rx = Math.cos(az), rz = -Math.sin(az);
    const b = { minX: -57, maxX: 76, minZ: -47.8, maxZ: 47.8 };
    const solids = [];
    for (const id of L.entityIds) {
      const d = L.entityMap[id]; const st = s.entities[id];
      if (!st || !st.active || !d.solidR || d.routeId) continue;
      solids.push({ x: st.x, z: st.z, r: d.solidR + 0.92 * 0.42 + 0.7 });
    }
    const clear = (x, z) => {
      if (x < b.minX + 3 || x > b.maxX - 3 || z < b.minZ + 3 || z > b.maxZ - 3) return false;
      for (const o of solids) if (Math.hypot(x - o.x, z - o.z) < o.r) return false;
      return true;
    };
    let best = null;
    for (let z = b.minZ + 4; z <= b.maxZ - 4 && !best; z += 1.5) {
      for (let x = b.minX + 4; x <= b.maxX - 4; x += 1.5) {
        let lane = true;
        for (let t = 0; t <= 10 && lane; t += 0.5) if (!clear(x + rx * t, z + rz * t)) lane = false;
        if (lane) { best = { x, z }; break; }
      }
    }
    return best;
  });
  ok(!!boostLane, 'found an obstacle-free lane for the dash speed measurement', boostLane);
  await page.evaluate(({ x, z }) => { window.__game.debug.setPlayer(x, z, 0.92); window.__game.debug.setHole('player', { vx: 0, vz: 0 }); }, boostLane);
  await page.waitForTimeout(80);
  const boostStartNow = await page.evaluate(() => window.__game.sim.state.now);
  await page.keyboard.down('KeyD');
  // Measure after 0.42 s of SIMULATION time (not wall clock), so slow frames cannot under-sample acceleration.
  await waitFor(page, (t0) => window.__game.sim.state.now >= t0 + 0.42, boostStartNow, 6000);
  const boostMid = await page.evaluate(() => { const p = window.__game.sim.state.holes.find((h) => h.isHuman); return { speed: Math.hypot(p.vx, p.vz), boostLeft: p.boostUntil - window.__game.sim.state.now }; });
  const boostSpeed = boostMid.speed;
  await page.keyboard.up('KeyD');
  ok(boostSpeed > 13.0, 'dash makes the hole noticeably faster', boostMid);
  await page.waitForTimeout(280);
  await page.evaluate(() => { const g = window.__game; g.debug.setHole('player', { boostUntil: g.sim.state.now + 0.1 }); });
  await page.waitForTimeout(430);
  ok(await page.evaluate(() => !document.querySelector('.powerup-chip.boost')), 'boost chip expires with its timer');

  // double points (shared, capped multiplier rules)
  await grabPickup('double');
  await page.waitForTimeout(120);
  const doublePad = await page.evaluate(() => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    return {
      left: p.doubleUntil - g.sim.state.now,
      chip: document.querySelector('.powerup-chip.double')?.innerText || '',
      mult: document.getElementById('hud-mult').textContent,
      multHidden: document.getElementById('hud-mult').classList.contains('is-hidden'),
    };
  });
  pick = doublePad;
  ok(pick.left > 6.4 && pick.left <= 8.05 && pick.chip.includes('双倍积分') && !pick.multHidden && pick.mult === '×2', 'double-points pickup shows its 8s chip and ×2 badge', pick);

  const doubleTest = await page.evaluate(() => {
    const g = window.__game;
    const defs = g.debug.defs();
    const s = g.sim.state;
    const houseId = Object.keys(defs).find((id) => defs[id].kind === 'house' && s.entities[id].active);
    // Freeze every other entity so the measurement is exactly one fresh house with the ×2 pickup active.
    for (const [id, st] of Object.entries(s.entities)) {
      if (id !== houseId) { st.active = false; st.respawnAt = 99999; }
    }
    const d = defs[houseId];
    g.debug.setHole('player', { combo: 0, comboUntil: 0, magnetUntil: 0, boostUntil: 0, doubleUntil: s.now + 9, vx: 0, vz: 0 });
    g.debug.setPlayer(d.x, d.z, Math.max(2.6, d.size + 0.2));
    window.__doubleBase = s.holes.find((h) => h.isHuman).score;
    return { houseId, size: d.size };
  });
  ok(!!doubleTest.houseId, 'can locate an active house in the generated layout', doubleTest);
  await page.evaluate(() => {
    window.__dbgPopups = [];
    const orig = window.__game.ui.popupScore.bind(window.__game.ui);
    window.__game.ui.popupScore = (...args) => {
      window.__dbgPopups.push({ text: `+${args[2]}`, opts: args[3], t: Math.round(performance.now()) });
      return orig(...args);
    };
  });
  await waitFor(page, (id) => window.__game.sim.state.entities[id].active === false, doubleTest.houseId);
  await page.waitForTimeout(280);
  const scoreDelta = await page.evaluate(() => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    return { delta: p.score - (window.__doubleBase || 0), total: p.score, r: p.r, mult: document.getElementById('hud-mult').textContent };
  });
  // Base house score 260, fresh combo ×1, double ×2 = 520 (within the shared ×4 cap).
  ok(scoreDelta.delta === 520, 'double points doubles a fresh 260-point house to 520 (shared rules)', scoreDelta);
  const popupInfo = await page.evaluate(() => ({
    texts: [...document.querySelectorAll('.popup.score')].map((el) => el.innerText.replace(/\s+/g, ' ')),
    dbg: window.__dbgPopups,
  }));
  ok(popupInfo.texts.some((t) => t.includes('+520') && t.includes('×2')), 'floating score popup shows doubled points and multiplier', popupInfo);

  await page.evaluate(() => { const g = window.__game; g.debug.setHole('player', { combo: 0, comboUntil: 0, doubleUntil: g.sim.state.now + 0.1 }); });
  await page.waitForTimeout(450);
  const expiry = await page.evaluate(() => ({
    chip: !!document.querySelector('.powerup-chip.double'),
    multHidden: document.getElementById('hud-mult').classList.contains('is-hidden'),
    anyChip: !!document.querySelector('.powerup-chip'),
  }));
  ok(!expiry.chip && expiry.multHidden && !expiry.anyChip, 'double-points chip and ×2 badge expire cleanly', expiry);
  await page.evaluate((id) => { const g = window.__game; g.sim.state.pickups[id].respawnAt = g.sim.state.now + 0.08; }, magnetPad.id);
  await waitFor(page, (id) => window.__game.sim.state.pickups[id].active === true, magnetPad.id);
  ok(true, 'collected pickup pad respawns after its cooldown');
  await page.screenshot({ path: path.join(OUT, 'pickup-expired.png') });

  // ---- building swallow + growth + screenshot ----------------------------
  console.log('\n[desktop] building swallow & growth');
  await page.click('#btn-pause');
  await waitFor(page, () => window.__game.appPhase === 'paused');
  await page.click('#btn-pause-replay');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(280);
  const beforeBuilding = await page.evaluate(() => {
    const g = window.__game;
    for (const id of ['ai_pink', 'ai_mint', 'ai_grape']) g.debug.setHole(id, { alive: false, respawnAt: 900, vx: 0, vz: 0 });
    const defs = g.debug.defs();
    const tallId = Object.keys(defs).find((id) => defs[id].kind === 'tall' && g.sim.state.entities[id].active);
    const d = defs[tallId];
    const nearby = Object.keys(defs).filter((id) => ['house', 'building', 'tall'].includes(defs[id].kind) && g.sim.state.entities[id].active && Math.hypot(defs[id].x - d.x, defs[id].z - d.z) < 7);
    return { tallId, nearby, x: d.x, z: d.z, size: d.size };
  });
  ok(!!beforeBuilding.tallId, 'generated city contains an active tall building to swallow', beforeBuilding);
  // r=4.05 is just under Lv.4; one tall building (~0.58 area) crosses the 4.1 landmark-capable tier.
  await page.evaluate(({ tallId }) => {
    const g = window.__game;
    const d = g.debug.defs()[tallId];
    g.debug.setHole('player', { combo: 0, comboUntil: 0, doubleUntil: 0, magnetUntil: 0, boostUntil: 0 });
    g.debug.setPlayer(d.x, d.z, 4.05);
  }, beforeBuilding);
  await waitFor(page, () => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    return p.r > 4.1 && p.level >= 4;
  }, null, 5000);
  await page.waitForTimeout(220);
  const midEat = await page.evaluate(() => ({
    toast: document.getElementById('toast').textContent,
    toastVisible: !document.getElementById('toast').classList.contains('is-hidden'),
    popups: document.querySelectorAll('.popup.score').length,
    level: document.getElementById('hud-level').textContent,
    next: document.getElementById('hud-next').textContent,
  }));
  ok(midEat.level.includes('城市主宰') && midEat.next.includes('全城通吃'), 'growth HUD upgrades to Lv.5 / 全城通吃', midEat);
  ok(midEat.toastVisible && midEat.toast.includes('进化') && midEat.toast.includes('城市主宰'), 'level-up toast announces the new tier', midEat.toast);
  ok(midEat.popups >= 1, 'score popups appear above the hole while swallowing', midEat.popups);
  await page.screenshot({ path: path.join(OUT, 'eat-building-mid.png') });
  await page.waitForTimeout(700);
  const afterBuilding = await page.evaluate((nearby) => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    return {
      r: p.r, score: p.score, level: p.level, eaten: p.eaten,
      remainingNearby: nearby.filter((id) => g.sim.state.entities[id].active),
      hudScore: document.getElementById('hud-score').textContent,
      lbMe: document.querySelector('#lb-rows .lb-row.is-me .lb-score')?.textContent,
      meRank: document.querySelector('#lb-rows .lb-row.is-me')?.dataset.rank,
    };
  }, beforeBuilding.nearby);
  ok(afterBuilding.r > 4.1 && afterBuilding.level >= 4, 'player crosses into landmark-capable size (r > 4.1) by swallowing a building', afterBuilding);
  ok(afterBuilding.remainingNearby.length < beforeBuilding.nearby.length && !afterBuilding.remainingNearby.includes(beforeBuilding.tallId), 'the swallowed building is removed from the world', { before: beforeBuilding.nearby, after: afterBuilding.remainingNearby });
  ok(afterBuilding.hudScore === fmt(afterBuilding.score) && afterBuilding.score >= 700, 'score counter reflects swallowed buildings', afterBuilding);
  ok(afterBuilding.eaten >= 1 && afterBuilding.lbMe === fmt(afterBuilding.score), 'leaderboard tracks the new score and rank', afterBuilding);
  await page.screenshot({ path: path.join(OUT, 'eat-building-after.png') });

  // ---- gold rush ----------------------------------------------------------
  console.log('\n[desktop] gold rush');
  await page.click('#btn-pause');
  await waitFor(page, () => window.__game.appPhase === 'paused');
  await page.click('#btn-pause-replay');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(260);
  await page.evaluate(() => {
    const g = window.__game;
    const s = g.sim.state;
    for (const id of ['ai_pink', 'ai_mint', 'ai_grape']) g.debug.setHole(id, { alive: false, respawnAt: 900, vx: 0, vz: 0 });
    // Keep the gold-rush measurement deterministic: freeze everything except the gold crates themselves.
    for (const [id, st] of Object.entries(s.entities)) {
      if (!id.startsWith('gold_')) { st.active = false; st.respawnAt = 99999; }
    }
    // Deactivate pickup pads too: teleporting to a random gold crate must not collect a nearby double pickup.
    for (const ps of Object.values(s.pickups)) {
      ps.active = false;
      ps.respawnAt = 99999;
    }
    g.debug.setHole('player', { vx: 0, vz: 0, combo: 0, comboUntil: 0, magnetUntil: 0, boostUntil: 0, doubleUntil: 0 });
    s.goldRushStart = s.now + 0.08;
    s.goldRushTriggered = false;
  });
  await waitFor(page, () => window.__game.sim.state.goldRushActive === true, null, 3000);
  await page.waitForTimeout(180);
  const gold = await page.evaluate(() => {
    const g = window.__game;
    return {
      goldActive: Object.values(g.sim.state.entities).filter((e) => e.id.startsWith('gold_') && e.active).length,
      toast: document.getElementById('toast').textContent,
      badge: document.querySelector('.event-badge.gold')?.innerText || '',
      mult: document.getElementById('hud-mult').textContent,
      multHidden: document.getElementById('hud-mult').classList.contains('is-hidden'),
      pScore: g.sim.state.holes.find((h) => h.isHuman).score,
    };
  });
  ok(gold.goldActive === 8, 'gold rush activates all 8 golden crates', gold);
  ok(gold.toast.includes('金潮来袭') && gold.badge.includes('金潮 ×2') && !gold.multHidden && gold.mult === '×2', 'gold rush toast, HUD badge and ×2 tag are shown', gold);
  await page.screenshot({ path: path.join(OUT, 'gold-rush.png') });
  const goldId = await page.evaluate(() => {
    const g = window.__game;
    const s = g.sim.state;
    const id = Object.keys(s.entities).find((x) => x.startsWith('gold_') && s.entities[x].active);
    const d = g.debug.defs()[id];
    g.debug.setPlayer(d.x, d.z, 2.0);
    g.debug.setHole('player', { vx: 0, vz: 0, combo: 0, comboUntil: 0 });
    return id;
  });
  await waitFor(page, (id) => window.__game.sim.state.entities[id].active === false, goldId, 3000);
  await page.waitForTimeout(240);
  const goldEat = await page.evaluate(() => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    return { score: p.score, combo: p.combo, crates: Object.values(g.sim.state.entities).filter((e) => e.id.startsWith('gold_') && e.active).length };
  });
  ok(goldEat.score === 600 && goldEat.combo === 1, 'a golden crate scores 300 × 2 = 600 during the rush', goldEat);
  await page.evaluate(() => { const g = window.__game; g.sim.state.goldRushEndsAt = g.sim.state.now + 0.08; });
  await waitFor(page, () => window.__game.sim.state.goldRushActive === false, null, 3000);
  await page.waitForTimeout(220);
  const goldEnd = await page.evaluate(() => ({
    active: Object.values(window.__game.sim.state.entities).filter((e) => e.id.startsWith('gold_') && e.active).length,
    badge: !!document.querySelector('.event-badge.gold'),
    multHidden: document.getElementById('hud-mult').classList.contains('is-hidden'),
  }));
  ok(goldEnd.active === 0 && !goldEnd.badge && goldEnd.multHidden, 'gold rush ends: leftover crates vanish and the ×2 badge clears', goldEnd);

  // ---- AI duel → player death, penalty, protected respawn -----------------
  console.log('\n[desktop] AI duel, death, respawn');
  await page.evaluate(() => {
    const g = window.__game;
    const s = g.sim.state;
    const set = (id, patch) => g.debug.setHole(id, patch);
    set('player', { x: 0, z: 0, vx: 0, vz: 0, r: 3.0, score: 1000, alive: true, respawnAt: 0, shieldUntil: 0, combo: 0, comboUntil: 0, magnetUntil: 0, boostUntil: 0, doubleUntil: 0 });
    set('ai_pink', { x: 3.6, z: 0, vx: 0, vz: 0, r: 4.2, alive: true, respawnAt: 0, shieldUntil: 0, score: 500 });
    set('ai_mint', { x: 61, z: 42, vx: 0, vz: 0, r: 1.0, alive: true, respawnAt: 0, shieldUntil: 0, score: 100 });
    set('ai_grape', { x: 61, z: -42, vx: 0, vz: 0, r: 1.0, alive: true, respawnAt: 0, shieldUntil: 0, score: 100 });
    const pink = s.holes.find((h) => h.id === 'ai_pink');
    if (pink.ai) { pink.ai.targetId = null; pink.ai.chaseId = null; pink.ai.threatId = null; pink.ai.thinkAt = 0; }
    const mint = s.holes.find((h) => h.id === 'ai_mint');
    if (mint.ai) { mint.ai.thinkAt = 9; mint.ai.wanderX = 61; mint.ai.wanderZ = 42; }
    const grape = s.holes.find((h) => h.id === 'ai_grape');
    if (grape.ai) { grape.ai.thinkAt = 9; grape.ai.wanderX = 61; grape.ai.wanderZ = -42; }
  });
  await waitFor(page, () => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    const b = document.getElementById('respawn-banner');
    return !p.alive && !b.classList.contains('is-hidden');
  }, null, 3000);
  await page.waitForTimeout(320);
  const dead = await page.evaluate(() => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    return { text: document.getElementById('respawn-text').innerText, score: p.score, alive: p.alive, respawnAt: p.respawnAt, now: g.sim.state.now, hasPen: !!document.querySelector('.respawn-pen') };
  });
  ok(dead.text.includes('桃桃') && dead.text.includes('后重生') && dead.hasPen, 'respawn banner names the killer, penalty and countdown', dead);
  ok(dead.score === 880, 'being swallowed costs 12% of the score (1000 → 880)', dead);
  await page.screenshot({ path: path.join(OUT, 'respawn.png') });
  await waitFor(page, () => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    return p.alive && document.getElementById('respawn-banner').classList.contains('is-hidden');
  }, null, 6000);
  await page.waitForTimeout(140);
  const respawned = await page.evaluate(() => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    return { r: p.r, alive: p.alive, shieldLeft: p.shieldUntil - g.sim.state.now, score: p.score, toast: document.getElementById('toast').textContent };
  });
  ok(respawned.alive && Math.abs(respawned.r - 3.0 * 0.8) < 0.08, 'respawn trades size for a shorter radius (×0.8) and returns control', respawned);
  ok(respawned.shieldLeft > 4.2, 'respawn grants a 5s protective shield bubble', respawned.shieldLeft);
  ok(respawned.toast.includes('护盾'), 'shield respawn gives immediate feedback', respawned.toast);

  // ---- race result, records, one-click replay, home -----------------------
  console.log('\n[desktop] race result & replay');
  await page.click('#btn-pause');
  await waitFor(page, () => window.__game.appPhase === 'paused');
  await page.click('#btn-pause-replay');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(280);
  await page.evaluate(() => {
    const g = window.__game;
    const s = g.sim.state;
    g.debug.setHole('player', { score: 2500, r: 3.2 });
    g.debug.setHole('ai_pink', { score: 800, alive: false, respawnAt: 900, x: 61, z: 42 });
    g.debug.setHole('ai_mint', { score: 500, alive: false, respawnAt: 900, x: 61, z: 40 });
    g.debug.setHole('ai_grape', { score: 200, alive: false, respawnAt: 900, x: 61, z: -42 });
    g.debug.setTimeLeft(0.85);
  });
  await waitFor(page, () => window.__game.appPhase === 'result', null, 5000);
  await page.waitForTimeout(500);
  const raceResult = await page.evaluate(() => {
    const g = window.__game;
    const res = g.sim.state.result;
    return {
      title: document.getElementById('result-title').textContent,
      eyebrow: document.getElementById('result-eyebrow').textContent,
      sub: document.getElementById('result-sub').textContent,
      scoreText: document.getElementById('result-score').textContent,
      bestText: document.getElementById('result-best').textContent,
      newBest: !document.getElementById('result-newbest').classList.contains('is-hidden'),
      rows: [...document.querySelectorAll('#result-ranking .res-row')].map((r) => ({ rank: r.dataset.rank, me: r.classList.contains('is-me'), text: r.innerText.replace(/\s+/g, ' ') })),
      resultHidden: document.getElementById('screen-result').classList.contains('is-hidden'),
      hudHidden: document.getElementById('hud').classList.contains('is-hidden'),
      outcome: res.outcome, score: res.playerScore, playerRank: res.playerRank, mode: res.mode,
      records: g.records,
      stored: JSON.parse(localStorage.getItem('blackhole_records_v2') || 'null'),
    };
  });
  ok(!raceResult.resultHidden && raceResult.hudHidden && raceResult.mode === 'race' && raceResult.outcome === 'win' && raceResult.playerRank === 1, 'race ends at time 0 with a win for the top score', raceResult);
  ok(raceResult.title === '全城第一！' && raceResult.eyebrow === '争霸赛 · 120 秒' && raceResult.sub.includes('领先第二名'), 'race win result copy is clear', raceResult);
  ok(raceResult.scoreText === fmt(raceResult.score) && raceResult.bestText === fmt(raceResult.score) && raceResult.newBest, 'result shows score, local best and new-record badge', raceResult);
  ok(raceResult.rows.length === 4 && raceResult.rows[0].rank === '1' && raceResult.rows[0].me && /^1\s+你/.test(raceResult.rows[0].text.replace(/\s+/g, ' ').trim()), 'result ranking lists all four holes with the player highlighted first', raceResult.rows);
  ok(raceResult.records.race.best === raceResult.score && raceResult.records.race.wins === 1 && raceResult.stored.race.best === raceResult.score, 'local records persist race best and champion count');
  const sortedScores = raceResult.rows.map((r) => Number(r.text.match(/([\d,]+)$/)?.[1]?.replace(/,/g, '') || 0));
  ok(sortedScores.every((v, i) => i === 0 || sortedScores[i - 1] >= v), 'ranking rows are sorted by score descending', sortedScores);
  await page.screenshot({ path: path.join(OUT, 'result-race.png') });

  await page.click('#btn-again');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(180);
  const again = await page.evaluate(() => {
    const g = window.__game;
    const p = g.sim.state.holes.find((h) => h.isHuman);
    return {
      score: p.score, r: p.r, timeLeft: g.sim.state.timeLeft, simPhase: g.sim.state.phase,
      resultHidden: document.getElementById('screen-result').classList.contains('is-hidden'),
      hudVisible: !document.getElementById('hud').classList.contains('is-hidden'),
      timer: document.getElementById('hud-timer').textContent,
      best: document.getElementById('hud-best').textContent,
      activePickups: Object.values(g.sim.state.pickups).filter((x) => x.active).length,
      landmarksActive: ['landmark_ferris', 'landmark_clock', 'landmark_light'].filter((id) => g.sim.state.entities[id].active).length,
      goldActive: Object.values(g.sim.state.entities).filter((e) => e.id.startsWith('gold_') && e.active).length,
      result: g.sim.state.result,
    };
  });
  ok(again.score < 80 && again.r < 1.05 && again.timeLeft > 118 && again.simPhase === 'playing', '再来一局 starts a clean round', again);
  ok(again.resultHidden && again.hudVisible && /^0[12]:[0-5][0-9]$/.test(again.timer) && again.best === fmt(raceResult.score), 'replay restores HUD, timer, and keeps local best', again);
  ok(again.activePickups === 8 && again.landmarksActive === 3 && again.goldActive === 0 && again.result === null, 'replay resets pickups, landmarks, gold crates and result state', again);

  await page.click('#btn-pause');
  await waitFor(page, () => window.__game.appPhase === 'paused');
  await page.click('#btn-pause-home');
  await waitFor(page, () => window.__game.appPhase === 'menu');
  await page.waitForTimeout(220);
  const home = await page.evaluate(() => ({
    menuHidden: document.getElementById('screen-menu').classList.contains('is-hidden'),
    hudHidden: document.getElementById('hud').classList.contains('is-hidden'),
    pauseHidden: document.getElementById('screen-pause').classList.contains('is-hidden'),
    best: document.getElementById('menu-best').textContent,
    wins: document.getElementById('menu-wins').textContent,
    activeMode: document.querySelector('.mode-btn.is-active')?.dataset.mode,
    fastestHidden: document.getElementById('menu-fastest').classList.contains('is-hidden'),
  }));
  ok(!home.menuHidden && home.hudHidden && home.pauseHidden && home.activeMode === 'race', 'pause → 主界面 returns to the menu');
  ok(home.best.includes(fmt(raceResult.score)) && home.wins === '冠军 1 次' && home.fastestHidden, 'menu record reflects the saved race best and titles', home);

  // menu mute button
  const muteBefore = await page.evaluate(() => document.getElementById('app').classList.contains('is-muted'));
  await page.click('#btn-menu-mute');
  const muteAfter = await page.evaluate(() => ({ cls: document.getElementById('app').classList.contains('is-muted'), stored: localStorage.getItem('blackhole_muted_v1') }));
  ok(muteAfter.cls !== muteBefore && muteAfter.stored === (muteAfter.cls ? '1' : '0'), 'menu mute button toggles sound');
  if (muteAfter.cls) await page.click('#btn-menu-mute');

  // ---- landmark challenge: win, records, failure --------------------------
  console.log('\n[desktop] landmark challenge');
  await page.click('[data-mode="landmark"]');
  await page.waitForTimeout(120);
  const menuLandmark = await page.evaluate(() => ({
    active: document.querySelector('.mode-btn.is-active')?.dataset.mode,
    best: document.getElementById('menu-best').textContent,
    wins: document.getElementById('menu-wins').textContent,
    fastestHidden: document.getElementById('menu-fastest').classList.contains('is-hidden'),
  }));
  ok(menuLandmark.active === 'landmark' && menuLandmark.best === '本地最佳 --' && menuLandmark.wins === '通关 0 次' && menuLandmark.fastestHidden, 'landmark menu starts with its own empty record');
  await page.click('#btn-start');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(700);
  const lmStart = await page.evaluate(() => {
    const g = window.__game;
    const q = (s) => document.querySelector(s);
    const ptrs = [...document.querySelectorAll('.lm-pointer')].map((el) => {
      const r = el.getBoundingClientRect();
      return { lm: el.dataset.lm, x: r.x, y: r.y, right: r.right, bottom: r.bottom, num: el.querySelector('.lm-num')?.textContent, dist: el.querySelector('.lm-dist')?.textContent };
    });
    return {
      mode: g.sim.state.mode, duration: g.sim.state.duration, timeLeft: g.sim.state.timeLeft,
      objHidden: q('#hud-objective').classList.contains('is-hidden'),
      objText: q('#hud-objective').innerText.replace(/\s+/g, ' '),
      dotsDone: document.querySelectorAll('#hud-objective .obj-dot.is-done').length,
      ptrs, vw: window.innerWidth, vh: window.innerHeight,
      simPhase: g.sim.state.phase,
    };
  });
  ok(lmStart.mode === 'landmark' && lmStart.duration === 110 && lmStart.timeLeft > 108 && lmStart.timeLeft <= 110, 'landmark mode uses a 110 second countdown');
  ok(!lmStart.objHidden && lmStart.objText.includes('0/3') && lmStart.dotsDone === 0, 'landmark objective pill shows 0/3');
  ok(lmStart.ptrs.length >= 1 && lmStart.ptrs.length <= 3, 'off-screen landmarks get edge pointers', lmStart.ptrs);
  ok(lmStart.ptrs.every((p) => p.x >= 0 && p.right <= lmStart.vw && p.y >= 0 && p.bottom <= lmStart.vh && /^[1-3]$/.test(p.num) && /^\d+m$/.test(p.dist)), 'landmark pointers stay inside the viewport with number and distance', lmStart.ptrs);
  await page.waitForTimeout(1300);
  await page.screenshot({ path: path.join(OUT, 'landmark-start.png') });

  // swallow 2. cake clock tower
  await page.evaluate(() => {
    const g = window.__game;
    const d = g.debug.defs().landmark_clock;
    g.debug.setHole('player', { combo: 0, comboUntil: 0 });
    g.debug.setPlayer(d.x, d.z, 4.3);
  });
  await waitFor(page, () => {
    const g = window.__game;
    return g.sim.state.landmarksEaten >= 1 && g.sim.state.entities.landmark_clock.active === false;
  }, null, 4000);
  await page.waitForTimeout(240);
  const lm1 = await page.evaluate(() => ({
    text: document.getElementById('hud-objective').innerText.replace(/\s+/g, ' '),
    done: document.querySelectorAll('#hud-objective .obj-dot.is-done').length,
    doneNums: [...document.querySelectorAll('#hud-objective .obj-dot.is-done')].map((el) => el.textContent),
    ptrs: [...document.querySelectorAll('.lm-pointer')].map((el) => el.dataset.lm),
    r: window.__game.sim.state.holes.find((h) => h.isHuman).r,
    ptrCount: document.querySelectorAll('.lm-pointer').length,
  }));
  ok(lm1.done === 1 && lm1.doneNums.join(',') === '2' && lm1.text.includes('1/3'), 'objective marks the cake clock tower as swallowed (1/3)', lm1);
  ok(!lm1.ptrs.includes('1'), 'edge pointer disappears once landmark 2 is gone', lm1.ptrs);
  await page.screenshot({ path: path.join(OUT, 'landmark-1of3.png') });

  // swallow 1. candy ferris wheel, then 3. windmill lighthouse
  await page.evaluate(() => {
    const g = window.__game;
    const d = g.debug.defs().landmark_ferris;
    g.debug.setPlayer(d.x, d.z, 4.35);
  });
  await waitFor(page, () => window.__game.sim.state.entities.landmark_ferris.active === false, null, 4000);
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(OUT, 'landmark-2of3.png') });
  await page.evaluate(() => {
    const g = window.__game;
    const d = g.debug.defs().landmark_light;
    g.debug.setPlayer(d.x, d.z, 4.4);
  });
  await waitFor(page, () => window.__game.appPhase === 'result', null, 5000);
  await page.waitForTimeout(520);
  const lmResult = await page.evaluate(() => {
    const g = window.__game;
    const res = g.sim.state.result;
    return {
      title: document.getElementById('result-title').textContent,
      eyebrow: document.getElementById('result-eyebrow').textContent,
      sub: document.getElementById('result-sub').textContent,
      scoreText: document.getElementById('result-score').textContent,
      bestText: document.getElementById('result-best').textContent,
      newBest: !document.getElementById('result-newbest').classList.contains('is-hidden'),
      rows: document.querySelectorAll('#result-ranking .res-row').length,
      mode: res.mode, outcome: res.outcome, reason: res.reason, eaten: res.landmarksEaten, elapsed: res.elapsed, score: res.playerScore,
      records: g.records,
      ptrCount: document.querySelectorAll('.lm-pointer').length,
    };
  });
  ok(lmResult.mode === 'landmark' && lmResult.outcome === 'win' && lmResult.reason === 'landmarks' && lmResult.eaten === 3, 'swallowing all three landmarks wins immediately before time expires', lmResult);
  ok(lmResult.elapsed < 110 && lmResult.title === '地标全吞！' && lmResult.eyebrow.includes('挑战成功') && lmResult.sub.includes('用时') && lmResult.sub.includes('三座地标'), 'landmark win result shows completion time and success copy', lmResult);
  ok(lmResult.rows === 4 && lmResult.scoreText === fmt(lmResult.score) && lmResult.bestText === fmt(lmResult.score) && lmResult.newBest, 'landmark result shows score, best and full ranking');
  ok(lmResult.records.landmark.wins === 1 && lmResult.records.landmark.best === lmResult.score && lmResult.records.landmark.fastestMs !== null && lmResult.records.landmark.fastestMs > 0, 'landmark records save best, clears and fastest time', lmResult.records.landmark);
  ok(lmResult.ptrCount === 0, 'landmark pointers are cleared on the result screen');
  await page.screenshot({ path: path.join(OUT, 'result-landmark.png') });

  await page.click('#btn-result-home');
  await waitFor(page, () => window.__game.appPhase === 'menu');
  await page.waitForTimeout(280);
  const lmHome = await page.evaluate(() => ({
    mode: document.querySelector('.mode-btn.is-active')?.dataset.mode,
    best: document.getElementById('menu-best').textContent,
    wins: document.getElementById('menu-wins').textContent,
    fastest: document.getElementById('menu-fastest').textContent,
    fastestHidden: document.getElementById('menu-fastest').classList.contains('is-hidden'),
  }));
  ok(lmHome.mode === 'landmark' && lmHome.best.includes(fmt(lmResult.score)) && lmHome.wins === '通关 1 次' && !lmHome.fastestHidden && lmHome.fastest.startsWith('最快'), 'menu shows landmark best, clears and fastest time', lmHome);
  await page.screenshot({ path: path.join(OUT, 'menu-landmark.png') });

  // landmark failure path
  await page.click('#btn-start');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(380);
  await page.evaluate(() => {
    const g = window.__game;
    g.debug.setHole('player', { score: 0, r: 0.92 });
    g.debug.setTimeLeft(0.85);
  });
  await waitFor(page, () => window.__game.appPhase === 'result', null, 5000);
  await page.waitForTimeout(480);
  const lmFail = await page.evaluate(() => {
    const g = window.__game;
    const res = g.sim.state.result;
    return {
      title: document.getElementById('result-title').textContent,
      eyebrow: document.getElementById('result-eyebrow').textContent,
      sub: document.getElementById('result-sub').textContent,
      newBestHidden: document.getElementById('result-newbest').classList.contains('is-hidden'),
      panelLose: document.getElementById('result-panel').classList.contains('is-lose'),
      reason: res.reason, outcome: res.outcome, eaten: res.landmarksEaten,
      wins: g.records.landmark.wins, best: g.records.landmark.best,
    };
  });
  ok(lmFail.reason === 'timeout' && lmFail.outcome === 'lose' && lmFail.reason !== 'landmarks' && lmFail.eaten < 3, 'landmark timeout without 3 landmarks is a loss');
  ok(lmFail.title === '挑战失败' && lmFail.eyebrow.includes('挑战失败') && /已吞地标 \d \/ 3/.test(lmFail.sub) && lmFail.panelLose, 'landmark failure copy states how many landmarks were eaten', lmFail);
  ok(lmFail.wins === 1 && lmFail.best === lmResult.records.landmark.best && lmFail.newBestHidden, 'failed run does not inflate landmark records', lmFail);
  await page.screenshot({ path: path.join(OUT, 'result-landmark-lose.png') });
  await page.click('#btn-result-home');
  await waitFor(page, () => window.__game.appPhase === 'menu');

  // race loss path keeps records intact
  await page.click('[data-mode="race"]');
  await page.waitForTimeout(120);
  await page.click('#btn-start');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(320);
  await page.evaluate(() => {
    const g = window.__game;
    g.debug.setHole('player', { score: 100, r: 1.0 });
    g.debug.setHole('ai_pink', { score: 5000, alive: false, respawnAt: 900, x: 61, z: 42 });
    g.debug.setHole('ai_mint', { score: 50, alive: false, respawnAt: 900, x: 61, z: 40 });
    g.debug.setHole('ai_grape', { score: 20, alive: false, respawnAt: 900, x: 61, z: -42 });
    g.debug.setTimeLeft(0.8);
  });
  await waitFor(page, () => window.__game.appPhase === 'result', null, 5000);
  await page.waitForTimeout(480);
  const raceLose = await page.evaluate(() => {
    const g = window.__game;
    const res = g.sim.state.result;
    return {
      title: document.getElementById('result-title').textContent,
      eyebrow: document.getElementById('result-eyebrow').textContent,
      sub: document.getElementById('result-sub').textContent,
      newBestHidden: document.getElementById('result-newbest').classList.contains('is-hidden'),
      panelLose: document.getElementById('result-panel').classList.contains('is-lose'),
      outcome: res.outcome, rank: res.playerRank,
      wins: g.records.race.wins, best: g.records.race.best,
      championRowMe: document.querySelector('#result-ranking .res-row[data-rank="1"]')?.classList.contains('is-me'),
    };
  });
  ok(raceLose.outcome === 'lose' && raceLose.rank === 2 && raceLose.title === '第 2 名' && raceLose.eyebrow === '争霸赛 · 120 秒' && raceLose.sub.includes('冠军 桃桃') && raceLose.sub.includes('还差'), 'race loss shows placement and gap to the champion', raceLose);
  ok(raceLose.panelLose && raceLose.newBestHidden && raceLose.wins === 1 && raceLose.best === raceResult.score && raceLose.championRowMe === false, 'race loss keeps champion record and prior best untouched', raceLose);
  await page.screenshot({ path: path.join(OUT, 'result-race-lose.png') });
  await page.click('#btn-result-home');
  await waitFor(page, () => window.__game.appPhase === 'menu');

  // ---- keyboard shortcuts: P / Escape / M --------------------------------
  console.log('\n[desktop] keyboard shortcuts');
  await page.click('[data-mode="race"]');
  await page.click('#btn-start');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.keyboard.press('KeyP');
  await waitFor(page, () => window.__game.appPhase === 'paused');
  await page.keyboard.press('Escape');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  ok(true, 'P pauses and Escape resumes');
  const mutedNow = await page.evaluate(() => document.getElementById('app').classList.contains('is-muted'));
  await page.keyboard.press('KeyM');
  const mutedNext = await page.evaluate(() => document.getElementById('app').classList.contains('is-muted'));
  ok(mutedNext !== mutedNow, 'M toggles mute');
  if (mutedNext) await page.keyboard.press('KeyM');

  // live window resize keeps canvas, camera aspect and HUD in sync
  await page.setViewportSize({ width: 1024, height: 700 });
  await page.waitForTimeout(320);
  const resizedA = await page.evaluate(() => {
    const c = document.getElementById('game').getBoundingClientRect();
    const g = window.__game.renderer;
    const cards = [...document.querySelectorAll('.score-card, .growth-card, .timer-wrap, .leaderboard')].map((el) => { const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom }; });
    return { cw: c.width, ch: c.height, aspect: g.camera.aspect, cards, vw: window.innerWidth, vh: window.innerHeight, scrollW: document.documentElement.scrollWidth };
  });
  ok(resizedA.cw === 1024 && resizedA.ch === 700 && Math.abs(resizedA.aspect - 1024 / 700) < 0.01, 'window resize updates canvas and camera aspect', resizedA);
  ok(resizedA.scrollW <= 1024 && resizedA.cards.every((c) => c.l >= 0 && c.r <= 1025 && c.t >= 0 && c.b <= 701), 'HUD reflows inside the resized viewport');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(300);
  const resizedB = await page.evaluate(() => {
    const c = document.getElementById('game').getBoundingClientRect();
    return { cw: c.width, ch: c.height, aspect: window.__game.renderer.camera.aspect };
  });
  ok(resizedB.cw === 1440 && resizedB.ch === 900 && Math.abs(resizedB.aspect - 1.6) < 0.01, 'resizing back restores the desktop canvas');

  await page.waitForTimeout(200);
  ok(errors.length === 0, 'desktop session has no console errors or page exceptions', errors.slice(0, 10));
  await context.close();
}

// ===========================================================================
// Rule-level checks in a second page: AI behaviour, chase/flee, respawn,
// fixed-step bot feasibility and snapshot serialisability.
// ===========================================================================
async function rulesFlow() {
  console.log('\n[rules] pure simulation via page evaluate');
  const context = await browser.newContext({ viewport: { width: 1024, height: 700 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.goto(URL, { waitUntil: 'networkidle' });
  await waitFor(page, () => window.__game?.appPhase === 'menu');
  await page.waitForTimeout(500);

  const report = await page.evaluate(() => {
    const g = window.__game;
    const sim = g.sim;
    const DT = 1 / 60;
    const out = {};
    const SEEDS = [1, 2, 3].map((i) => ((0x51a7c0de + Math.imul(i, 0x9e3779b1)) >>> 0));
    const PIN_SEED = 0x51a7c0de >>> 0;
    const PIN_RNG = 0x13572468;
    const resetPinned = (mode = 'race') => {
      sim.reset(mode, 'playing', { mapSeed: PIN_SEED, rngSeed: PIN_RNG });
      return g.debug.defs();
    };
    const distance = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
    const hole = (id) => sim.state.holes.find((h) => h.id === id);
    const deactivateAll = () => { for (const st of Object.values(sim.state.entities)) st.active = false; };
    const zeroAll = () => { for (const h of sim.state.holes) { h.vx = 0; h.vz = 0; if (h.ai) { h.ai.targetId = null; h.ai.chaseId = null; h.ai.threatId = null; h.ai.pickupId = null; h.ai.thinkAt = 0; } } };
    const neutralizeHoles = () => {
      for (const h of sim.state.holes) {
        if (h.isHuman) continue;
        Object.assign(h, { alive: false, respawnAt: 999, vx: 0, vz: 0, shieldUntil: 0 });
        if (h.ai) { h.ai.targetId = null; h.ai.chaseId = null; h.ai.threatId = null; h.ai.pickupId = null; h.ai.thinkAt = 999; }
      }
    };

    // --- 1. independent AI foraging over a passive fixed-seed 120s race -------
    sim.reset('race', 'playing', { mapSeed: SEEDS[0], rngSeed: 0x2468ace });
    const aiEat10 = { ai_pink: 0, ai_mint: 0, ai_grape: 0 };
    const aiSecondHalf = { ai_pink: 0, ai_mint: 0, ai_grape: 0 };
    let snap10 = null;
    for (let i = 0; i < 120 * 60 && sim.state.phase !== 'ended'; i++) {
      const ev = sim.step(DT, {});
      for (const e of ev) {
        if (e.type === 'eat' && e.holeId !== 'player') {
          if (sim.state.now <= 10.5) aiEat10[e.holeId] += 1;
          if (sim.state.now >= 60) aiSecondHalf[e.holeId] += 1;
        }
      }
      if (!snap10 && sim.state.now >= 10) snap10 = sim.state.holes.filter((h) => !h.isHuman).map((h) => ({ id: h.id, r: +h.r.toFixed(2), score: h.score, eaten: h.eaten }));
    }
    out.ai = {
      seed: sim.state.mapSeed,
      eat10: aiEat10,
      secondHalf: aiSecondHalf,
      snap10,
      end: sim.state.holes.filter((h) => !h.isHuman).map((h) => ({ id: h.id, r: +h.r.toFixed(2), score: h.score, eaten: h.eaten, alive: h.alive })),
      ended: sim.state.phase === 'ended', elapsed: sim.state.now,
      ranking: sim.state.result?.ranking?.map((r) => ({ id: r.holeId, score: r.score })),
      result: sim.state.result ? { outcome: sim.state.result.outcome, rank: sim.state.result.playerRank, score: sim.state.result.playerScore } : null,
    };

    // --- 2. flee from a bigger hole, hunt a smaller hole, death penalty/respawn
    resetPinned();
    deactivateAll();
    zeroAll();
    neutralizeHoles();
    Object.assign(hole('player'), { x: -20, z: 20, vx: 0, vz: 0, r: 4.8, alive: true, respawnAt: 0, shieldUntil: 0, score: 0, combo: 0, comboUntil: 0, magnetUntil: 0, boostUntil: 0, doubleUntil: 0 });
    Object.assign(hole('ai_mint'), { x: -12, z: 20, vx: 0, vz: 0, r: 1.0, alive: true, respawnAt: 0, shieldUntil: 0, score: 0 });
    hole('ai_mint').ai.thinkAt = 0;
    const mintStartDist = distance(hole('ai_mint'), hole('player'));
    let fleeEvents = 0;
    for (let i = 0; i < 90; i++) {
      for (const e of sim.step(DT, {})) if (e.type === 'holeEat' || e.type === 'playerDeath') fleeEvents += 1;
    }
    out.flee = { start: +mintStartDist.toFixed(2), end: +distance(hole('ai_mint'), hole('player')).toFixed(2), mintAlive: hole('ai_mint').alive, events: fleeEvents, mintR: +hole('ai_mint').r.toFixed(2) };

    // chase: a clearly bigger AI hunts the smaller stationary player
    resetPinned();
    deactivateAll();
    zeroAll();
    neutralizeHoles();
    Object.assign(hole('player'), { x: -20, z: 20, vx: 0, vz: 0, r: 2.0, alive: true, respawnAt: 0, shieldUntil: 0, score: 1000, combo: 0, comboUntil: 0, magnetUntil: 0, boostUntil: 0, doubleUntil: 0 });
    Object.assign(hole('ai_pink'), { x: -13, z: 20, vx: 0, vz: 0, r: 3.4, alive: true, respawnAt: 0, shieldUntil: 0, score: 200 });
    hole('ai_pink').ai.thinkAt = 0;
    const chaseEvents = [];
    let chaseKilled = false;
    for (let i = 0; i < 150 && !chaseKilled; i++) {
      for (const e of sim.step(DT, {})) {
        if (e.type === 'holeEat') {
          chaseEvents.push({ type: e.type, eater: e.eaterId, victim: e.victimId, points: e.points, victimWasHuman: e.victimWasHuman, t: +sim.state.now.toFixed(2) });
          if (e.victimWasHuman) chaseKilled = true;
        }
        if (e.type === 'playerDeath') {
          chaseEvents.push({ type: e.type, penalty: e.penalty, killer: e.killerName, respawnAt: +e.respawnAt.toFixed(2) });
          chaseKilled = true;
        }
      }
    }
    const afterKill = hole('player');
    const deadState = { alive: afterKill.alive, score: afterKill.score, r: +afterKill.r.toFixed(2), respawnAt: +afterKill.respawnAt.toFixed(2) };
    const respawnEvents = [];
    for (let i = 0; i < 220 && !respawnEvents.some((e) => e.type === 'playerRespawn'); i++) {
      for (const e of sim.step(DT, {})) {
        if (['playerRespawn', 'holeRespawn', 'holeEat', 'playerDeath'].includes(e.type)) {
          respawnEvents.push({ type: e.type, ...(e.type === 'playerRespawn' ? { r: +e.r.toFixed(2), shieldLeft: +(e.shieldUntil - sim.state.now).toFixed(2) } : {}) });
        }
      }
    }
    const respawned = hole('player');
    out.chase = { chaseEvents, deadState, respawnEvents, respawned: { alive: respawned.alive, score: respawned.score, r: +respawned.r.toFixed(2), shieldLeft: +(respawned.shieldUntil - sim.state.now).toFixed(2), t: +respawned.respawnAt.toFixed(2) } };

    // shield protection: big hole parked on top of shielded player must not eat it
    Object.assign(hole('player'), { x: -20, z: 20, r: 1.2, alive: true, shieldUntil: sim.state.now + 3, vx: 0, vz: 0, respawnAt: 0 });
    Object.assign(hole('ai_pink'), { x: -19, z: 20, r: 4.0, alive: true, respawnAt: 0, shieldUntil: 0, vx: 0, vz: 0 });
    hole('ai_pink').ai.thinkAt = 0;
    let shieldDeaths = 0;
    for (let i = 0; i < 36; i++) for (const e of sim.step(DT, {})) if (e.type === 'playerDeath' || (e.type === 'holeEat' && e.victimWasHuman)) shieldDeaths += 1;
    out.shield = { deaths: shieldDeaths, playerAlive: hole('player').alive, separation: +distance(hole('player'), hole('ai_pink')).toFixed(2) };

    // --- 3. player eats AI: shared base score, growth, AI penalty, shielded respawn
    resetPinned();
    deactivateAll();
    zeroAll();
    neutralizeHoles();
    Object.assign(hole('player'), { x: -20, z: 20, vx: 0, vz: 0, r: 4.0, alive: true, respawnAt: 0, shieldUntil: 0, score: 0, combo: 0, comboUntil: 0, magnetUntil: 0, boostUntil: 0, doubleUntil: 0 });
    Object.assign(hole('ai_grape'), { x: -16, z: 20, vx: 0, vz: 0, r: 1.2, alive: true, respawnAt: 0, shieldUntil: 0, score: 1000 });
    const pRBefore = hole('player').r;
    const aiEvents = [];
    for (let i = 0; i < 360; i++) {
      for (const e of sim.step(DT, {})) {
        if (['holeEat', 'holeRespawn', 'playerDeath'].includes(e.type)) {
          aiEvents.push({ type: e.type, eater: e.eaterId, victim: e.victimId, points: e.points, combo: e.combo, t: +sim.state.now.toFixed(2), ...(e.type === 'holeRespawn' ? { holeId: e.holeId, r: +e.r.toFixed(2), shieldLeft: +(e.shieldUntil - sim.state.now).toFixed(2) } : {}) });
        }
      }
    }
    out.playerEatsAI = {
      events: aiEvents,
      player: { r: +hole('player').r.toFixed(2), rBefore: +pRBefore.toFixed(2), score: hole('player').score },
      grape: { alive: hole('ai_grape').alive, r: +hole('ai_grape').r.toFixed(2), score: hole('ai_grape').score, shieldLeft: +(hole('ai_grape').shieldUntil - sim.state.now).toFixed(2) },
    };

    // --- 4. snapshot serialisability, map seed/version & RNG carrier ----------
    sim.reset('race', 'playing', { mapSeed: SEEDS[1], rngSeed: 0x777001 });
    for (let i = 0; i < 300; i++) sim.step(DT, {});
    const snap = sim.getSnapshot();
    const json = JSON.stringify(snap);
    const roundTrip = JSON.parse(json);
    out.snapshot = {
      bytes: json.length,
      holeIds: snap.holes.map((h) => h.id),
      entityCount: snap.entities.length,
      layoutEntityCount: sim.layout.entityIds.length,
      pickupIds: snap.pickups.map((p) => p.id),
      hasRoundId: typeof snap.roundId === 'string' && snap.roundId.startsWith('local-'),
      mode: roundTrip.mode,
      phase: roundTrip.phase,
      sortKeySample: snap.entities.slice(0, 3).map((e) => e.id),
      mapSeed: snap.mapSeed,
      layoutSeed: sim.layout.mapSeed,
      mapVersion: snap.mapVersion,
      layoutVersion: sim.layout.version,
      rngState: snap.rngState >>> 0,
      lateWarned: snap.lateWarned,
      lateSpawned: snap.lateSpawned,
    };

    // --- 5. shared multiplier cap (player AND AI use the same formula) --------
    const runCapProbe = (who) => {
      resetPinned();
      deactivateAll();
      zeroAll();
      neutralizeHoles();
      const defs = g.debug.defs();
      const s = sim.state;
      const houseId = Object.keys(defs).find((id) => defs[id].kind === 'house' && defs[id].size === 2.35 && Math.abs(defs[id].x) < 60);
      const hd = defs[houseId];
      s.entities[houseId].active = true;
      s.entities[houseId].respawnAt = 0;
      const p = hole('player');
      Object.assign(p, { x: -57, z: 45, vx: 0, vz: 0, r: 0.92, alive: true, respawnAt: 0, shieldUntil: 0, score: 0 });
      s.goldRushTriggered = true;
      s.goldRushActive = true;
      s.goldRushEndsAt = s.now + 10;
      const target = who === 'player' ? p : hole('ai_pink');
      if (who !== 'player') Object.assign(hole('ai_pink'), { x: hd.x, z: hd.z, vx: 0, vz: 0, r: 3.0, alive: true, respawnAt: 0, shieldUntil: 0, score: 0 });
      Object.assign(target, { combo: 6, comboUntil: s.now + 5, doubleUntil: s.now + 5 });
      if (who === 'player') Object.assign(p, { x: hd.x, z: hd.z, r: 3.0 });
      let ev = null;
      const t0 = s.holes.map((h) => h.score);
      for (let i = 0; i < 4 && !ev; i++) {
        for (const e of sim.step(DT, {})) if (e.type === 'eat' && e.entityId === houseId) ev = { holeId: e.holeId, base: e.basePoints, points: e.points, multiplier: e.multiplier, combo: e.combo };
      }
      const after = target.score;
      void t0;
      // fresh-combo gold-only baseline
      resetPinned();
      deactivateAll(); zeroAll(); neutralizeHoles();
      const hd2 = g.debug.defs()[houseId];
      const s2 = sim.state;
      s2.entities[houseId].active = true;
      s2.entities[houseId].respawnAt = 0;
      const p2 = hole('player');
      Object.assign(p2, { x: hd2.x, z: hd2.z, vx: 0, vz: 0, r: 3.0, alive: true, respawnAt: 0, shieldUntil: 0, score: 0, combo: 0, comboUntil: 0, doubleUntil: 0 });
      s2.goldRushTriggered = true; s2.goldRushActive = true; s2.goldRushEndsAt = s2.now + 10;
      let baseEv = null;
      for (let i = 0; i < 4 && !baseEv; i++) for (const e of sim.step(DT, {})) if (e.type === 'eat' && e.entityId === houseId) baseEv = { points: e.points, multiplier: e.multiplier };
      return { houseId, ev, after, baseEv };
    };
    out.cap = { player: runCapProbe('player'), ai: runCapProbe('ai_pink') };

    // --- 6. late-game public objective rules (race only, telegraphed, fair) ----
    resetPinned();
    const L0 = sim.layout;
    const s6 = sim.state;
    deactivateAll();
    neutralizeHoles();
    Object.assign(hole('player'), { x: 0, z: 0, vx: 0, vz: 0, r: 0.92, alive: true, respawnAt: 0, shieldUntil: 0, score: 0, combo: 0, comboUntil: 0, magnetUntil: 0, boostUntil: 0, doubleUntil: 0 });
    s6.goldRushTriggered = true;
    s6.goldRushActive = false;
    s6.now = 83.85;
    s6.timeLeft = s6.duration - s6.now;
    const lateEv = [];
    let activeBefore90 = 0;
    let activeAt90 = 0;
    let warnDrops = [];
    let dropEvDrops = [];
    for (let i = 0; i < 400; i++) {
      const evs = sim.step(DT, {});
      for (const e of evs) {
        if (e.type === 'lateWarn') { lateEv.push({ type: e.type, t: +sim.state.now.toFixed(2), spawnAt: e.spawnAt, n: e.drops.length }); warnDrops = e.drops; }
        if (e.type === 'lateDrop') { lateEv.push({ type: e.type, t: +sim.state.now.toFixed(2), n: e.drops.length }); dropEvDrops = e.drops; }
      }
      if (sim.state.now < 89.95) activeBefore90 = Math.max(activeBefore90, Object.values(sim.state.entities).filter((e) => e.id.startsWith('cargo_') || e.id.startsWith('drop_')).filter((e) => e.active).length);
      if (sim.state.now >= 90 && i > 0 && activeAt90 === 0) activeAt90 = Object.values(sim.state.entities).filter((e) => e.id.startsWith('cargo_') || e.id.startsWith('drop_')).filter((e) => e.active).length;
    }
    const lateDefs = L0.late.drops.map((d) => ({ ...d, def: L0.entityMap[d.entityId] }));
    const lateActive = Object.values(sim.state.entities).filter((e) => e.id.startsWith('cargo_') || e.id.startsWith('drop_')).filter((e) => e.active).map((e) => e.id);
    const minSpawnClearance = Math.min(...lateDefs.map((d) => Math.min(...L0.holes.map((h) => Math.hypot(d.x - h.spawnX, d.z - h.spawnZ)))));
    // (a) a freshly respawned-size hole (r=1.05) can eat a small drop
    const dropDef = L0.entityMap[lateDefs.find((d) => d.kind === 'drop').entityId];
    const cargoDef = L0.entityMap[lateDefs.find((d) => d.kind === 'cargo').entityId];
    const cargoDef2 = L0.entityMap[lateDefs.filter((d) => d.kind === 'cargo')[1].entityId];
    Object.assign(hole('player'), { x: dropDef.x, z: dropDef.z, r: 1.05, vx: 0, vz: 0, combo: 0, comboUntil: 0, doubleUntil: 0, score: 0 });
    let smallDropEv = null;
    for (let i = 0; i < 4 && !smallDropEv; i++) for (const e of sim.step(DT, {})) if (e.type === 'eat' && e.holeId === 'player') smallDropEv = { kind: e.kind, entityId: e.entityId, base: e.basePoints, points: e.points };
    // (b) same size cannot eat cargo; a grown hole (r=4.0) can
    Object.assign(hole('player'), { x: cargoDef.x, z: cargoDef.z, r: 1.05, vx: 0, vz: 0, combo: 0, comboUntil: 0, score: 0 });
    let smallCargoEv = null;
    for (let i = 0; i < 4 && !smallCargoEv; i++) for (const e of sim.step(DT, {})) if (e.type === 'eat' && e.entityId === cargoDef.id) smallCargoEv = e;
    const smallCargoStillActive = sim.state.entities[cargoDef.id].active;
    Object.assign(hole('player'), { x: cargoDef.x, z: cargoDef.z, r: 4.0, vx: 0, vz: 0, combo: 0, comboUntil: 0, score: 0 });
    let bigCargoEv = null;
    for (let i = 0; i < 4 && !bigCargoEv; i++) for (const e of sim.step(DT, {})) if (e.type === 'eat' && e.holeId === 'player' && e.entityId === cargoDef.id) bigCargoEv = { kind: e.kind, base: e.basePoints, points: e.points };
    // (c) an independent AI walks over and eats a late drop/cargo on its own
    Object.assign(hole('player'), { x: 0, z: 0, r: 0.92, vx: 0, vz: 0, shieldUntil: sim.state.now + 30 });
    Object.assign(hole('ai_pink'), { x: cargoDef2.x + 7.5, z: cargoDef2.z + 2.0, r: 4.0, alive: true, respawnAt: 0, shieldUntil: 0, vx: 0, vz: 0, score: 0 });
    hole('ai_pink').ai.thinkAt = 0;
    const aiLateEvs = [];
    for (let i = 0; i < 240 && aiLateEvs.length === 0; i++) {
      for (const e of sim.step(DT, {})) if (e.type === 'eat' && e.holeId === 'ai_pink' && (e.kind === 'cargo' || e.kind === 'drop')) aiLateEvs.push({ kind: e.kind, entityId: e.entityId, base: e.basePoints, points: e.points, t: +sim.state.now.toFixed(2) });
    }
    out.late = {
      lateEv, warnDrops: warnDrops.length, dropEvDrops: dropEvDrops.length, activeBefore90, activeAt90, lateActiveCount: lateActive.length,
      warnAt: L0.late.warnAt, spawnAt: L0.late.spawnAt, minSpawnClearance: +minSpawnClearance.toFixed(2),
      zones: L0.late.zones.length, dropCoordsMatch: dropEvDrops.every((d) => { const f = L0.entityMap[d.entityId]; return f && Math.abs(f.x - d.x) < 1e-6 && Math.abs(f.z - d.z) < 1e-6; }),
      smallDropEv, smallCargoEv: smallCargoEv ? smallCargoEv.points : null, smallCargoStillActive, bigCargoEv, aiLateEvs,
    };
    // (d) landmark mode never spawns the late objective
    resetPinned('landmark');
    const s7 = sim.state;
    for (const st of Object.values(s7.entities)) st.active = false;
    neutralizeHoles();
    Object.assign(hole('player'), { x: 0, z: 0, vx: 0, vz: 0, r: 0.92, alive: true, respawnAt: 0, shieldUntil: 0, score: 0 });
    s7.goldRushTriggered = true;
    s7.now = 95;
    s7.timeLeft = s7.duration - s7.now;
    let landmarkLateEvents = 0;
    for (let i = 0; i < 90; i++) for (const e of sim.step(DT, {})) if (e.type === 'lateWarn' || e.type === 'lateDrop') landmarkLateEvents += 1;
    out.late.landmarkLateEvents = landmarkLateEvents;
    out.late.landmarkCargoActive = Object.values(s7.entities).filter((e) => e.id.startsWith('cargo_') || e.id.startsWith('drop_')).filter((e) => e.active).length;

    out.seeds = SEEDS;
    return out;
  });

  const { ai, flee, chase, shield, playerEatsAI, snapshot, cap, late } = report;
  ok(ai.eat10.ai_pink >= 3 && ai.eat10.ai_mint >= 3 && ai.eat10.ai_grape >= 3, 'all three AI holes forage and eat independently in the first 10s', ai.eat10);
  ok(ai.snap10.every((h) => h.r > 1.0 && h.score > 0), 'every AI is visibly growing by 10s', ai.snap10);
  ok(ai.secondHalf.ai_pink >= 10 && ai.secondHalf.ai_mint >= 10 && ai.secondHalf.ai_grape >= 10, 'all three AIs keep independently eating in the second half of a passive round', ai.secondHalf);
  ok(ai.ended && Math.abs(ai.elapsed - 120) < 0.05 && ai.ranking.length === 4, 'passive 120s race ends at exactly 120s with 4 ranked holes', { elapsed: ai.elapsed, ranking: ai.ranking });
  ok(ai.end.some((h) => h.r >= 4.0 && h.score >= 5000), 'at least one autonomous AI reaches building-eating scale on its own', ai.end);
  ok(ai.ranking.every((r, i) => i === 0 || ai.ranking[i - 1].score >= r.score), 'final ranking is sorted by score');
  ok(ai.result && ai.result.outcome === 'lose' && ai.result.rank === 4, 'a passive player reproducibly loses the race (loss path covered)', ai.result);

  ok(flee.end > flee.start + 2.2 && flee.mintAlive && flee.events === 0, 'a smaller AI flees from a much bigger hole and survives', flee);
  const eatEv = chase.chaseEvents.find((e) => e.type === 'holeEat');
  const deathEv = chase.chaseEvents.find((e) => e.type === 'playerDeath');
  ok(!!eatEv && eatEv.eater === 'ai_pink' && eatEv.victim === 'player' && eatEv.victimWasHuman, 'a clearly bigger AI hunts and swallows the smaller player hole', chase.chaseEvents);
  ok(!!deathEv && deathEv.killer === '桃桃' && Math.abs(deathEv.penalty - 120) < 1e-6, 'player death emits a named killer and the 12% score penalty', deathEv);
  ok(chase.deadState.alive === false && chase.deadState.score === 880 && Math.abs(chase.deadState.r - 2.0 * 0.8) < 0.03, 'player death costs 12% score and radius ×0.8 (1000→880, r 2.0→1.6)', chase.deadState);
  ok(chase.respawnEvents.some((e) => e.type === 'playerRespawn') && chase.respawned.alive && chase.respawned.shieldLeft > 3.8, 'player respawns after the 2s delay with a fresh 5s protection shield', { events: chase.respawnEvents, respawned: chase.respawned });
  ok(shield.deaths === 0 && shield.playerAlive && shield.separation > 2.6, 'shielded player cannot be swallowed and is kept separate from larger holes', shield);

  const peEat = playerEatsAI.events.find((e) => e.type === 'holeEat');
  const peResp = playerEatsAI.events.find((e) => e.type === 'holeRespawn');
  ok(!!peEat && peEat.eater === 'player' && peEat.victim === 'ai_grape' && peEat.points === 480, 'player can swallow a smaller AI using the shared base formula (360 + 12% of 1000 = 480)', peEat);
  ok(playerEatsAI.player.r > playerEatsAI.player.rBefore && playerEatsAI.player.score === 480, 'eating an AI hole also grows the player and pays its points', playerEatsAI.player);
  ok(!!peResp && (peResp.holeId ?? peResp.victim) === 'ai_grape' && peResp.t > 5 && peResp.r >= 1.1 && peResp.shieldLeft > 3.0, 'swallowed AI respawns later, smaller (min 1.1) and shielded', peResp);
  ok(playerEatsAI.grape.score === 880, 'swallowed AI loses 12% score (1000 → 880)', playerEatsAI.grape);

  ok(snapshot.bytes > 5000 && snapshot.entityCount === snapshot.layoutEntityCount && snapshot.entityCount > 200 && snapshot.holeIds.join(',') === 'player,ai_pink,ai_mint,ai_grape' && snapshot.pickupIds.join(',') === 'pickup_0,pickup_1,pickup_2,pickup_3,pickup_4,pickup_5,pickup_6,pickup_7' && snapshot.hasRoundId && snapshot.mode === 'race' && (snapshot.phase === 'playing' || snapshot.phase === 'ended'), 'getSnapshot() returns a JSON-safe state snapshot with every layout entity', { bytes: snapshot.bytes, entityCount: snapshot.entityCount, layout: snapshot.layoutEntityCount, holeIds: snapshot.holeIds });
  ok(snapshot.mapSeed === snapshot.layoutSeed && snapshot.mapVersion === snapshot.layoutVersion && snapshot.rngState !== 0 && snapshot.lateWarned === false && snapshot.lateSpawned === false, 'snapshot carries mapSeed, mapVersion and the independent gameplay RNG state', { mapSeed: snapshot.mapSeed, mapVersion: snapshot.mapVersion, rng: snapshot.rngState });

  ok(cap.player.ev && cap.player.ev.multiplier === 4 && cap.player.ev.points === 1040 && cap.ai.ev && cap.ai.ev.multiplier === 4 && cap.ai.ev.points === 1040, 'combo × double × gold is capped at ×4 for BOTH player and AI (260 → 1040)', cap);
  ok(cap.player.baseEv && cap.player.baseEv.multiplier === 2 && cap.player.baseEv.points === 520, 'a fresh combo during gold rush pays ×2 (260 → 520 on a house)', cap.player.baseEv);

  const warnEv = late.lateEv.find((e) => e.type === 'lateWarn');
  const dropEv = late.lateEv.find((e) => e.type === 'lateDrop');
  ok(!!warnEv && !!dropEv && Math.abs(warnEv.t - 84) < 0.15 && Math.abs(warnEv.spawnAt - late.spawnAt) < 1e-6 && Math.abs(dropEv.t - 90) < 0.15, 'race telegraphs the late drop at 84s and lands it at 90s', late.lateEv);
  ok(late.warnDrops === 9 && late.dropEvDrops === 9 && late.dropCoordsMatch && late.activeBefore90 === 0 && late.activeAt90 === 9 && late.lateActiveCount === 9, '9 late drops (3 cargo + 6 small) stay hidden before 90s, then appear at their generated positions', late);
  ok(late.zones === 3 && late.minSpawnClearance >= 2.5, 'late drops land in three zones away from every hole spawn (never under a fresh spawn)', { zones: late.zones, clearance: late.minSpawnClearance });
  ok(late.smallDropEv && late.smallDropEv.kind === 'drop' && late.smallDropEv.base === 160 && late.smallDropEv.points === 160, 'a freshly respawned-size hole (r=1.05) can swallow a small drop for 160', late.smallDropEv);
  ok(late.smallCargoEv === null && late.smallCargoStillActive === true && late.bigCargoEv && late.bigCargoEv.kind === 'cargo' && late.bigCargoEv.base === 900 && late.bigCargoEv.points === 900, 'freight cargo (size 3.05) resists a small hole but is swallowed by a grown hole for 900', late);
  ok(late.aiLateEvs.length >= 1 && late.aiLateEvs[0].points >= 160, 'an autonomous AI walks over and competes for the late public objective', late.aiLateEvs);
  ok(late.landmarkLateEvents === 0 && late.landmarkCargoActive === 0, 'landmark mode never triggers the race-only late drop', late);

  // --- 7. scripted walk styles: not every round is a guaranteed win ---------
  const raceWin = await page.evaluate(runScriptInPage, { mode: 'race', mapSeed: 4024384143, strategy: 'value' });
  const raceLoss = await page.evaluate(runScriptInPage, { mode: 'race', mapSeed: 4024384143, strategy: 'nearest' });
  // Cover a second nearest-only route through the new courtyards.
  const buildingLoss = await page.evaluate(runScriptInPage, { mode: 'race', mapSeed: 738385260, strategy: 'nearest' });
  const lmWin = await page.evaluate(runScriptInPage, { mode: 'landmark', mapSeed: 4024384143, strategy: 'value' });
  const lmLoss = await page.evaluate(runScriptInPage, {
    mode: 'landmark', mapSeed: 2144502216, strategy: 'value',
    park: { afterLandmarks: 2, latestSeconds: 95, x: 35, z: -35 },
  });
  ok(raceWin.ended && raceWin.finite && raceWin.won && raceWin.finalRank === 1, 'value script wins a reproducible race seed (seed 4024384143)', { rank: raceWin.finalRank, score: raceWin.playerScore, ai: raceWin.topAIScore });
  ok(raceWin.houseAt !== null && raceWin.houseAt >= 15 && raceWin.houseAt <= 45 && raceWin.levelTimes['4'] !== null && raceWin.levelTimes['4'] >= 30 && raceWin.levelTimes['4'] <= 95, 'skilled script reaches its first house and top tier inside the intended broad windows', { houseAt: raceWin.houseAt, lv4: raceWin.levelTimes['4'], buildingAt: raceWin.buildingAt });
  ok((raceWin.eats.building ?? 0) + (raceWin.eats.tall ?? 0) >= 3 && raceWin.pickupsBy.player >= 1, 'skilled script actually swallows buildings and picks up at least one power-up', raceWin.eats);
  ok(raceLoss.ended && raceLoss.finite && !raceLoss.won && raceLoss.finalRank > 1 && raceLoss.margin < 0, 'nearest-only script reproducibly loses the same seed while still playing a full round (loss path covered)', { rank: raceLoss.finalRank, score: raceLoss.playerScore, ai: raceLoss.topAIScore, margin: raceLoss.margin });
  ok(raceLoss.playerR >= 2.3 && raceLoss.path >= 200, 'paired nearest-only loss involves sustained movement and growth', raceLoss.playerR);
  ok(buildingLoss.ended && buildingLoss.finite && !buildingLoss.won && buildingLoss.finalRank > 1 && buildingLoss.margin < 0, 'nearest-only building run is a full-round loss', buildingLoss.finalRank);
  ok((raceLoss.eats.house ?? 0) + (raceLoss.eats.building ?? 0) + (raceLoss.eats.tall ?? 0) >= 3 && raceLoss.playerR >= 2.3, 'the losing script still grows and eats buildings (not an idle/no-op loss)', { eats: raceLoss.eats, r: raceLoss.playerR });
  ok((buildingLoss.eats.house ?? 0) + (buildingLoss.eats.building ?? 0) + (buildingLoss.eats.tall ?? 0) >= 3 && buildingLoss.playerR >= 2.3, 'second loss also covers real building growth', { eats: buildingLoss.eats, r: buildingLoss.playerR });
  ok(lmWin.ended && lmWin.finite && lmWin.won && lmWin.result && lmWin.result.reason === 'landmarks' && lmWin.eats.landmark === 3 && lmWin.elapsed < 110, 'value script clears all 3 landmarks on a reproducible seed', { elapsed: lmWin.elapsed, landmarks: lmWin.eats.landmark });
  ok(lmWin.levelTimes['4'] !== null && lmWin.houseAt !== null, 'landmark win comes after real growth (house + top tier reached)', { houseAt: lmWin.houseAt, lv4: lmWin.levelTimes['4'] });
  const lmEats = Object.values(lmLoss.eats).reduce((a, b) => a + b, 0);
  ok(lmLoss.ended && lmLoss.finite && !lmLoss.won && lmLoss.result && lmLoss.result.reason === 'timeout' && (lmLoss.eats.landmark || 0) < 3, 'landmark mode keeps a reproducible timeout loss (value play to 2 landmarks then parked away on seed 2144502216)', { elapsed: lmLoss.elapsed, landmarks: lmLoss.eats.landmark || 0, rank: lmLoss.finalRank });
  ok(
    lmLoss.phase === 'ended' && Math.abs(lmLoss.elapsed - 110) <= 0.01 && lmLoss.timeLeft === 0
      && lmLoss.result && Math.abs(lmLoss.result.elapsed - 110) <= 0.01,
    'landmark timeout loss runs the real full 110s duration to timeout',
    { elapsed: lmLoss.elapsed, timeLeft: lmLoss.timeLeft, phase: lmLoss.phase, result: lmLoss.result },
  );
  ok(
    lmEats >= 50 && lmLoss.path >= 200 && lmLoss.playerR >= 4.1
      && lmLoss.landmarksEaten === (lmLoss.eats.landmark || 0)
      && lmLoss.landmarksEaten >= 2 && lmLoss.landmarksEaten < 3,
    'timeout script really played: moved, ate many items/grew, and reached 2 of 3 landmarks before parking',
    { totalEats: lmEats, path: lmLoss.path, r: lmLoss.playerR, landmarks: lmLoss.landmarksEaten, eats: lmLoss.eats },
  );
  ok(
    lmLoss.parkState && lmLoss.parkState.parking
      && lmLoss.parkState.switchedAt > 0 && lmLoss.parkState.switchedAt <= 95.05
      && lmLoss.parkState.endDist <= 2
      && lmLoss.landmarkDistEnd >= 25,
    'script then parked in the fixed region far from every landmark until timeout',
    lmLoss.parkState,
  );
  // late-event data on the scripted race run
  ok(raceWin.rank90 === 1 && raceWin.finalRank === 1, 'value script is already leading at the 90s late-event check', { rank90: raceWin.rank90 });
  ok(raceWin.latePlayerCargo + raceWin.latePlayerDrop >= 1 && raceWin.lateAiCargo + raceWin.lateAiDrop >= 1, 'both the script and the AIs actually contest the late drops in live play', { playerCargo: raceWin.latePlayerCargo, playerDrop: raceWin.latePlayerDrop, aiCargo: raceWin.lateAiCargo, aiDrop: raceWin.lateAiDrop });

  if (errors.length) ok(false, 'rule page has no page exceptions', errors.slice(0, 6));
  console.log('  race script:', JSON.stringify({ value: { win: raceWin.won, score: raceWin.playerScore, ai: raceWin.topAIScore, houseAt: raceWin.houseAt, lv4: raceWin.levelTimes['4'], late: [raceWin.latePlayerCargo, raceWin.latePlayerDrop, raceWin.lateAiCargo, raceWin.lateAiDrop] }, nearest: { win: raceLoss.won, rank: raceLoss.finalRank, score: raceLoss.playerScore, ai: raceLoss.topAIScore, houseAt: raceLoss.houseAt, lv4: raceLoss.levelTimes['4'] } }));
  console.log('  landmark script:', JSON.stringify({ value: { win: lmWin.won, elapsed: lmWin.elapsed, lv4: lmWin.levelTimes['4'] }, nearest: { win: lmLoss.won, elapsed: lmLoss.elapsed, landmarks: lmLoss.eats.landmark || 0 } }));
  await context.close();
}

// ===========================================================================
// Mobile portrait: layout, real touch drag, joystick, pause, result, mode
// ===========================================================================
async function mobileFlow() {
  console.log('\n[mobile 390×844] touch & responsive layout');
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.goto(URL, { waitUntil: 'networkidle' });
  await waitFor(page, () => window.__game?.appPhase === 'menu');
  await page.waitForTimeout(900);

  const menu = await page.evaluate(() => {
    const rect = (sel) => { const el = document.querySelector(sel); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom }; };
    const hintTouch = document.querySelector('.hint-touch');
    const hintDesk = document.querySelector('.hint-desktop');
    return {
      inner: [window.innerWidth, window.innerHeight],
      scroll: [document.documentElement.scrollWidth, document.documentElement.scrollHeight],
      brand: rect('.menu-brand'), title: rect('.title'), modes: rect('.mode-switch'), actions: rect('.menu-actions'), record: rect('.menu-record'), hint: rect('.menu-hint'),
      hintTouchDisplay: getComputedStyle(hintTouch).display, hintDeskDisplay: getComputedStyle(hintDesk).display,
      isTouch: document.getElementById('app').classList.contains('is-touch'),
      start: rect('#btn-start'),
      canvas: rect('#game'),
      fpsHint: document.querySelector('.lb-mini') ? getComputedStyle(document.querySelector('.lb-mini')).display : null,
    };
  });
  ok(menu.inner[0] === 390 && menu.inner[1] === 844, 'mobile viewport matches 390×844');
  ok(menu.scroll[0] <= 390, 'mobile menu has no horizontal overflow', menu.scroll);
  ok(menu.isTouch && menu.hintTouchDisplay !== 'none' && menu.hintDeskDisplay === 'none', 'mobile menu shows the touch hint instead of WASD');
  for (const key of ['brand', 'title', 'modes', 'actions', 'record', 'hint', 'start']) {
    const r = menu[key];
    ok(r && r.x >= -1 && r.right <= 391 && r.bottom <= 844 && r.y >= 0, `mobile menu ${key} stays inside the viewport`, r);
  }
  ok(menu.start.h >= 46 && menu.start.w >= 220, 'mobile start CTA is large enough for a thumb', menu.start);
  await page.screenshot({ path: path.join(OUT, 'menu-mobile.png') });

  await page.tap('#btn-start');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(850);
  const hud = await page.evaluate(() => {
    const rect = (sel) => { const el = document.querySelector(sel); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom }; };
    const q = (s) => document.querySelector(s);
    return {
      score: rect('.score-card'), growth: rect('.growth-card'), timer: rect('.timer-wrap'), actions: rect('.top-actions'), lb: rect('.leaderboard'),
      lbRowsDisplay: getComputedStyle(q('.lb-rows')).display, lbMiniDisplay: getComputedStyle(q('.lb-mini')).display,
      hudHintDisplay: getComputedStyle(q('.hud-hint')).display,
      scroll: [document.documentElement.scrollWidth, window.innerWidth],
      timerText: q('#hud-timer').textContent, levelText: q('#hud-level').textContent,
      powerups: rect('#powerups'),
      toast: rect('#toast'),
      toastVisible: !q('#toast').classList.contains('is-hidden'),
      startVisible: !q('#screen-menu').classList.contains('is-hidden'),
    };
  });
  ok(!hud.startVisible && hud.lbMiniDisplay !== 'none' && hud.lbRowsDisplay === 'none' && hud.hudHintDisplay === 'none', 'mobile HUD uses compact rank pill and hides desktop hints', { lbMini: hud.lbMiniDisplay, lbRows: hud.lbRowsDisplay });
  ok(hud.scroll[0] <= 390, 'mobile gameplay has no horizontal overflow', hud.scroll);
  for (const key of ['score', 'growth', 'timer', 'actions', 'lb']) {
    const r = hud[key];
    ok(r && r.x >= 0 && r.right <= 390.5 && r.y >= 0 && r.bottom <= 844, `mobile HUD ${key} fits the viewport`, r);
  }
  ok(hud.score.right <= hud.timer.x + 0.5 && hud.timer.right <= hud.lb.x + 0.5, 'score, timer and rank columns do not overlap in portrait', { score: hud.score.right, timer: [hud.timer.x, hud.timer.right], lb: hud.lb.x });
  ok(hud.growth.bottom < 170 && hud.timer.bottom < 150, 'top HUD stays compact above the playfield', { growthBottom: hud.growth.bottom, timerBottom: hud.timer.bottom });
  // Portrait toast must sit below the stacked score + growth cards so it never hides "下一阶".
  const toastOverlap = hud.toastVisible && hud.toast.y < hud.growth.bottom && hud.toast.x < hud.growth.right && hud.toast.right > hud.growth.x;
  ok(hud.toastVisible && !toastOverlap && hud.toast.bottom <= 220, 'portrait opening toast clears the growth card instead of covering 下一阶', { toast: hud.toast, growth: hud.growth, timer: hud.timer });
  await page.screenshot({ path: path.join(OUT, 'play-mobile.png') });

  // real touch drag through CDP
  const cdp = await context.newCDPSession(page);
  async function touchDrag(start, end, holdMs = 360) {
    await page.evaluate(() => {
      // Use a car-sized hole so passing traffic cannot bump the hole mid-drag;
      // this check only verifies the touch → screen-axis steering mapping.
      window.__game.debug.setPlayer(0, 0, 2.2);
      window.__game.debug.setHole('player', { vx: 0, vz: 0 });
    });
    await page.waitForTimeout(110);
    const b = await page.evaluate(() => { const p = window.__game.sim.state.holes.find((h) => h.isHuman); return { x: p.x, z: p.z }; });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: start.x, y: start.y, id: 11 }] });
    for (let i = 1; i <= 5; i++) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: start.x + ((end.x - start.x) * i) / 5, y: start.y + ((end.y - start.y) * i) / 5, id: 11 }] });
      await page.waitForTimeout(24);
    }
    const joy = await page.evaluate(() => {
      const el = document.getElementById('joystick');
      const base = document.getElementById('joy-base').getBoundingClientRect();
      const knob = document.getElementById('joy-knob').getBoundingClientRect();
      return { visible: !el.classList.contains('is-hidden'), bx: base.x + base.width / 2, by: base.y + base.height / 2, kx: knob.x + knob.width / 2, ky: knob.y + knob.height / 2 };
    });
    await page.waitForTimeout(holdMs);
    const a = await page.evaluate(() => { const p = window.__game.sim.state.holes.find((h) => h.isHuman); return { x: p.x, z: p.z }; });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    return { dx: a.x - b.x, dz: a.z - b.z, joy };
  }
  const td = await touchDrag({ x: 195, y: 470 }, { x: 262, y: 470 });
  ok(td.joy.visible && Math.abs(td.joy.bx - 195) < 1.5 && Math.abs(td.joy.by - 470) < 1.5, 'touch drag spawns a virtual joystick at the finger origin', { joy: td.joy, dx: td.dx, dz: td.dz });
  ok(td.joy.kx - td.joy.bx > 18, 'joystick knob follows the finger displacement', { knobDx: td.joy.kx - td.joy.bx });
  ok(td.dx > 1.6 && td.dz < -1.2, 'touch drag right steers the hole screen-right', { dx: +td.dx.toFixed(2), dz: +td.dz.toFixed(2) });
  await page.waitForTimeout(360);
  const afterTouch = await page.evaluate(() => {
    const p = window.__game.sim.state.holes.find((h) => h.isHuman);
    return { speed: Math.hypot(p.vx, p.vz), joyHidden: document.getElementById('joystick').classList.contains('is-hidden') };
  });
  ok(afterTouch.speed < 0.45 && afterTouch.joyHidden, 'lifting the finger stops the hole and hides the joystick', afterTouch);
  const tdUp = await touchDrag({ x: 195, y: 500 }, { x: 195, y: 430 });
  ok(tdUp.dx < -1.2 && tdUp.dz < -1.5, 'touch drag up steers up-screen', { dx: +tdUp.dx.toFixed(2), dz: +tdUp.dz.toFixed(2) });
  await page.waitForTimeout(330);

  // mobile pause overlay
  await page.tap('#btn-pause');
  await waitFor(page, () => window.__game.appPhase === 'paused');
  await page.waitForTimeout(250);
  const pauseM = await page.evaluate(() => {
    const r = document.getElementById('result-panel');
    const p = document.querySelector('.pause-panel').getBoundingClientRect();
    return { x: p.x, y: p.y, w: p.width, h: p.height, right: p.right, bottom: p.bottom };
  });
  ok(pauseM.x >= 0 && pauseM.right <= 390 && pauseM.y >= 0 && pauseM.bottom <= 844, 'mobile pause panel fits the viewport', pauseM);
  await page.screenshot({ path: path.join(OUT, 'pause-mobile.png') });
  await page.tap('#btn-resume');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(320);

  // mobile race result
  await page.evaluate(() => {
    const g = window.__game;
    g.debug.setHole('player', { score: 1880, r: 3.2 });
    g.debug.setHole('ai_pink', { score: 640 });
    g.debug.setHole('ai_mint', { score: 420 });
    g.debug.setHole('ai_grape', { score: 200 });
    g.debug.setTimeLeft(0.85);
  });
  await waitFor(page, () => window.__game.appPhase === 'result', null, 5000);
  await page.waitForTimeout(520);
  const resultM = await page.evaluate(() => {
    const panel = document.getElementById('result-panel');
    const r = panel.getBoundingClientRect();
    const buttons = [...document.querySelectorAll('#screen-result .btn')].map((b) => { const q = b.getBoundingClientRect(); return { x: q.x, y: q.y, right: q.right, bottom: q.bottom, h: q.height }; });
    return {
      x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom,
      scrollH: panel.scrollHeight, clientH: panel.clientHeight,
      buttons, title: document.getElementById('result-title').textContent, eyebrow: document.getElementById('result-eyebrow').textContent,
      score: document.getElementById('result-score').textContent, best: document.getElementById('result-best').textContent, actualScore: window.__game.sim.state.result.playerScore,
      rows: document.querySelectorAll('#result-ranking .res-row').length,
    };
  });
  ok(resultM.x >= 0 && resultM.right <= 390 && resultM.y >= 0 && resultM.bottom <= 844, 'mobile result panel fits fully on screen', resultM);
  ok(resultM.buttons.length === 2 && resultM.buttons.every((b) => b.x >= 0 && b.right <= 390 && b.bottom <= resultM.bottom && b.h >= 40), 'both mobile result buttons are inside the panel and touch-sized', resultM.buttons);
  ok(resultM.score === fmt(resultM.actualScore) && resultM.best === fmt(resultM.actualScore) && resultM.rows === 4 && (resultM.title === '全城第一！' || /第 \d 名/.test(resultM.title)), 'mobile result shows score, best and ranking', { title: resultM.title, score: resultM.score, best: resultM.best });
  await page.screenshot({ path: path.join(OUT, 'result-mobile.png') });
  await page.tap('#btn-again');
  await waitFor(page, () => window.__game.appPhase === 'playing');

  // mobile landmark pointers
  await page.tap('#btn-pause');
  await waitFor(page, () => window.__game.appPhase === 'paused');
  await page.tap('#btn-pause-home');
  await waitFor(page, () => window.__game.appPhase === 'menu');
  await page.tap('[data-mode="landmark"]');
  await page.waitForTimeout(150);
  await page.tap('#btn-start');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(1700);
  const lmM = await page.evaluate(() => {
    const ptrs = [...document.querySelectorAll('.lm-pointer')].map((el) => {
      const r = el.getBoundingClientRect();
      return { lm: el.dataset.lm, x: r.x, y: r.y, right: r.right, bottom: r.bottom, num: el.querySelector('.lm-num')?.textContent, dist: el.querySelector('.lm-dist')?.textContent };
    });
    const obj = document.getElementById('hud-objective').getBoundingClientRect();
    return { ptrs, vw: window.innerWidth, vh: window.innerHeight, obj: { x: obj.x, y: obj.y, right: obj.right, bottom: obj.bottom }, timer: document.getElementById('hud-timer').textContent };
  });
  ok(lmM.ptrs.length >= 1 && lmM.ptrs.length <= 3, 'mobile landmark mode shows edge pointers', lmM.ptrs);
  ok(lmM.ptrs.every((p) => p.x >= 0 && p.right <= 390.5 && p.y >= 150 && p.bottom <= 844 && /^[1-3]$/.test(p.num) && /^\d+m$/.test(p.dist)), 'mobile landmark pointers are on-screen below the top HUD', lmM.ptrs);
  await page.screenshot({ path: path.join(OUT, 'landmark-mobile.png') });
  ok(errors.length === 0, 'mobile session has no console errors or page exceptions', errors.slice(0, 8));
  await context.close();
}

// ===========================================================================
// Short landscape phone: compact menu + HUD sanity
// ===========================================================================
async function landscapeFlow() {
  console.log('\n[landscape 844×390] compact layout');
  const context = await browser.newContext({ viewport: { width: 844, height: 390 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.goto(URL, { waitUntil: 'networkidle' });
  await waitFor(page, () => window.__game?.appPhase === 'menu');
  await page.waitForTimeout(800);
  const menu = await page.evaluate(() => {
    const content = document.querySelector('.menu-content').getBoundingClientRect();
    const items = {}; const add = (name, sel) => { const r = document.querySelector(sel).getBoundingClientRect(); items[name] = { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom }; };
    add('brand', '.menu-brand'); add('title', '.title'); add('modes', '.mode-switch'); add('actions', '.menu-actions'); add('record', '.menu-record'); add('hint', '.menu-hint');
    return {
      content: { x: content.x, y: content.y, right: content.right, bottom: content.bottom },
      items, vw: window.innerWidth, vh: window.innerHeight, scrollW: document.documentElement.scrollWidth,
      isTouch: document.getElementById('app').classList.contains('is-touch'),
      hintTouchDisplay: getComputedStyle(document.querySelector('.hint-touch')).display,
      hintDeskDisplay: getComputedStyle(document.querySelector('.hint-desktop')).display,
    };
  });
  ok(menu.scrollW <= 844, 'landscape menu has no horizontal overflow');
  ok(menu.isTouch && menu.hintTouchDisplay !== 'none' && menu.hintDeskDisplay === 'none', 'landscape touch devices see the drag hint instead of irrelevant WASD keys', { touch: menu.isTouch, touchHint: menu.hintTouchDisplay, deskHint: menu.hintDeskDisplay });
  for (const key of ['brand', 'title', 'modes', 'actions', 'record', 'hint']) {
    const r = menu.items[key];
    ok(r.x >= 0 && r.right <= 844 && r.y >= 0 && r.bottom <= 390, `landscape menu ${key} fits the short viewport`, r);
  }
  await page.screenshot({ path: path.join(OUT, 'menu-landscape.png') });
  await page.tap('#btn-start');
  await waitFor(page, () => window.__game.appPhase === 'playing');
  await page.waitForTimeout(900);
  const hud = await page.evaluate(() => {
    const rect = (sel) => { const el = document.querySelector(sel); const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom }; };
    return { score: rect('.score-card'), growth: rect('.growth-card'), timer: rect('.timer-wrap'), actions: rect('.top-actions'), lb: rect('.leaderboard'), powerups: rect('#powerups'), vw: window.innerWidth, vh: window.innerHeight };
  });
  ok(hud.score.right < hud.timer.x && hud.timer.right < hud.actions.x && hud.score.bottom <= 390 && hud.timer.bottom <= 390, 'landscape HUD top row fits without overlaps', hud);
  const hudHintLandscape = await page.evaluate(() => getComputedStyle(document.querySelector('.hud-hint')).display);
  ok(hudHintLandscape === 'none', 'touch landscape hides the desktop control hint', hudHintLandscape);
  await page.screenshot({ path: path.join(OUT, 'play-landscape.png') });
  ok(errors.length === 0, 'landscape session has no page exceptions', errors);
  await context.close();
}
