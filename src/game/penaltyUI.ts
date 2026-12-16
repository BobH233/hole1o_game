import './penaltyUI.css';
import type { PartyAction, PartyState, PenaltyId } from '../../shared/party';

/** Server simulation ticks per second used for all penalty countdowns (never wall-clock time). */
export const PENALTY_TICK_RATE = 20;
/** Initial penalty target-selection window in seconds (6 s = 120 ticks). */
export const PENALTY_OFFER_SECONDS = 6;

interface PenaltyText {
  name: string;
  offer: string;
  effect: string;
}

const PENALTY_TEXT: Record<PenaltyId, PenaltyText> = {
  P01: {
    name: '视野变暗',
    offer: '让目标视野变暗 3 秒',
    effect: '仅中央视野清晰',
  },
  P02: {
    name: '定身',
    offer: '让目标短暂无法移动 0.8 秒',
    effect: '暂时无法移动',
  },
  P04: {
    name: '糖浆路面',
    offer: '让目标减速 25%，主动转向可解除（至多 3 秒）',
    effect: '移动减速 · 主动完成 90° 转向可解除',
  },
  P07: {
    name: '消化不良',
    offer: '让目标只可吞普通小物（至多 4 秒）',
    effect: '只可吞普通小物',
  },
  P08: {
    name: '迷雾导航',
    offer: '隐藏目标的小地图热区与附近方向 4 秒',
    effect: '小地图热区与附近方向已隐藏',
  },
  P09: {
    name: '尾巴漏糖',
    offer: '让目标移动时留下可抢糖果 4 秒',
    effect: '移动会留下可抢糖果',
  },
  P10: {
    name: '纸箱伪装',
    offer: '让目标看到所有对手变成纸箱 3 秒',
    effect: '对手在你眼中变成纸箱',
  },
};

const FALLBACK_TEXT: PenaltyText = {
  name: '惩罚道具',
  offer: '选择一名对手使用',
  effect: '受到惩罚效果影响',
};

export interface PenaltyPlayerRef {
  playerId: string;
  name: string;
}

function isKnownPenalty(kind: string): kind is PenaltyId {
  return Object.prototype.hasOwnProperty.call(PENALTY_TEXT, kind);
}

/** Format remaining server ticks as a compact seconds label, rounded up to 0.1 s. */
export function formatPenaltySeconds(ticks: number): string {
  if (!Number.isFinite(ticks) || ticks <= 0) return '0';
  const tenths = Math.ceil((ticks * 10) / PENALTY_TICK_RATE);
  return tenths % 10 === 0 ? String(tenths / 10) : (tenths / 10).toFixed(1);
}

function setText(el: HTMLElement, text: string): void {
  if (el.textContent !== text) el.textContent = text;
}

