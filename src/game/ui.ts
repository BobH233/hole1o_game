import type { GameMode, HoleState, PickupType, RoundResult, SimState } from './sim/types';
import {
  MAGNET_DURATION,
  BOOST_DURATION,
  DOUBLE_DURATION,
  LEVELS,
  MAX_LEVEL,
  ROUND_DURATION,
  bonusMultiplier,
  comboMultiplier,
  levelForRadius,
} from './sim/constants';
import { LANDMARK_IDS } from './sim/layout';
import { formatElapsed, formatScore, formatTime, type ModeRecord, type RecordUpdate, type Records } from './records';
import type { JoystickFrame } from './input';
import { NearbyMarkerLayer, type NearbyRect, type NearbyUpdateInput } from './nearby';
import { PICKUP_DURATION_FRAMES, TICK_RATE } from '../../shared/protocol';

export interface OnlineSeatHud {
  playerId: string;
  seat: number;
  name: string;
  isAiFill: boolean;
  aiControlled: boolean;
  isSelf: boolean;
}

export interface OnlineHudContext {
  roomCode: string;
  seats: OnlineSeatHud[];
  spectator: boolean;
}

export interface OnlineStatusInfo {
  roomCode: string;
  rttMs: number | null;
  connection: string;
  spectator: boolean;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      default: return '&#39;';
    }
  });
}

const ONLINE_PU_DURATION: Record<PickupType, number> = {
  magnet: PICKUP_DURATION_FRAMES.magnet / TICK_RATE,
  boost: PICKUP_DURATION_FRAMES.boost / TICK_RATE,
  double: PICKUP_DURATION_FRAMES.double / TICK_RATE,
};

export interface UiHandlers {
  onStart(): void;
  onSelectMode(mode: GameMode): void;
  onToggleMute(): void;
  onPause(): void;
  onResume(): void;
  onRestart(): void;
  onHome(): void;
}

interface RespawnInfo {
  killerName: string;
  penalty: number;
  respawnAt: number;
}

const PU_ICON: Record<PickupType, string> = {
  magnet:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 4v8a6 6 0 0 0 12 0V4h-4v8a2 2 0 0 1-4 0V4z" fill="currentColor"/><rect x="6" y="15" width="4" height="4" rx="1" fill="#ffe066"/><rect x="14" y="15" width="4" height="4" rx="1" fill="#ffe066"/></svg>',
  boost:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13.5 2.5L5 13.2h4.6L9 21.5l9-11.6h-5z" fill="currentColor"/></svg>',
  double: '<span class="pu-glyph">×2</span>',
};
const PU_NAME: Record<PickupType, string> = { magnet: '磁力漩涡', boost: '冲刺', double: '双倍积分' };
const PU_DURATION: Record<PickupType, number> = {
  magnet: MAGNET_DURATION,
  boost: BOOST_DURATION,
  double: DOUBLE_DURATION,
};
const PU_KEYS: Record<PickupType, 'magnetUntil' | 'boostUntil' | 'doubleUntil'> = {
  magnet: 'magnetUntil',
  boost: 'boostUntil',
  double: 'doubleUntil',
};
const PU_ORDER: PickupType[] = ['magnet', 'boost', 'double'];
const MODE_LABEL: Record<GameMode, string> = { race: '争霸赛', landmark: '地标挑战' };

function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el;
}

function signed(n: number): string {
  return n.toLocaleString('en-US');
}

function rankHoles(holes: HoleState[]): HoleState[] {
  return [...holes].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (Math.abs(b.r - a.r) > 1e-6) return b.r - a.r;
    return a.isHuman ? -1 : b.isHuman ? 1 : 0;
  });
}

/** Only touch the DOM class list when the state actually changes (no redundant attribute mutations). */
function setClass(el: Element, name: string, on: boolean): void {
  if (el.classList.contains(name) !== on) el.classList.toggle(name, on);
}

