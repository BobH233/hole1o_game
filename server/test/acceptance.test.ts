// 验收 A/E/F 项（真实 WebSocket + 手动时钟精确帧推进）；B/C/D 项在 rules.test.ts 中以精确 tick 覆盖。
// 运行：npm run test:acceptance（同时执行 acceptance.test.ts 与 rules.test.ts）。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COUNTDOWN_MS,
  GOLD_CRATE_SCORE,
  LAST_FRAME,
  NET_RULES,
  OPPONENT_EAT_SCORE,
  PLAYER_COLORS,
  TICK_MS,
  type FullSnapshot,
  type RoundLayout,
  type ServerMessage,
} from '../../shared/protocol';
import { mulberry32 } from '../src/layout';
import {
  advanceDrained,
  deterministicBytes,
  flush,
  makeEntity,
  makePickup,
  place,
  testLayout,
  waitUntil,
  type Harness,
  type TestClient,
  createHarness,
} from './helpers';

// ---------------------------------------------------------------------------
// 通用房间辅助
// ---------------------------------------------------------------------------

async function openRoom(h: Harness, players: Array<{ name: string; color?: string }>): Promise<TestClient[]> {
  const host = await h.connect();
  host.send({ type: 'createRoom', name: players[0].name, ...(players[0].color ? { color: players[0].color } : {}) });
  await host.waitFor((m) => m.type === 'welcome');
  const clients = [host];
  for (let i = 1; i < players.length; i++) {
    const c = await h.connect();
    c.send({
      type: 'joinRoom',
      code: host.roomId!,
      name: players[i].name,
      ...(players[i].color ? { color: players[i].color } : {}),
    });
    await c.waitFor((m) => m.type === 'welcome');
    clients.push(c);
  }
  const code = host.roomId!;
  // 每个连接都必须收到属于自己的成员列表状态；不依赖另一连接的广播到达顺序。
  for (const c of clients) {
    await c.waitFor(
      (m) => m.type === 'roomState' && m.roomId === code && m.members.length === players.length,
    );
  }
  await flush();
  return clients;
}

async function readyAll(h: Harness, clients: TestClient[]): Promise<void> {
  for (const c of clients) c.send({ type: 'ready', roomId: c.roomId!, ready: true });
  // 每个连接各自等待“全员已准备”的房间状态，避免用 A 收到的状态推断 B 已收到。
  for (const c of clients) {
    await c.waitFor(
      (m) => m.type === 'roomState' && m.members.length === clients.length && m.members.every((x) => x.ready),
    );
  }
  await flush();
}

/** 从大厅触发开始并推进 3 秒倒计时，等待每个客户端拿到 full（tick=-1）。 */
async function startToFull(h: Harness, host: TestClient, clients: TestClient[]): Promise<void> {
  const p = host.waitForNew((m) => m.type === 'roomState' && m.phase === 'countdown');
  host.send({ type: 'start', roomId: host.roomId! });
  await p;
  h.clock.advance(COUNTDOWN_MS);
  for (const c of clients) await c.waitFor((m) => m.type === 'full');
  await flush();
}

async function sendExpectError(
  client: TestClient,
  msg: Parameters<TestClient['send']>[0],
  code: string,
): Promise<Extract<ServerMessage, { type: 'error' }>> {
  const p = client.waitForNew((m) => m.type === 'error' && m.code === code);
  client.send(msg);
  const m = await p;
  assert.equal(m.type, 'error');
  return m as Extract<ServerMessage, { type: 'error' }>;
}

function seatOf(c: TestClient, match: { seats: Array<{ playerId: string; index: number }> }): number {
  const s = match.seats.find((x) => x.playerId === c.playerId);
  assert.ok(s, 'seat exists for player');
  return s.index;
}

function roomOf(h: Harness, c: TestClient) {
  const room = h.server.getRoom(c.roomId!);
  assert.ok(room);
  return room;
}

function fullStateDigest(full: FullSnapshot) {
  return {
    tick: full.tick,
    holes: full.holes,
    entities: full.entities,
    pickups: full.pickups,
    goldPreview: full.goldPreview,
    goldActive: full.goldActive,
    acks: full.acks,
    lastEventId: full.lastEventId,
    result: full.result,
  };
}

// ---------------------------------------------------------------------------
// A1 房间码与真人容量
// ---------------------------------------------------------------------------