function setShown(el: HTMLElement, shown: boolean): void {
  el.classList.toggle('is-hidden', !shown);
  el.setAttribute('aria-hidden', shown ? 'false' : 'true');
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * Online penalty HUD:
 *  - non-blocking target picker for the owner of a penalty offer (explicit target + confirm / abandon,
 *    never auto-selects or auto-locks even in a two-player room);
 *  - active-effect prompt for the punished player;
 *  - P01 dark vignette (center and HUD stay clear).
 *
 * `update()` is intended to be called every frame with authoritative party state and the server tick.
 * All countdowns are derived from the 20 Hz tick, and no real-time timers are used.
 */
export class PenaltyUI {
  private readonly send: (action: PartyAction) => boolean | void;

  private readonly layer: HTMLDivElement;
  private readonly darkEl: HTMLDivElement;
  private readonly effectEl: HTMLDivElement;
  private readonly effectNameEl: HTMLElement;
  private readonly effectHintEl: HTMLElement;
  private readonly effectTimeEl: HTMLElement;
  private readonly offerEl: HTMLDivElement;
  private readonly offerKindEl: HTMLElement;
  private readonly offerNameEl: HTMLElement;
  private readonly offerTimeEl: HTMLElement;
  private readonly offerDescEl: HTMLElement;
  private readonly targetsEl: HTMLDivElement;
  private readonly confirmBtn: HTMLButtonElement;
  private readonly abandonBtn: HTMLButtonElement;

  private readonly targetButtons = new Map<string, HTMLButtonElement>();
  private readonly targetIds = new Set<string>();
  private targetsSig = '';
  private controlsSig = '';

  private selfId = '';
  private offerId = '';
  private selectedId: string | null = null;
  private pendingOfferId = '';
  private latestTick = 0;
  private pendingAt = 0;
  /** undefined = no pending action, null = abandon pending, string = confirm target pending. */
  private pendingTarget: string | null | undefined = undefined;
  /** Local deadline (in server ticks) so a mini-game freeze pauses the countdown even if the server deadline is unchanged. */
  private offerDeadlineLocal = 0;
  private lastOfferUntil = 0;
  private freezeOfferId = '';
  private freezeRemaining = 0;

  constructor(root: HTMLElement, send: (action: PartyAction) => boolean | void) {
    this.send = send;

    this.layer = el('div', 'penalty-ui');
    this.layer.dataset.penaltyUi = '1';

    this.darkEl = el('div', 'pu-dark is-hidden');
    this.darkEl.setAttribute('aria-hidden', 'true');

    this.effectEl = el('div', 'pu-effect is-hidden');
    this.effectEl.setAttribute('role', 'status');
    this.effectEl.setAttribute('aria-live', 'polite');
    const dot = el('span', 'pu-effect-dot');
    dot.setAttribute('aria-hidden', 'true');
    this.effectNameEl = el('span', 'pu-effect-name');
    this.effectHintEl = el('span', 'pu-effect-hint');
    this.effectTimeEl = el('span', 'pu-effect-time');
    this.effectEl.append(dot, this.effectNameEl, this.effectHintEl, this.effectTimeEl);
    this.effectEl.setAttribute('aria-hidden', 'true');

    this.offerEl = el('div', 'pu-offer is-hidden');
    this.offerEl.setAttribute('role', 'region');
    this.offerEl.setAttribute('aria-label', '惩罚道具');
    this.offerEl.setAttribute('aria-hidden', 'true');
    const head = el('div', 'pu-offer-head');
    this.offerKindEl = el('span', 'pu-offer-kind', '惩罚道具');
    this.offerNameEl = el('b', 'pu-offer-name');
    this.offerTimeEl = el('span', 'pu-offer-time');
    head.append(this.offerKindEl, this.offerNameEl, this.offerTimeEl);
    this.offerDescEl = el('div', 'pu-offer-desc');
    this.targetsEl = el('div', 'pu-targets');
    this.targetsEl.setAttribute('role', 'group');
    this.targetsEl.setAttribute('aria-label', '选择对手');
    const actions = el('div', 'pu-offer-actions');
    this.abandonBtn = el('button', 'pu-btn pu-abandon', '放弃');
    this.abandonBtn.type = 'button';
    this.confirmBtn = el('button', 'pu-btn pu-confirm', '确认使用');
    this.confirmBtn.type = 'button';
    this.confirmBtn.disabled = true;
    actions.append(this.abandonBtn, this.confirmBtn);
    this.offerEl.append(head, this.offerDescEl, this.targetsEl, actions);

    this.layer.append(this.darkEl, this.effectEl, this.offerEl);
    root.appendChild(this.layer);

    this.targetsEl.addEventListener('click', (event) => {
      const hit = event.target as HTMLElement | null;
      const button = hit?.closest?.('button[data-target-id]') as HTMLButtonElement | null;
      if (!button || button.disabled) return;
      const id = button.dataset.targetId;
      if (!id || id === this.selfId || !this.targetIds.has(id)) return;
      if (this.isPending()) return;
      if (this.selectedId !== id) {
        this.selectedId = id;
        this.clearPending();
      }
      this.syncOfferControls();
    });

    this.confirmBtn.addEventListener('click', () => {
      if (this.confirmBtn.disabled) return;
      if (!this.offerId || !this.selectedId || !this.targetIds.has(this.selectedId)) return;
      this.submit(this.offerId, this.selectedId);
    });

    this.abandonBtn.addEventListener('click', () => {
      if (this.abandonBtn.disabled) return;
      if (!this.offerId) return;
      this.submit(this.offerId, null);
    });
  }

  /**
   * Called every frame. `state === undefined` (single-player / not in a party round) clears all UI.
   * While `state.game` is active, overlays are hidden but an in-progress target selection is preserved.
   */
  update(
    state: PartyState | undefined,
    selfId: string,
    tick: number,
    players: readonly { playerId: string; name: string }[],
  ): void {
    const t = Number.isFinite(tick) ? tick : 0;
    this.latestTick = t;
    if (this.isPending() && t - this.pendingAt >= 14) this.clearPending();
    const nextSelf = selfId || '';
    if (nextSelf !== this.selfId) {
      this.selfId = nextSelf;
      this.resetOffer(true);
    }

    if (!state) {
      this.resetOffer(true);
      this.hideOffer();
      this.hideEffect();
      this.hideDark();
      return;
    }

    // A party mini-game freezes penalty timing: hide the picker/effects without losing the selection.
    if (state.game) {
      const frozenOffer = state.offer;
      if (frozenOffer && frozenOffer.owner === this.selfId && frozenOffer.id !== this.freezeOfferId) {
        const baseDeadline =
          this.offerId === frozenOffer.id && this.offerDeadlineLocal > 0 ? this.offerDeadlineLocal : frozenOffer.untilTick;
        this.freezeOfferId = frozenOffer.id;
        this.freezeRemaining = Number.isFinite(baseDeadline) ? Math.max(0, baseDeadline - t) : 0;
      }
      this.hideOffer();
      this.hideEffect();
      this.hideDark();
      return;
    }

    const list = Array.isArray(players) ? players : [];

    // ---- penalty offer picker -------------------------------------------------
    const offer = state.offer;
    if (!offer || offer.owner !== this.selfId) {
      if (this.offerId !== '' || this.selectedId !== null || this.targetButtons.size > 0) {
        this.resetOffer(true);
      }
      this.hideOffer();
    } else {
      if (this.offerId !== offer.id) {
        this.offerId = offer.id;
        this.selectedId = null;
        this.clearPending();
        this.targetsSig = '';
        this.controlsSig = '';
        this.offerDeadlineLocal = Number.isFinite(offer.untilTick) ? offer.untilTick : 0;
        this.lastOfferUntil = offer.untilTick;
        this.freezeOfferId = '';
        this.freezeRemaining = 0;
      } else if (this.freezeOfferId === offer.id) {
        // Returning from a mini-game: keep at least the frozen remainder, but respect a server extension.
        const serverRemaining = Number.isFinite(offer.untilTick) ? offer.untilTick - t : 0;
        this.offerDeadlineLocal = t + Math.max(this.freezeRemaining, serverRemaining);
        this.lastOfferUntil = offer.untilTick;
        this.freezeOfferId = '';
        this.freezeRemaining = 0;
      } else if (offer.untilTick !== this.lastOfferUntil) {
        this.offerDeadlineLocal = Number.isFinite(offer.untilTick) ? offer.untilTick : 0;
        this.lastOfferUntil = offer.untilTick;
      }
      const targets = this.resolveTargets(offer.targets, this.selfId, list);
      const remaining = this.offerDeadlineLocal - t;
      if (remaining <= 0) {
        this.resetOffer(true);
        this.hideOffer();
      } else {
        const targetsSig = targets.map((p) => `${p.playerId}\u0000${p.name}`).join('\u0001');
        if (targetsSig !== this.targetsSig) {
          this.targetsSig = targetsSig;
          this.renderTargets(targets);
          // Target list changed (a target left/died/became protected): keep a still-valid selection,
          // otherwise clear it and do not auto-assign a replacement.
          if (this.selectedId !== null && !this.targetIds.has(this.selectedId)) {
            this.selectedId = null;
          }
          this.clearPending();
        }
        this.renderOffer(offer.id, offer.kind, remaining, targets);
        this.syncOfferControls();
        setShown(this.offerEl, true);
      }
    }

    // ---- active penalty effect prompt + P01 vignette -------------------------
    const effect = state.effect;
    const effectValid =
      effect != null &&
      effect.target === this.selfId &&
      isKnownPenalty(effect.kind) &&
      Number.isFinite(effect.untilTick) &&
      effect.untilTick > t;
    if (!effectValid) {
      this.hideEffect();
      this.hideDark();
      return;
    }
    const kind = effect.kind as PenaltyId;
    const info = PENALTY_TEXT[kind];
    let hint = info.effect;
    const progress = typeof effect.progress === 'number' && Number.isFinite(effect.progress) ? Math.floor(effect.progress) : null;
    if (kind === 'P07') {
      const count = Math.max(0, Math.min(3, progress ?? 0));
      hint = `只可吞普通小物 · ${count}/3`;
    } else if (kind === 'P09' && progress !== null) {
      const count = Math.max(0, Math.min(4, progress));
      hint = `移动会留下可抢糖果 · ${count}/4`;
    }
    setText(this.effectNameEl, info.name);
    setText(this.effectHintEl, hint);
    setText(this.effectTimeEl, `${formatPenaltySeconds(effect.untilTick - t)}秒`);
    this.effectEl.dataset.kind = kind;
    setShown(this.effectEl, true);
    this.setDark(kind === 'P01');
  }

  private resolveTargets(
    rawTargets: readonly string[] | undefined,
    selfId: string,
    players: readonly { playerId: string; name: string }[],
  ): PenaltyPlayerRef[] {
    if (!Array.isArray(rawTargets) || rawTargets.length === 0) return [];
    const names = new Map<string, string>();
    for (const p of players) {
      if (!p || typeof p.playerId !== 'string') continue;
      if (names.has(p.playerId)) continue;
      const name = typeof p.name === 'string' && p.name.trim() ? p.name.trim() : p.playerId;
      names.set(p.playerId, name);
    }
    const seen = new Set<string>();
    const out: PenaltyPlayerRef[] = [];
    for (const raw of rawTargets) {
      if (typeof raw !== 'string' || raw === selfId || seen.has(raw)) continue;
      const name = names.get(raw);
      if (name === undefined) continue;
      seen.add(raw);
      out.push({ playerId: raw, name });
    }
    return out;
  }

  private renderTargets(targets: readonly PenaltyPlayerRef[]): void {
    this.targetsEl.replaceChildren();
    this.targetButtons.clear();
    this.targetIds.clear();
    if (targets.length === 0) {
      this.targetsEl.append(el('span', 'pu-empty', '暂无可选对手'));
      return;
    }
    for (const p of targets) {
      const btn = el('button', 'pu-target', p.name);
      btn.type = 'button';
      btn.dataset.targetId = p.playerId;
      btn.setAttribute('aria-pressed', 'false');
      btn.title = p.name;
      this.targetsEl.append(btn);
      this.targetButtons.set(p.playerId, btn);
      this.targetIds.add(p.playerId);
    }
  }

  private renderOffer(offerId: string, kind: PenaltyId | string, remainingTicks: number, _targets: readonly PenaltyPlayerRef[]): void {
    const info = isKnownPenalty(kind) ? PENALTY_TEXT[kind] : FALLBACK_TEXT;
    this.offerEl.dataset.kind = kind;
    this.offerEl.dataset.offerId = offerId;
    setText(this.offerNameEl, info.name);
    setText(this.offerDescEl, info.offer);
    setText(this.offerTimeEl, `剩余 ${formatPenaltySeconds(remainingTicks)} 秒`);
  }

  private syncOfferControls(): void {
    const pending = this.isPending();
    const selected = this.selectedId;
    const sig = `${this.offerId}|${this.targetsSig}|${selected ?? ''}|${pending ? '1' : '0'}`;
    if (sig === this.controlsSig) return;
    this.controlsSig = sig;
    for (const [id, btn] of this.targetButtons) {
      const isSelected = id === selected;
      btn.classList.toggle('is-selected', isSelected);
      btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
      btn.disabled = pending;
    }
    this.confirmBtn.disabled = pending || selected === null || !this.targetIds.has(selected);
    this.abandonBtn.disabled = pending;
    this.offerEl.classList.toggle('is-pending', pending);
  }

  private isPending(): boolean {
    return this.offerId !== '' && this.pendingOfferId === this.offerId && this.pendingTarget !== undefined;
  }

  private clearPending(): void {
    this.pendingOfferId = '';
    this.pendingTarget = undefined;
    this.controlsSig = '';
  }

  private submit(offerId: string, target: string | null): void {
    if (this.pendingOfferId === offerId && this.pendingTarget !== undefined) return;
    this.pendingAt = this.latestTick;
    this.pendingOfferId = offerId;
    this.pendingTarget = target;
    this.controlsSig = '';
    this.syncOfferControls();
    try {
      if (this.send({ type: 'target', id: offerId, target }) === false) {
        this.clearPending();
        this.syncOfferControls();
      }
    } catch (err) {
      if (this.pendingOfferId === offerId && this.pendingTarget === target) {
        this.clearPending();
        this.syncOfferControls();
      }
      console.error('penalty action failed', err);
    }
  }

  private resetOffer(clearDom: boolean): void {
    this.offerId = '';
    this.selectedId = null;
    this.pendingOfferId = '';
    this.pendingTarget = undefined;
    this.targetsSig = '';
    this.controlsSig = '';
    this.offerDeadlineLocal = 0;
    this.lastOfferUntil = 0;
    this.freezeOfferId = '';
    this.freezeRemaining = 0;
    this.targetIds.clear();
    if (clearDom) {
      this.targetButtons.clear();
      this.targetsEl.replaceChildren();
      this.offerEl.classList.remove('is-pending', 'is-selected');
      this.confirmBtn.disabled = true;
      this.abandonBtn.disabled = false;
    }
  }

  private hideOffer(): void {
    setShown(this.offerEl, false);
  }

  private hideEffect(): void {
    setShown(this.effectEl, false);
    this.effectEl.removeAttribute('data-kind');
  }

  private hideDark(): void {
    setShown(this.darkEl, false);
    this.darkEl.classList.remove('is-active');
    this.darkEl.removeAttribute('data-kind');
  }

  private setDark(active: boolean): void {
    if (!active) {
      this.hideDark();
      return;
    }
    this.darkEl.dataset.kind = 'P01';
    this.darkEl.classList.add('is-active');
    setShown(this.darkEl, true);
  }
}
