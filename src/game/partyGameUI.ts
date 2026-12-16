import './partyGameUI.css';
import { sanitizeDiceValues } from './partyDice';
import { DiceScene, type G01SyncOptions, type G01Target } from './partyDiceView';
import type {
  GameId,
  PartyAction,
  PartyChoice,
  PartyGame,
  PartyPlayer,
  PartyQuestion,
  PartyResult,
} from '../../shared/party';

type Phase = 'rolling' | 'pre' | 'open' | 'closed' | 'results' | 'cancelled';

interface GameMeta {
  name: string;
  glyph: string;
  fallbackPrompt: string;
}

const GAME_META: Record<GameId, GameMeta> = {
  G01: { name: '三枚六面骰', glyph: '骰', fallbackPrompt: '自动摇骰，总点数最大者获胜' },
  G02: { name: '英语四/六级词义', glyph: '词', fallbackPrompt: '选出正确的词义' },
  G03: { name: '少数派', glyph: '少', fallbackPrompt: '秘密选择 A 或 B' },
  G04: { name: '默契数字', glyph: '数', fallbackPrompt: '选择一个 1–6 的整数' },
  G05: { name: '消失的街角', glyph: '寻', fallbackPrompt: '记住街角的六个物件' },
  G06: { name: '一口能吞吗', glyph: '吞', fallbackPrompt: '选出能吞下的最大一件' },
  G07: { name: '金箱追踪', glyph: '追', fallbackPrompt: '盯紧金箱，它会换位' },
  G08: { name: '瓜分夜市', glyph: '市', fallbackPrompt: '秘密选一条小吃街' },
  G09: { name: '猜拳擂台', glyph: '拳', fallbackPrompt: '秘密出拳：石头、剪刀或布' },
  G11: { name: '黑洞拍卖', glyph: '拍', fallbackPrompt: '秘密出价 1–5' },
  G12: { name: '逃离塌方', glyph: '逃', fallbackPrompt: '选出能安全到达的出口' },
};

const FALLBACK_META: GameMeta = { name: '派对小游戏', glyph: '玩', fallbackPrompt: '请选择' };

const PLAYER_COLORS = ['#ff4f93', '#1faee0', '#f5a21f', '#2cbf88', '#8b6cff', '#ff7748', '#49b6f5', '#e56bc6'];
const TEXT_TONES = ['tone-0', 'tone-1', 'tone-2', 'tone-3', 'tone-4', 'tone-5'];

const G12_NODES: Array<[number, number]> = [
  [170, 184],
  [58, 122],
  [170, 112],
  [282, 122],
  [58, 38],
  [170, 30],
  [282, 38],
];
const G12_EXIT_LABELS = ['A', 'B', 'C'];

const SECRET_GAMES: ReadonlySet<GameId> = new Set<GameId>(['G03', 'G04', 'G07', 'G08', 'G09', 'G11']);

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function svgEl(tag: string, attrs?: Record<string, string | number>): SVGElement {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  }
  return node;
}

function hashString(value: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 15;
  h = Math.imul(h, 2246822519);
  h ^= h >>> 13;
  return h >>> 0;
}

function colorForPlayer(playerId: string): string {
  return PLAYER_COLORS[hashString(playerId || 'player') % PLAYER_COLORS.length];
}

function firstChar(value: string): string {
  const trimmed = (value || '').trim();
  if (!trimmed) return '玩';
  return Array.from(trimmed)[0] || '玩';
}

function formatDelta(delta: number): string {
  const n = Number.isFinite(delta) ? Math.round(delta) : 0;
  if (n > 0) return `+${n}`;
  return String(n);
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return '0';
  if (Number.isInteger(value)) return String(value);
  return String(Math.round(value * 10) / 10);
}

function dieFace(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return clamp(Math.round(value), 1, 6);
}

function createDie(className: string): HTMLDivElement {
  const die = el('div', className);
  for (let i = 0; i < 7; i++) die.appendChild(el('span', 'pg-pip'));
  die.dataset.face = '1';
  return die;
}

function resolveG01Target(game: PartyGame, selfId: string): G01Target | null {
  const results = Array.isArray(game.results) ? game.results : [];
  if (results.length === 0) return null;
  const players = Array.isArray(game.players) ? game.players : [];
  const nameOf = (playerId: string): string => {
    const found = players.find((p) => p.playerId === playerId);
    return found ? found.name || found.playerId : playerId;
  };
  const rolled = results.filter((r) => sanitizeDiceValues(r.dice) !== null);
  if (rolled.length === 0) return null;
  const selfResult = selfId ? rolled.find((r) => r.playerId === selfId) : undefined;
  if (selfResult) {
    const dice = sanitizeDiceValues(selfResult.dice)!;
    return { playerId: selfResult.playerId, name: nameOf(selfResult.playerId), dice, isSelf: true };
  }
  // 观战或无本人成绩时明确跟随一名玩家（优先胜者，其次首位有效成绩）。
  const followed = rolled.find((r) => r.won) ?? rolled[0];
  const dice = sanitizeDiceValues(followed.dice)!;
  return { playerId: followed.playerId, name: nameOf(followed.playerId), dice, isSelf: false };
}

function choiceFallback(game: PartyGame): PartyChoice[] {
  switch (game.game) {
    case 'G02':
      return ['A', 'B', 'C', 'D'].map((id) => ({ id, label: id }));
    case 'G03':
      return [
        { id: 'A', label: 'A' },
        { id: 'B', label: 'B' },
      ];
    case 'G04':
      return [1, 2, 3, 4, 5, 6].map((n) => ({ id: String(n), label: String(n) }));
    case 'G05':
      return ['A', 'B', 'C', 'D'].map((id) => ({ id, label: id }));
    case 'G06':
      return ['A', 'B', 'C', 'D'].map((id) => ({ id, label: id }));
    case 'G07':
      return ['0', '1', '2'].map((id) => ({ id, label: `${Number(id) + 1} 号箱` }));
    case 'G08':
      return [
        { id: 'A', label: 'A 街' },
        { id: 'B', label: 'B 街' },
        { id: 'C', label: 'C 街' },
      ];
    case 'G09':
      return [
        { id: 'rock', label: '石头' },
        { id: 'scissors', label: '剪刀' },
        { id: 'paper', label: '布' },
      ];
    case 'G11':
      return [1, 2, 3, 4, 5].map((n) => ({ id: String(n), label: String(n) }));
    case 'G12':
      return [
        { id: '4', label: '出口 A' },
        { id: '5', label: '出口 B' },
        { id: '6', label: '出口 C' },
      ];
    default:
      return [];
  }
}

function choicesFor(game: PartyGame): PartyChoice[] {
  const list = game.question?.choices;
  if (Array.isArray(list) && list.length > 0) return list;
  return choiceFallback(game);
}

function resolvePhase(game: PartyGame, nowMs: number): Phase {
  if (game.cancelled) return 'cancelled';
  if (Array.isArray(game.results)) return 'results';
  if (game.game === 'G01') {
    const rollEnd = game.deadlineMs > game.startMs ? Math.min(game.startMs + 1500, game.deadlineMs) : game.startMs + 1500;
    return nowMs < rollEnd ? 'rolling' : 'closed';
  }
  if (nowMs < game.openMs || (game.game === 'G05' && !game.question.choices.length)) return 'pre';
  if (nowMs < game.deadlineMs) return 'open';
  return 'closed';
}

