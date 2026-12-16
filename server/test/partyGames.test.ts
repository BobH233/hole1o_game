import test from 'node:test';
import assert from 'node:assert/strict';
import { GAME_IDS, type GameId, type PartyPlayer, type PartyResult } from '../../shared/party';
import { MAX_RADIUS } from '../../src/game/sim/constants';
import { PartyRound, minPlayers, partyRadius } from '../src/partyGames';

function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function makePlayers(...entries: [string, number][]): PartyPlayer[] {
  return entries.map(([playerId, score]) => ({ playerId, name: playerId, score }));
}

function newRound(
  game: GameId,
  players: PartyPlayer[],
  options: { id?: string; now?: number; seed?: number; random?: () => number } = {},
): PartyRound {
  const now = options.now ?? 1000;
  const random = options.random ?? rng(options.seed ?? 1);
  return new PartyRound(options.id ?? `round-${game}`, game, players, now, random);
}

function allIds(players: PartyPlayer[]): Set<string> {
  return new Set(players.map(player => player.playerId));
}

function settleAll(round: PartyRound, players: PartyPlayer[]): PartyResult[] {
  const results = round.settle(round.deadlineMs, allIds(players));
  assert.ok(results !== null, 'expected settled results');
  return results;
}

function byId(results: PartyResult[]): Map<string, PartyResult> {
  return new Map(results.map(result => [result.playerId, result]));
}

function probeAnswer(game: GameId, players: PartyPlayer[], seed: number, now = 1000): string {
  const probe = newRound(game, players, { id: 'probe', now, seed });
  settleAll(probe, players);
  const view = probe.view('', probe.deadlineMs);
  assert.ok(view.answer !== undefined, `${game} should reveal an answer`);
  return view.answer;
}

function streetStock(round: PartyRound, id: string): number {
  const choice = round.view('', round.openMs).question.choices.find(option => option.id === id);
  assert.ok(choice, `missing street choice ${id}`);
  if (typeof choice.size === 'number' && Number.isFinite(choice.size) && choice.size > 0) return choice.size;
  const match = /库存 (\d+)/.exec(choice.label);
  assert.ok(match, `stock missing from choice: ${JSON.stringify(choice)}`);
  return Number(match[1]);
}

// ---------------------------------------------------------------------------
// 公共契约：人数、时间窗、脏数据隔离
// ---------------------------------------------------------------------------

test('minPlayers matches the design table', () => {
  assert.equal(minPlayers('G01'), 2);
  assert.equal(minPlayers('G02'), 2);
  assert.equal(minPlayers('G03'), 3);
  assert.equal(minPlayers('G04'), 3);
  assert.equal(minPlayers('G05'), 2);
  assert.equal(minPlayers('G06'), 2);
  assert.equal(minPlayers('G07'), 2);
  assert.equal(minPlayers('G08'), 3);
  assert.equal(minPlayers('G09'), 2);
  assert.equal(minPlayers('G11'), 3);
  assert.equal(minPlayers('G12'), 2);
});

test('timing windows are 4–9s total with a 2s reveal and dynamic openMs', () => {
  const players = makePlayers(['a', 1000], ['b', 1000], ['c', 1000]);
  for (const game of GAME_IDS) {
    const round = newRound(game, players);
    assert.equal(round.closeMs, round.deadlineMs + 2000, `${game} reveal duration`);
    const total = round.closeMs - round.startMs;
    assert.ok(total >= 4000 && total <= 9000, `${game} total ${total}`);
    assert.ok(round.openMs >= round.startMs && round.openMs < round.deadlineMs, `${game} open window`);
    assert.equal(round.startMs, 1000);
  }
  // 记忆/预告阶段与选择阶段分开的玩法
  assert.ok(newRound('G05', players).openMs - 1000 >= 2000);
  assert.ok(newRound('G07', players).openMs - 1000 >= 3000);
  assert.ok(newRound('G12', players).openMs - 1000 >= 2500);
  assert.equal(newRound('G02', players).deadlineMs - 1000, 6000);
});

test('view returns defensive copies and never exposes another player choice', () => {
  const players = makePlayers(['a', 1000], ['b', 1000], ['c', 1000]);
  const round = newRound('G02', players, { seed: 5 });
  const viewA = round.view('a', round.openMs);
  assert.equal(viewA.id, round.id);
  assert.equal(viewA.game, 'G02');
  assert.equal(viewA.startMs, round.startMs);
  assert.equal(viewA.openMs, round.openMs);
  assert.equal(viewA.deadlineMs, round.deadlineMs);
  assert.equal(viewA.closeMs, round.closeMs);
  assert.equal('answer' in viewA, false);
  assert.equal(viewA.results, undefined);
  assert.equal(viewA.locked, undefined);

  viewA.question.choices[0].label = 'MUTATED';
  viewA.question.title = 'MUTATED';
  viewA.players[0].score = 999999;
  const fresh = round.view('a', round.openMs);
  assert.notEqual(fresh.question.choices[0].label, 'MUTATED');
  assert.notEqual(fresh.question.title, 'MUTATED');
  assert.equal(fresh.players[0].score, 1000);

  const choice = fresh.question.choices.find(option => option.id === 'A')!;
  assert.equal(round.submit('a', choice.id, round.openMs), true);
  assert.equal(round.submit('a', choice.id, round.openMs), false, 'choice is locked');
  assert.equal(round.view('a', round.openMs).locked, choice.id);
  assert.equal(round.view('b', round.openMs).locked, undefined);
  const viewB = round.view('b', round.openMs);
  assert.equal('locked' in viewB, false);
  assert.equal('answer' in viewB, false);
  assert.equal(viewB.results, undefined);
});

