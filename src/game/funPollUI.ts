import './funPollUI.css';
import type { PartyAction, PartyState } from '../../shared/party';

export class FunPollUI {
  private readonly card = document.createElement('section');
  private readonly question = document.createElement('strong');
  private readonly time = document.createElement('span');
  private readonly choices = document.createElement('div');
  private readonly broadcast = document.createElement('div');
  private activeId = '';
  private answered = '';

  constructor(root: HTMLElement, send: (action: PartyAction) => boolean) {
    this.card.className = 'fun-poll';
    this.card.hidden = true;
    this.card.setAttribute('aria-live', 'polite');
    this.time.className = 'fun-time';
    this.choices.className = 'fun-options';
    this.broadcast.className = 'fun-broadcast';
    const skip = document.createElement('button');
    skip.type = 'button';
    skip.className = 'fun-skip';
    skip.setAttribute('aria-label', '跳过');
    skip.textContent = '×';
    const pick = (choice: 0 | 1 | null) => {
      if (!this.activeId || this.card.hidden || this.answered === this.activeId) return;
      if (send({ type: 'poll', id: this.activeId, choice })) {
        this.answered = this.activeId;
        this.card.hidden = true;
      }
    };
    skip.onclick = () => pick(null);
    for (const choice of [0, 1] as const) {
      const button = document.createElement('button');
      button.type = 'button';
      button.onclick = () => pick(choice);
      this.choices.append(button);
    }
    this.card.append(this.question, this.time, skip, this.choices, this.broadcast);
    root.append(this.card);
  }

  update(state: PartyState | undefined, tick: number): void {
    const q = state?.funPrompt;
    const result = state?.funAnswer;
    const event = q ?? result;
    if (!event || state?.game || tick >= event.untilTick || this.answered === event.id) {
      if (!this.card.hidden) this.card.hidden = true;
      return;
    }
    if (this.activeId !== event.id) {
      this.activeId = event.id;
      this.question.textContent = q?.prompt ?? '';
      this.card.classList.toggle('is-news', !!result);
      if (q) {
        q.choices.forEach((text, index) => { this.choices.children[index].textContent = text; });
      } else if (result) {
        const player = document.createElement('b');
        player.textContent = `“${result.name}”`;
        this.broadcast.replaceChildren(player, `玩家${result.line}`);
      }
    }
    if (q) {
      const countdown = `${Math.ceil((q.untilTick - tick) / 20)}s`;
      if (this.time.textContent !== countdown) this.time.textContent = countdown;
    }
    if (this.card.hidden) this.card.hidden = false;
  }
}