export class GameUI {
  private readonly app = $('app');
  private readonly hud = $('hud');
  private readonly menu = $('screen-menu');
  private readonly pause = $('screen-pause');
  private readonly onlinePause = $('screen-online-pause');
  private readonly onlinePauseRoom = $('online-pause-room');
  private readonly onlinePauseScore = $('online-pause-score');
  private readonly result = $('screen-result');
  private readonly fxLayer = $('fx-layer');
  private readonly toastEl = $('toast');
  private readonly joystickEl = $('joystick');
  private readonly joyBase = $('joy-base');
  private readonly joyKnob = $('joy-knob');
  private readonly powerupsEl = $('powerups');
  private readonly respawnEl = $('respawn-banner');
  private readonly respawnTextEl = $('respawn-text');
  private readonly timerWrap = $('timer-wrap');
  private readonly timerRing = $('timer-ring');
  private readonly objectiveEl = $('hud-objective');
  private readonly eventsEl = $('hud-events');
  private readonly pointersEl = $('landmark-pointers');
  private pointerSignature = '';
  private readonly nearby: NearbyMarkerLayer;
  private joystickObstacle: NearbyRect | null = null;
  private nearbyLayoutTimer: number | null = null;
  private readonly lbRowsEl = $('lb-rows');
  private readonly growthFill = $('hud-growth-fill');
  private readonly scoreEl = $('hud-score');
  private readonly multEl = $('hud-mult');
  private readonly bestLabelEl = $('hud-best-label');
  private readonly bestEl = $('hud-best');
  private readonly onlineEl = $('hud-online');
  private readonly onlineTextEl = $('hud-online-text');
  private readonly levelEl = $('hud-level');
  private readonly radiusEl = $('hud-radius');
  private readonly nextEl = $('hud-next');
  private readonly timerEl = $('hud-timer');
  private readonly rankMiniEl = $('hud-rank-mini');
  private readonly modeButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('.mode-btn'));
  private readonly muteButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('#btn-mute, #btn-menu-mute, #btn-pause-mute'));
  private readonly pauseMuteLabel = $('pause-mute-label');

  private readonly cache = new Map<string, string>();
  private readonly pointerCache = new Map<string, string>();
  private popupCount = 0;
  private toastTimer: number | null = null;
  private respawnInfo: RespawnInfo | null = null;
  private respawnCountEl: HTMLElement | null = null;
  private powerupSignature = '';
  private muted = false;
  private onlineRttShown: number | null = null;
  private onlineRttShownAt = -Infinity;

  constructor() {
    this.nearby = new NearbyMarkerLayer($('nearby-markers'));
    this.showMenu();
  }

  bindHandlers(handlers: UiHandlers): void {
    $('btn-start').addEventListener('click', () => handlers.onStart());
    $('btn-menu-mute').addEventListener('click', () => handlers.onToggleMute());
    $('btn-mute').addEventListener('click', () => handlers.onToggleMute());
    $('btn-pause-mute').addEventListener('click', () => handlers.onToggleMute());
    $('btn-pause').addEventListener('click', () => handlers.onPause());
    $('btn-resume').addEventListener('click', () => handlers.onResume());
    $('btn-pause-replay').addEventListener('click', () => handlers.onRestart());
    $('btn-pause-home').addEventListener('click', () => handlers.onHome());
    $('btn-again').addEventListener('click', () => handlers.onRestart());
    $('btn-result-home').addEventListener('click', () => handlers.onHome());
    for (const btn of this.modeButtons) {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.mode;
        if (mode === 'race' || mode === 'landmark') handlers.onSelectMode(mode);
      });
    }
  }

  // -----------------------------------------------------------------------
  // Screens
  // -----------------------------------------------------------------------

  showMenu(): void {
    this.app.classList.remove('is-online');
    this.menu.classList.remove('is-hidden');
    this.pause.classList.add('is-hidden');
    this.onlinePause.classList.add('is-hidden');
    this.result.classList.add('is-hidden');
    this.hud.classList.add('is-hidden');
    this.hideJoystick();
    this.clearPopups();
    this.hideToast();
    this.hideRespawn();
    this.clearLandmarkPointers();
    this.clearNearbyMarkers();
    this.invalidateNearbyLayout();
    this.hideOnlineStatus();
  }

  enterGameplay(): void {
    this.app.classList.remove('is-online');
    this.menu.classList.add('is-hidden');
    this.pause.classList.add('is-hidden');
    this.onlinePause.classList.add('is-hidden');
    this.result.classList.add('is-hidden');
    this.hud.classList.remove('is-hidden');
    this.hideJoystick();
    this.clearPopups();
    this.hideToast();
    this.hideRespawn();
    this.clearNearbyMarkers();
    this.invalidateNearbyLayout();
    this.hideOnlineStatus();
    this.cache.clear();
    this.powerupSignature = '';
    this.powerupsEl.innerHTML = '';
    this.pointersEl.innerHTML = '';
    this.pointerSignature = '';
    this.pointerCache.clear();
  }

  /** Enter the live online HUD (lobby overlay hides itself once the server round is running). */
  enterOnlineGameplay(): void {
    this.app.classList.add('is-online');
    this.menu.classList.add('is-hidden');
    this.pause.classList.add('is-hidden');
    this.onlinePause.classList.add('is-hidden');
    this.result.classList.add('is-hidden');
    this.hud.classList.remove('is-hidden');
    this.hideJoystick();
    this.clearPopups();
    this.hideToast();
    this.hideRespawn();
    this.clearLandmarkPointers();
    this.clearNearbyMarkers();
    this.invalidateNearbyLayout();
    this.hideOnlineStatus();
    this.cache.clear();
    this.powerupSignature = '';
    this.powerupsEl.innerHTML = '';
    this.pointersEl.innerHTML = '';
    this.pointerSignature = '';
    this.pointerCache.clear();
  }

  /** Leave online round visuals and return to the single-player backdrop under the lobby. */
  leaveOnlineGameplay(): void {
    this.app.classList.remove('is-online');
    this.onlinePause.classList.add('is-hidden');
    this.pause.classList.add('is-hidden');
    this.result.classList.add('is-hidden');
    this.hud.classList.add('is-hidden');
    this.hideJoystick();
    this.hideRespawn();
    this.clearPopups();
    this.hideToast();
    this.clearLandmarkPointers();
    this.clearNearbyMarkers();
    this.invalidateNearbyLayout();
    this.hideOnlineStatus();
  }

  /** Hide the live HUD while the lobby shows the authoritative online result panel. */
  showOnlineBackdropResult(): void {
    // A refreshed tab can restore directly into an ended match before ever entering the online HUD,
    // so clear every single-player overlay (menu/pause/result) as well.
    this.menu.classList.add('is-hidden');
    this.pause.classList.add('is-hidden');
    this.result.classList.add('is-hidden');
    this.hud.classList.add('is-hidden');
    this.onlinePause.classList.add('is-hidden');
    this.hideJoystick();
    this.hideRespawn();
    this.clearPopups();
    this.clearLandmarkPointers();
    this.clearNearbyMarkers();
    this.invalidateNearbyLayout();
  }

  showOnlinePause(roomCode: string, score: number): void {
    this.menu.classList.add('is-hidden');
    this.pause.classList.add('is-hidden');
    this.result.classList.add('is-hidden');
    this.onlinePauseRoom.textContent = roomCode || '------';
    this.onlinePauseScore.textContent = formatScore(score);
    this.onlinePause.classList.remove('is-hidden');
    this.toastEl.classList.add('is-hidden');
    this.hideJoystick();
    this.clearPopups();
    this.clearNearbyMarkers();
    this.invalidateNearbyLayout();
  }

  hideOnlinePause(): void {
    this.onlinePause.classList.add('is-hidden');
    this.invalidateNearbyLayout();
  }

  isOnlinePauseOpen(): boolean {
    return !this.onlinePause.classList.contains('is-hidden');
  }

  updateOnlineStatus(info: OnlineStatusInfo): void {
    // The room code already sits in the top-left score card; this chip under the ranking card
    // only carries the signal icon + latency (and spectator / reconnect state when relevant).
    const connected = info.connection === 'connected';
    const rawRtt = connected && info.rttMs !== null && Number.isFinite(info.rttMs) ? Math.max(0, Math.round(info.rttMs)) : null;
    if (rawRtt === null) {
      // Never keep an old number across reconnect or missing samples.
      this.onlineRttShown = null;
      this.onlineRttShownAt = -Infinity;
    } else {
      const now = performance.now();
      const firstSample = this.onlineRttShown === null;
      const changed = this.onlineRttShown !== rawRtt;
      // Hold the displayed integer briefly between changes so live RTT jitter stays readable.
      if (firstSample || (changed && now - this.onlineRttShownAt >= 1000)) {
        this.onlineRttShown = rawRtt;
        this.onlineRttShownAt = now;
      }
    }
    const shownRtt = connected ? this.onlineRttShown : null;
    const parts: string[] = [];
    if (info.spectator) parts.push('观战中');
    if (!connected) parts.push('重连中');
    else if (shownRtt !== null) parts.push(`延迟 ${shownRtt} ms`);
    else parts.push('延迟 -- ms');
    const text = parts.join(' · ');
    const tone =
      !connected ? 'reconnecting'
        : shownRtt === null ? 'idle'
          : shownRtt < 80 ? 'low'
            : shownRtt < 150 ? 'mid'
              : 'high';
    // Cache the whole visible state (text + tone + spectator) so unchanged frames skip every DOM write.
    const signature = `${text}\u0000${tone}\u0000${info.spectator ? '1' : '0'}`;
    if (this.setCached('onlineStatus', signature)) {
      this.onlineTextEl.textContent = text;
      for (const state of ['low', 'mid', 'high', 'idle', 'reconnecting']) {
        this.onlineEl.classList.toggle(`is-${state}`, state === tone);
      }
      this.onlineEl.classList.toggle('is-warn', !connected);
      this.onlineEl.classList.toggle('is-spectator', info.spectator);
      this.onlineEl.dataset.tone = tone;
      this.invalidateNearbyLayout();
    }
  }

  hideOnlineStatus(): void {
    this.onlineRttShown = null;
    this.onlineRttShownAt = -Infinity;
    this.cache.delete('onlineStatus');
    this.onlineTextEl.textContent = '';
    for (const state of ['low', 'mid', 'high', 'idle', 'reconnecting', 'is-warn', 'is-spectator']) {
      this.onlineEl.classList.remove(state.startsWith('is-') ? state : `is-${state}`);
    }
    delete this.onlineEl.dataset.tone;
    this.invalidateNearbyLayout();
  }

  showPause(state: SimState): void {
    const player = state.holes.find((h) => h.isHuman);
    $('pause-score').textContent = formatScore(player?.score ?? 0);
    $('pause-time').textContent = formatTime(state.timeLeft);
    this.pause.classList.remove('is-hidden');
    this.hideJoystick();
    this.hud.classList.add('is-hidden');
    this.clearLandmarkPointers();
    this.clearPopups();
    this.clearNearbyMarkers();
    this.invalidateNearbyLayout();
  }

  hidePause(): void {
    this.pause.classList.add('is-hidden');
    this.hud.classList.remove('is-hidden');
    this.invalidateNearbyLayout();
  }

  showResult(result: RoundResult, update: RecordUpdate): void {
    this.pause.classList.add('is-hidden');
    this.hud.classList.add('is-hidden');
    this.hideJoystick();
    this.hideRespawn();
    this.hideToast();
    this.clearLandmarkPointers();
    this.clearNearbyMarkers();
    this.invalidateNearbyLayout();
    this.clearPopups();
    const win = result.outcome === 'win';
    const panel = $('result-panel');
    panel.classList.toggle('is-win', win);
    panel.classList.toggle('is-lose', !win);
    const mode = result.mode;
    const player = result.ranking.find((r) => r.isHuman);
    const top = result.ranking[0];

    if (mode === 'race') {
      $('result-eyebrow').textContent = `争霸赛 · ${ROUND_DURATION.race} 秒`;
      $('result-title').textContent = win ? '全城第一！' : `第 ${result.playerRank} 名`;
      const gap = Math.max(0, top.score - (player?.score ?? 0));
      $('result-sub').textContent = win
        ? top && result.ranking[1]
          ? `领先第二名 ${signed(Math.max(0, top.score - result.ranking[1].score))} 分`
          : '独占鳌头'
        : `冠军 ${top.name} · 还差 ${signed(gap)} 分`;
    } else {
      $('result-eyebrow').textContent = win ? '地标挑战 · 挑战成功' : '地标挑战 · 挑战失败';
      $('result-title').textContent = win ? '地标全吞！' : '挑战失败';
      $('result-sub').textContent = win
        ? `用时 ${formatElapsed(result.elapsed * 1000)} · 三座地标全部吞下`
        : `已吞地标 ${result.landmarksEaten} / 3 · 还差 ${3 - result.landmarksEaten} 座`;
    }

    $('result-score').textContent = formatScore(result.playerScore);
    $('result-best').textContent = formatScore(update.best);
    const newBest = $('result-newbest');
    newBest.classList.toggle('is-hidden', !update.isNewBest);

    const rows: string[] = [];
    result.ranking.forEach((r, i) => {
      const rank = i + 1;
      rows.push(
        `<div class="res-row${r.isHuman ? ' is-me' : ''}" data-rank="${rank}">` +
          `<span class="res-rank">${rank}</span>` +
          `<span class="res-dot" style="--c:${r.colorA}"></span>` +
          `<span class="res-name">${escapeHtml(r.name)}</span>` +
          `<span class="res-score">${formatScore(r.score)}</span>` +
          `</div>`,
      );
    });
    $('result-ranking').innerHTML = rows.join('');
    this.result.classList.remove('is-hidden');
    const btn = $('btn-again');
    btn.textContent = '再来一局';
  }

  setMenuMode(mode: GameMode, records: Records): void {
    for (const btn of this.modeButtons) {
      const active = btn.dataset.mode === mode;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
    this.applyMenuRecords(mode, records);
  }

  applyMenuRecords(mode: GameMode, records: Records): void {
    const rec: ModeRecord = records[mode];
    $('menu-best').textContent = rec.best > 0 ? `本地最佳 ${formatScore(rec.best)} 分` : '本地最佳 --';
    if (mode === 'race') {
      $('menu-wins').textContent = `冠军 ${rec.wins} 次`;
      $('menu-fastest').classList.add('is-hidden');
    } else {
      $('menu-wins').textContent = `通关 ${rec.wins} 次`;
      const fastest = $('menu-fastest');
      if (rec.fastestMs !== null) {
        fastest.textContent = `最快 ${formatElapsed(rec.fastestMs)}`;
        fastest.classList.remove('is-hidden');
      } else {
        fastest.classList.add('is-hidden');
      }
    }
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.app.classList.toggle('is-muted', muted);
    for (const btn of this.muteButtons) {
      btn.setAttribute('aria-label', muted ? '开启声音' : '静音');
      btn.setAttribute('title', muted ? '开启声音' : '静音');
      btn.setAttribute('aria-pressed', muted ? 'true' : 'false');
    }
    this.pauseMuteLabel.textContent = muted ? '声音已关' : '声音开启';
    const onlineMute = document.getElementById('btn-online-mute');
    if (onlineMute) onlineMute.textContent = muted ? '开启声音' : '静音';
  }

  isMuted(): boolean {
    return this.muted;
  }

  // -----------------------------------------------------------------------
  // HUD live values
  // -----------------------------------------------------------------------

  updateHud(state: SimState, records: Records, online: OnlineHudContext | null = null): void {
    const player = state.holes.find((h) => h.isHuman);
    if (!player) return;
    const now = state.now;

    // timer
    const timeText = formatTime(state.timeLeft);
    if (this.setCached('timer', timeText)) this.timerEl.textContent = timeText;
    const progress = Math.max(0, Math.min(1, state.timeLeft / state.duration));
    const ringProgress = `${(progress * 360).toFixed(1)}deg`;
    if (this.setCached('timerRing', ringProgress)) this.timerRing.style.setProperty('--p', ringProgress);
    setClass(this.timerWrap, 'urgent', state.timeLeft <= 10.05 && state.timeLeft > 0);

    // score + best + multiplier tag
    const scoreText = formatScore(player.score);
    if (this.setCached('score', scoreText)) this.scoreEl.textContent = scoreText;
    const bestLabel = online ? '房间' : '本地最佳';
    if (this.setCached('bestLabel', bestLabel)) this.bestLabelEl.textContent = bestLabel;
    const bestText = online ? online.roomCode : formatScore(records[state.mode].best);
    if (this.setCached('best', bestText)) this.bestEl.textContent = bestText;
    const doubleActive = player.doubleUntil > now;
    const mult = bonusMultiplier(doubleActive, state.goldRushActive);
    if (this.setCached('mult', String(mult))) {
      this.multEl.classList.toggle('is-hidden', mult <= 1);
      this.multEl.classList.toggle('x4', mult >= 4);
      this.multEl.textContent = `×${mult}`;
    }

    // growth
    const level = levelForRadius(player.r);
    const info = LEVELS[level];
    const levelText = `Lv.${level + 1} ${info.name}`;
    if (this.setCached('level', levelText)) this.levelEl.textContent = levelText;
    let pct: number;
    let nextText: string;
    if (level >= MAX_LEVEL) {
      pct = 100;
      nextText = '全城通吃！';
    } else {
      const cur = info.min;
      const next = LEVELS[level + 1];
      pct = Math.max(0, Math.min(100, ((player.r - cur) / (next.min - cur)) * 100));
      nextText = `下一阶 · ${next.name}`;
    }
    const growthWidth = `${pct.toFixed(1)}%`;
    if (this.setCached('growth', growthWidth)) this.growthFill.style.width = growthWidth;
    if (this.setCached('radius', String(Math.round(player.r * 10)))) {
      this.radiusEl.textContent = `体型 ${player.r.toFixed(1)}`;
    }
    if (this.setCached('next', nextText)) this.nextEl.textContent = nextText;

    // ranking + leaderboard
    // Online: competition ranking (1 + number of strictly higher scores → ties share a rank, matching
    // the server result rule) and ties are listed by the server's fixed seat order (never local-first).
    // Offline keeps the original single-player ranking unchanged.
    const seatMap = online ? new Map(online.seats.map((seat) => [seat.playerId, seat])) : null;
    let ranked: HoleState[];
    if (online) {
      const seatOf = (id: string): number => seatMap?.get(id)?.seat ?? Number.MAX_SAFE_INTEGER;
      ranked = [...state.holes].sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        const sa = seatOf(a.id);
        const sb = seatOf(b.id);
        if (sa !== sb) return sa - sb;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
    } else {
      ranked = rankHoles(state.holes);
    }
    const onlineRanks = online ? ranked.map((h) => 1 + ranked.reduce((n, o) => n + (o.score > h.score ? 1 : 0), 0)) : null;
    const rankOfIndex = (i: number): number => (onlineRanks ? onlineRanks[i] : i + 1);
    const playerIdx = ranked.findIndex((h) => h.isHuman);
    const rank = playerIdx >= 0 ? rankOfIndex(playerIdx) : 1;
    if (this.setCached('rankMini', String(rank))) this.rankMiniEl.textContent = `第 ${rank} 名`;
    const lbHtml = ranked
      .map((h, i) => {
        const seat = seatMap?.get(h.id);
        const aiTag = seat && (seat.isAiFill || seat.aiControlled) ? '<span class="lb-ai">AI</span>' : '';
        const rowRank = rankOfIndex(i);
        // Nicknames are user-supplied text: always escape before inserting into innerHTML.
        return (
          `<div class="lb-row${h.isHuman ? ' is-me' : ''}${h.alive ? '' : ' is-dead'}" data-rank="${rowRank}" data-hole="${escapeHtml(h.id)}">` +
          `<span class="lb-rank">${rowRank}</span>` +
          `<span class="lb-dot" style="--c:${escapeHtml(h.colorA)}"></span>` +
          `<span class="lb-name">${escapeHtml(h.name)}${aiTag}</span>` +
          `<span class="lb-score">${formatScore(h.score)}</span>` +
          `</div>`
        );
      })
      .join('');
    if (this.setCached('lb', lbHtml)) this.lbRowsEl.innerHTML = lbHtml;

    // landmark objective pill
    if (state.mode === 'landmark') {
      const dots = LANDMARK_IDS.map((id, i) => {
        const done = !state.entities[id].active;
        return `<span class="obj-dot${done ? ' is-done' : ''}">${i + 1}</span>`;
      }).join('');
      const objHtml = `<span class="obj-label">地标</span>${dots}<span class="obj-done-text">${state.landmarksEaten}/3</span>`;
      if (this.setCached('objective', objHtml)) {
        this.objectiveEl.innerHTML = objHtml;
        this.invalidateNearbyLayout();
      }
      setClass(this.objectiveEl, 'is-hidden', false);
    } else {
      if (this.setCached('objective', '')) {
        this.objectiveEl.innerHTML = '';
        this.invalidateNearbyLayout();
      }
      setClass(this.objectiveEl, 'is-hidden', true);
    }

    // rolling event badges
    let badges = '';
    if (state.goldRushActive) {
      const secs = Math.max(0, Math.ceil(state.goldRushEndsAt - now));
      badges += `<span class="event-badge gold">金潮 ×2<i>${secs}s</i></span>`;
    }
    if (online) {
      // Online late objective = the server's three shared gold crates (telegraph 85.05s → spawn 90.05s).
      if (state.mode === 'race' && state.lateWarned && !state.lateSpawned) {
        const secs = Math.max(0, Math.ceil(state.lateSpawnAt - now));
        badges += `<span class="event-badge gold">金箱预告<i>${secs}s</i></span>`;
      } else if (state.mode === 'race' && state.lateSpawned) {
        let remaining = 0;
        for (const id of Object.keys(state.entities)) {
          if (id.startsWith('gold_') && state.entities[id].active) remaining += 1;
        }
        if (remaining > 0) badges += `<span class="event-badge gold">金箱<i>剩 ${remaining}</i></span>`;
      }
    } else if (state.mode === 'race' && state.lateWarned && !state.lateSpawned) {
      const secs = Math.max(0, Math.ceil(state.lateSpawnAt - now));
      badges += `<span class="event-badge drop">空投预告<i>${secs}s</i></span>`;
    } else if (state.mode === 'race' && state.lateSpawned) {
      let remaining = 0;
      for (const id of Object.keys(state.entities)) {
        if ((id.startsWith('cargo_') || id.startsWith('drop_')) && state.entities[id].active) remaining += 1;
      }
      if (remaining > 0) badges += `<span class="event-badge drop">尾盘空投<i>剩 ${remaining}</i></span>`;
    }
    if (player.combo >= 2 && now < player.comboUntil && comboMultiplier(player.combo) >= 2) {
      const cm = comboMultiplier(player.combo);
      badges += `<span class="event-badge combo">连吞 ×${cm}<i>${player.combo} 连</i></span>`;
    }
    if (this.setCached('events', badges)) {
      this.eventsEl.innerHTML = badges;
      this.invalidateNearbyLayout();
    }

    // power-up chips
    const active = PU_ORDER.filter((t) => player[PU_KEYS[t]] > now);
    const sig = active.join(',');
    if (sig !== this.powerupSignature) {
      this.powerupSignature = sig;
      this.invalidateNearbyLayout();
      for (const type of PU_ORDER) {
        this.cache.delete(`puTime:${type}`);
        this.cache.delete(`puBar:${type}`);
      }
      this.powerupsEl.innerHTML = active
        .map(
          (t) =>
            `<div class="powerup-chip ${t}" data-pu="${t}">` +
            `<span class="pu-icon">${PU_ICON[t]}</span>` +
            `<div class="pu-info"><span class="pu-name">${PU_NAME[t]}</span><div class="pu-bar"><span></span></div></div>` +
            `<b class="pu-time"></b>` +
            `</div>`,
        )
        .join('');
    }
    for (const type of active) {
      const chip = this.powerupsEl.querySelector<HTMLElement>(`.powerup-chip[data-pu="${type}"]`);
      if (!chip) continue;
      const remaining = Math.max(0, player[PU_KEYS[type]] - now);
      const timeEl = chip.querySelector<HTMLElement>('.pu-time');
      const barEl = chip.querySelector<HTMLElement>('.pu-bar span');
      const timeText = `${remaining.toFixed(1)}s`;
      if (timeEl && this.setCached(`puTime:${type}`, timeText)) timeEl.textContent = timeText;
      const duration = online ? ONLINE_PU_DURATION[type] : PU_DURATION[type];
      const barWidth = `${Math.min(100, (remaining / duration) * 100).toFixed(1)}%`;
      if (barEl && this.setCached(`puBar:${type}`, barWidth)) barEl.style.width = barWidth;
    }

    // respawn banner countdown
    if (online) {
      if (player.alive) {
        if (this.respawnInfo) this.hideRespawn();
      } else {
        const respawnAt = player.respawnAt;
        if (Number.isFinite(respawnAt) && respawnAt > 0) {
          // Refresh / full-snapshot reconnect during death does not replay playerDeath, and a same-round
          // reconnect may find a second death: sync to the latest authoritative respawnAt with a neutral
          // countdown, never carrying over an earlier killer/penalty or stale deadline.
          if (!this.respawnInfo || this.respawnInfo.respawnAt !== respawnAt) this.showRespawnNeutral(respawnAt);
          const info = this.respawnInfo;
          if (info) {
            const left = Math.max(0, info.respawnAt - now);
            if (this.respawnCountEl) {
              const leftText = `${left.toFixed(1)}s`;
              if (this.setCached('respawnTime', leftText)) this.respawnCountEl.textContent = leftText;
            }
          }
        } else if (this.respawnInfo) {
          this.hideRespawn();
        }
      }
    } else if (this.respawnInfo) {
      if (player.alive) {
        this.hideRespawn();
      } else {
        const left = Math.max(0, this.respawnInfo.respawnAt - now);
        if (this.respawnCountEl) {
          const leftText = `${left.toFixed(1)}s`;
          if (this.setCached('respawnTime', leftText)) this.respawnCountEl.textContent = leftText;
        }
      }
    }
  }

  /** Edge pointers for landmarks that are currently outside the camera view. */
  updateLandmarkPointers(items: Array<{ index: number; x: number; y: number; angle: number; distance: number }>): void {
    const sig = items.map((i) => i.index).join(',');
    if (sig !== this.pointerSignature) {
      this.pointerSignature = sig;
      this.pointerCache.clear();
      this.pointersEl.innerHTML = items
        .map(
          (i) =>
            `<div class="lm-pointer" data-lm="${i.index}">` +
            `<span class="lm-arrow"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l7 10h-4v7H9v-7H5z" fill="currentColor"/></svg></span>` +
            `<span class="lm-num">${i.index + 1}</span>` +
            `<span class="lm-dist"></span>` +
            `</div>`,
        )
        .join('');
    }
    const narrow = window.innerWidth <= 760;
    const arrowOff = narrow ? 25 : 29;
    const distOff = narrow ? 25 : 31;
    for (const item of items) {
      const el = this.pointersEl.querySelector<HTMLElement>(`.lm-pointer[data-lm="${item.index}"]`);
      if (!el) continue;
      const left = `${item.x.toFixed(1)}px`;
      if (this.setPointerCached(`left:${item.index}`, left)) el.style.left = left;
      const top = `${item.y.toFixed(1)}px`;
      if (this.setPointerCached(`top:${item.index}`, top)) el.style.top = top;
      const arrow = el.querySelector<HTMLElement>('.lm-arrow');
      const dist = el.querySelector<HTMLElement>('.lm-dist');
      const ry = Math.sin(((item.angle - 90) * Math.PI) / 180);
      if (arrow) {
        const rad = ((item.angle - 90) * Math.PI) / 180;
        const ox = Math.cos(rad) * arrowOff;
        const oy = Math.sin(rad) * arrowOff;
        const transform = `translate(-50%, -50%) translate(${ox.toFixed(1)}px, ${oy.toFixed(1)}px) rotate(${item.angle.toFixed(1)}deg)`;
        if (this.setPointerCached(`arrow:${item.index}`, transform)) arrow.style.transform = transform;
      }
      if (dist) {
        const distText = `${Math.max(1, Math.round(item.distance))}m`;
        if (this.setPointerCached(`dist:${item.index}`, distText)) dist.textContent = distText;
        // Keep the distance tag on the opposite side of the arrow so the two never overlap.
        const dy = ry > 0.28 ? -distOff : distOff;
        const distTransform = `translate(-50%, -50%) translateY(${dy}px)`;
        if (this.setPointerCached(`distT:${item.index}`, distTransform)) dist.style.transform = distTransform;
      }
    }
  }

  clearLandmarkPointers(): void {
    if (this.pointerSignature !== '') {
      this.pointerSignature = '';
      this.pointerCache.clear();
      this.pointersEl.innerHTML = '';
    }
  }

  /**
   * Cache HUD obstacle geometry again on the next nearby-pointer update (never per-frame).
   * HUD badges/chips pop in with a short CSS scale/translate animation, so schedule one
   * deferred re-measure after the animation settles instead of polling per frame.
   */
  invalidateNearbyLayout(): void {
    this.nearby.invalidateLayout();
    if (typeof window === 'undefined') return;
    if (this.nearbyLayoutTimer !== null) window.clearTimeout(this.nearbyLayoutTimer);
    this.nearbyLayoutTimer = window.setTimeout(() => {
      this.nearbyLayoutTimer = null;
      this.nearby.invalidateLayout();
    }, 380);
  }

  /** Update nearby off-screen player arrows (call after renderer.sync so the camera/matrices are live). */
  updateNearbyMarkers(input: NearbyUpdateInput): void {
    this.nearby.update(input, this.joystickObstacle);
  }

  /** Remove every nearby pointer (round state changes, pause, death, result, leave, single-player). */
  clearNearbyMarkers(): void {
    this.nearby.clear();
  }

  private setCached(key: string, value: string): boolean {
    if (this.cache.get(key) === value) return false;
    this.cache.set(key, value);
    return true;
  }

  private setPointerCached(key: string, value: string): boolean {
    if (this.pointerCache.get(key) === value) return false;
    this.pointerCache.set(key, value);
    return true;
  }

  // -----------------------------------------------------------------------
  // Respawn banner
  // -----------------------------------------------------------------------

  showRespawn(killerName: string, penalty: number, respawnAt: number): void {
    this.respawnInfo = { killerName, penalty, respawnAt };
    this.respawnTextEl.innerHTML =
      `被 <b>${escapeHtml(killerName)}</b> 吞掉` +
      (penalty > 0 ? ` <span class="respawn-pen">-${formatScore(penalty)}</span>` : '') +
      ` · <em>0.0s</em> 后重生`;
    this.cache.delete('respawnTime');
    this.respawnCountEl = this.respawnTextEl.querySelector('em');
    this.respawnEl.classList.remove('is-hidden');
    this.invalidateNearbyLayout();
  }

  /** Neutral restart countdown restored from authoritative state (no killer name, no penalty). */
  private showRespawnNeutral(respawnAt: number): void {
    this.respawnInfo = { killerName: '', penalty: 0, respawnAt };
    this.respawnTextEl.innerHTML = '重生中 · <em>0.0s</em> 后重生';
    this.cache.delete('respawnTime');
    this.respawnCountEl = this.respawnTextEl.querySelector('em');
    this.respawnEl.classList.remove('is-hidden');
    this.invalidateNearbyLayout();
  }

  hideRespawn(): void {
    this.respawnInfo = null;
    this.cache.delete('respawnTime');
    this.respawnCountEl = null;
    this.respawnEl.classList.add('is-hidden');
    this.invalidateNearbyLayout();
  }

  // -----------------------------------------------------------------------
  // Toasts, floating popups
  // -----------------------------------------------------------------------

  toast(text: string, variant = '', duration = 1700): void {
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    this.toastEl.classList.add('is-hidden');
    // restart the pop animation every time
    void this.toastEl.offsetWidth;
    this.toastEl.className = `toast${variant ? ` ${variant}` : ''}`;
    this.toastEl.textContent = text;
    this.invalidateNearbyLayout();
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.classList.add('is-hidden');
      this.toastTimer = null;
      this.invalidateNearbyLayout();
    }, duration);
  }

  hideToast(): void {
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    this.toastEl.classList.add('is-hidden');
    this.invalidateNearbyLayout();
  }

  private clampPopup(x: number, y: number): { x: number; y: number } {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const minY = vw <= 760 ? 156 : 182;
    return {
      x: Math.max(96, Math.min(vw - 96, x)),
      y: Math.max(minY, Math.min(vh - 118, y)),
    };
  }

  private appendPopup(el: HTMLElement, x: number, y: number, ttlMs: number): void {
    const p = this.clampPopup(x, y);
    el.style.left = `${p.x.toFixed(1)}px`;
    el.style.top = `${p.y.toFixed(1)}px`;
    this.fxLayer.appendChild(el);
    this.popupCount += 1;
    while (this.fxLayer.children.length > 26) {
      this.fxLayer.firstElementChild?.remove();
      this.popupCount = Math.max(0, this.popupCount - 1);
    }
    const cleanup = () => {
      if (el.parentElement === this.fxLayer) {
        el.remove();
        this.popupCount = Math.max(0, this.popupCount - 1);
      }
    };
    el.addEventListener('animationend', cleanup, { once: true });
    window.setTimeout(cleanup, ttlMs + 260);
  }

  popupScore(x: number, y: number, points: number, opts: { multiplier?: number; combo?: number; kind?: string; rise?: number } = {}): void {
    const mult = opts.multiplier ?? 1;
    const combo = opts.combo ?? 0;
    const tier = points >= 400 || mult >= 4 ? 'tier-3' : points >= 55 || mult >= 2 || opts.kind === 'landmark' ? 'tier-2' : 'tier-1';
    let tag = '';
    if (mult > 1) tag = `×${mult}`;
    else if (combo >= 2 && comboMultiplier(combo) >= 2) tag = `连吞 ×${comboMultiplier(combo)}`;
    if (opts.kind === 'landmark') tag = tag ? `${tag} · 地标` : '地标';
    if (opts.kind === 'gold') tag = tag ? `${tag} · 金潮` : '金潮';
    if (opts.kind === 'gold_online') tag = tag ? `${tag} · 金箱` : '金箱';
    const el = document.createElement('div');
    el.className = `popup score ${tier}`;
    el.style.setProperty('--dur', '1.05s');
    el.style.setProperty('--rise', `${opts.rise ?? 82}px`);
    el.innerHTML = `<span class="popup-main">+${formatScore(points)}</span>${tag ? `<span class="popup-tag">${tag}</span>` : ''}`;
    this.appendPopup(el, x, y, 1080);
  }

  popupPickup(x: number, y: number, type: PickupType, duration: number, who?: string): void {
    const el = document.createElement('div');
    el.className = `popup pickup ${type}`;
    el.style.setProperty('--dur', '0.95s');
    el.style.setProperty('--rise', '66px');
    const label = who ? `${who} · ${PU_NAME[type]} ${duration.toFixed(1)}s` : `${PU_NAME[type]} ${duration.toFixed(1)}s`;
    el.innerHTML = `<span class="popup-main">${escapeHtml(label)}</span>`;
    this.appendPopup(el, x, y, 980);
  }

  popupBump(x: number, y: number, text = '体型不足'): void {
    const el = document.createElement('div');
    el.className = 'popup-bump';
    el.textContent = text;
    this.appendPopup(el, x, y, 880);
  }

  clearPopups(): void {
    this.fxLayer.replaceChildren();
    this.popupCount = 0;
  }

  // -----------------------------------------------------------------------
  // Virtual joystick
  // -----------------------------------------------------------------------

  setJoystick(frame: JoystickFrame): void {
    if (!frame.active) {
      setClass(this.joystickEl, 'is-hidden', true);
      this.joystickObstacle = null;
      return;
    }
    setClass(this.joystickEl, 'is-hidden', false);
    // #joy-base is 116x116 centered on (startX, startY) via CSS margins; keep arrows clear of it.
    this.joystickObstacle = {
      left: frame.startX - 58,
      top: frame.startY - 58,
      right: frame.startX + 58,
      bottom: frame.startY + 58,
    };
    const left = `${frame.startX}px`;
    if (this.setCached('joyLeft', left)) this.joyBase.style.left = left;
    const top = `${frame.startY}px`;
    if (this.setCached('joyTop', top)) this.joyBase.style.top = top;
    if (this.setCached('joyWidth', '116px')) this.joyBase.style.width = '116px';
    if (this.setCached('joyHeight', '116px')) this.joyBase.style.height = '116px';
    const knob = `translate(${(frame.knobX - frame.startX).toFixed(1)}px, ${(frame.knobY - frame.startY).toFixed(1)}px)`;
    if (this.setCached('joyKnob', knob)) this.joyKnob.style.transform = knob;
    const borderColor = frame.pointerType === 'mouse' ? 'rgba(255,255,255,0.42)' : 'rgba(255,255,255,0.72)';
    if (this.setCached('joyBorder', borderColor)) this.joyBase.style.borderColor = borderColor;
  }

  hideJoystick(): void {
    setClass(this.joystickEl, 'is-hidden', true);
    this.joystickObstacle = null;
  }
}

export { MODE_LABEL, PU_DURATION };
