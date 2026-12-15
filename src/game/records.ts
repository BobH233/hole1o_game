import type { GameMode, RoundResult } from './sim/types';

export interface ModeRecord {
  best: number;
  wins: number;
  fastestMs: number | null;
}

export type Records = Record<GameMode, ModeRecord>;

const KEY = 'blackhole_records_v2';

function emptyRecords(): Records {
  return {
    race: { best: 0, wins: 0, fastestMs: null },
    landmark: { best: 0, wins: 0, fastestMs: null },
  };
}

function sanitizeMode(value: unknown): ModeRecord {
  const v = (value ?? {}) as Partial<ModeRecord>;
  const best = Number.isFinite(v.best) ? Math.max(0, Math.floor(Number(v.best))) : 0;
  const wins = Number.isFinite(v.wins) ? Math.max(0, Math.floor(Number(v.wins))) : 0;
  const fastest =
    v.fastestMs === null || v.fastestMs === undefined || !Number.isFinite(Number(v.fastestMs))
      ? null
      : Math.max(0, Math.floor(Number(v.fastestMs)));
  return { best, wins, fastestMs: fastest };
}

export function loadRecords(): Records {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return emptyRecords();
    const parsed = JSON.parse(raw) as Partial<Records>;
    return {
      race: sanitizeMode(parsed.race),
      landmark: sanitizeMode(parsed.landmark),
    };
  } catch {
    return emptyRecords();
  }
}

export function saveRecords(records: Records): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(records));
  } catch {
    // private mode / blocked storage: records simply stay in memory
  }
}

export interface RecordUpdate {
  isNewBest: boolean;
  best: number;
}

export function applyResult(records: Records, result: RoundResult): { records: Records; update: RecordUpdate } {
  const prev = records[result.mode];
  const isNewBest = result.playerScore > prev.best;
  const next: Records = {
    race: { ...records.race },
    landmark: { ...records.landmark },
  };
  const target = next[result.mode];
  target.best = Math.max(prev.best, result.playerScore);
  if (result.outcome === 'win') {
    target.wins = prev.wins + 1;
    if (result.mode === 'landmark') {
      const elapsedMs = Math.round(result.elapsed * 1000);
      target.fastestMs = prev.fastestMs === null ? elapsedMs : Math.min(prev.fastestMs, elapsedMs);
    }
  }
  saveRecords(next);
  return { records: next, update: { isNewBest, best: target.best } };
}

export function formatScore(n: number): string {
  return Math.max(0, Math.round(n)).toLocaleString('en-US');
}

export function formatTime(seconds: number): string {
  const s = Math.max(0, Math.ceil(seconds - 1e-6));
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 100) / 10);
  const m = Math.floor(s / 60);
  const sec = s - m * 60;
  if (sec < 10) return `${String(m).padStart(2, '0')}:0${sec.toFixed(1)}`;
  return `${String(m).padStart(2, '0')}:${sec.toFixed(1)}`;
}
