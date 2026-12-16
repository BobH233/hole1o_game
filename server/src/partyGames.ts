// 好友房创意小游戏 G01–G09、G11、G12（不含 G10）。
// 纯服务端权威实现：题目与隐藏信息只在截止结算后通过 view() 揭晓。

import type { GameId, PartyChoice, PartyGame, PartyPlayer, PartyQuestion, PartyResult } from '../../shared/party';
import { EAT_RATIO, MAX_RADIUS } from '../../src/game/sim/constants';
import { VOCABULARY } from './partyWords';

const MIN_PLAYERS: Record<GameId, number> = {
  G01: 2,
  G02: 2,
  G03: 3,
  G04: 3,
  G05: 2,
  G06: 2,
  G07: 2,
  G08: 3,
  G09: 2,
  G11: 3,
  G12: 2,
};

const LIGHT_GAMES = new Set<GameId>(['G01', 'G07', 'G09']);

interface Tier {
  winnerCap: number;
  loserCap: number;
  loserRate: number;
}

const STANDARD_TIER: Tier = { winnerCap: 260, loserCap: 100, loserRate: 0.03 };
const LIGHT_TIER: Tier = { winnerCap: 130, loserCap: 50, loserRate: 0.015 };

/** 各玩法相对 startMs 的时间点（ms）：open 开放提交，deadline 截止/揭晓，close 截止后 2 秒关闭。 */
const TIMING: Record<GameId, { open: number; deadline: number; close: number }> = {
  G01: { open: 0, deadline: 2000, close: 4000 },
  G02: { open: 0, deadline: 6000, close: 8000 },
  G03: { open: 0, deadline: 3000, close: 5000 },
  G04: { open: 0, deadline: 3000, close: 5000 },
  G05: { open: 2500, deadline: 5500, close: 7500 },
  G06: { open: 2000, deadline: 5000, close: 7000 },
  G07: { open: 3500, deadline: 5500, close: 7500 },
  G08: { open: 2000, deadline: 4000, close: 6000 },
  G09: { open: 0, deadline: 2000, close: 4000 },
  G11: { open: 0, deadline: 2000, close: 4000 },
  G12: { open: 3000, deadline: 5000, close: 7000 },
};

const OPTION_IDS = ['A', 'B', 'C', 'D'] as const;

const CITY_OBJECTS = [
  '红绿灯', '邮筒', '路灯', '长椅', '喷泉', '钟楼',
  '书报亭', '自行车', '消防栓', '路牌', '花坛', '电话亭',
] as const;

const SWALLOW_OBJECTS = [
  '苹果', '篮球', '西瓜', '自行车', '路灯', '长椅',
  '垃圾桶', '邮筒', '冰箱', '路牌', '花盆', '自动售货机',
] as const;

const STREET_NAMES = [
  '灯笼街', '炊烟巷', '月牙夜市', '老槐树街', '船坞集市', '青石小吃街',
] as const;

const STOCK_POOL = [6, 7, 8, 9, 10, 12, 14, 15] as const;

const RPS_CHOICES: PartyChoice[] = [
  { id: 'rock', label: '石头' },
  { id: 'scissors', label: '剪刀' },
  { id: 'paper', label: '布' },
];

const BASE_ROADS: readonly [number, number][] = [
  [0, 1], [0, 2], [0, 3],
  [1, 4], [1, 5], [2, 5], [2, 6], [3, 4], [3, 6],
];

function randInt(random: () => number, n: number): number {
  const raw = Math.floor(random() * n);
  if (!Number.isFinite(raw) || raw < 0) return 0;
  if (raw >= n) return n - 1;
  return raw;
}

function shuffle<T>(values: readonly T[], random: () => number): T[] {
  const out = [...values];
  for (let i = out.length - 1; i > 0; i--) {
    const j = randInt(random, i + 1);
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }
  return out;
}