test('settle waits for deadline, is idempotent, and cancelled rounds return []', () => {
  const players = makePlayers(['a', 1000], ['b', 1000], ['c', 1000]);
  const round = newRound('G03', players);
  assert.equal(round.settle(round.deadlineMs - 1, allIds(players)), null);
  assert.equal(round.submit('a', 'A', round.deadlineMs), false);
  assert.equal(round.submit('a', 'A', round.deadlineMs - 1), true);

  const first = round.settle(round.deadlineMs, allIds(players));
  assert.ok(first !== null);
  const second = round.settle(round.deadlineMs + 500, allIds(players));
  assert.deepEqual(second, first);
  const view = round.view('a', round.deadlineMs);
  assert.deepEqual(view.results, first);
  assert.equal(view.cancelled, undefined);
  // 返回值修改不影响内部幂等结果
  first![0].delta = -999999;
  assert.notEqual(round.settle(round.deadlineMs, allIds(players))![0].delta, -999999);

  // 不足最低人数取消
  const cancelRound = newRound('G03', players);
  cancelRound.submit('a', 'A', cancelRound.openMs);
  const cancelled = cancelRound.settle(cancelRound.deadlineMs, new Set(['a', 'b', 'stranger']));
  assert.deepEqual(cancelled, []);
  const cancelView = cancelRound.view('a', cancelRound.deadlineMs);
  assert.equal(cancelView.cancelled, true);
  assert.deepEqual(cancelView.results, []);
  assert.equal(cancelView.answer, undefined);
  assert.deepEqual(cancelRound.settle(cancelRound.deadlineMs + 1, new Set(['a', 'b', 'c'])), []);

  const g01Cancel = newRound('G01', makePlayers(['a', 1000], ['b', 1000]));
  assert.deepEqual(g01Cancel.settle(g01Cancel.deadlineMs, new Set(['a'])), []);
  assert.equal(g01Cancel.view('', g01Cancel.deadlineMs).cancelled, true);
});

test('permanent leavers are excluded while temporary absences remain eligible', () => {
  const players = makePlayers(['a', 1000], ['b', 1000], ['c', 1000], ['gone', 1000]);
  const round = newRound('G03', players);
  assert.equal(round.submit('a', 'A', round.openMs), true);
  assert.equal(round.submit('b', 'A', round.openMs), true);
  assert.equal(round.submit('c', 'B', round.openMs), true);
  assert.equal(round.submit('gone', 'B', round.openMs), true);
  const results = round.settle(round.deadlineMs, new Set(['a', 'b', 'c']));
  assert.ok(results);
  assert.deepEqual(results.map(result => result.playerId), ['a', 'b', 'c']);
  const map = byId(results);
  assert.equal(map.get('c')!.won, true);
  assert.equal(map.has('gone'), false);
  // a/b 各扣 30，c 获得 60
  assert.equal(map.get('a')!.delta, -30);
  assert.equal(map.get('b')!.delta, -30);
  assert.equal(map.get('c')!.delta, 60);
});

// ---------------------------------------------------------------------------
// G01 三枚六面骰
// ---------------------------------------------------------------------------

test('G01 rolls three dice server-side, cannot submit, and awards the highest total', () => {
  const players = makePlayers(['a', 2000], ['b', 2000], ['c', 2000]);
  const round = newRound('G01', players, { seed: 9 });
  assert.equal(round.submit('a', '1', round.openMs), false);
  const before = round.view('a', round.openMs);
  assert.equal(before.results, undefined);
  assert.equal(before.question.choices.length, 0);
  assert.equal('dice' in before, false);

  const results = settleAll(round, players);
  const map = byId(results);
  for (const result of results) {
    assert.equal(result.dice?.length, 3);
    for (const die of result.dice!) assert.ok(Number.isInteger(die) && die >= 1 && die <= 6);
    assert.equal(result.choice, undefined);
  }
  const totals = results.map(result => result.dice!.reduce((sum, die) => sum + die, 0));
  const best = Math.max(...totals);
  results.forEach((result, index) => {
    assert.equal(result.won, totals[index] === best);
  });
  const sum = results.reduce((total, result) => total + result.delta, 0);
  assert.equal(sum, 0);
  const view = round.view('a', round.deadlineMs);
  assert.deepEqual(view.results, results);

  // 全部同点：并列全胜、无转移
  const tiePlayers = makePlayers(['a', 2000], ['b', 2000]);
  const tieRound = newRound('G01', tiePlayers, { random: () => 0 });
  const tieResults = settleAll(tieRound, tiePlayers);
  assert.deepEqual(tieResults.map(result => result.dice), [[1, 1, 1], [1, 1, 1]]);
  assert.ok(tieResults.every(result => result.won && result.delta === 0));
});

// ---------------------------------------------------------------------------
// G02 英语四/六级词义
// ---------------------------------------------------------------------------

test('G02 vocabulary options are ABCD, reveal the answer only on settle, and standard transfer examples match', () => {
  const players = makePlayers(['w1', 5000], ['w2', 4000], ['l1', 2000], ['l2', 4000]);
  const seed = 17;
  const answer = probeAnswer('G02', players, seed);
  const wrong = ['A', 'B', 'C', 'D'].find(id => id !== answer)!;

  const round = newRound('G02', players, { seed });
  const view = round.view('w1', round.openMs);
  assert.deepEqual(view.question.choices.map(choice => choice.id), ['A', 'B', 'C', 'D']);
  assert.equal(view.question.choices.length, 4);
  assert.equal(new Set(view.question.choices.map(choice => choice.label)).size, 4);
  assert.equal('answer' in view, false);

  assert.equal(round.submit('w1', answer, 1000), true);
  assert.equal(round.submit('w2', answer, 1000), true);
  assert.equal(round.submit('l1', wrong, 1000), true);
  assert.equal(round.submit('l2', wrong, 1000), true);
  const results = settleAll(round, players);
  const map = byId(results);
  // 2 赢 2 输，d=60/100，P=160 低于上限 520，T=160，每赢家 80
  assert.equal(map.get('w1')!.delta, 80);
  assert.equal(map.get('w2')!.delta, 80);
  assert.equal(map.get('l1')!.delta, -60);
  assert.equal(map.get('l2')!.delta, -100);
  assert.equal(map.get('w1')!.won, true);
  assert.equal(map.get('l1')!.won, false);
  assert.equal(map.get('w1')!.choice, answer);
  assert.equal(round.view('w1', round.deadlineMs).answer, answer);

  // 上限/余数例：2 赢 2 输 d=30/99，T=128，每赢家 64，实扣 30/98
  const remainPlayers = makePlayers(['w1', 5000], ['w2', 5000], ['l1', 1000], ['l2', 3300]);
  const remainRound = newRound('G02', remainPlayers, { seed });
  for (const id of ['w1', 'w2']) remainRound.submit(id, answer, 1000);
  for (const id of ['l1', 'l2']) remainRound.submit(id, wrong, 1000);
  const remainMap = byId(settleAll(remainRound, remainPlayers));
  assert.equal(remainMap.get('w1')!.delta, 64);
  assert.equal(remainMap.get('w2')!.delta, 64);
  assert.equal(remainMap.get('l1')!.delta, -30);
  assert.equal(remainMap.get('l2')!.delta, -98);
  const total = [...remainMap.values()].reduce((sum, result) => sum + result.delta, 0);
  assert.equal(total, 0);
});

