import '@fontsource/zcool-kuaile/index.css';
import '@fontsource/fredoka/latin-500.css';
import '@fontsource/fredoka/latin-600.css';
import '@fontsource/fredoka/latin-700.css';
import './style.css';

import { AudioEngine } from './game/audio';
import { InputController } from './game/input';
import {
  CAMERA_AZIMUTH,
  FIXED_DT,
  PICKUP_DURATION,
  ROUND_DURATION,
  comboMultiplier,
  levelForRadius,
} from './game/sim/constants';
import {
  ENTITY_DEF_MAP,
  HOLE_DEFS,
  LANDMARK_IDS,
  PICKUP_DEFS,
  PLAY_BOUNDS,
  surfaceY,
  validateLayout,
} from './game/sim/layout';
import { Simulation } from './game/sim/simulation';
import type { GameMode, HoleState, PickupType, SimEvent, SimState } from './game/sim/types';
import { GameRenderer, type RenderQuality } from './game/render/renderer';
import { preloadCanvasFonts } from './game/render/textures';
import { GameUI } from './game/ui';
import {
  applyResult,
  loadRecords,
  type Records,
} from './game/records';

type AppPhase = 'menu' | 'playing' | 'paused' | 'result';

const HOLE_NAME: Record<string, string> = Object.fromEntries(HOLE_DEFS.map((h) => [h.id, h.name]));
const PU_UNTIL = { magnet: 'magnetUntil', boost: 'boostUntil', double: 'doubleUntil' } as const;

