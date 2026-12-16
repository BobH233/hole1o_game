import '@fontsource/zcool-kuaile/index.css';
import '@fontsource/fredoka/latin-500.css';
import '@fontsource/fredoka/latin-600.css';
import '@fontsource/fredoka/latin-700.css';
import './style.css';

import { FunPollUI } from './game/funPollUI';
import { PartyGameUI } from './game/partyGameUI';
import { PenaltyUI } from './game/penaltyUI';
import { PartyMarkers } from './game/render/partyMarkers';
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
  BLOCKS,
  HOLE_DEFS,
  LANDMARK_IDS,
  PLAY_BOUNDS,
  surfaceY,
} from './game/sim/layout';
import {
  FALLBACK_MAP_SEED,
  MAPGEN_VERSION,
  buildFallbackLayout,
  generateMap,
  layoutFingerprint,
  summarizeMap,
  validateMap,
} from './game/sim/mapgen';
import { Simulation, type RoundOptions } from './game/sim/simulation';
import { withoutRebuildDefs } from './game/sim/rebuilding';
import type { EntityDef, GameMode, HoleState, MapLayout, PickupType, SimEvent, SimState } from './game/sim/types';
import { GameRenderer, type RenderQuality } from './game/render/renderer';
import { preloadCanvasFonts } from './game/render/textures';
import { GameUI } from './game/ui';
import { createNearbyProjection } from './game/nearby';
import { createMinimap } from './game/minimap';
import {
  LobbyUI,
  OnlineSession,
  parseInviteCode,
  type LobbyViewState,
  type OnlineDisplayFrame,
  type OnlinePhase,
  type OnlineResultView,
  type OnlineRoundInfo,
  type OnlineSeatInfo,
} from '../client';
import type { RoundLayout } from '../shared/protocol';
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

  // Touch-primary devices get drag hints; hybrid laptops with a fine pointer keep WASD hints.
  const touchPrimary =
    window.matchMedia('(pointer: coarse)').matches ||
    (navigator.maxTouchPoints > 0 && window.matchMedia('(hover: none)').matches);
  if (touchPrimary) appEl.classList.add('is-touch');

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
  const nearbyProjection = createNearbyProjection(renderer);
  const minimap = createMinimap();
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
  let pendingRoundOpts: RoundOptions | undefined;
  // ---- Online (friend room) integration state ------------------------------
  // The single-player Simulation below is never stepped while an online round is on screen.
  let onlineOpen = false;
  let onlineInLiveUi = false;
  let onlineUiMatchId: string | null = null;
  let onlineResultShownFor: string | null = null;
  let onlinePauseOpen = false;
  let onlineLiveUiMatchId: string | null = null;
  let onlineRenderLayout: MapLayout | null = null;
  let onlineRenderLayoutMatchId: string | null = null;
  let onlineRenderLayoutRef: RoundLayout | null = null;
  let activeSim: SimState = sim.state;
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
    else if (kind === 'gold_online') {
      if (cur.kind !== 'landmark') cur.kind = 'gold_online';
    } else if (kind === 'gold' && cur.kind !== 'landmark' && cur.kind !== 'gold_online') cur.kind = 'gold';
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

  let lastRenderWidth = -1;
  let lastRenderHeight = -1;
  let lastRenderDpr = -1;
  const resize = (): void => {
    const w = appEl.clientWidth || window.innerWidth;
    const h = appEl.clientHeight || window.innerHeight;
    const dpr = window.devicePixelRatio || 1;
    // Window resize and ResizeObserver often report the same box for one layout change.
    if (w !== lastRenderWidth || h !== lastRenderHeight || dpr !== lastRenderDpr) {
      lastRenderWidth = w;
      lastRenderHeight = h;
      lastRenderDpr = dpr;
      renderer.resize(w, h);
    }
    ui.invalidateNearbyLayout();
    minimap.invalidateLayout();
  };
  resize();
  renderer.setQuality(fixedQuality ?? 'high');
  if (fixedQuality) renderer.setQuality(fixedQuality);

  ui.setMuted(audio.isMuted());
  input.setJoystickHandler((frame) => ui.setJoystick(frame));
  renderer.setLayout(sim.layout);
  renderer.loadRound(sim.state, sim.layout);
  ui.setMenuMode(selectedMode, records);
  ui.showMenu();
  input.setEnabled(false);

  // ---- Online session + lobby UI (no socket is opened until create/join/reconnect) ----
  const online = new OnlineSession({
    onPhaseChange: (phase, result) => handleOnlinePhaseChange(phase, result),
    onRoundStart: (info) => handleOnlineRoundStart(info),
    onRoundEnd: (result) => handleOnlineRoundEnd(result),
  });
  const polls = new FunPollUI(appEl, action => online.sendPartyAction(action));
  const partyGame = new PartyGameUI(appEl, action => online.sendPartyAction(action));
  const penaltyUi = new PenaltyUI(appEl, action => online.sendPartyAction(action));
  const partyMarkers = new PartyMarkers(renderer.scene);
  let partyPaused = false;
  let lastMarkerId = '';
  let disguised = false;
  const lobby = new LobbyUI({
    controller: online,
    container: appEl,
    onUiSound: (kind) => {
      audio.unlock();
      if (kind === 'error') audio.bump();
      else if (kind === 'select') audio.uiSelect();
      else audio.uiClick();
    },
    onExit: () => {
      onlineOpen = false;
      lobby.hide();
      leaveOnlineToMenu();
    },
  });
  document.getElementById('btn-online')?.addEventListener('click', () => {
    audio.unlock();
    audio.uiClick();
    openOnlineLobby();
  });
  document.getElementById('btn-online-resume')?.addEventListener('click', () => closeOnlinePause(true));
  document.getElementById('btn-online-mute')?.addEventListener('click', () => toggleMute());
  document.getElementById('btn-online-leave')?.addEventListener('click', () => leaveOnlineMatch());
  // First paint: invite link wins over the ordinary menu; a tab-local unfinished round credential auto-restores.
  const bootInviteCode = parseInviteCode(window.location.search, window.location.hash);
  const bootRestoring = online.restore(bootInviteCode);
  if (bootInviteCode || bootRestoring) openOnlineLobby();

  // -------------------------------------------------------------------------
  // Screen projection helpers for DOM popups
  // -------------------------------------------------------------------------

  function playerHole(): HoleState {
    const st = onlineInLiveUi ? activeSim : sim.state;
    return st.holes.find((h) => h.isHuman) ?? st.holes[0];
  }

  function holeAnchor(hole: HoleState, extra = 0): { x: number; y: number; visible: boolean } {
    const gy = surfaceY(hole.x, hole.z);
    // Sit popups above the floating name marker so they never cover "你".
    return renderer.worldToScreen(hole.x, gy + 2.9 + Math.min(2.6, hole.r * 0.52) + extra, hole.z);
  }

  function entityAnchor(entityId: string): { x: number; y: number; visible: boolean } {
    const st = sim.state.entities[entityId];
    const def = sim.layout.entityMap[entityId];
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
    const padX = narrow ? 48 : 60;
    const topPad = narrow ? 204 : 218;
    const bottomPad = narrow ? 132 : 144;
    const pScreen = renderer.worldToScreen(p.x, 1.0, p.z);
    const ax = Math.min(vw - padX, Math.max(padX, pScreen.x));
    const ay = Math.min(vh - bottomPad, Math.max(topPad, pScreen.y));
    const items: Array<{ index: number; x: number; y: number; angle: number; distance: number }> = [];
    const landmarkIds = sim.layout.landmarkIds;
    for (let i = 0; i < landmarkIds.length; i++) {
      const def = sim.layout.entityMap[landmarkIds[i]];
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
  // Online friend rooms: lobby, round rendering, HUD, input & result handoff
  // -------------------------------------------------------------------------

  function sanitizeBlockThemes(raw: unknown): MapLayout['blockThemes'] {
    const out: MapLayout['blockThemes'] = { A1: 'stone', B1: 'park', C1: 'grass', D1: 'stone', A2: 'grass', B2: 'plaza', C2: 'plaza', D2: 'stone', A3: 'grass', B3: 'plaza', C3: 'sweet', D3: 'stone', A4: 'grass', B4: 'grass', C4: 'plaza', D4: 'stone' };
    if (!raw || typeof raw !== 'object') return out;
    const allowed = new Set(['grass', 'park', 'plaza', 'sweet', 'stone']);
    for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value === 'string' && allowed.has(value)) out[id] = value as MapLayout['blockThemes'][string];
    }
    return out;
  }

  /** Adapts the server RoundLayout of the authoritative view into the renderer's MapLayout shape. */
  function buildOnlineRenderLayout(layout: RoundLayout): MapLayout {
    const entities = layout.entities as unknown as EntityDef[];
    const entityMap = Object.fromEntries(entities.map((d) => [d.id, d]));
    const routes = Object.fromEntries(layout.routes.map((r) => [r.id, r]));
    const pickups = layout.pickups.map((p) => ({ ...p }));
    const goldSpawns = Array.isArray(layout.goldSpawns) ? layout.goldSpawns : [];
    return {
      version: typeof layout.mapVersion === 'number' ? layout.mapVersion : MAPGEN_VERSION,
      mapSeed: (typeof layout.mapSeed === 'number' ? layout.mapSeed : layout.seed) >>> 0,
      entities,
      entityMap,
      entityIds: entities.map((d) => d.id),
      pickups,
      routes,
      holes: [],
      playerSpawns: layout.respawnPoints ?? [],
      aiSpawns: layout.respawnPoints ?? [],
      parkedIds: entities.filter((d) => d.id.startsWith('parked_')).map((d) => d.id),
      landmarkIds: [...LANDMARK_IDS],
      goldIds: goldSpawns.length ? goldSpawns.map((g) => g.id) : ['gold_01', 'gold_02', 'gold_03'],
      blockThemes: sanitizeBlockThemes(layout.blockThemes),
      // Online late objective = server's three shared gold crates; single-player cargo/drop markers stay empty.
      late: { warnAt: 85.05, spawnAt: 90.05, drops: [], zones: [] },
      fallback: false,
      attempts: 1,
    };
  }

  function currentOnlineLayout(frame: OnlineDisplayFrame): MapLayout | null {
    const view = online.getAuthoritativeView();
    if (!view || view.matchId !== frame.roundId) return null;
    if (onlineRenderLayoutMatchId !== view.matchId || onlineRenderLayoutRef !== view.layout || !onlineRenderLayout) {
      onlineRenderLayout = buildOnlineRenderLayout(view.layout);
      onlineRenderLayoutMatchId = view.matchId;
      onlineRenderLayoutRef = view.layout;
    }
    return onlineRenderLayout;
  }

  function onlineSeatName(frame: OnlineDisplayFrame, id: string): string {
    return frame.seats.find((seat) => seat.playerId === id)?.name ?? (id === frame.selfHoleId ? '你' : '对手');
  }

  function onlineHudContext(frame: OnlineDisplayFrame): { roomCode: string; seats: OnlineSeatInfo[]; spectator: boolean } {
    const av = online.getAuthoritativeView();
    return { roomCode: av?.roomId ?? '', seats: frame.seats, spectator: frame.spectator };
  }

  /** True only when the live online round accepts local movement from this client. */
  function onlineControlsDesired(frame: OnlineDisplayFrame | null): boolean {
    if (!onlineInLiveUi || onlinePauseOpen || !frame || frame.party?.game) return false;
    if (frame.phase !== 'playing' || frame.spectator) return false;
    const view = online.getViewState();
    if (view.phase !== 'playing' || view.connection !== 'connected') return false;
    const av = online.getAuthoritativeView();
    if (!av || av.phase !== 'playing' || av.you.spectator) return false;
    const local = av.holes[av.you.playerId];
    if (!local || !local.alive) return false;
    return true;
  }

  /** Keep InputController and OnlineSession input sampling in lockstep across pause/spectate/leave/end/reconnect. */
  function setOnlineControlsActive(active: boolean): void {
    if (active) {
      if (!input.isEnabled()) {
        input.setEnabled(true);
        input.resetSequence();
        input.clear();
      }
      online.setInputEnabled(true);
      return;
    }
    const wasEnabled = input.isEnabled();
    if (wasEnabled) {
      input.setEnabled(false);
      input.clear();
    }
    ui.hideJoystick();
    online.setInputEnabled(false);
  }

  function openOnlineLobby(): void {
    if (onlineInLiveUi) return;
    onlineOpen = true;
    onlineResultShownFor = null;
    audio.setBgmRunning(false);
    setOnlineControlsActive(false);
    ui.clearPopups();
    ui.hideToast();
    ui.hideRespawn();
    lobby.show();
  }

  /** Return the main flow to the single-player menu backdrop (lobby overlay stays if onlineOpen). */
  function leaveOnlineToMenu(): void {
    partyPaused = false;
    lastMarkerId = '';
    disguised = false;
    minimap.setFog(false);
    partyMarkers.sync(undefined, 0);
    polls.update(undefined, 0);
    partyGame.update(undefined, '', 0);
    penaltyUi.update(undefined, '', 0, []);
    const wasOnline = onlineInLiveUi || onlineUiMatchId !== null || onlinePauseOpen;
    onlinePauseOpen = false;
    onlineInLiveUi = false;
    onlineUiMatchId = null;
    onlineLiveUiMatchId = null;
    onlineResultShownFor = null;
    setOnlineControlsActive(false);
    clearPendingPopup();
    renderer.setOnlineGoldPreview(null);
    minimap.reset();
    if (wasOnline || appPhase !== 'menu') {
      audio.setPaused(false);
      audio.setBgmRunning(false);
      ui.leaveOnlineGameplay();
      appPhase = 'menu';
      selectedMode = sim.state.mode === 'landmark' ? 'landmark' : selectedMode;
      ui.setMenuMode(selectedMode, records);
      ui.showMenu();
      activeSim = sim.state;
      accumulator = 0;
      lastFrame = performance.now();
      renderer.setLayout(sim.layout);
      renderer.loadRound(sim.state, sim.layout);
    }
    ui.leaveOnlineGameplay();
    ui.hideOnlinePause();
  }

  function handleOnlinePhaseChange(phase: OnlinePhase, _result: OnlineResultView | null): void {
    if (phase === 'lobby' || phase === 'entry') {
      if (onlinePauseOpen) closeOnlinePause(false, false);
      leaveOnlineToMenu();
    } else if (phase === 'countdown') {
      // Countdown is rendered by LobbyUI over the single-player menu backdrop.
      if (onlineInLiveUi) leaveOnlineToMenu();
    }
  }

  function handleOnlineRoundStart(_info: OnlineRoundInfo): void {
    // Round UI/renderer setup is driven lazily by the first display frame of the match.
    minimap.reset();
  }

  function handleOnlineRoundEnd(_result: OnlineResultView): void {
    // Result panel is owned by LobbyUI; the first ended display frame sets up backdrop + audio once.
  }

  function beginOnlineLiveUi(frame: OnlineDisplayFrame): void {
    onlineInLiveUi = true;
    onlineUiMatchId = frame.roundId;
    onlineLiveUiMatchId = frame.roundId;
    onlinePauseOpen = false;
    clearPendingPopup();
    startToastToken += 1;
    appPhase = 'playing';
    accumulator = 0;
    lastFrame = performance.now();
    activeSim = frame.sim;
    audio.unlock();
    audio.setPaused(false);
    audio.setBgmRunning(true);
    audio.start();
    ui.enterOnlineGameplay();
    setOnlineControlsActive(onlineControlsDesired(frame));
    ui.updateHud(frame.sim, records, onlineHudContext(frame));
    const view = online.getViewState();
    ui.updateOnlineStatus({
      roomCode: onlineHudContext(frame).roomCode,
      rttMs: frame.rttMs,
      connection: view.connection,
      spectator: frame.spectator,
    });
  }

  function showOnlineResultOnce(frame: OnlineDisplayFrame): void {
    if (onlineResultShownFor === frame.roundId) return;
    onlineResultShownFor = frame.roundId;
    clearPendingPopup();
    onlinePauseOpen = false;
    minimap.hide();
    setOnlineControlsActive(false);
    ui.hideOnlinePause();
    ui.showOnlineBackdropResult();
    audio.setBgmRunning(false);
    audio.roundEnd(Boolean(frame.result?.selfChampion), false);
    appPhase = 'result';
  }

  function openOnlinePause(): void {
    if (partyPaused || onlinePauseOpen || !onlineInLiveUi) return;
    const view = online.getViewState();
    const av = online.getAuthoritativeView();
    if (view.phase !== 'playing' || view.connection !== 'connected' || !av || av.phase !== 'playing') return;
    onlinePauseOpen = true;
    clearPendingPopup();
    minimap.hide();
    setOnlineControlsActive(false);
    const score = av.holes[av.you.playerId]?.score ?? 0;
    const roomCode = av.roomId ?? view.room?.code ?? '';
    ui.showOnlinePause(roomCode, score);
    audio.uiClick();
  }

  function closeOnlinePause(resumeInput: boolean, sound = true): void {
    if (!onlinePauseOpen) return;
    onlinePauseOpen = false;
    ui.hideOnlinePause();
    if (resumeInput && onlineInLiveUi) {
      const view = online.getViewState();
      const av = online.getAuthoritativeView();
      const local = av ? av.holes[av.you.playerId] : null;
      const canResume =
        view.phase === 'playing' &&
        view.connection === 'connected' &&
        Boolean(av && av.phase === 'playing' && !av.you.spectator && local?.alive);
      if (canResume) setOnlineControlsActive(true);
      lastFrame = performance.now();
      accumulator = 0;
    } else {
      setOnlineControlsActive(false);
    }
    if (sound) audio.uiClick();
  }

  function leaveOnlineMatch(): void {
    if (onlinePauseOpen) closeOnlinePause(false, false);
    minimap.hide();
    setOnlineControlsActive(false);
    audio.uiClick();
    online.leaveRoom();
    // onPhaseChange('entry') returns the backdrop to the single-player menu; LobbyUI shows the entry screen.
    lobby.show();
  }

  /** Nearby off-screen player arrows: live online play only, self alive, latest authoritative AI flags. */
  function syncNearbyMarkers(frame: OnlineDisplayFrame | null): void {
    if (!frame) {
      ui.clearNearbyMarkers();
      return;
    }
    const view = online.getViewState();
    const av = online.getAuthoritativeView();
    const active =
      onlineInLiveUi &&
      !onlinePauseOpen &&
      frame.phase === 'playing' &&
      !frame.spectator &&
      view.phase === 'playing' &&
      view.connection === 'connected' &&
      Boolean(av && av.phase === 'playing' && !av.you.spectator && av.matchId === frame.roundId);
    if (!active || !av) {
      ui.clearNearbyMarkers();
      return;
    }
    const selfHole = frame.sim.holes.find((h) => h.id === frame.selfHoleId);
    if (!selfHole || !selfHole.alive) {
      ui.clearNearbyMarkers();
      return;
    }
    ui.updateNearbyMarkers({
      roundId: frame.roundId,
      selfHoleId: frame.selfHoleId,
      seats: frame.seats,
      holes: frame.sim.holes,
      isAiControlled: (id) => av.holes[id]?.aiControlled === true,
      projection: nearbyProjection,
    });
  }

  /** Global minimap in online play: live connected human play only (no spectator/reconnect/pause/result). */
  function syncOnlineMinimap(frame: OnlineDisplayFrame, layout: MapLayout | null, now: number): void {
    const view = online.getViewState();
    const av = online.getAuthoritativeView();
    const active =
      onlineInLiveUi &&
      !onlinePauseOpen &&
      frame.phase === 'playing' &&
      !frame.spectator &&
      view.phase === 'playing' &&
      view.connection === 'connected' &&
      Boolean(av && av.phase === 'playing' && !av.you.spectator && av.matchId === frame.roundId);
    if (!active || !av || !layout) {
      minimap.hide();
      return;
    }
    const bounds = frame.map?.bounds ?? av.layout?.bounds ?? PLAY_BOUNDS;
    minimap.updateOnline(
      now,
      frame.sim,
      layout,
      bounds,
      frame.selfHoleId,
      frame.seats,
      av.holes,
      !frame.goldActive && frame.goldPreview != null,
    );
  }

  function handleOnlineFrame(frame: OnlineDisplayFrame, dt: number, now: number): void {
    onlineInLiveUi = true;
    activeSim = frame.sim;
    const layout = currentOnlineLayout(frame);
    if (layout) renderer.setLayout(layout);
    if (onlineUiMatchId !== frame.roundId) onlineUiMatchId = frame.roundId;

    const ended = frame.phase === 'ended';
    if (!ended && appPhase !== 'playing') appPhase = 'playing';
    // First live frame of a match / reconnect: ensure HUD, input and audio are attached.
    if (!ended && onlineLiveUiMatchId !== frame.roundId) beginOnlineLiveUi(frame);

    const party = ended ? undefined : frame.party;
    partyPaused = !!party?.game;
    if (partyPaused && onlinePauseOpen) closeOnlinePause(false, false);
    const selfId = frame.selfHoleId;
    const effect = party?.effect?.target === selfId && frame.tick < party.effect.untilTick && !frame.spectator ? party.effect.kind : null;
    const fog = effect === 'P08';
    minimap.setFog(fog);
    polls.update(onlinePauseOpen ? undefined : party, frame.tick);
    partyGame.update(party?.game, selfId, frame.partyNowMs ?? 0);
    penaltyUi.update(onlinePauseOpen || frame.spectator ? undefined : party, selfId, frame.tick, frame.seats);
    partyMarkers.sync(party, frame.tick);
    const marker = party?.markers.at(-1);
    if (marker && marker.id !== lastMarkerId && !frame.spectator && !partyPaused) {
      lastMarkerId = marker.id;
      ui.toast(marker.kind === 'game' ? '彩骰出现 · 吞下开启小游戏' : '捣蛋礼盒出现', 'gold', 1800);
    }
    const controlsActive = onlineControlsDesired(frame);
    setOnlineControlsActive(controlsActive);

    renderer.sync(frame.sim, frame.events, ended || partyPaused ? 0 : dt, partyPaused ? 0 : dt);
    if (disguised || effect === 'P10') {
      disguised = effect === 'P10';
      for (const h of frame.sim.holes) renderer.getHoleView(h.id)?.setBoxDisguise(disguised && h.id !== selfId);
    }
    renderer.setOnlineGoldPreview(!ended && !frame.goldActive ? frame.goldPreview : null);
    renderer.render();

    if (frame.events.length > 0 || frame.netEvents.length > 0) handleOnlineFrameEvents(frame, layout);

    if (ended) {
      setOnlineControlsActive(false);
      ui.clearNearbyMarkers();
      minimap.hide();
      if (frame.result) showOnlineResultOnce(frame);
      else ui.showOnlineBackdropResult();
      audio.tick();
      return;
    }

    if (onlineInLiveUi) {
      if (controlsActive && input.isEnabled()) {
        const cmd = input.sample();
        online.setMoveInput(cmd.moveX, cmd.moveZ);
      } else {
        online.setMoveInput(0, 0);
      }
      ui.updateHud(frame.sim, records, onlineHudContext(frame));
      const view = online.getViewState();
      ui.updateOnlineStatus({
        roomCode: onlineHudContext(frame).roomCode,
        rttMs: frame.rttMs,
        connection: view.connection,
        spectator: frame.spectator,
      });
      syncOnlineMinimap(frame, layout, now);
      syncNearbyMarkers(fog || partyPaused ? null : frame);
      audio.tick();
      adaptQuality(dt);
    }
  }

  function handleOnlineFrameEvents(frame: OnlineDisplayFrame, layout: MapLayout | null): void {
    const L = layout ?? onlineRenderLayout;
    if (L && frame.events.length > 0) {
      handleEvents(frame.events, {
        selfId: frame.selfHoleId,
        state: frame.sim,
        layout: L,
        online: true,
        nameOf: (id) => onlineSeatName(frame, id),
      });
    }
    for (const ev of frame.netEvents) {
      if (ev.type === 'goldPreview') {
        audio.goldStart();
        ui.toast('金箱预告 · 5 秒后落点', 'gold', 2200);
      } else if (ev.type === 'goldSpawn') {
        audio.goldStart();
        ui.toast('金箱落地 · 先到先得', 'gold', 1800);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Game flow
  // -------------------------------------------------------------------------

  function startRound(mode: GameMode = selectedMode, opts?: RoundOptions): void {
    if (fixedQuality === null && appPhase === 'menu') renderer.setQuality('high');
    clearPendingPopup();
    selectedMode = mode;
    audio.unlock();
    sim.reset(mode, 'playing', opts);
    minimap.reset();
    appPhase = 'playing';
    accumulator = 0;
    lastFrame = performance.now();
    perfTime = 0;
    perfFrames = 0;
    renderer.setLayout(sim.layout);
    renderer.loadRound(sim.state, sim.layout);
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
    // Never enter the single-player freeze path from an online round.
    if (onlineInLiveUi || online.hasRound()) return;
    clearPendingPopup();
    appPhase = 'paused';
    minimap.hide();
    input.setEnabled(false);
    input.clear();
    ui.hideJoystick();
    ui.showPause(sim.state);
    audio.setPaused(true);
    audio.setBgmRunning(false);
    audio.uiClick();
  }

  function resumeGame(): void {
    if (appPhase !== 'paused') return;
    if (onlineInLiveUi || online.hasRound()) return;
    appPhase = 'playing';
    ui.hidePause();
    input.setEnabled(true);
    input.clear();
    ui.hideJoystick();
    audio.unlock();
    audio.setPaused(false);
    audio.setBgmRunning(true);
    audio.uiClick();
    lastFrame = performance.now();
    accumulator = 0;
  }

  function onlineCanTogglePause(): boolean {
    if (!onlineInLiveUi) return false;
    const view = online.getViewState();
    const av = online.getAuthoritativeView();
    return view.phase === 'playing' && Boolean(av && av.phase === 'playing');
  }

  /** Single dispatch shared by the HUD pause button and Esc/P: online local menu vs single-player pause. */
  function togglePause(): boolean {
    if (onlineInLiveUi) {
      if (!onlineCanTogglePause()) return false;
      if (onlinePauseOpen) closeOnlinePause(true);
      else openOnlinePause();
      return true;
    }
    if (online.hasRound()) return false;
    if (appPhase === 'playing') {
      pauseGame();
      return true;
    }
    if (appPhase === 'paused') {
      resumeGame();
      return true;
    }
    return false;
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
    minimap.reset();
    sim.reset(selectedMode, 'ready');
    renderer.setLayout(sim.layout);
    renderer.loadRound(sim.state, sim.layout);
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
    minimap.hide();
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

  interface EventContext {
    selfId: string;
    state: SimState;
    layout: MapLayout;
    online: boolean;
    nameOf: (id: string) => string;
  }

  function singleEventContext(): EventContext {
    return {
      selfId: 'player',
      state: sim.state,
      layout: sim.layout,
      online: false,
      nameOf: (id) => HOLE_NAME[id] ?? '对手',
    };
  }

  function handleEvents(events: SimEvent[], ctx: EventContext): void {
    const isSelf = (id: string): boolean => id === ctx.selfId;
    for (const ev of events) {
      switch (ev.type) {
        case 'eat': {
          const isPlayer = isSelf(ev.holeId);
          audio.eat(ev.size, ev.kind, isPlayer, ev.combo);
          if (isPlayer) {
            const popupKind = ctx.online && ev.kind === 'gold' ? 'gold_online' : ev.kind;
            queueScorePopup(ev.points, ev.multiplier, ev.combo, popupKind);
            if (ctx.online && ev.kind === 'gold') ui.toast('抢到金箱！', 'gold', 1500);
            const cm = comboMultiplier(ev.combo);
            if (cm >= 2 && ev.combo % 2 === 0) audio.combo(cm);
          } else if (ctx.online) {
            if (ev.kind === 'gold') ui.toast(`${ctx.nameOf(ev.holeId)} 抢到金箱`, 'pink', 1400);
          } else if (ev.kind === 'landmark') {
            ui.toast(`${ctx.nameOf(ev.holeId)} 抢走了 ${ctx.layout.entityMap[ev.entityId]?.label ?? '地标'}`, 'pink', 1900);
            audio.goldEnd();
          } else if (ev.kind === 'cargo' || ev.kind === 'drop') {
            ui.toast(`${ctx.nameOf(ev.holeId)} 抢走了${ev.kind === 'cargo' ? '空投货柜' : '空投补给'}`, 'pink', 1600);
          }
          break;
        }
        case 'holeEat': {
          const playerAte = isSelf(ev.eaterId);
          const victimIsSelf = isSelf(ev.victimId);
          if (ctx.online) {
            // Online identity comes from the local hole id: only a swallow involving us plays audio,
            // and the second argument means "the victim is me" (death sting) rather than any human seat.
            if (playerAte || victimIsSelf) audio.holeEat(playerAte, victimIsSelf);
          } else {
            audio.holeEat(playerAte, ev.victimWasHuman);
          }
          if (playerAte) {
            queueScorePopup(ev.points, ev.multiplier, ev.combo, '');
            ui.toast(`吞噬了 ${ctx.nameOf(ev.victimId)}！`, 'pink', 1700);
            const cm = comboMultiplier(ev.combo);
            if (cm >= 2) audio.combo(cm);
          }
          break;
        }
        case 'pickup': {
          const isPlayer = isSelf(ev.holeId);
          if (isPlayer) audio.pickup(ev.pickupType);
          const pos = renderer.worldToScreen(ev.x, surfaceY(ev.x, ev.z) + 1.55, ev.z);
          const onScreen = pos.visible && pos.x > 30 && pos.x < window.innerWidth - 30 && pos.y > 90 && pos.y < window.innerHeight - 70;
          if (onScreen) ui.popupPickup(pos.x, pos.y, ev.pickupType, ev.duration, isPlayer ? undefined : ctx.nameOf(ev.holeId));
          break;
        }
        case 'levelUp': {
          if (!isSelf(ev.holeId)) break;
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
          if (!isSelf(ev.holeId)) break;
          clearPendingPopup();
          ui.showRespawn(ev.killerName, ev.penalty, ev.respawnAt);
          break;
        }
        case 'playerRespawn': {
          ui.hideRespawn();
          audio.respawn();
          const shieldSec = Math.max(1, Math.round(ev.shieldUntil - ctx.state.now));
          ui.toast(`重生护盾 · ${shieldSec} 秒`, 'shield', 1500);
          break;
        }
        case 'holeRespawn':
          break;
        case 'goldRushStart': {
          if (ctx.online) break;
          audio.goldStart();
          ui.toast('金潮来袭 · 得分翻倍', 'gold', 2300);
          break;
        }
        case 'goldRushEnd': {
          if (ctx.online) break;
          audio.goldEnd();
          break;
        }
        case 'lateWarn': {
          if (ctx.online) break;
          audio.goldStart();
          ui.toast('尾盘空投 · 6 秒后落点', 'gold', 2200);
          break;
        }
        case 'lateDrop': {
          if (ctx.online) break;
          audio.goldStart();
          ui.toast('空投落地 · 货柜 + 补给', 'gold', 1900);
          break;
        }
        case 'countdownTick': {
          if (ctx.online) break;
          audio.tickTock(ev.secondsLeft);
          break;
        }
        case 'roundEnd': {
          // Online results are authoritative from the server and shown by LobbyUI (never call applyResult).
          if (!ctx.online) finalizeRound(ev.result);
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
    onStart: () => {
      const opts = pendingRoundOpts;
      pendingRoundOpts = undefined;
      startRound(selectedMode, opts);
    },
    onSelectMode: (mode) => selectMode(mode),
    onToggleMute: () => toggleMute(),
    onPause: () => {
      togglePause();
    },
    onResume: () => resumeGame(),
    onRestart: () => restartRound(),
    onHome: () => goHome(),
  });

  window.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const tgt = e.target as HTMLElement | null;
    if (tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA' || tgt.isContentEditable)) return;
    if (e.code === 'KeyM') {
      if (onlineInLiveUi || appPhase === 'playing' || appPhase === 'paused' || appPhase === 'menu') toggleMute();
      return;
    }
    if (e.code === 'Escape' || e.code === 'KeyP') {
      if (onlineInLiveUi) {
        // Online: local menu only. Never freeze or step the local Simulation; the server keeps running.
        if (togglePause()) e.preventDefault();
        return;
      }
      if (appPhase === 'playing' || appPhase === 'paused') {
        e.preventDefault();
        togglePause();
      }
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) return;
    if (onlineInLiveUi) {
      // OnlineSession itself sends a zero vector / stops sampling on hidden; the match never pauses.
      return;
    }
    if (appPhase === 'playing') pauseGame();
  });
  window.addEventListener('blur', () => {
    input.clear();
    if (onlineInLiveUi) {
      // Session page-blur handler stops local input; the authoritative match keeps running.
      return;
    }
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

    // Online rounds (live or ended backdrop) own the screen whenever the server session has a view.
    const onlineFrame = online.sampleDisplay(now);
    if (onlineFrame) {
      handleOnlineFrame(onlineFrame, dt, now);
      return;
    }
    if (onlineInLiveUi) {
      // The online view disappeared (left room / rematch to lobby / fatal disconnect) → menu backdrop.
      leaveOnlineToMenu();
    }

    if (appPhase === 'menu') {
      activeSim = sim.state;
      accumulator += dt;
      let steps = 0;
      while (accumulator >= FIXED_DT && steps < 4) {
        sim.step(FIXED_DT, {});
        accumulator -= FIXED_DT;
        steps += 1;
      }
      if (accumulator > FIXED_DT) accumulator = 0;
      renderer.setLayout(sim.layout);
      renderer.sync(sim.state, [], dt, dt);
      renderer.render();
      audio.tick();
      return;
    }

    if (appPhase === 'playing') {
      activeSim = sim.state;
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
      renderer.setLayout(sim.layout);
      renderer.sync(sim.state, events, dt, dt);
      renderer.render();
      if (events.length > 0) handleEvents(events, singleEventContext());
      audio.tick();
      if (appPhase === 'playing') {
        updateLandmarkPointers(sim.state);
        ui.updateHud(sim.state, records);
        minimap.updateSingle(now, sim.state, sim.layout, PLAY_BOUNDS);
        adaptQuality(dt);
      }
      return;
    }

    if (appPhase === 'paused') {
      activeSim = sim.state;
      renderer.setLayout(sim.layout);
      renderer.sync(sim.state, [], 0, dt);
      renderer.render();
      audio.tick();
      return;
    }

    // result screen: world stays as a lively backdrop while overlays settle
    activeSim = sim.state;
    renderer.setLayout(sim.layout);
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
      return [...sim.layout.pickups.map((p) => p.id), ...sim.layout.entityIds];
    },
    defs(): Record<string, import('./game/sim/types').EntityDef> {
      return sim.layout.entityMap;
    },
    world(): { routes: typeof sim.layout.routes; blocks: typeof BLOCKS; pickups: typeof sim.layout.pickups; parkedIds: string[] } {
      return { routes: sim.layout.routes, blocks: BLOCKS, pickups: sim.layout.pickups, parkedIds: sim.layout.parkedIds };
    },
    validateLayout(): string[] {
      return validateMap(withoutRebuildDefs(sim.layout));
    },
    mapInfo() {
      const baseLayout = withoutRebuildDefs(sim.layout);
      const summary = summarizeMap(baseLayout);
      return {
        mapSeed: baseLayout.mapSeed,
        mapVersion: baseLayout.version,
        fallback: baseLayout.fallback,
        attempts: baseLayout.attempts,
        fingerprint: layoutFingerprint(baseLayout),
        summary,
      };
    },
    mapSummary(seed: number) {
      return summarizeMap(generateMap(seed >>> 0));
    },
    fallbackSummary() {
      return summarizeMap(buildFallbackLayout());
    },
    mapgen: { version: MAPGEN_VERSION, fallbackSeed: FALLBACK_MAP_SEED },
    onlineInfo() {
      const view = online.getViewState();
      const av = online.getAuthoritativeView();
      const self = av ? av.holes[av.you.playerId] : null;
      return {
        open: onlineOpen,
        inLiveUi: onlineInLiveUi,
        liveUiMatchId: onlineLiveUiMatchId,
        pauseOpen: onlinePauseOpen,
        phase: view.phase,
        connection: view.connection,
        roomCode: av?.roomId ?? view.room?.code ?? null,
        matchId: av?.matchId ?? null,
        tick: av?.tick ?? null,
        selfId: av?.you.playerId ?? null,
        selfSeat: av?.you.playerId ? (av.seats.find((s) => s.playerId === av.you.playerId)?.seat ?? null) : null,
        selfScore: self?.score ?? null,
        selfR: self?.r ?? null,
        selfX: self?.x ?? null,
        selfZ: self?.z ?? null,
        selfAlive: self?.alive ?? null,
        spectator: av?.you.spectator ?? false,
        mapSeed: av?.layout.mapSeed ?? av?.layout.seed ?? null,
        mapVersion: av?.layout.mapVersion ?? null,
        seats: av ? av.seats.map((s) => ({ id: s.playerId, seat: s.seat, name: s.name, isHuman: s.isHuman, isAI: s.isAI, aiControlled: s.aiControlled, colorA: s.colorA })) : [],
        viewError: view.error,
        result: view.result ? { roundId: view.result.roundId, rows: view.result.rows.map((r) => ({ rank: r.rank, id: r.holeId, name: r.name, score: r.score, buildings: r.buildingsEaten, holes: r.holesEaten, isSelf: r.isSelf, isChampion: r.isChampion, tied: r.tiedCount })), championCount: view.result.championCount, selfChampion: view.result.selfChampion, rematchPending: view.result.rematchPending } : null,
      };
    },
    onlineRenderLayoutSeed() {
      return onlineRenderLayout ? { runSeed: onlineRenderLayout.mapSeed, version: onlineRenderLayout.version, entities: onlineRenderLayout.entityIds.length, goldIds: onlineRenderLayout.goldIds } : null;
    },
    startWithSeed(mode: GameMode, mapSeed: number, rngSeed?: number): void {
      startRound(mode, { mapSeed: mapSeed >>> 0, rngSeed });
    },
    setNextRoundSeed(opts: RoundOptions): void {
      pendingRoundOpts = opts;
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
    online,
    lobby,
    minimap,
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
