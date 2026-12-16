// Multi-seed balance & endgame comparison harness (SCRIPTED STRATEGIES — NOT HUMAN PLAY).
//
// Runs three deterministic scripted play styles on the same fixed seed list:
//   nearest  — every 0.4 s picks the closest edible target
//   value    — every 0.4 s picks the best (score + size*20) / (distance + 6) target
//   local8   — every 0.8 s only considers edible targets inside a local vision radius and steers in 8 directions
// All three share the same survival reflex (flee clearly bigger holes) and the same
// stuck-recovery rule. In landmark mode all three get the HUD landmark pointer knowledge.
//
// Usage: npm run balance            (env: URL=..., SEEDS=12, OUT_DIR=tests)
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const URL = process.env.URL || 'http://127.0.0.1:5173/?quality=high';
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SEED_COUNT = Math.max(1, Number(process.env.SEEDS || 12));
const OUT_DIR = process.env.OUT_DIR || 'tests';
const STRATEGIES = ['nearest', 'value', 'local8'];
const MODES = ['race', 'landmark'];

// Fixed, upfront seed list (no cherry-picking after seeing results).
const SEEDS = Array.from({ length: SEED_COUNT }, (_, i) => ((0x51a7c0de + Math.imul(i + 1, 0x9e3779b1)) >>> 0));

