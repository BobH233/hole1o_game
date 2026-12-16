import test from 'node:test';
import assert from 'node:assert/strict';
import { COUNTDOWN_MS, PROTOCOL_VERSION, type PartyMessage } from '../../shared/protocol';
import { GAME_IDS, type PartyAction } from '../../shared/party';
import { PartyDirector } from '../src/party';
import { minPlayers } from '../src/partyGames';
import { mulberry32 } from '../src/layout';
import { advanceDrained, createHarness, flush, place, testLayout, testMatch, type Harness, type TestClient } from './helpers';

async function start(h: Harness) {
  const a = await h.connect(), b = await h.connect();
  a.send({ type: 'createRoom', name: '柚子' });
  await a.waitFor(m => m.type === 'welcome');
  const roomId = a.roomId!;
  b.send({ type: 'joinRoom', code: roomId, name: '山竹' });
  await b.waitFor(m => m.type === 'welcome');
  for (const c of [a,b]) c.send({ type:'ready', roomId, ready:true });
  await a.waitFor(m => m.type === 'roomState' && m.members.length === 2 && m.members.every(s => s.ready));
  a.send({ type:'start', roomId });
  await a.waitFor(m => m.type === 'roomState' && m.phase === 'countdown');
  h.advance(COUNTDOWN_MS);
  for (const c of [a,b]) await c.waitFor(m => m.type === 'full');
  const room = h.server.getRoom(roomId)!;
  const match = room.match!;
  const ai = match.seats.findIndex(s => s.playerId === a.playerId);
  const bi = match.seats.findIndex(s => s.playerId === b.playerId);
  place(match,ai,0,0,{score:2000,r:2,shieldUntil:0});
  place(match,bi,12,12,{score:2000,r:2,shieldUntil:0});
  return {a,b,room,match,ai,bi,roomId, matchId:match.matchId};
}

const lastParty = (c: TestClient) => (c.messages.filter(m => m.type === 'party') as PartyMessage[]).at(-1)!;

test('两端暂停、秘密锁定、重连、统一揭晓、全量恢复与旧输入清理', async () => {
  const h = await createHarness({layoutFactory: seed => testLayout({seed})});
  try {
    const {a,b,room,match,ai,bi,roomId,matchId} = await start(h);
    const director = room.party = new PartyDirector(match, () => 0.76);
    director['markers'] = [{kind:'penalty', id:'pen', x:0, z:0, expiresTick:30}];
    h.advanceFrames(1);
    await a.waitFor(m => m.type === 'party' && !!m.state.offer);
    await flush();
    const offer = lastParty(a).state.offer!;
    assert.deepEqual(offer.targets,[b.playerId]);
    assert.equal(lastParty(b).state.offer,undefined);
    assert.equal(match.penaltyState().effect,undefined);
    const envelope = {type:'partyAction', protocolVersion:PROTOCOL_VERSION, matchId, roomId} as const;
    b.send({...envelope, action:{type:'target',id:offer.id,target:a.playerId}});
    a.send({...envelope, action:{type:'target',id:offer.id,target:a.playerId}});
    await flush();
    assert.equal(match.penaltyState().effect,undefined);
    director['markers'] = [{kind:'game', id:'game', x:0,z:0,expiresTick:30}];
    h.advanceFrames(1);
    await b.waitFor(m => m.type === 'party' && !!m.state.game);
    await flush();
    const game = lastParty(a).state.game!;
    assert.equal(game.game,'G09');
    assert.equal(game.id,lastParty(b).state.game?.id);
    assert.equal(game.answer,undefined);
    assert.equal(game.results,undefined);
    const frozen = match.tick;
    h.advance(game.openMs - h.clock.now() + 50);
    const choose = (client: TestClient,choice: string) => client.send({...envelope,action:{type:'answer',id:game.id,choice}});
    const [first, second] = game.question.choices;
    choose(a,first.id);
    choose(a,second.id);
    choose(b,second.id);
    await flush(4);
    assert.equal(lastParty(a).state.game?.locked,first.id);
    assert.equal(lastParty(b).state.game?.locked,second.id);
    await a.close();
    const replacement = await h.connect();
    replacement.send({type:'reconnect',roomId,matchId,playerId:a.playerId!,reconnectToken:a.token!});
    await flush(4);
    h.advanceFrames(2);
    await replacement.waitFor(m => m.type === 'party' && !!m.state.game);
    assert.equal(lastParty(replacement).state.game?.locked,first.id);
    assert.equal(lastParty(replacement).state.offer?.untilTick,offer.untilTick);
    assert.equal(match.tick,frozen);
    h.advance(game.deadlineMs - h.clock.now() + 50);
    await b.waitFor(m => m.type === 'party' && !!m.state.game?.results);
    const scores = [match.seats[ai].score,match.seats[bi].score];
    assert.equal(scores[0]+scores[1],4000);
    assert.notEqual(scores[0],scores[1]);
    b.send({type:'input',roomId,matchId,seq:42,moveX:1,moveZ:0});
    choose(b,first.id);
    await flush();
    h.advance(game.closeMs - h.clock.now() - 1);
    assert.equal(match.tick,frozen);
    assert.deepEqual([match.seats[ai].score,match.seats[bi].score],scores);
    h.advance(101);
    await flush(4);
    assert.equal(lastParty(replacement).state.game,undefined);
    assert.equal(match.tick,frozen+2);
    assert.equal(match.seats[bi].x,12);
    assert.equal(b.viewMismatches,0);
    replacement.send({...envelope,action:{type:'target',id:offer.id,target:b.playerId}});
    await flush(4);
    assert.equal(match.penaltyState().effect?.target,b.playerId);
    assert.equal(lastParty(replacement).state.offer,undefined);
    assert.equal(lastParty(b).state.effect?.kind,offer.kind);
  } finally { await h.close(); }
});

