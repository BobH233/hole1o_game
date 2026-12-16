import type { SimEvent, SimState } from '../sim/types';

type HoleEatEvent = Extract<SimEvent, { type: 'holeEat' }>;

/** Local hole identity: `isHuman` marks only the local seat in both offline and online SimState. */
export function localHoleIdOf(state: Pick<SimState, 'holes'>): string {
  return state.holes.find((h) => h.isHuman)?.id ?? state.holes[0]?.id ?? '';
}

/** Single-player rounds use the `local-*` roundId; online display frames carry the server matchId. */
export function isOnlineRound(state: Pick<SimState, 'roundId'>): boolean {
  return !state.roundId.startsWith('local-');
}

/**
 * Camera shake for a holeEat event.
 * - Local player eaten: strong death shake (0.32).
 * - Local player eats another hole (human or AI): light shake (0.16).
 * - Unrelated players eating each other: no shake online; offline keeps the original 0.16 world feedback.
 */
export function holeEatShakeAmount(
  ev: Pick<HoleEatEvent, 'eaterId' | 'victimId' | 'victimWasHuman'>,
  localHoleId: string,
  online: boolean,
): number {
  if (ev.victimId === localHoleId) return 0.32;
  if (ev.eaterId === localHoleId) return 0.16;
  if (online) return 0;
  return ev.victimWasHuman ? 0.32 : 0.16;
}
