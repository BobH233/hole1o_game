export const GAME_IDS = ['G01','G02','G03','G04','G05','G06','G07','G08','G09','G11','G12'] as const;
export const PENALTY_IDS = ['P01','P02','P04','P07','P08','P09','P10'] as const;
export type GameId = typeof GAME_IDS[number];
export type PenaltyId = typeof PENALTY_IDS[number];
export interface PartyPoint { x: number; z: number }
export interface PartyMarker extends PartyPoint { id: string; kind: 'game' | 'penalty'; expiresTick: number }
export interface PartyChoice { id: string; label: string; size?: number }
export interface PartyQuestion {
  title: string; prompt: string; choices: PartyChoice[];
  items?: string[]; // G05, six labels in order (empty label at missing index once open)
  radius?: number; // G06
  swaps?: [number, number][]; goldIndex?: number; // G07, 0-based starting position and swap script
  roads?: { from: number; to: number; blocked: boolean }[]; // G12: 0 bottom centre -> 1,2,3 left to right -> 4,5,6 exits A/B/C
}
export interface PartyPlayer { playerId: string; name: string; score: number }
export interface PartyResult { playerId: string; choice?: string; dice?: number[]; delta: number; won: boolean }
export interface PartyGame {
  id: string; game: GameId; players: PartyPlayer[]; question: PartyQuestion;
  startMs: number; openMs: number; deadlineMs: number; closeMs: number;
  locked?: string; results?: PartyResult[]; answer?: string; cancelled?: boolean;
}
export interface PenaltyOffer { id: string; kind: PenaltyId; owner: string; targets: string[]; untilTick: number }
export interface PenaltyEffect { id: string; kind: PenaltyId; target: string; untilTick: number; progress?: number }
export interface Candy extends PartyPoint { id: string; owner: string; untilTick: number }
export interface FunPrompt {
  id: string; owner: string; prompt: string; choices: readonly [string, string]; untilTick: number;
}
export interface FunAnswer {
  id: string; owner: string; name: string; line: string; untilTick: number;
}
export interface PartyState {
  funPrompt?: FunPrompt; funAnswer?: FunAnswer;
  markers: PartyMarker[]; game?: PartyGame; offer?: PenaltyOffer; effect?: PenaltyEffect; candies: Candy[];
}
export type PartyAction = { type: 'poll'; id: string; choice: 0 | 1 | null } | { type: 'answer'; id: string; choice: string } | { type: 'target'; id: string; target: string | null };