test('只有两名在线真人才能触发，AI、离线、死亡不会触发，标记到期移除', () => {
  const match = testMatch();
  match.tick = 0;
  const p = new PartyDirector(match, () => 0.5);
  place(match,0,0,0);
  place(match,1,10,10);
  p['markers'] = [{kind:'game',id:'m',x:0,z:0,expiresTick:10}];
  const a = match.seats[0];
  for (const flag of ['offline','aiControlled'] as const) {
    a[flag] = true;
    p.afterStep(0);
    assert.equal(p.paused,false);
    a[flag] = false;
  }
  a.alive = false;
  p.afterStep(0);
  assert.equal(p.paused,false);
  match.tick = 10;
  p.afterStep(500);
  assert.equal(p.view('A',500).markers.length,0);
});

test('金箱追踪在换位期间有玩家掉线时取消，重连后仍不转分且准时结束', () => {
  const match = testMatch();
  match.tick = 0;
  place(match, 0, 0, 0, { score: 2000 });
  place(match, 1, 10, 10, { score: 2000 });
  const director = new PartyDirector(match, () => 0.62);
  director['markers'] = [{ kind: 'game', id: 'g7', x: 0, z: 0, expiresTick: 100 }];
  director.afterStep(100);
  const game = director.view('A', 100).game!;
  assert.equal(game.game, 'G07');
  match.applyDisconnect(1, 1);
  director.advancePause(game.startMs + 1200);
  match.applyReconnect(1, 1);
  director.advancePause(game.openMs);
  director.advancePause(game.deadlineMs);
  assert.equal(director.view('A', game.deadlineMs).game?.cancelled, true);
  assert.deepEqual(match.seats.slice(0, 2).map(s => s.score), [2000, 2000]);
  director.advancePause(game.closeMs);
  assert.equal(director.paused, false);
});