test('G02 all-correct/all-wrong/none-valid transfer nothing, while timeout counts as a loss', () => {
  const players = makePlayers(['a', 4000], ['b', 4000]);
  const seed = 23;
  const answer = probeAnswer('G02', players, seed);
  const wrong = ['A', 'B', 'C', 'D'].find(id => id !== answer)!;

  const allCorrect = newRound('G02', players, { seed });
  allCorrect.submit('a', answer, 1000);
  allCorrect.submit('b', answer, 1000);
  const correctResults = settleAll(allCorrect, players);
  assert.ok(correctResults.every(result => result.won && result.delta === 0));

  const allWrong = newRound('G02', players, { seed });
  allWrong.submit('a', wrong, 1000);
  allWrong.submit('b', wrong, 1000);
  const wrongResults = settleAll(allWrong, players);
  assert.ok(wrongResults.every(result => !result.won && result.delta === 0));

  const none = newRound('G02', players, { seed });
  const noneResults = settleAll(none, players);
  assert.ok(noneResults.every(result => !result.won && result.delta === 0));

  // a 答对，b 超时：b 算输并承担扣分
  const timeout = newRound('G02', players, { seed });
  assert.equal(timeout.submit('a', answer, timeout.deadlineMs - 1), true);
  const timeoutMap = byId(settleAll(timeout, players));
  assert.equal(timeoutMap.get('a')!.won, true);
  assert.equal(timeoutMap.get('b')!.won, false);
  assert.equal(timeoutMap.get('b')!.choice, undefined);
  assert.equal(timeoutMap.get('a')!.delta, 100);
  assert.equal(timeoutMap.get('b')!.delta, -100);
});

// ---------------------------------------------------------------------------
// G03 少数派
// ---------------------------------------------------------------------------

test('G03 minority wins, ties/all-same transfer nothing, and non-submitters are excluded from side counts', () => {
  const players = makePlayers(['a', 4000], ['b', 4000], ['c', 3000]);
  const round = newRound('G03', players);
  round.submit('a', 'A', 1000);
  round.submit('b', 'A', 1000);
  round.submit('c', 'B', 1000);
  const map = byId(settleAll(round, players));
  assert.equal(map.get('a')!.delta, -100);
  assert.equal(map.get('b')!.delta, -100);
  assert.equal(map.get('c')!.delta, 200);
  assert.equal(map.get('c')!.won, true);

  const tie = newRound('G03', players);
  tie.submit('a', 'A', 1000);
  tie.submit('b', 'B', 1000);
  const tieResults = settleAll(tie, players);
  assert.ok(tieResults.every(result => !result.won && result.delta === 0));

  const same = newRound('G03', players);
  for (const id of ['a', 'b', 'c']) same.submit(id, 'A', 1000);
  assert.ok(settleAll(same, players).every(result => result.delta === 0 && !result.won));

  // 4 人：A/A/B 有效 + 1 人超时；超时者不计入 A/B 人数且算输
  const four = makePlayers(['a', 2000], ['b', 2000], ['c', 2000], ['late', 2000]);
  const withLate = newRound('G03', four);
  withLate.submit('a', 'A', 1000);
  withLate.submit('b', 'A', 1000);
  withLate.submit('c', 'B', 1000);
  const lateMap = byId(settleAll(withLate, four));
  assert.equal(lateMap.get('c')!.won, true);
  assert.equal(lateMap.get('c')!.delta, 180);
  assert.equal(lateMap.get('a')!.delta, -60);
  assert.equal(lateMap.get('b')!.delta, -60);
  assert.equal(lateMap.get('late')!.won, false);
  assert.equal(lateMap.get('late')!.delta, -60);
  assert.equal(lateMap.get('late')!.choice, undefined);
});

// ---------------------------------------------------------------------------
// G04 默契数字
// ---------------------------------------------------------------------------

test('G04 closest to the valid average wins, ties share, and timeouts are excluded from the average', () => {
  const players = makePlayers(['a', 1000], ['b', 1000], ['c', 1000]);
  const round = newRound('G04', players);
  assert.deepEqual(round.view('a', 1000).question.choices.map(choice => choice.id), ['1', '2', '3', '4', '5', '6']);
  round.submit('a', '1', 1000);
  round.submit('b', '3', 1000);
  round.submit('c', '6', 1000);
  const map = byId(settleAll(round, players));
  assert.equal(map.get('b')!.won, true);
  assert.equal(map.get('a')!.won, false);
  assert.equal(map.get('a')!.delta, -30);
  assert.equal(map.get('c')!.delta, -30);
  assert.equal(map.get('b')!.delta, 60);

  // 并列最近：1 和 5 平均 3，两人都胜，无人可转分
  const tiePlayers = makePlayers(['a', 1000], ['b', 1000]);
  const tie = newRound('G04', tiePlayers);
  tie.submit('a', '1', 1000);
  tie.submit('b', '5', 1000);
  const tieResults = settleAll(tie, tiePlayers);
  assert.ok(tieResults.every(result => result.won && result.delta === 0));

  // 并列赢家均分：1/5/5 平均 11/3，两个 5 并列胜
  const share = newRound('G04', players);
  share.submit('a', '1', 1000);
  share.submit('b', '5', 1000);
  share.submit('c', '5', 1000);
  const shareMap = byId(settleAll(share, players));
  assert.equal(shareMap.get('a')!.delta, -30);
  assert.equal(shareMap.get('b')!.delta, 15);
  assert.equal(shareMap.get('c')!.delta, 15);
  assert.equal(shareMap.get('a')!.won, false);
  assert.equal(shareMap.get('b')!.won, true);

  // 全员相同无转移
  const same = newRound('G04', players);
  for (const id of ['a', 'b', 'c']) same.submit(id, '3', 1000);
  const sameResults = settleAll(same, players);
  assert.ok(sameResults.every(result => result.won && result.delta === 0));

  // 未提交者不计入均值：有效仅 1 和 3 → 均值 2，两人并列胜
  const timeout = makePlayers(['a', 1000], ['b', 1000], ['late', 1000]);
  const timeoutRound = newRound('G04', timeout);
  timeoutRound.submit('a', '1', 1000);
  timeoutRound.submit('b', '3', 1000);
  const timeoutMap = byId(settleAll(timeoutRound, timeout));
  assert.equal(timeoutMap.get('a')!.won, true);
  assert.equal(timeoutMap.get('b')!.won, true);
  assert.equal(timeoutMap.get('a')!.delta, 15);
  assert.equal(timeoutMap.get('b')!.delta, 15);
  assert.equal(timeoutMap.get('late')!.won, false);
  assert.equal(timeoutMap.get('late')!.delta, -30);
});