test('A1 房间码与真人容量：错误码不占席；2..8 名真人可入；第 9 名被拒', async () => {
  const h = await createHarness();
  try {
    const host = await h.connect();
    host.send({ type: 'createRoom', name: '甲' });
    await host.waitFor((m) => m.type === 'welcome');
    const code = host.roomId!;
    assert.match(code, /^[A-Z0-9]{6}$/);

    // 错误房间码
    const wrong = await h.connect();
    const wrongCode = code === 'AAAAAA' ? 'BBBBBB' : 'AAAAAA';
    await sendExpectError(wrong, { type: 'joinRoom', code: wrongCode, name: '路人' }, 'ROOM_NOT_FOUND');
    assert.equal(wrong.welcome, null);
    assert.equal(roomOf(h, host).humans.length, 1);

    // 第 2 名用正确码加入
    wrong.send({ type: 'joinRoom', code, name: '乙' });
    await wrong.waitFor((m) => m.type === 'welcome');
    assert.equal(roomOf(h, host).humans.length, 2);

    // 继续加入至 8 名
    const clients: TestClient[] = [host, wrong];
    for (let i = 3; i <= 8; i++) {
      const c = await h.connect();
      const wp = c.waitFor((m) => m.type === 'welcome');
      c.send({ type: 'joinRoom', code, name: `玩家${i}` });
      await wp;
      clients.push(c);
    }
    assert.equal(new Set(clients.map((c) => c.playerId)).size, 8, '8 名真人各自独立 playerId');
    assert.equal(roomOf(h, host).humans.length, 8);
    await host.waitFor((m) => m.type === 'roomState' && m.members.length === 8);
    assert.equal((await host.waitFor((m) => m.type === 'roomState' && m.members.length === 8) as Extract<ServerMessage, { type: 'roomState' }>).totalSeats, 8);

    // 第 9 名被拒
    const ninth = await h.connect();
    await sendExpectError(ninth, { type: 'joinRoom', code, name: '第九人' }, 'ROOM_FULL');
    assert.equal(ninth.welcome, null);
    assert.equal(roomOf(h, host).humans.length, 8);
    await flush();
    assert.equal(ninth.full, null);
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// A2 AI 补位与开局门槛
// ---------------------------------------------------------------------------

test('A2 AI 补位与开局门槛：补足 8 席不超席；至少 2 真人、全员准备且仅房主可开局', async () => {
  const h = await createHarness();
  try {
    const [host, player] = await openRoom(h, [{ name: '房主H' }, { name: '玩家P' }]);
    const code = host.roomId!;

    // 房主开启 AI 补位 → 总席位 8
    host.send({ type: 'setAiFill', roomId: code, enabled: true });
    const filled = await host.waitFor((m) => m.type === 'roomState' && m.aiFill);
    assert.equal(filled.type === 'roomState' && filled.humanCount, 2);
    assert.equal(filled.type === 'roomState' && filled.aiCount, 6);
    assert.equal(filled.type === 'roomState' && filled.totalSeats, 8);
    assert.equal(filled.type === 'roomState' && filled.members.every((m) => !m.ready), true, '更改补位重置准备');

    // 仅 P 准备：P / H 尝试开局都失败
    player.send({ type: 'ready', roomId: code, ready: true });
    await host.waitFor((m) => m.type === 'roomState' && m.members.find((x) => x.playerId === player.playerId)?.ready === true);
    await sendExpectError(player, { type: 'start', roomId: code }, 'NOT_HOST');
    await sendExpectError(host, { type: 'start', roomId: code }, 'NOT_ALL_READY');

    // H 再准备：P 尝试失败，H 成功
    host.send({ type: 'ready', roomId: code, ready: true });
    await host.waitFor((m) => m.type === 'roomState' && m.members.every((x) => x.ready));
    await sendExpectError(player, { type: 'start', roomId: code }, 'NOT_HOST');
    const cp = host.waitForNew((m) => m.type === 'roomState' && m.phase === 'countdown');
    host.send({ type: 'start', roomId: code });
    await cp;
    await flush();
    assert.equal(roomOf(h, host).phase, 'countdown');

    // 单人房即使开启 AI 补位也不能开局
    const solo = await openRoom(h, [{ name: '独行侠' }]);
    const soloHost = solo[0];
    soloHost.send({ type: 'setAiFill', roomId: soloHost.roomId!, enabled: true });
    await soloHost.waitFor((m) => m.type === 'roomState' && m.aiFill && m.totalSeats === 8);
    soloHost.send({ type: 'ready', roomId: soloHost.roomId!, ready: true });
    await soloHost.waitFor((m) => m.type === 'roomState' && m.members[0].ready === true);
    await sendExpectError(soloHost, { type: 'start', roomId: soloHost.roomId! }, 'NEED_PLAYERS');
    assert.equal(roomOf(h, soloHost).phase, 'lobby');
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// A3 倒计时与赛程时基
// ---------------------------------------------------------------------------

test('A3 倒计时 3 秒与 20Hz 有效帧 0..2399 共 2400 帧，120 秒不含倒计时，不存在帧 2400', async () => {
  const h = await createHarness();
  try {
    const [host, player] = await openRoom(h, [{ name: 'H' }, { name: 'P' }]);
    host.send({ type: 'setAiFill', roomId: host.roomId!, enabled: true });
    await host.waitFor((m) => m.type === 'roomState' && m.aiFill);
    await readyAll(h, [host, player]);
    const tStart = h.clock.now();
    const cp = host.waitForNew((m) => m.type === 'roomState' && m.phase === 'countdown');
    host.send({ type: 'start', roomId: host.roomId! });
    const cd = await cp;
    assert.equal(cd.type === 'roomState' && cd.countdownMs, 3000);
    const room = roomOf(h, host);
    assert.equal(room.phase, 'countdown');
    assert.equal(room.match, null);

    // 倒计时 2999ms 仍未开局
    h.clock.advance(COUNTDOWN_MS - 1);
    await flush();
    assert.equal(room.phase, 'countdown');
    assert.equal(host.full, null);

    // 3000ms 倒计时结束：进入 playing，full tick=-1（共 8 席含 AI 补位）
    h.clock.advance(1);
    await host.waitFor((m) => m.type === 'full');
    await flush();
    assert.equal(room.phase, 'playing');
    assert.equal(h.clock.now() - tStart, 3000);
    assert.equal(host.full!.tick, -1);
    assert.equal(host.full!.seats.length, 8);
    assert.equal(host.full!.seats.filter((s) => s.isAI).length, 6);
    assert.equal(player.full!.seats.length, 8);

    // 帧 0 在倒计时结束后第 50ms 处理；之前不推进
    h.clock.advance(49);
    await flush();
    assert.equal(room.match!.tick, -1);
    assert.equal(host.deltas.length, 0);
    h.clock.advance(1);
    await flush();
    assert.equal(room.match!.tick, 0);
    await host.waitFor((m) => m.type === 'delta' && m.tick === 0 && m.baseTick === -1);

    // 推进余下 2399 帧：总共 2400 帧；每帧 50ms；120 秒赛程不含倒计时
    await advanceDrained(h, 2399, 16);
    await host.waitFor((m) => m.type === 'result', 4000);
    await flush();
    assert.equal(h.clock.now() - tStart, COUNTDOWN_MS + 120000);
    assert.equal(room.match!.tick, 2399);
    assert.equal(room.phase, 'ended');
    assert.equal(host.deltas.length, 2400);
    assert.equal(host.deltas[0].tick, 0);
    assert.equal(host.deltas[2399].tick, 2399);
    for (let i = 0; i < 2400; i++) {
      assert.equal(host.deltas[i].tick, i);
      assert.equal(host.deltas[i].baseTick, i - 1);
    }
    assert.ok(!host.deltas.some((d) => d.tick >= 2400), '不存在有效帧 2400');
    assert.equal(host.results.length, 1);
    assert.equal(host.results[0].result.endedAtTick, 2399);
    assert.equal(host.results[0].result.durationFrames, 2400);
    assert.equal(host.viewMismatches, 0);
    assert.equal(host.view!.tick, 2399);

    // 结算后再推进时间也不会出现帧 2400
    h.clock.advance(500);
    await flush();
    assert.equal(room.match!.tick, 2399);
    assert.equal(host.deltas.length, 2400);
    assert.equal(host.results.length, 1);
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// A4 开局锁席
// ---------------------------------------------------------------------------

test('A4 开局锁席：对局开始后第 3 名真人不能加入或占席（倒计时起锁定）', async () => {
  const h = await createHarness();
  try {
    const [host, player] = await openRoom(h, [{ name: 'A' }, { name: 'B' }]);
    await readyAll(h, [host, player]);
    const cp = host.waitForNew((m) => m.type === 'roomState' && m.phase === 'countdown');
    host.send({ type: 'start', roomId: host.roomId! });
    await cp;
    // 倒计时阶段即锁席
    const third = await h.connect();
    await sendExpectError(third, { type: 'joinRoom', code: host.roomId!, name: 'C' }, 'ROOM_STARTED');
    h.clock.advance(COUNTDOWN_MS);
    await host.waitFor((m) => m.type === 'full');
    await flush();
    await advanceDrained(h, 5);
    // 对局进行中仍不能加入
    await sendExpectError(third, { type: 'joinRoom', code: host.roomId!, name: 'C' }, 'ROOM_STARTED');
    const room = roomOf(h, host);
    assert.equal(room.match!.seats.length, 2);
    assert.equal(room.humans.length, 2);
    assert.equal(third.full, null);
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// A5 房主转交
// ---------------------------------------------------------------------------

test('A5 房主转交：大厅/倒计时空出席位并按加入顺序转交；对局中全离线暂空，首位重连者接任', async () => {
  const h = await createHarness();
  try {
    // 1) 大厅：A 断线 → B 接任，A 席位清空
    {
      const [a, b, c] = await openRoom(h, [{ name: 'A' }, { name: 'B' }, { name: 'C' }]);
      assert.equal(a.hostId, a.playerId);
      await a.close();
      await b.waitFor((m) => m.type === 'roomState' && m.hostId === b.playerId && m.members.length === 2);
      await c.waitFor((m) => m.type === 'roomState' && m.hostId === b.playerId && m.members.length === 2);
      assert.equal(c.roomState!.hostId, b.playerId);
      assert.equal(c.hostId, b.playerId);
      await flush();
      const room = roomOf(h, b);
      assert.equal(room.phase, 'lobby');
      assert.equal(room.hostId, b.playerId);
      assert.deepEqual(room.humans.map((x) => x.name), ['B', 'C']);
    }

    // 2) 倒计时：A 断线 → 取消倒计时回大厅，清准备，B 接任，A 空出席位
    {
      const [a, b, c] = await openRoom(h, [{ name: 'A2' }, { name: 'B2' }, { name: 'C2' }]);
      await readyAll(h, [a, b, c]);
      const cp = b.waitForNew((m) => m.type === 'roomState' && m.phase === 'countdown');
      a.send({ type: 'start', roomId: a.roomId! });
      await cp;
      await a.close();
      const back = await b.waitFor(
        (m) => m.type === 'roomState' && m.phase === 'lobby' && m.hostId === b.playerId && m.members.length === 2,
      );
      assert.equal(back.type === 'roomState' && back.members.every((x) => !x.ready), true);
      const room = roomOf(h, b);
      assert.equal(room.phase, 'lobby');
      assert.equal(room.match, null);
      assert.equal(room.humans.length, 2);
      for (const x of room.humans) assert.equal(x.ready, false);
      // 倒计时已取消：再推进 3 秒仍在大厅，无 full
      h.clock.advance(COUNTDOWN_MS);
      await flush();
      assert.equal(room.phase, 'lobby');
      assert.equal(b.full, null);
    }

    // 3) 对局中：A 断线 → B 立即接任，对局不中断；B、C 也断线 → 房主暂空；C 先回接任，A 后回仍是普通成员
    {
      const [a, b, c] = await openRoom(h, [{ name: 'A3' }, { name: 'B3' }, { name: 'C3' }]);
      await readyAll(h, [a, b, c]);
      await startToFull(h, a, [a, b, c]);
      const room = roomOf(h, a);
      const matchId = a.full!.matchId;
      await advanceDrained(h, 5);
      // A 断线
      await a.close();
      await waitUntil(() => room.hostId === b.playerId);
      await waitUntil(() => room.pendingDisconnects.length > 0);
      assert.equal(room.hostId, b.playerId, 'A 断线后 B 立即接任');
      await advanceDrained(h, 2);
      assert.equal(room.phase, 'playing');
      const tickBefore = room.match!.tick;
      // B、C 也断线（A 仍在 15 秒窗口内）
      await b.close();
      await c.close();
      await waitUntil(() => room.hostId === null);
      assert.equal(room.hostId, null, '全员离线房主暂空');
      assert.equal(room.phase, 'playing');
      await advanceDrained(h, 2);
      assert.ok(room.match!.tick > tickBefore, '对局不因离线暂停');
      // C 先重连 → 首位有效重连者接任房主
      const c2 = await h.connect();
      const cp = c2.waitFor((m) => m.type === 'full');
      c2.send({ type: 'reconnect', roomId: c.roomId!, matchId, playerId: c.playerId!, reconnectToken: c.token! });
      await flush(4);
      await advanceDrained(h, 1);
      await cp;
      await flush();
      assert.equal(room.hostId, c.playerId);
      assert.equal(c2.full!.you.hostId, c.playerId);
      assert.equal(c2.full!.you.spectator, false);
      // A 在期限内重连 → 仍是普通成员，不抢回房主
      const a2 = await h.connect();
      const ap = a2.waitFor((m) => m.type === 'full');
      a2.send({ type: 'reconnect', roomId: a.roomId!, matchId, playerId: a.playerId!, reconnectToken: a.token! });
      await flush(4);
      await advanceDrained(h, 1);
      await ap;
      await flush();
      assert.equal(room.hostId, c.playerId);
      assert.equal(a2.full!.you.hostId, c.playerId);
      assert.equal(a2.full!.you.spectator, false);
      assert.equal(room.humans.length, 3);
      assert.equal(room.match!.seats.length, 3);
      assert.ok(room.match!.tick > tickBefore);
    }
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// A6 无全局暂停
// ---------------------------------------------------------------------------

test('A6 无全局暂停：普通玩家/房主无法暂停；真人断线只按该席位 15 秒规则处理', async () => {
  const h = await createHarness();
  try {
    const [a, b] = await openRoom(h, [{ name: '房主' }, { name: '玩家' }]);
    await readyAll(h, [a, b]);
    await startToFull(h, a, [a, b]);
    const room = roomOf(h, a);
    await advanceDrained(h, 3);
    const tick0 = room.match!.tick;
    // 任意客户端发送 pause 均无效
    await sendExpectError(b, { type: 'pause', roomId: a.roomId! } as unknown as Parameters<TestClient['send']>[0], 'BAD_MESSAGE');
    await sendExpectError(a, { type: 'pause', roomId: a.roomId! } as unknown as Parameters<TestClient['send']>[0], 'BAD_MESSAGE');
    await advanceDrained(h, 5);
    assert.equal(room.phase, 'playing');
    assert.equal(room.match!.tick, tick0 + 5, '倒计时与 tick 不冻结');
    // B 断线：A 继续操作不受影响；B 席位原地停留、窗口仍有效
    const seatB = seatOf(b, room.match!);
    const posB = { x: room.match!.seats[seatB].x, z: room.match!.seats[seatB].z };
    await b.close();
    await waitUntil(() => room.pendingDisconnects.length > 0);
    const aSeat = seatOf(a, room.match!);
    const xA0 = room.match!.seats[aSeat].x;
    a.send({ type: 'input', roomId: a.roomId!, matchId: a.full!.matchId, seq: 1, moveX: 1, moveZ: 0 });
    await flush(4);
    await advanceDrained(h, 5);
    assert.equal(room.phase, 'playing');
    assert.equal(room.match!.tick, tick0 + 10);
    assert.ok(room.match!.seats[aSeat].x > xA0, 'A 仍可操作');
    assert.equal(room.match!.seats[seatB].alive, true);
    assert.equal(room.match!.seats[seatB].x, posB.x);
    assert.equal(room.match!.seats[seatB].z, posB.z);
    assert.equal(room.match!.seats[seatB].aiControlled, false, '15 秒内未接管');
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// E1 15 秒内重连与全量快照
// ---------------------------------------------------------------------------

test('E1 15 秒内重连与全量快照：离线原地可被吞；重连取得与服务器一致的全量状态且不被旧状态覆盖', async () => {
  const h = await createHarness();
  try {
    // 场景①：A 离线期间被 B 吞，随后 A 重连
    {
      const [a, b] = await openRoom(h, [{ name: 'A' }, { name: 'B' }]);
      await readyAll(h, [a, b]);
      await startToFull(h, a, [a, b]);
      const room = roomOf(h, a);
      const match = room.match!;
      const matchId = a.full!.matchId;
      const seatA = seatOf(a, match);
      const seatB = seatOf(b, match);
      place(match, seatA, 0, 30, { r: 1.0 });
      place(match, seatB, 0, 40, { r: 1.6 });
      // A 用真实输入移动到固定位置 P 后停止输入
      const input = (seq: number, moveX: number) =>
        a.send({ type: 'input', roomId: a.roomId!, matchId, seq, moveX, moveZ: 0 });
      for (let f = 0; f < 3; f++) {
        input(f + 1, 1);
        await flush(4);
        await advanceDrained(h, 1);
      }
      for (let f = 0; f < 4; f++) {
        input(f + 4, 0);
        await flush(4);
        await advanceDrained(h, 1);
      }
      await flush();
      const P = { x: match.seats[seatA].x, z: match.seats[seatA].z };
      assert.ok(P.x > 0.3, 'A 已移动到 P');
      // A 断线：下一帧 D 判定，离线期间留在 P 不动
      await a.close();
      await waitUntil(() => room.pendingDisconnects.length > 0);
      await advanceDrained(h, 1);
      const D = match.seats[seatA].disconnectFrame!;
      assert.equal(D, match.tick);
      assert.equal(match.seats[seatA].x, P.x);
      assert.equal(match.seats[seatA].z, P.z);
      await advanceDrained(h, 2);
      assert.equal(match.seats[seatA].x, P.x, '离线期间原地停留');
      // B 通过真实输入接近并吞掉 A
      place(match, seatB, P.x + 1.9, P.z, { r: 1.6 });
      const bBefore = match.seats[seatB].score;
      b.send({ type: 'input', roomId: b.roomId!, matchId, seq: 1, moveX: -1, moveZ: 0 });
      await flush(4);
      let eatenTick = -1;
      for (let i = 0; i < 6 && eatenTick < 0; i++) {
        await advanceDrained(h, 1);
        if (!match.seats[seatA].alive) eatenTick = match.tick;
      }
      assert.ok(eatenTick >= 0, 'B 在 A 离线时吞掉 A');
      assert.ok(match.seats[seatB].score >= bBefore + OPPONENT_EAT_SCORE, '吞 A 固定 +260（可能另吃到城市小件）');
      assert.equal(match.seats[seatB].opponentsEaten, 1);
      assert.equal(match.seats[seatA].respawnAt, eatenTick + 60);
      // A 在 15 秒内重连（新连接，凭据恢复原席位）
      const currentRoom = roomOf(h, a);
      const seamTickBefore = match.tick;
      const a2 = await h.connect();
      const fp = a2.waitFor((m) => m.type === 'full');
      a2.send({ type: 'reconnect', roomId: a.roomId!, matchId, playerId: a.playerId!, reconnectToken: a.token! });
      await flush(4);
      await advanceDrained(h, 1);
      const fullMsg = await fp;
      await flush();
      assert.equal(fullMsg.type, 'full');
      const full = fullMsg as FullSnapshot;
      assert.equal(full.roomId, a.roomId);
      assert.equal(full.matchId, matchId);
      assert.equal(full.tick, seamTickBefore + 1, '帧末发送全量，tick 为当前帧');
      assert.equal(full.you.playerId, a.playerId, '恢复同一席位/ID');
      assert.equal(full.you.spectator, false);
      assert.equal(roomOf(h, a).humans.length, 2);
      assert.equal(match.seats.length, 2);
      // 全量快照与服务器同 tick 状态严格一致（含被吞/复活/分数/实体/归属）
      assert.deepEqual(fullStateDigest(full), fullStateDigest(match.buildFull(full.you, currentRoom.acks)));
      const holeA = full.holes.find((x) => x.id === a.playerId)!;
      assert.equal(holeA.alive, false, '显示被吞后的真实状态');
      assert.equal(holeA.respawnAt, eatenTick + 60);
      assert.equal(holeA.score, 0);
      const localA = a2.view!.holes[a2.view!.you.playerId];
      assert.equal(localA.alive, false);
      assert.equal(a2.view!.tick, full.tick);
      // 旧本地状态（离线前存活）不会覆盖新快照：以全量为准，客户端视图后续差量收敛
      await advanceDrained(h, 2);
      assert.equal(a2.viewMismatches, 0);
      assert.equal(a2.view!.tick, match.tick);
      assert.deepEqual(
        a2.view!.holes[a.playerId!].alive,
        match.seats[seatA].alive,
      );
      // 旧输入丢弃：重连帧及之前旧连接输入不影响快照（A 被吞状态保持）
      assert.equal(a2.view!.acks[a.playerId!], 0);
    }

    // 场景②：B 不吞 A，A 在期限内重连，取得全量且位置/方向归零，下一帧可移动
    {
      const [a, b] = await openRoom(h, [{ name: 'A后' }, { name: 'B后' }]);
      await readyAll(h, [a, b]);
      await startToFull(h, a, [a, b]);
      const room = roomOf(h, a);
      const match = room.match!;
      const matchId = a.full!.matchId;
      const seatB = seatOf(b, match);
      place(match, seatB, 36, 30, { r: 1.0 });
      const seatA = seatOf(a, match);
      // 放到固定位置 P 并静止
      place(match, seatA, 1.5, 30, { r: 1.0 });
      await advanceDrained(h, 2);
      const P = { x: match.seats[seatA].x, z: match.seats[seatA].z };
      await a.close();
      await waitUntil(() => room.pendingDisconnects.length > 0);
      await advanceDrained(h, 1);
      const D = match.seats[seatA].disconnectFrame!;
      assert.equal(D, match.tick);
      await advanceDrained(h, 4);
      const tickBefore = match.tick;
      assert.ok(tickBefore <= D + 299);
      const a2 = await h.connect();
      const fp = a2.waitFor((m) => m.type === 'full');
      a2.send({ type: 'reconnect', roomId: a.roomId!, matchId, playerId: a.playerId!, reconnectToken: a.token! });
      await flush(4);
      await advanceDrained(h, 1);
      const full = (await fp) as FullSnapshot;
      await flush();
      assert.equal(full.tick, tickBefore + 1);
      assert.equal(full.you.spectator, false);
      assert.equal(full.you.lastProcessedSeq, 0);
      assert.deepEqual(fullStateDigest(full), fullStateDigest(match.buildFull(full.you, room.acks)));
      const holeA = full.holes.find((x) => x.id === a.playerId)!;
      assert.equal(holeA.alive, true);
      assert.equal(holeA.x, P.x);
      assert.equal(holeA.z, P.z);
      assert.equal(holeA.vx, 0);
      assert.equal(holeA.vz, 0);
      const reconnectTick = full.tick;
      // 下一帧新连接可移动
      a2.send({ type: 'input', roomId: a2.roomId!, matchId, seq: 1, moveX: 1, moveZ: 0 });
      await flush(4);
      await advanceDrained(h, 1);
      assert.equal(match.tick, reconnectTick + 1);
      assert.ok(match.seats[seatA].x > P.x, '下一帧起新连接可移动');
      assert.equal(roomOf(h, a2).acks[a.playerId!], 1);
    }
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// E2 接管时限
// ---------------------------------------------------------------------------

async function setupDisconnectA(h: Harness) {
  const [a, b] = await openRoom(h, [{ name: 'A' }, { name: 'B' }]);
  await readyAll(h, [a, b]);
  await startToFull(h, a, [a, b]);
  const room = roomOf(h, a);
  const match = room.match!;
  const matchId = a.full!.matchId;
  const seatA = seatOf(a, match);
  const seatB = seatOf(b, match);
  place(match, seatA, 0, 20, { r: 1.5, score: 333 });
  place(match, seatB, -36, 20, { r: 1.0 });
  await advanceDrained(h, 3);
  // 断开 A 并让服务端在下一帧判定 D
  await a.close();
  await waitUntil(() => room.pendingDisconnects.length > 0);
  await advanceDrained(h, 1);
  const D = match.seats[seatA].disconnectFrame!;
  assert.equal(D, match.tick);
  return { a, b, room, match, matchId, seatA, seatB, D };
}

test('E2 接管时限：D+299 重连可取回控制权；D+300/D+301 在帧初先 AI 接管，不再交还且保留分数体型', async () => {
  // 使用无实体/无道具的空布局，确保离线静止期间不会被动吃到东西，精确观察接管时保留的分数与体型
  const h = await createHarness({
    layoutFactory: (seed) => testLayout({ seed, entities: [], pickups: [], goldSpawns: [] }),
  });
  try {
    // 轮次 1：在 D+299 帧处理重连 → 取回控制权
    {
      const { a, room, match, matchId, seatA, D } = await setupDisconnectA(h);
      await advanceDrained(h, 299 - 1); // 当前 tick = D+298
      assert.equal(match.tick, D + 298);
      const a2 = await h.connect();
      const fp = a2.waitFor((m) => m.type === 'full');
      a2.send({ type: 'reconnect', roomId: a.roomId!, matchId, playerId: a.playerId!, reconnectToken: a.token! });
      await flush(4);
      await advanceDrained(h, 1); // 处理帧 D+299
      const full = (await fp) as FullSnapshot;
      await flush();
      assert.equal(full.tick, D + 299);
      assert.equal(full.you.spectator, false);
      assert.equal(match.seats[seatA].aiControlled, false);
      assert.equal(room.phase, 'playing');
      // 新连接下一帧可移动
      a2.send({ type: 'input', roomId: a2.roomId!, matchId, seq: 1, moveX: 0, moveZ: 1 });
      await flush(4);
      await advanceDrained(h, 1);
      assert.equal(match.tick, D + 300);
      assert.equal(match.seats[seatA].aiControlled, false, '已取回控制权，不会在 D+300 被接管');
      assert.ok(match.seats[seatA].z > 20, '新连接输入生效');
    }

    // 轮次 2：在 D+300 帧处理重连 → 帧初先 AI 接管，重连只观战
    {
      const { a, room, match, matchId, seatA, D } = await setupDisconnectA(h);
      await advanceDrained(h, 300 - 1); // 当前 tick = D+299
      assert.equal(match.tick, D + 299);
      assert.equal(match.seats[seatA].aiControlled, false);
      const a2 = await h.connect();
      const fp = a2.waitFor((m) => m.type === 'full');
      a2.send({ type: 'reconnect', roomId: a.roomId!, matchId, playerId: a.playerId!, reconnectToken: a.token! });
      await flush(4);
      await advanceDrained(h, 1); // 帧 D+300 开始：先到期接管，再处理重连
      const full = (await fp) as FullSnapshot;
      await flush();
      assert.equal(full.tick, D + 300);
      assert.equal(match.seats[seatA].aiControlled, true, 'D+300 帧开始由 AI 接管');
      assert.equal(full.you.spectator, true, '同帧重连不再交还控制权');
      assert.equal(full.holes.find((x) => x.id === a.playerId)!.aiControlled, true);
      assert.equal(match.seats[seatA].score, 333, '保留原分数');
      assert.equal(match.seats[seatA].r, 1.5, '保留原体型');
      assert.equal(room.phase, 'playing');
      const posBefore = { x: match.seats[seatA].x, z: match.seats[seatA].z };
      const vxBefore = match.seats[seatA].vx;
      // 观战连接发送输入不改变控制权与 AI 行为
      a2.send({ type: 'input', roomId: a2.roomId!, matchId, seq: 1, moveX: -1, moveZ: 0 });
      await flush(4);
      await advanceDrained(h, 5);
      assert.equal(match.seats[seatA].aiControlled, true, '本局不再交还控制权');
      assert.equal(match.seats[seatA].lastInputFrame, null, '观战输入不被采纳');
      assert.equal(roomOf(h, a2).acks[a.playerId!], 0);
      // AI 接管后自己行动（位置/速度由 AI 决定，不是玩家的 -x 输入）
      assert.ok(
        match.seats[seatA].x !== posBefore.x || match.seats[seatA].vx !== vxBefore || match.seats[seatA].z !== posBefore.z,
        'AI 已实际接管行动',
      );
    }

    // 轮次 3：D+301 帧处理重连 → 已在 D+300 接管，只观战
    {
      const { a, match, matchId, seatA, D } = await setupDisconnectA(h);
      await advanceDrained(h, 300); // 处理到 D+300：AI 接管
      assert.equal(match.tick, D + 300);
      assert.equal(match.seats[seatA].aiControlled, true);
      const a2 = await h.connect();
      const fp = a2.waitFor((m) => m.type === 'full');
      a2.send({ type: 'reconnect', roomId: a.roomId!, matchId, playerId: a.playerId!, reconnectToken: a.token! });
      await flush(4);
      await advanceDrained(h, 1); // 帧 D+301
      const full = (await fp) as FullSnapshot;
      await flush();
      assert.equal(full.tick, D + 301);
      assert.equal(full.you.spectator, true);
      assert.equal(match.seats[seatA].aiControlled, true);
      assert.equal(match.seats[seatA].score, 333);
      assert.equal(match.seats[seatA].r, 1.5);
      a2.send({ type: 'input', roomId: a2.roomId!, matchId, seq: 1, moveX: 1, moveZ: 0 });
      await flush(4);
      await advanceDrained(h, 3);
      assert.equal(match.seats[seatA].lastInputFrame, null);
      assert.equal(match.seats[seatA].aiControlled, true);
    }
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// E3 重连帧与旧局消息
// ---------------------------------------------------------------------------

test('E3 重连帧旧输入无效、下一帧新连接移动；M2 局 ID/种子更新，M1 输入/事件/重连不污染 M2，旧结算幂等', async () => {
  const h = await createHarness();
  try {
    const [a, b] = await openRoom(h, [{ name: 'A' }, { name: 'B' }]);
    await readyAll(h, [a, b]);
    await startToFull(h, a, [a, b]);
    const room = roomOf(h, a);
    const match1 = room.match!;
    const m1 = a.full!.matchId;
    const seed1 = match1.seed;
    const seatA = seatOf(a, match1);
    place(match1, seatA, 0, 30, { r: 1.0 });
    place(match1, seatOf(b, match1), 36, 30, { r: 1.0 });
    await advanceDrained(h, 5);
    const P = { x: match1.seats[seatA].x, z: match1.seats[seatA].z };
    const R = match1.tick + 1;

    // 在重连帧：旧连接的移动输入与新连接重连请求同时到达
    const aNew = await h.connect();
    const fp = aNew.waitFor((m) => m.type === 'full');
    a.send({ type: 'input', roomId: a.roomId!, matchId: m1, seq: 10, moveX: 1, moveZ: 0 }); // 旧连接输入
    aNew.send({ type: 'reconnect', roomId: a.roomId!, matchId: m1, playerId: a.playerId!, reconnectToken: a.token! });
    await flush(5);
    await advanceDrained(h, 1);
    const full = (await fp) as FullSnapshot;
    await flush();
    assert.equal(full.tick, R);
    assert.equal(full.you.lastProcessedSeq, 0, '重连帧旧输入无效');
    assert.equal(match1.seats[seatA].x, P.x, '重连帧方向归零');
    assert.equal(match1.seats[seatA].z, P.z);
    assert.equal(match1.seats[seatA].vx, 0);
    assert.equal(match1.seats[seatA].vz, 0);
    assert.equal(room.acks[a.playerId!], 0);
    // 旧连接被替换关闭
    await a.waitClose(2000);
    assert.equal(a.closed, true);
    // 下一帧用新连接移动
    aNew.send({ type: 'input', roomId: aNew.roomId!, matchId: m1, seq: 1, moveX: 1, moveZ: 0 });
    await flush(4);
    await advanceDrained(h, 1);
    assert.equal(match1.tick, R + 1);
    assert.ok(match1.seats[seatA].x > P.x, '新连接从下一帧起可移动');
    assert.equal(aNew.view!.acks[a.playerId!], 1);
    await flush();

    // 推进 M1 到结束
    await advanceDrained(h, LAST_FRAME - match1.tick, 16);
    await aNew.waitFor((m) => m.type === 'result' && m.matchId === m1, 4000);
    await b.waitFor((m) => m.type === 'result' && m.matchId === m1, 4000);
    await flush();
    const result1 = aNew.results[0].result;
    assert.equal(result1.matchId, m1);
    assert.ok(Object.isFrozen(room.lastResult), '服务端冻结结算对象');
    assert.equal(room.lastResult, room.match!.result);

    // 再来一局：回原房大厅；M2 新对局 ID/种子
    const lobbyP = aNew.waitFor((m) => m.type === 'roomState' && m.phase === 'lobby' && m.members.length === 2);
    aNew.send({ type: 'rematch', roomId: a.roomId!, matchId: m1 });
    await lobbyP;
    await flush();
    assert.equal(room.code, a.roomId);
    // 幂等：重复旧 rematch 再次发送不破坏大厅
    aNew.send({ type: 'rematch', roomId: a.roomId!, matchId: m1 });
    await aNew.waitFor((m) => m.type === 'roomState' && m.phase === 'lobby');
    await readyAll(h, [aNew, b]);
    const fp2 = aNew.waitFor((m) => m.type === 'full' && m.matchId !== m1);
    const bp2 = b.waitFor((m) => m.type === 'full' && m.matchId !== m1);
    aNew.send({ type: 'start', roomId: a.roomId! });
    await aNew.waitFor((m) => m.type === 'roomState' && m.phase === 'countdown');
    h.clock.advance(COUNTDOWN_MS);
    const full2 = (await fp2) as FullSnapshot;
    await bp2;
    await flush();
    const m2 = full2.matchId;
    assert.notEqual(m2, m1, '下一局更换对局 ID');
    assert.notEqual(match1.seed, room.match!.seed, '下一局更换地图种子');
    assert.equal(room.match!.tick, -1);
    assert.equal(full2.you.lastProcessedSeq, 0);
    assert.equal(full2.lastEventId, 0, '事件清空/编号重置');
    assert.ok(full2.holes.every((x) => x.score === 0 && x.alive && x.respawnAt === 0 && x.shieldUntil === 0), '积分/状态清空');
    assert.ok(full2.holes.every((x) => x.magnetUntil === 0 && x.boostUntil === 0 && x.doubleUntil === 0 && x.combo === 0));
    assert.ok(full2.entities.every((e) => e.id.startsWith('gold_') || e.id.startsWith('rebuild_') ? !e.active : e.active), '实体恢复初始（金箱与地块重建定义初始 inactive）');
    assert.ok(full2.pickups.every((p) => p.active));
    assert.notEqual(JSON.stringify(full2.layout.entities), JSON.stringify(a.full!.layout.entities), '下一局地图几何随种子变化');
    assert.notEqual(full2.layout.mapSeed, a.full!.layout.mapSeed, 'mapSeed 更新');
    assert.equal(typeof full2.layout.mapVersion, 'number');
    assert.equal(Object.keys(full2.layout.blockThemes ?? {}).length, 16);

    // 进入 M2 后延迟投递 M1 的输入与事件/请求
    await advanceDrained(h, 3);
    const tickM2 = room.match!.tick;
    const seatA2 = seatOf(aNew, room.match!);
    place(room.match!, seatA2, 0, 30, { r: 1.0 });
    place(room.match!, seatOf(b, room.match!), 40, 30, { r: 1.0 });
    await advanceDrained(h, 1);
    const before = fullStateDigest(room.match!.buildFull({ ...full2.you, lastProcessedSeq: 0 }, room.acks));
    // M1 输入到当前已绑定 M2 的新连接
    aNew.send({ type: 'input', roomId: a.roomId!, matchId: m1, seq: 77, moveX: 1, moveZ: 0 });
    // 旧局 leave 也不得把玩家从 M2 移出
    aNew.send({ type: 'leave', roomId: a.roomId!, matchId: m1 });
    await sendExpectError(aNew, { type: 'leave', roomId: a.roomId!, matchId: m1 }, 'STALE_MATCH');
    // M1 输入/重连/rematch/getResult 到未绑定连接或当前连接
    const stranger = await h.connect();
    stranger.send({ type: 'input', roomId: a.roomId!, matchId: m1, seq: 78, moveX: 1, moveZ: 0 });
    const staleErr = stranger.waitForNew((m) => m.type === 'error' && m.code === 'STALE_MATCH');
    stranger.send({ type: 'reconnect', roomId: a.roomId!, matchId: m1, playerId: a.playerId!, reconnectToken: a.token! });
    await staleErr;
    await sendExpectError(stranger, { type: 'rematch', roomId: a.roomId!, matchId: m1 }, 'NOT_IN_ROOM');
    // 旧局终态恢复幂等：M1 结算仍可按 matchId 取回同一份冻结结果
    const gp = aNew.waitForNew((m) => m.type === 'result' && m.matchId === m1);
    aNew.send({ type: 'getResult', roomId: a.roomId!, matchId: m1 });
    const oldRes = await gp;
    assert.equal(oldRes.type, 'result');
    assert.equal(JSON.stringify((oldRes as { result: unknown }).result), JSON.stringify(result1));
    await flush(5);
    await advanceDrained(h, 1);
    // M1 输入无效：A 位置/分数/归属/存活不变（空闲无输入无移动）；acks 不出现 77
    assert.equal(room.match!.tick, tickM2 + 2);
    const afterView = aNew.view!;
    assert.equal(afterView.acks[a.playerId!], 0, 'M1 输入未写入 M2 acks');
    assert.equal(room.match!.seats[seatA2].x, 0);
    assert.equal(room.match!.seats[seatA2].score, 0);
    assert.equal(room.match!.seats[seatA2].alive, true);
    assert.ok(afterView.lastEventId >= 0);
    // M2 自己的事件编号从 1 开始，不混入 M1 事件
    await advanceDrained(h, 2);
    const m2Events = aNew.deltas.filter((d) => d.matchId === m2).flatMap((d) => d.events);
    assert.ok(m2Events.every((e) => e.tick < 20));
    assert.equal(afterView.matchId, m2);
    // 新连接（stranger）没有因旧局 reconnect 获得全量
    assert.equal(stranger.full, null);
    assert.deepEqual(
      room.match!.buildFull({ ...full2.you, lastProcessedSeq: 0 }, room.acks).holes.map((h) => [h.id, h.alive, h.score]),
      before.holes.map((h) => [h.id, h.alive, h.score]),
    );
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// E4 不同房间互不干扰
// ---------------------------------------------------------------------------

test('E4 不同房间互不干扰：R1 的房主离开、超时接管、争抢、金箱与结束不影响 R2 的房主/席位/分数/控制/实体/进程', async () => {
  const h = await createHarness();
  try {
    const [a1, b1] = await openRoom(h, [{ name: 'R1甲' }, { name: 'R1乙' }]);
    await readyAll(h, [a1, b1]);
    await startToFull(h, a1, [a1, b1]);
    const room1 = roomOf(h, a1);
    const m1 = a1.full!.matchId;
    const seed1 = room1.match!.seed;
    assert.notEqual(a1.roomId, null);
    await advanceDrained(h, 10);

    // R1：房主 A1 断线 → B1 接任；推进 300 帧让 A1 超时被 AI 接管
    await a1.close();
    await waitUntil(() => room1.hostId === b1.playerId && room1.pendingDisconnects.length > 0);
    await advanceDrained(h, 301);
    const seatA1 = room1.match!.seats.find((s) => s.playerId === a1.playerId)!;
    assert.equal(seatA1.aiControlled, true, 'R1 真人断线超时被 AI 接管');
    assert.equal(room1.hostId, b1.playerId);
    assert.equal(room1.phase, 'playing');

    // 在 R1 制造一次真实的城市物品争抢（B1 吃附近建筑）
    const target = room1.match!.layout.entities.find((e) => e.kind === 'house')!;
    place(room1.match!, seatOf(b1, room1.match!), target.x, target.z, { r: 3.0 });
    const r1Picks = [];
    for (let i = 0; i < 3; i++) {
      await advanceDrained(h, 1);
      r1Picks.push(...b1.deltas.slice(-1).flatMap((d) => d.events).filter((e) => e.type === 'eat' && e.holeId === b1.playerId));
    }
    assert.ok(r1Picks.length > 0, 'R1 内有建筑/物品归属事件');

    // 此时创建第二个房间 R2 并开局（与 R1 并行）
    const [a2, b2] = await openRoom(h, [{ name: 'R2丙' }, { name: 'R2丁' }]);
    await readyAll(h, [a2, b2]);
    await startToFull(h, a2, [a2, b2]);
    const room2 = roomOf(h, a2);
    const m2 = a2.full!.matchId;
    assert.notEqual(a2.roomId, a1.roomId);
    assert.notEqual(m1, m2, '两局对局 ID 不同');
    assert.notEqual(room2.match!.seed, seed1);
    await advanceDrained(h, 5);

    // R1 推进到 1800：金箱预告/出现，B1 拿一个金箱；同时 R2 仍在 1700 之前
    const gold = room1.match!.layout.goldSpawns[0];
    const seatB1 = seatOf(b1, room1.match!);
    await advanceDrained(h, 1700 - room1.match!.tick - 1);
    await flush();
    await waitUntil(() => room1.match!.tick === 1699);
    // 1700 预告
    place(room1.match!, seatB1, gold.x, gold.z, { r: 3.0 });
    await advanceDrained(h, 1);
    assert.equal(room1.match!.tick, 1700);
    assert.equal(room1.match!.goldPreview?.length, 3);
    assert.equal(room1.match!.goldActive, false);
    await advanceDrained(h, 100); // 帧 1800：金箱落地并立即被 B1 取得
    assert.equal(room1.match!.tick, 1800);
    assert.equal(room1.match!.goldActive, true);
    assert.ok(room1.match!.seats[seatB1].goldCrates >= 1, 'R1 金箱归属 B1');
    const r2TickAtR1Gold = room2.match!.tick;
    assert.ok(r2TickAtR1Gold < 1700, `R2 尚未到金箱预告帧，实际 tick ${r2TickAtR1Gold}`);
    assert.equal(room2.match!.goldActive, false);
    assert.equal(room2.match!.goldPreview, null);

    // 记录 R2 在 R1 结束前的权威状态与双端原始消息计数
    const room2Before = room2;
    const host2Before = room2.hostId;
    const seats2Before = room2.match!.getSeatInfos().map((s) => [s.playerId, s.name, s.seat, s.isAI]);
    const state2Before = fullStateDigest(room2.match!.buildFull({ ...a2.full!.you, lastProcessedSeq: 0 }, room2.acks));
    const r2TickBefore = room2.match!.tick;
    assert.equal(a2.results.length, 0, 'R2 在 M1 结束前未收到结算');
    assert.equal(b2.results.length, 0, 'R2 在 M1 结束前未收到结算');

    // R1 推进到结束（R2 仍在比赛中）
    await advanceDrained(h, LAST_FRAME - room1.match!.tick, 16);
    await b1.waitFor((m) => m.type === 'result' && m.matchId === m1, 4000);
    await flush();
    const result1 = b1.results.find((r) => r.matchId === m1)!.result;
    assert.equal(room1.phase, 'ended');
    assert.equal(result1.matchId, m1);
    assert.equal(room2.phase, 'playing', 'M1 结束不影响 M2 继续');
    assert.equal(room2.hostId, host2Before);
    assert.deepEqual(room2.match!.getSeatInfos().map((s) => [s.playerId, s.name, s.seat, s.isAI]), seats2Before);
    assert.equal(room2.match!.tick, r2TickBefore + (LAST_FRAME - 1800));
    assert.ok(room2.match!.result === null);
    const state2AfterEnd = fullStateDigest(room2.match!.buildFull({ ...a2.full!.you, lastProcessedSeq: 0 }, room2.acks));
    const r2A2RawBeforeReplay = a2.messages.length;
    const r2B2RawBeforeReplay = b2.messages.length;
    const r2A2LastEventIdBeforeReplay = a2.deltas.length > 0 ? a2.deltas[a2.deltas.length - 1].lastEventId : 0;
    const r2B2LastEventIdBeforeReplay = b2.deltas.length > 0 ? b2.deltas[b2.deltas.length - 1].lastEventId : 0;
    assert.equal(a2.results.length, 0, 'R2 在重放前未收到结算');
    assert.equal(b2.results.length, 0, 'R2 在重放前未收到结算');

    // 把 R1 的局 ID / tick / 输入 / 重连 / rematch / 结算消息重放到 R2
    a2.send({ type: 'input', roomId: room2.code, matchId: m1, seq: 5, moveX: 1, moveZ: 0 });
    b2.send({ type: 'input', roomId: room1.code, matchId: m1, seq: 6, moveX: 1, moveZ: 0 });
    const stranger = await h.connect();
    const badTok = stranger.waitForNew((m) => m.type === 'error' && m.code === 'INVALID_TOKEN');
    stranger.send({
      type: 'reconnect',
      roomId: room2.code,
      matchId: m2,
      playerId: a1.playerId!,
      reconnectToken: a1.token!,
    });
    await badTok;
    await sendExpectError(a2, { type: 'rematch', roomId: room2.code, matchId: m1 }, 'STALE_MATCH');
    await sendExpectError(a2, { type: 'reconnect', roomId: room2.code, matchId: m1, playerId: a2.playerId!, reconnectToken: a2.token! }, 'STALE_MATCH');
    await flush(5);
    // 未推进时钟：R2 权威状态完全不变
    assert.equal(JSON.stringify(state2AfterEnd), JSON.stringify(fullStateDigest(room2.match!.buildFull({ ...a2.full!.you, lastProcessedSeq: 0 }, room2.acks))));
    assert.equal(room2.hostId, host2Before);
    assert.equal(room2.phase, 'playing');
    // R2 正常推进一帧：没有采纳 R1 输入，也没有被 R1 结算/事件污染
    await advanceDrained(h, 1);
    await flush();
    const r2TickAfter = r2TickBefore + (LAST_FRAME - 1800) + 1;
    assert.equal(room2.match!.tick, r2TickAfter);
    assert.equal(room2.acks[a2.playerId!], 0);
    assert.equal(room2.acks[b2.playerId!], 0);
    assert.equal(a2.viewMismatches, 0);
    assert.equal(b2.viewMismatches, 0);

    // 直接检查 R2 双端在重放窗口内收到的【未经筛选的原始消息】：
    // 每条都必须是本房间本局的正常差量/预期错误；不得出现 R1 的 roomId/matchId、R1 事件或提前结算。
    const expectedR2Room = room2.code;
    for (const [label, client, rawBefore, lastEventIdBefore] of [
      ['A2', a2, r2A2RawBeforeReplay, r2A2LastEventIdBeforeReplay],
      ['B2', b2, r2B2RawBeforeReplay, r2B2LastEventIdBeforeReplay],
    ] as Array<[string, TestClient, number, number]>) {
      const freshRaw = client.messages.slice(rawBefore);
      const freshDeltas = freshRaw.filter((m) => m.type === 'delta');
      assert.equal(freshDeltas.length, 1, `${label} 在重放窗口内只应收到 R2 正常推进的 1 条差量`);
      let cursorEventId = lastEventIdBefore;
      for (const raw of freshRaw) {
        if (raw.type === 'delta') {
          assert.equal(raw.roomId, expectedR2Room, `${label} 原始差量 roomId`);
          assert.equal(raw.matchId, m2, `${label} 原始差量 matchId`);
          assert.notEqual(raw.matchId, m1);
          assert.equal(raw.phase, 'playing');
          assert.equal(raw.tick, r2TickAfter);
          assert.equal(raw.baseTick, r2TickAfter - 1);
          assert.equal(raw.result, undefined, `${label} R2 不应提前结算`);
          assert.equal(raw.phase, 'playing');
          for (const ev of raw.events) {
            assert.equal(ev.tick, raw.tick, `${label} 事件 tick 属于当前 R2 帧`);
            assert.ok(ev.id > cursorEventId, `${label} 事件编号严格递增且不复用 R1 编号`);
            cursorEventId = ev.id;
            assert.notEqual(ev.type, 'roundEnd');
            assert.notEqual(ev.type, 'goldPreview');
            assert.notEqual(ev.type, 'goldSpawn');
          }
          assert.equal(raw.lastEventId, cursorEventId);
        } else if (raw.type === 'error') {
          // A2 的旧局 rematch/reconnect 仅得到错误提示，不改变任何状态
          assert.equal(raw.code, 'STALE_MATCH');
          if (raw.roomId !== undefined) assert.equal(raw.roomId, expectedR2Room);
        } else {
          assert.fail(`${label} 重放窗口收到意外原始消息 ${raw.type}`);
        }
      }
      assert.equal(client.results.length, 0, `${label} 在 R2 结束前未收到任何 result`);
    }
    // 局面归属/存活/控制未受 R1 重放影响：R2 的 A2/B2 都仍为真人控制、同分同状态
    for (const s of room2.match!.seats) {
      if (s.playerId === a2.playerId || s.playerId === b2.playerId) {
        assert.equal(s.aiControlled, false);
      }
    }
    // R2 继续到自己的结束，得到自己的结算
    await advanceDrained(h, LAST_FRAME - room2.match!.tick, 16);
    await a2.waitFor((m) => m.type === 'result' && m.matchId === m2, 4000);
    await b2.waitFor((m) => m.type === 'result' && m.matchId === m2, 4000);
    await flush();
    assert.equal(room2.phase, 'ended');
    const result2 = a2.results.find((r) => r.matchId === m2)!.result;
    assert.equal(result2.matchId, m2);
    assert.equal(result2.roomId, room2.code);
    assert.equal(JSON.stringify(b2.results.find((r) => r.matchId === m2)!.result), JSON.stringify(result2));

    // 整段会话的原始消息回查：R2 双端收到的所有 full/delta/result 都必须属于 R2 的 M2，
    // 事件 tick 与所属差量一致、编号严格递增；result 只在 R2 自己的终局出现一次。
    for (const [label, client] of [['A2', a2], ['B2', b2]] as Array<[string, TestClient]>) {
      let lastEventId = 0;
      let lastTick = -1;
      for (const raw of client.messages) {
        if (raw.type === 'full') {
          assert.equal(raw.roomId, expectedR2Room, `${label} full roomId`);
          assert.equal(raw.matchId, m2, `${label} full matchId`);
        } else if (raw.type === 'delta') {
          assert.equal(raw.roomId, expectedR2Room, `${label} 全段差量 roomId 不含 R1`);
          assert.equal(raw.matchId, m2, `${label} 全段差量 matchId 不含 R1`);
          assert.notEqual(raw.matchId, m1);
          assert.equal(raw.tick, lastTick + 1);
          assert.equal(raw.baseTick, lastTick);
          if (raw.tick < LAST_FRAME) {
            assert.equal(raw.phase, 'playing');
            assert.equal(raw.result, undefined, `${label} 但在 R2 结束前出现 result`);
          } else {
            assert.equal(raw.phase, 'ended');
            assert.ok(raw.result, `${label} 最后一帧应附冻结结算`);
            assert.equal(raw.result!.matchId, m2);
          }
          for (const ev of raw.events) {
            assert.equal(ev.tick, raw.tick);
            assert.ok(ev.id > lastEventId);
            lastEventId = ev.id;
          }
          assert.equal(raw.lastEventId, lastEventId);
          lastTick = raw.tick;
        } else if (raw.type === 'result') {
          assert.equal(raw.roomId, expectedR2Room, `${label} result roomId`);
          assert.equal(raw.matchId, m2, `${label} result matchId`);
          assert.equal(raw.result.roomId, expectedR2Room);
          assert.equal(raw.result.matchId, m2);
          assert.equal(raw.result.endedAtTick, LAST_FRAME);
        }
      }
      assert.equal(client.results.length, 1, `${label} 整个 R2 只收到 1 次结算`);
      assert.equal(lastTick, LAST_FRAME);
    }
    void room2Before;
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// F1 延迟对调后终态一致
// ---------------------------------------------------------------------------

interface F1RunResult {
  result: { winners: string[]; ranking: unknown[] };
  finalHoles: unknown;
  finalEntities: unknown;
  finalPickups: unknown;
  viewChecks: Array<{ player: 'A' | 'B'; viewTick: number; mismatches: number; equalsFull: boolean }>;
  eventsAtTicks: Record<string, string[]>;
}

/**
 * 运行一次 F1 场景：A/B 两个真人，latency[player] 为注入的帧延迟（可含抖动，但按服务端 tick 对齐送达）。
 * 两轮使用同一随机种子/布局/开局设置与同一组逻辑动作，仅交换 A/B 的延迟。
 */
async function runF1(latency: { A: number; B: number }, seed: number): Promise<F1RunResult> {
  const layout: RoundLayout = testLayout({
    seed,
    entities: [
      makeEntity({ id: 'house_center', kind: 'house', x: 0, z: 0, size: 0.5, score: 100 }),
    ],
    pickups: [makePickup({ id: 'pickup_double_center', type: 'double', x: 5, z: 0 })],
    respawnPoints: [{ id: 'spawn_01', x: 0, z: 0 }],
    goldSpawns: [],
  });
  const h = await createHarness({
    random: mulberry32(0x0f1f2e3d),
    randomBytes: deterministicBytes(11),
    layoutFactory: (s) => ({ ...layout, seed: s, entities: layout.entities.map((e) => ({ ...e })), pickups: layout.pickups.map((p) => ({ ...p })) }),
  });
  try {
    const [a, b] = await openRoom(h, [{ name: 'A' }, { name: 'B' }]);
    await readyAll(h, [a, b]);
    await startToFull(h, a, [a, b]);
    const room = roomOf(h, a);
    const match = room.match!;
    const matchId = a.full!.matchId;
    const seatA = seatOf(a, match);
    const seatB = seatOf(b, match);
    assert.equal((match.seats[seatA] as { index: number }).index, seatA);

    type LogicalAction = { tick: number; player: 'A' | 'B'; moveX: number; moveZ: number };
    // 逻辑动作按服务端 tick 对齐：帧 10 建筑争抢，帧 11 道具争抢，帧 20 A 吞 B，帧 120 B 吞 A
    const actions: LogicalAction[] = [
      { tick: 10, player: 'A', moveX: 1, moveZ: 0 },
      { tick: 10, player: 'B', moveX: 1, moveZ: 0 },
      { tick: 11, player: 'A', moveX: 1, moveZ: 0 },
      { tick: 11, player: 'B', moveX: 1, moveZ: 0 },
      { tick: 20, player: 'A', moveX: 0, moveZ: 0 },
      { tick: 20, player: 'B', moveX: -1, moveZ: 0 },
      { tick: 120, player: 'A', moveX: -1, moveZ: 0 },
      { tick: 120, player: 'B', moveX: 0, moveZ: 0 },
    ];
    const clients = { A: a, B: b };
    const jitterPattern = (L: number): number[] => (L <= 0 ? [0] : [L, L + 1, Math.max(0, L - 1)]);
    const jitterIdx = { A: 0, B: 0 };
    const seqs = { A: 0, B: 0 };
    // 事件计划：emitTick = tick - 实际延迟 - 1；到达服务器 = 目标 tick - 1（帧末发送，下一帧被采纳）
    type Pending = { emitTick: number; arriveTick: number; player: 'A' | 'B'; msg: Parameters<TestClient['send']>[0] };
    const pending: Pending[] = [];
    for (const act of actions) {
      const pat = jitterPattern(latency[act.player]);
      const L = pat[jitterIdx[act.player] % pat.length];
      jitterIdx[act.player] += 1;
      const emitTick = act.tick - L - 1;
      const arriveTick = emitTick + L; // = act.tick - 1
      pending.push({
        emitTick,
        arriveTick,
        player: act.player,
        msg: {
          type: 'input',
          roomId: room.code,
          matchId,
          seq: 0, // 在发出时分配序号
          moveX: act.moveX,
          moveZ: act.moveZ,
        },
      });
    }
    const seqAtEmit: Array<number> = [];
    const deliveries = new Map<number, Pending[]>();
    const emits = new Map<number, Pending[]>();
    for (const p of pending) {
      if (!emits.has(p.emitTick)) emits.set(p.emitTick, []);
      emits.get(p.emitTick)!.push(p);
    }
    const record = (p: Pending) => {
      if (!deliveries.has(p.arriveTick)) deliveries.set(p.arriveTick, []);
      deliveries.get(p.arriveTick)!.push(p);
    };

    const eventsAtTicks: Record<string, string[]> = {};
    const setup = (frame: number) => {
      if (frame === 10) {
        place(match, seatA, -1.2, 0, { r: 1.5 });
        place(match, seatB, 1.3, 0, { r: 1.5 });
      } else if (frame === 11) {
        place(match, seatA, 6.5, 0, { r: 1.5 });
        place(match, seatB, 3.2, 0, { r: 1.5 });
      } else if (frame === 20) {
        place(match, seatA, 20, 0, { r: 2.5 });
        place(match, seatB, 20.5, 0, { r: 1.0 });
      } else if (frame === 120) {
        place(match, seatA, 30.5, 0, { r: 1.0 });
        place(match, seatB, 30, 0, { r: 2.5 });
      }
    };

    // 手动逐帧推进：当前 tick 为 k（初值 -1，full 已收到）；在每帧开始前投递到达该帧的消息与布置。
    for (let k = -1; k <= LAST_FRAME - 1; k++) {
      for (const p of emits.get(k) ?? []) {
        seqs[p.player] += 1;
        (p.msg as { seq: number }).seq = seqs[p.player];
        seqAtEmit.push(seqs[p.player]);
        record(p);
      }
      const due = deliveries.get(k) ?? [];
      if (due.length > 0) {
        for (const p of due) clients[p.player].send(p.msg);
        await flush(3);
      }
      setup(k + 1);
      h.clock.advance(TICK_MS);
      if ((k + 1) % 4 === 0) await flush(1);
    }
    await flush(4);
    await a.waitFor((m) => m.type === 'result' && m.matchId === matchId, 4000);
    await b.waitFor((m) => m.type === 'result' && m.matchId === matchId, 4000);
    await flush();

    for (const d of a.deltas) {
      for (const ev of d.events) {
        const key = String(ev.tick);
        if (!eventsAtTicks[key]) eventsAtTicks[key] = [];
        eventsAtTicks[key].push(ev.type);
      }
    }
    const result = match.result!;
    const finalHoles = match.getHoles();
    const finalEntities = match.getEntityStates();
    const finalPickups = match.getPickupStates();
    // 两个客户端收敛后的视图与服务端终态一致
    const viewChecks: F1RunResult['viewChecks'] = [];
    for (const player of ['A', 'B'] as const) {
      const c = clients[player];
      assert.equal(c.viewMismatches, 0, `${player} 视图差量无不匹配`);
      assert.equal(c.view!.tick, LAST_FRAME);
      const digest = fullStateDigest(match.buildFull({ ...c.full!.you, lastProcessedSeq: 0 }, room.acks));
      const view = c.view!;
      const viewDigest = {
        tick: view.tick,
        holes: match.getHoles().map((h) => ({ ...h, ...view.holes[h.id] })),
        entities: finalEntities.map((e) => view.entities[e.id]),
        pickups: finalPickups.map((p) => view.pickups[p.id]),
        goldPreview: view.goldPreview,
        goldActive: view.goldActive,
        acks: view.acks,
        lastEventId: view.lastEventId,
        result: view.result,
      };
      const equalsFull = JSON.stringify(viewDigest) === JSON.stringify(digest);
      viewChecks.push({ player, viewTick: view.tick, mismatches: c.viewMismatches, equalsFull });
      assert.equal(equalsFull, true, `${player} 客户端视图应收敛到服务端终态`);
    }
    void seqAtEmit;
    return {
      result: { winners: [...result.winners], ranking: result.ranking as unknown[] },
      finalHoles,
      finalEntities,
      finalPickups,
      viewChecks,
      eventsAtTicks,
    };
  } finally {
    await h.close();
  }
}

test('F1 延迟对调后终态一致：建筑/道具争抢与双向互吞在 A/B 延迟互换后权威终态与客户端视图一致', async () => {
  const run1 = await runF1({ A: 0, B: 3 }, 4242); // 甲：A 低延迟(0ms)，B 高延迟(150ms+jitter)
  const run2 = await runF1({ A: 3, B: 0 }, 4242); // 乙：A/B 延迟对调
  assert.deepEqual(run1.result, run2.result, '权威终态（名次/分数/统计）一致');
  assert.deepEqual(run1.finalHoles, run2.finalHoles, '双方分数/存活/复活/保护/位置/半径一致');
  assert.deepEqual(run1.finalEntities, run2.finalEntities, '目标归属一致');
  assert.deepEqual(run1.finalPickups, run2.finalPickups, '道具归属一致');
  assert.deepEqual(run1.eventsAtTicks, run2.eventsAtTicks, '事件发生帧一致');
  // 场景确实发生了建筑争抢（A）、道具争抢（B）与双向互吞（A 吞 B、B 吞 A）
  const ticks = run1.eventsAtTicks;
  assert.ok(ticks['10']?.includes('eat'), '帧 10 发生建筑争抢');
  assert.ok(ticks['11']?.includes('pickup'), '帧 11 发生道具争抢');
  assert.deepEqual(ticks['20']?.filter((t) => t === 'holeEat'), ['holeEat'], '帧 20 A 吞 B');
  assert.deepEqual(ticks['120']?.filter((t) => t === 'holeEat'), ['holeEat'], '帧 120 B 吞 A');
  assert.ok(run1.viewChecks.every((v) => v.equalsFull && v.mismatches === 0));
  assert.ok(run2.viewChecks.every((v) => v.equalsFull && v.mismatches === 0));
  const ranking1 = run1.result.ranking as Array<{ playerId: string; score: number; opponentsEaten: number }>;
  // 无 AI 时：A 建筑 100 + 吞 B 260 = 360；B 吞 A 260
  const scores = ranking1.map((r) => r.score).sort((x, y) => y - x);
  assert.deepEqual(scores, [360, 260]);
  assert.deepEqual(run1.result.winners, [ranking1[0].playerId]);
});

// 让未使用导入不产生告警（NET_RULES 用于文档/常量校验）
test('协议常量与验收文档边界一致（20Hz、2400 帧、300 帧重连）', () => {
  assert.equal(NET_RULES.tickRate, 20);
  assert.equal(NET_RULES.tickMs, 50);
  assert.equal(NET_RULES.frameCount, 2400);
  assert.equal(NET_RULES.lastFrame, 2399);
  assert.equal(NET_RULES.countdownMs, 3000);
  assert.equal(NET_RULES.goldPreviewFrame, 1700);
  assert.equal(NET_RULES.goldSpawnFrame, 1800);
  assert.equal(NET_RULES.reconnectGraceFrames, 300);
  assert.equal(NET_RULES.respawnDelayFrames, 60);
  assert.equal(NET_RULES.protectFrames, 40);
  assert.equal(NET_RULES.inputTtlFrames, 5);
  assert.equal(NET_RULES.opponentEatScore, 260);
  assert.equal(NET_RULES.goldCrateScore, 520);
  assert.equal(PLAYER_COLORS.length, 8);
  assert.equal(OPPONENT_EAT_SCORE, 260);
  assert.equal(GOLD_CRATE_SCORE, 520);
});