function isParticipant(game: PartyGame, selfId: string): boolean {
  const id = selfId || '';
  return game.players.some((p) => p.playerId === id);
}

function choiceLabel(game: PartyGame, id: string): string {
  if (game.game === 'G07') {
    const n = Number(id);
    if (Number.isInteger(n) && n >= 0 && n < 3) {
      const found = choicesFor(game).find((c) => c.id === id);
      return found ? found.label : `第 ${n + 1} 个箱子`;
    }
  }
  if (game.game === 'G12') {
    if (id === 'A' || id === 'B' || id === 'C') return `出口 ${id}`;
    if (id === '4' || id === '5' || id === '6') return `出口 ${G12_EXIT_LABELS[Number(id) - 4]}`;
  }
  const found = choicesFor(game).find((c) => c.id === id);
  if (found) return found.label;
  return id;
}

function createRenderKey(game: PartyGame, phase: Phase, locked: string, pending: string): string {
  const q: PartyQuestion = game.question || ({} as PartyQuestion);
  const choices = Array.isArray(q.choices) ? q.choices : [];
  const items = Array.isArray(q.items) ? q.items : [];
  const swaps = Array.isArray(q.swaps) ? q.swaps : [];
  const roads = Array.isArray(q.roads) ? q.roads : [];
  const players = Array.isArray(game.players) ? game.players : [];
  const results = Array.isArray(game.results) ? game.results : [];
  return [
    game.id,
    game.game,
    phase,
    locked,
    pending,
    game.answer ?? '',
    game.cancelled ? '1' : '0',
    game.startMs,
    game.openMs,
    game.deadlineMs,
    game.closeMs,
    q.title ?? '',
    q.prompt ?? '',
    q.radius ?? '',
    q.goldIndex ?? '',
    items.join('\u0001'),
    swaps.map((s) => `${s[0]},${s[1]}`).join(';'),
    roads.map((r) => `${r.from},${r.to},${r.blocked ? 1 : 0}`).join(';'),
    choices.map((c) => `${c.id}\u0002${c.label}\u0002${c.size ?? ''}`).join('\u0003'),
    players.map((p) => `${p.playerId}\u0002${p.name}\u0002${p.score}`).join('\u0003'),
    results
      .map((r) => `${r.playerId}\u0002${r.choice ?? ''}\u0002${r.dice ? r.dice.join(',') : ''}\u0002${r.delta}\u0002${r.won ? 1 : 0}`)
      .join('\u0003'),
  ].join('\u0004');
}

interface G07Frame {
  positions: number[];
  hops: number[];
  goldIndex: number;
  goldVisible: boolean;
  finalGoldPos: number;
}

function computeG07Frame(game: PartyGame, nowMs: number): G07Frame {
  const q = game.question;
  const rawSwaps = Array.isArray(q?.swaps) ? q.swaps : [];
  const swaps: Array<[number, number]> = [];
  for (const pair of rawSwaps) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const a = Number(pair[0]);
    const b = Number(pair[1]);
    if (!Number.isInteger(a) || !Number.isInteger(b)) continue;
    if (a < 0 || a > 2 || b < 0 || b > 2) continue;
    swaps.push([a, b]);
  }
  const rawGold = Number(q?.goldIndex);
  const goldIndex = Number.isInteger(rawGold) && rawGold >= 0 && rawGold <= 2 ? rawGold : 0;

  const positions = [0, 1, 2];
  const boxAtPos = [0, 1, 2];
  const hops = [0, 0, 0];
  const applySwap = (pair: [number, number]): void => {
    const [a, b] = pair;
    if (a === b) return;
    const boxA = boxAtPos[a];
    const boxB = boxAtPos[b];
    boxAtPos[a] = boxB;
    boxAtPos[b] = boxA;
    positions[boxA] = b;
    positions[boxB] = a;
  };

  const holdEnd = game.startMs + 1000;
  let swapEnd = game.openMs;
  if (!(swapEnd > holdEnd + 100)) swapEnd = holdEnd + 2500;
  const goldVisible = nowMs < holdEnd;

  if (swaps.length > 0 && nowMs > holdEnd) {
    if (nowMs >= swapEnd) {
      for (const swap of swaps) applySwap(swap);
    } else {
      const span = (swapEnd - holdEnd) / swaps.length;
      const elapsed = nowMs - holdEnd;
      const k = clamp(Math.floor(elapsed / span), 0, swaps.length - 1);
      for (let i = 0; i < k; i++) applySwap(swaps[i]);
      const raw = clamp((elapsed - k * span) / span, 0, 1);
      const eased = raw < 0.5 ? 4 * raw * raw * raw : 1 - Math.pow(-2 * raw + 2, 3) / 2;
      const [a, b] = swaps[k];
      if (a !== b) {
        const boxA = boxAtPos[a];
        const boxB = boxAtPos[b];
        positions[boxA] = a + (b - a) * eased;
        positions[boxB] = b + (a - b) * eased;
        const h = Math.sin(Math.PI * eased) * 12;
        hops[boxA] = h;
        hops[boxB] = h;
      }
    }
  }

  // Final resting position of the golden box after all scripted swaps.
  const finalBoxAtPos = [0, 1, 2];
  for (const [a, b] of swaps) {
    if (a === b) continue;
    const tmp = finalBoxAtPos[a];
    finalBoxAtPos[a] = finalBoxAtPos[b];
    finalBoxAtPos[b] = tmp;
  }

  return {
    positions,
    hops,
    goldIndex,
    goldVisible,
    finalGoldPos: finalBoxAtPos.indexOf(goldIndex),
  };
}

function exitNodeForChoice(game: PartyGame, choice: PartyChoice, index: number): number {
  if (choice.id === '4' || choice.id === '5' || choice.id === '6') return Number(choice.id);
  if (choice.id === 'A' || choice.id === 'B' || choice.id === 'C') return 4 + (choice.id.charCodeAt(0) - 65);
  const n = Number(choice.id);
  if (Number.isInteger(n) && n >= 4 && n <= 6) return n;
  return 4 + clamp(index, 0, 2);
}

export class PartyGameUI {
  private readonly root: HTMLElement;
  private readonly send: (action: PartyAction) => boolean | void;
  private readonly layer: HTMLDivElement;
  private readonly panel: HTMLDivElement;

  private visible = false;
  private currentGame: PartyGame | null = null;
  private currentGameId = '';
  private currentSelfId = '';
  private nowMs = 0;
  private pendingGameId = '';
  private pendingAt = 0;
  private pendingChoice = '';
  private renderedKey = '';
  private renderedPhase: Phase | '' = '';

