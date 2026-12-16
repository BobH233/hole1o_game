// View model shared by the online session (controller) and the lobby UI.
// This file is DOM-free so it can be imported by offline tests and by the net layer.
import { PLAYER_COLORS } from '../../shared/protocol';

export type OnlinePhase = 'entry' | 'lobby' | 'countdown' | 'playing' | 'result';
export type ConnectionState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'lost';

export interface ColorOption {
  id: string;
  name: string;
  colorA: string;
  colorB: string;
  colorC: string;
}

const COLOR_NAMES: Record<string, string> = {
  pink: '桃粉',
  mint: '薄荷',
  grape: '葡萄',
  sun: '暖阳',
  sky: '晴空',
  coral: '珊瑚',
  lime: '青柠',
  rose: '樱粉',
};

/** Eight seat colours mirror the shared protocol palette; the server remains the final authority. */
export const HOLE_COLORS: readonly ColorOption[] = PLAYER_COLORS.map((c) => ({
  id: c.id,
  name: COLOR_NAMES[c.id] ?? c.id,
  colorA: c.colorA,
  colorB: c.colorB,
  colorC: c.colorC,
}));

export const MAX_SEATS = 8;
export const ROOM_CODE_LENGTH = 6;
export const NAME_MAX_LENGTH = 12;

let nicknameSegmenter: Intl.Segmenter | null | undefined;

function getNicknameSegmenter(): Intl.Segmenter | null {
  if (nicknameSegmenter !== undefined) return nicknameSegmenter;
  try {
    nicknameSegmenter =
      typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
        ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
        : null;
  } catch {
    nicknameSegmenter = null;
  }
  return nicknameSegmenter;
}

/**
 * Truncates a nickname to the same 12 Unicode code point ceiling the server
 * enforces. Prefers whole grapheme clusters when Intl.Segmenter is available,
 * and never splits a surrogate pair.
 */
export function truncateNickname(name: string): string {
  if (!name) return '';
  const limit = NAME_MAX_LENGTH;
  const segmenter = getNicknameSegmenter();
  if (segmenter) {
    let out = '';
    let codePoints = 0;
    for (const { segment } of segmenter.segment(name)) {
      const length = Array.from(segment).length;
      if (codePoints + length > limit) break;
      out += segment;
      codePoints += length;
    }
    return out;
  }
  let out = '';
  let codePoints = 0;
  for (const ch of name) {
    if (codePoints >= limit) break;
    out += ch;
    codePoints += 1;
  }
  return out;
}

export function colorOption(id: string): ColorOption {
  return HOLE_COLORS.find((c) => c.id === id) ?? HOLE_COLORS[0];
}

export function colorOptionByHex(hex: string | undefined): ColorOption | undefined {
  if (!hex) return undefined;
  const needle = hex.trim().toLowerCase();
  return HOLE_COLORS.find((c) => c.colorA.toLowerCase() === needle);
}

export interface PlayerProfile {
  name: string;
  colorId: string;
}

export const PROFILE_STORAGE_KEY = 'bh.online.profile.v1';

export function loadProfile(): PlayerProfile {
  try {
    const raw = localStorage.getItem(PROFILE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<PlayerProfile> | null;
      if (parsed && typeof parsed.name === 'string') {
        return {
          name: truncateNickname(parsed.name),
          colorId: colorOption(String(parsed.colorId ?? 'pink')).id,
        };
      }
    }
  } catch {
    // storage can be unavailable in private mode; fall through to defaults
  }
  return { name: '', colorId: 'pink' };
}

export function saveProfile(profile: PlayerProfile): void {
  try {
    localStorage.setItem(
      PROFILE_STORAGE_KEY,
      JSON.stringify({ name: truncateNickname(profile.name), colorId: colorOption(profile.colorId).id }),
    );
  } catch {
    // ignore quota / privacy errors
  }
}

export function sanitizeRoomCode(raw: string): string {
  return raw
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, ROOM_CODE_LENGTH);
}

