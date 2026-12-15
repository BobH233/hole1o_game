import type { GameMode, HoleState, PickupType, RoundResult, SimState } from './sim/types';
import {
  MAGNET_DURATION,
  BOOST_DURATION,
  DOUBLE_DURATION,
  LEVELS,
  MAX_LEVEL,
  ROUND_DURATION,
  comboMultiplier,
  levelForRadius,
} from './sim/constants';
import { ENTITY_DEF_MAP, HOLE_DEFS, LANDMARK_IDS } from './sim/layout';
import { formatElapsed, formatScore, formatTime, type ModeRecord, type RecordUpdate, type Records } from './records';
import type { JoystickFrame } from './input';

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
const HOLE_NAME = Object.fromEntries(HOLE_DEFS.map((h) => [h.id, h.name]));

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

export class GameUI {
  private readonly app = $('app');
  private readonly hud = $('hud');
  private readonly menu = $('screen-menu');
  private readonly pause = $('screen-pause');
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
  private readonly lbRowsEl = $('lb-rows');
  private readonly growthFill = $('hud-growth-fill');
  private readonly scoreEl = $('hud-score');
  private readonly multEl = $('hud-mult');
  private readonly bestEl = $('hud-best');
  private readonly levelEl = $('hud-level');
  private readonly radiusEl = $('hud-radius');
  private readonly nextEl = $('hud-next');
  private readonly timerEl = $('hud-timer');
  private readonly rankMiniEl = $('hud-rank-mini');
  private readonly modeButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('.mode-btn'));
  private readonly muteButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('#btn-mute, #btn-menu-mute, #btn-pause-mute'));
  private readonly pauseMuteLabel = $('pause-mute-label');

  private readonly cache = new Map<string, string>();
  private popupCount = 0;
  private toastTimer: number | null = null;
  private respawnInfo: RespawnInfo | null = null;
  private respawnCountEl: HTMLElement | null = null;
  private powerupSignature = '';
  private muted = false;

  constructor() {
    const h = this.hud;
    void h;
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
    this.menu.classList.remove('is-hidden');
    this.pause.classList.add('is-hidden');
    this.result.classList.add('is-hidden');
    this.hud.classList.add('is-hidden');
    this.hideJoystick();
    this.clearPopups();
    this.hideToast();
    this.hideRespawn();
    this.clearLandmarkPointers();
  }

  enterGameplay(): void {
    this.menu.classList.add('is-hidden');
    this.pause.classList.add('is-hidden');
    this.result.classList.add('is-hidden');
    this.hud.classList.remove('is-hidden');
    this.hideJoystick();
    this.clearPopups();
    this.hideToast();
    this.hideRespawn();
    this.cache.clear();
    this.powerupSignature = '';
    this.powerupsEl.innerHTML = '';
    this.pointersEl.innerHTML = '';
    this.pointerSignature = '';
  }

  showPause(state: SimState): void {
    const player = state.holes.find((h) => h.isHuman);
    $('pause-score').textContent = formatScore(player?.score ?? 0);
    $('pause-time').textContent = formatTime(state.timeLeft);
    this.pause.classList.remove('is-hidden');
    this.hideJoystick();
    this.hud.classList.add('is-hidden');
    this.clearLandmarkPointers();
  }

  hidePause(): void {
    this.pause.classList.add('is-hidden');
    this.hud.classList.remove('is-hidden');
  }

  showResult(result: RoundResult, update: RecordUpdate): void {
    this.pause.classList.add('is-hidden');
    this.hud.classList.add('is-hidden');
    this.hideJoystick();
    this.hideRespawn();
    this.hideToast();
    this.clearLandmarkPointers();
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
          `<span class="res-name">${r.name}</span>` +
          `<span class="res-score">${formatScore(r.score)}</span>` +
          `</div>`,
      );
    });
    $('result-ranking').innerHTML = rows.join('');
    this.result.classList.remove('is-hidden');
    const btn = $('btn-again');
    btn.textContent = '再来一局';
  }

  toggleHomeButtonLabel(): void {
    // reserved for future mode-specific copy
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
  }

  isMuted(): boolean {
    return this.muted;
  }

  // -----------------------------------------------------------------------
  // HUD live values
  // -----------------------------------------------------------------------

  updateHud(state: SimState, records: Records): void {
    const player = state.holes.find((h) => h.isHuman);
    if (!player) return;
    const now = state.now;

    // timer
    const timeText = formatTime(state.timeLeft);
    if (this.setCached('timer', timeText)) this.timerEl.textContent = timeText;
    const progress = Math.max(0, Math.min(1, state.timeLeft / state.duration));
    this.timerRing.style.setProperty('--p', `${(progress * 360).toFixed(1)}deg`);
    this.timerWrap.classList.toggle('urgent', state.timeLeft <= 10.05 && state.timeLeft > 0);

    // score + best + multiplier tag
    const scoreText = formatScore(player.score);
    if (this.setCached('score', scoreText)) this.scoreEl.textContent = scoreText;
    const bestText = formatScore(records[state.mode].best);
    if (this.setCached('best', bestText)) this.bestEl.textContent = bestText;
    const doubleActive = player.doubleUntil > now;
    const mult = (doubleActive ? 2 : 1) * (state.goldRushActive ? 2 : 1);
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
    this.growthFill.style.width = `${pct.toFixed(1)}%`;
    if (this.setCached('radius', String(Math.round(player.r * 10)))) {
      this.radiusEl.textContent = `体型 ${player.r.toFixed(1)}`;
    }
    if (this.setCached('next', nextText)) this.nextEl.textContent = nextText;

    // ranking + leaderboard
    const ranked = rankHoles(state.holes);
    const rank = ranked.findIndex((h) => h.isHuman) + 1;
    if (this.setCached('rankMini', String(rank))) this.rankMiniEl.textContent = `第 ${rank} 名`;
    const lbHtml = ranked
      .map((h, i) => {
        return (
          `<div class="lb-row${h.isHuman ? ' is-me' : ''}${h.alive ? '' : ' is-dead'}" data-rank="${i + 1}">` +
          `<span class="lb-rank">${i + 1}</span>` +
          `<span class="lb-dot" style="--c:${h.colorA}"></span>` +
          `<span class="lb-name">${h.name}</span>` +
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
      if (this.setCached('objective', objHtml)) this.objectiveEl.innerHTML = objHtml;
      this.objectiveEl.classList.remove('is-hidden');
    } else {
      if (this.setCached('objective', '')) this.objectiveEl.innerHTML = '';
      this.objectiveEl.classList.add('is-hidden');
    }

    // rolling event badges
    let badges = '';
    if (state.goldRushActive) {
      const secs = Math.max(0, Math.ceil(state.goldRushEndsAt - now));
      badges += `<span class="event-badge gold">金潮 ×2<i>${secs}s</i></span>`;
    }
    if (player.combo >= 2 && now < player.comboUntil) {
      const cm = comboMultiplier(player.combo);
      badges += `<span class="event-badge combo">连吞 ×${cm}<i>${player.combo} 连</i></span>`;
    }
    if (this.setCached('events', badges)) this.eventsEl.innerHTML = badges;

    // power-up chips
    const active = PU_ORDER.filter((t) => player[PU_KEYS[t]] > now);
    const sig = active.join(',');
    if (sig !== this.powerupSignature) {
      this.powerupSignature = sig;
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
      if (timeEl) timeEl.textContent = `${remaining.toFixed(1)}s`;
      if (barEl) barEl.style.width = `${Math.min(100, (remaining / PU_DURATION[type]) * 100).toFixed(1)}%`;
    }

    // respawn banner countdown
    if (this.respawnInfo) {
      if (player.alive) {
        this.hideRespawn();
      } else {
        const left = Math.max(0, this.respawnInfo.respawnAt - now);
        if (this.respawnCountEl) this.respawnCountEl.textContent = `${left.toFixed(1)}s`;
      }
    }
  }

  /** Edge pointers for landmarks that are currently outside the camera view. */
  updateLandmarkPointers(items: Array<{ index: number; x: number; y: number; angle: number; distance: number }>): void {
    const sig = items.map((i) => i.index).join(',');
    if (sig !== this.pointerSignature) {
      this.pointerSignature = sig;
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
    for (const item of items) {
      const el = this.pointersEl.querySelector<HTMLElement>(`.lm-pointer[data-lm="${item.index}"]`);
      if (!el) continue;
      el.style.left = `${item.x.toFixed(1)}px`;
      el.style.top = `${item.y.toFixed(1)}px`;
      const arrow = el.querySelector<HTMLElement>('.lm-arrow');
      if (arrow) arrow.style.transform = `rotate(${item.angle.toFixed(1)}deg)`;
      const dist = el.querySelector<HTMLElement>('.lm-dist');
      if (dist) dist.textContent = `${Math.max(1, Math.round(item.distance))}m`;
    }
  }

  clearLandmarkPointers(): void {
    if (this.pointerSignature !== '') {
      this.pointerSignature = '';
      this.pointersEl.innerHTML = '';
    }
  }

  private setCached(key: string, value: string): boolean {
    if (this.cache.get(key) === value) return false;
    this.cache.set(key, value);
    return true;
  }

  // -----------------------------------------------------------------------
  // Respawn banner
  // -----------------------------------------------------------------------

  showRespawn(killerName: string, penalty: number, respawnAt: number): void {
    this.respawnInfo = { killerName, penalty, respawnAt };
    this.respawnTextEl.innerHTML =
      `被 <b>${killerName}</b> 吞掉` +
      (penalty > 0 ? ` <span class="respawn-pen">-${formatScore(penalty)}</span>` : '') +
      ` · <em>0.0s</em> 后重生`;
    this.respawnCountEl = this.respawnTextEl.querySelector('em');
    this.respawnEl.classList.remove('is-hidden');
  }

  hideRespawn(): void {
    this.respawnInfo = null;
    this.respawnCountEl = null;
    this.respawnEl.classList.add('is-hidden');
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
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.classList.add('is-hidden');
      this.toastTimer = null;
    }, duration);
  }

  hideToast(): void {
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    this.toastEl.classList.add('is-hidden');
  }

  private clampPopup(x: number, y: number): { x: number; y: number } {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const minY = vw <= 760 ? 156 : 182;
    return {
      x: Math.max(64, Math.min(vw - 64, x)),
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
    const el = document.createElement('div');
    el.className = `popup score ${tier}`;
    el.style.setProperty('--dur', '1.05s');
    el.style.setProperty('--rise', `${opts.rise ?? 82}px`);
    el.innerHTML = `<span class="popup-main">+${formatScore(points)}</span>${tag ? `<span class="popup-tag">${tag}</span>` : ''}`;
    this.appendPopup(el, x, y, 1080);
  }

  popupPickup(x: number, y: number, type: PickupType, duration: number): void {
    const el = document.createElement('div');
    el.className = `popup pickup ${type}`;
    el.style.setProperty('--dur', '0.95s');
    el.style.setProperty('--rise', '66px');
    el.innerHTML = `<span class="popup-main">${PU_NAME[type]} ${duration}s</span>`;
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
      this.joystickEl.classList.add('is-hidden');
      return;
    }
    this.joystickEl.classList.remove('is-hidden');
    this.joyBase.style.left = `${frame.startX}px`;
    this.joyBase.style.top = `${frame.startY}px`;
    this.joyBase.style.width = '116px';
    this.joyBase.style.height = '116px';
    this.joyKnob.style.transform = `translate(${(frame.knobX - frame.startX).toFixed(1)}px, ${(frame.knobY - frame.startY).toFixed(1)}px)`;
    this.joyBase.style.borderColor = frame.pointerType === 'mouse' ? 'rgba(255,255,255,0.42)' : 'rgba(255,255,255,0.72)';
  }

  hideJoystick(): void {
    this.joystickEl.classList.add('is-hidden');
  }

  setHelpText(_kind: string): void {
    // Hook kept for future onboarding; not used to keep the HUD uncluttered.
  }
}

export { MODE_LABEL, PU_DURATION };