  private clockTextEl: HTMLSpanElement | null = null;
  private clockFillEl: HTMLElement | null = null;
  private statusEl: HTMLDivElement | null = null;
  private choiceButtons = new Map<string, HTMLButtonElement>();
  private g01Scene: DiceScene | null = null;
  private g01SceneGameId = '';
  private g07BoxEls: Array<{ el: HTMLDivElement; origin: number }> = [];
  private g12ExitNodes = new Map<number, SVGElement>();
  private g05ForGame = '';
  private g05Memory: string[] | null = null;

  constructor(root: HTMLElement, send: (action: PartyAction) => boolean | void) {
    this.root = root;
    this.send = send;

    this.layer = el('div', 'party-game-layer is-hidden');
    this.layer.hidden = true;
    this.layer.setAttribute('aria-hidden', 'true');
    const scrim = el('div', 'pg-scrim');
    scrim.setAttribute('aria-hidden', 'true');
    this.panel = el('div', 'pg-panel');
    this.panel.tabIndex = -1;
    this.panel.setAttribute('role', 'dialog');
    this.panel.setAttribute('aria-modal', 'true');
    this.panel.setAttribute('aria-labelledby', 'pg-dialog-title');
    this.layer.append(scrim, this.panel);
    this.root.appendChild(this.layer);

    this.panel.addEventListener('click', this.onPanelClick);
    const stop = (e: Event): void => e.stopPropagation();
    for (const type of [
      'pointerdown',
      'pointermove',
      'pointerup',
      'pointercancel',
      'mousedown',
      'mouseup',
      'touchstart',
      'touchmove',
      'touchend',
      'wheel',
      'contextmenu',
    ]) {
      this.layer.addEventListener(type, stop, { passive: true });
    }
    window.addEventListener('keydown', this.onKeyDown, true);
  }

  /** Per-frame update. `nowMs` is the server-synchronised clock. */
  update(game: PartyGame | undefined, selfId: string, nowMs: number): void {
    if (!game) {
      this.collapse();
      return;
    }

    const t = Number.isFinite(nowMs) ? nowMs : this.nowMs;
    this.nowMs = t;
    const sid = typeof selfId === 'string' ? selfId : '';
    this.currentSelfId = sid;

    if (this.currentGameId !== game.id || !this.visible) {
      this.pendingGameId = '';
      this.pendingChoice = '';
      this.g05Memory = null;
      this.renderedKey = '';
      this.renderedPhase = '';
      this.disposeG01Scene();
      this.currentGameId = game.id;
    }
    if (this.g05ForGame !== game.id) {
      this.g05ForGame = game.id;
      this.g05Memory = null;
    }

    this.showLayer();
    this.currentGame = game;

    if (game.game === 'G05') {
      const items = Array.isArray(game.question?.items) ? game.question.items : [];
      if (items.length === 6 && items.every((item) => typeof item === 'string' && item.trim() !== '')) {
        this.g05Memory = items.slice();
      }
    }

    const phase = resolvePhase(game, t);
    const locked = typeof game.locked === 'string' ? game.locked : '';
    if (!locked && this.pendingGameId === game.id && t - this.pendingAt >= 650) {
      this.pendingGameId = '';
      this.pendingChoice = '';
    }
    const pending = this.pendingGameId === game.id ? this.pendingChoice : '';
    // G01 results arrive while the dice are still physically settling. Keep the
    // stage layout and hide every result/reveal until the scene reports settled.
    let displayPhase: Phase = phase;
    if (game.game === 'G01' && phase === 'results') {
      const settled = Boolean(
        this.g01Scene &&
          this.g01SceneGameId === game.id &&
          this.g01Scene.getSnapshot().state === 'settled',
      );
      if (!settled) displayPhase = 'closed';
    }
    const key = createRenderKey(game, displayPhase, locked, pending);
    if (key !== this.renderedKey) {
      this.render(game, displayPhase, locked, pending);
      this.renderedKey = key;
      try {
        this.panel.focus({ preventScroll: true });
      } catch {
        this.panel.focus();
      }
    }
    this.tickDynamic(game, phase, t, locked, pending);
  }

  private collapse(): void {
    this.disposeG01Scene();
    const wasVisible = this.visible;
    this.visible = false;
    this.currentGame = null;
    this.currentGameId = '';
    this.currentSelfId = '';
    this.renderedKey = '';
    this.renderedPhase = '';
    this.pendingGameId = '';
    this.pendingChoice = '';
    this.g05Memory = null;
    this.g05ForGame = '';
    this.clockTextEl = null;
    this.clockFillEl = null;
    this.statusEl = null;
    this.choiceButtons.clear();
    this.g07BoxEls = [];
    this.g12ExitNodes.clear();

    if (wasVisible) {
      if (this.panel.contains(document.activeElement)) {
        const active = document.activeElement as HTMLElement | null;
        active?.blur?.();
      }
      this.panel.replaceChildren();
      this.panel.removeAttribute('data-game');
      this.panel.removeAttribute('data-phase');
      this.panel.removeAttribute('data-self');
    }
    this.layer.classList.add('is-hidden');
    this.layer.hidden = true;
    this.layer.setAttribute('aria-hidden', 'true');
  }

  private showLayer(): void {
    if (this.visible) return;
    this.visible = true;
    this.layer.hidden = false;
    this.layer.classList.remove('is-hidden');
    this.layer.removeAttribute('aria-hidden');
  }