// ---------------------------------------------------------------------------
// G05 消失的街角
// ---------------------------------------------------------------------------

test('G05 hides options during memory, blanks the missing label when open, and judges the correct option id', () => {
  const players = makePlayers(['a', 4000], ['b', 4000]);
  const seed = 29;
  const round = newRound('G05', players, { seed });
  const memory = round.view('a', round.startMs);
  assert.equal(memory.question.choices.length, 0);
  assert.equal(memory.question.items?.length, 6);
  assert.equal(memory.question.items?.filter(Boolean).length, 6);
  assert.equal(new Set(memory.question.items).size, 6);
  assert.equal('answer' in memory, false);
  assert.equal(round.submit('a', 'A', round.startMs), false);
  assert.equal(round.submit('a', 'A', round.openMs - 1), false);

  const open = round.view('a', round.openMs);
  assert.equal(open.question.choices.length, 4);
  assert.equal(open.question.items?.length, 6);
  const blankIndices = open.question.items!.map((item, index) => (item === '' ? index : -1)).filter(index => index >= 0);
  assert.equal(blankIndices.length, 1);
  const missingLabel = memory.question.items![blankIndices[0]];
  for (const choice of open.question.choices) assert.ok(choice.label.length > 0);
  assert.equal(new Set(open.question.choices.map(choice => choice.label)).size, 4);
  const answerChoice = open.question.choices.find(choice => choice.label === missingLabel);
  assert.ok(answerChoice);
  assert.equal('answer' in open, false);
  assert.equal(open.results, undefined);

  const wrongChoice = open.question.choices.find(choice => choice.id !== answerChoice.id)!;
  assert.equal(round.submit('a', answerChoice.id, round.openMs + 100), true);
  assert.equal(round.submit('a', wrongChoice.id, round.openMs + 200), false, 'locked');
  assert.equal(round.submit('b', wrongChoice.id, round.openMs + 100), true);
  assert.equal(round.submit('b', 'Z', round.openMs + 100), false, 'invalid option');
  assert.equal(round.view('a', round.openMs + 100).locked, answerChoice.id);
  assert.equal(round.view('b', round.openMs + 100).locked, wrongChoice.id);
  assert.equal('answer' in round.view('a', round.deadlineMs - 1), false);

  const results = settleAll(round, players);
  const map = byId(results);
  assert.equal(map.get('a')!.won, true);
  assert.equal(map.get('a')!.choice, answerChoice.id);
  assert.equal(map.get('b')!.won, false);
  assert.equal(map.get('a')!.delta, 100);
  assert.equal(map.get('b')!.delta, -100);
  const reveal = round.view('a', round.deadlineMs);
  assert.equal(reveal.answer, answerChoice.id);
});

// ---------------------------------------------------------------------------
// G06 一口能吞吗
// ---------------------------------------------------------------------------

test('G06 exposes hole radius and same-scale sizes; only the largest swallowable object is correct', () => {
  const players = makePlayers(['a', 4000], ['b', 4000]);
  const seed = 37;
  const round = newRound('G06', players, { seed });
  const early = round.view('a', round.startMs);
  assert.equal(early.question.choices.length, 4);
  assert.equal(typeof early.question.radius, 'number');
  assert.equal(round.submit('a', early.question.choices[0].id, round.openMs - 1), false);
  assert.equal('answer' in early, false);

  const open = round.view('a', round.openMs);
  const radius = open.question.radius!;
  assert.ok(radius > 0);
  const sizes = open.question.choices.map(choice => choice.size!);
  assert.ok(sizes.every(size => typeof size === 'number' && size > 0));
  assert.equal(new Set(sizes).size, 4);
  const swallowable = sizes.filter(size => size <= radius);
  assert.ok(swallowable.length >= 1 && swallowable.length < 4);
  const largest = Math.max(...swallowable);
  const answerChoice = open.question.choices.find(choice => choice.size === largest)!;
  assert.equal(open.question.choices.filter(choice => choice.size === largest).length, 1);
  const wrong = open.question.choices.find(choice => choice.id !== answerChoice.id)!;

  assert.equal(round.submit('a', answerChoice.id, round.openMs), true);
  assert.equal(round.submit('b', wrong.id, round.deadlineMs - 1), true);
  const map = byId(settleAll(round, players));
  assert.equal(map.get('a')!.won, true);
  assert.equal(map.get('b')!.won, false);
  assert.equal(map.get('a')!.delta, 100);
  assert.equal(map.get('b')!.delta, -100);
  assert.equal(round.view('', round.deadlineMs).answer, answerChoice.id);
});

// ---------------------------------------------------------------------------
// G07 金箱追踪
// ---------------------------------------------------------------------------

