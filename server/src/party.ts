import { GAME_IDS, PENALTY_IDS, type PartyAction, type PartyMarker, type PartyState, type PenaltyOffer } from '../../shared/party';
import { FunPolls } from './funPolls';
import { TICK_MS } from '../../shared/protocol';
import type { Match, MatchSeat } from './match';
import { minPlayers, partyRadius, PartyRound } from './partyGames';

function human(s: MatchSeat): boolean { return s.isHuman && !s.aiControlled && !s.offline; }

/** Only party deadlines use the monotonic wall clock. Pickup and effect lifetimes use match ticks. */
export class PartyDirector {
  private readonly polls: FunPolls;
  private readonly gameTick: number;
  private readonly penaltyTick: number;
  private markers: PartyMarker[] = [];
  private offer?: PenaltyOffer;
  private round?: PartyRound;
  private settled = false;
  private missedTracking = false;
  private lastSent = -Infinity;
  private openSent = false;
  private lastEffects = '';
  private effectsActive = false;
  private dirty = false;

  constructor(private match: Match, private random: () => number) {
    this.gameTick = 600 + Math.floor(random() * 901);
    this.penaltyTick = random() < 0.2 ? 320 + Math.floor(random() * 1600) : -1;
    this.polls = new FunPolls(random, match.matchId);
  }

  get paused(): boolean { return !!this.round; }
  get active(): boolean { return !!(this.round || this.offer || this.markers.length || this.effectsActive || this.polls.active); }

  private pick<T>(values: readonly T[]): T { return values[Math.floor(this.random() * values.length)]; }

  private spawn(kind: PartyMarker['kind']): void {
    const { seats, tick, bounds, layout, entities } = this.match;
    const players = seats.filter(s => human(s) && s.alive);
    if (!players.length || seats.filter(human).length < 2) return;
    // Try a ring of open spots near active humans. Never place a pickup underneath a hole.
    for (let i = 0; i < 36; i++) {
      const anchor = this.pick(players);
      const angle = this.random() * 2 * Math.PI;
      const distance = anchor.r + 5 + this.random() * 6;
      const x = anchor.x + distance * Math.cos(angle), z = anchor.z + distance * Math.sin(angle);
      if (x < bounds.minX + 2 || x > bounds.maxX - 2 || z < bounds.minZ + 2 || z > bounds.maxZ - 2) continue;
      const near = (p: {x:number;z:number}, r:number) => Math.hypot(p.x-x, p.z-z) < r;
      if (seats.some(s => s.alive && near(s, s.r + 3)) || this.markers.some(m => near(m, 5))) continue;
      if (layout.pickups.some(p => near(p, 2)) || layout.entities.some(d => {
        const st = entities[d.id];
        return st.active && !d.routeId && near(st, Math.max(d.solidR, Math.hypot(d.w ?? 0, d.d ?? 0) / 2) + 1.1);
      })) continue;
      this.markers.push({id: `${this.match.matchId}-${kind}`, kind, x, z, expiresTick: Math.min(tick + 300, kind === 'game' ? 1680 : 2200)});
      this.dirty = true;
      return;
    }
  }

  private targets(owner: string): string[] {
    return this.match.seats.filter(s => human(s) && s.playerId !== owner && s.alive && s.shieldUntil <= this.match.tick).map(s => s.playerId);
  }

  private updateOffer(): void {
    const o = this.offer;
    if (!o) return;
    const owner = this.match.seats.find(s => s.playerId === o.owner);
    if (!owner?.alive || owner.aiControlled || this.match.tick >= o.untilTick) {
      this.offer = undefined;
      this.dirty = true;
      return;
    }
    const targets = this.targets(o.owner);
    if (targets.length !== o.targets.length || targets.some((id,i) => o.targets[i] !== id)) {
      this.offer = { ...o, targets };
      this.dirty = true;
    }
  }