  private render(game: PartyGame, phase: Phase, locked: string, pending: string): void {
    const meta = GAME_META[game.game] ?? FALLBACK_META;
    const q = game.question || ({} as PartyQuestion);
    const participant = isParticipant(game, this.currentSelfId);
    const players = Array.isArray(game.players) ? game.players : [];
    const panel = this.panel;

    const g01Active = game.game === 'G01'
      && phase !== 'cancelled'
      && (phase === 'rolling' || phase === 'closed' || phase === 'results');
    if (g01Active) this.ensureG01Scene(game, phase === 'results' ? 'showcase' : 'stage');
    else this.disposeG01Scene();

    panel.replaceChildren();
    panel.dataset.game = game.game;
    panel.dataset.phase = phase;
    if (participant) panel.removeAttribute('data-spectator');
    else panel.dataset.spectator = 'true';
    if (game.game === 'G01' && phase === 'results') {
      const target = resolveG01Target(game, this.currentSelfId);
      if (target && !target.isSelf) panel.dataset.follow = target.playerId;
      else delete panel.dataset.follow;
    } else {
      delete panel.dataset.follow;
    }

    this.clockTextEl = null;
    this.clockFillEl = null;
    this.statusEl = null;
    this.choiceButtons.clear();
    this.g07BoxEls = [];
    this.g12ExitNodes.clear();

    // ---- header -----------------------------------------------------------
    const head = el('header', 'pg-head');
    const titleWrap = el('div', 'pg-title-wrap');
    const icon = el('span', 'pg-icon', meta.glyph);
    icon.setAttribute('aria-hidden', 'true');
    const title = el('h2', 'pg-title', meta.name);
    title.id = 'pg-dialog-title';
    titleWrap.append(icon, title);
    titleWrap.append(el('span', 'pg-count', `${players.length} 人`));
    if (!participant) titleWrap.append(el('span', 'pg-role-badge', '观战中'));
    head.append(titleWrap);

    const clock = el('div', 'pg-clock');
    this.clockTextEl = el('span', 'pg-clock-text', '');
    const bar = el('div', 'pg-bar');
    this.clockFillEl = el('i');
    bar.append(this.clockFillEl);
    clock.append(this.clockTextEl, bar);
    head.append(clock);
    panel.append(head);

    // ---- prompt -----------------------------------------------------------
    const promptBlock = el('div', 'pg-prompt');
    const qTitle = typeof q.title === 'string' ? q.title.trim() : '';
    const qPrompt = typeof q.prompt === 'string' ? q.prompt.trim() : '';
    if (qTitle && qTitle !== meta.name) promptBlock.append(el('div', 'pg-q-title', qTitle));
    const promptText = qPrompt || (!qTitle ? meta.fallbackPrompt : '');
    if (promptText) promptBlock.append(el('div', 'pg-q-text', promptText));
    if (promptBlock.childElementCount > 0) panel.append(promptBlock);

    // ---- stage ------------------------------------------------------------
    const stage = el('div', 'pg-stage');
    stage.dataset.game = game.game;
    stage.dataset.phase = phase;

    if (phase === 'cancelled') {
      stage.append(this.buildCancelled());
    } else if (phase === 'results') {
      stage.append(this.buildResults(game));
    } else if (game.game === 'G01') {
      stage.append(this.buildG01(game, phase));
    } else {
      const sel = locked || pending;
      if (sel) stage.classList.add('is-locked');
      if (game.game === 'G02') stage.append(this.buildG02(game));
      else if (game.game === 'G03') stage.append(this.buildG03(game));
      else if (game.game === 'G04') stage.append(this.buildG04(game));
      else if (game.game === 'G05') stage.append(this.buildG05(game));
      else if (game.game === 'G06') stage.append(this.buildG06(game));
      else if (game.game === 'G07') stage.append(this.buildG07(game));
      else if (game.game === 'G08') stage.append(this.buildG08(game));
      else if (game.game === 'G09') stage.append(this.buildG09(game));
      else if (game.game === 'G11') stage.append(this.buildG11(game));
      else if (game.game === 'G12') stage.append(this.buildG12(game));
      else stage.append(this.buildGenericChoices(game));
    }
    panel.append(stage);

    // ---- footer -----------------------------------------------------------
    const foot = el('footer', 'pg-foot');
    this.statusEl = el('div', 'pg-status', '');
    this.statusEl.setAttribute('aria-live', 'polite');
    this.statusEl.textContent = this.statusText(game, phase, locked, pending, participant);
    foot.append(this.statusEl);
    if (phase !== 'results' && phase !== 'cancelled') {
      const roster = this.buildRoster(game);
      if (roster) foot.append(roster);
    }
    panel.append(foot);

    this.applyChoiceStates(game, phase, locked, pending, participant);
    this.renderedPhase = phase;
  }

  // -------------------------------------------------------------------------
  // Choice helpers
  // -------------------------------------------------------------------------

  private validChoices(game: PartyGame): PartyChoice[] {
    if (game.game === 'G07') {
      const given = choicesFor(game);
      return ['0', '1', '2'].map((id, index) => {
        const found = given.find((c) => c.id === id);
        return { id, label: found ? found.label : `第 ${index + 1} 个箱子` };
      });
    }
    return choicesFor(game);
  }

  private makeChoiceButton(choice: PartyChoice, index: number, extraClass = ''): HTMLButtonElement {
    const btn = el('button', `pg-choice ${TEXT_TONES[index % TEXT_TONES.length]}${extraClass ? ` ${extraClass}` : ''}`);
    btn.type = 'button';
    btn.dataset.choice = choice.id;
    btn.dataset.index = String(index);
    btn.disabled = true;
    const label = el('span', 'pg-choice-label', choice.label);
    btn.append(label);
    this.choiceButtons.set(choice.id, btn);
    return btn;
  }

  private makeChoicesBlock(game: PartyGame, columns: number, extraClass = ''): HTMLElement {
    const wrap = el('div', `pg-choices cols-${clamp(columns, 1, 6)}${extraClass ? ` ${extraClass}` : ''}`);
    const choices = this.validChoices(game);
    choices.forEach((choice, index) => {
      wrap.append(this.makeChoiceButton(choice, index));
    });
    return wrap;
  }