test('G07 has 0-based goldIndex, exactly three swaps, choice ids 0/1/2, and answer equals the final position', () => {
  for (let seed = 1; seed <= 40; seed++) {
    const players = makePlayers(['a', 1000], ['b', 1000]);
    const probe = newRound('G07', players, { seed });
    const q = probe.view('', probe.openMs).question;
    assert.ok(Number.isInteger(q.goldIndex) && q.goldIndex! >= 0 && q.goldIndex! <= 2);
    assert.equal(q.swaps?.length, 3);
    let finalPosition = q.goldIndex!;
    for (const [from, to] of q.swaps!) {
      assert.ok(Number.isInteger(from) && Number.isInteger(to));
      assert.ok(from >= 0 && from <= 2 && to >= 0 && to <= 2);
      assert.notEqual(from, to);
      if (finalPosition === from) finalPosition = to;
      else if (finalPosition === to) finalPosition = from;
    }
    assert.deepEqual(q.choices.map(choice => choice.id), ['0', '1', '2']);
    settleAll(probe, players);
    assert.equal(probe.view('', probe.deadlineMs).answer, String(finalPosition));
  }

  const players = makePlayers(['a', 4000], ['b', 4000]);
  const seed = 43;
  const answer = probeAnswer('G07', players, seed);
  const wrong = ['0', '1', '2'].find(id => id !== answer)!;
  const round = newRound('G07', players, { seed });
  assert.equal(round.submit('a', answer, round.openMs - 1), false);
  assert.equal(round.submit('a', answer, round.openMs), true);
  assert.equal(round.submit('b', wrong, round.openMs), true);
  assert.equal(round.submit('a', answer, round.openMs + 10), false);
  assert.equal('answer' in round.view('a', round.deadlineMs - 1), false);
  const map = byId(settleAll(round, players));
  assert.equal(map.get('a')!.won, true);
  // 轻档：4000 分名义可扣 min(50, floor(4000×1.5%)) = 50
  assert.equal(map.get('a')!.delta, 50);
  assert.equal(map.get('b')!.delta, -50);
  assert.equal(round.view('', round.deadlineMs).answer, answer);
});

// ---------------------------------------------------------------------------
// G08 瓜分夜市
// ---------------------------------------------------------------------------

test('G08 per-capita highest street wins, stock is randomized, and non-submitters are not counted in street counts', () => {
  const players = makePlayers(
    ['p1', 2000], ['p2', 2000], ['p3', 2000], ['p4', 2000], ['p5', 2000], ['p6', 2000],
  );
  const seed = 47;
  const round = newRound('G08', players, { seed });
  const open = round.view('p1', round.openMs);
  assert.deepEqual(open.question.choices.map(choice => choice.id), ['A', 'B', 'C']);
  const stockA = streetStock(round, 'A');
  const stockB = streetStock(round, 'B');
  const stockC = streetStock(round, 'C');
  assert.equal(new Set([stockA, stockB, stockC]).size, 3, 'stocks are distinct');
  assert.equal(round.submit('p1', 'A', round.openMs - 1), false);

  const picks: [string, string][] = [
    ['p1', 'A'], ['p2', 'A'], ['p3', 'A'], ['p4', 'A'], ['p5', 'B'], ['p6', 'C'],
  ];
  for (const [id, choice] of picks) assert.equal(round.submit(id, choice, round.openMs), true);
  const perCap = {
    A: stockA / 4,
    B: stockB / 1,
    C: stockC / 1,
  };
  const best = Math.max(perCap.A, perCap.B, perCap.C);
  const expectedWinners = new Set(
    picks.filter(([, choice]) => perCap[choice as 'A' | 'B' | 'C'] === best).map(([id]) => id),
  );
  const results = settleAll(round, players);
  const map = byId(results);
  for (const [id, choice] of picks) {
    const result = map.get(id)!;
    assert.equal(result.choice, choice);
    assert.equal(result.won, expectedWinners.has(id));
    if (expectedWinners.has(id)) assert.ok(result.delta > 0);
    else assert.ok(result.delta < 0);
  }
  const share = results.find(result => expectedWinners.has(result.playerId))!.delta;
  for (const id of expectedWinners) assert.equal(map.get(id)!.delta, share);
  assert.equal(results.reduce((sum, result) => sum + result.delta, 0), 0);

  // 高库存扎堆仍会输：寻找一个 A 库存最高、但 4A/1B/1C 下 B 或 C 人均更高的随机轮换。
  let foundStackedLoss = false;
  for (let probeSeed = 1; probeSeed <= 200 && !foundStackedLoss; probeSeed++) {
    const probe = newRound('G08', players, { seed: probeSeed });
    const a = streetStock(probe, 'A');
    const b = streetStock(probe, 'B');
    const c = streetStock(probe, 'C');
    if (a > b && a > c && b > a / 4) {
      for (const [id, choice] of picks) probe.submit(id, choice, probe.openMs);
      const m = byId(settleAll(probe, players));
      assert.equal(m.get('p5')!.won, true, 'B wins despite A having the largest stock');
      assert.equal(m.get('p1')!.won, false);
      foundStackedLoss = true;
    }
  }
  assert.ok(foundStackedLoss, 'expected at least one stock rotation where stacking A loses');

  // 同街无转移
  const samePlayers = makePlayers(['a', 2000], ['b', 2000], ['c', 2000]);
  const same = newRound('G08', samePlayers, { seed });
  for (const id of ['a', 'b', 'c']) same.submit(id, 'A', same.openMs);
  const sameResults = settleAll(same, samePlayers);
  assert.ok(sameResults.every(result => result.delta === 0));

  // 并列人均共享胜利：前两条街人均相同且最高，第三条街落败
  const tieSearch = findG08TieWithLower();
  assert.ok(tieSearch, 'expected a stock rotation allowing a per-capita tie');
  const tiePlayers = makePlayers(
    ...Array.from({ length: tieSearch.total }, (_, index) => [`t${index}`, 2000] as [string, number]),
  );
  const tieRound = newRound('G08', tiePlayers, { seed: tieSearch.seed });
  let cursor = 0;
  for (const [street, count] of tieSearch.counts) {
    for (let i = 0; i < count; i++) tieRound.submit(tiePlayers[cursor++].playerId, street, tieRound.openMs);
  }
  const tieResults = settleAll(tieRound, tiePlayers);
  const tieMap = byId(tieResults);
  const topStreets = new Set(tieSearch.top);
  const topPlayers = tiePlayers.filter(player =>
    tieMap.get(player.playerId)!.choice !== undefined && topStreets.has(tieMap.get(player.playerId)!.choice!));
  const lowerPlayer = tiePlayers.find(player => !topPlayers.includes(player));
  assert.ok(lowerPlayer);
  for (const player of topPlayers) {
    assert.equal(tieMap.get(player.playerId)!.won, true);
    assert.ok(tieMap.get(player.playerId)!.delta > 0);
  }
  assert.equal(tieMap.get(lowerPlayer!.playerId)!.won, false);
  assert.ok(tieMap.get(lowerPlayer!.playerId)!.delta < 0);
  assert.equal(tieMap.get(topPlayers[0].playerId)!.delta, tieMap.get(topPlayers[1].playerId)!.delta);
  assert.equal(tieResults.reduce((sum, result) => sum + result.delta, 0), 0);

  // 空街不计；并列全平无转移
  const allTie = findG08AllTie();
  assert.ok(allTie, 'expected a stock rotation allowing a full per-capita tie');
  const allTiePlayers = makePlayers(
    ...Array.from({ length: allTie.total }, (_, index) => [`u${index}`, 2000] as [string, number]),
  );
  const allTieRound = newRound('G08', allTiePlayers, { seed: allTie.seed });
  cursor = 0;
  for (const [street, count] of allTie.counts) {
    for (let i = 0; i < count; i++) allTieRound.submit(allTiePlayers[cursor++].playerId, street, allTieRound.openMs);
  }
  const allTieResults = settleAll(allTieRound, allTiePlayers);
  assert.ok(allTieResults.every(result => result.delta === 0 && result.won), 'all tied streets share victory without transfer');

  // 未选者不算入街人数且算输
  const latePlayers = makePlayers(['a', 2000], ['b', 2000], ['c', 2000], ['late', 2000]);
  const late = newRound('G08', latePlayers, { seed });
  late.submit('a', 'A', late.openMs);
  late.submit('b', 'A', late.openMs);
  late.submit('c', 'B', late.openMs);
  const lateMap = byId(settleAll(late, latePlayers));
  // 有效人数：A=2、B=1（late 未选不计入 A），空街 C 不计
  const perCapLate = { A: stockA / 2, B: stockB };
  if (perCapLate.B > perCapLate.A) {
    assert.equal(lateMap.get('c')!.won, true);
    assert.equal(lateMap.get('late')!.won, false);
    assert.equal(lateMap.get('late')!.choice, undefined);
    assert.ok(lateMap.get('late')!.delta < 0);
    assert.ok(lateMap.get('a')!.delta < 0);
    assert.equal(lateMap.get('c')!.delta, -(lateMap.get('a')!.delta + lateMap.get('b')!.delta + lateMap.get('late')!.delta));
  } else if (perCapLate.A > perCapLate.B) {
    assert.equal(lateMap.get('a')!.won, true);
    assert.equal(lateMap.get('b')!.won, true);
    assert.equal(lateMap.get('c')!.won, false);
    assert.equal(lateMap.get('late')!.won, false);
    assert.equal(lateMap.get('late')!.choice, undefined);
    assert.ok(lateMap.get('late')!.delta < 0);
    assert.ok(lateMap.get('c')!.delta < 0);
    assert.equal(lateMap.get('a')!.delta, -lateMap.get('c')!.delta / 2);
  } else {
    // A/B 人均并列最高且占据全部有效街 -> 并列全平无转移；未选者仍算输
    assert.equal(lateMap.get('late')!.won, false);
    assert.equal(lateMap.get('late')!.delta, 0);
    assert.ok(lateMap.get('a')!.won && lateMap.get('b')!.won && lateMap.get('c')!.won);
  }
});