/** Reads the invite room code from a `?room=CODE` query parameter (also tolerates `#room=CODE`). */
export function parseInviteCode(search: string, hash = ''): string {
  const candidates: string[] = [];
  try {
    candidates.push(new URLSearchParams(search).get('room') ?? '');
  } catch {
    // ignore malformed query strings
  }
  if (hash) {
    const hashQuery = hash.startsWith('#') ? hash.slice(1) : hash;
    const qIndex = hashQuery.indexOf('?');
    try {
      const params = new URLSearchParams(qIndex >= 0 ? hashQuery.slice(qIndex + 1) : hashQuery);
      candidates.push(params.get('room') ?? '');
    } catch {
      // ignore
    }
  }
  for (const c of candidates) {
    const code = sanitizeRoomCode(c);
    if (code.length === ROOM_CODE_LENGTH) return code;
  }
  return '';
}

export function buildInviteLink(code: string, loc: Pick<Location, 'origin' | 'pathname'> = window.location): string {
  const clean = sanitizeRoomCode(code);
  return `${loc.origin}${loc.pathname}?room=${encodeURIComponent(clean)}`;
}

export interface MemberView {
  /** Stable seat / player identifier from the server. */
  playerId: string;
  name: string;
  colorId: string;
  colorA: string;
  colorB: string;
  colorC: string;
  isHost: boolean;
  isSelf: boolean;
  ready: boolean;
  isAi: boolean;
  online: boolean;
  /** True when the seat is an AI substitute for a disconnected human. */
  aiTakeover?: boolean;
}

export interface RoomView {
  roomId: string;
  code: string;
  phase: 'lobby' | 'countdown' | 'playing' | 'ended';
  hostId: string | null;
  aiFill: boolean;
  maxPlayers: number;
  members: MemberView[];
  /** Local wall-clock ms (Date.now) at which the 3 second countdown ends; null if unknown. */
  countdownEndsAt: number | null;
  /** Authoritative countdown seconds remaining, used when no absolute deadline is provided. */
  countdownSeconds: number | null;
  roundId: string | null;
  roundNumber: number;
}

export interface ResultRowView {
  /** Competition rank; tied players share the same rank (1, 1, 3 ...). */
  rank: number;
  /** Stable hole / seat id. */
  holeId: string;
  name: string;
  score: number;
  buildingsEaten: number;
  holesEaten: number;
  colorA: string;
  colorB: string;
  colorC: string;
  isSelf: boolean;
  isAi: boolean;
  isChampion: boolean;
  /** Number of players sharing this rank. */
  tiedCount: number;
}

export interface OnlineResultView {
  roundId: string;
  roomCode: string;
  /** Final rows sorted by rank then stable seat order. */
  rows: ResultRowView[];
  selfRow: ResultRowView | null;
  championCount: number;
  selfChampion: boolean;
  /** True after the local player asked for a rematch. */
  rematchPending: boolean;
}

export interface LobbyViewState {
  phase: OnlinePhase;
  connection: ConnectionState;
  /** True while a create/join command is waiting for the server. */
  busy: boolean;
  profile: PlayerProfile;
  room: RoomView | null;
  result: OnlineResultView | null;
  error: string | null;
  /** Non-error informational banner (e.g. host changed). */
  notice: string | null;
  /** Server estimated round-trip time in ms, null when unknown. */
  rttMs: number | null;
  reconnectAttempt: number;
  /** Local wall-clock ms when the reconnect window closes, null if unknown. */
  reconnectDeadlineAt: number | null;
  /** Total reconnect window for the current seat (15 s in-game, 3 min host lobby / short member lobby); null otherwise. */
  reconnectWindowMs?: number | null;
  /** True while the current online lobby host is choosing a successor. */
  transferHostOpen: boolean;
  /** Chosen successor awaiting explicit confirmation; cleared when that seat is no longer eligible. */
  transferHostTargetId: string | null;
  /** Transfer request is in flight (waiting for server broadcast or error); blocks duplicate submits. */
  transferHostSubmitting: boolean;
}

