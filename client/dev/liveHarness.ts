// Removable live-integration harness (never part of the production bundle).
// Mounts the real OnlineSession + LobbyUI against the real /ws backend and draws a
// tiny debug panel during play so tests can observe display frames. The final game
// rendering lives in src/ and is wired by the main-flow integration.
import '@fontsource/zcool-kuaile/index.css';
import '@fontsource/fredoka/latin-500.css';
import '@fontsource/fredoka/latin-600.css';
import '@fontsource/fredoka/latin-700.css';
import { CAMERA_AZIMUTH } from '../../src/game/sim/constants';
import type { SimState } from '../../src/game/sim/types';
import { LobbyUI } from '../lobby/LobbyUI';
import { parseInviteCode } from '../lobby/model';
import { OnlineSession } from '../net/session';

const UP_X = -Math.sin(CAMERA_AZIMUTH);
const UP_Z = -Math.cos(CAMERA_AZIMUTH);
const RIGHT_X = Math.cos(CAMERA_AZIMUTH);
const RIGHT_Z = -Math.sin(CAMERA_AZIMUTH);

const container = document.getElementById('harness') as HTMLElement;
const gamePanel = document.getElementById('live-game') as HTMLElement;
const debugEl = document.getElementById('live-debug') as HTMLElement;
const pauseBtn = document.getElementById('live-pause') as HTMLButtonElement;
const leaveBtn = document.getElementById('live-leave') as HTMLButtonElement;

let exited = false;
const session = new OnlineSession();
const ui = new LobbyUI({
  controller: session,
  container,
  onExit: () => {
    exited = true;
  },
});

// Page-refresh recovery: the tab-local credential reconnects straight into the round,
// unless this page was opened from an invite link for a different room.
const restored = session.restore(parseInviteCode(window.location.search, window.location.hash));
ui.show();