test('趣味问答仅受邀玩家收到，回答一次且只向其他人播报，不暂停、不转分', async () => {
  const h = await createHarness({ layoutFactory: seed => testLayout({ seed }) });
  try {
    const { a: host, b: guest, room, match, roomId, matchId } = await start(h);
    const [a, b] = match.seats[0].playerId === host.playerId ? [host, guest] : [guest, host];
    room.party = new PartyDirector(match, () => 0);
    h.advanceFrames(181);
    await flush(6);
    await a.waitFor(m => m.type === 'party' && !!m.state.funPrompt);
    await flush();
    const q = lastParty(a).state.funPrompt!;
    assert.equal(q.prompt, '原神牛不牛逼！？');
    assert.deepEqual(q.choices, ['牛逼', '不牛逼']);
    assert.equal(lastParty(b).state.funPrompt, undefined);
    assert.equal(room.party.paused, false);
    const before = match.seats.map(s => [s.score, s.r, s.level]);
    const answer = (c: TestClient, choice: 0 | 1) => c.send({
      type: 'partyAction', protocolVersion: PROTOCOL_VERSION, roomId, matchId,
      action: { type: 'poll', id: q.id, choice },
    });
    answer(b, 1);
    await flush();
    assert.equal(lastParty(a).state.funPrompt?.id, q.id);
    answer(a, 0);
    answer(a, 1);
    await b.waitFor(m => m.type === 'party' && !!m.state.funAnswer);
    await flush();
    assert.equal(lastParty(a).state.funAnswer, undefined);
    assert.equal(lastParty(a).state.funPrompt, undefined);
    const news = lastParty(b).state.funAnswer!;
    assert.deepEqual([news.name, news.line], [match.seats[0].name, '觉得原神牛逼！']);
    assert.deepEqual(match.seats.map(s => [s.score, s.r, s.level]), before);
    h.advanceFrames(80);
    await flush();
    assert.equal(lastParty(b).state.funAnswer, undefined);
    assert.equal(match.tick, 260);
  } finally { await h.close(); }
});

test('金箱追踪不会因游戏开始前已离线的第三人而取消', () => {
  const match = testMatch({ ids: ['A', 'B', 'C'] });
  match.tick = 0;
  match.applyDisconnect(2, 0);
  place(match, 0, 0, 0);
  place(match, 1, 10, 10);
  const d = new PartyDirector(match, () => 0.62);
  d['markers'] = [{kind: 'game', id: 'g', x: 0, z: 0, expiresTick: 10}];
  d.afterStep(0);
  const g = d.view('A', 0).game!;
  assert.equal(g.game, 'G07');
  assert.equal(g.players.length, 2);
  d.advancePause(g.openMs);
  d.advancePause(g.deadlineMs);
  assert.equal(d.view('A', g.deadlineMs).game?.results?.length, 2);
});

test('小游戏恢复遇背压时缓发，恢复全量必须带清除弹窗的消息', async () => {
  const h = await createHarness({layoutFactory: seed => testLayout({seed})});
  try {
    const { a, b, room, match } = await start(h);
    const d = room.party = new PartyDirector(match, () => 0.76);
    d['markers'] = [{ kind: 'game', id: 'g', x: 0, z: 0, expiresTick: 10 }];
    h.advanceFrames(1);
    await a.waitFor(m => m.type === 'party' && !!m.state.game);
    const game = lastParty(a).state.game!;
    h.advance(game.closeMs - h.clock.now() - 50);
    const conn = room.humans.find(s => s.playerId === a.playerId)!.conn!;
    let buffered = h.server.config.backpressureSoftBytes + 1;
    Object.defineProperty(conn.ws, 'bufferedAmount', { configurable: true, get: () => buffered });
    h.advance(50);
    await flush();
    assert.equal(conn.needsFull, true);
    assert.equal(conn.needsParty, true);
    assert.equal(lastParty(b).state.game, undefined);
    buffered = 0;
    h.advanceFrames(1);
    await flush();
    assert.equal(a.full?.tick, match.tick);
    assert.equal(lastParty(a).state.game, undefined);
    assert.equal(conn.needsFull, false);
    assert.equal(conn.needsParty, false);
  } finally { await h.close(); }
});