  afterStep(now: number): void {
    const { tick, seats } = this.match;
    if (tick === this.gameTick) this.spawn('game');
    if (this.penaltyTick >= 0 && tick === this.penaltyTick) this.spawn('penalty');
    this.updateOffer();
    if (this.effectsActive) {
      const effects = this.match.penaltyState();
      const key = JSON.stringify(effects);
      if (key !== this.lastEffects) this.dirty = true;
      this.lastEffects = key;
      this.effectsActive = !!effects.effect || effects.candies.length > 0;
    }
    for (let i = this.markers.length - 1; i >= 0; i--) {
      const m = this.markers[i];
      if (tick >= m.expiresTick) {
        this.markers.splice(i, 1);
        this.dirty = true;
        continue;
      }
      const eligible = seats.filter(human);
      if (eligible.length < 2) continue;
      const taker = eligible.filter(s => s.alive && Math.hypot(s.x-m.x, s.z-m.z) <= s.r+0.3)
        .sort((a,b) => Math.hypot(a.x-m.x,a.z-m.z) - Math.hypot(b.x-m.x,b.z-m.z))[0];
      if (!taker) continue;
      if (m.kind === 'penalty') {
        const targets = this.targets(taker.playerId);
        if (!targets.length) continue;
        this.offer = { id:m.id, kind:this.pick(PENALTY_IDS), owner:taker.playerId, targets, untilTick:tick + 6000/TICK_MS };
      } else {
        const game = this.pick(GAME_IDS.filter(id => minPlayers(id) <= eligible.length));
        const players = eligible.map(({playerId,name,score}) => ({playerId,name,score}));
        this.round = new PartyRound(m.id, game, players, now + 350, this.random);
        this.match.stopPartyMovement();
      }
      this.markers.splice(i,1);
      this.dirty = true;
      if (this.round) break;
    }
    if (!this.paused && this.polls.step(tick, seats, !!this.offer || this.effectsActive)) this.dirty = true;
  }

  act(playerId: string, action: PartyAction, now: number): boolean {
    const seat = this.match.seats.find(s => s.playerId === playerId && human(s));
    if (!seat) return false;
    if (this.round) {
      return action.type === 'answer' && action.id === this.round.id &&
        typeof action.choice === 'string' && this.round.submit(playerId, action.choice, now);
    }
    if (action.type === 'poll') {
      if (!this.polls.submit(seat, this.match.tick, action.id, action.choice)) return false;
      this.dirty = true;
      return true;
    }
    const o = this.offer;
    if (!o || action.type !== 'target' || action.id !== o.id || o.owner !== playerId || this.match.tick >= o.untilTick) return false;
    if (action.target !== null) {
      if (!this.targets(playerId).includes(action.target)) return false;
      if (!this.match.applyPenalty(o.id, o.kind, action.target, this.match.tick)) return false;
      this.effectsActive = true;
    }
    this.offer = undefined;
    this.dirty = true;
    return true;
  }

  advancePause(now: number): void {
    const round = this.round;
    if (!round) return;
    // Missing a shuffle cannot be recovered by rejoining for the answer window.
    if (round.game === 'G07' && !this.openSent && this.match.seats.some(s => s.offline && !s.aiControlled && round.hasParticipant(s.playerId))) {
      this.missedTracking = true;
    }
    if (!this.openSent && now >= round.openMs) { this.openSent = this.dirty = true; }
    if (!this.settled && now >= round.deadlineMs) {
      const eligible = new Set(this.match.seats.filter(s => s.isHuman && !s.aiControlled).map(s => s.playerId));
      if (this.missedTracking) eligible.clear();
      const results = round.settle(now, eligible);
      if (results) {
        const game = round.game;
        this.match.applyPartyResults(results, (r,d) => partyRadius(game,r,d));
        this.settled = true;
        this.dirty = true;
      }
    }
    if (now >= round.closeMs) this.resume();
  }

  resume(): void {
    this.round = undefined;
    this.updateOffer();
    this.match.stopPartyMovement();
    this.dirty = true;
  }

  shouldBroadcast(now: number): boolean {
    if (!this.dirty && !(this.round && now-this.lastSent >= 500)) return false;
    this.dirty = false;
    this.lastSent = now;
    return true;
  }

  view(playerId: string, now: number): PartyState {
    return {
      markers:this.markers, game:this.round?.view(playerId,now),
      offer:this.offer?.owner === playerId ? this.offer : undefined,
      ...this.match.penaltyState(),
      ...this.polls.view(playerId),
    };
  }
}
