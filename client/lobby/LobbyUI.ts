import './lobby.css';
import type { LobbyController } from './controller';
import {
  HOLE_COLORS,
  MAX_SEATS,
  ROOM_CODE_LENGTH,
  buildInviteLink,
  canHostStart,
  isHostTransferCandidate,
  parseInviteCode,
  sanitizeRoomCode,
  truncateNickname,
  type LobbyViewState,
  type MemberView,
  type OnlineResultView,
  type RoomView,
} from './model';

export interface LobbyUIOptions {
  controller: LobbyController;
  /** Element to mount into (usually #app). Falls back to document.body. */
  container?: HTMLElement | null;
  /** Called when the player presses "返回主界面" on the entry screen. */
  onExit?: () => void;
  /** Optional UI click hook (audio etc.). */
  onUiSound?: (kind: 'click' | 'select' | 'error') => void;
}

const ICON_CROWN =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.2 8l4.7 3.4L12 4.6l4.1 6.8L20.8 8l-1.7 10H4.9z" fill="currentColor"/><rect x="4.9" y="18.8" width="14.2" height="2.3" rx="1.15" fill="currentColor"/></svg>';
const ICON_COPY =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8.5" y="8.5" width="11" height="11" rx="2.6" fill="none" stroke="currentColor" stroke-width="2.2"/><path d="M15.5 5.5h-8a2 2 0 0 0-2 2v8" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>';
const ICON_LINK =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 14a4.2 4.2 0 0 0 6 0l3-3a4.2 4.2 0 0 0-6-6l-1.2 1.2M14 10a4.2 4.2 0 0 0-6 0l-3 3a4.2 4.2 0 0 0 6 6l1.2-1.2" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"/></svg>';
const ICON_EXIT =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 5H6.5A1.5 1.5 0 0 0 5 6.5v11A1.5 1.5 0 0 0 6.5 19H10M14.5 8l4 4-4 4M18.5 12H10" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_CHECK =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.6l4.3 4.3L19 7" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_BACK =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 6l-6 6 6 6" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_AI =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="7.5" width="14" height="11" rx="3.2" fill="currentColor"/><circle cx="9.6" cy="13" r="1.5" fill="#fff8eb"/><circle cx="14.4" cy="13" r="1.5" fill="#fff8eb"/><path d="M12 4v3.5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/><circle cx="12" cy="3.6" r="1.4" fill="currentColor"/></svg>';
const ICON_TRANSFER =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 9.5h13.2l-3.1-3.1M19.5 14.5H6.3l3.1 3.1" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function esc(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the legacy path (e.g. denied permission)
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

function holeAvatar(colorA: string, colorB: string, sizeClass = ''): string {
  return `<span class="mp-hole${sizeClass ? ` ${sizeClass}` : ''}" style="--a:${esc(colorA)};--b:${esc(colorB)}" aria-hidden="true"></span>`;
}

function copyButtonLabel(base: string, copied: string, active: boolean): string {
  return active ? copied : base;
}