async function advanceUntil(h: Harness, pred: () => boolean, maxFrames = 2400): Promise<void> {
  let left = maxFrames;
  while (left > 0 && !pred()) {
    const n = Math.min(20, left);
    await advanceDrained(h, n, n);
    left -= n;
  }
  assert.ok(pred(), 'condition not reached before frame limit');
}

test('真实 WS 两轮彩骰：分时段独立 ID、不同拾取者、迟到/伪造与重连、作答结算恢复', async () => {
  const h = await createHarness({ layoutFactory: seed => testLayout({ seed }) });
  try {
    const { a, b, room, match, ai, bi, roomId, matchId } = await start(h);
    const director = room.party = new PartyDirector(match, mulberry32(0x51a7c0de));
    const envelope = { type: 'partyAction', protocolVersion: PROTOCOL_VERSION, matchId, roomId } as const;

    const waitGameMarker = async () => {
      await advanceUntil(h, () => !!room.party!.view(a.playerId!, h.clock.now()).markers.find(m => m.kind === 'game'));
      const marker = room.party!.view(a.playerId!, h.clock.now()).markers.find(m => m.kind === 'game')!;
      assert.ok(marker, 'scheduled game marker appears');
      return marker;
    };
    const waitRoundStart = async (markerId: string) => {
      await advanceDrained(h, 1, 1);
      await a.waitFor(m => m.type === 'party' && m.state.game?.id === markerId);
      await flush();
      return lastParty(a).state.game!;
    };
    const playRound = async (client: TestClient, roundId: string) => {
      const nowGame = lastParty(client).state.game!;
      h.advance(Math.max(0, nowGame.openMs - h.clock.now()) + 60);
      await flush(4);
      if (nowGame.game !== 'G01') {
        const openGame = lastParty(client).state.game!;
        const choices = openGame.question.choices;
        assert.ok(choices.length > 0, `${openGame.game} has choices when open`);
        const answer = (c: TestClient, choice: string, extra: Record<string, unknown> = {}) =>
          c.send({ ...envelope, action: { type: 'answer', id: roundId, choice, ...extra } } as never);
        answer(a, choices[0].id);
        answer(b, choices[Math.min(1, choices.length - 1)].id);
        await flush(4);
      }
      h.advance(Math.max(0, nowGame.deadlineMs - h.clock.now()) + 60);
      await a.waitFor(m => m.type === 'party' && m.state.game?.id === roundId && !!m.state.game.results);
      await flush();
      const results = lastParty(a).state.game!.results!;
      assert.equal(results.length, 2);
      return results;
    };

    // 第一轮：A 拾取；拾取前伪造指定玩法不生效。
    const marker1 = await waitGameMarker();
    const fake = { type: 'partyAction', protocolVersion: PROTOCOL_VERSION, matchId, roomId,
      action: { type: 'answer', id: marker1.id, choice: 'G01', game: 'G01', gameId: 'G01' } };
    a.send(fake as never);
    b.send({ ...envelope, action: { type: 'poll', id: marker1.id, choice: 0, game: 'G01' } } as never);
    await flush(4);
    assert.equal(lastParty(a).state.game, undefined);
    assert.equal(room.party.paused, false);
    place(match, ai, marker1.x, marker1.z);
    const round1 = await waitRoundStart(marker1.id);
    const frozen1 = match.tick;
    assert.ok(minPlayers(round1.game) <= 2, 'picker/player count keeps only legal games');
    const results1 = await playRound(a, round1.id);
    assert.equal(lastParty(b).state.game?.id, round1.id);
    assert.deepEqual(results1.map(r => r.playerId).sort(), [a.playerId, b.playerId].sort());
    // 恢复比赛并清空弹窗。
    const closeNow = lastParty(a).state.game!.closeMs;
    h.advance(Math.max(0, closeNow - h.clock.now()) + 60);
    await advanceDrained(h, 4, 4);
    await flush();
    assert.equal(room.party.paused, false);
    assert.ok(match.tick > frozen1);
    assert.equal(director.view(a.playerId!, h.clock.now()).game, undefined);

    // 过期迟到提交：第一轮答案在第一轮结束后与第二轮中都不能锁定或影响第二轮。
    const lateChoice = round1.question.choices[0]?.id ?? 'rock';
    a.send({ ...envelope, action: { type: 'answer', id: round1.id, choice: lateChoice } });
    await flush(4);
    assert.equal(director.view(a.playerId!, h.clock.now()).game, undefined);

    // 第二轮：B 拾取（不同拾取者），同样只由服务端随机抽玩法。
    const marker2 = await waitGameMarker();
    assert.notEqual(marker2.id, marker1.id);
    assert.equal(marker2.id.includes(matchId), true);
    b.send({ ...envelope, action: { type: 'answer', id: marker2.id, choice: 'G01' } } as never);
    await flush(4);
    assert.equal(director.view(b.playerId!, h.clock.now()).game, undefined);
    place(match, bi, marker2.x, marker2.z);
    const round2 = await waitRoundStart(marker2.id);
    const frozen2 = match.tick;
    assert.ok(frozen2 - frozen1 >= 600, 'two triggered rounds keep >=30s game-time gap');
    assert.notEqual(round2.id, round1.id);
    assert.ok(minPlayers(round2.game) <= 2);
    // 第一轮迟到答案不能在第二轮截止前锁定。
    a.send({ ...envelope, action: { type: 'answer', id: round1.id, choice: lateChoice } });
    await flush(4);
    assert.equal(lastParty(a).state.game?.locked, undefined);
    // 第二轮重连：保留同一事件 ID、剩余时间与已锁定选择。
    h.advance(Math.max(0, round2.openMs - h.clock.now()) + 60);
    await flush(4);
    let lockedChoice: string | undefined;
    if (round2.game !== 'G01') {
      const choices = lastParty(a).state.game!.question.choices;
      lockedChoice = choices[0].id;
      a.send({ ...envelope, action: { type: 'answer', id: round2.id, choice: lockedChoice, game: 'G01' } } as never);
      await flush(4);
      assert.equal(lastParty(a).state.game?.locked, lockedChoice);
      assert.equal(lastParty(a).state.game?.game, round2.game, 'forged game field cannot change server choice');
    }
    await a.close();
    const replacement = await h.connect();
    replacement.send({ type: 'reconnect', roomId, matchId, playerId: a.playerId!, reconnectToken: a.token! });
    await flush(4);
    h.advanceFrames(2);
    await replacement.waitFor(m => m.type === 'party' && m.state.game?.id === round2.id);
    assert.equal(lastParty(replacement).state.game?.locked, lockedChoice);
    assert.equal(lastParty(replacement).state.game?.game, round2.game);
    if (round2.game !== 'G01') {
      const choices = lastParty(b).state.game!.question.choices;
      b.send({ ...envelope, action: { type: 'answer', id: round2.id, choice: choices[Math.min(1, choices.length - 1)].id } });
      await flush(4);
    }
    h.advance(Math.max(0, round2.deadlineMs - h.clock.now()) + 60);
    await b.waitFor(m => m.type === 'party' && m.state.game?.id === round2.id && !!m.state.game.results);
    await flush();
    assert.equal(lastParty(b).state.game?.results?.length, 2);
    assert.equal(lastParty(replacement).state.game?.game, round2.game);
    const close2 = lastParty(b).state.game!.closeMs;
    h.advance(Math.max(0, close2 - h.clock.now()) + 60);
    await advanceDrained(h, 4, 4);
    await flush();
    assert.equal(room.party.paused, false);
    assert.ok(match.tick > frozen2);
    assert.equal(director.view(a.playerId!, h.clock.now()).game, undefined);
  } finally { await h.close(); }
});