function runRoundInPage(args) {
  const { mode, mapSeed, strategy } = args;
  const g = window.__game;
  const sim = g.sim;
  const DT = 1 / 60;
  sim.reset(mode, 'playing', { mapSeed: mapSeed >>> 0, rngSeed: (Math.imul(mapSeed ^ (mode === 'race' ? 0x1234 : 0xabcd), 0x85ebca6b) >>> 0) || 0x1a2b3c4d });
  const L = sim.layout;
  const defs = L.entityMap;
  const ids = L.entityIds;
  const BLD = new Set(['house', 'building', 'tall']);

  let targetId = null;
  let nextThink = 0;
  let dirX = 0;
  let dirZ = 0;
  let stuck = 0;
  let avoidUntil = 0;
  let avoidX = 0;
  let avoidZ = 0;
  let avoidSign = 1;
  // Simple human-like path sense: if a target barely got closer during a think window,
  // treat it as hidden behind a building/blocked, swing sideways and try other food for a bit.
  let lastTarget = null;
  let lastThinkX = 0;
  let lastThinkZ = 0;
  let blockedId = null;
  let blockedUntil = 0;

  const log = {
    eats: {},
    aiEats: {},
    aiHoleEats: 0,
    playerHoleEats: 0,
    aiKillsPlayer: 0,
    aiRespawns: 0,
    houseAt: null,
    buildingAt: null,
    levelTimes: { 1: null, 2: null, 3: null, 4: null },
    maxLevel: 0,
    deaths: [],
    recoveries: [],
    chainDeaths: 0,
    lastRespawnAt: null,
    waitingRecovery: false,
    pickupsBy: {},
    playerPickups: 0,
    aiPickups: 0,
    late: {
      playerBuildingEats: 0,
      playerCargoEats: 0,
      playerDropEats: 0,
      aiBuildingEats: 0,
      aiCargoEats: 0,
      aiDropEats: 0,
      aiCargoByHole: {},
      aiDropByHole: {},
    },
    playerParkedEats: 0,
    playerMovingCarEats: 0,
    playerTruckEat: 0,
    playerPedEats: 0,
    playerGoldEats: 0,
    aiGoldEats: 0,
    zeroInputTicks: 0,
  };

  let at90 = null;
  let ended = false;
  let steps = 0;
  const trace = args.trace ? [] : null;
  let nextTraceAt = 0;

  const countActive = () => {
    const p = sim.state.holes.find((h) => h.isHuman);
    let active = 0;
    let edible = 0;
    for (const id of ids) {
      const d = defs[id];
      if (!BLD.has(d.kind)) continue;
      if (!sim.state.entities[id].active) continue;
      active += 1;
      if (d.size <= p.r * 1.0) edible += 1;
    }
    return { active, edible };
  };

  const quantize8 = (dx, dz) => {
    const l = Math.hypot(dx, dz);
    if (l < 1e-5) return [0, 0];
    const a = Math.atan2(dz / l, dx / l);
    const q = Math.round(a / (Math.PI / 4)) * (Math.PI / 4);
    return [Math.cos(q), Math.sin(q)];
  };

  const chooseTarget = (p, now, s, skipBlocked) => {
    if (mode === 'landmark') {
      // Landmarks are the win condition; use the in-game pointer information once edible.
      let best = null;
      let bd = Infinity;
      for (const id of L.landmarkIds) {
        const d = defs[id];
        const st = s.entities[id];
        if (!st.active || d.size > p.r * 1.0) continue;
        if (skipBlocked && id === blockedId && now < blockedUntil) continue;
        const dist = Math.hypot(st.x - p.x, st.z - p.z);
        if (dist < bd) { bd = dist; best = id; }
      }
      if (best) return best;
    }
    const vision = 20 + p.r * 1.6;
    let bestId = null;
    let bestVal = -Infinity;
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const d = defs[id];
      if (d.kind === 'landmark' && mode === 'landmark') continue;
      if (d.size > p.r * 1.0) continue;
      const st = s.entities[id];
      if (!st.active) continue;
      if (skipBlocked && id === blockedId && now < blockedUntil) continue;
      const dist = Math.hypot(st.x - p.x, st.z - p.z);
      if (strategy === 'nearest') {
        const val = -dist + d.score * 0.0001;
        if (val > bestVal) { bestVal = val; bestId = id; }
      } else if (strategy === 'value') {
        const val = (d.score + d.size * 20) / (dist + 6);
        if (val > bestVal) { bestVal = val; bestId = id; }
      } else {
        if (dist > vision) continue;
        const val = (d.score + d.size * 20) / (dist + 6);
        if (val > bestVal) { bestVal = val; bestId = id; }
      }
    }
    return bestId;
  };

  for (let step = 0; step < 8000 && !ended; step++) {
    steps = step;
    const s = sim.state;
    const p = s.holes.find((h) => h.isHuman);
    const now = s.now;

    // ---- think cadence --------------------------------------------------
    const thinkEvery = strategy === 'local8' ? 0.8 : 0.4;
    if (now >= nextThink) {
      const prevThinkX = lastThinkX;
      const prevThinkZ = lastThinkZ;
      nextThink = now + thinkEvery;
      // 1. Did we actually make progress toward the previous target?
      let justBlocked = false;
      if (lastTarget && p.alive) {
        const st0 = s.entities[lastTarget];
        const d0 = defs[lastTarget];
        if (st0 && st0.active && d0.size <= p.r * 1.0) {
          const before = Math.hypot(prevThinkX - st0.x, prevThinkZ - st0.z);
          const after = Math.hypot(p.x - st0.x, p.z - st0.z);
          if (before - after < thinkEvery * 1.6) {
            blockedId = lastTarget;
            blockedUntil = now + 2.2;
            justBlocked = true;
          }
        }
      }
      // 2. Pick a target, skipping recently blocked ones if possible.
      let next = p.alive ? chooseTarget(p, now, s, true) : null;
      if (!next && p.alive) next = chooseTarget(p, now, s, false);
      targetId = next;
      lastTarget = next;
      lastThinkX = p.x;
      lastThinkZ = p.z;
      if (justBlocked) {
        // Swing sideways from the direction we were pushing in, then retry another target.
        const l0 = Math.hypot(dirX, dirZ);
        if (l0 > 1e-3) {
          avoidSign = -avoidSign;
          const a = avoidSign * 1.3;
          const c = Math.cos(a);
          const sn = Math.sin(a);
          avoidX = (dirX / l0) * c - (dirZ / l0) * sn;
          avoidZ = (dirX / l0) * sn + (dirZ / l0) * c;
          avoidUntil = now + 0.55;
        }
      }
      // 3. Direction toward the chosen target.
      let dx = 0;
      let dz = 0;
      if (targetId) {
        const st = s.entities[targetId];
        dx = st.x - p.x;
        dz = st.z - p.z;
      } else if (mode === 'landmark' && p.alive) {
        // No local edible target: head toward the nearest remaining landmark (HUD pointer knowledge).
        let bd = Infinity;
        for (const id of L.landmarkIds) {
          const st = s.entities[id];
          if (!st.active) continue;
          const d = Math.hypot(st.x - p.x, st.z - p.z);
          if (d < bd) { bd = d; dx = st.x - p.x; dz = st.z - p.z; }
        }
      }
      const l = Math.hypot(dx, dz) || 1;
      dx /= l;
      dz /= l;
      if (strategy === 'local8' && (dx !== 0 || dz !== 0)) {
        [dx, dz] = quantize8(dx, dz);
      }
      dirX = dx;
      dirZ = dz;
    }

    // If the current target vanished, drop direction until the next think tick.
    if (targetId) {
      const st = s.entities[targetId];
      const d = defs[targetId];
      if (!st || !st.active || d.size > p.r * 1.0) {
        dirX = 0; dirZ = 0; targetId = null;
      }
    }

    // ---- command: stuck recovery + threat reflex ------------------------
    let mx = dirX;
    let mz = dirZ;
    if (now < avoidUntil) {
      mx = avoidX; mz = avoidZ;
    } else if (p.alive) {
      // Shared survival reflex: back away from clearly bigger holes nearby.
      if (now >= p.shieldUntil) {
        let threat = null;
        let td = Infinity;
        for (const o of s.holes) {
          if (o === p || !o.alive || o.shieldUntil > now) continue;
          if (o.r < p.r * 1.12) continue;
          const d = Math.hypot(o.x - p.x, o.z - p.z);
          const trigger = 8.0 + o.r * 1.8;
          if (d < trigger && d < td) { threat = o; td = d; }
        }
        if (threat) {
          let fx = p.x - threat.x;
          let fz = p.z - threat.z;
          const fl = Math.hypot(fx, fz) || 1;
          fx /= fl; fz /= fl;
          if (strategy === 'local8') [fx, fz] = quantize8(fx, fz);
          mx = fx; mz = fz;
        }
      }
    }
    if (mx === 0 && mz === 0) log.zeroInputTicks += 1;
    if (trace && s.now >= nextTraceAt) {
      nextTraceAt += 1;
      trace.push(`${s.now.toFixed(1)} p(${p.x.toFixed(1)},${p.z.toFixed(1)}) r${p.r.toFixed(2)} sc${Math.round(p.score)} tgt=${targetId ?? '-'} dir(${mx.toFixed(1)},${mz.toFixed(1)}) avoid=${now < avoidUntil ? 'Y' : 'n'} blk=${blockedId ?? '-'} alive=${p.alive}`);
    }

    const events = sim.step(DT, { player: { seq: step + 1, moveX: mx, moveZ: mz } });
    const nowT = sim.state.now;

    // ---- stuck recovery (same for all strategies) -----------------------
    const p2 = sim.state.holes.find((h) => h.isHuman);
    if (p2.alive && (mx !== 0 || mz !== 0)) {
      if (Math.hypot(p2.vx, p2.vz) < 1.2) {
        stuck += DT;
        if (stuck > 0.35) {
          stuck = 0;
          avoidSign = -avoidSign;
          let ax = mx * avoidSign * 0.25 - mz * avoidSign;
          let az = mz * avoidSign * 0.25 + mx * avoidSign;
          const al = Math.hypot(ax, az) || 1;
          ax /= al; az /= al;
          if (strategy === 'local8') [ax, az] = quantize8(ax, az);
          avoidX = ax; avoidZ = az;
          avoidUntil = nowT + 0.7;
          targetId = null;
          nextThink = nowT + 0.05;
        }
      } else stuck = Math.max(0, stuck - DT * 1.5);
    } else stuck = 0;

    // ---- t=90 snapshot (race final 30s starts here) ---------------------
    if (mode === 'race' && !at90 && nowT >= 90) {
      const ranked = [...sim.state.holes].sort((a, b) => b.score - a.score || b.r - a.r);
      const cnt = countActive();
      at90 = {
        t: +nowT.toFixed(2),
        playerRank: ranked.findIndex((h) => h.isHuman) + 1,
        playerScore: Math.round(p2.score),
        topAIScore: Math.round(Math.max(...sim.state.holes.filter((h) => !h.isHuman).map((h) => h.score))),
        activeBuildings: cnt.active,
        edibleBuildings: cnt.edible,
        playerR: +p2.r.toFixed(2),
        scores: sim.state.holes.map((h) => ({ id: h.id, score: Math.round(h.score), r: +h.r.toFixed(2) })),
      };
    }

    for (const ev of events) {
      if (ev.type === 'eat') {
        if (ev.holeId === 'player') {
          log.eats[ev.kind] = (log.eats[ev.kind] || 0) + 1;
          if (log.waitingRecovery) {
            log.recoveries.push(+(nowT - (log.lastRespawnAt ?? nowT)).toFixed(2));
            log.waitingRecovery = false;
          }
          if (ev.kind === 'ped') log.playerPedEats += 1;
          else if (ev.kind === 'gold') log.playerGoldEats += 1;
          else if (ev.kind === 'car') {
            if (ev.entityId.startsWith('parked_')) log.playerParkedEats += 1;
            else if (ev.entityId === 'truck_01') log.playerTruckEat += 1;
            else log.playerMovingCarEats += 1;
          }
          if (BLD.has(ev.kind)) {
            if (ev.kind === 'house' && log.houseAt === null) log.houseAt = +nowT.toFixed(2);
            if ((ev.kind === 'building' || ev.kind === 'tall') && log.buildingAt === null) log.buildingAt = +nowT.toFixed(2);
            if (nowT >= 90) log.late.playerBuildingEats += 1;
          }
          if (nowT >= 90 && ev.kind === 'cargo') log.late.playerCargoEats += 1;
          if (nowT >= 90 && ev.kind === 'drop') log.late.playerDropEats += 1;
        } else {
          log.aiEats[ev.kind] = (log.aiEats[ev.kind] || 0) + 1;
          if (ev.kind === 'gold') log.aiGoldEats += 1;
          if (nowT >= 90 && BLD.has(ev.kind)) log.late.aiBuildingEats += 1;
          if (nowT >= 90 && ev.kind === 'cargo') {
            log.late.aiCargoEats += 1;
            log.late.aiCargoByHole[ev.holeId] = (log.late.aiCargoByHole[ev.holeId] || 0) + 1;
          }
          if (nowT >= 90 && ev.kind === 'drop') {
            log.late.aiDropEats += 1;
            log.late.aiDropByHole[ev.holeId] = (log.late.aiDropByHole[ev.holeId] || 0) + 1;
          }
        }
      } else if (ev.type === 'holeEat') {
        if (ev.eaterId === 'player') log.playerHoleEats += 1;
        else {
          log.aiHoleEats += 1;
          if (ev.victimId === 'player') log.aiKillsPlayer += 1;
        }
      } else if (ev.type === 'levelUp') {
        if (ev.holeId === 'player') {
          log.levelTimes[ev.level] = +nowT.toFixed(2);
          log.maxLevel = Math.max(log.maxLevel, ev.level);
        }
      } else if (ev.type === 'playerDeath') {
        log.deaths.push(+nowT.toFixed(2));
        if (log.lastRespawnAt !== null && nowT - log.lastRespawnAt <= 6) log.chainDeaths += 1;
        log.waitingRecovery = false;
      } else if (ev.type === 'playerRespawn') {
        log.lastRespawnAt = +nowT.toFixed(2);
        log.waitingRecovery = true;
      } else if (ev.type === 'pickup') {
        log.pickupsBy[ev.holeId] = (log.pickupsBy[ev.holeId] || 0) + 1;
        if (ev.holeId === 'player') log.playerPickups += 1;
        else log.aiPickups += 1;
      } else if (ev.type === 'roundEnd') {
        ended = true;
      }
    }
  }

  const s = sim.state;
  const p = s.holes.find((h) => h.isHuman);
  const holes = s.holes.map((h) => ({ id: h.id, r: +h.r.toFixed(2), score: Math.round(h.score), eaten: h.eaten }));
  const aiSorted = holes.filter((h) => h.id !== 'player').sort((a, b) => b.score - a.score);
  const topAI = aiSorted[0];
  const finite = s.holes.every((h) => [h.x, h.z, h.r, h.score, h.vx, h.vz].every(Number.isFinite))
    && Object.values(s.entities).every((e) => Number.isFinite(e.x) && Number.isFinite(e.z));
  const finalRank = s.result ? s.result.playerRank : 0;

  let late30 = null;
  if (mode === 'race' && at90) {
    let status;
    if (at90.activeBuildings === 0) status = 'cleared_before_90';
    else if (at90.edibleBuildings === 0) status = 'no_edible_at_90';
    else if (log.late.playerBuildingEats > 0) status = 'ate_in_last30';
    else status = 'edible_but_not_eaten';
    late30 = {
      ...at90,
      status,
      rankDelta: at90.playerRank - finalRank, // >0 means gained places in the last 30s
      rankChanged: at90.playerRank !== finalRank,
      playerBuildingEats: log.late.playerBuildingEats,
      playerCargoEats: log.late.playerCargoEats,
      playerDropEats: log.late.playerDropEats,
      aiBuildingEats: log.late.aiBuildingEats,
      aiCargoEats: log.late.aiCargoEats,
      aiDropEats: log.late.aiDropEats,
      aiCargoByHole: log.late.aiCargoByHole,
      aiDropByHole: log.late.aiDropByHole,
      playerLateScore: Math.round(p.score - at90.playerScore),
      topAILateScore: Math.round(topAI.score - at90.topAIScore),
      marginAt90: Math.round(at90.playerScore - at90.topAIScore),
    };
  }

  return {
    mode, strategy, seed: L.mapSeed, rngSeed: s.rngState >>> 0, mapVersion: s.mapVersion,
    ended, elapsed: +s.now.toFixed(2),
    result: s.result ? { outcome: s.result.outcome, reason: s.result.reason, rank: s.result.playerRank, elapsed: +s.result.elapsed.toFixed(2) } : null,
    won: s.result ? s.result.outcome === 'win' : false,
    finalRank,
    playerScore: Math.round(p.score),
    topAIScore: topAI.score,
    topAIId: topAI.id,
    margin: Math.round(p.score - topAI.score),
    playerR: +p.r.toFixed(2),
    holes,
    houseAt: log.houseAt,
    buildingAt: log.buildingAt,
    levelTimes: log.levelTimes,
    maxLevel: log.maxLevel,
    deaths: log.deaths.length,
    deathTimes: log.deaths,
    chainDeaths: log.chainDeaths,
    recoveries: log.recoveries,
    avgRecovery: log.recoveries.length ? +(log.recoveries.reduce((a, b) => a + b, 0) / log.recoveries.length).toFixed(2) : null,
    pickupsBy: log.pickupsBy,
    playerPickups: log.playerPickups,
    aiPickups: log.aiPickups,
    eats: log.eats,
    aiEats: log.aiEats,
    aiHoleEats: log.aiHoleEats,
    playerHoleEats: log.playerHoleEats,
    aiKillsPlayer: log.aiKillsPlayer,
    playerParkedEats: log.playerParkedEats,
    playerMovingCarEats: log.playerMovingCarEats,
    playerTruckEat: log.playerTruckEat,
    playerPedEats: log.playerPedEats,
    playerGoldEats: log.playerGoldEats,
    aiGoldEats: log.aiGoldEats,
    late30,
    latePickupBusy: log.zeroInputTicks,
    finite,
    steps,
    trace,
  };
}