const keys = new Set<string>();
window.addEventListener('keydown', (e) => {
  if (['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) keys.add(e.code);
});
window.addEventListener('keyup', (e) => keys.delete(e.code));
window.addEventListener('blur', () => keys.clear());

function readDirection(): { x: number; z: number } {
  let sx = 0;
  let sy = 0;
  if (keys.has('KeyD') || keys.has('ArrowRight')) sx += 1;
  if (keys.has('KeyA') || keys.has('ArrowLeft')) sx -= 1;
  if (keys.has('KeyW') || keys.has('ArrowUp')) sy += 1;
  if (keys.has('KeyS') || keys.has('ArrowDown')) sy -= 1;
  const len = Math.hypot(sx, sy);
  if (len > 1) {
    sx /= len;
    sy /= len;
  }
  return { x: RIGHT_X * sx + UP_X * sy, z: RIGHT_Z * sx + UP_Z * sy };
}

interface FrameSummary {
  roundId: string;
  tick: number;
  phase: 'playing' | 'ended';
  selfHoleId: string;
  selfSeat: number | null;
  x: number;
  z: number;
  authX: number;
  authZ: number;
  score: number;
  r: number;
  alive: boolean;
  timeLeft: number;
  seats: number;
  events: string[];
  netEvents: string[];
  pending: number;
  lastMode: string | null;
  offset: number;
  remoteHoldingMs: number;
  result: { title: string; rows: Array<{ holeId: string; score: number; rank: number; isSelf: boolean; isChampion: boolean }> } | null;
}

let frames = 0;
let lastFrame: FrameSummary | null = null;
let inputEnabled = true;
let lastDebugAt = 0;
const eventsLog: string[] = [];
const tickLog = new Map<number, { holes: Record<string, [number, number, number, number, boolean]>; tick: number }>();

function summarizeSim(sim: SimState, selfId: string): { x: number; z: number; score: number; r: number; alive: boolean } {
  const local = sim.holes.find((h) => h.id === selfId) ?? sim.holes[0];
  return { x: local?.x ?? 0, z: local?.z ?? 0, score: local?.score ?? 0, r: local?.r ?? 0, alive: local?.alive ?? false };
}

function frameLoop(now: number): void {
  requestAnimationFrame(frameLoop);
  const dir = readDirection();
  if (session.getViewState().phase === 'playing') session.setMoveInput(dir.x, dir.z);
  const frame = session.sampleDisplay(now);
  const view = session.getAuthoritativeView();
  if (!frame || !view) {
    gamePanel.classList.add('is-hidden');
    return;
  }
  frames += 1;
  const local = summarizeSim(frame.sim, frame.selfHoleId);
  const auth = view.holes[frame.selfHoleId];
  const result = frame.result
    ? {
        title: frame.result.selfChampion ? (frame.result.championCount > 1 ? '并列冠军！' : '冠军！') : `第 ${frame.result.selfRow?.rank ?? '-'} 名`,
        rows: frame.result.rows.map((r) => ({ holeId: r.holeId, score: r.score, rank: r.rank, isSelf: r.isSelf, isChampion: r.isChampion })),
      }
    : null;
  lastFrame = {
    roundId: frame.roundId,
    tick: frame.tick,
    phase: frame.phase,
    selfHoleId: frame.selfHoleId,
    selfSeat: frame.selfSeat,
    x: local.x,
    z: local.z,
    authX: auth ? auth.x : 0,
    authZ: auth ? auth.z : 0,
    score: local.score,
    r: local.r,
    alive: local.alive,
    timeLeft: frame.sim.timeLeft,
    seats: frame.seats.length,
    events: frame.events.map((e) => e.type),
    netEvents: frame.netEvents.map((e) => e.type),
    pending: frame.prediction.pendingCount,
    lastMode: frame.prediction.lastMode,
    offset: frame.prediction.offsetMagnitude,
    remoteHoldingMs: frame.remoteHoldingMs,
    result,
  };
  if (frame.events.length > 0 || frame.netEvents.length > 0) {
    eventsLog.push(...frame.events.map((e) => e.type), ...frame.netEvents.filter((e) => e.type === 'goldPreview' || e.type === 'goldSpawn').map((e) => e.type));
    if (eventsLog.length > 400) eventsLog.splice(0, eventsLog.length - 400);
  }
  // Per-tick snapshot of authoritative holes for cross-client same-tick comparison in tests.
  const holes: Record<string, [number, number, number, number, boolean]> = {};
  for (const id of Object.keys(view.holes)) {
    const h = view.holes[id];
    holes[id] = [h.x, h.z, h.score, h.r, h.alive];
  }
  tickLog.set(frame.tick, { holes, tick: frame.tick });
  if (tickLog.size > 160) {
    const oldest = tickLog.keys().next().value as number | undefined;
    if (oldest !== undefined) tickLog.delete(oldest);
  }
  gamePanel.classList.remove('is-hidden');
  if (now - lastDebugAt > 80) {
    lastDebugAt = now;
    debugEl.textContent =
      `match ${frame.roundId} · tick ${frame.tick} · 剩余 ${frame.sim.timeLeft.toFixed(1)}s\n` +
      `我 ${frame.selfHoleId} (seat ${frame.selfSeat}) · 分数 ${local.score} · 体型 ${local.r.toFixed(2)}\n` +
      `服务端位置 ${auth ? `${auth.x.toFixed(2)}, ${auth.z.toFixed(2)}` : '--'} · 预演 ${local.x.toFixed(2)}, ${local.z.toFixed(2)}\n` +
      `席位 ${frame.seats.length} · 待确认输入 ${frame.prediction.pendingCount} · 修正 ${frame.prediction.lastMode ?? '-'} (${frame.prediction.offsetMagnitude.toFixed(2)}) · RTT ${frame.rttMs ?? '--'}ms` +
      (frame.spectator ? '\n观战中（AI 接管）' : '');
  }
}

pauseBtn.addEventListener('click', () => {
  inputEnabled = !inputEnabled;
  session.setInputEnabled(inputEnabled);
  pauseBtn.textContent = inputEnabled ? '暂停输入' : '恢复输入';
});
leaveBtn.addEventListener('click', () => session.leaveRoom());

requestAnimationFrame(frameLoop);

declare global {
  interface Window {
    __live?: {
      session: OnlineSession;
      ui: LobbyUI;
      restored: boolean;
      hasExited: () => boolean;
      lastFrame: () => FrameSummary | null;
      frames: () => number;
      eventsLog: () => string[];
      tickSnapshot: (tick: number) => Record<string, [number, number, number, number, boolean]> | null;
      ready: boolean;
    };
  }
}

window.__live = {
  session,
  ui,
  restored,
  hasExited: () => exited,
  lastFrame: () => lastFrame,
  frames: () => frames,
  eventsLog: () => eventsLog.slice(),
  tickSnapshot: (tick: number) => {
    const entry = tickLog.get(tick);
    return entry ? entry.holes : null;
  },
  ready: true,
};