test('玩法抽取只由服务端按在线人数过滤并随机决定，换拾取者/伪造字段不影响', () => {
  const allowedFor2 = GAME_IDS.filter(id => minPlayers(id) <= 2);
  const seen2 = new Set<string>();
  const seen3 = new Set<string>();
  for (let seed = 1; seed <= 80; seed++) {
    for (const picker of [0, 1]) {
      const match = testMatch({ ids: ['A', 'B'], matchId: `m_pick_${seed}_${picker}` });
      match.tick = 0;
      place(match, 0, 0, 0, { r: 2 });
      place(match, 1, 10, 10, { r: 2 });
      const director = new PartyDirector(match, mulberry32(seed * 2654435761));
      director['markers'] = [{ kind: 'game', id: `manual_${seed}_${picker}`, x: picker === 0 ? 0 : 10, z: picker === 0 ? 0 : 10, expiresTick: 100 }];
      director.afterStep(0);
      const game = director.view('A', 0).game!;
      assert.ok(game, 'manual marker triggers a round');
      assert.equal(allowedFor2.includes(game.game), true, `${game.game} must allow 2 online humans`);
      seen2.add(game.game);
    }
  }
  assert.ok(seen2.size >= 5, 'server random still covers multiple legal games');
  // 同一随机流下换拾取者：两轮游戏选择一致。
  for (let seed = 1; seed <= 80; seed++) {
    const picks: string[] = [];
    for (const picker of [0, 1]) {
      const match = testMatch({ ids: ['A', 'B'], matchId: `m_same_${seed}_${picker}` });
      match.tick = 0;
      place(match, 0, 0, 0, { r: 2 });
      place(match, 1, 10, 10, { r: 2 });
      const director = new PartyDirector(match, mulberry32(seed * 2654435761));
      director['markers'] = [{ kind: 'game', id: `same_${seed}`, x: picker === 0 ? 0 : 10, z: picker === 0 ? 0 : 10, expiresTick: 100 }];
      // 客户端伪造字段不能进入 PartyDirector 的结果。
      const forged = { type: 'answer', id: `same_${seed}`, choice: 'G01', game: 'G01' } as unknown as PartyAction;
      assert.equal(director.act('A', forged, 0), false);
      director.afterStep(0);
      picks.push(director.view('A', 0).game!.game);
    }
    assert.equal(picks[0], picks[1], `seed ${seed}: picker change must not change game`);
  }
  // 3 名在线真人：G03/G04/G08/G11 才进入候选池。
  for (let seed = 1; seed <= 120; seed++) {
    const match = testMatch({ ids: ['A', 'B', 'C'], matchId: `m_three_${seed}` });
    match.tick = 0;
    place(match, 0, 0, 0, { r: 2 });
    place(match, 1, 10, 10, { r: 2 });
    place(match, 2, -10, 10, { r: 2 });
    const director = new PartyDirector(match, mulberry32(seed * 40503));
    director['markers'] = [{ kind: 'game', id: `three_${seed}`, x: 0, z: 0, expiresTick: 100 }];
    director.afterStep(0);
    const game = director.view('A', 0).game!;
    seen3.add(game.game);
  }
  assert.ok(GAME_IDS.every(id => seen3.has(id)), 'all 11 games remain reachable with 3+ humans');
  // 离线/AI 不计入在线人数：2 名在线 + 1 名离线第三人仍不能抽到 3 人玩法。
  const offlineMatch = testMatch({ ids: ['A', 'B', 'C'], matchId: 'm_offline' });
  offlineMatch.tick = 0;
  place(offlineMatch, 0, 0, 0, { r: 2 });
  place(offlineMatch, 1, 10, 10, { r: 2 });
  place(offlineMatch, 2, -10, 10, { r: 2 });
  offlineMatch.applyDisconnect(2, 0);
  const offlineDirector = new PartyDirector(offlineMatch, () => 0.99);
  offlineDirector['markers'] = [{ kind: 'game', id: 'offline', x: 0, z: 0, expiresTick: 100 }];
  offlineDirector.afterStep(0);
  assert.equal(offlineDirector.view('A', 0).game?.players.length, 2);
  assert.ok(allowedFor2.includes(offlineDirector.view('A', 0).game!.game));
});