function pickDistinct<T>(pool: readonly T[], count: number, random: () => number): T[] {
  return shuffle(pool, random).slice(0, count);
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function rollD6(random: () => number): number {
  const raw = Math.floor(random() * 6) + 1;
  if (!Number.isFinite(raw)) return 1;
  return Math.min(6, Math.max(1, raw));
}

function reachableExits(blocked: readonly boolean[]): number[] {
  const adjacent: number[][] = Array.from({ length: 7 }, () => []);
  BASE_ROADS.forEach(([from, to], index) => {
    if (!blocked[index]) {
      adjacent[from].push(to);
      adjacent[to].push(from);
    }
  });
  const seen = new Set<number>([0]);
  const stack = [0];
  while (stack.length) {
    const node = stack.pop()!;
    if (node >= 4) continue; // 出口是终点，不能穿过出口再绕回其他路段
    for (const next of adjacent[node]) {
      if (!seen.has(next)) {
        seen.add(next);
        stack.push(next);
      }
    }
  }
  return [4, 5, 6].filter(exit => seen.has(exit));
}

function generateRoads(random: () => number): { roads: { from: number; to: number; blocked: boolean }[]; exitNode: number } {
  for (let attempt = 0; attempt < 64; attempt++) {
    const blocked = BASE_ROADS.map(() => random() < 0.35);
    const blockedCount = blocked.filter(Boolean).length;
    const exits = reachableExits(blocked);
    if (exits.length === 1 && blockedCount >= 2) {
      return {
        roads: BASE_ROADS.map(([from, to], index) => ({ from, to, blocked: blocked[index] })),
        exitNode: exits[0],
      };
    }
  }
  // 退化随机源（例如恒定值）下的确定性兜底：仅保留一条入口到唯一出口的通路。
  const exitNode = 4 + randInt(random, 3);
  const neighbours: Record<number, number[]> = { 4: [1, 3], 5: [1, 2], 6: [2, 3] };
  const middle = neighbours[exitNode][randInt(random, 2)];
  const blocked = BASE_ROADS.map(([from, to], index) => {
    const isEntry = from === 0 && to === middle;
    const isExit = from === middle && to === exitNode;
    if (isEntry || isExit) return false;
    // 其他中间节点到出口的道路可以随机保留为死路，不影响唯一可达出口。
    if (from >= 1 && to >= 4 && from !== middle) return random() < 0.5;
    return true;
  });
  return {
    roads: BASE_ROADS.map(([from, to], index) => ({ from, to, blocked: blocked[index] })),
    exitNode,
  };
}

/** 玩法最低参与人数。 */
export function minPlayers(game: GameId): number {
  return MIN_PLAYERS[game];
}

/** 结算后按实际转分 delta 计算新体型半径（正为赢家增长，负为输家缩小，0 不变）。 */
export function partyRadius(game: GameId, r: number, delta: number): number {
  if (delta === 0) return r;
  const tier = LIGHT_GAMES.has(game) ? LIGHT_TIER : STANDARD_TIER;
  if (delta > 0) {
    const growth = 0.03 * Math.min(1, delta / tier.winnerCap);
    return Math.min(MAX_RADIUS, r * (1 + growth));
  }
  const shrink = 0.02 * Math.min(1, -delta / tier.loserCap);
  return Math.max(0.92, r * (1 - shrink));
}

export class PartyRound {
  readonly id: string;
  readonly game: GameId;
  readonly startMs: number;
  readonly openMs: number;
  readonly deadlineMs: number;
  readonly closeMs: number;

  private readonly participants: PartyPlayer[];
  private title = '';
  private basePrompt = '';
  private choices: PartyChoice[] = [];
  private items?: string[];
  private radius?: number;
  private swaps?: [number, number][];
  private goldIndex?: number;
  private roads?: { from: number; to: number; blocked: boolean }[];
  private answer?: string;

  // G05：记忆阶段与开放阶段使用不同的题面。
  private openPrompt?: string;
  private openItems?: string[];
  private openChoices?: PartyChoice[];

  private readonly dice = new Map<string, number[]>();
  private readonly stocks = new Map<string, number>();
  private readonly submissions = new Map<string, string>();

  private settled = false;
  private cancelled = false;
  private results?: PartyResult[];

  constructor(id: string, game: GameId, players: PartyPlayer[], nowMs: number, random: () => number) {
    this.id = id;
    this.game = game;
    this.participants = players.map(player => ({ ...player }));
    this.startMs = nowMs;
    const timing = TIMING[game];
    this.openMs = nowMs + timing.open;
    this.deadlineMs = nowMs + timing.deadline;
    this.closeMs = nowMs + timing.close;

    switch (game) {
      case 'G01': {
        this.title = '三枚六面骰';
        this.basePrompt = '每人自动掷三枚骰子，点数总和最高的人获胜。';
        for (const player of this.participants) {
          this.dice.set(player.playerId, [rollD6(random), rollD6(random), rollD6(random)]);
        }
        break;
      }
      case 'G02': {
        const entry = VOCABULARY[randInt(random, VOCABULARY.length)];
        const options = shuffle(
          [
            { label: entry.answer, correct: true },
            ...entry.decoys.map(label => ({ label, correct: false })),
          ],
          random,
        );
        this.title = '英语词义';
        this.basePrompt = `单词 “${entry.word}” 的意思是？`;
        this.choices = options.map((option, index) => ({ id: OPTION_IDS[index], label: option.label }));
        this.answer = OPTION_IDS[options.findIndex(option => option.correct)];
        break;
      }
      case 'G03': {
        this.title = '少数派';
        this.basePrompt = '选 A 或 B，人数少的一方获胜。';
        this.choices = [
          { id: 'A', label: 'A' },
          { id: 'B', label: 'B' },
        ];
        break;
      }
      case 'G04': {
        this.title = '默契数字';
        this.basePrompt = '选一个数字，最接近全场平均数的人获胜。';
        this.choices = [1, 2, 3, 4, 5, 6].map(value => ({ id: String(value), label: String(value) }));
        break;
      }
      case 'G05': {
        const six = pickDistinct(CITY_OBJECTS, 6, random);
        const missingIndex = randInt(random, 6);
        const missingLabel = six[missingIndex];
        const decoyPool = CITY_OBJECTS.filter(object => !six.includes(object));
        const decoys = pickDistinct(decoyPool, 3, random);
        const options = shuffle(
          [
            { label: missingLabel, correct: true },
            ...decoys.map(label => ({ label, correct: false })),
          ],
          random,
        );
        const openChoices = options.map((option, index) => ({ id: OPTION_IDS[index], label: option.label }));
        this.title = '消失的街角';
        this.basePrompt = '记住这 6 个街角物件，其中一个即将消失。';
        this.openPrompt = '哪个街角物件消失了？';
        this.items = [...six];
        this.openItems = six.map((label, index) => (index === missingIndex ? '' : label));
        this.openChoices = openChoices;
        this.choices = [];
        this.answer = OPTION_IDS[options.findIndex(option => option.correct)];
        break;
      }
      case 'G06': {
        const holeRadius = round1(1.7 + random() * 1.5);
        const limit = holeRadius * EAT_RATIO;
        const maxSwallowable = round1(limit - (0.2 + random() * 0.35));
        const smallSwallowable = round1(Math.max(0.3, maxSwallowable - (0.4 + random() * 0.7)));
        const tooBig = round1(limit + (0.2 + random() * 0.4));
        const muchTooBig = round1(tooBig + (0.5 + random() * 0.8));
        const labels = pickDistinct(SWALLOW_OBJECTS, 4, random);
        const sizes = shuffle([maxSwallowable, smallSwallowable, tooBig, muchTooBig], random);
        const objects = shuffle(
          labels.map((label, index) => ({ label, size: sizes[index] })),
          random,
        );
        this.title = '一口能吞吗';
        this.basePrompt = `洞口半径 ${holeRadius.toFixed(1)}，哪件是能吞下的最大物件？`;
        this.radius = holeRadius;
        this.choices = objects.map((object, index) => ({
          id: OPTION_IDS[index],
          label: object.label,
          size: object.size,
        }));
        this.answer = OPTION_IDS[objects.findIndex(object => object.size === maxSwallowable)];
        break;
      }
      case 'G07': {
        const goldIndex = randInt(random, 3);
        const swaps: [number, number][] = [];
        let finalPosition = goldIndex;
        for (let i = 0; i < 3; i++) {
          const a = randInt(random, 3);
          const b = (a + 1 + randInt(random, 2)) % 3;
          swaps.push([a, b]);
          if (finalPosition === a) finalPosition = b;
          else if (finalPosition === b) finalPosition = a;
        }
        this.title = '金箱追踪';
        this.basePrompt = '盯住金箱，换位三次后找出它。';
        this.goldIndex = goldIndex;
        this.swaps = swaps;
        this.choices = [
          { id: '0', label: '左侧箱子' },
          { id: '1', label: '中间箱子' },
          { id: '2', label: '右侧箱子' },
        ];
        this.answer = String(finalPosition);
        break;
      }
      case 'G08': {
        const streets = pickDistinct(STREET_NAMES, 3, random);
        const stocks = pickDistinct(STOCK_POOL, 3, random);
        const ids = ['A', 'B', 'C'];
        this.title = '瓜分夜市';
        this.basePrompt = '秘密选择一条小吃街；所选街“库存 ÷ 该街人数”人均最高的一组获胜。';
        this.choices = ids.map((id, index) => {
          this.stocks.set(id, stocks[index]);
          return { id, label: streets[index], size: stocks[index] };
        });
        break;
      }
      case 'G09': {
        this.title = '猜拳擂台';
        this.basePrompt = '和每位对手猜拳，胜 +1，负 −1，净分最高获胜。';
        this.choices = RPS_CHOICES.map(choice => ({ ...choice }));
        break;
      }
      case 'G11': {
        this.title = '黑洞拍卖';
        this.basePrompt = '选一个数字，没人和你重复且数字最小就赢。';
        this.choices = [1, 2, 3, 4, 5].map(value => ({ id: String(value), label: String(value) }));
        break;
      }
      case 'G12': {
        const { roads, exitNode } = generateRoads(random);
        this.title = '逃离塌方';
        this.basePrompt = '观察路网与塌方路段，选出从底部中心能安全到达的唯一出口。';
        this.roads = roads;
        this.choices = [
          { id: 'A', label: '出口 A' },
          { id: 'B', label: '出口 B' },
          { id: 'C', label: '出口 C' },
        ];
        this.answer = String.fromCharCode('A'.charCodeAt(0) + (exitNode - 4));
        break;
      }
      default: {
        // 契约只允许已知 GameId；此处兜底避免未初始化。
        break;
      }
    }
  }

  private validChoices(): PartyChoice[] {
    return this.openChoices ?? this.choices;
  }

  private isValidChoice(choice: string): boolean {
    return this.validChoices().some(option => option.id === choice);
  }

  private isOpenAt(nowMs: number): boolean {
    return nowMs >= this.openMs;
  }

  private questionAt(open: boolean): PartyQuestion {
    const question: PartyQuestion = {
      title: this.title,
      prompt: this.basePrompt,
      choices: this.choices.map(choice => ({ ...choice })),
    };
    if (this.game === 'G05') {
      if (open) {
        question.prompt = this.openPrompt ?? this.basePrompt;
        question.items = [...(this.openItems ?? [])];
        question.choices = (this.openChoices ?? []).map(choice => ({ ...choice }));
      } else {
        question.items = [...(this.items ?? [])];
        question.choices = [];
      }
      return question;
    }
    if (this.items) question.items = [...this.items];
    if (this.radius !== undefined) question.radius = this.radius;
    if (this.swaps) question.swaps = this.swaps.map(([a, b]) => [a, b]);
    if (this.goldIndex !== undefined) question.goldIndex = this.goldIndex;
    if (this.roads) question.roads = this.roads.map(road => ({ ...road }));
    return question;
  }

  view(playerId: string, nowMs: number): PartyGame {
    const open = this.isOpenAt(nowMs);
    const game: PartyGame = {
      id: this.id,
      game: this.game,
      players: this.participants.map(player => ({ ...player })),
      question: this.questionAt(open),
      startMs: this.startMs,
      openMs: this.openMs,
      deadlineMs: this.deadlineMs,
      closeMs: this.closeMs,
    };
    const ownChoice = this.submissions.get(playerId);
    if (ownChoice !== undefined) game.locked = ownChoice;
    if (this.settled) {
      if (this.cancelled) game.cancelled = true;
      if (this.results) {
        game.results = this.results.map(result => ({
          ...result,
          ...(result.dice ? { dice: [...result.dice] } : {}),
        }));
      }
      if (!this.cancelled && this.answer !== undefined) game.answer = this.answer;
    }
    return game;
  }

  hasParticipant(playerId: string): boolean {
    return this.participants.some(player => player.playerId === playerId);
  }

  submit(playerId: string, choice: string, nowMs: number): boolean {
    if (this.game === 'G01') return false;
    if (this.settled || this.cancelled) return false;
    if (nowMs < this.openMs || nowMs >= this.deadlineMs) return false;
    if (!this.hasParticipant(playerId)) return false;
    if (this.submissions.has(playerId)) return false;
    if (!this.isValidChoice(choice)) return false;
    this.submissions.set(playerId, choice);
    return true;
  }

  settle(nowMs: number, eligibleIds: ReadonlySet<string>): PartyResult[] | null {
    if (nowMs < this.deadlineMs) return null;
    if (this.settled) return this.cloneResults();
    this.settled = true;
    const eligible = this.participants.filter(player => eligibleIds.has(player.playerId));
    if (eligible.length < minPlayers(this.game)) {
      this.cancelled = true;
      this.results = [];
      return this.cloneResults();
    }
    this.results = this.computeResults(eligible);
    return this.cloneResults();
  }

  private cloneResults(): PartyResult[] | null {
    if (!this.results) return null;
    return this.results.map(result => ({
      ...result,
      ...(result.dice ? { dice: [...result.dice] } : {}),
    }));
  }

  private computeResults(eligible: PartyPlayer[]): PartyResult[] {
    const selected = new Map<string, string>();
    for (const player of eligible) {
      const choice = this.submissions.get(player.playerId);
      if (choice !== undefined && this.isValidChoice(choice)) selected.set(player.playerId, choice);
    }
    const validPlayers = eligible.filter(player => selected.has(player.playerId));
    const winnerIds = new Set<string>();
    const hasAnyValid = validPlayers.length > 0;
    let noTransfer = false;

    switch (this.game) {
      case 'G01': {
        let best = -Infinity;
        const totals = new Map<string, number>();
        for (const player of eligible) {
          const rolls = this.dice.get(player.playerId) ?? [];
          const total = rolls.reduce((sum, value) => sum + value, 0);
          totals.set(player.playerId, total);
          if (total > best) best = total;
        }
        for (const player of eligible) {
          if (totals.get(player.playerId) === best) winnerIds.add(player.playerId);
        }
        break;
      }
      case 'G02':
      case 'G05':
      case 'G06':
      case 'G07':
      case 'G12': {
        if (!hasAnyValid) {
          noTransfer = true;
          break;
        }
        const correct = this.answer;
        for (const player of validPlayers) {
          if (selected.get(player.playerId) === correct) winnerIds.add(player.playerId);
        }
        if (winnerIds.size === 0) noTransfer = true;
        break;
      }
      case 'G03': {
        const countA = validPlayers.filter(player => selected.get(player.playerId) === 'A').length;
        const countB = validPlayers.filter(player => selected.get(player.playerId) === 'B').length;
        if (!hasAnyValid || countA === 0 || countB === 0 || countA === countB) {
          noTransfer = true;
          break;
        }
        const winningSide = countA < countB ? 'A' : 'B';
        for (const player of validPlayers) {
          if (selected.get(player.playerId) === winningSide) winnerIds.add(player.playerId);
        }
        break;
      }
      case 'G04': {
        if (!hasAnyValid) {
          noTransfer = true;
          break;
        }
        const values = validPlayers.map(player => Number(selected.get(player.playerId)));
        const average = values.reduce((sum, value) => sum + value, 0) / values.length;
        let bestDistance = Infinity;
        for (const value of values) {
          const distance = Math.abs(value - average);
          if (distance < bestDistance) bestDistance = distance;
        }
        for (const player of validPlayers) {
          const value = Number(selected.get(player.playerId));
          if (Math.abs(Math.abs(value - average) - bestDistance) <= 1e-9) winnerIds.add(player.playerId);
        }
        break;
      }
      case 'G08': {
        if (!hasAnyValid) {
          noTransfer = true;
          break;
        }
        const streetIds = ['A', 'B', 'C'];
        const counts = new Map<string, number>();
        for (const player of validPlayers) {
          const choice = selected.get(player.playerId)!;
          counts.set(choice, (counts.get(choice) ?? 0) + 1);
        }
        const occupied = streetIds.filter(id => (counts.get(id) ?? 0) > 0);
        let topIds: string[] = [];
        for (const id of occupied) {
          const stock = this.stocks.get(id) ?? 0;
          const count = counts.get(id) ?? 1;
          if (topIds.length === 0) {
            topIds = [id];
            continue;
          }
          const currentTop = topIds[0];
          const topStock = this.stocks.get(currentTop) ?? 0;
          const topCount = counts.get(currentTop) ?? 1;
          const cmp = stock * topCount - topStock * count;
          if (cmp > 0) topIds = [id];
          else if (cmp === 0) topIds.push(id);
        }
        const topSet = new Set(topIds);
        for (const player of validPlayers) {
          if (topSet.has(selected.get(player.playerId)!)) winnerIds.add(player.playerId);
        }
        break;
      }
      case 'G09': {
        if (!hasAnyValid) {
          noTransfer = true;
          break;
        }
        const moves = validPlayers.map(player => selected.get(player.playerId)!);
        const net = new Map<string, number>(validPlayers.map(player => [player.playerId, 0]));
        const beats = (a: string, b: string): boolean =>
          (a === 'rock' && b === 'scissors') ||
          (a === 'scissors' && b === 'paper') ||
          (a === 'paper' && b === 'rock');
        for (let i = 0; i < validPlayers.length; i++) {
          for (let j = i + 1; j < validPlayers.length; j++) {
            const a = validPlayers[i].playerId;
            const b = validPlayers[j].playerId;
            if (moves[i] === moves[j]) continue;
            if (beats(moves[i], moves[j])) {
              net.set(a, (net.get(a) ?? 0) + 1);
              net.set(b, (net.get(b) ?? 0) - 1);
            } else {
              net.set(a, (net.get(a) ?? 0) - 1);
              net.set(b, (net.get(b) ?? 0) + 1);
            }
          }
        }
        let best = -Infinity;
        for (const value of net.values()) {
          if (value > best) best = value;
        }
        for (const player of validPlayers) {
          if (net.get(player.playerId) === best) winnerIds.add(player.playerId);
        }
        break;
      }
      case 'G11': {
        if (!hasAnyValid) {
          noTransfer = true;
          break;
        }
        const counts = new Map<number, number>();
        for (const player of validPlayers) {
          const value = Number(selected.get(player.playerId));
          counts.set(value, (counts.get(value) ?? 0) + 1);
        }
        let winningValue: number | undefined;
        for (let value = 1; value <= 5; value++) {
          if (counts.get(value) === 1) {
            winningValue = value;
            break;
          }
        }
        if (winningValue === undefined) {
          noTransfer = true;
          break;
        }
        for (const player of validPlayers) {
          if (selected.get(player.playerId) === String(winningValue)) winnerIds.add(player.playerId);
        }
        break;
      }
      default:
        noTransfer = true;
        break;
    }

    const deltas = new Map<string, number>(eligible.map(player => [player.playerId, 0]));
    const winners = eligible.filter(player => winnerIds.has(player.playerId));
    const losers = eligible.filter(player => !winnerIds.has(player.playerId));
    if (!noTransfer && winners.length > 0 && losers.length > 0) {
      const tier = LIGHT_GAMES.has(this.game) ? LIGHT_TIER : STANDARD_TIER;
      const nominal = losers.map(player => ({
        player,
        seat: eligible.indexOf(player),
        amount: Math.min(tier.loserCap, Math.max(0, Math.floor(player.score * tier.loserRate))),
      }));
      const totalNominal = nominal.reduce((sum, entry) => sum + entry.amount, 0);
      const winnerCount = winners.length;
      const winnerCapTotal = tier.winnerCap * winnerCount;
      const transfer = Math.floor(Math.min(totalNominal, winnerCapTotal) / winnerCount) * winnerCount;
      if (totalNominal > 0 && transfer > 0) {
        const share = transfer / winnerCount;
        for (const winner of winners) deltas.set(winner.playerId, share);
        const parts = nominal.map(entry => {
          const numerator = transfer * entry.amount;
          return {
            playerId: entry.player.playerId,
            seat: entry.seat,
            base: Math.floor(numerator / totalNominal),
            remainder: numerator % totalNominal,
          };
        });
        let distributed = parts.reduce((sum, part) => sum + part.base, 0);
        const ordered = [...parts].sort((a, b) => (b.remainder - a.remainder) || (a.seat - b.seat));
        for (const part of ordered) {
          if (distributed >= transfer) break;
          part.base += 1;
          distributed += 1;
        }
        for (const part of parts) {
          deltas.set(part.playerId, part.base === 0 ? 0 : -part.base);
        }
      }
    }

    return eligible.map(player => {
      const result: PartyResult = {
        playerId: player.playerId,
        delta: deltas.get(player.playerId) ?? 0,
        won: winnerIds.has(player.playerId),
      };
      if (this.game === 'G01') {
        result.dice = [...(this.dice.get(player.playerId) ?? [])];
      } else {
        const choice = selected.get(player.playerId);
        if (choice !== undefined) result.choice = choice;
      }
      return result;
    });
  }
}
