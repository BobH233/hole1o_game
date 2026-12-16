import test from 'node:test';
import assert from 'node:assert/strict';
import { COUNTDOWN_MS, PROTOCOL_VERSION, type PartyMessage } from '../../shared/protocol';
import { PartyDirector } from '../src/party';
import { createHarness, flush, place, testLayout, testMatch, type Harness, type TestClient } from './helpers';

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