async function boot(): Promise<void> {
  const appEl = document.getElementById('app');
  const canvas = document.getElementById('game') as HTMLCanvasElement | null;
  const fatal = document.getElementById('fatal');
  if (!appEl || !canvas) return;

  await preloadCanvasFonts();

  let renderer: GameRenderer;
  try {
    renderer = new GameRenderer(canvas);
  } catch (err) {
    console.error('WebGL init failed', err);
    document.getElementById('screen-menu')?.classList.add('is-hidden');
    fatal?.classList.remove('is-hidden');
    return;
  }

  const sim = new Simulation('race', 'ready');
  const audio = new AudioEngine();
  const input = new InputController(canvas);
  const ui = new GameUI();
  let records: Records = loadRecords();
  let selectedMode: GameMode = 'race';
  let appPhase: AppPhase = 'menu';
  let accumulator = 0;
  let lastFrame = performance.now();
  let fixedQuality: RenderQuality | null = null;
  let perfTime = 0;
  let perfFrames = 0;
  let lastBumpPopupAt = -1;
  let lastBumpSfxAt = -1;
  let startToastToken = 0;
  let popupEpoch = 0;
  let pendingScore: {
    points: number;
    mult: number;
    combo: number;
    kind: string;
    timer: number | null;
  } | null = null;

  function clearPendingPopup(): void {
    popupEpoch += 1;
    pendingScore = null;
  }

  /** Chain-eating (especially during a magnet) is summed into one readable popup. */
  function queueScorePopup(points: number, mult: number, combo: number, kind: string): void {
    if (!pendingScore) pendingScore = { points: 0, mult: 1, combo: 0, kind: '', timer: null };
    const cur = pendingScore;
    cur.points += points;
    cur.mult = Math.max(cur.mult, mult);
    cur.combo = Math.max(cur.combo, combo);
    if (kind === 'landmark') cur.kind = 'landmark';
    else if (kind === 'gold' && cur.kind !== 'landmark') cur.kind = 'gold';
    if (cur.timer !== null) window.clearTimeout(cur.timer);
    const epoch = popupEpoch;
    cur.timer = window.setTimeout(() => {
      if (epoch !== popupEpoch) return;
      const done = pendingScore;
      pendingScore = null;
      if (!done) return;
      const pos = holeAnchor(playerHole());
      if (!pos.visible) return;
      ui.popupScore(
        pos.x + (Math.random() - 0.5) * 28,
        pos.y - 6,
        done.points,
        { multiplier: done.mult, combo: done.combo, kind: done.kind || undefined },
      );
    }, 150);
  }

  // Optional quality lock (also handy for automated visual tests): ?quality=high|medium|low
  const qParam = new URLSearchParams(window.location.search).get('quality');
  if (qParam === 'high' || qParam === 'medium' || qParam === 'low') {
    fixedQuality = qParam;
  }

  const resize = (): void => {
    const w = appEl.clientWidth || window.innerWidth;
    const h = appEl.clientHeight || window.innerHeight;
    renderer.resize(w, h);
  };
  resize();
  renderer.setQuality(fixedQuality ?? 'high');
  if (fixedQuality) renderer.setQuality(fixedQuality);

  ui.setMuted(audio.isMuted());
  input.setJoystickHandler((frame) => ui.setJoystick(frame));
  renderer.loadRound(sim.state);
  ui.setMenuMode(selectedMode, records);
  ui.showMenu();
  input.setEnabled(false);

  // -------------------------------------------------------------------------
  // Screen projection helpers for DOM popups
  // -------------------------------------------------------------------------

  function playerHole(): HoleState {
    return sim.state.holes.find((h) => h.isHuman) ?? sim.state.holes[0];
  }

  function holeAnchor(hole: HoleState, extra = 0): { x: number; y: number; visible: boolean } {
    const gy = surfaceY(hole.x, hole.z);
    // Sit popups above the floating name marker so they never cover "你".
    return renderer.worldToScreen(hole.x, gy + 2.9 + Math.min(2.6, hole.r * 0.52) + extra, hole.z);
  }

  function entityAnchor(entityId: string): { x: number; y: number; visible: boolean } {
    const st = sim.state.entities[entityId];
    const def = ENTITY_DEF_MAP[entityId];
    if (!st) return { x: window.innerWidth / 2, y: window.innerHeight / 2, visible: false };
    const h = def?.h ? Math.min(4.2, def.h * 0.62) : 1.5;
    return renderer.worldToScreen(st.x, surfaceY(st.x, st.z) + h, st.z);
  }

  const CAM_RIGHT_X = Math.cos(CAMERA_AZIMUTH);
  const CAM_RIGHT_Z = -Math.sin(CAMERA_AZIMUTH);
  const CAM_FWD_X = -Math.sin(CAMERA_AZIMUTH);
  const CAM_FWD_Z = -Math.cos(CAMERA_AZIMUTH);

  /** Edge arrows that point toward remaining landmarks while they are off screen. */
  function updateLandmarkPointers(state: SimState): void {
    if (state.mode !== 'landmark' || state.phase !== 'playing') {
      ui.clearLandmarkPointers();
      return;
    }
    const p = playerHole();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const narrow = vw <= 760;
    const padX = narrow ? 40 : 60;
    const topPad = narrow ? 198 : 214;
    const bottomPad = narrow ? 128 : 140;
    const pScreen = renderer.worldToScreen(p.x, 1.0, p.z);
    const ax = Math.min(vw - padX, Math.max(padX, pScreen.x));
    const ay = Math.min(vh - bottomPad, Math.max(topPad, pScreen.y));
    const items: Array<{ index: number; x: number; y: number; angle: number; distance: number }> = [];
    for (let i = 0; i < LANDMARK_IDS.length; i++) {
      const def = ENTITY_DEF_MAP[LANDMARK_IDS[i]];
      if (!def || !state.entities[def.id]?.active) continue;
      const s = renderer.worldToScreen(def.x, def.baseY + 3.2, def.z);
      const onScreen = s.visible && s.x > 58 && s.x < vw - 58 && s.y > 158 && s.y < vh - 120;
      if (onScreen) continue;
      const dx = def.x - p.x;
      const dz = def.z - p.z;
      const dist = Math.hypot(dx, dz);
      const rightComp = dx * CAM_RIGHT_X + dz * CAM_RIGHT_Z;
      const fwdComp = dx * CAM_FWD_X + dz * CAM_FWD_Z;
      let rx = rightComp;
      let ry = -fwdComp;
      const rl = Math.hypot(rx, ry);
      if (rl < 1e-4) continue;
      rx /= rl;
      ry /= rl;
      let t = Infinity;
      if (rx > 1e-4) t = Math.min(t, (vw - padX - ax) / rx);
      else if (rx < -1e-4) t = Math.min(t, (padX - ax) / rx);
      if (ry > 1e-4) t = Math.min(t, (vh - bottomPad - ay) / ry);
      else if (ry < -1e-4) t = Math.min(t, (topPad - ay) / ry);
      if (!Number.isFinite(t) || t < 0) t = 0;
      items.push({
        index: i,
        x: ax + rx * t,
        y: ay + ry * t,
        angle: (Math.atan2(ry, rx) * 180) / Math.PI + 90,
        distance: dist,
      });
    }
    ui.updateLandmarkPointers(items);
  }

  // -------------------------------------------------------------------------
  // Game flow
  // -------------------------------------------------------------------------

  function startRound(mode: GameMode = selectedMode): void {
    if (fixedQuality === null && appPhase === 'menu') renderer.setQuality('high');
    clearPendingPopup();
    selectedMode = mode;
    audio.unlock();
    sim.reset(mode, 'playing');
    appPhase = 'playing';
    accumulator = 0;
    lastFrame = performance.now();
    perfTime = 0;
    perfFrames = 0;
    renderer.loadRound(sim.state);
    renderer.render();
    input.setEnabled(true);
    input.resetSequence();
    input.clear();
    audio.setPaused(false);
    audio.setBgmRunning(true);
    audio.start();
    ui.enterGameplay();
    ui.updateHud(sim.state, records);
    audio.uiClick();
    const token = ++startToastToken;
    window.setTimeout(() => {
      if (token === startToastToken && appPhase === 'playing') {
        ui.toast(mode === 'race' ? '争霸赛 · 120 秒' : '地标挑战 · 三座地标', 'mode', 1500);
      }
    }, 260);
  }

  function pauseGame(): void {
    if (appPhase !== 'playing') return;
    clearPendingPopup();
    appPhase = 'paused';
    input.setEnabled(false);
    ui.showPause(sim.state);
    audio.setPaused(true);
    audio.setBgmRunning(false);
    audio.uiClick();
  }

  function resumeGame(): void {
    if (appPhase !== 'paused') return;
    appPhase = 'playing';
    ui.hidePause();
    input.setEnabled(true);
    input.clear();
    audio.unlock();
    audio.setPaused(false);
    audio.setBgmRunning(true);
    audio.uiClick();
    lastFrame = performance.now();
    accumulator = 0;
  }

  function restartRound(): void {
    if (appPhase === 'menu') return;
    const mode = selectedMode;
    audio.unlock();
    startRound(mode);
  }

  function goHome(): void {
    startToastToken += 1;
    clearPendingPopup();
    audio.unlock();
    audio.uiClick();
    appPhase = 'menu';
    selectedMode = sim.state.mode;
    sim.reset(selectedMode, 'ready');
    renderer.loadRound(sim.state);
    input.setEnabled(false);
    input.setJoystickHandler((frame) => ui.setJoystick(frame));
    audio.setBgmRunning(false);
    audio.setPaused(false);
    ui.setMenuMode(selectedMode, records);
    ui.showMenu();
    accumulator = 0;
    lastFrame = performance.now();
  }

  function selectMode(mode: GameMode): void {
    if (appPhase !== 'menu') return;
    selectedMode = mode;
    audio.unlock();
    audio.uiSelect();
    ui.setMenuMode(mode, records);
  }

  function toggleMute(): void {
    audio.unlock();
    const muted = audio.toggleMuted();
    ui.setMuted(muted);
  }

  function finalizeRound(result: NonNullable<SimState['result']>): void {
    if (appPhase === 'result') return;
    clearPendingPopup();
    appPhase = 'result';
    startToastToken += 1;
    input.setEnabled(false);
    ui.hideJoystick();
    const applied = applyResult(records, result);
    records = applied.records;
    audio.setBgmRunning(false);
    audio.roundEnd(result.outcome === 'win', result.mode === 'landmark' && result.outcome === 'win');
    ui.showResult(result, applied.update);
    ui.setMenuMode(selectedMode, records);
    if (applied.update.isNewBest) {
      window.setTimeout(() => audio.record(), 950);
    }
  }

  // -------------------------------------------------------------------------
  // Event fan-out: audio + DOM feedback. Rendering reacts inside renderer.sync.
  // -------------------------------------------------------------------------

  function handleEvents(events: SimEvent[]): void {
    for (const ev of events) {
      switch (ev.type) {
        case 'eat': {
          const isPlayer = ev.holeId === 'player';
          audio.eat(ev.size, ev.kind, isPlayer, ev.combo);
          if (isPlayer) {
            queueScorePopup(ev.points, ev.multiplier, ev.combo, ev.kind);
            const cm = comboMultiplier(ev.combo);
            if (cm >= 2 && ev.combo % 2 === 0) audio.combo(cm);
          } else if (ev.kind === 'landmark') {
            ui.toast(`${HOLE_NAME[ev.holeId] ?? '对手'} 抢走了 ${ENTITY_DEF_MAP[ev.entityId]?.label ?? '地标'}`, 'pink', 1900);
            audio.goldEnd();
          }
          break;
        }
        case 'holeEat': {
          const playerAte = ev.eaterId === 'player';
          audio.holeEat(playerAte, ev.victimWasHuman);
          if (playerAte) {
            queueScorePopup(ev.points, ev.multiplier, ev.combo, '');
            ui.toast(`吞噬了 ${HOLE_NAME[ev.victimId] ?? '对手'}！`, 'pink', 1700);
            const cm = comboMultiplier(ev.combo);
            if (cm >= 2) audio.combo(cm);
          }
          break;
        }
        case 'pickup': {
          audio.pickup(ev.pickupType);
          const pos = renderer.worldToScreen(ev.x, surfaceY(ev.x, ev.z) + 1.55, ev.z);
          if (pos.visible) ui.popupPickup(pos.x, pos.y, ev.pickupType, ev.duration);
          break;
        }
        case 'levelUp': {
          audio.levelUp(ev.level);
          ui.toast(`进化 · ${ev.levelName}`, 'level', 1900);
          break;
        }
        case 'tooBig': {
          const now = performance.now();
          if (now - lastBumpSfxAt > 260) {
            lastBumpSfxAt = now;
            audio.bump();
          }
          if (now - lastBumpPopupAt > 420) {
            lastBumpPopupAt = now;
            const pos = entityAnchor(ev.entityId);
            if (pos.visible) ui.popupBump(pos.x, pos.y);
          }
          break;
        }
        case 'playerDeath': {
          clearPendingPopup();
          ui.showRespawn(ev.killerName, ev.penalty, ev.respawnAt);
          break;
        }
        case 'playerRespawn': {
          ui.hideRespawn();
          audio.respawn();
          const shieldSec = Math.max(1, Math.round(ev.shieldUntil - sim.state.now));
          ui.toast(`重生护盾 · ${shieldSec} 秒`, 'shield', 1500);
          break;
        }
        case 'holeRespawn':
          break;
        case 'goldRushStart': {
          audio.goldStart();
          ui.toast('金潮来袭 · 得分翻倍', 'gold', 2300);
          break;
        }
        case 'goldRushEnd': {
          audio.goldEnd();
          break;
        }
        case 'countdownTick': {
          audio.tickTock(ev.secondsLeft);
          break;
        }
        case 'roundEnd': {
          finalizeRound(ev.result);
          break;
        }
        case 'powerupEnd':
          break;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Input & UI wiring
  // -------------------------------------------------------------------------

  ui.bindHandlers({
    onStart: () => startRound(selectedMode),
    onSelectMode: (mode) => selectMode(mode),
    onToggleMute: () => toggleMute(),
    onPause: () => pauseGame(),
    onResume: () => resumeGame(),
    onRestart: () => restartRound(),
    onHome: () => goHome(),
  });

  window.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.code === 'KeyM') {
      if (appPhase === 'playing' || appPhase === 'paused' || appPhase === 'menu') toggleMute();
      return;
    }
    if (e.code === 'Escape' || e.code === 'KeyP') {
      if (appPhase === 'playing') {
        e.preventDefault();
        pauseGame();
      } else if (appPhase === 'paused') {
        e.preventDefault();
        resumeGame();
      }
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden && appPhase === 'playing') pauseGame();
  });
  window.addEventListener('blur', () => {
    input.clear();
    if (appPhase === 'playing') pauseGame();
  });
  window.addEventListener('resize', resize);
  window.addEventListener('orientationchange', () => window.setTimeout(resize, 120));
  if ('ResizeObserver' in window) {
    new ResizeObserver(() => resize()).observe(appEl);
  }

  // -------------------------------------------------------------------------
  // Adaptive quality (keeps low-end / software WebGL environments playable).
  // -------------------------------------------------------------------------

  function adaptQuality(dt: number): void {
    if (fixedQuality) return;
    perfTime += dt;
    perfFrames += 1;
    if (perfTime < 3.2) return;
    const fps = perfFrames / perfTime;
    perfTime = 0;
    perfFrames = 0;
    if (fps >= 22) return;
    const q = renderer.getQuality();
    if (q === 'high') renderer.setQuality('medium');
    else if (q === 'medium') renderer.setQuality('low');
  }

  // -------------------------------------------------------------------------
  // Main loop: input -> fixed-step simulation -> renderer -> DOM/audio.
  // -------------------------------------------------------------------------

  function frame(now: number): void {
    requestAnimationFrame(frame);
    const rawDt = (now - lastFrame) / 1000;
    lastFrame = now;
    const dt = Math.min(0.05, Math.max(0.001, Number.isFinite(rawDt) ? rawDt : 0.016));

    if (appPhase === 'menu') {
      accumulator += dt;
      let steps = 0;
      while (accumulator >= FIXED_DT && steps < 4) {
        sim.step(FIXED_DT, {});
        accumulator -= FIXED_DT;
        steps += 1;
      }
      if (accumulator > FIXED_DT) accumulator = 0;
      renderer.sync(sim.state, [], dt, dt);
      renderer.render();
      audio.tick();
      return;
    }

    if (appPhase === 'playing') {
      accumulator += dt;
      let steps = 0;
      const events: SimEvent[] = [];
      while (accumulator >= FIXED_DT && steps < 5) {
        const cmd = input.sample();
        events.push(...sim.step(FIXED_DT, { player: cmd }));
        accumulator -= FIXED_DT;
        steps += 1;
        if (sim.state.phase === 'ended') {
          accumulator = 0;
          break;
        }
      }
      if (steps >= 5) accumulator = Math.min(accumulator, FIXED_DT);
      renderer.sync(sim.state, events, dt, dt);
      renderer.render();
      if (events.length > 0) handleEvents(events);
      audio.tick();
      if (appPhase === 'playing') {
        updateLandmarkPointers(sim.state);
        ui.updateHud(sim.state, records);
        adaptQuality(dt);
      }
      return;
    }

    if (appPhase === 'paused') {
      renderer.sync(sim.state, [], 0, dt);
      renderer.render();
      audio.tick();
      return;
    }

    // result screen: world stays as a lively backdrop while overlays settle
    renderer.sync(sim.state, [], 0, dt);
    renderer.render();
    audio.tick();
  }

  // -------------------------------------------------------------------------
  // Debug / test hooks (not referenced by the UI)
  // -------------------------------------------------------------------------

  const debug = {
    setPlayer(x?: number, z?: number, r?: number): void {
      const p = playerHole();
      if (typeof x === 'number') p.x = Math.max(PLAY_BOUNDS.minX, Math.min(PLAY_BOUNDS.maxX, x));
      if (typeof z === 'number') p.z = Math.max(PLAY_BOUNDS.minZ, Math.min(PLAY_BOUNDS.maxZ, z));
      if (typeof r === 'number') {
        p.r = r;
        p.level = levelForRadius(r);
      }
      p.vx = 0;
      p.vz = 0;
      accumulator = 0;
    },
    setHole(id: string, patch: Partial<HoleState>): void {
      const h = sim.state.holes.find((x) => x.id === id);
      if (h) Object.assign(h, patch);
    },
    grantPickup(type: PickupType, extra = 0): void {
      const p = playerHole();
      p[PU_UNTIL[type]] = sim.state.now + PICKUP_DURATION[type] + extra;
    },
    setTimeLeft(seconds: number): void {
      sim.state.duration = sim.state.now + seconds;
      sim.state.timeLeft = seconds;
    },
    skipTo(time: number): void {
      // Fast-forward rule engine without rendering; useful for deterministic rule tests.
      const steps = Math.max(0, Math.round(time / FIXED_DT));
      for (let i = 0; i < steps; i++) sim.step(FIXED_DT, {});
    },
    getEntityDefs(): string[] {
      return [...PICKUP_DEFS.map((p) => p.id), ...Object.keys(ENTITY_DEF_MAP)];
    },
    defs(): typeof ENTITY_DEF_MAP {
      return ENTITY_DEF_MAP;
    },
    validateLayout(): string[] {
      return validateLayout();
    },
    landmarkIds: [...LANDMARK_IDS],
    roundDurations: ROUND_DURATION,
    holeNames: HOLE_NAME,
    setQuality(q: RenderQuality): void {
      fixedQuality = q;
      renderer.setQuality(q);
    },
    resetQualityLock(): void {
      fixedQuality = null;
    },
  };

  (window as unknown as { __game: unknown }).__game = {
    sim,
    renderer,
    input,
    audio,
    ui,
    debug,
    startRound,
    pauseGame,
    resumeGame,
    restartRound,
    goHome,
    selectMode,
    get appPhase(): AppPhase {
      return appPhase;
    },
    get selectedMode(): GameMode {
      return selectedMode;
    },
    get records(): Records {
      return records;
    },
  };

  // Start the loop. The menu attract scene is already loaded in "ready" mode.
  renderer.render();
  requestAnimationFrame((t) => {
    lastFrame = t;
    frame(t);
  });
}

boot().catch((err) => {
  console.error(err);
  document.getElementById('screen-menu')?.classList.add('is-hidden');
  document.getElementById('fatal')?.classList.remove('is-hidden');
});