const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--ignore-gpu-blocklist', '--enable-webgl', '--enable-unsafe-swiftshader', '--disable-gpu-sandbox', '--mute-audio'],
});

const rows = [];
try {
  const context = await browser.newContext({ viewport: { width: 1024, height: 700 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.goto(URL, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__game?.appPhase === 'menu', null, { timeout: 8000 });
  await page.waitForTimeout(300);
  const ONLY_SEED = process.env.ONLY_SEED ? Number(process.env.ONLY_SEED) : null;
  const ONLY_STRATEGY = process.env.ONLY_STRATEGY || null;
  const runModes = process.env.ONLY_MODE ? [process.env.ONLY_MODE] : MODES;
  const runStrategies = ONLY_STRATEGY ? [ONLY_STRATEGY] : STRATEGIES;
  const runSeeds = ONLY_SEED ? [ONLY_SEED] : SEEDS;
  const ONLY = Boolean(ONLY_SEED || ONLY_STRATEGY || process.env.ONLY_MODE);
  for (const mode of runModes) {
    for (const strategy of runStrategies) {
      for (const seed of runSeeds) {
        let row = null;
        for (let attempt = 0; attempt < 3 && !row; attempt++) {
          try {
            row = await page.evaluate(runRoundInPage, { mode, mapSeed: seed, strategy, trace: Boolean(process.env.TRACE) });
          } catch (err) {
            const msg = String(err);
            if (attempt === 2 || !/context was destroyed|navigat|Target closed|crash/i.test(msg)) throw err;
            // Dev-server HMR / navigation can drop the execution context: reload and retry this round.
            await page.goto(URL, { waitUntil: 'networkidle' });
            await page.waitForFunction(() => window.__game?.appPhase === 'menu', null, { timeout: 8000 });
            await page.waitForTimeout(300);
          }
        }
        if (process.env.TRACE && row.trace) { for (const ln of row.trace.slice(0, 70)) console.log('  T ' + ln); }
        rows.push(row);
        const l30 = row.late30 ? ` last30[bld:${row.late30.playerBuildingEats} cargo:${row.late30.playerCargoEats}/${row.late30.aiCargoEats} drop:${row.late30.playerDropEats}/${row.late30.aiDropEats} rank ${row.late30.playerRank}->${row.finalRank}]` : '';
        console.log(`[balance] ${mode.padEnd(8)} ${strategy.padEnd(7)} seed=${row.seed} ${row.won ? 'WIN ' : 'LOSS'} rank=${row.finalRank} score=${row.playerScore} topAI=${row.topAIScore} margin=${row.margin} Lv4@${row.levelTimes['4'] ?? '—'} house@${row.houseAt ?? '—'} deaths=${row.deaths}${l30}`);
      }
    }
  }
  if (errors.length) console.log('[balance] page errors:', errors.slice(0, 5));
  await context.close();
} catch (err) {
  console.error('BALANCE FAIL');
  console.error(err?.stack || err);
  process.exitCode = 1;
} finally {
  await browser.close();
}

const FULL_RUN = !process.env.ONLY_SEED && !process.env.ONLY_STRATEGY && !process.env.ONLY_MODE;
if (rows.length) {
  const fmt = (v) => (v === null || v === undefined ? '—' : String(v));
  const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : NaN);
  const fmtAvg = (v, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : '—');
  const md = [];
  md.push('# 多种子走法对照与尾局数据（脚本，非人类）');
  md.push('');
  md.push('> **全部数据来自脚本化走法，不是人类玩家。** 三种走法在相同种子、相同 AI 随机流、相同生存反射与卡位恢复规则下对比。');
  md.push('> 人类反应、路线规划与手速与脚本不同；本表用于检查节奏、走法差异、可胜/可败场景与尾局目标是否生效。');
  md.push('');
  md.push(`- 生成日期：${new Date().toISOString().slice(0, 10)}；地图版本 v${rows[0].mapVersion}`);
  md.push(`- 固定种子（${SEED_COUNT} 个，未挑种子）：${SEEDS.map((s) => s).join(', ')}`);
  md.push('- 走法：`nearest` 每 0.4s 选最近可吃目标；`value` 每 0.4s 按 (分数+体积×20)/(距离+6) 选目标；`local8` 每 0.8s 只选附近视野内可吃目标并以八方向转向（地标模式三种走法均可利用地标指引）');
  md.push('- 公共规则：三种走法共用同一“躲开明显更大的洞”反射、同一卡位绕行、同一玩家速度与成长/计分公式（无额外加成）；AI 也按同一拾取/连击/倍率封顶规则行动');
  md.push('');

  for (const mode of MODES) {
    const sub = rows.filter((r) => r.mode === mode);
    if (!sub.length) continue;
    md.push(`## ${mode === 'race' ? '争霸赛 race（120 秒）' : '地标挑战 landmark（110 秒，吞 3 地标）'}（脚本，非人类）`);
    md.push('');
    md.push('| # | 种子 | 走法 | 结果 | 名次 | 用时(s) | 玩家分 | 最高AI分 | 分差 | 首吞小屋(s) | 首吞楼体(s) | Lv1/Lv2/Lv3/Lv4(s) | 死亡 | 连死 | 复活后首吞(s) | 吞行人 | 吞车(停/行/车) | 吞地标 | 玩家/AI拾取 |');
    md.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
    sub.forEach((r, i) => {
      const lt = r.levelTimes;
      const res = r.result ? `${r.won ? '胜' : '负'}${r.result.reason === 'landmarks' ? '(清地标)' : r.result.reason === 'timeout' ? '(时间到)' : ''}` : '—';
      const lv = `${fmt(lt['1'])}/${fmt(lt['2'])}/${fmt(lt['3'])}/${fmt(lt['4'])}`;
      md.push(`| ${i + 1} | ${r.seed} | ${r.strategy} | ${res} | ${r.finalRank} | ${r.elapsed} | ${r.playerScore} | ${r.topAIScore} | ${r.margin > 0 ? '+' : ''}${r.margin} | ${fmt(r.houseAt)} | ${fmt(r.buildingAt)} | ${lv} | ${r.deaths} | ${r.chainDeaths} | ${fmtAvg(r.avgRecovery, 2)} | ${r.playerPedEats} | ${r.playerParkedEats}/${r.playerMovingCarEats}/${r.playerTruckEat} | ${r.eats.landmark ?? 0} | ${r.playerPickups}/${r.aiPickups} |`);
    });
    md.push('');
    md.push('### 分走法汇总（脚本）');
    md.push('');
    md.push('| 走法 | 局数 | 胜/负 | 平均名次 | 平均分 | 平均最高AI分 | 平均分差 | 首吞小屋均值(s) | 首吞楼体均值(s) | Lv4均值(s) | 总死亡 | 连死次数 | 复活后首吞均值(s) |');
    md.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|');
    for (const st of STRATEGIES) {
      const g = sub.filter((r) => r.strategy === st);
      const wins = g.filter((r) => r.won).length;
      const lv4 = g.map((r) => r.levelTimes['4']).filter((v) => v !== null);
      const rec = g.flatMap((r) => r.recoveries);
      md.push(`| ${st} | ${g.length} | ${wins}/${g.length - wins} | ${fmtAvg(avg(g.map((r) => r.finalRank)), 2)} | ${fmtAvg(avg(g.map((r) => r.playerScore)), 0)} | ${fmtAvg(avg(g.map((r) => r.topAIScore)), 0)} | ${fmtAvg(avg(g.map((r) => r.margin)), 0)} | ${fmtAvg(avg(g.map((r) => r.houseAt).filter((v) => v !== null)), 1)} | ${fmtAvg(avg(g.map((r) => r.buildingAt).filter((v) => v !== null)), 1)} | ${fmtAvg(avg(lv4), 1)} | ${g.reduce((a, r) => a + r.deaths, 0)} | ${g.reduce((a, r) => a + r.chainDeaths, 0)} | ${fmtAvg(avg(rec), 2)} |`);
    }
    md.push('');
    const losses = sub.filter((r) => !r.won);
    md.push(`- 可复现的失败场景（负局，共 ${losses.length}/${sub.length}）：${losses.length ? losses.map((r) => `${r.strategy}@seed ${r.seed}（第${r.finalRank}名，分差 ${r.margin}）`).join('；') : '本轮固定种子中没有负局'}`);
    const wins = sub.filter((r) => r.won);
    md.push(`- 可复现的获胜场景（示例）：${wins.slice(0, 4).map((r) => `${r.strategy}@seed ${r.seed}（第${r.finalRank}名，分差 ${r.margin}）`).join('；') || '无'}`);
    const pickTotals = { p: sub.reduce((a, r) => a + r.playerPickups, 0), ai: sub.reduce((a, r) => a + r.aiPickups, 0) };
    md.push(`- 拾取竞争（全部对局合计）：玩家 ${pickTotals.p} 次 / AI ${pickTotals.ai} 次；AI 也会抢双倍、冲刺、磁力与金礼盒`);
    const chainRounds = sub.filter((r) => r.chainDeaths > 0).length;
    md.push(`- 复活连续被吃（6 秒内再次被吞）：${sub.reduce((a, r) => a + r.chainDeaths, 0)} 次，涉及 ${chainRounds} 局`);
    if (mode === 'race') {
      md.push('');
      md.push('### 最后 30 秒（90–120s）建筑与公共空投（脚本）');
      md.push('');
      md.push('| 走法 | 种子 | 90s 名次→终局名次 | 名次变化 | 90s 分差 | 终局分差 | 90s 剩余建筑(可吞) | 尾段吞建筑 | 吞空投货柜 | 吞空投补给 | AI 吞货柜 | AI 吞补给 | 玩家尾段得分/AI尾段得分 | 尾段建筑状态 |');
      md.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
      const label = { cleared_before_90: '90s前已清空', no_edible_at_90: '90s无可吞建筑(未清空)', ate_in_last30: '尾段吃了建筑', edible_but_not_eaten: '90s有可吞但没去吃' };
      for (const st of STRATEGIES) {
        for (const r of sub.filter((x) => x.strategy === st)) {
          const l = r.late30;
          if (!l) continue;
          md.push(`| ${st} | ${r.seed} | ${l.playerRank}→${r.finalRank} | ${l.rankChanged ? (l.rankDelta > 0 ? `升${l.rankDelta}` : `降${-l.rankDelta}`) : '不变'} | ${l.marginAt90} | ${r.margin} | ${l.activeBuildings}(${l.edibleBuildings}) | ${l.playerBuildingEats} | ${l.playerCargoEats} | ${l.playerDropEats} | ${l.aiCargoEats} | ${l.aiDropEats} | +${l.playerLateScore}/+${l.topAILateScore} | ${label[l.status]} |`);
        }
      }
      md.push('');
      md.push('#### 尾局汇总（脚本）');
      md.push('');
      md.push('| 走法 | 90s前已清空 | 90s无可吞 | 尾段吃了建筑 | 有可吞没去吃 | 尾段名次变化局数 | 尾段吞货柜(玩家/AI) | 尾段吞补给(玩家/AI) | 90s→终局平均分差变化 |');
      md.push('|---|---|---|---|---|---|---|---|---|');
      for (const st of STRATEGIES) {
        const g = sub.filter((r) => r.strategy === st && r.late30);
        const cnt = (s) => g.filter((r) => r.late30.status === s).length;
        md.push(`| ${st} | ${cnt('cleared_before_90')} | ${cnt('no_edible_at_90')} | ${cnt('ate_in_last30')} | ${cnt('edible_but_not_eaten')} | ${g.filter((r) => r.late30.rankChanged).length} | ${g.reduce((a, r) => a + r.late30.playerCargoEats, 0)}/${g.reduce((a, r) => a + r.late30.aiCargoEats, 0)} | ${g.reduce((a, r) => a + r.late30.playerDropEats, 0)}/${g.reduce((a, r) => a + r.late30.aiDropEats, 0)} | ${fmtAvg(avg(g.map((r) => r.margin - r.late30.marginAt90)), 0)} |`);
      }
      md.push('');
      md.push('- “90s前已清空”= t=90 时地图建筑已全部被吞；“90s无可吞建筑”= 仍有建筑但玩家当前体型吃不动；“尾段吃了建筑”= 最后 30 秒至少吞了 1 栋；“有可吞没去吃”= 有可吞建筑但尾段被空投/其它目标吸引或来不及而没吃。');
      const rankFlips = sub.filter((r) => r.late30 && r.late30.rankChanged).length;
      md.push(`- 尾段名次发生变化（玩家名次）的局数：${rankFlips}/${sub.filter((r) => r.late30).length}`);
    } else {
      md.push('');
      md.push('### 地标挑战细节（脚本）');
      md.push('');
      md.push('| 走法 | 种子 | 结果 | 用时(s) | 首吞小屋(s) | 首吞楼体(s) | 穿过 Lv4 时刻(s) | 玩家分 | 最高AI分 | 吞地标数 |');
      md.push('|---|---|---|---|---|---|---|---|---|---|');
      for (const st of STRATEGIES) {
        for (const r of sub.filter((x) => x.strategy === st)) {
          md.push(`| ${st} | ${r.seed} | ${r.won ? '通关' : '失败'} | ${r.elapsed} | ${fmt(r.houseAt)} | ${fmt(r.buildingAt)} | ${fmt(r.levelTimes['4'])} | ${r.playerScore} | ${r.topAIScore} | ${r.eats.landmark ?? 0} |`);
        }
      }
      md.push('');
      md.push('- landmark 模式没有 90 秒后的空投；地标（尤其蛋糕钟楼）按地图种子落在随机甜点广场中心，AI 不会吞地标。');
    }
    md.push('');
  }

  md.push('---');
  md.push('');
  md.push('口径说明：');
  md.push('- “分差”= 玩家分 − 最高 AI 分（正数为领先）；“胜负”在争霸赛按最终名次第 1 名，在地标挑战按是否在限时内吞完 3 座地标（与结算界面一致）。');
  md.push('- “复活后首吞(s)”= 玩家重生护盾开始到下一次吞到东西的间隔均值；6 秒内再次被吞记为一次“连死”。');
  md.push('- “穿过 Lv4 时刻(s)”= 事件日志中最后一次 Lv4 升级事件（城市主宰，半径 ≥ 4.1）的时刻；若死亡降级后再次升到 Lv4 会被后一次覆盖。');
  md.push('- 以上全部为脚本运行结果，**不是人类玩家数据**。');
  md.push('');

  if (FULL_RUN) {
    const mdPath = path.join(OUT_DIR, 'balance-report.md');
    const jsonPath = path.join(OUT_DIR, 'balance-report.json');
    fs.writeFileSync(mdPath, md.join('\n'));
    fs.writeFileSync(jsonPath, JSON.stringify({ generatedAt: new Date().toISOString(), kind: 'scripted-strategies-not-human', mapVersion: rows[0].mapVersion, seeds: SEEDS, strategies: STRATEGIES, note: 'Deterministic scripted play styles; NOT human play data.', rows }, null, 2));
    console.log(`\n[balance] wrote ${mdPath} and ${jsonPath}`);
  } else {
    fs.writeFileSync(path.join(OUT_DIR, 'balance-debug.json'), JSON.stringify({ rows }, null, 2));
  }
  }
  console.log(`[balance] rows=${rows.length} wins=${rows.filter((r) => r.won).length} losses=${rows.filter((r) => !r.won).length} nonFinite=${rows.filter((r) => !r.finite).length}`);