export function createInitialLobbyState(profile: PlayerProfile): LobbyViewState {
  return {
    phase: 'entry',
    connection: 'idle',
    busy: false,
    profile,
    room: null,
    result: null,
    error: null,
    notice: null,
    rttMs: null,
    reconnectAttempt: 0,
    reconnectDeadlineAt: null,
    reconnectWindowMs: null,
    transferHostOpen: false,
    transferHostTargetId: null,
    transferHostSubmitting: false,
  };
}

/** A teammate eligible to receive host: another online human seat (never self, offline or AI). */
export function isHostTransferCandidate(member: MemberView): boolean {
  return !member.isSelf && !member.isAi && !member.aiTakeover && member.online;
}

/** Computes competition ranks with ties sharing the same rank. */
export function assignRanks<T extends { score: number }>(sorted: readonly T[]): Array<{ item: T; rank: number; tiedCount: number }> {
  const out: Array<{ item: T; rank: number; tiedCount: number }> = [];
  let i = 0;
  while (i < sorted.length) {
    let j = i + 1;
    while (j < sorted.length && sorted[j].score === sorted[i].score) j += 1;
    const tiedCount = j - i;
    for (let k = i; k < j; k++) out.push({ item: sorted[k], rank: i + 1, tiedCount });
    i = j;
  }
  return out;
}

export interface RankablePlayer {
  holeId: string;
  name: string;
  score: number;
  buildingsEaten: number;
  holesEaten: number;
  colorA: string;
  colorB: string;
  colorC: string;
  isSelf: boolean;
  isAi: boolean;
}

/**
 * Builds the online result view from authoritative final rows.
 * `seatOrder` is the stable order used only to list tied players deterministically.
 */
export function buildResultView(
  roundId: string,
  roomCode: string,
  players: RankablePlayer[],
  seatOrder: readonly string[],
  rematchPending: boolean,
): OnlineResultView {
  const orderIndex = new Map<string, number>();
  seatOrder.forEach((id, i) => orderIndex.set(id, i));
  const sorted = [...players].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (orderIndex.get(a.holeId) ?? 1e9) - (orderIndex.get(b.holeId) ?? 1e9);
  });
  const ranked = assignRanks(sorted);
  const topScore = ranked.length > 0 ? ranked[0].item.score : 0;
  const championCount = ranked.filter((r) => r.rank === 1).length;
  const rows: ResultRowView[] = ranked.map(({ item, rank, tiedCount }) => ({
    rank,
    holeId: item.holeId,
    name: item.name,
    score: item.score,
    buildingsEaten: item.buildingsEaten,
    holesEaten: item.holesEaten,
    colorA: item.colorA,
    colorB: item.colorB,
    colorC: item.colorC,
    isSelf: item.isSelf,
    isAi: item.isAi,
    isChampion: item.score === topScore,
    tiedCount,
  }));
  const selfRow = rows.find((r) => r.isSelf) ?? null;
  return {
    roundId,
    roomCode,
    rows,
    selfRow,
    championCount,
    selfChampion: selfRow !== null && selfRow.isChampion,
    rematchPending,
  };
}

/** Host start gate mirroring docs/multiplayer.md (server still enforces it). */
export function canHostStart(room: RoomView, selfId: string | null): { ok: boolean; reason: string } {
  if (room.phase !== 'lobby') return { ok: false, reason: '当前不能开局' };
  const humans = room.members.filter((m) => !m.isAi);
  const onlineHumans = humans.filter((m) => m.online);
  if (!selfId || room.hostId !== selfId) return { ok: false, reason: '等待房主开始' };
  if (onlineHumans.length < 2) return { ok: false, reason: '至少 2 名真人才能开局' };
  const notReady = onlineHumans.filter((m) => !m.ready).length;
  if (notReady > 0) return { ok: false, reason: `还有 ${notReady} 名玩家未准备` };
  return { ok: true, reason: '全员就绪，可以开局' };
}
