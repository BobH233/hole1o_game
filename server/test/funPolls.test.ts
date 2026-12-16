import test from 'node:test';
import assert from 'node:assert/strict';
import { FUN_QUESTIONS } from '../src/funQuestions';
import { FunPolls } from '../src/funPolls';
import { testMatch } from './helpers';

test('题库为不重复双选，八人房轮流提问，同一时间至多一人收到', () => {
  assert.ok(FUN_QUESTIONS.length >= 36);
  assert.equal(new Set(FUN_QUESTIONS.map(q => q.prompt)).size, FUN_QUESTIONS.length);
  for (const q of FUN_QUESTIONS) {
    assert.ok(q.prompt.trim());
    assert.equal(new Set(q.news).size, 2);
    assert.ok(q.news.every(text => text.trim() && !text.includes('选择了')));
    assert.equal(new Set(q.choices).size, 2);
    assert.ok(q.choices.every(v => v.trim()));
  }
  const [a] = testMatch().seats;
  const seats = Array.from({length: 8}, (_, i) => ({ ...a, playerId: `p${i}` }));
  const polls = new FunPolls(() => 0.5, 'room');
  const asked = new Set<string>();
  const questions = new Set<string>();
  for (let tick = 0; tick < 2400; tick++) {
    polls.step(tick, seats, false);
    const invited = seats.filter(s => polls.view(s.playerId).funPrompt);
    assert.ok(invited.length <= 1);
    if (!invited.length) continue;
    const [owner] = invited;
    const q = polls.view(owner.playerId).funPrompt!;
    if (asked.size < 8) assert.ok(!asked.has(owner.playerId));
    asked.add(owner.playerId);
    assert.ok(!questions.has(q.prompt));
    questions.add(q.prompt);
    assert.ok(polls.submit(owner, tick, q.id, null));
    assert.equal(polls.active, false);
  }
  assert.equal(asked.size, 8);
});

test('问答跳过离线、死亡、AI 和忙碌状态，拒绝迟到、越权及异常答案', () => {
  const [a, b] = testMatch().seats;
  const polls = new FunPolls(() => 0, 'round');
  b.offline = true;
  assert.equal(polls.step(190, [a,b], false), false);
  b.offline = false;
  a.aiControlled = true;
  assert.equal(polls.step(191, [a,b], false), false);
  a.aiControlled = false;
  a.alive = false;
  assert.equal(polls.step(192, [a,b], true), false);
  assert.ok(polls.step(193, [a,b], false));
  const q = polls.view(b.playerId).funPrompt!;
  assert.ok(q);
  assert.equal(polls.submit(a, 194, q.id, 1), false);
  assert.equal(polls.submit(b, 194, 'old-id', 0), false);
  assert.equal(polls.submit(b, 194, q.id, 2 as 1), false);
  assert.equal(polls.submit(b, q.untilTick, q.id, 0), false);
  assert.ok(polls.step(q.untilTick, [a,b], false));
  assert.equal(polls.active, false);
  a.alive = true;
  assert.ok(polls.step(750, [a,b], false));
  const next = polls.view(a.playerId).funPrompt!;
  assert.ok(polls.submit(a, 751, next.id, 1));
  assert.equal(polls.view(b.playerId).funAnswer?.line, FUN_QUESTIONS[1].news[1]);
  assert.equal(polls.view(a.playerId).funAnswer, undefined);
});

test('逐条核验两种选项对应的 84 句播报，私题不提前泄露播报', () => {
  const seats = testMatch().seats;
  const lines = new Set<string>();
  for (const [index, question] of FUN_QUESTIONS.entries()) {
    for (const choice of [0, 1] as const) {
      const draws = [0, 0, (index + 0.5) / FUN_QUESTIONS.length];
      const polls = new FunPolls(() => draws.shift() ?? 0, 'round');
      assert.ok(polls.step(190, seats, false));
      const prompt = polls.view(seats[0].playerId).funPrompt!;
      assert.equal(prompt.prompt, question.prompt);
      assert.ok(!('news' in prompt));
      assert.ok(polls.submit(seats[0], 191, prompt.id, choice));
      const answer = polls.view(seats[1].playerId).funAnswer!;
      assert.equal(answer.line, question.news[choice]);
      assert.equal(answer.untilTick, 271);
      lines.add(answer.line);
    }
  }
  assert.equal(lines.size, 2 * FUN_QUESTIONS.length);
});