function stableKey(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'object') {
    if (Array.isArray(value)) return `[${value.map((item) => stableKey(item)).join(',')}]`;
    const obj = value as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of Object.keys(obj).sort()) {
      if (obj[key] === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${stableKey(obj[key])}`);
    }
    return `{${parts.join(',')}}`;
  }
  return `${typeof value}:${String(value)}`;
}

/** Snapshot key of every view-state field except the frequently ticking RTT. */
function stateKeyIgnoringRtt(state: LobbyViewState): string {
  const { rttMs: _rttMs, ...rest } = state;
  return stableKey(rest);
}

export class LobbyUI {
  readonly root: HTMLDivElement;
  private readonly controller: LobbyController;
  private readonly onExit: (() => void) | undefined;
  private readonly onUiSound: ((kind: 'click' | 'select' | 'error') => void) | undefined;
  private unsubscribe: (() => void) | null = null;
  private state: LobbyViewState;
  private readonly drafts: { name: string; code: string };
  private readonly inviteCode: string;
  private formError: string | null = null;
  private copyFeedback: { key: 'code' | 'link'; text: string } | null = null;
  private copyTimer: number | null = null;
  private tickTimer: number | null = null;
  private tickMode: 'countdown' | 'reconnect' | null = null;
  private countdownFallbackEnd = 0;
  private lastCountdownText = '';
  private lastServerError: string | null = null;
  private dismissedServerError: string | null = null;
  private lastScreenKey = '';
  private renderedStateKey = '';
  private open = false;
  /** True while an IME composition is active on one of the entry inputs. */
  private composing = false;
  /** Set when the visitor of an invite link explicitly chooses to create their own room instead. */
  private explicitCreate = false;
  /** Tracks modal focus restoration across rerenders. */
  private transferDialogActive = false;

  constructor(options: LobbyUIOptions) {
    this.controller = options.controller;
    this.onExit = options.onExit;
    this.onUiSound = options.onUiSound;
    this.state = this.controller.getViewState();
    this.drafts = { name: truncateNickname(this.state.profile.name), code: '' };
    this.inviteCode = parseInviteCode(window.location.search, window.location.hash);
    if (this.inviteCode) this.drafts.code = this.inviteCode;
    this.lastServerError = this.state.error;

    const root = document.createElement('div');
    root.className = 'mp-lobby is-hidden';
    root.dataset.mpRoot = '1';
    root.addEventListener('click', this.onClick);
    root.addEventListener('input', this.onInput);
    root.addEventListener('keydown', this.onKeyDown);
    root.addEventListener('compositionstart', this.onCompositionStart);
    root.addEventListener('compositionend', this.onCompositionEnd);
    root.addEventListener('focusout', this.onFocusOut);
    root.addEventListener('focusin', this.onFocusIn);
    this.root = root;
    const container = options.container ?? document.getElementById('app') ?? document.body;
    container.appendChild(root);

    this.unsubscribe = this.controller.subscribe((next) => this.onState(next));
  }

  /** Shows the lobby (entry or the current room screen). */
  show(): void {
    this.open = true;
    this.state = this.controller.getViewState();
    if (this.inviteCode && !this.explicitCreate && this.state.phase === 'entry' && !this.drafts.code) {
      this.drafts.code = this.inviteCode;
    }
    this.render();
    if (this.state.phase === 'entry' && this.inviteFlow()) {
      window.requestAnimationFrame(() => {
        if (this.open && this.state.phase === 'entry') this.focusField('name');
      });
    }
  }

  /** Hides the lobby without changing the session (used while the game HUD is active). */
  hide(): void {
    this.open = false;
    this.lastScreenKey = '';
    this.renderedStateKey = '';
    this.stopTick();
    this.root.classList.add('is-hidden');
    this.root.innerHTML = '';
  }

  isOpen(): boolean {
    return this.open;
  }

  destroy(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.stopTick();
    if (this.copyTimer !== null) window.clearTimeout(this.copyTimer);
    this.root.remove();
  }

  /** Read-only view of what is currently rendered (used by tests). */
  getDraftState(): { name: string; code: string; formError: string | null } {
    return { name: this.drafts.name, code: this.drafts.code, formError: this.formError };
  }

  // -------------------------------------------------------------------------
  // State -> render
  // -------------------------------------------------------------------------

  private onState(next: LobbyViewState): void {
    const prev = this.state;
    const nextKey = stateKeyIgnoringRtt(next);
    this.state = next;
    if (next.error !== this.lastServerError) {
      if (next.error) {
        this.formError = null;
        this.dismissedServerError = null;
      }
      this.lastServerError = next.error;
    }
    if (next.phase === 'lobby' && prev.phase === 'result') {
      // New round lobby after rematch: nothing special, ready state comes from the server.
    }
    if (next.phase === 'countdown' && prev.phase !== 'countdown') {
      const secs = next.room?.countdownSeconds ?? 3;
      this.countdownFallbackEnd = performance.now() + Math.max(0, secs) * 1000;
    }
    if (next.phase === 'entry' && next.connection === 'idle') {
      // Keep drafts so a failed join can be retried without retyping.
    }
    if (!this.open) return;
    if (nextKey === this.renderedStateKey) {
      // RTT ticks (or duplicate/in-place emits) must not rebuild the screen: keep
      // button press targets, panel scroll and countdown/result animations intact.
      if (this.lastScreenKey !== '') this.paintRtt();
      return;
    }
    this.render();
  }

  private rttLabel(ms: number | null): string {
    return ms !== null ? ` · 延迟 ${Math.max(0, Math.round(ms))} ms` : '';
  }

  private paintRtt(): void {
    const el = this.root.querySelector<HTMLElement>('[data-rtt]');
    if (el) el.textContent = this.rttLabel(this.state.rttMs);
  }

  private visibleContent(s: LobbyViewState): { html: string; ghost: boolean; hidden: boolean } {
    const reconnectOverlay = s.connection === 'reconnecting' ? this.renderReconnect(s) : '';
    if (s.phase === 'playing') {
      return { html: reconnectOverlay, ghost: true, hidden: s.connection !== 'reconnecting' };
    }
    let screen = '';
    if (s.phase === 'entry') screen = this.renderEntry(s);
    else if (s.phase === 'lobby' || s.phase === 'countdown') {
      if (!s.room) screen = this.renderEntry(s);
      else if (s.phase === 'countdown') screen = this.renderCountdown(s, s.room);
      else screen = this.renderRoom(s, s.room);
    } else if (s.phase === 'result') screen = this.renderResult(s);
    return { html: screen + reconnectOverlay, ghost: false, hidden: false };
  }

  private render(): void {
    const s = this.state;
    const active = document.activeElement as HTMLElement | null;
    const focusField = active && this.root.contains(active) ? active.dataset.field ?? null : null;
    let selStart: number | null = null;
    let selEnd: number | null = null;
    if (focusField && active instanceof HTMLInputElement) {
      try {
        selStart = active.selectionStart;
        selEnd = active.selectionEnd;
      } catch {
        // ignore
      }
    }

    const wasHidden = this.root.classList.contains('is-hidden');
    const wasTransferDialogActive = this.transferDialogActive;
    const { html, ghost, hidden } = this.visibleContent(s);
    if (hidden) {
      this.stopTick();
      this.lastScreenKey = '';
      this.renderedStateKey = stateKeyIgnoringRtt(s);
      this.root.className = `mp-lobby is-hidden mp-phase-${s.phase}`;
      this.root.dataset.connection = s.connection;
      this.root.innerHTML = '';
      return;
    }
    const screenKey = `${s.phase}:${s.room?.code ?? ''}:${s.phase === 'countdown' ? s.room?.roundId ?? '' : ''}:${s.phase === 'result' ? s.result?.roundId ?? '' : ''}:${s.connection === 'reconnecting' ? 'reconnect' : ''}`;
    const isStatic = screenKey === this.lastScreenKey && this.lastScreenKey !== '';
    const oldPanel = this.root.querySelector<HTMLElement>('.mp-panel');
    const keepScroll = isStatic && oldPanel !== null;
    const scrollTop = keepScroll ? oldPanel.scrollTop : 0;
    const scrollLeft = keepScroll ? oldPanel.scrollLeft : 0;
    this.lastScreenKey = screenKey;
    this.renderedStateKey = stateKeyIgnoringRtt(s);
    this.root.className = `mp-lobby mp-phase-${s.phase}${ghost ? ' is-ghost' : ''}${isStatic ? ' mp-static' : ''}`;
    this.root.dataset.connection = s.connection;
    this.root.innerHTML = html;
    if (keepScroll) {
      const panel = this.root.querySelector<HTMLElement>('.mp-panel');
      if (panel) {
        panel.scrollTop = scrollTop;
        panel.scrollLeft = scrollLeft;
      }
    }

    const transferDialog = this.root.querySelector<HTMLElement>('.mp-transfer');
    this.transferDialogActive = transferDialog !== null;
    if (transferDialog) {
      this.ensureTransferFocus(transferDialog, !wasTransferDialogActive);
    } else if (wasTransferDialogActive) {
      const trigger = this.root.querySelector<HTMLButtonElement>('[data-action="open-transfer"]:not(:disabled)');
      const panel = this.root.querySelector<HTMLElement>('.mp-room');
      (trigger ?? panel)?.focus({ preventScroll: true });
    }

    if (focusField) {
      const el = this.root.querySelector<HTMLInputElement>(`[data-field="${focusField}"]`);
      if (el && !el.disabled) {
        el.focus({ preventScroll: true });
        if (selStart !== null && el.type === 'text') {
          try {
            el.setSelectionRange(selStart, selEnd ?? selStart);
          } catch {
            // ignore
          }
        }
      }
    }
    if (wasHidden) this.root.classList.remove('is-hidden');
    this.syncTick();
  }

  private ensureTransferFocus(dialog: HTMLElement, force: boolean): void {
    const active = document.activeElement as HTMLElement | null;
    if (!force && active && dialog.contains(active) && !(active instanceof HTMLButtonElement && active.disabled)) return;
    const target =
      dialog.querySelector<HTMLButtonElement>('.mp-transfer-option.is-selected:not(:disabled)') ??
      dialog.querySelector<HTMLButtonElement>('.mp-transfer-option:not(:disabled)') ??
      dialog.querySelector<HTMLButtonElement>('[data-action="cancel-transfer"]:not(:disabled)') ??
      dialog.querySelector<HTMLButtonElement>('button:not(:disabled)');
    if (target) target.focus({ preventScroll: true });
    else dialog.focus({ preventScroll: true });
  }

  private errorText(s: LobbyViewState): string {
    if (this.formError) return this.formError;
    if (s.error && s.error !== this.dismissedServerError) return s.error;
    return '';
  }

  /** True while the entry is following an invite link (join-first layout) and the visitor has not switched to creating. */
  private inviteFlow(): boolean {
    return this.inviteCode !== '' && !this.explicitCreate;
  }

  /**
   * What Enter in the nickname field should do right now:
   *  - explicit "改为创建自己的房间" → create,
   *  - any room code typed (even partial / edited invite code) → join (and prompt to complete),
   *  - invite link flow even with the code cleared → join (and prompt to complete),
   *  - plain entry with an empty code → create.
   */
  private entryIntent(): 'create' | 'join' {
    if (this.explicitCreate) return 'create';
    if (this.drafts.code.length > 0) return 'join';
    if (this.inviteCode !== '') return 'join';
    return 'create';
  }

  private renderEntry(s: LobbyViewState): string {
    const profile = s.profile;
    const busy = s.busy || s.connection === 'connecting';
    const err = this.errorText(s);
    const code = this.drafts.code;
    const isInvite = this.inviteFlow();
    const codeHighlight = isInvite && code === this.inviteCode;
    const intent = this.entryIntent();
    const colors = HOLE_COLORS.map((c) => {
      const selected = c.id === profile.colorId;
      return (
        `<button type="button" class="mp-color${selected ? ' is-selected' : ''}" data-action="pick-color" data-color="${c.id}" role="radio" aria-checked="${selected ? 'true' : 'false'}" aria-label="${c.name}" title="${c.name}" style="--a:${c.colorA};--b:${c.colorB}"${busy ? ' disabled' : ''}>` +
        `<span class="mp-color-dot" aria-hidden="true"></span>` +
        `</button>`
      );
    }).join('');

    const joinCard =
      `<div class="mp-card mp-join${codeHighlight ? ' is-invite' : ''}">` +
      `<label class="mp-card-title" for="mp-code-input">${isInvite ? '收到好友邀请 · 加入房间' : '加入好友房间'}</label>` +
      `<div class="mp-code-row">` +
      `<input class="mp-input mp-code-input" id="mp-code-input" data-field="code" type="text" inputmode="text" autocapitalize="characters" autocomplete="off" autocorrect="off" spellcheck="false" maxlength="${ROOM_CODE_LENGTH}" enterkeyhint="go" placeholder="六位房间码" aria-label="六位房间码" value="${esc(code)}"${busy ? ' disabled' : ''}>` +
      `</div>` +
      `<button type="button" class="mp-btn ${isInvite ? 'mp-btn-primary' : 'mp-btn-cyan'} mp-btn-wide" data-action="join"${busy ? ' disabled' : ''}>` +
      `${busy ? '<span class="mp-spinner" aria-hidden="true"></span>连接中…' : '加入房间'}` +
      `</button>` +
      `</div>`;
    const createCard =
      `<div class="mp-card mp-create">` +
      `<div class="mp-card-title">我来当房主</div>` +
      `<button type="button" class="mp-btn mp-btn-primary mp-btn-wide" data-action="create"${busy ? ' disabled' : ''}>` +
      `${busy ? '<span class="mp-spinner" aria-hidden="true"></span>连接中…' : '创建房间'}` +
      `</button>` +
      `</div>`;
    const rightCol = isInvite
      ? joinCard +
        `<button type="button" class="mp-btn mp-btn-ghost mp-btn-switch" data-action="use-create"${busy ? ' disabled' : ''}>改为创建自己的房间</button>`
      : createCard + joinCard;
    const footExtra =
      !isInvite && this.inviteCode
        ? `<button type="button" class="mp-btn mp-btn-ghost" data-action="use-invite"${busy ? ' disabled' : ''}>使用邀请码 ${esc(this.inviteCode)}</button>`
        : '';

    return (
      `<div class="mp-scrim" aria-hidden="true"></div>` +
      `<section class="mp-panel mp-entry${isInvite ? ' is-invite' : ''}" data-intent="${intent}" role="dialog" aria-modal="true" aria-label="${isInvite ? '加入好友房间' : '好友对战'}">` +
      `<div class="mp-entry-head">` +
      `<div class="mp-eyebrow">${isInvite ? '好友对战 · 收到邀请' : '好友对战 · 2–8 人'}</div>` +
      `<h2 class="mp-title">${isInvite ? '加入好友的房间' : '一起吞噬'}</h2>` +
      `</div>` +
      `<div class="mp-entry-body">` +
      `<div class="mp-entry-left">` +
      `<div class="mp-field">` +
      `<label class="mp-label" for="mp-name-input">昵称</label>` +
      `<input class="mp-input" id="mp-name-input" data-field="name" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="${isInvite ? 'go' : 'done'}" placeholder="输入昵称" value="${esc(this.drafts.name)}"${busy ? ' disabled' : ''}>` +
      `</div>` +
      `<div class="mp-field">` +
      `<span class="mp-label">洞口颜色</span>` +
      `<div class="mp-colors" role="radiogroup" aria-label="洞口颜色">${colors}</div>` +
      `</div>` +
      `</div>` +
      `<div class="mp-entry-right">` +
      rightCol +
      `</div>` +
      `</div>` +
      `<div class="mp-error${err ? '' : ' is-empty'}" role="alert" data-error>${esc(err)}</div>` +
      `<div class="mp-entry-foot">` +
      `<button type="button" class="mp-btn mp-btn-ghost mp-btn-back" data-action="close">${ICON_BACK}<span>返回主界面</span></button>` +
      footExtra +
      `</div>` +
      `</section>`
    );
  }

  private renderMember(m: MemberView): string {
    const tags: string[] = [];
    if (m.isSelf) tags.push('<span class="mp-tag mp-tag-me">你</span>');
    if (m.isHost) tags.push(`<span class="mp-tag mp-tag-host">${ICON_CROWN}<span>房主</span></span>`);
    if (m.isAi) {
      tags.push(
        `<span class="mp-tag mp-tag-ai">${ICON_AI}<span>${m.aiTakeover ? 'AI 接管' : 'AI'}</span></span>`,
      );
    } else if (!m.online) {
      tags.push('<span class="mp-tag mp-tag-off">掉线</span>');
    }
    let status: string;
    let statusClass: string;
    if (m.isAi) {
      status = m.aiTakeover ? 'AI 接管中' : 'AI 就绪';
      statusClass = ' is-ai';
    } else if (!m.online) {
      status = '等待重连';
      statusClass = ' is-off';
    } else if (m.ready) {
      status = '已准备';
      statusClass = ' is-on';
    } else {
      status = '未准备';
      statusClass = '';
    }
    const check = m.ready || m.isAi ? `<span class="mp-ready-ic" aria-hidden="true">${ICON_CHECK}</span>` : '';
    return (
      `<div class="mp-member${m.isSelf ? ' is-self' : ''}${m.ready ? ' is-ready' : ''}${!m.online && !m.isAi ? ' is-offline' : ''}" data-member="${esc(m.playerId)}">` +
      holeAvatar(m.colorA, m.colorB) +
      `<span class="mp-member-main">` +
      `<span class="mp-member-name"><span class="mp-member-name-text">${esc(m.name)}</span>${tags.join('')}</span>` +
      `</span>` +
      `<span class="mp-ready${statusClass}">${check}<span>${status}</span></span>` +
      `</div>`
    );
  }

  private renderRoom(s: LobbyViewState, room: RoomView): string {
    const members = room.members;
    const self = members.find((m) => m.isSelf) ?? null;
    const isHost = self !== null && room.hostId === self.playerId;
    const hostOnline = members.some((m) => m.playerId === room.hostId && m.online);
    const emptySlots = Math.max(0, MAX_SEATS - members.length);
    const gate = canHostStart(room, self?.playerId ?? null);
    const err = this.errorText(s);
    const copyCode = this.copyFeedback?.key === 'code';
    const copyLink = this.copyFeedback?.key === 'link';

    const memberHtml = members.map((m) => this.renderMember(m)).join('');
    let emptyHtml = '';
    for (let i = 0; i < emptySlots; i++) {
      emptyHtml += `<div class="mp-seat-empty" aria-hidden="true"><span class="mp-seat-plus">+</span><span>空位</span></div>`;
    }
    const aiGhost = room.aiFill && emptySlots > 0 ? `<div class="mp-seat-ai">${ICON_AI}<span>开局时 AI 补位至 ${MAX_SEATS} 席</span></div>` : '';
    const readyCount = members.filter((m) => !m.isAi && m.ready).length;
    const humanCount = members.filter((m) => !m.isAi).length;
    const onlineHumans = members.filter((m) => !m.isAi && m.online).length;

    let gateText: string;
    let gateClass = '';
    if (gate.ok) {
      gateText = gate.reason;
      gateClass = ' is-ok';
    } else if (!isHost && onlineHumans >= 2 && readyCount >= onlineHumans) {
      gateText = '全员就绪，等待房主开始';
      gateClass = ' is-wait';
    } else {
      gateText = gate.reason;
    }

    const aiSwitch =
      `<button type="button" class="mp-switch${room.aiFill ? ' is-on' : ''}" role="switch" aria-checked="${room.aiFill ? 'true' : 'false'}" data-action="toggle-ai" aria-label="AI 补位"${isHost && !s.busy ? '' : ' disabled'}>` +
      `<span class="mp-switch-track" aria-hidden="true"><span class="mp-switch-thumb"></span></span>` +
      `<span class="mp-switch-text"><b>AI 补位</b><em>${room.aiFill ? (isHost ? `开局补至 ${MAX_SEATS} 席` : `已开启 · 补至 ${MAX_SEATS} 席`) : '已关闭'}</em></span>` +
      `</button>`;

    const readyBtn = self
      ? `<button type="button" class="mp-btn mp-btn-wide ${self.ready ? 'mp-btn-soft mp-btn-ready-on' : 'mp-btn-primary'}" data-action="ready"${s.busy ? ' disabled' : ''}>` +
        `${self.ready ? `${ICON_CHECK}<span>取消准备</span>` : '<span>准备</span>'}` +
        `</button>`
      : '';
    const startBtn = isHost
      ? `<button type="button" class="mp-btn mp-btn-gold mp-btn-wide mp-btn-start" data-action="start"${gate.ok && !s.busy ? '' : ' disabled'}>` +
        `<span>开始游戏</span>` +
        `</button>`
      : '';
    const canTransferHost =
      isHost && self !== null && !self.isAi && !self.aiTakeover && self.online && s.connection === 'connected';
    const transferCandidates = members.filter(isHostTransferCandidate);
    const transferBtn = canTransferHost
      ? `<button type="button" class="mp-btn mp-btn-soft mp-btn-sm mp-transfer-open" data-action="open-transfer" aria-haspopup="dialog"${transferCandidates.length > 0 && !s.busy && !s.transferHostSubmitting ? '' : ' disabled'}>` +
        `${ICON_TRANSFER}<span>转让房主</span>` +
        `</button>`
      : '';
    const transferDialog = s.transferHostOpen && canTransferHost ? this.renderHostTransfer(s, room) : '';

    const notice = s.notice ? `<div class="mp-notice" role="status">${esc(s.notice)}</div>` : '';
    const rtt = this.rttLabel(s.rttMs);
    const roundTag = room.roundNumber > 1 ? ` · 第 ${room.roundNumber} 局` : '';

    return (
      `<div class="mp-scrim" aria-hidden="true"></div>` +
      `<section class="mp-panel mp-room" role="dialog" aria-modal="true" aria-label="好友房间" tabindex="-1"${transferDialog ? ' inert aria-hidden="true"' : ''}>` +
      `<header class="mp-room-head">` +
      `<div class="mp-room-head-left">` +
      `<div class="mp-eyebrow">好友房间${roundTag}</div>` +
      `<div class="mp-room-code-wrap">` +
      `<span class="mp-code-label">房间码</span>` +
      `<b class="mp-room-code" data-room-code>${esc(room.code)}</b>` +
      `<button type="button" class="mp-copy-btn${copyCode ? ' is-copied' : ''}" data-action="copy-code" aria-label="复制房间码">${ICON_COPY}<span>${copyButtonLabel('复制', '已复制', copyCode)}</span></button>` +
      `</div>` +
      `</div>` +
      `<div class="mp-room-head-actions">` +
      `<button type="button" class="mp-btn mp-btn-cyan mp-btn-sm mp-copy-link${copyLink ? ' is-copied' : ''}" data-action="copy-link">${ICON_LINK}<span>${copyButtonLabel('复制邀请链接', '已复制邀请链接', copyLink)}</span></button>` +
      `<button type="button" class="mp-icon-btn" data-action="leave" aria-label="退出房间" title="退出房间">${ICON_EXIT}</button>` +
      `</div>` +
      `</header>` +
      notice +
      `<div class="mp-room-body">` +
      `<div class="mp-seats">` +
      `<div class="mp-seats-head"><span class="mp-seats-title">成员</span><span class="mp-seats-meta"><b>${members.length}</b> / ${MAX_SEATS} 席 · 真人 ${humanCount} · 已准备 ${readyCount}</span></div>` +
      `<div class="mp-member-list" role="list">${memberHtml}${emptyHtml}${aiGhost}</div>` +
      `</div>` +
      `<aside class="mp-side">` +
      `<div class="mp-side-card">` +
      `<div class="mp-side-label">${isHost ? '房主设置' : '房间设置'}</div>` +
      aiSwitch +
      `</div>` +
      `<div class="mp-gate${gateClass}" data-start-gate>${esc(gateText)}</div>` +
      `<div class="mp-actions">` +
      readyBtn +
      startBtn +
      transferBtn +
      `</div>` +
      `<div class="mp-error${err ? '' : ' is-empty'}" role="alert" data-error>${esc(err)}</div>` +
      `<button type="button" class="mp-btn mp-btn-ghost mp-btn-leave" data-action="leave"><span>退出房间</span></button>` +
      `</aside>` +
      `</div>` +
      `<footer class="mp-room-foot">` +
      `<span class="mp-conn"><span class="mp-conn-dot" aria-hidden="true"></span><span>已连接</span><span data-rtt>${rtt}</span></span>` +
      `<span class="mp-foot-note">${hostOnline || room.hostId === null ? '' : '房主掉线，正在等待重连'}</span>` +
      `</footer>` +
      `</section>` +
      transferDialog
    );
  }

  private renderHostTransfer(s: LobbyViewState, room: RoomView): string {
    const candidates = room.members.filter(isHostTransferCandidate);
    const target = candidates.find((m) => m.playerId === s.transferHostTargetId) ?? null;
    const busy = s.transferHostSubmitting;
    const err = this.errorText(s);
    const options = candidates
      .map((m) => {
        const selected = target?.playerId === m.playerId;
        return (
          `<button type="button" class="mp-transfer-option${selected ? ' is-selected' : ''}" data-action="pick-transfer" data-player-id="${esc(m.playerId)}" role="option" aria-selected="${selected ? 'true' : 'false'}"${busy ? ' disabled' : ''}>` +
          holeAvatar(m.colorA, m.colorB, 'mp-hole-sm') +
          `<span class="mp-transfer-option-main">` +
          `<span class="mp-transfer-option-name">${esc(m.name)}</span>` +
          `<span class="mp-transfer-option-meta">${m.ready ? '已准备' : '未准备'}</span>` +
          `</span>` +
          `<span class="mp-transfer-option-check" aria-hidden="true">${selected ? ICON_CHECK : ''}</span>` +
          `</button>`
        );
      })
      .join('');
    const list =
      candidates.length > 0
        ? `<div class="mp-transfer-list" role="listbox" aria-label="选择新房主">${options}</div>`
        : `<div class="mp-transfer-empty">当前没有可转让的在线队友</div>`;
    const confirm = target
      ? `<div class="mp-transfer-confirm" role="group" aria-label="确认转让房主">` +
        `<div class="mp-transfer-confirm-label">确认转让给</div>` +
        `<div class="mp-transfer-confirm-target">${holeAvatar(target.colorA, target.colorB, 'mp-hole-sm')}<b class="mp-transfer-confirm-name">${esc(target.name)}</b></div>` +
        `<div class="mp-transfer-confirm-actions">` +
        `<button type="button" class="mp-btn mp-btn-primary mp-btn-sm" data-action="confirm-transfer"${busy ? ' disabled' : ''}>${busy ? '<span class="mp-spinner" aria-hidden="true"></span>转让中…' : '确认转让'}</button>` +
        `<button type="button" class="mp-btn mp-btn-soft mp-btn-sm" data-action="cancel-transfer"${busy ? ' disabled' : ''}>取消</button>` +
        `</div>` +
        `</div>`
      : '';
    const cancelOnly = target
      ? ''
      : `<div class="mp-transfer-actions"><button type="button" class="mp-btn mp-btn-soft mp-btn-sm" data-action="cancel-transfer"${busy ? ' disabled' : ''}>取消</button></div>`;
    return (
      `<div class="mp-transfer-layer">` +
      `<div class="mp-transfer-scrim" aria-hidden="true"></div>` +
      `<section class="mp-transfer" role="dialog" aria-modal="true" aria-label="转让房主" tabindex="-1">` +
      `<div class="mp-transfer-head">` +
      `<h3 class="mp-transfer-title">转让房主</h3>` +
      `<button type="button" class="mp-transfer-close" data-action="cancel-transfer" aria-label="关闭转让房主"${busy ? ' disabled' : ''}>×</button>` +
      `</div>` +
      list +
      confirm +
      cancelOnly +
      `<div class="mp-error${err ? '' : ' is-empty'}" role="alert" data-error>${esc(err)}</div>` +
      `</section>` +
      `</div>`
    );
  }

  private renderCountdown(s: LobbyViewState, room: RoomView): string {
    const members = room.members;
    const avatars = members
      .map((m) => holeAvatar(m.colorA, m.colorB, 'mp-hole-sm'))
      .join('');
    const err = this.errorText(s);
    const remaining = this.countdownRemainingMs();
    const n = Math.max(0, Math.min(3, Math.ceil(remaining / 1000)));
    return (
      `<div class="mp-scrim" aria-hidden="true"></div>` +
      `<section class="mp-panel mp-countdown" role="dialog" aria-modal="true" aria-label="开局倒计时">` +
      `<div class="mp-eyebrow">好友房间 · 房间码 ${esc(room.code)}</div>` +
      `<div class="mp-count-stage">` +
      `<div class="mp-count-ring" data-count-ring style="--p:${(Math.min(1, remaining / 3000) * 360).toFixed(1)}deg">` +
      `<span class="mp-count-num" data-count-num>${n > 0 ? n : 'GO'}</span>` +
      `</div>` +
      `</div>` +
      `<h2 class="mp-title mp-count-title" data-count-title>${n > 0 ? '准备开战' : '出发！'}</h2>` +
      `<div class="mp-count-sub" data-count-sub>${n > 0 ? '全员就绪 · 席位已锁定' : '正在进入城市…'}</div>` +
      `<div class="mp-count-avatars" aria-hidden="true">${avatars}</div>` +
      `<div class="mp-error${err ? '' : ' is-empty'}" role="alert" data-error>${esc(err)}</div>` +
      `</section>`
    );
  }

  private renderResult(s: LobbyViewState): string {
    const result = s.result;
    if (!result) return '';
    const rows = result.rows
      .map((r) => {
        const tagMe = r.isSelf ? '<span class="mp-tag mp-tag-me">你</span>' : '';
        const tagAi = r.isAi ? `<span class="mp-tag mp-tag-ai">${ICON_AI}<span>AI</span></span>` : '';
        const tieTag = r.tiedCount > 1 && r.isChampion ? '<span class="mp-tag mp-tag-tie">并列</span>' : '';
        const rankMedal = r.rank === 1 ? ' is-gold' : r.rank === 2 ? ' is-silver' : r.rank === 3 ? ' is-bronze' : '';
        return (
          `<div class="mp-res-row${r.isSelf ? ' is-self' : ''}${r.isChampion ? ' is-champion' : ''}${r.tiedCount > 1 ? ' is-tied' : ''}" role="row" data-result-hole="${esc(r.holeId)}" data-rank="${r.rank}">` +
          `<span class="mp-res-rank${rankMedal}" role="cell">${r.isChampion ? ICON_CROWN : ''}<b>${r.rank}</b></span>` +
          `<span class="mp-res-player" role="cell">${holeAvatar(r.colorA, r.colorB, 'mp-hole-sm')}<span class="mp-res-name"><span class="mp-res-name-text">${esc(r.name)}</span>${tagMe}${tagAi}${tieTag}</span></span>` +
          `<span class="mp-res-score" role="cell">${r.score.toLocaleString('en-US')}</span>` +
          `<span class="mp-res-stat" role="cell">${r.buildingsEaten}</span>` +
          `<span class="mp-res-stat" role="cell">${r.holesEaten}</span>` +
          `</div>`
        );
      })
      .join('');

    let title: string;
    if (result.selfChampion) title = result.championCount > 1 ? '并列冠军！' : '冠军！';
    else title = result.selfRow ? `第 ${result.selfRow.rank} 名` : '本局结束';
    const titleClass = result.selfChampion ? ' is-win' : ' is-lose';
    const subParts = [`房间 ${result.roomCode}`, `共 ${result.rows.length} 名玩家`];
    if (result.championCount > 1) subParts.push(`${result.championCount} 人并列冠军`);
    const rematchDisabled = result.rematchPending ? ' disabled' : '';
    return (
      `<div class="mp-scrim" aria-hidden="true"></div>` +
      `<section class="mp-panel mp-result" role="dialog" aria-modal="true" aria-label="对局结算">` +
      `<div class="mp-eyebrow">好友对战 · 本局结算</div>` +
      `<h2 class="mp-title mp-result-title${titleClass}" data-result-title>${title}</h2>` +
      `<div class="mp-result-sub" data-result-sub>${esc(subParts.join(' · '))}</div>` +
      `<div class="mp-result-table" role="table" aria-label="最终排名">` +
      `<div class="mp-res-row mp-res-head" role="row">` +
      `<span role="columnheader">名次</span><span role="columnheader">玩家</span><span role="columnheader">总分</span><span role="columnheader">吞楼</span><span role="columnheader">吞对手</span>` +
      `</div>` +
      `<div class="mp-res-body">${rows}</div>` +
      `</div>` +
      `<div class="mp-error${this.errorText(s) ? '' : ' is-empty'}" role="alert" data-error>${esc(this.errorText(s))}</div>` +
      `<div class="mp-result-actions">` +
      `<button type="button" class="mp-btn mp-btn-primary mp-btn-rematch" data-action="rematch"${rematchDisabled}>${result.rematchPending ? '已准备 · 等待房主开始' : '再来一局'}</button>` +
      `<button type="button" class="mp-btn mp-btn-soft" data-action="leave">退出房间</button>` +
      `</div>` +
      `</section>`
    );
  }

  private renderReconnect(s: LobbyViewState): string {
    const deadline = s.reconnectDeadlineAt;
    const left = deadline !== null ? Math.max(0, Math.ceil((deadline - Date.now()) / 1000)) : null;
    const leftText = left !== null ? `<span data-reconnect-left>${left}</span> 秒` : '稍候';
    const windowMs = s.reconnectWindowMs && s.reconnectWindowMs > 0 ? s.reconnectWindowMs : 15000;
    const pct = left !== null ? Math.max(0, Math.min(100, (left / (windowMs / 1000)) * 100)) : 100;
    return (
      `<div class="mp-reconnect" role="alert" aria-live="assertive">` +
      `<div class="mp-reconnect-card">` +
      `<span class="mp-spinner mp-spinner-lg" aria-hidden="true"></span>` +
      `<div class="mp-reconnect-title">连接断开，正在重连…</div>` +
      `<div class="mp-reconnect-sub">第 ${Math.max(1, s.reconnectAttempt)} 次尝试 · 剩余 ${leftText}</div>` +
      `<div class="mp-reconnect-bar" aria-hidden="true"><span data-reconnect-bar style="width:${pct.toFixed(0)}%"></span></div>` +
      `<div class="mp-reconnect-actions">` +
      `<button type="button" class="mp-btn mp-btn-soft mp-btn-sm" data-action="reconnect-now">立即重连</button>` +
      `<button type="button" class="mp-btn mp-btn-ghost mp-btn-sm" data-action="leave">放弃重连</button>` +
      `</div>` +
      `</div>` +
      `</div>`
    );
  }

  // -------------------------------------------------------------------------
  // Ticking helpers (countdown display & reconnect banner only)
  // -------------------------------------------------------------------------

  private countdownRemainingMs(): number {
    const room = this.state.room;
    if (!room) return 0;
    if (room.countdownEndsAt !== null) return Math.max(0, room.countdownEndsAt - Date.now());
    if (room.countdownSeconds !== null) return Math.max(0, this.countdownFallbackEnd - performance.now());
    return 0;
  }

  private syncTick(): void {
    const s = this.state;
    const mode: 'countdown' | 'reconnect' | null =
      s.phase === 'countdown' && s.room && s.connection !== 'reconnecting'
        ? 'countdown'
        : s.connection === 'reconnecting'
          ? 'reconnect'
          : null;
    if (mode === null) {
      this.stopTick();
      return;
    }
    if (this.tickMode === mode && this.tickTimer !== null) {
      if (mode === 'countdown') this.paintCountdown();
      else this.paintReconnect();
      return;
    }
    this.stopTick();
    this.tickMode = mode;
    if (mode === 'countdown') {
      this.lastCountdownText = '';
      this.paintCountdown();
      this.tickTimer = window.setInterval(() => this.paintCountdown(), 80);
    } else {
      this.paintReconnect();
      this.tickTimer = window.setInterval(() => this.paintReconnect(), 200);
    }
  }

  private stopTick(): void {
    if (this.tickTimer !== null) {
      window.clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    this.tickMode = null;
  }

  private paintCountdown(): void {
    const remaining = this.countdownRemainingMs();
    const n = Math.max(0, Math.min(3, Math.ceil(remaining / 1000)));
    const text = n > 0 ? String(n) : 'GO';
    const numEl = this.root.querySelector<HTMLElement>('[data-count-num]');
    const ringEl = this.root.querySelector<HTMLElement>('[data-count-ring]');
    const titleEl = this.root.querySelector<HTMLElement>('[data-count-title]');
    const subEl = this.root.querySelector<HTMLElement>('[data-count-sub]');
    if (ringEl) ringEl.style.setProperty('--p', `${(Math.max(0, Math.min(1, remaining / 3000)) * 360).toFixed(1)}deg`);
    if (numEl && this.lastCountdownText !== text) {
      numEl.textContent = text;
      numEl.classList.toggle('is-go', n === 0);
      numEl.classList.remove('is-pop');
      void numEl.offsetWidth;
      numEl.classList.add('is-pop');
    }
    if (titleEl) titleEl.textContent = n > 0 ? '准备开战' : '出发！';
    if (subEl) subEl.textContent = n > 0 ? '全员就绪 · 席位已锁定' : '正在进入城市…';
    this.lastCountdownText = text;
  }

  private paintReconnect(): void {
    const deadline = this.state.reconnectDeadlineAt;
    if (deadline === null) return;
    const leftMs = Math.max(0, deadline - Date.now());
    const left = Math.ceil(leftMs / 1000);
    const windowMs = this.state.reconnectWindowMs && this.state.reconnectWindowMs > 0 ? this.state.reconnectWindowMs : 15000;
    for (const el of this.root.querySelectorAll<HTMLElement>('[data-reconnect-left]')) el.textContent = String(left);
    const bar = this.root.querySelector<HTMLElement>('[data-reconnect-bar]');
    if (bar) bar.style.width = `${Math.max(0, Math.min(100, (leftMs / windowMs) * 100)).toFixed(0)}%`;
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  private sound(kind: 'click' | 'select' | 'error'): void {
    this.onUiSound?.(kind);
  }

  private paintError(): void {
    const text = this.errorText(this.state);
    for (const el of this.root.querySelectorAll<HTMLElement>('[data-error]')) {
      el.textContent = text;
      el.classList.toggle('is-empty', text === '');
    }
  }

  private focusField(field: 'name' | 'code'): void {
    const el = this.root.querySelector<HTMLInputElement>(`[data-field="${field}"]`);
    if (el && !el.disabled) el.focus({ preventScroll: true });
  }

  private submitCreate(): void {
    const name = truncateNickname(this.drafts.name.trim());
    if (!name) {
      this.formError = '先给自己起个昵称';
      this.sound('error');
      this.paintError();
      this.focusField('name');
      return;
    }
    this.formError = null;
    this.drafts.name = name;
    this.controller.updateProfile({ name, colorId: this.state.profile.colorId });
    this.sound('click');
    this.controller.createRoom();
  }

  private submitJoin(): void {
    const name = truncateNickname(this.drafts.name.trim());
    const code = sanitizeRoomCode(this.drafts.code);
    this.drafts.code = code;
    if (!name) {
      this.formError = '先给自己起个昵称';
      this.sound('error');
      this.paintError();
      this.focusField('name');
      return;
    }
    if (code.length !== ROOM_CODE_LENGTH) {
      this.formError = '请输入六位房间码';
      this.sound('error');
      this.paintError();
      this.focusField('code');
      return;
    }
    this.formError = null;
    this.drafts.name = name;
    this.controller.updateProfile({ name, colorId: this.state.profile.colorId });
    this.sound('click');
    this.controller.joinRoom(code);
  }

  private flashCopy(key: 'code' | 'link', ok: boolean): void {
    const text = ok ? (key === 'link' ? '已复制邀请链接' : '已复制') : key === 'link' ? '复制失败，请手动复制链接' : '复制失败';
    this.copyFeedback = { key, text };
    if (this.copyTimer !== null) window.clearTimeout(this.copyTimer);
    this.copyTimer = window.setTimeout(() => {
      this.copyFeedback = null;
      this.copyTimer = null;
      if (this.open) this.render();
    }, 1600);
    if (ok) this.sound('click');
    else {
      this.formError = text;
      this.sound('error');
    }
    this.render();
    if (!ok) this.paintError();
  }

  private exitToMenu(): void {
    this.formError = null;
    this.composing = false;
    this.explicitCreate = false;
    this.drafts.code = this.inviteCode;
    this.controller.closeEntry();
    this.onExit?.();
  }

  private onClick = (event: MouseEvent): void => {
    const target = event.target as Element | null;
    const el = target?.closest<HTMLElement>('[data-action]');
    if (!el || !this.root.contains(el) || el.hasAttribute('disabled')) return;
    const action = el.dataset.action;
    const s = this.state;
    const room = s.room;
    const self = room?.members.find((m) => m.isSelf) ?? null;
    this.sound('click');

    switch (action) {
      case 'create':
        this.submitCreate();
        break;
      case 'join':
        this.submitJoin();
        break;
      case 'use-create':
        this.formError = null;
        this.explicitCreate = true;
        this.drafts.code = '';
        this.render();
        this.focusField('name');
        break;
      case 'use-invite':
        this.formError = null;
        this.explicitCreate = false;
        this.drafts.code = this.inviteCode;
        this.render();
        if (!this.drafts.name.trim()) this.focusField('name');
        break;
      case 'pick-color': {
        const colorId = el.dataset.color ?? 'pink';
        this.formError = null;
        this.dismissedServerError = this.state.error;
        this.sound('select');
        this.controller.updateProfile({ name: this.drafts.name, colorId });
        break;
      }
      case 'copy-code':
        if (room) void copyToClipboard(room.code).then((ok) => this.flashCopy('code', ok));
        break;
      case 'copy-link':
        if (room) void copyToClipboard(buildInviteLink(room.code)).then((ok) => this.flashCopy('link', ok));
        break;
      case 'ready':
        if (self && !self.isAi && room?.phase === 'lobby') this.controller.setReady(!self.ready);
        break;
      case 'toggle-ai':
        if (room && room.phase === 'lobby' && self && room.hostId === self.playerId) {
          this.sound('select');
          this.controller.setAiFill(!room.aiFill);
        }
        break;
      case 'open-transfer':
        if (
          room &&
          room.phase === 'lobby' &&
          self &&
          !self.isAi &&
          self.online &&
          room.hostId === self.playerId &&
          s.connection === 'connected' &&
          !s.transferHostSubmitting
        ) {
          this.controller.openHostTransfer();
        }
        break;
      case 'pick-transfer':
        if (el.dataset.playerId && !s.transferHostSubmitting) {
          this.sound('select');
          this.controller.selectHostTransferTarget(el.dataset.playerId);
        }
        break;
      case 'confirm-transfer':
        if (
          room &&
          room.phase === 'lobby' &&
          self &&
          room.hostId === self.playerId &&
          s.transferHostOpen &&
          s.transferHostTargetId &&
          !s.transferHostSubmitting
        ) {
          this.controller.confirmHostTransfer();
        }
        break;
      case 'cancel-transfer':
        if (!s.transferHostSubmitting) this.controller.cancelHostTransfer();
        break;
      case 'start':
        if (room && canHostStart(room, self?.playerId ?? null).ok) this.controller.startGame();
        break;
      case 'leave':
        this.formError = null;
        this.copyFeedback = null;
        this.controller.leaveRoom();
        break;
      case 'rematch':
        if (!s.result?.rematchPending) this.controller.rematch();
        break;
      case 'reconnect-now':
        this.controller.reconnectNow();
        break;
      case 'close':
        this.exitToMenu();
        break;
      default:
        break;
    }
  };

  private onInput = (event: Event): void => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) return;
    const field = target.dataset.field;
    if (field === 'name') {
      const raw = target.value;
      const composing = this.composing || (event instanceof InputEvent && event.isComposing);
      const next = truncateNickname(raw);
      if (!composing && raw !== next) this.replaceNicknameInput(target, next);
      this.drafts.name = next;
      if (this.formError || (this.state.error && this.state.error !== this.dismissedServerError)) {
        this.formError = null;
        this.dismissedServerError = this.state.error;
        this.paintError();
      }
    } else if (field === 'code') {
      const clean = sanitizeRoomCode(target.value);
      if (target.value !== clean) target.value = clean;
      this.drafts.code = clean;
      // Typing into the room-code field always means joining (never creates a room by accident).
      this.explicitCreate = false;
      if (this.formError || (this.state.error && this.state.error !== this.dismissedServerError)) {
        this.formError = null;
        this.dismissedServerError = this.state.error;
        this.paintError();
      }
      // Update invite highlight/intent without a full re-render (keeps caret & IME composition intact).
      const joinCard = this.root.querySelector<HTMLElement>('.mp-join');
      const title = joinCard?.querySelector<HTMLElement>('.mp-card-title');
      const inviteFlow = this.inviteFlow();
      joinCard?.classList.toggle('is-invite', inviteFlow && clean === this.inviteCode);
      if (title) title.textContent = inviteFlow ? '收到好友邀请 · 加入房间' : '加入好友房间';
      this.syncEntryChrome();
    }
  };

  /** Keeps lightweight data attributes in sync while typing (no DOM replacement). */
  private syncEntryChrome(): void {
    const section = this.root.querySelector<HTMLElement>('.mp-entry');
    if (section) section.dataset.intent = this.entryIntent();
  }

  private replaceNicknameInput(input: HTMLInputElement, next: string): void {
    const start = input.selectionStart;
    const end = input.selectionEnd;
    input.value = next;
    if (start === null || end === null || document.activeElement !== input) return;
    const clamp = (pos: number): number => {
      let p = Math.max(0, Math.min(next.length, pos));
      if (p > 0 && p < next.length) {
        const code = next.charCodeAt(p);
        if (code >= 0xdc00 && code <= 0xdfff) p -= 1;
      }
      return p;
    };
    try {
      input.setSelectionRange(clamp(start), clamp(end));
    } catch {
      // ignore
    }
  }

  private onCompositionStart = (): void => {
    this.composing = true;
  };

  private onCompositionEnd = (event: CompositionEvent): void => {
    this.composing = false;
    const target = event.target;
    if (target instanceof HTMLInputElement && target.dataset.field === 'name') {
      const raw = target.value;
      const next = truncateNickname(raw);
      if (raw !== next) this.replaceNicknameInput(target, next);
      this.drafts.name = next;
    }
  };

  private onFocusOut = (event: FocusEvent): void => {
    const next = event.relatedTarget as Node | null;
    if (!next || !this.root.contains(next)) this.composing = false;
  };

  /**
   * Focusing the room-code input means the player wants to join, so an invite
   * visitor who had switched to "create" leaves create mode (without replacing
   * the input node, which would interrupt typing / IME composition).
   */
  private onFocusIn = (event: FocusEvent): void => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement) || target.dataset.field !== 'code') return;
    if (!this.explicitCreate) return;
    this.explicitCreate = false;
    this.syncEntryChrome();
  };

  private onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Tab' && this.state.transferHostOpen) {
      const dialog = this.root.querySelector<HTMLElement>('.mp-transfer');
      if (dialog) {
        const focusables = [...dialog.querySelectorAll<HTMLElement>('button:not(:disabled)')].filter((el) => el.offsetParent !== null);
        if (focusables.length === 0) {
          event.preventDefault();
          dialog.focus({ preventScroll: true });
        } else {
          const first = focusables[0];
          const last = focusables[focusables.length - 1];
          const active = document.activeElement as HTMLElement | null;
          if (!active || !dialog.contains(active) || active === dialog) {
            event.preventDefault();
            (event.shiftKey ? last : first).focus({ preventScroll: true });
          } else if (event.shiftKey && active === first) {
            event.preventDefault();
            last.focus({ preventScroll: true });
          } else if (!event.shiftKey && active === last) {
            event.preventDefault();
            first.focus({ preventScroll: true });
          }
        }
      }
      return;
    }
    if (event.key === 'Escape') {
      if (this.state.transferHostOpen && !this.state.transferHostSubmitting) {
        event.preventDefault();
        this.controller.cancelHostTransfer();
      }
      return;
    }
    if (event.key !== 'Enter') return;
    // Never submit while an IME is composing (Chinese input confirming a candidate with Enter).
    // `isComposing` covers modern browsers; keyCode 229 covers WebKit firing the confirm keydown
    // right after compositionend; `this.composing` covers engines that omit both flags.
    if (event.isComposing || event.keyCode === 229 || this.composing) return;
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) return;
    const field = target.dataset.field;
    if (field === 'code') {
      // Enter in the room-code field always attempts to join (and prompts when incomplete).
      event.preventDefault();
      this.submitJoin();
    } else if (field === 'name') {
      event.preventDefault();
      // With a typed / invite room code, Enter from the nickname field joins or asks to complete
      // the code; only an explicit switch to create (or a plain empty entry) creates a room.
      if (this.entryIntent() === 'join') this.submitJoin();
      else this.submitCreate();
    }
  };
}

/** Pure helper for tests: builds the visible result rows from an OnlineResultView. */
export function resultRowCount(view: OnlineResultView): number {
  return view.rows.length;
}
