import type { FunAnswer, FunPrompt } from '../../shared/party';
import { TICK_RATE } from '../../shared/protocol';
import { FUN_QUESTIONS } from './funQuestions';
import type { MatchSeat } from './match';

const online = (s: MatchSeat) => s.isHuman && !s.aiControlled && !s.offline;

/** One private invitation at a time, shuffled fairly across active human seats. */
export class FunPolls {
  private nextTick: number;
  private asked = new Set<string>();
  private remaining = [...FUN_QUESTIONS];
  private prompt?: FunPrompt;
  private news?: readonly [string, string];
  private answer?: FunAnswer;
  private previous?: string;

  constructor(private readonly random: () => number, private readonly matchId: string) {
    this.nextTick = Math.floor((9 + 5 * random()) * TICK_RATE);
  }

  get active(): boolean { return !!(this.prompt || this.answer); }

  step(tick: number, seats: readonly MatchSeat[], busy: boolean): boolean {
    if (this.answer) {
      if (tick < this.answer.untilTick) return false;
      this.answer = undefined;
      return true;
    }
    const q = this.prompt;
    if (q) {
      const owner = seats.find(s => s.playerId === q.owner);
      if (!busy && tick < q.untilTick && owner?.alive && online(owner)) return false;
      this.prompt = undefined;
      return true;
    }
    if (busy || tick < this.nextTick || tick >= 110 * TICK_RATE || !this.remaining.length) return false;
    const humans = seats.filter(online);
    const eligible = humans.filter(s => s.alive);
    if (humans.length < 2 || !eligible.length) return false;
    let pool = eligible.filter(s => !this.asked.has(s.playerId));
    if (!pool.length) {
      // Let a player who is waiting to respawn have their turn before repeating.
      if (humans.some(s => !this.asked.has(s.playerId))) return false;
      this.asked.clear();
      pool = eligible.length > 1 ? eligible.filter(s => s.playerId !== this.previous) : eligible;
    }
    const owner = pool[Math.floor(this.random() * pool.length)].playerId;
    this.asked.add(owner);
    this.previous = owner;
    const [question] = this.remaining.splice(Math.floor(this.random() * this.remaining.length), 1);
    this.news = question.news;
    this.prompt = { prompt: question.prompt, choices: question.choices, owner, id: `${this.matchId}-poll-${tick}`, untilTick: tick + 8 * TICK_RATE };
    // Smaller rooms get more time between prompts. Avoid a prompt in the final sprint.
    const delay = Math.max(12, 30 - humans.length * 3) + this.random() * (humans.length >= 7 ? 1.5 : 4);
    this.nextTick = tick + Math.floor(delay * TICK_RATE);
    return true;
  }

  submit(seat: MatchSeat, tick: number, id: string, choice: 0 | 1 | null): boolean {
    const q = this.prompt;
    if (!q || id !== q.id || seat.playerId !== q.owner || tick >= q.untilTick || !seat.alive || !online(seat)) return false;
    if (choice !== null) {
      if (choice !== 0 && choice !== 1) return false;
      this.answer = {
        id, owner: seat.playerId, name: seat.name, line: this.news![choice], untilTick: tick + 4 * TICK_RATE,
      };
    }
    this.prompt = undefined;
    return true;
  }

  view(playerId: string) {
    if (this.prompt?.owner === playerId) return { funPrompt: this.prompt };
    if (this.answer && this.answer.owner !== playerId) return { funAnswer: this.answer };
    return {};
  }
}