  private applyChoiceStates(
    game: PartyGame,
    phase: Phase,
    locked: string,
    pending: string,
    participant: boolean,
  ): void {
    const selected = locked || pending || '';
    for (const [id, btn] of this.choiceButtons) {
      const isSelected = id === selected;
      btn.disabled = phase !== 'open' || !participant || Boolean(selected);
      btn.classList.toggle('is-selected', isSelected);
      btn.classList.toggle('is-locked', isSelected && Boolean(locked));
      btn.classList.toggle('is-pending', isSelected && !locked);
      if (isSelected) btn.dataset.selected = 'true';
      else delete btn.dataset.selected;
      btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
    }
    if (game.game === 'G12') {
      const selectedBtn = selected ? this.choiceButtons.get(selected) : undefined;
      const nodeId = selectedBtn?.dataset.exitNode ? Number(selectedBtn.dataset.exitNode) : -1;
      for (const [id, node] of this.g12ExitNodes) {
        node.classList.toggle('is-picked', id === nodeId);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Per-game stage builders
  // -------------------------------------------------------------------------

  private buildG01(_game: PartyGame, _phase: Phase): HTMLElement {
    if (this.g01Scene) return this.g01Scene.root;
    return el('div', 'pg-dice-scene');
  }

  private ensureG01Scene(game: PartyGame, mode: 'stage' | 'showcase'): void {
    if (!this.g01Scene || this.g01SceneGameId !== game.id) {
      this.disposeG01Scene();
      this.g01Scene = new DiceScene();
      this.g01SceneGameId = game.id;
    }
    this.g01Scene.setMode(mode);
  }

  private disposeG01Scene(): void {
    if (this.g01Scene) {
      this.g01Scene.destroy();
      this.g01Scene = null;
    }
    this.g01SceneGameId = '';
  }

  /** 供浏览器测试读取 G01 三维骰子场景状态。 */
  getG01Snapshot() {
    return this.g01Scene ? this.g01Scene.getSnapshot() : null;
  }

  private buildG02(game: PartyGame): HTMLElement {
    return this.makeChoicesBlock(game, 4, 'pg-choices-text');
  }

  private buildG03(game: PartyGame): HTMLElement {
    return this.makeChoicesBlock(game, 2, 'pg-choices-wide');
  }

  private buildG04(game: PartyGame): HTMLElement {
    const choices = this.validChoices(game);
    return this.makeChoicesBlock(game, Math.min(3, Math.max(1, choices.length)), 'pg-numeric');
  }

  private buildG05(game: PartyGame): HTMLElement {
    const wrap = el('div', 'pg-g05');
    const items = Array.isArray(game.question?.items) ? game.question.items : [];
    const missingIndex = items.findIndex((item) => typeof item !== 'string' || item.trim() === '');
    const grid = el('div', 'pg-memory-grid');
    for (let i = 0; i < 6; i++) {
      const isMissing = i === missingIndex;
      const card = el('div', `pg-memory-card ${TEXT_TONES[i % TEXT_TONES.length]}${isMissing ? ' is-missing' : ''}`);
      const raw = items[i];
      let label: string;
      if (isMissing) label = '？';
      else if (typeof raw === 'string' && raw !== '') label = raw;
      else if (this.g05Memory && typeof this.g05Memory[i] === 'string') label = this.g05Memory[i];
      else label = '？';
      card.append(el('span', 'pg-memory-dot', isMissing ? '?' : String(i + 1)));
      card.append(el('span', 'pg-memory-label', label));
      grid.append(card);
    }
    wrap.append(grid);
    // The server withholds G05's four options during the memory phase.
    const realChoices = Array.isArray(game.question?.choices) ? game.question.choices : [];
    if (realChoices.length > 0) {
      wrap.append(this.makeChoicesBlock(game, 4, 'pg-choices-compact'));
    }
    return wrap;
  }

  private buildG06(game: PartyGame): HTMLElement {
    const wrap = el('div', 'pg-g06');
    const radiusRaw = Number(game.question?.radius);
    const radius = Number.isFinite(radiusRaw) && radiusRaw > 0 ? radiusRaw : 1;
    const choices = this.validChoices(game);
    const sizes = choices.map((choice, i) => {
      const s = Number(choice.size);
      return Number.isFinite(s) && s > 0 ? s : radius * (0.35 + i * 0.16);
    });
    const maxR = Math.max(radius, ...sizes, 0.001);
    const unit = 44 / maxR;
    const W = 480;
    const H = 196;
    const ground = 154;
    const svg = svgEl('svg', {
      viewBox: `0 0 ${W} ${H}`,
      class: 'pg-scale',
      role: 'img',
      'aria-label': '示例洞与物件比例图',
    });

    const groundLine = svgEl('line', {
      x1: 20,
      y1: ground,
      x2: W - 20,
      y2: ground,
      class: 'pg-scale-ground',
    });
    svg.append(groundLine);

    const holeR = Math.max(2, radius * unit);
    const holeX = 76;
    const holeY = ground - holeR;
    const holeShadow = svgEl('ellipse', {
      cx: holeX,
      cy: ground,
      rx: holeR * 1.05,
      ry: Math.max(3, holeR * 0.16),
      class: 'pg-scale-shadow',
    });
    const hole = svgEl('circle', {
      cx: holeX,
      cy: holeY,
      r: holeR,
      class: 'pg-scale-hole',
      'data-role': 'hole',
      'data-radius': radius,
    });
    svg.append(holeShadow, hole);
    const holeLabel = svgEl('text', {
      x: holeX,
      y: ground + 26,
      'text-anchor': 'middle',
      class: 'pg-scale-caption',
    });
    holeLabel.textContent = '示例洞';
    svg.append(holeLabel);

    const count = choices.length;
    const startX = 162;
    const endX = 426;
    choices.forEach((choice, i) => {
      const r = Math.max(2, sizes[i] * unit);
      const x = count <= 1 ? 290 : startX + (i * (endX - startX)) / (count - 1);
      const y = ground - r;
      const shadow = svgEl('ellipse', {
        cx: x,
        cy: ground,
        rx: r * 1.02,
        ry: Math.max(2, r * 0.15),
        class: 'pg-scale-shadow',
      });
      const circle = svgEl('circle', {
        cx: x,
        cy: y,
        r,
        class: `pg-scale-obj ${TEXT_TONES[i % TEXT_TONES.length]}`,
        'data-role': 'object',
        'data-index': i,
        'data-size': sizes[i],
      });
      const title = svgEl('title');
      title.textContent = choice.label;
      circle.append(title);
      const caption = svgEl('text', {
        x,
        y: ground + 26,
        'text-anchor': 'middle',
        class: 'pg-scale-caption',
      });
      caption.textContent = String.fromCharCode(65 + i);
      svg.append(shadow, circle, caption);
    });

    const scaleWrap = el('div', 'pg-scale-wrap');
    scaleWrap.append(svg);
    wrap.append(scaleWrap, this.makeChoicesBlock(game, Math.min(4, Math.max(1, choices.length)), 'pg-choices-compact'));
    return wrap;
  }

  private buildG07(game: PartyGame): HTMLElement {
    const wrap = el('div', 'pg-g07');
    const track = el('div', 'pg-g07-track');
    const rawGold = Number(game.question?.goldIndex);
    const goldIndex = Number.isInteger(rawGold) && rawGold >= 0 && rawGold <= 2 ? rawGold : 0;
    for (let origin = 0; origin < 3; origin++) {
      const box = el('div', 'pg-g07-box');
      box.dataset.origin = String(origin);
      box.dataset.pos = String(origin);
      box.style.setProperty('--pos', String(origin));
      box.style.setProperty('--hop', '0');
      const crate = el('div', 'pg-crate');
      const lid = el('div', 'pg-crate-lid');
      const body = el('div', 'pg-crate-body');
      const mark = el('span', 'pg-crate-mark', '?');
      body.append(mark);
      crate.append(lid, body);
      box.append(crate);
      track.append(box);
      this.g07BoxEls.push({ el: box, origin });
    }
    wrap.append(track);

    const choices = this.validChoices(game);
    const picks = el('div', 'pg-choices cols-3 pg-g07-picks');
    choices.forEach((choice, index) => {
      picks.append(this.makeChoiceButton(choice, index));
    });
    wrap.append(picks);
    return wrap;
  }

  private buildG08(game: PartyGame): HTMLElement {
    const choices = this.validChoices(game);
    const sizes = choices.map((c) => {
      const n = Number(c.size);
      return Number.isFinite(n) && n > 0 ? n : 0;
    });
    const maxSize = Math.max(...sizes, 1);
    const grid = el('div', `pg-choices cols-${clamp(choices.length || 3, 1, 3)} pg-streets`);
    choices.forEach((choice, index) => {
      const btn = this.makeChoiceButton(choice, index, 'pg-street');
      btn.replaceChildren();
      btn.append(el('span', 'pg-choice-label', choice.label));
      const hasSize = Number.isFinite(Number(choice.size));
      if (hasSize) {
        btn.dataset.size = String(choice.size);
        btn.append(el('span', 'pg-street-stock', `库存 ${formatNumber(Number(choice.size))}`));
      }
      const bar = el('div', 'pg-street-bar');
      const fill = el('i');
      fill.style.transform = `scaleX(${hasSize ? clamp(Number(choice.size) / maxSize, 0, 1) : 0})`;
      bar.append(fill);
      btn.append(bar);
      grid.append(btn);
    });
    return grid;
  }

  private buildG09(game: PartyGame): HTMLElement {
    const choices = this.validChoices(game);
    const grid = el('div', `pg-choices cols-${clamp(choices.length || 3, 1, 3)} pg-gestures`);
    choices.forEach((choice, index) => {
      const btn = this.makeChoiceButton(choice, index, 'pg-gesture-btn');
      const glyph = gestureGlyph(choice.label, choice.id);
      btn.replaceChildren(el('span', 'pg-gesture', glyph), el('span', 'pg-choice-label', choice.label));
      grid.append(btn);
    });
    return grid;
  }

  private buildG11(game: PartyGame): HTMLElement {
    const choices = this.validChoices(game);
    return this.makeChoicesBlock(game, Math.min(5, Math.max(1, choices.length)), 'pg-numeric pg-bids');
  }

  private buildG12(game: PartyGame): HTMLElement {
    const wrap = el('div', 'pg-g12');
    const W = 340;
    const H = 214;
    const svg = svgEl('svg', {
      viewBox: `0 0 ${W} ${H}`,
      class: 'pg-roads',
      role: 'img',
      'aria-label': '塌方路网图',
    });
    const roads = Array.isArray(game.question?.roads) ? game.question.roads : [];
    for (const road of roads) {
      const from = Number(road.from);
      const to = Number(road.to);
      if (!Number.isInteger(from) || !Number.isInteger(to)) continue;
      if (from < 0 || from > 6 || to < 0 || to > 6 || from === to) continue;
      const a = G12_NODES[from];
      const b = G12_NODES[to];
      const blocked = Boolean(road.blocked);
      const g = svgEl('g', {
        class: `pg-road${blocked ? ' is-blocked' : ''}`,
        'data-from': from,
        'data-to': to,
        'data-blocked': blocked ? 'true' : 'false',
      });
      g.append(
        svgEl('line', {
          x1: a[0],
          y1: a[1],
          x2: b[0],
          y2: b[1],
          class: 'pg-road-line',
        }),
      );
      if (blocked) {
        const mx = (a[0] + b[0]) / 2;
        const my = (a[1] + b[1]) / 2;
        const rubble = svgEl('g', { class: 'pg-rubble', transform: `translate(${mx} ${my})` });
        rubble.append(svgEl('circle', { r: 10, class: 'pg-rubble-bg' }));
        rubble.append(svgEl('path', { d: 'M-4 -4 L4 4 M4 -4 L-4 4', class: 'pg-rubble-x' }));
        g.append(rubble);
      }
      svg.append(g);
    }

    for (let i = 0; i < G12_NODES.length; i++) {
      const [x, y] = G12_NODES[i];
      const isExit = i >= 4;
      const isStart = i === 0;
      const g = svgEl('g', {
        class: `pg-road-node${isExit ? ' is-exit' : ''}${isStart ? ' is-start' : ''}`,
        'data-node': String(i),
        transform: `translate(${x} ${y})`,
      });
      if (isExit) {
        g.append(svgEl('rect', { x: -16, y: -15, width: 32, height: 30, rx: 10, class: 'pg-exit-box' }));
        const text = svgEl('text', { x: 0, y: 5, 'text-anchor': 'middle', class: 'pg-exit-text' });
        text.textContent = G12_EXIT_LABELS[i - 4];
        g.append(text);
        this.g12ExitNodes.set(i, g);
      } else if (isStart) {
        g.append(svgEl('circle', { r: 15, class: 'pg-start-ring' }));
        g.append(svgEl('circle', { r: 8, class: 'pg-start-dot' }));
        const caption = svgEl('text', { x: 0, y: 29, 'text-anchor': 'middle', class: 'pg-road-caption' });
        caption.textContent = '入口';
        g.append(caption);
      } else {
        g.append(svgEl('circle', { r: 8, class: 'pg-junction' }));
      }
      svg.append(g);
    }

    const roadsWrap = el('div', 'pg-roads-wrap');
    roadsWrap.append(svg);
    wrap.append(roadsWrap);

    const choices = this.validChoices(game);
    const grid = el('div', `pg-choices cols-${clamp(choices.length || 3, 1, 3)} pg-g12-choices`);
    choices.forEach((choice, index) => {
      const btn = this.makeChoiceButton(choice, index);
      btn.dataset.exitNode = String(exitNodeForChoice(game, choice, index));
      grid.append(btn);
    });
    wrap.append(grid);
    return wrap;
  }

  private buildGenericChoices(game: PartyGame): HTMLElement {
    const choices = this.validChoices(game);
    return this.makeChoicesBlock(game, Math.min(4, Math.max(1, choices.length)));
  }

  private buildCancelled(): HTMLElement {
    const wrap = el('div', 'pg-cancel');
    const icon = el('div', 'pg-cancel-icon', '!');
    icon.setAttribute('aria-hidden', 'true');
    wrap.append(icon, el('div', 'pg-cancel-title', '本局已取消'), el('div', 'pg-cancel-sub', '分数保持不变'));
    return wrap;
  }

  // -------------------------------------------------------------------------
  // Results
  // -------------------------------------------------------------------------

  private buildResults(game: PartyGame): HTMLElement {
    const wrap = el('div', 'pg-results-wrap');
    if (game.game === 'G01' && this.g01Scene) {
      const showcase = el('div', 'pg-dice-showcase');
      showcase.append(this.g01Scene.root);
      wrap.append(showcase);
    }
    if (game.game === 'G08') {
      const summary = this.buildG08Summary(game);
      if (summary) wrap.append(summary);
    }
    const answer = this.answerText(game);
    if (answer) wrap.append(el('div', 'pg-answer', answer));

    const results = Array.isArray(game.results) ? game.results : [];
    const byId = new Map<string, PartyResult>();
    for (const result of results) byId.set(result.playerId, result);
    const players: PartyPlayer[] = Array.isArray(game.players) ? game.players.map((p) => ({ ...p })) : [];
    for (const result of results) {
      if (!players.some((p) => p.playerId === result.playerId)) {
        players.push({ playerId: result.playerId, name: result.playerId, score: 0 });
      }
    }
    const anyDelta = results.some((r) => r.delta !== 0);
    const grid = el('div', 'pg-results');
    const seen = new Set<string>();
    for (const player of players) {
      if (seen.has(player.playerId)) continue;
      seen.add(player.playerId);
      grid.append(this.buildResultCard(game, player, byId.get(player.playerId), anyDelta));
    }
    wrap.append(grid);
    return wrap;
  }

  private buildResultCard(
    game: PartyGame,
    player: PartyPlayer,
    result: PartyResult | undefined,
    anyDelta: boolean,
  ): HTMLElement {
    const card = el('div', 'pg-result');
    const isSelf = player.playerId === this.currentSelfId;
    card.dataset.player = player.playerId;
    if (isSelf) {
      card.classList.add('is-self');
      card.dataset.self = 'true';
    }
    const won = Boolean(result?.won);
    const delta = Number.isFinite(result?.delta) ? Number(result?.delta) : 0;
    if (!result) card.classList.add('is-void');
    else if (won) card.classList.add('is-win');
    else if (anyDelta) card.classList.add('is-loss');
    else card.classList.add('is-draw');
    card.dataset.won = result ? (won ? 'true' : 'false') : 'none';
    card.dataset.delta = String(delta);

    const head = el('div', 'pg-result-head');
    const avatar = el('span', 'pg-avatar', firstChar(player.name || player.playerId));
    avatar.style.setProperty('--pg-av', colorForPlayer(player.playerId));
    avatar.setAttribute('aria-hidden', 'true');
    const name = el('span', 'pg-result-name', player.name || player.playerId);
    name.title = player.name || player.playerId;
    let badgeText = '—';
    if (result) badgeText = won ? '胜' : anyDelta ? '负' : '平';
    const badge = el('span', `pg-result-badge${won ? ' is-win' : result && anyDelta ? ' is-loss' : ''}`, badgeText);
    head.append(avatar, name, badge);

    const mid = el('div', 'pg-result-mid');
    if (game.game === 'G01') {
      const value = el('span', 'pg-result-value');
      const dice = Array.isArray(result?.dice) ? result!.dice! : [];
      if (dice.length > 0) {
        let sum = 0;
        const diceWrap = el('span', 'pg-mini-dice');
        for (const faceValue of dice) {
          const face = dieFace(faceValue);
          sum += face;
          const die = createDie('pg-mini-die');
          die.dataset.face = String(face);
          die.setAttribute('aria-label', `${face} 点`);
          diceWrap.append(die);
        }
        card.dataset.total = String(sum);
        value.append(diceWrap, el('b', 'pg-result-total', `=${sum}`));
      } else {
        value.append(el('span', 'pg-result-choice', result ? '未掷骰' : '—'));
      }
      mid.append(value);
    } else {
      let text = '—';
      if (result) {
        if (Array.isArray(result.dice) && result.dice.length > 0) text = result.dice.join(' · ');
        else text = result.choice !== undefined && result.choice !== '' ? choiceLabel(game, result.choice) : '未选择';
      }
      const choice = el('span', 'pg-result-choice', text);
      choice.title = text;
      mid.append(choice);
    }
    const deltaEl = el(
      'span',
      `pg-result-delta${delta > 0 ? ' is-plus' : delta < 0 ? ' is-minus' : ' is-zero'}`,
      formatDelta(delta),
    );
    mid.append(deltaEl);
    card.append(head, mid);
    return card;
  }

  private buildG08Summary(game: PartyGame): HTMLElement | null {
    const choices = this.validChoices(game);
    if (!choices.length) return null;
    const results = Array.isArray(game.results) ? game.results : [];
    const strip = el('div', 'pg-g08-summary');
    for (const choice of choices) {
      const group = results.filter((r) => r.choice === choice.id);
      const count = group.length;
      const size = Number(choice.size);
      const hasSize = Number.isFinite(size);
      const won = group.some((r) => r.won);
      const chip = el('div', `pg-g08-chip${won ? ' is-win' : ''}`);
      chip.dataset.choice = choice.id;
      chip.append(el('b', 'pg-g08-name', choice.label));
      let meta = `${count} 人`;
      if (count > 0 && hasSize) meta += ` · 人均 ${formatNumber(size / count)}`;
      else if (count === 0) meta += ' · 无人选择';
      chip.append(el('span', 'pg-g08-meta', meta));
      strip.append(chip);
    }
    return strip;
  }

  private answerText(game: PartyGame): string {
    if (game.game === 'G01') return '';
    if (game.answer !== undefined && game.answer !== null && game.answer !== '') {
      const label = choiceLabel(game, String(game.answer));
      if (game.game === 'G08') return `获胜街道：${label}`;
      if (game.game === 'G07') return `金箱在：${label}`;
      return `正确答案：${label}`;
    }
    if (game.game === 'G08') {
      const results = Array.isArray(game.results) ? game.results : [];
      const winners = this.validChoices(game).filter((c) => results.some((r) => r.choice === c.id && r.won));
      if (winners.length > 0) return `获胜街道：${winners.map((c) => c.label).join('、')}`;
      if (results.length > 0) return '本局无转移';
    }
    return '';
  }

  // -------------------------------------------------------------------------
  // Footer + dynamic updates
  // -------------------------------------------------------------------------

  private buildRoster(game: PartyGame): HTMLElement | null {
    const players = Array.isArray(game.players) ? game.players : [];
    if (!players.length) return null;
    const roster = el('div', 'pg-roster');
    roster.setAttribute('aria-label', '参与玩家');
    const visible = players.slice(0, 8);
    for (const player of visible) {
      const chip = el('span', 'pg-rost', firstChar(player.name || player.playerId));
      chip.style.setProperty('--pg-av', colorForPlayer(player.playerId));
      chip.title = player.name || player.playerId;
      chip.setAttribute('aria-label', player.name || player.playerId);
      chip.dataset.player = player.playerId;
      if (player.playerId === this.currentSelfId) chip.classList.add('is-self');
      roster.append(chip);
    }
    if (players.length > visible.length) {
      roster.append(el('span', 'pg-rost-more', `+${players.length - visible.length}`));
    }
    return roster;
  }

  private statusText(
    game: PartyGame,
    phase: Phase,
    locked: string,
    pending: string,
    participant: boolean,
  ): string {
    if (phase === 'cancelled') return '本局已取消，分数不变';
    if (phase === 'results') {
      if (game.game === 'G01') {
        const target = resolveG01Target(game, this.currentSelfId);
        if (target && !target.isSelf) return `观战中 · 跟随 ${target.name}`;
      }
      return '本局结束';
    }
    if (!participant) return phase === 'open' ? '观战中 · 等待其他玩家选择' : '观战中';
    const selected = locked || pending;
    if (selected) {
      const label = choiceLabel(game, selected);
      if (locked) return `已锁定：${label}`;
      return `已选择：${label}`;
    }
    if (phase === 'pre') return '准备中…';
    if (phase === 'rolling') return '自动摇骰中…';
    if (phase === 'closed') return '等待揭晓…';
    if (phase === 'open') {
      if (game.game === 'G01') return '';
      return SECRET_GAMES.has(game.game) ? '秘密选择中…' : '请选择一个答案';
    }
    return '';
  }

  private tickDynamic(game: PartyGame, phase: Phase, nowMs: number, locked: string, pending: string): void {
    // G01 三维骰子：滚动/收势/停稳全部由服务器时钟驱动的确定性轨迹绘制。
    // 先同步骰子场景，等真实停稳后再一次性切换到揭晓界面。
    if (game.game === 'G01' && this.g01Scene) {
      if (phase === 'rolling' || phase === 'closed' || phase === 'results') {
        const syncOptions: G01SyncOptions = {
          gameId: game.id,
          startMs: game.startMs,
          deadlineMs: game.deadlineMs,
          closeMs: game.closeMs,
          phase: phase === 'results' ? 'results' : phase === 'closed' ? 'closed' : 'rolling',
          nowMs,
          target: phase === 'results' ? resolveG01Target(game, this.currentSelfId) : null,
        };
        this.g01Scene.sync(syncOptions);
        const sceneState = this.g01Scene.getSnapshot().state;
        if (phase === 'results') {
          if (this.renderedPhase !== 'results' && sceneState === 'settled') {
            this.render(game, 'results', locked, pending);
            this.renderedKey = createRenderKey(game, 'results', locked, pending);
            // The results layout uses the compact showcase tray; repaint the settled
            // frame at its new dimensions so the final faces stay crisp.
            this.g01Scene.sync(syncOptions);
          } else if (this.renderedPhase === 'results' && sceneState !== 'settled') {
            // 换观战目标等触发重新收势时，旧结果必须先收起，等新目标骰子停稳后再揭晓。
            this.render(game, 'closed', locked, pending);
            this.renderedKey = createRenderKey(game, 'closed', locked, pending);
            this.g01Scene.sync(syncOptions);
          }
        }
      }
    }

    const viewPhase = this.renderedPhase || phase;
    // Clock text + progress bar (all timing derives from the server clock).
    let clockText = '';
    let progress = 1;
    if (viewPhase === 'rolling') {
      const rollEnd = game.deadlineMs > game.startMs ? Math.min(game.startMs + 1500, game.deadlineMs) : game.startMs + 1500;
      const span = Math.max(1, rollEnd - game.startMs);
      progress = clamp((nowMs - game.startMs) / span, 0, 1);
      clockText = '摇骰中';
    } else if (viewPhase === 'pre') {
      const remToOpen = Math.max(0, game.openMs - nowMs);
      const remaining = Math.ceil(remToOpen / 100) / 10;
      clockText = `准备 ${remaining.toFixed(1)} 秒`;
      const span = Math.max(1, game.openMs - game.startMs);
      progress = clamp((nowMs - game.startMs) / span, 0, 1);
    } else if (viewPhase === 'open') {
      const remMs = Math.max(0, game.deadlineMs - nowMs);
      const remaining = Math.ceil(remMs / 100) / 10;
      clockText = `剩余 ${remaining.toFixed(1)} 秒`;
      const span = Math.max(1, game.deadlineMs - game.openMs);
      progress = clamp(remMs / span, 0, 1);
    } else if (viewPhase === 'closed') {
      clockText = game.game === 'G01' ? '即将揭晓' : '等待揭晓';
      progress = 0;
    } else if (viewPhase === 'results') {
      clockText = '结果揭晓';
      const span = Math.max(1, game.closeMs - game.deadlineMs || 2000);
      progress = clamp((game.closeMs - nowMs) / span, 0, 1);
    } else if (viewPhase === 'cancelled') {
      clockText = '本局取消';
      progress = 0;
    }
    if (this.clockTextEl && this.clockTextEl.textContent !== clockText) {
      this.clockTextEl.textContent = clockText;
    }
    if (this.clockFillEl) {
      this.clockFillEl.style.transform = `scaleX(${clamp(progress, 0, 1).toFixed(3)})`;
    }

    // G07 box track animation (pure function of server time, reconnect-safe).
    if (game.game === 'G07' && this.g07BoxEls.length > 0 && phase !== 'results' && phase !== 'cancelled') {
      const frame = computeG07Frame(game, nowMs);
      for (const box of this.g07BoxEls) {
        const pos = frame.positions[box.origin] ?? box.origin;
        const hop = frame.hops[box.origin] ?? 0;
        const posText = pos.toFixed(3);
        if (box.el.dataset.pos !== posText) box.el.dataset.pos = posText;
        box.el.style.setProperty('--pos', posText);
        box.el.style.setProperty('--hop', hop.toFixed(2));
        const isGold = frame.goldVisible && box.origin === frame.goldIndex;
        box.el.classList.toggle('is-gold', isGold);
        const mark = box.el.querySelector('.pg-crate-mark');
        if (mark) {
          const markText = isGold ? '金' : '?';
          if (mark.textContent !== markText) mark.textContent = markText;
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Interaction
  // -------------------------------------------------------------------------

  private onPanelClick = (ev: MouseEvent): void => {
    const target = ev.target as Element | null;
    const btn = target && typeof target.closest === 'function'
      ? (target.closest('button[data-choice]') as HTMLButtonElement | null)
      : null;
    if (!btn || !this.panel.contains(btn)) return;
    ev.preventDefault();
    if (btn.disabled) return;
    this.choose(btn.dataset.choice ?? '');
  };

  private onKeyDown = (ev: KeyboardEvent): void => {
    if (!this.visible || !this.currentGame) return;
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    const target = ev.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable)
    ) {
      return;
    }
    // Modal keyboard capture: game movement input must not receive keys while a game is open.
    ev.stopPropagation();
    if (ev.repeat) {
      ev.preventDefault();
      return;
    }

    const buttons = Array.from(this.choiceButtons.values()).filter((b) => this.panel.contains(b));
    const enabled = buttons.filter((b) => !b.disabled);

    if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp' || ev.key === 'ArrowRight' || ev.key === 'ArrowDown') {
      if (enabled.length === 0) return;
      ev.preventDefault();
      const active = document.activeElement;
      let idx = enabled.indexOf(active as HTMLButtonElement);
      if (idx < 0) idx = 0;
      else {
        const delta = ev.key === 'ArrowRight' || ev.key === 'ArrowDown' ? 1 : -1;
        idx = (idx + delta + enabled.length) % enabled.length;
      }
      try {
        enabled[idx].focus({ preventScroll: true });
      } catch {
        enabled[idx].focus();
      }
      return;
    }

    const game = this.currentGame;
    if (!game) return;
    const phase = resolvePhase(game, this.nowMs);
    if (phase !== 'open') return;

    let picked: HTMLButtonElement | undefined;
    if (ev.key.length === 1 && /^[1-9]$/.test(ev.key)) {
      picked = buttons[Number(ev.key) - 1];
    } else if (ev.key.length === 1 && /^[a-zA-Z]$/.test(ev.key)) {
      const lower = ev.key.toLowerCase();
      picked = buttons.find((b) => (b.dataset.choice ?? '').toLowerCase() === lower);
      if (!picked) {
        const idx = lower.charCodeAt(0) - 97;
        if (idx >= 0 && idx < buttons.length) picked = buttons[idx];
      }
    }
    if (picked) {
      ev.preventDefault();
      if (picked.disabled) return;
      this.choose(picked.dataset.choice ?? '');
    }
  };

  private choose(choiceId: string): void {
    const game = this.currentGame;
    if (!game || !choiceId) return;
    if (game.cancelled || Array.isArray(game.results) || game.locked) return;
    if (this.pendingGameId === game.id) return;
    if (!isParticipant(game, this.currentSelfId)) return;
    if (resolvePhase(game, this.nowMs) !== 'open') return;
    if (!(this.nowMs >= game.openMs && this.nowMs < game.deadlineMs)) return;
    if (!this.validChoices(game).some((c) => c.id === choiceId)) return;

    this.pendingAt = this.nowMs;
    this.pendingGameId = game.id;
    this.pendingChoice = choiceId;
    try {
      if (this.send({ type: 'answer', id: game.id, choice: choiceId }) === false) {
        this.pendingGameId = '';
        this.pendingChoice = '';
      }
    } catch {
      this.pendingGameId = '';
      this.pendingChoice = '';
    }
    this.renderedKey = '';
    this.update(game, this.currentSelfId, this.nowMs);
  }
}

function gestureGlyph(label: string, id: string): string {
  const text = `${label || ''} ${id || ''}`.toLowerCase();
  if (text.includes('石') || text.includes('rock')) return '✊';
  if (text.includes('剪') || text.includes('scissor')) return '✌';
  if (text.includes('布') || text.includes('paper')) return '✋';
  return firstChar(label || id);
}