function findG08TieWithLower(): { seed: number; counts: [string, number][]; total: number; top: [string, string] } | null {
  const probePlayers = makePlayers(['a', 2000], ['b', 2000], ['c', 2000]);
  const streets = ['A', 'B', 'C'] as const;
  for (let seed = 1; seed <= 300; seed++) {
    const probe = newRound('G08', probePlayers, { seed });
    const s = { A: streetStock(probe, 'A'), B: streetStock(probe, 'B'), C: streetStock(probe, 'C') };
    for (let x = 0; x < 3; x++) {
      for (let y = x + 1; y < 3; y++) {
        const z = 3 - x - y;
        const a = streets[x];
        const b = streets[y];
        const c = streets[z];
        for (let ca = 1; ca <= 4; ca++) {
          for (let cb = 1; cb <= 4; cb++) {
            if (s[a] * cb !== s[b] * ca) continue;
            const perCap = s[a] / ca;
            if (s[c] < perCap) {
              return { seed, counts: [[a, ca], [b, cb], [c, 1]], total: ca + cb + 1, top: [a, b] };
            }
          }
        }
      }
    }
  }
  return null;
}

function findG08AllTie(): { seed: number; counts: [string, number][]; total: number } | null {
  const probePlayers = makePlayers(['a', 2000], ['b', 2000], ['c', 2000]);
  const streets = ['A', 'B', 'C'] as const;
  for (let seed = 1; seed <= 400; seed++) {
    const probe = newRound('G08', probePlayers, { seed });
    const s = { A: streetStock(probe, 'A'), B: streetStock(probe, 'B'), C: streetStock(probe, 'C') };
    for (let x = 0; x < 3; x++) {
      for (let y = x + 1; y < 3; y++) {
        const a = streets[x];
        const b = streets[y];
        for (let ca = 1; ca <= 6; ca++) {
          for (let cb = 1; cb <= 6; cb++) {
            if (s[a] * cb !== s[b] * ca) continue;
            return { seed, counts: [[a, ca], [b, cb]], total: ca + cb };
          }
        }
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// G09 猜拳擂台
// ---------------------------------------------------------------------------

test('G09 pairwise net scores: 3-way cycle ties, 3 rock vs 1 scissors wins for rock, light tier rates apply', () => {
  const three = makePlayers(['r', 1000], ['s', 1000], ['p', 1000]);
  const cycle = newRound('G09', three);
  assert.deepEqual(cycle.view('a', 1000).question.choices.map(choice => choice.id), ['rock', 'scissors', 'paper']);
  cycle.submit('r', 'rock', 1000);
  cycle.submit('s', 'scissors', 1000);
  cycle.submit('p', 'paper', 1000);
  const cycleResults = settleAll(cycle, three);
  assert.ok(cycleResults.every(result => result.delta === 0), 'all net scores equal -> no transfer');

  const four = makePlayers(['r1', 2000], ['r2', 2000], ['r3', 2000], ['s1', 2000]);
  const rps = newRound('G09', four);
  for (const id of ['r1', 'r2', 'r3']) rps.submit(id, 'rock', 1000);
  rps.submit('s1', 'scissors', 1000);
  const map = byId(settleAll(rps, four));
  for (const id of ['r1', 'r2', 'r3']) {
    assert.equal(map.get(id)!.won, true);
    assert.equal(map.get(id)!.delta, 10, 'd=30, P=30, 3 winners share 30 -> 10 each');
  }
  assert.equal(map.get('s1')!.won, false);
  assert.equal(map.get('s1')!.delta, -30);

  // 轻档例：2 赢 2 输，d=20/40，P=60，C=260，T=60，每赢家 30
  const lightPlayers = makePlayers(['r1', 5000], ['r2', 5000], ['s1', 1334], ['s2', 2667]);
  const light = newRound('G09', lightPlayers);
  light.submit('r1', 'rock', 1000);
  light.submit('r2', 'rock', 1000);
  light.submit('s1', 'scissors', 1000);
  light.submit('s2', 'scissors', 1000);
  const lightMap = byId(settleAll(light, lightPlayers));
  assert.equal(lightMap.get('s1')!.delta, -20);
  assert.equal(lightMap.get('s2')!.delta, -40);
  assert.equal(lightMap.get('r1')!.delta, 30);
  assert.equal(lightMap.get('r2')!.delta, 30);

  // 超时者不参与配对且算输
  const timeoutPlayers = makePlayers(['r', 1000], ['s', 1000], ['late', 1000]);
  const timeout = newRound('G09', timeoutPlayers);
  timeout.submit('r', 'rock', 1000);
  timeout.submit('s', 'scissors', 1000);
  const timeoutMap = byId(settleAll(timeout, timeoutPlayers));
  assert.equal(timeoutMap.get('r')!.won, true);
  assert.equal(timeoutMap.get('r')!.delta, 30);
  assert.equal(timeoutMap.get('s')!.delta, -15);
  assert.equal(timeoutMap.get('late')!.delta, -15);
  assert.equal(timeoutMap.get('late')!.won, false);
});

// ---------------------------------------------------------------------------
// G11 黑洞拍卖
// ---------------------------------------------------------------------------

test('G11 unique smallest chosen number wins, with documented examples and no-unique cases', () => {
  const make = () => newRound('G11', makePlayers(['a', 2000], ['b', 2000], ['c', 2000]));
  assert.deepEqual(make().view('a', 1000).question.choices.map(choice => choice.id), ['1', '2', '3', '4', '5']);

  // 1/1/2 -> 2 唯一最小，选 2 者胜
  const one = make();
  one.submit('a', '1', 1000);
  one.submit('b', '1', 1000);
  one.submit('c', '2', 1000);
  const oneMap = byId(settleAll(one, makePlayers(['a', 2000], ['b', 2000], ['c', 2000])));
  assert.equal(oneMap.get('c')!.won, true);
  assert.equal(oneMap.get('c')!.delta, 120);
  assert.equal(oneMap.get('a')!.delta, -60);
  assert.equal(oneMap.get('b')!.delta, -60);

  // 1/2/3 -> 选 1 者胜
  const two = make();
  two.submit('a', '1', 1000);
  two.submit('b', '2', 1000);
  two.submit('c', '3', 1000);
  const twoPlayers = makePlayers(['a', 2000], ['b', 2000], ['c', 2000]);
  const twoMap = byId(settleAll(two, twoPlayers));
  assert.equal(twoMap.get('a')!.won, true);
  assert.equal(twoMap.get('a')!.delta, 120);
  assert.equal(twoMap.get('b')!.delta, -60);
  assert.equal(twoMap.get('c')!.delta, -60);

  // 全 1 或 1/1/2/2 无唯一最低 -> 不转分
  const allOne = make();
  for (const id of ['a', 'b', 'c']) allOne.submit(id, '1', 1000);
  assert.ok(settleAll(allOne, makePlayers(['a', 2000], ['b', 2000], ['c', 2000]))
    .every(result => result.delta === 0 && !result.won));

  const fourPlayers = makePlayers(['a', 2000], ['b', 2000], ['c', 2000], ['d', 2000]);
  const pair = newRound('G11', fourPlayers);
  pair.submit('a', '1', 1000);
  pair.submit('b', '1', 1000);
  pair.submit('c', '2', 1000);
  pair.submit('d', '2', 1000);
  assert.ok(settleAll(pair, fourPlayers).every(result => result.delta === 0 && !result.won));

  // 超时者算输且承担扣分
  const timeoutPlayers = makePlayers(['a', 2000], ['b', 2000], ['late', 2000]);
  const timeout = newRound('G11', timeoutPlayers);
  timeout.submit('a', '1', 1000);
  timeout.submit('b', '2', 1000);
  const timeoutMap = byId(settleAll(timeout, timeoutPlayers));
  assert.equal(timeoutMap.get('a')!.won, true);
  assert.equal(timeoutMap.get('a')!.delta, 120);
  assert.equal(timeoutMap.get('b')!.delta, -60);
  assert.equal(timeoutMap.get('late')!.delta, -60);
  assert.equal(timeoutMap.get('late')!.won, false);
});

// ---------------------------------------------------------------------------
// G12 逃离塌方
// ---------------------------------------------------------------------------

test('G12 uses 0→1,2,3→4,5,6 road graph with a unique reachable exit A/B/C and hides the answer until reveal', () => {
  const players = makePlayers(['a', 4000], ['b', 4000]);

  const checkRoads = (q: { roads?: { from: number; to: number; blocked: boolean }[] }, answer: string) => {
    assert.ok(q.roads && q.roads.length > 0);
    const nodes = new Set<number>();
    const adj = new Map<number, number[]>();
    for (const road of q.roads) {
      assert.ok(Number.isInteger(road.from) && Number.isInteger(road.to));
      assert.ok(road.from >= 0 && road.from <= 6 && road.to >= 0 && road.to <= 6);
      assert.equal(typeof road.blocked, 'boolean');
      nodes.add(road.from);
      nodes.add(road.to);
      if (!road.blocked) {
        adj.set(road.from, [...(adj.get(road.from) ?? []), road.to]);
        adj.set(road.to, [...(adj.get(road.to) ?? []), road.from]);
      }
    }
    for (let node = 0; node <= 6; node++) assert.ok(nodes.has(node), `missing node ${node}`);
    assert.ok(q.roads.some(road => road.blocked), 'should show at least one blocked road');
    const seen = new Set<number>([0]);
    const stack = [0];
    while (stack.length) {
      const node = stack.pop()!;
      if (node >= 4) continue; // 出口为终点，不穿过出口继续通行
      for (const next of adj.get(node) ?? []) {
        if (!seen.has(next)) {
          seen.add(next);
          stack.push(next);
        }
      }
    }
    const reachableExits = [4, 5, 6].filter(exit => seen.has(exit));
    assert.equal(reachableExits.length, 1, 'exactly one exit reachable');
    const expectedAnswer = String.fromCharCode('A'.charCodeAt(0) + (reachableExits[0] - 4));
    assert.equal(answer, expectedAnswer);
  };

  for (let seed = 1; seed <= 30; seed++) {
    const probe = newRound('G12', players, { seed });
    const openView = probe.view('', probe.openMs);
    assert.deepEqual(openView.question.choices.map(choice => choice.id), ['A', 'B', 'C']);
    assert.equal('answer' in openView, false);
    settleAll(probe, players);
    const reveal = probe.view('', probe.deadlineMs);
    assert.ok(reveal.answer);
    checkRoads(reveal.question, reveal.answer);
  }

  // 退化随机源也必须生成合法唯一出口
  for (const constant of [0, 0.5, 0.999]) {
    const probe = newRound('G12', players, { random: () => constant });
    settleAll(probe, players);
    const reveal = probe.view('', probe.deadlineMs);
    checkRoads(reveal.question, reveal.answer!);
  }

  const seed = 53;
  const answer = probeAnswer('G12', players, seed);
  const wrong = ['A', 'B', 'C'].find(id => id !== answer)!;
  const round = newRound('G12', players, { seed });
  assert.equal(round.submit('a', answer, round.openMs - 1), false);
  assert.equal(round.submit('a', answer, round.openMs), true);
  assert.equal(round.submit('b', wrong, round.deadlineMs - 1), true);
  const map = byId(settleAll(round, players));
  assert.equal(map.get('a')!.won, true);
  assert.equal(map.get('a')!.delta, 100);
  assert.equal(map.get('b')!.delta, -100);
  assert.equal(round.view('', round.deadlineMs).answer, answer);
});

// ---------------------------------------------------------------------------
// 体型公式
// ---------------------------------------------------------------------------

test('partyRadius uses standard/light denominators, clamps, and leaves zero transfer unchanged', () => {
  // 零转分不变
  assert.equal(partyRadius('G02', 2.345, 0), 2.345);
  // 标准档：赢家上限 260，+3%；输家上限 100，-2%
  assert.equal(partyRadius('G02', 2, 130), 2 * (1 + 0.03 * 0.5));
  assert.equal(partyRadius('G02', 2, 260), 2 * 1.03);
  assert.equal(partyRadius('G02', 2, 999), 2 * 1.03);
  assert.equal(partyRadius('G02', 2, -50), 2 * (1 - 0.02 * 0.5));
  assert.equal(partyRadius('G02', 2, -100), 2 * 0.98);
  assert.equal(partyRadius('G02', 2, -999), 2 * 0.98);
  // 上下限（上限与共享 MAX_RADIUS 保持一致）
  assert.equal(partyRadius('G02', 5.4, 260), 5.45);
  assert.equal(partyRadius('G02', MAX_RADIUS - 0.05, 260), MAX_RADIUS);
  assert.equal(partyRadius('G02', 0.93, -100), 0.92);
  // 轻档：G01/G07/G09 上限 130/50
  for (const game of ['G01', 'G07', 'G09'] as GameId[]) {
    assert.equal(partyRadius(game, 2, 65), 2 * (1 + 0.03 * 0.5));
    assert.equal(partyRadius(game, 2, 130), 2 * 1.03);
    assert.equal(partyRadius(game, 2, 500), 2 * 1.03);
    assert.equal(partyRadius(game, 2, -25), 2 * (1 - 0.02 * 0.5));
    assert.equal(partyRadius(game, 2, -50), 2 * 0.98);
    assert.equal(partyRadius(game, 2, -500), 2 * 0.98);
  }
  // 标准档其他玩法
  for (const game of ['G02', 'G03', 'G04', 'G05', 'G06', 'G08', 'G11', 'G12'] as GameId[]) {
    assert.equal(partyRadius(game, 2, 260), 2 * 1.03);
    assert.equal(partyRadius(game, 2, -100), 2 * 0.98);
  }
});

test('G08/G09 有效作答者并列时仍从超时者转分', () => {
  const players = makePlayers(['a', 2000], ['b', 2000], ['late', 2000]);
  for (const id of ['G08', 'G09'] as const) {
    const round = newRound(id, players);
    for (const player of ['a', 'b']) round.submit(player, id === 'G08' ? 'A' : 'rock', round.openMs);
    const results = byId(settleAll(round, players));
    const share = id === 'G08' ? 30 : 15;
    assert.equal(results.get('late')!.delta, -2 * share);
    assert.equal(results.get('a')!.delta, share);
    assert.equal(results.get('b')!.delta, share);
  }
});
